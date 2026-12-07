import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GitDirectoryService,
  MAX_TRACKED_COMMITS,
  MAX_TRACKED_BRANCHES,
  capRecentBranchDetails,
  computeWorktreePath,
  inspectGitWorkspace,
  UNPUBLISHED_BASE_BRANCH_WORKTREE_REASON,
  WorktreeBranchAlreadyCheckedOutError,
} from "../app-server/git-directory-service";

// The service forward-slashes the directory/worktree identifiers it returns
// (no-op on POSIX; on Windows `C:\…` becomes `C:/…`). Expected path strings
// derived from native temp dirs must be normalized the same way so the
// comparisons hold on both platforms.
function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function runGitAsync(cwd: string, args: string[]): Promise<string> {
  return runGit(cwd, args);
}

async function createFixtureRepo(): Promise<string> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-git-directory-service-"));
  execFileSync("git", ["init", rootDir], { stdio: "ignore" });
  execFileSync("git", ["-C", rootDir, "checkout", "-B", "main"], { stdio: "ignore" });
  execFileSync("git", ["-C", rootDir, "config", "user.name", "PwrAgent Tests"], {
    stdio: "ignore",
  });
  execFileSync("git", ["-C", rootDir, "config", "user.email", "pwragent-tests@example.invalid"], {
    stdio: "ignore",
  });
  execFileSync("git", ["-C", rootDir, "commit", "--allow-empty", "-m", "Seed fixture repo"], {
    stdio: "ignore",
  });
  execFileSync("git", ["-C", rootDir, "branch", "release"], { stdio: "ignore" });
  return rootDir;
}

describe("capRecentBranchDetails", () => {
  const makeDetails = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      name: `branch-${index}`,
      lastCommitAt: 2_000_000 - index,
    }));

  it("returns the input unchanged when at or below the limit", () => {
    const details = makeDetails(MAX_TRACKED_BRANCHES);
    expect(capRecentBranchDetails(details, { keep: [], limit: MAX_TRACKED_BRANCHES })).toBe(
      details,
    );
  });

  it("keeps only the most recent `limit` branches when over the cap", () => {
    const details = makeDetails(MAX_TRACKED_BRANCHES + 25);
    const capped = capRecentBranchDetails(details, {
      keep: [],
      limit: MAX_TRACKED_BRANCHES,
    });
    expect(capped).toHaveLength(MAX_TRACKED_BRANCHES);
    expect(capped[0]?.name).toBe("branch-0");
    expect(capped.at(-1)?.name).toBe(`branch-${MAX_TRACKED_BRANCHES - 1}`);
  });

  it("retains anchor branches that fall outside the recency cutoff", () => {
    const details = makeDetails(MAX_TRACKED_BRANCHES + 25);
    const staleAnchor = details.at(-1)!.name; // oldest, well outside the cutoff
    const capped = capRecentBranchDetails(details, {
      keep: [undefined, staleAnchor],
      limit: MAX_TRACKED_BRANCHES,
    });
    expect(capped).toHaveLength(MAX_TRACKED_BRANCHES + 1);
    expect(capped.map((detail) => detail.name)).toContain(staleAnchor);
  });
});

