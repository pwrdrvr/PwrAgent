import fc from "fast-check";
import { expect, it } from "vitest";
import { FactoryReads } from "../apps/ios/factory-reads";

// An owner can disappear and reappear over the very same gateway socket.
// Schedule responses independently from the next grant or dashboard tick.
it("publishes only the current owner generation, with no extra reads on ticks", async () => {
  const op = fc.record({ owner: fc.integer({ min: 0, max: 4 }), event: fc.constantFrom("replace", "drop", "tick", "deny", "complete") });
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(op, { minLength: 4, maxLength: 30, size: "max" }), async (scheduler, steps) => {
    const live = new Map(), started = new Set();
    let active = 0, generation = 0, calls = 0;
    const check = () => {
      for (let id = 0; id < 5; id++) {
        const result = reads.get(id);
        if (result) expect(result.rows).toEqual([live.get(id)?.generation]);
      }
    };
    const reads = new FactoryReads(() => {});
    for (const { owner: id, event } of steps) {
      if (event === "complete" && scheduler.count()) await scheduler.waitOne();
      if (event === "drop") live.delete(id);
      if (event === "replace" || event === "deny") {
        const token = ++generation;
        live.set(id, { id, link: {}, generation: token, denied: event === "deny", async read() {
          started.add(token);
          calls++;
          active++;
          await scheduler.schedule(Promise.resolve(), "read " + token);
          active--;
          if (event === "deny") throw Error("Access denied");
          return { rows: [token], total: 1 };
        } });
      }
      reads.follow([...live.values()]);
      check();
      expect(active).toBeLessThanOrEqual(3);
    }
    // Completing a leaf can start a queued owner in a later continuation.
    do {
      while (scheduler.count()) await scheduler.waitOne();
      await new Promise(resolve => setImmediate(resolve));
    } while (scheduler.count());
    check();
    expect(calls).toEqual(started.size);
    for (const entry of live.values()) {
      expect(reads.get(entry.id)?.rows).toEqual(entry.denied ? undefined : [entry.generation]);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 12) });
});

it("cancels three obsolete reads so the replacement can run without exceeding the limit", async () => {
  const reads = new FactoryReads(() => {});
  const starts = [], aborted = [];
  const routes = [1, 2, 3, 4].map(id => ({ id, link: {}, read(signal) {
    starts.push(id);
    if (id === 4) return Promise.resolve({ rows: [id], total: 1 });
    return new Promise((_, reject) => signal?.addEventListener("abort", () => {
      aborted.push(id);
      reject(Error("Cancelled"));
    }));
  } }));
  reads.follow(routes);
  expect(starts).toEqual([1, 2, 3]);
  reads.follow(routes.slice(3));
  expect(aborted).toEqual([1, 2, 3]);
  await new Promise(resolve => setImmediate(resolve));
  expect(reads.get(4)?.rows).toEqual([4]);
});

it("selects only the requested pairing or the original automatic gateway in pairing order", async () => {
  const { callComputer } = await import("../apps/ios/preferences");
  const candidate = fc.record({ connected: fc.boolean(), voice: fc.boolean(), carries: fc.nat(8) });
  fc.assert(fc.property(fc.array(candidate, { maxLength: 32 }), fc.nat(32), (input, choice) => {
    const paired = input.map((item, i) => ({ ...item, id: String(i) }));
    const live = paired.filter(item => item.connected);
    const able = live.filter(item => item.voice);
    const [expected] = (able.length ? able : live.length ? live : paired).toSorted((a, b) => b.carries - a.carries);
    expect(callComputer(paired)).toBe(expected);
    expect(callComputer(paired, String(choice))).toBe(paired[choice]);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 50) });
});
