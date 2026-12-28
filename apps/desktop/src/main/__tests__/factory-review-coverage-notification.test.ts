import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewCoverageModelAnswer } from "@pwragent/owner-core/factory-review-coverage";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import {
  FactoryReviewCoverageRuntime,
  resolveReviewCoverageDecisionPort,
  type ReviewCoverageDecisionPort,
} from "../factory/factory-review-coverage-runtime";
import { readFactoryDeliveryRemote } from "../factory/factory-branch-evidence";
import { createGitDefaultBranchPolicyReader } from "../factory/factory-autopilot-runtime";
import { readReviewCoverageDelta, type ReviewCoverageGitDelta } from "../factory/factory-review-staleness";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { createThreadReviewStorage } from "../storage/desktop-runtime-storage";
import { createFactoryReviewCoverageStorage } from "../storage/factory-admission-storage";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { createTempStateDb, openFreshStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

vi.mock(import("../app-server/backend-registry"), async (load) => ({
  ...await load(),
  getDesktopBackendRegistry: vi.fn(),
}));
vi.mock(import("../factory/factory-branch-evidence"), async (load) => ({
  ...await load(),
  readFactoryDeliveryRemote: vi.fn(),
}));
vi.mock(import("../factory/factory-autopilot-runtime"), async (load) => ({
  ...await load(),
  createGitDefaultBranchPolicyReader: vi.fn(),
}));
vi.mock(import("../factory/factory-review-staleness"), async (load) => ({
  ...await load(),
  readReviewCoverageDelta: vi.fn(),
}));
vi.mock(import("../factory/factory-review-coverage-runtime"), async (load) => ({
  ...await load(),
  resolveReviewCoverageDecisionPort: vi.fn(),
}));
vi.mock(import("../storage/desktop-runtime-storage"), async (load) => ({
  ...await load(),
  createThreadReviewStorage: vi.fn(),
}));
vi.mock(import("../storage/factory-admission-storage"), async (load) => ({
  ...await load(),
  createFactoryReviewCoverageStorage: vi.fn(),
}));
vi.mock(import("../settings/desktop-settings-singleton"), async (load) => ({
  ...await load(),
  getDesktopSettingsService: vi.fn(),
}));

const PROJECT_PATH = "/synthetic/aster";
const PROJECT_KEY = `directory:${PROJECT_PATH}`;
const REPO_ID = "R_aster";
const REVIEWED_HEAD = "1".repeat(40);
const MOVED_HEAD = "2".repeat(40);
const BASE_HEAD = "b".repeat(40);
const PR_KEY = "github.com/northwind-labs/aster#10";

const IN_SCOPE_DELTA: ReviewCoverageGitDelta = {
  files: [{ path: "apps/desktop/src/main/factory/feature.ts", added: 10, deleted: 2 }],
  reviewedFootprint: ["apps/desktop/src/main/factory/feature.ts"],
  mergeBase: BASE_HEAD,
  interdiff: [{
    path: "apps/desktop/src/main/factory/feature.ts",
    introduced: ["+  return true;"],
    dropped: [],
  }],
};

const SETTLED_REVIEW: ThreadReview = {
  id: "rev-1",
  backend: "codex",
  threadId: "thread-1",
  sourceKey: "review:rev-1",
  title: "Managed review",
  status: "handled",
  items: [],
  createdAt: 1_000,
  updatedAt: 2_000,
  context: {
    workspacePath: PROJECT_PATH,
    headCommit: REVIEWED_HEAD,
    pullRequest: {
      provider: "github.com",
      org: "northwind-labs",
      repo: "Aster",
      number: 10,
      url: "https://github.com/northwind-labs/Aster/pull/10",
    },
  },
};

function githubOpenPrResponse() {
  return {
    data: {
      repository: {
        id: REPO_ID,
        nameWithOwner: "northwind-labs/Aster",
        createdAt: new Date(1).toISOString(),
        pullRequests: {
          nodes: [{
            number: 10,
            createdAt: new Date(2).toISOString(),
            title: "Tighten coverage updates",
            state: "OPEN",
            isDraft: false,
            headRepository: { id: REPO_ID },
            headRefOid: MOVED_HEAD,
            baseRefOid: BASE_HEAD,
            baseRef: { target: { oid: BASE_HEAD } },
            author: { login: "alice" },
            updatedAt: new Date(3).toISOString(),
            additions: 10,
            deletions: 2,
            changedFiles: 1,
            reviewDecision: null,
            commits: {
              nodes: [{
                commit: {
                  oid: MOVED_HEAD,
                  statusCheckRollup: { state: "SUCCESS" },
                },
              }],
            },
          }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  };
}

describe("Factory review-coverage pending verdict notifications", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetDesktopOverlayStoreForTests();
    resetAppServerServiceForTests();
  });

  it("publishes a scoped owner notification when a pending board verdict resolves, and the cached re-read returns covered", async () => {
    const fixture = createTempStateDb("factory-coverage-notify-");
    const db = openFreshStateDb(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(store);
    resetAppServerServiceForTests();

    try {
      await store.upsertDirectoryLaunchpad({
        directoryKey: PROJECT_KEY,
        directoryKind: "directory",
        directoryLabel: "Aster",
        directoryPath: PROJECT_PATH,
        backend: "codex",
        executionMode: "default",
        workMode: "local",
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
        registeredAt: 1,
      });

      const published: AgentEvent[] = [];
      const publishLocalEvent = vi.fn(async (event: AgentEvent) => {
        published.push(event);
      });
      let branch: string | undefined = "main";
      let repair = false;
      let updatedAt = 5_000;
      let offline = false;
      const readThread = vi.fn(async ({ threadId, before, limit }: { threadId: string; before?: string; limit: number }) => {
        if (offline && threadId === "thread-1") throw new Error("offline");
        const user = (text: string) => ({ role: "user", text, createdAt: 2_000 });
        const reply = (text: string) => ({ role: "assistant", text, createdAt: 2_001 });
        if (threadId === "watch") {
          return { replay: { messages: [
            user("Check unrelated projects"), reply("Other PRs are waiting"),
            {
              ...user("Generated watch notification"),
              origin: { kind: "pwragent", prAutomation: { kind: "watch", prKey: PR_KEY, outcome: "success" } },
            },
            reply("Fixed a second guard after CI passed."),
          ] } };
        }
        if (before === "older") return { replay: { messages: [user("Fix the bug"), reply("Fixed")] } };
        return { replay: {
          messages: Array.from({ length: limit }, () => [user("Check CI"), reply("CI passed")]).flat(),
          pagination: { hasPreviousPage: true, previousCursor: "older" },
        } };
      });
      vi.mocked(getDesktopBackendRegistry).mockReturnValue({
        publishLocalEvent,
        getCachedThreadSummary: ({ threadId }: { threadId: string }) => ({
          title: "Fix PR", model: "gpt-5", updatedAt,
          observedGitBranch: threadId === "watch" ? branch : "feature",
        }),
        getThreadInfo: () => ({ archived: false }),
        getActiveTurnForThread: ({ threadId }: { threadId: string }) => threadId === "watch" ? { turnId: "active" } : undefined,
        stackRepairActive: async () => repair,
        reviewsInProgress: () => [],
        readThread,
      } as unknown as ReturnType<typeof getDesktopBackendRegistry>);

      vi.mocked(getDesktopSettingsService).mockReturnValue({
        resolveFactoryRequireExactHeadReview: () => false,
        isForgeEnabled: () => true,
      } as unknown as ReturnType<typeof getDesktopSettingsService>);
      vi.mocked(readFactoryDeliveryRemote).mockResolvedValue({
        host: "github.com",
        owner: "northwind-labs",
        repo: "Aster",
      });
      vi.mocked(createGitDefaultBranchPolicyReader).mockReturnValue({
        readDefaultBranchPolicy: vi.fn(async () => ({
          policy: {
            review: { coverage: "substantial" },
            seats: { alwaysHuman: [] },
          },
        })),
      } as unknown as ReturnType<typeof createGitDefaultBranchPolicyReader>);
      vi.mocked(readReviewCoverageDelta).mockResolvedValue(IN_SCOPE_DELTA);
      vi.mocked(createThreadReviewStorage).mockReturnValue({
        iterate: ({ threadId }: { threadId: string }) => threadId === "watch" ? [] : [SETTLED_REVIEW],
        get: () => SETTLED_REVIEW,
      } as unknown as ReturnType<typeof createThreadReviewStorage>);
      const recordedVerdicts = new Map<string, unknown>();
      vi.mocked(createFactoryReviewCoverageStorage).mockReturnValue({
        read: (prKey: string, cacheKey: string) => recordedVerdicts.get(`${prKey}\0${cacheKey}`),
        record: (row: { prKey: string; cacheKey: string }) => {
          recordedVerdicts.set(`${row.prKey}\0${row.cacheKey}`, row);
          return true;
        },
      } as unknown as ReturnType<typeof createFactoryReviewCoverageStorage>);

      const modelAnswer = Promise.withResolvers<ReviewCoverageModelAnswer>();
      const ask = vi.fn(async (_input: unknown) => await modelAnswer.promise);
      const decisionPort: ReviewCoverageDecisionPort = { label: "test-model", ask };
      vi.mocked(resolveReviewCoverageDecisionPort).mockResolvedValue(decisionPort);

      const requestGithub = vi.spyOn(ForgeCiClient.prototype, "requestGithubForFactoryBoard")
        .mockResolvedValue(githubOpenPrResponse());

      // A merge watch auto-attaches the PR explicitly on another branch.
      type Index = { set(threadKey: string, prKeys: Iterable<string>): void };
      const service = appServerService as unknown as {
        primaryPrThreadsByKey: Index;
        explicitGithubThreadsByKey: Index;
        prStatusRegistry: { set(key: string, entry: unknown): void };
      };
      service.primaryPrThreadsByKey.set("codex:thread-1", [PR_KEY]);
      service.primaryPrThreadsByKey.set("codex:watch", [PR_KEY]);
      service.explicitGithubThreadsByKey.set("codex:watch", [PR_KEY]);
      service.prStatusRegistry.set(PR_KEY, {
        pr: { ...SETTLED_REVIEW.context!.pullRequest, headRefName: "feature", headSha: MOVED_HEAD, state: "passing" },
        fetchedAt: Date.now(),
      });

      vi.useFakeTimers();

      // First board read exceeds the 6s wait budget and reports decision_model_pending.
      const firstReadPromise = appServerService.readFactoryProject({
        projectKey: PROJECT_KEY,
        repository: "Aster",
      });
      await vi.advanceTimersByTimeAsync(6_000);
      const firstRead = await firstReadPromise;

      expect(firstRead.pullRequests).toHaveLength(1);
      expect(firstRead.pullRequests[0]).toMatchObject({
        number: 10,
        localState: {
          reviewCoverage: {
            verdict: "needs_review",
            reasonCode: "decision_model_pending",
            judgedBy: "pending",
          },
        },
      });
      expect(published).toEqual([]);
      expect(requestGithub).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledTimes(1);

      // Slow Decision Model answer lands after the board read returned pending.
      modelAnswer.resolve({
        coverage: "covered",
        dominant_change: "review_finding_fix",
        narrative_matches_diff: true,
        residual_risk: "low",
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(published).toEqual([{
        backend: "codex",
        notification: {
          method: "factory/reviewCoverage/updated",
          params: {
            projectKey: PROJECT_KEY,
            prKey: PR_KEY,
            prNumber: 10,
          },
        },
      }]);

      // Cached non-blocking re-read picks up the resolved verdict with zero extra GitHub or model calls.
      const secondRead = await appServerService.readFactoryProject({
        projectKey: PROJECT_KEY,
        repository: "Aster",
        waitForReviewCoverage: false,
      });

      expect(secondRead.pullRequests[0]?.localState).toMatchObject({
        managedReview: "settled",
        reviewCoverage: {
          verdict: "covered",
          reasonCode: "decision_model_covered",
          judgedBy: "decision_model",
        },
      });
      expect(requestGithub).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(published).toHaveLength(1);
      expect(secondRead.pullRequests[0]?.localState?.agentRunning).toBe(false);
      const input = ask.mock.calls[0]![0] as { postReviewTurns: Array<{ outcome: string }> };
      const outcomes = input.postReviewTurns.map((turn) => turn.outcome);
      expect.soft(outcomes).toContain("Fixed");
      expect.soft(outcomes).toContain("Fixed a second guard after CI passed.");
      expect.soft(outcomes).not.toContain("Other PRs are waiting");
      expect.soft(readThread).toHaveBeenCalledTimes(3);
      expect(readThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thread-1", allowProviderWake: false }));

      offline = true;
      updatedAt++;
      const incomplete = await appServerService.readFactoryProject({ projectKey: PROJECT_KEY, repository: "Aster" });
      expect.soft(incomplete.pullRequests[0]?.localState?.reviewCoverage?.verdict).toBe("needs_review");
      expect(ask).toHaveBeenCalledTimes(1);
      offline = false;

      const active = async () => (await appServerService.readFactoryProject({
        projectKey: PROJECT_KEY, repository: "Aster", waitForReviewCoverage: false,
      })).pullRequests[0]?.localState?.agentRunning;
      repair = true;
      expect(await active()).toBe(true);
      repair = false;
      branch = "feature";
      expect(await active()).toBe(true);
      branch = undefined;
      expect(await active()).toBe(true);
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
    }
  });

  // Scaling regression (pre-fix): staggered settlements across N pending PRs
  // attached N(N+1)/2 duplicate onSettled callbacks and stalled each follow-up
  // re-read for 6s waiting on other still-pending PRs.
  it("keeps onSettled attachments O(N) and follow-up re-reads timer-free across staggered pending PRs", async () => {
    vi.useFakeTimers();
    const headForPr = (n: number) => `1${n.toString(16).padStart(39, "0")}`;
    const deltaForPr = (n: number): ReviewCoverageGitDelta => {
      const filePath = `apps/desktop/src/main/factory/pr-${n}.ts`;
      return {
        files: [{ path: filePath, added: 8, deleted: 2 }],
        reviewedFootprint: [filePath],
        mergeBase: BASE_HEAD,
        interdiff: [{ path: filePath, introduced: ["+  return true;"], dropped: [] }],
      };
    };

    for (const n of [5, 10, 20]) {
      const deferred = new Map<number, ReturnType<typeof Promise.withResolvers<ReviewCoverageModelAnswer>>>();
      for (let i = 1; i <= n; i += 1) deferred.set(i, Promise.withResolvers());

      let timersCreated = 0;
      const origSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
        timersCreated += 1;
        return origSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout);

      const runtime = new FactoryReviewCoverageRuntime({
        operatorRequiresExactHead: () => false,
        readDelta: async ({ currentHeadSha }) => deltaForPr(parseInt(currentHeadSha.slice(-4), 16)),
        resolveDecisionPort: async () => ({
          label: "scaling-model",
          async ask(input) {
            const path = (input as { postReviewChange: { files: Array<{ path: string }> } }).postReviewChange.files[0]!.path;
            const prNum = Number(/pr-(\d+)\.ts$/.exec(path)![1]);
            return await deferred.get(prNum)!.promise;
          },
        }),
        modelWaitMs: 6_000,
      });

      let onSettledFired = 0;
      const readPage = async (waitForReviewCoverage: boolean) => {
        const waitUntil = waitForReviewCoverage ? Date.now() + 6_000 : 0;
        const promises = Array.from({ length: n }, (_, idx) => {
          const prNum = idx + 1;
          return runtime.evaluate({
            prKey: `github.com/northwind-labs/aster#${prNum}`,
            projectDir: PROJECT_PATH,
            currentHead: headForPr(prNum),
            baseSha: BASE_HEAD,
            anchor: {
              reviewId: `rev-${prNum}`,
              reviewedHead: REVIEWED_HEAD,
              settled: true,
              openFindings: 0,
              createdAt: 1_000,
              findings: [],
            },
            threads: [],
            waitUntil,
            onSettledKey: `factory:${PROJECT_KEY}`,
            onSettled: () => { onSettledFired += 1; },
          });
        });
        if (waitForReviewCoverage) await vi.advanceTimersByTimeAsync(6_000);
        return await Promise.all(promises);
      };

      const initial = await readPage(true);
      expect(initial.every((entry) => entry.reasonCode === "decision_model_pending")).toBe(true);
      const timersAfterInitial = timersCreated;
      expect(timersAfterInitial).toBe(n);

      for (let i = 1; i <= n; i += 1) {
        deferred.get(i)!.resolve({
          coverage: "covered",
          dominant_change: "review_finding_fix",
          narrative_matches_diff: true,
          residual_risk: "low",
        });
        await vi.advanceTimersByTimeAsync(0);
        // Non-blocking coverage re-read returns immediately without advancing fake timers.
        const reread = await readPage(false);
        expect(reread[i - 1]?.verdict).toBe("covered");
      }

      timeoutSpy.mockRestore();
      expect({ n, onSettledFired, timersCreated }).toEqual({ n, onSettledFired: n, timersCreated: n });
    }
  });

  // Broken rule (pre-fix): stale-while-revalidate fired onSettled even when
  // the background re-ask failed or repeated the exact served verdict.
  it("reuses a status verdict and notifies when new fix evidence resolves", async () => {
    const next = Promise.withResolvers<ReviewCoverageModelAnswer>();
    let changed = false;
    const runtime = new FactoryReviewCoverageRuntime({
      operatorRequiresExactHead: () => false,
      readDelta: async () => IN_SCOPE_DELTA,
      readPostReviewTurns: async () => changed ? [{ request: "Fix the bug", outcome: "Rewrote feature.ts" }] : [],
      resolveDecisionPort: async () => ({
        label: "test-model",
        ask: async () => changed ? await next.promise : coveredAnswer,
      }),
      modelWaitMs: 0,
    });
    const baseReq = (turnCursor: string, onSettled: () => void) => ({
      prKey: PR_KEY,
      projectDir: PROJECT_PATH,
      currentHead: MOVED_HEAD,
      baseSha: BASE_HEAD,
      anchor: {
        reviewId: "rev-1",
        reviewedHead: REVIEWED_HEAD,
        settled: true,
        openFindings: 0,
        createdAt: 1_000,
        findings: [],
      },
      turnCursor,
      threads: [],
      onSettledKey: `factory:${PROJECT_KEY}`,
      onSettled,
    });

    const coveredAnswer: ReviewCoverageModelAnswer = {
      coverage: "covered",
      dominant_change: "review_finding_fix",
      narrative_matches_diff: true,
      residual_risk: "low",
    };
    expect((await runtime.evaluate({ ...baseReq("1", () => {}), waitForModel: true })).verdict).toBe("covered");

    let notified = 0;
    const onSettled = () => { notified += 1; };
    expect((await runtime.evaluate({ ...baseReq("2", onSettled), waitForModel: true })).verdict).toBe("covered");
    expect(runtime.modelCallCount).toBe(1);
    expect(notified).toBe(0);

    changed = true;
    expect((await runtime.evaluate(baseReq("3", onSettled))).judgedBy).toBe("pending");
    next.resolve({
      coverage: "needs_review",
      dominant_change: "new_behavior_or_feature",
      narrative_matches_diff: true,
      residual_risk: "high",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(notified).toBe(1);
  });

  it("isolates errors thrown by an onSettled callback in FactoryReviewCoverageRuntime", async () => {
    const answer = Promise.withResolvers<ReviewCoverageModelAnswer>();
    const log = vi.fn();
    const runtime = new FactoryReviewCoverageRuntime({
      operatorRequiresExactHead: () => false,
      readDelta: async () => IN_SCOPE_DELTA,
      resolveDecisionPort: async () => ({
        label: "test-model",
        ask: async () => await answer.promise,
      }),
      modelWaitMs: 0,
      log,
    });

    const summary = await runtime.evaluate({
      prKey: PR_KEY,
      projectDir: PROJECT_PATH,
      currentHead: MOVED_HEAD,
      baseSha: BASE_HEAD,
      anchor: {
        reviewId: "rev-1",
        reviewedHead: REVIEWED_HEAD,
        settled: true,
        openFindings: 0,
        createdAt: 1_000,
        findings: [],
      },
      threads: [],
      onSettled: () => {
        throw new Error("listener exploded");
      },
    });
    expect(summary.reasonCode).toBe("decision_model_pending");

    answer.resolve({
      coverage: "covered",
      dominant_change: "review_finding_fix",
      narrative_matches_diff: true,
      residual_risk: "low",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(log).toHaveBeenCalledWith("review coverage settled listener failed", {
      error: "listener exploded",
    });
  });
});
