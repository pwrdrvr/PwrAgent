import { createContext, useContext, useSyncExternalStore } from "react";
import type { ListDepartureReason } from "./list-departure-motion";

/**
 * Rows the shown list holds that no longer belong to it, and why. A row in
 * the store stays where it is, dimmed, with a chip naming where it went, until
 * the list commits (`list-choreography.ts`).
 *
 * A store rather than a context value: each row subscribes to its own key, so
 * a change to the leaving set re-renders only the rows whose own state
 * changed, never every memoized row in the list.
 */
export class ListLeavingStore {
  private reasons: ReadonlyMap<string, ListDepartureReason> = new Map();
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly get = (key: string): ListDepartureReason | undefined => this.reasons.get(key);

  set(reasons: ReadonlyMap<string, ListDepartureReason>): void {
    if (reasons === this.reasons) return;
    this.reasons = reasons;
    for (const listener of this.listeners) listener();
  }
}

export const ListLeavingContext = createContext<ListLeavingStore>(new ListLeavingStore());

/** Why this thread's row is leaving its list, while it is. */
export function useListLeaving(threadKey: string): ListDepartureReason | undefined {
  const store = useContext(ListLeavingContext);
  return useSyncExternalStore(store.subscribe, () => store.get(threadKey));
}

export const LIST_LEAVING_LABELS: Record<ListDepartureReason, string> = {
  progress: "→ In progress",
  read: "Read",
  moved: "Moved",
};
