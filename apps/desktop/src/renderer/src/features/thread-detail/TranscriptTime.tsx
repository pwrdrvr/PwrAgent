import { useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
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

/**
 * Tucks a message's time into the last line of its text, as Messages and
 * WhatsApp do. The last paragraph ends with an invisible copy of the label
 * (`--transcript-tucked-time`), which reserves its width on that line; the
 * real time sits over that space at the bottom right. When the last line has
 * no room, the reserved space wraps to a line of its own, and so does the
 * time. The label stays out of the text, so copying or finding text never
 * includes it.
 */
export function TranscriptTuckedTime(props: { children: ReactNode; timestamp: number }): ReactNode {
  const label = useTranscriptTimeLabel(props.timestamp);
  return (
    <div
      className="transcript-message__tuck"
      style={{ "--transcript-tucked-time": JSON.stringify(label) } as CSSProperties}
    >
      {props.children}
      <TranscriptTime
        className="transcript-message__time transcript-message__time--tucked"
        timestamp={props.timestamp}
      />
    </div>
  );
}
