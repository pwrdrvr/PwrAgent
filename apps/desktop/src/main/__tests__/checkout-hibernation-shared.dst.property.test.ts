import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CHECKOUT_HIBERNATION_POLICY,
  isThreadCheckoutHibernated,
  type DesktopCheckoutHibernationPolicy,
} from "@pwragent/shared/checkout-hibernation-policy";
import { DEFAULT_THREAD_ARCHIVE_POLICY } from "@pwragent/shared/thread-archive-policy";
import {
  buildThreadIdentityKey,
  type ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerThreadSummary,
  WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  hibernationKeepReason,
  hibernationTarget,
  resolveSharedHibernationCoOwners,
  SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
} from "../app-server/checkout-hibernation";
import { CheckoutPathOwners } from "../app-server/checkout-path-owners";
import { describeHibernatedThreadWorkspace, detectMissingThreadWorkspace } from "../app-server/missing-thread-workspace";
import {
  ThreadArchiveCoordinator,
  type ThreadArchiveCoordinatorHost,
} from "../app-server/thread-archive-coordinator";
import { ThreadArchiveSweeper, type ThreadArchiveCandidate } from "../app-server/thread-archive-sweeper";
import { ThreadInfoStore } from "../app-server/thread-info-store";
import { ThreadMaintenanceService } from "../app-server/thread-maintenance-service";
import { PendingEnvironmentLaunchStore } from "../app-server/pending-environment-launch-store";
import type { RegistryContext } from "../app-server/registry-context";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const REPO = "/fixture/repo";
const WORKTREE = "/fixture/.pwragent/worktrees/shared/repo";
const SNAPSHOT_REF = "refs/pwragent/snapshots/shared-1";
const POLICY: DesktopCheckoutHibernationPolicy = {
  ...DEFAULT_CHECKOUT_HIBERNATION_POLICY,
  enabled: true,
  idleDays: 7,
  maxSnapshotMb: 100,
  removeRebuildableOutput: true,
  restoreOn: "send",
};

const inspectWorkspaceMock = vi.hoisted(() => vi.fn(async () => ({ files: 0, bytes: 0 })));
vi.mock("../app-server/checkout-hibernation-workspace", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app-server/checkout-hibernation-workspace")>(),
  inspectHibernationWorkspace: inspectWorkspaceMock,
}));

const openTerminalsMock = vi.hoisted(() => vi.fn(() => false));
vi.mock("../terminal/worktree-terminals", () => ({
  hasWorktreeTerminalsOpenIn: openTerminalsMock,
}));

vi.mock("../app-server/archive-candidate-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-server/archive-candidate-discovery")>();
  return {
    ...actual,
    archiveCandidateCheckpoint: (
      assertCurrent: () => void,
      _effects?: unknown,
      signal?: AbortSignal,
    ) => actual.archiveCandidateCheckpoint(
      assertCurrent,
      { now: () => 0, rest: async () => {}, yieldToHost: async () => {} },
      signal,
    ),
  };
});

afterEach(() => {
  inspectWorkspaceMock.mockReset();
  inspectWorkspaceMock.mockResolvedValue({ files: 0, bytes: 0 });
  openTerminalsMock.mockReset();
  openTerminalsMock.mockReturnValue(false);
});

type MemberSpec = {
  backend: AppServerBackendKind;
  threadId: string;
  kind: "worktree" | "local";
};

const MEMBERS: readonly MemberSpec[] = [
  { backend: "codex", threadId: "parent-1", kind: "worktree" },
  { backend: "claude", threadId: "child-1", kind: "local" },
  { backend: "claude", threadId: "child-2", kind: "local" },
];

function makeThreadSummary(spec: MemberSpec, updatedAt: number): AppServerThreadSummary {
  return {
    id: spec.threadId,
    source: spec.backend,
    title: spec.threadId,
    titleSource: "explicit",
    projectKey: WORKTREE,
    updatedAt,
    threadStatus: "notLoaded",
    linkedDirectories: [
      spec.kind === "worktree"
        ? { id: WORKTREE, kind: "worktree", label: "repo", path: REPO, worktreePath: WORKTREE }
        : { id: WORKTREE, kind: "local", label: "repo", path: WORKTREE },
    ],
  };
}

function makeHibernatedSnapshot(spec: MemberSpec, hibernatedAt: number): WorktreeSnapshotSummary {
  return {
    id: `snap:${WORKTREE}`,
    backend: spec.backend,
    threadId: spec.threadId,
    worktreePath: WORKTREE,
    repositoryPath: REPO,
    snapshotRef: SNAPSHOT_REF,
    snapshotCommit: "deadbeef",
    sourceBranch: "fix/shared",
    sourceHead: "deadbeef",
    createdAt: hibernatedAt,
    hibernatedAt,
    state: "hibernated",
    ignoredFilesExcluded: true,
  };
}

