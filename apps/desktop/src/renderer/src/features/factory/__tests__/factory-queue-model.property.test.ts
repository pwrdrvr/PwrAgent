import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FactoryChangeSummary,
  FactoryEvidenceSnapshot,
  FactoryProjectPullRequest,
} from "@pwragent/shared/factory-projection";
import { factoryKanbanColumn, prStatus, type FactoryRow } from "../factory-board";
import { classifyTimelineGroup, projectFactoryTimeline } from "../factory-dwell";
import {
  buildFactoryQueueItem,
  effectiveQueueRuntimeEntry,
  enterRunsFactoryPrimary,
  factoryRowsWaitingOnHumanPrs,
  isTombstonePhase,
  nextOpenQueueItemId,
  partitionFactoryQueue,
  projectQueueItemToBoardRow,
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

  // Counterexample from a real queue: Dependabot bumps filled Needs you as "Can't undo"
  // while the operator's own PR was already rewriting the same manifests.
  it("ranks bot dependency bumps as reviews, keeps their merge sign-off, and parks the ones a human PR overlaps", () => {
    const human = makePr({
      number: 7,
      title: "chore: modernize dependencies",
      activity: { checks: "passed", updatedAt: 1_790_000_000_000, changedFiles: ["package.json", "pnpm-lock.yaml", "src/app.ts"] },
    });
    const overlapping = makePr({
      number: 15,
      title: "chore(deps-dev): bump ts-jest from 29.1.2 to 29.4.14",
      activity: {
        checks: "passed", author: "app/dependabot", isBot: true, updatedAt: 1_790_000_100_000,
        changedFiles: ["package.json", "pnpm-lock.yaml"],
      },
    });
    const separate = makePr({
      number: 21,
      title: "chore(deps): bump aggregate-error from 3.1.0 to 5.0.0",
      activity: {
        checks: "passed", author: "app/dependabot", isBot: true, updatedAt: 1_790_000_200_000,
        changedFiles: ["packages/writer/package.json"],
      },
    });
    // `prStatus` gives a green, review-covered PR the Waiting lane, not Needs you.
    const rows = [human, overlapping, separate].map((pr): FactoryRow => ({ ...makeRow(pr), lane: "Waiting" }));
    const waiting = factoryRowsWaitingOnHumanPrs(rows);
    expect([...waiting]).toEqual([[15, 7]]);
    const [humanItem, overlappingItem, separateItem] = rows.map((row) => buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row,
      waitingOnPr: waiting.get(row.pr!.number),
    }));

    expect(humanItem!).toMatchObject({ section: "needs_you", reasonKind: "needs_review", requiresAck: true });
    expect(separateItem!).toMatchObject({
      section: "needs_you", reasonKind: "needs_review", requiresAck: true, reasonLine: "CI green · dependency update",
    });
    // Both are green and review-covered, so the Board would call them ready without the queue's hold.
    expect(factoryKanbanColumn(projectQueueItemToBoardRow(separateItem!))).toBe("Needs you");
    expect(factoryKanbanColumn(projectQueueItemToBoardRow(overlappingItem!))).not.toBe("Ready to land");
    expect(classifyTimelineGroup(projectQueueItemToBoardRow(overlappingItem!))).not.toBe("ready");
    expect(overlappingItem!).toMatchObject({
      section: "background", requiresAck: true, canDirectMerge: true, reasonLine: "Waiting on #7 · same dependency files",
    });
    expect(partitionFactoryQueue([humanItem!, overlappingItem!, separateItem!], {}).needs.map((item) => item.row.pr!.number))
      .toEqual([7, 21]);
  });

  // Enter must never merge, but a sign-off PR whose primary is "fix CI" should still answer Enter.
  it("lets bare Enter run a sign-off PR's primary action only when that action is not a merge", () => {
    const build = (number: number, checks: "passed" | "failed", changedFiles: string[]) => buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row: makeRow(makePr({ number, activity: { checks, updatedAt: 1_790_000_000_000, changedFiles } })),
    });
    const failingBump = build(61, "failed", ["package.json"]);
    const greenBump = build(62, "passed", ["package.json"]);
    const readyDocs = build(63, "passed", ["docs/guide.md"]);

    expect(failingBump).toMatchObject({ requiresAck: true, canDirectMerge: false, reasonKind: "blocked" });
    expect(enterRunsFactoryPrimary(failingBump)).toBe(true);
    expect(greenBump).toMatchObject({ requiresAck: true, canDirectMerge: true });
    expect(enterRunsFactoryPrimary(greenBump)).toBe(false);
    expect(readyDocs.section).toBe("ready");
    expect(enterRunsFactoryPrimary(readyDocs)).toBe(false);
  });

  it("wakes up a session-snoozed PR automatically as soon as headOid advances", () => {
    const prHeadA = makePr({
      number: 10,
      revision: { headOid: HEAD_A, baseOid: BASE_OID },
      activity: { checks: "passed", review: "approved", updatedAt: 1_790_000_000_000, changedFiles: ["src/a.ts"] },
    });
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
      activity: { checks: "passed", review: "approved", updatedAt: 1_790_000_000_000, changedFiles: ["src/a.ts"] },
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
      row: makeRow(makePr({ number: n, activity: { checks: "passed", updatedAt: 1000 * n, changedFiles: [`src/file-${n}.ts`] } })),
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

  it("never disagrees across Queue, Batch Merge, Kanban Ready to land, and Timeline Ready, not queued on Can't-undo / held PRs, and keeps pacing counts mutually exclusive", () => {
    const prSpecArb = fc.record({
      checks: fc.constantFrom<"passed" | "failed" | "pending">("passed", "failed", "pending"),
      draft: fc.boolean(),
      conflict: fc.boolean(),
      reviewed: fc.boolean(),
      isMigration: fc.boolean(),
      isDependency: fc.boolean(),
      alwaysHuman: fc.boolean(),
      running: fc.boolean(),
      withEvidence: fc.boolean(),
    });

    fc.assert(
      fc.property(fc.array(prSpecArb, { minLength: 1, maxLength: 12 }), (specs) => {
        const now = 1_790_000_000_000;
        const items: FactoryQueueItem[] = [];
        for (let i = 0; i < specs.length; i++) {
          const spec = specs[i]!;
          const prNumber = i + 1;
          const pr = makePr({
            number: prNumber,
            draft: spec.draft,
            activity: { checks: spec.checks, updatedAt: now - (i + 1) * 60_000 },
            localState: {
              threads: [],
              agentRunning: spec.running,
              snoozed: false,
              settled: false,
              mergeable: spec.conflict ? "conflicting" : "mergeable",
              managedReview: spec.reviewed ? "settled" : undefined,
              reviewCoverage: spec.reviewed
                ? {
                  mode: "substantial",
                  verdict: "covered",
                  reasonCode: "exact_head",
                  reason: "Reviewed current head",
                  reviewedHead: HEAD_A,
                  currentHead: HEAD_A,
                  judgedBy: "exact",
                }
                : undefined,
            },
          });
          const evidence: FactoryEvidenceSnapshot | undefined = spec.withEvidence
            ? {
              pullRequest: pr,
              revision: { headOid: HEAD_A, baseOid: BASE_OID },
              revisionState: "current",
              ci: spec.checks === "failed" ? "failed" : spec.checks === "pending" ? "pending" : "passed",
              review: "absent",
              reviewCoverage: "complete",
              candidate: { kind: "none" },
              digest: `ev-${prNumber}`,
              receipts: [],
            }
            : undefined;
          const status = prStatus(pr, evidence);
          const row: FactoryRow = {
            key: `github:repo-1:${prNumber}`,
            title: pr.title,
            context: `#${prNumber}`,
            pr,
            ...(evidence ? { evidence } : {}),
            ...status,
          };
          const change: FactoryChangeSummary = spec.isMigration
            ? {
              files: [{ path: "packages/sqlite-storage/migrations/042_drop.sql", additions: 12, deletions: 0 }],
              additions: 12,
              deletions: 0,
              changedFiles: 1,
              truncated: false,
              visualProof: false,
            }
            : spec.isDependency
              ? {
                files: [{ path: "package.json", additions: 1, deletions: 1 }],
                additions: 1,
                deletions: 1,
                changedFiles: 1,
                truncated: false,
                visualProof: false,
              }
              : {
                files: [{ path: "src/app.ts", additions: 10, deletions: 2 }],
                additions: 10,
                deletions: 2,
                changedFiles: 1,
                truncated: false,
                visualProof: false,
              };

          items.push(buildFactoryQueueItem({
            projectKey: "directory:/example/aster",
            projectLabel: "Aster",
            row,
            evidence,
            change,
            policyAlwaysHumanMatches: spec.alwaysHuman ? ["src/app.ts"] : [],
          }));
        }

        const partition = partitionFactoryQueue(items, {});
        const boardRows = items.map(projectQueueItemToBoardRow);
        const timeline = projectFactoryTimeline({ rows: boardRows, anchorNowMs: now });
        const timelineReadyKeys = new Set(
          (timeline.groups.find((group) => group.key === "ready")?.rows ?? []).map((row) => row.row.key),
        );
        const batchReadyNumbers = new Set(partition.batchPlan.eligible.map((entry) => entry.prNumber));
        const queueReadyNumbers = new Set(partition.ready.map((item) => item.row.pr!.number));

        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          const boardRow = boardRows[i]!;
          const kanbanCol = factoryKanbanColumn(boardRow);
          const prNumber = item.row.pr!.number;

          // 1. Any Can't-undo or sign-off (migration / always-human / dependency) PR is NEVER Ready to land anywhere.
          if (item.reasonKind === "cant_undo" || (item.requiresAck && item.section !== "ready")) {
            expect(kanbanCol).not.toBe("Ready to land");
            expect(classifyTimelineGroup(boardRow)).not.toBe("ready");
            expect(timelineReadyKeys.has(boardRow.key)).toBe(false);
            expect(queueReadyNumbers.has(prNumber)).toBe(false);
            expect(batchReadyNumbers.has(prNumber)).toBe(false);
          }

          // 2. Ready to land cards on Kanban must never display "Landing evidence incomplete".
          if (kanbanCol === "Ready to land") {
            expect(boardRow.reason).not.toBe("Landing evidence incomplete");
          }
        }

        // 3. Pacing counts are strictly mutually exclusive and sum to total items.
        const waitingCount = partition.ready.length + partition.needs.length;
        expect(waitingCount + partition.activeBackgroundCount + partition.draftCount).toBe(items.length);

        // 4. Held reasons never embed middle dots that would collide with " · " separator in Merge All sheet.
        for (const held of partition.batchPlan.held) {
          expect(held.reason).not.toContain("·");
        }
      }),
      { numRuns: 100 },
    );
  });

  it("never fails open on unobserved/truncated files or unselected policy/migration PRs, and gates Can't-undo direct merge on passing CI, covered review, and confirmed mergeability", () => {
    // 1. Unselected PR without changedFiles observed fails closed out of Ready to land and Batch Merge.
    const unobservedPr = makePr({
      number: 801,
      activity: { checks: "passed", review: "approved", updatedAt: 1_790_000_000_000 },
    });
    const unobservedItem = buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row: makeRow(unobservedPr),
    });
    expect(unobservedItem.section).toBe("needs_you");
    expect(unobservedItem.canDirectMerge).toBe(false);
    expect(partitionFactoryQueue([unobservedItem], {}).batchPlan.eligible).toHaveLength(0);

    // 2. Truncated (>100 files) PR fails closed into Can't-undo (held from Ready/Batch Merge, ackable single-PR when gates pass).
    const truncatedPr = makePr({
      number: 802,
      activity: {
        checks: "passed",
        review: "approved",
        updatedAt: 1_790_000_000_000,
        changedFiles: ["src/a.ts"],
        changedFilesTruncated: true,
      },
    });
    const truncatedItem = buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row: makeRow(truncatedPr),
    });
    expect(truncatedItem.section).toBe("needs_you");
    expect(truncatedItem.reasonKind).toBe("cant_undo");
    expect(truncatedItem.requiresAck).toBe(true);
    expect(truncatedItem.canDirectMerge).toBe(true);
    expect(partitionFactoryQueue([truncatedItem], {}).batchPlan.eligible).toHaveLength(0);

    // 3. Unselected PR with always-human or migration path in activity.changedFiles (no detail fetched) is Can't-undo across all views.
    const unselectedMigration = buildFactoryQueueItem({
      projectKey: "directory:/example/aster",
      projectLabel: "Aster",
      row: makeRow(makePr({
        number: 803,
        activity: {
          checks: "passed",
          review: "approved",
          updatedAt: 1_790_000_000_000,
          changedFiles: ["packages/sqlite-storage/migrations/042_token.sql"],
        },
      })),
    });
    expect(unselectedMigration.section).toBe("needs_you");
    expect(unselectedMigration.reasonKind).toBe("cant_undo");
    expect(factoryKanbanColumn(projectQueueItemToBoardRow(unselectedMigration))).toBe("Needs you");
    expect(partitionFactoryQueue([unselectedMigration], {}).batchPlan.eligible).toHaveLength(0);

    // 4. Property: Can't-undo PRs NEVER allow direct merge when CI is non-passing (including current evidence failure),
    //    review is uncovered/missing, open findings exist, or mergeability is unknown/conflicting.
    fc.assert(
      fc.property(
        fc.constantFrom<"passed" | "pending" | "failed" | "absent">("passed", "pending", "failed", "absent"),
        fc.constantFrom<"none" | "failed_evidence" | "passed_evidence">("none", "failed_evidence", "passed_evidence"),
        fc.boolean(),
        fc.constantFrom<"mergeable" | "conflicting" | "unknown">("mergeable", "conflicting", "unknown"),
        fc.boolean(),
        (activityChecks, evidenceMode, reviewCovered, mergeable, hasOpenFindings) => {
          const pr = makePr({
            number: 804,
            activity: {
              checks: activityChecks,
              updatedAt: 1_790_000_000_000,
              changedFiles: ["packages/sqlite-storage/migrations/042_token.sql"],
            },
            localState: {
              threads: [],
              agentRunning: false,
              snoozed: false,
              settled: false,
              mergeable,
              managedReview: hasOpenFindings ? "open_findings" : reviewCovered ? "settled" : undefined,
              openReviewFindings: hasOpenFindings ? 1 : 0,
              reviewCoverage: reviewCovered
                ? {
                  mode: "substantial",
                  verdict: "covered",
                  reasonCode: "exact_head",
                  reason: "Managed review covers current head.",
                  reviewedHead: HEAD_A,
                  currentHead: HEAD_A,
                  judgedBy: "exact",
                }
                : undefined,
            },
          });
          const evidence = evidenceMode === "none"
            ? undefined
            : {
              pullRequest: pr,
              revision: pr.revision!,
              revisionState: "current" as const,
              ci: evidenceMode === "failed_evidence" ? "failed" as const : "passed" as const,
              review: "absent" as const,
              reviewCoverage: "complete" as const,
              candidate: { kind: "none" as const },
              digest: "ev-804",
              receipts: [],
            };
          const item = buildFactoryQueueItem({
            projectKey: "directory:/example/aster",
            projectLabel: "Aster",
            row: makeRow(pr),
            evidence,
          });
          const effectiveCiPassed = evidenceMode === "failed_evidence"
            ? false
            : evidenceMode === "passed_evidence"
              ? true
              : activityChecks === "passed";
          const expectedDirectMerge = effectiveCiPassed && reviewCovered && mergeable === "mergeable" && !hasOpenFindings;
          expect(item.canDirectMerge).toBe(expectedDirectMerge);
        },
      ),
      { numRuns: 80 },
    );
  });
});

