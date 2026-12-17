import { formatTokenUsageMicrosAsUsd } from "@pwragent/shared/token-usage-pricing";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIcon,
  BellIcon,
  BranchIcon,
  ClockIcon,
  CommitIcon,
  ContinueAfterIcon,
  CopyIcon,
  DraftIcon,
  EditsIcon,
  FolderIcon,
  HourglassIcon,
  LockIcon,
  PauseIcon,
  PricingIcon,
  PullRequestIcon,
  ServerIcon,
  TodoIcon,
  WorktreeIcon,
} from "../../icons";
import { formatOpenItemCount } from "../thread-todos/open-item-summary";
import { formatBackendLabel } from "../../lib/backend-label";
import { getDesktopApi } from "../../lib/desktop-api";
import { formatExecutionModeLabel } from "../../lib/execution-mode";
import { useFederationInstanceNameLookup } from "../../lib/federation-display-label";
import { readRendererFederationLabel, readRendererFederationTarget } from "../../lib/federation-window";
import { tildifyPath } from "../../lib/tildify-path";
import {
  threadLinkNamesThisMachine,
  threadLinkReadScope,
  useThreadLinks,
  type ResolvedThreadLink,
} from "../../lib/thread-links";
import { messagingCardFact } from "../../lib/messaging-binding-display";
import { MESSAGING_PLATFORM_ICONS } from "../../lib/messaging-platform-branding";
import { formatRelativeTime } from "../navigation/thread-time";
import { prStatusLabel, resolveChipState, resolveLifecycleState } from "../pr-status/pr-chip-state";
import {
  folderAside,
  folderCountLabel,
  folderTooltipText,
  formatCompactTokens,
  readThreadInfoCost,
  readThreadInfoRow,
  threadInfoFacts,
  threadInfoOwner,
  type ThreadInfoCost,
  type ThreadInfoFacts,
  type ThreadInfoFact,
  type ThreadInfoRowFacts,
} from "./thread-info";

export type ThreadInfo = {
  facts?: ThreadInfoFacts;
  /** `missing` once no loaded row and no owner row names the thread. */
  factsState: "idle" | "loading" | "ready" | "missing";
  cost: ThreadInfoCost | { state: "idle" };
};

const IDLE: ThreadInfo = { factsState: "idle", cost: { state: "idle" } };

/**
 * A thread chip's hover card data, read when the card opens, never per
 * render. A loaded row answers at once; a thread outside the loaded rows is
 * one exact navigation read, shared with the chip's encounter cache; cost
 * is one stored-totals read, cached briefly.
 */
export function useThreadInfo(link: ResolvedThreadLink): {
  info: ThreadInfo;
  load: () => void;
} {
  const threadLinks = useThreadLinks();
  const [info, setInfo] = useState<ThreadInfo>(IDLE);
  const generation = useRef(0);
  const linkRef = useRef(link);
  linkRef.current = link;
  const identity = `${link.instanceId ?? ""}:${link.backend}:${link.threadId}`;
  useEffect(() => {
    generation.current += 1;
    setInfo(IDLE);
  }, [identity]);
  useEffect(() => () => { generation.current += 1; }, []);

  const load = useCallback(() => {
    const current = ++generation.current;
    const { link: target, windowTarget } = threadLinkReadScope(
      linkRef.current,
      threadLinks?.localInstanceId,
    );
    const api = getDesktopApi();
    const loaded = threadLinks?.readSummary?.(target);
    const settle = (patch: Partial<ThreadInfo>) => {
      if (current === generation.current) setInfo((previous) => ({ ...previous, ...patch }));
    };
    setInfo({
      ...(loaded ? { facts: threadInfoFacts(loaded) } : {}),
      // Without a read, or when it fails, the thread is unknown, not missing.
      factsState: loaded ? "ready" : api?.getNavigationQueryPage ? "loading" : "ready",
      cost: api?.readThreadFamilyPricing ? { state: "loading" } : { state: "unavailable" },
    });
    if (!loaded && api?.getNavigationQueryPage) {
      readThreadInfoRow(api, target, windowTarget).then(
        (row) => {
          if (row) void threadLinks?.hydrate?.(linkRef.current).catch(() => {});
          settle(row ? { facts: threadInfoFacts(row), factsState: "ready" } : { factsState: "missing" });
        },
        () => settle({ factsState: "ready" }),
      );
    }
    if (api?.readThreadFamilyPricing) {
      void readThreadInfoCost(api, target, threadInfoOwner(target, windowTarget))
        .then((cost) => settle({ cost }));
    }
  }, [threadLinks]);

  return { info, load };
}

