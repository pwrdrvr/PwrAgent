import { createHash } from "node:crypto";
import { lstat, readFile, realpath, rmdir } from "node:fs/promises";
import path from "node:path";
import { addManagedWorktree } from "../app-server/managed-worktree";
import { runGitCommand } from "../app-server/git-executable";
import { readWorktreeLockHolder } from "../app-server/worktree-volume-lock";

const OPERATION_MARKERS = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_START", "bisect"],
] as const;

const protectedGitOptions = ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
  "-c", "core.fsmonitor=false", "-c", "core.sparseCheckout=false", "-c", "submodule.recurse=false"];

async function git(cwd: string, args: string[], beforeSpawn?: () => void): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const result = await runGitCommand(cwd, [...protectedGitOptions, ...args], {
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0" },
    timeout: args[0] === "fetch" ? 120_000 : 30_000,
    maxBuffer: 16 * 1024 * 1024,
    ownProcessTree: true, purpose: "worktree-archive", beforeSpawn,
  });
  return result.stdout;
}

async function gitOptional(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return (await git(cwd, args)).trim();
  } catch (error) {
    if ((error as { code?: number }).code !== 1) throw error;
  }
}

async function fileIfPresent(filename: string) {
  try {
    return await lstat(filename, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function readFactoryPoolRepository(cwd: string): Promise<string> {
  return await realpath((await git(cwd, ["rev-parse", "--show-toplevel"])).trim());
}

async function checkoutRegistration(repository: string, checkout: string) {
  const directory = await lstat(checkout, { bigint: true });
  if (!directory.isDirectory() || await realpath(checkout) !== path.resolve(checkout)
    || !(await lstat(path.join(checkout, ".git"))).isFile()) {
    throw new Error("The pool checkout directory has changed.");
  }
  const [registered, common] = await Promise.all([
    git(checkout, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]),
    git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((output) => realpath(output.trim())),
  ]);
  const [root, gitDirectory, commonDirectory, ...extra] = registered.trimEnd().split(/\r?\n/);
  if (!root || !gitDirectory || !commonDirectory || extra.length || await realpath(root) !== checkout) {
    throw new Error("Pool checkout is not a Git root.");
  }
  const [gitDir, actualCommon] = await Promise.all([realpath(gitDirectory), realpath(commonDirectory)]);
  if (actualCommon !== common || path.dirname(gitDir) !== path.join(common, "worktrees")
    || await realpath(path.resolve(gitDir, (await readFile(path.join(gitDir, "gitdir"), "utf8")).trim())) !== path.join(checkout, ".git")) {
    throw new Error("Pool checkout is not registered in this repository.");
  }
  const admin = await lstat(gitDir, { bigint: true });
  const identity = [directory, admin].map(({ dev, ino, birthtimeNs }) => `${dev}:${ino}:${birthtimeNs}`).join("/");
  if (await readWorktreeLockHolder(gitDir) === "other") throw new Error("The pool checkout is locked.");
  return { gitDir, identity };
}

export async function verifiedFactoryPoolRegistration(repository: string, checkout: string, identity: string) {
  const registration = await checkoutRegistration(repository, checkout);
  if (registration.identity !== identity) throw new Error("The pool checkout was replaced.");
  return registration;
}

export function factoryPoolBranchName(issueKey: string, issueId: string): string {
  const slug = issueKey.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  // The underscore keeps fallback refs distinct from every ordinary slug.
  return slug ? `factory/${slug}` : `factory/item_${createHash("sha256").update(issueId).digest("hex")}`;
}

export async function factoryPoolBranchExists(repository: string, branch: string): Promise<boolean> {
  if (branch.startsWith("refs/") || branch.includes("@{")) return true;
  if (branch.startsWith("-")) throw new Error("Invalid Factory issue branch.");
  await git(repository, ["check-ref-format", `refs/heads/${branch}`]);
  return await gitOptional(repository, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${branch}^{commit}`]) !== undefined;
}

/**
 * The commit a pool checkout starts from. `deliveryRemote` is the remote Factory
 * delivers through (`origin` or another GitHub remote); `null` means Local
 * delivery, which lands into this checkout's own branch and never fetches.
 */
export async function resolveFactoryPoolBase(
  repository: string, policyRef: string | undefined, deliveryRemote: string | null,
): Promise<string> {
  // Longest first, so a remote named `a/b` wins over `a` for refs/remotes/a/b/main.
  const remotes = (await git(repository, ["remote"])).split(/\r?\n/).filter(Boolean)
    .sort((left, right) => right.length - left.length);
  if (deliveryRemote !== null && (deliveryRemote.startsWith("-") || !remotes.includes(deliveryRemote))) {
    throw new Error(`Factory delivery remote ${deliveryRemote} is not configured in this checkout.`);
  }
  let branch = policyRef;
  if (branch?.startsWith("refs/heads/")) {
    branch = branch.slice("refs/heads/".length);
  } else if (branch?.startsWith("refs/remotes/")) {
    // A ref under any remote names the delivery branch of the same name.
    const remote = remotes.find((name) => branch?.startsWith(`refs/remotes/${name}/`));
    branch = remote ? branch.slice(`refs/remotes/${remote}/`.length) : undefined;
  } else if (deliveryRemote && branch?.startsWith(`${deliveryRemote}/`)) {
    branch = branch.slice(deliveryRemote.length + 1);
  }
  if (!branch || branch === "HEAD") {
    const remoteHead = deliveryRemote
      ? await gitOptional(repository, ["symbolic-ref", "--quiet", `refs/remotes/${deliveryRemote}/HEAD`])
      : undefined;
    const prefix = `refs/remotes/${deliveryRemote}/`;
    branch = remoteHead?.startsWith(prefix) ? remoteHead.slice(prefix.length) : undefined;
    // A remote added with `git remote add` before Git 2.48 has no HEAD ref;
    // its main or master tracking branch still names the delivery branch,
    // where the main checkout's own branch may be a feature branch.
    if (deliveryRemote && !branch) {
      for (const name of ["main", "master"]) {
        const tracking = `${prefix}${name}^{commit}`;
        if (await gitOptional(repository, ["rev-parse", "--verify", "--quiet", "--end-of-options", tracking]) !== undefined) {
          branch = name;
          break;
        }
      }
    }
    branch ??= (await gitOptional(repository, ["symbolic-ref", "--quiet", "HEAD"]))?.replace(/^refs\/heads\//, "");
  }
  if (!branch) throw new Error("Cannot identify the Factory base branch.");
  const source = `refs/heads/${branch}`;
  await git(repository, ["check-ref-format", source]);
  const base = deliveryRemote ? `refs/remotes/${deliveryRemote}/${branch}` : source;
  if (deliveryRemote) await git(repository, ["fetch", "--no-tags", deliveryRemote, `+${source}:${base}`]);
  return (await git(repository, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`])).trim();
}