it("ranks owned and human failures ahead of unowned bots even across rail refreshes", () => {
  const make = (number: number, isBot: boolean, updatedAt: number) => buildFactoryQueueItem({
    projectKey: "directory:/aster", projectLabel: "Aster",
    row: makeRow(makePr({ number, activity: { isBot, updatedAt, checks: "failed" } })),
  });
  const bot = make(4255, true, 100);
  const human = make(5083, false, 200);
  expect(bot.isBot).toBe(true);
  expect(partitionFactoryQueue([bot, human], {}, [bot.id, human.id]).needs.map((item) => item.id)).toEqual([human.id, bot.id]);
});

it("v3.1 property: unowned bots NEVER sort above humans/owned threads in Needs you, regardless of reason or timestamp", () => {
  const itemSpecArb = fc.record({
    isBot: fc.boolean(),
    hasThread: fc.boolean(),
    checks: fc.constantFrom<"passed" | "failed">("passed", "failed"),
    conflict: fc.boolean(),
    isMigration: fc.boolean(),
    updatedAt: fc.integer({ min: 1_700_000_000_000, max: 1_790_000_000_000 }),
  });

  fc.assert(
    fc.property(fc.array(itemSpecArb, { minLength: 2, maxLength: 12 }), (specs) => {
      const items = specs.map((spec, idx) => {
        const pr = makePr({
          number: idx + 1,
          activity: {
            isBot: spec.isBot,
            author: spec.isBot ? "dependabot[bot]" : "alice",
            checks: spec.checks,
            updatedAt: spec.updatedAt,
            changedFiles: spec.isMigration ? ["packages/sqlite-storage/src/migrations/0199.sql"] : ["src/app.ts"],
          },
          localState: {
            threads: spec.hasThread
              ? [{ threadRef: `pwragent://thread/t-${idx + 1}?backend=codex`, running: false, snoozed: false, settled: false }]
              : [],
            agentRunning: false,
            snoozed: false,
            settled: false,
            mergeable: spec.conflict ? "conflicting" : "mergeable",
          },
        });
        return buildFactoryQueueItem({
          projectKey: "directory:/aster",
          projectLabel: "Aster",
          row: makeRow(pr),
        });
      });

      const partition = partitionFactoryQueue(items, {});
      let seenUnownedBot = false;
      for (const item of partition.needs) {
        const isUnownedBot = item.isBot && !item.hasOwningThread;
        if (isUnownedBot) {
          seenUnownedBot = true;
        } else {
          expect(seenUnownedBot).toBe(false);
        }
      }
    }),
    { numRuns: 80 },
  );
});

