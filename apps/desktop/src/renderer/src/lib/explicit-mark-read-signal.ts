// Renderer-local signal: the operator chose Mark Read for these threads, or
// for every thread in these projects.
//
// The transcript's "New" line holds for a whole visit, through the read a
// reply writes and reads from other windows or peers. Only an explicit Mark
// Read takes it down, and the thread's summary cannot tell that apart from
// the other paths: all of them move the same seen watermark. The sidebar's
// Mark Read actions announce here, for a thread and for a project.
//
// Nothing is stored or sent. Per-window by construction: each renderer
// window is its own module instance.

import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";

export type ExplicitMarkRead = {
  /** Thread identity keys (`threadSummaryIdentityKey`). */
  threadKeys: ReadonlySet<string>;
  /**
   * Project keys, as the sidebar's directory rows carry them: a linked
   * directory's `classifyDirectory` key, or `unlinked` for threads with none.
   */
  directoryKeys: ReadonlySet<string>;
};

type Listener = (marked: ExplicitMarkRead) => void;

const listeners = new Set<Listener>();
const NONE: ReadonlySet<string> = new Set();

function emit(marked: ExplicitMarkRead): void {
  if (marked.threadKeys.size === 0 && marked.directoryKeys.size === 0) return;
  for (const listener of listeners) {
    listener(marked);
  }
}

export function announceExplicitMarkRead(threadKeys: Iterable<string>): void {
  emit({ threadKeys: new Set(threadKeys), directoryKeys: NONE });
}

/** Mark Read on whole projects: every thread linked to one of them. */
export function announceDirectoriesMarkedRead(directoryKeys: Iterable<string>): void {
  emit({ threadKeys: NONE, directoryKeys: new Set(directoryKeys) });
}

/** Subscribe to explicit Mark Read actions. Returns an unsubscribe fn. */
export function subscribeExplicitMarkRead(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Whether a Mark Read covers this thread: by its own key, or through any
 * project it is linked to. A thread with no linked directory sits in the
 * `unlinked` project, as the sidebar groups it.
 */
export function markReadCoversThread(
  marked: ExplicitMarkRead,
  threadKey: string,
  linkedDirectories: NavigationThreadSummary["linkedDirectories"] | undefined,
): boolean {
  if (marked.threadKeys.has(threadKey)) return true;
  if (marked.directoryKeys.size === 0 || linkedDirectories === undefined) return false;
  if (linkedDirectories.length === 0) return marked.directoryKeys.has("unlinked");
  return linkedDirectories.some((directory) => marked.directoryKeys.has(classifyDirectory(directory).key));
}
