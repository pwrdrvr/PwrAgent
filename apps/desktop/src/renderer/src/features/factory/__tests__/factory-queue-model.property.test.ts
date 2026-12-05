import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FactoryChangeSummary,
  FactoryEvidenceSnapshot,
  FactoryProjectPullRequest,
} from "@pwragent/shared/factory-projection";
import type { FactoryRow } from "../factory-board";
import {
  buildFactoryQueueItem,
  effectiveQueueRuntimeEntry,
  isTombstonePhase,
  nextOpenQueueItemId,
  partitionFactoryQueue,
  type FactoryQueueItem,
  type FactoryQueueRuntimeEntry,
} from "../factory-queue-model";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_OID = "9".repeat(40);

function makePr(overrides: Partial<FactoryProjectPullRequest> & { number: number }): FactoryProjectPullRequest {
  const { number, ...rest } = overrides;
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/northwind-labs/Aster/pull/${number}`,
    lifecycle: "open",
    draft: false,
    firstParty: true,
    revision: { headOid: HEAD_A, baseOid: BASE_OID },
    activity: { checks: "passed", updatedAt: 1_790_000_000_000 + number * 1000 },
    localState: {
      threads: [],
      agentRunning: false,
      snoozed: false,
      settled: false,
      mergeable: "mergeable",
      managedReview: "settled",
      reviewCoverage: {
        mode: "substantial",
        verdict: "covered",
        reasonCode: "exact_head",
        reason: "Managed review covers current head.",
        reviewedHead: HEAD_A,
        currentHead: HEAD_A,
        judgedBy: "exact",
      },
    },
    ...rest,
  };
}

function makeRow(pr: FactoryProjectPullRequest, evidence?: FactoryEvidenceSnapshot): FactoryRow {
  return {
    key: `github:R_aster:${pr.number}`,
    title: pr.title,
    context: `#${pr.number}`,
    lane: "Needs you",
    reason: "",
    pr,
    evidence,
  };
}

