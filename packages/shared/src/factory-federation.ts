import type { ThreadTodo, ThreadTodoProject } from "./contracts/thread-todos";
import type {
  FactoryLinkedThreadSummary,
  FactoryLocalPullRequestState,
} from "./factory-projection";
import type { FactoryReviewCoverageSummary } from "./factory-review-coverage";
import type { ProjectRepositoryIdentity } from "./federation-project-match";

const GITHUB_PR_URL = /^https:\/\/([^/\s?#]+)\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/\d+(?:[/?#]|$)/i;
const GITLAB_MR_URL = /^https:\/\/([^/\s?#]+)\/([^/\s?#]+(?:\/[^/\s?#]+)+)\/-\/merge_requests\/\d+(?:[/?#]|$)/i;

export const FACTORY_REMOTE_REPO_PROJECT_PREFIX = "repo:" as const;
const GITHUB_SEGMENT_RE = /^[a-z0-9_.-]+$/i;

/**
 * Parses a remote-only Factory project key (`repo:github.com/<owner>/<repo>`).
 * Returns `undefined` for local `directory:...` keys or malformed inputs.
 */
export function parseRemoteFactoryProjectKey(
  projectKey: string | undefined,
): { host: "github.com"; owner: string; name: string; repositoryKey: string } | undefined {
  if (typeof projectKey !== "string" || !projectKey.startsWith(FACTORY_REMOTE_REPO_PROJECT_PREFIX)) {
    return undefined;
  }
  const rest = projectKey.slice(FACTORY_REMOTE_REPO_PROJECT_PREFIX.length);
  if (!rest || /\s/.test(rest) || rest.length > 300) return undefined;
  const parts = rest.split("/");
  if (parts.length !== 3) return undefined;
  const [host, owner, name] = parts;
  if (!host || host.toLowerCase() !== "github.com") return undefined;
  if (!owner || !name || !GITHUB_SEGMENT_RE.test(owner) || !GITHUB_SEGMENT_RE.test(name)) {
    return undefined;
  }
  const repositoryKey = `github.com/${owner}/${name}`.toLowerCase();
  return {
    host: "github.com",
    owner,
    name,
    repositoryKey,
  };
}

/** Returns true when `projectKey` is a valid remote-only Factory repository key (`repo:github.com/owner/name`). */
export function isRemoteFactoryProjectKey(projectKey: string | undefined): projectKey is `repo:${string}` {
  return parseRemoteFactoryProjectKey(projectKey) !== undefined;
}

/** Returns true when `projectKey` is either a local `directory:...` key or a valid remote-only `repo:...` key. */
export function isFactoryProjectKey(projectKey: string | undefined): projectKey is string {
  if (typeof projectKey !== "string") return false;
  return projectKey.startsWith("directory:") || isRemoteFactoryProjectKey(projectKey);
}

/** Builds a canonical lowercase remote-only Factory project key (`repo:github.com/owner/name`). */
export function buildRemoteFactoryProjectKey(origin: {
  host?: string;
  owner: string;
  repository?: string;
  name?: string;
}): `repo:${string}` | undefined {
  const host = (origin.host ?? "github.com").trim().toLowerCase();
  const owner = origin.owner.trim();
  const repo = (origin.repository ?? origin.name ?? "").trim();
  if (host !== "github.com" || !GITHUB_SEGMENT_RE.test(owner) || !GITHUB_SEGMENT_RE.test(repo)) {
    return undefined;
  }
  return `${FACTORY_REMOTE_REPO_PROJECT_PREFIX}${host}/${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

/**
 * Normalizes a canonical repository identity (`provider/org/repo`, e.g.
 * `github.com/pwrdrvr/pwragent`) for cross-machine matching. Returns
 * `undefined` when the input does not carry at least `host/owner/repo`.
 */
export function normalizeCanonicalRepositoryKey(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  let normalized = value.trim();
  if (!normalized || /\s/.test(normalized)) return undefined;
  // Normalize standard URL schemes (`https://`, `http://`, `ssh://`, `git://`)
  // and SCP-style SSH remotes (`git@github.com:org/repo.git`).
  normalized = normalized.replace(/^(?:https?|ssh|git):\/\//i, "");
  const scpMatch = /^(?:[^/@:]+@)?([^/:]+):([^/].*)$/.exec(normalized);
  if (scpMatch) {
    normalized = `${scpMatch[1]}/${scpMatch[2]}`;
  } else {
    normalized = normalized.replace(/^[^/@]+@/, "");
  }
  normalized = normalized.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length < 3) return undefined;
  const host = parts[0]!.replace(/:\d+$/, "");
  if (!host.includes(".") && host.toLowerCase() !== "localhost") return undefined;
  return [host, ...parts.slice(1)].join("/").toLowerCase();
}

/** Canonical `host/owner/repo` key for a GitHub (or compatible forge) repository. */
export function canonicalRepositoryKeyFromOrigin(origin: {
  host?: string;
  owner: string;
  repository?: string;
  name?: string;
}): string | undefined {
  const repo = origin.repository ?? origin.name;
  if (!origin.owner || !repo) return undefined;
  return normalizeCanonicalRepositoryKey(`${origin.host ?? "github.com"}/${origin.owner}/${repo}`);
}

/** Extracts canonical `host/owner/repo` from a pull/merge request URL when present. */
export function canonicalRepositoryKeyFromPrUrl(url: string | undefined): string | undefined {
  if (typeof url !== "string" || !url.trim()) return undefined;
  const trimmed = url.trim();
  const github = GITHUB_PR_URL.exec(trimmed);
  if (github) {
    return normalizeCanonicalRepositoryKey(`${github[1]}/${github[2]}/${github[3]}`);
  }
  const gitlab = GITLAB_MR_URL.exec(trimmed);
  if (gitlab) {
    return normalizeCanonicalRepositoryKey(`${gitlab[1]}/${gitlab[2]}`);
  }
  return undefined;
}

/** Collects all deduplicated normalized canonical repository keys from a project/origin source. */
export function collectCanonicalRepositoryKeys(source: (ProjectRepositoryIdentity & {
  origin?: { host?: string; owner: string; repository?: string; name?: string };
}) | undefined): string[] {
  if (!source) return [];
  const keys = new Set<string>();
  const primary = normalizeCanonicalRepositoryKey(source.repositoryKey);
  if (primary) keys.add(primary);
  for (const key of source.repositoryKeys ?? []) {
    const normalized = normalizeCanonicalRepositoryKey(key);
    if (normalized) keys.add(normalized);
  }
  if (source.origin) {
    const fromOrigin = canonicalRepositoryKeyFromOrigin(source.origin);
    if (fromOrigin) keys.add(fromOrigin);
  }
  return [...keys];
}

/** Extracts normalized canonical repository keys directly from a `ThreadTodoProject`. */
export function todoProjectCanonicalRepositoryKeys(project: ThreadTodoProject | undefined): string[] {
  return collectCanonicalRepositoryKeys(project);
}

/**
 * Resolves canonical repository keys for a to-do card from its effective project
 * (`targetProject ?? sourceProject`) and, when an older owner did not project
 * `repositoryKey`, from explicit repository-scoped actions (`merge_pull_request`
 * URL, `add_forge_hands_off_rule.repository`, or `ciApprovals[].repository`).
 */
export function todoCardCanonicalRepositoryKeys(
  card: Pick<ThreadTodo, "sourceProject" | "targetProject" | "action" | "ciApprovals">,
): string[] {
  const project = card.targetProject ?? card.sourceProject;
  const fromProject = todoProjectCanonicalRepositoryKeys(project);
  if (fromProject.length > 0) return fromProject;

  const fallback = new Set<string>();
  if (card.action?.type === "merge_pull_request") {
    const key = canonicalRepositoryKeyFromPrUrl(card.action.pullRequest);
    if (key) fallback.add(key);
  } else if (card.action?.type === "start_review" && card.action.pullRequest) {
    const key = canonicalRepositoryKeyFromPrUrl(card.action.pullRequest);
    if (key) fallback.add(key);
  } else if (card.action?.type === "add_forge_hands_off_rule") {
    const key = normalizeCanonicalRepositoryKey(card.action.repository)
      ?? normalizeCanonicalRepositoryKey(`github.com/${card.action.repository}`);
    if (key) fallback.add(key);
  }
  for (const approval of card.ciApprovals ?? []) {
    const fromUrl = approval.url ? canonicalRepositoryKeyFromPrUrl(approval.url) : undefined;
    if (fromUrl) {
      fallback.add(fromUrl);
      continue;
    }
    if (approval.repository) {
      const key = normalizeCanonicalRepositoryKey(approval.repository)
        ?? normalizeCanonicalRepositoryKey(`github.com/${approval.repository}`);
      if (key) fallback.add(key);
    }
  }
  return [...fallback];
}

/** Returns true when two sets/lists of canonical repository keys share at least one identity. */
export function sharesCanonicalRepository(
  left: ReadonlySet<string> | readonly string[],
  right: ReadonlySet<string> | readonly string[],
): boolean {
  const rightSet = right instanceof Set ? right : new Set(right);
  if (rightSet.size === 0) return false;
  for (const key of left) {
    if (rightSet.has(key)) return true;
  }
  return false;
}

const DEFAULT_MAX_MERGED_PR_THREADS = 8;

function compareMergedPrThreads(
  left: FactoryLinkedThreadSummary,
  right: FactoryLinkedThreadSummary,
): number {
  const rank = (entry: FactoryLinkedThreadSummary) =>
    entry.running ? 0 : (!entry.snoozed && !entry.settled) ? 1 : entry.snoozed ? 2 : 3;
  const diff = rank(left) - rank(right);
  if (diff !== 0) return diff;
  const leftOnline = !left.instanceId || !left.peerStatus || left.peerStatus === "connected" ? 0 : 1;
  const rightOnline = !right.instanceId || !right.peerStatus || right.peerStatus === "connected" ? 0 : 1;
  if (leftOnline !== rightOnline) return leftOnline - rightOnline;
  const leftRemote = left.instanceId ? 1 : 0;
  const rightRemote = right.instanceId ? 1 : 0;
  if (leftRemote !== rightRemote) return leftRemote - rightRemote;
  if (left.snoozed && right.snoozed) {
    const leftUntil = left.snoozedUntil ?? Number.POSITIVE_INFINITY;
    const rightUntil = right.snoozedUntil ?? Number.POSITIVE_INFINITY;
    if (leftUntil !== rightUntil) return leftUntil - rightUntil;
  }
  const leftUpdated = left.updatedAt ?? 0;
  const rightUpdated = right.updatedAt ?? 0;
  if (leftUpdated !== rightUpdated) return rightUpdated - leftUpdated;
  return left.threadRef > right.threadRef ? -1 : left.threadRef < right.threadRef ? 1 : 0;
}

function preferLinkedThreadEntry(
  existing: FactoryLinkedThreadSummary,
  incoming: FactoryLinkedThreadSummary,
): FactoryLinkedThreadSummary {
  const existingOnline = !existing.instanceId || !existing.peerStatus || existing.peerStatus === "connected";
  const incomingOnline = !incoming.instanceId || !incoming.peerStatus || incoming.peerStatus === "connected";
  if (incomingOnline !== existingOnline) {
    return incomingOnline ? incoming : existing;
  }
  if (incoming.running !== existing.running) {
    return incoming.running ? incoming : existing;
  }
  const merged: FactoryLinkedThreadSummary = {
    ...existing,
    ...incoming,
    title: incoming.title ?? existing.title,
    harnessLabel: incoming.harnessLabel ?? existing.harnessLabel,
    instanceLabel: incoming.instanceLabel ?? existing.instanceLabel,
    updatedAt: Math.max(existing.updatedAt ?? 0, incoming.updatedAt ?? 0) || undefined,
  };
  if (!merged.snoozed) {
    delete merged.snoozedUntil;
  }
  return merged;
}

function pickCoveredReviewCoverage(
  candidates: readonly FactoryReviewCoverageSummary[],
): FactoryReviewCoverageSummary | undefined {
  const covered = candidates.filter((entry) => entry.verdict === "covered");
  if (covered.length === 0) return undefined;
  const exact = covered.find((entry) => entry.reasonCode === "exact_head");
  return exact ?? covered[0];
}

function mergeMergeableState(
  states: readonly (FactoryLocalPullRequestState["mergeable"] | undefined)[],
): FactoryLocalPullRequestState["mergeable"] | undefined {
  let result: FactoryLocalPullRequestState["mergeable"] | undefined;
  for (const state of states) {
    if (!state) continue;
    if (state === "conflicting") return "conflicting";
    if (state === "mergeable") result = "mergeable";
    else if (result === undefined) result = state;
  }
  return result;
}

/**
 * Deterministically merges local and connected-peer `FactoryLocalPullRequestState`
 * snapshots for one pull request using fail-closed precedence:
 * - `running` > `open_findings` > `settled` (covered)
 * - Open findings from any host are never masked by another host's clean review.
 * - `snoozed` and `settled` remain mutually exclusive with `agentRunning`.
 */
export function mergeFactoryPullRequestStates(
  sources: readonly (FactoryLocalPullRequestState | undefined)[],
  options?: { maxThreads?: number },
): FactoryLocalPullRequestState | undefined {
  const present = sources.filter((entry): entry is FactoryLocalPullRequestState => entry !== undefined);
  if (present.length === 0) return undefined;

  const maxThreads = options?.maxThreads ?? DEFAULT_MAX_MERGED_PR_THREADS;
  const byRef = new Map<string, FactoryLinkedThreadSummary>();
  for (const source of present) {
    for (const thread of source.threads) {
      const existing = byRef.get(thread.threadRef);
      byRef.set(thread.threadRef, existing ? preferLinkedThreadEntry(existing, thread) : thread);
    }
  }
  const deduped = [...byRef.values()];
  const hasUnsettled = deduped.some((thread) => !thread.settled);
  const activeThreads = hasUnsettled ? deduped.filter((thread) => !thread.settled) : deduped;
  activeThreads.sort(compareMergedPrThreads);
  const threads = activeThreads.slice(0, maxThreads);

  const anyRunningReview = present.some((source) => source.managedReview === "running");
  const openFindingSources = present.filter(
    (source) => source.managedReview === "open_findings" || (source.openReviewFindings ?? 0) > 0,
  );
  const settledSources = present.filter(
    (source) => source.managedReview === "settled" || source.reviewCoverage?.verdict === "covered",
  );

  let managedReview: FactoryLocalPullRequestState["managedReview"];
  let openReviewFindings: number | undefined;
  let reviewCoverage: FactoryReviewCoverageSummary | undefined;

  if (anyRunningReview) {
    managedReview = "running";
  } else if (openFindingSources.length > 0) {
    managedReview = "open_findings";
    openReviewFindings = openFindingSources.reduce(
      (total, source) => total + Math.max(1, source.openReviewFindings ?? 1),
      0,
    );
    reviewCoverage = openFindingSources.find((source) => source.reviewCoverage)?.reviewCoverage;
  } else if (settledSources.length > 0) {
    managedReview = "settled";
    reviewCoverage = pickCoveredReviewCoverage(
      settledSources
        .map((source) => source.reviewCoverage)
        .filter((entry): entry is FactoryReviewCoverageSummary => entry !== undefined),
    );
  } else {
    reviewCoverage = present.find((source) => source.reviewCoverage?.verdict === "needs_review")?.reviewCoverage
      ?? present.find((source) => source.reviewCoverage)?.reviewCoverage;
  }

  const agentRunning = threads.some((thread) => thread.running)
    || managedReview === "running"
    || present.some((source) => source.agentRunning && source.threads.length === 0);
  const settled = threads.length > 0 && !agentRunning && threads.every((thread) => thread.settled);
  const snoozedThreads = threads.filter((thread) => thread.snoozed);
  const snoozed = threads.length > 0
    && !agentRunning
    && !settled
    && snoozedThreads.length > 0
    && threads.every((thread) => thread.snoozed || thread.settled);
  const snoozedUntil = snoozed
    ? snoozedThreads.reduce<number | undefined>((earliest, thread) => {
      if (thread.snoozedUntil === undefined) return earliest;
      return earliest === undefined ? thread.snoozedUntil : Math.min(earliest, thread.snoozedUntil);
    }, undefined)
    : undefined;

  const mergeable = mergeMergeableState(present.map((source) => source.mergeable));
  const mergeQueueState = present.find((source) => source.mergeQueueState)?.mergeQueueState;
  const mergeQueue = present.find((source) => source.mergeQueue)?.mergeQueue;
  const checksStillRunning = present.some((source) => source.checksStillRunning) ? true : undefined;
  const labels = present.find((source) => source.labels?.length)?.labels;

  if (
    threads.length === 0
    && !managedReview
    && !reviewCoverage
    && !mergeable
    && !mergeQueueState
    && !mergeQueue
    && !checksStillRunning
    && !labels
    && !agentRunning
  ) {
    return undefined;
  }

  return {
    threads,
    agentRunning,
    snoozed,
    ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
    settled,
    ...(managedReview ? { managedReview } : {}),
    ...(managedReview === "open_findings" && openReviewFindings !== undefined ? { openReviewFindings } : {}),
    ...(managedReview !== "running" && reviewCoverage ? { reviewCoverage } : {}),
    ...(mergeable ? { mergeable } : {}),
    ...(mergeQueueState ? { mergeQueueState } : {}),
    ...(mergeQueue ? { mergeQueue } : {}),
    ...(checksStillRunning ? { checksStillRunning } : {}),
    ...(labels ? { labels } : {}),
  };
}

/**
 * Removes cached federated threads whose `instanceId` belongs to a peer that
 * already returned an authoritative live `readFactoryPeerPrStates` response,
 * preventing stale cached `running: true`, deleted/archived ghost threads, or
 * stale `snoozedUntil` values from overriding live peer state.
 */
export function stripAuthoritativePeerThreadsFromPrState(
  state: FactoryLocalPullRequestState | undefined,
  authoritativePeerIds: ReadonlySet<string>,
): FactoryLocalPullRequestState | undefined {
  if (!state || authoritativePeerIds.size === 0) return state;
  const remaining = state.threads.filter(
    (thread) => !thread.instanceId || !authoritativePeerIds.has(thread.instanceId),
  );
  if (remaining.length === state.threads.length) return state;

  const agentRunning = remaining.some((thread) => thread.running) || state.managedReview === "running";
  const settled = remaining.length > 0 && !agentRunning && remaining.every((thread) => thread.settled);
  const snoozedThreads = remaining.filter((thread) => thread.snoozed);
  const snoozed = remaining.length > 0
    && !agentRunning
    && !settled
    && snoozedThreads.length > 0
    && remaining.every((thread) => thread.snoozed || thread.settled);
  const snoozedUntil = snoozed
    ? snoozedThreads.reduce<number | undefined>((earliest, thread) => {
      if (thread.snoozedUntil === undefined) return earliest;
      return earliest === undefined ? thread.snoozedUntil : Math.min(earliest, thread.snoozedUntil);
    }, undefined)
    : undefined;

  if (
    remaining.length === 0
    && !state.managedReview
    && !state.reviewCoverage
    && !state.mergeable
    && !state.mergeQueueState
    && !state.mergeQueue
    && !state.checksStillRunning
    && !state.labels
    && !agentRunning
  ) {
    return undefined;
  }

  return {
    ...state,
    threads: remaining,
    agentRunning,
    snoozed,
    ...(snoozedUntil !== undefined ? { snoozedUntil } : { snoozedUntil: undefined }),
    settled,
  };
}

/**
 * Merges a viewer's local PR state map with authoritative stamped peer PR state
 * maps, stripping stale cached federated threads for every peer that answered
 * while preserving cached fallback threads for offline/timed-out/legacy peers.
 */
export function mergeViewerAndPeerPrStates(
  localMap: ReadonlyMap<number, FactoryLocalPullRequestState>,
  peerResponses: ReadonlyArray<{
    instanceId: string;
    states: ReadonlyMap<number, FactoryLocalPullRequestState>;
  }>,
): Map<number, FactoryLocalPullRequestState> {
  const authoritativePeerIds = new Set(peerResponses.map((entry) => entry.instanceId));
  const mergedMap = new Map<number, FactoryLocalPullRequestState>();
  const prNumbers = new Set<number>(localMap.keys());
  for (const { states } of peerResponses) {
    for (const prNumber of states.keys()) {
      prNumbers.add(prNumber);
    }
  }
  for (const prNumber of prNumbers) {
    const cleanedLocal = stripAuthoritativePeerThreadsFromPrState(
      localMap.get(prNumber),
      authoritativePeerIds,
    );
    const sources: Array<FactoryLocalPullRequestState | undefined> = [cleanedLocal];
    for (const { states } of peerResponses) {
      const peerState = states.get(prNumber);
      if (peerState) sources.push(peerState);
    }
    const combined = mergeFactoryPullRequestStates(sources);
    if (combined) mergedMap.set(prNumber, combined);
  }
  return mergedMap;
}