function createDstCoordinator(options: {
  scheduler: fc.Scheduler;
  now: () => number;
  initialHibernated: boolean;
  failFirstRecreate?: boolean;
}) {
  const { scheduler, now } = options;
  const overlays = new Map<string, ThreadOverlayState>();
  const threads = new Map<string, AppServerThreadSummary>();
  const updatedAt = now() - 60_000;
  const settledAt = now() - SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 60_000;

  for (const spec of MEMBERS) {
    const key = buildThreadIdentityKey(spec.backend, spec.threadId);
    threads.set(key, makeThreadSummary(spec, updatedAt));
    overlays.set(key, {
      backend: spec.backend,
      threadId: spec.threadId,
      executionMode: "default",
      extraLinkedDirectories: [],
      settledAt,
      ...(options.initialHibernated ? { worktreeSnapshots: [makeHibernatedSnapshot(spec, settledAt)] } : {}),
    });
  }

  let onDisk = !options.initialHibernated;
  let recreateAttempts = 0;
  let recreateSuccesses = 0;
  let hibernateRemoves = 0;
  let snapshotCommits = 0;
  let failedOnce = false;

  const upsertSync = (entry: { backend: AppServerBackendKind; threadId: string; snapshot: WorktreeSnapshotSummary }): ThreadOverlayState => {
    const key = buildThreadIdentityKey(entry.backend, entry.threadId);
    const current = overlays.get(key) ?? {
      backend: entry.backend,
      threadId: entry.threadId,
      executionMode: "default",
      extraLinkedDirectories: [],
    };
    const next: ThreadOverlayState = {
      ...current,
      worktreeSnapshots: [
        ...(current.worktreeSnapshots ?? []).filter((item) => item.id !== entry.snapshot.id),
        entry.snapshot,
      ],
    };
    overlays.set(key, next);
    return next;
  };

  const context = {
    lifecycle: { closed: false },
    emit: async () => {},
    stores: {
      threads: {
        getThreadOverlayState: async (ref: { backend: AppServerBackendKind; threadId: string }) =>
          await scheduler.schedule(Promise.resolve(overlays.get(buildThreadIdentityKey(ref.backend, ref.threadId))), `getOverlay:${ref.threadId}`),
        getThreadOverlayStates: async ({ backend, threadIds }: { backend: AppServerBackendKind; threadIds: string[] }) => {
          const out: Record<string, ThreadOverlayState | undefined> = {};
          for (const threadId of threadIds) out[threadId] = overlays.get(buildThreadIdentityKey(backend, threadId));
          return await scheduler.schedule(Promise.resolve(out), `getOverlays:${backend}`);
        },
        getThreadListingOverlayStates: async ({ backend, threadIds }: { backend: AppServerBackendKind; threadIds: string[] }) => {
          const out: Record<string, ThreadOverlayState | undefined> = {};
          for (const threadId of threadIds) out[threadId] = overlays.get(buildThreadIdentityKey(backend, threadId));
          return await scheduler.schedule(Promise.resolve(out), `getListingOverlays:${backend}`);
        },
      },
      archive: {
        upsertWorktreeSnapshot: async (entry: { backend: AppServerBackendKind; threadId: string; snapshot: WorktreeSnapshotSummary }) =>
          await scheduler.schedule(Promise.resolve().then(() => {
            snapshotCommits += 1;
            return upsertSync(entry);
          }), `upsertOne:${entry.threadId}`),
        upsertWorktreeSnapshots: async (entries: ReadonlyArray<{ backend: AppServerBackendKind; threadId: string; snapshot: WorktreeSnapshotSummary }>) =>
          await scheduler.schedule(Promise.resolve().then(() => {
            snapshotCommits += 1;
            return entries.map((entry) => upsertSync(entry));
          }), `upsertMany:${entries.length}`),
        listThreadArchiveStatesFor: async (_records: unknown, refs: string[]) =>
          await scheduler.schedule(Promise.resolve(
            [...overlays.values()].filter((state) =>
              (state.worktreeSnapshots ?? []).some((snap) => refs.includes(snap.snapshotRef))),
          ), `listArchiveStatesFor`),
        setThreadKeepCheckoutAwake: async (params: { backend: AppServerBackendKind; threadId: string; keepAwake: boolean }) => {
          const key = buildThreadIdentityKey(params.backend, params.threadId);
          const current = overlays.get(key)!;
          const next = { ...current, keepCheckoutAwake: params.keepAwake };
          overlays.set(key, next);
          return next;
        },
      },
      pullRequests: {
        listAllActivePrStatusWatches: async () => [],
        listActiveThreadPrStatusWatches: async () => [],
        readPrStatusCache: async () => ({}),
      },
      subAgents: {
        listActiveThreadSubAgents: async () => [],
        listArchiveActiveSubAgentThreadIds: async () => [],
      },
    },
    providers: {
      codex: {
        listArchiveCleanupThreadsPage: async ({ archived }: { archived: boolean }) => ({
          threads: archived ? [] : [...threads.values()].filter((t) => t.source === "codex"),
        }),
      },
      claude: {
        listThreads: async ({ archived }: { archived?: boolean } = {}) =>
          archived ? [] : [...threads.values()].filter((t) => t.source === "claude"),
        readThreadSummary: async (threadId: string) =>
          await scheduler.schedule(Promise.resolve(threads.get(buildThreadIdentityKey("claude", threadId))), `readClaude:${threadId}`),
        hasLiveSession: () => false,
      },
      acp: {
        archiveCleanupBackendIds: async () => [],
      },
    },
  } as unknown as RegistryContext;

  const host = {
    runtimeInstanceId: "dst-owner",
    isBootstrapModeFn: () => false,
    isCodexBootstrapDeferredFn: () => false,
    subAgentStartupReconciliation: Promise.resolve(),
    stoppingRunningTurnsForShutdown: false,
    codexBackgroundTerminals: new Map(),
    pendingServerRequests: new Map(),
    pendingStartedThreads: new Map(),
    pendingEnvironmentLaunchStore: new PendingEnvironmentLaunchStore(),
    threadHandoffReservations: new Set<string>(),
    threadInfoStore: new ThreadInfoStore(),
    threadLifecycleLocks: new PerKeyAsyncLock(),
    threadListCacheOwnerId: "dst-owner",
    threadStarts: { hasPending: () => false },
    threadTurnQueue: { getQueuedEntries: () => [], scheduleThreadDrain: () => {} },
    getCachedThreadSummary: (ref: { backend: AppServerBackendKind; threadId: string }) =>
      threads.get(buildThreadIdentityKey(ref.backend, ref.threadId)),
    withCodexThreadClient: async <T,>(_threadId: string, work: (client: { readThreadSummary: (id: string) => Promise<AppServerThreadSummary | undefined> }) => Promise<T>) =>
      await work({
        readThreadSummary: async (id: string) =>
          await scheduler.schedule(Promise.resolve(threads.get(buildThreadIdentityKey("codex", id))), `readCodex:${id}`),
      }),
    withGoalHibernation: async <T,>(_id: unknown, work: () => Promise<T>) => await work(),
    acpWorktreeRepositoryResolver: async (cwd: string) =>
      path.resolve(cwd) === path.resolve(WORKTREE)
        ? { id: WORKTREE, kind: "worktree" as const, label: "repo", path: REPO, worktreePath: WORKTREE }
        : undefined,
    invalidateThreadListCache: () => {},
    publishLocalEvent: async () => {},
    threadHasActiveTurn: () => false,
    threadHasBlockingWorkspaceMove: () => false,
    resolveThreadEnvironmentCwd: async () => WORKTREE,
    worktreeRecoveryService: {
      recreate: async () => await scheduler.schedule(Promise.resolve().then(() => {
        recreateAttempts += 1;
        if (options.failFirstRecreate && !failedOnce) {
          failedOnce = true;
          return { status: "failed" as const, reason: "git-error" as const, message: "transient recreate failure" };
        }
        // Recreating an already-present checkout is a real bug that would fail in Git.
        if (onDisk) {
          return { status: "failed" as const, reason: "path-exists" as const, message: "checkout already exists on disk" };
        }
        onDisk = true;
        recreateSuccesses += 1;
        return { status: "restored" as const, checkpoint: { restored: true }, warnings: [] };
      }), "recreate"),
    },
    worktreeArchiveService: {
      hibernate: async (params: { backend: AppServerBackendKind; threadId: string; beforeRemove: () => Promise<() => void> }) => {
        const assertCurrent = await params.beforeRemove();
        await scheduler.schedule(Promise.resolve(), "beforeHibernateRemove");
        assertCurrent();
        onDisk = false;
        hibernateRemoves += 1;
        return makeHibernatedSnapshot({ backend: params.backend, threadId: params.threadId, kind: "worktree" }, now());
      },
    },
  } as unknown as ThreadArchiveCoordinatorHost;

  const coordinator = new ThreadArchiveCoordinator(
    context,
    {
      managedMaintenanceRoots: async () => ["/fixture/.pwragent/worktrees"],
      readThreadArchivePolicy: () => DEFAULT_THREAD_ARCHIVE_POLICY,
      readCheckoutHibernationPolicy: () => POLICY,
      worktreeContainerService: {
        containerPath: async () => undefined,
        comparisonPaths: (p: string) => [p],
        worktreeComparisonPaths: (p: string) => [p],
      } as never,
    },
    {},
    () => host,
  );

  return {
    coordinator,
    overlays,
    threads,
    stats: () => ({ onDisk, recreateAttempts, recreateSuccesses, hibernateRemoves, snapshotCommits }),
  };
}

