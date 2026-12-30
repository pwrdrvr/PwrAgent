import fc from "fast-check";
import { expect, it } from "vitest";
import { startFactoryInventoryScheduler } from "../factory/factory-inventory-scheduler";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it("records only completed checks, isolates failures and fences an in-flight stop", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (s, interrupt) => {
    const clock = createSimulatedClock();
    const results = new Map<string, string>();
    const projects = ["failed", "partial", "ok", "paused", "stop"];
    const scheduler = startFactoryInventoryScheduler({
      leaseHeld: () => true,
      list: () => s.schedule(Promise.resolve(projects.map(key => ({ key, label: key, path: key, tracked: true })))),
      mode: key => s.schedule(Promise.resolve(key === "paused" ? "off" as const : "observe" as const)),
      sync: async ({ key }) => {
        await s.schedule(Promise.resolve());
        if (key === "failed") throw new Error("private");
        if (key === "stop" && interrupt) scheduler.stop();
        return key === "partial" ? "unknown" as const : "clear" as const;
      },
      beginCheck: (key: string) => (state: string) => { results.set(key, state); },
      failed: () => {},
    });
    try {
      let done = false;
      const tick = scheduler.tick().finally(() => { done = true; });
      await drainSchedulerUntil(s, () => done);
      await tick;
      expect(Object.fromEntries(results)).toEqual({
        failed: "failed", partial: "unknown", ok: "clear", paused: "paused",
        stop: interrupt ? "not_checking" : "clear",
      });
    } finally {
      scheduler.stop();
      clock.restore();
    }
  }), { numRuns: dstRunCount(8) });
});
