import { useSyncExternalStore } from "react";

// A send can wait on an agent launch, longer than the operator stays in the
// thread, so this outlives the view that began it.
let sendingIds: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish(next: ReadonlySet<string>): void {
  sendingIds = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Marks a card's Do it here as sending until the returned function runs. */
export function beginSendingTodoHere(id: string): () => void {
  publish(new Set([...sendingIds, id]));
  return () => publish(new Set([...sendingIds].filter((current) => current !== id)));
}

/** Whether the card's thread has yet to accept or refuse its Do it here. */
export function useTodoSendingHere(id: string): boolean {
  const read = () => sendingIds.has(id);
  return useSyncExternalStore(subscribe, read, read);
}
