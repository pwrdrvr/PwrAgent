import type { FederationConnectionState } from "./contracts/federation";
import type { PrMergeQueueStatus } from "./contracts/navigation";
import type { FactoryAutopilotSyncPrInput, FactoryPrImportPolicy, FactoryPrMergeableState } from "./factory-autopilot";
import type { FactoryReviewCoverageSummary } from "./factory-review-coverage";
import type { FactoryWorkItem } from "./factory-work-item";

/** Read-only inventory and evidence for one operator-selected local project. */
export const FACTORY_PROJECT_PAGE_LIMIT = 25;

export function normalizeGithubMergeableState(mergeable: unknown, status: unknown): FactoryPrMergeableState {
  if (mergeable === "CONFLICTING" || status === "DIRTY") return "conflicting";
  if (status === "BLOCKED" || status === "BEHIND" || status === "UNSTABLE" || status === "DRAFT") return "blocked";
  if (status === "CLEAN") return "clean";
  return mergeable === "MERGEABLE" && (status === "HAS_HOOKS" || status === undefined || status === null) ? "mergeable" : "unknown";
}

export interface FactoryProjectPeerHost {
  tracked?: boolean;
  instanceId: string;
  instanceLabel: string;
  status?: FederationConnectionState;
  /** The peer's local `directory:...` project key for this repository, when known. */
  ownerProjectKey?: string;
}

export interface FactoryProjectOption {
  /** Confirmed by Git on the owning machine. */
  isGitRepository?: boolean;
  /** Present in current owner snapshots. Older owners used requiresRegistration alone. */
  tracked?: boolean;
  requiresRegistration?: true;
  key: string;
  label: string;
  path: string;
  /** True when the viewing machine has no local checkout (`key` is `repo:github.com/owner/name`). */
  remoteOnly?: true;
  /** Connected (or known) Federation peers that host a checkout of this repository. */
  peers?: FactoryProjectPeerHost[];
  /**
   * The project's GitHub `origin`, read when the list was built. Absent when
   * origin is missing or not on github.com. A read still confirms it.
   */
  origin?: { owner: string; repository: string };
  /**
   * Normalized canonical repository identity (`provider/org/repo`) derived from
   * cached checkout remote metadata for cross-federation joins.
   */
  repositoryKey?: string;
  /** Normalized configured fetch remotes, including fork and upstream. */
  repositoryKeys?: readonly string[];
  /**
   * The directory is a linked Git worktree (its `.git` is a file), not the
   * repository's own clone. The picker tracks a clone over its worktrees.
   */
  linkedWorktree?: true;
  /** Most recent thread or project activity timestamp (epoch ms) known to the owner. */
  lastActivityAt?: number;
  /** Distinct non-archived thread count known to the owner for activity ranking. */
  recentThreadCount?: number;
  /** Actively running thread count known to the owner. */
  activeThreadCount?: number;
  /** Distinct pull requests currently linked to local threads in this project. */
  linkedPrCount?: number;
  /** True when the project is pinned in the sidebar. */
  pinned?: true;
}

export const FACTORY_PEER_PROJECTS_LIMIT = 100;

export interface FactoryPeerProjectSummary {
  /** Normalized canonical repository key (`github.com/owner/name`). */
  repositoryKey: string;
  origin: { owner: string; repository: string };
  label: string;
  /** Owning peer's local `directory:...` project key. */
  ownerProjectKey: string;
  tracked: boolean;
  lastActivityAt?: number;
  recentThreadCount?: number;
  activeThreadCount?: number;
  linkedPrCount?: number;
}

export interface FactoryPeerProjectsRequest {
  /** Optional flag to include untracked GitHub repositories on the peer (defaults to true). */
  includeUntracked?: boolean;
}

export interface FactoryPeerProjectsResponse {
  projects: FactoryPeerProjectSummary[];
  truncated?: boolean;
}

const DAY_MS = 86_400_000;
export const FACTORY_PROJECT_RECENCY_BUCKETS_MS = {
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 30 * DAY_MS,
} as const;

type FactoryProjectPriorityCandidate = Pick<
  FactoryProjectOption,
  "key" | "label" | "lastActivityAt" | "recentThreadCount" | "activeThreadCount" | "linkedPrCount" | "pinned"
>;

function finiteNonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Coarse recency bucket so active projects always claim Git and GitHub read
 * budgets ahead of dormant repositories, while keeping projects within the
 * same activity window ranked by depth of engagement.
 */
export function factoryProjectRecencyBucket(
  project: FactoryProjectPriorityCandidate,
  now = Date.now(),
): number {
  const activeThreads = finiteNonNegative(project.activeThreadCount);
  const lastActivityAt = finiteNonNegative(project.lastActivityAt);
  const recentThreads = finiteNonNegative(project.recentThreadCount);
  const linkedPrs = finiteNonNegative(project.linkedPrCount);
  if (activeThreads > 0 || (lastActivityAt > 0 && lastActivityAt >= now - FACTORY_PROJECT_RECENCY_BUCKETS_MS.day)) {
    return 4;
  }
  if (lastActivityAt > 0 && lastActivityAt >= now - FACTORY_PROJECT_RECENCY_BUCKETS_MS.week) {
    return 3;
  }
  if (project.pinned === true || (lastActivityAt > 0 && lastActivityAt >= now - FACTORY_PROJECT_RECENCY_BUCKETS_MS.month)) {
    return 2;
  }
  if (lastActivityAt > 0 || recentThreads > 0 || linkedPrs > 0) {
    return 1;
  }
  return 0;
}

export function factoryProjectActivityScore(project: FactoryProjectPriorityCandidate): number {
  return finiteNonNegative(project.recentThreadCount)
    + finiteNonNegative(project.linkedPrCount) * 2
    + (project.pinned ? 2 : 0);
}

/** Strict, order-independent comparator for ranking Factory projects by real activity. */
export function compareFactoryProjectPriority(
  a: FactoryProjectPriorityCandidate,
  b: FactoryProjectPriorityCandidate,
  now = Date.now(),
): number {
  const bucketDiff = factoryProjectRecencyBucket(b, now) - factoryProjectRecencyBucket(a, now);
  if (bucketDiff !== 0) return bucketDiff;

  const activeDiff = finiteNonNegative(b.activeThreadCount) - finiteNonNegative(a.activeThreadCount);
  if (activeDiff !== 0) return activeDiff;

  const scoreDiff = factoryProjectActivityScore(b) - factoryProjectActivityScore(a);
  if (scoreDiff !== 0) return scoreDiff;

  const lastDiff = finiteNonNegative(b.lastActivityAt) - finiteNonNegative(a.lastActivityAt);
  if (lastDiff !== 0) return lastDiff;

  const labelDiff = a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  if (labelDiff !== 0) return labelDiff;

  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

export function rankFactoryProjects<T extends FactoryProjectPriorityCandidate>(
  projects: readonly T[],
  now = Date.now(),
): T[] {
  return [...projects].sort((a, b) => compareFactoryProjectPriority(a, b, now));
}

export interface FactoryProjectReadRequest {
  /** Exact registered directory key from this owner's project navigation. */
  projectKey: string;
  /** Explicit GitHub repository name of the registered project’s origin. */
  repository: string;
  limit?: number;
  /** Explicitly refresh the inventory and any selected PR from GitHub. */
  refresh?: boolean;
  /**
   * When false, return immediately with cached/settled review-coverage verdicts
   * instead of waiting up to the page Decision Model budget for other PRs that
   * are still in flight. Defaults to true.
   */
  waitForReviewCoverage?: boolean;
  candidate?: FactoryBranchSelection;
  selection?: {
    /** Immutable ID returned by an earlier project read. */
    repositoryId: string;
    number: number;
    expected?: { headOid: string; baseOid: string };
    /** Operator-selected CI contexts. An empty policy cannot establish passing CI. */
    requiredChecks?: string[];
    /** Optional advisory inputs. They cannot add evidence. */
    assessment?: { outcome: string; change: string };
  };
}

export interface FactoryBranchSelection {
  workItem?: FactoryWorkItem;
  /** Legacy input for a Linear UUID. Supply one of workItem or issueId. */
  issueId?: string;
  branch: string;
  /** Full local or remote-tracking ref in the registered project's repository. */
  baseRef: string;
  /** An optional local checkout of the branch. A ref-only candidate stays readable. */
  worktree?: string;
  reviewIds?: string[];
  assessment?: { outcome: string; change: string };
}

export interface FactoryLinkedThreadSummary {
  /** Navigation-only pwragent://thread/<id>?backend=<kind>[&instanceId=<id>] link. */
  threadRef: string;
  updatedAt?: number;
  /** True when the thread currently has an active turn running. */
  running: boolean;
  /** True when the thread is actively snoozed (now < snoozedUntil and not settled). */
  snoozed: boolean;
  /** Epoch ms when the snooze expires, if actively snoozed. */
  snoozedUntil?: number;
  /** True when the operator settled this thread. */
  settled: boolean;
  /** Present when the thread is owned by a remote Federation peer. */
  instanceId?: string;
  /** Human-readable owning host label when owned by a Federation peer. */
  instanceLabel?: string;
  /** Connection status of the owning Federation peer. */
  peerStatus?: FederationConnectionState;
  /** Optional display title when already known from navigation cache. */
  title?: string;
  /** Optional human harness/model label when known from navigation cache (never a raw thread ID). */
  harnessLabel?: string;
}

const RAW_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAW_HEX_ID_PATTERN = /^[0-9a-f]{24,}$/i;
const RAW_THREAD_ID_PATTERN = /^(?:thr|thread)[_-][0-9a-f-]{12,}$/i;

/** Returns true when a label looks like a raw UUID, thread URI, or opaque provider ID. */
export function isRawFactoryIdentifier(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("pwragent://")) return true;
  return RAW_UUID_PATTERN.test(trimmed)
    || RAW_HEX_ID_PATTERN.test(trimmed)
    || RAW_THREAD_ID_PATTERN.test(trimmed);
}

