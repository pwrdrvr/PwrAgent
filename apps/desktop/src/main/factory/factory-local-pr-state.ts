import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  isAppServerBackendKind,
  parseThreadIdentityKey,
  type NavigationThreadSummary,
  type ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import {
  formatFactoryHarnessLabel,
  isRawFactoryIdentifier,
  type FactoryLinkedThreadSummary,
  type FactoryLocalPullRequestState,
} from "@pwragent/shared/factory-projection";
import type { FactoryPrivatePrReviewRecord } from "@pwragent/shared/factory-private-pr-review";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import { evaluatePrivatePrReviewCoverage } from "@pwragent/owner-core/factory-private-pr-review";
import {
  classifyReviewEvidence,
  evaluateReviewCoverageDeterministic,
  toReviewCoverageSummary,
} from "@pwragent/owner-core/factory-review-coverage";
import { openFindingCount } from "../pr-status/pr-review-offer-coordinator";
import {
  selectReviewCoverageAnchor,
  type ReviewCoverageAnchorDetail,
  type ReviewCoverageThreadRef,
} from "./factory-review-coverage-runtime";

const MAX_THREADS_PER_PR = 8;
const MAX_SCANNED_THREADS_PER_PR = 64;
const MAX_REVIEWS_PER_THREAD = 20;

/**
 * Production board-page batching cache for private PR reviews: issues at most
 * one scoped SQLite query per board page across all requested PR numbers.
 */
export function createBatchedPrivatePrReviewReader(
  readStore: () => {
    listForPrs(
      repository: string,
      prNumbers: readonly number[],
      perPrLimit?: number,
    ): Map<number, FactoryPrivatePrReviewRecord[]>;
  },
  prNumbers: readonly number[],
): (repository: { owner: string; name: string }, prNumber: number) => FactoryPrivatePrReviewRecord[] {
  let cached: Map<number, FactoryPrivatePrReviewRecord[]> | undefined;
  return (repository, prNumber) => {
    if (!cached) {
      try {
        cached = readStore().listForPrs(`${repository.owner}/${repository.name}`, prNumbers);
      } catch {
        cached = new Map();
      }
    }
    return cached.get(prNumber) ?? [];
  };
}
/** PRs whose review coverage is evaluated at once; each may run a few Git reads. */
const COVERAGE_CONCURRENCY = 6;

export interface FactoryLiveReviewRef {
  parentBackend: AppServerBackendKind;
  parentThreadId: string;
  pullRequests?: ReadonlyArray<{ provider: string; org: string; repo: string; number: number }>;
  headCommit?: string;
}

export interface FactoryLocalPrStatePorts {
  /** Thread identity keys (`backend:threadId`) attached to this canonical PR key. */
  linkedThreadKeys: (prKey: string) => ReadonlySet<string> | undefined;
  /** Batch-read overlay state (snoozedUntil, settledAt, lock, title, model) per backend. */
  readOverlays: (
    backend: AppServerBackendKind,
    threadIds: string[],
  ) => Promise<Record<string, Pick<ThreadOverlayState, "snoozedUntil" | "settledAt" | "lock" | "title" | "titleSource" | "model"> | undefined>>;
  /** Optional in-memory cached navigation metadata (title, model) with zero extra RPCs or SQLite reads. */
  cachedThreadMeta?: (identity: { backend: AppServerBackendKind; threadId: string }) => {
    title?: string;
    model?: string;
    updatedAt?: number;
  } | undefined;
  /** True when the thread is archived and should be omitted from active Factory links. */
  isArchived: (identity: { backend: AppServerBackendKind; threadId: string }) => boolean;
  /** True when the thread currently has an active turn running. */
  hasActiveTurn: (identity: { backend: AppServerBackendKind; threadId: string }) => boolean;
  /** A watch can attach another branch's PR to an observing thread. */
  isObserver?: (prKey: string, threadKey: string) => boolean;
  activeTurnId?: (identity: ReviewCoverageThreadRef) => string | undefined;
  repairActive?: (identity: ReviewCoverageThreadRef) => Promise<boolean>;
  /** Live managed reviews currently running in memory. */
  liveReviews: () => Iterable<FactoryLiveReviewRef>;
  /** Bounded recent reviews for one thread, newest first. */
  iterateThreadReviews: (identity: { backend: AppServerBackendKind; threadId: string }) => Iterable<ThreadReview>;
  /** Operator-requested private review-only records for ownerless PRs. */
  readPrivatePrReviews?: (repository: FactoryLocalRepository, prNumber: number) => readonly FactoryPrivatePrReviewRecord[];
  /** Synchronized federated navigation threads from connected/pinned peers (zero extra RPCs). */
  federatedThreads?: () => Iterable<NavigationThreadSummary> | Promise<Iterable<NavigationThreadSummary>>;
  /**
   * Whether the review anchor still covers a moved head (see
   * `FactoryReviewCoverageRuntime`). Without it only the exact reviewed or
   * fixed-through commit is covered.
   */
  evaluateReviewCoverage?: (request: FactoryLocalReviewCoverageRequest) => Promise<FactoryReviewCoverageSummary>;
}

