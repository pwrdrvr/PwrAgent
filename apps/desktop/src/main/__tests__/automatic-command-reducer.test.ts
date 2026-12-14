import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTOMATIC_TOKEN_MISER_DEFAULT_THRESHOLD_BYTES,
  AutomaticCommandTokenMiser,
  buildAutomaticCommandWrapper,
  buildAutomaticHelperInput,
  buildDeterministicCommandDigest,
  classifyAutomaticCommandEligibility,
  isInspectionCommand,
} from "../token-miser/automatic-command-reducer";
import {
  estimateTokenCount,
  TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_CLAUDE_ERROR_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES,
  TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES,
} from "../token-miser/token-miser-types";
import { createClaudePermissionHandler } from "../claude/claude-permissions";
import { claudeTokenMiserHooks } from "../claude/claude-token-miser-hooks";
import { buildTokenMiserToolDefinitions } from "../agent-tools/token-miser-agent-tools";
import { TokenMiserHookBridge } from "../token-miser/token-miser-hook-bridge";
import { TokenMiserService } from "../token-miser/token-miser-service";
import {
  buildTaskMonitorUsageLine,
  buildTokenMiserSubAgentAccounting,
} from "../app-server/thread-usage-math";
import { TestTokenMiserStore } from "./token-miser-test-store";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("provider-cap-aware TokenMiserStore accounting", () => {
  it("caps baselineParentTokens for claude and acp:antigravity on both automatic stage() and bounded captures", async () => {
    const dir = await makeTempDir("tm-store-cap-");
    const store = new TestTokenMiserStore(dir);
    const hugeOutput = "x".repeat(200_000);

    const agStaged = await store.stage({
      backend: "acp:antigravity",
      threadId: "cap-ag",
      turnId: "t1",
      toolUseId: "call-1",
      toolName: "run_command",
      output: hugeOutput,
      replacementCharacters: 600,
      summary: { summary: "summarized", usefulDetails: [] },
      disposition: "summarized",
    });
    expect(agStaged.metadata.baselineParentTokens).toBe(
      estimateTokenCount(TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES),
    );
    agStaged.discard();

    const clStaged = await store.stage({
      backend: "claude",
      threadId: "cap-cl",
      turnId: "t1",
      toolUseId: "call-2",
      toolName: "Bash",
      output: hugeOutput,
      replacementCharacters: 600,
      summary: { summary: "summarized", usefulDetails: [] },
      disposition: "summarized",
    });
    expect(clStaged.metadata.baselineParentTokens).toBe(
      estimateTokenCount(TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES),
    );
    clStaged.discard();

    store.recordBoundedCommandDelivery({
      caller: { backend: "acp:antigravity", threadId: "cap-ag", turnId: "t1" },
      objectId: "o1",
      itemId: "item-1",
      originalBytes: 250_000,
      deliveredBytes: 1_200,
    });
    const agCaptures = await store.listMetadata("cap-ag");
    expect(agCaptures).toHaveLength(1);
    expect(agCaptures[0]!.baselineParentTokens).toBe(
      estimateTokenCount(TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES),
    );

    store.recordBoundedCommandDelivery({
      caller: { backend: "claude", threadId: "cap-cl", turnId: "t1" },
      objectId: "o2",
      itemId: "item-2",
      originalBytes: 250_000,
      deliveredBytes: 1_200,
    });
    const clCaptures = await store.listMetadata("cap-cl");
    expect(clCaptures).toHaveLength(1);
    expect(clCaptures[0]!.baselineParentTokens).toBe(
      estimateTokenCount(TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES),
    );
  });
});

