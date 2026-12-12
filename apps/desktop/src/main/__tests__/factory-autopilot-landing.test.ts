import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import type { FactoryChangeSummary, FactoryEvidenceSnapshot } from "@pwragent/shared/factory-projection";
import {
  createFactoryAutopilotLanding,
  enqueueAutopilotPullRequest,
  type FactoryAutopilotLandingPorts,
} from "../factory/factory-autopilot-landing";
import { StateDb } from "../state/state-db";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const BASE_OID = "9".repeat(40);

function makePolicy(mode: FactoryPolicy["autopilot"]["mode"]): FactoryPolicy {
  const base = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  return { ...base, autopilot: { ...base.autopilot, mode } };
}

function makeEvidence(prNumber: number, headOid: string): FactoryEvidenceSnapshot {
  return {
    pullRequest: {
      number: prNumber,
      title: `PR #${prNumber}`,
      url: `https://github.com/northwind-labs/Aster/pull/${prNumber}`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
    },
    revision: { headOid, baseOid: BASE_OID },
    revisionState: "current",
    ci: "passed",
    review: "absent",
    reviewCoverage: "complete",
    candidate: { kind: "none" },
    receipts: [],
    digest: "fixture",
  };
}

describe("createFactoryAutopilotLanding (Slice 3 seats & automatic enqueue)", () => {
  it("auto-enqueues a 0-seat low-risk PR in enforce mode, and blocks when guards or always-human paths apply", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-landing-s3-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });
    const enqueuePullRequest = vi.fn<NonNullable<FactoryAutopilotLandingPorts["enqueuePullRequest"]>>(async () => ({ status: "queued" }));
    let guards = { handsOff: false, mergeHeld: false, forgeAutomationPaused: false };
    const landing = createFactoryAutopilotLanding(engine, {
      enqueuePullRequest,
      readGuards: () => guards,
      now: () => ++clock,
    });

    const projectKey = "directory:/example/aster";
    const policy = makePolicy("enforce");

    // 1. Low-risk change with Jev answers (0 seats required) -> settles review -> auto-enqueues!
    const lowPr = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 501,
      title: "Small cache fix",
      url: "https://github.com/northwind-labs/Aster/pull/501",
      policy,
      headOid: HEAD_1,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    engine.applyEvent(projectKey, lowPr.run.id, {
      kind: "review_completed",
      headOid: HEAD_1,
      reviewId: "rev-501",
      findings: [],
      at: ++clock,
    });
    const lowChange: FactoryChangeSummary = {
      files: [{ path: "packages/shared/src/cache.ts", additions: 12, deletions: 4 }],
      truncated: false,
      additions: 12,
      deletions: 4,
      changedFiles: 1,
      visualProof: false,
    };
    const assessed = await landing.assessPullRequestRisk({
      projectKey,
      runId: lowPr.run.id,
      commitOid: HEAD_1,
      change: lowChange,
      evidence: makeEvidence(501, HEAD_1),
      jevOverrides: {
        alignment: { points: 1, reason: "Matches issue" },
        errorDetection: { points: 1, reason: "Errors logged" },
      },
    });
    expect(assessed.run.seats?.requiredSeats).toBe(0);
    expect(assessed.run.queuedInMergeQueue).toBe(true);
    expect(enqueuePullRequest).toHaveBeenCalledTimes(1);
    expect(enqueuePullRequest).toHaveBeenCalledWith(expect.objectContaining({
      prNumber: 501,
      headOid: HEAD_1,
    }));

    // 2. Missing Jev answer uses stricter seat count (2 seats), agent approval never fills a seat,
    //    and steward push clears human approvals!
    const missingJevPr = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 502,
      title: "Auth middleware cleanup",
      url: "https://github.com/northwind-labs/Aster/pull/502",
      policy,
      headOid: HEAD_1,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    engine.applyEvent(projectKey, missingJevPr.run.id, {
      kind: "review_completed",
      headOid: HEAD_1,
      reviewId: "rev-502",
      findings: [],
      at: ++clock,
    });
    const noJev = await landing.assessPullRequestRisk({
      projectKey,
      runId: missingJevPr.run.id,
      commitOid: HEAD_1,
      change: lowChange,
      evidence: makeEvidence(502, HEAD_1),
    });
    expect(noJev.run.seats?.jevMissing).toBe(true);
    expect(noJev.run.seats?.requiredSeats).toBe(2);
    expect(noJev.run.status).toBe("needs_you");

    // Agent approval ignored.
    const agentAttempt = engine.applyEvent(projectKey, missingJevPr.run.id, {
      kind: "approval_recorded",
      approval: { actor: "codex-reviewer", actorKind: "agent", commitOid: HEAD_1, approvedAt: ++clock, source: "github" },
      at: ++clock,
    });
    expect(agentAttempt.run.seats?.filledSeats).toBe(0);

    // 1st human approves HEAD_1, then steward pushes HEAD_2 -> approval cleared!
    engine.applyEvent(projectKey, missingJevPr.run.id, {
      kind: "approval_recorded",
      approval: { actor: "alice", actorKind: "human", commitOid: HEAD_1, approvedAt: ++clock, source: "github" },
      at: ++clock,
    });
    const pushed = engine.applyEvent(projectKey, missingJevPr.run.id, {
      kind: "steward_pushed",
      previousHeadOid: HEAD_1,
      headOid: HEAD_2,
      summary: "Address nit",
      at: ++clock,
    });
    expect(pushed.run.seats?.filledSeats).toBe(0);
    expect(enqueuePullRequest).toHaveBeenCalledTimes(1);

    // 3. Hands-off guard blocks even a 0-seat low-risk PR!
    guards = { handsOff: true, mergeHeld: false, forgeAutomationPaused: false };
    const heldPr = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 503,
      title: "Hands-off PR",
      url: "https://github.com/northwind-labs/Aster/pull/503",
      policy,
      headOid: HEAD_1,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    engine.applyEvent(projectKey, heldPr.run.id, {
      kind: "review_completed",
      headOid: HEAD_1,
      reviewId: "rev-503",
      findings: [],
      at: ++clock,
    });
    const blockedByGuard = await landing.assessPullRequestRisk({
      projectKey,
      runId: heldPr.run.id,
      commitOid: HEAD_1,
      change: lowChange,
      evidence: makeEvidence(503, HEAD_1),
      jevOverrides: {
        alignment: { points: 1 },
        errorDetection: { points: 1 },
      },
    });
    expect(blockedByGuard.run.status).toBe("needs_you");
    expect(blockedByGuard.run.blockerKind).toBe("hands_off");
    expect(enqueuePullRequest).toHaveBeenCalledTimes(1);

    // 4. If GitHub rejects or throws during enqueue, queuedInMergeQueue is rolled back and run enters Needs you!
    guards = { handsOff: false, mergeHeld: false, forgeAutomationPaused: false };
    enqueuePullRequest.mockResolvedValueOnce({ status: "blocked", reason: "Branch protection requires review" });
    const rejectedPr = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 504,
      title: "Branch protection rejection",
      url: "https://github.com/northwind-labs/Aster/pull/504",
      policy,
      headOid: HEAD_1,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    engine.applyEvent(projectKey, rejectedPr.run.id, {
      kind: "review_completed",
      headOid: HEAD_1,
      reviewId: "rev-504",
      findings: [],
      at: ++clock,
    });
    await landing.assessPullRequestRisk({
      projectKey,
      runId: rejectedPr.run.id,
      commitOid: HEAD_1,
      change: lowChange,
      evidence: makeEvidence(504, HEAD_1),
      jevOverrides: {
        alignment: { points: 1 },
        errorDetection: { points: 1 },
      },
    });
    const afterRejection = engine.readRun(projectKey, rejectedPr.run.id);
    expect(afterRejection?.queuedInMergeQueue).toBe(false);
    expect(afterRejection?.status).toBe("needs_you");
    expect(afterRejection?.blockerKind).toBe("enqueue_failed");
    expect(afterRejection?.blockerReason).toContain("Branch protection requires review");
  });

  it("Finding 3: enqueueAutopilotPullRequest requires protected merge queue, exact headOid match, and confirmedQueue admission", async () => {
    const mergePullRequest = vi.fn(async () => ({ queued: true as const, summary: "GitHub admitted #700 to the protected merge queue" }));
    const makeGatePayload = (overrides: Record<string, unknown> = {}) => ({
      data: {
        repository: {
          pullRequest: {
            id: "PR_node_700",
            state: "OPEN",
            headRefOid: HEAD_1,
            baseRefName: "main",
            isMergeQueueEnabled: true,
            mergeQueueEntry: null,
            queueEvents: { nodes: [] },
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
            ...overrides,
          },
        },
      },
    });

    // 1. Refuses repo without protected merge queue (never falls back to direct squash merge).
    const noQueue = await enqueueAutopilotPullRequest({
      run: { repository: "northwind-labs/Aster", prUrl: "https://github.com/northwind-labs/Aster/pull/700" },
      prNumber: 700,
      headOid: HEAD_1,
      githubEnabled: () => true,
      github: vi.fn(async () => makeGatePayload({ isMergeQueueEnabled: false })),
      fetcher: { mergePullRequest },
    });
    expect(noQueue.status).toBe("blocked");
    expect(noQueue.reason).toContain("merge queue");
    expect(mergePullRequest).not.toHaveBeenCalled();

    // 2. Refuses when live PR head moved away from approved headOid.
    const movedHead = await enqueueAutopilotPullRequest({
      run: { repository: "northwind-labs/Aster", prUrl: "https://github.com/northwind-labs/Aster/pull/700" },
      prNumber: 700,
      headOid: HEAD_1,
      githubEnabled: () => true,
      github: vi.fn(async () => makeGatePayload({ headRefOid: HEAD_2 })),
      fetcher: { mergePullRequest },
    });
    expect(movedHead.status).toBe("blocked");
    expect(movedHead.reason).toContain("head changed");
    expect(mergePullRequest).not.toHaveBeenCalled();

    // 3. Uses confirmedQueue when merge queue is enabled and head matches exact headOid.
    const githubRead = vi.fn(async () => makeGatePayload());
    const queued = await enqueueAutopilotPullRequest({
      run: { repository: "northwind-labs/Aster", prUrl: "https://github.com/northwind-labs/Aster/pull/700" },
      prNumber: 700,
      headOid: HEAD_1,
      githubEnabled: () => true,
      github: githubRead,
      fetcher: { mergePullRequest },
    });
    expect(queued.status).toBe("queued");
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    const callArg = (mergePullRequest.mock.calls[0] as unknown as [{ confirmedQueue?: unknown; method?: string }])[0];
    expect(callArg.confirmedQueue).toBeDefined();
    expect(callArg.method).toBe("merge");
  });

  it("leaves an exact approved head for the operator even with an authorized Refinery", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-operator-landing-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });
    const projectKey = "directory:/example/aster";
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { operatorLandingOnly: true });
    const enqueuePullRequest = vi.fn(async () => ({ status: "queued" as const }));
    const landing = createFactoryAutopilotLanding(engine, {
      enqueuePullRequest,
      isRefineryAuthorized: async () => ({ authorized: true }),
    });
    const pr = engine.attachOrUpdateManualPr({
      projectKey, repository: "northwind-labs/Aster", repositoryId: "repo-A", prNumber: 705,
      title: "Operator-owned landing", url: "https://github.com/northwind-labs/Aster/pull/705",
      policy: makePolicy("enforce"), headOid: HEAD_1, baseOid: BASE_OID, checksState: "passed",
    });
    engine.applyEvent(projectKey, pr.run.id, {
      kind: "review_completed", headOid: HEAD_1, reviewId: "rev-705", findings: [], at: Date.now(),
    });
    const result = await landing.assessPullRequestRisk({
      projectKey, runId: pr.run.id, commitOid: HEAD_1,
      change: {
        files: [{ path: "packages/shared/src/cache.ts", additions: 12, deletions: 4 }],
        truncated: false, additions: 12, deletions: 4, changedFiles: 1, visualProof: false,
      },
      evidence: makeEvidence(705, HEAD_1),
      jevOverrides: { alignment: { points: 1 }, errorDetection: { points: 1 } },
    });
    expect(result.run.activeSummary).toBe("Ready for you to land");
    expect(enqueuePullRequest).not.toHaveBeenCalled();
  });

  it("blocks automatic merge-queue enqueue when this host is not the singleton Refinery", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-landing-refinery-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const store = new SqliteFactoryAutopilotStore(db);
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const projectKey = "directory:/example/aster";
    const enqueuePullRequest = vi.fn(async () => ({ status: "queued" as const }));
    const isRefineryAuthorized = vi.fn(async () => ({
      authorized: false,
      detail: "Refinery is pinned to Linux Outpost. This host is in standby.",
    }));
    const landing = createFactoryAutopilotLanding(engine, {
      enqueuePullRequest,
      isRefineryAuthorized,
      now: () => ++clock,
    });

    const pr = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 705,
      title: "Standby host PR",
      url: "https://github.com/northwind-labs/Aster/pull/705",
      policy: makePolicy("enforce"),
      headOid: HEAD_1,
      baseOid: BASE_OID,
      checksState: "passed",
    });
    engine.applyEvent(projectKey, pr.run.id, {
      kind: "review_completed",
      headOid: HEAD_1,
      reviewId: "rev-705",
      findings: [],
      at: ++clock,
    });

    const standbyChange: FactoryChangeSummary = {
      files: [{ path: "packages/shared/src/cache.ts", additions: 12, deletions: 4 }],
      truncated: false,
      additions: 12,
      deletions: 4,
      changedFiles: 1,
      visualProof: false,
    };

    await landing.assessPullRequestRisk({
      projectKey,
      runId: pr.run.id,
      commitOid: HEAD_1,
      change: standbyChange,
      evidence: makeEvidence(705, HEAD_1),
      jevOverrides: { alignment: { points: 1 }, errorDetection: { points: 1 } },
    });

    expect(isRefineryAuthorized).toHaveBeenCalledTimes(1);
    expect(enqueuePullRequest).not.toHaveBeenCalled();
    const after = engine.readRun(projectKey, pr.run.id);
    expect(after?.queuedInMergeQueue).toBe(false);
  });
});
