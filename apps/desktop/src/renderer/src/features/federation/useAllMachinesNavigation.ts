import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CelestialIconId } from "@pwragent/shared/contracts/celestial";
import {
  buildFederatedThreadRef,
  type FederationPeerSummary,
  type FederationTarget,
} from "@pwragent/shared/contracts/federation";
import {
  NAVIGATION_QUERY_PROTOCOL_VERSION,
  type NavigationAttentionScope,
  type NavigationCounts,
  type NavigationDirectoryRow,
  type NavigationDirectorySummary,
  type NavigationGitStateCounts,
  type NavigationMachineFilter,
  type NavigationQueryPage,
  type NavigationQueryRequest,
  type NavigationReactionFacet,
  type NavigationReactionFilter,
  type NavigationThreadFilter,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  consolidateFederationProjects,
  type ConsolidatedProjectGroup,
  type ConsolidatedProjectOwnerInput,
} from "@pwragent/shared/federation-project-consolidation";
import {
  mergeNavigationReactionFacets,
  normalizeNavigationReactionFilter,
} from "@pwragent/shared/navigation-reaction-filter";
import {
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
  wireNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import { comparePinnedThreads } from "@pwragent/shared/thread-pins";
import type { DesktopApi } from "../../lib/desktop-api";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import type { AllMachinesPeerDescriptor } from "./AllMachinesControls";

const PEER_STALE_TIMEOUT_MS = 12_000;
const REFRESH_DEBOUNCE_MS = 250;
const ALL_MACHINES_DIRECTORY_PAGE_SIZE = 50;
const ALL_MACHINES_LENS_PAGE_SIZE = 50;

export type ConsolidatedDirectorySummary = NavigationDirectorySummary & {
  consolidatedGroup: ConsolidatedProjectGroup;
  disambiguator?: string;
};

type OwnerNavigationState = {
  instanceId: string;
  isLocal: boolean;
  label: string;
  shortLabel?: string;
  celestialIcon?: CelestialIconId;
  supportsFilterV2: boolean;
  directories: NavigationDirectoryRow[];
  filterDirectories?: NavigationDirectoryRow[];
  counts?: NavigationCounts;
  attentionReactionFacets?: NavigationReactionFacet[];
  lensReactionFacets?: NavigationReactionFacet[];
  threadsByDirectoryKey: Map<string, NavigationThreadSummary[]>;
  lensThreads: NavigationThreadSummary[];
  staleSince?: number;
  lastKnownTotal?: number;
};

export type AllMachinesNavigationResult = {
  machines: AllMachinesPeerDescriptor[];
  machinesById: Map<string, AllMachinesPeerDescriptor>;
  offlineMachines: AllMachinesPeerDescriptor[];
  staleMachineIds: Set<string>;
  machineFilter: NavigationMachineFilter | undefined;
  setMachineFilter: (next: NavigationMachineFilter | undefined) => void;
  directories: ConsolidatedDirectorySummary[];
  consolidatedGroups: ConsolidatedProjectGroup[];
  threads: NavigationThreadSummary[];
  ownerCounts: NavigationCounts | undefined;
  attentionReactionFacets: NavigationReactionFacet[];
  lensReactionFacets: NavigationReactionFacet[];
  hasPartialCounts: boolean;
  filterCardNote: string | undefined;
  filterMatches: { keys: ReadonlySet<string>; total: number; countByKey: ReadonlyMap<string, number> } | undefined;
  refreshNow: () => void;
};

function mergeOwnerCounts(owners: readonly OwnerNavigationState[]): {
  counts: NavigationCounts;
  hasPartialCounts: boolean;
} {
  let total = 0;
  let active = 0;
  let activeRemote = 0;
  let pinned = 0;
  let unread = 0;
  let review = 0;
  const extras: Partial<Record<NavigationAttentionScope, number>> = {};
  const threadStates: Partial<Record<NavigationAttentionScope, number>> = {};
  const threadGitStates: NavigationGitStateCounts = { uncommitted: 0, unpushed: 0, unknown: 0 };
  let hasAnyGitStates = false;
  let hasPartialCounts = false;

  for (const owner of owners) {
    const c = owner.counts;
    if (!c) {
      hasPartialCounts = true;
      continue;
    }
    total += c.total;
    if (owner.isLocal) {
      active += c.active;
    } else {
      activeRemote += c.active;
    }
    pinned += c.pinned ?? 0;
    unread += c.unread;
    review += c.review;
    for (const key of [
      "approval",
      "input",
      "question",
      "failed",
      "held",
      "delivery",
      "blocked",
      "waiting",
    ] as const) {
      if (c[key]) extras[key] = (extras[key] ?? 0) + c[key]!;
    }
    if (c.threadStates) {
      for (const [key, value] of Object.entries(c.threadStates)) {
        if (value) {
          const scope = key as NavigationAttentionScope;
          threadStates[scope] = (threadStates[scope] ?? 0) + value;
        }
      }
    } else {
      hasPartialCounts = true;
    }
    if (c.threadGitStates) {
      hasAnyGitStates = true;
      threadGitStates.uncommitted += c.threadGitStates.uncommitted;
      threadGitStates.unpushed += c.threadGitStates.unpushed;
      threadGitStates.unknown += c.threadGitStates.unknown;
    } else if (!owner.supportsFilterV2) {
      hasPartialCounts = true;
    }
  }

  return {
    counts: {
      total,
      active,
      activeRemote,
      pinned,
      unread,
      review,
      ...extras,
      threadStates,
      ...(hasAnyGitStates ? { threadGitStates } : {}),
    },
    hasPartialCounts,
  };
}

function stampThreadForAllMachines(
  thread: NavigationThreadSummary,
  owner: {
    instanceId: string;
    isLocal: boolean;
    label: string;
    shortLabel?: string;
    celestialIcon?: CelestialIconId;
    capabilities?: FederationPeerSummary["capabilities"];
  },
): NavigationThreadSummary {
  if (owner.isLocal) {
    return thread;
  }
  if (thread.federation?.ref.target.scope === "remote") {
    return {
      ...thread,
      federation: {
        ...thread.federation,
        instanceLabel: owner.shortLabel ?? owner.label,
        ...(owner.celestialIcon ? { celestialIcon: owner.celestialIcon } : {}),
        ...(owner.capabilities ? { capabilities: owner.capabilities } : {}),
      },
    };
  }
  return {
    ...thread,
    federation: {
      ref: buildFederatedThreadRef({
        backend: thread.source,
        instanceId: owner.instanceId,
        threadId: thread.id,
      }),
      instanceLabel: owner.shortLabel ?? owner.label,
      peerStatus: "connected",
      ...(owner.celestialIcon ? { celestialIcon: owner.celestialIcon } : {}),
      ...(owner.capabilities ? { capabilities: owner.capabilities } : {}),
    },
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("Peer navigation query timed out.")), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Multi-owner navigation controller for the consolidated **All Machines**
 * viewer window. Fans out bounded navigation queries across the local owner
 * and every included connected peer, merges projects through
 * `consolidateFederationProjects`, and refreshes reactively on agent events.
 */
export function useAllMachinesNavigation(params: {
  enabled: boolean;
  desktopApi?: DesktopApi;
  browseMode: "attention" | "drafts" | "inbox" | "recents" | "directories";
  directoryFilter?: NavigationThreadFilter;
  attentionScope?: NavigationAttentionScope;
  reactionFilter?: NavigationReactionFilter;
  expandedGroupKeys?: Readonly<Record<string, boolean>>;
}): AllMachinesNavigationResult {
  const { enabled, desktopApi, browseMode, directoryFilter, attentionScope, reactionFilter, expandedGroupKeys } = params;
  const [machineFilter, setMachineFilter] = useState<NavigationMachineFilter | undefined>(undefined);
  const [localInfo, setLocalInfo] = useState<{
    instanceId: string;
    label: string;
    shortLabel?: string;
    celestialIcon?: CelestialIconId;
  } | undefined>(undefined);
  const [peers, setPeers] = useState<FederationPeerSummary[]>([]);
  const [ownersById, setOwnersById] = useState<Map<string, OwnerNavigationState>>(() => new Map());
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const lastKnownTotalByIdRef = useRef<Map<string, number>>(new Map());
  const lastSeenAtByIdRef = useRef<Map<string, number>>(new Map());
  const attentionViewIdRef = useRef(`all-machines-${Math.random().toString(36).slice(2, 10)}`);
  const refreshTimerRef = useRef<number | undefined>(undefined);

  const normalizedFilter = useMemo(
    () => (browseMode === "directories" ? normalizeNavigationThreadFilter(directoryFilter) : undefined),
    [browseMode, directoryFilter],
  );
  const normalizedReactions = useMemo(
    () => normalizeNavigationReactionFilter(reactionFilter),
    [reactionFilter],
  );

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== undefined) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = undefined;
      setRefreshEpoch((epoch) => epoch + 1);
    }, REFRESH_DEBOUNCE_MS);
  }, []);

  const refreshNow = useCallback(() => {
    if (refreshTimerRef.current !== undefined) {
      window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = undefined;
    }
    setRefreshEpoch((epoch) => epoch + 1);
  }, []);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current !== undefined) {
        window.clearTimeout(refreshTimerRef.current);
      }
    };
  }, []);

  // Load local identity & paired peers from federation health.
  useEffect(() => {
    if (!enabled || !desktopApi?.readFederationHealth) return;
    let cancelled = false;
    const loadHealth = async () => {
      try {
        const response = await desktopApi.readFederationHealth?.();
        if (cancelled || !response?.health) return;
        const { health } = response;
        setLocalInfo({
          instanceId: health.instanceId ?? "local",
          label: health.localLabel || "This Mac",
          shortLabel: health.localShortLabel ?? health.localLabel ?? "This Mac",
          celestialIcon: health.localCelestialIcon,
        });
        const nextPeers = health.peers ?? [];
        const now = Date.now();
        for (const peer of nextPeers) {
          if (peer.status === "connected") {
            lastSeenAtByIdRef.current.set(peer.id, now);
          }
        }
        setPeers(nextPeers);
      } catch {
        // Keep last-known topology on transient IPC error.
      }
    };
    void loadHealth();
    const unsub = desktopApi.onAgentEvent?.(() => {
      scheduleRefresh();
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [enabled, desktopApi, refreshEpoch, scheduleRefresh]);

  // Build full machine descriptor list (local first, then peers sorted by label).
  const machines = useMemo<AllMachinesPeerDescriptor[]>(() => {
    const list: AllMachinesPeerDescriptor[] = [];
    if (localInfo) {
      list.push({
        instanceId: localInfo.instanceId,
        label: localInfo.label,
        shortLabel: localInfo.shortLabel ?? localInfo.label,
        isLocal: true,
        status: "online",
        celestialIcon: localInfo.celestialIcon,
        lastKnownThreadCount: lastKnownTotalByIdRef.current.get(localInfo.instanceId),
      });
    }
    const sortedPeers = [...peers].sort((a, b) =>
      (a.shortLabel ?? a.label).localeCompare(b.shortLabel ?? b.label),
    );
    for (const peer of sortedPeers) {
      const ownerState = ownersById.get(peer.id);
      const isOnline = peer.status === "connected" && peer.capabilities.includes("thread_navigation");
      const staleSince = ownerState?.staleSince;
      const status: AllMachinesPeerDescriptor["status"] = !isOnline
        ? "offline"
        : staleSince !== undefined
          ? "stale"
          : "online";
      list.push({
        instanceId: peer.id,
        label: peer.label,
        shortLabel: peer.shortLabel ?? peer.label,
        isLocal: false,
        status,
        celestialIcon: peer.celestialIcon,
        ...(staleSince !== undefined ? { staleSinceMs: Date.now() - staleSince } : {}),
        lastSeenAt: lastSeenAtByIdRef.current.get(peer.id),
        lastKnownThreadCount: lastKnownTotalByIdRef.current.get(peer.id),
        olderFilterVersion: !peer.capabilities.includes("navigation_thread_filter_v2"),
      });
    }
    return list;
  }, [localInfo, peers, ownersById]);

  const machinesById = useMemo(
    () => new Map(machines.map((m) => [m.instanceId, m])),
    [machines],
  );

  // Active owners to query, respecting the include-only machine filter.
  const queriedOwners = useMemo(() => {
    const includedSet = machineFilter?.include?.length ? new Set(machineFilter.include) : undefined;
    const targets: Array<{
      instanceId: string;
      isLocal: boolean;
      label: string;
      shortLabel?: string;
      celestialIcon?: CelestialIconId;
      supportsFilterV2: boolean;
      capabilities?: FederationPeerSummary["capabilities"];
      federationTarget?: FederationTarget;
    }> = [];
    if (localInfo && (!includedSet || includedSet.has(localInfo.instanceId))) {
      targets.push({
        instanceId: localInfo.instanceId,
        isLocal: true,
        label: localInfo.label,
        shortLabel: localInfo.label,
        celestialIcon: localInfo.celestialIcon,
        supportsFilterV2: true,
      });
    }
    for (const peer of peers) {
      if (peer.status !== "connected" || !peer.capabilities.includes("thread_navigation")) continue;
      if (includedSet && !includedSet.has(peer.id)) continue;
      targets.push({
        instanceId: peer.id,
        isLocal: false,
        label: peer.label,
        shortLabel: peer.shortLabel ?? peer.label,
        celestialIcon: peer.celestialIcon,
        supportsFilterV2: peer.capabilities.includes("navigation_thread_filter_v2"),
        capabilities: peer.capabilities,
        federationTarget: { scope: "remote", instanceId: peer.id },
      });
    }
    return targets;
  }, [localInfo, peers, machineFilter]);

  // Execute bounded navigation queries across every included reachable owner.
  useEffect(() => {
    if (!enabled || !desktopApi?.getNavigationQueryPage || queriedOwners.length === 0) return;
    let cancelled = false;

    const runQuery = async (req: NavigationQueryRequest): Promise<NavigationQueryPage> => {
      const promise = desktopApi.getNavigationQueryPage!(req);
      return req.federationTarget?.scope === "remote"
        ? await withTimeout(promise, PEER_STALE_TIMEOUT_MS)
        : await promise;
    };

    const loadOwner = async (owner: (typeof queriedOwners)[number]): Promise<void> => {
      const baseReq = (
        query: NavigationQueryRequest["query"],
        pageSize: number,
      ): NavigationQueryRequest => ({
        protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
        inventory: "owner",
        consumer: "main-sidebar",
        ...(owner.federationTarget ? { federationTarget: owner.federationTarget } : {}),
        attentionView: { id: attentionViewIdRef.current, promoteOnTurnEnd: true },
        pageSize,
        query,
      });

      try {
        const indexPage = await runQuery(baseReq({ kind: "directory-index" }, 100));
        if (cancelled) return;
        const directories = indexPage.directories ?? [];
        const total = indexPage.counts?.total;
        if (typeof total === "number") {
          lastKnownTotalByIdRef.current.set(owner.instanceId, total);
        }

        const wired = wireNavigationThreadFilter(normalizedFilter, owner.supportsFilterV2);
        let filterDirectories: NavigationDirectoryRow[] | undefined;
        if (normalizedFilter && wired.threadFilter && !wired.viewerFilters) {
          const filterPage = await runQuery(
            baseReq({ kind: "directory-index", threadFilter: wired.threadFilter }, 100),
          );
          if (cancelled) return;
          filterDirectories = filterPage.directories ?? [];
        }

        const threadsByDirectoryKey = new Map<string, NavigationThreadSummary[]>();
        let lensThreads: NavigationThreadSummary[] = [];

        if (browseMode === "directories") {
          const dirsToFetch = normalizedFilter
            ? (filterDirectories
              ? filterDirectories.filter((d) => (d.threadFilterMatchCount ?? 0) > 0)
              : directories)
            : directories.slice(0, 25);

          await Promise.all(
            dirsToFetch.map(async (dir) => {
              const page = await runQuery(
                baseReq(
                  {
                    kind: "directory",
                    directoryKey: dir.key,
                    ...(wired.threadFilter ? { threadFilter: wired.threadFilter } : {}),
                  },
                  ALL_MACHINES_DIRECTORY_PAGE_SIZE,
                ),
              );
              if (cancelled) return;
              const stamped = page.entries
                .map((entry) => stampThreadForAllMachines(entry.row, owner))
                .filter((row) =>
                  !normalizedFilter || !wired.viewerFilters
                    ? true
                    : passesNavigationThreadFilter(row, normalizedFilter),
                );
              threadsByDirectoryKey.set(dir.key, stamped);
            }),
          );
        } else if (browseMode === "attention" || browseMode === "inbox" || browseMode === "recents") {
          const lensPage = await runQuery(
            baseReq(
              {
                kind: "lens",
                lens: browseMode,
                ...(browseMode === "attention" && attentionScope ? { attention: attentionScope } : {}),
                ...(normalizedReactions ? { reactions: normalizedReactions } : {}),
              },
              ALL_MACHINES_LENS_PAGE_SIZE,
            ),
          );
          if (cancelled) return;
          lensThreads = lensPage.entries.map((entry) => stampThreadForAllMachines(entry.row, owner));
        }

        if (cancelled) return;
        setOwnersById((prev) => {
          const next = new Map(prev);
          next.set(owner.instanceId, {
            instanceId: owner.instanceId,
            isLocal: owner.isLocal,
            label: owner.label,
            shortLabel: owner.shortLabel,
            celestialIcon: owner.celestialIcon,
            supportsFilterV2: owner.supportsFilterV2,
            directories,
            filterDirectories,
            counts: indexPage.counts,
            attentionReactionFacets: indexPage.attentionReactionFacets,
            lensReactionFacets: indexPage.lensReactionFacets,
            threadsByDirectoryKey,
            lensThreads,
            staleSince: undefined,
            lastKnownTotal: total,
          });
          return next;
        });
      } catch {
        if (cancelled) return;
        // Mark peer stale while retaining its last-known rows.
        setOwnersById((prev) => {
          const existing = prev.get(owner.instanceId);
          if (!existing) return prev;
          const next = new Map(prev);
          next.set(owner.instanceId, {
            ...existing,
            staleSince: existing.staleSince ?? Date.now(),
          });
          return next;
        });
      }
    };

    void Promise.all(queriedOwners.map(loadOwner));
    return () => {
      cancelled = true;
    };
  }, [
    enabled,
    desktopApi,
    queriedOwners,
    browseMode,
    normalizedFilter,
    attentionScope,
    normalizedReactions,
    expandedGroupKeys,
    refreshEpoch,
  ]);

  // Active owner states in queried order.
  const activeOwnerStates = useMemo(
    () => queriedOwners
      .map((owner) => ownersById.get(owner.instanceId))
      .filter((state): state is OwnerNavigationState => state !== undefined),
    [queriedOwners, ownersById],
  );

  // Consolidate projects across all active owners via federation-project-consolidation.
  const consolidatedGroups = useMemo(() => {
    const inputs: ConsolidatedProjectOwnerInput[] = activeOwnerStates.map((owner) => {
      const latestActivityAtByKey = new Map<string, number>();
      for (const [dirKey, rows] of owner.threadsByDirectoryKey) {
        let maxTs = 0;
        for (const row of rows) {
          const ts = row.updatedAt ?? row.createdAt ?? 0;
          if (ts > maxTs) maxTs = ts;
        }
        latestActivityAtByKey.set(dirKey, maxTs);
      }
      const filterByKey = normalizedFilter && owner.filterDirectories
        ? new Map(owner.filterDirectories.map((f) => [f.key, f]))
        : undefined;
      const rowsToConsolidate = filterByKey
        ? owner.directories.map((dir) => {
            const match = filterByKey.get(dir.key);
            return match
              ? { ...dir, threadFilterMatchCount: match.threadFilterMatchCount }
              : { ...dir, threadFilterMatchCount: 0 };
          })
        : owner.directories;
      return {
        instanceId: owner.instanceId,
        isLocal: owner.isLocal,
        latestActivityAtByKey,
        directories: rowsToConsolidate,
      };
    });
    return consolidateFederationProjects(inputs);
  }, [activeOwnerStates, normalizedFilter]);

  // Merge threads and produce NavigationDirectorySummary entries for Sidebar.
  const { directories, threads, filterMatches } = useMemo(() => {
    const ownerRank = new Map(queriedOwners.map((o, idx) => [o.instanceId, idx]));
    const allThreadsMap = new Map<string, NavigationThreadSummary>();
    const dirs: ConsolidatedDirectorySummary[] = [];
    const matchedKeys = new Set<string>();
    const countByKey = new Map<string, number>();
    let totalMatches = 0;

    for (const group of consolidatedGroups) {
      const groupThreads: NavigationThreadSummary[] = [];
      for (const member of group.members) {
        const owner = ownersById.get(member.instanceId);
        const rows = owner?.threadsByDirectoryKey.get(member.directoryKey) ?? [];
        for (const row of rows) {
          const uniqueKey = `${member.instanceId}:${row.source}:${row.id}`;
          allThreadsMap.set(uniqueKey, row);
          groupThreads.push(row);
        }
      }

      // Pinned first by owner pin rank then machine order; unpinned by createdAt desc.
      groupThreads.sort((left, right) => {
        const leftPinned = Boolean(left.pinnedRank);
        const rightPinned = Boolean(right.pinnedRank);
        if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
        if (leftPinned && rightPinned) {
          const rankCmp = comparePinnedThreads(left, right);
          if (rankCmp !== 0) return rankCmp;
          const leftOwnerId = left.federation?.ref.target.scope === "remote"
            ? left.federation.ref.target.instanceId
            : (localInfo?.instanceId ?? "local");
          const rightOwnerId = right.federation?.ref.target.scope === "remote"
            ? right.federation.ref.target.instanceId
            : (localInfo?.instanceId ?? "local");
          return (ownerRank.get(leftOwnerId) ?? 999) - (ownerRank.get(rightOwnerId) ?? 999);
        }
        return (right.createdAt ?? 0) - (left.createdAt ?? 0);
      });

      const matchCount = normalizedFilter
        ? (group.threadFilterMatchCount ?? groupThreads.length)
        : undefined;
      if (normalizedFilter && matchCount !== undefined && matchCount > 0) {
        matchedKeys.add(group.groupKey);
        countByKey.set(group.groupKey, matchCount);
        totalMatches += matchCount;
      }

      const localMember = group.members.find((m) => m.isLocal);
      dirs.push({
        key: group.groupKey,
        kind: group.kind,
        label: group.disambiguator ? `${group.label} ${group.disambiguator}` : group.label,
        disambiguator: group.disambiguator,
        path: localMember?.path ?? group.members[0]?.path,
        repositoryKey: group.repositoryKey,
        repositoryKeys: group.repositoryKeys,
        threadKeys: groupThreads.map((t) => threadSummaryIdentityKey(t)),
        needsAttentionCount: group.counts.active + group.counts.review,
        latestUpdatedAt: group.latestActivityAt || undefined,
        consolidatedGroup: group,
      });
    }

    // For non-Directories lenses, merge lens pages across owners.
    if (browseMode !== "directories") {
      for (const owner of activeOwnerStates) {
        for (const row of owner.lensThreads) {
          const uniqueKey = `${owner.instanceId}:${row.source}:${row.id}`;
          allThreadsMap.set(uniqueKey, row);
        }
      }
    }

    const mergedThreads = [...allThreadsMap.values()].sort((left, right) => {
      if (browseMode === "recents") {
        return (right.createdAt ?? 0) - (left.createdAt ?? 0);
      }
      return (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0);
    });

    return {
      directories: dirs,
      threads: mergedThreads,
      filterMatches: normalizedFilter
        ? { keys: matchedKeys, total: totalMatches, countByKey }
        : undefined,
    };
  }, [consolidatedGroups, ownersById, queriedOwners, browseMode, normalizedFilter, activeOwnerStates, localInfo]);

  const { counts: ownerCounts, hasPartialCounts } = useMemo(
    () => mergeOwnerCounts(activeOwnerStates),
    [activeOwnerStates],
  );

  const attentionReactionFacets = useMemo(
    () => mergeNavigationReactionFacets(activeOwnerStates.map((o) => o.attentionReactionFacets)),
    [activeOwnerStates],
  );

  const lensReactionFacets = useMemo(
    () => mergeNavigationReactionFacets(activeOwnerStates.map((o) => o.lensReactionFacets)),
    [activeOwnerStates],
  );

  const offlineMachines = useMemo(
    () => machines.filter((m) => m.status === "offline"),
    [machines],
  );

  const staleMachineIds = useMemo(
    () => new Set(machines.filter((m) => m.status === "stale").map((m) => m.instanceId)),
    [machines],
  );

  const filterCardNote = useMemo(() => {
    const parts: string[] = [];
    if (offlineMachines.length > 0) {
      const names = offlineMachines.map((m) => m.shortLabel ?? m.label).join(", ");
      parts.push(`${names} ${offlineMachines.length === 1 ? "is" : "are"} offline`);
    }
    const olderPeers = activeOwnerStates
      .filter((o) => !o.isLocal && !o.supportsFilterV2)
      .map((o) => o.shortLabel ?? o.label);
    if (olderPeers.length > 0) {
      parts.push(
        `${olderPeers.join(", ")} ${olderPeers.length === 1 ? "runs" : "run"} an older PwrAgent and sends no Working tree counts — its threads are still filtered here`,
      );
    }
    return parts.length ? `${parts.join("; ")}.` : undefined;
  }, [offlineMachines, activeOwnerStates]);

  return {
    machines,
    machinesById,
    offlineMachines,
    staleMachineIds,
    machineFilter,
    setMachineFilter,
    directories,
    consolidatedGroups,
    threads,
    ownerCounts: activeOwnerStates.length > 0 ? ownerCounts : undefined,
    attentionReactionFacets,
    lensReactionFacets,
    hasPartialCounts,
    filterCardNote,
    filterMatches,
    refreshNow,
  };
}
