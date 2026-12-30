import fc from "fast-check";
import { expect, it } from "vitest";
import type { UsageCheckpoint } from "@pwragent/shared/contracts/usage-activity";
import { usageFixture } from "./usage-activity-fixture";
import { usageBuckets } from "./usage-activity-presentation";
import { summarizeUsageActivity, type OwnedUsageRow } from "./usage-activity-summary";
import { attributeUsage, usageBetween } from "./usage-attribution";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Eastern time on Dec 29 2026. */
const eastern = (hour: number, minute = 0) => Date.UTC(2026, 11, 29, hour + 5, minute);
const RESET = eastern(20, 40);

type Overrides = Partial<OwnedUsageRow["line"]>;
const turn = (id: string, startedAt: number, completedAt: number | undefined, costMicros: number, line: Overrides = {}): OwnedUsageRow => ({
  ...usageFixture({ threadId: id, turnId: id, usageLineId: id, createdAt: startedAt, startedAt, completedAt, inputTokens: costMicros,
    uncachedInputTokens: costMicros, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: costMicros,
    uncachedInputCostMicros: costMicros, cachedInputCostMicros: 0, outputCostMicros: 0, totalCostMicros: costMicros, ...line }),
  title: id, updatedAt: completedAt ?? eastern(22, 55),
});
const seen = (previousAt: number, at: number, costMicros: number): UsageCheckpoint => ({ previousAt, at, uncachedInputTokens: costMicros,
  cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, totalCostMicros: costMicros });

/** $180 by the reset, $251 by 10 PM, $255.42 at the end. */
const orchard = (): OwnedUsageRow => ({ ...turn("orchard", eastern(15, 5), eastern(22, 1), 255_420_000),
  checkpoints: [seen(eastern(20, 39), eastern(20, 41), 180_000_000), seen(eastern(21, 59), eastern(22, 0), 251_000_000)] });

it("charges the last hour only what the seven-hour turn used in it, and the reset only what came after", () => {
  const hour = attributeUsage([orchard()], eastern(22), eastern(23));
  expect(hour.completed).toEqual({ turns: 0, cost: 0, used: 0, estimated: 0 });
  expect(hour.used).toEqual({ cost: 4_420_000, estimated: 0 });
  expect(hour.carryIn).toEqual({ turns: 1, cost: 255_420_000, used: 4_420_000, estimated: 0 });
  expect(attributeUsage([orchard()], RESET, eastern(23)).used).toEqual({ cost: 75_420_000, estimated: 0 });
  expect(usageBetween(orchard(), [eastern(12), RESET, eastern(23)])).toEqual([
    { from: -Infinity, to: RESET, cost: 180_000_000, estimated: 0 },
    { from: RESET, to: Infinity, cost: 75_420_000, estimated: 0 },
  ]);
});

it("labels the same split an estimate when the turn has no usage times", () => {
  const row = { ...orchard(), checkpoints: undefined };
  const { used, carryIn } = attributeUsage([row], RESET, eastern(23));
  expect(used.cost).toBeGreaterThan(0);
  expect(used.estimated).toBe(used.cost);
  expect(carryIn).toEqual({ turns: 1, cost: 255_420_000, used: used.cost, estimated: used.cost });
});

it("tells running turns from interrupted ones and from turns that ended later", () => {
  const rows = [
    turn("done", eastern(22, 5), eastern(22, 20), 1_000_000),
    { ...turn("running", eastern(22, 10), undefined, 3_000_000), running: true as const },
    turn("interrupted", eastern(22, 15), undefined, 5_000_000),
    turn("later", eastern(22, 30), eastern(23, 30), 7_000_000),
    turn("unpriced", eastern(22, 30), undefined, 9_000_000, { priceStatus: "unpriced" }),
    turn("no turn", eastern(22, 30), eastern(22, 40), 11_000_000, { turnUsageAttributed: false }),
  ];
  const result = attributeUsage(rows, eastern(22), eastern(23));
  expect(result).toMatchObject({ completed: { cost: 1_000_000, turns: 1 }, running: { cost: 3_000_000, turns: 1 },
    open: { cost: 5_000_000, turns: 2 }, later: { cost: 7_000_000, turns: 1 }, carryIn: { turns: 0 } });
  // The later turn is half in the period; the open ones have used only what they reported.
  expect(result.used).toEqual({ cost: 1_000_000 + 3_000_000 + 5_000_000 + 3_500_000, estimated: 3_500_000 });
});

it("charges the period only its part of a running turn that began before it", () => {
  // $160 so far, $80 of it by the reset.
  const running = { ...turn("runner", eastern(18), undefined, 160_000_000), running: true as const,
    checkpoints: [seen(eastern(20, 39), eastern(20, 41), 80_000_000)] };
  const result = attributeUsage([running], RESET, eastern(23));
  expect(result.running).toEqual({ turns: 1, cost: 160_000_000, used: 80_000_000, estimated: 0 });
  expect(result.used).toEqual({ cost: 80_000_000, estimated: 0 });
});

