import { useSyncExternalStore, type ReactNode } from "react";
import { formatTranscriptTime, formatTranscriptTimeTooltip } from "../../lib/transcript-time";

/**
 * A transcript time: absolute and day-aware ("8:51 AM", "Yesterday 8:51 AM",
 * "Nov 28, 8:51 AM"), with the full local date and time in its tooltip. The
 * label depends on today's date, so it re-renders at local midnight even when
 * the row around it is memoized and never renders again.
 */
export function TranscriptTime(props: { className: string; timestamp: number }): ReactNode {
  const today = useSyncExternalStore(subscribeToLocalDay, readLocalDay);
  return (
    <time
      className={`${props.className} tooltip-target`}
      data-tooltip={formatTranscriptTimeTooltip(props.timestamp)}
      dateTime={new Date(props.timestamp).toISOString()}
    >
      {formatTranscriptTime(props.timestamp, today)}
    </time>
  );
}

// One timer for every mounted time, armed only while any is mounted.
const dayListeners = new Set<() => void>();
let dayTimer: ReturnType<typeof setTimeout> | undefined;
let localDay: number | undefined;

function startOfLocalDay(time: number): number {
  const date = new Date(time);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function readLocalDay(): number {
  // With no timer armed nothing keeps the cached day current.
  if (localDay === undefined || dayTimer === undefined) {
    localDay = startOfLocalDay(Date.now());
  }
  return localDay;
}

function armDayTimer(): void {
  const now = Date.now();
  const today = new Date(now);
  const nextDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
  // A second past midnight, so the new day has surely begun when it fires.
  dayTimer = setTimeout(() => {
    localDay = startOfLocalDay(Date.now());
    armDayTimer();
    for (const listener of dayListeners) listener();
  }, nextDay - now + 1_000);
}

function subscribeToLocalDay(listener: () => void): () => void {
  dayListeners.add(listener);
  if (dayTimer === undefined) {
    localDay = startOfLocalDay(Date.now());
    armDayTimer();
  }
  return () => {
    dayListeners.delete(listener);
    if (dayListeners.size === 0 && dayTimer !== undefined) {
      clearTimeout(dayTimer);
      dayTimer = undefined;
    }
  };
}