function sinceLabel(timestamp: number, now: number): string {
  const label = formatRelativeTime(timestamp);
  if (label === "now" || now - timestamp < 60_000) return "now";
  // Past a week the label is a date ("Aug 16"), which takes no "ago".
  return /^\d/.test(label) ? `${label} ago` : label;
}

export function ThreadInfoCard(props: {
  link: ResolvedThreadLink;
  label: string;
  info: ThreadInfo;
  now?: number;
  /**
   * A sidebar row's card: the row's facts as icon rows in place of the
   * chip card's sections, then `actions`. The branch and PR rows are
   * pointer targets when their handlers are given.
   */
  row?: ThreadInfoRowFacts;
  actions?: ReactNode;
  onCopyBranch?: () => void;
  onCopyFolder?: () => void;
  onOpenPullRequest?: () => void;
  onShowTodos?: () => void;
  onManageContinueAfter?: () => void;
  /** The row the pointer is on in the sidebar row: its chip's card row is marked. */
  pointedFact?: ThreadInfoFact;
  /** Flips on each arrival, so the mark's one glow plays again. */
  pointedPulse?: "odd" | "even";
}) {
  const { link, info } = props;
  const now = props.now ?? Date.now();
  const instanceNames = useFederationInstanceNameLookup();
  const localInstanceId = useThreadLinks()?.localInstanceId;
  const machine = threadLinkNamesThisMachine(link, localInstanceId)
    ? "This machine"
    : link.instanceId
    ? instanceNames(link.instanceId, link.instanceLabel ?? link.instanceId).label
    : readRendererFederationTarget() ? readRendererFederationLabel() : "This machine";
  const facts = info.facts;
  const title = facts?.title?.trim() || props.label;
  const missing = info.factsState === "missing";
  const phase = missing ? "not found"
    : !facts ? undefined
    : facts.archived ? "archived"
    : facts.ownerOffline ? "offline"
    : facts.running ? "running" : "idle";
  const dot = missing || facts?.ownerOffline ? "offline"
    : facts?.archived ? "archived"
    : facts?.running ? "running" : "idle";
  const status = missing
    ? `Thread not found on ${machine === "This machine" ? "this machine" : machine ?? "its owning machine"}.`
    : !facts ? undefined
    : facts.ownerOffline ? `${machine ?? "Its machine"} is offline · last known`
    : facts.archived ? "Archived"
    : facts.running ? (facts.subAgentWorking ? "Running · sub-agent working" : "Running")
    : "Idle";
  const model = facts?.model;
  const cost = info.cost;
  // The project leads the facts, as it does on the sidebar row's card.
  const [project] = missing ? [] : facts?.folders ?? [];
  const projectAside = project ? folderAside(facts?.folders ?? [], facts?.foldersTruncated) : undefined;
  const ProjectGlyph = project?.kind === "worktree" ? WorktreeIcon : FolderIcon;

  if (props.row) {
    const rowPhase = phase === "idle"
      ? props.row.settled
        ? "settled"
        : props.row.snoozed
          ? "snoozed"
          : phase
      : phase;
    return (
      <ThreadInfoRowLayout
        row={props.row}
        title={title}
        dot={dot}
        phase={rowPhase}
        since={facts?.updatedAt
          ? facts.running && !facts.ownerOffline ? "now" : sinceLabel(facts.updatedAt, now)
          : undefined}
        subAgentWorking={facts?.subAgentWorking === true && !facts.ownerOffline}
        cost={cost}
        actions={props.actions}
        onCopyBranch={props.onCopyBranch}
        onCopyFolder={props.onCopyFolder}
        onOpenPullRequest={props.onOpenPullRequest}
        onShowTodos={props.onShowTodos}
        onManageContinueAfter={props.onManageContinueAfter}
        pointedFact={props.pointedFact}
        pointedPulse={props.pointedPulse}
      />
    );
  }

  return (
    <>
      <div className="pr-status-card__header">
        <span className="pr-status-card__eyebrow">Thread</span>
        {phase ? <span className="pr-status-card__phase">{phase}</span> : null}
      </div>
      {missing ? null : <div className="pr-status-card__title">{title}</div>}
      {project ? (
        <div className="thread-info-card__project">
          <ProjectGlyph aria-hidden="true" className="thread-info-card__project-icon" size={12} />
          <span className="thread-info-card__project-name">
            {project.label}
            {projectAside ? <span className="thread-info-card__aside">{projectAside}</span> : null}
          </span>
        </div>
      ) : null}
      {machine ? <div className="thread-info-card__machine">{machine}</div> : null}
      <div className="thread-info-card__id">{link.threadId}</div>
      {facts?.gitBranch ? (
        <div className="pr-status-card__branch">
          <BranchIcon aria-hidden="true" className="pr-status-card__branch-icon" size={11} />
          <span className="thread-info-card__branch">{facts.gitBranch}</span>
        </div>
      ) : null}
      {status ? (
        <div className="pr-status-card__status">
          <span aria-hidden="true" className={`thread-info-card__dot thread-info-card__dot--${dot}`} />
          <span>{status}</span>
        </div>
      ) : info.factsState === "loading" ? (
        <div className="pr-status-card__status" aria-busy="true">
          <span className="thread-info-card__skeleton" />
        </div>
      ) : null}
      {missing ? null : (
        <div className="pr-status-card__section">
          <span className="pr-status-card__section-title">Agent</span>
          <div className="pr-status-card__row">
            <span className="pr-status-card__row-label">Provider</span>
            <span className="pr-status-card__row-value">{formatBackendLabel(link.backend)}</span>
          </div>
          {model ? (
            <div className="pr-status-card__row">
              <span className="pr-status-card__row-label">Model</span>
              <span className="pr-status-card__row-value thread-info-card__value">
                {model}
                {facts?.reasoningEffort ? <span className="thread-info-card__aside"> · {facts.reasoningEffort}</span> : null}
              </span>
            </div>
          ) : null}
          {facts?.executionMode ? (
            <div className="pr-status-card__row">
              <span className="pr-status-card__row-label">Access</span>
              <span className="pr-status-card__row-value">{formatExecutionModeLabel(facts.executionMode)}</span>
            </div>
          ) : null}
        </div>
      )}
      {missing || cost.state === "idle" ? null : (
        <div className="pr-status-card__section">
          <span className="pr-status-card__section-title">Cost</span>
          {cost.state === "loading" ? (
            <div className="thread-info-card__cost" aria-busy="true">
              <span className="thread-info-card__skeleton thread-info-card__skeleton--big" />
            </div>
          ) : cost.state === "unavailable" ? (
            <div className="thread-info-card__note">
              {facts?.ownerOffline ? `Unavailable while ${machine ?? "its machine"} is offline.` : "Not available."}
            </div>
          ) : cost.subThreadCount > 0 ? (
            <>
              <div className="thread-info-card__cost">
                <span className="thread-info-card__cost-total">
                  {formatTokenUsageMicrosAsUsd(cost.totalMicros)}{cost.partial ? "+" : ""}
                </span>
                <span className="thread-info-card__cost-caption">
                  with {cost.subThreadCount} sub-thread{cost.subThreadCount === 1 ? "" : "s"}
                </span>
              </div>
              {cost.totalMicros > 0 ? (
                <div aria-hidden="true" className="thread-info-card__share">
                  <span className="thread-info-card__share-self"
                    style={{ width: `${(cost.ownMicros / cost.totalMicros) * 100}%` }} />
                  <span className="thread-info-card__share-sub" />
                </div>
              ) : null}
              <div className="pr-status-card__row">
                <span className="pr-status-card__row-label">This thread</span>
                <span className="pr-status-card__row-value">{formatTokenUsageMicrosAsUsd(cost.ownMicros)}</span>
              </div>
              <div className="pr-status-card__row">
                <span className="pr-status-card__row-label">Sub-threads</span>
                <span className="pr-status-card__row-value">{formatTokenUsageMicrosAsUsd(cost.totalMicros - cost.ownMicros)}</span>
              </div>
            </>
          ) : (
            <div className="thread-info-card__cost">
              <span className="thread-info-card__cost-total">
                {formatTokenUsageMicrosAsUsd(cost.ownMicros)}{cost.partial ? "+" : ""}
              </span>
              <span className="thread-info-card__cost-caption">this thread</span>
            </div>
          )}
        </div>
      )}
      {facts?.createdAt || facts?.updatedAt ? (
        <div className="pr-status-card__section">
          <span className="pr-status-card__section-title">Timeline</span>
          {facts.createdAt ? (
            <div className="pr-status-card__row">
              <span className="pr-status-card__row-label">Started</span>
              <span className="pr-status-card__row-value">{sinceLabel(facts.createdAt, now)}</span>
            </div>
          ) : null}
          {facts.updatedAt ? (
            <div className="pr-status-card__row">
              <span className="pr-status-card__row-label">Last activity</span>
              <span className="pr-status-card__row-value">
                {facts.running && !facts.ownerOffline ? "now" : sinceLabel(facts.updatedAt, now)}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** What the queue row says for each state of the thread's next message. */
const QUEUE_FACT: Record<NonNullable<ThreadInfoRowFacts["queue"]>, string> = {
  held: "Message held: open the thread to retry or delete it",
  scheduled: "Message scheduled to send",
  queued: "Message queued to send",
};

/**
 * "2 ahead of main", "2 ahead of main · 1 behind", "1 behind main", then a
 * fork's parent ("4 behind upstream/main") and commits on no remote
 * ("1 not pushed", or "1 unpublished on a detached HEAD"). A named base with
 * no drift either way reads "Even with main".
 */
function formatBaseDrift(base: NonNullable<ThreadInfoRowFacts["base"]>): string {
  let drift: string | undefined;
  if (base.ahead > 0) {
    const ahead = `${base.ahead.toLocaleString()} ahead${base.name ? ` of ${base.name}` : ""}`;
    drift = base.behind > 0 ? `${ahead} · ${base.behind.toLocaleString()} behind` : ahead;
  } else if (base.behind > 0) {
    drift = `${base.behind.toLocaleString()} behind${base.name ? ` ${base.name}` : " its base"}`;
  } else if (base.name) {
    drift = `Even with ${base.name}`;
  }
  const upstream = base.upstream
    ? `${base.upstream.behind.toLocaleString()} behind ${base.upstream.name}`
    : undefined;
  const unpushed = base.unpushed
    ? base.unpushed.detached
      ? `${base.unpushed.count.toLocaleString()} unpublished on a detached HEAD`
      : `${base.unpushed.count.toLocaleString()} not pushed`
    : undefined;
  return [drift, upstream, unpushed].filter(Boolean).join(" · ");
}

/** "Uncommitted: 3 files", "Uncommitted: 3 files (2 new)". */
function formatUncommitted(dirty: NonNullable<ThreadInfoRowFacts["dirty"]>): string {
  const files = `${dirty.files.toLocaleString()} file${dirty.files === 1 ? "" : "s"}`;
  return `Uncommitted: ${files}${dirty.untracked > 0 ? ` (${dirty.untracked.toLocaleString()} new)` : ""}`;
}

function LineCounts(props: { additions: number; deletions: number }) {
  return (
    <span className="thread-info-card__fact-meta">
      <span className="thread-info-card__add">+{props.additions.toLocaleString()}</span>
      {" "}
      <span className="thread-info-card__del">−{props.deletions.toLocaleString()}</span>
    </span>
  );
}

function ThreadInfoRowLayout(props: {
  row: ThreadInfoRowFacts;
  title: string;
  dot: string;
  phase?: string;
  since?: string;
  subAgentWorking: boolean;
  cost: ThreadInfo["cost"];
  actions?: ReactNode;
  onCopyBranch?: () => void;
  onCopyFolder?: () => void;
  onOpenPullRequest?: () => void;
  onShowTodos?: () => void;
  onManageContinueAfter?: () => void;
  pointedFact?: ThreadInfoFact;
  pointedPulse?: "odd" | "even";
}) {
  const { row, cost } = props;
  // A row is marked while the sidebar chip it answers for is pointed at.
  const fact = (name: ThreadInfoFact): { fact: ThreadInfoFact; pointed?: "odd" | "even" } => ({
    fact: name,
    ...(props.pointedFact === name ? { pointed: props.pointedPulse ?? "odd" } : {}),
  });
  // Which fact row last copied, for its brief "Copied".
  const [copied, setCopied] = useState<"branch" | "folder">();
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  // Keep the scroll container out of Tab order when all facts fit, and make it
  // keyboard-focusable only when short viewports clamp it into scrolling (WCAG 2.1.1).
  const scrollRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const syncOverflow = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    setOverflowing(element.scrollHeight > element.clientHeight + 1);
  }, []);
  useLayoutEffect(syncOverflow, [syncOverflow, props.row, props.actions, props.title]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncOverflow);
    observer.observe(element);
    return () => observer.disconnect();
  }, [syncOverflow]);
  const copyFrom = (fact: "branch" | "folder", copy: (() => void) | undefined) => copy
    ? () => {
        copy();
        setCopied(fact);
        window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => setCopied(undefined), 1200);
      }
    : undefined;
  const [primary, ...attached] = row.folders;
  const phase = props.phase ? props.phase[0].toUpperCase() + props.phase.slice(1) : undefined;
  const eyebrow = [
    phase,
    row.backendLabel,
    props.subAgentWorking ? "sub-agent working" : undefined,
    row.commandRunning ? "command running" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const pr = row.pr;
  const continueAfter = row.continueAfter;
  const continueAfterValue = continueAfter
    ? `${continueAfter.after ? "After " : ""}${continueAfter.lead}${
        continueAfter.more > 0 ? ` +${continueAfter.more.toLocaleString()}` : ""
      }`
    : undefined;
  const prState = pr ? resolveLifecycleState(pr.pr) : undefined;
  // The glyphs the row's chips use: the checkout is a folder or a worktree,
  // the branch is always a branch.
  const FolderGlyph = primary?.kind === "worktree" ? WorktreeIcon : FolderIcon;
  // This thread's own spend beside its model; the chip card has the family.
  const costLabel = cost.state === "ready"
    ? `${formatTokenUsageMicrosAsUsd(cost.ownMicros)}${cost.partial ? "+" : ""}`
    : undefined;
  const contextPercent = row.context
    ? Math.min(100, Math.max(0, row.context.totalTokens / row.context.modelContextWindow * 100))
    : 0;
  return (
    <div
      ref={scrollRef}
      className="sidebar-thread-card__scroll"
      tabIndex={overflowing ? 0 : undefined}
    >
      <div className="pr-status-card__header">
        <span className="thread-info-card__eyebrow">
          <span aria-hidden="true" className={`thread-info-card__dot thread-info-card__dot--${props.dot}`} />
          <span className="thread-info-card__eyebrow-text">{eyebrow}</span>
        </span>
        {props.since ? <span className="pr-status-card__phase">{props.since}</span> : null}
      </div>
      {/* The full title when its two-line clamp cuts it. */}
      <div
        className="pr-status-card__title tooltip-target"
        data-tooltip={props.title}
        data-tooltip-if-clipped=""
        data-tooltip-clip=""
      >
        {props.title}
      </div>
      <div className="thread-info-card__facts">
        {primary ? (
          <FactTarget
            {...fact("folder")}
            tooltip={{
              text: folderTooltipText(row.folders.map((folder) => tildifyPath(folder.path)), row.foldersTruncated),
              format: "identifier",
            }}
            shows={`${primary.label}${attached.length ? ` + ${attached[0].label}` : ""}, ${
              copied === "folder" ? "Copied" : folderCountLabel(row.folders.length, row.foldersTruncated)
            }`}
            action={`Copy ${primary.kind === "worktree" ? "worktree path" : "path"} ${primary.path}`}
            onActivate={copyFrom("folder", props.onCopyFolder)}
          >
            <FolderGlyph aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value">
              {primary.label}
              {attached.length ? <span className="thread-info-card__aside"> + {attached[0].label}</span> : null}
            </span>
            {FACT_TEXT_GAP}
            <span className="thread-info-card__fact-meta">
              {copied === "folder" ? "Copied" : (
                <>
                  {folderCountLabel(row.folders.length, row.foldersTruncated)}
                  {/* Shown on hover or focus: the row copies the path. */}
                  {props.onCopyFolder ? (
                    <CopyIcon aria-hidden="true" className="thread-info-card__copy-hint" size={11} />
                  ) : null}
                </>
              )}
            </span>
          </FactTarget>
        ) : null}
        <FactRow {...fact("machine")} tooltip={{ text: row.machine.label, clipped: true }}>
          <ServerIcon aria-hidden="true" size={13} />
          <span className="thread-info-card__fact-value" data-tooltip-clip="">{row.machine.label}</span>
          <span className="thread-info-card__fact-meta">{row.machine.local ? "this machine" : "peer"}</span>
        </FactRow>
        {row.lock ? (
          <FactRow {...fact("lock")} tooltip={row.lock.note ? { text: row.lock.note, clipped: true } : undefined}>
            <LockIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value thread-info-card__fact-value--clamp" data-tooltip-clip="">
              {row.lock.note ?? "Locked"}
            </span>
            {FACT_TEXT_GAP}
            {/* A note fills the value, so the meta says what it is. */}
            <span className="thread-info-card__fact-meta">{row.lock.note ? "locked" : null}</span>
          </FactRow>
        ) : null}
        {row.movedTo ? (
          <FactRow {...fact("moved")} tooltip={{ text: `Moved to ${row.movedTo}`, clipped: true }}>
            <ServerIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value" data-tooltip-clip="">Moved to {row.movedTo}</span>
            <span />
          </FactRow>
        ) : null}
        {row.branch ? (
          <FactTarget
            {...fact("branch")}
            tooltip={{ text: row.branch.name, clipped: true, format: "identifier" }}
            shows={`${row.branch.name}, ${copied === "branch" ? "Copied" : row.branch.kind}`}
            action="Copy branch name"
            onActivate={copyFrom("branch", props.onCopyBranch)}
          >
            <BranchIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value thread-info-card__fact-value--mono" data-tooltip-clip="">
              {row.branch.name}
            </span>
            {FACT_TEXT_GAP}
            <span className="thread-info-card__fact-meta">
              {copied === "branch" ? "Copied" : (
                <>
                  {row.branch.kind}
                  {/* Shown on hover or focus: the row copies the name. */}
                  {props.onCopyBranch ? (
                    <CopyIcon aria-hidden="true" className="thread-info-card__copy-hint" size={11} />
                  ) : null}
                </>
              )}
            </span>
          </FactTarget>
        ) : null}
        {row.base ? (
          <FactRow {...fact("base")}>
            <CommitIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value thread-info-card__fact-value--wrap">
              {formatBaseDrift(row.base)}
            </span>
            {row.base.diff ? (
              <LineCounts
                additions={row.base.diff.additions}
                deletions={row.base.diff.deletions}
              />
            ) : <span />}
          </FactRow>
        ) : null}
        {row.dirty ? (
          <FactRow {...fact("dirty")}>
            <EditsIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value">{formatUncommitted(row.dirty)}</span>
            {row.dirty.additions > 0 || row.dirty.deletions > 0 ? (
              <LineCounts
                additions={row.dirty.additions}
                deletions={row.dirty.deletions}
              />
            ) : <span />}
          </FactRow>
        ) : null}
        {row.todos ? (
          <FactTarget
            {...fact("todos")}
            tooltip={{ text: row.todos.lead, clipped: true }}
            shows={`${row.todos.lead}, ${formatOpenItemCount(row.todos)}`}
            action={`Show ${row.todos.noun}s${
              row.todos.unread > 0 ? `, ${row.todos.unread.toLocaleString()} unread` : ""
            }`}
            onActivate={props.onShowTodos}
          >
            <TodoIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value thread-info-card__fact-value--clamp" data-tooltip-clip="">
              {row.todos.lead}
            </span>
            {FACT_TEXT_GAP}
            <span
              className={`thread-info-card__fact-meta${
                row.todos.unread > 0 ? " thread-info-card__fact-meta--unread" : ""
              }`}
            >
              {formatOpenItemCount(row.todos)}
            </span>
          </FactTarget>
        ) : null}
        {continueAfter && continueAfterValue ? (
          <FactTarget
            {...fact("continueAfter")}
            tooltip={{ text: continueAfter.details }}
            shows={`${continueAfterValue}, ${continueAfter.status}`}
            action="Manage Continue After"
            onActivate={props.onManageContinueAfter}
          >
            <ContinueAfterIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value thread-info-card__fact-value--clamp">
              {continueAfter.after ? <span className="thread-info-card__aside">After </span> : null}
              {continueAfter.lead}
              {continueAfter.more > 0 ? (
                <span className="thread-info-card__aside"> +{continueAfter.more.toLocaleString()}</span>
              ) : null}
            </span>
            {FACT_TEXT_GAP}
            <span
              className={`thread-info-card__fact-meta${
                continueAfter.alert ? " thread-info-card__fact-meta--unread" : ""
              }`}
            >
              {continueAfter.status}
            </span>
          </FactTarget>
        ) : null}
        {row.queue ? (
          <FactRow {...fact("queue")}>
            {row.queue === "held" ? <PauseIcon aria-hidden="true" size={13} />
              : row.queue === "scheduled" ? <ClockIcon aria-hidden="true" size={13} />
              : <HourglassIcon aria-hidden="true" size={13} />}
            <span className="thread-info-card__fact-value thread-info-card__fact-value--wrap">
              {QUEUE_FACT[row.queue]}
            </span>
            <span />
          </FactRow>
        ) : null}
        {row.draft ? (
          <FactRow {...fact("draft")}>
            <DraftIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value">Unsent text in the composer</span>
            <span />
          </FactRow>
        ) : null}
        {row.woke ? (
          <FactRow {...fact("woke")}>
            <BellIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value">Woke from snooze</span>
            <span />
          </FactRow>
        ) : null}
        {pr ? (
          <FactTarget
            {...fact("pr")}
            shows={`#${pr.pr.number}${pr.more > 0 ? ` +${pr.more}` : ` · ${prStatusLabel(pr.pr)}`}, ${prState}`}
            action={pr.more > 0
              ? `Show ${pr.more + 1} pull requests, #${pr.pr.number} leading`
              : `Open pull request #${pr.pr.number}`}
            onActivate={props.onOpenPullRequest}
          >
            <PullRequestIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value">
              <span
                aria-hidden="true"
                className={`thread-info-card__pr-dot pr-status-card__dot--${resolveChipState(pr.pr)}`}
              />
              #{pr.pr.number}
              {pr.more > 0 ? (
                <span className="thread-info-card__aside"> +{pr.more}</span>
              ) : ` · ${prStatusLabel(pr.pr)}`}
            </span>
            {FACT_TEXT_GAP}
            <span className="thread-info-card__fact-meta">{prState}</span>
          </FactTarget>
        ) : null}
        {row.messaging?.map((binding) => {
          const PlatformIcon = MESSAGING_PLATFORM_ICONS[binding.platform];
          return (
            <FactRow
              key={binding.bindingId}
              {...fact(messagingCardFact(binding.bindingId))}
              tooltip={{ text: binding.details }}
            >
              {PlatformIcon ? <PlatformIcon size={13} /> : (
                <span aria-hidden="true" className="thread-info-card__platform">{binding.platform.slice(0, 2)}</span>
              )}
              <span className="thread-info-card__fact-value thread-info-card__fact-value--clamp">
                {binding.within ? <span className="thread-info-card__aside">{binding.within} / </span> : null}
                {binding.leaf}
              </span>
              {FACT_TEXT_GAP}
              <span className="thread-info-card__fact-meta">{binding.kind}</span>
            </FactRow>
          );
        })}
        {row.model ? (
          <FactRow {...fact("model")} tooltip={{ text: row.model, clipped: true }}>
            <PricingIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value" data-tooltip-clip="">{row.model}</span>
            <span className="thread-info-card__fact-meta">
              {cost.state === "loading" ? <span className="thread-info-card__skeleton thread-info-card__skeleton--small" /> : costLabel}
            </span>
          </FactRow>
        ) : null}
        {row.context ? (
          <FactRow {...fact("context")}>
            <ActivityIcon aria-hidden="true" size={13} />
            <span className="thread-info-card__fact-value">
              Context {formatCompactTokens(row.context.totalTokens)} of {formatCompactTokens(row.context.modelContextWindow)}
              <span aria-hidden="true" className="thread-info-card__share thread-info-card__context">
                <span
                  className="thread-info-card__context-used"
                  style={{ width: `${contextPercent}%` }}
                />
                {row.context.compactAtPercent !== undefined ? (
                  <span
                    className="thread-info-card__context-mark"
                    style={{ left: `${row.context.compactAtPercent}%` }}
                  />
                ) : null}
              </span>
            </span>
            <span className="thread-info-card__fact-meta">{Math.round(contextPercent)}%</span>
          </FactRow>
        ) : null}
      </div>
      {props.actions}
    </div>
  );
}

/** A fact row that is also a pointer shortcut, like the card's actions. */
/**
 * A space between a row's value and its meta. The grid draws no box for it,
 * but text-based readers, like axe's Label in Name check, then see
 * "feat/x worktree" rather than "feat/xworktree".
 */
const FACT_TEXT_GAP = " ";

/**
 * A fact row that acts. Its name starts with the row's visible text (WCAG
 * 2.5.3, Label in Name: voice control users say what they see), then says
 * what activating it does.
 */
function FactTarget(props: {
  fact: ThreadInfoFact;
  pointed?: "odd" | "even";
  tooltip?: FactTooltip;
  shows: string;
  action: string;
  onActivate?: () => void;
  children: ReactNode;
}) {
  if (!props.onActivate) {
    return <FactRow fact={props.fact} pointed={props.pointed} tooltip={props.tooltip}>{props.children}</FactRow>;
  }
  return (
    <button
      aria-label={`${props.shows}. ${props.action}`}
      className={factClassName(props.pointed, "thread-info-card__fact thread-info-card__fact--target", props.tooltip)}
      data-fact={props.fact}
      {...factTooltipAttributes(props.tooltip)}
      tabIndex={-1}
      type="button"
      onClick={props.onActivate}
    >
      {props.children}
    </button>
  );
}

function FactRow(props: {
  fact: ThreadInfoFact;
  pointed?: "odd" | "even";
  tooltip?: FactTooltip;
  children: ReactNode;
}) {
  return (
    <div
      className={factClassName(props.pointed, "thread-info-card__fact", props.tooltip)}
      data-fact={props.fact}
      {...factTooltipAttributes(props.tooltip)}
    >
      {props.children}
    </div>
  );
}

/**
 * What a row holds that the card does not show: a folder's path, a
 * binding's full names. `clipped` shows it only while the row's
 * `data-tooltip-clip` text is cut short, so a tooltip never repeats what
 * the row already says. `format: "identifier"` draws a branch or paths mono,
 * wrapped between segments (`data-tooltip-format`, `IdentifierTooltipText`).
 */
type FactTooltip = { text: string; clipped?: boolean; format?: "identifier" };

function factTooltipAttributes(tooltip: FactTooltip | undefined): Record<string, string> {
  if (!tooltip?.text) return {};
  return {
    "data-tooltip": tooltip.text,
    ...(tooltip.clipped ? { "data-tooltip-if-clipped": "" } : {}),
    ...(tooltip.format ? { "data-tooltip-format": tooltip.format } : {}),
  };
}

function factClassName(pointed: "odd" | "even" | undefined, base: string, tooltip?: FactTooltip): string {
  const withTooltip = tooltip?.text ? `${base} tooltip-target` : base;
  return pointed
    ? `${withTooltip} thread-info-card__fact--pointed thread-info-card__fact--pointed-${pointed}`
    : withTooltip;
}
