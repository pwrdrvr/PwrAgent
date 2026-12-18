import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CodexHookMetadataSummary } from "@pwragent/shared/contracts/agent";
import type { BackendClient } from "../app-server/backend-registry-types";
import {
  CODEX_TOKEN_MISER_HOOKS,
  CODEX_TOKEN_MISER_INTERPRETER_ENV,
  codexTokenMiserHookLaunchArgs,
  codexTokenMiserHookMatches,
  codexTokenMiserThreadHookConfig,
  isCodexTokenMiserHook,
  legacyCodexTokenMiserDisableArgs,
  listLegacyCodexTokenMiserPlugins,
} from "../token-miser/token-miser-codex-hooks";
import {
  buildCodexPreToolUseRewriteOutput,
  parseCodexPostToolUsePayload,
  parseCodexPreToolUsePayload,
  TokenMiserHookBridge,
} from "../token-miser/token-miser-hook-bridge";
import {
  approveTokenMiserHooks,
  readTokenMiserHookInventory,
  tokenMiserConsentFingerprint,
  tokenMiserHooksApproved,
  tokenMiserHooksNeedingConsent,
} from "../token-miser/token-miser-hook-consent";
import type { TokenMiserService } from "../token-miser/token-miser-service";

const childProcessMock = vi.hoisted(() => ({
  execFile: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: childProcessMock.execFile,
  };
});

function makeCanonicalHook(
  index: 0 | 1,
  overrides: Partial<CodexHookMetadataSummary> = {},
): CodexHookMetadataSummary {
  const spec = CODEX_TOKEN_MISER_HOOKS[index];
  return {
    key: spec.key,
    eventName: spec.eventName,
    matcher: spec.matcher,
    command: spec.command,
    statusMessage: spec.status,
    sourcePath: "/<session-flags>/config.toml",
    source: "sessionFlags",
    pluginId: null,
    enabled: false,
    isManaged: false,
    currentHash: index === 0 ? "hash-pre-1" : "hash-post-1",
    trustStatus: "untrusted",
    handlerType: "command",
    ...overrides,
  };
}