/** Canonical short harness name for Factory badges and labels. */
export function formatFactoryBackendName(backend?: string): string | undefined {
  const trimmed = backend?.trim();
  if (!trimmed || isRawFactoryIdentifier(trimmed)) return undefined;
  switch (trimmed) {
    case "codex": return "Codex";
    case "claude": return "Claude";
    case "acp:antigravity": return "Antigravity";
    case "acp:gemini": return "Gemini";
    case "acp:kimi": return "Kimi";
    case "acp:grok": return "Grok";
    case "acp:qwen": return "Qwen";
    default: {
      const stripped = trimmed.startsWith("acp:") ? trimmed.slice("acp:".length).trim() : trimmed;
      if (!stripped || isRawFactoryIdentifier(stripped)) return undefined;
      return stripped.charAt(0).toUpperCase() + stripped.slice(1);
    }
  }
}

/**
 * Formats a concise human harness + model label (e.g. `Codex · gpt-5.5-codex`).
 * Omits raw IDs and returns undefined when neither backend nor model is usable.
 */
export function formatFactoryHarnessLabel(backend?: string, model?: string): string | undefined {
  const backendName = formatFactoryBackendName(backend);
  const cleanModel = model?.trim();
  const safeModel = cleanModel && !isRawFactoryIdentifier(cleanModel) ? cleanModel.slice(0, 80) : undefined;
  if (backendName && safeModel) return `${backendName} · ${safeModel}`;
  return backendName ?? safeModel;
}

/**
 * Local PwrAgent thread, managed-review, and cached PR status state bridged
 * from owner memory and SQLite without issuing any GitHub GraphQL queries.
 */
export interface FactoryLocalPullRequestState {
  /** Local PwrAgent threads attached to this PR (bounded, deduplicated). */
  threads: FactoryLinkedThreadSummary[];
  /** True when any linked thread has an active turn or a live managed review is running. */
  agentRunning: boolean;
  /** True when linked threads exist, none are running, not all are settled, and all active ones are snoozed. */
  snoozed: boolean;
  /** Earliest wake time (epoch ms) among actively snoozed linked threads, when snoozed is true. */
  snoozedUntil?: number;
  /** True when linked threads exist, none are running, and every linked thread is settled. */
  settled: boolean;
  /** Latest owner-managed review verdict covering the PR's current head commit. */
  managedReview?: "running" | "settled" | "open_findings";
  /** Open finding count when managedReview is "open_findings". */
  openReviewFindings?: number;
  /**
   * Whether the latest settled managed review still covers the current head,
   * and why. Present when a review of this PR exists and no live review runs.
   * `managedReview` is "settled" exactly when this verdict is "covered".
   */
  reviewCoverage?: FactoryReviewCoverageSummary;
  /** Cached mergeability from the owner's PR status registry (zero extra GraphQL). */
  mergeable?: "mergeable" | "conflicting" | "unknown";
  /** Cached merge queue status from the owner's PR status registry. */
  mergeQueueState?: "queued" | "group_checks_running" | "merging" | "unmergeable" | "removed";
  /** Full cached merge queue details from the owner's PR status registry (position, timestamps, removal reason). */
  mergeQueue?: PrMergeQueueStatus;
  /** True when the cached PR status observed sibling checks still running alongside a failure. */
  checksStillRunning?: boolean;
  /** Cached PR labels when read by a repository's hands-off label rule. */
  labels?: readonly string[];
}

