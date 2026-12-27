import { age, type Work } from "./dashboard";
import { duration } from "./times";

/** What an open thread is doing, as its owner last listed it. */
export type TurnState = { tone: "working" | "waiting" | "failed" | "idle"; label: string; when: string };

/** What a running turn itself waits for. Every other state can be older than the turn. */
const asks = ["Approval needed", "Input needed", "Open question"];

/**
 * The line above the composer, and the only place that says a thread works.
 * `row` is the thread's row in a list that is current now. `turn` is whether
 * the open thread itself said that a turn runs, and `since` when that started.
 * A saved row or a saved thread must not be passed here: it can say so long
 * after the turn ended.
 *
 * Either is enough. The thread knows of a turn first, and the row also counts
 * work that outlives one.
 */
export function turnState(row: Pick<Work, "state" | "updated"> | undefined, turn = false, since?: number): TurnState | undefined {
  if (row?.state === "Running" || turn && !asks.includes(row?.state ?? "")) return { tone: "working", label: "Working", when: since === undefined ? "" : duration(Date.now() - since) };
  if (!row) return undefined;
  const time = age(row.updated);
  const when = !time ? "" : time === "Now" ? "Updated just now" : "Updated " + time + " ago";
  if (row.state === "Turn failed") return { tone: "failed", label: row.state, when };
  // The owner says "Review" only after it rules out a running turn. "Recent"
  // also covers a snoozed or settled thread, which can still be running.
  if (row.state === "Review") return { tone: "idle", label: "Idle", when };
  if (row.state === "Recent" || !row.state) return when ? { tone: "idle", label: "", when } : undefined;
  return { tone: "waiting", label: row.state, when };
}
