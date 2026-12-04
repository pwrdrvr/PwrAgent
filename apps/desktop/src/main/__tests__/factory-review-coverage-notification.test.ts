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
import { readFactoryOrigin } from "../factory/factory-branch-evidence";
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
  readFactoryOrigin: vi.fn(),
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
      vi.mocked(getDesktopBackendRegistry).mockReturnValue({
        publishLocalEvent,
        getCachedThreadSummary: () => ({ title: "Fix PR", model: "gpt-5", updatedAt: 5_000 }),
        getThreadInfo: () => ({ archived: false }),
        getActiveTurnForThread: () => undefined,
        reviewsInProgress: () => [],
        readThread: vi.fn(async () => ({ replay: { messages: [] } })),
      } as unknown as ReturnType<typeof getDesktopBackendRegistry>);

      vi.mocked(getDesktopSettingsService).mockReturnValue({
        resolveFactoryRequireExactHeadReview: () => false,
        isForgeEnabled: () => true,
      } as unknown as ReturnType<typeof getDesktopSettingsService>);
      vi.mocked(readFactoryOrigin).mockResolvedValue({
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
        iterate: () => [SETTLED_REVIEW],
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
      const ask = vi.fn(async () => await modelAnswer.promise);
      const decisionPort: ReviewCoverageDecisionPort = { label: "test-model", ask };
      vi.mocked(resolveReviewCoverageDecisionPort).mockResolvedValue(decisionPort);

      const requestGithub = vi.spyOn(ForgeCiClient.prototype, "requestGithub")
        .mockResolvedValue(githubOpenPrResponse());

      // Link the PR to the thread that owns the settled review.
      (appServerService as unknown as {
        primaryPrThreadsByKey: { set(threadKey: string, prKeys: Iterable<string>): void };
      }).primaryPrThreadsByKey.set("codex:thread-1", [PR_KEY]);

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

      // Cached re-read picks up the resolved verdict with zero extra GitHub or model calls.
      const secondRead = await appServerService.readFactoryProject({
        projectKey: PROJECT_KEY,
        repository: "Aster",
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
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
    }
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