describe("DST: shared settled checkout hibernation & coordinated restore", () => {
  it("never double-recreates or leaves stale hibernated siblings under arbitrary concurrent wake interleavings", async () => {
    const clock = createSimulatedClock(Date.UTC(2026, 11, 1, 12, 0, 0));
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.shuffledSubarray([...MEMBERS], { minLength: 2, maxLength: 3 }),
          fc.boolean(),
          async (scheduler, wakers, failFirstRecreate) => {
            const harness = createDstCoordinator({
              scheduler,
              now: clock.now,
              initialHibernated: true,
              failFirstRecreate,
            });
            let doneCount = 0;
            const outcomes: Array<string> = [];
            for (const member of wakers) {
              void harness.coordinator.ensureCheckoutAwake({ backend: member.backend, threadId: member.threadId })
                .then(
                  () => { outcomes.push("ok"); doneCount += 1; },
                  (error) => { outcomes.push(error instanceof Error ? error.message : String(error)); doneCount += 1; },
                );
            }
            await drainSchedulerUntil(scheduler, () => doneCount === wakers.length);

            const stats = harness.stats();
            if (failFirstRecreate) {
              // At least one wake saw the transient failure; either a second
              // concurrent waker succeeded on retry (restoring everyone once)
              // or every waker failed cleanly without mutating any snapshot.
              if (stats.recreateSuccesses === 0) {
                expect(stats.onDisk).toBe(false);
                expect(stats.snapshotCommits).toBe(0);
                for (const member of MEMBERS) {
                  const snap = harness.overlays.get(buildThreadIdentityKey(member.backend, member.threadId))?.worktreeSnapshots?.[0];
                  expect(snap?.state).toBe("hibernated");
                }
                return;
              }
            }

            // Universal invariants once a restore succeeds:
            expect(outcomes.some((o) => o === "checkout already exists on disk")).toBe(false);
            expect(stats.onDisk).toBe(true);
            expect(stats.recreateSuccesses).toBe(1);
            expect(stats.snapshotCommits).toBe(1);
            for (const member of MEMBERS) {
              const snap = harness.overlays.get(buildThreadIdentityKey(member.backend, member.threadId))?.worktreeSnapshots?.[0];
              expect(snap?.state).toBe("restored");
              expect(snap?.restoredAt).toBeDefined();
            }
          },
        ),
        { numRuns: dstRunCount(25) },
      );
    } finally {
      clock.restore();
    }
  });

  it("aborts shared hibernation safely when any co-owner is cancelled, unsettled, kept awake, or joined by an unlocked intruder mid-flight", async () => {
    const clock = createSimulatedClock(Date.UTC(2026, 11, 1, 12, 0, 0));
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.constantFrom("none" as const, "cancel-child" as const, "unsettle-child" as const, "keep-awake-child" as const, "unlocked-intruder" as const),
          async (scheduler, fault) => {
            const harness = createDstCoordinator({
              scheduler,
              now: clock.now,
              initialHibernated: false,
            });
            const candidates: ThreadArchiveCandidate[] = MEMBERS.map((spec) => ({
              thread: {
                ...harness.threads.get(buildThreadIdentityKey(spec.backend, spec.threadId))!,
                linkedDirectories: [{ id: WORKTREE, kind: "worktree", label: "repo", path: REPO, worktreePath: WORKTREE }],
              },
              overlay: harness.overlays.get(buildThreadIdentityKey(spec.backend, spec.threadId)),
            }));
            const [parent, child1, child2] = candidates;
            const boundary = harness.coordinator as unknown as {
              hibernateIdleCheckout(
                candidate: ThreadArchiveCandidate,
                policy: DesktopCheckoutHibernationPolicy,
                options?: { coOwners?: readonly ThreadArchiveCandidate[] },
              ): Promise<boolean | string>;
            };

            let result: boolean | string | undefined;
            let error: unknown;
            let finished = false;
            void boundary.hibernateIdleCheckout(parent!, POLICY, { coOwners: [child1!, child2!] })
              .then((outcome) => { result = outcome; finished = true; }, (err) => { error = err; finished = true; });

            if (fault !== "none") {
              void scheduler.schedule(Promise.resolve().then(() => {
                if (fault === "cancel-child") {
                  harness.coordinator.cancelAutomaticArchive("claude", "child-1");
                } else if (fault === "unsettle-child") {
                  const key = buildThreadIdentityKey("claude", "child-2");
                  const current = harness.overlays.get(key)!;
                  harness.overlays.set(key, { ...current, settledAt: undefined });
                } else if (fault === "keep-awake-child") {
                  const key = buildThreadIdentityKey("claude", "child-1");
                  const current = harness.overlays.get(key)!;
                  harness.overlays.set(key, { ...current, keepCheckoutAwake: true });
                } else if (fault === "unlocked-intruder") {
                  const intruderSpec: MemberSpec = { backend: "codex", threadId: "intruder-1", kind: "worktree" };
                  const key = buildThreadIdentityKey(intruderSpec.backend, intruderSpec.threadId);
                  harness.threads.set(key, makeThreadSummary(intruderSpec, clock.now()));
                  harness.overlays.set(key, {
                    backend: "codex",
                    threadId: "intruder-1",
                    executionMode: "default",
                    extraLinkedDirectories: [],
                    settledAt: clock.now() - SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 60_000,
                  });
                }
              }), `fault:${fault}`);
            }

            await drainSchedulerUntil(scheduler, () => finished);
            if (error) throw error;
            const stats = harness.stats();

            if (fault === "none") {
              expect(result).toBe(true);
              expect(stats.onDisk).toBe(false);
              expect(stats.hibernateRemoves).toBe(1);
              expect(stats.snapshotCommits).toBe(1);
              for (const member of MEMBERS) {
                const snap = harness.overlays.get(buildThreadIdentityKey(member.backend, member.threadId))?.worktreeSnapshots?.[0];
                expect(snap?.state).toBe("hibernated");
                expect(snap?.snapshotRef).toBe(SNAPSHOT_REF);
              }
            } else if (result === true) {
              // Fault may legally be scheduled strictly AFTER removal already committed.
              expect(stats.onDisk).toBe(false);
              expect(stats.hibernateRemoves).toBe(1);
              expect(stats.snapshotCommits).toBe(1);
            } else {
              // Any fault observed before removal keeps the checkout intact with zero snapshot writes.
              expect(stats.onDisk).toBe(true);
              expect(stats.hibernateRemoves).toBe(0);
              expect(stats.snapshotCommits).toBe(0);
            }
          },
        ),
        { numRuns: dstRunCount(25) },
      );
    } finally {
      clock.restore();
    }
  });
});

