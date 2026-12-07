const clockFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

const dateClockFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const yearDateClockFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const fullFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

export type TranscriptTimeDay = "today" | "yesterday" | "this-year" | "other-year";

/** Which calendar day, in local time, a transcript time falls on relative to `now`. */
export function transcriptTimeDay(timestamp: number, now: number): TranscriptTimeDay {
  const at = new Date(timestamp);
  const today = new Date(now);
  if (sameLocalDay(at, today)) {
    return "today";
  }
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (sameLocalDay(at, yesterday)) {
    return "yesterday";
  }
  return at.getFullYear() === today.getFullYear() ? "this-year" : "other-year";
}

/**
 * A message or activity time as the transcript prints it: the clock alone
 * today ("8:51 AM"), "Yesterday 8:51 AM", then the date ("Nov 28, 8:51 AM"),
 * with the year once it is not this year. Always absolute: two rows stay
 * comparable and the label does not change while you read it.
 */
export function formatTranscriptTime(timestamp: number, now = Date.now()): string {
  switch (transcriptTimeDay(timestamp, now)) {
    case "today":
      return clockFormatter.format(timestamp);
    case "yesterday":
      return `Yesterday ${clockFormatter.format(timestamp)}`;
    case "this-year":
      return dateClockFormatter.format(timestamp);
    case "other-year":
      return yearDateClockFormatter.format(timestamp);
  }
}

/** The full local date and time, to the second, for a transcript time's tooltip. */
export function formatTranscriptTimeTooltip(timestamp: number): string {
  return fullFormatter.format(timestamp);
}

function sameLocalDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate();
}
