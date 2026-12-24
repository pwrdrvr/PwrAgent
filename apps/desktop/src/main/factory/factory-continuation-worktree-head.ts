import { realpath } from "node:fs/promises";
import { readStatusWithoutNestedWorktrees } from "@pwragent/shared/nested-worktree-pathspec";

/**
 * HEAD and whether the worktree has local changes, taken from one `git status`
 * so neither can change between the two reads.
 */
export type FactoryContinuationWorktreeHead = {
  /** Absent on an unborn branch or unreadable output. */
  headOid?: string;
  branch?: string;
  /** Staged, unstaged, conflicted, or untracked changes. */
  dirty: boolean;
};

const WORKTREE_HEAD_STATUS_ARGS = ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=normal"];
const BRANCH_OID_HEADER = "# branch.oid ";

/** Parses `git status --porcelain=v2 -z --branch` output. */
export function parseWorktreeHeadStatus(output: string): FactoryContinuationWorktreeHead {
  let headOid: string | undefined;
  let branch: string | undefined;
  let dirty = false;
  for (const record of output.split("\0")) {
    if (record.startsWith(BRANCH_OID_HEADER)) {
      const value = record.slice(BRANCH_OID_HEADER.length).trim();
      if (/^[0-9a-f]{7,64}$/i.test(value)) headOid = value;
    } else if (record.startsWith("# branch.head ")) {
      const name = record.slice("# branch.head ".length);
      branch = name === "(detached)" ? "HEAD" : name;
    } else if (/^[12u?] /.test(record)) {
      // A submodule whose only change is untracked content inside it (`S..U`) is
      // not a change in the thread's working-state summary (`git diff --numstat`
      // omits it), so it does not count here either.
      if (/^[12] /.test(record) && record.split(" ")[2] === "S..U") continue;
      dirty = true;
    }
  }
  return { ...(headOid ? { headOid, branch } : {}), dirty };
}

/**
 * Reads HEAD and the dirty state for the post-merge continuation gate. Linked
 * worktrees nested in the checkout are not changes, matching the thread's
 * working-state summary. Any Git failure returns undefined.
 */
export async function readFactoryContinuationWorktreeHead(
  cwd: string,
  runGit: (args: string[]) => Promise<string>,
): Promise<FactoryContinuationWorktreeHead | undefined> {
  try {
    const output = await readStatusWithoutNestedWorktrees({
      cwd,
      git: (args) => runGit(["--no-optional-locks", ...args]),
      statusArgs: WORKTREE_HEAD_STATUS_ARGS,
      realpath: (value) => realpath(value),
    });
    return parseWorktreeHeadStatus(output);
  } catch {
    return undefined;
  }
}
