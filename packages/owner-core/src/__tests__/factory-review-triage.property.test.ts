import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createFactoryGlobMatcher,
  matchesFactoryGlob,
  type FactoryObserveEntry,
  type FactoryPolicy,
  type FactoryRun,
} from "@pwragent/shared/factory-autopilot";
import {
  FACTORY_REVIEW_HUNK_CATEGORIES,
  FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT,
  FACTORY_REVIEW_MAX_FILES_PER_BATCH,
  FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH,
  FACTORY_REVIEW_MAX_HUNKS_PER_UNIT_SPLIT,
  type FactoryReviewHunkCategory,
  type FactoryReviewTriageFinding,
  type FactoryReviewTriageSnapshot,
} from "@pwragent/shared/factory-review-triage";
import {
  FactoryAutopilotEngine,
  type FactoryAutopilotStore,
} from "../factory-autopilot-engine";
import { buildManagedReviewScope } from "../factory-autopilot-review";
import { defaultFactoryPolicy, parseFactoryPolicy } from "../factory-policy";
import {
  buildBatchScoringRequest,
  buildHunkTagDecisionRequest,
  buildReviewTriageSnapshot,
  capBatchFindings,
  parseUnifiedDiffToUnits,
  resolveReviewDiffScope,
  routeReviewBatches,
  type BatchScoreCandidate,
} from "../factory-review-triage";

// Pure in-memory property tests; default 40 runs keeps CI fast, MBT_RUNS overrides locally.
const MBT_RUNS = (() => {
  const parsed = Number.parseInt(process.env.MBT_RUNS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 40;
})();

const HEADS = [
  "1111111111111111111111111111111111111111",
  "2222222222222222222222222222222222222222",
  "3333333333333333333333333333333333333333",
  "4444444444444444444444444444444444444444",
] as const;
const BASE_OID = "9999999999999999999999999999999999999999";

class InMemoryFactoryAutopilotStore implements FactoryAutopilotStore {
  private readonly runs = new Map<string, FactoryRun>();
  private readonly observe = new Map<string, FactoryObserveEntry>();

  readRun(projectKey: string, runId: string): FactoryRun | undefined {
    const run = this.runs.get(`${projectKey}::${runId}`);
    return run ? structuredClone(run) : undefined;
  }

  readRunBySource(projectKey: string, sourceKey: string): FactoryRun | undefined {
    for (const run of this.runs.values()) {
      if (run.projectKey === projectKey && run.sourceKey === sourceKey) {
        return structuredClone(run);
      }
    }
    return undefined;
  }

  listRuns(projectKey: string, limit = 100): FactoryRun[] {
    return [...this.runs.values()]
      .filter((run) => run.projectKey === projectKey)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((run) => structuredClone(run));
  }

  listRunsByPrNumber(prNumber: number, limit = 50): FactoryRun[] {
    return [...this.runs.values()]
      .filter((run) => run.prNumber === prNumber)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((run) => structuredClone(run));
  }

  saveRunAndObserveEntries(
    previousRevision: number | undefined,
    nextRun: FactoryRun,
    newObserveEntries: readonly FactoryObserveEntry[],
  ): void {
    const key = `${nextRun.projectKey}::${nextRun.id}`;
    const existing = this.runs.get(key);
    if (previousRevision !== undefined && existing && existing.revision !== previousRevision) {
      throw new Error(`Revision conflict for ${nextRun.id}`);
    }
    this.runs.set(key, structuredClone(nextRun));
    for (const entry of newObserveEntries) {
      const obsKey = `${entry.projectKey}::${entry.runId}::${entry.dedupKey}`;
      if (!this.observe.has(obsKey)) {
        this.observe.set(obsKey, structuredClone(entry));
      }
    }
  }

  listObserveEntries(projectKey: string, sinceMs: number, limit = 200): FactoryObserveEntry[] {
    return [...this.observe.values()]
      .filter((entry) => entry.projectKey === projectKey && entry.createdAt >= sinceMs)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((entry) => structuredClone(entry));
  }

  resolveObserveEntry(
    projectKey: string,
    entryId: string,
    outcome: { personAction: string; agreed: boolean; reverted?: boolean; resolvedAt: number },
  ): FactoryObserveEntry | undefined {
    for (const [key, entry] of this.observe.entries()) {
      if (entry.projectKey === projectKey && entry.id === entryId) {
        const updated: FactoryObserveEntry = { ...entry, ...outcome };
        this.observe.set(key, updated);
        return structuredClone(updated);
      }
    }
    return undefined;
  }
}

const categoryArb = fc.constantFrom<FactoryReviewHunkCategory>(...FACTORY_REVIEW_HUNK_CATEGORIES);
const hexShaArb = fc.stringMatching(/^[0-9a-f]{40}$/);

function makePolicy(overrides?: {
  mode?: FactoryPolicy["autopilot"]["mode"];
  alwaysHuman?: string[];
  maxAgentBatches?: number;
  threshold?: number;
  concernThreshold?: number;
  driftThreshold?: number;
  laterRounds?: "new_diff" | "full_diff";
}): FactoryPolicy {
  const base = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: BASE_OID,
    found: true,
  });
  return {
    ...base,
    autopilot: {
      ...base.autopilot,
      mode: overrides?.mode ?? "enforce",
    },
    review: {
      ...base.review,
      ...(overrides?.maxAgentBatches !== undefined ? { maxAgentBatches: overrides.maxAgentBatches } : {}),
      ...(overrides?.threshold !== undefined ? { threshold: overrides.threshold } : {}),
      ...(overrides?.concernThreshold !== undefined ? { concernThreshold: overrides.concernThreshold } : {}),
      ...(overrides?.driftThreshold !== undefined ? { driftThreshold: overrides.driftThreshold } : {}),
      ...(overrides?.laterRounds !== undefined ? { laterRounds: overrides.laterRounds } : {}),
    },
    seats: {
      ...base.seats,
      alwaysHuman: overrides?.alwaysHuman ?? base.seats.alwaysHuman,
    },
  };
}

