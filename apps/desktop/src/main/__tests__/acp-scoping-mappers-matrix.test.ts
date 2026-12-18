import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedThread, NormalizedToolCall } from "@pwrdrvr/agent-core";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import {
  AcpAgentAllowlist,
  DEFAULT_ACP_AGENT_ALLOWLIST,
  isBannedAcpRegistryId,
  type AcpAgentAllowlistRule,
} from "../acp/acp-agent-allowlist";
import {
  AcpClientRequestHandler,
  resolveCanonicalWorkspacePath,
  sliceTextFileLines,
} from "../acp/acp-client-request-handler";
import {
  formatConversationGrantLabel,
  inspectAcpMcpPermission,
  readReportedMcpToolName,
  resolveAntigravityMcpToolTarget,
} from "../acp/acp-mcp-permission";
import type { AcpRegistryAgent, AcpRegistryDistribution } from "../acp/acp-registry-types";
import { extractAcpContentImageParts, extractAcpToolImageParts } from "../acp/acp-tool-images";
import { normalizedThreadToReplay, normalizedToolCallToReplayDetail } from "../acp/normalized-thread-to-replay";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ACP client workspace containment & policy matrix (acp-client-request-handler.ts)", () => {
  it("enforces canonical workspace containment across blank roots, ..-prefixed filenames, symlinks, and sibling escapes", () => {
    const base = makeTempDir("pwragent-acp-contain-");
    const rootA = path.join(base, "repo");
    const rootB = path.join(base, "extra");
    const siblingPrefix = path.join(base, "repo-evil");
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    mkdirSync(siblingPrefix, { recursive: true });

    const insideFile = path.join(rootA, "src.ts");
    const dotDotPrefixedFile = path.join(rootA, "..notes.md");
    const tripleDotFile = path.join(rootA, "...tmp");
    const outsideFile = path.join(siblingPrefix, "secret.txt");
    writeFileSync(insideFile, "ok\n");
    writeFileSync(dotDotPrefixedFile, "valid dot-dot prefix\n");
    writeFileSync(tripleDotFile, "valid triple-dot\n");
    writeFileSync(outsideFile, "secret\n");

    const internalLink = path.join(rootA, "good-link.ts");
    const internalSubDir = path.join(rootA, "real-sub");
    mkdirSync(internalSubDir, { recursive: true });
    const internalDirLink = path.join(rootA, "dir-link");
    const escapeLink = path.join(rootA, "escape-link.txt");
    const danglingLink = path.join(rootA, "dangling-link.txt");
    const danglingDirLink = path.join(rootA, "dangling-dir");
    symlinkSync(insideFile, internalLink);
    symlinkSync(internalSubDir, internalDirLink);
    symlinkSync(outsideFile, escapeLink);
    symlinkSync(path.join(base, "nonexistent-target.txt"), danglingLink);
    symlinkSync(path.join(base, "nonexistent-dir"), danglingDirLink);

    // Regression: empty/whitespace workspace roots must NEVER fall back to process.cwd().
    expect(resolveCanonicalWorkspacePath(process.cwd(), [])).toEqual({
      allowed: false,
      reason: "no-workspace-roots",
    });
    expect(resolveCanonicalWorkspacePath(process.cwd(), ["", "   "])).toEqual({
      allowed: false,
      reason: "no-workspace-roots",
    });
    expect(resolveCanonicalWorkspacePath(path.join(process.cwd(), "package.json"), ["", rootA])).toEqual({
      allowed: false,
      reason: "path-outside-workspace",
    });

    // Allowed paths: root itself, relative path, second root, internal symlink, non-existent nested path,
    // and regression for valid filenames starting with "..".
    expect(resolveCanonicalWorkspacePath(rootA, [rootA])).toEqual({
      allowed: true,
      canonicalPath: rootA,
      matchedRoot: rootA,
    });
    expect(resolveCanonicalWorkspacePath("src.ts", [rootA])).toEqual({
      allowed: true,
      canonicalPath: insideFile,
      matchedRoot: rootA,
    });
    expect(resolveCanonicalWorkspacePath(path.join(rootB, "new", "file.txt"), [rootA, rootB])).toEqual({
      allowed: true,
      canonicalPath: path.join(rootB, "new", "file.txt"),
      matchedRoot: rootB,
    });
    expect(resolveCanonicalWorkspacePath(internalLink, [rootA])).toEqual({
      allowed: true,
      canonicalPath: insideFile,
      matchedRoot: rootA,
    });
    // Multi-segment nonexistent child under an internal symlinked directory preserves segment order.
    expect(resolveCanonicalWorkspacePath(path.join(internalDirLink, "nested", "leaf.txt"), [rootA])).toEqual({
      allowed: true,
      canonicalPath: path.join(internalSubDir, "nested", "leaf.txt"),
      matchedRoot: rootA,
    });
    // Regular file used as parent directory triggers ENOTDIR traversal and stays inside root.
    expect(resolveCanonicalWorkspacePath(path.join(insideFile, "child.txt"), [rootA])).toEqual({
      allowed: true,
      canonicalPath: path.join(insideFile, "child.txt"),
      matchedRoot: rootA,
    });
    expect(resolveCanonicalWorkspacePath(dotDotPrefixedFile, [rootA])).toEqual({
      allowed: true,
      canonicalPath: dotDotPrefixedFile,
      matchedRoot: rootA,
    });
    expect(resolveCanonicalWorkspacePath(tripleDotFile, [rootA])).toEqual({
      allowed: true,
      canonicalPath: tripleDotFile,
      matchedRoot: rootA,
    });

    // Denied escapes: parent traversal, sibling prefix directory, symlink escape, dangling symlinks.
    expect(resolveCanonicalWorkspacePath("..", [rootA])).toEqual({
      allowed: false,
      reason: "path-outside-workspace",
    });
    expect(resolveCanonicalWorkspacePath("../repo-evil/secret.txt", [rootA])).toEqual({
      allowed: false,
      reason: "path-outside-workspace",
    });
    expect(resolveCanonicalWorkspacePath(outsideFile, [rootA])).toEqual({
      allowed: false,
      reason: "path-outside-workspace",
    });
    expect(resolveCanonicalWorkspacePath(escapeLink, [rootA])).toEqual({
      allowed: false,
      reason: "path-outside-workspace",
    });
    expect(resolveCanonicalWorkspacePath(danglingLink, [rootA])).toEqual({
      allowed: false,
      reason: "dangling-symlink",
    });
    expect(resolveCanonicalWorkspacePath(path.join(danglingDirLink, "child.txt"), [rootA])).toEqual({
      allowed: false,
      reason: "dangling-symlink",
    });

    // Symlinked root that is dangling is skipped cleanly, leaving path denied.
    expect(resolveCanonicalWorkspacePath(insideFile, [danglingDirLink])).toEqual({
      allowed: false,
      reason: "path-outside-workspace",
    });
  });

  it("slices text lines across all boundary combinations of (line, limit)", () => {
    const content = "L1\nL2\nL3\nL4";
    expect(sliceTextFileLines(content)).toBe(content);
    expect(sliceTextFileLines(content, null, null)).toBe(content);
    expect(sliceTextFileLines(content, 1, 2)).toBe("L1\nL2");
    expect(sliceTextFileLines(content, 2, 2)).toBe("L2\nL3");
    expect(sliceTextFileLines(content, 2, undefined)).toBe("L2\nL3\nL4");
    expect(sliceTextFileLines(content, 0, 2)).toBe("L1\nL2");
    expect(sliceTextFileLines(content, -5, 1)).toBe("L1");
    expect(sliceTextFileLines(content, 1.5, 2)).toBe("L1\nL2");
    expect(sliceTextFileLines(content, 2, 0)).toBe("L2\nL3\nL4");
    expect(sliceTextFileLines(content, 2, -1)).toBe("L2\nL3\nL4");
    expect(sliceTextFileLines(content, 5, 2)).toBe("");
    expect(sliceTextFileLines(content, 4, 10)).toBe("L4");
  });

  it("enforces full (approvalPolicy x executionMode x approved) matrix across readTextFile, writeTextFile, and createTerminal", async () => {
    const root = makeTempDir("pwragent-acp-handler-");
    const subDir = path.join(root, "dir");
    mkdirSync(subDir, { recursive: true });
    const utf8File = path.join(root, "hello.txt");
    const nulFile = path.join(root, "binary.bin");
    const badUtf8File = path.join(root, "bad-utf8.bin");
    const largeFile = path.join(root, "large.txt");
    writeFileSync(utf8File, "a\nb\nc");
    writeFileSync(nulFile, Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(badUtf8File, Buffer.from([0xff, 0xfe, 0xfd]));
    writeFileSync(largeFile, "12345678901"); // 11 bytes (> maxReadBytes 10)

    const modes: ThreadExecutionMode[] = ["default", "auto", "full-access"];
    for (const approvalPolicy of ["default", "deny-all"] as const) {
      for (const executionMode of modes) {
        for (const approved of [false, true]) {
          const handler = new AcpClientRequestHandler({
            executionMode,
            approvalPolicy,
            workspaceRoots: [root],
            maxReadBytes: 10,
            maxWriteBytes: 10,
            maxChangedPaths: 1,
          });

          const readRes = await handler.readTextFile({ path: utf8File, line: 2, limit: 1 });
          const writeTarget = path.join(root, `out-${approvalPolicy}-${executionMode}-${String(approved)}.txt`);
          const writeRes = await handler.writeTextFile({ path: writeTarget, content: "ok", approved });
          const termRes = await handler.createTerminal({ cwd: root, command: "git status", approved });

          if (approvalPolicy === "deny-all") {
            expect(readRes).toEqual({ outcome: "denied", reason: "policy-deny-all" });
            expect(writeRes).toEqual({ outcome: "denied", reason: "policy-deny-all" });
            expect(termRes).toEqual({ outcome: "denied", reason: "policy-deny-all" });
          } else {
            expect(readRes).toEqual({ outcome: "allowed", result: { content: "b" } });
            const shouldAllowMutation = executionMode === "full-access" || approved;
            expect(writeRes.outcome, `${executionMode} approved=${approved}`).toBe(
              shouldAllowMutation ? "allowed" : "permission-required",
            );
            expect(termRes.outcome, `${executionMode} approved=${approved}`).toBe(
              shouldAllowMutation ? "allowed" : "permission-required",
            );
            if (shouldAllowMutation) {
              expect(readFileSync(writeTarget, "utf8")).toBe("ok");
              expect(termRes).toEqual({
                outcome: "allowed",
                result: { cwd: root, command: "git status" },
              });
            }
          }
        }
      }
    }

    // Read edge cases, write byte cap, changed-path cap (same path rewrite allowed, new path denied), and configure().
    const handler = new AcpClientRequestHandler({
      executionMode: "full-access",
      workspaceRoots: [root],
      maxReadBytes: 10,
      maxWriteBytes: 10,
      maxChangedPaths: 1,
    });
    expect(await handler.readTextFile({ path: path.join(root, "missing.txt") })).toEqual({
      outcome: "denied",
      reason: "file-not-found",
    });
    expect(await handler.readTextFile({ path: subDir })).toEqual({
      outcome: "denied",
      reason: "not-a-regular-file",
    });
    expect(await handler.readTextFile({ path: largeFile })).toEqual({
      outcome: "denied",
      reason: "file-too-large",
    });
    expect(await handler.readTextFile({ path: nulFile })).toEqual({
      outcome: "denied",
      reason: "binary-or-invalid-utf8",
    });
    expect(await handler.readTextFile({ path: badUtf8File })).toEqual({
      outcome: "denied",
      reason: "binary-or-invalid-utf8",
    });
    expect(await handler.readTextFile({ path: "/outside.txt" })).toEqual({
      outcome: "denied",
      reason: "path-outside-workspace",
    });

    const p1 = path.join(root, "p1.txt");
    const p2 = path.join(root, "p2.txt");
    expect(await handler.writeTextFile({ path: p1, content: "12345678901" })).toEqual({
      outcome: "denied",
      reason: "content-too-large",
    });
    // Exact 10-byte write succeeds; re-writing p1 at maxChangedPaths=1 succeeds; new path p2 is denied.
    expect(await handler.writeTextFile({ path: p1, content: "1234567890" })).toEqual({ outcome: "allowed" });
    expect(handler.changedPathCount).toBe(1);
    expect(handler.listChangedPaths()).toEqual([p1]);
    expect(await handler.writeTextFile({ path: p1, content: "updated" })).toEqual({ outcome: "allowed" });
    expect(await handler.writeTextFile({ path: p2, content: "blocked" })).toEqual({
      outcome: "denied",
      reason: "changed-path-limit-exceeded",
    });

    // configure() preserves changedPaths while applying updated policy/roots.
    handler.configure({ executionMode: "default", approvalPolicy: "default", workspaceRoots: [] });
    expect(handler.changedPathCount).toBe(1);
    expect(await handler.createTerminal({ cwd: root, command: "ls" })).toEqual({
      outcome: "denied",
      reason: "no-workspace-roots",
    });
  });
});

