import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowRun,
  type FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";
import {
  advanceFactoryLocalStep,
  collectFactoryLocalItems,
  indexFactoryOwnershipThreads,
  projectFactoryPeerOwnership,
  projectFactoryRepoThreads,
  openFactoryLocalPullRequest,
  reconcileSettledWorkflowRun,
  settleFactoryWorkflowRun,
  type FactoryLocalItemsPorts,
} from "../factory/factory-local-threads";
import { AppRuntimeInstanceStore } from "../storage/app-runtime-instance-store";
import { SqliteThreadReviewStorage } from "../storage/thread-review-storage-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const NOW = 1_790_000_000_000;
const PROJECT_KEY = "directory:/Users/dev/PwrAgnt";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_COMMIT = "c".repeat(40);

it("keeps a review that could not run from clearing a verified local branch", async () => {
  const run: FactoryWorkflowRun = {
    backend: "codex", threadId: "t-1", workflowId: "local-delivery",
    done: [{ stepId: "verify", headOid: HEAD_A, baseOid: BASE_COMMIT, at: NOW }], resumedGates: [], updatedAt: NOW,
  };
  const review: ThreadReview = {
    backend: "codex", threadId: "t-1", id: "unavailable", title: "Review unavailable", sourceKey: "test",
    status: "handled", origin: "automatic", items: [], createdAt: NOW, updatedAt: NOW,
    context: { workspacePath: "/Users/dev/.pwragent/worktrees/wt1/PwrAgnt", headCommit: HEAD_A, baseCommit: BASE_COMMIT },
    couldNotRun: { reason: "no_verdict", explanation: "No reviewer verdict" },
  };
  const items = await collectFactoryLocalItems({
    listThreads: () => [makeThread()], hasActiveTurn: () => false, isLiveReviewRunning: () => false,
    iterateThreadReviews: () => [review], readWorkflowRun: () => run,
    readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: {} }), readProjectAutopilotMode: () => "off",
    projectLabel: () => "Fixture", isLocalOnly: () => true, localBaseRef: () => "refs/heads/main", readHeadOid: () => HEAD_A,
    git: async (_cwd, args) => args[0] === "symbolic-ref" ? "refs/heads/delivery" : args[1] === "--verify" ? BASE_COMMIT
      : args[0] === "rev-list" ? "0\t1" : "",
  }, [PROJECT_KEY]);
  expect(items[0]?.review.status).toBe("none");
  expect(items[0]?.disposition.nextStep?.step.kind).toBe("review");
});

function makeThread(overrides: Partial<NavigationThreadSummary> & {
  id?: string;
  branch?: string;
  dirtyFiles?: number;
  untrackedFiles?: number;
  ahead?: number;
  behind?: number;
  isBehindBase?: boolean;
  remotePeer?: { instanceId: string; instanceLabel: string };
} = {}): NavigationThreadSummary {
  const id = overrides.id ?? "t-1";
  const worktreePath = "/Users/dev/.pwragent/worktrees/wt1/PwrAgnt";
  return {
    id,
    source: "codex",
    title: "Local worktree feature",
    projectKey: PROJECT_KEY,
    updatedAt: NOW - 60_000,
    threadStatus: "idle",
    linkedDirectories: [
      {
        path: worktreePath,
        label: "PwrAgnt",
        gitBranch: overrides.branch ?? "feat/local-test",
        isWorktree: true,
      },
    ],
    gitWorkingState: {
      dirtyFiles: overrides.dirtyFiles ?? 0,
      dirtyAdditions: 42,
      dirtyDeletions: 7,
      untrackedFiles: overrides.untrackedFiles ?? 0,
      unpushedCommits: overrides.ahead ?? 1,
      baseBranch: "main",
      baseCommit: BASE_COMMIT,
      baseTipCommit: BASE_COMMIT,
      baseAheadCommitCount: overrides.ahead ?? 1,
      baseBehindCommitCount: overrides.behind ?? 0,
      isBehindBase: overrides.isBehindBase ?? (overrides.behind ?? 0) > 0,
    },
    ...(overrides.remotePeer
      ? {
        federation: {
          ref: {
            target: { scope: "remote" as const, instanceId: overrides.remotePeer.instanceId },
            backend: "codex" as const,
            threadId: id,
          },
          instanceLabel: overrides.remotePeer.instanceLabel,
          peerStatus: "connected" as const,
        },
      }
      : {}),
    ...overrides,
  } as unknown as NavigationThreadSummary;
}