describe("MBT: stateful shared-checkout lifecycle across ThreadArchiveSweeper", () => {
  type ModelCommand =
    | { kind: "settle"; member: number }
    | { kind: "unsettle"; member: number }
    | { kind: "keepAwake"; member: number; value: boolean }
    | { kind: "busy"; member: number; value: boolean }
    | { kind: "advance"; deltaMs: number }
    | { kind: "sweep" }
    | { kind: "wake"; member: number };

  const commandArb: fc.Arbitrary<ModelCommand> = fc.oneof(
    fc.record({ kind: fc.constant("settle" as const), member: fc.integer({ min: 0, max: 2 }) }),
    fc.record({ kind: fc.constant("unsettle" as const), member: fc.integer({ min: 0, max: 2 }) }),
    fc.record({ kind: fc.constant("keepAwake" as const), member: fc.integer({ min: 0, max: 2 }), value: fc.boolean() }),
    fc.record({ kind: fc.constant("busy" as const), member: fc.integer({ min: 0, max: 2 }), value: fc.boolean() }),
    fc.record({ kind: fc.constant("advance" as const), deltaMs: fc.constantFrom(-60_000, 5 * 60_000, SETTLED_CHECKOUT_HIBERNATION_GRACE_MS) }),
    fc.constant({ kind: "sweep" as const }),
    fc.record({ kind: fc.constant("wake" as const), member: fc.integer({ min: 0, max: 2 }) }),
  );

  it("keeps disk presence, sweeper tallies, and per-member hibernation visibility aligned with the oracle", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(commandArb, { minLength: 4, maxLength: 18, size: "max" }),
        async (commands) => {
          let now = Date.UTC(2026, 11, 1, 12, 0, 0);
          let onDisk = true;
          const state = MEMBERS.map((spec) => ({
            spec,
            settledAt: undefined as number | undefined,
            keepAwake: false,
            busy: false,
            updatedAt: now - 60_000,
            snapshots: [] as WorktreeSnapshotSummary[],
          }));

          const buildCandidates = (): ThreadArchiveCandidate[] =>
            state.map((entry) => ({
              thread: {
                ...makeThreadSummary(entry.spec, entry.updatedAt),
                // When on disk, maintenanceThreadWorkspace resolves linkedDirectories to kind: "worktree".
                ...(onDisk ? { linkedDirectories: [{ id: WORKTREE, kind: "worktree", label: "repo", path: REPO, worktreePath: WORKTREE }] } : {}),
              },
              overlay: {
                backend: entry.spec.backend,
                threadId: entry.spec.threadId,
                executionMode: "default",
                extraLinkedDirectories: [],
                ...(entry.settledAt !== undefined ? { settledAt: entry.settledAt } : {}),
                ...(entry.keepAwake ? { keepCheckoutAwake: true } : {}),
                worktreeSnapshots: entry.snapshots,
              },
            }));

          const isBusy = (candidate: ThreadArchiveCandidate) =>
            state.some((entry) => entry.spec.backend === candidate.thread.source && entry.spec.threadId === candidate.thread.id && entry.busy);

          const sweeper = new ThreadArchiveSweeper({
            listCandidates: async () => buildCandidates(),
            onError: (error) => { throw error; },
            hibernation: {
              getPolicy: () => POLICY,
              keepReason: (candidate, _all, policy, _now, owners) => {
                const target = hibernationTarget(candidate);
                if ("keep" in target) return { keep: target.keep };
                const shared = resolveSharedHibernationCoOwners(candidate, target.worktreePath, owners, now, isBusy, { includeCoOwners: false });
                return {
                  target: target.worktreePath,
                  keep: hibernationKeepReason(candidate, now, policy, { busy: isBusy(candidate), sharedPath: shared.shared }),
                };
              },
              inspectWorkspace: async () => (onDisk ? undefined : "Checkout missing"),
              hibernate: async () => {
                onDisk = false;
                for (const entry of state) {
                  entry.snapshots = [makeHibernatedSnapshot(entry.spec, now)];
                }
                return true;
              },
            },
          });

          for (const cmd of commands) {
            if (cmd.kind === "settle") {
              state[cmd.member]!.settledAt = now;
            } else if (cmd.kind === "unsettle") {
              state[cmd.member]!.settledAt = undefined;
            } else if (cmd.kind === "keepAwake") {
              state[cmd.member]!.keepAwake = cmd.value;
            } else if (cmd.kind === "busy") {
              state[cmd.member]!.busy = cmd.value;
            } else if (cmd.kind === "advance") {
              now += cmd.deltaMs;
            } else if (cmd.kind === "wake") {
              if (!onDisk) {
                onDisk = true;
                for (const entry of state) {
                  entry.snapshots = entry.snapshots.map((snap) => ({ ...snap, state: "restored", restoredAt: now }));
                }
              }
            } else if (cmd.kind === "sweep") {
              const wasOnDisk = onDisk;
              const expectedHibernate = wasOnDisk && state.every((entry) =>
                !entry.keepAwake
                && !entry.busy
                && entry.settledAt !== undefined
                && now - entry.settledAt >= SETTLED_CHECKOUT_HIBERNATION_GRACE_MS);
              await sweeper.sweep({ manual: true });
              const tally = sweeper.getStatus().hibernation!;
              expect(tally.kept["Checkout missing"]).toBeUndefined();
              expect(tally.hibernated).toBe(expectedHibernate ? 1 : 0);
              expect(onDisk).toBe(wasOnDisk && !expectedHibernate);
            }

            // UI visibility oracle: every member (including `kind: "local"` Claude children)
            // agrees on whether the checkout is hibernated.
            for (const entry of state) {
              const summary = {
                ...makeThreadSummary(entry.spec, entry.updatedAt),
                worktreeSnapshots: entry.snapshots,
              };
              expect(isThreadCheckoutHibernated(summary)).toBe(!onDisk);
              expect(Boolean(describeHibernatedThreadWorkspace(summary))).toBe(!onDisk);
            }
          }
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });
});

