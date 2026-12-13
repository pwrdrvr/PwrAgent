import {
  buildThreadIdentityKey,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import { threadSettleRefusal } from "@pwragent/shared/contracts/thread-settle";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";

export type BulkSettleTargets = {
  /** Threads to settle, each once: a tray goes with its settled parent. */
  settle: NavigationThreadSummary[];
  /** Selected threads the Settle action will move into Settled, including held descendants. */
  settleCount: number;
  /** Selected threads settled now. */
  unsettle: NavigationThreadSummary[];
  /** Selected threads the Unsettle action will bring out of Settled, including selected tray descendants. */
  unsettleCount: number;
  /** Selected threads left alone because they or their loaded tray work. */
  working: number;
  /**
   * Selected threads held back for the nearest settled ancestor's tray, by
   * that ancestor's key. The owner checks the whole tray, loaded or not, so
   * when it refuses the ancestor these are settled on their own.
   */
  held: Map<string, NavigationThreadSummary[]>;
};

const MAX_DEPTH = 32;

function isSettled(thread: NavigationThreadSummary): boolean {
  return thread.settledAt !== undefined && !thread.pinnedRank;
}

function ownerInstanceIdOf(thread: NavigationThreadSummary): string | undefined {
  return thread.federation?.ref.target.scope === "remote"
    ? thread.federation.ref.target.instanceId
    : undefined;
}

/**
 * What a menu for several threads can Settle and Unsettle.
 *
 * Settle files a thread with its whole tray, so a selected thread whose
 * selected ancestor is settled too goes with that ancestor instead of being
 * settled on its own; Unsettle of the ancestor then brings the whole tray
 * back. A thread already inside a settled tray offers nothing, and a thread
 * that works, or whose loaded tray works, stays where it is, as the owner
 * would refuse it.
 *
 * Linear in the loaded threads plus the selected trays: the child index is
 * built once, not once per selected thread.
 */
export function bulkSettleTargets(
  selected: readonly NavigationThreadSummary[],
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>,
  offered: (thread: NavigationThreadSummary) => boolean,
): BulkSettleTargets {
  const live = new Map<string, NavigationThreadSummary>();
  for (const thread of selected) {
    const key = threadSummaryIdentityKey(thread);
    if (!live.has(key)) live.set(key, threadsByKey.get(key) ?? thread);
  }
  const getThread = (key: string): NavigationThreadSummary | undefined =>
    threadsByKey.get(key) ?? live.get(key);
  let uniqueKeyById: Map<string, string | null> | undefined;
  const resolveLegacyUniqueParentKey = (parentThreadId: string): string | undefined => {
    if (!uniqueKeyById) {
      uniqueKeyById = new Map<string, string | null>();
      const record = (key: string, candidate: NavigationThreadSummary): void => {
        const existing = uniqueKeyById!.get(candidate.id);
        if (existing === undefined) uniqueKeyById!.set(candidate.id, key);
        else if (existing !== key) uniqueKeyById!.set(candidate.id, null);
      };
      for (const [key, candidate] of threadsByKey) record(key, candidate);
      for (const [key, candidate] of live) {
        if (!threadsByKey.has(key)) record(key, candidate);
      }
    }
    return uniqueKeyById.get(parentThreadId) ?? undefined;
  };
  const parentOf = (thread: NavigationThreadSummary): string | undefined => {
    const parentThreadId = thread.parentThreadId?.trim();
    if (!parentThreadId) return undefined;
    const parentBackend = thread.parentThreadBackend ?? thread.source;
    const parentTarget = thread.parentThreadInstanceId
      ? { scope: "remote" as const, instanceId: thread.parentThreadInstanceId }
      : thread.federation?.ref.target;
    if (parentTarget) {
      const federatedKey = federatedThreadIdentityKey({
        backend: parentBackend,
        target: parentTarget,
        threadId: parentThreadId,
      });
      if (getThread(federatedKey) !== undefined) return federatedKey;
    }
    const explicitKey = buildThreadIdentityKey(parentBackend, parentThreadId);
    if (getThread(explicitKey) !== undefined || thread.parentThreadBackend) return explicitKey;
    return resolveLegacyUniqueParentKey(parentThreadId);
  };
  const ancestors = (key: string, thread: NavigationThreadSummary): string[] => {
    const chain: string[] = [];
    const seen = new Set([key]);
    for (let parentKey = parentOf(thread); parentKey && !seen.has(parentKey) && chain.length < MAX_DEPTH;) {
      chain.push(parentKey);
      seen.add(parentKey);
      const parent = getThread(parentKey);
      parentKey = parent ? parentOf(parent) : undefined;
    }
    return chain;
  };
  const settledCandidates: Array<[string, NavigationThreadSummary, string[]]> = [];
  const settledCandidateKeys = new Set<string>();
  const candidates: Array<[string, NavigationThreadSummary, string[]]> = [];
  for (const [key, thread] of live) {
    if (!offered(thread)) continue;
    const chain = ancestors(key, thread);
    if (isSettled(thread)) {
      settledCandidates.push([key, thread, chain]);
      settledCandidateKeys.add(key);
      continue;
    }
    candidates.push([key, thread, chain]);
  }
  // Unsettling a settled ancestor cascades only to descendants on the same
  // owner, so suppress a selected settled descendant only when an unbroken
  // same-owner chain reaches a selected settled ancestor.
  const hasSameOwnerSettledAncestor = (
    thread: NavigationThreadSummary,
    chain: readonly string[],
  ): boolean => {
    const ownerId = ownerInstanceIdOf(thread);
    for (const ancestorKey of chain) {
      const ancestor = getThread(ancestorKey);
      if (!ancestor || ownerInstanceIdOf(ancestor) !== ownerId) return false;
      if (settledCandidateKeys.has(ancestorKey)) return true;
    }
    return false;
  };
  const unsettle: NavigationThreadSummary[] = [];
  for (const [, thread, chain] of settledCandidates) {
    if (!hasSameOwnerSettledAncestor(thread, chain)) {
      unsettle.push(thread);
    }
  }
  const unsettleCount = settledCandidates.length;
  if (candidates.length === 0) {
    return { settle: [], settleCount: 0, unsettle, unsettleCount, working: 0, held: new Map() };
  }

  let working = 0;
  const ownIdleCandidates: Array<[string, NavigationThreadSummary, string[]]> = [];
  for (const candidate of candidates) {
    if (threadSettleRefusal(candidate[1]) !== undefined) {
      working += 1;
      continue;
    }
    ownIdleCandidates.push(candidate);
  }
  if (ownIdleCandidates.length === 0) {
    return { settle: [], settleCount: 0, unsettle, unsettleCount, working, held: new Map() };
  }

  const children = new Map<string, Array<[string, NavigationThreadSummary]>>();
  const addChild = (key: string, thread: NavigationThreadSummary): void => {
    if (!thread.parentThreadId) return;
    const parentKey = parentOf(thread);
    if (!parentKey || parentKey === key) return;
    const siblings = children.get(parentKey);
    if (siblings) siblings.push([key, thread]);
    else children.set(parentKey, [[key, thread]]);
  };
  for (const [key, thread] of threadsByKey) addChild(key, thread);
  for (const [key, thread] of live) {
    if (!threadsByKey.has(key)) addChild(key, thread);
  }

  const busyDepth = new Map<string, number>();
  const visiting = new Set<string>();
  const minBusyDepth = (key: string, thread: NavigationThreadSummary): number => {
    const cached = busyDepth.get(key);
    if (cached !== undefined) return cached;
    if (threadSettleRefusal(thread) !== undefined) {
      busyDepth.set(key, 0);
      return 0;
    }
    const list = children.get(key);
    if (!list || list.length === 0) {
      busyDepth.set(key, Infinity);
      return Infinity;
    }
    visiting.add(key);
    let nearest = Infinity;
    for (const [childKey, child] of list) {
      if (visiting.has(childKey)) continue;
      const childDepth = minBusyDepth(childKey, child);
      if (childDepth + 1 < nearest) {
        nearest = childDepth + 1;
        if (nearest === 1) break;
      }
    }
    visiting.delete(key);
    busyDepth.set(key, nearest);
    return nearest;
  };

  const idle = new Set<string>();
  const settleable: Array<[NavigationThreadSummary, string[]]> = [];
  for (const [key, thread, chain] of ownIdleCandidates) {
    if (minBusyDepth(key, thread) <= MAX_DEPTH) {
      working += 1;
      continue;
    }
    idle.add(key);
    settleable.push([thread, chain]);
  }
  const settle: NavigationThreadSummary[] = [];
  const held = new Map<string, NavigationThreadSummary[]>();
  for (const [thread, chain] of settleable) {
    // The chain runs from the parent up, so the first idle one is nearest.
    const holder = chain.find((ancestor) => idle.has(ancestor));
    if (holder === undefined) {
      settle.push(thread);
    } else {
      const list = held.get(holder);
      if (list) list.push(thread);
      else held.set(holder, [thread]);
    }
  }
  return { settle, settleCount: settleable.length, unsettle, unsettleCount, working, held };
}