export interface FactoryLocalReviewCoverageRequest {
  prKey: string;
  prNumber: number;
  headOid: string;
  baseOid?: string;
  anchor: ReviewCoverageAnchorDetail;
  agentRunning: boolean;
  threads: ReviewCoverageThreadRef[];
}

export interface FactoryLocalPrSubject {
  number: number;
  headOid?: string;
  baseOid?: string;
}

export interface FactoryLocalRepository {
  host: "github.com";
  owner: string;
  name: string;
}

function compareThreadSummaries(left: FactoryLinkedThreadSummary, right: FactoryLinkedThreadSummary): number {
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

/**
 * Projects a persisted SQLite remote-pin fallback summary for Factory PR state.
 * A saved running flag from a previous session is never evidence of a live turn
 * in this process, so activity indicators are cleared unconditionally until a
 * live owner snapshot arrives in `RemoteThreadSummaryCache`.
 */
export function projectPersistedRemotePinForFactory(params: {
  pin: {
    ref: NonNullable<NonNullable<NavigationThreadSummary["federation"]>["ref"]>;
    summary: NavigationThreadSummary;
    instanceLabel?: string;
  };
  connectedLabel?: string;
}): NavigationThreadSummary {
  const { pin, connectedLabel } = params;
  const instanceId = pin.ref.target.scope === "remote" ? pin.ref.target.instanceId : "";
  const peerStatus = connectedLabel ? ("connected" as const) : ("disconnected" as const);
  const summary = pin.summary;
  return {
    ...summary,
    ...(summary.threadStatus === "active" ? { threadStatus: undefined } : {}),
    ...(summary.hasActiveSubAgent ? { hasActiveSubAgent: false } : {}),
    ...(summary.hasBackgroundTasks ? { hasBackgroundTasks: false } : {}),
    federation: {
      ...summary.federation,
      ref: pin.ref,
      instanceLabel: connectedLabel ?? summary.federation?.instanceLabel ?? pin.instanceLabel ?? instanceId,
      peerStatus,
    },
  };
}

function cleanCachedThreadTitle(
  title: string | undefined,
  titleSource: NavigationThreadSummary["titleSource"] | undefined,
  threadId: string,
): string | undefined {
  if (titleSource === "fallback") return undefined;
  const trimmed = title?.trim();
  if (!trimmed || trimmed === threadId || isRawFactoryIdentifier(trimmed)) return undefined;
  return trimmed.slice(0, 120);
}

function cleanCachedModel(model: string | undefined): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed || isRawFactoryIdentifier(trimmed)) return undefined;
  return trimmed;
}

function summarizeFederatedPrThread(
  thread: NavigationThreadSummary,
  now: number,
): FactoryLinkedThreadSummary | undefined {
  const ref = thread.federation?.ref;
  if (!ref || ref.target.scope !== "remote" || !isAppServerBackendKind(thread.source)) return undefined;
  if (thread.archivedAt !== undefined) return undefined;
  const instanceId = ref.target.instanceId;
  const rawLabel = thread.federation?.instanceLabel?.trim();
  const instanceLabel = rawLabel && !isRawFactoryIdentifier(rawLabel)
    ? rawLabel
    : (!isRawFactoryIdentifier(instanceId) ? instanceId : undefined);
  const peerStatus = thread.federation?.peerStatus ?? "connected";
  const online = peerStatus === "connected";
  const running = online && (
    thread.threadStatus === "active"
    || thread.hasActiveSubAgent === true
    || thread.hasBackgroundTasks === true
  );
  if (thread.lock !== undefined && !running) return undefined;
  const settled = thread.settledAt !== undefined;
  const snoozedUntil = thread.snoozedUntil;
  const snoozed = !settled
    && snoozedUntil !== undefined
    && Number.isFinite(snoozedUntil)
    && now < snoozedUntil;
  const title = cleanCachedThreadTitle(thread.title, thread.titleSource, thread.id);
  const harnessLabel = formatFactoryHarnessLabel(thread.source, cleanCachedModel(thread.model));
  return {
    updatedAt: thread.updatedAt,
    threadRef: buildThreadUrl({ backend: thread.source, threadId: thread.id, instanceId }),
    running,
    snoozed,
    ...(snoozed ? { snoozedUntil } : {}),
    settled,
    instanceId,
    ...(instanceLabel ? { instanceLabel } : {}),
    peerStatus,
    ...(title ? { title } : {}),
    ...(harnessLabel ? { harnessLabel } : {}),
  };
}

