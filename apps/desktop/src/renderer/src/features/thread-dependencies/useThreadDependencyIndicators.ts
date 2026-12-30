import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  ManageThreadDependenciesResponse,
  ThreadDependency,
  ThreadDependencyOperatorRequest,
} from "@pwragent/shared/contracts/thread-dependencies";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  groupThreadDependencyOperatorRequests,
  threadDependencyConditionPhrase,
  threadDependencyDeliveryTarget,
  threadDependencyOperatorHeldIndexes,
  threadDependencyOperatorHolds,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { DesktopApi } from "../../lib/desktop-api";
import { ownMergeBuildWaits } from "../pr-watches/merge-build-watches";
import { readRendererFederationTarget } from "../../lib/federation-window";
import {
  ACTIVE_DEPENDENCY_STATUSES,
  conditionName,
  evidenceFor,
  groupDeliveryReviews,
  isFailureReport,
  isRepairWait,
  needsDeliveryReview,
} from "./dependency-labels";

/** What a sidebar row shows for a thread with active Continue After registrations. */
export type ThreadDependencyIndicator = {
  /** Active registrations on this thread. */
  count: number;
  /** Short chip text: progress for one registration, a count for several. */
  label: string;
  /** A delivery needs the operator's review before anything else happens. */
  alert: boolean;
  /** Bounded preview; Continue After contains the full registrations. */
  tooltip: string;
  /**
   * The thread card's row: what it waits on first (the earliest
   * registration's first prerequisite, "After"), and how many prerequisites
   * more across every registration. A delivery to review says so instead.
   */
  card: { after: boolean; lead: string; more: number };
  /** A waiting registration holds this thread's merges. */
  mergeHeld: boolean;
  /**
   * The thread's own active merge build waits, with each latest build check,
   * for its PR chips and Pull requests card. Shared while unchanged.
   */
  mergeBuildWaits?: readonly ThreadDependency[];
  /** Compares `mergeBuildWaits` without walking them. */
  mergeBuildSignature?: string;
};

export type ThreadDependencyIndicatorsValue = {
  byThreadKey: ReadonlyMap<string, ThreadDependencyIndicator>;
  /** Opens Continue After for a thread. Absent where no dialog can open. */
  open?: (thread: NavigationThreadSummary) => void;
};

export const ThreadDependencyIndicatorsContext = createContext<ThreadDependencyIndicatorsValue | undefined>(undefined);

/** The dialog action depends on its owner, independently of indicator refreshes. */
export function useThreadDependencyIndicatorsValue(
  byThreadKey: ReadonlyMap<string, ThreadDependencyIndicator>,
  show: ((request: { thread: NavigationThreadSummary }) => void) | undefined,
): ThreadDependencyIndicatorsValue {
  const open = useCallback((thread: NavigationThreadSummary) => show?.({ thread }), [show]);
  return useMemo(() => ({ byThreadKey, ...(show ? { open } : {}) }), [byThreadKey, show, open]);
}

const EMPTY: ReadonlyMap<string, ThreadDependencyIndicator> = new Map();
// Evaluation publishes one update per changed registration; a PR poll can
// change several at once, so a burst becomes one list request.
const REFRESH_DEBOUNCE_MS = 150;
const MAX_TOOLTIP_REGISTRATIONS = 2;
const MAX_TOOLTIP_CONDITIONS = 3;
const MAX_TOOLTIP_REVIEW_GROUPS = 3;
const MAX_TOOLTIP_CAUSE_LENGTH = 120;

/**
 * The key a thread's indicator is filed under: its owner as this window
 * names it (none for this machine), then the thread.
 */
export function threadDependencyIndicatorKey(backend: AppServerBackendKind, threadId: string, instanceId?: string): string {
  return instanceId ? `${instanceId}:${buildThreadIdentityKey(backend, threadId)}` : buildThreadIdentityKey(backend, threadId);
}

/** A thread's indicator. A peer's row reads the waits its owner keeps. */
export function readThreadDependencyIndicator(
  context: Pick<ThreadDependencyIndicatorsValue, "byThreadKey"> | undefined,
  thread: Pick<NavigationThreadSummary, "id" | "source" | "federation">,
): ThreadDependencyIndicator | undefined {
  if (!context) return undefined;
  const target = thread.federation?.ref.target;
  const instanceId = target?.scope === "remote" ? target.instanceId : undefined;
  const indicator = context.byThreadKey.get(threadDependencyIndicatorKey(thread.source, thread.id, instanceId));
  if (indicator || !instanceId) return indicator;
  // A remote window's list comes from the instance it fronts, unqualified.
  const windowTarget = readRendererFederationTarget();
  return windowTarget?.scope === "remote" && windowTarget.instanceId === instanceId
    ? context.byThreadKey.get(threadDependencyIndicatorKey(thread.source, thread.id))
    : undefined;
}

