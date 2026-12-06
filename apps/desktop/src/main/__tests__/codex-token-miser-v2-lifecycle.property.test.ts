import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unwrapAutomaticTokenMiserCommand } from "@pwragent/shared/command-action-labels";
import type { ListCodexHooksResponse } from "@pwragent/shared/contracts/agent";
import type {
  AppServerNotification,
  AppServerPendingRequestNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { BackendClient } from "../app-server/backend-registry-types";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import {
  AutomaticCommandTokenMiser,
  buildAutomaticCommandWrapper,
} from "../token-miser/automatic-command-reducer";
import { TokenMiserPluginManager } from "../token-miser/token-miser-plugin-manager";
import type { TokenMiserStore } from "../token-miser/token-miser-store";
import {
  TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES,
  type TokenMiserObjectMetadata,
} from "../token-miser/token-miser-types";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true }).catch(() => undefined)),
  );
});

function createInMemoryTokenMiserStore() {
  let handleCounter = 0;
  let objectCounter = 0;
  const committed: TokenMiserObjectMetadata[] = [];
  const discarded: string[] = [];
  const store = {
    issueOutputHandle: () => `o${++handleCounter}`,
    startTurn: () => {},
    flushThread: async () => {},
    flushAll: async () => {},
    flushBoundedCommandReads: () => {},
    recordParentRequestUsage: () => {},
    stage: async (params: {
      handle?: string;
      threadId: string;
      turnId: string;
      toolUseId: string;
      toolName: string;
      backend?: "codex" | "claude" | "acp:antigravity";
      replacementCharacters: number;
      disposition?: "summarized" | "passed_through";
    }) => {
      const objectId = `obj-${++objectCounter}`;
      const metadata: TokenMiserObjectMetadata = {
        version: 1,
        objectId,
        threadId: params.threadId,
        turnId: params.turnId,
        toolUseId: params.toolUseId,
        toolName: params.toolName,
        ...(params.backend ? { backend: params.backend } : {}),
        createdAt: Date.now(),
        originalCharacters: TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES + 8_000,
        baselineParentTokens: Math.ceil(TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES / 4),
        replacementCharacters: params.replacementCharacters,
        retrievedCharacters: 0,
        replayTrackingVersion: 2,
        parentRequestsObservedAfterGate: 0,
        cachedReplayCount: 0,
        cachedBaselineTokens: 0,
        cachedRevealedTokens: 0,
        summary: { summary: "summarized", usefulDetails: [] },
        disposition: params.disposition,
      };
      let isCommitted = false;
      let isDiscarded = false;
      return {
        metadata,
        persist: async () => {},
        commit: async () => {
          if (isDiscarded) throw new Error("staged object was already discarded");
          if (isCommitted) return;
          // Yield a microtask so concurrent confirm / TTL races can interleave.
          await Promise.resolve();
          if (isDiscarded) throw new Error("staged object discarded mid-commit");
          isCommitted = true;
          committed.push(metadata);
        },
        discard: async () => {
          if (isCommitted) return;
          isDiscarded = true;
          discarded.push(objectId);
        },
      };
    },
  } as unknown as TokenMiserStore;
  return { store, committed, discarded };
}

function createOverlayStoreStub() {
  return {
    getThreadOverlayState: async () => undefined,
    listThreadOverlays: async () => [],
    listThreadSubAgents: async () => [],
    upsertThreadSubAgent: async () => {},
    upsertThreadSubAgents: async () => {},
    readThreadPricing: async () => ({ lines: [] }),
    readThreadToolAccounting: async () => ({ invocations: [] }),
    appendThreadUsageLines: async () => {},
    readLatestThreadUsageModel: async () => ({ model: "gpt-5.4" }),
    listThreadCompactions: async () => [],
    readLatestThreadCompactionAt: async () => undefined,
  } as never;
}

type LifecycleOp =
  | { kind: "prepare"; tool: "c1" | "c2" }
  | { kind: "approval"; tool: "c1" | "c2"; decision: "accept" | "decline" }
  | { kind: "itemStarted"; tool: "c1" | "c2" }
  | { kind: "finishOversized"; tool: "c1" | "c2" }
  | { kind: "postToolUse"; tool: "c1" | "c2" }
  | { kind: "itemCompleted"; tool: "c1" | "c2"; outputMode: "full" | "omitted" | "declined" }
  | { kind: "concurrentPostAndCompleted"; tool: "c1" | "c2"; outputMode: "full" | "omitted" }
  | { kind: "ttlFire"; tool: "c1" | "c2" }
  | { kind: "endTurn" };

