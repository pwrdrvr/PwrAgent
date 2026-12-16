import { FORGE_PRODUCTS, type ForgeKind } from "@pwragent/shared/forge-product";
import { isWindowsFilesystemPath } from "@pwragent/shared/path-display";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { gitSubprocessDiagnostics } from "../diagnostics/git-subprocess-diagnostics";
import { GitReadCache } from "../git-info/read-cache";
import { getForgeHostRegistry } from "./forge-host-registry";
import { parseGitRemoteConfiguration, type GitRemote, type GitRemoteConfiguration } from "./git-remote-config";
import { canReadSingleBranchOrigin } from "./pr-config-observation";
import { PR_METADATA_PRIORITY, runPrMetadataGit, runPrMetadataProcess, SharedPrMetadataRead, type PrMetadataDemand } from "./pr-metadata-process";

const execFileAsync = promisify(execFile);
const GIT_REMOTE_TIMEOUT_MS = 2_000;
export const REMOTE_CONFIG_KEYS = "^remote\\.|^url\\..*\\.(push)?insteadof$|^branch\\..*\\.(remote|pushremote|merge)$|^includeif\\.|^transfer\\.credentialsinurl$";
/** Remotes change infrequently; re-probing on every PR refresh is wasted work. */
const REMOTE_CACHE_TTL_MS = 5 * 60_000;

/**
 * Resolving a working directory to its GitHub `owner/repo`.
 *
 * The `gh` CLI can infer the repo from the cwd's remotes, while the in-process
 * GraphQL client needs an explicit owner/repo for `repository(owner:, name:)`.
 * PwrAgent still reads the configured remotes before invoking `gh` so a local
 * or non-GitHub checkout cannot accidentally start a GitHub lookup.
 */

export type GitHubRepoRef = {
  /** Remote host, lowercased. Only `github.com` works against api.github.com. */
  host: string;
  owner: string;
  repo: string;
};

/**
 * Parse a git remote URL into its host/owner/repo.
 *
 * Handles the shapes git actually produces:
 *   git@github.com:owner/repo.git
 *   github-work:owner/repo.git
 *   ssh://git@github.com/owner/repo.git
 *   https://github.com/owner/repo(.git)
 *   git://github.com/owner/repo.git
 *   https://user:token@github.com/owner/repo.git
 */
export function parseGitHubRemote(remoteUrl: string): GitHubRepoRef | undefined {
  const repo = parseForgeRemote(remoteUrl);
  return repo && !repo.owner.includes("/") ? repo : undefined;
}

/** Memoize OpenSSH host expansions for the lifetime of one fleet scan or batch.
 * A later scan starts a fresh resolver so OpenSSH Include/Match rules are re-evaluated. */
export function createScopedSshResolver(
  resolve: SshResolver = defaultResolveSshHostname,
): SshResolver {
  const cache = new Map<string, Promise<string | undefined>>();
  return (host, demand) => {
    let pending = cache.get(host);
    if (!pending) {
      pending = resolveSshHostInFlight(host, resolve, demand ?? {});
      cache.set(host, pending);
    }
    return pending;
  };
}

/** Resolve a selected fetch URL without joining an older discovery sample. */
export async function resolveGitHubFetchUrl(
  url: string, resolve: SshResolver = defaultResolveSshHostname,
): Promise<GitHubRepoRef | undefined> {
  const repo = parseGitHubRemote(url);
  return repo ? await resolveForgeRemoteUrl(url, resolve) : undefined;
}

/** Resolve the effective SSH hostname for a single forge remote URL. */
export async function resolveForgeRemoteUrl(
  url: string, resolve: SshResolver = defaultResolveSshHostname,
): Promise<GitHubRepoRef | undefined> {
  const repo = parseForgeRemote(url);
  const host = readSshHost(url);
  if (!repo || !host) return repo;
  if (!/^[\w][\w.-]*$/.test(host)) return undefined;
  const hostname = await resolveSshHostInFlight(host, resolve, {});
  return hostname ? { ...repo, host: hostname.toLowerCase() } : undefined;
}

export function parseForgeRemote(remoteUrl: string): GitHubRepoRef | undefined {
  const url = remoteUrl.trim();
  // A drive-qualified local remote must not be mistaken for an SCP host.
  if (!url || isWindowsFilesystemPath(url)) {
    return undefined;
  }

  // scp-like syntax (`[user@]host:owner/repo.git`) is not a URL, so handle it
  // first. The user is optional, especially when `host` is an SSH config alias.
  const scpLike = url.includes("://")
    ? undefined
    : url.match(/^(?:[^@/:]+@)?([^/:]+):(.+\/.+)$/);
  const parsed = scpLike
    ? { host: scpLike[1]!, path: scpLike[2]! }
    : parseStandardUrl(url);
  if (!parsed) {
    return undefined;
  }

  const segments = parsed.path
    .replace(/^\/+/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean);
  // GitLab namespaces can contain arbitrarily nested subgroups.
  if (segments.length < 2) {
    return undefined;
  }

  const repo = segments.pop();
  const owner = segments.join("/");
  if (!owner || !repo) {
    return undefined;
  }
  return { host: parsed.host.toLowerCase(), owner, repo };
}

