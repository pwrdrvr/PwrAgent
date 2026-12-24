import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareFactoryWorkHolders, type FactoryWorkHolder } from "@pwragent/shared/factory-dispatch";
import { createFactoryWorkHolders, type FactoryWorkHolderStore } from "../factory-work-holders";

const REPO = "github.com/acme/widget";
const LAST = "last";

function memoryStore(): FactoryWorkHolderStore {
  const kept = new Map<string, FactoryWorkHolder>();
  return {
    read: (_repositoryKey, workItemKey) => kept.get(workItemKey),
    list: (_repositoryKey, limit) => [...kept.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt).slice(0, limit),
    merge(holders) {
      for (const holder of holders) {
        const known = kept.get(holder.workItemKey);
        if (!known || compareFactoryWorkHolders(holder, known) > 0) kept.set(holder.workItemKey, holder);
      }
    },
  };
}

type Fate = "delivered" | "reply lost" | "request lost" | "not ready";
type Step =
  | { kind: "claim"; item: string; host: string }
  | { kind: "offer" }
  | { kind: "settle" };

/**
 * A coordinator and one other machine over a link that answers in any order.
 * Each request has its own fate, and `scheduler` decides when each answer arrives.
 */
async function replay(steps: readonly Step[], fates: readonly Fate[], scheduler: fc.Scheduler) {
  const mine = memoryStore();
  const theirs = memoryStore();
  let now = 1;
  let sent = 0;
  let calls = 0;
  let healed = false;
  let inFlight = 0;
  const holders = createFactoryWorkHolders({
    store: mine,
    localId: () => "m4",
    isShared: () => true,
    audience: () => ["m2"],
    async send(_instanceId, _repositoryKey, entries) {
      const fate = healed ? "delivered" : fates[calls] ?? "delivered";
      calls += 1;
      sent += entries.length;
      inFlight += 1;
      try {
        await scheduler.schedule(Promise.resolve(), `request ${calls} ${fate}`);
        if (fate === "request lost") throw new Error("Federation request timed out");
        if (fate === "not ready") return false;
        theirs.merge(structuredClone(entries), now);
        await scheduler.schedule(Promise.resolve(), `answer ${calls}`);
        if (fate === "reply lost") throw new Error("Federation request timed out");
        return true;
      } finally {
        inFlight -= 1;
      }
    },
    placedWork: async () => [],
    now: () => now,
    onError: () => undefined,
  });
  const drain = async () => {
    for (let idle = 0; idle < 3;) {
      if (scheduler.count() > 0) {
        await scheduler.waitOne();
        idle = 0;
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
        idle += 1;
      }
    }
    expect(inFlight).toBe(0);
  };
  const claim = (workItemKey: string, holderInstanceId: string) => {
    now += 1;
    holders.claim({ repositoryKey: REPO, workItemKey, holderInstanceId, refineryEpoch: 1 });
  };
  for (const step of steps) {
    if (step.kind === "claim") claim(step.item, step.host);
    else if (step.kind === "offer") void holders.offer(["m2"], [REPO]);
    else await drain();
  }
  await drain();
  // The link works again. The next entry has to bring everything that was missed.
  healed = true;
  claim(LAST, "m4");
  await drain();
  const known = (store: FactoryWorkHolderStore) => Object.fromEntries(
    store.list(REPO, 500).map((holder) => [holder.workItemKey, holder.holderInstanceId]).sort(),
  );
  expect(known(theirs)).toEqual(known(mine));
  return { calls, sent };
}

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("claim" as const), item: fc.constantFrom("a", "b", "c"), host: fc.constantFrom("m2", "m4", "m5"),
  }) },
  { weight: 1, arbitrary: fc.constant({ kind: "offer" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "settle" as const }) },
);
const fate = fc.constantFrom<Fate>("delivered", "reply lost", "request lost", "not ready");

describe("telling another machine which one holds each item", () => {
  it("sends a missed entry again when an earlier one is answered after it", async () => {
    const mine = memoryStore();
    const theirs = memoryStore();
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };
    let answerFirst = () => {};
    let calls = 0;
    const holders = createFactoryWorkHolders({
      store: mine,
      localId: () => "m4",
      isShared: () => true,
      audience: () => ["m2"],
      async send(_instanceId, _repositoryKey, entries) {
        calls += 1;
        if (calls === 1) await new Promise<void>((resolve) => { answerFirst = resolve; });
        if (calls === 2) throw new Error("Federation request timed out");
        theirs.merge(entries, 0);
        return true;
      },
      placedWork: async () => [],
      now: () => 1,
      onError: () => undefined,
    });
    for (const workItemKey of ["a", "b"]) {
      holders.claim({ repositoryKey: REPO, workItemKey, holderInstanceId: "m5", refineryEpoch: 1 });
      await settle();
    }
    answerFirst();
    await settle();
    holders.claim({ repositoryKey: REPO, workItemKey: LAST, holderInstanceId: "m5", refineryEpoch: 1 });
    await settle();
    expect(theirs.list(REPO, 500).map((holder) => holder.workItemKey).sort()).toEqual(["a", "b", LAST]);
  });

  it("still sends the known holders when the local work cannot be listed", async () => {
    const theirs = memoryStore();
    const errors: unknown[] = [];
    let online = false;
    const holders = createFactoryWorkHolders({
      store: memoryStore(),
      localId: () => "m4",
      isShared: () => true,
      audience: () => ["m2"],
      async send(_instanceId, _repositoryKey, entries) {
        if (!online) throw new Error("Federation request timed out");
        theirs.merge(entries, 0);
        return true;
      },
      placedWork: async () => { throw new Error("git failed"); },
      now: () => 1,
      onError: (_message, error) => { errors.push(error); },
    });
    holders.claim({ repositoryKey: REPO, workItemKey: "a", holderInstanceId: "m5", refineryEpoch: 1 });
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    online = true;
    errors.length = 0;
    await holders.offer(["m2"], [REPO]);
    expect(theirs.list(REPO, 500)).toMatchObject([{ workItemKey: "a", holderInstanceId: "m5" }]);
    expect(errors).toEqual([new Error("git failed")]);
  });

  it("delivers every entry once the link works, in any order of answers and losses", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(step, { minLength: 1, maxLength: 10, size: "max" }), fc.array(fate, { maxLength: 10, size: "max" }), fc.scheduler(),
      async (steps, fates, scheduler) => { await replay(steps, fates, scheduler); },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 40) });
  });

  it("does not list the whole project again for each entry while one answer is outstanding", async () => {
    const steps: Step[] = Array.from({ length: 40 }, (_, index) => ({ kind: "claim", item: `item-${index}`, host: "m5" }));
    const { sent } = await replay(steps, ["not ready"], fc.schedulerFor([1, 2, 3, 4, 5]));
    expect(sent).toBeLessThanOrEqual(3 * 41);
  });
});
