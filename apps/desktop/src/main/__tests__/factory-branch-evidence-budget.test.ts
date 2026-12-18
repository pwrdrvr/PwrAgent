import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as gitExecutable from "../app-server/git-executable";
import { readFactoryCleanCandidate, readFactoryIntegrationTarget } from "../factory/factory-branch-evidence";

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

async function createRepoFixture(options: { repository?: string; branch?: string } = {}) {
  const repository = options.repository ?? "pwrdrvr/synthetic";
  const branch = options.branch ?? "factory/fixture";
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-factory-git-budget-")));
  roots.push(root);
  const project = path.join(root, "project");
  const worktree = path.join(root, "worktree");
  await mkdir(project);
  await rawGit(project, ["init", "--template=", "-b", "main"]);
  await writeFile(path.join(project, "README.md"), "base\n");
  await rawGit(project, ["add", "README.md"]);
  await rawGit(project, ["commit", "-m", "base"]);
  const baseOid = await rawGit(project, ["rev-parse", "HEAD"]);
  await rawGit(project, ["worktree", "add", "-b", branch, worktree]);
  await writeFile(path.join(worktree, "candidate.txt"), "candidate\n");
  await rawGit(worktree, ["add", "candidate.txt"]);
  await rawGit(worktree, ["commit", "-m", "candidate"]);
  const headOid = await rawGit(worktree, ["rev-parse", "HEAD"]);
  await rawGit(project, ["remote", "add", "origin", `https://github.com/${repository}.git`]);
  await rawGit(project, ["update-ref", "refs/remotes/origin/main", baseOid]);
  return { root, project, worktree, repository, branch, baseOid, headOid };
}

