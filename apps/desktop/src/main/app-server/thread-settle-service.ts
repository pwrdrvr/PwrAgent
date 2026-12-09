import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  SETTLE_DIRECTORY_UNPINNED_MAX_THREADS,
  type SetThreadSettledRequest,
  type SetThreadSettledResponse,
  type SettleDirectoryUnpinnedRequest,
  type SettleDirectoryUnpinnedResponse,
} from "@pwragent/shared/contracts/thread-settle";
import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  listNavigationDirectoryUnpinnedRoots,
  navigationThreadDescendantsResolver,
} from "@pwragent/owner-core/navigation-query-projection";
import {
  getDesktopBackendRegistry,
  getExistingDesktopBackendRegistry,
} from "./backend-registry";
import { withIsolatedThreadsLifecycleMutations } from "./batch-thread-lifecycle-mutation";
import { loadLocalNavigationQueryIndex } from "./navigation-query-source";
import { capturePlacementUndo } from "./thread-placement-undo";
import { releaseSettledThreads } from "./settled-thread-release";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";

type ThreadRef = { backend: AppServerBackendKind; threadId: string };

/**
 * Settle and Unsettle on a thread this desktop owns, for its own windows or
 * for a peer. Settle files a thread and its tray away in its project's
 * Settled section: it clears the pin and marks the thread read in one
 * commit, then releases its live session. It stops the tray's wakes and
 * marks done the waits that name one of its threads, so nothing automatic
 * un-settles it. It never archives at the harness.
 * Refused while the thread or any thread in its tray is working, it changes
 * nothing and says why.
 */
export async function setLocalThreadSettled(
  request: Omit<SetThreadSettledRequest, "federationTarget">,
): Promise<SetThreadSettledResponse> {
  const backend = request.backend ?? "codex";
  const ref = { backend, threadId: request.threadId };
  const registry = getDesktopBackendRegistry();
  let tray: NavigationThreadSummary[] = [];
  if (request.settled) {
    const busy = registry.threadSettleBusy(ref);
    if (busy) return { ...ref, refusal: busy };
    const index = await loadLocalNavigationQueryIndex({ callerReason: "settle-thread", registry });
    // A running sub-agent or background task is the thread's own work too.
    const self = index.threads.find((thread) => !thread.federation && thread.source === backend && thread.id === ref.threadId);
    if (self && trayBusy([self])) return { ...ref, refusal: "running" };
    tray = navigationThreadDescendantsResolver(index)(ref);
    if (trayBusy(tray)) return { ...ref, refusal: "subthread-working" };
  }
  // Check the live records again at the write: a turn that started while the
  // index loaded has already run its un-settle, so it must refuse here.
  let refusal: SetThreadSettledResponse["refusal"];
  const write = async () => {
    if (request.settled) {
      refusal = registry.threadSettleBusy(ref)
        ?? (tray.some((thread) => registry.threadSettleBusy({ backend: thread.source, threadId: thread.id }))
          ? "subthread-working" : undefined);
      if (refusal) return [];
    }
    return getDesktopOverlayStore().setThreadsSettled({
      threads: [{ ...ref, ...(request.seenUpdatedAt !== undefined ? { seenUpdatedAt: request.seenUpdatedAt } : {}) }],
      settled: request.settled,
      at: Date.now(),
      captureUndo: true,
    });
  };
  const existing = getExistingDesktopBackendRegistry();
  const changed = existing
    ? await existing.withThreadLifecycleMutation(ref, write)
    : await write();
  if (refusal) return { ...ref, refusal };
  const undoToken = capturePlacementUndo(changed);
  await announceSettleChanges(changed, request.seenUpdatedAt);
  if (request.settled) {
    void registry.releaseSettledThreadSession(ref);
    if (changed.length > 0) {
      await registry.cleanupMessagingForSettledThread(ref);
      // The whole tray is filed away: a wake on any of its threads would
      // un-settle it.
      releaseSettledThreads([ref, ...localRefs(tray)]);
    }
  }
  const overlay = await getDesktopOverlayStore().getThreadOverlayState(ref);
  return { ...ref, ...(overlay?.settledAt !== undefined ? { settledAt: overlay.settledAt } : {}), ...(undoToken ? { undoToken } : {}) };
}

export type BulkSetLocalThreadsSettledEntry = {
  backend: AppServerBackendKind;
  threadId: string;
  settledAt?: number;
  refusal?: SetThreadSettledResponse["refusal"];
  changed: boolean;
  error?: string;
};

/**
 * Settle or unsettle multiple local threads in one SQLite commit. Loads the
 * navigation index once for the batch and reports per-thread busy refusals
 * without aborting idle threads.
 */
