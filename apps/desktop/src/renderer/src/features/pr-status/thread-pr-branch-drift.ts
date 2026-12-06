import { useMemo } from "react";
import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { findBranchDriftPr, type PrBranchDrift } from "./pr-branch-drift";
import {
  isThreadRepositoryPr,
  primaryRepositoryKey,
  repositoryIdentityKey,
} from "./thread-pr-repository";

export function useThreadPrBranchDrift(thread: NavigationThreadSummary | undefined): PrBranchDrift | undefined {
  const working = thread?.gitWorkingState;
  const baseBranch = working?.baseBranch;
  const baseRepository = working?.baseRepository?.trim().toLowerCase() || undefined;
  const behind = working?.baseBehindCommitCount;
  const ahead = working?.baseAheadCommitCount;
  const upstreamBranch = working?.upstreamBranch;
  const upstreamBehind = working?.upstreamBehindCommitCount;
  const repository = thread && primaryRepositoryKey(thread);
  const pr = thread && baseBranch && findBranchDriftPr({
    prs: thread.prs ?? [],
    branch: thread.observedGitBranch?.trim() || thread.gitBranch,
    baseBranch,
    isThreadRepository: (candidate) => {
      if (baseRepository) {
        if (repositoryIdentityKey(candidate) === baseRepository) {
          return true;
        }
        // When Git measured a non-origin remote (e.g. `upstream/main` on
        // `tobi/disktree` while `origin` is a separate fork/product repo),
        // keep those counts off PRs targeting `origin`.
        if (repository && baseRepository !== repository) {
          return false;
        }
      }
      return isThreadRepositoryPr(repository, candidate);
    },
  });
  const prKey = pr ? buildPullRequestStatusKey(pr) : undefined;

  // Keep the same object until a count or its owning PR changes.
  return useMemo(
    () => prKey && baseBranch
      ? {
          prKey,
          baseBranch,
          behind,
          ahead,
          ...(upstreamBranch ? { upstreamBranch, upstreamBehind } : {}),
        }
      : undefined,
    [prKey, baseBranch, behind, ahead, upstreamBranch, upstreamBehind],
  );
}