function makeTriageForHead(options: {
  headOid: string;
  lastReviewedHeadOid?: string;
  lastReviewedIsAncestor?: boolean;
  protectedPaths?: string[];
  findings?: FactoryReviewTriageFinding[];
  previousCommits?: FactoryReviewTriageSnapshot["commitsTable"];
  triagedAt: number;
}): FactoryReviewTriageSnapshot {
  const protectedPaths = options.protectedPaths ?? [];
  const findings = options.findings ?? [];
  const files = protectedPaths.length > 0 ? protectedPaths : ["src/retry.ts"];
  const policy = makePolicy({
    alwaysHuman: protectedPaths.length > 0 ? ["**/auth/**"] : [],
  });
  const routing = routeReviewBatches({
    candidates: [
      {
        category: protectedPaths.length > 0 ? "auth" : "logic",
        hunks: 3,
        files,
        score: findings.length > 0 ? 0.82 : 0.14,
        note: protectedPaths.length > 0 ? "Protected auth path." : "Small bounded change.",
      },
    ],
    allChangedFiles: files,
    policy,
  });
  const scopeResolution = resolveReviewDiffScope({
    headOid: options.headOid,
    baseOid: BASE_OID,
    lastReviewedHeadOid: options.lastReviewedHeadOid,
    lastReviewedIsAncestor: options.lastReviewedIsAncestor ?? true,
    laterRounds: "new_diff",
    commitsSinceLastReview: 1,
    totalPrCommits: 1,
  });

  return buildReviewTriageSnapshot({
    scopeResolution,
    commitMessage: `Commit ${options.headOid.slice(0, 7)}`,
    unitMode: "hunks",
    totalUnits: 3,
    claims: {
      intent: "Update retry policy",
      statedRisk: "Low",
      touchedAreas: ["logic"],
    },
    routing,
    tier1: {
      provider: "local_clef",
      modelLabel: "Clef (local)",
      calls: 2,
      estimatedUsd: 0,
      durationMs: 1200,
    },
    tier2: {
      estimatedUsd: findings.length > 0 ? 0.14 : 0,
      statusLabel: findings.length > 0 ? "done" : "skipped",
    },
    findings,
    previousCommits: options.previousCommits,
    now: options.triagedAt,
  });
}