const lifecycleOpArb: fc.Arbitrary<LifecycleOp> = fc.oneof(
  fc.record({ kind: fc.constant("prepare" as const), tool: fc.constantFrom("c1" as const, "c2" as const) }),
  fc.record({
    kind: fc.constant("approval" as const),
    tool: fc.constantFrom("c1" as const, "c2" as const),
    decision: fc.constantFrom("accept" as const, "decline" as const),
  }),
  fc.record({ kind: fc.constant("itemStarted" as const), tool: fc.constantFrom("c1" as const, "c2" as const) }),
  fc.record({ kind: fc.constant("finishOversized" as const), tool: fc.constantFrom("c1" as const, "c2" as const) }),
  fc.record({ kind: fc.constant("postToolUse" as const), tool: fc.constantFrom("c1" as const, "c2" as const) }),
  fc.record({
    kind: fc.constant("itemCompleted" as const),
    tool: fc.constantFrom("c1" as const, "c2" as const),
    outputMode: fc.constantFrom("full" as const, "omitted" as const, "declined" as const),
  }),
  fc.record({
    kind: fc.constant("concurrentPostAndCompleted" as const),
    tool: fc.constantFrom("c1" as const, "c2" as const),
    outputMode: fc.constantFrom("full" as const, "omitted" as const),
  }),
  fc.record({ kind: fc.constant("ttlFire" as const), tool: fc.constantFrom("c1" as const, "c2" as const) }),
  fc.constant({ kind: "endTurn" as const }),
);

