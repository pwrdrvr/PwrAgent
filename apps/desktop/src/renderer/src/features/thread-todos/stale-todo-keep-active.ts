import { useCallback, useEffect, useMemo, useState } from "react";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  buildThreadStalenessContextMap,
  partitionThreadTodosByStaleness,
  type StaleThreadTodoEntry,
  type ThreadTodoStalenessThreadContext,
} from "@pwragent/shared/thread-todo-staleness";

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

export interface ThreadTodoStalenessState {
  keepActiveIds: ReadonlySet<string>;
  markKeepActive: (todo: ThreadTodo) => void;
  threadStalenessByKey: ReadonlyMap<string, ThreadTodoStalenessThreadContext>;
  staleIds: ReadonlySet<string>;
  staleEntries: readonly StaleThreadTodoEntry[];
  activeOpenByThreadKey: ReadonlyMap<string, ThreadTodo[]>;
}

/**
 * Classifies open to-dos against loaded thread summaries with local `Keep active`
 * overrides and derives active per-thread counts with zero SQLite writes.
 */
export function useThreadTodoStaleness(
  threads: readonly NavigationThreadSummary[],
  openTodos: readonly ThreadTodo[],
  openByThreadKey: ReadonlyMap<string, ThreadTodo[]>,
): ThreadTodoStalenessState {
  const { keepActiveIds, markKeepActive: markKeepActiveId } = useStaleTodoKeepActiveIds();
  const threadStalenessByKey = useMemo(
    () => buildThreadStalenessContextMap(threads),
    [threads],
  );
  const partition = useMemo(
    () => partitionThreadTodosByStaleness(openTodos, threadStalenessByKey, {
      now: Date.now(),
      keepActiveIds,
    }),
    [keepActiveIds, openTodos, threadStalenessByKey],
  );
  const staleIds = useMemo(
    () => new Set(partition.stale.map((entry) => entry.todo.id)),
    [partition.stale],
  );
  const activeOpenByThreadKey = useMemo(() => {
    if (staleIds.size === 0) return openByThreadKey;
    const map = new Map<string, ThreadTodo[]>();
    for (const [key, list] of openByThreadKey) {
      const active = list.filter((todo) => !staleIds.has(todo.id));
      if (active.length > 0) map.set(key, active);
    }
    return map;
  }, [openByThreadKey, staleIds]);
  const markKeepActive = useCallback(
    (todo: ThreadTodo) => markKeepActiveId(todo.id),
    [markKeepActiveId],
  );
  return useMemo(() => ({
    keepActiveIds,
    markKeepActive,
    threadStalenessByKey,
    staleIds,
    staleEntries: partition.stale,
    activeOpenByThreadKey,
  }), [
    activeOpenByThreadKey,
    keepActiveIds,
    markKeepActive,
    partition.stale,
    staleIds,
    threadStalenessByKey,
  ]);
}