describe("Scaling: O(k) shared-checkout eligibility and deduplicated maintenance scan", () => {
  it("evaluates k co-owners sharing one worktree in O(k) busy checks, never O(k^2), and scans 1 deduplicated row", async () => {
    const now = Date.UTC(2026, 11, 1, 12, 0, 0);
    const settledAt = now - SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 60_000;

    for (const k of [50, 100, 200]) {
      for (const allSettled of [true, false]) {
        const candidates: ThreadArchiveCandidate[] = Array.from({ length: k }, (_, index) => ({
          thread: {
            id: `t-${index}`,
            source: index === 0 ? "codex" : "claude",
            title: `Thread ${index}`,
            titleSource: "explicit",
            projectKey: WORKTREE,
            updatedAt: now - 60_000,
            threadStatus: "notLoaded",
            linkedDirectories: [{ id: WORKTREE, kind: "worktree", label: "repo", path: REPO, worktreePath: WORKTREE }],
          },
          overlay: {
            backend: index === 0 ? "codex" : "claude",
            threadId: `t-${index}`,
            executionMode: "default",
            extraLinkedDirectories: [],
            ...(index > 0 ? { parentThreadId: "t-0", parentThreadBackend: "codex" as const } : {}),
            // When testing the blocked regime, leave the LAST thread unsettled (worst-case linear scan).
            ...(allSettled || index < k - 1 ? { settledAt } : {}),
          },
        }));

        const owners = new CheckoutPathOwners<ThreadArchiveCandidate>(candidates);
        let busyCalls = 0;
        const isBusy = () => { busyCalls += 1; return false; };
        for (const candidate of candidates) {
          const result = resolveSharedHibernationCoOwners(candidate, WORKTREE, owners, now, isBusy, { includeCoOwners: false });
          expect(result.shared).toBe(!allSettled);
        }
        // Pre-fix O(k^2) made k*(k-1) calls (39,800 at k=200); memoized per-path cache makes <= k calls.
        expect(busyCalls).toBeLessThanOrEqual(k);

        if (allSettled && k === 100) {
          let inspectCalls = 0;
          const service = new ThreadMaintenanceService({
            getPolicy: () => DEFAULT_THREAD_ARCHIVE_POLICY,
            snapshotLimitBytes: 100 * 1024 * 1024,
            now: () => now,
            listCandidates: async () => candidates,
            resolveProject: async () => REPO,
            refreshCandidate: async (candidate) => candidate,
            isBusy: () => false,
            auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0 }),
            archiveFamily: async () => true,
            removeArchivedCheckouts: async () => ({ removed: [], kept: [], failed: [], emptyFoldersRemoved: 0, emptyFoldersFailed: [] }),
            isManagedCheckoutPath: () => true,
            trashItem: async () => {},
            hibernation: {
              getPolicy: () => POLICY,
              keepReason: (candidate, _all, policy, scanNow, scanOwners) => {
                const target = hibernationTarget(candidate);
                if ("keep" in target) return { keep: target.keep };
                const shared = resolveSharedHibernationCoOwners(candidate, target.worktreePath, scanOwners, scanNow, isBusy, { includeCoOwners: false });
                return { target: target.worktreePath, keep: hibernationKeepReason(candidate, scanNow, policy, { busy: false, sharedPath: shared.shared }) };
              },
              inspect: async () => { inspectCalls += 1; return { files: 0, bytes: 0 }; },
              hibernate: async () => true,
            },
          });
          const scan = await service.scan({ steps: ["hibernate"] });
          expect(scan.hibernate?.items).toHaveLength(1);
          expect(scan.hibernate?.items[0]?.threadId).toBe("t-0");
          expect(inspectCalls).toBe(1);
        }
      }
    }
  });
});

