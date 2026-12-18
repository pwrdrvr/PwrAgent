import fc from "fast-check";
import { expect, it } from "vitest";
import { CiReadCache } from "../scripts/ci-read-cache";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it("bounds concurrent reads by fresh scopes, even when an expired failure lands after its replacement", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom(10, 20, 40), fc.constantFrom(1, 2, 4),
    fc.constantFrom(-1, 300_000, 300_001), async (scheduler, fanout, scopes, jump) => {
      const clock = createSimulatedClock();
      try {
        const cache = new CiReadCache(clock.now);
        let loads = 0;
        const wave = (fail: boolean) => Promise.allSettled(Array.from({ length: fanout }, (_, i) => {
          const scope = String(i % scopes);
          return cache.reader("list_ci_runs", { repository: "example", branch: "main" }, scope)!(async () => {
            loads++;
            await scheduler.schedule(Promise.resolve(), "list " + scope);
            if (fail) throw Error("offline");
            return scope;
          });
        }));
        const old = wave(true);
        clock.jump(jump);
        const fresh = wave(false);
        let done = false;
        void Promise.all([old, fresh]).then(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        expect((await old).every(row => row.status === "rejected")).toBe(true);
        const expected = Array.from({ length: fanout }, (_, i) => ({ status: "fulfilled", value: String(i % scopes) }));
        expect(await fresh).toEqual(expected);
        clock.advance(299_999);
        expect(loads).toBe(2 * scopes);
        const warm = cache.reader("list_ci_runs", { repository: "example", branch: "main" }, "0")!;
        expect(await warm(async () => "unexpected miss")).toBe("0");
      } finally {
        clock.restore();
      }
    }), { numRuns: dstRunCount(12) });
});

it("serializes cursor commits, releases failed classifiers and skips cancelled followers without blocking another scope", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, failFirst) => {
    const cache = new CiReadCache();
    const cancelled = new AbortController();
    const signal = new AbortController().signal;
    const charged: string[] = [];
    const verdicts = new Set<string>();
    const classify = (scope: string, abort = signal, fail = false) => cache.classify(scope, abort, async () => {
      await scheduler.schedule(Promise.resolve(), "read " + scope);
      if (verdicts.has(scope)) return "hit";
      charged.push(scope);
      await scheduler.schedule(Promise.resolve(), "classify " + scope);
      if (fail) throw Error("offline");
      verdicts.add(scope);
      return "fresh";
    }, {});
    const wave = Promise.allSettled([
      classify("a", signal, failFirst), classify("a", cancelled.signal), classify("b"), classify("a"), classify("a"),
    ]);
    cancelled.abort();
    let done = false;
    void wave.then(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    expect((await wave).map(row => row.status === "fulfilled" ? row.value : "failed"))
      .toEqual([failFirst ? "failed" : "fresh", "failed", "fresh", failFirst ? "fresh" : "hit", "hit"]);
    expect(charged.sort()).toEqual(failFirst ? ["a", "a", "b"] : ["a", "b"]);
  }), { numRuns: dstRunCount(12) });
});

it("fits six distinct signatures under the 120s step deadline even with 22s classifiers", async () => {
  const cache = new CiReadCache();
  const signal = new AbortController().signal;
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
  const started: number[] = [];
  let elapsed = 0;
  const runs = gates.map((gate, index) => cache.classify("same agent and project", signal, async () => {
    started.push(index);
    await gate.promise;
    return elapsed;
  }, { evidence: { current: { signatures: [{ job: String(index) }] } } }));
  // Complete one wave per 22 simulated seconds. A project-wide queue
  // admits just one item per wave and misses the sixth deadline.
  for (let i = 0; i < gates.length; i++) {
    await Promise.resolve();
    elapsed += 22_000;
    const admitted = started.splice(0);
    for (const index of admitted) gates[index]!.resolve();
    await Promise.all(admitted.map(index => runs[index]));
  }
  const end = await Promise.all(runs);
  expect(Math.max(...end)).toBeLessThan(120_000);
  expect(new Set(end).size).toBe(1);
});
