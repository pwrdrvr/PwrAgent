import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopPullRequest,
} from "@pwragent/shared/factory-delivery-loop";
import { deriveFactoryDryRunPlan } from "@pwragent/shared/factory-guided-setup";
import { projectFactoryDeliveryOwnership, type FactoryRepoThread } from "../factory-delivery-ownership";
import { createPullRequestMatcher, evaluateDeliveryLoopTick } from "../factory-delivery-loop";

const projectKey = "directory:/mock/aster";

function makeIssue(n: number): FactoryDeliveryLoopIssueInput {
  return {
    id: `id-${n}`,
    key: `AST-${n}`,
    title: `Deliver feature ${n}`,
    source: "linear",
    state: "todo",
    blockedBy: [],
    labels: [],
    preflightStatus: "posted",
    updatedAt: 1,
    attempts: createEmptyDeliveryLoopAttempts(),
  };
}

it("visits thread evidence linearly as both the thread and issue sets grow", () => {
  for (const size of [10, 100, 1_000]) {
    let reads = 0;
    const issues = Array.from({ length: size }, (_, n) => makeIssue(n + 1));
    const threads = issues.map(({ key }, n): FactoryRepoThread => ({
      threadRef: `pwragent://thread/thread-${n}?backend=codex`,
      get title() { reads += 1; return `Coordinate ${key}`; },
      hostLabel: "Mac",
      status: "idle",
      branches: [],
      issueReferences: [],
      pullRequests: [],
    }));
    const { holds } = projectFactoryDeliveryOwnership({
      issues, threads, openPullRequests: [], trackUnownedInProgress: true,
    });
    expect(holds.size).toBe(size);
    expect(reads).toBeGreaterThanOrEqual(size);
    expect(reads).toBeLessThanOrEqual(4 * size);
  }
});

it("projects the same exact issue-key holds in owner dispatch and the Backlog dry-run plan", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 99 }), fc.boolean(), (n, fromPr) => {
    const issue = makeIssue(n);
    const different = makeIssue(n * 10);
    const issues = [issue, different];
    const threads: FactoryRepoThread[] = fromPr ? [] : [{
      threadRef: "pwragent://thread/control?backend=codex",
      title: "Review pending",
      hostLabel: "Peer",
      status: "active",
      branches: [],
      issueReferences: [`https://linear.app/aster/issue/${issue.key}`],
      pullRequests: [],
    }];
    const ownership = projectFactoryDeliveryOwnership({
      issues, threads, openPullRequests: fromPr ? [{ number: 8, title: `Deliver ${issue.key}` }] : [],
      trackUnownedInProgress: true,
    });
    const config = { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true };
    const tick = evaluateDeliveryLoopTick({ config, issues, now: 1, dispatchHolds: ownership.holds });
    const plan = deriveFactoryDryRunPlan({
      projectKey, now: 1, ownerLabel: "Fixture",
      snapshot: {
        config, projectKey, issues, linearConnected: true, liveExecutionAvailable: true,
        lastTick: tick, dispatchHoldsByIssueId: Object.fromEntries(ownership.holds),
      },
    });
    const decision = tick.actions.find((action) => action.issueId === issue.id);
    const planned = plan.rows.find((row) => row.key === issue.id);
    expect(decision?.action).toBe("hold");
    expect(planned?.why).toBe(decision?.reason);
    expect(planned?.dispatchHold).toEqual(decision?.dispatchHold);
    expect(tick.actions.find((action) => action.issueId === different.id)?.action).toBe("dispatch_implement");
  }), { numRuns: 5 });
});

const adoptedThreadRef = "pwragent://thread/owner?backend=codex";

function linkedPr(issueKey: string, number = 7): FactoryDeliveryLoopPullRequest {
  return {
    number, title: "Ship the archive", url: `https://github.com/fixture/aster/pull/${number}`,
    repositoryKey: "github.com/fixture/aster", state: "open", headBranch: `feature/pr-${number}`,
    headOid: "b".repeat(40), issueReferences: [issueKey], autoMergeArmed: true,
    mergeableState: "clean", checks: [], reviews: [], reviewThreads: [],
  };
}

