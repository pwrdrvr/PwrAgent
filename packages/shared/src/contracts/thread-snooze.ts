import type { FederationCapability, FederationTarget } from "./federation";
import { isAppServerBackendKind, isNavigationThreadRunning, navigationThreadWaitsOnOperator, type NavigationThreadSummary } from "./navigation";
import type { AppServerBackendKind, ThreadIdentifier } from "./normalized-app-server";

/**
 * Snooze shares the `thread_settle_snooze` capability with Settle: an owner
 * advertising it together with `thread_navigation` holds `snoozedUntil` and
 * `snoozedAt` on its threads and answers `backend.setThreadSnoozeV1`.
 */
export const THREAD_SNOOZE_FEDERATION_CAPABILITY = "thread_settle_snooze" satisfies FederationCapability;

/** Whether an owner advertising these capabilities accepts Snooze from this machine. */
export function ownerTakesSnooze(capabilities: readonly string[] | undefined): boolean {
  return capabilities?.includes(THREAD_SNOOZE_FEDERATION_CAPABILITY) === true
    && capabilities.includes("thread_navigation");
}

/**
 * Whether a row offers Snooze: any ordinary thread, sub-threads included; a
 * provider's native sub-agent is not the operator's to hide.
 */
export function threadSnoozeOffered(
  thread: Pick<NavigationThreadSummary, "codexNativeSubAgent" | "federation">,
  windowOwnerTakesSnooze?: boolean,
): boolean {
  if (thread.codexNativeSubAgent !== undefined) return false;
  if (windowOwnerTakesSnooze !== undefined) return windowOwnerTakesSnooze;
  return !thread.federation
    || (thread.federation.peerStatus === "connected" && ownerTakesSnooze(thread.federation.capabilities));
}

/**
 * Whether a thread is actively snoozed at `now`. Waking writes nothing: once
 * `now >= snoozedUntil` the thread is awake. A settled thread is never snoozed.
 */
export function isThreadSnoozed(
  thread: Pick<NavigationThreadSummary, "snoozedUntil" | "settledAt">,
  now: number,
): boolean {
  return thread.snoozedUntil !== undefined
    && Number.isFinite(thread.snoozedUntil)
    && now < thread.snoozedUntil
    && thread.settledAt === undefined;
}

/**
 * Whether a thread has woken from Snooze and the operator has not seen it
 * since the wake time (`seenAt < snoozedUntil`). Clears as soon as the
 * operator views/reads/replies to the thread or unsnoozes it early.
 */
export function isThreadWoken(
  thread: Pick<NavigationThreadSummary, "snoozedUntil" | "settledAt" | "inbox">,
  now: number,
): boolean {
  return thread.snoozedUntil !== undefined
    && Number.isFinite(thread.snoozedUntil)
    && thread.settledAt === undefined
    && now >= thread.snoozedUntil
    && (thread.inbox.lastSeenAt ?? 0) < thread.snoozedUntil;
}

/**
 * Whether a thread has a failed turn that breaks through Snooze into
 * Attention. A failure recorded before `snoozedAt` does not immediately pull a
 * freshly snoozed thread back into Attention; a failure at or after `snoozedAt`
 * that has not been seen since does.
 */
export function hasSnoozeBreakingTurnFailure(
  thread: Pick<NavigationThreadSummary, "snoozedAt" | "lastTurnFailedAt" | "turnFailureLog" | "inbox">,
): boolean {
  const latestFailureAt = thread.lastTurnFailedAt
    ?? thread.turnFailureLog?.reduce((max, entry) => Math.max(max, entry.occurredAt), 0);
  if (latestFailureAt !== undefined && latestFailureAt > 0) {
    const snoozedAt = thread.snoozedAt ?? 0;
    const seenAt = thread.inbox.lastSeenAt ?? 0;
    return latestFailureAt >= snoozedAt && latestFailureAt > seenAt;
  }
  return false;
}

/**
 * Whether an actively snoozed thread has an urgent signal that keeps it in
 * Attention: a pending approval, a pending question, a held message, a
 * Continue After delivery to review or prerequisite held on the operator, or
 * a failed turn.
 */
