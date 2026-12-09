import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey, type MarkThreadSeenRequest, type MarkThreadSeenResponse } from "@pwragent/shared/contracts/navigation";
import {
  getDesktopBackendRegistry,
  getExistingDesktopBackendRegistry,
} from "./backend-registry";
import { withIsolatedThreadsLifecycleMutations } from "./batch-thread-lifecycle-mutation";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";

/**
 * Marks a thread this desktop owns as seen, for its own window or for a peer.
 * The write waits for the thread's lifecycle mutations, and the
 * `navigation/thread/seen` it announces reaches every window and every
 * subscribed viewer, so a mark made from one place shows in all of them.
 */
export async function markLocalThreadSeen(
  request: Omit<MarkThreadSeenRequest, "backend" | "federationTarget"> & { backend: AppServerBackendKind },
): Promise<MarkThreadSeenResponse> {
  const { backend, threadId, seenAt, seenUpdatedAt } = request;
  const markSeen = async () => await getDesktopOverlayStore().markThreadSeen({
    backend,
    seenAt,
    seenUpdatedAt,
    threadId,
  });
  const registry = getExistingDesktopBackendRegistry();
  const response = registry
    ? await registry.withThreadLifecycleMutation({ backend, threadId }, markSeen)
    : await markSeen();
  await getDesktopBackendRegistry().publishLocalEvent({ backend, notification: {
    method: "navigation/thread/seen", params: { threadId, seenUpdatedAt },
  } });
  return response;
}

/**
 * Marks multiple local threads seen (or explicitly unread) in one SQLite
 * commit, announcing `navigation/thread/seen` for each changed thread.
 */
export async function markLocalThreadsSeen(
  threads: readonly { backend: AppServerBackendKind; threadId: string; seenAt?: number; seenUpdatedAt?: number }[],
): Promise<Array<MarkThreadSeenResponse & { changed: boolean; error?: string }>> {
  if (!threads.length) return [];
  const overlayStore = getDesktopOverlayStore();
  const registry = getExistingDesktopBackendRegistry();
  const { result: committed, errorsByKey } = await withIsolatedThreadsLifecycleMutations(
    registry,
    threads.map((thread) => ({ backend: thread.backend, threadId: thread.threadId })),
    async (admittedKeys): Promise<Array<MarkThreadSeenResponse & { changed: boolean }>> => {
      const admitted = threads.filter((thread) =>
        admittedKeys.has(buildThreadIdentityKey(thread.backend, thread.threadId)),
      );
      if (!admitted.length) return [];
      if (overlayStore.markThreadsSeen) {
        return overlayStore.markThreadsSeen(admitted);
      }
      const results: Array<MarkThreadSeenResponse & { changed: boolean }> = [];
      for (const thread of admitted) {
        results.push({ ...(await overlayStore.markThreadSeen(thread)), changed: true });
      }
      return results;
    },
  );
  const committedByKey = new Map(
    committed.map((entry) => [buildThreadIdentityKey(entry.backend, entry.threadId), entry]),
  );
  const eventRegistry = getDesktopBackendRegistry();
  for (const response of committed) {
    if (!response.changed) continue;
    await eventRegistry.publishLocalEvent({ backend: response.backend, notification: {
      method: "navigation/thread/seen", params: { threadId: response.threadId, seenUpdatedAt: response.seenUpdatedAt },
    } });
  }
  const fallbackSeenAt = Date.now();
  return threads.map((thread) => {
    const key = buildThreadIdentityKey(thread.backend, thread.threadId);
    const error = errorsByKey.get(key);
    if (error) {
      return {
        backend: thread.backend,
        threadId: thread.threadId,
        seenAt: thread.seenAt ?? fallbackSeenAt,
        seenUpdatedAt: thread.seenUpdatedAt,
        changed: false,
        error: error.message,
      };
    }
    return committedByKey.get(key) ?? {
      backend: thread.backend,
      threadId: thread.threadId,
      seenAt: thread.seenAt ?? fallbackSeenAt,
      seenUpdatedAt: thread.seenUpdatedAt,
      changed: false,
    };
  });
}
