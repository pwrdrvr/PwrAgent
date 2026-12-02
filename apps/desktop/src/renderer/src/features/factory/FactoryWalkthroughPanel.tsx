import { useState } from "react";
import type {
  FactoryWalkthroughQueueId,
  FactoryWalkthroughReviewTiming,
} from "@pwragent/shared/factory-autopilot";
import {
  FACTORY_WALKTHROUGH_QUEUES,
  FACTORY_WALKTHROUGH_QUEUE_META,
  effectiveSnoozedUntil,
  type FactoryWalkthroughCandidate,
  type FactoryWalkthroughPartition,
} from "@pwragent/shared/factory-walkthrough";
import { factoryTrack, type FactoryRow } from "./factory-board";
import { FactoryTrackView } from "./FactoryTrackView";

export type WalkthroughRowItem = FactoryWalkthroughCandidate & { row: FactoryRow };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function formatSnoozeUntil(until: number): string {
  try {
    return new Date(until).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return new Date(until).toISOString();
  }
}

export function FactoryWalkthroughPanel(props: {
  queueId: FactoryWalkthroughQueueId;
  partition: FactoryWalkthroughPartition<WalkthroughRowItem>;
  busy: boolean;
  actionMessage?: string;
  actionError?: string;
  onSelectQueue: (queueId: FactoryWalkthroughQueueId) => void;
  onBack: () => void;
  onSetupSemiAuto?: () => void;
  onPass: (rowKey: string) => void;
  onResetPassed: () => void;
  onOpenThread: (threadRef: string) => void;
  onOpenDrawer: (row: FactoryRow) => void;
  onRefreshDetails: (row: FactoryRow) => void;
  onSnooze: (row: FactoryRow, snoozedUntil: number | null) => void;
  onClosePr: (row: FactoryRow, settleThread: boolean) => void;
  onDispatchMessage: (row: FactoryRow, message: string, reviewTiming: FactoryWalkthroughReviewTiming) => void;
  onSquashMerge: (row: FactoryRow) => void;
  onQueueClientAutoMerge: (row: FactoryRow) => void;
  onCancelClientAutoMerge: (row: FactoryRow) => void;
}) {
  const [message, setMessage] = useState("");
  const [reviewTiming, setReviewTiming] = useState<FactoryWalkthroughReviewTiming>("none");
  const [confirmCloseKey, setConfirmCloseKey] = useState<string>();

  const queueItems = props.partition.queues[props.queueId];
  const current = queueItems[0];
  const meta = FACTORY_WALKTHROUGH_QUEUE_META[props.queueId];
  const row = current?.row;
  const pr = row?.pr;
  const run = row?.run;
  const linkedThread = row?.linkedThread;
  const prNumber = pr?.number ?? run?.prNumber;
  const prUrl = pr?.url ?? run?.prUrl;
  const headOid = pr?.revision?.headOid ?? run?.headOid;
  const clientQueue = run?.clientMergeQueue;
  const isClientAutoMergeArmed = clientQueue?.status === "waiting";
  const canSquashMerge = Boolean(
    prNumber && prUrl && !current?.prDraft && (current?.prLifecycle === undefined || current?.prLifecycle === "open"),
  );
  const hasConflict = run?.mergeableState === "conflicting" || run?.mergeableState === "dirty"
    || pr?.localState?.mergeable === "conflicting";
  const isBlocked = run?.mergeableState === "blocked";
  const mergeReady = Boolean(
    canSquashMerge && current?.checksPassed && !current?.checksPending && current?.reviewApproved && !hasConflict && !isBlocked,
  );
  const mergeCaution = !canSquashMerge
    ? undefined
    : hasConflict
      ? "Merge conflicts must be resolved before merging."
      : isBlocked
        ? "Branch protection or merge rules currently block merging."
        : current?.checksPending
          ? "Checks are still running on this commit."
          : !current?.checksPassed
            ? "Required checks have not passed on this commit."
            : !current?.reviewApproved
              ? "Independent review or approval seats are not yet cleared."
              : undefined;
  const canArmAutoMerge = Boolean(
    prNumber && prUrl && headOid && (current?.prLifecycle === undefined || current?.prLifecycle === "open") && !isClientAutoMergeArmed,
  );
  const canCloseAndSettle = Boolean(linkedThread?.canCloseAndSettle);
  const openPrCount = linkedThread?.openPrCount ?? 0;

  function clearDraft() {
    setMessage("");
    setReviewTiming("none");
    setConfirmCloseKey(undefined);
  }

  return (
    <section className="factory-walkthrough" aria-label="Semi-auto walkthrough">
      <div className="factory-walkthrough-header">
        <div>
          <h2>{meta.label}</h2>
          <p className="factory-context">{meta.description}</p>
        </div>
        <div className="factory-actions">
          {props.onSetupSemiAuto ? (
            <button className="button button--secondary" type="button" onClick={props.onSetupSemiAuto}>Set up semi-auto</button>
          ) : null}
          {props.partition.passedKeys.length > 0 ? (
            <button className="button button--secondary" type="button" onClick={props.onResetPassed} disabled={props.busy}>
              Reset passed ({props.partition.passedKeys.length})
            </button>
          ) : null}
          <button className="button button--secondary" type="button" onClick={props.onBack}>
            Back to board
          </button>
        </div>
      </div>

      <div className="factory-filters" role="group" aria-label="Walkthrough queues">
        {FACTORY_WALKTHROUGH_QUEUES.map((id) => {
          const count = props.partition.queues[id].length;
          return (
            <button
              key={id}
              type="button"
              className="factory-filter"
              aria-pressed={props.queueId === id}
              data-hot={id === "needs_you" && count > 0}
              onClick={() => {
                clearDraft();
                props.onSelectQueue(id);
              }}
            >
              {FACTORY_WALKTHROUGH_QUEUE_META[id].shortLabel}{" "}
              <span className="factory-filter-count">{count}</span>
            </button>
          );
        })}
      </div>

      {props.actionError ? (
        <p className="factory-banner factory-banner-error" role="alert">{props.actionError}</p>
      ) : null}
      {props.actionMessage ? (
        <p className="factory-banner" role="status">{props.actionMessage}</p>
      ) : null}

      {current && row ? (
        <article className="factory-walkthrough-card" aria-label={`Walkthrough card ${row.title}`}>
          <div className="factory-walkthrough-card-top">
            <div className="factory-walkthrough-card-meta">
              <span className="factory-walkthrough-progress">
                1 of {queueItems.length} remaining
              </span>
              <span className="factory-context">{row.context}</span>
              {pr?.activity?.author ? <span className="factory-context">by {pr.activity.author}</span> : null}
              {pr?.activity?.size ? (
                <span className="factory-context">+{pr.activity.size.additions} -{pr.activity.size.deletions}</span>
              ) : null}
            </div>
            <div className="factory-actions">
              <button
                className="button button--secondary"
                type="button"
                disabled={props.busy}
                onClick={() => {
                  clearDraft();
                  props.onPass(row.key);
                }}
              >
                Pass for now
              </button>
              <button
                className="button button--secondary"
                type="button"
                onClick={() => props.onOpenDrawer(row)}
              >
                Full evidence
              </button>
              {prNumber && prUrl ? (
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={props.busy}
                  onClick={() => props.onRefreshDetails(row)}
                >
                  Refresh PR &amp; seats
                </button>
              ) : null}
            </div>
          </div>

          <h3 className="factory-walkthrough-title">{row.title}</h3>
          <div className="factory-row-status">
            <FactoryTrackView track={factoryTrack(row)} />
            <span className="factory-reason">{row.reason}</span>
          </div>

          <div className="factory-walkthrough-badges">
            {current.prDraft ? <span className="factory-seat-pill">Draft PR</span> : null}
            {current.checksPassed ? <span className="factory-seat-pill" data-filled="true">Checks passed</span> : null}
            {current.checksPending ? <span className="factory-seat-pill">Checks running</span> : null}
            {run?.mergeableState === "conflicting" || run?.mergeableState === "dirty" ? (
              <span className="factory-seat-pill" data-open="true">Merge conflict</span>
            ) : run?.mergeableState === "clean" || run?.mergeableState === "mergeable" ? (
              <span className="factory-seat-pill" data-filled="true">No merge conflict</span>
            ) : null}
            {run?.seats ? (
              <span className="factory-seat-pill" data-filled={run.seats.satisfied} data-open={!run.seats.satisfied}>
                Seats {run.seats.filledSeats}/{run.seats.requiredSeats}
                {run.seats.band ? ` · ${run.seats.band} risk` : ""}
              </span>
            ) : null}
            {linkedThread ? (
              <span className="factory-seat-pill" data-filled={!linkedThread.running}>
                Thread: {linkedThread.title || linkedThread.threadId.slice(0, 8)} ({linkedThread.running ? "running" : "idle"})
                {linkedThread.openPrCount > 1 ? ` · ${linkedThread.openPrCount} open PRs` : ""}
              </span>
            ) : (
              <span className="factory-seat-pill">No linked local thread</span>
            )}
            {prUrl ? (
              <a className="factory-walkthrough-link" href={prUrl} target="_blank" rel="noreferrer">
                Open on GitHub
              </a>
            ) : null}
            {linkedThread ? (
              <button
                type="button"
                className="factory-walkthrough-link-btn"
                onClick={() => props.onOpenThread(linkedThread.threadRef)}
              >
                Open thread
              </button>
            ) : null}
          </div>

          {clientQueue && (clientQueue.status === "waiting" || clientQueue.status === "merging" || clientQueue.status === "blocked") ? (
            <div className="factory-walkthrough-notice" role="status">
              <strong>
                Client auto-merge ({clientQueue.status}) · commit <code>{clientQueue.headOid.slice(0, 7)}</code>
              </strong>
              {clientQueue.lastReason ? <span> — {clientQueue.lastReason}</span> : null}
            </div>
          ) : null}

          <div className="factory-walkthrough-sections">
            <div className="factory-walkthrough-box">
              <h4>Merge &amp; auto-merge</h4>
              <p className="factory-context">
                Every action runs only when you dispatch it. Client auto-merge pins to commit{" "}
                <code>{headOid ? headOid.slice(0, 7) : "unknown"}</code> and cancels automatically if a new push lands.
              </p>
              {mergeCaution ? <p className="factory-warning">{mergeCaution}</p> : null}
              <div className="factory-actions">
                <button
                  className={mergeReady ? "button button--primary" : "button button--secondary"}
                  type="button"
                  disabled={props.busy || !canSquashMerge}
                  onClick={() => {
                    clearDraft();
                    props.onSquashMerge(row);
                  }}
                >
                  Squash merge PR
                </button>
                {isClientAutoMergeArmed && run ? (
                  <button
                    className="button button--secondary"
                    type="button"
                    disabled={props.busy}
                    onClick={() => props.onCancelClientAutoMerge(row)}
                  >
                    Cancel client auto-merge
                  </button>
                ) : (
                  <button
                    className="button button--secondary"
                    type="button"
                    disabled={props.busy || !canArmAutoMerge}
                    onClick={() => {
                      clearDraft();
                      props.onQueueClientAutoMerge(row);
                    }}
                  >
                    Queue client auto-merge
                  </button>
                )}
              </div>
            </div>

            {linkedThread ? (
              <div className="factory-walkthrough-box">
                <h4>Message &amp; review on linked thread</h4>
                <textarea
                  className="factory-walkthrough-textarea"
                  rows={3}
                  aria-label="Message for linked thread"
                  placeholder="Write instructions to send or queue on this thread (optional when scheduling a review)…"
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  disabled={props.busy}
                />
                <div className="factory-filters" role="group" aria-label="Review timing">
                  {([
                    ["none", "Message only"],
                    ["before_message", "Review before message"],
                    ["after_message", "Review after message"],
                  ] as const).map(([timing, label]) => (
                    <button
                      key={timing}
                      type="button"
                      className="factory-filter"
                      aria-pressed={reviewTiming === timing}
                      disabled={props.busy}
                      onClick={() => setReviewTiming(timing)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="factory-actions">
                  <button
                    className="button button--primary"
                    type="button"
                    disabled={props.busy || (!message.trim() && reviewTiming === "none")}
                    onClick={() => {
                      const nextMessage = message.trim();
                      const nextTiming = reviewTiming;
                      clearDraft();
                      props.onDispatchMessage(row, nextMessage, nextTiming);
                    }}
                  >
                    {!message.trim()
                      ? "Schedule review now"
                      : reviewTiming === "before_message"
                        ? "Schedule review, then queue message"
                        : reviewTiming === "after_message"
                          ? "Send message, then schedule review"
                          : "Send / queue message"}
                  </button>
                </div>
              </div>
            ) : null}

            <div className="factory-walkthrough-box">
              <h4>Snooze or close</h4>
              <p className="factory-context">
                {linkedThread
                  ? "Snoozing hides the linked thread and every PR attached to it until wake time."
                  : "Snoozing hides this PR from walkthrough queues until wake time."}
              </p>
              <div className="factory-actions">
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={props.busy}
                  onClick={() => {
                    clearDraft();
                    props.onSnooze(row, Date.now() + 2 * HOUR_MS);
                  }}
                >
                  Snooze 2h
                </button>
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={props.busy}
                  onClick={() => {
                    clearDraft();
                    props.onSnooze(row, Date.now() + DAY_MS);
                  }}
                >
                  Snooze tomorrow
                </button>
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={props.busy}
                  onClick={() => {
                    clearDraft();
                    props.onSnooze(row, Date.now() + 7 * DAY_MS);
                  }}
                >
                  Snooze 1w
                </button>
              </div>
              {prNumber && prUrl ? (
                <div className="factory-walkthrough-close">
                  {confirmCloseKey === row.key ? (
                    <div className="factory-actions">
                      <button
                        className="button button--primary"
                        type="button"
                        disabled={props.busy}
                        onClick={() => {
                          clearDraft();
                          props.onClosePr(row, canCloseAndSettle);
                        }}
                      >
                        {canCloseAndSettle ? "Confirm close PR & settle thread" : "Confirm close PR"}
                      </button>
                      <button
                        className="button button--secondary"
                        type="button"
                        onClick={() => setConfirmCloseKey(undefined)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="factory-actions">
                      <button
                        className="button button--secondary"
                        type="button"
                        disabled={props.busy}
                        onClick={() => setConfirmCloseKey(row.key)}
                      >
                        {canCloseAndSettle ? "Close PR & settle thread" : "Close PR"}
                      </button>
                      {linkedThread && !canCloseAndSettle ? (
                        <span className="factory-context">
                          {linkedThread.running
                            ? "Thread is running — settle unavailable."
                            : linkedThread.settledAt !== undefined
                              ? "Thread is already settled."
                              : openPrCount > 1
                                ? `Thread has ${openPrCount} open PRs — closing won't settle it.`
                                : "Settle available only for the last non-terminal PR on the thread."}
                        </span>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </article>
      ) : (
        <div className="factory-policy-card">
          <h3>All caught up in {meta.label}</h3>
          <p className="factory-context">
            {props.partition.passedKeys.length > 0
              ? `${props.partition.passedKeys.length} item(s) passed for now in this session.`
              : "No remaining items in this queue."}
          </p>
          <div className="factory-actions">
            {props.partition.passedKeys.length > 0 ? (
              <button className="button button--primary" type="button" onClick={props.onResetPassed}>
                Review passed items ({props.partition.passedKeys.length})
              </button>
            ) : null}
            <button className="button button--secondary" type="button" onClick={props.onBack}>
              Back to board
            </button>
          </div>
        </div>
      )}

      {props.partition.snoozed.length > 0 ? (
        <details className="factory-revisions-fold">
          <summary>Snoozed items ({props.partition.snoozed.length})</summary>
          <ul className="factory-observe-list">
            {props.partition.snoozed.map((item) => {
              const until = effectiveSnoozedUntil(item);
              return (
                <li key={item.key} className="factory-snoozed-row">
                  <div>
                    <strong>{item.row.title}</strong>
                    <div className="factory-context">
                      {item.row.context}
                      {until ? ` · wakes ${formatSnoozeUntil(until)}` : ""}
                    </div>
                  </div>
                  <button
                    className="button button--secondary"
                    type="button"
                    disabled={props.busy}
                    onClick={() => props.onSnooze(item.row, null)}
                  >
                    Unsnooze
                  </button>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
