import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import fc from "fast-check";
import { rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyNavigationThreadEvent } from "../../renderer/src/lib/navigation-thread-event";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import {
  createDeferred,
  createKimiAcpRegistry,
  createOverlayStoreMock,
  createTestDesktopBackendRegistry as createDesktopBackendRegistry,
  emitCompletedTurn,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { createTempStateDb } from "./sqlite-test-utils";

const CLAUDE_MODELS = [
  {
    id: "fable[1m]",
    label: "Fable 5.2 1M",
    current: true,
    supportsReasoning: true,
    reasoningEfforts: ["low", "medium", "high", "max"],
    defaultReasoningEffort: "high",
  },
  {
    id: "opus[1m]",
    label: "Opus 4.7 1M",
    supportsReasoning: true,
    reasoningEfforts: ["low", "medium", "high", "max"],
    defaultReasoningEffort: "high",
  },
  {
    id: "sonnet[1m]",
    label: "Sonnet 5 1M",
    supportsReasoning: true,
    reasoningEfforts: ["low", "medium", "high"],
    defaultReasoningEffort: "medium",
  },
];

const CODEX_MODELS = [
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2-Sol",
    current: true,
    supportsReasoning: true,
    reasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "medium",
    supportsFast: true,
    serviceTiers: ["priority"],
  },
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3-Astra",
    supportsReasoning: true,
    reasoningEfforts: ["medium", "high"],
    defaultReasoningEffort: "medium",
    supportsFast: true,
    serviceTiers: ["priority"],
  },
];

function createEventCounter(
  registry: ReturnType<typeof createDesktopBackendRegistry>,
  predicate: (event: AgentEvent) => boolean,
) {
  let count = 0;
  const waiters: Array<{ target: number; resolve: () => void }> = [];
  const unsubscribe = registry.onEvent((event) => {
    if (!predicate(event)) return;
    count += 1;
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      if (count >= waiters[index]!.target) {
        const [waiter] = waiters.splice(index, 1);
        waiter!.resolve();
      }
    }
  });
  return {
    waitForCount: (target: number) =>
      count >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.push({ target, resolve });
          }),
    unsubscribe,
  };
}

function createGateQueue() {
  const gates: Array<ReturnType<typeof createDeferred<void>>> = [];
  const waiters: Array<{ target: number; resolve: () => void }> = [];
  return {
    gates,
    push: () => {
      const gate = createDeferred<void>();
      gates.push(gate);
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        if (gates.length >= waiters[index]!.target) {
          const [waiter] = waiters.splice(index, 1);
          waiter!.resolve();
        }
      }
      return gate;
    },
    waitForLength: (target: number) =>
      gates.length >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.push({ target, resolve });
          }),
    resolveAll: () => {
      for (const gate of gates) gate.resolve();
    },
  };
}

function createNavigationThreadFixture(params: {
  source: NavigationThreadSummary["source"];
  id: string;
  model?: string;
  reasoningEffort?: string;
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
    fastMode: params.fastMode,
  };
}

function projectThreadWithEvents(
  initial: NavigationThreadSummary,
  events: readonly AgentEvent[],
): NavigationThreadSummary {
  return events.reduce(
    (thread, event) => applyNavigationThreadEvent(thread, event),
    initial,
  );
}