const PR_LATE_WITH_AUDIT: FactoryWorkflowStep[] = [
  ...BUILTIN_FACTORY_WORKFLOWS[1]!.steps.slice(0, 2),
  {
    id: "audit",
    kind: "prompt",
    label: "Bug Hunt",
    badge: "Audited",
    gate: "pause",
    enabled: true,
    when: "always",
    text: "Use [$model-based-bug-hunt](.agents/skills/model-based-bug-hunt/SKILL.md) to audit.",
  },
  ...BUILTIN_FACTORY_WORKFLOWS[1]!.steps.slice(2),
];

function makeLibrary(steps: FactoryWorkflowStep[] = PR_LATE_WITH_AUDIT): FactoryWorkflowLibrarySnapshot {
  return {
    workflows: [
      {
        id: "custom:pr-late-audit",
        name: "PR Late · Audit",
        builtin: false,
        revision: 1,
        steps,
      },
    ],
    snippets: [],
    assignments: {
      [PROJECT_KEY]: { workflowId: "custom:pr-late-audit" },
    },
  };
}

describe("factory-local-threads main-process orchestration", () => {
  it("can release the background lease on shutdown after Factory sees a live review before its first result", async () => {
    const db = openInMemoryStateDb();
    onTestFinished(() => db.close());
    const leases = new AppRuntimeInstanceStore(db);
    const instanceId = "owner";
    expect(leases.acquireBackgroundLease({ instanceId, now: NOW }).acquired).toBe(true);
    const reviews = new SqliteThreadReviewStorage(db);
    const items = await collectFactoryLocalItems({
      listThreads: () => [makeThread()],
      hasActiveTurn: () => true,
      isLiveReviewRunning: () => true,
      iterateThreadReviews: identity => reviews.iterate({ ...identity, status: "all" }),
      readWorkflowRun: () => undefined,
      readWorkflowLibrary: () => makeLibrary(),
      readProjectAutopilotMode: () => "semi_auto",
      projectLabel: () => "PwrAgnt",
      readHeadOid: () => HEAD_A,
      now: () => NOW,
    }, [PROJECT_KEY]);
    expect(items[0]?.review.status).toBe("running");
    expect(leases.releaseBackgroundLease({ instanceId, now: NOW + 1 })).toBe(true);
  });

  it("resolves real git HEAD OID rather than recycling run.done or baseCommit, so badges turn stale on new commits", async () => {
    const runAtA: FactoryWorkflowRun = {
      backend: "codex",
      threadId: "t-1",
      workflowId: "custom:pr-late-audit",
      done: [
        { stepId: "review", headOid: HEAD_A, badge: "Reviewed", at: NOW - 120_000 },
        { stepId: "audit", headOid: HEAD_A, badge: "Audited", at: NOW - 90_000 },
      ],
      resumedGates: [],
      updatedAt: NOW - 90_000,
    };

    const readHeadOid = vi.fn().mockResolvedValue(HEAD_B);
    const ports: FactoryLocalItemsPorts = {
      listThreads: () => [makeThread({ ahead: 2 })],
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      iterateThreadReviews: () => [],
      readWorkflowRun: () => runAtA,
      readWorkflowLibrary: () => makeLibrary(),
      readProjectAutopilotMode: () => "semi_auto",
      projectLabel: () => "PwrAgnt",
      readHeadOid,
      now: () => NOW,
    };

    const items = await collectFactoryLocalItems(ports, [PROJECT_KEY]);
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(readHeadOid).toHaveBeenCalledTimes(1);
    expect(item.headOid).toBe(HEAD_B);
    expect(item.headOid).not.toBe(HEAD_A);
    expect(item.headOid).not.toBe(BASE_COMMIT);
    // Badges recorded at HEAD_A must now be marked stale at HEAD_B.
    expect(item.badges.length).toBeGreaterThan(0);
    expect(item.badges.every((badge) => badge.stale)).toBe(true);
    // Because HEAD advanced, review must no longer be treated as done at current head.
    const reviewStep = item.plan.find((entry) => entry.step.id === "review");
    expect(reviewStep?.status).not.toBe("done");
  });

  it("applies repo-defined FACTORY.md workflow over profile workflow library", async () => {
    const repoSteps: FactoryWorkflowStep[] = [
      { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true, when: "always" },
      { id: "cat", kind: "prompt", label: "Cat", badge: "Cat", gate: "auto", enabled: true, when: "always", text: "Run Cat" },
      { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true, when: "always" },
    ];
    const items = await collectFactoryLocalItems(
      {
        listThreads: () => [makeThread()],
        hasActiveTurn: () => false,
        isLiveReviewRunning: () => false,
        iterateThreadReviews: () => [],
        readWorkflowRun: () => undefined,
        readWorkflowLibrary: () => makeLibrary(),
        readRepoWorkflow: () => ({ name: "Team PR Late", steps: repoSteps }),
        readProjectAutopilotMode: () => "off",
        projectLabel: () => "PwrAgnt",
        readHeadOid: () => HEAD_A,
        now: () => NOW,
      },
      [PROJECT_KEY],
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.workflowName).toBe("Team PR Late");
    expect(items[0]!.plan.map((p) => p.step.id)).toEqual(["commit", "cat", "open_pr"]);
  });

  it("reconcileSettledWorkflowRun clears run.running across every step kind and verifies post-conditions before recording done", () => {
    const baseRun: FactoryWorkflowRun = {
      backend: "codex",
      threadId: "t-1",
      workflowId: "custom:pr-late-audit",
      done: [],
      resumedGates: [],
      updatedAt: NOW - 10_000,
    };
    const cleanGit = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
      baseBehindCommitCount: 0,
      isBehindBase: false,
    };

    // 1. Commit turn settled while working tree is STILL dirty -> clears running, does NOT mark done.
    const dirtyCommit = reconcileSettledWorkflowRun({
      run: { ...baseRun, running: { stepId: "commit", startedAt: NOW - 5_000 } },
      steps: PR_LATE_WITH_AUDIT,
      headOid: HEAD_A,
      agentRunning: false,
      review: { status: "none", open: 0, rounds: 0 },
      git: { ...cleanGit, dirtyFiles: 3 },
      now: NOW,
    });
    expect(dirtyCommit.changed).toBe(true);
    expect(dirtyCommit.run.running).toBeUndefined();
    expect(dirtyCommit.run.done).toHaveLength(0);

    // 2. Review settled with OPEN findings -> clears running, does NOT mark done so findings surface!
    const openReview = reconcileSettledWorkflowRun({
      run: { ...baseRun, running: { stepId: "review", startedAt: NOW - 5_000 } },
      steps: PR_LATE_WITH_AUDIT,
      headOid: HEAD_A,
      agentRunning: false,
      review: { status: "open", open: 2, rounds: 1, headOid: HEAD_A },
      git: cleanGit,
      now: NOW,
    });
    expect(openReview.changed).toBe(true);
    expect(openReview.run.running).toBeUndefined();
    expect(openReview.run.done).toHaveLength(0);

    // 3. Rebase settled with conflicts -> clears running and records failed.
    const conflictedRebase = reconcileSettledWorkflowRun({
      run: { ...baseRun, running: { stepId: "rebase", startedAt: NOW - 5_000 } },
      steps: PR_LATE_WITH_AUDIT,
      headOid: HEAD_A,
      agentRunning: false,
      review: { status: "none", open: 0, rounds: 0 },
      git: { ...cleanGit, rebaseInProgress: true, conflictedFiles: ["src/a.ts"] },
      now: NOW,
    });
    expect(conflictedRebase.changed).toBe(true);
    expect(conflictedRebase.run.running).toBeUndefined();
    expect(conflictedRebase.run.failed?.stepId).toBe("rebase");
    expect(conflictedRebase.run.done).toHaveLength(0);

    // 4. Rebase settled still behind base -> clears running, does NOT mark done.
    const behindRebase = reconcileSettledWorkflowRun({
      run: { ...baseRun, running: { stepId: "rebase", startedAt: NOW - 5_000 } },
      steps: PR_LATE_WITH_AUDIT,
      headOid: HEAD_A,
      agentRunning: false,
      review: { status: "none", open: 0, rounds: 0 },
      git: { ...cleanGit, baseBehindCommitCount: 2, isBehindBase: true },
      now: NOW,
    });
    expect(behindRebase.run.running).toBeUndefined();
    expect(behindRebase.run.done).toHaveLength(0);

    // 5. Prompt turn failed -> clears running and records failed instead of done.
    const failedPrompt = reconcileSettledWorkflowRun({
      run: { ...baseRun, running: { stepId: "audit", startedAt: NOW - 5_000 } },
      steps: PR_LATE_WITH_AUDIT,
      headOid: HEAD_A,
      agentRunning: false,
      review: { status: "none", open: 0, rounds: 0 },
      git: cleanGit,
      turnFailed: { message: "Turn cancelled" },
      now: NOW,
    });
    expect(failedPrompt.run.running).toBeUndefined();
    expect(failedPrompt.run.failed?.stepId).toBe("audit");
    expect(failedPrompt.run.done).toHaveLength(0);

    // 6. Clean prompt turn -> clears running, records done with badge at HEAD_A.
    const passedPrompt = reconcileSettledWorkflowRun({
      run: { ...baseRun, running: { stepId: "audit", startedAt: NOW - 5_000 } },
      steps: PR_LATE_WITH_AUDIT,
      headOid: HEAD_A,
      agentRunning: false,
      review: { status: "none", open: 0, rounds: 0 },
      git: cleanGit,
      now: NOW,
    });
    expect(passedPrompt.run.running).toBeUndefined();
    expect(passedPrompt.run.done).toEqual([
      { stepId: "audit", headOid: HEAD_A, badge: "Audited", at: NOW },
    ]);
  });

  it("settleFactoryWorkflowRun skips work when no step is running and persists once on real settlement", async () => {
    const saveWorkflowRun = vi.fn();
    const listThreads = vi.fn().mockReturnValue([makeThread()]);

    // No running step -> 0 thread reads, 0 saves.
    const didSettleNone = await settleFactoryWorkflowRun(
      {
        listThreads,
        hasActiveTurn: () => false,
        isLiveReviewRunning: () => false,
        iterateThreadReviews: () => [],
        readWorkflowRun: () => undefined,
        saveWorkflowRun,
        readWorkflowLibrary: () => makeLibrary(),
        readProjectAutopilotMode: () => "semi_auto",
        projectLabel: () => "PwrAgnt",
        readHeadOid: () => HEAD_A,
        now: () => NOW,
      },
      { backend: "codex", threadId: "t-1" },
    );
    expect(didSettleNone).toBe(false);
    expect(listThreads).not.toHaveBeenCalled();
    expect(saveWorkflowRun).not.toHaveBeenCalled();

    // Open-finding review settled -> clears run.running and saves once without marking done.
    const openReviewRecord: ThreadReview = {
      id: "rev-1",
      backend: "codex",
      threadId: "t-1",
      sourceKey: "managed-review:1",
      title: "Review",
      status: "open",
      context: { workspacePath: "/Users/dev/.pwragent/worktrees/wt1/PwrAgnt", headCommit: HEAD_A },
      items: [{ id: "f-1", title: "Fix race", status: "open", createdAt: NOW - 5_000, updatedAt: NOW - 5_000 }],
      createdAt: NOW - 5_000,
      updatedAt: NOW - 2_000,
    };
    const didSettleReview = await settleFactoryWorkflowRun(
      {
        listThreads,
        hasActiveTurn: () => false,
        isLiveReviewRunning: () => false,
        iterateThreadReviews: () => [openReviewRecord],
        readWorkflowRun: () => ({
          backend: "codex",
          threadId: "t-1",
          workflowId: "custom:pr-late-audit",
          done: [],
          resumedGates: [],
          running: { stepId: "review", startedAt: NOW - 10_000 },
          updatedAt: NOW - 10_000,
        }),
        saveWorkflowRun,
        readWorkflowLibrary: () => makeLibrary(),
        readProjectAutopilotMode: () => "semi_auto",
        projectLabel: () => "PwrAgnt",
        readHeadOid: () => HEAD_A,
        now: () => NOW,
      },
      { backend: "codex", threadId: "t-1" },
    );
    expect(didSettleReview).toBe(true);
    expect(saveWorkflowRun).toHaveBeenCalledTimes(1);
    const saved = saveWorkflowRun.mock.calls[0]![0] as FactoryWorkflowRun;
    expect(saved.running).toBeUndefined();
    expect(saved.done).toHaveLength(0);
  });

  it("refuses advanceFactoryLocalStep on remote federated threads and refuses skip without resolved headOid", async () => {
    const remoteItems = await collectFactoryLocalItems(
      {
        listThreads: () => [makeThread({ id: "t-remote", remotePeer: { instanceId: "peer-mac", instanceLabel: "Mac Studio" } })],
        hasActiveTurn: () => false,
        isLiveReviewRunning: () => false,
        iterateThreadReviews: () => [],
        readWorkflowRun: () => undefined,
        readWorkflowLibrary: () => makeLibrary(),
        readProjectAutopilotMode: () => "off",
        projectLabel: () => "PwrAgnt",
        now: () => NOW,
      },
      [PROJECT_KEY],
    );
    expect(remoteItems).toHaveLength(1);
    const submitThreadReply = vi.fn();
    const saveWorkflowRun = vi.fn();

    await expect(
      advanceFactoryLocalStep(
        {
          readLocalItem: async () => remoteItems[0],
          readWorkflowLibrary: () => makeLibrary(),
          readWorkflowRun: () => undefined,
          saveWorkflowRun,
          listProjectSkills: async () => ({ projectKey: PROJECT_KEY, configuredHarnesses: ["codex"], skills: [] }),
          submitThreadReply,
          startManagedReview: vi.fn(),
          declineOpenReviewFindings: vi.fn(),
          openLocalPullRequest: vi.fn(),
        },
        { projectKey: PROJECT_KEY, backend: "codex", threadId: "t-remote", stepId: "review" },
      ),
    ).rejects.toThrow(/Mac Studio/);
    expect(submitThreadReply).not.toHaveBeenCalled();
    expect(saveWorkflowRun).not.toHaveBeenCalled();

    // Local thread without resolved headOid -> `skip` fails instead of writing literal "skipped" as headOid.
    const noHeadItems = await collectFactoryLocalItems(
      {
        listThreads: () => [makeThread({ id: "t-nohead" })],
        hasActiveTurn: () => false,
        isLiveReviewRunning: () => false,
        iterateThreadReviews: () => [],
        readWorkflowRun: () => undefined,
        readWorkflowLibrary: () => makeLibrary(),
        readProjectAutopilotMode: () => "off",
        projectLabel: () => "PwrAgnt",
        readHeadOid: () => undefined,
        now: () => NOW,
      },
      [PROJECT_KEY],
    );
    await expect(
      advanceFactoryLocalStep(
        {
          readLocalItem: async () => noHeadItems[0],
          readWorkflowLibrary: () => makeLibrary(),
          readWorkflowRun: () => undefined,
          saveWorkflowRun,
          listProjectSkills: async () => ({ projectKey: PROJECT_KEY, configuredHarnesses: ["codex"], skills: [] }),
          submitThreadReply,
          startManagedReview: vi.fn(),
          declineOpenReviewFindings: vi.fn(),
          openLocalPullRequest: vi.fn(),
        },
        { projectKey: PROJECT_KEY, backend: "codex", threadId: "t-nohead", stepId: "review", override: "skip" },
      ),
    ).rejects.toThrow(/resolved head commit/i);
    expect(saveWorkflowRun).not.toHaveBeenCalled();
  });

  it.each([1, 2])("checks authority at publication boundary %s before the next write", async (deniedCheck) => {
    let checks = 0;
    const git = vi.fn(async (_cwd: string, args: string[]) => {
      if (args[0] === "symbolic-ref") return "feature";
      if (args[0] === "rev-parse") return HEAD_A;
      if (args[0] === "rev-list") return "0";
      return "";
    });
    const requestGithub = vi.fn();
    await expect(openFactoryLocalPullRequest({
      git, requestGithub, attachPullRequest: vi.fn(),
      resolveWorktree: async () => ({ cwd: "/fixture", origin: { host: "github.com", owner: "example", repo: "fixture" },
        title: "Fixture", baseBranch: "main", badges: [], rebaseRequired: false }),
      authorize: async (head) => {
        expect(head).toBe(HEAD_A);
        if (++checks === deniedCheck) throw new Error("Factory grant revoked");
      },
    }, { projectKey: PROJECT_KEY, backend: "codex", threadId: "t-1" })).rejects.toThrow("Factory grant revoked");
    expect(git.mock.calls.map(([, args]) => args)).toContainEqual([
      "fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", "origin", "+refs/heads/main:refs/remotes/origin/main",
    ]);
    expect(git.mock.calls.filter(([, args]) => args[0] === "push")).toHaveLength(deniedCheck - 1);
    expect(requestGithub).not.toHaveBeenCalled();
  });

  it.each(["fetch", "rev-list"])("stops automatic publication when the base %s fails", async (failedCommand) => {
    const git = vi.fn(async (_cwd: string, args: string[]) => {
      if (args[0] === failedCommand) throw new Error("Delivery base unavailable");
      if (args[0] === "symbolic-ref") return "feature";
      if (args[0] === "rev-parse") return HEAD_A;
      if (args[0] === "rev-list") return "0";
      return "";
    });
    const requestGithub = vi.fn().mockResolvedValue({ number: 9 });
    const attachPullRequest = vi.fn();
    await expect(openFactoryLocalPullRequest({
      git, requestGithub, attachPullRequest, authorize: async () => {},
      resolveWorktree: async () => ({ cwd: "/fixture", origin: { host: "github.com", owner: "example", repo: "fixture" },
        remoteName: "publish", title: "Fixture", baseBranch: "main", badges: [], rebaseRequired: true }),
    }, { projectKey: PROJECT_KEY, backend: "codex", threadId: "t-1" })).rejects.toThrow(/could not refresh/i);
    expect(git.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(requestGithub).not.toHaveBeenCalled();
    expect(attachPullRequest).not.toHaveBeenCalled();
  });

  it("cancels a legacy PR when enrollment changes during forge admission", async () => {
    let live = false;
    const attachPullRequest = vi.fn();
    await expect(openFactoryLocalPullRequest({
      git: async (_, args) => args[0] === "symbolic-ref" ? "feature" : args[0] === "rev-parse" ? HEAD_A : "",
      beforePublish: () => { if (live) throw new Error("PR Late"); },
      requestGithub: async (_, request) => {
        live = true;
        request.beforeDispatch?.();
        return { number: 9 };
      },
      attachPullRequest,
      resolveWorktree: async () => ({ cwd: "/fixture", origin: { host: "github.com", owner: "example", repo: "fixture" },
        title: "Fixture", baseBranch: "main", badges: [], rebaseRequired: true }),
    }, { projectKey: PROJECT_KEY, backend: "codex", threadId: "t-1" })).rejects.toMatchObject({ code: "cancelled" });
    expect(attachPullRequest).not.toHaveBeenCalled();
  });

  it("validates branchName before git switch -c in openFactoryLocalPullRequest and appends badge checklist", async () => {
    const gitCalls: string[][] = [];
    const fakeGit = vi.fn(async (_cwd: string, args: string[]) => {
      gitCalls.push(args);
      if (args[0] === "status") return "";
      if (args[0] === "symbolic-ref") throw new Error("detached HEAD");
      if (args[0] === "rev-list") return "0";
      if (args[0] === "rev-parse") return HEAD_A;
      return "";
    });
    const requestGithub = vi.fn().mockResolvedValue({ number: 912, html_url: "https://github.com/pwrdrvr/PwrAgnt/pull/912" });
    const attachPullRequest = vi.fn().mockResolvedValue(undefined);

    // Reject option-like branchName (`--orphan`) before `git switch -c`.
    await expect(
      openFactoryLocalPullRequest(
        {
          git: fakeGit,
          resolveWorktree: async () => ({
            cwd: "/Users/dev/.pwragent/worktrees/wt1/PwrAgnt",
            origin: { host: "github.com", owner: "pwrdrvr", repo: "PwrAgnt" },
            title: "Local feature",
            baseBranch: "main",
            badges: [],
            rebaseRequired: false,
          }),
          requestGithub,
          attachPullRequest,
        },
        { projectKey: PROJECT_KEY, backend: "codex", threadId: "t-1", branchName: "--orphan" },
      ),
    ).rejects.toThrow(/not a valid branch name/i);
    expect(gitCalls.some((args) => args[0] === "switch")).toBe(false);

    // Valid branchName succeeds, switches branch, pushes, appends badge checklist, and attaches PR.
    gitCalls.length = 0;
    const opened = await openFactoryLocalPullRequest(
      {
        git: fakeGit,
        resolveWorktree: async () => ({
          cwd: "/Users/dev/.pwragent/worktrees/wt1/PwrAgnt",
          origin: { host: "github.com", owner: "pwrdrvr", repo: "PwrAgnt" },
          title: "Local feature",
          baseBranch: "main",
          badges: [{ stepId: "audit", stepLabel: "Bug Hunt", label: "Audited", stale: false, headOid: HEAD_A }],
          rebaseRequired: true,
        }),
        requestGithub,
        attachPullRequest,
      },
      { projectKey: PROJECT_KEY, backend: "codex", threadId: "t-1", branchName: "feat/safe-branch" },
    );
    expect(opened.prNumber).toBe(912);
    expect(opened.branch).toBe("feat/safe-branch");
    expect(gitCalls.some((args) => args[0] === "switch" && args[2] === "feat/safe-branch")).toBe(true);
    const githubBody = (requestGithub.mock.calls[0]![1] as { body: { body: string } }).body.body;
    expect(githubBody).toContain("Audited");
    expect(attachPullRequest).toHaveBeenCalledTimes(1);
  });
});

