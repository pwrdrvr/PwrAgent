import { readDirectoryGitRevisions } from "@pwragent/shared/navigation-metadata-dependencies";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { CelestialIconId } from "@pwragent/shared/contracts/celestial";
import type {
  FederationCapability,
  FederationPeerSummary,
  FederationRemoteTarget,
  FederationThreadSelection,
  FederatedThreadRef,
} from "@pwragent/shared/contracts/federation";
import type {
  FederationJumpSearchProgress,
  FederationJumpSearchRequest,
  FederationJumpSearchResponse,
  NavigationRow,
  NavigationSnapshot,
  NavigationThreadSummary,
  RemoteThreadPin,
} from "@pwragent/shared/contracts/navigation";
import {
  NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD,
  navigationInvalidationMayChangeMembership,
  navigationInvalidationOnlyThreadId,
  navigationWorkingStatePath,
  readNavigationSidebarEnrichmentRows,
} from "@pwragent/shared/navigation-query-events";
import { parseThreadIdentityKey, buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import { rankThreadJumpMatches, sortThreadJumpMatches } from "@pwragent/shared/thread-jump-match";
import { PinnedNavigationCoveragePending, type PinnedNavigationReadState } from "./federation-collection-client";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import { compactNavigationSearchResult } from "./navigation-search-result";
import { ThreadInfoStore } from "../app-server/thread-info-store";
import {
  hasFederationErrorCode,
  type FederationRpcRequestOptions,
} from "./federation-rpc";

export type RemoteThreadSummaryPeer = {
  target: FederationRemoteTarget;
  label: string;
  capabilities: FederationCapability[];
};

/**
 * A peer's display name for one of its threads.
 *
 * `titleSource` is optional because it is a compile-time contract over another
 * instance's JSON: an older peer sends a real title without one, and a name is
 * still better than the raw thread id.
 */
export type RemoteThreadName = {
  title: string;
  titleSource?: NavigationThreadSummary["titleSource"];
};

type SummaryRowChanges = NonNullable<Extract<AgentEvent["notification"], {
  method: "navigation/remoteThreadPins/changed";
}>["params"]["rowChanges"]>;
type PublishedSummaryRows = Map<string, string>;

function summaryKey(thread: NavigationThreadSummary): string {
  return thread.federation?.ref ? federatedThreadIdentityKey(thread.federation.ref)
    : buildThreadIdentityKey(thread.source, thread.id);
}

/** Unstamped legacy rows belong to the queried owner. A stamped relay never
 * answers for a native identity, even when its backend and thread ID match. */
function isThreadOwnedByPeer(thread: NavigationThreadSummary, instanceId: string): boolean {
  const owner = thread.federation?.ref.target;
  return !owner || (owner.scope === "remote" && owner.instanceId === instanceId);
}

function summaryMembership(thread: NavigationThreadSummary): string {
  // Only known row metadata may differ in an exclusion proof. Retain all
  // other fields, including future fields, directory links and parentage.
  const { title: _title, titleSource: _titleSource, updatedAt: _updatedAt,
    threadStatus: _threadStatus, model: _model, reasoningEffort: _reasoningEffort,
    contextWindow: _contextWindow, serviceTier: _serviceTier, fastMode: _fastMode, cyberAccessProgram: _cyberAccessProgram, executionMode: _executionMode,
    prs: _prs, inbox: _inbox, reactions: _reactions, ...membership } = thread;
  return JSON.stringify(membership);
}

export type ResolvedRemotePins = {
  /** One stamped row per pin: fresh from the peer when reachable, else the
   *  cached payload stamped with the peer's current (non-connected) status. */
  threads: NavigationThreadSummary[];
  /** Pins whose cached payload should be refreshed after a successful fetch. */
  refreshed: Array<{
    ref: RemoteThreadPin["ref"];
    summary: NavigationThreadSummary;
    instanceLabel: string;
  }>;
  /** Pins proven to be archived on a reachable owner. The viewer can safely
   *  remove these instead of preserving a permanently stale fallback row. */
  archived: RemoteThreadPin["ref"][];
  /** Pins proven to be settled on a reachable owner. Settle retires remote
   *  mounts just like archive does. */
  settled?: RemoteThreadPin["ref"][];
  /** Acknowledge only after the token-guarded removal commits. */
  acknowledgeArchiveDeletion?: (mount: { ref: RemoteThreadPin["ref"]; mountToken: string }) => void;
  /** Batch-acknowledge retired mounts committed together, coalescing per-owner events. */
  acknowledgeArchiveDeletions?: (mounts: ReadonlyArray<{ ref: RemoteThreadPin["ref"]; mountToken: string }>) => void;
};

/**
 * Peer navigation summaries are the only remote row shape that carries PR
 * chips (the owner merges its overlay `prs` before serving). Pinned-thread
 * merges and the older-peer Cmd+K fallback read full snapshots through this
 * cache; current peers filter and bound Cmd+K rows on the owner. The TTL keeps
 * compatibility searches and back-to-back pin merges from re-fetching full
 * snapshots per call.
 */
const REMOTE_SNAPSHOT_TTL_MS = 15_000;
// An active owner can send many row notices between consecutive sidebar paints.
const MOUNTED_REFRESH_INTERVAL_MS = 1_000;
/** Mirrors the federated-search per-peer deadline. */
const REMOTE_SNAPSHOT_PEER_TIMEOUT_MS = 10_000;
/**
 * How long a peer thread stays in its owner's demand after the last viewer
 * read that named it. Drafts reads name their threads on every refresh, so a
 * watch lapses only once nothing has listed it for this long.
 */
const WATCHED_THREAD_TTL_MS = 30 * 60_000;
const DEFAULT_JUMP_SEARCH_LIMIT = 8;
const MAX_JUMP_SEARCH_LIMIT = 50;
const JUMP_SEARCH_PEER_CONCURRENCY = 8;

function threadSelection(
  refs: ReadonlyArray<Pick<RemoteThreadPin["ref"], "backend" | "threadId">>,
): FederationThreadSelection {
  const threads = new Map<
    string,
    Extract<FederationThreadSelection, { kind: "threads" }>["threads"][number]
  >();
  for (const ref of refs) {
    threads.set(buildThreadIdentityKey(ref.backend, ref.threadId), {
      backend: ref.backend,
      threadId: ref.threadId,
    });
  }
  return {
    kind: "threads",
    threads: [...threads.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, ref]) => ref),
  };
}

function selectionKey(selection: FederationThreadSelection): string {
  return selection.kind === "all"
    ? "all"
    : JSON.stringify(selection.threads.map((thread) =>
        buildThreadIdentityKey(thread.backend, thread.threadId)
      ));
}

function selectionIncludes(
  available: FederationThreadSelection,
  requested: FederationThreadSelection,
): boolean {
  if (available.kind === "all") return true;
  if (requested.kind === "all") return false;
  const availableKeys = new Set(available.threads.map((thread) =>
    buildThreadIdentityKey(thread.backend, thread.threadId)
  ));
  return requested.threads.every((thread) => availableKeys.has(
    buildThreadIdentityKey(thread.backend, thread.threadId)
  ));
}

function mergeSelections(
  selections: Iterable<FederationThreadSelection>,
): FederationThreadSelection {
  const refs: Array<Pick<RemoteThreadPin["ref"], "backend" | "threadId">> = [];
  for (const selection of selections) {
    if (selection.kind === "all") return { kind: "all" };
    refs.push(...selection.threads);
  }
  return threadSelection(refs);
}

function retainMissingMountRows(
  instanceId: string,
  previous: { threads: NavigationThreadSummary[]; retainedMissingMounts?: NavigationThreadSummary[]; mountTokens?: ReadonlyMap<string, RemoteThreadPin["mountToken"]> },
  threads: NavigationThreadSummary[],
  mountTokens: ReadonlyMap<string, RemoteThreadPin["mountToken"]>,
): NavigationThreadSummary[] | undefined {
  const observed = new Set(threads.map(summaryKey));
  const missing = new Set<string>();
  const candidates = [...previous.threads, ...previous.retainedMissingMounts ?? []]
    .filter((thread) => !observed.has(summaryKey(thread)));
  const roots = candidates.filter((thread) => {
    if (!isThreadOwnedByPeer(thread, instanceId)) return false;
    const key = buildThreadIdentityKey(thread.source, thread.id);
    if (!mountTokens.has(key) || !previous.mountTokens?.has(key) || previous.mountTokens.get(key) !== mountTokens.get(key)) return false;
    missing.add(key);
    return true;
  });
  if (!missing.size) return undefined;
  const relayedChildren = candidates.filter((thread) =>
    !isThreadOwnedByPeer(thread, instanceId) && thread.parentThreadId
    && (!thread.parentThreadInstanceId || thread.parentThreadInstanceId === instanceId)
    && missing.has(buildThreadIdentityKey(thread.parentThreadBackend ?? thread.source, thread.parentThreadId)));
  return [...roots, ...relayedChildren].map((thread) => {
    if (thread.threadStatus !== "active" && !thread.hasActiveSubAgent && !thread.hasBackgroundTasks && !thread.scheduledReturn) return thread;
    return { ...thread, threadStatus: thread.threadStatus === "active" ? undefined : thread.threadStatus,
      hasActiveSubAgent: undefined, hasBackgroundTasks: undefined, scheduledReturn: undefined };
  });
}

/** The mounted rows a notice can change: one thread's, or every one showing a worktree. */
type PinBatchScope = { kind: "threads" | "worktrees"; key: string };

/** Notice generations for one owner: every batch's, then each scoped one's by key. */
type PinBatchNotices = { everyBatch: number } & Record<PinBatchScope["kind"], Map<string, number>>;

type CachedSummaryRows = {
  fetchedAt: number;
  allMountedRowsObserved?: boolean;
  descendants?: boolean;
  selection: FederationThreadSelection;
  threads: NavigationThreadSummary[];
  /** Display fallback only. Never proves owner coverage or refreshes saved summaries. */
  retainedMissingMounts?: NavigationThreadSummary[];
  mountTokens?: ReadonlyMap<string, RemoteThreadPin["mountToken"]>;
  missingPinnedRoots?: readonly string[];
  /** Last observed member identities to keep row-event filtering useful through a missing mount. */
  unprovenMemberKeys?: ReadonlySet<string>;
};

export class RemoteThreadSummaryCache {
  private readonly cache = new Map<string, CachedSummaryRows>();
  private readonly noticeMembership = new WeakMap<CachedSummaryRows, ReadonlySet<string>>();
  private readonly workingStateNoticePaths = new WeakMap<NavigationThreadSummary[], ReadonlySet<string>>();
  private readonly inFlight = new Map<
    string,
    {
      generation: string;
      descendants?: boolean;
      promise: Promise<NavigationThreadSummary[]>;
      selection: FederationThreadSelection;
    }
  >();
  private narrowingQueued = false;
  private readonly publishedMountCapabilities = new Map<string, { events: boolean; groups: boolean }>();
  private readonly mountedRefreshWindows = new Map<string, {
    timer: ReturnType<typeof setTimeout>;
    dirty: boolean;
    retryBases?: PinnedNavigationReadState;
  }>();
  private readonly pinnedRefreshes = new Set<string>();
  private readonly uncertainPinnedMembership = new Set<string>();
  private readonly unpublishedPinnedRows = new Set<string>();
  private readonly publishedPinnedRows = new Map<string, PublishedSummaryRows>();
  private readonly pinnedReadStates = new Map<string, PinnedNavigationReadState>();
  private readonly archivedCache = new Map<
    string,
    { fetchedAt: number; threadKeys: Set<string>; queriedKeys: ReadonlySet<string> }
  >();
  /**
   * Display names for threads owned by peers, held in the same information
   * store the local side uses and keyed by instance so two peers reusing a
   * thread id cannot answer for each other.
   *
   * Deliberately NOT cleared by `invalidate` — see `cachedThreadNameFromPeer`.
   * Dropping a name can only send a row back to its thread id, and a name is
   * stale-tolerant in a way the snapshots above are not.
   */
  private readonly threadNames = new ThreadInfoStore();
  private readonly peerInterests = new Map<
    string,
    Map<
      string,
      {
        selection: FederationThreadSelection;
        timer: ReturnType<typeof setTimeout>;
      }
    >
  >();
  private globalGeneration = 0;
  private readonly peerGenerations = new Map<string, number>();
  /**
   * The newest generation at which an owner notice could change every pin
   * batch, and the later ones that named one mounted thread or worktree. A
   * retained batch records the generation it was read at, so a failed, fenced
   * or dropped read never consumes a notice.
   */
  private readonly batchNotices = new Map<string, PinBatchNotices>();
  /** Peers whose most recent background refresh failed while connected. */
  private readonly refreshFailures = new Set<string>();
  private readonly pendingProviderChecks = new Map<string, number>();
  private readonly missingPinSignatures = new Map<string, string>();
  /**
   * Thread keys a background pass proved archived, keyed by instance and
   * bound to the durable viewer mount that made the request.
   */
  private readonly provenArchived = new Map<string, Map<string, string | undefined>>();
  /**
   * Thread keys a background pass observed settled on a reachable owner,
   * keyed by instance and bound to the durable viewer mount that made the request.
   */
  private readonly provenSettled = new Map<string, Map<string, string | undefined>>();
  /** Mounted pins own navigation demand until removed, independent of visible lens pages. */
  private pinnedByInstanceId = new Map<string, RemoteThreadPin[]>();
  /**
   * Peer threads a viewer lists without pinning them (the Drafts lens), keyed
   * by owner and thread key. They join the owner's pin demand, so one owner
   * read and one subscription keep pins and watched threads current together.
   */
  private readonly watchedByInstanceId = new Map<
    string,
    Map<string, { ref: RemoteThreadPin["ref"]; expiresAt: number }>
  >();
  private watchedExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly activeTimeoutCancels = new Set<() => void>();
  private disposed = false;

