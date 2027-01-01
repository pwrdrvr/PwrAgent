import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { registryModules } from "../app-server/backend-registry-wiring";
import { ARCHIVE_CLEANUP_PAUSE_MS } from "../app-server/archive-cleanup-queue";
import type { ClaudeSession } from "../claude/claude-session-store";
import type { ArchiveCleanupCheckpointStore } from "../state/archive-cleanup-checkpoint";
import { buildFleetRegistry, raw, worktree, type Fleet } from "./fixtures/archive-fleet-harness";

const fsModel = vi.hoisted(() => ({
  removed: new Set<string>(),
  aliases: new Map<string, string>(),
  realpathCalls: 0,
  /** Calls on a `/contrived` path that reached the real filesystem. */
  realProbes: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const path = await import("node:path");
  const toModel = (value: string) => process.platform === "win32"
    ? value.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/").toLowerCase() : value;
  const toNative = (value: string) => process.platform === "win32" ? path.resolve(value) : value;
  const resolveAlias = (value: string) => {
    for (const [alias, target] of fsModel.aliases) {
      if (value === alias || value.startsWith(alias + "/")) return target + value.slice(alias.length);
    }
    return value;
  };
  // Every other function passes through, but notes a call on a `/contrived`
  // path: one finishes in wall-clock time, outside the fake timers.
  const passthrough = Object.fromEntries(Object.entries(actual).map(([name, value]) => [name, typeof value === "function"
    ? (...args: unknown[]) => {
      if (typeof args[0] === "string" && toModel(args[0]).startsWith("/contrived")) fsModel.realProbes.push(`${name} ${args[0]}`);
      return (value as (...rest: unknown[]) => unknown)(...args);
    }
    : value]));
  return {
    ...passthrough,
    realpath: vi.fn(async (filePath: Parameters<typeof actual.realpath>[0]) => {
      if (typeof filePath === "string" && toModel(filePath).startsWith("/contrived")) {
        fsModel.realpathCalls += 1;
        const resolved = resolveAlias(toModel(filePath));
        if (fsModel.removed.has(resolved)) throw Object.assign(new Error("Removed"), { code: "ENOENT" });
        return toNative(resolved);
      }
      return await actual.realpath(filePath);
    }),
    stat: vi.fn(async (filePath: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
      if (typeof filePath === "string" && toModel(filePath).startsWith("/contrived")) {
        if (fsModel.removed.has(resolveAlias(toModel(filePath)))) throw Object.assign(new Error("Removed"), { code: "ENOENT" });
        return { isDirectory: () => true } as Awaited<ReturnType<typeof actual.stat>>;
      }
      return await actual.stat(filePath, options);
    }),
  };
});

const registryLog = vi.hoisted(() => ({ debug() {}, info() {}, warn() {}, error() {} }));
vi.mock("../log", () => ({ getMainLogger: () => registryLog }));
vi.mock("../app-server/worktree-container-service", () => ({ WorktreeContainerService: class {
  async containerPath(): Promise<undefined> { return undefined; }
  comparisonPaths(containerPath: string): string[] { return [containerPath]; }
  worktreeComparisonPaths(worktreePath: string): string[] { return [worktreePath]; }
} }));
vi.mock("../app-server/thread-assets", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app-server/thread-assets")>(),
  deleteThreadAssets: vi.fn(async () => {}),
}));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

function createMemoryCheckpoint(): ArchiveCleanupCheckpointStore {
  return {
    save: vi.fn(),
    recover: vi.fn(() => []),
  } as unknown as ArchiveCleanupCheckpointStore;
}

type Step =
  | { kind: "startList"; enriched: boolean }
  | { kind: "finishList" }
  | { kind: "archiveNext"; emitProviderArchived: boolean }
  | { kind: "emitProviderArchived"; targetIndex: number }
  | { kind: "tickPacer"; steps: number }
  | { kind: "staleObserve"; targetIndex: number; enriched: boolean }
  | { kind: "externalRestore"; targetIndex: number; advanceUpdatedAt?: boolean };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("startList" as const), enriched: fc.boolean() }),
  fc.constant({ kind: "finishList" as const }),
  fc.record({ kind: fc.constant("archiveNext" as const), emitProviderArchived: fc.boolean() }),
  fc.record({ kind: fc.constant("emitProviderArchived" as const), targetIndex: fc.integer({ min: 0, max: 11 }) }),
  fc.record({ kind: fc.constant("tickPacer" as const), steps: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ kind: fc.constant("externalRestore" as const), targetIndex: fc.integer({ min: 0, max: 11 }) }),
);

type Scenario = {
  targetCount: number;
  unrelatedCount: number;
  steps: Step[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  targetCount: fc.integer({ min: 3, max: 12 }),
  unrelatedCount: fc.integer({ min: 2, max: 10 }),
  steps: fc.array(stepArb, { minLength: 6, maxLength: 28, size: "max" }),
});

type CompletionRecord = {
  threadId: string;
  error?: string;
  cleanup: Array<{ removedWorktree: boolean; skippedReason?: string; error?: string; worktreePath?: string }>;
};

