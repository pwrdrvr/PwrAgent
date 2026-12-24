import type { CelestialIconId } from "@pwragent/shared/contracts/celestial";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  buildFederatedThreadRef,
  type FederationPeerSummary,
  type FederationTarget,
} from "@pwragent/shared/contracts/federation";
import {
  buildThreadIdentityKey,
  NAVIGATION_QUERY_PROTOCOL_VERSION,
  type NavigationAttentionScope,
  type NavigationCounts,
  type NavigationDirectoryRow,
  type NavigationDirectorySummary,
  type NavigationGitStateCounts,
  type NavigationIdentity,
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
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import {
  mergeNavigationReactionFacets,
  normalizeNavigationReactionFilter,
  passesNavigationReactionFilter,
} from "@pwragent/shared/navigation-reaction-filter";
import {
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
  wireNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import { comparePinnedThreads } from "@pwragent/shared/thread-pins";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import {
  createAttentionOrderState,
  reconcileAttentionOrder,
  type AttentionOrderState,
} from "../navigation/attention-order";
import { trayChildCount } from "../navigation/paged-directory-presentation";
import type { AllMachinesPeerDescriptor } from "./AllMachinesControls";
import { resolveAllMachinesThreadParents } from "./all-machines-thread-parents";

export const PEER_STALE_TIMEOUT_MS = 12_000;
export const REFRESH_DEBOUNCE_MS = 250;
export const ALL_MACHINES_DIRECTORY_PAGE_SIZE = 50;
/** A page that also lists sub-threads: the protocol's largest. */
export const ALL_MACHINES_TRAY_PAGE_SIZE = 100;
export const ALL_MACHINES_MAX_TRAY_PAGES = 4;
/** Sub-thread levels discovered in one load; later loads start from what this one found. */
export const ALL_MACHINES_MAX_TRAY_ROUNDS = 8;
/** Owners refuse a directory query with more disclosures. */
export const ALL_MACHINES_MAX_DISCLOSED_PARENTS = 100;
export const ALL_MACHINES_LENS_PAGE_SIZE = 50;
export const ALL_MACHINES_UNFILTERED_DIR_CAP = 25;
export const ALL_MACHINES_MAX_CONCURRENT_DIR_QUERIES = 6;

export type AllMachinesBrowseMode = "attention" | "drafts" | "inbox" | "recents" | "directories";

export type AllMachinesLocalInfo = {
  instanceId: string;
  label: string;
  shortLabel?: string;
  celestialIcon?: CelestialIconId;
};

export type AllMachinesClock = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type ConsolidatedDirectorySummary = NavigationDirectorySummary & {
  counts: NavigationCounts;
  consolidatedGroup: ConsolidatedProjectGroup;
  disambiguator?: string;
};

export type AllMachinesQueryParams = {
  browseMode: AllMachinesBrowseMode;
  directoryFilter?: NavigationThreadFilter;
  attentionScope?: NavigationAttentionScope;
  reactionFilter?: NavigationReactionFilter;
  machineFilter?: NavigationMachineFilter;
  /**
   * Consolidated group keys (or raw directory keys) currently expanded in the
   * Directories sidebar. When provided in unfiltered Directories mode, only
   * expanded projects fetch `kind: "directory"` thread pages (on demand),
   * avoiding eager fan-out over collapsed projects and allowing projects beyond
   * the first 25 alphabetically to load on expand.
   */
  expandedGroupKeys?: readonly string[];
  /** Window-local unsent draft thread identities, resolved per owner on the Drafts lens. */
  draftIdentities?: readonly NavigationIdentity[];
  /** Whether Attention promotes a thread on turn end (defaults to true). */
  attentionPromoteOnTurnEnd?: boolean;
};

type QueriedOwnerDescriptor = {
  instanceId: string;
  isLocal: boolean;
  label: string;
  shortLabel?: string;
  celestialIcon?: CelestialIconId;
  supportsFilterV2: boolean;
  capabilities?: FederationPeerSummary["capabilities"];
  federationTarget?: FederationTarget;
};

type OwnerNavigationState = {
  instanceId: string;
  isLocal: boolean;
  label: string;
  shortLabel?: string;
  celestialIcon?: CelestialIconId;
  supportsFilterV2: boolean;
  /** The global queryEpoch that produced `filterDirectories` / `threadsByDirectoryKey` / `lensThreads`. */
  queryEpoch: number;
  directories: NavigationDirectoryRow[];
  filterDirectories?: NavigationDirectoryRow[];
  counts?: NavigationCounts;
  attentionReactionFacets?: NavigationReactionFacet[];
  lensReactionFacets?: NavigationReactionFacet[];
  threadsByDirectoryKey: Map<string, NavigationThreadSummary[]>;
  lensThreads: NavigationThreadSummary[];
  staleSince?: number;
  lastKnownTotal?: number;
  /** True once at least one directory-index response has succeeded. */
  hydrated: boolean;
};

/** One read of an owner. A newer read of the same owner replaces it. */
type OwnerLoad = {
  epoch: number;
  gen: number;
  /** Projects opened, and read on their own, while this load was reading. */
  openedRows: Map<string, NavigationThreadSummary[]>;
};

export type AllMachinesEngineSnapshot = {
  machines: AllMachinesPeerDescriptor[];
  machinesById: Map<string, AllMachinesPeerDescriptor>;
  offlineMachines: AllMachinesPeerDescriptor[];
  staleMachineIds: Set<string>;
  directories: ConsolidatedDirectorySummary[];
  consolidatedGroups: ConsolidatedProjectGroup[];
  threads: NavigationThreadSummary[];
  /** Each loaded thread's loaded parent across machines, loop-free. */
  threadParents: ReadonlyMap<string, string>;
  ownerCounts: NavigationCounts | undefined;
  attentionReactionFacets: NavigationReactionFacet[];
  lensReactionFacets: NavigationReactionFacet[];
  hasPartialCounts: boolean;
  filterCardNote: string | undefined;
  filterMatches:
    | { keys: ReadonlySet<string>; total: number; countByKey: ReadonlyMap<string, number> }
    | undefined;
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
    // NavigationCounts.active includes activeRemote per contract; local active
    // is derived by subtracting activeRemote.
    active += c.active;
    if (!owner.isLocal) {
      activeRemote += c.active;
    } else if (c.activeRemote && c.activeRemote > 0) {
      activeRemote += c.activeRemote;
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
      const value = c[key];
      if (value && value > 0) {
        extras[key] = (extras[key] ?? 0) + value;
      }
    }
    if (c.threadStates) {
      for (const [key, value] of Object.entries(c.threadStates) as Array<[NavigationAttentionScope, number]>) {
        if (typeof value === "number" && value > 0) {
          threadStates[key] = (threadStates[key] ?? 0) + value;
        }
      }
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
      ...(activeRemote > 0 ? { activeRemote } : {}),
      ...(pinned > 0 ? { pinned } : {}),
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
  owner: QueriedOwnerDescriptor,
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

/**
 * Stamp a page's rows, keeping each earlier row object whose content did not
 * change. A refresh rereads whole pages, and every new object is a sidebar row
 * drawn again.
 */
function stampRowsForAllMachines(
  entries: NavigationQueryPage["entries"],
  owner: QueriedOwnerDescriptor,
  previous: readonly NavigationThreadSummary[] | undefined,
): NavigationThreadSummary[] {
  const known = new Map((previous ?? []).map((row) => [buildThreadIdentityKey(row.source, row.id), row]));
  return entries.map(({ row }) => {
    const stamped = stampThreadForAllMachines(row, owner);
    const kept = known.get(buildThreadIdentityKey(row.source, row.id));
    // Not `rowRevision`: an owner attaches pull requests after hashing the row.
    return kept && JSON.stringify(kept) === JSON.stringify(stamped) ? kept : stamped;
  });
}

function peerTopologyKey(peer: FederationPeerSummary): string {
  return [
    peer.id,
    peer.status,
    peer.label,
    peer.shortLabel ?? "",
    peer.celestialIcon ?? "",
    peer.capabilities.includes("thread_navigation") ? "nav" : "",
    peer.capabilities.includes("navigation_thread_filter_v2") ? "v2" : "",
  ].join("\u001f");
}

function localTopologyKey(local: AllMachinesLocalInfo | undefined): string {
  if (!local) return "";
  return [local.instanceId, local.label, local.shortLabel ?? "", local.celestialIcon ?? ""].join("\u001f");
}

function draftIdentitiesSignature(identities: readonly NavigationIdentity[] | undefined): string {
  if (!identities?.length) return "";
  return identities
    .map((id) => `${id.ownerInstanceId ?? "local"}:${id.backend}:${id.threadId}`)
    .sort()
    .join(",");
}

function queryCoreSignature(params: {
  browseMode: AllMachinesBrowseMode;
  normalizedFilter: NavigationThreadFilter | undefined;
  attentionScope: NavigationAttentionScope | undefined;
  normalizedReactions: NavigationReactionFilter | undefined;
  draftIdentities: readonly NavigationIdentity[] | undefined;
  attentionPromoteOnTurnEnd: boolean;
}): string {
  return JSON.stringify([
    params.browseMode,
    params.normalizedFilter ?? null,
    params.attentionScope ?? null,
    params.normalizedReactions ?? null,
    params.browseMode === "drafts" ? draftIdentitiesSignature(params.draftIdentities) : "",
    params.browseMode === "attention" ? params.attentionPromoteOnTurnEnd : true,
  ]);
}

function machineFilterSignature(filter: NavigationMachineFilter | undefined): string {
  if (!filter?.include?.length) return "";
  return [...new Set(filter.include)].sort().join(",");
}

function expandedGroupKeysSignature(keys: readonly string[] | undefined): string {
  if (keys === undefined) return "\u0000unset";
  if (keys.length === 0) return "";
  return [...new Set(keys)].sort().join("\u001f");
}

/**
 * Pre-prune directories on a legacy v1 owner (which lacks server-side v2
 * filtering) using the required `active` / `review` counts present on every
 * `NavigationCounts` payload.
 */
function canV1DirectoryMatchFilter(
  dir: NavigationDirectoryRow,
  filter: NavigationThreadFilter,
): boolean {
  if (dir.counts.total <= 0) return false;
  const includeStates = filter.states?.include;
  if (includeStates && includeStates.length > 0) {
    const onlyRequiredCounters = includeStates.every((kind) => kind === "active" || kind === "review");
    if (onlyRequiredCounters) {
      const hasMatch = includeStates.some((kind) =>
        kind === "active" ? dir.counts.active > 0 : dir.counts.review > 0,
      );
      if (!hasMatch) return false;
    }
  }
  return true;
}

/** Whether a project still lacks a disclosed parent's children, or a page's worth of roots. */
function directoryPageIsShort(
  entries: NavigationQueryPage["entries"],
  disclosed: ReadonlySet<string>,
): boolean {
  let roots = 0;
  const loadedChildren = new Map<string, number>();
  for (const { placement } of entries) {
    if (placement.kind === "root") {
      roots += 1;
      continue;
    }
    const parentKey = buildThreadIdentityKey(placement.parent.backend, placement.parent.threadId);
    loadedChildren.set(parentKey, (loadedChildren.get(parentKey) ?? 0) + 1);
  }
  return roots < ALL_MACHINES_DIRECTORY_PAGE_SIZE || entries.some(({ row }) => {
    const key = buildThreadIdentityKey(row.source, row.id);
    return disclosed.has(key) && (loadedChildren.get(key) ?? 0) < trayChildCount(row);
  });
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (index < items.length) {
        const current = items[index]!;
        index += 1;
        await worker(current);
      }
    }),
  );
}

/**
 * Host-independent multi-owner navigation state machine for the consolidated
 * **All Machines** viewer window.
 *
 * Key guarantees (verified by MBT, scaling, and DST audits):
 * - **Per-owner generation fencing:** each owner maintains its own monotonic
 *   request generation alongside the global `queryEpoch`; late or out-of-order
 *   responses never overwrite newer state.
 * - **Zero cross-owner starvation:** an agent event on owner A schedules a
 *   debounced refresh ONLY for owner A, never cancelling owner B's in-flight
 *   queries or forcing an `O(N * D)` global fan-out.
 * - **Topology stability:** unchanged health snapshots never recreate queried
 *   targets or cancel active requests.
 * - **Truthful stale & offline tracking:** first-load failures/timeouts mark
 *   the peer stale immediately; disconnects remove active rows while retaining
 *   `lastKnownTotal` and `lastSeenAt` for the offline footer.
 */
export class AllMachinesNavigationEngine {
  private readonly queryPage: (req: NavigationQueryRequest) => Promise<NavigationQueryPage>;
  private readonly clock: AllMachinesClock;
  private readonly staleTimeoutMs: number;
  private readonly refreshDebounceMs: number;
  private readonly attentionViewId: string;
  private readonly onChange: () => void;

  private disposed = false;
  private localInfo: AllMachinesLocalInfo | undefined;
  private localKey = "";
  private peers: FederationPeerSummary[] = [];
  private peersKey = "";

  private browseMode: AllMachinesBrowseMode = "directories";
  private normalizedFilter: NavigationThreadFilter | undefined;
  private attentionScope: NavigationAttentionScope | undefined;
  private normalizedReactions: NavigationReactionFilter | undefined;
  private machineFilter: NavigationMachineFilter | undefined;
  private expandedGroupKeys: ReadonlySet<string> | undefined;
  private draftIdentities: readonly NavigationIdentity[] = [];
  private attentionPromoteOnTurnEnd = true;
  private attentionOrderState: AttentionOrderState = createAttentionOrderState();
  private coreSig = "";
  private machineSig = "";
  private expandedSig = "\u0000unset";

  private queryEpoch = 0;
  private readonly ownerGen = new Map<string, number>();
  private readonly ownerTimers = new Map<string, unknown>();
  private readonly ownersById = new Map<string, OwnerNavigationState>();
  private readonly lastKnownTotalById = new Map<string, number>();
  private readonly lastSeenAtById = new Map<string, number>();
  /** Parents whose sub-threads each owner's project page lists, so a refresh needs one read. */
  private readonly disclosedParents = new Map<string, readonly string[]>();
  private readonly ownerLoads = new Map<string, OwnerLoad>();
  /** Owners whose events arrived while a load was reading; they refresh once it ends. */
  private readonly refreshAfterLoad = new Set<string>();
  /** Opened projects being read on their own, by the owner generation reading them. */
  private readonly openingDirectories = new Map<string, number>();

  private cachedSnapshot: AllMachinesEngineSnapshot | undefined;

  constructor(options: {
    queryPage: (req: NavigationQueryRequest) => Promise<NavigationQueryPage>;
    clock?: AllMachinesClock;
    staleTimeoutMs?: number;
    refreshDebounceMs?: number;
    attentionViewId?: string;
    onChange?: () => void;
  }) {
    this.queryPage = options.queryPage;
    this.clock = options.clock ?? {
      now: () => Date.now(),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    };
    this.staleTimeoutMs = options.staleTimeoutMs ?? PEER_STALE_TIMEOUT_MS;
    this.refreshDebounceMs = options.refreshDebounceMs ?? REFRESH_DEBOUNCE_MS;
    this.attentionViewId = options.attentionViewId ?? `all-machines-${Math.random().toString(36).slice(2, 10)}`;
    this.onChange = options.onChange ?? (() => undefined);
    this.coreSig = queryCoreSignature({
      browseMode: this.browseMode,
      normalizedFilter: this.normalizedFilter,
      attentionScope: this.attentionScope,
      normalizedReactions: this.normalizedReactions,
      draftIdentities: this.draftIdentities,
      attentionPromoteOnTurnEnd: this.attentionPromoteOnTurnEnd,
    });
  }

  private reconcileCurrentAttentionOrder(): void {
    if (this.browseMode !== "attention") return;
    const queriedOwners = this.buildQueriedOwners();
    const activeOwnerStates = queriedOwners
      .map((owner) => this.ownersById.get(owner.instanceId))
      .filter((state): state is OwnerNavigationState => state !== undefined && state.hydrated);
    const attentionMap = new Map<string, NavigationThreadSummary>();
    for (const owner of activeOwnerStates) {
      if (owner.queryEpoch !== this.queryEpoch) continue;
      for (const row of owner.lensThreads) {
        attentionMap.set(`${owner.instanceId}:${row.source}:${row.id}`, row);
      }
    }
    const initial = [...attentionMap.values()].sort(
      (left, right) => (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0),
    );
    const reconciled = reconcileAttentionOrder({
      previous: this.attentionOrderState,
      threads: initial,
      promoteOnTurnEnd: this.attentionPromoteOnTurnEnd,
    });
    this.attentionOrderState = reconciled.state;
  }

  private emit(): void {
    this.reconcileCurrentAttentionOrder();
    this.cachedSnapshot = undefined;
    if (!this.disposed) {
      this.onChange();
    }
  }

  private buildQueriedOwners(): QueriedOwnerDescriptor[] {
    const includedSet = this.machineFilter?.include?.length
      ? new Set(this.machineFilter.include)
      : undefined;
    const targets: QueriedOwnerDescriptor[] = [];
    if (this.localInfo && (!includedSet || includedSet.has(this.localInfo.instanceId))) {
      targets.push({
        instanceId: this.localInfo.instanceId,
        isLocal: true,
        label: this.localInfo.label,
        shortLabel: this.localInfo.shortLabel ?? this.localInfo.label,
        celestialIcon: this.localInfo.celestialIcon,
        supportsFilterV2: true,
      });
    }
    const sortedPeers = [...this.peers].sort((a, b) =>
      (a.shortLabel ?? a.label).localeCompare(b.shortLabel ?? b.label)
      || a.id.localeCompare(b.id),
    );
    for (const peer of sortedPeers) {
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
  }

  /**
   * Update local identity and paired peers. Unchanged topologies are a no-op so
   * health polling never cancels in-flight owner queries.
   */
  setTopology(
    local: AllMachinesLocalInfo | undefined,
    peers: readonly FederationPeerSummary[],
  ): void {
    if (this.disposed) return;
    const nextLocalKey = localTopologyKey(local);
    const nextPeersKey = peers.map(peerTopologyKey).sort().join("\n");
    const now = this.clock.now();
    for (const peer of peers) {
      if (peer.status === "connected") {
        this.lastSeenAtById.set(peer.id, now);
      }
    }
    if (nextLocalKey === this.localKey && nextPeersKey === this.peersKey) {
      return;
    }

    const prevReachable = new Set(this.buildQueriedOwners().map((o) => o.instanceId));
    this.localInfo = local;
    this.localKey = nextLocalKey;
    this.peers = [...peers];
    this.peersKey = nextPeersKey;

    const connectedPeerIds = new Set(
      this.peers
        .filter((p) => p.status === "connected" && p.capabilities.includes("thread_navigation"))
        .map((p) => p.id),
    );
    const localId = this.localInfo?.instanceId;

    // Evict disconnected peers from active owners immediately while retaining
    // lastKnownTotal & lastSeenAt for the offline footer.
    for (const ownerId of [...this.ownersById.keys()]) {
      if (ownerId !== localId && !connectedPeerIds.has(ownerId)) {
        this.cancelOwnerTimer(ownerId);
        this.bumpOwnerGen(ownerId);
        this.ownersById.delete(ownerId);
      }
    }

    const nextQueried = this.buildQueriedOwners();
    this.emit();

    // Only query owners that just became reachable or lack data for the current queryEpoch.
    for (const owner of nextQueried) {
      const existing = this.ownersById.get(owner.instanceId);
      if (!prevReachable.has(owner.instanceId) || !existing || existing.queryEpoch !== this.queryEpoch) {
        void this.loadOwner(owner);
      }
    }
  }

  /**
   * Update browse mode, filter, or machine subset.
   * Changing ONLY `machineFilter` queries newly included owners without
   * re-querying owners that are already current for `queryEpoch`.
   */
  setQueryParams(params: AllMachinesQueryParams): void {
    if (this.disposed) return;
    const nextNormalizedFilter = params.browseMode === "directories"
      ? normalizeNavigationThreadFilter(params.directoryFilter)
      : undefined;
    const nextNormalizedReactions = normalizeNavigationReactionFilter(params.reactionFilter);
    const nextDraftIdentities = params.draftIdentities ?? [];
    const nextPromoteOnTurnEnd = params.attentionPromoteOnTurnEnd ?? true;
    const nextCoreSig = queryCoreSignature({
      browseMode: params.browseMode,
      normalizedFilter: nextNormalizedFilter,
      attentionScope: params.attentionScope,
      normalizedReactions: nextNormalizedReactions,
      draftIdentities: nextDraftIdentities,
      attentionPromoteOnTurnEnd: nextPromoteOnTurnEnd,
    });
    const nextMachineSig = machineFilterSignature(params.machineFilter);
    const nextExpandedSig = expandedGroupKeysSignature(params.expandedGroupKeys);

    if (
      nextCoreSig === this.coreSig
      && nextMachineSig === this.machineSig
      && nextExpandedSig === this.expandedSig
    ) {
      return;
    }

    const coreChanged = nextCoreSig !== this.coreSig;
    const expandedChanged = nextExpandedSig !== this.expandedSig;
    const modeChanged = params.browseMode !== this.browseMode;
    this.browseMode = params.browseMode;
    this.normalizedFilter = nextNormalizedFilter;
    this.attentionScope = params.attentionScope;
    this.normalizedReactions = nextNormalizedReactions;
    this.machineFilter = params.machineFilter;
    this.expandedGroupKeys = params.expandedGroupKeys === undefined
      ? undefined
      : new Set(params.expandedGroupKeys);
    this.draftIdentities = nextDraftIdentities;
    this.attentionPromoteOnTurnEnd = nextPromoteOnTurnEnd;
    this.coreSig = nextCoreSig;
    this.machineSig = nextMachineSig;
    this.expandedSig = nextExpandedSig;

    if (modeChanged && params.browseMode !== "attention") {
      this.attentionOrderState = createAttentionOrderState();
    }

    if (coreChanged) {
      this.queryEpoch += 1;
      for (const ownerId of this.ownerTimers.keys()) {
        this.cancelOwnerTimer(ownerId);
      }
      // A full list has no room for new parents and may hold archived ones.
      for (const [key, parents] of this.disclosedParents) {
        if (parents.length >= ALL_MACHINES_MAX_DISCLOSED_PARENTS) this.disclosedParents.delete(key);
      }
    }

    const nextQueried = this.buildQueriedOwners();
    this.emit();

    for (const owner of nextQueried) {
      const existing = this.ownersById.get(owner.instanceId);
      if (coreChanged || !existing || existing.queryEpoch !== this.queryEpoch) {
        void this.loadOwner(owner);
      }
    }
    if (expandedChanged && !coreChanged && this.browseMode === "directories" && !this.normalizedFilter) {
      this.loadAllMissingExpandedDirectories();
    }
  }

  /**
   * Scope an incoming agent event strictly to its owning instance so a noisy
   * owner never triggers a global fan-out or starves slow peers. Streamed text
   * and tool output change no row, so they read nothing.
   */
  onAgentEvent(event?: Partial<Pick<AgentEvent, "federationTarget"> & {
    notification: { method: string; params?: unknown };
  }>): void {
    if (this.disposed) return;
    if (event?.notification
      && !navigationQueryEventRequiresRefresh(event.notification.method, event.notification.params)) return;
    const targetOwnerId = event?.federationTarget?.scope === "remote"
      ? event.federationTarget.instanceId
      : this.localInfo?.instanceId;
    if (!targetOwnerId) return;
    const owner = this.buildQueriedOwners().find((o) => o.instanceId === targetOwnerId);
    if (!owner) return;
    this.scheduleOwnerRefresh(owner.instanceId);
  }

  scheduleOwnerRefresh(ownerId: string): void {
    if (this.disposed) return;
    if (this.ownerTimers.has(ownerId)) return;
    const handle = this.clock.setTimeout(() => {
      this.ownerTimers.delete(ownerId);
      if (this.disposed) return;
      // Replacing a load on every event would never let one finish while a
      // peer's answers take longer than its events do.
      const load = this.ownerLoads.get(ownerId);
      if (load && this.isRunCurrent(ownerId, load.epoch, load.gen)) {
        this.refreshAfterLoad.add(ownerId);
        return;
      }
      const owner = this.buildQueriedOwners().find((o) => o.instanceId === ownerId);
      if (owner) {
        void this.loadOwner(owner);
      }
    }, this.refreshDebounceMs);
    this.ownerTimers.set(ownerId, handle);
  }

  refreshNow(): void {
    if (this.disposed) return;
    for (const ownerId of [...this.ownerTimers.keys()]) {
      this.cancelOwnerTimer(ownerId);
    }
    for (const owner of this.buildQueriedOwners()) {
      void this.loadOwner(owner);
    }
  }

  /** Refresh only the local owner (e.g. after persisting a local pin or fold preference). */
  refreshLocalNow(): void {
    if (this.disposed) return;
    const localOwner = this.buildQueriedOwners().find((owner) => owner.isLocal);
    if (!localOwner) return;
    this.cancelOwnerTimer(localOwner.instanceId);
    void this.loadOwner(localOwner);
  }

  reopen(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    for (const ownerId of [...this.ownerTimers.keys()]) {
      this.cancelOwnerTimer(ownerId);
    }
    this.queryEpoch += 1;
  }

  private cancelOwnerTimer(ownerId: string): void {
    const handle = this.ownerTimers.get(ownerId);
    if (handle !== undefined) {
      this.clock.clearTimeout(handle);
      this.ownerTimers.delete(ownerId);
    }
  }

  private bumpOwnerGen(ownerId: string): number {
    const next = (this.ownerGen.get(ownerId) ?? 0) + 1;
    this.ownerGen.set(ownerId, next);
    return next;
  }

  private isRunCurrent(ownerId: string, qEpoch: number, oGen: number): boolean {
    if (this.disposed) return false;
    if (this.queryEpoch !== qEpoch) return false;
    if (this.ownerGen.get(ownerId) !== oGen) return false;
    // Also check the owner is still connected / local.
    if (this.localInfo?.instanceId === ownerId) return true;
    return this.peers.some(
      (p) => p.id === ownerId && p.status === "connected" && p.capabilities.includes("thread_navigation"),
    );
  }

  private runQueryWithTimeout(req: NavigationQueryRequest): Promise<NavigationQueryPage> {
    const promise = this.queryPage(req);
    if (req.federationTarget?.scope !== "remote") {
      return promise;
    }
    return new Promise<NavigationQueryPage>((resolve, reject) => {
      let settled = false;
      const timer = this.clock.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Peer navigation query timed out."));
      }, this.staleTimeoutMs);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          this.clock.clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          this.clock.clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /** The open projects' directory keys on each machine. */
  private expandedDirectoryKeysByOwner(
    groups: readonly ConsolidatedProjectGroup[],
  ): ReadonlyMap<string, ReadonlySet<string>> {
    const keysByOwner = new Map<string, Set<string>>();
    for (const group of groups) {
      if (!this.expandedGroupKeys?.has(group.groupKey)) continue;
      for (const member of group.members) {
        const keys = keysByOwner.get(member.instanceId);
        if (keys) keys.add(member.directoryKey);
        else keysByOwner.set(member.instanceId, new Set([member.directoryKey]));
      }
    }
    return keysByOwner;
  }

  private selectExpandedDirectories(
    ownerDirectories: readonly NavigationDirectoryRow[],
    wantedKeys: ReadonlySet<string> | undefined,
  ): NavigationDirectoryRow[] {
    const expanded = this.expandedGroupKeys;
    if (!expanded) {
      return ownerDirectories
        .filter((d) => d.counts.total > 0)
        .slice(0, ALL_MACHINES_UNFILTERED_DIR_CAP);
    }
    return ownerDirectories.filter(
      (dir) => dir.counts.total > 0 && (wantedKeys?.has(dir.key) || expanded.has(dir.key)),
    );
  }

  private resolveExpandedDirectoriesForOwner(
    owner: QueriedOwnerDescriptor,
    ownerDirectories: readonly NavigationDirectoryRow[],
  ): NavigationDirectoryRow[] {
    if (!this.expandedGroupKeys?.size) return this.selectExpandedDirectories(ownerDirectories, undefined);

    // Consolidate with this owner's fresh directory list alongside other known
    // owners so consolidated group keys map cleanly to this owner's raw keys.
    const inputs: ConsolidatedProjectOwnerInput[] = [];
    for (const candidate of this.buildQueriedOwners()) {
      const dirs = candidate.instanceId === owner.instanceId
        ? ownerDirectories
        : (this.ownersById.get(candidate.instanceId)?.directories ?? []);
      if (dirs.length === 0) continue;
      inputs.push({
        instanceId: candidate.instanceId,
        isLocal: candidate.isLocal,
        directories: dirs,
      });
    }
    return this.selectExpandedDirectories(
      ownerDirectories,
      this.expandedDirectoryKeysByOwner(consolidateFederationProjects(inputs)).get(owner.instanceId),
    );
  }

  /**
   * An owner's unfiltered project rows with every sub-thread.
   *
   * An owner lists only root rows until a parent is disclosed, so a project's
   * first load reads once per level of sub-threads. The parents found are
   * remembered: later loads disclose them up front and read once. Folded
   * parents are disclosed too, so folding only hides rows. Were their children
   * left out, another machine's thread below them would surface as a root.
   *
   * Returns undefined when a newer load superseded this one.
   */
  private async loadDirectoryRows(
    owner: QueriedOwnerDescriptor,
    directoryKey: string,
    baseReq: (query: NavigationQueryRequest["query"], pageSize: number) => NavigationQueryRequest,
    isCurrent: () => boolean,
  ): Promise<NavigationThreadSummary[] | undefined> {
    const memoryKey = JSON.stringify([owner.instanceId, directoryKey]);
    let disclosed = this.disclosedParents.get(memoryKey) ?? [];
    for (let round = 1; ; round += 1) {
      const request = baseReq(
        {
          kind: "directory",
          directoryKey,
          settled: "exclude",
          ...(disclosed.length > 0 ? { disclosedParentThreadKeys: [...disclosed] } : {}),
        },
        disclosed.length > 0 ? ALL_MACHINES_TRAY_PAGE_SIZE : ALL_MACHINES_DIRECTORY_PAGE_SIZE,
      );
      const known = new Set(disclosed);
      const page = await this.runQueryWithTimeout(request);
      if (!isCurrent()) return undefined;
      const entries = [...page.entries];
      let cursor = page.nextCursor;
      // Sub-threads share the page with roots, so an older one can fall past
      // its end. Without disclosures one page is all this window lists.
      for (let pageCount = 1; cursor && known.size > 0 && pageCount < ALL_MACHINES_MAX_TRAY_PAGES
        && directoryPageIsShort(entries, known); pageCount += 1) {
        // Owners drop cursors under load. The machine answered, so keep what
        // it sent rather than mark it stale.
        const next: NavigationQueryPage | undefined = await this.runQueryWithTimeout({ ...request, cursor })
          .catch(() => undefined);
        if (!isCurrent()) return undefined;
        if (!next) break;
        entries.push(...next.entries);
        cursor = next.nextCursor;
      }
      const parents = entries.filter(({ row }) => trayChildCount(row) > 0)
        .map(({ row }) => buildThreadIdentityKey(row.source, row.id));
      const found = [...new Set(parents)].filter((key) => !known.has(key))
        .slice(0, ALL_MACHINES_MAX_DISCLOSED_PARENTS - disclosed.length);
      if (found.length > 0 && round < ALL_MACHINES_MAX_TRAY_ROUNDS) {
        disclosed = [...disclosed, ...found];
        continue;
      }
      // Listing sub-threads can push a parent past the last page read. Forget a
      // parent only when the whole project was read; otherwise the next load
      // would find it again, push it out again, and never settle to one read.
      const present = new Set(parents);
      this.disclosedParents.set(memoryKey, cursor ? [...disclosed, ...found]
        : [...disclosed.filter((key) => present.has(key)), ...found]);
      return stampRowsForAllMachines(entries, owner,
        this.ownersById.get(owner.instanceId)?.threadsByDirectoryKey.get(directoryKey));
    }
  }

  /** Read open projects this owner's rows lack. Each is read once however often this is asked. */
  private async loadMissingExpandedDirectories(
    owner: QueriedOwnerDescriptor,
    existing: OwnerNavigationState,
    wantedKeys: ReadonlySet<string> | undefined,
  ): Promise<void> {
    const qEpoch = this.queryEpoch;
    const oGen = this.ownerGen.get(owner.instanceId) ?? 0;
    const openingKey = (dir: NavigationDirectoryRow) => JSON.stringify([owner.instanceId, dir.key]);
    const missingDirs = this.selectExpandedDirectories(existing.directories, wantedKeys).filter((dir) =>
      !existing.threadsByDirectoryKey.has(dir.key) && this.openingDirectories.get(openingKey(dir)) !== oGen);
    if (missingDirs.length === 0) return;
    for (const dir of missingDirs) this.openingDirectories.set(openingKey(dir), oGen);

    const promoteOnTurnEnd = this.attentionPromoteOnTurnEnd;
    let updated = false;

    await runWithConcurrency(missingDirs, ALL_MACHINES_MAX_CONCURRENT_DIR_QUERIES, async (dir) => {
      try {
        const rows = await this.loadDirectoryRows(owner, dir.key, (query, pageSize) => ({
          protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
          inventory: "owner",
          consumer: "main-sidebar",
          ...(owner.federationTarget ? { federationTarget: owner.federationTarget } : {}),
          attentionView: { id: this.attentionViewId, promoteOnTurnEnd },
          pageSize,
          query,
        }), () => this.isRunCurrent(owner.instanceId, qEpoch, oGen));
        if (!rows) return;
        const currentState = this.ownersById.get(owner.instanceId);
        if (!currentState || currentState.queryEpoch !== qEpoch) return;
        currentState.threadsByDirectoryKey.set(dir.key, rows);
        this.ownerLoads.get(owner.instanceId)?.openedRows.set(dir.key, rows);
        updated = true;
      } catch {
        // Ignore individual expanded-directory fetch failures; stale state is
        // tracked on full owner loads.
      } finally {
        if (this.openingDirectories.get(openingKey(dir)) === oGen) this.openingDirectories.delete(openingKey(dir));
      }
    });

    if (updated && this.isRunCurrent(owner.instanceId, qEpoch, oGen)) {
      this.emit();
    }
  }

  /** One consolidation for every machine; the snapshot has already made it. */
  private loadAllMissingExpandedDirectories(): void {
    const wantedByOwner = this.expandedDirectoryKeysByOwner(this.getSnapshot().consolidatedGroups);
    for (const owner of this.buildQueriedOwners()) {
      const state = this.ownersById.get(owner.instanceId);
      if (state?.hydrated && state.queryEpoch === this.queryEpoch) {
        void this.loadMissingExpandedDirectories(owner, state, wantedByOwner.get(owner.instanceId));
      }
    }
  }

  private async loadOwner(owner: QueriedOwnerDescriptor): Promise<void> {
    const ownerId = owner.instanceId;
    const load: OwnerLoad = { epoch: this.queryEpoch, gen: this.bumpOwnerGen(ownerId), openedRows: new Map() };
    this.ownerLoads.set(ownerId, load);
    this.refreshAfterLoad.delete(ownerId);
    await this.readOwner(owner, load);
    if (this.ownerLoads.get(ownerId) !== load) return;
    this.ownerLoads.delete(ownerId);
    if (this.refreshAfterLoad.delete(ownerId)) this.scheduleOwnerRefresh(ownerId);
  }

  private async readOwner(owner: QueriedOwnerDescriptor, load: OwnerLoad): Promise<void> {
    const { epoch: qEpoch, gen: oGen } = load;
    const browseMode = this.browseMode;
    const normalizedFilter = this.normalizedFilter;
    const attentionScope = this.attentionScope;
    const normalizedReactions = this.normalizedReactions;
    const draftIdentities = this.draftIdentities;
    const promoteOnTurnEnd = this.attentionPromoteOnTurnEnd;

    const baseReq = (
      query: NavigationQueryRequest["query"],
      pageSize: number,
    ): NavigationQueryRequest => ({
      protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
      inventory: "owner",
      consumer: "main-sidebar",
      ...(owner.federationTarget ? { federationTarget: owner.federationTarget } : {}),
      attentionView: { id: this.attentionViewId, promoteOnTurnEnd },
      pageSize,
      query,
    });

    try {
      const indexPage = await this.runQueryWithTimeout(baseReq({ kind: "directory-index" }, 100));
      if (!this.isRunCurrent(owner.instanceId, qEpoch, oGen)) return;

      const directories = indexPage.directories ?? [];
      const total = indexPage.counts?.total;
      if (typeof total === "number") {
        this.lastKnownTotalById.set(owner.instanceId, total);
      }

      const wired = wireNavigationThreadFilter(normalizedFilter, owner.supportsFilterV2);
      let filterDirectories: NavigationDirectoryRow[] | undefined;
      if (normalizedFilter && wired.threadFilter && !wired.viewerFilters) {
        const filterPage = await this.runQueryWithTimeout(
          baseReq({ kind: "directory-index", threadFilter: wired.threadFilter }, 100),
        );
        if (!this.isRunCurrent(owner.instanceId, qEpoch, oGen)) return;
        filterDirectories = filterPage.directories ?? [];
      }

      const threadsByDirectoryKey = new Map<string, NavigationThreadSummary[]>();
      let lensThreads: NavigationThreadSummary[] = [];

      if (browseMode === "directories") {
        const dirsToFetch = normalizedFilter
          ? (filterDirectories
            ? filterDirectories.filter((d) => (d.threadFilterMatchCount ?? 0) > 0)
            : directories.filter((d) => canV1DirectoryMatchFilter(d, normalizedFilter)))
          : this.resolveExpandedDirectoriesForOwner(owner, directories);

        await runWithConcurrency(dirsToFetch, ALL_MACHINES_MAX_CONCURRENT_DIR_QUERIES, async (dir) => {
          if (!normalizedFilter) {
            const rows = await this.loadDirectoryRows(owner, dir.key, baseReq,
              () => this.isRunCurrent(owner.instanceId, qEpoch, oGen));
            if (rows) threadsByDirectoryKey.set(dir.key, rows);
            return;
          }
          // A filtered project lists each match as its own row, with no tray.
          const page = await this.runQueryWithTimeout(
            baseReq(
              {
                kind: "directory",
                directoryKey: dir.key,
                settled: "exclude",
                ...(wired.threadFilter ? { threadFilter: wired.threadFilter } : {}),
              },
              ALL_MACHINES_DIRECTORY_PAGE_SIZE,
            ),
          );
          if (!this.isRunCurrent(owner.instanceId, qEpoch, oGen)) return;
          const stamped = page.entries
            .map((entry) => stampThreadForAllMachines(entry.row, owner))
            .filter((row) =>
              !wired.viewerFilters
                ? true
                : passesNavigationThreadFilter(row, normalizedFilter),
            );
          threadsByDirectoryKey.set(dir.key, stamped);
        });

        // For older v1 owners using viewer-side post-filtering, synthesize
        // per-directory match counts from the locally filtered pages so mixed
        // v1 + v2 consolidated project counts sum both owners truthfully.
        if (normalizedFilter && wired.viewerFilters) {
          filterDirectories = directories.map((dir) => ({
            ...dir,
            threadFilterMatchCount: threadsByDirectoryKey.get(dir.key)?.length ?? 0,
          }));
        }
      } else if (browseMode === "attention" || browseMode === "inbox" || browseMode === "recents") {
        const lensPage = await this.runQueryWithTimeout(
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
        if (!this.isRunCurrent(owner.instanceId, qEpoch, oGen)) return;
        lensThreads = stampRowsForAllMachines(lensPage.entries, owner, this.ownersById.get(owner.instanceId)?.lensThreads);
      } else if (browseMode === "drafts") {
        // Drafts are window-local: resolve exact identities owned by this instance.
        const ownerDraftIdentities = draftIdentities
          .filter((identity) =>
            owner.isLocal
              ? !identity.ownerInstanceId || identity.ownerInstanceId === owner.instanceId
              : identity.ownerInstanceId === owner.instanceId,
          )
          .map((identity): NavigationIdentity => ({
            backend: identity.backend,
            threadId: identity.threadId,
          }));
        if (ownerDraftIdentities.length > 0) {
          const collected: NavigationThreadSummary[] = [];
          for (let offset = 0; offset < ownerDraftIdentities.length; offset += 100) {
            const batch = ownerDraftIdentities.slice(offset, offset + 100);
            const draftPage = await this.runQueryWithTimeout(
              baseReq(
                { kind: "exact", identities: batch, settled: "exclude" },
                batch.length,
              ),
            );
            if (!this.isRunCurrent(owner.instanceId, qEpoch, oGen)) return;
            for (const entry of draftPage.entries) {
              const stamped = stampThreadForAllMachines(entry.row, owner);
              if (
                !normalizedReactions
                || passesNavigationReactionFilter(stamped.reactions, normalizedReactions)
              ) {
                collected.push(stamped);
              }
            }
          }
          lensThreads = collected;
        }
      }

      if (!this.isRunCurrent(owner.instanceId, qEpoch, oGen)) return;
      // A project opened after this load chose what to read is not in its rows.
      for (const [directoryKey, rows] of load.openedRows) {
        if (!threadsByDirectoryKey.has(directoryKey)) threadsByDirectoryKey.set(directoryKey, rows);
      }
      this.ownersById.set(owner.instanceId, {
        instanceId: owner.instanceId,
        isLocal: owner.isLocal,
        label: owner.label,
        shortLabel: owner.shortLabel,
        celestialIcon: owner.celestialIcon,
        supportsFilterV2: owner.supportsFilterV2,
        queryEpoch: qEpoch,
        directories,
        filterDirectories,
        counts: indexPage.counts,
        attentionReactionFacets: indexPage.attentionReactionFacets,
        lensReactionFacets: indexPage.lensReactionFacets,
        threadsByDirectoryKey,
        lensThreads,
        staleSince: undefined,
        lastKnownTotal: total,
        hydrated: true,
      });
      this.emit();

      // If this owner's arrival merged a name-only or fork peer directory into
      // an already-expanded consolidated group, hydrate those newly matched
      // peer directories on demand. This owner is asked too: a project can
      // open before its first rows exist to be read into.
      if (browseMode === "directories" && !normalizedFilter && this.expandedGroupKeys?.size) {
        this.loadAllMissingExpandedDirectories();
      }
    } catch {
      if (!this.isRunCurrent(owner.instanceId, qEpoch, oGen)) return;
      const existing = this.ownersById.get(owner.instanceId);
      const now = this.clock.now();
      if (existing) {
        this.ownersById.set(owner.instanceId, {
          ...existing,
          staleSince: existing.staleSince ?? now,
        });
      } else {
        // Record a stale placeholder on first-load failure/timeout so the UI
        // immediately reflects that this peer has not answered.
        this.ownersById.set(owner.instanceId, {
          instanceId: owner.instanceId,
          isLocal: owner.isLocal,
          label: owner.label,
          shortLabel: owner.shortLabel,
          celestialIcon: owner.celestialIcon,
          supportsFilterV2: owner.supportsFilterV2,
          queryEpoch: qEpoch,
          directories: [],
          threadsByDirectoryKey: new Map(),
          lensThreads: [],
          staleSince: now,
          hydrated: false,
        });
      }
      this.emit();
    }
  }

  getSnapshot(): AllMachinesEngineSnapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot;

    const now = this.clock.now();
    const machines: AllMachinesPeerDescriptor[] = [];
    if (this.localInfo) {
      machines.push({
        instanceId: this.localInfo.instanceId,
        label: this.localInfo.label,
        shortLabel: this.localInfo.shortLabel ?? this.localInfo.label,
        isLocal: true,
        status: "online",
        celestialIcon: this.localInfo.celestialIcon,
        lastKnownThreadCount: this.lastKnownTotalById.get(this.localInfo.instanceId),
      });
    }
    const sortedPeers = [...this.peers].sort((a, b) =>
      (a.shortLabel ?? a.label).localeCompare(b.shortLabel ?? b.label)
      || a.id.localeCompare(b.id),
    );
    for (const peer of sortedPeers) {
      const ownerState = this.ownersById.get(peer.id);
      const isOnline = peer.status === "connected" && peer.capabilities.includes("thread_navigation");
      const staleSince = ownerState?.staleSince;
      const status: AllMachinesPeerDescriptor["status"] = !isOnline
        ? "offline"
        : staleSince !== undefined
          ? "stale"
          : "online";
      machines.push({
        instanceId: peer.id,
        label: peer.label,
        shortLabel: peer.shortLabel ?? peer.label,
        isLocal: false,
        status,
        celestialIcon: peer.celestialIcon,
        ...(staleSince !== undefined ? { staleSinceMs: Math.max(0, now - staleSince) } : {}),
        lastSeenAt: this.lastSeenAtById.get(peer.id),
        lastKnownThreadCount: this.lastKnownTotalById.get(peer.id),
        olderFilterVersion: !peer.capabilities.includes("navigation_thread_filter_v2"),
      });
    }

    const machinesById = new Map(machines.map((m) => [m.instanceId, m]));
    const queriedOwners = this.buildQueriedOwners();
    const activeOwnerStates = queriedOwners
      .map((owner) => this.ownersById.get(owner.instanceId))
      .filter((state): state is OwnerNavigationState => state !== undefined && state.hydrated);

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
      const isCurrentEpoch = owner.queryEpoch === this.queryEpoch;
      const filterByKey = this.normalizedFilter && isCurrentEpoch && owner.filterDirectories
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
    const consolidatedGroups = consolidateFederationProjects(inputs);

    const ownerRank = new Map(queriedOwners.map((o, idx) => [o.instanceId, idx]));
    const allThreadsMap = new Map<string, NavigationThreadSummary>();
    const directories: ConsolidatedDirectorySummary[] = [];
    const matchedKeys = new Set<string>();
    const countByKey = new Map<string, number>();
    let totalMatches = 0;

    for (const group of consolidatedGroups) {
      const groupThreads: NavigationThreadSummary[] = [];
      for (const member of group.members) {
        const owner = this.ownersById.get(member.instanceId);
        if (!owner || (this.normalizedFilter && owner.queryEpoch !== this.queryEpoch)) continue;
        const rows = owner.threadsByDirectoryKey.get(member.directoryKey) ?? [];
        for (const row of rows) {
          if (this.browseMode === "directories" && owner.queryEpoch === this.queryEpoch) {
            const uniqueKey = `${member.instanceId}:${row.source}:${row.id}`;
            allThreadsMap.set(uniqueKey, row);
          }
          groupThreads.push(row);
        }
      }

      groupThreads.sort((left, right) => {
        const leftPinned = Boolean(left.pinnedRank);
        const rightPinned = Boolean(right.pinnedRank);
        if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
        if (leftPinned && rightPinned) {
          const rankCmp = comparePinnedThreads(left, right);
          if (rankCmp !== 0) return rankCmp;
          const leftOwnerId = left.federation?.ref.target.scope === "remote"
            ? left.federation.ref.target.instanceId
            : (this.localInfo?.instanceId ?? "local");
          const rightOwnerId = right.federation?.ref.target.scope === "remote"
            ? right.federation.ref.target.instanceId
            : (this.localInfo?.instanceId ?? "local");
          return (ownerRank.get(leftOwnerId) ?? 999) - (ownerRank.get(rightOwnerId) ?? 999);
        }
        return (right.createdAt ?? 0) - (left.createdAt ?? 0);
      });

      const matchCount = this.normalizedFilter
        ? (group.threadFilterMatchCount ?? groupThreads.length)
        : undefined;
      if (this.normalizedFilter && matchCount !== undefined && matchCount > 0) {
        matchedKeys.add(group.groupKey);
        countByKey.set(group.groupKey, matchCount);
        totalMatches += matchCount;
      }

      const localMember = group.members.find((m) => m.isLocal);
      const firstRemoteMember = !localMember
        ? group.members.find((m) => !m.isLocal)
        : undefined;
      directories.push({
        key: group.groupKey,
        kind: group.kind,
        label: group.disambiguator ? `${group.label} ${group.disambiguator}` : group.label,
        disambiguator: group.disambiguator,
        path: localMember?.path ?? group.members[0]?.path,
        repositoryKey: group.repositoryKey,
        repositoryKeys: group.repositoryKeys,
        ...(localMember?.row.pinnedRank ? { pinnedRank: localMember.row.pinnedRank } : {}),
        ...(!localMember && group.kind === "directory"
          ? {
              localAvailability: "unconfigured" as const,
              ...(firstRemoteMember
                ? {
                    peerProject: {
                      target: { scope: "remote" as const, instanceId: firstRemoteMember.instanceId },
                      directoryKey: firstRemoteMember.directoryKey,
                    },
                  }
                : {}),
            }
          : {}),
        counts: group.counts,
        threadKeys: groupThreads.map((t) => threadSummaryIdentityKey(t)),
        needsAttentionCount: group.counts.active + group.counts.review,
        latestUpdatedAt: group.latestActivityAt || undefined,
        consolidatedGroup: group,
      });
    }

    if (this.browseMode !== "directories") {
      for (const owner of activeOwnerStates) {
        if (owner.queryEpoch !== this.queryEpoch) continue;
        for (const row of owner.lensThreads) {
          const uniqueKey = `${owner.instanceId}:${row.source}:${row.id}`;
          allThreadsMap.set(uniqueKey, row);
        }
      }
    }

    const threads = this.browseMode === "attention"
      ? [...allThreadsMap.values()].sort((left, right) => {
          const leftRank = this.attentionOrderState.entries.get(threadSummaryIdentityKey(left))?.rank ?? 0;
          const rightRank = this.attentionOrderState.entries.get(threadSummaryIdentityKey(right))?.rank ?? 0;
          if (rightRank !== leftRank) return rightRank - leftRank;
          return threadSummaryIdentityKey(left).localeCompare(threadSummaryIdentityKey(right));
        })
      : [...allThreadsMap.values()].sort((left, right) => {
          if (this.browseMode === "recents") {
            return (right.createdAt ?? 0) - (left.createdAt ?? 0);
          }
          return (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0);
        });

    const { counts: mergedCounts, hasPartialCounts } = mergeOwnerCounts(activeOwnerStates);
    const attentionReactionFacets = mergeNavigationReactionFacets(
      activeOwnerStates.map((o) => o.attentionReactionFacets),
    );
    const lensReactionFacets = mergeNavigationReactionFacets(
      activeOwnerStates.map((o) => o.lensReactionFacets),
    );
    const offlineMachines = machines.filter((m) => m.status === "offline");
    const staleMachineIds = new Set(
      machines.filter((m) => m.status === "stale").map((m) => m.instanceId),
    );

    const noteParts: string[] = [];
    if (offlineMachines.length > 0) {
      const names = offlineMachines.map((m) => m.shortLabel ?? m.label).join(", ");
      noteParts.push(`${names} ${offlineMachines.length === 1 ? "is" : "are"} offline`);
    }
    const olderPeers = activeOwnerStates
      .filter((o) => !o.isLocal && !o.supportsFilterV2)
      .map((o) => o.shortLabel ?? o.label);
    if (olderPeers.length > 0) {
      noteParts.push(
        `${olderPeers.join(", ")} ${olderPeers.length === 1 ? "runs" : "run"} an older PwrAgent and sends no Working tree counts — its threads are still filtered here`,
      );
    }

    this.cachedSnapshot = {
      machines,
      machinesById,
      offlineMachines,
      staleMachineIds,
      directories,
      consolidatedGroups,
      threads,
      threadParents: resolveAllMachinesThreadParents(threads, this.localInfo?.instanceId),
      ownerCounts: activeOwnerStates.length > 0 ? mergedCounts : undefined,
      attentionReactionFacets,
      lensReactionFacets,
      hasPartialCounts,
      filterCardNote: noteParts.length ? `${noteParts.join("; ")}.` : undefined,
      filterMatches: this.normalizedFilter
        ? { keys: matchedKeys, total: totalMatches, countByKey }
        : undefined,
    };
    return this.cachedSnapshot;
  }
}