function parseStandardUrl(url: string): { host: string; path: string } | undefined {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) {
      return undefined;
    }
    return { host: parsed.hostname, path: parsed.pathname };
  } catch {
    return undefined;
  }
}

export type { GitRemote } from "./git-remote-config";

type ParsedGitRemote = GitRemote & {
  repo: GitHubRepoRef | undefined;
};

type RemoteCacheEntry = {
  value: ParsedGitRemote[];
  names?: string[];
  unconfirmedEmpty?: true;
  readWithGitRemote?: true;
  hasConditionalIncludes?: true;
  sshResolutionFailed?: true;
  readFailed?: true;
  sampleOrder: number;
  originSampleOrder?: number;
  fetchedAt: number;
};
type RemoteNamesWitness = (demand: PrMetadataDemand) => Promise<boolean>;
type ParsedRemoteObservation = Omit<RemoteCacheEntry, "fetchedAt"> & { remoteNamesStillMatch?: RemoteNamesWitness };
type RemoteRead = { checkout: RemoteCacheEntry; polling?: RemoteCacheEntry };

const remoteCache = new Map<string, RemoteCacheEntry>();
const MAX_INVENTORY_REMOTE_NAME_WITNESSES = 256;
const inventoryRemoteNameWitnesses = new Map<RemoteCacheEntry, RemoteNamesWitness>();
const remoteLookups = new Map<string, SharedPrMetadataRead<RemoteRead>>();
const inventoryLookups = new Map<string, SharedPrMetadataRead<RemoteRead>>();
let remoteCacheGeneration = 0;
let remoteSampleOrder = 0;

export function nextRemoteSampleOrder(): number {
  return ++remoteSampleOrder;
}

function orderOfOrigin(observation: ParsedRemoteObservation): number {
  return observation.originSampleOrder ?? observation.sampleOrder;
}

type SshResolver = (host: string, demand?: PrMetadataDemand) => Promise<string | undefined>;
// Share only running OpenSSH evaluations. A completed evaluation belongs to
// its directory's existing TTL; a new probe must evaluate Include/Match again.
let sshLookups = new WeakMap<SshResolver, Map<string, SharedPrMetadataRead<string | undefined>>>();

export function clearGitHubRemoteCache(): void {
  remoteCacheGeneration++;
  remoteCache.clear();
  inventoryRemoteNameWitnesses.clear();
  // Existing callers may finish, but cannot publish into the new cache.
  remoteLookups.clear();
  inventoryLookups.clear();
  sshLookups = new WeakMap();
}

export type InventoryRemoteConfigReader = (cwd: string, demand: PrMetadataDemand) =>
  Promise<{ configuration?: GitRemoteConfiguration; sampleOrder?: number; remoteNamesStillMatch?: RemoteNamesWitness } | undefined>;

export type ResolveGitHubRepoOptions = {
  /** Override the git runner — tests inject canned configured remotes. */
  readRemotes?: (cwd: string) => Promise<GitRemote[]>;
  /** Override OpenSSH hostname expansion — tests inject SSH alias results. */
  resolveSshHostname?: (host: string) => Promise<string | undefined>;
  now?: () => number;
  demand?: PrMetadataDemand;
  /** Re-observe the remote before an action that needs the current checkout. */
  fresh?: boolean;
  /** Confirm an empty config in Git before using it as checkout authority. */
  confirmEmpty?: boolean;
  /** Batch-only config evidence for owner inventory reads. */
  inventoryConfig?: InventoryRemoteConfigReader;
  /** Lets an action compare its own origin evidence with later polling evidence. */
  onOriginSample?: (sampleOrder: number) => void;
};

/**
 * Resolve a working directory to its `origin` repo, cached.
 *
 * Returns `undefined` for a non-git directory, a missing `origin`, or a remote
 * that isn't parseable. Callers that require GitHub must still check `host`.
 * Negative results are cached too, so a local checkout doesn't re-shell on
 * every sweep.
 */
export async function resolveGitHubRepoForDirectory(
  cwd: string,
  options: ResolveGitHubRepoOptions = {},
): Promise<GitHubRepoRef | undefined> {
  const observation = await readParsedGitRemotes(cwd, options);
  options.onOriginSample?.(orderOfOrigin(observation));
  return observation.value.find((remote) => remote.name === "origin")?.repo;
}