export async function setLocalThreadsSettled(request: {
  threads: readonly { backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number }[];
  settled: boolean;
}): Promise<BulkSetLocalThreadsSettledEntry[]> {
  if (request.threads.length === 0) return [];
  const registry = getDesktopBackendRegistry();
  const results = new Map<string, BulkSetLocalThreadsSettledEntry>();
  const traysByKey = new Map<string, NavigationThreadSummary[]>();
  const candidates: Array<{ backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number; key: string }> = [];

  const index = request.settled
    ? await loadLocalNavigationQueryIndex({ callerReason: "settle-thread", registry })
    : undefined;
  const descendantsOf = index ? navigationThreadDescendantsResolver(index) : undefined;
  const localByKey = index
    ? new Map(
        index.threads
          .filter((thread) => !thread.federation)
          .map((thread) => [buildThreadIdentityKey(thread.source, thread.id), thread]),
      )
    : undefined;

  const seenCandidateKeys = new Set<string>();
  for (const thread of request.threads) {
    const key = buildThreadIdentityKey(thread.backend, thread.threadId);
    if (seenCandidateKeys.has(key) || results.has(key)) continue;
    if (request.settled) {
      const busy = registry.threadSettleBusy(thread);
      if (busy) {
        results.set(key, { backend: thread.backend, threadId: thread.threadId, refusal: busy, changed: false });
        continue;
      }
      const self = localByKey?.get(key);
      if (self && trayBusy([self])) {
        results.set(key, { backend: thread.backend, threadId: thread.threadId, refusal: "running", changed: false });
        continue;
      }
      const tray = descendantsOf?.(thread) ?? [];
      if (trayBusy(tray)) {
        results.set(key, { backend: thread.backend, threadId: thread.threadId, refusal: "subthread-working", changed: false });
        continue;
      }
      traysByKey.set(key, tray);
    }
    seenCandidateKeys.add(key);
    candidates.push({ ...thread, key });
  }

  let changed: ReturnType<ReturnType<typeof getDesktopOverlayStore>["setThreadsSettled"]> = [];
  if (candidates.length > 0) {
    const existing = getExistingDesktopBackendRegistry();
    const { result, errorsByKey } = await withIsolatedThreadsLifecycleMutations(
      existing,
      candidates.map((candidate) => ({ backend: candidate.backend, threadId: candidate.threadId })),
      async (admittedKeys) => {
        const ready: Array<{ backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number }> = [];
        for (const candidate of candidates) {
          if (!admittedKeys.has(candidate.key)) continue;
          if (request.settled) {
            const tray = traysByKey.get(candidate.key) ?? [];
            const refusal = registry.threadSettleBusy(candidate)
              ?? (tray.some((thread) => registry.threadSettleBusy({ backend: thread.source, threadId: thread.id }))
                ? "subthread-working"
                : undefined);
            if (refusal) {
              results.set(candidate.key, {
                backend: candidate.backend,
                threadId: candidate.threadId,
                refusal,
                changed: false,
              });
              continue;
            }
          }
          ready.push({
            backend: candidate.backend,
            threadId: candidate.threadId,
            ...(candidate.seenUpdatedAt !== undefined ? { seenUpdatedAt: candidate.seenUpdatedAt } : {}),
          });
        }
        if (!ready.length) return [];
        return getDesktopOverlayStore().setThreadsSettled({
          threads: ready,
          settled: request.settled,
          at: Date.now(),
          captureUndo: true,
        });
      },
    );
    changed = result;
    const candidateByKey = new Map(candidates.map((entry) => [entry.key, entry]));
    for (const [key, error] of errorsByKey) {
      const candidate = candidateByKey.get(key);
      if (candidate) {
        results.set(key, {
          backend: candidate.backend,
          threadId: candidate.threadId,
          changed: false,
          error: error.message,
        });
      }
    }
  }

  const changedByKey = new Map(
    changed.map((entry) => [buildThreadIdentityKey(entry.backend, entry.threadId), entry]),
  );
  if (changed.length > 0) {
    capturePlacementUndo(changed);
    const seenByKey = new Map(candidates.map((candidate) => [candidate.key, candidate.seenUpdatedAt]));
    await announceBulkSettleChanges(changed, seenByKey);
    if (request.settled) {
      for (const entry of changed) {
        void registry.releaseSettledThreadSession(entry);
      }
      await registry.cleanupMessagingForSettledThreads(changed);
      releaseSettledThreads(changed.flatMap((entry) => {
        const key = buildThreadIdentityKey(entry.backend, entry.threadId);
        return [
          { backend: entry.backend, threadId: entry.threadId },
          ...localRefs(traysByKey.get(key) ?? []),
        ];
      }));
    }
  }

  const reportedChangedKeys = new Set<string>();
  return request.threads.map((thread) => {
    const key = buildThreadIdentityKey(thread.backend, thread.threadId);
    const refused = results.get(key);
    if (refused) return refused;
    const updated = changedByKey.get(key);
    if (updated && !reportedChangedKeys.has(key)) {
      reportedChangedKeys.add(key);
      return {
        backend: thread.backend,
        threadId: thread.threadId,
        ...(updated.settledAt !== undefined ? { settledAt: updated.settledAt } : {}),
        changed: true,
      };
    }
    return {
      backend: thread.backend,
      threadId: thread.threadId,
      ...(updated?.settledAt !== undefined ? { settledAt: updated.settledAt } : {}),
      changed: false,
    };
  });
}

