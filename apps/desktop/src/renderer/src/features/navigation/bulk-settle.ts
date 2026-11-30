import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadSettleRefusal } from "@pwragent/shared/contracts/thread-settle";
import { resolveThreadParentKey } from "@pwragent/shared/subthreads";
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
  const parentOf = (thread: NavigationThreadSummary): string | undefined =>
    thread.parentThreadId ? resolveThreadParentKey(thread, threadsByKey) : undefined;
  const ancestors = (key: string, thread: NavigationThreadSummary): string[] => {
    const chain: string[] = [];
    const seen = new Set([key]);
    for (let parentKey = parentOf(thread); parentKey && !seen.has(parentKey) && chain.length < MAX_DEPTH;) {
      chain.push(parentKey);
      seen.add(parentKey);
      const parent = threadsByKey.get(parentKey);
      parentKey = parent ? parentOf(parent) : undefined;
    }
    return chain;
  };
  const unsettle: NavigationThreadSummary[] = [];
  const unsettleKeys = new Set<string>();
  const settledTrayAncestors: string[][] = [];
  const candidates: Array<[string, NavigationThreadSummary, string[]]> = [];
  for (const [key, thread] of live) {
    if (!offered(thread)) continue;
    if (isSettled(thread)) {
      unsettle.push(thread);
      unsettleKeys.add(key);
      continue;
    }
    const chain = ancestors(key, thread);
    const settledAncestors = chain.filter((ancestor) => {
      const parent = threadsByKey.get(ancestor);
      return parent !== undefined && isSettled(parent);
    });
    if (settledAncestors.length > 0) {
      settledTrayAncestors.push(settledAncestors);
      continue;
    }
    candidates.push([key, thread, chain]);
  }
  const unsettleCount = unsettle.length + settledTrayAncestors.filter((settledAncestors) =>
    settledAncestors.every((ancestor) => unsettleKeys.has(ancestor)),
  ).length;
  if (candidates.length === 0) {
    return { settle: [], settleCount: 0, unsettle, unsettleCount, working: 0, held: new Map() };
  }

  const children = new Map<string, NavigationThreadSummary[]>();
  for (const [key, thread] of threadsByKey) {
    const parentKey = parentOf(thread);
    if (!parentKey || parentKey === key) continue;
    const siblings = children.get(parentKey) ?? [];
    siblings.push(thread);
    children.set(parentKey, siblings);
  }
  const tray = (key: string): NavigationThreadSummary[] => {
    const result: NavigationThreadSummary[] = [];
    const seen = new Set([key]);
    let level = [key];
    for (let depth = 0; depth < MAX_DEPTH && level.length; depth += 1) {
      level = level.flatMap((parentKey) => (children.get(parentKey) ?? []).flatMap((child) => {
        const childKey = threadSummaryIdentityKey(child);
        if (seen.has(childKey)) return [];
        seen.add(childKey);
        result.push(child);
        return [childKey];
      }));
    }
    return result;
  };
  let working = 0;
  const idle = new Set<string>();
  const settleable: Array<[NavigationThreadSummary, string[]]> = [];
  for (const [key, thread, chain] of candidates) {
    if (threadSettleRefusal(thread, tray(key)) !== undefined) {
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
    if (holder === undefined) settle.push(thread);
    else held.set(holder, [...held.get(holder) ?? [], thread]);
  }
  return { settle, settleCount: settleable.length, unsettle, unsettleCount, working, held };
}