/** Read only the effective origin URL. Admission has no use for secondary remotes or cached inventory. */
export async function readCurrentGitHubOrigin(cwd: string): Promise<GitHubRepoRef | undefined> {
  const demand = { priority: () => PR_METADATA_PRIORITY.selected };
  const response = await runPrMetadataGit(cwd, ["remote", "get-url", "--", "origin"], {
    purpose: "pr-remotes", env: buildPwrAgentChildProcessEnv(process.env), timeout: GIT_REMOTE_TIMEOUT_MS, maxBuffer: 16 * 1024,
  }, demand).catch(() => undefined);
  if (!response) return;
  const url = response.stdout.trim();
  const repo = parseGitHubRemote(url);
  if (!repo) return;
  const sshHost = readSshHost(url);
  const host = sshHost ? (await resolveSshHostInFlight(sshHost, defaultResolveSshHostname, demand))?.toLowerCase() : repo.host;
  if (!host) return;
  const resolvedHost = sshHost && host === "ssh.github.com" ? "github.com" : host;
  const registry = getForgeHostRegistry();
  if (registry.resolveHostKind(resolvedHost) === "github" && registry.isHostEnabled("github", resolvedHost)) {
    return { ...repo, host: resolvedHost };
  }
}

/** Resolve a GitHub action target from one current sample of the checkout. */
export async function resolveGitHubRepoForCheckoutAction(cwd: string): Promise<GitHubRepoRef | undefined> {
  // Sample independently of discovery, which may already have read the old URLs.
  const { observation } = await loadParsedGitRemotes(cwd, { fresh: true }, {
    priority: () => PR_METADATA_PRIORITY.selected,
  });
  const registry = getForgeHostRegistry();
  const origin = observation.value.find((remote) => remote.name === "origin")?.repo;
  if (
    origin
    && registry.resolveHostKind(origin.host) === "github"
    && registry.isHostEnabled("github", origin.host)
    && !origin.owner.includes("/")
  ) {
    return origin;
  }

  const repos = collectForgeRepositories(observation.value, "github");
  return repos.length === 1 ? repos[0] : undefined;
}

/** Keep negative observations until the shared remote cache permits a retry. */
export function readObservedGitOrigin(cwd: string): {
  repo?: GitHubRepoRef;
  conclusive: boolean;
  retryAt: number;
  sampleOrder: number;
} | undefined {
  const observation = remoteCache.get(cwd);
  if (!observation) return undefined;
  return { ...observedOrigin(observation), retryAt: observation.fetchedAt + REMOTE_CACHE_TTL_MS, sampleOrder: orderOfOrigin(observation) };
}

function observedOrigin(observation: ParsedRemoteObservation) {
  const origin = observation.value.find((remote) => remote.name === "origin");
  // A listed origin with a failed get-url read is inconclusive. A confirmed
  // remote list without origin establishes absence, even if the list is empty.
  const conclusive = Boolean(origin || (observation.names && !observation.names.includes("origin")));
  return { repo: origin?.repo, conclusive };
}

/**
 * Return whether the checkout has any configured GitHub remote.
 *
 * PR discovery uses this as an eligibility gate before invoking `gh`. Looking
 * at every fetch URL (rather than only `origin`) preserves repositories whose
 * GitHub remote is named `upstream` or another custom name. SSH host aliases
 * are expanded through the local OpenSSH configuration without connecting. A
 * non-git path, a local repository with no remotes, and a repository whose
 * remotes all point elsewhere are authoritative negative answers until the
 * short cache expires.
 */
export async function hasGitHubRemoteForDirectory(
  cwd: string,
  options: ResolveGitHubRepoOptions = {},
): Promise<boolean> {
  return (await resolveGitHubReposForDirectory(cwd, options)).length > 0;
}

/**
 * Resolve every distinct GitHub repository in the checkout's configured
 * remotes. Branch PR lookup queries all of them because a fork checkout may
 * have `origin` pointing at the fork while the PR belongs to `upstream`.
 */
export async function resolveGitHubReposForDirectory(
  cwd: string,
  options: ResolveGitHubRepoOptions = {},
): Promise<GitHubRepoRef[]> {
  return resolveForgeReposForDirectory(cwd, "github", options);
}

/** One remote discovery path, with product host/path policy from the catalog. */
export async function resolveForgeReposForDirectory(
  cwd: string,
  kind?: ForgeKind,
  options: ResolveGitHubRepoOptions = {},
): Promise<GitHubRepoRef[]> {
  return (await observeForgeRepositoriesForDirectory(cwd, kind, options)).repos;
}

export async function observeForgeRepositoriesForDirectory(
  cwd: string,
  kind?: ForgeKind,
  options: ResolveGitHubRepoOptions & { verifyCachedRemoteNames?: boolean } = {},
): Promise<{ repos: GitHubRepoRef[]; refreshedRemoteNames?: string[] }> {
  const previous = remoteCache.get(cwd);
  const observation = await readParsedGitRemotes(cwd, options);
  // Default-branch reads can reuse names sampled by this lookup, while an
  // older identity needs current config evidence. Ref reads stay independent.
  const verifiedNames = options.verifyCachedRemoteNames && observation === previous
    && await inventoryRemoteNameWitnesses.get(observation)?.(options.demand ?? {})
    && remoteCache.get(cwd) === observation;
  return {
    repos: collectForgeRepositories(observation.value, kind),
    refreshedRemoteNames: observation !== previous || verifiedNames ? observation.names : undefined,
  };
}

