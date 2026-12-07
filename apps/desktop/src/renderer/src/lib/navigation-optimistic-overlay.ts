import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { federatedThreadIdentityKey, type FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { NavigationLoadedRows, NavigationPresentedThread } from "./navigation-loaded-rows";

export type NavigationReadWatermarkEntry = {
  request: NavigationQueryRequest | unknown;
  sequence: number;
};

export type NavigationReadWatermark = ReadonlyMap<string, NavigationReadWatermarkEntry>;

export type NavigationThreadFieldPatch =
  | { field: "reactions"; reactions: readonly string[] }
  | { field: "pin"; pinnedRank: string | undefined }
  | {
      field: "parent";
      parentThreadId: string | undefined;
      parentThreadBackend: AppServerBackendKind | undefined;
      parentThreadInstanceId: string | undefined;
    }
  | { field: "subthreadsCollapsed"; collapsed: boolean }
  | { field: "settled"; settledAt: number | undefined }
  | { field: "snooze"; snoozedUntil: number | undefined; snoozedAt: number | undefined }
  | { field: "seen"; inInbox: boolean; seenUpdatedAt: number | undefined; lastSeenAt?: number };

export type NavigationThreadFieldName = NavigationThreadFieldPatch["field"];

type ThreadFieldFence = {
  inFlight: number;
  latestToken: number;
  patch: NavigationThreadFieldPatch;
  reads: Map<string, NavigationReadWatermarkEntry>;
};

export type NavigationFenceResourceState = {
  loading?: boolean;
  state: {
    request: unknown;
    page?: unknown;
    pendingSequence: number;
    acceptedSequence?: number;
    stale: boolean;
  };
  restoredFromCache?: boolean;
};

function isDirectoryIndexRequest(request: unknown): boolean {
  return typeof request === "object"
    && request !== null
    && "query" in request
    && typeof (request as { query?: { kind?: unknown } }).query === "object"
    && (request as { query?: { kind?: unknown } }).query?.kind === "directory-index";
}

function isCollectionRequest(request: unknown): boolean {
  if (typeof request !== "object" || request === null || !("query" in request)) return false;
  const kind = (request as { query?: { kind?: unknown } }).query?.kind;
  return kind === "lens" || kind === "directory" || kind === "children";
}

function resourcePageSequence(resource: NavigationFenceResourceState | undefined): number {
  if (!resource) return 0;
  return resource.state.acceptedSequence ?? resource.state.pendingSequence;
}

const MAX_FENCED_THREADS = 1_024;

function applyThreadFieldPatch(
  row: NavigationPresentedThread,
  patch: NavigationThreadFieldPatch,
): NavigationPresentedThread {
  switch (patch.field) {
    case "reactions": {
      const current = row.reactions ?? [];
      if (
        current.length === patch.reactions.length
        && current.every((emoji, index) => emoji === patch.reactions[index])
      ) {
        return row;
      }
      return { ...row, reactions: [...patch.reactions] };
    }
    case "pin": {
      if (row.pinnedRank === patch.pinnedRank) return row;
      return { ...row, pinnedRank: patch.pinnedRank };
    }
    case "parent": {
      if (
        row.parentThreadId === patch.parentThreadId
        && row.parentThreadBackend === patch.parentThreadBackend
        && row.parentThreadInstanceId === patch.parentThreadInstanceId
      ) {
        return row;
      }
      return {
        ...row,
        parentThreadId: patch.parentThreadId,
        parentThreadBackend: patch.parentThreadBackend,
        parentThreadInstanceId: patch.parentThreadInstanceId,
      };
    }
    case "subthreadsCollapsed": {
      if (row.subthreadsCollapsed === patch.collapsed) return row;
      return { ...row, subthreadsCollapsed: patch.collapsed };
    }
    case "settled": {
      if (row.settledAt === patch.settledAt) return row;
      if (patch.settledAt === undefined) {
        const { settledAt: _removed, ...rest } = row;
        return rest;
      }
      return { ...row, settledAt: patch.settledAt };
    }
    case "snooze": {
      if (row.snoozedUntil === patch.snoozedUntil && row.snoozedAt === patch.snoozedAt) {
        return row;
      }
      if (patch.snoozedUntil === undefined) {
        const { snoozedUntil: _removedUntil, snoozedAt: _removedAt, ...rest } = row;
        return rest;
      }
      return {
        ...row,
        snoozedUntil: patch.snoozedUntil,
        ...(patch.snoozedAt !== undefined ? { snoozedAt: patch.snoozedAt } : {}),
      };
    }
    case "seen": {
      if (!patch.inInbox) {
        // Never hide a genuinely newer unread turn that updated past the seen watermark.
        if (patch.seenUpdatedAt !== undefined && (row.updatedAt ?? 0) > patch.seenUpdatedAt) {
          return row;
        }
        // Keep lastSeenAt at or past snoozedUntil so a stale page cannot
        // resurrect woken snooze state (`now >= snoozedUntil && lastSeenAt < snoozedUntil`).
        const nextLastSeenAt = patch.lastSeenAt !== undefined || row.snoozedUntil !== undefined
          ? Math.max(row.inbox.lastSeenAt ?? 0, patch.lastSeenAt ?? 0, row.snoozedUntil ?? 0)
          : row.inbox.lastSeenAt;
        if (
          !row.inbox.inInbox
          && row.inbox.lastSeenUpdatedAt === patch.seenUpdatedAt
          && row.inbox.lastSeenAt === nextLastSeenAt
        ) {
          return row;
        }
        return {
          ...row,
          inbox: {
            ...row.inbox,
            inInbox: false,
            reason: undefined,
            ...(nextLastSeenAt !== undefined ? { lastSeenAt: nextLastSeenAt } : {}),
            lastSeenUpdatedAt: patch.seenUpdatedAt ?? row.inbox.lastSeenUpdatedAt,
          },
        };
      }
      if (row.inbox.inInbox && row.inbox.lastSeenUpdatedAt === patch.seenUpdatedAt) {
        return row;
      }
      return {
        ...row,
        inbox: {
          ...row.inbox,
          inInbox: true,
          reason: row.inbox.reason ?? "updated-since-seen",
          lastSeenUpdatedAt: patch.seenUpdatedAt ?? row.inbox.lastSeenUpdatedAt,
        },
      };
    }
  }
}

function isResourceFenced(
  fence: ThreadFieldFence,
  resourceId: string,
  resource: NavigationFenceResourceState | undefined,
): boolean {
  if (fence.inFlight > 0) return true;
  if (resource?.restoredFromCache) return true;
  const watermark = fence.reads.get(resourceId);
  if (watermark) {
    return watermark.request === resource?.state.request
      && resourcePageSequence(resource) <= watermark.sequence;
  }
  return resource?.state.stale === true;
}

/**
 * Causal sequence-watermark fence for optimistic and event-patched thread fields.
 *
 * Every optimistic or canonical row patch records the live `NavigationWindowQueries`
 * per-resource `(request, pendingSequence)` watermarks at mutation start and
 * completion. Any page whose read began no later than the mutation (or arrives
 * while the mutation is still in flight) cannot roll the patched field back and
 * cause drop-restore or remove-resurrect-remove DOM repaint wiggles.
 *
 * Fences retire per-resource once a strictly newer non-stale read lands or the
 * resource leaves the active demand map. Zero timers; strictly bounded.
 */
export class NavigationOptimisticOverlay {
  private readonly fences = new Map<string, Map<NavigationThreadFieldName, ThreadFieldFence>>();
  private nextToken = 0;

  private getOrCreateFieldMap(threadKey: string): Map<NavigationThreadFieldName, ThreadFieldFence> {
    let fieldMap = this.fences.get(threadKey);
    if (!fieldMap) {
      if (this.fences.size >= MAX_FENCED_THREADS) {
        const oldest = this.fences.keys().next().value;
        if (oldest !== undefined) this.fences.delete(oldest);
      }
      fieldMap = new Map();
      this.fences.set(threadKey, fieldMap);
    }
    return fieldMap;
  }

  private cloneReads(reads: NavigationReadWatermark): Map<string, NavigationReadWatermarkEntry> {
    const copy = new Map<string, NavigationReadWatermarkEntry>();
    for (const [id, entry] of reads) {
      if (isDirectoryIndexRequest(entry.request)) continue;
      copy.set(id, { request: entry.request, sequence: entry.sequence });
    }
    return copy;
  }

  /** Return the latest in-flight optimistic reactions for a thread, if any. */
  getInFlightReactions(threadKey: string): readonly string[] | undefined {
    const fence = this.fences.get(threadKey)?.get("reactions");
    if (!fence || fence.inFlight <= 0 || fence.patch.field !== "reactions") return undefined;
    return fence.patch.reactions;
  }

  /**
   * True when an active `"seen"` fence already marks `threadKey` unread for
   * `seenUpdatedAt` (so an echoing `navigation/thread/seen` broadcast does not
   * overwrite an unread fence with `inInbox: false`, including when `updatedAt === 0`).
   */
  hasUnreadSeenFence(threadKey: string, seenUpdatedAt: number | undefined): boolean {
    const fence = this.fences.get(threadKey)?.get("seen");
    if (!fence || fence.patch.field !== "seen" || !fence.patch.inInbox) return false;
    return seenUpdatedAt === undefined || fence.patch.seenUpdatedAt === seenUpdatedAt;
  }

  /** Start an in-flight optimistic mutation; returns a token identifying this write. */
  beginOptimistic(
    threadKey: string,
    patch: NavigationThreadFieldPatch,
    reads: NavigationReadWatermark,
  ): number {
    const fieldMap = this.getOrCreateFieldMap(threadKey);
    const existing = fieldMap.get(patch.field);
    const token = ++this.nextToken;
    fieldMap.set(patch.field, {
      inFlight: (existing?.inFlight ?? 0) + 1,
      latestToken: token,
      patch,
      reads: this.cloneReads(reads),
    });
    return token;
  }

  /**
   * Complete one in-flight optimistic mutation with the owner's accepted value
   * and a fresh live read-sequence snapshot taken after the write committed.
   *
   * Returns `true` when this settlement represents the latest optimistic write
   * for `(threadKey, field)` (so the caller should commit `patch` to loaded
   * rows), or `false` when a newer optimistic write is still in flight (whose
   * intent must not be overwritten by this older IPC reply).
   */
  settleOptimistic(
    threadKey: string,
    patch: NavigationThreadFieldPatch,
    reads: NavigationReadWatermark,
    token?: number,
  ): boolean {
    const fieldMap = this.getOrCreateFieldMap(threadKey);
    const existing = fieldMap.get(patch.field);
    const nextInFlight = Math.max(0, (existing?.inFlight ?? 1) - 1);
    const superseded = Boolean(
      existing
      && nextInFlight > 0
      && token !== undefined
      && existing.latestToken !== token,
    );
    fieldMap.set(patch.field, {
      inFlight: nextInFlight,
      latestToken: existing?.latestToken ?? token ?? ++this.nextToken,
      patch: superseded && patch.field !== "reactions" ? existing!.patch : patch,
      reads: this.cloneReads(reads),
    });
    return !superseded;
  }

  /**
   * Abort one failed optimistic mutation. If no other optimistic write for this
   * thread+field remains in flight, drop the fence so the recovery refresh wins.
   */
  abortOptimistic(threadKey: string, field: NavigationThreadFieldName): void {
    const fieldMap = this.fences.get(threadKey);
    const existing = fieldMap?.get(field);
    if (!fieldMap || !existing) return;
    const nextInFlight = Math.max(0, existing.inFlight - 1);
    if (nextInFlight === 0) {
      fieldMap.delete(field);
      if (fieldMap.size === 0) this.fences.delete(threadKey);
    } else {
      existing.inFlight = nextInFlight;
    }
  }

  /**
   * Record a canonical event or post-IPC patch (no in-flight optimistic hold).
   * If an optimistic write for this thread+field is already in flight, preserve
   * the optimistic hold and refresh its watermarks without overwriting it, and
   * return `false` so event handlers do not bounce loaded rows back to an older
   * IPC's emitted value while a newer click is still in flight.
   */
  recordEventPatch(
    threadKey: string,
    patch: NavigationThreadFieldPatch,
    reads: NavigationReadWatermark,
  ): boolean {
    const fieldMap = this.getOrCreateFieldMap(threadKey);
    const existing = fieldMap.get(patch.field);
    if (existing && existing.inFlight > 0) {
      existing.reads = this.cloneReads(reads);
      if (patch.field === "reactions") {
        existing.patch = patch;
        return true;
      }
      return false;
    }
    fieldMap.set(patch.field, {
      inFlight: 0,
      latestToken: existing?.latestToken ?? 0,
      patch,
      reads: this.cloneReads(reads),
    });
    return true;
  }

  /**
   * Capture a pure, immutable per-fold applier for `activeResources` so React
   * `setState` updaters (including StrictMode double-invocations) never read
   * mutated fence state after `reconcileAcceptedResources` retires watermarks.
   */
  captureFoldApplier(
    activeResources: ReadonlyMap<string, NavigationFenceResourceState>,
    changedResourceIds: ReadonlySet<string>,
  ): ((threadKey: string, row: NavigationPresentedThread, resourceId: string) => NavigationPresentedThread) | undefined {
    if (this.fences.size === 0 || changedResourceIds.size === 0) return undefined;
    let patchesByResource: Map<string, Map<string, NavigationThreadFieldPatch[]>> | undefined;
    for (const resourceId of changedResourceIds) {
      const resource = activeResources.get(resourceId);
      for (const [threadKey, fieldMap] of this.fences) {
        let patches: NavigationThreadFieldPatch[] | undefined;
        for (const fence of fieldMap.values()) {
          if (isResourceFenced(fence, resourceId, resource)) {
            patches ??= [];
            patches.push(fence.patch);
          }
        }
        if (patches) {
          patchesByResource ??= new Map();
          let byThread = patchesByResource.get(resourceId);
          if (!byThread) {
            byThread = new Map();
            patchesByResource.set(resourceId, byThread);
          }
          byThread.set(threadKey, patches);
        }
      }
    }
    if (!patchesByResource) return undefined;
    const captured = patchesByResource;
    return (threadKey, row, resourceId) => {
      const patches = captured.get(resourceId)?.get(threadKey);
      if (!patches) return row;
      let next = row;
      for (const patch of patches) {
        next = applyThreadFieldPatch(next, patch);
      }
      return next;
    };
  }

  /** Apply all active fences that predate `resourceId`'s current page onto `row`. */
  applyToIncomingRow(
    threadKey: string,
    row: NavigationPresentedThread,
    resourceId: string,
    resource: NavigationFenceResourceState | undefined,
  ): NavigationPresentedThread {
    const fieldMap = this.fences.get(threadKey);
    if (!fieldMap || fieldMap.size === 0) return row;
    let next = row;
    for (const fence of fieldMap.values()) {
      if (isResourceFenced(fence, resourceId, resource)) {
        next = applyThreadFieldPatch(next, fence.patch);
      }
    }
    return next;
  }

  /**
   * Retire per-resource watermarks once a strictly newer non-stale page has
   * landed for that resource, the resource left active demand, or its exact
   * watermark page is already accepted and idle (no pending or stale read).
   */
  reconcileAcceptedResources(
    activeResources: ReadonlyMap<string, NavigationFenceResourceState>,
    changedResourceIds: ReadonlySet<string>,
    acceptedResourceIds?: ReadonlySet<string>,
  ): void {
    if (this.fences.size === 0) return;
    for (const [threadKey, fieldMap] of this.fences) {
      for (const [field, fence] of fieldMap) {
        if (fence.inFlight > 0) continue;
        for (const [resourceId, watermark] of fence.reads) {
          const resource = activeResources.get(resourceId);
          if (!resource || watermark.request !== resource.state.request) {
            fence.reads.delete(resourceId);
            continue;
          }
          const pageSeq = resourcePageSequence(resource);
          const accepted = acceptedResourceIds ? acceptedResourceIds.has(resourceId) : true;
          if (
            !resource.restoredFromCache
            && !resource.state.stale
            && Boolean(resource.state.page)
            && (changedResourceIds.has(resourceId) || accepted)
            && pageSeq > watermark.sequence
          ) {
            fence.reads.delete(resourceId);
            continue;
          }
          if (
            !resource.loading
            && !resource.restoredFromCache
            && !resource.state.stale
            && Boolean(resource.state.page)
            && accepted
            && resource.state.pendingSequence === watermark.sequence
          ) {
            fence.reads.delete(resourceId);
          }
        }
        if (fence.reads.size === 0) {
          fieldMap.delete(field);
        }
      }
      if (fieldMap.size === 0) {
        this.fences.delete(threadKey);
      }
    }
  }

  hasActiveFences(): boolean {
    return this.fences.size > 0;
  }

  /**
   * Thread keys whose move/restore fence (`pin`, `parent`, unsettle, or
   * unsnooze) is still awaiting an active collection resource to catch up.
   * Retaining these rows prevents a 1-frame `row` drop-restore wiggle when:
   * - a thread moves between two independently paged collections (e.g.,
   *   `directory:d1` -> `children:p1` or `directory-pins` -> `directory`) and
   *   the source page lands before the destination page; or
   * - an operator unsettles/unsnoozes a thread while a stale pre-unsettle
   *   collection page (which omits the thread) is still in flight.
   */
  retainedMoveFencedKeys(): ReadonlySet<string> {
    const keys = new Set<string>();
    for (const [threadKey, fieldMap] of this.fences) {
      for (const fence of fieldMap.values()) {
        const isRetainedMove =
          fence.patch.field === "pin"
          || fence.patch.field === "parent"
          || (fence.patch.field === "settled" && fence.patch.settledAt === undefined)
          || (fence.patch.field === "snooze" && fence.patch.snoozedUntil === undefined);
        if (!isRetainedMove) continue;
        if (fence.inFlight > 0) {
          keys.add(threadKey);
          break;
        }
        let awaitingCollection = false;
        for (const watermark of fence.reads.values()) {
          if (isCollectionRequest(watermark.request)) {
            awaitingCollection = true;
            break;
          }
        }
        if (awaitingCollection) {
          keys.add(threadKey);
          break;
        }
      }
    }
    return keys;
  }

  /** Exposed for unit/property tests verifying bounded retirement. */
  activeFenceCount(): number {
    let count = 0;
    for (const fieldMap of this.fences.values()) {
      count += fieldMap.size;
    }
    return count;
  }

  clear(): void {
    this.fences.clear();
  }
}

export function buildNavigationThreadOverlayKey(params: {
  backend: AppServerBackendKind;
  threadId: string;
  federationTarget?: FederationTarget;
}): string {
  return params.federationTarget?.scope === "remote"
    ? federatedThreadIdentityKey({
        backend: params.backend,
        target: params.federationTarget,
        threadId: params.threadId,
      })
    : buildThreadIdentityKey(params.backend, params.threadId);
}

/** Patch settled/snooze fields directly in loaded rows to avoid cross-resource resurrection. */
export function patchLoadedThreadFields(
  snapshot: NavigationLoadedRows | undefined,
  patchesByThreadKey: ReadonlyMap<string, readonly NavigationThreadFieldPatch[]>,
): NavigationLoadedRows | undefined {
  if (!snapshot || patchesByThreadKey.size === 0) return snapshot;
  let nextRows: Map<string, NavigationPresentedThread> | undefined;
  for (const [threadKey, patches] of patchesByThreadKey) {
    const existing = snapshot.threadRows.get(threadKey);
    if (!existing) continue;
    let updated = existing;
    for (const patch of patches) {
      updated = applyThreadFieldPatch(updated, patch);
    }
    if (updated === existing) continue;
    nextRows ??= new Map(snapshot.threadRows);
    nextRows.set(threadKey, updated);
  }
  return nextRows ? { ...snapshot, threadRows: nextRows } : snapshot;
}
