import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { probeWorktreeWorkingState } from "../app-server/git-working-state-service";
import { isolateProcessGitEnvironment, runIsolatedGit } from "./helpers/isolated-git";

const COMMIT = ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
const git = async (cwd: string, ...args: string[]) => (await runIsolatedGit(cwd, args)).stdout.trim();

// Real Git is the oracle. A new worktree starts as a detached HEAD on the tip
// of origin/main; the thread card reads its drift to decide whether to rebase
// before a PR. A local search over 200 generated sequences of remote commits,
// fetches, HEAD commits, detaches, branches, pushes and local-main updates
// found the probe agreeing with `rev-list --left-right --count` every time;
// this keeps the operator's own sequence.
it("measures a fresh detached HEAD as even with main, then behind once main moves and is fetched", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-detached-base-"));
  const restoreEnv = isolateProcessGitEnvironment(root);
  onTestFinished(async () => {
    restoreEnv();
    await rm(root, { recursive: true, force: true });
  });
  const origin = path.join(root, "origin.git");
  const upstream = path.join(root, "upstream");
  const work = path.join(root, "work");
  await mkdir(upstream);
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(upstream, "init", "-q", "-b", "main");
  await git(upstream, ...COMMIT, "commit", "--allow-empty", "-m", "root");
  await git(upstream, "remote", "add", "origin", origin);
  await git(upstream, "push", "-q", "origin", "main");
  await git(root, "clone", "-q", origin, work);
  await git(work, "checkout", "-q", "--detach", "origin/main");

  const drift = async () => {
    const state = await probeWorktreeWorkingState(work);
    return { base: state?.baseBranch, ahead: state?.baseAheadCommitCount, behind: state?.baseBehindCommitCount };
  };
  expect(await drift()).toEqual({ base: "main", ahead: 0, behind: 0 });

  for (const message of ["one", "two"]) {
    await git(upstream, ...COMMIT, "commit", "--allow-empty", "-m", message);
  }
  await git(upstream, "push", "-q", "origin", "main");
  // Not fetched yet: the drift is only as current as origin/main.
  expect(await drift()).toEqual({ base: "main", ahead: 0, behind: 0 });
  await git(work, "fetch", "-q", "origin");
  expect(await drift()).toEqual({ base: "main", ahead: 0, behind: 2 });
});