/** An observation with its own lifetime samples Git without joining or updating per-path caches. */
export async function sampleForgeRepositoriesForDirectory(cwd: string, demand: PrMetadataDemand = {}) {
  const { observation } = await loadParsedGitRemotes(cwd, { fresh: true }, demand);
  return { repos: collectForgeRepositories(observation.value), refreshedRemoteNames: observation.names };
}

/** Sample current Git config while reusing completed identity resolution for matching URLs. */
export function createScheduledPrefetchRemoteReader(cwd: string) {
  let previous: RemoteCacheEntry | undefined;
  const observationForReuse = () => {
    const live = remoteCache.get(cwd);
    if (!isCurrentRemoteObservation(previous)) return isCurrentRemoteObservation(live) ? live : undefined;
    if (!isCurrentRemoteObservation(live)) return previous;
    if (previous.readFailed !== live.readFailed) return previous.readFailed ? live : previous;
    // An older Git sample can finish later while waiting for SSH expansion.
    return live.sampleOrder >= previous.sampleOrder ? live : previous;
  };
  const read = async (
    configuration?: GitRemoteConfiguration,
    options: {
      useGitRemote?: boolean; preferLiveIdentity?: boolean; configSampleOrder?: number;
      validateNegative?: () => Promise<boolean>; verifyPublication?: () => Promise<boolean>;
    } = {},
  ) => {
    const cacheGeneration = remoteCacheGeneration;
    const reused = observationForReuse();
    // Only an established live cache entry can opt into the ordinary TTL.
    // A batch-local config sample alone says nothing about later URL edits.
    const preferCachedIdentity = options.preferLiveIdentity && reused !== undefined && reused.value === remoteCache.get(cwd)?.value;
    const { observation, refreshRemoteNames } = await loadParsedGitRemotes(cwd, {}, {}, {
      configuration, configSampleOrder: options.configSampleOrder, previous: reused,
      useGitRemote: options.useGitRemote, preferCachedIdentity,
    });
    const repos = collectForgeRepositories(observation.value, "github");
    // Matching names or URLs do not refresh the resolved identity's age.
    const fetchedAt = reused && observation.value === reused.value ? reused.fetchedAt : Date.now();
    const snapshot = { ...observation, fetchedAt };
    const complete = hasAllRemoteUrls(observation);
    const keepUsableIdentity = observation.readFailed && isCurrentRemoteObservation(reused)
      && collectForgeRepositories(reused.value, "github").length > 0;
    if (!keepUsableIdentity && (observation.readFailed || observation.unconfirmedEmpty || complete)
      && (repos.length > 0 || !options.validateNegative || await options.validateNegative())) {
      previous = snapshot;
    }
    const hasSshRemotes = observation.value.some(({ url }) => readSshHost(url));
    // A native fallback has no config proof. If an owner read completed
    // during URL or SSH resolution, use its later sample for this branch too.
    const live = remoteCache.get(cwd);
    if (observation.readWithGitRemote && isCurrentRemoteObservation(live) && live.sampleOrder > snapshot.sampleOrder
      && !live.readFailed && !live.sshResolutionFailed && hasAllRemoteUrls(live)) {
      return { repos: collectForgeRepositories(live.value, "github"), refreshedRemoteNames: live.names, refreshRemoteNames };
    }
    const sshIdentityUnchanged = hasSshRemotes ? () => {
      if (!isCurrentRemoteObservation(snapshot)) return false;
      const current = observationForReuse();
      // Git config freshness covers URL changes. For the same URLs, the
      // owner can observe a different SSH hostname without touching Git files.
      return !current || current.value === snapshot.value || !sameRemoteUrls(current.value, snapshot.value)
        || current.value.every(({ repo }, index) => repo?.host === snapshot.value[index]?.repo?.host);
    } : undefined;
    // The live phase can reuse successful SSH or native URL discovery once
    // the caller accepts this sample. Leave current live reads alone.
    const publish = repos.length && complete && !observation.sshResolutionFailed
      && (options.verifyPublication || (!observation.readWithGitRemote && sshIdentityUnchanged))
      ? async () => {
        if (options.verifyPublication && !await options.verifyPublication()) return;
        if (remoteCacheGeneration === cacheGeneration && isCurrentRemoteObservation(snapshot)
          && !isCurrentRemoteObservation(remoteCache.get(cwd)) && !remoteLookups.has(cwd) && !inventoryLookups.has(cwd)) {
          remoteCache.set(cwd, snapshot);
        }
      }
      : undefined;
    return {
      repos, refreshedRemoteNames: observation.names, sshIdentityUnchanged, refreshRemoteNames, publish,
    };
  };
  return {
    read,
    nextSampleOrder: nextRemoteSampleOrder,
    hasLiveIdentity: () => isCurrentRemoteObservation(remoteCache.get(cwd)),
    hasGitHubIdentityFor: (configuration: GitRemoteConfiguration) => {
      const observation = observationForReuse();
      return Boolean(observation && sameRemoteUrls(configuration.remotes, observation.value)
        && collectForgeRepositories(observation.value, "github").length > 0);
    },
    usesGitRemote: () => usesNativeRemoteList(observationForReuse()),
    shouldSkipLookup: () => {
      const observation = observationForReuse();
      // Unavailable checkouts retry on the same schedule as ordinary reads.
      // Their failure has no remote names and establishes no absence.
      return Boolean(observation && (observation.readFailed || observation.unconfirmedEmpty || hasAllRemoteUrls(observation))
        && collectForgeRepositories(observation.value, "github").length === 0);
    },
  };
}