describe("GitDirectoryService", () => {
  const cleanupPaths: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanupPaths
        .splice(0)
        .map((target) =>
          rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
        ),
    );
  });

  it("resolves registered worktrees and their subdirectories for trust checks", async () => {
    const repoDir = await realpath(await createFixtureRepo());
    cleanupPaths.push(repoDir);
    const worktreePath = path.join(repoDir, ".worktrees", "registered");
    runGit(repoDir, ["worktree", "add", "--detach", worktreePath, "main"]);
    const subdirectory = path.join(worktreePath, "nested");
    await mkdir(subdirectory);
    const service = new GitDirectoryService();

    for (const cwd of [repoDir, worktreePath, subdirectory]) {
      await expect(service.resolvePrimaryWorkspacePath(cwd, {
        requireRegisteredWorktree: true,
      })).resolves.toBe(toForwardSlashes(repoDir));
    }
  });

  it("rejects a registered Git root that does not contain the requested directory", async () => {
    const repoDir = await realpath(await createFixtureRepo());
    const destination = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-git-root-override-")));
    cleanupPaths.push(repoDir, destination);
    await writeFile(path.join(destination, ".git"), `gitdir: ${toForwardSlashes(path.join(repoDir, ".git"))}\n`);
    runGit(repoDir, ["config", "core.worktree", repoDir]);
    expect(runGit(destination, ["rev-parse", "--show-toplevel"])).toBe(toForwardSlashes(repoDir));
    const service = new GitDirectoryService();

    await expect(service.resolvePrimaryWorkspacePath(destination, {
      requireRegisteredWorktree: true,
    })).resolves.toBeUndefined();
  });

  it("returns the original directory for local launchpads", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService();

    await expect(
      service.prepareLaunchpadWorkspace({
        directoryKind: "directory",
        directoryLabel: "FixtureRepo",
        directoryPath: repoDir,
        workMode: "local",
      }),
    ).resolves.toEqual({
      cwd: toForwardSlashes(repoDir),
      workMode: "local",
    });
  });

  it("falls back to local mode when a worktree launchpad targets a non-git directory", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "pwragent-non-git-directory-"));
    cleanupPaths.push(directory);
    const service = new GitDirectoryService();

    await expect(
      service.prepareLaunchpadWorkspace({
        directoryKind: "directory",
        directoryLabel: "Projects",
        directoryPath: directory,
        workMode: "worktree",
        branchName: "main",
      }),
    ).resolves.toEqual({
      cwd: toForwardSlashes(directory),
      workMode: "local",
    });
  });

  it("falls back to local mode when a worktree launchpad targets an unborn git HEAD", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-unborn-git-directory-"));
    cleanupPaths.push(repoDir);
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
    const service = new GitDirectoryService();

    await expect(
      service.prepareLaunchpadWorkspace({
        directoryKind: "directory",
        directoryLabel: "FixtureRepo",
        directoryPath: repoDir,
        workMode: "worktree",
      }),
    ).resolves.toEqual({
      cwd: toForwardSlashes(repoDir),
      workMode: "local",
    });
  });

  it("recognizes an unborn worktree with an empty origin as Git without a worktree base", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-unborn-inspection-"));
    cleanupPaths.push(rootDir);
    const repoDir = path.join(rootDir, "repo");
    const remoteDir = path.join(rootDir, "origin.git");
    execFileSync("git", ["init", "--bare", "-b", "main", remoteDir], {
      stdio: "ignore",
    });
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
    runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    runGit(repoDir, ["config", "branch.main.remote", "origin"]);
    runGit(repoDir, ["config", "branch.main.merge", "refs/heads/main"]);

    expect(runGit(repoDir, ["status", "--short", "--branch"])).toContain(
      "No commits yet on main...origin/main [gone]",
    );
    await expect(inspectGitWorkspace(repoDir)).resolves.toEqual({
      kind: "worktree",
      branch: "main",
      hasCommits: false,
      headHasCommit: false,
      worktreeCreationAvailable: false,
    });
  });

  it("keeps an unborn HEAD local-only when commits exist only under local refs", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-unborn-local-ref-"));
    cleanupPaths.push(repoDir);
    execFileSync("git", ["init", "-b", "seed", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "PwrAgent Tests"], {
      stdio: "ignore",
    });
    execFileSync(
      "git",
      ["-C", repoDir, "config", "user.email", "pwragent-tests@example.invalid"],
      { stdio: "ignore" },
    );
    execFileSync("git", ["-C", repoDir, "commit", "--allow-empty", "-m", "Seed ref"], {
      stdio: "ignore",
    });
    runGit(repoDir, ["checkout", "--orphan", "main"]);

    await expect(inspectGitWorkspace(repoDir)).resolves.toEqual({
      kind: "worktree",
      branch: "main",
      hasCommits: true,
      headHasCommit: false,
      worktreeCreationAvailable: false,
    });
  });

  it("uses a fetched remote worktree base implicitly for an unborn HEAD", async () => {
    const remoteDir = await createFixtureRepo();
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-unborn-remote-base-"));
    cleanupPaths.push(remoteDir, repoDir);
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
    runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    runGit(repoDir, ["fetch", "origin", "main:refs/remotes/origin/main"]);
    const originRevision = runGit(repoDir, ["rev-parse", "origin/main^{commit}"]);

    expect(runGit(repoDir, ["branch", "--show-current"])).toBe("main");
    expect(runGit(repoDir, ["branch", "--list"])).toBe("");
    await expect(
      inspectGitWorkspace(repoDir, { runGit: runGitAsync }),
    ).resolves.toEqual({
      kind: "worktree",
      branch: "main",
      hasCommits: true,
      headHasCommit: false,
      worktreeCreationAvailable: true,
    });

    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
      runGit: runGitAsync,
    });
    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      worktreeCreationAvailable: true,
    });
    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
    });

    expect(workspace.workMode).toBe("worktree");
    expect(runGit(workspace.cwd!, ["rev-parse", "HEAD"])).toBe(originRevision);
    await workspace.rollback?.();
  }, 15_000);

  it("prefers remote HEAD over a newer remote branch for an unborn HEAD", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-unborn-default-"));
    cleanupPaths.push(rootDir);
    const remoteDir = path.join(rootDir, "origin");
    const repoDir = path.join(rootDir, "repo");
    execFileSync("git", ["init", "-b", "main", remoteDir], { stdio: "ignore" });
    runGit(remoteDir, ["config", "user.name", "PwrAgent Tests"]);
    runGit(remoteDir, ["config", "user.email", "pwragent-tests@example.invalid"]);
    execFileSync(
      "git",
      ["-C", remoteDir, "commit", "--allow-empty", "-m", "Main base"],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
          GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
        },
        stdio: "ignore",
      },
    );
    runGit(remoteDir, ["checkout", "-b", "feature"]);
    execFileSync(
      "git",
      ["-C", remoteDir, "commit", "--allow-empty", "-m", "Newer feature"],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: "2020-01-02T00:00:00Z",
          GIT_COMMITTER_DATE: "2020-01-02T00:00:00Z",
        },
        stdio: "ignore",
      },
    );
    runGit(remoteDir, ["checkout", "main"]);
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
    runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    runGit(repoDir, ["fetch", "origin"]);
    runGit(repoDir, ["remote", "set-head", "origin", "main"]);
    const mainRevision = runGit(repoDir, ["rev-parse", "origin/main^{commit}"]);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
      runGit: runGitAsync,
    });

    const status = await service.readDirectoryStatus({ path: repoDir });
    expect(status).toMatchObject({
      defaultBranch: "origin/main",
      baseBranches: ["origin/feature", "origin/main"],
      worktreeCreationAvailable: true,
    });
    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
    });

    expect(workspace.workMode).toBe("worktree");
    expect(runGit(workspace.cwd!, ["rev-parse", "HEAD"])).toBe(mainRevision);
    await workspace.rollback?.();

    const explicitAttached = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "origin/main",
      worktreeBranchMode: "attached",
    });
    expect(explicitAttached).toEqual({
      cwd: toForwardSlashes(repoDir),
      workMode: "local",
    });

    const implicitAttached = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      worktreeBranchMode: "attached",
    });
    expect(implicitAttached).toEqual({
      cwd: toForwardSlashes(repoDir),
      workMode: "local",
    });
  }, 15_000);

  it("refreshes cached unborn status after the initial branch is published", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-unborn-refresh-"));
    cleanupPaths.push(rootDir);
    const repoDir = path.join(rootDir, "repo");
    const remoteDir = path.join(rootDir, "origin.git");
    execFileSync("git", ["init", "--bare", "-b", "main", remoteDir], {
      stdio: "ignore",
    });
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
    runGit(repoDir, ["config", "user.name", "PwrAgent Tests"]);
    runGit(repoDir, ["config", "user.email", "pwragent-tests@example.invalid"]);
    runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    const service = new GitDirectoryService({
      cacheTtlMs: 60_000,
      runGit: runGitAsync,
    });

    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      worktreeCreationAvailable: false,
    });

    runGit(repoDir, ["commit", "--allow-empty", "-m", "Publish main"]);
    runGit(repoDir, ["push", "--set-upstream", "origin", "main"]);
    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      worktreeCreationAvailable: false,
    });

    service.invalidateDirectoryStatus(repoDir);
    const refreshed = await service.readDirectoryStatus({ path: repoDir });
    expect(refreshed).toMatchObject({
      currentBranch: "main",
      upstreamBranch: "origin/main",
      syncState: "in-sync",
    });
    expect(refreshed?.worktreeCreationAvailable).toBeUndefined();
  }, 15_000);

  it("keeps ordinary repositories and linked worktrees worktree-capable", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const worktreeDir = path.join(repoDir, ".worktrees", "release");
    await mkdir(path.dirname(worktreeDir), { recursive: true });
    runGit(repoDir, ["worktree", "add", worktreeDir, "release"]);

    await expect(inspectGitWorkspace(repoDir)).resolves.toEqual({
      kind: "worktree",
      branch: "main",
      hasCommits: true,
      headHasCommit: true,
      worktreeCreationAvailable: true,
    });
    await expect(inspectGitWorkspace(worktreeDir)).resolves.toEqual({
      kind: "worktree",
      branch: "release",
      hasCommits: true,
      headHasCommit: true,
      worktreeCreationAvailable: true,
    });
  });

  it("keeps normal non-Git directories classified as non-Git", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "pwragent-non-git-inspection-"));
    cleanupPaths.push(directory);

    await expect(inspectGitWorkspace(directory)).resolves.toEqual({
      kind: "non_git",
    });
  });

  it("recognizes an empty bare repository without treating it as a workspace", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-bare-inspection-"));
    cleanupPaths.push(rootDir);
    const bareDir = path.join(rootDir, "empty.git");
    execFileSync("git", ["init", "--bare", "-b", "main", bareDir], {
      stdio: "ignore",
    });

    await expect(inspectGitWorkspace(bareDir)).resolves.toEqual({
      kind: "bare",
      branch: "main",
      hasCommits: false,
      worktreeCreationAvailable: false,
    });
  });

  it("does not turn unexpected Git probe failures into non-Git results", async () => {
    const failure = Object.assign(new Error("Git workspace probe failed"), {
      stderr: "fatal: bad object database",
    });

    await expect(
      inspectGitWorkspace("/repo", {
        runGit: vi.fn(async () => {
          throw failure;
        }),
      }),
    ).rejects.toBe(failure);
  });

  it("does not treat a broken current branch ref as an unborn HEAD", async () => {
    const failure = Object.assign(new Error("Git HEAD probe failed"), {
      stderr: "fatal: bad object refs/heads/main",
    });
    const runGitCommand = vi.fn(async (_cwd: string, args: string[]) => {
      const command = args.join(" ");
      if (command === "rev-parse --is-inside-work-tree") return "true";
      if (command === "branch --show-current") return "main";
      if (command === "rev-list --max-count=1 --all") return "abc123";
      if (command === "rev-parse --verify --quiet HEAD^{commit}") throw failure;
      if (
        command
        === "for-each-ref --format=%(objectname) refs/heads/main"
      ) {
        return "abc123";
      }
      throw new Error(`Unexpected Git command: ${command}`);
    });

    await expect(
      inspectGitWorkspace("/repo", { runGit: runGitCommand }),
    ).rejects.toBe(failure);
  });

  it("reports unborn git directories without surfacing raw HEAD errors", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-unborn-status-"));
    cleanupPaths.push(repoDir);
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
    const service = new GitDirectoryService();

    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      branches: [],
      handoffBranches: [],
      syncState: "untracked",
      worktreeCreationAvailable: false,
      worktreeCreationUnavailableReason:
        UNPUBLISHED_BASE_BRANCH_WORKTREE_REASON,
    });
  });

  it("keeps an unborn checkout local when its default branch exists only locally", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    runGit(repoDir, ["checkout", "--orphan", "scratch"]);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });
    const status = await service.readDirectoryStatus({ path: repoDir });
    expect(status).toMatchObject({
      branches: expect.arrayContaining(["main"]),
      defaultBranch: "main",
      syncState: "untracked",
      worktreeCreationAvailable: false,
      worktreeCreationUnavailableReason:
        UNPUBLISHED_BASE_BRANCH_WORKTREE_REASON,
    });
    expect(status).not.toHaveProperty("currentBranch");

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
    });

    expect(workspace).toEqual({
      cwd: toForwardSlashes(repoDir),
      workMode: "local",
    });
  });

  it("falls back to local mode when an explicit worktree base branch is stale", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "missing-base-branch",
    });

    expect(workspace).toEqual({
      cwd: toForwardSlashes(repoDir),
      workMode: "local",
    });
  });

  it("reports default and available handoff branches", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    runGit(repoDir, ["branch", "older"]);
    runGit(repoDir, ["checkout", "-B", "recent"]);
    execFileSync("git", ["-C", repoDir, "commit", "--allow-empty", "-m", "Recent branch"], {
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z",
      },
      stdio: "ignore",
    });
    runGit(repoDir, ["checkout", "main"]);
    const occupiedPath = path.join(repoDir, ".worktrees", "release");
    await mkdir(path.dirname(occupiedPath), { recursive: true });
    runGit(repoDir, ["worktree", "add", occupiedPath, "release"]);
    const service = new GitDirectoryService();

    const status = await service.readDirectoryStatus({ path: repoDir });

    expect(status).toMatchObject({
      currentBranch: "main",
      defaultBranch: "main",
    });
    expect(status?.branches).toEqual(
      expect.arrayContaining(["main", "release", "older"]),
    );
    expect(status?.handoffBranches).toEqual(["recent", "older"]);

    const detailByName = new Map(
      (status?.branchDetails ?? []).map((detail) => [detail.name, detail]),
    );
    // `release` is checked out by a separate worktree (current branch is main).
    expect(detailByName.get("release")?.inUse).toBe(true);
    // The current branch is reported via `currentBranch`, not `inUse`.
    expect(detailByName.get("main")?.inUse).toBeUndefined();
    expect(detailByName.get("older")?.inUse).toBeUndefined();
    // Every branch carries a numeric last-commit timestamp.
    for (const detail of status?.branchDetails ?? []) {
      expect(typeof detail.lastCommitAt).toBe("number");
    }
    // `branchDetails` mirrors the recency-ordered `branches` list; `recent`
    // (committed in 2030) sorts ahead of `older`.
    const detailNames = (status?.branchDetails ?? []).map((detail) => detail.name);
    expect(detailNames).toEqual(status?.branches);
    expect(detailNames.indexOf("recent")).toBeLessThan(
      detailNames.indexOf("older"),
    );
    expect(status?.recentCommits?.[0]).toMatchObject({
      subject: "Seed fixture repo",
    });
  });

  it("reports at most the newest recent commits for the current branch", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    // Build the same linear history in one Git process. Starting a process
    // for each empty commit can exhaust the test budget on Windows CI before
    // the service under test gets to read the repository.
    const seedSha = runGit(repoDir, ["rev-parse", "HEAD"]);
    const commits = Array.from({ length: MAX_TRACKED_COMMITS + 5 }, (_, index) => {
      const message = `Commit ${index}`;
      return [
        "commit refs/heads/main",
        `mark :${index + 1}`,
        `committer PwrAgent Tests <pwragent-tests@example.invalid> ${1_700_000_000 + index} +0000`,
        `data ${Buffer.byteLength(message)}`,
        message,
        `from ${index === 0 ? seedSha : `:${index}`}`,
        "",
        "",
      ].join("\n");
    }).join("");
    execFileSync("git", ["-C", repoDir, "fast-import", "--quiet"], {
      input: commits,
      stdio: ["pipe", "ignore", "pipe"],
    });
    const service = new GitDirectoryService();

    const status = await service.readDirectoryStatus({ path: repoDir });

    expect(status?.recentCommits).toHaveLength(MAX_TRACKED_COMMITS);
    expect(status?.recentCommits?.[0]).toMatchObject({
      shortSha: expect.any(String),
      subject: `Commit ${MAX_TRACKED_COMMITS + 4}`,
    });
    expect(status?.recentCommits?.at(-1)?.subject).toBe("Commit 5");
  });

  it("reports remote-tracking refs as worktree base branch candidates", async () => {
    const remoteDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-remote-"));
    cleanupPaths.push(remoteDir);
    execFileSync("git", ["init", "--bare", remoteDir], { stdio: "ignore" });
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    runGit(repoDir, ["push", "-u", "origin", "main"]);
    runGit(repoDir, ["checkout", "release"]);
    runGit(repoDir, ["push", "-u", "origin", "release"]);
    runGit(repoDir, ["checkout", "main"]);
    runGit(repoDir, ["update-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const service = new GitDirectoryService();

    const status = await service.readDirectoryStatus({ path: repoDir });

    expect(status?.branches).toEqual(expect.arrayContaining(["main", "release"]));
    expect(status?.branches).not.toContain("origin/main");
    expect(status?.baseBranches).toEqual(
      expect.arrayContaining(["main", "release", "origin/main", "origin/release"]),
    );
    expect(status?.baseBranches).not.toContain("origin");
    expect(status?.baseBranches).not.toContain("origin/HEAD");
    expect(status?.baseBranchDetails?.map((detail) => detail.name)).toEqual(
      status?.baseBranches,
    );
  });

  it("reuses branch inventory across worktrees that share a common git directory", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const worktreePath = path.join(repoDir, ".worktrees", "release");
    await mkdir(path.dirname(worktreePath), { recursive: true });
    runGit(repoDir, ["worktree", "add", worktreePath, "release"]);
    let forEachRefCalls = 0;
    const runGitWithCounts = async (cwd: string, args: string[]) => {
      if (args[0] === "for-each-ref") {
        forEachRefCalls += 1;
      }
      return execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
      }).trim();
    };
    const service = new GitDirectoryService({
      cacheTtlMs: 60_000,
      runGit: runGitWithCounts,
    });

    const primaryStatus = await service.readDirectoryStatus({ path: repoDir });
    const worktreeStatus = await service.readDirectoryStatus({ path: worktreePath });

    expect(primaryStatus?.currentBranch).toBe("main");
    expect(worktreeStatus?.currentBranch).toBe("release");
    expect(worktreeStatus?.branches).toEqual(primaryStatus?.branches);
    // One local-branch scan and one local+remote base-branch scan total, not
    // once per worktree path.
    expect(forEachRefCalls).toBe(2);
  });

  it("retries branch inventory after a required ref scan fails", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    let failBaseRefScan = true;
    const runGitWithFailure = async (cwd: string, args: string[]) => {
      if (
        failBaseRefScan &&
        args[0] === "for-each-ref" &&
        args.includes("refs/remotes")
      ) {
        failBaseRefScan = false;
        throw new Error("simulated branch inventory failure");
      }
      return execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
      }).trim();
    };
    const service = new GitDirectoryService({
      cacheTtlMs: 0,
      runGit: runGitWithFailure,
    });

    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      syncState: "status-unavailable",
      statusUnavailableReason: "simulated branch inventory failure",
    });
    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      branches: expect.arrayContaining(["main", "release"]),
      syncState: "untracked",
    });
  });

  it("streams directory status lookups with bounded concurrency", async () => {
    const service = new GitDirectoryService({
      statusConcurrency: 2,
      statusMaxUnread: 2,
    });
    let active = 0;
    let maxActive = 0;
    vi.spyOn(service, "readDirectoryStatus").mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return {
        currentBranch: "main",
        syncState: "in-sync",
      };
    });

    const results = [];
    for await (const entry of service.readDirectoryStatusEntries([
      {
        key: "directory:/repo/one",
        kind: "directory",
        label: "one",
        path: "/repo/one",
        threadKeys: [],
        needsAttentionCount: 0,
      },
      {
        key: "directory:/repo/two",
        kind: "directory",
        label: "two",
        path: "/repo/two",
        threadKeys: [],
        needsAttentionCount: 0,
      },
      {
        key: "directory:/repo/three",
        kind: "directory",
        label: "three",
        path: "/repo/three",
        threadKeys: [],
        needsAttentionCount: 0,
      },
    ])) {
      results.push(entry);
    }

    expect(maxActive).toBeLessThanOrEqual(2);
    expect(results).toHaveLength(3);
    expect(results.map((entry) => entry.directoryKey).sort()).toEqual([
      "directory:/repo/one",
      "directory:/repo/three",
      "directory:/repo/two",
    ]);
  });

  it("creates a detached in-repo worktree at <hash>/<project-folder> from the selected base branch", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });
    const branchesBefore = runGit(repoDir, ["branch", "--format=%(refname:short)"])
      .split("\n")
      .filter(Boolean);
    const releaseRevision = runGit(repoDir, ["rev-parse", "release"]);

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "release",
    });

    expect(workspace.workMode).toBe("worktree");
    const repoRealPath = await realpath(repoDir);
    const projectName = path.basename(repoRealPath);
    const expectedRoot = path.join(repoRealPath, ".worktrees");
    expect(workspace.cwd).not.toBeUndefined();
    expect(
      toForwardSlashes(workspace.cwd!).startsWith(
        `${toForwardSlashes(expectedRoot)}/`,
      ),
    ).toBe(true);
    expect(path.basename(workspace.cwd!)).toBe(projectName);
    const hashSegment = path.basename(path.dirname(workspace.cwd!));
    expect(hashSegment).toMatch(/^[0-9a-z]+(?:-\d+)?$/);
    expect(workspace.cwd).not.toContain("launchpad-");

    expect(runGit(workspace.cwd!, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
    expect(runGit(workspace.cwd!, ["branch", "--show-current"])).toBe("");
    expect(runGit(workspace.cwd!, ["rev-parse", "HEAD"])).toBe(releaseRevision);

    const branchesAfter = runGit(repoDir, ["branch", "--format=%(refname:short)"])
      .split("\n")
      .filter(Boolean);
    expect(branchesAfter).toEqual(branchesBefore);
  });

  it("uses the default branch when a detached launchpad passes HEAD", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const mainRevision = runGit(repoDir, ["rev-parse", "main"]);
    runGit(repoDir, ["checkout", "release"]);
    execFileSync(
      "git",
      ["-C", repoDir, "commit", "--allow-empty", "-m", "Release branch"],
      { stdio: "ignore" },
    );
    const releaseRevision = runGit(repoDir, ["rev-parse", "release"]);
    runGit(repoDir, ["checkout", "-B", "feature-with-pr"]);
    execFileSync(
      "git",
      ["-C", repoDir, "commit", "--allow-empty", "-m", "Feature PR branch"],
      { stdio: "ignore" },
    );
    const featureRevision = runGit(repoDir, ["rev-parse", "HEAD"]);
    const sourceWorktree = path.join(
      await mkdtemp(path.join(os.tmpdir(), "pwragent-source-detached-worktree-")),
      "fixture",
    );
    cleanupPaths.push(path.dirname(sourceWorktree));
    runGit(repoDir, ["worktree", "add", "--detach", sourceWorktree, releaseRevision]);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: sourceWorktree,
      workMode: "worktree",
      branchName: "HEAD",
    });

    expect(workspace.workMode).toBe("worktree");
    const repoRealPath = await realpath(repoDir);
    await expect(realpath(workspace.repositoryPath!)).resolves.toBe(repoRealPath);
    expect(workspace.cwd).toBeDefined();
    expect(
      toForwardSlashes(workspace.cwd!).startsWith(
        `${toForwardSlashes(path.join(repoRealPath, ".worktrees"))}/`,
      ),
    ).toBe(true);
    expect(runGit(workspace.cwd!, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
    expect(runGit(workspace.cwd!, ["rev-parse", "HEAD"])).toBe(mainRevision);
    expect(runGit(workspace.cwd!, ["rev-parse", "HEAD"])).not.toBe(releaseRevision);
    expect(runGit(workspace.cwd!, ["rev-parse", "HEAD"])).not.toBe(featureRevision);
  });

  it("bases a worktree on the default branch, not the source's feature branch, when asked", async () => {
    // A to-do raised on a thread whose worktree sat on an unpublished feature
    // branch started its new-worktree thread on that branch: the child showed
    // the parent's five commits as its own unpublished work.
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const mainRevision = runGit(repoDir, ["rev-parse", "main"]);
    const sourceWorktree = path.join(
      await mkdtemp(path.join(os.tmpdir(), "pwragent-source-feature-worktree-")),
      "fixture",
    );
    cleanupPaths.push(path.dirname(sourceWorktree));
    runGit(repoDir, ["worktree", "add", "-b", "feat/parent-work", sourceWorktree, "main"]);
    execFileSync(
      "git",
      ["-C", sourceWorktree, "commit", "--allow-empty", "-m", "Parent feature work"],
      { stdio: "ignore" },
    );
    const featureRevision = runGit(sourceWorktree, ["rev-parse", "HEAD"]);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });
    const launchpad = {
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: sourceWorktree,
      workMode: "worktree",
    } as const;

    const fromDefault = await service.prepareLaunchpadWorkspace({
      ...launchpad,
      worktreeBase: "default_branch",
    });
    // Without the option a launchpad still starts from the source's branch.
    const fromCurrent = await service.prepareLaunchpadWorkspace(launchpad);

    expect(fromDefault.workMode).toBe("worktree");
    expect(runGit(fromDefault.cwd!, ["branch", "--show-current"])).toBe("");
    expect(runGit(fromDefault.cwd!, ["rev-parse", "HEAD"])).toBe(mainRevision);
    expect(fromCurrent.workMode).toBe("worktree");
    expect(runGit(fromCurrent.cwd!, ["rev-parse", "HEAD"])).toBe(featureRevision);
    expect(runGit(sourceWorktree, ["branch", "--show-current"])).toBe("feat/parent-work");
  });

  it("creates an attached branch worktree and reuses it for the same branch", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "main",
      worktreeBranchMode: "attached",
    });

    expect(workspace.workMode).toBe("worktree");
    expect(await realpath(workspace.repositoryPath!)).toBe(await realpath(repoDir));
    expect(runGit(repoDir, ["branch", "--show-current"])).toBe("");
    expect(runGit(workspace.cwd!, ["branch", "--show-current"])).toBe("main");

    const reused = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "main",
      worktreeBranchMode: "attached",
    });

    expect(reused).toMatchObject({
      cwd: workspace.cwd,
      repositoryPath: workspace.repositoryPath,
      workMode: workspace.workMode,
    });
  });

  it("preserves a competing checkout created after the branch inventory read", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const competingPath = path.join(repoDir, "competing worktree");
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
      runGit: async (cwd, args) => {
        if (args[0] === "worktree" && args[1] === "add") {
          runGit(repoDir, ["worktree", "add", competingPath, "release"]);
        }
        return runGit(cwd, args);
      },
    });

    await expect(service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "release",
      worktreeBranchMode: "attached",
      rejectOccupiedBranch: true,
    })).rejects.toBeInstanceOf(WorktreeBranchAlreadyCheckedOutError);
    expect(runGit(competingPath, ["branch", "--show-current"])).toBe("release");
    expect(runGit(repoDir, ["worktree", "list", "--porcelain"])).not.toContain(".worktrees");
  });

  const exclusiveWorktree = (directoryPath: string, branchName = "release") => ({
    directoryKind: "directory",
    directoryLabel: "FixtureRepo",
    directoryPath,
    workMode: "worktree",
    branchName,
    worktreeBranchMode: "attached",
    rejectOccupiedBranch: true,
  } as const);

  it("rejects an attached branch spelling absent from Git's local ref inventory", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService({ resolveWorktreeStorage: () => "in-repo" });
    const before = runGit(repoDir, ["worktree", "list", "--porcelain"]);
    await expect(service.prepareLaunchpadWorkspace(exclusiveWorktree(repoDir, "Main")))
      .rejects.toThrow("must name an existing local branch");
    expect(runGit(repoDir, ["worktree", "list", "--porcelain"])).toBe(before);
  });

  it("resolves an explicit detached HEAD in the selected source worktree", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const source = path.join(repoDir, "source");
    runGit(repoDir, ["worktree", "add", source, "release"]);
    runGit(source, ["commit", "--allow-empty", "-m", "Different source HEAD"]);
    const service = new GitDirectoryService({ resolveWorktreeStorage: () => "in-repo" });
    const workspace = await service.prepareLaunchpadWorkspace({
      ...exclusiveWorktree(source, "HEAD"),
      worktreeBranchMode: "detached",
    });
    expect(runGit(workspace.cwd!, ["rev-parse", "HEAD"])).toBe(runGit(source, ["rev-parse", "HEAD"]));
  });

  it("rolls back only the new worktree when two adds both register the branch", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const competingPath = path.join(await realpath(repoDir), "competing checkout");
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
      runGit: async (cwd, args) => {
        const result = runGit(cwd, args);
        if (args[0] === "worktree" && args[1] === "add") {
          // Git admits this state when independent adds both pass their admission check.
          runGit(repoDir, ["worktree", "add", "--force", competingPath, "release"]);
        }
        return result;
      },
    });
    await expect(service.prepareLaunchpadWorkspace(exclusiveWorktree(repoDir)))
      .rejects.toMatchObject({ branch: "release", worktreePath: toForwardSlashes(competingPath) });
    expect(runGit(competingPath, ["branch", "--show-current"])).toBe("release");
    expect(runGit(repoDir, ["worktree", "list", "--porcelain"])).not.toContain(".worktrees");
  });

  it("rolls back an attached worktree registered before a post-checkout hook failed", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const hooksPath = path.join(repoDir, "hooks");
    await mkdir(hooksPath);
    await writeFile(path.join(hooksPath, "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    runGit(repoDir, ["config", "core.hooksPath", hooksPath]);
    const before = runGit(repoDir, ["worktree", "list", "--porcelain"]);
    const service = new GitDirectoryService({ resolveWorktreeStorage: () => "in-repo" });
    await expect(service.prepareLaunchpadWorkspace(exclusiveWorktree(repoDir)))
      .rejects.toThrow("worktree add");
    expect(runGit(repoDir, ["worktree", "list", "--porcelain"])).toBe(before);
    runGit(repoDir, ["config", "--unset", "core.hooksPath"]);
    const retried = await service.prepareLaunchpadWorkspace(exclusiveWorktree(repoDir));
    expect(runGit(retried.cwd!, ["branch", "--show-current"])).toBe("release");
  });

  it("reports a branch reserved by a rebase conflict in another worktree", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const source = path.join(await realpath(repoDir), "rebase source");
    runGit(repoDir, ["worktree", "add", source, "release"]);
    for (const [checkout, content] of [[repoDir, "primary"], [source, "release"]] as const) {
      await writeFile(path.join(checkout, "conflict.txt"), content);
      runGit(checkout, ["add", "conflict.txt"]);
      runGit(checkout, ["commit", "-m", "Add conflict file"]);
    }
    expect(() => runGit(source, ["rebase", "main"])).toThrow();
    expect(runGit(source, ["branch", "--show-current"])).toBe("");
    const before = runGit(repoDir, ["worktree", "list", "--porcelain"]);
    const service = new GitDirectoryService({ resolveWorktreeStorage: () => "in-repo" });
    await expect(service.prepareLaunchpadWorkspace(exclusiveWorktree(repoDir)))
      .rejects.toMatchObject({ branch: "release", worktreePath: toForwardSlashes(source) });
    expect(runGit(repoDir, ["worktree", "list", "--porcelain"])).toBe(before);
  });

  it("does not reuse an excluded source worktree when creating an attached branch worktree", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const sourceWorktree = path.join(
      await mkdtemp(path.join(os.tmpdir(), "pwragent-source-worktree-")),
      "fixture",
    );
    cleanupPaths.push(path.dirname(sourceWorktree));
    runGit(repoDir, ["worktree", "add", sourceWorktree, "release"]);
    const releaseRevision = runGit(repoDir, ["rev-parse", "release"]);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      excludedWorktreePaths: [sourceWorktree],
      workMode: "worktree",
      branchName: "release",
      worktreeBranchMode: "attached",
    });

    expect(workspace.workMode).toBe("worktree");
    const repoRealPath = await realpath(repoDir);
    expect(await realpath(workspace.repositoryPath!)).toBe(repoRealPath);
    expect(await realpath(workspace.cwd!)).not.toBe(await realpath(sourceWorktree));
    expect(
      (await realpath(workspace.cwd!)).startsWith(
        `${path.join(repoRealPath, ".worktrees")}${path.sep}`,
      ),
    ).toBe(true);
    expect(runGit(sourceWorktree, ["branch", "--show-current"])).toBe("");
    expect(runGit(sourceWorktree, ["rev-parse", "HEAD"])).toBe(releaseRevision);
    expect(runGit(workspace.cwd!, ["branch", "--show-current"])).toBe("release");
  });

  it("rolls back an attached branch transfer to an excluded source worktree", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const sourceWorktree = path.join(
      await mkdtemp(path.join(os.tmpdir(), "pwragent-rollback-source-worktree-")),
      "fixture",
    );
    cleanupPaths.push(path.dirname(sourceWorktree));
    runGit(repoDir, ["worktree", "add", sourceWorktree, "release"]);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      excludedWorktreePaths: [sourceWorktree],
      workMode: "worktree",
      branchName: "release",
      worktreeBranchMode: "attached",
    });

    expect(workspace.rollback).toEqual(expect.any(Function));
    expect(runGit(sourceWorktree, ["branch", "--show-current"])).toBe("");
    expect(runGit(workspace.cwd!, ["branch", "--show-current"])).toBe("release");

    await workspace.rollback?.();

    expect(runGit(sourceWorktree, ["branch", "--show-current"])).toBe("release");
    await expect(stat(workspace.cwd!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores an excluded source branch when destination worktree creation fails", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const sourceWorktree = path.join(
      await mkdtemp(path.join(os.tmpdir(), "pwragent-failed-transfer-source-")),
      "fixture",
    );
    cleanupPaths.push(path.dirname(sourceWorktree));
    runGit(repoDir, ["worktree", "add", sourceWorktree, "release"]);
    const runGitWithFailedAdd = vi.fn(
      async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => {
        if (args[0] === "worktree" && args[1] === "add") {
          throw new Error("simulated worktree add failure");
        }
        return execFileSync("git", ["-C", cwd, ...args], {
          encoding: "utf8",
          env: { ...process.env, ...env },
        }).trim();
      },
    );
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
      runGit: runGitWithFailedAdd,
    });

    await expect(
      service.prepareLaunchpadWorkspace({
        directoryKind: "directory",
        directoryLabel: "FixtureRepo",
        directoryPath: repoDir,
        excludedWorktreePaths: [sourceWorktree],
        workMode: "worktree",
        branchName: "release",
        worktreeBranchMode: "attached",
      }),
    ).rejects.toThrow("simulated worktree add failure");

    expect(runGit(sourceWorktree, ["branch", "--show-current"])).toBe("release");
  });

  it("restores an excluded source branch when worktree reservation is exhausted", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const sourceWorktree = path.join(
      await mkdtemp(path.join(os.tmpdir(), "pwragent-exhausted-transfer-source-")),
      "fixture",
    );
    cleanupPaths.push(path.dirname(sourceWorktree));
    runGit(repoDir, ["worktree", "add", sourceWorktree, "release"]);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });
    const fixedTimestamp = 1730000000000;

    for (let reservation = 0; reservation <= 10; reservation += 1) {
      await computeWorktreePath({
        repoRoot: repoDir,
        storage: "in-repo",
        timestamp: fixedTimestamp,
      });
    }

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedTimestamp);
    try {
      await expect(
        service.prepareLaunchpadWorkspace({
          directoryKind: "directory",
          directoryLabel: "FixtureRepo",
          directoryPath: repoDir,
          excludedWorktreePaths: [sourceWorktree],
          workMode: "worktree",
          branchName: "release",
          worktreeBranchMode: "attached",
        }),
      ).rejects.toThrow("Unable to allocate a unique worktree path");
    } finally {
      nowSpy.mockRestore();
    }

    expect(runGit(sourceWorktree, ["branch", "--show-current"])).toBe("release");
  });

  it("rolls back a detached destination worktree", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "release",
    });

    expect(workspace.rollback).toEqual(expect.any(Function));
    expect(runGit(workspace.cwd!, ["branch", "--show-current"])).toBe("");

    await workspace.rollback?.();

    await expect(stat(workspace.cwd!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("blocks branch transfer when the excluded source worktree is dirty", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const sourceWorktree = path.join(
      await mkdtemp(path.join(os.tmpdir(), "pwragent-dirty-source-worktree-")),
      "fixture",
    );
    cleanupPaths.push(path.dirname(sourceWorktree));
    runGit(repoDir, ["worktree", "add", sourceWorktree, "release"]);
    await writeFile(path.join(sourceWorktree, "dirty.txt"), "dirty\n", "utf8");
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });

    await expect(
      service.prepareLaunchpadWorkspace({
        directoryKind: "directory",
        directoryLabel: "FixtureRepo",
        directoryPath: repoDir,
        excludedWorktreePaths: [sourceWorktree],
        workMode: "worktree",
        branchName: "release",
        worktreeBranchMode: "attached",
      }),
    ).rejects.toThrow(
      // The product surfaces the worktree path from git's porcelain output, which
      // is forward-slashed on Windows. Normalize the expected path the same way
      // (no-op on POSIX) so the substring match holds on every platform.
      `Cannot move branch release to a destination worktree because ${(await realpath(sourceWorktree)).replace(/\\/g, "/")} has uncommitted changes.`,
    );
    expect(runGit(sourceWorktree, ["branch", "--show-current"])).toBe("release");
  });

  it("passes the prepared git environment to worktree creation commands", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-git-env-"));
    cleanupPaths.push(repoDir);
    const preparedEnv = {
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
    } as NodeJS.ProcessEnv;
    const calls: Array<{
      args: string[];
      cwd: string;
      env?: NodeJS.ProcessEnv;
    }> = [];
    const runGit = vi.fn(
      async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => {
        calls.push({ args, cwd, env });
        if (args.join(" ") === "rev-parse --show-toplevel") {
          return repoDir;
        }
        if (args.join(" ") === "rev-parse --is-inside-work-tree") {
          return "true";
        }
        if (args.join(" ") === "branch --show-current") {
          return "main";
        }
        if (args.join(" ") === "rev-list --max-count=1 --all") {
          return "0123456789abcdef0123456789abcdef01234567";
        }
        if (args.join(" ") === "rev-parse --verify --quiet HEAD^{commit}") {
          return "0123456789abcdef0123456789abcdef01234567";
        }
        if (args.join(" ") === "rev-parse --verify main^{commit}") {
          return "0123456789abcdef0123456789abcdef01234567";
        }
        if (args[0] === "worktree" && args[1] === "add") {
          return "";
        }
        throw new Error(`Unexpected git command: ${args.join(" ")}`);
      },
    );
    const service = new GitDirectoryService({
      gitEnv: preparedEnv,
      resolveWorktreeStorage: () => "in-repo",
      runGit,
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "main",
    });

    expect(workspace.workMode).toBe("worktree");
    // The product passes the native worktree path to git, then forward-slashes it
    // for the returned `workspace.cwd`. Normalize the recorded git path arg the
    // same way (no-op on POSIX) so the comparison holds on Windows too.
    const normalizedCalls = calls.map((call) => ({
      ...call,
      args: call.args.map((arg) => arg.replace(/\\/g, "/")),
    }));
    expect(normalizedCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          args: ["worktree", "add", "--detach", workspace.cwd, "main"],
          cwd: repoDir,
          env: preparedEnv,
        }),
      ]),
    );
    expect(calls.every((call) => call.env === preparedEnv)).toBe(true);
  });

  it("creates a worktree under a user-home root when storage is user-home", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const homeDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-worktree-home-"));
    cleanupPaths.push(homeDir);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "user-home",
      homeDir,
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "main",
    });

    const expectedRoot = path.join(homeDir, ".pwragent", "worktrees");
    expect(
      toForwardSlashes(workspace.cwd!).startsWith(
        `${toForwardSlashes(expectedRoot)}/`,
      ),
    ).toBe(true);
    expect(path.basename(workspace.cwd!)).toBe(path.basename(repoDir));
  });

  it("creates Codex user-home worktrees under the Codex worktree root", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const homeDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-home-"));
    cleanupPaths.push(homeDir);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "user-home",
      homeDir,
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      backend: "codex",
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "main",
    });

    const expectedRoot = path.join(homeDir, ".codex", "worktrees");
    expect(
      toForwardSlashes(workspace.cwd!).startsWith(
        `${toForwardSlashes(expectedRoot)}/`,
      ),
    ).toBe(true);
    expect(path.basename(workspace.cwd!)).toBe(path.basename(repoDir));
  });

  it("creates Codex user-home worktrees under the selected Codex profile home", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const homeDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-home-"));
    cleanupPaths.push(homeDir);
    const codexHome = path.join(homeDir, "codex", "profiles", "work");
    const service = new GitDirectoryService({
      codexHome,
      resolveWorktreeStorage: () => "user-home",
      homeDir,
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      backend: "codex",
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "main",
    });

    const expectedRoot = path.join(codexHome, "worktrees");
    expect(
      toForwardSlashes(workspace.cwd!).startsWith(
        `${toForwardSlashes(expectedRoot)}/`,
      ),
    ).toBe(true);
    expect(path.basename(workspace.cwd!)).toBe(path.basename(repoDir));
  });

  it("records Codex owner metadata in the worktree git directory", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });
    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "main",
    });

    await service.recordCodexWorktreeOwnerThread({
      worktreePath: workspace.cwd!,
      threadId: "thread-1",
    });

    const ownerFile = runGit(workspace.cwd!, [
      "rev-parse",
      "--git-path",
      "codex-thread.json",
    ]);
    await expect(readFile(ownerFile, "utf8").then(JSON.parse)).resolves.toEqual({
      version: 1,
      ownerThreadId: "thread-1",
    });
  });

  it("computeWorktreePath advances the timestamp when the path already exists", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const fixedTimestamp = 1730000000000;
    const first = await computeWorktreePath({
      repoRoot: repoDir,
      storage: "in-repo",
      timestamp: fixedTimestamp,
    });
    await mkdir(first, { recursive: true });

    const second = await computeWorktreePath({
      repoRoot: repoDir,
      storage: "in-repo",
      timestamp: fixedTimestamp,
    });

    expect(second).not.toBe(first);
    expect(path.basename(second)).toBe(path.basename(first));
    expect(path.basename(path.dirname(second))).toBe(
      (fixedTimestamp + 1).toString(36),
    );
  });

  it("probes at most ten timestamp increments", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const fixedTimestamp = 1730000000000;

    for (
      let timestampIncrement = 0;
      timestampIncrement <= 10;
      timestampIncrement += 1
    ) {
      const allocated = await computeWorktreePath({
        repoRoot: repoDir,
        storage: "in-repo",
        timestamp: fixedTimestamp,
      });
      expect(path.basename(path.dirname(allocated))).toBe(
        (fixedTimestamp + timestampIncrement).toString(36),
      );
    }

    await expect(
      computeWorktreePath({
        repoRoot: repoDir,
        storage: "in-repo",
        timestamp: fixedTimestamp,
      }),
    ).rejects.toThrow("Unable to allocate a unique worktree path");
  });

  it("reserves distinct paths for concurrent allocations in the same millisecond", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const fixedTimestamp = 1730000000000;

    const [first, second] = await Promise.all([
      computeWorktreePath({
        repoRoot: repoDir,
        storage: "in-repo",
        timestamp: fixedTimestamp,
      }),
      computeWorktreePath({
        repoRoot: repoDir,
        storage: "in-repo",
        timestamp: fixedTimestamp,
      }),
    ]);

    expect(first).not.toBe(second);
    expect(path.basename(first)).toBe(path.basename(second));
    expect(
      [
        path.basename(path.dirname(first)),
        path.basename(path.dirname(second)),
      ].sort(),
    ).toEqual([
      fixedTimestamp.toString(36),
      (fixedTimestamp + 1).toString(36),
    ]);
  });

  it("creates distinct default-branch worktrees for concurrent starts from the same worktree", async () => {
    const repoDir = await realpath(await createFixtureRepo());
    cleanupPaths.push(repoDir);
    const source = path.join(repoDir, ".worktrees", "parent");
    runGit(repoDir, ["worktree", "add", "--detach", source, "release"]);
    runGit(source, ["commit", "--allow-empty", "-m", "Parent's unpublished commit"]);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });
    const fixedTimestamp = 1730000000000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedTimestamp);

    try {
      const launchpad = {
        directoryKind: "directory",
        directoryLabel: "FixtureRepo",
        directoryPath: source,
        workMode: "worktree",
        worktreeBase: "default_branch",
      } as const;
      const [first, second] = await Promise.all([
        service.prepareLaunchpadWorkspace(launchpad),
        service.prepareLaunchpadWorkspace(launchpad),
      ]);

      expect(first.workMode).toBe("worktree");
      expect(second.workMode).toBe("worktree");
      expect(first.cwd).toBeDefined();
      expect(second.cwd).toBeDefined();
      expect(first.cwd).not.toBe(second.cwd);
      expect([first.cwd, second.cwd]).not.toContain(toForwardSlashes(source));
      expect(
        [
          path.basename(path.dirname(first.cwd!)),
          path.basename(path.dirname(second.cwd!)),
        ].sort(),
      ).toEqual([
        fixedTimestamp.toString(36),
        (fixedTimestamp + 1).toString(36),
      ]);
      const base = runGit(repoDir, ["rev-parse", "main"]);
      expect(runGit(first.cwd!, ["rev-parse", "HEAD"])).toBe(base);
      expect(runGit(second.cwd!, ["rev-parse", "HEAD"])).toBe(base);
      await expect(service.prepareLaunchpadWorkspace({
        ...launchpad, directoryPath: second.cwd, workMode: "local",
      })).resolves.toMatchObject({ cwd: second.cwd, workMode: "local" });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("removes the worktree and prunes the empty hash parent on cleanup", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService({
      resolveWorktreeStorage: () => "in-repo",
    });

    const workspace = await service.prepareLaunchpadWorkspace({
      directoryKind: "directory",
      directoryLabel: "FixtureRepo",
      directoryPath: repoDir,
      workMode: "worktree",
      branchName: "release",
    });
    const worktreePath = workspace.cwd!;
    const hashParent = path.dirname(worktreePath);

    const results = await service.cleanupThreadWorktrees({
      gitBranch: undefined,
      observedGitBranch: undefined,
      linkedDirectories: [
        {
          id: "fixture",
          label: "FixtureRepo",
          path: repoDir,
          worktreePath,
          kind: "worktree",
        },
      ],
    });

    expect(results[0].removedWorktree).toBe(true);
    await expect(stat(worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(hashParent)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not use the workspace root as the cwd for workspace launchpads", async () => {
    const service = new GitDirectoryService();

    await expect(
      service.prepareLaunchpadWorkspace({
        directoryKind: "workspace",
        directoryLabel: "Workspaces",
        directoryPath: "/Users/test/.pwragent/projects",
        workMode: "local",
      }),
    ).resolves.toEqual({
      cwd: undefined,
      workMode: "local",
    });
  });

  /**
   * The status is the per-directory Git read that is already cached,
   * persisted and federated, so the one cross-machine fact about a
   * checkout rides along with it. See
   * `NavigationDirectoryGitStatus.originRepository`.
   */
  it("reports the origin remote as a normalized repository identity", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    runGit(repoDir, [
      "remote",
      "add",
      "origin",
      "git@github.com:PwrDrvr/PwrAgent.git",
    ]);
    const service = new GitDirectoryService({ runGit: runGitAsync });

    // Host, owner and repo, without the transport, the `.git`, or the
    // casing — so an SSH clone here and an HTTPS clone on another machine
    // resolve to the same string.
    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      originRepository: "github.com/pwrdrvr/pwragent",
    });
  });

  it("omits the repository identity for a checkout with no origin", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    const service = new GitDirectoryService({ runGit: runGitAsync });

    // Absent rather than empty: a row with no origin falls back to its
    // folder name for pooling, and "" is not a folder name.
    const status = await service.readDirectoryStatus({ path: repoDir });
    expect(status).toBeDefined();
    expect(status?.originRepository).toBeUndefined();
  });

  it("reports normalized configured remotes for fork and upstream matching", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    runGit(repoDir, ["remote", "add", "origin", "git@github.com:Fixture-Fork/disktree.git"]);
    runGit(repoDir, ["remote", "add", "upstream", "https://github.com/Fixture-Upstream/disktree.git"]);
    runGit(repoDir, ["remote", "add", "mirror", "ssh://git@github.com/fixture-upstream/disktree.git"]);
    runGit(repoDir, ["remote", "add", "local", "/tmp/fixture/disktree"]);
    runGit(repoDir, ["config", "remote.origin.pushurl", "https://github.com/unrelated/disktree.git"]);
    const service = new GitDirectoryService({ runGit: runGitAsync });

    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      originRepository: "github.com/fixture-fork/disktree",
      remoteRepositories: ["github.com/fixture-fork/disktree", "github.com/fixture-upstream/disktree"],
    });
  });

  it("reports a configured upstream even without an origin", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    runGit(repoDir, ["remote", "add", "upstream", "https://github.com/fixture-upstream/disktree.git"]);
    const service = new GitDirectoryService({ runGit: runGitAsync });
    const status = await service.readDirectoryStatus({ path: repoDir });

    expect(status?.originRepository).toBeUndefined();
    expect(status?.remoteRepositories).toEqual(["github.com/fixture-upstream/disktree"]);
  });

  it("uses only the first fetch URL per remote, excluding additional push destinations", async () => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/fixture-fork/disktree.git"]);
    runGit(repoDir, ["config", "--add", "remote.origin.url", "https://github.com/shared-push/disktree.git"]);
    runGit(repoDir, ["remote", "add", "upstream", "https://github.com/fixture-upstream/disktree.git"]);
    runGit(repoDir, ["config", "--add", "remote.upstream.url", "https://github.com/shared-push/disktree.git"]);
    const service = new GitDirectoryService({ runGit: runGitAsync });

    await expect(service.readDirectoryStatus({ path: repoDir })).resolves.toMatchObject({
      originRepository: "github.com/fixture-fork/disktree",
      remoteRepositories: ["github.com/fixture-fork/disktree", "github.com/fixture-upstream/disktree"],
    });
  });

  it.each([
    "/tmp/fixture/disktree.git", "../fixture/disktree.git", "C:\\src\\disktree.git",
    "file:///tmp/fixture/disktree.git", "\\\\fixture-server\\share\\disktree.git",
    "",
  ])("does not use a later push URL when the first fetch URL is machine-local or empty: %s", async (fetchUrl) => {
    const repoDir = await createFixtureRepo();
    cleanupPaths.push(repoDir);
    runGit(repoDir, ["config", "remote.origin.url", fetchUrl]);
    runGit(repoDir, ["config", "--add", "remote.origin.url", "https://github.com/shared-push/disktree.git"]);
    const service = new GitDirectoryService({ runGit: runGitAsync });
    const status = await service.readDirectoryStatus({ path: repoDir });

    expect(status).toBeDefined();
    expect(status?.originRepository).toBeUndefined();
    expect(status?.remoteRepositories).toBeUndefined();
  });
});
