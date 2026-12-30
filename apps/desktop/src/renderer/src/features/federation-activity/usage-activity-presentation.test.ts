import { expect, it, vi } from "vitest";
import { usageChartStep, usageRollupStep } from "@pwragent/shared/contracts/usage-activity";
import {
  describeLimitPace,
  usageBucketBounds,
  usageBucketLabel,
  usageBuckets,
  usageCount,
  usageMoney,
  usageSpendStrip,
} from "./usage-activity-presentation";
import { buildLimitAccounts, sinceResetSeries } from "./usage-limits";
import { usageFixture } from "./usage-activity-fixture";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute).getTime();

it("picks the finest clock step that keeps a window within 40 bars", () => {
  expect(usageChartStep(0, 5 * HOUR)).toBe(15 * MINUTE);
  expect(usageChartStep(0, 19 * HOUR)).toBe(30 * MINUTE);
  expect(usageChartStep(0, 35 * HOUR)).toBe(HOUR);
  expect(usageChartStep(0, 7 * 24 * HOUR)).toBe(6 * HOUR);
  expect(usageChartStep(0, 31 * 24 * HOUR)).toBe(24 * HOUR);
  // An owner's helper rollups divide every bar, so none straddles two.
  for (let span = 10 * MINUTE; span <= 31 * 24 * HOUR; span += 17 * MINUTE) {
    expect(usageChartStep(0, span) % usageRollupStep(0, span)).toBe(0);
  }
});

it("starts bars on the clock, leaving only the first and last partial", () => {
  const bounds = usageBucketBounds(at(28, 8, 20), at(29, 19, 13));
  expect(bounds[0]).toEqual({ from: at(28, 8, 20), to: at(28, 9) });
  expect(bounds[1]).toEqual({ from: at(28, 9), to: at(28, 10) });
  expect(bounds.at(-1)).toEqual({ from: at(29, 19), to: at(29, 19, 13) });
  expect(bounds.slice(1, -1).every((bound) => bound.to - bound.from === HOUR && new Date(bound.from).getMinutes() === 0)).toBe(true);
  const week = usageBucketBounds(at(22, 19, 13), at(29, 19, 13));
  expect(week[1]).toEqual({ from: at(23, 0), to: at(23, 6) });
});

it("names a bar by its hours, and by its day when that is not today", () => {
  expect(usageBucketLabel({ from: at(29, 14), to: at(29, 15) }, at(29, 19))).toMatch(/^2\sPM–3\sPM$/);
  expect(usageBucketLabel({ from: at(28, 14), to: at(28, 15) }, at(29, 19))).toMatch(/Sep 28.*2\sPM–3\sPM$/);
  expect(usageBucketLabel({ from: at(28, 0), to: at(29, 0) }, at(29, 19))).toMatch(/Sep 28$/);
});

it("places a whole turn at completion rather than smearing its price across time", () => {
  const from = at(28, 0);
  const buckets = usageBuckets([
    usageFixture({ startedAt: from, completedAt: from + 150 * MINUTE, totalCostMicros: 900 }),
    usageFixture({ completedAt: from + 239 * MINUTE, totalCostMicros: 100 }),
    usageFixture({ completedAt: from + 240 * MINUTE, totalCostMicros: 999 }),
    usageFixture({ completedAt: undefined, totalCostMicros: 999 }),
    usageFixture({ completedAt: from + 151 * MINUTE, priceStatus: "unpriced", totalCostMicros: 999 }),
  ], from, from + 4 * HOUR);
  expect(buckets).toHaveLength(16);
  expect(buckets[0].cost).toBe(0);
  expect(buckets[10]).toEqual({ from: from + 150 * MINUTE, to: from + 165 * MINUTE, cost: 900, carryIn: 900, estimated: 0, rows: 2, series: [0, 0, 0, 0, 0], other: 900,
    members: [{ key: JSON.stringify(["Local", "codex", "thread"]), cost: 900, carryIn: 900, estimated: 0, rows: 2, threads: 1, owners: ["Local"] }] });
  expect(buckets[15].cost).toBe(100);
  expect(buckets.reduce((total, bucket) => total + bucket.cost, 0)).toBe(1000);
});

it("stacks each bucket by the series a row belongs to", () => {
  const from = at(28, 0);
  const rows = [
    usageFixture({ threadId: "a", completedAt: from + 5, totalCostMicros: 400 }),
    usageFixture({ threadId: "b", completedAt: from + 6, totalCostMicros: 100 }),
    usageFixture({ threadId: "c", completedAt: from + 7, totalCostMicros: 50 }),
  ];
  const [first] = usageBuckets(rows, from, from + 4 * HOUR, (row) => ({ a: 0, b: 1 } as Record<string, number>)[row.line.threadId]);
  expect(first).toMatchObject({ cost: 550, series: [400, 100, 0, 0, 0], other: 50 });
  expect(usageSpendStrip(rows.slice(0, 1), from, from + 4 * HOUR).slice(0, 2)).toEqual([400, 0]);
});

