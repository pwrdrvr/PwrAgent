import type { ForgeKind } from "@pwragent/shared/forge-product";
import type { ProjectForgeLink } from "@pwragent/shared/contracts/project-forge-links";
import type { ForgeRepository } from "./forge-tool-contract";
import type { NamedForgeRemote } from "./git-remote";

/**
 * Which forge pages a project card links to.
 *
 * A checkout's remotes say where its repositories live; the forge says which
 * of them is a fork, of what, and where the signed-in account can push. From
 * both, the card offers at most two pages:
 *
 * 1. The repository the operator works in: the first remote they can push
 *    to (`origin` first), or `origin` (else the first forge remote) when the
 *    forge did not say.
 * 2. When that repository is a fork, the repository it was forked from,
 *    where its pull requests go, even if no remote points there. Without the
 *    forge's answer, a remote named `upstream` stands in for it.
 *
 * Lookups run only when a card asks: at most once per project every
 * `PROJECT_FORGE_LINKS_MIN_INTERVAL_MS`, reusing each repository's forge
 * answer for `REPOSITORY_METADATA_TTL_MS`.
 */

export const PROJECT_FORGE_LINKS_MIN_INTERVAL_MS = 30_000;
const REPOSITORY_METADATA_TTL_MS = 5 * 60_000;
const REPOSITORY_METADATA_RETRY_MS = 60_000;
const REPOSITORY_METADATA_TIMEOUT_MS = 5_000;
/** A checkout with many contributor remotes must not fan out per hover. */
export const MAX_REPOSITORY_METADATA_READS = 4;
const MAX_CACHED_PROJECTS = 256;
const MAX_CACHED_REPOSITORIES = 512;

/** What a forge said about one repository. Every field may be missing. */
export type RepositoryMetadata = {
  /** The forge's canonical name, which follows renames and transfers. */
  nameWithOwner?: string;
  isFork?: boolean;
  /** The fork's parent on the same host. */
  parent?: string;
  canPush?: boolean;
};

