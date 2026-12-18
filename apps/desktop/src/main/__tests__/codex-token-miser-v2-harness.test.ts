import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListCodexHooksResponse } from "@pwragent/shared/contracts/agent";
import type {
  AppServerNotification,
  AppServerPendingRequestNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendClient } from "../app-server/backend-registry-types";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { disposeAppState, initializeAppState } from "../state/app-state";
import { disposeDesktopConfigStore, initializeDesktopConfigStore } from "../settings/config-store/desktop-config-store-singleton";
import { disposeDesktopSettingsService, initializeDesktopSettingsService } from "../settings/desktop-settings-singleton";
import {
  AutomaticCommandTokenMiser,
} from "../token-miser/automatic-command-reducer";
import {
  buildCodexPreToolUseRewriteOutput,
  parseCodexPostToolUsePayload,
  parseCodexPreToolUsePayload,
  TokenMiserHookBridge,
} from "../token-miser/token-miser-hook-bridge";
import { CODEX_TOKEN_MISER_HOOKS } from "../token-miser/token-miser-codex-hooks";
import { TokenMiserService } from "../token-miser/token-miser-service";
import {
  estimateTokenCount,
  serializeToolResponse,
  TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES,
  utf8ByteLength,
} from "../token-miser/token-miser-types";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { TestTokenMiserStore as TokenMiserStore } from "./token-miser-test-store";

function runShellAsync(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", command], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 0 });
    });
  });
}

