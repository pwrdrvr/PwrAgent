import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { GitDirectoryService } from "../app-server/git-directory-service";
import * as gitExecutable from "../app-server/git-executable";
import { bundledGitExecutable } from "../bundled-git";
import { gitSubprocessDiagnostics } from "../diagnostics/git-subprocess-diagnostics";
import { GitLaunchCircuitBreaker } from "../git-info/git-launch-circuit-breaker";
import { isolateProcessGitEnvironment, runIsolatedGitSync } from "./helpers/isolated-git";

async function isolatedGitRoot() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-directory-status-budget-")));
  const restore = isolateProcessGitEnvironment(root);
  onTestFinished(async () => {
    restore();
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function trackedWorktree() {
  const root = await isolatedGitRoot();
  const git = (cwd: string, ...args: string[]) => runIsolatedGitSync(cwd, args).trim();
  git(root, "init", "-b", "main");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "base");
  const base = git(root, "rev-parse", "HEAD");
  git(root, "remote", "add", "origin", "https://github.com/fixture/project.git");
  git(root, "update-ref", "refs/remotes/origin/main", base);
  git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const checkout = path.join(root, "linked");
  git(root, "worktree", "add", "-b", "topic", checkout);
  git(checkout, "branch", "--set-upstream-to=origin/main");
  git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "ahead");
  const nested = path.join(checkout, "nested");
  await mkdir(nested);
  await writeFile(path.join(nested, "dirty.txt"), "untracked");
  return { path: checkout };
}

const runBundledGit = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
  execFileSync(bundledGitExecutable(), ["-C", cwd, ...args],
    { encoding: "utf8", env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] }).trim();

it.skipIf(process.platform === "win32")("observes a tracked directory once per concurrent cold load and preserves native status", async () => {
  const directory = await trackedWorktree();
  const direct = new GitDirectoryService({ runGit: runBundledGit });
  const oracle = await direct.readDirectoryStatus(directory);
  expect(oracle).toMatchObject({ currentBranch: "topic", defaultBranch: "main", upstreamBranch: "origin/main", ahead: 1, behind: 0, syncState: "ahead" });

  using launches = vi.spyOn(gitSubprocessDiagnostics, "startGit");
  const service = new GitDirectoryService();
  await expect(Promise.all([service.readDirectoryStatus(directory), service.readDirectoryStatus(directory)]))
    .resolves.toEqual([oracle, oracle]);
  await expect(service.readDirectoryStatus(directory)).resolves.toEqual(oracle);
  expect(launches.mock.calls.filter(([, , purpose]) => purpose === "directory-status")).toHaveLength(9);
});

it.skipIf(process.platform === "win32")("retains a selected Git wrapper's checkout and sync authority", async () => {
  const directory = await trackedWorktree();
  const wrapper = path.join(directory.path, "git-wrapper");
  // The wrapper redirects this checkout to the main worktree.
  await writeFile(wrapper, [
    "#!/bin/sh",
    'if [ "$1" = "-C" ] && [ "$2" = "$FIXTURE_CHECKOUT" ]; then shift 2; set -- -C "$FIXTURE_MAIN" "$@"; fi',
    'exec "$FIXTURE_GIT" "$@"',
  ].join("\n"), { mode: 0o755 });
  const env = { ...process.env, PWRAGENT_GIT_PATH: wrapper, FIXTURE_GIT: bundledGitExecutable(),
    FIXTURE_CHECKOUT: directory.path, FIXTURE_MAIN: path.dirname(directory.path) };
  const oracle = await new GitDirectoryService({ gitEnv: env, runGit: async (cwd, args) =>
    execFileSync(wrapper, ["-C", cwd, ...args], { encoding: "utf8", env }).trim(),
  }).readDirectoryStatus(directory);

  using launches = vi.spyOn(gitSubprocessDiagnostics, "startGit");
  await expect(new GitDirectoryService({ gitEnv: env }).readDirectoryStatus(directory)).resolves.toEqual(oracle);
  expect(oracle).toMatchObject({ currentBranch: "main", defaultBranch: "main" });
  expect(launches.mock.calls.some(([, args]) => args.includes("--path-format=absolute"))).toBe(false);
});

