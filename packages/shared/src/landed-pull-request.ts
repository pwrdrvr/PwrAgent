import {
  normalizePullRequestProvider,
  resolvePullRequestIdentity,
  type PrSummary,
} from "./contracts/navigation";
import type { ThreadGitWorkingState } from "./contracts/normalized-app-server";

const GIT_OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export type LandedPullRequestGitState = Pick<
  ThreadGitWorkingState,
  "headCommit" | "baseAheadCommitCount" | "baseRepository" | "unpushedCommits"
>;

export type ResolveLandedPullRequestInput = {
  prs?: readonly PrSummary[] | null;
  gitWorkingState?: LandedPullRequestGitState | null;
  /** Current checkout branch name (from `observedGitBranch` or `gitBranch`). */
  branch?: string | null;
  /**
   * Canonical `host/owner/repo` of this checkout when `gitWorkingState.baseRepository`
   * is absent (for example, a local-only base ref in a multi-folder thread).
   */
  repositoryKey?: string | null;
};

function normalizeCommitSha(value: string | null | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && GIT_OBJECT_ID.test(normalized) ? normalized : undefined;
}

function normalizeBranchName(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "HEAD" ? trimmed : undefined;
}

function normalizeRepoKey(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed || undefined;
}

function normalizeHost(provider: string): string {
  const normalized = normalizePullRequestProvider(provider).trim().toLowerCase();
  return normalized === "ssh.github.com" ? "github.com" : normalized;
}

function prRepositoryKeys(pr: PrSummary): string[] {
  const keys: string[] = [];
  const identity = resolvePullRequestIdentity(pr);
  const provider = normalizeHost(identity.provider);
  const org = identity.org?.trim().toLowerCase();
  const repo = identity.repo?.trim().toLowerCase();
  if (provider && org && repo) {
    keys.push(`${provider}/${org}/${repo}`);
  }
  if (pr.sourceRepository) {
    const sourceProvider = normalizeHost(pr.sourceRepository.provider);
    const sourceOrg = pr.sourceRepository.org.trim().toLowerCase();
    const sourceRepo = pr.sourceRepository.repo.trim().toLowerCase();
    if (sourceProvider && sourceOrg && sourceRepo) {
      keys.push(`${sourceProvider}/${sourceOrg}/${sourceRepo}`);
    }
  }
  return keys;
}

function prMatchesBaseRepository(
  pr: PrSummary,
  baseRepository: string | undefined,
): boolean {
  if (!baseRepository) return true;
  const keys = prRepositoryKeys(pr);
  if (keys.length === 0) return true;
  return keys.includes(baseRepository);
}

/** Whether a PR summary's lifecycle is merged (independent of CI check state). */
export function isMergedPullRequest(pr: PrSummary): boolean {
  if (pr.lifecycleState !== undefined) {
    return pr.lifecycleState === "merged";
  }
  return pr.state === "merged";
}

/** Whether a PR summary is still open (neither merged nor closed). */
export function isOpenPullRequest(pr: PrSummary): boolean {
  if (pr.lifecycleState !== undefined) {
    return pr.lifecycleState === "open";
  }
  return pr.state !== "merged" && pr.state !== "closed";
}

function isOpenPullRequestOnCheckout(
  pr: PrSummary,
  headCommit: string | undefined,
  branch: string | undefined,
  baseRepository: string | undefined,
): boolean {
  if (!isOpenPullRequest(pr)) return false;
  const prHeadSha = normalizeCommitSha(pr.headSha);
  if (headCommit && prHeadSha && prHeadSha === headCommit) {
    return true;
  }
  const prHeadBranch = normalizeBranchName(pr.headRefName);
  if (branch && prHeadBranch && prHeadBranch === branch && prMatchesBaseRepository(pr, baseRepository)) {
    return true;
  }
  return false;
}

type LandedCandidate = {
  pr: PrSummary;
  /** Higher rank wins: exact headSha (3) > commitShas (2) > branch+0-ahead fallback (1). */
  matchRank: number;
  mergedAt: number;
};

