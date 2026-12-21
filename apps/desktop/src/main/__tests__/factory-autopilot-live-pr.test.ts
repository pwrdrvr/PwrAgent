import { createFactoryLinkedThreadReader } from "../factory/factory-linked-threads";
import { describe, expect, it, vi } from "vitest";
import {
  FactoryAutopilotEngine,
  type FactoryAutopilotStore,
} from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryObserveEntry, FactoryRun } from "@pwragent/shared/factory-autopilot";
import {
  createClientAutoMergeCoordinator,
  dispatchWalkthroughMessageAndReview,
  executeClosePrAndSettle,
  fetchGithubPrLiveSnapshot,
  mapFactoryPrAssessmentToJevOverrides,
  postGithubPrUndoComment,
} from "../factory/factory-autopilot-live-pr";

class MemoryStore implements FactoryAutopilotStore {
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
      .filter((r) => r.projectKey === projectKey)
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  saveRunAndObserveEntries(
    _previousRevision: number | undefined,
    nextRun: FactoryRun,
    newObserveEntries: readonly FactoryObserveEntry[],
  ): void {
    this.runs.set(`${nextRun.projectKey}::${nextRun.id}`, structuredClone(nextRun));
    for (const entry of newObserveEntries) {
      this.observe.set(entry.id, structuredClone(entry));
    }
  }

  listObserveEntries(projectKey: string, sinceMs: number, limit = 200): FactoryObserveEntry[] {
    return [...this.observe.values()]
      .filter((e) => e.projectKey === projectKey && e.createdAt >= sinceMs)
      .slice(0, limit)
      .map((e) => structuredClone(e));
  }

  resolveObserveEntry() {
    return undefined;
  }
}

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_OID = "9".repeat(40);

describe("executeClosePrAndSettle", () => {
  it("closes the PR and refuses to settle when another non-terminal PR remains open on the thread", async () => {
    const closePullRequest = vi.fn(async () => {});
    const settleThread = vi.fn(async () => ({}));

    const result = await executeClosePrAndSettle(
      {
        closePullRequest,
        readThreadOpenPrUrls: () => [
          "https://github.com/northwind-labs/Aster/pull/101",
          "https://github.com/northwind-labs/Aster/pull/102",
        ],
        settleThread,
      },
      {
        repository: "northwind-labs/Aster",
        prNumber: 101,
        prUrl: "https://github.com/northwind-labs/Aster/pull/101",
        settleThread: true,
        linkedThread: { backend: "codex", threadId: "thr-1" },
      },
    );

    expect(closePullRequest).toHaveBeenCalledWith({
      repository: "northwind-labs/Aster",
      prNumber: 101,
      prUrl: "https://github.com/northwind-labs/Aster/pull/101",
    });
    expect(settleThread).not.toHaveBeenCalled();
    expect(result.closed).toBe(true);
    expect(result.settled).toBe(false);
    expect(result.settleRefusal).toBe("other-open-prs");
  });

  it("closes the PR and settles the linked thread when this PR is the sole remaining non-terminal PR", async () => {
    const closePullRequest = vi.fn(async () => {});
    const settleThread = vi.fn(async () => ({}));

    const result = await executeClosePrAndSettle(
      {
        closePullRequest,
        readThreadOpenPrUrls: () => ["https://github.com/Northwind-Labs/Aster/pull/101/"],
        settleThread,
      },
      {
        repository: "northwind-labs/Aster",
        prNumber: 101,
        prUrl: "https://github.com/northwind-labs/Aster/pull/101",
        settleThread: true,
        linkedThread: { backend: "codex", threadId: "thr-1" },
      },
    );

    expect(closePullRequest).toHaveBeenCalledTimes(1);
    expect(settleThread).toHaveBeenCalledWith({ backend: "codex", threadId: "thr-1" });
    expect(result.closed).toBe(true);
    expect(result.settled).toBe(true);
    expect(result.settleRefusal).toBeUndefined();
  });

  it("propagates thread settle refusal when the linked thread is currently busy", async () => {
    const result = await executeClosePrAndSettle(
      {
        closePullRequest: async () => {},
        readThreadOpenPrUrls: () => ["https://github.com/northwind-labs/Aster/pull/101"],
        settleThread: async () => ({ refusal: "Thread is currently running a turn." }),
      },
      {
        repository: "northwind-labs/Aster",
        prNumber: 101,
        prUrl: "https://github.com/northwind-labs/Aster/pull/101",
        settleThread: true,
        linkedThread: { backend: "codex", threadId: "thr-1" },
      },
    );

    expect(result.closed).toBe(true);
    expect(result.settled).toBe(false);
    expect(result.settleRefusal).toBe("Thread is currently running a turn.");
  });
});