it("counts federated copies of a turn once, taking usage times from whichever owner has them", () => {
  const from = eastern(22);
  const to = eastern(23);
  const remote = { scope: "remote", instanceId: "peer" } as const;
  const local = { ...orchard(), checkpoints: undefined, updatedAt: eastern(22, 2) };
  const peer = { ...orchard(), owner: "Peer", target: remote };
  const other = { ...turn("elsewhere", eastern(22, 10), eastern(22, 30), 2_000_000), owner: "Peer", target: remote };
  for (const rows of [[local, peer, other], [other, peer, local]]) {
    const result = attributeUsage(summarizeUsageActivity(rows, from, to).rows, from, to);
    expect(result.used).toEqual({ cost: 6_420_000, estimated: 0 });
    expect(result.completed).toEqual({ turns: 1, cost: 2_000_000, used: 2_000_000, estimated: 0 });
    expect(result.carryIn.turns).toBe(1);
  }
  // Only an older owner has it: still counted once, now as an estimate.
  const older = attributeUsage(summarizeUsageActivity([{ ...local, owner: "Peer", target: remote }, local, other], from, to).rows, from, to);
  expect(older.carryIn.turns).toBe(1);
  expect(older.used.estimated).toBeCloseTo(older.used.cost - 2_000_000, 3);
  expect(older.used.estimated).toBeGreaterThan(0);
});

it("drops an owner's running mark once another copy has the turn's end", () => {
  const live = { ...turn("moved", eastern(22, 5), undefined, 1_000_000), updatedAt: eastern(22, 20), running: true as const };
  const ended = { ...turn("moved", eastern(22, 5), eastern(22, 30), 2_000_000), owner: "Peer", target: { scope: "remote", instanceId: "peer" } as const };
  const rows = summarizeUsageActivity([live, ended], eastern(22), eastern(23)).rows;
  expect(rows).toHaveLength(1);
  const { running, completed } = attributeUsage(rows, eastern(22), eastern(23));
  expect([running.turns, completed.turns]).toEqual([0, 1]);
});

it("accounts for every dollar, whichever way the period is told", () => {
  const start = eastern(12);
  const rowArbitrary = fc.record({
    start: fc.integer({ min: -300, max: 700 }), length: fc.integer({ min: 0, max: 600 }), cost: fc.integer({ min: 0, max: 10_000_000 }),
    end: fc.constantFrom("ended", "running", "open"), marks: fc.uniqueArray(fc.integer({ min: 1, max: 99 }), { maxLength: 6 }),
  });
  fc.assert(fc.property(fc.array(rowArbitrary, { maxLength: 20 }), fc.integer({ min: 1, max: 12 }), (specs, hours) => {
    const from = start;
    const to = from + hours * HOUR;
    const rows = specs.map((spec, index) => {
      const startedAt = start + spec.start * MINUTE;
      const endedAt = startedAt + spec.length * MINUTE;
      const checkpoints = [...spec.marks].sort((a, b) => a - b).map((mark) => {
        const at = startedAt + spec.length * MINUTE * mark / 100;
        return seen(at, at, Math.floor(spec.cost * mark / 100));
      });
      return { ...turn(`t${index}`, startedAt, spec.end === "ended" ? endedAt : undefined, spec.cost), updatedAt: endedAt, checkpoints,
        ...spec.end === "running" ? { running: true as const } : {} };
    });
    const now = attributeUsage(rows, from, to);
    const before = attributeUsage(rows, -Infinity, from);
    const after = attributeUsage(rows, to, Infinity);
    const total = specs.reduce((sum, { cost }) => sum + cost, 0);
    expect(before.used.cost + now.used.cost + after.used.cost).toBeCloseTo(total, 2);
    expect(now.used.estimated).toBeLessThanOrEqual(now.used.cost + 1e-3);
    // The strip's items add up to its first figure.
    const groups = [now.completed, now.carryIn, now.running, now.open, now.later];
    expect(groups.reduce((sum, group) => sum + group.used, 0)).toBeCloseTo(now.used.cost, 2);
    expect(now.completed.used).toBeCloseTo(now.completed.cost, 2);
    expect(now.completed.estimated).toBe(0);
    // The used-time bars are the same money as the strip's figure.
    const bars = usageBuckets(rows, from, to, undefined, undefined, undefined, "used");
    expect(bars.reduce((sum, bar) => sum + bar.cost, 0)).toBeCloseTo(now.used.cost, 2);
    expect(bars.reduce((sum, bar) => sum + bar.estimated, 0)).toBeGreaterThanOrEqual(0);
  }));
});
