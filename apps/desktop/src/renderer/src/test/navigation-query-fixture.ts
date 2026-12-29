import { threadSummaryIdentityKey } from "../lib/federated-thread-events";
import { navigationThreadSelectionKey } from "../lib/navigation-query-state";
import type { NavigationPresentedThread } from "../lib/navigation-loaded-rows";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import {
  buildThreadIdentityKey,
  navigationThreadInAttentionScope,
  type NavigationAttentionScope,
  type NavigationDirectorySummary,
  type NavigationQueryPage,
  type NavigationQueryRequest,
  type NavigationThreadSummary,
  type NavigationRow,
} from "@pwragent/shared/contracts/navigation";
import {
  earliestNextSnoozeWakeAt,
  isNavigationThreadInAttention,
  isThreadSnoozed,
} from "@pwragent/shared/contracts/thread-snooze";
import { rankDirectoryMentionMatches } from "@pwragent/shared/directory-mention-match";
import {
  addNavigationThreadStateCounts,
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import { rankThreadJumpMatches } from "@pwragent/shared/thread-jump-match";
import { getHomeDir } from "../lib/tildify-path";

type FixtureDirectory = Pick<NavigationDirectorySummary, "key" | "kind" | "label" | "path" | "checkoutPaths" | "latestUpdatedAt" | "pinnedRank" | "directoryThreadsCollapsed" | "settledCollapsed" | "snoozedCollapsed" | "gitStatus" | "gitStatusFetchedAt" | "launchpad" | "localAvailability" | "forgeAutomation" | "peerProject"> & {
  threadKeys?: string[];
  repositoryKey?: string;
  repositoryKeys?: string[];
};
const key = threadSummaryIdentityKey;
const parentKey = (thread: NavigationThreadSummary) => thread.parentThreadId
  ? navigationThreadSelectionKey({ backend: thread.parentThreadBackend ?? thread.source, threadId: thread.parentThreadId,
      ownerInstanceId: thread.parentThreadInstanceId ?? (thread.federation?.ref.target.scope === "remote" ? thread.federation.ref.target.instanceId : undefined) }) : undefined;
// The Attention card's conditional rows, each counted over Attention members
// with its scope's own predicate, as the owner counts them.
const scopeCount = (threads: readonly NavigationThreadSummary[], scope: "question" | "failed" | "held" | "delivery" | "blocked" | "waiting", now: number) => {
  const count = threads.filter((thread) => isNavigationThreadInAttention(thread, { now })
    && navigationThreadInAttentionScope(thread, scope, { now })).length;
  return count ? { [scope]: count } : {};
};
const counts = (threads: readonly NavigationThreadSummary[], now = Date.now()) => ({ total: threads.length,
  ...(threads.some((thread) => thread.pinnedRank) ? { pinned: threads.filter((thread) => thread.pinnedRank).length } : {}),
  active: threads.filter((thread) => thread.threadStatus === "active").length,
  activeRemote: threads.filter((thread) => thread.threadStatus === "active" && thread.federation?.ref.target.scope === "remote").length,
  unread: threads.filter((thread) => thread.inbox.inInbox).length,
  // A held message keeps a read thread to review, as an approval does.
  review: threads.filter((thread) => thread.threadStatus !== "active" && (thread.inbox.inInbox
    || ((thread.queueHeld === true || thread.dependencyReview === true || thread.dependencyBlocked === true)
      && !(thread.settledAt !== undefined && !thread.pinnedRank)))).length,
  ...scopeCount(threads, "question", now), ...scopeCount(threads, "failed", now),
  ...scopeCount(threads, "held", now), ...scopeCount(threads, "delivery", now),
  ...scopeCount(threads, "blocked", now), ...scopeCount(threads, "waiting", now) });

/** Test-owned complete population projected into the same independently paged collections as the owner. */
export function navigationQueryFixture(
  request: NavigationQueryRequest,
  population: {
    directories?: readonly FixtureDirectory[];
    threads?: readonly NavigationThreadSummary[];
  },
  options?: { ownerLensOrder?: boolean; now?: number; localInstanceId?: string },
): NavigationQueryPage {
  const now = options?.now ?? Date.now();
  const query = request.query;
  const target = request.federationTarget;
  const hasMountedRows = population.threads?.some((thread) => thread.federation);
  let all: NavigationThreadSummary[] = [...population.threads ?? []].map((thread) => target?.scope === "remote" && !hasMountedRows
    ? { ...thread, federation: { ref: { backend: thread.source, threadId: thread.id, target }, instanceLabel: target.instanceId, peerStatus: "connected" } } : thread);
  if (query.kind === "group-members" && request.inventory !== "viewer") all = all.filter((thread) =>
    (thread.federation?.ref.target.scope === "remote" ? thread.federation.ref.target.instanceId : undefined)
      === (target?.scope === "remote" ? target.instanceId : undefined));
  const byKey = new Map(all.map((thread) => [key(thread), thread]));
  const resolveParentKey = (thread: NavigationThreadSummary) => {
    const declared = parentKey(thread);
    if (!declared || byKey.has(declared)) return declared;
    if (options?.localInstanceId && thread.parentThreadInstanceId === options.localInstanceId && thread.parentThreadId) {
      const localKey = navigationThreadSelectionKey({ backend: thread.parentThreadBackend ?? thread.source, threadId: thread.parentThreadId });
      if (byKey.has(localKey)) return localKey;
    }
    if (thread.parentThreadBackend) return declared;
    const owner = thread.parentThreadInstanceId ?? (thread.federation?.ref.target.scope === "remote" ? thread.federation.ref.target.instanceId : undefined);
    const candidates = all.filter((candidate) => candidate.id === thread.parentThreadId
      && (candidate.federation?.ref.target.scope === "remote" ? candidate.federation.ref.target.instanceId : undefined) === owner);
    return candidates.length === 1 ? key(candidates[0]!) : declared;
  };
  const inDirectory = (directory: FixtureDirectory) => all.filter((thread) =>
    directory.threadKeys?.includes(key(thread))
      || (target?.scope === "remote" && !hasMountedRows && directory.threadKeys?.includes(buildThreadIdentityKey(thread.source, thread.id)))
      || thread.linkedDirectories.some((linked) => classifyDirectory(linked).key === directory.key));
  const childCounts = new Map<string, number>();
  for (const thread of all) {
    const parent = resolveParentKey(thread);
    if (parent) childCounts.set(parent, (childCounts.get(parent) ?? 0) + 1);
  }
  // Settle and Snooze within one project, as the owner files them.
  const threadSections = (members: readonly NavigationPresentedThread[]) => {
    const memberKeys = new Set(members.map(key));
    const parentOf = (thread: NavigationThreadSummary) => {
      const parent = byKey.get(resolveParentKey(thread) ?? "");
      return parent && memberKeys.has(key(parent)) ? parent : undefined;
    };
    const ownSettled = (thread: NavigationThreadSummary) => !thread.pinnedRank && thread.settledAt !== undefined;
    const ownSnoozed = (thread: NavigationThreadSummary) => isThreadSnoozed(thread, now);
    const inSettled = (thread: NavigationThreadSummary): boolean => ownSettled(thread);
    const inSnoozed = (thread: NavigationThreadSummary, depth = 0): boolean => !inSettled(thread)
      && (ownSnoozed(thread) || (depth < 32 && parentOf(thread) !== undefined && !inSettled(parentOf(thread)!) && inSnoozed(parentOf(thread)!, depth + 1)));
    const detachedSettled = (thread: NavigationThreadSummary) => !thread.codexNativeSubAgent
      && parentOf(thread) !== undefined
      && inSettled(thread) !== inSettled(parentOf(thread)!);
    const detachedSnoozed = (thread: NavigationThreadSummary) => !thread.codexNativeSubAgent
      && ownSnoozed(thread) && !inSettled(thread)
      && parentOf(thread) !== undefined && !inSnoozed(parentOf(thread)!);
    return { parentOf, inSettled, inSnoozed, detachedSettled, detachedSnoozed };
  };
  let threads = all;
  if (query.kind === "star-map" && query.projectKey !== undefined) {
    threads = all.filter((thread) => (thread.linkedDirectories[0]
      ? classifyDirectory(thread.linkedDirectories[0]).key : "__no-project__") === query.projectKey);
  }
  if (query.kind === "group-members") {
    threads = [];
    const visited = new Set<string>();
    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      for (const child of all.filter((thread) => !thread.codexNativeSubAgent && resolveParentKey(thread) === id)) visit(key(child));
      const root = byKey.get(id);
      if (root && !root.codexNativeSubAgent) threads.push(root);
    };
    for (const root of query.roots) visit(navigationThreadSelectionKey(root));
  }
  if (query.kind === "search") threads = rankThreadJumpMatches(all, query.text);
  if (query.kind === "lens") {
    if (query.lens === "attention") {
      threads = all.filter((thread) => isNavigationThreadInAttention(thread, { now }));
      const scope = query.attention;
      if (scope) threads = threads.filter((thread) => navigationThreadInAttentionScope(thread, scope, { now }));
    }
    else if (!options?.ownerLensOrder) threads = [...all].sort((left, right) => query.lens === "recents"
      ? (right.createdAt ?? 0) - (left.createdAt ?? 0) : (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
  }
  // The lens split: a subtree follows its root's pin, the pinned bucket
  // sorts by rank, and the owner acknowledges the split with a size.
  let lensRootCount: number | undefined;
  if (query.kind === "lens" && query.roots) {
    const rootOf = (thread: NavigationThreadSummary): NavigationThreadSummary => {
      const seen = new Set([key(thread)]);
      let current = thread;
      for (let parent = byKey.get(resolveParentKey(current) ?? ""); parent && !seen.has(key(parent));
        parent = byKey.get(resolveParentKey(current) ?? "")) {
        seen.add(key(parent));
        current = parent;
      }
      return current;
    };
    threads = threads.filter((thread) => Boolean(rootOf(thread).pinnedRank) === (query.roots === "pinned"));
    if (query.roots === "pinned") {
      threads = [...threads].sort((left, right) => Number(rootOf(left).pinnedRank) - Number(rootOf(right).pinnedRank));
    }
    lensRootCount = threads.filter((thread) => rootOf(thread) === thread).length;
  }
  const threadFilter = query.kind === "directory" || query.kind === "directory-index"
    ? normalizeNavigationThreadFilter(query.threadFilter) : undefined;
  // The Directories filter, as the owner applies it: matches outside Settled.
  const matchesThreadFilter = (thread: NavigationThreadSummary) => !thread.codexNativeSubAgent
    && !(thread.settledAt !== undefined && !thread.pinnedRank) && passesNavigationThreadFilter(thread, threadFilter, { now });
  if (query.kind === "directory" && threadFilter) {
    const directory = population.directories?.find((directory) => directory.key === query.directoryKey);
    threads = (directory ? inDirectory(directory) : []).filter(matchesThreadFilter)
      .filter((thread) => query.roots === "pinned" ? Boolean(thread.pinnedRank) : query.roots === "unpinned" ? !thread.pinnedRank : true)
      .sort((left, right) => left.pinnedRank && right.pinnedRank ? Number(left.pinnedRank) - Number(right.pinnedRank)
        : Number(Boolean(right.pinnedRank)) - Number(Boolean(left.pinnedRank)) || (right.createdAt ?? 0) - (left.createdAt ?? 0));
  } else if (query.kind === "directory") {
    const directory = population.directories?.find((directory) => directory.key === query.directoryKey);
    const members = directory ? inDirectory(directory) : [];
    const memberKeys = new Set(members.map(key));
    const sections = threadSections(members);
    threads = members.filter((thread) => !resolveParentKey(thread) || !memberKeys.has(resolveParentKey(thread)!)
      || (query.settled !== undefined && sections.detachedSettled(thread))
      || (query.snoozed !== undefined && sections.detachedSnoozed(thread)))
      .filter((thread) => query.roots === "pinned" ? Boolean(thread.pinnedRank) : query.roots === "unpinned" ? !thread.pinnedRank : true)
      .filter((thread) => !query.settled || (query.settled === "only") === sections.inSettled(thread))
      .filter((thread) => !query.snoozed || (query.snoozed === "only") === sections.inSnoozed(thread))
      .sort((left, right) => query.snoozed === "only"
        ? (left.snoozedUntil ?? Infinity) - (right.snoozedUntil ?? Infinity) || (right.createdAt ?? 0) - (left.createdAt ?? 0)
        : left.pinnedRank && right.pinnedRank ? Number(left.pinnedRank) - Number(right.pinnedRank)
          : Number(Boolean(right.pinnedRank)) - Number(Boolean(left.pinnedRank)) || (right.createdAt ?? 0) - (left.createdAt ?? 0));
  }
  const scopedDirectory = query.kind === "directory" || query.kind === "children"
    ? population.directories?.find((directory) => directory.key === query.directoryKey)
    : query.kind === "exact" && query.ancestryScope === "directory" && query.identities[0]
      ? population.directories?.find((directory) => inDirectory(directory).some((thread) => key(thread) === navigationThreadSelectionKey(query.identities[0]!)))
      : undefined;
  const scopedMembers = scopedDirectory ? new Set(inDirectory(scopedDirectory).map(key)) : undefined;
  // Queries that split out Settled or Snoozed draw a thread detached from its tray as a root.
  const splitSettled = (query.kind === "directory" && query.settled !== undefined)
    || (query.kind === "children" && query.settled === "exclude")
    || (query.kind === "exact" && query.ancestryScope === "directory");
  const splitSnoozed = (query.kind === "directory" && query.snoozed !== undefined)
    || (query.kind === "children" && query.snoozed === "exclude")
    || (query.kind === "exact" && query.ancestryScope === "directory");
  const scopedSections = scopedDirectory && (splitSettled || splitSnoozed)
    ? threadSections(inDirectory(scopedDirectory)) : undefined;
  const isDetachedInScope = (thread: NavigationThreadSummary) => Boolean(
    scopedSections && ((splitSettled && scopedSections.detachedSettled(thread))
      || (splitSnoozed && scopedSections.detachedSnoozed(thread))),
  );
  if (query.kind === "children") threads = all.filter((thread) => resolveParentKey(thread) === navigationThreadSelectionKey(query.parent)
    && (!scopedMembers || (scopedMembers.has(key(thread)) && scopedMembers.has(navigationThreadSelectionKey(query.parent))))
    && !isDetachedInScope(thread));
  if (query.kind === "exact") {
    const selected = new Map<string, NavigationThreadSummary>();
    const add = (thread: NavigationThreadSummary): void => {
      if (selected.has(key(thread))) return;
      selected.set(key(thread), thread);
      const parent = byKey.get(resolveParentKey(thread) ?? "");
      if (query.includeAncestry && parent && (!scopedMembers || scopedMembers.has(key(parent)))
        && !isDetachedInScope(thread)) add(parent);
    };
    for (const ref of query.identities) {
      const thread = byKey.get(navigationThreadSelectionKey(ref));
      if (thread) add(thread);
    }
    threads = [...selected.values()];
  }
  const directoryCandidates = (query.kind === "directory-index" || query.kind === "star-map-geometry"
    ? population.directories ?? [] : scopedDirectory ? [scopedDirectory] : [])
    .filter((directory) => query.kind !== "directory-index" || ((!query.keys || query.keys.includes(directory.key))
      && (query.match === "mention" || !query.filter
        || `${directory.label}\n${directory.path ?? ""}`.toLowerCase().includes(query.filter.toLowerCase()))))
    .filter((directory) => !threadFilter || inDirectory(directory).some(matchesThreadFilter));
  const descriptors = (query.kind === "directory-index" && query.match === "mention"
    ? rankDirectoryMentionMatches(directoryCandidates, query.filter ?? "", getHomeDir()) : directoryCandidates)
    .map((directory) => {
      const members = inDirectory(directory);
      const memberKeys = new Set(members.map(key));
      const roots = members.filter((thread) => !resolveParentKey(thread) || !memberKeys.has(resolveParentKey(thread)!));
      const rootInDirectory = (thread: NavigationPresentedThread) => {
        let root = thread;
        const visited = new Set<string>();
        while (!visited.has(key(root))) {
          visited.add(key(root));
          const parent = byKey.get(resolveParentKey(root) ?? "");
          if (!parent || !memberKeys.has(key(parent))) break;
          root = parent;
        }
        return root;
      };
      const sections = threadSections(members);
      const displayRootInDirectory = (thread: NavigationPresentedThread) => {
        let root = thread;
        const visited = new Set<string>();
        while (!visited.has(key(root))) {
          visited.add(key(root));
          if (sections.detachedSettled(root) || sections.detachedSnoozed(root)) break;
          const parent = sections.parentOf(root);
          if (!parent) break;
          root = parent;
        }
        return root;
      };
      const unpinnedThreadCount = members.filter((thread) =>
        !thread.codexNativeSubAgent
        && (!rootInDirectory(thread).pinnedRank
          || (!sections.inSettled(thread) && !sections.inSnoozed(thread) && !displayRootInDirectory(thread).pinnedRank))).length;
      const ordinarySettled = members.filter((thread) => !thread.codexNativeSubAgent && sections.inSettled(thread));
      const settledRootCount = ordinarySettled.filter((thread) => !sections.parentOf(thread) || sections.detachedSettled(thread)).length;
      const settledThreadCount = ordinarySettled.length;
      const settledUnpinnedRootCount = roots.filter((thread) => !thread.pinnedRank && thread.settledAt !== undefined).length;
      const settledUnpinnedThreadCount = ordinarySettled.filter((thread) => !rootInDirectory(thread).pinnedRank).length;
      const ordinarySnoozed = members.filter((thread) => !thread.codexNativeSubAgent && sections.inSnoozed(thread));
      const snoozedRootCount = ordinarySnoozed.filter((thread) => !sections.parentOf(thread) || sections.detachedSnoozed(thread)).length;
      const snoozedThreadCount = ordinarySnoozed.length;
      const snoozedPinnedRootCount = roots.filter((thread) => thread.pinnedRank !== undefined && isThreadSnoozed(thread, now)).length;
      const snoozedUnpinnedRootCount = roots.filter((thread) => thread.pinnedRank === undefined && isThreadSnoozed(thread, now)).length;
      const snoozedUnpinnedThreadCount = ordinarySnoozed.filter((thread) => !rootInDirectory(thread).pinnedRank).length;
      const nextSnoozeWakeAt = snoozedRootCount > 0
        ? earliestNextSnoozeWakeAt(ordinarySnoozed.map((thread) => thread.snoozedUntil), now)
        : undefined;
      return { key: directory.key, kind: directory.kind, label: directory.label, path: directory.path,
        ...(directory.checkoutPaths ? { checkoutPaths: directory.checkoutPaths } : {}),
        ...(directory.repositoryKey ? { repositoryKey: directory.repositoryKey } : {}),
        ...(directory.repositoryKeys ? { repositoryKeys: directory.repositoryKeys } : {}),
        pinnedRank: directory.pinnedRank, directoryThreadsCollapsed: directory.directoryThreadsCollapsed, localAvailability: directory.localAvailability,
        ...(directory.forgeAutomation ? { forgeAutomation: directory.forgeAutomation } : {}),
        ...(directory.peerProject ? { peerProject: directory.peerProject } : {}),
        gitStatus: directory.gitStatus, gitStatusFetchedAt: directory.gitStatusFetchedAt,
        latestUpdatedAt: directory.latestUpdatedAt, counts: counts(members),
        pinnedRootCount: roots.filter((thread) => thread.pinnedRank).length,
        unpinnedRootCount: roots.filter((thread) => !thread.pinnedRank).length,
        unpinnedThreadCount,
        ...(settledRootCount > 0
          ? { settledRootCount, settledThreadCount, settledUnpinnedRootCount, settledUnpinnedThreadCount } : {}),
        ...(directory.settledCollapsed !== undefined ? { settledCollapsed: directory.settledCollapsed } : {}),
        ...(snoozedRootCount > 0
          ? { snoozedRootCount, snoozedThreadCount, snoozedPinnedRootCount, snoozedUnpinnedRootCount, snoozedUnpinnedThreadCount } : {}),
        ...(nextSnoozeWakeAt !== undefined ? { nextSnoozeWakeAt } : {}),
        ...(directory.snoozedCollapsed !== undefined ? { snoozedCollapsed: directory.snoozedCollapsed } : {}),
        launchpadPresent: Boolean(directory.launchpad), launchpadBackend: directory.launchpad?.backend,
        ...(threadFilter ? { threadFilterMatchCount: members.filter(matchesThreadFilter).length } : {}) };
    });
  const threadStates: Partial<Record<NavigationAttentionScope, number>> = {};
  if (query.kind === "directory-index") {
    for (const thread of all) {
      if (!thread.codexNativeSubAgent && !(thread.settledAt !== undefined && !thread.pinnedRank)) addNavigationThreadStateCounts(threadStates, thread, { now });
    }
  }
  const size = request.pageSize ?? 100;
  const attentionMemberKeys = query.kind === "lens" && query.lens === "attention"
    ? new Set(threads.map(key)) : undefined;
  const anchor = request.anchor;
  const offset = anchor ? anchor.kind === "directory"
    ? descriptors.findIndex((directory) => directory.key === anchor.key)
    : threads.findIndex((thread) => key(thread) === navigationThreadSelectionKey(anchor.ref))
    : Number(request.cursor ?? 0);
  if (offset < 0) throw new Error("Navigation anchor is no longer in this query.");
  const total = (query.kind === "directory-index" || query.kind === "star-map-geometry") ? descriptors.length : threads.length;
  const next = offset + size < total ? String(offset + size) : undefined;
  return {
    ...(offset ? { rangeStart: offset } : {}),
    protocol: 2, queryKey: JSON.stringify(query), generation: "fixture", ownerEpoch: "fixture", countsRevision: "fixture",
    coverage: { state: "complete" }, counts: { ...counts(query.kind === "directory-index" ? all : threads, now),
      ...(query.kind === "directory-index" ? { threadStates } : {}) }, complete: !next, nextCursor: next,
    ...(lensRootCount !== undefined ? { collectionSize: lensRootCount } : {}),
    ...(query.kind === "directory-index" && query.match === "mention" ? { directoryMatch: "mention" as const } : {}),
    ...(scopedDirectory ? { selectionDirectory: descriptors.find((directory) => directory.key === scopedDirectory.key) } : {}),
    directories: (query.kind === "directory-index" || query.kind === "star-map-geometry") ? descriptors.slice(offset, offset + size) : [],
    entries: (query.kind === "directory-index" || query.kind === "star-map-geometry") ? [] : threads.slice(offset, offset + size).map((thread: NavigationPresentedThread, index) => {
      const owner = thread.federation?.ref.target;
      const row: NavigationRow = {
        ref: { backend: thread.source, threadId: thread.id, ownerInstanceId: owner?.scope === "remote" ? owner.instanceId : undefined },
        rowRevision: "fixture", id: thread.id, source: thread.source, title: thread.title, titleSource: thread.titleSource,
        ...(thread.contextWindow ? { contextWindow: thread.contextWindow } : {}),
        createdAt: thread.createdAt, updatedAt: thread.updatedAt, threadStatus: thread.threadStatus,
        checkoutHibernated: thread.checkoutHibernated,
        linkedDirectories: thread.linkedDirectories, inbox: thread.inbox, prs: thread.prs, gitBranch: thread.gitBranch,
        prsTruncated: thread.prsTruncated, prCount: thread.prCount,
        gitWorkingState: thread.gitWorkingState, gitWorkingStateFetchedAt: thread.gitWorkingStateFetchedAt,
        federation: thread.federation, pinnedRank: thread.pinnedRank,
        ...(thread.settledAt !== undefined ? { settledAt: thread.settledAt } : {}),
        ...(thread.snoozedUntil !== undefined ? { snoozedUntil: thread.snoozedUntil } : {}),
        ...(thread.snoozedAt !== undefined ? { snoozedAt: thread.snoozedAt } : {}),
        ...(thread.lastTurnFailedAt !== undefined ? { lastTurnFailedAt: thread.lastTurnFailedAt } : {}),
        ...(thread.hasOpenQuestion !== undefined ? { hasOpenQuestion: thread.hasOpenQuestion } : {}),
        ...(thread.queueHeld ? { queueHeld: true as const } : {}),
        ...(thread.dependencyWaiting ? { dependencyWaiting: true as const } : {}),
        ...(thread.dependencyReview ? { dependencyReview: true as const } : {}),
        ...(thread.dependencyBlocked ? { dependencyBlocked: true as const } : {}),
        parentThreadId: thread.parentThreadId,
        ...(thread.agent ? { agent: {
          name: thread.agent.name,
          instructionLineCount: thread.agent.instructionLineCount,
          instructionsTooLong: thread.agent.instructionsTooLong,
          updatedAt: thread.agent.updatedAt,
        } } : {}),
        parentThreadBackend: thread.parentThreadBackend, parentThreadInstanceId: thread.parentThreadInstanceId,
        subthreadsCollapsed: thread.subthreadsCollapsed, reactions: thread.reactions, model: thread.model,
        executionMode: thread.executionMode, serviceTier: thread.serviceTier, reasoningEffort: thread.reasoningEffort,
        primaryGitRepository: thread.primaryGitRepository, prAutoDispatchEnabled: thread.prAutoDispatchEnabled,
        prAutoDispatchPending: thread.prAutoDispatchPending, prAutoDispatchActive: thread.prAutoDispatchActive,
        scheduledStart: thread.scheduledStart,
        fastMode: thread.fastMode, ordinaryChildCount: threadFilter ? 0 : scopedMembers
          ? all.filter((child) => scopedMembers.has(key(child)) && resolveParentKey(child) === key(thread)).length
          : childCounts.get(key(thread)) ?? 0,
        ...(scopedSections && splitSettled && all.some((child) => scopedSections.detachedSettled(child) && resolveParentKey(child) === key(thread))
          ? { settledChildCount: all.filter((child) => scopedSections.detachedSettled(child) && resolveParentKey(child) === key(thread)).length }
          : {}),
        ...(scopedSections && splitSnoozed && all.some((child) => scopedSections.detachedSnoozed(child) && !(splitSettled && scopedSections.detachedSettled(child)) && resolveParentKey(child) === key(thread))
          ? { snoozedChildCount: all.filter((child) => scopedSections.detachedSnoozed(child) && !(splitSettled && scopedSections.detachedSettled(child)) && resolveParentKey(child) === key(thread)).length }
          : {}),
        nativeSubAgentGroupPresent: Boolean(thread.codexNativeSubAgents?.length), nativeSubAgentCount: thread.codexNativeSubAgents?.length,
        queueCount: 0, queueState: "unknown",
      };
      const resolvedParent = byKey.get(resolveParentKey(thread) ?? "");
      const parentInCollection = (!attentionMemberKeys || attentionMemberKeys.has(resolveParentKey(thread) ?? ""))
        && (!scopedMembers || scopedMembers.has(resolveParentKey(thread) ?? ""));
      return { row, orderKey: String(offset + index), placement: !threadFilter && thread.parentThreadId && parentInCollection
        && !isDetachedInScope(thread)
        ? { kind: "child", parent: { backend: thread.parentThreadBackend ?? resolvedParent?.source ?? thread.source, threadId: thread.parentThreadId,
            ownerInstanceId: thread.parentThreadInstanceId ?? row.ref.ownerInstanceId } }
        : { kind: "root" } };
    }),
  };
}