async function replayCodexV2Lifecycle(ops: readonly LifecycleOp[]): Promise<void> {
  const { store, committed } = createInMemoryTokenMiserStore();
  let notificationHandler: ((notification: AppServerNotification) => Promise<void> | void) | undefined;
  let requestHandler: ((request: AppServerPendingRequestNotification) => Promise<unknown>) | undefined;
  const emittedEvents: Array<{ notification: AppServerNotification }> = [];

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
  } as unknown as BackendClient;

  const registry: DesktopBackendRegistry = createDesktopBackendRegistry({
    codexClient,
    overlayStore: createOverlayStoreStub(),
    tokenMiserStore: store,
    resolveTokenMiserEnabled: () => false,
    resolveTokenMiserBoundedCommands: () => true,
  });
  registry.onEvent((event) => {
    emittedEvents.push({ notification: event.notification });
  });

  const reducer = (registry as unknown as { automaticCommandTokenMiser: AutomaticCommandTokenMiser })
    .automaticCommandTokenMiser;
  const slotsMap = (reducer as unknown as {
    slots: Map<string, {
      outPath: string;
      donePath: string;
      readyPath: string;
      respPath: string;
      deliveredText?: string;
      handle?: string;
      processing?: Promise<void>;
    }>;
    disposeSlot(key: string, slot: unknown, discardStaged: boolean): Promise<void>;
  });

  const threadId = "mbt-codex-thread";
  let turnIndex = 1;
  let turnId = `turn-${turnIndex}`;

  const startCurrentTurn = async () => {
    registryModules(registry).turnState.registerTurn({ backend: "codex", threadId, turnId });
    await notificationHandler!({
      method: "turn/started",
      params: { threadId, turn: { id: turnId } },
    } as AppServerNotification);
  };

  type ToolModel = {
    toolUseId: string;
    originalCommand: string;
    wrappedCommand: string;
    deliveredText?: string;
    hasStagedReduction: boolean;
    declined: boolean;
    committedByOracle: boolean;
    expiredByTtl: boolean;
    approvalSeq: number;
  };
  let toolSeq = 0;
  let approvalSeq = 0;
  const activeTools = new Map<"c1" | "c2", ToolModel>();
  const noisyPayload = `${"ok verbose test output line 0123456789abcdef0123456789abcdef\n".repeat(750)}AssertionError: expected 1 to equal 2\n`;

  try {
    await startCurrentTurn();
    for (const op of ops) {
      if (op.kind === "prepare") {
        if (activeTools.has(op.tool)) continue;
        const toolUseId = `${turnId}-${op.tool}-${++toolSeq}`;
        const originalCommand = `pnpm test --filter ${op.tool}-${toolSeq}`;
        const prepared = await reducer.prepareCommand({
          backend: "codex",
          threadId,
          turnId,
          toolUseId,
          toolName: "Bash",
          command: originalCommand,
        });
        expect(prepared).toBeDefined();
        activeTools.set(op.tool, {
          toolUseId,
          originalCommand,
          wrappedCommand: prepared!.wrappedCommand,
          hasStagedReduction: false,
          declined: false,
          committedByOracle: false,
          expiredByTtl: false,
          approvalSeq: 0,
        });
        continue;
      }

      if (op.kind === "endTurn") {
        const endingTools = [...activeTools.values()];
        await notificationHandler!({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId } },
        } as AppServerNotification);
        for (const tool of endingTools) {
          expect(reducer.getOriginalCommand("codex", threadId, tool.toolUseId)).toBeUndefined();
        }
        expect(reducer.activeSlotCount).toBe(0);
        activeTools.clear();
        turnId = `turn-${++turnIndex}`;
        await startCurrentTurn();
        continue;
      }

      const tool = activeTools.get(op.tool);
      if (!tool) continue;
      const slotKey = JSON.stringify(["codex", threadId, tool.toolUseId]);

      if (op.kind === "approval") {
        if (tool.declined || tool.hasStagedReduction || tool.approvalSeq > 0) continue;
        const reqId = `req-${++approvalSeq}`;
        tool.approvalSeq = approvalSeq;
        const beforeLen = emittedEvents.length;
        const approvalPromise = requestHandler!({
          method: "item/commandExecution/requestApproval",
          params: {
            requestId: reqId,
            threadId,
            turnId,
            itemId: tool.toolUseId,
            command: tool.wrappedCommand,
            commandActions: [{ type: "read", path: "/tmp/pwragent-tm-wrapper.out" }],
            proposedExecpolicyAmendment: ["__tm_w=0"],
          },
        } as AppServerPendingRequestNotification);
        await vi.waitFor(() => {
          expect(
            emittedEvents.slice(beforeLen).some(
              (e) => e.notification.method === "item/commandExecution/requestApproval"
                && (e.notification.params as { requestId?: string }).requestId === reqId,
            ),
          ).toBe(true);
        });
        const emittedApproval = emittedEvents.slice(beforeLen).find(
          (e) => e.notification.method === "item/commandExecution/requestApproval"
            && (e.notification.params as { requestId?: string }).requestId === reqId,
        )!;
        expect((emittedApproval.notification.params as Record<string, unknown>).command).toBe(tool.originalCommand);
        expect((emittedApproval.notification.params as Record<string, unknown>).commandActions).toBeUndefined();
        expect((emittedApproval.notification.params as Record<string, unknown>).proposedExecpolicyAmendment).toBeUndefined();
        await registry.submitServerRequest({
          backend: "codex",
          threadId,
          turnId,
          requestId: reqId,
          response: { decision: op.decision },
        });
        await approvalPromise;
        if (op.decision === "decline") {
          tool.declined = true;
          await vi.waitFor(() => {
            expect(slotsMap.slots.has(slotKey)).toBe(false);
          });
        }
        continue;
      }

      if (op.kind === "itemStarted") {
        const beforeLen = emittedEvents.length;
        await notificationHandler!({
          method: "item/started",
          params: {
            threadId,
            turnId,
            item: {
              id: tool.toolUseId,
              type: "commandExecution",
              command: tool.wrappedCommand,
              commandActions: [{ type: "read", path: "/tmp/pwragent-tm-wrapper.out" }],
              status: "inProgress",
            },
          },
        } as AppServerNotification);
        const emitted = emittedEvents.slice(beforeLen).find((e) => e.notification.method === "item/started")!;
        const item = (emitted.notification.params as { item?: Record<string, unknown> }).item;
        expect(item?.command).toBe(tool.originalCommand);
        expect(item?.commandActions).toBeUndefined();
        continue;
      }

      if (op.kind === "finishOversized") {
        const slot = slotsMap.slots.get(slotKey);
        if (!slot || tool.hasStagedReduction || tool.declined || tool.expiredByTtl) continue;
        await fs.writeFile(slot.outPath, noisyPayload, "utf8");
        await fs.writeFile(slot.donePath, "1\n", "utf8");
        await vi.waitFor(() => {
          expect(slot.deliveredText).toBeDefined();
        }, { timeout: 2_000 });
        tool.deliveredText = slot.deliveredText;
        tool.hasStagedReduction = true;
        continue;
      }

      if (op.kind === "ttlFire") {
        const slot = slotsMap.slots.get(slotKey);
        if (!slot) continue;
        // Simulate TTL firing while slot is idle (never finished).
        if (!tool.hasStagedReduction) {
          tool.expiredByTtl = true;
          await slotsMap.disposeSlot(slotKey, slot, true);
        }
        continue;
      }

      if (op.kind === "postToolUse") {
        if (!tool.hasStagedReduction) continue;
        await (registry as unknown as {
          confirmCodexAutomaticCommand(params: { threadId: string; toolUseId: string; output?: string }): Promise<void>;
        }).confirmCodexAutomaticCommand({
          threadId,
          toolUseId: tool.toolUseId,
          output: tool.deliveredText,
        });
        if (!tool.declined && !tool.expiredByTtl) {
          tool.committedByOracle = true;
        }
        const matchingCommits = committed.filter((row) => row.toolUseId === tool.toolUseId);
        expect(matchingCommits).toHaveLength(tool.committedByOracle ? 1 : 0);
        continue;
      }

      if (op.kind === "itemCompleted") {
        const beforeLen = emittedEvents.length;
        const aggregatedOutput = op.outputMode === "full"
          ? tool.deliveredText
          : undefined;
        await notificationHandler!({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: tool.toolUseId,
              type: "commandExecution",
              command: tool.wrappedCommand,
              commandActions: [{ type: "read", path: "/tmp/pwragent-tm-wrapper.out" }],
              status: op.outputMode === "declined" ? "declined" : "completed",
              ...(aggregatedOutput !== undefined ? { aggregatedOutput } : {}),
            },
          },
        } as AppServerNotification);
        const emitted = emittedEvents.slice(beforeLen).find((e) => e.notification.method === "item/completed")!;
        const item = (emitted.notification.params as { item?: Record<string, unknown> }).item;
        expect(item?.command).toBe(tool.originalCommand);
        expect(item?.commandActions).toBeUndefined();

        if (op.outputMode === "declined") {
          tool.declined = true;
        } else if (op.outputMode === "full" && tool.hasStagedReduction && !tool.declined && !tool.expiredByTtl) {
          tool.committedByOracle = true;
        }
        const matchingCommits = committed.filter((row) => row.toolUseId === tool.toolUseId);
        expect(matchingCommits).toHaveLength(tool.committedByOracle ? 1 : 0);
        continue;
      }

      if (op.kind === "concurrentPostAndCompleted") {
        if (!tool.hasStagedReduction) continue;
        const beforeLen = emittedEvents.length;
        const aggregatedOutput = op.outputMode === "full" ? tool.deliveredText : undefined;
        await Promise.all([
          (registry as unknown as {
            confirmCodexAutomaticCommand(params: { threadId: string; toolUseId: string; output?: string }): Promise<void>;
          }).confirmCodexAutomaticCommand({
            threadId,
            toolUseId: tool.toolUseId,
            output: tool.deliveredText,
          }),
          notificationHandler!({
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: tool.toolUseId,
                type: "commandExecution",
                command: tool.wrappedCommand,
                commandActions: [{ type: "read", path: "/tmp/pwragent-tm-wrapper.out" }],
                status: "completed",
                ...(aggregatedOutput !== undefined ? { aggregatedOutput } : {}),
              },
            },
          } as AppServerNotification),
        ]);
        const emitted = emittedEvents.slice(beforeLen).find((e) => e.notification.method === "item/completed")!;
        const item = (emitted.notification.params as { item?: Record<string, unknown> }).item;
        expect(item?.command).toBe(tool.originalCommand);
        expect(item?.commandActions).toBeUndefined();
        if (!tool.declined && !tool.expiredByTtl) {
          tool.committedByOracle = true;
        }
        const matchingCommits = committed.filter((row) => row.toolUseId === tool.toolUseId);
        expect(matchingCommits).toHaveLength(tool.committedByOracle ? 1 : 0);
      }
    }
  } finally {
    await registry.close();
  }
}