export function snoozedThreadBreaksIntoAttention(
  thread: Pick<NavigationThreadSummary, "snoozedAt" | "lastTurnFailedAt" | "turnFailureLog" | "inbox" | "hasOpenQuestion" | "queueHeld" | "dependencyReview" | "dependencyBlocked">
    & { queuedTurns?: NavigationThreadSummary["queuedTurns"] },
  options: { needsInput?: boolean; hasOpenQuestion?: boolean } = {},
): boolean {
  return options.needsInput === true
    || options.hasOpenQuestion === true
    || thread.hasOpenQuestion === true
    || navigationThreadWaitsOnOperator(thread)
    || hasSnoozeBreakingTurnFailure(thread);
}

/**
 * Whether a thread belongs in the Attention lens at `now`.
 * Filed threads stay out of Attention. Other ordinary threads enter when live,
 * unread, waiting on input, or waiting on the operator outside a turn (a held
 * message or a Continue After delivery to review); actively snoozed threads
 * leave Attention except for approvals, questions, those operator waits, and
 * failed turns.
 */
export function isNavigationThreadInAttention(
  thread: Pick<
    NavigationThreadSummary,
    "codexNativeSubAgent" | "threadStatus" | "hasActiveSubAgent" | "hasBackgroundTasks"
    | "inbox" | "snoozedUntil" | "snoozedAt" | "settledAt" | "pinnedRank" | "lastTurnFailedAt" | "turnFailureLog"
    | "hasOpenQuestion" | "queueHeld" | "dependencyReview" | "dependencyBlocked"
  > & { queuedTurns?: NavigationThreadSummary["queuedTurns"] },
  options: { now: number; needsInput?: boolean; hasOpenQuestion?: boolean },
): boolean {
  if (thread.codexNativeSubAgent !== undefined || (thread.settledAt !== undefined && thread.pinnedRank === undefined)) return false;
  if (isThreadSnoozed(thread, options.now)) {
    return snoozedThreadBreaksIntoAttention(thread, options);
  }
  return isNavigationThreadRunning(thread) || thread.inbox.inInbox || options.needsInput === true
    || navigationThreadWaitsOnOperator(thread);
}

/** Earliest future wake timestamp (`> now`) among `timestamps`, or undefined. */
export function earliestNextSnoozeWakeAt(
  timestamps: Iterable<number | undefined>,
  now: number,
): number | undefined {
  let earliest: number | undefined;
  for (const until of timestamps) {
    if (until === undefined || !Number.isFinite(until) || until <= now) continue;
    if (earliest === undefined || until < earliest) earliest = until;
  }
  return earliest;
}

export type ThreadSnoozePresetId = "in-1-hour" | "later-today" | "tomorrow-morning" | "next-week";

export type ThreadSnoozePreset = {
  id: ThreadSnoozePresetId;
  label: string;
  until: number;
  detail: string;
};

const HOUR_MS = 60 * 60 * 1_000;
const HALF_HOUR_MS = 30 * 60 * 1_000;

function formatClockTime(date: Date): string {
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const meridiem = hours >= 12 ? "PM" : "AM";
  const hour12 = hours % 12 || 12;
  return `${hour12}:${String(minutes).padStart(2, "0")} ${meridiem}`;
}

const SHORT_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function isSameLocalDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate();
}

function isTomorrowLocalDay(nowDate: Date, targetDate: Date): boolean {
  const tomorrow = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1);
  return isSameLocalDay(tomorrow, targetDate);
}

/**
 * Compact, deterministic local-time label for a snooze wake timestamp, used on
 * the Snoozed section divider header ("wakes …") and snoozed thread rows.
 */
export function formatSnoozeWakeTime(until: number, now: number): string {
  if (!Number.isFinite(until)) return "";
  const remainingMs = until - now;
  if (remainingMs > 0 && remainingMs < HOUR_MS) {
    const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
    return `in ${minutes}m`;
  }
  const nowDate = new Date(now);
  const targetDate = new Date(until);
  const clock = formatClockTime(targetDate);
  if (isSameLocalDay(nowDate, targetDate)) {
    return clock;
  }
  if (isTomorrowLocalDay(nowDate, targetDate)) {
    return `tomorrow ${clock}`;
  }
  const withinSixDays = remainingMs > 0 && remainingMs < 6 * 24 * HOUR_MS;
  if (withinSixDays) {
    return `${SHORT_WEEKDAYS[targetDate.getDay()]} ${clock}`;
  }
  return `${SHORT_MONTHS[targetDate.getMonth()]} ${targetDate.getDate()}, ${clock}`;
}