it.each(["branch", "link"] as const)("holds a repo-local GitHub issue named by thread %s", (signal) => {
  const issue = { ...makeIssue(17), key: "#17", source: "github" as const };
  const { holds } = projectFactoryDeliveryOwnership({
    issues: [issue, { ...issue, id: "other-issue", key: "other/repo#17" }],
    threads: [{
      threadRef: adoptedThreadRef, hostLabel: "Local", status: "active",
      title: "Implement GitHub issue",
      branches: signal === "branch" ? ["fix/#17-routing"] : [],
      issueReferences: signal === "link" ? ["#17"] : [], pullRequests: [],
    }],
    openPullRequests: [], trackUnownedInProgress: true,
  });
  expect(holds.get(issue.id)?.kind).toBe("external_thread");
  expect(holds.has("other-issue")).toBe(false);
});

it("bounds branch pattern checks when both repo-local GitHub issues and PRs grow", () => {
  const counts: number[] = [];
  for (const size of [16, 32, 64]) {
    let branchChecks = 0;
    const test = RegExp.prototype.test;
    const spy = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, value) {
      if (value.startsWith("feature/probe-")) branchChecks += 1;
      return test.call(this, value);
    });
    try {
      const prs = Array.from({ length: size }, (_, n) => ({
        ...linkedPr("unrelated", n + 1), headBranch: `feature/probe-#${n + 1}`,
      }));
      const matcher = createPullRequestMatcher(prs);
      for (let n = 1; n <= size; n += 1) expect(matcher({ key: `#${n}` })?.number).toBe(n);
    } finally {
      spy.mockRestore();
    }
    counts.push(branchChecks);
  }
  expect(counts).toEqual([0, 0, 0]);
});

it("holds a GitHub PR link when another open branch names the same issue", () => {
  const prs = [linkedPr("#17"), { ...linkedPr("#17", 8), headBranch: "work/#17-fix", issueReferences: [] }];
  expect(createPullRequestMatcher(prs)({ key: "#17" })).toBeUndefined();
});

it("holds an idle adopted thread when another coordinator shares its issue branch", () => {
  const branch = "work/shared-branch";
  const issue = { ...makeIssue(1), branchName: branch, adoptedThread: true as const, owningThreadId: adoptedThreadRef };
  const contenderRef = "pwragent://thread/other?backend=codex";
  const { holds } = projectFactoryDeliveryOwnership({
    issues: [issue],
    threads: [adoptedThreadRef, contenderRef].map((threadRef) => ({
      threadRef, hostLabel: "Local", status: "idle", title: "Coordinator", branches: [branch],
      issueReferences: [], pullRequests: [],
    })),
    openPullRequests: [], trackUnownedInProgress: true,
  });
  const config = { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true };
  const action = evaluateDeliveryLoopTick({ config, issues: [issue], now: 1, dispatchHolds: holds }).actions[0];
  expect(action).toMatchObject({ action: "hold", dispatchHold: { kind: "external_thread", threadRef: contenderRef } });
});

it("still reconciles an unreviewed approved head while the adopted checkout is busy or offline", () => {
  fc.assert(fc.property(fc.constantFrom("active", "offline"), (status) => {
    const issue = {
      ...makeIssue(1), state: "approved" as const, adoptedThread: true as const,
      owningThreadId: adoptedThreadRef, agentReviewedHeadOid: "a".repeat(40),
      agentReviewVerdict: "approve" as const, pr: linkedPr("AST-1"),
    };
    const config = { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true, reviewGateEnabled: true };
    const ownership = projectFactoryDeliveryOwnership({
      issues: [issue],
      threads: [{ threadRef: adoptedThreadRef, title: "Owner", hostLabel: "Peer", status, branches: [], issueReferences: [], pullRequests: [] }],
      openPullRequests: [issue.pr], trackUnownedInProgress: true,
    });
    const action = evaluateDeliveryLoopTick({ config, issues: [issue], now: 1, dispatchHolds: ownership.holds }).actions[0];
    expect(action).toMatchObject({ action: "transition_state", nextState: "pending_ci", disarmAutoMerge: true });
  }), { numRuns: 4 });
});