it("names what each bucket stacks, with the turns and threads behind every segment", () => {
  const from = at(28, 0);
  const row = (threadId: string, model: string, totalCostMicros: number, owner = "Local") =>
    ({ ...usageFixture({ threadId, usageLineId: `${threadId}-${model}-${totalCostMicros}`, model, startedAt: from, completedAt: from + 5, totalCostMicros }), owner });
  const rows = [row("a", "gpt", 400), row("a", "gpt", 100), row("b", "gpt", 50, "Peer"), row("c", "grok", 30), row("d", "kimi", 20)];
  const [first] = usageBuckets(rows, from, from + 4 * HOUR, (item) => item.line.model === "gpt" ? 0 : undefined,
    (item) => ({ key: item.line.model!, thread: item.line.threadId }));
  // The bars and the card read the same rows: every member sums to the bar.
  expect(first).toMatchObject({ cost: 600, rows: 5, series: [550, 0, 0, 0, 0], other: 50 });
  expect(first.members).toEqual([
    { key: "gpt", series: 0, cost: 550, rows: 3, threads: 2, owners: ["Local", "Peer"], carryIn: 0, estimated: 0 },
    { key: "grok", cost: 30, rows: 1, threads: 1, owners: ["Local"], carryIn: 0, estimated: 0 },
    { key: "kimi", cost: 20, rows: 1, threads: 1, owners: ["Local"], carryIn: 0, estimated: 0 },
  ]);
  expect(first.members.reduce((total, member) => total + member.cost, 0)).toBe(first.cost);
});

it("withholds stale pace descriptions once the reset or projected exhaustion has passed", () => {
  const start = at(28, 0);
  const resetAt = start + 5 * HOUR;
  const [account] = buildLimitAccounts([{
    owner: "Local",
    target: { scope: "local" },
    current: {
      observedAt: start + HOUR,
      accountKey: "a",
      limits: [{ name: "5h", windowKey: "primary", usedPercent: 50, resetAt, windowMinutes: 300 }],
    },
  }]);
  const series = sinceResetSeries(account)!;
  // Projected 100% is at start + 2h: valid at start + 1h, stale at start + 3h, expired at resetAt.
  expect(describeLimitPace(series, start + HOUR, true)?.short).toBe(true);
  expect(describeLimitPace(series, start + 3 * HOUR, true)).toBeUndefined();
  expect(describeLimitPace(series, resetAt, true)).toBeUndefined();
});

it("reuses hoisted Intl.NumberFormat instances across usageMoney and usageCount calls", () => {
  const numberFormatSpy = vi.spyOn(Intl, "NumberFormat");
  try {
    expect(usageMoney(0)).toBe("$0.00");
    expect(usageMoney(1)).toBe("<$0.0001");
    expect(usageMoney(2)).toBe("<$0.0001");
    expect(usageMoney(99)).toBe("<$0.0001");
    expect(usageMoney(100)).toBe("$0.0001");
    expect(usageMoney(5_000)).toBe("$0.005");
    expect(usageMoney(1_250_000)).toBe("$1.25");
    expect(usageCount(12_345)).toMatch(/12\.3K/i);
    for (let i = 0; i < 100; i += 1) {
      usageMoney(i * 1_000);
      usageCount(i * 1_000);
    }
    expect(numberFormatSpy).not.toHaveBeenCalled();
  } finally {
    numberFormatSpy.mockRestore();
  }
});

it("matches linear bucket search across window boundaries and reused bounds", () => {
  const from = at(1, 0);
  const to = at(30, 0);
  const bounds = usageBucketBounds(from, to);
  expect(bounds.length).toBeGreaterThan(20);
  const timestamps = [
    undefined,
    from - 1,
    from,
    bounds[0].to - 1,
    bounds[0].to,
    bounds[Math.floor(bounds.length / 2)].from,
    bounds[Math.floor(bounds.length / 2)].to - 1,
    bounds.at(-1)!.from,
    bounds.at(-1)!.to - 1,
    to,
    to + 1,
  ];
  const rows = timestamps.map((completedAt, index) =>
    usageFixture({
      threadId: `thread-${index}`,
      usageLineId: `line-${index}`,
      completedAt,
      totalCostMicros: (index + 1) * 100,
    }),
  );
  const expectedStrip = Array<number>(bounds.length).fill(0);
  for (const row of rows) {
    const completedAt = row.line.completedAt;
    if (completedAt === undefined) continue;
    const idx = bounds.findIndex((bound) => completedAt >= bound.from && completedAt < bound.to);
    if (idx >= 0) expectedStrip[idx] += row.line.totalCostMicros;
  }

  expect(usageSpendStrip(rows, from, to)).toEqual(expectedStrip);
  expect(usageSpendStrip(rows, from, to, bounds)).toEqual(expectedStrip);
  const buckets = usageBuckets(rows, from, to, undefined, undefined, bounds);
  expect(buckets.map((bucket) => bucket.cost)).toEqual(expectedStrip);
});
