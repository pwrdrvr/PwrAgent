import { lstatSync, type BigIntStats } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { ThreadWorktreeRegistration } from "@pwragent/shared/contracts/navigation";
import { runGitCommand } from "./git-executable";

export type CheckoutIdentity = Omit<ThreadWorktreeRegistration, "authorizedAt" | "requestedBy">;

export async function worktreeDirectoryIdentity(directory: string): Promise<string> {
  return directoryIdentity(await lstat(directory, { bigint: true }));
}

export function worktreeDirectoryIdentitySync(directory: string): string {
  return directoryIdentity(lstatSync(directory, { bigint: true }));
}

function directoryIdentity(info: BigIntStats): string {
  if (!info.isDirectory()) throw new Error("The checkout and its Git directory must be real directories.");
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

/** Git is the authority: require a linked root, a registered checkout and its
 * matching administrative backlink. An alias must not extend authorization. */
export async function inspectRegisterableWorktree(worktreePath: string): Promise<CheckoutIdentity> {
  if (!path.isAbsolute(worktreePath)) throw new Error("worktreePath must be absolute.");
  const checkout = await realpath(worktreePath);
  if (checkout !== path.resolve(worktreePath)) throw new Error(`Use the canonical checkout path: ${checkout}`);
  const checkoutIdentity = await worktreeDirectoryIdentity(checkout);
  const git = async (args: string[]) => (await runGitCommand(checkout, args, { timeout: 10_000 })).stdout.trim();
  const metadata = await git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]);
  const fields = metadata.split(/\r?\n/);
  // rev-parse separates path answers with newlines, not NULs. Fall back when a path embeds a newline.
  const [rawTop, rawGitDirectory, rawCommonDirectory] = fields.length === 3
    ? [fields[0]!, fields[1]!, fields[2]!]
    : await Promise.all([
        git(["rev-parse", "--show-toplevel"]),
        git(["rev-parse", "--absolute-git-dir"]),
        git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      ]);
  const top = await realpath(rawTop);
  if (top !== checkout) throw new Error("worktreePath must be the linked checkout root.");
  const gitDirectory = await realpath(rawGitDirectory);
  const commonDirectory = await realpath(rawCommonDirectory);
  if (gitDirectory === commonDirectory) throw new Error("Main checkouts cannot be registered for worktree cleanup.");
  const gitDirectoryIdentity = await worktreeDirectoryIdentity(gitDirectory);
  // Verify the bidirectional registration between this linked checkout and its
  // single admin entry under <commonDirectory>/worktrees/ in O(1) without
  // enumerating sibling worktrees via `git worktree list`.
  const dotGitPointer = await readFile(path.join(checkout, ".git"), "utf8");
  const pointedTarget = /^gitdir:\s*(.+?)[\r\n]*$/.exec(dotGitPointer)?.[1];
  if (!pointedTarget || await realpath(path.resolve(checkout, pointedTarget)) !== gitDirectory) {
    throw new Error("Git does not list this linked checkout.");
  }
  const adminParent = await realpath(path.join(commonDirectory, "worktrees")).catch(() => undefined);
  if (adminParent !== path.dirname(gitDirectory)) {
    throw new Error("Git does not list this linked checkout.");
  }
  const backlink = (await readFile(path.join(gitDirectory, "gitdir"), "utf8")).trim();
  const resolvedBacklink = path.resolve(gitDirectory, backlink);
  const backlinkDir = path.dirname(resolvedBacklink);
  const matchesCanonicalPath = process.platform === "win32"
    ? backlinkDir.toLowerCase() === checkout.toLowerCase()
    : backlinkDir === checkout;
  if (path.basename(resolvedBacklink) !== ".git" || !matchesCanonicalPath
    || await realpath(resolvedBacklink) !== await realpath(path.join(checkout, ".git"))) {
    throw new Error("Git's linked checkout backlink does not match.");
  }
  const registeredCommon = (await readFile(path.join(gitDirectory, "commondir"), "utf8")).trim();
  if (await realpath(path.resolve(gitDirectory, registeredCommon)) !== commonDirectory) {
    throw new Error("Git does not list this linked checkout.");
  }
  await lstat(path.join(gitDirectory, "HEAD")).catch(() => {
    throw new Error("Git does not list this linked checkout.");
  });
  if (await worktreeDirectoryIdentity(checkout) !== checkoutIdentity
    || await worktreeDirectoryIdentity(gitDirectory) !== gitDirectoryIdentity) {
    throw new Error("The checkout changed while it was being inspected.");
  }
  return { worktreePath: checkout, gitDirectory, commonDirectory, checkoutIdentity, gitDirectoryIdentity };
}

export function sameRegisteredWorktree(a: CheckoutIdentity, b: CheckoutIdentity): boolean {
  return a.worktreePath === b.worktreePath && a.gitDirectory === b.gitDirectory
    && a.commonDirectory === b.commonDirectory && a.checkoutIdentity === b.checkoutIdentity
    && a.gitDirectoryIdentity === b.gitDirectoryIdentity;
}

/** Read-only at scan, apply and final snapshot admission. No authorization
 * survives a moved/replaced checkout, broken Git link, or symlink escape. */
export async function hasWorktreeRegistration(
  worktreePath: string,
  registrations: readonly ThreadWorktreeRegistration[] = [],
): Promise<boolean> {
  const registration = registrations.find((entry) => entry.worktreePath === path.resolve(worktreePath));
  if (!registration) return false;
  try { return sameRegisteredWorktree(registration, await inspectRegisterableWorktree(worktreePath)); }
  catch { return false; }
}