describe("factory review triage properties & MBT", () => {
  it("always falls back to full diff when lastReviewedHeadOid is not an ancestor (even with 1 commit)", () => {
    fc.assert(
      fc.property(
        hexShaArb,
        hexShaArb,
        fc.integer({ min: 1, max: 25 }),
        fc.constantFrom<boolean | undefined>(false, undefined),
        (headOid, lastReviewedHeadOid, commitsSinceLastReview, isAncestor) => {
          fc.pre(headOid !== lastReviewedHeadOid);
          const resolved = resolveReviewDiffScope({
            headOid,
            baseOid: BASE_OID,
            lastReviewedHeadOid,
            lastReviewedIsAncestor: isAncestor,
            commitsSinceLastReview,
            totalPrCommits: commitsSinceLastReview,
            laterRounds: "new_diff",
          });
          expect(resolved.scope).toBe("full_fallback");
          expect(resolved.diffScope).toBe("full_diff");
          expect(resolved.rangeFrom).toBe(BASE_OID);

          const managed = buildManagedReviewScope(
            {
              baseOid: BASE_OID,
              policy: makePolicy({ laterRounds: "new_diff" }),
              prNumber: 282,
              review: {
                round: 1,
                maxRounds: 3,
                lastReviewedHeadOid,
                openBlockers: 0,
                postedFindingKeys: [],
                roundCapHit: false,
                stewardPushes: 0,
                settled: false,
              },
            },
            headOid,
            2,
            {
              lastReviewedIsAncestor: isAncestor,
              commitsSinceLastReview,
            },
          );
          expect(managed.triageScope).toBe("full_fallback");
          expect(managed.diffScope).toBe("full_diff");
        },
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("uses delta scope iff lastReviewedHeadOid is a proven ancestor and laterRounds is new_diff", () => {
    fc.assert(
      fc.property(
        hexShaArb,
        hexShaArb,
        fc.integer({ min: 1, max: 50 }),
        fc.constantFrom<"new_diff" | "full_diff">("new_diff", "full_diff"),
        (headOid, lastReviewedHeadOid, commitsSinceLastReview, laterRounds) => {
          fc.pre(headOid !== lastReviewedHeadOid);
          const resolved = resolveReviewDiffScope({
            headOid,
            baseOid: BASE_OID,
            lastReviewedHeadOid,
            lastReviewedIsAncestor: true,
            commitsSinceLastReview,
            totalPrCommits: commitsSinceLastReview,
            laterRounds,
          });
          if (laterRounds === "new_diff") {
            expect(resolved.scope).toBe("delta");
            expect(resolved.diffScope).toBe("new_diff");
            expect(resolved.rangeFrom).toBe(lastReviewedHeadOid);
            expect(resolved.commitCount).toBe(commitsSinceLastReview);
          } else {
            expect(resolved.diffScope).toBe("full_diff");
            expect(resolved.rangeFrom).toBe(BASE_OID);
          }
        },
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("never skips or clears alwaysHuman protected paths at Tier 1 regardless of score or cap", () => {
    const protectedCandidateArb = fc.record({
      category: categoryArb,
      hunks: fc.integer({ min: 1, max: 30 }),
      score: fc.double({ min: 0, max: 1, noNaN: true }),
      concernScore: fc.double({ min: 0, max: 1, noNaN: true }),
      driftScore: fc.double({ min: 0, max: 1, noNaN: true }),
      riskScore: fc.double({ min: 0, max: 1, noNaN: true }),
    });

    fc.assert(
      fc.property(
        fc.array(protectedCandidateArb, { minLength: 1, maxLength: 8 }),
        fc.double({ min: 0.1, max: 0.99, noNaN: true }),
        fc.integer({ min: 1, max: FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT }),
        (items, threshold, maxAgentBatches) => {
          const seen = new Set<FactoryReviewHunkCategory>();
          const candidates: BatchScoreCandidate[] = [];
          for (const item of items) {
            if (seen.has(item.category)) continue;
            seen.add(item.category);
            const isProtected = candidates.length === 0;
            candidates.push({
              category: item.category,
              hunks: item.hunks,
              files: isProtected ? ["packages/auth/token-signer.ts"] : [`src/${item.category}/mod.ts`],
              score: isProtected ? 0 : item.score,
              concernScore: isProtected ? 0 : item.concernScore,
              driftScore: isProtected ? 0 : item.driftScore,
              riskScore: isProtected ? 0 : item.riskScore,
              note: "Scored batch.",
            });
          }

          const policy = makePolicy({
            alwaysHuman: ["**/auth/**"],
            threshold,
            maxAgentBatches,
          });
          const routing = routeReviewBatches({
            candidates,
            allChangedFiles: candidates.flatMap((c) => c.files),
            policy,
          });

          const protectedBatch = routing.batches.find((b) => b.alwaysHumanMatches.length > 0);
          expect(protectedBatch).toBeDefined();
          expect(protectedBatch?.route).toBe("human");
          expect(protectedBatch?.route).not.toBe("clear");
          expect(protectedBatch?.route).not.toBe("skip");
          expect(routing.protectedPaths).toContain("packages/auth/token-signer.ts");
          expect(routing.tier2SkippedClean).toBe(false);

          const scopeResolution = resolveReviewDiffScope({
            headOid: HEADS[0],
            baseOid: BASE_OID,
            laterRounds: "new_diff",
            totalPrCommits: 1,
          });

          const snapshot = buildReviewTriageSnapshot({
            scopeResolution,
            commitMessage: "Auth change",
            unitMode: "hunks",
            totalUnits: candidates.reduce((sum, c) => sum + c.hunks, 0),
            claims: { intent: "Test", statedRisk: "Low", touchedAreas: ["auth"] },
            routing,
            tier1: { provider: "local_clef", modelLabel: "Clef (local)", calls: 2, estimatedUsd: 0, durationMs: 400 },
            tier2: { estimatedUsd: 0, statusLabel: "human required" },
            findings: [],
            now: 1_790_000_000_000,
          });

          expect(snapshot.tier2SkippedClean).toBe(false);
          expect(snapshot.verdict).toBe("human_required");
          expect(snapshot.verdict).not.toBe("clean");
        },
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("strictly enforces maxAgentBatches cap and picks the highest-scoring non-protected flagged batches", () => {
    const scoredSetArb = fc.tuple(
      fc.shuffledSubarray([...FACTORY_REVIEW_HUNK_CATEGORIES], { minLength: 3, maxLength: 8 }),
      fc.array(fc.double({ min: 0.5, max: 1, noNaN: true }), { minLength: 8, maxLength: 8 }),
      fc.integer({ min: 1, max: 4 }),
      fc.double({ min: 0.2, max: 0.8, noNaN: true }),
    );

    fc.assert(
      fc.property(scoredSetArb, ([categories, scores, maxAgentBatches, threshold]) => {
        const candidates: BatchScoreCandidate[] = categories.map((category, idx) => ({
          category,
          hunks: idx + 1,
          files: [`src/mod-${idx}.ts`],
          score: scores[idx] ?? 0.5,
          note: `Batch ${category}`,
        }));

        const policy = makePolicy({
          alwaysHuman: [],
          threshold,
          concernThreshold: 1,
          driftThreshold: 1,
          maxAgentBatches,
        });
        const routing = routeReviewBatches({
          candidates,
          allChangedFiles: candidates.flatMap((c) => c.files),
          policy,
        });

        expect(routing.agentBatches.length).toBeLessThanOrEqual(maxAgentBatches);

        const clampedThreshold = routing.threshold;
        const eligibleFlagged = candidates.filter((c) => {
          const rounded = Math.round(Math.max(0, Math.min(1, c.score ?? 0)) * 100) / 100;
          return rounded >= clampedThreshold;
        });
        const expectedAgentCount = Math.min(maxAgentBatches, eligibleFlagged.length);
        expect(routing.agentBatches.length).toBe(expectedAgentCount);

        const agentCategories = new Set(routing.agentBatches.map((b) => b.category));
        const minSelectedScore = routing.agentBatches.reduce(
          (min, b) => Math.min(min, b.score ?? 1),
          1,
        );
        for (const candidate of eligibleFlagged) {
          if (!agentCategories.has(candidate.category)) {
            const candidateScore = Math.round(Math.max(0, Math.min(1, candidate.score ?? 0)) * 100) / 100;
            expect(candidateScore).toBeLessThanOrEqual(minSelectedScore + 1e-12);
          }
        }
      }),
      { numRuns: MBT_RUNS },
    );
  });

  it("switches from hunk units to per-file units strictly past 60 hunks without losing files", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 15 }),
        (fileCount, hunksPerFile) => {
          const chunks: string[] = [];
          for (let f = 0; f < fileCount; f += 1) {
            chunks.push(`diff --git a/src/file${f}.ts b/src/file${f}.ts`);
            chunks.push(`--- a/src/file${f}.ts`);
            chunks.push(`+++ b/src/file${f}.ts`);
            for (let h = 0; h < hunksPerFile; h += 1) {
              chunks.push(`@@ -${h * 10 + 1},2 +${h * 10 + 1},3 @@`);
              chunks.push(` const line${h} = ${h};`);
              chunks.push(`+const added${h} = ${h + 1};`);
            }
          }
          const parsed = parseUnifiedDiffToUnits(chunks.join("\n"));
          const totalHunks = fileCount * hunksPerFile;
          if (totalHunks > FACTORY_REVIEW_MAX_HUNKS_PER_UNIT_SPLIT) {
            expect(parsed.unitMode).toBe("files");
            expect(parsed.units.length).toBe(fileCount);
          } else {
            expect(parsed.unitMode).toBe("hunks");
            expect(parsed.units.length).toBe(totalHunks);
          }
          const uniqueFiles = new Set(parsed.units.map((u) => u.path));
          expect(uniqueFiles.size).toBe(fileCount);
        },
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("caps Tier-2 findings at 3 per batch category and prioritizes blockers before comments", () => {
    const findingArb = fc.record({
      id: fc.uuid(),
      batchCategory: categoryArb,
      severity: fc.constantFrom<"block" | "comment">("block", "comment"),
      title: fc.string({ minLength: 3, maxLength: 32 }),
      location: fc.constant("src/retry.ts:42"),
      body: fc.string({ minLength: 5, maxLength: 60 }),
      status: fc.constantFrom<"final" | "running">("final", "running"),
    });

    fc.assert(
      fc.property(fc.array(findingArb, { minLength: 1, maxLength: 24 }), (findings) => {
        const capped = capBatchFindings(findings);
        const byCat = new Map<FactoryReviewHunkCategory, FactoryReviewTriageFinding[]>();
        for (const f of capped) {
          const list = byCat.get(f.batchCategory) ?? [];
          list.push(f);
          byCat.set(f.batchCategory, list);
        }
        for (const [category, list] of byCat) {
          expect(list.length).toBeLessThanOrEqual(FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH);
          const inputBlockers = findings.filter((f) => f.batchCategory === category && f.severity === "block").length;
          const outputBlockers = list.filter((f) => f.severity === "block").length;
          expect(outputBlockers).toBe(Math.min(inputBlockers, FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH));
        }
      }),
      { numRuns: MBT_RUNS },
    );
  });

  it("MBT: preserves exact-head binding, supersedes prior clearances on head move, and rejects stale triage", () => {
    type Step =
      | { kind: "push_head"; headIdx: number }
      | { kind: "steward_push"; headIdx: number }
      | { kind: "triage"; headIdx: number; protectedPath: boolean; hasBlocker: boolean }
      | { kind: "duplicate_triage" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ kind: fc.constant("push_head" as const), headIdx: fc.integer({ min: 0, max: HEADS.length - 1 }) }),
      fc.record({ kind: fc.constant("steward_push" as const), headIdx: fc.integer({ min: 0, max: HEADS.length - 1 }) }),
      fc.record({
        kind: fc.constant("triage" as const),
        headIdx: fc.integer({ min: 0, max: HEADS.length - 1 }),
        protectedPath: fc.boolean(),
        hasBlocker: fc.boolean(),
      }),
      fc.constant({ kind: "duplicate_triage" as const }),
    );

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 4, maxLength: 25 }), (steps) => {
        const store = new InMemoryFactoryAutopilotStore();
        let clock = 1_790_000_000_000;
        const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
        const policy = makePolicy({ mode: "enforce", alwaysHuman: ["**/auth/**"] });
        const projectKey = "directory:/aster";

        const attached = engine.attachOrUpdateManualPr({
          projectKey,
          repository: "northwind-labs/Aster-Factory-Fixture",
          repositoryId: "R_aster",
          prNumber: 282,
          title: "Incremental review triage",
          url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/282",
          policy,
          headOid: HEADS[0],
          baseOid: BASE_OID,
          draft: false,
          firstParty: true,
          lifecycle: "open",
          checksState: "passed",
        });

        let currentRun = attached.run;
        let lastAppliedTriage: FactoryReviewTriageSnapshot | undefined;

        for (const step of steps) {
          if (step.kind === "push_head") {
            const nextHead = HEADS[step.headIdx]!;
            const prevHead = currentRun.headOid;
            const res = engine.applyEvent(projectKey, currentRun.id, {
              kind: "pr_observed",
              prNumber: 282,
              prUrl: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/282",
              headOid: nextHead,
              baseOid: BASE_OID,
              checksState: "passed",
              at: ++clock,
            });
            currentRun = res.run;
            if (prevHead && prevHead !== nextHead) {
              lastAppliedTriage = undefined;
              if (currentRun.review.triage) {
                expect(currentRun.review.triage.tier2SkippedClean).toBe(false);
                expect(currentRun.review.triage.verdict).toBe("superseded");
                for (const row of currentRun.review.triage.commitsTable) {
                  expect(row.isHead).toBe(false);
                  expect(row.superseded).toBe(true);
                }
              }
            }
          } else if (step.kind === "steward_push") {
            const nextHead = HEADS[step.headIdx]!;
            const prevHead = currentRun.headOid ?? HEADS[0];
            if (nextHead === prevHead) continue;
            const res = engine.applyEvent(projectKey, currentRun.id, {
              kind: "steward_pushed",
              previousHeadOid: prevHead,
              headOid: nextHead,
              summary: "Addressed review finding",
              at: ++clock,
            });
            currentRun = res.run;
            lastAppliedTriage = undefined;
            if (currentRun.review.triage) {
              expect(currentRun.review.triage.tier2SkippedClean).toBe(false);
              expect(currentRun.review.triage.verdict).toBe("superseded");
              for (const row of currentRun.review.triage.commitsTable) {
                expect(row.isHead).toBe(false);
                expect(row.superseded).toBe(true);
              }
            }
          } else if (step.kind === "triage") {
            const targetHead = HEADS[step.headIdx]!;
            const findings: FactoryReviewTriageFinding[] = step.hasBlocker
              ? [{
                id: `f-${clock}`,
                batchCategory: "logic",
                severity: "block",
                title: "Retry loop can stall",
                location: "src/retry.ts:44",
                body: "Missing backoff jitter guard.",
                status: "final",
              }]
              : [];
            const triage = makeTriageForHead({
              headOid: targetHead,
              lastReviewedHeadOid: currentRun.review.lastReviewedHeadOid,
              protectedPaths: step.protectedPath ? ["packages/auth/verify.ts"] : [],
              findings,
              previousCommits: currentRun.review.triage?.commitsTable,
              triagedAt: ++clock,
            });
            const res = engine.applyEvent(projectKey, currentRun.id, {
              kind: "review_triage_completed",
              headOid: targetHead,
              triage,
              at: clock,
            });
            if (targetHead !== currentRun.headOid) {
              expect(res.changed).toBe(false);
            } else {
              currentRun = res.run;
              lastAppliedTriage = currentRun.review.triage;
              expect(currentRun.review.triage?.headOid).toBe(currentRun.headOid);
              if (step.protectedPath) {
                expect(currentRun.review.triage?.tier2SkippedClean).toBe(false);
                expect(currentRun.review.triage?.verdict).not.toBe("clean");
                expect(currentRun.stage).not.toBe("land");
              }
              const headRows = (currentRun.review.triage?.commitsTable ?? []).filter((r) => r.isHead);
              expect(headRows).toHaveLength(1);
              expect(headRows[0]?.oid).toBe(currentRun.headOid);
              expect(headRows[0]?.superseded).toBe(false);
              for (const row of currentRun.review.triage?.commitsTable ?? []) {
                if (row.oid !== currentRun.headOid) {
                  expect(row.isHead).toBe(false);
                  expect(row.superseded).toBe(true);
                }
              }
            }
          } else if (step.kind === "duplicate_triage" && lastAppliedTriage) {
            const res = engine.applyEvent(projectKey, currentRun.id, {
              kind: "review_triage_completed",
              headOid: lastAppliedTriage.headOid,
              triage: lastAppliedTriage,
              at: ++clock,
            });
            expect(res.changed).toBe(false);
          }

          if (currentRun.review.triage) {
            for (const row of currentRun.review.triage.commitsTable) {
              if (row.isHead) {
                expect(row.oid).toBe(currentRun.headOid);
              }
            }
          }
        }
      }),
      { numRuns: MBT_RUNS },
    );
  });

  it("parses review policy YAML frontmatter safely and clamps/warns on out-of-range values", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -5, max: 20 }),
        fc.double({ min: -1, max: 2, noNaN: true }),
        fc.boolean(),
        fc.constantFrom("auto", "local_clef", "typesafe_jev", "openai_decisions", "bogus_provider"),
        (maxAgentBatches, threshold, twoTierEnabled, provider) => {
          const markdown = [
            "---",
            "review:",
            `  two_tier_enabled: ${twoTierEnabled}`,
            `  max_agent_batches: ${maxAgentBatches}`,
            `  threshold: ${threshold.toFixed(2)}`,
            `  tier1_provider: ${provider}`,
            "---",
          ].join("\n");

          const { policy, warnings } = parseFactoryPolicy(markdown, {
            ref: "refs/remotes/origin/main",
            commitOid: BASE_OID,
            found: true,
          });

          expect(policy.review.twoTierEnabled).toBe(twoTierEnabled);
          expect(policy.review.maxAgentBatches).toBeGreaterThanOrEqual(1);
          expect(policy.review.maxAgentBatches).toBeLessThanOrEqual(FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT);
          expect(policy.review.threshold).toBeGreaterThanOrEqual(0);
          expect(policy.review.threshold).toBeLessThanOrEqual(1);

          if (provider === "bogus_provider") {
            expect(warnings.some((w) => w.includes("tier1_provider"))).toBe(true);
            expect(policy.review.tier1Provider).toBe("auto");
          }
          if (maxAgentBatches < 1 || maxAgentBatches > FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT) {
            expect(warnings.some((w) => w.includes("max_agent_batches"))).toBe(true);
          }
        },
      ),
      { numRuns: MBT_RUNS },
    );
  });

  describe("committed shrunk examples", () => {
    it("falls back to full diff on a 1-commit force-push where lastReviewedHeadOid is not an ancestor", () => {
      const resolved = resolveReviewDiffScope({
        headOid: HEADS[1],
        baseOid: BASE_OID,
        lastReviewedHeadOid: HEADS[0],
        lastReviewedIsAncestor: false,
        commitsSinceLastReview: 1,
        totalPrCommits: 1,
        laterRounds: "new_diff",
      });
      expect(resolved.scope).toBe("full_fallback");
      expect(resolved.diffScope).toBe("full_diff");
      expect(resolved.rangeFrom).toBe(BASE_OID);
      expect(resolved.commitCount).toBe(1);
    });

    it("never clears a 0.00-scored batch when it matches an alwaysHuman path", () => {
      const policy = makePolicy({ alwaysHuman: ["**/auth/**"] });
      const routing = routeReviewBatches({
        candidates: [
          {
            category: "auth",
            hunks: 2,
            files: ["packages/auth/session-guard.ts"],
            score: 0.0,
            note: "Comment-only edit in auth guard.",
          },
        ],
        allChangedFiles: ["packages/auth/session-guard.ts"],
        policy,
      });
      expect(routing.batches[0]?.route).toBe("human");
      expect(routing.tier2SkippedClean).toBe(false);
    });

    it("pulls a run back from land to review when a later triage on the same head detects a protected path (MBT counterexample)", () => {
      const store = new InMemoryFactoryAutopilotStore();
      let clock = 1_790_000_000_000;
      const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
      const policy = makePolicy({ mode: "enforce", alwaysHuman: ["**/auth/**"] });
      const projectKey = "directory:/aster";

      const attached = engine.attachOrUpdateManualPr({
        projectKey,
        repository: "northwind-labs/Aster-Factory-Fixture",
        repositoryId: "R_aster",
        prNumber: 282,
        title: "Protected path regression",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/282",
        policy,
        headOid: HEADS[2],
        baseOid: BASE_OID,
        draft: false,
        firstParty: true,
        lifecycle: "open",
        checksState: "passed",
      });

      const clean = engine.applyEvent(projectKey, attached.run.id, {
        kind: "review_triage_completed",
        headOid: HEADS[2],
        triage: makeTriageForHead({ headOid: HEADS[2], protectedPaths: [], triagedAt: ++clock }),
        at: clock,
      });
      expect(clean.run.stage).toBe("land");

      const protectedRes = engine.applyEvent(projectKey, attached.run.id, {
        kind: "review_triage_completed",
        headOid: HEADS[2],
        triage: makeTriageForHead({
          headOid: HEADS[2],
          protectedPaths: ["packages/auth/verify.ts"],
          triagedAt: ++clock,
        }),
        at: clock,
      });
      expect(protectedRes.run.stage).toBe("review");
      expect(protectedRes.run.review.settled).toBe(false);
      expect(protectedRes.run.review.triage?.tier2SkippedClean).toBe(false);
      expect(protectedRes.run.review.triage?.verdict).toBe("human_required");
    });

    it("fails closed on empty/0-unit diffs and never clears or advances to land", () => {
      const policy = makePolicy({ alwaysHuman: [] });
      const routing = routeReviewBatches({
        candidates: [],
        allChangedFiles: ["src/worker.ts"],
        policy,
      });
      expect(routing.tier2SkippedClean).toBe(false);

      const scopeResolution = resolveReviewDiffScope({
        headOid: HEADS[0],
        baseOid: BASE_OID,
        laterRounds: "new_diff",
        totalPrCommits: 1,
      });
      const snapshot = buildReviewTriageSnapshot({
        scopeResolution,
        commitMessage: "Empty diff fallback",
        unitMode: "hunks",
        totalUnits: 0,
        claims: { intent: "Test", statedRisk: "Low", touchedAreas: [] },
        routing,
        tier1: { provider: "heuristic", modelLabel: "Heuristic (local)", calls: 0, estimatedUsd: 0, durationMs: 10 },
        tier2: { estimatedUsd: 0, statusLabel: "awaiting agent review" },
        verdict: "clean",
        now: 1_790_000_000_000,
      });
      expect(snapshot.tier2SkippedClean).toBe(false);
      expect(snapshot.verdict).toBe("human_required");
    });

    it("uses System One criteria map (not choices array) in hunk tag and batch scoring requests", () => {
      const tagReq = buildHunkTagDecisionRequest({
        id: "u1",
        path: "src/db/schema.sql",
        header: "@@ -1,1 +1,2 @@",
        diff: "+ALTER TABLE t ADD COLUMN c INT;",
        additions: 1,
        deletions: 0,
        kind: "hunk",
      });
      const categoryQuestion = tagReq.questions.category as Record<string, unknown>;
      expect(categoryQuestion.type).toBe("choice");
      expect(categoryQuestion).not.toHaveProperty("choices");
      expect(categoryQuestion.criteria).toEqual(
        Object.fromEntries(FACTORY_REVIEW_HUNK_CATEGORIES.map((c) => [c, null])),
      );

      const batchReq = buildBatchScoringRequest({
        category: "database",
        files: ["src/db/schema.sql"],
        hunks: 1,
        diffExcerpt: "+ALTER TABLE t ADD COLUMN c INT;",
        claims: { intent: "Schema", statedRisk: "Low", touchedAreas: ["database"] },
        alwaysHumanMatches: [],
      });
      for (const question of Object.values(batchReq.questions)) {
        const q = question as Record<string, unknown>;
        expect(q.type).toBe("noul");
        expect(q.criteria).toEqual({ true: "yes", false: "no" });
      }
    });

    it("emits start_auto_fix instead of wedging when cleanTier1Skip completes with pending review comments", () => {
      const store = new InMemoryFactoryAutopilotStore();
      let clock = 1_790_000_000_000;
      const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
      const policy = makePolicy({ mode: "enforce", alwaysHuman: [] });
      const projectKey = "directory:/aster";

      const attached = engine.attachOrUpdateManualPr({
        projectKey,
        repository: "northwind-labs/Aster-Factory-Fixture",
        repositoryId: "R_aster",
        prNumber: 283,
        title: "Pending comment handoff",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/283",
        policy,
        headOid: HEADS[0],
        baseOid: BASE_OID,
        draft: false,
        firstParty: true,
        lifecycle: "open",
        checksState: "passed",
      });

      engine.applyEvent(projectKey, attached.run.id, {
        kind: "review_comments_observed",
        headOid: HEADS[0],
        comments: [{ id: "c1", author: "alice", authorKind: "human", body: "Rename variable", createdAt: ++clock }],
        at: clock,
      });

      const res = engine.applyEvent(projectKey, attached.run.id, {
        kind: "review_triage_completed",
        headOid: HEADS[0],
        triage: makeTriageForHead({ headOid: HEADS[0], protectedPaths: [], triagedAt: ++clock }),
        at: clock,
      });

      expect(res.run.stage).toBe("review");
      expect(res.run.activeRole).toBe("Steward");
      expect(res.effects.some((effect) => effect.kind === "start_auto_fix")).toBe(true);
    });

    it("accumulates incremental triage spend onto existing run.spendUsd instead of max-clamping", () => {
      const store = new InMemoryFactoryAutopilotStore();
      let clock = 1_790_000_000_000;
      const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
      const policy = makePolicy({ mode: "enforce", alwaysHuman: [] });
      const projectKey = "directory:/aster";

      const attached = engine.attachOrUpdateManualPr({
        projectKey,
        repository: "northwind-labs/Aster-Factory-Fixture",
        repositoryId: "R_aster",
        prNumber: 284,
        title: "Incremental spend accumulation",
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/284",
        policy,
        headOid: HEADS[0],
        baseOid: BASE_OID,
        draft: false,
        firstParty: true,
        lifecycle: "open",
        checksState: "passed",
      });

      // Earlier Verifier spend = $2.00
      engine.applyEvent(projectKey, attached.run.id, {
        kind: "verifier_completed",
        headOid: HEADS[0],
        passed: true,
        artifacts: [],
        detail: "ok",
        spendUsd: 2.0,
        at: ++clock,
      });

      const triage = makeTriageForHead({
        headOid: HEADS[0],
        findings: [{
          id: "f-spend",
          batchCategory: "logic",
          severity: "block",
          title: "Fix",
          location: "src/retry.ts:10",
          body: "Fix loop",
          status: "final",
        }],
        triagedAt: ++clock,
      });
      const res = engine.applyEvent(projectKey, attached.run.id, {
        kind: "review_triage_completed",
        headOid: HEADS[0],
        triage,
        at: clock,
      });

      expect(res.run.spendUsd).toBeCloseTo(2.14, 3);
      // Duplicate replay must not double-count spend.
      const dup = engine.applyEvent(projectKey, attached.run.id, {
        kind: "review_triage_completed",
        headOid: HEADS[0],
        triage,
        at: ++clock,
      });
      expect(dup.changed).toBe(false);
      expect(dup.run.spendUsd).toBeCloseTo(2.14, 3);
    });

    it("avoids exponential multi-globstar backtracking and matches compiled glob matcher to single-pattern glob", () => {
      // Counterexample from scaling audit: 8 ** wildcards on a 40-segment miss path
      // previously triggered C(40, 8) recursive backtracking; iterative matching finishes in O(N*M).
      const deepMissPath = `${Array.from({ length: 40 }, () => "a").join("/")}/miss.ts`;
      const multiGlobstarPattern = `${Array.from({ length: 8 }, () => "a/**").join("/")}/target.ts`;
      expect(matchesFactoryGlob(deepMissPath, multiGlobstarPattern)).toBe(false);
      expect(createFactoryGlobMatcher([multiGlobstarPattern])(deepMissPath)).toBe(false);

      const pathSeg = fc.constantFrom("a", "b", "auth", "AGENTS.md", "foo.ts");
      const patSeg = fc.constantFrom("**", "*", "a", "b", "*.ts", "AGENTS.md");
      fc.assert(
        fc.property(
          fc.array(pathSeg, { minLength: 1, maxLength: 5 }),
          fc.array(patSeg, { minLength: 1, maxLength: 5 }),
          (pArr, qArr) => {
            const file = pArr.join("/");
            const pattern = qArr.join("/");
            expect(createFactoryGlobMatcher([pattern])(file)).toBe(matchesFactoryGlob(file, pattern));
          },
        ),
        { numRuns: MBT_RUNS },
      );
    });

    it("bounds stored batch.files on large multi-file diffs while preserving every protected path", () => {
      const files = [
        ...Array.from({ length: 249 }, (_, index) => `src/mod/file_${index}.ts`),
        "AGENTS.md",
      ];
      const routing = routeReviewBatches({
        candidates: [{
          category: "logic",
          hunks: files.length,
          files,
          score: 0.12,
          note: "Bulk refactor",
        }],
        allChangedFiles: files,
        policy: makePolicy({ alwaysHuman: [] }),
      });

      expect(routing.tier2SkippedClean).toBe(false);
      expect(routing.protectedPaths).toContain("AGENTS.md");
      expect(routing.batches).toHaveLength(1);
      expect(routing.batches[0]!.route).toBe("human");
      expect(routing.batches[0]!.hunks).toBe(250);
      expect(routing.batches[0]!.files.length).toBeLessThanOrEqual(FACTORY_REVIEW_MAX_FILES_PER_BATCH);
      expect(routing.batches[0]!.files).toContain("AGENTS.md");
      expect(routing.batches[0]!.alwaysHumanMatches).toEqual(["AGENTS.md"]);
    });

    it("parses large multi-file and long-file diffs with bounded excerpts and exact line counts", () => {
      const longLines = Array.from({ length: 300 }, (_, i) => `+export const line_${i} = "${"x".repeat(40)}";`).join("\n");
      const diffParts = [
        "diff --git a/src/large.ts b/src/large.ts",
        "--- a/src/large.ts",
        "+++ b/src/large.ts",
        "@@ -1,1 +1,300 @@",
        longLines,
        ...Array.from({ length: 80 }, (_, i) => [
          `diff --git a/src/f_${i}.ts b/src/f_${i}.ts`,
          `--- a/src/f_${i}.ts`,
          `+++ b/src/f_${i}.ts`,
          "@@ -1,1 +1,2 @@",
          `+export const f_${i} = ${i};`,
        ].join("\n")),
      ].join("\n");

      const parsed = parseUnifiedDiffToUnits(diffParts);
      expect(parsed.unitMode).toBe("files");
      expect(parsed.units).toHaveLength(81);
      expect(parsed.rawHunkCount).toBe(81);
      expect(parsed.units[0]!.additions).toBe(300);
      expect(parsed.units[0]!.diff.length).toBeLessThanOrEqual(6_000);
    });
  });
});
