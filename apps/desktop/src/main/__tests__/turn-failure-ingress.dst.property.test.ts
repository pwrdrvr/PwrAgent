import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { BackendClient } from "../app-server/backend-registry-types";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

async function simulate(scheduler?: fc.Scheduler, copies = 1) {
  const clock = createSimulatedClock();
  const target = { backend: "codex" as const, threadId: "child" };
  const client = new MockBackendClient({ initializeResult: { methods: ["turn/start", "thread/read"] } });
  const store = createOverlayStoreMock();
  const step = <T>(task: Promise<T>, label: string) => scheduler ? scheduler.schedule(task, label) : task;
  const getOverlay = store.getThreadOverlayState.bind(store);
  store.getThreadOverlayState = (args) => step(getOverlay(args), "owner read");
  const append = store.appendTurnFailure.bind(store);
  store.appendTurnFailure = async (args) => {
    await step(Promise.resolve(), "persist " + args.failure.turnId);
    return append(args);
  };
  const read = client.readThread.bind(client);
  vi.spyOn(client, "readThread").mockImplementation((args) => step(read(args), "provider read"));
  const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: store, threadTitleGenerationService: null });
  const oldTime = clock.now();
  const completedAt = clock.advance(100);
  const error = { message: "Request refused", codexErrorInfo: "cyberPolicy" };
  const events: string[] = [];
  registry.onEvent(({ notification }) => {
    if (notification.method === "turn/failed") events.push(notification.params.turnId ?? "");
  });
  const notify = async (id: string, time: number) => {
    await step(Promise.resolve(), "terminal " + id);
    await client.emit({ method: "turn/failed", params: {
      threadId: target.threadId, turnId: id, turn: {
        id, completedAt: time, status: "failed", error: id === "new" ? error : { message: "Earlier error" },
      },
    } });
  };
  const notifications: Promise<void>[] = [];
  vi.spyOn(client, "startTurn").mockImplementation(async (params) => {
    if (scheduler) {
      notifications.push(notify("old", oldTime));
      for (let i = 0; i < copies; i++) notifications.push(notify("new", completedAt));
    }
    await step(Promise.resolve(), "turn/start response");
    (params as Parameters<BackendClient["startTurn"]>[0]).onTerminalResult?.({
      threadId: target.threadId, turn: { id: "new", status: "failed", error },
    });
    return { threadId: target.threadId, turnId: "new" };
  });

  async function run() {
    const result = await registry.startTurn({ ...target, input: [{ type: "text", text: "Start" }] });
    if (!scheduler) await notify("old", oldTime);
    await Promise.all(notifications);
    const status = await registry.readThread({ ...target, includeTurns: false });
    const transcript = await registry.readThread({ ...target, includeTurns: true });
    expect({
      events: events.sort(), retry: registryModules(registry).turnState.hasRetry(target.threadId),
      active: registry.getActiveTurnForThread(target)?.turnId,
      dispatch: result.turnError?.category, latest: status.lastError?.turnId,
      transcript: transcript.replay.entries.flatMap((entry) => entry.turn?.error?.turnId ?? []),
    }).toEqual({
      events: ["new", "old"], retry: false, active: undefined, dispatch: "refusal",
      latest: "new", transcript: ["old", "new"],
    });
  }

  try {
    let done = false;
    const task = run();
    void task.then(() => { done = true; }, () => { done = true; });
    if (scheduler) await drainSchedulerUntil(scheduler, () => done);
    await task;
  } finally {
    clock.restore();
    await registry.close();
  }
}

it("keeps a refusal current when a prior turn's failure is delivered last", () => simulate());

it("converges on the latest failure regardless of terminal redelivery and response order", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 0, max: 2 }),
    (scheduler, copies) => simulate(scheduler, copies)), {
    numRuns: dstRunCount(3),
  });
});
