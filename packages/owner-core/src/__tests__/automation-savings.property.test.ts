import fc from "fast-check";
import { expect, it } from "vitest";
import { savingsPresets } from "@pwragent/shared/automation-savings";
import { automationSavings, type SavingsEvent } from "../automation-savings-ledger";

const now = Date.UTC(2026, 11, 1);
const day = 86_400_000;
const micros = (usd: number) => Math.round(usd * 1e6);

it("conserves micros, runs and shares across UTC buckets and ordered presets in one bounded read", () => {
  fc.assert(fc.property(fc.array(fc.record({
    age: fc.integer({ min: 0, max: 91 }), slug: fc.integer({ min: 0, max: 14 }),
    cost: fc.integer({ min: 0, max: 2_000_000 }),
    cache: fc.option(fc.integer({ min: 0, max: 900_000 }), { nil: undefined }),
  }), { size: "max", maxLength: 42 }), fc.constantFrom(7, 30, 90), (input, days) => {
    const events: SavingsEvent[] = input.map(({ age, slug, cost, cache }, i) => ({
      kind: "script", slug: String(slug), at: now - age * day, runId: String(i),
      units: 1, measuredMicros: cost, estimatedMicros: 0, promptCacheSavedMicros: cache,
    }));
    let previous = 0;
    for (const baseline of savingsPresets) {
      let reads = 0;
      const summary = automationSavings({
        read(from, to, limit) {
          reads++;
          expect([from, to, limit]).toEqual([now - (days - 1) * day, now, 20_001]);
          return events.filter((e) => e.at >= from && e.at <= to);
        },
      }, { days, baseline }, now);
      expect(reads).toBe(1);
      const valid = input.filter(({ age }) => age < days);
      const expected = valid.reduce((sum, e) => sum + Math.max(0, micros(summary.assumption.usd.p50) - e.cost), 0);
      const { savedUsd, agentHours, daily, topScripts } = summary;
      const priced = valid.flatMap(e => e.cache === undefined ? [] : [e.cache]);
      const discount = priced.reduce((sum, value) => sum + value, 0);
      expect(summary.promptCacheSavedUsd).toBe(priced.length ? discount / 1e6 : undefined);
      expect(micros(summary.measuredUsd)).toBe(valid.reduce((sum, e) => sum + e.cost, 0));
      expect(daily.reduce((sum, d) => sum + micros(d.promptCacheSavedUsd ?? 0), 0)).toBe(discount);
      expect(micros(savedUsd.p50)).toBe(expected);
      expect(savedUsd.p50).toBeGreaterThanOrEqual(previous);
      previous = savedUsd.p50;
      for (const range of [savedUsd, agentHours]) {
        expect(0 <= range.low && range.low <= range.p50 && range.p50 <= range.high).toBe(true);
      }
      expect(daily.length).toBe(days);
      expect(daily.reduce((s, e) => s + micros(e.savedUsd), 0)).toBe(expected);
      expect(topScripts.reduce((s, e) => s + micros(e.savedUsd), 0)).toBe(expected);
      expect(topScripts.reduce((s, e) => s + e.runs, 0)).toBe(valid.length);
      expect(topScripts.reduce((s, e) => s + Math.round(e.sharePct * 100), 0)).toBe(expected ? 10000 : 0);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});

it("retains optimizer expenses without crediting historical launches, scans, decisions or reviews", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 0, max: 8000 }),
    fc.constantFrom(...savingsPresets), (units, cost, baseline) => {
      const events: SavingsEvent[] = ["dreaming", "dreaming-scan", "dreaming-select", "dreaming"].map((slug, i) => ({
        slug, kind: i === 3 ? "workflow" : "script", runId: String(i), at: now, units,
        measuredMicros: i === 3 ? cost : 0, estimatedMicros: i === 3 ? 8000 - cost : 0,
      }));
      const report = automationSavings({ read: () => events }, { baseline, days: 7 }, now);
      expect(report).toMatchObject({ substitutions: 0, topWorkflows: [], topScripts: [], dreamingCostUsd: 0.008,
        agentHours: { high: 0 }, savedUsd: { high: 0 } });
      expect(micros(report.measuredUsd)).toBe(cost);
      expect(micros(report.estimatedUsd)).toBe(8000 - cost);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 15) });
});
