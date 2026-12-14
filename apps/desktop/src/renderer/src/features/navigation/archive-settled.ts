import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import {
  isNavigationThreadRunning,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import { isThreadSnoozed } from "@pwragent/shared/contracts/thread-snooze";
import type { DesktopApi } from "../../lib/desktop-api";
import { offlinePeerFailure } from "../../lib/federation-error";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import {
  ArchiveGroupUnavailableError,
  readLocalNavigationArchiveGroups,
  readNavigationArchiveGroup,
  type NavigationArchiveMember,
} from "../../lib/navigation-archive-group";
import { resolveThreadParentKey } from "@pwragent/shared/subthreads";

const DAY_MS = 86_400_000;

/** The most settled roots one Archive Settled pass reads and plans. */
export const ARCHIVE_SETTLED_MAX_ROOTS = 1_000;

export type ArchiveSettledAgeOptionId = "1d" | "3d" | "7d" | "30d" | "all";

export type ArchiveSettledAgeOption = {
  id: ArchiveSettledAgeOptionId;
  /** Short phrase for summaries, e.g. "older than 7 days" or "all settled". */
  label: string;
  /** Menu item label with ellipsis. */
  menuLabel: string;
  /** Minimum settled age in ms, or undefined for all settled threads. */
  minAgeMs?: number;
  /** Whole days threshold, when age-filtered. */
  days?: number;
};

function ageOption(id: ArchiveSettledAgeOptionId, days: number): ArchiveSettledAgeOption {
  const span = `${days} ${days === 1 ? "day" : "days"}`;
  return {
    id,
    label: `older than ${span}`,
    menuLabel: `Older than ${span}…`,
    days,
    minAgeMs: days * DAY_MS,
  };
}

export const ARCHIVE_SETTLED_AGE_OPTIONS: readonly ArchiveSettledAgeOption[] = [
  ageOption("1d", 1),
  ageOption("3d", 3),
  ageOption("7d", 7),
  ageOption("30d", 30),
  { id: "all", label: "all settled", menuLabel: "All settled…" },
];

export type ArchiveSettledMatchedRoot = {
  root: NavigationThreadSummary;
  /** Number of unique sub-threads in this root's tray that archive before it. */
  descendantCount: number;
};

export type ArchiveSettledSelection = {
  /** Matched settled roots, oldest settled first. */
  matchedRoots: ArchiveSettledMatchedRoot[];
  /**
   * Exact deduplicated list to archive, in descendant-first order (children
   * before their settled parent so no sub-thread is ungrouped back to Unpinned).
   */
  archiveOrder: NavigationThreadSummary[];
  /**
   * Prerequisite descendant keys per settled root key. In sequential archive
   * mode, if any prerequisite fails to archive, the dependent root is skipped
   * so no surviving sub-thread is ungrouped back to Unpinned.
   */
  prerequisiteKeysByThreadKey: ReadonlyMap<string, readonly string[]>;
  /** Total threads that will be archived (matched roots + unique tray descendants). */
  totalCount: number;
  /** Unique sub-threads included from settled trays. */
  descendantCount: number;
  /** Settled roots matching the age filter that could not be archived (busy or unsupported). */
  skippedCount: number;
};

function isBusyForArchive(
  thread: Pick<NavigationThreadSummary, "threadStatus" | "hasActiveSubAgent" | "hasBackgroundTasks" | "queuedTurns"> & {
    queueCount?: number;
  },
): boolean {
  return (
    isNavigationThreadRunning(thread)
    || (thread.queuedTurns?.length ?? 0) > 0
    || (thread.queueCount ?? 0) > 0
  );
}

/**
 * Pure candidate-set selection for Archive Settled:
 * - Includes only settled, unpinned, idle, non-archived ordinary threads
 *   matching the chosen age filter (`all` or `now - settledAt >= minAgeMs`).
 * - Excludes pinned, unsettled, snoozed, archived, and native sub-agent threads.
 *   Disconnected roots and trays are outside the search, including its counts.
 * - Counts settled roots matching the age filter that are busy or fail
 *   `canArchive` (or whose tray contains a busy/unarchivable descendant) in
 *   `skippedCount` without including them.
 * - Orders matched roots oldest-settled first, and orders `archiveOrder`
 *   descendant-first with deduplication.
 */
export function selectArchiveSettledCandidates(params: {
  roots: readonly NavigationThreadSummary[];
  now: number;
  option: ArchiveSettledAgeOption;
  canArchive: (thread: NavigationThreadSummary) => boolean;
  /**
   * Descendants inside a settled root's tray, in descendant-first order.
   * Must not include the root's unsettled parent.
   */
  descendantsOf?: (root: NavigationThreadSummary) => readonly NavigationThreadSummary[];
}): ArchiveSettledSelection {
  const { roots, now, option, canArchive, descendantsOf } = params;
  const eligibleRoots: NavigationThreadSummary[] = [];
  let skippedCount = 0;

  for (const root of roots) {
    if (root.codexNativeSubAgent !== undefined) continue;
    if (root.archivedAt !== undefined) continue;
    if (root.pinnedRank !== undefined) continue;
    if (root.settledAt === undefined || !Number.isFinite(root.settledAt)) continue;
    if (isThreadSnoozed(root, now)) continue;
    if (option.minAgeMs !== undefined && now - root.settledAt < option.minAgeMs) continue;
    if (root.federation?.peerStatus === "disconnected") continue;
    if (isBusyForArchive(root) || !canArchive(root)) {
      skippedCount += 1;
      continue;
    }
    eligibleRoots.push(root);
  }

  eligibleRoots.sort((left, right) =>
    (left.settledAt ?? 0) - (right.settledAt ?? 0)
    || left.id.localeCompare(right.id),
  );

  const rootKeys = new Set(eligibleRoots.map(threadSummaryIdentityKey));
  const seenArchiveKeys = new Set<string>();
  const matchedRoots: ArchiveSettledMatchedRoot[] = [];
  const archiveOrder: NavigationThreadSummary[] = [];
  const prerequisiteKeysByThreadKey = new Map<string, string[]>();

  for (const root of eligibleRoots) {
    const rootKey = threadSummaryIdentityKey(root);
    const rawDescendants = descendantsOf ? descendantsOf(root) : [];
    if (rawDescendants.some((thread) => thread.federation?.peerStatus === "disconnected")) continue;
    const trayDescendants: NavigationThreadSummary[] = [];
    let trayBlocked = false;

    for (const descendant of rawDescendants) {
      const descKey = threadSummaryIdentityKey(descendant);
      if (descKey === rootKey) continue;
      if (descendant.codexNativeSubAgent !== undefined || descendant.archivedAt !== undefined) continue;
      if (isBusyForArchive(descendant) || !canArchive(descendant)) {
        trayBlocked = true;
        break;
      }
      if (!seenArchiveKeys.has(descKey) && !rootKeys.has(descKey)) {
        trayDescendants.push(descendant);
      }
    }

    if (trayBlocked) {
      skippedCount += 1;
      continue;
    }

    const addedDescendantKeys: string[] = [];
    for (const descendant of trayDescendants) {
      const descKey = threadSummaryIdentityKey(descendant);
      if (seenArchiveKeys.has(descKey)) continue;
      seenArchiveKeys.add(descKey);
      archiveOrder.push(descendant);
      addedDescendantKeys.push(descKey);
    }

    if (!seenArchiveKeys.has(rootKey)) {
      seenArchiveKeys.add(rootKey);
      archiveOrder.push(root);
      matchedRoots.push({ root, descendantCount: addedDescendantKeys.length });
      if (addedDescendantKeys.length > 0) {
        prerequisiteKeysByThreadKey.set(rootKey, addedDescendantKeys);
      }
    }
  }

  return {
    matchedRoots,
    archiveOrder,
    prerequisiteKeysByThreadKey,
    totalCount: archiveOrder.length,
    descendantCount: archiveOrder.length - matchedRoots.length,
    skippedCount,
  };
}

const SYNTHETIC_QUEUED_TURN = [
  {
    queueEntryId: "owner-reported-queued-turn",
    origin: "manual" as const,
    displayText: "",
    createdAt: 0,
    position: 0,
  },
];

function archiveMemberToSummary(
  member: NavigationArchiveMember,
  loadedByKey: ReadonlyMap<string, NavigationThreadSummary>,
): NavigationThreadSummary {
  const key = threadSummaryIdentityKey(member);
  const existing = loadedByKey.get(key);
  const mergedFederation = member.federation
    ? {
        ...existing?.federation,
        ...member.federation,
        ...(member.federation.peerStatus !== undefined || existing?.federation?.peerStatus !== undefined
          ? { peerStatus: member.federation.peerStatus ?? existing?.federation?.peerStatus }
          : {}),
        ...(member.federation.capabilities !== undefined || existing?.federation?.capabilities !== undefined
          ? { capabilities: member.federation.capabilities ?? existing?.federation?.capabilities }
          : {}),
      }
    : existing?.federation;
  const queuedTurns = existing?.queuedTurns?.length
    ? existing.queuedTurns
    : member.hasQueuedTurns
      ? SYNTHETIC_QUEUED_TURN
      : undefined;

  if (existing) {
    return {
      ...existing,
      ...(member.threadStatus !== undefined ? { threadStatus: member.threadStatus } : {}),
      ...(member.hasActiveSubAgent !== undefined ? { hasActiveSubAgent: member.hasActiveSubAgent } : {}),
      ...(member.hasBackgroundTasks !== undefined ? { hasBackgroundTasks: member.hasBackgroundTasks } : {}),
      ...(queuedTurns ? { queuedTurns } : {}),
      ...(member.archivedAt !== undefined ? { archivedAt: member.archivedAt } : {}),
      ...(member.pinnedRank !== undefined ? { pinnedRank: member.pinnedRank } : {}),
      ...(member.settledAt !== undefined ? { settledAt: member.settledAt } : {}),
      ...(member.codexNativeSubAgent !== undefined ? { codexNativeSubAgent: member.codexNativeSubAgent } : {}),
      ...(member.parentThreadId !== undefined ? { parentThreadId: member.parentThreadId } : {}),
      ...(member.parentThreadBackend !== undefined ? { parentThreadBackend: member.parentThreadBackend } : {}),
      ...(member.parentThreadInstanceId !== undefined ? { parentThreadInstanceId: member.parentThreadInstanceId } : {}),
      ...(mergedFederation ? { federation: mergedFederation } : {}),
    };
  }
  return {
    id: member.id,
    source: member.source,
    title: member.title ?? member.id,
    titleSource: member.titleSource ?? "explicit",
    executionMode: "default",
    createdAt: 0,
    updatedAt: 0,
    inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: member.linkedDirectories ?? [],
    ...(member.gitBranch !== undefined ? { gitBranch: member.gitBranch } : {}),
    ...(member.threadStatus !== undefined ? { threadStatus: member.threadStatus } : {}),
    ...(member.hasActiveSubAgent !== undefined ? { hasActiveSubAgent: member.hasActiveSubAgent } : {}),
    ...(member.hasBackgroundTasks !== undefined ? { hasBackgroundTasks: member.hasBackgroundTasks } : {}),
    ...(queuedTurns ? { queuedTurns } : {}),
    ...(member.archivedAt !== undefined ? { archivedAt: member.archivedAt } : {}),
    ...(member.pinnedRank !== undefined ? { pinnedRank: member.pinnedRank } : {}),
    ...(member.settledAt !== undefined ? { settledAt: member.settledAt } : {}),
    ...(member.codexNativeSubAgent !== undefined ? { codexNativeSubAgent: member.codexNativeSubAgent } : {}),
    ...(member.parentThreadId !== undefined ? { parentThreadId: member.parentThreadId } : {}),
    ...(member.parentThreadBackend !== undefined ? { parentThreadBackend: member.parentThreadBackend } : {}),
    ...(member.parentThreadInstanceId !== undefined ? { parentThreadInstanceId: member.parentThreadInstanceId } : {}),
    ...(mergedFederation ? { federation: mergedFederation } : {}),
  };
}

function threadBelongsToDirectory(
  thread: NavigationThreadSummary,
  directoryKey: string,
): boolean {
  if (thread.checkoutProject?.key === directoryKey) return true;
  if (thread.linkedDirectories.some((linked) => classifyDirectory(linked).key === directoryKey)) {
    return true;
  }
  return directoryKey === "unlinked" && thread.linkedDirectories.length === 0 && !thread.checkoutProject;
}

/** Loaded threads by identity and by parent, built once per search. One
 * search reads many projects and many roots; rebuilding these for each made
 * it projects × loaded threads, and roots × loaded threads per project. */
export type LoadedThreadIndex = {
  byKey: ReadonlyMap<string, NavigationThreadSummary>;
  childrenByParent: ReadonlyMap<string, readonly NavigationThreadSummary[]>;
};

export function indexLoadedThreads(loadedThreads: readonly NavigationThreadSummary[]): LoadedThreadIndex {
  const byKey = new Map(loadedThreads.map((thread) => [threadSummaryIdentityKey(thread), thread]));
  const childrenByParent = new Map<string, NavigationThreadSummary[]>();
  for (const thread of loadedThreads) {
    const parentKey = resolveThreadParentKey(thread, byKey);
    if (!parentKey) continue;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(thread);
    else childrenByParent.set(parentKey, [thread]);
  }
  return { byKey, childrenByParent };
}

function collectLoadedDescendantsPostOrder(
  root: NavigationThreadSummary,
  { childrenByParent }: LoadedThreadIndex,
): NavigationThreadSummary[] {
  const result: NavigationThreadSummary[] = [];
  const visited = new Set<string>([threadSummaryIdentityKey(root)]);
  const visit = (parentKey: string, depth: number): void => {
    if (depth > 32) return;
    for (const child of childrenByParent.get(parentKey) ?? []) {
      const key = threadSummaryIdentityKey(child);
      if (visited.has(key)) continue;
      visited.add(key);
      visit(key, depth + 1);
      result.push(child);
    }
  };
  visit(threadSummaryIdentityKey(root), 0);
  return result;
}

function filterSettledTrayDescendants(
  root: NavigationThreadSummary,
  descendants: readonly NavigationThreadSummary[],
  localInstanceId?: string,
): NavigationThreadSummary[] {
  const rootKey = threadSummaryIdentityKey(root);
  const canonicalRootKey = root.federation?.ref.target.scope === "remote"
    && localInstanceId
    && root.federation.ref.target.instanceId === localInstanceId
    ? `${root.source}:${root.id}`
    : rootKey;
  const byKey = new Map<string, NavigationThreadSummary>([[rootKey, root], [canonicalRootKey, root]]);
  for (const member of descendants) byKey.set(threadSummaryIdentityKey(member), member);
  const isSettled = (thread: NavigationThreadSummary): boolean =>
    thread.pinnedRank === undefined && thread.settledAt !== undefined;
  const memo = new Map<string, boolean>([[rootKey, true], [canonicalRootKey, true]]);
  const inSettledTray = (thread: NavigationThreadSummary): boolean => {
    const key = threadSummaryIdentityKey(thread);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (!isSettled(thread)) {
      memo.set(key, false);
      return false;
    }
    const parentKey = resolveThreadParentKey(thread, byKey);
    const parent = parentKey ? byKey.get(parentKey) : undefined;
    // Mark false before recursing to guard against parent cycles.
    memo.set(key, false);
    const ok = parent !== undefined && inSettledTray(parent);
    memo.set(key, ok);
    return ok;
  };
  return descendants.filter(inSettledTray);
}

let nextSettledScan = 0;

/**
 * Discovers the project's complete Archive Settled plan:
 * - Reads all settled roots from the owner via `getNavigationQueryPage`
 *   (`kind: "directory", settled: "only"`), or falls back to `loadedThreads`
 *   when paged queries are unavailable.
 * - Expands settled roots that have sub-threads via `readNavigationArchiveGroup`
 *   so trays archive completely in descendant-first order.
 */
export async function discoverArchiveSettledPlan(params: {
  api?: Pick<DesktopApi, "getNavigationQueryPage" | "releaseNavigationQuery" | "readFederationHealth">;
  directoryKey: string;
  option: ArchiveSettledAgeOption;
  now: number;
  windowTarget?: FederationTarget;
  loadedThreads: readonly NavigationThreadSummary[];
  /** `indexLoadedThreads(loadedThreads)`, shared by a search over many
   * projects. Built here when absent. */
  loadedIndex?: LoadedThreadIndex;
  canArchive: (thread: NavigationThreadSummary) => boolean;
}): Promise<ArchiveSettledSelection> {
  const { api, directoryKey, option, now, windowTarget, loadedThreads, canArchive } = params;
  const loadedIndex = params.loadedIndex ?? indexLoadedThreads(loadedThreads);
  const loadedByKey = loadedIndex.byKey;

  let roots: NavigationThreadSummary[];
  const rootsWithOwnerChildren = new Set<string>();
  const rootsWithDetachedSettledChildren = new Set<string>();
  if (api?.getNavigationQueryPage) {
    const deadlineAt = Date.now() + 10_000;
    const isRetryableCursorError = (error: unknown): boolean => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("[navigation_cursor_expired]")
        || message === "Settled threads changed while reading them. Try again.";
    };
    const scanDirectory = async (): Promise<NavigationThreadSummary[]> => {
      const token = `archive-settled:${++nextSettledScan}`;
      const discovered: NavigationThreadSummary[] = [];
      const seenCursors = new Set<string>();
      const localOwnerChildren = new Set<string>();
      const localDetachedSettledChildren = new Set<string>();
      let cursor: string | undefined;
      let generation: string | undefined;
      let epoch: string | undefined;
      try {
        do {
          if (Date.now() >= deadlineAt) {
            throw new Error("Reading settled threads timed out. No threads were archived.");
          }
          const page = await api.getNavigationQueryPage!(
            {
              protocol: 2,
              consumer: "settings",
              inventory: windowTarget?.scope === "remote" ? "owner" : "viewer",
              query: { kind: "directory", directoryKey, roots: "unpinned", settled: "only" },
              pageSize: 100,
              ...(windowTarget ? { federationTarget: windowTarget } : {}),
              ...(cursor ? { cursor } : {}),
              deadlineAt,
            },
            token,
          );
          if (page.coverage.state === "degraded") {
            throw new Error("Settled thread list is incomplete: a provider did not list its threads. No threads were archived.");
          }
          if (page.coverage.state === "checking") {
            throw new Error("PwrAgent is still listing threads from its providers. Try again in a moment.");
          }
          if (
            page.protocol !== 2
            || page.unchanged
            || page.coverage.state !== "complete"
            || (generation && (generation !== page.generation || epoch !== page.ownerEpoch))
          ) {
            throw new Error("Settled threads changed while reading them. Try again.");
          }
          generation = page.generation;
          epoch = page.ownerEpoch;
          for (const entry of page.entries) {
            if (discovered.length >= ARCHIVE_SETTLED_MAX_ROOTS) {
              throw new Error(
                `This project has more than ${ARCHIVE_SETTLED_MAX_ROOTS.toLocaleString()} settled threads. Choose an older age to archive them in batches.`,
              );
            }
            discovered.push(entry.row);
            if ((entry.row.settledChildCount ?? 0) > 0) {
              localDetachedSettledChildren.add(threadSummaryIdentityKey(entry.row));
            }
            if (entry.row.ordinaryChildCount - (entry.row.settledChildCount ?? 0) > 0 || (entry.row.viewerChildCount ?? 0) > 0) {
              localOwnerChildren.add(threadSummaryIdentityKey(entry.row));
            }
          }
          cursor = page.nextCursor;
          if (!cursor && !page.complete) {
            throw new Error("Settled thread list is incomplete. No threads were archived.");
          }
          if (cursor && discovered.length >= ARCHIVE_SETTLED_MAX_ROOTS) {
            throw new Error(
              `This project has more than ${ARCHIVE_SETTLED_MAX_ROOTS.toLocaleString()} settled threads. Choose an older age to archive them in batches.`,
            );
          }
          if (cursor && (seenCursors.has(cursor) || page.entries.length === 0)) {
            throw new Error("Settled thread cursor did not advance.");
          }
          if (cursor) seenCursors.add(cursor);
        } while (cursor);
      } finally {
        await api.releaseNavigationQuery?.(token).catch(() => undefined);
      }
      for (const key of localDetachedSettledChildren) rootsWithDetachedSettledChildren.add(key);
      for (const key of localOwnerChildren) rootsWithOwnerChildren.add(key);
      return discovered;
    };
    try {
      try {
        roots = await scanDirectory();
      } catch (error) {
        if (!isRetryableCursorError(error) || Date.now() >= deadlineAt) throw error;
        roots = await scanDirectory();
      }
    } catch (error) {
      if (!offlinePeerFailure(error)) throw error;
      // A lost directory cursor cannot certify even the first page.
      return selectArchiveSettledCandidates({ roots: [], now, option, canArchive });
    }
  } else {
    const directoryMembers = loadedThreads.filter((thread) => threadBelongsToDirectory(thread, directoryKey));
    const directoryByKey = new Map(directoryMembers.map((thread) => [threadSummaryIdentityKey(thread), thread]));
    const hasSettledDirectParentInDirectory = (thread: NavigationThreadSummary): boolean => {
      const parentKey = resolveThreadParentKey(thread, directoryByKey);
      const parent = parentKey ? directoryByKey.get(parentKey) : undefined;
      return parent !== undefined && parent.pinnedRank === undefined && parent.settledAt !== undefined;
    };
    roots = directoryMembers.filter(
      (thread) => thread.pinnedRank === undefined && thread.settledAt !== undefined && !hasSettledDirectParentInDirectory(thread),
    );
  }

  // First pass: identify age-matched eligible roots so we only read sub-thread
  // groups for roots that actually matched the chosen age threshold.
  const preliminary = selectArchiveSettledCandidates({
    roots,
    now,
    option,
    canArchive,
  });

  const unavailable = new Set<string>();
  const blocked = new Set<string>();
  const descendantsByRootKey = new Map<string, NavigationThreadSummary[]>();
  const recordGroupMembers = (
    root: NavigationThreadSummary,
    rootKey: string,
    members: NavigationArchiveMember[],
    localInstanceId?: string,
  ): void => {
    const canonicalRootKey = root.federation?.ref.target.scope === "remote"
      && localInstanceId
      && root.federation.ref.target.instanceId === localInstanceId
      ? `${root.source}:${root.id}`
      : rootKey;
    const isRootMember = (member: NavigationArchiveMember): boolean => {
      const memberKey = threadSummaryIdentityKey(member);
      return memberKey === rootKey || memberKey === canonicalRootKey;
    };
    // The owner may have started work since the directory read. Check
    // its root as well as its children before offering this tray.
    const ownerRoot = members.find(isRootMember);
    if (ownerRoot && (ownerRoot.hasQueuedTurns || ownerRoot.archivedAt !== undefined || isNavigationThreadRunning(ownerRoot))) {
      blocked.add(rootKey);
      return;
    }
    const descendantSummaries = members
      .filter((member) => !isRootMember(member))
      .map((member) => archiveMemberToSummary(member, loadedByKey));
    // On owners with per-thread settlement, never archive an unsettled
    // descendant that was detached out of a settled parent's tray. Keep
    // legacy remote owners (where descendants lack `settledAt`) working.
    const ownerTracksPerThreadSettle = !root.federation
      || rootsWithDetachedSettledChildren.has(rootKey)
      || descendantSummaries.some((member) => member.settledAt !== undefined);
    const settledDescendants = ownerTracksPerThreadSettle
      ? filterSettledTrayDescendants(root, descendantSummaries, localInstanceId)
      : descendantSummaries;
    descendantsByRootKey.set(rootKey, settledDescendants);
  };

  if (api?.getNavigationQueryPage) {
    const rootsToExpand = preliminary.matchedRoots
      .map(({ root }) => root)
      .filter((root) => rootsWithOwnerChildren.has(threadSummaryIdentityKey(root)));
    if (rootsToExpand.length > 0) {
      // Read federation health once per discovery pass instead of once per root.
      const federationHealth = (await api.readFederationHealth?.())?.health;
      const localInstanceId = federationHealth?.instanceId;
      const isLocalRoot = (root: NavigationThreadSummary): boolean => (
        !root.federation
        && (!windowTarget || windowTarget.scope !== "remote" || windowTarget.instanceId === localInstanceId)
      );
      const localRoots = rootsToExpand.filter(isLocalRoot);
      const individualRoots = rootsToExpand.filter((root) => !isLocalRoot(root));

      if (localRoots.length >= 2) {
        const batched = await readLocalNavigationArchiveGroups({ api, roots: localRoots, federationHealth });
        for (const root of localRoots) {
          const rootKey = threadSummaryIdentityKey(root);
          const members = batched.resolved.get(rootKey);
          if (members) recordGroupMembers(root, rootKey, members, localInstanceId);
        }
        individualRoots.push(...batched.needsIndividual);
      } else {
        individualRoots.push(...localRoots);
      }

      for (const root of individualRoots) {
        const rootKey = threadSummaryIdentityKey(root);
        let members: NavigationArchiveMember[];
        try {
          members = await readNavigationArchiveGroup({ api, thread: root, windowTarget, federationHealth });
        } catch (error) {
          if (error instanceof ArchiveGroupUnavailableError && error.reason === "denied") {
            blocked.add(rootKey);
          } else if (error instanceof ArchiveGroupUnavailableError || offlinePeerFailure(error)) {
            unavailable.add(rootKey);
          } else {
            throw error;
          }
          continue;
        }
        recordGroupMembers(root, rootKey, members, localInstanceId);
      }
    }
  } else {
    for (const { root } of preliminary.matchedRoots) {
      const rootKey = threadSummaryIdentityKey(root);
      const loadedDescendants = collectLoadedDescendantsPostOrder(root, loadedIndex);
      const ownerTracksPerThreadSettle = !root.federation
        || loadedDescendants.some((member) => member.settledAt !== undefined);
      const settledLoadedDescendants = ownerTracksPerThreadSettle
        ? filterSettledTrayDescendants(root, loadedDescendants)
        : loadedDescendants;
      if (settledLoadedDescendants.length > 0) {
        descendantsByRootKey.set(rootKey, settledLoadedDescendants);
      }
    }
  }

  return selectArchiveSettledCandidates({
    roots: roots.filter((root) => !unavailable.has(threadSummaryIdentityKey(root))),
    now,
    option,
    canArchive: (thread) => !blocked.has(threadSummaryIdentityKey(thread)) && canArchive(thread),
    descendantsOf: (root) => descendantsByRootKey.get(threadSummaryIdentityKey(root)) ?? [],
  });
}

/**
 * Whether a window may archive a thread, by the sidebar's own rule: the
 * thread's backend is available and can archive, and a peer's thread needs a
 * connected peer that grants turn control.
 *
 * A window fronting a peer (`windowInstanceId`) is that peer's sidebar: its
 * own threads use `backends`, which are the peer's, and `remoteBackends`
 * never lists the peer. As in the sidebar's archive menu there, no thread
 * waits on a turn-control grant.
 */
export function settledThreadArchivable(
  backends: readonly BackendSummary[],
  remoteBackends?: ReadonlyMap<string, readonly BackendSummary[]>,
  windowInstanceId?: string,
): (thread: NavigationThreadSummary) => boolean {
  return (thread) => {
    const target = thread.federation?.ref.target;
    const owned = target?.scope === "remote" && target.instanceId !== windowInstanceId
      ? remoteBackends?.get(target.instanceId) ?? []
      : backends;
    const archivable = owned.some((backend) =>
      backend.kind === thread.source && backend.available && backend.capabilities.archiveThread === true);
    if (windowInstanceId !== undefined) return archivable;
    return archivable && (!thread.federation
      || (thread.federation.peerStatus === "connected" && thread.federation.capabilities?.includes("turn_control") === true));
  };
}
