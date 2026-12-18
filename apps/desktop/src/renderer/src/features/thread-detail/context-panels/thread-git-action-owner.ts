import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationDirectoryGitStatus,
  NavigationSelectedDetailResponse,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  THREAD_GIT_ACTIONS_CAPABILITY,
  type ThreadGitActionTarget,
} from "@pwragent/shared/contracts/thread-git-actions";
import { threadSupportsFederationCapability } from "../../../lib/federated-thread-events";

/** The owner's read of each of a thread's folders, from its selected detail. */
export type OwnerWorkspaceDirectory = NonNullable<NavigationSelectedDetailResponse["workspaceDirectories"]>[number];

type LinkedDirectory = NavigationThreadSummary["linkedDirectories"][number];

/**
 * Who runs a thread's Details › Folders & git actions, as the request names
 * it: this instance for its own thread, the owner for a peer's. Undefined
 * when the owner cannot take them, because it predates them or withholds
 * turn control; the rail then shows the branch read-only and offers no
 * Commit & push.
 */
export function resolveThreadGitActionTarget(thread: NavigationThreadSummary): ThreadGitActionTarget | undefined {
  const ref = thread.federation?.ref;
  if (!ref || !isRemoteFederationTarget(ref.target)) {
    return { backend: thread.source, threadId: thread.id };
  }
  if (!threadSupportsFederationCapability(thread, THREAD_GIT_ACTIONS_CAPABILITY)
    || !threadSupportsFederationCapability(thread, "turn_control")) {
    return undefined;
  }
  return {
    backend: ref.backend,
    threadId: ref.threadId,
    federationTarget: { scope: "remote", instanceId: ref.target.instanceId },
  };
}

export function normalizeLinkedProjectPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * The git status that lists the branches a thread's folder can switch to.
 *
 * A peer's thread lists its owner's branches, from the owner's read of that
 * very folder. This instance's tracked project at the same path is this
 * machine's checkout, whose branches the owner may not have; it stands in
 * only in a viewer window, where every tracked project is the owner's. This
 * instance's thread lists its tracked project's, which a worktree shares.
 */
export function resolveBranchPickerGitStatus(params: {
  directory: Pick<LinkedDirectory, "id" | "path">;
  remoteOwner: boolean;
  /** This window fronts the owner, so its tracked projects are the owner's. */
  trackedProjectsAreOwners: boolean;
  ownerWorkspaceDirectories?: readonly OwnerWorkspaceDirectory[];
  trackedDirectories?: readonly { path?: string; gitStatus?: NavigationDirectoryGitStatus }[];
}): NavigationDirectoryGitStatus | undefined {
  const wanted = normalizeLinkedProjectPath(params.directory.path);
  const tracked = (): NavigationDirectoryGitStatus | undefined =>
    params.trackedDirectories?.find((candidate) => candidate.path !== undefined
      && normalizeLinkedProjectPath(candidate.path) === wanted)?.gitStatus;
  if (!params.remoteOwner) return tracked();
  // The owner keys its read by the folder's id, which is the owner's path.
  const owner = params.ownerWorkspaceDirectories?.find((candidate) => candidate.key === params.directory.id
    || (candidate.path !== undefined && normalizeLinkedProjectPath(candidate.path) === wanted))?.gitStatus;
  if (owner) return owner;
  return params.trackedProjectsAreOwners ? tracked() : undefined;
}
