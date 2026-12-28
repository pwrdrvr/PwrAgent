import { memo } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { isFederationViewerWindow } from "../../lib/federation-window";
import { ThinkingScanner } from "../thread-detail/ThinkingScanner";

export type ThreadRowStatusKind = "thinking" | "unread";

/**
 * Navigation is live for a parent turn, an owned worker, or background tasks
 * that outlived their turn. The transcript and composer read the turn status
 * alone, so a thread waiting on background tasks still takes a new message
 * without queueing it. Renderer thinking also covers a parent turn waiting
 * for its backend status round-trip. Keep this predicate shared with aggregate
 * activity counts so their numbers match the animated thread-row marker
 * exactly.
 */
export function isThreadActive(
  thread: NavigationThreadSummary,
  thinkingThreadKeys?: Record<string, boolean>,
): boolean {
  return (
    isThreadTurnRunning(thread, thinkingThreadKeys)
    || thread.hasBackgroundTasks === true
  );
}

/**
 * `isThreadActive` without background tasks that outlived their turn: a
 * parent turn or an owned worker is still changing the thread's files.
 */
export function isThreadTurnRunning(
  thread: NavigationThreadSummary,
  thinkingThreadKeys?: Record<string, boolean>,
): boolean {
  const threadKey = threadSummaryIdentityKey(thread);
  return (
    thread.threadStatus === "active"
    || thread.hasActiveSubAgent === true
    || thinkingThreadKeys?.[threadKey] === true
  );
}

export function formatActiveThreadCount(count: number): string {
  return `${count} active thread${count === 1 ? "" : "s"}`;
}

/**
 * Whether a row is a peer's thread carried into this window by a pin or a
 * mounted parent, rather than one this instance owns.
 *
 * The distinction is load-bearing for the Attention tab: turns are driven by
 * the registry of the instance that owns them (see `buildQuitBlockerSnapshot`
 * in the main process), so only local work can hold this app's shutdown open.
 *
 * Only meaningful in a window that can hold both kinds. A window fronting a
 * peer reads its whole navigation snapshot through that peer, and
 * `stampRemoteNavigationSnapshot` stamps EVERY row it returns — so this
 * predicate answers "yes" for all of them and a local-vs-remote split there
 * degenerates to "0 here, everything elsewhere". A viewer has to decide "is
 * any of this mine?" from its own scope instead, which is why `Sidebar` gates
 * on the window target before it consults this at all.
 */
export function isThreadRemoteWork(thread: NavigationThreadSummary): boolean {
  return thread.federation?.ref.target.scope === "remote";
}

/**
 * Whether a thread's turn is a peer's work AS SEEN FROM THIS WINDOW.
 *
 * Read by every surface that colours ONE thread's turn — the sidebar row and
 * the Star Map card's marks, the transcript's pending line, and the Attention
 * tab's split counts — so those cannot disagree. Directory headers use the
 * same window scope to split owner-projected local and remote counts.
 *
 * The main window can hold both kinds, and only its own turns hold shutdown
 * open, so it colours them apart: accent here, neutral elsewhere. A window
 * fronting a peer is exactly the window where that question has no content —
 * every row in it is that peer's work, and closing the viewer interrupts none
 * of it. Telling the operator what quitting would do to work they cannot
 * interrupt is worse than saying nothing, so a viewer keeps the plain accent
 * everywhere and counts the peer's turns the way an unfederated instance
 * counts its own (`isFederationViewerWindow`). The Attention tab's counts
 * split on the same gate, so a row's beam is neutral exactly when the tab
 * counts it under "elsewhere".
 */
export function isThreadRemoteWorkHere(thread: NavigationThreadSummary): boolean {
  return isThreadRemoteWork(thread) && !isFederationViewerWindow();
}

export function formatLocalActiveThreadCount(count: number): string {
  return `${formatActiveThreadCount(count)} on this machine`;
}

export function formatRemoteActiveThreadCount(count: number): string {
  return `${formatActiveThreadCount(count)} on other instances`;
}

/**
 * Inbox membership includes both a thread that is new to the operator and an
 * existing thread updated since it was last seen. Directory summaries call
 * this "to review" rather than collapsing it into the live-turn count.
 */
export function isThreadAwaitingReview(thread: NavigationThreadSummary): boolean {
  return thread.inbox.inInbox;
}

export function formatReviewThreadCount(count: number): string {
  return `${count} thread${count === 1 ? "" : "s"} to review`;
}

/**
 * Membership test for the Attention lens: a live turn, or waiting to be
 * reviewed. Shares both predicates with the tab's two counts and with the
 * directory-header counts, so the queue's length and the numbers on the tab
 * can never disagree.
 */
