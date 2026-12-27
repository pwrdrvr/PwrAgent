import { createFactoryLinkedThreadReader } from "../factory/factory-linked-threads";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryAutopilotStore } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { setDesktopOverlayStoreForTests, resetDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { resolveProjectForgeAutomation } from "@pwragent/shared/project-forge-automation";
import { initializeDesktopAppServerService, disposeDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { getProjectForgeAutomationIndex, disposeProjectForgeAutomationIndex } from "../app-server/project-forge-automation-index";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type {
  FactoryAutopilotProjectSnapshot,
  FactoryLinkedThreadInfo,
  FactoryRun,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import {
  classifyWalkthroughQueue,
  normalizeFactoryPrUrl,
  partitionWalkthroughQueues,
} from "@pwragent/shared/factory-walkthrough";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import {
  createClientAutoMergeCoordinator,
} from "../factory/factory-autopilot-live-pr";
import * as gitExecutable from "../app-server/git-executable";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import { factoryRows, rowToWalkthroughCandidate } from "../../renderer/src/features/factory/factory-board";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const PROJECT_KEY = "directory:/example/aster";
const REPO = "northwind-labs/Aster";
const REPO_ID = "repo-A";
const BASE_OID = "9".repeat(40);
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function semiAutoPolicy() {
  const base = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: BASE_OID,
    found: true,
  });
  return { ...base, autopilot: { ...base.autopilot, mode: "semi_auto" as const } };
}

function instrumentStore(inner: FactoryAutopilotStore) {
  const counters = {
    listRunsCalls: 0,
    listRunsUpdatedSinceCalls: 0,
    listRunsRowsReturned: 0,
    readRunCalls: 0,
    readRunBySourceCalls: 0,
    saveCalls: 0,
  };
  const store: FactoryAutopilotStore = {
    readRun(projectKey, runId) {
      counters.readRunCalls += 1;
      return inner.readRun(projectKey, runId);
    },
    readRunBySource(projectKey, sourceKey) {
      counters.readRunBySourceCalls += 1;
      return inner.readRunBySource(projectKey, sourceKey);
    },
    listRuns(projectKey, limit) {
      counters.listRunsCalls += 1;
      const rows = inner.listRuns(projectKey, limit);
      counters.listRunsRowsReturned += rows.length;
      return rows;
    },
    listRunsByPrNumber: inner.listRunsByPrNumber
      ? (prNumber, limit) => inner.listRunsByPrNumber!(prNumber, limit)
      : undefined,
    listRunsUpdatedSince(projectKey, sinceMs) {
      counters.listRunsUpdatedSinceCalls += 1;
      return inner.listRunsUpdatedSince!(projectKey, sinceMs);
    },
    saveRunAndObserveEntries(prev, next, entries) {
      counters.saveCalls += 1;
      inner.saveRunAndObserveEntries(prev, next, entries);
    },
    listObserveEntries(projectKey, sinceMs, limit) {
      return inner.listObserveEntries(projectKey, sinceMs, limit);
    },
    resolveObserveEntry(projectKey, entryId, outcome) {
      return inner.resolveObserveEntry(projectKey, entryId, outcome);
    },
  };
  return { store, counters };
}

async function openTempDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-factory-audit-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

describe("Factory Autopilot scaling audit probes", () => {
  it("indexes all eligible overlay attachments once per snapshot, including settled threads", async () => {
    const { db } = await openTempDb();
    const overlay = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(overlay);
    const service = initializeDesktopAppServerService();
    cleanups.push(disposeDesktopAppServerService, resetDesktopOverlayStoreForTests);
    for (const size of [25, 50, 100]) {
      for (let number = 1; number <= size; number++) {
        await overlay.setThreadPullRequests({ backend: "codex", threadId: String(number), prs: [{
          url: `https://github.com/factory/fixture/pull/${number}`, number,
          provider: "github.com", org: "factory", repo: "fixture", state: "passing",
        }] });
      }
      overlay.setThreadsSettled({ threads: [{ backend: "codex", threadId: "1" }], settled: true, at: 123 });
      const rows = overlay.listLocalThreadPullRequestAttachments();
      const scans = vi.spyOn(rows, Symbol.iterator);
      for (const number of [1, size, size + 1, 1]) {
        const owner = service.factoryNoticeThread(`https://github.com/factory/fixture/pull/${number}`);
        expect(owner).toEqual(number <= size ? { backend: "codex", threadId: String(number) } : undefined);
      }
      expect(scans).toHaveBeenCalledTimes(1);
    }
  });

  it("allows background Factory requests only while both profile and project permit polling", () => {
    const service = initializeDesktopAppServerService();
    cleanups.push(disposeDesktopAppServerService, disposeProjectForgeAutomationIndex);
    for (const enabled of [false, true]) {
      service["backgroundPrPollingEnabled"] = enabled;
      for (const paused of [true, false]) {
        getProjectForgeAutomationIndex().set(PROJECT_KEY, resolveProjectForgeAutomation({ paused }));
        expect(service.factoryAllowsBackgroundPolling(PROJECT_KEY)).toBe(enabled && !paused);
      }
    }
  });

  it("keeps sync_inventory SQLite listRuns work O(1) calls / O(n) rows across n = 25, 50, 100 PRs (no O(n^2) scan)", async () => {
    const measurements: Array<{ n: number; listRunsCalls: number; listRunsRowsReturned: number }> = [];

    for (const n of [25, 50, 100]) {
      const { db, dir } = await openTempDb();
      const rawStore = new SqliteFactoryAutopilotStore(db);
      const { store, counters } = instrumentStore(rawStore);
      let clock = 1_790_000_000_000;
      await gitExecutable.runGitCommand(dir, ["init", "--template=", "-b", "main"]);
      await gitExecutable.runGitCommand(dir, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Default branch"]);
      const gitCalls = vi.spyOn(gitExecutable, "runGitCommand");
      cleanups.push(() => { gitCalls.mockRestore(); });
      const candidate = vi.fn(async () => {});
      const runtime = createOwnerFactoryAutopilot({
        store,
        leaseHeld: () => true,
        resolveProjectDir: async () => dir,
        readLocalPolicy: () => ({ autopilotMode: "semi_auto", prImport: "all" }),
        onClientMergeCandidate: candidate,
        now: () => ++clock,
      });

      const prs = Array.from({ length: n }, (_, i) => ({
        prNumber: i + 1,
        title: `PR #${i + 1}`,
        url: `https://github.com/${REPO}/pull/${i + 1}`,
        headOid: HEAD_A,
        baseOid: BASE_OID,
        draft: false,
        firstParty: true,
        lifecycle: "open" as const,
        changedFiles: ["src/cache.ts"], mergeableState: "clean" as const,
        checksState: "pending" as const,
      }));

      // Cold sync seeds the n runs.
      await runtime.command({
        action: "sync_inventory",
        projectKey: PROJECT_KEY,
        repository: REPO,
        repositoryId: REPO_ID,
        pullRequests: prs,
      });

      for (const run of runtime.engine.listRuns(PROJECT_KEY, n)) {
        runtime.engine.applyEvent(PROJECT_KEY, run.id, { kind: "client_merge_queued", prNumber: run.prNumber!,
          prUrl: run.prUrl!, headOid: HEAD_A, armedBy: "operator", at: ++clock });
      }
      gitCalls.mockClear();
      // Reset counters and measure steady-state sync_inventory of n PRs against n existing runs.
      counters.listRunsCalls = 0;
      counters.listRunsRowsReturned = 0;
      await runtime.syncInventory({
        action: "sync_inventory",
        projectKey: PROJECT_KEY,
        repository: REPO,
        repositoryId: REPO_ID,
        pullRequests: prs,
      });

      expect(gitCalls.mock.calls.map(([, args]) => args[0])).toEqual(["for-each-ref"]);
      expect(candidate).not.toHaveBeenCalled();
      measurements.push({
        n,
        listRunsCalls: counters.listRunsCalls,
        listRunsRowsReturned: counters.listRunsRowsReturned,
      });
    }

    // Scaling invariant: listRunsCalls must be O(1) in n (<= 3), NOT O(n) = 2*n,
    // and total rows deserialized must stay linear O(n) (<= 3*n), NOT O(n^2).
    for (const m of measurements) {
      expect(m.listRunsCalls, `n=${m.n}: ${JSON.stringify(measurements)}`).toBeLessThanOrEqual(3);
      expect(m.listRunsRowsReturned, `n=${m.n}: ${JSON.stringify(measurements)}`).toBeLessThanOrEqual(3 * m.n);
    }
  });

  it("caches listLocalThreadPullRequestAttachments across unchanged reads and avoids redundant snapshot queries", async () => {
    const { db } = await openTempDb();
    const overlay = new SqliteOverlayStore(db);
    for (let i = 0; i < 60; i += 1) {
      await overlay.setThreadPullRequests({
        backend: "codex",
        threadId: `thr-${i}`,
        prs: [
          {
            url: `https://github.com/${REPO}/pull/${i + 1}`,
            number: i + 1,
            title: `PR ${i + 1}`,
            state: "open",
            lifecycleState: "open",
          } as never,
        ],
      });
    }

    const prepareSpy = vi.spyOn(db.raw, "prepare");
    const first = overlay.listLocalThreadPullRequestAttachments();
    expect(first).toHaveLength(60);
    const preparesAfterFirst = prepareSpy.mock.calls.length;

    // 5 repeated reads with no thread mutations must hit cache (0 new SQLite prepares/queries).
    for (let i = 0; i < 5; i += 1) {
      const next = overlay.listLocalThreadPullRequestAttachments();
      expect(next).toHaveLength(60);
    }
    expect(prepareSpy.mock.calls.length).toBe(preparesAfterFirst);

    // Mutating one thread invalidates the cache so the next read observes the update.
    overlay.setThreadsSnoozed({
      threads: [{ backend: "codex", threadId: "thr-0" }],
      snoozedUntil: 1_795_000_000_000,
      at: 1_790_000_000_000,
    });
    const afterSnooze = overlay.listLocalThreadPullRequestAttachments();
    expect(afterSnooze.find((t) => t.threadId === "thr-0")?.snoozedUntil).toBe(1_795_000_000_000);
  });

  it("does not double-call readProjectSnapshot in buildSnapshot", async () => {
    const { db } = await openTempDb();
    const rawStore = new SqliteFactoryAutopilotStore(db);
    const { store, counters } = instrumentStore(rawStore);
    let clock = 1_790_000_000_000;
    const policy = semiAutoPolicy();
    const runtime = createOwnerFactoryAutopilot({
      store,
      leaseHeld: () => true,
      resolveProjectDir: async () => "/example/aster",
      policyReader: { readDefaultBranchPolicy: async () => ({ policy, warnings: [] }) },
      readThreadEstimateUsd: () => 0,
      now: () => ++clock,
    });

    await runtime.command({
      action: "attach_pr",
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: REPO_ID,
      prNumber: 1,
      title: "PR #1",
      url: `https://github.com/${REPO}/pull/1`,
      headOid: HEAD_A,
      baseOid: BASE_OID,
    });

    counters.listRunsCalls = 0;
    counters.listRunsUpdatedSinceCalls = 0;
    await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY, repository: REPO });
    expect(counters.listRunsCalls).toBe(1);
    // One cost reading for today and one for the summary window, however many runs there are.
    expect(counters.listRunsUpdatedSinceCalls).toBeLessThanOrEqual(2);
  });
});

