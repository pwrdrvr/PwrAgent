import { useSyncExternalStore } from "react";
import type { ThreadEvacuationSnapshot } from "@pwragent/shared/contracts/thread-instance-handoff";

/** What Move Work to Another Machine opens with. */
export type OpenEvacuationRequest = {
  /** Check "Quit PwrAgent when every thread has moved" (from the quit dialog). */
  quitWhenDone?: boolean;
  /** Preselect a machine (from a peer's menu). */
  targetInstanceId?: string;
  /** Select exactly these threads (a sidebar multi-selection), by identity key. */
  threadKeys?: readonly string[];
};

/**
 * Where this window draws Move Work to Another Machine: closed, as the dialog,
 * or as a card in the toast stack while a run goes on. `flyFrom` is the rect
 * the next surface flies in from, set by the one that just closed.
 */
export type EvacuationUiState = {
  view: "closed" | "dialog" | "toast";
  /** Incremented whenever the picker opens fresh so EvacuateDialog re-initializes from request. */
  openId: number;
  request?: OpenEvacuationRequest;
  snapshot?: ThreadEvacuationSnapshot;
  flyFrom?: DOMRect;
};

export type EvacuationSnapshotSource = "broadcast" | "start" | "retry" | "read";

/**
 * Picks the newer evacuation snapshot so late IPC replies (start, retry, read)
 * never regress a run that live broadcasts have already advanced or settled.
 */
export function mergeEvacuationSnapshot(
  current: ThreadEvacuationSnapshot | undefined,
  incoming: ThreadEvacuationSnapshot,
  source: EvacuationSnapshotSource,
): ThreadEvacuationSnapshot {
  if (!current) return incoming;
  if (source === "read") return current;
  if (current.evacuationId !== incoming.evacuationId) {
    return source === "retry" ? current : incoming;
  }
  if (current.revision !== undefined && incoming.revision !== undefined) {
    return incoming.revision >= current.revision ? incoming : current;
  }
  if (source === "start") return current;
  if (source === "retry") {
    const sameHandoffs = current.threads.length === incoming.threads.length
      && current.threads.every((thread, index) => thread.handoffId === incoming.threads[index]?.handoffId);
    return sameHandoffs ? current : incoming;
  }
  return incoming;
}

const CLOSED: EvacuationUiState = { view: "closed", openId: 0 };
let state: EvacuationUiState = CLOSED;
const listeners = new Set<() => void>();

export function readEvacuationUi(): EvacuationUiState {
  return state;
}

export function updateEvacuationUi(update: (current: EvacuationUiState) => EvacuationUiState): void {
  const next = update(state);
  if (next === state) return;
  state = next;
  for (const listener of [...listeners]) listener();
}

export function subscribeEvacuationUi(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useEvacuationUi(): EvacuationUiState {
  return useSyncExternalStore(subscribeEvacuationUi, readEvacuationUi, readEvacuationUi);
}

/**
 * Opens the dialog: from main (quit dialog, app menu), a sidebar selection or
 * a shortcut. A running run shows its progress; otherwise the picker opens.
 */
export function openEvacuation(request: OpenEvacuationRequest = {}): void {
  updateEvacuationUi((current) => {
    const running = current.snapshot?.phase === "running";
    return {
      ...current,
      view: "dialog",
      openId: running ? current.openId : current.openId + 1,
      request,
      flyFrom: undefined,
      // A finished run stays dismissed: a new open starts a new picker.
      ...(running ? {} : { snapshot: undefined }),
    };
  });
}

/** For tests: back to closed with no run. */
export function resetEvacuationUi(): void {
  state = CLOSED;
  for (const listener of [...listeners]) listener();
}