export function isThreadNeedingAttention(
  thread: NavigationThreadSummary,
  thinkingThreadKeys?: Record<string, boolean>,
): boolean {
  return (
    isThreadActive(thread, thinkingThreadKeys)
    || isThreadAwaitingReview(thread)
  );
}

/**
 * A command that outlived its turn. The scanner already says "working"
 * during a turn, so this holds only once the thread is otherwise idle. The
 * owner's row flag covers threads this window has never listed; the window's
 * own map covers the moment before the owner's list read lands.
 */
export function isAgentCommandRunning(
  thread: NavigationThreadSummary,
  threadKey: string,
  status: ThreadRowStatusKind | undefined,
  agentCommandThreadKeys?: Record<string, boolean>,
): boolean {
  return status !== "thinking"
    && (thread.hasAgentCommands === true || agentCommandThreadKeys?.[threadKey] === true);
}

export function getThreadRowStatus(
  thread: NavigationThreadSummary,
  thinkingThreadKeys?: Record<string, boolean>
): ThreadRowStatusKind | undefined {
  if (isThreadActive(thread, thinkingThreadKeys)) {
    return "thinking";
  }

  // Counts include newly discovered threads as well as updates. Use the same
  // membership predicate so every idle thread counted for review has a cookie.
  if (isThreadAwaitingReview(thread)) {
    return "unread";
  }

  return undefined;
}

/**
 * The mark a row draws for its status. A turn that only waits for the agent's
 * own timer is not thinking: the check-in chip says what it waits for, and an
 * unread update shows as it would on an idle thread.
 */
export function getThreadRowMark(
  thread: NavigationThreadSummary,
  status: ThreadRowStatusKind | undefined,
): ThreadRowStatusKind | undefined {
  const peerStatus = thread.federation?.peerStatus;
  if (
    status !== "thinking"
    || !thread.scheduledReturn?.waiting
    || thread.hasActiveSubAgent === true
    || thread.hasBackgroundTasks === true
    || (peerStatus && peerStatus !== "connected")
  ) return status;
  return isThreadAwaitingReview(thread) ? "unread" : undefined;
}

type ThreadRowStatusProps = {
  status?: ThreadRowStatusKind;
  /**
   * The live turn belongs to another instance (`isThreadRemoteWorkHere`).
   * Same beam, neutral tokens: the accent means "this holds the app open",
   * and a peer's turn does not. Read only for the thinking mark.
   */
  remoteWork?: boolean;
};

/**
 * Memoized for the same reason the icon library is: `features/navigation/`
 * has no memoization, so every App render re-renders every mounted thread
 * row, and this mark takes only a string union and a boolean. Once the icons
 * were memoized it became the single largest source of zero-input renders
 * left in a Directories-lens Profiler session (310 of 856).
 *
 * It bails out where `ThreadRow` cannot: the row is handed a whole `thread`
 * object that `hydrateHoverStableSidebarSnapshot` rebuilds on every render
 * while the pointer rests on a row, and this component never sees it — the
 * call site passes `isThreadRemoteWorkHere(thread)` and the derived status,
 * both primitives. `thread-row-status-render-cost.test.tsx` pins it.
 */
export const ThreadRowStatus = memo(function ThreadRowStatus(
  props: ThreadRowStatusProps,
) {
  if (!props.status) {
    return null;
  }

  // role="img": an aria-label on a role-less span is a prohibited ARIA
  // attribute (axe aria-prohibited-attr) unless the closest ancestor is
  // a widget. The star-map card still nests this inside its open
  // button, but the sidebar's title line is a plain listitem subtree
  // since the transcript-gaps pass — the img role makes the label valid
  // on both surfaces and says what the mark is: a meaningful graphic.
  if (props.status === "thinking") {
    // "on another instance" echoes `formatRemoteActiveThreadCount`, the
    // phrase the Attention tab already reads out for the same turns.
    const label = props.remoteWork ? "Thinking on another instance" : "Thinking";
    return (
      <span
        aria-label={label}
        className={`thread-row__status-indicator${
          props.remoteWork ? " thread-row__status-indicator--remote" : ""
        }`}
        data-remote-work={props.remoteWork ? "true" : undefined}
        data-thread-status="thinking"
        role="img"
        title={label}
      >
        <ThinkingScanner compact />
      </span>
    );
  }

  return (
    <span
      aria-label="Unread update"
      className="thread-row__status-indicator"
      data-thread-status="unread"
      role="img"
      title="Unread update"
    >
      <span aria-hidden="true" className="thread-row__status-cookie" />
    </span>
  );
});
