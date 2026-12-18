import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FACTORY_PROJECT_RECENCY_BUCKETS_MS,
  factoryProjectRecencyBucket,
  rankFactoryProjects,
  type FactoryProjectOption,
} from "../factory-projection";

describe("rankFactoryProjects properties", () => {
  it("ranks projects independently of input order and keeps fresher recency buckets ahead of dormant repos", () => {
    const now = 1_800_000_000_000;
    const projectArb: fc.Arbitrary<FactoryProjectOption> = fc.record({
      id: fc.integer({ min: 0, max: 10_000 }),
      label: fc.constantFrom("PwrAgnt", "PwrSnap", "PwrGit", "disktree", "streaming-sitemaps", "Bonsai-demo", "orca"),
      ageDays: fc.oneof(
        fc.constant(undefined),
        fc.double({ min: 0, max: 60, noNaN: true }),
      ),
      recentThreadCount: fc.option(fc.integer({ min: 0, max: 50 }), { nil: undefined }),
      activeThreadCount: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
      linkedPrCount: fc.option(fc.integer({ min: 0, max: 15 }), { nil: undefined }),
      pinned: fc.boolean(),
    }).map((item) => ({
      key: `directory:/repos/${item.label}-${item.id}`,
      label: item.label,
      path: `/repos/${item.label}-${item.id}`,
      tracked: true,
      ...(item.ageDays !== undefined
        ? { lastActivityAt: Math.floor(now - item.ageDays * FACTORY_PROJECT_RECENCY_BUCKETS_MS.day) }
        : {}),
      ...(item.recentThreadCount !== undefined && item.recentThreadCount > 0
        ? { recentThreadCount: item.recentThreadCount }
        : {}),
      ...(item.activeThreadCount !== undefined && item.activeThreadCount > 0
        ? { activeThreadCount: item.activeThreadCount }
        : {}),
      ...(item.linkedPrCount !== undefined && item.linkedPrCount > 0
        ? { linkedPrCount: item.linkedPrCount }
        : {}),
      ...(item.pinned ? { pinned: true as const } : {}),
    }));

    fc.assert(
      fc.property(
        fc.uniqueArray(projectArb, {
          minLength: 2,
          maxLength: 30,
          size: "max",
          selector: (project) => project.key,
        }),
        (projects) => {
          const forward = rankFactoryProjects(projects, now);
          const reversed = rankFactoryProjects([...projects].reverse(), now);
          expect(forward.map((p) => p.key)).toEqual(reversed.map((p) => p.key));

          for (let i = 1; i < forward.length; i++) {
            const prevBucket = factoryProjectRecencyBucket(forward[i - 1]!, now);
            const currBucket = factoryProjectRecencyBucket(forward[i]!, now);
            expect(prevBucket).toBeGreaterThanOrEqual(currBucket);
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
