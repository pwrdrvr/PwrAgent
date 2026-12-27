import { age, type Work } from "./dashboard";
import { duration } from "./times";

/** What an open thread is doing, as its owner last listed it. */
export type TurnState = { tone: "working" | "waiting" | "failed" | "idle"; label: string; when: string };

/**
 * The line above the composer. `row` is the thread's row in a list that is
 * current now. Without one, nothing is known: a saved row can say "Running"
 * long after its turn ended, so it must not be passed here. `since` is when
 * the running turn started, if its owner said so.
 */
export function turnState(row: Pick<Work, "state" | "updated"> | undefined, since?: number): TurnState | undefined {
  if (!row) return undefined;
  if (row.state === "Running") return { tone: "working", label: "Working", when: since === undefined ? "" : duration(Date.now() - since) };
  const time = age(row.updated);
  const when = !time ? "" : time === "Now" ? "Updated just now" : "Updated " + time + " ago";
  if (row.state === "Turn failed") return { tone: "failed", label: row.state, when };
  // The owner says "Review" only after it rules out a running turn. "Recent"
  // also covers a snoozed or settled thread, which can still be running.
  if (row.state === "Review") return { tone: "idle", label: "Idle", when };
  if (row.state === "Recent" || !row.state) return when ? { tone: "idle", label: "", when } : undefined;
  return { tone: "waiting", label: row.state, when };
}