/**
 * Fixed choices for the Snooze ▸ submenu. Every preset's `until` is strictly
 * greater than `now` in the local timezone.
 */
export function buildThreadSnoozePresets(now: number): ThreadSnoozePreset[] {
  const base = new Date(now);
  const presets: ThreadSnoozePreset[] = [];

  const inOneHour = now + HOUR_MS;
  presets.push({
    id: "in-1-hour",
    label: "In 1 hour",
    until: inOneHour,
    detail: formatClockTime(new Date(inOneHour)),
  });

  // Later today: 6:00 PM local if at least 30 minutes away; otherwise 9:00 PM
  // if at least 30 minutes away. Late at night, omit it rather than offering a
  // past time.
  const todayEvening = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 18, 0, 0, 0).getTime();
  const todayNight = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 21, 0, 0, 0).getTime();
  const laterToday = todayEvening - now >= HALF_HOUR_MS
    ? todayEvening
    : todayNight - now >= HALF_HOUR_MS
      ? todayNight
      : undefined;
  if (laterToday !== undefined) {
    presets.push({
      id: "later-today",
      label: "Later today",
      until: laterToday,
      detail: formatClockTime(new Date(laterToday)),
    });
  }

  const tomorrowMorning = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + 1,
    9,
    0,
    0,
    0,
  ).getTime();
  const tomorrowDate = new Date(tomorrowMorning);
  presets.push({
    id: "tomorrow-morning",
    label: "Tomorrow morning",
    until: tomorrowMorning,
    detail: `${SHORT_WEEKDAYS[tomorrowDate.getDay()]} ${formatClockTime(tomorrowDate)}`,
  });

  // Next week: next Monday at 9:00 AM (if today is Monday, 7 days out).
  const dayOfWeek = base.getDay();
  const daysUntilNextMonday = dayOfWeek === 1 ? 7 : ((8 - dayOfWeek) % 7) || 7;
  const nextWeek = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + daysUntilNextMonday,
    9,
    0,
    0,
    0,
  ).getTime();
  const nextWeekDate = new Date(nextWeek);
  presets.push({
    id: "next-week",
    label: "Next week",
    until: nextWeek,
    detail: `${SHORT_WEEKDAYS[nextWeekDate.getDay()]}, ${SHORT_MONTHS[nextWeekDate.getMonth()]} ${nextWeekDate.getDate()} ${formatClockTime(nextWeekDate)}`,
  });

  return presets;
}

export type ThreadSnoozeRefusal = "in-past";

export type SetThreadSnoozeRequest = {
  backend?: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** Epoch ms to wake at. Omit or pass null to unsnooze early. */
  snoozedUntil?: number | null;
};

export type SetThreadSnoozeResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Present while the thread is snoozed. */
  snoozedUntil?: number;
  /** Epoch ms when the thread was snoozed. */
  snoozedAt?: number;
  /** Present when the owner refused the request (for example, a wake time in the past). */
  refusal?: ThreadSnoozeRefusal;
  undoToken?: string;
};

const isBackend = (value: unknown): value is AppServerBackendKind =>
  typeof value === "string" && isAppServerBackendKind(value);
const isThreadId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const isWakeTimestamp = (value: unknown): value is number | null | undefined =>
  value === undefined || value === null || (typeof value === "number" && Number.isFinite(value) && value > 0);

/** Validate a peer's Snooze request before the owner acts on it; undefined when malformed. */
export function readSetThreadSnoozeRequest(
  value: unknown,
): Omit<SetThreadSnoozeRequest, "federationTarget"> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const request = value as Record<string, unknown>;
  if (!isThreadId(request.threadId)
    || (request.backend !== undefined && !isBackend(request.backend))
    || !isWakeTimestamp(request.snoozedUntil)) {
    return undefined;
  }
  return {
    threadId: request.threadId,
    ...(request.backend !== undefined ? { backend: request.backend } : {}),
    ...(typeof request.snoozedUntil === "number" ? { snoozedUntil: request.snoozedUntil } : {}),
  };
}