it("offers adoption only in the effective workspace, even when another repo is linked", () => {
  const thread = {
    ...makeThread({
      linkedDirectories: [
        { id: "a", path: "/work/aster", label: "Aster", kind: "worktree", worktreePath: "/worktrees/aster" },
        { id: "b", path: "/work/birch", label: "Birch", kind: "worktree", worktreePath: "/worktrees/birch" },
      ],
      projectKey: "directory:/work/aster",
    }),
    factoryTurnCwd: "/worktrees/aster",
  };
  const read = (projectKey: string) => projectFactoryRepoThreads({
    projectKey, threads: [thread], localHostLabel: "Local", hasActiveTurn: () => false,
  });
  expect(read("directory:/work/aster")[0]).toMatchObject({
    adoptionAllowed: true,
    worktreePath: path.join(path.sep, "worktrees", "aster"),
  });
  expect(read("directory:/work/birch")[0]).toMatchObject({ adoptionAllowed: false });
  expect(read("directory:/work/birch")[0]?.worktreePath).toBeUndefined();
});

it.each([false, true])("keeps short issue numbers in the thread's repository (federated=%s)", (remote) => {
  const thread = {
    ...makeThread({
      title: "Implement #17, follow up on other/birch#20",
      linkedDirectories: [
        { id: "a", path: "/work/aster", label: "Aster", kind: "local", repositoryKey: "github.com/fixture/aster" },
        { id: "b", path: "/work/birch", label: "Birch", kind: "local", repositoryKey: "github.com/other/birch" },
      ],
      projectKey: "directory:/work/aster",
      ...(remote ? { remotePeer: { instanceId: "peer-a", instanceLabel: "Peer" } } : {}),
    }),
    ...(remote ? {} : { factoryTurnCwd: "/work/aster" }),
  };
  const read = (projectKey: string, repositoryKey: string) => projectFactoryRepoThreads({
    projectKey, repositoryKey, threads: [thread], localHostLabel: "Local", hasActiveTurn: () => false,
  });
  expect(read("directory:/work/aster", "github.com/fixture/aster")[0]?.issueReferences).toEqual(["#17"]);
  expect(read("directory:/work/birch", "github.com/other/birch")[0]?.issueReferences).toEqual([]);
});

