import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryEvidenceSnapshot,
  FactoryProjectProjection,
  FactoryProjectPullRequest,
} from "@pwragent/shared/factory-projection";
import { FACTORY_LANES, FACTORY_STAGES, factoryRows, factoryTrack } from "../factory-board";

const POLICY: FactoryPolicy = {
  source: { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), path: ".pwragent/FACTORY.md", found: true },
  autopilot: { mode: "enforce", dailySpendUsd: 60, maxConcurrentRuns: 3 },
  intake: { label: "factory", redMain: true },
  triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
  verify: { commands: [], uiPaths: [] },
  review: { maxRounds: 3, laterRounds: "new_diff" },
  seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
};

const prArb: fc.Arbitrary<FactoryProjectPullRequest> = fc.record({
  number: fc.constantFrom(10, 11, 12),
  title: fc.constantFrom("Fix sync", "Add panel", "Refactor queue"),
  url: fc.constant("https://github.com/org/repo/pull/10"),
  firstParty: fc.boolean(),
  lifecycle: fc.constantFrom("open" as const, "merged" as const, "closed" as const),
  draft: fc.boolean(),
  revision: fc.constant({ headOid: "1".repeat(40), baseOid: "9".repeat(40) }),
  activity: fc.record({
    checks: fc.constantFrom("passed" as const, "failed" as const, "pending" as const, "absent" as const),
    review: fc.constantFrom("approved" as const, "changes_requested" as const, "review_required" as const, undefined),
  }),
});

const runArb: fc.Arbitrary<FactoryRun> = fc.record({
  id: fc.constantFrom("run-1", "run-2", "run-3"),
  prNumber: fc.constantFrom(undefined, 10, 11, 99),
  stage: fc.constantFrom("triage" as const, "spec" as const, "build" as const, "verify" as const, "review" as const, "land" as const),
  status: fc.constantFrom("active" as const, "needs_you" as const, "waiting" as const, "paused" as const, "taken_over" as const, "completed" as const),
  blockerKind: fc.constantFrom(undefined, "checks_failed" as const, "review_blocked" as const, "round_cap" as const, "seats_needed" as const, "spec_approval" as const, "reverted" as const),
  reverted: fc.boolean(),
  merged: fc.boolean(),
}).map((spec) => {
  const isNeedsYou = spec.status === "needs_you" || spec.reverted;
  const blockerKind = spec.reverted
    ? "reverted"
    : isNeedsYou
      ? (spec.blockerKind ?? "seats_needed")
      : undefined;
  return {
    id: spec.id,
    projectKey: "directory:/repo",
    repository: "org/repo",
    sourceKey: spec.prNumber !== undefined ? `pr:R_1:${spec.prNumber}` : `issue:linear:${spec.id}`,
    source: spec.prNumber !== undefined
      ? { kind: "manual_pr", repository: "org/repo", repositoryId: "R_1", prNumber: spec.prNumber, url: `https://github.com/org/repo/pull/${spec.prNumber}` }
      : { kind: "issue", workItem: { provider: "linear", id: spec.id }, referenceLabel: `PWR-${spec.id}` },
    title: `Run ${spec.id}`,
    referenceLabel: spec.prNumber !== undefined ? `#${spec.prNumber}` : `PWR-${spec.id}`,
    policy: POLICY,
    stage: spec.reverted ? "land" : spec.stage,
    status: isNeedsYou ? "needs_you" : spec.status,
    activeRole: !isNeedsYou && spec.status === "active" ? "Reviewer" : undefined,
    activeSummary: spec.status === "active" ? "Working" : undefined,
    blockerKind,
    blockerReason: isNeedsYou ? `Blocked (${blockerKind})` : undefined,
    prNumber: spec.prNumber,
    prUrl: spec.prNumber !== undefined ? `https://github.com/org/repo/pull/${spec.prNumber}` : undefined,
    prLifecycle: spec.merged || spec.reverted ? "merged" : spec.prNumber !== undefined ? "open" : undefined,
    headOid: spec.prNumber !== undefined ? "1".repeat(40) : undefined,
    baseOid: spec.prNumber !== undefined ? "9".repeat(40) : undefined,
    changedFiles: [],
    spec: { required: spec.stage === "spec", approved: spec.stage !== "spec" },
    review: {
      round: 0,
      maxRounds: 3,
      postedFindingKeys: [],
      settled: spec.stage === "land",
      openBlockers: 0,
      roundCapHit: blockerKind === "round_cap",
      stewardPushes: 0,
    },
    postMerge: spec.reverted
      ? { mergedAt: 1000, revertDetectedAt: 2000, revertCommitOid: "6".repeat(40), revertSubject: "Revert PR" }
      : spec.merged
        ? { mergedAt: 1000 }
        : undefined,
    threads: {},
    steps: [],
    spendUsd: 0,
    revision: 1,
    createdAt: 1000,
    updatedAt: 2000,
  };
});

