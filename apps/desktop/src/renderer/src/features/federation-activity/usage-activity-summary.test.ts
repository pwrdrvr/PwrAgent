import { describe, expect, it } from "vitest";
import { usageRollupLabel } from "./usage-activity-presentation";
import { summarizeUsageActivity, type OwnedUsageRow } from "./usage-activity-summary";

import { usageFixture } from "./usage-activity-fixture";

describe("usage activity aggregation", () => {
  it.each([false, true])("counts account-split and legacy helper buckets once, keyed first: %s", (keyedFirst) => {
    const keyed = ["a", "b"].map((accountKey) => ({ ...usageFixture({
      scope: "monitor", source: "monitor", turnId: undefined, usageLineId: `bucket:${accountKey}`,
    }), accountKey, rollup: { kind: "title-helper", count: 1, groupKey: "bucket" } }));
    const legacy = { ...usageFixture({ scope: "monitor", source: "monitor", turnId: undefined,
      usageLineId: "bucket", totalCostMicros: 600 }), rollup: { kind: "title-helper", count: 2 } };
    const rows = keyedFirst ? [...keyed, legacy] : [legacy, ...keyed];
    const result = summarizeUsageActivity(rows, 100, 300);
    expect(result.groups[0].cost).toBe(600);
    expect(result.rows.map((row) => row.accountKey).sort()).toEqual(["a", "b"]);
    const newerLegacy = { ...legacy, updatedAt: 250, line: { ...legacy.line, totalCostMicros: 700 } };
    const newer = summarizeUsageActivity([...keyed, newerLegacy], 100, 300);
    expect(newer.groups[0].cost).toBe(700);
    expect(newer.rows).toEqual([newerLegacy]);
  });

  it("keeps reasoning/cache-write subsets and ignores cumulative counters and peer copies", () => {
    const original = usageFixture();
    const copy = { ...original, owner: "Peer", target: { scope: "remote" as const, instanceId: "peer" } };
    const result = summarizeUsageActivity([original, copy], 100, 300);
    expect(result.duplicates).toBe(1);
    expect(result.groups[0]).toMatchObject({ cost: 300, uncached: 300, cached: 700, cacheWrite: 50, output: 200, reasoning: 100 });
    expect(result.contained).toBe(1); // pending is not synonymous with unmeasured
  });

  it("does not assign a whole turn to a clipped window, or invent an end for a running turn", () => {
    expect(summarizeUsageActivity([usageFixture()], 150, 300)).toMatchObject({ contained: 0, boundary: 1 });
    expect(summarizeUsageActivity([usageFixture()], 100, 200)).toMatchObject({ contained: 0, boundary: 1 });
    expect(summarizeUsageActivity([usageFixture({ completedAt: undefined })], 100, 300)).toMatchObject({ contained: 0, boundary: 1 });
  });

  it("excludes historical, superseded and unattributed rows but includes monitor costs once", () => {
    const rows = ["total", "backfill", "fork-baseline", "latest-request"].map((scope) => usageFixture({
      scope: scope as OwnedUsageRow["line"]["scope"], usageLineId: scope,
    }));
    rows.push(usageFixture({ usageLineId: "unattributed", turnUsageAttributed: false }));
    rows.push(usageFixture({ usageLineId: "superseded", status: "superseded" }));
    rows.push(usageFixture({ usageLineId: "monitor", scope: "monitor", source: "monitor", turnUsageAttributed: undefined }));
    const result = summarizeUsageActivity(rows, 100, 300);
    expect(result).toMatchObject({ contained: 1, unattributed: 6 });
    expect(result.groups[0].cost).toBe(300);
  });

  it("uses the latest copy and keeps missing prices separate from token totals", () => {
    const old = usageFixture();
    const latest = { ...usageFixture({ priceStatus: "unpriced", outputTokens: 300 }), updatedAt: 250 };
    expect(summarizeUsageActivity([latest, old], 100, 300).groups[0]).toMatchObject({ cost: 0, unpriced: 1, output: 300 });
  });

  it.each([
    { keyedFirst: false, unkeyedUpdatedAt: 200 },
    { keyedFirst: true, unkeyedUpdatedAt: 200 },
    { keyedFirst: false, unkeyedUpdatedAt: 250 },
    { keyedFirst: true, unkeyedUpdatedAt: 250 },
  ])("retains recorded account identity across mixed-version copies: %j", ({ keyedFirst, unkeyedUpdatedAt }) => {
    const unkeyed = { ...usageFixture({ outputTokens: 500 }), owner: "Older peer", updatedAt: unkeyedUpdatedAt };
    const keyed = { ...usageFixture(), accountKey: "recorded-account", owner: "Newer peer",
      target: { scope: "remote" as const, instanceId: "newer-peer" } };
    const result = summarizeUsageActivity(keyedFirst ? [keyed, unkeyed] : [unkeyed, keyed], 100, 300);
    const winner = unkeyedUpdatedAt > keyed.updatedAt || !keyedFirst ? unkeyed : keyed;
    expect(result).toMatchObject({ duplicates: 1, contained: 1 });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ accountKey: "recorded-account", owner: winner.owner, target: winner.target });
    expect(result.groups[0]).toMatchObject({ cost: 300, output: winner.line.outputTokens });
    expect(unkeyed).not.toHaveProperty("accountKey");
  });

  it("counts a helper recorded as both a monitor and its own live turn once", () => {
    const monitor = { ...usageFixture({ scope: "monitor", source: "monitor", usageLineId: "parent:monitor", turnUsageAttributed: undefined }), updatedAt: 300 };
    const live = usageFixture();
    const result = summarizeUsageActivity([monitor, live], 100, 400);
    expect(result).toMatchObject({ duplicates: 1, contained: 1 });
    expect(result.groups[0].cost).toBe(300);
    expect(result.groups[0].rows[0].line.scope).toBe("turn");
  });

  it("rolls helper threads up into the parent present in the window and keeps their signals apart", () => {
    const parent = usageFixture({ threadId: "parent", usageLineId: "p", turnId: "p1", observedColdReplayCount: 7, peakContextTokens: 940, modelContextWindow: 1000 });
    const helper = usageFixture({ threadId: "helper", parentThreadId: "parent", usageLineId: "h", turnId: "h1", totalCostMicros: 200, observedColdReplayCount: 50, fastMode: true });
    const grandchild = usageFixture({ threadId: "grandchild", parentThreadId: "helper", usageLineId: "g", turnId: "g1", totalCostMicros: 100 });
    const orphan = usageFixture({ threadId: "orphan", parentThreadId: "elsewhere", usageLineId: "o", turnId: "o1" });
    const result = summarizeUsageActivity([{ ...helper, title: "Helper" }, { ...parent, title: "Parent" }, grandchild, orphan], 100, 300);
    expect(result.groups.map((group) => [group.title, group.cost, group.helperThreads, group.helperCost])).toEqual([
      ["Parent", 600, 2, 300],
      ["Fixture thread", 300, 0, 0],
    ]);
    expect(result.groups[0]).toMatchObject({ coldReplays: 7, peakContextShare: 0.94, fastMode: true });
    expect(result.groups[0].rows[0].line.threadId).toBe("parent");
    expect(result.groups[1].coldReplays).toBeUndefined();
  });

  it("formats Factory and Token Miser capture rollups cleanly", () => {
    expect(usageRollupLabel({ kind: "factory-review-coverage", count: 1 })).toBe("Factory review coverage · 1 run");
    expect(usageRollupLabel({ kind: "factory-review-triage", count: 3 })).toBe("Factory review triage · 3 runs");
    expect(usageRollupLabel({ kind: "token-miser-capture", count: 1 })).toBe("Token Miser, capture · 1 run");
    expect(usageRollupLabel({ kind: "token-miser-capture", count: 4 })).toBe("Token Miser, capture · 4 runs");
  });

  it("precomputes latestCompletedAt across each group's rows for O(1) recent sorting", () => {
    const older = usageFixture({ threadId: "t1", usageLineId: "u1", turnId: "turn-1", startedAt: 110, completedAt: 150 });
    const newerHelper = usageFixture({
      threadId: "h1",
      parentThreadId: "t1",
      usageLineId: "u2",
      turnId: "turn-2",
      startedAt: 200,
      completedAt: 280,
    });
    const other = usageFixture({ threadId: "t2", usageLineId: "u3", turnId: "turn-3", startedAt: 120, completedAt: 210 });
    const result = summarizeUsageActivity([older, newerHelper, other], 100, 300);
    const byKey = new Map(result.groups.map((g) => [g.rows[0].line.threadId, g.latestCompletedAt]));
    expect(byKey.get("t1")).toBe(280);
    expect(byKey.get("t2")).toBe(210);
  });
});