async function assertClean(checkout: string, gitDir: string, expectedHead?: string): Promise<void> {
  for (const [marker] of OPERATION_MARKERS) {
    if (await fileIfPresent(path.join(gitDir, marker))) throw new Error("The pool checkout has an unfinished Git operation.");
  }
  if (await fileIfPresent(path.join(gitDir, "sequencer")) || await fileIfPresent(path.join(gitDir, "index.lock"))) {
    throw new Error("The pool checkout has unfinished Git index state.");
  }
  const [flags, status] = await Promise.all([
    git(checkout, ["ls-files", "-v", "-z"]),
    git(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]),
  ]);
  if (/(?:^|\0)[a-zS] /.test(flags) || status) throw new Error("The pool checkout still has tracked or untracked changes.");
  if (expectedHead && (await git(checkout, ["rev-parse", "HEAD"])).trim() !== expectedHead) {
    throw new Error("The pool checkout HEAD differs from its base.");
  }
}

export async function createFactoryPoolCheckout(
  repository: string, checkout: string, base: string, assertCurrent: () => void,
): Promise<string> {
  await addManagedWorktree({
    repoRoot: repository,
    worktreePath: checkout,
    addArgs: ["--detach", "--", checkout, base],
    git: (args) => git(repository, args, assertCurrent),
  });
  return (await checkoutRegistration(repository, checkout)).identity;
}

