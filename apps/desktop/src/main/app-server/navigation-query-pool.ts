import { admittedDetails, admittedQueues } from "./detail-admission";
import type { DescribeResult } from "../../shared/pwf3-navigation";
import { requestMap } from "@pwragent/federation/pwf3-navigation/wire";
import { registeredProjection } from "@pwragent/federation/pwf3-navigation/rpc";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { CollectionRead, CollectionResponse, Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import type { CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import {
  createCollectionService, MAX_PWF3_PROJECTION_BYTES, MAX_RETAINED_PWF3_PROJECTION_BYTES, retainedPwf3ProjectionBytes,
} from "./pwf3-collection-service";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationDiagnosticCause } from "../../shared/navigation-diagnostic-cause";
import { listingDiagnostics, listingRequestFields } from "../diagnostics/listing-diagnostics";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationIdentity,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationSelectedDetailResponse,
  NavigationLaunchpadConfigResponse,
  NavigationQueueProjection,
} from "@pwragent/shared/contracts/navigation";
import type { ListScheduledThreadActionsResponse } from "@pwragent/shared/contracts/scheduled-thread-actions";
import { isThreadLinkNavigationQuery, NAVIGATION_QUERY_MAX_RESULT_BYTES } from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD } from "@pwragent/shared/navigation-query-events";
import {
  NAVIGATION_REMOTE_OWNER_MAX_BYTES,
  navigationPageFits,
  navigationQueryPageBudgetBytes,
  navigationQueueProjectionBudgetBytes,
  navigationSelectedDetailBudgetBytes,
} from "@pwragent/shared/navigation-remote-owner";
import { isExplicitSettledPrRequest, navigationQueryKey } from "@pwragent/owner-core/navigation-query-projection";
import { getMainLogger } from "../log";
import { NavigationQueryError } from "./navigation-query-store";
import { isArchivePlanningQuery, navigationQueryShowsStacks } from "./navigation-query-stack-demand";

const MAX_QUERIES = 8;
const LOCAL_RESERVED_QUERIES = 2;
const MAX_EXACT_RESOURCES = 32;
const MAX_ACTIVE_READS = 8;
// Reserve enough serialized backing for each active projection, plus the
// shared continuation cache. A projection keeps its slot until it settles.
const MAX_ACTIVE_PWF3_PROJECTIONS = (64 * 1024 * 1024 - MAX_RETAINED_PWF3_PROJECTION_BYTES) / MAX_PWF3_PROJECTION_BYTES;
const LOCAL_RESERVED_ACTIVE_READS = 2;
// Each query can hold one physical slot. A viewer can spend four slots on
// passive links and two more on explicit remote cards. Those six outbound
// waits must leave room for owner reads when two peers call each other.
const THREAD_LINK_QUERY_LIMITS = { passive: 4, incoming: 2, "outbound-demand": 2 } as const;
type ThreadLinkAdmission = keyof typeof THREAD_LINK_QUERY_LIMITS;
const DEADLINE_MS = 10_000;
const MAX_PENDING_READS = 256;
const MAX_CONSUMERS = 256;
const NON_LINK_ADMISSION_RESERVE = 32;
const INTERACTIVE_ADMISSION_RESERVE = 16;
const DEFAULT_SLOW_READ_THRESHOLD_MS = 2_000;
const BUSY_WARNING_COOLDOWN_MS = 1_000;
const navigationPoolLog = getMainLogger("pwragent:navigation-pool");

export type NavigationQueryPoolOptions = {
  slowReadThresholdMs?: number;
  onDiagnosticWarning?: (message: string, fields: Record<string, unknown>) => void;
};

type Pwf3ReadResult = DescribeResult | { result: Pwf3IpcResult<CollectionResponse>; encodedPage?: Uint8Array } | bigint;
type ExactResources = {
  detail: NavigationSelectedDetailResponse;
  launchpad: NavigationLaunchpadConfigResponse;
  queue: NavigationQueueProjection;
  scheduled: ListScheduledThreadActionsResponse;
  pwf3Collection: Pwf3ReadResult;
};
type Result = NavigationQueryPage | ExactResources[keyof ExactResources];
type Load<T extends Result> = (options: { signal: AbortSignal; deadlineAt: number }) => Promise<T>;
type Read = {
  controller: AbortController;
  promise: Promise<Result>;
  startedAt?: number;
  /** The invalidation sequence its load began under; unset while it waits for admission. */
  loadedAt?: number;
  ownerCancelled?: boolean;
};

