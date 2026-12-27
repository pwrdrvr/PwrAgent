import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  type PrSummary,
  type ThreadPrAutoDispatchEventKind,
  type ThreadPrAutoDispatchPending,
} from "@pwragent/shared/contracts/navigation";
import { materializeNavigationThreads } from "@pwragent/shared/navigation-state";
import { type AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import {
  type PrAutoDispatchBudgetConfig,
  type PrAutoDispatchBudgetStatus,
} from "@pwragent/shared/contracts/settings";
import { StateDb } from "../state/state-db";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import {
  MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT,
  PR_AUTO_DISPATCH_DELAY_MS,
  PR_AUTO_DISPATCH_LEASE_MS,
  PrAutoDispatchCoordinator,
  buildPrRepositoryKey,
  buildPrAutoDispatchEvent,
  type MergeConflictDispatch,
  pullRequestMatchesRepositoryKey,
} from "../pr-status/pr-auto-dispatch";
import {
  describeHandsOffMatch,
  findHandsOffMatch,
  type ProjectForgeHandsOffRule,
} from "@pwragent/shared/project-forge-automation";
import {
  createTempStateDb,
  openInMemoryStateDb,
  removeTempStateDbDir,
} from "./sqlite-test-utils";

let stateDb: StateDb;
let store: SqliteOverlayStore;
let tempDir: string | undefined;
let clock: number;
const extraDbs: StateDb[] = [];

async function seedEnabledThread(): Promise<void> {
  await store.setThreadPrAutoDispatchEnabled({
    backend: "codex",
    threadId: "thread-1",
    enabled: true,
  });
}

/**
 * Move this test onto a real database file and return its path. Only the
 * tests that reopen the same path, or open a second connection to it, need
 * one: a second `:memory:` open is a second empty database, so those
 * assertions would hold while testing nothing. Call it before the test's own
 * setup — it restarts from the same seed `beforeEach` laid down.
 */
async function useFileStateDb(): Promise<string> {
  stateDb.close();
  const temp = createTempStateDb("pwragent-pr-auto-dispatch-");
  tempDir = temp.tempDir;
  stateDb = StateDb.open(temp.dbPath);
  store = new SqliteOverlayStore(stateDb);
  await seedEnabledThread();
  return temp.dbPath;
}

beforeEach(async () => {
  vi.useFakeTimers();
  clock = 1_000;
  tempDir = undefined;
  stateDb = openInMemoryStateDb();
  store = new SqliteOverlayStore(stateDb);
  await seedEnabledThread();
});

afterEach(() => {
  for (const db of extraDbs.splice(0)) db.close();
  stateDb.close();
  if (tempDir !== undefined) {
    removeTempStateDbDir(tempDir);
  }
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function pr(overrides: Partial<PrSummary> = {}): PrSummary {
  const headSha = overrides.headSha ?? "a".repeat(40);
  return {
    provider: "github.com",
    number: 1105,
    org: "pwrdrvr",
    repo: "PwrAgent",
    title: "Auto-fix attached PR failures",
    state: "failing",
    checkState: "failing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    headSha,
    commitShas: [headSha],
    url: "https://github.com/pwrdrvr/PwrAgent/pull/1105",
    ...overrides,
  };
}

function createHarness(options: {
  budget?: Partial<PrAutoDispatchBudgetConfig>;
  targetStore?: SqliteOverlayStore;
  busy?: boolean;
  workflow?: (input: MergeConflictDispatch) => Promise<string | null>;
  workflowEnabled?: () => boolean;
  recovery?: ConstructorParameters<typeof PrAutoDispatchCoordinator>[0]["recovery"];
  ciWorkflow?: ConstructorParameters<typeof PrAutoDispatchCoordinator>[0]["ciWorkflow"];
  gate?: boolean;
  isThreadEligible?: () => boolean;
  isThreadEligibleNow?: () => boolean;
  isCurrentWinner?: () => boolean;
  currentPr?: PrSummary;
  pauseGateWhenBudgetPaused?: boolean;
  onPendingChanged?: (pending: ThreadPrAutoDispatchPending | null) => void;
  stackHold?: () => string | undefined;
  allowsEventKind?: (kind: ThreadPrAutoDispatchEventKind) => boolean;
  handsOff?: (pr: PrSummary) => string | undefined;
  beforeAdmission?: () => void;
} = {}) {
  let busy = options.busy ?? false;
  let gate = options.gate ?? true;
  let currentPr = options.currentPr ?? pr();
  const budgetConfig: PrAutoDispatchBudgetConfig = {
    capacity: options.budget?.capacity ?? 30,
    refillPerMinute: options.budget?.refillPerMinute ?? 1,
    pauseWhenEmpty: options.budget?.pauseWhenEmpty ?? true,
  };
  let refreshedPr: PrSummary | undefined;
  const pendingUpdates: Array<ThreadPrAutoDispatchPending | null> = [];
  const budgetStatuses: PrAutoDispatchBudgetStatus[] = [];
  const onActivity = vi.fn();
  const submitTurnIfIdle = vi.fn(async (request: {
    input: AppServerTurnInputItem[];
    canAdmit?: () => Promise<boolean>;
  }) => {
    if (busy) return { status: "busy" as const };
    options.beforeAdmission?.();
    if (await request.canAdmit?.() === false) return { status: "busy" as const };
    return { status: "started" as const, turnId: "turn-auto-1" };
  });
  const coordinator = new PrAutoDispatchCoordinator({
    store: options.targetStore ?? store,
    recovery: options.recovery,
    ciWorkflow: options.ciWorkflow,
    ...(options.workflow ? {
      mergeConflictWorkflow: {
        enabled: options.workflowEnabled ?? (() => true),
        directory: async () => "/repo",
        isIdle: () => !busy,
        run: options.workflow,
      },
    } : {}),
    onActivity,
    ...(options.stackHold ? { stackHold: options.stackHold } : {}),
    registry: { submitTurnIfIdle },
    getCurrentPr: () => currentPr,
    refreshPendingPrs: async (pending) => {
      if (refreshedPr) currentPr = refreshedPr;
      return new Set(pending.map((item) => item.prKey));
    },
    isPrAttached: () => true,
    isBackgroundPollingEnabled: () => gate,
    isThreadEligible: options.isThreadEligible,
    isThreadEligibleNow: options.isThreadEligibleNow,
    isCurrentWinner: options.isCurrentWinner,
    ...(options.allowsEventKind
      ? { allowsEventKind: (_identity, kind) => options.allowsEventKind!(kind) }
      : {}),
    ...(options.handsOff
      ? { handsOff: (_identity, value) => options.handsOff!(value) }
      : {}),
    getBudgetConfig: () => budgetConfig,
    now: () => clock,
    onPendingChanged: ({ pending }) => {
      pendingUpdates.push(pending);
      options.onPendingChanged?.(pending);
    },
    onBudgetStatusChanged: (status) => {
      budgetStatuses.push(status);
      if (status.paused && options.pauseGateWhenBudgetPaused) {
        gate = false;
      }
    },
  });
  return {
    budgetConfig,
    budgetStatuses,
    onActivity,
    coordinator,
    pendingUpdates,
    setBusy: (value: boolean) => {
      busy = value;
    },
    setCurrentPr: (value: PrSummary) => {
      currentPr = value;
    },
    setGate: (value: boolean) => {
      gate = value;
    },
    setRefreshedPr: (value: PrSummary) => {
      refreshedPr = value;
    },
    submitTurnIfIdle,
  };
}

it("keeps an upper-layer failure from spending an attempt when its parent becomes unsettled", async () => {
  let held = false;
  const harness = createHarness({ stackHold: () => held ? "Held by #1104: CI running" : undefined });
  await observe(harness.coordinator, pr());
  held = true;
  await runCountdown();
  expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
  held = false;
  await observe(harness.coordinator, pr());
  await runCountdown();
  expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  expect(harness.submitTurnIfIdle.mock.calls[0]?.[0].input[0]).toMatchObject({
    text: expect.stringContaining("Automatic attempt: 1/2"),
  });
});

it("leaves an already pending repair dormant while the thread is filed away", async () => {
  let eligible = true;
  const harness = createHarness({ isThreadEligible: () => eligible });
  await observe(harness.coordinator, pr());
  eligible = false;
  await runCountdown();
  expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
  await harness.coordinator.resume(true);
  expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
  eligible = true;
  await harness.coordinator.resume(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(harness.submitTurnIfIdle).toHaveBeenCalledOnce();
  harness.coordinator.close();
});

it("rechecks the elected thread before a parked repair can submit", async () => {
  let winner = true;
  const harness = createHarness({ isCurrentWinner: () => winner });
  try {
    await observe(harness.coordinator, pr());
    winner = false;
    await runCountdown();
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
  } finally {
    harness.coordinator.close();
  }
});

it("blocks a repair when committed placement changes before final turn admission", async () => {
  let filedAway = false;
  const harness = createHarness({ isThreadEligible: () => true,
    isThreadEligibleNow: () => !filedAway, beforeAdmission: () => { filedAway = true; } });
  try {
    await observe(harness.coordinator, pr());
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledOnce();
    await expect(harness.submitTurnIfIdle.mock.results[0]?.value).resolves.toEqual({ status: "busy" });
    expect(await store.getThreadPrAutoDispatchPending({ backend: "codex", threadId: "thread-1" })).toBeDefined();
  } finally {
    harness.coordinator.close();
  }
});

it("skips the scheduling stack check if Settle commits after election", async () => {
  let active = true;
  const stackHold = vi.fn<() => string | undefined>();
  const harness = createHarness({ isThreadEligibleNow: () => active, stackHold });
  const resolve = store.resolveThreadPrAutoDispatchIncident.bind(store);
  vi.spyOn(store, "resolveThreadPrAutoDispatchIncident").mockImplementationOnce(async (params) => {
    await resolve(params);
    active = false;
  });
  try {
    expect(await observe(harness.coordinator)).toEqual([]);
    expect(stackHold).not.toHaveBeenCalled();
    expect(await store.listPendingThreadPrAutoDispatches()).toEqual([]);
  } finally {
    harness.coordinator.close();
  }
});

it("records duplicate held incidents without SQLite writes, then reads the current head", async () => {
  let held = true;
  const harness = createHarness({ stackHold: () => held ? "Held by #1104: needs restack" : undefined });
  const { writes } = await measureSqliteWrites(async () => {
    for (let poll = 0; poll < 10; poll++) {
      expect(await observe(harness.coordinator)).toMatchObject([{ status: "stack-held", stackHold: "Held by #1104: needs restack" }]);
    }
  });
  expectSqliteWriteBudget({ scenario: "stack-held-pr-incidents", writes,
    note: "Repeated held PR failures commit no claims or attempt reservations. 0 MB/day." });
  held = false;
  const passing = pr({ checkState: "passing", state: "passing", headSha: "b".repeat(40) });
  harness.setCurrentPr(passing);
  await observe(harness.coordinator, passing);
  await runCountdown();
  expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
});

it("skips stack work when a completed fingerprint is redelivered after restart", async () => {
  const dbPath = await useFileStateDb();
  const stackHold = vi.fn<() => string | undefined>().mockReturnValue(undefined);
  const beforeRestart = createHarness({ stackHold });
  expect(await observe(beforeRestart.coordinator)).toMatchObject([{ status: "scheduled" }]);
  await runCountdown();
  expect(beforeRestart.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  beforeRestart.coordinator.close();

  const reopenedDb = StateDb.open(dbPath);
  extraDbs.push(reopenedDb);
  const afterRestart = createHarness({ stackHold, targetStore: new SqliteOverlayStore(reopenedDb) });
  stackHold.mockClear().mockReturnValue("Held by a new stack operation");
  expect(await observe(afterRestart.coordinator)).toMatchObject([{ status: "duplicate" }]);
  expect(await afterRestart.coordinator.handleStatusSnapshot({
    pr: pr(), threadKeys: ["codex:thread-1"], observedAt: clock,
    backgroundPollingEnabled: true, operatorInitiated: true,
  })).toMatchObject([{ status: "duplicate" }]);
  expect(stackHold).not.toHaveBeenCalled();
  await runCountdown();
  expect(afterRestart.submitTurnIfIdle).not.toHaveBeenCalled();
  await afterRestart.coordinator.resetForOperator({ backend: "codex", threadId: "thread-1" });
  expect(await observe(afterRestart.coordinator)).toMatchObject([{ status: "stack-held" }]);
  expect(stackHold).toHaveBeenCalledTimes(1);
});

it("reads the stack at claim and queue admission and refunds a hold that arrives between them", async () => {
  let held = false;
  const stackHold = vi.fn(() => held ? "Held by a new stack operation" : undefined);
  const harness = createHarness({
    stackHold,
    beforeAdmission: () => { held = true; },
  });
  expect(await observe(harness.coordinator)).toMatchObject([{ status: "scheduled" }]);
  stackHold.mockClear();
  await runCountdown();
  expect(stackHold.mock.results.map(({ value }) => value)).toEqual([undefined, "Held by a new stack operation"]);
  const identity = { backend: "codex", threadId: "thread-1" } as const;
  expect(await store.getThreadPrAutoDispatchAttemptCount({
    ...identity, prKey: buildPullRequestStatusKey(pr()),
  })).toBe(0);
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeDefined();
  expect(harness.onActivity).toHaveBeenCalledWith(expect.objectContaining({
    message: "Held by a new stack operation",
  }));
});

it("rejects a changed PR head while the queue admission reads the stack", async () => {
  let duringAdmission = false;
  let changedHead: (() => void) | undefined;
  const harness = createHarness({
    beforeAdmission: () => { duringAdmission = true; },
    stackHold: () => {
      if (duringAdmission) changedHead?.();
      return undefined;
    },
  });
  changedHead = () => harness.setCurrentPr(pr({ headSha: "b".repeat(40) }));
  expect(await observe(harness.coordinator)).toMatchObject([{ status: "scheduled" }]);
  await runCountdown();
  expect(harness.onActivity).not.toHaveBeenCalledWith(expect.objectContaining({
    message: expect.stringContaining("Repair started"),
  }));
  expect(await store.getThreadPrAutoDispatchAttemptCount({
    backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(pr()),
  })).toBe(0);
});

it.each([
  { field: "branch", change: { baseRefName: "new-parent" } },
  { field: "tip", change: { baseSha: "c".repeat(40) } },
])("refunds a change to the PR base $field during admission and checks it on retry", async ({ change }) => {
  const original = pr({ baseRefName: "old-parent", baseSha: "b".repeat(40) });
  const retargeted = { ...original, ...change };
  let readingAdmission = false;
  let replaceObservation: (() => void) | undefined;
  let newParentHeld = true;
  const harness = createHarness({
    currentPr: original,
    beforeAdmission: () => { readingAdmission = true; },
    stackHold: () => {
      if (readingAdmission && replaceObservation) {
        replaceObservation();
        replaceObservation = undefined;
        return undefined;
      }
      return readingAdmission && newParentHeld ? "Held by the new parent" : undefined;
    },
  });
  replaceObservation = () => harness.setCurrentPr(retargeted);
  const identity = { backend: "codex", threadId: "thread-1" } as const;
  const [scheduled] = await observe(harness.coordinator, original);
  expect(scheduled?.status).toBe("scheduled");
  const request = { ...identity, fingerprint: scheduled!.fingerprint! };
  await harness.coordinator.sendPendingNow(request);
  expect(await store.getThreadPrAutoDispatchAttemptCount({
    ...identity, prKey: buildPullRequestStatusKey(original),
  })).toBe(0);
  expect(await harness.coordinator.sendPendingNow(request)).toBe(true);
  expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  newParentHeld = false;
  expect(await harness.coordinator.sendPendingNow(request)).toBe(true);
  expect(await store.getThreadPrAutoDispatchAttemptCount({
    ...identity, prKey: buildPullRequestStatusKey(original),
  })).toBe(1);
});

async function observe(
  coordinator: PrAutoDispatchCoordinator,
  currentPr = pr(),
  backgroundPollingEnabled = true,
) {
  return await coordinator.handleStatusSnapshot({
    pr: currentPr,
    threadKeys: ["codex:thread-1"],
    observedAt: clock,
    backgroundPollingEnabled,
  });
}

async function runCountdown(): Promise<void> {
  clock += PR_AUTO_DISPATCH_DELAY_MS;
  await vi.advanceTimersByTimeAsync(PR_AUTO_DISPATCH_DELAY_MS);
}

async function createReadyBudgetClaim(params: {
  targetStore: SqliteOverlayStore;
  threadId: string;
  fingerprint: string;
  prKey: string;
  ownerId: string;
}): Promise<void> {
  const pending: ThreadPrAutoDispatchPending = {
    createdAt: clock,
    eventKinds: ["ci-failure"],
    fingerprint: params.fingerprint,
    headSha: "a".repeat(40),
    prKey: params.prKey,
    prNumber: 1,
    prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/1",
    scheduledAt: clock,
  };
  await params.targetStore.scheduleThreadPrAutoDispatch({
    backend: "codex",
    threadId: params.threadId,
    pending,
    prompt: "Repair the pull request.",
    maxAttempts: MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT,
  });
  await params.targetStore.beginThreadPrAutoDispatch({
    backend: "codex",
    fingerprint: params.fingerprint,
    leaseExpiresAt: clock + PR_AUTO_DISPATCH_LEASE_MS,
    maxAttempts: MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT,
    now: clock,
    ownerId: params.ownerId,
    threadId: params.threadId,
  });
}

describe("PrAutoDispatchCoordinator", () => {
  it("does not rearm completed duplicate claims on unchanged polls", async () => {
    const { coordinator, submitTurnIfIdle } = createHarness();
    await observe(coordinator);
    await runCountdown();
    expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
    const timers = vi.getTimerCount();

    for (let poll = 0; poll < 3; poll += 1) {
      expect(await observe(coordinator)).toEqual([
        expect.objectContaining({ status: "duplicate" }),
      ]);
      expect(vi.getTimerCount()).toBe(timers);
    }
    expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("keeps automatically discovered fork contributions eligible only in their source workspace", () => {
    const contribution = pr({
      org: "upstream", repo: "project",
      url: "https://github.com/upstream/project/pull/38",
      sourceRepository: { provider: "github.com", org: "contributor", repo: "project" },
    });
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/contributor/project")).toBe(true);
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/unrelated/project")).toBe(false);
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/upstream/project")).toBe(false);
  });

  it("admits explicitly attached fork contributions in their source or destination workspace", () => {
    const contribution = pr({
      org: "Upstream", repo: "Project",
      url: "https://github.com/Upstream/Project/pull/38",
      sourceRepository: { provider: "github.com", org: "contributor", repo: "project" },
      explicitlyAttached: true,
    });
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/contributor/project")).toBe(true);
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/upstream/project")).toBe(true);
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/unrelated/project")).toBe(false);
    expect(pullRequestMatchesRepositoryKey(contribution, "gitlab.com/upstream/project")).toBe(false);
    expect(pullRequestMatchesRepositoryKey(contribution, undefined)).toBe(false);
  });

  it("treats PRs from secondary repositories as informational", () => {
    const primaryRepoKey = buildPrRepositoryKey(
      "github.com",
      "pwrdrvr",
      "PwrAgent",
    );

    expect(pullRequestMatchesRepositoryKey(pr(), primaryRepoKey)).toBe(true);
    expect(pullRequestMatchesRepositoryKey(pr({
      org: "pwrdrvr",
      repo: "docs.pwragent.ai",
    }), primaryRepoKey)).toBe(false);
    expect(pullRequestMatchesRepositoryKey(pr(), undefined)).toBe(false);
  });

  it("allows an explicit fork contribution in its destination workspace only", () => {
    const contribution = pr({
      org: "upstream", repo: "project",
      url: "https://github.com/upstream/project/pull/38",
      sourceRepository: { provider: "github.com", org: "contributor", repo: "project" },
      explicitlyAttached: true,
    });
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/upstream/project")).toBe(true);
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/contributor/project")).toBe(true);
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/unrelated/project")).toBe(false);
    expect(pullRequestMatchesRepositoryKey(contribution, "github.com/upstream/other-project")).toBe(false);
    expect(pullRequestMatchesRepositoryKey(contribution, "github.example.com/upstream/project")).toBe(false);
    expect(pullRequestMatchesRepositoryKey(contribution, undefined)).toBe(false);
    expect(pullRequestMatchesRepositoryKey({ ...contribution, explicitlyAttached: undefined }, "github.com/upstream/project")).toBe(false);
    // A legacy source identity must not override the destination URL.
    expect(pullRequestMatchesRepositoryKey({ ...contribution, org: "contributor" }, "github.com/upstream/project")).toBe(true);
  });

  it("reads only the selected thread's PR elections and hydrates each owner once", async () => {
    const first = buildPullRequestStatusKey(pr());
    const second = buildPullRequestStatusKey(pr({ number: 1106, url: "https://github.com/pwrdrvr/PwrAgent/pull/1106" }));
    await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId: "owner", enabled: true });
    await store.syncThreadPrAutoDispatchCandidates({ backend: "codex", threadId: "owner", prKeys: [first, second], now: 1 });
    await store.syncThreadPrAutoDispatchCandidates({ backend: "codex", threadId: "thread-1", prKeys: [first, second], now: 2 });
    for (let i = 0; i < 100; i += 1) {
      const threadId = `unrelated-${i}`;
      await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId, enabled: true });
      await store.syncThreadPrAutoDispatchCandidates({ backend: "codex", threadId, prKeys: [`unrelated-pr-${i}`], now: i });
      await store.syncThreadPrAutoDispatchCandidates({ backend: "codex", threadId, prKeys: [`unrelated-pr-${i}`, first, second], now: i + 5 });
    }
    const prepare = vi.spyOn(stateDb.raw, "prepare");
    const selected = await store.listPrAutoDispatchCandidates({ backend: "codex", threadId: "thread-1" });
    expect(selected.map((candidate) => [candidate.prKey, candidate.threadId])).toEqual([
      [first, "owner"], [first, "thread-1"], [second, "owner"], [second, "thread-1"],
    ]);
    expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT payload FROM threads WHERE thread_id = ?")).toHaveLength(2);
    prepare.mockRestore();
    expect(await store.listPrAutoDispatchCandidates({ backend: "claude", threadId: "thread-1" })).toEqual([]);
  });

  it("elects the oldest enabled primary attachment and reorders after detach", async () => {
    const dbPath = await useFileStateDb();
    const prKey = buildPullRequestStatusKey(pr());
    await store.setThreadPrAutoDispatchEnabled({
      backend: "codex",
      threadId: "thread-2",
      enabled: true,
    });
    await store.syncThreadPrAutoDispatchCandidates({
      backend: "codex",
      threadId: "thread-1",
      prKeys: [prKey],
      now: clock,
    });
    // The sync reports its changed rows, so windows can re-list Auto-fix.
    await expect(store.syncThreadPrAutoDispatchCandidates({
      backend: "codex",
      threadId: "thread-2",
      prKeys: [prKey],
      now: clock + 1,
    })).resolves.toEqual([{ backend: "codex", threadId: "thread-2", prKey }]);
    await expect(store.syncThreadPrAutoDispatchCandidates({
      backend: "codex",
      threadId: "thread-2",
      prKeys: [prKey],
      now: clock + 1,
    })).resolves.toEqual([]);

    expect(await store.getPrAutoDispatchCandidateWinner({ prKey })).toMatchObject({
      threadId: "thread-1",
    });

    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);
    expect(await store.getPrAutoDispatchCandidateWinner({ prKey })).toMatchObject({
      threadId: "thread-1",
    });

    await expect(store.syncThreadPrAutoDispatchCandidates({
      backend: "codex",
      threadId: "thread-1",
      prKeys: [],
      now: clock + 2,
    })).resolves.toEqual([{ backend: "codex", threadId: "thread-1", prKey }]);
    expect(await store.getPrAutoDispatchCandidateWinner({ prKey })).toMatchObject({
      threadId: "thread-2",
    });

    await store.syncThreadPrAutoDispatchCandidates({
      backend: "codex",
      threadId: "thread-1",
      prKeys: [prKey],
      now: clock + 3,
    });
    expect(await store.getPrAutoDispatchCandidateWinner({ prKey })).toMatchObject({
      threadId: "thread-2",
    });
  });

  it("leaves a locked thread out of the election, and an unlock rejoins behind the new owner", async () => {
    const prKey = buildPullRequestStatusKey(pr());
    await store.setThreadPrAutoDispatchEnabled({
      backend: "codex",
      threadId: "thread-2",
      enabled: true,
    });
    for (const [threadId, now] of [["thread-1", clock], ["thread-2", clock + 1]] as const) {
      await store.syncThreadPrAutoDispatchCandidates({ backend: "codex", threadId, prKeys: [prKey], now });
    }
    expect(await store.getPrAutoDispatchCandidateWinner({ prKey })).toMatchObject({ threadId: "thread-1" });

    await store.setThreadLock({
      backend: "codex",
      threadId: "thread-1",
      lock: { lockedAt: clock + 2, source: "operator" },
    });
    // The older thread's row has not been resynced yet; the lock alone hands
    // the PR on.
    expect(await store.getPrAutoDispatchCandidateWinner({ prKey })).toMatchObject({ threadId: "thread-2" });
    expect((await store.listPrAutoDispatchCandidates()).map((candidate) => candidate.threadId))
      .toEqual(["thread-2"]);
    await expect(store.syncThreadPrAutoDispatchCandidates({
      backend: "codex",
      threadId: "thread-1",
      prKeys: [prKey],
      now: clock + 2,
    })).resolves.toEqual([{ backend: "codex", threadId: "thread-1", prKey }]);

    await store.setThreadLock({ backend: "codex", threadId: "thread-1", lock: undefined });
    await expect(store.syncThreadPrAutoDispatchCandidates({
      backend: "codex",
      threadId: "thread-1",
      prKeys: [prKey],
      now: clock + 3,
    })).resolves.toEqual([{ backend: "codex", threadId: "thread-1", prKey }]);
    expect(await store.getPrAutoDispatchCandidateWinner({ prKey })).toMatchObject({ threadId: "thread-2" });
  });

  it("creates only one durable repair claim when the same PR reaches many threads", async () => {
    await store.setThreadPrAutoDispatchEnabled({
      backend: "codex",
      threadId: "thread-2",
      enabled: true,
    });
    const harness = createHarness();

    const outcomes = await harness.coordinator.handleStatusSnapshot({
      pr: pr(),
      threadKeys: ["codex:thread-1", "codex:thread-2"],
      observedAt: clock,
      backgroundPollingEnabled: true,
    });

    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "scheduled",
      "duplicate",
    ]);
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("keeps the saved preference but schedules nothing while the global gate is off", async () => {
    const harness = createHarness({ gate: false });
    const outcomes = await observe(harness.coordinator, pr(), false);

    expect(outcomes).toEqual([
      { threadKey: "codex:thread-1", status: "gate-off" },
    ]);
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(
      (await store.getThreadOverlayState({
        backend: "codex",
        threadId: "thread-1",
      }))?.prAutoDispatchEnabled,
    ).toBe(true);
  });

  it("schedules the current failed PR immediately and exposes a 30-second on-deck item", async () => {
    const harness = createHarness();
    const outcomes = await observe(harness.coordinator);

    expect(outcomes[0]).toMatchObject({ status: "scheduled" });
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    const overlay = await store.getThreadOverlayState({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(overlay?.prAutoDispatchPending).toMatchObject({
      prNumber: 1105,
      eventKinds: ["ci-failure"],
      scheduledAt: clock + PR_AUTO_DISPATCH_DELAY_MS,
    });
    const thread = materializeNavigationThreads({
      firstSnapshot: true,
      overlayByThreadKey: { "codex:thread-1": overlay },
      previousKnownThreadKeys: [],
      threads: [{
        id: "thread-1",
        title: "Fix CI",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
      }],
    })[0];
    expect(thread?.prAutoDispatchPending?.scheduledAt).toBe(
      clock + PR_AUTO_DISPATCH_DELAY_MS,
    );
  });

  it("waits for all checks to finish before scheduling a CI repair", async () => {
    const harness = createHarness();
    const partiallyFailed = pr({ checksStillRunning: true });
    harness.setCurrentPr(partiallyFailed);

    expect((await observe(harness.coordinator, partiallyFailed))[0]?.status).toBe(
      "not-actionable",
    );
    expect(await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    })).toBeUndefined();

    const finishedFailing = pr({ checksStillRunning: false });
    harness.setCurrentPr(finishedFailing);
    expect((await observe(harness.coordinator, finishedFailing))[0]?.status).toBe(
      "scheduled",
    );
  });

  it("still schedules merge-conflict repair while checks are running", async () => {
    const harness = createHarness();
    const conflicting = pr({
      checkState: "pending",
      checksStillRunning: true,
      mergeState: "conflicting",
      state: "pending",
    });
    harness.setCurrentPr(conflicting);

    expect((await observe(harness.coordinator, conflicting))[0]?.status).toBe(
      "scheduled",
    );
    expect((await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    }))?.pending.eventKinds).toEqual(["merge-conflict"]);
  });

  it("does not schedule terminal PRs and cancels a pending repair when one closes", async () => {
    const harness = createHarness();
    expect((await observe(
      harness.coordinator,
      pr({ lifecycleState: "merged" }),
    ))[0]?.status).toBe("not-actionable");
    expect(await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    })).toBeUndefined();

    await observe(harness.coordinator);
    const closed = pr({ lifecycleState: "closed" });
    harness.setCurrentPr(closed);
    expect((await observe(harness.coordinator, closed))[0]?.status).toBe(
      "not-actionable",
    );
    expect(await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    })).toBeUndefined();
    await runCountdown();
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
  });

  it("dispatches only after the countdown and includes structured PR context", async () => {
    const failedCheckUrl =
      "https://github.com/pwrdrvr/PwrAgent/actions/runs/123";
    const failedPr = pr({ failedCheckUrl });
    const harness = createHarness({ currentPr: failedPr });
    await observe(harness.coordinator, failedPr);

    await vi.advanceTimersByTimeAsync(PR_AUTO_DISPATCH_DELAY_MS - 1);
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    clock += PR_AUTO_DISPATCH_DELAY_MS;
    await vi.advanceTimersByTimeAsync(1);

    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect(harness.submitTurnIfIdle.mock.calls[0]?.[0].input[0]).toEqual(
      expect.objectContaining({
        type: "text",
        text: expect.stringMatching(
          new RegExp([
            "You are the Auto-fix PR repair turn",
            "No separate agent or repair turn is handling it",
            "A status-tool result and prAutomation.autoFixActive alone never start a repair turn",
            "Do not fix anything else from prior conversation context",
            "review findings the user did not ask this turn to address",
            `- Head SHA: ${"a".repeat(40)}`,
            "commit it, and push it to the attached PR branch",
            "Do not merely report the failure and end the turn",
          ].join("[\\s\\S]+")),
        ),
      }),
    );
    expect(harness.submitTurnIfIdle.mock.calls[0]?.[0]).toMatchObject({
      messageOrigin: {
        kind: "pwragent",
        prAutomation: {
          kind: "auto-fix",
          prNumber: 1105,
          failedCheckUrl,
          eventKinds: ["ci-failure"],
        },
      },
    });
    expect(
      await store.getThreadPrAutoDispatchPending({
        backend: "codex",
        threadId: "thread-1",
      }),
    ).toBeUndefined();
  });

  it("sends a scheduled repair immediately when the operator chooses Send now", async () => {
    const harness = createHarness();
    await observe(harness.coordinator);
    const pending = await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    });

    expect(await harness.coordinator.sendPendingNow({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: pending!.pending.fingerprint,
    })).toBe(true);
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);

    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("does not let Send now bypass the global polling gate", async () => {
    const harness = createHarness();
    await observe(harness.coordinator);
    const pending = await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    });
    harness.setGate(false);

    expect(await harness.coordinator.sendPendingNow({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: pending!.pending.fingerprint,
    })).toBe(false);
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    })).toBeDefined();
  });

  it("spends zero stack reads or SQLite writes on cancelled background redelivery after restart", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const dbPath = await useFileStateDb();
    const beforeRestart = createHarness();
    const [scheduled] = await observe(beforeRestart.coordinator);
    expect(scheduled?.status).toBe("scheduled");
    const identity = { backend: "codex", threadId: "thread-1" } as const;
    expect(await beforeRestart.coordinator.cancelPending({
      ...identity, fingerprint: scheduled!.fingerprint!,
    })).toBe(true);
    beforeRestart.coordinator.close();

    const reopenedDb = StateDb.open(dbPath);
    extraDbs.push(reopenedDb);
    const reopenedStore = new SqliteOverlayStore(reopenedDb);
    const scheduleClaim = vi.spyOn(reopenedStore, "scheduleThreadPrAutoDispatch");
    const beginClaim = vi.spyOn(reopenedStore, "beginThreadPrAutoDispatch");
    const stackHold = vi.fn<() => string | undefined>().mockReturnValue(undefined);
    const harness = createHarness({ stackHold, targetStore: reopenedStore });
    const { writes } = await measureSqliteWrites(async () => {
      for (let poll = 0; poll < 10; poll++) {
        expect(await observe(harness.coordinator)).toMatchObject([{ status: "duplicate" }]);
      }
      await runCountdown();
    });
    expect(stackHold).not.toHaveBeenCalled();
    expect(scheduleClaim).not.toHaveBeenCalled();
    expect(beginClaim).not.toHaveBeenCalled();
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(await reopenedStore.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
    expectSqliteWriteBudget({ scenario: "cancelled-pr-auto-fix-redelivery", writes,
      note: "Ten background observations of a cancelled fingerprint after owner restart commit no writes. 0 MB/day." });

    const operatorCheck = () => harness.coordinator.handleStatusSnapshot({
      pr: pr(), threadKeys: ["codex:thread-1"], observedAt: clock,
      backgroundPollingEnabled: true, operatorInitiated: true,
    });
    stackHold.mockReturnValue("Held by a new stack operation");
    expect(await operatorCheck()).toMatchObject([{ status: "stack-held" }]);
    expect(stackHold).toHaveBeenCalledTimes(1);
    expect(scheduleClaim).not.toHaveBeenCalled();

    stackHold.mockClear().mockReturnValue(undefined);
    expect(await operatorCheck()).toMatchObject([{ status: "scheduled" }]);
    expect(stackHold).toHaveBeenCalledTimes(1);
    expect(scheduleClaim).toHaveBeenCalledTimes(1);

    stackHold.mockClear();
    expect(await observe(harness.coordinator)).toMatchObject([{ status: "pending" }]);
    expect(stackHold).toHaveBeenCalledTimes(1);

    stackHold.mockClear();
    await runCountdown();
    expect(stackHold).toHaveBeenCalledTimes(2);
    expect(beginClaim).toHaveBeenCalledTimes(1);
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("treats toggling back on as an explicit retry with a fresh attempt budget", async () => {
    const harness = createHarness();
    await observe(harness.coordinator);
    const firstPending = await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    });
    await harness.coordinator.sendPendingNow({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: firstPending!.pending.fingerprint,
    });

    expect((await observe(harness.coordinator))[0]?.status).toBe("duplicate");
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey: buildPullRequestStatusKey(pr()),
    })).toBe(1);

    expect(await harness.coordinator.resetForOperator({
      backend: "codex",
      threadId: "thread-1",
    })).toBe(true);
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey: buildPullRequestStatusKey(pr()),
    })).toBe(0);

    const reenabled = await harness.coordinator.handleStatusSnapshot({
      pr: pr(),
      threadKeys: ["codex:thread-1"],
      observedAt: clock,
      backgroundPollingEnabled: true,
      operatorInitiated: true,
    });
    expect(reenabled[0]?.status).toBe("scheduled");
    const retryPending = await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    });
    await harness.coordinator.sendPendingNow({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: retryPending!.pending.fingerprint,
    });

    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(2);
    expect(harness.submitTurnIfIdle.mock.calls[1]?.[0].input[0]).toEqual(
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("Automatic attempt: 1/2"),
      }),
    );
  });

  it("survives restart without replaying or losing a pending repair", async () => {
    const dbPath = await useFileStateDb();
    const first = createHarness();
    await observe(first.coordinator);
    first.coordinator.close();

    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);
    const afterRestart = createHarness();
    await afterRestart.coordinator.resume();
    expect((await observe(afterRestart.coordinator))[0]?.status).toBe("pending");

    await runCountdown();
    expect(afterRestart.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect((await observe(afterRestart.coordinator))[0]?.status).toBe("duplicate");
  });

  it("waits for provider refresh before resuming an overdue paused repair", async () => {
    const harness = createHarness();
    await observe(harness.coordinator);
    harness.coordinator.pause();
    harness.setGate(false);
    clock += PR_AUTO_DISPATCH_DELAY_MS;
    await vi.advanceTimersByTimeAsync(PR_AUTO_DISPATCH_DELAY_MS);
    harness.setRefreshedPr(pr({
      state: "passing",
      checkState: "passing",
    }));
    harness.setGate(true);

    await harness.coordinator.resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    })).toBeUndefined();
  });

  it("reclaims an orphaned dispatch lease after restart without double-spending", async () => {
    const dbPath = await useFileStateDb();
    const first = createHarness();
    await observe(first.coordinator);
    first.coordinator.close();
    const pending = await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(await store.beginThreadPrAutoDispatch({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: pending!.pending.fingerprint,
      leaseExpiresAt: clock + PR_AUTO_DISPATCH_LEASE_MS,
      maxAttempts: MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT,
      now: clock,
      ownerId: "dead-process",
    })).toMatchObject({ status: "ready", attemptCount: 1 });

    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);
    const afterRestart = createHarness();
    await afterRestart.coordinator.resume();

    clock += PR_AUTO_DISPATCH_LEASE_MS - 1;
    await vi.advanceTimersByTimeAsync(PR_AUTO_DISPATCH_LEASE_MS - 1);
    expect(afterRestart.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey: buildPullRequestStatusKey(pr()),
    })).toBe(1);

    clock += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect((await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    }))?.pending.scheduledAt).toBe(clock + PR_AUTO_DISPATCH_DELAY_MS);
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey: buildPullRequestStatusKey(pr()),
    })).toBe(0);

    await runCountdown();
    expect(afterRestart.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("atomically rejects busy submission and restores the countdown without spending an attempt", async () => {
    const harness = createHarness({ busy: true });
    await observe(harness.coordinator);
    await runCountdown();

    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey: buildPullRequestStatusKey(pr()),
    })).toBe(0);
    expect((await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    }))?.pending.scheduledAt).toBe(clock + PR_AUTO_DISPATCH_DELAY_MS);

    harness.setBusy(false);
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(2);
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey: buildPullRequestStatusKey(pr()),
    })).toBe(1);
  });

  it("does not exhaust incident attempts when submissions fail across PR snapshots", async () => {
    const harness = createHarness({ budget: { capacity: 1, refillPerMinute: 0 } });
    harness.submitTurnIfIdle.mockRejectedValue(new Error("Backend disconnected before turn start"));
    for (const head of ["a", "b", "c"]) {
      const currentPr = pr({ headSha: head.repeat(40) });
      harness.setCurrentPr(currentPr);
      expect((await observe(harness.coordinator, currentPr))[0]?.status).toBe("scheduled");
      await runCountdown();
    }

    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(3);
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(pr()),
    })).toBe(0);
    expect(await store.getPrAutoDispatchBudgetStatus({ config: harness.budgetConfig, now: clock }))
      .toMatchObject({ availableTokens: 1, paused: false });
    expect(harness.onActivity).not.toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("Repair started"),
    }));

    harness.submitTurnIfIdle.mockResolvedValue({ status: "started", turnId: "accepted-repair" });
    const nextPr = pr({ headSha: "d".repeat(40) });
    harness.setCurrentPr(nextPr);
    expect((await observe(harness.coordinator, nextPr))[0]?.status).toBe("scheduled");
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenLastCalledWith(expect.objectContaining({
      input: [{ type: "text", text: expect.stringContaining("Automatic attempt: 1/2") }],
    }));
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(pr()),
    })).toBe(1);
  });

  it("skips stack work for a rejected fingerprint until an explicit retry or a changed head", async () => {
    const stackHold = vi.fn<() => string | undefined>();
    const harness = createHarness({ stackHold });
    harness.submitTurnIfIdle.mockRejectedValueOnce(new Error("Backend disconnected before turn start"));
    await observe(harness.coordinator);
    await runCountdown();
    stackHold.mockClear();
    const schedule = vi.spyOn(store, "scheduleThreadPrAutoDispatch");
    // The durable failure already decides the background outcome. The same
    // PR-wide fingerprint must also be a duplicate after election moves.
    await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId: "alternate", enabled: true });
    expect((await observe(harness.coordinator))[0]?.status).toBe("duplicate");
    expect(await harness.coordinator.handleStatusSnapshot({
      pr: pr(), threadKeys: ["codex:alternate"], observedAt: clock,
      backgroundPollingEnabled: true,
    })).toMatchObject([{ status: "duplicate" }]);
    expect(stackHold).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();

    const operatorCheck = () => harness.coordinator.handleStatusSnapshot({
      pr: pr(), threadKeys: ["codex:thread-1"], observedAt: clock,
      backgroundPollingEnabled: true, operatorInitiated: true,
    });
    stackHold.mockReturnValue("New stack operation");
    expect(await operatorCheck()).toMatchObject([{ status: "stack-held" }]);
    expect(await observe(harness.coordinator, pr({ headSha: "d".repeat(40) })))
      .toMatchObject([{ status: "stack-held" }]);
    expect(schedule).not.toHaveBeenCalled();
    stackHold.mockReturnValue(undefined);
    expect(await operatorCheck()).toMatchObject([{ status: "scheduled" }]);
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(2);
    expect(harness.submitTurnIfIdle).toHaveBeenLastCalledWith(expect.objectContaining({
      input: [{ type: "text", text: expect.stringContaining("Automatic attempt: 1/2") }],
    }));
  });

  it("reports an in-flight claim as pending while its last attempt may still be refunded", async () => {
    const harness = createHarness();
    await observe(harness.coordinator);
    await runCountdown();

    const secondPr = pr({ headSha: "b".repeat(40) });
    harness.setCurrentPr(secondPr);
    const [second] = await observe(harness.coordinator, secondPr);
    let rejectBusy!: () => void;
    harness.submitTurnIfIdle.mockImplementationOnce(() => new Promise((resolve) => {
      rejectBusy = () => resolve({ status: "busy" });
    }));
    const submission = harness.coordinator.sendPendingNow({
      backend: "codex", threadId: "thread-1", fingerprint: second!.fingerprint!,
    });
    await vi.waitFor(() => expect(rejectBusy).toBeTypeOf("function"));
    const thirdPr = pr({ headSha: "c".repeat(40) });
    harness.setCurrentPr(thirdPr);
    expect((await observe(harness.coordinator, thirdPr))[0]?.status).toBe("pending");
    rejectBusy();
    await submission;
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(pr()),
    })).toBe(1);
    expect((await observe(harness.coordinator, thirdPr))[0]?.status).toBe("scheduled");
    await runCountdown();
    expect(harness.onActivity).toHaveBeenCalledWith(expect.objectContaining({
      message: "Repair started (attempt 2/2)",
    }));
  });

  it("keeps an accepted turn spent when publishing its completed countdown fails", async () => {
    const harness = createHarness({
      budget: { capacity: 1, refillPerMinute: 0 },
      onPendingChanged: (pending) => {
        if (!pending) throw new Error("Window notification failed");
      },
    });
    const [scheduled] = await observe(harness.coordinator);
    await expect(harness.coordinator.sendPendingNow({
      backend: "codex", threadId: "thread-1", fingerprint: scheduled!.fingerprint!,
    })).rejects.toThrow("Window notification failed");
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(pr()),
    })).toBe(1);
    expect(await store.getPrAutoDispatchBudgetStatus({ config: harness.budgetConfig, now: clock }))
      .toMatchObject({ availableTokens: 0, paused: true });
    expect(harness.onActivity).not.toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("Repair submission failed"),
    }));
    expect((await observe(harness.coordinator))[0]?.status).toBe("duplicate");
  });

  it("refunds a failed attempt exactly once and only for its dispatch owner", async () => {
    await createReadyBudgetClaim({
      targetStore: store, threadId: "thread-1", fingerprint: "failed-claim",
      prKey: buildPullRequestStatusKey(pr()), ownerId: "claim-owner",
    });
    const harness = createHarness();
    await store.reserveThreadPrAutoDispatchBudget({
      backend: "codex", threadId: "thread-1", fingerprint: "failed-claim",
      ownerId: "claim-owner", config: harness.budgetConfig, now: clock,
    });
    const finish = (ownerId: string) => store.finishThreadPrAutoDispatch({
      backend: "codex", threadId: "thread-1", fingerprint: "failed-claim", ownerId,
      budgetConfig: harness.budgetConfig, now: clock, status: "failed", refundBudgetReservation: true,
    });
    const attemptCount = () => store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(pr()),
    });
    expect(await finish("another-instance")).toBeUndefined();
    expect(await attemptCount()).toBe(1);
    expect(await finish("claim-owner")).toMatchObject({ budget: { availableTokens: 30 } });
    expect(await attemptCount()).toBe(0);
    expect(await finish("claim-owner")).toBeUndefined();
    expect(await attemptCount()).toBe(0);
  });

  it("drops a repair for a locked thread without spending an attempt or submitting", async () => {
    const harness = createHarness();
    await observe(harness.coordinator);
    await store.setThreadLock({
      backend: "codex",
      threadId: "thread-1",
      lock: { note: "Worktree handed to another agent", lockedAt: clock, source: "operator" },
    });
    await runCountdown();

    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey: buildPullRequestStatusKey(pr()),
    })).toBe(0);
    expect(await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    })).toBeUndefined();
  });

  it("refunds repeated busy retries even with only one repair token", async () => {
    const harness = createHarness({ busy: true, budget: { capacity: 1, refillPerMinute: 0 } });
    await observe(harness.coordinator);
    for (let retry = 0; retry < 8; retry++) {
      await runCountdown();
      expect(await store.getPrAutoDispatchBudgetStatus({ config: harness.budgetConfig, now: clock }))
        .toMatchObject({ availableTokens: 1, paused: false });
    }
    expect(harness.onActivity.mock.calls.filter(([event]) => event.delta === -1)).toHaveLength(8);
    expect(harness.onActivity.mock.calls.filter(([event]) => event.delta === 1)).toHaveLength(8);
    harness.setBusy(false);
    await runCountdown();
    expect(await store.getThreadPrAutoDispatchAttemptCount({ backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(pr()) })).toBe(1);
    expect(harness.onActivity).toHaveBeenCalledWith(expect.objectContaining({ message: "Repair started (attempt 1/2)" }));
  });

  it("uses the profile budget capacity, refills it over time, and leaves an unchanged blocked fingerprint terminal", async () => {
    const harness = createHarness({
      budget: {
        capacity: 1,
        pauseWhenEmpty: false,
        refillPerMinute: 1,
      },
    });
    const first = pr({ headSha: "a".repeat(40) });
    harness.setCurrentPr(first);
    await observe(harness.coordinator, first);
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect(await store.getPrAutoDispatchBudgetStatus({
      config: harness.budgetConfig,
      now: clock,
    })).toMatchObject({ availableTokens: 0, paused: false });

    const blocked = pr({ headSha: "b".repeat(40) });
    harness.setCurrentPr(blocked);
    await observe(harness.coordinator, blocked);
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);

    // A later observation of the same condition must not become an implicit
    // retry just because capacity has refilled.
    clock += 60_000;
    expect((await observe(harness.coordinator, blocked))[0]?.status).toBe(
      "duplicate",
    );
    await vi.advanceTimersByTimeAsync(PR_AUTO_DISPATCH_DELAY_MS);
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);

    const refilled = pr({ headSha: "c".repeat(40) });
    harness.setCurrentPr(refilled);
    await observe(harness.coordinator, refilled);
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(2);
  });

  it("serializes budget consumption across app instances", async () => {
    const dbPath = await useFileStateDb();
    const secondDb = StateDb.open(dbPath);
    extraDbs.push(secondDb);
    const secondStore = new SqliteOverlayStore(secondDb);
    await store.setThreadPrAutoDispatchEnabled({
      backend: "codex",
      threadId: "thread-2",
      enabled: true,
    });
    await createReadyBudgetClaim({
      targetStore: store,
      threadId: "thread-1",
      fingerprint: "budget-claim-one",
      prKey: "github.com/pwrdrvr/PwrAgent#1",
      ownerId: "instance-one",
    });
    await createReadyBudgetClaim({
      targetStore: secondStore,
      threadId: "thread-2",
      fingerprint: "budget-claim-two",
      prKey: "github.com/pwrdrvr/PwrAgent#2",
      ownerId: "instance-two",
    });
    const config: PrAutoDispatchBudgetConfig = {
      capacity: 1,
      pauseWhenEmpty: false,
      refillPerMinute: 1,
    };

    const [first, second] = await Promise.all([
      Promise.resolve().then(async () =>
        await store.reserveThreadPrAutoDispatchBudget({
          backend: "codex",
          config,
          fingerprint: "budget-claim-one",
          now: clock,
          ownerId: "instance-one",
          threadId: "thread-1",
        })),
      Promise.resolve().then(async () =>
        await secondStore.reserveThreadPrAutoDispatchBudget({
          backend: "codex",
          config,
          fingerprint: "budget-claim-two",
          now: clock,
          ownerId: "instance-two",
          threadId: "thread-2",
        })),
    ]);

    expect([first.status, second.status].sort()).toEqual(["empty", "reserved"]);
    expect(await store.getPrAutoDispatchBudgetStatus({ config, now: clock })).toMatchObject({
      availableTokens: 0,
      paused: false,
    });
  });

  it("pauses automatic repair globally when an accepted dispatch exhausts the profile budget", async () => {
    const dbPath = await useFileStateDb();
    const harness = createHarness({
      budget: { capacity: 1, pauseWhenEmpty: true, refillPerMinute: 1 },
      pauseGateWhenBudgetPaused: true,
    });
    await observe(harness.coordinator);
    await runCountdown();

    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect(harness.budgetStatuses.at(-1)).toMatchObject({
      availableTokens: 0,
      paused: true,
    });
    expect(await store.getPrAutoDispatchBudgetStatus({
      config: harness.budgetConfig,
      now: clock,
    })).toMatchObject({ paused: true });
    expect((await store.getThreadOverlayState({
      backend: "codex",
      threadId: "thread-1",
    }))?.prAutoDispatchEnabled).toBe(true);

    const second = pr({ headSha: "b".repeat(40) });
    harness.setCurrentPr(second);
    expect(await observe(harness.coordinator, second, false)).toEqual([
      { threadKey: "codex:thread-1", status: "gate-off" },
    ]);

    harness.coordinator.close();
    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);
    expect(await store.getPrAutoDispatchBudgetStatus({
      config: harness.budgetConfig,
      now: clock,
    })).toMatchObject({ paused: true });
  });

  it("resumes the durable safety stop without replenishing the budget", async () => {
    const config: PrAutoDispatchBudgetConfig = {
      capacity: 1,
      pauseWhenEmpty: true,
      refillPerMinute: 1,
    };
    const harness = createHarness({ budget: config });
    await observe(harness.coordinator);
    await runCountdown();
    expect(await store.getPrAutoDispatchBudgetStatus({ config, now: clock })).toMatchObject({
      availableTokens: 0,
      paused: true,
    });

    expect(await store.resumePrAutoDispatchBudget({ config, now: clock })).toMatchObject({
      availableTokens: 0,
      paused: false,
    });

    const next = pr({ headSha: "b".repeat(40) });
    harness.setCurrentPr(next);
    await observe(harness.coordinator, next);
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect(await store.getPrAutoDispatchBudgetStatus({ config, now: clock })).toMatchObject({
      availableTokens: 0,
      paused: true,
    });
  });

  it("does not reset the finite incident budget while a repair head is pending", async () => {
    const harness = createHarness();
    const heads = ["a", "b", "c", "d"].map((value) => value.repeat(40));

    harness.setCurrentPr(pr({ headSha: heads[0] }));
    await observe(harness.coordinator, pr({ headSha: heads[0] }));
    await runCountdown();

    const pendingB = pr({
      headSha: heads[1],
      state: "pending",
      checkState: "pending",
    });
    harness.setCurrentPr(pendingB);
    await observe(harness.coordinator, pendingB);
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey: buildPullRequestStatusKey(pr()),
    })).toBe(1);

    const failingB = pr({ headSha: heads[1] });
    harness.setCurrentPr(failingB);
    await observe(harness.coordinator, failingB);
    await runCountdown();

    const pendingC = pr({
      headSha: heads[2],
      state: "pending",
      checkState: "pending",
    });
    harness.setCurrentPr(pendingC);
    await observe(harness.coordinator, pendingC);
    const failingC = pr({ headSha: heads[2] });
    harness.setCurrentPr(failingC);
    expect((await observe(harness.coordinator, failingC))[0]?.status).toBe(
      "attempt-limit",
    );
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(
      MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT,
    );

    const passingC = pr({
      headSha: heads[2],
      state: "passing",
      checkState: "passing",
    });
    harness.setCurrentPr(passingC);
    await observe(harness.coordinator, passingC);
    const failingD = pr({ headSha: heads[3] });
    harness.setCurrentPr(failingD);
    expect((await observe(harness.coordinator, failingD))[0]?.status).toBe(
      "scheduled",
    );
  });

  it("gives a merge conflict its own attempts after CI repairs run out", async () => {
    const harness = createHarness();
    const prKey = buildPullRequestStatusKey(pr());
    const heads = ["a", "b", "c"].map((value) => value.repeat(40));

    for (const head of heads.slice(0, 2)) {
      const failing = pr({ headSha: head });
      harness.setCurrentPr(failing);
      await observe(harness.coordinator, failing);
      await runCountdown();
    }
    const failingC = pr({ headSha: heads[2] });
    harness.setCurrentPr(failingC);
    expect((await observe(harness.coordinator, failingC))[0]?.status).toBe(
      "attempt-limit",
    );
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(
      MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT,
    );

    // Main moves while CI is still red on the exhausted head.
    const conflicting = pr({ headSha: heads[2], mergeState: "conflicting" });
    harness.setCurrentPr(conflicting);
    expect((await observe(harness.coordinator, conflicting))[0]?.status).toBe(
      "scheduled",
    );
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(
      MAX_PR_AUTO_DISPATCH_ATTEMPTS_PER_INCIDENT + 1,
    );
    expect(await store.getThreadPrAutoDispatchAttemptCount({
      backend: "codex",
      threadId: "thread-1",
      prKey,
    })).toBe(1);

    // The same head and condition is the repair already dispatched.
    const conflictingAgain = pr({ headSha: heads[2], mergeState: "conflicting" });
    expect(
      (await observe(harness.coordinator, conflictingAgain))[0]?.status,
    ).toBe("duplicate");
  });

  it("uses a unique SQLite claim across two app instances", async () => {
    const dbPath = await useFileStateDb();
    const secondDb = StateDb.open(dbPath);
    extraDbs.push(secondDb);
    const secondStore = new SqliteOverlayStore(secondDb);
    const first = createHarness();
    const second = createHarness({ targetStore: secondStore });

    const [firstOutcome, secondOutcome] = await Promise.all([
      observe(first.coordinator),
      observe(second.coordinator),
    ]);
    expect([firstOutcome[0]?.status, secondOutcome[0]?.status].sort()).toEqual([
      "pending",
      "scheduled",
    ]);

    await runCountdown();
    expect(
      first.submitTurnIfIdle.mock.calls.length
      + second.submitTurnIfIdle.mock.calls.length,
    ).toBe(1);
  });

  it("drops a scheduled repair when the PR recovers or is detached before send", async () => {
    let attached = true;
    let currentPr = pr();
    const submitTurnIfIdle = vi.fn(async () => ({
      status: "started" as const,
      turnId: "turn-auto-1",
    }));
    const coordinator = new PrAutoDispatchCoordinator({
      store,
      registry: { submitTurnIfIdle },
      getCurrentPr: () => currentPr,
      isPrAttached: () => attached,
      isBackgroundPollingEnabled: () => true,
      now: () => clock,
    });
    await observe(coordinator, currentPr);
    currentPr = pr({ state: "passing", checkState: "passing" });
    await runCountdown();
    expect(submitTurnIfIdle).not.toHaveBeenCalled();

    currentPr = pr({ headSha: "b".repeat(40) });
    await observe(coordinator, currentPr);
    attached = false;
    await runCountdown();
    expect(submitTurnIfIdle).not.toHaveBeenCalled();
  });

  it("cancels the canonical ACP timer when a pull request recovers", async () => {
    const backend = "acp:grok" as const;
    const threadId = "grok-thread-1";
    await store.setThreadPrAutoDispatchEnabled({
      backend,
      threadId,
      enabled: true,
    });
    const harness = createHarness();
    const failing = pr();

    const scheduled = await harness.coordinator.handleStatusSnapshot({
      pr: failing,
      threadKeys: [buildThreadIdentityKey(backend, threadId)],
      observedAt: clock,
      backgroundPollingEnabled: true,
    });
    expect(scheduled[0]?.status).toBe("scheduled");
    expect(vi.getTimerCount()).toBe(1);

    const passing = pr({
      state: "passing",
      checkState: "passing",
    });
    const recovered = await harness.coordinator.handleStatusSnapshot({
      pr: passing,
      threadKeys: [buildThreadIdentityKey(backend, threadId)],
      observedAt: clock,
      backgroundPollingEnabled: true,
    });

    expect(recovered[0]?.status).toBe("not-actionable");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-arms a deferred CI repair after restarted checks finish failing", async () => {
    const harness = createHarness();
    await observe(harness.coordinator);
    const restarted = pr({ checksStillRunning: true });
    harness.setCurrentPr(restarted);

    expect((await observe(harness.coordinator, restarted))[0]?.status).toBe(
      "deferred",
    );
    expect(await store.getThreadPrAutoDispatchPending({
      backend: "codex",
      threadId: "thread-1",
    })).toBeUndefined();

    await runCountdown();
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();

    const completed = pr({ checksStillRunning: false });
    harness.setCurrentPr(completed);
    expect((await observe(harness.coordinator, completed))[0]?.status).toBe(
      "scheduled",
    );
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("defers a restarted-check race discovered at dispatch time", async () => {
    const harness = createHarness();
    await observe(harness.coordinator);
    harness.setCurrentPr(pr({ checksStillRunning: true }));

    await runCountdown();

    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    const completed = pr({ checksStillRunning: false });
    harness.setCurrentPr(completed);
    expect((await observe(harness.coordinator, completed))[0]?.status).toBe(
      "scheduled",
    );
  });
});

