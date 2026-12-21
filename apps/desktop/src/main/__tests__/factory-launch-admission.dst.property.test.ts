import fc from "fast-check";
import { expect, it } from "vitest";
import { createFactoryAutomaticScheduler, FactoryLaunchHeld } from "../factory-automatic-scheduler";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// Only the wall clock moves. A hold saved before discovery may become active
// again between any two awaits, without changing the stored run or its revision.
async function replayClock(scheduler: fc.Scheduler, deltas: number[]) {
  const clock = createSimulatedClock(100);
  const { ports, item, identity, setup, errors } = automaticFixture();
  const until = 90;
  const effects: number[] = [];
  const claims: number[] = [];
  const leaf = <T>(value: T, label: string) => scheduler.schedule(Promise.resolve(value), label);
  ports.now = clock.now;
  expect(ports.store.compareAndSet(undefined, {
    ...identity, workflowId: "pr-late", heldUntil: until, updatedAt: 1, done: [], resumedGates: [],
  })).toBe(true);
  const save = ports.store.compareAndSet;
  ports.store.compareAndSet = (previous, next) => {
    const changed = save(previous, next);
    if (changed && !previous?.running && next.running) claims.push(clock.now());
    return changed;
  };
  ports.discover = () => leaf([item()], "inventory");
  ports.owner.readSetup = () => leaf(structuredClone(setup), "setup");
  ports.confirm = () => leaf(undefined, "confirm");
  ports.owner.advance = async (input) => {
    await leaf(undefined, "prepare dispatch");
    try {
      await input.authorize();
    } catch (error) {
      if (!(error instanceof FactoryLaunchHeld) || clock.now() >= until) throw error;
      return { status: "deferred", reason: error.message };
    }
    effects.push(clock.now());
    await leaf(undefined, "accepted");
    return { status: "running", turnId: "accepted" };
  };
  const owner = createFactoryAutomaticScheduler(ports);
  try {
    owner.request();
    const changes = (async () => {
      for (const delta of deltas) {
        await leaf(undefined, "clock " + delta);
        clock.jump(delta);
      }
    })();
    let done = false;
    const work = Promise.all([owner.drain(), changes]).finally(() => { done = true; });
    await Promise.resolve(); // Let the coalesced sweep enqueue its first inventory read.
    await drainSchedulerUntil(scheduler, () => done);
    await work;
    expect(scheduler.count()).toBe(0);
    expect(errors).toEqual([]);
    expect(item().run?.failed).toBeUndefined();
    expect(claims.filter((time) => time < until)).toEqual([]);
    expect(effects.filter((time) => time < until)).toEqual([]);
    if (deltas.every((delta) => delta >= 0)) expect(effects).toHaveLength(1);
  } finally {
    owner.dispose();
    clock.restore();
  }
}

it("respects the live hold deadline across setup and dispatch", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom(-20, 5, 20), {
    minLength: 1, maxLength: 6, size: "max",
  }), replayClock), { numRuns: dstRunCount(8) });
});

it("admits one effect when the clock moves forward", () =>
  replayClock(fc.schedulerFor([2, 3, 4, 5, 6, 1, 7, 8]), [20]));

// Task 1 is the clock correction. Tasks 2–4 admit the claim and 5–7
// prepare and authorize the effect. A held run must stop at either fence.
it("does not claim after the clock moves back during setup", () =>
  replayClock(fc.schedulerFor([2, 1, 3, 4, 5, 6, 7, 8]), [-20]));

it("does not dispatch after the clock moves back during final confirmation", () =>
  replayClock(fc.schedulerFor([2, 3, 4, 5, 6, 1, 7, 8]), [-20]));
