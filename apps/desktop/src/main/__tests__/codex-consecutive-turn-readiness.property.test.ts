import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AppServerNotification,
  AppServerThreadEntry,
  AppServerThreadReplay,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { waitForWorkspaceTurn } from "./helpers/model-request-workspace-turn";

// Raise MBT_RUNS locally to search; CI stays within the property budget.
const RUNS = Number(process.env.MBT_RUNS ?? 8);

type CodexNotificationOrder = "idle-before-completed" | "completed-before-idle" | "completed-without-idle";

interface TurnInterleavingScenario {
  order: CodexNotificationOrder;
  includeActiveStatus: boolean;
  includeAgentMessage: boolean;
  includeTokenUsage: boolean;
  rpcResolvesAfterStep: number;
  startTurn2BeforeOtherEmitsSettle: boolean;
  delayActiveStatusBeforeObserve: boolean;
  delayIdleStatusUntilTurn2Started: boolean;
  readThreadActiveAfterCompleted: boolean;
}

const scenarioArbitrary: fc.Arbitrary<TurnInterleavingScenario> = fc.record({
  order: fc.constantFrom<CodexNotificationOrder>(
    "idle-before-completed",
    "completed-before-idle",
    "completed-without-idle",
  ),
  includeActiveStatus: fc.boolean(),
  includeAgentMessage: fc.boolean(),
  includeTokenUsage: fc.boolean(),
  rpcResolvesAfterStep: fc.integer({ min: 0, max: 6 }),
  startTurn2BeforeOtherEmitsSettle: fc.boolean(),
  delayActiveStatusBeforeObserve: fc.boolean(),
  delayIdleStatusUntilTurn2Started: fc.boolean(),
  readThreadActiveAfterCompleted: fc.boolean(),
});

async function runConsecutiveCodexTurnScenario(
  scenario: TurnInterleavingScenario,
  scheduler?: fc.Scheduler,
): Promise<void> {
  const threadId = "thread-1";
  const overlayStore = createOverlayStoreMock({ executionMode: "default" });
  const getOverlay = overlayStore.getThreadOverlayState.bind(overlayStore);
  if (scheduler) {
    overlayStore.getThreadOverlayState = (params) => scheduler.schedule(getOverlay(params), "overlay:get");
  }
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["turn/start", "thread/read"] },
    replay: {
      entries: [],
      messages: [],
      pagination: { supportsPagination: false, hasPreviousPage: false },
      threadStatus: scenario.readThreadActiveAfterCompleted ? "active" : "idle",
    },
  });
  let turnCounter = 0;
  let releaseRpc!: () => void;
  const rpcGate = new Promise<void>((resolve) => { releaseRpc = resolve; });
  vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
    turnCounter += 1;
    const turnId = `turn-${turnCounter}`;
    if (turnCounter === 1) {
      await rpcGate;
    }
    return { threadId: params.threadId, turnId };
  });

  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore,
    threadTitleGenerationService: null,
  });

  const internal = registry as unknown as {
    withThreadMessageContext: (event: unknown) => Promise<unknown>;
  };
  const originalWithMessageContext = internal.withThreadMessageContext.bind(registry);
  let releaseDelayedActiveStatus: (() => void) | undefined;
  const activeStatusGate = new Promise<void>((resolve) => {
    releaseDelayedActiveStatus = resolve;
  });
  let releaseDelayedIdleStatus: (() => void) | undefined;
  const idleStatusGate = new Promise<void>((resolve) => {
    releaseDelayedIdleStatus = resolve;
  });
  let delayedActiveStatusOnce = false;
  let delayedIdleStatusOnce = false;
  if (scenario.delayActiveStatusBeforeObserve || scenario.delayIdleStatusUntilTurn2Started || scheduler) {
    internal.withThreadMessageContext = async (event: unknown) => {
      const typed = event as { notification?: AppServerNotification };
      if (typed.notification?.method === "thread/status/changed") {
        const statusType = (typed.notification.params.status as { type?: string })?.type;
        if (scenario.delayActiveStatusBeforeObserve && !delayedActiveStatusOnce && statusType === "active") {
          delayedActiveStatusOnce = true;
          await activeStatusGate;
        }
        // Only delay an idle notification when transcriptImageWork is not
        // chaining it ahead of turn 2's synthetic turn/started announcement.
        const canDelayIdleWithoutDeadlock = !scenario.includeAgentMessage;
        if (
          scenario.delayIdleStatusUntilTurn2Started
          && canDelayIdleWithoutDeadlock
          && !delayedIdleStatusOnce
          && statusType === "idle"
        ) {
          delayedIdleStatusOnce = true;
          await idleStatusGate;
        }
      }
      const work = originalWithMessageContext(event);
      return scheduler ? await scheduler.schedule(work, `msgCtx:${typed.notification?.method ?? "unknown"}`) : await work;
    };
  }

  const completedTurns: string[] = [];
  const startedTurnsAfterTurn1Completed: string[] = [];
  const statusEventsAfterTurn1Completed: string[] = [];
  const statusEventsAfterTurn2Announced: string[] = [];
  let turn2Requested = false;
  let turn2Announced = false;
  let onCompletedDelivered!: () => void;
  const completedDelivered = new Promise<void>((resolve) => { onCompletedDelivered = resolve; });
  registry.onEvent(({ backend, notification }) => {
    if (backend !== "codex") return;
    if (notification.method === "turn/started" && notification.params.threadId === threadId) {
      const turnId = notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "";
      if (completedTurns.length >= 1) startedTurnsAfterTurn1Completed.push(turnId);
      if (turn2Requested) {
        turn2Announced = true;
        return;
      }
      return;
    }
    if (notification.method === "turn/completed" && notification.params.threadId === threadId) {
      const turnId = notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "";
      completedTurns.push(turnId);
      if (completedTurns.length === 1) onCompletedDelivered();
      return;
    }
    if (notification.method === "thread/status/changed" && notification.params.threadId === threadId) {
      const statusType = (notification.params.status as { type?: string } | undefined)?.type ?? "unknown";
      if (turn2Announced) statusEventsAfterTurn2Announced.push(statusType);
      else if (completedTurns.length >= 1) statusEventsAfterTurn1Completed.push(statusType);
    }
  });

  const drainUntil = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) {
      if (scheduler && scheduler.count() > 0) {
        await scheduler.waitOne();
        await new Promise<void>((resolve) => setImmediate(resolve));
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (!done()) throw new Error("Timed out draining scheduled tasks");
  };

  try {
    const turn1Start = registry.startTurn({
      backend: "codex",
      threadId,
      input: [{ type: "text", text: "first turn" }],
    });

    await drainUntil(() => turnCounter >= 1);
    expect(turnCounter).toBe(1);

    const notifications: AppServerNotification[] = [];
    if (scenario.includeActiveStatus) {
      notifications.push({
        method: "thread/status/changed",
        params: { threadId, status: { type: "active", activeFlags: [] } },
      });
    }
    notifications.push({
      method: "turn/started",
      params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
    });
    if (scenario.includeAgentMessage) {
      notifications.push({
        method: "item/completed",
        params: {
          threadId,
          turnId: "turn-1",
          item: { id: "msg-1", type: "agentMessage", text: "OK" },
        },
      });
    }
    if (scenario.includeTokenUsage) {
      notifications.push({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId: "turn-1",
          tokenUsage: {
            total: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
            last: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
          },
        },
      });
    }
    const idleNotification: AppServerNotification = {
      method: "thread/status/changed",
      params: { threadId, status: { type: "idle" } },
    };
    const completedNotification: AppServerNotification = {
      method: "turn/completed",
      params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
    };
    if (scenario.order === "idle-before-completed") {
      notifications.push(idleNotification, completedNotification);
    } else if (scenario.order === "completed-before-idle") {
      notifications.push(completedNotification, idleNotification);
    } else {
      notifications.push(completedNotification);
    }

    const emitPromises: Promise<void>[] = [];
    let rpcReleased = false;
    for (let index = 0; index < notifications.length; index++) {
      if (!rpcReleased && index === scenario.rpcResolvesAfterStep) {
        rpcReleased = true;
        releaseRpc();
      }
      // Dispatch concurrently, matching CodexAppServerClient + JsonRpcConnection.
      emitPromises.push(codexClient.emit(notifications[index]!));
    }
    if (!rpcReleased) {
      rpcReleased = true;
      releaseRpc();
    }

    let turn1Resolved = false;
    void turn1Start.then(() => { turn1Resolved = true; });
    await drainUntil(() => turn1Resolved && completedTurns.length >= 1);
    await turn1Start;
    await completedDelivered;

    // Release any active-status notification that was still in flight when turn/completed delivered.
    releaseDelayedActiveStatus?.();
    if (!scenario.delayIdleStatusUntilTurn2Started) {
      releaseDelayedIdleStatus?.();
    }
    let emitsSettled = false;
    const allEmits = Promise.all(emitPromises).finally(() => { emitsSettled = true; });
    if (!scenario.startTurn2BeforeOtherEmitsSettle && !delayedIdleStatusOnce) {
      await drainUntil(() => emitsSettled);
      await allEmits;
    }

    if (scenario.readThreadActiveAfterCompleted) {
      let readSettled = false;
      const readPromise = registry.readThread({ backend: "codex", threadId }).finally(() => { readSettled = true; });
      await drainUntil(() => readSettled);
      await readPromise;
    }

    // Promise 1: after turn 1 start resolved and turn/completed was delivered,
    // starting turn 2 on the same thread must not throw ThreadAlreadyActiveError,
    // and no stale active status from turn 1 may fan out to listeners after turn/completed.
    expect(statusEventsAfterTurn1Completed).not.toContain("active");
    let turn2Settled = false;
    turn2Requested = true;
    const turn2Start = registry.startTurn({
      backend: "codex",
      threadId,
      input: [{ type: "text", text: "second turn" }],
    });
    void turn2Start.then(() => { turn2Settled = true; }, () => { turn2Settled = true; });
    await drainUntil(() => turn2Settled);
    await expect(turn2Start).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });

    // Promise 2: a stale idle status from turn 1 finishing after turn 2 starts
    // must not clear turn 2's active ownership or fan out to listeners.
    releaseDelayedIdleStatus?.();
    await drainUntil(() => emitsSettled);
    await allEmits;
    expect(turn2Announced).toBe(true);
    expect(startedTurnsAfterTurn1Completed).not.toContain("turn-1");
    expect(statusEventsAfterTurn2Announced).not.toContain("idle");
    expect(statusEventsAfterTurn2Announced).not.toContain("active");
    expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
    expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toMatchObject({
      turnId: "turn-2",
    });

    // Finish turn 2 cleanly and confirm the thread returns to idle.
    let turn2CompletedSettled = false;
    const turn2Completed = codexClient.emit({
      method: "turn/completed",
      params: { threadId, turnId: "turn-2", turn: { id: "turn-2", status: "completed", output: [] } },
    }).finally(() => { turn2CompletedSettled = true; });
    await drainUntil(() => turn2CompletedSettled);
    await turn2Completed;
    expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(false);
  } finally {
    releaseRpc();
    releaseDelayedActiveStatus?.();
    releaseDelayedIdleStatus?.();
    await registry.close();
  }
}

