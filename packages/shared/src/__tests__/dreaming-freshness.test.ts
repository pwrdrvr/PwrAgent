import { expect, it } from "vitest";
import { oldDreamingScan, type DreamingSchedule } from "../automation-savings";

it("ages an exact scan only after its seven-day window or a missed or failed run", () => {
  const day = 86_400_000;
  const at = 100 * day;
  const schedule: DreamingSchedule = {
    id: "daily", backend: "codex", threadId: "agent", status: "enabled",
    schedule: { kind: "interval", every: 24, unit: "hours" }, nextRunAt: at + day,
  };
  for (const since of [day, day + 1, 7 * day, 7 * day + 1]) {
    const now = at + since;
    expect(oldDreamingScan(at, now)).toBe(since > 7 * day);
    expect(oldDreamingScan(at, now, { ...schedule, status: "paused" })).toBe(since > 7 * day);
    expect(oldDreamingScan(at, now, schedule)).toBe(since > day);
    expect(oldDreamingScan(at, now, undefined, true)).toBe(true);
  }
  const failed: DreamingSchedule = { ...schedule, lastRunAt: at + 1, lastRunStatus: "failed" };
  expect(oldDreamingScan(at, at + 2, { ...failed, lastRunStatus: "cancelled" })).toBe(true);
  expect(oldDreamingScan(at, at + 2, failed)).toBe(true);
  expect(oldDreamingScan(at + 2, at + 3, failed)).toBe(false);
});
