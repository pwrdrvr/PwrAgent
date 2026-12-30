import fc from "fast-check";
import { expect, it } from "vitest";
import type { UsageActivityRow, UsageCheckpoint } from "../contracts/usage-activity";
import { startsUsageCheckpoint, thinUsageCheckpoints, usageIncurredIn, USAGE_CHECKPOINT_STEP } from "../usage-timeline";

const HOUR = 3_600_000;
const DAY_START = Date.UTC(2026, 11, 29);

type Report = { at: number; input: number; cached: number; output: number };
const PRICE = { input: 5, cached: 1, output: 30 };
const costOf = ({ input, cached, output }: Omit<Report, "at">) => input * PRICE.input + cached * PRICE.cached + output * PRICE.output;

/** What the ledger keeps of a turn: its final totals, and the totals each later step replaced. */
function ledgerRow(reports: Report[], startedAt: number, completedAt: number | undefined, providerPriced = false): UsageActivityRow {
  const totals = { input: 0, cached: 0, output: 0 };
  const checkpoints: UsageCheckpoint[] = [];
  let previousAt: number | undefined;
  for (const report of reports) {
    if (previousAt !== undefined && startsUsageCheckpoint(previousAt, report.at)) {
      checkpoints.push({ previousAt, at: report.at, uncachedInputTokens: totals.input, cachedInputTokens: totals.cached,
        cacheWriteInputTokens: 0, outputTokens: totals.output, totalCostMicros: costOf(totals) });
    }
    totals.input += report.input; totals.cached += report.cached; totals.output += report.output;
    previousAt = report.at;
  }
  const part = (value: number) => providerPriced ? 0 : value;
  return { title: "Turn", updatedAt: previousAt ?? startedAt, checkpoints, line: {
    backend: "codex", provider: "openai", threadId: "t", turnId: "u", usageLineId: "l", scope: "turn", source: "live",
    status: "pending", turnUsageAttributed: true, createdAt: startedAt, startedAt, completedAt, currency: "USD", priceStatus: "priced",
    inputTokens: totals.input + totals.cached, uncachedInputTokens: totals.input, cachedInputTokens: totals.cached,
    outputTokens: totals.output, reasoningOutputTokens: 0, totalTokens: totals.input + totals.cached + totals.output,
    uncachedInputCostMicros: part(totals.input * PRICE.input), cachedInputCostMicros: part(totals.cached * PRICE.cached),
    outputCostMicros: part(totals.output * PRICE.output), totalCostMicros: costOf(totals),
  } };
}

const reportsArbitrary = fc.array(fc.record({
  // Mostly seconds apart, sometimes past several steps.
  gap: fc.oneof(fc.integer({ min: 1, max: 90_000 }), fc.integer({ min: 1, max: 100 * 60_000 })),
  input: fc.integer({ min: 0, max: 5_000 }), cached: fc.integer({ min: 0, max: 50_000 }), output: fc.integer({ min: 1, max: 2_000 }),
}), { minLength: 1, maxLength: 60, size: "max" });

const turnArbitrary = fc.record({
  // The first report falls in the turn's first step, so no opening segment crosses one.
  start: fc.integer({ min: 0, max: 22 * 12 }).map((step) => DAY_START + step * USAGE_CHECKPOINT_STEP),
  gaps: reportsArbitrary,
  tail: fc.integer({ min: 0, max: 3 * HOUR }),
  running: fc.boolean(),
  providerPriced: fc.boolean(),
}).map(({ start, gaps, tail, running, providerPriced }) => {
  let at = start;
  const reports = gaps.map(({ gap, ...report }, index) => ({ ...report, at: at += index ? gap : gap % USAGE_CHECKPOINT_STEP }));
  return { start, reports, row: ledgerRow(reports, start, running ? undefined : at + tail, providerPriced) };
});

const truth = (reports: Report[], from: number, to: number) =>
  reports.filter((report) => report.at >= from && report.at < to).reduce((total, report) => total + costOf(report), 0);