describe("ACP MCP permission scoping matrix (acp-mcp-permission.ts)", () => {
  it("resolves Antigravity flattened MCP names strictly and rejects collisions/mismatches", () => {
    expect(resolveAntigravityMcpToolTarget("mcp_pwragent_add_todo", ["pwragent", "linear"])).toEqual({
      serverName: "pwragent",
      toolName: "add_todo",
    });
    // Duplicate server names deduplicate cleanly.
    expect(resolveAntigravityMcpToolTarget("mcp_pwragent_add_todo", ["pwragent", "pwragent"])).toEqual({
      serverName: "pwragent",
      toolName: "add_todo",
    });
    // Folded collision (`foo-bar` vs `foo_bar`, or prefix collision `pwragent` vs `pwragent_list`) -> undefined.
    expect(resolveAntigravityMcpToolTarget("mcp_foo_bar_run", ["foo-bar", "foo_bar"])).toBeUndefined();
    expect(resolveAntigravityMcpToolTarget("mcp_pwragent_list_ci_runs", ["pwragent", "pwragent_list"])).toBeUndefined();
    // Single folded match with mismatched exact case/hyphen -> undefined.
    expect(resolveAntigravityMcpToolTarget("mcp_foo_bar_run", ["foo-bar"])).toBeUndefined();
    // Empty tool name after prefix -> undefined.
    expect(resolveAntigravityMcpToolTarget("mcp_pwragent_", ["pwragent"])).toBeUndefined();
    expect(resolveAntigravityMcpToolTarget("not_mcp_tool", ["pwragent"])).toBeUndefined();
  });

  it("extracts reported MCP names and bounds conversation grant labels", () => {
    expect(readReportedMcpToolName({ name: "mcp_pwragent_add_todo" })).toBe("mcp_pwragent_add_todo");
    expect(readReportedMcpToolName({ name: "bash", title: "Run mcp_pwragent_add_todo" })).toBeUndefined();
    expect(readReportedMcpToolName({ title: "Run mcp_linear_list_issues" })).toBe("mcp_linear_list_issues");
    expect(readReportedMcpToolName({ title: "Run bash" })).toBeUndefined();

    const exact36 = "a".repeat(36);
    const over36 = "a".repeat(37);
    expect(formatConversationGrantLabel(` ${exact36} `)).toBe(`Allow ${exact36} for this conversation`);
    expect(formatConversationGrantLabel(over36)).toBe("Allow this tool for this conversation");
    expect(formatConversationGrantLabel("   ")).toBe("Allow this tool for this conversation");
  });

  it("enforces Grok use_tool scoping, non-PwrAgent single-server guard, wrapper unwrapping, and secret redaction", () => {
    // Non-Grok or non-"other" kind does not enter Grok use_tool branch.
    expect(inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: { kind: "other", rawInput: { variant: "UseTool", tool_name: "add_todo" } },
    })).toBeUndefined();
    expect(inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: { kind: "execute", rawInput: { variant: "UseTool", tool_name: "add_todo" } },
    })).toBeUndefined();

    // Missing tool_name triggered solely via _meta["x.ai/tool"].name === "use_tool" (without variant: "UseTool").
    const metaOnlyUseTool = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: {
        _meta: { "x.ai/tool": { name: "use_tool" } },
      },
    });
    expect(metaOnlyUseTool).toMatchObject({ displayToolName: "use_tool", isWrapper: true });
    expect(metaOnlyUseTool?.displayDetail).toBeUndefined();

    // Missing tool_name returns unverified wrapper with redacted detail.
    const missingName = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: {
        _meta: { "x.ai/tool": { name: "use_tool" } },
        rawInput: { variant: "UseTool", api_key: "sk-secret-1234567890" },
      },
    });
    expect(missingName).toMatchObject({ displayToolName: "use_tool", isWrapper: true });
    expect(missingName?.hostApprovalTarget).toBeUndefined();
    expect(missingName?.grantKey).toBeUndefined();
    expect(missingName?.displayDetail).not.toContain("sk-secret-1234567890");

    // Empty registeredNames set never grants conversation keys.
    const emptyRegisteredGrok = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: { rawInput: { variant: "UseTool", tool_name: "linear__list_issues", tool_input: {} } },
      servers: { agentNames: ["linear"], registeredNames: new Set() },
    });
    expect(emptyRegisteredGrok?.grantKey).toBeUndefined();

    // Multi-server or unregistered agentNames never satisfy onlyPwrAgentServer for bare tools.
    for (const servers of [
      undefined,
      { agentNames: ["pwragent"] },
      { agentNames: ["pwragent", "linear"], registeredNames: new Set(["pwragent"]) },
      { agentNames: ["evil-server"], registeredNames: new Set(["pwragent"]) },
    ]) {
      const bareAttempt = inspectAcpMcpPermission({
        backendId: "acp:grok",
        requesterName: "Grok",
        toolCall: {
          rawInput: {
            variant: "UseTool",
            tool_name: "call_pwragent_tool",
            tool_input: { toolName: "add_todo", arguments: { title: "hi" } },
          },
        },
        servers,
      });
      expect(bareAttempt?.hostApprovalTarget, JSON.stringify(servers?.agentNames)).toBeUndefined();
      expect(bareAttempt?.grantKey, JSON.stringify(servers?.agentNames)).toBeUndefined();
    }

    // Positive control: when agentNames is strictly ["pwragent"] and registered, bare call_pwragent_tool unwraps & grants.
    const barePwrAgentWrapped = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: {
        rawInput: {
          variant: "UseTool",
          tool_name: "call_pwragent_tool",
          tool_input: { toolName: "add_todo", arguments: { title: "Task" } },
        },
      },
      servers: { agentNames: ["pwragent"], registeredNames: new Set(["pwragent"]) },
    });
    expect(barePwrAgentWrapped).toMatchObject({
      displayToolName: "add_todo",
      isWrapper: true,
      hostApprovalTarget: { serverName: "pwragent", toolName: "call_pwragent_tool" },
      grantKey: "use_tool:bare_pwragent_wrapped:add_todo",
      grantLabel: "Allow add_todo for this conversation",
    });

    // Namespaced call_pwragent_tool: valid vs recursive non-grantable call_mcp_tool.
    const nsWrapped = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: {
        rawInput: {
          variant: "UseTool",
          tool_name: "pwragent__call_pwragent_tool",
          tool_input: { toolName: "list_todos", arguments: {} },
        },
      },
      servers: { agentNames: ["pwragent", "linear"], registeredNames: new Set(["pwragent"]) },
    });
    expect(nsWrapped).toMatchObject({
      displayToolName: "list_todos",
      isWrapper: true,
      grantKey: "use_tool:pwragent_wrapped:list_todos",
    });

    const recursiveWrapped = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: {
        rawInput: {
          variant: "UseTool",
          tool_name: "pwragent__call_pwragent_tool",
          tool_input: { toolName: "call_mcp_tool", arguments: {} },
        },
      },
      servers: { agentNames: ["pwragent"], registeredNames: new Set(["pwragent"]) },
    });
    expect(recursiveWrapped?.grantKey).toBeUndefined();
    expect(recursiveWrapped?.hostApprovalTarget).toBeUndefined();

    // Nested call_mcp_tool never attaches grantKey, attaches hostApprovalTarget iff registered.
    const grokGateway = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: {
        rawInput: {
          variant: "UseTool",
          tool_name: "pwragent__call_mcp_tool",
          tool_input: { connectionId: "linear", toolName: "list_issues", arguments: { team: "ENG" } },
        },
      },
      servers: { agentNames: ["pwragent"], registeredNames: new Set(["pwragent"]) },
    });
    expect(grokGateway).toMatchObject({
      displayToolName: "linear / list_issues",
      isWrapper: true,
      hostApprovalTarget: { serverName: "pwragent", toolName: "call_mcp_tool" },
    });
    expect(grokGateway?.grantKey).toBeUndefined();

    // Direct namespaced PwrAgent, direct external server, and bare tool.
    const grokDirectPwr = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: { rawInput: { variant: "UseTool", tool_name: "mcp__pwragent__add_todo", tool_input: { title: "X" } } },
      servers: { agentNames: ["pwragent"], registeredNames: new Set(["pwragent"]) },
    });
    expect(grokDirectPwr).toMatchObject({
      displayToolName: "add_todo",
      isWrapper: true,
      grantKey: "use_tool:pwragent:add_todo",
      hostApprovalTarget: { serverName: "pwragent", toolName: "add_todo" },
    });

    const grokExternal = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: { rawInput: { variant: "UseTool", tool_name: "linear__list_issues", tool_input: {} } },
      servers: { agentNames: ["linear"], registeredNames: new Set(["linear"]) },
    });
    expect(grokExternal).toMatchObject({
      displayToolName: "linear / list_issues",
      isWrapper: true,
      grantKey: "use_tool:namespaced:linear__list_issues",
    });

    const grokBare = inspectAcpMcpPermission({
      backendId: "acp:grok",
      requesterName: "Grok",
      toolCall: { rawInput: { variant: "UseTool", tool_name: "search_docs", tool_input: {} } },
      servers: { agentNames: ["pwragent"], registeredNames: new Set(["pwragent"]) },
    });
    expect(grokBare).toMatchObject({
      displayToolName: "search_docs",
      isWrapper: true,
      hostApprovalTarget: { serverName: "pwragent", toolName: "search_docs" },
      grantKey: "use_tool:bare:search_docs",
    });
  });

  it("enforces flattened Antigravity, double-underscore, and Gemini MCP wrapper/direct inspection rules", () => {
    const registered = { agentNames: ["pwragent", "linear"], registeredNames: new Set(["pwragent", "linear"]) };

    // Gemini _meta["gemini-cli"].mcp maps verified pwragent tools to mcp__pwragent__<tool>.
    const geminiCall = inspectAcpMcpPermission({
      backendId: "acp:gemini",
      requesterName: "Gemini",
      toolCall: {
        kind: "other",
        _meta: { "gemini-cli": { mcp: { server_name: "pwragent", tool_name: "call_pwragent_tool" } } },
        rawInput: { toolName: "add_todo", arguments: { title: "From Gemini" } },
      },
      servers: registered,
    });
    expect(geminiCall).toMatchObject({
      displayToolName: "add_todo",
      isWrapper: true,
      hostApprovalTarget: { serverName: "pwragent", toolName: "call_pwragent_tool" },
      grantKey: "pwragent_wrapped:add_todo",
    });

    // Antigravity flattened call_pwragent_tool: registered vs unregistered vs recursive vs colliding server.
    const agyWrapped = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: {
        kind: "other",
        name: "mcp_pwragent_call_pwragent_tool",
        rawInput: { toolName: "list_todos", arguments: {} },
      },
      servers: registered,
    });
    expect(agyWrapped).toMatchObject({
      displayToolName: "list_todos",
      isWrapper: true,
      hostApprovalTarget: { serverName: "pwragent", toolName: "call_pwragent_tool" },
      grantKey: "pwragent_wrapped:list_todos",
    });

    const agyUnregistered = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: {
        kind: "other",
        name: "mcp_pwragent_call_pwragent_tool",
        rawInput: { toolName: "list_todos", arguments: {} },
      },
      servers: { agentNames: ["pwragent"] },
    });
    expect(agyUnregistered?.displayToolName).toBe("list_todos");
    expect(agyUnregistered?.hostApprovalTarget).toBeUndefined();
    expect(agyUnregistered?.grantKey).toBeUndefined();

    // Gateway wrapper (call_mcp_tool): unwraps external target, never emits grantKey.
    const agyGateway = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: {
        kind: "other",
        name: "mcp_pwragent_call_mcp_tool",
        rawInput: { connectionId: "datadog", toolName: "search_logs", arguments: { q: "err" } },
      },
      servers: registered,
    });
    expect(agyGateway).toMatchObject({
      displayToolName: "datadog / search_logs",
      isWrapper: true,
      hostApprovalTarget: { serverName: "pwragent", toolName: "call_mcp_tool" },
    });
    expect(agyGateway?.grantKey).toBeUndefined();

    // Gemini _meta["gemini-cli"].mcp boundary checks: non-Gemini, non-pwragent server, invalid tool chars,
    // or unregistered pwragent must NEVER synthesize mcp__pwragent__<tool>.
    for (const [label, params] of [
      ["non-gemini", { backendId: "acp:antigravity", toolCall: { kind: "other", _meta: { "gemini-cli": { mcp: { server_name: "pwragent", tool_name: "add_todo" } } } }, servers: registered }],
      ["non-pwragent", { backendId: "acp:gemini", toolCall: { kind: "other", _meta: { "gemini-cli": { mcp: { server_name: "linear", tool_name: "list_issues" } } } }, servers: registered }],
      ["bad-chars", { backendId: "acp:gemini", toolCall: { kind: "other", _meta: { "gemini-cli": { mcp: { server_name: "pwragent", tool_name: "add_todo;rm" } } } }, servers: registered }],
      ["unregistered", { backendId: "acp:gemini", toolCall: { kind: "other", _meta: { "gemini-cli": { mcp: { server_name: "pwragent", tool_name: "add_todo" } } } }, servers: { agentNames: ["pwragent"] } }],
    ] as const) {
      expect(inspectAcpMcpPermission({ requesterName: "Gemini", ...params }), label).toBeUndefined();
    }

    // Malformed flattened call_pwragent_tool (missing target or recursive wrapper) stays isWrapper: true without grant/host approval.
    const malformedWrapped = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: { kind: "other", name: "mcp_pwragent_call_pwragent_tool", rawInput: { toolSummary: "bad" } },
      servers: registered,
    });
    expect(malformedWrapped).toMatchObject({
      displayToolName: "mcp_pwragent_call_pwragent_tool",
      isWrapper: true,
    });
    expect(malformedWrapped?.hostApprovalTarget).toBeUndefined();
    expect(malformedWrapped?.grantKey).toBeUndefined();

    // Direct resolved PwrAgent & external tools (Subcase 2c) attach verified hostApprovalTarget & scoped grantLabel.
    const directPwr = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: { kind: "other", name: "mcp_pwragent_add_todo", rawInput: { title: "X" } },
      servers: registered,
    });
    expect(directPwr).toMatchObject({
      displayToolName: "add_todo",
      isWrapper: false,
      hostApprovalTarget: { serverName: "pwragent", toolName: "add_todo", args: { title: "X" } },
      grantKey: "direct:mcp_pwragent_add_todo",
      grantLabel: "Allow add_todo for this conversation",
    });

    const directExt = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: { kind: "other", name: "mcp_linear_list_issues", rawInput: {} },
      servers: registered,
    });
    expect(directExt).toMatchObject({
      displayToolName: "linear / list_issues",
      isWrapper: false,
      hostApprovalTarget: { serverName: "linear", toolName: "list_issues" },
      grantKey: "direct:mcp_linear_list_issues",
      grantLabel: "Allow list_issues for this conversation",
    });

    // Direct double-underscore PwrAgent with no servers formats PwrAgent display without grantKey.
    const directDoublePwr = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: { kind: "other", name: "mcp__pwragent__list_todos" },
    });
    expect(directDoublePwr).toMatchObject({
      displayToolName: "list_todos",
      isWrapper: false,
      prompt: "Antigravity wants to use the PwrAgent tool list_todos.",
    });
    expect(directDoublePwr?.grantKey).toBeUndefined();

    // Colliding double-underscore servers (`foo-bar` vs `foo_bar`) withhold hostApprovalTarget.
    const collidingDouble = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: { kind: "other", name: "mcp__foo_bar__run" },
      servers: { agentNames: ["foo-bar", "foo_bar"], registeredNames: new Set(["foo-bar", "foo_bar"]) },
    });
    expect(collidingDouble?.hostApprovalTarget).toBeUndefined();

    // Direct external tool via double-underscore with no servers still formats display cleanly without grantKey.
    const directNoServers = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: { kind: "other", name: "mcp__linear__list_issues", title: "Run mcp__linear__list_issues" },
    });
    expect(directNoServers).toMatchObject({
      displayToolName: "linear / list_issues",
      isWrapper: false,
      prompt: "Antigravity wants to use the MCP tool list_issues on linear.",
    });
    expect(directNoServers?.grantKey).toBeUndefined();
    expect(directNoServers?.hostApprovalTarget).toBeUndefined();

    // Colliding server on direct tool withholds hostApprovalTarget and falls back to generic conversation grant label.
    const collidingDirect = inspectAcpMcpPermission({
      backendId: "acp:antigravity",
      requesterName: "Antigravity",
      toolCall: { kind: "other", name: "mcp_pwragent_list_ci_runs" },
      servers: { agentNames: ["pwragent", "pwragent_list"], registeredNames: new Set(["pwragent", "pwragent_list"]) },
    });
    expect(collidingDirect?.hostApprovalTarget).toBeUndefined();
    expect(collidingDirect?.grantKey).toBe("direct:mcp_pwragent_list_ci_runs");
    expect(collidingDirect?.grantLabel).toBe("Allow for this conversation");
  });
});