describe("dispatchWalkthroughMessageAndReview", () => {
  it("runs review before message when reviewTiming is before_message", async () => {
    const calls: string[] = [];
    const result = await dispatchWalkthroughMessageAndReview(
      {
        submitTurn: async () => {
          calls.push("turn");
          return { status: "queued", queueEntryId: "q-1" };
        },
        submitReview: async () => {
          calls.push("review");
          return { status: "started" };
        },
      },
      {
        backend: "codex",
        threadId: "thr-1",
        message: "Please rebase and fix the failing spec.",
        reviewTiming: "before_message",
      },
    );

    expect(calls).toEqual(["review", "turn"]);
    expect(result.reviewStatus).toBe("started");
    expect(result.messageStatus).toBe("queued");
  });

  it("schedules review immediately after started turn when reviewTiming is after_message", async () => {
    const calls: string[] = [];
    const result = await dispatchWalkthroughMessageAndReview(
      {
        submitTurn: async () => {
          calls.push("turn");
          return { status: "started", turnId: "t-1" };
        },
        submitReview: async () => {
          calls.push("review");
          return { status: "scheduled" };
        },
      },
      {
        backend: "codex",
        threadId: "thr-1",
        message: "Tighten the retry logic.",
        reviewTiming: "after_message",
      },
    );

    expect(calls).toEqual(["turn", "review"]);
    expect(result.messageStatus).toBe("started");
    expect(result.reviewStatus).toBe("scheduled");
  });

  it("defers review registration until a queued message starts when reviewTiming is after_message", async () => {
    const submitReview = vi.fn(async () => ({ status: "scheduled" as const }));
    let savedTrigger: (() => Promise<void>) | undefined;
    const result = await dispatchWalkthroughMessageAndReview(
      {
        submitTurn: async () => ({ status: "queued", queueEntryId: "q-99" }),
        submitReview,
        scheduleReviewAfterQueuedTurn: ({ triggerReview }) => {
          savedTrigger = triggerReview;
        },
      },
      {
        backend: "codex",
        threadId: "thr-1",
        message: "Address the review comments.",
        reviewTiming: "after_message",
      },
    );

    expect(result.messageStatus).toBe("queued");
    expect(result.reviewStatus).toBe("scheduled_after_queue");
    expect(submitReview).not.toHaveBeenCalled();
    expect(savedTrigger).toBeDefined();

    await savedTrigger!();
    expect(submitReview).toHaveBeenCalledTimes(1);
  });
});

