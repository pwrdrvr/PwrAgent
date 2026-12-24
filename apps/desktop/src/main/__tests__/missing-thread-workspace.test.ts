import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AppServerThreadSummary,
  WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { describe, expect, it, vi } from "vitest";
import { describeHibernatedThreadWorkspace, detectMissingThreadWorkspace } from "../app-server/missing-thread-workspace";

const WORKTREE = "/home/dev/.pwragent/worktrees/mf3k2q/atlas";
const MAIN = "/home/dev/src/atlas";

function thread(overrides: Partial<AppServerThreadSummary> = {}): AppServerThreadSummary {
  return {
    id: "t1",
    title: "Retry backoff for webhook deliveries",
    titleSource: "user",
    source: "codex",
    gitBranch: "fix/retry-backoff",
    linkedDirectories: [{
      id: "d1", label: "atlas", kind: "worktree", path: MAIN, worktreePath: WORKTREE,
    }],
    ...overrides,
  } as AppServerThreadSummary;
}

function snapshot(overrides: Partial<WorktreeSnapshotSummary> = {}): WorktreeSnapshotSummary {
  return {
    id: "s1", backend: "codex", threadId: "t1", worktreePath: WORKTREE, repositoryPath: MAIN,
    snapshotRef: "refs/codex/snapshots/abc", snapshotCommit: "a41c9e2", sourceBranch: "fix/from-snapshot",
    createdAt: 10, archivedAt: 20, state: "archived", ignoredFilesExcluded: true,
    ...overrides,
  };
}

describe("detectMissingThreadWorkspace", () => {
  it.each([false, true])("reports a file obstructing the worktree (ancestor: %s)", async (ancestor) => {
    const repositoryPath = await mkdtemp(join(tmpdir(), "pwragent-worktree-obstruction-"));
    try {
      const filePath = join(repositoryPath, "file");
      await writeFile(filePath, "keep");
      const worktreePath = ancestor ? join(filePath, "checkout") : filePath;
      const selected = thread({
        linkedDirectories: [{ id: "wt", label: "Checkout", kind: "worktree", path: repositoryPath, worktreePath }],
      });
      expect(await detectMissingThreadWorkspace(selected)).toMatchObject({ worktreePath, repositoryAvailable: true });
    } finally {
      await rm(repositoryPath, { recursive: true, force: true });
    }
  });

  it("looks for saved changes only when the worktree is gone and no snapshot is recorded", async () => {
    const found = { snapshotRef: "refs/codex/snapshots/abc", snapshotCommit: "922bd21", sourceHead: "20ee781", archivedAt: 30 };
    const findCheckpoint = vi.fn(async () => found);
    const missing = { pathExists: async (target: string) => target === MAIN, findCheckpoint };
    expect((await detectMissingThreadWorkspace(thread(), missing))?.checkpoint).toEqual(found);
    expect(findCheckpoint).toHaveBeenCalledExactlyOnceWith({ repositoryPath: MAIN, worktreePath: WORKTREE });
    findCheckpoint.mockClear();
    expect((await detectMissingThreadWorkspace(thread({ worktreeSnapshots: [snapshot()] }), missing))?.checkpoint?.snapshotCommit).toBe("a41c9e2");
    await detectMissingThreadWorkspace(thread(), { ...missing, pathExists: async () => true });
    await detectMissingThreadWorkspace(thread(), { ...missing, pathExists: async () => false });
    expect(findCheckpoint).not.toHaveBeenCalled();
    findCheckpoint.mockRejectedValueOnce(new Error("git failed"));
    expect(await detectMissingThreadWorkspace(thread(), missing)).not.toHaveProperty("checkpoint");
  });

  it("says nothing while the worktree folder exists, without reading the main checkout", async () => {
    const readBranch = vi.fn(async () => "main");
    expect(await detectMissingThreadWorkspace(thread(), {
      pathExists: async () => true, readBranch,
    })).toBeUndefined();
    expect(readBranch).not.toHaveBeenCalled();
  });

  it("leaves archived threads to Restore, which brings their worktrees back", async () => {
    const pathExists = vi.fn(async () => false);
    expect(await detectMissingThreadWorkspace(thread({ archivedAt: 30 }), { pathExists })).toBeUndefined();
    expect(pathExists).not.toHaveBeenCalled();
  });

  it("ignores threads with no worktree", async () => {
    expect(await detectMissingThreadWorkspace(thread({
      linkedDirectories: [{ id: "d1", label: "atlas", kind: "local", path: MAIN }],
    }), { pathExists: async () => false })).toBeUndefined();
  });

  it("describes a deleted worktree with the branch the main checkout is on now", async () => {
    expect(await detectMissingThreadWorkspace(thread(), {
      pathExists: async (target) => target === MAIN,
      readBranch: async () => "main",
    })).toEqual({
      worktreePath: WORKTREE,
      repositoryPath: MAIN,
      repositoryAvailable: true,
      branch: "fix/retry-backoff",
      mainCheckoutBranch: "main",
    });
  });

  it("offers the newest archived checkpoint for the same path, and its branch", async () => {
    const result = await detectMissingThreadWorkspace(thread({
      worktreeSnapshots: [
        snapshot({ snapshotCommit: "old", archivedAt: 5 }),
        snapshot(),
        snapshot({ worktreePath: "/elsewhere", archivedAt: 99 }),
        snapshot({ state: "restored", archivedAt: 50 }),
      ],
    }), { pathExists: async (target) => target === MAIN, readBranch: async () => "main" });

    expect(result?.checkpoint).toEqual({
      snapshotRef: "refs/codex/snapshots/abc", snapshotCommit: "a41c9e2", archivedAt: 20,
    });
    expect(result?.branch).toBe("fix/from-snapshot");
  });

  it("reports a missing main checkout without reading its branch", async () => {
    const readBranch = vi.fn(async () => "main");
    const result = await detectMissingThreadWorkspace(thread({ gitBranch: "HEAD" }), {
      pathExists: async () => false, readBranch,
    });
    expect(result).toEqual({ worktreePath: WORKTREE, repositoryPath: MAIN, repositoryAvailable: false });
    expect(readBranch).not.toHaveBeenCalled();
  });
});