export interface FactoryPeerPrSubject {
  number: number;
  headOid?: string;
  baseOid?: string;
}

export interface FactoryPeerPrStatesRequest {
  repository: {
    host: "github.com";
    owner: string;
    name: string;
  };
  pullRequests: FactoryPeerPrSubject[];
}

export interface FactoryPeerPrStatesResponse {
  /** Keyed by pull request number string (`String(prNumber)`). */
  states: Record<string, FactoryLocalPullRequestState>;
}

export interface FactoryProjectPullRequest {
  number: number;
  title: string;
  url: string;
  lifecycle: "open" | "closed" | "merged";
  draft: boolean;
  firstParty: boolean;
  /** First-party head and target, or null when GitHub could not confirm the pair. */
  revision?: { headOid: string; baseOid: string } | null;
  /** Head branch name from GitHub inventory or canonical PR status cache. */
  headRefName?: string;
  /** Base branch name from GitHub inventory or canonical PR status cache. */
  baseRefName?: string;
  /** Epoch ms when the pull request was opened. */
  createdAt?: number;
  /** Epoch ms when the pull request was merged, when known. */
  mergedAt?: number;
  /** Epoch ms when the pull request was closed, when known. */
  closedAt?: number;
  /** Commit count reported by GitHub or canonical PR status cache. */
  commitCount?: number;
  /** Present on inventory rows only, never on a selected PR's evidence. */
  activity?: FactoryPullRequestActivity;
  /** Present on inventory rows only, bridged from local PwrAgent thread, review & cached PR status state. */
  localState?: FactoryLocalPullRequestState;
}

/**
 * What GitHub reported for an inventory row in the same request as the list.
 * It sorts the board before any row is opened. It is never clearance.
 */
export interface FactoryPullRequestActivity {
  author?: string;
  isBot?: boolean;
  mergeable?: FactoryPrMergeableState;
  files?: FactoryChangeSummary["files"];
  updatedAt?: number;
  size?: { additions: number; deletions: number; files: number };
  /** The check rollup of the head commit. Absent when GitHub reported it for another commit. */
  checks?: "passed" | "failed" | "pending" | "absent";
  review?: "approved" | "changes_requested" | "review_required";
  /** Changed file paths observed in inventory so policy/rollback gates never fail open on unselected PRs. */
  changedFiles?: string[];
  /** True when GitHub reported more files than inventory returned. */
  changedFilesTruncated?: boolean;
  /** Rollback risk classified from inventory files and PR body without shipping raw bodies on list rows. */
  rollbackKind?: "clean_revert" | "careful_deps" | "careful_migration" | "irreversible_ops";
}

export type FactoryPrScopeCategory =
  | "linked_thread"
  | "viewer_authored"
  | "bot"
  | "other_author"
  | "unattributed";

export const DEFAULT_FACTORY_PR_IMPORT_POLICY: FactoryPrImportPolicy = "linked";

export function normalizeFactoryPrImportPolicy(value: unknown): FactoryPrImportPolicy {
  return value === "mine" || value === "all" ? value : DEFAULT_FACTORY_PR_IMPORT_POLICY;
}

/** Why an open pull request is a Factory item rather than a remote PR to browse. */
export type FactoryPrImportReason = "linked_thread" | "imported" | "policy_mine" | "policy_all";

export type FactoryPrImportDecision =
  | { imported: true; reason: FactoryPrImportReason }
  | { imported: false };

