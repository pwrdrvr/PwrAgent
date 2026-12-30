import { ArchiveDisplayDemand } from "./archive-display-demand";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { normalizeRenamedTitleSource } from "@pwragent/shared/contracts/normalized-app-server";
import type { AppServerBackendKind, AppServerBackendScope, AppServerThreadSummary, CodexNativeSubAgentSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey, parseThreadIdentityKey, type NavigationDirectoryGitRevisions, type NavigationDirectorySummary, type NavigationThreadSummary, type NavigationIdentity } from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS, NAVIGATION_LIVE_INDEX_RECONCILED_METHOD, NAVIGATION_STACK_MEMBERSHIP_UPDATED_METHOD, NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD, navigationInvalidationMayChangeMembership, navigationQueryEventRequiresRefresh, readNavigationDirectoryScope, readNavigationReconciledDirectories, readNavigationReconciledRows, readReconciledDirectoryGit,
  type NavigationReconciledDirectories, type NavigationReconciledRows } from "@pwragent/shared/navigation-query-events";
import { navigationReconciliationBroadField, type NavigationReconciliationBroadField, type NavigationReconciliationEvidence,
  type NavigationReconciliationGapSource } from "@pwragent/shared/navigation-reconciliation-diagnostics";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import { compactNavigationProviderRow } from "@pwragent/shared/navigation-state";
import { createNavigationQuerySnapshot, replaceNavigationQueryMember, replaceNavigationQueryRows, navigationDirectoryGitRevisions, navigationQuerySnapshotAuxiliaryBytes, navigationQuerySnapshotSharedThreads, navigationSettledThreadKeys, releaseNavigationQuerySnapshotProjection, setNavigationQuerySnapshotTrayBudget,
  type NavigationDirectoryActivity, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { retainedIndexBytes } from "./navigation-index-read-pool";
import { nextNavigationObservation } from "./navigation-observation-clock";
import { NavigationDirectoryMembership, type DirectoryLifecycleEdit } from "./navigation-directory-membership";
import { isPersistedNativeSubAgentRow } from "./codex-native-subagents";
import { isDeepStrictEqual } from "node:util";

type CompactLiveNativeSubAgent = Pick<CodexNativeSubAgentSummary, "threadId" | "threadStatus" | "createdAt" | "updatedAt">;
type ProviderRow = AppServerThreadSummary & {
  nativeSubAgentCount?: number;
  liveNativeSubAgents?: CompactLiveNativeSubAgent[];
};
type ApplyViewer = (index: NavigationQueryIndex) => NavigationQueryIndex;
type ReconciledDirectoryGit = {
  directoryGitChanges: { key: string; revisions: NavigationDirectoryGitRevisions }[];
  directoryGitBackend: AppServerBackendScope;
};
type ReconciliationEvidence = Omit<NavigationReconciliationEvidence, "provider" | "localOnly">;
type DirectoryReconciliation = Pick<ReconciliationEvidence, "reason" | "proof" | "proofKeys" | "broadField"> & {
  directoryGit?: ReconciledDirectoryGit;
  activityKeys?: string[];
};
export type NavigationViewerProjection = {
  source: object;
  /** Local rows and directory positions precede all mounted peers. */
  appendsPins?: true;
  prepare(): Promise<ApplyViewer>;
};
type ViewerState = {
  epoch: number;
  version: string;
  serveStale: boolean;
  prepare?: Promise<void>;
  apply?: ApplyViewer;
  observation?: number;
  page?: { owner: NavigationQueryIndex; index: NavigationQueryIndex };
};

type Listing = { rows: AppServerThreadSummary[]; coverage: NavigationQueryIndex["coverage"]; verifyAfterSeed?: boolean; checkoutsAfterSeed?: boolean };
type RowChange = {
  backend: AppServerBackendKind;
  id: string;
  enrichment?: boolean;
  removed?: boolean;
  discovered?: boolean;
  replayed?: boolean;
  listing?: ProviderRow;
  directoriesChanged?: boolean;
  activity?: boolean;
  workers?: boolean;
  provider?: Partial<ProviderRow>;
};
type RowPatch = {
  rows: Map<number, NavigationThreadSummary>;
  directories: Map<number, NavigationDirectoryActivity>;
  observation?: {
    observedAt: number;
    inputRequestThreadKeys: ReadonlySet<string>;
    approvalRequestThreadKeys?: ReadonlySet<string>;
    userInputRequestThreadKeys?: ReadonlySet<string>;
    openQuestionThreadKeys?: ReadonlySet<string>;
    evaluatedAt?: number;
  };
};

function clearRowPatch(patch: RowPatch): void {
  patch.rows.clear();
  patch.directories.clear();
  patch.observation = undefined;
}

type Source = {
  backend: AppServerBackendScope;
  recheckMs?: number;
  visibility?(observedAt: number): (index: NavigationQueryIndex, edit?: DirectoryLifecycleEdit) => void;
  version(): string;
  summaryCheckpoint?(): number | undefined;
  sqlite(rows: ProviderRow[]): Promise<ProviderRow[]>;
  changedKeys(before: string, after: string): string[] | undefined;
  list(scope: AppServerBackendScope, saved: boolean, forceRefresh?: boolean, archiveDisplay?: ArchiveDisplayDemand): Promise<Listing>;
  /** Initial startup uses a saved seed followed by live verification; warm rebuilds after retention eviction skip straight to live listing. */
  shouldSeed?(): boolean;
  onPublished?(index: NavigationQueryIndex): void;
  verifySeedDirectories?(index: NavigationQueryIndex): boolean;
  status?(row: ProviderRow): ProviderRow["threadStatus"];
  refresh?(backend: AppServerBackendKind, id: string, activity: boolean, workers: boolean): Promise<AppServerThreadSummary | undefined> | undefined;
  cached(backend: AppServerBackendKind, id: string): AppServerThreadSummary | undefined;
  workspaceRoots?(): string[];
  needsCheckoutRefresh?(previous: ProviderRow | undefined, row: ProviderRow | undefined): boolean | Promise<boolean>;
  join(rows: ProviderRow[], coverage: NavigationQueryIndex["coverage"], checkouts: "saved" | "reuse" | "refresh",
    seedCurrent?: () => boolean): Promise<NavigationQueryIndex>;
  releaseSeedJoin?(): void;
  decorate?(rows: NavigationThreadSummary[]): NavigationThreadSummary[];
  forget?(key: string): void;
  dependents?(key: string): Iterable<string> | undefined;
  projectRows(rows: ProviderRow[], hasProvider: (key: string) => boolean): Promise<NavigationThreadSummary[]>;
  directories(rows: NavigationThreadSummary[]): Promise<Pick<NavigationQueryIndex, "directories" | "directoryCaseAliases" | "worktreeProjectAliases" | "worktreeRepositorySources">>;
  inputKeys(): ReadonlySet<string>;
  requestKindKeys?(): {
    approvalRequestThreadKeys: ReadonlySet<string>;
    userInputRequestThreadKeys: ReadonlySet<string>;
  };
  openQuestionKeys?(): ReadonlySet<string>;
  notify(row?: NavigationIdentity, options?: { localOnly?: boolean; directoryGit?: ReconciledDirectoryGit;
    rowDelta?: { reconciledRows: NavigationReconciledRows };
    directoryDelta?: { reconciledDirectories: NavigationReconciledDirectories };
    reconciliation?: ReconciliationEvidence }): void;
  retentionChanged?(bytes: number): void;
  failed(error: unknown): void;
};

/** These redraw their own row and its project's counts. Any other difference,
 * including a field added later, can move a row between groups. */
const ROW_ONLY_FIELDS: ReadonlySet<string> = new Set<keyof NavigationThreadSummary>([
  "title", "titleSource", "threadStatus", "updatedAt", "inbox", "summary", "contextWindow",
  "gitWorkingState", "gitWorkingStateFetchedAt", "hasActiveSubAgent", "hasBackgroundTasks", "hasAgentCommands", "scheduledReturn",
  "model", "serviceTier", "reasoningEffort", "fastMode", "executionMode",
  "lastTurnFailedAt", "hasOpenQuestion", "queueHeld", "dependencyWaiting", "dependencyReview", "dependencyBlocked",
  "prAutoDispatchEnabled", "prAutoDispatchPending", "prAutoDispatchActive",
]);

/** Key order and an explicit `undefined` are storage details, not changes.
 * Every rejoined row passes through here, so equal rows must not allocate. */
function changedFields<T extends object>(before: T, after: T): string[] {
  const changed: string[] = [];
  if (before === after) return changed;
  for (const field in after) {
    const previous = before[field];
    const next = after[field];
    if (Object.is(previous, next)) continue;
    if (previous && next && typeof previous === "object" && typeof next === "object"
      && (JSON.stringify(previous) === JSON.stringify(next) || isDeepStrictEqual(previous, next))) continue;
    changed.push(field);
  }
  for (const field in before) if (before[field] !== undefined && !(field in after)) changed.push(field);
  return changed;
}

/** Name the changed rows only while every thread keeps its group. */
function reconcileRows(before: readonly NavigationThreadSummary[], after: readonly NavigationThreadSummary[]):
  { rows: NavigationThreadSummary[]; broadField?: NavigationReconciliationBroadField } {
  const rows: NavigationThreadSummary[] = [];
  if (before.length !== after.length) return { rows, broadField: "membership" };
  const reordered = before.some((row, position) => row.id !== after[position]!.id || row.source !== after[position]!.source);
  const previous = reordered ? new Map(before.map((row) => [key(row), row])) : undefined;
  let broadField: NavigationReconciliationBroadField | undefined;
  for (const [position, row] of after.entries()) {
    const id = previous && key(row);
    const prior = id === undefined ? before[position]! : previous!.get(id);
    if (!prior) return { rows, broadField: "membership" };
    // Each prior row answers once, so a repeated identity is a membership change.
    if (id !== undefined) previous!.delete(id);
    const fields = changedFields(prior, row);
    if (!fields.length) continue;
    rows.push(row);
    const moved = fields.find((field) => !ROW_ONLY_FIELDS.has(field));
    if (moved) broadField ??= navigationReconciliationBroadField(moved);
  }
  if (!broadField && !rows.length && reordered) broadField = "order";
  return { rows, ...(broadField ? { broadField } : {}) };
}

function directoryLaunchpadProjectionChanged(
  before: NavigationDirectorySummary["launchpad"],
  after: NavigationDirectorySummary["launchpad"],
): boolean {
  return Boolean(before) !== Boolean(after) || before?.backend !== after?.backend;
}

/** Certify coalesced writes only when every other directory input stayed equal,
 * apart from activity/launchpad changes that affected pages can refresh by key. */
function reconcileDirectories(before: readonly NavigationDirectorySummary[], after: readonly NavigationDirectorySummary[],
  backend: AppServerBackendScope, rows: ReadonlySet<string>): DirectoryReconciliation | undefined {
  const changes: ReconciledDirectoryGit["directoryGitChanges"] = [];
  const activityKeys: string[] = [];
  let reordered = false;
  const broad = (field: string): DirectoryReconciliation => ({ reason: "directory-delta", proof: "none", proofKeys: changes.length,
    broadField: navigationReconciliationBroadField(field) });
  const previous = new Map(before.map((directory) => [directory.key, directory]));
  if (before.length !== after.length || previous.size !== before.length) return broad("membership");
  for (const [position, next] of after.entries()) {
    const prior = previous.get(next.key);
    if (!prior) return broad("membership");
    if (before[position] !== prior) reordered = true;
    const fields = changedFields(prior, next);
    const hasChangedRow = next.threadKeys.some((id) => rows.has(id));
    const unexplained = fields.find((field) => field !== "gitStatus"
      && field !== "latestUpdatedAt"
      && field !== "launchpad"
      && !(field === "needsAttentionCount" && hasChangedRow));
    if (unexplained) return broad(unexplained);
    const activityChanged = (fields.includes("latestUpdatedAt") && !hasChangedRow)
      || (fields.includes("launchpad") && directoryLaunchpadProjectionChanged(prior.launchpad, next.launchpad));
    if (activityChanged) activityKeys.push(next.key);
    if (!fields.includes("gitStatus")) continue;
    const revisions = navigationDirectoryGitRevisions(next.gitStatus);
    if (!revisions) return { reason: "git-delta", proof: "unusable", proofKeys: changes.length + 1 };
    if (changes.length === NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS) return { reason: "git-delta", proof: "overflow", proofKeys: changes.length + 1 };
    changes.push({ key: next.key, revisions });
  }
  // Activity or a changed row can reorder projects; without either, nothing explains it.
  if (reordered && !rows.size && !activityKeys.length) return broad("order");
  if (!changes.length && !activityKeys.length) return undefined;
  const directoryGit = changes.length && readReconciledDirectoryGit(changes)
    ? { directoryGitChanges: changes, directoryGitBackend: backend } : undefined;
  if (changes.length && !directoryGit) {
    // Keys originate in the index's unique directory inventory. A rejected set
    // of valid revision pairs did not fit the directory scope's key/byte bounds.
    return { reason: "git-delta", proof: "overflow", proofKeys: changes.length };
  }
  if (activityKeys.length) {
    const directoryScope = readNavigationDirectoryScope({ version: 1, directoryKeys: activityKeys });
    if (!directoryScope) {
      return {
        reason: "directory-delta",
        proof: "overflow",
        proofKeys: activityKeys.length,
        broadField: "size",
      };
    }
    return {
      reason: "directory-delta",
      proof: "directories",
      proofKeys: activityKeys.length,
      ...(directoryGit ? { directoryGit } : {}),
      activityKeys,
    };
  }
  return { reason: "git-delta", proof: "directory-git", proofKeys: changes.length, directoryGit };
}

function setsEqual(left: ReadonlySet<string> | undefined, right: ReadonlySet<string> | undefined): boolean {
  if (left === right) return true;
  if ((left?.size ?? 0) !== (right?.size ?? 0)) return false;
  if (!left || !right) return true;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function requestKeysEqual(left: NavigationQueryIndex, right: NavigationQueryIndex): boolean {
  // Snapshot membership sets are proxies. Compare their entries explicitly.
  return setsEqual(left.inputRequestThreadKeys, right.inputRequestThreadKeys)
    && setsEqual(left.openQuestionThreadKeys, right.openQuestionThreadKeys)
    && setsEqual(left.approvalRequestThreadKeys, right.approvalRequestThreadKeys)
    && setsEqual(left.userInputRequestThreadKeys, right.userInputRequestThreadKeys);
}

function jsonBytes(value: unknown): number {
  return value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));
}