type Query = {
  kind: "query" | keyof ExactResources;
  queryKind?: NavigationQueryRequest["query"]["kind"] | keyof ExactResources;
  threadLinkAdmission?: ThreadLinkAdmission;
  ownerKey: string;
  threadKey?: string;
  active: boolean;
  invalidationSequence: number;
  summaryRevision?: number;
  consumers: Set<string>;
  /** The read each operation's new readers join. */
  reads: Map<string, Read>;
  /** Reads an invalidation overtook. They finish only for the readers they already have. */
  overtaken: Set<Read>;
};

function readsOf(query: Query): Read[] {
  return [...query.reads.values(), ...query.overtaken];
}

function ownerKey(target?: FederationTarget): string {
  return JSON.stringify(target?.scope === "remote" ? ["remote", target.instanceId] : ["local"]);
}

const LOCAL_OWNER_KEY = ownerKey(undefined);

function isRemoteOwnerKey(key: string): boolean {
  return key !== LOCAL_OWNER_KEY;
}

function threadLinkAdmission(request: NavigationQueryRequest, fromPeer: boolean): ThreadLinkAdmission | undefined {
  if (!isThreadLinkNavigationQuery(request)) return undefined;
  if (request.readReason === "demand") {
    return !fromPeer && request.federationTarget?.scope === "remote" ? "outbound-demand" : undefined;
  }
  return fromPeer ? "incoming" : "passive";
}

function navigationReadCancelled(): NavigationQueryError {
  // Capacity waiters and throwIfAborted propagate the signal reason directly,
  // before waitForRead can translate cancellation for the quiet IPC path.
  return new NavigationQueryError("navigation_busy", "Navigation read cancelled or its deadline expired.");
}

/** Process-owned query admission and cancellation shared by native windows. */
export class NavigationQueryPool {
  private readonly collections = createCollectionService();
  private readonly queries = new Map<string, Query>();
  private readonly wakeups = new Set<() => void>();
  private readonly admissions = new Map<string, Set<{ key: string; controller: AbortController }>>();
  private readonly admissionsByOwner = new Map<string, Set<AbortController>>();
  private readonly consumerKeys = new Map<string, { key: string }>();
  private readonly slowReadThresholdMs: number;
  private readonly onDiagnosticWarning: (message: string, fields: Record<string, unknown>) => void;
  private lastBusyWarningAt = Number.NEGATIVE_INFINITY;
  private activeReads = 0;
  private remoteActiveReads = 0;
  private activePwf3Projections = 0;
  private pendingReads = 0;
  private pendingAdmissions = 0;
  private nextPwf3Consumer = 0;

  constructor(options: NavigationQueryPoolOptions = {}) {
    this.slowReadThresholdMs = options.slowReadThresholdMs ?? DEFAULT_SLOW_READ_THRESHOLD_MS;
    this.onDiagnosticWarning = options.onDiagnosticWarning
      ?? ((message, fields) => navigationPoolLog.warn(message, fields));
  }

  readCollection(request: CollectionRead, sources: CollectionSources, peerId?: string,
    encodedPage?: (bytes: Uint8Array) => void, projection?: number) {
    return this.collections.read(peerId === undefined ? "local" : "federation:" + peerId, request, sources,
      encodedPage, peerId !== undefined, projection);
  }

