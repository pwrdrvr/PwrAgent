import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as gitExecutable from "../app-server/git-executable";
import { HIBERNATION_WORKSPACE_KEEP_REASONS, inspectHibernationWorkspace } from "../app-server/checkout-hibernation-workspace";
import { missingWorktreeRepository, SnapshotTreeMismatchError, WorktreeArchiveService } from "../app-server/worktree-archive-service";
import { inspectRegisterableWorktree } from "../app-server/worktree-maintenance-registration";
import { inspectMaintenanceWorkspace } from "../app-server/thread-maintenance-workspace";

const execute = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function rawGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execute("git", [
    "-C", cwd,
    "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false",
    ...args,
  ]);
  return stdout.trim();
}

async function createRepo() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-hibernation-git-budget-")));
  roots.push(root);
  const repo = path.join(root, "repo");
  await mkdir(repo);
  await rawGit(repo, ["init", "--template=", "-b", "main"]);
  await writeFile(path.join(repo, "file.txt"), "base\n");
  await rawGit(repo, ["add", "file.txt"]);
  await rawGit(repo, ["commit", "-m", "initial"]);
  return { root, repo };
}

async function replaceGitfile(checkout: string, contents: string): Promise<void> {
  const marker = path.join(checkout, ".git");
  await unlink(marker); // Git for Windows marks it hidden, which prevents overwriting it.
  await writeFile(marker, contents);
}

