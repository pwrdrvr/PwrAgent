import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  threadSettleOffered,
  threadSettleRefusal,
  threadSettleRefusalText,
  type ThreadSettleRefusal,
} from "@pwragent/shared/contracts/thread-settle";
import {
  formatSnoozeWakeTime,
  isThreadSnoozed,
  threadSnoozeOffered,
} from "@pwragent/shared/contracts/thread-snooze";

/**
 * The four visible states of the thread hover card's Settle split button
 * (plus `undefined` when the owner lacks `thread_settle_snooze`, the peer is
 * offline, or the row is a provider's native sub-agent).
 */
export type ThreadCardSettleStateKind = "now" | "active" | "settled" | "snoozed";

export type ThreadCardSettleButtonState = {
  kind: ThreadCardSettleStateKind;
  /** Main half label: Settle (now/active), Unsettle (settled), or Wake (snoozed). */
  primaryLabel: "Settle" | "Unsettle" | "Wake";
  /** Which operation the main half triggers when enabled. */
  primaryAction: "settle" | "unsettle" | "wake";
  /** True when the main half is disabled (for example while the thread or its tray works). */
  primaryDisabled: boolean;
  /** Tooltip / accessible description for the main half. */
  primaryTooltip: string;
  /** Short muted note beside the split button for active, settled, or snoozed states. */
  statusNote?: string;
  /** Refusal code when `kind === "active"`. */
  refusal?: ThreadSettleRefusal;
  /** Whether the Snooze caret half is enabled. */
  snoozeEnabled: boolean;
  /** Tooltip / accessible label for the Snooze caret half. */
  snoozeTooltip: string;
  /** Formatted wake time when `kind === "snoozed"`. */
  snoozeWakeLabel?: string;
};

type ThreadCardSettleInput = Pick<
  NavigationThreadSummary,
  | "codexNativeSubAgent"
  | "federation"
  | "pinnedRank"
  | "settledAt"
  | "snoozedUntil"
  | "threadStatus"
  | "hasActiveSubAgent"
  | "hasBackgroundTasks"
  | "queuedTurns"
>;

type ThreadCardSettleDescendant = Pick<
  NavigationThreadSummary,
  "threadStatus" | "hasActiveSubAgent" | "hasBackgroundTasks" | "queuedTurns"
>;

export type ThreadCardSettleGroup = {
  /** Direct sub-threads included with the parent. */
  childCount: number;
  /** The parent plus every sub-thread included by Settle / Unsettle. */
  threadCount: number;
  /** False when unloaded sub-threads make `threadCount` a floor. */
  exact: boolean;
};

export type ThreadCardSettleOptions = {
  /** In a remote window, whether the window's owning peer supports settle/snooze. */
  windowOwnerTakesSettle?: boolean;
  /** Whether the host wired a Settle handler (defaults to true). */
  canSettle?: boolean;
  /** Whether the host wired a Snooze handler (defaults to true). */
  canSnooze?: boolean;
  /** Loaded descendants of the thread, checked for in-flight tray work. */
  descendants?: Iterable<ThreadCardSettleDescendant>;
  /** Sub-thread group counts, when this thread is a parent with sub-threads. */
  group?: ThreadCardSettleGroup;
};

function formatGroupThreadCount(group: ThreadCardSettleGroup): string {
  return `${group.exact ? "" : "at least "}${group.threadCount} threads`;
}

function activeStatusNote(refusal: ThreadSettleRefusal): string {
  switch (refusal) {
    case "running":
      return "Working now";
    case "queued":
      return "Message queued";
    case "subthread-working":
      return "Sub-thread working";
  }
}

/**
 * Maps a thread's current state to the hover card's Settle split button:
 * - `undefined`: peer lacks `thread_settle_snooze` (or `thread_navigation`),
 *   peer is offline, native sub-agent, or no handlers are wired.
 * - `settled`: main button Unsettle, caret opens Snooze choices.
 * - `snoozed`: main button Wake, caret opens Snooze choices.
 * - `active`: main button Settle (disabled with reason), caret opens Snooze choices.
 * - `now`: main button Settle, caret opens Snooze choices.
 */
