import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { findBranchDriftPr, type PrBranchDrift } from "./pr-branch-drift";
import { isThreadRepositoryPr, primaryRepositoryKey } from "./thread-pr-repository";

const driftCache = new WeakMap<NavigationThreadSummary,
  WeakMap<readonly PrSummary[], ReadonlyMap<string, PrBranchDrift>>>();

export function resolveThreadPrBranchDrifts(
  thread: NavigationThreadSummary | undefined,
  prs: readonly PrSummary[] = thread?.prs ?? [],
): ReadonlyMap<string, PrBranchDrift> {
  const cached = thread && driftCache.get(thread)?.get(prs);
  if (cached) return cached;
  const result = new Map<string, PrBranchDrift>();
  const working = thread?.gitWorkingState;
  const baseBranch = working?.baseBranch;
  const baseRepository = working?.baseRepository?.trim().toLowerCase() || undefined;
  const behind = working?.baseBehindCommitCount;
  const ahead = working?.baseAheadCommitCount;
  const upstreamBranch = working?.upstreamBranch;
  const upstreamBehind = working?.upstreamBehindCommitCount;
  const repository = thread && primaryRepositoryKey(thread);
  const pr = thread && baseBranch && findBranchDriftPr({
    prs,
    branch: thread.observedGitBranch?.trim() || thread.gitBranch,
    baseBranch,
    // When Git identified the measured base remote's canonical repository,
    // match against it directly (even if primaryRepositoryKey is absent) so
    // non-origin base drift never leaks onto unrelated or origin-only PRs.
    isThreadRepository: (candidate) => isThreadRepositoryPr(baseRepository ?? repository, candidate),
  });
  const prKey = pr ? buildPullRequestStatusKey(pr) : undefined;
  if (prKey && baseBranch) {
    result.set(prKey, {
      prKey, baseBranch, behind, ahead,
      ...(upstreamBranch ? { upstreamBranch, upstreamBehind } : {}),
    });
  }
  const measuredByPair = new Map((working?.prBaseDrifts ?? []).map((entry) =>
    [`${entry.baseSha}:${entry.headSha}`, entry]));
  for (const candidate of prs) {
    const measured = measuredByPair.get(`${candidate.baseSha?.toLowerCase()}:${candidate.headSha?.toLowerCase()}`);
    if (!measured || !candidate.baseRefName || !candidate.headSha) continue;
    const matched = findBranchDriftPr({
      prs: [candidate],
      branch: thread?.observedGitBranch?.trim() || thread?.gitBranch,
      baseBranch: candidate.baseRefName,
      isThreadRepository: () => true,
      measuredPrHeads: [candidate.headSha.toLowerCase()],
    });
    if (!matched) continue;
    const key = buildPullRequestStatusKey(candidate);
    result.set(key, {
      prKey: key, baseBranch: candidate.baseRefName,
      behind: measured.behind, ahead: measured.ahead,
    });
  }
  if (thread) {
    let byPrs = driftCache.get(thread);
    if (!byPrs) {
      byPrs = new WeakMap();
      driftCache.set(thread, byPrs);
    }
    byPrs.set(prs, result);
  }
  return result;
}