describe("Factory Autopilot semi-auto model-based bug hunt", () => {
  it("shows an operator-linked thread's list price beside the run and never as Factory spend", async () => {
    const { db } = await openTempDb();
    const store = new SqliteFactoryAutopilotStore(db);
    let clock = 1_790_000_000_000;
    const policy = semiAutoPolicy();
    const prUrl = `https://github.com/${REPO}/pull/501`;
    const threadRef = buildThreadUrl({ backend: "codex", threadId: "thr-op-501" });

    const runtime = createOwnerFactoryAutopilot({
      store,
      leaseHeld: () => true,
      resolveProjectDir: async () => "/example/aster",
      policyReader: { readDefaultBranchPolicy: async () => ({ policy, warnings: [] }) },
      resolveLinkedThreads: () => ({
        [normalizeFactoryPrUrl(prUrl)!]: {
          backend: "codex",
          threadId: "thr-op-501",
          threadRef,
          title: "Operator thread",
          running: false,
          openPrCount: 1,
          canCloseAndSettle: true,
        },
      }),
      readThreadEstimateUsd: ({ threadId }) => (threadId === "thr-op-501" ? 3.25 : 0),
      now: () => ++clock,
    });

    await runtime.command({
      action: "attach_pr",
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: REPO_ID,
      prNumber: 501,
      title: "Operator linked PR",
      url: prUrl,
      headOid: HEAD_A,
      baseOid: BASE_OID,
    });

    const snap = await runtime.command({
      action: "snapshot",
      projectKey: PROJECT_KEY,
      repository: REPO,
    }) as FactoryAutopilotProjectSnapshot;

    expect(snap.runs[0]?.linkedThread?.threadId).toBe("thr-op-501");
    expect(snap.runs[0]).toMatchObject({ spendUsd: 0, linkedThreadEstimateUsd: 3.25 });
    expect(snap.todaySpendUsd).toBe(0);
  });

  it("never squash-merges if client auto-merge is cancelled or PR head moves while readGuards is awaiting (TOCTOU race)", async () => {
    for (const raceAction of ["cancel", "head_moved", "closed", "none"] as const) {
      const { db } = await openTempDb();
      const store = new SqliteFactoryAutopilotStore(db);
      let clock = 1_790_000_000_000;
      const policy = semiAutoPolicy();
      const runtime = createOwnerFactoryAutopilot({
        store,
        leaseHeld: () => true,
        resolveProjectDir: async () => "/example/aster",
        policyReader: { readDefaultBranchPolicy: async () => ({ policy, warnings: [] }) },
        now: () => ++clock,
      });
      const prUrl = `https://github.com/${REPO}/pull/601`;
      const run = await runtime.command({
        action: "attach_pr",
        projectKey: PROJECT_KEY,
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: 601,
        title: "Race test PR",
        url: prUrl,
        headOid: HEAD_A,
        baseOid: BASE_OID,
        lifecycle: "open",
        mergeableState: "clean",
        checksState: "passed",
      }) as FactoryRun;

      runtime.engine.applyEvent(PROJECT_KEY, run.id, {
        kind: "pr_observed", prNumber: 601, prUrl, headOid: HEAD_A, changedFiles: ["src/cache.ts"], at: ++clock,
      });
      runtime.engine.applyEvent(PROJECT_KEY, run.id, {
        kind: "client_merge_queued",
        prNumber: 601,
        prUrl,
        headOid: HEAD_A,
        armedBy: "operator",
        at: ++clock,
      });
      const armedRun = runtime.engine.readRun(PROJECT_KEY, run.id)!;

      const squashMergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
      const coordinator = createClientAutoMergeCoordinator(runtime.engine, {
        readLiveState: async () => ({ headOid: HEAD_A, draft: false, lifecycle: "open", mergeableState: "clean",
          repositoryId: REPO_ID, checksPassedAtHead: true }),
        readGuards: async () => {
          // Simulate a concurrent event mutating the run while readGuards is awaiting.
          if (raceAction === "cancel") {
            runtime.engine.applyEvent(PROJECT_KEY, run.id, {
              kind: "client_merge_cancelled",
              reason: "Cancelled concurrently",
              at: ++clock,
            });
          } else if (raceAction === "head_moved") {
            runtime.engine.applyEvent(PROJECT_KEY, run.id, {
              kind: "pr_observed",
              prNumber: 601,
              prUrl,
              headOid: HEAD_B,
              lifecycle: "open",
              at: ++clock,
            });
          } else if (raceAction === "closed") {
            runtime.engine.applyEvent(PROJECT_KEY, run.id, {
              kind: "pr_observed",
              prNumber: 601,
              prUrl,
              headOid: HEAD_A,
              lifecycle: "closed",
              at: ++clock,
            });
          }
          return { handsOff: false, mergeHeld: false, forgeAutomationPaused: false };
        },
        squashMergePullRequest,
      });

      await coordinator.evaluateRun(armedRun, {
        lifecycle: "open",
        draft: false,
        headOid: HEAD_A,
        checksState: "passed",
        mergeableState: "clean",
      });

      if (raceAction === "none") {
        expect(squashMergePullRequest).toHaveBeenCalledTimes(1);
      } else {
        expect(squashMergePullRequest).not.toHaveBeenCalled();
      }
    }
  });

  it("removes closed or squash-merged PRs from walkthrough queues immediately even while GitHub inventory cache still says open", async () => {
    for (const action of ["close_pr_and_settle", "squash_merge_pr"] as const) {
      const { db } = await openTempDb();
      const store = new SqliteFactoryAutopilotStore(db);
      let clock = 1_790_000_000_000;
      const policy = semiAutoPolicy();
      const prUrl = `https://github.com/${REPO}/pull/701`;

      const runtime = createOwnerFactoryAutopilot({
        store,
        leaseHeld: () => true,
        resolveProjectDir: async () => "/example/aster",
        policyReader: { readDefaultBranchPolicy: async () => ({ policy, warnings: [] }) },
        closePrAndSettle: async () => ({ closed: true, settled: false }),
        squashMergePr: async () => ({ merged: true, summary: "Squash merged #701" }),
        now: () => ++clock,
      });

      // Execute action WITHOUT a pre-existing run row (worst case: unattached inventory PR).
      const snap = await runtime.command(
        action === "close_pr_and_settle"
          ? { action, projectKey: PROJECT_KEY, prNumber: 701, prUrl, settleThread: false }
          : { action, projectKey: PROJECT_KEY, prNumber: 701, prUrl, headOid: HEAD_A },
      ) as FactoryAutopilotProjectSnapshot;

      const staleInventory: FactoryProjectProjection = {
        projectKey: PROJECT_KEY,
        repository: { host: "github.com", id: REPO_ID, owner: "northwind-labs", name: "Aster" },
        authority: { source: "local_owner_github", observedAt: clock },
        inventory: "observed",
        truncated: false,
        pullRequests: [
          {
            number: 701,
            title: "Stale open inventory PR",
            url: prUrl,
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: HEAD_A, baseOid: BASE_OID },
            activity: { checks: "passed", review: "approved" },
          },
        ],
      };

      const rows = factoryRows(staleInventory, undefined, new Map(), snap.runs, snap.linkedThreadsByPrUrl ?? {});
      const candidates = rows.map(rowToWalkthroughCandidate);
      expect(classifyWalkthroughQueue(candidates[0]!)).toBeUndefined();
      const partition = partitionWalkthroughQueues(candidates, { now: clock });
      expect(partition.queues.needs_you).toHaveLength(0);
      expect(partition.queues.ready_to_merge).toHaveLength(0);
      expect(partition.queues.backlog).toHaveLength(0);
    }
  });

  it("deduplicates duplicate PR URLs and always prefers unsettled threads over settled ones", () => {
    const prUrl = `https://github.com/${REPO}/pull/801`;
    const linked = createFactoryLinkedThreadReader({
      readAttachments: () => [
        {
          backend: "codex",
          threadId: "thr-unsettled",
          title: "Active owner",
          prs: [
            { url: prUrl, lifecycleState: "open" } as never,
            { url: `${prUrl.toUpperCase()}/?w=1`, lifecycleState: "open" } as never,
          ],
        },
        {
          backend: "codex",
          threadId: "thr-settled-busy",
          title: "Old settled thread",
          settledAt: 1_790_000_000_000,
          prs: [{ url: prUrl, lifecycleState: "open" } as never],
        },
      ],
      isThreadRunning: (t) => t.threadId === "thr-settled-busy",
    });

    const info: FactoryLinkedThreadInfo | undefined = linked.readSnapshot(REPO, [])[normalizeFactoryPrUrl(prUrl)!];
    expect(info?.threadId).toBe("thr-unsettled");
    expect(info?.openPrCount).toBe(1);
    expect(info?.canCloseAndSettle).toBe(true);
  });

  it("cross-layer semi-auto walkthrough model maintains snooze, settle gating, client auto-merge, and queue invariants across random sequences", async () => {
    type WalkthroughOp =
      | { kind: "snooze"; prIdx: 0 | 1 }
      | { kind: "unsnooze"; prIdx: 0 | 1 }
      | { kind: "queue_auto_merge"; prIdx: 0 | 1 }
      | { kind: "cancel_auto_merge"; prIdx: 0 | 1 }
      | { kind: "head_push"; prIdx: 0 | 1 }
      | { kind: "checks_pass"; prIdx: 0 | 1 }
      | { kind: "close_pr"; prIdx: 0 | 1; requestSettle: boolean };

    const opArb: fc.Arbitrary<WalkthroughOp> = fc.oneof(
      fc.record({ kind: fc.constant("snooze" as const), prIdx: fc.constantFrom<0 | 1>(0, 1) }),
      fc.record({ kind: fc.constant("unsnooze" as const), prIdx: fc.constantFrom<0 | 1>(0, 1) }),
      fc.record({ kind: fc.constant("queue_auto_merge" as const), prIdx: fc.constantFrom<0 | 1>(0, 1) }),
      fc.record({ kind: fc.constant("cancel_auto_merge" as const), prIdx: fc.constantFrom<0 | 1>(0, 1) }),
      fc.record({ kind: fc.constant("head_push" as const), prIdx: fc.constantFrom<0 | 1>(0, 1) }),
      fc.record({ kind: fc.constant("checks_pass" as const), prIdx: fc.constantFrom<0 | 1>(0, 1) }),
      fc.record({ kind: fc.constant("close_pr" as const), prIdx: fc.constantFrom<0 | 1>(0, 1), requestSettle: fc.boolean() }),
    );

    const { db } = await openTempDb();
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 16, size: "max" }), async (ops) => {
        const store = new SqliteFactoryAutopilotStore(db);
        const projectKey = `directory:/example/mbt-${Math.random().toString(36).slice(2, 10)}`;
        let clock = 1_790_000_000_000;
        const policy = semiAutoPolicy();
        const prNumbers = [901, 902] as const;
        const prUrls = [
          `https://github.com/${REPO}/pull/901`,
          `https://github.com/${REPO}/pull/902`,
        ] as const;
        const heads = [HEAD_A, HEAD_A];
        const lifecycles: Array<"open" | "closed" | "merged"> = ["open", "open"];
        let threadSnoozedUntil: number | undefined;
        let threadSettledAt: number | undefined;
        const terminalMap = new Map<string, "closed" | "merged">();
        const observedEffects: string[] = [];

        const linked = createFactoryLinkedThreadReader({
          readAttachments: () => [
            {
              backend: "codex",
              threadId: "thr-shared",
              title: "Shared thread",
              snoozedUntil: threadSnoozedUntil,
              settledAt: threadSettledAt,
              prs: prUrls.map((url, idx) => ({
                url,
                number: prNumbers[idx],
                title: `PR ${prNumbers[idx]}`,
                state: "open",
                lifecycleState: "open",
              }) as never),
            },
          ],
          isThreadRunning: () => false,
          readPrLifecycle: (url) => terminalMap.get(normalizeFactoryPrUrl(url)!),
        });

        const runtime = createOwnerFactoryAutopilot({
          store,
          leaseHeld: () => true,
          resolveProjectDir: async () => "/example/aster",
          policyReader: { readDefaultBranchPolicy: async () => ({ policy, warnings: [] }) },
          resolveLinkedThreads: linked.readSnapshot,
          resolveLinkedThreadRefs: linked.readRefs,
          snoozeThread: async ({ snoozedUntil }) => {
            threadSnoozedUntil = snoozedUntil ?? undefined;
          },
          closePrAndSettle: async ({ prUrl, settleThread }) => {
            const openUrls = linked.readOpenPrUrls({ backend: "codex", threadId: "thr-shared" });
            const wasLastOpen = openUrls.length === 1 && normalizeFactoryPrUrl(openUrls[0]) === normalizeFactoryPrUrl(prUrl);
            terminalMap.set(normalizeFactoryPrUrl(prUrl)!, "closed");
            if (settleThread && wasLastOpen && threadSettledAt === undefined) {
              threadSettledAt = clock;
              return { closed: true, settled: true };
            }
            return { closed: true, settled: false, ...(settleThread ? { settleRefusal: "other-open-prs" } : {}) };
          },
          onTransition: (t) => {
            for (const eff of t.effects) observedEffects.push(eff.kind);
          },
          now: () => ++clock,
        });

        await runtime.command({
          action: "sync_inventory",
          projectKey,
          repository: REPO,
          repositoryId: REPO_ID,
          pullRequests: prNumbers.map((num, idx) => ({
            prNumber: num,
            title: `PR #${num}`,
            url: prUrls[idx],
            headOid: heads[idx],
            baseOid: BASE_OID,
            lifecycle: "open",
            mergeableState: "clean",
            checksState: "pending",
            // Every PR here belongs to the shared thread, so it imports by default.
            hasLinkedThread: true,
          })),
        });

        // Deliberately keep GitHub inventory stale ("open") to verify terminal runs always win.
        const staleInventory: FactoryProjectProjection = {
          projectKey,
          repository: { host: "github.com", id: REPO_ID, owner: "northwind-labs", name: "Aster" },
          authority: { source: "local_owner_github", observedAt: clock },
          inventory: "observed",
          truncated: false,
          pullRequests: prNumbers.map((num, idx) => ({
            number: num,
            title: `PR #${num}`,
            url: prUrls[idx],
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: heads[idx], baseOid: BASE_OID },
            activity: { checks: "pending" },
          })),
        };

        for (const op of ops) {
          const idx = op.prIdx;
          const run = runtime.engine.listRuns(projectKey, 20).find((r) => r.prNumber === prNumbers[idx])!;
          if (op.kind === "snooze") {
            await runtime.command({
              action: "snooze_run",
              projectKey,
              runId: run.id,
              prNumber: prNumbers[idx],
              prUrl: prUrls[idx],
              snoozedUntil: clock + 7_200_000,
            });
          } else if (op.kind === "unsnooze") {
            await runtime.command({
              action: "snooze_run",
              projectKey,
              runId: run.id,
              prNumber: prNumbers[idx],
              prUrl: prUrls[idx],
              snoozedUntil: null,
            });
          } else if (op.kind === "queue_auto_merge") {
            if (lifecycles[idx] !== "open") continue;
            await runtime.command({
              action: "queue_client_auto_merge",
              projectKey,
              runId: run.id,
              prNumber: prNumbers[idx],
              prUrl: prUrls[idx],
              headOid: heads[idx],
            });
          } else if (op.kind === "cancel_auto_merge") {
            await runtime.command({ action: "cancel_client_auto_merge", projectKey, runId: run.id });
          } else if (op.kind === "head_push") {
            if (lifecycles[idx] !== "open") continue;
            heads[idx] = heads[idx] === HEAD_A ? HEAD_B : HEAD_A;
            runtime.engine.applyEvent(projectKey, run.id, {
              kind: "pr_observed",
              prNumber: prNumbers[idx],
              prUrl: prUrls[idx],
              headOid: heads[idx],
              lifecycle: "open",
              checksState: "pending",
              at: ++clock,
            });
          } else if (op.kind === "checks_pass") {
            if (lifecycles[idx] !== "open") continue;
            runtime.engine.applyEvent(projectKey, run.id, {
              kind: "pr_observed",
              prNumber: prNumbers[idx],
              prUrl: prUrls[idx],
              headOid: heads[idx],
              lifecycle: "open",
              mergeableState: "clean",
              checksState: "passed",
              at: ++clock,
            });
          } else if (op.kind === "close_pr") {
            if (lifecycles[idx] !== "open") continue;
            const openBefore = lifecycles.filter((l) => l === "open").length;
            const res = await runtime.command({
              action: "close_pr_and_settle",
              projectKey,
              runId: run.id,
              prNumber: prNumbers[idx],
              prUrl: prUrls[idx],
              settleThread: op.requestSettle,
            }) as FactoryAutopilotProjectSnapshot & { actionResult?: { settled?: boolean } };
            lifecycles[idx] = "closed";
            // Invariant 1: Close & Settle MUST NEVER settle when >1 PR was open on the thread.
            if (openBefore > 1) {
              expect(res.actionResult?.settled).toBe(false);
            }
          }

          // Check cross-layer invariants after every operation!
          const snap = await runtime.command({ action: "snapshot", projectKey, repository: REPO }) as FactoryAutopilotProjectSnapshot;
          // Invariant 2: semi_auto NEVER emits autonomous side effects.
          expect(observedEffects).toEqual([]);

          const openCount = lifecycles.filter((l) => l === "open").length;
          for (let i = 0; i < 2; i += 1) {
            const linked = snap.linkedThreadsByPrUrl?.[normalizeFactoryPrUrl(prUrls[i])!];
            expect(linked?.openPrCount).toBe(openCount);
            // Invariant 3: canCloseAndSettle is true iff this PR is the sole remaining open PR and thread is unsettled.
            expect(linked?.canCloseAndSettle).toBe(
              lifecycles[i] === "open" && openCount === 1 && threadSettledAt === undefined,
            );
            // Invariant 4: an armed clientMergeQueue always matches the current headOid (never stale after head_push).
            const r = snap.runs.find((x) => x.prNumber === prNumbers[i]);
            if (r?.clientMergeQueue?.status === "waiting") {
              expect(r.clientMergeQueue.headOid).toBe(heads[i]);
              expect(lifecycles[i]).toBe("open");
            }
          }

          // Invariant 5: partitionWalkthroughQueues excludes every closed PR and puts snoozed open PRs exclusively in snoozed.
          const rows = factoryRows(staleInventory, undefined, new Map(), snap.runs, snap.linkedThreadsByPrUrl ?? {});
          const partition = partitionWalkthroughQueues(rows.map(rowToWalkthroughCandidate), { now: clock });
          const activePrNums = [
            ...partition.queues.needs_you,
            ...partition.queues.ready_to_merge,
            ...partition.queues.backlog,
          ].map((x) => x.prNumber);
          const snoozedPrNums = partition.snoozed.map((x) => x.prNumber);
          for (let i = 0; i < 2; i += 1) {
            if (lifecycles[i] !== "open") {
              expect(activePrNums).not.toContain(prNumbers[i]);
              expect(snoozedPrNums).not.toContain(prNumbers[i]);
            } else if (threadSnoozedUntil && threadSnoozedUntil > clock) {
              expect(activePrNums).not.toContain(prNumbers[i]);
              expect(snoozedPrNums).toContain(prNumbers[i]);
            } else {
              expect(activePrNums).toContain(prNumbers[i]);
              expect(snoozedPrNums).not.toContain(prNumbers[i]);
            }
          }
        }
      }),
      { numRuns: 5 },
    );
  });
});
