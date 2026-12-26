import { useState } from "react";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadPrWatchHistoryEntry } from "@pwragent/shared/contracts/thread-pr-watches";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import { CommitIcon, EyeIcon, MergeIcon, PullRequestIcon } from "../../icons";
import { describeCiOutcomes, handsOffDetail } from "../pr-status/PrStatusCard";
import { resolveLifecycleState } from "../pr-status/pr-chip-state";
import { describeMergeBuildWatchRow } from "./merge-build-watches";
import {
  isCiWatch,
  readWatchRunAttempt,
  type PrAutoFixBlock,
} from "./useThreadPrWatchIndicators";

/** History rows one card shows; the rest stay on the owner. */
const HISTORY_ROWS = 5;

type PullRequestWatchListProps = {
  pr: PrSummary;
  /** This PR's active watches, oldest first. */
  watches: readonly ThreadPullRequestWatchSummary[];
  autoFix: boolean;
  /**
   * Auto-fix is on for the thread, but main will not wake it for this PR.
   * The row says why instead of claiming a wake.
   */
  autoFixBlocked?: PrAutoFixBlock;
  /**
   * Set for a peer's thread: its watches run there. Without `onStop` the
   * owner takes no request from here, and the list is read-only.
   */
  ownerLabel?: string;
  onStop?: (watch: ThreadPullRequestWatchSummary) => Promise<void>;
  /** The thread's active merge build watch on this PR. */
  mergeBuild?: ThreadDependency;
  onStopMergeBuild?: (wait: ThreadDependency) => Promise<void>;
  onTurnOffAutoFix?: () => void;
  /**
   * Switches Auto-fix for this PR alone; the thread's other PRs keep theirs.
   * Absent where the owner cannot take it, or the thread has one such PR.
   */
  onSetPrAutoFix?: (enabled: boolean) => void;
  /** Arms a success and failure watch now, without an agent turn. */
  onWatchCi?: () => Promise<void>;
  /** Ended watches for this PR, newest first; absent until first loaded. */
  history?: readonly ThreadPrWatchHistoryEntry[];
  /** The last history read failed. */
  historyFailed?: boolean;
  historyOpen?: boolean;
  onToggleHistory?: () => void;
  /** Injected by tests so times are deterministic. */
  now?: number;
};

/**
 * A Pull requests card's "Wakes this thread" list: each active watch with a
 * way to stop it, Auto-fix with a way to turn it off, and, when nothing waits
 * for CI, a Watch CI button that arms one directly.
 */
