import { access, mkdir, realpath, rm } from "node:fs/promises";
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
import type { WorktreeSnapshotSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { runGitCommand } from "../app-server/git-executable";
import {
  isPathStrictlyInside,
  moveProjectDirectory,
  preflightMoveProjectDirectory,
  type ProjectMoveDeps,
} from "../app-server/project-move-service";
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

    // Measure the entire moveProjectDirectory SQLite cost for our write budget.
    const { result, writes } = await measureSqliteWrites(() =>
      moveProjectDirectory(
        { sourcePath: oldPath, targetPath: newPath, mode: "move" },
        baseDeps,
      ),
    );
    expectSqliteWriteBudget({
      scenario: "project-move-migrate",
      note: "One project move migrates redirects, launchpad, directory overlay, git status, and thread overlays in a single SQLite transaction.",
      writes,
    });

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
