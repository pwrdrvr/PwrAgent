import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  parseThreadIdentityKey,
  type ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type {
  FactoryLinkedThreadSummary,
  FactoryLocalPullRequestState,
} from "@pwragent/shared/factory-projection";
import { openFindingCount } from "../pr-status/pr-review-offer-coordinator";

const MAX_THREADS_PER_PR = 8;
const MAX_REVIEWS_PER_THREAD = 20;

export interface FactoryLiveReviewRef {
  parentBackend: AppServerBackendKind;
  parentThreadId: string;
  pullRequests?: ReadonlyArray<{ provider: string; org: string; repo: string; number: number }>;
  headCommit?: string;
}

export interface FactoryLocalPrStatePorts {
  /** Thread identity keys (`backend:threadId`) attached to this canonical PR key. */
  linkedThreadKeys: (prKey: string) => ReadonlySet<string> | undefined;
  /** Batch-read overlay state (snoozedUntil, settledAt) per backend. */
  readOverlays: (
    backend: AppServerBackendKind,
    threadIds: string[],
  ) => Promise<Record<string, Pick<ThreadOverlayState, "snoozedUntil" | "settledAt"> | undefined>>;
  /** True when the thread is archived and should be omitted from active Factory links. */
  isArchived: (identity: { backend: AppServerBackendKind; threadId: string }) => boolean;
  /** True when the thread currently has an active turn running. */
  hasActiveTurn: (identity: { backend: AppServerBackendKind; threadId: string }) => boolean;
  /** Live managed reviews currently running in memory. */
  liveReviews: () => Iterable<FactoryLiveReviewRef>;
  /** Bounded recent reviews for one thread, newest first. */
  iterateThreadReviews: (identity: { backend: AppServerBackendKind; threadId: string }) => Iterable<ThreadReview>;
}

