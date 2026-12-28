import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import {
  navigationThreadInAttentionScope,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { resolveLandedPullRequest } from "@pwragent/shared/landed-pull-request";
import {
  formatSnoozeWakeTime,
  isThreadSnoozed,
  isThreadWoken,
} from "@pwragent/shared/contracts/thread-snooze";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import {
  BanIcon,
  BellIcon,
  BranchIcon,
  ClockIcon,
  ContinueAfterIcon,
  DraftIcon,
  FolderIcon,
  PauseIcon,
  MoonIcon, TerminalIcon,
  TodoIcon,
  WorktreeIcon,
} from "../../icons";
import { useThreadProviderLabel } from "../../lib/thread-provider-label";
import { useProviderChipNeeded } from "./provider-chip-visibility";
import { copyText } from "../../lib/copy-text";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { useThreadTodosForKey } from "../thread-todos/useThreadTodos";
import { useThreadTodoReveal } from "../thread-todos/thread-todo-reveal";
import {
  isBlockingWait,
  leadingOperatorWait,
  operatorWaitLabel,
  type OperatorWait,
} from "@pwragent/shared/operator-waits";
import { useOperatorWaitsContext } from "../operator-requests/useOperatorRequests";
import {
  readThreadDependencyIndicator,
  type ThreadDependencyIndicator,
  useThreadDependencyIndicatorsContext,
} from "../thread-dependencies/useThreadDependencyIndicators";
import { InstanceChip } from "../federation/InstanceGlyph";
import { useAllMachinesViewContext } from "../federation/AllMachinesControls";
import { reservePlainTooltipRequest, useViewportTooltip } from "../../lib/useViewportTooltip";
import type { ThreadQueuedMessageState } from "../../lib/useThreadQueuedMessageIndicators";
import { AgentThreadChip } from "./AgentThreadChip";
import {
  applyHeldThreadWorkProgress,
  extractThreadWorkProgress,
  resolveHeldValue,
} from "./thread-row-work-progress";
import { useThreadCheckIn } from "./use-thread-check-in";
import { folderListTruncated } from "../thread-detail/thread-info";

const NO_WAITS: OperatorWait[] = [];

type ThreadMetaChipsProps = {
  hasApprovalRequest?: boolean;
  /**
   * Unsent composer text is parked on this thread. Distinct from "Queued" and
   * "Scheduled", which are messages already committed to send — a draft is
   * work the operator has not decided to send at all, and is the one pending
   * state nothing else will ever clear for them.
   */
  hasUnsentDraft?: boolean;
  /** A shell is alive for this thread — the row is how you find it again. */
  hasIntegratedTerminal?: boolean;
  hasInputRequest?: boolean;
  /**
   * When set, renders the "Held" (waiting on the operator to retry or
   * delete), "Scheduled" (future send time) or "Queued" (waiting on the
   * active turn) chip. Resolved upstream so a thread with several pending
   * states shows only the highest-priority one.
   */
  queuedMessageState?: ThreadQueuedMessageState;
  includeLinkedDirectories?: boolean;
  linkedDirectoryMode?: "label" | "kind";
  /**
   * Optional per-surface chip trimming. Defaults keep every chip, so the
   * thread list is unaffected; the Star Map uses it to let an operator
   * choose how dense a card should be.
   */
  chipVisibility?: {
    /** Backend/provider chip. */
    provider?: boolean;
    /** Git branch chip. */
    branch?: boolean;
    /** Cap on linked-directory chips (undefined shows all). */
    maxLinkedDirectories?: number;
  };
  /**
   * Suppresses the owning-instance chip for surfaces that already carry
   * that identity (the Star Map groups cards under their instance and
   * watermarks them), where a per-card machine name is pure noise.
   */
  hideInstanceChip?: boolean;
  /**
   * The row's own hover card shows the folders, branch, Git state (drift,
   * uncommitted and unpushed work), to-dos and waits, Continue After, a
   * queued or held message, a check-in, an unsent draft and a wake from Snooze (sidebar
   * rows; the card's settle row says when a snoozed thread wakes), so a
   * tooltip beside that card repeats it:
   * those chips show theirs only for keyboard focus. Surfaces without that
   * card keep the tooltips.
   */
  detailsInThreadCard?: boolean;
  /**
   * PR chips, slotted into the flow right after the linked-directory
   * chips and BEFORE the branch chip. The owner (ThreadRow) still
   * renders them — this slot only fixes their position: provider +
   * location are short fixed-width chips, PR chips are the actionable
   * work product, and the branch is the longest, least-scanned string,
   * so packing PRs before it keeps them on the first chip line instead
   * of trailing the row.
   */
  prChips?: ReactNode;
  /**
   * Show the git chips (branch, uncommitted, unpushed) and the to-do count
   * as they were when this became true, until it turns false. The thread
   * list sets it while a thread is mid-turn and not the open thread: an
   * agent edits, commits and pushes many times a turn, and each change
   * resized the row and moved every row below it. Chips that wait on the
   * operator stay live.
   */
  holdWorkProgress?: boolean;
  /** Single renderer snooze wake clock timestamp, when supplied by the sidebar. */
  snoozeClockNow?: number;
  thread: NavigationThreadSummary;
};

type ThreadMetaChipItems = {
  waits: OperatorWait[];
  openWait?: (wait: OperatorWait) => void;
  openTodos: ThreadTodo[];
  unreadItemCount: number;
  dependency?: ThreadDependencyIndicator;
  openContinueAfter?: (thread: NavigationThreadSummary) => void;
};

type ChipTooltipRequest = { target: HTMLElement; content: string; order: number };

function ThreadMetaTooltip({ request, dismiss }: {
  request: ChipTooltipRequest;
  dismiss: (target: HTMLElement) => void;
}) {
  const { show, tooltipNode } = useViewportTooltip({ className: "viewport-tooltip", onDismiss: dismiss });
  useLayoutEffect(() => {
    show(request.target, request.content, request.order);
  }, [request, show]);
  return tooltipNode;
}

/**
 * `value`, or while `hold` is true, the value last committed before it
 * became true. A row that mounts held has nothing older to show, so it
 * shows its first value.
 */
function useHeldWhile<T>(value: T, hold: boolean): T {
  const committed = useRef(value);
  const shown = resolveHeldValue(committed.current, value, hold);
  // Only a committed render updates what a later hold shows.
  useLayoutEffect(() => {
    committed.current = shown;
  });
  return shown;
}

function useHeldWorkProgressThread(
  thread: NavigationThreadSummary,
  hold: boolean,
): NavigationThreadSummary {
  const held = useHeldWhile(extractThreadWorkProgress(thread), hold);
  // Every other field stays live: identity, PRs, federation, agent.
  return useMemo(
    () => applyHeldThreadWorkProgress(thread, held, hold),
    [hold, held, thread],
  );
}

export function ThreadMetaChips(props: ThreadMetaChipsProps) {
  const holdWorkProgress = props.holdWorkProgress === true;
  const thread = useHeldWorkProgressThread(props.thread, holdWorkProgress);
  const itemThreadKey = threadSummaryIdentityKey(props.thread);
  const openTodos = useHeldWhile(useThreadTodosForKey(itemThreadKey), holdWorkProgress);
  const context = useOperatorWaitsContext();
  const waits = context?.waitsByThreadKey.get(itemThreadKey) ?? NO_WAITS;
  const dependencies = useThreadDependencyIndicatorsContext();
  // Seen keys belong to the whole operator queue. A different thread becoming
  // seen changes no chip here. Project freshness before the memo boundary;
  // keep the actual waits, cards and actions so their updates still propagate.
  let unreadItemCount = 0;
  if (context) {
    for (const wait of waits) if (!context.seenKeys.has(wait.key)) unreadItemCount++;
    for (const todo of openTodos) if (!context.seenKeys.has(operatorTodoItemKey(todo.id))) unreadItemCount++;
  }
  return <ThreadMetaChipsContent
    {...props}
    thread={thread}
    waits={waits}
    openWait={context?.openWait}
    openTodos={openTodos}
    unreadItemCount={unreadItemCount}
    dependency={readThreadDependencyIndicator(dependencies, props.thread)}
    openContinueAfter={dependencies?.open}
  />;
}

/** Its own component, so only a thread with a check-in keeps a clock. */
function CheckInChip(props: {
  thread: NavigationThreadSummary;
  onShowTooltip: (event: SyntheticEvent<HTMLElement>, content: () => string) => void;
  onLeave: (event: SyntheticEvent<HTMLElement>) => void;
}) {
  const checkIn = useThreadCheckIn(props.thread);
  if (!checkIn) return null;
  return (
    <span
      aria-label={checkIn.detail}
      role="img"
      className="thread-row__chip thread-row__chip--check-in thread-row__chip--persistent"
      data-card-fact="checkIn"
      onMouseEnter={(event) => props.onShowTooltip(event, () => checkIn.detail)}
      onMouseLeave={props.onLeave}
    >
      <span aria-hidden="true" className="thread-row__chip-icon">
        <ClockIcon size={12} />
      </span>
      <span className="thread-row__chip-label">{checkIn.label}</span>
    </span>
  );
}

const ThreadMetaChipsContent = memo(function ThreadMetaChipsContent({
  hasApprovalRequest = false,
  hasUnsentDraft = false,
  hasIntegratedTerminal = false,
  hasInputRequest = false,
  queuedMessageState,
  includeLinkedDirectories = false,
  linkedDirectoryMode = "label",
  hideInstanceChip = false,
  detailsInThreadCard = false,
  prChips,
  chipVisibility,
  snoozeClockNow,
  thread,
  waits,
  openWait,
  openTodos,
  unreadItemCount,
  dependency,
  openContinueAfter,
}: ThreadMetaChipsProps & ThreadMetaChipItems) {
  const providerChipNeeded = useProviderChipNeeded(thread.source, thread.model);
  const providerLabel = useThreadProviderLabel(thread);
  const allMachinesCtx = useAllMachinesViewContext();
  const showProvider = (chipVisibility?.provider ?? true) && providerChipNeeded;
  const showBranch = chipVisibility?.branch ?? true;
  const maxLinkedDirectories = chipVisibility?.maxLinkedDirectories;
  // Chips share a portal that mounts only on hover or focus. A late leave or
  // blur from one chip must not dismiss the tooltip taken by another.
  const [tooltip, setTooltip] = useState<ChipTooltipRequest | null>(null);
  const dismissTooltip = useCallback((target: HTMLElement): void => {
    setTooltip((current) => current?.target === target ? null : current);
  }, []);
  const showTooltip = (target: HTMLElement, content: string): void => {
    setTooltip({ target, content, order: reservePlainTooltipRequest() });
  };
  const leaveTooltip = (event: SyntheticEvent<HTMLElement>): void => {
    dismissTooltip(event.currentTarget);
  };
  // Where the row's card shows a chip's facts, the pointer gets the card and
  // keyboard focus, which closes that card, still gets the tooltip.
  const showCardFactTooltip = (event: SyntheticEvent<HTMLElement>, content: () => string): void => {
    if (detailsInThreadCard && (event.type !== "focus" || !event.currentTarget.matches(":focus-visible"))) return;
    showTooltip(event.currentTarget, content());
  };
  const revealTodos = useThreadTodoReveal();
  // Queue entries carry the same owner identity as navigation. The session's
  // own approval and input flags still show when the queue has no matching wait.
  const leadWait = leadingOperatorWait(waits);
  // Questions rank after every blocking wait, so a question lead means the
  // thread waits only on questions, and the lead is the newest.
  const openQuestion = leadWait?.kind === "question" ? openWait : undefined;
  const waitTooltipText = (): string => openQuestion
    ? `${formatWaitTooltip(waits)}\nClick to show the latest question`
    : formatWaitTooltip(waits);
  // The row would open the thread at its bottom; the chip opens the
  // question's card.
  const openLeadQuestion = (event: SyntheticEvent<HTMLElement>): void => {
    if (!openQuestion || !leadWait) return;
    event.preventDefault();
    event.stopPropagation();
    leaveTooltip(event);
    openQuestion(leadWait);
  };
  // Continue After registrations on this thread. The chip opens the dialog
  // wherever one can open, and is a plain status marker elsewhere.
  const dependencyTooltipText = dependency
    ? openContinueAfter ? `${dependency.tooltip}\nClick to manage` : dependency.tooltip
    : "";
  const openItemCount = openTodos.length + waits.length;
  // With one wait and no cards, the wait chip already names the only open
  // item. The count chip would repeat it, so the wait chip carries the item's
  // unread state instead.
  const leadWaitIsOnlyItem = openTodos.length === 0 && waits.length === 1;
  const leadWaitUnread = leadWaitIsOnlyItem && unreadItemCount > 0;
  // "to-do" while only cards are open, so the chip names what it counts.
  const openItemNoun = waits.length === 0 ? "to-do" : "item";
  // The row would open the thread as it was left; the chip also brings its
  // cards into view, as a collapsed stack or another rail lens would hide them.
  const openTodoCards = revealTodos ? (event: SyntheticEvent<HTMLElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    leaveTooltip(event);
    revealTodos(thread);
  } : undefined;
  const todoTooltipText = (): string => formatTodoTooltip(
    [...waits.map((wait) => wait.title), ...openTodos.map((todo) => todo.title)],
    openItemNoun,
    unreadItemCount,
  ) + (openTodoCards ? "\nClick to show" : "");
  const branchChip = thread.gitBranch ?? thread.observedGitBranch;
  const gitWorking = thread.gitWorkingState;
  const currentBranch =
    thread.observedGitBranch?.trim() || thread.gitBranch?.trim();
  const landedPr = useMemo(
    () => resolveLandedPullRequest({
      prs: thread.prs,
      gitWorkingState: gitWorking,
      branch: currentBranch,
      repositoryKey: thread.primaryGitRepository,
    }),
    [currentBranch, gitWorking, thread.primaryGitRepository, thread.prs],
  );
  const branchTooltip = useMemo(
    () => branchChip ? formatBranchTooltip(branchChip, gitWorking, landedPr) : undefined,
    [branchChip, gitWorking, landedPr],
  );
  const hasDirtyState = Boolean(
    gitWorking &&
      (gitWorking.dirtyFiles > 0 ||
        gitWorking.dirtyAdditions > 0 ||
        gitWorking.dirtyDeletions > 0),
  );
  const hasDirtyLineStats = Boolean(
    gitWorking &&
      (gitWorking.dirtyAdditions > 0 || gitWorking.dirtyDeletions > 0),
  );
  const hasUntracked = Boolean(gitWorking && gitWorking.untrackedFiles > 0);
  const dirtyTooltip = gitWorking
    ? [
        hasDirtyState
          ? hasDirtyLineStats
            ? `Uncommitted changes: ${gitWorking.dirtyFiles} file${
                gitWorking.dirtyFiles === 1 ? "" : "s"
              }, +${gitWorking.dirtyAdditions.toLocaleString()}, -${gitWorking.dirtyDeletions.toLocaleString()}`
            : `Uncommitted changes: ${gitWorking.dirtyFiles} file${
                gitWorking.dirtyFiles === 1 ? "" : "s"
              }`
          : undefined,
        hasUntracked
          ? `${gitWorking.untrackedFiles} untracked file${
              gitWorking.untrackedFiles === 1 ? "" : "s"
            }`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n")
    : "";
  const unpushedCount = landedPr ? 0 : (gitWorking?.unpushedCommits ?? 0);
  const unpushedTooltip = `${unpushedCount} commit${
    unpushedCount === 1 ? "" : "s"
  } not pushed to a remote`;
  const detachedAheadCount = landedPr ? 0 : (gitWorking?.baseAheadCommitCount ?? 0);
  const hasDetachedUnpublishedWork =
    currentBranch === "HEAD" &&
    unpushedCount > 0 &&
    detachedAheadCount > 0;
  const detachedUnpublishedTooltip = hasDetachedUnpublishedWork
    ? formatDetachedUnpublishedTooltip({
        aheadCount: detachedAheadCount,
        baseBranch: gitWorking?.baseBranch,
        behindCount: gitWorking?.baseBehindCommitCount,
        unpushedCount,
      })
    : "";
  const linkedDirectoryChips = includeLinkedDirectories
    ? thread.linkedDirectories.length > 0
      ? linkedDirectoryMode === "kind"
        ? [
            ...new Map(
              thread.linkedDirectories.map((directory) => [
                directory.kind,
                // Icon-only: the worktree/local distinction is a glyph, not
                // a word (2026-08 density pass — the literal "worktree"
                // pill was the widest fixed chip on every row). The
                // aria-label + copy tooltip still spell it out.
                (
                  <CopyableThreadChip
                    aria-label={
                      directory.kind === "worktree"
                        ? `Copy path for worktree ${directory.label}`
                        : `Copy local path for ${directory.label}`
                    }
                    key={`${thread.id}:${directory.kind}:location-kind`}
                    className="thread-row__chip thread-row__chip--location path-copy-target tooltip-target"
                    cardFact="folder"
                    hoverTooltip={!detailsInThreadCard}
                    value={
                      directory.kind === "worktree"
                        ? directory.worktreePath ?? directory.path
                        : directory.path
                    }
                  >
                    <span aria-hidden="true" className="thread-row__chip-icon">
                      {directory.kind === "worktree" ? (
                        <WorktreeIcon size={12} />
                      ) : (
                        <FolderIcon size={12} />
                      )}
                    </span>
                  </CopyableThreadChip>
                ),
              ]),
            ).values(),
          ]
        : [...thread.linkedDirectories.map((directory) => {
            const copyPath =
              directory.kind === "worktree"
                ? directory.worktreePath ?? directory.path
                : directory.path;
            return (
              <CopyableThreadChip
                aria-label={
                  directory.kind === "worktree"
                    ? `Copy path for worktree ${directory.label}`
                    : `Copy path for ${directory.label}`
                }
                key={`${thread.id}:${directory.id}:root`}
                className="thread-row__chip path-copy-target tooltip-target"
                cardFact="folder"
                hoverTooltip={!detailsInThreadCard}
                value={copyPath}
              >
                <span aria-hidden="true" className="thread-row__chip-icon">
                  {directory.kind === "worktree" ? <WorktreeIcon size={12} /> : <FolderIcon size={12} />}
                </span>
                <span className="thread-row__chip-label">{directory.label}</span>
              </CopyableThreadChip>
            );
          }),
          // The owner sends at most 16 folders; say that the row lists only some.
          ...(folderListTruncated(thread) ? [(
            <span
              key={`${thread.id}:more-folders`}
              className="thread-row__chip thread-row__chip--muted"
              data-card-fact="folder"
            >
              <span aria-hidden="true" className="thread-row__chip-icon"><FolderIcon size={12} /></span>
              <span className="thread-row__chip-label">+ more</span>
            </span>
          )] : [])]
      : (
          <span className="thread-row__chip thread-row__chip--muted">
            No linked directory
          </span>
        )
    : null;

  // The instance chip appears in the main window for remote threads and in the
  // All Machines viewer window for every thread (including local ones). A
  // single-peer federation window is already branded with its peer's identity,
  // so per-row chips there would be pure noise.
  const instanceChip =
    !hideInstanceChip && !readRendererFederationTarget()
      ? thread.federation
        ? (
            <InstanceChip
              icon={thread.federation.celestialIcon}
              instanceId={
                thread.federation.ref.target.scope === "remote"
                  ? thread.federation.ref.target.instanceId
                  : ""
              }
              label={thread.federation.instanceLabel}
            />
          )
        : allMachinesCtx?.localMachine
          ? (
              <InstanceChip
                icon={allMachinesCtx.localMachine.icon}
                instanceId={allMachinesCtx.localMachine.instanceId ?? ""}
                label={allMachinesCtx.localMachine.label}
              />
            )
          : null
      : null;

  // Returns a fragment (no wrapping container) so the chips flow as
  // direct siblings inside the row's single .thread-row__chips
  // flex-wrap container, alongside PR / binding / reaction chips.
  return (
    <>
      {instanceChip}

      {showProvider ? (
        <span className="thread-row__chip thread-row__chip--backend">
          {providerLabel}
        </span>
      ) : null}

      {thread.agent ? <AgentThreadChip threadRow /> : null}

      {navigationThreadInAttentionScope(thread, "failed", { now: snoozeClockNow ?? Date.now() }) ? (
        // Until the thread is read, and through Snooze only for a failure
        // since it was snoozed: the Failed count's own rule, so they agree.
        <span
          aria-label="A turn failed"
          role="img"
          className="thread-row__chip thread-row__chip--failed thread-row__chip--persistent thread-row__chip--essential"
          // The thread card carries no failure fact, so the chip keeps its own tooltip there too.
          onMouseEnter={(event) => showTooltip(event.currentTarget, "A turn failed. Open the thread to see the error.")}
          onMouseLeave={leaveTooltip}
        >
          <BanIcon size={11} strokeWidth={2.5} />
          Failed
        </span>
      ) : null}

      {/* The owner's mark covers a peer's held message and one this window
          never queued; the window's own queue covers a failed send. */}
      {queuedMessageState === "held" || thread.queueHeld === true ? (
        <span
          aria-label="A message is held"
          role="img"
          data-card-fact="queue"
          className="thread-row__chip thread-row__chip--held thread-row__chip--persistent thread-row__chip--essential"
          onMouseEnter={(event) => showCardFactTooltip(event, () => "A message is held. Open the thread to retry or delete it.")}
          onMouseLeave={leaveTooltip}
        >
          <PauseIcon size={11} strokeWidth={2.5} />
          Held
        </span>
      ) : queuedMessageState === "scheduled" ? (
        <span
          aria-label="A message is scheduled to send"
          role="img"
          data-card-fact="queue"
          className="thread-row__chip thread-row__chip--scheduled thread-row__chip--persistent"
          onMouseEnter={(event) => showCardFactTooltip(event, () => "A message is scheduled to send")}
          onMouseLeave={leaveTooltip}
        >
          Scheduled
        </span>
      ) : queuedMessageState === "queued" ? (
        <span
          aria-label="A message is queued to send"
          role="img"
          data-card-fact="queue"
          className="thread-row__chip thread-row__chip--queued thread-row__chip--persistent"
          onMouseEnter={(event) => showCardFactTooltip(event, () => "A message is queued to send")}
          onMouseLeave={leaveTooltip}
        >
          Queued
        </span>
      ) : null}

      {hasUnsentDraft ? (
        <span
          // Deliberately does NOT contain the word "reply". Playwright's
          // `getByLabel` is a substring match, and 31 specs across 23 files
          // drive the composer with `getByLabel("Reply")` — an
          // "Unsent draft reply" label made every one of them a strict-mode
          // violation the moment a thread had a draft. See "E2E Locator
          // Hygiene Around Global Chrome" in apps/desktop/AGENTS.md.
          aria-label="Unsent draft"
          // Without an explicit role this is a generic element, where
          // `aria-label` is prohibited and silently dropped — the chip would
          // announce as its visible "Draft" text and the fuller label would
          // never be heard. Same reason the pin and terminal markers below
          // carry one.
          role="img"
          className="thread-row__chip thread-row__chip--draft thread-row__chip--persistent"
          data-card-fact="draft"
          data-thread-draft="unsent"
          onMouseEnter={(event) => showCardFactTooltip(
            event,
            () => "Unsent draft\nThis thread has composer text you have not sent.",
          )}
          onMouseLeave={leaveTooltip}
        >
          <span aria-hidden="true" className="thread-row__chip-icon">
            <DraftIcon size={12} />
          </span>
          <span className="thread-row__chip-label">Draft</span>
        </span>
      ) : null}

      {leadWait ? (
        <span
          aria-label={`${operatorWaitLabel(leadWait)}: ${leadWait.title}${leadWaitUnread ? ", unread" : ""}`}
          role={openQuestion ? "button" : "img"}
          tabIndex={openQuestion ? 0 : undefined}
          data-card-fact="todos"
          className={`thread-row__chip thread-row__chip--essential ${
            isBlockingWait(leadWait) ? "thread-row__chip--approval" : "thread-row__chip--question"
          }${leadWaitUnread ? " is-unread" : ""}`}
          data-thread-wait={leadWait.kind}
          data-unread={leadWaitUnread ? unreadItemCount : undefined}
          onBlur={openQuestion ? leaveTooltip : undefined}
          onClick={openQuestion ? openLeadQuestion : undefined}
          onFocus={openQuestion
            ? (event) => showCardFactTooltip(event, waitTooltipText)
            : undefined}
          onKeyDown={openQuestion ? (event) => {
            if (event.key === "Enter" || event.key === " ") openLeadQuestion(event);
          } : undefined}
          onMouseEnter={(event) => showCardFactTooltip(event, waitTooltipText)}
          onMouseLeave={leaveTooltip}
        >
          {operatorWaitLabel(leadWait)}
        </span>
      ) : null}

      {openItemCount > 0 && !leadWaitIsOnlyItem ? (
        <span
          aria-label={`${openItemCount} open ${openItemNoun}${openItemCount === 1 ? "" : "s"}${
            unreadItemCount > 0 ? `, ${unreadItemCount} unread` : ""
          }`}
          role={openTodoCards ? "button" : "img"}
          tabIndex={openTodoCards ? 0 : undefined}
          data-card-fact="todos"
          className={`thread-row__chip thread-row__chip--todos thread-row__chip--persistent${
            unreadItemCount > 0 ? " is-unread" : ""
          }`}
          data-thread-todos={openItemCount}
          data-unread={unreadItemCount > 0 ? unreadItemCount : undefined}
          onBlur={leaveTooltip}
          onClick={openTodoCards}
          onFocus={openTodoCards ? (event) => showCardFactTooltip(event, todoTooltipText) : undefined}
          onKeyDown={openTodoCards ? (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            openTodoCards(event);
          } : undefined}
          onMouseEnter={(event) => showCardFactTooltip(event, todoTooltipText)}
          onMouseLeave={leaveTooltip}
        >
          <span aria-hidden="true" className="thread-row__chip-icon">
            <TodoIcon size={12} />
          </span>
          <span className="thread-row__chip-label">{openItemCount}</span>
        </span>
      ) : null}

      {dependency ? (
        <span
          aria-label={`Continue after: ${dependency.label}`}
          role={openContinueAfter ? "button" : "img"}
          tabIndex={openContinueAfter ? 0 : undefined}
          data-card-fact="continueAfter"
          className={`thread-row__chip thread-row__chip--dependency thread-row__chip--persistent${
            dependency.alert ? " is-alert" : ""
          }`}
          data-thread-dependencies={dependency.count}
          onBlur={leaveTooltip}
          onClick={openContinueAfter ? (event) => {
            // The row selects its thread on click; the chip opens the dialog instead.
            event.preventDefault();
            event.stopPropagation();
            leaveTooltip(event);
            openContinueAfter(thread);
          } : undefined}
          onFocus={(event) => showCardFactTooltip(event, () => dependencyTooltipText)}
          onKeyDown={openContinueAfter ? (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            leaveTooltip(event);
            openContinueAfter(thread);
          } : undefined}
          onMouseEnter={(event) => showCardFactTooltip(event, () => dependencyTooltipText)}
          onMouseLeave={leaveTooltip}
        >
          <span aria-hidden="true" className="thread-row__chip-icon">
            <ContinueAfterIcon size={12} />
          </span>
          <span className="thread-row__chip-label">{dependency.label}</span>
        </span>
      ) : null}

      {/* The agent's own timer. "Scheduled" above is a message waiting to send. */}
      {thread.scheduledReturn ? (
        <CheckInChip thread={thread} onShowTooltip={showCardFactTooltip} onLeave={leaveTooltip} />
      ) : null}

      {!leadWait && hasApprovalRequest ? (
        <span
          aria-label="Waiting for approval"
          role="img"
          className="thread-row__chip thread-row__chip--approval thread-row__chip--essential"
        >
          Waiting for approval
        </span>
      ) : null}

      {!leadWait && hasInputRequest ? (
        <span
          aria-label="Input needed"
          role="img"
          className="thread-row__chip thread-row__chip--input thread-row__chip--essential"
        >
          Input needed
        </span>
      ) : null}

      {thread.snoozedUntil !== undefined && isThreadWoken(thread, snoozeClockNow ?? Date.now()) ? (
        <span
          aria-label="Woke from snooze"
          role="img"
          className="thread-row__chip thread-row__chip--woke thread-row__chip--persistent"
          data-card-fact="woke"
          data-thread-woke="true"
          onMouseEnter={(event) => showCardFactTooltip(event, () => "Woke from snooze")}
          onMouseLeave={leaveTooltip}
        >
          <span aria-hidden="true" className="thread-row__chip-icon">
            <BellIcon size={12} />
          </span>
          <span className="thread-row__chip-label">Woke</span>
        </span>
      ) : thread.snoozedUntil !== undefined && isThreadSnoozed(thread, snoozeClockNow ?? Date.now()) ? (
        <span
          aria-label={`Snoozed until ${formatSnoozeWakeTime(thread.snoozedUntil, snoozeClockNow ?? Date.now())}`}
          role="img"
          className="thread-row__chip thread-row__chip--snoozed thread-row__chip--persistent"
          data-thread-snoozed="true"
          onMouseEnter={(event) => showCardFactTooltip(
            event,
            () => `Snoozed until ${formatSnoozeWakeTime(thread.snoozedUntil!, snoozeClockNow ?? Date.now())}`,
          )}
          onMouseLeave={leaveTooltip}
        >
          <span aria-hidden="true" className="thread-row__chip-icon">
            <ClockIcon size={12} />
          </span>
          <span className="thread-row__chip-label">
            {formatSnoozeWakeTime(thread.snoozedUntil, snoozeClockNow ?? Date.now())}
          </span>
        </span>
      ) : null}

      {hasIntegratedTerminal ? (
        <span
          aria-label="Integrated terminal running"
          role="img"
          className="thread-row__chip thread-row__chip--terminal"
        >
          <span aria-hidden="true" className="thread-row__chip-icon">
            <TerminalIcon size={12} />
          </span>
        </span>
      ) : null}

      {/* A hibernated thread works the same, so the row carries no mark;
          only the X-ray card says so. */}
      {thread.checkoutHibernated ? (
        <span className="thread-row__chip thread-row__chip--hibernated thread-row__chip--xray-only">
          <span aria-hidden="true" className="thread-row__chip-icon">
            <MoonIcon size={12} />
          </span>
          Checkout hibernated
        </span>
      ) : null}

      {maxLinkedDirectories === undefined || !Array.isArray(linkedDirectoryChips)
        ? linkedDirectoryChips
        : linkedDirectoryChips.slice(0, maxLinkedDirectories)}

      {prChips}

      {branchChip && showBranch ? (
        <CopyableThreadChip
          aria-label={formatBranchCopyLabel({
            branch: branchChip,
            kind: thread.gitBranch ? "expected" : "current",
          })}
          className="thread-row__chip path-copy-target tooltip-target thread-row__chip--mono"
          delayedTooltip
          cardFact="branch"
          hoverTooltip={!detailsInThreadCard}
          tooltipText={branchTooltip}
          value={branchChip}
        >
          <span aria-hidden="true" className="thread-row__chip-icon">
            <BranchIcon size={12} />
          </span>
          <span className="thread-row__chip-label">{branchChip}</span>
        </CopyableThreadChip>
      ) : null}

      {/* No drift chip ("! now <branch>") beside it: agents switch branches
          mid-turn all the time, so it came and went on rows nobody had
          open. The open thread warns about drift (ThreadWarnings). */}

      {hasDirtyState || hasUntracked ? (
        <span
          aria-label={dirtyTooltip.replace(/\n/g, "; ")}
          role="img"
          data-card-fact="dirty"
          className="thread-row__chip thread-row__chip--dirty thread-row__chip--mono"
          onMouseEnter={(event) => showCardFactTooltip(event, () => dirtyTooltip)}
          onMouseLeave={leaveTooltip}
        >
          {hasDirtyLineStats ? (
            <>
              <span className="thread-row__chip-stat thread-row__chip-stat--added">
                +{gitWorking!.dirtyAdditions.toLocaleString()}
              </span>
              <span className="thread-row__chip-stat thread-row__chip-stat--removed">
                -{gitWorking!.dirtyDeletions.toLocaleString()}
              </span>
            </>
          ) : (
            <span className="thread-row__chip-stat">
              {formatDirtyFileFallback(gitWorking!)}
            </span>
          )}
        </span>
      ) : null}

      {hasDetachedUnpublishedWork ? (
        <span
          aria-label={detachedUnpublishedTooltip}
          role="img"
          data-card-fact="base"
          className="thread-row__chip thread-row__chip--unpublished thread-row__chip--persistent"
          onMouseEnter={(event) => showCardFactTooltip(event, () => detachedUnpublishedTooltip)}
          onMouseLeave={leaveTooltip}
        >
          {unpushedCount.toLocaleString()} unpublished ·{" "}
          {detachedAheadCount.toLocaleString()} ahead
        </span>
      ) : unpushedCount > 0 ? (
        <span
          aria-label={unpushedTooltip}
          role="img"
          data-card-fact="base"
          className="thread-row__chip thread-row__chip--unpushed thread-row__chip--mono"
          onMouseEnter={(event) => showCardFactTooltip(event, () => unpushedTooltip)}
          onMouseLeave={leaveTooltip}
        >
          ↑{unpushedCount.toLocaleString()}
        </span>
      ) : null}
      {tooltip ? <ThreadMetaTooltip request={tooltip} dismiss={dismissTooltip} /> : null}
    </>
  );
});

function formatDirtyFileFallback(
  gitWorking: NonNullable<NavigationThreadSummary["gitWorkingState"]>,
): string {
  if (
    gitWorking.untrackedFiles > 0 &&
    gitWorking.dirtyFiles <= gitWorking.untrackedFiles
  ) {
    return `${gitWorking.untrackedFiles.toLocaleString()} new`;
  }
  return `${gitWorking.dirtyFiles.toLocaleString()} changed`;
}

function formatDetachedUnpublishedTooltip(params: {
  aheadCount: number;
  baseBranch?: string;
  behindCount?: number;
  unpushedCount: number;
}): string {
  const baseBranch = params.baseBranch?.trim();
  const aheadDescription = baseBranch
    ? `HEAD is ${params.aheadCount.toLocaleString()} commit${
        params.aheadCount === 1 ? "" : "s"
      } ahead of ${baseBranch}`
    : `HEAD is ${params.aheadCount.toLocaleString()} commit${
        params.aheadCount === 1 ? "" : "s"
      } ahead of its base`;
  const behindDescription =
    baseBranch && params.behindCount && params.behindCount > 0
      ? ` and ${params.behindCount.toLocaleString()} commit${
          params.behindCount === 1 ? "" : "s"
        } behind`
      : "";

  return `Unpublished detached work: ${params.unpushedCount.toLocaleString()} commit${
    params.unpushedCount === 1 ? "" : "s"
  } not on a remote; ${aheadDescription}${behindDescription}. Create a branch and push it to keep this work.`;
}

function formatBranchCopyLabel(params: {
  branch: string;
  kind: "current" | "expected";
}): string {
  const branchKind = params.kind === "current" ? "current branch" : "branch";
  return `Copy ${branchKind} ${params.branch}`;
}

function formatCommit(value: string | undefined): string | undefined {
  const commit = value?.trim();
  return commit ? commit.slice(0, 12) : undefined;
}

function formatCommitCount(value: number | undefined, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return `${label}: ${value.toLocaleString()} commit${value === 1 ? "" : "s"}`;
}

/** The committed diff a PR from this branch would show: "Changes: +120 -30 in 8 files". */
function formatBaseDiff(
  gitWorking: NonNullable<NavigationThreadSummary["gitWorkingState"]>,
): string | undefined {
  if (
    gitWorking.baseDiffFiles === undefined
    || gitWorking.baseDiffFiles <= 0
  ) {
    return undefined;
  }
  const files = gitWorking.baseDiffFiles;
  return `Changes: +${(gitWorking.baseDiffAdditions ?? 0).toLocaleString()} -${
    (gitWorking.baseDiffDeletions ?? 0).toLocaleString()
  } in ${files.toLocaleString()} file${files === 1 ? "" : "s"}`;
}

function formatBranchTooltip(
  branch: string,
  gitWorking: NavigationThreadSummary["gitWorkingState"],
  landedPr?: PrSummary,
): string {
  if (landedPr) {
    return `${branch}\nMerged in #${landedPr.number}`;
  }
  if (!gitWorking?.baseBranch) {
    return branch;
  }
  const baseCommit = formatCommit(gitWorking.baseCommit);
  const baseTipCommit = formatCommit(gitWorking.baseTipCommit);

  return [
    branch,
    `Base: ${gitWorking.baseBranch}`,
    baseCommit ? `Base commit: ${baseCommit}` : undefined,
    baseTipCommit ? `Base tip: ${baseTipCommit}` : undefined,
    formatCommitCount(gitWorking.baseBehindCommitCount, "Behind base"),
    formatCommitCount(gitWorking.baseAheadCommitCount, "Ahead of base"),
    formatBaseDiff(gitWorking),
    gitWorking.upstreamBranch
      ? formatCommitCount(gitWorking.upstreamBehindCommitCount, `Behind ${gitWorking.upstreamBranch}`)
      : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Shared with the transcript's review provenance row, which copies a review's
 * workspace path from the same primitive so both surfaces behave identically.
 */
export function CopyableThreadChip(props: {
  "aria-label": string;
  children: ReactNode;
  className: string;
  delayedTooltip?: boolean;
  /**
   * False: no tooltip on pointer hover, or on the focus a click gives, and
   * the "Copied" confirmation closes with its timer. Keyboard focus still
   * shows it: the row's card closes when focus leaves the row.
   */
  hoverTooltip?: boolean;
  /** The thread card row this chip is about, which the card marks while the chip is pointed at. */
  cardFact?: string;
  tooltipText?: string;
  value: string;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const hoverTooltip = props.hoverTooltip ?? true;
  const [copied, setCopied] = useState(false);
  const tooltipBody = props.tooltipText ?? props.value;
  const tooltipText = copied ? "Copied" : `${tooltipBody}\nClick to copy to clipboard`;
  const latestTooltipTextRef = useRef(tooltipText);
  latestTooltipTextRef.current = tooltipText;
  const updateTooltip = tooltip.update;
  const hideTooltip = tooltip.hide;
  const tooltipVisible = tooltip.visible;

  // Hovering the branch chip asks for a Git refresh, so its base drift can
  // change while the tooltip is open. Push a changed body into the open
  // tooltip; an unchanged one leaves it alone. Tracking the body while hidden
  // keeps the next hover from pushing a stale one, as PrChip does.
  const pushedTooltipBodyRef = useRef(tooltipBody);
  useEffect(() => {
    const moved = pushedTooltipBodyRef.current !== tooltipBody;
    pushedTooltipBodyRef.current = tooltipBody;
    if (!moved || !tooltipVisible || copied) {
      return;
    }
    updateTooltip(`${tooltipBody}\nClick to copy to clipboard`);
  }, [copied, tooltipBody, tooltipVisible, updateTooltip]);

  useEffect(() => {
    if (!copied) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setCopied(false);
      // Only the confirmation was asked for; it does not stay up beside the
      // row's card while the pointer rests.
      if (!hoverTooltip) hideTooltip();
    }, 1200);
    return () => window.clearTimeout(timeoutId);
  }, [copied, hideTooltip, hoverTooltip]);

  const copy = (target: HTMLElement): void => {
    void copyText(props.value).then(() => {
      setCopied(true);
      tooltip.show(target, "Copied");
    });
  };

  return (
    <>
      <span
        aria-label={props["aria-label"]}
        className={props.className}
        data-card-fact={props.cardFact}
        role="button"
        tabIndex={0}
        onBlur={tooltip.hide}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          copy(event.currentTarget);
        }}
        onFocus={(event) => {
          if (hoverTooltip || event.currentTarget.matches(":focus-visible")) {
            tooltip.show(event.currentTarget, tooltipText);
          }
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") {
            return;
          }

          event.preventDefault();
          event.stopPropagation();
          copy(event.currentTarget);
        }}
        // A delayed tooltip reads its text when the delay fires.
        onMouseEnter={hoverTooltip
          ? (event) =>
            props.delayedTooltip
              ? tooltip.showAfterDelay(
                event.currentTarget,
                () => latestTooltipTextRef.current,
              )
              : tooltip.show(event.currentTarget, tooltipText)
          : undefined}
        onMouseLeave={tooltip.hide}
      >
        {props.children}
      </span>
      {tooltip.tooltipNode}
    </>
  );
}

function formatTodoTooltip(titles: string[], noun: string, unread: number): string {
  const shown = titles.slice(0, 3).map((title) => `• ${title}`);
  const more = titles.length - shown.length;
  const count = `${titles.length} open ${noun}${titles.length === 1 ? "" : "s"}`;
  return [
    unread > 0 ? `${count}, ${unread} unread` : count,
    ...shown,
    ...(more > 0 ? [`and ${more} more`] : []),
  ].join("\n");
}

function formatWaitTooltip(waits: readonly OperatorWait[]): string {
  const shown = waits.slice(0, 3).map((wait) => `• ${operatorWaitLabel(wait)}: ${wait.title}`);
  const more = waits.length - shown.length;
  return [
    waits.some((wait) => isBlockingWait(wait) || wait.kind === "dependency") ? "Waiting on you" : "Asked you",
    ...shown,
    ...(more > 0 ? [`and ${more} more`] : []),
  ].join("\n");
}