describe("Review regression guards: native sub-agent tallies, live busy recheck, and local co-owner missing-workspace recovery", () => {
  it("does not double-count a settled shared checkout when an idle native sub-agent precedes its parent", async () => {
    const now = Date.UTC(2026, 11, 1, 12, 0, 0);
    const settledAt = now - SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 60_000;
    const parent: ThreadArchiveCandidate = {
      thread: {
        id: "parent-1",
        source: "codex",
        title: "Settled parent",
        titleSource: "explicit",
        projectKey: WORKTREE,
        updatedAt: now - 60_000,
        threadStatus: "notLoaded",
        linkedDirectories: [{ id: WORKTREE, kind: "worktree", label: "repo", path: REPO, worktreePath: WORKTREE }],
      },
      overlay: {
        backend: "codex",
        threadId: "parent-1",
        executionMode: "default",
        extraLinkedDirectories: [],
        settledAt,
      },
    };
    const nativeChild: ThreadArchiveCandidate = {
      thread: {
        id: "native-1",
        source: "codex",
        title: "Native child",
        titleSource: "explicit",
        projectKey: WORKTREE,
        updatedAt: now - 60_000,
        threadStatus: "notLoaded",
        codexNativeSubAgent: { parentThreadId: "parent-1" },
        linkedDirectories: [{ id: WORKTREE, kind: "worktree", label: "repo", path: REPO, worktreePath: WORKTREE }],
      },
      overlay: {
        backend: "codex",
        threadId: "native-1",
        executionMode: "default",
        extraLinkedDirectories: [],
      },
    };
    // Native sub-agent intentionally listed BEFORE its settled parent.
    const candidates = [nativeChild, parent];
    const isBusy = () => false;
    const keepReason = (
      candidate: ThreadArchiveCandidate,
      _all: readonly ThreadArchiveCandidate[],
      policy: DesktopCheckoutHibernationPolicy,
      evalNow: number,
      owners: CheckoutPathOwners<ThreadArchiveCandidate>,
    ) => {
      const target = hibernationTarget(candidate);
      if ("keep" in target) return { keep: target.keep };
      const shared = resolveSharedHibernationCoOwners(candidate, target.worktreePath, owners, evalNow, isBusy, { includeCoOwners: false });
      return {
        target: target.worktreePath,
        keep: hibernationKeepReason(candidate, evalNow, policy, { busy: false, sharedPath: shared.shared }),
      };
    };

    const sweeper = new ThreadArchiveSweeper({
      listCandidates: async () => candidates,
      onError: (error) => { throw error; },
      hibernation: {
        getPolicy: () => POLICY,
        keepReason,
        inspectWorkspace: async () => undefined,
        hibernate: async () => true,
      },
    });
    await sweeper.sweep({ manual: true });
    expect(sweeper.getStatus().hibernation).toMatchObject({ checked: 1, hibernated: 1, kept: {} });

    const service = new ThreadMaintenanceService({
      getPolicy: () => DEFAULT_THREAD_ARCHIVE_POLICY,
      snapshotLimitBytes: 100 * 1024 * 1024,
      now: () => now,
      listCandidates: async () => candidates,
      resolveProject: async () => REPO,
      refreshCandidate: async (candidate) => candidate,
      isBusy,
      auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0 }),
      archiveFamily: async () => true,
      removeArchivedCheckouts: async () => ({ removed: [], kept: [], failed: [], emptyFoldersRemoved: 0, emptyFoldersFailed: [] }),
      isManagedCheckoutPath: () => true,
      trashItem: async () => {},
      hibernation: {
        getPolicy: () => POLICY,
        keepReason,
        inspect: async () => ({ files: 0, bytes: 0 }),
        hibernate: async () => true,
      },
    });
    const scan = await service.scan({ steps: ["hibernate"] });
    expect(scan.hibernate?.items.map((item) => item.threadId)).toEqual(["parent-1"]);
    expect(scan.hibernate?.kept).toEqual({});
    expect(scan.hibernate?.notIdleYet).toBe(0);
    expect(scan.hibernate?.coverage?.excluded ?? []).toEqual([]);
  });

  it("re-evaluates live co-owner isBusy inside assertCurrent even when Date.now() does not advance", async () => {
    const fixedNow = Date.UTC(2026, 11, 1, 12, 0, 0);
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), async (scheduler) => {
          let childBusy = false;
          const harness = createDstCoordinator({ scheduler, now: () => fixedNow, initialHibernated: false });
          const internalHost = (harness.coordinator as unknown as { host: () => ThreadArchiveCoordinatorHost }).host();
          internalHost.threadHasActiveTurn = (threadId, backend) => backend === "claude" && threadId === "child-1" && childBusy;
          // Flip child-1 to busy while inspectHibernationWorkspace runs, at the exact same timestamp.
          inspectWorkspaceMock.mockImplementationOnce(async () => {
            childBusy = true;
            return { files: 0, bytes: 0 };
          });
          const parentCandidate: ThreadArchiveCandidate = {
            thread: harness.threads.get("codex:parent-1")!,
            overlay: harness.overlays.get("codex:parent-1"),
          };
          const coOwners: ThreadArchiveCandidate[] = [
            { thread: harness.threads.get("claude:child-1")!, overlay: harness.overlays.get("claude:child-1") },
            { thread: harness.threads.get("claude:child-2")!, overlay: harness.overlays.get("claude:child-2") },
          ];
          const boundary = harness.coordinator as unknown as {
            hibernateIdleCheckout(
              candidate: ThreadArchiveCandidate,
              policy: DesktopCheckoutHibernationPolicy,
              options?: { coOwners?: readonly ThreadArchiveCandidate[] },
            ): Promise<boolean | string>;
          };
          let outcome: boolean | string | undefined;
          let done = false;
          void boundary.hibernateIdleCheckout(parentCandidate, POLICY, { coOwners })
            .then((res) => { outcome = res; done = true; });
          await drainSchedulerUntil(scheduler, () => done);
          expect(outcome).toBe("Shared with another thread");
          expect(harness.stats().hibernateRemoves).toBe(0);
          expect(harness.stats().onDisk).toBe(true);
        }),
        { numRuns: 1 },
      );
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("invalidates derived shared-group cache across sweeper pace() yields under a frozen clock", async () => {
    const fixedNow = Date.UTC(2026, 11, 1, 12, 0, 0);
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const settledAt = fixedNow - SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 60_000;
      const fillers: ThreadArchiveCandidate[] = Array.from({ length: 64 }, (_, i) => ({
        thread: {
          id: `filler-${i}`,
          source: "codex",
          title: `Filler ${i}`,
          titleSource: "explicit",
          projectKey: `/fixture/filler-${i}`,
          updatedAt: fixedNow - 60_000,
          threadStatus: "notLoaded",
          linkedDirectories: [{ id: `f-${i}`, kind: "local", label: "f", path: `/fixture/filler-${i}` }],
        },
      }));
      const makeShared = (id: string): ThreadArchiveCandidate => ({
        thread: {
          id,
          source: "codex",
          title: id,
          titleSource: "explicit",
          projectKey: WORKTREE,
          updatedAt: fixedNow - 60_000,
          threadStatus: "notLoaded",
          linkedDirectories: [{ id: WORKTREE, kind: "worktree", label: "repo", path: REPO, worktreePath: WORKTREE }],
        },
        overlay: { backend: "codex", threadId: id, executionMode: "default", extraLinkedDirectories: [], settledAt },
      });
      // First candidate populates the cache at fixedNow; 64 fillers trigger a pace() yield;
      // second shared candidate runs after the yield while child flips busy at the exact same timestamp.
      const first = makeShared("shared-a");
      const second = makeShared("shared-b");
      let busy = false;
      const isBusy = (candidate: ThreadArchiveCandidate) => candidate.thread.id === "shared-a" && busy;
      const seenShared: boolean[] = [];
      const sweeper = new ThreadArchiveSweeper({
        listCandidates: async () => [first, ...fillers, second],
        onError: (error) => { throw error; },
        hibernation: {
          getPolicy: () => POLICY,
          keepReason: (candidate, _all, _policy, evalNow, owners) => {
            if (candidate.thread.id === "filler-62") busy = true;
            const target = hibernationTarget(candidate);
            if ("keep" in target) return { keep: target.keep };
            const shared = resolveSharedHibernationCoOwners(candidate, target.worktreePath, owners, evalNow, isBusy, { includeCoOwners: false });
            seenShared.push(shared.shared);
            return { target: target.worktreePath, keep: shared.shared ? "Shared with another thread" : "Kept awake" };
          },
          inspectWorkspace: async () => undefined,
          hibernate: async () => false,
        },
      });
      await sweeper.sweep({ manual: true });
      expect(seenShared).toEqual([false, true]);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("reports a hibernated kind:\"local\" co-owner as missing only when includeHibernated is set after a failed restore", async () => {
    const hibernatedAt = Date.UTC(2026, 11, 1, 12, 0, 0);
    const localChild: AppServerThreadSummary = {
      ...makeThreadSummary(MEMBERS[1]!, hibernatedAt - 60_000),
      worktreeSnapshots: [makeHibernatedSnapshot(MEMBERS[1]!, hibernatedAt)],
    };
    expect(await detectMissingThreadWorkspace(localChild, {
      pathExists: async (target) => path.resolve(target) === path.resolve(REPO),
    })).toBeUndefined();

    const missing = await detectMissingThreadWorkspace(localChild, {
      includeHibernated: true,
      pathExists: async (target) => path.resolve(target) === path.resolve(REPO),
    });
    expect(missing).toMatchObject({
      worktreePath: WORKTREE,
      repositoryPath: REPO,
      repositoryAvailable: true,
      branch: "fix/shared",
      checkpoint: { snapshotRef: SNAPSHOT_REF, snapshotCommit: "deadbeef" },
    });
  });
});