export function isFactoryBotAuthor(author?: string, explicitIsBot?: boolean): boolean {
  if (explicitIsBot === true) return true;
  if (!author) return false;
  const trimmed = author.trim();
  return (
    /\[bot\]$/i.test(trimmed)
    || /^app\//i.test(trimmed)
    || /^(?:dependabot|renovate|github-actions|snyk-bot|codecov-bot|mergify-bot|greenkeeper|pre-commit-ci)$/i.test(trimmed)
  );
}

/**
 * Classifies who an open pull request belongs to.
 *
 * Precedence:
 * 1. Linked local or federated PwrAgent thread (or a managed review) -> `linked_thread`.
 * 2. Bot author (`__typename === "Bot"`, `*[bot]`, `app/*`, dependabot, renovate, ...) -> `bot`.
 * 3. Author matches the authenticated GitHub viewer -> `viewer_authored`, else `other_author`.
 * 4. Viewer unknown -> `unattributed`.
 */
export function classifyFactoryPrScope(input: {
  author?: string;
  isBot?: boolean;
  viewerLogin?: string;
  hasLinkedThread?: boolean;
}): FactoryPrScopeCategory {
  if (input.hasLinkedThread) return "linked_thread";
  if (isFactoryBotAuthor(input.author, input.isBot)) return "bot";
  const viewer = input.viewerLogin?.trim().toLowerCase();
  if (viewer) {
    const author = input.author?.trim().toLowerCase();
    return author && author === viewer ? "viewer_authored" : "other_author";
  }
  return "unattributed";
}

/**
 * The one rule that decides whether an open PR becomes a Factory item.
 *
 * - A PR attached to a local or federated PwrAgent thread always imports.
 * - A PR the operator imported explicitly always imports, whoever wrote it.
 * - `mine` also imports PRs the authenticated viewer wrote (never bots, never
 *   PRs whose author could not be compared with a known viewer).
 * - `all` imports every open PR, bots included: the operator owns the repo.
 * - Everything else stays remote: browsable and importable, never persisted.
 */
export function factoryPrImportDecision(input: {
  category: FactoryPrScopeCategory;
  policy?: FactoryPrImportPolicy;
  explicitlyImported?: boolean;
}): FactoryPrImportDecision {
  if (input.category === "linked_thread") return { imported: true, reason: "linked_thread" };
  if (input.explicitlyImported) return { imported: true, reason: "imported" };
  const policy = normalizeFactoryPrImportPolicy(input.policy);
  if (policy === "all") return { imported: true, reason: "policy_all" };
  if (policy === "mine" && input.category === "viewer_authored") return { imported: true, reason: "policy_mine" };
  return { imported: false };
}

export function factoryPullRequestHasLinkedThread(
  pr: Pick<FactoryProjectPullRequest, "localState">,
): boolean {
  return Boolean(pr.localState?.threads.length || pr.localState?.managedReview);
}

/** An open PR GitHub reported that is not a Factory item. Never persisted. */
export interface FactoryRemotePullRequest {
  number: number;
  title: string;
  url: string;
  author?: string;
  isBot?: boolean;
  draft: boolean;
  category: Exclude<FactoryPrScopeCategory, "linked_thread">;
  headRefName?: string;
  createdAt?: number;
  updatedAt?: number;
}

export const FACTORY_REMOTE_PR_SEARCH_LIMIT = 30;

export type FactoryRemotePrAuthorFilter = "mine" | "others" | "bots" | "any";

export interface FactoryRemotePrSearchRequest {
  projectKey: string;
  /** Explicit GitHub repository name of the registered project’s origin. */
  repository: string;
  /** `#123`, `123`, a pull request URL in this repository, or free text. */
  query?: string;
  author?: FactoryRemotePrAuthorFilter;
}

/** A lookup row. `importReason` is present when the PR is already a Factory item. */
export interface FactoryRemotePrSearchRow extends Omit<FactoryRemotePullRequest, "category"> {
  category: FactoryPrScopeCategory;
  importReason?: FactoryPrImportReason;
}

export interface FactoryRemotePrSearchResult {
  projectKey: string;
  repository: { id: string; owner: string; name: string; repositoryKey: string };
  viewerLogin?: string;
  pullRequests: FactoryRemotePrSearchRow[];
  /** True when GitHub reported more matches than were returned. */
  truncated: boolean;
  /** Set when the lookup named a PR that is not open (merged, closed, or missing). */
  notice?: string;
}

