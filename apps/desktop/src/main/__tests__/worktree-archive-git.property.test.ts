import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import * as gitBoundary from "../app-server/git-executable";
import { WorktreeArchiveService } from "../app-server/worktree-archive-service";
import { ArchiveDependencyTrash } from "../app-server/archive-dependency-trash";
import { PWRAGENT_WORKTREE_LOCK_REASON } from "../app-server/worktree-volume-lock";
import type { CheckoutIdentity } from "../app-server/worktree-maintenance-registration";
import { registerWorktreeTerminalOwner } from "../terminal/worktree-terminals";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [
    "-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false",
    "-C", cwd, ...args,
  ]);
  return stdout.trim();
}

async function repository(root: string): Promise<string> {
  const repo = path.join(root, "repo");
  await mkdir(repo);
  await git(repo, "init", "-b", "main");
  await git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-m", "initial");
  return repo;
}

it.each(["ignored", "tracked", "case-alias", "revoked", "late-lock", "lock-after-parking", "replaced-checkout", "missing-gitfile", "retargeted-gitdir"] as const)(
  "parks dependencies at Git dispatch only after an admitted snapshot (%s)", async (scenario) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-archive-dependencies-")));
    let boundary: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const repo = await repository(root);
      await writeFile(path.join(repo, ".gitignore"), "node_modules/\n");
      await git(repo, "add", ".gitignore");
      await git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "ignore dependencies");
      const checkout = path.join(root, "checkout");
      await git(repo, "worktree", "add", "--detach", checkout);
      const gitDirectory = await git(checkout, "rev-parse", "--absolute-git-dir");
      const gitAlias = path.join(root, "git-alias");
      const unrelatedGitDirectory = path.join(root, "other-gitdir");
      const linkType = process.platform === "win32" ? "junction" : "dir";
      if (scenario === "retargeted-gitdir") {
        await mkdir(unrelatedGitDirectory);
        await symlink(gitDirectory, gitAlias, linkType);
        // Git for Windows hides the .git pointer. Replace it so writeFile
        // can create the fixture on every platform.
        await rm(path.join(checkout, ".git"), { force: true });
        await writeFile(path.join(checkout, ".git"), `gitdir: ${gitAlias.replaceAll("\\", "/")}\n`);
      }
      const deps = path.join(checkout, scenario === "case-alias" ? "Node_Modules" : "node_modules");
      await mkdir(deps);
      await writeFile(path.join(deps, "dependency.js"), "cached");
      if (scenario === "tracked" || scenario === "case-alias") {
        await git(checkout, "add", "-f", `${path.basename(deps)}/dependency.js`);
        await git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "track dependency");
        await writeFile(path.join(deps, "dependency.js"), "tracked edit");
      }
      await writeFile(path.join(checkout, "preserved.txt"), "snapshot me");
      const trashRoot = path.join(root, "trash");
      const trash = new ArchiveDependencyTrash(trashRoot, async () => "0123456789abcdef");
      const service = new WorktreeArchiveService({ dependencyTrash: trash });
      let revoked = false;
      let dependenciesAtSpawn: boolean | undefined;
      const runGit = gitBoundary.runGitCommand;
      boundary = vi.spyOn(gitBoundary, "runGitCommand").mockImplementation(async (cwd, args, options) => {
        if (args[0] !== "worktree" || args[1] !== "remove") return await runGit(cwd, args, options);
        return await runGit(cwd, args, { ...options, beforeSpawn: (executable, env) => {
          if (scenario === "revoked") revoked = true;
          if (scenario === "late-lock") writeFileSync(path.join(gitDirectory, "locked"), "fixture lock\n");
          if (scenario === "replaced-checkout") {
            renameSync(checkout, path.join(root, "original-checkout"));
            mkdirSync(deps, { recursive: true });
            writeFileSync(path.join(deps, "dependency.js"), "replacement directory");
          }
          if (scenario === "missing-gitfile") renameSync(path.join(checkout, ".git"), path.join(root, "original-gitfile"));
          if (scenario === "retargeted-gitdir") {
            renameSync(gitAlias, path.join(root, "original-git-alias"));
            symlinkSync(unrelatedGitDirectory, gitAlias, linkType);
          }
          options?.beforeSpawn?.(executable, env);
          if (scenario === "lock-after-parking") writeFileSync(path.join(gitDirectory, "locked"), "fixture lock\n");
          dependenciesAtSpawn = existsSync(deps);
        } });
      });
      const archive = service.archive({
        backend: "codex", threadId: "deferred", repositoryPath: repo, worktreePath: checkout, deferIgnoredDependencies: true,
        beforeRemove: async () => {
          const ref = await git(repo, "for-each-ref", "--format=%(refname)", "refs/codex/snapshots/");
          expect(await git(repo, "show", `${ref}:preserved.txt`)).toBe("snapshot me");
          return () => { if (revoked) throw new Error("Removal admission revoked"); };
        },
      });
      if (scenario === "revoked" || scenario === "late-lock" || scenario === "lock-after-parking") {
        await expect(archive).rejects.toThrow(scenario === "revoked" ? "Removal admission revoked" : /locked/i);
        await trash.purgeWhenIdle(() => true);
        expect(await readFile(path.join(deps, "dependency.js"), "utf8")).toBe("cached");
        expect(await git(repo, "worktree", "list", "--porcelain")).toContain("checkout");
      } else if (scenario === "replaced-checkout" || scenario === "missing-gitfile" || scenario === "retargeted-gitdir") {
        // Changing the checkout after admission does not authorize moving
        // its dependencies before Git can refuse the stale registration.
        await expect(archive).rejects.toThrow();
        expect(await readFile(path.join(deps, "dependency.js"), "utf8")).toBe(
          scenario === "replaced-checkout" ? "replacement directory" : "cached",
        );
      } else {
        const snapshot = await archive;
        expect(dependenciesAtSpawn).toBe(scenario === "tracked" || scenario === "case-alias");
        expect(existsSync(checkout)).toBe(false);
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(`worktree ${checkout.replaceAll("\\", "/")}\n`);
        if (scenario === "tracked" || scenario === "case-alias") {
          expect(await git(repo, "show", `${snapshot.snapshotRef}:${path.basename(deps)}/dependency.js`)).toBe("tracked edit");
        }
      }
    } finally {
      boundary?.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([true, false])("keeps retries bound to the verified Git checkout (retargeted: %s)", async (retargeted) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-archive-retry-")));
  try {
    const repo = await repository(root);
    const original = path.join(root, "original");
    const other = path.join(root, "other");
    await git(repo, "worktree", "add", "--detach", original);
    await git(repo, "worktree", "add", "--detach", other);
    const alias = path.join(root, "alias");
    const aliasType = process.platform === "win32" ? "junction" : "dir";
    await symlink(original, alias, aliasType);
    const list = () => git(repo, "worktree", "list", "--porcelain", "-z");
    const registered = await list();
    const service = new WorktreeArchiveService();
    const request = { backend: "codex" as const, threadId: "retry", repositoryPath: repo, worktreePath: alias };
    let expectedCheckout: CheckoutIdentity | undefined;
    await expect(service.archive({
      ...request,
      onCheckoutVerified: (identity) => { expectedCheckout = identity; },
      beforeRemove: async () => {
        if (retargeted) {
          await rm(alias);
          await symlink(other, alias, aliasType);
        }
        return () => { throw new Error("Admission invalidated"); };
      },
    })).rejects.toThrow("Admission invalidated");
    expect(expectedCheckout?.worktreePath).toBe(original);
    const retry = service.archive({ ...request, expectedCheckout });
    if (retargeted) {
      await expect(retry).rejects.toThrow("Git checkout changed");
      expect(await list()).toBe(registered);
    } else {
      await retry;
      const remaining = await list();
      expect(remaining).not.toContain(`worktree ${original.replaceAll("\\", "/")}\0`);
      expect(remaining).toContain(`worktree ${other.replaceAll("\\", "/")}\0`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The Git boundary is measured, not replaced: every snapshot and removal runs
// against the owning Git repository. Archive-all must not read sibling entries
// for each checkout. Drain the small fleet on every platform. On POSIX,
// measure consecutive archives while roughly 200 siblings remain registered.
async function checkArchiveGitBudget(count: number, archiveCount: number): Promise<void> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-archive-git-fleet-")));
  let boundary: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const repo = await repository(root);
    const checkouts = Array.from({ length: count }, (_, i) => path.join(root, `checkout-${i}`));
    for (const checkout of checkouts) await git(repo, "worktree", "add", "--detach", checkout);
    const sortPaths = (paths: string[]) => paths.map((entry) =>
      entry.replaceAll("\\", "/").replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
    ).sort();
    const registeredPaths = async () => (await git(repo, "worktree", "list", "--porcelain", "-z"))
      .split("\0")
      .filter((entry) => entry.startsWith("worktree "))
      .map((entry) => entry.slice("worktree ".length));
    const expectRegistered = async (paths: string[]) =>
      expect(sortPaths(await registeredPaths())).toEqual(sortPaths([repo, ...paths]));
    await expectRegistered(checkouts);

    const measurements = { listings: 0, outputLines: 0, removals: 0 };
    const runGit = gitBoundary.runGitCommand;
    boundary = vi.spyOn(gitBoundary, "runGitCommand").mockImplementation(async (cwd, args, options) => {
      const result = await runGit(cwd, args, options);
      const lines = result.stdout.split("\n").length - 1;
      measurements.outputLines += lines;
      if (args[0] === "worktree" && args[1] === "list") {
        measurements.listings++;
      }
      if (args[0] === "worktree" && args[1] === "remove") measurements.removals++;
      return result;
    });
    const service = new WorktreeArchiveService();
    for (const [i, checkout] of checkouts.slice(0, archiveCount).entries()) {
      measurements.listings = 0;
      measurements.outputLines = 0;
      measurements.removals = 0;
      const snapshot = await service.archive({ backend: "codex", threadId: `fleet-${i}`, repositoryPath: repo, worktreePath: checkout });
      expect(snapshot.sourceHead).toMatch(/^[0-9a-f]{40,64}$/);
      expect(measurements.removals).toBe(1);
      expect(measurements.listings, JSON.stringify(measurements)).toBe(0);
      expect(measurements.outputLines).toBeLessThanOrEqual(8);
    }
    boundary.mockRestore();
    await expectRegistered(checkouts.slice(archiveCount));
    expect((await git(repo, "for-each-ref", "--format=%(refname)", "refs/codex/snapshots/")).split("\n")).toHaveLength(archiveCount);
  } finally {
    boundary?.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}

it("bounds archive-all Git output for a small fleet on every platform", async () => {
  await checkArchiveGitBudget(3, 3);
});

it.each([false, true].flatMap(dirty => [false, true].map(attached => ({ dirty, attached }))))(
  "creates no archive branches or empty-change commits (dirty=$dirty, attached=$attached)",
  async ({ dirty, attached }) => {
    const text = "snapshot bytes";
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-clean-archive-git-")));
    try {
      const repo = await repository(root);
      await writeFile(path.join(repo, ".gitignore"), "cache.log\n");
      await git(repo, "add", ".gitignore");
      await git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "ignore cache");
      const checkout = path.join(root, "checkout");
      await git(repo, "worktree", "add", ...(attached ? ["-b", "existing-work"] : ["--detach"]), checkout);
      const head = await git(checkout, "rev-parse", "HEAD");
      const branches = await git(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/");
      await writeFile(path.join(checkout, "cache.log"), "ignored content");
      if (dirty) await writeFile(path.join(checkout, "change.txt"), `change ${text}`);
      const snapshot = await new WorktreeArchiveService().archive({ backend: "codex", threadId: "clean-oracle", repositoryPath: repo, worktreePath: checkout });
      expect(await git(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/")).toBe(branches);
      if (dirty) {
        expect(snapshot.snapshotCommit).not.toBe(head);
        expect(await git(repo, "show", `${snapshot.snapshotRef}:change.txt`)).toBe(`change ${text}`.trim());
      } else {
        expect(snapshot.snapshotCommit).toBe(head);
        expect(await git(repo, "rev-parse", snapshot.snapshotRef)).toBe(head);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  },
  60_000,
);

it("serializes deletes by Git common directory while independent repositories proceed together", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-parallel-archive-git-")));
  let boundary: ReturnType<typeof vi.spyOn> | undefined;
  let releasePrepared!: () => void;
  let releaseDeletes!: () => void;
  const allPrepared = new Promise<void>((resolve) => { releasePrepared = resolve; });
  const bothDeleting = new Promise<void>((resolve) => { releaseDeletes = resolve; });
  try {
    const requests: Array<{ repo: string; checkout: string; contents: string }> = [];
    for (let r = 0; r < 2; r += 1) {
      const parent = path.join(root, `repository-${r}`);
      await mkdir(parent);
      const repo = await repository(parent);
      for (let w = 0; w < 2; w += 1) {
        const checkout = path.join(parent, `checkout-${w}`);
        await git(repo, "worktree", "add", "--detach", checkout);
        const contents = `repository ${r}, checkout ${w}`;
        await writeFile(path.join(checkout, "keep.txt"), contents);
        requests.push({ repo, checkout, contents });
      }
    }
    const active = new Map<string, number>();
    const peaks = new Map<string, number>();
    const entered = new Set<string>();
    let globalActive = 0;
    let globalPeak = 0;
    const runGit = gitBoundary.runGitCommand;
    boundary = vi.spyOn(gitBoundary, "runGitCommand").mockImplementation(async (cwd, args, options) => {
      if (args[0] !== "worktree" || args[1] !== "remove") return await runGit(cwd, args, options);
      const repo = await realpath(cwd);
      active.set(repo, (active.get(repo) ?? 0) + 1);
      peaks.set(repo, Math.max(peaks.get(repo) ?? 0, active.get(repo)!));
      globalActive += 1;
      globalPeak = Math.max(globalPeak, globalActive);
      entered.add(repo);
      if (entered.size === 2) releaseDeletes();
      try { await bothDeleting; return await runGit(cwd, args, options); }
      finally { active.set(repo, active.get(repo)! - 1); globalActive -= 1; }
    });
    const service = new WorktreeArchiveService();
    let prepared = 0;
    const snapshots = [];
    for await (const snapshot of new IterableMapper(requests, async (request) => {
      try {
        const snapshot = await service.archive({ backend: "codex", threadId: request.contents, repositoryPath: request.repo, worktreePath: request.checkout,
          beforeRemove: async () => { prepared += 1; if (prepared === requests.length) releasePrepared(); await allPrepared; return () => {}; },
        });
        return { request, snapshot };
      } catch (error) { releasePrepared(); releaseDeletes(); throw error; }
    }, { concurrency: 4, maxUnread: 4, stopOnMapperError: false })) snapshots.push(snapshot);
    expect([...peaks.values()]).toEqual([1, 1]);
    expect(globalPeak).toBe(2);
    // Git is the oracle for completed deletion, retained registrations and
    // every checkout's data in its independently addressed snapshot ref.
    for (const { request, snapshot } of snapshots) {
      expect(await git(request.repo, "show", `${snapshot.snapshotRef}:keep.txt`)).toBe(request.contents);
      expect((await git(request.repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
    }
  } finally {
    releasePrepared(); releaseDeletes();
    boundary?.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it.runIf(process.platform !== "win32")("bounds archive-all Git output independently of a 201-checkout fleet", async () => {
  await checkArchiveGitBudget(201, 3);
}, 120_000);

// Git owns checkout identity, branch/HEAD and lock state. Exercise each
// registration mutation and each layout with Git's own list as the oracle.
type Layout = "ordinary" | "linked-anchor" | "alias" | "bare" | "separate";
const mutations = [
  "drive-lock", "late-drive-lock", "locked", "late-lock", "late-terminal-lock", "late-backlink",
  "late-gitfile", "late-common", "late-unregister", "late-head", "primary", "foreign", "subdirectory",
] as const;
type Mutation = "none" | typeof mutations[number];
const layouts: Layout[] = ["ordinary", "linked-anchor", "alias", "bare", "separate"];
const archiveCases: { layout: Layout; mutation: Mutation; detached: boolean }[] = [
  ...layouts.flatMap(layout => [false, true].map(detached => ({ layout, mutation: "none" as const, detached }))),
  ...mutations.map(mutation => ({ layout: "ordinary" as const, mutation, detached: true })),
  { layout: "bare", mutation: "primary", detached: true },
  { layout: "separate", mutation: "primary", detached: false },
  { layout: "alias", mutation: "late-head", detached: false },
  { layout: "linked-anchor", mutation: "late-drive-lock", detached: false },
];
it.each(archiveCases)(
  "agrees with Git on archive eligibility for $layout / $mutation (detached=$detached)",
  async ({ layout, mutation, detached }) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-archive-git-oracle-")));
    let unregisterTerminals: (() => void) | undefined;
    try {
      let repo = await repository(root);
      if (layout === "bare") {
        await git(root, "clone", "--bare", repo, path.join(root, "bare.git"));
        repo = path.join(root, "bare.git");
      } else if (layout === "separate") {
        await git(repo, "init", "--separate-git-dir", path.join(root, "admin"));
      }
      const checkout = path.join(root, "checkout with spaces");
      await git(repo, "worktree", "add", ...(detached ? ["--detach"] : ["-b", "owned"]), checkout);
      const head = await git(checkout, "rev-parse", "HEAD");
      const admin = await git(checkout, "rev-parse", "--absolute-git-dir");
      let anchor = repo;
      if (layout === "linked-anchor") {
        anchor = path.join(root, "anchor");
        await git(repo, "worktree", "add", "--detach", anchor);
      }
      let target = checkout;
      if (layout === "alias") {
        target = path.join(root, "alias");
        await symlink(checkout, target, process.platform === "win32" ? "junction" : "dir");
      }
      if (mutation === "primary") target = layout === "bare" ? repo : path.join(root, "repo");
      if (mutation === "subdirectory") {
        target = path.join(checkout, "child");
        await mkdir(target);
      }
      if (mutation === "foreign") {
        anchor = path.join(root, "foreign");
        await mkdir(anchor);
        await git(anchor, "init");
      }
      await writeFile(path.join(checkout, "preserved.txt"), "snapshot me");
      if (mutation === "locked") await git(repo, "worktree", "lock", "--reason", "oracle lock", checkout);
      if (mutation === "drive-lock") await git(repo, "worktree", "lock", "--reason", PWRAGENT_WORKTREE_LOCK_REASON, checkout);
      const before = await git(repo, "worktree", "list", "--porcelain");
      expect(before).toContain(checkout.replaceAll("\\", "/"));
      if (mutation === "locked") expect(before).toContain("locked oracle lock");
      if (mutation === "late-terminal-lock") {
        unregisterTerminals = registerWorktreeTerminalOwner({
          async withWorktreeClosed(_worktreePath, work) {
            await git(repo, "worktree", "lock", checkout);
            return await work();
          },
        });
      }
      let admissionReached = false;
      const archive = new WorktreeArchiveService().archive({
        backend: "codex", threadId: "oracle", repositoryPath: anchor, worktreePath: target,
        beforeRemove: async () => {
          admissionReached = true;
          if (mutation === "late-lock") await git(repo, "worktree", "lock", checkout);
          if (mutation === "late-drive-lock") await git(repo, "worktree", "lock", "--reason", PWRAGENT_WORKTREE_LOCK_REASON, checkout);
          if (mutation === "late-head") await git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "new HEAD");
          if (mutation === "late-backlink") await writeFile(path.join(admin, "gitdir"), `${path.join(repo, ".git")}\n`);
          if (mutation === "late-gitfile") {
            // Git for Windows hides this file; opening a hidden file with
            // writeFile's CREATE_ALWAYS fails with EPERM. Replace the pointer
            // so the fixture reaches the registration check on every OS.
            await rm(path.join(checkout, ".git"), { force: true });
            await writeFile(path.join(checkout, ".git"), `gitdir: ${path.join(root, "missing-admin")}\n`);
          }
          if (mutation === "late-common") await writeFile(path.join(admin, "commondir"), `${root}\n`);
          if (mutation === "late-unregister") await rm(admin, { recursive: true });
          return () => {};
        },
      });
      if (mutation === "none" || mutation === "drive-lock" || mutation === "late-drive-lock") {
        const snapshot = await archive;
        expect(snapshot.sourceHead).toBe(head);
        expect(snapshot.sourceBranch).toBe(detached ? undefined : "owned");
        expect(await git(snapshot.repositoryPath, "show", `${snapshot.snapshotRef}:preserved.txt`)).toBe("snapshot me");
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(checkout.replaceAll("\\", "/"));
        await expect(readFile(path.join(checkout, "preserved.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const reason = mutation === "primary" ? /primary checkout/ : mutation === "late-head" ? /HEAD changed/
          : mutation === "subdirectory" ? /\.git entry is missing/
          : mutation.includes("lock") ? /locked worktree/ : /registered with Git/;
        await expect(archive).rejects.toThrow(reason);
        expect(await readFile(path.join(checkout, "preserved.txt"), "utf8")).toBe("snapshot me");
        expect(admissionReached).toBe(mutation.startsWith("late-"));
      }
    } finally {
      unregisterTerminals?.();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

async function checkSymlinkLayout(layout: "admin-parent" | "gitfile", lockDuringAdmission: boolean): Promise<void> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-archive-valid-git-link-")));
  try {
    const repo = await repository(root);
    const checkout = path.join(root, "checkout");
    await git(repo, "worktree", "add", "--detach", checkout);
    const admin = await git(checkout, "rev-parse", "--absolute-git-dir");
    if (layout === "admin-parent") {
      const parent = path.join(repo, ".git", "worktrees");
      const moved = path.join(root, "admin-entries");
      await rename(parent, moved);
      await writeFile(path.join(moved, path.basename(admin), "commondir"), `${path.join(repo, ".git")}\n`);
      await symlink(moved, parent, process.platform === "win32" ? "junction" : "dir");
    } else {
      const moved = path.join(root, "gitfile");
      await rename(path.join(checkout, ".git"), moved);
      await symlink(moved, path.join(checkout, ".git"));
    }
    await writeFile(path.join(checkout, "preserved.txt"), "snapshot me");
    // Git recognizes the checkout at its original path in both layouts.
    expect(await git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${checkout.replaceAll("\\", "/")}\n`);
    expect(await git(checkout, "rev-parse", "--show-toplevel")).toBe(checkout.replaceAll("\\", "/"));
    let admissionReached = false;
    const archive = new WorktreeArchiveService().archive({
      backend: "codex", threadId: "valid-link", repositoryPath: repo, worktreePath: checkout,
      beforeRemove: async () => {
        admissionReached = true;
        if (lockDuringAdmission) await git(repo, "worktree", "lock", checkout);
        return () => {};
      },
    });
    if (lockDuringAdmission) {
      await expect(archive).rejects.toThrow(/locked worktree/);
      expect(await readFile(path.join(checkout, "preserved.txt"), "utf8")).toBe("snapshot me");
    } else {
      const snapshot = await archive;
      expect(await git(repo, "show", `${snapshot.snapshotRef}:preserved.txt`)).toBe("snapshot me");
      expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(checkout.replaceAll("\\", "/"));
    }
    expect(admissionReached).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
}

it.each([false, true])("archives a Git-registered symlink admin parent (late lock: %s)", async (lockDuringAdmission) => {
  await checkSymlinkLayout("admin-parent", lockDuringAdmission);
});

it.runIf(process.platform !== "win32").each([false, true])("archives a Git-registered symlink gitfile (late lock: %s)", async (lockDuringAdmission) => {
  await checkSymlinkLayout("gitfile", lockDuringAdmission);
});

it.runIf(process.platform !== "win32")("refuses a Git backlink redirected through a .git file symlink", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-archive-git-link-")));
  try {
    const repo = await repository(root);
    const checkout = path.join(root, "checkout");
    await git(repo, "worktree", "add", "--detach", checkout);
    const admin = await git(checkout, "rev-parse", "--absolute-git-dir");
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    await rename(path.join(checkout, ".git"), path.join(elsewhere, ".git"));
    await symlink(path.join(elsewhere, ".git"), path.join(checkout, ".git"));
    await writeFile(path.join(admin, "gitdir"), `${path.join(elsewhere, ".git")}\n`);
    await writeFile(path.join(checkout, "preserved.txt"), "keep me");
    // Git now registers elsewhere; resolving both files through the symlink
    // would incorrectly make the original checkout appear registered too.
    expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(checkout);
    await expect(new WorktreeArchiveService().archive({
      backend: "codex", threadId: "redirected", repositoryPath: repo, worktreePath: checkout,
    })).rejects.toThrow(/not registered with Git/);
    expect(await readFile(path.join(checkout, "preserved.txt"), "utf8")).toBe("keep me");
  } finally { await rm(root, { recursive: true, force: true }); }
});
