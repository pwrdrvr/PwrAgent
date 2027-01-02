import { evaluateDesktopProviderAutomationPolicy } from "../settings/provider-automation-policy-service";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ReviewAfterAction } from "@pwragent/shared/contracts/agent";
import type {
  ReviewAutoFixRun,
  ReviewAutoFixStatus,
  ThreadReview,
} from "@pwragent/shared/contracts/thread-reviews";
import type { CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import { buildPullRequestStatusKey, buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { reviewContextPullRequests, threadReviewDisplayTitle } from "@pwragent/shared/contracts/thread-reviews";
import { autoFixReviewFindingsPrompt, orderReviewItems } from "../../shared/review-fix-prompts";

export type ReviewAutoFixThread = { backend: AppServerBackendKind; threadId: string };

type ReviewSuccess = (text: string | undefined, fix: boolean, requestedBy: CausalMessagingContext) => void;

/** A next step, and whoever asked for the review it follows. */
type NextStep = { text: string; requestedBy: CausalMessagingContext };

/** One review start on a thread, armed or not. */
type Start = {
  autoFix: boolean;
  requestedBy: CausalMessagingContext;
  turnId?: string;
  landedTurnId?: string;
  landed?: boolean;
  continuation?: string;
  onSuccess?: ReviewSuccess;
};

/** One review start: accepted with the backend's turn id, or refused. */
export type ReviewAutoFixStart = {
  accepted(turnId: string): void;
  refused(): void;
};

function threadKey(thread: ReviewAutoFixThread): string {
  return `${thread.backend}\0${thread.threadId}`;
}

/**
 * Which running reviews send their findings to the thread's agent when they
 * land. A review runs as a turn of its own thread, and its artifact lands on
 * that thread, in that turn, whether the reviewer ran inline or in a
 * sub-agent. So a landed review is matched to its start by turn id.
 *
 * Every start is recorded, armed or not, so a review that will not fix is
 * known as such. For early artifacts the oldest pending start normally
 * owns the handoff. When a continuation is pending, wait for acceptance
 * to identify the owner before choosing the action.
 *
 * Held in memory only. A review is a turn of this owner's app server, and an
 * app restart ends it, so a start has nothing to outlive.
 */
export class ReviewAutoFixArming {
  private readonly starts = new Map<string, Start[]>();
  /** Early results belong to a turn, not whichever start responds first. */
  private readonly provisional = new Map<string, Map<string, ReviewSuccess>>();
  /** Turns that ended while a start on the same thread had no turn id yet. */
  private readonly endedWhilePending = new Map<string, Map<string, boolean>>();

  /**
   * Called with the next step of a review that completed without a result.
   * Nothing will send it, so the operator has to.
   */
  onStepUnsent: (thread: ReviewAutoFixThread, step: string) => void = () => {};

  /** Called when a thread's armed reviews change, so viewers can refresh. */
  constructor(private readonly onArmedChange: (thread: ReviewAutoFixThread) => void = () => {}) {}

  /**
   * Running reviews on the thread that will auto-fix when they land. A start
   * the backend has not accepted yet has no turn to name, so it is left out.
   */
  armedTurnIds(thread: ReviewAutoFixThread): string[] {
    return (this.starts.get(threadKey(thread)) ?? [])
      .filter((start) => start.autoFix && !start.landed && start.turnId !== undefined)
      .map((start) => start.turnId!);
  }

  /** The next instruction of each running review, by turn id. */
  nextSteps(thread: ReviewAutoFixThread): Record<string, string> {
    return Object.fromEntries((this.starts.get(threadKey(thread)) ?? [])
      .flatMap((start) => start.turnId && start.continuation ? [[start.turnId, start.continuation]] : []));
  }

  /**
   * Turns Auto-fix off for one running review and drops its next step. Once
   * the review lands its fix is on the way, so only the step can be dropped.
   * False when there is nothing to stop.
   */
  disarm(thread: ReviewAutoFixThread, turnId: string, beforeDiscard?: (step: string) => void): boolean {
    const start = (this.starts.get(threadKey(thread)) ?? [])
      .find((entry) => entry.turnId === turnId && ((entry.autoFix && !entry.landed) || entry.continuation));
    if (!start) return false;
    // The owner must save any unseen instruction before changing either
    // flag. If recovery fails, this exact turn remains armed for a retry.
    if (start.continuation) beforeDiscard?.(start.continuation);
    if (!start.landed) start.autoFix = false;
    // Do not proceed past a repair the operator explicitly stopped.
    start.continuation = undefined;
    this.onArmedChange(thread);
    return true;
  }

  /** Runs a change and reports it when the thread's armed reviews moved. */
  private tracking<T>(thread: ReviewAutoFixThread, change: () => T): T {
    const seen = () => JSON.stringify([this.armedTurnIds(thread), this.nextSteps(thread)]);
    const before = seen();
    const result = change();
    if (seen() !== before) this.onArmedChange(thread);
    return result;
  }

  /**
   * A review is starting. Recorded before the backend is asked, so a review
   * that lands at once still fixes. A refused start removes only itself: the
   * refusal usually means another review is running, and that review's start
   * must stay. An accepted start ends every earlier accepted start on the
   * thread, because a thread runs one review at a time.
   */
  starting(
    thread: ReviewAutoFixThread, afterReview: ReviewAfterAction | undefined, continuation?: string,
    requestedBy: CausalMessagingContext = {},
  ): ReviewAutoFixStart {
    const key = threadKey(thread);
    const start: Start = { continuation, requestedBy, autoFix: afterReview === "auto-fix" };
    let settled = false;
    this.replace(key, [...(this.starts.get(key) ?? []), start]);
    return {
      accepted: (turnId) => this.tracking(thread, () => {
        if (settled) return;
        settled = true;
        const current = this.starts.get(key) ?? [];
        if (!current.includes(start)) return;
        // Keep other candidates until the last pending start settles.
        const candidates = this.provisional.get(key);
        const result = candidates?.get(turnId);
        candidates?.delete(turnId);
        if (result) {
          start.onSuccess = result;
          start.landed = true;
        }
        const ended = this.endedWhilePending.get(key);
        if (ended?.has(turnId)) {
          // The turn already ended before the start response arrived; drop it
          // instead of arming a dead turn.
          const remaining = current.filter((entry) => entry !== start);
          this.replace(key, remaining);
          if (ended.get(turnId)) this.finish(thread, start);
          return;
        }
        // This review is now the thread's one running review, so earlier
        // accepted starts are over. Starts still in flight stay: each is
        // accepted or refused on its own.
        const inFlight = current
          .filter((entry) => entry !== start && entry.turnId === undefined);
        start.turnId = turnId;
        this.replace(key, [...inFlight, start]);
      }),
      refused: () => this.tracking(thread, () => {
        if (settled) return;
        settled = true;
        this.replace(key, (this.starts.get(key) ?? []).filter((entry) => entry !== start));
      }),
    };
  }

  /**
   * A review artifact landed on the thread in `turnId`. True once, for a
   * review needing immediate auto-fix. With a continuation, the successful
   * terminal owns dispatch instead. `onFix` then names whoever asked for the
   * review. A landed start stays recorded until its
   * turn ends, so its turn id never falls through to another start.
   */
  takeOnCompletion(
    thread: ReviewAutoFixThread,
    turnId: string | undefined,
    relatedTurnId?: string,
    onSuccess?: Start["onSuccess"],
    onFix?: (requestedBy: CausalMessagingContext) => void,
  ): boolean {
    return this.tracking(thread, () => {
      const key = threadKey(thread);
      const ended = this.endedWhilePending.get(key);
      if ((turnId !== undefined && ended?.has(turnId))
        || (relatedTurnId !== undefined && ended?.has(relatedTurnId))) {
        return false;
      }
      const starts = this.starts.get(key) ?? [];
      const matchesTurn = (entry: Start, id: string): boolean =>
        entry.turnId === id || entry.landedTurnId === id;
      const start = (turnId === undefined ? undefined : starts.find((entry) => matchesTurn(entry, turnId)))
        ?? (relatedTurnId === undefined ? undefined : starts.find((entry) => matchesTurn(entry, relatedTurnId)))
        ?? starts.find((entry) => entry.turnId === undefined && !entry.landed);
      if (!start || start.landed) return false;
      const landedId = relatedTurnId ?? turnId;
      if (start.turnId === undefined && onSuccess && landedId !== undefined
        && (this.provisional.get(key)?.has(landedId)
          || starts.some((entry) => entry.turnId === undefined && entry.continuation))) {
        const candidates = this.provisional.get(key) ?? new Map<string, ReviewSuccess>();
        if (!candidates.has(landedId)) candidates.set(landedId, onSuccess);
        this.provisional.set(key, candidates);
        return false;
      }
      start.landed = true;
      if (start.turnId === undefined) {
        if (landedId !== undefined) start.landedTurnId = landedId;
      }
      // A continuation requires a valid artifact AND successful termination.
      // Keep both the fix and the next step behind that boundary.
      if (start.continuation && onSuccess) {
        start.onSuccess = onSuccess;
        return false;
      }
      if (start.autoFix) onFix?.(start.requestedBy);
      return start.autoFix;
    });
  }

  /**
   * Consume the start before dispatch so repeated terminals cannot resume it
   * twice. If acceptance is still pending, retain its terminal outcome.
   */
  turnEnded(thread: ReviewAutoFixThread, turnId: string, succeeded = false): void {
    const key = threadKey(thread);
    this.tracking(thread, () => {
      const current = this.starts.get(key) ?? [];
      const finished = current.find((start) => start.turnId === turnId);
      const remaining = current.filter((start) => start.turnId !== turnId);
      if (remaining.some((start) => start.turnId === undefined)) {
        const ended = this.endedWhilePending.get(key) ?? new Map<string, boolean>();
        if (!ended.has(turnId)) ended.set(turnId, succeeded);
        this.endedWhilePending.set(key, ended);
      }
      this.replace(key, remaining);
      if (succeeded && finished) this.finish(thread, finished);
    });
  }

  private finish(thread: ReviewAutoFixThread, start: Start): void {
    if (start.landed) start.onSuccess?.(start.continuation, start.autoFix, start.requestedBy);
    else if (start.continuation) this.onStepUnsent(thread, start.continuation);
  }

  onThreadArchived(thread: ReviewAutoFixThread): void {
    this.tracking(thread, () => this.replace(threadKey(thread), []));
  }

  private replace(key: string, starts: Start[]): void {
    if (starts.length > 0) this.starts.set(key, starts);
    else this.starts.delete(key);
    if (!starts.some((start) => start.turnId === undefined)) {
      this.endedWhilePending.delete(key);
      this.provisional.delete(key);
    }
  }
}

/** What moved a landed review's Auto-fix run. */
export type ReviewAutoFixRunEvent =
  /** The send was refused before it reached the thread's queue. */
  | { kind: "sendFailed"; reason: string; at: number }
  /** The Auto-fix turn's queue entry moved, as `thread/turnQueue/updated` says. */
  | { kind: "queue"; status: string; errorMessage?: string; at: number }
  /** An agent or the operator settled a finding or resolved the review. */
  | { kind: "reviewUpdated"; at: number }
  /**
   * The owner checked the send's stack gate: `reason` while it holds the
   * send, none once admission may proceed.
   */
  | { kind: "stackHold"; reason?: string; at: number };

/**
 * A run's next state. The queue entry carries the review's id in its message
 * origin, so every step of the turn is the owner's own observation: queued or
 * held behind a running turn, started, refused or blocked at the head,
 * cancelled by the operator (no run left), and ended. Once someone settles a
 * finding or resolves the review, a failed send is old news: someone took
 * the findings on, so the failure is dropped. A run that is still going
 * settles findings itself, so it stays.
 *
 * A queued run keeps its first time. A stack hold marks the queued run with
 * its reason until the owner reports the gate open; a queue update that
 * keeps the run queued leaves the hold as it was, and leaving the queued
 * phase drops it.
 */
export function nextReviewAutoFixRun(
  current: ReviewAutoFixRun | undefined,
  event: ReviewAutoFixRunEvent,
): ReviewAutoFixRun | undefined {
  if (current?.phase === "finished") return current;
  const queuedSince = current?.phase === "queued" ? current.at : event.at;
  const running = current?.phase === "running";
  if (event.kind === "sendFailed") {
    return running ? current : { phase: "failed", at: event.at, reason: event.reason };
  }
  if (event.kind === "reviewUpdated") return current?.phase === "failed" ? undefined : current;
  if (event.kind === "stackHold") {
    if (running) return current;
    if (event.reason) return { phase: "queued", at: queuedSince, hold: event.reason };
    return current?.phase === "queued" ? { phase: "queued", at: current.at } : current;
  }
  switch (event.status) {
    case "queued":
    case "held":
      if (running) return current;
      return current?.phase === "queued" ? current : { phase: "queued", at: event.at };
    case "started":
      return running ? current : { phase: "running", at: event.at };
    case "failed":
    case "blocked":
      return { phase: "failed", at: event.at, reason: event.errorMessage ?? "The turn could not start." };
    case "cancelled":
      return undefined;
    case "terminal":
      return { phase: "finished", at: event.at };
    default:
      return current;
  }
}

/** Whether two runs show viewers the same step. */
function sameReviewAutoFixRunStep(
  a: ReviewAutoFixRun | undefined,
  b: ReviewAutoFixRun | undefined,
): boolean {
  if (a?.phase !== b?.phase) return false;
  if (a?.phase === "failed" && b?.phase === "failed") return a.reason === b.reason;
  if (a?.phase === "queued" && b?.phase === "queued") return a.hold === b.hold;
  return true;
}

/** Runs kept per thread; older ones belong to reviews long since settled. */
const RUNS_PER_THREAD = 20;

/** Each landed review's Auto-fix run, in this owner's memory. */
export class ReviewAutoFixRuns {
  private readonly runs = new Map<string, Map<string, ReviewAutoFixRun>>();

  constructor(private readonly onRunChange: (thread: ReviewAutoFixThread) => void = () => {}) {}

  record(thread: ReviewAutoFixThread, reviewId: string, event: ReviewAutoFixRunEvent): void {
    const key = threadKey(thread);
    const runs = this.runs.get(key) ?? new Map<string, ReviewAutoFixRun>();
    const current = runs.get(reviewId);
    const next = nextReviewAutoFixRun(current, event);
    // A queue position update repeats the phase; the run keeps its first time.
    if (sameReviewAutoFixRunStep(current, next)) return;
    runs.delete(reviewId);
    if (next) runs.set(reviewId, next);
    while (runs.size > RUNS_PER_THREAD) runs.delete(runs.keys().next().value!);
    if (runs.size > 0) this.runs.set(key, runs);
    else this.runs.delete(key);
    this.onRunChange(thread);
  }

  of(thread: ReviewAutoFixThread): Record<string, ReviewAutoFixRun> {
    return Object.fromEntries(this.runs.get(threadKey(thread)) ?? []);
  }
}

let listener: (thread: ReviewAutoFixThread) => void = () => {};
const notify = (thread: ReviewAutoFixThread) => listener(thread);
let arming: ReviewAutoFixArming | undefined;
let runs: ReviewAutoFixRuns | undefined;
let fixNextSteps: (thread: ReviewAutoFixThread) => Record<string, string> = () => ({});

export function getReviewAutoFixArming(): ReviewAutoFixArming {
  return arming ??= new ReviewAutoFixArming(notify);
}

export function getReviewAutoFixRuns(): ReviewAutoFixRuns {
  return runs ??= new ReviewAutoFixRuns(notify);
}

/** Where a change to a thread's Auto-fix state is announced. */
export function setReviewAutoFixListener(next: (thread: ReviewAutoFixThread) => void): void {
  listener = next;
}

/** Where the next steps waiting on a fix are read from. */
export function setReviewFixNextSteps(read: typeof fixNextSteps): void {
  fixNextSteps = read;
}

/** A thread's Auto-fix state for its viewers. */
export function readReviewAutoFixStatus(thread: ReviewAutoFixThread): ReviewAutoFixStatus {
  const nextSteps = { ...getReviewAutoFixArming().nextSteps(thread), ...fixNextSteps(thread) };
  return {
    armedTurnIds: getReviewAutoFixArming().armedTurnIds(thread),
    runs: getReviewAutoFixRuns().of(thread),
    ...(Object.keys(nextSteps).length > 0 ? { nextSteps } : {}),
  };
}

export function resetReviewAutoFixArmingForTests(): void {
  arming = undefined;
  runs = undefined;
  listener = () => {};
  fixNextSteps = () => ({});
}

/**
 * The message Auto-fix sends for a landed review, or undefined when nothing
 * in it is open. Open findings go by priority, as the card lists them.
 */
export function reviewAutoFixMessage(review: ThreadReview): {
  text: string;
  messageOrigin: AppServerThreadMessageOrigin;
} | undefined {
  if (review.status !== "open") return undefined;
  const open = orderReviewItems(review.items).filter((item) => item.status === "open");
  if (open.length === 0) return undefined;
  const title = threadReviewDisplayTitle(review);
  return {
    text: autoFixReviewFindingsPrompt(title, open, review.context),
    messageOrigin: {
      kind: "pwragent",
      reviewAutoFix: { reviewId: review.id, title, findingCount: open.length },
    },
  };
}

export type ReviewAutoFixTurnRequest = {
  backend: AppServerBackendKind;
  threadId: string;
  input: [{ type: "text"; text: string }];
  origin: "automation";
  messageOrigin: AppServerThreadMessageOrigin;
};

export type ReviewStackHoldObservation = {
  /** Subscribe before the asynchronous activity read can observe a stale repair. */
  readActivity: (threadKey: string) => void;
  /** Keep the dependency on the repair that actually blocked the review. */
  heldBy: (threadKey: string) => void;
  observeOperation?: (threadKeys: readonly string[], journalHeld: boolean) => void;
  unavailable?: () => void;
};

function scheduleStackRetry(retry: () => void): () => void {
  const timer = setTimeout(retry, 30_000);
  timer.unref();
  return () => clearTimeout(timer);
}

export type ReviewAutoFixDispatcherDeps = {
  getReview: (id: string) => ThreadReview | undefined;
  isThreadArchived: (thread: ReviewAutoFixThread) => boolean;
  readStackHold?: (review: ThreadReview, observation: ReviewStackHoldObservation) => Promise<string | undefined>;
  scheduleStackRetry?: (retry: () => void) => () => void;
  threadHasActiveTurn?: (thread: ReviewAutoFixThread) => boolean;
  suspendDispatch?: (thread: ReviewAutoFixThread) => () => void;
  submitTurn: (request: ReviewAutoFixTurnRequest) => Promise<unknown>;
  submitTurnIfIdle: (
    request: ReviewAutoFixTurnRequest & {
      canAdmit: () => Promise<boolean>;
      reviewAutoFixHandoff?: boolean;
    },
  ) => Promise<{ status: string }>;
  recordRun: (thread: ReviewAutoFixThread, reviewId: string, event: ReviewAutoFixRunEvent) => void;
  onHeld?: (thread: ReviewAutoFixThread, reason: string) => void;
  onContinuationBlocked?: (thread: ReviewAutoFixThread, reason: string, step: string) => void;
  onSendFailed?: (thread: ReviewAutoFixThread, reason: string) => void;
  now?: () => number;
};

type HandoffSuspension = {
  reviewTurnId?: string;
  reviewTurnEnded: boolean;
  release: () => void;
};

type PendingAutoFix = {
  continuation?: string;
  requestedBy: CausalMessagingContext;
  id: string;
  thread: ReviewAutoFixThread;
  forgeScopes: readonly ForgeWakeScope[];
  repairThreads: Set<string>;
  changedRepairThreads: Set<string>;
  repairBlocker?: string;
  operationThreads?: Set<string>;
  journalHeld?: boolean;
  stackUnavailable?: boolean;
  cancelStackRetry?: () => void;
  checking: boolean;
  recheck: boolean;
  hold?: string;
  handoff?: HandoffSuspension;
};

type ForgeWakeScope = {
  repository: string | undefined;
  idle: Set<PendingAutoFix>;
  reviewCount: number;
  lastWake: number;
};

function repositoryOf(prKey: unknown): string | undefined {
  if (typeof prKey !== "string") return undefined;
  return /^([^\s/#]+(?:\/[^\s/#]+){2,})#[1-9]\d*$/.exec(prKey)?.[1]?.toLowerCase();
}

function reviewRepositories(review: ThreadReview): readonly (string | undefined)[] {
  const repositories = new Set(reviewContextPullRequests(review.context)
    .map((pr) => repositoryOf(buildPullRequestStatusKey(pr))));
  return repositories.size ? [...repositories] : [undefined];
}

function addPending<Key>(index: Map<Key, Set<PendingAutoFix>>, key: Key, pending: PendingAutoFix): void {
  const existing = index.get(key);
  if (existing) existing.add(pending);
  else index.set(key, new Set([pending]));
}

function removePending<Key>(index: Map<Key, Set<PendingAutoFix>>, key: Key, pending: PendingAutoFix): void {
  const existing = index.get(key);
  if (!existing) return;
  existing.delete(pending);
  if (!existing.size) index.delete(key);
}

/** Recent ended turns remembered per thread so out-of-order review landings release handoff cleanly. */
const ENDED_TURNS_PER_THREAD = 32;
/** Recently submitted review ids remembered so duplicate landings/wakes never double-dispatch. */
const SUBMITTED_REVIEWS_CAP = 256;

/**
 * Sends Auto-fix turns for landed armed reviews, honoring stack holds without
 * dropping wakeups or losing review-to-fix precedence over queued messages.
 */
export class ReviewAutoFixDispatcher {
  private readonly pending = new Map<string, PendingAutoFix>();
  private readonly byThread = new Map<string, Set<PendingAutoFix>>();
  private readonly byRepository = new Map<string | undefined, ForgeWakeScope>();
  private readonly byRepairThread = new Map<string, Set<PendingAutoFix>>();
  private readonly endedTurnsByThread = new Map<string, Set<string>>();
  private readonly awaitingFix = new Map<string, Map<string, NextStep>>();
  private readonly submittedReviewIds = new Set<string>();
  private readonly now: () => number;
  private forgeWakeSequence = 0;
  private disposed = false;

  constructor(private readonly deps: ReviewAutoFixDispatcherDeps) {
    this.now = deps.now ?? Date.now;
  }

  onSuccessfulReview(
    review: ThreadReview, reviewTurnId: string | undefined, text: string | undefined, fix: boolean,
    requestedBy: CausalMessagingContext = {},
  ): void {
    if (this.disposed || review.couldNotRun || this.deps.isThreadArchived(review)) return;
    if (fix && reviewAutoFixMessage(review)) {
      void this.dispatch(review.id, { thread: review, reviewTurnId, continuation: text, requestedBy });
    } else if (text) {
      this.resume(review, { text, requestedBy });
    }
  }

  onFixQueue(thread: ReviewAutoFixThread, id: string, status: string, terminalStatus?: string): void {
    if (status !== "terminal" && status !== "cancelled" && status !== "failed") return;
    const step = this.takeContinuation(thread, id);
    if (!step) return;
    if (status === "terminal" && terminalStatus === "turn/completed") this.resume(thread, step);
    // Whoever cancelled the fix stopped the step with it.
    else if (status === "failed" || terminalStatus === "turn/failed") {
      this.handBack(thread, "The Auto-fix turn after the review failed, so the next step was not sent.", step.text);
    }
  }

  private takeContinuation(thread: ReviewAutoFixThread, id: string): NextStep | undefined {
    const key = threadKey(thread);
    const fixes = this.awaitingFix.get(key);
    const step = fixes?.get(id);
    if (fixes?.delete(id) && !fixes.size) this.awaitingFix.delete(key);
    return step;
  }

  /** The next step of each landed review whose fix has not ended, by review id. */
  nextSteps(thread: ReviewAutoFixThread): Record<string, string> {
    const key = threadKey(thread);
    return Object.fromEntries([
      ...[...this.byThread.get(key) ?? []].flatMap((pending) =>
        pending.continuation ? [[pending.id, pending.continuation] as const] : []),
      ...[...this.awaitingFix.get(key) ?? []].map(([id, step]) => [id, step.text] as const),
    ]);
  }

  /** The owner will not send this step, so the operator has to. */
  private handBack(thread: ReviewAutoFixThread, reason: string, step: string): void {
    if (!this.disposed && !this.deps.isThreadArchived(thread)) this.deps.onContinuationBlocked?.(thread, reason, step);
  }

  private dispatchBlocked(thread: ReviewAutoFixThread, text: string | undefined, needsFix: boolean): boolean {
    const policy = evaluateDesktopProviderAutomationPolicy({
      provider: thread.backend, callerOrigin: "automation",
    });
    if (policy.decision !== "require_human_dispatch") return false;
    if (!text) return true;
    this.handBack(thread, needsFix
      ? "This provider needs you to send each turn. Fix the review's findings first, then send the next step."
      : "This provider needs you to send each turn.", text);
    return true;
  }

  private resume(thread: ReviewAutoFixThread, { text, requestedBy }: NextStep): void {
    if (this.disposed || this.deps.isThreadArchived(thread)) return;
    if (this.dispatchBlocked(thread, text, false)) return;
    // Ordinary queued automation, with no Auto-fix origin to re-trigger this handoff.
    void this.deps.submitTurn({
      backend: thread.backend, threadId: thread.threadId,
      origin: "automation", messageOrigin: { kind: "pwragent", ...requestedBy },
      input: [{ type: "text", text }],
    }).catch((error) => {
      this.deps.onSendFailed?.(thread, String(error));
      this.handBack(thread, "The next step after the review could not start.", text);
    });
  }

  onReviewLanded(
    id: string, thread: ReviewAutoFixThread, reviewTurnId: string | undefined, requestedBy: CausalMessagingContext = {},
  ): void {
    if (this.disposed) return;
    void this.dispatch(id, { thread, reviewTurnId, requestedBy });
  }

  onTurnEnded(thread: ReviewAutoFixThread, endedTurnIds: ReadonlySet<string>): void {
    if (this.disposed) return;
    const key = threadKey(thread);
    if (endedTurnIds.size > 0) {
      const remembered = this.endedTurnsByThread.get(key) ?? new Set<string>();
      for (const turnId of endedTurnIds) {
        remembered.delete(turnId);
        remembered.add(turnId);
      }
      while (remembered.size > ENDED_TURNS_PER_THREAD) {
        remembered.delete(remembered.values().next().value!);
      }
      this.endedTurnsByThread.set(key, remembered);
    }
    for (const { handoff } of this.byThread.get(key) ?? []) {
      if (handoff && (!handoff.reviewTurnId || endedTurnIds.has(handoff.reviewTurnId))) {
        handoff.reviewTurnEnded = true;
      }
    }
    this.onThreadAvailable(thread);
  }

  onThreadAvailable(thread: ReviewAutoFixThread): void {
    if (this.disposed) return;
    const key = buildThreadIdentityKey(thread.backend, thread.threadId);
    const own = this.byThread.get(threadKey(thread));
    this.wakePending(own ?? []);
    for (const pending of [...this.byRepairThread.get(key) ?? []]) {
      if (own?.has(pending) || !this.isCurrent(pending)) continue;
      if (pending.checking) pending.changedRepairThreads.add(key);
      else void this.dispatch(pending.id);
    }
  }

  wake(thread?: ReviewAutoFixThread): void {
    if (this.disposed) return;
    this.wakePending(thread ? this.byThread.get(threadKey(thread)) ?? [] : this.pending.values());
  }

  wakeForStackOperation(thread: ReviewAutoFixThread): void {
    if (this.disposed) return;
    const key = buildThreadIdentityKey(thread.backend, thread.threadId);
    this.wakePending([...this.pending.values()].filter((pending) => pending.checking
      || pending.journalHeld || pending.stackUnavailable || pending.operationThreads?.has(key)
      || (pending.thread.backend === thread.backend && pending.thread.threadId === thread.threadId)));
  }

  wakeForPullRequest(prKey: unknown, aliases: readonly string[] = []): void {
    if (this.disposed) return;
    const repository = repositoryOf(prKey);
    if (!repository) {
      this.wake();
      return;
    }
    // A different PR in this repository may be a lower stack layer, including
    // a layer discovered by this very observation. Its thread/backend may differ.
    // Reviews without captured PR context can be affected by any observation.
    const sequence = ++this.forgeWakeSequence;
    const affected = new Set<PendingAutoFix>();
    for (const key of new Set([undefined, repository, ...aliases.map(repositoryOf)])) {
      const scope = this.byRepository.get(key);
      if (!scope) continue;
      // In-flight checks compare against this sequence when they return.
      scope.lastWake = sequence;
      for (const pending of scope.idle) affected.add(pending);
    }
    this.wakePending(affected);
  }

  private wakePending(reviews: Iterable<PendingAutoFix>): void {
    if (this.disposed) return;
    for (const pending of [...reviews]) {
      if (this.isCurrent(pending)) void this.dispatch(pending.id);
    }
  }

  onThreadArchived(thread: ReviewAutoFixThread): void {
    if (this.disposed) return;
    const key = threadKey(thread);
    this.endedTurnsByThread.delete(key);
    this.awaitingFix.delete(key);
    for (const pending of [...this.byThread.get(key) ?? []]) {
      pending.continuation = undefined;
      if (this.isCurrent(pending)) this.cancelReview(pending);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.endedTurnsByThread.clear();
    this.submittedReviewIds.clear();
    this.awaitingFix.clear();
    for (const pending of [...this.pending.values()]) this.forget(pending);
  }

  private rememberSubmitted(id: string): void {
    this.submittedReviewIds.delete(id);
    this.submittedReviewIds.add(id);
    while (this.submittedReviewIds.size > SUBMITTED_REVIEWS_CAP) {
      this.submittedReviewIds.delete(this.submittedReviewIds.values().next().value!);
    }
  }

  private isCurrent(pending: PendingAutoFix): boolean {
    return this.pending.get(pending.id) === pending;
  }

  private track(review: ThreadReview, requestedBy: CausalMessagingContext): PendingAutoFix {
    const { id, backend, threadId } = review;
    const thread = { backend, threadId };
    const pending: PendingAutoFix = {
      id, thread, requestedBy, forgeScopes: reviewRepositories(review).map((repository) => this.joinForgeScope(repository)),
      repairThreads: new Set(), changedRepairThreads: new Set(),
      checking: false, recheck: false,
    };
    this.pending.set(id, pending);
    addPending(this.byThread, threadKey(thread), pending);
    return pending;
  }

  private joinForgeScope(repository: string | undefined): ForgeWakeScope {
    let scope = this.byRepository.get(repository);
    if (!scope) {
      scope = { repository, idle: new Set(), reviewCount: 0, lastWake: 0 };
      this.byRepository.set(repository, scope);
    }
    scope.reviewCount++;
    return scope;
  }

  private forget(pending: PendingAutoFix): void {
    const cancelRetry = pending.cancelStackRetry;
    pending.cancelStackRetry = undefined;
    cancelRetry?.();
    this.pending.delete(pending.id);
    removePending(this.byThread, threadKey(pending.thread), pending);
    for (const scope of pending.forgeScopes) {
      scope.idle.delete(pending);
      if (--scope.reviewCount === 0) this.byRepository.delete(scope.repository);
    }
    for (const thread of pending.repairThreads) removePending(this.byRepairThread, thread, pending);
    this.releaseHandoffSuspension(pending);
  }

  private cancelReview(pending: PendingAutoFix): void {
    this.forget(pending);
    if (this.disposed) return;
    if (pending.continuation) {
      this.handBack(pending.thread, "The review's findings were settled before Auto-fix ran, so the next step was not sent.",
        pending.continuation);
    }
    this.deps.recordRun(pending.thread, pending.id, { kind: "queue", status: "cancelled", at: this.now() });
  }

  private releaseHandoffSuspension(pending: PendingAutoFix): void {
    const { handoff } = pending;
    pending.handoff = undefined;
    handoff?.release();
  }

  private claimHandoffSuspension(
    pending: PendingAutoFix,
    thread: ReviewAutoFixThread,
    reviewTurnId: string | undefined,
  ): void {
    if (this.disposed || !this.deps.readStackHold || !this.deps.suspendDispatch) return;
    const key = threadKey(thread);
    for (const other of [...this.byThread.get(key) ?? []]) {
      this.releaseHandoffSuspension(other);
    }
    if (this.disposed || !this.isCurrent(pending)) return;
    const release = this.deps.suspendDispatch(thread);
    if (!this.disposed && this.isCurrent(pending)) {
      const reviewTurnEnded = reviewTurnId !== undefined
        && (this.endedTurnsByThread.get(key)?.has(reviewTurnId) ?? false);
      pending.handoff = { reviewTurnId, reviewTurnEnded, release };
    } else {
      release();
    }
  }

  async dispatch(id: string, landed?: {
    thread: ReviewAutoFixThread; reviewTurnId?: string; continuation?: string; requestedBy?: CausalMessagingContext;
  }): Promise<void> {
    if (this.disposed || this.submittedReviewIds.has(id)) return;
    const existing = this.pending.get(id);
    if (existing?.checking) {
      existing.recheck = true;
      return;
    }
    let pending = existing;
    try {
      let review = this.deps.getReview(id);
      if (!review) {
        if (pending) this.forget(pending);
        return;
      }
      pending ??= this.track(review, landed?.requestedBy ?? {});
      pending.continuation ??= landed?.continuation;
      pending.cancelStackRetry?.();
      pending.cancelStackRetry = undefined;
      pending.checking = true;
      for (const scope of pending.forgeScopes) scope.idle.delete(pending);
      if (landed) this.claimHandoffSuspension(pending, landed.thread, landed.reviewTurnId);
      while (this.isCurrent(pending)) {
        pending.recheck = false;
        const forgeSnapshot = this.forgeWakeSequence;
        await this.checkReview(pending, review, forgeSnapshot);
        if (!this.isCurrent(pending) || !pending.hold || !this.needsRecheck(pending, forgeSnapshot)) return;
        review = this.deps.getReview(id);
        if (!review) {
          this.forget(pending);
          return;
        }
      }
    } catch (error) {
      if (this.disposed || (pending && !this.isCurrent(pending))) return;
      if (pending) {
        this.takeContinuation(pending.thread, id);
        this.forget(pending);
      }
      const reason = error instanceof Error ? error.message : String(error);
      const review = this.deps.getReview(id);
      if (!review) return;
      if (pending?.continuation) {
        this.handBack(review, "Auto-fix could not start. Settle the review's findings first, then send the next step.",
          pending.continuation);
      }
      this.deps.onSendFailed?.(review, reason);
      this.deps.recordRun(review, id, { kind: "sendFailed", reason, at: this.now() });
    } finally {
      if (!this.disposed && pending && this.isCurrent(pending)) {
        pending.checking = false;
        pending.recheck = false;
        for (const scope of pending.forgeScopes) scope.idle.add(pending);
        if (pending.hold && pending.stackUnavailable) {
          const retry = this.deps.scheduleStackRetry ?? scheduleStackRetry;
          const held = pending;
          held.cancelStackRetry = retry(() => {
            if (!this.disposed && this.isCurrent(held)) void this.dispatch(held.id);
          });
        }
      }
    }
  }

  private needsRecheck(pending: PendingAutoFix, forgeSnapshot: number): boolean {
    return pending.recheck
      || (pending.repairBlocker !== undefined && pending.changedRepairThreads.has(pending.repairBlocker))
      || pending.forgeScopes.some((scope) => scope.lastWake > forgeSnapshot);
  }

  private observeStackHold(pending: PendingAutoFix) {
    pending.changedRepairThreads.clear();
    let blocker: string | undefined;
    let unavailable = false;
    let journalHeld = false;
    const operationThreads = new Set<string>();
    const observe = (key: string) => {
      if (!this.isCurrent(pending) || pending.repairThreads.has(key)) return;
      pending.repairThreads.add(key);
      addPending(this.byRepairThread, key, pending);
    };
    return {
      readActivity: observe,
      heldBy: (key) => { blocker = key; observe(key); },
      observeOperation: (keys, journal) => {
        for (const key of keys) operationThreads.add(key);
        journalHeld ||= journal;
      },
      unavailable: () => { unavailable = true; },
      finish: (hold: string | undefined) => {
        if (!this.isCurrent(pending)) return;
        pending.operationThreads = operationThreads;
        pending.journalHeld = journalHeld;
        pending.stackUnavailable = unavailable;
        pending.repairBlocker = hold ? blocker : undefined;
        for (const key of pending.repairThreads) {
          if (key === pending.repairBlocker) continue;
          removePending(this.byRepairThread, key, pending);
          pending.repairThreads.delete(key);
        }
      },
    } satisfies ReviewStackHoldObservation & { finish: (hold: string | undefined) => void };
  }

  private async checkReview(pending: PendingAutoFix, review: ThreadReview, forgeSnapshot: number): Promise<void> {
    const { id } = pending;
    if (!reviewAutoFixMessage(review) || this.deps.isThreadArchived(review)) {
      this.cancelReview(pending);
      return;
    }
    if (this.deps.readStackHold) {
      this.deps.recordRun(review, id, { kind: "queue", status: "held", at: this.now() });
    }
    const observation = this.observeStackHold(pending);
    const hold = await this.deps.readStackHold?.(review, observation);
    observation.finish(hold);
    if (!this.isCurrent(pending)) return;
    const current = this.deps.getReview(id);
    const latest = current && reviewAutoFixMessage(current);
    if (!current || !latest || this.deps.isThreadArchived(current)) {
      this.cancelReview(pending);
      return;
    }
    if (this.dispatchBlocked(current, pending.continuation, true)) {
      pending.continuation = undefined;
      this.cancelReview(pending);
      return;
    }
    if (hold) {
      // The card names the stack hold until admission decides otherwise.
      this.deps.recordRun(current, id, { kind: "stackHold", reason: hold, at: this.now() });
      if (pending.hold !== hold) this.deps.onHeld?.(current, hold);
      pending.hold = hold;
      // Do not freeze queued user messages while a stack hold is active.
      this.releaseHandoffSuspension(pending);
      return;
    }
    pending.hold = undefined;
    const request: ReviewAutoFixTurnRequest = {
      backend: current.backend,
      threadId: current.threadId,
      input: [{ type: "text", text: latest.text }],
      origin: "automation",
      messageOrigin: { ...latest.messageOrigin, ...pending.requestedBy },
    };
    // The queue may publish a terminal before submission returns.
    if (pending.continuation) {
      const key = threadKey(pending.thread);
      const fixes = this.awaitingFix.get(key) ?? new Map<string, NextStep>();
      fixes.set(id, { text: pending.continuation, requestedBy: pending.requestedBy });
      this.awaitingFix.set(key, fixes);
    }
    if (this.deps.readStackHold) {
      // Keep ownership until admission. A queued start could otherwise
      // outlive the observation that cleared the gate.
      let admissionHold: string | undefined;
      const result = await this.deps.submitTurnIfIdle({
        ...request,
        canAdmit: async () => {
          if (this.disposed || !this.isCurrent(pending)) return false;
          const observation = this.observeStackHold(pending);
          admissionHold = await this.deps.readStackHold?.(current, observation);
          observation.finish(admissionHold);
          return !this.disposed && this.isCurrent(pending) && !admissionHold;
        },
        ...(pending.handoff ? { reviewAutoFixHandoff: true } : {}),
      });
      if (this.disposed || !this.isCurrent(pending)) return;
      if (result.status === "busy") {
        this.takeContinuation(pending.thread, id);
        this.recordBusy(pending, admissionHold, forgeSnapshot);
        return;
      }
      this.rememberSubmitted(id);
      this.deps.recordRun(current, id, { kind: "stackHold", at: this.now() });
    } else {
      await this.deps.submitTurn(request);
      if (this.disposed || !this.isCurrent(pending)) return;
      this.rememberSubmitted(id);
    }
    if (this.isCurrent(pending)) this.forget(pending);
  }

  private recordBusy(pending: PendingAutoFix, admissionHold: string | undefined, forgeSnapshot: number): void {
    const { id, handoff } = pending;
    const afterBusy = this.deps.getReview(id);
    if (!afterBusy || !reviewAutoFixMessage(afterBusy) || this.deps.isThreadArchived(afterBusy)) {
      this.cancelReview(pending);
      return;
    }
    // Record the gate once admission answers, so a hold that closes
    // again at admission does not flash the current-turn wording.
    this.deps.recordRun(afterBusy, id, {
      kind: "stackHold",
      ...(admissionHold ? { reason: admissionHold } : {}),
      at: this.now(),
    });
    pending.hold = admissionHold ?? "Waiting for turn admission";
    const reviewTurnStillActive = handoff !== undefined
      && !handoff.reviewTurnEnded
      && (this.deps.threadHasActiveTurn?.(afterBusy) ?? true);
    if (handoff && !reviewTurnStillActive && !this.needsRecheck(pending, forgeSnapshot)) {
      this.releaseHandoffSuspension(pending);
    }
  }
}