  async readPwf3<T extends Pwf3ReadResult>(peerId: string | undefined, request: CollectionRead, signal: AbortSignal, load: Load<T>,
    selection?: { queue?: boolean; projection: number; git: boolean; stackLayers: boolean; thread: { backend: string; threadId: string } }): Promise<T> {
    signal.throwIfAborted();
    const scopeKey = peerId === undefined ? "local" : `federation:${peerId}`;
    const kind = "pwf3Collection";
    const scope = encodeCbor([request.collection_id, request.scope_params]).toString("base64");
    const consumerId = `pwf3:${++this.nextPwf3Consumer}`;
    const release = () => this.release(consumerId);
    signal.addEventListener("abort", release, { once: true });
    try {
      return await this.readOperation({ kind, queryKind: selection?.queue ? "queue" : kind, scopeKey, ownerKey: ownerKey(), consumerId,
        key: JSON.stringify([kind, scopeKey, scope, selection?.projection, selection?.git]),
        threadKey: selection && JSON.stringify([selection.thread.backend, selection.thread.threadId]),
        detailResource: selection?.stackLayers ? "stackLayers" : undefined,
        operationKey: selection?.queue
          ? encodeCbor([registeredProjection(request), requestMap(request)]).toString("base64")
          : selection ? "selected" : consumerId, load });
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }

  async read(params: {
    consumerId: string;
    /** Authenticated owner-side request scope; never taken from query payloads. */
    scopeKey?: string;
    /** Only partitions in-flight work. Cursor and Attention scope stay bound to the principal. */
    connectionId?: number;
    request: NavigationQueryRequest;
    summaryRevision?: number;
    load: Load<NavigationQueryPage>;
  }): Promise<NavigationQueryPage> {
    const fromPeer = params.scopeKey?.startsWith("federation:") === true;
    const admission = threadLinkAdmission(params.request, fromPeer);
    return listingDiagnostics.trace("navigation", { ...listingRequestFields(params.request),
      ...(fromPeer ? { source: "owner" as const } : {}),
    }, () => this.readOperation({
      ...params,
      kind: "query",
      queryKind: params.request.query.kind,
      consumer: params.request.consumer,
      threadLinkAdmission: admission,
      ownerKey: ownerKey(params.request.federationTarget),
      // Only share a page with requests for the same stack projection. A
      // remote card must also reach the peer as demand beside a passive RPC.
      key: JSON.stringify(["query", params.scopeKey ?? "renderer", params.request.federationTarget ?? { scope: "local" },
        admission === "outbound-demand",
        isExplicitSettledPrRequest(params.request),
        navigationQueryShowsStacks(params.request.query, params.request.consumer),
        isArchivePlanningQuery(params.request),
        navigationQueryKey(params.request)]),
      operationKey: JSON.stringify([params.connectionId ?? null, params.request.cursor ?? null, params.request.anchor ?? null,
        params.request.completeBaselineRevision ?? null, params.request.retainedRange ?? null, params.request.pageSize ?? 100]),
      deadlineAt: params.request.deadlineAt,
    }));
  }

  readExact<K extends Exclude<keyof ExactResources, "pwf3Collection">>(params: {
    kind: K;
    consumerId: string;
    scopeKey?: string;
    owner?: FederationTarget;
    ref?: NavigationIdentity;
    /** Includes the explicit owner and exact identity, without conditional revision or cursor. */
    identity: string;
    operation: string;
    deadlineAt?: number;
    detailResource?: "stackLayers";
    load: Load<ExactResources[K]>;
  }): Promise<ExactResources[K]> {
    return this.readOperation({ ...params, queryKind: params.kind, ownerKey: ownerKey(params.owner),
      threadKey: params.ref ? JSON.stringify([params.ref.backend, params.ref.threadId]) : undefined,
      key: JSON.stringify([params.kind, params.scopeKey ?? "renderer", ownerKey(params.owner), params.identity]), operationKey: params.operation });
  }

  private reportDiagnostic(
    message: "slow navigation query" | "navigation query busy",
    fields: Record<string, unknown>,
  ): void {
    if (message === "navigation query busy") {
      const now = Date.now();
      if (now - this.lastBusyWarningAt < BUSY_WARNING_COOLDOWN_MS) return;
      this.lastBusyWarningAt = now;
    }
    this.onDiagnosticWarning(message, fields);
  }

  private async readOperation<T extends Result>(params: {
    kind: Query["kind"];
    queryKind?: Query["queryKind"];
    consumer?: string;
    scopeKey?: string;
    summaryRevision?: number;
    threadLinkAdmission?: ThreadLinkAdmission;
    detailResource?: "stackLayers";
    ownerKey: string;
    threadKey?: string;
    consumerId: string;
    key: string;
    operationKey: string;
    deadlineAt?: number;
    load: Load<T>;
  }): Promise<T> {
    const startedAt = Date.now();
    let observedRead: Read | undefined;
    const fromFederation = params.scopeKey?.startsWith("federation:") === true;
    const origin = fromFederation ? "federation" : "local";
    const requester = fromFederation ? params.scopeKey!.slice("federation:".length) : "local";
    const diagnosticFields = (outcome: "ok" | "error", extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      kind: params.kind,
      origin,
      requester,
      ...(params.queryKind ? { queryKind: params.queryKind } : {}),
      ...(params.consumer ? { consumer: params.consumer } : {}),
      ...(params.detailResource ? { detailResource: params.detailResource } : {}),
      elapsedMs: Math.max(0, Date.now() - startedAt),
      ...(observedRead?.startedAt !== undefined ? { waitMs: Math.max(0, observedRead.startedAt - startedAt) } : {}),
      activeReads: this.activeReads,
      pendingReads: this.pendingReads,
      queries: this.queries.size,
      outcome,
      ...extra,
    });
    const observe = <V>(work: Promise<V>, wasCancelledByConsumer: () => boolean): Promise<V> =>
      work.then((value) => {
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= this.slowReadThresholdMs) {
          this.reportDiagnostic("slow navigation query", diagnosticFields("ok"));
        }
        if (params.queryKind === "queue" && wasCancelledByConsumer()) throw navigationReadCancelled();
        return value;
      }, (error: unknown) => {
        const elapsedMs = Date.now() - startedAt;
        if (observedRead?.ownerCancelled) {
          throw error;
        }
        if (error instanceof NavigationQueryError && error.code === "navigation_busy" && !wasCancelledByConsumer()) {
          this.reportDiagnostic("navigation query busy", diagnosticFields("error", { reason: error.message }));
        } else if (elapsedMs >= this.slowReadThresholdMs && !wasCancelledByConsumer()) {
          this.reportDiagnostic("slow navigation query", diagnosticFields("error"));
        }
        throw error;
      });
    const reserve = params.threadLinkAdmission === "passive" ? NON_LINK_ADMISSION_RESERVE
      : params.threadLinkAdmission === "incoming" ? INTERACTIVE_ADMISSION_RESERVE : 0;
    if ((!this.consumerKeys.has(params.consumerId) && this.consumerKeys.size >= MAX_CONSUMERS - reserve)
      || this.pendingReads + this.pendingAdmissions >= MAX_PENDING_READS - reserve) {
      const error = new NavigationQueryError("navigation_busy", "Navigation demand budget is occupied.");
      this.reportDiagnostic("navigation query busy", diagnosticFields("error", { reason: error.message }));
      throw error;
    }
    if (params.deadlineAt !== undefined && !Number.isFinite(params.deadlineAt)) {
      throw new NavigationQueryError("navigation_invalid_request", "Navigation deadline must be finite.");
    }
    const deadlineAt = Math.min(params.deadlineAt ?? Infinity, Date.now() + DEADLINE_MS);
    if (deadlineAt <= Date.now()) {
      const error = new NavigationQueryError("navigation_busy", "Navigation read deadline expired.");
      this.reportDiagnostic("navigation query busy", diagnosticFields("error", { reason: error.message }));
      throw error;
    }
    const key = params.key;
    // A token may be released and reacquired while a sibling still needs
    // the old load. Only the original registration may receive that result.
    const previous = this.consumerKeys.get(params.consumerId);
    const registration = previous?.key === key ? previous : { key };
    this.consumerKeys.set(params.consumerId, registration);
    // One consumer token owns one canonical query. Changing a search or exact
    // selection cancels superseded queued admissions and releases the previous
    // query instead of retaining every edit.
    const existingAdmissions = this.admissions.get(params.consumerId);
    if (existingAdmissions) {
      for (const pendingAdmission of existingAdmissions) {
        if (pendingAdmission.key !== key) {
          pendingAdmission.controller.abort(navigationReadCancelled());
        }
      }
    }
    let releasedOther = false;
    for (const [otherKey, other] of this.queries) {
      if (otherKey === key || !other.consumers.delete(params.consumerId)) continue;
      if (other.consumers.size === 0) {
        releasedOther = true;
        for (const read of readsOf(other)) {
          if (other.kind === "query" && !read.controller.signal.aborted) listingDiagnostics.link("owner-page", "cancel", read.promise);
          read.controller.abort(navigationReadCancelled());
        }
      }
    }
    if (releasedOther) {
      this.evictUnused();
      this.wake();
    }
    const admission = new AbortController();
    const admissionEntry = { key, controller: admission };
    const admissions = this.admissions.get(params.consumerId) ?? new Set<{ key: string; controller: AbortController }>();
    admissions.add(admissionEntry);
    this.admissions.set(params.consumerId, admissions);
    this.pendingAdmissions += 1;
    const ownerAdmissions = this.admissionsByOwner.get(params.ownerKey) ?? new Set<AbortController>();
    ownerAdmissions.add(admission);
    this.admissionsByOwner.set(params.ownerKey, ownerAdmissions);
    let query = this.queries.get(key);
    try {
      while (!query) {
        this.evictUnused();
        const isQuery = params.kind === "query";
        const isRemote = isRemoteOwnerKey(params.ownerKey);
        const entries = [...this.queries.values()].filter((entry) => (entry.kind === "query") === isQuery);
        const linkAdmission = params.threadLinkAdmission;
        const linkLimitReached = linkAdmission !== undefined
          && entries.filter((entry) => entry.threadLinkAdmission === linkAdmission).length >= THREAD_LINK_QUERY_LIMITS[linkAdmission];
        // Local queries keep reserved headroom so stalled remote peers cannot
        // occupy the entire pool and starve local sidebar reads.
        const remoteCount = entries.filter((entry) => isRemoteOwnerKey(entry.ownerKey)).length;
        const localCount = entries.length - remoteCount;
        const localLimitReached = isQuery && !isRemote && localCount >= MAX_QUERIES;
        const queryLimitReached = isQuery
          ? isRemote
            ? entries.length >= MAX_QUERIES
            : localLimitReached
              || entries.length >= MAX_QUERIES + Math.min(remoteCount, LOCAL_RESERVED_QUERIES)
          : entries.length >= MAX_EXACT_RESOURCES;
        const atLimit = linkLimitReached || queryLimitReached;
        if (atLimit) {
          // Mounted views own their displayed pages and owner cursors. An idle
          // process cache entry must not reserve admission for their lifetime.
          // Preserve consumer leases separately so eviction cannot bypass the
          // consumer budget or cancel physical work still in progress.
          let evicted = false;
          for (const [idleKey, idle] of this.queries) {
            if ((idle.kind === "query") !== isQuery
              || (linkLimitReached && idle.threadLinkAdmission !== linkAdmission)
              || (localLimitReached && isRemoteOwnerKey(idle.ownerKey))
              || idle.active || idle.reads.size || idle.overtaken.size) continue;
            this.queries.delete(idleKey);
            evicted = true;
            break;
          }
          if (evicted) continue;
        }
        if (!atLimit) {
          query = { kind: params.kind, queryKind: params.queryKind, threadLinkAdmission: linkAdmission,
            ownerKey: params.ownerKey, threadKey: params.threadKey,
            active: false, invalidationSequence: 0, consumers: new Set(), reads: new Map(), overtaken: new Set() };
          this.queries.set(key, query);
          // A passive caller already waiting for the same local query can
          // join this read as soon as the opened card admits it.
          if (!linkAdmission && params.consumer === "exact-link" && params.queryKind === "exact") this.wake();
          break;
        }
        try {
          await this.waitForCapacity(deadlineAt, admission.signal);
          // Re-check cancellation after waking: release(), cancelOwner(), or a
          // consumer query switch may have aborted this admission in the same
          // turn after wake() resolved the waiter promise.
          admission.signal.throwIfAborted();
        } catch (error) {
          if (error instanceof NavigationQueryError && error.code === "navigation_busy" && !admission.signal.aborted) {
            this.reportDiagnostic("navigation query busy", diagnosticFields("error", { reason: error.message }));
          }
          throw error;
        }
        query = this.queries.get(key);
      }
    } finally {
      admissions.delete(admissionEntry);
      this.pendingAdmissions -= 1;
      if (admissions.size === 0) this.admissions.delete(params.consumerId);
      ownerAdmissions.delete(admission);
      if (ownerAdmissions.size === 0) this.admissionsByOwner.delete(params.ownerKey);
    }
    if (params.summaryRevision !== undefined && params.summaryRevision > (query.summaryRevision ?? 0)) {
      query.summaryRevision = params.summaryRevision;
      query.invalidationSequence++;
    }
    query.consumers.add(params.consumerId);
    const consumerLeft = (): boolean => this.consumerKeys.get(params.consumerId) !== registration;
    const operationKey = params.operationKey;
    let pending = query.reads.get(operationKey);
    // A read whose load began before an invalidation still finishes for the
    // readers it has. Later readers share one follow-up that starts after it,
    // so an operation has at most one read loading and one waiting.
    if (pending?.loadedAt !== undefined && pending.loadedAt !== query.invalidationSequence) {
      query.reads.delete(operationKey);
      query.overtaken.add(pending);
      pending = undefined;
    }
    // Keys are constructed by the typed public entry points and partition result kinds.
    if (pending && !pending.controller.signal.aborted) {
      observedRead = pending;
      if (params.kind === "query") listingDiagnostics.link("navigation", "coalesced", pending.promise);
      this.pendingReads += 1;
      // An early waiter deadline does not detach its Promise continuation.
      // Keep that backing charged until the shared logical read settles.
      const release = (): void => { this.pendingReads -= 1; this.wake(); };
      void pending.promise.then(release, release);
      return observe(this.waitForRead(pending.promise, deadlineAt) as Promise<T>, consumerLeft);
    }
    const read: Read = { controller: new AbortController(), promise: undefined as unknown as Promise<Result> };
    observedRead = read;
    const retainedQuery = query;
    this.pendingReads += 1;
    const fetch = () => this.fetch({
      read,
      deadlineAt,
      load: params.load,
      query: retainedQuery,
    });
    const execution = params.kind === "query" ? listingDiagnostics.trace("owner-page", {}, fetch) : fetch();
    const promise = execution.finally(() => {
      this.pendingReads -= 1;
      if (retainedQuery.reads.get(operationKey) === read) retainedQuery.reads.delete(operationKey);
      retainedQuery.overtaken.delete(read);
      this.evictUnused();
      this.wake();
    });
    read.promise = promise;
    if (params.kind === "query") listingDiagnostics.remember(promise, execution);
    query.reads.set(operationKey, read);
    return observe(promise as Promise<T>, consumerLeft);
  }

  invalidateQueryOwner(target?: FederationTarget, reason?: NavigationDiagnosticCause, trigger?: string, event?: AgentEvent): void {
    listingDiagnostics.record("navigation", "invalidate", { ...listingDiagnostics.launchFields(event, target?.scope === "remote" ? target.instanceId : undefined),
      reason, trigger, source: target?.scope === "remote" ? "remote" : "local" });
    const owner = ownerKey(target);
    const notification = event?.notification;
    const enrichment = notification?.method === NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD
      || (notification?.method === "navigation/invalidated" && notification.params.sourceMethod === NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD);
    for (const query of this.queries.values()) {
      if (query.kind !== "query" || query.ownerKey !== owner) continue;
      if (enrichment && query.queryKind === "directory-index") continue;
      // A read already loading finishes for its own readers but stops
      // admitting new ones; a post-event refresh gets a read built after it.
      query.invalidationSequence += 1;
    }
    this.wake();
  }

  invalidateExactOwner(target?: FederationTarget, ref?: NavigationIdentity, kind?: keyof ExactResources): void {
    const owner = ownerKey(target);
    const thread = ref ? JSON.stringify([ref.backend, ref.threadId]) : undefined;
    for (const query of this.queries.values()) {
      const resource = query.kind === "pwf3Collection" && query.threadKey
        ? query.queryKind === "queue" ? "queue" : "detail" : query.kind;
      if (resource === "query" || query.ownerKey !== owner || (kind && resource !== kind)) continue;
      if (thread && query.threadKey !== thread) continue;
      // Canonical changes invalidate the result, not the consumer's demand.
      // A loading read still finishes for its readers rather than rejecting
      // mounted configuration/FIFO readers as though the operator had
      // cancelled them; readers admitted after the change get a new read.
      query.invalidationSequence += 1;
    }
    this.wake();
  }

  /**
   * Immediately abort all in-flight and queued reads for a disconnected remote
   * owner so they release admission slots instead of blocking until deadline.
   */
  cancelOwner(target: FederationTarget, reason?: Error): void {
    const owner = ownerKey(target);
    const abortReason = reason ?? navigationReadCancelled();
    for (const admission of this.admissionsByOwner.get(owner) ?? []) {
      admission.abort(abortReason);
    }
    for (const query of this.queries.values()) {
      if (query.ownerKey !== owner) continue;
      query.invalidationSequence += 1;
      for (const read of readsOf(query)) {
        read.ownerCancelled = true;
        if (query.kind === "query" && !read.controller.signal.aborted) {
          listingDiagnostics.link("owner-page", "cancel", read.promise);
        }
        read.controller.abort(abortReason);
      }
    }
    this.evictUnused();
    this.wake();
  }

  release(consumerId: string): void {
    this.consumerKeys.delete(consumerId);
    for (const admission of this.admissions.get(consumerId) ?? []) admission.controller.abort(navigationReadCancelled());
    for (const query of this.queries.values()) {
      query.consumers.delete(consumerId);
      if (query.consumers.size === 0) {
        for (const read of readsOf(query)) {
          if (query.kind === "query" && !read.controller.signal.aborted) listingDiagnostics.link("owner-page", "cancel", read.promise);
          read.controller.abort(navigationReadCancelled());
        }
      }
    }
    this.evictUnused();
    this.wake();
  }

  getBudgetUsage(): { queries: number; exactResources: number; retainedBytes: number; activeReads: number } {
    const queries = [...this.queries.values()].filter((query) => query.kind === "query").length;
    return { queries, exactResources: this.queries.size - queries, retainedBytes: retainedPwf3ProjectionBytes(), activeReads: this.activeReads };
  }

  private async fetch<T extends Result>(params: {
    read: Read;
    deadlineAt: number;
    load: Load<T>;
    query: Query;
  }): Promise<T> {
    const { signal } = params.read.controller;
    const isRemote = isRemoteOwnerKey(params.query.ownerKey);
    const isPwf3 = params.query.kind === "pwf3Collection";
    // A query has one owner read, including requests for different pages.
    // Local reads keep reserved headroom above stalled remote reads so remote
    // 10s deadlines cannot starve local sidebar navigation.
    const capacityBlocked = (): boolean => {
      if (params.query.active || (isPwf3 && this.activePwf3Projections >= MAX_ACTIVE_PWF3_PROJECTIONS)) return true;
      if (isRemote) return this.activeReads >= MAX_ACTIVE_READS;
      const localActiveReads = this.activeReads - this.remoteActiveReads;
      return localActiveReads >= MAX_ACTIVE_READS
        || this.activeReads >= MAX_ACTIVE_READS + Math.min(this.remoteActiveReads, LOCAL_RESERVED_ACTIVE_READS);
    };
    while (capacityBlocked()) {
      await this.waitForCapacity(params.deadlineAt, signal);
    }
    signal.throwIfAborted();
    this.activeReads += 1;
    if (isRemote) this.remoteActiveReads += 1;
    if (isPwf3) this.activePwf3Projections += 1;
    params.query.active = true;
    const timer = setTimeout(() => {
      if (params.query.kind === "query") listingDiagnostics.record("owner-page", "cancel");
      params.read.controller.abort(navigationReadCancelled());
    },
      Math.max(0, params.deadlineAt - Date.now()));
    const completion = (async () => {
      params.read.loadedAt = params.query.invalidationSequence;
      params.read.startedAt = Date.now();
      const load = () => params.load({ signal, deadlineAt: params.deadlineAt });
      const page = await (params.query.kind === "query" ? listingDiagnostics.trace("owner-read", {}, load) : load());
      signal.throwIfAborted();
      // Native collections account projected backing before encoding their
      // wire-bounded page. Their response can contain CBOR bigints and maps.
      if (params.query.kind === "queue" && admittedQueues.has(page as NavigationQueueProjection)) return page;
      if (isPwf3 || params.query.kind === "detail" && admittedDetails.has(page as NavigationSelectedDetailResponse)) return page;
      const isQuery = params.query.kind === "query";
      // The budget is the owner's content. Viewer-stamped metadata (`remoteOwner`,
      // remote `ref.ownerInstanceId`, and `thread.federation`) has its own cap.
      const ownerBytes = isQuery
        ? navigationQueryPageBudgetBytes(page as NavigationQueryPage)
        : isRemote && params.query.kind === "detail"
          ? navigationSelectedDetailBudgetBytes({ ...page as NavigationSelectedDetailResponse, codecBytes: undefined })
          : isRemote && params.query.kind === "queue"
            ? navigationQueueProjectionBudgetBytes({ ...page as NavigationQueueProjection, codecBytes: undefined })
            : Buffer.byteLength(JSON.stringify(page), "utf8");
      const viewerExactStampOverflow = isRemote
        && (params.query.kind === "detail" || params.query.kind === "queue")
        && Buffer.byteLength(JSON.stringify(page), "utf8") - ownerBytes > NAVIGATION_REMOTE_OWNER_MAX_BYTES;
      const fits = isQuery ? navigationPageFits(page as NavigationQueryPage, ownerBytes) : ownerBytes <= NAVIGATION_QUERY_MAX_RESULT_BYTES;
      if (!fits || viewerExactStampOverflow) {
        throw new NavigationQueryError("navigation_item_too_large", "Navigation page exceeds its result budget.");
      }
      if (params.read.loadedAt !== params.query.invalidationSequence) {
        // Its readers asked before the change and get this page. It is not
        // the query's current result; the follow-up's page replaces it.
        if (isQuery) listingDiagnostics.record("owner-page", "overtaken", { reason: "owner-invalidated" });
        return page;
      }
      // Callers own retained pages (NavigationQueryStore / window stores).
      // The pool owns only admission, single-flight coalescing, and cancellation;
      // retaining settled pages here leaks memory without ever serving a hit.
      return page;
    })().finally(() => {
      clearTimeout(timer);
      this.activeReads -= 1;
      if (isRemote) this.remoteActiveReads -= 1;
      if (isPwf3) this.activePwf3Projections -= 1;
      params.query.active = false;
      this.evictUnused();
      this.wake();
    });
    // Return by the deadline even if a local provider ignores cancellation.
    // Its physical slot remains occupied until that provider actually settles.
    return this.waitForRead(completion, params.deadlineAt, signal);
  }

  private waitForRead<T extends Result>(
    promise: Promise<T>,
    deadlineAt: number,
    signal?: AbortSignal,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = (): void => reject(
        signal?.aborted && signal.reason instanceof Error
          ? signal.reason
          : navigationReadCancelled(),
      );
      const timer = setTimeout(cancel, Math.max(0, deadlineAt - Date.now()));
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      promise.then(resolve, reject).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      });
    });
  }

  private evictUnused(): void {
    for (const [key, query] of this.queries) {
      if (query.consumers.size > 0 || query.reads.size > 0 || query.overtaken.size > 0 || query.active) continue;
      this.queries.delete(key);
    }
  }

  private wake(): void {
    for (const wakeup of this.wakeups) wakeup();
  }

  private waitForCapacity(deadlineAt: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (deadlineAt <= Date.now()) {
      return Promise.reject(new NavigationQueryError("navigation_busy", "Navigation admission deadline expired."));
    }
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.wakeups.delete(wake);
        signal?.removeEventListener("abort", abort);
      };
      const wake = (): void => { cleanup(); resolve(); };
      const abort = (): void => { cleanup(); reject(signal?.reason); };
      const timer = setTimeout(() => {
        cleanup();
        reject(new NavigationQueryError("navigation_busy", "Navigation admission deadline expired."));
      }, deadlineAt - Date.now());
      this.wakeups.add(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
}

let desktopNavigationQueryPool: NavigationQueryPool | undefined;

/** Native windows and owner-local query consumers share physical admission and backing. */
export function getDesktopNavigationQueryPool(): NavigationQueryPool {
  return desktopNavigationQueryPool ??= new NavigationQueryPool();
}

export function resetDesktopNavigationQueryPool(): void {
  desktopNavigationQueryPool?.invalidateQueryOwner();
  desktopNavigationQueryPool?.invalidateExactOwner();
  desktopNavigationQueryPool = undefined;
}