describe("hibernated checkouts", () => {
  const hibernated = () => snapshot({ state: "hibernated", archivedAt: undefined, hibernatedAt: 30, sourceBranch: "fix/retry-backoff" });

  it("are not missing while the next send can restore them, so the composer stays", async () => {
    const readBranch = vi.fn(async () => "main");
    expect(await detectMissingThreadWorkspace(thread({ worktreeSnapshots: [hibernated()] }), {
      pathExists: async () => false, readBranch,
    })).toBeUndefined();
    expect(readBranch).not.toHaveBeenCalled();
    expect(describeHibernatedThreadWorkspace(thread({ worktreeSnapshots: [hibernated()] }), true)).toEqual({
      worktreePath: WORKTREE, repositoryPath: MAIN, hibernatedAt: 30, branch: "fix/retry-backoff", restoring: true,
    });
  });

  it("show the missing-worktree card with their checkpoint once a restore failed", async () => {
    expect(await detectMissingThreadWorkspace(thread({ worktreeSnapshots: [hibernated()] }), {
      pathExists: async (target) => target === MAIN, includeHibernated: true,
    })).toEqual({
      worktreePath: WORKTREE, repositoryPath: MAIN, repositoryAvailable: true, branch: "fix/retry-backoff",
      checkpoint: { snapshotRef: "refs/codex/snapshots/abc", snapshotCommit: "a41c9e2", archivedAt: 30 },
    });
  });

  it("are described only for the thread's own worktree and never once archived", () => {
    expect(describeHibernatedThreadWorkspace(thread({ worktreeSnapshots: [snapshot({ state: "hibernated", worktreePath: "/elsewhere" })] })))
      .toBeUndefined();
    expect(describeHibernatedThreadWorkspace(thread({ archivedAt: 1, worktreeSnapshots: [hibernated()] }))).toBeUndefined();
  });
});
