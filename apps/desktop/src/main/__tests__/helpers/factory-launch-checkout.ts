import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runIsolatedGitSync } from "./isolated-git";

export function checkout(directory: string) {
  const cwd = join(realpathSync(directory), "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => runIsolatedGitSync(cwd, args).trim();
  git("init", "-b", "topic");
  git("config", "user.name", "Factory Test");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "--allow-empty", "-m", "base");
  const baseOid = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "test.txt"), "topic");
  git("add", "test.txt");
  git("commit", "-m", "topic");
  return { cwd, git, baseOid, headOid: git("rev-parse", "HEAD") };
}
