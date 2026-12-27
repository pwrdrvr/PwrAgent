import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AcpBackendId, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import fc from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyNavigationThreadEvent } from "../../renderer/src/lib/navigation-thread-event";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import {
  createKimiAcpRegistry,
  createOverlayStoreMock,
  createTestDesktopBackendRegistry as createDesktopBackendRegistry,
  emitCompletedTurn,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const CODEX_MODELS = [
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2-Sol",
    current: true,
    supportsReasoning: true,
    reasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "medium",
    supportsFast: true,
    serviceTiers: ["priority", "flex"],
  },
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3-Astra",
    supportsReasoning: true,
    reasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "medium",
    supportsFast: true,
    serviceTiers: ["priority", "flex"],
  },
  {
    id: "gpt-6.1-terra",
    label: "GPT-6.1-Terra",
    supportsReasoning: true,
    reasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "medium",
    supportsFast: true,
    serviceTiers: ["priority", "flex"],
  },
];

const CLAUDE_MODELS = [
  {
    id: "fable[1m]",
    label: "Fable 5.2 1M",
    current: true,
    supportsReasoning: true,
    reasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "high",
  },
  {
    id: "opus[1m]",
    label: "Opus 4.7 1M",
    supportsReasoning: true,
    reasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "high",
  },
];

function makeNavThread(params: {
  source: NavigationThreadSummary["source"];
  id: string;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
}): NavigationThreadSummary {
  return {
    id: params.id,
    source: params.source,
    title: "Target Thread",
    titleSource: "explicit",
    linkedDirectories: [],
    inbox: { inInbox: false },
    createdAt: 1000,
    updatedAt: 1000,
    executionMode: "default",
    model: params.model,
    reasoningEffort: params.reasoningEffort,
    serviceTier: params.serviceTier,
    fastMode: params.fastMode,
  };
}

async function createCaller(
  registry: ReturnType<typeof createDesktopBackendRegistry>,
  codexClient: MockBackendClient,
) {
  await registry.publishLocalEvent({
    backend: "codex",
    notification: {
      method: "turn/started",
      params: {
        threadId: "caller-thread",
        turnId: "caller-turn-1",
        turn: { id: "caller-turn-1" },
      },
    },
  });
  let callCount = 0;
  return async (tool: string, args: Record<string, unknown>) => {
    callCount += 1;
    const response = await codexClient.emitRequest({
      method: "item/tool/call",
      params: {
        threadId: "caller-thread",
        turnId: "caller-turn-1",
        callId: `call-${callCount}`,
        requestId: `call-${callCount}`,
        namespace: "pwragent",
        tool,
        arguments: args,
      },
    }) as { success: boolean; contentItems: Array<{ type: string; text?: string }> };
    const content = response.contentItems.find((item) => item.type === "inputText")?.text ?? "{}";
    return {
      success: response.success,
      payload: JSON.parse(content) as Record<string, unknown>,
    };
  };
}