async function createAgentToolCaller(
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

describe("send_message_to_thread model override persistence and UI sync", () => {
  it("switches Claude execution model, persisted overlay, get_thread_status, and composer projection after stop_thread", async () => {
    const { tempDir, dbPath } = createTempStateDb("claude-model-switch-");
    const db = StateDb.open(dbPath);
    const overlayStore = new SqliteOverlayStore(db);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      threads: [{
        id: "caller-thread",
        title: "Coordinator",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
        updatedAt: 1000,
      }],
    });
    const launches: Array<{ model?: string; effort?: string; resume?: string }> = [];
    const setModelCalls: Array<string | undefined> = [];
    const flagCalls: Array<Record<string, unknown>> = [];
    const turnGates = createGateQueue();
    const registry = createDesktopBackendRegistry({
      codexClient,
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
        query: ({ options, prompt }) => {
          launches.push({
            model: options?.model,
            effort: options?.effort,
            resume: options?.resume,
          });
          async function* run(): AsyncGenerator<SDKMessage> {
            yield { type: "system", subtype: "init", session_id: "claude-sdk-1" } as SDKMessage;
            for await (const _ of prompt as AsyncIterable<SDKUserMessage>) {
              const gate = turnGates.push();
              await Promise.race([
                gate.promise,
                new Promise<void>((resolve) => {
                  options?.abortController?.signal.addEventListener("abort", () => resolve(), { once: true });
                }),
              ]);
              if (options?.abortController?.signal.aborted) return;
              yield { type: "result", subtype: "success", result: "OK", is_error: false } as SDKMessage;
            }
          }
          return Object.assign(run(), {
            close: vi.fn(),
            setModel: vi.fn(async (model?: string) => { setModelCalls.push(model); }),
            applyFlagSettings: vi.fn(async (flags: Record<string, unknown>) => { flagCalls.push(flags); }),
          }) as unknown as Query;
        },
      },
    });
    const events: AgentEvent[] = [];
    const unsubscribe = registry.onEvent((event) => { events.push(event); });
    const completedTurns = createEventCounter(
      registry,
      (event) => event.backend === "claude" && event.notification.method === "turn/completed",
    );
    try {
      await registry.listBackends(
        { includeUnavailable: true, refreshModels: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      const call = await createAgentToolCaller(registry, codexClient);
      const { threadId } = await registry.startThread({
        backend: "claude",
        cwd: tempDir,
        model: "fable[1m]",
        reasoningEffort: "high",
      });
      const initialNav = createNavigationThreadFixture({
        source: "claude",
        id: threadId,
        model: "fable[1m]",
        reasoningEffort: "high",
      });

      // Turn 1 starts on fable[1m] and stays active until stopped.
      const turn1 = await registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Start work on fable" }],
      });
      expect(launches[0]).toMatchObject({ model: "fable[1m]", effort: "high" });
      await turnGates.waitForLength(1);

      // Warm threadListCache before the switch (mirrors real desktop polling).
      const beforeStatus = await call("get_thread_status", { backend: "claude", threadId });
      expect(beforeStatus).toMatchObject({
        success: true,
        payload: { thread: { threadId, model: "fable[1m]", reasoningEffort: "high" } },
      });

      // Stop turn 1 via stop_thread.
      expect(await call("stop_thread", {
        backend: "claude",
        threadId,
        requestId: "stop-1",
        expectedTurnId: turn1.turnId,
      })).toMatchObject({ success: true });

      // Resume via send_message_to_thread switching to opus[1m] / high.
      const switched = await call("send_message_to_thread", {
        backend: "claude",
        threadId,
        prompt: "Continue on opus",
        model: "opus[1m]",
        reasoningEffort: "high",
      });
      expect(switched).toMatchObject({
        success: true,
        payload: {
          disposition: "started",
          settings: { model: "opus[1m]", reasoningEffort: "high" },
        },
      });
      // Claude relaunched on opus[1m] with effort high.
      expect(launches[1]).toMatchObject({ model: "opus[1m]", effort: "high", resume: "claude-sdk-1" });

      // IMMEDIATELY after send_message_to_thread (while turn 2 is still running):
      // 1. Overlay persisted opus[1m].
      expect(await overlayStore.getThreadOverlayState({ backend: "claude", threadId })).toMatchObject({
        model: "opus[1m]",
        reasoningEffort: "high",
      });
      // 2. get_thread_status reports opus[1m] (not stale fable[1m]).
      expect(await call("get_thread_status", { backend: "claude", threadId })).toMatchObject({
        success: true,
        payload: { thread: { threadId, model: "opus[1m]", reasoningEffort: "high" } },
      });
      // 3. thread/modelSettings/updated was broadcast and updates the composer's NavigationThreadSummary.
      expect(events).toContainEqual({
        backend: "claude",
        notification: {
          method: "thread/modelSettings/updated",
          params: expect.objectContaining({
            threadId,
            model: "opus[1m]",
            reasoningEffort: "high",
          }),
        },
      });
      expect(projectThreadWithEvents(initialNav, events)).toMatchObject({
        model: "opus[1m]",
        reasoningEffort: "high",
      });

      // Finish turn 2 so the live session stays open and idle, then switch live to sonnet[1m] / medium.
      await turnGates.waitForLength(2);
      turnGates.gates[1]!.resolve();
      await completedTurns.waitForCount(1);

      // Turn 3 without explicit model must stay on opus[1m], not revert to fable[1m].
      const inherited = await call("send_message_to_thread", {
        backend: "claude",
        threadId,
        prompt: "Stay on opus",
      });
      expect(inherited).toMatchObject({ success: true, payload: { disposition: "started" } });
      await turnGates.waitForLength(3);
      expect(launches[2]).toMatchObject({ model: "opus[1m]", effort: "high", resume: "claude-sdk-1" });
      turnGates.gates[2]!.resolve();
      await completedTurns.waitForCount(2);

      // Turn 4 switches to sonnet[1m] / medium.
      const liveSwitched = await call("send_message_to_thread", {
        backend: "claude",
        threadId,
        prompt: "Switch to sonnet",
        model: "sonnet[1m]",
        reasoningEffort: "medium",
      });
      expect(liveSwitched).toMatchObject({ success: true, payload: { disposition: "started" } });
      expect(
        setModelCalls.includes("sonnet[1m]")
        || launches[3]?.model === "sonnet[1m]",
      ).toBe(true);
      expect(
        flagCalls.some((flags) => flags.effortLevel === "medium")
        || launches[3]?.effort === "medium",
      ).toBe(true);
      expect(await call("get_thread_status", { backend: "claude", threadId })).toMatchObject({
        success: true,
        payload: { thread: { threadId, model: "sonnet[1m]", reasoningEffort: "medium" } },
      });
      expect(projectThreadWithEvents(initialNav, events)).toMatchObject({
        model: "sonnet[1m]",
        reasoningEffort: "medium",
      });
      await turnGates.waitForLength(4);
      turnGates.gates[3]!.resolve();
      await completedTurns.waitForCount(3);
    } finally {
      turnGates.resolveAll();
      completedTurns.unsubscribe();
      unsubscribe();
      await registry.close();
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("syncs persisted thread.model, get_thread_status, and composer projection on Codex send_message_to_thread override", async () => {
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
          fastMode: false,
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
    const events: AgentEvent[] = [];
    const unsubscribe = registry.onEvent((event) => { events.push(event); });
    try {
      await registry.listBackends(
        { includeUnavailable: true, refreshModels: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      const call = await createAgentToolCaller(registry, codexClient);
      const initialNav = createNavigationThreadFixture({
        source: "codex",
        id: "target-codex",
        model: "gpt-6.2-sol",
        reasoningEffort: "medium",
        fastMode: false,
      });

      // Warm threadListCache before the switch.
      expect(await call("get_thread_status", { backend: "codex", threadId: "target-codex" })).toMatchObject({
        success: true,
        payload: { thread: { model: "gpt-6.2-sol", reasoningEffort: "medium" } },
      });

      const switched = await call("send_message_to_thread", {
        backend: "codex",
        threadId: "target-codex",
        prompt: "Switch to Astra",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        fastMode: true,
      });
      expect(switched).toMatchObject({
        success: true,
        payload: {
          disposition: "started",
          settings: { model: "gpt-6.3-astra", reasoningEffort: "high", fastMode: true },
        },
      });
      expect(codexClient.lastStartTurnParams).toMatchObject({
        threadId: "target-codex",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        fastMode: true,
      });
      expect(await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "target-codex" })).toMatchObject({
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        fastMode: true,
      });
      expect(await call("get_thread_status", { backend: "codex", threadId: "target-codex" })).toMatchObject({
        success: true,
        payload: { thread: { model: "gpt-6.3-astra", reasoningEffort: "high", fastMode: true } },
      });
      expect(events).toContainEqual({
        backend: "codex",
        notification: {
          method: "thread/modelSettings/updated",
          params: expect.objectContaining({
            threadId: "target-codex",
            model: "gpt-6.3-astra",
            reasoningEffort: "high",
            fastMode: true,
          }),
        },
      });
      expect(projectThreadWithEvents(initialNav, events)).toMatchObject({
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        fastMode: true,
      });
    } finally {
      unsubscribe();
      await registry.close();
    }
  });

  it("syncs ACP runtime, persisted overlay, get_thread_status, and composer projection on send_message_to_thread override and rejects failed switches", async () => {
    const acpBackendId = "acp:kimi" as AcpBackendId;
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      threads: [{
        id: "caller-thread",
        title: "Coordinator",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
        updatedAt: 1000,
      }],
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        "acp:kimi:kimi-session-1": {
          backend: acpBackendId,
          threadId: "kimi-session-1",
          model: "kimi-k2.5",
          reasoningEffort: "low",
          executionMode: "default",
          extraLinkedDirectories: [],
        },
      },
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
          {
            id: "kimi-k2.5",
            label: "Kimi K2.5",
            supportsReasoning: true,
            reasoningEfforts: ["low", "high"],
          },
          {
            id: "kimi-k3",
            label: "Kimi K3",
            supportsReasoning: true,
            reasoningEfforts: ["low", "high"],
          },
        ],
      },
    };
    const { acpClient, registry, sessions } = createKimiAcpRegistry({
      acpBackendId,
      codexClient,
      overlayStore,
      runtimeCapabilities,
      sessions: [{
        backendId: acpBackendId,
        sessionId: "kimi-session-1",
        title: "Target Kimi",
        cwd: "/repo/project",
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
    const runtimeOptionCalls: Array<{ value: string; reasoningEffort?: string }> = [];
    let rejectModelSwitch = false;
    acpClient.setRuntimeOption.mockImplementation(async (params: {
      sessionId: string;
      value?: string;
      reasoningEffort?: string;
    }) => {
      if (rejectModelSwitch) {
        throw new Error("This ACP agent cannot switch models mid-thread.");
      }
      const value = params.value ?? "kimi-k2.5";
      runtimeOptionCalls.push({ value, reasoningEffort: params.reasoningEffort });
      const nextRuntime = {
        configValues: {
          model: value,
          ...(params.reasoningEffort ? { thinking: params.reasoningEffort } : {}),
        },
        updatedAt: Date.now(),
      };
      const session = sessions.find((candidate) => candidate.sessionId === params.sessionId);
      if (session) session.acpRuntime = nextRuntime;
      return nextRuntime;
    });
    const events: AgentEvent[] = [];
    const unsubscribe = registry.onEvent((event) => { events.push(event); });
    try {
      const call = await createAgentToolCaller(registry, codexClient);
      const initialNav = createNavigationThreadFixture({
        source: acpBackendId,
        id: "kimi-session-1",
        model: "kimi-k2.5",
        reasoningEffort: "low",
      });

      // Warm threadListCache before switch.
      expect(await call("get_thread_status", { backend: acpBackendId, threadId: "kimi-session-1" })).toMatchObject({
        success: true,
        payload: { thread: { model: "kimi-k2.5", reasoningEffort: "low" } },
      });

      // If the ACP backend refuses mid-thread model switching, return an explicit error and keep prior state.
      rejectModelSwitch = true;
      const refused = await call("send_message_to_thread", {
        backend: acpBackendId,
        threadId: "kimi-session-1",
        prompt: "Try switching",
        model: "kimi-k3",
        reasoningEffort: "high",
      });
      expect(refused).toMatchObject({
        success: false,
        payload: {
          code: "turn_start_failed",
          message: expect.stringContaining("cannot switch models mid-thread"),
        },
      });
      expect(await overlayStore.getThreadOverlayState({ backend: acpBackendId, threadId: "kimi-session-1" }))
        .toMatchObject({ model: "kimi-k2.5", reasoningEffort: "low" });
      expect(events.filter((event) => event.notification.method === "thread/modelSettings/updated")).toEqual([]);

      // When supported, switching updates runtime, overlay, get_thread_status, and composer projection.
      rejectModelSwitch = false;
      const switched = await call("send_message_to_thread", {
        backend: acpBackendId,
        threadId: "kimi-session-1",
        prompt: "Switch to K3",
        model: "kimi-k3",
        reasoningEffort: "high",
      });
      expect(switched).toMatchObject({
        success: true,
        payload: {
          disposition: "started",
          settings: { model: "kimi-k3", reasoningEffort: "high" },
        },
      });
      expect(runtimeOptionCalls).toEqual([{ value: "kimi-k3", reasoningEffort: "high" }]);
      expect(await overlayStore.getThreadOverlayState({ backend: acpBackendId, threadId: "kimi-session-1" }))
        .toMatchObject({ model: "kimi-k3", reasoningEffort: "high" });
      expect(await call("get_thread_status", { backend: acpBackendId, threadId: "kimi-session-1" })).toMatchObject({
        success: true,
        payload: { thread: { model: "kimi-k3", reasoningEffort: "high" } },
      });
      expect(events).toContainEqual({
        backend: acpBackendId,
        notification: {
          method: "thread/modelSettings/updated",
          params: expect.objectContaining({
            threadId: "kimi-session-1",
            model: "kimi-k3",
            reasoningEffort: "high",
          }),
        },
      });
      expect(projectThreadWithEvents(initialNav, events)).toMatchObject({
        model: "kimi-k3",
        reasoningEffort: "high",
      });

      // Subsequent un-overridden turn keeps kimi-k3 and does not revert to kimi-k2.5.
      await emitCompletedTurn(registry, acpBackendId, "kimi-session-1");
      await call("send_message_to_thread", {
        backend: acpBackendId,
        threadId: "kimi-session-1",
        prompt: "Continue on K3",
      });
      expect(runtimeOptionCalls).toEqual([{ value: "kimi-k3", reasoningEffort: "high" }]);
    } finally {
      unsubscribe();
      await registry.close();
    }
  });

  it("holds queued model switch until dispatch and never clobbers a concurrent manual model edit", async () => {
    const { tempDir, dbPath } = createTempStateDb("claude-model-race-");
    const db = StateDb.open(dbPath);
    const overlayStore = new SqliteOverlayStore(db);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      threads: [{
        id: "caller-thread",
        title: "Coordinator",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
        updatedAt: 1000,
      }],
    });
    const turnGates = createGateQueue();
    let beforeStartCompleteHook: (() => Promise<void>) | undefined;
    let manualEditRan = false;
    const registry = createDesktopBackendRegistry({
      codexClient,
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
            const hook = beforeStartCompleteHook;
            beforeStartCompleteHook = undefined;
            if (hook) await hook();
            yield { type: "system", subtype: "init", session_id: "claude-sdk-race" } as SDKMessage;
            for await (const _ of prompt as AsyncIterable<SDKUserMessage>) {
              const gate = turnGates.push();
              await gate.promise;
              yield { type: "result", subtype: "success", result: "OK", is_error: false } as SDKMessage;
            }
          }
          return Object.assign(run(), {
            close: vi.fn(),
            setModel: vi.fn(async () => {
              const hook = beforeStartCompleteHook;
              beforeStartCompleteHook = undefined;
              if (hook) await hook();
            }),
            applyFlagSettings: vi.fn(async () => {}),
          }) as unknown as Query;
        },
      },
    });
    const modelEvents: AgentEvent[] = [];
    const unsubscribe = registry.onEvent((event) => {
      if (event.notification.method === "thread/modelSettings/updated") {
        modelEvents.push(event);
      }
    });
    const modelEventCounter = createEventCounter(
      registry,
      (event) => event.notification.method === "thread/modelSettings/updated",
    );
    const completedRaceTurns = createEventCounter(
      registry,
      (event) => event.backend === "claude" && event.notification.method === "turn/completed",
    );
    try {
      await registry.listBackends(
        { includeUnavailable: true, refreshModels: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      const call = await createAgentToolCaller(registry, codexClient);
      const { threadId } = await registry.startThread({
        backend: "claude",
        cwd: tempDir,
        model: "fable[1m]",
        reasoningEffort: "high",
      });

      // Turn 1 active on fable[1m].
      await registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Busy turn" }],
      });
      await turnGates.waitForLength(1);

      // Queued send_message_to_thread with opus[1m] must NOT change thread.model while queued.
      const queued = await call("send_message_to_thread", {
        backend: "claude",
        threadId,
        prompt: "Queued opus turn",
        model: "opus[1m]",
        reasoningEffort: "high",
      });
      expect(queued).toMatchObject({ success: true, payload: { disposition: "queued" } });
      expect(await call("get_thread_status", { backend: "claude", threadId })).toMatchObject({
        success: true,
        payload: { thread: { model: "fable[1m]" } },
      });
      expect(modelEvents).toEqual([]);

      // Complete turn 1 -> queued opus[1m] turn starts and switches model.
      turnGates.gates[0]!.resolve();
      await turnGates.waitForLength(2);
      await modelEventCounter.waitForCount(1);
      expect(await call("get_thread_status", { backend: "claude", threadId })).toMatchObject({
        success: true,
        payload: { thread: { model: "opus[1m]", reasoningEffort: "high" } },
      });
      turnGates.gates[1]!.resolve();
      await completedRaceTurns.waitForCount(2);

      // Concurrent manual edit during turn start must win over the in-flight turn's persistence.
      beforeStartCompleteHook = async () => {
        manualEditRan = true;
        await registry.setThreadModelSettings({
          backend: "claude",
          threadId,
          model: "sonnet[1m]",
          reasoningEffort: "medium",
        });
      };
      await call("send_message_to_thread", {
        backend: "claude",
        threadId,
        prompt: "Racing switch back to fable",
        model: "fable[1m]",
        reasoningEffort: "high",
      });
      await turnGates.waitForLength(3);
      expect(manualEditRan).toBe(true);
      expect(await overlayStore.getThreadOverlayState({ backend: "claude", threadId })).toMatchObject({
        model: "sonnet[1m]",
        reasoningEffort: "medium",
      });
      // The last emitted thread/modelSettings/updated must remain the manual edit (sonnet[1m]), never overwritten by fable[1m].
      expect(modelEvents.at(-1)?.notification.params).toMatchObject({
        threadId,
        model: "sonnet[1m]",
        reasoningEffort: "medium",
      });
      turnGates.gates[2]!.resolve();
      await completedRaceTurns.waitForCount(3);
    } finally {
      turnGates.resolveAll();
      completedRaceTurns.unsubscribe();
      modelEventCounter.unsubscribe();
      unsubscribe();
      await registry.close();
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("property: persisted overlay, get_thread_status, renderer projection, and subsequent turns agree after arbitrary model switches", async () => {
    const modelIds = ["gpt-6.2-sol", "gpt-6.3-astra"] as const;
    const efforts = ["medium", "high"] as const;
    type Step =
      | { kind: "send_override"; model: typeof modelIds[number]; reasoningEffort: typeof efforts[number] }
      | { kind: "send_inherit" }
      | { kind: "manual_set"; model: typeof modelIds[number]; reasoningEffort: typeof efforts[number] };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant("send_override" as const),
        model: fc.constantFrom(...modelIds),
        reasoningEffort: fc.constantFrom(...efforts),
      }),
      fc.constant({ kind: "send_inherit" as const }),
      fc.record({
        kind: fc.constant("manual_set" as const),
        model: fc.constantFrom(...modelIds),
        reasoningEffort: fc.constantFrom(...efforts),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 6 }), async (steps) => {
        const codexClient = new MockBackendClient({
          initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
          models: CODEX_MODELS,
          startTurnResults: Array.from({ length: 12 }, (_, index) => ({
            threadId: "target-codex",
            turnId: `turn-${index + 1}`,
          })),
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
        const registry = createDesktopBackendRegistry({
          codexClient,
          overlayStore,
          threadTitleGenerationService: null,
        });
        let nav = createNavigationThreadFixture({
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
          const call = await createAgentToolCaller(registry, codexClient);
          let expectedModel: string = "gpt-6.2-sol";
          let expectedEffort: string = "medium";

          for (const step of steps) {
            if (step.kind === "manual_set") {
              await registry.setThreadModelSettings({
                backend: "codex",
                threadId: "target-codex",
                model: step.model,
                reasoningEffort: step.reasoningEffort,
              });
              expectedModel = step.model;
              expectedEffort = step.reasoningEffort;
            } else if (step.kind === "send_override") {
              const res = await call("send_message_to_thread", {
                backend: "codex",
                threadId: "target-codex",
                prompt: "Override turn",
                model: step.model,
                reasoningEffort: step.reasoningEffort,
              });
              expect(res).toMatchObject({ success: true, payload: { disposition: "started" } });
              expectedModel = step.model;
              expectedEffort = step.reasoningEffort;
              expect(codexClient.lastStartTurnParams).toMatchObject({
                model: expectedModel,
                reasoningEffort: expectedEffort,
              });
              await emitCompletedTurn(registry, "codex", "target-codex", String(res.payload.turnId));
            } else {
              const res = await call("send_message_to_thread", {
                backend: "codex",
                threadId: "target-codex",
                prompt: "Inherit turn",
              });
              expect(res).toMatchObject({ success: true, payload: { disposition: "started" } });
              expect(codexClient.lastStartTurnParams).toMatchObject({
                model: expectedModel,
                reasoningEffort: expectedEffort,
              });
              await emitCompletedTurn(registry, "codex", "target-codex", String(res.payload.turnId));
            }
            const status = await call("get_thread_status", { backend: "codex", threadId: "target-codex" });
            expect(status).toMatchObject({
              success: true,
              payload: { thread: { model: expectedModel, reasoningEffort: expectedEffort } },
            });
            expect(nav).toMatchObject({ model: expectedModel, reasoningEffort: expectedEffort });
          }
        } finally {
          unsubscribe();
          await registry.close();
        }
      }),
      { numRuns: 5 },
    );
  });

  it("budgets SQLite writes for a Claude model switch and writes zero overlay rows on an unchanged repeat", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { tempDir, dbPath } = createTempStateDb("claude-model-budget-");
    const db = StateDb.open(dbPath);
    const overlayStore = new SqliteOverlayStore(db);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
      threads: [{
        id: "caller-thread",
        title: "Coordinator",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
        updatedAt: 1000,
      }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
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
            yield { type: "system", subtype: "init", session_id: "claude-sdk-budget" } as SDKMessage;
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
    const completedBudgetTurns = createEventCounter(
      registry,
      (event) => event.backend === "claude" && event.notification.method === "turn/completed",
    );
    try {
      await registry.listBackends(
        { includeUnavailable: true, refreshModels: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );
      const call = await createAgentToolCaller(registry, codexClient);
      const { threadId } = await registry.startThread({
        backend: "claude",
        cwd: tempDir,
        model: "fable[1m]",
        reasoningEffort: "high",
      });
      await call("send_message_to_thread", {
        backend: "claude",
        threadId,
        prompt: "Warm send_message_to_thread",
        model: "fable[1m]",
        reasoningEffort: "high",
      });
      await completedBudgetTurns.waitForCount(1);

      const switched = await measureSqliteWrites(async () => {
        await call("send_message_to_thread", {
          backend: "claude",
          threadId,
          prompt: "Switch to opus",
          model: "opus[1m]",
          reasoningEffort: "high",
        });
        await completedBudgetTurns.waitForCount(2);
      });
      const unchanged = await measureSqliteWrites(async () => {
        await call("send_message_to_thread", {
          backend: "claude",
          threadId,
          prompt: "Repeat opus",
          model: "opus[1m]",
          reasoningEffort: "high",
        });
        await completedBudgetTurns.waitForCount(3);
      });
      expect(switched.writes.commits - unchanged.writes.commits).toBe(1);
      expectSqliteWriteBudget({
        scenario: "send-message-claude-model-switch",
        writes: switched.writes,
        note: "One Claude send_message_to_thread turn with model change: one overlay commit for the new model plus turn origin/correspondence.",
      });
    } finally {
      completedBudgetTurns.unsubscribe();
      await registry.close();
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });
});
