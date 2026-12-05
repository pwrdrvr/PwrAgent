import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "pwragent.todos.keepActiveIds";
const MAX_KEPT_IDS = 200;
const CHANGE_EVENT = "pwragent:stale-todo-keep-active-changed";

function readIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0).slice(-MAX_KEPT_IDS),
    );
  } catch {
    return new Set();
  }
}

function writeIds(ids: ReadonlySet<string>): void {
  try {
    const bounded = [...ids].slice(-MAX_KEPT_IDS);
    if (bounded.length === 0) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Storage quota / restricted context: keep in-memory state only.
  }
  try {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  } catch {
    // Ignore in non-DOM test environments.
  }
}

export function readStaleTodoKeepActiveIds(): ReadonlySet<string> {
  return readIds();
}

export function addStaleTodoKeepActiveId(id: string): ReadonlySet<string> {
  const next = readIds();
  if (!next.has(id)) {
    next.add(id);
    writeIds(next);
  }
  return next;
}

export function removeStaleTodoKeepActiveId(id: string): ReadonlySet<string> {
  const next = readIds();
  if (next.delete(id)) {
    writeIds(next);
  }
  return next;
}

/**
 * Local-only operator override ("Keep active") for the stale to-do scanner.
 * Zero SQLite writes; synchronized across components via localStorage + custom event.
 */
export function useStaleTodoKeepActiveIds(): {
  keepActiveIds: ReadonlySet<string>;
  markKeepActive: (id: string) => void;
  clearKeepActive: (id: string) => void;
} {
  const [keepActiveIds, setKeepActiveIds] = useState<ReadonlySet<string>>(() => readIds());

  useEffect(() => {
    const sync = () => setKeepActiveIds(readIds());
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const markKeepActive = useCallback((id: string) => {
    setKeepActiveIds(addStaleTodoKeepActiveId(id));
  }, []);

  const clearKeepActive = useCallback((id: string) => {
    setKeepActiveIds(removeStaleTodoKeepActiveId(id));
  }, []);

  return { keepActiveIds, markKeepActive, clearKeepActive };
}