describe("Token Miser Codex hook app-scoping matrix (#5183)", () => {
  it("rejects every single-field mutation on isCodexTokenMiserHook while accepting canonical hooks", () => {
    for (const index of [0, 1] as const) {
      const canonical = makeCanonicalHook(index);
      const other = CODEX_TOKEN_MISER_HOOKS[index === 0 ? 1 : 0];
      expect(isCodexTokenMiserHook(canonical)).toBe(true);

      // Non-identity metadata fields must NOT disqualify a genuine PwrAgent hook.
      expect(isCodexTokenMiserHook({
        ...canonical,
        enabled: true,
        currentHash: "other-hash",
        trustStatus: "trusted",
        statusMessage: "Different status",
      })).toBe(true);

      // Exhaustive 9-field mutation matrix: altering any single identity/scoping field must return false.
      const singleFieldMutations: Array<{ field: string; mutated: CodexHookMetadataSummary }> = [
        { field: "source=plugin", mutated: { ...canonical, source: "plugin" } },
        { field: "source=user", mutated: { ...canonical, source: "user" } },
        { field: "sourcePath", mutated: { ...canonical, sourcePath: "/etc/codex/config.toml" } },
        { field: "pluginId=non-null", mutated: { ...canonical, pluginId: "pwragent-token-miser@pwragent-local" } },
        { field: "pluginId=empty", mutated: { ...canonical, pluginId: "" } },
        { field: "handlerType", mutated: { ...canonical, handlerType: "http" } },
        { field: "isManaged", mutated: { ...canonical, isManaged: true } },
        { field: "key=tampered", mutated: { ...canonical, key: `${canonical.key}:extra` } },
        { field: "key=swapped", mutated: { ...canonical, key: other.key } },
        { field: "command=tampered", mutated: { ...canonical, command: `${canonical.command} ` } },
        { field: "command=swapped", mutated: { ...canonical, command: other.command } },
        { field: "eventName=swapped", mutated: { ...canonical, eventName: other.eventName } },
        { field: "eventName=other", mutated: { ...canonical, eventName: "sessionStart" } },
        {
          field: "matcher",
          mutated: { ...canonical, matcher: canonical.matcher === null ? "Bash" : null },
        },
        { field: "matcher=Edit", mutated: { ...canonical, matcher: "Edit" } },
      ];

      for (const { field, mutated } of singleFieldMutations) {
        expect(isCodexTokenMiserHook(mutated), `hook[${index}] mutated ${field}`).toBe(false);
      }
    }
  });

  it("matches exact eventName + canonical hook identity on codexTokenMiserHookMatches", () => {
    const pre = makeCanonicalHook(0);
    const post = makeCanonicalHook(1);
    const tamperedPre = { ...pre, source: "user" as const };

    expect(codexTokenMiserHookMatches(pre, "preToolUse")).toBe(true);
    expect(codexTokenMiserHookMatches(pre, "postToolUse")).toBe(false);
    expect(codexTokenMiserHookMatches(post, "postToolUse")).toBe(true);
    expect(codexTokenMiserHookMatches(post, "preToolUse")).toBe(false);
    expect(codexTokenMiserHookMatches(tamperedPre, "preToolUse")).toBe(false);
  });

  it("builds app-scoped Codex launch args and per-thread hook config for both preToolUse modes", () => {
    const fullArgs = codexTokenMiserHookLaunchArgs(true);
    expect(codexTokenMiserHookLaunchArgs()).toEqual(fullArgs);
    expect(fullArgs).toHaveLength(6);
    expect(fullArgs[0]).toBe("-c");
    expect(fullArgs[1]).toContain("hooks.PreToolUse=[{matcher=\"Bash\",hooks=[{type=\"command\",");
    expect(fullArgs[1]).toContain(CODEX_TOKEN_MISER_INTERPRETER_ENV);
    expect(fullArgs[1]).toContain("timeout=10,");
    expect(fullArgs[1]).toContain(`statusMessage=${JSON.stringify(CODEX_TOKEN_MISER_HOOKS[0].status)}`);
    expect(fullArgs[2]).toBe("-c");
    expect(fullArgs[3]).toContain("hooks.PostToolUse=[{hooks=[{type=\"command\",");
    expect(fullArgs[3]).not.toContain("matcher=");
    expect(fullArgs[3]).toContain("timeout=60,");
    expect(fullArgs[3]).toContain(`statusMessage=${JSON.stringify(CODEX_TOKEN_MISER_HOOKS[1].status)}`);
    expect(fullArgs[4]).toBe("-c");
    expect(fullArgs[5]).toBe(
      `hooks.state={${JSON.stringify(CODEX_TOKEN_MISER_HOOKS[0].key)}={enabled=false},${JSON.stringify(CODEX_TOKEN_MISER_HOOKS[1].key)}={enabled=false}}`,
    );

    const postOnlyArgs = codexTokenMiserHookLaunchArgs(false);
    expect(postOnlyArgs).toHaveLength(4);
    expect(postOnlyArgs.some((arg) => arg.includes("hooks.PreToolUse"))).toBe(false);
    expect(postOnlyArgs[1]).toContain("hooks.PostToolUse=");
    expect(postOnlyArgs[3]).toBe(
      `hooks.state={${JSON.stringify(CODEX_TOKEN_MISER_HOOKS[1].key)}={enabled=false}}`,
    );

    expect(codexTokenMiserThreadHookConfig(true)).toEqual({
      "hooks.state": {
        [CODEX_TOKEN_MISER_HOOKS[0].key]: { enabled: true },
        [CODEX_TOKEN_MISER_HOOKS[1].key]: { enabled: true },
      },
    });
    expect(codexTokenMiserThreadHookConfig(false)).toEqual({
      "hooks.state": {
        [CODEX_TOKEN_MISER_HOOKS[0].key]: { enabled: false },
        [CODEX_TOKEN_MISER_HOOKS[1].key]: { enabled: false },
      },
    });
  });

  it("filters legacyCodexTokenMiserDisableArgs through LEGACY_PLUGIN_ID and parses plugin lists safely", async () => {
    const exact48Suffix = `pwragent-token-miser@pwragent-local-${"a".repeat(48)}`;
    const over48Suffix = `pwragent-token-miser@pwragent-local-${"a".repeat(49)}`;
    const args = legacyCodexTokenMiserDisableArgs([
      "pwragent-token-miser@pwragent-local-work_1",
      exact48Suffix,
      "pwragent-token-miser@pwragent-local-dev", // duplicate of built-in
      over48Suffix,
      "other-plugin@pwragent-local",
      "pwragent-token-miser@evil",
      "pwragent-token-miser@pwragent-local-bad.toml=true",
      "",
    ]);

    expect(args).toEqual([
      "-c", "plugins.pwragent-token-miser@pwragent-local.enabled=false",
      "-c", "plugins.pwragent-token-miser@pwragent-local-default.enabled=false",
      "-c", "plugins.pwragent-token-miser@pwragent-local-dev.enabled=false",
      "-c", "plugins.pwragent-token-miser@pwragent-local-work_1.enabled=false",
      "-c", `plugins.${exact48Suffix}.enabled=false`,
    ]);

    // listLegacyCodexTokenMiserPlugins filters disabled, non-string, alien plugins, deduplicates, and sorts.
    const testEnv = { PATH: "/usr/bin" };
    childProcessMock.execFile.mockImplementationOnce((_cmd, _args, _opts, cb) => {
      cb(null, JSON.stringify({
        installed: [
          { pluginId: "pwragent-token-miser@pwragent-local-z", enabled: true },
          { pluginId: "pwragent-token-miser@pwragent-local-a", enabled: true },
          { pluginId: "pwragent-token-miser@pwragent-local-a", enabled: true },
          { pluginId: "pwragent-token-miser@pwragent-local-disabled", enabled: false },
          { pluginId: "third-party@marketplace", enabled: true },
          { pluginId: { toString: () => "pwragent-token-miser@pwragent-local-spoof" }, enabled: true },
          { pluginId: 123, enabled: true },
          null,
        ],
      }));
    });
    await expect(listLegacyCodexTokenMiserPlugins({ command: "codex", env: testEnv })).resolves.toEqual([
      "pwragent-token-miser@pwragent-local-a",
      "pwragent-token-miser@pwragent-local-z",
    ]);
    expect(childProcessMock.execFile).toHaveBeenLastCalledWith(
      "codex",
      ["plugin", "list", "--json"],
      expect.objectContaining({
        env: testEnv,
        timeout: 3000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      }),
      expect.any(Function),
    );

    // Non-object, primitive, or missing installed array returns [].
    for (const stdout of ["null", "42", "{}", "{\"installed\":\"bad\"}"]) {
      childProcessMock.execFile.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(null, stdout));
      await expect(listLegacyCodexTokenMiserPlugins({ command: "codex", env: {} })).resolves.toEqual([]);
    }

    // Exec error rejects.
    childProcessMock.execFile.mockImplementationOnce((_cmd, _args, _opts, cb) => cb(new Error("spawn failed"), ""));
    await expect(listLegacyCodexTokenMiserPlugins({ command: "codex", env: {} })).rejects.toThrow("spawn failed");
  });
});