it("projects a shared thread once per repository and permits adoption only in its effective clone", () => {
  const repo = "github.com/fixture/aster";
  const other = "github.com/fixture/birch";
  const dirs = [
    { id: "a", path: "/work/a", label: "A", repositoryKey: repo, gitBranch: "unrelated" },
    { id: "b", path: "/work/b", label: "B", repositoryKey: repo, gitBranch: "active" },
    { id: "c", path: "/work/c", label: "C", repositoryKey: other, gitBranch: "other" },
  ];
  const thread = {
    ...makeThread({ projectKey: "directory:/work/a", linkedDirectories: dirs.map((dir) => ({ ...dir, kind: "local" })) }),
    factoryTurnCwd: "/work/b",
  };
  const hasActiveTurn = vi.fn(() => false);
  const response = projectFactoryPeerOwnership({
    repositoryKeys: [repo, other], localIndex: indexFactoryOwnershipThreads([thread]), hasActiveTurn,
    matched: new Map(dirs.map((dir) => [`directory:${dir.path}`, dir.repositoryKey])),
  });
  expect(response.deliveryOwnership).toMatchObject({
    [repo]: [{ adoptionAllowed: true, branches: ["active"] }],
    [other]: [{ adoptionAllowed: false, branches: ["other"] }],
  });
  expect(hasActiveTurn).toHaveBeenCalledTimes(2);
});