describe.skipIf(process.platform === "win32")("automatic command Token Miser end-to-end execution", () => {
  it("keeps the original wrapper when a Codex capture is prepared again before completion", async () => {
    const store = new TestTokenMiserStore(await makeTempDir("tm-repeat-codex-"));
    const reducer = new AutomaticCommandTokenMiser({ store, isEnabledForThread: async () => true });
    cleanups.push(() => reducer.close());
    const request = {
      backend: "codex" as const, threadId: "thread", turnId: "turn", toolUseId: "call",
      toolName: "Bash", command: "printf 'fixture\\n'",
    };
    const first = await reducer.prepareCommand(request);
    expect(first).toBeDefined();
    const repeated = await reducer.prepareCommand({ ...request });
    expect(repeated).toEqual(first);
    expect(reducer.activeSlotCount).toBe(1);
  });

  it("reserves capture slots before concurrent Codex hooks open their files", async () => {
    const store = new TestTokenMiserStore(await makeTempDir("tm-codex-burst-"));
    const reducer = new AutomaticCommandTokenMiser({ store, isEnabledForThread: async () => true });
    cleanups.push(() => reducer.close());
    const request = {
      backend: "codex" as const, threadId: "thread", turnId: "turn", toolName: "Bash", command: "printf 'fixture\\n'",
    };
    const opening = Promise.all(Array.from({ length: 40 }, (_, index) =>
      reducer.prepareCommand({ ...request, toolUseId: `call-${index}` })));
    const duplicate = reducer.prepareCommand({ ...request, toolUseId: "call-0" });
    const burst = await opening;
    expect(burst.filter(Boolean)).toHaveLength(32);
    expect(reducer.activeSlotCount).toBe(32);
    expect(await duplicate).toEqual(burst[0]);
    await reducer.discardToolCall("codex", "thread", "call-0");
    expect(await reducer.prepareCommand({ ...request, toolUseId: "spare" })).toBeDefined();
    expect(reducer.activeSlotCount).toBe(32);
  });

  it("keeps small output on the zero-IPC fast path with zero stored rows", async () => {
    const dir = await makeTempDir("tm-fast-");
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
    });
    cleanups.push(() => reducer.close());

    const prepared = await reducer.prepareCommand({
      backend: "acp:antigravity",
      threadId: "t-fast",
      turnId: "turn-1",
      toolUseId: "call-1",
      toolName: "run_command",
      command: "printf 'hello world\\n'",
    });
    expect(prepared).toBeDefined();
    const { stdout } = await execFileAsync("/bin/sh", ["-c", prepared!.wrappedCommand], { encoding: "utf8" });
    expect(stdout).toBe("hello world\n");

    const confirmed = await reducer.confirmToolCompletion({
      backend: "acp:antigravity",
      threadId: "t-fast",
      toolUseId: "call-1",
      output: stdout,
    });
    expect(confirmed).toBe(false);
    expect(await store.listMetadata("t-fast")).toEqual([]);
  });

  it.each([
    { backend: "acp:antigravity" as const, exitCode: 0, expectedCap: TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES },
    { backend: "acp:antigravity" as const, exitCode: 1, expectedCap: TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES },
    { backend: "claude" as const, exitCode: 0, expectedCap: TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES },
    { backend: "claude" as const, exitCode: 1, expectedCap: TOKEN_MISER_CLAUDE_ERROR_MODEL_VISIBLE_CAP_BYTES },
    { backend: "codex" as const, exitCode: 0, expectedCap: TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES },
    { backend: "codex" as const, exitCode: 1, expectedCap: TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES },
  ])("reduces noisy $backend command (exit $exitCode), preserves exit status & error details, and commits only on confirmation", async ({
    backend,
    exitCode,
    expectedCap,
  }) => {
    const dir = await makeTempDir(`tm-run-${backend}-`);
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      resolveParentModel: async () => ({
        model: backend === "claude"
          ? "claude-sonnet-5-5"
          : backend === "codex"
            ? "gpt-5.4"
            : "gemini-4-neon",
      }),
    });
    cleanups.push(() => reducer.close());

    const fixturePath = path.join(dir, "noisy.mjs");
    await fs.writeFile(
      fixturePath,
      [
        "for (let i = 1; i <= 500; i++) {",
        "  console.log(`ok ${i} - verbose noisy test output line number ${i} padding-0123456789abcdef0123456789`);",
        "}",
        ...(exitCode !== 0
          ? [
              "console.error('AssertionError [ERR_ASSERTION]: expected 7 to equal 9 at noisy.mjs:42');",
              "process.exit(1);",
            ]
          : []),
      ].join("\n"),
      "utf8",
    );

    const prepared = await reducer.prepareCommand({
      backend,
      threadId: "t-noisy",
      turnId: "turn-1",
      toolUseId: "call-noisy",
      toolName: backend === "acp:antigravity" ? "run_command" : "Bash",
      command: `node ${JSON.stringify(fixturePath)}`,
    });
    expect(prepared).toBeDefined();

    let stdout: string;
    let actualCode = 0;
    try {
      const result = await execFileAsync("/bin/sh", ["-c", prepared!.wrappedCommand], { encoding: "utf8" });
      stdout = result.stdout;
    } catch (error) {
      const err = error as { stdout?: string; code?: number };
      stdout = err.stdout ?? "";
      actualCode = typeof err.code === "number" ? err.code : -1;
    }

    expect(actualCode).toBe(exitCode);
    expect(stdout).toContain("Output reference: o1");
    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThan(expectedCap);
    if (exitCode !== 0) {
      expect(stdout).toContain("AssertionError [ERR_ASSERTION]: expected 7 to equal 9");
    }

    // Before confirmation, nothing is committed to metadata.
    expect(await store.listMetadata("t-noisy")).toEqual([]);

    const confirmed = await reducer.confirmToolCompletion({
      backend,
      threadId: "t-noisy",
      toolUseId: "call-noisy",
      output: stdout,
    });
    expect(confirmed).toBe(true);

    const rows = await store.listMetadata("t-noisy");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.backend ?? "codex").toBe(backend);
    expect(row.disposition).toBe("summarized");
    expect(row.baselineParentTokens).toBe(estimateTokenCount(expectedCap));
    expect(row.replacementCharacters).toBeLessThan(expectedCap);

    // Pricing math must price deterministic reductions cleanly with gateCostMicros = 0 and positive savingsMicros.
    const priced = buildTokenMiserSubAgentAccounting({ entry: row });
    expect(priced).toBeDefined();
    expect(priced!.gateCostMicros).toBe(0);
    expect(priced!.decisionSource).toBe("policy");
    expect(priced!.savingsMicros).toBeGreaterThan(0);
    if (backend === "claude") {
      // Multi-model Claude turn lines (e.g. auxiliary Haiku + primary Opus) must still price cleanly.
      const multiModelPriced = buildTokenMiserSubAgentAccounting({
        entry: { ...row, parentModel: undefined },
        parentUsageLine: {
          model: "claude-haiku-5-5, claude-opus-5-5",
        } as Parameters<typeof buildTokenMiserSubAgentAccounting>[0]["parentUsageLine"],
      });
      expect(multiModelPriced).toBeDefined();
      expect(multiModelPriced!.originalModel).toBe("claude-opus-5-5");
      expect(multiModelPriced!.savingsMicros).toBeGreaterThan(0);
    }

    // Exact retrieval via MCP/direct delivery works for codex, claude, and acp:antigravity
    // without the legacy Codex XML wrapper, and confirms retrievedCharacters.
    const tools = buildTokenMiserToolDefinitions(
      store,
      undefined,
      undefined,
      backend === "codex" ? { directDelivery: true } : undefined,
    );
    const searchTool = tools.find((tool) => tool.name === "search_token_miser_output")!;
    const readTool = tools.find((tool) => tool.name === "read_token_miser_output")!;
    const searchResult = await searchTool.dispatch(
      { objectId: "o1", query: "line number 250" },
      { backend, threadId: "t-noisy", turnId: "turn-1", transport: "mcp" },
    );
    expect(searchResult.ok).toBe(true);
    const searchText = searchResult.contentItems?.[0]?.type === "inputText" ? searchResult.contentItems[0].text : "";
    expect(searchText).toContain("line number 250");
    expect(searchText).not.toContain("<pwragent_token_miser_retrieval");

    const readResult = await readTool.dispatch(
      { objectId: "o1", startLine: 1, endLine: 3 },
      { backend, threadId: "t-noisy", turnId: "turn-1", transport: "mcp" },
    );
    expect(readResult.ok).toBe(true);
    const readText = readResult.contentItems?.[0]?.type === "inputText" ? readResult.contentItems[0].text : "";
    expect(readText).toContain("line number 1");

    const updated = await store.readMetadata(row.objectId, "t-noisy");
    expect(updated?.retrievedCharacters).toBeGreaterThan(0);
  });

  it("writes zero rows when a prepared command is rejected or unconfirmed", async () => {
    const dir = await makeTempDir("tm-reject-");
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
    });
    cleanups.push(() => reducer.close());

    const prepared = await reducer.prepareCommand({
      backend: "claude",
      threadId: "t-rej",
      turnId: "turn-1",
      toolUseId: "call-rej",
      toolName: "Bash",
      command: "node -e \"console.log('x'.repeat(20000))\"",
    });
    expect(prepared).toBeDefined();

    await reducer.confirmToolCompletion({
      backend: "claude",
      threadId: "t-rej",
      toolUseId: "call-rej",
      rejected: true,
    });
    expect(reducer.activeSlotCount).toBe(0);
    expect(await store.listMetadata("t-rej")).toEqual([]);
  });

  it("fails open with verbatim output and exact exit code when host does not respond", async () => {
    const dir = await makeTempDir("tm-failopen-");
    const outPath = path.join(dir, "out");
    const donePath = path.join(dir, "done");
    const respPath = path.join(dir, "resp");
    const readyPath = path.join(dir, "ready");
    await Promise.all([
      fs.writeFile(outPath, "", { mode: 0o600 }),
      fs.writeFile(donePath, "", { mode: 0o600 }),
      fs.writeFile(respPath, "", { mode: 0o600 }),
      fs.writeFile(readyPath, "", { mode: 0o600 }),
    ]);

    const wrapped = buildAutomaticCommandWrapper({
      command: "node -e \"console.log('A'.repeat(4000)); process.exit(3);\"",
      shellMode: "subshell",
      outPath,
      donePath,
      respPath,
      readyPath,
      thresholdBytes: 100,
      maxWaitIterations: 3,
    });

    let stdout: string;
    let code = 0;
    try {
      const res = await execFileAsync("/bin/sh", ["-c", wrapped], { encoding: "utf8" });
      stdout = res.stdout;
    } catch (error) {
      const err = error as { stdout?: string; code?: number };
      stdout = err.stdout ?? "";
      code = typeof err.code === "number" ? err.code : -1;
    }
    expect(code).toBe(3);
    expect(stdout).toBe(`${"A".repeat(4000)}\n`);
  });

  it("preserves cwd in Claude brace-mode persistent shell and preserves original command in permission card", async () => {
    const dir = await makeTempDir("tm-claude-perm-");
    const subDir = path.join(dir, "sub");
    await fs.mkdir(subDir);
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
    });
    cleanups.push(() => reducer.close());

    const originalCommand = `cd ${JSON.stringify(subDir)} && echo ok`;
    const hooks = claudeTokenMiserHooks({
      prepareBashCommand: async (params) =>
        await reducer.prepareCommand({
          backend: "claude",
          threadId: "t-cl",
          turnId: "turn-1",
          toolUseId: params.toolUseId,
          toolName: "Bash",
          command: params.command,
          runInBackground: params.runInBackground,
        }),
      confirmBashCompletion: async (params) => {
        await reducer.confirmToolCompletion({
          backend: "claude",
          threadId: "t-cl",
          toolUseId: params.toolUseId,
          output: params.output,
          rejected: params.rejected,
        });
      },
      reducePostToolUseOutput: async (params) =>
        await reducer.reducePostToolUseOutput({
          backend: "claude",
          threadId: "t-cl",
          turnId: "turn-1",
          toolUseId: params.toolUseId,
          toolName: params.toolName,
          commandLabel: params.commandLabel,
          output: params.output,
        }),
    });

    // 1. PreToolUse wraps Bash without setting permissionDecision.
    const preHook = hooks.PreToolUse![0]!.hooks[0]!;
    const preResult = await preHook(
      {
        hook_event_name: "PreToolUse",
        session_id: "s1",
        transcript_path: "/tmp/t",
        cwd: dir,
        tool_name: "Bash",
        tool_input: { command: originalCommand },
        tool_use_id: "tu-1",
      },
      "tu-1",
      { signal: new AbortController().signal },
    );
    const specific = (preResult as { hookSpecificOutput?: { updatedInput?: { command?: string }; permissionDecision?: string } }).hookSpecificOutput;
    expect(specific?.permissionDecision).toBeUndefined();
    const wrappedCommand = specific?.updatedInput?.command;
    expect(wrappedCommand).toBeDefined();
    expect(wrappedCommand).not.toBe(originalCommand);

    // 2. Permission handler shows ORIGINAL unwrapped command, NOT the wrapper!
    const seenCommands: string[] = [];
    const deniedCalls: string[] = [];
    const canUseTool = createClaudePermissionHandler({
      threadId: "t-cl",
      turnId: () => "turn-1",
      resolveOriginalBashCommand: (toolUseId) => reducer.getOriginalCommand("claude", "t-cl", toolUseId),
      onToolDenied: (toolUseId) => {
        deniedCalls.push(toolUseId);
        void reducer.confirmToolCompletion({ backend: "claude", threadId: "t-cl", toolUseId, rejected: true });
      },
      request: async (req) => {
        if (req.method === "item/commandExecution/requestApproval" && typeof req.params.command === "string") {
          seenCommands.push(req.params.command);
        }
        return { decision: "accept" };
      },
      cancelRequest: async () => undefined,
    });

    const perm = await canUseTool("Bash", { command: wrappedCommand! }, {
      signal: new AbortController().signal,
      toolUseID: "tu-1",
      requestId: "req-1",
    });
    expect(perm?.behavior).toBe("allow");
    expect(seenCommands).toEqual([originalCommand]);

    // 3. Running the brace-wrapped command in one shell preserves cwd for the next command.
    const { stdout } = await execFileAsync(
      "/bin/sh",
      ["-c", `${wrappedCommand!}\npwd -P`],
      { cwd: dir, encoding: "utf8" },
    );
    expect(stdout.trim().split("\n").pop()).toBe(await fs.realpath(subDir));

    // 4. PostToolUse reduces oversized Grep output via updatedToolOutput.
    const postHook = hooks.PostToolUse![0]!.hooks[0]!;
    const bigGrep = Array.from({ length: 250 }, (_, i) => `src/file-${i}.ts:${i + 1}: match padding 0123456789abcdef0123456789`).join("\n");
    const grepResult = await postHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s1",
        transcript_path: "/tmp/t",
        cwd: dir,
        tool_name: "Grep",
        tool_input: { pattern: "match" },
        tool_response: bigGrep,
        tool_use_id: "tu-grep",
      },
      "tu-grep",
      { signal: new AbortController().signal },
    );
    const updatedOut = (grepResult as { hookSpecificOutput?: { updatedToolOutput?: string } }).hookSpecificOutput?.updatedToolOutput;
    expect(typeof updatedOut).toBe("string");
    expect(updatedOut).toContain("Output reference: o1");
    expect(Buffer.byteLength(updatedOut!, "utf8")).toBeLessThan(Buffer.byteLength(bigGrep, "utf8"));

    // 5. Denying a wrapped Bash command fires onToolDenied and leaves no leaked slot.
    const pre2 = await preHook(
      {
        hook_event_name: "PreToolUse",
        session_id: "s1",
        transcript_path: "/tmp/t",
        cwd: dir,
        tool_name: "Bash",
        tool_input: { command: "echo denied" },
        tool_use_id: "tu-deny",
      },
      "tu-deny",
      { signal: new AbortController().signal },
    );
    const wrapped2 = (pre2 as { hookSpecificOutput?: { updatedInput?: { command?: string } } }).hookSpecificOutput?.updatedInput?.command;
    expect(wrapped2).toBeDefined();
    const denyHandler = createClaudePermissionHandler({
      threadId: "t-cl",
      turnId: () => "turn-1",
      resolveOriginalBashCommand: (toolUseId) => reducer.getOriginalCommand("claude", "t-cl", toolUseId),
      onToolDenied: (toolUseId) => {
        deniedCalls.push(toolUseId);
        void reducer.confirmToolCompletion({ backend: "claude", threadId: "t-cl", toolUseId, rejected: true });
      },
      request: async () => ({ decision: "decline" }),
      cancelRequest: async () => undefined,
    });
    const deniedPerm = await denyHandler("Bash", { command: wrapped2 ?? "" }, {
      signal: new AbortController().signal,
      toolUseID: "tu-deny",
      requestId: "req-2",
    });
    expect(deniedPerm?.behavior).toBe("deny");
    expect(deniedCalls).toEqual(["tu-deny"]);
  });

  it("handles Antigravity PreToolUse over the loopback bridge and fails open with decision=ask", async () => {
    const dir = await makeTempDir("tm-ag-bridge-");
    const store = new TestTokenMiserStore(dir);
    const service = new TokenMiserService({
      store,
      isEnabled: () => true,
      isEnabledByDefault: () => true,
      generateSummary: async () => ({ status: "unavailable", reason: "test" }),
    });
    const handler = vi.fn(async (payload: unknown) => {
      const record = payload as { toolCall?: { args?: { CommandLine?: string } } };
      if (record.toolCall?.args?.CommandLine === "throw") {
        throw new Error("boom");
      }
      return {
        decision: "ask" as const,
        overwrite: { CommandLine: "wrapped-cmd" },
      };
    });
    const bridge = new TokenMiserHookBridge({
      stateDir: dir,
      service,
      handleAntigravityPreToolUse: handler,
    });
    cleanups.push(() => bridge.close());
    const descriptor = await bridge.start();
    const targetUrl = new URL("/v1/antigravity/pre-tool-use", descriptor.url).toString();

    const okRes = await fetch(targetUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${descriptor.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        conversationId: "conv-1",
        toolCall: { id: "tc-1", name: "run_command", args: { CommandLine: "node --test" } },
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      hookOutput: {
        decision: "ask",
        overwrite: { CommandLine: "wrapped-cmd" },
      },
    });

    const errRes = await fetch(targetUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${descriptor.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        conversationId: "conv-1",
        toolCall: { id: "tc-2", name: "run_command", args: { CommandLine: "throw" } },
      }),
    });
    expect(errRes.status).toBe(200);
    expect(await errRes.json()).toEqual({ hookOutput: { decision: "ask" } });
  });

  it("isolates TokenMiserStore active turns and retrievals across backends sharing a thread ID", async () => {
    const dir = await makeTempDir("tm-cross-backend-");
    const store = new TestTokenMiserStore(dir);
    const sharedThreadId = "shared-thread";

    store.startTurn(sharedThreadId, "codex-turn-1", "codex");
    store.startTurn(sharedThreadId, "ag-turn-1", "acp:antigravity");
    store.startTurn(sharedThreadId, "claude-turn-1", "claude");

    const codexHandle = store.issueOutputHandle();
    const agHandle = store.issueOutputHandle();
    const claudeHandle = store.issueOutputHandle();

    await store.store({
      handle: codexHandle,
      backend: "codex",
      threadId: sharedThreadId,
      turnId: "codex-turn-1",
      toolUseId: "c-1",
      toolName: "exec_command",
      output: "codex-secret-line",
      replacementCharacters: 10,
      summary: { summary: "Codex", usefulDetails: [] },
    });
    await store.store({
      handle: agHandle,
      backend: "acp:antigravity",
      threadId: sharedThreadId,
      turnId: "ag-turn-1",
      toolUseId: "a-1",
      toolName: "run_command",
      output: "antigravity-secret-line",
      replacementCharacters: 10,
      summary: { summary: "Antigravity", usefulDetails: [] },
    });
    await store.store({
      handle: claudeHandle,
      backend: "claude",
      threadId: sharedThreadId,
      turnId: "claude-turn-1",
      toolUseId: "cl-1",
      toolName: "Bash",
      output: "claude-secret-line",
      replacementCharacters: 10,
      summary: { summary: "Claude", usefulDetails: [] },
    });

    // Advancing one backend's turn must not evict another backend's originals.
    store.startTurn(sharedThreadId, "ag-turn-2", "acp:antigravity");
    expect(await store.readLines({ objectId: agHandle, threadId: sharedThreadId, backend: "acp:antigravity" })).toBeUndefined();
    expect((await store.readLines({ objectId: codexHandle, threadId: sharedThreadId, backend: "codex" }))?.text).toBe("codex-secret-line");
    expect((await store.readLines({ objectId: claudeHandle, threadId: sharedThreadId, backend: "claude" }))?.text).toBe("claude-secret-line");

    // Cross-backend retrieval and direct confirmation are rejected even with the same threadId.
    expect(await store.readLines({ objectId: codexHandle, threadId: sharedThreadId, backend: "acp:antigravity" })).toBeUndefined();
    expect(await store.readAll({ objectId: codexHandle, threadId: sharedThreadId, backend: "claude" })).toBeUndefined();
    expect(await store.search({ objectId: claudeHandle, threadId: sharedThreadId, backend: "codex", query: "claude" })).toBeUndefined();
    expect(await store.confirmDirectRetrieval({ objectId: codexHandle, threadId: sharedThreadId, backend: "claude", bytes: 10 })).toBe(false);
    expect(await store.confirmDirectRetrieval({ objectId: claudeHandle, threadId: sharedThreadId, backend: "claude", bytes: 10 })).toBe(true);
  });

  it("captures ANSI-colored failure and summary lines in deterministic digests", () => {
    const noise = "ok 1 - passing noisy line with padding 0123456789abcdef\n".repeat(120);
    const ansiFailure = [
      "\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m apps/desktop/src/main/__tests__/foo.test.ts > fails on CJK 日本語",
      "\u001b[31m✖ expected 42 to equal 43\u001b[39m",
      "\u001b[31m Test Files \u001b[39m 1 failed (1)",
    ].join("\n");
    const digest = buildDeterministicCommandDigest({
      command: "pnpm vitest run",
      exitCode: 1,
      output: `${noise}${ansiFailure}\n${noise}`,
      handle: "o1",
      providerCapBytes: 10_240,
    });
    expect(digest).toBeDefined();
    expect(digest!.text).toContain("Errors / failures:");
    expect(digest!.text).toContain("Summary lines:");
    expect(digest!.text).toContain("foo.test.ts");
    expect(digest!.text).not.toContain("\u001b[");
  });

  it("rejects trailing backslash and unsafe Claude brace-mode mutations", () => {
    expect(classifyAutomaticCommandEligibility({
      backend: "claude",
      command: "echo hello \\",
      platform: "darwin",
    })).toEqual({ eligible: false, reason: "trailing_backslash" });
    expect(classifyAutomaticCommandEligibility({
      backend: "claude",
      command: "export PATH=/nonexistent && ls",
      platform: "darwin",
    })).toEqual({ eligible: false, reason: "shell_state_unsafe_for_brace" });
    expect(classifyAutomaticCommandEligibility({
      backend: "claude",
      command: "cd /tmp && set -e && false",
      platform: "darwin",
    })).toEqual({ eligible: false, reason: "shell_state_unsafe_for_brace" });
  });

  it.skipIf(process.platform === "win32")("wrapper survives noclobber, shadowed aliases, and CJK/Arabic/emoji output", async () => {
    const dir = await makeTempDir("tm-noclobber-");
    const outPath = path.join(dir, "a.out");
    const donePath = path.join(dir, "a.done");
    const respPath = path.join(dir, "a.resp");
    const readyPath = path.join(dir, "a.ready");
    await Promise.all([outPath, donePath, respPath, readyPath].map((p) => fs.writeFile(p, "")));

    const wrapped = buildAutomaticCommandWrapper({
      command: "printf '%s\\n' '日本語 العربية 👨‍👩‍👧‍👦 𠮷'",
      shellMode: "subshell",
      outPath,
      donePath,
      respPath,
      readyPath,
      thresholdBytes: 2_000,
    });
    const script = [
      "set -C",
      "cat() { echo SHADOWED_CAT; }",
      "wc() { echo SHADOWED_WC; }",
      "tr() { echo SHADOWED_TR; }",
      "rm() { echo SHADOWED_RM; }",
      wrapped,
    ].join("\n");
    const { stdout } = await execFileAsync("/bin/sh", ["-c", script]);
    expect(stdout.trim()).toBe("日本語 العربية 👨‍👩‍👧‍👦 𠮷");
    await expect(fs.stat(outPath)).rejects.toThrow();
  });

  it.skipIf(process.platform === "win32")("preserves valid UTF-8 without U+FFFD on >1MiB CJK/Arabic/emoji captures, rejects o1/o10 collisions, and races safely with endTurn", async () => {
    const dir = await makeTempDir("tm-mbt-reg-");
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      thresholdBytes: 500,
    });
    cleanups.push(() => reducer.close());

    store.startTurn("t-utf8", "turn-1", "claude");
    const prepared = await reducer.prepareCommand({
      backend: "claude",
      threadId: "t-utf8",
      turnId: "turn-1",
      toolUseId: "tu-huge",
      toolName: "Bash",
      command: "node huge-cjk.mjs",
    });
    expect(prepared).toBeDefined();
    const outPath = prepared!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;
    const donePath = prepared!.wrappedCommand.match(/'([^']+\.done)'/)![1]!;
    const respPath = prepared!.wrappedCommand.match(/'([^']+\.resp)'/)![1]!;
    const readyPath = prepared!.wrappedCommand.match(/'([^']+\.ready)'/)![1]!;

    const hugeLine = "日本語العربية👨‍👩‍👧‍👦𠮷\n";
    const repeats = Math.ceil(1_250_000 / Buffer.byteLength(hugeLine, "utf8"));
    await fs.writeFile(outPath, hugeLine.repeat(repeats), "utf8");
    await fs.writeFile(donePath, "0\n", "utf8");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const st = await fs.stat(readyPath).catch(() => undefined);
      if (st && st.size > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const respText = await fs.readFile(respPath, "utf8");
    const handle = respText.match(/Output reference: (o\d+) \(/)?.[1];
    expect(handle).toBeDefined();
    // Node must not prematurely unlink outPath while the shell may still race into fail-open `cat ${out}`.
    expect((await fs.stat(outPath)).size).toBeGreaterThan(0);

    // Prefix collision check: handle "o1" must not confirm against "o10".
    const prefixCollision = await reducer.prepareCommand({
      backend: "acp:antigravity",
      threadId: "t-prefix",
      turnId: "turn-1",
      toolUseId: "tu-prefix",
      toolName: "run_command",
      command: "echo noisy",
    });
    const pOut = prefixCollision!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;
    const pDone = prefixCollision!.wrappedCommand.match(/'([^']+\.done)'/)![1]!;
    const pReady = prefixCollision!.wrappedCommand.match(/'([^']+\.ready)'/)![1]!;
    await fs.writeFile(pOut, "noisy line 0123456789\n".repeat(120), "utf8");
    await fs.writeFile(pDone, "0\n", "utf8");
    const pDeadline = Date.now() + 5_000;
    while (Date.now() < pDeadline) {
      const st = await fs.stat(pReady).catch(() => undefined);
      if (st && st.size > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(await reducer.confirmToolCompletion({
      backend: "acp:antigravity",
      threadId: "t-prefix",
      toolUseId: "tu-prefix",
      output: `Output reference: ${handle}0 (other handle)`,
    })).toBe(false);

    // Concurrent confirmToolCompletion + endTurn must still commit the confirmed reduction and remove temp files.
    const [confirmed] = await Promise.all([
      reducer.confirmToolCompletion({
        backend: "claude",
        threadId: "t-utf8",
        toolUseId: "tu-huge",
        output: respText,
      }),
      reducer.endTurn("claude", "t-utf8", "turn-1"),
    ]);
    expect(confirmed).toBe(true);
    for (const file of [outPath, donePath, respPath, readyPath]) {
      await expect(fs.stat(file)).rejects.toThrow();
    }
    const storedAll = await store.readAll({ objectId: handle!, threadId: "t-utf8", backend: "claude" });
    expect(storedAll).toBeDefined();
    expect(storedAll!.text.includes("\uFFFD")).toBe(false);
  });

  it("identifies code/VCS inspection commands accurately and passes them through under provider cap", async () => {
    expect(isInspectionCommand("git diff")).toBe(true);
    expect(isInspectionCommand("git -C /tmp/repo show HEAD")).toBe(true);
    expect(isInspectionCommand('rg -n "readingAnchor|scrollToBottom;foo&&bar" apps/desktop/src/')).toBe(true);
    expect(isInspectionCommand("cd apps/desktop && sed -n '1,80p' package.json")).toBe(true);
    expect(isInspectionCommand("git status && pnpm test")).toBe(false);
    expect(isInspectionCommand("OXLINT_THREADS=4 pnpm lint:oxlint")).toBe(false);
    expect(isInspectionCommand("node /tmp/repro-race.mjs")).toBe(false);

    // 5 KB default threshold and 40% / 1,536 B minimum savings floor.
    expect(AUTOMATIC_TOKEN_MISER_DEFAULT_THRESHOLD_BYTES).toBe(5_000);
    expect(buildDeterministicCommandDigest({
      command: "node repro.mjs",
      exitCode: 0,
      output: "x".repeat(1_800),
      handle: "o1",
      providerCapBytes: 10_240,
    })).toBeUndefined();

    if (process.platform === "win32") return;
    const dir = await makeTempDir("tm-inspect-cap-");
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
    });
    cleanups.push(() => reducer.close());

    // Under Antigravity's 10,240 B cap: `git diff` (6,800 B) must pass through untouched!
    store.startTurn("t-cap", "turn-1", "acp:antigravity");
    const underCap = await reducer.prepareCommand({
      backend: "acp:antigravity",
      threadId: "t-cap",
      turnId: "turn-1",
      toolUseId: "tu-diff-small",
      toolName: "run_command",
      command: "git diff",
    });
    expect(underCap).toBeDefined();
    const outSmall = underCap!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;
    const doneSmall = underCap!.wrappedCommand.match(/'([^']+\.done)'/)![1]!;
    const respSmall = underCap!.wrappedCommand.match(/'([^']+\.resp)'/)![1]!;
    const readySmall = underCap!.wrappedCommand.match(/'([^']+\.ready)'/)![1]!;
    await fs.writeFile(outSmall, `${"+line of diff code 0123456789\n".repeat(220)}`, "utf8"); // ~6.6 KB <= 10,240 B
    await fs.writeFile(doneSmall, "0\n", "utf8");
    const smallDeadline = Date.now() + 5_000;
    while (Date.now() < smallDeadline) {
      const st = await fs.stat(readySmall).catch(() => undefined);
      if (st && st.size > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect((await fs.readFile(readySmall, "utf8")).trim()).toBe("pass");
    expect((await fs.stat(respSmall)).size).toBe(0);

    // Over Antigravity's 10,240 B cap: `git diff` (22 KB) SHOULD be reduced with a handle.
    const overCap = await reducer.prepareCommand({
      backend: "acp:antigravity",
      threadId: "t-cap",
      turnId: "turn-1",
      toolUseId: "tu-diff-huge",
      toolName: "run_command",
      command: "git diff",
    });
    const outHuge = overCap!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;
    const doneHuge = overCap!.wrappedCommand.match(/'([^']+\.done)'/)![1]!;
    const respHuge = overCap!.wrappedCommand.match(/'([^']+\.resp)'/)![1]!;
    const readyHuge = overCap!.wrappedCommand.match(/'([^']+\.ready)'/)![1]!;
    await fs.writeFile(outHuge, `${"+line of huge diff code 0123456789abcdef\n".repeat(600)}`, "utf8"); // ~24 KB > 10,240 B
    await fs.writeFile(doneHuge, "0\n", "utf8");
    const hugeDeadline = Date.now() + 5_000;
    while (Date.now() < hugeDeadline) {
      const st = await fs.stat(readyHuge).catch(() => undefined);
      if (st && st.size > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const respHugeText = await fs.readFile(respHuge, "utf8");
    expect(respHugeText).toContain("Output reference: o");

    // Claude accounting cap is 30 KB, but inspection pass-through is decoupled at 10 KB:
    // a 15 KB `git diff` on Claude MUST still be reviewed rather than blindly skipped.
    store.startTurn("t-cap", "turn-2", "claude");
    const claudeMid = await reducer.prepareCommand({
      backend: "claude",
      threadId: "t-cap",
      turnId: "turn-2",
      toolUseId: "tu-diff-claude-15k",
      toolName: "Bash",
      command: "git diff",
    });
    const outMid = claudeMid!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;
    const doneMid = claudeMid!.wrappedCommand.match(/'([^']+\.done)'/)![1]!;
    const respMid = claudeMid!.wrappedCommand.match(/'([^']+\.resp)'/)![1]!;
    const readyMid = claudeMid!.wrappedCommand.match(/'([^']+\.ready)'/)![1]!;
    await fs.writeFile(outMid, `${"+line of claude diff code 0123456789abcdef\n".repeat(360)}`, "utf8"); // ~15.5 KB (< 30 KB Claude cap, > 10 KB inspection cap)
    await fs.writeFile(doneMid, "0\n", "utf8");
    const midDeadline = Date.now() + 5_000;
    while (Date.now() < midDeadline) {
      const st = await fs.stat(readyMid).catch(() => undefined);
      if (st && st.size > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(await fs.readFile(respMid, "utf8")).toContain("Output reference: o");
  });

  it.skipIf(process.platform === "win32")("wires helper pass_through accounting and summarization with Gate Compute helperUsage and discard billing", async () => {
    const dir = await makeTempDir("tm-helper-wire-");
    const store = new TestTokenMiserStore(dir);
    let standaloneCalls = 0;
    let mode: "pass_through" | "summarize" = "pass_through";
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      resolveHelper: () => ({
        identity: "fixture",
        label: "fixture helper",
        enrich: async () => undefined,
        evaluateAutomatic: async () => {
          if (mode === "pass_through") {
            return {
              action: "pass_through",
              summary: "Coherent diff/code output needed verbatim.",
              scores: { miss: 0, summary: 0.8, noise: 0.3 },
              helperUsage: {
                model: "gpt-6-luna",
                tokenUsage: { inputTokens: 900, outputTokens: 30, totalTokens: 930 },
              },
              recordStandaloneUsage: async () => { standaloneCalls += 1; },
            };
          }
          return {
            action: "summarize",
            summary: "Summary: 2 Playwright specs failed with timeout in transcript.spec.ts.",
            scores: { miss: 0, summary: 0.9, noise: 0.85 },
            helperUsage: {
              model: "gpt-6-luna",
              tokenUsage: { inputTokens: 1_200, outputTokens: 80, totalTokens: 1_280 },
            },
            recordStandaloneUsage: async () => { standaloneCalls += 1; },
          };
        },
      }),
    });
    cleanups.push(() => reducer.close());

    store.startTurn("t-helper", "turn-1", "acp:antigravity");
    const noisyOutput = `${"ok - passing noisy output padding 0123456789abcdef\n".repeat(250)}FAIL transcript.spec.ts timeout\n`;

    // 1. Helper LLM says pass_through -> original passes through untouched, AND a passed_through gate records helperUsage.
    const p1 = await reducer.prepareCommand({
      backend: "acp:antigravity", threadId: "t-helper", turnId: "turn-1",
      toolUseId: "tu-pass", toolName: "run_command", command: "pnpm test",
    });
    const p1Out = p1!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;
    const p1Done = p1!.wrappedCommand.match(/'([^']+\.done)'/)![1]!;
    const p1Ready = p1!.wrappedCommand.match(/'([^']+\.ready)'/)![1]!;
    await fs.writeFile(p1Out, noisyOutput, "utf8");
    await fs.writeFile(p1Done, "1\n", "utf8");
    for (let i = 0; i < 100 && !(await fs.stat(p1Ready).catch(() => undefined))?.size; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect((await fs.readFile(p1Ready, "utf8")).trim()).toBe("pass");
    expect(await reducer.confirmToolCompletion({
      backend: "acp:antigravity", threadId: "t-helper", toolUseId: "tu-pass", output: noisyOutput,
    })).toBe(true);
    expect(standaloneCalls).toBe(0);
    const afterPass = await store.listMetadata("t-helper");
    expect(afterPass).toHaveLength(1);
    expect(afterPass[0]).toMatchObject({
      disposition: "passed_through",
      helperUsage: { model: "gpt-6-luna" },
    });

    // 2. Decision model says summarize -> prepends Summary, attaches helperUsage, does NOT double-bill standalone usage.
    mode = "summarize";
    const p2 = await reducer.prepareCommand({
      backend: "acp:antigravity", threadId: "t-helper", turnId: "turn-1",
      toolUseId: "tu-sum", toolName: "run_command", command: "pnpm test",
    });
    const p2Out = p2!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;
    const p2Done = p2!.wrappedCommand.match(/'([^']+\.done)'/)![1]!;
    const p2Resp = p2!.wrappedCommand.match(/'([^']+\.resp)'/)![1]!;
    const p2Ready = p2!.wrappedCommand.match(/'([^']+\.ready)'/)![1]!;
    await fs.writeFile(p2Out, noisyOutput, "utf8");
    await fs.writeFile(p2Done, "1\n", "utf8");
    for (let i = 0; i < 100 && !(await fs.stat(p2Ready).catch(() => undefined))?.size; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const resp2 = await fs.readFile(p2Resp, "utf8");
    expect(resp2).toContain("Summary: 2 Playwright specs failed with timeout in transcript.spec.ts.");
    expect(await reducer.confirmToolCompletion({
      backend: "acp:antigravity", threadId: "t-helper", toolUseId: "tu-sum", output: resp2,
    })).toBe(true);
    expect(standaloneCalls).toBe(0);
    const meta = await store.listMetadata("t-helper");
    expect(meta).toHaveLength(2);
    const committed = meta.find((entry) => entry.disposition === "summarized")!;
    expect(committed.helperUsage).toMatchObject({ model: "gpt-6-luna" });

    // 3. If a summarized command is rejected/unconfirmed, standalone usage IS recorded so spent helper compute is never lost.
    const p3 = await reducer.prepareCommand({
      backend: "acp:antigravity", threadId: "t-helper", turnId: "turn-1",
      toolUseId: "tu-discard", toolName: "run_command", command: "pnpm test",
    });
    const p3Out = p3!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;
    const p3Done = p3!.wrappedCommand.match(/'([^']+\.done)'/)![1]!;
    const p3Ready = p3!.wrappedCommand.match(/'([^']+\.ready)'/)![1]!;
    await fs.writeFile(p3Out, noisyOutput, "utf8");
    await fs.writeFile(p3Done, "1\n", "utf8");
    for (let i = 0; i < 100 && !(await fs.stat(p3Ready).catch(() => undefined))?.size; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(await reducer.confirmToolCompletion({
      backend: "acp:antigravity", threadId: "t-helper", toolUseId: "tu-discard", rejected: true,
    })).toBe(false);
    expect(standaloneCalls).toBe(1);

    // 4. Retrieval on an over-cap (>10 KB) output does NOT charge a phantom
    //    extra parent round-trip because Antigravity would have truncated it anyway.
    store.recordParentContextTokens({
      backend: "acp:antigravity",
      threadId: "t-helper",
      usedTokens: 180_000,
    });
    expect(await store.confirmDirectRetrieval({
      objectId: committed.objectId,
      threadId: "t-helper",
      backend: "acp:antigravity",
      bytes: 512,
    })).toBe(true);
    const afterOverCapRetrieval = (await store.readMetadata(committed.objectId, "t-helper"))!;
    expect(afterOverCapRetrieval.retrievedCharacters).toBe(512);
    expect(afterOverCapRetrieval.retrievalRequestCachedTokens).toBeUndefined();

    // 5. Retrieval on an under-cap (<=10 KB) output DOES charge the full
    //    extra round-trip (cached + uncached + output) and turns savings negative.
    const underCapGate = await store.store({
      backend: "acp:antigravity",
      threadId: "t-helper",
      turnId: "turn-1",
      toolUseId: "tu-under-cap",
      toolName: "run_command",
      output: "u".repeat(8_000),
      baselineCharacters: 8_000,
      baselineParentTokenCap: estimateTokenCount(10_240),
      replacementCharacters: 1_200,
      summary: { summary: "Under-cap summary.", usefulDetails: [] },
      parentModel: "gemini-4-neon",
    });
    expect(await store.confirmDirectRetrieval({
      objectId: underCapGate.objectId,
      threadId: "t-helper",
      backend: "acp:antigravity",
      bytes: 8_000,
    })).toBe(true);
    const afterUnderCapRetrieval = (await store.readMetadata(underCapGate.objectId, "t-helper"))!;
    expect(afterUnderCapRetrieval).toMatchObject({
      retrievalRequestCachedTokens: 180_000,
      retrievalRequestUncachedTokens: 9_000,
      retrievalRequestOutputTokens: 1_000,
    });
    const accounting = buildTokenMiserSubAgentAccounting({
      entry: { ...afterUnderCapRetrieval, helperUsage: undefined, parentModel: "gemini-4-neon" },
    });
    expect(accounting).toBeDefined();
    expect(accounting!.savingsMicros).toBeLessThan(0);
  });

  it("classifies multiline shell-state mutations and bare cd as brace mode for Claude while keeping ./script subshell", () => {
    for (const cmd of [
      "echo build\ncd apps/desktop\npnpm test",
      "cd; pnpm test",
      "echo a && cd",
      "echo prep\nexport NODE_OPTIONS=--max-old-space-size=4096\npnpm test",
      "echo prep\nsource ./env.sh\npnpm test",
    ]) {
      expect(classifyAutomaticCommandEligibility({
        backend: "claude",
        command: cmd,
        platform: "darwin",
      })).toEqual({ eligible: true, shellMode: "brace" });
    }
    expect(classifyAutomaticCommandEligibility({
      backend: "claude",
      command: "cd",
      platform: "darwin",
    })).toEqual({ eligible: false, reason: "shell_state_only" });
    expect(classifyAutomaticCommandEligibility({
      backend: "claude",
      command: "./scripts/run-tests.sh",
      platform: "darwin",
    })).toEqual({ eligible: true, shellMode: "subshell" });
  });

  it("passes 48 KB helperInput and over-cap digest budget in reducePostToolUseOutput and isolates post-commit callback errors", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-post-tool-parity-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const store = new TestTokenMiserStore(dir);
    let capturedHelperInput: string | undefined;
    let standaloneCalls = 0;
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      onInterceptionStored: async () => {
        throw new Error("simulated post-commit observer failure");
      },
      resolveHelper: () => ({
        identity: "fixture",
        label: "fixture helper",
        enrich: async () => undefined,
        evaluateAutomatic: async (evidence) => {
          capturedHelperInput = evidence.helperInput;
          return {
            action: "summarize",
            summary: "Summary: " + "Over-cap Claude Grep finding ".repeat(52),
            scores: { miss: 0, summary: 0.9, noise: 0.8 },
            helperUsage: {
              model: "gpt-6-luna",
              tokenUsage: { inputTokens: 9_000, outputTokens: 150, totalTokens: 9_150 },
            },
            recordStandaloneUsage: async () => { standaloneCalls += 1; },
          };
        },
      }),
    });
    cleanups.push(() => reducer.close());

    store.startTurn("t-claude", "turn-1", "claude");
    const overCapGrep = Array.from(
      { length: 720 },
      (_, idx) => `src/file-${idx}.ts:${idx + 10}: match detail ${"x".repeat(40)} line-${idx}\n`,
    ).join("") + "src/target.ts:99: PAST_30KB_CLAUDE_CAP_SENTINEL\n";
    expect(Buffer.byteLength(overCapGrep, "utf8")).toBeGreaterThan(TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES);

    const reduced = await reducer.reducePostToolUseOutput({
      backend: "claude",
      threadId: "t-claude",
      turnId: "turn-1",
      toolUseId: "tu-grep-overcap",
      toolName: "Grep",
      commandLabel: "Grep scrollIntoView",
      output: overCapGrep,
    });
    expect(reduced).toBeDefined();
    expect(capturedHelperInput).toContain("PAST_30KB_CLAUDE_CAP_SENTINEL");
    expect(Buffer.byteLength(reduced!, "utf8")).toBeGreaterThan(2_400);
    expect(Buffer.byteLength(reduced!, "utf8")).toBeLessThanOrEqual(3_200);
    // Post-commit callback failure must NOT double-bill standalone usage or drop reduced output.
    expect(standaloneCalls).toBe(0);
    const stored = await store.listMetadata("t-claude");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.disposition).toBe("summarized");
  });

  it("reduces Claude Glob and default Grep (files_with_matches) filenames[] responses in PostToolUse", async () => {
    const dir = await makeTempDir("tm-claude-glob-grep-");
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
    });
    cleanups.push(() => reducer.close());

    const hooks = claudeTokenMiserHooks({
      prepareBashCommand: async () => undefined,
      confirmBashCompletion: async () => undefined,
      reducePostToolUseOutput: async (params) => reducer.reducePostToolUseOutput({
        backend: "claude",
        threadId: "t-claude-glob",
        turnId: "turn-1",
        ...params,
      }),
    });
    const postHook = hooks.PostToolUse?.[0]?.hooks[0];
    expect(postHook).toBeDefined();

    const filenames = Array.from(
      { length: 220 },
      (_, idx) => `apps/desktop/src/renderer/src/features/example-feature-${idx}/Component_${idx}.tsx`,
    );
    expect(Buffer.byteLength(filenames.join("\n"), "utf8")).toBeGreaterThan(5_000);

    // 1. Glob returns GlobOutput ({ filenames, numFiles, durationMs, truncated }) without `content`.
    const globResult = await postHook!(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Glob",
        tool_use_id: "toolu_glob_1",
        tool_input: { pattern: "**/*.tsx", path: "apps/desktop" },
        tool_response: {
          durationMs: 12,
          numFiles: filenames.length,
          filenames,
          truncated: false,
        },
        session_id: "sess-1",
        transcript_path: "/tmp/t.jsonl",
        cwd: dir,
      } as never,
      "toolu_glob_1",
      { signal: new AbortController().signal },
    );
    const globUpdated = (globResult as {
      hookSpecificOutput?: { updatedToolOutput?: { filenames?: string[]; numFiles?: number } };
    }).hookSpecificOutput?.updatedToolOutput;
    expect(globUpdated?.filenames).toHaveLength(1);
    expect(globUpdated?.filenames?.[0]).toContain("Output reference:");
    expect(globUpdated?.numFiles).toBe(filenames.length);

    // 2. Grep in default files_with_matches mode returns GrepOutput without `content`.
    const grepResult = await postHook!(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Grep",
        tool_use_id: "toolu_grep_1",
        tool_input: { pattern: "useEffect", path: "apps/desktop" },
        tool_response: {
          mode: "files_with_matches",
          numFiles: filenames.length,
          filenames,
        },
        session_id: "sess-1",
        transcript_path: "/tmp/t.jsonl",
        cwd: dir,
      } as never,
      "toolu_grep_1",
      { signal: new AbortController().signal },
    );
    const grepUpdated = (grepResult as {
      hookSpecificOutput?: { updatedToolOutput?: { filenames?: string[]; mode?: string } };
    }).hookSpecificOutput?.updatedToolOutput;
    expect(grepUpdated?.filenames).toHaveLength(1);
    expect(grepUpdated?.filenames?.[0]).toContain("Output reference:");
    expect(grepUpdated?.mode).toBe("files_with_matches");

    // 3. Grep with empty or short unreduced `content` alongside oversized `filenames[]` falls through to `filenames[]`.
    const grepEmptyContentResult = await postHook!(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Grep",
        tool_use_id: "toolu_grep_empty_content",
        tool_input: { pattern: "useMemo", path: "apps/desktop" },
        tool_response: {
          mode: "files_with_matches",
          content: "",
          numFiles: filenames.length,
          filenames,
        },
        session_id: "sess-1",
        transcript_path: "/tmp/t.jsonl",
        cwd: dir,
      } as never,
      "toolu_grep_empty_content",
      { signal: new AbortController().signal },
    );
    const grepEmptyUpdated = (grepEmptyContentResult as {
      hookSpecificOutput?: { updatedToolOutput?: { filenames?: string[]; content?: string } };
    }).hookSpecificOutput?.updatedToolOutput;
    expect(grepEmptyUpdated?.filenames).toHaveLength(1);
    expect(grepEmptyUpdated?.filenames?.[0]).toContain("Output reference:");

    const stored = await store.listMetadata("t-claude-glob");
    expect(stored.map((entry) => entry.toolName).sort()).toEqual(["Glob", "Grep", "Grep"]);
  });

  it("skips PreToolUse Bash wrapping in Claude auto mode, reduces Bash in PostToolUse via updatedToolOutput, and preserves full-access wrapping", async () => {
    const dir = await makeTempDir("tm-claude-auto-");
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      resolveParentModel: async () => ({ model: "claude-sonnet-5-5" }),
    });
    cleanups.push(() => reducer.close());

    let permissionMode: "auto" | "bypassPermissions" | "default" = "auto";
    const hooks = claudeTokenMiserHooks({
      isAutoPermissionMode: () => permissionMode === "auto",
      hasPendingBashSlot: (toolUseId) => reducer.getOriginalCommand("claude", "t-auto", toolUseId) !== undefined,
      prepareBashCommand: async (params) =>
        await reducer.prepareCommand({
          backend: "claude",
          threadId: "t-auto",
          turnId: "turn-1",
          toolUseId: params.toolUseId,
          toolName: "Bash",
          command: params.command,
          runInBackground: params.runInBackground,
        }),
      confirmBashCompletion: async (params) => {
        await reducer.confirmToolCompletion({
          backend: "claude",
          threadId: "t-auto",
          toolUseId: params.toolUseId,
          output: params.output,
          rejected: params.rejected,
        });
      },
      reducePostToolUseOutput: async (params) =>
        await reducer.reducePostToolUseOutput({
          backend: "claude",
          threadId: "t-auto",
          turnId: "turn-1",
          toolUseId: params.toolUseId,
          toolName: params.toolName,
          commandLabel: params.commandLabel,
          output: params.output,
        }),
    });

    const preHook = hooks.PreToolUse![0]!.hooks[0]!;
    const postHook = hooks.PostToolUse![0]!.hooks[0]!;
    const failHook = hooks.PostToolUseFailure![0]!.hooks[0]!;
    store.startTurn("t-auto", "turn-1", "claude");

    // 1. In `auto` mode, PreToolUse must NOT rewrite Bash input or create a slot.
    const autoPre = await preHook(
      {
        hook_event_name: "PreToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: "node --test noisy.test.mjs" },
        tool_use_id: "tu-auto-1",
      },
      "tu-auto-1",
      { signal: new AbortController().signal },
    );
    expect(autoPre).toEqual({});
    expect(reducer.activeSlotCount).toBe(0);

    // 2. PostToolUse reduces oversized inline BashOutput object via updatedToolOutput,
    //    preserving BashOutput fields (including returnCodeInterpretation) without
    //    fabricating "exited 0" when PostToolUse has no exit code.
    const noisyStdout = Array.from(
      { length: 450 },
      (_, idx) => `ok ${idx + 1} - noisy passing test output line padding-0123456789abcdef\n`,
    ).join("");
    const autoPost = await postHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: "node --test noisy.test.mjs" },
        tool_response: {
          stdout: noisyStdout,
          stderr: "deprecation warning\n",
          interrupted: false,
          returnCodeInterpretation: "Files differ",
        },
        tool_use_id: "tu-auto-1",
      },
      "tu-auto-1",
      { signal: new AbortController().signal },
    );
    const updatedBashObj = (autoPost as {
      hookSpecificOutput?: { hookEventName?: string; updatedToolOutput?: Record<string, unknown> };
    }).hookSpecificOutput;
    expect(updatedBashObj?.hookEventName).toBe("PostToolUse");
    expect(typeof updatedBashObj?.updatedToolOutput?.stdout).toBe("string");
    const reducedStdout = updatedBashObj!.updatedToolOutput!.stdout as string;
    expect(reducedStdout).toContain("[Token Miser] node --test noisy.test.mjs — ");
    expect(reducedStdout).not.toContain("exited 0");
    expect(reducedStdout).toContain("Output reference: o1");
    expect(Buffer.byteLength(reducedStdout, "utf8")).toBeLessThan(Buffer.byteLength(noisyStdout, "utf8"));
    expect(updatedBashObj!.updatedToolOutput!.stderr).toBe("");
    expect(updatedBashObj!.updatedToolOutput!.interrupted).toBe(false);
    expect(updatedBashObj!.updatedToolOutput!.returnCodeInterpretation).toBe("Files differ");

    // Stored original is committed and retrievable via Token Miser MCP tools.
    const storedAfterAuto = await store.listMetadata("t-auto");
    expect(storedAfterAuto).toHaveLength(1);
    expect(storedAfterAuto[0]?.toolName).toBe("Bash");
    expect(storedAfterAuto[0]?.disposition).toBe("summarized");
    const tools = buildTokenMiserToolDefinitions(store);
    const searchTool = tools.find((tool) => tool.name === "search_token_miser_output")!;
    const searchRes = await searchTool.dispatch(
      { objectId: "o1", query: "ok 321" },
      { backend: "claude", threadId: "t-auto", turnId: "turn-1", transport: "mcp" },
    );
    expect(searchRes.ok).toBe(true);
    const searchText = searchRes.contentItems?.[0]?.type === "inputText" ? searchRes.contentItems[0].text : "";
    expect(searchText).toContain("ok 321");

    // 3. Auto mode still protects instruction/literal file reads, v2 captures,
    //    image/background outputs, and under-10KB inspection commands.
    for (const [id, command, output] of [
      ["tu-auto-agents", "cat AGENTS.md", noisyStdout],
      ["tu-auto-literal", "sed -n '1,300p' apps/desktop/src/main/claude/claude-backend.ts", noisyStdout],
      ["tu-auto-v2", "pwragent-capture-12345", noisyStdout],
      ["tu-auto-small-diff", "git diff", "+line of diff code 0123456789\n".repeat(220)],
    ] as const) {
      const res = await postHook(
        {
          hook_event_name: "PostToolUse",
          session_id: "s-auto",
          transcript_path: "/tmp/t",
          cwd: dir,
          permission_mode: "auto",
          tool_name: "Bash",
          tool_input: { command },
          tool_response: { stdout: output, stderr: "", interrupted: false },
          tool_use_id: id,
        },
        id,
        { signal: new AbortController().signal },
      );
      expect(res).toEqual({});
    }
    const imageRes = await postHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: "node render.mjs" },
        tool_response: { stdout: noisyStdout, stderr: "", interrupted: false, isImage: true },
        tool_use_id: "tu-auto-img",
      },
      "tu-auto-img",
      { signal: new AbortController().signal },
    );
    expect(imageRes).toEqual({});

    // Persisted/truncated Bash outputs must NOT be reduced so Claude keeps its
    // pointer to the full persisted file and TokenMiserStore never stores a
    // truncated preview as exact retrievable lines.
    for (const [id, response] of [
      [
        "tu-auto-persisted",
        {
          stdout: noisyStdout,
          stderr: "",
          interrupted: false,
          persistedOutputPath: "/tmp/claude/tool-results/tu-auto-persisted.txt",
          persistedOutputSize: Buffer.byteLength(noisyStdout, "utf8") + 50_000,
        },
      ],
      [
        "tu-auto-raw-path",
        {
          stdout: noisyStdout,
          stderr: "",
          interrupted: false,
          rawOutputPath: "/tmp/claude/tool-results/tu-auto-raw.txt",
        },
      ],
      [
        "tu-auto-truncated-size",
        {
          stdout: noisyStdout,
          stderr: "",
          interrupted: false,
          persistedOutputSize: Buffer.byteLength(noisyStdout, "utf8") + 1,
        },
      ],
    ] as const) {
      const persistedRes = await postHook(
        {
          hook_event_name: "PostToolUse",
          session_id: "s-auto",
          transcript_path: "/tmp/t",
          cwd: dir,
          permission_mode: "auto",
          tool_name: "Bash",
          tool_input: { command: "node --test noisy.test.mjs" },
          tool_response: response,
          tool_use_id: id,
        },
        id,
        { signal: new AbortController().signal },
      );
      expect(persistedRes).toEqual({});
    }

    // Over-10KB `git diff` in auto mode IS reduced via updatedToolOutput (string response shape).
    const bigDiff = "+line of huge diff code 0123456789abcdef\n".repeat(400);
    const bigDiffRes = await postHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: "git diff" },
        tool_response: bigDiff,
        tool_use_id: "tu-auto-big-diff",
      },
      "tu-auto-big-diff",
      { signal: new AbortController().signal },
    );
    const bigDiffOut = (bigDiffRes as { hookSpecificOutput?: { updatedToolOutput?: string } }).hookSpecificOutput?.updatedToolOutput;
    expect(typeof bigDiffOut).toBe("string");
    expect(bigDiffOut).toContain("Output reference: o2");

    // PostToolUseFailure in auto mode returns {} cleanly (SDK has no updatedToolOutput on failure).
    const failRes = await failHook(
      {
        hook_event_name: "PostToolUseFailure",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: "node --test failing.test.mjs" },
        tool_use_id: "tu-auto-fail",
        error: "Exit code 1\nAssertionError",
      },
      "tu-auto-fail",
      { signal: new AbortController().signal },
    );
    expect(failRes).toEqual({});

    // 4. Switching to `bypassPermissions` (full-access) restores PreToolUse shell wrapping,
    //    and PostToolUse confirms the slot without double-reducing even if switched back to `auto` mid-call.
    permissionMode = "bypassPermissions";
    const fullPre = await preHook(
      {
        hook_event_name: "PreToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "bypassPermissions",
        tool_name: "Bash",
        tool_input: { command: "node --test noisy.test.mjs" },
        tool_use_id: "tu-full-1",
      },
      "tu-full-1",
      { signal: new AbortController().signal },
    );
    const fullWrapped = (fullPre as { hookSpecificOutput?: { updatedInput?: { command?: string } } })
      .hookSpecificOutput?.updatedInput?.command;
    expect(fullWrapped).toBeDefined();
    expect(fullWrapped).toContain("pwragent-tm-");
    expect(reducer.activeSlotCount).toBe(1);

    // Mid-command switch back to auto must still confirm the wrapped slot and NOT double-reduce.
    permissionMode = "auto";
    const fullPost = await postHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: fullWrapped! },
        tool_response: { stdout: noisyStdout, stderr: "", interrupted: false },
        tool_use_id: "tu-full-1",
      },
      "tu-full-1",
      { signal: new AbortController().signal },
    );
    expect(fullPost).toEqual({});
    expect(reducer.activeSlotCount).toBe(0);
    // Only the 2 auto-mode PostToolUse reductions exist in the store; wrapped call was not double-reduced.
    expect(await store.listMetadata("t-auto")).toHaveLength(2);

    // 5. Structured Bash outputs are skipped, and redelivered PostToolUse events
    //    (both auto-mode and previously wrapped slots) are strict no-ops.
    const structuredRes = await postHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: "node structured.mjs" },
        tool_response: {
          stdout: noisyStdout,
          stderr: "",
          interrupted: false,
          structuredContent: [{ type: "text", text: "structured payload" }],
        },
        tool_use_id: "tu-auto-structured",
      },
      "tu-auto-structured",
      { signal: new AbortController().signal },
    );
    expect(structuredRes).toEqual({});

    const dupAutoPost = await postHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: "node --test noisy.test.mjs" },
        tool_response: { stdout: noisyStdout, stderr: "", interrupted: false },
        tool_use_id: "tu-auto-1",
      },
      "tu-auto-1",
      { signal: new AbortController().signal },
    );
    expect(dupAutoPost).toEqual({});

    const dupWrappedPost = await postHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s-auto",
        transcript_path: "/tmp/t",
        cwd: dir,
        permission_mode: "auto",
        tool_name: "Bash",
        tool_input: { command: "node --test noisy.test.mjs" },
        tool_response: { stdout: noisyStdout, stderr: "", interrupted: false },
        tool_use_id: "tu-full-1",
      },
      "tu-full-1",
      { signal: new AbortController().signal },
    );
    expect(dupWrappedPost).toEqual({});
    expect(await store.listMetadata("t-auto")).toHaveLength(2);
  });

  it("aborts in-flight PostToolUse reduction on endTurn/close without committing stale metadata and preserves >1MiB head+tail UTF-8", async () => {
    const dir = await makeTempDir("tm-post-mbt-reg-");
    const store = new TestTokenMiserStore(dir);
    let aborted = false;
    let standaloneCalls = 0;
    let releaseHelper!: () => void;
    let markHelperStarted!: () => void;
    const helperStarted = new Promise<void>((resolve) => { markHelperStarted = resolve; });

    const raceReducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      resolveHelper: () => ({
        identity: "slow-fixture",
        label: "slow fixture helper",
        enrich: async () => undefined,
        evaluateAutomatic: async (_evidence, signal) => {
          signal.addEventListener("abort", () => { aborted = true; });
          markHelperStarted();
          await new Promise<void>((resolve) => { releaseHelper = resolve; });
          return {
            action: "summarize",
            summary: "Summary: arrived after endTurn",
            scores: { miss: 0, summary: 0.9, noise: 0.9 },
            helperUsage: {
              model: "gpt-6-luna",
              tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
            },
            recordStandaloneUsage: async () => { standaloneCalls += 1; },
          };
        },
      }),
    });
    cleanups.push(() => raceReducer.close());

    store.startTurn("t-post-race", "turn-1", "claude");
    const noisy = "ok line padding 0123456789abcdef\n".repeat(300);
    const inFlight = raceReducer.reducePostToolUseOutput({
      backend: "claude",
      threadId: "t-post-race",
      turnId: "turn-1",
      toolUseId: "tu-post-race",
      toolName: "Bash",
      commandLabel: "pnpm test",
      output: noisy,
    });
    await helperStarted;
    await raceReducer.endTurn("claude", "t-post-race", "turn-1");
    releaseHelper();

    expect(await inFlight).toBeUndefined();
    expect(aborted).toBe(true);
    expect(await store.listMetadata("t-post-race")).toEqual([]);
    expect(standaloneCalls).toBe(1);

    // Oversized (>1MiB) CJK/Arabic/emoji PostToolUse output preserves both head and tail
    // in TokenMiserStore without U+FFFD and formats helper summaries in bounded space.
    const bigReducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      resolveHelper: () => ({
        identity: "fast-fixture",
        label: "fast fixture helper",
        enrich: async () => undefined,
        evaluateAutomatic: async (evidence) => ({
          action: "summarize",
          summary: `Summary: helper saw tail=${evidence.helperInput?.includes("TAIL_SENTINEL_1300KB") === true}`,
          scores: { miss: 0, summary: 0.9, noise: 0.9 },
        }),
      }),
    });
    cleanups.push(() => bigReducer.close());

    store.startTurn("t-post-big", "turn-1", "claude");
    const cjkLine = "日本語العربية👨‍👩‍👧‍👦𠮷 noisy warning padding 0123456789\n";
    const repeats = Math.ceil(1_300_000 / Buffer.byteLength(cjkLine, "utf8"));
    const hugeOutput = `HEAD_SENTINEL_1300KB\n${cjkLine.repeat(repeats)}AssertionError: TAIL_SENTINEL_1300KB\n`;
    const reduced = await bigReducer.reducePostToolUseOutput({
      backend: "claude",
      threadId: "t-post-big",
      turnId: "turn-1",
      toolUseId: "tu-post-big",
      toolName: "Bash",
      commandLabel: "node big-cjk.mjs",
      output: hugeOutput,
    });
    expect(reduced).toBeDefined();
    expect(reduced).toContain("helper saw tail=true");
    expect(reduced).toContain("TAIL_SENTINEL_1300KB");
    const handle = reduced!.match(/Output reference: (o\d+) \(/)![1]!;
    const stored = await store.readAll({ objectId: handle, threadId: "t-post-big", backend: "claude" });
    expect(stored).toBeDefined();
    expect(stored!.text.includes("\uFFFD")).toBe(false);
    expect(stored!.text).toContain("HEAD_SENTINEL_1300KB");
    expect(stored!.text).toContain("TAIL_SENTINEL_1300KB");

    // buildAutomaticHelperInput keeps ANSI-heavy inputs under maxBytes whole without duplicating content.
    const ansiDense = "\u001b[33m\u001b[1mA\u001b[0m".repeat(120);
    const cleanedDense = buildAutomaticHelperInput({ output: ansiDense, maxBytes: 1_000 });
    expect(cleanedDense).toBe("A".repeat(120));
  });

  it.skipIf(process.platform === "win32")("subshell wrapper fails open cleanly with zero stderr when temp files are unwritable (read-only sandbox)", async () => {
    const dir = await makeTempDir("tm-ro-sandbox-");
    const outPath = path.join(dir, "ro.out");
    const donePath = path.join(dir, "ro.done");
    const respPath = path.join(dir, "ro.resp");
    const readyPath = path.join(dir, "ro.ready");
    await Promise.all([outPath, donePath, respPath, readyPath].map((p) => fs.writeFile(p, "", { mode: 0o400 })));
    cleanups.push(async () => {
      await Promise.all([outPath, donePath, respPath, readyPath].map((p) => fs.chmod(p, 0o600).catch(() => {})));
    });

    const wrapped = buildAutomaticCommandWrapper({
      command: "printf 'direct-ro-output\\n'; exit 7",
      shellMode: "subshell",
      outPath,
      donePath,
      respPath,
      readyPath,
      thresholdBytes: 10,
      maxWaitIterations: 2,
    });

    let stdout: string;
    let stderr: string;
    let code = 0;
    try {
      const res = await execFileAsync("/bin/sh", ["-c", wrapped], { encoding: "utf8" });
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; code?: number };
      stdout = err.stdout ?? "";
      stderr = err.stderr ?? "";
      code = typeof err.code === "number" ? err.code : -1;
    }
    expect(code).toBe(7);
    expect(stdout).toBe("direct-ro-output\n");
    expect(stderr).toBe("");
    expect((await fs.stat(outPath)).size).toBe(0);
    expect((await fs.stat(donePath)).size).toBe(0);
  });

  it("skips interactive Codex tty sessions cleanly", () => {
    expect(classifyAutomaticCommandEligibility({
      backend: "codex",
      command: "pnpm test",
      tty: true,
      platform: "darwin",
    })).toEqual({ eligible: false, reason: "interactive_tty" });
  });

  it("unlinks raw pwragent-tm-*.out before returning to the agent and records content-free quality telemetry and helper provider attribution", async () => {
    const dir = await makeTempDir("tm-telemetry-unlink-");
    const store = new TestTokenMiserStore(dir);
    const reducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      resolveHelper: () => ({
        identity: "telemetry-fixture",
        label: "telemetry fixture helper",
        enrich: async () => undefined,
        evaluateAutomatic: async () => ({
          action: "summarize",
          summary: `Summary: PRIVATE_SUMMARY_TEXT 2 failures in alpha.test.ts. ${"detail ".repeat(80)}`,
          scores: { miss: 0.04, summary: 0.48, noise: 0.82, needsExactText: 0.12 },
          helperRouteReason: "size_threshold",
          helperUsage: {
            helperBackend: "codex",
            model: "gpt-6-luna",
            tokenUsage: { inputTokens: 3_000, outputTokens: 90, totalTokens: 3_090 },
          },
        }),
      }),
    });
    cleanups.push(() => reducer.close());

    store.startTurn("t-tel", "turn-1", "acp:antigravity");
    const fixturePath = path.join(dir, "noisy-tel.mjs");
    await fs.writeFile(
      fixturePath,
      [
        "for (let i = 1; i <= 320; i++) console.log(`ok ${i} - noisy line padding 0123456789abcdef0123456789`);",
        "console.error('AssertionError: expected 1 to equal 2 at alpha.test.ts:12');",
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );

    const prepared = await reducer.prepareCommand({
      backend: "acp:antigravity",
      threadId: "t-tel",
      turnId: "turn-1",
      toolUseId: "call-tel",
      toolName: "run_command",
      command: `node ${JSON.stringify(fixturePath)}`,
    });
    expect(prepared).toBeDefined();
    const outPath = prepared!.wrappedCommand.match(/'([^']+\.out)'/)![1]!;

    let stdout = "";
    try {
      const res = await execFileAsync("/bin/sh", ["-c", prepared!.wrappedCommand], { encoding: "utf8" });
      stdout = res.stdout;
    } catch (error) {
      stdout = (error as { stdout?: string }).stdout ?? "";
    }
    // Raw temp .out file MUST already be gone before confirmToolCompletion even runs,
    // preventing Antigravity `read_file` from bypassing Token Miser via `/tmp/pwragent-tm-*.out`.
    await expect(fs.stat(outPath)).rejects.toThrow();
    expect(stdout).toContain("Summary: PRIVATE_SUMMARY_TEXT 2 failures in alpha.test.ts.");

    expect(await reducer.confirmToolCompletion({
      backend: "acp:antigravity",
      threadId: "t-tel",
      toolUseId: "call-tel",
      output: stdout,
    })).toBe(true);

    const [meta] = await store.listMetadata("t-tel");
    expect(meta).toBeDefined();
    // Persistence rule: no raw summary prose stored in SQLite metadata.
    expect(JSON.stringify(meta)).not.toContain("PRIVATE_SUMMARY_TEXT");
    expect(meta!.summary).toEqual({ summary: "Output summarized.", usefulDetails: [] });
    // Content-free quality & routing telemetry IS persisted for fleet audits,
    // and summaryCharacters reflects the full helper summary (>320 B, unclamped).
    expect(meta!.summarySource).toBe("helper_summary");
    expect(meta!.summaryCharacters).toBeGreaterThan(500);
    expect(meta!.usefulDetailCount).toBeGreaterThan(0);
    expect(meta!.helperRouteReason).toBe("size_threshold");
    expect(meta!.gateScores).toEqual({ miss: 0.04, summary: 0.48, noise: 0.82, needsExactText: 0.12 });
    expect(meta!.helperUsage?.helperBackend).toBe("codex");

    // safeHelperUsage must reject arbitrary untrusted helperBackend strings.
    const invalidBackendStaged = await store.store({
      backend: "codex",
      threadId: "t-tel",
      turnId: "turn-1",
      toolUseId: "call-bad-backend",
      toolName: "Bash",
      output: "x",
      replacementCharacters: 1,
      summary: { summary: "ok", usefulDetails: [] },
      helperUsage: {
        helperBackend: "PRIVATE_BACKEND_LEAK" as never,
        model: "gpt-6-luna",
      },
    });
    expect(invalidBackendStaged.helperUsage?.helperBackend).toBeUndefined();
    expect(JSON.stringify(await store.readMetadata(invalidBackendStaged.objectId, "t-tel"))).not.toContain("PRIVATE_BACKEND_LEAK");

    // Usage line attribution: keep parent backend for thread cost rollup, but resolve
    // fallback provider from helperBackend rather than parent backend when uncatalogued.
    const uncataloguedHelperLine = buildTaskMonitorUsageLine({
      backend: "acp:antigravity",
      helperBackend: "codex",
      model: "uncatalogued-codex-helper-v9",
      monitorId: "system:token-miser-capture:test",
      monitorThreadId: "token-miser-capture:test",
      parentThreadId: "t-tel",
      source: "monitor",
      usage: {
        tokenUsage: { inputTokens: 1_000, outputTokens: 50, totalTokens: 1_050 },
      },
    });
    expect(uncataloguedHelperLine.backend).toBe("acp:antigravity");
    expect(uncataloguedHelperLine.provider).toBe("openai");

    // Helper pass_through without tokenUsage (e.g., ACP helper omitting usage)
    // must still record summarySource="helper_pass_through", never "gate_pass_through".
    const noUsagePassReducer = new AutomaticCommandTokenMiser({
      store,
      isEnabledForThread: async () => true,
      resolveHelper: () => ({
        identity: "no-usage-pass-fixture",
        label: "no-usage pass fixture",
        enrich: async () => undefined,
        evaluateAutomatic: async () => ({
          action: "pass_through",
          decidedBy: "helper",
          helperRouteReason: "ungated",
          summary: "Coherent source output without provider tokenUsage.",
        }),
      }),
    });
    cleanups.push(() => noUsagePassReducer.close());

    const bigSource = "export const line = 'coherent source code 0123456789';\n".repeat(240);
    expect(await noUsagePassReducer.reducePostToolUseOutput({
      backend: "claude",
      threadId: "t-tel-pass",
      turnId: "turn-1",
      toolUseId: "call-no-usage-pass",
      toolName: "Bash",
      commandLabel: "node emit-source.mjs",
      output: bigSource,
    })).toBeUndefined();
    const [passMeta] = await store.listMetadata("t-tel-pass");
    expect(passMeta).toMatchObject({
      disposition: "passed_through",
      summarySource: "helper_pass_through",
      helperRouteReason: "ungated",
    });
  });
});
