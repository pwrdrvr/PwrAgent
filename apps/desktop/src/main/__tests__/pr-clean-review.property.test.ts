import { afterEach, expect, it, vi } from "vitest";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { isTargetCoveredByRecordedReviews } from "../app-server/agent-review-submission";
import { selectReviewCoverageAnchor } from "../factory/factory-review-coverage-runtime";
import { PrReviewOfferCoordinator } from "../pr-status/pr-review-offer-coordinator";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { SqliteThreadReviewStorage } from "../storage/thread-review-storage-sqlite";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadReviewService } from "../thread-reviews/thread-review-service";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const thread = { backend: "codex" as const, threadId: "review-owner" };
const reviewed = "a".repeat(40);
const next = "b".repeat(40);
const pr: PrSummary = {
  provider: "github.com", org: "example", repo: "project", number: 7, url: "https://github.com/example/project/pull/7",
  headRefName: "feature", baseRefName: "main", headSha: next, lifecycleState: "open", state: "passing",
};
const key = buildPullRequestStatusKey(pr);
const context = { workspacePath: "/fixture", headCommit: reviewed, gitBranch: "feature", pullRequest: pr };
const input = { sourceKey: "managed-review:1", title: "Code review", context, clean: true, items: [] };

afterEach(() => vi.unstubAllEnvs());

// The review froze A. B adds unrelated product logic on the same branch
// before the result arrives. No finding was ever open, so B is not a fix.
it("keeps a clean result pinned to A during a concurrent offer identity read of B", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pwragent-clean-offer-");
  const db = StateDb.open(temp.dbPath);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db), () => {}, () => 1000);
    let sequence = 0;
    const cards = new ThreadTodoService({ store: new ThreadTodoStore(db), now: () => 1000, newId: () => `offer-${++sequence}` });
    const readHead = vi.fn(async () => next);
    let first = true;
    const coordinator = new PrReviewOfferCoordinator({
      ownerThread: async () => thread, threadPrKeys: () => [key], getPr: () => pr,
      directories: () => [context.workspacePath], cards,
      listReviews: () => reviews.list({ ...thread, status: "all" }),
      recordFixedThrough: (id, commit, at) => { reviews.recordFixedThrough(id, commit, at); },
      substantialCoverage: async () => false,
      identity: {
        gitProcessCount: 0, readReviewedBranchHead: readHead, resolveTargetTip: async () => "f".repeat(40),
        changeIdentity: async ({ sha }) => {
          if (first) {
            first = false;
            started.resolve();
            await release.promise;
          }
          return sha === reviewed ? "src/a.ts" : "src/a.ts + src/b.ts";
        },
      },
    });
    reviews.addChangeListener((review) => coordinator.handleReviewChanged(review));
    coordinator.reevaluate([key]);
    await started.promise;
    const { result, writes } = await measureSqliteWrites(async () => {
      const review = reviews.record(thread, input, "automatic");
      release.resolve();
      await coordinator.idle();
      return reviews.get(review.id)!;
    });
    const status = await coordinator.assess(thread, key, { coverage: true });
    const refusal = await coordinator.mergeOfferRefusal(thread, key);
    const covers = (sha: string) => isTargetCoveredByRecordedReviews({ target: { type: "commit", sha, title: null } }, [result]);
    expect({
      checkoutReads: readHead.mock.calls.length,
      fixedThrough: result.fixedThroughCommit,
      anchor: selectReviewCoverageAnchor([result])?.fixedThrough,
      covered: [covers(reviewed), covers(next)],
      readiness: status?.readiness,
      offers: cards.list({ ...thread, status: "open" }).map((card) => card.action?.type),
      refused: Boolean(refusal),
      commits: writes.commits,
    }).toEqual({
      checkoutReads: 0, fixedThrough: undefined, anchor: undefined, covered: [true, false],
      readiness: "needs_review", offers: ["start_review"], refused: true, commits: 2,
    });
    expectSqliteWriteBudget({
      scenario: "pr-clean-review-moved-head", writes,
      note: "One clean result and one review offer for a new change. No fixed-through write.",
    });
  } finally {
    release.resolve();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});