export function isGitConfigNoMatch(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const result = error as { code?: number; stdout?: string; stderr?: string };
  return result.code === 1 && result.stdout === "" && result.stderr === "";
}

function isCurrentRemoteObservation(observation: RemoteCacheEntry | undefined): observation is RemoteCacheEntry {
  return Boolean(observation && Date.now() - observation.fetchedAt < REMOTE_CACHE_TTL_MS);
}

function usesNativeRemoteList(observation: RemoteCacheEntry | undefined): boolean {
  return Boolean(observation?.readWithGitRemote || observation?.hasConditionalIncludes);
}

function hasAllRemoteUrls(observation: ParsedRemoteObservation): boolean {
  const namesWithUrls = new Set(observation.value.map(({ name }) => name));
  return observation.names?.every((name) => namesWithUrls.has(name)) ?? false;
}

function sameRemoteUrls(left: GitRemote[], right: GitRemote[]): boolean {
  return left.length === right.length && left.every(({ name, url }, index) =>
    name === right[index].name && url === right[index].url);
}

function collectForgeRepositories(remotes: ParsedGitRemote[], kind?: ForgeKind): GitHubRepoRef[] {
  const registry = getForgeHostRegistry();
  const repos = new Map<string, GitHubRepoRef>();
  for (const { repo } of remotes) {
    if (!repo) continue;
    const matched = registry.resolveHostKind(repo.host);
    if (!matched || (kind !== undefined && matched !== kind)) continue;
    if (!registry.isHostEnabled(matched, repo.host)) continue;
    if (!FORGE_PRODUCTS[matched].nestedNamespaces && repo.owner.includes("/")) continue;
    const key = `${repo.host}/${repo.owner}/${repo.repo}`.toLowerCase();
    if (!repos.has(key)) repos.set(key, repo);
  }
  return [...repos.values()];
}

export type NamedForgeRemote = { name: string; provider: ForgeKind; repo: GitHubRepoRef };

/**
 * Each fetch remote that names an enabled forge repository, in Git's order,
 * with its remote name kept so callers can tell `origin` from `upstream`.
 * SSH aliases are already expanded to the forge host.
 */
export async function readNamedForgeRemotesForDirectory(
  cwd: string,
  options: ResolveGitHubRepoOptions = {},
): Promise<NamedForgeRemote[]> {
  const registry = getForgeHostRegistry();
  const observation = await readParsedGitRemotes(cwd, options);
  return observation.value.flatMap(({ name, url, repo: parsed }) => {
    if (!parsed) return [];
    // GitHub's SSH-over-443 endpoint names the same repositories as github.com.
    const repo = parsed.host === "ssh.github.com" && readSshHost(url)
      ? { ...parsed, host: "github.com" }
      : parsed;
    const provider = registry.resolveHostKind(repo.host);
    if (!provider || !registry.isHostEnabled(provider, repo.host)) return [];
    if (!FORGE_PRODUCTS[provider].nestedNamespaces && repo.owner.includes("/")) return [];
    return [{ name, provider, repo }];
  });
}

/** Unclassified hosts require explicit product evidence from the caller. */
export async function readForgeRepositoryRemotes(cwd: string): Promise<GitHubRepoRef[]> {
  return (await readParsedGitRemotes(cwd, {})).value.flatMap(({ repo }) => repo ? [repo] : []);
}

const fetchRemoteSshHosts = new GitReadCache<string | undefined>({ ttlMs: REMOTE_CACHE_TTL_MS, maxEntries: 512 });

/** The effective fetch URLs (or bare names) from an existing `git remote --verbose` observation. */
export function parseGitFetchRemotes(output: string): GitRemote[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = /^([^\t]+)\t(?:(.+) \(fetch\)(?: \[[^\r\n]*\])?)?$/.exec(line);
    return match ? [{ name: match[1]!, url: match[2] ?? "" }] : [];
  });
}

export function readGitHubFetchRemotes(remotes: GitRemote[]): Array<{ name: string; repo: GitHubRepoRef }> {
  const registry = getForgeHostRegistry();
  return remotes.flatMap(({ name, url }) => {
    const repo = parseGitHubRemote(url);
    if (!repo) return [];
    if (registry.resolveHostKind(repo.host) === "github" && registry.isHostEnabled("github", repo.host)) {
      return [{ name, repo }];
    }
    const host = readSshHost(url);
    if (!host || !/^[\w][\w.-]*$/.test(host) || registry.resolveHostKind(repo.host)) return [];
    const hostname = repo.host === "ssh.github.com" ? repo.host
      : fetchRemoteSshHosts.readInBackground(host, () => resolveSshHostInFlight(host, defaultResolveSshHostname, {}))
        ?.toLowerCase();
    if (!hostname) return [];
    const resolvedHost = hostname === "ssh.github.com" ? "github.com" : hostname;
    return registry.resolveHostKind(resolvedHost) === "github" && registry.isHostEnabled("github", resolvedHost)
      ? [{ name, repo: { ...repo, host: resolvedHost } }]
      : [];
  });
}

