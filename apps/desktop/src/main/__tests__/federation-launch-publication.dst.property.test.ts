import fc from "fast-check";
import { expect, it } from "vitest";
import { CreatedThreadPublication, mountCreatedThreadOnTurnViewers, TurnInputViewers } from "../federation/turn-input-viewers";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const turn = { backend: "codex", threadId: "parent", turnId: "turn" } as const;
const created = { backend: "codex", threadId: "child", instanceId: "child-owner", instanceLabel: "Owner" } as const;

async function replayMounts(scheduler: fc.Scheduler, viewerCount: number, deliveries: number, loseResponse: boolean) {
  const publication = new CreatedThreadPublication();
  const viewers = new TurnInputViewers();
  const accept = (viewer: string) => viewers.accepted(viewer, turn, { kind: "turn", turnId: turn.turnId });
  for (let i = 0; i < viewerCount; i++) accept(`viewer-${i}`);
  let offline = true;
  const attempts: string[] = [];
  const inserted = new Set<string>();
  const mount = async (viewer: string) => {
    attempts.push(viewer);
    await scheduler.schedule(Promise.resolve(), viewer);
    if (offline && viewer === "viewer-0" && !loseResponse) throw new Error("Disconnected");
    inserted.add(viewer);
    if (offline && viewer === "viewer-0") throw new Error("Reply lost after acceptance");
    return { mounted: true };
  };
  const publish = () => mountCreatedThreadOnTurnViewers({ viewers, turn, created, localInstanceId: "source", publication, mount });
  let initialDone = false;
  const initial = Promise.all(Array.from({ length: deliveries }, publish)).then(() => { initialDone = true; });
  await drainSchedulerUntil(scheduler, () => initialDone, 2_000);
  await initial;
  const beforeReconnect = attempts.length;
  // Redelivery after reconnect still re-evaluates the turn's admitted viewers.
  offline = false;
  accept("late-viewer");
  let done = false;
  const replay = Promise.all([publish(), publish()]).then(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done, 2_000);
  await replay;
  return { beforeReconnect, afterReconnect: attempts.length, mounts: inserted.size,
    retryAttempts: attempts.filter((entry) => entry === "viewer-0").length };
}

it.each([false, true])("publishes only missing mounts after a peer reconnects (lost response=%s)", async (loseResponse) => {
  expect(await replayMounts(fc.schedulerFor(Array.from({ length: 24 }, (_, index) => index + 1)), 3, 4, loseResponse)).toEqual({
    beforeReconnect: 3, afterReconnect: 5, mounts: 4, retryAttempts: 2,
  });
});

it("bounds mount RPCs by eligible viewers plus uncertain attempts over concurrent deliveries", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 8 }), fc.integer({ min: 2, max: 8 }), fc.boolean(),
    async (scheduler, viewerCount, deliveries, loseResponse) => {
      expect(await replayMounts(scheduler, viewerCount, deliveries, loseResponse)).toEqual({
        beforeReconnect: viewerCount, afterReconnect: viewerCount + 2, mounts: viewerCount + 1, retryAttempts: 2,
      });
    }), { numRuns: dstRunCount(10) });
});

it.each([[8, 8], [16, 8], [8, 16], [16, 16], [32, 32]])(
  "mount RPCs scale with %i viewers across %i deliveries",
  async (viewerCount, deliveries) => {
    const viewers = new TurnInputViewers();
    for (let i = 0; i < viewerCount; i++) viewers.accepted(`viewer-${i}`, turn, { kind: "turn", turnId: turn.turnId });
    for (const publication of [undefined, new CreatedThreadPublication()]) {
      let mountCalls = 0;
      const mount = async () => { mountCalls += 1; };
      await Promise.all(Array.from({ length: deliveries }, () => mountCreatedThreadOnTurnViewers({
        viewers, turn, created, localInstanceId: "source", publication, mount,
      })));
      expect(mountCalls).toBe(publication ? viewerCount : viewerCount * deliveries);
    }
  },
);