describe("factory-queue-model invariants", () => {
  it("keeps batchPlan.eligible in 1:1 parity with open ready rail items across arbitrary fleets", () => {
    const itemSpecArb = fc.record({
      projectIndex: fc.integer({ min: 0, max: 3 }),
      prNumber: fc.integer({ min: 1, max: 200 }),
      lifecycle: fc.constantFrom<"open" | "merged" | "closed">("open", "open", "open", "merged", "closed"),
      draft: fc.boolean(),
      firstParty: fc.boolean(),
      checks: fc.constantFrom<"passed" | "failed" | "pending" | "absent">("passed", "passed", "failed", "pending", "absent"),
      reviewed: fc.boolean(),
      conflicting: fc.boolean(),
      openFindings: fc.integer({ min: 0, max: 2 }),
      running: fc.boolean(),
      inMergeQueue: fc.boolean(),
      isMigration: fc.boolean(),
      alwaysHuman: fc.boolean(),
      tombstone: fc.constantFrom<FactoryQueueRuntimeEntry["phase"] | undefined>(undefined, undefined, "merged", "sent", "snoozed"),
    });

    fc.assert(
      fc.property(fc.array(itemSpecArb, { minLength: 1, maxLength: 24 }), (specs) => {
        const seen = new Set<string>();
        const items: FactoryQueueItem[] = [];
        const runtime: Record<string, FactoryQueueRuntimeEntry | undefined> = {};

        for (const spec of specs) {
          const projectKey = `directory:/example/proj-${spec.projectIndex}`;
          const uniq = `${projectKey}#${spec.prNumber}`;
          if (seen.has(uniq)) continue;
          seen.add(uniq);

          const pr = makePr({
            number: spec.prNumber,
            lifecycle: spec.lifecycle,
            draft: spec.draft,
            firstParty: spec.firstParty,
            activity: { checks: spec.checks, updatedAt: 1_790_000_000_000 + spec.prNumber * 100 },
            localState: {
              threads: [],
              agentRunning: spec.running,
              snoozed: false,
              settled: false,
              mergeable: spec.conflicting ? "conflicting" : "mergeable",
              mergeQueueState: spec.inMergeQueue ? "queued" : undefined,
              managedReview: spec.openFindings > 0
                ? "open_findings"
                : spec.reviewed
                  ? "settled"
                  : undefined,
              openReviewFindings: spec.openFindings > 0 ? spec.openFindings : undefined,
              reviewCoverage: spec.reviewed && spec.openFindings === 0
                ? {
                  mode: "substantial",
                  verdict: "covered",
                  reasonCode: "exact_head",
                  reason: "Covered",
                  reviewedHead: HEAD_A,
                  currentHead: HEAD_A,
                  judgedBy: "exact",
                }
                : undefined,
            },
          });

          const change: FactoryChangeSummary | undefined = spec.isMigration
            ? {
              files: [{ path: "db/migrations/042_drop_legacy.sql", additions: 14, deletions: 2 }],
              additions: 14,
              deletions: 2,
              changedFiles: 1,
              truncated: false,
              visualProof: false,
            }
            : {
              files: [{ path: "src/feature.ts", additions: 20, deletions: 4 }],
              additions: 20,
              deletions: 4,
              changedFiles: 1,
              truncated: false,
              visualProof: false,
            };

          const item = buildFactoryQueueItem({
            projectKey,
            projectLabel: `Proj ${spec.projectIndex}`,
            row: makeRow(pr),
            change,
            policyAlwaysHumanMatches: spec.alwaysHuman ? ["src/feature.ts"] : [],
          });
          items.push(item);

          if (spec.tombstone) {
            runtime[item.id] = {
              phase: spec.tombstone,
              ...(spec.tombstone === "snoozed" ? { snoozedHeadOid: HEAD_A } : {}),
            };
          }
        }

        const partition = partitionFactoryQueue(items, runtime);
        const openReadyKeys = partition.ready
          .filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, runtime[item.id])?.phase))
          .map((item) => `${item.projectKey}#${item.row.pr!.number}`)
          .sort();
        const eligibleKeys = partition.batchPlan.eligible
          .map((entry) => `${entry.projectKey}#${entry.prNumber}`)
          .sort();

        expect(eligibleKeys).toEqual(openReadyKeys);

        // Invariant: no external PR, merge-queued PR, draft, migration, or alwaysHuman PR is ever ready.
        for (const item of partition.ready) {
          expect(item.row.pr?.firstParty).toBe(true);
          expect(item.row.pr?.draft).toBe(false);
          expect(item.requiresAck).toBe(false);
          expect(item.rollback.kind).toBe("clean_revert");
          expect(item.blast.alwaysHumanMatches).toHaveLength(0);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("classifies migration and always-human PRs as Can't-undo with explicit ackFiles and excludes them from batch merge", () => {
    const pr = makePr({ number: 42, title: "Add migration 042" });
    const item = buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row: makeRow(pr),
      change: {
        files: [
          { path: "packages/sqlite-storage/migrations/042_tokens.sql", additions: 32, deletions: 0 },
          { path: "packages/sqlite-storage/src/store.ts", additions: 12, deletions: 4 },
        ],
        additions: 44,
        deletions: 4,
        changedFiles: 2,
        truncated: false,
        visualProof: false,
      },
      policyAlwaysHumanMatches: ["packages/sqlite-storage/migrations/042_tokens.sql"],
    });

    expect(item.section).toBe("needs_you");
    expect(item.reasonKind).toBe("cant_undo");
    expect(item.requiresAck).toBe(true);
    expect(item.ackFiles).toContain("packages/sqlite-storage/migrations/042_tokens.sql");

    const partition = partitionFactoryQueue([item], {});
    expect(partition.ready).toHaveLength(0);
    expect(partition.needs).toHaveLength(1);
    expect(partition.batchPlan.eligible).toHaveLength(0);
    expect(partition.batchPlan.held).toHaveLength(1);
  });

  it("wakes up a session-snoozed PR automatically as soon as headOid advances", () => {
    const prHeadA = makePr({ number: 10, revision: { headOid: HEAD_A, baseOid: BASE_OID } });
    const itemA = buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row: makeRow(prHeadA),
    });
    const runtime: Record<string, FactoryQueueRuntimeEntry | undefined> = {
      [itemA.id]: { phase: "snoozed", snoozedHeadOid: HEAD_A, tombLabel: "Snoozed until head changes" },
    };

    // Same head: snoozed tombstone, excluded from batch merge plan.
    expect(effectiveQueueRuntimeEntry(itemA, runtime[itemA.id])?.phase).toBe("snoozed");
    expect(partitionFactoryQueue([itemA], runtime).batchPlan.eligible).toHaveLength(0);

    // Head advances to HEAD_B: wakes up automatically and becomes eligible again.
    const prHeadB = makePr({
      number: 10,
      revision: { headOid: HEAD_B, baseOid: BASE_OID },
      localState: {
        ...prHeadA.localState!,
        reviewCoverage: {
          ...prHeadA.localState!.reviewCoverage!,
          reviewedHead: HEAD_B,
          currentHead: HEAD_B,
        },
      },
    });
    const itemB = buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row: makeRow(prHeadB),
    });
    expect(effectiveQueueRuntimeEntry(itemB, runtime[itemB.id])).toBeUndefined();
    expect(partitionFactoryQueue([itemB], runtime).batchPlan.eligible).toHaveLength(1);
  });

  it("preserves pinned rail ordering across refreshes and advances nextOpenQueueItemId past tombstones", () => {
    const items = [1, 2, 3].map((n) => buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row: makeRow(makePr({ number: n, activity: { checks: "passed", updatedAt: 1000 * n } })),
    }));
    const pinned = [items[2]!.id, items[0]!.id, items[1]!.id];
    const runtime: Record<string, FactoryQueueRuntimeEntry | undefined> = {
      [items[2]!.id]: { phase: "merged", tombLabel: "Merged into main" },
    };

    const partition = partitionFactoryQueue(items, runtime, pinned);
    expect(partition.ready.map((i) => i.id)).toEqual(pinned);
    expect(nextOpenQueueItemId(partition.railOrder, runtime, items[2]!.id)).toBe(items[0]!.id);
    expect(nextOpenQueueItemId(partition.railOrder, runtime, items[1]!.id)).toBe(items[0]!.id);
  });

  it("partitions a large 240-PR fleet across 16 projects in linearithmic time (<100ms)", () => {
    const items: FactoryQueueItem[] = [];
    for (let p = 0; p < 16; p++) {
      for (let n = 1; n <= 15; n++) {
        const pr = makePr({
          number: n,
          draft: n % 5 === 0,
          activity: { checks: n % 4 === 0 ? "failed" : "passed", updatedAt: 1_790_000_000_000 + p * 1000 + n },
        });
        items.push(buildFactoryQueueItem({
          projectKey: `directory:/example/project-${p}`,
          projectLabel: `Project ${p}`,
          row: makeRow(pr),
        }));
      }
    }

    const start = performance.now();
    const partition = partitionFactoryQueue(items, {});
    const elapsedMs = performance.now() - start;

    expect(partition.ready.length + partition.needs.length + partition.background.length).toBe(240);
    expect(partition.batchPlan.eligible.length).toBe(partition.ready.length);
    expect(elapsedMs).toBeLessThan(100);
  });
});
