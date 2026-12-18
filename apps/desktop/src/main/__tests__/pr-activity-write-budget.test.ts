import { afterEach, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { PrAutoDispatchCoordinator } from "../pr-status/pr-auto-dispatch";
import { PrActivityJournal } from "../pr-status/pr-activity";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

afterEach(() => vi.unstubAllEnvs());

it("refunds rejected repair submissions within the existing SQLite commit boundaries", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pr-rejected-submission-budget-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const now = 1_000;
  const pr: PrSummary = {
    provider: "github.com", org: "example", repo: "project", number: 1,
    url: "https://github.com/example/project/pull/1", state: "failing",
    lifecycleState: "open", mergeState: "mergeable", checkState: "failing",
    headSha: "a".repeat(40),
  };
  const coordinator = new PrAutoDispatchCoordinator({
    store,
    registry: { submitTurnIfIdle: async () => { throw new Error("Backend disconnected before turn start"); } },
    getCurrentPr: () => pr,
    getBudgetConfig: () => ({ capacity: 1, refillPerMinute: 0, pauseWhenEmpty: true }),
    now: () => now,
  });
  try {
    await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId: "fixture", enabled: true });
    const [scheduled] = await coordinator.handleStatusSnapshot({
      pr, threadKeys: ["codex:fixture"], observedAt: now, backgroundPollingEnabled: true,
    });
    const { writes } = await measureSqliteWrites(async () => {
      await coordinator.sendPendingNow({
        backend: "codex", threadId: "fixture", fingerprint: scheduled!.fingerprint!,
      });
    });
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex", threadId: "fixture", prKey: "github.com/example/project#1",
    })).toBe(0);
    expect(await store.peekPrAutoDispatchBudgetStatus({
      config: { capacity: 1, refillPerMinute: 0, pauseWhenEmpty: true }, now,
    })).toMatchObject({ availableTokens: 1, paused: false });
    expectSqliteWriteBudget({
      scenario: "pr-auto-dispatch-rejected-submission",
      writes,
      note: "Rejected submission: 3 commits/~61.8 KB WAL (~1.48 MB/day at one rejection/hour); the attempt refund shares the existing completion commit; no automatic retry of the same failed fingerprint",
    });
  } finally {
    coordinator.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});

it("refunds a hands-off repair without exposing it to another owner", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pr-hands-off-refund-");
  const db = StateDb.open(temp.dbPath);
  const otherDb = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const otherStore = new SqliteOverlayStore(otherDb);
  const identity = { backend: "codex", threadId: "fixture" } as const;
  const budget = { capacity: 1, refillPerMinute: 0, pauseWhenEmpty: true };
  const now = 1_000;
  const pr: PrSummary = {
    provider: "github.com", org: "example", repo: "project", number: 1,
    url: "https://github.com/example/project/pull/1", state: "failing",
    lifecycleState: "open", mergeState: "mergeable", checkState: "failing",
    headSha: "a".repeat(40),
  };
  const submitOther = vi.fn(async () => ({ status: "started" as const, turnId: "other-turn" }));
  const common = { getCurrentPr: () => pr, getBudgetConfig: () => budget, now: () => now };
  const other = new PrAutoDispatchCoordinator({
    ...common, store: otherStore, registry: { submitTurnIfIdle: submitOther },
  });
  let handsOff = false;
  let afterScheduling = false;
  const publications: Array<string | null> = [];
  const owner = new PrAutoDispatchCoordinator({
    ...common,
    store,
    handsOff: () => handsOff ? "hands-off by project policy" : undefined,
    registry: { submitTurnIfIdle: async ({ canAdmit }) => {
      handsOff = true;
      expect(await canAdmit?.()).toBe(false);
      return { status: "busy" };
    } },
    onPendingChanged: async ({ pending }) => {
      publications.push(pending?.fingerprint ?? null);
      // A second owner can still have the old forge label observation.
      if (afterScheduling && pending) {
        await other.sendPendingNow({ ...identity, fingerprint: pending.fingerprint });
      }
    },
  });
  const observe = () => owner.handleStatusSnapshot({
    pr, threadKeys: ["codex:fixture"], observedAt: now, backgroundPollingEnabled: true,
  });
  try {
    await store.setThreadPrAutoDispatchEnabled({ ...identity, enabled: true });
    const [scheduled] = await observe();
    expect(scheduled?.status).toBe("scheduled");
    const fingerprint = scheduled!.fingerprint!;
    afterScheduling = true;
    const { writes } = await measureSqliteWrites(() => owner.sendPendingNow({ ...identity, fingerprint }));
    expect(submitOther).not.toHaveBeenCalled();
    expect(publications).toEqual([fingerprint, null]);
    expect(await other.sendPendingNow({ ...identity, fingerprint })).toBe(false);
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      ...identity, prKey: "github.com/example/project#1",
    })).toBe(0);
    expect(await store.peekPrAutoDispatchBudgetStatus({ config: budget, now }))
      .toMatchObject({ availableTokens: 1, paused: false });
    expectSqliteWriteBudget({
      scenario: "pr-auto-dispatch-admission-hands-off",
      writes,
      note: "Hands-off admission: 3 commits and 61.8 KB WAL for begin, reserve, and atomic deferral plus refund (~1.48 MB/day at one rejection/hour).",
    });
    afterScheduling = false;
    handsOff = false;
    expect(await observe()).toMatchObject([{ status: "scheduled", fingerprint }]);
  } finally {
    owner.close();
    other.close();
    otherDb.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});

it("keeps repeated observations and diagnostic reads free of SQLite writes", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pr-activity-budget-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const journal = new PrActivityJournal();
  let now = 1_000;
  const pr: PrSummary = {
    provider: "github.com", org: "example", repo: "project", number: 1,
    url: "https://github.com/example/project/pull/1", state: "passing",
    lifecycleState: "open", mergeState: "conflicting", checkState: "passing",
    headSha: "a".repeat(40),
  };
  const coordinator = new PrAutoDispatchCoordinator({
    store,
    registry: { submitTurnIfIdle: async () => ({ status: "started", turnId: "fixture-turn" }) },
    getCurrentPr: () => pr,
    now: () => now,
    onActivity: (event) => journal.record(event),
  });
  const observe = () => coordinator.handleStatusSnapshot({
    pr, threadKeys: ["codex:fixture"], observedAt: now, backgroundPollingEnabled: true,
  });
  try {
    await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId: "fixture", enabled: true });
    const [scheduled] = await observe();
    expect(scheduled?.status).toBe("scheduled");
    expect(await coordinator.sendPendingNow({
      backend: "codex", threadId: "fixture", fingerprint: scheduled!.fingerprint!,
    })).toBe(true);
    expect(journal.snapshot().events.some((event) => event.message === "Repair started (attempt 1/2)")).toBe(true);
    const { writes } = await measureSqliteWrites(async () => {
      for (let check = 0; check < 100; check++) {
        now += 60_000;
        await observe();
        journal.record({ category: "check", source: "thread lookup", message: "Checked: conflict",
          threadKeys: ["codex:fixture"], prKeys: ["github.com/example/project#1"] });
        journal.snapshot();
      }
    });
    expect(writes.statements).toBe(0);
    expect(writes.rowsChanged).toBe(0);
    expect(writes.walBytes).toBe(0);
    expectSqliteWriteBudget({
      scenario: "pr-activity-unchanged-observations",
      writes,
      note: "100 unchanged conflict observations after dispatch plus activity reads: 200 read-only transaction commits, zero write statements/rows/WAL bytes; 0 MB/day additional WAL",
    });
  } finally {
    coordinator.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});