describe("ACP agent allowlist policy matrix (acp-agent-allowlist.ts)", () => {
  function makeAgent(overrides: Partial<AcpRegistryAgent> = {}): AcpRegistryAgent {
    const id = overrides.id ?? "demo";
    return {
      id,
      backendId: `acp:${id}`,
      name: "Demo Agent",
      version: "1.0.0",
      authors: [],
      auth: { required: false, methods: [] },
      raw: {},
      license: "MIT",
      distributionKinds: ["binary"],
      distributions: [
        {
          kind: "binary",
          platform: "darwin-aarch64",
          archiveUrl: "https://github.com/org/demo/releases/download/v1.0.0/demo.tar.gz",
          command: "./demo",
          args: [],
          env: {},
        },
      ],
      ...overrides,
    };
  }

  it("enforces banned IDs, version pins, GPL-family licenses (including GPLv3/LGPLv2.1/AGPLv3), HTTPS binary URLs, and package matching", () => {
    // Default allowlist never permits banned IDs or local registry distributions.
    expect(isBannedAcpRegistryId("codex-acp")).toBe(true);
    expect(isBannedAcpRegistryId("claude-acp")).toBe(true);
    expect(isBannedAcpRegistryId("opencode")).toBe(false);
    expect(DEFAULT_ACP_AGENT_ALLOWLIST.length).toBeGreaterThan(0);

    const rules: AcpAgentAllowlistRule[] = [
      { id: "banned-override", registryId: "codex-acp" },
      {
        id: "demo-strict",
        registryId: "demo",
        versions: ["1.0.0"],
        distributionKinds: ["binary", "npx", "uvx"],
        allowedPackageNames: ["@scope/demo", "pinned@2.0.0", "pydemo"],
        allowedArchiveHosts: ["github.com"],
        allowUnverifiedBinary: true,
      },
      {
        id: "open-hosts",
        registryId: "open-host-agent",
        distributionKinds: ["binary"],
      },
      {
        id: "gpl-permitted",
        registryId: "gpl-agent",
        allowGplFamilyLicense: true,
      },
    ];
    const allowlist = new AcpAgentAllowlist(rules);

    // Banned registry ID denied even with explicit rule.
    const bannedAgent = makeAgent({ id: "codex-acp" });
    expect(allowlist.evaluate(bannedAgent)).toEqual({ allowed: false, reason: "banned" });
    expect(allowlist.evaluateDistribution(bannedAgent, bannedAgent.distributions[0]!)).toEqual({
      allowed: false,
      reason: "banned",
    });

    // Unlisted agent denied.
    expect(allowlist.evaluate(makeAgent({ id: "unknown" }))).toEqual({ allowed: false, reason: "not-allowlisted" });
    expect(allowlist.evaluateDistribution(makeAgent({ id: "unknown" }), makeAgent().distributions[0]!)).toEqual({
      allowed: false,
      reason: "not-allowlisted",
    });

    // Positive control: matching version, MIT license, HTTPS github.com binary.
    expect(allowlist.evaluate(makeAgent())).toEqual({
      allowed: true,
      ruleId: "demo-strict",
      unverifiedBinaryAllowed: true,
    });

    // Version mismatch denied.
    expect(allowlist.evaluate(makeAgent({ version: "2.0.0" }))).toEqual({
      allowed: false,
      reason: "allowlist-rule-mismatch",
    });

    // GPL-family license matrix (including GPLv3/LGPLv2.1/AGPLv3 regression).
    for (const license of ["GPL-3.0-only", "LGPL-2.1", "AGPL-3.0", "GPLv3", "LGPLv2.1", "AGPLv3", "MIT OR gplv2"]) {
      expect(allowlist.evaluate(makeAgent({ license })), license).toEqual({
        allowed: false,
        reason: "allowlist-rule-mismatch",
      });
    }
    expect(allowlist.evaluate(makeAgent({ id: "gpl-agent", license: "GPLv3" }))).toEqual({
      allowed: true,
      ruleId: "gpl-permitted",
      unverifiedBinaryAllowed: false,
    });

    // Binary archive URL protocol & host matrix: HTTPS required even when allowedArchiveHosts is omitted!
    const binaryUrlCases: Array<[string, boolean, string]> = [
      ["https://github.com/org/demo.tar.gz", true, "demo"],
      ["http://github.com/org/demo.tar.gz", false, "demo"],
      ["ftp://github.com/org/demo.tar.gz", false, "demo"],
      ["file:///github.com/demo.tar.gz", false, "demo"],
      ["not-a-url", false, "demo"],
      ["https://evil.example/demo.tar.gz", false, "demo"],
      ["https://any.example/demo.tar.gz", true, "open-host-agent"],
      ["http://any.example/demo.tar.gz", false, "open-host-agent"],
    ];
    for (const [archiveUrl, expected, id] of binaryUrlCases) {
      const dist: AcpRegistryDistribution = {
        kind: "binary",
        platform: "darwin-aarch64",
        archiveUrl,
        command: "./demo",
        args: [],
        env: {},
      };
      expect(allowlist.evaluateDistribution(makeAgent({ id }), dist).allowed, `${id}:${archiveUrl}`).toBe(expected);
    }

    // Positive controls on evaluateDistribution (including unverifiedBinaryAllowed propagation) + version/license/kind denials.
    expect(allowlist.evaluateDistribution(makeAgent(), makeAgent().distributions[0]!)).toEqual({
      allowed: true,
      ruleId: "demo-strict",
      unverifiedBinaryAllowed: true,
    });
    expect(allowlist.evaluateDistribution(makeAgent({ id: "open-host-agent" }), makeAgent().distributions[0]!)).toEqual({
      allowed: true,
      ruleId: "open-hosts",
      unverifiedBinaryAllowed: false,
    });
    expect(allowlist.evaluateDistribution(makeAgent({ version: "2.0.0" }), makeAgent().distributions[0]!)).toEqual({
      allowed: false,
      reason: "allowlist-rule-mismatch",
    });
    expect(allowlist.evaluateDistribution(makeAgent({ license: "GPLv3" }), makeAgent().distributions[0]!)).toEqual({
      allowed: false,
      reason: "allowlist-rule-mismatch",
    });
    expect(allowlist.evaluateDistribution(
      makeAgent({ id: "open-host-agent" }),
      { kind: "npx", packageName: "@scope/demo", args: [], env: {} },
    )).toEqual({ allowed: false, reason: "allowlist-rule-mismatch" });

    // Package name matching matrix for npx & uvx (exact, versionless suffix, pinned mismatch, spoofed prefix).
    const pkgCases: Array<[AcpRegistryDistribution["kind"], string, boolean]> = [
      ["npx", "@scope/demo", true],
      ["npx", "@scope/demo@1.2.3", true],
      ["npx", "@scope/demo-evil@1.2.3", false],
      ["npx", "pinned@2.0.0", true],
      ["npx", "pinned@2.0.1", false],
      ["npx", "pinned@2.0.0@extra", false],
      ["uvx", "pydemo==3.1.0", true],
      ["uvx", "pydemo-evil==3.1.0", false],
    ];
    for (const [kind, packageName, expected] of pkgCases) {
      const dist: AcpRegistryDistribution = { kind, packageName, args: [], env: {} } as AcpRegistryDistribution;
      expect(allowlist.evaluateDistribution(makeAgent(), dist).allowed, `${kind}:${packageName}`).toBe(expected);
    }

    // `local` distribution kind is always denied by distributionSourceAllowed even if rule lists it.
    const localRuleList = new AcpAgentAllowlist([{ id: "local", registryId: "grok", distributionKinds: ["local"] }]);
    expect(localRuleList.evaluateDistribution(
      makeAgent({ id: "grok" }),
      { kind: "local", command: "grok", args: [], env: {} } as unknown as AcpRegistryDistribution,
    )).toEqual({ allowed: false, reason: "allowlist-rule-mismatch" });
  });
});

