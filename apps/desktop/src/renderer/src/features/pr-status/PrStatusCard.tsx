import { useContext, type RefObject } from "react";
import type { CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import { StackNavigationContext, StackNode } from "../stacks/StackBody";
import { stackHoldLabel, stackRepository } from "../stacks/stack-pr-data";
import { describeMergeQueueRemoval, mergeQueueNoun } from "@pwragent/shared/pr-merge-queue";
import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
  type PrSummary,
  type PullRequestHostOutage,
} from "@pwragent/shared/contracts/navigation";
import { AlertCircleIcon, BranchIcon } from "../../icons";
import { DiffStat } from "../../lib/DiffStat";
import { formatRunningDurationMs } from "../../lib/format-duration";
import type { PrChipWatch } from "../pr-watches/useThreadPrWatchIndicators";
import { describeMergeBuildWatchRow } from "../pr-watches/merge-build-watches";
import { readPrBranchDrift, type PrBranchDrift } from "./pr-branch-drift";
import { describeHandsOffMatch } from "@pwragent/shared/project-forge-automation";
import { useForgeAutomationOpener, useThreadPrHandsOffMatch } from "../forge-automation/thread-hands-off";
import { splitPrBranch } from "./pr-branch-split";
import { resolveThreadPrBranchDrifts } from "./thread-pr-branch-drift";
import {
  isPrDetailsUnloaded,
  prPhaseLabel,
  prStatusLabel,
  resolveChipState,
  resolveLifecycleState,
  type PrDetailsUnloadedOptions,
} from "./pr-chip-state";
import { resolvePrStatusCardNotice } from "./pr-status-notice";
import { usePullRequestPollingHealth } from "./pull-request-polling-health";

/**
 * The PR chip's hover card.
 *
 * Structured sibling of the composer's `.context-usage-card`: same 272px
 * column, same eyebrow / headline / meter / section-row rhythm, same tokens.
 * Two structured hover cards in one app should read as one family.
 *
 * Sections below remain conditional because diff stats and timestamps are
 * optional on `PrSummary` (an older federated peer or a pre-upgrade frozen
 * terminal PR may legitimately omit them without being unread). Missing counts
 * are never rendered as zero. When a PR has never been read in full from its
 * forge, or its forge host is currently in an outage, the notice directly
 * under the status line says so plainly instead of leaving the operator to
 * wonder why data is missing or stale.
 */
export type PrStatusCardBodyProps = {
  pr: PrSummary;
  /**
   * Mirrors `PrChip`'s flag so the card's dot resolves exactly like the chip's.
   * Next to status pills the chip defers merge-conflict to them and keeps the
   * check-state color; the card follows, because a card that disagreed with the
   * chip it is anchored to would just look broken.
   */
  withStatusPills?: boolean;
  /**
   * The thread branch's base drift, when this is the PR on that branch.
   */
  branchDrift?: PrBranchDrift;
  /** What wakes the chip's thread for this PR: CI, merge or close, Auto-fix. */
  watch?: PrChipWatch;
  /** The chip's context menu can stop its watches, so the card says how. */
  watchStopHint?: boolean;
  /** Injected by tests so age rows are deterministic. */
  now?: number;
  /** Explicit outage override for tests/fixtures; defaults to polling health context/store. */
  outage?: PullRequestHostOutage;
  /** Explicit in-memory live check timestamp override; defaults to polling health context/store. */
  checkedAt?: number;
  /** Explicit peer-ownership override; defaults to PR status authority resolution. */
  remote?: boolean;
  stack?: CompactStackMembership;
  stackThread?: NavigationThreadSummary;
  /**
   * The sidebar's card links its Auto-fix row to the thread's project's
   * Forge Automation. `onOpen` runs first, to put the card away.
   */
  forgeAutomationLink?: { onOpen: () => void; returnFocus: RefObject<HTMLElement | null> };
};

/**
 * Shared PR status card content rendered by both `PrStatusCard` (for PR chips)
 * and page 2 of `PrArtifactCard` (for PR artifact chips).
 */