describe("factory branch evidence Git read budgets and oracles", () => {
  it("bounds Git spawns for clean-candidate and integration-target reads across growing ref counts", async () => {
    const f = await createRepoFixture();
    const spy = vi.spyOn(gitExecutable, "runGitCommand");

    for (const refCount of [16, 32, 64]) {
      const updates = Array.from({ length: refCount }, (_, i) => `update refs/heads/unrelated/${i} ${f.headOid}\n`).join("");
      await gitExecutable.runGitCommand(f.project, ["update-ref", "--stdin"], { input: updates });

      spy.mockClear();
      const target = await readFactoryIntegrationTarget(f.project, "refs/remotes/origin/main", `github.com/${f.repository}`);
      expect(target).toEqual({ oid: f.baseOid, branch: "main" });
      const targetArgs = spy.mock.calls.map(([, args]) => args);
      expect(targetArgs.length).toBeLessThanOrEqual(2);
      expect(targetArgs.filter(([cmd]) => cmd === "remote")).toHaveLength(0);
      expect(targetArgs.filter(([cmd]) => cmd === "check-ref-format")).toHaveLength(0);

      spy.mockClear();
      const headTarget = await readFactoryIntegrationTarget(f.project, "refs/heads/main", `github.com/${f.repository}`);
      expect(headTarget).toEqual({ oid: f.baseOid, branch: "main" });
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);

      spy.mockClear();
      const candidate = await readFactoryCleanCandidate(
        f.project,
        f.repository,
        { branch: f.branch, baseRef: "refs/remotes/origin/main" },
        f.worktree,
      );
      expect(candidate).toEqual({ state: "clean", headOid: f.headOid, baseOid: f.baseOid, baseBranch: "main" });
      const candidateArgs = spy.mock.calls.map(([, args]) => args);
      expect(candidateArgs.length).toBeLessThanOrEqual(9);
      expect(candidateArgs.filter(([cmd]) => cmd === "remote")).toHaveLength(0);
      expect(candidateArgs.filter(([cmd]) => cmd === "check-ref-format")).toHaveLength(0);
      expect(candidateArgs.filter(([cmd]) => cmd === "for-each-ref")).toHaveLength(2);
      expect(candidateArgs.filter(([cmd]) => cmd === "symbolic-ref")).toHaveLength(1);
    }
  });

  it("matches real git check-ref-format on valid and invalid Factory refs", async () => {
    const f = await createRepoFixture();
    const cases = [
      "refs/heads/main",
      "refs/heads/feature/a+b-c_1.2",
      "refs/heads/at@sign",
      "refs/remotes/origin/main",
      "refs/remotes/origin/release/v1.0",
      "refs/heads/bad*glob",
      "refs/heads/bad?glob",
      "refs/heads/bad[glob",
      "refs/heads/bad..dots",
      "refs/heads/bad@{brace}",
      "refs/heads/.leading-dot",
      "refs/heads/trailing-dot.",
      "refs/heads/ends.lock",
      "refs/heads/mid.lock/sub",
      "refs/heads/double//slash",
      "/refs/heads/leading-slash",
      "refs/heads/trailing-slash/",
      "refs/heads/with space",
      "refs/heads/with~tilde",
      "refs/heads/with^caret",
      "refs/heads/with:colon",
      "refs/heads/with\\backslash",
      "refs/heads/ctrl\x01char",
      "singlelevel",
      "@",
      "",
    ];

    for (const ref of cases) {
      let gitValid = true;
      try {
        await rawGit(f.project, ["check-ref-format", ref]);
      } catch {
        gitValid = false;
      }
      if (gitValid) {
        await expect(readFactoryIntegrationTarget(f.project, ref, `github.com/${f.repository}`)).resolves.not.toThrow();
      } else {
        await expect(readFactoryIntegrationTarget(f.project, ref, `github.com/${f.repository}`)).rejects.toThrow("Select a valid Factory Git ref.");
      }
    }
  });

  it("fails closed when extensions.worktreeConfig gives the linked worktree a different origin", async () => {
    const f = await createRepoFixture();
    await rawGit(f.project, ["config", "extensions.worktreeConfig", "true"]);
    // Keep the single local remote.origin.url intact so only hasWorktreeConfig
    // disables origin sharing when worktree-local config rewrites origin.
    await rawGit(f.worktree, [
      "config", "--worktree",
      "url.https://github.com/other/fork.git.insteadOf",
      `https://github.com/${f.repository}.git`,
    ]);

    expect(await rawGit(f.project, ["remote", "get-url", "--", "origin"])).toBe(`https://github.com/${f.repository}.git`);
    expect(await rawGit(f.worktree, ["remote", "get-url", "--", "origin"])).toBe("https://github.com/other/fork.git");
    const candidate = await readFactoryCleanCandidate(
      f.project,
      f.repository,
      { branch: f.branch, baseRef: "refs/remotes/origin/main" },
      f.worktree,
    );
    expect(candidate).toEqual({ state: "unverified" });
  });

  it("matches git remote get-url when url.<base>.insteadOf rewrites the remote", async () => {
    const f = await createRepoFixture();
    await rawGit(f.project, ["remote", "set-url", "origin", "gh:pwrdrvr/synthetic.git"]);
    await rawGit(f.project, ["config", "url.https://github.com/.insteadOf", "gh:"]);

    const target = await readFactoryIntegrationTarget(f.project, "refs/remotes/origin/main", `github.com/${f.repository}`);
    expect(target).toEqual({ oid: f.baseOid, branch: "main" });

    const candidate = await readFactoryCleanCandidate(
      f.project,
      f.repository,
      { branch: f.branch, baseRef: "refs/remotes/origin/main" },
      f.worktree,
    );
    expect(candidate).toEqual({ state: "clean", headOid: f.headOid, baseOid: f.baseOid, baseBranch: "main" });

    // Rewriting away from the expected repository must fail closed.
    await rawGit(f.project, ["config", "--unset-all", "url.https://github.com/.insteadOf"]);
    await rawGit(f.project, ["config", "url.https://github.com/other/elsewhere.git.insteadOf", "gh:pwrdrvr/synthetic.git"]);
    expect(await readFactoryIntegrationTarget(f.project, "refs/remotes/origin/main", `github.com/${f.repository}`)).toBeUndefined();
  });

  it("matches git remote get-url when includeIf onbranch or mid-segment gitdir wildcard overrides the worktree origin", async () => {
    const f = await createRepoFixture({ repository: "example/synthetic" });
    const home = path.join(f.root, "home");
    await mkdir(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const worktreeConfig = path.join(f.root, "worktree-origin.gitconfig");
    // Global includeIf precedes local config in `git remote get-url`, while the
    // single local remote.origin.url stays intact so only hasRelevantConditionalIncludes
    // can disable shareWorktreeOrigin.
    await writeFile(worktreeConfig, "[remote \"origin\"]\n\turl = https://github.com/other/fork.git\n");

    try {
      // 1. onbranch:<worktree-branch> matches only the worktree, not project (on main).
      await writeFile(path.join(home, ".gitconfig"), [
        `[includeIf "onbranch:${f.branch}"]`,
        `\tpath = ${worktreeConfig.replaceAll("\\", "/")}`,
        "",
      ].join("\n"));
      expect(await rawGit(f.project, ["remote", "get-url", "--", "origin"])).toBe(`https://github.com/${f.repository}.git`);
      expect(await rawGit(f.worktree, ["remote", "get-url", "--", "origin"])).toBe("https://github.com/other/fork.git");
      expect(await readFactoryCleanCandidate(
        f.project,
        f.repository,
        { branch: f.branch, baseRef: "refs/remotes/origin/main" },
        f.worktree,
      )).toEqual({ state: "unverified" });

      // 2. Mid-segment wildcard in gitdir: pattern (pro*/.git/worktrees/) matches only the worktree.
      const projectDir = f.project.replaceAll("\\", "/");
      const midWildcardPattern = `${path.dirname(projectDir).replaceAll("\\", "/")}/${path.basename(projectDir).slice(0, 3)}*/.git/worktrees/`;
      await writeFile(path.join(home, ".gitconfig"), [
        `[includeIf "gitdir:${midWildcardPattern}"]`,
        `\tpath = ${worktreeConfig.replaceAll("\\", "/")}`,
        "",
      ].join("\n"));
      expect(await rawGit(f.project, ["remote", "get-url", "--", "origin"])).toBe(`https://github.com/${f.repository}.git`);
      expect(await rawGit(f.worktree, ["remote", "get-url", "--", "origin"])).toBe("https://github.com/other/fork.git");
      expect(await readFactoryCleanCandidate(
        f.project,
        f.repository,
        { branch: f.branch, baseRef: "refs/remotes/origin/main" },
        f.worktree,
      )).toEqual({ state: "unverified" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("matches git remote get-url first-URL precedence when multiple remote.origin.url entries exist", async () => {
    const f = await createRepoFixture();
    await rawGit(f.project, ["config", "--add", "remote.origin.url", "https://github.com/other/second.git"]);

    const effective = await rawGit(f.project, ["remote", "get-url", "--", "origin"]);
    expect(effective).toBe(`https://github.com/${f.repository}.git`);
    expect(await readFactoryIntegrationTarget(f.project, "refs/remotes/origin/main", `github.com/${f.repository}`)).toEqual({
      oid: f.baseOid,
      branch: "main",
    });
  });

  it("returns unverified with bounded for-each-ref when a missing ref has many child refs", async () => {
    const f = await createRepoFixture();
    const children = Array.from({ length: 32 }, (_, i) => `update refs/heads/missing-prefix/${i} ${f.headOid}\n`).join("");
    await gitExecutable.runGitCommand(f.project, ["update-ref", "--stdin"], { input: children });

    const candidate = await readFactoryCleanCandidate(
      f.project,
      f.repository,
      { branch: "missing-prefix", baseRef: "refs/remotes/origin/main" },
      f.worktree,
    );
    expect(candidate).toEqual({ state: "unverified" });
  });

  it.each(["head", "base", "origin"] as const)("still fails closed when %s drifts during the clean check", async (drift) => {
    const f = await createRepoFixture();
    const realRunGit = gitExecutable.runGitCommand;
    let drifted = false;
    vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (cwd, args, options) => {
      const result = await realRunGit(cwd, args, options);
      if (!drifted && args.includes("status")) {
        drifted = true;
        if (drift === "head") {
          await rawGit(f.worktree, ["commit", "--allow-empty", "-m", "late commit"]);
        } else if (drift === "base") {
          await rawGit(f.project, ["update-ref", "refs/remotes/origin/main", f.headOid]);
        } else {
          await rawGit(f.project, ["remote", "set-url", "origin", "https://github.com/other/moved.git"]);
        }
      }
      return result;
    });

    const candidate = await readFactoryCleanCandidate(
      f.project,
      f.repository,
      { branch: f.branch, baseRef: "refs/remotes/origin/main" },
      f.worktree,
    );
    expect(candidate).toEqual({ state: "unverified" });
  });
});