it("indexes every thread workspace once for a fleet of distinct projects", () => {
  const projects = Array.from({ length: 40 }, (_, index) => `/work/project-${index}`);
  let visits = 0;
  const lookup = indexFactoryOwnershipThreads(projects.map((path, n) => ({
    ...makeThread({ id: `thread-${n}`, projectKey: `directory:${path}` }),
    get linkedDirectories() {
      visits += 1;
      return [{ id: path, kind: "local" as const, path, label: path }];
    },
  })));
  expect(projects.map((path) => lookup(`directory:${path}`).length)).toEqual(projects.map(() => 1));
  expect(visits).toBe(projects.length);
});

it("reads PR Late base and counts from the delivery ref despite a different editor merge base", async () => {
  const git = vi.fn(async (_cwd: string, args: string[]) => {
    if (args[0] === "rev-parse" && args.at(-1) === "refs/remotes/origin/main") return HEAD_B;
    if (args[0] === "rev-list" && args.at(-1) === HEAD_B + "..." + HEAD_A) return "3\t4";
    throw new Error("Unexpected Git read");
  });
  const thread = makeThread({ ahead: 1 });
  thread.gitWorkingState = { ...thread.gitWorkingState!, baseBranch: "other" };
  const items = await collectFactoryLocalItems({
    listThreads: () => [thread, { ...thread, id: "t-2" }], hasActiveTurn: () => false, isLiveReviewRunning: () => false,
    iterateThreadReviews: () => [], readWorkflowRun: () => undefined, readDeliveryBaseBranch: () => "main",
    readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: { [PROJECT_KEY]: { workflowId: "pr-late" } } }),
    readProjectAutopilotMode: () => "semi_auto", projectLabel: () => "Fixture", readHeadOid: () => HEAD_A,
    git, readDeliveryRemoteName: async () => "origin",
  }, [PROJECT_KEY]);
  expect(items).toHaveLength(2);
  expect(items[0]?.git).toMatchObject({ baseTipCommit: HEAD_B, baseBehindCommitCount: 3, baseAheadCommitCount: 4 });
  expect(git).toHaveBeenCalledTimes(2);
});

