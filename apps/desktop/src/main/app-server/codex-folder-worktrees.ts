import { realpath } from "node:fs/promises";
import path from "node:path";
import { runGitCommand } from "./git-executable";
import { protectCodexFolderWorktree } from "./managed-worktree";
import { archiveWorkspacePaths } from "./thread-archive-helpers";
import type { ThreadArchiveCandidate } from "./thread-archive-sweeper";
import { listManagedWorktrees, nodeWorktreeRootReader } from "./unreferenced-worktrees";
import { codexWorktreesRoot, readWorktreeLockAt } from "./worktree-volume-lock";

/** No PwrAgent build existed before this, so no folder id is older. */
const EARLIEST_FOLDER_ID_MS = Date.UTC(2025, 0, 1);

/**
 * True for a folder id PwrAgent generated: its creation time in base 36
 * (`computeWorktreePath`). The ChatGPT app names its own folders with four hex
 * digits, which read as a time in 1970. PwrAgent never locks those.
 */
export function isPwrAgentWorktreeFolderId(id: string, now = Date.now()): boolean {
  if (!/^[0-9a-z]{8}$/.test(id)) return false;
  const created = Number.parseInt(id, 36);
  return created >= EARLIEST_FOLDER_ID_MS && created <= now + 86_400_000;
}

/** Worktrees PwrAgent created in the folder the ChatGPT app cleans up that no
 * lock keeps. Reads two folder levels and one small file per checkout, and
 * starts no Git process. Quitting waits for the sweep, so an abort ends the
 * scan at its next read. */
export async function listUnlockedCodexFolderWorktrees(root = codexWorktreesRoot(), signal?: AbortSignal): Promise<string[]> {
  const { paths } = await listManagedWorktrees([root], {
    listDirectories: async (folder) => signal?.aborted ? [] : await nodeWorktreeRootReader.listDirectories(folder),
    isLinkedWorktree: async (folder) => !signal?.aborted && await nodeWorktreeRootReader.isLinkedWorktree(folder),
  });
  const unlocked: string[] = [];
  for (const checkout of paths) {
    if (signal?.aborted) break;
    if (!isPwrAgentWorktreeFolderId(path.basename(path.dirname(checkout)))) continue;
    // A checkout whose Git directory cannot be read is left alone.
    const lock = await readWorktreeLockAt(checkout).catch(() => undefined);
    if (lock?.holder === "none") unlocked.push(checkout);
  }
  return unlocked;
}

/** The checkouts an unarchived thread works in, or in a folder inside. One
 * lookup per thread path, never a scan of every checkout for every thread. */
export function worktreesInUse(
  checkouts: readonly string[],
  candidates: readonly Pick<ThreadArchiveCandidate, "thread" | "overlay">[],
  roots: readonly string[],
): string[] {
  const used = new Set<string>();
  for (const { thread, overlay } of candidates) {
    if (thread.archivedAt !== undefined || overlay?.archiveTombstonedAt !== undefined) continue;
    const linkedDirectories = [...thread.linkedDirectories, ...overlay?.extraLinkedDirectories ?? []];
    for (const value of archiveWorkspacePaths({ projectKey: thread.projectKey, linkedDirectories })) {
      for (const root of roots) {
        const relative = path.relative(root, path.resolve(value));
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
        const [id, name] = relative.split(path.sep);
        if (id && name) used.add(path.join(id, name));
      }
    }
  }
  return checkouts.filter((checkout) => used.has(path.join(path.basename(path.dirname(checkout)), path.basename(checkout))));
}

/**
 * Locks the worktrees earlier builds put in the folder the ChatGPT app cleans
 * up, while a thread still uses them. Threads are listed only when one of
 * those worktrees has no lock, and each worktree costs one Git process once.
 */
export async function protectCodexFolderWorktrees(params: {
  listCandidates: () => Promise<readonly Pick<ThreadArchiveCandidate, "thread" | "overlay">[]>;
  signal: AbortSignal;
  root?: string;
}): Promise<number> {
  const root = params.root ?? codexWorktreesRoot();
  const unlocked = await listUnlockedCodexFolderWorktrees(root, params.signal);
  if (!unlocked.length || params.signal.aborted) return 0;
  const canonicalRoot = await realpath(root);
  const inUse = worktreesInUse(unlocked, await params.listCandidates(), [...new Set([path.resolve(root), canonicalRoot])]);
  let locked = 0;
  for (const worktreePath of inUse) {
    if (params.signal.aborted) break;
    if (await protectCodexFolderWorktree({
      worktreePath, codexRoot: root, git: (args) => runGitCommand(worktreePath, args, { timeout: 10_000 }),
    })) locked += 1;
  }
  return locked;
}
