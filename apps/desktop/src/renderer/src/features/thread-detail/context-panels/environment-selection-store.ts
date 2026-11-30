import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { isEnvironmentSelectionSettled, type EnvironmentSelection } from "./details-model";

type ThreadRef = Pick<NavigationThreadSummary, "source" | "id">;

/** Why a thread's latest choice did not apply, until the next choice or a dismiss. */
export type EnvironmentSelectionFailure = {
  /** The environment the failed choice asked for; `undefined` asked for none. */
  environmentId: string | undefined;
  message: string;
  /** Counts this window's failures, so a repeated message is reported again. */
  occurrence: number;
};

function selectionKey(backend: ThreadRef["source"], threadId: string): string {
  return `${backend}:${threadId}`;
}

/**
 * Each thread's environment choice on its way to main, shared by every
 * surface in this window that can make one: the composer's Run split and
 * Details › Thread › Environment. A choice made on either holds both until
 * the thread's runtime reports it (`isEnvironmentSelectionSettled`).
 *
 * A failed choice leaves its message with the thread, so both surfaces
 * report it on that thread only, until the next choice there or a dismiss.
 *
 * Window-local, like a draft: another window or a peer learns the choice
 * from the thread's runtime, never from here.
 */
export function createEnvironmentSelectionStore() {
  let selections: ReadonlyMap<string, EnvironmentSelection> = new Map();
  let failures: ReadonlyMap<string, EnvironmentSelectionFailure> = new Map();
  // Each thread's latest choice, kept after it settles: a call that fails
  // after its runtime caught up still reports, unless a later choice owns
  // the thread. One small entry per thread chosen in this window.
  const latest = new Map<string, EnvironmentSelection>();
  let occurrence = 0;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const write = (key: string, selection: EnvironmentSelection | undefined): void => {
    const next = new Map(selections);
    if (selection) next.set(key, selection);
    else next.delete(key);
    selections = next;
  };
  const writeFailure = (key: string, failure: EnvironmentSelectionFailure | undefined): void => {
    if (!failure && !failures.has(key)) return;
    const next = new Map(failures);
    if (failure) next.set(key, failure);
    else next.delete(key);
    failures = next;
  };
  // Arrow properties, not methods: React and callers take these unbound.
  return {
    get: (thread: ThreadRef): EnvironmentSelection | undefined =>
      selections.get(selectionKey(thread.source, thread.id)),
    failure: (thread: ThreadRef): EnvironmentSelectionFailure | undefined =>
      failures.get(selectionKey(thread.source, thread.id)),
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** A new choice for its thread, replacing any still in flight there and its last failure. */
    choose: (selection: EnvironmentSelection): void => {
      const key = selectionKey(selection.backend, selection.threadId);
      latest.set(key, selection);
      write(key, selection);
      writeFailure(key, undefined);
      notify();
    },
    /** The call returned; the runtime event may still be on its way. */
    apply: (selection: EnvironmentSelection): void => {
      const key = selectionKey(selection.backend, selection.threadId);
      if (selections.get(key) !== selection) return;
      write(key, { ...selection, applied: true });
      notify();
    },
    /**
     * The call failed: the thread goes back to what its runtime reports, and
     * keeps `message` for every surface showing it. Only the thread's latest
     * choice reports: a later one owns the thread.
     */
    fail: (selection: EnvironmentSelection, message: string): void => {
      const key = selectionKey(selection.backend, selection.threadId);
      if (latest.get(key) !== selection) return;
      if (selections.get(key) === selection) write(key, undefined);
      occurrence += 1;
      writeFailure(key, { environmentId: selection.environmentId, message, occurrence });
      notify();
    },
    /**
     * The operator acknowledged the thread's failure, or moved on from it.
     * With `failure`, only that one: a newer failure stays reported.
     */
    dismiss: (thread: ThreadRef, failure?: EnvironmentSelectionFailure): void => {
      const key = selectionKey(thread.source, thread.id);
      const current = failures.get(key);
      if (!current || (failure && current !== failure)) return;
      writeFailure(key, undefined);
      notify();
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
        notify();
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
 * The thread's in-flight choice, its last failure, and the store that changes
 * them. Settles the choice when the thread's runtime catches up; every
 * surface showing the thread does this, and the first one to see it wins.
 */
export function useEnvironmentSelection(thread: NavigationThreadSummary | undefined): {
  selection: EnvironmentSelection | undefined;
  failure: EnvironmentSelectionFailure | undefined;
  store: EnvironmentSelectionStore;
} {
  const store = useContext(EnvironmentSelectionStoreContext);
  const source = thread?.source;
  const threadId = thread?.id;
  const selection = useSyncExternalStore(
    store.subscribe,
    () => source && threadId !== undefined ? store.get({ source, id: threadId }) : undefined,
  );
  const failure = useSyncExternalStore(
    store.subscribe,
    () => source && threadId !== undefined ? store.failure({ source, id: threadId }) : undefined,
  );
  const runtimeEnvironmentId = thread?.codexEnvironmentRuntime?.environmentId;
  useEffect(() => {
    if (selection && source && threadId !== undefined) {
      store.settle({ source, id: threadId }, runtimeEnvironmentId);
    }
  }, [runtimeEnvironmentId, selection, source, store, threadId]);
  return { selection, failure, store };
}
