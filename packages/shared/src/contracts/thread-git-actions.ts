import type { FederationCapability, FederationTarget } from "./federation";
import type { AppServerBackendKind } from "./normalized-app-server";

/**
 * Git writes the Details rail runs in a thread's primary checkout: switching
 * its branch, and committing and pushing its changes. The owner resolves the
 * checkout from its own record of the thread; the renderer never names a
 * path. A peer's thread names its owner, which runs the action in its own
 * checkout as `THREAD_GIT_ACTIONS_CAPABILITY`.
 */
export type ThreadGitActionTarget = {
  backend: AppServerBackendKind;
  threadId: string;
  /** Set for a peer's thread; its owner runs the action. */
  federationTarget?: FederationTarget;
};

/**
 * The owner answers `backend.switchThreadBranch`,
 * `backend.readThreadCommitPushPlan`, `backend.draftThreadCommitMessage` and
 * `backend.commitAndPushThread` for its own threads. A viewer offers neither
 * the branch switch nor Commit & push on an older owner's threads.
 */
export const THREAD_GIT_ACTIONS_CAPABILITY = "thread_git_actions_v1" satisfies FederationCapability;

/**
 * The owner's `no_checkout` refusal. A viewer on another machine shows it as
 * the owner wrote it, so it names the machine by its role, not as "this".
 */
export const THREAD_GIT_NO_CHECKOUT_MESSAGE = "This thread has no checkout on the machine that owns it.";

/** Why a thread Git action did not run. */
export type ThreadGitActionRefusalReason =
  /** A turn is running, starting or queued to dispatch in the thread. */
  | "busy"
  /** The thread is locked, or is moving workspaces. */
  | "locked"
  /** The thread has no checkout on the instance that owns it. */
  | "no_checkout"
  /** Uncommitted or untracked changes would be carried onto the new branch. */
  | "dirty"
  /** No local branch has that name. */
  | "unknown_branch"
  /** Another worktree has the branch checked out. */
  | "branch_in_use"
  /** The checkout is on a detached HEAD, so there is no branch to push. */
  | "detached"
  /** The repository has no remotes. */
  | "no_remote"
  /** The chosen remote is not one of the repository's remotes. */
  | "unknown_remote"
  /** Files have unresolved merge conflicts, which a commit would record as they are. */
  | "conflicted"
  /** There are changes to commit and the message is blank. */
  | "message_required"
  /** No changes to commit and every commit is already on the remote. */
  | "nothing_to_push"
  /** The request itself is malformed (a blank or option-like branch name). */
  | "invalid"
  /** Git ran and failed. */
  | "failed"
  /** The owning instance predates these actions. */
  | "unsupported"
  /** The owning instance does not grant this one turn control. */
  | "forbidden";

export type ThreadGitActionRefusal = {
  ok: false;
  reason: ThreadGitActionRefusalReason;
  message: string;
};

export type SwitchThreadBranchRequest = ThreadGitActionTarget & {
  /** A local branch name, without `refs/heads/`. */
  branch: string;
};

export type SwitchThreadBranchResponse =
  | {
    ok: true;
    branch: string;
    /** False when the checkout was already on the branch. */
    switched: boolean;
  }
  | ThreadGitActionRefusal;

export type ThreadGitRemote = {
  name: string;
  /** Push URL, for showing where the push goes. */
  url?: string;
  /** Commits on HEAD that no ref of this remote has. */
  unpushedCommits: number;
};

export type ThreadCommitPushPlan = {
  /** The checked-out branch; absent on a detached HEAD. */
  branch?: string;
  /** The repository's default branch name, such as `main`. */
  defaultBranch?: string;
  /** Upstream of the branch, split into remote and branch name. */
  upstream?: { remote: string; branch: string };
  remotes: ThreadGitRemote[];
  /** The remote the push goes to unless the operator picks another. */
  defaultRemote?: string;
  /** Tracked files with changes plus untracked files. */
  changedFiles: number;
  /** Files with unresolved merge conflicts. */
  conflictedFiles: number;
};

export type ReadThreadCommitPushPlanRequest = ThreadGitActionTarget;

export type ReadThreadCommitPushPlanResponse =
  | ({ ok: true } & ThreadCommitPushPlan)
  | ThreadGitActionRefusal;

export type DraftThreadCommitMessageRequest = ThreadGitActionTarget;

export type DraftThreadCommitMessageResponse =
  | { ok: true; message: string }
  | ThreadGitActionRefusal;

export type CommitAndPushThreadRequest = ThreadGitActionTarget & {
  /** Required when there are changes to commit; ignored otherwise. */
  message: string;
  remote: string;
};

export type CommitAndPushThreadResponse =
  | {
    ok: true;
    branch: string;
    remote: string;
    /** Short id of the new commit; absent when there was nothing to commit. */
    commit?: string;
  }
  | (ThreadGitActionRefusal & {
    /** Set when the commit landed and only the push failed. */
    commit?: string;
  });
