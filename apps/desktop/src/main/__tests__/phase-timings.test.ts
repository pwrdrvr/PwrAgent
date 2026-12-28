import { expect, it } from "vitest";
import { createPhaseTimings, type HostCpu } from "./helpers/phase-timings";

it("names the phase a timed-out test was still waiting for", async () => {
  let at = 0;
  let cpu: HostCpu = { busy: 0, total: 0 };
  const advance = (ms: number, busyShare: number) => {
    at += ms;
    cpu = { busy: cpu.busy + ms * busyShare, total: cpu.total + ms };
  };
  const timings = createPhaseTimings(() => at, () => cpu);

  await timings.time("start", async () => advance(200, 0.9));
  await expect(timings.time("accept", async () => {
    advance(50, 0.5);
    throw new Error("rejected");
  })).rejects.toThrow("rejected");
  void timings.time("turn", () => new Promise<never>(() => {}));
  advance(1_000, 0.02);

  expect(timings.report().split("\n").slice(2)).toEqual([
    "| start | done | 200 | 90% |",
    "| accept | failed | 50 | 50% |",
    "| turn | running | 1000 | 2% |",
  ]);
});
