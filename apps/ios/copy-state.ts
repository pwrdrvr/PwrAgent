/**
 * The line under a thread's title: what this iPhone shows, and whether the
 * computer that has the thread stands behind it right now. What the thread is
 * doing is on the line above the composer. See turn-state.ts.
 */
export type CopyState = {
  /** `live` only while the owner answered on this connection and is followed. */
  link: "live" | "reading" | "connecting" | "offline" | "away";
  /** When the owner last confirmed what is shown. Absent with nothing to show. */
  at?: number;
  /** The computer that has the thread, and the one it is reached through. */
  machine: string;
  through?: string;
  readOnly?: boolean;
};

/** The time of a copy: today by the clock, before that with the day. */
export function savedAt(at: number, now = Date.now()) {
  const date = new Date(at), today = new Date(now);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === today.toDateString()) return time;
  const day: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
  if (date.getFullYear() !== today.getFullYear()) day.year = "numeric";
  return date.toLocaleDateString([], day) + ", " + time;
}

export function copyState({ link, at, machine, through, readOnly }: CopyState): { tone: "live" | "busy" | "away"; text: string } {
  const saved = at === undefined ? "" : "Saved copy from " + savedAt(at);
  const line = (...parts: string[]) => parts.filter(Boolean).join(" · ");
  if (link === "live") {
    const from = machine + (through ? " through " + through : "");
    return { tone: "live", text: line("Up to date", readOnly ? "Read only" : "Encrypted", from) };
  }
  if (link === "offline") return { tone: "away", text: line("Offline", saved, "Reconnecting…") };
  if (link === "away") return { tone: "away", text: line("Offline", machine, saved, "Reconnecting…") };
  return { tone: "busy", text: at === undefined ? link === "reading" ? "Loading messages…" : "Connecting…" : line(saved, "Catching up…") };
}