describe("PrAutoDispatchCoordinator with project Forge Automation", () => {
  it("schedules nothing for an incident kind the project turned off", async () => {
    const harness = createHarness({ allowsEventKind: (kind) => kind !== "ci-failure" });

    expect((await observe(harness.coordinator))[0]?.status).toBe("project-off");
    await runCountdown();

    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(await store.getThreadPrAutoDispatchPending({ backend: "codex", threadId: "thread-1" }))
      .toBeUndefined();
  });

  it("narrows a two-kind incident to the kinds the project allows", async () => {
    const conflicting = pr({ mergeState: "conflicting" });
    const harness = createHarness({
      currentPr: conflicting,
      allowsEventKind: (kind) => kind !== "ci-failure",
    });

    expect((await observe(harness.coordinator, conflicting))[0]?.status).toBe("scheduled");
    await runCountdown();

    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    const text = harness.submitTurnIfIdle.mock.calls[0]![0].input
      .map((item) => item.type === "text" ? item.text : "")
      .join("\n");
    expect(text).toContain("- Event kinds: merge-conflict");
    expect(text).not.toContain("ci-failure");
  });

  it("cancels a repair whose kind the project turned off before it was sent, then repairs once allowed again", async () => {
    let allowed = true;
    const harness = createHarness({ allowsEventKind: () => allowed });
    expect((await observe(harness.coordinator))[0]?.status).toBe("scheduled");

    allowed = false;
    await runCountdown();
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(harness.pendingUpdates.at(-1)).toBeNull();

    // The cancel is deferred, so the still-failing PR schedules afresh.
    allowed = true;
    expect((await observe(harness.coordinator))[0]?.status).toBe("scheduled");
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("cancels the pending repair when the project pauses", async () => {
    let allowed = true;
    const harness = createHarness({ allowsEventKind: () => allowed });
    await observe(harness.coordinator);

    expect(await harness.coordinator.cancelPendingDisallowedByProject({
      backend: "codex",
      threadId: "thread-1",
    })).toBe(false);
    allowed = false;
    expect(await harness.coordinator.cancelPendingDisallowedByProject({
      backend: "codex",
      threadId: "thread-1",
    })).toBe(true);
    await runCountdown();

    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(harness.onActivity).toHaveBeenCalledWith(expect.objectContaining({
      message: "Cancelled: off in this project's Forge Automation",
    }));
  });
});

describe("PrAutoDispatchCoordinator with Forge Automation hands-off rules", () => {
  /** The owner's wiring: the project's rules read against the PR. */
  function handsOffBy(rules: ProjectForgeHandsOffRule[]) {
    return (value: PrSummary): string | undefined => {
      const match = findHandsOffMatch({ handsOff: rules }, value);
      return match ? describeHandsOffMatch(match) : undefined;
    };
  }
  const takeover: ProjectForgeHandsOffRule[] = [{ repository: "pingdotgg/t3code", label: "takeover:*" }];
  const upstream = (labels: string[]) => pr({
    org: "pingdotgg",
    repo: "t3code",
    number: 43027,
    labels,
    url: "https://github.com/pingdotgg/t3code/pull/43027",
  });

  it("repairs neither an upstream PR a maintainer labeled nor schedules it, while the fork's PR still repairs", async () => {
    const labeled = upstream(["size:L", "takeover:in-progress"]);
    const harness = createHarness({ currentPr: labeled, handsOff: handsOffBy(takeover) });

    expect((await observe(harness.coordinator, labeled))[0]?.status).toBe("hands-off");
    await runCountdown();
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();

    // The same rule leaves the fork's PR alone: it names another repository.
    const fork = pr({ org: "pwrdrvr", repo: "t3code", number: 4, url: "https://github.com/pwrdrvr/t3code/pull/4", labels: ["takeover:in-progress"] });
    harness.setCurrentPr(fork);
    expect((await observe(harness.coordinator, fork))[0]?.status).toBe("scheduled");
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("cancels a scheduled repair when the label lands before it is sent, and repairs again once it is removed", async () => {
    const unlabeled = upstream(["size:L"]);
    const harness = createHarness({ currentPr: unlabeled, handsOff: handsOffBy(takeover) });
    expect((await observe(harness.coordinator, unlabeled))[0]?.status).toBe("scheduled");

    harness.setCurrentPr(upstream(["size:L", "Takeover:In-Progress"]));
    await runCountdown();

    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(harness.pendingUpdates.at(-1)).toBeNull();
    expect(harness.onActivity).toHaveBeenCalledWith(expect.objectContaining({
      message: "Cancelled: hands-off, labeled Takeover:In-Progress",
    }));

    // Deferred, so the maintainers handing it back lets Auto-fix act again.
    harness.setCurrentPr(unlabeled);
    expect((await observe(harness.coordinator, unlabeled))[0]?.status).toBe("scheduled");
    await runCountdown();
    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(1);
  });

  it("cancels the pending repair when a later observation carries the label", async () => {
    const unlabeled = upstream([]);
    const harness = createHarness({ currentPr: unlabeled, handsOff: handsOffBy(takeover) });
    expect((await observe(harness.coordinator, unlabeled))[0]?.status).toBe("scheduled");

    const labeled = upstream(["takeover:requested"]);
    harness.setCurrentPr(labeled);
    expect((await observe(harness.coordinator, labeled))[0]?.status).toBe("hands-off");
    expect(await store.getThreadPrAutoDispatchPending({ backend: "codex", threadId: "thread-1" }))
      .toBeUndefined();
    await runCountdown();
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
  });

  it.each([
    { stage: "after reservation", read: 3, queueCalls: 0 },
    { stage: "during queue preparation", read: 4, queueCalls: 1 },
  ])("cancels a repair whose PR turns hands-off $stage", async ({ read, queueCalls }) => {
    const unlabeled = upstream([]);
    // Unlabeled at scheduling and at dispatch; labeled by admission.
    let reads = 0;
    const harness = createHarness({
      currentPr: unlabeled,
      handsOff: () => (++reads >= read ? "hands-off, labeled takeover:in-progress" : undefined),
    });
    expect((await observe(harness.coordinator, unlabeled))[0]?.status).toBe("scheduled");
    await runCountdown();

    expect(harness.submitTurnIfIdle).toHaveBeenCalledTimes(queueCalls);
    expect(harness.pendingUpdates).toEqual([expect.objectContaining({ prNumber: unlabeled.number }), null]);
    expect(await store.getThreadPrAutoDispatchPending({ backend: "codex", threadId: "thread-1" }))
      .toBeUndefined();
    expect(harness.onActivity).toHaveBeenCalledWith(expect.objectContaining({
      message: "Cancelled: hands-off, labeled takeover:in-progress",
    }));
    expect(harness.onActivity.mock.calls.flatMap(([event]) => event.budget === "repair" ? [event.delta] : []))
      .toEqual([-1, 1]);
  });

  it("leaves every PR into a repository alone with a repository rule, labels read or not", async () => {
    const harness = createHarness({
      currentPr: upstream([]),
      handsOff: handsOffBy([{ repository: "PingDotGG/T3Code" }]),
    });
    const unread = pr({ org: "pingdotgg", repo: "t3code", url: "https://github.com/pingdotgg/t3code/pull/1105" });
    harness.setCurrentPr(unread);
    expect((await observe(harness.coordinator, unread))[0]?.status).toBe("hands-off");
  });
});

describe("merge conflict workflow", () => {
  const conflict = pr({
    mergeState: "conflicting", headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40),
  });

  it("identifies conflicts by PR, head, exact base ref and base tip irrespective of CI", () => {
    const event = (overrides: Partial<PrSummary>) => buildPrAutoDispatchEvent({ ...conflict, ...overrides }, undefined, true);
    const original = event({});
    expect(original?.eventKinds).toEqual(["merge-conflict"]);
    for (const observation of [
      { checkState: "passing" as const }, { checksStillRunning: true }, { org: "PwrDrvr" },
      { headSha: "A".repeat(40) }, { baseSha: "B".repeat(40) }, { baseRefName: "refs/heads/main" },
    ]) expect(event(observation)).toEqual(original);
    for (const change of [
      { baseRefName: "Main" }, { headSha: "c".repeat(40) }, { baseSha: "d".repeat(40) },
      { number: 1106, url: "https://github.com/pwrdrvr/PwrAgent/pull/1106" },
    ]) expect(event(change)?.fingerprint).not.toBe(original?.fingerprint);
  });

  it("runs once across polls and restarts, stays silent, and accepts new base tips", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const dbPath = await useFileStateDb();
    const workflow = vi.fn(async () => "Resolved aaaaaaa → eeeeeee");
    const first = createHarness({ currentPr: conflict, workflow });
    await Promise.all([observe(first.coordinator, conflict), observe(first.coordinator, conflict)]);
    const { writes } = await measureSqliteWrites(runCountdown);
    expect(writes.commits).toBeGreaterThan(0);
    expect(workflow).toHaveBeenCalledTimes(1);
    expect(first.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(first.onActivity).toHaveBeenCalledWith(expect.objectContaining({ message: "Resolved aaaaaaa → eeeeeee", tone: "ok" }));
    expectSqliteWriteBudget({
      scenario: "merge-conflict-dispatch",
      writes,
      note: "Begin, reserve, claim workflow and finish one repair, excluding workflow internals.",
    });
    first.coordinator.close();
    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);
    const next = createHarness({ currentPr: conflict, workflow });
    await next.coordinator.resetForOperator({ backend: "codex", threadId: "thread-1" });
    expect(await observe(next.coordinator, conflict)).toMatchObject([{ status: "duplicate" }]);
    for (const tip of ["c", "d", "e"]) {
      const changed = { ...conflict, baseSha: tip.repeat(40) };
      next.setCurrentPr(changed);
      await observe(next.coordinator, changed);
      await runCountdown();
    }
    expect(workflow).toHaveBeenCalledTimes(4);
    expect(next.submitTurnIfIdle).not.toHaveBeenCalled();
    next.coordinator.close();
  });

  it("fences expired workers and escalates recovered claims without replaying the rebase", async () => {
    const admissions: boolean[] = [];
    const workflow = vi.fn(async ({ canAdmit }: MergeConflictDispatch) => {
      admissions.push(await canAdmit());
      clock += PR_AUTO_DISPATCH_LEASE_MS + 1;
      admissions.push(await canAdmit());
      await store.recoverOrphanedThreadPrAutoDispatches({
        budgetConfig: first.budgetConfig, now: clock, scheduledAt: clock + PR_AUTO_DISPATCH_DELAY_MS,
      });
      admissions.push(await canAdmit());
      return "stale worker";
    });
    const first = createHarness({ currentPr: conflict, workflow });
    await observe(first.coordinator, conflict);
    await runCountdown();
    first.coordinator.close();
    const peer = createHarness({ currentPr: conflict, workflow });
    await peer.coordinator.resume();
    await runCountdown();
    peer.coordinator.close();
    expect.soft(admissions).toEqual([true, false, false]);
    expect(workflow).toHaveBeenCalledOnce();
    expect(first.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(peer.submitTurnIfIdle.mock.calls[0]?.[0].input[0]).toMatchObject({
      text: expect.stringContaining("outcome is unknown"),
    });
  });

  it("settles cancellation without a replacement repair or another workflow", async () => {
    const workflow = vi.fn(async () => null);
    const harness = createHarness({ currentPr: conflict, workflow });
    await observe(harness.coordinator, conflict);
    await runCountdown();
    await observe(harness.coordinator, conflict);
    await runCountdown();
    expect(workflow).toHaveBeenCalledOnce();
    expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(harness.onActivity).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("cancelled") }));
    harness.coordinator.close();
  });

  it("retries only escalation after a busy owner, preserving the failure", async () => {
    const workflow = vi.fn(async () => { throw new Error("lowRisk, judge uncertain, checks failed"); });
    const harness = createHarness({ currentPr: conflict, workflow, busy: true });
    await observe(harness.coordinator, conflict);
    await runCountdown();
    harness.setBusy(false);
    await runCountdown();
    expect(workflow).toHaveBeenCalledTimes(1);
    expect(harness.submitTurnIfIdle.mock.calls[1]?.[0].input[0]).toMatchObject({
      text: expect.stringContaining("lowRisk, judge uncertain, checks failed"),
    });
    harness.coordinator.close();
  });
});

