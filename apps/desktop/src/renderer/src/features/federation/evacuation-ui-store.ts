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
  request?: OpenEvacuationRequest;
  snapshot?: ThreadEvacuationSnapshot;
  flyFrom?: DOMRect;
};

const CLOSED: EvacuationUiState = { view: "closed" };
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
  updateEvacuationUi((current) => ({
    ...current,
    view: "dialog",
    request,
    flyFrom: undefined,
    // A finished run stays dismissed: a new open starts a new picker.
    ...(current.snapshot?.phase === "running" ? {} : { snapshot: undefined }),
  }));
}

/** For tests: back to closed with no run. */
export function resetEvacuationUi(): void {
  state = CLOSED;
  for (const listener of [...listeners]) listener();
}