const GITHUB_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITLAB_NAME = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nameOf(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

/** GitHub REST `repos/:owner/:repo`. `permissions` is present only for a signed-in viewer. */
export function parseGitHubRepositoryMetadata(payload: unknown): RepositoryMetadata | undefined {
  const repository = record(payload);
  if (!repository) return undefined;
  const permissions = record(repository.permissions);
  const parent = nameOf(record(repository.parent)?.full_name, GITHUB_NAME);
  return {
    nameWithOwner: nameOf(repository.full_name, GITHUB_NAME),
    isFork: typeof repository.fork === "boolean" ? repository.fork : undefined,
    parent,
    canPush: permissions
      ? permissions.push === true || permissions.maintain === true || permissions.admin === true
      : undefined,
  };
}

/** GitLab's Developer role, the lowest that can push. */
const GITLAB_DEVELOPER_ACCESS = 30;

/** GitLab `projects/:id`. A parent the viewer cannot see is left out by GitLab. */
export function parseGitLabRepositoryMetadata(payload: unknown): RepositoryMetadata | undefined {
  const project = record(payload);
  if (!project) return undefined;
  const forkedFrom = record(project.forked_from_project);
  const permissions = record(project.permissions);
  // Both levels are null for access GitLab does not report here: membership
  // inherited from a parent group, or an instance administrator. Only a
  // reported level says whether the viewer can push.
  const levels = permissions
    ? [record(permissions.project_access)?.access_level, record(permissions.group_access)?.access_level]
      .filter((level): level is number => typeof level === "number")
    : [];
  return {
    nameWithOwner: nameOf(project.path_with_namespace, GITLAB_NAME),
    // GitLab omits the parent it hides, but a fork still carries the key.
    isFork: forkedFrom ? true : "forked_from_project" in project ? false : undefined,
    parent: nameOf(forkedFrom?.path_with_namespace, GITLAB_NAME),
    canPush: levels.length > 0 ? levels.some((level) => level >= GITLAB_DEVELOPER_ACCESS) : undefined,
  };
}

export function parseRepositoryMetadata(provider: ForgeKind, payload: unknown): RepositoryMetadata | undefined {
  return provider === "github"
    ? parseGitHubRepositoryMetadata(payload)
    : parseGitLabRepositoryMetadata(payload);
}

/** Case-insensitive identity, the way both forges compare names. */
export function forgeRepositoryKey(provider: ForgeKind, host: string, nameWithOwner: string): string {
  return `${provider}:${host}/${nameWithOwner}`.toLowerCase();
}

function remoteKey(remote: NamedForgeRemote): string {
  return forgeRepositoryKey(remote.provider, remote.repo.host, `${remote.repo.owner}/${remote.repo.repo}`);
}

export function forgeRepositoryPageUrl(host: string, nameWithOwner: string): string {
  return `https://${host}/${nameWithOwner.split("/").map(encodeURIComponent).join("/")}`;
}

/** `origin`, then `upstream`, then the rest in Git's order: whose forge answers matter most. */
export function remotesForMetadata(remotes: readonly NamedForgeRemote[]): NamedForgeRemote[] {
  const rank = (name: string) => name === "origin" ? 0 : name === "upstream" ? 1 : 2;
  const seen = new Set<string>();
  return remotes
    .map((remote, index) => ({ remote, index }))
    .sort((left, right) => rank(left.remote.name) - rank(right.remote.name) || left.index - right.index)
    .map(({ remote }) => remote)
    .filter((remote) => {
      const key = remoteKey(remote);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

type Candidate = {
  remote: NamedForgeRemote;
  name: string;
  key: string;
  metadata: RepositoryMetadata | undefined;
};

/** The links a project card shows, from its remotes and what the forge said of each. */
export function selectProjectForgeLinks(
  remotes: readonly NamedForgeRemote[],
  metadataFor: (remote: NamedForgeRemote) => RepositoryMetadata | undefined,
): ProjectForgeLink[] {
  // One candidate per repository, keyed by the forge's canonical name so a
  // renamed remote URL and the current one are the same repository.
  const candidates: Candidate[] = [];
  const byKey = new Map<string, Candidate>();
  const ordered = [
    ...remotes.filter(({ name }) => name === "origin"),
    ...remotes.filter(({ name }) => name !== "origin"),
  ];
  for (const remote of ordered) {
    const metadata = metadataFor(remote);
    const name = metadata?.nameWithOwner ?? `${remote.repo.owner}/${remote.repo.repo}`;
    const key = forgeRepositoryKey(remote.provider, remote.repo.host, name);
    if (byKey.has(key)) continue;
    const candidate = { remote, name, key, metadata };
    byKey.set(key, candidate);
    candidates.push(candidate);
  }
  const primary = candidates.find(({ metadata }) => metadata?.canPush === true) ?? candidates[0];
  if (!primary) return [];

  const { provider, repo: { host } } = primary.remote;
  const parentKey = primary.metadata?.parent
    ? forgeRepositoryKey(provider, host, primary.metadata.parent)
    : undefined;
  let upstream: ProjectForgeLink | undefined;
  if (primary.metadata?.parent && parentKey !== primary.key) {
    const known = byKey.get(parentKey!);
    upstream = link(known ?? {
      remote: primary.remote, name: primary.metadata.parent, key: parentKey!, metadata: undefined,
    }, "upstream");
  } else if (primary.metadata?.isFork !== false) {
    // No parent from the forge: the conventional `upstream` remote is the
    // best evidence of where this checkout's pull requests go.
    const named = candidates.find(({ remote, key }) => remote.name === "upstream" && key !== primary.key);
    if (named) upstream = link(named, "upstream");
  }
  const primaryRole = primary.metadata?.isFork === true ? "fork" : "repository";
  return upstream ? [link(primary, primaryRole), upstream] : [link(primary, primaryRole)];
}

function link(candidate: Candidate, role: ProjectForgeLink["role"]): ProjectForgeLink {
  const { provider, repo: { host } } = candidate.remote;
  const canPush = candidate.metadata?.canPush;
  return {
    provider,
    host,
    nameWithOwner: candidate.name,
    url: forgeRepositoryPageUrl(host, candidate.name),
    role,
    ...(canPush === undefined ? {} : { canPush }),
  };
}

export type ProjectForgeLinksPorts = {
  /** `fresh` re-reads Git config instead of the shared remote cache. */
  readRemotes: (cwd: string, options: { fresh: boolean }) => Promise<NamedForgeRemote[]>;
  readRepository: (repository: ForgeRepository, signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
};

export type ProjectForgeLinksReader = (cwd: string) => Promise<ProjectForgeLink[]>;

type ProjectEntry = { links?: ProjectForgeLink[]; checkedAt: number; pending?: Promise<ProjectForgeLink[]> };
type MetadataEntry = {
  value: RepositoryMetadata | undefined;
  fetchedAt: number;
  /** The last read failed; `value` is an older answer kept for display. */
  failed?: true;
  pending?: Promise<RepositoryMetadata | undefined>;
};

function remember<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

export function createProjectForgeLinksReader(ports: ProjectForgeLinksPorts): ProjectForgeLinksReader {
  const now = ports.now ?? Date.now;
  const projects = new Map<string, ProjectEntry>();
  const repositories = new Map<string, MetadataEntry>();

  const readMetadata = (remote: NamedForgeRemote): Promise<RepositoryMetadata | undefined> => {
    const key = remoteKey(remote);
    const cached = repositories.get(key);
    if (cached?.pending) return cached.pending;
    if (cached) {
      const ttl = cached.value && !cached.failed ? REPOSITORY_METADATA_TTL_MS : REPOSITORY_METADATA_RETRY_MS;
      if (now() - cached.fetchedAt < ttl) return Promise.resolve(cached.value);
    }
    const pending = ports.readRepository(
      { provider: remote.provider, host: remote.repo.host, owner: remote.repo.owner, repo: remote.repo.repo },
      AbortSignal.timeout(REPOSITORY_METADATA_TIMEOUT_MS),
    ).then(
      (payload) => parseRepositoryMetadata(remote.provider, payload),
      () => undefined,
    ).then((value) => {
      // A failed refresh keeps the last good answer, and retries after the
      // shorter window rather than trusting it for a full TTL.
      const kept = value ?? cached?.value;
      remember(repositories, key, {
        value: kept, fetchedAt: now(), ...(value ? {} : { failed: true as const }),
      }, MAX_CACHED_REPOSITORIES);
      return kept;
    });
    remember(repositories, key, {
      value: cached?.value, fetchedAt: cached?.fetchedAt ?? 0, ...(cached?.failed ? { failed: true as const } : {}), pending,
    }, MAX_CACHED_REPOSITORIES);
    return pending;
  };

  const lookup = async (cwd: string, fresh: boolean): Promise<ProjectForgeLink[]> => {
    const remotes = await ports.readRemotes(cwd, { fresh });
    const read = remotesForMetadata(remotes).slice(0, MAX_REPOSITORY_METADATA_READS);
    const answers = new Map<string, RepositoryMetadata | undefined>();
    await Promise.all(read.map(async (remote) => {
      answers.set(remoteKey(remote), await readMetadata(remote));
    }));
    return selectProjectForgeLinks(remotes, (remote) => answers.get(remoteKey(remote)));
  };

  return (cwd) => {
    const entry = projects.get(cwd);
    if (entry?.pending) return entry.pending;
    if (entry?.links && now() - entry.checkedAt < PROJECT_FORGE_LINKS_MIN_INTERVAL_MS) {
      return Promise.resolve(entry.links);
    }
    // The interval runs from when a lookup starts. Dating it from when Git
    // and the forge answered would stretch the renderer's own 30 s window,
    // so a card asking again after 30 s got the cache for a further 30 s.
    const startedAt = now();
    const pending = lookup(cwd, entry !== undefined).then(
      (links) => links,
      // An unreadable checkout keeps what it last showed.
      () => entry?.links ?? [],
    ).then((links) => {
      remember(projects, cwd, { links, checkedAt: startedAt }, MAX_CACHED_PROJECTS);
      return links;
    });
    remember(projects, cwd, { links: entry?.links, checkedAt: entry?.checkedAt ?? 0, pending }, MAX_CACHED_PROJECTS);
    return pending;
  };
}