export interface FactoryLocalPrSubject {
  number: number;
  headOid?: string;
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
  return left.threadRef < right.threadRef ? -1 : left.threadRef > right.threadRef ? 1 : 0;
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
 * Pure aggregation of a PR's linked local threads and managed-review state.
 * Keeps `snoozed` and `settled` mutually exclusive with `agentRunning`.
 */
export function summarizeFactoryLocalPrState(input: {
  threads: readonly FactoryLinkedThreadSummary[];
  liveReviewRunning: boolean;
  managedReview?: "running" | "settled" | "open_findings";
  openReviewFindings?: number;
}): FactoryLocalPullRequestState | undefined {
  const sorted = [...input.threads].sort(compareThreadSummaries).slice(0, MAX_THREADS_PER_PR);
  const managedReview = input.liveReviewRunning ? "running" : input.managedReview;
  if (sorted.length === 0 && !managedReview) return undefined;

  const agentRunning = sorted.some((thread) => thread.running) || managedReview === "running";
  const settled = sorted.length > 0 && !agentRunning && sorted.every((thread) => thread.settled);
  const snoozedThreads = sorted.filter((thread) => thread.snoozed);
  const snoozed = sorted.length > 0
    && !agentRunning
    && !settled
    && snoozedThreads.length > 0
    && sorted.every((thread) => thread.snoozed || thread.settled);
  const snoozedUntil = snoozed
    ? snoozedThreads.reduce<number | undefined>((earliest, thread) => {
      if (thread.snoozedUntil === undefined) return earliest;
      return earliest === undefined ? thread.snoozedUntil : Math.min(earliest, thread.snoozedUntil);
    }, undefined)
    : undefined;

  return {
    threads: sorted,
    agentRunning,
    snoozed,
    ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
    settled,
    ...(managedReview ? { managedReview } : {}),
    ...(managedReview === "open_findings" && input.openReviewFindings !== undefined
      ? { openReviewFindings: input.openReviewFindings }
      : {}),
  };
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
): Promise<Map<number, FactoryLocalPullRequestState>> {
  const result = new Map<number, FactoryLocalPullRequestState>();
  if (pullRequests.length === 0) return result;

  // Map live reviews once: exact PR matches when named, or parent-thread fallback when unnamed.
  const liveReviewPrNumbers = new Set<number>();
  const liveReviewParentThreadKeys = new Set<string>();
  const prNumbersInPage = new Set(pullRequests.map((pr) => pr.number));
  for (const live of ports.liveReviews()) {
    const namedPrs = live.pullRequests ?? [];
    if (namedPrs.length === 0) {
      liveReviewParentThreadKeys.add(buildThreadIdentityKey(live.parentBackend, live.parentThreadId));
      continue;
    }
    for (const candidate of namedPrs) {
      if (
        candidate.provider === repository.host
        && candidate.org.toLowerCase() === repository.owner.toLowerCase()
        && candidate.repo.toLowerCase() === repository.name.toLowerCase()
        && prNumbersInPage.has(candidate.number)
      ) {
        liveReviewPrNumbers.add(candidate.number);
      }
    }
  }

  // Gather linked non-archived thread identities per PR, bounded per PR.
  const threadsByPr = new Map<number, Array<{ key: string; backend: AppServerBackendKind; threadId: string }>>();
  const idsByBackend = new Map<AppServerBackendKind, Set<string>>();
  for (const pr of pullRequests) {
    const prKey = buildPullRequestStatusKey({
      provider: repository.host,
      org: repository.owner,
      repo: repository.name,
      number: pr.number,
    });
    const rawKeys = ports.linkedThreadKeys(prKey);
    if (!rawKeys || rawKeys.size === 0) continue;
    const identities: Array<{ key: string; backend: AppServerBackendKind; threadId: string }> = [];
    for (const key of [...rawKeys].sort()) {
      const identity = parseThreadIdentityKey(key);
      if (!identity || ports.isArchived(identity)) continue;
      identities.push({ key, backend: identity.backend, threadId: identity.threadId });
      let set = idsByBackend.get(identity.backend);
      if (!set) {
        set = new Set();
        idsByBackend.set(identity.backend, set);
      }
      set.add(identity.threadId);
      if (identities.length >= MAX_THREADS_PER_PR) break;
    }
    if (identities.length > 0) threadsByPr.set(pr.number, identities);
  }

  // One batched SQLite overlay read per backend across the entire page.
  const overlaysByKey = new Map<string, Pick<ThreadOverlayState, "snoozedUntil" | "settledAt"> | undefined>();
  await Promise.all([...idsByBackend.entries()].map(async ([backend, threadIdSet]) => {
    const overlays = await ports.readOverlays(backend, [...threadIdSet]);
    for (const [threadId, overlay] of Object.entries(overlays)) {
      overlaysByKey.set(buildThreadIdentityKey(backend, threadId), overlay);
    }
  }));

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

  for (const pr of pullRequests) {
    const identities = threadsByPr.get(pr.number) ?? [];
    let liveReviewRunning = liveReviewPrNumbers.has(pr.number);
    const summaries: FactoryLinkedThreadSummary[] = identities.map((identity) => {
      const overlay = overlaysByKey.get(identity.key);
      const running = ports.hasActiveTurn(identity);
      if (liveReviewParentThreadKeys.has(identity.key)) liveReviewRunning = true;
      const settled = overlay?.settledAt !== undefined;
      const snoozedUntil = overlay?.snoozedUntil;
      const snoozed = !settled
        && snoozedUntil !== undefined
        && Number.isFinite(snoozedUntil)
        && now < snoozedUntil;
      return {
        threadRef: buildThreadUrl({ backend: identity.backend, threadId: identity.threadId }),
        running,
        snoozed,
        ...(snoozed ? { snoozedUntil } : {}),
        settled,
      };
    });

    let managedReview: "running" | "settled" | "open_findings" | undefined;
    let openReviewFindings: number | undefined;
    if (!liveReviewRunning && pr.headOid && identities.length > 0) {
      const seenReviewIds = new Set<string>();
      const covering: ThreadReview[] = [];
      for (const identity of identities) {
        for (const review of getThreadReviews(identity)) {
          if (seenReviewIds.has(review.id)) continue;
          if (!reviewMatchesRepoPr(review, repository, pr.number)) continue;
          if (!reviewCoversHead(review, pr.headOid)) continue;
          seenReviewIds.add(review.id);
          covering.push(review);
        }
      }
      if (covering.length > 0) {
        const openCount = covering.reduce((total, review) => total + openFindingCount(review), 0);
        if (openCount > 0) {
          managedReview = "open_findings";
          openReviewFindings = openCount;
        } else if (covering.some((review) => review.status === "handled")) {
          managedReview = "settled";
        }
      }
    }

    const summary = summarizeFactoryLocalPrState({
      threads: summaries,
      liveReviewRunning,
      managedReview,
      openReviewFindings,
    });
    if (summary) result.set(pr.number, summary);
  }

  return result;
}
