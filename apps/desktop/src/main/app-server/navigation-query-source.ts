import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { ArchiveDisplayDemand } from "./archive-display-demand";
import { LiveNavigationIndex, type NavigationViewerProjection } from "./live-navigation-index";
import path from "node:path";
import { createHash } from "node:crypto";
import type { AppServerBackendScope, AppServerThreadSummary, LinkedDirectorySummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationDirectorySummary, NavigationIdentity, NavigationQueryRequest, NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildPullRequestStatusKey, buildThreadIdentityKey, NAVIGATION_INDEX_MAX_INPUT_BYTES, parseThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { navigationPathIdentity } from "@pwragent/shared/directory-navigation";
import { isWorkspaceHandoffDirectory } from "@pwragent/shared/navigation-state";
import {
  NAVIGATION_DIRECTORY_SET_CHANGED_METHOD,
  NAVIGATION_LIVE_INDEX_RECONCILED_METHOD,
  NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD,
  NAVIGATION_SIDEBAR_ENRICHMENT_MAX_ROWS,
  NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD,
  navigationPullRequestKeysMayMatch,
  normalizedNavigationPullRequestKey,
  navigationQueryEventRequiresRefresh,
  readNavigationSidebarEnrichmentRows,
} from "@pwragent/shared/navigation-query-events";
import { getDesktopBackendRegistry, type DesktopBackendRegistry } from "./backend-registry";
import { getLocalOpenQuestionThreadKeys } from "../operator-requests/open-question-thread-keys";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { createThreadSettlementReader } from "./thread-settlement-placement";
export { isExplicitSettledPrRequest } from "@pwragent/owner-core/navigation-query-projection";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { hydrateMissingLinkedDirectoriesFromSiblingRepos } from "@pwragent/owner-core/codex-app-server/thread-directory-fallback";
import { CODEX_THREAD_DISCOVERY_PAGE_SIZE } from "@pwragent/owner-core/codex-app-server/client";
import { compactNavigationDirectoryGitStatus, createNavigationQuerySnapshot, findLocalNavigationThread, navigationQuerySnapshotSharedThreads, navigationSettledThreadKeys, navigationSettledThreadResolver } from "@pwragent/owner-core/navigation-query-projection";
import type { NavigationPrValidationScope, NavigationPullRequestProjection } from "@pwragent/owner-core/navigation-query-store";
import { resolveScratchProjectsRoots } from "./scratch-projects";
import { buildNavigationIndexMessagingBindings } from "../messaging/messaging-bindings-snapshot";
import { readMessagingBindingsRevision } from "../messaging/named-messaging-bindings";
import { attachNavigationPrCiWatchMarks } from "./navigation-pr-watch-marks";
import { markHeldAndWaitingRows } from "./navigation-row-marks";
import { NAVIGATION_RETAINED_BYTE_BUDGET, NavigationIndexReadPool, type NavigationIndexCheckpoint } from "./navigation-index-read-pool";
import { isArchivePlanningQuery, navigationQueryShowsStacks } from "./navigation-query-stack-demand";
export { isArchivePlanningQuery, navigationQueryShowsStacks };
import { nextNavigationObservation } from "./navigation-observation-clock";
import { resolveNavigationWorktreeProjects } from "./navigation-worktree-projects";
import {
  canReuseLiveDirectorySet,
  DIRECTORY_SET_RECHECK_INTERVAL_MS,
  directorySetMayHaveChanged,
  NavigationDirectorySetAnnouncer,
} from "./navigation-directory-set-announcer";
import { listingDiagnostics } from "../diagnostics/listing-diagnostics";
import { getMainLogger } from "../log";
import { withCodexRequestActivity } from "../codex-app-server/request-activity";
import { PR_METADATA_PRIORITY, SharedPrMetadataRead, type PrMetadataDemand } from "../pr-status/pr-metadata-process";
import { getDesktopStackReader, stackMemberships, StackReadObservation } from "../stacks/stack-reader";
import type { StackCheckoutSource } from "../diagnostics/git-subprocess-diagnostics";
import {
  indexStackMembershipsByPosition, MAX_COMPACT_STACK_MEMBERSHIPS, STACK_DETAIL_REUSE_MS,
  type CompactStackMembership, type SelectedStackLayer, type StackSummary,
} from "@pwragent/shared/stacks/stack-status";
import { resolveLifecycleState, selectLeadPullRequest } from "@pwragent/shared/pull-request-rollup";
import { readNavigationCheckout, readNavigationCheckouts } from "../git-info/directory-store";

// Keep a bounded comparison candidate across nearby refreshes. The serving
// window and the provider/filesystem validation on its expiry still apply.
const indexReads = new NavigationIndexReadPool(1_000, 15_000);
const actionIndexReads = new NavigationIndexReadPool();

export function resetNavigationIndexReads(): void {
  indexReads.reset();
  actionIndexReads.reset();
}

const stackReader = getDesktopStackReader();
const navigationQueryLog = getMainLogger("pwragent:navigation-query");

export type StackPrRelevanceScope = {
  prKeys: ReadonlySet<string>;
  repositories: ReadonlySet<string>;
};

export function buildStackPrRelevanceScope(params: {
  prs?: readonly PrSummary[];
  repositories?: readonly string[];
  stackPrKeys?: readonly string[];
}): StackPrRelevanceScope {
  const prKeys = new Set<string>(params.stackPrKeys ?? []);
  const repositories = new Set<string>();
  for (const pr of params.prs ?? []) {
    const key = buildPullRequestStatusKey(pr);
    prKeys.add(key);
    const repo = normalizedPullRequestRepository(key);
    if (repo) repositories.add(repo);
  }
  for (const repository of params.repositories ?? []) {
    const repo = normalizedPullRequestRepository(repository);
    if (repo) repositories.add(repo);
  }
  return { prKeys, repositories };
}

function normalizedPullRequestRepository(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase();
  const fromPrKey = /^([^/#]+)\/([^/#]+(?:\/[^/#]+)+)#\d+$/.exec(trimmed);
  if (fromPrKey) {
    const [, provider, repository] = fromPrKey;
    const host = provider === "github" || provider === "gitlab" ? `${provider}.com` : provider;
    return `${host}/${repository}`;
  }
  const fromCatalog = /^([^/#]+):([^:/#]+(?:\/[^/#]+)+)$/.exec(trimmed);
  if (fromCatalog) {
    const [, provider, repository] = fromCatalog;
    const host = provider === "github" || provider === "gitlab" ? `${provider}.com` : provider;
    return `${host}/${repository}`;
  }
  return undefined;
}

function extractPullRequestEventKey(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const record = params as { prKey?: unknown; pr?: PrSummary };
  if (typeof record.prKey === "string" && record.prKey.trim()) return record.prKey.trim();
  const pr = record.pr;
  if (pr && typeof pr === "object"
    && typeof pr.provider === "string"
    && typeof pr.org === "string"
    && typeof pr.repo === "string"
    && typeof pr.number === "number") {
    return buildPullRequestStatusKey(pr);
  }
  return undefined;
}

function pullRequestStatusEventRelevant(params: unknown, scope: StackPrRelevanceScope | undefined): boolean {
  if (!scope) return true;
  const eventPrKey = extractPullRequestEventKey(params);
  if (!eventPrKey) return true;
  for (const key of scope.prKeys) {
    if (navigationPullRequestKeysMayMatch(key, eventPrKey)) return true;
  }
  const eventRepository = normalizedPullRequestRepository(eventPrKey);
  if (!eventRepository) return true;
  return scope.repositories.has(eventRepository);
}

/** Events that affect only viewer-mounted remote pins, never local owner membership or stacks. */
function viewerOnlyNavigationEvent(method: string): boolean {
  return method === "navigation/remoteThreadPins/changed"
    || method === "federation/peerStatus/changed";
}

/** A stacked index read is stale after this event; its stack inputs may have changed. */
export function stackIndexEventInvalidates(
  notification: { method: string; params?: unknown },
  prScope?: StackPrRelevanceScope,
  federationLocalOnly?: boolean,
): boolean {
  if (viewerOnlyNavigationEvent(notification.method)
    || notification.method === NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD) return false;
  if (notification.method === "navigation/invalidated") {
    const sourceMethod = (notification.params as { sourceMethod?: unknown } | undefined)?.sourceMethod;
    if ((federationLocalOnly && sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD)
      || sourceMethod === NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD) return false;
  }
  if (notification.method === "pullRequest/status/updated") {
    return pullRequestStatusEventRelevant(notification.params, prScope);
  }
  return navigationQueryEventRequiresRefresh(notification.method, notification.params);
}

/** Counts the events that invalidate stacked index reads, per registry. */
const stackInputEpochs = new WeakMap<DesktopBackendRegistry, { value: number }>();

function stackInputEpoch(registry: DesktopBackendRegistry): { value: number } | undefined {
  let epoch = stackInputEpochs.get(registry);
  if (epoch || !registry.onEvent) return epoch;
  const counter = { value: 0 };
  // One listener for the registry's lifetime, so no change is missed between
  // projections. Without events, nothing could say a projection went stale.
  registry.onEvent((event) => {
    const latest = latestStackProjections.get(registry);
    const overlayStore = getDesktopOverlayStore();
    // Only filter PR events against a projection that is still current; while
    // a newer scan is pending or running, conservatively invalidate.
    const prScope = latest
      && latest.epoch === counter.value
      && latest.overlayStore === overlayStore
      && latest.version === navigationIndexVersion(registry, overlayStore, false)
      ? latest.prScope
      : undefined;
    if (stackIndexEventInvalidates(event.notification, prScope, event.federationLocalOnly)) {
      counter.value++;
      const sidebar = sidebarStackReads.get(registry);
      if (sidebar) {
        for (const read of sidebar.reads.values()) read.pending?.controller.abort();
      }
    }
  });
  epoch = counter;
  stackInputEpochs.set(registry, epoch);
  return epoch;
}

type StackProjectionRecord = {
  displayStackKeys?: NavigationQueryIndex["displayStackKeys"];
  stacks: StackSummary[];
  settledThreads: ReadonlySet<string>;
  prScope?: StackPrRelevanceScope;
  overlayStore: object;
  /** The stack input epoch when the projection started reading. */
  epoch: number;
  version: string;
  completedAt: number;
};
const latestStackProjections = new WeakMap<DesktopBackendRegistry, StackProjectionRecord>();
const stackPrScopes = new WeakMap<NavigationQueryIndex, StackPrRelevanceScope>();

function navigationIndexVersion(
  registry: DesktopBackendRegistry,
  overlayStore: ReturnType<typeof getDesktopOverlayStore>,
  includeViewerTables = true,
): string {
  const sourceVersion = includeViewerTables
    ? overlayStore.readNavigationSourceVersion?.() ?? ""
    : overlayStore.readOwnerNavigationSourceVersion?.() ?? overlayStore.readNavigationSourceVersion?.() ?? "";
  return `${sourceVersion}|${registry.getStartupProviderRefreshStatus?.()?.state ?? ""}`;
}

/**
 * The newest projection, while no stack input has changed since it started
 * and it is younger than STACK_DETAIL_REUSE_MS. The row whose stack is being
 * expanded came from a projection at least that old, so the detail is never
 * staler than the row's own tag.
 */
function currentStackProjection(registry: DesktopBackendRegistry): StackProjectionRecord | undefined {
  const record = latestStackProjections.get(registry);
  const overlayStore = getDesktopOverlayStore();
  if (!record || record.overlayStore !== overlayStore || record.epoch !== stackInputEpochs.get(registry)?.value
    || record.version !== navigationIndexVersion(registry, overlayStore, false)) return undefined;
  const age = Date.now() - record.completedAt;
  return age >= 0 && age <= STACK_DETAIL_REUSE_MS ? record : undefined;
}

export function navigationPullRequestProjection(options: {
  kind: NavigationQueryRequest["query"]["kind"];
  signal?: AbortSignal;
  registry?: DesktopBackendRegistry;
  backgroundValidation?: boolean;
  backend?: AppServerBackendScope;
  explicitSettledDemand?: boolean;
}): NavigationPullRequestProjection {
  const priority = options.kind === "star-map" ? PR_METADATA_PRIORITY.background : PR_METADATA_PRIORITY.page;
  const verify = (batches: PrSummary[][], refs?: NavigationIdentity[], settled?: NavigationPrValidationScope) => {
    const registry = options.registry ?? getDesktopBackendRegistry();
    const demand = { signal: options.signal, priority: () => priority };
    const owner = liveOwners.get(registry);
    const localInventory = owner?.scopes.get("all")?.reference.deref()
      ?? owner?.scopes.get(options.backend ?? "all")?.reference.deref();
    const readPlacement = settled !== "cached-only" && !options.explicitSettledDemand && options.backend && options.backend !== "all"
      ? createThreadSettlementReader() : undefined;
    return Promise.all(batches.map((prs, i) => {
      const ref = refs?.[i];
      if (settled === "cached-only") return registry.canonicalizeNavigationPullRequests(prs, demand, false);
      if (!options.explicitSettledDemand && ref && !ref.ownerInstanceId) {
        if (settled?.has(buildThreadIdentityKey(ref.backend, ref.threadId)) || localInventory?.isThreadSettled(ref)) {
          return registry.canonicalizeNavigationPullRequests(prs, demand, false);
        }
        const placement = prs.length ? readPlacement?.(ref) : undefined;
        if (placement === "settled" || placement === "unknown") {
          return registry.canonicalizeNavigationPullRequests(prs, demand, false);
        }
      }
      return options.backgroundValidation
        ? readSidebarPullRequests(registry, prs, demand, ref)
        : registry.canonicalizeNavigationPullRequests(prs, demand);
    }));
  };
  return {
    verify,
    read: (threads, settled) => {
      options.signal?.throwIfAborted();
      const overlay = getDesktopOverlayStore();
      if (options.backgroundValidation) {
        const registry = options.registry ?? getDesktopBackendRegistry();
        const owner = liveOwners.get(registry);
        const live = owner?.overlay === overlay ? owner.scopes.get(options.backend ?? "all")?.reference.deref() : undefined;
        if (live) return verify(threads.map((ref) => live.attachments(ref)), threads, settled);
      }
      return verify(overlay.readNavigationPullRequests(threads), threads, settled);
    },
  };
}

const pendingSidebarNotifications = new WeakMap<DesktopBackendRegistry, Set<string> | null>();

function addSidebarEnrichmentKeys(target: Set<string>, keys: Iterable<string>): Set<string> | null {
  for (const key of keys) {
    target.add(key);
    if (target.size > NAVIGATION_SIDEBAR_ENRICHMENT_MAX_ROWS) return null;
  }
  return target;
}

function publishSidebarEnrichment(registry: DesktopBackendRegistry, keys?: Iterable<string>): void {
  const pending = pendingSidebarNotifications.get(registry);
  if (pending === null) return;
  pendingSidebarNotifications.set(registry, keys ? addSidebarEnrichmentKeys(pending ?? new Set(), keys) : null);
  if (pending) return;
  setImmediate(() => {
    const keys = pendingSidebarNotifications.get(registry);
    pendingSidebarNotifications.delete(registry);
    const rows = keys ? readNavigationSidebarEnrichmentRows([...keys].map(parseThreadIdentityKey)) : undefined;
    void registry.publishLocalEvent?.({ backend: "codex", notification: {
      method: NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD, params: rows ? { sidebarEnrichmentRows: rows } : {},
    } }).catch((error: unknown) => navigationQueryLog.warn("sidebar enrichment notification failed", { error: String(error) }));
  });
}

type SidebarPrProjection = {
  input?: PrSummary[];
  rows: PrSummary[];
  prKeys: Set<string>;
  epoch: number;
  verifiedEpoch: number;
  expiresAt: number;
};
type SidebarPrValidation = SidebarPrProjection & {
  pending?: boolean;
  /** Rows with a page based on this verdict, including readers of earlier cached results. */
  dependentRows: Set<string> | null;
};
type SidebarPrCache = {
  validations: Map<string, SidebarPrValidation>;
  statuses: Map<string, SidebarPrProjection>;
  byPr: Map<string, Set<SidebarPrProjection>>;
  checkouts: Map<string, { admitted: Set<string>; expiresAt: number }>;
};
const sidebarPrValidations = new WeakMap<DesktopBackendRegistry, SidebarPrCache>();
const SIDEBAR_PR_VALIDATION_REUSE_MS = 60_000;
const SIDEBAR_PR_VALIDATION_RETRY_MS = 3_000;
const MAX_SIDEBAR_PR_VALIDATIONS = 256;

const MAX_SIDEBAR_PR_STATUSES = 1024;

function indexSidebarPrProjection(cache: SidebarPrCache, entry: SidebarPrProjection, keys: Set<string>): void {
  for (const key of entry.prKeys) {
    const entries = cache.byPr.get(key);
    entries?.delete(entry);
    if (!entries?.size) cache.byPr.delete(key);
  }
  entry.prKeys = keys;
  for (const key of keys) {
    const entries = cache.byPr.get(key);
    if (entries) entries.add(entry);
    else cache.byPr.set(key, new Set([entry]));
  }
}

function sidebarPrCache(registry: DesktopBackendRegistry): SidebarPrCache {
  const existing = sidebarPrValidations.get(registry);
  if (existing) return existing;
  const cache: SidebarPrCache = { validations: new Map(), statuses: new Map(), byPr: new Map(), checkouts: new Map() };
  registry.onEvent?.(({ notification, navigationPullRequestKeyAliases }) => {
    if (notification.method !== "pullRequest/status/updated") return;
    const key = extractPullRequestEventKey(notification.params);
    const affected = new Set<SidebarPrProjection>();
    for (const value of [key, ...(navigationPullRequestKeyAliases ?? [])]) {
      const normalized = value && normalizedNavigationPullRequestKey(value);
      if (!normalized) {
        for (const entry of cache.validations.values()) affected.add(entry);
        for (const entry of cache.statuses.values()) affected.add(entry);
        break;
      }
      for (const entry of cache.byPr.get(normalized) ?? []) affected.add(entry);
    }
    for (const entry of affected) entry.epoch++;
  });
  sidebarPrValidations.set(registry, cache);
  return cache;
}

// These fields decide automatic attachment membership in filterStoredDiscoveredPullRequests.
// Status, CI and review updates can reuse the checkout verdict until its original expiry.
function checkoutBinding(pr: PrSummary): string {
  const source = pr.sourceRepository ?? pr;
  return JSON.stringify([buildPullRequestStatusKey(pr), source.provider, source.org, source.repo,
    pr.explicitlyAttached, pr.linkedDirectoryPaths, pr.headRefName]);
}

function sidebarCheckoutProof(cache: SidebarPrCache, binding: string) {
  const proof = cache.checkouts.get(binding);
  return proof && proof.expiresAt > Date.now() ? proof : undefined;
}

async function readSidebarPrStatuses(registry: DesktopBackendRegistry, cache: SidebarPrCache, key: string,
  prs: PrSummary[], demand: PrMetadataDemand): Promise<PrSummary[]> {
  let entry = cache.statuses.get(key);
  if (!entry) {
    if (cache.statuses.size >= MAX_SIDEBAR_PR_STATUSES) {
      const [oldestKey, oldest] = cache.statuses.entries().next().value!;
      indexSidebarPrProjection(cache, oldest, new Set());
      cache.statuses.delete(oldestKey);
    }
    entry = { rows: [], prKeys: new Set(), epoch: 0, verifiedEpoch: -1, expiresAt: 0 };
    cache.statuses.set(key, entry);
    indexSidebarPrProjection(cache, entry, new Set(prs.map(buildPullRequestStatusKey)));
  }
  const { epoch } = entry;
  if (entry.expiresAt > Date.now() && entry.verifiedEpoch === epoch && isDeepStrictEqual(entry.input, prs)) return entry.rows;

  const rows = await registry.canonicalizeNavigationPullRequests(prs, demand, false);
  demand.signal?.throwIfAborted();
  if (cache.statuses.get(key) === entry && entry.epoch === epoch) {
    entry.input = prs;
    entry.rows = rows;
    entry.verifiedEpoch = epoch;
    entry.expiresAt = Date.now() + SIDEBAR_PR_VALIDATION_REUSE_MS;
    indexSidebarPrProjection(cache, entry, new Set([...prs, ...rows].map(buildPullRequestStatusKey)));
  }
  return rows;
}

async function readSidebarPullRequests(registry: DesktopBackendRegistry, prs: PrSummary[],
  demand: PrMetadataDemand, ref?: NavigationIdentity): Promise<PrSummary[]> {
  demand.signal?.throwIfAborted();
  if (!prs.length) return [];
  const cache = sidebarPrCache(registry);
  // A post-turn lookup can rewrite the stored snapshot with fresh status.
  // Reuse checkout verification while the attachment bindings are the same.
  const key = createHash("sha256").update(JSON.stringify(prs.map(checkoutBinding))).digest("base64url");
  // Explicit attachments and rows without checkout paths already have
  // membership. Cache their status without spending validation slots.
  if (prs.every((pr) => pr.explicitlyAttached || !pr.linkedDirectoryPaths?.length)) {
    return await readSidebarPrStatuses(registry, cache, key, prs, demand);
  }
  let validation = cache.validations.get(key);
  if (!validation) {
    if (cache.validations.size >= MAX_SIDEBAR_PR_VALIDATIONS) {
      const oldest = [...cache.validations].find(([, entry]) => !entry.pending);
      if (!oldest) return [];
      indexSidebarPrProjection(cache, oldest[1], new Set());
      cache.validations.delete(oldest[0]);
    }
    validation = { rows: [], prKeys: new Set(), epoch: 0, verifiedEpoch: -1, expiresAt: 0, dependentRows: new Set() };
    cache.validations.set(key, validation);
    indexSidebarPrProjection(cache, validation, new Set(prs.map(buildPullRequestStatusKey)));
  }
  const entry = validation;
  if (entry.dependentRows) {
    // Keep dependents across verdict expiry. A page that reused the old
    // verdict may stay mounted without joining the next background read.
    entry.dependentRows = ref && !ref.ownerInstanceId && ref.threadId.length <= 128
      ? addSidebarEnrichmentKeys(entry.dependentRows, [buildThreadIdentityKey(ref.backend, ref.threadId)]) : null;
  }
  const { epoch } = entry;
  if (entry.expiresAt > Date.now() && entry.verifiedEpoch === epoch && isDeepStrictEqual(entry.input, prs)) {
    return entry.rows;
  }

  // Warm reads see the latest registry status without waiting on Git. A
  // changed canonical binding still needs its own checkout verdict.
  const canonical = entry.input ? await registry.canonicalizeNavigationPullRequests(prs, demand, false) : undefined;
  demand.signal?.throwIfAborted();
  // Other reads can evict this entry during canonicalization. Its proof may
  // still answer this caller, but only a live cache entry can own index keys.
  const stillCached = cache.validations.get(key) === entry;
  const bindings = canonical?.map(checkoutBinding);
  const reusable = bindings && sidebarCheckoutProof(cache, JSON.stringify(bindings));
  if (canonical && reusable && entry.epoch === epoch) {
    const rows = canonical.filter((pr) => reusable.admitted.has(checkoutBinding(pr)));
    if (stillCached) {
      entry.input = prs;
      entry.rows = rows;
      entry.verifiedEpoch = epoch;
      entry.expiresAt = reusable.expiresAt;
      indexSidebarPrProjection(cache, entry, new Set([...prs, ...canonical].map(buildPullRequestStatusKey)));
    }
    return rows;
  }

  if (stillCached && !entry.pending && entry.epoch === epoch) {
    entry.pending = true;
    setImmediate(() => {
      let inconclusive = false;
      const demand = {
        priority: () => PR_METADATA_PRIORITY.background,
        signal: AbortSignal.timeout(30_000),
        onInconclusive: () => { inconclusive = true; },
      };
      void (async () => {
        const rows = canonical ?? await registry.canonicalizeNavigationPullRequests(prs, demand, false);
        const binding = JSON.stringify(bindings ?? rows.map(checkoutBinding));
        indexSidebarPrProjection(cache, entry, new Set([...prs, ...rows].map(buildPullRequestStatusKey)));
        const proof = sidebarCheckoutProof(cache, binding);
        const verified = proof ? rows.filter((pr) => proof.admitted.has(checkoutBinding(pr)))
          : await registry.canonicalizeNavigationPullRequests(rows, demand);
        if (entry.epoch !== epoch) { publishSidebarEnrichment(registry, entry.dependentRows ?? undefined); return; }
        entry.expiresAt = proof?.expiresAt ?? Date.now() + (inconclusive
          ? SIDEBAR_PR_VALIDATION_RETRY_MS : SIDEBAR_PR_VALIDATION_REUSE_MS);
        if (!proof && !inconclusive) {
          if (!cache.checkouts.has(binding) && cache.checkouts.size >= MAX_SIDEBAR_PR_VALIDATIONS) {
            cache.checkouts.delete(cache.checkouts.keys().next().value!);
          }
          cache.checkouts.set(binding, { admitted: new Set(verified.map(checkoutBinding)), expiresAt: entry.expiresAt });
        }
        if (!isDeepStrictEqual(entry.rows.map(checkoutBinding), verified.map(checkoutBinding))) {
          publishSidebarEnrichment(registry, entry.dependentRows ?? undefined);
        }
        entry.input = prs;
        entry.rows = verified;
        entry.verifiedEpoch = epoch;
      })().catch((error: unknown) => navigationQueryLog.warn("sidebar PR validation failed", { error: String(error) }))
        .finally(() => { entry.pending = false; });
    });
  }
  if (!canonical) return entry.rows;
  const admitted = new Set(entry.rows.map(checkoutBinding));
  return canonical.filter((pr) => admitted.has(checkoutBinding(pr)));
}

export function isSidebarDisplayQuery(request: NavigationQueryRequest): boolean {
  return request.consumer === "main-sidebar" && request.query.kind !== "group-members" && request.query.kind !== "star-map";
}

/** Captured at admission so a peer reading after a resume cannot join a pre-resume page load. */
export function nonLiveNavigationSummaryRevision(request: NavigationQueryRequest): number | undefined {
  if (isSidebarDisplayQuery(request) || request.federationTarget?.scope === "remote"
    || (request.backend && request.backend !== "all" && request.backend !== "codex")) return undefined;
  return getDesktopBackendRegistry().navigationDirectoryScope?.summaryCheckpoint();
}

const latestVisibilityScanByRegistry = new WeakMap<DesktopBackendRegistry, number>();
const sourceIds = new WeakMap<object, number>();
let nextSourceId = 0;
function sourceId(value: object): number {
  let id = sourceIds.get(value);
  if (id === undefined) { id = ++nextSourceId; sourceIds.set(value, id); }
  return id;
}

/** Time kept back from a caller's deadline to read and return the page. */
export const STARTUP_COVERAGE_WAIT_MARGIN_MS = 1_000;

/**
 * Archive planning reads (`group-members` and settings `settled: "only"` scans)
 * accept only complete coverage. While the startup provider check runs, every
 * index reports `checking`, so a read made in the first seconds after launch
 * was refused as incomplete. Such a read waits for the check to end, within
 * the caller's deadline less a margin. After that it answers as before, with
 * `checking` when the check is still running. Pin refreshes and sidebar queries
 * draw `checking` and can refresh on `navigation/providerThreads/refreshed`.
 */
export async function awaitStartupProviderCoverage(params: {
  query: { kind: string; settled?: string };
  consumer?: NavigationQueryRequest["consumer"];
  readReason?: NavigationQueryRequest["readReason"];
  deadlineAt?: number;
  registry?: Pick<DesktopBackendRegistry, "getStartupProviderRefreshStatus" | "onEvent">;
  signal?: AbortSignal;
}): Promise<void> {
  if (!isArchivePlanningQuery(params) || params.deadlineAt === undefined) return;
  const registry = params.registry ?? getDesktopBackendRegistry();
  const checking = () => registry.getStartupProviderRefreshStatus?.()?.state === "checking";
  const waitMs = params.deadlineAt - STARTUP_COVERAGE_WAIT_MARGIN_MS - Date.now();
  if (!checking() || waitMs <= 0) return;
  params.signal?.throwIfAborted();
  await new Promise<void>((resolve) => {
    let unsubscribe: (() => void) | undefined;
    const finish = () => {
      clearTimeout(timer);
      unsubscribe?.();
      params.signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    // The registry leaves `checking` before it emits the refreshed event.
    unsubscribe = registry.onEvent?.(() => { if (!checking()) finish(); });
    params.signal?.addEventListener("abort", finish, { once: true });
    if (!checking()) finish();
  });
  params.signal?.throwIfAborted();
}

/**
 * Build the complete compact membership index used by bounded navigation
 * reads. This intentionally does not hydrate queue entries, launchpad
 * environments, or any other selected-thread collection. Messaging bindings
 * are the exception: every row draws its binding chips and Unbind items from
 * them, so they come from one read of the active bindings. CI watch marks
 * come from one read of the active watches the same way.
 */
const plainSettledSnapshots = new WeakMap<NavigationQueryIndex, NavigationQueryIndex>();

function stripSidebarStackFields(index: NavigationQueryIndex): NavigationQueryIndex {
  const cached = plainSettledSnapshots.get(index);
  if (cached) return cached;
  const hasStackFields = index.stacks !== undefined
    || index.threads.some((row) => row.stackMemberships !== undefined || row.stackLeadPrKey !== undefined);
  const plain = hasStackFields
    ? createNavigationQuerySnapshot({
        ...index,
        stacks: undefined,
        displayStackKeys: undefined,
        threads: index.threads.map((row) => {
          if (row.stackMemberships === undefined && row.stackLeadPrKey === undefined) return row;
          const { stackMemberships: _members, stackLeadPrKey: _lead, ...rest } = row;
          return rest;
        }),
      })
    : index;
  plainSettledSnapshots.set(index, plain);
  return plain;
}

/**
 * Check whether any thread in a sparse Federation subscription may reference a
 * PR key (either via raw stored PR attachments or a bound stack). Conservatively
 * returns `true` when owner storage is unavailable or keys are empty.
 */
export function subscribedThreadsMayReferencePullRequest(params: {
  registry?: DesktopBackendRegistry;
  threads: readonly NavigationIdentity[];
  prKeys: readonly string[];
}): boolean {
  if (!params.threads.length) return false;
  if (!params.prKeys.length) return true;
  let overlayStore: ReturnType<typeof getDesktopOverlayStore> | undefined;
  try {
    overlayStore = getDesktopOverlayStore();
  } catch {
    return true;
  }
  if (!overlayStore) return true;
  let registry: DesktopBackendRegistry | undefined = params.registry;
  if (!registry) {
    try {
      registry = getDesktopBackendRegistry();
    } catch {
      registry = undefined;
    }
  }
  const owner = registry ? liveOwners.get(registry) : undefined;
  const live = owner?.overlay === overlayStore ? owner.scopes.get("all")?.reference.deref() : undefined;
  const settled = live?.readSettled();
  const fallbackRefs: NavigationIdentity[] = [];
  const prListMatches = (prs: readonly PrSummary[] | undefined) => Boolean(prs?.some((pr) => {
    const candidate = buildPullRequestStatusKey(pr);
    return params.prKeys.some((key) => navigationPullRequestKeysMayMatch(candidate, key));
  }));
  const latestStacks = registry ? latestStackProjections.get(registry) : undefined;
  const freshStacks = registry
    && latestStacks
    && latestStacks.prScope
    && latestStacks.overlayStore === overlayStore
    && latestStacks.epoch === stackInputEpochs.get(registry)?.value
    && latestStacks.version === navigationIndexVersion(registry, overlayStore, false)
    ? latestStacks
    : undefined;
  let hasStackParticipant = false;
  for (const ref of params.threads) {
    if (settled && live?.hasPublishedThread(ref)) {
      if (prListMatches(live.attachments(ref))) return true;
      const row = live.publishedRow(ref);
      if (row && isStackCandidateThread(row)) {
        if (!freshStacks) return true;
        hasStackParticipant = true;
      }
    } else {
      fallbackRefs.push(ref);
    }
  }
  if (fallbackRefs.length) {
    const batches = overlayStore.readNavigationPullRequests(fallbackRefs);
    for (const prs of batches) {
      if (prListMatches(prs)) return true;
    }
    if (!freshStacks) return true;
    hasStackParticipant = true;
  }
  if (hasStackParticipant) {
    if (params.prKeys.some((prKey) => pullRequestStatusEventRelevant({ prKey }, freshStacks?.prScope))) return true;
  }
  return false;
}

export async function loadLocalNavigationQueryIndex(params: {
  backend?: AppServerBackendScope;
  callerReason: string;
  /** A point read can supply a bounded source instead of starting a full inventory on a cold owner. */
  onCacheMiss?: () => Promise<NavigationQueryIndex>;
  /** A page reader requests archive enrichment on whichever index observation serves it. */
  archiveDisplay?: boolean | ArchiveDisplayDemand;
  /** List provider threads afresh rather than from the thread-list cache. */
  refreshProviders?: boolean;
  /** Display and coverage checks can use saved membership while discovery runs. */
  useSavedStartupInventory?: boolean;
  /** Reuse an already-complete LiveNavigationIndex snapshot in O(1) when available. */
  reuseSettledLive?: boolean;
  /** Actions that use checkout membership as authority need live Git verification. */
  requireVerifiedDirectories?: boolean;
  /** This caller renders thread stack membership. */
  includeStacks?: boolean;
  stackDetailRef?: NavigationIdentity;
  registry?: DesktopBackendRegistry;
  signal?: AbortSignal;
  /** Viewer projection shares this pass's fences, lifetime and byte budget.
   * The source identity separates viewer and owner inventories. Changes to
   * that source must publish a navigation invalidation through the registry.
   */
  viewer?: { source: object; project: (index: NavigationQueryIndex) => Promise<NavigationQueryIndex> };
  /** Cached live-index viewer projection used when `reuseSettledLive` hits. */
  viewerPins?: NavigationViewerProjection;
  /** Internal scope to keep a viewer's native stack lease independent of the owner's without re-scanning on remote pin churn. */
  stackLeaseScope?: object;
}): Promise<NavigationQueryIndex> {
  const archiveDisplay = params.archiveDisplay;
  const display = archiveDisplay instanceof ArchiveDisplayDemand ? archiveDisplay
    : archiveDisplay ? new ArchiveDisplayDemand(params.callerReason) : undefined;
  if (params.reuseSettledLive && !params.requireVerifiedDirectories && !params.refreshProviders && !params.includeStacks) {
    params.signal?.throwIfAborted();
    const registry = params.registry ?? getDesktopBackendRegistry();
    const overlayStore = getDesktopOverlayStore();
    const backend = params.backend ?? "all";
    if (registry.getStartupProviderRefreshStatus?.()?.state !== "checking") {
      const owner = liveOwners.get(registry);
      const scope = owner?.overlay === overlayStore ? owner.scopes.get(backend) : undefined;
      const live = scope?.reference.deref();
      if (owner && scope && live) {
        retainScopeOnRead(owner, backend, scope, live);
      }
      const settled = live
        ? await waitForSidebarRead(live.readComplete(display), params.signal)
        : undefined;
      if (settled) {
        if (params.viewerPins) {
          const projected = await waitForSidebarRead(
            live!.viewer(
              settled,
              params.viewerPins,
              overlayStore.readViewerNavigationSourceVersion?.() ?? overlayStore.readNavigationSourceVersion?.() ?? "",
              { allowStale: false },
            ),
            params.signal,
          );
          return stripSidebarStackFields(projected);
        }
        const plain = stripSidebarStackFields(settled);
        if (params.viewer) {
          return createNavigationQuerySnapshot(await waitForSidebarRead(params.viewer.project(plain), params.signal), undefined, plain);
        }
        return plain;
      }
    }
  }
  if (params.onCacheMiss) return params.onCacheMiss();
  return readNavigationQueryIndex(params, display);
}

const pinnedArchiveCandidates = new WeakMap<readonly NavigationThreadSummary[], ReadonlySet<string> | null>();

function activePinnedArchiveCandidates(threads: readonly NavigationThreadSummary[]): ReadonlySet<string> | null {
  const cached = pinnedArchiveCandidates.get(threads);
  if (cached !== undefined) return cached;
  const ids = new Set<string>();
  for (const thread of threads) {
    if (thread.source === "codex") ids.add(thread.id);
    if (ids.size > CODEX_THREAD_DISCOVERY_PAGE_SIZE
      || thread.archivedAt !== undefined || thread.federation?.ref.target.scope === "remote") {
      pinnedArchiveCandidates.set(threads, null);
      return null;
    }
  }
  pinnedArchiveCandidates.set(threads, ids);
  return ids;
}

/** An encountered chip reads its own title, branch and directories.
 * Opened cards, viewer lookups and ancestry reads keep full display demand. */
function passiveLocalLinkId(request: NavigationQueryRequest): string | undefined {
  const query = request.query;
  if (request.consumer !== "exact-link" || request.inventory !== "owner" || request.readReason !== undefined
    || request.backend !== undefined || request.federationTarget || query.kind !== "exact" || query.identities.length !== 1
    || query.includeAncestry || query.ancestryScope || query.resolveFromOwners || query.settled) return;
  const ref = query.identities[0]!;
  return ref.backend === "codex" && ref.ownerInstanceId === undefined ? ref.threadId : undefined;
}

export async function loadLocalNavigationDisplayIndex(
  request: NavigationQueryRequest,
  params: Parameters<typeof loadLocalNavigationQueryIndex>[0],
): Promise<NavigationQueryIndex> {
  const scope = params.backend ?? "all";
  const linkId = params.callerReason === "renderer-navigation-query" ? passiveLocalLinkId(request) : undefined;
  const pins = request.query.kind === "group-members" && request.readReason === "pins" && request.inventory !== "viewer"
    ? request.query.roots : undefined;
  if ((!linkId && !pins) || (scope !== "all" && scope !== "codex")) return loadLocalNavigationQueryIndex(params);

  const archiveDisplay = new ArchiveDisplayDemand();
  const index = await loadLocalNavigationQueryIndex({ ...params, archiveDisplay });
  params.signal?.throwIfAborted();
  if (linkId) {
    const thread = index.coverage?.state === "complete" ? findLocalNavigationThread(index, "codex", linkId) : undefined;
    const eligible = thread && thread.archivedAt === undefined && thread.codexNativeSubAgent === undefined && !thread.federation;
    archiveDisplay.request(params.callerReason, eligible ? { candidateId: linkId } : {});
    return index;
  }
  const fallback = () => archiveDisplay.request(params.callerReason);
  // Group membership can depend on other rows, so check the whole small
  // active Codex observation, including rows outside the group.
  if (index.coverage?.state === "complete" && pins?.every(({ backend, threadId, ownerInstanceId }) => {
    if (ownerInstanceId !== undefined && ownerInstanceId !== index.localInstanceId) return false;
    const thread = findLocalNavigationThread(index, backend, threadId);
    return thread !== undefined && thread.codexNativeSubAgent === undefined;
  })) {
    const ids = activePinnedArchiveCandidates(index.threads);
    if (ids && getDesktopBackendRegistry().checkPinnedNavigationArchiveDisplay?.(scope, ids, params.callerReason, fallback)) return index;
  }
  fallback();
  return index;
}

/** Creation needs authority to infer that a project's Unpinned section is empty. */
export async function readCreationNavigationIndex(
  registry: DesktopBackendRegistry,
  signal: AbortSignal,
  viewerPins?: Pick<NavigationViewerProjection, "prepare">,
): Promise<NavigationQueryIndex | undefined> {
  if (registry.getStartupProviderRefreshStatus()?.state === "checking") {
    const ready = Promise.withResolvers<void>();
    const check = () => {
      if (registry.getStartupProviderRefreshStatus()?.state !== "checking") ready.resolve();
    };
    const unsubscribe = registry.onEvent(check);
    try {
      check();
      signal.throwIfAborted();
      await waitForSidebarRead(ready.promise, signal);
    } finally {
      unsubscribe();
    }
  }

  const overlay = getDesktopOverlayStore();
  for (;;) {
    signal.throwIfAborted();
    const checkpoint = registry.navigationDirectoryScope.checkpoint();
    const version = navigationIndexVersion(registry, overlay, false);
    const viewerVersion = viewerPins && overlay.readViewerNavigationSourceVersion?.();
    const owner = liveOwners.get(registry);
    const live = owner?.overlay === overlay ? owner.scopes.get("all")?.reference.deref() : undefined;
    const settled = live && liveVisibilityCheckpoints.get(live) === checkpoint
      ? await waitForSidebarRead(live.readComplete(), signal) : undefined;
    const index = settled ?? await loadLocalNavigationQueryIndex({ registry, callerReason: "created-thread-visibility", signal });
    const project = index.coverage?.state === "complete" && viewerPins
      ? await waitForSidebarRead(viewerPins.prepare(), signal) : undefined;
    if (checkpoint === registry.navigationDirectoryScope.checkpoint()
      && version === navigationIndexVersion(registry, overlay, false)
      && (!viewerPins || viewerVersion === overlay.readViewerNavigationSourceVersion?.())) {
      if (index.coverage?.state !== "complete") return undefined;
      return project ? project(index) : index;
    }
    // A membership or placement change overtook the observation. The next
    // read joins the pool at the new revision, within the original deadline.
  }
}

/** Published sidebar rows can indicate a pin without waiting for provider coverage. */
export async function readPublishedCreationNavigationIndex(
  registry: DesktopBackendRegistry,
  signal: AbortSignal,
  viewerPins?: Pick<NavigationViewerProjection, "prepare">,
): Promise<NavigationQueryIndex | undefined> {
  const owner = liveOwners.get(registry);
  const index = owner?.overlay === getDesktopOverlayStore()
    ? owner.scopes.get("all")?.reference.deref()?.readPublished() : undefined;
  if (!index || !viewerPins) return index;
  const project = await waitForSidebarRead(viewerPins.prepare(), signal);
  return project(index);
}

async function readNavigationQueryIndex(
  params: Parameters<typeof loadLocalNavigationQueryIndex>[0],
  display?: ArchiveDisplayDemand,
): Promise<NavigationQueryIndex> {
  params.signal?.throwIfAborted();
  const registry = params.registry ?? getDesktopBackendRegistry();
  const overlayStore = getDesktopOverlayStore();
  const backend = params.backend ?? "all";
  const reads = params.requireVerifiedDirectories ? actionIndexReads : indexReads;
  const publishesSidebar = backend === "all" && !params.requireVerifiedDirectories;
  const useSavedStartupInventory = params.useSavedStartupInventory && registry.getStartupProviderRefreshStatus?.()?.state === "checking";
  // A refresh reads under its own key: it must not be served a retained or
  // in-flight index that predates it, nor overtake other readers' scans.
  const keyFor = (variant: (string | number)[]) => JSON.stringify([sourceId(registry), sourceId(overlayStore), backend,
    ...variant, ...(params.refreshProviders ? ["refresh-providers"] : []),
    ...(useSavedStartupInventory ? ["saved-startup"] : [])]);
  const selectedStackDetail = params.includeStacks && params.callerReason === "selected-stack-detail";
  const key = keyFor([
    ...(params.viewer ? ["viewer", sourceId(params.viewer.source)] : []),
    ...(params.includeStacks
      ? params.stackLeaseScope
        ? ["stacks", sourceId(params.stackLeaseScope)]
        : selectedStackDetail ? ["stacks", "selected-stack-detail", params.stackDetailRef?.backend ?? "",
          params.stackDetailRef?.threadId ?? ""] : ["stacks"]
      : []),
  ]);
  // An index's coverage reads the startup refresh state, so an index built
  // while startup was checking must not serve a reader after it finishes.
  // The refreshed event invalidates the read too, but a listener that runs
  // before the pool's (owner PR metadata) would join the stale index.
  const sourceVersion = navigationIndexVersion(registry, overlayStore, Boolean(params.viewer));
  // Named connections use separate stores, outside the overlay's SQLite version.
  const summaryRevision = backend === "all" || backend === "codex" ? registry.navigationDirectoryScope?.summaryCheckpoint() : undefined;
  const membershipRevision = publishesSidebar ? registry.navigationDirectoryScope?.checkpoint() : undefined;
  const version = `${sourceVersion}|${readMessagingBindingsRevision()}|${summaryRevision ?? 0}|${membershipRevision ?? 0}`;
  return reads.read(key, async (signal, checkpoint, previous, limitReuseTo, archiveDisplay) => {
    let navigationChanged = false;
    let stackPrScope: StackPrRelevanceScope | undefined;
    // An event during a scan stops later readers from joining it; they share
    // one follow-up scan. Each run owns its listener, because the pool can
    // run this same load again for a follow-up.
    const unsubscribe = registry.onEvent?.((event) => {
      // Connectivity and remote pin publications change viewer-mounted rows
      // without changing local owner membership, SQLite overlays, or stacks.
      // A PR status observation changes page chips, not the compact index's
      // attachments. The page reads those statuses from the live registry.
      const viewerEvent = viewerOnlyNavigationEvent(event.notification.method);
      if (event.notification.method === NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD) return;
      if (!params.viewer && event.notification.method === "navigation/invalidated" && event.federationLocalOnly
        && (event.notification.params as { sourceMethod?: unknown } | undefined)?.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) {
        return;
      }
      if ((params.includeStacks ? stackIndexEventInvalidates(event.notification, stackPrScope, params.viewer ? false : event.federationLocalOnly)
        : !viewerEvent
          && event.notification.method !== "pullRequest/status/updated"
          && navigationQueryEventRequiresRefresh(event.notification.method, event.notification.params))
        || (params.viewer && viewerEvent)) {
        navigationChanged = true;
        reads.invalidate(key, signal);
      }
    });
    // The pool owns this listener through its bounded completed reuse window.
    // Eviction/expiry/cancellation aborts the lifetime and releases it.
    signal.addEventListener("abort", () => unsubscribe?.(), { once: true });
    if (params.includeStacks) {
      if (params.viewer) {
        // Share the viewer's stack-free pass across stack-free and stack-bearing
        // readers, while keeping the native stack lease independent of remote
        // pin and peer-status churn. Start both concurrently so the native stack
        // lease joins the same owner observation before viewer pin publication
        // can advance any durable navigation version.
        const [viewerLocal, nativeStacks] = await Promise.all([
          readNavigationQueryIndex({ ...params, includeStacks: false, signal }, archiveDisplay),
          readNavigationQueryIndex({
            ...params,
            viewer: undefined,
            includeStacks: true,
            stackLeaseScope: params.viewer.source,
            signal,
          }),
        ]);
        signal.throwIfAborted();
        stackPrScope = stackPrScopes.get(nativeStacks);
        limitReuseTo(keyFor(["stacks", sourceId(params.viewer.source)]), nativeStacks);
        if (!nativeStacks.stacks?.length) return viewerLocal;
        const nativeRows = navigationQuerySnapshotSharedThreads(viewerLocal);
        const pins = nativeRows && viewerLocal.threads !== nativeRows ? viewerLocal.threads.slice(nativeRows.length) : [];
        const share = nativeRows && viewerLocal.observedAt !== undefined
          && nativeStacks.observedAt === viewerLocal.observedAt
          && nativeStacks.threads.length === nativeRows.length
          && pins.every((thread) => thread.federation);
        let threads: NavigationThreadSummary[];
        if (share) {
          threads = pins.length ? [...nativeStacks.threads, ...pins] : nativeStacks.threads;
        } else {
          const stackThreadsByKey = new Map<string, NavigationThreadSummary>();
          for (const thread of nativeStacks.threads) {
            if (!thread.federation && (thread.stackMemberships?.length || thread.stackLeadPrKey)) {
              stackThreadsByKey.set(buildThreadIdentityKey(thread.source, thread.id), thread);
            }
          }
          threads = viewerLocal.threads.map((thread) => {
            if (thread.federation) return thread;
            const stacked = stackThreadsByKey.get(buildThreadIdentityKey(thread.source, thread.id));
            if (!stacked) return thread;
            return {
              ...thread,
              ...(stacked.stackMemberships ? { stackMemberships: stacked.stackMemberships } : {}),
              ...(stacked.stackLeadPrKey ? { stackLeadPrKey: stacked.stackLeadPrKey } : {}),
            };
          });
        }
        const combined = createNavigationQuerySnapshot({
          ...viewerLocal,
          stacks: nativeStacks.stacks,
          displayStackKeys: nativeStacks.displayStackKeys,
          threads,
        }, undefined, share ? nativeStacks : viewerLocal, previous());
        if (stackPrScope) stackPrScopes.set(combined, stackPrScope);
        return combined;
      }
      // Taken before reading: a change during the read makes its result stale.
      const epoch = backend === "all" && !params.requireVerifiedDirectories ? stackInputEpoch(registry)?.value : undefined;
      // Share the same membership with stack-free queries.
      const local = await readNavigationQueryIndex({ ...params, includeStacks: false, stackLeaseScope: undefined, signal }, archiveDisplay);
      const priority = params.callerReason === "selected-stack-detail"
        ? PR_METADATA_PRIORITY.selected
        : PR_METADATA_PRIORITY.background;
      const { index: projected, prScope } = await projectNavigationIndexStacks(
        local, registry, sourceVersion, priority, signal, previous, params.stackDetailRef,
        priority === PR_METADATA_PRIORITY.background ? checkpoint : undefined,
      );
      signal.throwIfAborted();
      stackPrScope = prScope;
      if (prScope) stackPrScopes.set(projected, prScope);
      // Owner and viewer leases project the same native stacks, so either can
      // answer a later stack detail read. A slower read that started before
      // a newer one must not replace it.
      if (!selectedStackDetail && epoch !== undefined && !((latestStackProjections.get(registry)?.epoch ?? -1) > epoch)) {
        latestStackProjections.set(registry, {
          displayStackKeys: projected.displayStackKeys,
          stacks: projected.stacks ?? [], prScope, overlayStore, epoch, version: sourceVersion, completedAt: Date.now(),
          settledThreads: navigationSettledThreadKeys(local),
        });
      }
      return projected;
    }
    if (params.viewer) {
      const local = await readNavigationQueryIndex({ ...params, viewer: undefined, signal }, archiveDisplay);
      checkpoint();
      const projected = await params.viewer.project(local);
      signal.throwIfAborted();
      return createNavigationQuerySnapshot(projected, undefined, local, previous());
    }
    // Taken before listing. The registry drops its cached and pending
    // listings for a boundary before it tells listeners, so this listing
    // reflects every boundary observed before this value.
    const observedAt = nextNavigationObservation();
    const visibilitySourceVersion = publishesSidebar
      ? overlayStore.readOwnerNavigationSourceVersion?.() ?? overlayStore.readNavigationSourceVersion?.()
      : undefined;
    const directoryScopeCheckpoint = publishesSidebar ? registry.navigationDirectoryScope?.checkpoint() : undefined;
    if (publishesSidebar) latestVisibilityScanByRegistry.set(registry, observedAt);
    const index = { ...await buildLocalNavigationQueryIndex({ ...params, archiveDisplay, registry, signal, checkpoint, useSavedStartupInventory }), observedAt };
    // Creation uses the same complete membership that the sidebar just read.
    // Waiting for owner PR metadata work can leave visibility uninitialized
    // even after the directory and its pins have appeared in the window.
    // Normal and forced-refresh scans have independent pool keys. Only the
    // latest scan may publish, and an intervening mutation also makes its
    // membership and pin ranks obsolete even when its coverage is complete.
    if (publishesSidebar
      && latestVisibilityScanByRegistry.get(registry) === observedAt
      && !navigationChanged
      && visibilitySourceVersion === (overlayStore.readOwnerNavigationSourceVersion?.() ?? overlayStore.readNavigationSourceVersion?.())) {
      if (directoryScopeCheckpoint !== undefined) registry.navigationDirectoryScope.remember(index, directoryScopeCheckpoint);
      if (index.coverage?.state === "complete") registry.rememberNavigationVisibilityIndex?.(index);
    }
    // Only the whole-owner index is what viewers read as its directory set.
    if (publishesSidebar && !params.registry) {
      getNavigationDirectorySetAnnouncer().observe(index.directories);
    }
    return createNavigationQuerySnapshot(index, undefined, undefined, previous());
  }, params.signal, version, params.viewer || params.includeStacks ? "projection" : "source", undefined, display);
}

type SidebarStackFields = Pick<NavigationThreadSummary, "stackMemberships" | "stackLeadPrKey">;
type SidebarStackRow = { binding: string; fields: SidebarStackFields };

function sidebarStackBinding(row: NavigationThreadSummary): string {
  return JSON.stringify([row.projectKey, row.primaryGitRepository, row.observedGitBranch ?? row.gitBranch,
    row.linkedDirectories.map((directory) => [directory.worktreePath ?? directory.path, directory.repositoryKey, directory.gitBranch]),
    row.prs?.map((pr) => [buildPullRequestStatusKey(pr), pr.headRefName, pr.linkedDirectoryPaths])]);
}

type SidebarStackRead = {
  epoch?: number;
  version?: string;
  expiresAt: number;
  rows: Map<string, SidebarStackRow>;
  pending?: { epoch?: number; version: string; controller: AbortController };
  requestedAgain: boolean;
};
const sidebarStackReads = new WeakMap<DesktopBackendRegistry, {
  overlay: ReturnType<typeof getDesktopOverlayStore>;
  reads: Map<AppServerBackendScope, SidebarStackRead>;
}>();
function applySidebarStackRows(registry: DesktopBackendRegistry, backend: AppServerBackendScope,
  threads: NavigationThreadSummary[]): NavigationThreadSummary[] {
  const state = sidebarStackReads.get(registry);
  const rows = state?.overlay === getDesktopOverlayStore() ? state.reads.get(backend)?.rows : undefined;
  return threads.map((row) => {
    const stack = rows?.get(buildThreadIdentityKey(row.source, row.id));
    if (stack && stack.binding === sidebarStackBinding(row)) return { ...row, ...stack.fields };
    if (!row.stackMemberships) return row;
    const { stackMemberships: _members, stackLeadPrKey: _lead, ...plain } = row;
    return plain;
  });
}

async function waitForSidebarRead<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  const cancelled = Promise.withResolvers<never>();
  using _abort = addAbortListener(signal, () => cancelled.reject(signal.reason));
  return await Promise.race([work, cancelled.promise]);
}

/** Sidebar membership and selection can render while the stack lease verifies Git. */
export async function loadSidebarNavigationQueryIndex(
  params: Parameters<typeof loadLocalNavigationQueryIndex>[0] & { viewerPins?: NavigationViewerProjection; federated?: boolean },
): Promise<NavigationQueryIndex> {
  params.signal?.throwIfAborted();
  if (params.requireVerifiedDirectories || params.refreshProviders) return loadLocalNavigationQueryIndex(params);
  const registry = params.registry ?? getDesktopBackendRegistry();
  const backend = params.backend ?? "all";
  const overlay = getDesktopOverlayStore();
  const live = liveOwnerIndex(registry, backend, params.callerReason, overlay, !params.registry);
  const { owner, local } = await listingDiagnostics.trace("viewer-index", {}, async () => {
    const owner = await waitForSidebarRead(
      live.read(params.archiveDisplay ? params.callerReason : undefined, params.federated ? { federated: true } : undefined),
      params.signal,
    );
    params.signal?.throwIfAborted();
    const local = params.viewerPins ? await waitForSidebarRead(live.viewer(owner, params.viewerPins, overlay.readViewerNavigationSourceVersion?.() ?? overlay.readNavigationSourceVersion?.() ?? ""), params.signal)
      : params.viewer ? createNavigationQuerySnapshot(await waitForSidebarRead(params.viewer.project(owner), params.signal), undefined, owner) : owner;
    return { owner, local };
  });
  params.signal?.throwIfAborted();
  if (!params.includeStacks || local.coverage?.state === "checking") return local;
  const epoch = stackInputEpoch(registry);
  let state = sidebarStackReads.get(registry);
  if (state?.overlay !== overlay) sidebarStackReads.set(registry, state = { overlay, reads: new Map() });
  const { reads } = state;
  let read = reads.get(backend);
  if (!read) {
    if (reads.size >= 8) {
      const reusable = [...reads].find(([, entry]) => !entry.pending);
      if (!reusable) return local;
      reads.delete(reusable[0]);
    }
    reads.set(backend, read = { rows: new Map(), expiresAt: 0, requestedAgain: false });
  }
  const version = navigationIndexVersion(registry, overlay, false);
  const current = read.epoch === epoch?.value && read.version === version;
  if (!current || read.expiresAt <= Date.now()) refreshSidebarStacks(read, registry, owner, live, backend, overlay, version, epoch);
  return local;
}

function refreshSidebarStacks(read: SidebarStackRead, registry: DesktopBackendRegistry,
  owner: NavigationQueryIndex, live: LiveNavigationIndex, backend: AppServerBackendScope,
  overlay: ReturnType<typeof getDesktopOverlayStore>, version: string, epoch?: { value: number }): void {
  const startedEpoch = epoch?.value;
  if (read.pending) {
    read.requestedAgain = true;
    // Equivalent readers share the pass. A newer generation already needs
    // a replacement, so stop Git work whose results cannot be published.
    if (read.pending.epoch !== startedEpoch || read.pending.version !== version) read.pending.controller.abort();
    return;
  }
  // Pages can render the previous owner snapshot during reconciliation or
  // after waiting for viewer pins. Check the full freshness before Git.
  if (!live.isSettledSnapshot(owner)) return;
  const controller = new AbortController();
  read.pending = { epoch: startedEpoch, version, controller };
  const isCurrent = () => getDesktopOverlayStore() === overlay
    && startedEpoch === epoch?.value && version === navigationIndexVersion(registry, overlay, false);
  let checkoutWaits = 0;
  let stall: NodeJS.Timeout | undefined;
  const watchProgress = () => {
    if (checkoutWaits || controller.signal.aborted) return;
    if (stall) stall.refresh();
    else stall = setTimeout(() => {
      navigationQueryLog.warn("sidebar stack refresh stalled", { backend });
      controller.abort();
    }, 30_000);
  };
  watchProgress();
  const checkoutWaitChanged = (waiting: boolean) => {
    checkoutWaits += waiting ? 1 : -1;
    if (waiting && stall) {
      clearTimeout(stall);
      stall = undefined;
    } else if (!waiting) watchProgress();
  };
  const checkGitDemand = () => {
    if (controller.signal.aborted) return;
    if (isCurrent()) watchProgress();
    else controller.abort();
  };
  let ownerSnapshotStale = false;
  // Even candidate enumeration and reading attachments belong to the background refresh.
  void new Promise<void>((resolve) => setImmediate(resolve))
    .then(async () => {
      // Owner input may have changed while the refresh was queued behind the page.
      if (!isCurrent()) return;
      if (!live.isCurrent(owner)) {
        ownerSnapshotStale = true;
        return;
      }
      const { projection, prScope } = await projectNavigationStacks(owner.threads.map((row) => {
        if (!row.stackMemberships) return row;
        const { stackMemberships: _members, stackLeadPrKey: _lead, ...unadorned } = row;
        return unadorned;
      }), registry, PR_METADATA_PRIORITY.background, controller.signal, "sidebar", { backend, checkGitDemand, checkoutWaitChanged });
      if (!isCurrent()) return;
      if (backend === "all" && startedEpoch !== undefined && owner.coverage?.state === "complete" && live.isCurrent(owner)) {
        latestStackProjections.set(registry, {
          displayStackKeys: projection?.displayStackKeys,
          stacks: projection?.stacks ?? [], prScope, overlayStore: overlay, epoch: startedEpoch, version, completedAt: Date.now(),
          settledThreads: navigationSettledThreadKeys(owner),
        });
      }
      const rows = new Map<string, SidebarStackRow>();
      for (const row of projection?.threads ?? []) {
        if (row.stackMemberships?.length) rows.set(buildThreadIdentityKey(row.source, row.id), {
          binding: sidebarStackBinding(row),
          fields: { stackMemberships: row.stackMemberships, stackLeadPrKey: row.stackLeadPrKey },
        });
      }
      const changed = [...new Set([...rows.keys(), ...read.rows.keys()])].filter((id) => !isDeepStrictEqual(rows.get(id), read.rows.get(id)));
      read.epoch = startedEpoch;
      read.version = version;
      read.expiresAt = Date.now() + STACK_DETAIL_REUSE_MS;
      if (changed.length) {
        read.rows = rows;
        live.refreshRows(changed, true);
        publishSidebarEnrichment(registry, changed);
      }
    }).finally(async () => {
      clearTimeout(stall);
      read.pending = undefined;
      const requestedAgain = read.requestedAgain;
      read.requestedAgain = false;
      if (!requestedAgain || getDesktopOverlayStore() !== overlay || (!ownerSnapshotStale && isCurrent())) return;
      // A reader already requested the successor. Retry at the owner so a
      // cancelled observation does not invalidate the viewer's pages.
      const next = await live.read();
      const state = sidebarStackReads.get(registry);
      if (state?.overlay !== overlay || state.reads.get(backend) !== read || getDesktopOverlayStore() !== overlay
        || read.pending || next.coverage?.state === "checking") return;
      const nextVersion = navigationIndexVersion(registry, overlay, false);
      if (read.epoch === epoch?.value && read.version === nextVersion && read.expiresAt > Date.now()) return;
      // Reconciliation can serve a previous snapshot. Its normal publication
      // will bring demand back when the new snapshot is ready.
      refreshSidebarStacks(read, registry, next, live, backend, overlay, nextVersion, epoch);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted || error !== controller.signal.reason) {
        navigationQueryLog.warn("sidebar stack refresh failed", { error: String(error) });
      }
    });
}

function navigationCheckoutPath(thread: AppServerThreadSummary): string | undefined {
  // The overlay projection below still owns explicit attachments.
  if (thread.source !== "codex" || !thread.projectKey || thread.workspaceHandoff || thread.linkedDirectories.length > 1) return undefined;
  const [directory] = thread.linkedDirectories;
  if (directory && (isWorkspaceHandoffDirectory(directory) || directory.worktreeOwnership
    || (directory.kind === "worktree" && !directory.worktreePath))) return undefined;
  return path.resolve(thread.projectKey);
}

type NavigationCheckoutEvidence = Awaited<ReturnType<typeof readNavigationCheckout>>;

async function projectNavigationCheckoutDirectories(
  threads: AppServerThreadSummary[],
  signal: AbortSignal,
  checkpoint: NavigationIndexCheckpoint,
  options: { requireVerifiedDirectories?: boolean; refreshProviders?: boolean;
    recordCheckout?: (cwd: string, evidence: NavigationCheckoutEvidence) => void },
) {
  const verified = options.requireVerifiedDirectories === true;
  const fresh = verified || options.refreshProviders === true;
  const candidates = new Map<string, AppServerThreadSummary[]>();
  for (const thread of threads) {
    const cwd = navigationCheckoutPath(thread);
    if (!cwd) continue;
    const rows = candidates.get(cwd) ?? [];
    rows.push(thread);
    candidates.set(cwd, rows);
  }
  const entries = [...candidates];
  const checkouts = await readNavigationCheckouts(entries.map(([cwd]) => cwd), {
    fresh,
    verified,
    signal,
    checkpoint,
  });
  const observed = entries.map(([cwd, rows], index) => ({ cwd, rows, checkout: checkouts[index] }));
  // Git does not record the primary checkout path in a separate git-dir.
  // Join only to a primary established in this inventory, even when its row
  // follows the linked checkout. Multiple primary paths are ambiguous.
  const primaryByCommon = new Map<string, LinkedDirectorySummary | null>();
  for (const { rows, checkout } of observed) {
    const separate = checkout?.separateGit;
    const primary = separate?.primary;
    if (!primary || !separate) continue;
    if (verified && !rows.some((row) => {
      const [directory] = row.linkedDirectories;
      return directory?.kind === "local" && path.relative(primary.path, directory.path) === "";
    })) continue;
    const previous = primaryByCommon.get(separate.commonDirectory);
    if (previous === undefined) primaryByCommon.set(separate.commonDirectory, primary);
    else if (previous && path.relative(previous.path, primary.path) !== "") primaryByCommon.set(separate.commonDirectory, null);
  }

  const projected = new Map<AppServerThreadSummary, AppServerThreadSummary>();
  const worktreeRepositoryAliases = new Map<string, { adminPath: string; path: string; label: string }>();
  for (const { cwd, rows, checkout } of observed) {
    options.recordCheckout?.(cwd, checkout);
    if (!checkout) continue;
    const separate = checkout.separateGit;
    const primary = separate && !separate.primary && primaryByCommon.get(separate.commonDirectory);
    const linked = primary && separate
      ? { ...primary, worktreePath: separate.checkoutRoot, kind: "worktree" as const }
      : undefined;
    for (const row of rows) {
      const [previous] = row.linkedDirectories;
      if (linked && separate && (!verified || (previous?.worktreePath
        && path.relative(previous.worktreePath, linked.worktreePath) === ""
        && path.relative(previous.path, separate.commonDirectory) === ""))) {
        worktreeRepositoryAliases.set(navigationPathIdentity(linked.worktreePath, process.platform === "win32"),
          { adminPath: separate.commonDirectory, path: linked.path, label: linked.label });
        const sameWorktree = previous?.worktreePath && path.relative(previous.worktreePath, linked.worktreePath) === "";
        projected.set(row, { ...row, linkedDirectories: [linked], observedGitBranch: sameWorktree ? row.observedGitBranch : undefined });
        continue;
      }
      if (verified) continue;
      let directories = checkout.directories;
      if (!directories && previous && checkout.provisional) {
        const relative = path.relative(previous.worktreePath ?? previous.path, checkout.provisional.root);
        if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
          directories = [checkout.provisional.directory];
        }
      }
      if (!directories) continue;
      const [current] = directories;
      // A missing cwd can retire a provisional folder. Keep the last known
      // repository and branch of an unavailable checkout for status polling.
      if (!current && (!previous || row.observedGitBranch || path.relative(cwd, previous.id) !== ""
        || path.relative(cwd, previous.path) !== ""
        || path.relative(cwd, previous.worktreePath ?? previous.path) !== "")) continue;
      if (current && previous && current.kind === previous.kind
        && path.relative(current.path, previous.path) === ""
        && path.relative(current.worktreePath ?? current.path, previous.worktreePath ?? previous.path) === "") continue;
      projected.set(row, { ...row, linkedDirectories: directories, observedGitBranch: undefined });
    }
  }
  const rows = threads.map((thread) => projected.get(thread) ?? thread);
  return {
    threads: verified ? rows : hydrateMissingLinkedDirectoriesFromSiblingRepos(rows),
    ...(worktreeRepositoryAliases.size ? { worktreeRepositoryAliases } : {}),
  };
}

const directorySetLog = getMainLogger("pwragent:navigation-directory-set");
let directorySetAnnouncer: NavigationDirectorySetAnnouncer | undefined;

function readLiveDirectoryOwner(registry: DesktopBackendRegistry): LiveNavigationIndex | undefined {
  const owner = liveOwners.get(registry);
  return owner?.overlay === getDesktopOverlayStore() ? owner.scopes.get("all")?.reference.deref() : undefined;
}

/** This owner's announcer; the federation runtime says when viewers watch it. */
export function getNavigationDirectorySetAnnouncer(): NavigationDirectorySetAnnouncer {
  directorySetAnnouncer ??= new NavigationDirectorySetAnnouncer({
    publish: (reason) => {
      void getDesktopBackendRegistry().publishLocalEvent({
        backend: "codex",
        notification: { method: NAVIGATION_DIRECTORY_SET_CHANGED_METHOD, params: { reason } },
      });
    },
    rebuild: async ({ refreshProviders, reuseLive }) => {
      if (reuseLive) {
        const registry = getDesktopBackendRegistry();
        const live = readLiveDirectoryOwner(registry);
        if (live) {
          const index = await live.read().catch(() => undefined);
          if (index?.coverage?.state === "complete" && live.isCurrent(index)) {
            getNavigationDirectorySetAnnouncer().observe(index.directories);
            return;
          }
        }
      }
      await loadLocalNavigationQueryIndex({ callerReason: "directory-set-announcer", refreshProviders });
    },
    subscribeInputs: (changed) => {
      const registry = getDesktopBackendRegistry();
      const unsubscribeEvents = registry.onEvent?.((event) => {
        if (directorySetMayHaveChanged(event)) changed(canReuseLiveDirectorySet(event,
          (ref) => readLiveDirectoryOwner(registry)?.hasPublishedThread(ref) === true));
      });
      const unsubscribeLaunchpads = getDesktopOverlayStore().onDirectoryLaunchpadsChanged?.(changed);
      return () => {
        unsubscribeEvents?.();
        unsubscribeLaunchpads?.();
      };
    },
    onRebuildError: (error) => directorySetLog.warn("directory set re-check failed", {
      error: error instanceof Error ? error.message : String(error),
    }),
  });
  return directorySetAnnouncer;
}

type NavigationStackProjection = {
  projection: Pick<NavigationQueryIndex, "threads" | "stacks" | "displayStackKeys"> | undefined;
  prScope: StackPrRelevanceScope | undefined;
};
const activeStackReads = new Map<string, {
  work: SharedPrMetadataRead<NavigationStackProjection>;
  canHandOff: () => boolean;
}>();

async function projectNavigationIndexStacks(
  local: NavigationQueryIndex,
  registry: DesktopBackendRegistry,
  version: string,
  priority: number,
  signal: AbortSignal,
  previous: () => NavigationQueryIndex | undefined,
  detailRef?: NavigationIdentity,
  checkpoint?: NavigationIndexCheckpoint,
): Promise<{ index: NavigationQueryIndex; prScope: StackPrRelevanceScope | undefined }> {
  const nativeRows = navigationQuerySnapshotSharedThreads(local);
  const pins = nativeRows && local.threads !== nativeRows ? local.threads.slice(nativeRows.length) : [];
  const observedAt = local.observedAt;
  // A viewer observes the same native inventory even if saving its resolved
  // pins advances the source version while projecting this read.
  const share = priority === PR_METADATA_PRIORITY.background
    && Boolean(nativeRows && observedAt !== undefined && pins.every((thread) => thread.federation));
  let checkoutStarted = false;
  if (!share) checkpoint?.(() => !checkoutStarted);
  const { projection, prScope } = share
    ? await readActiveNavigationStacks(nativeRows!, observedAt!, registry, version, priority, signal, checkpoint)
    : await projectNavigationStacks(local.threads, registry, priority, signal,
      priority === PR_METADATA_PRIORITY.selected ? "selected-detail" : "owner-navigation", undefined, detailRef,
      () => { checkoutStarted = true; });
  if (!projection) return { index: local, prScope };
  return {
    index: createNavigationQuerySnapshot({
      ...local,
      ...projection,
      threads: share && pins.length ? [...projection.threads, ...pins] : projection.threads,
    }, undefined, local, previous()),
    prScope,
  };
}

async function readActiveNavigationStacks(
  nativeRows: readonly NavigationThreadSummary[],
  observedAt: number,
  registry: DesktopBackendRegistry,
  version: string,
  priority: number,
  signal: AbortSignal,
  checkpoint?: NavigationIndexCheckpoint,
): Promise<NavigationStackProjection> {
  signal.throwIfAborted();
  const key = JSON.stringify([sourceId(nativeRows), observedAt, version]);
  const existing = activeStackReads.get(key);
  if (existing && !existing.work.signal.aborted) {
    checkpoint?.(existing.canHandOff);
    return await existing.work.read({ signal });
  }
  let checkoutStarted = false;
  const canHandOff = () => !checkoutStarted;
  checkpoint?.(canHandOff);
  // Only a running verification is shared. A later consumer must verify
  // Git before starting a new lease, even on identical native membership.
  const release = () => {
    if (activeStackReads.get(key)?.work === read) activeStackReads.delete(key);
    unsubscribe?.();
    unsubscribe = undefined;
  };
  const read = new SharedPrMetadataRead(async (demand) => {
    try {
      return await projectNavigationStacks(nativeRows, registry, priority, demand.signal!, "owner-navigation", undefined, undefined,
        () => { checkoutStarted = true; });
    } finally {
      release();
    }
  });
  let unsubscribe: (() => void) | undefined = registry.onEvent?.((event) => {
    if (stackIndexEventInvalidates(event.notification, undefined, event.federationLocalOnly)) release();
  });
  read.signal.addEventListener("abort", release, { once: true });
  activeStackReads.set(key, { work: read, canHandOff });
  return await read.read({ signal });
}

function isStackCandidateThread(thread: NavigationThreadSummary): boolean {
  return !thread.federation && Boolean(
    thread.linkedDirectories?.some((directory) =>
      directory.gitBranch || directory.worktreePath || directory.repositoryKey)
    || ((thread.observedGitBranch || thread.gitBranch) && thread.linkedDirectories?.length),
  );
}

async function projectNavigationStacks(
  threads: readonly NavigationThreadSummary[],
  registry: DesktopBackendRegistry,
  priority: number,
  signal: AbortSignal,
  source: StackCheckoutSource,
  sidebar?: { backend: AppServerBackendScope; checkGitDemand: () => void; checkoutWaitChanged: (waiting: boolean) => void },
  detailRef?: NavigationIdentity,
  onCheckoutStart?: () => void,
): Promise<NavigationStackProjection> {
  const prKeys = new Set<string>();
  const repositories = new Set<string>();
  const recordPr = (pr: PrSummary) => {
    const key = buildPullRequestStatusKey(pr);
    prKeys.add(key);
    const repo = normalizedPullRequestRepository(key);
    if (repo) repositories.add(repo);
  };
  const inSettled = navigationSettledThreadResolver({ threads });
  const candidates = threads.filter((thread) =>
    (!inSettled(thread) || detailRef?.backend === thread.source && detailRef.threadId === thread.id)
    && isStackCandidateThread(thread));
  if (!candidates.length) {
    return { projection: undefined, prScope: { prKeys, repositories } };
  }
  const attachments = getDesktopOverlayStore().readNavigationPullRequests(
    candidates.map((thread) => ({ backend: thread.source, threadId: thread.id })),
  );
  for (const list of attachments) {
    for (const pr of list ?? []) recordPr(pr);
  }
  // Canonical status supplies the refs used to find potential stacks. Validate
  // automatic attachments only after checkout and stack admission. Neither
  // navigation nor stack detail can initiate forge repository-name lookups.
  const demand = { signal, priority: () => priority, allowForgeLookup: false as const };
  const rows = await Promise.all(candidates.map(async (thread, index) => ({
    ...thread,
    prs: attachments[index]?.length ? await registry.canonicalizeNavigationPullRequests(attachments[index]!, demand, false) : [],
  })));
  signal.throwIfAborted();
  for (const row of rows) {
    for (const pr of row.prs) recordPr(pr);
  }
  // The successor can reuse witnessed Git results even if the row changed.
  // Keep this read alive once StackReader can start producing that evidence.
  onCheckoutStart?.();
  const { stacks, catalogs, verifiedAttachments } = await stackReader.read(rows, [], undefined,
    (key) => registry.readStackThreadActivity?.(key) ?? Promise.resolve({}),
    new StackReadObservation({ ...demand, checkGitDemand: sidebar?.checkGitDemand, checkoutWaitChanged: sidebar?.checkoutWaitChanged },
      { source, backend: sidebar?.backend }), (row, attachmentDemand) =>
      registry.canonicalizeNavigationPullRequests(row.prs, attachmentDemand));
  signal.throwIfAborted();
  // Discovery candidates can include stale worktrees. Only explicit links
  // survive without validation by the checkout that supplied this projection.
  const validated = new Map<string, readonly PrSummary[]>();
  for (const row of rows) {
    const key = buildThreadIdentityKey(row.source, row.id);
    validated.set(key, verifiedAttachments?.get(key) ?? row.prs.filter((pr) => pr.explicitlyAttached));
  }
  let incompleteCatalog = false;
  for (const catalog of catalogs) {
    if (catalog.status === "unavailable") {
      incompleteCatalog = true;
      continue;
    }
    if (catalog.status !== "ok") continue;
    const repo = normalizedPullRequestRepository(catalog.catalog.repository);
    if (repo) repositories.add(repo);
  }
  for (const stack of stacks) {
    const repo = normalizedPullRequestRepository(stack.repository);
    if (repo) repositories.add(repo);
    for (const layer of stack.layers) {
      if (repo && layer.pullRequest) prKeys.add(`${repo}#${layer.pullRequest.number}`);
    }
  }
  const prScope = incompleteCatalog ? undefined : { prKeys, repositories };
  return { projection: projectBoundNavigationStacks(threads, stacks, validated), prScope };
}

export function projectBoundNavigationStacks(
  threads: readonly NavigationThreadSummary[],
  stacks: readonly StackSummary[],
  prsByThread?: ReadonlyMap<string, readonly PrSummary[]>,
): Pick<NavigationQueryIndex, "threads" | "stacks" | "displayStackKeys"> | undefined {
  const local = threads.filter((thread) => !thread.federation);
  const attachments = prsByThread ?? new Map(local.map((thread) =>
    [buildThreadIdentityKey(thread.source, thread.id), thread.prs ?? []]));
  const memberships = stackMemberships(stacks, attachments);
  const visible = new Map<StackSummary, CompactStackMembership[]>();
  const displayStackKeys: Record<string, string[]> = {};
  const rows = threads.map((thread) => {
    if (thread.federation) return thread;
    const key = buildThreadIdentityKey(thread.source, thread.id);
    const entries = memberships.get(key);
    if (!entries) return thread;
    const shared = new Set<string>();
    const members = entries.map(({ stack, position }) => {
      if (stack.layers[position - 1]?.thread?.key !== key) shared.add(stack.key);
      let positions = visible.get(stack);
      if (!positions) {
        positions = indexStackMembershipsByPosition(stack);
        visible.set(stack, positions);
      }
      return { ...positions[position - 1]!, detailRevision: stackRevision(stack) };
    });
    if (shared.size) displayStackKeys[key] = [...shared];
    return { ...thread, ...previewStackMemberships(members, attachments.get(key) ?? thread.prs) };
  });
  return visible.size ? {
    stacks: stacks.filter((stack) => visible.has(stack)), threads: rows,
    ...(Object.keys(displayStackKeys).length ? { displayStackKeys } : {}),
  } : undefined;
}

function previewStackMemberships(members: CompactStackMembership[], prs?: readonly PrSummary[]) {
  if (members.length <= MAX_COMPACT_STACK_MEMBERSHIPS) return { stackMemberships: members };
  const byPr = new Map<string, CompactStackMembership>();
  for (const member of members) {
    const identity = `${member.repository}#${member.number}`;
    if (!byPr.has(identity)) byPr.set(identity, member);
  }
  // Retain the membership of the lead PR even when its position is beyond
  // the compact preview. Open PRs always beat terminal PRs; among open PRs,
  // prefer an unheld PR when one is attached.
  const openIdentities = new Set<string>();
  for (const pr of prs ?? []) {
    if (resolveLifecycleState(pr) === "open") {
      openIdentities.add(`${pr.provider}:${pr.org}/${pr.repo}`.toLowerCase() + `#${pr.number}`);
    }
  }
  const membership = (pr: PrSummary) => byPr.get(`${pr.provider}:${pr.org}/${pr.repo}`.toLowerCase() + `#${pr.number}`);
  const lead = prs ? selectLeadPullRequest(prs, (pr) => Boolean(membership(pr)?.heldBy)) : undefined;
  const keep = lead && membership(lead);
  // Prioritize memberships for open PRs ahead of historical terminal layers
  // so active held layers do not lose their stack metadata past the cap.
  const prioritized = openIdentities.size > 0
    ? [
        ...members.filter((member) => openIdentities.has(`${member.repository}#${member.number}`)),
        ...members.filter((member) => !openIdentities.has(`${member.repository}#${member.number}`)),
      ]
    : members;
  const preview = prioritized.slice(0, MAX_COMPACT_STACK_MEMBERSHIPS);
  if (keep && !preview.includes(keep)) preview[preview.length - 1] = keep;
  return { stackMemberships: preview, stackLeadPrKey: lead && buildPullRequestStatusKey(lead) };
}

const stackRevisions = new WeakMap<StackSummary, string>();

function stackRevision(stack: StackSummary): string {
  const known = stackRevisions.get(stack);
  if (known) return known;
  const computed = createHash("sha256").update(JSON.stringify(stack)).digest("base64url");
  stackRevisions.set(stack, computed);
  return computed;
}

export async function readNavigationStackLayers(ref: NavigationIdentity, signal?: AbortSignal) {
  // A sidebar read usually projected these stacks moments ago. Only when no
  // current projection exists does a detail read observe Git itself.
  const registry = getDesktopBackendRegistry();
  const current = currentStackProjection(registry);
  if (current && !current.settledThreads.has(buildThreadIdentityKey(ref.backend, ref.threadId))) {
    return projectSelectedStackLayers({ threads: [], directories: [], stacks: current.stacks, displayStackKeys: current.displayStackKeys }, ref);
  }
  const index = await loadLocalNavigationQueryIndex({
    callerReason: "selected-stack-detail", archiveDisplay: true, includeStacks: true, stackDetailRef: ref, signal,
  });
  return projectSelectedStackLayers(index, ref);
}

export function projectSelectedStackLayers(index: NavigationQueryIndex, ref: NavigationIdentity) {
  const key = buildThreadIdentityKey(ref.backend, ref.threadId);
  const keys = new Set(index.displayStackKeys?.[key]);
  const stacks = (index.stacks ?? []).filter((stack) => keys.has(stack.key) || stack.layers.some((layer) => layer.thread?.key === key));
  const revisions = stacks.map(stackRevision);
  return {
    count: stacks.reduce((total, stack) => total + stack.layers.length, 0),
    revision: createHash("sha256").update(JSON.stringify([ref, revisions])).digest("base64url"),
    page(offset: number, limit: number): SelectedStackLayer[] {
      const rows: SelectedStackLayer[] = [];
      for (const { layers, ...stack } of stacks) {
        if (offset >= layers.length) {
          offset -= layers.length;
          continue;
        }
        for (let index = offset; index < layers.length && rows.length < limit; index++) {
          const layer = layers[index]!;
          rows.push({
            stackKey: stack.key,
            ...(index === 0 ? { stack: { ...stack, name: stack.name.slice(0, 1024), trunk: stack.trunk.slice(0, 1024) } } : {}),
            position: index + 1,
            layer: {
              ...layer,
              branch: layer.branch.slice(0, 4096),
              parent: layer.parent.slice(0, 4096),
              ...(layer.activeBase ? { activeBase: layer.activeBase.slice(0, 4096) } : {}),
              ...(layer.thread ? { thread: { key: layer.thread.key.slice(0, 1024), title: layer.thread.title.slice(0, 1024) } } : {}),
            },
          });
        }
        if (rows.length >= limit) break;
        offset = 0;
      }
      return rows;
    },
  };
}

async function buildLocalNavigationQueryIndex(params: {
  archiveDisplay: ArchiveDisplayDemand;
  backend?: AppServerBackendScope;
  callerReason: string;
  refreshProviders?: boolean;
  useSavedStartupInventory?: boolean;
  requireVerifiedDirectories?: boolean;
  registry: DesktopBackendRegistry;
  signal: AbortSignal;
  checkpoint: NavigationIndexCheckpoint;
}): Promise<NavigationQueryIndex> {
  const registry = params.registry;
  const overlayStore = getDesktopOverlayStore();
  const backend = params.backend ?? "all";
  const provider = backend === "all" ? undefined : backend;
  const saved = params.useSavedStartupInventory && !params.refreshProviders && !params.requireVerifiedDirectories
    ? registry.readStartupNavigationThreads?.(provider) : undefined;
  if (saved) params.archiveDisplay.bind((caller) => registry.requestStartupNavigationArchiveMetadata?.(provider, caller));
  // Membership refreshes also run on navigation and directory-announcer
  // timers. Opening a thread counts through its own foreground read.
  const listedThreads = await (saved ?? withCodexRequestActivity({ countsAsActivity: false }, () =>
    registry.listThreads({
      backend: provider,
      callerReason: params.callerReason,
      cacheOnlyArchivedMetadata: true,
      archiveDisplay: params.archiveDisplay,
      enrichDirectories: params.requireVerifiedDirectories === true,
      skipPendingDirectoryEnrichment: !params.requireVerifiedDirectories,
      ...(params.refreshProviders || params.requireVerifiedDirectories ? { forceRefresh: true } : {}),
    })));
  params.signal?.throwIfAborted();
  // Finish a saved-state paint even if discovery publishes during its
  // projection. New readers can join the live index on the next pass.
  const checkpoint = saved ? () => {} : params.checkpoint;
  // An overtaken scan whose follow-up already has readers hands them over
  // here instead of spending CPU on a projection nobody would keep.
  checkpoint();
  const checkoutProjection = await projectNavigationCheckoutDirectories(
    listedThreads, params.signal, checkpoint, params,
  );
  params.signal.throwIfAborted();
  const index = overlayStore.readNavigationQueryIndex({
    backend,
    ...checkoutProjection,
    workspaceRoots: resolveScratchProjectsRoots(),
  });
  params.signal?.throwIfAborted();
  const threads = await decorateNavigationRows(index.threads, registry, params.signal);
  const projects = await projectDirectories(index, threads, overlayStore, true, params.signal);
  // Startup refresh status says only whether live listings have begun: it
  // records one attempt, and a Claude or ACP discovery failure in it says
  // nothing about rows PwrAgent stores itself. Completeness belongs to the
  // listing this index was built from, so a recovered Codex completes the
  // next index and a later Codex failure cannot pass as complete.
  const coverage: NavigationQueryIndex["coverage"] =
    saved || registry.getStartupProviderRefreshStatus?.()?.state === "checking"
      ? { state: "checking" }
      : registry.isIncompleteThreadList?.(listedThreads)
        ? { state: "degraded", failedProviders: 1 }
        : { state: "complete" };
  return {
    ...projects,
    threads: registry.withNavigationSubAgentActivity(threads),
    inputRequestThreadKeys: registry.getNavigationInputRequestThreadKeys(),
    ...registry.getNavigationPendingRequestThreadKeysByKind?.(),
    openQuestionThreadKeys: getLocalOpenQuestionThreadKeys(),
    evaluatedAt: Date.now(),
    coverage,
  };
}

async function decorateNavigationRows(rows: NavigationThreadSummary[], registry: DesktopBackendRegistry, signal?: AbortSignal) {
  const overlayStore = getDesktopOverlayStore();
  const bindings = await buildNavigationIndexMessagingBindings(rows);
  signal?.throwIfAborted();
  const markedRows = markHeldAndWaitingRows(rows, registry);
  const boundThreads = bindings.size === 0 ? markedRows : markedRows.map((thread) => {
    const messagingBindings = bindings.get(buildThreadIdentityKey(thread.source, thread.id));
    return messagingBindings ? { ...thread, messagingBindings } : thread;
  });
  // One read of every active watch, for the rows' CI watch marks.
  const watchedThreads = await attachNavigationPrCiWatchMarks(
    boundThreads,
    () => rows.length === 1 && overlayStore.listActiveThreadPrStatusWatches
      ? overlayStore.listActiveThreadPrStatusWatches({ backend: rows[0]!.source, threadId: rows[0]!.id })
      : overlayStore.listAllActivePrStatusWatches(),
  );
  signal?.throwIfAborted();
  return registry.hydrateThreadGitWorkingStates(registry.withNavigationPrimaryGitRepositories(watchedThreads), {
    probeMissing: false,
  });
}

async function projectDirectories(index: ReturnType<ReturnType<typeof getDesktopOverlayStore>["readNavigationQueryIndex"]> |
  ReturnType<ReturnType<typeof getDesktopOverlayStore>["readNavigationQueryDirectories"]>, threads: NavigationThreadSummary[],
  overlayStore: ReturnType<typeof getDesktopOverlayStore>, enrich: boolean, signal?: AbortSignal) {
  const directoryStatusCache = await overlayStore.readDirectoryGitStatusCache();
  signal?.throwIfAborted();
  const compactedGitStatusByKey: Record<string, Pick<NavigationDirectorySummary, "gitStatus" | "gitStatusFetchedAt">> = {};
  for (const [key, entry] of Object.entries(directoryStatusCache)) {
    const gitStatus = compactNavigationDirectoryGitStatus(entry.gitStatus);
    if (gitStatus) compactedGitStatusByKey[key] = { gitStatus, gitStatusFetchedAt: entry.fetchedAt };
  }
  const withGitStatus: NavigationDirectorySummary[] = index.directories.map(
    (directory) => ({
      ...directory,
      gitStatus: compactedGitStatusByKey[directory.key]?.gitStatus,
      gitStatusFetchedAt: compactedGitStatusByKey[directory.key]?.gitStatusFetchedAt,
    }),
  );
  if (!enrich) return { directories: withGitStatus };
  return resolveNavigationWorktreeProjects(withGitStatus, {
    threads, signal, directoryOverlays: index.directoryOverlays, gitStatusByKey: compactedGitStatusByKey,
  });
}

const OVER_BUDGET_IDLE_MS = 60_000;

type LiveIndexReference = Pick<WeakRef<LiveNavigationIndex>, "deref">;
type LiveScope = {
  live?: LiveNavigationIndex;
  reference: LiveIndexReference;
  bytes: number;
  lastReadAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  overBudgetDeadlineAt?: number;
  unsubscribe: () => void;
};
type LiveOwner = {
  overlay: ReturnType<typeof getDesktopOverlayStore>;
  scopes: Map<AppServerBackendScope, LiveScope>;
  seededScopes: Set<AppServerBackendScope>;
};
const liveOwners = new WeakMap<DesktopBackendRegistry, LiveOwner>();
const liveVisibilityCheckpoints = new WeakMap<LiveNavigationIndex, number>();

type LiveIndexRetentionTestSeam = {
  budgetBytes?: number;
  idleReleaseMs?: number;
  now?: () => number;
};
let liveIndexRetentionSeam: LiveIndexRetentionTestSeam | undefined;

function liveIndexRetainedBudget(): number {
  return liveIndexRetentionSeam?.budgetBytes ?? NAVIGATION_RETAINED_BYTE_BUDGET;
}

function liveIndexIdleReleaseMs(): number {
  return liveIndexRetentionSeam?.idleReleaseMs ?? OVER_BUDGET_IDLE_MS;
}

function liveIndexNow(): number {
  return liveIndexRetentionSeam?.now?.() ?? Date.now();
}

function clearOverBudgetIdleRelease(scope: LiveScope): void {
  if (scope.idleTimer) clearTimeout(scope.idleTimer);
  scope.idleTimer = undefined;
  scope.overBudgetDeadlineAt = undefined;
}

function scheduleOverBudgetIdleRelease(
  owner: LiveOwner,
  backend: AppServerBackendScope,
  scope: LiveScope,
  live: LiveNavigationIndex,
  deadlineAt: number,
): void {
  const remainingMs = deadlineAt - liveIndexNow();
  if (remainingMs <= 0) {
    clearOverBudgetIdleRelease(scope);
    if (scope.live === live) {
      scope.live = undefined;
      live.setTrayBudget(0);
    }
    return;
  }
  if (scope.idleTimer) clearTimeout(scope.idleTimer);
  scope.overBudgetDeadlineAt = deadlineAt;
  scope.idleTimer = setTimeout(() => {
    if (owner.scopes.get(backend) !== scope) return;
    clearOverBudgetIdleRelease(scope);
    if (scope.live === live) {
      scope.live = undefined;
      live.setTrayBudget(0);
    }
  }, remainingMs);
  scope.idleTimer.unref?.();
}

function retainScopeOnRead(
  owner: LiveOwner,
  backend: AppServerBackendScope,
  scope: LiveScope,
  live: LiveNavigationIndex,
): void {
  scope.lastReadAt = liveIndexNow();
  if (scope.bytes <= 0) return;
  const budget = liveIndexRetainedBudget();
  if (scope.live === live && scope.bytes <= budget && scope.overBudgetDeadlineAt === undefined) return;
  admitLiveIndex(owner, backend, live, scope.bytes);
}

/** Test-only seam to control live-index retention bounds without real GC timing. */
export function setLiveIndexRetentionForTests(seam?: LiveIndexRetentionTestSeam): void {
  liveIndexRetentionSeam = seam;
}

/** Test-only seam: expire any idle over-budget leases, then optionally simulate
 * garbage collection of every scope not strongly retained. */
export function collectUnretainedLiveIndexesForTests(
  registry: DesktopBackendRegistry,
  options?: { collect?: boolean },
): number {
  const owner = liveOwners.get(registry);
  if (!owner) return 0;
  const now = liveIndexNow();
  let expired = 0;
  for (const scope of owner.scopes.values()) {
    if (scope.live && scope.overBudgetDeadlineAt !== undefined && now >= scope.overBudgetDeadlineAt) {
      const live = scope.live;
      clearOverBudgetIdleRelease(scope);
      scope.live = undefined;
      live.setTrayBudget(0);
      expired += 1;
    }
  }
  if (options?.collect === false) return expired;
  let collected = 0;
  for (const scope of owner.scopes.values()) {
    if (!scope.live && scope.reference.deref()) {
      scope.reference = { deref: () => undefined };
      collected += 1;
    }
  }
  return collected;
}

function disposeLiveOwner(owner: LiveOwner): void {
  for (const scope of owner.scopes.values()) {
    clearOverBudgetIdleRelease(scope);
    scope.unsubscribe();
    scope.reference.deref()?.close();
  }
}

export function disposeLiveIndexesForTests(registry: DesktopBackendRegistry): void {
  const owner = liveOwners.get(registry);
  if (owner) disposeLiveOwner(owner);
  liveOwners.delete(registry);
}

/** Test-only inspection of current live-index retention state for a registry. */
export function inspectLiveIndexRetentionForTests(registry: DesktopBackendRegistry): Array<{
  backend: AppServerBackendScope;
  retained: boolean;
  alive: boolean;
  current: boolean;
  bytes: number;
  idleReleaseAt?: number;
}> {
  const owner = liveOwners.get(registry);
  if (!owner) return [];
  return [...owner.scopes.entries()].map(([backend, scope]) => {
    const live = scope.reference.deref();
    const published = live?.readPublished();
    return {
      backend,
      retained: Boolean(scope.live),
      alive: Boolean(live),
      current: Boolean(published && live?.isCurrent(published)),
      bytes: scope.bytes,
      ...(scope.overBudgetDeadlineAt !== undefined ? { idleReleaseAt: scope.overBudgetDeadlineAt } : {}),
    };
  });
}

// A single oversized inventory can finish serving its readers and background
// verification. Neither the registry listener nor the reuse slot keeps it alive.
function listenToLiveIndex(registry: DesktopBackendRegistry, scope: { reference: LiveIndexReference }): () => void {
  const stop = registry.onEvent((event) => {
    const live = scope.reference.deref();
    if (live) live.event(event);
    else stop();
  });
  return stop;
}

function admitLiveIndex(owner: LiveOwner, backend: AppServerBackendScope, live: LiveNavigationIndex, bytes: number): void {
  const scope = owner.scopes.get(backend);
  if (scope?.reference.deref() !== live) return;
  const budget = liveIndexRetainedBudget();
  const hardCap = Math.max(budget, NAVIGATION_INDEX_MAX_INPUT_BYTES);
  let admittedBytes = bytes;
  if (admittedBytes > budget) {
    live.setTrayBudget(0);
    admittedBytes = live.releaseOptionalAcceleration(budget);
  }
  scope.bytes = admittedBytes;
  if (admittedBytes <= budget) {
    clearOverBudgetIdleRelease(scope);
    scope.live = live;
  } else if (admittedBytes <= hardCap) {
    // Tie the over-budget idle lease strictly to explicit reader access so
    // background events neither extend the deadline nor resurrect an idle scope.
    const deadlineAt = scope.lastReadAt + liveIndexIdleReleaseMs();
    if (liveIndexNow() < deadlineAt) {
      scope.live = live;
      scheduleOverBudgetIdleRelease(owner, backend, scope, live, deadlineAt);
    } else {
      clearOverBudgetIdleRelease(scope);
      scope.live = undefined;
    }
  } else {
    clearOverBudgetIdleRelease(scope);
    scope.live = undefined;
  }
  let total = 0;
  for (const candidate of owner.scopes.values()) if (candidate.live) total += candidate.bytes;
  if (total > budget) {
    for (const candidate of owner.scopes.values()) {
      if (total <= budget) break;
      if (candidate === scope || !candidate.live) continue;
      candidate.live.setTrayBudget(0);
      const shrunk = candidate.live.releaseOptionalAcceleration(0);
      total -= candidate.bytes - shrunk;
      candidate.bytes = shrunk;
    }
  }
  for (const [key, candidate] of owner.scopes) {
    if (total <= budget) break;
    if (candidate === scope || !candidate.live) continue;
    total -= candidate.bytes;
    clearOverBudgetIdleRelease(candidate);
    candidate.live.setTrayBudget(0);
    owner.scopes.delete(key);
    candidate.unsubscribe();
  }
  const active = [...owner.scopes.values()].flatMap((candidate) => candidate.live ? [candidate.live] : []);
  const spare = Math.max(0, budget - total);
  const share = Math.floor(spare / (2 * Math.max(1, active.length)));
  if (!scope.live) live.setTrayBudget(0);
  for (const admitted of active) admitted.setTrayBudget(share);
}

function liveOwnerIndex(registry: DesktopBackendRegistry, backend: AppServerBackendScope, callerReason: string,
  overlay: ReturnType<typeof getDesktopOverlayStore>, announce: boolean): LiveNavigationIndex {
  let owner = liveOwners.get(registry);
  if (owner?.overlay !== overlay) {
    if (owner) disposeLiveOwner(owner);
    liveOwners.set(registry, owner = { overlay, scopes: new Map(), seededScopes: new Set() });
  }
  const existing = owner.scopes.get(backend);
  const cached = existing?.reference.deref();
  if (existing) {
    owner.scopes.delete(backend);
    if (cached) {
      owner.scopes.set(backend, existing);
      retainScopeOnRead(owner, backend, existing, cached);
      return cached;
    }
    clearOverBudgetIdleRelease(existing);
    existing.unsubscribe();
  }
  if (owner.scopes.size >= 8) {
    const oldest = owner.scopes.keys().next().value!;
    const evicted = owner.scopes.get(oldest)!;
    clearOverBudgetIdleRelease(evicted);
    evicted.unsubscribe();
    owner.scopes.delete(oldest);
  }
  type CheckoutFields = Pick<AppServerThreadSummary, "projectKey" | "linkedDirectories" | "observedGitBranch">;
  function checkoutFields({ projectKey, linkedDirectories, observedGitBranch }: CheckoutFields): CheckoutFields {
    return { projectKey, linkedDirectories, observedGitBranch };
  }
  let checkouts = new Map<string, { input: CheckoutFields; output: CheckoutFields }>();
  let checkoutEvidence = new Map<string, NavigationCheckoutEvidence>();
  const checkoutSignaturesById = new Map<string, string>();
  const checkoutSignatures = new Map<string, Set<string>>();
  function checkoutSignature(row: AppServerThreadSummary): string | undefined {
    return navigationCheckoutPath(row) && JSON.stringify([row.projectKey, row.linkedDirectories, row.observedGitBranch]);
  }
  function rememberCheckoutSignature(id: string, signature: string): void {
    checkoutSignaturesById.set(id, signature);
    const known = checkoutSignatures.get(signature);
    if (known) known.add(id);
    else checkoutSignatures.set(signature, new Set([id]));
  }
  let managedKeys: ReadonlySet<string> | undefined;
  // Keep SQLite's aggregate admission limit across incremental joins as well.
  const rowBytes = new Map<string, number>();
  let totalBytes = 0;
  let directoryBytes = 0;
  function measureRow(key: string, bytes: number): void {
    totalBytes += bytes - (rowBytes.get(key) ?? 0);
    if (bytes) rowBytes.set(key, bytes);
    else rowBytes.delete(key);
  }
  let aliases: Parameters<typeof overlay.readNavigationQueryThreads>[0]["worktreeRepositoryAliases"];
  let seedJoin: {
    version: string;
    joinedAt: number;
    expiresAt: number;
    workspaceRoots: string[];
    threads: AppServerThreadSummary[];
    aliases: typeof aliases;
    joined: ReturnType<typeof overlay.readNavigationQueryIndex>;
  } | undefined;
  const handoffChildren = new Map<string, Set<string>>();
  const handoffSources = new Map<string, Set<string>>();
  function rememberHandoffDependency(child: string, dependency: string): void {
    const children = handoffChildren.get(dependency);
    if (children) children.add(child);
    else handoffChildren.set(dependency, new Set([child]));
    const sources = handoffSources.get(child);
    if (sources) sources.add(dependency);
    else handoffSources.set(child, new Set([dependency]));
  }
  function forgetHandoffDependencies(id: string): void {
    for (const dependency of handoffSources.get(id) ?? []) {
      const children = handoffChildren.get(dependency)!;
      children.delete(id);
      if (!children.size) handoffChildren.delete(dependency);
    }
    handoffSources.delete(id);
  }
  function useCheckout<T extends AppServerThreadSummary>(input: T): T {
    const prior = checkouts.get(buildThreadIdentityKey(input.source, input.id));
    if (!prior || prior.input.projectKey !== input.projectKey || !isDeepStrictEqual(prior.input.linkedDirectories, input.linkedDirectories)) return input;
    return { ...input, linkedDirectories: prior.output.linkedDirectories,
      ...(prior.input.observedGitBranch !== prior.output.observedGitBranch ? { observedGitBranch: prior.output.observedGitBranch } : {}) };
  }
  const live = new LiveNavigationIndex({
    backend, recheckMs: DIRECTORY_SET_RECHECK_INTERVAL_MS,
    visibility: backend === "all" ? (observedAt) => {
      const version = overlay.readOwnerNavigationSourceVersion?.();
      const fence = registry.navigationDirectoryScope?.checkpoint();
      latestVisibilityScanByRegistry.set(registry, observedAt);
      return (index, edit) => {
        if (latestVisibilityScanByRegistry.get(registry) !== observedAt || version !== overlay.readOwnerNavigationSourceVersion?.()
          || registry.navigationDirectoryScope?.checkpoint() !== fence) return;
        if (index.coverage?.state === "complete" && fence !== undefined) liveVisibilityCheckpoints.set(live, fence);
        if (index.coverage?.state === "complete" && edit && fence !== undefined
          && registry.navigationDirectoryScope.rememberLifecycle(fence, edit.row, edit.directory?.key, edit.added)) {
          registry.rememberNavigationVisibilityIndex?.(index, edit);
          return;
        }
        if (fence !== undefined) registry.navigationDirectoryScope.remember(index, fence);
        if (index.coverage?.state === "complete") registry.rememberNavigationVisibilityIndex?.(index);
        if (announce) getNavigationDirectorySetAnnouncer().observe(index.directories);
      };
    } : undefined,
    version: () => (overlay.readOwnerNavigationSourceVersion?.() ?? overlay.readNavigationSourceVersion?.() ?? "")
      + "|" + readMessagingBindingsRevision(),
    summaryCheckpoint: () => backend === "all" || backend === "codex"
      ? registry.navigationDirectoryScope?.summaryCheckpoint()
      : undefined,
    sqlite: (rows) => registry.reconcileSqliteNavigationThreads(rows, backend),
    changedKeys: (before, after) => {
      const [storage, bindings] = before.split("|");
      const [nextStorage, nextBindings] = after.split("|");
      return bindings === nextBindings ? overlay.readChangedNavigationThreadKeys?.(storage!, nextStorage!) : undefined;
    },
    list: async (scope, seed, forceRefresh, archiveDisplay) => {
      const provider = scope === "all" ? undefined : scope;
      const checking = registry.getStartupProviderRefreshStatus?.()?.state === "checking";
      const saved = (seed || checking) && (registry.readSavedNavigationThreads?.(provider) ?? registry.readStartupNavigationThreads?.(provider));
      if (saved) archiveDisplay?.bind((caller) => registry.requestStartupNavigationArchiveMetadata?.(provider, caller));
      const rows = await (saved || withCodexRequestActivity({ countsAsActivity: false }, () => registry.listThreads({
        backend: provider, callerReason, cacheOnlyArchivedMetadata: true, archiveDisplay,
        enrichDirectories: false, skipPendingDirectoryEnrichment: true, ...(forceRefresh ? { forceRefresh } : {}),
      })));
      return { rows, verifyAfterSeed: Boolean(saved) && !checking,
        checkoutsAfterSeed: seed && !saved && !checking && rows.some((row) => row.source === "codex" && (row.projectKey || row.gitOriginUrl)), coverage: checking || saved ? { state: "checking" }
        : registry.isIncompleteThreadList?.(rows) ? { state: "degraded", failedProviders: 1 } : { state: "complete" } };
    },
    shouldSeed: () => !owner.seededScopes.has(backend),
    onPublished: (index) => {
      if (index.coverage?.state === "complete" || index.coverage?.state === "degraded") {
        owner.seededScopes.add(backend);
      }
    },
    cached: (provider, threadId) => registry.getCachedNavigationThread?.({ backend: provider, threadId }) ?? registry.getCachedThreadSummary?.({ backend: provider, threadId }),
    refresh: (backend, threadId, activity, workers) => registry.refreshNavigationThread?.({ backend, threadId }, activity, workers),
    verifySeedDirectories: (index) => index.directories.some((directory) => directory.kind === "directory" && directory.path && path.isAbsolute(directory.path)),
    status: (row) => registry.navigationThreadStatus?.(row),
    workspaceRoots: resolveScratchProjectsRoots,
    needsCheckoutRefresh: (previous, row) => {
      if ((row ?? previous)?.source !== "codex") return false;
      // Same-origin siblings can supply inherited links. Removing a checkout
      // can also remove the only known primary for a separate Git directory.
      if (previous?.gitOriginUrl || row?.gitOriginUrl) return true;
      if (previous && row) return Boolean(navigationCheckoutPath(previous) || navigationCheckoutPath(row));
      if (previous) {
        const signature = checkoutSignature(previous);
        return Boolean(signature && (checkoutSignatures.get(signature)?.size ?? 0) < 2);
      }
      const signature = row && checkoutSignature(row);
      if (!row || !signature) return false;
      const donor = checkoutSignatures.get(signature)?.values().next().value;
      const checkout = donor === undefined ? undefined : checkouts.get(donor);
      if (!checkout) return true;
      const cwd = navigationCheckoutPath(row)!;
      // The Git store owns the observation's lifetime. A matching provider
      // signature alone cannot tell whether checkout geometry has changed.
      return readNavigationCheckout(cwd).then((observed) => {
        if (!isDeepStrictEqual(observed, checkoutEvidence.get(cwd))) return true;
        checkoutEvidence.set(cwd, observed);
        const id = buildThreadIdentityKey(row.source, row.id);
        checkouts.set(id, checkout);
        rememberCheckoutSignature(id, signature);
        return false;
      });
    },
    join: (rows, coverage, mode, seedCurrent) => listingDiagnostics.trace("index", {}, async () => {
      const seed = seedJoin;
      seedJoin = undefined;
      const enrich = mode !== "saved";
      const evidence = mode === "refresh" ? new Map<string, NavigationCheckoutEvidence>() : checkoutEvidence;
      const projected = mode === "refresh" ? await projectNavigationCheckoutDirectories(rows, AbortSignal.timeout(30_000), () => {}, {
        recordCheckout: (cwd, observed) => { evidence.set(cwd, observed); },
      }) : { threads: rows.map(useCheckout), worktreeRepositoryAliases: aliases };
      aliases = projected.worktreeRepositoryAliases;
      checkoutEvidence = evidence;
      checkouts = new Map(rows.map((input, i) => [buildThreadIdentityKey(input.source, input.id),
        { input: checkoutFields(input), output: checkoutFields(projected.threads[i]!) }]));
      if (mode !== "reuse") {
        checkoutSignatures.clear();
        checkoutSignaturesById.clear();
        if (mode === "refresh") for (const row of rows) {
          const signature = checkoutSignature(row);
          if (signature) rememberCheckoutSignature(buildThreadIdentityKey(row.source, row.id), signature);
        }
      }
      const workspaceRoots = resolveScratchProjectsRoots();
      const version = seedCurrent?.() ? overlay.readNavigationSeedJoinVersion?.() : undefined;
      const now = version === undefined ? 0 : Date.now();
      let expiresAt = Infinity;
      let joined: ReturnType<typeof overlay.readNavigationQueryIndex>;
      if (seed && seed.version === version && seed.joinedAt <= now && now < seed.expiresAt
        && isDeepStrictEqual(seed.threads, projected.threads)
        && isDeepStrictEqual(seed.aliases, aliases) && isDeepStrictEqual(seed.workspaceRoots, workspaceRoots)) {
        // The seed also populated the row byte accounting and handoff dependencies.
        joined = seed.joined;
      } else {
        handoffChildren.clear();
        handoffSources.clear();
        rowBytes.clear();
        totalBytes = 0;
        const inboxClock = mode === "saved" && version !== undefined ? { now,
          observeSnooze: (until: number) => { if (until > now) expiresAt = Math.min(expiresAt, until); },
        } : undefined;
        joined = overlay.readNavigationQueryIndex({ backend, ...projected, workspaceRoots,
          inboxClock,
          measureRow, measureDirectories: (bytes) => { directoryBytes = bytes; },
          managedMembership: (keys) => { managedKeys = keys; }, handoffDependency: rememberHandoffDependency });
      }
      const threads = registry.withNavigationSubAgentActivity(await decorateNavigationRows(joined.threads, registry));
      const directories = await projectDirectories(joined, threads, overlay, enrich);
      if (mode === "saved" && version !== undefined && seedCurrent?.() && overlay.readNavigationSeedJoinVersion?.() === version) {
        seedJoin = { version, joinedAt: now, expiresAt, workspaceRoots, threads: projected.threads, aliases, joined };
      }
      return { ...directories, threads: applySidebarStackRows(registry, backend, threads), coverage,
        evaluatedAt: Date.now(),
        inputRequestThreadKeys: registry.getNavigationInputRequestThreadKeys(),
        ...registry.getNavigationPendingRequestThreadKeysByKind?.(),
        openQuestionThreadKeys: getLocalOpenQuestionThreadKeys() };
    }),
    releaseSeedJoin: () => { seedJoin = undefined; },
    decorate: (rows) => applySidebarStackRows(registry, backend, rows),
    forget: (id) => {
      measureRow(id, 0);
      checkouts.delete(id);
      forgetHandoffDependencies(id);
      const signature = checkoutSignaturesById.get(id);
      if (signature) {
        checkoutSignaturesById.delete(id);
        const known = checkoutSignatures.get(signature)!;
        known.delete(id);
        if (!known.size) checkoutSignatures.delete(signature);
      }
    },
    dependents: (id) => handoffChildren.get(id),
    projectRows: async (inputs, hasProvider) => {
      for (const row of inputs) forgetHandoffDependencies(buildThreadIdentityKey(row.source, row.id));
      const rows = inputs.map(useCheckout);
      const { threads } = overlay.readNavigationQueryThreads({ backend, threads: rows, workspaceRoots: resolveScratchProjectsRoots(),
        worktreeRepositoryAliases: aliases, hasProvider, measureRow, handoffDependency: rememberHandoffDependency,
        managedMembership: (current) => {
          if (managedKeys && managedKeys !== current) {
            live.refreshRows([...managedKeys].filter((key) => !current.has(key)));
            live.refreshRows([...current].filter((key) => !managedKeys!.has(key)));
          }
          managedKeys = current;
        },
      });
      if (totalBytes + directoryBytes > NAVIGATION_INDEX_MAX_INPUT_BYTES) throw new Error("Owner navigation overlay index exceeds its 32 MiB admission budget.");
      return registry.withNavigationSubAgentActivity(await decorateNavigationRows(threads, registry));
    },
    directories: async (threads) => projectDirectories(overlay.readNavigationQueryDirectories(threads, resolveScratchProjectsRoots(), totalBytes,
      (bytes) => { directoryBytes = bytes; }),
      threads, overlay, true),
    inputKeys: () => registry.getNavigationInputRequestThreadKeys(),
    ...(registry.getNavigationPendingRequestThreadKeysByKind
      ? { requestKindKeys: () => registry.getNavigationPendingRequestThreadKeysByKind() }
      : {}),
    openQuestionKeys: () => getLocalOpenQuestionThreadKeys(),
    notify: (row, options) => {
      const reconciliationDiagnostic = options?.reconciliation && listingDiagnostics.publishReconciliation({ ...options.reconciliation, localOnly: options.localOnly,
        provider: backend === "all" || backend === "codex" || backend === "claude" ? backend : "acp" });
      void registry.publishLocalEvent?.({
        backend: row?.backend ?? (backend === "all" ? "codex" : backend),
        ...(options?.localOnly ? { federationLocalOnly: true as const } : {}),
        notification: {
          method: "navigation/invalidated", params: row
            ? { sourceMethod: NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD, threadId: row.threadId }
            : { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD, ...options?.directoryGit, ...options?.rowDelta, ...options?.directoryDelta,
              ...(reconciliationDiagnostic ? { reconciliationDiagnostic } : {}) },
        },
      }).catch((error: unknown) => navigationQueryLog.warn("navigation reconciliation notification failed", { error: String(error) }));
    },
    retentionChanged: (bytes) => admitLiveIndex(owner, backend, live, bytes),
    failed: (error) => navigationQueryLog.warn("navigation reconciliation failed", { error: String(error) }),
  });
  const scope: LiveScope = { live, reference: new WeakRef(live), bytes: 0, lastReadAt: liveIndexNow(), unsubscribe: () => {} };
  scope.unsubscribe = listenToLiveIndex(registry, scope);
  owner.scopes.set(backend, scope);
  return live;
}