export function resolveThreadCardSettleButtonState(
  thread: ThreadCardSettleInput,
  now: number,
  options: ThreadCardSettleOptions = {},
): ThreadCardSettleButtonState | undefined {
  const canSettle = options.canSettle ?? true;
  const canSnooze = options.canSnooze ?? true;
  const settleSupported = canSettle && threadSettleOffered(thread, options.windowOwnerTakesSettle);
  const snoozeSupported = canSnooze && threadSnoozeOffered(thread, options.windowOwnerTakesSettle);
  if (!settleSupported && !snoozeSupported) return undefined;

  const group = options.group && options.group.childCount > 0 ? options.group : undefined;

  if (thread.settledAt !== undefined && !thread.pinnedRank) {
    return {
      kind: "settled",
      primaryLabel: "Unsettle",
      primaryAction: "unsettle",
      primaryDisabled: !settleSupported,
      primaryTooltip: !settleSupported
        ? "Unsettle is unavailable"
        : group
          ? `Unsettle thread + sub-threads (${formatGroupThreadCount(group)})`
          : "Move back to Unpinned",
      statusNote: "Settled",
      snoozeEnabled: snoozeSupported,
      snoozeTooltip: "Snooze choices",
    };
  }

  if (isThreadSnoozed(thread, now)) {
    const wakeLabel = formatSnoozeWakeTime(thread.snoozedUntil!, now);
    return {
      kind: "snoozed",
      primaryLabel: "Wake",
      primaryAction: "wake",
      primaryDisabled: !snoozeSupported,
      primaryTooltip: wakeLabel ? `Wake now (snoozed until ${wakeLabel})` : "Wake now",
      ...(wakeLabel ? { statusNote: `Wakes ${wakeLabel}`, snoozeWakeLabel: wakeLabel } : { statusNote: "Snoozed" }),
      snoozeEnabled: snoozeSupported,
      snoozeTooltip: "Change snooze time",
    };
  }

  const refusal = threadSettleRefusal(thread, options.descendants);
  if (refusal) {
    return {
      kind: "active",
      primaryLabel: "Settle",
      primaryAction: "settle",
      primaryDisabled: true,
      primaryTooltip: threadSettleRefusalText(refusal),
      statusNote: activeStatusNote(refusal),
      refusal,
      snoozeEnabled: snoozeSupported,
      snoozeTooltip: "Snooze choices",
    };
  }

  return {
    kind: "now",
    primaryLabel: "Settle",
    primaryAction: "settle",
    primaryDisabled: !settleSupported,
    primaryTooltip: group
      ? `Settle thread + sub-threads (${formatGroupThreadCount(group)})`
      : "Settle thread",
    snoozeEnabled: snoozeSupported,
    snoozeTooltip: "Snooze choices",
  };
}

export type ThreadCardSettleHandlers = {
  state: ThreadCardSettleButtonState;
  runPrimary: () => void;
  snooze: (until: number) => void;
  snoozeCustom: () => void;
};

export function buildThreadCardSettleAction(
  thread: NavigationThreadSummary,
  now: number,
  options: ThreadCardSettleOptions,
  callbacks: {
    onSetSettled?: (thread: NavigationThreadSummary, settled: boolean) => void;
    onSetSnooze?: (thread: NavigationThreadSummary, until: number | null) => void;
    onOpenCustomSnooze: (thread: NavigationThreadSummary) => void;
  },
): ThreadCardSettleHandlers | undefined {
  const state = resolveThreadCardSettleButtonState(thread, now, options);
  if (!state) return undefined;
  return {
    state,
    runPrimary: () => {
      if (state.primaryAction === "wake") {
        callbacks.onSetSnooze?.(thread, null);
      } else {
        callbacks.onSetSettled?.(thread, state.primaryAction === "settle");
      }
    },
    snooze: (until: number) => {
      callbacks.onSetSnooze?.(thread, until);
    },
    snoozeCustom: () => {
      callbacks.onOpenCustomSnooze(thread);
    },
  };
}
