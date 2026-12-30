import fc from "fast-check";
import { expect, it } from "vitest";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { FactoryBoardChecks } from "../factory/factory-board-checks";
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

it("retires the previous inventory after discovery fails, then recovers on a fresh check", async () => {
  const checks = new FactoryBoardChecks(() => "lease");
  let fail = false;
  const key = "directory:/local";
  const scheduler = startFactoryInventoryScheduler({
    leaseHeld: () => true,
    list: async () => {
      if (fail) throw new Error("unavailable");
      return [{ key, label: "Local", path: "/local", tracked: true }];
    },
    mode: async () => "observe",
    sync: async () => "clear",
    beginCheck: project => checks.begin(project, "inventory", 100),
    discoveryFailed: () => checks.invalidate("inventory"),
    failed: () => {},
  });
  try {
    for (const unavailable of [false, true, false]) {
      fail = unavailable;
      await scheduler.tick();
      expect(checks.read(key, "inventory", "lease")?.state === "clear").toBe(!fail);
    }
  } finally { scheduler.stop(); }
});

it("a policy change retires completed and pending checks on the same lease", () => {
  const key = "directory:/local";
  for (const mask of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const checks = new FactoryBoardChecks(() => "lease");
    checks.observeEnrollment([]);
    const launch = checks.beginLaunch();
    const inventory = checks.begin(key, "inventory", 100);
    const delivery = checks.begin(key, "delivery", 100);
    const finish = [() => launch([]), () => inventory("clear"), () => delivery("clear")];
    finish.forEach((done, i) => { if (mask & (1 << i)) done(); });
    checks.policyChanged();
    finish.forEach((done, i) => { if (!(mask & (1 << i))) done(); });
    expect(checks.emptyProjectLaunch("lease")).toBeUndefined();
    expect(checks.read(key, "inventory", "lease")).toBeUndefined();
    expect(checks.read(key, "delivery", "lease")).toBeUndefined();
    expect(checks.enrollmentPartial).toBe(true);
    checks.begin(key, "inventory", 100)("clear");
    expect(checks.read(key, "inventory", "lease")?.state).toBe("clear");
  }
});

it("a launch discovery cannot restore evidence after a configuration change in the same lease", () => {
  const checks = new FactoryBoardChecks(() => "lease");
  const key = "directory:/local";
  const item = { projectKey: key } as FactoryLocalItem;
  const before = checks.beginLaunch();
  checks.invalidate("launch");
  before([item]);
  expect(checks.read(key, "launch", "lease")).toBeUndefined();
  const late = checks.beginLaunch();
  checks.beginLaunch()([item], new Set([key]));
  late([item]);
  expect(checks.read(key, "launch", "lease")?.state).toBe("failed");
});
