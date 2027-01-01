import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type {
  ReviewAutoFixRun,
  ReviewAutoFixStatus,
  ThreadReview,
  ThreadReviewIdentity,
  ThreadReviewItem,
  ThreadReviewResolution,
  UpdateThreadReviewRequest,
} from "@pwragent/shared/contracts/thread-reviews";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { reviewCouldNotRunReasonLabel } from "@pwragent/shared/review-output";
import { BanIcon, CheckIcon, ChevronDownIcon, ChevronUpIcon, ClockIcon, ReviewIcon, TodoIcon } from "../../icons";
import { PendingSpinner } from "../../components/PendingSpinner";
import { useDesktopApi, type DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { ipcErrorMessage } from "../../lib/open-path-failure";

const pendingReads = new WeakMap<DesktopApi, Map<string, Promise<unknown>>>();

/**
 * The transcript entry a review was imported from. Native, managed, and
 * Claude Code reviews are keyed by their review entry; one an agent recorded
 * with `record_review` is keyed by an outside artifact and has no entry. A
 * record from before origins were kept could be either, so it has none: a
 * key that names no entry would page the transcript's whole history.
 */
export function reviewTranscriptEntryId(review: Pick<ThreadReview, "origin" | "sourceKey">): string | undefined {
  return review.origin === "automatic" ? review.sourceKey : undefined;
}

/** The review entry a review to-do card stands for, read from its owner. */
export async function readReviewTranscriptEntryId(
  api: DesktopApi | undefined,
  todo: ThreadTodo,
): Promise<string | undefined> {
  if (!todo.reviewId || !api?.listThreadReviews) return undefined;
  const instanceId = todo.federationTarget?.instanceId ?? readRendererFederationTarget()?.instanceId;
  const reviews = await readReviews(api, {
    backend: todo.backend,
    threadId: todo.threadId,
    ...(instanceId ? { federationTarget: { scope: "remote", instanceId } } : {}),
  });
  const review = reviews.find((entry) => entry.id === todo.reviewId);
  return review ? reviewTranscriptEntryId(review) : undefined;
}

/**
 * One read per thread at a time, shared by every surface that asks, such as
 * the transcript and its To-do card. `round` names what prompted the read: a
 * change event's time keeps a read that started before the change from
 * answering for it.
 */
function sharedRead<T>(
  api: DesktopApi,
  kind: string,
  identity: ThreadReviewIdentity,
  read: () => Promise<T>,
  round?: number,
): Promise<T> {
  let pending = pendingReads.get(api);
  if (!pending) {
    pending = new Map();
    pendingReads.set(api, pending);
  }
  const key = JSON.stringify([kind, identity.federationTarget?.instanceId, identity.backend, identity.threadId, round]);
  const current = pending.get(key);
  if (current) return current as Promise<T>;
  const request = read().finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

/** The transcript and its To-do card share one read when the same event arrives. */
function readReviews(api: DesktopApi, identity: ThreadReviewIdentity): Promise<ThreadReview[]> {
  return sharedRead(api, "reviews", identity, () => api.listThreadReviews!({ ...identity, status: "all" })
    .then((response) => response.reviews));
}

/**
 * The thread's Auto-fix state from its owner. An owner that predates it does
 * not answer, which reads as no state at all.
 */
function readAutoFix(
  api: DesktopApi,
  identity: ThreadReviewIdentity,
  round: number | undefined,
): Promise<ReviewAutoFixStatus | undefined> {
  return sharedRead(api, "auto-fix", identity, () => api.readReviewAutoFix!(identity)
    .then((response) => response.status)
    .catch(() => undefined), round);
}

/**
 * A thread's Auto-fix state, read from the thread's owner and re-read on its
 * to-do change event: which running reviews are armed, and what each landed
 * review's Auto-fix turn is doing. `disarm` is Don't auto-fix.
 */
export function useReviewAutoFix(identity: ThreadReviewIdentity | undefined) {
  const api = useDesktopApi();
  const instanceId = identity?.federationTarget?.instanceId ?? readRendererFederationTarget()?.instanceId;
  const backend = identity?.backend;
  const threadId = identity?.threadId;
  const [status, setStatus] = useState<ReviewAutoFixStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    setStatus(undefined);
    setError(undefined);
    if (!backend || !threadId || !api?.readReviewAutoFix) return;
    let cancelled = false;
    const target = instanceId ? { federationTarget: { scope: "remote" as const, instanceId } } : {};
    let latest = 0;
    const reload = (round?: number) => {
      const read = ++latest;
      void readAutoFix(api, { backend, threadId, ...target }, round).then((next) => {
        // An earlier read can answer after a later one; keep the later one.
        if (!cancelled && read === latest) setStatus(next);
      });
    };
    reload();
    const unsubscribe = api.onThreadTodosChanged?.((event) => {
      if (event.federationTarget?.instanceId !== instanceId && event.backend !== undefined) return;
      if (event.backend === undefined || (event.backend === backend && event.threadId === threadId)) reload(event.at);
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [api, backend, threadId, instanceId]);
  const disarm = useCallback(async (turnId: string) => {
    if (!backend || !threadId || !api?.disarmReviewAutoFix) return;
    setBusy(true);
    setError(undefined);
    try {
      const displayedStep = status?.nextSteps?.[turnId];
      const response = await api.disarmReviewAutoFix({ backend, threadId, turnId,
        ...(displayedStep && { displayedStep }),
        ...(instanceId ? { federationTarget: { scope: "remote", instanceId } } : {}),
      });
      setStatus(response.status);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [api, backend, threadId, instanceId, status]);
  return { status, disarm, busy, error };
}

export type ReviewUpdate = (request: Omit<UpdateThreadReviewRequest, "id">) => Promise<void>;

export function useTrackedReview(
  identity: ThreadReviewIdentity | undefined,
  target: { id?: string; sourceKey?: string },
) {
  const desktopApi = useDesktopApi();
  const api = desktopApi;
  const instanceId = identity?.federationTarget?.instanceId ?? readRendererFederationTarget()?.instanceId;
  const [review, setReview] = useState<ThreadReview>();
  const [readError, setReadError] = useState<string>();
  const [updateError, setUpdateError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const backend = identity?.backend;
  const threadId = identity?.threadId;
  const { id, sourceKey } = target;
  useEffect(() => {
    generation.current++;
    setReview(undefined);
    setReadError(undefined);
    setUpdateError(undefined);
    setBusy(false);
    if (!backend || !threadId || !api?.listThreadReviews) return;
    let cancelled = false;
    let loading = false;
    let queued = false;
    const reload = async (): Promise<void> => {
      if (loading) {
        queued = true;
        return;
      }
      loading = true;
      try {
        do {
          queued = false;
          try {
            const reviews = await readReviews(api, { backend, threadId,
              ...(instanceId ? { federationTarget: { scope: "remote", instanceId } } : {}),
            });
            // A queued refresh supersedes the in-flight result.
            if (!cancelled && !queued) {
              setReview(reviews.find((entry) => id ? entry.id === id : entry.sourceKey === sourceKey));
              setReadError(undefined);
            }
          } catch (error) {
            if (!cancelled && !queued) setReadError(ipcErrorMessage(error));
          }
        } while (queued && !cancelled);
      } finally {
        loading = false;
      }
    };
    void reload();
    const unsubscribe = api.onThreadTodosChanged?.((event) => {
      if (event.federationTarget?.instanceId !== instanceId && event.backend !== undefined) return;
      if (event.backend === undefined || (event.backend === backend && event.threadId === threadId)) void reload();
    });
    return () => {
      generation.current++;
      cancelled = true;
      unsubscribe?.();
    };
  }, [api, backend, threadId, instanceId, id, sourceKey]);
  const update = useCallback<ReviewUpdate>(async (request) => {
    if (!review || !api?.updateThreadReview) return;
    const startedGeneration = generation.current;
    setBusy(true);
    setUpdateError(undefined);
    try {
      const response = await api.updateThreadReview({ id: review.id, ...request,
        ...(instanceId ? { federationTarget: { scope: "remote", instanceId } } : {}),
      });
      if (generation.current === startedGeneration) {
        setReview(response.review);
        setReadError(undefined);
      }
    } catch (error) {
      if (generation.current === startedGeneration) setUpdateError(ipcErrorMessage(error));
    } finally {
      if (generation.current === startedGeneration) setBusy(false);
    }
  }, [api, review, instanceId]);
  return { review, update, busy, error: updateError ?? readError };
}

/**
 * What a settled finding reads, in the words the agent tools use: one table
 * for the transcript and the To-do card. A finding of a dismissed review
 * reads Dismissed, the review's own outcome.
 */
const SETTLED_FINDING_LABELS = {
  addressed: { label: "Addressed", Icon: CheckIcon },
  declined: { label: "Declined", Icon: BanIcon },
  deferred: { label: "Deferred", Icon: TodoIcon },
  dismissed: { label: "Dismissed", Icon: BanIcon },
} as const;

export type SettledFindingStatus = keyof typeof SETTLED_FINDING_LABELS;

/**
 * A settled finding's label. A status this build does not know, from a newer
 * peer, still reads as settled rather than failing the render.
 */
function settledFindingLabel(status: string) {
  return Object.hasOwn(SETTLED_FINDING_LABELS, status)
    ? SETTLED_FINDING_LABELS[status as SettledFindingStatus]
    : { label: "Settled", Icon: CheckIcon };
}

/** A settled finding's status as labelled, or undefined while it is open. */
export function settledFindingStatus(review: ThreadReview, item: ThreadReviewItem): string | undefined {
  if (review.status === "dismissed") return "dismissed";
  return item.status === "open" ? undefined : item.status;
}

/** A settled finding's glyph and label. */
export function SettledFindingLabel(props: { status: string; size: number }) {
  const { label, Icon } = settledFindingLabel(props.status);
  return <><Icon size={props.size} />{label}</>;
}

export { orderReviewItems } from "../../../../shared/review-fix-prompts";

export function openReviewItems(review: ThreadReview): ThreadReviewItem[] {
  return review.items.filter((item) => item.status === "open");
}

const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/**
 * Names the evidence a resolution links to. A commit or pull request reads as
 * one; anything else as its host, with the whole URL in the tooltip.
 */
export function formatEvidenceLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const commit = /\/commit\/([0-9a-f]{7,40})\b/i.exec(parsed.pathname);
    if (commit) return `Commit ${commit[1]!.slice(0, 7)}`;
    const pull = /\/(?:pull|merge_requests)\/(\d+)\b/.exec(parsed.pathname);
    if (pull) return `PR #${pull[1]}`;
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return "Link";
  }
}

/**
 * Who settled it, then the documented reason. An operator's own click carries
 * a stock note that only restates the outcome, so it is left out.
 */
function describeResolution(outcome: string, resolution: ThreadReviewResolution): string {
  switch (resolution.actor) {
    case "user":
      return `${outcome} by you`;
    case "agent":
      return `${outcome} by the agent · ${resolution.note}`;
    case "system":
      return resolution.note;
  }
}

function ResolutionDetails(props: { outcome: string; resolution: ThreadReviewResolution }) {
  const { resolution } = props;
  return (
    <>
      <span className="review-status__note">{describeResolution(props.outcome, resolution)}</span>
      {resolution.todo ? (
        <span className="review-status__todo" title={resolution.todo.title}>
          <TodoIcon size={12} />
          <span className="review-status__todo-title">{resolution.todo.title}</span>
        </span>
      ) : null}
      {resolution.url ? (
        <a
          className="review-status__link"
          href={resolution.url}
          target="_blank"
          rel="noopener noreferrer"
          title={resolution.url}
        >
          {formatEvidenceLabel(resolution.url)}
        </a>
      ) : null}
      <time className="review-status__time" dateTime={new Date(resolution.at).toISOString()}>
        {timeFormat.format(resolution.at)}
      </time>
    </>
  );
}

/** The whole review's standing, under the transcript card's verdict. */
export function ReviewStatusRow(props: {
  review: ThreadReview;
  busy: boolean;
  update: ReviewUpdate;
  /** Opens a new review of the same target; offered when the review never ran. */
  onRunAgain?: () => void;
}) {
  const { review, busy, update, onRunAgain } = props;
  const open = openReviewItems(review).length;
  const total = review.items.length;
  // A review that never ran has nothing to mark handled: run it or drop it.
  if (review.status === "open" && review.couldNotRun) {
    return (
      <div className="review-status" data-status="could-not-run">
        <span className="review-status__state" data-status="could-not-run">
          <span className="review-status__dot" aria-hidden="true" />
          Review could not run
          <span className="review-status__reason">· {reviewCouldNotRunReasonLabel(review.couldNotRun.reason)}</span>
        </span>
        <span className="review-status__note">{review.couldNotRun.explanation}</span>
        <div className="review-status__actions">
          <button
            type="button"
            className="button review-status__button review-status__button--quiet"
            disabled={busy}
            onClick={() => void update({ status: "dismissed" })}
          >
            Dismiss
          </button>
          {onRunAgain ? (
            <button
              type="button"
              className="button button--secondary review-status__button"
              disabled={busy}
              onClick={onRunAgain}
            >
              <ReviewIcon size={12} />
              Run again
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  if (review.status === "open") {
    return (
      <div className="review-status" data-status="open">
        <span className="review-status__state" data-status="open">
          <span className="review-status__dot" aria-hidden="true" />
          {open > 0
            ? `${open} of ${total} ${total === 1 ? "finding" : "findings"} open`
            : "Waiting for resolution"}
        </span>
        <span className="review-status__note">
          {open > 0
            ? "Tracked in To-dos until each finding is addressed, declined, or deferred."
            : "No findings left open. Mark it handled once you are done with it."}
        </span>
        <div className="review-status__actions">
          <button
            type="button"
            className="button review-status__button review-status__button--quiet"
            disabled={busy}
            onClick={() => void update({ status: "dismissed" })}
          >
            Dismiss review
          </button>
          {open === 0 ? (
            <button
              type="button"
              className="button button--secondary review-status__button"
              disabled={busy}
              onClick={() => void update({ status: "handled" })}
            >
              <CheckIcon size={12} />
              Mark handled
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  const dismissed = review.status === "dismissed";
  // A handled review reopens through its findings; only one with none to
  // reopen, or a dismissed one, offers the whole review.
  const reopenable = dismissed || total === 0;
  return (
    <div className="review-status" data-status={review.status}>
      <span className="review-status__state" data-status={review.status}>
        {dismissed ? <BanIcon size={12} /> : <CheckIcon size={12} />}
        {dismissed ? "Dismissed" : "Handled"}
      </span>
      {review.resolution ? (
        <ResolutionDetails outcome={dismissed ? "Dismissed" : "Handled"} resolution={review.resolution} />
      ) : null}
      {reopenable ? (
        <div className="review-status__actions">
          <button
            type="button"
            className="button review-status__button review-status__button--quiet"
            disabled={busy}
            onClick={() => void update({ status: "open" })}
          >
            Reopen review
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * What a running review leads to: Auto-fix, the operator's next step, or
 * both. The button stops all of it, for this review only.
 */
export function ReviewAutoFixArmedRow(props: {
  autoFix: boolean;
  nextStep?: string;
  busy: boolean;
  error?: string;
  onDisarm: () => void;
}) {
  const { autoFix, nextStep } = props;
  return (
    <>
      <div className="review-status" data-status="armed">
        <span className="review-status__state" data-status="armed">
          <PendingSpinner pairing="paired" size="sm" />
          {autoFix ? "Auto-fix armed" : "Next step armed"}
        </span>
        {autoFix ? (
          <span className="review-status__note">
            This thread's agent settles the findings when the review ends.
          </span>
        ) : null}
        <div className="review-status__actions">
          <button
            type="button"
            className="button review-status__button review-status__button--quiet"
            disabled={props.busy}
            onClick={props.onDisarm}
          >
            {!autoFix ? "Cancel next step" : nextStep ? "Don't fix or continue" : "Don't auto-fix"}
          </button>
        </div>
        {nextStep ? (
          <ReviewNextStep label={autoFix ? "Then:" : "When the review ends:"} text={nextStep} />
        ) : null}
      </div>
      {props.error ? <p className="review-status__error" role="alert">{props.error}</p> : null}
    </>
  );
}

/**
 * The instruction that follows a review. It is a whole prompt, often a page
 * long, so it never shares a line with a status: it rests at two lines, and
 * opens into a box that scrolls inside its own cap. The findings and the
 * controls below it stay in reach either way.
 */
function ReviewNextStep(props: { label: string; text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [cut, setCut] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const revealToggleRef = useRef(false);
  const textId = useId();

  // Measured, not guessed from the length: the clamp cuts at the width, which
  // the rail, the transcript corner and the transcript each set differently.
  useLayoutEffect(() => {
    const text = textRef.current;
    if (expanded || !text) return;
    // A box closed mid-scroll keeps its offset, and would rest on a middle line.
    text.scrollTop = 0;
    const measure = () => setCut(text.scrollHeight > text.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [expanded, props.label, props.text]);

  // A keyboard user's focus stays on the toggle, which opening moves down.
  useLayoutEffect(() => {
    if (!revealToggleRef.current) return;
    revealToggleRef.current = false;
    toggleRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [expanded]);

  return (
    <div className="review-next-step">
      <p
        ref={textRef}
        id={textId}
        className={`review-next-step__text${expanded ? " is-expanded" : ""}`}
        {...(expanded ? { role: "region", "aria-label": "Next step", tabIndex: 0 } : {})}
      >
        <strong>{props.label}</strong> {props.text}
      </p>
      {cut || expanded ? (
        <button
          type="button"
          className="thread-todo-card__more"
          ref={toggleRef}
          aria-expanded={expanded}
          aria-controls={textId}
          aria-label={expanded ? "Show less of the next step" : "Show more of the next step"}
          onClick={(event) => {
            // Enter and Space dispatch a click with no pointer presses.
            revealToggleRef.current = event.detail === 0;
            setExpanded((current) => !current);
          }}
        >
          {expanded ? <ChevronUpIcon size={11} /> : <ChevronDownIcon size={11} />}
          {expanded ? "Show less" : "Show more"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The review card's line for its Auto-fix turn: held by the owner for a
 * stated reason such as a lower stack layer, queued behind a running turn,
 * running, finished with findings still open, or refused before it
 * started. Nothing once a finished run left nothing open.
 */
export function ReviewAutoFixLine(props: { run: ReviewAutoFixRun | undefined; openCount: number; nextStep?: string }) {
  const { run } = props;
  if (!run) return null;
  if (run.phase === "running" || run.phase === "queued") {
    const held = run.phase === "queued" && run.hold;
    return (
      <>
        <p className="review-todo__auto" data-phase={run.phase} data-held={held ? "" : undefined}>
          {run.phase === "running" ? <PendingSpinner pairing="paired" size="sm" /> : <ClockIcon size={12} />}
          {run.phase === "running"
            ? <span><strong>Auto-fixing</strong> · started when the review finished</span>
            : held
              ? <span><strong>Auto-fix waiting</strong> · {held}</span>
              : <span><strong>Auto-fix queued</strong> · sends when the current turn ends</span>}
        </p>
        {props.nextStep ? <ReviewNextStep label="Then:" text={props.nextStep} /> : null}
      </>
    );
  }
  if (run.phase === "failed") {
    return (
      <p className="review-todo__auto" data-phase="failed">
        <BanIcon size={12} />
        <span><strong>Auto-fix could not start:</strong> {run.reason}</span>
      </p>
    );
  }
  if (props.openCount === 0) return null;
  return (
    <p className="review-todo__auto" data-phase="finished">
      <TodoIcon size={12} />
      <span><strong>Auto-fix left {props.openCount} open</strong></span>
    </p>
  );
}

/** A settled finding's label in its head; a whole-review dismissal labels every finding. */
export function ReviewFindingState(props: { review: ThreadReview; item: ThreadReviewItem }) {
  const status = settledFindingStatus(props.review, props.item);
  if (!status) return null;
  return (
    <span className="review-finding-state" data-status={status}>
      <SettledFindingLabel status={status} size={12} />
    </span>
  );
}

/**
 * The transcript's per-finding controls carry only state from the record.
 * `title` is the finding's title as the transcript renders it, so the
 * accessible names match the text on screen rather than the stored excerpt.
 */
type TranscriptFindingControlsProps = {
  review: ThreadReview;
  item: ThreadReviewItem;
  title: string;
  busy: boolean;
  update: ReviewUpdate;
};

/** The two ways to settle an open finding, beside its location. */
export function ReviewFindingActions(props: TranscriptFindingControlsProps) {
  const { review, item, title, busy, update } = props;
  if (review.status === "dismissed" || item.status !== "open") return null;
  return (
    <div className="review-status__actions">
      <button
        type="button"
        className="button review-status__button review-status__button--quiet"
        aria-label={`Decline finding: ${title}`}
        disabled={busy}
        onClick={() => void update({ itemId: item.id, status: "declined" })}
      >
        Decline
      </button>
      <button
        type="button"
        className="button button--secondary review-status__button"
        aria-label={`Mark addressed: ${title}`}
        disabled={busy}
        onClick={() => void update({ itemId: item.id, status: "addressed" })}
      >
        <CheckIcon size={12} />
        Mark addressed
      </button>
    </div>
  );
}

/** How a settled finding was settled: who, why, the evidence, and when. */
export function ReviewFindingResolution(props: TranscriptFindingControlsProps) {
  const { review, item, title, busy, update } = props;
  if (review.status === "dismissed" || item.status === "open" || !item.resolution) return null;
  return (
    <div className="review-status" data-status={item.status}>
      <ResolutionDetails
        outcome={settledFindingLabel(item.status).label}
        resolution={item.resolution}
      />
      <div className="review-status__actions">
        <button
          type="button"
          className="button review-status__button review-status__button--quiet"
          aria-label={`Reopen finding: ${title}`}
          disabled={busy}
          onClick={() => void update({ itemId: item.id, status: "open" })}
        >
          Reopen
        </button>
      </div>
    </div>
  );
}