describe("Codex Token Miser v2 MBT lifecycle & scaling audit", () => {
  it.skipIf(process.platform === "win32")(
    "preserves staged reduction when non-declined item/completed arrives with omitted output before PostToolUse",
    async () => {
      await replayCodexV2Lifecycle([
        { kind: "prepare", tool: "c1" },
        { kind: "itemStarted", tool: "c1" },
        { kind: "finishOversized", tool: "c1" },
        { kind: "itemCompleted", tool: "c1", outputMode: "omitted" },
        { kind: "postToolUse", tool: "c1" },
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "commits exactly once and restores display when PostToolUse and item/completed race concurrently",
    async () => {
      await replayCodexV2Lifecycle([
        { kind: "prepare", tool: "c1" },
        { kind: "itemStarted", tool: "c1" },
        { kind: "finishOversized", tool: "c1" },
        { kind: "concurrentPostAndCompleted", tool: "c1", outputMode: "omitted" },
        { kind: "endTurn" },
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves invariants across generated Codex v2 lifecycle interleavings",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(lifecycleOpArb, { minLength: 4, maxLength: 20, size: "max" }),
          async (ops) => {
            await replayCodexV2Lifecycle(ops);
          },
        ),
        { numRuns: 10 },
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps plugin writes, listHooks, and batchWriteConfig O(1) under concurrent bursts and N sequential turns",
    async () => {
      const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-tm-scale-"));
      tempDirs.push(stateDir);

      let pluginCommandCount = 0;
      const pluginManager = new TokenMiserPluginManager({
        stateDir,
        profileName: "scale",
        executablePath: "/Applications/PwrAgent",
        hookEntryPath: "/tmp/token-miser-hook.js",
        platform: "darwin",
        runCodexCommand: async () => {
          pluginCommandCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 2));
        },
      });
      const writeSourceSpy = vi.spyOn(
        pluginManager as unknown as { writePluginSource(): Promise<unknown> },
        "writePluginSource",
      );

      let listHooksCalls = 0;
      let batchWriteCalls = 0;
      const preKey = `${pluginManager.pluginId}:hooks/hooks.json:pre_tool_use:0:0`;
      const codexClient = {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onRequest: () => () => {},
        listHooks: async (): Promise<ListCodexHooksResponse> => {
          listHooksCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return {
            supported: true,
            data: [{
              cwd: stateDir,
              warnings: [],
              errors: [],
              hooks: [{
                key: preKey,
                eventName: "preToolUse",
                matcher: "Bash",
                statusMessage: null,
                sourcePath: "/tmp/hooks.json",
                source: "plugin",
                pluginId: pluginManager.pluginId,
                enabled: true,
                isManaged: false,
                currentHash: "sha256:pre/sha256:bundle",
                trustStatus: "untrusted",
                handlerType: "command",
                command: "echo pre",
              }],
            }],
          };
        },
        batchWriteConfig: async () => {
          batchWriteCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { status: "ok", version: "v1", filePath: "/tmp/config.toml" };
        },
      } as unknown as BackendClient;

      const { store } = createInMemoryTokenMiserStore();
      const registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore: createOverlayStoreStub(),
        tokenMiserStore: store,
        resolveTokenMiserEnabled: () => false,
        resolveTokenMiserBoundedCommands: () => true,
      });
      const internals = registry as unknown as {
        tokenMiserHookBridge?: { start(): Promise<void>; close(): Promise<void> };
        tokenMiserPluginManager?: TokenMiserPluginManager;
        tokenMiserStateDir?: string;
        resolveTokenMiserCodexRuntimeFn?: () => Promise<{ codexCommand: string; codexEnv: NodeJS.ProcessEnv }>;
        prepareTokenMiserRuntime(): Promise<void>;
      };
      internals.tokenMiserHookBridge = { start: async () => {}, close: async () => {} };
      internals.tokenMiserPluginManager = pluginManager;
      internals.tokenMiserStateDir = stateDir;
      internals.resolveTokenMiserCodexRuntimeFn = async () => ({
        codexCommand: "/opt/homebrew/bin/codex",
        codexEnv: { CODEX_HOME: path.join(stateDir, "codex-home") },
      });

      try {
        // 1. Concurrent burst of 8 parallel prepareTokenMiserRuntime() calls must coalesce to 1.
        await Promise.all(Array.from({ length: 8 }, () => internals.prepareTokenMiserRuntime()));
        expect(pluginCommandCount).toBe(3);
        expect(writeSourceSpy).toHaveBeenCalledTimes(1);
        expect(listHooksCalls).toBe(1);
        expect(batchWriteCalls).toBe(1);

        // 2. Scaling probe across N = 40 sequential turns must do 0 extra writes/RPCs.
        for (let i = 0; i < 40; i++) {
          await internals.prepareTokenMiserRuntime();
        }
        expect(pluginCommandCount).toBe(3);
        expect(writeSourceSpy).toHaveBeenCalledTimes(1);
        expect(listHooksCalls).toBe(1);
        expect(batchWriteCalls).toBe(1);
      } finally {
        await registry.close();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "bounds listHooks probes across N sequential turns when Codex reports no matching plugin hooks",
    async () => {
      const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-tm-nohooks-"));
      tempDirs.push(stateDir);

      const pluginManager = new TokenMiserPluginManager({
        stateDir,
        profileName: "nohooks",
        executablePath: "/Applications/PwrAgent",
        hookEntryPath: "/tmp/token-miser-hook.js",
        platform: "darwin",
        runCodexCommand: async () => {},
      });
      let listHooksCalls = 0;
      const codexClient = {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onRequest: () => () => {},
        listHooks: async (): Promise<ListCodexHooksResponse> => {
          listHooksCalls += 1;
          return { supported: true, data: [{ cwd: stateDir, warnings: [], errors: [], hooks: [] }] };
        },
        batchWriteConfig: async () => ({ status: "ok", version: "v1", filePath: "/tmp/config.toml" }),
      } as unknown as BackendClient;

      const { store } = createInMemoryTokenMiserStore();
      const registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore: createOverlayStoreStub(),
        tokenMiserStore: store,
        resolveTokenMiserEnabled: () => false,
        resolveTokenMiserBoundedCommands: () => true,
      });
      const internals = registry as unknown as {
        tokenMiserHookBridge?: { start(): Promise<void>; close(): Promise<void> };
        tokenMiserPluginManager?: TokenMiserPluginManager;
        tokenMiserStateDir?: string;
        resolveTokenMiserCodexRuntimeFn?: () => Promise<{ codexCommand: string; codexEnv: NodeJS.ProcessEnv }>;
        prepareTokenMiserRuntime(): Promise<void>;
      };
      internals.tokenMiserHookBridge = { start: async () => {}, close: async () => {} };
      internals.tokenMiserPluginManager = pluginManager;
      internals.tokenMiserStateDir = stateDir;
      internals.resolveTokenMiserCodexRuntimeFn = async () => ({
        codexCommand: "/opt/homebrew/bin/codex",
        codexEnv: { CODEX_HOME: path.join(stateDir, "codex-home") },
      });

      try {
        for (let i = 0; i < 40; i++) {
          await internals.prepareTokenMiserRuntime();
        }
        // Bounded retries (<= 2) rather than O(N) listHooks RPCs on every turn.
        expect(listHooksCalls).toBeLessThanOrEqual(2);
      } finally {
        await registry.close();
      }
    },
  );

  it("round-trips arbitrary commands through buildAutomaticCommandWrapper and unwrapAutomaticTokenMiserCommand", () => {
    const commandArb = fc.array(
      fc.stringMatching(/^[a-zA-Z0-9._/ ='"$|-]{1,40}$/),
      { minLength: 1, maxLength: 4 },
    ).map((lines) => lines.join("\n"));

    fc.assert(
      fc.property(
        commandArb,
        fc.constantFrom<"subshell" | "brace">("subshell", "brace"),
        fc.integer({ min: 100, max: 50_000 }),
        (command, shellMode, thresholdBytes) => {
          const wrapped = buildAutomaticCommandWrapper({
            command,
            shellMode,
            outPath: "/var/folders/tmp/pwragent-tm-123-abc.out",
            donePath: "/var/folders/tmp/pwragent-tm-123-abc.done",
            respPath: "/var/folders/tmp/pwragent-tm-123-abc.resp",
            readyPath: "/var/folders/tmp/pwragent-tm-123-abc.ready",
            thresholdBytes,
          });
          expect(unwrapAutomaticTokenMiserCommand(wrapped)).toBe(command);
          const zshWrapped = `/bin/zsh -lc '${wrapped.replace(/'/g, "'\\''")}'`;
          expect(unwrapAutomaticTokenMiserCommand(zshWrapped)).toBe(command);
        },
      ),
      { numRuns: 50 },
    );
  });
});
