import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runGitCommand } from "../app-server/git-executable";
import { resolveFactoryPoolBase } from "../factory/factory-worktree-pool-git";

let root = "";
let repository = "";
let localMain = "";

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "pwragent-factory-pool-base-"));
  repository = path.join(root, "repo");
  await mkdir(repository);
  await runGitCommand(repository, ["init", "-b", "main"]);
  await writeFile(path.join(repository, "tracked.txt"), "base\n");
  await runGitCommand(repository, ["add", "."]);
  await runGitCommand(repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base"]);
  // The only remote is not named origin, as on a repository pushed to a VM.
  await runGitCommand(repository, ["remote", "add", "linux-vm", path.join(root, "missing-remote.git")]);
  localMain = (await runGitCommand(repository, ["rev-parse", "refs/heads/main"])).stdout.trim();
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

// Oracle: without an origin remote, Factory delivers locally, so every pool
// checkout starts at the local base branch, whatever ref the policy names.
it.each([
  undefined,
  "refs/heads/main",
  "main",
  "refs/remotes/linux-vm/main",
  "refs/remotes/origin/main",
])("bases pool checkouts on the local branch when the only remote is not origin (policy ref %s)", async (policyRef) => {
  await expect(resolveFactoryPoolBase(repository, policyRef)).resolves.toBe(localMain);
});