describe("checkout hibernation Git read budgets and real-Git oracles", () => {
  it("keeps a checkout without probing Git while its repository is away and inspects it again when it returns", async () => {
    const { root, repo } = await createRepo();
    const checkout = path.join(root, "checkout");
    await rawGit(repo, ["worktree", "add", "--detach", checkout]);
    const pointer = await readFile(path.join(checkout, ".git"), "utf8");
    await replaceGitfile(checkout, pointer + "\r\n\n");
    expect(await rawGit(checkout, ["rev-parse", "HEAD"])).toBe(await rawGit(repo, ["rev-parse", "HEAD"]));
    const options = { signal: new AbortController().signal, limitBytes: 1024, removeRebuildableOutput: true };
    const note = path.join(checkout, "notes.txt");
    await writeFile(note, "pending work\n");
    const spy = vi.spyOn(gitExecutable, "runGitCommand");
    const away = path.join(root, "moved-repository");
    await rename(repo, away);
    expect(await inspectHibernationWorkspace(checkout, options)).toEqual({ keep: "Repository no longer exists" });
    expect(spy).not.toHaveBeenCalled();
    expect(await readFile(note, "utf8")).toBe("pending work\n");
    await expect(inspectMaintenanceWorkspace(checkout, { ...options, rebuildableOutputIsClean: true }))
      .rejects.toMatchObject({ code: 128, cmd: expect.stringContaining("rev-parse") });
    await rename(away, repo);
    expect(await inspectHibernationWorkspace(checkout, options)).toEqual({ files: 1, bytes: 13 });
  });

  it("reports a broken worktree registration under a live repository", async () => {
    const { root, repo } = await createRepo();
    const checkout = path.join(root, "checkout");
    await rawGit(repo, ["worktree", "add", "--detach", checkout]);
    const admin = await rawGit(checkout, ["rev-parse", "--absolute-git-dir"]);
    await replaceGitfile(checkout, `gitdir: ${path.dirname(admin)}/./${path.basename(admin)}/.\n`);
    expect(await rawGit(checkout, ["rev-parse", "HEAD"])).toBe(await rawGit(repo, ["rev-parse", "HEAD"]));
    await rename(admin, path.join(root, "moved-registration"));
    const options = { signal: new AbortController().signal, limitBytes: 1024, removeRebuildableOutput: true };
    const spy = vi.spyOn(gitExecutable, "runGitCommand");
    await expect(inspectHibernationWorkspace(checkout, options))
      .rejects.toMatchObject({ code: 128, cmd: expect.stringContaining("rev-parse") });
    expect(spy).toHaveBeenCalledTimes(1);
    // A gitdir line embedded in a malformed file proves nothing about the repository.
    await replaceGitfile(checkout, `invalid\ngitdir: ${path.join(root, "gone")}\n`);
    await expect(inspectHibernationWorkspace(checkout, options))
      .rejects.toMatchObject({ code: 128, cmd: expect.stringContaining("rev-parse") });
  });

  it("keeps a checkout off the orphan list when only an alias to its registration disappears", async () => {
    const { root, repo } = await createRepo();
    const checkout = path.join(root, "checkout");
    await rawGit(repo, ["worktree", "add", "--detach", checkout]);
    const admin = await rawGit(checkout, ["rev-parse", "--absolute-git-dir"]);
    // The registration's commondir is "../..". Keep it valid even when
    // Windows resolves the parent components before following the junction.
    const alias = path.join(repo, ".git", "registrations");
    await symlink(path.dirname(admin), alias, "junction");
    const target = path.relative(checkout, path.join(alias, path.basename(admin))).split(path.sep).join("/");
    await replaceGitfile(checkout, `gitdir: ${target}\n`);
    const head = await rawGit(repo, ["rev-parse", "HEAD"]);
    expect(await rawGit(checkout, ["rev-parse", "HEAD"])).toBe(head);
    await rename(alias, path.join(root, "moved-alias"));
    expect(await rawGit(repo, ["rev-parse", "HEAD"])).toBe(head);
    await expect(rawGit(checkout, ["rev-parse", "HEAD"])).rejects.toMatchObject({ code: 128 });
    expect(await missingWorktreeRepository(checkout)).toBeUndefined();
    await rename(path.join(root, "moved-alias"), alias);
    expect(await rawGit(checkout, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("inspectRegisterableWorktree uses one rev-parse and zero worktree-list calls as sibling worktrees grow", async () => {
    const { root, repo } = await createRepo();
    const checkouts: string[] = [];
    const spy = vi.spyOn(gitExecutable, "runGitCommand");

    for (const targetCount of [2, 4, 8]) {
      while (checkouts.length < targetCount) {
        const wt = path.join(root, `wt-${checkouts.length}`);
        await rawGit(repo, ["worktree", "add", "--detach", wt]);
        checkouts.push(wt);
      }
      spy.mockClear();
      const identity = await inspectRegisterableWorktree(checkouts[checkouts.length - 1]!);
      expect(identity.worktreePath).toBe(checkouts[checkouts.length - 1]!);
      const calls = spy.mock.calls.map(([, args]) => args);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toBe("rev-parse");
      expect(calls.filter(([cmd]) => cmd === "worktree")).toHaveLength(0);
    }
  });

  it("inspectRegisterableWorktree agrees with git worktree list on forged admin dirs, separate git-dir, and broken admin entries", async () => {
    const { root, repo } = await createRepo();
    const linked = path.join(root, "linked");
    await rawGit(repo, ["worktree", "add", "--detach", linked]);

    // Forged admin directory outside <common>/worktrees with valid commondir,
    // HEAD, and gitdir backlink: rev-parse succeeds with gitDirectory !== commonDirectory,
    // so only the O(1) <common>/worktrees parent check rejects it like git worktree list.
    const forgedCheckout = path.join(root, "forged-checkout");
    const forgedAdmin = path.join(root, "forged-admin");
    await mkdir(forgedCheckout);
    await mkdir(forgedAdmin);
    const repoCommon = await rawGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const headOid = await rawGit(repo, ["rev-parse", "HEAD"]);
    await writeFile(path.join(forgedCheckout, ".git"), `gitdir: ${forgedAdmin}\n`);
    await writeFile(path.join(forgedAdmin, "HEAD"), `${headOid}\n`);
    await writeFile(path.join(forgedAdmin, "commondir"), `${repoCommon}\n`);
    await writeFile(path.join(forgedAdmin, "gitdir"), `${path.join(forgedCheckout, ".git")}\n`);
    const forgedProbe = (await rawGit(forgedCheckout, [
      "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir",
    ])).split(/\r?\n/);
    expect(await realpath(forgedProbe[1]!)).not.toBe(await realpath(forgedProbe[2]!));
    expect(await rawGit(repo, ["worktree", "list", "--porcelain"])).not.toContain(forgedCheckout);
    await expect(inspectRegisterableWorktree(forgedCheckout)).rejects.toThrow("Git does not list this linked checkout.");

    // Separate --git-dir is a primary checkout (gitDirectory === commonDirectory).
    const separate = path.join(root, "separate");
    const separateGitDir = path.join(root, "separate-git");
    await mkdir(separate);
    await rawGit(separate, ["init", "--template=", "--separate-git-dir", separateGitDir]);
    await writeFile(path.join(separateGitDir, "gitdir"), `${path.join(separate, ".git")}\n`);
    await expect(inspectRegisterableWorktree(separate)).rejects.toThrow("Main checkouts cannot be registered for worktree cleanup.");

    // Missing HEAD in the worktree admin directory breaks registration.
    const adminDir = await rawGit(linked, ["rev-parse", "--absolute-git-dir"]);
    await unlink(path.join(adminDir, "HEAD"));
    await expect(inspectRegisterableWorktree(linked)).rejects.toThrow();
  });

  it("inspectHibernationWorkspace bounds Git spawns and skips stash list when no stashes exist", async () => {
    const { root, repo } = await createRepo();
    const worktree = path.join(root, "wt");
    await rawGit(repo, ["worktree", "add", "-b", "feature", worktree]);

    const spy = vi.spyOn(gitExecutable, "runGitCommand");
    const inspected = await inspectHibernationWorkspace(worktree, {
      signal: new AbortController().signal,
      limitBytes: 10 * 1024 * 1024,
      removeRebuildableOutput: true,
    });
    expect(inspected).toEqual({ files: 0, bytes: 0 });
    const calls = spy.mock.calls.map(([, args]) => args);
    expect(calls.length).toBeLessThanOrEqual(6);
    expect(calls.filter(([cmd]) => cmd === "rev-parse")).toHaveLength(1);
    expect(calls.filter(([cmd]) => cmd === "symbolic-ref")).toHaveLength(0);
    expect(calls.filter(([cmd]) => cmd === "stash")).toHaveLength(0);
  });

  it("inspectHibernationWorkspace preserves stash ownership for named, detached, other, and '(detached)' branches", async () => {
    const { root, repo } = await createRepo();
    const other = path.join(root, "other");
    const target = path.join(root, "target");
    await rawGit(repo, ["worktree", "add", "-b", "other-branch", other]);
    await rawGit(repo, ["worktree", "add", "-b", "target-branch", target]);

    // Make a commit on other-branch and stash there so the stash belongs only to other-branch.
    await writeFile(path.join(other, "other.txt"), "1\n");
    await rawGit(other, ["add", "other.txt"]);
    await rawGit(other, ["commit", "-m", "other commit"]);
    await writeFile(path.join(other, "other.txt"), "2\n");
    await rawGit(other, ["stash", "push", "-m", "other-work"]);

    const opts = { signal: new AbortController().signal, limitBytes: 10 * 1024 * 1024, removeRebuildableOutput: true };
    // Stash belongs to other-branch, so target-branch is still eligible.
    expect(await inspectHibernationWorkspace(target, opts)).toEqual({ files: 0, bytes: 0 });
    // other-branch itself is kept because of its stash.
    expect(await inspectHibernationWorkspace(other, opts)).toEqual({ keep: HIBERNATION_WORKSPACE_KEEP_REASONS.stash });

    // Detached HEAD on the commit where a stash was created is kept.
    const detached = path.join(root, "detached");
    await rawGit(repo, ["worktree", "add", "--detach", detached, "HEAD"]);
    await writeFile(path.join(detached, "file.txt"), "detached edit\n");
    await rawGit(detached, ["stash", "push", "-m", "detached-work"]);
    expect(await inspectHibernationWorkspace(detached, opts)).toEqual({ keep: HIBERNATION_WORKSPACE_KEEP_REASONS.stash });

    // A branch literally named "(detached)" is distinguished from a detached HEAD.
    const literal = path.join(root, "literal-detached");
    await rawGit(repo, ["worktree", "add", "-b", "(detached)", literal]);
    await writeFile(path.join(literal, "lit.txt"), "1\n");
    await rawGit(literal, ["add", "lit.txt"]);
    await rawGit(literal, ["commit", "-m", "lit"]);
    await writeFile(path.join(literal, "lit.txt"), "2\n");
    await rawGit(literal, ["stash", "push", "-m", "literal-branch-work"]);
    await writeFile(path.join(literal, "lit.txt"), "3\n");
    await rawGit(literal, ["add", "lit.txt"]);
    await rawGit(literal, ["commit", "-m", "lit2"]);
    // Now HEAD moved past the stash parent, so ONLY matching branch name "(detached)" catches it!
    expect(await inspectHibernationWorkspace(literal, opts)).toEqual({ keep: HIBERNATION_WORKSPACE_KEEP_REASONS.stash });
  });

  it("inspectHibernationWorkspace preserves unborn HEAD classification for primary vs linked checkouts", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-hibernation-unborn-")));
    roots.push(root);
    const unbornPrimary = path.join(root, "primary");
    await mkdir(unbornPrimary);
    await rawGit(unbornPrimary, ["init", "--template=", "-b", "main"]);
    const opts = { signal: new AbortController().signal, limitBytes: 10 * 1024 * 1024, removeRebuildableOutput: true };
    expect(await inspectHibernationWorkspace(unbornPrimary, opts)).toEqual({ keep: HIBERNATION_WORKSPACE_KEEP_REASONS.primary });

    // Linked orphan worktree with unborn HEAD -> "No commits yet".
    const { repo } = await createRepo();
    const orphan = path.join(root, "orphan");
    await rawGit(repo, ["worktree", "add", "--orphan", "-b", "orphan-branch", orphan]);
    expect(await inspectHibernationWorkspace(orphan, opts)).toEqual({ keep: "No commits yet" });
  });

  it("WorktreeArchiveService.hibernate eliminates duplicate rev-parse and symbolic-ref while keeping Check 6 and HEAD rechecks", async () => {
    const { root, repo } = await createRepo();
    const worktree = path.join(root, "wt-hibernate");
    await rawGit(repo, ["worktree", "add", "-b", "owned", worktree]);
    await writeFile(path.join(worktree, "edit.txt"), "unsaved\n");

    const service = new WorktreeArchiveService();
    const spy = vi.spyOn(gitExecutable, "runGitCommand");

    const snapshot = await service.hibernate({
      backend: "codex",
      threadId: "t-budget",
      worktreePath: worktree,
      repositoryPath: repo,
      capSnapshotBytes: 10 * 1024 * 1024,
      beforeRemove: async () => () => {},
    });
    expect(snapshot.state).toBe("hibernated");
    expect(snapshot.sourceBranch).toBe("owned");

    const calls = spy.mock.calls.map(([, args]) => args);
    // Only: (1) commonDir on repoAnchor, (2) combined worktree probe, (3) pre-removal HEAD recheck in removeCheckout.
    expect(calls.filter(([cmd]) => cmd === "rev-parse")).toHaveLength(3);
    expect(calls.filter(([cmd]) => cmd === "symbolic-ref")).toHaveLength(0);
    expect(calls.filter((args) => args.some((a) => a.endsWith("^{tree}") && args[0] === "rev-parse" && args.length === 2))).toHaveLength(0);

    // Detached HEAD must hit the same combined rev-parse fast path without fallback spawns.
    const wtDetached = path.join(root, "wt-detached-hibernate");
    await rawGit(repo, ["worktree", "add", "--detach", wtDetached]);
    await writeFile(path.join(wtDetached, "detached.txt"), "unsaved\n");
    spy.mockClear();
    const detachedSnapshot = await service.hibernate({
      backend: "codex",
      threadId: "t-detached-budget",
      worktreePath: wtDetached,
      repositoryPath: repo,
      capSnapshotBytes: 10 * 1024 * 1024,
      beforeRemove: async () => () => {},
    });
    expect(detachedSnapshot.state).toBe("hibernated");
    expect(detachedSnapshot.sourceBranch).toBeUndefined();
    const detachedCalls = spy.mock.calls.map(([, args]) => args);
    expect(detachedCalls.filter(([cmd]) => cmd === "rev-parse")).toHaveLength(3);
    expect(detachedCalls.filter(([cmd]) => cmd === "symbolic-ref")).toHaveLength(0);
    expect(detachedCalls.filter((args) => args.some((a) => a.endsWith("^{tree}") && args[0] === "rev-parse" && args.length === 2))).toHaveLength(0);

    // Check 6 still catches a working-tree change between snapshot and removal.
    const wtDrift = path.join(root, "wt-drift");
    await rawGit(repo, ["worktree", "add", "-b", "drift", wtDrift]);
    await writeFile(path.join(wtDrift, "edit.txt"), "v1\n");
    await expect(service.hibernate({
      backend: "codex",
      threadId: "t-drift",
      worktreePath: wtDrift,
      repositoryPath: repo,
      capSnapshotBytes: 10 * 1024 * 1024,
      beforeRemove: async () => {
        await writeFile(path.join(wtDrift, "edit.txt"), "v2\n");
        return () => {};
      },
    })).rejects.toThrow(SnapshotTreeMismatchError);

    // Pre-removal HEAD recheck inside removeCheckout still catches HEAD movement.
    spy.mockRestore();
    const wtHead = path.join(root, "wt-head");
    await rawGit(repo, ["worktree", "add", "-b", "head-move", wtHead]);
    const realRunGit = gitExecutable.runGitCommand;
    let moved = false;
    vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (cwd, args, options) => {
      if (!moved && args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "HEAD") {
        moved = true;
        await rawGit(wtHead, ["commit", "--allow-empty", "-m", "late commit"]);
      }
      return await realRunGit(cwd, args, options);
    });
    await expect(service.hibernate({
      backend: "codex",
      threadId: "t-head",
      worktreePath: wtHead,
      repositoryPath: repo,
      capSnapshotBytes: 10 * 1024 * 1024,
      beforeRemove: async () => () => {},
    })).rejects.toThrow("Worktree HEAD changed during snapshot preparation");
  });
});