it("serializes competing workflow branches across connections and protects lease ownership", async () => {
  const dbPath = await useFileStateDb();
  const db = StateDb.open(dbPath);
  extraDbs.push(db);
  const peer = new SqliteOverlayStore(db);
  await peer.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId: "thread-2", enabled: true });
  const first = { backend: "codex", threadId: "thread-1", fingerprint: "older", ownerId: "one", workspace: "repo/topic" } as const;
  const next = { ...first, threadId: "thread-2", fingerprint: "newer", ownerId: "two" };
  await createReadyBudgetClaim({ ...first, prKey: "repo#1", targetStore: store });
  await createReadyBudgetClaim({ ...next, prKey: "repo#1", targetStore: peer });
  expect(await peer.claimMergeConflictWorkflow({ ...first, ownerId: "two" })).toBe(false);
  expect(await Promise.all([
    store.claimMergeConflictWorkflow(first), peer.claimMergeConflictWorkflow(next),
  ])).toEqual([true, false]);
  const budgetConfig = { capacity: 2, refillPerMinute: 1, pauseWhenEmpty: true };
  await store.finishThreadPrAutoDispatch({ ...first, status: "dispatched", budgetConfig, now: clock });
  expect(await peer.claimMergeConflictWorkflow(next)).toBe(true);
  const now = clock + PR_AUTO_DISPATCH_LEASE_MS + 1;
  await store.recoverOrphanedThreadPrAutoDispatches({ budgetConfig, now, scheduledAt: now });
  const recovered = await store.beginThreadPrAutoDispatch({
    ...next, maxAttempts: 2, now, leaseExpiresAt: now + PR_AUTO_DISPATCH_LEASE_MS,
  });
  expect(recovered).toMatchObject({ status: "ready", record: { conflictWorkspace: next.workspace } });
  expect(await store.claimMergeConflictWorkflow(next)).toBe(false);
});