  constructor(
    private readonly options: {
      /** Connected peers able to serve navigation snapshots. */
      peers: () => RemoteThreadSummaryPeer[];
      /** Stamped snapshot fetch — `DesktopFederationRuntime.remoteNavigationSnapshot`. */
      fetchSnapshot: (
        target: FederationRemoteTarget,
        selection: FederationThreadSelection,
        rpcOptions?: FederationRpcRequestOptions,
      ) => Promise<NavigationSnapshot>;
      fetchPinnedSnapshot?: (
        target: FederationRemoteTarget,
        threadKeys: string[],
        rpcOptions?: FederationRpcRequestOptions,
        state?: PinnedNavigationReadState,
      ) => Promise<NavigationSnapshot>;
      /**
       * Bounded owner-side Cmd+K search. Older peers reject the new method;
       * those alone fall back to the full-snapshot compatibility path.
       */
      searchPeer?: (
        target: FederationRemoteTarget,
        request: FederationJumpSearchRequest,
        rpcOptions?: FederationRpcRequestOptions,
      ) => Promise<NavigationThreadSummary[]>;
      /** Archived threads for one backend on a connected peer. */
      fetchArchivedThreads: (
        target: FederationRemoteTarget,
        backend: RemoteThreadPin["ref"]["backend"],
        threadIds: string[],
        rpcOptions: FederationRpcRequestOptions,
      ) => Promise<Array<Pick<NavigationThreadSummary, "source" | "id">>>;
      /**
       * Current visible status, composed label, and the VIEWER-actionable
       * capability set for any peer, connected or not. Capabilities must
       * come from the owner's single stamping rule, never from the raw
       * granted set.
       */
      peerStatus: (instanceId: string) => {
        status?: FederationPeerSummary["status"];
        label?: string;
        celestialIcon?: CelestialIconId;
        capabilities?: FederationCapability[];
      };
      /** True only while owner navigation invalidations can reach this cache. */
      hasNavigationSubscription?: (instanceId: string, connectedPeer?: RemoteThreadSummaryPeer) => boolean;
      routeSupportsGroupInvalidations?: (instanceId: string) => boolean;
      /** Exact navigation collections currently retained by cache consumers. */
      onPeerInterestChanged?: (interests: Array<{
        instanceId: string;
        threadSelection: FederationThreadSelection;
      }>) => void;
      /**
       * Fired when a background pinned-summary pass would change what
       * `resolvePinnedThreads` serves: fresh rows landed, pins were proved
       * archived, a failing peer recovered, or a peer failed for the first
       * time (rows must dim).
       */
      onPinnedSummariesRefreshed?: (instanceId: string, rowChanges?: SummaryRowChanges) => void;
      /** Fired after an archive or settle proof removes a saved mount. */
      onArchivedMountRemoved?: (ref: RemoteThreadPin["ref"]) => void;
      /** Fired after a batch of retired mounts commits together. */
      onArchivedMountsRemoved?: (refs: readonly RemoteThreadPin["ref"][]) => void;
      onPinnedRefreshProblem?: (problem: {
        instanceId: string;
        requestedCount: number;
        missingCount?: number;
        threadKeys: string[];
        error?: string;
      }) => void;
      ttlMs?: number;
      peerTimeoutMs?: number;
      /** How long a watched thread outlives the last read that named it. */
      watchTtlMs?: number;
      now?: () => number;
      /** Optional timer hooks for deterministic simulation tests. */
      setTimeout?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
      clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
    },
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private scheduleTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
    return (this.options.setTimeout ?? setTimeout)(callback, ms);
  }