describe("Token Miser hook consent state-machine matrix", () => {
  it("enforces readTokenMiserHookInventory availability rules across missing/unsupported/duplicate/alien cases", async () => {
    const pre = makeCanonicalHook(0);
    const post = makeCanonicalHook(1);
    const alien = makeCanonicalHook(1, { source: "plugin", pluginId: "other@plugin" });

    // Missing listHooks method -> unavailable.
    await expect(readTokenMiserHookInventory({} as BackendClient)).resolves.toEqual({ kind: "unavailable" });
    // supported: false -> unavailable.
    await expect(readTokenMiserHookInventory({
      listHooks: async () => ({ supported: false, data: [] }),
    } as unknown as BackendClient)).resolves.toEqual({ kind: "unavailable" });
    // Only preToolUse (missing postToolUse) -> unavailable.
    await expect(readTokenMiserHookInventory({
      listHooks: async () => ({ supported: true, data: [{ cwd: "/a", warnings: [], errors: [], hooks: [pre, alien] }] }),
    } as unknown as BackendClient)).resolves.toEqual({ kind: "unavailable" });
    // Duplicate key across cwd entries -> unavailable.
    await expect(readTokenMiserHookInventory({
      listHooks: async () => ({
        supported: true,
        data: [
          { cwd: "/a", warnings: [], errors: [], hooks: [post] },
          { cwd: "/b", warnings: [], errors: [], hooks: [post] },
        ],
      }),
    } as unknown as BackendClient)).resolves.toEqual({ kind: "unavailable" });
    // postToolUse alone (e.g., preToolUse disabled) -> ready with only postToolUse.
    await expect(readTokenMiserHookInventory({
      listHooks: async () => ({ supported: true, data: [{ cwd: "/a", warnings: [], errors: [], hooks: [post, alien] }] }),
    } as unknown as BackendClient)).resolves.toEqual({ kind: "ready", hooks: [post] });
    // Both canonical hooks plus alien hooks -> ready with only canonical hooks.
    await expect(readTokenMiserHookInventory({
      listHooks: async () => ({
        supported: true,
        data: [
          { cwd: "/a", warnings: [], errors: [], hooks: [pre, alien] },
          { cwd: "/b", warnings: [], errors: [], hooks: [post] },
        ],
      }),
    } as unknown as BackendClient)).resolves.toEqual({ kind: "ready", hooks: [pre, post] });
  });

  it("evaluates tokenMiserHooksNeedingConsent and tokenMiserHooksApproved over the full trustStatus x hash matrix", () => {
    // Regression: empty hook list must never be treated as approved (vacuous truth guard).
    expect(tokenMiserHooksApproved([])).toBe(false);

    const statuses = ["trusted", "untrusted", "modified", "unknown"] as const;
    const hashes = ["", "sha256-valid"] as const;

    for (const trustStatus of statuses) {
      for (const currentHash of hashes) {
        const hook = makeCanonicalHook(1, {
          trustStatus: trustStatus as CodexHookMetadataSummary["trustStatus"],
          currentHash,
        });
        const expectedNeedsConsent = (trustStatus === "untrusted" || trustStatus === "modified")
          && currentHash.length > 0;
        const expectedApproved = trustStatus === "trusted" && currentHash.length > 0;

        expect(
          tokenMiserHooksNeedingConsent([hook]).length === 1,
          `needsConsent status=${trustStatus} hash=${currentHash}`,
        ).toBe(expectedNeedsConsent);
        expect(
          tokenMiserHooksApproved([hook]),
          `approved status=${trustStatus} hash=${currentHash}`,
        ).toBe(expectedApproved);
      }
    }

    // Mixed pair: one trusted + one untrusted is NOT approved.
    expect(tokenMiserHooksApproved([
      makeCanonicalHook(0, { trustStatus: "trusted", currentHash: "h1" }),
      makeCanonicalHook(1, { trustStatus: "untrusted", currentHash: "h2" }),
    ])).toBe(false);
    expect(tokenMiserHooksApproved([
      makeCanonicalHook(0, { trustStatus: "trusted", currentHash: "h1" }),
      makeCanonicalHook(1, { trustStatus: "trusted", currentHash: "h2" }),
    ])).toBe(true);
  });

  it("produces an order-invariant fingerprint sensitive to every fingerprinted hook field", () => {
    const pre = makeCanonicalHook(0);
    const post = makeCanonicalHook(1);
    const base = tokenMiserConsentFingerprint([pre, post]);
    expect(tokenMiserConsentFingerprint([post, pre])).toBe(base);

    const mutations: Array<{ field: string; mutated: CodexHookMetadataSummary }> = [
      { field: "key", mutated: { ...pre, key: `${pre.key}:1` } },
      { field: "sourcePath", mutated: { ...pre, sourcePath: "/other/config.toml" } },
      { field: "eventName", mutated: { ...pre, eventName: "postToolUse" } },
      { field: "matcher", mutated: { ...pre, matcher: "Edit" } },
      { field: "command", mutated: { ...pre, command: "echo hi" } },
      { field: "currentHash", mutated: { ...pre, currentHash: "hash-pre-2" } },
    ];
    for (const { field, mutated } of mutations) {
      expect(tokenMiserConsentFingerprint([mutated, post]), `mutated ${field}`).not.toBe(base);
    }
  });

  it("writes only pending displayed hooks on approveTokenMiserHooks and refuses every guard violation", async () => {
    const trustedPre = makeCanonicalHook(0, { trustStatus: "trusted", currentHash: "h-pre" });
    const modifiedPost = makeCanonicalHook(1, { trustStatus: "modified", currentHash: "h-post" });

    // 1) Refuses when inventory is unavailable even when batchWriteConfig exists.
    const unavailableWrite = vi.fn();
    const unavailableClient = {
      listHooks: async () => ({ supported: false, data: [] }),
      batchWriteConfig: unavailableWrite,
    } as unknown as BackendClient;
    await expect(approveTokenMiserHooks(unavailableClient, [trustedPre, modifiedPost], () => true))
      .resolves.toEqual({ kind: "unavailable" });
    expect(unavailableWrite).not.toHaveBeenCalled();

    // 2) Refuses when batchWriteConfig is missing.
    const noWriteClient = {
      listHooks: async () => ({ supported: true, data: [{ cwd: "/a", warnings: [], errors: [], hooks: [trustedPre, modifiedPost] }] }),
    } as unknown as BackendClient;
    await expect(approveTokenMiserHooks(noWriteClient, [trustedPre, modifiedPost], () => true)).resolves.toEqual({
      kind: "ready",
      hooks: [trustedPre, modifiedPost],
    });

    // 3) Refuses when isStillEnabled() is false or inventoryFingerprint mismatches.
    const guardWrite = vi.fn();
    const guardClient = {
      listHooks: async () => ({ supported: true, data: [{ cwd: "/a", warnings: [], errors: [], hooks: [trustedPre, modifiedPost] }] }),
      batchWriteConfig: guardWrite,
    } as unknown as BackendClient;
    await approveTokenMiserHooks(guardClient, [trustedPre, modifiedPost], () => false);
    await approveTokenMiserHooks(guardClient, [trustedPre, modifiedPost], () => true, "stale-fingerprint");
    expect(guardWrite).not.toHaveBeenCalled();

    // 4) Refuses when already all trusted (no pending hooks).
    const writeSpy = vi.fn();
    const allTrusted = [trustedPre, makeCanonicalHook(1, { trustStatus: "trusted", currentHash: "h-post" })];
    const allTrustedClient = {
      listHooks: async () => ({ supported: true, data: [{ cwd: "/a", warnings: [], errors: [], hooks: allTrusted }] }),
      batchWriteConfig: writeSpy,
    } as unknown as BackendClient;
    await approveTokenMiserHooks(allTrustedClient, allTrusted, () => true);
    expect(writeSpy).not.toHaveBeenCalled();

    // 3) Positive control: when pre is already trusted and post is modified, writes ONLY post's trusted_hash.
    let current = [trustedPre, modifiedPost];
    const batchWriteConfig = vi.fn(async () => {
      current = current.map((h) => ({ ...h, trustStatus: "trusted" as const }));
    });
    const client = {
      listHooks: async () => ({ supported: true, data: [{ cwd: "/a", warnings: [], errors: [], hooks: current }] }),
      batchWriteConfig,
    } as unknown as BackendClient;
    const after = await approveTokenMiserHooks(client, [trustedPre, modifiedPost], () => true);
    expect(batchWriteConfig).toHaveBeenCalledExactlyOnceWith({
      edits: [{
        keyPath: "hooks.state",
        value: { [modifiedPost.key]: { trusted_hash: "h-post" } },
        mergeStrategy: "upsert",
      }],
      reloadUserConfig: true,
    });
    expect(after).toEqual({
      kind: "ready",
      hooks: [trustedPre, { ...modifiedPost, trustStatus: "trusted" }],
    });
  });
});

