import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind, AppServerReviewContext } from "@pwragent/shared/contracts/normalized-app-server";
import { isAutomaticCleanReview, type ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { ThreadTodo, ThreadTodoAction } from "@pwragent/shared/contracts/thread-todos";
import { hasActivePrReview, reviewPullRequestSnapshots } from "./active-pr-review";
import type { PrChangeIdentitySource } from "./pr-change-identity";
import {
  deriveReviewStanding,
  describePrReviewReadiness,
  type ReviewStanding,
  PR_OFFER_WITHDRAWN_RESULTS,
  desiredPrOffer,
  parsePrOfferId,
  planPrOffer,
  prGateReadiness,
  prOfferCardKey,
  PR_OFFER_RETIRE_RESULTS,
  type OpenPrOffer,
  type PrOffer,
  type PrReviewCoverage,
  type PrReviewReadiness,
} from "./pr-review-readiness";
import type { PrStatusTransition } from "./pr-transitions";

export type PrReviewOfferThread = { backend: AppServerBackendKind; threadId: string };

/** The to-do service surface the coordinator writes through. */
export type PrOfferCardPort = {
  findByDependency(dependencyId: string): ThreadTodo | undefined;
  findOpenByKey(params: PrReviewOfferThread & { key: string }): ThreadTodo | undefined;
  reconcileOffer(params: PrReviewOfferThread & {
    retire?: { id: string; result: string };
    raise?: {
      offerId: string;
      key: string;
      title: string;
      detail?: string;
      action: Extract<ThreadTodoAction, { type: "start_review" | "merge_pull_request" }>;
      cwd?: string;
      /** Results this coordinator gives a card it withdraws; such a card can reopen. */
      withdrawnResults?: readonly string[];
    };
  }): { retired?: ThreadTodo; raised?: ThreadTodo };
};

export type PrReviewOfferPorts = {
  /**
   * The live thread that owns this PR's automation, when one does: the PR is
   * its primary attached PR, the thread is not archived, and its project's
   * forge activity is not paused. One thread per PR, so a PR shown by a
   * parent and its sub-thread is offered once.
   */
  ownerThread(prKey: string): Promise<PrReviewOfferThread | undefined>;
  /**
   * Threads that show this PR but may not hold its offers (see
   * `ineligiblePrReviewOfferThreads`). Each reconcile withdraws an offer
   * card left open on one of them, so a card raised before its project
   * paused, turned offers off, or left the PR hands-off does not linger.
   */
  ineligibleThreads?(prKey: string): Promise<PrReviewOfferThread[]>;
  /** The primary attached PR keys of one thread, for review events. */
  threadPrKeys(thread: PrReviewOfferThread): string[];
  /**
   * Why the thread's project never merges `pr`, as an agent refusal;
   * undefined when it merges it: the project merges, or `pr.baseRefName` is
   * a branch its never-merge setting still merges into. A refused PR gets
   * review offers but no merge offer, and an open merge offer is withdrawn.
   * A change of base re-evaluates the PR, as any readiness field does.
   */
  neverMergeRefusal?(thread: PrReviewOfferThread, pr: PrSummary): string | undefined;
  /** The status registry's current PR. No forge request is made. */
  getPr(prKey: string): PrSummary | undefined;
  stackHold?(pr: PrSummary): Promise<{ reason: string; lowerKey?: string } | undefined>;
  stackMergeEvidence?(thread: PrReviewOfferThread, pr: PrSummary): Promise<{ blocked: boolean; lowerKeys: string[]; retryOnObservation?: boolean }>;
  isLowerPolled?(prKey: string): boolean;
  now?: () => number;
  /** Checkouts where Git can read this PR's commits; the first one is used. */
  directories(thread: PrReviewOfferThread, pr: PrSummary): string[];
  /**
   * Every review, any status, recorded by a thread that shows this PR: the
   * owner, and any sibling or sub-thread on the same PR. A review counts
   * wherever it ran.
   */
  listReviews(thread: PrReviewOfferThread, pr: PrSummary): ThreadReview[];
  liveReviews?(): Iterable<{ context?: AppServerReviewContext }>;
  recordFixedThrough(reviewId: string, commit: string, settledAt: number): void;
  /**
   * Whether a settled review still substantially covers the moved head, by
   * the same evaluator Factory merge readiness uses, so thread PR chips and
   * the Factory board agree. Absent, only the reviewed change counts.
   * "pending" means a Decision Model answer is still running: the PR's offer
   * cards stay as they are. Offer evaluations supply a wakeup in their
   * original mode. A judgment started by a status read wakes recovery only.
   */
  substantialCoverage?(
    thread: PrReviewOfferThread,
    pr: PrSummary,
    review: ThreadReview,
    reviewedTreeMatches: boolean,
    listener: { onSettledKey: string; onSettled: () => void },
  ): Promise<boolean | "pending" | "unavailable">;
  cards: PrOfferCardPort;
  identity: PrChangeIdentitySource;
  log?: (message: string, fields: Record<string, unknown>) => void;
};

/** A review count past this is history; the newest decide. */
const MAX_REVIEWS_CONSIDERED = 8;
const MAX_TRACKED_CHILDREN = 128;
const MAX_TRACKED_LOWERS = 32;
const OBSERVATION_RECHECK_MS = 5 * 60_000;

/** The fields that can move a PR's readiness. Title and others cannot. */
const READINESS_FIELDS = [
  "baseRefName",
  "checkState",
  "headSha",
  "lifecycleState",
  "mergeState",
  "mergeQueueState",
  "reviewState",
  "viewerCanMerge",
] as const;

/** Where one PR stands for one thread. */
export type PrReviewAssessment = {
  readiness: PrReviewReadiness;
  headSha?: string;
  /** A review covers the head, whatever CI says. */
  headCovered: boolean;
  /** Substantial coverage is still being judged; offers wait for it. */
  coveragePending?: boolean;
  /** Where the reviews leave the head, when they were read. */
  standing?: ReviewStanding;
  /**
   * The newest review covering the head, or the latest review with open
   * findings when none covers it. Absent while CI holds readiness back.
   */
  reviewId?: string;
  openFindings?: number;
  headContentId?: string;
};

/** Evidence used only for snapshot validation and automatic card recovery. */
type CoverageEvidence = {
  baseDependent?: boolean;
  nonCoverage?: "confirmed" | "unavailable";
};

export type PrReviewOfferEvaluation = {
  readiness: PrReviewReadiness;
  reviewId?: string;
  raised?: PrOffer["kind"];
  retired?: boolean;
  /** Git processes this evaluation started; zero unless CI was green. */
  gitProcesses: number;
};

/**
 * Raises "review this PR" and "merge this PR" offers as to-do cards, in that
 * order, from events PwrAgent already receives: a PR status transition from
 * polling or a refresh, and a change to one of the thread's reviews. Only a
 * green, reviewed head asks for stack evidence. Git runs only
 * when CI is green, in the thread's own checkout, and caches by commit.
 */
export class PrReviewOfferCoordinator {
  private readonly inFlight = new Map<string, { again: boolean; recoveryOnly: boolean; done: Promise<void> }>();
  private readonly pending = new Set<Promise<void>>();
  private readonly reviewReads = new Map<string, Set<{ changed: boolean }>>();
  private readonly settling = new Map<string, number>();
  private readonly lowerKeysByChild = new Map<string, string[]>();
  private readonly childKeysByLower = new Map<string, Set<string>>();
  private readonly lowerChanges = new Map<string, number>();
  private lowerChangeSequence = 0;
  private readonly evaluated = new Map<string, { checkedAt: number; blocked: boolean; retryCoverage?: boolean; waitingForSettlement?: boolean }>();
  private observationReconciliationPending = false;
  private lastObservedCandidate: string | undefined;
  private closed = false;

  constructor(private readonly ports: PrReviewOfferPorts) {}

  /** A PR field moved. Only fields that can change readiness count. */
  handleTransition(transition: PrStatusTransition): void {
    if (this.closed) return;
    if (!READINESS_FIELDS.some((field) => transition.changed[field] !== undefined)) return;
    const keys = new Set([transition.prKey]);
    if (READINESS_FIELDS.some((field) =>
      field !== "reviewState" && field !== "viewerCanMerge" && transition.changed[field] !== undefined
    )) {
      this.lowerChanges.delete(transition.prKey);
      this.lowerChanges.set(transition.prKey, ++this.lowerChangeSequence);
      if (this.lowerChanges.size > MAX_TRACKED_CHILDREN) {
        this.lowerChanges.delete(this.lowerChanges.keys().next().value!);
      }
      for (const child of this.childKeysByLower.get(transition.prKey) ?? []) {
        const pr = this.ports.getPr(child);
        if (pr && !prGateReadiness(pr)) keys.add(child);
      }
    }
    this.track(this.reconcile(keys));
  }

  /** Recover the index on fresh child observations, one per existing poll
   * result. No startup query, dedicated timer, or repository-wide fan-out. */
  handleObservations(prs: readonly PrSummary[]): void {
    if (this.closed || this.observationReconciliationPending) return;
    const keys = prs.filter((pr) => !prGateReadiness(pr)).map(buildPullRequestStatusKey);
    const offset = keys.indexOf(this.lastObservedCandidate ?? "") + 1;
    const now = this.ports.now?.() ?? Date.now();
    const candidate = [...keys.slice(offset), ...keys.slice(0, offset)].find((key) => {
      const previous = this.evaluated.get(key);
      if (!previous) return true;
      if (now - previous.checkedAt < OBSERVATION_RECHECK_MS) return false;
      if (previous.retryCoverage) return true;
      if (!previous.blocked) return false;
      const lowers = this.lowerKeysByChild.get(key);
      return previous.waitingForSettlement || !lowers?.length || lowers.some((lower) => !this.ports.isLowerPolled?.(lower));
    });
    if (!candidate) return;
    this.lastObservedCandidate = candidate;
    this.observationReconciliationPending = true;
    this.track(this.reconcile([candidate], !this.evaluated.get(candidate)?.waitingForSettlement).finally(() => {
      this.observationReconciliationPending = false;
    }));
  }

  private async reconcile(keys: Iterable<string>, recoveryOnly = false): Promise<void> {
    for (const key of keys) {
      if (this.closed) return;
      const thread = await this.ports.ownerThread(key);
      if (thread) await this.schedule(thread, key, recoveryOnly);
      else this.trackLowers(key, []);
      await this.withdrawFromIneligible(key);
    }
  }

  /** Withdraw this PR's open offer card from every thread that may not hold it. */
  private async withdrawFromIneligible(prKey: string): Promise<void> {
    const cardKey = prOfferCardKey(prKey);
    for (const thread of await this.ports.ineligibleThreads?.(prKey) ?? []) {
      if (this.closed) return;
      const card = this.ports.cards.findOpenByKey({ ...thread, key: cardKey });
      if (!card || parsePrOfferId(card.dependencyId)?.prKey !== prKey) continue;
      const result = this.ports.cards.reconcileOffer({
        ...thread,
        retire: { id: card.id, result: PR_OFFER_RETIRE_RESULTS.not_offered },
      });
      if (result.retired) {
        this.ports.log?.("pr review offer withdrawn", { prKey, threadId: thread.threadId });
      }
    }
  }

  private trackLowers(child: string, lowerKeys: readonly string[]): void {
    const forget = (key: string) => {
      for (const lower of this.lowerKeysByChild.get(key) ?? []) {
        const children = this.childKeysByLower.get(lower)!;
        children.delete(key);
        if (!children.size) this.childKeysByLower.delete(lower);
      }
      this.lowerKeysByChild.delete(key);
    };
    forget(child);
    const lowers = [...new Set(lowerKeys)].filter((key) => key !== child).slice(0, MAX_TRACKED_LOWERS);
    if (!lowers.length) return;
    if (this.lowerKeysByChild.size >= MAX_TRACKED_CHILDREN) forget(this.lowerKeysByChild.keys().next().value!);
    this.lowerKeysByChild.set(child, lowers);
    for (const lower of lowers) {
      const children = this.childKeysByLower.get(lower) ?? new Set<string>();
      children.add(child);
      this.childKeysByLower.set(lower, children);
    }
  }

  /**
   * A project setting that decides which offers a PR gets changed, such as
   * Never merge. Re-evaluates each PR with its current owner, so an open
   * merge offer is withdrawn, or raised again, without waiting for the PR's
   * next transition.
   */
  reevaluate(prKeys: Iterable<string>): void {
    if (this.closed) return;
    this.track(this.reconcile(new Set(prKeys)));
  }

  /** Acceptance and terminal are wakeups. The evaluation reads the current owner state. */
  handleLiveReviewChanged(context: AppServerReviewContext | undefined): void {
    const keys = reviewPullRequestSnapshots(context).map(({ pullRequest }) => buildPullRequestStatusKey(pullRequest));
    this.invalidateReviewReads(keys);
    this.reevaluate(keys);
  }

  private invalidateReviewReads(keys: readonly string[]): void {
    for (const key of keys) {
      for (const read of this.reviewReads.get(key) ?? []) read.changed = true;
    }
  }

  /** Keep the read registered through the last asynchronous check, including
   * stack evidence. Only a change to this PR can force another attempt. */
  private async readCurrent<T>(prKey: string, read: (pr: PrSummary) => Promise<T>): Promise<T | undefined> {
    const ticket = { changed: false };
    const reads = this.reviewReads.get(prKey) ?? new Set();
    reads.add(ticket);
    this.reviewReads.set(prKey, reads);
    try {
      while (!this.closed) {
        ticket.changed = false;
        const pr = this.ports.getPr(prKey);
        if (!pr) return undefined;
        const result = await read(pr);
        const latest = this.ports.getPr(prKey);
        if (!latest || this.closed) return undefined;
        // The base tip matters to a delta in flight. After a retry against
        // the new tip, a base-only move needs no separate poll transition.
        if (!ticket.changed && pr.baseSha === latest.baseSha && sameReadinessInputs(pr, latest)) return result;
      }
      return undefined;
    } finally {
      reads.delete(ticket);
      if (!reads.size) this.reviewReads.delete(prKey);
    }
  }

  /** A review on a thread was recorded, settled, or reopened. */
  handleReviewChanged(review: ThreadReview, previousStatus?: ThreadReview["status"]): void {
    if (this.closed) return;
    const thread = { backend: review.backend, threadId: review.threadId };
    const prKeys = this.ports.threadPrKeys(thread).filter((prKey) => {
      const pr = this.ports.getPr(prKey);
      return pr !== undefined && reviewMatchesPr(review, pr);
    });
    if (prKeys.length === 0) return;
    this.invalidateReviewReads(prKeys);
    const capture = review.status !== "open" && previousStatus !== review.status
      && review.resolution !== undefined && !isAutomaticCleanReview(review)
      && (review.fixedThroughAt === undefined || review.fixedThroughAt < review.resolution.at);
    if (capture) this.settling.set(review.id, (this.settling.get(review.id) ?? 0) + 1);
    this.track((async () => {
      // The PR's owner may be another thread on the same PR, such as the
      // parent of the sub-thread the review ran in.
      const owners: Array<{ owner: PrReviewOfferThread; prKey: string }> = [];
      try {
        for (const prKey of prKeys) {
          const owner = await this.ports.ownerThread(prKey);
          if (owner) owners.push({ owner, prKey });
        }
        if (owners.length && capture) await this.captureFixedThrough(review);
      } finally {
        if (capture) {
          const remaining = this.settling.get(review.id)! - 1;
          if (remaining) this.settling.set(review.id, remaining);
          else this.settling.delete(review.id);
          // The fixed-through write itself emits no review event.
          this.invalidateReviewReads(prKeys);
        }
        for (const { owner, prKey } of owners) this.schedule(owner, prKey);
      }
    })());
  }

  /** Settles when every event and scheduled evaluation has finished. */
  async idle(): Promise<void> {
    while (this.pending.size > 0 || this.inFlight.size > 0) {
      await Promise.all([
        ...this.pending,
        ...[...this.inFlight.values()].map((entry) => entry.done),
      ]);
    }
  }

  private track(work: Promise<void>): void {
    const tracked = work.catch((error: unknown) => {
      this.ports.log?.("pr review offer event failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      this.pending.delete(tracked);
    });
    this.pending.add(tracked);
  }

  close(): void {
    this.closed = true;
  }

  /**
   * One evaluation per thread and PR at a time. Events that arrive while one
   * runs fold into a single rerun, so a burst of transitions costs at most
   * two evaluations.
   */
  private schedule(thread: PrReviewOfferThread, prKey: string, recoveryOnly = false): Promise<void> | undefined {
    if (this.closed) return;
    const key = JSON.stringify([thread.backend, thread.threadId, prKey]);
    const running = this.inFlight.get(key);
    if (running) {
      // A model answer can land before the pending pass returns.
      if (!recoveryOnly || running.recoveryOnly) running.again = true;
      if (!recoveryOnly) running.recoveryOnly = false;
      return running.done;
    }
    const entry = { again: false, recoveryOnly, done: Promise.resolve() };
    entry.done = (async () => {
      try {
        do {
          entry.again = false;
          try {
            await this.evaluate(thread, prKey, entry.recoveryOnly);
          } catch (error) {
            this.ports.log?.("pr review offer evaluation failed", {
              prKey,
              threadId: thread.threadId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } while (entry.again && !this.closed);
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, entry);
    return entry.done;
  }

  async evaluate(thread: PrReviewOfferThread, prKey: string, recoveryOnly = false): Promise<PrReviewOfferEvaluation | undefined> {
    const pr = this.ports.getPr(prKey);
    if (!pr) return undefined;
    const gitBefore = this.ports.identity.gitProcessCount;
    const cardKey = prOfferCardKey(prKey);
    const card = this.ports.cards.findOpenByKey({ ...thread, key: cardKey });
    const parsed = parsePrOfferId(card?.dependencyId);
    const open: OpenPrOffer | undefined = card && parsed?.prKey === prKey
      ? {
          cardId: card.id,
          kind: parsed.kind,
          offerId: card.dependencyId!,
          ...(parsed.headSha ? { headSha: parsed.headSha } : {}),
        }
      : undefined;
    // A never-merge project or read-only repository keeps its review offers;
    // an open merge offer is withdrawn whatever the PR's state, so no early
    // return below keeps it.
    const neverMerge = this.ports.neverMergeRefusal?.(thread, pr) !== undefined;
    const noMergePermission = pr.viewerCanMerge === false;
    const withdrawMerge = (neverMerge || noMergePermission) && open?.kind === "merge";

    // Git runs only when CI is green, or to withdraw an open offer: a review
    // offer that a review started some other way has answered, or a merge
    // offer for this head that a newer review has findings against.
    const withdrawable = open?.kind === "review"
      || (open?.kind === "merge" && open.headSha === pr.headSha);
    const lowerSequence = this.lowerChangeSequence;
    // Restart recovery also needs the change ID when the offer is closed.
    const assessment = await this.readCurrent(prKey, (current) =>
      this.assessPr(thread, current, withdrawable, !recoveryOnly || !open, recoveryOnly));
    const latest = this.ports.getPr(prKey);
    if (!assessment || this.closed || !latest || !sameReadinessInputs(pr, latest)) return undefined;
    if (!assessment.retryOnObservation || assessment.stackHold) {
      this.evaluated.delete(prKey);
      this.evaluated.set(prKey, { checkedAt: this.ports.now?.() ?? Date.now(),
        blocked: assessment.readiness === "stack_parent_open", waitingForSettlement: !!assessment.stackHold,
        retryCoverage: recoveryOnly && open?.kind === "merge" && open.headSha === pr.headSha && assessment.nonCoverage === "unavailable",
      });
      if (this.evaluated.size > MAX_TRACKED_CHILDREN) this.evaluated.delete(this.evaluated.keys().next().value!);
    } else {
      this.evaluated.delete(prKey);
    }
    if (assessment.lowerKeys) {
      const lowers = assessment.retryOnObservation
        ? [...(this.lowerKeysByChild.get(prKey) ?? []), ...assessment.lowerKeys] : assessment.lowerKeys;
      this.trackLowers(prKey, lowers);
      if (assessment.lowerKeys.some((key) => (this.lowerChanges.get(key) ?? 0) > lowerSequence)) {
        this.schedule(thread, prKey);
        return undefined;
      }
    } else if (assessment.readiness === "closed") {
      this.trackLowers(prKey, []);
    }
    // Read after the asynchronous coverage and stack checks so a review
    // accepted during those checks cannot race a card write.
    const reviewInProgress = hasActivePrReview(this.ports.liveReviews?.() ?? [], prKey, pr.headSha);
    // A transient transport failure defers a new offer. A previously
    // verified card stays put; executing it always rechecks live evidence.
    if (assessment.retryOnObservation && !assessment.stackHold && open?.kind === "merge" && open.headSha === pr.headSha
      && !withdrawMerge) return undefined;
    // Coverage is still being judged: neither a review nor a merge offer is
    // known to be right yet. The coverage port re-evaluates when it lands.
    if (assessment.coveragePending && !withdrawMerge && assessment.readiness !== "closed") return undefined;
    const { readiness, reviewId, headContentId, headCovered, standing } = assessment;
    const offer = desiredPrOffer({
      prKey,
      readiness,
      ...(pr.headSha ? { headSha: pr.headSha } : {}),
      ...(headContentId ? { headContentId } : {}),
    });
    // Recovery may retire a disproven automatic merge, never replace it.
    // Missing reviews or unavailable evidence alone prove nothing.
    const staleMerge = recoveryOnly && open?.kind === "merge" && open.headSha === pr.headSha
      && !reviewInProgress && assessment.nonCoverage === "confirmed" && standing === "needs_review";
    const desired = (staleMerge || ((neverMerge || noMergePermission) && offer?.kind === "merge") || (reviewInProgress && offer?.kind === "review"))
      ? undefined : offer;
    if (recoveryOnly && !staleMerge && standing !== "ready_to_merge" && !withdrawMerge
      && !(reviewInProgress && open?.kind === "review")) {
      // Recovery can reopen the exact suppressed card, but may not create a
      // first review offer or recover one withdrawn for a different reason.
      const earlier = desired?.kind === "review" ? this.ports.cards.findByDependency(desired.offerId) : undefined;
      if (earlier?.status !== "dismissed" || earlier.result !== PR_OFFER_RETIRE_RESULTS.review_running
        || earlier.backend !== thread.backend || earlier.threadId !== thread.threadId) return undefined;
    }
    const plan = readiness !== "closed" && withdrawMerge && open
      ? { retire: { cardId: open.cardId, reason: neverMerge ? "never_merge" as const : "no_permission" as const }, raise: desired }
      : staleMerge && open
      ? { retire: { cardId: open.cardId, reason: "uncovered" as const }, raise: undefined }
      : assessment.stackHold && open
      ? { retire: { cardId: open.cardId, reason: "stale" as const }, raise: undefined } : planPrOffer({
      open,
      desired,
      readiness,
      headCovered,
      reviewInProgress,
      ...(standing ? { standing } : {}),
      ...(pr.headSha ? { headSha: pr.headSha } : {}),
    });
    let raised: PrOffer["kind"] | undefined;
    let retired = false;
    if (plan.raise || plan.retire) {
      const directory = this.ports.directories(thread, pr)[0];
      const result = this.ports.cards.reconcileOffer({
        ...thread,
        ...(plan.retire
          ? { retire: { id: plan.retire.cardId, result: PR_OFFER_RETIRE_RESULTS[plan.retire.reason] } }
          : {}),
        ...(plan.raise ? { raise: offerCard(plan.raise, pr, cardKey, directory) } : {}),
      });
      raised = result.raised ? plan.raise?.kind : undefined;
      retired = Boolean(result.retired);
    }
    const evaluation: PrReviewOfferEvaluation = {
      readiness,
      ...(reviewId ? { reviewId } : {}),
      ...(raised ? { raised } : {}),
      ...(retired ? { retired } : {}),
      gitProcesses: this.ports.identity.gitProcessCount - gitBefore,
    };
    this.ports.log?.("pr review offer evaluated", {
      prKey,
      threadId: thread.threadId,
      ...evaluation,
    });
    return evaluation;
  }

  /**
   * Where a PR stands for this thread, without touching cards. With
   * `coverage`, reviews are read even while CI is not green (never for a
   * closed PR or one without a head), which can start Git processes.
   */
  async assess(
    thread: PrReviewOfferThread,
    prKey: string,
    options: { coverage?: boolean; snapshot?: PrSummary } = {},
  ): Promise<PrReviewAssessment | undefined> {
    return await this.readCurrent<PrReviewAssessment>(prKey, async (pr) => {
      const snapshot = options.snapshot;
      if (snapshot && !sameReadinessInputs(snapshot, pr)) {
        return { readiness: "status_changed", headSha: snapshot.headSha, headCovered: false };
      }
      const assessment = await this.assessPr(thread, pr, options.coverage === true, false);
      // An exact commit needs no delta. Other evidence was evaluated
      // against the registry's base and cannot speak for a different tip.
      if (snapshot && snapshot.baseSha !== pr.baseSha && assessment.baseDependent) {
        return { readiness: "status_changed", headSha: snapshot.headSha, headCovered: false };
      }
      return assessment;
    });
  }

  /**
   * Why this thread may not raise its own merge card for the PR, or nothing
   * when it may: a review must cover the head and have no open findings,
   * whatever CI says. Unknown and closed PRs are not refused.
   */
  async mergeOfferRefusal(thread: PrReviewOfferThread, prKey: string): Promise<string | undefined> {
    if (!this.ports.getPr(prKey)) return undefined;
    const result = await this.readCurrent(prKey, async (pr) => ({ refusal: await this.checkMergeOffer(thread, pr) }));
    return result ? result.refusal : "PR status became unavailable. Check it again before raising a merge card.";
  }

  private async checkMergeOffer(thread: PrReviewOfferThread, pr: PrSummary): Promise<string | undefined> {
    const neverMerge = this.ports.neverMergeRefusal?.(thread, pr);
    if (neverMerge) return `${neverMerge} This card was not raised.`;
    if (pr.viewerCanMerge === false) {
      return `You do not have permission to merge #${pr.number}. This card was not raised.`;
    }
    const hold = await this.ports.stackHold?.(pr);
    if (hold) return hold.reason;
    const assessment = await this.assessPr(thread, pr, true, false);
    if (assessment.readiness === "stack_parent_open") return `#${pr.number} is waiting for its lower stack layers to merge and its base to be trunk.`;
    if (!assessment.headSha || assessment.readiness === "closed") return undefined;
    if (assessment.headCovered && (assessment.openFindings ?? 0) === 0) {
      if (prGateReadiness(pr) && (await this.ports.stackMergeEvidence?.(thread, pr))?.blocked) {
        return `#${pr.number} is waiting for its lower stack layers to merge and its base to be trunk.`;
      }
      return undefined;
    }
    return `${describePrReviewReadiness({
      prNumber: pr.number,
      readiness: assessment.coveragePending ? "coverage_pending" : assessment.readiness,
      headSha: assessment.headSha,
      reviewed: assessment.headCovered,
      ...(assessment.openFindings !== undefined ? { openFindings: assessment.openFindings } : {}),
    })} This card was not raised. If the operator asks to merge now, use the merge_pull_request tool, which raises an operator merge request card (or merges immediately if allowed by Settings).`;
  }

  /**
   * `forOffer` also reads the head's change identity when no review covers
   * it, because a review offer is keyed by change. A read-only assessment
   * skips that Git work.
   */
  private async assessPr(
    thread: PrReviewOfferThread,
    pr: PrSummary,
    coverageWhileWaiting: boolean,
    forOffer: boolean,
    recoveryOnly = true,
  ): Promise<PrReviewAssessment & CoverageEvidence & { lowerKeys?: string[]; retryOnObservation?: boolean; stackHold?: string }> {
    const gate = prGateReadiness(pr);
    const head = pr.headSha;
    const hold = gate !== "closed" && await this.ports.stackHold?.(pr);
    if (hold) {
      this.ports.log?.(hold.reason, { prKey: buildPullRequestStatusKey(pr), threadId: thread.threadId });
      return { readiness: "stack_parent_open", headSha: head, headCovered: false, retryOnObservation: true,
        stackHold: hold.reason, lowerKeys: hold.lowerKey ? [hold.lowerKey] : [] };
    }
    if (gate && (!coverageWhileWaiting || !head || gate === "closed" || gate === "no_head")) {
      return { readiness: gate, ...(head ? { headSha: head } : {}), headCovered: false };
    }
    const coverage = await this.reviewCoverage(thread, pr, forOffer && !gate, recoveryOnly);
    // The review side holds while CI runs, so the merge-card gate still sees
    // open findings then.
    const standing = deriveReviewStanding(coverage.reviews);
    const stack = !gate && standing.readiness === "ready_to_merge"
      ? await this.ports.stackMergeEvidence?.(thread, pr) : undefined;
    const pending = coverage.pending && standing.readiness === "needs_review";
    return {
      readiness: stack?.blocked ? "stack_parent_open" : gate ?? (pending ? "coverage_pending" : standing.readiness),
      ...(stack ? { lowerKeys: stack.lowerKeys } : {}),
      ...(stack?.retryOnObservation ? { retryOnObservation: true } : {}),
      standing: standing.readiness,
      headSha: head!,
      headCovered: coverage.reviews.some((review) => review.coversHead),
      ...(pending ? { coveragePending: true } : {}),
      ...(coverage.baseDependent ? { baseDependent: true } : {}),
      ...(coverage.nonCoverage ? { nonCoverage: coverage.nonCoverage } : {}),
      ...(standing.reviewId ? { reviewId: standing.reviewId } : {}),
      ...(standing.openFindings !== undefined ? { openFindings: standing.openFindings } : {}),
      ...(coverage.headContentId ? { headContentId: coverage.headContentId } : {}),
    };
  }

  /**
   * Which of this PR's reviews cover its head. An exact commit match needs no
   * Git. Otherwise the head's change identity is compared with each review's
   * reviewed working tree, reviewed commit, and fixed-through commit.
   */
  private async reviewCoverage(
    thread: PrReviewOfferThread,
    pr: PrSummary,
    keyUncoveredHead: boolean,
    recoveryOnly: boolean,
  ): Promise<CoverageEvidence & { reviews: PrReviewCoverage[]; headContentId?: string; pending?: boolean }> {
    const head = pr.headSha!.toLowerCase();
    const reviews = this.ports.listReviews(thread, pr)
      // A review that never ran covers nothing, even after it is dismissed.
      .filter((review) => reviewMatchesPr(review, pr) && review.context?.headCommit && !review.couldNotRun)
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(0, MAX_REVIEWS_CONSIDERED);
    const cwd = this.ports.directories(thread, pr)[0];
    const identity = this.ports.identity;
    let targetTip: string | undefined | null = null;
    const tip = async (): Promise<string | undefined> => {
      if (targetTip === null) {
        targetTip = cwd
          ? await identity.resolveTargetTip({
              cwd,
              ...(pr.baseSha ? { baseSha: pr.baseSha } : {}),
              ...(pr.baseRefName ? { baseRefName: pr.baseRefName } : {}),
            })
          : undefined;
      }
      return targetTip;
    };
    const changeOf = async (sha: string, tree?: string): Promise<string | undefined> => {
      const target = await tip();
      if (!cwd || !target) return undefined;
      return await identity.changeIdentity({
        cwd,
        sha,
        ...(tree ? { tree } : {}),
        targetTip: target,
      });
    };
    let headContentId: string | undefined;
    let headContentRead = false;
    const headChange = async (): Promise<string | undefined> => {
      if (!headContentRead) {
        headContentRead = true;
        headContentId = await changeOf(head);
      }
      return headContentId;
    };
    const coverage: PrReviewCoverage[] = [];
    let pending = false;
    let nonCoverage: CoverageEvidence["nonCoverage"];
    let baseDependent = false;
    // Match Factory's anchor order. A pending or negative answer, or new
    // findings on a moved head, cannot fall through to an older approval.
    let candidates = reviews;
    if (this.ports.substantialCoverage) {
      const eligible = reviews.filter((review) => review.status !== "dismissed");
      // Dismissal settles a completed review on its exact commit only.
      const exact = reviews.filter((review) =>
        review.context?.headCommit?.toLowerCase() === head || review.fixedThroughCommit?.toLowerCase() === head);
      const anchor = exact.find((review) => openFindingCount(review) > 0) ?? exact[0] ?? eligible[0];
      candidates = anchor ? [anchor] : [];
    }
    for (const review of candidates) {
      const reviewed = review.context!.headCommit!;
      // The previous settlement's marker can still be stored while Git
      // captures its replacement. Neither it nor a delta from it is proof.
      if (this.settling.has(review.id) && review.fixedThroughCommit && review.status !== "open"
        && reviewed.toLowerCase() !== head) {
        pending = true;
        break;
      }
      const covered = [reviewed, review.fixedThroughCommit]
        .filter((sha): sha is string => Boolean(sha))
        .map((sha) => sha.toLowerCase());
      // A review of uncommitted changes also covers the working tree it read.
      const subjects: Array<{ sha: string; tree?: string }> = [
        ...(review.context?.reviewedTree ? [{ sha: reviewed, tree: review.context.reviewedTree }] : []),
        // The shared evaluator owns commit equivalence, including strict
        // mode. Only the uncommitted working tree needs separate identity.
        ...(this.ports.substantialCoverage ? [] : covered.map((sha) => ({ sha }))),
      ];
      const exactHead = covered.includes(head);
      baseDependent = !exactHead;
      let coversHead = exactHead;
      if (!coversHead && subjects.length) {
        const current = await headChange();
        if (current) {
          for (const subject of subjects) {
            if (await changeOf(subject.sha, subject.tree) === current) {
              coversHead = true;
              break;
            }
          }
        }
      }
      // Even an identical working tree must pass the exact-head policy.
      if (
        !exactHead
        && review.status === "handled"
        && openFindingCount(review) === 0
        && this.ports.substantialCoverage
      ) {
        const prKey = buildPullRequestStatusKey(pr);
        const listener = {
          onSettledKey: recoveryOnly ? "pr-review-recovery" : "pr-review-offer",
          onSettled: () => {
            if (!this.closed) this.track(this.reconcile([prKey], recoveryOnly));
          },
        };
        const substantial = await this.ports.substantialCoverage(thread, pr, review, coversHead, listener)
          .catch(() => "unavailable");
        pending = substantial === "pending";
        if (substantial === "unavailable") nonCoverage = "unavailable";
        if (substantial === false) nonCoverage = "confirmed";
        coversHead = substantial === true;
      }
      coverage.push({
        reviewId: review.id,
        createdAt: review.createdAt,
        coversHead,
        openFindings: openFindingCount(review),
      });
      // Newest first: the first covering review decides, and the latest
      // review is already in. Older reviews cannot change readiness.
      if (coversHead) break;
    }
    // A review offer is keyed by change, so a rebase does not ask again.
    const anyCovers = coverage.some((entry) => entry.coversHead);
    if (!anyCovers && reviews.some((review) => this.settling.has(review.id))) pending = true;
    if (!anyCovers && !pending && keyUncoveredHead) await headChange();
    return { reviews: coverage, ...(headContentId ? { headContentId } : {}), ...(pending ? { pending: true } : {}),
      ...(baseDependent ? { baseDependent: true } : {}), ...(nonCoverage ? { nonCoverage } : {}) };
  }

  /**
   * When a review's findings are settled, the reviewed checkout's HEAD is the
   * commit they were fixed through: commits made while findings were open
   * are review fixes. At most two Git processes and one commit, once per
   * settlement.
   */
  private async captureFixedThrough(review: ThreadReview): Promise<void> {
    const reviewed = review.context?.headCommit;
    const workspace = review.context?.workspacePath;
    // Only a settlement counts: an edit to an already settled finding keeps
    // the same resolution time, so it never reads a newer HEAD.
    const settledAt = review.resolution?.at;
    if (review.status === "open" || !reviewed || !workspace || settledAt === undefined) return;
    if (review.fixedThroughAt !== undefined && review.fixedThroughAt >= settledAt) return;
    const head = await this.ports.identity.readReviewedBranchHead(workspace, {
      sha: reviewed,
      ...(review.context?.gitBranch ? { branch: review.context.gitBranch } : {}),
    });
    if (!head) return;
    this.ports.recordFixedThrough(review.id, head, settledAt);
  }
}

/** Fields used to match the review, compute its delta and apply the forge gates. */
function sameReadinessInputs(pr: PrSummary, latest: PrSummary): boolean {
  return latest.headSha === pr.headSha && latest.headRefName === pr.headRefName
    && latest.baseRefName === pr.baseRefName
    && (latest.viewerCanMerge === false) === (pr.viewerCanMerge === false)
    && prGateReadiness(latest) === prGateReadiness(pr);
}

/** Findings still waiting. An open review with no structured findings counts as one. */
export function openFindingCount(review: Pick<ThreadReview, "status" | "items">): number {
  if (review.status !== "open") return 0;
  const open = review.items.filter((item) => item.status === "open").length;
  return Math.max(open, 1);
}

/**
 * A review is of this PR when it names the PR, or when it ran on the PR's
 * branch before any PR existed for it.
 */
export function reviewMatchesPr(review: Pick<ThreadReview, "context">, pr: PrSummary): boolean {
  const context = review.context;
  if (!context) return false;
  const named = context.pullRequests?.length
    ? context.pullRequests
    : context.pullRequest ? [context.pullRequest] : [];
  if (named.length > 0) {
    return named.some((candidate) =>
      candidate.provider === pr.provider
      && candidate.org.toLowerCase() === pr.org.toLowerCase()
      && candidate.repo.toLowerCase() === pr.repo.toLowerCase()
      && candidate.number === pr.number
    );
  }
  return Boolean(pr.headRefName && context.gitBranch === pr.headRefName);
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function offerCard(
  offer: PrOffer,
  pr: PrSummary,
  key: string,
  cwd: string | undefined,
): NonNullable<Parameters<PrOfferCardPort["reconcileOffer"]>[0]["raise"]> {
  const name = `#${pr.number}`;
  const title = pr.title ? `${name} ${pr.title}` : name;
  return offer.kind === "review"
    ? {
        offerId: offer.offerId,
        key,
        withdrawnResults: PR_OFFER_WITHDRAWN_RESULTS,
        title: `Review ${title}`.slice(0, 120),
        action: { type: "start_review", pullRequest: pr.url },
        ...(cwd ? { cwd } : {}),
      }
    : {
        offerId: offer.offerId,
        key,
        withdrawnResults: PR_OFFER_WITHDRAWN_RESULTS,
        title: `Merge ${title}`.slice(0, 120),
        detail: `Reviewed, every finding settled, and CI green at ${shortSha(offer.headSha)}.`,
        action: { type: "merge_pull_request", pullRequest: pr.url },
        ...(cwd ? { cwd } : {}),
      };
}