describe("createClientAutoMergeCoordinator", () => {
  function setupRun(mode: "semi_auto" | "observe" = "semi_auto") {
    const store = new MemoryStore();
    let clock = 1_790_000_000_000;
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const basePolicy = defaultFactoryPolicy({
      ref: "refs/remotes/origin/main",
      commitOid: BASE_OID,
      found: true,
    });
    const policy = { ...basePolicy, autopilot: { ...basePolicy.autopilot, mode } };
    const attached = engine.attachOrUpdateManualPr({
      projectKey: "directory:/example/aster",
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 205,
      title: "Harden cache eviction",
      changedFiles: ["src/cache.ts"],
      url: "https://github.com/northwind-labs/Aster/pull/205",
      policy,
      headOid: HEAD_A,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      mergeableState: "clean",
      checksState: "pending",
    });
    const armed = engine.applyEvent("directory:/example/aster", attached.run.id, {
      kind: "client_merge_queued",
      prNumber: 205,
      prUrl: "https://github.com/northwind-labs/Aster/pull/205",
      headOid: HEAD_A,
      armedBy: "operator",
      at: ++clock,
    });
    return { engine, run: armed.run };
  }

  it("refuses merge while checks are pending or conflicts exist, then squash-merges once checks pass on exact head", async () => {
    const { engine, run } = setupRun("semi_auto");
    const squashMergePullRequest = vi.fn(async () => ({ merged: true, summary: "Squash merged #205" }));
    const fresh = { headOid: HEAD_A, draft: false, lifecycle: "open" as const, mergeableState: "clean" as const,
      checksPassedAtHead: false, repositoryId: "repo-A" };
    const coordinator = createClientAutoMergeCoordinator(engine, {
      readLiveState: async () => fresh,
      readGuards: () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      squashMergePullRequest,
    });

    await coordinator.evaluateRun(run, { headOid: HEAD_A, lifecycle: "open", draft: false,
      checksState: "passed", mergeableState: "clean" });
    expect(squashMergePullRequest).not.toHaveBeenCalled();
    expect(engine.readRun(run.projectKey, run.id)?.clientMergeQueue?.status).toBe("waiting");
    fresh.checksPassedAtHead = true;

    // Pending checks -> does not merge.
    await coordinator.evaluateRun(run, {
      lifecycle: "open",
      draft: false,
      headOid: HEAD_A,
      checksState: "pending",
      mergeableState: "clean",
    });
    expect(squashMergePullRequest).not.toHaveBeenCalled();

    // Conflicting -> does not merge.
    await coordinator.evaluateRun(engine.readRun(run.projectKey, run.id)!, {
      lifecycle: "open",
      draft: false,
      headOid: HEAD_A,
      checksState: "passed",
      mergeableState: "conflicting",
    });
    expect(squashMergePullRequest).not.toHaveBeenCalled();

    // Wrong head SHA -> does not merge AND cancels armed client auto-merge for safety!
    await coordinator.evaluateRun(engine.readRun(run.projectKey, run.id)!, {
      lifecycle: "open",
      draft: false,
      headOid: HEAD_B,
      checksState: "passed",
      mergeableState: "clean",
    });
    expect(squashMergePullRequest).not.toHaveBeenCalled();
    expect(engine.readRun(run.projectKey, run.id)?.clientMergeQueue?.status).toBe("cancelled");

    // Re-arm on HEAD_A, then exact head SHA, open, non-draft, passed checks, clean -> squash merges once!
    engine.applyEvent(run.projectKey, run.id, {
      kind: "client_merge_queued",
      prNumber: 205,
      prUrl: "https://github.com/northwind-labs/Aster/pull/205",
      headOid: HEAD_A,
      armedBy: "operator",
      at: Date.now(),
    });
    await coordinator.evaluateRun(engine.readRun(run.projectKey, run.id)!, {
      lifecycle: "open",
      draft: false,
      headOid: HEAD_A,
      checksState: "passed",
      mergeableState: "clean",
    });
    expect(squashMergePullRequest).toHaveBeenCalledTimes(1);
    expect(squashMergePullRequest).toHaveBeenCalledWith(expect.objectContaining({
      prNumber: 205,
      headOid: HEAD_A,
    }));
    const finalRun = engine.readRun(run.projectKey, run.id)!;
    expect(finalRun.clientMergeQueue?.status).toBe("merged");
    expect(finalRun.prLifecycle).toBe("merged");
  });

  it("refuses merge when a hands-off, merge-hold, or Forge Automation pause guard is active", async () => {
    const { engine, run } = setupRun("semi_auto");
    const squashMergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    const coordinator = createClientAutoMergeCoordinator(engine, {
      readLiveState: async () => undefined,
      readGuards: () => ({ handsOff: false, mergeHeld: true, forgeAutomationPaused: false }),
      squashMergePullRequest,
    });

    await coordinator.evaluateRun(run, {
      lifecycle: "open",
      draft: false,
      headOid: HEAD_A,
      checksState: "passed",
      mergeableState: "clean",
    });
    expect(squashMergePullRequest).not.toHaveBeenCalled();
  });
});

