import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey, type MarkThreadSeenRequest, type MarkThreadSeenResponse } from "@pwragent/shared/contracts/navigation";
import {
  getDesktopBackendRegistry,
  getExistingDesktopBackendRegistry,
} from "./backend-registry";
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
): Promise<Array<MarkThreadSeenResponse & { changed: boolean }>> {
  if (!threads.length) return [];
  const overlayStore = getDesktopOverlayStore();
  const markBatch = async (): Promise<Array<MarkThreadSeenResponse & { changed: boolean }>> => {
    if (overlayStore.markThreadsSeen) {
      return overlayStore.markThreadsSeen(threads);
    }
    const results: Array<MarkThreadSeenResponse & { changed: boolean }> = [];
    for (const thread of threads) {
      results.push({ ...(await overlayStore.markThreadSeen(thread)), changed: true });
    }
    return results;
  };
  const registry = getExistingDesktopBackendRegistry();
  let responses: Array<MarkThreadSeenResponse & { changed: boolean }>;
  if (registry) {
    const ordered = [...new Map(
      threads.map((thread) => [buildThreadIdentityKey(thread.backend, thread.threadId), thread]),
    ).entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, thread]) => ({ backend: thread.backend, threadId: thread.threadId }));
    const runWithMutations = async (index: number): Promise<Array<MarkThreadSeenResponse & { changed: boolean }>> => index >= ordered.length
      ? await markBatch()
      : await registry.withThreadLifecycleMutation(ordered[index]!, async () => await runWithMutations(index + 1));
    responses = await runWithMutations(0);
  } else {
    responses = await markBatch();
  }
  const eventRegistry = getDesktopBackendRegistry();
  for (const response of responses) {
    if (!response.changed) continue;
    await eventRegistry.publishLocalEvent({ backend: response.backend, notification: {
      method: "navigation/thread/seen", params: { threadId: response.threadId, seenUpdatedAt: response.seenUpdatedAt },
    } });
  }
  return responses;
}
