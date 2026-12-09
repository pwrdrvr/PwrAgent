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
  const admittedIndices: number[] = [];
  const { result: committed, errorsByKey } = await withIsolatedThreadsLifecycleMutations(
    registry,
    threads.map((thread) => ({ backend: thread.backend, threadId: thread.threadId })),
    async (admittedKeys): Promise<Array<MarkThreadSeenResponse & { changed: boolean }>> => {
      admittedIndices.length = 0;
      const admitted: Array<{ backend: AppServerBackendKind; threadId: string; seenAt?: number; seenUpdatedAt?: number }> = [];
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        if (!admittedKeys.has(buildThreadIdentityKey(thread.backend, thread.threadId))) continue;
        admittedIndices.push(i);
        admitted.push(thread);
      }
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
  const committedByIndex = new Map<number, MarkThreadSeenResponse & { changed: boolean }>();
  for (let i = 0; i < admittedIndices.length; i += 1) {
    const entry = committed[i];
    if (entry) committedByIndex.set(admittedIndices[i]!, entry);
  }
  const eventRegistry = getDesktopBackendRegistry();
  for (const response of committed) {
    if (!response.changed) continue;
    await eventRegistry.publishLocalEvent({ backend: response.backend, notification: {
      method: "navigation/thread/seen", params: { threadId: response.threadId, seenUpdatedAt: response.seenUpdatedAt },
    } });
  }
  const fallbackSeenAt = Date.now();
  return threads.map((thread, index) => {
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
    return committedByIndex.get(index) ?? {
      backend: thread.backend,
      threadId: thread.threadId,
      seenAt: thread.seenAt ?? fallbackSeenAt,
      seenUpdatedAt: thread.seenUpdatedAt,
      changed: false,
    };
  });
}