it("does not treat a handled note edit as settlement, but still captures after an explicit reopen", async () => {
  const temp = createTempStateDb("pwragent-clean-note-");
  const db = StateDb.open(temp.dbPath);
  try {
    let now = 1000;
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db), () => {}, () => ++now);
    const clean = reviews.record(thread, input, "automatic");
    const readHead = vi.fn(async () => next);
    const coordinator = new PrReviewOfferCoordinator({
      ownerThread: async () => thread, threadPrKeys: () => [key], getPr: () => pr,
      directories: () => [], listReviews: () => reviews.list({ ...thread, status: "all" }),
      recordFixedThrough: (id, commit, at) => { reviews.recordFixedThrough(id, commit, at); },
      identity: {
        gitProcessCount: 0, readReviewedBranchHead: readHead, resolveTargetTip: vi.fn(), changeIdentity: vi.fn(),
      },
      cards: { findOpenByKey: vi.fn(), findByDependency: vi.fn(), reconcileOffer: () => ({}) },
      substantialCoverage: async () => false,
    });
    reviews.addChangeListener((...args) => coordinator.handleReviewChanged(...args));
    reviews.update({ id: clean.id, status: "handled", note: "Typo corrected" }, "user");
    await coordinator.idle();
    expect(readHead).not.toHaveBeenCalled();
    expect(reviews.get(clean.id)?.fixedThroughCommit).toBeUndefined();
    reviews.update({ id: clean.id, status: "open" }, "user");
    reviews.update({ id: clean.id, status: "handled", note: "Verified the new head" }, "user");
    await coordinator.idle();
    expect(readHead).toHaveBeenCalledOnce();
    expect(reviews.get(clean.id)?.fixedThroughCommit).toBe(next);
  } finally {
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});

it("keeps a settlement and its fix paired through note edits and late reported outcomes", () => {
  const temp = createTempStateDb("pwragent-late-outcome-");
  const db = StateDb.open(temp.dbPath);
  try {
    let now = 1000;
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db), () => {}, () => ++now);
    const finding = reviews.record(thread, { ...input, clean: false, items: [{ title: "Fix" }] }, "automatic");
    const dismissed = reviews.update({ id: finding.id, status: "dismissed", note: "Not applicable" }, "user");
    reviews.recordFixedThrough(finding.id, next, dismissed.resolution!.at);
    const prior: (string | undefined)[] = [];
    reviews.addChangeListener((_review, previousStatus) => prior.push(previousStatus));
    reviews.update({ id: finding.id, status: "dismissed", note: "Not applicable here" }, "user");
    const final = reviews.applyReportedOutcomes(thread, finding.sourceKey, [{ index: 0, outcome: "fixed" }])!;
    expect([prior, final.fixedThroughCommit, final.resolution?.at]).toEqual([
      ["dismissed", "dismissed"], next, final.fixedThroughAt,
    ]);
  } finally {
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});

it("ignores an old automatic clean marker on read while preserving explicit and legacy settlements", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pwragent-clean-marker-");
  const db = StateDb.open(temp.dbPath);
  try {
    const storage = new SqliteThreadReviewStorage(db);
    const reviews = new ThreadReviewService(storage, () => {}, () => 1000);
    const review = reviews.record(thread, input, "automatic");
    const stored = { ...review, fixedThroughCommit: next, fixedThroughAt: 1000 };
    storage.update(stored);
    storage.insert({ ...stored, id: "manual", resolution: { actor: "user", note: "Approved", at: 1000 } });
    storage.insert({ ...stored, id: "legacy", resolution: undefined });
    const { writes, result } = await measureSqliteWrites(async () => {
      const read = reviews.get(review.id)!;
      const listed = reviews.list({ ...thread, status: "all" });
      return [read, ...listed].map(({ id, fixedThroughCommit }) => [id === review.id, fixedThroughCommit]);
    });
    expect(writes.commits).toBe(0);
    expect(result.filter(([automatic]) => automatic)).toEqual([[true, undefined], [true, undefined]]);
    expect(result.filter(([automatic]) => !automatic)).toEqual([[false, next], [false, next]]);
  } finally {
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});