/**
 * Settle Unpinned…: list a project's idle Unpinned roots, or settle exactly
 * the ones the operator confirmed, in one commit. Threads that started work,
 * were pinned or settled, or left the project since the list was read are
 * skipped, never forced.
 */
export async function settleLocalDirectoryUnpinned(
  request: Omit<SettleDirectoryUnpinnedRequest, "federationTarget">,
): Promise<SettleDirectoryUnpinnedResponse> {
  const registry = getDesktopBackendRegistry();
  const index = await loadLocalNavigationQueryIndex({
    callerReason: "settle-directory-unpinned",
    registry,
  });
  const roots = listNavigationDirectoryUnpinnedRoots(index, request.directoryKey);
  const descendantsOf = navigationThreadDescendantsResolver(index);
  const idle: NavigationThreadSummary[] = [];
  let skippedBusy = 0;
  for (const root of roots) {
    if (trayBusy([root, ...descendantsOf({ backend: root.source, threadId: root.id })])) skippedBusy += 1;
    else idle.push(root);
  }
  const candidates = idle.slice(0, SETTLE_DIRECTORY_UNPINNED_MAX_THREADS).map((thread) => ({
    backend: thread.source,
    threadId: thread.id,
    title: thread.title,
    ...(thread.updatedAt !== undefined ? { updatedAt: thread.updatedAt } : {}),
  }));
  if (!request.threads) return { directoryKey: request.directoryKey, candidates, skippedBusy };
  const eligible = new Set(candidates.map((candidate) => buildThreadIdentityKey(candidate.backend, candidate.threadId)));
  const confirmed = request.threads
    .slice(0, SETTLE_DIRECTORY_UNPINNED_MAX_THREADS)
    .filter((thread) => eligible.has(buildThreadIdentityKey(thread.backend, thread.threadId)));
  const changed = getDesktopOverlayStore().setThreadsSettled({
    threads: confirmed,
    settled: true,
    at: Date.now(),
    captureUndo: true,
  });
  const undoToken = capturePlacementUndo(changed);
  await announceDirectorySettle(request.directoryKey, changed);
  for (const thread of changed) {
    void registry.releaseSettledThreadSession(thread);
  }
  if (changed.length > 0) {
    await registry.cleanupMessagingForSettledThreads(changed);
    releaseSettledThreads(changed.flatMap((thread) => [
      { backend: thread.backend, threadId: thread.threadId },
      ...localRefs(descendantsOf(thread)),
    ]));
  }
  return { directoryKey: request.directoryKey, candidates, skippedBusy, settled: changed.length, ...(undoToken ? { undoToken } : {}) };
}

/** A peer's thread in the tray belongs to that peer's Settle. */
function localRefs(threads: readonly NavigationThreadSummary[]): ThreadRef[] {
  return threads.flatMap((thread) => thread.federation ? [] : [{ backend: thread.source, threadId: thread.id }]);
}

/**
 * Any of these threads is working or has a queued send. Turns and queued
 * sends come from this owner's live records, which a turn's end updates at
 * once; the summary's status follows the provider's listing and can lag it.
 * Sub-agents and background tasks come from the summary.
 */
function trayBusy(threads: readonly NavigationThreadSummary[]): boolean {
  const registry = getDesktopBackendRegistry();
  return threads.some((thread) => thread.hasActiveSubAgent === true || thread.hasBackgroundTasks === true
    || registry.threadSettleBusy({ backend: thread.source, threadId: thread.id }) !== undefined);
}

