import { useCallback, useSyncExternalStore } from "react";
import type { ThreadJumpCandidate } from "@pwragent/shared/thread-jump-match";

/**
 * Ordering preference when typing a numeric `#12345` reference in a composer.
 * Stored in `localStorage` as operator view state (like Star Map preferences)
 * rather than `config.toml`, with zero SQLite writes.
 */
export type HashReferenceNumericOrder = "prs-first" | "threads-first";

export const DEFAULT_HASH_REFERENCE_NUMERIC_ORDER: HashReferenceNumericOrder =
  "prs-first";

const NUMERIC_ORDER_STORAGE_KEY = "pwragent.composer.hashNumericOrder";
const HAS_SEEN_PRS_STORAGE_KEY = "pwragent.composer.hashHasSeenPrs";

type Snapshot = {
  numericOrder: HashReferenceNumericOrder;
  hasSeenPullRequests: boolean;
};

let initialized = false;
let currentSnapshot: Snapshot = {
  numericOrder: DEFAULT_HASH_REFERENCE_NUMERIC_ORDER,
  hasSeenPullRequests: false,
};
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function readStorage(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota or sandbox errors; in-memory state stays authoritative.
  }
}

function parseNumericOrder(value: string | null): HashReferenceNumericOrder {
  return value === "threads-first" ? "threads-first" : DEFAULT_HASH_REFERENCE_NUMERIC_ORDER;
}

function readSnapshotFromStorage(): Snapshot {
  return {
    numericOrder: parseNumericOrder(readStorage(NUMERIC_ORDER_STORAGE_KEY)),
    hasSeenPullRequests: readStorage(HAS_SEEN_PRS_STORAGE_KEY) === "1",
  };
}

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  currentSnapshot = readSnapshotFromStorage();
  if (!storageListenerAttached && typeof window !== "undefined") {
    storageListenerAttached = true;
    window.addEventListener("storage", (event) => {
      if (
        event.key !== null
        && event.key !== NUMERIC_ORDER_STORAGE_KEY
        && event.key !== HAS_SEEN_PRS_STORAGE_KEY
      ) {
        return;
      }
      const next = readSnapshotFromStorage();
      const hasSeen = currentSnapshot.hasSeenPullRequests || next.hasSeenPullRequests;
      if (
        next.numericOrder !== currentSnapshot.numericOrder
        || hasSeen !== currentSnapshot.hasSeenPullRequests
      ) {
        currentSnapshot = {
          numericOrder: next.numericOrder,
          hasSeenPullRequests: hasSeen,
        };
        notify();
      }
    });
  }
}

export function getHashReferencePreferencesSnapshot(): Snapshot {
  ensureInitialized();
  return currentSnapshot;
}

export function setHashReferenceNumericOrder(next: HashReferenceNumericOrder): void {
  ensureInitialized();
  if (currentSnapshot.numericOrder === next) return;
  currentSnapshot = { ...currentSnapshot, numericOrder: next };
  writeStorage(NUMERIC_ORDER_STORAGE_KEY, next);
  notify();
}

/**
 * Monotonic, cached PR/MR presence latch: once any observed thread carries at
 * least one attached PR/MR, this returns `true` in O(1) without rescanning.
 */
export function observeHashReferencePullRequests(
  threads: readonly (Pick<ThreadJumpCandidate, "prs"> | undefined)[],
): boolean {
  ensureInitialized();
  if (currentSnapshot.hasSeenPullRequests) {
    return true;
  }
  for (const thread of threads) {
    if (thread?.prs && thread.prs.length > 0) {
      currentSnapshot = { ...currentSnapshot, hasSeenPullRequests: true };
      writeStorage(HAS_SEEN_PRS_STORAGE_KEY, "1");
      notify();
      return true;
    }
  }
  return false;
}

function subscribe(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHashReferencePreferences(): {
  numericOrder: HashReferenceNumericOrder;
  hasSeenPullRequests: boolean;
  setNumericOrder: (next: HashReferenceNumericOrder) => void;
} {
  const snapshot = useSyncExternalStore(
    subscribe,
    getHashReferencePreferencesSnapshot,
    getHashReferencePreferencesSnapshot,
  );
  const setNumericOrder = useCallback((next: HashReferenceNumericOrder) => {
    setHashReferenceNumericOrder(next);
  }, []);
  return {
    numericOrder: snapshot.numericOrder,
    hasSeenPullRequests: snapshot.hasSeenPullRequests,
    setNumericOrder,
  };
}

/** Reset module cache and storage keys between unit tests. */
export function resetHashReferencePreferencesForTests(): void {
  initialized = false;
  currentSnapshot = {
    numericOrder: DEFAULT_HASH_REFERENCE_NUMERIC_ORDER,
    hasSeenPullRequests: false,
  };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(NUMERIC_ORDER_STORAGE_KEY);
      localStorage.removeItem(HAS_SEEN_PRS_STORAGE_KEY);
    }
  } catch {
    // Ignore storage cleanup errors in restricted environments.
  }
  notify();
}
