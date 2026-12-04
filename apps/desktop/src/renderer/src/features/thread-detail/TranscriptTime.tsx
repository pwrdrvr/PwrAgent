import type { ReactNode } from "react";
import { formatTranscriptTime, formatTranscriptTimeTooltip } from "../../lib/transcript-time";

/**
 * A transcript time: absolute and day-aware ("8:51 AM", "Yesterday 8:51 AM",
 * "Nov 28, 8:51 AM"), with the full local date and time in its tooltip.
 */
export function TranscriptTime(props: { className: string; timestamp: number }): ReactNode {
  return (
    <time
      className={`${props.className} tooltip-target`}
      data-tooltip={formatTranscriptTimeTooltip(props.timestamp)}
      dateTime={new Date(props.timestamp).toISOString()}
    >
      {formatTranscriptTime(props.timestamp)}
    </time>
  );
}