async function replay(scenario: Scenario) {
  vi.useFakeTimers();
  fsModel.removed.clear();
  fsModel.aliases.clear();
  const fleet: Fleet = {
    rows: new Map(),
    overlays: new Map<string, ThreadOverlayState>(),
    targets: [],
    checkouts: new Set(),
  };
  const targetIds: string[] = [];
  for (let index = 0; index < scenario.targetCount; index += 1) {
    const id = `settled-${index}`;
    const wt = `/contrived/worktrees/${id}`;
    targetIds.push(id);
    fleet.targets.push(id);
    fleet.checkouts.add(wt);
    fleet.rows.set(id, { thread: raw(id, wt, 1_000 + index), archived: false, updatedAt: 1_000 + index });
  }
  for (let index = 0; index < scenario.unrelatedCount; index += 1) {
    const id = `unrelated-${index}`;
    const cwd = `/contrived/projects/${id}`;
    fleet.rows.set(id, { thread: raw(id, cwd, 500 + index), archived: false, updatedAt: 500 + index });
  }

  const removals: Array<{ checkout: string; users: string[]; threadId: string }> = [];
  const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint(), {
    onRemove: (checkout, params) => {
      const users = [...fleet.rows].filter(([, row]) => !row.archived && row.thread.projectKey === checkout).map(([id]) => id);
      removals.push({ checkout, users, threadId: params.threadId });
    },
  });

  const verifyQueries: Array<{ archived: boolean; cwd?: string }> = [];
  const originalListPage = fixture.client.listArchiveCleanupThreadsPage.getMockImplementation()!;
  fixture.client.listArchiveCleanupThreadsPage.mockImplementation(async (params) => {
    if (params.cwd) verifyQueries.push({ archived: params.archived, cwd: params.cwd });
    return await originalListPage(params);
  });

  // Wire `listThreads` to snapshot active rows when called and pause until `finishList` releases it,
  // reproducing a sidebar/navigation refresh that starts before an archive and finishes after it.
  const parkedLists: Array<{ release: () => void; promise: Promise<AppServerThreadSummary[]> }> = [];
  fixture.client.listThreads.mockImplementation((params?: { archived?: boolean; enrichDirectories?: boolean }) => {
    const archived = params?.archived === true;
    const enriched = params?.enrichDirectories !== false;
    const snapshot = [...fleet.rows.values()]
      .filter((row) => row.archived === archived)
      .map((row) => {
        const cwd = row.thread.projectKey;
        const isWt = cwd?.startsWith("/contrived/worktrees/");
        return {
          ...row.thread,
          updatedAt: row.updatedAt,
          linkedDirectories: cwd
            ? [enriched && isWt ? worktree(cwd, cwd) : { id: cwd, kind: "local" as const, label: "repo", path: cwd }]
            : [],
        };
      });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const result = gate.then(() => snapshot);
    parkedLists.push({ release, promise: result });
    return result;
  });

  const completions = new Map<string, CompletionRecord>();
  fixture.registry.onEvent((event: AgentEvent) => {
    if (event.notification.method !== "thread/archiveCleanup/completed") return;
    const params = event.notification.params as CompletionRecord;
    completions.set(params.threadId, params);
  });

  const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
  const archivedIds: string[] = [];
  const externallyRestoredIds = new Set<string>();
  const providerPagesAtRestore = new Map<string, number>();
  const pendingListCalls: Promise<unknown>[] = [];
  let nextTarget = 0;
  let externalRestoreClock = 2_000_000;

  const advancePacerSteps = async (steps: number) => {
    for (let index = 0; index < steps; index += 1) {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
    }
  };

  try {
    for (const step of scenario.steps) {
      if (step.kind === "startList") {
        const call = fixture.registry.listThreads({
          backend: "codex",
          archived: false,
          callerReason: "navigation-snapshot",
          enrichDirectories: step.enriched,
          forceRefresh: true,
        });
        pendingListCalls.push(call);
        // Let the registry reach `client.listThreads` and take its pre-archive snapshot.
        await Promise.resolve();
        await Promise.resolve();
      } else if (step.kind === "finishList") {
        const parked = parkedLists.shift();
        if (parked) {
          parked.release();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        }
      } else if (step.kind === "archiveNext") {
        if (nextTarget >= targetIds.length) continue;
        const threadId = targetIds[nextTarget++]!;
        await fixture.registry.archiveThread({ backend: "codex", threadId, backgroundCleanup: true });
        archivedIds.push(threadId);
        if (step.emitProviderArchived) {
          await fixture.receiveProviderNotification({ method: "thread/archived", params: { threadId } });
        }
      } else if (step.kind === "emitProviderArchived") {
        const id = targetIds[step.targetIndex % targetIds.length]!;
        if (!archivedIds.includes(id) || completions.has(id)) continue;
        await fixture.receiveProviderNotification({ method: "thread/archived", params: { threadId: id } });
      } else if (step.kind === "tickPacer") {
        await advancePacerSteps(step.steps);
      } else if (step.kind === "staleObserve") {
        const id = targetIds[step.targetIndex % targetIds.length]!;
        const row = fleet.rows.get(id)!;
        const cwd = row.thread.projectKey!;
        coordinator.observeActiveThreadWorkspace(
          {
            ...row.thread,
            updatedAt: row.updatedAt,
            linkedDirectories: [step.enriched ? worktree(cwd, cwd) : { id: cwd, kind: "local", label: "repo", path: cwd }],
          },
          step.enriched,
        );
      } else if (step.kind === "externalRestore") {
        const id = targetIds[step.targetIndex % targetIds.length]!;
        const row = fleet.rows.get(id)!;
        if (!row.archived) continue;
        // Externally restore only if its cleanup has not already completed removal.
        if (completions.has(id) || fsModel.removed.has(row.thread.projectKey!)) continue;
        // Codex `thread/unarchive` normally advances `updated_at` (protocol-captured behavior
        // relied upon by `readArchiveFleetCodexDelta`). Callers can pass `advanceUpdatedAt: false`
        // to test old-`updatedAt` restores that only fresh active listings + `verifyObservedActive`
        // can catch.
        row.archived = false;
        if (step.advanceUpdatedAt !== false) {
          row.updatedAt = (externalRestoreClock += 1);
        }
        externallyRestoredIds.add(id);
        providerPagesAtRestore.set(id, fixture.counts.providerPages);
      }
    }

    // Archive any remaining targets sequentially, as bulk Archive Settled does.
    while (nextTarget < targetIds.length) {
      const threadId = targetIds[nextTarget++]!;
      await fixture.registry.archiveThread({ backend: "codex", threadId, backgroundCleanup: true });
      archivedIds.push(threadId);
    }

    // Release any still-parked lists while cleanups drain.
    while (parkedLists.length > 0) {
      parkedLists.shift()!.release();
      await advancePacerSteps(1);
    }
    await Promise.all(pendingListCalls);

    // Drain every background cleanup to completion.
    const expectedCompletions = archivedIds.length;
    const maxTicks = Math.max(500, expectedCompletions * 6);
    for (let guard = 0; guard < maxTicks && completions.size < expectedCompletions; guard += 1) {
      await advancePacerSteps(1);
    }
    expect(completions.size).toBe(expectedCompletions);

    // Safety oracle: no removal may ever happen while an active provider row uses the checkout.
    for (const removal of removals) {
      expect(removal.users, `removed ${removal.checkout} while active users held it`).toEqual([]);
    }

    // Liveness & fidelity oracle: every thread that remained archived in the provider must
    // complete cleanup without "Archived thread metadata was not found..." and remove its worktree.
    for (const id of archivedIds) {
      const completion = completions.get(id)!;
      const wt = `/contrived/worktrees/${id}`;
      if (externallyRestoredIds.has(id)) {
        expect(fsModel.removed.has(wt), `externally restored ${id} worktree must be kept`).toBe(false);
        continue;
      }
      expect(completion.error, `${id} cleanup error`).toBeUndefined();
      expect(completion.cleanup, `${id} cleanup results`).toHaveLength(1);
      expect(completion.cleanup[0]!.skippedReason, `${id} skippedReason`).toBeUndefined();
      expect(completion.cleanup[0]!.error, `${id} worktree error`).toBeUndefined();
      expect(completion.cleanup[0]!.removedWorktree, `${id} removedWorktree`).toBe(true);
      expect(fsModel.removed.has(wt), `${id} worktree removed`).toBe(true);
    }

    return { verifyQueries, counts: fixture.counts, completions, externallyRestoredIds, providerPagesAtRestore };
  } finally {
    await fixture.registry.close();
  }
}

