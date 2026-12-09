import { execFile } from "node:child_process";
import { mkdtemp, readFile, readlink, realpath, stat, writeFile, mkdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { WorktreeArchiveService } from "../app-server/worktree-archive-service";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  // A fixture commit can start maintenance. Keep it in the awaited process
  // lifetime so it cannot write packfiles while the test removes its repo.
  const { stdout } = await execFileAsync("git", [
    "-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false",
    "-C", cwd, ...args,
  ], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 10,
  });
  return stdout.trim();
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

describe("WorktreeArchiveService", () => {
  it("verifies the pinned Factory snapshot against HEAD and non-ignored work before recycle", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-factory-snapshot-"));
    const repo = path.join(root, "repo");
    const checkout = path.join(root, "checkout");
    try {
      await mkdir(repo);
      await git(repo, ["init", "-b", "main"]);
      await writeFile(path.join(repo, ".gitignore"), "target/\n");
      await writeFile(path.join(repo, "tracked.txt"), "base");
      await git(repo, ["add", "."]);
      const commit = ["-c", "user.email=test@example.com", "-c", "user.name=Fixture", "commit"];
      await git(repo, [...commit, "-m", "base"]);
      await git(repo, ["worktree", "add", "--detach", checkout]);
      const service = new WorktreeArchiveService();
      const snapshot = await service.archive({
        backend: "codex", threadId: "owner", worktreePath: checkout, retainFactoryCheckout: true,
      });
      const sibling = await service.pinFactorySnapshotForThread(snapshot, { backend: "claude", threadId: "sibling" });
      await service.deleteSnapshot(snapshot);
      expect(await git(repo, ["rev-parse", sibling.snapshotRef])).toBe(snapshot.snapshotCommit);
      await mkdir(path.join(checkout, "target"));
      await writeFile(path.join(checkout, "target", "sentinel"), "warm");
      await expect(service.verifyFactorySnapshot(sibling)).resolves.toBeUndefined();
      const tracked = path.join(checkout, "tracked.txt");
      await writeFile(tracked, "index-only edit");
      await git(checkout, ["add", "tracked.txt"]);
      await writeFile(tracked, "base");
      await expect(service.verifyFactorySnapshot(sibling)).rejects.toThrow(/staged/i);
      await expect(service.archiveUnreferenced({ worktreePath: checkout, beforeRemove: async () => () => {} }))
        .rejects.toThrow(/staged/i);
      expect(await git(checkout, ["show", ":tracked.txt"])).toBe("index-only edit");
      await git(checkout, ["reset", "--", "tracked.txt"]);
      await writeFile(tracked, "captured staged edit");
      await git(checkout, ["add", "tracked.txt"]);
      const stagedSnapshot = await service.archive({
        backend: "codex", threadId: "owner", worktreePath: checkout, retainFactoryCheckout: true,
      });
      await expect(service.verifyFactorySnapshot(stagedSnapshot)).resolves.toBeUndefined();
      await git(checkout, ["reset", "--", "tracked.txt"]);
      await writeFile(tracked, "base");
      for (const name of ["tracked.txt", "stray.txt"]) {
        const file = path.join(checkout, name);
        await writeFile(file, "edited after snapshot");
        await expect(service.verifyFactorySnapshot(sibling)).rejects.toThrow(/snapshot/i);
        if (name === "tracked.txt") await writeFile(file, "base");
        else await rm(file);
      }
      await git(checkout, [...commit, "--allow-empty", "-m", "new HEAD with the same tree"]);
      await expect(service.verifyFactorySnapshot(sibling)).rejects.toThrow(/snapshot/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("retains work in an unowned checkout after purge admission (changed=%s)", async (changed) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-purge-snapshot-"));
    const repo = path.join(root, "repo");
    const checkout = path.join(root, "checkout");
    try {
      await mkdir(repo);
      await git(repo, ["init", "-b", "main"]);
      await git(repo, ["-c", "user.email=test@example.com", "-c", "user.name=Fixture", "commit", "--allow-empty", "-m", "base"]);
      await git(repo, ["worktree", "add", "--detach", checkout]);
      const file = path.join(checkout, "unsaved.txt");
      await writeFile(file, "saved before removal");
      const archived = new WorktreeArchiveService().archiveUnreferenced({
        worktreePath: checkout,
        beforeRemove: async () => {
          if (changed) await writeFile(file, "new work after snapshot");
          return () => {};
        },
      });
      if (changed) {
        await expect(archived).rejects.toThrow(/changed|snapshot/i);
        expect(await readFile(file, "utf8")).toBe("new work after snapshot");
      } else {
        const { snapshotRef } = await archived;
        expect(await pathExists(checkout)).toBe(false);
        expect(await git(repo, ["show", `${snapshotRef}:unsaved.txt`])).toBe("saved before removal");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["tracked", "staged", "untracked", "assume-unchanged", "skip-worktree"])("keeps oversized %s work intact before writing any snapshot objects", async (kind) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-snapshot-budget-"));
    const repoPath = path.join(root, "repo");
    const worktreePath = path.join(root, "worktree");
    const indexFlag = kind === "assume-unchanged" || kind === "skip-worktree" ? kind : undefined;
    try {
      await mkdir(repoPath);
      await git(repoPath, ["init", "-b", "main"]);
      if (kind === "tracked" || indexFlag) {
        await writeFile(path.join(repoPath, "large.bin"), "base");
        await git(repoPath, ["add", "large.bin"]);
      }
      await git(repoPath, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "initial"]);
      await git(repoPath, ["worktree", "add", "--detach", worktreePath]);
      if (indexFlag) await git(worktreePath, ["update-index", `--${indexFlag}`, "large.bin"]);
      await writeFile(path.join(worktreePath, "large.bin"), "x".repeat(1025));
      if (kind === "staged") await git(worktreePath, ["add", "large.bin"]);
      const before = await git(repoPath, ["count-objects", "-v"]);
      const service = new WorktreeArchiveService({ maxSnapshotBytes: 1024 });
      await expect(service.archive({ backend: "codex", threadId: "oversized", repositoryPath: repoPath, worktreePath }))
        .rejects.toThrow(/snapshot.*limit/i);
      expect(await readFile(path.join(worktreePath, "large.bin"), "utf8")).toHaveLength(1025);
      expect(await git(repoPath, ["count-objects", "-v"])).toBe(before);
      expect(await git(repoPath, ["for-each-ref", "--format=%(refname)", "refs/codex/snapshots/"])).toBe("");
      if (kind === "assume-unchanged") expect(await git(worktreePath, ["ls-files", "-v", "large.bin"])).toBe("h large.bin");
      if (kind === "skip-worktree") expect(await git(worktreePath, ["ls-files", "-v", "large.bin"])).toBe("S large.bin");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32").each([false, true])("preserves ignored links when Git locks the worktree (lock during admission: %s)", async (lockDuringAdmission) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-locked-junction-"));
    const repoPath = path.join(root, "repo");
    const worktreePath = path.join(root, "worktree");
    const target = path.join(root, "dependency");
    const link = path.join(worktreePath, "node_modules", "dependency");
    try {
      await mkdir(repoPath);
      await git(repoPath, ["init", "-b", "main"]);
      await git(repoPath, ["-c", "user.email=test@example.com", "-c", "user.name=Test User", "commit", "--allow-empty", "-m", "initial"]);
      await git(repoPath, ["worktree", "add", "--detach", worktreePath]);
      await writeFile(path.join(worktreePath, ".gitignore"), "node_modules/\n");
      await mkdir(path.dirname(link));
      await mkdir(target);
      await writeFile(path.join(target, "keep.txt"), "keep");
      await symlink(target, link, "junction");
      const originalTarget = await readlink(link);
      const lock = async () => { await git(repoPath, ["worktree", "lock", "--reason", "fixture lock", worktreePath]); };
      if (!lockDuringAdmission) await lock();

      await expect(new WorktreeArchiveService().archive({
        backend: "codex", threadId: "locked-owner", repositoryPath: repoPath, worktreePath,
        beforeRemove: lockDuringAdmission ? async () => { await lock(); return () => {}; } : undefined,
      })).rejects.toThrow(/locked/i);
      expect(await readlink(link)).toBe(originalTarget);
      expect(await readFile(path.join(link, "keep.txt"), "utf8")).toBe("keep");
      expect(await git(repoPath, ["worktree", "list", "--porcelain"])).toContain("locked fixture lock");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("removes dependency junctions without traversing their targets", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-junction-archive-"));
    const repoPath = path.join(root, "repo");
    const worktreePath = path.join(root, "worktree");
    const externalPath = path.join(root, "external");
    try {
      await mkdir(repoPath);
      await git(repoPath, ["init", "-b", "main"]);
      await git(repoPath, ["-c", "user.email=test@example.com", "-c", "user.name=Test User", "commit", "--allow-empty", "-m", "initial"]);
      await git(repoPath, ["worktree", "add", "--detach", worktreePath]);
      await writeFile(path.join(worktreePath, ".gitignore"), "node_modules/\n");
      const target = path.join(worktreePath, "node_modules", ".pnpm", "target");
      await mkdir(target, { recursive: true });
      await writeFile(path.join(target, "dependency.txt"), "dependency");
      await mkdir(externalPath);
      await writeFile(path.join(externalPath, "keep.txt"), "keep");
      await symlink(target, path.join(worktreePath, "node_modules", "internal"), "junction");
      await symlink(externalPath, path.join(worktreePath, "node_modules", "external"), "junction");
      await symlink(path.join(root, "missing"), path.join(worktreePath, "node_modules", "dangling"), "junction");
      await writeFile(path.join(worktreePath, "zzz.txt"), "snapshot me");

      const service = new WorktreeArchiveService();
      const snapshot = await service.archive({ backend: "codex", threadId: "junction-owner", repositoryPath: repoPath, worktreePath });
      expect(await pathExists(worktreePath)).toBe(false);
      expect(await readFile(path.join(externalPath, "keep.txt"), "utf8")).toBe("keep");
      expect(await git(repoPath, ["worktree", "list", "--porcelain"])).not.toContain(worktreePath.replace(/\\/g, "/"));
      expect(await git(repoPath, ["show", `${snapshot.snapshotRef}:zzz.txt`])).toBe("snapshot me");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("snapshots tracked and untracked worktree changes, removes the worktree, and restores it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-worktree-archive-"));
    const repoPath = path.join(root, "repo");
    const worktreePath = path.join(root, "repo-feature");
    await mkdir(repoPath);
    await git(repoPath, ["init", "-b", "main"]);
    await git(repoPath, ["config", "user.email", "test@example.com"]);
    await git(repoPath, ["config", "user.name", "Test User"]);
    // Keep restored file content LF on all platforms; Windows git otherwise applies CRLF.
    await git(repoPath, ["config", "core.autocrlf", "false"]);
    await git(repoPath, ["config", "core.eol", "lf"]);
    await writeFile(path.join(repoPath, "README.md"), "base\n", "utf8");
    await writeFile(path.join(repoPath, ".gitignore"), "node_modules/\n", "utf8");
    await git(repoPath, ["add", "."]);
    await git(repoPath, ["commit", "-m", "initial"]);
    await git(repoPath, ["worktree", "add", "-b", "feature/archive", worktreePath, "main"]);

    await writeFile(path.join(worktreePath, "README.md"), "dirty readme\n", "utf8");
    await writeFile(path.join(worktreePath, "notes.txt"), "untracked note\n", "utf8");
    await mkdir(path.join(worktreePath, "node_modules"));
    await writeFile(path.join(worktreePath, "node_modules", "left-out.txt"), "ignored\n", "utf8");

    const service = new WorktreeArchiveService();
    for (const denyAtDispatch of [false, true]) {
      let removalAdmissions = 0;
      const beforeRemove = async () => {
        // Admission runs after the snapshot ref exists and can still refuse
        // the destructive dispatch after its awaited discovery settles.
        expect(await git(repoPath, ["for-each-ref", "--format=%(refname)", "refs/codex/snapshots/"])).not.toBe("");
        if (!denyAtDispatch) throw new Error("active shared checkout");
        return () => {
          removalAdmissions += 1;
          if (removalAdmissions === 2) throw new Error("ownership changed after admission");
        };
      };
      await expect(service.archive({ backend: "codex", threadId: "thread-1", worktreePath, repositoryPath: repoPath, beforeRemove }))
        .rejects.toThrow(denyAtDispatch ? "ownership changed" : "active shared checkout");
      expect(await pathExists(worktreePath)).toBe(true);
      expect(await readFile(path.join(worktreePath, "notes.txt"), "utf8")).toBe("untracked note\n");
    }
    const snapshot = await service.archive({
      backend: "codex",
      threadId: "thread-1",
      worktreePath,
      repositoryPath: repoPath,
      now: 1000,
    });

    expect(snapshot.state).toBe("archived");
    expect(snapshot.snapshotRef).toMatch(/^refs\/codex\/snapshots\//);
    expect(await pathExists(worktreePath)).toBe(false);
    expect(await git(repoPath, ["rev-parse", snapshot.snapshotRef])).toBe(
      snapshot.snapshotCommit,
    );
    expect(await git(repoPath, ["branch", "--list", "feature/archive"])).toContain(
      "feature/archive",
    );

    const restored = await service.restore({
      backend: "codex",
      threadId: "thread-1",
      worktreePath,
      repositoryPath: repoPath,
      snapshotRef: snapshot.snapshotRef,
      snapshotCommit: snapshot.snapshotCommit,
      snapshot,
      now: 2000,
    });

    expect(restored.state).toBe("restored");
    await expect(readFile(path.join(worktreePath, "README.md"), "utf8")).resolves.toBe(
      "dirty readme\n",
    );
    await expect(readFile(path.join(worktreePath, "notes.txt"), "utf8")).resolves.toBe(
      "untracked note\n",
    );
    expect(await pathExists(path.join(worktreePath, "node_modules", "left-out.txt"))).toBe(
      false,
    );
    expect(await git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  });

  it.each(["available", "occupied", "advanced"] as const)("restores Claude source HEAD and saved edits without moving an %s branch", async (branchState) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-restore-"));
    const repo = path.join(root, "repo");
    const checkout = path.join(root, "checkout");
    try {
      await mkdir(repo);
      await git(repo, ["init", "-b", "main"]);
      await git(repo, ["config", "user.name", "Fixture"]);
      await git(repo, ["config", "user.email", "fixture@example.invalid"]);
      await git(repo, ["config", "core.autocrlf", "false"]);
      await writeFile(path.join(repo, "file.txt"), "committed\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "fixture"]);
      await git(repo, ["worktree", "add", "-b", "owned", checkout]);
      const head = await git(checkout, ["rev-parse", "HEAD"]);
      await writeFile(path.join(checkout, "file.txt"), "saved edits\n");
      const service = new WorktreeArchiveService();
      const snapshot = await service.archive({ backend: "claude", threadId: "fixture", repositoryPath: repo, worktreePath: checkout });
      if (branchState === "occupied") await git(repo, ["worktree", "add", path.join(root, "other"), "owned"]);
      if (branchState === "advanced") {
        await git(repo, ["commit", "--allow-empty", "-m", "new commit"]);
        await git(repo, ["branch", "-f", "owned", "main"]);
      }
      const branchHead = await git(repo, ["rev-parse", "owned"]);
      const restored = await service.restore({ backend: "claude", threadId: "fixture", repositoryPath: repo, worktreePath: checkout,
        snapshotRef: snapshot.snapshotRef, snapshotCommit: snapshot.snapshotCommit, snapshot, restoreSourceCheckout: true });
      expect(await git(checkout, ["rev-parse", "HEAD"])).toBe(head);
      expect(await git(repo, ["rev-parse", "owned"])).toBe(branchHead);
      expect(await git(checkout, ["branch", "--show-current"])).toBe(branchState === "available" ? "owned" : "");
      expect(await readFile(path.join(checkout, "file.txt"), "utf8")).toBe("saved edits\n");
      expect(await git(checkout, ["status", "--porcelain"])).toBe("M file.txt");
      if (branchState !== "available") expect(restored.unavailableReason).toContain("detached");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // Oracle: a restore lands on its branch exactly when Git would allow it
  // without moving that branch; otherwise it is detached at the saved HEAD
  // and says why, naming the worktree that holds the branch.
  it.each(["codex", "claude"] as const)("records why a %s restore came back detached", async (backend) => {
    for (const branchState of ["available", "occupied", "advanced", "deleted"] as const) {
      const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-detached-restore-"));
      const repo = path.join(root, "repo");
      const checkout = path.join(root, "checkout");
      const other = path.join(root, "other");
      try {
        await mkdir(repo);
        await git(repo, ["init", "-b", "main"]);
        await git(repo, ["config", "user.name", "Fixture"]);
        await git(repo, ["config", "user.email", "fixture@example.invalid"]);
        await git(repo, ["config", "core.autocrlf", "false"]);
        await writeFile(path.join(repo, "file.txt"), "committed\n");
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "fixture"]);
        await git(repo, ["worktree", "add", "-b", "owned", checkout]);
        const head = await git(checkout, ["rev-parse", "HEAD"]);
        await writeFile(path.join(checkout, "file.txt"), "saved edits\n");
        const service = new WorktreeArchiveService();
        const snapshot = await service.archive({ backend, threadId: "fixture", repositoryPath: repo, worktreePath: checkout });
        if (branchState === "occupied") await git(repo, ["worktree", "add", other, "owned"]);
        if (branchState === "advanced") {
          await git(repo, ["commit", "--allow-empty", "-m", "new commit"]);
          await git(repo, ["branch", "-f", "owned", "main"]);
        }
        if (branchState === "deleted") await git(repo, ["branch", "-D", "owned"]);
        const restored = await service.restore({ backend, threadId: "fixture", repositoryPath: repo, worktreePath: checkout,
          snapshotRef: snapshot.snapshotRef, snapshotCommit: snapshot.snapshotCommit, snapshot,
          allowDetachedFallback: backend === "codex", restoreSourceCheckout: true });

        expect(await git(checkout, ["rev-parse", "HEAD"])).toBe(head);
        expect(await git(checkout, ["branch", "--show-current"])).toBe(branchState === "available" ? "owned" : "");
        expect(await readFile(path.join(checkout, "file.txt"), "utf8")).toBe("saved edits\n");
        const expected = branchState === "available" ? undefined
          : branchState === "occupied" ? { branch: "owned", head, reason: "in-use", checkedOutAt: await realpath(other) }
          : { branch: "owned", head, reason: branchState === "advanced" ? "moved" : "missing" };
        const actual = restored.detachedFrom?.checkedOutAt
          ? { ...restored.detachedFrom, checkedOutAt: await realpath(restored.detachedFrom.checkedOutAt) }
          : restored.detachedFrom;
        expect(actual, branchState).toEqual(expected);
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  });

  it("falls back to a detached repository HEAD when neither the snapshot nor the saved HEAD survives", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-fallback-restore-"));
    const repo = path.join(root, "repo");
    const checkout = path.join(root, "checkout");
    try {
      await mkdir(repo);
      await git(repo, ["init", "-b", "main"]);
      await git(repo, ["config", "user.name", "Fixture"]);
      await git(repo, ["config", "user.email", "fixture@example.invalid"]);
      await git(repo, ["config", "core.autocrlf", "false"]);
      await writeFile(path.join(repo, "file.txt"), "committed\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "fixture"]);
      const repoHead = await git(repo, ["rev-parse", "HEAD"]);
      const gone = "1".repeat(40);
      const service = new WorktreeArchiveService();
      const restored = await service.restore({ backend: "codex", threadId: "fixture", repositoryPath: repo, worktreePath: checkout,
        snapshotRef: "refs/pwragent/snapshots/gone", snapshotCommit: gone, allowDetachedFallback: true, restoreSourceCheckout: true,
        snapshot: { id: "s", backend: "codex", threadId: "fixture", worktreePath: checkout, repositoryPath: repo,
          snapshotRef: "refs/pwragent/snapshots/gone", snapshotCommit: gone, sourceBranch: "main", sourceHead: "2".repeat(40),
          createdAt: 1, state: "archived", ignoredFilesExcluded: true } });

      expect(await git(checkout, ["rev-parse", "HEAD"])).toBe(repoHead);
      expect(await git(checkout, ["branch", "--show-current"])).toBe("");
      expect(await git(checkout, ["status", "--porcelain"])).toBe("");
      expect(restored.unavailableReason).toContain("repository HEAD");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("resolves the primary repository when the repository path points at the worktree", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-worktree-archive-"));
    const repoPath = path.join(root, "repo");
    const worktreePath = path.join(root, "repo-feature");
    await mkdir(repoPath);
    await git(repoPath, ["init", "-b", "main"]);
    await git(repoPath, ["config", "user.email", "test@example.com"]);
    await git(repoPath, ["config", "user.name", "Test User"]);
    // Keep restored file content LF on all platforms; Windows git otherwise applies CRLF.
    await git(repoPath, ["config", "core.autocrlf", "false"]);
    await git(repoPath, ["config", "core.eol", "lf"]);
    await writeFile(path.join(repoPath, "README.md"), "base\n", "utf8");
    await git(repoPath, ["add", "."]);
    await git(repoPath, ["commit", "-m", "initial"]);
    await git(repoPath, ["worktree", "add", "--detach", worktreePath, "main"]);

    const service = new WorktreeArchiveService();
    const snapshot = await service.archive({
      backend: "codex",
      threadId: "thread-1",
      repositoryPath: worktreePath,
      worktreePath,
      now: 1000,
    });

    expect(snapshot.repositoryPath).toBe(await realpath(repoPath));
    expect(await pathExists(worktreePath)).toBe(false);
  });

  it("restores a detached worktree from the retained snapshot commit when the snapshot ref is missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-worktree-archive-"));
    const repoPath = path.join(root, "repo");
    const worktreePath = path.join(root, "repo-feature");
    await mkdir(repoPath);
    await git(repoPath, ["init", "-b", "main"]);
    await git(repoPath, ["config", "user.email", "test@example.com"]);
    await git(repoPath, ["config", "user.name", "Test User"]);
    // Keep restored file content LF on all platforms; Windows git otherwise applies CRLF.
    await git(repoPath, ["config", "core.autocrlf", "false"]);
    await git(repoPath, ["config", "core.eol", "lf"]);
    await writeFile(path.join(repoPath, "README.md"), "base\n", "utf8");
    await git(repoPath, ["add", "."]);
    await git(repoPath, ["commit", "-m", "initial"]);
    await git(repoPath, ["worktree", "add", "-b", "feature/archive", worktreePath, "main"]);
    await writeFile(path.join(worktreePath, "README.md"), "snapshot contents\n", "utf8");

    const service = new WorktreeArchiveService();
    const snapshot = await service.archive({
      backend: "codex",
      threadId: "thread-1",
      worktreePath,
      repositoryPath: repoPath,
      now: 1000,
    });
    await git(repoPath, ["update-ref", "-d", snapshot.snapshotRef]);

    const restored = await service.restore({
      backend: "codex",
      threadId: "thread-1",
      worktreePath,
      repositoryPath: repoPath,
      snapshotRef: snapshot.snapshotRef,
      snapshotCommit: snapshot.snapshotCommit,
      snapshot,
      allowDetachedFallback: true,
      now: 2000,
    });

    expect(restored.state).toBe("restored");
    expect(restored.snapshotCommit).toBe(snapshot.snapshotCommit);
    expect(restored.unavailableReason).toContain("retained snapshot commit");
    await expect(readFile(path.join(worktreePath, "README.md"), "utf8")).resolves.toBe(
      "snapshot contents\n",
    );
    expect(await git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  });

  it("restores a detached worktree from an existing branch when no archive snapshot exists", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-worktree-archive-"));
    const repoPath = path.join(root, "repo");
    const worktreePath = path.join(root, "restored-worktree");
    await mkdir(repoPath);
    await git(repoPath, ["init", "-b", "main"]);
    await git(repoPath, ["config", "user.email", "test@example.com"]);
    await git(repoPath, ["config", "user.name", "Test User"]);
    // Keep restored file content LF on all platforms; Windows git otherwise applies CRLF.
    await git(repoPath, ["config", "core.autocrlf", "false"]);
    await git(repoPath, ["config", "core.eol", "lf"]);
    await writeFile(path.join(repoPath, "README.md"), "base\n", "utf8");
    await git(repoPath, ["add", "."]);
    await git(repoPath, ["commit", "-m", "initial"]);
    await git(repoPath, ["switch", "-c", "fix/float-over-hitbox"]);
    await writeFile(path.join(repoPath, "README.md"), "branch work\n", "utf8");
    await git(repoPath, ["commit", "-am", "branch work"]);
    const branchCommit = await git(repoPath, ["rev-parse", "fix/float-over-hitbox"]);

    const service = new WorktreeArchiveService();
    const restored = await service.restoreDetached({
      backend: "codex",
      threadId: "thread-1",
      worktreePath,
      repositoryPath: repoPath,
      restoreRef: "fix/float-over-hitbox",
      now: 2000,
    });

    expect(restored.state).toBe("restored");
    expect(restored.snapshotRef).toBe("fix/float-over-hitbox");
    expect(restored.snapshotCommit).toBe(branchCommit);
    await expect(readFile(path.join(worktreePath, "README.md"), "utf8")).resolves.toBe(
      "branch work\n",
    );
    expect(await git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  });

  it("keeps the checkout and its files if the recovery ref cannot be written", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-snapshot-failure-"));
    const repoPath = path.join(root, "repo");
    const worktreePath = path.join(root, "worktree");
    try {
      await mkdir(repoPath);
      await git(repoPath, ["init", "-b", "main"]);
      await git(repoPath, ["config", "user.email", "test@example.com"]);
      await git(repoPath, ["config", "user.name", "Test User"]);
      await writeFile(path.join(repoPath, "file.txt"), "base\n");
      await git(repoPath, ["add", "."]);
      await git(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
      await git(repoPath, ["worktree", "add", "-b", "local-work", worktreePath]);
      await writeFile(path.join(worktreePath, "file.txt"), "local changes\n");
      await mkdir(path.join(repoPath, ".git", "refs", "codex"));
      await writeFile(path.join(repoPath, ".git", "refs", "codex", "snapshots"), "blocked namespace");
      await expect(new WorktreeArchiveService().archive({ backend: "codex", threadId: "test", worktreePath, repositoryPath: repoPath })).rejects.toThrow();
      expect(await pathExists(worktreePath)).toBe(true);
      expect(await readFile(path.join(worktreePath, "file.txt"), "utf8")).toBe("local changes\n");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("expires only the recorded recovery ref and preserves branches and newer snapshots", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-snapshot-expiry-"));
    const worktreePath = path.join(root, "worktree");
    const repoPath = path.join(root, "repo");
    try {
      await mkdir(repoPath);
      await git(repoPath, ["init", "-b", "main"]);
      await git(repoPath, ["config", "user.email", "test@example.com"]);
      await git(repoPath, ["config", "user.name", "Test User"]);
      await writeFile(path.join(repoPath, "file.txt"), "base\n");
      await git(repoPath, ["add", "."]);
      await git(repoPath, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
      await git(repoPath, ["worktree", "add", "-b", "local-work", worktreePath]);
      const service = new WorktreeArchiveService();
      const snapshot = await service.archive({ backend: "codex", threadId: "test", worktreePath, repositoryPath: repoPath });
      await service.deleteSnapshot(snapshot);
      await expect(git(repoPath, ["rev-parse", "--verify", snapshot.snapshotRef])).rejects.toThrow();
      await service.deleteSnapshot(snapshot);
      await service.deleteSnapshot({ ...snapshot, snapshotRef: "refs/heads/local-work" });
      expect(await git(repoPath, ["branch", "--list", "local-work"])).toContain("local-work");
      await writeFile(path.join(repoPath, "file.txt"), "newer\n");
      await git(repoPath, ["-c", "commit.gpgsign=false", "commit", "-am", "newer"]);
      const newer = await git(repoPath, ["rev-parse", "HEAD"]);
      await git(repoPath, ["update-ref", snapshot.snapshotRef, newer]);
      await service.deleteSnapshot(snapshot);
      expect(await git(repoPath, ["rev-parse", snapshot.snapshotRef])).toBe(newer);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

});