function createCompletionReplayFixture(olderEntry: AppServerThreadEntry) {
  const target = { backend: "codex", threadId: "thread-1" } as const;
  const latest: AppServerThreadReplay = {
    entries: [{
      type: "message", id: "message", role: "assistant", text: "Completed reply",
      turn: { id: "accepted-turn", status: "completed" },
    }],
    messages: [{ id: "message", role: "assistant", text: "Completed reply" }],
    pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: "older" },
    threadStatus: "idle",
  };
  const full: AppServerThreadReplay = {
    ...latest,
    entries: [olderEntry, ...latest.entries],
    pagination: { supportsPagination: true, hasPreviousPage: false },
  };
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["turn/start", "thread/read"] },
  });
  const readThread = vi.spyOn(codexClient, "readThread")
    .mockImplementation(async (request) => request?.limit === 1 ? latest : full);
  vi.spyOn(codexClient, "startTurn").mockResolvedValue({ threadId: target.threadId, turnId: "accepted-turn" });
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore: createOverlayStoreMock({ executionMode: "default" }),
    threadTitleGenerationService: null,
  });
  const completed = vi.fn();
  registry.onEvent(({ backend, notification }) => {
    if (backend === target.backend && notification.method === "turn/completed"
      && notification.params.threadId === target.threadId && notification.params.turnId === "accepted-turn") {
      completed(notification.params);
    }
  });
  const startTurn = () => registry.startTurn({ ...target, input: [{ type: "text", text: "Continue" }] });
  return { registry, target, readThread, startTurn, completed };
}