it("replans after a base-only change using the shared owner observation without Git fanout", async () => {
  const thread = makeThread({ ahead: 1 });
  const git = vi.fn(async () => { throw new Error("Redundant Git read"); });
  const ports: FactoryLocalItemsPorts = {
    listThreads: () => [thread], hasActiveTurn: () => false, isLiveReviewRunning: () => false,
    iterateThreadReviews: () => [], readWorkflowRun: () => undefined, readDeliveryBaseBranch: () => "main",
    readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: { [PROJECT_KEY]: { workflowId: "pr-late" } } }),
    readProjectAutopilotMode: () => "semi_auto", projectLabel: () => "Fixture", readHeadOid: () => HEAD_A,
    git, readLaunchBase: async () => ({ baseTipCommit: BASE_COMMIT, baseAheadCommitCount: 1, baseBehindCommitCount: 0 }),
  };
  const read = async () => (await collectFactoryLocalItems(ports, [PROJECT_KEY]))[0]!;
  const { policyKey } = await read();
  ports.readWorkflowRun = () => ({
    workflowId: "pr-late", threadId: thread.id, backend: "codex", updatedAt: NOW, resumedGates: [],
    done: [{ stepId: "investigate", turnId: "investigate-turn", at: NOW, headOid: HEAD_A, baseOid: BASE_COMMIT, policyKey }],
  });
  expect((await read()).disposition.nextStep?.step.id).toBe("review");
  ports.readLaunchBase = async () => ({ baseTipCommit: HEAD_B, baseAheadCommitCount: 1, baseBehindCommitCount: 1 });
  const stale = await read();
  expect(stale.headOid).toBe(HEAD_A);
  expect(stale.disposition.nextStep).toMatchObject({ step: { id: "investigate" }, stale: true });
  ports.readLaunchBase = async () => undefined;
  expect((await read()).disposition.nextStep?.status).toBe("blocked");
  expect(git).not.toHaveBeenCalled();
});