async function readParsedGitRemotes(
  cwd: string,
  options: ResolveGitHubRepoOptions,
): Promise<RemoteCacheEntry> {
  options.demand?.signal?.throwIfAborted();
  const now = options.now ?? (() => Date.now());
  const confirmEmpty = Boolean(options.confirmEmpty || options.fresh);
  const cached = remoteCache.get(cwd);
  if (!options.fresh && cached && now() - cached.fetchedAt < REMOTE_CACHE_TTL_MS
    && !(confirmEmpty && cached.unconfirmedEmpty)) {
    return cached;
  }

  // Only inventory can wait for an inventory batch. Another reader may
  // acquire page or selected demand later through attachment validation.
  const lookups = !confirmEmpty && options.inventoryConfig ? inventoryLookups : remoteLookups;
  // The polling cache can retain a competing conclusive sample. Checkout
  // authority needs the Git result from the checkout lookup it waited for.
  const resultForCaller = (read: RemoteRead) => confirmEmpty ? read.checkout : read.polling ?? read.checkout;
  const checkoutRead = remoteLookups.get(cwd);
  const existing = checkoutRead && !checkoutRead.signal.aborted ? checkoutRead : lookups.get(cwd);
  if (existing && !existing.signal.aborted) {
    const observation = resultForCaller(await existing.read(options.demand));
    // A checkout-authority read can join a cheaper discovery already in
    // flight. Confirm an ambiguous result once the shared read settles.
    return confirmEmpty && observation.unconfirmedEmpty
      ? readParsedGitRemotes(cwd, options)
      : observation;
  }

  const pending = new SharedPrMetadataRead<RemoteRead>(async (demand) => {
    try {
      const { observation: { remoteNamesStillMatch, ...loaded } } = await loadParsedGitRemotes(cwd, options, demand);
      demand.signal?.throwIfAborted();
      const observation = { ...loaded, fetchedAt: now() };
      if (lookups.get(cwd) === pending) {
        const current = remoteCache.get(cwd);
        // Both reads can complete independently. Reconcile only a competing
        // publication, keeping the ordinary TTL and retry rules on each lane.
        if (current && current !== cached) {
          const { conclusive } = observedOrigin(observation);
          const currentConclusive = observedOrigin(current).conclusive;
          if ((currentConclusive && !conclusive)
            || (currentConclusive === conclusive && orderOfOrigin(current) > orderOfOrigin(observation))) {
            return { checkout: observation, polling: current };
          }
        }
        if (current) inventoryRemoteNameWitnesses.delete(current);
        remoteCache.set(cwd, observation);
        if (remoteNamesStillMatch) {
          if (inventoryRemoteNameWitnesses.size >= MAX_INVENTORY_REMOTE_NAME_WITNESSES) {
            inventoryRemoteNameWitnesses.delete(inventoryRemoteNameWitnesses.keys().next().value!);
          }
          inventoryRemoteNameWitnesses.set(observation, remoteNamesStillMatch);
        }
      }
      return { checkout: observation };
    } finally {
      if (lookups.get(cwd) === pending) lookups.delete(cwd);
    }
  });
  lookups.set(cwd, pending);
  return resultForCaller(await pending.read(options.demand));
}

