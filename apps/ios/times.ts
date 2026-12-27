export interface Written { at?: number; role: string }
/** What stands around one message: a day and time above it, a time below it. */
export type TimeMarks = { above?: string; below?: string };

const minute = 60_000, hour = 60 * minute;
/** A pause this long starts a new stretch of the conversation. */
const pause = hour;
/** Messages of one author closer than this share the time below the last one. */
const together = 5 * minute;

const dayOf = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** "Today", "Yesterday", a weekday in the last week, or a date. */
function dayName(at: number, now: number) {
  // Days differ in length twice a year.
  const days = Math.round((dayOf(now) - dayOf(at)) / (24 * hour));
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days > 1 && days < 7) return new Date(at).toLocaleDateString(undefined, { weekday: "long" });
  const year = new Date(at).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric" as const;
  return new Date(at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year });
}

/** The times to show in a thread, in the order of its messages. An unknown time shows nothing. */
export function timeMarks(rows: readonly Written[], now = Date.now()): TimeMarks[] {
  const marks: TimeMarks[] = rows.map(() => ({}));
  let previous: { index: number; at: number } | undefined;
  for (const [index, { at }] of rows.entries()) {
    if (at === undefined) continue;
    const parted = !previous || at - previous.at >= pause || dayOf(at) !== dayOf(previous.at);
    if (parted) marks[index]!.above = dayName(at, now) + " " + clock(at);
    if (previous && (parted || at - previous.at >= together
      || rows.slice(previous.index + 1, index + 1).some(row => row.role !== rows[previous!.index]!.role))) {
      marks[previous.index]!.below = clock(previous.at);
    }
    previous = { index, at };
  }
  if (previous) marks[previous.index]!.below = clock(previous.at);
  return marks;
}

/** How long something took, in its two largest units. */
export function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m" + (seconds % 60 ? " " + seconds % 60 + "s" : "");
  return Math.floor(minutes / 60) + "h" + (minutes % 60 ? " " + minutes % 60 + "m" : "");
}
