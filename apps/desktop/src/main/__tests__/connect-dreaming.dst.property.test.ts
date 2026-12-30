import fc from "fast-check";
import { expect, it } from "vitest";
import { FactoryReads } from "../../../../../apps/ios/factory-reads";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

// The last live link owns the result, even if its predecessor finishes later.
// The gateway can revoke and restore the same owner on the same socket.
async function replay(scheduler: fc.Scheduler, events: string[]) {
  const clock = createSimulatedClock();
  const wire = new SimulatedEnvelopeQueue<string>();
  const links: object[] = [];
  const reads = new FactoryReads(() => {});
  let epoch = 0, live = false, sent = 0, returned = 0;
  try {
    for (const event of events) wire.enqueue(event);
    for (let i = 0; wire.size; i++) {
      const event = wire.take(i)!;
      if (event === "deliver") {
        if (scheduler.count()) await scheduler.waitOne();
      } else {
        const next = event !== "deny";
        if (live !== next) epoch++;
        live = next;
        clock.jump(i % 2 ? 500 : -1000);
        const version = epoch;
        const link = links[epoch] ??= {};
        reads.follow(live ? [{ id: "A", link, read: async () => {
          sent++;
          await scheduler.schedule(Promise.resolve(), "reply " + version);
          returned++;
          return { rows: [], total: version };
        } }] : []);
      }
      const page = reads.get("A");
      if (page) expect(page.total).toBe(live ? epoch : -1);
    }
    await drainSchedulerUntil(scheduler, () => returned === sent && !scheduler.count());
    expect(reads.get("A")?.total).toBe(live ? epoch : undefined);
    expect(sent).toBeLessThanOrEqual(Math.ceil(epoch / 2));
  } finally {
    clock.restore();
  }
}

it("discards a late reply after access is removed", () =>
  replay(fc.schedulerFor([1]), ["live", "deny"]));

it("fences each lifetime and coalesces repeated dashboard updates", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom("live", "deny", "deliver"), {
    minLength: 3, maxLength: 25, size: "max",
  }), replay), { numRuns: dstRunCount(8) });
});

it("reads once per computer across a burst, with at most three calls in flight", async () => {
  let active = 0, peak = 0, calls = 0;
  const reads = new FactoryReads(() => {});
  const sources = Array.from({ length: 12 }, (_, i) => ({ id: String(i), link: {}, read: async () => {
    calls++;
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { rows: [], total: i };
  } }));
  for (let i = 0; i < 32; i++) {
    reads.follow(sources);
    await Promise.resolve();
  }
  expect(reads.get("11")?.total).toBe(11);
  expect({ calls, peak }).toEqual({ calls: 12, peak: 3 });
});