async function loadParsedGitRemotes(
  cwd: string,
  options: ResolveGitHubRepoOptions,
  demand: PrMetadataDemand,
  prefetch?: {
    configuration?: GitRemoteConfiguration; configSampleOrder?: number; previous?: RemoteCacheEntry;
    useGitRemote?: boolean; preferCachedIdentity?: boolean;
  },
): Promise<{ observation: ParsedRemoteObservation; refreshRemoteNames: boolean }> {
  const resolveSshHostname =
    options.resolveSshHostname ?? defaultResolveSshHostname;
  // Also retain resolved values within this probe, including negative answers.
  const localSshLookups = new Map<string, Promise<string | undefined>>();
  try {
    demand.signal?.throwIfAborted();
    const raw: Awaited<ReturnType<typeof defaultReadRemotes>> = prefetch?.configuration ?? (options.readRemotes
      ? { remotes: await options.readRemotes(cwd) }
      : await defaultReadRemotes(cwd, demand, Boolean(options.confirmEmpty || options.fresh), prefetch, options.inventoryConfig));
    const sampleOrder = prefetch?.configSampleOrder ?? raw.configSampleOrder ?? raw.urlSampleOrder ?? nextRemoteSampleOrder();
    const { names, remotes, unconfirmedEmpty, readWithGitRemote: listedWithGitRemote, hasConditionalIncludes } = raw;
    const prior = prefetch?.previous;
    // Listing names against a live identity does not verify that identity's URLs.
    const readWithGitRemote = raw.urlSampleOrder !== undefined ? true : listedWithGitRemote && prior?.readWithGitRemote;
    // Unless Git's remote list was the last observation, unverified branch
    // planning needs a current native list after resolving identity.
    const refreshRemoteNames = !listedWithGitRemote || raw.urlSampleOrder !== undefined;
    if (prior && (remotes === prior.value || (isCurrentRemoteObservation(prior) && sameRemoteUrls(remotes, prior.value)))) {
      return {
        observation: { names, value: prior.value, unconfirmedEmpty, readWithGitRemote, hasConditionalIncludes,
          sshResolutionFailed: prior.sshResolutionFailed, sampleOrder: prior.sampleOrder, originSampleOrder: prior.originSampleOrder },
        refreshRemoteNames,
      };
    }
    let sshResolutionFailed: true | undefined;
    const value = await Promise.all(
      remotes.map(async (remote) => {
        const repo = parseForgeRemote(remote.url);
        const sshHost = readSshHost(remote.url);
        let hostname: Promise<string | undefined> | undefined;
        if (sshHost) {
          hostname = localSshLookups.get(sshHost);
          if (!hostname) {
            hostname = resolveSshHostInFlight(sshHost, resolveSshHostname, demand);
            localSshLookups.set(sshHost, hostname);
          }
        }
        const resolvedHost = await hostname;
        if (sshHost && !resolvedHost) sshResolutionFailed = true;
        return {
          ...remote,
          repo: repo && resolvedHost
            ? { ...repo, host: resolvedHost.toLowerCase() }
            : repo,
        };
      }),
    );
    return {
      observation: {
        names, value, unconfirmedEmpty, readWithGitRemote, hasConditionalIncludes, sshResolutionFailed,
        sampleOrder, originSampleOrder: raw.originSampleOrder, remoteNamesStillMatch: raw.remoteNamesStillMatch,
      },
      refreshRemoteNames,
    };
  } catch {
    demand.signal?.throwIfAborted();
    // Preserve the bounded negative cache, including non-git directories.
    return { observation: { value: [], readFailed: true, sampleOrder: nextRemoteSampleOrder() }, refreshRemoteNames: false };
  }
}

function resolveSshHostInFlight(host: string, resolve: SshResolver, demand: PrMetadataDemand): Promise<string | undefined> {
  demand.signal?.throwIfAborted();
  let lookups = sshLookups.get(resolve);
  if (!lookups) {
    lookups = new Map();
    sshLookups.set(resolve, lookups);
  }
  const existing = lookups.get(host);
  if (existing && !existing.signal.aborted) return existing.read(demand);
  const pending = new SharedPrMetadataRead(async (sharedDemand) => {
    try {
      sharedDemand.signal?.throwIfAborted();
      return await (resolve === defaultResolveSshHostname ? resolve(host, sharedDemand) : resolve(host));
    } finally {
      if (lookups.get(host) === pending) lookups.delete(host);
    }
  });
  lookups.set(host, pending);
  return pending.read(demand);
}