describe("Token Miser hook bridge parser, auth, and acceptance identity matrix", () => {
  it("validates parseCodexPreToolUsePayload, buildCodexPreToolUseRewriteOutput, and parseCodexPostToolUsePayload", () => {
    for (const bad of [
      null,
      undefined,
      "string",
      42,
      [],
      { hook_event_name: "PostToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "u", tool_input: { command: "ls" } },
      { hook_event_name: "PreToolUse", tool_name: "Read", session_id: "s", tool_use_id: "u", tool_input: { command: "ls" } },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "   ", tool_use_id: "u", tool_input: { command: "ls" } },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: 123, tool_use_id: "u", tool_input: { command: "ls" } },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "   ", tool_input: { command: "ls" } },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", tool_use_id: 123, tool_input: { command: "ls" } },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "u", tool_input: null },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "u", tool_input: "ls" },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "u", tool_input: ["ls"] },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "u", tool_input: { command: "" } },
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "u", tool_input: { command: 123 } },
    ]) {
      expect(parseCodexPreToolUsePayload(bad)).toBeUndefined();
    }

    const parsedPre = parseCodexPreToolUsePayload({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      session_id: "  thr-1  ",
      turn_id: "  turn-1  ",
      tool_use_id: "  call-1  ",
      tool_input: { command: "  echo hi  ", tty: true, extra: 7 },
    });
    expect(parsedPre).toEqual({
      threadId: "thr-1",
      turnId: "turn-1",
      toolUseId: "call-1",
      command: "  echo hi  ",
      tty: true,
      toolInput: { command: "  echo hi  ", tty: true, extra: 7 },
    });

    // Non-boolean tty values never coerce to true; non-string turn_id becomes "".
    for (const nonTrueTty of [false, "true", 1, null, undefined]) {
      const parsed = parseCodexPreToolUsePayload({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        session_id: "thr-1",
        turn_id: 99,
        tool_use_id: "call-1",
        tool_input: { command: "ls", tty: nonTrueTty },
      });
      expect(parsed?.tty).toBe(false);
      expect(parsed?.turnId).toBe("");
    }

    expect(buildCodexPreToolUseRewriteOutput({ command: "ls", cwd: "/repo", tty: false }, "wrapped ls")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { command: "wrapped ls", cwd: "/repo", tty: false },
      },
    });

    for (const bad of [
      null,
      undefined,
      "str",
      { hook_event_name: "PreToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "u" },
      { hook_event_name: "PostToolUse", tool_name: "Edit", session_id: "s", tool_use_id: "u" },
      { hook_event_name: "PostToolUse", tool_name: "Bash", session_id: " ", tool_use_id: "u" },
      { hook_event_name: "PostToolUse", tool_name: "Bash", session_id: 123, tool_use_id: "u" },
      { hook_event_name: "PostToolUse", tool_name: "Bash", session_id: "s", tool_use_id: "" },
      { hook_event_name: "PostToolUse", tool_name: "Bash", session_id: "s", tool_use_id: 123 },
    ]) {
      expect(parseCodexPostToolUsePayload(bad)).toBeUndefined();
    }

    expect(parseCodexPostToolUsePayload({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      session_id: " thr-2 ",
      tool_use_id: " call-2 ",
      tool_response: { stdout: "ok" },
    })).toEqual({
      threadId: "thr-2",
      toolUseId: "call-2",
      toolResponse: { stdout: "ok" },
    });
  });

  describe("live HTTP auth, route, and acceptance identity boundary matrix", () => {
    let stateDir: string;
    let bridge: TokenMiserHookBridge;
    let baseUrl: string;
    let token: string;
    let acceptanceUrl: string;
    let preToolUseMock: ReturnType<typeof vi.fn>;
    let preparePostToolUseMock: ReturnType<typeof vi.fn>;
    let prepareCodeModeMock: ReturnType<typeof vi.fn>;

    beforeAll(async () => {
      stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-tm-matrix-"));
      preToolUseMock = vi.fn(async () => ({
        hookSpecificOutput: {
          hookEventName: "PreToolUse" as const,
          permissionDecision: "allow" as const,
          updatedInput: { command: "wrapped" },
        },
      }));
      preparePostToolUseMock = vi.fn();
      prepareCodeModeMock = vi.fn();
      bridge = new TokenMiserHookBridge({
        stateDir,
        service: {
          preparePostToolUse: preparePostToolUseMock,
          prepareCodeModeOutput: prepareCodeModeMock,
        } as unknown as TokenMiserService,
        handleCodexPreToolUse: preToolUseMock as never,
      });
      const descriptor = await bridge.start();
      const parsed = new URL(descriptor.url);
      baseUrl = `${parsed.protocol}//${parsed.host}`;
      token = descriptor.token;
      acceptanceUrl = descriptor.acceptance_url;
    });

    afterAll(async () => {
      await bridge.close();
      await fs.rm(stateDir, { force: true, recursive: true });
    });

    it("rejects every malformed Authorization header, HTTP method, unknown route, and invalid JSON", async () => {
      const flippedToken = `${token[0] === "A" ? "B" : "A"}${token.slice(1)}`;
      const badAuthHeaders: Array<Record<string, string>> = [
        {},
        { Authorization: `Basic ${token}` },
        { Authorization: `bearer ${token}` },
        { Authorization: "Bearer " },
        { Authorization: `Bearer ${token.slice(0, -1)}` },
        { Authorization: `Bearer ${token}x` },
        { Authorization: `Bearer ${flippedToken}` },
      ];
      for (const headers of badAuthHeaders) {
        const res = await fetch(`${baseUrl}/v1/codex/pre-tool-use`, {
          method: "POST",
          headers,
          body: "{}",
        });
        expect(res.status, `headers=${JSON.stringify(headers)}`).toBe(404);
      }

      for (const method of ["GET", "PUT", "DELETE"]) {
        const res = await fetch(`${baseUrl}/v1/codex/pre-tool-use`, {
          method,
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(res.status, `method=${method}`).toBe(404);
      }

      const unknownRoute = await fetch(`${baseUrl}/v1/nonexistent`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: "{}",
      });
      expect(unknownRoute.status).toBe(404);

      // Codex hook endpoints fail open with 200 { hookOutput: null } on invalid JSON;
      // acceptance rejects invalid payloads with 400.
      for (const route of ["/v1/codex/pre-tool-use", "/v1/codex/post-tool-use"]) {
        const badJson = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: "{not-json",
        });
        expect(badJson.status, `badJson ${route}`).toBe(200);
        expect(await badJson.json()).toEqual({ hookOutput: null });
      }
      const badAccept = await fetch(acceptanceUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ version: 1 }),
      });
      expect(badAccept.status).toBe(400);

      // Positive control: exact Bearer token + valid POST succeeds and deduplicates by (session_id, turn_id, tool_use_id).
      const prePayload = {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        session_id: "dedup-session",
        turn_id: "dedup-turn",
        tool_use_id: "dedup-call",
        tool_input: { command: "pnpm test" },
      };
      const first = await fetch(`${baseUrl}/v1/codex/pre-tool-use`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(prePayload),
      });
      const second = await fetch(`${baseUrl}/v1/codex/pre-tool-use`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(prePayload),
      });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(preToolUseMock).toHaveBeenCalledTimes(1);

      // Mutating turn_id or tool_use_id produces a distinct dedup key.
      const third = await fetch(`${baseUrl}/v1/codex/pre-tool-use`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...prePayload, turn_id: "dedup-turn-2" }),
      });
      expect(third.status).toBe(200);
      expect(preToolUseMock).toHaveBeenCalledTimes(2);
    });

    it("enforces exact single-field acceptance identity matching for both post_tool_use and code_mode reductions", async () => {
      // 1) post_tool_use identity: (session_id, turn_id, tool_use_id)
      const directCommit = vi.fn(async () => {});
      preparePostToolUseMock.mockResolvedValueOnce({
        hookOutput: {
          continue: false as const,
          stopReason: "reduced",
          hookSpecificOutput: {
            hookEventName: "PostToolUse" as const,
            response_id: "resp-direct-matrix",
          },
        },
        responseId: "resp-direct-matrix",
        staged: {
          metadata: { objectId: "resp-direct-matrix" } as never,
          persist: vi.fn(async () => {}),
          commit: directCommit,
          discard: vi.fn(async () => {}),
        },
      });
      const stageDirect = await fetch(`${baseUrl}/v1/post-tool-use`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          session_id: "sess-1",
          turn_id: "turn-1",
          hook_event_name: "PostToolUse",
          tool_use_id: "tool-1",
          tool_name: "Bash",
          is_code_mode_nested: false,
          token_miser_acceptance_version: 1,
          token_miser_exact_tool_response_version: 1,
          parent_intent: "Inspect output.",
          token_miser_exact_tool_response: "raw",
          tool_response: "raw",
        }),
      });
      expect(stageDirect.status).toBe(200);

      const directExact = {
        version: 1,
        response_id: "resp-direct-matrix",
        session_id: "sess-1",
        turn_id: "turn-1",
        tool_use_id: "tool-1",
      };
      for (const badAccept of [
        { ...directExact, session_id: "sess-other" },
        { ...directExact, turn_id: "turn-other" },
        { ...directExact, tool_use_id: "tool-other" },
        {
          version: 1,
          response_id: "resp-direct-matrix",
          thread_id: "sess-1",
          turn_id: "turn-1",
          call_id: "tool-1",
          cell_id: "cell-1",
        },
      ]) {
        const res = await fetch(acceptanceUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify(badAccept),
        });
        expect(res.status).toBe(404);
      }
      expect(directCommit).not.toHaveBeenCalled();

      const directOk = await fetch(acceptanceUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(directExact),
      });
      expect(directOk.status).toBe(200);
      expect(directCommit).toHaveBeenCalledTimes(1);

      // 2) code_mode identity: (thread_id, turn_id, call_id, cell_id)
      const codeModeCommit = vi.fn(async () => {});
      prepareCodeModeMock.mockResolvedValueOnce({
        response: {
          replacement: [{ type: "input_text" as const, text: "reduced-cm" }],
          response_id: "resp-cm-matrix",
        },
        staged: {
          metadata: { objectId: "resp-cm-matrix" } as never,
          persist: vi.fn(async () => {}),
          commit: codeModeCommit,
          discard: vi.fn(async () => {}),
        },
      });
      const stageCm = await fetch(`${baseUrl}/v1/reduce-code-mode-output`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          version: 1,
          thread_id: "thr-cm",
          turn_id: "turn-cm",
          call_id: "call-cm",
          cell_id: "cell-cm",
          script: "text('ok')",
          parent_intent: "Inspect files.",
          script_status: "Script completed",
          max_output_tokens: 10_000,
          model_visible_overhead_characters: 137,
          content_items: [{ type: "input_text", text: "huge output" }],
        }),
      });
      expect(stageCm.status).toBe(200);

      const cmExact = {
        version: 1,
        response_id: "resp-cm-matrix",
        thread_id: "thr-cm",
        turn_id: "turn-cm",
        call_id: "call-cm",
        cell_id: "cell-cm",
      };
      for (const badAccept of [
        { ...cmExact, thread_id: "thr-other" },
        { ...cmExact, turn_id: "turn-other" },
        { ...cmExact, call_id: "call-other" },
        { ...cmExact, cell_id: "cell-other" },
        {
          version: 1,
          response_id: "resp-cm-matrix",
          session_id: "thr-cm",
          turn_id: "turn-cm",
          tool_use_id: "call-cm",
        },
      ]) {
        const res = await fetch(acceptanceUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify(badAccept),
        });
        expect(res.status).toBe(404);
      }
      expect(codeModeCommit).not.toHaveBeenCalled();

      const cmOk = await fetch(acceptanceUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(cmExact),
      });
      expect(cmOk.status).toBe(200);
      expect(codeModeCommit).toHaveBeenCalledTimes(1);
    });
  });
});
