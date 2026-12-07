import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerNotification,
  AppServerThreadReplay,
  AppServerThreadStatus,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createDeferred, createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

// Raise MBT_RUNS locally to widen the search; CI runs five generated interleavings.
const RUNS = Number(process.env.MBT_RUNS ?? 5);

type ProviderScenario = {
  includeItemCompleted: boolean;
  statusIdleBeforeCompleted: boolean;
  statusActiveAfterTurnStarted: boolean;
  delayActiveStatusBeforeEmit: boolean;
  delayIdleStatusBeforeEmit: boolean;
};

const providerScenario: fc.Arbitrary<ProviderScenario> = fc.record({
  includeItemCompleted: fc.boolean(),
  statusIdleBeforeCompleted: fc.boolean(),
  statusActiveAfterTurnStarted: fc.boolean(),
  delayActiveStatusBeforeEmit: fc.boolean(),
  delayIdleStatusBeforeEmit: fc.boolean(),
});

async function runScenario(
  scenario: ProviderScenario,
  s: fc.Scheduler,
): Promise<void> {
  const threadId = "thread-1";
  let turnNumber = 0;
  let inFollowUp = false;
  let closing = false;
  let providerStatus: AppServerThreadStatus = "idle";
  let completedTurnId: string | undefined;

  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "turn/start", "thread/read"] },
    threads: [{ id: threadId, source: "codex", linkedDirectories: [], title: "Fixture", titleSource: "derived" }],
  });

  const pendingNotifications: Promise<void>[] = [];
  const fireNotification = (notification: AppServerNotification) => {
    // Provider notifications from JsonRpcConnection run concurrently without awaiting prior deliveries.
    pendingNotifications.push(codexClient.emit(notification));
  };

  Object.assign(codexClient, {
    startTurn: async (params: { threadId: string }) => {
      turnNumber += 1;
      const turnId = `turn-${turnNumber}`;
      if (turnNumber === 1) {
        providerStatus = "active";
        const emitActive = () => {
          fireNotification({
            method: "thread/status/changed",
            params: { threadId: params.threadId, status: { type: "active" } },
          });
        };
        const emitStarted = () => {
          fireNotification({
            method: "turn/started",
            params: {
              threadId: params.threadId,
              turnId,
              turn: { id: turnId, status: "in_progress" },
            },
          });
        };
        const emitItem = () => {
          fireNotification({
            method: "item/completed",
            params: {
              threadId: params.threadId,
              turnId,
              item: { id: `msg-${turnNumber}`, type: "agentMessage", text: "OK" },
            },
          });
        };
        const emitIdle = () => {
          providerStatus = "idle";
          fireNotification({
            method: "thread/status/changed",
            params: { threadId: params.threadId, status: { type: "idle" } },
          });
        };
        const emitCompleted = () => {
          completedTurnId = turnId;
          fireNotification({
            method: "turn/completed",
            params: {
              threadId: params.threadId,
              turnId,
              turn: { id: turnId, status: "completed", completedAt: Date.now(), output: [] },
            },
          });
        };

        const steps: Array<[string, () => void]> = [];
        if (scenario.statusActiveAfterTurnStarted) {
          steps.push(["turn/started", emitStarted], ["status:active", emitActive]);
        } else {
          steps.push(["status:active", emitActive], ["turn/started", emitStarted]);
        }
        if (scenario.includeItemCompleted) steps.push(["item/completed", emitItem]);
        if (scenario.statusIdleBeforeCompleted) {
          steps.push(["status:idle", emitIdle], ["turn/completed", emitCompleted]);
        } else {
          steps.push(["turn/completed", emitCompleted], ["status:idle", emitIdle]);
        }

        void (async () => {
          for (const [label, step] of steps) {
            await s.schedule(Promise.resolve(), `provider:${label}`);
            step();
          }
        })();

        await s.schedule(Promise.resolve(), "rpc:turn/start");
      }
      return { threadId: params.threadId, turnId };
    },
    readThread: async (): Promise<AppServerThreadReplay> => {
      const snapshotStatus = providerStatus;
      const snapshotCompleted = completedTurnId;
      if (!closing && !inFollowUp && turnNumber <= 1) {
        await s.schedule(Promise.resolve(), "rpc:thread/read");
      }
      return {
        threadStatus: snapshotStatus,
        entries: snapshotCompleted
          ? [{
              id: "entry-1",
              type: "message",
              role: "assistant",
              text: "OK",
              turn: { id: snapshotCompleted, status: "completed" },
            }]
          : [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      };
    },
  });

  const overlayStore = createOverlayStoreMock();
  const baseGetOverlay = overlayStore.getThreadOverlayState.bind(overlayStore);
  overlayStore.getThreadOverlayState = async (identity) => {
    const result = await baseGetOverlay(identity);
    if (!closing && !inFollowUp && turnNumber <= 1) {
      await s.schedule(Promise.resolve(), "store:getThreadOverlayState");
    }
    return result;
  };

  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore,
    messagingStore: null,
  });

  if (scenario.delayActiveStatusBeforeEmit || scenario.delayIdleStatusBeforeEmit) {
    const modules = registryModules(registry);
    const original = modules.headlessAutomation.emitHeadlessAutomationLifecycle.bind(modules.headlessAutomation);
    modules.headlessAutomation.emitHeadlessAutomationLifecycle = async (backend, notification) => {
      if (!closing && !inFollowUp && notification.method === "thread/status/changed") {
        const statusType = (notification.params.status as { type?: string })?.type;
        if (
          (scenario.delayActiveStatusBeforeEmit && statusType === "active")
          || (scenario.delayIdleStatusBeforeEmit && statusType === "idle")
        ) {
          await s.schedule(Promise.resolve(), `hook:status-${statusType}-headless`);
        }
      }
      return await original(backend, notification);
    };
  }

  let turn1Completed = false;
  registry.onEvent(({ backend, notification }) => {
    if (backend === "codex" && notification.method === "turn/completed"
      && notification.params.threadId === threadId) {
      turn1Completed = true;
    }
  });

  try {
    let start1Done = false;
    const start1 = registry.startTurn({
      backend: "codex",
      threadId,
      input: [{ type: "text", text: "first" }],
    }).then(() => {
      start1Done = true;
    });

    let guard = 0;
    while ((!start1Done || !turn1Completed) && guard < 200) {
      guard += 1;
      if (s.count() > 0) {
        await s.waitOne();
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    await start1;
    expect(turn1Completed).toBe(true);

    // Promise: once startTurn resolved and turn/completed was delivered, a
    // follow-up startTurn is admitted and stays active even as earlier turn-1
    // status deliveries finish draining.
    inFollowUp = true;
    const start2 = registry.startTurn({
      backend: "codex",
      threadId,
      input: [{ type: "text", text: "follow-up" }],
    });

    while (s.count() > 0) {
      await s.waitOne();
    }
    await expect(start2).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });
    await Promise.allSettled(pendingNotifications);
    // Turn 2 has not completed yet; stale turn-1 status:idle must not clear turn 2.
    expect(registryModules(registry).turnState.hasActiveTurn(threadId)).toBe(true);
  } finally {
    closing = true;
    while (s.count() > 0) {
      await s.waitOne();
    }
    await registry.close();
  }
}