async function defaultReadRemotes(
  cwd: string, demand: PrMetadataDemand, confirmEmpty: boolean,
  prefetch?: { previous?: RemoteCacheEntry; useGitRemote?: boolean; preferCachedIdentity?: boolean },
  inventoryConfig?: InventoryRemoteConfigReader,
): Promise<{
  names?: string[]; remotes: GitRemote[]; unconfirmedEmpty?: true; readWithGitRemote?: true;
  hasConditionalIncludes?: true; configSampleOrder?: number; urlSampleOrder?: number; originSampleOrder?: number;
  remoteNamesStillMatch?: RemoteNamesWitness;
}> {
  const childEnv = buildPwrAgentChildProcessEnv(process.env);
  const gitOptions = {
    purpose: "pr-remotes" as const,
    env: childEnv,
    maxBuffer: 64 * 1024,
    timeout: GIT_REMOTE_TIMEOUT_MS,
  };
  // GIT_CONFIG affects the config subcommand, while remote reads the standard
  // hierarchy. Keep the original Git commands in this case and for unusual
  // configuration. `remote --verbose` prints only the first fetch URL.
  const previous = prefetch?.previous;
  const useNativeList = usesNativeRemoteList(previous) || Boolean(prefetch?.preferCachedIdentity
    && isCurrentRemoteObservation(previous) && hasAllRemoteUrls(previous));
  if (!prefetch?.useGitRemote && !useNativeList
    && !Object.keys(childEnv).some((key) => key.toUpperCase() === "GIT_CONFIG")) {
    let configSampleOrder: number | undefined;
    try {
      const inventory = confirmEmpty ? undefined : await inventoryConfig?.(cwd, demand);
      let configuration = inventory?.configuration;
      configSampleOrder = inventory?.sampleOrder;
      if (!inventory) {
        let allowSingleBranchOrigin = false;
        const { stdout, stderr } = await runPrMetadataGit(cwd,
          ["config", "--null", "--show-scope", "--includes", "--get-regexp", REMOTE_CONFIG_KEYS],
          { ...gitOptions, beforeSpawn: (executable) => {
            configSampleOrder = nextRemoteSampleOrder();
            allowSingleBranchOrigin = !confirmEmpty && Boolean(inventoryConfig) && canReadSingleBranchOrigin(executable, childEnv);
          } }, demand);
        configuration = parseGitRemoteConfiguration(stdout, allowSingleBranchOrigin && !stderr);
      }
      if (configuration?.names.length) return { ...configuration, configSampleOrder, remoteNamesStillMatch: inventory?.remoteNamesStillMatch };
      if (configuration && !confirmEmpty) return { remotes: [], unconfirmedEmpty: true, configSampleOrder };
    } catch (error) {
      demand.signal?.throwIfAborted();
      if (!confirmEmpty && isGitConfigNoMatch(error)) {
        return { remotes: [], unconfirmedEmpty: true, configSampleOrder };
      }
    }
  }

  // An empty config is enough to skip discovery. It takes Git's remote
  // command to distinguish a checkout without an origin from an unavailable one.
  let listSampleOrder: number | undefined;
  const { stdout } = await runPrMetadataGit(cwd, ["remote"],
    { ...gitOptions, beforeSpawn: () => { listSampleOrder = nextRemoteSampleOrder(); } }, demand);
  const names = uniqueNonEmptyLines(stdout);
  // Name agreement is enough for an existing live entry or previously read
  // native URLs. Batch-only config must get URLs before it can warm the cache.
  if (isCurrentRemoteObservation(previous) && useNativeList
    && ((previous.readWithGitRemote && !previous.hasConditionalIncludes) || previous.value === remoteCache.get(cwd)?.value)
    && previous.names?.length === names.length
    && names.every((name, index) => name === previous.names?.[index]) && hasAllRemoteUrls(previous)) {
    return { names, remotes: previous.value, readWithGitRemote: true, hasConditionalIncludes: previous.hasConditionalIncludes };
  }
  // The full observation starts at the list because the URL reads can span
  // an edit. Only the primary origin comparison uses its own URL command.
  const namesSampleOrder = listSampleOrder ?? nextRemoteSampleOrder();
  let originSampleOrder: number | undefined;
  const entries = await Promise.all(
    names.map(async (name): Promise<GitRemote[]> => {
      try {
        let urlSampleOrder: number | undefined;
        const result = await runPrMetadataGit(
          cwd,
          ["remote", "get-url", "--all", name],
          name === "origin" ? { ...gitOptions, beforeSpawn: () => { urlSampleOrder = nextRemoteSampleOrder(); } } : gitOptions,
          demand,
        );
        const urls = uniqueNonEmptyLines(result.stdout);
        if (name === "origin" && urls.length) originSampleOrder = urlSampleOrder ?? nextRemoteSampleOrder();
        return urls.map((url) => ({ name, url }));
      } catch {
        return [];
      }
    }),
  );
  return {
    names, remotes: entries.flat(), readWithGitRemote: true, hasConditionalIncludes: previous?.hasConditionalIncludes,
    urlSampleOrder: namesSampleOrder, originSampleOrder,
  };
}

function uniqueNonEmptyLines(value: string): string[] {
  return [
    ...new Set(
      value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
    ),
  ];
}

export function readSshHost(remoteUrl: string): string | undefined {
  const url = remoteUrl.trim();
  if (!url || isWindowsFilesystemPath(url)) {
    return undefined;
  }
  if (!url.includes("://")) {
    return url.match(/^(?:[^@/:]+@)?([^/:]+):(.+\/.+)$/)?.[1];
  }
  try {
    const parsed = new URL(url);
    return ["ssh:", "git+ssh:", "ssh+git:"].includes(parsed.protocol)
      ? parsed.hostname || undefined
      : undefined;
  } catch {
    return undefined;
  }
}

function defaultResolveSshHostname(host: string, demand?: PrMetadataDemand): Promise<string | undefined> {
  return runPrMetadataProcess(() => readSshHostname(host), demand);
}

async function readSshHostname(host: string): Promise<string | undefined> {
  const finish = gitSubprocessDiagnostics.start("ssh-config", "pr-remotes", { sshHost: host });
  let failed = true;
  try {
    // `ssh -G` evaluates and prints the effective OpenSSH configuration, then
    // exits without connecting. Disabling hostname canonicalization prevents a
    // DNS lookup while still expanding `Host alias` / `HostName github.com`.
    const { stdout } = await execFileAsync(
      "ssh",
      ["-G", "-o", "CanonicalizeHostname=no", host],
      {
        env: buildPwrAgentChildProcessEnv(process.env),
        maxBuffer: 256 * 1024,
        timeout: GIT_REMOTE_TIMEOUT_MS,
      },
    );
    failed = false;
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.match(/^hostname\s+(.+)$/i);
      if (match?.[1]) {
        return match[1].trim() || undefined;
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    finish(failed);
  }
}

export async function resolveGitLabReposForDirectory(
  cwd: string,
  options: ResolveGitHubRepoOptions = {},
): Promise<GitHubRepoRef[]> {
  return resolveForgeReposForDirectory(cwd, "gitlab", options);
}