it.skipIf(process.platform === "win32").each([
  { probe: "upstream", deniedArg: "@{upstream}", knownUpstream: undefined },
  { probe: "ahead/behind", deniedArg: "--left-right", knownUpstream: "origin/main" },
])("keeps directory metadata and retries when the circuit blocks the $probe probe", async ({ deniedArg, knownUpstream }) => {
  const directory = await trackedWorktree();
  let now = performance.now();
  using _clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const maxLaunches = 400;
  const breaker = new GitLaunchCircuitBreaker({ now: () => now, maxLaunches, onLog: () => {} });
  const launched = vi.fn(runBundledGit);
  const service = new GitDirectoryService({
    runGit: async (cwd, args, env) => {
      if (args.includes(deniedArg) && breaker.status().totalTrips === 0) {
        for (let remaining = maxLaunches - breaker.status().windowLaunches; remaining > 0; remaining--) {
          breaker.admit({ cwd, args: ["status"] });
        }
      }
      breaker.admit({ cwd, args });
      return await launched(cwd, args, env);
    },
  });

  const interrupted = await service.readDirectoryStatus(directory);
  expect(interrupted).toMatchObject({ syncState: "status-unavailable", currentBranch: "topic",
    originRepository: "github.com/fixture/project",
    branches: expect.arrayContaining(["main", "topic"]) });
  expect(interrupted?.upstreamBranch).toBe(knownUpstream);
  expect(interrupted?.ahead).toBeUndefined();
  expect(interrupted?.behind).toBeUndefined();
  expect(breaker.status().open).toBe(true);
  const coldStarts = launched.mock.calls.length;
  await expect(service.readDirectoryStatus(directory)).resolves.toEqual(interrupted);
  expect(launched.mock.calls).toHaveLength(coldStarts);
  now += 5_001;
  expect(breaker.status().open).toBe(false);
  await expect(service.readDirectoryStatus(directory)).resolves.toMatchObject({ syncState: "ahead", ahead: 1, behind: 0 });
  expect(breaker.status().windowLaunches).toBe(launched.mock.calls.length - coldStarts);
  expect(breaker.status().windowLaunches).toBeGreaterThan(0);
});

it.skipIf(process.platform === "win32").each(["timeout", "incomplete output"])(
  "keeps sync unknown when the commit comparison ends with %s", async (failure) => {
    const directory = await trackedWorktree();
    const service = new GitDirectoryService({
      runGit: async (cwd, args, env) => {
        if (!args.includes("--left-right")) return await runBundledGit(cwd, args, env);
        if (failure === "timeout") throw Object.assign(new Error("fixture timed out"), { killed: true });
        return "1";
      },
    });
    const result = await service.readDirectoryStatus(directory);
    expect(result).toMatchObject({ currentBranch: "topic", upstreamBranch: "origin/main", syncState: "status-unavailable" });
    expect(result?.ahead).toBeUndefined();
    expect(result?.behind).toBeUndefined();
  },
);

it.skipIf(process.platform === "win32")("distinguishes a failed upstream read from a checkout without an upstream", async () => {
  const directory = await trackedWorktree();
  const service = new GitDirectoryService({
    cacheTtlMs: 0,
    runGit: async (cwd, args, env) => {
      if (args.includes("@{upstream}")) throw Object.assign(new Error("upstream timed out"), { killed: true });
      return await runBundledGit(cwd, args, env);
    },
  });
  await expect(service.readDirectoryStatus(directory)).resolves.toMatchObject({
    currentBranch: "topic", syncState: "status-unavailable", statusUnavailableReason: "upstream timed out",
  });
  await runBundledGit(directory.path, ["branch", "--unset-upstream"]);
  await expect(new GitDirectoryService().readDirectoryStatus(directory)).resolves.toMatchObject({
    currentBranch: "topic", syncState: "untracked",
  });
});

it.skipIf(process.platform === "win32").each([
  { pathKind: "worktree", checkoutPath: "directory\n/checkout", adminPath: "admin" },
  { pathKind: "Git directory", checkoutPath: "checkout", adminPath: "admin\ntrue" },
])("keeps the full root of an unborn checkout with a newline in its $pathKind path", async ({ checkoutPath, adminPath }) => {
  const root = await isolatedGitRoot();
  const checkout = path.join(root, checkoutPath);
  await mkdir(checkout, { recursive: true });
  runIsolatedGitSync(checkout, ["init", "-b", "main", "--separate-git-dir", path.join(root, adminPath)]);

  const directory = { path: checkout };
  const oracle = await new GitDirectoryService({ runGit: runBundledGit }).readDirectoryStatus(directory);
  expect(oracle).toMatchObject({ syncState: "untracked", worktreeCreationAvailable: false });
  await expect(new GitDirectoryService().readDirectoryStatus(directory)).resolves.toEqual(oracle);
});

it.skipIf(process.platform === "win32")("does not repeat Git discovery when the bundled directory probe times out", async () => {
  const directory = await trackedWorktree();
  const run = gitExecutable.runGitCommand;
  using commands = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (...args) => {
    if (args[1].includes("--path-format=absolute")) {
      throw Object.assign(new Error("fixture mount timed out"), { code: "ETIMEDOUT", killed: true });
    }
    return await run(...args);
  });
  await expect(new GitDirectoryService().readDirectoryStatus(directory)).resolves.toMatchObject({
    syncState: "status-unavailable", statusUnavailableReason: "fixture mount timed out",
  });
  expect(commands).toHaveBeenCalledOnce();
});