  private clearTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
    if (timer === undefined) return;
    (this.options.clearTimeout ?? clearTimeout)(timer);
  }

  invalidate(instanceId?: string, event?: AgentEvent): void {
    if (this.disposed) return;
    let scope: PinBatchScope | undefined;
    if (instanceId && event) {
      const params = event.notification.params as {
        sourceMethod?: unknown; threadId?: unknown; threadIds?: unknown; worktreePath?: unknown; directoryKey?: unknown; directoryGitRevisions?: unknown;
        sidebarEnrichmentRows?: unknown;
      };
      const sourceMethod = event.notification.method === "navigation/invalidated"
        ? params?.sourceMethod : event.notification.method;
      if (sourceMethod === "navigation/directoryGitStatus/updated") {
        if (!this.hasMountedDemand(instanceId)) return;
        const repository = readDirectoryGitRevisions(params?.directoryGitRevisions)?.repository;
        const batches = this.pinnedReadStates.get(instanceId);
        // A settled group-members read covers secondary links and every
        // descendant. Missing rows, failed reads and older owners must retry.
        if (repository && typeof params.directoryKey === "string" && params.directoryKey && batches?.size
          && this.cache.get(instanceId)?.allMountedRowsObserved && !this.inFlight.has(instanceId)
          && [...batches.values()].every(({ directoryGitProof }) => directoryGitProof && !directoryGitProof.directories.some(
            ([key, revision]) => key === params.directoryKey && revision !== repository))) return;
      }
      // A project's Forge Automation rides on its threads' rows, for the
      // placeholder row standing for the project. Re-read only when a held
      // row is in that project. An owner that names no project on the event
      // names none on its rows either.
      if (sourceMethod === "directory/forgeAutomation/updated") {
        const directoryKey = typeof params?.directoryKey === "string" ? params.directoryKey : undefined;
        if (!directoryKey || !this.cache.get(instanceId)?.threads.some((thread) =>
          thread.homeProject?.directoryKey === directoryKey)) return;
      }
      if (sourceMethod === "navigation/threadGitWorkingState/updated" && typeof params?.worktreePath === "string") {
        if (this.excludesWorkingStatePath(instanceId, params.worktreePath)) return;
        // Any number of threads can share the worktree. The same proof that
        // drops an unused path limits a used one to the batches showing it.
        if (this.noticeMemberKeys(instanceId)) scope = { kind: "worktrees", key: params.worktreePath };
      }
      if (sourceMethod === NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD) {
        const rows = readNavigationSidebarEnrichmentRows(params?.sidebarEnrichmentRows);
        if (rows) {
          const keys = this.noticeMemberKeys(instanceId);
          if (keys?.size && !rows.some((row) => keys.has(buildThreadIdentityKey(row.backend, row.threadId)))) return;
        }
      }
      // Settle/Unsettle never edits parent links, so an unrelated thread
      // settled on the peer cannot affect mounted pins or their descendants.
      if (sourceMethod === "thread/settled/updated") {
        const batchIds = Array.isArray(params?.threadIds)
          ? params.threadIds.filter((id): id is string => typeof id === "string" && id.length > 0)
          : [];
        const targetIds = batchIds.length > 0
          ? batchIds
          : (typeof params?.threadId === "string" && params.threadId ? [params.threadId] : []);
        if (targetIds.length > 0) {
          const keys = this.noticeMemberKeys(instanceId);
          if (keys?.size && !targetIds.some((id) => keys.has(buildThreadIdentityKey(event.backend, id)))) return;
        }
      }
      // A broader consumer (for example a remote window) can cause delivery of
      // events outside the mounted groups. Do not turn those into pin reads.
      if (!navigationInvalidationMayChangeMembership(sourceMethod) && typeof params?.threadId === "string") {
        const key = buildThreadIdentityKey(event.backend, params.threadId);
        const keys = this.noticeMemberKeys(instanceId, true);
        if (keys?.size && !keys.has(key)) return;
        // Scope the read to this thread's batches only while every mounted
        // root is observed and no membership notice is outstanding.
        if (navigationInvalidationOnlyThreadId(sourceMethod, params.threadId)
          && this.noticeMemberKeys(instanceId)?.has(key)) scope = { kind: "threads", key };
      }
    }
    const invalidationMethod = event
      ? (event.notification.method === "navigation/invalidated"
        ? (event.notification.params as { sourceMethod?: unknown })?.sourceMethod : event.notification.method)
      : undefined;
    if (!event || (invalidationMethod !== "thread/settled/updated"
      && navigationInvalidationMayChangeMembership(invalidationMethod))) {
      for (const owner of instanceId ? [instanceId] : this.mountedOwners()) this.uncertainPinnedMembership.add(owner);
    }
    if (instanceId === undefined) {
      for (const id of this.mountedRefreshWindows.keys()) this.cancelMountedRefreshWindow(id);
      this.pendingProviderChecks.clear();
      this.globalGeneration += 1;
      for (const id of this.mountedOwners()) this.fenceOwner(id);
      for (const id of this.cache.keys()) this.expirePeerSnapshot(id);
      this.archivedCache.clear();
      this.provenArchived.clear();
      this.provenSettled.clear();
      this.refreshMountedPins();
      return;
    }
    this.expireOwner(instanceId, scope);
    // Fence stale reads immediately, including a response already on the
    // wire. Mount changes, reconnects and subscription repairs are explicit
    // invalidations and must never wait behind background row traffic.
    if (event) {
      // Row notices do not change demand. The accepted owner observation
      // below is responsible for any change to the subscribed closure.
      if (!this.hasMountedDemand(instanceId)) return;
      const window = this.mountedRefreshWindows.get(instanceId);
      if (window) {
        window.dirty = true;
        return;
      }
      const peer = this.navigationPeers().find(({ target }) => target.instanceId === instanceId);
      if (!peer) return;
      this.startMountedRefreshWindow(instanceId);
      this.refreshPeerSummariesInBackground(peer.target);
      return;
    }
    this.cancelMountedRefreshWindow(instanceId);
    this.refreshMountedPins(instanceId);
  }

  invalidateOwners(instanceIds: Iterable<string>): void {
    if (this.disposed) return;
    const ids = new Set<string>();
    for (const id of instanceIds) {
      if (id) ids.add(id);
    }
    if (ids.size === 0) return;
    for (const id of ids) {
      this.uncertainPinnedMembership.add(id);
      this.fenceOwner(id);
      this.expirePeerSnapshot(id);
      this.provenArchived.delete(id);
      this.provenSettled.delete(id);
      this.cancelMountedRefreshWindow(id);
    }
    for (const key of this.archivedCache.keys()) {
      const separator = key.indexOf(":");
      if (separator > 0 && ids.has(key.slice(0, separator))) {
        this.archivedCache.delete(key);
      }
    }
    const navigationPeers = this.navigationPeers();
    this.notifyPeerInterestChanged(
      new Map(navigationPeers.map((peer) => [peer.target.instanceId, peer])),
    );
    for (const peer of navigationPeers) {
      if (!ids.has(peer.target.instanceId)) continue;
      if (this.hasMountedDemand(peer.target.instanceId)) {
        this.refreshPeerSummariesInBackground(peer.target);
      }
    }
  }

  private expireOwner(instanceId: string, scope?: PinBatchScope): void {
    this.fenceOwner(instanceId, scope);
    this.expirePeerSnapshot(instanceId);
    this.provenArchived.delete(instanceId);
    this.provenSettled.delete(instanceId);
    for (const key of this.archivedCache.keys()) {
      if (key.startsWith(`${instanceId}:`)) {
        this.archivedCache.delete(key);
      }
    }
  }

  /** Without a scope, the fence makes every retained pin batch stale. */
  private fenceOwner(instanceId: string, scope?: PinBatchScope): void {
    this.pendingProviderChecks.delete(instanceId);
    const generation = (this.peerGenerations.get(instanceId) ?? 0) + 1;
    this.peerGenerations.set(instanceId, generation);
    // No record means no notice yet, so a batch read at any generation is current.
    const notices = (scope && this.batchNotices.get(instanceId))
      ?? { everyBatch: scope ? 0 : generation, threads: new Map(), worktrees: new Map() };
    if (scope) notices[scope.kind].set(scope.key, generation);
    this.batchNotices.set(instanceId, notices);
  }

  /**
   * Marks the batches that no notice since their last read can have changed.
   * The proof needs every notice, so it holds only while subscribed.
   */
  private markCurrentBatches(instanceId: string, state: PinnedNavigationReadState): void {
    const notices = this.batchNotices.get(instanceId);
    const noticedAt = (thread: NavigationThreadSummary) => Math.max(
      notices?.threads.get(buildThreadIdentityKey(thread.source, thread.id)) ?? 0,
      notices?.worktrees.get(navigationWorkingStatePath(thread) ?? "") ?? 0,
    );
    const subscribed = Boolean(this.options.hasNavigationSubscription?.(instanceId));
    for (const [batchKey, held] of state) {
      const seen = held.noticesSeen;
      const current = subscribed && seen !== undefined && seen >= (notices?.everyBatch ?? 0)
        && !held.threads.some((thread) => noticedAt(thread) > seen);
      state.set(batchKey, { ...held, current });
    }
  }

  private forgetMountedOwner(instanceId: string): void {
    // A read stays active through archive verification, even after its
    // snapshot left inFlight. A remount must receive its own observation.
    this.fenceOwner(instanceId);
    this.cancelMountedRefreshWindow(instanceId);
    if (!this.peerInterests.has(instanceId)) this.cache.delete(instanceId);
    this.pinnedReadStates.delete(instanceId);
    this.uncertainPinnedMembership.delete(instanceId);
    this.unpublishedPinnedRows.delete(instanceId);
    this.publishedPinnedRows.delete(instanceId);
  }

  private cancelMountedRefreshWindow(instanceId: string): void {
    this.clearTimer(this.mountedRefreshWindows.get(instanceId)?.timer);
    this.mountedRefreshWindows.delete(instanceId);
  }

  private startMountedRefreshWindow(instanceId: string): void {
    // Leading read, then one trailing read per interval under sustained load.
    // Never move the deadline when another notice arrives.
    const timer = this.scheduleTimer(() => {
      const window = this.mountedRefreshWindows.get(instanceId);
      if (!window || window.timer !== timer) return;
      this.mountedRefreshWindows.delete(instanceId);
      if (!window.dirty || this.disposed || !this.hasMountedDemand(instanceId)) return;
      const peer = this.navigationPeers().find(({ target }) => target.instanceId === instanceId);
      if (!peer) return;
      this.startMountedRefreshWindow(instanceId);
      this.refreshPeerSummariesInBackground(peer.target, window.retryBases);
    }, MOUNTED_REFRESH_INTERVAL_MS);
    timer.unref?.();
    this.mountedRefreshWindows.set(instanceId, { timer, dirty: false });
  }

  private refreshMountedPins(instanceId?: string): void {
    // Reapply demand on connection transitions too: pins may have been mounted while offline.
    this.notifyPeerInterestChanged();
    for (const peer of this.navigationPeers()) {
      if (instanceId && peer.target.instanceId !== instanceId) continue;
      if (this.hasMountedDemand(peer.target.instanceId)) this.refreshPeerSummariesInBackground(peer.target);
    }
  }

  private expirePeerSnapshot(instanceId: string): void {
    const snapshot = this.cache.get(instanceId);
    if (snapshot && this.hasMountedDemand(instanceId)) {
      // Retain the last owner observation while revalidating. Falling back to the
      // saved pin here would briefly disagree with the already-rendered owner row.
      snapshot.fetchedAt = Number.NEGATIVE_INFINITY;
      snapshot.allMountedRowsObserved = false;
    } else {
      this.cache.delete(instanceId);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.globalGeneration += 1;
    const hadPeerInterest = this.peerInterests.size > 0 || this.mountedOwners().length > 0;
    for (const interests of this.peerInterests.values()) {
      for (const interest of interests.values()) {
        this.clearTimer(interest.timer);
      }
    }
    this.peerInterests.clear();
    this.publishedMountCapabilities.clear();
    this.pinnedByInstanceId.clear();
    this.watchedByInstanceId.clear();
    for (const id of this.mountedRefreshWindows.keys()) this.cancelMountedRefreshWindow(id);
    this.clearTimer(this.watchedExpiryTimer);
    this.watchedExpiryTimer = undefined;
    for (const cancel of [...this.activeTimeoutCancels]) cancel();
    this.activeTimeoutCancels.clear();
    this.cache.clear();
    this.archivedCache.clear();
    this.refreshFailures.clear();
    this.pinnedReadStates.clear();
    this.batchNotices.clear();
    this.pendingProviderChecks.clear();
    this.uncertainPinnedMembership.clear();
    this.unpublishedPinnedRows.clear();
    this.publishedPinnedRows.clear();
    this.missingPinSignatures.clear();
    this.provenArchived.clear();
    this.provenSettled.clear();
    if (hadPeerInterest) {
      this.options.onPeerInterestChanged?.([]);
    }
  }

  async searchForJump(
    request: FederationJumpSearchRequest,
    onProgress?: (progress: FederationJumpSearchProgress) => void,
  ): Promise<FederationJumpSearchResponse> {
    if (this.disposed) {
      return { results: [] };
    }
    const query = request.query.trim();
    if (!query) {
      return { results: [] };
    }
    const limit = Math.max(
      1,
      Math.min(request.limit ?? DEFAULT_JUMP_SEARCH_LIMIT, MAX_JUMP_SEARCH_LIMIT),
    );
    const peers = this.navigationPeers();
    const groups = new Map<string, NavigationThreadSummary[]>();
    let completedPeerCount = 0;

    const publishProgress = (): FederationJumpSearchResponse => {
      const response = {
        results: rankUniqueThreadJumpMatches(
          [...groups.values()].flat(),
          query,
          limit,
        ),
      };
      onProgress?.({
        ...response,
        completedPeerCount,
        totalPeerCount: peers.length,
        complete: completedPeerCount === peers.length,
      });
      return response;
    };

    if (peers.length === 0) {
      return publishProgress();
    }

    const concurrency = Math.min(JUMP_SEARCH_PEER_CONCURRENCY, peers.length);
    const searches = new IterableMapper(
      peers,
      async (peer) => {
        try {
          return {
            instanceId: peer.target.instanceId,
            results: await this.searchPeerForJump(peer.target, { query, limit }),
          };
        } catch {
          // ⌘K is a jump surface, not a diagnostics surface: a slow or
          // failing peer contributes nothing rather than an error row.
          return {
            instanceId: peer.target.instanceId,
            results: [],
          };
        }
      },
      {
        concurrency,
        maxUnread: concurrency,
      },
    );

    let response: FederationJumpSearchResponse = { results: [] };
    for await (const group of searches) {
      if (this.disposed) {
        return { results: [] };
      }
      groups.set(group.instanceId, group.results);
      completedPeerCount += 1;
      response = publishProgress();
    }
    return this.disposed ? { results: [] } : response;
  }

  /**
   * Record what a peer calls its threads, from any snapshot that reached this
   * instance. Called from every path that fetches a peer snapshot — this
   * cache's own fetch, and the federation-window navigation read, which does
   * NOT go through this cache and is where a viewer sees most remote threads.
   *
   * Merged, never replaced: a backend- or filter-scoped snapshot carries only
   * part of a peer's threads, and forgetting a name because the latest
   * snapshot was narrower would send a row back to its raw thread id.
   *
   * Only the queried owner's rows establish its names. A relayed child is
   * neither that owner's identity nor a fresh observation from the child's
   * owner: this request's sequence cannot order a relay against owner reads.
   * Unstamped legacy rows are native to the queried peer.
   *
   * Only names are kept, not summaries — this exists so a display string is
   * always in hand, and holding whole rows for every thread ever seen on
   * every peer would be a real memory cost for no extra answer. Rows whose
   * title IS the thread id are skipped: recording one would overwrite a real
   * name with nothing.
   */
  rememberThreadNames(
    instanceId: string,
    threads: readonly NavigationThreadSummary[],
    observationSequence: number,
  ): void {
    for (const thread of threads) {
      if (!isThreadOwnedByPeer(thread, instanceId)) {
        continue;
      }
      // A fallback or blank title is not news, and observing one anyway leaves
      // an entry behind: the store rejects the value but still creates the
      // record. A peer exposing thousands of unnamed threads would cost
      // per-thread bookkeeping, retained for the life of the process, holding
      // nothing any read can answer from.
      const title = thread.title?.trim();
      if (!title || thread.titleSource === "fallback" || title === thread.id) {
        continue;
      }
      this.threadNames.observe({
        identity: {
          backend: thread.source,
          instanceId,
          threadId: thread.id,
        },
        observationSequence,
        source: "remote-navigation",
        ...(thread.title !== undefined ? { title: thread.title } : {}),
        ...(thread.titleSource ? { titleSource: thread.titleSource } : {}),
      });
    }
  }

  /**
   * Take the sequence a peer snapshot's names will be recorded at, BEFORE the
   * fetch starts.
   *
   * Two refreshes for one peer can be in flight at once and can complete out of
   * order. Without this, the older snapshot's rows would land last and revert a
   * rename the operator has already seen — the remote half of the regression
   * the information store exists to prevent.
   */
  reserveThreadNameObservation(): number {
    return this.threadNames.reserveObservationSequence();
  }

  /** Drop a peer's names when it unmounts and can no longer be asked. */
  forgetInstanceThreadNames(instanceId: string): void {
    this.threadNames.forgetInstance(instanceId);
  }

  /**
   * What a peer calls one of its threads, out of names ALREADY seen. Never
   * contacts the peer, never refetches on a lapsed TTL, never registers peer
   * interest — it is a map read, and it is safe on any path that must not
   * wait.
   *
   * This is the middle tier of thread-name resolution:
   *
   * 1. Local only — this instance's thread list. Correct only when the caller
   *    knows every thread it can see is its own.
   * 2. Local + cached remote (this method) — the right default. A remote
   *    thread already named by an owner snapshot needs no peer round trip
   *    for its display name.
   * 3. Local + live remote (`threadFromPeer`) — for callers that genuinely
   *    need current data and can afford to wait on a peer.
   *
   * Deliberately survives TTL lapse, peer disconnect, and `invalidate`: a
   * name one navigation refresh out of date beats the raw thread id, and
   * every alternative costs the round trip tier 2 exists to avoid.
   */
  cachedThreadNameFromPeer(params: {
    target: FederationRemoteTarget;
    backend: NavigationThreadSummary["source"];
    threadId: string;
  }): RemoteThreadName | undefined {
    const info = this.threadNames.get({
      backend: params.backend,
      instanceId: params.target.instanceId,
      threadId: params.threadId,
    });
    if (!info?.title) {
      return undefined;
    }
    // titleSource is absent whenever the peer row omitted it — the field is a
    // compile-time contract and the payload is another instance's JSON, so an
    // older peer legitimately sends a real title without one. Requiring it
    // here would answer `undefined` for a name this store holds, and the quit
    // dialog would show the raw thread id instead.
    return { title: info.title, titleSource: info.titleSource };
  }

  /**
   * Read-only view of all remote navigation thread summaries currently cached
   * in memory across peers (zero peer RPCs, zero SQLite writes). Each row is
   * stamped with the peer's current connection status and label; disconnected
   * peers never report active turns.
   */
  cachedRemoteThreads(): NavigationThreadSummary[] {
    const result: NavigationThreadSummary[] = [];
    for (const [instanceId, entry] of this.cache) {
      const current = this.options.peerStatus(instanceId);
      const connected = current.status === "connected";
      for (const thread of entry.threads) {
        if (!isThreadOwnedByPeer(thread, instanceId)) continue;
        if (!connected) {
          result.push(this.heldOfflineThread(thread, instanceId));
          continue;
        }
        if (thread.federation) {
          result.push({
            ...thread,
            federation: {
              ...thread.federation,
              instanceLabel: current.label ?? thread.federation.instanceLabel,
              peerStatus: "connected",
            },
          });
        } else {
          result.push(thread);
        }
      }
    }
    return result;
  }

  /**
   * A single thread from a connected peer's snapshot, fetching when the cache
   * has lapsed; undefined when the peer is unreachable or the thread is absent
   * (e.g. archived). Tier 3 — it can wait on the peer. Callers that only need
   * a name should use `cachedThreadNameFromPeer`.
   */
  async threadFromPeer(params: {
    target: FederationRemoteTarget;
    backend: NavigationThreadSummary["source"];
    threadId: string;
  }): Promise<NavigationThreadSummary | undefined> {
    const connected = this.navigationPeers().some(
      (peer) => peer.target.instanceId === params.target.instanceId,
    );
    if (!connected) {
      return undefined;
    }
    try {
      const selection = threadSelection([params]);
      const threads = await this.threadsForPeer(
        params.target,
        selection,
        `thread:${selectionKey(selection)}`,
      );
      return threads.find(
        (thread) =>
          isThreadOwnedByPeer(thread, params.target.instanceId)
          && thread.source === params.backend && thread.id === params.threadId,
      );
    } catch {
      return undefined;
    }
  }

  async resolvePinnedThreads(pins: readonly RemoteThreadPin[]): Promise<ResolvedRemotePins> {
    return this.readPinnedThreads(pins);
  }

  /**
   * Never awaits a peer: navigation-refresh latency must stay independent
   * of peer responsiveness (a connected-but-slow owner used to stall every
   * snapshot merge by up to the per-peer timeout). Serves the cached
   * snapshot — stale or fresh — immediately, kicks a background refetch
   * on owner invalidation or new pin demand, and reports fresh data via
   * `onPinnedSummariesRefreshed`. Protocol-2 mounted pins keep navigation
   * subscriptions for their lifetime; local rebuilds must not poll healthy
   * owners after a TTL. Legacy snapshots still use TTL revalidation.
   *
   * Archive detection rides the same background pass: proving a pin
   * archived needs a fresh snapshot AND an owner lookup, so it cannot
   * happen inline without reintroducing the stall. Proofs land in
   * `provenArchived` and are reported by the next resolve — which the
   * refresh event triggers immediately.
   */
  readPinnedThreads(
    pins: readonly RemoteThreadPin[],
  ): ResolvedRemotePins {
    if (this.disposed) {
      return { threads: [], refreshed: [], archived: [] };
    }
    const threads: NavigationThreadSummary[] = [];
    const refreshed: ResolvedRemotePins["refreshed"] = [];
    const archived: ResolvedRemotePins["archived"] = [];
    const settled: RemoteThreadPin["ref"][] = [];
    const connectedByInstanceId = new Map(
      this.navigationPeers().map((peer) => [peer.target.instanceId, peer]),
    );
    const pinsByInstanceId = new Map<string, RemoteThreadPin[]>();
    for (const pin of pins) {
      if (pin.ref.target.scope !== "remote") {
        continue;
      }
      const group = pinsByInstanceId.get(pin.ref.target.instanceId) ?? [];
      group.push(pin);
      pinsByInstanceId.set(pin.ref.target.instanceId, group);
    }
    // Fence membership changes and remounts, including pending reads from the
    // old mount. Install the new demand before starting the replacement read.
    const previousDemand = new Map([...new Set([...this.pinnedByInstanceId.keys(), ...pinsByInstanceId.keys()])]
      .map((owner) => [owner, this.mountedSelectionKey(owner)]));
    const previousMountedKeysByOwner = new Map([...previousDemand.keys()].map((owner) => [
      owner,
      new Set(this.mountedRefs(owner).map((ref) => buildThreadIdentityKey(ref.backend, ref.threadId))),
    ]));
    const previousTokens = new Map([...this.pinnedByInstanceId.values()].flatMap((group) =>
      group.map((pin) => [federatedThreadIdentityKey(pin.ref), pin.mountToken] as const)));
    const changedMounts = new Set<string>();
    for (const [owner, group] of pinsByInstanceId) {
      if (group.some((pin) => {
        const key = federatedThreadIdentityKey(pin.ref);
        return previousTokens.has(key) && previousTokens.get(key) !== pin.mountToken;
      })) changedMounts.add(owner);
    }
    // Retain identities only; persisted payloads must not become another long-lived detail cache.
    this.pinnedByInstanceId = new Map([...pinsByInstanceId].map(([owner, group]) => [
      owner,
      group.map(({ summary: _summary, ...pin }) => pin),
    ]));
    const changedOwners: string[] = [];
    let demandChanged = false;
    for (const [owner, previous] of previousDemand) {
      if (!this.hasMountedDemand(owner)) {
        this.forgetMountedOwner(owner);
        demandChanged = true;
        continue;
      }
      const nextSelectionKey = this.mountedSelectionKey(owner);
      demandChanged ||= previous !== nextSelectionKey || changedMounts.has(owner);
      const needsChange = previous
        ? changedMounts.has(owner) || previous !== nextSelectionKey
        : Boolean(this.cache.get(owner)?.descendants || this.inFlight.get(owner)?.descendants);
      if (!needsChange) continue;
      // When demand strictly shrinks (only removals, no additions or remounts)
      // and the cached snapshot held only directly mounted roots (no unmounted
      // descendants), prune the removed roots in place without firing a
      // redundant federation RPC or wiping sibling proofs. A removed root with
      // a parent can still belong to another root's group, so ask the owner.
      const previousKeys = previousMountedKeysByOwner.get(owner);
      const currentRefs = this.mountedRefs(owner);
      const currentKeys = new Set(currentRefs.map((ref) => buildThreadIdentityKey(ref.backend, ref.threadId)));
      const cached = this.cache.get(owner);
      if (cached) this.noticeMembership.delete(cached);
      const strictlyShrank = Boolean(previous) && !changedMounts.has(owner) && Boolean(previousKeys)
        && [...currentKeys].every((key) => previousKeys!.has(key));
      const flatCachedSnapshot = Boolean(
        cached
        && cached.fetchedAt !== Number.NEGATIVE_INFINITY
        && !this.inFlight.has(owner)
        && !cached.retainedMissingMounts?.length
        && cached.threads.every((thread) => {
          const key = buildThreadIdentityKey(thread.source, thread.id);
          return isThreadOwnedByPeer(thread, owner) && previousKeys!.has(key) && (currentKeys.has(key) || !thread.parentThreadId);
        }),
      );
      if (strictlyShrank && flatCachedSnapshot && cached) {
        const currentPinKeys = new Set(
          (this.pinnedByInstanceId.get(owner) ?? []).map((pin) =>
            buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId),
          ),
        );
        cached.threads = cached.threads.filter((thread) =>
          currentKeys.has(buildThreadIdentityKey(thread.source, thread.id)));
        cached.missingPinnedRoots = cached.missingPinnedRoots?.filter((key) => currentPinKeys.has(key));
        if (!cached.missingPinnedRoots?.length) cached.unprovenMemberKeys = undefined;
        if (cached.mountTokens) {
          const prunedMountTokens = new Map<string, string | undefined>();
          for (const [key, token] of cached.mountTokens) {
            if (currentPinKeys.has(key)) prunedMountTokens.set(key, token);
          }
          cached.mountTokens = prunedMountTokens;
        }
        for (const map of [this.provenArchived, this.provenSettled]) {
          const proofs = map.get(owner);
          if (!proofs) continue;
          for (const key of [...proofs.keys()]) {
            if (!currentPinKeys.has(key)) proofs.delete(key);
          }
          if (!proofs.size) map.delete(owner);
        }
        if (cached.selection.kind === "threads") {
          cached.selection = threadSelection(currentRefs);
        }
        this.pinnedReadStates.delete(owner);
        this.publishedPinnedRows.delete(owner);
        continue;
      }
      changedOwners.push(owner);
    }
    for (const map of [this.provenArchived, this.provenSettled]) {
      for (const [owner, proofs] of [...map]) {
        const ownerPins = pinsByInstanceId.get(owner);
        if (!ownerPins) {
          map.delete(owner);
          continue;
        }
        const ownerPinKeys = new Set(
          ownerPins.map((pin) => buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId)),
        );
        for (const key of [...proofs.keys()]) {
          if (!ownerPinKeys.has(key)) proofs.delete(key);
        }
        if (!proofs.size) map.delete(owner);
      }
    }
    for (const owner of this.missingPinSignatures.keys()) {
      if (!pinsByInstanceId.has(owner)) this.missingPinSignatures.delete(owner);
    }
    for (const owner of [...this.cache.keys()]) {
      if (!this.hasMountedDemand(owner) && !this.peerInterests.has(owner)) {
        this.cache.delete(owner);
      }
    }
    // Install all fences before publishing the new demand. One pin list
    // can widen many owners, including owners now retained only by watches.
    for (const owner of changedOwners) {
      this.uncertainPinnedMembership.add(owner);
      this.expireOwner(owner);
      this.cancelMountedRefreshWindow(owner);
    }
    if (demandChanged) this.notifyPeerInterestChanged(connectedByInstanceId);
    else this.reconcileMountedSubscriptions(connectedByInstanceId);
    for (const owner of changedOwners) {
      const peer = connectedByInstanceId.get(owner);
      if (peer) this.refreshPeerSummariesInBackground(peer.target);
    }
    // These sets span owners; per-owner archive and subscription keys do not.
    const directPinKeys = new Set(
      pins.map((pin) => federatedThreadIdentityKey(pin.ref)),
    );
    const selectedKeys = new Set<string>();

    for (const [instanceId, group] of pinsByInstanceId) {
      const peer = connectedByInstanceId.get(instanceId);
      const satisfies = peer && this.revalidateMountedSnapshot(peer, group.map((pin) => pin.ref));
      const cached = this.cache.get(instanceId);
      // Widened demand and a reconnect keep the last verified intersection.
      // Missing coverage for a new mount says nothing about the existing ones.
      const cachedSnapshot = satisfies || cached?.descendants ? cached : undefined;
      const served = cachedSnapshot?.threads;
      const retained = cachedSnapshot?.retainedMissingMounts;
      const snapshotExpired = !satisfies || cachedSnapshot?.fetchedAt === Number.NEGATIVE_INFINITY;
      const fetchFailed = Boolean(peer && this.refreshFailures.has(instanceId));
      const servedByKey = new Map(
        (served ?? []).filter((thread) => isThreadOwnedByPeer(thread, instanceId)).map((thread) => [
          buildThreadIdentityKey(thread.source, thread.id),
          thread,
        ]),
      );
      const proofs = this.provenArchived.get(instanceId);
      const retainedByKey = new Map((retained ?? []).filter((thread) => isThreadOwnedByPeer(thread, instanceId))
        .map((thread) => [buildThreadIdentityKey(thread.source, thread.id), thread]));
      const settledProofs = this.provenSettled.get(instanceId);
      const pinnedParentKeys = new Set<string>();
      for (const pin of group) {
        const pinKey = federatedThreadIdentityKey(pin.ref);
        const threadKey = buildThreadIdentityKey(
          pin.ref.backend,
          pin.ref.threadId,
        );
        if (settledProofs?.has(threadKey) && settledProofs.get(threadKey) === pin.mountToken) {
          settled.push(pin.ref);
          continue;
        }
        const isNewOrRemounted = !previousTokens.has(pinKey) || previousTokens.get(pinKey) !== pin.mountToken;
        const observedThread = servedByKey.get(threadKey);
        if (!observedThread && proofs?.has(threadKey) && proofs.get(threadKey) === pin.mountToken) {
          archived.push(pin.ref);
          continue;
        }
        const sameObservedMount = cachedSnapshot?.mountTokens?.has(threadKey)
          && cachedSnapshot.mountTokens.get(threadKey) === pin.mountToken;
        const heldMount = sameObservedMount || (!cachedSnapshot?.descendants && !isNewOrRemounted);
        const servedThread = observedThread ?? (sameObservedMount && !isNewOrRemounted ? retainedByKey.get(threadKey) : undefined);
        if (servedThread && !(snapshotExpired && (!heldMount || isNewOrRemounted || servedThread.settledAt !== undefined))) {
          pinnedParentKeys.add(threadKey);
          if (!selectedKeys.has(pinKey)) {
            selectedKeys.add(pinKey);
            threads.push(
              !peer ? this.heldOfflineThread(servedThread, instanceId) : fetchFailed ? this.dimDegraded(servedThread) : servedThread,
            );
          }
          if (observedThread && !fetchFailed && !snapshotExpired) {
            refreshed.push({
              ref: pin.ref,
              summary: servedThread,
              instanceLabel:
                servedThread.federation?.instanceLabel ?? pin.instanceLabel,
            });
          }
          continue;
        }
        if (proofs?.has(threadKey) && proofs.get(threadKey) === pin.mountToken) {
          archived.push(pin.ref);
          continue;
        }
        if (!snapshotExpired || heldMount) pinnedParentKeys.add(threadKey);
        if (!selectedKeys.has(pinKey)) {
          threads.push(this.fallbackThread(pin, fetchFailed));
          selectedKeys.add(pinKey);
        }
      }

      // A mounted remote parent may itself have mounted a child from another
      // instance. Carry direct children with the pinned parent so a third
      // viewer sees the same nested tree instead of an orphaned parent row.
      // The child's existing federation stamp identifies its true owner and
      // is preserved by DesktopFederationRuntime when snapshots relay.
      for (const candidate of retained ? [...served ?? [], ...retained] : served ?? []) {
        const candidateFederation = candidate.federation;
        const candidateOwner = candidateFederation?.ref.target;
        if (
          !candidateFederation
          || candidateOwner?.scope !== "remote"
          || candidateOwner.instanceId === instanceId
        ) {
          continue;
        }
        const parentThreadId = candidate.parentThreadId?.trim();
        if (!parentThreadId) {
          continue;
        }
        if (
          candidate.parentThreadInstanceId
          && candidate.parentThreadInstanceId !== instanceId
        ) {
          continue;
        }
        const parentKey = buildThreadIdentityKey(
          candidate.parentThreadBackend ?? candidate.source,
          parentThreadId,
        );
        const candidateKey = federatedThreadIdentityKey(candidateFederation.ref);
        if (
          !pinnedParentKeys.has(parentKey)
          || directPinKeys.has(candidateKey)
          || selectedKeys.has(candidateKey)
        ) {
          continue;
        }
        selectedKeys.add(candidateKey);
        const derivedCandidate = {
          ...candidate,
          federation: {
            ...candidateFederation,
            derivedFromMountedParent: true,
          },
        };
        threads.push(
          !peer ? this.heldOfflineThread(derivedCandidate, candidateOwner.instanceId)
            : fetchFailed ? this.dimDegraded(derivedCandidate) : derivedCandidate,
        );
      }
    }
    return {
      threads, refreshed, archived,
      ...(settled.length ? { settled } : {}),
      ...(archived.length || settled.length ? {
        acknowledgeArchiveDeletion: (mount) => this.acknowledgeArchiveDeletion(mount),
        acknowledgeArchiveDeletions: (mounts) => this.acknowledgeArchiveDeletions(mounts),
      } : {}),
    };
  }

  /**
   * Rows for peer threads a viewer lists without pinning them: the other
   * instances' threads in the Drafts lens. Like `resolvePinnedThreads`, this
   * never awaits a peer. Each identity joins its owner's mounted demand, so
   * the pinned background pass reads it, the owner subscription covers it,
   * and `onPinnedSummariesRefreshed` asks the viewer to read again once its
   * row lands.
   *
   * Serves only rows this cache holds: live rows, dimmed rows for a connected
   * owner whose refresh failed, and the last observed rows for an owner that
   * is not connected, stamped with its status. An identity never observed is
   * left out rather than shown as a bare thread id. Same-owner ancestors join
   * the demand as their children's rows reveal them, so an exact query with
   * ancestry can place a draft under its parent.
   *
   * A watch lapses `watchTtlMs` after the last read that named it.
   * `cacheOnly` serves retained rows without adding or extending demand.
   */
  resolveWatchedThreads(
    refs: readonly FederatedThreadRef[],
    options: { cacheOnly?: boolean } = {},
  ): NavigationThreadSummary[] {
    if (this.disposed) return [];
    const now = this.now();
    const expiresAt = now + (this.options.watchTtlMs ?? WATCHED_THREAD_TTL_MS);
    const keysByInstanceId = new Map<string, Set<string>>();
    for (const ref of refs) {
      if (ref.target.scope !== "remote") continue;
      const keys = keysByInstanceId.get(ref.target.instanceId) ?? new Set<string>();
      keys.add(buildThreadIdentityKey(ref.backend, ref.threadId));
      keysByInstanceId.set(ref.target.instanceId, keys);
    }
    const connectedByInstanceId = new Map(
      this.navigationPeers().map((peer) => [peer.target.instanceId, peer]),
    );
    if (!options.cacheOnly) this.reconcileMountedSubscriptions(connectedByInstanceId);
    const threads: NavigationThreadSummary[] = [];
    for (const [instanceId, keys] of keysByInstanceId) {
      const previous = this.mountedSelectionKey(instanceId);
      const watches = this.watchedByInstanceId.get(instanceId) ?? new Map();
      // A relayed row another instance owns can share a thread id. Only this
      // owner's rows answer for its identities.
      const rows = new Map((this.cache.get(instanceId)?.threads ?? []).flatMap((thread) => {
        const owner = thread.federation?.ref.target;
        return owner && (owner.scope !== "remote" || owner.instanceId !== instanceId) ? []
          : [[buildThreadIdentityKey(thread.source, thread.id), thread] as const];
      }));
      // Walk each row's same-owner parent into the demand. A parent that has
      // no row yet arrives with the next owner read and continues the walk.
      const queue = [...keys];
      for (let index = 0; index < queue.length; index += 1) {
        const key = queue[index]!;
        const ref = parseThreadIdentityKey(key);
        if (ref && !options.cacheOnly) {
          watches.set(key, {
            ref: { backend: ref.backend, target: { scope: "remote", instanceId }, threadId: ref.threadId },
            expiresAt,
          });
        }
        const row = rows.get(key);
        const parentThreadId = row?.parentThreadId?.trim();
        if (!row || !parentThreadId
          || (row.parentThreadInstanceId && row.parentThreadInstanceId !== instanceId)) continue;
        const parentKey = buildThreadIdentityKey(row.parentThreadBackend ?? row.source, parentThreadId);
        if (keys.has(parentKey)) continue;
        keys.add(parentKey);
        queue.push(parentKey);
      }
      if (!options.cacheOnly && watches.size) this.watchedByInstanceId.set(instanceId, watches);
      if (!options.cacheOnly && previous !== this.mountedSelectionKey(instanceId)) {
        // Wider demand fences the narrower read and starts one for all of it.
        this.invalidate(instanceId);
      }
      const peer = connectedByInstanceId.get(instanceId);
      if (peer && !options.cacheOnly) {
        this.revalidateMountedSnapshot(peer, this.mountedRefs(instanceId));
      }
      const failed = this.refreshFailures.has(instanceId);
      for (const key of keys) {
        const row = rows.get(key);
        if (!row) continue;
        threads.push(!peer ? this.heldOfflineThread(row, instanceId)
          : failed ? this.dimDegraded(row) : row);
      }
    }
    if (!options.cacheOnly) this.scheduleWatchedExpiry();
    return threads;
  }

  /**
   * Stop listing an instance's watched threads, as a revocation stops its
   * pins. Its retained snapshot then lapses like any unmounted owner's.
   */
  forgetWatchedThreads(instanceId: string): void {
    if (this.disposed) return;
    const previous = this.mountedSelectionKey(instanceId);
    if (!this.watchedByInstanceId.delete(instanceId)) return;
    const snapshot = this.cache.get(instanceId);
    if (snapshot) this.noticeMembership.delete(snapshot);
    if (!this.hasMountedDemand(instanceId)) {
      this.forgetMountedOwner(instanceId);
    } else if (previous !== this.mountedSelectionKey(instanceId)) {
      this.invalidate(instanceId);
    }
    this.notifyPeerInterestChanged();
    this.scheduleWatchedExpiry();
  }

  /**
   * Whether the held owner snapshot covers `refs`. Kicks a background refresh
   * when it does not, or when it is fenced or past its TTL without an owner
   * subscription. Never awaits the peer.
   */
  private revalidateMountedSnapshot(
    peer: RemoteThreadSummaryPeer,
    refs: ReadonlyArray<Pick<RemoteThreadPin["ref"], "backend" | "threadId">>,
  ): boolean {
    const { target } = peer;
    const instanceId = target.instanceId;
    const now = this.now();
    const ttlMs = this.options.ttlMs ?? REMOTE_SNAPSHOT_TTL_MS;
    const cached = this.cache.get(instanceId);
    const requestedSelection = this.options.fetchPinnedSnapshot
      ? threadSelection(refs) : { kind: "all" } as const;
    const cacheSatisfies = cached
      && (cached.selection.kind === "all" || cached.descendants)
      && selectionIncludes(cached.selection, requestedSelection);
    if (
      !cacheSatisfies
      || (cached && (cached.fetchedAt === Number.NEGATIVE_INFINITY
        || ((!cached.descendants || !this.options.hasNavigationSubscription?.(instanceId, peer))
          && (now < cached.fetchedAt || now - cached.fetchedAt >= ttlMs))))
    ) {
      this.refreshPeerSummariesInBackground(target);
    }
    return Boolean(cacheSatisfies);
  }

  /**
   * The last observed row of an owner that cannot be read now. It stays
   * listed, dimmed by the owner's status, and claims no live turn.
   */
  private heldOfflineThread(
    thread: NavigationThreadSummary,
    instanceId: string,
  ): NavigationThreadSummary {
    if (!thread.federation) {
      return thread;
    }
    const current = this.options.peerStatus(instanceId);
    return {
      ...thread,
      threadStatus: thread.threadStatus === "active" ? undefined : thread.threadStatus,
      federation: {
        ...thread.federation,
        instanceLabel: current.label ?? thread.federation.instanceLabel,
        // Connected without navigation still cannot refresh this row.
        peerStatus: current.status === "connected" ? "degraded" : current.status ?? "disconnected",
        // The peer's live grants and icon, as a pin's fallback row carries.
        capabilities: current.capabilities ?? [],
        celestialIcon: current.celestialIcon,
      },
    };
  }

  private scheduleWatchedExpiry(): void {
    this.clearTimer(this.watchedExpiryTimer);
    this.watchedExpiryTimer = undefined;
    if (this.disposed) return;
    const now = this.now();
    const watchTtlMs = this.options.watchTtlMs ?? WATCHED_THREAD_TTL_MS;
    let next = Number.POSITIVE_INFINITY;
    for (const watches of this.watchedByInstanceId.values()) {
      for (const watch of watches.values()) {
        // Re-anchor across backward wall-clock jumps so watches never linger past watchTtlMs.
        if (watch.expiresAt > now + watchTtlMs) {
          watch.expiresAt = now + watchTtlMs;
        }
        next = Math.min(next, watch.expiresAt);
      }
    }
    if (next === Number.POSITIVE_INFINITY) return;
    const timer = this.scheduleTimer(() => {
      if (this.watchedExpiryTimer === timer) this.expireWatchedThreads();
    }, Math.max(0, next - now));
    timer.unref?.();
    this.watchedExpiryTimer = timer;
  }

  private expireWatchedThreads(): void {
    if (this.disposed) return;
    const now = this.now();
    for (const [instanceId, watches] of [...this.watchedByInstanceId]) {
      const previous = this.mountedSelectionKey(instanceId);
      for (const [key, watch] of [...watches]) {
        if (watch.expiresAt <= now) watches.delete(key);
      }
      if (!watches.size) this.watchedByInstanceId.delete(instanceId);
      if (previous === this.mountedSelectionKey(instanceId)) continue;
      if (this.hasMountedDemand(instanceId)) {
        // Read the narrower demand so membership filtering stays exact.
        this.invalidate(instanceId);
      } else {
        this.forgetMountedOwner(instanceId);
      }
    }
    this.notifyPeerInterestChanged();
    this.scheduleWatchedExpiry();
  }

  private acknowledgeArchiveDeletion(mount: { ref: RemoteThreadPin["ref"]; mountToken: string }): void {
    this.acknowledgeArchiveDeletions([mount]);
  }

  private acknowledgeArchiveDeletions(
    mounts: ReadonlyArray<{ ref: RemoteThreadPin["ref"]; mountToken: string }>,
  ): void {
    if (this.disposed || !mounts.length) return;
    const removedRefs: RemoteThreadPin["ref"][] = [];
    for (const { ref, mountToken } of mounts) {
      if (ref.target.scope !== "remote") continue;
      const { instanceId } = ref.target;
      const key = buildThreadIdentityKey(ref.backend, ref.threadId);
      let cleared = false;
      for (const map of [this.provenArchived, this.provenSettled]) {
        const proofs = map.get(instanceId);
        if (proofs?.get(key) === mountToken) {
          proofs.delete(key);
          cleared = true;
          if (!proofs.size) map.delete(instanceId);
        }
      }
      if (cleared) {
        const cached = this.cache.get(instanceId);
        if (cached) {
          this.noticeMembership.delete(cached);
          // A settled child can still belong to another root's group. Keep its
          // row, so removing its pin asks the owner instead of pruning it.
          cached.threads = cached.threads.filter((thread) => thread.parentThreadId
            || !(isThreadOwnedByPeer(thread, instanceId) && buildThreadIdentityKey(thread.source, thread.id) === key));
        }
      }
      removedRefs.push(ref);
    }
    if (!removedRefs.length) return;
    if (this.options.onArchivedMountsRemoved) {
      this.options.onArchivedMountsRemoved(removedRefs);
    } else {
      for (const ref of removedRefs) this.options.onArchivedMountRemoved?.(ref);
    }
  }

  /**
   * Kick a stale-snapshot refetch without blocking the caller, then prove
   * which of this peer's pins are archived rather than merely missing.
   * Completion fires `onPinnedSummariesRefreshed` only when a re-merge
   * would serve something different — fresh rows differing from the served
   * ones, archive proofs to act on, a failing peer recovering, or a first
   * failure (rows must dim). A repeat failure stays silent: firing on every
   * failed attempt would loop (event → re-merge → another kick → another
   * failure → event).
   */
  private refreshPeerSummariesInBackground(
    target: FederationRemoteTarget,
    retryBases?: PinnedNavigationReadState,
  ): void {
    if (this.disposed) return;
    const instanceId = target.instanceId;
    // Keep one complete refresh (including archive proof) per owner. A newer
    // invalidation fences its result and is consumed by one follow-up below.
    if (this.pinnedRefreshes.has(instanceId)) return;
    // Both a synchronous viewer read of expired rows and the finally block
    // of a fenced refresh must join the trailing read. Preserve only complete
    // wire bases for revalidation, never publish the fenced rows.
    const window = this.mountedRefreshWindows.get(instanceId);
    if (window?.dirty) {
      if (retryBases) window.retryBases = retryBases;
      return;
    }
    const now = this.now();
    const ttlMs = this.options.ttlMs ?? REMOTE_SNAPSHOT_TTL_MS;
    const retryAt = this.pendingProviderChecks.get(instanceId);
    if (retryAt !== undefined) {
      if (retryAt > now + ttlMs) {
        // Re-anchor across backward wall-clock jumps so retries never stall past ttlMs.
        this.pendingProviderChecks.set(instanceId, now + ttlMs);
        return;
      }
      if (retryAt > now) return;
    }
    this.pendingProviderChecks.delete(instanceId);
    this.pinnedRefreshes.add(instanceId);
    const generation = this.generationFor(instanceId);
    const cached = this.cache.get(instanceId);
    if (cached) cached.allMountedRowsObserved = false;
    const previous = cached?.retainedMissingMounts ? [...cached.threads, ...cached.retainedMissingMounts] : cached?.threads;
    const failedBefore = this.refreshFailures.has(instanceId);
    // Watched threads ride the same read. Only pins are proved archived:
    // a watched thread the owner no longer lists simply leaves the lens.
    const pins = this.pinnedByInstanceId.get(instanceId) ?? [];
    const refs = this.mountedRefs(instanceId);
    // Stage wire bases separately from the accepted rows and membership proofs.
    // The collection client matches exact root batches and replaces this map
    // only after all pages have been validated.
    const pinState = this.options.fetchPinnedSnapshot
      ? new Map(retryBases ?? this.pinnedReadStates.get(instanceId)) : undefined;
    let completedBases: PinnedNavigationReadState | undefined;
    this.threadsForPeer(
      target,
      this.options.fetchPinnedSnapshot ? threadSelection(refs) : { kind: "all" },
      "pins",
      undefined,
      pinState,
    ).then(
      async (threads) => {
        completedBases = pinState;
        if (this.disposed || generation !== this.generationFor(instanceId) || !this.hasMountedDemand(instanceId)) return;
        this.refreshFailures.delete(instanceId);
        const provedArchived = await this.proveArchivedPins(
          target,
          pins,
          threads,
        );
        if (this.disposed || generation !== this.generationFor(instanceId) || !this.hasMountedDemand(instanceId)) return;
        const provedSettled = this.recordSettledPins(target.instanceId, pins, threads);
        const unpublished = this.unpublishedPinnedRows.delete(instanceId);
        const returned = new Set(threads.filter((thread) => isThreadOwnedByPeer(thread, instanceId))
          .map((thread) => buildThreadIdentityKey(thread.source, thread.id)));
        const accepted = this.cache.get(instanceId);
        if (accepted?.descendants && accepted.threads === threads) {
          accepted.allMountedRowsObserved = refs.every((ref) => returned.has(buildThreadIdentityKey(ref.backend, ref.threadId)));
        }
        const displayed = accepted?.retainedMissingMounts ? [...threads, ...accepted.retainedMissingMounts] : threads;
        // An exact lookup can retain the snapshot across a full unmount.
        // The new mount still needs its first verified publication, even if
        // it returns the same rows as the previous, fenced archive check.
        const changed = unpublished || (accepted?.descendants && !this.publishedPinnedRows.has(instanceId))
          || previous === undefined || JSON.stringify(previous) !== JSON.stringify(displayed);
        const missing = pins.map((pin) => buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId))
          .filter((key) => !returned.has(key) && !this.provenArchived.get(instanceId)?.has(key)).sort();
        const missingSignature = JSON.stringify(missing);
        if (this.missingPinSignatures.get(instanceId) !== missingSignature) {
          this.missingPinSignatures.set(instanceId, missingSignature);
          if (missing.length) this.options.onPinnedRefreshProblem?.({ instanceId, requestedCount: pins.length,
            missingCount: missing.length, threadKeys: missing.slice(0, 10).map((key) => key.slice(0, 200)) });
        }
        if (failedBefore || changed || provedArchived || provedSettled) {
          this.publishPinnedSummaries(instanceId, displayed, failedBefore || provedArchived || provedSettled);
        }
      },
      (error: unknown) => {
        // A failed read, including one the owner answered as incomplete, leaves
        // no batch proven. The next attempt asks the owner for all of them.
        for (const held of this.pinnedReadStates.get(instanceId)?.values() ?? []) held.noticesSeen = undefined;
        if (this.disposed || generation !== this.generationFor(instanceId) || !this.hasMountedDemand(instanceId)) return;
        if (error instanceof PinnedNavigationCoveragePending) {
          // The owner's provider publication normally fences this read. The
          // ordinary retry window covers peers that miss that notification.
          this.pendingProviderChecks.set(instanceId, this.now() + ttlMs);
          if (this.refreshFailures.delete(instanceId)) this.options.onPinnedSummariesRefreshed?.(instanceId);
          return;
        }
        this.refreshFailures.add(instanceId);
        if (!failedBefore) {
          this.options.onPinnedRefreshProblem?.({ instanceId, requestedCount: refs.length,
            threadKeys: refs.slice(0, 10).map((ref) => buildThreadIdentityKey(ref.backend, ref.threadId).slice(0, 200)),
            error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) });
          this.publishedPinnedRows.delete(instanceId);
          this.options.onPinnedSummariesRefreshed?.(instanceId);
        }
      },
    ).finally(() => {
      this.pinnedRefreshes.delete(instanceId);
      if (!this.disposed && this.hasMountedDemand(instanceId) && generation !== this.generationFor(instanceId)
        && this.navigationPeers().some((peer) => peer.target.instanceId === instanceId)) {
        // An invalidation fences publication, but the next authorized owner
        // read can still validate the completed collection. Never reuse the
        // scratch map of a failed or timed-out read.
        this.refreshPeerSummariesInBackground(target, completedBases);
      }
    });
  }

  private publishPinnedSummaries(instanceId: string, threads: NavigationThreadSummary[], broad: boolean): void {
    if (!this.options.onPinnedSummariesRefreshed) return;
    // Protocol-2 pinned reads verify complete coverage across every page.
    // Legacy snapshot readers do not provide that membership guarantee.
    if (!this.options.fetchPinnedSnapshot) {
      this.options.onPinnedSummariesRefreshed(instanceId);
      return;
    }
    const previous = this.publishedPinnedRows.get(instanceId);
    // The viewer supplies its own rank, and the owner's row revision hashes
    // the owner's rank. Compare the viewer fields and keep the full summary.
    const viewerRows = threads.map(({ pinnedRank: _ownerRank, rowRevision: _ownerRevision, ...thread }:
      NavigationThreadSummary & Partial<Pick<NavigationRow, "rowRevision">>) => thread);
    const next: PublishedSummaryRows = new Map(viewerRows.map((thread) => [summaryKey(thread), JSON.stringify(thread)]));
    // Compare to publication, not cache commitment: archive verification can
    // be superseded after committing rows but before notifying the viewer.
    // A later identical read still owes every change since the last notice.
    let rowChanges: SummaryRowChanges | undefined;
    if (!broad && previous && next.size === threads.length && previous.size === next.size
      && [...next.keys()].every((key) => previous.has(key))) {
      const changed = viewerRows.filter((thread) => {
        const key = summaryKey(thread);
        return previous.get(key) !== next.get(key);
      });
      // Preserve publication when a peer changes the order of its rows.
      // A rank-only edit with the same ordered viewer rows owes no notice.
      if (!changed.length && [...previous.keys()].every((key, index) => key === summaryKey(viewerRows[index]!))) return;
      // Unchanged rows already carry the same proof. Inspect placement only
      // for changed rows, rather than serializing every membership again.
      const sameMembership = changed.every((thread) => summaryMembership(thread) === summaryMembership(
        JSON.parse(previous.get(summaryKey(thread))!) as NavigationThreadSummary,
      ));
      if (sameMembership) rowChanges = changed.map((thread) => ({ backend: thread.source, threadId: thread.id,
        ownerInstanceId: thread.federation?.ref.target.scope === "remote" ? thread.federation.ref.target.instanceId : instanceId }));
      // Notifications stay bounded independently of expanded pin capacity.
      // Larger changes use the established instance-wide refresh path.
      if (rowChanges && (rowChanges.length > 100 || Buffer.byteLength(JSON.stringify(rowChanges), "utf8") > 16 * 1024)) rowChanges = undefined;
    }
    this.publishedPinnedRows.set(instanceId, next);
    if (rowChanges) this.options.onPinnedSummariesRefreshed(instanceId, rowChanges);
    else this.options.onPinnedSummariesRefreshed(instanceId);
  }

  /**
   * Ask the owner which of the pins absent from its fresh snapshot are
   * archived. Absence alone is not proof — an unreachable backend or a
   * filtered snapshot looks identical — so only a positive archive listing
   * authorizes removing the viewer's pin. Returns whether anything new was
   * proved, so the caller knows a re-merge is worth announcing.
   */
  private async proveArchivedPins(
    target: FederationRemoteTarget,
    pins: readonly RemoteThreadPin[],
    fresh: readonly NavigationThreadSummary[],
  ): Promise<boolean> {
    const generation = this.generationFor(target.instanceId);
    const freshKeys = new Set(
      fresh.filter((thread) => isThreadOwnedByPeer(thread, target.instanceId))
        .map((thread) => buildThreadIdentityKey(thread.source, thread.id)),
    );
    const missing = pins.filter(
      (pin) => !freshKeys.has(
        buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId),
      ),
    );
    if (missing.length === 0) {
      return false;
    }
    const timeoutMs =
      this.options.peerTimeoutMs ?? REMOTE_SNAPSHOT_PEER_TIMEOUT_MS;
    const backends = new Set(missing.map((pin) => pin.ref.backend));
    let proved = false;
    await Promise.all(
      [...backends].map(async (backend) => {
        const candidates = missing.filter((pin) => pin.ref.backend === backend);
        const candidateKeys = new Set(candidates.map((pin) => buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId)));
        try {
          const keys = await this.archivedThreadKeysForPeer(
            target,
            backend,
            candidateKeys,
            timeoutMs,
            candidates.map((pin) => pin.ref.threadId),
          );
          if (this.disposed || this.generationFor(target.instanceId) !== generation) return;
          const proofs = this.provenArchived.get(target.instanceId) ?? new Map<string, string | undefined>();
          for (const pin of candidates) {
            const key = buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId);
            if (keys.has(key)) {
              proofs.set(key, pin.mountToken);
              proved = true;
            }
          }
          if (proofs.size) this.provenArchived.set(target.instanceId, proofs);
        } catch {
          // Archive detection is proof-based. If the lookup fails, keep the
          // cached row just as we do when the active fetch fails.
        }
      }),
    );
    return proved;
  }

  /**
   * Record mounted pins whose fresh owner summary carries `settledAt`, bound
   * to the pin's durable `mountToken`. Settling a thread retires remote mounts
   * just like archiving does, so a settled remote thread never stays pinned or
   * mounted in another viewer's list.
   */
  private recordSettledPins(
    instanceId: string,
    pins: readonly RemoteThreadPin[],
    fresh: readonly NavigationThreadSummary[],
  ): boolean {
    const settledKeys = new Set(
      fresh
        .filter((thread) => isThreadOwnedByPeer(thread, instanceId) && thread.settledAt !== undefined)
        .map((thread) => buildThreadIdentityKey(thread.source, thread.id)),
    );
    if (settledKeys.size === 0) return false;
    const proofs = this.provenSettled.get(instanceId) ?? new Map<string, string | undefined>();
    let proved = false;
    for (const pin of pins) {
      const key = buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId);
      if (settledKeys.has(key) && (!proofs.has(key) || proofs.get(key) !== pin.mountToken)) {
        proofs.set(key, pin.mountToken);
        proved = true;
      }
    }
    if (proofs.size) this.provenSettled.set(instanceId, proofs);
    return proved;
  }

  /**
   * A connected peer whose last background refresh failed still serves its
   * cached rows, but they must dim like fallback rows: the data is not live.
   */
  private dimDegraded(
    thread: NavigationThreadSummary,
  ): NavigationThreadSummary {
    if (!thread.federation) {
      return thread;
    }
    return {
      ...thread,
      federation: { ...thread.federation, peerStatus: "degraded" },
    };
  }

  private fallbackThread(
    pin: RemoteThreadPin,
    fetchFailed: boolean,
  ): NavigationThreadSummary {
    const base: NavigationThreadSummary =
      pin.summary
      ?? {
        source: pin.ref.backend,
        id: pin.ref.threadId,
        title: pin.ref.threadId,
        titleSource: "fallback",
        linkedDirectories: [],
        inbox: { inInbox: false },
      };
    const instanceId =
      pin.ref.target.scope === "remote" ? pin.ref.target.instanceId : "";
    const current = this.options.peerStatus(instanceId);
    // A peer that reports connected but failed the fetch must still dim:
    // the row's data is cached, not live.
    const peerStatus =
      fetchFailed && current.status === "connected"
        ? ("degraded" as const)
        : (current.status ?? ("disconnected" as const));
    return {
      ...base,
      // A saved running flag is not evidence of a live turn in this process.
      // Keep the row, but establish activity from an owner refresh after startup.
      threadStatus: base.threadStatus === "active" ? undefined : base.threadStatus,
      federation: {
        ref: pin.ref,
        instanceLabel: current.label ?? pin.instanceLabel,
        peerStatus,
        // Capabilities are a property of the PEER, not of the cached row,
        // so a fallback row can carry the live set. Stamping [] here would
        // tell the thread view "remote terminal not granted" for a peer
        // that grants it, every time the merge serves a cached row.
        capabilities: current.capabilities ?? [],
        celestialIcon: current.celestialIcon,
      },
    };
  }

  private navigationPeers(): RemoteThreadSummaryPeer[] {
    return this.options
      .peers()
      .filter((peer) => peer.capabilities.includes("thread_navigation"));
  }

  private withManagedTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    message: string,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error("Remote thread summary cache disposed."));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.clearTimer(timer);
        this.activeTimeoutCancels.delete(onDispose);
      };
      const onDispose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Remote thread summary cache disposed."));
      };
      const timer = this.scheduleTimer(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(message));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.activeTimeoutCancels.add(onDispose);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  private async searchPeerForJump(
    target: FederationRemoteTarget,
    request: FederationJumpSearchRequest,
  ): Promise<NavigationThreadSummary[]> {
    if (this.disposed) {
      return [];
    }
    const timeoutMs =
      this.options.peerTimeoutMs ?? REMOTE_SNAPSHOT_PEER_TIMEOUT_MS;
    const deadlineAt = this.now() + timeoutMs;
    if (this.options.searchPeer) {
      try {
        return await this.withManagedTimeout(
          this.options.searchPeer(target, request, { deadlineAt }),
          timeoutMs,
          `Remote thread search timed out after ${Math.round(timeoutMs / 1000)}s.`,
        );
      } catch (error) {
        if (this.disposed) {
          return [];
        }
        if (!hasFederationErrorCode(error, "method_not_found")) {
          throw error;
        }
      }
    }
    if (this.disposed) {
      return [];
    }
    const legacyThreads = await this.threadsForPeer(
      target,
      { kind: "all" },
      "jump-search",
      deadlineAt,
    );
    return rankThreadJumpMatches(legacyThreads, request.query);
  }

  private async threadsForPeer(
    target: FederationRemoteTarget,
    selection: FederationThreadSelection,
    interestKey: string,
    deadlineAt?: number,
    pinState?: PinnedNavigationReadState,
  ): Promise<NavigationThreadSummary[]> {
    if (this.disposed) return [];
    const now = this.now();
    const ttlMs = this.options.ttlMs ?? REMOTE_SNAPSHOT_TTL_MS;
    const descendants = interestKey === "pins" && Boolean(this.options.fetchPinnedSnapshot);
    // Keep new-child discovery notifications broad. Sparse payload selection
    // must not hide a child whose identity has not arrived yet.
    const interestSelection = descendants ? { kind: "all" } as const : selection;
    if (interestKey !== "pins") {
      this.touchPeerInterest(target.instanceId, interestKey, interestSelection, ttlMs);
    }
    const cached = this.cache.get(target.instanceId);
    if (
      cached
      && (!descendants || cached.selection.kind === "all" || cached.descendants)
      && selectionIncludes(cached.selection, selection)
      && (cached.fetchedAt !== Number.NEGATIVE_INFINITY && descendants && cached.descendants
        && this.options.hasNavigationSubscription?.(target.instanceId)
        || (now >= cached.fetchedAt && now - cached.fetchedAt < ttlMs))
    ) {
      return cached.threads;
    }
    const generation = this.generationFor(target.instanceId);
    const pending = this.inFlight.get(target.instanceId);
    if (
      pending?.generation === generation
      && (!descendants || pending.selection.kind === "all" || pending.descendants)
      && selectionIncludes(pending.selection, selection)
    ) {
      return await this.awaitPeerSnapshot(
        pending.promise,
        deadlineAt,
      );
    }
    if (pending?.generation === generation) {
      try {
        await this.awaitPeerSnapshot(pending.promise, deadlineAt);
      } catch {
        // The next read below gets its own attempt for the wider/different
        // collection; an unrelated sparse failure must not answer it.
      }
      return await this.threadsForPeer(
        target,
        selection,
        interestKey,
        deadlineAt,
        pinState,
      );
    }
    // Reserved before the fetch, not after it: a snapshot that starts first and
    // finishes last must not overwrite the names a later refresh already
    // recorded.
    const nameObservationSequence = this.reserveThreadNameObservation();
    const promise = (async () => {
      const rpcOptions = deadlineAt !== undefined ? { deadlineAt }
        : descendants ? { deadlineAt: this.now() + REMOTE_SNAPSHOT_PEER_TIMEOUT_MS } : undefined;
      // Decide and record against the generation this read starts at. Waiting
      // for another read above can admit notices the caller had not seen.
      const noticesSeen = this.peerGenerations.get(target.instanceId) ?? 0;
      if (pinState) this.markCurrentBatches(target.instanceId, pinState);
      const snapshot = await this.awaitPeerSnapshot(
        descendants && selection.kind === "threads"
          ? this.options.fetchPinnedSnapshot!(target, selection.threads.map((thread) =>
              buildThreadIdentityKey(thread.backend, thread.threadId)), rpcOptions, pinState)
          : rpcOptions
          ? this.options.fetchSnapshot(target, selection, rpcOptions)
          : this.options.fetchSnapshot(target, selection),
        deadlineAt,
      );
      for (const held of pinState?.values() ?? []) held.noticesSeen = noticesSeen;
      if (this.disposed) {
        return [];
      }
      if (interestKey === "pins" && !this.hasMountedDemand(target.instanceId)) {
        return [];
      }
      if (this.generationFor(target.instanceId) !== generation) {
        if (interestKey === "pins") return snapshot.threads;
        return await this.threadsForPeer(
          target,
          selection,
          interestKey,
          deadlineAt,
        );
      }
      const threads = snapshot.threads;
      if (pinState && this.hasMountedDemand(target.instanceId)) this.pinnedReadStates.set(target.instanceId, pinState);
      if (interestKey === "pins") {
        const previous = this.cache.get(target.instanceId)?.threads;
        // Cache commitment precedes archive verification and publication. Keep
        // this obligation across invalidation so an identical follow-up still
        // publishes rows whose earlier archive check was superseded.
        if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(threads)
          || this.refreshFailures.has(target.instanceId)) {
          this.unpublishedPinnedRows.add(target.instanceId);
        }
      }
      const previous = this.cache.get(target.instanceId);
      const knownMembers = !previous?.missingPinnedRoots?.length && this.hasRetainedPinnedMembership(target.instanceId)
        ? this.pinnedThreadKeys(target.instanceId) : undefined;
      const pins = descendants ? this.pinnedByInstanceId.get(target.instanceId) ?? [] : [];
      const mountTokens = new Map(pins.map((pin) => [buildThreadIdentityKey(pin.ref.backend, pin.ref.threadId), pin.mountToken]));
      const observedRoots = new Set(pins.length ? threads.filter((thread) => isThreadOwnedByPeer(thread, target.instanceId))
        .map((thread) => buildThreadIdentityKey(thread.source, thread.id)) : []);
      const missingPinnedRoots = [...mountTokens.keys()].filter((key) => !observedRoots.has(key));
      const retainedMissingMounts = previous && missingPinnedRoots.length
        ? retainMissingMountRows(target.instanceId, previous, threads, mountTokens) : undefined;
      const unprovenMemberKeys = missingPinnedRoots.length
        ? previous?.unprovenMemberKeys ?? new Set((previous?.descendants ? previous.threads : [])
          .map((thread) => buildThreadIdentityKey(thread.source, thread.id)))
        : undefined;
      this.cache.set(target.instanceId, {
        descendants,
        fetchedAt: this.now(),
        selection,
        threads,
        mountTokens,
        retainedMissingMounts,
        missingPinnedRoots,
        unprovenMemberKeys,
      });
      this.rememberThreadNames(
        target.instanceId,
        threads,
        nameObservationSequence,
      );
      // ANY successful fetch is proof of life, including one the jump
      // search started or one that discovered a new child. Clearing the flag
      // before any follow-up invalidation avoids keeping rows dimmed if the
      // peer disconnects before the follow-up completes.
      this.refreshFailures.delete(target.instanceId);
      if (interestKey === "pins") {
        this.uncertainPinnedMembership.delete(target.instanceId);
        const expanded = knownMembers && threads.some((thread) => !knownMembers.has(buildThreadIdentityKey(thread.source, thread.id)));
        if (expanded) {
          // A new child may have changed between the owner snapshot and this
          // expanded subscription. Revalidate after subscribing; do not toggle
          // unchanged closures through broad subscriptions on every event.
          this.unpublishedPinnedRows.add(target.instanceId);
          this.invalidate(target.instanceId);
          return threads;
        }
        if (missingPinnedRoots.length) {
          // Missing roots need broad discovery immediately.
          this.notifyPeerInterestChanged();
        } else if (!knownMembers || knownMembers.size !== this.pinnedThreadKeys(target.instanceId).size) {
          // With no additions, only a shrink (or the first complete read)
          // can change interest. Keep broad coverage until sibling owners
          // returning in the same turn can narrow in a single publication.
          this.queueInterestNarrowing();
        }
      }
      if (interestKey !== "pins") {
        this.touchPeerInterest(target.instanceId, interestKey, interestSelection, ttlMs);
      }
      return threads;
    })();
    const entry = { generation, promise, selection, descendants };
    this.inFlight.set(target.instanceId, entry);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(target.instanceId) === entry) {
        this.inFlight.delete(target.instanceId);
      }
    }
  }

  private async awaitPeerSnapshot<T>(
    promise: Promise<T>,
    deadlineAt?: number,
  ): Promise<T> {
    const defaultTimeoutMs =
      this.options.peerTimeoutMs ?? REMOTE_SNAPSHOT_PEER_TIMEOUT_MS;
    const timeoutMs = deadlineAt === undefined
      ? defaultTimeoutMs
      : Math.min(defaultTimeoutMs, Math.max(0, deadlineAt - this.now()));
    const message =
      `Remote thread summaries timed out after ${Math.round(defaultTimeoutMs / 1000)}s.`;
    if (timeoutMs <= 0) {
      throw new Error(message);
    }
    return await this.withManagedTimeout(
      promise,
      timeoutMs,
      message,
    );
  }

  private async archivedThreadKeysForPeer(
    target: FederationRemoteTarget,
    backend: RemoteThreadPin["ref"]["backend"],
    candidateKeys: ReadonlySet<string>,
    timeoutMs: number,
    threadIds: string[],
  ): Promise<Set<string>> {
    if (this.disposed) return new Set();
    const cacheKey = `${target.instanceId}:${backend}`;
    const now = this.now();
    const ttlMs = this.options.ttlMs ?? REMOTE_SNAPSHOT_TTL_MS;
    const generation = this.generationFor(target.instanceId);
    const cached = this.archivedCache.get(cacheKey);
    if (
      cached
      && now >= cached.fetchedAt
      && now - cached.fetchedAt < ttlMs
      && [...candidateKeys].every((key) => cached.queriedKeys.has(key) && !cached.threadKeys.has(key))
    ) {
      // A cached negative can only delay cleanup. A cached positive could
      // delete a thread restored and re-pinned since the probe, so positive
      // archive evidence is always revalidated with a fresh owner request.
      return cached.threadKeys;
    }
    const archivedThreads = await this.withManagedTimeout(
      this.options.fetchArchivedThreads(target, backend, threadIds, {
        deadlineAt: this.now() + timeoutMs,
      }),
      timeoutMs,
      `Remote archived threads timed out after ${Math.round(timeoutMs / 1000)}s.`,
    );
    const threadKeys = new Set(
      archivedThreads.map((thread) =>
        buildThreadIdentityKey(thread.source, thread.id)
      ),
    );
    if (this.disposed || this.generationFor(target.instanceId) !== generation) {
      return new Set();
    }
    this.archivedCache.set(cacheKey, {
      fetchedAt: this.now(),
      threadKeys,
      queriedKeys: new Set(candidateKeys),
    });
    return threadKeys;
  }

  private generationFor(instanceId: string): string {
    return `${this.globalGeneration}:${this.peerGenerations.get(instanceId) ?? 0}`;
  }

  private touchPeerInterest(
    instanceId: string,
    interestKey: string,
    selection: FederationThreadSelection,
    ttlMs: number,
  ): void {
    if (this.disposed) return;
    const interests = this.peerInterests.get(instanceId) ?? new Map();
    const existing = interests.get(interestKey);
    if (existing) {
      this.clearTimer(existing.timer);
    }
    const timer = this.scheduleTimer(() => {
      if (this.disposed) return;
      const currentInterests = this.peerInterests.get(instanceId);
      if (currentInterests?.get(interestKey)?.timer !== timer) {
        return;
      }
      currentInterests.delete(interestKey);
      if (currentInterests.size === 0) {
        this.peerInterests.delete(instanceId);
      }
      this.notifyPeerInterestChanged();
    }, ttlMs);
    timer.unref?.();
    interests.set(interestKey, { selection, timer });
    this.peerInterests.set(instanceId, interests);
    if (
      !existing
      || selectionKey(existing.selection) !== selectionKey(selection)
    ) {
      this.notifyPeerInterestChanged();
    }
  }

  /** Pins and watched threads together: what an owner's background pass reads. */
  private mountedRefs(instanceId: string): RemoteThreadPin["ref"][] {
    return [
      ...(this.pinnedByInstanceId.get(instanceId) ?? []).map((pin) => pin.ref),
      ...[...(this.watchedByInstanceId.get(instanceId)?.values() ?? [])].map((watch) => watch.ref),
    ];
  }

  private mountedSelectionKey(instanceId: string): string | undefined {
    return this.hasMountedDemand(instanceId)
      ? selectionKey(threadSelection(this.mountedRefs(instanceId))) : undefined;
  }

  private hasMountedDemand(instanceId: string): boolean {
    return this.pinnedByInstanceId.has(instanceId) || this.watchedByInstanceId.has(instanceId);
  }

  private mountedOwners(): string[] {
    return [...new Set([...this.pinnedByInstanceId.keys(), ...this.watchedByInstanceId.keys()])];
  }

  private excludesWorkingStatePath(instanceId: string, worktreePath: string): boolean {
    const snapshot = this.cache.get(instanceId);
    // Require the same current membership proof as scoped row notices.
    if (!snapshot || !this.noticeMemberKeys(instanceId)) return false;
    const { threads } = snapshot;
    let paths = this.workingStateNoticePaths.get(threads);
    if (!paths) {
      const indexed = new Set<string>();
      for (const thread of threads) {
        const path = navigationWorkingStatePath(thread);
        if (path) indexed.add(path);
      }
      // Pruning a mount replaces the row array, just as a fresh read does.
      this.workingStateNoticePaths.set(threads, indexed);
      paths = indexed;
    }
    return !paths.has(worktreePath);
  }

  private hasRetainedPinnedMembership(instanceId: string): boolean {
    const cached = this.cache.get(instanceId);
    return Boolean(cached?.descendants
      && selectionKey(cached.selection) === this.mountedSelectionKey(instanceId));
  }

  private pinnedThreadKeys(instanceId: string): Set<string> {
    // The group-members projection is authoritative for ancestry, including
    // legacy cross-backend parents. Do not reconstruct its graph from rows.
    const snapshot = this.hasRetainedPinnedMembership(instanceId) ? this.cache.get(instanceId) : undefined;
    return new Set([
      ...this.mountedRefs(instanceId).map((ref) => buildThreadIdentityKey(ref.backend, ref.threadId)),
      ...(snapshot?.threads ?? []).map((thread) => buildThreadIdentityKey(thread.source, thread.id)),
      ...snapshot?.unprovenMemberKeys ?? [],
    ]);
  }

  private noticeMemberKeys(instanceId: string, allowMissing = false): ReadonlySet<string> | undefined {
    const snapshot = this.cache.get(instanceId);
    if (!snapshot?.descendants || !this.hasMountedDemand(instanceId) || this.uncertainPinnedMembership.has(instanceId)
      || (!allowMissing && snapshot.missingPinnedRoots?.length)) return undefined;
    const existing = this.noticeMembership.get(snapshot);
    if (existing) return existing;
    if (!this.hasRetainedPinnedMembership(instanceId)) return undefined;
    const members = this.pinnedThreadKeys(instanceId);
    this.noticeMembership.set(snapshot, members);
    return members;
  }

  private queueInterestNarrowing(): void {
    if (this.narrowingQueued || !this.options.onPeerInterestChanged) return;
    this.narrowingQueued = true;
    queueMicrotask(() => {
      if (this.narrowingQueued) this.notifyPeerInterestChanged();
    });
  }

  private mountCapabilities(peer?: RemoteThreadSummaryPeer) {
    return {
      events: Boolean(peer?.capabilities.includes("event_subscriptions")),
      groups: Boolean(peer?.capabilities.includes("navigation_group_invalidations")
        && (this.options.routeSupportsGroupInvalidations?.(peer.target.instanceId) ?? true)),
    };
  }

  // A direct replacement or a different gateway can change sparse delivery
  // without a status transition. Compare only capabilities that affect demand.
  reconcileMountedSubscriptions(connected?: ReadonlyMap<string, RemoteThreadSummaryPeer>): boolean {
    if (this.disposed || !this.publishedMountCapabilities.size) return false;
    const peers = connected ?? new Map(this.navigationPeers().map(peer => [peer.target.instanceId, peer]));
    const changed: string[] = [];
    for (const [owner, previous] of this.publishedMountCapabilities) {
      const next = this.mountCapabilities(peers.get(owner));
      if (next.groups !== previous.groups || next.events !== previous.events) changed.push(owner);
    }
    if (!changed.length) return false;
    // Repair any membership notices missed before the new selection took effect.
    this.notifyPeerInterestChanged(peers);
    for (const owner of changed) {
      this.expireOwner(owner);
      this.cancelMountedRefreshWindow(owner);
      const peer = peers.get(owner);
      if (peer) this.refreshPeerSummariesInBackground(peer.target);
    }
    return true;
  }

  private notifyPeerInterestChanged(connected?: ReadonlyMap<string, RemoteThreadSummaryPeer>): void {
    this.narrowingQueued = false;
    if (this.disposed || !this.options.onPeerInterestChanged) return;
    const mounted = this.mountedOwners();
    const owners = new Set([...this.peerInterests.keys(), ...mounted]);
    const peers = connected ?? new Map(this.navigationPeers().map(peer => [peer.target.instanceId, peer]));
    this.publishedMountCapabilities.clear();
    for (const owner of mounted) this.publishedMountCapabilities.set(owner, this.mountCapabilities(peers.get(owner)));
    this.options.onPeerInterestChanged(
      [...owners].sort().map((instanceId) => ({
        instanceId,
        // Ordinary row changes need only the mounted closure. Membership
        // invalidations bypass sparse filtering to discover unknown children.
        // Older owners filter unknown children by exact ID. Keep their broad
        // notifications and filter row relevance locally until they upgrade.
        threadSelection: this.hasMountedDemand(instanceId)
          && (!this.hasRetainedPinnedMembership(instanceId)
            || this.cache.get(instanceId)?.missingPinnedRoots?.length
            || !this.publishedMountCapabilities.get(instanceId)?.groups) ? { kind: "all" } : mergeSelections([
          ...[...(this.peerInterests.get(instanceId)?.values() ?? [])].map((interest) => interest.selection),
          ...(this.hasMountedDemand(instanceId) ? [threadSelection(
            [...this.pinnedThreadKeys(instanceId)].map((key) => parseThreadIdentityKey(key)!),
          )] : []),
        ]),
      })),
    );
  }
}

function rankUniqueThreadJumpMatches(
  threads: readonly NavigationThreadSummary[],
  query: string,
  limit: number,
): NavigationThreadSummary[] {
  const seen = new Set<string>();
  return sortThreadJumpMatches(threads, query)
    .filter((thread) => {
      const key = thread.federation?.ref
        ? federatedThreadIdentityKey(thread.federation.ref)
        : buildThreadIdentityKey(thread.source, thread.id);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .slice(0, limit)
    .map((thread) => compactNavigationSearchResult(thread, query));
}