describe("Codex turn completion follow-up admission", () => {
  it("ignores a delayed turn-1 status:active delivery that finishes after turn/completed", async () => {
    const threadId = "thread-1";
    let turnNumber = 0;
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      threads: [{ id: threadId, source: "codex", linkedDirectories: [], title: "Fixture", titleSource: "derived" }],
    });
    Object.assign(codexClient, {
      startTurn: async (params: { threadId: string }) => {
        turnNumber += 1;
        return { threadId: params.threadId, turnId: `turn-${turnNumber}` };
      },
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
      messagingStore: null,
    });
    const activeStatusGate = createDeferred<void>();
    const activeStatusEntered = createDeferred<void>();
    const modules = registryModules(registry);
    const original = modules.headlessAutomation.emitHeadlessAutomationLifecycle.bind(modules.headlessAutomation);
    modules.headlessAutomation.emitHeadlessAutomationLifecycle = async (backend, notification) => {
      if (notification.method === "thread/status/changed"
        && (notification.params.status as { type?: string })?.type === "active") {
        activeStatusEntered.resolve();
        await activeStatusGate.promise;
      }
      return await original(backend, notification);
    };

    try {
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "first" }] });
      const activeDelivery = codexClient.emit({
        method: "thread/status/changed",
        params: { threadId, status: { type: "active" } },
      });
      await activeStatusEntered.promise;
      await codexClient.emit({
        method: "turn/started",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "in_progress" } },
      });
      await codexClient.emit({
        method: "thread/status/changed",
        params: { threadId, status: { type: "idle" } },
      });
      await codexClient.emit({
        method: "turn/completed",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", completedAt: Date.now(), output: [] } },
      });
      // Release the earlier status:active delivery after turn/completed has settled.
      activeStatusGate.resolve();
      await activeDelivery;

      await expect(
        registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "follow-up" }] }),
      ).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });
    } finally {
      await registry.close();
    }
  });

  it("ignores a delayed turn-1 status:idle delivery that finishes after turn 2 starts", async () => {
    const threadId = "thread-1";
    let turnNumber = 0;
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      threads: [{ id: threadId, source: "codex", linkedDirectories: [], title: "Fixture", titleSource: "derived" }],
    });
    Object.assign(codexClient, {
      startTurn: async (params: { threadId: string }) => {
        turnNumber += 1;
        return { threadId: params.threadId, turnId: `turn-${turnNumber}` };
      },
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
      messagingStore: null,
    });
    const idleStatusGate = createDeferred<void>();
    const idleStatusEntered = createDeferred<void>();
    const modules = registryModules(registry);
    const original = modules.headlessAutomation.emitHeadlessAutomationLifecycle.bind(modules.headlessAutomation);
    modules.headlessAutomation.emitHeadlessAutomationLifecycle = async (backend, notification) => {
      if (notification.method === "thread/status/changed"
        && (notification.params.status as { type?: string })?.type === "idle") {
        idleStatusEntered.resolve();
        await idleStatusGate.promise;
      }
      return await original(backend, notification);
    };

    try {
      await registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "first" }] });
      await codexClient.emit({
        method: "thread/status/changed",
        params: { threadId, status: { type: "active" } },
      });
      await codexClient.emit({
        method: "turn/started",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "in_progress" } },
      });
      const idleDelivery = codexClient.emit({
        method: "thread/status/changed",
        params: { threadId, status: { type: "idle" } },
      });
      await idleStatusEntered.promise;
      await codexClient.emit({
        method: "turn/completed",
        params: { threadId, turnId: "turn-1", turn: { id: "turn-1", status: "completed", completedAt: Date.now(), output: [] } },
      });

      // Turn 2 starts right after turn/completed while turn 1's status:idle is still in flight.
      await expect(
        registry.startTurn({ backend: "codex", threadId, input: [{ type: "text", text: "follow-up" }] }),
      ).resolves.toMatchObject({ backend: "codex", threadId, turnId: "turn-2" });

      // Releasing turn 1's stale status:idle must not clear turn 2's active ownership.
      idleStatusGate.resolve();
      await idleDelivery;
      expect(modules.turnState.hasActiveTurn(threadId)).toBe(true);
    } finally {
      await registry.close();
    }
  });

  it("admits a follow-up turn across generated provider notification interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(providerScenario, fc.scheduler(), runScenario),
      { numRuns: RUNS },
    );
  });
});