function directoryActivityBytes({ latestUpdatedAt, needsAttentionCount }: NavigationDirectoryActivity): number {
  return jsonBytes({ latestUpdatedAt, needsAttentionCount });
}

function compactLiveNativeSubAgents(row: ProviderRow): CompactLiveNativeSubAgent[] | undefined {
  // Claude and ACP native sub-agents come exclusively from SQLite `thread_sub_agents`;
  // never cache persisted SQLite card IDs on the provider row, or deleted/expired cards
  // would stay pinned across SQLite-only re-projections.
  if (row.source !== "codex") return undefined;
  if (row.codexNativeSubAgents !== undefined) {
    const live = row.codexNativeSubAgents
      .filter((agent) => !isPersistedNativeSubAgentRow(agent))
      .map((agent): CompactLiveNativeSubAgent => ({
        threadId: agent.threadId,
        ...(agent.threadStatus ? { threadStatus: agent.threadStatus } : {}),
        ...(agent.createdAt !== undefined ? { createdAt: agent.createdAt } : {}),
        ...(agent.updatedAt !== undefined ? { updatedAt: agent.updatedAt } : {}),
      }));
    return live.length > 0 ? live : undefined;
  }
  return row.liveNativeSubAgents?.length
    ? row.liveNativeSubAgents.map((agent) => ({ ...agent }))
    : undefined;
}

function compact(row: ProviderRow): ProviderRow {
  const liveNativeSubAgents = compactLiveNativeSubAgents(row);
  const explicitCount = row.source === "codex"
    && row.codexNativeSubAgents === undefined
    && row.liveNativeSubAgents === undefined
    && row.nativeSubAgentCount !== undefined
    && row.nativeSubAgentCount > 0
    ? row.nativeSubAgentCount
    : undefined;
  return structuredClone({
    ...compactNavigationProviderRow(row),
    ...(liveNativeSubAgents ? { liveNativeSubAgents } : {}),
    ...(explicitCount !== undefined ? { nativeSubAgentCount: explicitCount } : {}),
  });
}

function key(row: AppServerThreadSummary): string {
  return buildThreadIdentityKey(row.source, row.id);
}

function directoryInputsChanged(previous: NavigationThreadSummary, row: NavigationThreadSummary): boolean {
  return previous.projectKey !== row.projectKey || previous.gitOriginUrl !== row.gitOriginUrl
    || previous.createdAt !== row.createdAt || !isDeepStrictEqual(previous.linkedDirectories, row.linkedDirectories);
}

/** One writer per owner/scope. Readers retain immutable observations through asynchronous page projection.
 * Gaps request replacement inputs. A row notice received during replacement is drained before publication.
 */
export class LiveNavigationIndex {
  private providers = new Map<string, ProviderRow>();
  private rows = new Map<string, NavigationThreadSummary>();
  private positions = new Map<string, number>();
  private publishedPositions = this.positions;
  private positionEdit?: { id: string; position: number; added: boolean };
  private snapshot?: NavigationQueryIndex;
  private lastPatch?: { from: WeakRef<NavigationQueryIndex>; to: NavigationQueryIndex; rows: number[]; directories: number[] };
  private directoryPositions = new Map<string, number[]>();
  private directoryMembership?: NavigationDirectoryMembership;
  private lifecycleEdit?: DirectoryLifecycleEdit;
  private parentIds = new Map<string, number>();
  private changes = new Map<string, RowChange>();
  private readonly gaps = new Set<AppServerBackendScope | "overlay" | "saved" | "checkout" | "geometry">();
  private providerRefreshRevision = 0;
  private pending?: Promise<void>;
  private archiveObservation?: ArchiveDisplayDemand;
  private drainingArchiveDisplay?: ArchiveDisplayDemand;
  private nextArchiveDisplay?: ArchiveDisplayDemand;
  private reconciling = false;
  private directoryReconciliation = false;
  private background?: ReturnType<typeof Promise.withResolvers<void>>;
  private version: string;
  private summaryCheckpoint?: number;
  private staleServedToFederation = false;
  /** A reader took the last snapshot while a newer one was on its way. It has
   * already spent the notices for the edits that snapshot lacks. */
  private staleServed = false;
  private unannouncedGap = false;
  private disposed = false;
  private needsRetry = false;
  private scheduled?: NodeJS.Immediate;
  private viewerEpoch = 0;
  private viewerGapEpoch = -1;
  private seedCoverage?: NavigationQueryIndex["coverage"];
  private seedVerification?: AppServerBackendScope | "checkout";
  private visibilityChanged = true;
  private lastDiscovery = 0;
  private snoozeExpiredAt?: number;
  private readonly snoozeWakeTimes = new WeakMap<NavigationQueryIndex, number>();
  // The mounted remote cache is one source per host. Concurrent callers can
  // finish an older preparation independently when the source is replaced.
  private readonly viewers = new Map<object, ViewerState>();
  private providerBytes = 0;
  private ownerBytes = 0;
  private viewerBytes = 0;
  private readonly snapshotBytes = new WeakMap<NavigationQueryIndex, number>();