export type FactoryRemotePrQuery =
  | { kind: "all" }
  | { kind: "number"; number: number }
  | { kind: "text"; text: string }
  | { kind: "invalid"; reason: string };

/**
 * Parses what an operator typed into the remote PR lookup. A pull request URL
 * must name this repository; free text is reduced to search words so it can
 * never smuggle GitHub search qualifiers (`repo:`, `author:`, `is:`) past the
 * fixed `repo:<owner>/<name> is:pr is:open` scope.
 */
export function parseFactoryRemotePrQuery(
  raw: string | undefined,
  repository: { owner: string; name: string },
): FactoryRemotePrQuery {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { kind: "all" };
  const numberMatch = /^#?(\d{1,9})$/.exec(trimmed);
  if (numberMatch) {
    const number = Number(numberMatch[1]);
    return number > 0 ? { kind: "number", number } : { kind: "invalid", reason: "Pull request numbers start at 1." };
  }
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d{1,9})(?:[/?#].*)?$/i.exec(trimmed);
  if (url) {
    if (url[1]!.toLowerCase() !== repository.owner.toLowerCase() || url[2]!.toLowerCase() !== repository.name.toLowerCase()) {
      return { kind: "invalid", reason: `That pull request is not in ${repository.owner}/${repository.name}.` };
    }
    const number = Number(url[3]);
    return number > 0 ? { kind: "number", number } : { kind: "invalid", reason: "Pull request numbers start at 1." };
  }
  // Strip quotes and backslashes first: `"repo:x` must not slip past the
  // qualifier check and then become `repo:x` once its quote is removed.
  const words = trimmed
    .split(/\s+/)
    .map((word) => word.replace(/["\\]/g, ""))
    .filter((word) => word.length > 0 && !/^-?[a-z][a-z-]*:/i.test(word))
    .slice(0, 8);
  const text = words.join(" ").slice(0, 120);
  return text ? { kind: "text", text } : { kind: "invalid", reason: "Search by number, URL, or words from the title." };
}

/** The fixed GitHub search string for a remote PR lookup. Qualifiers come only from here. */
export function factoryRemotePrSearchString(
  repository: { owner: string; name: string },
  query: Extract<FactoryRemotePrQuery, { kind: "all" | "text" }>,
  author: FactoryRemotePrAuthorFilter = "any",
): string {
  const parts = [`repo:${repository.owner}/${repository.name}`, "is:pr", "is:open"];
  if (author === "mine") parts.push("author:@me");
  else if (author === "others") parts.push("-author:@me");
  // GitHub search cannot select "any bot"; the owner filters `bots` by author type.
  if (query.kind === "text") parts.push(`${query.text} in:title,body`);
  parts.push("sort:updated-desc");
  return parts.join(" ");
}

/** One inventory projection feeds both the local board and unattended owner polls. */
export function factoryInventorySyncInputs(
  pullRequests: readonly FactoryProjectPullRequest[],
): FactoryAutopilotSyncPrInput[] {
  return pullRequests
    .filter((pr) => pr.firstParty)
    .map((pr) => {
      const hasLinkedThread = factoryPullRequestHasLinkedThread(pr);
      const isBot = isFactoryBotAuthor(pr.activity?.author, pr.activity?.isBot);
      return {
        prNumber: pr.number,
        title: pr.title,
        url: pr.url,
        headOid: pr.revision?.headOid,
        baseOid: pr.revision?.baseOid,
        firstParty: pr.firstParty,
        draft: pr.draft,
        lifecycle: pr.lifecycle,
        checksState: pr.activity?.checks,
        reviewDecision: pr.activity?.review,
        mergeableState: pr.activity?.mergeable,
        filesIncomplete: !pr.activity?.changedFiles || pr.activity.changedFilesTruncated === true,
        changedFiles: pr.activity?.changedFiles ?? [],
        ...(pr.activity?.author ? { author: pr.activity.author } : {}),
        ...(isBot ? { isBot: true } : {}),
        ...(hasLinkedThread ? { hasLinkedThread: true } : {}),
      };
    });
}

/** The changed files and visual proof of a selected PR, the inputs to its landing risk. */
export interface FactoryChangeSummary {
  files: { path: string; previousPath?: string; additions: number; deletions: number }[];
  /** GitHub listed more files than one read returns. */
  truncated: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** The PR body shows an image or a recording. */
  visualProof: boolean;
  /** Trimmed PR description body from GitHub (bounded) for the 30-second Proof Strip summary. */
  body?: string;
}

export type FactoryReceiptStatus =
  | "current" | "absent" | "stale_head" | "stale_base" | "stale"
  | "inconclusive" | "pending" | "failed" | "conflict";

export interface FactoryReceiptProjection {
  kind: "test" | "review" | "integration" | "other";
  name: string;
  source: "github" | "owner_pr_status" | "owner_review";
  status: FactoryReceiptStatus;
  actor?: string;
  /** Start of a reviewed branch diff, independent of the live target tip. */
  mergeBaseOid?: string;
  required?: boolean;
  headOid?: string;
  baseOid?: string;
  reference?: string;
}

export type FactoryAssessmentPacket = ({ pullRequest: string } | {
  candidate: { issue: string; repository: string; branch: string };
}) & {
  headSha: string;
  baseSha: string;
  outcome: string;
  change: string;
  evidence: { kind: "test" | "review" | "integration"; headSha: string; baseSha?: string; reference: string; observation: string }[];
};

export interface FactoryEvidenceSnapshot {
  pullRequest: FactoryProjectPullRequest;
  revision?: { headOid: string; baseOid: string };
  revisionState: "current" | "absent" | "head_changed" | "base_changed" | "head_and_base_changed" | "outside_scope";
  ci: "passed" | "failed" | "pending" | "inconclusive" | "absent" | "conflict";
  /** Complete successful head rollup when no required contexts were selected. CI remains inconclusive. */
  completeHeadRollup?: true;
  /** GitHub review observations do not establish independent Factory clearance. */
  review: "absent" | "stale_head" | "inconclusive" | "blocked" | "conflict";
  /** Coverage of GitHub's latest opinionated reviews from repository writers. */
  reviewCoverage: "complete" | "incomplete" | "unobserved";
  candidate: { kind: "none" };
  mergeCommitOid?: string;
  receipts: FactoryReceiptProjection[];
  /** Stable across unchanged reads. Observation time is excluded. */
  digest: string;
  assessment?: FactoryAssessmentPacket;
}

export interface FactoryProjectProjection {
  projectKey: string;
  repository: { host: "github.com"; id?: string; owner: string; name: string; repositoryKey?: string };
  authority: { source: "local_owner_github" | "local_owner_git"; observedAt: number };
  /** Authenticated GitHub viewer login observed in the same GraphQL query, when available. */
  viewerLogin?: string;
  /** Bounded newest-open-PR snapshot. One row never triggers another read. */
  inventory: "observed" | "unobserved";
  pullRequests: FactoryProjectPullRequest[];
  /** The project's PR import policy the projection was filtered with. */
  prImport?: FactoryPrImportPolicy;
  /**
   * Open PRs GitHub reported that are not Factory items (bounded, newest first).
   * They are browsed and imported explicitly; nothing persists them.
   */
  remotePullRequests?: FactoryRemotePullRequest[];
  /** Confirmed terminal PRs are omitted from the open page, even when it is truncated. */
  terminalPullRequestNumbers?: number[];
  /** Positive merge evidence only. A closed PR or a missing list row is insufficient. */
  mergedPullRequestHeads?: Array<{ number: number; headOid: string }>;
  truncated: boolean;
  selected?: { kind: "observed"; evidence: FactoryEvidenceSnapshot; change?: FactoryChangeSummary; observedAt?: number }
    | { kind: "absent" | "revision_changed" };
  candidate?: FactoryBranchProjection;
}

export interface FactoryBranchProjection {
  /** Derived from the immutable issue anchor. Publication never rekeys the row. */
  outcomeId: string;
  workItem: FactoryWorkItem;
  /** Preserved for existing Linear callers. */
  issue?: { provider: "linear"; id: string; source: "local_operator" };
  authority: { source: "local_owner_git"; runtimeInstanceId: string; profile: string; observedAt: number };
  branch: string;
  baseRef: string;
  worktree?: string;
  stage: "branch" | "parked" | "published";
  publication: "unobserved" | "confirmed" | "revision_changed" | "mismatch";
  headOid?: string;
  baseOid?: string;
  receipts: FactoryReceiptProjection[];
  assessment?: FactoryAssessmentPacket;
}