it("advances an adopted issue with one explicitly linked PR and holds ambiguous links", () => {
  fc.assert(fc.property(fc.constantFrom("AST-1", "#1"), fc.boolean(), (issueKey, ambiguous) => {
    const prs = [linkedPr(issueKey), ...(ambiguous ? [linkedPr(issueKey, 8)] : [])];
    const pr = createPullRequestMatcher(prs)({ key: issueKey });
    expect(pr?.number).toBe(ambiguous ? undefined : 7);
    const issue = {
      ...makeIssue(1), key: issueKey, adoptedThread: true as const, owningThreadId: adoptedThreadRef, pr,
    };
    const ownership = projectFactoryDeliveryOwnership({
      issues: [issue],
      threads: [{ threadRef: adoptedThreadRef, title: "Owner", hostLabel: "Peer", status: "idle", branches: [], issueReferences: [], pullRequests: [] }],
      openPullRequests: prs, trackUnownedInProgress: true,
    });
    const config = { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true };
    const action = evaluateDeliveryLoopTick({ config, issues: [issue], now: 1, dispatchHolds: ownership.holds }).actions[0];
    expect(action).toMatchObject(ambiguous
      ? { action: "hold", dispatchHold: { kind: "adopted_thread" } }
      : { action: "transition_state", nextState: "pending_ci" });
  }), { numRuns: 6 });
});

it("holds a linked PR when another open PR names the same issue in its branch", () => {
  const prs = [linkedPr("AST-1"), { ...linkedPr("AST-1", 8), headBranch: "work/ast-1-fix", issueReferences: [] }];
  expect(createPullRequestMatcher(prs)({ key: "AST-1" })).toBeUndefined();
});

it("enriches an attached PR with closing references only from the same repository and number", () => {
  const issue = makeIssue(1);
  const forgePr = linkedPr(issue.key);
  const thread: FactoryRepoThread = {
    threadRef: adoptedThreadRef, title: "Owner", hostLabel: "Mac", status: "active",
    branches: [], issueReferences: [], pullRequests: [{ repositoryKey: forgePr.repositoryKey, number: forgePr.number }],
  };
  for (const candidate of [forgePr.repositoryKey, "github.com/fixture/another-repo"]) {
    const result = projectFactoryDeliveryOwnership({
      issues: [issue],
      threads: [{ ...thread, pullRequests: [{ ...thread.pullRequests[0]!, repositoryKey: candidate }] }],
      openPullRequests: [forgePr], trackUnownedInProgress: true,
    });
    const matched = candidate === forgePr.repositoryKey;
    expect(result.holds.get(issue.id)?.kind).toBe(matched ? "external_thread" : "open_pr");
    expect(result.threads[0]?.adoptableIssueKeys).toEqual(matched ? [issue.key] : []);
  }
});

it("charges one shared adopted turn against WIP, with or without a Factory task record", () => {
  fc.assert(fc.property(fc.integer({ min: 2, max: 10 }), fc.boolean(), (adoptedCount, runningTask) => {
    const adopted = Array.from({ length: adoptedCount }, (_, n): FactoryDeliveryLoopIssueInput => ({
      ...makeIssue(n + 2), adoptedThread: true, owningThreadId: adoptedThreadRef, state: "in_progress",
      ...(n === 0 && runningTask ? {
        liveTask: { taskId: "owner", role: "builder", category: "implement", status: "running", startedAt: 1, lastUpdatedAt: 1 },
      } : {}),
    }));
    const issues = [makeIssue(1), ...adopted];
    const ownership = projectFactoryDeliveryOwnership({
      issues,
      threads: [{ threadRef: adoptedThreadRef, title: "Owner", hostLabel: "Local", status: "active", branches: [], issueReferences: [], pullRequests: [] }],
      openPullRequests: [], trackUnownedInProgress: true,
    });
    const defaults = defaultFactoryDeliveryLoopConfig(projectKey);
    const config = {
      ...defaults, enrolled: true, caps: {
        ...defaults.caps, stageWip: { implement: 2, fix: 2, review: 2, preflight: 2, reservedReviewSlots: 0 },
      },
    };
    const tick = evaluateDeliveryLoopTick({ config, issues, now: 2, dispatchHolds: ownership.holds });
    expect(tick.wipOccupancy?.active).toMatchObject({ implement: 1, total: 1 });
    expect(tick.actions[0]?.action).toBe("dispatch_implement");
  }), { numRuns: 5 });
});