it("does not dispatch stale CI or a workflow when the winning project blocks conflicts", async () => {
  const currentPr = pr({ mergeState: "conflicting", headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40) });
  const workflow = vi.fn(async () => "resolved");
  const harness = createHarness({ currentPr, workflow, allowsEventKind: (kind) => kind === "ci-failure" });
  expect(await observe(harness.coordinator, currentPr)).toMatchObject([{ status: "project-off" }]);
  await runCountdown();
  expect(workflow).not.toHaveBeenCalled();
  expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
  harness.coordinator.close();
});

it("supersedes scheduled CI with a conflict and rechecks winner and hands-off before push", async () => {
  const currentPr = pr({ headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40) });
  let winner = true;
  let handsOff = false;
  const results: boolean[] = [];
  const workflow = vi.fn(async ({ canAdmit }: MergeConflictDispatch) => {
    results.push(await canAdmit());
    winner = false;
    results.push(await canAdmit());
    winner = true;
    handsOff = true;
    results.push(await canAdmit());
    return "skipped";
  });
  const harness = createHarness({
    currentPr, workflow, isCurrentWinner: () => winner, handsOff: () => handsOff ? "maintenance" : undefined,
  });
  await observe(harness.coordinator, currentPr);
  const conflicting = { ...currentPr, mergeState: "conflicting" as const };
  harness.setCurrentPr(conflicting);
  await observe(harness.coordinator, conflicting);
  await runCountdown();
  expect(results).toEqual([true, false, false]);
  expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
  harness.coordinator.close();
});