export function useThreadDependencyIndicator(
  thread: Pick<NavigationThreadSummary, "id" | "source" | "federation">,
): ThreadDependencyIndicator | undefined {
  return readThreadDependencyIndicator(useContext(ThreadDependencyIndicatorsContext), thread);
}

export function useThreadDependencyIndicatorsContext(): ThreadDependencyIndicatorsValue | undefined {
  return useContext(ThreadDependencyIndicatorsContext);
}

/**
 * Events that can change which Continue After waits are active for this window:
 * local updates, federated invalidations (v2 and PWFv3 `thread_dependencies`,
 * including PWFv3 initial watch snapshots, reconnects, and `SUB_RESET`), and
 * peer reconnects. Per-thread `federation/eventStream/changed` notifications
 * are excluded because PWFv3 emits one on every thread click.
 */
export function isThreadDependencyRefreshEvent(event: AgentEvent): boolean {
  const { notification } = event;
  if (notification.method === "thread/dependencies/updated") return true;
  if (notification.method === "navigation/invalidated"
    && notification.params.sourceMethod === "thread/dependencies/updated") return true;
  if (notification.method === "federation/peerStatus/changed"
    && notification.params.status === "connected") return true;
  return false;
}

/**
 * Lists the active registrations of this instance and its connected peers,
 * and refreshes on every Continue After update, federated invalidation, or
 * peer reconnect. In a remote window, main asks that window's instance. A
 * failed refresh keeps the last list: a row losing its chip would read as the
 * wait having ended.
 */
export function useThreadDependencyIndicators(desktopApi?: DesktopApi): ReadonlyMap<string, ThreadDependencyIndicator> {
  return useThreadDependencies(desktopApi).indicators;
}

/**
 * The same list as `useThreadDependencyIndicators`, with the requests its
 * holds make of the operator, grouped by the thread that asks.
 * `readerInstanceId` is the instance this window lists.
 */
export function useThreadDependencies(desktopApi?: DesktopApi, readerInstanceId?: string): {
  indicators: ReadonlyMap<string, ThreadDependencyIndicator>;
  requests: readonly ThreadDependencyOperatorRequest[];
} {
  const [indicators, setIndicators] = useState(EMPTY);
  const [held, setHeld] = useState(NO_HELD);
  useEffect(() => {
    if (!desktopApi?.manageThreadDependencies) {
      setIndicators(EMPTY);
      setHeld(NO_HELD);
      return;
    }
    let disposed = false;
    let latest = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const sequence = ++latest;
      try {
        const response = await desktopApi.manageThreadDependencies!({ action: "active" });
        if (disposed || sequence !== latest) return;
        const next = summarizeThreadDependencies(response.dependencies, response.peerActive);
        const nextHeld = heldDependencyEntries(response);
        setHeld((current) => JSON.stringify(current) === JSON.stringify(nextHeld) ? current : nextHeld);
        // Rows read this through context; an equal list keeps its identity so
        // an update that changes no chip re-renders no row.
        setIndicators((current) => {
          if (sameIndicators(current, next)) return current;
          const shared = new Map<string, ThreadDependencyIndicator>();
          for (const [key, indicator] of next) {
            const old = current.get(key);
            shared.set(key, old && sameIndicator(old, indicator) ? old : indicator);
          }
          return shared;
        });
      } catch {
        // Keep the last list; the next update event retries.
      }
    };
    void refresh();
    const unsubscribe = desktopApi.onAgentEvent?.((event) => {
      if (!isThreadDependencyRefreshEvent(event)) return;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), REFRESH_DEBOUNCE_MS);
    });
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe?.();
    };
  }, [desktopApi]);
  // A peer's wait names this instance's threads by its id. Until that is
  // known they would read as another machine's, with none of their seen marks.
  const requests = useMemo(() => groupThreadDependencyOperatorRequests(
    readerInstanceId === undefined ? held.filter((entry) => entry.instanceId === undefined) : held, readerInstanceId,
  ), [held, readerInstanceId]);
  return useMemo(() => ({ indicators, requests }), [indicators, requests]);
}

type HeldEntry = { dependency: ThreadDependency; instanceId?: string };
const NO_HELD: readonly HeldEntry[] = [];

