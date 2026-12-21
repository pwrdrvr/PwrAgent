import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";

type RepositoryIdentity = {
  provider: string;
  org: string;
  repo: string;
};

export function primaryRepositoryKey(thread: NavigationThreadSummary): string | undefined {
  const primaryRepository = threadPrimaryRepository(thread);
  return primaryRepository ? repositoryIdentityKey(primaryRepository) : undefined;
}

/**
 * The owner resolves `primaryGitRepository` from the thread's primary
 * workspace. Prefer it to the provider's origin, which still names the
 * project the session started in after a move to another project.
 */
export function threadPrimaryRepository(
  thread: NavigationThreadSummary,
): RepositoryIdentity | undefined {
  const primaryGitRepository = thread.primaryGitRepository?.trim();
  return (primaryGitRepository
    ? parseRepositoryIdentity(`https://${primaryGitRepository}`)
    : undefined)
    ?? parseRepositoryIdentity(thread.gitOriginUrl);
}

/**
 * Whether a PR belongs to the thread's checkout: its repository, or the fork
 * it pushes to. Without a parseable origin, the head-branch match alone
 * decides.
 */
export function isThreadRepositoryPr(
  primaryKey: string | undefined,
  pr: PrSummary,
): boolean {
  if (primaryKey === undefined) {
    return true;
  }
  return repositoryIdentityKey(pr) === primaryKey
    || (pr.sourceRepository !== undefined
      && repositoryIdentityKey(pr.sourceRepository) === primaryKey);
}

function parseRepositoryIdentity(
  remoteUrl?: string,
): RepositoryIdentity | undefined {
  const value = remoteUrl?.trim();
  if (!value) {
    return undefined;
  }

  const scpLike = value.match(/^[^@/]+@([^:]+):(.+)$/);
  let provider: string;
  let path: string;
  if (scpLike) {
    provider = scpLike[1]!;
    path = scpLike[2]!;
  } else {
    try {
      const parsed = new URL(value);
      if (!parsed.hostname) {
        return undefined;
      }
      provider = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return undefined;
    }
  }

  const segments = path
    .replace(/^\/+/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean);
  if (segments.length < 2) {
    return undefined;
  }

  const repo = segments.at(-1);
  const org = segments.slice(0, -1).join("/");
  if (!org || !repo) {
    return undefined;
  }

  return { provider, org, repo };
}

export function repositoryIdentityKey(identity: RepositoryIdentity): string {
  return [
    normalizeRepositoryProvider(identity.provider),
    identity.org,
    identity.repo,
  ]
    .map((part) => part.trim().toLowerCase())
    .join("/");
}

function normalizeRepositoryProvider(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  // GitHub documents ssh.github.com:443 as an alternate SSH transport for
  // networks that block port 22. PR URLs still identify that forge as
  // github.com, so compare both hostnames as the same provider.
  return normalized === "ssh.github.com" ? "github.com" : normalized;
}

/**
 * Precomputes whether each PR chip in `prs` needs its `org/repo` prefix in
 * O(n) time instead of rescanning `prs` per chip.
 */
export function createRepoPrefixMatcher(
  thread: NavigationThreadSummary,
  prs: readonly PrSummary[],
): (pr: PrSummary) => boolean {
  const primaryRepository = threadPrimaryRepository(thread);
  if (primaryRepository) {
    const primaryKey = repositoryIdentityKey(primaryRepository);
    return (pr) => {
      if (!pr.org.trim() || !pr.repo.trim()) {
        return false;
      }
      return primaryKey !== repositoryIdentityKey(pr);
    };
  }

  let hasMultipleRepos = false;
  if (prs.length > 1) {
    const firstKey = `${prs[0]!.org}/${prs[0]!.repo}`;
    for (let index = 1; index < prs.length; index += 1) {
      const candidate = prs[index]!;
      if (`${candidate.org}/${candidate.repo}` !== firstKey) {
        hasMultipleRepos = true;
        break;
      }
    }
  }
  return (pr) => {
    if (!pr.org.trim() || !pr.repo.trim()) {
      return false;
    }
    return hasMultipleRepos;
  };
}

/** Whether a PR's chip names its repository (`org/repo#12`), not just `#12`. */
export function needsRepoPrefix(
  thread: NavigationThreadSummary,
  pr: PrSummary,
  prs: readonly PrSummary[],
): boolean {
  // Deleted fork heads can leave retained PRs without repository metadata.
  // Never opt those chips into a prefix: PrChip would otherwise render the
  // malformed `/#123` instead of preserving the unqualified fallback.
  if (!pr.org.trim() || !pr.repo.trim()) {
    return false;
  }

  const primaryRepository = threadPrimaryRepository(thread);
  if (primaryRepository) {
    return repositoryIdentityKey(primaryRepository) !== repositoryIdentityKey(pr);
  }

  if (prs.length <= 1) {
    return false;
  }
  const firstKey = `${prs[0]!.org}/${prs[0]!.repo}`;
  return prs.some((candidate) => `${candidate.org}/${candidate.repo}` !== firstKey);
}
