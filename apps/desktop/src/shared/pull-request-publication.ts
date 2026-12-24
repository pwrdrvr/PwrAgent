import {
  normalizePullRequestProvider,
  resolvePullRequestIdentity,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { isMergedPullRequest } from "@pwragent/shared/landed-pull-request";

export type OpenPrBaseHint = {
  headRefName: string;
  baseRefName: string;
  baseSha?: string;
  headSha?: string;
  /** Canonical lowercase `host/owner/repo` of the PR's destination repository. */
  repositoryKey: string;
};

/** Provider-observed PR commits were published, regardless of PR lifecycle.
 * Their ancestry remains evidence when local remote refs are stale or deleted.
 */
export function publishedPrCommitShas(prs: PrSummary[]): string[] {
  return [...new Set(prs
    .flatMap((pr) => [pr.headSha ?? "", ...(pr.commitShas ?? [])])
    .map((sha) => sha.trim().toLowerCase())
    .filter((sha) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)))];
}

/**
 * Commit SHAs from merged PRs only. Used by Commit & Push so landed squash or
 * rebase commits whose remote branch was deleted do not read as unpushed,
 * while closed-unmerged or open PRs remain pushable.
 */
export function mergedPrCommitShas(prs: PrSummary[]): string[] {
  return publishedPrCommitShas(prs.filter(isMergedPullRequest));
}

/**
 * Attached open PR targets for a worktree, used to disambiguate multi-remote
 * and stacked base branches without extra Git or forge calls. Detached and
 * terminal PRs are excluded.
 */
export function openPrBaseHints(prs: PrSummary[]): OpenPrBaseHint[] {
  const byKey = new Map<string, OpenPrBaseHint>();
  for (const pr of prs) {
    const lifecycle = pr.lifecycleState
      ?? (pr.state === "merged" || pr.state === "closed" ? pr.state : "open");
    if (lifecycle !== "open") {
      continue;
    }
    const headRefName = pr.headRefName?.trim();
    const baseRefName = pr.baseRefName?.trim();
    const identity = resolvePullRequestIdentity(pr);
    const provider = normalizePullRequestProvider(identity.provider).trim().toLowerCase();
    const org = identity.org?.trim().toLowerCase();
    const repo = identity.repo?.trim().toLowerCase();
    if (!headRefName || !baseRefName || !provider || !org || !repo) {
      continue;
    }
    const repositoryKey = `${provider === "ssh.github.com" ? "github.com" : provider}/${org}/${repo}`;
    const baseSha = pr.baseSha?.trim().toLowerCase();
    const headSha = pr.headSha?.trim().toLowerCase();
    const key = `${repositoryKey}\0${headRefName}\0${baseRefName}\0${baseSha ?? ""}\0${headSha ?? ""}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        headRefName,
        baseRefName,
        repositoryKey,
        ...(baseSha ? { baseSha } : {}),
        ...(headSha ? { headSha } : {}),
      });
    }
  }
  return [...byKey.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, hint]) => hint);
}
