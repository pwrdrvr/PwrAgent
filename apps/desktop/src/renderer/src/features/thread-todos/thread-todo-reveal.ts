import { createContext, useContext } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";

/**
 * A request, from a thread row's to-do chip, to show that thread's cards.
 * Each click makes a new object, so the request is its own identity.
 * When `target` is set, only that surface acts on or consumes the request.
 */
export type ThreadTodoRevealRequest = {
  threadKey: string;
  target?: ThreadTodoRevealTarget;
};

/**
 * Opens a thread with its to-dos in view. A context for the same reason as
 * ThreadTodoCountsContext: the chip sits several list components below App.
 */
export const ThreadTodoRevealContext = createContext<
  ((thread: NavigationThreadSummary) => void) | undefined
>(undefined);

export function useThreadTodoReveal(): ((thread: NavigationThreadSummary) => void) | undefined {
  return useContext(ThreadTodoRevealContext);
}

export type ThreadTodoRevealTarget = "stack" | "rail";

/**
 * Picks which surface should answer a thread row's to-do/items chip click.
 * The transcript's corner stack renders only active to-do cards, never
 * operator waits (questions, approvals, questionnaires); when a thread has
 * waits or no active cards for the stack, open the rail's To-dos panel so
 * every counted item is reachable.
 */
export function resolveThreadTodoRevealTarget(input: {
  contextRailPinned: boolean;
  activeContextTab: string;
  waitCount: number;
  activeTodoCount: number;
}): ThreadTodoRevealTarget {
  if (input.contextRailPinned && input.activeContextTab === "todos") return "rail";
  if (input.waitCount > 0 || input.activeTodoCount === 0) return "rail";
  return "stack";
}

const consumed = new WeakSet<ThreadTodoRevealRequest>();

/**
 * Non-mutating check for whether `request` is still unconsumed and eligible
 * for `surface` (and optionally a specific `threadKey`). Used at render/mount
 * time so `ThreadTodosPanel` can initialize directly on the `"thread"` lens
 * and hold off `markSeen` until a pending reveal settles.
 */
export function isThreadTodoRevealPending(
  request: ThreadTodoRevealRequest | undefined,
  surface: ThreadTodoRevealTarget,
  threadKey?: string,
): boolean {
  if (!request || consumed.has(request)) return false;
  if (request.target !== undefined && request.target !== surface) return false;
  return threadKey === undefined || request.threadKey === threadKey;
}

/**
 * True once per request, for the first matching surface that can actually
 * show its thread's items: the transcript's card stack or the rail's To-dos
 * panel. A surface that mounts later, as the panel does when the operator
 * switches rail tabs after the stack already acted, does not act on the same
 * click again.
 */
export function consumeThreadTodoReveal(
  request: ThreadTodoRevealRequest | undefined,
  threadKey: string,
  surface?: ThreadTodoRevealTarget,
): boolean {
  if (!request || request.threadKey !== threadKey || consumed.has(request)) return false;
  if (surface !== undefined && request.target !== undefined && request.target !== surface) return false;
  consumed.add(request);
  return true;
}