function reviewMatchesRepoPr(
  review: Pick<ThreadReview, "context">,
  repository: FactoryLocalRepository,
  prNumber: number,
): boolean {
  const context = review.context;
  if (!context) return false;
  const named = context.pullRequests?.length
    ? context.pullRequests
    : context.pullRequest ? [context.pullRequest] : [];
  return named.some((candidate) =>
    candidate.provider === repository.host
    && candidate.org.toLowerCase() === repository.owner.toLowerCase()
    && candidate.repo.toLowerCase() === repository.name.toLowerCase()
    && candidate.number === prNumber,
  );
}

function reviewCoversHead(review: Pick<ThreadReview, "context" | "fixedThroughCommit">, headOid: string): boolean {
  const target = headOid.toLowerCase();
  const reviewed = review.context?.headCommit?.toLowerCase();
  const fixed = review.fixedThroughCommit?.toLowerCase();
  return reviewed === target || fixed === target;
}

/**
 * Without a coverage runtime only the exact reviewed or fixed-through commit
 * is covered, and a moved head reports no verdict, as before coverage existed.
 */
function exactOnlyCoverage(
  anchor: ReviewCoverageAnchorDetail,
  headOid: string,
): FactoryReviewCoverageSummary | undefined {
  const result = evaluateReviewCoverageDeterministic({ mode: "exact_head", currentHead: headOid, anchor });
  if (result.outcome === "ask_model" || result.reasonCode === "strict_head_moved") return undefined;
  return toReviewCoverageSummary({
    mode: "exact_head",
    verdict: result.outcome,
    reasonCode: result.reasonCode,
    reason: result.reason,
    judgedBy: result.judgedBy,
    reviewedHead: anchor.fixedThrough ?? anchor.reviewedHead,
    currentHead: headOid,
  });
}