describe("Forge CI workflow admission", () => {
  it("consumes a bound failure once without sending the PR owner a repair turn", async () => {
    const calls: string[] = [];
    const harness = createHarness({
      ciWorkflow: (owner, value) => async canAdmit => {
        if (!await canAdmit()) return;
        calls.push(owner.threadId + "/" + value.headSha);
        return "CI workflow started";
      },
    });
    try {
      for (const head of ["a", "a", "c"]) {
        const value = pr({ headSha: head.repeat(40) });
        harness.setCurrentPr(value);
        await observe(harness.coordinator, value);
        await runCountdown();
      }
      expect(calls).toEqual(["thread-1/" + "a".repeat(40), "thread-1/" + "c".repeat(40)]);
      expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    } finally {
      harness.coordinator.close();
    }
  });

  it("rechecks ownership across asynchronous authorization", async () => {
    let winner = true;
    const decisions: boolean[] = [];
    const harness = createHarness({
      isCurrentWinner: () => winner,
      ciWorkflow: () => async canAdmit => {
        winner = false;
        decisions.push(await canAdmit());
        return undefined;
      },
    });
    try {
      await observe(harness.coordinator);
      await runCountdown();
      expect(decisions).toEqual([false]);
      expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    } finally {
      harness.coordinator.close();
    }
  });

  it("never schedules stale CI ahead of conflicting Git state", async () => {
    const currentPr = pr({ mergeState: "conflicting", headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40) });
    const workflow = vi.fn(async () => "Resolved");
    const ciWorkflow = vi.fn(() => async () => "CI workflow started");
    const harness = createHarness({ currentPr, workflow, ciWorkflow });
    try {
      await observe(harness.coordinator, currentPr);
      await runCountdown();
      expect(workflow).toHaveBeenCalledOnce();
      expect(ciWorkflow).not.toHaveBeenCalled();
      expect(harness.submitTurnIfIdle).not.toHaveBeenCalled();
    } finally {
      harness.coordinator.close();
    }
  });
});