/** The listed waits held on the operator; the rest never reach a comparison. */
function heldDependencyEntries(response: Pick<ManageThreadDependenciesResponse, "dependencies" | "peerActive">): readonly HeldEntry[] {
  const entries = [
    ...response.dependencies.map((dependency): HeldEntry => ({ dependency })),
    ...(response.peerActive ?? []).map(({ dependency, owner }): HeldEntry =>
      ({ dependency, ...(owner.scope === "remote" ? { instanceId: owner.instanceId } : {}) })),
  ].filter(({ dependency }) => threadDependencyOperatorHeldIndexes(dependency).length > 0);
  return entries.length ? entries : NO_HELD;
}

export function summarizeThreadDependencies(
  dependencies: readonly ThreadDependency[],
  peerActive: readonly { dependency: ThreadDependency; owner: FederationTarget }[] = [],
): ReadonlyMap<string, ThreadDependencyIndicator> {
  const byThread = new Map<string, ThreadDependency[]>();
  const entries = [
    ...dependencies.map((dependency) => ({ dependency, instanceId: undefined as string | undefined })),
    ...peerActive.map(({ dependency, owner }) => ({ dependency, instanceId: owner.scope === "remote" ? owner.instanceId : undefined })),
  ];
  for (const { dependency, instanceId } of entries) {
    if (!ACTIVE_DEPENDENCY_STATUSES.has(dependency.status)) continue;
    const key = threadDependencyIndicatorKey(dependency.backend, dependency.threadId, instanceId);
    const items = byThread.get(key);
    if (items) items.push(dependency);
    else byThread.set(key, [dependency]);
  }
  const indicators = new Map<string, ThreadDependencyIndicator>();
  for (const [key, items] of byThread) {
    items.sort((left, right) => left.createdAt - right.createdAt);
    const reviewCount = items.filter(needsDeliveryReview).length;
    const alert = reviewCount > 0;
    // A prerequisite held on the operator: the row says so before anything
    // that only informs. A thread that asks says "Waiting on you" on its own
    // row, so this one is blocked; something else has only this row to ask on.
    const holds = items.flatMap(threadDependencyOperatorHolds);
    const blocked = holds.length > 0;
    const asksHere = holds.some(({ condition }) => condition.subject !== undefined);
    const mergeHeld = items.some(holdsMerge);
    const mergeBuildWaits = ownMergeBuildWaits(items, { backend: items[0]!.backend, threadId: items[0]!.threadId });
    indicators.set(key, {
      count: items.length,
      alert,
      mergeHeld,
      ...(mergeBuildWaits.length
        ? { mergeBuildWaits, mergeBuildSignature: signMergeBuildWaits(mergeBuildWaits) }
        : {}),
      label: alert ? `Check delivery${reviewCount > 1 ? ` · ${reviewCount}` : ""}`
        : blocked ? asksHere ? "Waiting on you" : "Blocked"
        : mergeHeld ? "Merge held" : items.length > 1 ? `${items.length} waiting` : progressLabel(items[0]!),
      tooltip: describeRegistrations(items, reviewCount),
      card: describeCardLead(items, reviewCount),
    });
  }
  return indicators;
}

function sameIndicators(
  left: ReadonlyMap<string, ThreadDependencyIndicator>,
  right: ReadonlyMap<string, ThreadDependencyIndicator>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, indicator] of right) {
    const other = left.get(key);
    if (!other || !sameIndicator(other, indicator)) return false;
  }
  return true;
}

function sameIndicator(left: ThreadDependencyIndicator, right: ThreadDependencyIndicator): boolean {
  return left.count === right.count && left.alert === right.alert && left.mergeHeld === right.mergeHeld
    && left.label === right.label && left.tooltip === right.tooltip
    && left.card.after === right.card.after && left.card.lead === right.card.lead
    && left.card.more === right.card.more
    && left.mergeBuildSignature === right.mergeBuildSignature;
}

function describeCardLead(
  items: readonly ThreadDependency[],
  reviewCount: number,
): ThreadDependencyIndicator["card"] {
  if (reviewCount) {
    return {
      after: false,
      lead: reviewCount === 1 ? "Delivery needs review" : `${reviewCount} deliveries need review`,
      more: 0,
    };
  }
  // The chip's label already counts several registrations ("2 waiting").
  const first = items.find((item) => item.conditions.length > 0)?.conditions[0];
  const total = items.reduce((sum, item) => sum + item.conditions.length, 0);
  return first
    ? { after: true, lead: conditionName(first), more: total - 1 }
    : { after: false, lead: "Waiting", more: 0 };
}

/** What a merge build row shows: which watch, what wakes it, and its latest check. */
function signMergeBuildWaits(waits: readonly ThreadDependency[]): string {
  return JSON.stringify(waits.map((dependency) => [
    dependency.id, dependency.status, dependency.wakeOn ?? "", dependency.automatic ?? false,
    dependency.conditions.map((condition) => condition.prUrl ?? ""),
    dependency.evidence.map((entry) => [entry.state, entry.reason, entry.prUrl ?? "", entry.mergeBuild ?? null]),
  ]));
}

