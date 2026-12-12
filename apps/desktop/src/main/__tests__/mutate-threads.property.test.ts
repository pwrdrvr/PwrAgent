import fc from "fast-check";
import { stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerPendingRequestNotification,
  AppServerThreadSummary,
  ArchiveThreadCleanupResult,
  ArchiveThreadRequest,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import {
  MAX_BULK_THREAD_MUTATION_TARGETS,
  type BulkThreadMutationResult,
} from "@pwragent/shared/contracts/thread-tools";
import { ARCHIVE_CLEANUP_PAUSE_MS } from "../app-server/archive-cleanup-queue";
import { withIsolatedThreadsLifecycleMutations } from "../app-server/batch-thread-lifecycle-mutation";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { ThreadGoalControl } from "../app-server/thread-goal-control";
import { buildTurnCausalMessagingContextId } from "../app-server/thread-transcript-helpers";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { PwrAgentFederatedThreadInspectionError } from "../agent-tools/pwragent-thread-agent-tools";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { CountingBackendClient, codexThread } from "./fixtures/thread-read-harness";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const registryLog = vi.hoisted(() => ({ debug() {}, info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../log", () => ({ getMainLogger: () => registryLog }));
vi.mock("../app-server/worktree-container-service", () => ({
  WorktreeContainerService: class {
    async containerPath(_worktreePath: string): Promise<undefined> { return undefined; }
    comparisonPaths(containerPath: string): string[] { return [containerPath]; }
    worktreeComparisonPaths(worktreePath: string): string[] { return [worktreePath]; }
  },
}));
vi.mock("../app-server/thread-assets", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app-server/thread-assets")>(),
  deleteThreadAssets: vi.fn(async () => {}),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

async function drivePacer<T>(registry: DesktopBackendRegistry, promise: Promise<T>): Promise<T> {
  let settled = false;
  const settlement = promise.then(() => { settled = true; }, () => { settled = true; });
  for (;;) {
    await Promise.race([
      settlement,
      registryModules(registry).threadArchiveCoordinator.whenArchiveCleanupCheckpointPendingForTests(),
    ]);
    if (settled) return await promise;
    await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
  }
}

const openRegistries: DesktopBackendRegistry[] = [];

afterEach(async () => {
  await Promise.all(openRegistries.splice(0).map((registry) => registry.close()));
  vi.mocked(stat).mockReset();
  registryLog.info.mockClear();
  registryLog.warn.mockClear();
  registryLog.error.mockClear();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeThreadSummary(id: string, overrides: Partial<AppServerThreadSummary> = {}): AppServerThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    updatedAt: 5_000,
    linkedDirectories: [],
    ...overrides,
  };
}

function createInMemoryOverlayStore(initial: Record<string, ThreadOverlayState> = {}) {
  const base = createOverlayStoreMock({ overlays: initial });
  const setThreadsLock = vi.fn((entries: readonly { backend: AppServerBackendKind; threadId: string; lock?: ThreadOverlayState["lock"] }[]) =>
    entries.map(({ backend, threadId, lock }) => {
      void base.setThreadLock({ backend, threadId, lock });
      return {
        state: { backend, threadId, executionMode: "default" as const, extraLinkedDirectories: [], ...(lock ? { lock } : {}) },
        changed: true,
      };
    }));
  const store = Object.assign(base, {
    setThreadsLock,
    getArchiveCleanupOverlayStates: base.getThreadOverlayStates,
  });
  return { store };
}

describe("mutate_threads bulk tool", () => {
  it.each([
    { source: { causalMessagingAmbiguous: true as const }, reason: /single authorization source.*fresh turn/ },
    { source: { causalMessagingSource: { ownerId: "unavailable", requestId: "original" } }, reason: /verify the messaging authorization.*fresh turn/ },
  ])("explains source failures at both implicit remote mutation rechecks: $source", async ({ source, reason }) => {
    const context = { backend: "codex" as const, threadId: "caller", turnId: "turn" };
    const target = { backend: "codex" as const, threadId: "peer-thread" };
    const { store } = createInMemoryOverlayStore();
    const registry = createDesktopBackendRegistry({ codexClient: new MockBackendClient({ threads: [] }), overlayStore: store });
    openRegistries.push(registry);
    const mutate = vi.fn();
    registry.setFederatedThreadMutationHandler(mutate);
    // The source can change after gateway admission but before a local lookup resolves to a peer.
    await store.upsertThreadMessageOrigin!({ ...context, messageId: buildTurnCausalMessagingContextId(context.turnId),
      origin: { kind: "messaging", ...source } });
    const tools = registryModules(registry).threadInspectionTools;
    const single = await tools.handleThreadInspectionRequest({
      operation: "mutate_thread", context, args: { ...target, detachFromParent: true },
    });
    const bulk = await tools.handleThreadInspectionRequest({
      operation: "mutate_threads", context, args: { targets: [target], archive: true },
    });
    expect(mutate).not.toHaveBeenCalled();
    expect.soft(single).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringMatching(reason) } });
    expect(bulk).toMatchObject({ ok: true, data: { bulkMutation: { results: [
      { ...target, status: "failed", code: "forbidden", reason: expect.stringMatching(reason) },
    ] } } });
  });

  it("preserves order, summary arithmetic, dedup, safety guards, and partial-failure isolation across generated target mixes", async () => {
    const targetKindArb = fc.constantFrom(
      "idle",
      "running",
      "archived",
      "missing",
      "self",
      "invalid-backend",
      "settled",
    );
    const modeArb = fc.constantFrom(
      { archive: true },
      { archive: false },
      { settled: true },
      { settled: false },
      { locked: true, lockNote: "Wave frozen" },
      { pinned: true },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            kind: targetKindArb,
            slot: fc.integer({ min: 0, max: 3 }),
          }),
          { minLength: 1, maxLength: 14 },
        ),
        modeArb,
        fc.boolean(),
        async (specs, mutationArgs, dryRun) => {
          const idleIds = [0, 1, 2, 3].map((n) => `idle-${n}`);
          const runningIds = [0, 1, 2, 3].map((n) => `running-${n}`);
          const archivedIds = [0, 1, 2, 3].map((n) => `archived-${n}`);
          const settledIds = [0, 1, 2, 3].map((n) => `settled-${n}`);

          const activeThreads = [
            makeThreadSummary("caller-thread"),
            ...idleIds.map((id) => makeThreadSummary(id)),
            ...runningIds.map((id) => makeThreadSummary(id)),
            ...settledIds.map((id) => makeThreadSummary(id)),
          ];
          const archivedThreads = archivedIds.map((id) => makeThreadSummary(id, { archivedAt: 1_000 }));
          const overlays: Record<string, ThreadOverlayState> = {
            "codex:caller-thread": {
              backend: "codex",
              threadId: "caller-thread",
              executionMode: "auto",
              extraLinkedDirectories: [],
            },
          };
          for (const id of settledIds) {
            overlays[`codex:${id}`] = {
              backend: "codex",
              threadId: id,
              executionMode: "default",
              extraLinkedDirectories: [],
              settledAt: 2_000,
            };
          }

          const { store } = createInMemoryOverlayStore(overlays);
          const listThreads = vi.fn(async (params?: { archived?: boolean }) =>
            params?.archived ? archivedThreads : activeThreads);
          const codexClient = Object.assign(new CountingBackendClient(activeThreads), { listThreads });
          const claudeStore = new ClaudeSessionStore("/contrived/claude");
          vi.spyOn(claudeStore, "list").mockResolvedValue([]);

          const registry = createDesktopBackendRegistry({
            codexClient: codexClient as never,
            overlayStore: store as never,
            claudeBackendOptions: { store: claudeStore },
          });
          openRegistries.push(registry);
          const registryListThreadsSpy = vi.spyOn(registry, "listThreads");

          const archiveCalls: ArchiveThreadRequest[] = [];
          const settledBatches: string[][] = [];
          const pinnedBatches: string[][] = [];
          const restoreSpy = vi
            .spyOn(registryModules(registry).threadArchiveCoordinator, "restoreThread")
            .mockImplementation(async (request) => ({
              backend: request.backend ?? "codex",
              threadId: request.threadId,
              restoredAt: 2,
            }));

          registry.setAgentThreadActions({
            archiveThread: vi.fn(async (request: ArchiveThreadRequest) => {
              archiveCalls.push(request);
              return {
                backend: request.backend ?? "codex",
                threadId: request.threadId,
                archivedAt: 1,
                cleanup: [] as ArchiveThreadCleanupResult[],
                cleanupPending: request.backgroundCleanup === true,
              };
            }),
            setThreadPin: vi.fn(async (request) => ({
              backend: request.backend ?? "codex",
              threadId: request.threadId,
              ...(request.pinned ? { pinnedRank: "a0" } : {}),
            })),
            setThreadsPin: vi.fn(async ({ threads, pinned }: { threads: readonly { backend: AppServerBackendKind; threadId: string }[]; pinned: boolean }) => {
              pinnedBatches.push(threads.map((t) => t.threadId));
              return threads.map((t) => ({
                backend: t.backend,
                threadId: t.threadId,
                ...(pinned ? { pinnedRank: "a0" } : {}),
                changed: true,
              }));
            }),
            markThreadSeen: vi.fn(async (request) => ({
              backend: request.backend ?? "codex",
              threadId: request.threadId,
              seenAt: 1,
            })),
            setThreadsSettled: vi.fn(async ({ threads, settled }: { threads: readonly { backend: AppServerBackendKind; threadId: string }[]; settled: boolean }) => {
              settledBatches.push(threads.map((t) => t.threadId));
              return threads.map((t) => ({
                backend: t.backend,
                threadId: t.threadId,
                ...(settled ? { settledAt: 3_000 } : {}),
                changed: true,
              }));
            }),
          });

          for (const id of ["caller-thread", ...runningIds]) {
            await registry.publishLocalEvent({
              backend: "codex",
              notification: {
                method: "turn/started",
                params: { threadId: id, turnId: `turn-${id}`, turn: { id: `turn-${id}` } },
              },
            });
          }

          const targets = specs.map(({ kind, slot }) => {
            switch (kind) {
              case "idle": return { backend: "codex", threadId: `idle-${slot}` };
              case "running": return { backend: "codex", threadId: `running-${slot}` };
              case "archived": return { backend: "codex", threadId: `archived-${slot}` };
              case "missing": return { backend: "codex", threadId: `missing-${slot}` };
              case "self": return { backend: "codex", threadId: "caller-thread" };
              case "invalid-backend": return { backend: "unknown-backend", threadId: `bad-${slot}` };
              case "settled": return { backend: "codex", threadId: `settled-${slot}` };
            }
          });

          registryListThreadsSpy.mockClear();
          const response = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
            operation: "mutate_threads",
            context: { backend: "codex", threadId: "caller-thread", turnId: "turn-caller-thread" },
            args: { targets: targets as never, ...mutationArgs, dryRun },
          });

          expect(response.ok).toBe(true);
          if (!response.ok || !("bulkMutation" in response.data)) {
            throw new Error("Expected bulkMutation payload");
          }
          const bulk: BulkThreadMutationResult = response.data.bulkMutation;

          // Core structural invariants.
          expect(bulk.dryRun).toBe(dryRun);
          expect(bulk.results).toHaveLength(targets.length);
          expect(bulk.summary.total).toBe(targets.length);
          expect(bulk.summary.applied + bulk.summary.skipped + bulk.summary.failed).toBe(targets.length);
          expect(bulk.summary.applied).toBe(bulk.results.filter((r) => r.status === "applied").length);
          expect(bulk.summary.skipped).toBe(bulk.results.filter((r) => r.status === "skipped").length);
          expect(bulk.summary.failed).toBe(bulk.results.filter((r) => r.status === "failed").length);
          expect(bulk.summary.cleanupPending).toBe(bulk.results.filter((r) => r.cleanupPending === true).length);

          // Listing never scales with target count (at most 1 active + 1 archived list per backend).
          expect(registryListThreadsSpy.mock.calls.length).toBeLessThanOrEqual(2);

          // Dry run never executes any write side effect.
          if (dryRun) {
            expect(archiveCalls).toHaveLength(0);
            expect(restoreSpy).not.toHaveBeenCalled();
            expect(settledBatches).toHaveLength(0);
            expect(pinnedBatches).toHaveLength(0);
            expect(store.setThreadsLock).not.toHaveBeenCalled();
          }

          // Per-target oracle verification.
          const seen = new Set<string>();
          for (let i = 0; i < targets.length; i += 1) {
            const spec = specs[i]!;
            const target = targets[i]!;
            const res = bulk.results[i]!;
            expect(res.threadId).toBe(target.threadId);

            if (spec.kind === "invalid-backend") {
              expect(res).toMatchObject({ status: "failed", code: "invalid_arguments" });
              continue;
            }
            const dedupKey = `${target.backend}:${target.threadId}`;
            if (seen.has(dedupKey)) {
              expect(res).toMatchObject({ status: "skipped", code: "duplicate_target" });
              continue;
            }
            seen.add(dedupKey);

            if (spec.kind === "missing") {
              expect(res).toMatchObject({ status: "failed", code: "not_found" });
              continue;
            }
            if ("archive" in mutationArgs && mutationArgs.archive === true) {
              if (spec.kind === "self" || spec.kind === "running") {
                expect(res).toMatchObject({ status: "failed", code: "forbidden" });
              } else if (spec.kind === "archived") {
                expect(res).toMatchObject({ status: "skipped", code: "already_in_state" });
              } else {
                expect(res.status).toBe("applied");
                expect(res.cleanupPending).toBe(dryRun ? undefined : true);
              }
            } else if ("archive" in mutationArgs && mutationArgs.archive === false) {
              if (spec.kind === "archived") {
                expect(res.status).toBe("applied");
              } else {
                expect(res).toMatchObject({ status: "skipped", code: "already_in_state" });
              }
            } else if ("settled" in mutationArgs && mutationArgs.settled === true) {
              if (spec.kind === "running" || spec.kind === "self") {
                expect(res).toMatchObject({ status: "failed", code: "invalid_arguments" });
              } else if (spec.kind === "settled") {
                expect(res).toMatchObject({ status: "skipped", code: "already_in_state" });
              } else {
                expect(res.status).toBe("applied");
              }
            } else if ("settled" in mutationArgs && mutationArgs.settled === false) {
              if (spec.kind === "settled") {
                expect(res.status).toBe("applied");
              } else {
                expect(res).toMatchObject({ status: "skipped", code: "already_in_state" });
              }
            } else {
              expect(res.status).toBe("applied");
            }
          }

          // Running threads and caller thread are never archived.
          for (const call of archiveCalls) {
            expect(call.threadId).not.toBe("caller-thread");
            expect(runningIds).not.toContain(call.threadId);
            expect(call.backgroundCleanup).toBe(true);
          }

          await registry.close();
          openRegistries.pop();
        },
      ),
      { numRuns: 35 },
    );
  });

  it("validates top-level bulk arguments and isolates per-target runtime errors and federated permissions", async () => {
    const activeThreads = [
      makeThreadSummary("caller-thread"),
      makeThreadSummary("local-ok"),
      makeThreadSummary("local-boom"),
    ];
    const { store } = createInMemoryOverlayStore({
      "codex:caller-thread": { backend: "codex", threadId: "caller-thread", executionMode: "auto", extraLinkedDirectories: [] },
    });
    const codexClient = new MockBackendClient({ threads: activeThreads });
    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store as never,
      claudeBackendOptions: { store: claudeStore },
    });
    openRegistries.push(registry);
    registry.setLocalFederationInstanceId(() => "pwr_local");

    const archiveThread = vi.fn(async (request: ArchiveThreadRequest) => {
      if (request.threadId === "local-boom") throw new Error("provider disk error");
      return {
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        archivedAt: 1,
        cleanup: [],
        cleanupPending: request.backgroundCleanup === true,
      };
    });
    registry.setAgentThreadActions({
      archiveThread,
      setThreadPin: vi.fn(),
      markThreadSeen: vi.fn(),
    });

    // Request-level validation checks.
    const invalidCases = [
      { targets: [], archive: true },
      { targets: Array.from({ length: MAX_BULK_THREAD_MUTATION_TARGETS + 1 }, (_, i) => ({ backend: "codex", threadId: `t-${i}` })), archive: true },
      { targets: [{ backend: "codex", threadId: "local-ok" }] },
      { targets: [{ backend: "codex", threadId: "local-ok" }], archive: true, settled: true },
      { targets: [{ backend: "codex", threadId: "local-ok" }], settled: true, waitForCleanup: true },
      { targets: [{ backend: "codex", threadId: "local-ok" }], locked: false, lockNote: "nope" },
      { targets: [{ backend: "codex", threadId: "local-ok" }], title: "not-supported" },
    ];
    for (const badArgs of invalidCases) {
      const res = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
        operation: "mutate_threads",
        context: { backend: "codex", threadId: "caller-thread" },
        args: badArgs as never,
      });
      expect(res).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    }
    expect(archiveThread).not.toHaveBeenCalled();

    // Mixed local (including owner-relative local instanceId), failing local,
    // explicit remote, already-archived remote skip, and implicit remote blocked by RBAC.
    const federatedHandler = vi.fn(async (req) => {
      if (req.threadId === "remote-already") {
        throw new PwrAgentFederatedThreadInspectionError(
          "invalid_arguments",
          "Thread codex:remote-already on Peer Mac is already archived.",
        );
      }
      return { instanceId: "pwr_remote", instanceLabel: "Peer Mac", cleanupPending: true };
    });
    registry.setFederatedThreadMutationHandler(federatedHandler);
    registry.setMessagingAgentToolService({
      handlePwrAgentMessagingRequest: vi.fn(),
      checkDynamicToolPermission: (check) => check.arguments?.includeRemote === true
        ? { allowed: false, permission: "federation.remote_control" }
        : { allowed: true },
    });

    const mixed = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "mutate_threads",
      context: { backend: "codex", threadId: "caller-thread", turnId: "turn-1" },
      args: {
        targets: [
          { backend: "codex", threadId: "local-ok", instanceId: "pwr_local" },
          { backend: "codex", threadId: "local-boom" },
          { backend: "codex", threadId: "remote-ok", instanceId: "pwr_remote" },
          { backend: "codex", threadId: "remote-already", instanceId: "pwr_remote" },
          { backend: "codex", threadId: "remote-implicit" },
        ],
        archive: true,
      },
    });
    expect(mixed.ok).toBe(true);
    if (!mixed.ok || !("bulkMutation" in mixed.data)) throw new Error("Expected bulkMutation");
    expect(mixed.data.bulkMutation.summary).toEqual({
      total: 5,
      applied: 2,
      skipped: 1,
      failed: 2,
      cleanupPending: 2,
    });
    expect(mixed.data.bulkMutation.results).toMatchObject([
      { threadId: "local-ok", status: "applied", cleanupPending: true },
      { threadId: "local-boom", status: "failed", reason: "provider disk error" },
      { threadId: "remote-ok", instanceId: "pwr_remote", status: "applied", cleanupPending: true },
      { threadId: "remote-already", instanceId: "pwr_remote", status: "skipped", code: "already_in_state" },
      { threadId: "remote-implicit", status: "failed", code: "forbidden", reason: expect.stringContaining("federation.remote_control") },
    ]);
    // Owner-relative pwr_local resolved locally without hitting federation.
    expect(federatedHandler).toHaveBeenCalledTimes(2);
    expect(federatedHandler).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex",
      threadId: "remote-ok",
      instanceId: "pwr_remote",
      archive: true,
      backgroundCleanup: true,
    }));
  });

  it("queues slow worktree removal asynchronously on bulk archive and cancels pending removal when a thread is restored before cleanup runs", async () => {
    vi.useFakeTimers();
    const removedWorktrees = new Set<string>();
    const worktreeRoot = "/contrived/bulk-worktrees";
    const makeWorktreeThread = (id: string) => codexThread({
      id,
      linkedDirectories: [{
        id: `dir-${id}`,
        path: "/contrived/repo",
        label: "repo",
        kind: "worktree",
        worktreePath: `${worktreeRoot}/${id}`,
      }],
    });

    vi.mocked(stat).mockImplementation(async (filePath, options) => {
      if (typeof filePath === "string" && path.resolve(filePath).startsWith(path.resolve("/contrived") + path.sep)) {
        if (removedWorktrees.has(path.resolve(filePath))) {
          throw Object.assign(new Error("Removed"), { code: "ENOENT" });
        }
        return { isDirectory: () => true } as Awaited<ReturnType<typeof stat>>;
      }
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      return await actual.stat(filePath, options);
    });

    const t1 = makeWorktreeThread("wave-1");
    const t2 = makeWorktreeThread("wave-2");
    const t3 = makeWorktreeThread("wave-3");
    const activeMap = new Map<string, AppServerThreadSummary>([
      ["caller", makeThreadSummary("caller", {
        linkedDirectories: [{ id: "caller-dir", path: "/contrived/caller-repo", label: "caller-repo", kind: "local" }],
      })],
      [t1.id, t1],
      [t2.id, t2],
      [t3.id, t3],
    ]);
    const archivedMap = new Map<string, AppServerThreadSummary>();

    const codexClient = Object.assign(new CountingBackendClient([...activeMap.values()]), {
      listThreads: vi.fn(async (params?: { archived?: boolean }) =>
        [...(params?.archived ? archivedMap.values() : activeMap.values())]),
      archiveThread: vi.fn(async ({ threadId }: { threadId: string }) => {
        const found = activeMap.get(threadId);
        if (found) {
          activeMap.delete(threadId);
          archivedMap.set(threadId, { ...found, archivedAt: Date.now() });
        }
        return { threadId };
      }),
      restoreThread: vi.fn(async ({ threadId }: { threadId: string }) => {
        const found = archivedMap.get(threadId);
        if (found) {
          archivedMap.delete(threadId);
          activeMap.set(threadId, { ...found, archivedAt: undefined });
        }
        return { threadId };
      }),
      listArchiveCleanupThreadsPage: vi.fn(async (params: { archived: boolean; cwd?: string }) => ({
        threads: [...(params.archived ? archivedMap.values() : activeMap.values())].filter((thread) =>
          !params.cwd || thread.linkedDirectories.some((dir) => dir.worktreePath === params.cwd || dir.path === params.cwd)),
        nextCursor: undefined,
      })),
    });

    const { store } = createInMemoryOverlayStore();
    const removalGates = new Map<string, ReturnType<typeof createDeferred<"ok" | "fail">>>([
      [t1.id, createDeferred<"ok" | "fail">()],
      [t2.id, createDeferred<"ok" | "fail">()],
      [t3.id, createDeferred<"ok" | "fail">()],
    ]);
    const archiveWorktree = vi.fn(async (params: {
      backend: string;
      threadId: string;
      worktreePath: string;
      beforeRemove?: () => Promise<() => void>;
    }) => {
      const outcome = await removalGates.get(params.threadId)?.promise;
      if (outcome === "fail") {
        throw new Error("simulated EBUSY on target/");
      }
      const assertRemoval = await params.beforeRemove?.();
      assertRemoval?.();
      removedWorktrees.add(path.resolve(params.worktreePath));
      return {
        id: `snap-${params.threadId}`,
        backend: params.backend,
        threadId: params.threadId,
        worktreePath: params.worktreePath,
        repositoryPath: "/contrived/repo",
        snapshotRef: `refs/codex/snapshots/${params.threadId}`,
        snapshotCommit: "abc",
        createdAt: 1,
        archivedAt: 2,
        state: "archived" as const,
        ignoredFilesExcluded: true,
      };
    });

    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    vi.spyOn(claudeStore, "withMutation").mockImplementation(async (_id, work) => await work());
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore: store as never,
      claudeBackendOptions: { store: claudeStore },
      worktreeArchiveService: { archive: archiveWorktree, dependencyTrash: { purgeWhenIdle: vi.fn(async () => {}) } } as never,
      worktreeRecoveryService: {
        restoreSnapshot: vi.fn(async () => ({ restored: true })),
      } as never,
    });
    openRegistries.push(registry);

    const completedEvents: Array<{ threadId: string; error?: string; skippedReasons: string[]; errors: string[] }> = [];
    const completionWaiters: Array<{ count: number; resolve: () => void }> = [];
    registry.onEvent((event: AgentEvent) => {
      if (event.notification.method !== "thread/archiveCleanup/completed") return;
      const params = event.notification.params as {
        threadId: string;
        error?: string;
        cleanup: Array<{ skippedReason?: string; error?: string }>;
      };
      completedEvents.push({
        threadId: params.threadId,
        ...(params.error ? { error: params.error } : {}),
        skippedReasons: params.cleanup.flatMap((c) => c.skippedReason ? [c.skippedReason] : []),
        errors: params.cleanup.flatMap((c) => c.error ? [c.error] : []),
      });
      for (const waiter of completionWaiters.splice(0)) {
        if (completedEvents.length >= waiter.count) waiter.resolve();
        else completionWaiters.push(waiter);
      }
    });
    const waitForCompletions = (count: number) => completedEvents.length >= count
      ? Promise.resolve()
      : new Promise<void>((resolve) => { completionWaiters.push({ count, resolve }); });

    // 1. Bulk archive returns immediately while all three worktree removals are
    // still blocked on their deferred gates.
    const bulkRes = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "mutate_threads",
      context: { backend: "codex", threadId: "caller" },
      args: {
        targets: [
          { backend: "codex", threadId: t1.id },
          { backend: "codex", threadId: t2.id },
          { backend: "codex", threadId: t3.id },
        ],
        archive: true,
      },
    });
    expect(bulkRes.ok).toBe(true);
    if (!bulkRes.ok || !("bulkMutation" in bulkRes.data)) throw new Error("Expected bulkMutation");
    expect(bulkRes.data.bulkMutation.summary).toEqual({
      total: 3,
      applied: 3,
      skipped: 0,
      failed: 0,
      cleanupPending: 3,
    });
    // All 3 threads are already archived in provider metadata while 0 worktrees
    // have been unlinked yet!
    expect(archivedMap.size).toBe(3);
    expect(removedWorktrees.size).toBe(0);

    // 2. Restore wave-2 BEFORE its background worktree removal finishes.
    // Restoring cancels wave-2's queued cleanup so its worktree stays intact.
    const restoreRes = await drivePacer(
      registry,
      registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
        operation: "mutate_threads",
        context: { backend: "codex", threadId: "caller" },
        args: {
          targets: [{ backend: "codex", threadId: t2.id }],
          archive: false,
        },
      }),
    );
    expect(restoreRes.ok).toBe(true);
    if (!restoreRes.ok || !("bulkMutation" in restoreRes.data)) throw new Error("Expected bulkMutation");
    expect(restoreRes.data.bulkMutation.summary).toMatchObject({ total: 1, applied: 1, failed: 0 });
    expect(activeMap.has(t2.id)).toBe(true);
    expect(removedWorktrees.has(path.resolve(`${worktreeRoot}/${t2.id}`))).toBe(false);

    // 3. Unblock wave-1 (succeeds) and wave-3 (fails cleanup) and drain the queue.
    removalGates.get(t1.id)!.resolve("ok");
    removalGates.get(t2.id)!.resolve("ok");
    removalGates.get(t3.id)!.resolve("fail");

    await drivePacer(registry, waitForCompletions(3));

    // wave-1's worktree was removed; wave-2's was cancelled and kept; wave-3's
    // failure was surfaced without blocking wave-1!
    expect(completedEvents.find((event) => event.threadId === t1.id)).toEqual({
      threadId: t1.id,
      skippedReasons: [],
      errors: [],
    });
    expect(removedWorktrees.has(path.resolve(`${worktreeRoot}/${t1.id}`))).toBe(true);
    expect(removedWorktrees.has(path.resolve(`${worktreeRoot}/${t2.id}`))).toBe(false);
    expect(removedWorktrees.has(path.resolve(`${worktreeRoot}/${t3.id}`))).toBe(false);
    expect(completedEvents.find((event) => event.threadId === t2.id)?.skippedReasons.join(" "))
      .toContain("cancelled");
    const t3Event = completedEvents.find((event) => event.threadId === t3.id);
    expect(`${t3Event?.error ?? ""} ${t3Event?.errors.join(" ") ?? ""}`).toContain("simulated EBUSY on target/");

    // 4. Verify waitForCleanup: true waits synchronously for worktree removal.
    const syncGate = createDeferred<"ok" | "fail">();
    removalGates.set(t2.id, syncGate);
    const syncArchivePromise = registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "mutate_threads",
      context: { backend: "codex", threadId: "caller" },
      args: {
        targets: [{ backend: "codex", threadId: t2.id }],
        archive: true,
        waitForCleanup: true,
      },
    });
    let syncDone = false;
    void syncArchivePromise.then(() => { syncDone = true; });
    await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS * 2);
    expect(syncDone).toBe(false);
    syncGate.resolve("ok");
    const syncRes = await drivePacer(registry, syncArchivePromise);
    expect(syncRes.ok).toBe(true);
    if (!syncRes.ok || !("bulkMutation" in syncRes.data)) throw new Error("Expected bulkMutation");
    expect(syncRes.data.bulkMutation.summary).toEqual({
      total: 1,
      applied: 1,
      skipped: 0,
      failed: 0,
      cleanupPending: 0,
    });
    expect(removedWorktrees.has(path.resolve(`${worktreeRoot}/${t2.id}`))).toBe(true);
  });

  it("handles mutate_threads dynamic tool dispatch through Codex item/tool/call", async () => {
    const activeThreads = [
      makeThreadSummary("caller-thread"),
      makeThreadSummary("child-1"),
      makeThreadSummary("child-2"),
    ];
    const { store } = createInMemoryOverlayStore({
      "codex:caller-thread": { backend: "codex", threadId: "caller-thread", executionMode: "auto", extraLinkedDirectories: [] },
    });
    const codexClient = new MockBackendClient({ threads: activeThreads });
    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store as never,
      claudeBackendOptions: { store: claudeStore },
    });
    openRegistries.push(registry);
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: "caller-thread", turnId: "turn-1", turn: { id: "turn-1" } },
      },
    });
    const response = (await codexClient.emitRequest({
      method: "item/tool/call",
      params: {
        threadId: "caller-thread",
        turnId: "turn-1",
        callId: "call-bulk-1",
        requestId: "call-bulk-1",
        namespace: "pwragent",
        tool: "mutate_threads",
        arguments: {
          targets: [
            { backend: "codex", threadId: "child-1" },
            { backend: "codex", threadId: "child-2" },
          ],
          locked: true,
          lockNote: "Handed off",
        },
      },
    } as AppServerPendingRequestNotification)) as {
      success: boolean;
      contentItems: Array<{ text: string }>;
    };
    expect(response.success).toBe(true);
    const payload = JSON.parse(response.contentItems[0]!.text) as { bulkMutation: BulkThreadMutationResult };
    expect(payload.bulkMutation.summary).toEqual({
      total: 2,
      applied: 2,
      skipped: 0,
      failed: 0,
      cleanupPending: 0,
    });
  });

  it("pauses unobserved Codex goals in setThreadsLock and preserves committed events when one goal pause fails", async () => {
    const activeThreads = [
      makeThreadSummary("caller-thread"),
      makeThreadSummary("goal-unobserved"),
      makeThreadSummary("goal-pause-fails"),
      makeThreadSummary("goal-idle"),
    ];
    const { store } = createInMemoryOverlayStore();
    const pausedCalls: string[] = [];
    const readGoal = vi.fn(async ({ threadId }: { threadId: string }) => {
      if (threadId === "goal-unobserved" || threadId === "goal-pause-fails") {
        return {
          threadId,
          objective: "Keep working",
          status: "active" as const,
          tokenBudget: 100_000,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: 1,
          updatedAt: 2,
        };
      }
      return null;
    });
    const setGoal = vi.fn(async ({ threadId, status }: { threadId: string; status: string }) => {
      if (threadId === "goal-pause-fails") {
        throw new Error("provider refused goal pause");
      }
      pausedCalls.push(`${threadId}:${status}`);
      return {
        threadId,
        objective: "Keep working",
        status: "paused" as const,
        tokenBudget: 100_000,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: 1,
        updatedAt: 3,
      };
    });
    const codexClient = Object.assign(new MockBackendClient({ threads: activeThreads }), {
      readThreadGoal: readGoal,
      setThreadGoal: setGoal,
    });
    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore: store as never,
      claudeBackendOptions: { store: claudeStore },
    });
    openRegistries.push(registry);

    const lockEvents: string[] = [];
    const autoFixLockCalls: Array<{ threadId: string; locked: boolean }> = [];
    registry.setThreadPrAutoDispatchHandler({
      lockChanged: async ({ threadId, locked }: { threadId: string; locked: boolean }) => {
        autoFixLockCalls.push({ threadId, locked });
      },
    } as never);
    registry.onEvent((event) => {
      if (event.notification.method === "thread/lock/updated") {
        lockEvents.push((event.notification.params as { threadId: string }).threadId);
      }
    });

    const response = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "mutate_threads",
      context: { backend: "codex", threadId: "caller-thread" },
      args: {
        targets: [
          { backend: "codex", threadId: "goal-unobserved" },
          { backend: "codex", threadId: "goal-pause-fails" },
          { backend: "codex", threadId: "goal-idle" },
        ],
        locked: true,
        lockNote: "Parked",
      },
    });
    expect(response.ok).toBe(true);
    if (!response.ok || !("bulkMutation" in response.data)) throw new Error("Expected bulkMutation");
    expect(response.data.bulkMutation.summary).toEqual({
      total: 3,
      applied: 2,
      skipped: 0,
      failed: 1,
      cleanupPending: 0,
    });
    expect(response.data.bulkMutation.results).toMatchObject([
      { threadId: "goal-unobserved", status: "applied" },
      { threadId: "goal-pause-fails", status: "failed", reason: "provider refused goal pause" },
      { threadId: "goal-idle", status: "applied" },
    ]);
    expect(pausedCalls).toEqual(["goal-unobserved:paused"]);
    expect(lockEvents.sort()).toEqual(["goal-idle", "goal-unobserved"]);
    expect(autoFixLockCalls.map((c) => c.threadId).sort()).toEqual(["goal-idle", "goal-unobserved"]);
    // All admitted locks committed in a single setThreadsLock batch call.
    expect(store.setThreadsLock).toHaveBeenCalledTimes(1);
  });

  it("isolates a single reserved thread in withIsolatedThreadsLifecycleMutations and skips unchanged unread targets", async () => {
    const admittedWork = vi.fn(async (admitted: ReadonlySet<string>) => [...admitted].sort());
    const fakeRegistry = {
      withThreadLifecycleMutation: async <T>(
        identity: { backend: AppServerBackendKind; threadId: string },
        work: () => Promise<T>,
      ): Promise<T> => {
        if (identity.threadId === "reserved-1") {
          throw new Error("Workspace is reserved by an archive cleanup in progress.");
        }
        return await work();
      },
    };
    const isolated = await withIsolatedThreadsLifecycleMutations(
      fakeRegistry,
      [
        { backend: "codex", threadId: "ok-1" },
        { backend: "codex", threadId: "reserved-1" },
        { backend: "codex", threadId: "ok-2" },
      ],
      admittedWork,
    );
    expect(isolated.result).toEqual(["codex:ok-1", "codex:ok-2"]);
    expect(isolated.errorsByKey.get("codex:reserved-1")?.message).toContain("reserved");
    expect(admittedWork).toHaveBeenCalledTimes(1);

    // Also verify mutate_threads maps markThreadsSeen changed=false to skipped
    // (already_in_state) and per-target error to failed without aborting others.
    const activeThreads = [
      makeThreadSummary("caller-thread"),
      makeThreadSummary("already-read", { updatedAt: 5_000 }),
      makeThreadSummary("fresh-unread", { updatedAt: 5_000 }),
      makeThreadSummary("reserved-thread", { updatedAt: 5_000 }),
    ];
    const { store } = createInMemoryOverlayStore();
    const codexClient = new CountingBackendClient(activeThreads);
    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore: store as never,
      claudeBackendOptions: { store: claudeStore },
    });
    openRegistries.push(registry);
    registry.setAgentThreadActions({
      archiveThread: vi.fn(),
      setThreadPin: vi.fn(),
      markThreadSeen: vi.fn(),
      markThreadsSeen: vi.fn(async ({ threads }: { threads: readonly { backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number }[] }) =>
        threads.map((t) => {
          if (t.threadId === "reserved-thread") {
            return { backend: t.backend, threadId: t.threadId, seenAt: 1, changed: false, error: "Workspace is reserved." };
          }
          return {
            backend: t.backend,
            threadId: t.threadId,
            seenAt: 1,
            seenUpdatedAt: t.seenUpdatedAt,
            changed: t.threadId === "fresh-unread",
          };
        })),
    });

    const unreadRes = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "mutate_threads",
      context: { backend: "codex", threadId: "caller-thread" },
      args: {
        targets: [
          { backend: "codex", threadId: "already-read" },
          { backend: "codex", threadId: "fresh-unread" },
          { backend: "codex", threadId: "reserved-thread" },
        ],
        unread: false,
      },
    });
    expect(unreadRes.ok).toBe(true);
    if (!unreadRes.ok || !("bulkMutation" in unreadRes.data)) throw new Error("Expected bulkMutation");
    expect(unreadRes.data.bulkMutation.summary).toEqual({
      total: 3,
      applied: 1,
      skipped: 1,
      failed: 1,
      cleanupPending: 0,
    });
    expect(unreadRes.data.bulkMutation.results).toMatchObject([
      { threadId: "already-read", status: "skipped", code: "already_in_state" },
      { threadId: "fresh-unread", status: "applied" },
      { threadId: "reserved-thread", status: "failed", reason: "Workspace is reserved." },
    ]);
  });

  it("DST: ThreadGoalControl.withBatchLockGates is deadlock-free, cancels simultaneous queued activations, and isolates pause failures under arbitrary async schedules", async () => {
    const THREADS = ["t-a", "t-b", "t-c", "t-d"] as const;
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.uniqueArray(fc.constantFrom(...THREADS), { minLength: 1, maxLength: 4 }),
        fc.uniqueArray(fc.constantFrom(...THREADS), { minLength: 1, maxLength: 4 }),
        fc.subarray([...THREADS]),
        fc.subarray([...THREADS]),
        fc.boolean(),
        async (scheduler, batchA, batchB, failingPauseIds, queuedActivationIds, throwInCommitB) => {
          const failPause = new Set<string>(failingPauseIds);
          const withActivation = new Set<string>(queuedActivationIds);
          const goalStatus = new Map<string, "active" | "paused">();
          const cancelledEntries = new Set<string>();
          const published = new Map<string, { status?: string; activationQueued?: boolean; pausedForMessage?: boolean }>();

          for (const id of THREADS) {
            goalStatus.set(id, "active");
          }

          const scheduledSet = scheduler.scheduleFunction(async (threadId: string, status: "paused" | "active") => {
            if (status === "paused" && failPause.has(threadId)) {
              return { ok: false as const, error: `pause failed for ${threadId}` };
            }
            goalStatus.set(threadId, status);
            return {
              ok: true as const,
              view: {
                threadId,
                objective: `Goal ${threadId}`,
                status,
                tokenBudget: 100_000,
                tokensUsed: 0,
                timeUsedSeconds: 0,
                createdAt: 1,
                updatedAt: 3,
              },
            };
          });

          const control = new ThreadGoalControl({
            read: scheduler.scheduleFunction(async (threadId: string) => ({
              threadId,
              objective: `Goal ${threadId}`,
              status: goalStatus.get(threadId) ?? "paused",
              tokenBudget: 100_000,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: 1,
              updatedAt: 2,
            })),
            set: async (threadId: string, status: "paused" | "active") => {
              const res = await scheduledSet(threadId, status);
              if (!res.ok) throw new Error(res.error);
              return res.view;
            },
            clear: async () => true,
            submit: async () => true,
            cancel: (entryId: string) => { cancelledEntries.add(entryId); },
            retry: async () => ({ disposition: "released" } as never),
            hasWaitingMessages: () => false,
            assertCanActivate: async () => {},
            isAdmissionRefusal: () => false,
            publish: async (threadId, state) => {
              published.set(threadId, {
                status: state.goal?.status,
                activationQueued: state.activationQueued,
                pausedForMessage: state.pausedForMessage,
              });
            },
            warn: () => {},
          });

          // Seed threads that simultaneously have a queued activation AND an observed active goal.
          for (const id of withActivation) {
            const internal = control as unknown as {
              controls: Map<string, {
                goal?: { threadId: string; objective: string; status: "active" | "paused"; tokenBudget: number; tokensUsed: number; timeUsedSeconds: number; createdAt: number; updatedAt: number };
                activation?: { entryId: string; queued: boolean; clearOnCancel: boolean };
                holdingReplacement?: boolean;
                pausedForMessage?: boolean;
              }>;
            };
            internal.controls.set(id, {
              goal: {
                threadId: id,
                objective: `Goal ${id}`,
                status: "active",
                tokenBudget: 100_000,
                tokensUsed: 0,
                timeUsedSeconds: 0,
                createdAt: 1,
                updatedAt: 2,
              },
              activation: { entryId: `codex-goal:${id}`, queued: true, clearOnCancel: false },
              holdingReplacement: false,
              pausedForMessage: false,
            });
          }

          let doneA = false;
          let doneB = false;
          let outcomeA: { result: string[]; errorsByThreadId: Map<string, Error> } | undefined;
          let outcomeB: { result: string[]; errorsByThreadId: Map<string, Error> } | undefined;
          let errorB: unknown;

          const pA = control.withBatchLockGates(batchA, async (admitted) => {
            for (const id of admitted) {
              // Invariant: at commit time, every admitted thread must be paused with no dangling activation.
              expect(goalStatus.get(id)).toBe("paused");
              const latest = published.get(id);
              expect(latest?.activationQueued).not.toBe(true);
              expect(latest?.pausedForMessage).not.toBe(true);
              if (withActivation.has(id)) {
                expect(cancelledEntries.has(`codex-goal:${id}`)).toBe(true);
              }
            }
            return [...admitted].sort();
          }).then((res) => { outcomeA = res; }).finally(() => { doneA = true; });

          const pB = control.withBatchLockGates([...batchB].reverse(), async (admitted) => {
            if (throwInCommitB) throw new Error("simulated commit failure");
            for (const id of admitted) {
              expect(goalStatus.get(id)).toBe("paused");
            }
            return [...admitted].sort();
          }).then((res) => { outcomeB = res; }).catch((err) => { errorB = err; }).finally(() => { doneB = true; });

          await drainSchedulerUntil(scheduler, () => doneA && doneB);
          await Promise.all([pA, pB]);

          const expectedAdmittedA = [...new Set(batchA)].filter((id) => !failPause.has(id)).sort();
          const expectedFailedA = [...new Set(batchA)].filter((id) => failPause.has(id)).sort();
          expect(outcomeA?.result).toEqual(expectedAdmittedA);
          expect([...(outcomeA?.errorsByThreadId.keys() ?? [])].sort()).toEqual(expectedFailedA);

          if (throwInCommitB) {
            expect(errorB).toBeInstanceOf(Error);
            expect((errorB as Error).message).toBe("simulated commit failure");
          } else {
            const expectedAdmittedB = [...new Set(batchB)].filter((id) => !failPause.has(id)).sort();
            expect(outcomeB?.result).toEqual(expectedAdmittedB);
          }
        },
      ),
      { numRuns: dstRunCount(30) },
    );
  });

  it("DST: withIsolatedThreadsLifecycleMutations is deadlock-free, mutually exclusive per key, and isolates admission errors under arbitrary schedules", async () => {
    const THREADS = ["t-1", "t-2", "t-3", "t-4"] as const;
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.uniqueArray(fc.constantFrom(...THREADS), { minLength: 1, maxLength: 4 }),
        fc.uniqueArray(fc.constantFrom(...THREADS), { minLength: 1, maxLength: 4 }),
        fc.subarray([...THREADS]),
        fc.boolean(),
        async (scheduler, batchA, batchB, reservedIds, throwInWorkB) => {
          const reserved = new Set<string>(reservedIds);
          const locks = new PerKeyAsyncLock();
          const activeHolders = new Map<string, number>();
          let overlapViolations = 0;

          const tick = scheduler.scheduleFunction(async () => undefined);
          const fakeRegistry = {
            withThreadLifecycleMutation: async <T>(
              identity: { backend: AppServerBackendKind; threadId: string },
              work: () => Promise<T>,
            ): Promise<T> => {
              const key = `${identity.backend}:${identity.threadId}`;
              return await locks.run(key, async () => {
                await tick();
                if (reserved.has(identity.threadId)) {
                  throw new Error(`reserved:${identity.threadId}`);
                }
                const next = (activeHolders.get(key) ?? 0) + 1;
                activeHolders.set(key, next);
                if (next > 1) overlapViolations += 1;
                try {
                  return await work();
                } finally {
                  activeHolders.set(key, (activeHolders.get(key) ?? 1) - 1);
                }
              });
            },
          };

          let doneA = false;
          let doneB = false;
          let resA: { result: string[]; errorsByKey: Map<string, Error> } | undefined;
          let resB: { result: string[]; errorsByKey: Map<string, Error> } | undefined;
          let errB: unknown;

          const pA = withIsolatedThreadsLifecycleMutations(
            fakeRegistry,
            batchA.map((threadId) => ({ backend: "codex" as const, threadId })),
            async (admitted) => {
              await tick();
              return [...admitted].sort();
            },
          ).then((res) => { resA = res; }).finally(() => { doneA = true; });

          const pB = withIsolatedThreadsLifecycleMutations(
            fakeRegistry,
            [...batchB].reverse().map((threadId) => ({ backend: "codex" as const, threadId })),
            async (admitted) => {
              await tick();
              if (throwInWorkB) throw new Error("work boom");
              return [...admitted].sort();
            },
          ).then((res) => { resB = res; }).catch((err) => { errB = err; }).finally(() => { doneB = true; });

          await drainSchedulerUntil(scheduler, () => doneA && doneB);
          await Promise.all([pA, pB]);

          expect(overlapViolations).toBe(0);
          const expectedAdmittedA = batchA.filter((id) => !reserved.has(id)).map((id) => `codex:${id}`).sort();
          const expectedErrorsA = batchA.filter((id) => reserved.has(id)).map((id) => `codex:${id}`).sort();
          expect(resA?.result).toEqual(expectedAdmittedA);
          expect([...(resA?.errorsByKey.keys() ?? [])].sort()).toEqual(expectedErrorsA);

          if (throwInWorkB) {
            expect(errB).toBeInstanceOf(Error);
            expect((errB as Error).message).toBe("work boom");
          } else {
            const expectedAdmittedB = batchB.filter((id) => !reserved.has(id)).map((id) => `codex:${id}`).sort();
            expect(resB?.result).toEqual(expectedAdmittedB);
          }
        },
      ),
      { numRuns: dstRunCount(30) },
    );
  });

  it("re-reads fresh lock overlays after Codex goal pauses so concurrent handoff locks are never clobbered", async () => {
    const activeThreads = [
      makeThreadSummary("caller-thread"),
      makeThreadSummary("goal-thread"),
      makeThreadSummary("sibling-thread"),
    ];
    const { store } = createInMemoryOverlayStore();
    const pauseGate = createDeferred<void>();
    const codexClient = Object.assign(new MockBackendClient({ threads: activeThreads }), {
      readThreadGoal: vi.fn(async ({ threadId }: { threadId: string }) => (
        threadId === "goal-thread"
          ? {
              threadId,
              objective: "Work",
              status: "active" as const,
              tokenBudget: 100_000,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: 1,
              updatedAt: 2,
            }
          : null
      )),
      setThreadGoal: vi.fn(async ({ threadId }: { threadId: string }) => {
        await pauseGate.promise;
        return {
          threadId,
          objective: "Work",
          status: "paused" as const,
          tokenBudget: 100_000,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: 1,
          updatedAt: 3,
        };
      }),
    });
    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore: store as never,
      claudeBackendOptions: { store: claudeStore },
    });
    openRegistries.push(registry);

    const bulkLockPromise = registry.setThreadsLock(
      {
        threads: [
          { backend: "codex", threadId: "goal-thread" },
          { backend: "codex", threadId: "sibling-thread" },
        ],
        locked: true,
        note: "Bulk note",
      },
      { source: "agent_tool" },
    );

    // Wait until setThreadGoal is in flight, then simulate a concurrent handoff lock on sibling-thread.
    await vi.waitFor(() => {
      expect(codexClient.setThreadGoal).toHaveBeenCalledTimes(1);
    });
    await store.setThreadLock({
      backend: "codex",
      threadId: "sibling-thread",
      lock: {
        note: "Moved to peer",
        lockedAt: 12_345,
        source: "handoff",
        continuation: {
          handoffId: "handoff-42",
          instanceId: "peer-1",
          backend: "codex",
          threadId: "remote-sibling",
          movedAt: 12_345,
        },
      },
    });

    pauseGate.resolve();
    await bulkLockPromise;

    const siblingLock = (await store.getThreadOverlayState({
      backend: "codex",
      threadId: "sibling-thread",
    }))?.lock;
    expect(siblingLock).toMatchObject({
      note: "Bulk note",
      lockedAt: 12_345,
      source: "handoff",
      continuation: { handoffId: "handoff-42" },
    });
  });

  it("enforces multi-field parity: rejects settled+pinned contradiction, aligns dryRun with live already_in_state, and orders unlock-before-mutate / lock-after-mutate", async () => {
    const now = Date.now();
    const activeThreads = [
      makeThreadSummary("caller-thread"),
      makeThreadSummary("t-already", { updatedAt: 5_000 }),
      makeThreadSummary("t-mutated", { updatedAt: 5_000 }),
    ];
    const { store } = createInMemoryOverlayStore({
      "codex:t-already": {
        backend: "codex",
        threadId: "t-already",
        executionMode: "default",
        extraLinkedDirectories: [],
        lastSeenUpdatedAt: 5_000,
        lastSeenAt: now,
      },
      "codex:t-mutated": {
        backend: "codex",
        threadId: "t-mutated",
        executionMode: "default",
        extraLinkedDirectories: [],
        lock: { lockedAt: 1, source: "operator", note: "Old" },
      },
    });
    const codexClient = new CountingBackendClient(activeThreads);
    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore: store as never,
      claudeBackendOptions: { store: claudeStore },
    });
    openRegistries.push(registry);

    const callOrder: string[] = [];
    const origSetThreadsLock = registry.setThreadsLock.bind(registry);
    vi.spyOn(registry, "setThreadsLock").mockImplementation(async (req, origin, options) => {
      callOrder.push(req.locked ? "lock" : "unlock");
      return await origSetThreadsLock(req, origin, options);
    });
    registry.setAgentThreadActions({
      archiveThread: vi.fn(),
      setThreadPin: vi.fn(),
      markThreadSeen: vi.fn(),
      setThreadsSettled: vi.fn(async ({ threads, settled }: { threads: readonly { backend: AppServerBackendKind; threadId: string }[]; settled: boolean }) => {
        callOrder.push(`settled:${settled}`);
        return threads.map((t) => ({ backend: t.backend, threadId: t.threadId, changed: true }));
      }),
      setThreadsPin: vi.fn(async ({ threads, pinned }: { threads: readonly { backend: AppServerBackendKind; threadId: string }[]; pinned: boolean }) => {
        callOrder.push(`pinned:${pinned}`);
        return threads.map((t) => ({ backend: t.backend, threadId: t.threadId, changed: true }));
      }),
      markThreadsSeen: vi.fn(async ({ threads }: { threads: readonly { backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number }[] }) => {
        callOrder.push("seen");
        return threads.map((t) => ({
          backend: t.backend,
          threadId: t.threadId,
          seenAt: now,
          seenUpdatedAt: t.seenUpdatedAt,
          changed: t.threadId !== "t-already",
        }));
      }),
    });

    const callBulk = async (args: Record<string, unknown>) =>
      await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
        operation: "mutate_threads",
        context: { backend: "codex", threadId: "caller-thread" },
        args: args as never,
      });

    // 1. Contradictory settled: true + pinned: true rejected cleanly.
    const invalidCombo = await callBulk({
      targets: [{ backend: "codex", threadId: "t-mutated" }],
      settled: true,
      pinned: true,
    });
    expect(invalidCombo.ok).toBe(false);
    if (!invalidCombo.ok) expect(invalidCombo.error.code).toBe("invalid_arguments");

    // 2. dryRun and live execution both skip multi-field all-unchanged targets (including unread: false).
    const multiDry = await callBulk({
      targets: [{ backend: "codex", threadId: "t-already" }],
      settled: false,
      pinned: false,
      unread: false,
      locked: false,
      dryRun: true,
    });
    const multiLive = await callBulk({
      targets: [{ backend: "codex", threadId: "t-already" }],
      settled: false,
      pinned: false,
      unread: false,
      locked: false,
      dryRun: false,
    });
    expect(multiDry.ok && "bulkMutation" in multiDry.data && multiDry.data.bulkMutation.results[0]).toMatchObject({
      status: "skipped",
      code: "already_in_state",
    });
    expect(multiLive.ok && "bulkMutation" in multiLive.data && multiLive.data.bulkMutation.results[0]).toMatchObject({
      status: "skipped",
      code: "already_in_state",
    });

    // 3. Execution order parity: unlock -> settled -> pinned -> unread.
    callOrder.length = 0;
    const unlockCombo = await callBulk({
      targets: [{ backend: "codex", threadId: "t-mutated" }],
      locked: false,
      settled: true,
      pinned: false,
      unread: false,
    });
    expect(unlockCombo.ok && "bulkMutation" in unlockCombo.data && unlockCombo.data.bulkMutation.summary.applied).toBe(1);
    expect(callOrder).toEqual(["unlock", "settled:true", "pinned:false", "seen"]);

    // 4. Execution order parity: settled -> pinned -> unread -> lock.
    callOrder.length = 0;
    const lockCombo = await callBulk({
      targets: [{ backend: "codex", threadId: "t-mutated" }],
      settled: false,
      pinned: true,
      unread: true,
      locked: true,
      lockNote: "Re-locked",
    });
    expect(lockCombo.ok && "bulkMutation" in lockCombo.data && lockCombo.data.bulkMutation.summary.applied).toBe(1);
    expect(callOrder).toEqual(["settled:false", "pinned:true", "seen", "lock"]);
  });

  it("scales O(1) in provider listings, overlay reads, and bulk action calls across n = 10, 25, 50 targets", async () => {
    const countsByN: Array<{ n: number; lists: number; overlayReads: number; bulkSettles: number }> = [];
    for (const n of [10, 25, 50]) {
      const threadIds = Array.from({ length: n }, (_, i) => `scale-${n}-${i + 1}`);
      const activeThreads = [
        makeThreadSummary("caller-thread"),
        ...threadIds.map((id) => makeThreadSummary(id, { updatedAt: 5_000 })),
      ];
      const { store } = createInMemoryOverlayStore();
      const codexClient = new CountingBackendClient(activeThreads);
      const claudeStore = new ClaudeSessionStore("/contrived/claude");
      vi.spyOn(claudeStore, "list").mockResolvedValue([]);
      const registry = createDesktopBackendRegistry({
        codexClient: codexClient as never,
        overlayStore: store as never,
        claudeBackendOptions: { store: claudeStore },
      });
      openRegistries.push(registry);

      const listSpy = vi.spyOn(registry, "listThreads");
      const overlayReadSpy = vi.spyOn(store, "getThreadOverlayStates");
      const setThreadsSettled = vi.fn(async ({ threads }: { threads: readonly { backend: AppServerBackendKind; threadId: string }[] }) =>
        threads.map((t) => ({ backend: t.backend, threadId: t.threadId, settledAt: 100, changed: true })));
      registry.setAgentThreadActions({
        archiveThread: vi.fn(),
        setThreadPin: vi.fn(),
        markThreadSeen: vi.fn(),
        setThreadsSettled,
      });

      const res = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
        operation: "mutate_threads",
        context: { backend: "codex", threadId: "caller-thread" },
        args: {
          targets: threadIds.map((threadId) => ({ backend: "codex" as const, threadId })),
          settled: true,
        },
      });
      expect(res.ok && "bulkMutation" in res.data && res.data.bulkMutation.summary.applied).toBe(n);
      countsByN.push({
        n,
        lists: listSpy.mock.calls.length,
        overlayReads: overlayReadSpy.mock.calls.length,
        bulkSettles: setThreadsSettled.mock.calls.length,
      });
    }
    // Constant O(1) work across n = 10, 25, 50 targets (zero per-target growth).
    for (const sample of countsByN) {
      expect(sample.lists).toBe(1);
      expect(sample.bulkSettles).toBe(1);
      expect(sample.overlayReads).toBe(countsByN[0]!.overlayReads);
      expect(sample.overlayReads).toBeLessThanOrEqual(3);
    }
  });
});
