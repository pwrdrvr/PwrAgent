import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";

function remoteOwnerOf(thread: NavigationThreadSummary): string | undefined {
  const target = thread.federation?.ref.target;
  return target?.scope === "remote" ? target.instanceId : undefined;
}

/**
 * Every loaded thread's parent, across machines, as identity keys. Only
 * parents that are loaded themselves are listed, and the result is a forest:
 * following it from any thread always ends.
 *
 * Each owner keeps its own links free of loops, but no owner sees a whole
 * chain that crosses machines, so together their links can form one (A's
 * thread under B's, and B's under A's). A loop has no top-level row, so every
 * member would vanish from the list. Its oldest thread is made the root
 * instead: a thread cannot have been started by one that came later. The
 * choice depends on the loop's members alone, not on which owner answered
 * first, so rows keep their place across refreshes.
 */
export function resolveAllMachinesThreadParents(
  threads: Iterable<NavigationThreadSummary>,
  localInstanceId: string | undefined,
): ReadonlyMap<string, string> {
  const rows = new Map<string, NavigationThreadSummary>();
  const keysByOwnerAndId = new Map<string, string[]>();
  // A peer names this machine by its instance id; its own rows carry none.
  const ownerAndId = (owner: string | undefined, threadId: string) =>
    JSON.stringify([owner === localInstanceId ? null : owner ?? null, threadId]);
  for (const thread of threads) {
    const key = threadSummaryIdentityKey(thread);
    if (rows.has(key)) continue;
    rows.set(key, thread);
    const slot = ownerAndId(remoteOwnerOf(thread), thread.id);
    const keys = keysByOwnerAndId.get(slot);
    if (keys) keys.push(key);
    else keysByOwnerAndId.set(slot, [key]);
  }

  const parents = new Map<string, string>();
  for (const [key, thread] of rows) {
    if (!thread.parentThreadId) continue;
    const candidates = keysByOwnerAndId.get(
      ownerAndId(thread.parentThreadInstanceId ?? remoteOwnerOf(thread), thread.parentThreadId),
    ) ?? [];
    const withBackend = (backend: string) => candidates.find((candidate) => rows.get(candidate)!.source === backend);
    // Links saved before `parentThreadBackend` existed: same provider first,
    // then the only thread with that id. An ambiguous id stays top-level.
    const parent = thread.parentThreadBackend
      ? withBackend(thread.parentThreadBackend)
      : withBackend(thread.source) ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (parent) parents.set(key, parent);
  }

  const createdAt = (key: string) => rows.get(key)!.createdAt ?? Number.POSITIVE_INFINITY;
  const checked = new Set<string>();
  for (const start of rows.keys()) {
    const path = new Set<string>();
    let cursor: string | undefined = start;
    while (cursor !== undefined && !checked.has(cursor) && !path.has(cursor)) {
      path.add(cursor);
      cursor = parents.get(cursor);
    }
    if (cursor !== undefined && path.has(cursor)) {
      const walked = [...path];
      const loop = walked.slice(walked.indexOf(cursor));
      parents.delete(loop.reduce((oldest, key) =>
        createdAt(key) < createdAt(oldest) || (createdAt(key) === createdAt(oldest) && key < oldest) ? key : oldest));
    }
    for (const key of path) checked.add(key);
  }
  return parents;
}