/**
 * The merged pull request whose landed commit IS (or contains) this checkout's
 * current `HEAD`, when no open pull request is active on the same checkout;
 * otherwise `undefined`.
 *
 * Covers squash merges, rebase merges, and regular merges using only the
 * already-cached `gitWorkingState.headCommit` and forge PR summaries:
 *
 * - After a squash or rebase merge, Git ancestry against `baseBranch` still
 *   counts the landed commits as ahead (and their diff as uncommitted-to-base),
 *   even though `HEAD` is byte-for-byte identical to the merged PR's `headSha`.
 * - As soon as a new commit is made after the merge, `HEAD` moves off the
 *   merged PR's `headSha`, so this returns `undefined` and the new work shows.
 * - Uncommitted edits (`dirtyFiles` / `untrackedFiles`) are orthogonal and
 *   continue to display on their own row.
 */
export function resolveLandedPullRequest(
  input: ResolveLandedPullRequestInput,
): PrSummary | undefined {
  const prs = input.prs;
  const git = input.gitWorkingState;
  if (!prs?.length || !git) return undefined;

  const headCommit = normalizeCommitSha(git.headCommit);
  const branch = normalizeBranchName(input.branch);
  const effectiveRepository = normalizeRepoKey(git.baseRepository)
    ?? normalizeRepoKey(input.repositoryKey);

  // Scan merged PR candidates first: active threads with only open PRs take
  // zero URL parses and zero open-PR checks.
  let best: LandedCandidate | undefined;
  for (const pr of prs) {
    if (!isMergedPullRequest(pr)) continue;
    const prBaseBranch = normalizeBranchName(pr.baseRefName);
    const prHeadBranch = normalizeBranchName(pr.headRefName);
    // When both the checkout's named branch and the merged PR's head branch
    // are known, they must agree (detached HEAD normalizes `branch` to
    // undefined and still matches by commit SHA). Also reject matching a PR's
    // base branch after a fast-forward merge when `headRefName` is absent.
    if (branch && prHeadBranch && prHeadBranch !== branch) {
      continue;
    }
    if (branch && prBaseBranch && prBaseBranch === branch && prHeadBranch !== branch) {
      continue;
    }
    let matchRank = 0;
    const prHeadSha = normalizeCommitSha(pr.headSha);
    const hasKnownPrCommit = Boolean(
      prHeadSha || pr.commitShas?.some((sha) => normalizeCommitSha(sha) !== undefined),
    );
    if (headCommit && prHeadSha === headCommit) {
      matchRank = 3;
    } else if (
      headCommit
      && pr.commitShas?.some((sha) => normalizeCommitSha(sha) === headCommit)
    ) {
      matchRank = 2;
    } else if (
      (!headCommit || !hasKnownPrCommit)
      && git.baseAheadCommitCount === 0
      && (git.unpushedCommits ?? 0) === 0
      && branch !== undefined
      && prHeadBranch === branch
      && prMatchesBaseRepository(pr, effectiveRepository)
    ) {
      // Fallback for regular/fast-forward merges when `headCommit` or
      // `pr.headSha` is absent from an older cached snapshot.
      matchRank = 1;
    }
    if (matchRank === 0) continue;

    const mergedAt = pr.mergedAt ?? pr.closedAt ?? -1;
    if (
      !best
      || matchRank > best.matchRank
      || (matchRank === best.matchRank && mergedAt > best.mergedAt)
      || (matchRank === best.matchRank && mergedAt === best.mergedAt && pr.number > best.pr.number)
    ) {
      best = { pr, matchRank, mergedAt };
    }
  }
  if (!best) return undefined;

  if (prs.some((pr) => isOpenPullRequestOnCheckout(pr, headCommit, branch, effectiveRepository))) {
    return undefined;
  }
  return best.pr;
}

/**
 * Commits not yet on any remote, accounting for a checkout whose `HEAD` has
 * already landed in a merged PR (even if the working-state cache predated the
 * forge status update after remote branch deletion).
 */
export function effectiveUnpushedCommitCount(
  input: ResolveLandedPullRequestInput,
): number {
  const raw = input.gitWorkingState?.unpushedCommits ?? 0;
  if (raw <= 0) return raw;
  return resolveLandedPullRequest(input) ? 0 : raw;
}

/**
 * Commits ahead of the base branch, accounting for a checkout whose `HEAD` has
 * already landed via squash, rebase, or regular merge.
 */
export function effectiveBaseAheadCommitCount(
  input: ResolveLandedPullRequestInput,
): number | undefined {
  const raw = input.gitWorkingState?.baseAheadCommitCount;
  if (raw === undefined || raw <= 0) return raw;
  return resolveLandedPullRequest(input) ? 0 : raw;
}
