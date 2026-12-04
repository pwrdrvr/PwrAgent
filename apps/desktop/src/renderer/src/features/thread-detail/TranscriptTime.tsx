import { useSyncExternalStore, type ReactNode } from "react";
import { readLocalDay, subscribeToLocalDay } from "../../lib/transcript-day-clock";
import { formatTranscriptTime, formatTranscriptTimeTooltip } from "../../lib/transcript-time";

/**
 * A transcript time: absolute and day-aware ("8:51 AM", "Yesterday 8:51 AM",
 * "Nov 28, 8:51 AM"), with the full local date and time in its tooltip. The
 * label depends on today's date, so it re-renders when the local day changes
 * even when the row around it is memoized and never renders again.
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