  private charge(index: NavigationQueryIndex, previous?: NavigationQueryIndex,
    changes?: { rows: number[]; directories: number[] }, sharedRows = 0,
    ownerDirectories?: NavigationQueryIndex["directories"]): number {
    let bytes = this.snapshotBytes.get(index);
    if (bytes === undefined) {
      const before = previous && this.snapshotBytes.get(previous);
      if (before !== undefined && previous && changes) {
        bytes = before;
        for (const i of changes.rows) {
          if (i >= sharedRows) bytes += jsonBytes(index.threads[i]) - jsonBytes(previous.threads[i]);
        }
        for (const i of changes.directories) bytes += directoryActivityBytes(index.directories[i]!) - directoryActivityBytes(previous.directories[i]!);
        if (index.inputRequestThreadKeys !== previous.inputRequestThreadKeys) {
          bytes += jsonBytes([...(index.inputRequestThreadKeys ?? [])]) - jsonBytes([...(previous.inputRequestThreadKeys ?? [])]);
        }
        if (index.approvalRequestThreadKeys !== previous.approvalRequestThreadKeys) {
          bytes += jsonBytes([...(index.approvalRequestThreadKeys ?? [])]) - jsonBytes([...(previous.approvalRequestThreadKeys ?? [])]);
        }
        if (index.userInputRequestThreadKeys !== previous.userInputRequestThreadKeys) {
          bytes += jsonBytes([...(index.userInputRequestThreadKeys ?? [])]) - jsonBytes([...(previous.userInputRequestThreadKeys ?? [])]);
        }
        if (index.openQuestionThreadKeys !== previous.openQuestionThreadKeys) {
          bytes += jsonBytes([...(index.openQuestionThreadKeys ?? [])]) - jsonBytes([...(previous.openQuestionThreadKeys ?? [])]);
        }
      } else {
        // Cached viewer leases and incremental patches already have a byte
        // baseline. Only a full measurement needs to index owner directories.
        const sharedDirectories = ownerDirectories && new Set(ownerDirectories);
        bytes = retainedIndexBytes(index, sharedRows, Infinity, undefined, sharedDirectories);
      }
      this.snapshotBytes.set(index, bytes);
    }
    return bytes + navigationQuerySnapshotAuxiliaryBytes(index);
  }

  private viewerSharedRows(owner: NavigationQueryIndex, index: NavigationQueryIndex, appendsPins?: boolean): number {
    const ownerShared = navigationQuerySnapshotSharedThreads(owner);
    if (ownerShared && navigationQuerySnapshotSharedThreads(index) === ownerShared) return ownerShared.length;
    return appendsPins && owner.threads.length <= index.threads.length ? owner.threads.length : 0;
  }

  private reportRetention(): void {
    // Provider rows, the published owner snapshot (plus its auxiliary indexes),
    // and the mounted viewer projection's non-shared delta. `this.rows` shares
    // frozen row references with `this.snapshot.threads`, and auxiliary bytes
    // already charge V8 Map/Set acceleration explicitly.
    this.source.retentionChanged?.(this.providerBytes + this.ownerBytes + this.viewerBytes);
  }

  /** Shed optional projection acceleration to fit within `targetBytes` before
   * evicting the live index. Releases the owner's projection first so a mounted
   * viewer snapshot keeps O(1) indexed trays for as long as possible. */
  releaseOptionalAcceleration(targetBytes = 0): number {
    const total = () => this.providerBytes + this.ownerBytes + this.viewerBytes;
    if (total() <= targetBytes) return total();
    if (this.snapshot && navigationQuerySnapshotAuxiliaryBytes(this.snapshot) > 0) {
      releaseNavigationQuerySnapshotProjection(this.snapshot);
      this.ownerBytes = this.charge(this.snapshot);
    }
    if (total() > targetBytes) {
      let viewerBytes = 0;
      for (const state of this.viewers.values()) {
        const page = state.page;
        if (!page || page.index === page.owner) continue;
        if (navigationQuerySnapshotAuxiliaryBytes(page.index) > 0) {
          releaseNavigationQuerySnapshotProjection(page.index);
        }
        viewerBytes += this.charge(
          page.index,
          undefined,
          undefined,
          this.viewerSharedRows(page.owner, page.index, true),
          page.owner.directories,
        );
      }
      this.viewerBytes = viewerBytes;
    }
    return total();
  }

  setTrayBudget(bytes: number): void {
    const indexes = new Set<NavigationQueryIndex>();
    if (this.snapshot) indexes.add(this.snapshot);
    for (const { page } of this.viewers.values()) if (page) indexes.add(page.index);
    const share = Math.floor(bytes / Math.max(1, indexes.size));
    for (const index of indexes) setNavigationQuerySnapshotTrayBudget(index, share);
  }

  constructor(private readonly source: Source) {
    this.version = source.version();
  }

  close(): void {
    this.disposed = true;
    this.setTrayBudget(0);
    this.seedVerification = undefined;
    this.source.releaseSeedJoin?.();
    if (this.scheduled) clearImmediate(this.scheduled);
  }