describe("bulk archive background cleanup with overlapping active listings", () => {
  // Pinned regression: in-flight unenriched active listThreads resolves after queued threads are
  // already indexed as archived in ArchiveFleetIndex.
  it("completes cleanup when an in-flight active listThreads resolves after queued threads are indexed as archived", async () => {
    await replay({
      targetCount: 10,
      unrelatedCount: 4,
      steps: [
        // Archive targets 0 and 1, then advance the pacer so the fleet index finishes building
        // (target 0 completes while target 1 keeps the batch alive).
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 10 },
        // Start an active listThreads while targets 2..9 are still active.
        { kind: "startList", enriched: false },
        // Archive targets 2..9 sequentially (> ARCHIVE_CLEANUP_CONCURRENCY=4), then let workers
        // flush the dirty "archived" marks into the fleet index while later targets are still queued.
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 4 },
        // Now the stale listThreads resolves containing targets 2..9 as active!
        { kind: "finishList" },
      ],
    });
  });

  // Pinned regression: direct stale active observation arrives for a queued thread that is still
  // archived in the provider (verifies provider-checked membership in ArchiveCleanupInventory).
  it("completes cleanup when a stale direct active observation arrives for a queued thread that is still archived in the provider", async () => {
    await replay({
      targetCount: 10,
      unrelatedCount: 3,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 10 },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 4 },
        // settled-7 is archived and already in the fleet index, still waiting for a cleanup worker.
        { kind: "staleObserve", targetIndex: 7, enriched: true },
      ],
    });
  });

  // Pinned shrunk counterexample (seed 1280647387): stale active observation arrives mid-flight
  // while settled-0 is between initial metadata discovery and its worktree revision refresh.
  it("completes cleanup when a stale active observation arrives mid-flight during a cleanup job", async () => {
    await replay({
      targetCount: 3,
      unrelatedCount: 2,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 3 },
        { kind: "tickPacer", steps: 2 },
        { kind: "tickPacer", steps: 1 },
        { kind: "tickPacer", steps: 1 },
        { kind: "staleObserve", targetIndex: 0, enriched: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "externalRestore", targetIndex: 1 },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "startList", enriched: false },
        { kind: "archiveNext", emitProviderArchived: false },
      ],
    });
  });

  // Pinned shrunk counterexample (seed -991992489): an in-flight enriched active listThreads
  // resolves while settled-1 is in removal admission; it must not write stale directory overlays
  // onto settled-1 and abort its removal admission.
  it("does not reconcile stale directory overlays onto an archiving thread during removal admission", async () => {
    await replay({
      targetCount: 3,
      unrelatedCount: 2,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 3 },
        { kind: "tickPacer", steps: 2 },
        { kind: "tickPacer", steps: 2 },
        { kind: "startList", enriched: true },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 3 },
        { kind: "tickPacer", steps: 3 },
        { kind: "startList", enriched: false },
        { kind: "startList", enriched: false },
        { kind: "archiveNext", emitProviderArchived: false },
      ],
    });
  });

  // Safety oracle: a thread already indexed as archived in the fleet index that is genuinely
  // restored externally (with an old updatedAt below the fleet delta watermark) and observed by
  // a fresh active listThreads started after archive must keep its worktree via verifyObservedActive.
  it("keeps the worktree when a thread is genuinely restored externally and revealed by a fresh active listing", async () => {
    const result = await replay({
      targetCount: 6,
      unrelatedCount: 3,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        // Advance the pacer so the fleet index builds with settled-5 archived while settled-5
        // is still waiting behind the 4-worker concurrency limit.
        { kind: "tickPacer", steps: 8 },
        // Externally restore settled-5 with its pre-archive updatedAt (below the fleet watermark)
        // so only the fresh active listing + verifyObservedActive can flip it back to active.
        { kind: "externalRestore", targetIndex: 5, advanceUpdatedAt: false },
        // A fresh active listThreads starts AFTER the archive and reveals settled-5 as active.
        { kind: "startList", enriched: false },
        { kind: "finishList" },
      ],
    });
    expect(result.externallyRestoredIds.has("settled-5")).toBe(true);
    expect(result.providerPagesAtRestore.get("settled-5") ?? 0).toBeGreaterThan(0);
    expect(result.verifyQueries).toContainEqual({
      archived: false,
      cwd: "/contrived/worktrees/settled-5",
    });
    expect(fsModel.removed.has("/contrived/worktrees/settled-5")).toBe(false);
  });

  // Delayed acknowledged duplicate `thread/archived` notifications must not advance
  // archivedObservationSequences past a post-archive active listing that already started.
  it("does not advance the archive observation fence when an acknowledged duplicate thread/archived arrives after a fresh listing starts", async () => {
    const result = await replay({
      targetCount: 6,
      unrelatedCount: 3,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 8 },
        // Restore settled-5 with an old updatedAt, start a fresh post-archive active listThreads,
        // then deliver the delayed acknowledged thread/archived before the listing finishes.
        { kind: "externalRestore", targetIndex: 5, advanceUpdatedAt: false },
        { kind: "startList", enriched: false },
        { kind: "emitProviderArchived", targetIndex: 5 },
        { kind: "finishList" },
      ],
    });
    expect(result.externallyRestoredIds.has("settled-5")).toBe(true);
    expect(result.providerPagesAtRestore.get("settled-5") ?? 0).toBeGreaterThan(0);
    expect(result.verifyQueries).toContainEqual({
      archived: false,
      cwd: "/contrived/worktrees/settled-5",
    });
    expect(fsModel.removed.has("/contrived/worktrees/settled-5")).toBe(false);
  });

  // Pinned MBT counterexample (seed 364525519): an acknowledged duplicate `thread/archived`
  // arriving after the fleet index already observed an external restore must not mark the
  // restored row archived again and remove its active worktree.
  it("does not overwrite a fleet-observed external restore when an acknowledged duplicate thread/archived arrives late", async () => {
    await replay({
      targetCount: 4,
      unrelatedCount: 2,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "externalRestore", targetIndex: 1 },
        { kind: "externalRestore", targetIndex: 0 },
        { kind: "tickPacer", steps: 1 },
        { kind: "emitProviderArchived", targetIndex: 0 },
        { kind: "emitProviderArchived", targetIndex: 1 },
      ],
    });
    expect(fsModel.removed.has("/contrived/worktrees/settled-1")).toBe(false);
  });

  // Pinned MBT counterexample (seed -1158164709): an archive mark that arrives while
  // rebuildArchiveFleet is in flight, followed by an external restore before the rebuild's
  // provider scan reads Codex, must not be blindly applied as archived=true after replaceAll
  // already observed the row active at or below codexWatermark.
  it("verifies a concurrent archive mark with the provider when a fleet rebuild observes the thread active", async () => {
    const result = await replay({
      targetCount: 3,
      unrelatedCount: 2,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 1 },
        { kind: "staleObserve", targetIndex: 0, enriched: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "externalRestore", targetIndex: 1 },
        { kind: "externalRestore", targetIndex: 0 },
        { kind: "tickPacer", steps: 1 },
      ],
    });
    expect(result.externallyRestoredIds.has("settled-1")).toBe(true);
    expect(fsModel.removed.has("/contrived/worktrees/settled-1")).toBe(false);
    expect(fsModel.removed.has("/contrived/worktrees/settled-2")).toBe(true);
  });

  // Mid-refresh dirty-mark epoch race: a newer thread/unarchived arriving while
  // refreshDirtyArchiveFleetRows is reading overlays at an earlier epoch must not be
  // overwritten by the older archived=true result or left unsettled after refreshArchiveFleet.
  it("does not overwrite a newer dirty mark or leave dirty rows unsettled after incremental fleet refresh", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const wt0 = "/contrived/worktrees/epoch-0";
    const wt1 = "/contrived/worktrees/epoch-1";
    const fleet: Fleet = {
      rows: new Map([
        ["epoch-0", { thread: raw("epoch-0", wt0, 1_000), archived: false, updatedAt: 1_000 }],
        ["epoch-1", { thread: raw("epoch-1", wt1, 1_001), archived: false, updatedAt: 1_001 }],
      ]),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: ["epoch-0", "epoch-1"],
      checkouts: new Set([wt0, wt1]),
    };
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint());
    const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
    const inventory = coordinator["cleanupInventory"] as unknown as {
      archiveFleet?: { index: { markDirty: (key: string, change: string) => void; dirtyCount: number; get: (key: string) => { archived: boolean } | undefined } };
      refreshArchiveFleet: (index: unknown) => Promise<string>;
      readArchiveFleetOverlays: (...args: unknown[]) => Promise<unknown>;
    };
    const completions = new Set<string>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method === "thread/archiveCleanup/completed") {
        completions.add((event.notification.params as { threadId: string }).threadId);
      }
    });
    try {
      await fixture.registry.archiveThread({ backend: "codex", threadId: "epoch-0", backgroundCleanup: true });
      await fixture.registry.archiveThread({ backend: "codex", threadId: "epoch-1", backgroundCleanup: true });
      for (let tick = 0; tick < 40 && completions.size < 1; tick += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      const index = inventory.archiveFleet!.index;
      index.markDirty("codex:epoch-1", "archived");
      const originalReadOverlays = inventory.readArchiveFleetOverlays.bind(inventory);
      let unarchivedMidRefresh = false;
      vi.spyOn(inventory, "readArchiveFleetOverlays").mockImplementation(async (...args: unknown[]) => {
        const result = await originalReadOverlays(...args);
        if (!unarchivedMidRefresh) {
          unarchivedMidRefresh = true;
          fleet.rows.get("epoch-1")!.archived = false;
          await fixture.receiveProviderNotification({ method: "thread/unarchived", params: { threadId: "epoch-1" } });
        }
        return result;
      });
      await inventory.refreshArchiveFleet(index);
      expect(unarchivedMidRefresh).toBe(true);
      expect(index.dirtyCount).toBe(0);
      expect(index.get("codex:epoch-1")?.archived).toBe(false);
    } finally {
      await fixture.registry.close();
    }
  });

  // Scaling regression: verifying k observed-active Codex threads sharing one workspace cwd
  // must query listArchiveCleanupThreadsPage({ archived: false, cwd }) once per cwd, not O(k).
  it("deduplicates Codex active-workspace verification page reads per cwd across dirty observed-active threads", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const sharedCwd = "/contrived/projects/shared-verify";
    const fleet: Fleet = {
      rows: new Map(),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: [],
      checkouts: new Set(),
    };
    for (let index = 0; index < 120; index += 1) {
      const id = `bg-${index}`;
      fleet.rows.set(id, { thread: raw(id, `/contrived/projects/bg-${index % 10}`, 100 + index), archived: false, updatedAt: 100 + index });
    }
    const targets = Array.from({ length: 6 }, (_, index) => `wt-${index}`);
    for (let index = 0; index < targets.length; index += 1) {
      const id = targets[index]!;
      const wt = `/contrived/worktrees/${id}`;
      fleet.targets.push(id);
      fleet.checkouts.add(wt);
      fleet.rows.set(id, { thread: raw(id, wt, 1_000 + index), archived: false, updatedAt: 1_000 + index });
    }
    const activeInShared = 15;
    for (let index = 0; index < activeInShared; index += 1) {
      const id = `active-shared-${index}`;
      fleet.rows.set(id, { thread: raw(id, sharedCwd, 500 + index), archived: false, updatedAt: 500 + index });
    }
    const archivedInShared = Array.from({ length: 20 }, (_, index) => `arch-shared-${index}`);
    for (let index = 0; index < archivedInShared.length; index += 1) {
      const id = archivedInShared[index]!;
      fleet.rows.set(id, { thread: raw(id, sharedCwd, 200 + index), archived: true, updatedAt: 200 + index });
    }
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint());
    let sharedCwdPages = 0;
    let sharedCwdRows = 0;
    const originalListPage = fixture.client.listArchiveCleanupThreadsPage.getMockImplementation()!;
    fixture.client.listArchiveCleanupThreadsPage.mockImplementation(async (params) => {
      const page = await originalListPage(params);
      if (params.cwd === sharedCwd && !params.archived) {
        sharedCwdPages += 1;
        sharedCwdRows += page.threads.length;
      }
      return page;
    });
    const completions = new Set<string>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method === "thread/archiveCleanup/completed") {
        completions.add((event.notification.params as { threadId: string }).threadId);
      }
    });
    const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
    try {
      for (const id of targets) {
        await fixture.registry.archiveThread({ backend: "codex", threadId: id, backgroundCleanup: true });
      }
      for (let tick = 0; tick < 80 && completions.size < 1; tick += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(completions.size).toBeGreaterThanOrEqual(1);
      expect(completions.has("wt-5")).toBe(false);
      for (const id of archivedInShared) {
        coordinator.observeActiveThreadWorkspace(
          { ...raw(id, sharedCwd, 200), linkedDirectories: [{ id: sharedCwd, kind: "local", label: "repo", path: sharedCwd }] },
          false,
        );
      }
      for (let guard = 0; guard < 300 && completions.size < targets.length; guard += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(completions.size).toBe(targets.length);
      expect(sharedCwdPages).toBe(1);
      expect(sharedCwdRows).toBe(activeInShared);
    } finally {
      await fixture.registry.close();
    }
  });

  // Re-check staleness across async directory reconciliation: archiving a thread while an earlier
  // thread's replaceWorkspaceLinkedDirectory await is in flight must not write an overlay onto it.
  it("re-checks active observation staleness across awaits during Codex directory relationship reconciliation", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const wt1 = "/contrived/worktrees/reconcile-1";
    const wt2 = "/contrived/worktrees/reconcile-2";
    const fleet: Fleet = {
      rows: new Map([
        ["reconcile-1", { thread: raw("reconcile-1", wt1, 1_000), archived: false, updatedAt: 1_000 }],
        ["reconcile-2", { thread: raw("reconcile-2", wt2, 1_001), archived: false, updatedAt: 1_001 }],
      ]),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: ["reconcile-2"],
      checkouts: new Set([wt1, wt2]),
    };
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint());
    fixture.client.listThreads.mockImplementation(async () => [
      { ...raw("reconcile-1", wt1, 1_000), linkedDirectories: [worktree(wt1, wt1)] },
      { ...raw("reconcile-2", wt2, 1_001), linkedDirectories: [worktree(wt2, wt2)] },
    ]);
    const directoryService = registryModules(fixture.registry).threadDirectoryService;
    const originalReplace = directoryService.replaceWorkspaceLinkedDirectory.bind(directoryService);
    const replacedThreadIds: string[] = [];
    let archiveReconcile2Promise: Promise<unknown> | undefined;
    vi.spyOn(directoryService, "replaceWorkspaceLinkedDirectory").mockImplementation(async (params) => {
      replacedThreadIds.push(params.threadId);
      if (params.threadId === "reconcile-1") {
        // Archive reconcile-2 mid-loop before reconcile-1's overlay write resolves.
        archiveReconcile2Promise = fixture.registry.archiveThread({
          backend: "codex",
          threadId: "reconcile-2",
          backgroundCleanup: true,
        });
        await archiveReconcile2Promise;
      }
      return await originalReplace(params);
    });
    const completions = new Map<string, CompletionRecord>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method !== "thread/archiveCleanup/completed") return;
      const params = event.notification.params as CompletionRecord;
      completions.set(params.threadId, params);
    });
    try {
      await fixture.registry.listThreads({
        backend: "codex",
        archived: false,
        callerReason: "navigation-snapshot",
        enrichDirectories: true,
        forceRefresh: true,
      });
      await archiveReconcile2Promise;
      for (let guard = 0; guard < 200 && !completions.has("reconcile-2"); guard += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(replacedThreadIds).toEqual(["reconcile-1"]);
      const result = completions.get("reconcile-2");
      expect(result?.error).toBeUndefined();
      expect(result?.cleanup[0]?.skippedReason).toBeUndefined();
      expect(result?.cleanup[0]?.removedWorktree).toBe(true);
      expect(fsModel.removed.has(wt2)).toBe(true);
    } finally {
      await fixture.registry.close();
    }
  });

  // Re-check staleness across async directory backfill: archiving a thread while
  // codex.enrichThreadDirectories is in flight must skip replaceWorkspaceLinkedDirectory on it.
  it("re-checks active observation staleness across awaits during Codex directory relationship backfill", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const wt = "/contrived/.worktrees/backfill-1";
    const fleet: Fleet = {
      rows: new Map([
        ["backfill-1", { thread: raw("backfill-1", wt, 1_000), archived: false, updatedAt: 1_000 }],
      ]),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: ["backfill-1"],
      checkouts: new Set([wt]),
    };
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint());
    fixture.client.listThreads.mockImplementation(async () => [
      { ...raw("backfill-1", wt, 1_000), linkedDirectories: [{ id: wt, kind: "local", label: "repo", path: wt }] },
    ]);
    fixture.client.readArchiveCleanupThreadSummary.mockImplementation(async (threadId: string) => {
      const row = fleet.rows.get(threadId);
      if (!row) throw new Error(`Thread metadata was not found: ${threadId}`);
      return { ...row.thread, updatedAt: row.updatedAt, linkedDirectories: [worktree(wt, wt)] };
    });
    fixture.client.enrichArchiveCleanupThreads.mockImplementation(async (threads: AppServerThreadSummary[]) =>
      threads.map((thread) => ({
        ...thread,
        linkedDirectories: thread.projectKey === wt ? [worktree(wt, wt)] : thread.linkedDirectories,
      })),
    );
    let releaseEnrich!: () => void;
    let enteredEnrich!: () => void;
    const enrichEntered = new Promise<void>((resolve) => { enteredEnrich = resolve; });
    const enrichGate = new Promise<void>((resolve) => { releaseEnrich = resolve; });
    (fixture.client as Record<string, unknown>).enrichThreadDirectories = vi.fn(
      async (threads: AppServerThreadSummary[]) => {
        enteredEnrich();
        await enrichGate;
        return threads.map((thread) => ({
          ...thread,
          linkedDirectories: [worktree(wt, wt)],
        }));
      },
    );
    const directoryService = registryModules(fixture.registry).threadDirectoryService;
    const replaceSpy = vi.spyOn(directoryService, "replaceWorkspaceLinkedDirectory");
    const completions = new Map<string, CompletionRecord>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method !== "thread/archiveCleanup/completed") return;
      const params = event.notification.params as CompletionRecord;
      completions.set(params.threadId, params);
    });
    try {
      const listPromise = fixture.registry.listThreads({
        backend: "codex",
        archived: false,
        callerReason: "directory-relationship-reconcile",
        enrichDirectories: false,
        forceRefresh: true,
      });
      await enrichEntered;
      await fixture.registry.archiveThread({
        backend: "codex",
        threadId: "backfill-1",
        backgroundCleanup: true,
      });
      releaseEnrich();
      await listPromise;
      for (let guard = 0; guard < 200 && !completions.has("backfill-1"); guard += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(replaceSpy).not.toHaveBeenCalled();
      const result = completions.get("backfill-1");
      expect(result?.error).toBeUndefined();
      expect(result?.cleanup[0]?.skippedReason).toBeUndefined();
      expect(result?.cleanup[0]?.removedWorktree).toBe(true);
      expect(fsModel.removed.has(wt)).toBe(true);
    } finally {
      await fixture.registry.close();
    }
  });

  // Large-batch overflow regression (> ARCHIVE_CLEANUP_QUEUE_LIMIT = 256): mirrors bulk Archive
  // Settled where late threads sit in archiveCleanupOverflow while earlier workers index them as
  // archived and overlapping active listThreads calls resolve.
  it("completes cleanup for a bulk batch past the 256-slot queue limit with overlapping active listings", async () => {
    await replay({
      targetCount: 270,
      unrelatedCount: 8,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 15 },
        { kind: "startList", enriched: false },
        ...Array.from({ length: 20 }, () => ({ kind: "archiveNext" as const, emitProviderArchived: false })),
        // Let a worker flush the dirty archived marks for settled-2..21 into the fleet index
        // before the overlapping pre-archive listThreads resolves.
        { kind: "tickPacer", steps: 30 },
        { kind: "finishList" },
        { kind: "startList", enriched: true },
        ...Array.from({ length: 248 }, () => ({ kind: "archiveNext" as const, emitProviderArchived: false })),
        { kind: "tickPacer", steps: 6 },
        { kind: "finishList" },
      ],
    });
  });

  // Backend coverage: a stale direct active observation on a Claude thread still archived in
  // ClaudeSessionStore must verify against Claude's listing rather than flipping it to active.
  it("verifies stale active observations against the Claude provider before flipping archived membership", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    fsModel.realProbes.length = 0;
    const claudeId = "11111111-1111-4111-8111-111111111111";
    const claudeWt = "/contrived/worktrees/claude-target";
    const codexSeeds = Array.from({ length: 6 }, (_, index) => `codex-seed-${index}`);
    const fleet: Fleet = {
      rows: new Map(codexSeeds.map((id, index) => [id, { thread: raw(id, `/contrived/worktrees/${id}`, 1_000 + index), archived: false, updatedAt: 1_000 + index }])),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: codexSeeds,
      checkouts: new Set([...codexSeeds.map((id) => `/contrived/worktrees/${id}`), claudeWt]),
    };
    const sessions: ClaudeSession[] = [
      { cwd: claudeWt, thread: { ...raw(claudeId, claudeWt, 1_000), source: "claude", linkedDirectories: [worktree(claudeWt, claudeWt)] } },
    ];
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint());
    vi.spyOn(fixture.claudeStore, "changeToken").mockResolvedValue("steady");
    vi.spyOn(fixture.claudeStore, "withMutation").mockImplementation(async (_id, work) => await work());
    vi.mocked(fixture.claudeStore.list).mockImplementation(async () => sessions);
    vi.spyOn(fixture.claudeStore, "read").mockImplementation(async (threadId) => {
      const entry = sessions.find((item) => item.thread.id === threadId);
      if (!entry) throw new Error(`Claude session not found: ${threadId}`);
      return entry;
    });
    vi.spyOn(fixture.claudeStore, "save").mockImplementation(async (session) => {
      const index = sessions.findIndex((item) => item.thread.id === session.thread.id);
      if (index >= 0) sessions[index] = session;
      else sessions.push(session);
    });
    const completions = new Map<string, CompletionRecord>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method !== "thread/archiveCleanup/completed") return;
      const params = event.notification.params as CompletionRecord;
      completions.set(params.threadId, params);
    });
    const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
    try {
      // Queue 6 Codex threads (> ARCHIVE_CLEANUP_CONCURRENCY=4) ahead of claudeId, let the
      // fleet index build with claudeId archived, then inject a stale active observation while
      // claudeId is still waiting for a cleanup worker.
      for (const id of codexSeeds) {
        await fixture.registry.archiveThread({ backend: "codex", threadId: id, backgroundCleanup: true });
      }
      await fixture.registry.archiveThread({ backend: "claude", threadId: claudeId, backgroundCleanup: true });
      for (let tick = 0; tick < 8; tick += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(completions.has(claudeId)).toBe(false);
      coordinator.observeActiveThreadWorkspace(
        { ...raw(claudeId, claudeWt, 1_000), source: "claude", linkedDirectories: [worktree(claudeWt, claudeWt)] },
        true,
      );
      for (let guard = 0; guard < 200 && !completions.has(claudeId); guard += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      // The wait above counts fake-timer steps. A real filesystem probe on
      // the Claude row's path finishes in wall-clock time instead, so a slow
      // runner spent every step before the cleanup completed. Checked first,
      // so that failure names the probe rather than a missing completion.
      expect(fsModel.realProbes).toEqual([]);
      const result = completions.get(claudeId);
      expect(result?.error).toBeUndefined();
      expect(result?.cleanup[0]?.skippedReason).toBeUndefined();
      expect(result?.cleanup[0]?.removedWorktree).toBe(true);
      expect(fsModel.removed.has(claudeWt)).toBe(true);
    } finally {
      await fixture.registry.close();
    }
  });

  // Pinned shrunk counterexample (seed -1868759291): an external restore of settled-1
  // arriving while settled-1's removal admission is parked on pacing checkpoints for
  // overlay refresh or directory enrichment must be caught by the final Codex recency
  // check rather than removing settled-1's active worktree.
  it("catches an external restore arriving during removal admission pacing checkpoints before removing the worktree", async () => {
    const result = await replay({
      targetCount: 5,
      unrelatedCount: 2,
      steps: [
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "tickPacer", steps: 1 },
        { kind: "tickPacer", steps: 2 },
        { kind: "externalRestore", targetIndex: 0 },
        { kind: "tickPacer", steps: 2 },
        { kind: "tickPacer", steps: 3 },
        { kind: "tickPacer", steps: 3 },
        { kind: "finishList" },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "externalRestore", targetIndex: 6 },
        { kind: "archiveNext", emitProviderArchived: false },
        { kind: "emitProviderArchived", targetIndex: 0 },
      ],
    });
    expect(result.externallyRestoredIds.has("settled-1")).toBe(true);
    expect(fsModel.removed.has("/contrived/worktrees/settled-1")).toBe(false);
  });

  // Multi-page Codex recency delta race: when 5+ external restores force
  // readArchiveFleetCodexDelta across multiple pages, an external restore of the
  // admission target between page 0 and page 1 moves ahead of page 0's cursor and
  // must still be caught by the trailing head-page recheck.
  it("catches an external restore that lands ahead of page 0 during a multi-page Codex recency delta", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const fleet: Fleet = {
      rows: new Map(),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: ["multi-target"],
      checkouts: new Set(["/contrived/worktrees/multi-target"]),
    };
    fleet.rows.set("multi-target", {
      thread: raw("multi-target", "/contrived/worktrees/multi-target", 1_000),
      archived: false,
      updatedAt: 1_000,
    });
    for (let index = 0; index < 6; index += 1) {
      const id = `active-peer-${index}`;
      fleet.rows.set(id, {
        thread: raw(id, `/contrived/projects/${id}`, 500 + index),
        archived: false,
        updatedAt: 500 + index,
      });
    }
    const removals: Array<{ checkout: string; users: string[] }> = [];
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint(), {
      onRemove: (checkout) => {
        const users = [...fleet.rows].filter(([, row]) => !row.archived && row.thread.projectKey === checkout).map(([id]) => id);
        removals.push({ checkout, users });
      },
      beforeAdmission: async () => {
        // Bump 6 active peers above the fleet watermark so multi-target's own
        // admission readArchiveFleetCodexDelta spans 2 pages (limit 5 + 1).
        for (let index = 0; index < 6; index += 1) {
          fleet.rows.get(`active-peer-${index}`)!.updatedAt = 2_000_000 + index;
        }
      },
    });
    const originalListPage = fixture.client.listArchiveCleanupThreadsPage.getMockImplementation()!;
    let injectedBetweenPages = false;
    fixture.client.listArchiveCleanupThreadsPage.mockImplementation(async (params) => {
      const page = await originalListPage(params);
      if (params.sortKey === "updated_at" && !params.cursor && !injectedBetweenPages && page.nextCursor) {
        injectedBetweenPages = true;
        // Restore multi-target right after page 0 returns, moving it ahead of page 0's cursor
        // while page 1 is still pending.
        const row = fleet.rows.get("multi-target")!;
        row.archived = false;
        row.updatedAt = 3_000_000;
      }
      return page;
    });
    const completions = new Set<string>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method === "thread/archiveCleanup/completed") {
        completions.add((event.notification.params as { threadId: string }).threadId);
      }
    });
    try {
      await fixture.registry.archiveThread({ backend: "codex", threadId: "multi-target", backgroundCleanup: true });
      for (let guard = 0; guard < 100 && !completions.has("multi-target"); guard += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(completions.has("multi-target")).toBe(true);
      expect(injectedBetweenPages).toBe(true);
      for (const removal of removals) {
        expect(removal.users, `removed ${removal.checkout} while active users held it`).toEqual([]);
      }
      expect(fsModel.removed.has("/contrived/worktrees/multi-target")).toBe(false);
    } finally {
      await fixture.registry.close();
    }
  });

  // Stale dirty archive mark reconciliation: when readArchiveFleetCodexDelta observes a
  // thread active and a newer restore advances codexWatermark past it, a pending dirty
  // "archived" mark on that thread must verify with the provider rather than flipping it
  // back to archived on the next refreshArchiveFleet pass.
  it("reconciles pending dirty archive marks when Codex recency delta observes a thread active", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const fleet: Fleet = {
      rows: new Map([
        ["rec-0", { thread: raw("rec-0", "/contrived/worktrees/rec-0", 1_000), archived: false, updatedAt: 1_000 }],
        ["rec-1", { thread: raw("rec-1", "/contrived/worktrees/rec-1", 1_001), archived: false, updatedAt: 1_001 }],
        ["rec-2", { thread: raw("rec-2", "/contrived/worktrees/rec-2", 1_002), archived: false, updatedAt: 1_002 }],
      ]),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: ["rec-0", "rec-1", "rec-2"],
      checkouts: new Set(["/contrived/worktrees/rec-0", "/contrived/worktrees/rec-1", "/contrived/worktrees/rec-2"]),
    };
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint());
    const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
    const inventory = coordinator["cleanupInventory"] as unknown as {
      archiveFleet?: {
        index: {
          markDirty: (key: string, change: string) => void;
          get: (key: string) => { archived: boolean } | undefined;
          codexWatermark?: number;
        };
      };
      readArchiveFleetCodexDelta: (index: unknown, context: unknown) => Promise<unknown>;
      refreshArchiveFleet: (index: unknown) => Promise<string>;
    };
    const completions = new Set<string>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method === "thread/archiveCleanup/completed") {
        completions.add((event.notification.params as { threadId: string }).threadId);
      }
    });
    try {
      await fixture.registry.archiveThread({ backend: "codex", threadId: "rec-0", backgroundCleanup: true });
      await fixture.registry.archiveThread({ backend: "codex", threadId: "rec-1", backgroundCleanup: true });
      await fixture.registry.archiveThread({ backend: "codex", threadId: "rec-2", backgroundCleanup: true });
      for (let tick = 0; tick < 40 && !inventory.archiveFleet?.index.get("codex:rec-1"); tick += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      const index = inventory.archiveFleet!.index;
      // Simulate a pending archive mark on rec-1 while rec-1 and rec-2 are externally restored
      // and rec-2 advances codexWatermark past rec-1's updatedAt.
      index.markDirty("codex:rec-1", "archived");
      fleet.rows.get("rec-1")!.archived = false;
      fleet.rows.get("rec-1")!.updatedAt = 2_000_005;
      fleet.rows.get("rec-2")!.archived = false;
      fleet.rows.get("rec-2")!.updatedAt = 2_000_006;

      await inventory.readArchiveFleetCodexDelta(index, undefined);
      expect(index.codexWatermark).toBe(2_000_006);
      expect(index.get("codex:rec-1")?.archived).toBe(false);

      await inventory.refreshArchiveFleet(index);
      expect(index.get("codex:rec-1")?.archived).toBe(false);
    } finally {
      await fixture.registry.close();
    }
  });

  // Finding 1 regression: when admission triggers a full fleet rebuild (e.g. after a foreign
  // overlayToken change), an external restore landing during buildLists() enrichment must still
  // be caught by the post-buildLists() Codex recency delta.
  it("catches an external restore arriving during buildLists checkpoints on a rebuilt admission", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const targetWt = "/contrived/worktrees/rebuilt-target";
    const fleet: Fleet = {
      rows: new Map([
        ["rebuilt-target", { thread: raw("rebuilt-target", targetWt, 1_000), archived: false, updatedAt: 1_000 }],
        ["unrelated-0", { thread: raw("unrelated-0", "/contrived/projects/unrelated-0", 500), archived: false, updatedAt: 500 }],
      ]),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: ["rebuilt-target"],
      checkouts: new Set([targetWt]),
    };
    let overlayVersion = "ov-1";
    const removals: Array<{ checkout: string; users: string[] }> = [];
    let admissionStarted = false;
    let restoredDuringBuildLists = false;
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint(), {
      overlayToken: () => overlayVersion,
      beforeAdmission: async () => {
        admissionStarted = true;
        // Force prepareArchiveFleetForAdmission to take the status === "rebuilt" branch.
        overlayVersion = "ov-2";
      },
      onRemove: (checkout) => {
        const users = [...fleet.rows].filter(([, row]) => !row.archived && row.thread.projectKey === checkout).map(([id]) => id);
        removals.push({ checkout, users });
      },
    });
    const originalEnrich = fixture.client.enrichArchiveCleanupThreads.getMockImplementation()!;
    fixture.client.enrichArchiveCleanupThreads.mockImplementation(async (threads, params) => {
      const result = await originalEnrich(threads, params);
      if (admissionStarted && !restoredDuringBuildLists && threads.some((row) => row.id === "rebuilt-target")) {
        restoredDuringBuildLists = true;
        const row = fleet.rows.get("rebuilt-target")!;
        row.archived = false;
        row.updatedAt = 3_000_000;
      }
      return result;
    });
    const completions = new Set<string>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method === "thread/archiveCleanup/completed") {
        completions.add((event.notification.params as { threadId: string }).threadId);
      }
    });
    try {
      await fixture.registry.archiveThread({ backend: "codex", threadId: "rebuilt-target", backgroundCleanup: true });
      for (let guard = 0; guard < 100 && !completions.has("rebuilt-target"); guard += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(completions.has("rebuilt-target")).toBe(true);
      expect(restoredDuringBuildLists).toBe(true);
      expect(removals).toEqual([]);
      expect(fsModel.removed.has(targetWt)).toBe(false);
    } finally {
      await fixture.registry.close();
    }
  });

  // Finding 2 regression: a non-blocking active thread in an ancestor directory is returned by
  // ArchiveFleetIndex.related(scope). When a delta updates that ancestor thread, admission must
  // still run a trailing Codex recency check after the follow-up buildLists() so an external
  // restore of the target during that buildLists() cannot slip through.
  it("does not skip post-buildLists verification when a related ancestor active thread changes in the delta", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const targetWt = "/contrived/worktrees/ancestor-target";
    const fleet: Fleet = {
      rows: new Map([
        ["ancestor-target", { thread: raw("ancestor-target", targetWt, 1_000), archived: false, updatedAt: 1_000 }],
        // Ancestor directory of targetWt: included by ArchiveFleetIndex.related(targetWt)
        // but does NOT block targetWt in lookupCanonicalArchiveOwnership.
        ["ancestor-active", { thread: raw("ancestor-active", "/contrived/worktrees", 500), archived: false, updatedAt: 500 }],
      ]),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: ["ancestor-target"],
      checkouts: new Set([targetWt]),
    };
    const removals: Array<{ checkout: string; users: string[] }> = [];
    let admissionStarted = false;
    let admissionEnrichCalls = 0;
    let restoredOnSecondBuildLists = false;
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint(), {
      beforeAdmission: async () => {
        admissionStarted = true;
        // Move ancestor-active to an ancestor path update (adding an extra linked path change)
        // so Pass 1's delta marks ancestor-active changed (relatedChanged = true).
        const row = fleet.rows.get("ancestor-active")!;
        row.thread = raw("ancestor-active", "/contrived", 2_000_000);
        row.updatedAt = 2_000_000;
      },
      onRemove: (checkout) => {
        const users = [...fleet.rows].filter(([, row]) => !row.archived && row.thread.projectKey === checkout).map(([id]) => id);
        removals.push({ checkout, users });
      },
    });
    const originalEnrich = fixture.client.enrichArchiveCleanupThreads.getMockImplementation()!;
    fixture.client.enrichArchiveCleanupThreads.mockImplementation(async (threads, params) => {
      const result = await originalEnrich(threads, params);
      if (admissionStarted && threads.some((row) => row.id === "ancestor-target")) {
        admissionEnrichCalls += 1;
        if (admissionEnrichCalls === 2 && !restoredOnSecondBuildLists) {
          restoredOnSecondBuildLists = true;
          const row = fleet.rows.get("ancestor-target")!;
          row.archived = false;
          row.updatedAt = 3_000_000;
        }
      }
      return result;
    });
    const completions = new Set<string>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method === "thread/archiveCleanup/completed") {
        completions.add((event.notification.params as { threadId: string }).threadId);
      }
    });
    try {
      await fixture.registry.archiveThread({ backend: "codex", threadId: "ancestor-target", backgroundCleanup: true });
      for (let guard = 0; guard < 100 && !completions.has("ancestor-target"); guard += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(completions.has("ancestor-target")).toBe(true);
      expect(restoredOnSecondBuildLists).toBe(true);
      expect(removals).toEqual([]);
      expect(fsModel.removed.has(targetWt)).toBe(false);
    } finally {
      await fixture.registry.close();
    }
  });

  // Finding 4 regression: during a multi-page Codex recency delta, if >=5 newer active updates
  // land alongside an external restore of the target (pushing the target to rank 6, past the
  // 5-row head recheck), the head recheck must fail closed to a rebuild without advancing
  // codexWatermark past the restored target.
  it("fails closed to a rebuild when >=5 newer updates overflow a multi-page Codex delta head recheck", async () => {
    vi.useFakeTimers();
    fsModel.removed.clear();
    fsModel.aliases.clear();
    const targetWt = "/contrived/worktrees/overflow-target";
    const fleet: Fleet = {
      rows: new Map([
        ["overflow-target", { thread: raw("overflow-target", targetWt, 1_000), archived: false, updatedAt: 1_000 }],
      ]),
      overlays: new Map<string, ThreadOverlayState>(),
      targets: ["overflow-target"],
      checkouts: new Set([targetWt]),
    };
    for (let index = 0; index < 6; index += 1) {
      const id = `peer-${index}`;
      fleet.rows.set(id, { thread: raw(id, `/contrived/projects/${id}`, 500 + index), archived: false, updatedAt: 500 + index });
    }
    const removals: Array<{ checkout: string; users: string[] }> = [];
    const fixture = buildFleetRegistry(fsModel, fleet, createMemoryCheckpoint(), {
      beforeAdmission: async () => {
        // Force a 2-page delta (6 rows >= watermark with page size 5).
        for (let index = 0; index < 6; index += 1) {
          fleet.rows.get(`peer-${index}`)!.updatedAt = 2_000_000 + index;
        }
      },
      onRemove: (checkout) => {
        const users = [...fleet.rows].filter(([, row]) => !row.archived && row.thread.projectKey === checkout).map(([id]) => id);
        removals.push({ checkout, users });
      },
    });
    const originalListPage = fixture.client.listArchiveCleanupThreadsPage.getMockImplementation()!;
    let injectedOverflow = false;
    fixture.client.listArchiveCleanupThreadsPage.mockImplementation(async (params) => {
      const page = await originalListPage(params);
      if (params.sortKey === "updated_at" && params.cursor && !injectedOverflow) {
        injectedOverflow = true;
        // After page 1 returns and before the head recheck runs, restore overflow-target
        // at 3_000_000 AND bump 5 other peers above it (3_000_001..3_000_005) so the 5-row
        // head recheck sees only those 5 peers and pushes overflow-target to rank 6.
        const target = fleet.rows.get("overflow-target")!;
        target.archived = false;
        target.updatedAt = 3_000_000;
        for (let index = 0; index < 5; index += 1) {
          fleet.rows.get(`peer-${index}`)!.updatedAt = 3_000_001 + index;
        }
      }
      return page;
    });
    const completions = new Set<string>();
    fixture.registry.onEvent((event: AgentEvent) => {
      if (event.notification.method === "thread/archiveCleanup/completed") {
        completions.add((event.notification.params as { threadId: string }).threadId);
      }
    });
    try {
      await fixture.registry.archiveThread({ backend: "codex", threadId: "overflow-target", backgroundCleanup: true });
      for (let guard = 0; guard < 120 && !completions.has("overflow-target"); guard += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ARCHIVE_CLEANUP_PAUSE_MS);
      }
      expect(completions.has("overflow-target")).toBe(true);
      expect(injectedOverflow).toBe(true);
      expect(removals).toEqual([]);
      expect(fsModel.removed.has(targetWt)).toBe(false);
    } finally {
      await fixture.registry.close();
    }
  });

  it("property: bulk background archive cleanups never misclassify still-archived threads as active under interleaved listings and restores", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        await replay(scenario);
      }),
      {
        numRuns: Number(process.env.MBT_RUNS ?? 5),
      },
    );
  });
});