it("excludes clean idle squash-merged local and remote threads from Factory items across early and late workflows", async () => {
  const mergedPr = {
    provider: "github.com",
    org: "pwrdrvr",
    repo: "PwrAgnt",
    number: 114,
    headRefName: "feat/squashed",
    baseRefName: "main",
    headSha: HEAD_A,
    commitShas: [HEAD_A],
    state: "passing" as const,
    checkState: "passing" as const,
    lifecycleState: "merged" as const,
    url: "https://github.com/pwrdrvr/PwrAgnt/pull/114",
  };
  const localMerged = makeThread({
    id: "t-local-merged",
    ahead: 4,
    prs: [mergedPr],
    observedGitBranch: "feat/squashed",
  });
  localMerged.gitWorkingState = {
    ...localMerged.gitWorkingState!,
    headCommit: HEAD_A,
    baseBehindCommitCount: 6,
  };
  const remoteMerged = makeThread({
    id: "t-remote-merged",
    ahead: 4,
    prs: [mergedPr],
    observedGitBranch: "feat/squashed",
    federation: {
      instanceLabel: "M4 Mini",
      peerStatus: "connected",
      ref: {
        backend: "codex",
        threadId: "t-remote-merged",
        target: { scope: "remote", instanceId: "peer-1" },
      },
    },
  });
  remoteMerged.gitWorkingState = {
    ...remoteMerged.gitWorkingState!,
    headCommit: HEAD_A,
    baseBehindCommitCount: 6,
  };

  for (const workflowId of ["pr-early", "pr-late"] as const) {
    const items = await collectFactoryLocalItems({
      listThreads: () => [localMerged, remoteMerged],
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      iterateThreadReviews: () => [],
      readWorkflowRun: () => undefined,
      readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: { [PROJECT_KEY]: { workflowId } } }),
      readProjectAutopilotMode: () => "semi_auto",
      projectLabel: () => "Fixture",
      readHeadOid: () => HEAD_A,
    }, [PROJECT_KEY]);
    expect(items).toEqual([]);
  }

  // Local checkouts must still observe a newer live HEAD even when cached
  // `gitWorkingState.headCommit` still matches the merged PR.
  const revisedItems = await collectFactoryLocalItems({
    listThreads: () => [localMerged],
    hasActiveTurn: () => false,
    isLiveReviewRunning: () => false,
    iterateThreadReviews: () => [],
    readWorkflowRun: () => undefined,
    readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: { [PROJECT_KEY]: { workflowId: "pr-early" } } }),
    readProjectAutopilotMode: () => "semi_auto",
    projectLabel: () => "Fixture",
    readHeadOid: () => HEAD_B,
  }, [PROJECT_KEY]);
  expect(revisedItems).toHaveLength(1);
  expect(revisedItems[0]?.headOid).toBe(HEAD_B);
});
