import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planQueuedDeliveries, type ThreadTurnQueueEntry } from "@pwragent/owner-core/thread-turn-queue";
import { claimAgentReviewBudget, type AgentReviewBudget } from "@pwragent/owner-core/agent-review-admission";
import type {
  AppServerPendingRequestNotification,
  AppServerReviewPullRequestSnapshot,
  AppServerReviewTarget,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildPendingTurnId } from "@pwragent/shared/turn-placeholder";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  immutableReviewDiffHash,
  isTargetCoveredByRecordedReviews,
  requestedPullRequestKeys,
} from "../app-server/agent-review-submission";
import { reviewedPullRequestKeys } from "../pr-status/active-pr-review";
import { resolvePostRepairPullRequest, type ReviewPullRequestLookup } from "../app-server/pull-request-review";
import { buildAgentFollowUpToolHandler } from "../scheduled-actions/agent-follow-up-tool";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { autoFixReviewFindingsPrompt, fixReviewFindingsPrompt, isReviewFixPromptText } from "../../shared/review-fix-prompts";
import * as gitExecutable from "../app-server/git-executable";
import { PullRequestRepositoryAliases } from "../pr-status/pr-repository-aliases";
import { setProviderAutomationPoliciesResolver } from "../settings/provider-automation-policy-service";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { SqliteThreadReviewStorage } from "../storage/thread-review-storage-sqlite";
import { ThreadReviewService } from "../thread-reviews/thread-review-service";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { isolateProcessGitEnvironment } from "./helpers/isolated-git";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import {
  callRegistryMcpTool,
  createDeferred,
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";

const thread = { backend: "codex" as const, threadId: "review-parent" };
const pullRequest = {
  provider: "github.com", org: "example", repo: "project", number: 1,
  url: "https://github.com/example/project/pull/1", prKey: "github.com/example/project#1",
};

function commit(value: number): Extract<AppServerReviewTarget, { type: "commit" }> {
  return { type: "commit", sha: value.toString(16).padStart(40, "0"), title: null };
}

type ReviewOwner = {
  registry: DesktopBackendRegistry;
  codexClient: MockBackendClient;
  ask: (turnId: string, target: AppServerReviewTarget, callId: string, cwd?: string) => Promise<boolean>;
  askDetail: (turnId: string, target: AppServerReviewTarget, callId: string, cwd?: string) => Promise<{ accepted: boolean; text: string }>;
  emitStarted: (turnId: string) => Promise<void>;
  complete: (turnId: string) => Promise<void>;
  start: (source: "automation" | "desktop", prAutomation?: AppServerThreadMessageOrigin["prAutomation"]) => Promise<string>;
  settleFinding: (turnId: string, reviewId: string, itemId: string) => Promise<boolean>;
  settleFindingResult: (turnId: string, reviewId: string, itemId: string, note?: string) => Promise<{ success: boolean; contentItems: Array<{ text?: string }> }>;
  providerStarts: () => number;
};

async function withReviewOwner<T>(run: (owner: ReviewOwner) => Promise<T>, options: {
  overlayStore?: ReturnType<typeof createOverlayStoreMock> | SqliteOverlayStore;
  lookup?: ReviewPullRequestLookup;
  turnPrefix?: string;
  startTurnResults?: Array<{ threadId: string; turnId: string }>;
  beforeReview?: () => Promise<void>;
  cwd?: string;
} = {}): Promise<T> {
  let started = 0;
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["turn/start", "review/start", "thread/resume"] },
    ...(options.cwd ? { threads: [{
      id: thread.threadId, source: thread.backend, title: "Review parent", titleSource: "explicit",
      linkedDirectories: [{ id: options.cwd, kind: "local", label: "Project", path: options.cwd }],
    }] } : {}),
    startTurnResults: options.startTurnResults ?? Array.from({ length: 20 }, (_, index) => ({
      threadId: thread.threadId, turnId: `${options.turnPrefix ?? "turn"}-${index}`,
    })),
  });
  vi.spyOn(codexClient, "startReview").mockImplementation(async ({ threadId }) => {
    const turnId = `review-${++started}`;
    await options.beforeReview?.();
    return { threadId, reviewThreadId: threadId, turnId };
  });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: options.overlayStore ?? createOverlayStoreMock(), threadTitleGenerationService: null,
  });
  registry.setReviewPullRequestLookup(options.lookup);
  const server = registry as unknown as {
    handleServerRequest(backend: "codex", request: AppServerPendingRequestNotification): Promise<{ success: boolean; contentItems: Array<{ text?: string }> }>;
  };
  const emitStarted = async (turnId: string) => await codexClient.emit({
    method: "turn/started",
    params: { threadId: thread.threadId, turnId, turn: { id: turnId } },
  });
  const askDetail = async (
    turnId: string,
    target: AppServerReviewTarget,
    callId: string,
    cwd?: string,
  ): Promise<{ accepted: boolean; text: string }> => {
    const result = await callRegistryMcpTool({
      registry, ...thread, turnId, tool: "start_review", args: { target, ...(cwd ? { cwd } : {}) }, callId,
    });
    const text = result?.content
      ?.flatMap((item) => (item.type === "text" && typeof item.text === "string" ? [item.text] : []))
      .join("\n") ?? "";
    return {
      accepted: result?.isError !== true && result?.structuredContent?.status === "scheduled",
      text,
    };
  };
  const settleFindingResult = async (turnId: string, id: string, itemId: string, note = "Fixed and committed before settling.") => {
    const callId = `settle-${itemId}-${note}`;
    return await server.handleServerRequest(thread.backend, {
      method: "item/tool/call",
      params: {
        threadId: thread.threadId, turnId, requestId: callId, callId, namespace: "pwragent", tool: "update_review_item",
        arguments: { id, itemId, status: "addressed", note },
      },
    });
  };
  try {
    return await run({
      registry,
      codexClient,
      ask: async (turnId, target, callId, cwd) => (await askDetail(turnId, target, callId, cwd)).accepted,
      askDetail,
      emitStarted,
      complete: async (turnId) => await codexClient.emit({
        method: "turn/completed",
        params: { threadId: thread.threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
      }),
      start: async (source, prAutomation) => {
        const input = [{ type: "text" as const, text: "Review the current change" }];
        const result = prAutomation ? await registry.submitTurnIfIdle({
          ...thread, input, origin: "automation",
          messageOrigin: { kind: "pwragent", prAutomation },
        }) : await registry.startTurn({
          ...thread, input, ...(source === "automation" ? { messageOrigin: { kind: "pwragent" } } : {}),
        }, source);
        if (!("turnId" in result)) throw new Error("The fixture expected a new turn");
        const { turnId } = result;
        await emitStarted(turnId);
        return turnId;
      },
      settleFinding: async (turnId, id, itemId) => (await settleFindingResult(turnId, id, itemId)).success,
      settleFindingResult,
      providerStarts: () => started,
    });
  } finally {
    await registry.close();
  }
}

type ReviewRepairStep = "agent" | "operator" | "address";
type OperatorReviewKey = "absent" | "distinct" | "same-text-as-agent";

async function replayRepairAdmissions(steps: ReviewRepairStep[], key: OperatorReviewKey, terminalReplays: number) {
  const stateDb = openInMemoryStateDb();
  try {
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(stateDb));
    await withReviewOwner(async (owner) => {
      const finding = installReviewFinding(owner.registry, reviews);
      const turnId = await owner.start("automation", {
        kind: "watch", prKey: pullRequest.prKey, prNumber: pullRequest.number, headSha: commit(1).sha, outcome: "success",
      });
      const operatorKey = key === "same-text-as-agent" ? JSON.stringify(["agent-review", turnId]) : "operator-review";
      let addressed = false;
      let operatorId: string | undefined;
      for (const [index, step] of steps.entries()) {
        if (step === "address") {
          expect(await owner.settleFinding(turnId, finding.id, finding.items[0]!.id)).toBe(true);
          addressed = true;
        } else if (step === "agent") {
          expect(await owner.ask(turnId, commit(2), `agent-${index}`)).toBe(!addressed);
        } else {
          const result = await owner.registry.submitReview({
            ...thread, target: commit(3), ...(key === "absent" ? {} : { idempotencyKey: operatorKey }),
          });
          if (result.status !== "scheduled") throw new Error("The operator review should wait for the active turn");
          operatorId ??= result.pendingReviewId;
          expect(result.pendingReviewId).toBe(operatorId);
        }
      }
      await owner.complete(turnId);
      for (let i = 0; i < terminalReplays; i++) await owner.complete(turnId);
      for (let i = 1; i <= owner.providerStarts(); i++) await owner.complete(`review-${i}`);
      const receipt = registryModules(owner.registry).turnState.reviewAdmissionsForThread(thread)
        .find((admission) => admission.pendingReviewId === operatorId);
      expect({ starts: owner.providerStarts(), status: receipt?.status, target: receipt?.request.target })
        .toEqual({ starts: 1, status: "started", target: commit(3) });
    });
  } finally {
    stateDb.close();
  }
}

function installReviewFinding(registry: DesktopBackendRegistry, reviews: ThreadReviewService, pr = pullRequest, add = vi.fn()) {
  registry.setPwrAgentThreadTodoHandler({
    add, update: vi.fn(), list: vi.fn(), resolve: vi.fn(),
    reviews: {
      record: (identity, input) => reviews.record(identity, input),
      list: (identity, status) => reviews.list({ ...identity, status }),
      contextFor: (identity, id) => reviews.contextFor(identity, id),
      hasMatchingReview: (identity, matches) => reviews.hasMatchingReview(identity, matches),
      update: (identity, request, context) => reviews.updateWithOutcome(request, "agent", identity, undefined, context?.beforeAddressingFinding),
    },
  });
  return reviews.record(thread, {
    sourceKey: "review-1", title: "Initial review", items: [{ title: "Correct watch attribution" }],
    context: { workspacePath: "/repo", pullRequest: pr, headCommit: commit(1).sha },
  });
}

function seedUnrelatedReviewAdmissions(registry: DesktopBackendRegistry, count: number) {
  const { turnState } = registryModules(registry);
  for (let index = 0; index < count; index++) {
    const owner = { backend: thread.backend, threadId: `unrelated-${index}` };
    const receipt = {
      ...owner, pendingReviewId: `other-review-${index}`, invokingTurnId: `other-turn-${index}`,
      request: { ...owner, target: commit(index + 1) }, createdAt: index, updatedAt: index,
    };
    turnState.setReviewAdmission({ ...receipt, status: "scheduled" });
    turnState.setReviewAdmission({ ...receipt, status: "cancelled", error: "Superseded" });
  }
}