describe("PR Late exclusive recovery admission", () => {
  it.each(["conflicting", "mergeable"] as const)("keeps %s failures out of both legacy wakes after restart", async mergeState => {
    const dbPath = await useFileStateDb();
    const currentPr = pr({ mergeState, headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40) });
    const effects: string[] = [];
    const options = {
      currentPr,
      workflow: async () => { effects.push("resolver"); return null; },
      ciWorkflow: () => async () => { effects.push("forge"); return "forge"; },
      recovery: () => async (canAdmit: () => Promise<boolean>) => {
        if (await canAdmit()) effects.push("factory");
        return "Recovery stopped";
      },
    };
    const first = createHarness(options);
    await observe(first.coordinator, currentPr);
    first.coordinator.close();
    const reopened = StateDb.open(dbPath);
    extraDbs.push(reopened);
    const second = createHarness({ ...options, targetStore: new SqliteOverlayStore(reopened) });
    try {
      await observe(second.coordinator, currentPr);
      await runCountdown();
      await observe(second.coordinator, currentPr);
      await runCountdown();
      expect(second.submitTurnIfIdle).not.toHaveBeenCalled();
      expect(effects).toEqual(["factory"]);
    } finally {
      second.coordinator.close();
    }
  });
});

it.each(["conflicting", "mergeable"] as const)("offers a %s PR again after recovery waited for its daily limit", async mergeState => {
  const currentPr = pr({ mergeState, headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40) });
  const answers = [{ waiting: "Waiting for the daily limit." }, { waiting: "Waiting for the daily limit." }, "Repaired"];
  const recover = vi.fn(async (_canAdmit: () => Promise<boolean>, claim: () => Promise<boolean>) => {
    if (mergeState === "conflicting") expect(await claim()).toBe(true);
    return answers.shift();
  });
  const h = createHarness({ currentPr, recovery: () => recover });
  try {
    // More waits than an incident has attempts. Each one gives its attempt back.
    for (const attempt of [1, 2, 3]) {
      expect(await observe(h.coordinator, currentPr)).toEqual([expect.objectContaining({ status: "scheduled" })]);
      await runCountdown();
      expect(recover).toHaveBeenCalledTimes(attempt);
      // Nothing is armed or saved while the limit holds the repair.
      await runCountdown();
      expect(recover).toHaveBeenCalledTimes(attempt);
      expect(h.pendingUpdates.at(-1)).toBeNull();
    }
    expect(h.onActivity).toHaveBeenCalledWith(expect.objectContaining({ message: "Waiting for the daily limit.", delta: 1 }));
    expect(await observe(h.coordinator, currentPr)).toEqual([expect.objectContaining({ status: "duplicate" })]);
    expect(h.submitTurnIfIdle).not.toHaveBeenCalled();
  } finally {
    h.coordinator.close();
  }
});

