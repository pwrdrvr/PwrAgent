import { describe, expect, it } from "vitest";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { NavigationDirectoryGitStatus, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { THREAD_GIT_ACTIONS_CAPABILITY } from "@pwragent/shared/contracts/thread-git-actions";
import { resolveBranchPickerGitStatus, resolveThreadGitActionTarget } from "../thread-git-action-owner";

const base: NavigationThreadSummary = {
  id: "row-id", title: "Thread", titleSource: "explicit", source: "codex",
  linkedDirectories: [], inbox: { inInbox: false },
};
const ownerStatus = { currentBranch: "owner-main", branches: ["owner-main", "owner-topic"] } as NavigationDirectoryGitStatus;
const localStatus = { currentBranch: "local-main", branches: ["local-main"] } as NavigationDirectoryGitStatus;

function cases<A, B>(left: readonly A[], right: readonly B[]): Array<[A, B]> {
  return left.flatMap((a) => right.map((b): [A, B] => [a, b]));
}

function subsets<T>(values: readonly T[]): T[][] {
  return values.reduce<T[][]>((all, value) => [...all, ...all.map((subset) => [...subset, value])], [[]]);
}

describe("Details › Folders & git owner rules", () => {
  it("names the owner for a peer's thread only when it takes Git actions", () => {
    // Every grant set, exhaustively: the space is 16 cases.
    for (const [capabilities, remote] of cases(subsets<FederationCapability>(
      [THREAD_GIT_ACTIONS_CAPABILITY, "turn_control", "thread_detail"]), [false, true])) {
      const thread: NavigationThreadSummary = remote
        ? { ...base, federation: {
          ref: { backend: "claude", threadId: "owner-id", target: { scope: "remote", instanceId: "peer" } },
          instanceLabel: "Peer", capabilities,
        } } as NavigationThreadSummary
        : base;
      const target = resolveThreadGitActionTarget(thread);
      if (!remote) {
        expect(target).toEqual({ backend: "codex", threadId: "row-id" });
        continue;
      }
      const takes = capabilities.includes(THREAD_GIT_ACTIONS_CAPABILITY) && capabilities.includes("turn_control");
      // The owner's own ids, never this window's row ids.
      expect(target).toEqual(takes
        ? { backend: "claude", threadId: "owner-id", federationTarget: { scope: "remote", instanceId: "peer" } }
        : undefined);
    }
  });

  it("lists a peer thread's branches from its owner, never from this machine's checkout", () => {
    const flags = [false, true];
    for (const [[remoteOwner, viewerWindow], [ownerRead, trackedMatch]] of cases(cases(flags, flags), cases(flags, flags))) {
      const directory = { id: "/owner/Project", path: "/owner/Project" };
      const status = resolveBranchPickerGitStatus({
        directory,
        remoteOwner,
        trackedProjectsAreOwners: viewerWindow,
        ownerWorkspaceDirectories: ownerRead
          ? [{ key: "/owner/Project", label: "Project", path: "/owner/Project", gitStatus: ownerStatus }]
          : [],
        trackedDirectories: trackedMatch ? [{ path: "/owner/Project/", gitStatus: localStatus }] : [],
      });
      if (!remoteOwner) expect(status).toBe(trackedMatch ? localStatus : undefined);
      else if (ownerRead) expect(status).toBe(ownerStatus);
      // A viewer window's tracked projects are the owner's; a main window's are not.
      else expect(status).toBe(viewerWindow && trackedMatch ? localStatus : undefined);
    }
  });
});