describe("stock upstream Codex Token Miser v2 end-to-end harness", () => {
  let directory: string;
  let stateDb: StateDb;
  let overlayStore: SqliteOverlayStore;
  let tokenMiserStore: TokenMiserStore;
  let registry: DesktopBackendRegistry;
  let hookBridge: TokenMiserHookBridge;
  let reducer: AutomaticCommandTokenMiser;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-codex-v2-harness-"));
    stateDb = openInMemoryStateDb();
    overlayStore = new SqliteOverlayStore(stateDb);
    tokenMiserStore = new TokenMiserStore(path.join(directory, "token-miser-objects"));
  });

  afterEach(async () => {
    await hookBridge?.close().catch(() => {});
    await reducer?.close().catch(() => {});
    await registry?.close().catch(() => {});
    stateDb.close();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it.skipIf(process.platform === "win32").each([
    "current trust", "rollover", "external approval", "overlapping decisions", "recent approval",
  ])("enforces Codex hook consent for %s", async (scenario) => {
    const service = new TokenMiserService({
      store: tokenMiserStore,
      isEnabled: () => false,
      isEnabledByDefault: () => true,
      generateSummary: async () => ({ status: "unavailable", reason: "stock_codex" }),
    });
    hookBridge = new TokenMiserHookBridge({ stateDir: path.join(directory, "tm-state"), service });
    let revision = 1;
    let hooksAvailable = true;
    let approvalGate: Promise<void> | undefined;
    const saved = new Map();
    const listHooks = vi.fn(async (): Promise<ListCodexHooksResponse> => ({
      supported: true,
      data: hooksAvailable ? [{
        cwd: directory, warnings: [], errors: [],
        hooks: CODEX_TOKEN_MISER_HOOKS.map((declaration) => {
          const currentHash = `${declaration.eventName}-opaque-${revision}`;
          return {
            key: declaration.key, eventName: declaration.eventName, matcher: declaration.matcher, command: declaration.command,
            statusMessage: declaration.status, sourcePath: "/<session-flags>/config.toml",
            source: "sessionFlags", pluginId: null, enabled: false, isManaged: false, handlerType: "command",
            currentHash, trustStatus: saved.get(declaration.key) === currentHash ? "trusted" : "untrusted",
          };
        }),
      }] : [],
    }));
    const batchWriteConfig = vi.fn(async (params: Parameters<NonNullable<BackendClient["batchWriteConfig"]>>[0]) => {
      await approvalGate;
      for (const [key, state] of Object.entries(params.edits[0]!.value as Record<string, { trusted_hash: string }>)) {
        saved.set(key, state.trusted_hash);
      }
      return { status: "ok", version: "sha256:next", filePath: "/tmp/config.toml" };
    });
    const promotion = Promise.withResolvers<void>();
    const codexClient = {
      close: async () => {},
      getInitializeResult: async () => ({ methods: [] }),
      listThreads: async () => [],
      onNotification: () => () => {},
      onRequest: () => () => {},
      listHooks,
      batchWriteConfig,
      rolloverAppServer: async () => {
        await promotion.promise;
        hooksAvailable = true;
        return { kind: "promoted", generation: 2 };
      },
    } as unknown as BackendClient;
    registry = createDesktopBackendRegistry({
      codexClient, overlayStore, tokenMiserStore,
      resolveTokenMiserEnabled: () => false,
      resolveTokenMiserBoundedCommands: () => true,
    });
    Object.assign(registry, { tokenMiserHookBridge: hookBridge, tokenMiserStateDir: path.join(directory, "tm-state") });

    await Promise.all([registry.prepareTokenMiserRuntimeAtStartup(), registry.prepareTokenMiserRuntimeAtStartup()]);
    expect(listHooks).toHaveBeenCalledTimes(1);
    expect(batchWriteConfig).not.toHaveBeenCalled();
    if (scenario === "rollover") {
      hooksAvailable = false;
      const supervisor = registryModules(registry).codexRuntimeSupervisor;
      supervisor.setRuntimeRestartPending(true);
      await supervisor.requestCodexRuntimeSwitch();
      const duringRollover = Promise.all([
        registry.readCodexTokenMiserHookConsent({ includeSettled: true }),
        registry.readCodexTokenMiserHookConsent(),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      promotion.resolve();
      expect(await duringRollover).toMatchObject([{ status: "needsApproval" }, { status: "needsApproval" }]);
      return;
    }

    if (scenario === "overlapping decisions" || scenario === "recent approval") {
      const overlapping = await registry.readCodexTokenMiserHookConsent();
      const write = Promise.withResolvers<void>();
      approvalGate = write.promise;
      const approve = registry.decideCodexTokenMiserHookConsent(overlapping!.id, "approve");
      await vi.waitFor(() => expect(batchWriteConfig).toHaveBeenCalledOnce());
      if (scenario === "recent approval") {
        write.resolve();
        await approve;
        expect((await registry.readCodexTokenMiserHookConsent({ includeSettled: true }))?.status).toBe("approved");
      }
      const decline = registry.decideCodexTokenMiserHookConsent(overlapping!.id, "continue");
      write.resolve();
      await expect(Promise.all([approve, decline])).resolves.toEqual([null, null]);
      expect((await registry.readCodexTokenMiserHookConsent({ includeSettled: true }))?.status).toBe("declined");
      return;
    }

    if (scenario === "external approval") {
      const shown = await registry.readCodexTokenMiserHookConsent();
      await registry.decideCodexTokenMiserHookConsent(shown!.id, "continue");
      // Another profile trusts the current declaration in the shared Codex home.
      for (const hook of CODEX_TOKEN_MISER_HOOKS) saved.set(hook.key, `${hook.eventName}-opaque-${revision}`);
      expect((await registry.readCodexTokenMiserHookConsent({ includeSettled: true }))?.status).toBe("declined");
      const optIn = await registry.readCodexTokenMiserHookConsent({ revealDeclined: true, includeSettled: true });
      expect(optIn?.status).toBe("needsApproval");
      expect(await registry.decideCodexTokenMiserHookConsent(optIn!.id, "approve")).toBeNull();
      expect((await registry.readCodexTokenMiserHookConsent({ includeSettled: true }))?.status).toBe("approved");
      expect(batchWriteConfig).not.toHaveBeenCalled();
      return;
    }
    const shown = await registry.readCodexTokenMiserHookConsent();
    expect(shown).toMatchObject({ status: "needsApproval" });

    revision++;
    const changed = await registry.decideCodexTokenMiserHookConsent(shown!.id, "approve");
    expect(changed?.id).not.toBe(shown!.id);
    expect(batchWriteConfig).not.toHaveBeenCalled();
    expect(await registry.decideCodexTokenMiserHookConsent(changed!.id, "approve")).toBeNull();
    expect(batchWriteConfig).toHaveBeenCalledExactlyOnceWith({
      edits: [{
        keyPath: "hooks.state",
        value: Object.fromEntries(changed!.hooks.map((hook) => [hook.key, { trusted_hash: hook.currentHash }])),
        mergeStrategy: "upsert",
      }],
      reloadUserConfig: true,
    });
    expect((await registry.readCodexTokenMiserHookConsent({ includeSettled: true }))?.status).toBe("approved");
    revision++;
    const next = await registry.readCodexTokenMiserHookConsent();
    expect(await registry.decideCodexTokenMiserHookConsent(next!.id, "continue")).toBeNull();
    revision++;
    Object.assign(registry, { tokenMiserHookPreference: undefined });
    expect(await registry.readCodexTokenMiserHookConsent()).toBeNull();
    expect((await registry.readCodexTokenMiserHookConsent({ includeSettled: true }))?.status).toBe("declined");
    expect((await registry.readCodexTokenMiserHookConsent({ revealDeclined: true }))?.status).toBe("needsApproval");
    expect(batchWriteConfig).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform === "win32")("lets a capture finish through PostToolUse after the setting turns off", async () => {
    vi.stubEnv("PWRAGENT_HOME", path.join(directory, "profile-root"));
    try {
      const profile = initializeAppState();
      const configStore = initializeDesktopConfigStore();
      initializeDesktopSettingsService();
      await configStore.write({ experimental: { tokenMiserBoundedCommands: true, tokenMiserDefaultEnabled: true } }, ["experimental"]);
      registry = createDesktopBackendRegistry({ overlayStore: profile.overlayStore, configStore, mcpConnectionService: null });
      const owner = registry as unknown as {
        tokenMiserHookBridge: TokenMiserHookBridge;
        automaticCommandTokenMiser: AutomaticCommandTokenMiser;
        tokenMiserStore: Pick<TokenMiserStore, "listMetadata">;
      };
      const supervisor = registryModules(registry).codexRuntimeSupervisor;
      const switchRuntime = vi.spyOn(supervisor, "requestCodexRuntimeSwitch").mockResolvedValue();
      const descriptor = await owner.tokenMiserHookBridge.start();
      const invokeHook = async (url: string, event: string, toolUseId: string, command: string, output?: string) => {
        const response = await fetch(new URL(url, descriptor.url), {
          method: "POST",
          headers: { Authorization: `Bearer ${descriptor.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            hook_event_name: event, session_id: "draining-thread", turn_id: "draining-turn",
            tool_name: "Bash", tool_use_id: toolUseId, tool_input: { command }, tool_response: output,
          }),
        });
        expect(response.status).toBe(200);
        return await response.json() as { hookOutput: { hookSpecificOutput: { updatedInput: { command: string } } } | null };
      };
      const command = "node -e 'console.log(\"fixture output\\n\".repeat(20000))'";
      const before = await invokeHook("/v1/codex/pre-tool-use", "PreToolUse", "active", command);
      const wrapped = before.hookOutput?.hookSpecificOutput.updatedInput.command;
      expect(wrapped).toBeTruthy();
      expect(owner.automaticCommandTokenMiser.activeSlotCount).toBe(1);
      await configStore.write({ experimental: { tokenMiserBoundedCommands: false } }, ["experimental"]);
      expect(switchRuntime).toHaveBeenCalledOnce();
      const after = await invokeHook("/v1/codex/pre-tool-use", "PreToolUse", "new", command);
      expect(after.hookOutput).toBeNull();
      const result = await runShellAsync(wrapped!);
      expect(result.stdout).toContain("Output reference: o1");
      await invokeHook("/v1/codex/post-tool-use", "PostToolUse", "active", wrapped!, result.stdout);
      expect(owner.automaticCommandTokenMiser.activeSlotCount).toBe(0);
      expect(await owner.tokenMiserStore.listMetadata("draining-thread")).toHaveLength(1);
    } finally {
      try {
        await registry?.close();
      } finally {
        disposeDesktopSettingsService();
        disposeDesktopConfigStore();
        disposeAppState();
        vi.unstubAllEnvs();
      }
    }
  });

  it.skipIf(process.platform === "win32")(
    "reduces over-cap Codex commands via PreToolUse/PostToolUse, restores approval & item command display, tracks live replays, and supports direct plain-text retrieval",
    async () => {
      let notificationHandler: ((notification: AppServerNotification) => Promise<void> | void) | undefined;
      let requestHandler: ((request: AppServerPendingRequestNotification) => Promise<unknown>) | undefined;
      const emittedEvents: Array<{ backend: string; notification: AppServerNotification }> = [];

      const codexClient = {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: (listener: (notification: AppServerNotification) => Promise<void> | void) => {
          notificationHandler = listener;
          return () => {};
        },
        onRequest: (listener: (request: AppServerPendingRequestNotification) => Promise<unknown>) => {
          requestHandler = listener;
          return () => {};
        },
        readServerCapabilities: async () => {
          throw new Error("Method not found: server/capabilities/read");
        },
      } as unknown as BackendClient;

      const threadId = "codex-v2-thread-1";
      const turnId = "codex-v2-turn-1";

      // Wire store metadata updates into the registry's live replay/ledger pipeline
      // the same way backend-registry-wiring does for production instances.
      const ledgerRef: { current?: ReturnType<typeof registryModules>["threadUsageLedger"] } = {};
      tokenMiserStore = new TokenMiserStore(path.join(directory, "token-miser-objects-live"), {
        onMetadataUpdated: async (metadata, reason) => {
          ledgerRef.current?.rememberActiveTokenMiserReplayEntry(metadata);
          if (reason === "restore-stop" || reason === "stopped" || reason === "flushed" || reason === "replay") {
            return;
          }
          await ledgerRef.current?.publishLiveTokenMiserLedgerEntryInOrder(metadata);
        },
      });

      registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore,
        tokenMiserStore,
        resolveTokenMiserEnabled: () => false,
        resolveTokenMiserBoundedCommands: () => true,
      });
      const ledger = registryModules(registry).threadUsageLedger;
      ledgerRef.current = ledger;
      registry.onEvent((event) => {
        emittedEvents.push({ backend: event.backend, notification: event.notification });
      });

      reducer = new AutomaticCommandTokenMiser({
        store: tokenMiserStore,
        isEnabledForThread: async (backend, id) => {
          expect(backend).toBe("codex");
          expect(id).toBe(threadId);
          return true;
        },
        resolveParentModel: async () => ({ model: "gpt-5.4" }),
        getParentCumulativeInputTokens: (_backend, id) =>
          ledger.liveThreadReplayInputCursorRecords.get(["codex", id].join(":"))?.cumulativeInputTokens,
      });
      (registry as unknown as { automaticCommandTokenMiser?: AutomaticCommandTokenMiser }).automaticCommandTokenMiser = reducer;

      const service = new TokenMiserService({
        store: tokenMiserStore,
        isEnabled: () => false,
        isEnabledByDefault: () => true,
        generateSummary: async () => ({ status: "unavailable", reason: "stock_codex" }),
      });
      hookBridge = new TokenMiserHookBridge({
        stateDir: path.join(directory, "tm-bridge-live"),
        service,
        handleCodexPreToolUse: async (payload) => {
          const parsed = parseCodexPreToolUsePayload(payload);
          if (!parsed) return undefined;
          const prepared = await reducer.prepareCommand({
            backend: "codex",
            threadId: parsed.threadId,
            turnId: parsed.turnId,
            toolUseId: parsed.toolUseId,
            toolName: "Bash",
            command: parsed.command,
            tty: parsed.tty,
          });
          return prepared
            ? buildCodexPreToolUseRewriteOutput(parsed.toolInput, prepared.wrappedCommand)
            : undefined;
        },
        handleCodexPostToolUse: async (payload) => {
          const parsed = parseCodexPostToolUsePayload(payload);
          if (!parsed) return;
          await (registry as unknown as {
            confirmCodexAutomaticCommand(params: {
              threadId: string;
              toolUseId: string;
              output?: string;
            }): Promise<void>;
          }).confirmCodexAutomaticCommand({
            threadId: parsed.threadId,
            toolUseId: parsed.toolUseId,
            output: serializeToolResponse(parsed.toolResponse),
          });
        },
      });
      const descriptor = await hookBridge.start();
      const preUrl = new URL("/v1/codex/pre-tool-use", descriptor.url).toString();
      const postUrl = new URL("/v1/codex/post-tool-use", descriptor.url).toString();

      // Register active Codex turn so dynamic tools and tokenMiserStore turn retention are active.
      registryModules(registry).turnState.registerTurn({
        backend: "codex",
        threadId,
        turnId,
      });
      await notificationHandler!({
        method: "turn/started",
        params: { threadId, turn: { id: turnId } },
      } as AppServerNotification);

      // Seed an initial parent usage reading before the gate (model request #1).
      await notificationHandler!({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId,
          model: "gpt-5.4",
          tokenUsage: {
            total: { inputTokens: 20_000, cachedInputTokens: 0, outputTokens: 300, totalTokens: 20_300 },
            last: { inputTokens: 20_000, cachedInputTokens: 0, outputTokens: 300, totalTokens: 20_300 },
          },
        },
      } as AppServerNotification);

      // Create an over-cap (> 40 KB) failing test command fixture.
      const fixtureScript = path.join(directory, "codex-noisy.mjs");
      writeFileSync(
        fixtureScript,
        [
          "for (let i = 1; i <= 650; i++) {",
          "  console.log(`ok ${i} - noisy codex vitest output line ${i} padding-0123456789abcdef0123456789abcdef`);",
          "}",
          "console.error('AssertionError [ERR_ASSERTION]: expected 40000 to equal 10240 at codex-v2.test.ts:88');",
          "process.exit(1);",
        ].join("\n"),
        "utf8",
      );
      const originalCommand = `node ${JSON.stringify(fixtureScript)}`;

      // 1. PreToolUse wraps the Bash command using Codex's required wire format.
      const preRes = await fetch(preUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${descriptor.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: threadId,
          turn_id: turnId,
          tool_name: "Bash",
          tool_use_id: "call-codex-1",
          tool_input: { command: originalCommand },
        }),
      });
      expect(preRes.status).toBe(200);
      const preBody = await preRes.json() as {
        hookOutput?: {
          hookSpecificOutput?: {
            hookEventName?: string;
            permissionDecision?: string;
            updatedInput?: { command?: string };
          };
        };
      };
      expect(preBody.hookOutput?.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
      expect(preBody.hookOutput?.hookSpecificOutput?.permissionDecision).toBe("allow");
      const wrappedCommand = preBody.hookOutput?.hookSpecificOutput?.updatedInput?.command;
      expect(wrappedCommand).toBeDefined();
      expect(wrappedCommand).not.toBe(originalCommand);

      // 2. Approval request displays the EXACT original command and strips proposedExecpolicyAmendment.
      const approvalPromise = requestHandler!({
        method: "item/commandExecution/requestApproval",
        params: {
          requestId: "req-approve-1",
          threadId,
          turnId,
          itemId: "call-codex-1",
          command: wrappedCommand!,
          commandActions: [{ type: "read", path: "/tmp/pwragent-tm-wrapper.out" }],
          proposedExecpolicyAmendment: ["__tm_w=0"],
        },
      } as AppServerPendingRequestNotification);
      await vi.waitFor(() => {
        expect(
          emittedEvents.some((e) => e.notification.method === "item/commandExecution/requestApproval"),
        ).toBe(true);
      });
      const approvalEvent = emittedEvents.find(
        (e) => e.notification.method === "item/commandExecution/requestApproval",
      )!;
      expect((approvalEvent.notification.params as Record<string, unknown>).command).toBe(originalCommand);
      expect((approvalEvent.notification.params as Record<string, unknown>).proposedExecpolicyAmendment).toBeUndefined();
      expect((approvalEvent.notification.params as Record<string, unknown>).commandActions).toBeUndefined();
      await registry.submitServerRequest({
        backend: "codex",
        threadId,
        turnId,
        requestId: "req-approve-1",
        response: { decision: "accept" },
      });
      await approvalPromise;

      // 3. item/started displays the exact original command and clears wrapper-derived commandActions.
      await notificationHandler!({
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: {
            id: "call-codex-1",
            type: "commandExecution",
            command: wrappedCommand!,
            commandActions: [{ type: "read", path: "/tmp/pwragent-tm-wrapper.out" }],
            status: "inProgress",
          },
        },
      } as AppServerNotification);
      const startedEvent = emittedEvents.find((e) => e.notification.method === "item/started")!;
      const startedItem = (startedEvent.notification.params as { item?: Record<string, unknown> }).item;
      expect(startedItem?.command).toBe(originalCommand);
      expect(startedItem?.commandActions).toBeUndefined();

      // 4. Execute the wrapped command in real /bin/sh.
      const shellResult = await runShellAsync(wrappedCommand!);
      expect(shellResult.exitCode).toBe(1);
      expect(shellResult.stdout).toContain("Output reference: o1");
      expect(shellResult.stdout).toContain("AssertionError [ERR_ASSERTION]: expected 40000 to equal 10240");
      expect(utf8ByteLength(shellResult.stdout)).toBeLessThan(TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES);

      // Before PostToolUse / item/completed confirmation, nothing is committed.
      expect(await tokenMiserStore.listMetadata(threadId)).toEqual([]);

      // 5. PostToolUse confirms and commits synchronously before the next model request.
      const postRes = await fetch(postUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${descriptor.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hook_event_name: "PostToolUse",
          session_id: threadId,
          turn_id: turnId,
          tool_name: "Bash",
          tool_use_id: "call-codex-1",
          tool_input: { command: wrappedCommand! },
          tool_response: shellResult.stdout,
        }),
      });
      expect(postRes.status).toBe(200);

      // Subsequent item/completed is idempotent, still restores original command
      // even after PostToolUse disposed the active slot, and clears wrapper commandActions.
      expect(reducer.activeSlotCount).toBe(0);
      await notificationHandler!({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: "call-codex-1",
            type: "commandExecution",
            command: wrappedCommand!,
            commandActions: [{ type: "read", path: "/tmp/pwragent-tm-wrapper.out" }],
            status: "failed",
            aggregatedOutput: shellResult.stdout,
          },
        },
      } as AppServerNotification);
      const completedEvent = emittedEvents.find((e) => e.notification.method === "item/completed")!;
      const completedItem = (completedEvent.notification.params as { item?: Record<string, unknown> }).item;
      expect(completedItem?.command).toBe(originalCommand);
      expect(completedItem?.commandActions).toBeUndefined();

      const stored = await tokenMiserStore.listMetadata(threadId);
      expect(stored).toHaveLength(1);
      const entry = stored[0]!;
      expect(entry.objectId).toBeTruthy();
      expect(entry.backend).toBe("codex");
      expect(entry.disposition).toBe("summarized");
      expect(entry.baselineParentTokens).toBe(estimateTokenCount(TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES));
      expect(entry.lastParentCumulativeInputTokens).toBe(20_000);

      // 6. Stock Codex dynamic tool retrieval works with token_miser_enabled=false and returns plain text.
      const searchResponse = await requestHandler!({
        method: "item/tool/call",
        params: {
          requestId: "req-search-1",
          threadId,
          turnId,
          callId: "call-search-1",
          namespace: "pwragent",
          tool: "search_token_miser_output",
          arguments: { objectId: "o1", query: "line 500" },
        },
      } as AppServerPendingRequestNotification) as {
        success: boolean;
        contentItems?: Array<{ type: string; text?: string }>;
      };
      expect(searchResponse.success).toBe(true);
      const searchText = searchResponse.contentItems?.[0]?.text ?? "";
      expect(searchText).toContain("line 500");
      expect(searchText).not.toContain("<pwragent_token_miser_retrieval");

      const readResponse = await requestHandler!({
        method: "item/tool/call",
        params: {
          requestId: "req-read-1",
          threadId,
          turnId,
          callId: "call-read-1",
          namespace: "pwragent",
          tool: "read_token_miser_output",
          arguments: { objectId: "o1", startLine: 1, endLine: 2 },
        },
      } as AppServerPendingRequestNotification) as {
        success: boolean;
        contentItems?: Array<{ type: string; text?: string }>;
      };
      expect(readResponse.success).toBe(true);
      const readText = readResponse.contentItems?.[0]?.text ?? "";
      expect(readText).toContain("line 1");
      expect(readText).not.toContain("<pwragent_token_miser_retrieval");

      // tool_search discovers read_token_miser_output and returns plain JSON (no XML wrapper).
      const searchToolsResponse = await requestHandler!({
        method: "item/tool/call",
        params: {
          requestId: "req-tool-search-1",
          threadId,
          turnId,
          callId: "call-tool-search-1",
          namespace: "pwragent",
          tool: "tool_search",
          arguments: { query: "read_token_miser_output" },
        },
      } as AppServerPendingRequestNotification) as {
        success: boolean;
        contentItems?: Array<{ type: string; text?: string }>;
      };
      expect(searchToolsResponse.success).toBe(true);
      const searchToolsText = searchToolsResponse.contentItems?.[0]?.text ?? "";
      expect(searchToolsText).toContain("read_token_miser_output");
      expect(searchToolsText).not.toContain("<pwragent_token_miser_retrieval");

      const afterRetrieval = await tokenMiserStore.readMetadata(entry.objectId, threadId);
      expect(afterRetrieval?.retrievedCharacters).toBeGreaterThan(0);

      // 7. Live thread/tokenUsage/updated advances replay tracking (requests 2, 3, 4, 5).
      let cumulative = 20_000;
      for (const [idx, stepInputTokens] of [21_000, 22_000, 23_000, 24_000].entries()) {
        cumulative += stepInputTokens;
        await notificationHandler!({
          method: "thread/tokenUsage/updated",
          params: {
            threadId,
            turnId,
            model: "gpt-5.4",
            tokenUsage: {
              total: {
                inputTokens: cumulative,
                cachedInputTokens: 19_000 * (idx + 1),
                outputTokens: 400 * (idx + 1),
                totalTokens: cumulative + 400 * (idx + 1),
              },
              last: {
                inputTokens: stepInputTokens,
                cachedInputTokens: 19_000,
                outputTokens: 400,
                totalTokens: stepInputTokens + 400,
              },
            },
          },
        } as AppServerNotification);
      }

      const afterReplays = await tokenMiserStore.readMetadata(entry.objectId, threadId);
      // Requests 1 & 2 after gate are launch/first-receive; requests 3 & 4 count as 2 cached replays.
      expect(afterReplays?.parentRequestsObservedAfterGate).toBe(4);
      expect(afterReplays?.cachedReplayCount).toBe(2);
      expect(afterReplays?.cachedBaselineTokens).toBe(
        2 * estimateTokenCount(TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES),
      );

      // 8. Thread pricing / Token Miser savings ledger includes this interception with positive savings.
      const storedAccounting = await overlayStore.readThreadToolAccounting({
        backend: "codex",
        threadId,
      });
      const accounting = await ledger.withTokenMiserAccounting({
        backend: "codex",
        threadId,
        accounting: storedAccounting,
      });
      expect(accounting.tokenMiser?.interceptionCount).toBe(1);
      expect(accounting.tokenMiser?.cachedReplayCount).toBe(2);
      expect(accounting.tokenMiser?.savings?.savingsMicros).toBeGreaterThan(0);

      const liveSubAgents = registry.listLiveTokenMiserSubAgents(threadId, "codex");
      expect(liveSubAgents).toHaveLength(1);
      expect(liveSubAgents[0]?.tokenMiserAccounting).toMatchObject({
        decisionSource: "policy",
        gateCostMicros: 0,
        cachedReplayCount: 2,
      });
      expect(liveSubAgents[0]?.tokenMiserAccounting?.savingsMicros).toBeGreaterThan(0);

      // 9. Declining a wrapped command approval discards the slot and stores no extra row.
      const preDeclinedRes = await fetch(preUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${descriptor.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: threadId,
          turn_id: turnId,
          tool_name: "Bash",
          tool_use_id: "call-codex-declined",
          tool_input: { command: "rm -rf /tmp/nonexistent-example" },
        }),
      });
      const preDeclinedBody = await preDeclinedRes.json() as {
        hookOutput?: { hookSpecificOutput?: { updatedInput?: { command?: string } } };
      };
      const declinedWrapped = preDeclinedBody.hookOutput?.hookSpecificOutput?.updatedInput?.command;
      expect(declinedWrapped).toBeDefined();
      expect(reducer.activeSlotCount).toBe(1);

      const declinePromise = requestHandler!({
        method: "item/commandExecution/requestApproval",
        params: {
          requestId: "req-decline-1",
          threadId,
          turnId,
          itemId: "call-codex-declined",
          command: declinedWrapped!,
        },
      } as AppServerPendingRequestNotification);
      await vi.waitFor(() => {
        expect(
          emittedEvents.some(
            (e) =>
              e.notification.method === "item/commandExecution/requestApproval"
              && (e.notification.params as { requestId?: string }).requestId === "req-decline-1",
          ),
        ).toBe(true);
      });
      await registry.submitServerRequest({
        backend: "codex",
        threadId,
        turnId,
        requestId: "req-decline-1",
        response: { decision: "decline" },
      });
      await declinePromise;
      await vi.waitFor(() => {
        expect(reducer.activeSlotCount).toBe(0);
      });
      expect(await tokenMiserStore.listMetadata(threadId)).toHaveLength(1);

      // 10. Ending the turn clears remembered original-command mappings.
      expect(reducer.getOriginalCommand("codex", threadId, "call-codex-1")).toBe(originalCommand);
      await notificationHandler!({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId } },
      } as AppServerNotification);
      expect(reducer.getOriginalCommand("codex", threadId, "call-codex-1")).toBeUndefined();
    },
  );

  it.skipIf(process.platform === "win32")(
    "aligns legacy/v2 gating and skips v2 PreToolUse shell wrapping when the legacy pwrdrvr/codex reducer is active",
    async () => {
      let legacyEnabled = true;
      let boundedCommandsEnabled = false;
      const codexClient = {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onRequest: () => () => {},
      } as unknown as BackendClient;

      tokenMiserStore = new TokenMiserStore(path.join(directory, "tm-legacy-vs-v2-objects"));
      registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore,
        tokenMiserStore,
        resolveTokenMiserEnabled: () => legacyEnabled,
        resolveTokenMiserBoundedCommands: () => boundedCommandsEnabled,
      });

      const internals = registry as unknown as {
        resolveAutomaticTokenMiserEnabled(backend: string, override: boolean | undefined): boolean;
        tokenMiserReducerCapabilityState?: "supported" | "unsupported";
        automaticCommandTokenMiser?: AutomaticCommandTokenMiser;
      };

      // With only legacy token_miser_enabled=true and bounded_commands=false,
      // automatic Codex v2 is off (matching prepareTokenMiserRuntime's automaticV2Enabled).
      expect(internals.resolveAutomaticTokenMiserEnabled("codex", undefined)).toBe(false);

      // With both flags on AND a supported legacy pwrdrvr/codex fork runtime,
      // automatic v2 must skip shell wrapping so the fork's reducer is not double-gated.
      boundedCommandsEnabled = true;
      internals.tokenMiserReducerCapabilityState = "supported";
      expect(internals.resolveAutomaticTokenMiserEnabled("codex", undefined)).toBe(true);

      const autoMiser = internals.automaticCommandTokenMiser!;
      const threadId = "legacy-fork-thread";
      const turnId = "legacy-fork-turn";
      registryModules(registry).turnState.registerTurn({
        backend: "codex",
        threadId,
        turnId,
      });

      const forkPrepared = await autoMiser.prepareCommand({
        backend: "codex",
        threadId,
        turnId,
        toolUseId: "call-fork-1",
        toolName: "Bash",
        command: "pnpm test",
      });
      expect(forkPrepared).toBeUndefined();

      // Once legacy token_miser_enabled is turned off (even if capability state
      // was still cached as "supported"), automatic v2 takes over cleanly.
      legacyEnabled = false;
      const v2Prepared = await autoMiser.prepareCommand({
        backend: "codex",
        threadId,
        turnId,
        toolUseId: "call-v2-1",
        toolName: "Bash",
        command: "pnpm test",
      });
      expect(v2Prepared).toBeDefined();
      expect(v2Prepared?.wrappedCommand).toContain("__tm_w=0");
      await autoMiser.discardToolCall("codex", threadId, "call-v2-1");
    },
  );
});