describe("agent review submission", () => {
  it("uses destination identities from recorded snapshots and only explicit URLs from requests", () => {
    const snapshot = {
      pullRequest: { ...pullRequest, org: "source-fork", url: "https://github.com/Another/Project/pull/1" },
      capturedAt: 1, baseCommit: commit(1).sha, mergeBaseCommit: commit(2).sha, headCommit: commit(3).sha,
    };
    const target = { type: "pullRequest" as const, url: pullRequest.url, snapshot };
    const other = "github.com/another/project#1";
    expect(reviewedPullRequestKeys({ workspacePath: "/repo", pullRequest, pullRequestSnapshot: snapshot }))
      .toEqual([pullRequest.prKey, other]);
    expect(requestedPullRequestKeys(target)).toEqual([pullRequest.prKey]);
    expect(requestedPullRequestKeys({
      type: "pullRequests", pullRequests: [target, { url: snapshot.pullRequest.url }],
    })).toEqual([pullRequest.prKey, other]);
    expect(requestedPullRequestKeys(commit(1))).toBeUndefined();
    for (const url of ["https://other.example/example/project/pull/1", pullRequest.url + "0".repeat(20)]) {
      expect(requestedPullRequestKeys({ ...target, url })).toBeUndefined();
    }
  });

  it("identifies the same set of PR diffs across reordered requests and refreshed snapshots", () => {
    const snapshot = (number: number, capturedAt: number): AppServerReviewPullRequestSnapshot => ({
      pullRequest: {
        provider: "github.com", org: "example", repo: "project", number,
        url: `https://github.com/example/project/pull/${number}`, baseRefName: "main", headRefName: "fix",
      },
      capturedAt, baseCommit: "a".repeat(40), mergeBaseCommit: "b".repeat(40), headCommit: "c".repeat(40),
    });
    const identify = (snapshots: AppServerReviewPullRequestSnapshot[]) => immutableReviewDiffHash({
      ...thread,
      target: { type: "pullRequests", pullRequests: snapshots.map((item) => ({ url: item.pullRequest.url, snapshot: item })) },
    });
    fc.assert(fc.property(fc.uniqueArray(fc.integer({ min: 1, max: 100 }), { minLength: 2, maxLength: 5 }),
      fc.nat(), (numbers, newest) => {
        const original = numbers.map((number) => snapshot(number, 0));
        const refreshed = numbers.map((number) => snapshot(number, newest)).reverse();
        // A newer base tip with the same merge base does not change the reviewed diff.
        refreshed[0]!.baseCommit = "d".repeat(40);
        expect(identify(original)).toBe(identify(refreshed));
        refreshed[0]!.headCommit = "e".repeat(40);
        expect(identify(original)).not.toBe(identify(refreshed));
      }));
  });

  it("charges distinct immutable commit diffs to the same automatic review budget", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 100 }), { minLength: 4, maxLength: 7 }),
      (commits) => {
        let budget: AgentReviewBudget | undefined;
        for (const [index, value] of commits.entries()) {
          const next = claimAgentReviewBudget(budget, {
            ...thread, turnId: `wake-${index}`, diff: immutableReviewDiffHash({ ...thread, target: commit(value) }),
          });
          if (index >= 3) {
            expect(next).toBe("limit");
          } else {
            if (typeof next === "string") throw new Error(`Review ${index + 1} refused: ${next}`);
            expect(next.attempts).toHaveLength(index + 1);
            budget = next;
          }
        }
      },
    ));
  });

  it("bounds automatic review starts even as each CI wake names a different commit", async () => {
    // Exercise the longest sequence through the real registry once. Vary
    // the diff identities above without rebuilding the owner for each case.
    await withReviewOwner(async (owner) => {
      for (const value of [1, 2, 3, 4, 5, 6, 7]) {
        const turn = await owner.start("automation", {
          kind: "watch", prKey: pullRequest.prKey, prNumber: pullRequest.number, headSha: commit(value).sha, outcome: "success",
        });
        const accepted = await owner.ask(turn, commit(value), `call-${value}`);
        await owner.complete(turn);
        if (accepted) await owner.complete(`review-${owner.providerStarts()}`);
        expect(accepted).toBe(value <= 3);
        expect(owner.providerStarts()).toBe(Math.min(value, 3));
      }
    });
  });

  it("stops the fourth CI wake and lets a new operator turn request another review", async () => {
    await withReviewOwner(async (owner) => {
      for (const value of [1, 2, 3, 4]) {
        const turn = await owner.start("automation");
        const accepted = await owner.ask(turn, commit(value), `auto-${value}`);
        await owner.complete(turn);
        if (accepted) await owner.complete(`review-${owner.providerStarts()}`);
        expect(accepted).toBe(value < 4);
      }
      const operator = await owner.start("desktop");
      await owner.complete(operator);
      const next = await owner.start("automation");
      expect(await owner.ask(next, commit(4), "after-operator")).toBe(true);
      await owner.complete(next);
      await owner.complete("review-4");
    });
  });

  it.each(["before", "after"] as const)("never launches a repeat review requested %s the CI-success turn addresses a finding", async (order) => {
    const { dbPath, tempDir } = createTempStateDb("review-fix-watch-");
    const stateDb = StateDb.open(dbPath);
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(stateDb));
    try {
      await withReviewOwner(async (owner) => {
        const initial = await owner.start("automation");
        expect(await owner.ask(initial, commit(1), "initial-review")).toBe(true);
        await owner.complete(initial);
        await owner.complete("review-1");

        const review = installReviewFinding(owner.registry, reviews);
        const fix = commit(2);
        const watch = await owner.start("automation", {
          kind: "watch", prKey: pullRequest.prKey, prNumber: pullRequest.number, headSha: commit(1).sha, outcome: "success",
        });
        if (order === "before") expect(await owner.ask(watch, fix, "review-before-settlement")).toBe(true);
        const settlement = await owner.settleFindingResult(watch, review.id, review.items[0]!.id);
        expect(settlement.success).toBe(true);
        const result = JSON.parse(settlement.contentItems[0]!.text!);
        if (order === "before") expect(result.cancelledReview).toMatchObject({ pendingReviewId: expect.any(String), reason: expect.stringContaining("review-fix turn") });
        else expect(result).not.toHaveProperty("cancelledReview");
        const settled = reviews.list({ ...thread, status: "handled" })[0]!;
        expect(settled.items[0]?.status).toBe("addressed");
        expect(reviews.recordFixedThrough(review.id, fix.sha, settled.resolution!.at)?.fixedThroughCommit).toBe(fix.sha);
        const repeat = await owner.askDetail(watch, fix, "repeat-after-fix");
        await owner.complete(watch);
        if (owner.providerStarts() > 1) await owner.complete("review-2");
        expect({ accepted: repeat.accepted, starts: owner.providerStarts() }).toEqual({ accepted: false, starts: 1 });
        expect(repeat.text).toContain("does not schedule another review from a review-fix turn");

        const operator = await owner.start("desktop");
        expect(await owner.ask(operator, fix, "explicit-review-of-fix")).toBe(true);
        await owner.complete(operator);
        await owner.complete("review-2");
        expect(owner.providerStarts()).toBe(2);
      });
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("preserves an unkeyed operator review queued before the agent addresses the finding", async () => {
    await replayRepairAdmissions(["agent", "operator", "address"], "absent", 1);
  });

  it.each([false, true])("restores the spent budget when an operator turn becomes a repair (queued review: %s)", async (queued) => {
    const { dbPath, tempDir } = createTempStateDb("review-repair-budget-");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const db = StateDb.open(dbPath);
    const overlayStore = new SqliteOverlayStore(db);
    try {
      await withReviewOwner(async (owner) => {
        for (const value of [1, 2, 3]) {
          const automated = await owner.start("automation");
          expect(await owner.ask(automated, commit(value), `spend-${value}`)).toBe(true);
          await owner.complete(automated);
          await owner.complete(`review-${value}`);
        }
        const review = installReviewFinding(owner.registry, new ThreadReviewService(new SqliteThreadReviewStorage(db)));
        const prior = overlayStore.readAgentReviewBudget(thread);
        const operator = await owner.start("desktop");
        if (queued) expect(await owner.ask(operator, commit(4), "review-before-repair")).toBe(true);
        const settlement = await measureSqliteWrites(() => owner.settleFinding(operator, review.id, review.items[0]!.id));
        expect(settlement.result).toBe(true);
        await owner.complete(operator);
        const wake = await owner.start("automation");
        const accepted = await owner.ask(wake, commit(5), "wake-after-repair");
        await owner.complete(wake);
        if (accepted) await owner.complete("review-4");
        expect(accepted).toBe(false);
        expect(overlayStore.readAgentReviewBudget(thread)).toEqual({
          ...prior, lockedAfterRepair: true, repairedPullRequestKeys: [pullRequest.prKey],
        });
        expectSqliteWriteBudget({ scenario: "agent-review-operator-reclassified", writes: settlement.writes,
          note: "The owner settles the finding and restores the prior review budget together in one commit. At 100 reclassifications/day, about 1.65 MB/day total." });
      }, { overlayStore });
    } finally {
      db.close();
      removeTempStateDbDir(tempDir);
      vi.unstubAllEnvs();
    }
  });

  it.each([undefined, "Clarified the resolution."])("keeps an operator review after repeating an addressed update (%s)", async (note) => {
    const db = openInMemoryStateDb();
    try {
      await withReviewOwner(async (owner) => {
        const review = installReviewFinding(owner.registry, new ThreadReviewService(new SqliteThreadReviewStorage(db)));
        const fix = await owner.start("automation");
        expect(await owner.settleFinding(fix, review.id, review.items[0]!.id)).toBe(true);
        await owner.complete(fix);
        const operator = await owner.start("desktop");
        expect(await owner.ask(operator, commit(1), "operator-review")).toBe(true);
        expect((await owner.settleFindingResult(operator, review.id, review.items[0]!.id, note)).success).toBe(true);
        await owner.complete(operator);
        if (owner.providerStarts()) await owner.complete("review-1");
        expect(owner.providerStarts()).toBe(1);
      });
    } finally {
      db.close();
    }
  });

  it("separates the operator and agent queues even when their request keys match", async () => {
    await replayRepairAdmissions(["operator", "agent", "address"], "same-text-as-agent", 1);
  });

  it("admits reviews without enumerating the receipts from unrelated threads", async () => {
    await withReviewOwner(async (owner) => {
      const turnId = await owner.start("automation");
      seedUnrelatedReviewAdmissions(owner.registry, 8);
      const allAdmissions = vi.spyOn(registryModules(owner.registry).turnState, "reviewAdmissions");
      expect(await owner.ask(turnId, commit(1), "review-with-unrelated-history")).toBe(true);
      await expect(owner.registry.submitReview({
        ...thread, target: commit(2), idempotencyKey: "operator-with-unrelated-history",
      })).resolves.toMatchObject({ status: "scheduled" });
      const globalReads = allAdmissions.mock.calls.length;
      await owner.complete(turnId);
      await owner.complete("review-1");
      await owner.complete("review-2");
      expect(globalReads).toBe(0);
    });
  });

  it.each(["auto-fix", "watch"] as const)("refuses an agent review during a %s merge-conflict repair", async (kind) => {
    await withReviewOwner(async (owner) => {
      const repair = await owner.start("automation", {
        kind, prKey: pullRequest.prKey, prNumber: pullRequest.number, headSha: commit(1).sha,
        eventKinds: ["merge-conflict"], ...(kind === "watch" ? { outcome: "failure" } : {}),
      });
      const requested = await owner.askDetail(repair, commit(2), "review-conflict-repair");
      await owner.complete(repair);
      if (requested.accepted) await owner.complete("review-1");
      expect({ accepted: requested.accepted, starts: owner.providerStarts() }).toEqual({ accepted: false, starts: 0 });
    });
  });

  it("starts one review when concurrent calls use different call IDs in the same turn", async () => {
    await withReviewOwner(async (owner) => {
      const first = await owner.start("automation");
      expect(await Promise.all([
        owner.ask(first, commit(1), "initial"),
        owner.ask(first, commit(1), "parallel-retry"),
      ])).toEqual([true, true]);
      await owner.complete(first);
      await owner.complete("review-1");
      expect(owner.providerStarts()).toBe(1);
    });
  });

  it("refuses to run the same immutable review in a later automated turn", async () => {
    await withReviewOwner(async (owner) => {
      const first = await owner.start("automation");
      expect(await owner.ask(first, commit(1), "initial")).toBe(true);
      await owner.complete(first);
      await owner.complete("review-1");
      const later = await owner.start("automation");
      const accepted = await owner.ask(later, commit(1), "later-retry");
      await owner.complete(later);
      if (accepted) await owner.complete("review-2");
      expect(accepted).toBe(false);
      expect(owner.providerStarts()).toBe(1);
    });
  });

  it("deduplicates a full commit when either request names the thread checkout explicitly", async () => {
    // Turn completion checks the branch. An existing empty directory lets the
    // filesystem probe rule out a repository. A missing path falls back to
    // launching Git, which uses a PowerShell Job wrapper on Windows.
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pwragent-review-parent-"));
    const restoreGitEnvironment = isolateProcessGitEnvironment();
    const runGit = vi.spyOn(gitExecutable, "runGitCommand");
    try {
      for (const explicitFirst of [false, true]) {
        const value = 1;
        await withReviewOwner(async (owner) => {
          const first = await owner.start("automation");
          expect(await owner.ask(first, commit(value), "first", explicitFirst ? cwd : undefined)).toBe(true);
          await owner.complete(first);
          await owner.complete("review-1");
          const later = await owner.start("automation");
          const duplicate = await owner.ask(later, commit(value), "duplicate", explicitFirst ? undefined : cwd);
          await owner.complete(later);
          if (duplicate) await owner.complete("review-2");
          expect(duplicate).toBe(false);
          expect(owner.providerStarts()).toBe(1);
        }, { cwd });
        expect(runGit).not.toHaveBeenCalled();
      }
    } finally {
      runGit.mockRestore();
      restoreGitEnvironment();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps the next independent review waiting when the invoking terminal is redelivered", async () => {
    const enteringProvider = createDeferred<void>();
    const providerRelease = createDeferred<void>();
    await withReviewOwner(async (owner) => {
      const turnId = await owner.start("automation");
      for (const value of [1, 2]) {
        await expect(owner.registry.submitReview({
          ...thread, target: commit(value), idempotencyKey: `operator-${value}`,
        })).resolves.toMatchObject({ status: "scheduled" });
      }
      const terminal = owner.complete(turnId);
      try {
        await enteringProvider.promise;
        await registryModules(owner.registry).managedReviewService.drainPendingReviewStartsForTerminalTurn({
          ...thread, turnId, method: "turn/completed",
        });
      } finally {
        providerRelease.resolve();
        await terminal;
      }
      expect(owner.providerStarts()).toBe(1);
      await owner.complete("review-1");
      expect(owner.providerStarts()).toBe(2);
      await owner.complete("review-2");
    }, {
      beforeReview: async () => {
        enteringProvider.resolve();
        await providerRelease.promise;
      },
    });
  });

  it("retains the admission limit and rejects retries after the owner restarts", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("review-admission-");
    const admissions: Awaited<ReturnType<typeof measureSqliteWrites<boolean>>>[] = [];
    try {
      for (const value of [1, 2, 3, 4]) {
        // Reopen the same profile database under a fresh backend owner.
        const reopened = StateDb.open(dbPath);
        try {
          await withReviewOwner(async (owner) => {
            const turn = await owner.start("automation");
            const { result, writes } = await measureSqliteWrites(async () =>
              await owner.ask(turn, commit(value), `restart-${value}`));
            await owner.complete(turn);
            if (result) await owner.complete("review-1");
            expect(result).toBe(value < 4);
            expect(owner.providerStarts()).toBe(value < 4 ? 1 : 0);
            admissions.push({ result, writes });
          }, { overlayStore: new SqliteOverlayStore(reopened), turnPrefix: `restart-${value}` });
        } finally {
          reopened.close();
        }
      }
    } finally {
      removeTempStateDbDir(tempDir);
      vi.unstubAllEnvs();
    }
    for (const { result, writes } of admissions) {
      expectSqliteWriteBudget({
        scenario: result ? "agent-review-admission" : "agent-review-refusal",
        note: result
          ? "One commit per admitted agent review. At 100 admissions/day and 8,240 WAL bytes per commit, about 0.82 MB/day."
          : "A review refused at the limit makes no writes.",
        writes,
      });
    }
  });

  it("preserves an operator turn's reset across a restart before another review is requested", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("review-rearm-");
    try {
      const beforeRestart = StateDb.open(dbPath);
      const measured = await withReviewOwner(async (owner) => {
        for (const value of [1, 2, 3]) {
          const turn = await owner.start("automation");
          expect(await owner.ask(turn, commit(value), `review-${value}`)).toBe(true);
          await owner.complete(turn);
          await owner.complete(`review-${value}`);
        }
        const reset = await measureSqliteWrites(() => owner.start("desktop"));
        await owner.complete(reset.result);
        const idle = await measureSqliteWrites(() => owner.start("desktop"));
        await owner.complete(idle.result);
        return { reset: reset.writes, idle: idle.writes };
      }, { overlayStore: new SqliteOverlayStore(beforeRestart), turnPrefix: "before-rearm-restart" }).finally(() => {
        beforeRestart.close();
      });
      const afterRestart = StateDb.open(dbPath);
      try {
        await withReviewOwner(async (owner) => {
          const turn = await owner.start("automation");
          const accepted = await owner.ask(turn, commit(1), "after-restart");
          await owner.complete(turn);
          if (accepted) await owner.complete("review-1");
          expect(accepted).toBe(true);
          expect(owner.providerStarts()).toBe(1);
        }, { overlayStore: new SqliteOverlayStore(afterRestart), turnPrefix: "after-rearm-restart" });
      } finally {
        afterRestart.close();
      }
      expectSqliteWriteBudget({
        scenario: "agent-review-operator-reset",
        note: "An accepted operator turn clears used review attempts in one commit. At 100 resets/day and 8,240 WAL bytes per commit, about 0.82 MB/day.",
        writes: measured.reset,
      });
      expectSqliteWriteBudget({
        scenario: "agent-review-operator-reset-empty",
        note: "An accepted operator turn with no used review attempts makes no review admission writes.",
        writes: measured.idle,
      });
    } finally {
      removeTempStateDbDir(tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("recognizes single-finding and multi-finding canonical review-fix prompts", () => {
    const single = [{ title: "Keep search available", priority: 2 }];
    const multi = [
      { title: "Keep search available", priority: 2 },
      { title: "Avoid duplicate writes", priority: 3 },
    ];
    expect(isReviewFixPromptText(autoFixReviewFindingsPrompt("Review of PR #4493", single))).toBe(true);
    expect(isReviewFixPromptText(autoFixReviewFindingsPrompt("Review of PR #4493", multi))).toBe(true);
    expect(isReviewFixPromptText(`  \n${autoFixReviewFindingsPrompt("Review of PR #4493", multi)}`)).toBe(true);
    expect(isReviewFixPromptText(fixReviewFindingsPrompt("Review of PR #4493", single))).toBe(true);
    expect(isReviewFixPromptText(fixReviewFindingsPrompt("Review of PR #4493", multi))).toBe(true);
    expect(isReviewFixPromptText("Auto-fix the lint warnings and run tests")).toBe(false);
    expect(isReviewFixPromptText("Use PwrAgent's `list_reviews` tool to inspect open findings.")).toBe(false);
  });

  it("refuses start_review from review-fix turns and never lets review-card Auto-fix or Fix turns reset the cap", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("review-fix-loop-");
    const stateDb = StateDb.open(dbPath);
    const reviewFixRefusal = "PwrAgent does not schedule another review from a review-fix turn";
    try {
      await withReviewOwner(async (owner) => {
        // Reproduce PR #4493: agent handoff + PR watch wakes interleaved with
        // desktop/federation Review card Auto-fix, Fix, and automatic Auto-fix turns.
        const handoff = await owner.start("automation");
        expect(await owner.ask(handoff, commit(1), "handoff-1")).toBe(true);
        await owner.complete(handoff);
        await owner.complete("review-1");

        const watch1 = await owner.start("automation");
        expect(await owner.ask(watch1, commit(2), "watch-1")).toBe(true);
        await owner.complete(watch1);
        await owner.complete("review-2");

        // Card-clicked Auto-fix from desktop (explicit reviewFix: true):
        // must NOT reset attempts (still 2/3) and must refuse start_review with 0 SQLite writes.
        const cardAutoFix = await owner.registry.startTurn({
          ...thread,
          input: [{ type: "text", text: autoFixReviewFindingsPrompt("Review of PR #4493", [{ title: "Keep search available", priority: 2 }]) }],
          reviewFix: true,
        }, "desktop");
        await owner.emitStarted(cardAutoFix.turnId);
        const refusedCard = await measureSqliteWrites(() => owner.askDetail(cardAutoFix.turnId, commit(3), "card-autofix-review"));
        expect(refusedCard.result.accepted).toBe(false);
        expect(refusedCard.result.text).toContain(reviewFixRefusal);
        expectSqliteWriteBudget({
          scenario: "agent-review-refusal",
          note: "A review refused inside a review-fix turn makes no writes.",
          writes: refusedCard.writes,
        });
        await owner.complete(cardAutoFix.turnId);

        // Card-clicked multi-finding Auto-fix from an older Federation viewer (no reviewFix flag):
        // must ALSO refuse start_review and must NOT reset attempts (still 2/3).
        const legacyFedAutoFix = await owner.registry.startTurn({
          ...thread,
          input: [{
            type: "text",
            text: autoFixReviewFindingsPrompt("Review of PR #4493", [
              { title: "Keep search available", priority: 2 },
              { title: "Avoid duplicate writes", priority: 3 },
            ]),
          }],
        }, "federation");
        await owner.emitStarted(legacyFedAutoFix.turnId);
        const refusedLegacyAutoFix = await owner.askDetail(legacyFedAutoFix.turnId, commit(3), "legacy-fed-autofix-review");
        expect(refusedLegacyAutoFix.accepted).toBe(false);
        expect(refusedLegacyAutoFix.text).toContain(reviewFixRefusal);
        await owner.complete(legacyFedAutoFix.turnId);

        // Card-clicked Fix from an older Federation viewer (no reviewFix flag, canonical prompt only):
        // must ALSO refuse start_review and must NOT reset attempts (still 2/3).
        const legacyFedFix = await owner.registry.startTurn({
          ...thread,
          input: [{ type: "text", text: fixReviewFindingsPrompt("Review of PR #4493", [{ title: "Keep search available", priority: 2 }]) }],
        }, "federation");
        await owner.emitStarted(legacyFedFix.turnId);
        const refusedLegacyFix = await owner.askDetail(legacyFedFix.turnId, commit(4), "legacy-fed-fix-review");
        expect(refusedLegacyFix.accepted).toBe(false);
        expect(refusedLegacyFix.text).toContain(reviewFixRefusal);
        await owner.complete(legacyFedFix.turnId);

        // Automatic review Auto-fix (messageOrigin.reviewAutoFix):
        // must refuse start_review and must NOT reset attempts (still 2/3).
        const automaticAutoFix = await owner.registry.startTurn({
          ...thread,
          input: [{ type: "text", text: "Fix review findings" }],
          messageOrigin: { kind: "pwragent", reviewAutoFix: { reviewId: "rev-2", title: "Review of PR #4493", findingCount: 1 } },
        }, "automation");
        await owner.emitStarted(automaticAutoFix.turnId);
        const refusedAutomatic = await owner.askDetail(automaticAutoFix.turnId, commit(5), "auto-autofix-review");
        expect(refusedAutomatic.accepted).toBe(false);
        expect(refusedAutomatic.text).toContain(reviewFixRefusal);
        await owner.complete(automaticAutoFix.turnId);

        // Next PR watch wake is immediately blocked by the durable repair lock
        // without burning the 3rd slot (loop broken right after the repair!).
        const watch2 = await owner.start("automation");
        const refusedAfterRepair = await owner.askDetail(watch2, commit(6), "watch-2");
        expect(refusedAfterRepair.accepted).toBe(false);
        expect(refusedAfterRepair.text).toContain("does not automatically schedule another review after a review-fix");
        await owner.complete(watch2);

        // Another Review card Auto-fix click while already locked still refuses
        // and keeps the lock intact.
        const cardAutoFixWhileLocked = await owner.registry.startTurn({
          ...thread,
          input: [{ type: "text", text: autoFixReviewFindingsPrompt("Review of PR #4493", [{ title: "Still failing", priority: 2 }]) }],
          reviewFix: true,
        }, "desktop");
        await owner.emitStarted(cardAutoFixWhileLocked.turnId);
        const refusedWhileLocked = await owner.askDetail(cardAutoFixWhileLocked.turnId, commit(7), "card-while-locked");
        expect(refusedWhileLocked.accepted).toBe(false);
        expect(refusedWhileLocked.text).toContain(reviewFixRefusal);
        await owner.complete(cardAutoFixWhileLocked.turnId);

        expect(owner.providerStarts()).toBe(2);

        // A genuine typed operator turn rearms the allowance and clears the repair lock.
        const genuineOperator = await owner.start("desktop");
        expect(await owner.ask(genuineOperator, commit(8), "after-genuine-operator")).toBe(true);
        await owner.complete(genuineOperator);
        await owner.complete("review-3");
        expect(owner.providerStarts()).toBe(3);
      }, { overlayStore: new SqliteOverlayStore(stateDb) });
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("rearms on a genuine operator turn even when Date.now ties or steps backwards", async () => {
    const baseTime = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseTime);
    try {
      await withReviewOwner(async (owner) => {
        // Anchor a persisted operator turn at baseTime first so both clock-tie
        // (baseTime === baseTime) and backward-step (baseTime - 50 < baseTime)
        // falsify wall-clock comparisons.
        const seed = await owner.start("automation");
        expect(await owner.ask(seed, commit(1), "seed-1")).toBe(true);
        await owner.complete(seed);
        await owner.complete("review-1");

        const anchorOperator = await owner.start("desktop");
        await owner.complete(anchorOperator);

        for (const value of [1, 2, 3]) {
          const turn = await owner.start("automation");
          expect(await owner.ask(turn, commit(value), `tie-auto-${value}`)).toBe(true);
          await owner.complete(turn);
          await owner.complete(`review-${value + 1}`);
        }

        // Same-millisecond tie: Date.now() is still baseTime.
        const sameMsOperator = await owner.start("desktop");
        expect(await owner.ask(sameMsOperator, commit(1), "rearmed-same-ms")).toBe(true);
        await owner.complete(sameMsOperator);
        await owner.complete("review-5");

        for (const value of [2, 3]) {
          const turn = await owner.start("automation");
          expect(await owner.ask(turn, commit(value), `skew-auto-${value}`)).toBe(true);
          await owner.complete(turn);
          await owner.complete(`review-${value + 4}`);
        }

        // Backward clock step: Date.now() moves earlier than baseTime.
        nowSpy.mockReturnValue(baseTime - 50);
        const backwardOperator = await owner.start("desktop");
        expect(await owner.ask(backwardOperator, commit(1), "rearmed-backward-clock")).toBe(true);
        await owner.complete(backwardOperator);
        await owner.complete("review-8");
        expect(owner.providerStarts()).toBe(8);
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rearms across Codex turns whose turn/start RPC returns a pending placeholder before turn/started", async () => {
    const { dbPath, tempDir } = createTempStateDb("review-pending-codex-turn-");
    const pendingTurnId = buildPendingTurnId(thread.threadId);
    const stateDb = StateDb.open(dbPath);
    try {
      await withReviewOwner(async (owner) => {
        // First automated review, followed by a genuine operator turn whose
        // turn/start RPC omits the turn ID and falls back to pending:<threadId>.
        const seed = await owner.start("automation");
        expect(await owner.ask(seed, commit(1), "seed-review")).toBe(true);
        await owner.complete(seed);
        await owner.complete("review-1");

        const firstOpStart = await owner.registry.startTurn({
          ...thread,
          input: [{ type: "text", text: "Try again" }],
        }, "desktop");
        expect(firstOpStart.turnId).toBe(pendingTurnId);
        await owner.emitStarted("real-op-1");
        await owner.complete("real-op-1");

        // Exhaust the 3-review cap after the first pending-RPC operator turn.
        for (const value of [1, 2, 3]) {
          const turn = await owner.start("automation");
          expect(await owner.ask(turn, commit(value), `post-op1-${value}`)).toBe(true);
          await owner.complete(turn);
          await owner.complete(`review-${value + 1}`);
        }

        // Second genuine operator turn whose turn/start RPC also returns pending:<threadId>.
        // Because the placeholder was never persisted as operatorTurnId, real-op-2 rearms the budget.
        const secondOpStart = await owner.registry.startTurn({
          ...thread,
          input: [{ type: "text", text: "One more review pass" }],
        }, "desktop");
        expect(secondOpStart.turnId).toBe(pendingTurnId);
        await owner.emitStarted("real-op-2");
        await owner.complete("real-op-2");

        const next = await owner.start("automation");
        expect(await owner.ask(next, commit(1), "after-op2")).toBe(true);
        await owner.complete(next);
        await owner.complete("review-5");
        expect(owner.providerStarts()).toBe(5);
      }, {
        overlayStore: new SqliteOverlayStore(stateDb),
        startTurnResults: [
          { threadId: thread.threadId, turnId: "auto-0" },
          { threadId: thread.threadId, turnId: pendingTurnId },
          { threadId: thread.threadId, turnId: "auto-1" },
          { threadId: thread.threadId, turnId: "auto-2" },
          { threadId: thread.threadId, turnId: "auto-3" },
          { threadId: thread.threadId, turnId: pendingTurnId },
          { threadId: thread.threadId, turnId: "auto-4" },
        ],
      });
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("preserves reviewFix across queued turns so a queued review-card Auto-fix still refuses start_review and keeps the cap", async () => {
    await withReviewOwner(async (owner) => {
      for (const value of [1, 2, 3]) {
        const turn = await owner.start("automation");
        expect(await owner.ask(turn, commit(value), `auto-${value}`)).toBe(true);
        await owner.complete(turn);
        await owner.complete(`review-${value}`);
      }
      // Start an active turn so the reviewFix submission queues behind it.
      const active = await owner.start("automation");
      const queuedStarted = createDeferred<string>();
      owner.registry.onEvent(({ notification }) => {
        if (notification.method === "thread/turnQueue/updated" && notification.params.status === "started"
          && typeof notification.params.turnId === "string") {
          queuedStarted.resolve(notification.params.turnId);
        }
      });
      // Use non-matching text so this test falsifies queue reviewFix propagation
      // directly instead of relying on the prompt-text fallback.
      const queued = await owner.registry.submitTurn({
        ...thread,
        input: [{ type: "text", text: "Fix the findings" }],
        origin: "manual",
        reviewFix: true,
      }, "desktop");
      expect(queued.status).toBe("queued");

      await owner.complete(active);
      const queuedTurnId = await queuedStarted.promise;
      await owner.emitStarted(queuedTurnId);
      const refusedQueued = await owner.askDetail(queuedTurnId, commit(4), "queued-review-fix");
      expect(refusedQueued.accepted).toBe(false);
      expect(refusedQueued.text).toContain("PwrAgent does not schedule another review from a review-fix turn");
      await owner.complete(queuedTurnId);

      // Next automated wake is still refused at 3/3.
      const watch = await owner.start("automation");
      const refusedWatch = await owner.askDetail(watch, commit(5), "watch-after-queued-fix");
      expect(refusedWatch.accepted).toBe(false);
      expect(refusedWatch.text).toContain("stopped after 3 agent-requested reviews");
      await owner.complete(watch);
      expect(owner.providerStarts()).toBe(3);
    });
  });

  function setupPullRequestReview() {
    const db = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(db);
    let now = 0;
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db), undefined, () => ++now);
    const repaired = {
      ...pullRequest, number: 160, url: "https://github.com/example/project/pull/160",
      prKey: "github.com/example/project#160", state: "passing" as const, lifecycleState: "merged" as const, mergedAt: 1000,
    };
    const fresh = {
      ...pullRequest, number: 161, url: "https://github.com/example/project/pull/161",
      prKey: "github.com/example/project#161", state: "pending" as const, lifecycleState: "open" as const, createdAt: 2000,
      baseRefName: "main", headRefName: "next", baseSha: commit(3).sha, headSha: commit(4).sha,
    };
    const fetch = vi.fn<ReviewPullRequestLookup["fetch"]>().mockResolvedValue([repaired, fresh]);
    const aliases = new PullRequestRepositoryAliases();
    const git = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (_cwd, args) => {
      const stdout = args[0] === "remote" ? (args.length === 1 ? "origin" : "https://github.com/example/project.git")
        : args[0] === "rev-parse" ? args[2]!.split("^")[0]!
        : args[0] === "merge-base" ? fresh.baseSha : "";
      return { stdout, stderr: "" };
    });
    return {
      overlayStore, reviews, repaired, fresh, fetch, git, aliases, lookup: { fetch, aliases },
      dispose: () => {
        git.mockRestore();
        db.close();
      },
    };
  }

  it("requires an unambiguous attachment and matching cached and fresh forge identities", async () => {
    const { repaired, fresh, fetch, lookup, dispose } = setupPullRequestReview();
    try {
      const target = { type: "pullRequest" as const, url: fresh.url + "/" };
      const keys = [repaired.prKey];
      const cache = { [repaired.prKey]: { pr: repaired } };
      const foreign = { ...repaired, url: repaired.url.replace("/example/", "/another/") };
      for (const attachments of [[], [fresh, fresh], [repaired]]) {
        expect(await resolvePostRepairPullRequest(target, attachments, keys, cache, lookup)).toBeUndefined();
      }
      expect(await resolvePostRepairPullRequest(target, [fresh], [], cache, lookup)).toBeUndefined();
      const unsupported = { ...fresh, url: fresh.url.replace("github.com", "forge.example") };
      expect(await resolvePostRepairPullRequest({ ...target, url: unsupported.url }, [unsupported], keys, cache, lookup))
        .toBeUndefined();
      expect(await resolvePostRepairPullRequest(target, [fresh], keys, { [repaired.prKey]: { pr: foreign } }, lookup))
        .toBeUndefined();
      const otherKey = "forge.example/example/project#160";
      const otherHost = { ...repaired, url: repaired.url.replace("github.com", "forge.example") };
      expect(await resolvePostRepairPullRequest(target, [fresh], [otherKey], { [otherKey]: { pr: otherHost } }, lookup))
        .toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
      for (const result of [
        [repaired], [foreign, fresh], [repaired, { ...fresh, url: fresh.url + "/files" }],
        [{ ...repaired, mergedAt: -1 }, fresh], [{ ...repaired, mergedAt: 0 }, fresh],
        [{ ...repaired, mergedAt: 0.5 }, fresh], [repaired, { ...fresh, headSha: undefined }],
        [repaired, { ...fresh, headSha: "abcdef0" }],
      ]) {
        fetch.mockResolvedValueOnce(result);
        expect(await resolvePostRepairPullRequest(target, [fresh], keys, cache, lookup)).toBeUndefined();
      }
      expect(await resolvePostRepairPullRequest(target, [{ ...fresh, url: target.url }], keys, cache, lookup)).toEqual(fresh);
    } finally {
      dispose();
    }
  });

  it("fails closed when the owner refuses a verification batch", async () => {
    const { repaired, fresh, aliases, dispose } = setupPullRequestReview();
    try {
      const fetch = vi.fn(async () => []);
      const result = await resolvePostRepairPullRequest(
        { type: "pullRequest", url: fresh.url }, [fresh], [repaired.prKey],
        { [repaired.prKey]: { pr: repaired } }, { aliases, fetch },
      );
      expect(result).toBeUndefined();
      expect(fetch).toHaveBeenCalledWith([fresh.url, repaired.url]);
    } finally {
      dispose();
    }
  });

  it("persists the scoped repair when turn/started precedes a lost turn/start reply", async () => {
    const { overlayStore, reviews, repaired, dispose } = setupPullRequestReview();
    try {
      await withReviewOwner(async (owner) => {
        const review = installReviewFinding(owner.registry, reviews, repaired);
        const start = vi.spyOn(owner.codexClient, "startTurn").mockImplementation(async () => {
          await owner.emitStarted("early-fix");
          throw new Error("lost turn/start reply");
        });
        await expect(owner.registry.startTurn({
          ...thread, input: [{ type: "text", text: "Fix the findings" }],
          messageOrigin: { kind: "pwragent", reviewAutoFix: { reviewId: review.id, findingCount: 1 } },
        }, "automation")).rejects.toThrow("lost turn/start reply");
        start.mockRestore();
        expect(overlayStore.readAgentReviewBudget(thread)?.repairedPullRequestKeys).toEqual([repaired.prKey]);
      }, { overlayStore });
      await withReviewOwner(async (owner) => {
        const wake = await owner.start("automation");
        expect(await owner.ask(wake, commit(5), "after-lost-reply")).toBe(false);
        expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toEqual([]);
      }, { overlayStore });
    } finally {
      dispose();
    }
  });

  it("does not reclassify an early repair when the reply arrives after the PR merged", async () => {
    const { overlayStore, reviews, repaired, dispose } = setupPullRequestReview();
    try {
      await withReviewOwner(async (owner) => {
        const review = installReviewFinding(owner.registry, reviews, repaired);
        const record = vi.spyOn(overlayStore, "recordAgentReviewRepair");
        vi.spyOn(owner.codexClient, "startTurn").mockImplementationOnce(async () => {
          await owner.emitStarted("early-fix");
          expect(overlayStore.readAgentReviewBudget(thread)?.repairedPullRequestKeys).toEqual([repaired.prKey]);
          await overlayStore.writePrStatusCacheEntries([{
            provider: repaired.provider, prKey: repaired.prKey, pr: repaired, fetchedAt: 1500,
          }]);
          await owner.emitStarted("early-fix");
          return { threadId: thread.threadId, turnId: "early-fix" };
        });
        await owner.registry.startTurn({
          ...thread, input: [{ type: "text", text: "Fix the findings" }],
          messageOrigin: { kind: "pwragent", reviewAutoFix: { reviewId: review.id, findingCount: 1 } },
        }, "automation");
        expect(record).toHaveBeenCalledOnce();
        expect(overlayStore.readAgentReviewBudget(thread)?.repairedPullRequestKeys).toEqual([repaired.prKey]);
      }, { overlayStore });
    } finally {
      dispose();
    }
  });

  it("a merge watch can request the first auto-fix review of a newly opened PR after repairing #160", async () => {
    const { overlayStore, reviews, repaired, fresh, fetch, lookup, dispose } = setupPullRequestReview();
    try {
      await withReviewOwner(async (owner) => {
        const review = installReviewFinding(owner.registry, reviews, repaired);
        expect(overlayStore.claimAgentReview({
          ...thread, turnId: "first", diff: "original", pullRequestKeys: [repaired.prKey],
        })).toBeUndefined();
        const fix = await owner.registry.submitTurnIfIdle({
          ...thread, origin: "automation", input: [{ type: "text", text: "Fix the findings" }],
          messageOrigin: { kind: "pwragent", reviewAutoFix: { reviewId: review.id, findingCount: 1 } },
        });
        if (!("turnId" in fix)) throw new Error("Expected auto-fix turn");
        expect(fix.turnId).toBe(buildPendingTurnId(thread.threadId));
        await owner.emitStarted("real-fix");
        expect(overlayStore.readAgentReviewBudget(thread)?.repairedPullRequestKeys).toEqual([repaired.prKey]);
        expect(await owner.settleFinding("real-fix", review.id, review.items[0]!.id)).toBe(true);
        await owner.complete("real-fix");
      }, { overlayStore, startTurnResults: [{ threadId: thread.threadId, turnId: buildPendingTurnId(thread.threadId) }] });
      await withReviewOwner(async (owner) => {
        installReviewFinding(owner.registry, reviews, repaired);
        await overlayStore.writePrStatusCacheEntries([{
          // In-app merges can be timestamped by a fast local clock.
          provider: repaired.provider, prKey: repaired.prKey, pr: { ...repaired, mergedAt: 3000 }, fetchedAt: 3100,
        }]);
        const wake = await owner.start("automation", {
          kind: "watch", prKey: repaired.prKey, prNumber: repaired.number, headSha: commit(2).sha, outcome: "merged",
        });
        await overlayStore.addThreadPullRequestReference({
          ...thread, pr: { ...fresh, createdAt: undefined, headSha: undefined },
        });
        const args = {
          target: { type: "pullRequest", url: fresh.url }, afterReview: "auto-fix", continuation: "Continue the migration",
        };
        const request = { registry: owner.registry, ...thread, turnId: wake, tool: "start_review", args };
        const history = vi.spyOn(reviews, "hasMatchingReview");
        const result = await callRegistryMcpTool({ ...request, callId: "first-review" });
        expect(result?.structuredContent, JSON.stringify(result?.content)).toMatchObject({ status: "scheduled" });
        const retry = await callRegistryMcpTool({ ...request, callId: "retry" });
        expect(retry?.structuredContent).toEqual(result?.structuredContent);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledWith([fresh.url, repaired.url]);
        expect(history).toHaveBeenCalledTimes(2); // preflight and final admission, including a matching retry
        const pending = registryModules(owner.registry).turnState.reviewAdmissionsForThread(thread);
        expect(pending).toHaveLength(1);
        expect(pending[0]?.request).toMatchObject({
          ...args, target: { ...args.target, snapshot: { headCommit: fresh.headSha } },
        });
        const budget = overlayStore.readAgentReviewBudget(thread);
        expect(budget?.lockedAfterRepair).toBe(true);
        expect(budget?.attempts.map((attempt) => attempt.pullRequestKeys)).toEqual([[repaired.prKey], [fresh.prKey]]);
      }, { overlayStore, lookup, cwd: "/repo" });
    } finally {
      dispose();
    }
  });

  it("refuses a prior review of the new PR on an older head beyond the review list limit", async () => {
    const { overlayStore, reviews, repaired, fresh, fetch, lookup, dispose } = setupPullRequestReview();
    try {
      await withReviewOwner(async (owner) => {
        installReviewFinding(owner.registry, reviews, repaired);
        overlayStore.recordAgentReviewRepair(thread, "fix", [repaired.prKey]);
        await overlayStore.addThreadPullRequestReference({ ...thread, pr: fresh });
        await overlayStore.writePrStatusCacheEntries([{
          provider: repaired.provider, prKey: repaired.prKey, pr: repaired, fetchedAt: 1500,
        }]);
        const prior = reviews.record(thread, {
          sourceKey: "earlier-head", title: "Earlier head", items: [], clean: true,
          context: { workspacePath: "/repo", pullRequest: fresh, headCommit: commit(5).sha },
        });
        for (let index = 0; index < 500; index++) {
          reviews.record(thread, { sourceKey: `other-${index}`, title: "Other review", items: [], clean: true });
        }
        expect(reviews.list({ ...thread, status: "all" })).not.toContainEqual(prior);
        const wake = await owner.start("automation");
        const result = await owner.askDetail(wake, { type: "pullRequest", url: fresh.url }, "older-head");
        expect(result.accepted).toBe(false);
        expect(result.text).toContain("already covered");
        expect(fetch).not.toHaveBeenCalled();
        expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toEqual([]);
      }, { overlayStore, lookup, cwd: "/repo" });
    } finally {
      dispose();
    }
  });

  it("a different URL, an earlier PR or a stale merge observation cannot override a repair", async () => {
    const { overlayStore, reviews, repaired, fresh, fetch, lookup, git, dispose } = setupPullRequestReview();
    try {
      await withReviewOwner(async (owner) => {
        installReviewFinding(owner.registry, reviews, repaired);
        const repair = await owner.start("automation", {
          kind: "auto-fix", prKey: repaired.prKey, prNumber: repaired.number,
          headSha: commit(2).sha, eventKinds: ["merge-conflict"],
        });
        await owner.complete(repair);
        const wake = await owner.start("automation", {
          kind: "watch", prKey: repaired.prKey, prNumber: repaired.number, headSha: commit(2).sha, outcome: "merged",
        });
        await overlayStore.setThreadPullRequests({ ...thread, prs: [repaired, fresh] });
        const implicit = await owner.askDetail(wake, { type: "baseBranch", branch: "main" }, "implicit");
        expect(implicit.accepted).toBe(false);
        expect(implicit.text).toContain("explicit pullRequest target");
        const ask = async (id: string, url = fresh.url) => {
          const result = await owner.askDetail(wake, { type: "pullRequest", url }, id);
          expect(result.accepted).toBe(false);
          expect(result.text).toContain("does not automatically schedule another review");
        };
        await ask("no-status");
        await overlayStore.writePrStatusCacheEntries([{
          provider: repaired.provider, prKey: repaired.prKey, pr: { ...repaired, lifecycleState: "closed" }, fetchedAt: 1400,
        }]);
        await ask("closed-only");
        await overlayStore.writePrStatusCacheEntries([{
          provider: repaired.provider, prKey: repaired.prKey, pr: repaired, fetchedAt: 1500,
        }]);
        await ask("same-pr-after-push", repaired.url);
        owner.registry.setPwrAgentThreadTodoHandler(undefined);
        await ask("review-history-unavailable");
        installReviewFinding(owner.registry, reviews, repaired);
        expect(fetch).not.toHaveBeenCalled();
        fetch.mockResolvedValueOnce([fresh, { ...repaired, mergedAt: fresh.createdAt + 1 }]);
        await ask("already-open");
        fetch.mockResolvedValueOnce([fresh]);
        await ask("missing-repaired-pr");
        fetch.mockResolvedValueOnce([fresh, { ...repaired, lifecycleState: "closed" }]);
        await ask("stale-merge");
        fetch.mockResolvedValueOnce([{ ...fresh, createdAt: undefined }, repaired]);
        await ask("no-creation-time");
        fetch.mockResolvedValueOnce([{ ...fresh, lifecycleState: "closed" }, repaired]);
        await ask("closed-target");
        expect(git.mock.calls.some(([, args]) => args[0] === "update-ref")).toBe(false);
        // A second owner records another repair while this owner resolves the fresh PR.
        fetch.mockImplementationOnce(async () => {
          overlayStore.recordAgentReviewRepair(thread, "another-turn", ["github.com/example/project#162"]);
          return [repaired, fresh];
        });
        await ask("concurrent-repair");
        expect(fetch).toHaveBeenCalledTimes(6);
        expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toEqual([]);
        expect(registryModules(owner.registry).turnState.reviewAdmissionsForThread(thread)).toHaveLength(0);
      }, { overlayStore, lookup, cwd: "/repo" });
    } finally {
      dispose();
    }
  });

  async function withPostRepairReview(run: (
    owner: ReviewOwner,
    fixture: ReturnType<typeof setupPullRequestReview>,
    add: ReturnType<typeof vi.fn>,
  ) => Promise<void>) {
    const fixture = setupPullRequestReview();
    const { overlayStore, reviews, repaired, fresh, lookup, dispose } = fixture;
    try {
      await withReviewOwner(async (owner) => {
        const add = vi.fn(async () => ({ todo: { id: "manual", title: "Start review" } }));
        installReviewFinding(owner.registry, reviews, repaired, add);
        overlayStore.recordAgentReviewRepair(thread, "fix", [repaired.prKey]);
        await overlayStore.addThreadPullRequestReference({ ...thread, pr: fresh });
        await overlayStore.writePrStatusCacheEntries([{
          provider: repaired.provider, prKey: repaired.prKey, pr: repaired, fetchedAt: 1500,
        }]);
        await run(owner, fixture, add);
      }, { overlayStore, lookup, cwd: "/repo" });
    } finally {
      setProviderAutomationPoliciesResolver(undefined);
      dispose();
    }
  }

  it("a new PR still requires manual dispatch for a restricted reviewer, and an ineligible PR gets no card", async () => {
    await withPostRepairReview(async (owner, { overlayStore, repaired, fresh, fetch }, add) => {
      const turnId = await owner.start("automation");
      setProviderAutomationPoliciesResolver(() => ({ codex: { provider: "codex", mode: "require_human_dispatch" } }));
      const target = { type: "pullRequest" as const, url: fresh.url };
      fetch.mockResolvedValueOnce([repaired, { ...fresh, createdAt: repaired.mergedAt }]);
      expect((await owner.askDetail(turnId, target, "ineligible")).text).toContain("after a review-fix");
      expect(add).not.toHaveBeenCalled();
      expect((await owner.askDetail(turnId, target, "eligible")).text).toContain("direct operator dispatch");
      expect(add).toHaveBeenCalledTimes(1);
      expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toEqual([]);
      expect(owner.providerStarts()).toBe(0);
    });
  });

  it("recognizes an earlier review across a repository transfer and push", async () => {
    await withPostRepairReview(async (owner, { overlayStore, reviews, fresh, fetch, aliases }, add) => {
      const former = {
        ...fresh, org: "former", url: fresh.url.replace("/example/", "/former/"),
        prKey: "github.com/former/project#161", headSha: commit(9).sha,
      };
      reviews.record(thread, {
        sourceKey: "before-transfer", title: "Earlier head", items: [], clean: true,
        context: { workspacePath: "/repo", pullRequest: former, headCommit: former.headSha },
      });
      expect(aliases.learn(former.url, fresh)).toBe(true);
      const turnId = await owner.start("automation");
      const result = await owner.askDetail(turnId, { type: "pullRequest", url: fresh.url }, "renamed");
      expect(result.text).toContain("already covered");
      expect(fetch).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
      expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toEqual([]);
    });
  });

  it("does not use an earlier merge under a renamed repository as evidence for a later repair", async () => {
    await withPostRepairReview(async (owner, { overlayStore, repaired, aliases }) => {
      expect(aliases.learn(repaired.url.replace("/example/", "/former/"), repaired)).toBe(true);
      await owner.start("automation", {
        kind: "auto-fix", prKey: "github.com/former/project#160", prNumber: 160,
        headSha: commit(2).sha, eventKinds: ["merge-conflict"],
      });
      expect(overlayStore.readAgentReviewBudget(thread)).toEqual({ attempts: [], lockedAfterRepair: true });
    });
  });

  it("rechecks previous attempts with a repository rename learned during Git resolution", async () => {
    await withPostRepairReview(async (owner, { overlayStore, repaired, fresh, aliases, git }) => {
      const former = "github.com/former/project#161";
      expect(overlayStore.claimAgentReview({
        ...thread, turnId: "prior", pullRequestKeys: [former], mergedRepairKeys: [repaired.prKey],
      })).toBeUndefined();
      const run = git.getMockImplementation()!;
      git.mockImplementation(async (cwd, args, ...rest) => {
        if (args[0] === "merge-base") aliases.learn(fresh.url.replace("/example/", "/former/"), fresh);
        return run(cwd, args, ...rest);
      });
      const turnId = await owner.start("automation");
      const result = await owner.askDetail(turnId, { type: "pullRequest", url: fresh.url }, "learned");
      expect(result.text).toContain("after a review-fix");
      expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toEqual([{ turnId: "prior", pullRequestKeys: [former] }]);
      expect(registryModules(owner.registry).turnState.reviewAdmissionsForThread(thread)).toHaveLength(0);
    });
  });

  it.each(["former", "current"])("can verify a renamed repair with its %s status cache key", async (cache) => {
    await withPostRepairReview(async (owner, { overlayStore, repaired, fresh, aliases, fetch }) => {
      const before = {
        ...repaired, org: "former", number: 4, prKey: "github.com/former/project#4",
        url: "https://github.com/former/project/pull/4",
      };
      const after = {
        ...before, org: "current", prKey: "github.com/current/project#4",
        url: "https://github.com/current/project/pull/4",
      };
      overlayStore.recordAgentReviewRepair(thread, "another", [before.prKey]);
      expect(aliases.learn(before.url, after)).toBe(true);
      const pr = cache === "current" ? after : before;
      await overlayStore.writePrStatusCacheEntries([{ provider: pr.provider, prKey: pr.prKey, pr, fetchedAt: 1500 }]);
      fetch.mockResolvedValueOnce([after, fresh, repaired]);
      const turnId = await owner.start("automation");
      expect(await owner.ask(turnId, { type: "pullRequest", url: fresh.url }, "first")).toBe(true);
      expect(fetch).toHaveBeenCalledWith([fresh.url, repaired.url, after.url]);
    });
  });

  it.each(["headCommit", "fixedThroughCommit"])("checks the verified head against %s before manual dispatch", async (field) => {
    await withPostRepairReview(async (owner, { overlayStore, reviews, fresh, fetch }, add) => {
      // An attachment is a hint. Only the forge supplies the head used for coverage.
      await overlayStore.addThreadPullRequestReference({ ...thread, pr: { ...fresh, headSha: commit(9).sha } });
      const prior = reviews.record(thread, {
        sourceKey: "branch", title: "Branch review", items: [{ title: "Earlier finding" }],
        context: { workspacePath: "/repo", headCommit: field === "headCommit" ? fresh.headSha : commit(1).sha },
      });
      if (field === "fixedThroughCommit") {
        const settled = reviews.update({
          id: prior.id, itemId: prior.items[0]!.id, status: "addressed", note: "Fixed.",
        }, "user", thread);
        reviews.recordFixedThrough(prior.id, fresh.headSha, settled.resolution!.at);
      }
      const turnId = await owner.start("automation");
      setProviderAutomationPoliciesResolver(() => ({ codex: { provider: "codex", mode: "require_human_dispatch" } }));
      const result = await owner.askDetail(turnId, { type: "pullRequest", url: fresh.url }, field);
      expect(fetch).toHaveBeenCalledOnce();
      expect(add).not.toHaveBeenCalled();
      expect(result.text).toContain("already covered");
      expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toEqual([]);
    });
  });

  it.each(["forge lookup", "merge-base"])("rejects a PR detached during %s without consuming its first attempt", async (step) => {
    await withPostRepairReview(async (owner, { overlayStore, repaired, fresh, fetch, git }, add) => {
      const turnId = await owner.start("automation");
      const detach = () => overlayStore.detachThreadPullRequest({ ...thread, pr: fresh });
      if (step === "forge lookup") {
        setProviderAutomationPoliciesResolver(() => ({ codex: { provider: "codex", mode: "require_human_dispatch" } }));
        fetch.mockImplementationOnce(async () => {
          await detach();
          return [repaired, fresh];
        });
      } else {
        const run = git.getMockImplementation()!;
        git.mockImplementation(async (cwd, args, ...rest) => {
          if (args[0] === "merge-base") await detach();
          return run(cwd, args, ...rest);
        });
      }
      const target = { type: "pullRequest" as const, url: fresh.url };
      const result = await owner.askDetail(turnId, target, "detached");
      expect(fetch).toHaveBeenCalledOnce();
      expect(add).not.toHaveBeenCalled();
      expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toEqual([]);
      expect(registryModules(owner.registry).turnState.reviewAdmissionsForThread(thread)).toHaveLength(0);
      expect(result.text).toContain("after a review-fix");
    });
  });

  it("blocks automated follow-up, dependency-notice, and CI wakes from starting another review after a review-fix turn across restarts", async () => {
    const { dbPath, tempDir } = createTempStateDb("review-loop-after-fix-");
    const stateDb = StateDb.open(dbPath);
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(stateDb));
    try {
      await withReviewOwner(async (owner) => {
        const initial = await owner.start("automation");
        expect(await owner.ask(initial, commit(1), "initial-review")).toBe(true);
        await owner.complete(initial);
        await owner.complete("review-1");

        const review = installReviewFinding(owner.registry, reviews);
        const fix = commit(2);
        // Turn 2: automated follow-up fixes the finding and marks it addressed.
        const fixTurn = await owner.start("automation");
        expect(await owner.settleFinding(fixTurn, review.id, review.items[0]!.id)).toBe(true);
        const settled = reviews.list({ ...thread, status: "handled" })[0]!;
        reviews.recordFixedThrough(review.id, fix.sha, settled.resolution!.at);
        await owner.complete(fixTurn);

        // Turn 3: dependency-notice wake tries to start a second review on the fix commit.
        const depNotice = await owner.registry.submitTurnIfIdle({
          ...thread,
          input: [{ type: "text", text: "Parent thread waits for this thread to be marked done." }],
          origin: "automation",
          messageOrigin: { kind: "pwragent", systemReason: "dependency-notice" },
        });
        if (!("turnId" in depNotice)) throw new Error("Expected dependency-notice turn");
        await owner.emitStarted(depNotice.turnId);
        const depRefused = await owner.askDetail(depNotice.turnId, fix, "dep-notice-review");
        await owner.complete(depNotice.turnId);
        expect(depRefused.accepted).toBe(false);

        // Turn 4: CI success watch wake tries to start a review even on a different target (baseBranch).
        const ciWatch = await owner.start("automation", {
          kind: "watch", prKey: pullRequest.prKey, prNumber: pullRequest.number, headSha: fix.sha, outcome: "success",
        });
        const ciRefused = await owner.askDetail(ciWatch, { type: "baseBranch", branch: "main" }, "ci-watch-base-branch");
        await owner.complete(ciWatch);
        expect(ciRefused.accepted).toBe(false);
        expect(owner.providerStarts()).toBe(1);
      }, { overlayStore: new SqliteOverlayStore(stateDb), turnPrefix: "before-restart" });

      // After an owner restart, another automated wake (e.g. a scheduled follow-up) is still refused.
      const reopened = StateDb.open(dbPath);
      try {
        await withReviewOwner(async (owner) => {
          const followUp = await owner.start("automation");
          const followUpRefused = await owner.askDetail(followUp, commit(3), "scheduled-follow-up-review");
          await owner.complete(followUp);
          expect(followUpRefused.accepted).toBe(false);
          expect(owner.providerStarts()).toBe(0);

          // A genuine non-review-fix operator turn rearms the budget.
          const operator = await owner.start("desktop");
          expect(await owner.ask(operator, commit(3), "operator-rearmed")).toBe(true);
          await owner.complete(operator);
          await owner.complete("review-1");
          expect(owner.providerStarts()).toBe(1);
        }, { overlayStore: new SqliteOverlayStore(reopened), turnPrefix: "after-restart" });
      } finally {
        reopened.close();
      }
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("refuses a non-operator review of a commit already covered by a handled review's fixedThroughCommit", async () => {
    const stateDb = openInMemoryStateDb();
    try {
      const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(stateDb));
      await withReviewOwner(async (owner) => {
        const review = installReviewFinding(owner.registry, reviews);
        // Settled externally (e.g. operator resolved the card in the UI) with no repair turn on this thread.
        const settled = reviews.update(
          { id: review.id, itemId: review.items[0]!.id, status: "addressed", note: "Fixed manually." },
          "user",
          thread,
        );
        const fix = commit(2);
        reviews.recordFixedThrough(review.id, fix.sha, settled.resolution!.at);

        const ciWatch = await owner.start("automation", {
          kind: "watch", prKey: pullRequest.prKey, prNumber: pullRequest.number, headSha: fix.sha, outcome: "success",
        });
        const refusedFix = await owner.askDetail(ciWatch, fix, "ci-review-of-fixed-through");
        const refusedOriginal = await owner.askDetail(ciWatch, commit(1), "ci-review-of-reviewed-head");
        await owner.complete(ciWatch);
        expect({ refusedFix: refusedFix.accepted, refusedOriginal: refusedOriginal.accepted, starts: owner.providerStarts() })
          .toEqual({ refusedFix: false, refusedOriginal: false, starts: 0 });

        // An explicit non-review-fix operator turn can still review the fix commit.
        const operator = await owner.start("desktop");
        expect(await owner.ask(operator, fix, "operator-review-of-fixed-through")).toBe(true);
        await owner.complete(operator);
        await owner.complete("review-1");
        expect(owner.providerStarts()).toBe(1);
      });
    } finally {
      stateDb.close();
    }
  });

  it("propagates reviewFix through schedule_follow_up so a follow-up from a repair turn cannot start another review", async () => {
    const { dbPath, tempDir } = createTempStateDb("review-follow-up-taint-");
    const stateDb = StateDb.open(dbPath);
    let now = 1_797_173_000_000;
    try {
      await withReviewOwner(async (owner) => {
        const actionStore = new ScheduledThreadActionStore(stateDb);
        const actionService = new ScheduledThreadActionService({
          registry: owner.registry,
          store: actionStore,
          now: () => now,
          setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
          clearTimer: () => undefined,
          setLeaseTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setInterval>,
          clearLeaseTimer: () => undefined,
        });
        owner.registry.setAgentFollowUpToolHandler(buildAgentFollowUpToolHandler(actionService, () => now));
        actionService.start();
        try {
          const fixTurn = await owner.registry.startTurn({
            ...thread,
            input: [{ type: "text", text: "Fix review findings" }],
            reviewFix: true,
          }, "desktop");
          await owner.emitStarted(fixTurn.turnId);

          const server = owner.registry as unknown as {
            handleServerRequest(
              backend: "codex",
              request: AppServerPendingRequestNotification,
            ): Promise<{ success: boolean; contentItems: Array<{ text?: string }> }>;
          };
          const scheduled = await server.handleServerRequest(thread.backend, {
            method: "item/tool/call",
            params: {
              threadId: thread.threadId,
              turnId: fixTurn.turnId,
              requestId: "schedule-evasion",
              callId: "schedule-evasion",
              namespace: "pwragent",
              tool: "schedule_follow_up",
              arguments: { action: "create", delayMinutes: 1, prompt: "On this fresh turn, start independent review." },
            },
          });
          expect(scheduled.success).toBe(true);
          const stored = actionStore.list({ ...thread })[0];
          expect(stored?.turn?.reviewFix).toBe(true);

          await owner.complete(fixTurn.turnId);
          // Even if an operator turn were somehow absent or another process
          // cleared the budget, the scheduled follow-up itself still starts
          // tainted as reviewFix: true.
          now += 65_000;
          await actionService.evaluateDueActions();
          const fired = actionStore.get(stored!.id);
          expect(fired?.status).toBe("started");
          expect(fired?.turnId).toBeDefined();
          await owner.emitStarted(fired!.turnId!);

          const refused = await owner.askDetail(fired!.turnId!, commit(2), "follow-up-review");
          expect(refused.accepted).toBe(false);
          expect(refused.text).toContain("does not schedule another review from a review-fix turn");
          await owner.complete(fired!.turnId!);
          expect(owner.providerStarts()).toBe(0);
        } finally {
          actionService.dispose();
        }
      }, { overlayStore: new SqliteOverlayStore(stateDb) });
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("matches reviewed headCommit and handled fixedThroughCommit without false positives on dismissed or failed reviews", () => {
    const head = commit(10).sha;
    const fix = commit(11).sha;
    const other = commit(12).sha;
    const prSnapshot = (sha: string, number = 1): AppServerReviewPullRequestSnapshot => ({
      pullRequest: {
        provider: "github.com", org: "example", repo: "project", number,
        url: `https://github.com/example/project/pull/${number}`, baseRefName: "main", headRefName: "fix",
      },
      capturedAt: 1, baseCommit: commit(1).sha, mergeBaseCommit: commit(1).sha, headCommit: sha,
    });
    const handled = {
      status: "handled" as const,
      context: { workspacePath: "/repo", headCommit: head, pullRequest },
      fixedThroughCommit: fix,
    };
    const dismissed = {
      status: "dismissed" as const,
      context: { workspacePath: "/repo", headCommit: head, pullRequest },
      fixedThroughCommit: fix,
    };
    const failed = {
      status: "open" as const,
      couldNotRun: { reason: "no_verdict" as const, explanation: "timed out" },
      context: { workspacePath: "/repo", headCommit: head, pullRequest },
    };

    expect(isTargetCoveredByRecordedReviews({ target: { type: "commit", sha: fix, title: null } }, [handled])).toBe(true);
    expect(isTargetCoveredByRecordedReviews({ target: { type: "commit", sha: fix.slice(0, 7), title: null } }, [handled])).toBe(true);
    expect(isTargetCoveredByRecordedReviews({ target: { type: "pullRequest", url: pullRequest.url, snapshot: prSnapshot(fix, 1) } }, [handled])).toBe(true);
    expect(isTargetCoveredByRecordedReviews({ target: { type: "pullRequest", url: pullRequest.url, snapshot: prSnapshot(fix, 2) } }, [handled])).toBe(false);
    expect(isTargetCoveredByRecordedReviews({ target: { type: "commit", sha: other, title: null } }, [handled])).toBe(false);
    expect(isTargetCoveredByRecordedReviews({ target: { type: "commit", sha: fix, title: null } }, [dismissed, failed])).toBe(false);
  });

  it("writes once when another PR joins a repair lock and nothing on replay or a stale claim", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("review-repair-scope-");
    const db = StateDb.open(dbPath);
    try {
      const store = new SqliteOverlayStore(db);
      const first = "github.com/example/project#160";
      const second = "github.com/example/project#161";
      store.recordAgentReviewRepair(thread, "repair-1", [first]);
      const { writes } = await measureSqliteWrites(() => store.recordAgentReviewRepair(thread, "repair-2", [second]));
      expectSqliteWriteBudget({
        scenario: "agent-review-repair-scope",
        note: "One additional repaired PR in a locked window. At 100 scope changes/day, about 0.82 MB/day.",
        writes,
      });
      const repeat = await measureSqliteWrites(() => {
        store.recordAgentReviewRepair(thread, "repeat", [second, first]);
        return store.claimAgentReview({
          ...thread, turnId: "wake", pullRequestKeys: ["github.com/example/project#162"], mergedRepairKeys: [first],
        });
      });
      expect(repeat.result).toBe("after_repair");
      expect(repeat.writes.commits).toBe(0);
      expect(store.readAgentReviewBudget(thread)?.repairedPullRequestKeys).toEqual([first, second]);
    } finally {
      db.close();
      removeTempStateDbDir(tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("does not attribute a late fix on a reused branch to the PR that already merged", async () => {
    const db = openInMemoryStateDb();
    try {
      const store = new SqliteOverlayStore(db);
      const key = pullRequest.prKey;
      store.recordAgentReviewRepair(thread, "before-merge", [key]);
      await store.writePrStatusCacheEntries([{
        provider: pullRequest.provider, prKey: key, fetchedAt: 1000,
        pr: { ...pullRequest, state: "passing", lifecycleState: "merged", mergedAt: 900 },
      }]);
      store.recordAgentReviewRepair(thread, "late-fix", [key]);
      expect(store.readAgentReviewBudget(thread)).toEqual({ attempts: [], lockedAfterRepair: true });
    } finally {
      db.close();
    }
  });

  it("holds the durable repair lock write cost to one commit on transition and zero on repeats", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("review-repair-lock-");
    const stateDb = StateDb.open(dbPath);
    try {
      await withReviewOwner(async (owner) => {
        // Warm up the thread record outside the measured repair transition.
        const setupTurn = await owner.start("desktop");
        await owner.complete(setupTurn);

        const firstLock = await measureSqliteWrites(async () => {
          const repair = await owner.registry.startTurn({
            ...thread,
            input: [{ type: "text", text: "Fix review findings" }],
            reviewFix: true,
          }, "desktop");
          await owner.emitStarted(repair.turnId);
          return repair.turnId;
        });
        await owner.complete(firstLock.result);

        const repeatLock = await measureSqliteWrites(async () => {
          const repair = await owner.registry.startTurn({
            ...thread,
            input: [{ type: "text", text: "Fix remaining findings" }],
            reviewFix: true,
          }, "desktop");
          await owner.emitStarted(repair.turnId);
          return repair.turnId;
        });
        await owner.complete(repeatLock.result);

        expectSqliteWriteBudget({
          scenario: "agent-review-repair-lock",
          note: "First repair turn locks further non-operator agent reviews in one commit. At 100 repairs/day and 8,240 WAL bytes per commit, about 0.82 MB/day.",
          writes: firstLock.writes,
        });
        expectSqliteWriteBudget({
          scenario: "agent-review-repair-lock-repeat",
          note: "Subsequent repair turns while already locked make no review admission writes.",
          writes: repeatLock.writes,
        });
      }, { overlayStore: new SqliteOverlayStore(stateDb) });
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("retroactively taints a follow-up scheduled earlier in a turn that later addresses a finding", async () => {
    const { dbPath, tempDir } = createTempStateDb("review-follow-up-before-address-");
    const stateDb = StateDb.open(dbPath);
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(stateDb));
    let now = 1_797_174_000_000;
    try {
      await withReviewOwner(async (owner) => {
        const review = installReviewFinding(owner.registry, reviews);
        const actionStore = new ScheduledThreadActionStore(stateDb);
        const actionService = new ScheduledThreadActionService({
          registry: owner.registry,
          store: actionStore,
          now: () => now,
          setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
          clearTimer: () => undefined,
          setLeaseTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setInterval>,
          clearLeaseTimer: () => undefined,
        });
        owner.registry.setAgentFollowUpToolHandler(buildAgentFollowUpToolHandler(actionService, () => now));
        owner.registry.setMarkTurnFollowUpsReviewFixHandler((turn) => actionService.markTurnFollowUpsReviewFix(turn));
        actionService.start();
        try {
          const watchTurn = await owner.start("automation");
          const server = owner.registry as unknown as {
            handleServerRequest(
              backend: "codex",
              request: AppServerPendingRequestNotification,
            ): Promise<{ success: boolean; contentItems: Array<{ text?: string }> }>;
          };
          // Schedule follow-up BEFORE calling update_review_item in the same turn.
          const scheduled = await server.handleServerRequest(thread.backend, {
            method: "item/tool/call",
            params: {
              threadId: thread.threadId,
              turnId: watchTurn,
              requestId: "schedule-before-address",
              callId: "schedule-before-address",
              namespace: "pwragent",
              tool: "schedule_follow_up",
              arguments: { action: "create", delayMinutes: 1, prompt: "Start another review on this fresh turn." },
            },
          });
          expect(scheduled.success).toBe(true);
          const actionId = actionStore.list({ ...thread })[0]!.id;
          expect(actionStore.get(actionId)?.turn?.reviewFix).toBeUndefined();

          // Addressing the finding in the same turn retroactively taints the follow-up.
          expect(await owner.settleFinding(watchTurn, review.id, review.items[0]!.id)).toBe(true);
          expect(actionStore.get(actionId)?.turn?.reviewFix).toBe(true);
          await owner.complete(watchTurn);

          // Even after an unrelated operator turn clears lockedAfterRepair, the
          // follow-up scheduled by the repair turn still cannot start a review.
          const operatorAck = await owner.start("desktop");
          await owner.complete(operatorAck);

          now += 65_000;
          await actionService.evaluateDueActions();
          const fired = actionStore.get(actionId);
          expect(fired?.status).toBe("started");
          await owner.emitStarted(fired!.turnId!);

          const refused = await owner.askDetail(fired!.turnId!, commit(4), "retroactively-tainted-review");
          expect(refused.accepted).toBe(false);
          expect(refused.text).toContain("does not schedule another review from a review-fix turn");
          await owner.complete(fired!.turnId!);
          expect(owner.providerStarts()).toBe(0);
        } finally {
          actionService.dispose();
        }
      }, { overlayStore: new SqliteOverlayStore(stateDb) });
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("covers combined multi-PR reviews via context.pullRequestSnapshots and never refuses snapshot-less PR targets on stale cache", () => {
    const head1 = commit(20).sha;
    const head2 = commit(21).sha;
    const fresh = commit(22).sha;
    const pr1 = {
      provider: "github.com", org: "example", repo: "project", number: 1,
      url: "https://github.com/example/project/pull/1", baseRefName: "main", headRefName: "pr-1",
    };
    const pr2 = {
      provider: "github.com", org: "example", repo: "project", number: 2,
      url: "https://github.com/example/project/pull/2", baseRefName: "main", headRefName: "pr-2",
    };
    const snap1: AppServerReviewPullRequestSnapshot = {
      pullRequest: pr1, capturedAt: 1, baseCommit: commit(1).sha, mergeBaseCommit: commit(1).sha, headCommit: head1,
    };
    const snap2: AppServerReviewPullRequestSnapshot = {
      pullRequest: pr2, capturedAt: 1, baseCommit: commit(1).sha, mergeBaseCommit: commit(1).sha, headCommit: head2,
    };
    // Combined pullRequests reviews intentionally omit context.headCommit and store snapshots in context.pullRequestSnapshots.
    const multiPrReview = {
      status: "handled" as const,
      context: {
        workspacePath: "/repo",
        pullRequest: pr1,
        pullRequests: [pr1, pr2],
        pullRequestSnapshots: [snap1, snap2],
      },
    };
    expect(isTargetCoveredByRecordedReviews({
      target: { type: "pullRequests", pullRequests: [{ url: pr1.url, snapshot: snap1 }, { url: pr2.url, snapshot: snap2 }] },
    }, [multiPrReview])).toBe(true);
    expect(isTargetCoveredByRecordedReviews({
      target: { type: "pullRequest", url: pr2.url, snapshot: snap2 },
    }, [multiPrReview])).toBe(true);
    expect(isTargetCoveredByRecordedReviews({
      target: { type: "commit", sha: head2.slice(0, 7), title: null },
    }, [multiPrReview])).toBe(true);
    expect(isTargetCoveredByRecordedReviews({
      target: { type: "pullRequest", url: pr2.url, snapshot: { ...snap2, headCommit: fresh } },
    }, [multiPrReview])).toBe(false);
    // Snapshot-less PR target is never refused pre-preparation (prevents stale overlay headSha false refusals).
    expect(isTargetCoveredByRecordedReviews({
      target: { type: "pullRequest", url: pr1.url },
    }, [multiPrReview])).toBe(false);
  });

  it("isolates reviewFix follow-ups from steering into an active operator turn or batching behind untainted steerable entries", async () => {
    const untaintedWake: ThreadTurnQueueEntry = {
      id: "wake-1",
      backend: "codex",
      threadId: thread.threadId,
      input: [{ type: "text", text: "CI passed" }],
      origin: "automation",
      delivery: "queued-steer",
      messageOrigin: { kind: "pwragent" },
      createdAt: 1,
    };
    const taintedFollowUp: ThreadTurnQueueEntry = {
      id: "fu-1",
      backend: "codex",
      threadId: thread.threadId,
      input: [{ type: "text", text: "Start review on fresh turn" }],
      origin: "scheduled",
      delivery: "queued-steer",
      messageOrigin: { kind: "pwragent" },
      reviewFix: true,
      createdAt: 2,
    };
    const groups = planQueuedDeliveries([untaintedWake, taintedFollowUp]);
    expect(groups).toEqual([
      { entryIds: ["wake-1"], steerable: true },
      { entryIds: ["fu-1"], steerable: false, boundary: "own-turn" },
    ]);

    const { dbPath, tempDir } = createTempStateDb("review-follow-up-no-steer-");
    const stateDb = StateDb.open(dbPath);
    let now = 1_797_174_500_000;
    try {
      await withReviewOwner(async (owner) => {
        const actionStore = new ScheduledThreadActionStore(stateDb);
        const actionService = new ScheduledThreadActionService({
          registry: owner.registry,
          store: actionStore,
          now: () => now,
          setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
          clearTimer: () => undefined,
          setLeaseTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setInterval>,
          clearLeaseTimer: () => undefined,
        });
        actionService.start();
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          const created = await actionService.createAgentFollowUp({
            ...thread,
            scheduledFor: now + 60_000,
            prompt: "Start another review",
            reviewFix: true,
          });
          // Start an active operator turn before the tainted follow-up comes due.
          const operatorTurn = await owner.start("desktop");
          const queuedStarted = createDeferred<string>();
          owner.registry.onEvent(({ notification }) => {
            if (
              notification.method === "thread/turnQueue/updated"
              && notification.params.status === "started"
              && notification.params.queueEntryId === `scheduled-turn:${created.id}`
              && typeof notification.params.turnId === "string"
            ) {
              queuedStarted.resolve(notification.params.turnId);
            }
          });
          now += 65_000;
          await actionService.evaluateDueActions();
          // Must queue behind the operator turn, never steer into it.
          expect(actionStore.get(created.id)?.status).toBe("queued");
          expect(await owner.ask(operatorTurn, commit(1), "op-allowed")).toBe(true);
          await owner.complete(operatorTurn);
          await owner.complete("review-1");

          const followUpTurn = await queuedStarted.promise;
          await owner.emitStarted(followUpTurn);
          const refused = await owner.askDetail(followUpTurn, commit(2), "tainted-after-op");
          expect(refused.accepted).toBe(false);
          expect(refused.text).toContain("does not schedule another review from a review-fix turn");
          await owner.complete(followUpTurn);
          expect(owner.providerStarts()).toBe(1);
        } finally {
          actionService.dispose();
        }
      }, { overlayStore: new SqliteOverlayStore(stateDb) });
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("retroactively taints a follow-up that already moved to queued while the invoking turn was still running", async () => {
    const { dbPath, tempDir } = createTempStateDb("review-follow-up-queued-taint-");
    const stateDb = StateDb.open(dbPath);
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(stateDb));
    let now = 1_797_175_000_000;
    try {
      await withReviewOwner(async (owner) => {
        const review = installReviewFinding(owner.registry, reviews);
        const actionStore = new ScheduledThreadActionStore(stateDb);
        const actionService = new ScheduledThreadActionService({
          registry: owner.registry,
          store: actionStore,
          now: () => now,
          setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
          clearTimer: () => undefined,
          setLeaseTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setInterval>,
          clearLeaseTimer: () => undefined,
        });
        owner.registry.setAgentFollowUpToolHandler(buildAgentFollowUpToolHandler(actionService, () => now));
        owner.registry.setMarkTurnFollowUpsReviewFixHandler((turn) => actionService.markTurnFollowUpsReviewFix(turn));
        actionService.start();
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          const watchTurn = await owner.start("automation");
          const server = owner.registry as unknown as {
            handleServerRequest(
              backend: "codex",
              request: AppServerPendingRequestNotification,
            ): Promise<{ success: boolean; contentItems: Array<{ text?: string }> }>;
          };
          const scheduled = await server.handleServerRequest(thread.backend, {
            method: "item/tool/call",
            params: {
              threadId: thread.threadId,
              turnId: watchTurn,
              requestId: "schedule-then-queue",
              callId: "schedule-then-queue",
              namespace: "pwragent",
              tool: "schedule_follow_up",
              arguments: { action: "create", delayMinutes: 1, prompt: "Start another review" },
            },
          });
          expect(scheduled.success).toBe(true);
          const actionId = actionStore.list({ ...thread })[0]!.id;

          // 1+ minute elapses while watchTurn is still running -> follow-up moves to queued.
          now += 65_000;
          await actionService.evaluateDueActions();
          expect(actionStore.get(actionId)?.status).toBe("queued");

          const queuedStarted = createDeferred<string>();
          owner.registry.onEvent(({ notification }) => {
            if (
              notification.method === "thread/turnQueue/updated"
              && notification.params.status === "started"
              && notification.params.queueEntryId === `scheduled-turn:${actionId}`
              && typeof notification.params.turnId === "string"
            ) {
              queuedStarted.resolve(notification.params.turnId);
            }
          });

          // Now watchTurn addresses the finding -> retroactively taints BOTH persisted action and queued FIFO entry.
          expect(await owner.settleFinding(watchTurn, review.id, review.items[0]!.id)).toBe(true);
          expect(actionStore.get(actionId)?.turn?.reviewFix).toBe(true);
          await owner.complete(watchTurn);

          const firedTurnId = await queuedStarted.promise;
          await owner.emitStarted(firedTurnId);
          const refused = await owner.askDetail(firedTurnId, commit(5), "queued-tainted-review");
          expect(refused.accepted).toBe(false);
          expect(refused.text).toContain("does not schedule another review from a review-fix turn");
          await owner.complete(firedTurnId);
          expect(owner.providerStarts()).toBe(0);
        } finally {
          actionService.dispose();
        }
      }, { overlayStore: new SqliteOverlayStore(stateDb) });
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("keeps post-repair and already-reviewed refusals isolated from unrelated threads with zero Git or write amplification", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("review-scaling-probe-");
    const stateDb = StateDb.open(dbPath);
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(stateDb));
    const runGit = vi.spyOn(gitExecutable, "runGitCommand");
    try {
      // Populate 200 unrelated threads with reviews + 10 reviews on the target thread.
      for (let i = 0; i < 200; i++) {
        reviews.record(
          { backend: "codex", threadId: `unrelated-thread-${i}` },
          { sourceKey: `unrelated-${i}`, title: "Unrelated", items: [], clean: true, context: { workspacePath: "/repo", headCommit: commit(100 + i).sha } },
        );
      }
      for (let i = 0; i < 9; i++) {
        reviews.record(
          thread,
          { sourceKey: `prior-${i}`, title: `Prior ${i}`, items: [], clean: true, context: { workspacePath: "/repo", headCommit: commit(50 + i).sha } },
        );
      }
      await withReviewOwner(async (owner) => {
        const listSpy = vi.spyOn(reviews, "list");
        const review = installReviewFinding(owner.registry, reviews);
        const settled = reviews.update(
          { id: review.id, itemId: review.items[0]!.id, status: "addressed", note: "Fixed." },
          "user",
          thread,
        );
        const fix = commit(2);
        reviews.recordFixedThrough(review.id, fix.sha, settled.resolution!.at);
        listSpy.mockClear();

        // 1. already_reviewed refusal: scans only target thread's 10 reviews, 0 writes, 0 Git.
        const ciWatch = await owner.start("automation");
        const coveredRefusal = await measureSqliteWrites(() => owner.askDetail(ciWatch, fix, "scaled-covered"));
        expect(coveredRefusal.result.accepted).toBe(false);
        expect(coveredRefusal.writes.commits).toBe(0);
        expect(listSpy).toHaveBeenCalledTimes(1);
        expect(listSpy.mock.results[0]?.value).toHaveLength(10);
        await owner.complete(ciWatch);

        // 2. after_repair refusal: short-circuits on durable budget before reading thread_reviews!
        const repairTurn = await owner.registry.startTurn({
          ...thread,
          input: [{ type: "text", text: "Fix review findings" }],
          reviewFix: true,
        }, "desktop");
        await owner.emitStarted(repairTurn.turnId);
        await owner.complete(repairTurn.turnId);

        listSpy.mockClear();
        const postRepairWake = await owner.start("automation");
        const lockedRefusal = await measureSqliteWrites(() => owner.askDetail(postRepairWake, commit(99), "scaled-after-repair"));
        expect(lockedRefusal.result.accepted).toBe(false);
        expect(lockedRefusal.writes.commits).toBe(0);
        expect(listSpy).not.toHaveBeenCalled();
        await owner.complete(postRepairWake);

        expect(runGit).not.toHaveBeenCalled();
      }, { overlayStore: new SqliteOverlayStore(stateDb) });
    } finally {
      runGit.mockRestore();
      stateDb.close();
      removeTempStateDbDir(tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("matches the cross-layer review-loop oracle across turns, repairs, follow-ups, and restarts", async () => {
    type Step =
      | { kind: "operator"; commitId: number; askReview: boolean; addressFinding: boolean }
      | { kind: "automation"; commitId: number; askReview: boolean; addressFinding: boolean; scheduleBeforeAddress: boolean }
      | { kind: "declared_repair"; commitId: number; askReview: boolean; scheduleFollowUp: boolean }
      | { kind: "fire_follow_ups"; commitId: number }
      | { kind: "restart" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant("operator" as const),
        commitId: fc.integer({ min: 1, max: 6 }),
        askReview: fc.boolean(),
        addressFinding: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("automation" as const),
        commitId: fc.integer({ min: 1, max: 6 }),
        askReview: fc.boolean(),
        addressFinding: fc.boolean(),
        scheduleBeforeAddress: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("declared_repair" as const),
        commitId: fc.integer({ min: 1, max: 6 }),
        askReview: fc.boolean(),
        scheduleFollowUp: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("fire_follow_ups" as const),
        commitId: fc.integer({ min: 1, max: 6 }),
      }),
      fc.constant({ kind: "restart" as const }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 2, maxLength: 10, size: "max" }), async (steps) => {
        const { dbPath, tempDir } = createTempStateDb("review-mbt-");
        let now = 1_797_180_000_000;
        let findingCounter = 0;
        let expectedLocked = false;
        let expectedAttempts = 0;
        const expectedDiffs = new Set<number>();
        const pendingFollowUps: Array<{ id: string; tainted: boolean }> = [];
        let callCounter = 0;
        let restartIndex = 0;

        try {
          const openSegment = async (segmentSteps: Step[]) => {
            const db = StateDb.open(dbPath);
            const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db));
            try {
              await withReviewOwner(async (owner) => {
                owner.registry.setPwrAgentThreadTodoHandler({
                  add: vi.fn(), update: vi.fn(), list: vi.fn(), resolve: vi.fn(),
                  reviews: {
                    record: (identity, input) => reviews.record(identity, input),
                    list: (identity, status) => reviews.list({ ...identity, status }),
                    update: (identity, request, context) => reviews.updateWithOutcome(request, "agent", identity, undefined, context?.beforeAddressingFinding),
                  },
                });
                const actionStore = new ScheduledThreadActionStore(db);
                const actionService = new ScheduledThreadActionService({
                  registry: owner.registry,
                  store: actionStore,
                  now: () => now,
                  setTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>,
                  clearTimer: () => undefined,
                  setLeaseTimer: () => ({ unref() {} }) as unknown as ReturnType<typeof setInterval>,
                  clearLeaseTimer: () => undefined,
                });
                owner.registry.setAgentFollowUpToolHandler(buildAgentFollowUpToolHandler(actionService, () => now));
                owner.registry.setMarkTurnFollowUpsReviewFixHandler((turn) => actionService.markTurnFollowUpsReviewFix(turn));
                actionService.start();
                await new Promise<void>((resolve) => setImmediate(resolve));
                const server = owner.registry as unknown as {
                  handleServerRequest(
                    backend: "codex",
                    request: AppServerPendingRequestNotification,
                  ): Promise<{ success: boolean; contentItems: Array<{ text?: string }> }>;
                };
                const makeOpenFinding = () => reviews.record(thread, {
                  sourceKey: `mbt-finding-${++findingCounter}`,
                  title: "Review finding",
                  items: [{ title: "Fix issue" }],
                  context: { workspacePath: "/repo", headCommit: commit(500 + findingCounter).sha },
                });
                const scheduleFollowUp = async (turnId: string): Promise<string | undefined> => {
                  const callId = `fu-${++callCounter}`;
                  const res = await server.handleServerRequest(thread.backend, {
                    method: "item/tool/call",
                    params: {
                      threadId: thread.threadId, turnId, requestId: callId, callId,
                      namespace: "pwragent", tool: "schedule_follow_up",
                      arguments: { action: "create", delayMinutes: 1, prompt: `Follow up ${callId}` },
                    },
                  });
                  if (!res.success) return undefined;
                  const created = actionStore.list({ ...thread }).find((a) => a.status === "scheduled" && !pendingFollowUps.some((p) => p.id === a.id));
                  return created?.id;
                };
                try {
                  for (const step of segmentSteps) {
                    if (step.kind === "operator") {
                      const prevAttempts = expectedAttempts;
                      const prevDiffs = new Set(expectedDiffs);
                      const turnId = await owner.start("desktop");
                      expectedLocked = false;
                      expectedAttempts = 0;
                      expectedDiffs.clear();
                      let queuedInTurn = false;
                      if (step.askReview) {
                        const accepted = await owner.ask(turnId, commit(step.commitId), `op-${++callCounter}`);
                        expect(accepted).toBe(true);
                        queuedInTurn = true;
                        expectedAttempts = 1;
                        expectedDiffs.add(step.commitId);
                      }
                      if (step.addressFinding) {
                        const rec = makeOpenFinding();
                        expect(await owner.settleFinding(turnId, rec.id, rec.items[0]!.id)).toBe(true);
                        queuedInTurn = false;
                        expectedLocked = true;
                        expectedAttempts = prevAttempts;
                        expectedDiffs.clear();
                        for (const d of prevDiffs) expectedDiffs.add(d);
                      }
                      await owner.complete(turnId);
                      if (queuedInTurn) await owner.complete(`review-${owner.providerStarts()}`);
                    } else if (step.kind === "automation") {
                      const turnId = await owner.start("automation");
                      let createdFuId: string | undefined;
                      if (step.scheduleBeforeAddress) {
                        createdFuId = await scheduleFollowUp(turnId);
                      }
                      let queuedInTurn = false;
                      if (step.askReview) {
                        const shouldAccept = !expectedLocked && expectedAttempts < 3 && !expectedDiffs.has(step.commitId);
                        const accepted = await owner.ask(turnId, commit(step.commitId), `auto-${++callCounter}`);
                        expect(accepted).toBe(shouldAccept);
                        if (accepted) {
                          queuedInTurn = true;
                          expectedAttempts += 1;
                          expectedDiffs.add(step.commitId);
                        }
                      }
                      if (step.addressFinding) {
                        const rec = makeOpenFinding();
                        expect(await owner.settleFinding(turnId, rec.id, rec.items[0]!.id)).toBe(true);
                        queuedInTurn = false;
                        expectedLocked = true;
                      }
                      if (createdFuId) {
                        pendingFollowUps.push({ id: createdFuId, tainted: step.addressFinding });
                      }
                      await owner.complete(turnId);
                      if (queuedInTurn) await owner.complete(`review-${owner.providerStarts()}`);
                    } else if (step.kind === "declared_repair") {
                      const turn = await owner.registry.startTurn({
                        ...thread, input: [{ type: "text", text: "Fix review findings" }], reviewFix: true,
                      }, "desktop");
                      await owner.emitStarted(turn.turnId);
                      expectedLocked = true;
                      if (step.scheduleFollowUp) {
                        const id = await scheduleFollowUp(turn.turnId);
                        if (id) pendingFollowUps.push({ id, tainted: true });
                      }
                      if (step.askReview) {
                        expect(await owner.ask(turn.turnId, commit(step.commitId), `rep-${++callCounter}`)).toBe(false);
                      }
                      await owner.complete(turn.turnId);
                    } else if (step.kind === "fire_follow_ups") {
                      const due = pendingFollowUps.splice(0);
                      if (due.length === 0) continue;
                      const startedTurns = new Map<string, ReturnType<typeof createDeferred<string>>>();
                      const unsubscribe = owner.registry.onEvent(({ notification }) => {
                        if (
                          notification.method === "thread/turnQueue/updated"
                          && notification.params.status === "started"
                          && typeof notification.params.queueEntryId === "string"
                          && typeof notification.params.turnId === "string"
                        ) {
                          const actionId = notification.params.queueEntryId.replace(/^scheduled-turn:/, "");
                          startedTurns.get(actionId)?.resolve(notification.params.turnId);
                        }
                      });
                      try {
                        for (const fu of due) startedTurns.set(fu.id, createDeferred<string>());
                        now += 65_000;
                        await actionService.evaluateDueActions();
                        for (const fu of due) {
                          const action = actionStore.get(fu.id);
                          const turnId = action?.status === "started" && action.turnId
                            ? action.turnId
                            : action?.status === "queued"
                              ? await startedTurns.get(fu.id)!.promise
                              : undefined;
                          if (!turnId) continue;
                          await owner.emitStarted(turnId);
                          const shouldAccept = !fu.tainted && !expectedLocked && expectedAttempts < 3 && !expectedDiffs.has(step.commitId);
                          const accepted = await owner.ask(turnId, commit(step.commitId), `fu-rev-${++callCounter}`);
                          expect(accepted).toBe(shouldAccept);
                          if (accepted) {
                            expectedAttempts += 1;
                            expectedDiffs.add(step.commitId);
                          }
                          if (fu.tainted) expectedLocked = true;
                          await owner.complete(turnId);
                          if (accepted) await owner.complete(`review-${owner.providerStarts()}`);
                        }
                      } finally {
                        unsubscribe();
                      }
                    }
                  }
                } finally {
                  actionService.dispose();
                }
              }, { overlayStore: new SqliteOverlayStore(db), turnPrefix: `seg-${++restartIndex}` });
            } finally {
              db.close();
            }
          };

          // Split steps at restart boundaries to exercise real SQLite persistence across owners.
          let currentSegment: Step[] = [];
          for (const step of steps) {
            if (step.kind === "restart") {
              if (currentSegment.length > 0) {
                await openSegment(currentSegment);
                currentSegment = [];
              }
            } else {
              currentSegment.push(step);
            }
          }
          if (currentSegment.length > 0) await openSegment(currentSegment);
        } finally {
          removeTempStateDbDir(tempDir);
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });
});