describe("Codex consecutive turn readiness", () => {
  it("admits a follow-up after a late active listing lands behind an acknowledged completion", async () => {
    const identity = { backend: "codex" as const, threadId: "workspace" };
    const row: AppServerThreadSummary = {
      id: identity.threadId, source: identity.backend, title: "Workspace", titleSource: "explicit",
      linkedDirectories: [], updatedAt: 1, threadStatus: "active",
    };
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/list"] },
      startTurnResults: [
        { threadId: identity.threadId, turnId: "turn-1" },
        { threadId: identity.threadId, turnId: "turn-2" },
      ],
    });
    const staleListEntered = Promise.withResolvers<void>();
    const releaseStaleList = Promise.withResolvers<void>();
    const listThreads = codexClient.listThreads.bind(codexClient);
    vi.spyOn(codexClient, "listThreads").mockImplementation(async (params, diagnostics) => {
      if (params?.filter !== "Workspace") return listThreads(params, diagnostics);
      staleListEntered.resolve();
      await releaseStaleList.promise;
      return [row];
    });
    const owner = createDesktopBackendRegistry({
      codexClient, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });

    let staleList: Promise<AppServerThreadSummary[]> | undefined;
    try {
      const first = await owner.startTurn({ ...identity, input: [{ type: "text", text: "First" }] });
      staleList = owner.listThreads({ backend: "codex", filter: "Workspace", forceRefresh: true });
      await staleListEntered.promise;

      await codexClient.emit({
        method: "turn/completed",
        params: { ...first, turn: { id: first.turnId, status: "completed", output: [] } },
      });
      codexClient.setThreads([{ ...row, threadStatus: "idle" }]);
      await expect(owner.listThreads({ backend: "codex", forceRefresh: true })).resolves.toMatchObject([
        { id: row.id, threadStatus: "idle" },
      ]);
      expect(owner.isThreadTurnOccupied(identity)).toBe(false);

      releaseStaleList.resolve();
      const lateRows = await staleList;

      // Discovery cannot make a finished turn block the next send.
      await expect(owner.startTurn({ ...identity, input: [{ type: "text", text: "Follow-up" }] }))
        .resolves.toMatchObject({ turnId: "turn-2" });
      expect(lateRows).toMatchObject([{ id: row.id, threadStatus: "idle" }]);
    } finally {
      releaseStaleList.resolve();
      await staleList?.catch(() => undefined);
      await owner.close();
    }
  });

  it("keeps provider-only activity busy when an older idle listing lands after acknowledgement", async () => {
    const identity = { backend: "codex" as const, threadId: "workspace" };
    const row: AppServerThreadSummary = {
      id: identity.threadId, source: identity.backend, title: "Workspace", titleSource: "explicit",
      linkedDirectories: [], updatedAt: 1, threadStatus: "idle",
    };
    const codexClient = new MockBackendClient({ initializeResult: { methods: ["turn/start", "thread/list"] } });
    const staleListEntered = Promise.withResolvers<void>();
    const releaseStaleList = Promise.withResolvers<void>();
    const listThreads = codexClient.listThreads.bind(codexClient);
    vi.spyOn(codexClient, "listThreads").mockImplementation(async (params, diagnostics) => {
      if (params?.filter !== "Workspace") return listThreads(params, diagnostics);
      staleListEntered.resolve();
      await releaseStaleList.promise;
      return [row];
    });
    const owner = createDesktopBackendRegistry({
      codexClient, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });

    let staleList: Promise<AppServerThreadSummary[]> | undefined;
    try {
      staleList = owner.listThreads({ backend: "codex", filter: "Workspace", forceRefresh: true });
      await staleListEntered.promise;
      await codexClient.emit({
        method: "thread/status/changed",
        params: { threadId: row.id, status: { type: "active", activeFlags: [] } },
      });
      codexClient.setThreads([{ ...row, threadStatus: "active" }]);
      await owner.listThreads({ backend: "codex", forceRefresh: true });

      releaseStaleList.resolve();
      const lateRows = await staleList;
      const occupiedAfterLateList = owner.isThreadTurnOccupied(identity);
      const freshRows = await owner.listThreads({ backend: "codex", forceRefresh: true });

      expect({
        lateStatus: lateRows[0]?.threadStatus, occupiedAfterLateList,
        freshStatus: freshRows[0]?.threadStatus, occupiedAfterFreshList: owner.isThreadTurnOccupied(identity),
      }).toEqual({
        lateStatus: "active", occupiedAfterLateList: true,
        freshStatus: "active", occupiedAfterFreshList: true,
      });
      await expect(owner.startTurn({ ...identity, input: [{ type: "text", text: "Follow-up" }] })).rejects.toThrow("already active");
    } finally {
      releaseStaleList.resolve();
      await staleList?.catch(() => undefined);
      await owner.close();
    }
  });

  it("waits for owner admission after a workspace turn completes", async () => {
    const identity = { backend: "codex" as const, threadId: "workspace" };
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start"] },
      startTurnResults: [
        { threadId: identity.threadId, turnId: "turn-1" },
        { threadId: identity.threadId, turnId: "turn-2" },
      ],
    });
    const owner = createDesktopBackendRegistry({
      codexClient, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    const terminal = new Map<string, string[]>();
    owner.onEvent(({ backend, notification }) => {
      if (backend === identity.backend && notification.method === "turn/completed") {
        terminal.set(notification.params.threadId, [notification.method]);
      }
    });
    const completionEntered = Promise.withResolvers<void>();
    const releaseCompletion = Promise.withResolvers<void>();
    const admissionChecked = Promise.withResolvers<void>();
    const context = owner as unknown as {
      withThreadMessageContext: (event: { notification: { method: string } }) => Promise<unknown>;
    };
    const addContext = context.withThreadMessageContext.bind(owner);
    vi.spyOn(context, "withThreadMessageContext").mockImplementation(async (event) => {
      if (event.notification.method === "turn/completed") {
        completionEntered.resolve();
        await releaseCompletion.promise;
      }
      return addContext(event);
    });
    const occupied = owner.isThreadTurnOccupied.bind(owner);
    vi.spyOn(owner, "isThreadTurnOccupied").mockImplementation((thread) => {
      const busy = occupied(thread);
      if (busy) admissionChecked.resolve();
      return busy;
    });

    let completion: Promise<void> | undefined;
    try {
      const first = await owner.startTurn({ ...identity, input: [{ type: "text", text: "First" }] });
      completion = codexClient.emit({
        method: "turn/completed",
        params: { threadId: first.threadId, turnId: first.turnId, turn: { id: first.turnId, status: "completed", output: [] } },
      });
      await completionEntered.promise;
      // A newer provider status can remain active until its idle notification.
      await codexClient.emit({
        method: "thread/status/changed",
        params: { threadId: identity.threadId, status: { type: "active", activeFlags: [] } },
      });
      releaseCompletion.resolve();
      await completion;
      expect(terminal.get(identity.threadId)).toEqual(["turn/completed"]);
      expect(owner.getActiveTurnForThread(identity)).toBeUndefined();
      expect(occupied(identity)).toBe(true);

      const followUp = waitForWorkspaceTurn(owner, identity, terminal, 0).then(() =>
        owner.startTurn({ ...identity, input: [{ type: "text", text: "Follow-up" }] }));
      await Promise.race([admissionChecked.promise, followUp]);
      expect(codexClient.startTurnCalls).toHaveLength(1);

      await codexClient.emit({
        method: "thread/status/changed", params: { threadId: identity.threadId, status: { type: "idle" } },
      });
      await expect(followUp).resolves.toMatchObject({ turnId: "turn-2" });
    } finally {
      releaseCompletion.resolve();
      await completion?.catch(() => undefined);
      await owner.close();
    }
  });

  it("does not re-mark a thread active when an earlier active status finishes after turn/completed", async () => {
    await runConsecutiveCodexTurnScenario({
      order: "completed-without-idle",
      includeActiveStatus: true,
      includeAgentMessage: false,
      includeTokenUsage: false,
      rpcResolvesAfterStep: 0,
      startTurn2BeforeOtherEmitsSettle: false,
      delayActiveStatusBeforeObserve: true,
      delayIdleStatusUntilTurn2Started: false,
      readThreadActiveAfterCompleted: false,
    });
  });

  it("does not let a lagging active readThread after turn/completed block the next turn", async () => {
    await runConsecutiveCodexTurnScenario({
      order: "completed-without-idle",
      includeActiveStatus: true,
      includeAgentMessage: false,
      includeTokenUsage: false,
      rpcResolvesAfterStep: 0,
      startTurn2BeforeOtherEmitsSettle: false,
      delayActiveStatusBeforeObserve: false,
      delayIdleStatusUntilTurn2Started: false,
      readThreadActiveAfterCompleted: true,
    });
  });

  it("does not let an active readThread advance statusWatermark past an in-flight turn/completed", async () => {
    const threadId = "thread-1";
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/read"] },
      replay: {
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "active",
      },
    });
    let turnCounter = 0;
    vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
      turnCounter += 1;
      return { threadId: params.threadId, turnId: `turn-${turnCounter}` };
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock({ executionMode: "default" }),
      threadTitleGenerationService: null,
    });
    const internal = registry as unknown as {
      withThreadMessageContext: (event: unknown) => Promise<unknown>;
    };
    const originalWithMessageContext = internal.withThreadMessageContext.bind(registry);
    let releaseCompleted!: () => void;
    let completedPaused!: () => void;
    const completedGate = new Promise<void>((resolve) => { releaseCompleted = resolve; });
    const completedEntered = new Promise<void>((resolve) => { completedPaused = resolve; });
    internal.withThreadMessageContext = async (event: unknown) => {
      const typed = event as { notification?: AppServerNotification };
      if (typed.notification?.method === "turn/completed") {
        completedPaused();
        await completedGate;
      }
      return await originalWithMessageContext(event);
    };

    try {
      await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "first turn" }],
      });

      // Pause turn/completed after ingress sequence reservation, before observe.
      const completedEmit = codexClient.emit({
        method: "turn/completed",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
      });
      await completedEntered;

      // A concurrent readThread (such as emitCompletedTurnFromReplay) reserves a
      // higher sequence and observes active status while turn/completed is in flight.
      await registry.readThread({ backend: "codex", threadId });

      releaseCompleted();
      await completedEmit;

      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(false);
      await expect(registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "second turn" }],
      })).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });
    } finally {
      releaseCompleted();
      await registry.close();
    }
  });

  it("does not let a stale idle status from turn 1 clear turn 2 ownership", async () => {
    await runConsecutiveCodexTurnScenario({
      order: "completed-before-idle",
      includeActiveStatus: true,
      includeAgentMessage: false,
      includeTokenUsage: false,
      rpcResolvesAfterStep: 0,
      startTurn2BeforeOtherEmitsSettle: true,
      delayActiveStatusBeforeObserve: false,
      delayIdleStatusUntilTurn2Started: true,
      readThreadActiveAfterCompleted: false,
    });
  });

  // Shrunk MBT counterexample (seed 368464852): turn 1's idle status passed
  // observeTurnStatus's watermark check, yielded in a post-status async observer
  // while turn 2 started, then resumed and fanned out stale idle to listeners.
  it("suppresses stale idle fan-out when turn 2 starts after observeTurnStatus", async () => {
    const threadId = "thread-1";
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/read"] },
    });
    let turnCounter = 0;
    vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
      turnCounter += 1;
      return { threadId: params.threadId, turnId: `turn-${turnCounter}` };
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock({ executionMode: "default" }),
      threadTitleGenerationService: null,
    });

    const internal = registry as unknown as {
      observeTurnNotifications: (delivery: { event: { notification?: AppServerNotification } }) => Promise<void>;
    };
    const originalObserveNotifications = internal.observeTurnNotifications.bind(registry);
    let pauseIdleBeforeListeners = false;
    let releaseIdleBeforeListeners!: () => void;
    let idlePausedBeforeListeners!: () => void;
    const idleGate = new Promise<void>((resolve) => { releaseIdleBeforeListeners = resolve; });
    const idleEntered = new Promise<void>((resolve) => { idlePausedBeforeListeners = resolve; });
    internal.observeTurnNotifications = async (delivery) => {
      await originalObserveNotifications(delivery);
      if (
        pauseIdleBeforeListeners
        && delivery.event.notification?.method === "thread/status/changed"
        && (delivery.event.notification.params.status as { type?: string } | undefined)?.type === "idle"
      ) {
        pauseIdleBeforeListeners = false;
        idlePausedBeforeListeners();
        await idleGate;
      }
    };

    let turn2Announced = false;
    const statusesAfterTurn2Announced: string[] = [];
    registry.onEvent(({ backend, notification }) => {
      if (backend !== "codex") return;
      if (
        notification.method === "turn/started"
        && notification.params.threadId === threadId
        && turnCounter >= 1
        && notification.params.turnId === `pending:${threadId}`
      ) {
        turn2Announced = true;
        return;
      }
      if (
        notification.method === "thread/status/changed"
        && notification.params.threadId === threadId
        && turn2Announced
      ) {
        statusesAfterTurn2Announced.push((notification.params.status as { type?: string } | undefined)?.type ?? "unknown");
      }
    });

    try {
      await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "first turn" }],
      });
      await codexClient.emit({
        method: "turn/completed",
        params: {
          threadId,
          turnId: "turn-1",
          turn: { id: "turn-1", status: "completed", output: [] },
        },
      });

      pauseIdleBeforeListeners = true;
      const idleEmit = codexClient.emit({
        method: "thread/status/changed",
        params: { threadId, status: { type: "idle" } },
      });
      await idleEntered;

      // Start turn 2 while turn 1's idle delivery is suspended between
      // observeTurnStatus and observeTurnListeners.
      await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "second turn" }],
      });

      releaseIdleBeforeListeners();
      await idleEmit;

      expect(statusesAfterTurn2Announced).not.toContain("idle");
      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
      expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toMatchObject({
        turnId: "turn-2",
      });
    } finally {
      releaseIdleBeforeListeners();
      await registry.close();
    }
  });

  // Shrunk MBT counterexample (seed -60230510, path 23:3): turn 1's provider
  // turn/started was delayed in withThreadMessageContext while turn/completed
  // retired turn 1. Resuming that retired turn/started fanned it out to
  // listeners after turn/completed, ahead of turn 1's trailing idle and turn 2.
  it("suppresses stale turn/started fan-out when turn/completed finishes first", async () => {
    const threadId = "thread-1";
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/read"] },
    });
    let turnCounter = 0;
    vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
      turnCounter += 1;
      return { threadId: params.threadId, turnId: `turn-${turnCounter}` };
    });
    const overlayStore = createOverlayStoreMock({ executionMode: "default" });
    const baseGetOverlay = overlayStore.getThreadOverlayState.bind(overlayStore);
    let pauseTurn2Overlay = false;
    const turn2OverlayEntered = Promise.withResolvers<void>();
    const releaseTurn2Overlay = Promise.withResolvers<void>();
    overlayStore.getThreadOverlayState = async (params) => {
      if (pauseTurn2Overlay) {
        pauseTurn2Overlay = false;
        turn2OverlayEntered.resolve();
        await releaseTurn2Overlay.promise;
      }
      return await baseGetOverlay(params);
    };
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      threadTitleGenerationService: null,
    });

    const internal = registry as unknown as {
      withThreadMessageContext: (event: unknown) => Promise<unknown>;
    };
    const originalWithMessageContext = internal.withThreadMessageContext.bind(registry);
    const turn1StartEntered = Promise.withResolvers<void>();
    const releaseTurn1Start = Promise.withResolvers<void>();
    internal.withThreadMessageContext = async (event: unknown) => {
      const typed = event as { notification?: AppServerNotification };
      if (
        typed.notification?.method === "turn/started"
        && (typed.notification.params.turnId ?? (typed.notification.params.turn as { id?: string } | undefined)?.id) === "turn-1"
      ) {
        turn1StartEntered.resolve();
        await releaseTurn1Start.promise;
      }
      return await originalWithMessageContext(event);
    };

    const completedTurns: string[] = [];
    const startedAfterTurn1Completed: string[] = [];
    const statusesAfterTurn2Announced: string[] = [];
    let turn2Requested = false;
    let turn2Announced = false;
    registry.onEvent(({ backend, notification }) => {
      if (backend !== "codex") return;
      if (notification.method === "turn/started" && notification.params.threadId === threadId) {
        const turnId = notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "";
        if (completedTurns.length >= 1) startedAfterTurn1Completed.push(turnId);
        if (turn2Requested) turn2Announced = true;
        return;
      }
      if (notification.method === "turn/completed" && notification.params.threadId === threadId) {
        const turnId = notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "";
        completedTurns.push(turnId);
        return;
      }
      if (notification.method === "thread/status/changed" && notification.params.threadId === threadId && turn2Announced) {
        statusesAfterTurn2Announced.push((notification.params.status as { type?: string } | undefined)?.type ?? "unknown");
      }
    });

    let turn1StartEmit: Promise<void> | undefined;
    let turn2StartPromise: Promise<unknown> | undefined;
    try {
      await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "first turn" }],
      });

      turn1StartEmit = codexClient.emit({
        method: "turn/started",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
      });
      await turn1StartEntered.promise;

      await codexClient.emit({
        method: "turn/completed",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
      });
      expect(completedTurns).toEqual(["turn-1"]);

      // Begin turn 2 and pause it in prepare before its synthetic pending start.
      pauseTurn2Overlay = true;
      turn2Requested = true;
      turn2StartPromise = registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "second turn" }],
      });
      await turn2OverlayEntered.promise;

      // Release the retired turn-1 start and deliver turn-1's trailing idle
      // before turn 2 announces its pending start.
      releaseTurn1Start.resolve();
      await turn1StartEmit;
      await codexClient.emit({
        method: "thread/status/changed",
        params: { threadId, status: { type: "idle" } },
      });

      releaseTurn2Overlay.resolve();
      await expect(turn2StartPromise).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });

      expect(turn2Announced).toBe(true);
      expect(startedAfterTurn1Completed).not.toContain("turn-1");
      expect(statusesAfterTurn2Announced).not.toContain("idle");
      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
      expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toMatchObject({
        turnId: "turn-2",
      });
    } finally {
      releaseTurn1Start.resolve();
      releaseTurn2Overlay.resolve();
      await Promise.allSettled([
        ...(turn1StartEmit ? [turn1StartEmit] : []),
        ...(turn2StartPromise ? [turn2StartPromise] : []),
      ]);
      await registry.close();
    }
  });

  it.each<"mode-resolution" | "notifications">([
    "mode-resolution",
    "notifications",
  ])(
    "suppresses stale turn/started fan-out when turn/completed retires it during %s",
    async (pausePoint) => {
      const threadId = "thread-1";
      const codexClient = new MockBackendClient({
        initializeResult: { methods: ["turn/start", "thread/read"] },
      });
      let turnCounter = 1;
      vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
        turnCounter += 1;
        return { threadId: params.threadId, turnId: `turn-${turnCounter}` };
      });
      const registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore: createOverlayStoreMock({ executionMode: "default" }),
        threadTitleGenerationService: null,
      });

      const internal = registry as unknown as {
        resolveCodexThreadExecutionModeForActiveTurn: (id: string) => Promise<string>;
        observeTurnNotifications: (delivery: { event: { notification?: AppServerNotification } }) => Promise<void>;
      };
      const paused = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let armed = true;
      if (pausePoint === "mode-resolution") {
        const originalResolveMode = internal.resolveCodexThreadExecutionModeForActiveTurn.bind(registry);
        internal.resolveCodexThreadExecutionModeForActiveTurn = async (id: string) => {
          const mode = await originalResolveMode(id);
          if (armed) {
            armed = false;
            paused.resolve();
            await release.promise;
          }
          return mode;
        };
      } else {
        const originalObserveNotifications = internal.observeTurnNotifications.bind(registry);
        internal.observeTurnNotifications = async (delivery) => {
          await originalObserveNotifications(delivery);
          if (
            armed
            && delivery.event.notification?.method === "turn/started"
            && (delivery.event.notification.params.turnId ?? (delivery.event.notification.params.turn as { id?: string } | undefined)?.id) === "turn-1"
          ) {
            armed = false;
            paused.resolve();
            await release.promise;
          }
        };
      }

      const completedTurns: string[] = [];
      const startedAfterTurn1Completed: string[] = [];
      registry.onEvent(({ backend, notification }) => {
        if (backend !== "codex") return;
        if (notification.method === "turn/completed" && notification.params.threadId === threadId) {
          const turnId = notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "";
          completedTurns.push(turnId);
          return;
        }
        if (notification.method === "turn/started" && notification.params.threadId === threadId && completedTurns.length >= 1) {
          const turnId = notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "";
          startedAfterTurn1Completed.push(turnId);
        }
      });

      let turn1StartEmit: Promise<void> | undefined;
      try {
        // Start turn-1 via provider notification without pre-accepted execution so mode-resolution awaits.
        turn1StartEmit = codexClient.emit({
          method: "turn/started",
          params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
        });
        await paused.promise;

        await codexClient.emit({
          method: "turn/completed",
          params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
        });
        expect(completedTurns).toEqual(["turn-1"]);

        // Start turn-2 while turn-1's start delivery is still paused.
        await expect(registry.startTurn({
          backend: "codex",
          threadId,
          input: [{ type: "text", text: "second turn" }],
        })).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });

        release.resolve();
        await turn1StartEmit;

        expect(startedAfterTurn1Completed).not.toContain("turn-1");
        expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
        expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toMatchObject({
          turnId: "turn-2",
        });
      } finally {
        release.resolve();
        await turn1StartEmit?.catch(() => undefined);
        await registry.close();
      }
    },
  );

  it("skips pre-observer emitEvent side effects when a Codex turn/started is retired before emitEvent", async () => {
    const threadId = "thread-1";
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/read"] },
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock({ executionMode: "default" }),
      threadTitleGenerationService: null,
    });
    const modules = registryModules(registry);
    const headlessAutomation = (registry as unknown as {
      headlessAutomation: { emitHeadlessAutomationLifecycle: (backend: string, notification: AppServerNotification) => Promise<void> };
    }).headlessAutomation;
    const originalHeadless = headlessAutomation.emitHeadlessAutomationLifecycle.bind(headlessAutomation);
    const pausedBeforeEmit = Promise.withResolvers<void>();
    const releaseBeforeEmit = Promise.withResolvers<void>();
    vi.spyOn(headlessAutomation, "emitHeadlessAutomationLifecycle").mockImplementation(async (backend, notification) => {
      await originalHeadless(backend, notification);
      if (
        backend === "codex"
        && notification.method === "turn/started"
        && (notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id) === "turn-1"
      ) {
        pausedBeforeEmit.resolve();
        await releaseBeforeEmit.promise;
      }
    });
    const trackUsageSpy = vi.spyOn(modules.threadUsageLedger, "trackRecentThreadUsageTurn");
    const startedEvents: string[] = [];
    registry.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "turn/started" && notification.params.threadId === threadId) {
        startedEvents.push(notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "");
      }
    });

    let turn1StartEmit: Promise<void> | undefined;
    try {
      turn1StartEmit = codexClient.emit({
        method: "turn/started",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
      });
      await pausedBeforeEmit.promise;

      await codexClient.emit({
        method: "turn/completed",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
      });

      trackUsageSpy.mockClear();
      releaseBeforeEmit.resolve();
      await turn1StartEmit;

      expect(trackUsageSpy).not.toHaveBeenCalled();
      expect(startedEvents).toEqual([]);
    } finally {
      releaseBeforeEmit.resolve();
      await turn1StartEmit?.catch(() => undefined);
      await registry.close();
    }
  });

  it("does not let a concurrent readThread suppress status-only idle teardown", async () => {
    const threadId = "thread-1";
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/read"] },
      replay: {
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      },
    });
    let turnCounter = 0;
    vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
      turnCounter += 1;
      return { threadId: params.threadId, turnId: `turn-${turnCounter}` };
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock({ executionMode: "default" }),
      threadTitleGenerationService: null,
    });
    const internal = registry as unknown as {
      withThreadMessageContext: (event: unknown) => Promise<unknown>;
    };
    const originalWithMessageContext = internal.withThreadMessageContext.bind(registry);
    let releaseIdle!: () => void;
    let idlePaused!: () => void;
    const idleGate = new Promise<void>((resolve) => { releaseIdle = resolve; });
    const idleEntered = new Promise<void>((resolve) => { idlePaused = resolve; });
    internal.withThreadMessageContext = async (event: unknown) => {
      const typed = event as { notification?: AppServerNotification };
      if (
        typed.notification?.method === "thread/status/changed"
        && (typed.notification.params.status as { type?: string } | undefined)?.type === "idle"
      ) {
        idlePaused();
        await idleGate;
      }
      return await originalWithMessageContext(event);
    };
    const deliveredStatuses: string[] = [];
    registry.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "thread/status/changed" && notification.params.threadId === threadId) {
        deliveredStatuses.push((notification.params.status as { type?: string } | undefined)?.type ?? "unknown");
      }
    });

    try {
      await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "first turn" }],
      });
      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);

      // Start status-only idle delivery (no turn/completed) and pause it after ingress sequence reservation.
      const idleEmit = codexClient.emit({
        method: "thread/status/changed",
        params: { threadId, status: { type: "idle" } },
      });
      await idleEntered;

      // Concurrent readThread advances statusWatermark with a newer read-only sequence.
      await registry.readThread({ backend: "codex", threadId });

      // Resuming the status-only idle notification must still run observeTurnStatus teardown.
      releaseIdle();
      await idleEmit;

      expect(deliveredStatuses).toContain("idle");
      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(false);
      expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toBeUndefined();
      await expect(registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "second turn" }],
      })).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });
    } finally {
      releaseIdle();
      await registry.close();
    }
  });

  it("still delivers stale systemError status notifications without clearing a newer turn", async () => {
    const threadId = "thread-1";
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start"] },
    });
    let turnCounter = 0;
    vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
      turnCounter += 1;
      return { threadId: params.threadId, turnId: `turn-${turnCounter}` };
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock({ executionMode: "default" }),
      threadTitleGenerationService: null,
    });
    const internal = registry as unknown as {
      withThreadMessageContext: (event: unknown) => Promise<unknown>;
    };
    const originalWithMessageContext = internal.withThreadMessageContext.bind(registry);
    let releaseError!: () => void;
    let errorPaused!: () => void;
    const errorGate = new Promise<void>((resolve) => { releaseError = resolve; });
    const errorEntered = new Promise<void>((resolve) => { errorPaused = resolve; });
    internal.withThreadMessageContext = async (event: unknown) => {
      const typed = event as { notification?: AppServerNotification };
      if (
        typed.notification?.method === "thread/status/changed"
        && (typed.notification.params.status as { type?: string } | undefined)?.type === "systemError"
      ) {
        errorPaused();
        await errorGate;
      }
      return await originalWithMessageContext(event);
    };
    const deliveredStatuses: string[] = [];
    registry.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "thread/status/changed" && notification.params.threadId === threadId) {
        deliveredStatuses.push((notification.params.status as { type?: string } | undefined)?.type ?? "unknown");
      }
    });

    try {
      await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "first turn" }],
      });
      await codexClient.emit({
        method: "turn/completed",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
      });

      const errorEmit = codexClient.emit({
        method: "thread/status/changed",
        params: { threadId, status: { type: "systemError" } },
      });
      await errorEntered;

      await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "second turn" }],
      });

      releaseError();
      await errorEmit;

      expect(deliveredStatuses).toContain("systemError");
      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
      expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toMatchObject({
        turnId: "turn-2",
      });
    } finally {
      releaseError();
      await registry.close();
    }
  });

  it("keeps consecutive Codex turns ready across concurrent notification interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArbitrary, fc.scheduler(), async (scenario, scheduler) => {
        await runConsecutiveCodexTurnScenario(scenario, scheduler);
      }),
      { numRuns: RUNS },
    );
  });

  type ConcurrentReplayWindow =
    | "active-execution"
    | "start-reservation"
    | "provider-active"
    | "announced"
    | "compacting";

  it.each<ConcurrentReplayWindow>([
    "active-execution",
    "start-reservation",
    "provider-active",
    "announced",
    "compacting",
  ])(
    "suppresses stale replay turn/completed during concurrent Codex %s window",
    async (window) => {
      const threadId = "thread-1";
      const overlayStore = createOverlayStoreMock({ executionMode: "default" });

      const codexClient = new MockBackendClient({
        initializeResult: { methods: ["turn/start", "thread/read", "thread/compact/start"] },
        replay: {
          entries: [
            {
              type: "message",
              id: "msg-turn-1",
              role: "assistant",
              text: "Turn 1 completed output",
              turn: { id: "turn-1", status: "completed" },
            },
          ],
          messages: [
            {
              id: "msg-turn-1",
              role: "assistant",
              text: "Turn 1 completed output",
            },
          ],
          pagination: { supportsPagination: false, hasPreviousPage: false },
          threadStatus: "idle",
        },
      });
      let turnCounter = 0;
      let releaseTurn2Rpc!: () => void;
      let turn2RpcStarted!: () => void;
      const turn2RpcGate = new Promise<void>((resolve) => { releaseTurn2Rpc = resolve; });
      const turn2RpcEntered = new Promise<void>((resolve) => { turn2RpcStarted = resolve; });
      vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
        turnCounter += 1;
        const turnId = `turn-${turnCounter}`;
        if (window === "start-reservation" && turnCounter === 2) {
          turn2RpcStarted();
          await turn2RpcGate;
        }
        return { threadId: params.threadId, turnId };
      });
      codexClient.compactThread = vi.fn(async (params) => ({
        threadId: params.threadId,
        turnId: "compact-turn-1",
        itemId: "compact-item-1",
      }));

      let releaseReplayRead!: () => void;
      let replayReadStarted!: () => void;
      const replayReadGate = new Promise<void>((resolve) => { releaseReplayRead = resolve; });
      const replayReadEntered = new Promise<void>((resolve) => { replayReadStarted = resolve; });
      const originalReadThread = codexClient.readThread.bind(codexClient);
      let gatedReplayReadOnce = false;
      vi.spyOn(codexClient, "readThread").mockImplementation(async (params) => {
        if (!gatedReplayReadOnce) {
          gatedReplayReadOnce = true;
          replayReadStarted();
          await replayReadGate;
        }
        return await originalReadThread(params);
      });

      const registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore,
        threadTitleGenerationService: null,
      });

      const internal = registry as unknown as {
        resolveCodexThreadExecutionModeForActiveTurn: (id: string) => Promise<string>;
      };
      const originalResolveMode = internal.resolveCodexThreadExecutionModeForActiveTurn.bind(registry);
      let pauseResolveModeForAnnounced = false;
      let releaseAnnouncedOverlay!: () => void;
      let announcedOverlayPaused!: () => void;
      const announcedOverlayGate = new Promise<void>((resolve) => {
        releaseAnnouncedOverlay = resolve;
      });
      const announcedOverlayEntered = new Promise<void>((resolve) => {
        announcedOverlayPaused = resolve;
      });
      internal.resolveCodexThreadExecutionModeForActiveTurn = async (id: string) => {
        if (pauseResolveModeForAnnounced) {
          pauseResolveModeForAnnounced = false;
          announcedOverlayPaused();
          await announcedOverlayGate;
        }
        return await originalResolveMode(id);
      };

      const completedTurns: string[] = [];
      registry.onEvent(({ backend, notification }) => {
        if (backend !== "codex" || notification.method !== "turn/completed") return;
        if (notification.params.threadId !== threadId) return;
        const turnId = notification.params.turnId
          ?? (notification.params.turn as { id?: string } | undefined)?.id
          ?? "";
        completedTurns.push(turnId);
      });

      let turn2StartPromise: Promise<unknown> | undefined;
      let announcedEmitPromise: Promise<void> | undefined;
      try {
        await registry.startTurn({
          backend: "codex",
          threadId,
          input: [{ type: "text", text: "first turn" }],
        });
        await replayReadEntered;

        // Turn 1 finishes normally while its scheduled replay read is still in flight.
        await codexClient.emit({
          method: "turn/completed",
          params: {
            threadId,
            turnId: "turn-1",
            turn: { id: "turn-1", status: "completed", output: [] },
          },
        });
        expect(completedTurns).toEqual(["turn-1"]);

        if (window === "active-execution") {
          await registry.startTurn({
            backend: "codex",
            threadId,
            input: [{ type: "text", text: "second turn" }],
          });
        } else if (window === "start-reservation") {
          turn2StartPromise = registry.startTurn({
            backend: "codex",
            threadId,
            input: [{ type: "text", text: "second turn" }],
          });
          await turn2RpcEntered;
        } else if (window === "provider-active") {
          await codexClient.emit({
            method: "thread/status/changed",
            params: { threadId, status: { type: "active", activeFlags: [] } },
          });
        } else if (window === "announced") {
          pauseResolveModeForAnnounced = true;
          announcedEmitPromise = codexClient.emit({
            method: "turn/started",
            params: {
              threadId,
              turnId: "turn-2",
              turn: { id: "turn-2", status: "inProgress" },
            },
          });
          await announcedOverlayEntered;
        } else if (window === "compacting") {
          await registry.compactThread({ backend: "codex", threadId });
        }

        // Release turn-1's delayed replay read while the newer Codex activity is active.
        releaseReplayRead();
        for (let i = 0; i < 8; i += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }

        // No stale synthetic turn/completed for turn-1 may be emitted.
        expect(completedTurns).toEqual(["turn-1"]);

        if (window === "active-execution") {
          expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
          expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toMatchObject({
            turnId: "turn-2",
          });
        } else if (window === "start-reservation") {
          expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
          releaseTurn2Rpc();
          await expect(turn2StartPromise).resolves.toMatchObject({ turnId: "turn-2" });
          expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toMatchObject({
            turnId: "turn-2",
          });
        } else if (window === "provider-active") {
          expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
        } else if (window === "announced") {
          releaseAnnouncedOverlay();
          await announcedEmitPromise;
          expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
          expect(registry.getActiveTurnForThread({ backend: "codex", threadId })).toMatchObject({
            turnId: "turn-2",
          });
        } else if (window === "compacting") {
          expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(true);
        }
      } finally {
        releaseReplayRead();
        releaseTurn2Rpc();
        releaseAnnouncedOverlay();
        await Promise.allSettled([
          ...(turn2StartPromise ? [turn2StartPromise] : []),
          ...(announcedEmitPromise ? [announcedEmitPromise] : []),
        ]);
        await registry.close();
      }
    },
  );

  it("preserves older worker coverage queued behind an in-flight repair during turn acceptance", async () => {
    const worker: AppServerThreadEntry = {
      type: "activity", id: "worker-activity", summary: "Worker completed",
      turn: { id: "older-turn", status: "completed" },
      details: [{
        id: "worker-call", kind: "command", label: "Worker completed",
        command: {
          displayCommand: "Worker completed",
          subAgent: {
            backend: "codex", origin: "codex-native", operation: "complete",
            agents: [{ threadId: "older-worker", status: "completed" }],
          },
        },
      }],
    };
    const { registry, target, readThread, startTurn, completed } = createCompletionReplayFixture(worker);
    // The first repair has no worker. The selected transcript then queues the
    // older worker while that repair is still running.
    readThread.mockResolvedValueOnce({
      entries: [], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false },
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const modules = registryModules(registry);
    vi.spyOn(modules.threadDirectoryService, "repairCodexThreadDirectoryRelationship").mockResolvedValue(undefined);
    const repair = vi.spyOn(modules.subAgentMonitorService, "restoreCodexNativeSubAgentsFromReplay")
      .mockResolvedValue(undefined)
      .mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
      });
    try {
      await registry.readThread(target);
      await entered.promise;
      const opened = await registry.readThread(target);
      expect(opened.replay.entries).toContainEqual(worker);
      await startTurn();
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(repair).toHaveBeenCalledOnce();
      release.resolve();
      await vi.waitFor(() => expect(repair).toHaveBeenCalledTimes(2));
      expect(repair.mock.calls[1]?.[1].entries).toContainEqual(worker);
    } finally {
      release.resolve();
      await registry.close();
    }
  });

  it("imports a missed native review when the next Codex turn completes without a transcript open", async () => {
    const review: AppServerThreadEntry = {
      type: "review", id: "native-offline-review", review: "Review finished while the owner was offline.",
      createdAt: Date.now() - 1000, turn: { id: "older-review-turn", status: "completed" },
    };
    const { registry, target, startTurn, completed } = createCompletionReplayFixture(review);
    const importReviews = vi.fn();
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(), update: vi.fn(), list: vi.fn(), resolve: vi.fn(), importReviews,
    });
    try {
      await startTurn();
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(importReviews).toHaveBeenCalledWith(target, [expect.objectContaining({ id: review.id })]);
    } finally {
      await registry.close();
    }
  });

  it("still emits replay turn/completed when the same turn remains active without a live terminal", async () => {
    const threadId = "thread-1";
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/read"] },
      replay: {
        entries: [
          {
            type: "message",
            id: "msg-turn-1",
            role: "assistant",
            text: "Turn 1 completed output",
            turn: { id: "turn-1", status: "completed" },
          },
        ],
        messages: [
          {
            id: "msg-turn-1",
            role: "assistant",
            text: "Turn 1 completed output",
          },
        ],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      },
    });
    vi.spyOn(codexClient, "startTurn").mockResolvedValue({ threadId, turnId: "turn-1" });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock({ executionMode: "default" }),
      threadTitleGenerationService: null,
    });
    const completedTurns: string[] = [];
    registry.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "turn/completed" && notification.params.threadId === threadId) {
        completedTurns.push(notification.params.turnId ?? "");
      }
    });

    try {
      await registry.startTurn({
        backend: "codex",
        threadId,
        input: [{ type: "text", text: "first turn" }],
      });
      await vi.waitFor(() => {
        expect(completedTurns).toEqual(["turn-1"]);
      });
      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId })).toBe(false);
    } finally {
      await registry.close();
    }
  });

  it("does not re-mark a completed thread active when an earlier parallel notification-context list finishes after idle acknowledgement", async () => {
    const threadA = "thread-a";
    const threadB = "thread-b";
    let statusA: "active" | "idle" = "idle";
    let statusB: "active" | "idle" = "idle";
    let turnNumber = 0;

    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/list"] },
    });
    vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
      turnNumber += 1;
      if (params.threadId === threadA) statusA = "active";
      if (params.threadId === threadB) statusB = "active";
      return { threadId: params.threadId, turnId: `turn-${turnNumber}` };
    });
    let listCallCount = 0;
    vi.spyOn(codexClient, "listThreads").mockImplementation(async () => {
      listCallCount += 1;
      return [
        {
          id: threadA,
          source: "codex",
          title: "",
          titleSource: "fallback",
          linkedDirectories: [],
          updatedAt: listCallCount,
          threadStatus: statusA,
        },
        {
          id: threadB,
          source: "codex",
          title: "",
          titleSource: "fallback",
          linkedDirectories: [],
          updatedAt: listCallCount,
          threadStatus: statusB,
        },
      ];
    });

    const firstListOverlayEntered = Promise.withResolvers<void>();
    const releaseFirstListOverlay = Promise.withResolvers<void>();
    const overlayStore = createOverlayStoreMock({ executionMode: "default" });
    const baseGetOverlays = overlayStore.getThreadOverlayStates.bind(overlayStore);
    let armed = false;
    let overlayReadCount = 0;
    overlayStore.getThreadOverlayStates = async (request) => {
      const result = await baseGetOverlays(request);
      if (armed) {
        overlayReadCount += 1;
        if (overlayReadCount === 1) {
          firstListOverlayEntered.resolve();
          await releaseFirstListOverlay.promise;
        }
      }
      return result;
    };

    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      threadTitleGenerationService: null,
    });
    const terminal = new Map<string, string[]>();
    registry.onEvent(({ backend, notification }) => {
      if (backend === "codex" && notification.method === "turn/completed") {
        const list = terminal.get(notification.params.threadId) ?? [];
        list.push(notification.method);
        terminal.set(notification.params.threadId, list);
      }
    });

    let completeA: Promise<void> | undefined;
    try {
      const turnA = await registry.startTurn({
        backend: "codex",
        threadId: threadA,
        input: [{ type: "text", text: "A first" }],
      });
      const turnB = await registry.startTurn({
        backend: "codex",
        threadId: threadB,
        input: [{ type: "text", text: "B first" }],
      });
      armed = true;

      // Thread A finishes while thread B is still active on Codex. Its
      // notification-context listThreads captures [A: idle, B: active] and pauses.
      statusA = "idle";
      completeA = codexClient.emit({
        method: "turn/completed",
        params: {
          threadId: threadA,
          turnId: turnA.turnId,
          turn: { id: turnA.turnId, status: "completed", output: [] },
        },
      });
      await firstListOverlayEntered.promise;

      // Thread B now finishes. Its notification-context listThreads captures
      // [A: idle, B: idle], finishes first, and acknowledges B's idle observation.
      statusB = "idle";
      await codexClient.emit({
        method: "turn/completed",
        params: {
          threadId: threadB,
          turnId: turnB.turnId,
          turn: { id: turnB.turnId, status: "completed", output: [] },
        },
      });
      expect(terminal.get(threadB)).toEqual(["turn/completed"]);
      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId: threadB })).toBe(false);

      // Now thread A's earlier listThreads finishes with the stale B: active row.
      releaseFirstListOverlay.resolve();
      await completeA;

      expect(registry.isThreadTurnOccupied({ backend: "codex", threadId: threadB })).toBe(false);
      await waitForWorkspaceTurn(registry, { backend: "codex", threadId: threadB }, terminal, 0);
      await expect(
        registry.startTurn({
          backend: "codex",
          threadId: threadB,
          input: [{ type: "text", text: "B follow-up" }],
        }),
      ).resolves.toMatchObject({ backend: "codex", threadId: threadB });
    } finally {
      releaseFirstListOverlay.resolve();
      await completeA?.catch(() => undefined);
      await registry.close();
    }
  });

  it("never leaves parallel completed Codex threads occupied across arbitrary listThreads interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          extraListDuringRun: fc.boolean(),
          emitIdleStatus: fc.boolean(),
          completeBFirst: fc.boolean(),
        }),
        fc.scheduler(),
        async (scenario, s) => {
          const threadA = "thread-a";
          const threadB = "thread-b";
          const status = new Map<string, "active" | "idle">([
            [threadA, "idle"],
            [threadB, "idle"],
          ]);
          let turnCounter = 0;
          let armed = false;
          let closing = false;
          let inFollowUp = false;

          const codexClient = new MockBackendClient({
            initializeResult: { methods: ["turn/start", "thread/list"] },
          });
          vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
            turnCounter += 1;
            status.set(params.threadId, "active");
            return { threadId: params.threadId, turnId: `turn-${turnCounter}` };
          });
          vi.spyOn(codexClient, "listThreads").mockImplementation(async () => {
            const snapA = status.get(threadA)!;
            const snapB = status.get(threadB)!;
            if (armed && !closing && !inFollowUp) {
              await s.schedule(Promise.resolve(), `listThreads(${snapA},${snapB})`);
            }
            return [
              {
                id: threadA,
                source: "codex",
                title: "",
                titleSource: "fallback",
                linkedDirectories: [],
                updatedAt: 1,
                threadStatus: snapA,
              },
              {
                id: threadB,
                source: "codex",
                title: "",
                titleSource: "fallback",
                linkedDirectories: [],
                updatedAt: 1,
                threadStatus: snapB,
              },
            ];
          });

          const overlayStore = createOverlayStoreMock({ executionMode: "default" });
          const baseGetOverlays = overlayStore.getThreadOverlayStates.bind(overlayStore);
          overlayStore.getThreadOverlayStates = async (request) => {
            const result = await baseGetOverlays(request);
            if (armed && !closing && !inFollowUp) {
              await s.schedule(Promise.resolve(), "overlay:getThreadOverlayStates");
            }
            return result;
          };

          const registry = createDesktopBackendRegistry({
            codexClient,
            overlayStore,
            threadTitleGenerationService: null,
          });
          const completed = new Set<string>();
          registry.onEvent(({ backend, notification }) => {
            if (backend === "codex" && notification.method === "turn/completed") {
              completed.add(notification.params.threadId);
            }
          });

          try {
            const [turnA, turnB] = await Promise.all([
              registry.startTurn({ backend: "codex", threadId: threadA, input: [{ type: "text", text: "A1" }] }),
              registry.startTurn({ backend: "codex", threadId: threadB, input: [{ type: "text", text: "B1" }] }),
            ]);
            armed = true;

            const pending: Promise<unknown>[] = [];
            if (scenario.extraListDuringRun) {
              pending.push(registry.listThreads({ backend: "codex", forceRefresh: true }));
            }

            const order = scenario.completeBFirst
              ? [[threadB, turnB.turnId], [threadA, turnA.turnId]] as const
              : [[threadA, turnA.turnId], [threadB, turnB.turnId]] as const;
            for (const [tid, turnId] of order) {
              pending.push((async () => {
                await s.schedule(Promise.resolve(), `complete:${tid}`);
                status.set(tid, "idle");
                if (scenario.emitIdleStatus) {
                  await codexClient.emit({
                    method: "thread/status/changed",
                    params: { threadId: tid, status: { type: "idle" } },
                  });
                }
                await codexClient.emit({
                  method: "turn/completed",
                  params: {
                    threadId: tid,
                    turnId,
                    turn: { id: turnId, status: "completed", output: [] },
                  },
                });
              })());
            }

            const allDone = Promise.all(pending).then(() => true);
            let done = false;
            void allDone.then(() => { done = true; });
            let guard = 0;
            while ((!done || s.count() > 0) && guard < 200) {
              guard += 1;
              if (s.count() > 0) await s.waitOne();
              else await new Promise<void>((resolve) => setTimeout(resolve, 0));
            }
            await allDone;

            expect(completed.has(threadA)).toBe(true);
            expect(completed.has(threadB)).toBe(true);
            expect(registry.isThreadTurnOccupied({ backend: "codex", threadId: threadA })).toBe(false);
            expect(registry.isThreadTurnOccupied({ backend: "codex", threadId: threadB })).toBe(false);

            inFollowUp = true;
            await expect(
              registry.startTurn({ backend: "codex", threadId: threadA, input: [{ type: "text", text: "A2" }] }),
            ).resolves.toMatchObject({ backend: "codex", threadId: threadA });
            await expect(
              registry.startTurn({ backend: "codex", threadId: threadB, input: [{ type: "text", text: "B2" }] }),
            ).resolves.toMatchObject({ backend: "codex", threadId: threadB });
          } finally {
            closing = true;
            while (s.count() > 0) await s.waitOne();
            await registry.close();
          }
        },
      ),
      { numRuns: RUNS },
    );
  });
});
