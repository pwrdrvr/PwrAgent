import fc from "fast-check";
import { expect, it } from "vitest";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

async function replay(moves: boolean[], scheduler?: fc.Scheduler) {
  const { ports, events, git, errors, item, checkout } = automaticFixture("ask");
  const clock = createSimulatedClock();
  ports.now = clock.now;
  let equivalent = true;
  let paid = 0;
  let expected = 2;
  const boundary = async () => scheduler?.schedule(Promise.resolve());
  const advance = ports.owner.advance;
  ports.owner.advance = async input => {
    await boundary();
    if (input.step.kind === "prompt" || input.step.kind === "review") paid++;
    return advance(input);
  };
  ports.owner.reuse = async () => {
    await boundary();
    return equivalent;
  };
  const owner = createFactoryAutomaticScheduler(ports);
  async function observe() {
    owner.request();
    let done = false;
    const work = owner.drain().then(() => { done = true; });
    if (scheduler) {
      const duplicate = scheduler.schedule(Promise.resolve()).then(() => owner.request());
      await drainSchedulerUntil(scheduler, () => done && !scheduler.count());
      await duplicate;
      await drainSchedulerUntil(scheduler, () => !scheduler.count());
    }
    await work;
  }
  try {
    await observe();
    for (const [index, changed] of moves.entries()) {
      git.baseTipCommit = (index + 1).toString(16).padStart(40, "0");
      equivalent = !changed;
      if (changed) {
        checkout.headOid = (index + 101).toString(16).padStart(40, "0");
        expected += 2;
      }
      clock.advance(1);
      await observe();
      expect(item().run?.done.every(row => row.baseOid === git.baseTipCommit && row.headOid === checkout.headOid)).toBe(true);
    }
    expect(errors).toEqual([]);
    expect(events.filter(input => input.step.kind === "verify")).toHaveLength(moves.length + 1);
    if (!scheduler && process.env.MBT_RUNS) console.log({ moves: moves.length, paid });
    expect(paid).toBe(expected);
  } finally {
    owner.dispose();
    clock.restore();
  }
}

it.each([4, 8, 16])("does not repurchase review or audits across %i unrelated base advances", n =>
  replay(Array<boolean>(n).fill(false)));

it("charges once per substantive change across duplicate observations", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
    (scheduler, moves) => replay(moves, scheduler)), { numRuns: dstRunCount(5) });
});