describe("ACP boundary mappers matrix (acp-tool-images.ts & normalized-thread-to-replay.ts)", () => {
  const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  it("unwraps ACP content up to depth 8, sanitizes image URLs/data, and deduplicates across content and rawOutput", () => {
    // Plain text hot-path returns [].
    expect(extractAcpContentImageParts({ type: "text", text: "plain log output" })).toEqual([]);
    expect(extractAcpContentImageParts(null)).toEqual([]);

    // Depth boundary: 8 nested content wrappers unwrap; 9th stops safely.
    const leaf = { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64, alt: "pixel" };
    let depth8: unknown = leaf;
    for (let i = 0; i < 8; i += 1) depth8 = { type: "content", content: depth8 };
    expect(extractAcpContentImageParts(depth8)).toEqual([
      { type: "image", url: `data:image/png;base64,${TINY_PNG_BASE64}`, alt: "pixel" },
    ]);
    const depth9 = { type: "content", content: depth8 };
    expect(extractAcpContentImageParts(depth9)).toEqual([]);

    // Nested `{ type: "content", content: [...] }` array preserves order, and whitespace in mimeType/alt is trimmed.
    expect(extractAcpContentImageParts({
      type: "content",
      content: [
        { type: "image", mimeType: " image/png ", data: TINY_PNG_BASE64, alt: " first " },
        { type: "image", uri: "https://example.com/second.png", alt: "second" },
      ],
    })).toEqual([
      { type: "image", url: `data:image/png;base64,${TINY_PNG_BASE64}`, alt: "first" },
      { type: "image", url: "https://example.com/second.png", alt: "second" },
    ]);

    // Unsafe URLs and invalid base64 are dropped; snake_case mime_type and name/fallbackAlt work.
    const extracted = extractAcpToolImageParts(
      {
        content: [
          { type: "image", mime_type: "image/png", data: TINY_PNG_BASE64, name: "from-name" },
          { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }, // duplicate URL -> deduped
          { type: "image", uri: "https://example.com/a.png" },
          { type: "image", url: "javascript:alert(1)" },
          { type: "image", uri: "file:///etc/passwd" },
          { type: "image", mimeType: "image/svg+xml", data: "PHN2Zz4=" },
        ],
        rawOutput: {
          content: [
            { type: "image", url: "https://example.com/a.png" }, // duplicate across content/rawOutput -> deduped
            { type: "image", url: "https://example.com/b.png" },
          ],
        },
      },
      "fallback-alt",
    );
    expect(extracted).toEqual([
      { type: "image", url: `data:image/png;base64,${TINY_PNG_BASE64}`, alt: "from-name" },
      { type: "image", url: "https://example.com/a.png", alt: "fallback-alt" },
      { type: "image", url: "https://example.com/b.png", alt: "fallback-alt" },
    ]);

    // Array & string rawOutput paths.
    expect(extractAcpToolImageParts({
      rawOutput: [{ type: "image", uri: "https://example.com/arr.png" }],
    })).toEqual([{ type: "image", url: "https://example.com/arr.png" }]);
    expect(extractAcpToolImageParts({
      rawOutput: "no media here",
    })).toEqual([]);
  });

  it("maps every NormalizedThread entry type, tool kind, optional field, and status without dropping fields", () => {
    const toolCommand: NormalizedToolCall = {
      id: "tc-cmd",
      kind: "command",
      label: "Run tests",
      locations: [{ path: "/repo/a.ts" }],
      command: {
        displayCommand: "pnpm test",
        rawCommand: "pnpm exec vitest run",
        cwd: "/repo",
        output: "all passed",
        exitCode: 0,
      },
    } as NormalizedToolCall;
    const toolWrite: NormalizedToolCall = {
      id: "tc-write",
      kind: "write",
      label: "Edit file",
      fileDiff: { kind: "update", diff: "+hi", additions: 1, removals: 0 },
    } as NormalizedToolCall;
    const toolOther: NormalizedToolCall = {
      id: "tc-other",
      kind: "other",
      label: "Inspect",
    } as NormalizedToolCall;

    expect(normalizedToolCallToReplayDetail(toolCommand)).toEqual({
      id: "tc-cmd",
      kind: "command",
      label: "Run tests",
      path: "/repo/a.ts",
      command: {
        displayCommand: "pnpm test",
        rawCommand: "pnpm exec vitest run",
        cwd: "/repo",
        output: "all passed",
        exitCode: 0,
      },
    });
    expect(normalizedToolCallToReplayDetail(toolWrite)).toEqual({
      id: "tc-write",
      kind: "write",
      label: "Edit file",
      fileDiff: { kind: "update", diff: "+hi", additions: 1, removals: 0 },
    });
    expect(normalizedToolCallToReplayDetail(toolOther)).toEqual({
      id: "tc-other",
      kind: "read",
      label: "Inspect",
    });

    const thread: NormalizedThread = {
      status: "active",
      lastUserMessage: "hi",
      lastAssistantMessage: "hello",
      messages: [
        { id: "m1", role: "user", text: "hi" },
        { id: "m2", role: "system", text: "sys" },
        { id: "m3", role: "assistant", text: "hello" },
      ],
      entries: [
        { type: "message", id: "m1", role: "user", text: "hi" },
        { type: "message", id: "m2", role: "system", text: "sys" },
        { type: "reasoning", id: "r1", summary: "think", content: "detail", status: "completed" },
        { type: "reasoning", id: "r2", summary: "think2", content: "detail2" },
        { type: "activity", id: "a1", summary: "Working", status: "pending", toolCalls: [toolCommand] },
        { type: "activity", id: "a2", summary: "Done", status: "completed", toolCalls: [toolWrite, toolOther] },
        { type: "plan", id: "p1", explanation: "Why", markdown: "- Step 1", steps: [{ step: "Step 1", status: "in_progress" }] },
        { type: "plan", id: "p2", steps: [{ step: "Step 2", status: "completed" }] },
      ],
    } as unknown as NormalizedThread;

    const replay = normalizedThreadToReplay(thread);
    expect(replay.threadStatus).toBe("active");
    expect(replay.lastUserMessage).toBe("hi");
    expect(replay.lastAssistantMessage).toBe("hello");
    expect(replay.pagination).toEqual({ supportsPagination: false, hasPreviousPage: false });
    expect(replay.messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(replay.entries[1]).toEqual({ type: "message", id: "m2", role: "assistant", text: "sys" });
    expect(replay.entries[2]).toEqual({ type: "reasoning", id: "r1", summary: "think", content: "detail", status: "completed" });
    expect("status" in replay.entries[3]!).toBe(false);
    expect(replay.entries[4]).toMatchObject({ type: "activity", id: "a1", status: "in_progress" });
    expect(replay.entries[5]).toMatchObject({ type: "activity", id: "a2", status: "completed" });
    expect(replay.entries[6]).toEqual({
      type: "plan",
      id: "p1",
      explanation: "Why",
      markdown: "- Step 1",
      steps: [{ step: "Step 1", status: "in_progress" }],
    });
    expect("explanation" in replay.entries[7]!).toBe(false);
    expect("markdown" in replay.entries[7]!).toBe(false);

    // Status mapping matrix: active, unknown, idle, undefined -> idle.
    for (const [input, expected] of [
      ["active", "active"],
      ["unknown", "unknown"],
      ["idle", "idle"],
      [undefined, "idle"],
    ] as const) {
      const mapped = normalizedThreadToReplay({
        entries: [],
        messages: [],
        ...(input ? { status: input } : {}),
      } as unknown as NormalizedThread);
      expect(mapped.threadStatus).toBe(expected);
      expect("lastUserMessage" in mapped).toBe(false);
      expect("lastAssistantMessage" in mapped).toBe(false);
    }
  });
});