export function PullRequestWatchList(props: PullRequestWatchListProps) {
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());
  const [arming, setArming] = useState(false);
  const now = props.now ?? Date.now();
  const onPeer = props.ownerLabel !== undefined;
  const readOnly = onPeer && !props.onStop;
  const ciWatches = props.watches.filter(isCiWatch);
  const terminalWatches = props.watches.filter((watch) => !isCiWatch(watch));
  const stop = (watch: ThreadPullRequestWatchSummary): void => {
    if (!props.onStop) return;
    setStopping((current) => new Set(current).add(watch.watchId));
    void props.onStop(watch).finally(() => {
      setStopping((current) => {
        const next = new Set(current);
        next.delete(watch.watchId);
        return next;
      });
    });
  };
  const watchCi = (): void => {
    if (!props.onWatchCi) return;
    setArming(true);
    void props.onWatchCi().finally(() => setArming(false));
  };
  const stopMergeBuild = (wait: ThreadDependency): void => {
    if (!props.onStopMergeBuild) return;
    setStopping((current) => new Set(current).add(wait.id));
    void props.onStopMergeBuild(wait).finally(() => {
      setStopping((current) => {
        const next = new Set(current);
        next.delete(wait.id);
        return next;
      });
    });
  };
  const mergeBuildRow = props.mergeBuild ? describeMergeBuildWatchRow(props.mergeBuild, now) : undefined;
  // A merged or closed PR has no CI left to wait for.
  const open = resolveLifecycleState(props.pr) === "open";
  const historyRows = props.history?.slice(0, HISTORY_ROWS) ?? [];
  const autoFixBlocked = props.autoFixBlocked;

  return (
    <div className="pr-watch-list">
      <p className="pr-watch-list__eyebrow">Wakes this thread</p>
      {ciWatches.map((watch) => (
        <div className="pr-watch-list__row" key={watch.watchId}>
          <span className="pr-watch-list__icon" aria-hidden="true">
            <EyeIcon size={12} />
          </span>
          <span className="pr-watch-list__text">
            <span className="pr-watch-list__title">
              {describeCiWatchTitle(watch)}
            </span>
            <span className="pr-watch-list__sub">{describeCiWatch(watch, now, onPeer)}</span>
          </span>
          {!readOnly && props.onStop ? (
            <button
              type="button"
              className="pr-watch-list__action"
              aria-label={`Stop waiting for CI on #${props.pr.number}`}
              disabled={stopping.has(watch.watchId)}
              onClick={() => stop(watch)}
            >
              Stop
            </button>
          ) : null}
        </div>
      ))}
      {terminalWatches.map((watch) => (
        <div className="pr-watch-list__row" key={watch.watchId}>
          <span className="pr-watch-list__icon" aria-hidden="true">
            <MergeIcon size={12} />
          </span>
          <span className="pr-watch-list__text">
            <span className="pr-watch-list__title">Waiting for merge or close</span>
            <span className="pr-watch-list__sub">{describeCreator(watch, now, onPeer)}</span>
          </span>
          {!readOnly && props.onStop ? (
            <button
              type="button"
              className="pr-watch-list__action"
              aria-label={`Stop watching #${props.pr.number} for merge`}
              disabled={stopping.has(watch.watchId)}
              onClick={() => stop(watch)}
            >
              Stop
            </button>
          ) : null}
        </div>
      ))}
      {props.mergeBuild && mergeBuildRow ? (
        <div className="pr-watch-list__row">
          <span className="pr-watch-list__icon" aria-hidden="true">
            <CommitIcon size={12} />
          </span>
          <span className="pr-watch-list__text">
            <span className="pr-watch-list__title">
              {`Merge build · wakes ${mergeBuildRow.wakes}`}
            </span>
            <span className="pr-watch-list__sub">{mergeBuildRow.status}</span>
          </span>
          {props.onStopMergeBuild ? (
            <button
              type="button"
              className="pr-watch-list__action"
              aria-label={`Stop watching the merge build of #${props.pr.number}`}
              disabled={stopping.has(props.mergeBuild.id)}
              onClick={() => stopMergeBuild(props.mergeBuild!)}
            >
              Stop
            </button>
          ) : null}
        </div>
      ) : null}
      {props.autoFix ? (
        // Two buttons share the text's row only by squeezing it; they go
        // under the text instead, lined up with it.
        <div className={`pr-watch-list__row${!readOnly && props.onTurnOffAutoFix && props.onSetPrAutoFix ? " pr-watch-list__row--stacked" : ""}`}>
          <span className="pr-watch-list__icon" aria-hidden="true">
            <PullRequestIcon size={12} />
          </span>
          <span className="pr-watch-list__text">
            <span className="pr-watch-list__title">Auto-fix</span>
            <span className="pr-watch-list__sub">
              Starts a repair turn when a new push fails CI.
            </span>
          </span>
          {!readOnly && (props.onTurnOffAutoFix || props.onSetPrAutoFix) ? (
            <span className="pr-watch-list__actions">
              {props.onTurnOffAutoFix ? (
                <button
                  type="button"
                  className="pr-watch-list__action"
                  aria-label="Turn off Auto-fix for this thread"
                  onClick={props.onTurnOffAutoFix}
                >
                  Turn Off
                </button>
              ) : null}
              {props.onSetPrAutoFix ? (
                <button
                  type="button"
                  className="pr-watch-list__action"
                  aria-label={`Skip This PR, #${props.pr.number}: the thread's other PRs keep Auto-fix`}
                  onClick={() => props.onSetPrAutoFix!(false)}
                >
                  Skip This PR
                </button>
              ) : null}
            </span>
          ) : null}
        </div>
      ) : autoFixBlocked?.reason === "hands_off" ? (
        <div className="pr-watch-list__row pr-watch-list__row--muted">
          <span className="pr-watch-list__icon" aria-hidden="true">
            <PullRequestIcon size={12} />
          </span>
          <span className="pr-watch-list__text">
            <span className="pr-watch-list__title">Auto-fix hands-off</span>
            <span className="pr-watch-list__sub">
              {`${handsOffDetail(autoFixBlocked.detail)}. Its maintainers own it; the project's Forge Automation sets this.`}
            </span>
          </span>
        </div>
      ) : autoFixBlocked?.reason === "switched_off" ? (
        <div className="pr-watch-list__row pr-watch-list__row--muted">
          <span className="pr-watch-list__icon" aria-hidden="true">
            <PullRequestIcon size={12} />
          </span>
          <span className="pr-watch-list__text">
            <span className="pr-watch-list__title">Auto-fix off for this PR</span>
            <span className="pr-watch-list__sub">
              The thread&apos;s other pull requests keep Auto-fix.
            </span>
          </span>
          {!readOnly && props.onSetPrAutoFix ? (
            <button
              type="button"
              className="pr-watch-list__action"
              aria-label={`Turn On Auto-fix for #${props.pr.number}`}
              onClick={() => props.onSetPrAutoFix!(true)}
            >
              Turn On
            </button>
          ) : null}
        </div>
      ) : autoFixBlocked ? (
        <div className="pr-watch-list__row pr-watch-list__row--muted">
          <span className="pr-watch-list__icon" aria-hidden="true">
            <PullRequestIcon size={12} />
          </span>
          <span className="pr-watch-list__text">
            <span className="pr-watch-list__title">
              {autoFixBlocked.reason === "paused"
                ? "Auto-fix paused"
                : autoFixBlocked.reason === "held" ? "Auto-fix held"
                : `Auto-fix handled by ${autoFixBlocked.threadTitle ?? "another thread"}`}
            </span>
            <span className="pr-watch-list__sub">
              {autoFixBlocked.reason === "paused"
                ? "The repair budget is empty. Resume it from the safety notice."
                : autoFixBlocked.reason === "held" ? autoFixBlocked.detail
                : "That thread gets the repair turn when this PR fails CI."}
            </span>
          </span>
          {/* Turning this thread's Auto-fix off changes nothing while another
              thread owns the PR's repairs. Paused or held, it still resumes here. */}
          {!readOnly && props.onTurnOffAutoFix && autoFixBlocked.reason !== "handled_by_other_thread" ? (
            <button
              type="button"
              className="pr-watch-list__action"
              aria-label="Turn off Auto-fix for this thread"
              onClick={props.onTurnOffAutoFix}
            >
              Turn Off
            </button>
          ) : null}
        </div>
      ) : null}
      {ciWatches.length === 0 && !readOnly && open ? (
        <div className="pr-watch-list__hint">
          <span className="pr-watch-list__hint-text">Not waiting for CI.</span>
          {props.onWatchCi ? (
            <button
              type="button"
              className="pr-watch-list__hint-action"
              aria-label={`Watch CI on #${props.pr.number}`}
              disabled={arming}
              onClick={watchCi}
            >
              Watch CI
            </button>
          ) : null}
        </div>
      ) : null}
      {readOnly ? (
        <p className="pr-watch-list__owner">
          {`Watches run on ${props.ownerLabel}. Stop them there.`}
        </p>
      ) : null}
      {props.onToggleHistory ? (
        <>
          <button
            type="button"
            className="pr-watch-list__history-toggle"
            aria-expanded={props.historyOpen === true}
            onClick={props.onToggleHistory}
          >
            {props.history ? `History (${props.history.length})` : "History"}
          </button>
          {props.historyOpen ? (
            props.history === undefined ? (
              <p className="pr-watch-list__sub">
                {props.historyFailed ? "Couldn't load history." : "Loading…"}
              </p>
            ) : historyRows.length === 0 ? (
              <p className="pr-watch-list__sub">No watch has ended yet.</p>
            ) : (
              <div className="pr-watch-list__history">
                {historyRows.map((entry) => (
                  <div className="pr-watch-list__history-row" key={entry.watchId}>
                    <span className="pr-watch-list__history-text">
                      {describeEnded(entry, props.watches, props.history ?? [])}
                    </span>
                    <span className="pr-watch-list__history-time">
                      {formatWatchTime(entry.updatedAt, now)}
                    </span>
                  </div>
                ))}
              </div>
            )
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function describeCiWatchTitle(watch: ThreadPullRequestWatchSummary): string {
  const runAttempt = readWatchRunAttempt(watch);
  return runAttempt !== undefined ? `Waiting for CI · attempt ${runAttempt}` : "Waiting for CI";
}

function describeCiWatch(
  watch: ThreadPullRequestWatchSummary,
  now: number,
  onPeer: boolean,
): string {
  const parts = [
    `On ${describeCiOutcomes(watch.notifyOn)}.`,
    `${describeCreator(watch, now, onPeer)}.`,
  ];
  const baseline = watch.baseline;
  if (baseline) {
    const outcome = baseline.outcome === "failure" ? "failure" : "pass";
    parts.push(
      baseline.runAttempt !== undefined && baseline.runAttempt > 1
        ? `Attempt ${baseline.runAttempt - 1}'s ${outcome} will not wake it.`
        : `The earlier ${outcome} will not wake it.`,
    );
  }
  if (watch.followedFrom) {
    parts.push(`Followed a push from ${watch.followedFrom.slice(0, 7)}.`);
  }
  return parts.join(" ");
}

/** `onPeer`: the watch was armed on its owner, by whoever runs that instance. */
function describeCreator(
  watch: ThreadPullRequestWatchSummary,
  now: number,
  onPeer: boolean,
): string {
  // Absent means an agent: rows from before Watch CI have no creator.
  const creator = watch.createdBy !== "operator" ? "Agent" : onPeer ? "Operator" : "You";
  return `${creator}, ${formatWatchTime(watch.createdAt, now)}`;
}

const WOKE_ON: Record<string, string> = {
  success: "CI passed",
  failure: "CI failed",
  merged: "merged",
  closed: "closed",
};

function describeEnded(
  entry: ThreadPrWatchHistoryEntry,
  active: readonly ThreadPullRequestWatchSummary[],
  history: readonly ThreadPrWatchHistoryEntry[],
): string {
  switch (entry.endedReason) {
    case "woke":
      return entry.wokeOn ? `Woke the thread · ${WOKE_ON[entry.wokeOn] ?? entry.wokeOn}` : "Woke the thread";
    case "another_thread_woke":
      return entry.wokeOn
        ? `Another thread was woken · ${WOKE_ON[entry.wokeOn] ?? entry.wokeOn}`
        : "Another thread was woken";
    case "moved": {
      const next = [...active, ...history].find((watch) => watch.watchId === entry.movedTo);
      return next ? `Moved to new head · ${next.headSha.slice(0, 7)}` : "Moved to new head";
    }
    case "head_changed":
      return "Ended by a new push";
    case "cancelled_by_operator":
      return "Stopped by you";
    case "cancelled_by_agent":
      return "Stopped by the agent";
    case "detached":
      return "Ended when the PR was detached";
    case "archived":
      return "Ended when the thread was archived";
    case "covered_by_auto_fix":
      return "Handed to Auto-fix";
    case "pr_merged":
      return "Ended when the PR merged";
    case "pr_closed":
      return "Ended when the PR closed";
    case "pr_dequeued":
      return entry.status === "dispatched"
        ? "Woke the thread · removed from merge queue"
        : "Ended when the merge queue removed the PR";
    case "failed":
      return "Could not wake the thread";
    case undefined:
      break;
  }
  switch (entry.status) {
    case "dispatched":
      return "Woke the thread";
    case "superseded":
      return "Ended by a new push";
    case "cancelled":
      return "Stopped";
    case "failed":
      return "Could not wake the thread";
  }
}

/** A clock time today; with the date before today. */
export function formatWatchTime(timestamp: number, now: number): string {
  const sameDay = new Date(timestamp).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(undefined, sameDay
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(timestamp);
}
