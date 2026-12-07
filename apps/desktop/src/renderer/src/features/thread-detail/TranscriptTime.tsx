import { useSyncExternalStore, type ReactNode } from "react";
import { readLocalDay, subscribeToLocalDay } from "../../lib/transcript-day-clock";
import { formatTranscriptTime, formatTranscriptTimeTooltip } from "../../lib/transcript-time";

/**
 * A transcript time's label ("8:51 AM", "Yesterday 8:51 AM", "Nov 28, 8:51
 * AM"). It depends on today's date, so it re-renders when the local day
 * changes even when the row around it is memoized and never renders again.
 */
export function useTranscriptTimeLabel(timestamp: number): string {
  const today = useSyncExternalStore(subscribeToLocalDay, readLocalDay);
  return formatTranscriptTime(timestamp, today);
}

/** A transcript time, with the full local date and time in its tooltip. */
export function TranscriptTime(props: { className: string; timestamp: number }): ReactNode {
  const label = useTranscriptTimeLabel(props.timestamp);
  return (
    <time
      className={`${props.className} tooltip-target`}
      data-tooltip={formatTranscriptTimeTooltip(props.timestamp)}
      dateTime={new Date(props.timestamp).toISOString()}
    >
      {label}
    </time>
  );
}
