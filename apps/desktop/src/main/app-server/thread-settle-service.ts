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
  type NavigationQueryIndex,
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
type SettleTarget = ThreadRef & { key: string; seenUpdatedAt?: number };

const MAX_GROUP_DEPTH = 32;

/**
 * Settle and Unsettle on a thread this desktop owns, for its own windows or
 * for a peer. Settle files a thread and its local descendants away in its
 * project's Settled section: it writes `settledAt`, clears pins and snoozes,
 * and marks each thread read in one commit, then releases their live sessions,
 * messaging bindings, wakes, and dependent waits. Unsettle clears `settledAt`
 * on the thread and its settled local descendants in one commit, while leaving
 * any settled ancestors and siblings settled. Settle is refused while the
 * thread or any thread in its tray is working.
 */
export async function setLocalThreadSettled(
  request: Omit<SetThreadSettledRequest, "federationTarget">,
): Promise<SetThreadSettledResponse> {
  const backend = request.backend ?? "codex";
  const ref = { backend, threadId: request.threadId };
  const refKey = buildThreadIdentityKey(backend, ref.threadId);
  const registry = getDesktopBackendRegistry();
  if (request.settled) {
    const busy = registry.threadSettleBusy(ref);
    if (busy) return { ...ref, refusal: busy };
  }
  const index = await loadLocalNavigationQueryIndex({ callerReason: "settle-thread", registry });
  const self = index.threads.find((thread) => !thread.federation && thread.source === backend && thread.id === ref.threadId);
  const tray = navigationThreadDescendantsResolver(index)(ref);
  if (request.settled) {
    // A running sub-agent or background task is the thread's own work too.
    if (self && trayBusy([self])) return { ...ref, refusal: "running" };
    if (trayBusy(tray)) return { ...ref, refusal: "subthread-working" };
  }
  const targets = buildGroupSettleTargets(
    [{ ...ref, ...(request.seenUpdatedAt !== undefined ? { seenUpdatedAt: request.seenUpdatedAt } : {}) }],
    tray,
    request.settled,
  );
  // Check the live records again inside the lifecycle locks: a turn that
  // started while the index loaded must refuse Settle atomically.
  let refusal: SetThreadSettledResponse["refusal"];
  const existing = getExistingDesktopBackendRegistry();
  const { result: changed, errorsByKey } = await withIsolatedThreadsLifecycleMutations(
    existing,
    targets.map((target) => ({ backend: target.backend, threadId: target.threadId })),
    async (admittedKeys) => {
      if (!admittedKeys.has(refKey)) return [];
      if (request.settled) {
        if (admittedKeys.size < targets.length) {
          refusal = "subthread-working";
          return [];
        }
        refusal = registry.threadSettleBusy(ref)
          ?? (tray.some((thread) => registry.threadSettleBusy({ backend: thread.source, threadId: thread.id }))
            ? "subthread-working" : undefined);
        if (refusal) return [];
      }
      const ready = request.settled
        ? targets
        : targets.filter((target) => admittedKeys.has(target.key));
      if (!ready.length) return [];
      return getDesktopOverlayStore().setThreadsSettled({
        threads: ready.map(({ backend: targetBackend, threadId, seenUpdatedAt }) => ({
          backend: targetBackend,
          threadId,
          ...(seenUpdatedAt !== undefined ? { seenUpdatedAt } : {}),
        })),
        settled: request.settled,
        at: Date.now(),
        captureUndo: true,
      });
    },
  );
  const rootError = errorsByKey.get(refKey);
  if (rootError) throw rootError;
  if (refusal) return { ...ref, refusal };
  const undoToken = capturePlacementUndo(changed);
  const seenByKey = new Map(targets.map((target) => [target.key, target.seenUpdatedAt]));
  await announceBulkSettleChanges(changed, seenByKey);
  if (request.settled) {
    if (changed.length > 0) {
      for (const entry of changed) {
        void registry.releaseSettledThreadSession(entry);
      }
      await registry.cleanupMessagingForSettledThreads(changed);
      // The whole tray is filed away: a wake on any of its threads would
      // un-settle it.
      releaseSettledThreads([ref, ...localRefs(tray)]);
    } else {
      void registry.releaseSettledThreadSession(ref);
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
 * Settle or unsettle multiple local threads (and their local descendants) in
 * one SQLite commit. Loads the navigation index once, resolves subtrees and
 * busy checks in O(n) time across the batch, and reports per-thread busy
 * refusals without aborting idle threads.
 */
export async function setLocalThreadsSettled(request: {
  threads: readonly { backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number }[];
  settled: boolean;
}): Promise<BulkSetLocalThreadsSettledEntry[]> {
  if (request.threads.length === 0) return [];
  const registry = getDesktopBackendRegistry();
  const results = new Map<string, BulkSetLocalThreadsSettledEntry>();
  const candidates: Array<{ backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number; key: string }> = [];

  const index = await loadLocalNavigationQueryIndex({ callerReason: "settle-thread", registry });
  const graph = buildLocalTrayGraph(index);
  const busyMemo = request.settled ? createSubtreeBusyMemo(graph, registry) : undefined;

  const seenCandidateKeys = new Set<string>();
  const callerSeenByKey = new Map<string, number>();
  for (const thread of request.threads) {
    const key = buildThreadIdentityKey(thread.backend, thread.threadId);
    if (thread.seenUpdatedAt !== undefined && !callerSeenByKey.has(key)) {
      callerSeenByKey.set(key, thread.seenUpdatedAt);
    }
    if (seenCandidateKeys.has(key) || results.has(key)) continue;
    if (request.settled) {
      const refusal = busyMemo!(thread, key);
      if (refusal) {
        results.set(key, { backend: thread.backend, threadId: thread.threadId, refusal, changed: false });
        continue;
      }
    }
    seenCandidateKeys.add(key);
    candidates.push({ ...thread, key });
  }

  // Expand all candidates + their local descendants once in O(n) total.
  const expanded = expandLocalTargets(candidates, graph, request.settled, callerSeenByKey);
  let changed: ReturnType<ReturnType<typeof getDesktopOverlayStore>["setThreadsSettled"]> = [];
  if (expanded.length > 0) {
    const existing = getExistingDesktopBackendRegistry();
    const { result, errorsByKey } = await withIsolatedThreadsLifecycleMutations(
      existing,
      expanded.map((target) => ({ backend: target.backend, threadId: target.threadId })),
      async (admittedKeys) => {
        const readyTargets: SettleTarget[] = [];
        const addedReadyKeys = new Set<string>();
        if (request.settled) {
          const liveBlocked = createLiveSubtreeBlockedMemo(graph, registry, admittedKeys);
          for (const candidate of candidates) {
            if (!admittedKeys.has(candidate.key)) continue;
            const refusal = liveBlocked(candidate, candidate.key);
            if (refusal) {
              results.set(candidate.key, {
                backend: candidate.backend,
                threadId: candidate.threadId,
                refusal,
                changed: false,
              });
              continue;
            }
            collectSubtreeTargets(candidate, graph, true, callerSeenByKey, addedReadyKeys, readyTargets);
          }
        } else {
          for (const target of expanded) {
            if (!admittedKeys.has(target.key) || addedReadyKeys.has(target.key)) continue;
            addedReadyKeys.add(target.key);
            readyTargets.push(target);
          }
        }
        if (!readyTargets.length) return [];
        return getDesktopOverlayStore().setThreadsSettled({
          threads: readyTargets.map(({ backend, threadId, seenUpdatedAt }) => ({
            backend,
            threadId,
            ...(seenUpdatedAt !== undefined ? { seenUpdatedAt } : {}),
          })),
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
      if (candidate && !results.has(key)) {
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
    const seenByKey = new Map(expanded.map((target) => [target.key, target.seenUpdatedAt]));
    await announceBulkSettleChanges(changed, seenByKey);
    if (request.settled) {
      for (const entry of changed) {
        void registry.releaseSettledThreadSession(entry);
      }
      await registry.cleanupMessagingForSettledThreads(changed);
      releaseSettledThreads(changed.map(({ backend, threadId }) => ({ backend, threadId })));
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
 * the ones the operator confirmed (along with their local descendants), in one
 * commit. Threads that started work, were pinned or settled, or left the
 * project since the list was read are skipped, never forced.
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
  const graph = buildLocalTrayGraph(index);
  const busyMemo = createSubtreeBusyMemo(graph, registry);
  const idle: NavigationThreadSummary[] = [];
  let skippedBusy = 0;
  for (const root of roots) {
    const key = buildThreadIdentityKey(root.source, root.id);
    if (busyMemo({ backend: root.source, threadId: root.id }, key) !== undefined) skippedBusy += 1;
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
  const confirmedKeys = new Set(confirmed.map((thread) => buildThreadIdentityKey(thread.backend, thread.threadId)));
  const callerSeenByKey = new Map<string, number>();
  for (const thread of confirmed) {
    if (thread.seenUpdatedAt !== undefined) {
      callerSeenByKey.set(buildThreadIdentityKey(thread.backend, thread.threadId), thread.seenUpdatedAt);
    }
  }
  const expanded = expandLocalTargets(
    confirmed.map((thread) => ({
      backend: thread.backend,
      threadId: thread.threadId,
      key: buildThreadIdentityKey(thread.backend, thread.threadId),
    })),
    graph,
    true,
    callerSeenByKey,
  );
  const changed = getDesktopOverlayStore().setThreadsSettled({
    threads: expanded.map(({ backend, threadId, seenUpdatedAt }) => ({
      backend,
      threadId,
      ...(seenUpdatedAt !== undefined ? { seenUpdatedAt } : {}),
    })),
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
    releaseSettledThreads(changed.map(({ backend, threadId }) => ({ backend, threadId })));
  }
  const settledRoots = changed.filter((thread) => confirmedKeys.has(buildThreadIdentityKey(thread.backend, thread.threadId))).length;
  return { directoryKey: request.directoryKey, candidates, skippedBusy, settled: settledRoots, ...(undoToken ? { undoToken } : {}) };
}

type LocalTrayGraph = {
  localByKey: Map<string, NavigationThreadSummary>;
  childrenByParent: Map<string, NavigationThreadSummary[]>;
};

/** Build local parent->children adjacency once per index for O(n) batch operations. */
function buildLocalTrayGraph(index: NavigationQueryIndex): LocalTrayGraph {
  const localByKey = new Map<string, NavigationThreadSummary>();
  const uniqueKeyById = new Map<string, string | null>();
  for (const thread of index.threads) {
    if (thread.federation) continue;
    const key = buildThreadIdentityKey(thread.source, thread.id);
    localByKey.set(key, thread);
    const existing = uniqueKeyById.get(thread.id);
    if (existing === undefined) uniqueKeyById.set(thread.id, key);
    else if (existing !== key) uniqueKeyById.set(thread.id, null);
  }
  const childrenByParent = new Map<string, NavigationThreadSummary[]>();
  for (const [key, thread] of localByKey) {
    const parentId = thread.parentThreadId?.trim();
    if (!parentId || thread.parentThreadInstanceId) continue;
    const explicitKey = buildThreadIdentityKey(thread.parentThreadBackend ?? thread.source, parentId);
    const parentKey = localByKey.has(explicitKey) || thread.parentThreadBackend
      ? explicitKey
      : uniqueKeyById.get(parentId) ?? undefined;
    if (!parentKey || parentKey === key || !localByKey.has(parentKey)) continue;
    const siblings = childrenByParent.get(parentKey);
    if (siblings) siblings.push(thread);
    else childrenByParent.set(parentKey, [thread]);
  }
  return { localByKey, childrenByParent };
}

function createSubtreeBusyMemo(
  graph: LocalTrayGraph,
  registry: ReturnType<typeof getDesktopBackendRegistry>,
): (ref: ThreadRef, key: string) => SetThreadSettledResponse["refusal"] {
  const minBusyDepth = new Map<string, number>();
  const visiting = new Set<string>();
  const ownRefusal = (ref: ThreadRef, key: string): SetThreadSettledResponse["refusal"] => {
    const live = registry.threadSettleBusy(ref);
    if (live) return live;
    const summary = graph.localByKey.get(key);
    if (summary && (summary.hasActiveSubAgent === true || summary.hasBackgroundTasks === true)) return "running";
    return undefined;
  };
  const nearestBusy = (ref: ThreadRef, key: string): number => {
    const cached = minBusyDepth.get(key);
    if (cached !== undefined) return cached;
    if (ownRefusal(ref, key) !== undefined) {
      minBusyDepth.set(key, 0);
      return 0;
    }
    const children = graph.childrenByParent.get(key);
    if (!children || children.length === 0) {
      minBusyDepth.set(key, Infinity);
      return Infinity;
    }
    visiting.add(key);
    let nearest = Infinity;
    for (const child of children) {
      const childKey = buildThreadIdentityKey(child.source, child.id);
      if (visiting.has(childKey)) continue;
      const depth = nearestBusy({ backend: child.source, threadId: child.id }, childKey);
      if (depth + 1 < nearest) {
        nearest = depth + 1;
        if (nearest === 1) break;
      }
    }
    visiting.delete(key);
    minBusyDepth.set(key, nearest);
    return nearest;
  };
  return (ref, key) => {
    const own = ownRefusal(ref, key);
    if (own) return own;
    return nearestBusy(ref, key) <= MAX_GROUP_DEPTH ? "subthread-working" : undefined;
  };
}

function createLiveSubtreeBlockedMemo(
  graph: LocalTrayGraph,
  registry: ReturnType<typeof getDesktopBackendRegistry>,
  admittedKeys: ReadonlySet<string>,
): (ref: ThreadRef, key: string) => SetThreadSettledResponse["refusal"] {
  const minBlockedDepth = new Map<string, number>();
  const visiting = new Set<string>();
  const nearestBlocked = (ref: ThreadRef, key: string): number => {
    const cached = minBlockedDepth.get(key);
    if (cached !== undefined) return cached;
    if (!admittedKeys.has(key) || registry.threadSettleBusy(ref) !== undefined) {
      minBlockedDepth.set(key, 0);
      return 0;
    }
    const children = graph.childrenByParent.get(key);
    if (!children || children.length === 0) {
      minBlockedDepth.set(key, Infinity);
      return Infinity;
    }
    visiting.add(key);
    let nearest = Infinity;
    for (const child of children) {
      const childKey = buildThreadIdentityKey(child.source, child.id);
      if (visiting.has(childKey)) continue;
      const depth = nearestBlocked({ backend: child.source, threadId: child.id }, childKey);
      if (depth + 1 < nearest) {
        nearest = depth + 1;
        if (nearest === 1) break;
      }
    }
    visiting.delete(key);
    minBlockedDepth.set(key, nearest);
    return nearest;
  };
  return (ref, key) => {
    const own = registry.threadSettleBusy(ref);
    if (own) return own;
    return nearestBlocked(ref, key) <= MAX_GROUP_DEPTH ? "subthread-working" : undefined;
  };
}

function collectSubtreeTargets(
  root: ThreadRef & { key: string },
  graph: LocalTrayGraph,
  settled: boolean,
  callerSeenByKey: ReadonlyMap<string, number>,
  visited: Set<string>,
  output: SettleTarget[],
): void {
  if (visited.has(root.key)) return;
  visited.add(root.key);
  const rootSummary = graph.localByKey.get(root.key);
  const rootSeen = settled ? (callerSeenByKey.get(root.key) ?? rootSummary?.updatedAt) : undefined;
  output.push({
    backend: root.backend,
    threadId: root.threadId,
    key: root.key,
    ...(rootSeen !== undefined ? { seenUpdatedAt: rootSeen } : {}),
  });
  let level: string[] = [root.key];
  for (let depth = 0; depth < MAX_GROUP_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const parentKey of level) {
      for (const child of graph.childrenByParent.get(parentKey) ?? []) {
        const childKey = buildThreadIdentityKey(child.source, child.id);
        if (visited.has(childKey)) continue;
        visited.add(childKey);
        const childSeen = settled ? (callerSeenByKey.get(childKey) ?? child.updatedAt) : undefined;
        output.push({
          backend: child.source,
          threadId: child.id,
          key: childKey,
          ...(childSeen !== undefined ? { seenUpdatedAt: childSeen } : {}),
        });
        next.push(childKey);
      }
    }
    level = next;
  }
}

function expandLocalTargets(
  roots: readonly (ThreadRef & { key: string })[],
  graph: LocalTrayGraph,
  settled: boolean,
  callerSeenByKey: ReadonlyMap<string, number>,
): SettleTarget[] {
  const visited = new Set<string>();
  const output: SettleTarget[] = [];
  for (const root of roots) {
    collectSubtreeTargets(root, graph, settled, callerSeenByKey, visited, output);
  }
  return output;
}

function buildGroupSettleTargets(
  roots: readonly (ThreadRef & { seenUpdatedAt?: number })[],
  tray: readonly NavigationThreadSummary[],
  settled: boolean,
): SettleTarget[] {
  const seen = new Set<string>();
  const output: SettleTarget[] = [];
  for (const root of roots) {
    const key = buildThreadIdentityKey(root.backend, root.threadId);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({
      backend: root.backend,
      threadId: root.threadId,
      key,
      ...(settled && root.seenUpdatedAt !== undefined ? { seenUpdatedAt: root.seenUpdatedAt } : {}),
    });
  }
  for (const thread of tray) {
    if (thread.federation) continue;
    const key = buildThreadIdentityKey(thread.source, thread.id);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({
      backend: thread.source,
      threadId: thread.id,
      key,
      ...(settled && thread.updatedAt !== undefined ? { seenUpdatedAt: thread.updatedAt } : {}),
    });
  }
  return output;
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
 * A thread moved between trays. Because settlement is stored per thread,
 * moving an unsettled working thread under a settled parent never files the
 * working thread away; only ensure the moved thread itself is not settled
 * while it is working.
 */
export async function afterLocalThreadParentChanged(ref: ThreadRef): Promise<void> {
  try {
    const registry = getDesktopBackendRegistry();
    if (registry.threadSettleBusy(ref) === undefined) return;
    await registry.unsettleThreadAndAncestors(ref.backend, ref.threadId);
  } catch {
    // The move already landed; Settle catches up at the next turn start.
  }
}