export function PrStatusCardBody(props: PrStatusCardBodyProps) {
  const { pr } = props;
  const now = props.now ?? Date.now();
  const pollingHealth = usePullRequestPollingHealth(pr, {
    stackThread: props.stackThread,
    remote: props.remote,
  });
  const remote = props.remote ?? pollingHealth.remote;
  const outage = props.outage !== undefined ? props.outage : pollingHealth.outage;
  const checkedAt = props.checkedAt !== undefined ? props.checkedAt : pollingHealth.checkedAt;
  const unloadedOptions: PrDetailsUnloadedOptions = { checkedAt, remote };
  const title = pr.title?.trim();
  const phase = prPhaseLabel(pr, unloadedOptions);
  const dotState = resolveDotState(pr, props.withStatusPills === true, unloadedOptions);
  const statusText = prStatusLabel(pr, unloadedOptions);
  const notice = resolvePrStatusCardNotice({ pr, outage, checkedAt, remote, now });
  const changes = readPrChanges(pr);
  const timeline = readPrTimeline(pr, now);
  const branch = splitPrBranch(pr.headRefName);
  const drift = readBranchDriftRows(
    resolveThreadPrBranchDrifts(props.stackThread).get(buildPullRequestStatusKey(pr)) ?? props.branchDrift,
  );
  // The thread's project, not main's election, decides a hands-off PR.
  const handsOffMatch = useThreadPrHandsOffMatch(props.stackThread, pr);
  const handsOff = handsOffMatch ? describeHandsOffMatch(handsOffMatch) : undefined;
  const wakes = readWatchRows(withHandsOff(props.watch, handsOff), now);
  const forgeAutomation = useForgeAutomationOpener();
  const forgeLink = props.forgeAutomationLink;
  const forgeProject = forgeLink && props.stackThread ? forgeAutomation?.projectFor(props.stackThread) : undefined;
  // Labels are read only for a repository a label rule names.
  const labels = pr.labels ?? [];
  const queue = readMergeQueueSection(pr, now);
  const stoppable = Boolean(props.watch?.ci || props.watch?.terminal || props.watch?.mergeBuild);

  return (
    <>
      <div className="pr-status-card__header">
        <span className="pr-status-card__eyebrow">Pull request</span>
        {phase ? <span className="pr-status-card__phase">{phase}</span> : null}
      </div>
      {title ? <div className="pr-status-card__title">{title}</div> : null}
      <div className="pr-status-card__identity">
        {`${pr.org}/${pr.repo}#${pr.number}`}
      </div>
      {branch ? (
        <div className="pr-status-card__branch">
          <BranchIcon
            aria-hidden="true"
            className="pr-status-card__branch-icon"
            size={11}
          />
          {/* The split is a truncation mechanism, not two facts — but flex
              items are blockified, so assistive tech reports the halves as two
              separate nodes and reads them as two branch names ("…backport-pr-stat",
              "us-hover-1.0"). Hide the visual split and carry the name once,
              whole, for anything that listens rather than looks. */}
          <span aria-hidden="true" className="pr-status-card__branch-name">
            <span className="pr-status-card__branch-head">{branch.head}</span>
            <span className="pr-status-card__branch-tail">{branch.tail}</span>
          </span>
          <span className="pr-status-card__branch-full">{branch.full}</span>
        </div>
      ) : null}
      <div className="pr-status-card__status">
        <span
          aria-hidden="true"
          className={`pr-status-card__dot pr-status-card__dot--${dotState}`}
        />
        <span>{statusText}</span>
      </div>
      {notice ? (
        <div
          className={`pr-status-card__notice${
            notice.kind === "outage" ? " pr-status-card__notice--outage" : ""
          }`}
        >
          {notice.kind === "outage" ? (
            <AlertCircleIcon
              aria-hidden="true"
              className="pr-status-card__notice-icon"
              size={11}
            />
          ) : null}
          <span className="pr-status-card__notice-text">
            {notice.kind === "outage" ? (
              <>
                <span className="pr-status-card__notice-lead">{notice.lead}</span>{" "}
                <span className="pr-status-card__notice-detail">{notice.detail}</span>
              </>
            ) : (
              <span className="pr-status-card__notice-detail">{notice.detail}</span>
            )}
          </span>
        </div>
      ) : null}
      {labels.length > 0 ? (
        <ul className="pr-status-card__labels" aria-label="Labels">
          {labels.map((label) => {
            const matched = handsOffMatch?.label === label;
            return (
              <li
                key={label}
                className={`pr-status-card__label${matched ? " pr-status-card__label--hands-off" : ""}`}
              >
                {label}
                {matched ? <span className="pr-status-card__label-note"> (hands-off)</span> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {props.stack && props.stack.count > 1 ? (
        <PrStackSection member={props.stack} pr={pr} thread={props.stackThread} />
      ) : null}
      {queue ? (
        <div className="pr-status-card__section">
          <span className="pr-status-card__section-title">{queue.title}</span>
          {queue.rows.map((row) => (
            <div className="pr-status-card__row" key={row.label}>
              <span className="pr-status-card__row-label">{row.label}</span>
              <span className="pr-status-card__row-value">{row.value}</span>
            </div>
          ))}
          {queue.detail ? (
            <div className="pr-status-card__caption">{queue.detail}</div>
          ) : null}
        </div>
      ) : null}
      {changes ? (
        <div className="pr-status-card__section">
          <span className="pr-status-card__section-title">Changes</span>
          <div className="pr-status-card__diff">
            {changes.diff ? (
              <DiffStat
                additions={changes.diff.additions}
                removals={changes.diff.deletions}
                className="pr-status-card__diff-stat"
              />
            ) : <span />}
            {changes.files ? (
              <span className="pr-status-card__files">{changes.files}</span>
            ) : null}
          </div>
          {changes.meter ? (
            <div aria-hidden="true" className="pr-status-card__diff-meter">
              <span
                className="pr-status-card__diff-fill--additions"
                style={{ width: `${changes.meter.additionsPercent}%` }}
              />
              <span
                className="pr-status-card__diff-fill--deletions"
                style={{ width: `${100 - changes.meter.additionsPercent}%` }}
              />
            </div>
          ) : null}
          {changes.commits ? (
            <div className="pr-status-card__caption">{changes.commits}</div>
          ) : null}
        </div>
      ) : null}
      {wakes.length > 0 ? (
        <div className="pr-status-card__section">
          <span className="pr-status-card__section-title">Wakes this thread</span>
          {wakes.map((row) => (
            <div className="pr-status-card__wake" key={row.label}>
              <div className="pr-status-card__row">
                <span className="pr-status-card__row-label">{row.label}</span>
                <span
                  className={`pr-status-card__row-value${
                    row.muted ? " pr-status-card__row-value--muted" : ""
                  }`}
                >
                  {row.value}
                </span>
              </div>
              {row.detail ? (
                <span className="pr-status-card__row-detail">
                  {row.detail}
                </span>
              ) : null}
              {row.autoFix && forgeProject ? (
                <button
                  type="button"
                  className="pr-status-card__link"
                  aria-label={`Forge Automation for ${forgeProject}…`}
                  onClick={() => {
                    forgeLink!.onOpen();
                    forgeAutomation!.open(props.stackThread!, forgeLink!.returnFocus);
                  }}
                >
                  Forge Automation…
                </button>
              ) : null}
            </div>
          ))}
          {props.watchStopHint && stoppable ? (
            <div className="pr-status-card__caption">
              Right-click the chip to stop a watch.
            </div>
          ) : null}
        </div>
      ) : null}
      {drift.length > 0 ? (
        <div className="pr-status-card__section">
          <span className="pr-status-card__section-title">Local branch</span>
          {drift.map((row) => (
            <div className="pr-status-card__row" key={row.label}>
              <span className="pr-status-card__row-label">{row.label}</span>
              <span className="pr-status-card__row-value">{row.value}</span>
            </div>
          ))}
        </div>
      ) : null}
      {timeline.length > 0 ? (
        <div className="pr-status-card__section">
          <span className="pr-status-card__section-title">Timeline</span>
          {timeline.map((row) => (
            <div className="pr-status-card__row" key={row.label}>
              <span className="pr-status-card__row-label">{row.label}</span>
              <span className="pr-status-card__row-value">{row.value}</span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function PrStatusCard(props: PrStatusCardBodyProps) {
  return <PrStatusCardBody {...props} />;
}

function resolveDotState(
  pr: PrSummary,
  withStatusPills: boolean,
  options?: PrDetailsUnloadedOptions,
): string {
  if (isPrDetailsUnloaded(pr, options)) {
    return "unknown";
  }
  const chipState = resolveChipState(pr, options);
  const isOpen = resolveLifecycleState(pr) === "open";
  if (isOpen && !withStatusPills && pr.mergeState === "conflicting") {
    return "conflicting";
  }
  return chipState;
}

function PrStackSection({ member, pr, thread }: {
  member: CompactStackMembership;
  pr: PrSummary;
  thread?: NavigationThreadSummary;
}) {
  const navigation = useContext(StackNavigationContext);
  const baseBranch = pr.baseRefName;
  const base = baseBranch && baseBranch !== member.trunk ? member.basePr : undefined;
  const parent = thread && member.parentThreadKey ? navigation?.findThread(thread, member.parentThreadKey) : undefined;
  const parentPr = [...(parent?.prs ?? []), ...(thread?.prs ?? [])].find((candidate) =>
    baseBranch && baseBranch !== member.trunk && candidate.headRefName === baseBranch
      && stackRepository(candidate) === member.repository
      && (base ? candidate.number === base.number : member.hasOpenPr === undefined && member.position > 1));
  const basePr = parentPr ?? (base && base.branch === baseBranch ? {
    ...base, provider: pr.provider, org: pr.org, repo: pr.repo, url: "",
    state: base.checkState ?? "unknown",
  } : undefined);
  const hold = member.heldBy && stackHoldLabel(member.heldBy);
  return (
    <div className="pr-status-card__section">
      <span className="pr-status-card__section-title">Stack</span>
      <div className="pr-status-card__row">
        <span className="pr-status-card__row-label">Position</span>
        <span className="pr-status-card__row-value">{member.position} of {member.count}</span>
      </div>
      {basePr ? (
        <div className="pr-status-card__row">
          <span className="pr-status-card__row-label">Based on</span>
          <span className="pr-status-card__row-value pr-status-card__stack-base">
            <StackNode pr={basePr} />#{basePr.number}
          </span>
        </div>
      ) : null}
      {member.trunk ? (
        <div className="pr-status-card__row">
          <span className="pr-status-card__row-label">Lands in</span>
          <span className="pr-status-card__row-value">{member.trunk}</span>
        </div>
      ) : null}
      {hold ? (
        <div className="pr-status-card__row">
          <span className="pr-status-card__row-label">Merge</span>
          <span className="pr-status-card__row-value stack-display__warning">{hold}</span>
        </div>
      ) : null}
    </div>
  );
}

type PrChanges = {
  /**
   * Additions and deletions travel as a PAIR. They come from one fetch, so a
   * provider that answers with one and not the other is malformed rather than
   * partially informative — and `DiffStat` renders `+A -R` as a unit anyway.
   */
  diff?: { additions: number; deletions: number };
  files?: string;
  commits?: string;
  meter?: { additionsPercent: number };
};

function readPrChanges(pr: PrSummary): PrChanges | undefined {
  const additions = readCount(pr.additions);
  const deletions = readCount(pr.deletions);
  const changedFiles = readCount(pr.changedFiles);
  const commitCount = readCount(pr.commitCount);
  const hasDiff = additions !== undefined && deletions !== undefined;
  if (!hasDiff && changedFiles === undefined && commitCount === undefined) {
    return undefined;
  }

  const changes: PrChanges = {};
  if (changedFiles !== undefined) {
    changes.files = pluralize(changedFiles, "file");
  }
  if (commitCount !== undefined) {
    changes.commits = pluralize(commitCount, "commit");
  }
  if (!hasDiff) {
    return changes;
  }

  changes.diff = { additions, deletions };

  // The meter is the point of the section — it says "mostly deletions" before
  // anyone reads a digit — but only when something actually changed.
  const total = additions + deletions;
  if (total > 0) {
    // Floor each visible segment at 2% so a +2/-900 PR still shows green.
    const raw = (additions / total) * 100;
    const additionsPercent =
      additions > 0 && raw < 2
        ? 2
        : deletions > 0 && raw > 98
          ? 98
          : raw;
    changes.meter = { additionsPercent };
  }

  return changes;
}

type PrTimelineRow = { label: string; value: string };

/**
 * `detail` is prose, such as a thread title, that goes on its own line under
 * the row. A row's value never wraps, so prose there ran out of the card.
 */
type PrWatchRow = PrTimelineRow & { muted?: boolean; detail?: string; autoFix?: true };

/** A chip watch whose Auto-fix row says the project left the PR hands-off. */
function withHandsOff(watch: PrChipWatch | undefined, handsOff: string | undefined): PrChipWatch | undefined {
  if (!handsOff || !(watch?.autoFix || watch?.autoFixBlocked)) return watch;
  return { ...watch, autoFix: false, autoFixBlocked: { reason: "hands_off", detail: handsOff } };
}

/**
 * One row per thing that wakes the thread. The attempt is the useful number
 * after a re-run: it says which run's result the watch is waiting for.
 */
function readWatchRows(watch: PrChipWatch | undefined, now: number): PrWatchRow[] {
  if (!watch) {
    return [];
  }
  const rows: PrWatchRow[] = [];
  if (watch.ci) {
    rows.push({
      label: "Waiting for CI",
      value: watch.ci.runAttempt !== undefined
        ? `attempt ${watch.ci.runAttempt}`
        : describeCiOutcomes(watch.ci.notifyOn),
    });
  }
  if (watch.terminal) {
    rows.push({ label: "Merge or close", value: "watching" });
  }
  if (watch.mergeBuild) {
    const row = describeMergeBuildWatchRow(watch.mergeBuild, now);
    rows.push({ label: "Merge build", value: row.wakes, detail: row.status });
  }
  if (watch.autoFix) {
    rows.push({ label: "Auto-fix", value: "on", muted: true, autoFix: true });
  } else if (watch.autoFixBlocked?.reason === "paused") {
    rows.push({ label: "Auto-fix", value: "paused", muted: true, autoFix: true });
  } else if (watch.autoFixBlocked?.reason === "switched_off") {
    rows.push({ label: "Auto-fix", value: "off for this PR", muted: true, autoFix: true });
  } else if (watch.autoFixBlocked?.reason === "held") {
    rows.push({ label: "Auto-fix", value: "held", muted: true, detail: watch.autoFixBlocked.detail, autoFix: true });
  } else if (watch.autoFixBlocked?.reason === "hands_off") {
    rows.push({
      label: "Auto-fix",
      value: "hands-off",
      muted: true,
      detail: handsOffDetail(watch.autoFixBlocked.detail),
      autoFix: true,
    });
  } else if (watch.autoFixBlocked) {
    const threadTitle = watch.autoFixBlocked.threadTitle?.trim();
    rows.push({
      label: "Auto-fix",
      value: "handled elsewhere",
      muted: true,
      ...(threadTitle ? { detail: `By ${threadTitle}` } : {}),
    });
  }
  return rows;
}

/** "hands-off, labeled x" under a "hands-off" value: "Labeled x". */
export function handsOffDetail(text: string): string {
  const reason = text.replace(/^hands-off, /, "");
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}

export function describeCiOutcomes(notifyOn: readonly string[]): string {
  const success = notifyOn.includes("success");
  const failure = notifyOn.includes("failure");
  return success && failure ? "pass or fail" : success ? "pass" : "fail";
}

/**
 * The branch chip's "Behind base" and "Ahead of base" counts, named after the
 * base. Compact and Minimal density hide that chip, so this is where those
 * readers find them. A zero is shown: it is a known count, and "up to date
 * with main" is the answer the operator came for.
 */
function readBranchDriftRows(drift: PrBranchDrift | undefined): PrTimelineRow[] {
  const counts = readPrBranchDrift(drift);
  if (!counts) {
    return [];
  }
  const rows: PrTimelineRow[] = [];
  if (counts.behind !== undefined) {
    rows.push({
      label: `Behind ${counts.baseBranch}`,
      value: pluralize(counts.behind, "commit"),
    });
  }
  if (counts.ahead !== undefined) {
    rows.push({
      label: `Ahead of ${counts.baseBranch}`,
      value: pluralize(counts.ahead, "commit"),
    });
  }
  // A fork's base only moves when the operator syncs it; the upstream count
  // is the one that says how stale the branch is.
  if (counts.upstream) {
    rows.push({
      label: `Behind ${counts.upstream.branch}`,
      value: pluralize(counts.upstream.behind, "commit"),
    });
  }
  return rows;
}

/**
 * Age rows. `createdAt` is immutable, so these stay exact against the wall
 * clock without any polling — a PR nobody has refreshed in a week still reports
 * its true age.
 *
 * Every row is "<event> <duration> ago". One grammar for the whole section
 * means "Opened" says the same thing whether or not the PR has landed, instead
 * of switching to a lifespan reading the moment it merges. The lifespan is
 * still there for anyone who wants it — it is the difference between the rows.
 */
const MERGE_QUEUE_STATE_LABELS = {
  not_queued: "Not queued",
  queued: "Waiting",
  group_checks_running: "Checks running",
  merging: "Merging",
  unmergeable: "Leaving",
  removed: "Removed",
  merged_by_queue: "Merged",
} as const;

/**
 * The Merge queue section: drawn while the base branch has a queue and the
 * PR is open. A merged PR's status line already says the queue landed it.
 */
function readMergeQueueSection(
  pr: PrSummary,
  now: number,
): { title: string; rows: PrTimelineRow[]; detail?: string } | undefined {
  const queue = pr.mergeQueue;
  if (!queue || resolveLifecycleState(pr) !== "open") return undefined;
  const noun = mergeQueueNoun(queue.kind);
  const title = `${noun.charAt(0).toUpperCase()}${noun.slice(1)}${pr.baseRefName ? ` · ${pr.baseRefName}` : ""}`;
  const rows: PrTimelineRow[] = [];
  if (queue.position && (queue.state === "queued" || queue.state === "group_checks_running")) {
    rows.push({ label: "Position", value: `#${queue.position}` });
  }
  rows.push({ label: "State", value: MERGE_QUEUE_STATE_LABELS[queue.state] });
  const enqueuedAt = readTimestamp(queue.enqueuedAt);
  if (enqueuedAt !== undefined && queue.state !== "removed" && queue.state !== "not_queued") {
    rows.push({ label: "Joined", value: `${formatSpan(now - enqueuedAt)} ago` });
  }
  const removedAt = readTimestamp(queue.removedAt);
  if (queue.state === "removed" && removedAt !== undefined) {
    rows.push({ label: "Removed", value: `${formatSpan(now - removedAt)} ago` });
  }
  const detail = queue.state === "removed"
    ? describeMergeQueueRemoval(queue)
    : queue.state === "not_queued"
      ? `Merging adds it to the ${noun}.`
      : undefined;
  return { title, rows, ...(detail ? { detail } : {}) };
}

function readPrTimeline(pr: PrSummary, now: number): PrTimelineRow[] {
  const createdAt = readTimestamp(pr.createdAt);
  const lifecycleState = resolveLifecycleState(pr);
  const terminalAt =
    lifecycleState === "merged"
      ? readTimestamp(pr.mergedAt)
      : lifecycleState === "closed"
        ? readTimestamp(pr.closedAt)
        : undefined;
  const terminalLabel = lifecycleState === "merged" ? "Merged" : "Closed";

  const rows: PrTimelineRow[] = [];
  if (createdAt !== undefined) {
    rows.push({ label: "Opened", value: `${formatSpan(now - createdAt)} ago` });
  }
  if (terminalAt !== undefined) {
    rows.push({ label: terminalLabel, value: `${formatSpan(now - terminalAt)} ago` });
  }
  return rows;
}

/**
 * A peer's numbers are not ours to trust: clamp anything non-finite, negative,
 * or fractional out of the render path rather than letting it reach the DOM.
 */
function readCount(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

function readTimestamp(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value;
}

/**
 * Clock skew between a peer and this machine can make "now" precede a
 * timestamp; floor at zero so a card never reports a negative age.
 */
function formatSpan(ms: number): string {
  return formatRunningDurationMs(Math.max(0, ms));
}

function pluralize(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}
