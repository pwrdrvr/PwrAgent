import { access, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  canonicalizeNavigationPath,
  resolveProjectPathRedirect,
} from "@pwragent/shared/directory-navigation";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { WorktreeSnapshotSummary } from "@pwragent/shared/contracts/normalized-app-server";
import {
  GitDirectoryService,
  isMissingDirectoryGitError,
  MissingProjectDirectoryError,
} from "../app-server/git-directory-service";
import { runGitCommand } from "../app-server/git-executable";
import { attachRemoteThreadsToLocalDirectories } from "../app-server/navigation-viewer-pins";
import {
  isPathStrictlyInside,
  moveProjectDirectory,
  preflightMoveProjectDirectory,
  type ProjectMoveDeps,
} from "../app-server/project-move-service";
import { gitSubprocessDiagnostics } from "../diagnostics/git-subprocess-diagnostics";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, openInMemoryStateDb } from "./sqlite-test-utils";

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

it("moves a Git repository, repairs linked worktrees, relinks active main threads, records redirects, and fits the SQLite write budget", async () => {
  const { dbPath, tempDir } = createTempStateDb("pwragent-project-move-");
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const db = StateDb.open(dbPath);
  try {
    const root = await realpath(tempDir);
    const oldPath = canonicalizeNavigationPath(path.join(root, "github", "PwrSuiteLab"));
    const newPath = canonicalizeNavigationPath(path.join(root, "pwrdrvr", "PwrSuiteLab"));
    const worktreePath = canonicalizeNavigationPath(path.join(root, "worktrees", "wt-1", "PwrSuiteLab"));
    const hibernatedWorktreePath = canonicalizeNavigationPath(path.join(root, "worktrees", "wt-hib", "PwrSuiteLab"));

    await mkdir(oldPath, { recursive: true });
    await runGitCommand(oldPath, ["init"]);
    await runGitCommand(oldPath, ["config", "remote.origin.url", "git@github.com:pwrdrvr/PwrSuiteLab.git"]);
    await runGitCommand(oldPath, [
      "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.com",
      "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", "Initial commit",
    ]);
    await mkdir(path.dirname(worktreePath), { recursive: true });
    await runGitCommand(oldPath, ["worktree", "add", "--detach", worktreePath, "HEAD"]);

    const store = new SqliteOverlayStore(db);
    await store.upsertDirectoryLaunchpad({
      directoryKey: `directory:${oldPath}`,
      directoryKind: "directory",
      directoryLabel: "PwrSuiteLab",
      directoryPath: oldPath,
      backend: "codex",
      executionMode: "auto",
      workMode: "local",
      prompt: "",
      registeredAt: 1_000,
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    await store.setDirectoryThreadsCollapsed({
      directoryKey: `directory:${oldPath}`,
      collapsed: true,
    });
    const hibernatedSnapshot: WorktreeSnapshotSummary = {
      id: "snap-hib-1",
      backend: "codex",
      threadId: "thread-hib",
      worktreePath: hibernatedWorktreePath,
      repositoryPath: oldPath,
      snapshotRef: "refs/pwragent/snapshots/snap-hib-1",
      snapshotCommit: "0123456789abcdef0123456789abcdef01234567",
      sourceBranch: "feat/old",
      sourceHead: "0123456789abcdef0123456789abcdef01234567",
      createdAt: 1_000,
      ignoredFilesExcluded: false,
      state: "hibernated",
    };
    await store.upsertWorktreeSnapshot({
      backend: "codex",
      threadId: "thread-hib",
      snapshot: hibernatedSnapshot,
    });
    await store.addLinkedDirectory({
      backend: "codex",
      threadId: "thread-wt",
      directory: {
        id: oldPath,
        kind: "worktree",
        label: "PwrSuiteLab",
        path: oldPath,
        worktreePath,
      },
    });

    const threads: NavigationThreadSummary[] = [
      {
        id: "thread-main",
        source: "codex",
        title: "Active main checkout thread",
        titleSource: "derived",
        linkedDirectories: [{ id: oldPath, kind: "local", label: "PwrSuiteLab", path: oldPath }],
        inbox: { inInbox: false },
      },
      {
        id: "thread-wt",
        source: "codex",
        title: "Worktree thread",
        titleSource: "derived",
        linkedDirectories: [{ id: oldPath, kind: "worktree", label: "PwrSuiteLab", path: oldPath, worktreePath }],
        inbox: { inInbox: false },
      },
      {
        id: "thread-settled",
        source: "codex",
        title: "Settled thread",
        titleSource: "derived",
        settledAt: 1_500,
        linkedDirectories: [{ id: oldPath, kind: "local", label: "PwrSuiteLab", path: oldPath }],
        inbox: { inInbox: false },
      },
    ];
    const directories: NavigationDirectorySummary[] = [
      {
        key: `directory:${oldPath}`,
        kind: "directory",
        label: "PwrSuiteLab",
        path: oldPath,
        threadKeys: ["codex:thread-main", "codex:thread-wt", "codex:thread-settled"],
        needsAttentionCount: 0,
      },
    ];

    const relinked: string[] = [];
    let movedEvents = 0;
    const baseDeps: ProjectMoveDeps = {
      loadNavigationState: async () => ({ directories, threads }),
      getThreadOverlay: (identity) => store.getThreadOverlayState(identity),
      countSnapshotsForRepository: (fromPath) => store.countWorktreeSnapshotsForRepository(fromPath),
      threadHasActiveTurn: () => false,
      relinkMovedMainCheckoutThread: async ({ threadId }) => {
        relinked.push(threadId);
        return { warnings: [] };
      },
      migrateProjectDirectoryPath: (params) => store.migrateProjectDirectoryPath(params),
      onProjectMoved: () => {
        movedEvents += 1;
      },
      now: () => 2_000,
    };

    // Preflight blocks when a main-checkout thread has an active turn.
    const blocked = await preflightMoveProjectDirectory(
      { sourcePath: oldPath, targetPath: newPath, mode: "move" },
      { ...baseDeps, threadHasActiveTurn: (id) => id === "thread-main" },
    );
    expect(blocked.canProceed).toBe(false);
    expect(blocked.blockers.map((b) => b.code)).toContain("active-turn");

    // Clean preflight reports exact counts.
    const ready = await preflightMoveProjectDirectory(
      { sourcePath: oldPath, targetPath: newPath, mode: "move" },
      baseDeps,
    );
    expect(ready.canProceed).toBe(true);
    expect(ready.activeMainCheckoutThreadCount).toBe(1);
    expect(ready.worktreeThreadCount).toBe(1);
    expect(ready.settledThreadCount).toBe(1);
    expect(ready.archivedOrHibernatedSnapshotCount).toBe(1);
    expect(ready.linkedWorktreePaths).toContain(worktreePath);

    // Run the full moveProjectDirectory flow and verify disk move, worktree repair,
    // main-checkout relink, snapshot rewrite, redirect, and coalesced sidebar projection.
    // (The SQLite write budget for store.migrateProjectDirectoryPath is measured directly
    // below without stubbing any SQLite writes inside the measured closure.)
    const result = await moveProjectDirectory(
      { sourcePath: oldPath, targetPath: newPath, mode: "move" },
      baseDeps,
    );

    expect(result.movedOnDisk).toBe(true);
    expect(result.movedMainCheckoutThreads).toBe(1);
    expect(relinked).toEqual(["thread-main"]);
    expect(result.repairedWorktreePaths).toContain(worktreePath);
    expect(result.updatedSnapshots).toBe(1);
    expect(movedEvents).toBe(1);
    expect(await exists(oldPath)).toBe(false);
    expect(await exists(newPath)).toBe(true);

    // Verify Git worktree now points at the moved repository's .git common dir.
    const commonDir = canonicalizeNavigationPath(
      await realpath(
        (await runGitCommand(worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim(),
      ),
    );
    const expectedGitDir = canonicalizeNavigationPath(await realpath(path.join(newPath, ".git")));
    expect(commonDir).toBe(expectedGitDir);

    // Verify hibernated snapshot was rewritten AND redirect resolves legacy paths.
    const updatedHibOverlay = await store.getThreadOverlayState({ backend: "codex", threadId: "thread-hib" });
    expect(updatedHibOverlay?.worktreeSnapshots?.[0]?.repositoryPath).toBe(newPath);
    const redirects = store.readProjectPathRedirects();
    expect(resolveProjectPathRedirect(oldPath, redirects)).toBe(newPath);

    // Verify navigation projection collapses all threads (including settled!) under newPath with no ghost oldPath row.
    const index = store.readNavigationQueryIndex({ backend: "all", threads });
    expect(index.directories.map((d) => d.path)).toEqual([newPath]);
    expect(index.directories[0]!.threadKeys).toHaveLength(3);
    expect(index.directories[0]!.directoryThreadsCollapsed).toBe(true);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    await rm(tempDir, { recursive: true, force: true });
  }
});

it("supports relinking a missing zombie directory onto an existing checkout", async () => {
  const { dbPath, tempDir } = createTempStateDb("pwragent-project-relink-");
  const db = StateDb.open(dbPath);
  try {
    const root = await realpath(tempDir);
    const missingOldPath = canonicalizeNavigationPath(path.join(root, "github", "PwrSuiteLab"));
    const existingNewPath = canonicalizeNavigationPath(path.join(root, "pwrdrvr", "PwrSuiteLab"));
    await mkdir(existingNewPath, { recursive: true });
    await runGitCommand(existingNewPath, ["init"]);
    await runGitCommand(existingNewPath, ["config", "remote.origin.url", "https://github.com/pwrdrvr/PwrSuiteLab.git"]);
    await runGitCommand(existingNewPath, [
      "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.com",
      "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", "Fixture",
    ]);

    const store = new SqliteOverlayStore(db);
    await store.upsertDirectoryLaunchpad({
      directoryKey: `directory:${missingOldPath}`,
      directoryKind: "directory",
      directoryLabel: "PwrSuiteLab",
      directoryPath: missingOldPath,
      backend: "codex",
      executionMode: "auto",
      workMode: "local",
      prompt: "",
      registeredAt: 1_000,
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    const directories: NavigationDirectorySummary[] = [
      {
        key: `directory:${missingOldPath}`,
        kind: "directory",
        label: "PwrSuiteLab",
        path: missingOldPath,
        threadKeys: [],
        needsAttentionCount: 0,
        gitStatus: { syncState: "status-unavailable", directoryMissing: true },
      },
      {
        key: `directory:${existingNewPath}`,
        kind: "directory",
        label: "PwrSuiteLab",
        path: existingNewPath,
        threadKeys: [],
        needsAttentionCount: 0,
        gitStatus: { originRepository: "github.com/pwrdrvr/pwrsuitelab", syncState: "in-sync" },
      },
    ];
    const deps: ProjectMoveDeps = {
      loadNavigationState: async () => ({ directories, threads: [] }),
      getThreadOverlay: (identity) => store.getThreadOverlayState(identity),
      countSnapshotsForRepository: (fromPath) => store.countWorktreeSnapshotsForRepository(fromPath),
      threadHasActiveTurn: () => false,
      relinkMovedMainCheckoutThread: async () => ({ warnings: [] }),
      migrateProjectDirectoryPath: (params) => store.migrateProjectDirectoryPath(params),
      now: () => 2_000,
    };

    const preflight = await preflightMoveProjectDirectory(
      { sourcePath: missingOldPath, targetPath: existingNewPath, mode: "relink" },
      deps,
    );
    expect(preflight.sourceExists).toBe(false);
    expect(preflight.canProceed).toBe(true);
    expect(preflight.suggestedTargets.map((s) => s.path)).toContain(existingNewPath);

    const moved = await moveProjectDirectory(
      { sourcePath: missingOldPath, targetPath: existingNewPath, mode: "relink" },
      deps,
    );
    expect(moved.movedOnDisk).toBe(false);
    const index = store.readNavigationQueryIndex({ backend: "all", threads: [] });
    expect(index.directories.map((d) => d.path)).toEqual([existingNewPath]);
  } finally {
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

it("maintains acyclic flattened redirect chains across arbitrary move sequences", () => {
  const roots = ["/fixture/a/Repo", "/fixture/b/Repo", "/fixture/c/Repo", "/fixture/d/Repo"];
  fc.assert(fc.property(
    fc.array(fc.tuple(fc.constantFrom(...roots), fc.constantFrom(...roots)), { minLength: 1, maxLength: 12 }),
    (moves) => {
      const db = openInMemoryStateDb();
      try {
        const store = new SqliteOverlayStore(db);
        let time = 1_000;
        for (const [fromPath, toPath] of moves) {
          time += 10;
          store.migrateProjectDirectoryPath({ fromPath, toPath, movedAt: time });
          const redirects = store.readProjectPathRedirects();
          // Every stored redirect must be direct (no target is itself a source) and non-self.
          const sources = new Set(redirects.map((r) => r.fromPath));
          for (const entry of redirects) {
            expect(entry.fromPath).not.toBe(entry.toPath);
            expect(sources.has(entry.toPath)).toBe(false);
          }
        }
      } finally {
        db.close();
      }
    },
  ), { numRuns: 5 });
});

it("rejects moving a folder inside itself", () => {
  expect(isPathStrictlyInside("/a/b/c", "/a/b")).toBe(true);
  expect(isPathStrictlyInside("/a/bc", "/a/b")).toBe(false);
  expect(isPathStrictlyInside("/a/b", "/a/b")).toBe(false);
});

it("keeps indexed placeholder repository merges in parity with step-by-step unindexed attachment", () => {
  const makeRemoteThread = (
    id: string,
    label: string,
    repositoryKey?: string,
    repositoryKeys?: string[],
  ): NavigationThreadSummary => ({
    id,
    source: "codex",
    title: id,
    titleSource: "derived",
    createdAt: 1_000,
    updatedAt: 1_000,
    linkedDirectories: [{
      id: `/peer/${label}`,
      kind: "local",
      label,
      path: `/peer/${label}`,
      ...(repositoryKey ? { repositoryKey } : {}),
      ...(repositoryKeys ? { repositoryKeys } : {}),
    }],
    inbox: { inInbox: false },
    federation: {
      ref: buildFederatedThreadRef({ instanceId: "peer-1", backend: "codex", threadId: id }),
      instanceLabel: "Peer 1",
    },
  });

  // Pinned counterexample: placeholder created without a repository gains one
  // from thread 2, then thread 3 (different folder, same repo) must coalesce
  // onto it and thread 4 (same folder, conflicting repo) must NOT hijack it.
  const pinnedSequence = [
    makeRemoteThread("t1", "app"),
    makeRemoteThread("t2", "app", "github.com/PwrDrvr/App"),
    makeRemoteThread("t3", "app-win", "github.com/pwrdrvr/app"),
    makeRemoteThread("t4", "app", "github.com/other/app"),
  ];
  const batchResult = attachRemoteThreadsToLocalDirectories([], pinnedSequence);
  const stepByStepResult = pinnedSequence.reduce<NavigationDirectorySummary[]>(
    (acc, thread) => attachRemoteThreadsToLocalDirectories(acc, [thread]),
    [],
  );
  expect(batchResult).toEqual(stepByStepResult);
  // t1, t2, t3 share one placeholder; t4 stays separated from the attributed placeholder or matches consistently.
  expect(batchResult.find((d) => d.threadKeys.some((k) => k.endsWith(":t3")))?.threadKeys)
    .toContain(batchResult.find((d) => d.threadKeys.some((k) => k.endsWith(":t1")))?.threadKeys[0]);
  // Mixed-case repository keys must not duplicate inside repositoryKeys.
  for (const dir of batchResult) {
    const allRepos = [dir.repositoryKey, ...(dir.repositoryKeys ?? [])].filter(Boolean).map((r) => r!.toLowerCase());
    expect(new Set(allRepos).size).toBe(allRepos.length);
  }

  // Generated MBT check: indexed batch attachment agrees with step-by-step unindexed attachment.
  const labelArb = fc.constantFrom("app", "app-win", "lab");
  const repoArb = fc.constantFrom(undefined, "github.com/org/app", "github.com/ORG/APP", "github.com/other/app");
  fc.assert(fc.property(
    fc.array(fc.tuple(labelArb, repoArb), { minLength: 2, maxLength: 6 }),
    (specs) => {
      const threads = specs.map(([label, repo], index) => makeRemoteThread(`t-${index}`, label, repo));
      const batched = attachRemoteThreadsToLocalDirectories([], threads);
      const stepwise = threads.reduce<NavigationDirectorySummary[]>(
        (acc, thread) => attachRemoteThreadsToLocalDirectories(acc, [thread]),
        [],
      );
      expect(batched.map((d) => ({
        key: d.key,
        threadKeys: d.threadKeys,
        repositoryKey: d.repositoryKey?.toLowerCase(),
        repositoryKeys: d.repositoryKeys?.map((r) => r.toLowerCase()),
      }))).toEqual(stepwise.map((d) => ({
        key: d.key,
        threadKeys: d.threadKeys,
        repositoryKey: d.repositoryKey?.toLowerCase(),
        repositoryKeys: d.repositoryKeys?.map((r) => r.toLowerCase()),
      })));
    },
  ), { numRuns: 5 });
});

it("deduplicates extraLinkedDirectories, matches backslash-escaped payloads, and un-hides moved launchpads in migrateProjectDirectoryPath", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteOverlayStore(db);
    const oldPath = "/Users/op/github/PwrSuiteLab";
    const newPath = "/Users/op/pwrdrvr/PwrSuiteLab";

    // Target launchpad was previously hidden, while source is visible.
    await store.upsertDirectoryLaunchpad({
      directoryKey: `directory:${oldPath}`,
      directoryKind: "directory",
      directoryLabel: "PwrSuiteLab",
      directoryPath: oldPath,
      backend: "codex",
      executionMode: "auto",
      workMode: "local",
      prompt: "",
      registeredAt: 1_000,
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    await store.upsertDirectoryLaunchpad({
      directoryKey: `directory:${newPath}`,
      directoryKind: "directory",
      directoryLabel: "PwrSuiteLab",
      directoryPath: newPath,
      backend: "codex",
      executionMode: "auto",
      workMode: "local",
      prompt: "",
      hiddenFromDirectoryList: true,
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    // Thread overlay already has BOTH oldPath and newPath in extraLinkedDirectories.
    await store.addLinkedDirectory({
      backend: "codex",
      threadId: "t-dedupe",
      directory: { id: oldPath, kind: "local", label: "PwrSuiteLab", path: oldPath },
    });
    await store.addLinkedDirectory({
      backend: "codex",
      threadId: "t-dedupe",
      directory: { id: newPath, kind: "local", label: "PwrSuiteLab", path: newPath },
    });

    // Thread overlay stored with backslash-separated path (Windows-serialized JSON).
    await store.upsertWorktreeSnapshot({
      backend: "codex",
      threadId: "t-win-slash",
      snapshot: {
        id: "snap-bs",
        backend: "codex",
        threadId: "t-win-slash",
        repositoryPath: "\\Users\\op\\github\\PwrSuiteLab",
        worktreePath: "/Users/op/.pwragent/worktrees/bs/PwrSuiteLab",
        snapshotRef: "refs/pwragent/snapshots/snap-bs",
        snapshotCommit: "0123456789abcdef0123456789abcdef01234567",
        sourceBranch: "feat/bs",
        sourceHead: "0123456789abcdef0123456789abcdef01234567",
        createdAt: 1_000,
        ignoredFilesExcluded: false,
        state: "hibernated",
      },
    });

    expect(store.countWorktreeSnapshotsForRepository(oldPath)).toBe(1);
    const migrated = store.migrateProjectDirectoryPath({ fromPath: oldPath, toPath: newPath, movedAt: 2_000 });
    expect(migrated.updatedSnapshots).toBe(1);

    const dedupedOverlay = await store.getThreadOverlayState({ backend: "codex", threadId: "t-dedupe" });
    expect(dedupedOverlay?.extraLinkedDirectories).toHaveLength(1);
    expect(dedupedOverlay?.extraLinkedDirectories[0]?.path).toBe(newPath);

    const bsOverlay = await store.getThreadOverlayState({ backend: "codex", threadId: "t-win-slash" });
    expect(bsOverlay?.worktreeSnapshots?.[0]?.repositoryPath).toBe(newPath);

    const targetLaunchpad = await store.getDirectoryLaunchpad({ directoryKey: `directory:${newPath}` });
    expect(targetLaunchpad?.hiddenFromDirectoryList).not.toBe(true);
  } finally {
    db.close();
  }
});

it("scales preflight and moveProjectDirectory overlay reads with source-project threads, not total profile threads", async () => {
  const { tempDir } = createTempStateDb("pwragent-move-scale-");
  try {
    const root = await realpath(tempDir);
    const sourcePath = canonicalizeNavigationPath(path.join(root, "source", "TargetRepo"));
    const targetPath = canonicalizeNavigationPath(path.join(root, "dest", "TargetRepo"));
    await mkdir(sourcePath, { recursive: true });

    const measureReads = async (unrelatedThreadCount: number): Promise<{ preflightReads: number; moveReads: number }> => {
      const threads: NavigationThreadSummary[] = [
        {
          id: "target-thread-1",
          source: "codex",
          title: "Target thread",
          titleSource: "derived",
          createdAt: 1_000,
          updatedAt: 1_000,
          linkedDirectories: [{ id: sourcePath, kind: "local", label: "TargetRepo", path: sourcePath }],
          inbox: { inInbox: false },
        },
        ...Array.from({ length: unrelatedThreadCount }, (_, idx) => ({
          id: `unrelated-${idx}`,
          source: "codex" as const,
          title: `Unrelated ${idx}`,
          titleSource: "derived" as const,
          createdAt: 1_000,
          updatedAt: 1_000,
          linkedDirectories: [{
            id: `/other/repo-${idx % 10}`,
            kind: "local" as const,
            label: `repo-${idx % 10}`,
            path: `/other/repo-${idx % 10}`,
          }],
          inbox: { inInbox: false },
        })),
      ];
      let overlayReads = 0;
      const deps: ProjectMoveDeps = {
        loadNavigationState: async () => ({ directories: [], threads }),
        getThreadOverlay: async () => {
          overlayReads += 1;
          return undefined;
        },
        countSnapshotsForRepository: () => 0,
        threadHasActiveTurn: () => false,
        relinkMovedMainCheckoutThread: async () => ({ warnings: [] }),
        migrateProjectDirectoryPath: () => ({ updatedOverlays: 0, updatedSnapshots: 0 }),
      };

      await preflightMoveProjectDirectory({ sourcePath, targetPath, mode: "move" }, deps);
      const preflightReads = overlayReads;
      overlayReads = 0;
      await moveProjectDirectory({ sourcePath, targetPath, mode: "move" }, deps);
      const moveReads = overlayReads;
      // Move back so next scale point can reuse sourcePath.
      await moveProjectDirectory({ sourcePath: targetPath, targetPath: sourcePath, mode: "move" }, deps);
      return { preflightReads, moveReads };
    };

    const at40 = await measureReads(40);
    const at80 = await measureReads(80);
    const at160 = await measureReads(160);
    // Must stay O(threads_in_source_project) = 1 across n=40, 2n=80, 4n=160!
    expect(at40).toEqual({ preflightReads: 1, moveReads: 1 });
    expect(at80).toEqual({ preflightReads: 1, moveReads: 1 });
    expect(at160).toEqual({ preflightReads: 1, moveReads: 1 });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

it("avoids spawning git subprocesses when reading status of a missing directory", async () => {
  const { tempDir } = createTempStateDb("pwragent-missing-git-");
  const service = new GitDirectoryService();
  const totalGitSpawns = () =>
    gitSubprocessDiagnostics.snapshot().buckets.reduce((sum, bucket) => sum + bucket.totals.started, 0);
  try {
    const missingPath = path.join(await realpath(tempDir), "does-not-exist-repo");
    const beforeSpawns = totalGitSpawns();
    const status = await service.readDirectoryStatus({ path: missingPath });
    const afterSpawns = totalGitSpawns();
    expect(status?.directoryMissing).toBe(true);
    expect(status?.syncState).toBe("status-unavailable");
    expect(afterSpawns - beforeSpawns).toBe(0);
  } finally {
    service.closeStatusReads();
    await rm(tempDir, { recursive: true, force: true });
  }
});

it("measures store.migrateProjectDirectoryPath directly against the single-commit SQLite write budget", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("pwragent-project-move-budget-");
  const db = StateDb.open(dbPath);
  try {
    const store = new SqliteOverlayStore(db);
    const oldPath = "/Users/op/github/PwrSuiteLab";
    const newPath = "/Users/op/pwrdrvr/PwrSuiteLab";

    await store.upsertDirectoryLaunchpad({
      directoryKey: `directory:${oldPath}`,
      directoryKind: "directory",
      directoryLabel: "PwrSuiteLab",
      directoryPath: oldPath,
      backend: "codex",
      executionMode: "default",
      workMode: "local",
      prompt: "Keep draft",
      registeredAt: 1_000,
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    await store.setDirectoryThreadsCollapsed({
      directoryKey: `directory:${oldPath}`,
      collapsed: true,
    });
    const snapshot: WorktreeSnapshotSummary = {
      id: "snap-budget-1",
      backend: "codex",
      threadId: "thread-hib",
      worktreePath: path.join(tempDir, "wt-budget-1"),
      repositoryPath: oldPath,
      snapshotRef: "refs/pwragent/snapshots/snap-budget-1",
      snapshotCommit: "0123456789abcdef0123456789abcdef01234567",
      sourceBranch: "feat/old",
      sourceHead: "0123456789abcdef0123456789abcdef01234567",
      createdAt: 1_000,
      ignoredFilesExcluded: false,
      state: "hibernated",
    };
    await store.upsertWorktreeSnapshot({
      backend: "codex",
      threadId: "thread-hib",
      snapshot,
    });
    await store.addLinkedDirectory({
      backend: "codex",
      threadId: "thread-wt",
      directory: {
        id: oldPath,
        kind: "worktree",
        label: "PwrSuiteLab",
        path: oldPath,
        worktreePath: path.join(tempDir, "wt-live-1"),
      },
    });

    const { result, writes } = await measureSqliteWrites(() =>
      store.migrateProjectDirectoryPath({
        fromPath: oldPath,
        toPath: newPath,
        movedAt: 2_000,
        repositoryKey: "github.com/pwrdrvr/pwrsuitelab",
      }),
    );
    expectSqliteWriteBudget({
      scenario: "project-move-migrate",
      note: "One project move migrates redirects, launchpad, directory overlay, git status, and thread overlays in a single SQLite transaction.",
      writes,
    });
    expect(result.updatedSnapshots).toBe(1);
    expect(resolveProjectPathRedirect(oldPath, store.readProjectPathRedirects())).toBe(newPath);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    await rm(tempDir, { recursive: true, force: true });
  }
});

it("blocks project move when linked worktree or subdirectory threads are active, locked, or running environment actions, and relinks subdirectory CWDs", async () => {
  const { dbPath, tempDir } = createTempStateDb("pwragent-project-move-blockers-");
  const db = StateDb.open(dbPath);
  try {
    const root = await realpath(tempDir);
    const sourcePath = canonicalizeNavigationPath(path.join(root, "source", "Monorepo"));
    const targetPath = canonicalizeNavigationPath(path.join(root, "dest", "Monorepo"));
    const subPath = `${sourcePath}/packages/api`;
    const worktreePath = canonicalizeNavigationPath(path.join(root, "worktrees", "wt-1"));
    await mkdir(subPath, { recursive: true });
    await mkdir(worktreePath, { recursive: true });

    const store = new SqliteOverlayStore(db);
    await store.setThreadCodexEnvironmentRuntime({
      backend: "codex",
      threadId: "thread-wt-env",
      codexEnvironmentRuntime: {
        environmentId: "env-1",
        environmentName: "Dev",
        executionTarget: "local",
        actionStatus: "started",
      },
    });

    const threads: NavigationThreadSummary[] = [
      {
        id: "thread-wt-active",
        source: "codex",
        title: "Active worktree",
        titleSource: "derived",
        linkedDirectories: [{ id: sourcePath, kind: "worktree", label: "Monorepo", path: sourcePath, worktreePath }],
        inbox: { inInbox: false },
      },
      {
        id: "thread-wt-env",
        source: "codex",
        title: "Worktree env",
        titleSource: "derived",
        linkedDirectories: [{ id: sourcePath, kind: "worktree", label: "Monorepo", path: sourcePath, worktreePath }],
        inbox: { inInbox: false },
      },
      {
        id: "thread-subdir",
        source: "codex",
        title: "Subdirectory thread",
        titleSource: "derived",
        linkedDirectories: [{ id: subPath, kind: "local", label: "api", path: subPath }],
        inbox: { inInbox: false },
      },
    ];

    const relinkCalls: Array<{ threadId: string; targetPath: string }> = [];
    const baseDeps: ProjectMoveDeps = {
      loadNavigationState: async () => ({ directories: [], threads }),
      getThreadOverlay: (identity) => store.getThreadOverlayState(identity),
      countSnapshotsForRepository: () => 0,
      threadHasActiveTurn: (id) => id === "thread-wt-active" || id === "thread-subdir",
      relinkMovedMainCheckoutThread: async ({ threadId, targetPath: dest }) => {
        relinkCalls.push({ threadId, targetPath: dest });
        return { warnings: [] };
      },
      migrateProjectDirectoryPath: (params) => store.migrateProjectDirectoryPath(params),
      now: () => 2_000,
    };

    const blocked = await preflightMoveProjectDirectory(
      { sourcePath, targetPath, mode: "move" },
      baseDeps,
    );
    expect(blocked.canProceed).toBe(false);
    expect(blocked.activeMainCheckoutThreadCount).toBe(1);
    expect(blocked.worktreeThreadCount).toBe(2);
    expect(blocked.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "active-turn", threadId: "thread-wt-active" }),
        expect.objectContaining({ code: "running-environment", threadId: "thread-wt-env" }),
        expect.objectContaining({ code: "active-turn", threadId: "thread-subdir" }),
      ]),
    );

    // Clear blockers and verify the subdirectory thread is relinked to <targetPath>/packages/api.
    await store.setThreadCodexEnvironmentRuntime({
      backend: "codex",
      threadId: "thread-wt-env",
      codexEnvironmentRuntime: {
        environmentId: "env-1",
        environmentName: "Dev",
        executionTarget: "local",
        actionStatus: "exited",
      },
    });
    const moved = await moveProjectDirectory(
      { sourcePath, targetPath, mode: "move" },
      { ...baseDeps, threadHasActiveTurn: () => false },
    );
    expect(moved.movedMainCheckoutThreads).toBe(1);
    expect(relinkCalls).toEqual([{ threadId: "thread-subdir", targetPath: `${targetPath}/packages/api` }]);
  } finally {
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

it("refuses to move a regular file when sourcePath is not a directory", async () => {
  const { tempDir } = createTempStateDb("pwragent-project-move-file-");
  try {
    const root = await realpath(tempDir);
    const filePath = canonicalizeNavigationPath(path.join(root, "not-a-dir.txt"));
    const targetPath = canonicalizeNavigationPath(path.join(root, "moved-dir"));
    await writeFile(filePath, "hello", "utf8");

    const deps: ProjectMoveDeps = {
      loadNavigationState: async () => ({ directories: [], threads: [] }),
      getThreadOverlay: async () => undefined,
      countSnapshotsForRepository: () => 0,
      threadHasActiveTurn: () => false,
      relinkMovedMainCheckoutThread: async () => ({ warnings: [] }),
      migrateProjectDirectoryPath: () => ({ updatedOverlays: 0, updatedSnapshots: 0 }),
    };

    const preflight = await preflightMoveProjectDirectory(
      { sourcePath: filePath, targetPath, mode: "move" },
      deps,
    );
    expect(preflight.sourceExists).toBe(false);
    expect(preflight.canProceed).toBe(false);
    expect(preflight.blockers.map((b) => b.code)).toContain("source-missing-for-move");
    await expect(
      moveProjectDirectory({ sourcePath: filePath, targetPath, mode: "move" }, deps),
    ).rejects.toThrow(/not a folder/i);
    expect(await exists(filePath)).toBe(true);
    expect(await exists(targetPath)).toBe(false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

it("does not misclassify a missing Git executable ENOENT as a missing project folder", () => {
  const spawnGitEnoent = Object.assign(new Error("spawn /missing/git ENOENT"), { code: "ENOENT" });
  expect(isMissingDirectoryGitError(spawnGitEnoent)).toBe(false);
  expect(isMissingDirectoryGitError(new Error("ENOENT: no such file or directory, open '.git/config'"))).toBe(false);
  expect(isMissingDirectoryGitError(new MissingProjectDirectoryError("/missing/repo"))).toBe(true);
  expect(
    isMissingDirectoryGitError(
      new Error("fatal: cannot change to '/missing/repo': No such file or directory"),
    ),
  ).toBe(true);
  expect(
    isMissingDirectoryGitError(
      new Error("fatal: cannot change to 'C:/missing/repo': The system cannot find the path specified"),
    ),
  ).toBe(true);
});