async function announceSettleChanges(
  changed: ReadonlyArray<ThreadRef & { settledAt?: number; unpinned: boolean }>,
  seenUpdatedAt?: number,
): Promise<void> {
  const registry = getDesktopBackendRegistry();
  for (const thread of changed) {
    const { backend, threadId } = thread;
    if (thread.unpinned) {
      await registry.publishLocalEvent({ backend, notification: { method: "thread/pin/removed", params: { threadId } } });
    }
    if (thread.settledAt !== undefined) {
      await registry.publishLocalEvent({ backend, notification: {
        method: "navigation/thread/seen", params: { threadId, seenUpdatedAt },
      } });
    }
    await registry.publishLocalEvent({ backend, notification: {
      method: "thread/settled/updated",
      params: { threadId, ...(thread.settledAt !== undefined ? { settledAt: thread.settledAt } : {}) },
    } });
  }
}

async function announceBulkSettleChanges(
  changed: ReadonlyArray<ThreadRef & { settledAt?: number; unpinned: boolean }>,
  seenUpdatedAtByKey: ReadonlyMap<string, number | undefined>,
): Promise<void> {
  if (!changed.length) return;
  const registry = getDesktopBackendRegistry();
  for (const thread of changed) {
    const { backend, threadId } = thread;
    if (thread.unpinned) {
      await registry.publishLocalEvent({ backend, notification: { method: "thread/pin/removed", params: { threadId } } });
    }
    if (thread.settledAt !== undefined) {
      const seenUpdatedAt = seenUpdatedAtByKey.get(buildThreadIdentityKey(backend, threadId));
      await registry.publishLocalEvent({ backend, notification: {
        method: "navigation/thread/seen", params: { threadId, seenUpdatedAt },
      } });
    }
  }
  const byBackend = new Map<AppServerBackendKind, Array<ThreadRef & { settledAt?: number; unpinned: boolean }>>();
  for (const thread of changed) {
    const list = byBackend.get(thread.backend) ?? [];
    list.push(thread);
    byBackend.set(thread.backend, list);
  }
  for (const [backend, threads] of byBackend) {
    await registry.publishLocalEvent({ backend, notification: {
      method: "thread/settled/updated",
      params: {
        threadId: threads[0]!.threadId,
        ...(threads[0]!.settledAt !== undefined ? { settledAt: threads[0]!.settledAt } : {}),
        ...(threads.length > 1 ? { threadIds: threads.map((thread) => thread.threadId) } : {}),
      },
    } });
  }
}

/**
 * Settle Unpinned… changes up to a thousand threads in one commit, so it is
 * announced as one: the project's read state, as Mark Read on the project
 * announces it, and one Settle listing every thread. Per-thread events would
 * reach every window and peer once per thread.
 */
async function announceDirectorySettle(
  directoryKey: string,
  changed: ReadonlyArray<ThreadRef & { settledAt?: number; unpinned: boolean }>,
): Promise<void> {
  if (!changed.length) return;
  const registry = getDesktopBackendRegistry();
  // Settle Unpinned… lists unpinned roots; a pin cleared since is still announced.
  for (const thread of changed.filter((candidate) => candidate.unpinned)) {
    await registry.publishLocalEvent({ backend: thread.backend, notification: {
      method: "thread/pin/removed", params: { threadId: thread.threadId },
    } });
  }
  await registry.publishLocalEvent({ backend: "codex", notification: {
    method: "navigation/directory/seen", params: { directoryKey, changedCount: changed.length },
  } });
  for (const backend of new Set(changed.map((thread) => thread.backend))) {
    const threads = changed.filter((thread) => thread.backend === backend);
    await registry.publishLocalEvent({ backend, notification: {
      method: "thread/settled/updated",
      params: {
        threadId: threads[0]!.threadId,
        ...(threads[0]!.settledAt !== undefined ? { settledAt: threads[0]!.settledAt } : {}),
        ...(threads.length > 1 ? { threadIds: threads.map((thread) => thread.threadId) } : {}),
      },
    } });
  }
}

/**
 * A thread moved between trays. When it or a thread in its tray is working,
 * each settled thread now above it is un-settled, as a turn start would: a
 * working thread is never filed away. An idle move leaves Settle as it is.
 */
export async function afterLocalThreadParentChanged(ref: ThreadRef): Promise<void> {
  try {
    const registry = getDesktopBackendRegistry();
    if (registry.threadSettleBusy(ref) === undefined) {
      const index = await loadLocalNavigationQueryIndex({ callerReason: "settle-thread-moved", registry });
      if (!trayBusy(navigationThreadDescendantsResolver(index)(ref))) return;
    }
    await registry.unsettleThreadAndAncestors(ref.backend, ref.threadId);
  } catch {
    // The move already landed; Settle catches up at the next turn start.
  }
}