  private schedule(): void {
    if (this.scheduled || this.pending || !this.snapshot || this.disposed) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      void this.start().catch((error: unknown) => this.source.failed(error));
    });
  }

  private mark(change: RowChange): void {
    if (this.source.backend !== "all" && this.source.backend !== change.backend) return;
    const id = buildThreadIdentityKey(change.backend, change.id);
    const previous = this.changes.get(id);
    this.changes.set(id, {
      ...previous, ...change,
      enrichment: change.enrichment === true && (!previous || previous.enrichment === true),
      activity: change.activity || previous?.activity,
      replayed: change.replayed || previous?.replayed,
      workers: change.workers || previous?.workers,
      directoriesChanged: change.directoriesChanged || previous?.directoriesChanged,
      removed: change.discovered ? false : change.removed || previous?.removed,
      discovered: change.discovered || previous?.discovered,
      provider: { ...previous?.provider, ...change.provider },
    });
  }

  refreshRows(keys: Iterable<string>, enrichment = false): void {
    for (const key of keys) {
      const row = this.providers.get(key);
      if (row && (!this.changes.has(key) || (!enrichment && this.changes.get(key)?.enrichment))) {
        this.mark({ backend: row.source, id: row.id, enrichment });
      }
    }
    this.schedule();
  }

  event(event: AgentEvent): void {
    const n = event.notification;
    if (n.method === "navigation/invalidated" && (n.params.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD
      || n.params.sourceMethod === NAVIGATION_STACK_MEMBERSHIP_UPDATED_METHOD
      || n.params.sourceMethod === NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD)) return;
    if (n.method === "navigation/remoteThreadPins/changed" || n.method === "federation/peerStatus/changed"
      || n.method === "federation/eventStream/changed" || event.federationTarget?.scope === "remote") {
      if (n.method === "federation/peerStatus/changed" || navigationQueryEventRequiresRefresh(n.method, n.params)) {
        this.viewerEpoch++;
        if (n.method === "federation/eventStream/changed" || (n.method === "federation/peerStatus/changed" && n.params.status === "connected")) {
          this.viewerGapEpoch = this.viewerEpoch;
        }
      }
      return;
    }
    const replayed = n.method === "thread/started" && n.params.navigationChanged === false;
    if (n.method === "navigation/sidebarEnrichment/updated" || n.method === "pullRequest/status/updated"
      || (!replayed && !navigationQueryEventRequiresRefresh(n.method, n.params))) return;
    // A discovery notice can repeat the seed's pending scope. The gap set
    // alone cannot distinguish that notice from the scheduled verification.
    this.seedVerification = undefined;
    this.visibilityChanged ||= !replayed && navigationInvalidationMayChangeMembership(n.method);
    if (n.method === "navigation/providerThreads/refreshed") {
      const provider = (n.params as { backend?: AppServerBackendKind }).backend;
      if (!provider || this.source.backend === "all" || this.source.backend === provider) {
        this.providerRefreshRevision++;
        this.gaps.add(provider ?? this.source.backend);
      }
    } else if (n.method === "thread/pin/reordered") {
      for (const id of Object.keys(n.params.pinnedRanks ?? {})) {
        const ref = parseThreadIdentityKey(id);
        if (ref) this.mark({ backend: ref.backend, id: ref.threadId });
      }
      this.viewerEpoch++;
    } else {
      const params = n.params as {
        threadId?: string;
        parentThreadId?: string;
        parentThreadBackend?: AppServerBackendKind;
        parentThreadInstanceId?: string;
        thread?: { id?: string };
        threadIds?: string[];
      };
      const ids = n.method === "navigation/threadDirectories/updated"
        || n.method === "thread/settled/updated"
        || n.method === "thread/snooze/updated"
        ? (params.threadIds?.length ? params.threadIds : [params.threadId])
        : [params.threadId ?? params.thread?.id ?? params.parentThreadId];
      if (!ids?.length || !ids[0]) this.gaps.add("overlay");
      else for (const id of ids) {
        if (!id) continue;
        const status = n.method === "thread/status/changed" ? (n.params.status as { type?: unknown } | undefined)?.type
          : n.method === "turn/started" ? "active"
          : ["turn/completed", "turn/failed", "turn/cancelled"].includes(n.method) ? "idle" : undefined;
        const provider: Partial<ProviderRow> = {};
        if (n.method === "thread/executionMode/updated" && isThreadExecutionMode(n.params.executionMode)) provider.executionMode = n.params.executionMode;
        if (n.method === "thread/rewound" && typeof n.params.updatedAt === "number" && Number.isFinite(n.params.updatedAt)) provider.updatedAt = n.params.updatedAt;
        if (status === "active" || status === "idle" || status === "unknown" || status === "notLoaded") provider.threadStatus = status;
        if (n.method === "thread/name/updated" && typeof n.params.threadName === "string" && n.params.threadName.trim()) {
          provider.title = n.params.threadName.trim();
          provider.titleSource = normalizeRenamedTitleSource(n.params.titleSource);
        }
        const discovered = (n.method === "thread/started" && !replayed) || n.method === "thread/unarchived"
          || (n.method === "navigation/threadDirectories/updated" && n.params.reason === "thread-created");
        this.mark({ backend: event.backend, id, provider, replayed, activity: discovered || replayed
          || n.method === "turn/completed" || n.method === "turn/failed" || n.method === "turn/cancelled",
          workers: n.method === "thread/subAgents/updated", directoriesChanged: n.method === "navigation/threadDirectories/updated",
          discovered, removed: n.method === "thread/archived" || n.method === "thread/deleted" });
      }
      // `setThreadParent` also prepends the child into the local parent's
      // `subthreadOrder`; mark the parent row too so its updated order is
      // projected even before a versioned SQLite scan or across providers.
      if (
        n.method === "thread/parent/set"
        && typeof params.parentThreadId === "string"
        && params.parentThreadId
        && !params.parentThreadInstanceId
      ) {
        this.mark({ backend: params.parentThreadBackend ?? event.backend, id: params.parentThreadId });
      }
    }
    this.schedule();
  }

  private observeVersion(): void {
    const version = this.source.version();
    const before = this.version;
    if (before === version) return;
    this.version = version;
    if (this.directoryReconciliation) this.visibilityChanged = true;
    if (version.split(/[|:]/, 1)[0] !== before.split(/[|:]/, 1)[0]) {
      this.gaps.add("saved");
      this.unannouncedGap = true;
      return;
    }
    const keys = this.source.changedKeys(before, version);
    if (!keys) {
      this.gaps.add("overlay");
      this.unannouncedGap = true;
    } else this.refreshRows(keys);
  }

  private hasExpiredSnoozeIn(index: NavigationQueryIndex | undefined, now: number, start = 0): boolean {
    if (!index) return false;
    // Disclosed trays share this immutable index. Share its deadline check
    // too, even when their reads straddle different clock ticks.
    const cached = this.snoozeWakeTimes.get(index);
    if (cached !== undefined && (start === 0 || cached > now)) return cached <= now;
    const evaluatedAt = index.evaluatedAt ?? 0;
    let next = Infinity;
    for (let position = start; position < index.threads.length; position++) {
      const until = index.threads[position]!.snoozedUntil;
      if (until !== undefined && until > evaluatedAt && until < next) next = until;
    }
    if (start === 0) this.snoozeWakeTimes.set(index, next);
    return next <= now;
  }

  private hasExpiredSnooze(now: number): boolean {
    return this.hasExpiredSnoozeIn(this.snapshot, now);
  }

  private markExpiredSnoozes(now: number): void {
    if (!this.snapshot) return;
    const evaluatedAt = this.snapshot.evaluatedAt ?? 0;
    let found = false;
    for (const row of this.snapshot.threads) {
      if (row.snoozedUntil !== undefined && row.snoozedUntil > evaluatedAt && row.snoozedUntil <= now) {
        this.mark({ backend: row.source, id: row.id });
        found = true;
      }
    }
    if (found) this.snoozeExpiredAt = Math.max(this.snoozeExpiredAt ?? 0, now);
  }

  async read(displayCaller?: string, options?: { federated?: boolean }): Promise<NavigationQueryIndex> {
    this.observeVersion();
    const now = Date.now();
    if (this.hasExpiredSnooze(now)) {
      this.markExpiredSnoozes(now);
    }
    if (this.needsRetry || (this.snapshot && this.source.recheckMs && now - this.lastDiscovery >= this.source.recheckMs)) {
      this.gaps.add(this.source.backend);
      this.unannouncedGap = true;
    }
    if (displayCaller) {
      this.archiveObservation?.request(displayCaller);
      if (this.drainingArchiveDisplay && this.drainingArchiveDisplay !== this.archiveObservation) {
        this.drainingArchiveDisplay.request(displayCaller);
      }
      // A read can return the cached page while its revalidation is queued.
      // Promote that pass too. Later event-driven repairs get a fresh demand.
      if (this.gaps.size || (!this.snapshot && !this.drainingArchiveDisplay)) {
        this.nextArchiveDisplay ??= new ArchiveDisplayDemand();
        this.nextArchiveDisplay.request(displayCaller);
      }
    }
    if (this.snapshot && (this.gaps.size || this.reconciling)) {
      this.staleServed = true;
      if (options?.federated) this.staleServedToFederation = true;
      this.schedule();
      return this.snapshot;
    }
    if (!this.snapshot) await this.start();
    else if (this.pending || this.changes.size) {
      const pending = this.start();
      // A row edit normally completes before this read. Structural edits can
      // discover physical checkouts, in which case the last observation wins.
      await Promise.race([pending, this.background!.promise]);
      if (options?.federated && this.reconciling) this.staleServedToFederation = true;
    }
    return this.snapshot!;
  }

  /** The last published rows can indicate a pin even during startup discovery. */
  readPublished(): NavigationQueryIndex | undefined {
    return this.snapshot;
  }

  /** Return the published snapshot immediately only when it is complete, settled, and current. */
  readSettled(displayCaller?: string): NavigationQueryIndex | undefined {
    const index = this.snapshot;
    if (!index || index.coverage?.state !== "complete" || this.needsRetry) return undefined;
    const now = Date.now();
    if (this.source.recheckMs && now - this.lastDiscovery >= this.source.recheckMs) return undefined;
    if (this.summaryCheckpoint !== this.source.summaryCheckpoint?.()) return undefined;
    if (!this.isCurrent(index)) return undefined;
    if (displayCaller) this.archiveObservation?.request(displayCaller);
    return index;
  }

  /**
   * Return an up-to-date complete snapshot when the live index already owns a
   * complete inventory, draining lightweight incremental row patches (such as
   * status updates on non-settled threads) in place instead of forcing callers
   * into a full provider scan. Returns undefined when the live index is cold,
   * degraded, checking, or has structural gaps so callers fall back directly
   * to a fresh complete read.
   */
  async readComplete(display?: string | ArchiveDisplayDemand): Promise<NavigationQueryIndex | undefined> {
    if (this.disposed) return undefined;
    this.observeVersion();
    const now = Date.now();
    if (this.hasExpiredSnooze(now)) this.markExpiredSnoozes(now);
    const current = this.snapshot;
    if (!current || current.coverage?.state !== "complete" || this.needsRetry) return undefined;
    if (this.source.recheckMs && now - this.lastDiscovery >= this.source.recheckMs) return undefined;
    if (this.summaryCheckpoint !== this.source.summaryCheckpoint?.()) return undefined;
    if (this.gaps.size || this.reconciling) return undefined;
    if (typeof display === "string") this.archiveObservation?.request(display);
    if (!this.pending && !this.changes.size) {
      if (display instanceof ArchiveDisplayDemand && this.archiveObservation) display.bind(this.archiveObservation.request);
      return current;
    }
    try {
      const pending = this.start();
      await Promise.race([pending, this.background!.promise]);
    } catch {
      return undefined;
    }
    const settled = this.snapshot;
    if (!settled || settled.coverage?.state !== "complete" || this.disposed || this.needsRetry
      || this.gaps.size || this.reconciling) return undefined;
    if (this.summaryCheckpoint !== this.source.summaryCheckpoint?.()) return undefined;
    if (this.version !== this.source.version() || this.hasExpiredSnooze(Date.now())) return undefined;
    if (display instanceof ArchiveDisplayDemand && this.archiveObservation) display.bind(this.archiveObservation.request);
    return settled;
  }

  publishedRow(ref: NavigationIdentity): NavigationThreadSummary | undefined {
    const position = this.publishedPositions.get(buildThreadIdentityKey(ref.backend, ref.threadId));
    return position === undefined ? undefined : this.snapshot?.threads[position];
  }

  /** Checks the published snapshot and in-memory reconciliation state. */
  isSettledSnapshot(index: NavigationQueryIndex): boolean {
    return this.snapshot === index && !this.disposed && !this.pending && !this.reconciling && !this.changes.size && !this.gaps.size;
  }

  isCurrent(index: NavigationQueryIndex): boolean {
    return this.isSettledSnapshot(index) && this.version === this.source.version() && !this.hasExpiredSnooze(Date.now());
  }

  attachments(ref: NavigationIdentity) {
    const position = this.publishedPositions.get(buildThreadIdentityKey(ref.backend, ref.threadId));
    return position === undefined ? [] : this.snapshot?.threads[position]?.prs ?? [];
  }

  isThreadSettled(ref: NavigationIdentity): boolean {
    if (ref.ownerInstanceId || !this.snapshot) return false;
    return navigationSettledThreadKeys(this.snapshot).has(buildThreadIdentityKey(ref.backend, ref.threadId));
  }

  hasPublishedThread(ref: NavigationIdentity): boolean {
    return this.publishedPositions.has(buildThreadIdentityKey(ref.backend, ref.threadId));
  }

  async viewer(
    owner: NavigationQueryIndex,
    viewer: NavigationViewerProjection,
    version: string,
    options?: { allowStale?: boolean },
  ): Promise<NavigationQueryIndex> {
    const allowStale = options?.allowStale ?? true;
    let state = this.viewers.get(viewer.source);
    const epoch = this.viewerEpoch;
    if (!state || state.epoch !== epoch || state.version !== version) {
      const externalChange = state && state.version.split(":", 1)[0] !== version.split(":", 1)[0];
      const previous = state;
      const gap = state !== undefined && state.epoch !== epoch && epoch === this.viewerGapEpoch;
      const serveStale = allowStale && Boolean(state?.apply && (gap || externalChange));
      state = { epoch, version, serveStale, apply: state?.apply, observation: state?.observation, page: state?.page };
      this.viewers.clear();
      this.viewers.set(viewer.source, state);
      const observation = state;
      observation.prepare = viewer.prepare().then((apply) => {
        observation.apply = apply;
        const former = observation.page;
        observation.page = undefined;
        if (serveStale && this.viewers.get(viewer.source) === observation && !this.disposed) {
          const currentOwner = this.snapshot ?? owner;
          const applied = apply(currentOwner);
          if (former?.owner === currentOwner && applied.localInstanceId === former.index.localInstanceId
            && isDeepStrictEqual(applied.threads, former.index.threads) && isDeepStrictEqual(applied.directories, former.index.directories)) {
            observation.page = former;
            return;
          }
          const index = this.projectViewerSnapshot(currentOwner, applied, observation, former?.index);
          observation.page = { owner: currentOwner, index };
          if (this.source.retentionChanged) {
            this.viewerBytes = index === currentOwner ? 0 : this.charge(
              index,
              undefined,
              undefined,
              this.viewerSharedRows(currentOwner, index, viewer.appendsPins),
              currentOwner.directories,
            );
            this.reportRetention();
          }
          // An equivalent owner reconciliation can advance the observation
          // during pin recovery. Keep the fresh baseline for reads, but only
          // announce a change to what those reads can display.
          const evaluatedAt = index.evaluatedAt ?? 0;
          const equivalent = former && former.owner !== currentOwner && former.index.coverage?.state === "complete"
            && index.coverage?.state === "complete" && evaluatedAt >= (former.index.evaluatedAt ?? 0)
            && !this.hasExpiredSnoozeIn(former.index, evaluatedAt)
            && requestKeysEqual(former.index, index)
            && isDeepStrictEqual({ ...former.index, observedAt: index.observedAt, evaluatedAt: index.evaluatedAt }, index);
          // Viewer-mounted remote pins only affect this host's local sidebar projection.
          if (!equivalent) this.source.notify(undefined, { localOnly: true,
            reconciliation: { producer: "viewer-pins", reason: "pin-recovery", gap, proof: "none", proofKeys: 0 } });
        }
        if (former && former.index !== this.snapshot) setNavigationQuerySnapshotTrayBudget(former.index, 0);
      }).catch((error: unknown) => {
        if (this.viewers.get(viewer.source) === observation) {
          if (previous?.apply) this.viewers.set(viewer.source, previous);
          else this.viewers.delete(viewer.source);
        }
        throw error;
      });
      if (serveStale) void observation.prepare.catch((error: unknown) => this.source.failed(error));
    }
    if (!allowStale || !state.serveStale) await state.prepare;
    const current = this.viewers.get(viewer.source);
    if (current && current !== state) {
      const nextOwner = this.snapshot && (allowStale || this.snapshot.coverage?.state === "complete") ? this.snapshot : owner;
      return this.viewer(nextOwner, viewer, current.version, options);
    }
    const published = this.snapshot;
    if (published && (published.observedAt ?? 0) > (owner.observedAt ?? 0) && (allowStale || published.coverage?.state === "complete")) {
      owner = published;
    }
    const now = Date.now();
    if (state.page?.owner === owner) {
      if (!this.hasExpiredSnoozeIn(state.page.index, now)) return state.page.index;
      // A mounted remote thread woke without changing the local owner index:
      // advance `evaluatedAt` on the cached viewer snapshot (zero DB writes).
      const priorViewer = state.page.index;
      state.observation = nextNavigationObservation();
      const wokenViewer = replaceNavigationQueryRows(
        priorViewer,
        new Map(),
        priorViewer.inputRequestThreadKeys ?? new Set(),
        state.observation,
        new Map(),
        now,
        priorViewer.openQuestionThreadKeys,
        {
          approvalRequestThreadKeys: priorViewer.approvalRequestThreadKeys,
          userInputRequestThreadKeys: priorViewer.userInputRequestThreadKeys,
        },
      );
      state.page = { owner, index: wokenViewer };
      if (priorViewer !== wokenViewer && priorViewer !== this.snapshot) setNavigationQuerySnapshotTrayBudget(priorViewer, 0);
      if (this.source.retentionChanged && this.viewers.get(viewer.source) === state) {
        this.viewerBytes = wokenViewer === owner ? 0 : this.charge(
          wokenViewer,
          priorViewer,
          undefined,
          this.viewerSharedRows(owner, wokenViewer, viewer.appendsPins),
          owner.directories,
        );
        this.reportRetention();
      }
      return wokenViewer;
    }
    if (!allowStale && this.snapshot && owner !== this.snapshot) {
      // The live snapshot moved on to an incomplete state while fresh pins were
      // being prepared. Project the verified-complete owner without replacing
      // the sidebar's cached viewer page or evicting its tray budget.
      return this.projectViewerSnapshot(owner, state.apply!(owner), state);
    }
    const page = state.page;
    const patch = this.lastPatch;
    let index: NavigationQueryIndex;
    if (viewer.appendsPins && page && page.owner === page.index) index = owner;
    else if (viewer.appendsPins && page && patch?.to === owner && patch.from.deref() === page.owner) {
      const rows = new Map(patch.rows.map((pos) => [pos, owner.threads[pos]!]));
      const counts = new Map(patch.directories.map((pos) => {
        const mounted = page.index.directories[pos]!;
        const local = owner.directories[pos]!;
        return [pos, { latestUpdatedAt: local.latestUpdatedAt,
          needsAttentionCount: mounted.needsAttentionCount + local.needsAttentionCount - page.owner.directories[pos]!.needsAttentionCount }] as const;
      }));
      state.observation = nextNavigationObservation();
      index = replaceNavigationQueryRows(
        page.index,
        rows,
        owner.inputRequestThreadKeys ?? new Set(),
        state.observation,
        counts,
        this.viewerEvaluatedAt(owner, page.index, page.index, now, owner.threads.length),
        owner.openQuestionThreadKeys,
        {
          approvalRequestThreadKeys: owner.approvalRequestThreadKeys,
          userInputRequestThreadKeys: owner.userInputRequestThreadKeys,
        },
      );
    } else {
      index = this.projectViewerSnapshot(owner, state.apply!(owner), state, page?.index);
    }
    state.page = { owner, index };
    if (page && page.index !== index && page.index !== this.snapshot) setNavigationQuerySnapshotTrayBudget(page.index, 0);
    if (this.source.retentionChanged && this.viewers.get(viewer.source) === state) {
      const changed = viewer.appendsPins && page && patch?.to === owner && patch.from.deref() === page.owner ? patch : undefined;
      this.viewerBytes = index === owner ? 0 : this.charge(
        index,
        page?.index,
        changed,
        this.viewerSharedRows(owner, index, viewer.appendsPins),
        owner.directories,
      );
      this.reportRetention();
    }
    return index;
  }

  private viewerEvaluatedAt(next: NavigationQueryIndex, previous: NavigationQueryIndex | undefined,
    mounts: NavigationQueryIndex, now: number, mountStart = 0): number {
    // Once a viewer has evaluated a peer's wake, a local row patch can
    // advance its publication without advancing the local evaluation time.
    const evaluatedAt = Math.max(next.evaluatedAt ?? now, previous?.evaluatedAt ?? 0);
    return evaluatedAt < now && this.hasExpiredSnoozeIn(mounts, now, mountStart) ? now : evaluatedAt;
  }

  private projectViewerSnapshot(owner: NavigationQueryIndex, applied: NavigationQueryIndex, state: ViewerState,
    previous?: NavigationQueryIndex): NavigationQueryIndex {
    if (applied === owner && (state.observation ?? 0) <= (owner.observedAt ?? 0)) return owner;
    // A mounted wake, pin publication, or unmount can advance the viewer
    // independently of the native owner's next observation.
    state.observation = nextNavigationObservation();
    const evaluatedAt = this.viewerEvaluatedAt(applied, previous, applied, Date.now());
    return createNavigationQuerySnapshot({ ...applied, observedAt: state.observation, evaluatedAt }, undefined, owner);
  }

  private start(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    this.background = Promise.withResolvers<void>();
    this.pending = Promise.resolve().then(() => this.drain()).catch((error: unknown) => {
      this.needsRetry = true;
      this.unannouncedGap = true;
      throw error;
    }).finally(() => {
      // Only a successful initial publication with verification still queued
      // can keep its seed. Verification consumes the marker before listing.
      if (this.needsRetry || !this.seedVerification) this.source.releaseSeedJoin?.();
      this.pending = undefined;
      this.drainingArchiveDisplay = undefined;
      this.background = undefined;
      this.reconciling = false;
      this.directoryReconciliation = false;
      if (!this.needsRetry && (this.gaps.size || this.changes.size)) this.schedule();
    });
    return this.pending;
  }

  private async drain(): Promise<void> {
    const display = this.nextArchiveDisplay ?? new ArchiveDisplayDemand();
    this.drainingArchiveDisplay = display;
    this.nextArchiveDisplay = undefined;
    const list = (scope: AppServerBackendScope, saved: boolean, forceRefresh?: boolean) => {
      if (scope !== "all" && scope !== "codex") return this.source.list(scope, saved, forceRefresh);
      this.archiveObservation = display;
      return this.source.list(scope, saved, forceRefresh, display);
    };
    const observedAt = nextNavigationObservation();
    const prior = this.snapshot;
    let index = prior;
    this.positionEdit = undefined;
    this.lifecycleEdit = undefined;
    this.needsRetry = false;
    this.observeVersion();
    this.summaryCheckpoint = this.source.summaryCheckpoint?.();
    const unannouncedGap = this.unannouncedGap;
    this.unannouncedGap = false;
    const gaps = [...this.gaps];
    const providerRefreshRevision = this.providerRefreshRevision;
    this.gaps.clear();
    const seedVerification = this.seedVerification;
    this.seedVerification = undefined;
    this.reconciling = !index || Boolean(gaps.length);
    let visibility = this.reconciling || this.visibilityChanged ? this.source.visibility?.(observedAt) : undefined;
    this.visibilityChanged = false;
    // A named provider can replace just its partition while every other
    // provider and its overlay rows stay mounted.
    if (index && gaps.length === 1 && gaps[0] === "geometry") {
      index = createNavigationQuerySnapshot({ ...index, ...await this.source.directories(index.threads),
        observedAt, evaluatedAt: Date.now(), coverage: this.seedCoverage ?? index.coverage }, undefined, undefined, index);
      this.rememberDirectories(index);
    } else if (index && gaps.length && gaps.every((scope) => scope !== "geometry" && scope !== "checkout" && scope !== "saved" && scope !== "overlay" && scope !== this.source.backend)) {
      for (const scope of gaps) {
        if (scope === "geometry" || scope === "checkout" || scope === "saved" || scope === "overlay") continue;
        const observed = await list(scope, false);
        const fresh = new Set<string>();
        const changes = new Map<string, RowChange>();
        for (const row of observed.rows) {
          if (row.source !== scope) continue;
          const id = key(row);
          fresh.add(id);
          const provider = compact(row);
          if (isDeepStrictEqual(provider, this.providers.get(id))) continue;
          changes.set(id, { backend: row.source, id: row.id, discovered: true, listing: provider });
        }
        if (observed.coverage?.state === "complete") for (const [id, row] of this.providers) {
          if (row.source === scope && !fresh.has(id)) changes.set(id, { backend: scope, id: row.id, removed: true });
        }
        const patch: RowPatch = { rows: new Map(), directories: new Map() };
        index = this.publishRowPatch(await this.apply(index, changes, patch), patch);
        // A scoped success cannot certify coverage of another provider.
        if (observed.coverage?.state !== "complete" || index.coverage?.state !== "complete") {
          this.gaps.add(this.source.backend);
          this.unannouncedGap = true;
        }
      }
    } else if (!index || gaps.length) {
      const scopes = !index || gaps.includes(this.source.backend) ? [this.source.backend] : gaps;
      const seed = !prior && (this.source.shouldSeed?.() ?? true);
      let coverage = this.seedCoverage ?? index?.coverage;
      for (const scope of scopes) {
        if (scope === "geometry" || scope === "overlay" || scope === "checkout") continue;
        if (scope === "saved") {
          const includesCodex = this.source.backend === "all" || this.source.backend === "codex";
          const [saved, codex] = await Promise.all([
            this.source.sqlite([...this.providers.values()]),
            includesCodex ? list("codex", false, true) : undefined,
          ]);
          const rows = codex?.coverage?.state === "complete" ? saved.filter((row) => row.source !== "codex") : saved;
          this.providers = new Map(rows.map((row) => [key(row), compact(row)]));
          for (const row of codex?.rows ?? []) if (row.source === "codex") this.providers.set(key(row), compact(row));
          if (codex && (this.source.backend === "codex" || codex.coverage?.state !== "complete")) coverage = codex.coverage;
          continue;
        }
        const providerScope = scope;
        this.lastDiscovery = Date.now();
        const listing = await list(providerScope, seed, gaps.includes("saved"));
        if (this.disposed) throw new Error("Navigation source was replaced.");
        // A failed provider listing has no authority to remove its saved rows.
        if (listing.coverage?.state === "complete" || !prior) {
          if (providerScope === this.source.backend) this.providers.clear();
          else for (const [id, row] of this.providers) if (row.source === scope) this.providers.delete(id);
        }
        for (const row of listing.rows) this.providers.set(key(row), compact(row));
        if (providerScope === this.source.backend || listing.coverage?.state !== "complete") {
          coverage = listing.coverage;
        }
        // A scoped provider listing cannot certify the whole owner scope when
        // prior coverage was incomplete (checking or degraded).
        if (providerScope !== this.source.backend && (listing.coverage?.state !== "complete" || coverage?.state !== "complete")) {
          this.gaps.add(this.source.backend);
          this.unannouncedGap = true;
        }
        if (seed) {
          const verify = listing.verifyAfterSeed ? this.source.backend : listing.checkoutsAfterSeed ? "checkout" : undefined;
          if (verify) {
            if (!gaps.length && !this.gaps.size && !this.changes.size) {
              this.seedVerification = verify;
              if (listing.verifyAfterSeed) this.nextArchiveDisplay = display;
            }
            this.gaps.add(verify);
            this.unannouncedGap = true;
          }
        }
      }
      if (this.source.retentionChanged) {
        this.providerBytes = 0;
        for (const row of this.providers.values()) this.providerBytes += jsonBytes(row);
      }
      const verifySeed = this.seedVerification;
      const seedCurrent = seed && verifySeed
        ? () => !this.disposed && !this.changes.size && this.seedVerification === verifySeed && this.gaps.size === 1
        : seedVerification && gaps.length === 1 && gaps[0] === seedVerification && coverage?.state === "complete"
          ? () => !this.disposed && !this.changes.size && !this.gaps.size : undefined;
      const joined = await this.source.join([...this.providers.values()], coverage, seed ? "saved"
        : prior && gaps.every((scope) => scope === "overlay" || (scope === "saved" && !(this.source.backend === "all" || this.source.backend === "codex"))) ? "reuse" : "refresh",
        seedCurrent);
      if (this.disposed) throw new Error("Navigation source was replaced.");
      if (seed && coverage && coverage.state !== "checking") {
        if (!this.gaps.size && this.source.verifySeedDirectories?.(joined)) {
          this.gaps.add("geometry");
          this.unannouncedGap = true;
        }
        if (this.gaps.has("geometry") || this.gaps.has("checkout")) {
          this.seedCoverage = coverage;
          if (coverage.state === "complete") coverage = { state: "checking" };
        }
      }
      index = this.replaceInventory({ ...joined, coverage, observedAt }, prior);
    }
    const patch: RowPatch = { rows: new Map(), directories: new Map() };
    const replays = new Set<string>();
    // Point reads may span several waves of notices before readers get a new
    // snapshot. Keep the replacements against the last published inventory.
    while (!this.disposed) {
      // A different process can advance the overlay while checkout discovery
      // is suspended. Check again before publishing the replacement.
      if (this.directoryReconciliation) this.observeVersion();
      if (this.visibilityChanged) {
        visibility = this.source.visibility?.(nextNavigationObservation());
        this.visibilityChanged = false;
      }
      if (!this.changes.size) break;
      const changes = this.changes;
      this.changes = new Map();
      for (const [id, change] of changes) if (change.replayed) replays.add(id);
      index = await this.apply(index!, changes, patch);
    }
    if (this.disposed) throw new Error("Navigation source was replaced.");
    const overtakenDiscovery = gaps.length > 0 && providerRefreshRevision !== this.providerRefreshRevision;
    if (prior && this.gaps.size && (this.directoryReconciliation || overtakenDiscovery)) {
      // A gap discovered while staging this observation has no authority to
      // publish a partial result. Preserve uncompleted gaps from this pass and
      // keep `seedCoverage` intact so coverage cannot remain trapped in checking.
      for (const gap of gaps) this.gaps.add(gap);
      if (unannouncedGap) this.unannouncedGap = true;
      if (index !== prior || patch.rows.size || patch.directories.size) {
        this.gaps.add("overlay");
        this.unannouncedGap = true;
      }
      return;
    }
    if (prior) this.seedCoverage = undefined;
    if (index) index = this.publishRowPatch(index, patch);
    if (this.lastPatch?.to !== index) this.lastPatch = undefined;
    if (index) this.advancePositions(index, true);
    this.snapshot = index;
    this.publishedPositions = this.positions;
    if (index) this.source.onPublished?.(index);
    if (prior && prior !== index) setNavigationQuerySnapshotTrayBudget(prior, 0);
    if (index && this.source.retentionChanged) {
      const patch = this.lastPatch?.from.deref() === prior ? this.lastPatch : undefined;
      this.ownerBytes = this.charge(index, prior, patch);
      for (const viewer of this.viewers.values()) {
        if (viewer.page && viewer.page.owner === viewer.page.index && viewer.page.owner !== index) viewer.page = undefined;
      }
      this.reportRetention();
    }
    if (index && !this.gaps.size && !this.visibilityChanged) visibility?.(index, this.lifecycleEdit);
    const staleServedToFederation = this.staleServedToFederation;
    this.staleServedToFederation = false;
    const staleServed = this.staleServed;
    this.staleServed = false;
    // A delayed point observation can settle without changing any rows.
    // A discovery gap still needs to announce that verification finished.
    if (prior && (this.reconciling || replays.size || staleServed) && (gaps.length || index !== prior)) {
      const rows = !gaps.length && !this.directoryReconciliation && index
        ? this.reconciledReplayRows(prior, index, replays) : undefined;
      if (rows) for (const row of rows) this.source.notify({ backend: row.source, threadId: row.id });
      else {
        const coverageChanged = index !== undefined && !isDeepStrictEqual(prior.coverage, index.coverage);
        const stateChanged = !coverageChanged && index !== undefined && (
          !isDeepStrictEqual(prior.directoryCaseAliases, index.directoryCaseAliases)
          || !isDeepStrictEqual(prior.worktreeProjectAliases, index.worktreeProjectAliases)
          || !isDeepStrictEqual(prior.worktreeRepositorySources, index.worktreeRepositorySources)
          || (index.evaluatedAt !== undefined && this.hasExpiredSnoozeIn(prior, index.evaluatedAt))
          || !requestKeysEqual(prior, index)
        );
        const delta = index && !coverageChanged && !stateChanged ? reconcileRows(prior.threads, index.threads) : undefined;
        const reason = coverageChanged ? "coverage" : stateChanged ? "owner-state"
          : delta && (delta.rows.length || delta.broadField) ? "row-delta" : undefined;
        const directories = delta && index && !delta.broadField
          ? reconcileDirectories(prior.directories, index.directories, this.source.backend, new Set(delta.rows.map(key))) : undefined;
        if (reason || directories) {
          const complete = prior.coverage?.state === "complete" && index?.coverage?.state === "complete";
          const gitProofOnly = directories?.proof === "directory-git" && !directories.broadField;
          const directoryGit = complete && (gitProofOnly || (directories?.proof === "directories" && !directories.broadField))
            ? directories?.directoryGit : undefined;
          const activityKeys = directories?.activityKeys;
          const hasDirectoryActivity = Boolean(activityKeys?.length);
          // Carry directory activity in `reconciledDirectories` without top-level
          // `reconciledRows` or `directoryGitChanges` so older peers keep broad refresh.
          const reconciledDirectories: NavigationReconciledDirectories | undefined = hasDirectoryActivity ? {
            backend: this.source.backend,
            directoryKeys: activityKeys!,
            ...(delta?.rows.length ? { rows: delta.rows.map((row) => ({ backend: row.source, threadId: row.id })) } : {}),
            ...(directoryGit ? { directoryGitChanges: directoryGit.directoryGitChanges } : {}),
          } : undefined;
          const directoriesExplained = complete && !delta?.broadField && hasDirectoryActivity
            && !directories?.broadField && directories?.proof === "directories";
          const directoryDelta = directoriesExplained && readNavigationReconciledDirectories(reconciledDirectories)
            ? reconciledDirectories : undefined;
          // The list names every difference from the previous publication, so
          // it also covers a peer that read it and a gap nobody announced.
          const reconciledRows: NavigationReconciledRows | undefined = !hasDirectoryActivity && delta?.rows.length ? {
            backend: this.source.backend, rows: delta.rows.map((row) => ({ backend: row.source, threadId: row.id })),
            ...(directoryGit && gitProofOnly ? { directoryGitChanges: directoryGit.directoryGitChanges } : {}),
          } : undefined;
          const explained = complete && !delta?.broadField && !hasDirectoryActivity
            && (!directories || Boolean(directoryGit && gitProofOnly));
          const rowDelta = explained && readNavigationReconciledRows(reconciledRows) ? reconciledRows : undefined;
          const standaloneDirectoryGit = directoryGit && gitProofOnly && !reason ? directoryGit : undefined;
          const broadField = delta?.broadField ?? directories?.broadField
            ?? (directoriesExplained && reconciledDirectories && !directoryDelta ? "size" as const : undefined)
            ?? (explained && reconciledRows && !rowDelta ? "size" as const : undefined);
          const gapSources = [...new Set(gaps.map((gap): NavigationReconciliationGapSource =>
            gap === "overlay" || gap === "saved" || gap === "checkout" || gap === "geometry" ? gap : "provider"))];
          this.source.notify(undefined, { localOnly: !staleServedToFederation && !unannouncedGap,
            ...(directoryDelta
              ? { directoryDelta: { reconciledDirectories: directoryDelta } }
              : rowDelta
                ? { rowDelta: { reconciledRows: rowDelta } }
                : standaloneDirectoryGit ? { directoryGit: standaloneDirectoryGit } : {}),
            reconciliation: { producer: "owner-reconcile", reason: reason ?? directories!.reason, gap: gaps.length > 0 || unannouncedGap,
              proof: directoryDelta ? "directories"
                : rowDelta ? "rows"
                : reason ? "none"
                : directories?.activityKeys?.length && !directoryDelta ? "unusable"
                : directories?.directoryGit && !standaloneDirectoryGit ? "unusable"
                : directories?.proof ?? "none",
              proofKeys: directoryDelta ? directoryDelta.directoryKeys.length
                : rowDelta ? rowDelta.rows.length
                : reason ? 0
                : directories?.proofKeys ?? 0,
              ...(gapSources.length ? { gapSources } : {}), ...(broadField ? { broadField } : {}) } });
        }
      }
    }
    this.directoryReconciliation = false;
  }

  /** Scope a publication only when its immutable delta consists entirely of
   * resume summaries. An overlapping membership or input change needs discovery. */
  private reconciledReplayRows(prior: NavigationQueryIndex, index: NavigationQueryIndex, replays: ReadonlySet<string>) {
    const patch = this.lastPatch;
    if (!replays.size || !patch?.rows.length || patch.rows.length > replays.size
      || patch.from.deref() !== prior || patch.to !== index || prior.evaluatedAt !== index.evaluatedAt
      || prior.inputRequestThreadKeys !== index.inputRequestThreadKeys || prior.openQuestionThreadKeys !== index.openQuestionThreadKeys
      || prior.approvalRequestThreadKeys !== index.approvalRequestThreadKeys || prior.userInputRequestThreadKeys !== index.userInputRequestThreadKeys) return undefined;
    const rows = [];
    for (const position of patch.rows) {
      const row = index.threads[position]!;
      const before = prior.threads[position]!;
      const summary = { title: row.title, titleSource: row.titleSource, threadStatus: row.threadStatus, updatedAt: row.updatedAt, inbox: row.inbox };
      if (!replays.has(key(row)) || !isDeepStrictEqual({ ...before, ...summary }, { ...row, ...summary })) return undefined;
      rows.push(row);
    }
    return rows;
  }

  private publishRowPatch(index: NavigationQueryIndex, patch: RowPatch): NavigationQueryIndex {
    if (!patch.observation) return index;
    const {
      observedAt,
      inputRequestThreadKeys,
      approvalRequestThreadKeys,
      userInputRequestThreadKeys,
      openQuestionThreadKeys,
      evaluatedAt,
    } = patch.observation;
    const next = replaceNavigationQueryRows(
      index,
      patch.rows,
      inputRequestThreadKeys,
      observedAt,
      patch.directories,
      evaluatedAt,
      openQuestionThreadKeys,
      { approvalRequestThreadKeys, userInputRequestThreadKeys },
    );
    if (index !== next) {
      this.lastPatch = { from: new WeakRef(index), to: next, rows: [...patch.rows.keys()], directories: [...patch.directories.keys()] };
    }
    clearRowPatch(patch);
    return next;
  }

  private rememberDirectories(index: NavigationQueryIndex): void {
    this.directoryMembership = new NavigationDirectoryMembership(index, this.source.workspaceRoots?.());
    this.directoryPositions.clear();
    index.directories.forEach((directory, position) => {
      for (const id of directory.threadKeys) {
        const positions = this.directoryPositions.get(id);
        if (positions) positions.push(position);
        else this.directoryPositions.set(id, [position]);
      }
    });
  }

  private replaceInventory(joined: NavigationQueryIndex, prior?: NavigationQueryIndex): NavigationQueryIndex {
    const index = createNavigationQuerySnapshot(joined, undefined, undefined, prior);
    this.rememberDirectories(index);
    this.rows = new Map(index.threads.map((row) => [key(row), row]));
    this.positions = new Map(index.threads.map((row, i) => [key(row), i]));
    this.parentIds.clear();
    for (const row of this.rows.values()) this.trackParent(row, 1);
    return index;
  }

  private advancePositions(index: NavigationQueryIndex, publishing: boolean): void {
    const edit = this.positionEdit;
    if (!edit) return;
    this.positionEdit = undefined;
    // An interleaved event can need the draft positions before publication.
    // Its readers still resolve attachments against the old positions.
    if (!publishing && this.positions === this.publishedPositions) this.positions = new Map(this.positions);
    if (edit.added) this.positions.set(edit.id, edit.position);
    else {
      this.positions.delete(edit.id);
      for (let position = edit.position; position < index.threads.length; position++) {
        this.positions.set(key(index.threads[position]!), position);
      }
    }
  }

  private trackParent(row: NavigationThreadSummary | undefined, change: number): void {
    if (!row?.parentThreadId) return;
    const origin = row.handoffOrigin?.groupingMode === "subthread" ? row.handoffOrigin.sourceThreadId : undefined;
    const parent = row.parentThreadId.trim();
    for (const id of [row.parentThreadId, parent !== row.parentThreadId ? parent : undefined, origin]) {
      if (!id) continue;
      const count = (this.parentIds.get(id) ?? 0) + change;
      if (count) this.parentIds.set(id, count);
      else this.parentIds.delete(id);
    }
  }

  private async beginDirectoryReconciliation(): Promise<void> {
    const wasReconciling = this.reconciling;
    this.reconciling = true;
    this.directoryReconciliation = true;
    this.background?.resolve();
    if (!wasReconciling) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  private async allowStaleWhileReading<T>(work: Promise<T>, recheckDirectoryVersion = false): Promise<T> {
    const release = setImmediate(() => {
      this.reconciling = true;
      this.directoryReconciliation ||= recheckDirectoryVersion;
      this.background?.resolve();
    });
    try { return await work; } finally { clearImmediate(release); }
  }

  private needsCheckoutRefresh(previous: ProviderRow | undefined, row: ProviderRow | undefined, fallback: boolean): boolean | Promise<boolean> {
    const result = this.source.needsCheckoutRefresh?.(previous, row) ?? fallback;
    return typeof result === "boolean" ? result : this.allowStaleWhileReading(result, true);
  }

  private async apply(index: NavigationQueryIndex, changes: Map<string, RowChange>, patch: RowPatch): Promise<NavigationQueryIndex> {
    this.advancePositions(index, false);
    const canPublishLifecycleEdit = index === this.snapshot;
    this.lifecycleEdit = undefined;
    const observedAt = nextNavigationObservation();
    // Map iteration also visits newly queued dependents. A cycle cannot enqueue
    // the same identity twice.
    for (const id of changes.keys()) for (const child of this.source.dependents?.(id) ?? []) {
      const row = this.providers.get(child);
      if (row && !changes.has(child)) changes.set(child, { backend: row.source, id: row.id });
    }
    const inputs: ProviderRow[] = [];
    let refreshCheckouts = false;
    for (const [id, change] of changes) {
      if (change.enrichment) continue;
      const previous = this.providers.get(id);
      if (change.removed) {
        if (!refreshCheckouts) {
          const refresh = this.needsCheckoutRefresh(previous, undefined,
            Boolean(previous?.source === "codex" && (previous.projectKey || previous.gitOriginUrl)));
          refreshCheckouts = typeof refresh === "boolean" ? refresh : await refresh;
        }
        if (this.source.retentionChanged) this.providerBytes -= jsonBytes(previous);
        this.providers.delete(id);
        this.source.forget?.(id);
        continue;
      }
      // Owner membership can be complete while this provider index lacks the row.
      const discover = change.discovered || (!previous && change.replayed);
      if (!previous && !discover) continue;
      const refresh = (change.activity || change.workers)
        ? this.source.refresh?.(change.backend, change.id, Boolean(change.activity), Boolean(change.workers)) : undefined;
      let fresh: AppServerThreadSummary | undefined;
      if (refresh) {
        try { fresh = await this.allowStaleWhileReading(refresh); } catch (error) { this.source.failed(error); }
      }
      const cached = change.listing ?? fresh ?? this.source.cached(change.backend, change.id);
      if (!previous && !cached) {
        this.gaps.add(change.backend);
        continue;
      }
      // A provider can replay thread/started when resuming a known thread.
      // A point summary can refresh its activity, but discovery owns its
      // creation time and checkout placement until a directory change arrives.
      const base = change.listing ?? previous ?? compact(cached!);
      const provider = { ...base, ...change.provider };
      if (fresh && change.activity && !change.provider?.title) {
        provider.title = fresh.title;
        provider.titleSource = fresh.titleSource;
      }
      if (fresh && change.workers) {
        const live = compactLiveNativeSubAgents(fresh);
        if (live) provider.liveNativeSubAgents = live;
        else delete provider.liveNativeSubAgents;
        delete provider.nativeSubAgentCount;
      }
      if (change.directoriesChanged && cached) {
        provider.projectKey = cached.projectKey;
        provider.linkedDirectories = structuredClone(cached.linkedDirectories);
        provider.gitOriginUrl = cached.gitOriginUrl;
        provider.gitBranch = cached.gitBranch;
        provider.observedGitBranch = cached.observedGitBranch;
      }
      if (change.activity && change.provider?.updatedAt === undefined && cached?.updatedAt !== undefined
        && (provider.updatedAt ?? 0) < cached.updatedAt) provider.updatedAt = cached.updatedAt;
      provider.threadStatus = this.source.status?.(provider) ?? provider.threadStatus;
      if (discover) delete provider.archivedAt;
      if (!refreshCheckouts && provider.source === "codex" && (previous?.projectKey || provider.projectKey || previous?.gitOriginUrl || provider.gitOriginUrl)
        && (!previous || previous.projectKey !== provider.projectKey || previous.gitOriginUrl !== provider.gitOriginUrl
          || !isDeepStrictEqual(previous.linkedDirectories, provider.linkedDirectories))) {
        const refresh = this.needsCheckoutRefresh(previous, provider, true);
        refreshCheckouts = typeof refresh === "boolean" ? refresh : await refresh;
      }
      inputs.push(provider);
      if (this.source.retentionChanged) this.providerBytes += jsonBytes(provider) - jsonBytes(previous);
      this.providers.set(id, provider);
    }
    if (refreshCheckouts) {
      clearRowPatch(patch);
      await this.beginDirectoryReconciliation();
      const joined = await this.source.join([...this.providers.values()], index.coverage, "refresh");
      return this.replaceInventory({ ...joined, observedAt }, index);
    }
    const base = inputs.length ? await this.source.projectRows(inputs, (key) => this.providers.has(key)) : [];
    for (const [id, change] of changes) {
      const row = change.enrichment && this.rows.get(id);
      if (row) base.push(row);
    }
    const projected = new Map((this.source.decorate?.(base) ?? base).map((row) => [key(row), row]));
    let geometry = false;
    let changed = false;
    const recalculateLatest = new Set<number>();
    const structural: { id: string; added: boolean; member: NavigationThreadSummary }[] = [];
    for (const id of changes.keys()) {
      const row = projected.get(id);
      const previous = this.rows.get(id);
      if (isDeepStrictEqual(previous, row)) continue;
      changed = true;
      this.trackParent(previous, -1);
      this.trackParent(row, 1);
      if (!previous || !row) structural.push({ id, added: Boolean(row), member: (row ?? previous)! });
      else geometry ||= directoryInputsChanged(previous, row);
      if (previous && row && (previous.inbox.inInbox !== row.inbox.inInbox || previous.updatedAt !== row.updatedAt)) {
        for (const position of this.directoryPositions.get(id) ?? []) {
          const summary = index.directories[position]!;
          const directory = patch.directories.get(position) ?? summary;
          if ((previous.updatedAt ?? 0) >= (directory.latestUpdatedAt ?? 0) && (previous.updatedAt ?? 0) > (row.updatedAt ?? 0)) {
            if (this.directoryMembership?.canRecount(summary)) recalculateLatest.add(position);
            else geometry = true;
          }
          const nextLatest = Math.max(directory.latestUpdatedAt ?? 0, row.updatedAt ?? 0);
          patch.directories.set(position, {
            latestUpdatedAt: nextLatest === 0 && directory.latestUpdatedAt === undefined
              ? undefined
              : nextLatest,
            needsAttentionCount: directory.needsAttentionCount + Number(row.inbox.inInbox) - Number(previous.inbox.inInbox),
          });
        }
      }
      if (row) {
        this.rows.set(id, row);
        if (!geometry && previous) patch.rows.set(this.positions.get(id)!, row);
      } else this.rows.delete(id);
    }
    for (const position of recalculateLatest) {
      const directory = index.directories[position]!;
      let latest = directory.launchpad?.updatedAt ?? 0;
      for (const id of directory.threadKeys) latest = Math.max(latest, this.rows.get(id)?.updatedAt ?? 0);
      patch.directories.get(position)!.latestUpdatedAt = latest;
    }
    const inputRequestThreadKeys = this.source.inputKeys();
    const requestKindKeys = this.source.requestKindKeys?.();
    const approvalRequestThreadKeys = requestKindKeys?.approvalRequestThreadKeys;
    const userInputRequestThreadKeys = requestKindKeys?.userInputRequestThreadKeys;
    const openQuestionThreadKeys = this.source.openQuestionKeys?.();
    const expiredAt = this.snoozeExpiredAt;
    this.snoozeExpiredAt = undefined;
    const evaluatedAt = expiredAt !== undefined ? Math.max(Date.now(), expiredAt) : undefined;
    if (!geometry && structural.length === 0) {
      const previousKeys = patch.observation?.inputRequestThreadKeys ?? index.inputRequestThreadKeys;
      const inputKeysChanged = !setsEqual(inputRequestThreadKeys, previousKeys);
      const previousApprovalKeys = patch.observation?.approvalRequestThreadKeys ?? index.approvalRequestThreadKeys;
      const approvalKeysChanged = approvalRequestThreadKeys !== undefined
        && !setsEqual(approvalRequestThreadKeys, previousApprovalKeys);
      const previousUserInputKeys = patch.observation?.userInputRequestThreadKeys ?? index.userInputRequestThreadKeys;
      const userInputKeysChanged = userInputRequestThreadKeys !== undefined
        && !setsEqual(userInputRequestThreadKeys, previousUserInputKeys);
      const previousQuestionKeys = patch.observation?.openQuestionThreadKeys ?? index.openQuestionThreadKeys;
      const questionKeysChanged = openQuestionThreadKeys !== undefined
        && !setsEqual(openQuestionThreadKeys, previousQuestionKeys);
      if (changed || inputKeysChanged || approvalKeysChanged || userInputKeysChanged || questionKeysChanged || evaluatedAt !== undefined) {
        patch.observation = {
          observedAt,
          inputRequestThreadKeys,
          ...(approvalRequestThreadKeys !== undefined
            ? { approvalRequestThreadKeys }
            : patch.observation?.approvalRequestThreadKeys !== undefined
              ? { approvalRequestThreadKeys: patch.observation.approvalRequestThreadKeys }
              : {}),
          ...(userInputRequestThreadKeys !== undefined
            ? { userInputRequestThreadKeys }
            : patch.observation?.userInputRequestThreadKeys !== undefined
              ? { userInputRequestThreadKeys: patch.observation.userInputRequestThreadKeys }
              : {}),
          ...(openQuestionThreadKeys !== undefined
            ? { openQuestionThreadKeys }
            : patch.observation?.openQuestionThreadKeys !== undefined
              ? { openQuestionThreadKeys: patch.observation.openQuestionThreadKeys }
              : {}),
          ...(evaluatedAt !== undefined
            ? { evaluatedAt }
            : patch.observation?.evaluatedAt !== undefined
              ? { evaluatedAt: patch.observation.evaluatedAt }
              : {}),
        };
      }
      // Input requests and open operator questions have their own membership
      // and observation boundaries. A later wave can restore the prior set
      // while advancing its watermark.
      return inputKeysChanged || approvalKeysChanged || userInputKeysChanged || questionKeysChanged
        ? this.publishRowPatch(index, patch)
        : index;
    }
    const edit = structural[0];
    if (!geometry && structural.length === 1 && edit) {
      const membership = this.directoryMembership?.patch(index, edit.member, edit.added, this.positions, (id) => this.rows.get(id));
      if (membership && (membership.position === undefined || !patch.directories.has(membership.position))) {
        const isolated = !patch.rows.size && !this.parentIds.has(edit.member.id) && !edit.member.federation;
        let next: NavigationQueryIndex;
        if (isolated) {
          next = replaceNavigationQueryMember(index, edit.member, edit.added ? undefined : this.positions.get(edit.id)!,
            membership.position === undefined ? undefined : { position: membership.position, row: membership.directory },
            inputRequestThreadKeys, observedAt, openQuestionThreadKeys,
            { approvalRequestThreadKeys, userInputRequestThreadKeys });
          const previousBytes = this.snapshotBytes.get(index);
          if (previousBytes !== undefined) {
            const memberBytes = jsonBytes(edit.member) + Number(index.threads.length > Number(!edit.added));
            const directoryBytes = membership.position === undefined ? 0
              : jsonBytes(next.directories[membership.position]) - jsonBytes(index.directories[membership.position]);
            const keysBytes = next.inputRequestThreadKeys === index.inputRequestThreadKeys ? 0
              : jsonBytes([...(next.inputRequestThreadKeys ?? [])]) - jsonBytes([...(index.inputRequestThreadKeys ?? [])]);
            const approvalKeysBytes = next.approvalRequestThreadKeys === index.approvalRequestThreadKeys ? 0
              : jsonBytes([...(next.approvalRequestThreadKeys ?? [])]) - jsonBytes([...(index.approvalRequestThreadKeys ?? [])]);
            const userInputKeysBytes = next.userInputRequestThreadKeys === index.userInputRequestThreadKeys ? 0
              : jsonBytes([...(next.userInputRequestThreadKeys ?? [])]) - jsonBytes([...(index.userInputRequestThreadKeys ?? [])]);
            const questionKeysBytes = next.openQuestionThreadKeys === index.openQuestionThreadKeys ? 0
              : jsonBytes([...(next.openQuestionThreadKeys ?? [])]) - jsonBytes([...(index.openQuestionThreadKeys ?? [])]);
            const observationBytes = jsonBytes(next.observedAt) - jsonBytes(index.observedAt);
            this.snapshotBytes.set(
              next,
              previousBytes + (edit.added ? memberBytes : -memberBytes) + directoryBytes
                + keysBytes + approvalKeysBytes + userInputKeysBytes + questionKeysBytes + observationBytes,
            );
          }
        } else {
          const nextDirectories = patch.directories.size || membership.directory ? index.directories.slice() : index.directories;
          for (const [position, activity] of patch.directories) nextDirectories[position] = { ...nextDirectories[position]!, ...activity };
          if (membership.position !== undefined) nextDirectories[membership.position] = membership.directory;
          next = createNavigationQuerySnapshot({
            ...index, threads: [...this.rows.values()], directories: nextDirectories, inputRequestThreadKeys,
            ...(approvalRequestThreadKeys !== undefined ? { approvalRequestThreadKeys } : {}),
            ...(userInputRequestThreadKeys !== undefined ? { userInputRequestThreadKeys } : {}),
            ...(openQuestionThreadKeys !== undefined ? { openQuestionThreadKeys } : {}),
            observedAt, evaluatedAt: evaluatedAt ?? index.evaluatedAt ?? Date.now(),
          }, undefined, undefined, index);
        }
        if (edit.added && membership.position !== undefined) this.directoryPositions.set(edit.id, [membership.position]);
        else if (!edit.added) this.directoryPositions.delete(edit.id);
        this.positionEdit = { id: edit.id, added: edit.added,
          position: edit.added ? index.threads.length : this.positions.get(edit.id)! };
        if (canPublishLifecycleEdit && isolated && changes.size === 1) {
          this.lifecycleEdit = { added: edit.added, row: edit.member, directory: membership.directory, rows: this.rows };
        }
        clearRowPatch(patch);
        return next;
      }
    }
    clearRowPatch(patch);
    await this.beginDirectoryReconciliation();
    const threads = [...this.rows.values()];
    const projects = await this.source.directories(threads);
    const next = createNavigationQuerySnapshot({
      ...projects, coverage: index.coverage, threads, inputRequestThreadKeys,
      ...(approvalRequestThreadKeys !== undefined ? { approvalRequestThreadKeys } : {}),
      ...(userInputRequestThreadKeys !== undefined ? { userInputRequestThreadKeys } : {}),
      ...(openQuestionThreadKeys !== undefined ? { openQuestionThreadKeys } : {}),
      observedAt, evaluatedAt: evaluatedAt ?? Date.now(),
    }, undefined, undefined, index);
    this.rememberDirectories(next);
    this.positions = new Map(next.threads.map((row, i) => [key(row), i]));
    return next;
  }
}