async function mapBounded<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await map(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Pure aggregation of a PR's linked local threads and managed-review state.
 * Keeps `snoozed` and `settled` mutually exclusive with `agentRunning`.
 */
export function summarizeFactoryLocalPrState(input: {
  threads: readonly FactoryLinkedThreadSummary[];
  liveReviewRunning: boolean;
  managedReview?: "running" | "settled" | "open_findings";
  openReviewFindings?: number;
  reviewCoverage?: FactoryReviewCoverageSummary;
}): FactoryLocalPullRequestState | undefined {
  const sortedAll = [...input.threads].sort(compareThreadSummaries);
  const managedReview = input.liveReviewRunning ? "running" : input.managedReview;
  if (sortedAll.length === 0 && !managedReview && !input.reviewCoverage) return undefined;

  const agentRunning = sortedAll.some((thread) => thread.running) || managedReview === "running";
  const settled = sortedAll.length > 0 && !agentRunning && sortedAll.every((thread) => thread.settled);
  const snoozedThreads = sortedAll.filter((thread) => thread.snoozed);
  const snoozed = sortedAll.length > 0
    && !agentRunning
    && !settled
    && snoozedThreads.length > 0
    && sortedAll.every((thread) => thread.snoozed || thread.settled);
  const snoozedUntil = snoozed
    ? snoozedThreads.reduce<number | undefined>((earliest, thread) => {
      if (thread.snoozedUntil === undefined) return earliest;
      return earliest === undefined ? thread.snoozedUntil : Math.min(earliest, thread.snoozedUntil);
    }, undefined)
    : undefined;

  return {
    threads: sortedAll.slice(0, MAX_THREADS_PER_PR),
    agentRunning,
    snoozed,
    ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
    settled,
    ...(managedReview ? { managedReview } : {}),
    ...(managedReview === "open_findings" && input.openReviewFindings !== undefined
      ? { openReviewFindings: input.openReviewFindings }
      : {}),
    ...(managedReview !== "running" && input.reviewCoverage ? { reviewCoverage: input.reviewCoverage } : {}),
  };
}

/** One snapshot of owner-wide activity, indexed by full PR identity for concurrent fleet reads. */
export function createFactoryActivitySnapshot() {
  let snapshot: ReturnType<typeof indexFactoryActivity> | undefined;
  return (ports: FactoryLocalPrStatePorts, now: number) => snapshot ??= indexFactoryActivity(ports, now);
}

async function indexFactoryActivity(ports: FactoryLocalPrStatePorts, now: number, pageKeys?: Set<string>) {
  const livePrKeys = new Set<string>();
  const unnamed = new Map<string, Set<string>>();
  for (const live of ports.liveReviews()) {
    if (live.pullRequests?.length) {
      for (const pr of live.pullRequests) {
        const key = buildPullRequestStatusKey(pr);
        if (!pageKeys || pageKeys.has(key)) livePrKeys.add(key);
      }
    } else {
      const key = buildThreadIdentityKey(live.parentBackend, live.parentThreadId);
      const heads = unnamed.get(key) ?? new Set<string>();
      heads.add(live.headCommit?.toLowerCase() ?? "");
      unnamed.set(key, heads);
    }
  }
  const federated = new Map<string, Map<string, FactoryLinkedThreadSummary>>();
  for (const thread of await ports.federatedThreads?.() ?? []) {
    if (!thread.prs?.length) continue;
    const summary = summarizeFederatedPrThread(thread, now);
    if (!summary) continue;
    for (const pr of thread.prs) {
      const key = buildPullRequestStatusKey(pr);
      if (pageKeys && !pageKeys.has(key)) continue;
      const threads = federated.get(key) ?? new Map<string, FactoryLinkedThreadSummary>();
      if (!threads.has(summary.threadRef)) threads.set(summary.threadRef, summary);
      federated.set(key, threads);
    }
  }
  return { livePrKeys, unnamed, federated };
}

/**
 * Collects bounded local PwrAgent thread and managed-review state for one page
 * of open Factory PRs using O(PRs + linkedThreads) indexed lookups and zero
 * GitHub GraphQL queries.
 */
export async function collectFactoryLocalPrStates(
  repository: FactoryLocalRepository,
  pullRequests: readonly FactoryLocalPrSubject[],
  now: number,
  ports: FactoryLocalPrStatePorts,
  fleetSnapshot?: ReturnType<typeof createFactoryActivitySnapshot>,
): Promise<Map<number, FactoryLocalPullRequestState>> {
  const result = new Map<number, FactoryLocalPullRequestState>();
  if (pullRequests.length === 0) return result;

  const keyFor = (number: number) => buildPullRequestStatusKey({
    provider: repository.host, org: repository.owner, repo: repository.name, number,
  });
  const activity = fleetSnapshot ? await fleetSnapshot(ports, now)
    : await indexFactoryActivity(ports, now, new Set(pullRequests.map((pr) => keyFor(pr.number))));

  // A coordinator can watch many PRs. Check its active repair origin once
  // per page and keep unknown activity blocking. Reviews still scan links.
  const observingTurns = new Map<string, string>();
  const candidates = new Map<string, { identity: ReviewCoverageThreadRef; turnId: string }>();
  if (ports.isObserver && ports.repairActive && ports.activeTurnId) {
    for (const pr of pullRequests) {
      const prKey = keyFor(pr.number);
      for (const key of ports.linkedThreadKeys(prKey) ?? []) {
        if (candidates.has(key) || !ports.isObserver(prKey, key)) continue;
        const identity = parseThreadIdentityKey(key);
        if (!identity || ports.isArchived(identity)) continue;
        const turnId = ports.activeTurnId(identity);
        if (turnId) candidates.set(key, { identity, turnId });
      }
    }
    await mapBounded([...candidates], COVERAGE_CONCURRENCY, async ([key, { identity, turnId }]) => {
      if (ports.activeTurnId!(identity) !== turnId) return;
      if (!await ports.repairActive!(identity).catch(() => true)) observingTurns.set(key, turnId);
    });
  }

  // Gather linked non-archived thread identities per PR, prioritizing running threads before capping.
  type ScannedIdentity = { key: string; backend: AppServerBackendKind; threadId: string; running: boolean };
  const threadsByPr = new Map<number, ScannedIdentity[]>();
  const idsByBackend = new Map<AppServerBackendKind, Set<string>>();
  for (const pr of pullRequests) {
    const prKey = keyFor(pr.number);
    const rawKeys = ports.linkedThreadKeys(prKey);
    if (!rawKeys || rawKeys.size === 0) continue;
    const runningIdentities: ScannedIdentity[] = [];
    const idleIdentities: ScannedIdentity[] = [];
    const observers: ScannedIdentity[] = [];
    for (const key of [...rawKeys].sort()) {
      const identity = parseThreadIdentityKey(key);
      if (!identity || ports.isArchived(identity)) continue;
      const active = ports.hasActiveTurn(identity);
      // A repair can replace the watch while another origin is being read.
      const checked = observingTurns.get(key);
      const observer = (!active || (checked && checked === ports.activeTurnId?.(identity)))
        && ports.isObserver?.(prKey, key) === true;
      const running = active && !observer;
      const entry: ScannedIdentity = { key, backend: identity.backend, threadId: identity.threadId, running };
      if (running || activity.unnamed.has(key)) {
        runningIdentities.push(entry);
      } else {
        (observer ? observers : idleIdentities).push(entry);
      }
    }
    const scanned = [...runningIdentities, ...idleIdentities, ...observers].slice(0, MAX_SCANNED_THREADS_PER_PR);
    if (scanned.length === 0) continue;
    for (const entry of scanned) {
      let set = idsByBackend.get(entry.backend);
      if (!set) {
        set = new Set();
        idsByBackend.set(entry.backend, set);
      }
      set.add(entry.threadId);
    }
    threadsByPr.set(pr.number, scanned);
  }

  // One batched SQLite overlay read per backend across the entire page.
  const overlaysByKey = new Map<
    string,
    Pick<ThreadOverlayState, "snoozedUntil" | "settledAt" | "lock" | "title" | "titleSource" | "model"> | undefined
  >();
  await Promise.all([...idsByBackend.entries()].map(async ([backend, threadIdSet]) => {
    const overlays = await ports.readOverlays(backend, [...threadIdSet]);
    for (const [threadId, overlay] of Object.entries(overlays)) {
      overlaysByKey.set(buildThreadIdentityKey(backend, threadId), overlay);
    }
  }));

  // Cache in-memory navigation metadata per unique thread so stacked PRs sharing a thread look it up once.
  const metaByThreadKey = new Map<string, { title?: string; model?: string; updatedAt?: number } | undefined>();
  const getCachedThreadMeta = (identity: { key: string; backend: AppServerBackendKind; threadId: string }) => {
    if (!ports.cachedThreadMeta) return undefined;
    if (metaByThreadKey.has(identity.key)) return metaByThreadKey.get(identity.key);
    const meta = ports.cachedThreadMeta(identity);
    metaByThreadKey.set(identity.key, meta);
    return meta;
  };

  // Cache bounded review lists per unique linked thread so a thread with multiple PRs is read once.
  const reviewsByThreadKey = new Map<string, ThreadReview[]>();
  const getThreadReviews = (identity: { key: string; backend: AppServerBackendKind; threadId: string }) => {
    let cached = reviewsByThreadKey.get(identity.key);
    if (cached) return cached;
    cached = [];
    for (const review of ports.iterateThreadReviews(identity)) {
      cached.push(review);
      if (cached.length >= MAX_REVIEWS_PER_THREAD) break;
    }
    reviewsByThreadKey.set(identity.key, cached);
    return cached;
  };

  type LocalReviewState = {
    managedReview?: "settled" | "open_findings";
    openReviewFindings?: number;
    reviewCoverage?: FactoryReviewCoverageSummary;
  };
  const pending: Array<{
    pr: FactoryLocalPrSubject;
    summaries: FactoryLinkedThreadSummary[];
    liveReviewRunning: boolean;
    reviewState: () => Promise<LocalReviewState>;
  }> = [];
  for (const pr of pullRequests) {
    const identities = threadsByPr.get(pr.number) ?? [];
    const prKey = keyFor(pr.number);
    const federatedSummaries = [...activity.federated.get(prKey)?.values() ?? []];
    const prHeadLower = pr.headOid?.toLowerCase();
    let liveReviewRunning = activity.livePrKeys.has(prKey);
    const pairedSummaries = identities.map((identity) => {
      const overlay = overlaysByKey.get(identity.key);
      const unnamed = activity.unnamed.get(identity.key);
      if (unnamed && (!prHeadLower || unnamed.has("") || unnamed.has(prHeadLower))) {
        liveReviewRunning = true;
      }
      const locked = overlay?.lock !== undefined;
      const settled = overlay?.settledAt !== undefined;
      const snoozedUntil = overlay?.snoozedUntil;
      const snoozed = !settled
        && snoozedUntil !== undefined
        && Number.isFinite(snoozedUntil)
        && now < snoozedUntil;
      const summary: FactoryLinkedThreadSummary = {
        threadRef: buildThreadUrl({ backend: identity.backend, threadId: identity.threadId }),
        running: identity.running,
        snoozed,
        ...(snoozed ? { snoozedUntil } : {}),
        settled,
      };
      return { identity, overlay, locked, summary };
    });
    // Sort all linked threads (active/running/unsettled before settled, unlocked
    // before idle-locked, newest UUIDv7 threadRef first) BEFORE bounding review
    // scans and cachedThreadMeta lookups so O(MAX_THREADS_PER_PR) bounds hold
    // while active unsettled threads always enter the top slice ahead of settled ones.
    pairedSummaries.sort((left, right) => {
      const leftIdleLocked = left.locked && !left.identity.running ? 1 : 0;
      const rightIdleLocked = right.locked && !right.identity.running ? 1 : 0;
      if (leftIdleLocked !== rightIdleLocked) return leftIdleLocked - rightIdleLocked;
      return compareThreadSummaries(left.summary, right.summary);
    });
    // Exclude idle locked threads from active Factory display while keeping them in
    // review scanning so existing managed reviews on the PR head are preserved.
    const visiblePairedSummaries = pairedSummaries.filter((entry) => !entry.locked || entry.identity.running);
    // Only call cachedThreadMeta for the bounded top MAX_THREADS_PER_PR visible
    // threads that can survive slicing, then re-sort that bounded slice with updatedAt.
    const topVisible = visiblePairedSummaries.slice(0, MAX_THREADS_PER_PR);
    for (const entry of topVisible) {
      const meta = getCachedThreadMeta(entry.identity);
      if (meta?.updatedAt !== undefined) entry.summary.updatedAt = meta.updatedAt;
      const overlayTitle = cleanCachedThreadTitle(
        entry.overlay?.title,
        entry.overlay?.titleSource,
        entry.identity.threadId,
      );
      const cachedTitle = cleanCachedThreadTitle(meta?.title, undefined, entry.identity.threadId);
      const title = entry.overlay?.titleSource === "explicit"
        ? (overlayTitle ?? cachedTitle)
        : (cachedTitle ?? overlayTitle);
      const model = cleanCachedModel(meta?.model) ?? cleanCachedModel(entry.overlay?.model);
      const harnessLabel = model || meta ? formatFactoryHarnessLabel(entry.identity.backend, model) : undefined;
      if (title) entry.summary.title = title;
      if (harnessLabel) entry.summary.harnessLabel = harnessLabel;
    }
    topVisible.sort((left, right) => compareThreadSummaries(left.summary, right.summary));
    const localSummaries = [
      ...topVisible.map((entry) => entry.summary),
      ...visiblePairedSummaries.slice(MAX_THREADS_PER_PR).map((entry) => entry.summary),
    ];
    const seenRefs = new Set(localSummaries.map((entry) => entry.threadRef));
    const combinedSummaries = [
      ...localSummaries,
      ...federatedSummaries.filter((entry) => !seenRefs.has(entry.threadRef)),
    ];
    // Once an active (unsettled) thread owns the PR, hide superseded settled threads.
    const hasUnsettledThread = combinedSummaries.some((entry) => !entry.settled);
    const summaries = hasUnsettledThread
      ? combinedSummaries.filter((entry) => !entry.settled)
      : combinedSummaries;

    const reviewState = async (): Promise<LocalReviewState> => {
      if (liveReviewRunning || !pr.headOid) return {};
      const head = pr.headOid.toLowerCase();
      const privateReviews = ports.readPrivatePrReviews?.(repository, pr.number) ?? [];
      const privateCoverage = evaluatePrivatePrReviewCoverage(privateReviews, head);
      if (pairedSummaries.length === 0 && !privateCoverage.coverage) return {};

      const seenReviewIds = new Set<string>();
      const matching: ThreadReview[] = [];
      for (const { identity } of pairedSummaries.slice(0, MAX_THREADS_PER_PR)) {
        for (const review of getThreadReviews(identity)) {
          if (seenReviewIds.has(review.id)) continue;
          if (!reviewMatchesRepoPr(review, repository, pr.number)) continue;
          if (classifyReviewEvidence(review) === "ad_hoc_opinion") continue;
          seenReviewIds.add(review.id);
          matching.push(review);
        }
      }
      const covering = matching.filter((review) => !review.couldNotRun && reviewCoversHead(review, head));
      const openCount = covering.reduce((total, review) => total + openFindingCount(review), 0);
      if (openCount > 0) return { managedReview: "open_findings", openReviewFindings: openCount };
      if (privateCoverage.openFindings > 0) {
        return {
          managedReview: "open_findings",
          openReviewFindings: privateCoverage.openFindings,
          ...(privateCoverage.coverage ? { reviewCoverage: privateCoverage.coverage } : {}),
        };
      }
      // A handled managed review of this exact head decides, as it always has.
      // Partial reviews never anchor settled coverage even if marked handled.
      let exactHandled: ThreadReview | undefined;
      for (const review of covering) {
        if (
          review.status === "handled"
          && classifyReviewEvidence(review) === "managed_review"
          && (!exactHandled || review.createdAt > exactHandled.createdAt)
        ) {
          exactHandled = review;
        }
      }
      const anchor = (exactHandled ? selectReviewCoverageAnchor([exactHandled]) : undefined)
        ?? selectReviewCoverageAnchor(matching);
      if (!anchor) {
        if (privateCoverage.coversExactHead && privateCoverage.coverage) {
          return { managedReview: "settled", reviewCoverage: privateCoverage.coverage };
        }
        return privateCoverage.coverage ? { reviewCoverage: privateCoverage.coverage } : {};
      }
      const coverage = ports.evaluateReviewCoverage
        ? await ports.evaluateReviewCoverage({
          prKey: buildPullRequestStatusKey({
            provider: repository.host,
            org: repository.owner,
            repo: repository.name,
            number: pr.number,
          }),
          prNumber: pr.number,
          headOid: head,
          ...(pr.baseOid ? { baseOid: pr.baseOid.toLowerCase() } : {}),
          anchor,
          agentRunning: summaries.some((thread) => thread.running),
          threads: pairedSummaries.slice(0, MAX_THREADS_PER_PR)
            .map(({ identity }) => ({ backend: identity.backend, threadId: identity.threadId })),
        }).catch(() => exactOnlyCoverage(anchor, head))
        : exactOnlyCoverage(anchor, head);
      if (anchor.openFindings > 0) {
        // Commits pushed while the latest review's findings are open are its
        // fixes: wait for them to settle, as thread PR readiness does.
        return {
          managedReview: "open_findings",
          openReviewFindings: anchor.openFindings,
          ...(coverage ? { reviewCoverage: coverage } : {}),
        };
      }
      if (coverage?.verdict === "covered") {
        return { managedReview: "settled", reviewCoverage: coverage };
      }
      if (privateCoverage.coversExactHead && privateCoverage.coverage) {
        return { managedReview: "settled", reviewCoverage: privateCoverage.coverage };
      }
      if (!coverage) return privateCoverage.coverage ? { reviewCoverage: privateCoverage.coverage } : {};
      return { reviewCoverage: coverage };
    };

    pending.push({ pr, summaries, liveReviewRunning, reviewState });
  }

  // Coverage may read Git or wait briefly on a Decision Model, so PRs are
  // evaluated concurrently with a small bound.
  const settled = await mapBounded(pending, COVERAGE_CONCURRENCY, async (entry) => ({
    ...entry,
    reviewState: await entry.reviewState(),
  }));
  for (const entry of settled) {
    const summary = summarizeFactoryLocalPrState({
      threads: entry.summaries,
      liveReviewRunning: entry.liveReviewRunning,
      ...entry.reviewState,
    });
    if (summary) result.set(entry.pr.number, summary);
  }

  return result;
}