it("places every report in its own 5-minute step, exactly and without estimating", () => {
  fc.assert(fc.property(turnArbitrary, fc.integer({ min: 0, max: 288 }), fc.integer({ min: 1, max: 60 }), ({ reports, row }, first, steps) => {
    const from = DAY_START + first * USAGE_CHECKPOINT_STEP;
    const to = from + steps * USAGE_CHECKPOINT_STEP;
    const used = usageIncurredIn(row, from, to);
    expect(used.costMicros).toBeCloseTo(truth(reports, from, to), 3);
    expect(used.estimatedMicros).toBe(0);
  }));
});

it("splits a row at any moments without losing or inventing cost, with or without checkpoints", () => {
  fc.assert(fc.property(turnArbitrary, fc.array(fc.integer({ min: 0, max: 48 * HOUR }), { maxLength: 8 }), fc.boolean(), ({ row }, offsets, legacy) => {
    const cuts = [-Infinity, ...[...new Set(offsets)].sort((a, b) => a - b).map((offset) => DAY_START + offset), Infinity];
    const source = legacy ? { ...row, checkpoints: undefined } : row;
    const parts = cuts.slice(1).map((to, index) => usageIncurredIn(source, cuts[index], to));
    expect(parts.reduce((total, part) => total + part.costMicros, 0)).toBeCloseTo(row.line.totalCostMicros, 2);
    for (const part of parts) {
      expect(part.costMicros).toBeGreaterThanOrEqual(0);
      expect(part.estimatedMicros).toBeLessThanOrEqual(part.costMicros);
    }
  }));
});

it("keeps the hour bars and the window's own edges exact after thinning", () => {
  fc.assert(fc.property(turnArbitrary, fc.integer({ min: 0, max: 280 }), fc.integer({ min: 1, max: 280 }), ({ start, reports, row }, first, steps) => {
    // Edges on the 5-minute grid but, like a reset, seldom on the hour.
    const from = DAY_START + first * USAGE_CHECKPOINT_STEP;
    const to = from + steps * USAGE_CHECKPOINT_STEP;
    const thin = { ...row, checkpoints: thinUsageCheckpoints(row.checkpoints!, start, { from, to, step: HOUR }) };
    const bars = [from];
    for (let at = (Math.floor(from / HOUR) + 1) * HOUR; at < to; at += HOUR) bars.push(at);
    bars.push(to);
    for (let index = 1; index < bars.length; index += 1) {
      const used = usageIncurredIn(thin, bars[index - 1], bars[index]);
      expect(used.costMicros).toBeCloseTo(truth(reports, bars[index - 1], bars[index]), 3);
      expect(used.estimatedMicros).toBe(0);
    }
    const hours = new Set(thin.checkpoints.map((item) => Math.floor(item.at / HOUR)));
    expect(thin.checkpoints.length).toBeLessThanOrEqual(hours.size + 2);
  }));
});

it("says a turn without usage times is an estimate once a window cuts it", () => {
  const start = DAY_START + 20 * HOUR;
  const row = { ...ledgerRow([{ at: start + 4 * HOUR, input: 1000, cached: 0, output: 0 }], start, start + 4 * HOUR), checkpoints: undefined };
  expect(usageIncurredIn(row, start, start + 5 * HOUR)).toEqual({ costMicros: 5000, estimatedMicros: 0 });
  expect(usageIncurredIn(row, start + 3 * HOUR, start + 5 * HOUR)).toEqual({ costMicros: 1250, estimatedMicros: 1250 });
});

it("follows a later repricing of the turn rather than the price at each checkpoint", () => {
  const reports = [{ at: DAY_START, input: 100, cached: 0, output: 0 }, { at: DAY_START + HOUR, input: 300, cached: 0, output: 0 }];
  const row = ledgerRow(reports, DAY_START, DAY_START + HOUR);
  row.checkpoints![0].totalCostMicros = 0; // Unpriced when it was recorded.
  expect(usageIncurredIn(row, DAY_START, DAY_START + HOUR).costMicros).toBe(500);
});