it("v3.1 property: unified rollbackRisk never contradicts Careful/High dependency or migration changes and never emits 'not assessed'", () => {
  const fileKindArb = fc.constantFrom("docs", "deps_runtime", "migration", "logic");
  const checksArb = fc.constantFrom<"passed" | "failed" | "pending">("passed", "failed", "pending");

  fc.assert(
    fc.property(fileKindArb, checksArb, (fileKind, checks) => {
      const files = fileKind === "docs"
        ? [{ path: "docs/guide.md", additions: 10, deletions: 2 }]
        : fileKind === "deps_runtime"
          ? [
            { path: "package.json", additions: 1, deletions: 1 },
            { path: "pnpm-lock.yaml", additions: 140, deletions: 132 },
          ]
          : fileKind === "migration"
            ? [{ path: "packages/sqlite-storage/src/migrations/0199.sql", additions: 25, deletions: 0 }]
            : [{ path: "src/core/engine.ts", additions: 42, deletions: 18 }];
      const pr = makePr({
        number: 42,
        title: fileKind === "deps_runtime" ? "Bump react from 18 to 19" : "Update change",
        activity: {
          checks,
          updatedAt: 1_790_000_000_000,
          files,
          changedFiles: files.map((f) => f.path),
        },
        localState: {
          threads: [],
          agentRunning: false,
          snoozed: false,
          settled: false,
          mergeable: "mergeable",
        },
      });
      const item = buildFactoryQueueItem({
        projectKey: "directory:/aster",
        projectLabel: "Aster",
        row: makeRow(pr),
      });

      expect(item.rollbackRisk.reasons.length).toBeGreaterThan(0);
      expect(item.rollbackRisk.reasons.length).toBeLessThanOrEqual(4);
      for (const reason of item.rollbackRisk.reasons) {
        expect(reason.toLowerCase()).not.toContain("not assessed");
      }
      if (fileKind === "deps_runtime") {
        expect(item.rollbackRisk.value).toBe("Careful · Deps");
        expect(item.rollbackRisk.tone).not.toBe("ok");
        expect(item.rollbackRisk.word).not.toBe("Low");
      }
      if (fileKind === "migration") {
        expect(item.rollbackRisk.tone).toBe("bad");
        expect(item.rollbackRisk.word).toBe("High");
      }
    }),
    { numRuns: 60 },
  );
});
