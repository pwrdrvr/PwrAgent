import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runGitCommand } from "../app-server/git-executable";
import { resolveFactoryPoolBase } from "../factory/factory-worktree-pool-git";

let root = "";
let repository = "";
let localMain = "";

const commit = async (cwd: string, contents: string) => {
  await writeFile(path.join(cwd, "tracked.txt"), contents);
  await runGitCommand(cwd, ["add", "."]);
  await runGitCommand(cwd, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", contents.trim()]);
  return (await runGitCommand(cwd, ["rev-parse", "HEAD"])).stdout.trim();
};

/** A checkout of `remoteDir`, registered under `name`, whose main is one commit ahead of the clone. */
async function cloneBehind(name: string, label: string) {
  const upstream = path.join(root, `${label}-upstream`);
  await mkdir(upstream);
  await runGitCommand(upstream, ["init", "-b", "main"]);
  await commit(upstream, "shared\n");
  const clone = path.join(root, `${label}-clone`);
  await runGitCommand(root, ["clone", "--origin", name, upstream, clone]);
  const remoteTip = await commit(upstream, "remote ahead\n");
  return { upstream, clone, remoteTip };
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "pwragent-factory-pool-base-"));
  repository = path.join(root, "repo");
  await mkdir(repository);
  await runGitCommand(repository, ["init", "-b", "main"]);
  localMain = await commit(repository, "base\n");
  // The only remote is not named origin, as on a repository pushed to a VM.
  await runGitCommand(repository, ["remote", "add", "linux-vm", path.join(root, "missing-remote.git")]);
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

// Oracle: in Local delivery, every pool checkout starts at the local base
// branch, whatever ref the policy names.
it.each([
  undefined,
  "refs/heads/main",
  "main",
  "refs/remotes/linux-vm/main",
  "refs/remotes/origin/main",
])("bases pool checkouts on the local branch when the only remote is not origin (policy ref %s)", async (policyRef) => {
  await expect(resolveFactoryPoolBase(repository, policyRef, null)).resolves.toBe(localMain);
});

// Oracle: the pool base comes from the remote Factory delivers through, never
// from whichever remote happens to be named origin.
describe("pool base follows the delivery remote", () => {
  it.each([undefined, "refs/remotes/upstream/main", "refs/heads/main"])(
    "fetches the GitHub delivery remote when it is not origin (policy ref %s)",
    async (policyRef) => {
      const { clone, remoteTip } = await cloneBehind("upstream", `upstream-${String(policyRef).replace(/\W/g, "-")}`);
      await expect(resolveFactoryPoolBase(clone, policyRef, "upstream")).resolves.toBe(remoteTip);
    },
  );

  it("uses the local branch in Local delivery even when a non-GitHub origin is behind it", async () => {
    const { clone, upstream } = await cloneBehind("origin", "local-origin");
    // The local branch moves ahead of origin; origin is not where work lands.
    const localTip = await commit(clone, "local ahead\n");
    const originTip = (await runGitCommand(upstream, ["rev-parse", "HEAD"])).stdout.trim();
    await expect(resolveFactoryPoolBase(clone, "refs/remotes/origin/main", null)).resolves.toBe(localTip);
    // Local delivery never fetches the non-delivery remote.
    const tracked = (await runGitCommand(clone, ["rev-parse", "refs/remotes/origin/main"])).stdout.trim();
    expect(tracked).not.toBe(originTip);
  });

  // Before Git 2.48 (and with remote.<name>.followRemoteHEAD=never),
  // `git remote add upstream … && git fetch upstream` records no
  // refs/remotes/upstream/HEAD. The base must still be upstream's default
  // branch, not whichever branch the main checkout has checked out.
  it.each([
    ["main", undefined],
    ["main", "refs/remotes/upstream/HEAD"],
    ["master", undefined],
    ["master", "refs/remotes/upstream/HEAD"],
  ])("uses the delivery remote's %s branch when the remote has no HEAD ref (policy ref %s)", async (defaultBranch, policyRef) => {
    const label = `no-head-${defaultBranch}-${String(policyRef).replace(/\W/g, "-")}`;
    const upstream = path.join(root, `${label}-upstream`);
    await mkdir(upstream);
    await runGitCommand(upstream, ["init", "-b", defaultBranch]);
    await commit(upstream, "shared\n");
    await runGitCommand(upstream, ["checkout", "-b", "feature"]);
    await commit(upstream, "feature work\n");
    await runGitCommand(upstream, ["checkout", defaultBranch]);
    const remoteTip = await commit(upstream, "default ahead\n");

    const fork = path.join(root, `${label}-fork`);
    await runGitCommand(root, ["clone", "--origin", "fork-origin", "--branch", "feature", upstream, fork]);
    await runGitCommand(fork, ["remote", "add", "upstream", upstream]);
    await runGitCommand(fork, ["fetch", "upstream"]);
    // Git 2.48+ creates the ref on fetch; remove it to match older Git.
    await runGitCommand(fork, ["remote", "set-head", "upstream", "--delete"]);
    expect((await runGitCommand(fork, ["for-each-ref", "refs/remotes/upstream/HEAD"])).stdout).toBe("");

    await expect(resolveFactoryPoolBase(fork, policyRef, "upstream")).resolves.toBe(remoteTip);
  });

  it("fails closed when the delivery remote is not configured", async () => {
    await expect(resolveFactoryPoolBase(repository, "refs/heads/main", "upstream")).rejects.toThrow(/upstream/);
  });
});
