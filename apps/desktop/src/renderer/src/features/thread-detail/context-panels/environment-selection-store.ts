import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { isEnvironmentSelectionSettled, type EnvironmentSelection } from "./details-model";

type ThreadRef = Pick<NavigationThreadSummary, "source" | "id">;

function selectionKey(backend: ThreadRef["source"], threadId: string): string {
  return `${backend}:${threadId}`;
}

/**
 * Each thread's environment choice on its way to main, shared by every
 * surface in this window that can make one: the composer's Run split and
 * Details › Thread › Environment. A choice made on either holds both until
 * the thread's runtime reports it (`isEnvironmentSelectionSettled`).
 *
 * Window-local, like a draft: another window or a peer learns the choice
 * from the thread's runtime, never from here.
 */
export function createEnvironmentSelectionStore() {
  let selections: ReadonlyMap<string, EnvironmentSelection> = new Map();
  const listeners = new Set<() => void>();
  const write = (key: string, selection: EnvironmentSelection | undefined): void => {
    const next = new Map(selections);
    if (selection) next.set(key, selection);
    else next.delete(key);
    selections = next;
    for (const listener of [...listeners]) listener();
  };
  /** Changes a thread's choice only while `selection` is still it: a later one owns the thread. */
  const replace = (selection: EnvironmentSelection, next: EnvironmentSelection | undefined): void => {
    const key = selectionKey(selection.backend, selection.threadId);
    if (selections.get(key) === selection) write(key, next);
  };
  // Arrow properties, not methods: React and callers take these unbound.
  return {
    get: (thread: ThreadRef): EnvironmentSelection | undefined =>
      selections.get(selectionKey(thread.source, thread.id)),
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** A new choice for its thread, replacing any still in flight there. */
    choose: (selection: EnvironmentSelection): void => {
      write(selectionKey(selection.backend, selection.threadId), selection);
    },
    /** The call returned; the runtime event may still be on its way. */
    apply: (selection: EnvironmentSelection): void => {
      replace(selection, { ...selection, applied: true });
    },
    /** The call failed: the thread goes back to what its runtime reports. */
    fail: (selection: EnvironmentSelection): void => {
      replace(selection, undefined);
    },
    /**
     * Drops the thread's choice once its runtime has caught up, so a later
     * change back (from another window) is not read as this choice still
     * catching up. Only the thread on screen is settled: another thread's
     * choice may still be in flight when that thread is shown again.
     */
    settle: (thread: ThreadRef, runtimeEnvironmentId: string | undefined): void => {
      const key = selectionKey(thread.source, thread.id);
      const selection = selections.get(key);
      if (selection && isEnvironmentSelectionSettled(selection, runtimeEnvironmentId)) {
        write(key, undefined);
      }
    },
  };
}

export type EnvironmentSelectionStore = ReturnType<typeof createEnvironmentSelectionStore>;

/** This window's choices. A provider replaces it only to isolate a test. */
export const EnvironmentSelectionStoreContext = createContext<EnvironmentSelectionStore>(
  createEnvironmentSelectionStore(),
);

/**
 * The thread's in-flight choice and the store that changes it. Settles the
 * choice when the thread's runtime catches up; every surface showing the
 * thread does this, and the first one to see it wins.
 */
export function useEnvironmentSelection(thread: NavigationThreadSummary | undefined): {
  selection: EnvironmentSelection | undefined;
  store: EnvironmentSelectionStore;
} {
  const store = useContext(EnvironmentSelectionStoreContext);
  const source = thread?.source;
  const threadId = thread?.id;
  const selection = useSyncExternalStore(
    store.subscribe,
    () => source && threadId !== undefined ? store.get({ source, id: threadId }) : undefined,
  );
  const runtimeEnvironmentId = thread?.codexEnvironmentRuntime?.environmentId;
  useEffect(() => {
    if (selection && source && threadId !== undefined) {
      store.settle({ source, id: threadId }, runtimeEnvironmentId);
    }
  }, [runtimeEnvironmentId, selection, source, store, threadId]);
  return { selection, store };
}