describe("Factory board projection & track model-based bug hunt", () => {
  it("never hides needs_you, active, or reverted runs and keeps lane <-> track blocked invariant exact", () => {
    fc.assert(fc.property(
      fc.array(prArb, { maxLength: 4 }),
      fc.array(runArb, { maxLength: 4 }),
      (rawPrs, rawRuns) => {
        // Deduplicate PRs by number and runs by id + prNumber (matching engine invariant).
        const prByNum = new Map<number, FactoryProjectPullRequest>();
        for (const pr of rawPrs) prByNum.set(pr.number, pr);
        const pullRequests = [...prByNum.values()];

        const seenRunIds = new Set<string>();
        const seenRunPrs = new Set<number>();
        const runs: FactoryRun[] = [];
        for (const run of rawRuns) {
          if (seenRunIds.has(run.id)) continue;
          if (run.prNumber !== undefined && seenRunPrs.has(run.prNumber)) continue;
          seenRunIds.add(run.id);
          if (run.prNumber !== undefined) seenRunPrs.add(run.prNumber);
          runs.push(run);
        }

        const project: FactoryProjectProjection = {
          projectKey: "directory:/repo",
          repository: { host: "github.com", id: "R_1", owner: "org", name: "repo" },
          inventory: "observed",
          pullRequests,
          truncated: false,
          authority: { observedAt: 2000, source: "local_owner_github" },
        };
        const rows = factoryRows(project, undefined, new Map<number, FactoryEvidenceSnapshot>(), runs);

        // 1. Every needs_you, active, or reverted run MUST be rendered on the board!
        for (const run of runs) {
          const mustShow = run.status === "needs_you" || run.status === "active" || Boolean(run.postMerge?.revertCommitOid);
          if (mustShow) {
            const found = rows.find((row) => row.run?.id === run.id);
            expect({ missingRun: run.id, prNumber: run.prNumber, status: run.status, found: Boolean(found) }).toEqual({
              missingRun: run.id,
              prNumber: run.prNumber,
              status: run.status,
              found: true,
            });
          }
        }

        // 2. Every row has a valid lane, non-empty labels, and strict Needs you <-> blocked stage equivalence.
        const rowKeys = new Set<string>();
        for (const row of rows) {
          expect(rowKeys.has(row.key)).toBe(false);
          rowKeys.add(row.key);
          expect(FACTORY_LANES).toContain(row.lane);
          expect(row.title.trim().length).toBeGreaterThan(0);
          expect(row.context.trim().length).toBeGreaterThan(0);
          expect(row.reason.trim().length).toBeGreaterThan(0);

          const track = factoryTrack(row);
          const hasBlockedStage = FACTORY_STAGES.some((stage) => track[stage] === "blocked");
          expect({
            rowKey: row.key,
            lane: row.lane,
            prLifecycle: row.pr?.lifecycle,
            prDraft: row.pr?.draft,
            prFirstParty: row.pr?.firstParty,
            runStatus: row.run?.status,
            blockerKind: row.run?.blockerKind,
            hasBlockedStage,
          }).toEqual({
            rowKey: row.key,
            lane: row.lane,
            prLifecycle: row.pr?.lifecycle,
            prDraft: row.pr?.draft,
            prFirstParty: row.pr?.firstParty,
            runStatus: row.run?.status,
            blockerKind: row.run?.blockerKind,
            hasBlockedStage: row.lane === "Needs you",
          });
        }
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 60) });
  });

  it("pinned: reverted PR run dropped from GitHub open-PR inventory stays visible in Needs you with Land blocked", () => {
    const revertedRun: FactoryRun = {
      id: "run-reverted-610",
      projectKey: "directory:/repo",
      repository: "org/repo",
      sourceKey: "pr:R_1:610",
      source: { kind: "manual_pr", repository: "org/repo", repositoryId: "R_1", prNumber: 610, url: "https://github.com/org/repo/pull/610" },
      title: "Fix queue stall",
      referenceLabel: "#610",
      policy: POLICY,
      stage: "land",
      status: "needs_you",
      blockerKind: "reverted",
      blockerReason: "Reverted on main (6666666): Revert PR #610",
      prNumber: 610,
      prUrl: "https://github.com/org/repo/pull/610",
      prLifecycle: "merged",
      headOid: "1".repeat(40),
      baseOid: "9".repeat(40),
      changedFiles: [],
      spec: { required: false, approved: true },
      review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: true, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
      postMerge: { mergedAt: 1000, revertDetectedAt: 2000, revertCommitOid: "6".repeat(40), revertSubject: "Revert PR #610" },
      threads: {},
      steps: [],
      spendUsd: 0,
      revision: 3,
      createdAt: 1000,
      updatedAt: 2000,
    };

    // Open-PR inventory is empty (merged PR #610 is no longer open on GitHub).
    const project: FactoryProjectProjection = {
      projectKey: "directory:/repo",
      repository: { host: "github.com", id: "R_1", owner: "org", name: "repo" },
      inventory: "observed",
      pullRequests: [],
      truncated: false,
      authority: { observedAt: 2000, source: "local_owner_github" },
    };
    project.terminalPullRequestNumbers = [610];
    const staleRun: FactoryRun = {
      ...revertedRun, postMerge: undefined, prLifecycle: "open", blockerKind: "seats_needed", blockerReason: "Awaiting approval",
    };
    expect(factoryRows(project, undefined, new Map(), [staleRun])).toEqual([]);
    const rows = factoryRows(project, undefined, new Map(), [revertedRun]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.lane).toBe("Needs you");
    expect(rows[0]?.context).toContain("Reverted on main");
    expect(factoryTrack(rows[0]!).Land).toBe("blocked");
  });
});