export async function prepareFactoryPoolCheckout(input: {
  repository: string; checkout: string; identity: string; base: string; branch: string; assertCurrent: () => void;
}): Promise<void> {
  const { repository, checkout, identity, base, branch } = input;
  const { gitDir } = await verifiedFactoryPoolRegistration(repository, checkout, identity);
  await assertClean(checkout, gitDir);
  if (await gitOptional(checkout, ["symbolic-ref", "--quiet", "HEAD"])) throw new Error("Idle pool checkout has an attached branch.");
  await git(checkout, ["checkout", "-b", branch, base], input.assertCurrent);
  await assertClean(checkout, gitDir, base);
}

export async function resetFactoryPoolCheckout(input: {
  repository: string; checkout: string; identity: string; base: string; branch?: string; assertExclusive?: () => void;
  verifySnapshot: () => Promise<void>;
}): Promise<void> {
  const { repository, checkout, identity, base, branch, assertExclusive } = input;
  const { gitDir } = await verifiedFactoryPoolRegistration(repository, checkout, identity);
  let verified = false;
  const mutate = async (args: string[]) => {
    if (!verified) {
      assertExclusive?.();
      await input.verifySnapshot();
      verified = true;
    }
    return await git(checkout, args, assertExclusive);
  };
  for (const [marker, operation] of OPERATION_MARKERS) {
    if (await fileIfPresent(path.join(gitDir, marker))) {
      await mutate([operation, operation === "bisect" ? "reset" : "--abort"]);
    }
  }
  const todo = path.join(gitDir, "sequencer", "todo");
  if (await fileIfPresent(todo)) {
    const sequence = await readFile(todo, "utf8");
    if (sequence.startsWith("pick ")) await mutate(["cherry-pick", "--abort"]);
    if (sequence.startsWith("revert ")) await mutate(["revert", "--abort"]);
  }
  // Detach before resetting so a branch moved by the previous task is never reset.
  await mutate(["checkout", "--detach", "--force", "HEAD"]);
  await mutate(["reset", "--hard", base]);
  await mutate(["clean", "-fd"]);
  await assertClean(checkout, gitDir, base);
  if (branch && await gitOptional(repository, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]) !== undefined
    && await gitOptional(repository, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, base]) !== undefined) {
    // Use Git's branch command to honor registration in other worktrees.
    await mutate(["branch", "-D", "--", branch]);
  }
}

export async function factoryPoolRootIdentity(checkout: string): Promise<string> {
  const root = path.dirname(path.dirname(checkout));
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || await realpath(root) !== root) throw new Error("The Factory worktree root is unavailable.");
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

export async function isFactoryPoolCheckoutRemoved(
  repository: string, checkout: string, rootIdentity: string | undefined,
): Promise<boolean> {
  if (await fileIfPresent(checkout)) return false;
  if (!rootIdentity || await factoryPoolRootIdentity(checkout) !== rootIdentity) {
    throw new Error("The original Factory worktree storage cannot be verified.");
  }
  const registrations = (await git(repository, ["worktree", "list", "--porcelain", "-z"])).split("\0");
  const comparable = (value: string) => process.platform === "win32" ? path.normalize(value).toLowerCase() : path.normalize(value);
  if (registrations.some((record) => record.startsWith("worktree ")
    && comparable(record.slice("worktree ".length)) === comparable(checkout))) {
    throw new Error("The missing checkout still has a Git registration.");
  }
  return true;
}

export async function releaseFactoryPoolPath(checkout: string): Promise<void> {
  try {
    await rmdir(path.dirname(checkout));
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