it("PR Late joins the same branch exclusion as a running Forge conflict", async () => {
  const currentPr = pr({ mergeState: "conflicting", headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40) });
  const resolve = vi.fn(async () => "recovered");
  const claim = vi.spyOn(store, "claimMergeConflictWorkflow").mockResolvedValue(false);
  const h = createHarness({ currentPr, workflow: async () => "legacy",
    recovery: () => async (_canAdmit, claim) => await claim() ? resolve() : undefined });
  try {
    await observe(h.coordinator, currentPr);
    await runCountdown();
    expect(resolve).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledWith(expect.objectContaining({
      workspace: JSON.stringify(["github.com/pwrdrvr/pwragent", "topic"]),
    }));
    expect(h.submitTurnIfIdle).not.toHaveBeenCalled();
  } finally {
    claim.mockRestore();
    h.coordinator.close();
  }
});

it("keeps an interrupted Forge publication out of the recovery resolver after restart", async () => {
  const currentPr = pr({ mergeState: "conflicting", headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40) });
  const workflow = vi.fn(async () => {
    clock += PR_AUTO_DISPATCH_LEASE_MS + 1;
    await store.recoverOrphanedThreadPrAutoDispatches({
      budgetConfig: first.budgetConfig, now: clock, scheduledAt: clock + PR_AUTO_DISPATCH_DELAY_MS,
    });
    return "interrupted";
  });
  const first = createHarness({ currentPr, workflow });
  await observe(first.coordinator, currentPr);
  await runCountdown();
  first.coordinator.close();
  const repair = vi.fn(async () => "recovered");
  const peer = createHarness({ currentPr, workflow, recovery: () => repair });
  try {
    await peer.coordinator.resume();
    await runCountdown();
    expect(workflow).toHaveBeenCalledOnce();
    expect(repair).not.toHaveBeenCalled();
    expect(peer.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(peer.onActivity).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("Interrupted conflict publication"),
    }));
  } finally {
    peer.coordinator.close();
  }
});
