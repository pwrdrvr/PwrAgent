import { readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Git's own advice for a worktree on a drive that is not always mounted: lock
 * it. `git worktree prune`, and `git gc` after `gc.worktreePruneExpire`, delete
 * the administrative files of a worktree whose folder is missing, and the
 * checkout is then no longer a Git working tree. Only a worktree whose drive
 * can go away while its repository stays needs that: see `needsDriveLock`.
 * The reason marks the lock as PwrAgent's, so PwrAgent removes only its own
 * lock and never one an operator or another tool set. Keep the text: existing
 * locks are recognized by it.
 */
export const PWRAGENT_WORKTREE_LOCK_REASON =
  "PwrAgent: on a different drive from its repository; kept while that drive is disconnected";

/**
 * The ChatGPT app keeps only the newest worktrees under $CODEX_HOME/worktrees
 * and removes the rest, uncommitted work included, unless Git has them locked.
 * This marks PwrAgent's lock on a worktree it put there. Keep the text, as
 * above. Earlier builds read it as someone else's lock and ask the operator
 * before they archive the worktree.
 */
export const PWRAGENT_CODEX_FOLDER_LOCK_REASON =
  "PwrAgent: used by a PwrAgent thread; locked so the ChatGPT app's worktree cleanup keeps it";

type GitRunner = (args: string[]) => Promise<unknown>;

/**
 * A worktree needs the lock only when its volume can be unplugged while the
 * repository stays: different from the repository's volume (a prune runs in
 * the repository, so a worktree beside it never looks missing) and from the
 * home folder's, which is always mounted.
 */
export function needsDriveLock(devices: { repository: number; worktree: number; home: number }): boolean {
  return devices.worktree !== devices.repository && devices.worktree !== devices.home;
}

export async function isOnSeparateVolume(
  repoRoot: string,
  worktreePath: string,
  homeDir: string = os.homedir(),
): Promise<boolean> {
  const [repository, worktree, home] = await Promise.all([stat(repoRoot), stat(worktreePath), stat(homeDir)]);
  return needsDriveLock({ repository: repository.dev, worktree: worktree.dev, home: home.dev });
}

/**
 * Locks a just-created worktree when `needsDriveLock` says its drive can go
 * away while its repository stays. Best effort: an unlocked worktree still
 * works, so a failure never fails the creation.
 */
export async function lockWorktreeOnSeparateVolume(params: {
  repoRoot: string;
  worktreePath: string;
  git: GitRunner;
  /** Test seam: one temp directory cannot span two volumes. */
  separateVolume?: (repoRoot: string, worktreePath: string) => Promise<boolean>;
}): Promise<boolean> {
  try {
    const separate = params.separateVolume ?? isOnSeparateVolume;
    if (!await separate(params.repoRoot, params.worktreePath)) return false;
    await params.git(["worktree", "lock", "--reason", PWRAGENT_WORKTREE_LOCK_REASON, params.worktreePath]);
    return true;
  } catch {
    return false;
  }
}

/** The folder whose worktrees the ChatGPT app's cleanup removes. */
export function codexWorktreesRoot(codexHome?: string): string {
  return path.resolve(codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"), "worktrees");
}

/**
 * Every folder that cleanup can run in: the Codex home PwrAgent selected, such
 * as an auth profile's, and this process's default one. The ChatGPT app does
 * not follow PwrAgent's selection, and earlier builds used either.
 */
export function codexWorktreesRoots(codexHome?: string): string[] {
  return [...new Set([codexWorktreesRoot(codexHome), codexWorktreesRoot()])];
}

/**
 * Locks a worktree in a folder the ChatGPT app cleans up. Returns false for
 * a worktree elsewhere, and for one that already has any lock: every lock
 * stops that cleanup, and another holder's reason must stay. Best effort,
 * like the drive lock.
 */
export async function lockWorktreeInCodexFolder(params: {
  worktreePath: string;
  git: GitRunner;
  codexRoots: readonly string[];
}): Promise<boolean> {
  try {
    const worktree = await realpath(params.worktreePath);
    const roots = await Promise.all(params.codexRoots.map((root) => realpath(root).catch(() => undefined)));
    const inside = roots.some((root) => {
      if (root === undefined) return false;
      const relative = path.relative(root, worktree);
      return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    });
    if (!inside) return false;
    if ((await readWorktreeLockAt(params.worktreePath)).holder !== "none") return false;
    await params.git(["worktree", "lock", "--reason", PWRAGENT_CODEX_FOLDER_LOCK_REASON, params.worktreePath]);
    return true;
  } catch {
    return false;
  }
}

/** A `git worktree list --porcelain` record: `locked` alone, or `locked <reason>`. */
export type WorktreeLockRecord = { locked: boolean; lockReason?: string };

/** PwrAgent's drive lock: a missing folder can mean an unplugged drive. */
export function isPwrAgentDriveLock(record: WorktreeLockRecord): boolean {
  return record.locked && record.lockReason === PWRAGENT_WORKTREE_LOCK_REASON;
}

/** Any lock PwrAgent set, and so may clear. */
export function isPwrAgentWorktreeLock(record: WorktreeLockRecord): boolean {
  return isPwrAgentDriveLock(record) || (record.locked && record.lockReason === PWRAGENT_CODEX_FOLDER_LOCK_REASON);
}

/**
 * A worktree's lock, from its own Git directory. `pwragent` is only
 * a lock PwrAgent set: PwrAgent's removal clears it first, so it must never
 * stop archiving or hibernation. `other` is an operator's or another tool's
 * hold, which must, unless the operator approved unlocking it while it said
 * exactly `reason`. `reason` is Git's lock text, trimmed ("" when the lock
 * has none), and undefined when the `locked` entry cannot be read as a file:
 * such a lock is never approvable.
 */
export type WorktreeLock =
  | { holder: "none" }
  | { holder: "pwragent" }
  | { holder: "other"; reason: string | undefined };

export async function readWorktreeLock(gitDirectory: string): Promise<WorktreeLock> {
  let reason: string;
  try {
    reason = await readFile(path.join(gitDirectory, "locked"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { holder: "none" };
    if ((error as NodeJS.ErrnoException).code === "EISDIR") return { holder: "other", reason: undefined };
    throw error;
  }
  const trimmed = reason.trim();
  return isPwrAgentWorktreeLock({ locked: true, lockReason: trimmed }) ? { holder: "pwragent" } : { holder: "other", reason: trimmed };
}

/** Who holds the lock in a worktree's own Git directory; see `readWorktreeLock`. */
export async function readWorktreeLockHolder(gitDirectory: string): Promise<"none" | "pwragent" | "other"> {
  return (await readWorktreeLock(gitDirectory)).holder;
}

/** A linked worktree's own Git directory, from its `.git` pointer file. */
export async function readWorktreeGitDirectory(worktreePath: string): Promise<string | undefined> {
  const pointer = await readFile(path.join(worktreePath, ".git"), "utf8");
  const gitDirectory = /^gitdir:\s*(.+)$/m.exec(pointer)?.[1]?.trim();
  return gitDirectory ? path.resolve(worktreePath, gitDirectory) : undefined;
}

/** The lock of the worktree checked out at `worktreePath`. */
export async function readWorktreeLockAt(worktreePath: string): Promise<WorktreeLock> {
  const gitDirectory = await readWorktreeGitDirectory(worktreePath);
  return gitDirectory ? await readWorktreeLock(gitDirectory) : { holder: "none" };
}

/**
 * True when someone else's lock may be cleared: the operator approved it
 * while Git's lock text was exactly what it is now. A lock that was
 * relocked, given a new reason, or cannot be read keeps the worktree.
 */
export function lockApprovalMatches(lock: WorktreeLock, approvedLockReason: string | undefined): boolean {
  return lock.holder === "other"
    && approvedLockReason !== undefined
    && lock.reason !== undefined
    && lock.reason === approvedLockReason.trim();
}

/**
 * Someone other than PwrAgent has the worktree locked, and nobody approved
 * unlocking it with its current reason, so PwrAgent kept it. Callers turn
 * this into the typed `worktree-locked` result instead of matching text.
 */
export class WorktreeLockedError extends Error {
  constructor(readonly worktreePath: string, readonly lockReason: string) {
    super(`Refusing to archive a locked worktree: ${worktreePath}`);
    this.name = "WorktreeLockedError";
  }
}

/**
 * Before PwrAgent removes a worktree: clears PwrAgent's own lock on it, and
 * leaves any other lock in place, so that removal still stops there. Reads
 * only this worktree's `locked` file; listing every worktree per removal
 * would make archiving a fleet quadratic in Git output.
 */
export async function unlockPwrAgentWorktreeLock(params: {
  worktreePath: string;
  /** Runs Git in the repository. */
  git: GitRunner;
}): Promise<boolean> {
  try {
    if ((await readWorktreeLockAt(params.worktreePath)).holder !== "pwragent") return false;
    await params.git(["worktree", "unlock", params.worktreePath]);
    return true;
  } catch {
    return false;
  }
}
