import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { leadingOperatorWait, type OperatorWait } from "../operator-requests/operator-waits";

/**
 * What a thread's to-dos chip counts: the waits on the operator, then its
 * open to-do cards, in the order the chip's list shows them.
 */
export type OpenItemSummary = {
  count: number;
  /** "to-do" while only cards are open, so the label names what it counts. */
  noun: "to-do" | "item";
  /** The lead wait's title, as the row's wait chip ranks them, else the first card's. */
  lead: string;
  /** Items that arrived since the operator last looked. */
  unread: number;
};

export function summarizeOpenItems(
  waits: readonly OperatorWait[],
  todos: readonly ThreadTodo[],
  seenKeys: ReadonlySet<string> | undefined,
): OpenItemSummary | undefined {
  const lead = leadingOperatorWait(waits)?.title ?? todos[0]?.title;
  if (lead === undefined) return undefined;
  let unread = 0;
  if (seenKeys) {
    for (const wait of waits) if (!seenKeys.has(wait.key)) unread++;
    for (const todo of todos) if (!seenKeys.has(operatorTodoItemKey(todo.id))) unread++;
  }
  return {
    count: waits.length + todos.length,
    noun: waits.length === 0 ? "to-do" : "item",
    lead,
    unread,
  };
}

/** "1 to-do", "3 items". */
export function formatOpenItemCount(summary: Pick<OpenItemSummary, "count" | "noun">): string {
  return `${summary.count.toLocaleString()} ${summary.noun}${summary.count === 1 ? "" : "s"}`;
}
