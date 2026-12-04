import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

// Raise MBT_RUNS locally to search; CI stays within the property budget.
const RUNS = Number(process.env.MBT_RUNS ?? 12);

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
    initializeResult: { methods: ["turn/start"] },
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
  let onCompletedDelivered!: () => void;
  const completedDelivered = new Promise<void>((resolve) => { onCompletedDelivered = resolve; });
  registry.onEvent(({ backend, notification }) => {
    if (backend === "codex" && notification.method === "turn/completed" && notification.params.threadId === threadId) {
      const turnId = notification.params.turnId ?? (notification.params.turn as { id?: string } | undefined)?.id ?? "";
      completedTurns.push(turnId);
      if (completedTurns.length === 1) onCompletedDelivered();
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

    // Promise 1: after turn 1 start resolved and turn/completed was delivered,
    // starting turn 2 on the same thread must not throw ThreadAlreadyActiveError.
    let turn2Settled = false;
    const turn2Start = registry.startTurn({
      backend: "codex",
      threadId,
      input: [{ type: "text", text: "second turn" }],
    });
    void turn2Start.then(() => { turn2Settled = true; }, () => { turn2Settled = true; });
    await drainUntil(() => turn2Settled);
    await expect(turn2Start).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });

    // Promise 2: a stale idle status from turn 1 finishing after turn 2 starts
    // must not clear turn 2's active ownership.
    releaseDelayedIdleStatus?.();
    await drainUntil(() => emitsSettled);
    await allEmits;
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

describe("Codex consecutive turn readiness", () => {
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
    });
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
    });
  });

  it("keeps consecutive Codex turns ready across concurrent notification interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArbitrary, fc.scheduler(), async (scenario, scheduler) => {
        await runConsecutiveCodexTurnScenario(scenario, scheduler);
      }),
      { numRuns: RUNS },
    );
  });
});