describe("model override sync DST, MBT parity, and scaling audit", () => {
  // Finding 1 (DST pinned counterexample): if persistAcceptedTurnModelSettings
  // yields between overlayStore.setThreadModelSettings and emit("thread/modelSettings/updated")
  // outside ThreadModelSettings' per-thread lock, a concurrent manual edit writes
  // and emits the newer model first, and then the turn's stale event overwrites the UI.
  it("pinned DST: serializes accepted turn model persistence and emission with concurrent setThreadModelSettings", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      models: CODEX_MODELS,
      threads: [
        {
          id: "caller-thread",
          title: "Coordinator",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          updatedAt: 1000,
        },
        {
          id: "target-codex",
          title: "Target Codex",
          titleSource: "explicit",
          source: "codex",
          model: "gpt-6.2-sol",
          reasoningEffort: "medium",
          linkedDirectories: [],
          updatedAt: 1000,
        },
      ],
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        "codex:target-codex": {
          backend: "codex",
          threadId: "target-codex",
          model: "gpt-6.2-sol",
          reasoningEffort: "medium",
          executionMode: "default",
          extraLinkedDirectories: [],
        },
      },
    });
    const originalSet = overlayStore.setThreadModelSettings;
    let firstTurnWriteResolved!: () => void;
    const firstTurnWriteHit = new Promise<void>((resolve) => {
      firstTurnWriteResolved = resolve;
    });
    let allowTurnEmit!: () => void;
    const releaseTurnEmit = new Promise<void>((resolve) => {
      allowTurnEmit = resolve;
    });
    let intercepted = false;
    overlayStore.setThreadModelSettings = async (settings) => {
      const saved = await originalSet(settings);
      if (!intercepted && settings.model === "gpt-6.3-astra" && settings.expectedPreferences) {
        intercepted = true;
        firstTurnWriteResolved();
        // Hold right after overlay write, before persistAcceptedTurnModelSettings emits.
        await releaseTurnEmit;
      }
      return saved;
    };

    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      threadTitleGenerationService: null,
    });
    let nav = makeNavThread({
      source: "codex",
      id: "target-codex",
      model: "gpt-6.2-sol",
      reasoningEffort: "medium",
    });
    const unsubscribe = registry.onEvent((event) => {
      nav = applyNavigationThreadEvent(nav, event);
    });
    try {
      await registry.listBackends(
        { includeUnavailable: true, refreshModels: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      const call = await createCaller(registry, codexClient);

      const turnPromise = call("send_message_to_thread", {
        backend: "codex",
        threadId: "target-codex",
        prompt: "Switch to Astra",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      await firstTurnWriteHit;

      // Start concurrent manual edit to Terra while the turn holds the post-write seam.
      const manualPromise = registry.setThreadModelSettings({
        backend: "codex",
        threadId: "target-codex",
        model: "gpt-6.1-terra",
        reasoningEffort: "medium",
      });
      // Give the manual edit a chance to run ahead if the lock is not held!
      await new Promise<void>((resolve) => setImmediate(resolve));
      allowTurnEmit();

      await Promise.all([turnPromise, manualPromise]);

      const persisted = await overlayStore.getThreadOverlayState({
        backend: "codex",
        threadId: "target-codex",
      });
      expect(persisted).toMatchObject({
        model: "gpt-6.1-terra",
        reasoningEffort: "medium",
      });
      // Renderer projection MUST match persisted state, never regress to stale Astra.
      expect(nav).toMatchObject({
        model: persisted?.model,
        reasoningEffort: persisted?.reasoningEffort,
      });
    } finally {
      allowTurnEmit();
      unsubscribe();
      await registry.close();
    }
  });

  // DST fc.scheduler property: arbitrary interleaving of turn-start model
  // overrides, concurrent manual edits, observed Codex settings, and clock jumps
  // must always converge with renderer nav projection === persisted overlay ===
  // listThreads === resolveThread.
  it("DST: converges overlay, renderer projection, listThreads, and resolveThread under arbitrary async interleavings", async () => {
    const models = ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra"] as const;
    const efforts = ["medium", "high"] as const;
    const clock = createSimulatedClock(1_700_000_000_000);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.record({
            turnModel: fc.constantFrom(...models),
            turnEffort: fc.constantFrom(...efforts),
            manualModel: fc.constantFrom(...models),
            manualEffort: fc.constantFrom(...efforts),
            clockDeltaMs: fc.integer({ min: -5_000, max: 5_000 }),
          }),
          async (scheduler, scenario) => {
            const codexClient = new MockBackendClient({
              initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
              models: CODEX_MODELS,
              startTurnResults: [
                { threadId: "target-codex", turnId: "turn-1" },
                { threadId: "target-codex", turnId: "turn-2" },
              ],
              threads: [
                {
                  id: "caller-thread",
                  title: "Coordinator",
                  titleSource: "explicit",
                  source: "codex",
                  linkedDirectories: [],
                  updatedAt: 1000,
                },
                {
                  id: "target-codex",
                  title: "Target Codex",
                  titleSource: "explicit",
                  source: "codex",
                  model: "gpt-6.2-sol",
                  reasoningEffort: "medium",
                  linkedDirectories: [],
                  updatedAt: 1000,
                },
              ],
            });
            const rawStartTurn = codexClient.startTurn.bind(codexClient);
            codexClient.startTurn = async (params) =>
              await scheduler.schedule(Promise.resolve().then(() => rawStartTurn(params)));

            const overlayStore = createOverlayStoreMock({
              overlays: {
                "codex:target-codex": {
                  backend: "codex",
                  threadId: "target-codex",
                  model: "gpt-6.2-sol",
                  reasoningEffort: "medium",
                  executionMode: "default",
                  extraLinkedDirectories: [],
                },
              },
            });
            const rawSetModel = overlayStore.setThreadModelSettings;
            overlayStore.setThreadModelSettings = async (settings) => {
              const saved = await rawSetModel(settings);
              await scheduler.schedule(Promise.resolve());
              return saved;
            };

            const registry = createDesktopBackendRegistry({
              codexClient,
              overlayStore,
              threadTitleGenerationService: null,
            });
            let nav = makeNavThread({
              source: "codex",
              id: "target-codex",
              model: "gpt-6.2-sol",
              reasoningEffort: "medium",
            });
            const unsubscribe = registry.onEvent((event) => {
              nav = applyNavigationThreadEvent(nav, event);
            });
            try {
              await registry.listBackends(
                { includeUnavailable: true, refreshModels: true },
                issueProviderDiscoveryPermit("settings-user-action"),
              );
              const call = await createCaller(registry, codexClient);

              let settled = false;
              const ops = Promise.all([
                call("send_message_to_thread", {
                  backend: "codex",
                  threadId: "target-codex",
                  prompt: "Concurrent turn override",
                  model: scenario.turnModel,
                  reasoningEffort: scenario.turnEffort,
                }),
                scheduler.schedule(Promise.resolve()).then(async () => {
                  clock.jump(scenario.clockDeltaMs);
                  await registry.setThreadModelSettings({
                    backend: "codex",
                    threadId: "target-codex",
                    model: scenario.manualModel,
                    reasoningEffort: scenario.manualEffort,
                  });
                }),
              ]).finally(() => {
                settled = true;
              });

              await drainSchedulerUntil(scheduler, () => settled);
              await ops;

              const persisted = await overlayStore.getThreadOverlayState({
                backend: "codex",
                threadId: "target-codex",
              });
              const listed = (await registry.listThreads({ backend: "codex" }))
                .find((thread) => thread.id === "target-codex");
              const resolved = await registry.resolveThread({
                backend: "codex",
                threadId: "target-codex",
              });

              const oracle = {
                model: persisted?.model,
                reasoningEffort: persisted?.reasoningEffort,
              };
              expect({
                nav: { model: nav.model, reasoningEffort: nav.reasoningEffort },
                listed: { model: listed?.model, reasoningEffort: listed?.reasoningEffort },
                resolved: { model: resolved?.model, reasoningEffort: resolved?.reasoningEffort },
              }).toEqual({
                nav: oracle,
                listed: oracle,
                resolved: oracle,
              });
            } finally {
              unsubscribe();
              await registry.close();
            }
          },
        ),
        { numRuns: dstRunCount(8) },
      );
    } finally {
      clock.restore();
    }
  });

  // Finding 2 (MBT parity across read paths): reconcileSqliteNavigationThreads
  // and resolveThread must preserve overlaid model/effort/serviceTier/fastMode
  // for Claude, ACP, and Codex threads (not regress to raw provider thread.model).
  it("MBT parity: reconcileSqliteNavigationThreads and resolveThread preserve switched model settings across Claude, ACP, and Codex", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "mbt-parity-read-paths-"));
    const overlayStore = createOverlayStoreMock();
    const acpBackendId = "acp:kimi" as AcpBackendId;
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      models: CODEX_MODELS,
      threads: [
        {
          id: "caller-thread",
          title: "Coordinator",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          updatedAt: 1000,
        },
        {
          id: "codex-target",
          title: "Codex Target",
          titleSource: "explicit",
          source: "codex",
          model: "gpt-6.2-sol",
          reasoningEffort: "medium",
          fastMode: false,
          linkedDirectories: [],
          updatedAt: 1000,
        },
      ],
    });
    const runtimeCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      source: "session-load" as const,
      configOptions: [
        {
          id: "model",
          label: "Model",
          type: "select" as const,
          category: "model" as const,
          currentValue: "kimi-k2.5",
          values: [
            { value: "kimi-k2.5", label: "Kimi K2.5" },
            { value: "kimi-k3", label: "Kimi K3" },
          ],
        },
        {
          id: "thinking",
          label: "Thinking",
          type: "select" as const,
          category: "thought_level" as const,
          currentValue: "low",
          values: [
            { value: "low", label: "Low" },
            { value: "high", label: "High" },
          ],
        },
      ],
      models: {
        currentModelId: "kimi-k2.5",
        availableModels: [
          { id: "kimi-k2.5", label: "Kimi K2.5", supportsReasoning: true, reasoningEfforts: ["low", "high"] },
          { id: "kimi-k3", label: "Kimi K3", supportsReasoning: true, reasoningEfforts: ["low", "high"] },
        ],
      },
    };
    const { registry, acpClient, sessions } = createKimiAcpRegistry({
      acpBackendId,
      sessionId: "acp-target",
      codexClient,
      overlayStore,
      runtimeCapabilities,
      sessions: [{
        backendId: acpBackendId,
        sessionId: "acp-target",
        title: "ACP Target",
        cwd: tempDir,
        createdAt: 1000,
        updatedAt: 1000,
        executionMode: "default",
        status: "idle",
        acpRuntime: {
          configValues: { model: "kimi-k2.5", thinking: "low" },
          updatedAt: 1000,
        },
      }],
    });
    // Wire a real ClaudeBackend with mocked SDK query on a separate registry for Claude reconcile check.
    const claudeCallerCodexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      threads: [
        {
          id: "caller-thread",
          title: "Coordinator",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          updatedAt: 1000,
        },
      ],
    });
    const claudeRegistry = createDesktopBackendRegistry({
      codexClient: claudeCallerCodexClient,
      overlayStore,
      agentToolMcpServer: null,
      pdfToolMcpServer: null,
      messagingStore: null,
      threadTitleGenerationService: null,
      claudeBackendOptions: {
        store: new ClaudeSessionStore(path.join(tempDir, "claude")),
        inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
        getSessionInfo: async () => undefined,
        discoverModels: async () => CLAUDE_MODELS,
        resolveEnv: async () => ({}),
        query: ({ prompt }) => {
          async function* run(): AsyncGenerator<SDKMessage> {
            yield { type: "system", subtype: "init", session_id: "claude-sdk-parity" } as SDKMessage;
            for await (const _ of prompt as AsyncIterable<SDKUserMessage>) {
              yield { type: "result", subtype: "success", result: "OK", is_error: false } as SDKMessage;
            }
          }
          return Object.assign(run(), {
            close: vi.fn(),
            setModel: vi.fn(async () => {}),
            applyFlagSettings: vi.fn(async () => {}),
          }) as unknown as Query;
        },
      },
    });
    acpClient.setRuntimeOption.mockImplementation(async (params: {
      sessionId: string;
      configId?: string;
      value?: string;
    }) => {
      const session = sessions.find((candidate) => candidate.sessionId === params.sessionId);
      const nextRuntime = {
        configValues: {
          ...(session?.acpRuntime?.configValues ?? {}),
          ...(params.configId && params.value !== undefined ? { [params.configId]: params.value } : {}),
        },
        updatedAt: Date.now(),
      };
      if (session) session.acpRuntime = nextRuntime;
      return nextRuntime;
    });
    try {
      await registry.listBackends(
        { includeUnavailable: true, refreshModels: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      await claudeRegistry.listBackends(
        { includeUnavailable: true, refreshModels: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );

      // 1. Codex switch: resolveThread + reconcileSqliteNavigationThreads must preserve all 4 fields.
      const callAcpCodex = await createCaller(registry, codexClient);
      await callAcpCodex("send_message_to_thread", {
        backend: "codex",
        threadId: "codex-target",
        prompt: "Switch Codex",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        fastMode: true,
      });
      await emitCompletedTurn(registry, "codex", "codex-target");

      const resolvedCodex = await registry.resolveThread({ backend: "codex", threadId: "codex-target" });
      expect(resolvedCodex).toMatchObject({
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        serviceTier: "priority",
        fastMode: true,
      });
      const staleCodexSnapshot: AppServerThreadSummary = {
        id: "codex-target",
        source: "codex",
        title: "Codex Target",
        titleSource: "explicit",
        model: "gpt-6.2-sol",
        reasoningEffort: "medium",
        fastMode: false,
        linkedDirectories: [],
        updatedAt: 1000,
      };
      const reconciledCodex = (await registry.reconcileSqliteNavigationThreads([staleCodexSnapshot], "codex"))
        .find((row) => row.id === "codex-target");
      expect(reconciledCodex).toMatchObject({
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        serviceTier: "priority",
        fastMode: true,
      });

      // 2. ACP switch: reconcileSqliteNavigationThreads (via readAcpThreadsForCache) must keep overlaid model/effort.
      vi.spyOn(registry["acpBackend"], "listAllSessions").mockImplementation(() => sessions);
      await overlayStore.setThreadModelSettings({
        backend: acpBackendId,
        threadId: "acp-target",
        model: "kimi-k2.5",
        reasoningEffort: "low",
      });
      const acpSend = await callAcpCodex("send_message_to_thread", {
        backend: acpBackendId,
        threadId: "acp-target",
        prompt: "Switch ACP",
        model: "kimi-k3",
        reasoningEffort: "high",
      });
      expect(acpSend).toMatchObject({ success: true, payload: { disposition: "started" } });
      // Even if the native ACP session lacks reasoningEffort or lags behind overlay,
      // reconcileSqliteNavigationThreads must reflect the persisted overlay model & effort.
      sessions[0]!.acpRuntime = { configValues: { model: "kimi-k2.5" }, updatedAt: 1000 };
      const reconciledAcp = (await registry.reconcileSqliteNavigationThreads([], acpBackendId))
        .find((row) => row.id === "acp-target");
      expect(reconciledAcp).toMatchObject({
        model: "kimi-k3",
        reasoningEffort: "high",
      });
      await emitCompletedTurn(registry, acpBackendId, "acp-target");

      // 3. Claude switch: reconcileSqliteNavigationThreads must apply overlay (not stale startThread model).
      const { threadId: claudeThreadId } = await claudeRegistry.startThread({
        backend: "claude",
        cwd: tempDir,
        model: "fable[1m]",
        reasoningEffort: "high",
      });
      const claudeDone = new Promise<void>((resolve) => {
        const off = claudeRegistry.onEvent((event) => {
          if (event.backend === "claude" && event.notification.method === "turn/completed") {
            off();
            resolve();
          }
        });
      });
      const callClaude = await createCaller(claudeRegistry, claudeCallerCodexClient);
      await callClaude("send_message_to_thread", {
        backend: "claude",
        threadId: claudeThreadId,
        prompt: "Switch Claude to opus",
        model: "opus[1m]",
        reasoningEffort: "medium",
      });
      await claudeDone;
      const reconciledClaude = (await claudeRegistry.reconcileSqliteNavigationThreads([], "claude"))
        .find((row) => row.id === claudeThreadId);
      expect(reconciledClaude).toMatchObject({
        model: "opus[1m]",
        reasoningEffort: "medium",
      });
    } finally {
      await claudeRegistry.close();
      await registry.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // Finding 4 (MBT): setting serviceTier: "flex" via send_message_to_thread on
  // a Codex thread with fastMode: true must not silently clobber "flex" back to "priority".
  it("MBT: switching Codex serviceTier to flex clears inherited fastMode instead of clobbering back to priority", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      models: CODEX_MODELS,
      threads: [
        {
          id: "caller-thread",
          title: "Coordinator",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          updatedAt: 1000,
        },
        {
          id: "fast-thread",
          title: "Fast Thread",
          titleSource: "explicit",
          source: "codex",
          model: "gpt-6.3-astra",
          reasoningEffort: "high",
          serviceTier: "priority",
          fastMode: true,
          linkedDirectories: [],
          updatedAt: 1000,
        },
      ],
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        "codex:fast-thread": {
          backend: "codex",
          threadId: "fast-thread",
          model: "gpt-6.3-astra",
          reasoningEffort: "high",
          serviceTier: "priority",
          fastMode: true,
          executionMode: "default",
          extraLinkedDirectories: [],
        },
      },
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      threadTitleGenerationService: null,
    });
    try {
      await registry.listBackends(
        { includeUnavailable: true, refreshModels: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      const call = await createCaller(registry, codexClient);
      const result = await call("send_message_to_thread", {
        backend: "codex",
        threadId: "fast-thread",
        prompt: "Run on flex tier",
        serviceTier: "flex",
      });
      expect(result).toMatchObject({ success: true, payload: { disposition: "started" } });
      expect(codexClient.lastStartTurnParams).toMatchObject({
        threadId: "fast-thread",
        serviceTier: "flex",
        fastMode: false,
      });
      expect(await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "fast-thread" })).toMatchObject({
        serviceTier: "flex",
        fastMode: false,
      });
    } finally {
      await registry.close();
    }
  });

  // Finding 3 (Scaling audit): listing N Claude threads (n=10, 20, 40) must use
  // the lightweight batched getThreadListingOverlayStates (O(1) constant batch
  // calls per refresh, 0 full getThreadOverlayStates calls, 0 N+1 point reads).
  it("scaling audit: enriching N Claude threads uses O(1) lightweight listing overlay batch reads without N+1 or full-payload scans", async () => {
    const batchCallCounts: number[] = [];
    for (const count of [10, 20, 40]) {
      const codexClient = new MockBackendClient({ threads: [] });
      const overlayStore = createOverlayStoreMock();
      const listingSpy = vi.fn(async ({ threadIds }: { backend: "claude"; threadIds: string[] }) =>
        Object.fromEntries(threadIds.map((id) => [id, {
          backend: "claude" as const,
          threadId: id,
          model: "opus[1m]",
          reasoningEffort: "high",
          executionMode: "default" as const,
          extraLinkedDirectories: [],
        }])),
      );
      const fullBatchSpy = vi.spyOn(overlayStore, "getThreadOverlayStates");
      const pointReadSpy = vi.spyOn(overlayStore, "getThreadOverlayState");
      Object.assign(overlayStore, { getThreadListingOverlayStates: listingSpy });

      const registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore,
        claudeBackendOptions: {
          inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
        },
      });
      const fakeClaudeThreads: AppServerThreadSummary[] = Array.from({ length: count }, (_, index) => ({
        id: `claude-${index}`,
        source: "claude",
        title: `Thread ${index}`,
        titleSource: "explicit",
        model: "fable[1m]",
        linkedDirectories: [],
        updatedAt: 1000 + index,
      }));
      vi.spyOn(registry["claudeBackend"], "listThreads").mockResolvedValue(fakeClaudeThreads);
      try {
        const listed = await registry.listThreads({ backend: "claude", forceRefresh: true });
        expect(listed).toHaveLength(count);
        expect(listed.every((thread) => thread.model === "opus[1m]" && thread.reasoningEffort === "high")).toBe(true);
        // Strictly O(1) lightweight listing batch calls (enrichClaudeThreadList + withThreadEnvironmentOptions).
        batchCallCounts.push(listingSpy.mock.calls.length);
        expect(fullBatchSpy).toHaveBeenCalledTimes(0);
        expect(pointReadSpy).toHaveBeenCalledTimes(0);
      } finally {
        await registry.close();
      }
    }
    expect(batchCallCounts).toEqual([2, 2, 2]);
  });
});
