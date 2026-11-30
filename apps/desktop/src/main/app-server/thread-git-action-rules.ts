import type {
  ThreadGitActionRefusalReason,
} from "@pwragent/shared/contracts/thread-git-actions";

/**
 * The rules for the Details rail's Git writes, kept free of I/O so a model
 * test can drive every combination. `thread-git-actions.ts` reads the state
 * from Git and carries out what these decide.
 */

export type GitActionRefusal = { kind: "refuse"; reason: ThreadGitActionRefusalReason; message: string };

function refuse(reason: ThreadGitActionRefusalReason, message: string): GitActionRefusal {
  return { kind: "refuse", reason, message };
}

/**
 * A branch name Git could read as an option, or that names nothing, never
 * reaches a Git argument list.
 */
export function isAcceptableBranchName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0
    && trimmed === name
    && !trimmed.startsWith("-")
    && !trimmed.startsWith("refs/")
    && !trimmed.includes("..")
    // A control character, space or one of these is never in a ref name.
    && ![...trimmed].some((char) => char.charCodeAt(0) <= 0x20 || char.charCodeAt(0) === 0x7f
      || "~^:?*[\\".includes(char));
}

export type BranchSwitchState = {
  /** Checked-out branch; undefined on a detached HEAD. */
  currentBranch?: string;
  /** True when `refs/heads/<target>` exists. */
  targetExists: boolean;
  /** Another worktree that has the target branch checked out. */
  targetCheckedOutAt?: string;
  /** Tracked changes or untracked files in the checkout. */
  dirty: boolean;
};

export type BranchSwitchDecision =
  | GitActionRefusal
  | { kind: "unchanged" }
  | { kind: "switch" };

/**
 * Whether `git switch <target>` may run. Being on the branch already is
 * success, whatever else is true. Otherwise the target must be a local
 * branch no other worktree holds, and the tree must be clean: a switch would
 * carry uncommitted work onto the other branch, or refuse halfway.
 */
export function decideBranchSwitch(target: string, state: BranchSwitchState): BranchSwitchDecision {
  if (!isAcceptableBranchName(target)) {
    return refuse("invalid", "That is not a branch name.");
  }
  if (state.currentBranch === target) return { kind: "unchanged" };
  if (!state.targetExists) {
    return refuse("unknown_branch", `There is no local branch named ${target}.`);
  }
  if (state.targetCheckedOutAt) {
    return refuse(
      "branch_in_use",
      `${target} is checked out in another worktree: ${state.targetCheckedOutAt}.`,
    );
  }
  if (state.dirty) {
    return refuse(
      "dirty",
      "This checkout has uncommitted changes. Commit, stash or discard them, then switch.",
    );
  }
  return { kind: "switch" };
}

export type CommitPushState = {
  /** Checked-out branch; undefined on a detached HEAD. */
  branch?: string;
  upstream?: { remote: string; branch: string };
  /** Remote names, with how many commits of HEAD each one lacks. */
  remotes: ReadonlyArray<{ name: string; unpushedCommits: number }>;
  /** Tracked changes plus untracked files. */
  changedFiles: number;
  /** Files with unresolved merge conflicts. */
  conflictedFiles: number;
};

export type CommitPushDecision =
  | GitActionRefusal
  | {
    kind: "run";
    /** Stage everything and commit with the message. */
    commit: boolean;
    remote: string;
    /** Always `HEAD:refs/heads/<branch>`: the branch's own name on the remote. */
    refspec: string;
    /** Record `<remote>/<branch>` as the upstream. */
    setUpstream: boolean;
  };

/**
 * What Commit & push does. The push always goes to the branch's own name on
 * the chosen remote and is never forced: a branch that tracks another name
 * (a worktree cut from `origin/main` tracks `main`) must not push onto it.
 * Its upstream is then pointed at its own name. A branch with no upstream
 * gets one; an upstream on another remote under the same name is left alone.
 * Staging everything would record unresolved conflict markers as resolved,
 * so a checkout with conflicts is refused before anything is staged.
 */
export function decideCommitAndPush(
  request: { message: string; remote: string },
  state: CommitPushState,
): CommitPushDecision {
  if (!state.branch) {
    return refuse("detached", "This checkout is not on a branch. Switch to a branch first.");
  }
  if (state.remotes.length === 0) {
    return refuse("no_remote", "This repository has no remote to push to.");
  }
  const remote = state.remotes.find((entry) => entry.name === request.remote);
  if (!remote) {
    return refuse("unknown_remote", `There is no remote named ${request.remote}.`);
  }
  if (state.conflictedFiles > 0) {
    return refuse(
      "conflicted",
      `${state.conflictedFiles === 1 ? "1 file has" : `${state.conflictedFiles} files have`} unresolved merge conflicts. Resolve them, then commit.`,
    );
  }
  const commit = state.changedFiles > 0;
  if (commit && !request.message.trim()) {
    return refuse("message_required", "Write a commit message first.");
  }
  if (!commit && remote.unpushedCommits === 0) {
    return refuse("nothing_to_push", `Nothing to commit, and ${remote.name} has every commit.`);
  }
  return {
    kind: "run",
    commit,
    remote: remote.name,
    refspec: `HEAD:refs/heads/${state.branch}`,
    setUpstream: !state.upstream || state.upstream.branch !== state.branch,
  };
}

/**
 * The remote Commit & push selects first: the upstream's, then `origin`,
 * then the only remote. With several remotes and no clue, none is guessed
 * beyond the first, which the operator sees named before pushing.
 */
export function pickDefaultRemote(
  remotes: ReadonlyArray<{ name: string }>,
  upstream?: { remote: string },
): string | undefined {
  const names = remotes.map((entry) => entry.name);
  if (upstream && names.includes(upstream.remote)) return upstream.remote;
  if (names.includes("origin")) return "origin";
  return names[0];
}

/**
 * Splits `@{upstream}`'s short name (`origin/feature/x`) into remote and
 * branch. Remote names may hold slashes, so the longest known remote that
 * prefixes it wins.
 */
export function splitUpstream(
  upstream: string,
  remotes: readonly string[],
): { remote: string; branch: string } | undefined {
  const remote = [...remotes]
    .sort((left, right) => right.length - left.length)
    .find((name) => upstream.startsWith(`${name}/`) && upstream.length > name.length + 1);
  return remote ? { remote, branch: upstream.slice(remote.length + 1) } : undefined;
}