it("reports offline peer competition instead of checkout drift on adopted threads and blocks adoption of offline-held threads", () => {
  const peerRef = "pwragent://thread/peer-1?backend=codex&instanceId=pwr_00000000-0000-4000-8000-000000000005";
  const branchHold = "Held while M5 Max is offline (topic/shared stays with M5 Max).";
  const prHold = "Held while M5 Max is offline (#5840 stays with M5 Max).";

  const adoptedBranchOverlap = projectFactoryDeliveryOwnership({
    issues: [{
      ...makeIssue(1), state: "in_progress", adoptedThread: true, owningThreadId: adoptedThreadRef,
      owningWorktreePath: "/worktrees/local", branchName: "topic/shared",
    }],
    threads: [
      {
        threadRef: adoptedThreadRef, title: "Local Owner", hostLabel: "M4", status: "idle",
        worktreePath: "/worktrees/local", adoptionAllowed: true, offlineHoldReason: branchHold,
        branches: ["topic/shared"], issueReferences: [], pullRequests: [],
      },
      {
        threadRef: peerRef, title: "M5 Offline", hostLabel: "M5 Max", status: "offline",
        branches: ["topic/shared"], issueReferences: [], pullRequests: [],
      },
    ],
    openPullRequests: [],
    trackUnownedInProgress: true,
  });
  expect(adoptedBranchOverlap.holds.get("id-1")).toMatchObject({
    kind: "external_thread", threadRef: peerRef,
  });

  const adoptedPrOnlyOverlap = projectFactoryDeliveryOwnership({
    issues: [{
      ...makeIssue(2), state: "in_progress", adoptedThread: true, owningThreadId: adoptedThreadRef,
      owningWorktreePath: "/worktrees/local", branchName: "topic/local-only",
    }],
    threads: [
      {
        threadRef: adoptedThreadRef, title: "Local Owner", hostLabel: "M4", status: "idle",
        worktreePath: "/worktrees/local", adoptionAllowed: true, offlineHoldReason: prHold,
        branches: ["topic/local-only"], issueReferences: [], pullRequests: [{ number: 5840 }],
      },
      {
        threadRef: peerRef, title: "M5 PR", hostLabel: "M5 Max", status: "offline",
        branches: ["main"], issueReferences: [], pullRequests: [{ number: 5840 }],
      },
    ],
    openPullRequests: [],
    trackUnownedInProgress: true,
  });
  expect(adoptedPrOnlyOverlap.holds.get("id-2")).toEqual({
    kind: "adopted_thread", reason: prHold,
  });

  const unadoptedHeld = projectFactoryDeliveryOwnership({
    issues: [{ ...makeIssue(3), branchName: "topic/shared" }],
    threads: [
      {
        threadRef: adoptedThreadRef, title: "Local Unadopted", hostLabel: "M4", status: "idle",
        worktreePath: "/worktrees/local", adoptionAllowed: true, offlineHoldReason: branchHold,
        branches: ["topic/shared"], issueReferences: [], pullRequests: [],
      },
    ],
    openPullRequests: [],
    trackUnownedInProgress: true,
  });
  expect(unadoptedHeld.holds.get("id-3")?.kind).toBe("external_thread");
  expect(unadoptedHeld.threads[0]?.adoptableIssueKeys).toEqual([]);
});