const holdsMerge = (dependency: ThreadDependency): boolean =>
  Boolean(dependency.holdMerge) && (dependency.status === "waiting" || dependency.status === "ready");

function progressLabel(dependency: ThreadDependency): string {
  if (dependency.status === "ready") {
    return isRepairWait(dependency) ? "CI repair" : isFailureReport(dependency) ? "Failed" : "Ready";
  }
  if (dependency.status === "dispatching") return "Continuing";
  const total = dependency.conditions.length;
  if (total < 2) return "Waiting";
  if (dependency.mode === "any") return `Any of ${total}`;
  const met = dependency.conditions.filter((_, index) => evidenceFor(dependency, index)?.state === "satisfied").length;
  return `${met} of ${total}`;
}

function describeRegistrations(items: ThreadDependency[], reviewCount: number): string {
  if (reviewCount) return describeReviews(items, reviewCount);
  const preview = items.slice(0, MAX_TOOLTIP_REGISTRATIONS);
  const lines: string[] = [];
  if (items.length > 1) lines.push(`${items.length} active waits.`);
  lines.push(...preview.map((item) => describeRegistration(item, items.length > 1)));
  if (items.length > preview.length) lines.push(`+${items.length - preview.length} more registrations. Open Continue After for the full list.`);
  return lines.join("\n\n");
}

/**
 * Uncertain deliveries come first and say why: one clipped line per distinct
 * error. Their registrations look alike, so none is previewed; the dialog
 * lists each one with its full error.
 */
function describeReviews(items: ThreadDependency[], reviewCount: number): string {
  const groups = groupDeliveryReviews(items);
  const causes = groups.slice(0, MAX_TOOLTIP_REVIEW_GROUPS).map(({ cause, items: group }) =>
    `${group.length} × ${clip(cause, MAX_TOOLTIP_CAUSE_LENGTH)}`);
  if (groups.length > MAX_TOOLTIP_REVIEW_GROUPS) {
    const rest = groups.slice(MAX_TOOLTIP_REVIEW_GROUPS).reduce((total, group) => total + group.items.length, 0);
    causes.push(`+${rest} more with ${groups.length - MAX_TOOLTIP_REVIEW_GROUPS} other ${groups.length - MAX_TOOLTIP_REVIEW_GROUPS === 1 ? "error" : "errors"}`);
  }
  return [
    `${items.length > reviewCount ? `${items.length} active waits · ${reviewCount} need delivery review` : reviewCount === 1 ? "1 delivery needs review" : `${reviewCount} deliveries need review`}.\nA continuation may have started, but delivery was not confirmed.`,
    causes.join("\n"),
    reviewCount === 1 ? "Open Continue After to review it." : "Open Continue After to review them together.",
  ].join("\n\n");
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function describeRegistration(dependency: ThreadDependency, identify: boolean): string {
  const holds = threadDependencyOperatorHolds(dependency);
  const heading = dependency.conditions.length > 1
    ? `Continue after ${dependency.mode === "any" ? "any" : "all"} of:`
    : "Continue after:";
  const lines = dependency.conditions.slice(0, MAX_TOOLTIP_CONDITIONS).map((condition, index) => {
    const state = evidenceFor(dependency, index)?.state;
    const mark = state === "satisfied" ? "✓" : state === "failed" ? "✗" : "○";
    const name = conditionName(condition);
    return `${mark} ${name.length > 80 ? `${name.slice(0, 79)}…` : name} ${threadDependencyConditionPhrase(condition)}`;
  });
  if (dependency.conditions.length > MAX_TOOLTIP_CONDITIONS) lines.push(`+${dependency.conditions.length - MAX_TOOLTIP_CONDITIONS} more prerequisites. Open Continue After for details.`);
  for (const { condition, hold } of holds.slice(0, MAX_TOOLTIP_CONDITIONS)) {
    lines.push(`${clip(conditionName(condition), 80)} is waiting on you: ${clip(hold.note, MAX_TOOLTIP_CAUSE_LENGTH)}`);
  }
  if (holdsMerge(dependency)) lines.push("Merging waits.");
  if (threadDependencyDeliveryTarget(dependency) === "operator") lines.push("Then reminds you.");
  if (needsDeliveryReview(dependency)) lines.push("Delivery needs review.");
  return [identify ? `Registration ${dependency.id.slice(0, 8)}` : undefined, heading, ...lines].filter(Boolean).join("\n");
}
