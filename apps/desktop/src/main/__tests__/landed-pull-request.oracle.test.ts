import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  effectiveBaseAheadCommitCount,
  effectiveUnpushedCommitCount,
  resolveLandedPullRequest,
} from "@pwragent/shared/landed-pull-request";
import { probeWorktreeWorkingState } from "../app-server/git-working-state-service";
import { defaultThreadGitRunner, readCommitPushPlan } from "../app-server/thread-git-actions";
import { isolateProcessGitEnvironment, runIsolatedGit } from "./helpers/isolated-git";

const COMMIT = [
  "-c", "commit.gpgsign=false",
  "-c", "user.name=Fixture",
  "-c", "user.email=fixture@example.invalid",
];
const git = async (cwd: string, ...args: string[]) => (await runIsolatedGit(cwd, args)).stdout.trim();

async function createRepoFixture(prefix: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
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
  await writeFile(path.join(upstream, "base.txt"), "initial\n");
  await git(upstream, "add", "base.txt");
  await git(upstream, ...COMMIT, "commit", "-m", "initial");
  await git(upstream, "remote", "add", "origin", origin);
  await git(upstream, "push", "-q", "origin", "main");
  await git(root, "clone", "-q", origin, work);
  await git(work, "checkout", "-q", "-b", "feat/landed-work");
  await writeFile(path.join(work, "a.txt"), "first commit\n");
  await git(work, "add", "a.txt");
  await git(work, ...COMMIT, "commit", "-m", "feat: first");
  await writeFile(path.join(work, "b.txt"), "second commit\n");
  await git(work, "add", "b.txt");
  await git(work, ...COMMIT, "commit", "-m", "feat: second");
  await git(work, "push", "-q", "-u", "origin", "feat/landed-work");
  const prHeadSha = await git(work, "rev-parse", "HEAD");
  return { origin, upstream, work, prHeadSha };
}

function mergedPrFor(headSha: string, branch = "feat/landed-work"): PrSummary {
  return {
    provider: "github.com",
    org: "pwrdrvr",
    repo: "dormer",
    number: 114,
    headRefName: branch,
    baseRefName: "main",
    headSha,
    commitShas: [headSha],
    state: "passing",
    checkState: "passing",
    lifecycleState: "merged",
    mergedAt: 1798092984000,
    url: "https://github.com/pwrdrvr/dormer/pull/114",
  };
}

describe("landed pull request real-git oracle", () => {
  it.each(["squash", "rebase", "merge"] as const)(
    "detects a %s-merged PR whose remote branch was pruned, then resumes reporting new commits",
    async (method) => {
      const { upstream, work, prHeadSha } = await createRepoFixture(`pwragent-landed-${method}-`);
      await git(upstream, "fetch", "-q", "origin");

      if (method === "squash") {
        await git(upstream, "merge", "--squash", "origin/feat/landed-work");
        await git(upstream, ...COMMIT, "commit", "-m", "feat: landed work (#114)");
      } else if (method === "rebase") {
        // Advance main before replaying each PR commit so cherry-pick produces
        // new commit SHAs, matching a GitHub rebase merge onto an updated base.
        await writeFile(path.join(upstream, "before-rebase.txt"), "main moved\n");
        await git(upstream, "add", "before-rebase.txt");
        await git(upstream, ...COMMIT, "commit", "-m", "chore: concurrent main commit");
        const commits = (await git(upstream, "rev-list", "--reverse", "main~1..origin/feat/landed-work"))
          .split(/\r?\n/)
          .filter(Boolean);
        for (const sha of commits) {
          await git(upstream, ...COMMIT, "cherry-pick", sha);
        }
      } else {
        await git(upstream, ...COMMIT, "merge", "--no-ff", "origin/feat/landed-work", "-m", "Merge pull request #114");
      }
      // Advance main past the merge and delete the remote feature branch.
      await writeFile(path.join(upstream, "after.txt"), "later on main\n");
      await git(upstream, "add", "after.txt");
      await git(upstream, ...COMMIT, "commit", "-m", "chore: later commit on main");
      await git(upstream, "push", "-q", "origin", "main");
      await git(upstream, "push", "-q", "origin", "--delete", "feat/landed-work");
      await git(work, "fetch", "-q", "--prune", "origin");

      const pr = mergedPrFor(prHeadSha);
      const state = await probeWorktreeWorkingState(work, {
        acceptedPushedCommitShas: [prHeadSha],
      });
      expect(state).toBeDefined();
      expect(state?.headCommit).toBe(prHeadSha);
      expect(state?.unpushedCommits).toBe(0);
      if (method !== "merge") {
        // Raw git ancestry still thinks the squashed/rebased commits are ahead.
        expect(state?.baseAheadCommitCount).toBe(2);
      }

      // Shared landed predicate recognizes all three merge methods.
      expect(resolveLandedPullRequest({
        prs: [pr],
        gitWorkingState: state,
        branch: "feat/landed-work",
      })).toBe(pr);
      expect(effectiveBaseAheadCommitCount({
        prs: [pr],
        gitWorkingState: state,
        branch: "feat/landed-work",
      })).toBe(0);
      expect(effectiveUnpushedCommitCount({
        prs: [pr],
        gitWorkingState: state,
        branch: "feat/landed-work",
      })).toBe(0);

      // Commit & push plan also reports 0 unpushed commits once PR heads are supplied.
      const planAtMergedHead = await readCommitPushPlan(defaultThreadGitRunner, work, {
        acceptedPushedCommitShas: [prHeadSha],
      });
      expect(planAtMergedHead.remotes[0]?.unpushedCommits).toBe(0);

      // Adding a new local commit moves HEAD off pr.headSha -> immediately reported again.
      await writeFile(path.join(work, "follow-up.txt"), "new work\n");
      await git(work, "add", "follow-up.txt");
      await git(work, ...COMMIT, "commit", "-m", "feat: follow-up after merge");
      const newHeadSha = await git(work, "rev-parse", "HEAD");
      expect(newHeadSha).not.toBe(prHeadSha);

      const afterCommitState = await probeWorktreeWorkingState(work, {
        acceptedPushedCommitShas: [prHeadSha],
      });
      expect(afterCommitState?.headCommit).toBe(newHeadSha);
      expect(afterCommitState?.unpushedCommits).toBe(1);
      expect(resolveLandedPullRequest({
        prs: [pr],
        gitWorkingState: afterCommitState,
        branch: "feat/landed-work",
      })).toBeUndefined();

      const planAfterNewCommit = await readCommitPushPlan(defaultThreadGitRunner, work, {
        acceptedPushedCommitShas: [prHeadSha],
      });
      expect(planAfterNewCommit.remotes[0]?.unpushedCommits).toBe(1);
    },
  );
});
