import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { readLocalHeadPastPrHead } from "../pr-status/local-pr-head";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * A repository on `feature` with two commits, the first pushed to `origin`
 * and the second not yet; returns both heads.
 */
async function repoWithTwoCommits() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-local-pr-head-"));
  tempDirs.push(root);
  const repo = path.join(root, "work");
  const remote = path.join(root, "remote.git");
  await execFileAsync("git", ["init", "-q", "--bare", remote]);
  await execFileAsync("git", ["init", "-q", "-b", "feature", repo]);
  const git = async (...args: string[]) =>
    (await execFileAsync("git", ["-C", repo, ...args])).stdout.trim();
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test User");
  await git("remote", "add", "origin", remote);
  await writeFile(path.join(repo, "file.txt"), "one\n");
  await git("add", "file.txt");
  await git("commit", "-m", "one");
  await git("push", "-q", "-u", "origin", "feature");
  const pushed = await git("rev-parse", "HEAD");
  await writeFile(path.join(repo, "file.txt"), "two\n");
  await git("commit", "-am", "two");
  const local = await git("rev-parse", "HEAD");
  return { repo, git, pushed, local };
}

describe("readLocalHeadPastPrHead", () => {
  it("returns the checkout head once it is pushed past the cached PR head", async () => {
    const { repo, git, pushed, local } = await repoWithTwoCommits();
    await git("push", "-q", "origin", "feature");
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: pushed, headRefName: "feature",
    })).resolves.toBe(local);
    await expect(readLocalHeadPastPrHead({ directories: [repo], cachedHeadSha: pushed }))
      .resolves.toBe(local);
  });

  it("returns nothing for a local commit the forge will never see", async () => {
    const { repo, git, pushed } = await repoWithTwoCommits();
    // Committed past the PR head, never pushed: no new CI result is coming.
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: pushed, headRefName: "feature",
    })).resolves.toBeUndefined();
    await expect(readLocalHeadPastPrHead({ directories: [repo], cachedHeadSha: pushed }))
      .resolves.toBeUndefined();
    // Pushed only to another branch: the PR's branch still has the old head.
    await git("push", "-q", "origin", "HEAD:refs/heads/scratch");
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: pushed, headRefName: "feature",
    })).resolves.toBeUndefined();
  });

  it("returns nothing at the cached head, behind it, or on another branch", async () => {
    const { repo, git, pushed, local } = await repoWithTwoCommits();
    await expect(readLocalHeadPastPrHead({ directories: [repo], cachedHeadSha: local }))
      .resolves.toBeUndefined();
    // Another branch's checkout is not this PR's.
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: pushed, headRefName: "other",
    })).resolves.toBeUndefined();
    // Behind: someone else pushed the cached head after this checkout.
    await git("checkout", "-q", pushed);
    await expect(readLocalHeadPastPrHead({ directories: [repo], cachedHeadSha: local }))
      .resolves.toBeUndefined();
  });

  it("returns nothing when Git cannot read the directory or knows no such head", async () => {
    const { repo } = await repoWithTwoCommits();
    await expect(readLocalHeadPastPrHead({
      directories: [path.join(repo, "missing")], cachedHeadSha: "a".repeat(40),
    })).resolves.toBeUndefined();
    // A head this checkout never fetched is not an ancestor it can prove.
    await expect(readLocalHeadPastPrHead({ directories: [repo], cachedHeadSha: "a".repeat(40) }))
      .resolves.toBeUndefined();
    await expect(readLocalHeadPastPrHead({ directories: [repo], cachedHeadSha: "not-a-sha" }))
      .resolves.toBeUndefined();
  });

  it("recognizes a renamed local branch pushed directly to the PR remote ref", async () => {
    const { repo, git, pushed } = await repoWithTwoCommits();
    // Mirror working on a Dependabot PR from a local branch named `codex/pr-777`.
    await git("checkout", "-q", "-b", "codex/pr-777", pushed);
    await writeFile(path.join(repo, "file.txt"), "three\n");
    await git("commit", "-am", "three");
    const renamedHead = await git("rev-parse", "HEAD");
    // Before pushing to the PR's remote ref, it must not count as pushed.
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: pushed, headRefName: "feature",
    })).resolves.toBeUndefined();
    await git("push", "-q", "origin", "HEAD:refs/heads/feature");
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: pushed, headRefName: "feature",
    })).resolves.toBe(renamedHead);
  });

  it("recognizes a rebased force-push even when cachedHeadSha is no longer an ancestor", async () => {
    const { repo, git, pushed } = await repoWithTwoCommits();
    // Create an unrelated base commit on main, rebase onto it, and force-push.
    await git("checkout", "-q", "-b", "codex/pr-777", pushed);
    await writeFile(path.join(repo, "file.txt"), "rebased\n");
    await git("commit", "--amend", "-m", "one (rebased)");
    const rebasedHead = await git("rev-parse", "HEAD");
    // Unpushed amended commit must not trigger.
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: pushed, headRefName: "feature",
    })).resolves.toBeUndefined();
    await git("push", "-q", "--force", "origin", "HEAD:refs/heads/feature");
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: pushed, headRefName: "feature",
    })).resolves.toBe(rebasedHead);
    // An unknown cachedHeadSha is still rejected even when remote tip matches HEAD.
    await expect(readLocalHeadPastPrHead({
      directories: [repo], cachedHeadSha: "a".repeat(40), headRefName: "feature",
    })).resolves.toBeUndefined();
  });

  it("handles slashed PR branch names with many remote branches and multi-directory checkouts", async () => {
    const { repo, git, pushed } = await repoWithTwoCommits();
    const { repo: otherRepo } = await repoWithTwoCommits();
    // Create 40 unrelated remote-tracking refs plus a slashed Dependabot branch.
    const slashedBranch = "dependabot/npm_and_yarn/fontsource/geist-sans-5.3.1";
    const updates = Array.from({ length: 40 }, (_, i) => `create refs/remotes/origin/unrelated-${i} ${pushed}`).join("\n");
    execFileSync("git", ["-C", repo, "update-ref", "--stdin"], { input: `${updates}\n` });
    await git("checkout", "-q", "-b", "codex/pr-777", pushed);
    await writeFile(path.join(repo, "file.txt"), "slashed-rebased\n");
    await git("commit", "--amend", "-m", "slashed rebased");
    const rebasedHead = await git("rev-parse", "HEAD");
    await git("push", "-q", "--force", "origin", `HEAD:refs/heads/${slashedBranch}`);

    // An unrelated directory earlier in the list must not hide the PR directory.
    await expect(readLocalHeadPastPrHead({
      directories: [otherRepo, repo],
      cachedHeadSha: pushed,
      headRefName: slashedBranch,
    })).resolves.toBe(rebasedHead);
  });
});