describe("GitHub live PR snapshot, Jev overrides, undo comment, and linked threads", () => {
  it("parses changedFiles, human approvals, and unresolved review comments from GraphQL", async () => {
    const requestGithub = vi.fn(async () => ({
      data: {
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            headRefOid: HEAD_A,
            baseRefOid: BASE_OID,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: "APPROVED",
            files: { nodes: [{ path: "src/index.ts" }, { path: "src/cache.ts" }] },
            latestReviews: {
              nodes: [
                { state: "APPROVED", submittedAt: "2026-11-29T10:00:00Z", commit: { oid: HEAD_A }, author: { __typename: "User", login: "alice" } },
                { state: "APPROVED", submittedAt: "2026-11-29T10:01:00Z", commit: { oid: HEAD_A }, author: { __typename: "Bot", login: "dependabot" } },
                { state: "APPROVED", commit: null, author: { __typename: "User", login: "unbound" } },
                { state: "APPROVED", commit: { oid: HEAD_A }, author: { login: "unidentified" } },
                { state: "APPROVED", commit: { oid: HEAD_A }, author: { __typename: "User", login: "renovate" } },
              ],
            },
            reviewThreads: {
              nodes: [
                {
                  isResolved: false,
                  isOutdated: false,
                  path: "src/cache.ts",
                  line: 42,
                  comments: {
                    nodes: [
                      { id: "c1", body: "Guard empty cache key", createdAt: "2026-11-29T10:05:00Z", url: "https://github.com/northwind-labs/Aster/pull/10#discussion_r1", commit: { oid: HEAD_A }, author: { __typename: "User", login: "bob" } },
                    ],
                  },
                },
                {
                  isResolved: true,
                  isOutdated: false,
                  path: "src/index.ts",
                  line: 10,
                  comments: {
                    nodes: [
                      { id: "c2", body: "Already resolved", createdAt: "2026-11-29T09:00:00Z", url: "https://github.com/northwind-labs/Aster/pull/10#discussion_r2", commit: { oid: HEAD_A }, author: { __typename: "User", login: "bob" } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    }));

    const snap = await fetchGithubPrLiveSnapshot({
      requestGithub,
      repository: "northwind-labs/Aster",
      prNumber: 10,
    });
    expect(snap).toBeDefined();
    expect(snap?.changedFiles).toEqual(["src/index.ts", "src/cache.ts"]);
    expect(snap?.mergeableState).toBe("clean");
    expect(snap?.humanApprovals).toHaveLength(1);
    expect(snap?.humanApprovals[0]?.actor).toBe("alice");
    expect(snap?.reviewComments).toHaveLength(1);
    expect(snap?.reviewComments[0]?.body).toBe("Guard empty cache key");
  });

  it.each([
    [HEAD_A, "SUCCESS", true], [HEAD_B, "SUCCESS", false], [HEAD_A, "PENDING", false], [HEAD_A, "FAILURE", false],
  ] as const)("uses only successful live checks for the pinned head (%s, %s)", async (oid, state, expected) => {
    const snap = await fetchGithubPrLiveSnapshot({
      repository: "org/repo", prNumber: 3,
      requestGithub: async () => ({ data: { repository: { pullRequest: {
        state: "OPEN", isDraft: false, headRefOid: HEAD_A,
        commits: { nodes: [{ commit: { oid, statusCheckRollup: { state } } }] },
      } } } }),
    });
    expect(snap?.checksPassedAtHead).toBe(expected);
  });

  it.each(["BEHIND", "UNSTABLE", "BLOCKED"])("holds %s heads and retains incomplete-file and repository evidence", async (state) => {
    const snapshot = await fetchGithubPrLiveSnapshot({
      repository: "org/repo", prNumber: 3,
      requestGithub: async () => ({ data: { repository: { id: "repo-node", pullRequest: {
        state: "OPEN", isDraft: false, headRefOid: HEAD_A, mergeable: "MERGEABLE", mergeStateStatus: state,
      } } } }),
    });
    expect(snapshot).toMatchObject({ repositoryId: "repo-node", mergeableState: "blocked", changedFilesTruncated: true });
  });

  it("maps FACTORY_PR_PRESET answers conservatively into LandingRiskJevOverrides", () => {
    const low = mapFactoryPrAssessmentToJevOverrides({
      answers: { impact: "limited", evidence_coverage: "comprehensive", regression_risk: "low" },
    });
    expect(low?.alignment?.points).toBe(1);
    expect(low?.errorDetection?.points).toBe(1);

    const high = mapFactoryPrAssessmentToJevOverrides({
      answers: { impact: "severe", evidence_coverage: "absent", regression_risk: "high" },
    });
    expect(high?.alignment?.points).toBe(3);
    expect(high?.errorDetection?.points).toBe(3);

    const unknown = mapFactoryPrAssessmentToJevOverrides({
      answers: { impact: "unknown", evidence_coverage: "unknown", regression_risk: "unknown" },
    });
    expect(unknown).toBeUndefined();
  });

  it("computes canCloseAndSettle strictly from open PR count and posts undo comments", async () => {
    const linked = createFactoryLinkedThreadReader({
      readAttachments: () => [
        {
          backend: "codex",
          threadId: "t-single",
          title: "Single PR thread",
          prs: [
            { url: "https://github.com/northwind-labs/Aster/pull/1", lifecycleState: "open", state: "open" } as never,
            { url: "https://github.com/northwind-labs/Aster/pull/2", lifecycleState: "merged", state: "merged" } as never,
          ],
        },
        {
          backend: "codex",
          threadId: "t-multi",
          title: "Two open PRs thread",
          prs: [
            { url: "https://github.com/northwind-labs/Aster/pull/3", lifecycleState: "open", state: "open" } as never,
            { url: "https://github.com/northwind-labs/Aster/pull/4", lifecycleState: "open", state: "open" } as never,
          ],
        },
      ],
      isThreadRunning: () => false,
    });

    const resolved = linked.readSnapshot("northwind-labs/Aster", []);
    expect(resolved["https://github.com/northwind-labs/aster/pull/1"]?.canCloseAndSettle).toBe(true);
    expect(resolved["https://github.com/northwind-labs/aster/pull/1"]?.openPrCount).toBe(1);
    expect(resolved["https://github.com/northwind-labs/aster/pull/3"]?.canCloseAndSettle).toBe(false);
    expect(resolved["https://github.com/northwind-labs/aster/pull/3"]?.openPrCount).toBe(2);

    const requestGithub = vi.fn(async () => ({}));
    await postGithubPrUndoComment({
      requestGithub,
      repository: "northwind-labs/Aster",
      prNumber: 1,
      body: "Undo: git revert abc1234",
    });
    expect(requestGithub).toHaveBeenCalledWith(
      { provider: "github", host: "github.com", owner: "northwind-labs", repo: "Aster" },
      expect.objectContaining({
        method: "POST",
        path: "repos/northwind-labs/Aster/issues/1/comments",
      }),
    );
  });
});

it("reads the actual Decisions compact answer array including the numeric coverage score", () => {
  const overrides = mapFactoryPrAssessmentToJevOverrides({
    answers: [
      { name: "impact", type: "choice", choice: "limited", confidence: 1 },
      { name: "evidence_coverage", type: "score", score: 3, confidence: 1 },
      { name: "regression_risk", type: "choice", choice: "low", confidence: 1 },
    ],
  });
  expect(overrides).toMatchObject({ alignment: { points: 1 }, errorDetection: { points: 1 } });
});
