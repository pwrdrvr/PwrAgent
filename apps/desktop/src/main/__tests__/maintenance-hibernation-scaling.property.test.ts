import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CHECKOUT_HIBERNATION_POLICY, type DesktopCheckoutHibernationPolicy } from "@pwragent/shared/checkout-hibernation-policy";
import { DEFAULT_THREAD_ARCHIVE_POLICY } from "@pwragent/shared/thread-archive-policy";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { registryModules } from "../app-server/backend-registry-wiring";
import { ArchiveDependencyTrash } from "../app-server/archive-dependency-trash";
import { ThreadMaintenanceService } from "../app-server/thread-maintenance-service";
import { WorktreeArchiveService } from "../app-server/worktree-archive-service";
import { ArchiveCleanupCheckpointStore } from "../state/archive-cleanup-checkpoint";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { buildFleetRegistry, drivePacer, raw, REPO, toModelPath, worktree, type Fleet } from "./fixtures/archive-fleet-harness";

const toNativePath = (value: string) => process.platform === "win32" ? path.resolve(value) : value;

const execute = promisify(execFile);

const fsModel = vi.hoisted(() => ({
  removed: new Set<string>(),
  aliases: new Map<string, string>(),
  realpathCalls: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const nodePath = await import("node:path");
  const toModel = (value: string) => process.platform === "win32"
    ? value.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/").toLowerCase() : value;
  const toNative = (value: string) => process.platform === "win32" ? nodePath.resolve(value) : value;
  const resolveAlias = (value: string) => {
    for (const [alias, target] of fsModel.aliases) {
      if (value === alias || value.startsWith(alias + "/")) return target + value.slice(alias.length);
    }
    return value;
  };
  return {
    ...actual,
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

const registryLog = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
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
vi.mock("../app-server/checkout-hibernation-workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-server/checkout-hibernation-workspace")>();
  const toModel = (value: string) => process.platform === "win32"
    ? value.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/").toLowerCase() : value;
  return {
    ...actual,
    inspectHibernationWorkspace: vi.fn(async (cwd: string, options: Parameters<typeof actual.inspectHibernationWorkspace>[1]) => {
      if (toModel(cwd).startsWith("/contrived")) return { files: 0, bytes: 0 };
      return await actual.inspectHibernationWorkspace(cwd, options);
    }),
  };
});

const HIBERNATION_ON: DesktopCheckoutHibernationPolicy = {
  ...DEFAULT_CHECKOUT_HIBERNATION_POLICY,
  enabled: true,
  idleDays: 7,
  maxSnapshotMb: 100,
  removeRebuildableOutput: true,
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  registryLog.info.mockClear();
  registryLog.warn.mockClear();
  vi.useRealTimers();
});

function createFleetHarness(params: {
  unrelatedActive: number;
  targets: number;
  archivedTargets?: boolean;
  extraArchived?: number;
}) {
  vi.useFakeTimers();
  fsModel.removed.clear();
  fsModel.aliases.clear();
  fsModel.realpathCalls = 0;
  const fleet: Fleet = { rows: new Map(), overlays: new Map(), targets: [], checkouts: new Set() };
  const oldUpdatedAt = Date.now() - 30 * 86_400_000;
  const rawIdle = (id: string, cwd: string, updatedAt: number): AppServerThreadSummary => ({
    ...raw(id, cwd, updatedAt),
    threadStatus: "idle",
  });
  for (let index = 0; index < params.unrelatedActive; index += 1) {
    const id = `active-${index}`;
    fleet.rows.set(id, {
      thread: rawIdle(id, `/contrived/worktrees/active-${index}`, 10_000 + index),
      archived: false,
      updatedAt: 10_000 + index,
    });
  }
  for (let index = 0; index < params.targets; index += 1) {
    const id = `target-${index}`;
    const wt = `/contrived/worktrees/target-${index}`;
    fleet.checkouts.add(wt);
    fleet.rows.set(id, {
      thread: rawIdle(id, wt, oldUpdatedAt + index),
      archived: Boolean(params.archivedTargets),
      updatedAt: oldUpdatedAt + index,
    });
    fleet.targets.push(id);
  }
  for (let index = 0; index < (params.extraArchived ?? 0); index += 1) {
    const id = `archived-extra-${index}`;
    const wt = `/contrived/worktrees/archived-extra-${index}`;
    fleet.rows.set(id, {
      thread: rawIdle(id, wt, oldUpdatedAt + index),
      archived: true,
      updatedAt: oldUpdatedAt + index,
    });
  }
  const temp = createTempStateDb("pwragent-maintenance-scaling-");
  const db = StateDb.open(temp.dbPath);
  const checkpoint = new ArchiveCleanupCheckpointStore(db.raw, { processId: 4242, processAlive: () => false });
  const hibernateCalls: Array<{ threadId: string; worktreePath: string; deferIgnoredDependencies?: boolean }> = [];
  const fixture = buildFleetRegistry(fsModel, fleet, checkpoint);
  // Wire hibernate + readThreadSummary + acpWorktreeRepositoryResolver for hibernation probes.
  const hibernate = vi.fn(async (req: {
    backend: "codex"; threadId: string; worktreePath: string; repositoryPath?: string;
    beforeRemove: () => Promise<() => void>; deferIgnoredDependencies?: boolean;
  }) => {
    hibernateCalls.push({
      threadId: req.threadId,
      worktreePath: req.worktreePath,
      deferIgnoredDependencies: req.deferIgnoredDependencies,
    });
    const assertRemoval = await req.beforeRemove();
    assertRemoval();
    fixture.counts.removals += 1;
    fsModel.removed.add(toModelPath(req.worktreePath));
    return {
      id: `snapshot:${req.worktreePath}`,
      backend: req.backend,
      threadId: req.threadId,
      worktreePath: req.worktreePath,
      repositoryPath: req.repositoryPath ?? REPO,
      snapshotRef: "refs/codex/snapshots/test",
      snapshotCommit: "abc123",
      createdAt: 1,
      hibernatedAt: 2,
      state: "hibernated" as const,
      ignoredFilesExcluded: true,
    };
  });
  Object.assign((fixture.registry as unknown as { worktreeArchiveService: object }).worktreeArchiveService, { hibernate });
  Object.assign(fixture.client, {
    readThreadSummary: vi.fn(async (threadId: string) => {
      const row = fleet.rows.get(threadId);
      if (!row) return undefined;
      return {
        ...row.thread,
        updatedAt: row.updatedAt,
        linkedDirectories: row.thread.projectKey ? [worktree(row.thread.projectKey, toNativePath(row.thread.projectKey))] : [],
      };
    }),
  });
  Object.assign(fixture.registry, {
    acpWorktreeRepositoryResolver: vi.fn(async (cwd: string) => {
      const model = toModelPath(cwd);
      const toplevel = /^\/contrived\/worktrees\/[^/]+/.exec(model)?.[0];
      return toplevel ? worktree(model, toNativePath(toplevel)) : { id: cwd, kind: "local" as const, label: "repo", path: cwd };
    }),
  });
  // Normalize enriched worktree paths to native form (including Windows drive letter)
  // so admission checks and realpath-based removal results agree on win32.
  const baseEnrich = fixture.client.enrichArchiveCleanupThreads.getMockImplementation();
  fixture.client.enrichArchiveCleanupThreads.mockImplementation(async (threads, params) => {
    const enriched = baseEnrich ? await baseEnrich(threads, params) : threads;
    return enriched.map((thread) => ({
      ...thread,
      linkedDirectories: thread.linkedDirectories.map((directory) =>
        directory.worktreePath ? { ...directory, worktreePath: toNativePath(directory.worktreePath) } : directory),
    }));
  });
  // Make readArchiveCleanupThreadSummary respect optional directoryFilter so we can measure real Git discovery savings.
  fixture.client.readArchiveCleanupThreadSummary.mockImplementation(async (
    threadId: string,
    _checkpoint?: () => Promise<void>,
    options?: { directoryFilter?: (cwd: string | undefined) => Promise<boolean> },
  ) => {
    fixture.counts.threadReads += 1;
    const row = fleet.rows.get(threadId);
    if (!row) throw new Error(`Thread metadata was not found: ${threadId}`);
    const cwd = row.thread.projectKey;
    fixture.counts.enrichedRows += 1;
    if (!cwd || (options?.directoryFilter && !(await options.directoryFilter(cwd)))) {
      return { ...row.thread, updatedAt: row.updatedAt, linkedDirectories: cwd ? [{ id: cwd, kind: "local" as const, label: "repo", path: cwd }] : [] };
    }
    fixture.counts.gitDiscoveries += 1;
    return { ...row.thread, updatedAt: row.updatedAt, linkedDirectories: [worktree(cwd, toNativePath(cwd))] };
  });

  cleanups.push(async () => {
    await fixture.registry.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  });

  const simulateSidebarRefresh = (enriched: boolean) => {
    const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
    for (const row of fleet.rows.values()) {
      if (row.archived) continue;
      const cwd = row.thread.projectKey;
      const summary: AppServerThreadSummary = enriched && cwd
        ? { ...row.thread, updatedAt: row.updatedAt, linkedDirectories: [worktree(cwd, cwd)] }
        : { ...row.thread, updatedAt: row.updatedAt, linkedDirectories: [] };
      coordinator.observeActiveThreadWorkspace(summary, enriched);
    }
  };

  return { fleet, fixture, hibernateCalls, simulateSidebarRefresh };
}

describe("maintenance & hibernation fleet scaling (MBT + scaling probes)", () => {
  it("sidebar observation of unchanged active threads during bulk archive never poisons the fleet index", async () => {
    const { fleet, fixture, simulateSidebarRefresh } = createFleetHarness({
      unrelatedActive: 180,
      targets: 8,
    });
    // Seed initial sidebar observations (steady state after app startup).
    simulateSidebarRefresh(true);

    // Every time a checkout completes or navigation refreshes, the sidebar re-observes all active threads.
    fixture.registry.onEvent((event) => {
      if (event.notification.method === "thread/archiveCleanup/completed" || event.notification.method === "navigation/threadDirectories/updated") {
        simulateSidebarRefresh(true);
      }
    });

    await drivePacer(fixture.registry, Promise.all(
      fleet.targets.map((threadId) => fixture.registry.archiveThread({ backend: "codex", threadId, backgroundCleanup: true })),
    ));
    // Drain remaining cleanup queue.
    let idle = 0;
    for (let tick = 0; tick < 2000 && idle < 4; tick += 1) {
      await vi.advanceTimersByTimeAsync(25);
      idle = fixture.registry.getArchiveCleanupCountForQuit() === 0 ? idle + 1 : 0;
    }

    expect(fixture.counts.removals).toBe(8);
    // Pre-fix bug: every sidebar refresh marked all 180 active threads dirty, causing
    // either ~180 serial readArchiveCleanupThreadSummary calls or repeated "many identities changed" rebuilds!
    const rebuildReasons = registryLog.info.mock.calls
      .filter(([msg]) => msg === "archive cleanup fleet index built")
      .map(([, fields]) => (fields as { reason?: string })?.reason);
    expect(rebuildReasons).toEqual(["new batch"]);
    expect(fixture.counts.threadReads).toBeLessThanOrEqual(8);
    expect(fixture.counts.providerRows).toBeLessThanOrEqual(fleet.rows.size + 8 * 25);
  });

  it("bulk reviewed hibernation stays O(N + M) under concurrent sidebar refreshes (both <25% dirty and >25% dirty regimes), avoids unscoped Git delta enrichment, and defers ignored dependencies", async () => {
    for (const regime of [
      // >25% active: pre-fix triggers "many identities changed" full rebuild on every hibernation!
      { unrelatedActive: 200, extraArchived: 0 },
      // <25% active (e.g., 80 active + 400 archived = 480 rows, 80 <= 120):
      // pre-fix triggers 80 serial readArchiveCleanupThreadSummary calls PER hibernation (640+ thread/reads & Git probes)!
      { unrelatedActive: 80, extraArchived: 400 },
    ]) {
      registryLog.info.mockClear();
      const { fleet, fixture, hibernateCalls, simulateSidebarRefresh } = createFleetHarness({
        unrelatedActive: regime.unrelatedActive,
        extraArchived: regime.extraArchived,
        targets: 8,
      });
      simulateSidebarRefresh(true);

      // Every hibernation publishes navigation/threadDirectories/updated, which causes sidebar refreshes.
      fixture.registry.onEvent((event) => {
        if (event.notification.method === "navigation/threadDirectories/updated") {
          simulateSidebarRefresh(true);
        }
      });

      const candidates = fleet.targets.map((id) => {
        const row = fleet.rows.get(id)!;
        const wt = row.thread.projectKey!;
        return {
          thread: { ...row.thread, updatedAt: row.updatedAt, linkedDirectories: [worktree(wt, toNativePath(wt))] },
        };
      });

      const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
      const results = await drivePacer(fixture.registry, coordinator.withArchiveCleanupBatch(async () =>
        await Promise.all(candidates.map((candidate) => fixture.registry.hibernateReviewedCheckout(candidate, HIBERNATION_ON))),
      ));

      expect(results).toEqual(Array(8).fill(true));
      expect(fixture.counts.removals).toBe(8);

      // 1. One fleet build for the whole batch — zero "many identities changed" rebuilds!
      const rebuildReasons = registryLog.info.mock.calls
        .filter(([msg]) => msg === "archive cleanup fleet index built")
        .map(([, fields]) => (fields as { reason?: string })?.reason);
      expect(rebuildReasons).toEqual(["new batch"]);

      // 2. Unchanged active threads never trigger per-row thread/read storms!
      expect(fixture.counts.threadReads).toBeLessThanOrEqual(8);

      // 3. Codex recency delta and dirty refreshes do NOT run Git discoveries on unrelated active threads!
      expect(fixture.counts.gitDiscoveries).toBeLessThanOrEqual(16);

      // 4. Queued hibernation enables deferred ignored-dependency parking (node_modules)!
      expect(hibernateCalls).toHaveLength(8);
      expect(hibernateCalls.every((call) => call.deferIgnoredDependencies === true)).toBe(true);
    }
  });

  it("MBT: sidebar observations never hide a genuinely new, unarchived, or moved active checkout user (including ancestor move-up)", async () => {
    type SidebarMutation = "unseen-active" | "unarchived-active" | "moved-cwd" | "moved-up-ancestor" | "unchanged";
    const runScenario = async (mutation: SidebarMutation, enriched: boolean) => {
      const { fleet, fixture, simulateSidebarRefresh } = createFleetHarness({
        unrelatedActive: 40,
        extraArchived: 10,
        targets: 2,
      });
      const targetWt = mutation === "moved-up-ancestor"
        ? "/contrived/worktrees/target-0/sub2"
        : "/contrived/worktrees/target-0";
      if (mutation === "moved-up-ancestor") {
        fleet.rows.set("target-0", {
          thread: { ...raw("target-0", targetWt, 1), threadStatus: "idle" },
          archived: false,
          updatedAt: 1,
        });
        fleet.checkouts.add(targetWt);
        fleet.rows.set("active-0", {
          thread: { ...raw("active-0", "/contrived/worktrees/target-0/sub1", 10_000), threadStatus: "idle" },
          archived: false,
          updatedAt: 10_000,
        });
      }
      fleet.rows.set("archived-extra-0", {
        thread: { ...raw("archived-extra-0", targetWt, 1), threadStatus: "idle" },
        archived: true,
        updatedAt: 1,
      });
      simulateSidebarRefresh(enriched);

      // Prime the fleet index with target-1 archiving inside a shared batch, then mutate before target-0 hibernates.
      const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
      const result = await drivePacer(fixture.registry, coordinator.withArchiveCleanupBatch(async () => {
        await fixture.registry.archiveThread({ backend: "codex", threadId: "target-1", backgroundCleanup: false });
        expect(fixture.counts.removals).toBe(1);
        const candidate0 = {
          thread: { ...fleet.rows.get("target-0")!.thread, linkedDirectories: [worktree(targetWt, toNativePath(targetWt))] },
        };
        const readsBefore = fixture.counts.threadReads;
        const rebuildsBefore = registryLog.info.mock.calls.filter(([msg]) => msg === "archive cleanup fleet index built").length;

        if (mutation === "unseen-active") {
          // A brand-new active thread appears at target-0 with an OLD updatedAt (invisible to recency delta!)
          // and is ONLY revealed by a sidebar observation!
          const intruder = { ...raw("intruder", targetWt, 1), threadStatus: "idle" as const };
          fleet.rows.set("intruder", { thread: intruder, archived: false, updatedAt: 1 });
        } else if (mutation === "unarchived-active") {
          // An archived thread already in the fleet at target-0 gets restored externally with an old updatedAt.
          fleet.rows.get("archived-extra-0")!.archived = false;
        } else if (mutation === "moved-cwd") {
          // Existing active thread moves its cwd to target-0 with an old updatedAt.
          const moved = { ...raw("active-0", targetWt, 1), threadStatus: "idle" as const };
          fleet.rows.set("active-0", { thread: moved, archived: false, updatedAt: 1 });
        } else if (mutation === "moved-up-ancestor") {
          // Existing active thread moves its projectKey UP from .../target-0/sub1 to .../target-0,
          // which encloses target-0's checkout at .../target-0/sub2.
          const movedUp = { ...raw("active-0", "/contrived/worktrees/target-0", 1), threadStatus: "idle" as const };
          fleet.rows.set("active-0", { thread: movedUp, archived: false, updatedAt: 1 });
        }

        // Sidebar observes the whole active fleet.
        simulateSidebarRefresh(enriched);

        const outcome = await fixture.registry.hibernateReviewedCheckout(candidate0, HIBERNATION_ON);
        const rebuildsAfter = registryLog.info.mock.calls.filter(([msg]) => msg === "archive cleanup fleet index built").length;
        return { outcome, threadReadsDelta: fixture.counts.threadReads - readsBefore, rebuildsDelta: rebuildsAfter - rebuildsBefore };
      }));

      if (mutation === "unchanged") {
        expect(result.outcome).toBe(true);
        expect(fsModel.removed.has(targetWt)).toBe(true);
        // Unchanged observation must NOT mark the 40 unrelated threads dirty or trigger a rebuild!
        expect(result.threadReadsDelta).toBeLessThanOrEqual(2);
        expect(result.rebuildsDelta).toBe(0);
      } else {
        // Safety oracle: target-0 MUST NOT be hibernated when an active thread uses it!
        expect(result.outcome).toBe("Shared with another thread");
        expect(fsModel.removed.has(targetWt)).toBe(false);
      }
    };

    // Pin every distinct mutation regime deterministically, then fuzz enriched/unriched combinations within CI budget.
    for (const mutation of ["unseen-active", "unarchived-active", "moved-cwd", "moved-up-ancestor", "unchanged"] as const) {
      await runScenario(mutation, true);
    }
    await fc.assert(fc.asyncProperty(
      fc.constantFrom<SidebarMutation>("unseen-active", "unarchived-active", "moved-cwd", "moved-up-ancestor", "unchanged"),
      fc.boolean(),
      async (mutation, enriched) => { await runScenario(mutation, enriched); },
    ), { numRuns: 5 });
  });

  it("ThreadMaintenanceService retains one archive cleanup batch across hibernation and defers full-fleet ownership during candidate refresh", async () => {
    vi.useRealTimers();
    let inBatch = false;
    let batchCount = 0;
    const refreshOptions: Array<{ deferOwnership?: boolean } | undefined> = [];
    const oldUpdatedAt = Date.now() - 30 * 86_400_000;
    const wt = "/contrived/worktrees/t-1";
    const candidate = {
      thread: {
        ...raw("t-1", wt, oldUpdatedAt),
        threadStatus: "idle" as const,
        linkedDirectories: [worktree(wt, wt)],
      },
      managedWorktreePath: wt,
    };
    const service = new ThreadMaintenanceService({
      getPolicy: () => ({
        ...DEFAULT_THREAD_ARCHIVE_POLICY,
        inactivityDays: 7,
      }),
      snapshotLimitBytes: 100 * 1024 * 1024,
      listCandidates: async () => [candidate],
      resolveProject: async () => REPO,
      refreshCandidate: async (current, options) => {
        expect(inBatch).toBe(true);
        refreshOptions.push(options);
        return current;
      },
      isBusy: () => false,
      auditArchivedCheckouts: async () => ({
        candidates: [],
        kept: {},
        emptyFolders: 0,
      }),
      archiveFamily: async () => true,
      removeArchivedCheckouts: async () => ({
        removed: [],
        kept: [],
        failed: [],
        emptyFoldersRemoved: 0,
        emptyFoldersFailed: [],
      }),
      isManagedCheckoutPath: () => true,
      trashItem: async () => {},
      hibernation: {
        getPolicy: () => HIBERNATION_ON,
        keepReason: () => ({ target: wt }),
        inspect: async () => ({
          kind: "worktree",
          worktreePath: wt,
          repositoryPath: REPO,
          files: 0,
          bytes: 0,
        }),
        hibernate: async () => {
          expect(inBatch).toBe(true);
          return true;
        },
      },
      withBatch: async (work) => {
        batchCount += 1;
        inBatch = true;
        try {
          return await work();
        } finally {
          inBatch = false;
        }
      },
    });
    const scan = await service.scan({ steps: ["hibernate"] });
    const started = service.start({
      scanId: scan.scanId,
      archive: [],
      hibernate: [{ backend: "codex", threadId: "t-1" }],
      removeCheckouts: [],
      trashCheckouts: [],
      removeEmptyFolders: false,
    });
    const run = await started.done;
    expect(run.items?.[0]?.status).toBe("done");
    expect(batchCount).toBe(1);
    expect(refreshOptions).toEqual([{ deferOwnership: true }]);
  });

  it("removeArchivedCheckouts with a selected subset does not enrich or inspect unselected archived worktrees", async () => {
    const { fleet, fixture } = createFleetHarness({
      unrelatedActive: 100,
      targets: 4,
      archivedTargets: true,
      extraArchived: 120,
    });
    const selectedPaths = fleet.targets.map((id) => toNativePath(fleet.rows.get(id)!.thread.projectKey!));
    const result = await drivePacer(fixture.registry, fixture.registry.removeArchivedCheckouts({
      worktreePaths: selectedPaths,
      emptyFolders: false,
    }));

    expect(result.removed.map((item) => toModelPath(item.worktreePath)).sort())
      .toEqual(selectedPaths.map(toModelPath).sort());
    // Pre-fix: runArchivedThreadWorktreeRepair called readPacedArchiveCleanupInventory WITHOUT identityOnly
    // (page size 25, Git-enriching ALL 224 threads) and serially inspected all 124 archived owners!
    expect(fixture.counts.gitDiscoveries).toBeLessThanOrEqual(20);
    // Pages should use identity-only page size (100), not 25!
    expect(fixture.counts.providerPages).toBeLessThanOrEqual(15);
  });

  it("local repo subdirectory threads and unenriched/enriched sidebar transitions never poison the fleet index", async () => {
    const { fleet, fixture } = createFleetHarness({
      unrelatedActive: 100,
      targets: 6,
    });
    // Add 80 active threads whose cwd is a subdirectory of a local Git repository.
    // Enriched sidebar refreshes report kind: "local" with path = repo root (strictly enclosing projectKey).
    for (let index = 0; index < 80; index += 1) {
      const id = `local-sub-${index}`;
      fleet.rows.set(id, {
        thread: { ...raw(id, `/contrived/repos/repo-${index}/apps/web`, 20_000 + index), threadStatus: "idle" },
        archived: false,
        updatedAt: 20_000 + index,
      });
    }
    const coordinator = registryModules(fixture.registry).threadArchiveCoordinator;
    const observeAll = (enriched: boolean) => {
      for (const row of fleet.rows.values()) {
        if (row.archived) continue;
        const cwd = row.thread.projectKey!;
        if (cwd.startsWith("/contrived/repos/")) {
          const repoRoot = /^\/contrived\/repos\/[^/]+/.exec(cwd)![0];
          const linkedDirectories = enriched
            ? [{ id: repoRoot, kind: "local" as const, label: "repo", path: repoRoot }]
            : [{ id: cwd, kind: "local" as const, label: "web", path: cwd }];
          coordinator.observeActiveThreadWorkspace({ ...row.thread, updatedAt: row.updatedAt, linkedDirectories }, enriched);
        } else {
          // Unenriched rows carry a synthetic kind: "local" entry (non-empty linkedDirectories with 0 worktrees).
          const linkedDirectories = enriched
            ? [worktree(cwd, cwd)]
            : [{ id: cwd, kind: "local" as const, label: "wt", path: cwd }];
          coordinator.observeActiveThreadWorkspace({ ...row.thread, updatedAt: row.updatedAt, linkedDirectories }, enriched);
        }
      }
    };

    // Start in the unenriched state (as happens at startup before enrichment finishes).
    observeAll(false);

    // Alternate enriched -> unenriched -> enriched sidebar refreshes during bulk hibernation.
    let refreshStep = 0;
    fixture.registry.onEvent((event) => {
      if (event.notification.method === "navigation/threadDirectories/updated") {
        refreshStep += 1;
        observeAll(refreshStep % 2 === 1);
      }
    });

    const candidates = fleet.targets.map((id) => {
      const row = fleet.rows.get(id)!;
      const wt = row.thread.projectKey!;
      return {
        thread: { ...row.thread, updatedAt: row.updatedAt, linkedDirectories: [worktree(wt, toNativePath(wt))] },
      };
    });

    const results = await drivePacer(fixture.registry, coordinator.withArchiveCleanupBatch(async () =>
      await Promise.all(candidates.map((candidate) => fixture.registry.hibernateReviewedCheckout(candidate, HIBERNATION_ON))),
    ));

    expect(results).toEqual(Array(6).fill(true));
    const rebuildReasons = registryLog.info.mock.calls
      .filter(([msg]) => msg === "archive cleanup fleet index built")
      .map(([, fields]) => (fields as { reason?: string })?.reason);
    expect(rebuildReasons).toEqual(["new batch"]);
    expect(fixture.counts.threadReads).toBeLessThanOrEqual(6);
  });
});

describe("real-Git oracle: hibernation deferred node_modules parking and trash drain past 32 checkouts", () => {
  it("hibernates a linked worktree with ignored node_modules via dependency trash and restores on failure", async () => {
    vi.useRealTimers();
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-hibernate-trash-")));
    cleanups.push(async () => await rm(root, { recursive: true, force: true }));
    const repo = path.join(root, "repo");
    const wt = path.join(root, "wt");
    const trashRoot = path.join(root, "trash");
    await mkdir(repo);
    const git = async (cwd: string, args: string[]) => (await execute("git", [
      "-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args,
    ])).stdout.trim();
    await git(repo, ["init", "--template=", "-b", "main"]);
    await writeFile(path.join(repo, ".gitignore"), "node_modules/\n");
    await writeFile(path.join(repo, "app.ts"), "export const ok = true;\n");
    await git(repo, ["add", ".gitignore", "app.ts"]);
    await git(repo, ["commit", "-m", "initial"]);
    await git(repo, ["worktree", "add", "--detach", wt]);
    await mkdir(path.join(wt, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(wt, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

    const trash = new ArchiveDependencyTrash(trashRoot, async () => "0123456789abcdef");
    const parkSpy = vi.spyOn(trash, "withParking");
    const service = new WorktreeArchiveService({ dependencyTrash: trash });
    const snapshot = await service.hibernate({
      backend: "codex",
      threadId: "t-1",
      worktreePath: wt,
      repositoryPath: repo,
      capSnapshotBytes: 10 * 1024 * 1024,
      beforeRemove: async () => () => {},
      deferIgnoredDependencies: true,
    });

    expect(snapshot.state).toBe("hibernated");
    expect(parkSpy).toHaveBeenCalledTimes(1);

    // Verify failure restoration: if git worktree remove fails after parking, ignored node_modules returns to the worktree.
    const wtFail = path.join(root, "wt-fail");
    await git(repo, ["worktree", "add", "--detach", wtFail]);
    await mkdir(path.join(wtFail, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(wtFail, "node_modules", "pkg", "index.js"), "module.exports = 2;\n");
    const serviceWithPrivateGit = service as unknown as {
      runGit: (cwd: string, args: string[], options?: { beforeSpawn?: () => void }) => Promise<{ stdout: string }>;
    };
    const originalRunGit = serviceWithPrivateGit.runGit.bind(service);
    let parkedBeforeFailure = false;
    const runGitSpy = vi.spyOn(serviceWithPrivateGit, "runGit").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "worktree" && args[1] === "remove") {
        options?.beforeSpawn?.();
        parkedBeforeFailure = await access(path.join(wtFail, "node_modules")).then(() => false, () => true);
        throw new Error("simulated worktree remove failure");
      }
      return await originalRunGit(cwd, args, options);
    });
    try {
      await expect(service.hibernate({
        backend: "codex",
        threadId: "t-2",
        worktreePath: wtFail,
        repositoryPath: repo,
        capSnapshotBytes: 10 * 1024 * 1024,
        beforeRemove: async () => () => {},
        deferIgnoredDependencies: true,
      })).rejects.toThrow("simulated worktree remove failure");
    } finally {
      runGitSpy.mockRestore();
    }
    expect(parkSpy).toHaveBeenCalledTimes(2);
    expect(parkedBeforeFailure).toBe(true);
    await expect(access(path.join(wtFail, "node_modules", "pkg", "index.js"))).resolves.toBeUndefined();

    await trash.purgeWhenIdle(() => true);
  });

  it("drains confirmed ready entries in the background past MAX_PARKED_CHECKOUTS (48) and purgeWhenIdle awaits rescheduled drains", async () => {
    vi.useRealTimers();
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-trash-overflow-")));
    cleanups.push(async () => await rm(root, { recursive: true, force: true }));
    const trashRoot = path.join(root, "trash");
    const trash = new ArchiveDependencyTrash(trashRoot, async () => "0123456789abcdef");
    let parkedCount = 0;
    for (let index = 0; index < 60; index += 1) {
      const wt = path.join(root, `wt-${index}`);
      await mkdir(path.join(wt, "node_modules"), { recursive: true });
      await writeFile(path.join(wt, "node_modules", "x"), "1");
      await trash.withParking({ worktreePath: wt, checkoutIdentity: `id-${index}` }, async (park) => {
        if (park) {
          park();
          parkedCount += 1;
        }
        await rm(wt, { recursive: true, force: true });
      });
      // Yield to let background ready-entry draining make progress.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(parkedCount).toBe(60);
    const remainingBeforeIdlePurge = await readdir(trashRoot);
    expect(remainingBeforeIdlePurge.length).toBeLessThan(48);
    await trash.purgeWhenIdle(() => true);
    expect(await readdir(trashRoot)).toEqual([]);

    // Verify purgeWhenIdle loops until a rescheduled backgroundDrain settles.
    let secondSettled = false;
    let purgeResolved = false;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const secondDrain = new Promise<void>((resolve) => {
      releaseSecond = () => {
        secondSettled = true;
        (trash as unknown as { backgroundDrain?: Promise<void> }).backgroundDrain = undefined;
        resolve();
      };
    });
    const firstDrain = new Promise<void>((resolve) => {
      releaseFirst = () => {
        (trash as unknown as { backgroundDrain?: Promise<void> }).backgroundDrain = secondDrain;
        resolve();
      };
    });
    (trash as unknown as { backgroundDrain?: Promise<void> }).backgroundDrain = firstDrain;
    const purgePromise = trash.purgeWhenIdle(() => true).then(() => { purgeResolved = true; });
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(secondSettled).toBe(false);
    expect(purgeResolved).toBe(false);
    releaseSecond();
    await purgePromise;
    expect(secondSettled).toBe(true);
    expect(purgeResolved).toBe(true);
  });
});
