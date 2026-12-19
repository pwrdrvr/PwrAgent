import fc from "fast-check";
import { expect, it } from "vitest";
import { ScriptObjectQueue } from "@pwragent/owner-core/script-services";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it("linearizes each key in admission order through failures while unrelated keys can finish", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    key: fc.constantFrom("a", "b", "c"), fail: fc.boolean(),
  }), { maxLength: 12 }), async (scheduler, suffix) => {
    const queue = new ScriptObjectQueue();
    const active = new Set<string>();
    const trace = [
      { key: "a", fail: true }, { key: "a", fail: false }, { key: "b", fail: false },
      { key: "a", fail: false }, ...suffix,
    ];
    const ledger: string[] = [];
    const expected = trace.map(({ key, fail }) => {
      if (fail) return -1;
      ledger.push(key);
      return ledger.filter(k => k === key).length;
    });
    const committed = new Map<string, number>();
    let overlap = false;
    const calls = trace.map(({ key, fail }) => queue.run("scope", key, async () => {
      if (active.has(key)) overlap = true;
      active.add(key);
      try {
        const prior = committed.get(key) ?? 0;
        await scheduler.schedule(Promise.resolve(), "QuickJS reply " + key);
        if (fail) throw new Error("simulated failure");
        await scheduler.schedule(Promise.resolve(), "authorize " + key);
        committed.set(key, prior + 1);
        return prior + 1;
      } finally {
        active.delete(key);
      }
    }).catch(() => -1));
    expect(active).toEqual(new Set(trace.map(item => item.key)));
    let done = false;
    const results = Promise.all(calls).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    expect(overlap).toBe(false);
    expect(await results).toEqual(expected);
    expect(active.size).toBe(0);
  }), { numRuns: dstRunCount(12) });
});
