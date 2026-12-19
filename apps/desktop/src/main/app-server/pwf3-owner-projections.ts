import {
  desktopEntry, entryFields, lensMetadata, queueMetadata, queueOptions, selectedSummary, summaryFields,
} from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { configurationFields, selection } from "@pwragent/shared/contracts/pwf3-selected-detail";
import { collections, detail, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import type { DescribeRequest, DescribeResult } from "../../shared/pwf3-navigation";
import { navigationAttentionIdentity } from "@pwragent/owner-core/navigation-attention-order";
import { projectNavigationQuery, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { projectWorkspaceGitSummary } from "@pwragent/owner-core/pwf3-domain-projections";
import { CborSizeError, encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { peerRow } from "@pwragent/federation/pwf3-navigation/directory";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3CollectionId as Id, WireErrorCode, unsupportedInventoryScope, type CollectionRead, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { inlineWorkspaceLimit, threadListAnchor, type PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { type NavigationDirectorySummary, type NavigationQueryRequest, type NavigationSelectedDetailRequest, type NavigationRow,
  buildThreadIdentityKey, isAppServerBackendKind, isNavigationThreadRunning, type NavigationSelectedDetailResponse,
  type NavigationThreadSummary, type ThreadQueuedTurnSummary } from "@pwragent/shared/contracts/navigation";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  MAX_PWF3_PROJECTION_BYTES, projectCollection, projectWorkspaceBranches, projectWorkspaceDirs,
  readRetainedProjection, retainProjection, type Pwf3CollectionProjection,
} from "./pwf3-collection-service";
import { getDesktopNavigationDetailService, orderWorkspaceDirectories } from "./navigation-detail-service";
import { getDesktopBackendRegistry } from "./backend-registry";
import { getDesktopNavigationQueryStore, NavigationQueryError } from "./navigation-query-store";
import { navigationPullRequestProjection } from "./navigation-query-source";

// The host binds these reads to the authenticated viewer before dispatch.
// A scope selects only within that inventory. It never supplies a path or peer.
type AttentionRanks = { members: ReadonlyMap<string, { rank: number }> };
const detailCollections = { [Id.THREAD_SUBAGENTS]: "subAgents", [Id.THREAD_PRS]: "prs",
  [Id.THREAD_AUDIT_LOGS]: "permissionTransitionLog" } as const;
type DetailCollection = typeof detailCollections[keyof typeof detailCollections];

export interface AuthorizedInventory {
  origin?(backend: string, threadId: string): string | undefined;
  attentionOrder?(index: NavigationQueryIndex, signal: AbortSignal): AttentionRanks | Promise<AttentionRanks>;
  /** Return a new immutable observation when membership or any row changes. */
  index(signal: AbortSignal, backend?: NavigationThreadSummary["source"]): Promise<NavigationQueryIndex>;
  scopeKey?: string;
  selected?(request: NavigationSelectedDetailRequest, signal: AbortSignal): Promise<NavigationSelectedDetailResponse>;
  todos(thread: NavigationThreadSummary): Promise<readonly Pick<ThreadTodo, "id" | "title" | "status">[]>;
  dependencies(thread: NavigationThreadSummary): Promise<readonly Pick<ThreadDependency, "id" | "mode" | "onFailure">[]>;
  detailPage?(this: void, thread: NavigationThreadSummary, name: DetailCollection, cursor: string | undefined,
    signal: AbortSignal): Promise<NavigationSelectedDetailResponse["collectionPage"]>;
  authorizeNavigation?(): void;
  authorizeDetail?(): void;
  gitAllowed?(): boolean;
  queueMode?(thread: NavigationThreadSummary): ReturnType<ReturnType<typeof getDesktopBackendRegistry>["getQueuedExecutionModeForThread"]>;
  queue?(thread: NavigationThreadSummary): Iterable<ThreadQueuedTurnSummary>;
  scheduled?(thread: NavigationThreadSummary, signal: AbortSignal): AsyncIterable<ScheduledThreadAction>;
  peers(): readonly PeerDirectoryEntry[];
}

export const readPwf3Selection: NonNullable<AuthorizedInventory["selected"]> = (request, signal) =>
  getDesktopNavigationDetailService().readSelectedDetail(request, { signal, includePendingWakes: true });

export const readPwf3DetailPage: NonNullable<AuthorizedInventory["detailPage"]> = async (thread, name, cursor, signal) =>
  (await getDesktopNavigationDetailService().readSelectedDetail({ protocol: 2,
    ref: { backend: thread.source, threadId: thread.id }, collection: { name, cursor } }, { signal })).collectionPage;

export const readPwf3QueueMode: NonNullable<AuthorizedInventory["queueMode"]> = thread =>
  getDesktopBackendRegistry().getQueuedExecutionModeForThread({ backend: thread.source, threadId: thread.id });

export const readPwf3Queue: NonNullable<AuthorizedInventory["queue"]> = thread =>
  getDesktopBackendRegistry().iterateQueuedTurnSummaries({ backend: thread.source, threadId: thread.id });

export async function* readPwf3Scheduled(thread: NavigationThreadSummary, signal: AbortSignal) {
  const { getScheduledThreadActionService } = await import("../scheduled-actions/scheduled-thread-action-service");
  const service = getScheduledThreadActionService();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = service.list({ backend: thread.source, threadId: thread.id, projectionProtocol: 2, cursor });
    if (page.complete === Boolean(page.nextCursor) || (cursor !== undefined && cursor === page.nextCursor)) {
      throw Object.assign(new Error("Scheduled actions changed during projection"), { code: WireErrorCode.ERR_CURSOR_EXPIRED });
    }
    yield* page.actions;
    cursor = page.nextCursor;
  } while (cursor);
}

function unavailable(): never {
  throw Object.assign(new Error("Unavailable collection scope"), { code: WireErrorCode.ERR_SCOPE_DENIED });
}

// LiveNavigationIndex publishes immutable observations. Resolve membership
// against the current observation before reusing any Git projection.
type Projection = Pwf3CollectionProjection;
// Ranks and scoped data belong to a single authorized viewer, even when
// several viewers share an immutable owner index.
type Observation = {
  list?: Projection;
  lenses?: Map<string, Projection>;
  hasAttachments?: boolean;
  pendingList?: { controller: AbortController; result: Promise<Projection>; readers: number };
  lookups: IndexLookups;
  scoped: WeakMap<NavigationThreadSummary, Map<Id, Projection>>;
  externalKeys: WeakMap<NavigationThreadSummary, Map<Id | "summary", symbol>>;
};
// Only raw lookup tables are intrinsic to the immutable index. A caller
// must still acquire that exact index through its authorized inventory.
type IndexLookups = {
  threads?: Map<string, NavigationThreadSummary>;
  byPath?: Map<string | undefined, NavigationDirectorySummary>;
};
const indexLookups = new WeakMap<NavigationQueryIndex, IndexLookups>();
const observations = new WeakMap<AuthorizedInventory, WeakMap<NavigationQueryIndex, Observation>>();

function observationFor(owner: AuthorizedInventory, index: NavigationQueryIndex) {
  let indexes = observations.get(owner);
  if (!indexes) {
    indexes = new WeakMap();
    observations.set(owner, indexes);
  }
  let observation = indexes.get(index);
  if (!observation) {
    let lookups = indexLookups.get(index);
    if (!lookups) {
      lookups = {};
      indexLookups.set(index, lookups);
    }
    observation = { lookups, scoped: new WeakMap(), externalKeys: new WeakMap() };
    indexes.set(index, observation);
  }
  return observation;
}

const projectLists = new WeakMap<NavigationQueryIndex, Projection>();
const directoryIndexes = new WeakMap<NavigationQueryIndex, Map<string, NavigationDirectorySummary>>();
const commitPages = new WeakMap<NonNullable<NavigationDirectorySummary["gitStatus"]>, Projection>();
const branchPages = new WeakMap<NonNullable<NavigationDirectorySummary["gitStatus"]>, Projection>();

function gitProjection(index: NavigationQueryIndex, key: unknown, id: Id, seq: bigint) {
  if (typeof key !== "string") return unavailable();
  let byKey = directoryIndexes.get(index);
  if (!byKey) {
    byKey = new Map();
    for (const directory of index.directories) {
      if (!byKey.has(directory.key)) byKey.set(directory.key, directory);
    }
    directoryIndexes.set(index, byKey);
  }
  const git = byKey.get(key)?.gitStatus ?? unavailable();
  const cache = id === Id.WORKSPACE_BRANCHES ? branchPages : commitPages;
  const cached = cache.get(git);
  if (cached) return { ...cached, seq };
  const commits = git.recentCommits ?? [];
  const projection = id === Id.WORKSPACE_BRANCHES ? projectWorkspaceBranches(git, seq)
    : projectCollection(commits.map(c => tuple(c.sha, c.shortSha, c.subject, c.committedAt)), seq,
      new Map(commits.map((c, i) => [c.sha, i])));
  cache.set(git, projection);
  // LiveCollections assigns sequence numbers independently for each reader.
  return { ...projection };
}

// Share the paged rank walk and encoding only within this viewer and index.
// A cancelled reader must not abort work still needed by another request.
function readThreadList(observation: Observation, signal: AbortSignal, build: (signal: AbortSignal) => Promise<Projection>) {
  if (!observation.pendingList) {
    const controller = new AbortController();
    observation.pendingList = { controller, result: build(controller.signal), readers: 0 };
  }
  const pending = observation.pendingList;
  pending.readers++;
  return new Promise<Projection>((resolve, reject) => {
    const cancel = () => {
      if (--pending.readers === 0) {
        observation.pendingList = undefined;
        pending.controller.abort();
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    const finish = () => {
      signal.removeEventListener("abort", cancel);
      if (observation.pendingList === pending) observation.pendingList = undefined;
    };
    pending.result.then(
      projection => { finish(); resolve(projection); },
      error => { finish(); reject(error); },
    );
  });
}

function authorizedThread(owner: AuthorizedInventory, index: NavigationQueryIndex, { backend, threadId: key }: ThreadKey) {
  if (!isAppServerBackendKind(backend)) return unavailable();
  const { threads } = index;
  const observation = observationFor(owner, index);
  const byId = observation.lookups.threads ??= new Map(threads.map(t => [buildThreadIdentityKey(t.source, t.id), t]));
  const thread = byId.get(buildThreadIdentityKey(backend, key)) ?? unavailable();
  if (thread.source !== backend || thread.id !== key) return unavailable();
  return thread;
}

const WIRE_PR_STATES = new Set(["failing", "passing", "pending", "unknown", "merged", "draft", "closed"]);

function normalizeWirePullRequest(pr: Record<string, unknown>) {
  const rawState = typeof pr.state === "string" ? pr.state : "unknown";
  const lowered = rawState.toLowerCase();
  const state = WIRE_PR_STATES.has(rawState)
    ? rawState
    : WIRE_PR_STATES.has(lowered) ? lowered : "unknown";
  const url = typeof pr.url === "string" && pr.url.length > 0
    ? pr.url
    : `https://${String(pr.provider ?? "github.com")}/${String(pr.org ?? "")}/${String(pr.repo ?? "")}/pull/${String(pr.number ?? 0)}`;
  return { ...pr, state, url };
}

// Explicit allowlist, including for future properties on the local contracts.
// The registry validates every retained value before the RPC is sent.
function navigationFields(thread: NavigationThreadSummary | NavigationRow, shape: object, git: boolean) {
  const fields = new Map<string, unknown>();
  for (const key of Object.keys(shape)) {
    const value: unknown = Reflect.get(thread, key);
    if (value === undefined || value === null || value === "") continue;
    if (key === "queueHeld" || key.startsWith("dependency") || key === "prAutoDispatchActive") {
      if (!value) continue;
    }
    if (key === "agent" && thread.agent) {
      const { name, instructionLineCount, instructionsTooLong, updatedAt } = thread.agent;
      fields.set(key, { name, instructionLineCount, instructionsTooLong, updatedAt });
    } else if (key === "codexEnvironmentRuntime" && "codexEnvironmentRuntime" in thread && thread.codexEnvironmentRuntime) {
      const { shellEnvironment: _env, actionOutput: _output, ...runtime } = thread.codexEnvironmentRuntime;
      fields.set(key, runtime);
    } else if (key === "prs" && Array.isArray(value)) {
      fields.set(key, value.map(item => item && typeof item === "object" ? normalizeWirePullRequest(item as Record<string, unknown>) : item));
    } else fields.set(key, value);
  }
  if (!git) {
    for (const key of ["gitBranch", "gitOriginUrl", "observedGitBranch", "primaryGitRepository", "checkoutProject",
      "handoffOrigin", "activePrWatches", "prCiWatches", "prAutoDispatchPending",
      "workspaceMissing", "workspaceHibernated", "workspaceHandoff", "codexEnvironmentRuntime", "codexEnvironmentOptions",
      "projectKey", "stackLeadPrKey", "gitWorkingState", "gitWorkingStateFetchedAt", "homeProject", "prs"]) fields.delete(key);
    fields.set("linkedDirectories", []);
    if (thread.linkedDirectories.length && "rowRevision" in thread) fields.set("linkedDirectoriesTruncated", true);
  }
  if ("title" in shape) fields.set("title", thread.title);
  if (!fields.has("titleSource")) fields.set("titleSource", "derived");
  if (!fields.has("inbox")) fields.set("inbox", { inInbox: false });
  // Local projections can include own optional properties set to undefined.
  return Object.fromEntries(fields);
}

// The order depends only on the immutable thread, never on viewer grants.
const primaryLinks = new WeakMap<NavigationThreadSummary, NavigationThreadSummary["linkedDirectories"]>();

function inlineLinks(thread: NavigationThreadSummary) {
  let links = primaryLinks.get(thread);
  if (!links) {
    links = orderWorkspaceDirectories(thread).slice(0, inlineWorkspaceLimit);
    primaryLinks.set(thread, links);
  }
  return links;
}

const gitCollections = new Set(["prs", "stackLayers", "workspaceDirectories", "retainedBranchDriftPairs",
  "worktreeSnapshots", "environmentActionRuns"]);

async function describeSelection(owner: AuthorizedInventory, request: DescribeRequest,
  snapshot: DescribeResult["snapshot"], signal: AbortSignal): Promise<DescribeResult> {
  const { backend, threadId } = request.thread;
  if (!owner.selected || !isAppServerBackendKind(backend)) return unavailable();
  const options = request.selection!;
  const git = owner.gitAllowed?.() ?? true;
  if (!git && (options.probeWorkingStates || options.collection && gitCollections.has(options.collection.name))) return unavailable();
  owner.authorizeNavigation?.();
  // The read-only link resolver is also authoritative for archived identities,
  // which need not be members of the active sidebar inventory.
  if (!request.viewOnly) {
    authorizedThread(owner, await owner.index(signal), request.thread);
    signal.throwIfAborted();
    owner.authorizeDetail?.();
  }
  // Do not let a less privileged read reuse a baseline containing workspace details.
  const prefix = git ? "git." : "thread.";
  const response = await owner.selected({
    ...options, ref: { backend, threadId }, protocol: 2, supportsPagedEnvironmentActionRuns: true,
    lookup: request.viewOnly ? "thread-link" : undefined,
    knownRevision: options.knownRevision?.startsWith(prefix) ? options.knownRevision.slice(prefix.length) : undefined,
    includeWorkspaceConfiguration: git && options.includeWorkspaceConfiguration,
  }, signal);
  signal.throwIfAborted();
  owner.authorizeNavigation?.();
  owner.authorizeDetail?.();
  const { thread, identity, readiness, collections, collectionPage, unchanged } = response;
  if (git && owner.gitAllowed?.() === false || response.ref.backend !== backend || response.ref.threadId !== threadId
    || thread && (thread.source !== backend || thread.id !== threadId)) return unavailable();
  const normalizedPage = collectionPage?.values.prs
    ? {
      ...collectionPage,
      values: {
        ...collectionPage.values,
        prs: collectionPage.values.prs.map(pr => normalizeWirePullRequest(pr as unknown as Record<string, unknown>)),
      },
    }
    : collectionPage;
  const projected = selection.parse(defined({
    identity, readiness, unchanged, revision: normalizedPage ? response.revision : prefix + response.revision,
    configuration: thread && navigationFields(thread, configurationFields, git),
    collections: collections?.filter(item => git || !gitCollections.has(item.name)), collectionPage: normalizedPage,
    workspaceDirectories: git ? response.workspaceDirectories
      : options.includeWorkspaceConfiguration && thread ? [] : undefined,
    workspaceDirectoriesIncomplete: git ? response.workspaceDirectoriesIncomplete : undefined,
  }), "encode", []).value;
  return {
    thread: request.thread, snapshot,
    header: { threadId, workspaceCount: git ? thread?.linkedDirectories.length ?? 0 : 0,
      inline: [], manifest: new Map(), selection: projected },
  };
}

export async function describeThread(owner: AuthorizedInventory, request: DescribeRequest,
  snapshot: DescribeResult["snapshot"], signal: AbortSignal): Promise<DescribeResult> {
  signal.throwIfAborted();
  owner.authorizeDetail?.();
  if (request.selection) {
    const result = await describeSelection(owner, request, snapshot, signal);
    try {
      if (encodeCbor(encodeValue(detail, result)).length <= 252 * 1024) return result;
    } catch (error) {
      if (!(error instanceof CborSizeError)) throw error;
    }
    throw Object.assign(new Error("Selected detail exceeds frame budget"), { code: WireErrorCode.ERR_ITEM_TOO_LARGE });
  }
  const index = await owner.index(signal);
  signal.throwIfAborted();
  const thread = authorizedThread(owner, index, request.thread);
  // A header is a view-only read even on selection. Never resume a provider
  // or expose workspace paths without an independently authorized Git read.
  const git = owner.gitAllowed?.() ?? true;
  const workspaces = git ? inlineLinks(thread) : [];
  // Preserve the original links for small summaries. Above the inline bound,
  // keep the primary checkout and expose the full count for lazy reads.
  const selectedLinks = git && thread.linkedDirectories.length <= inlineWorkspaceLimit ? thread.linkedDirectories : workspaces;
  const header: DescribeResult["header"] = {
    threadId: request.thread.threadId,
    ...(thread.model && { model: thread.model }),
    ...(thread.executionMode && { executionMode: thread.executionMode }),
    ...(thread.threadStatus && { providerState: thread.threadStatus }),
    ...(thread.title !== undefined && { selected: selectedSummary.parse(defined({
      title: thread.title, ...navigationFields(thread, summaryFields, git), linkedDirectories: selectedLinks,
    }), "encode", []).value }),
    workspaceCount: git ? thread.linkedDirectories.length : 0,
    inline: [],
    manifest: new Map(),
  };
  if (workspaces.length) {
    const observation = observationFor(owner, index);
    const byPath = observation.lookups.byPath ??= new Map(index.directories.map(d => [d.path, d]));
    for (const link of workspaces) {
      const status = byPath.get(link.path)?.gitStatus;
      if (!status) continue;
      const workspace = projectWorkspaceGitSummary(status, {
        dirId: link.id, path: link.path, gitFlags: 0,
        gitRev: revision(Buffer.from(JSON.stringify(status))).subarray(0, 16),
      });
      const { repoKey, headBranch, headShaShort, ...required } = workspace;
      header.inline.push({ ...required, ...(repoKey && { repoKey }), ...(headBranch && { headBranch }),
        ...(headShaShort && { headShaShort }) });
    }
  }
  if (owner.queue) {
    const queue = queueProjection(owner, thread, request.thread, snapshot.seq, signal);
    header.manifest.set(Id.THREAD_QUEUE, { count: queue.length, rev: queue.revision });
    // A newer manifest invalidates a pending continuation even when the
    // navigation index didn't change. Do not retain a queue for header-only readers.
    const pending = observationFor(owner, index).externalKeys.get(thread)?.get("summary");
    if (pending && readRetainedProjection(pending)) retainProjection(pending, queue);
  }
  const result = { thread: request.thread, header, snapshot };
  owner.authorizeDetail?.();
  if (encodeCbor(encodeValue(detail, result)).length > 240 * 1024) {
    throw Object.assign(new Error("Detail header exceeds frame budget"), { code: WireErrorCode.ERR_ITEM_TOO_LARGE });
  }
  return result;
}

export function queueRow(entry: ThreadQueuedTurnSummary) {
  const { queueEntryId, origin, displayText, createdAt, position, paused, model, manualReleaseRequired, holdReason,
    pauseRevision, concurrencyWait, title } = entry;
  const options = queueOptions.parse(defined({ model, manualReleaseRequired, holdReason, pauseRevision, concurrencyWait,
    title, explicitPause: paused === false ? true : undefined }), "encode", []);
  const fields = { queueEntryId, origin, displayText, createdAtMs: BigInt(createdAt), position, paused: !!paused };
  const digest = revision(encodeCbor(tuple(queueEntryId, origin, displayText, createdAt, position, !!paused, options.wire)));
  return { ...fields, options: options.value, revision: digest.subarray(0, 16) };
}

function queueProjection(owner: AuthorizedInventory, thread: NavigationThreadSummary, key: ThreadKey,
  seq: bigint, signal: AbortSignal) {
  const rows = new BoundedRows();
  const anchors = new Map<string, number>();
  for (const entry of owner.queue?.(thread) ?? thread.queuedTurns ?? []) {
    signal.throwIfAborted();
    const { queueEntryId } = entry;
    anchors.set(queueEntryId, rows.values.length);
    rows.add(encodeValue(collections[Id.THREAD_QUEUE].item, queueRow(entry)));
  }
  const mode = owner.queueMode?.(thread);
  const metadata = queueMetadata.parse(defined({ queuedExecutionMode: mode?.mode, queuedNativeMode: mode?.nativeMode }), "encode", []);
  return projectCollection(rows.values, seq, anchors, {
    scope: tuple(Id.THREAD_QUEUE, tuple(tuple(key.threadId, key.backend), "summary")), metadata: metadata.wire,
  });
}

function defined(values: object): Record<string, unknown> {
  const clean = (value: unknown): unknown => Array.isArray(value) ? value.map(clean)
    : value && typeof value === "object" && !(value instanceof Uint8Array) ? defined(value) : value;
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, clean(value)]));
}

function queueThread(scope: DetCbor) {
  try {
    const value = decodeValue(collections[Id.THREAD_QUEUE].scope, scope);
    if (value.kind === "summary") return value.thread;
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error;
  }
  throw Object.assign(new Error("Expected queue summary"), { code: WireErrorCode.ERR_INVALID_REQUEST });
}

function listSelector(scope: DetCbor) {
  try {
    const value = decodeValue(collections[Id.THREAD_LIST].scope, scope);
    if (value.projection === "full" && value.kind === "exact") return value;
    if (value.projection === "full" && value.kind === "lens") {
      const { lensId, attentionLease, promoteOnTurnEnd, backend, ...options } = value.selector;
      if ((lensId === "inbox" || lensId === "recents" || lensId === "attention")
        && (attentionLease !== undefined || promoteOnTurnEnd === undefined)) {
        const attentionView = attentionLease ? { id: attentionLease, promoteOnTurnEnd: promoteOnTurnEnd ?? true } : undefined;
        return { kind: "lens" as const, backend, attentionView, query: { kind: "lens" as const, lens: lensId, ...options } } as const;
      }
    }
  } catch (error) {
    if (error instanceof SchemaError) return unavailable();
    throw error;
  }
  throw Object.assign(new Error("Unsupported thread list selector"), { code: WireErrorCode.ERR_INVALID_REQUEST });
}

// The query store owns window-specific rank history and resolves visible PRs
// against the live registry. Neither is determined solely by index identity.
async function liveLens(scopeKey: string, index: NavigationQueryIndex, request: NavigationQueryRequest,
  signal: AbortSignal) {
  const store = getDesktopNavigationQueryStore();
  const pullRequests = navigationPullRequestProjection({ kind: "lens", signal, backgroundValidation: true, backend: request.backend });
  const options = { scopeKey, loadIndex: async () => index, pullRequests, incremental: true };
  const first = await store.readPage({ ...options, request });
  const entries = [...first.entries];
  let cursor = first.nextCursor;
  while (cursor) {
    signal.throwIfAborted();
    const page = await store.readPage({ ...options, request: { ...request, cursor } });
    entries.push(...page.entries);
    cursor = page.nextCursor;
  }
  return { ...first, entries };
}

async function selectList(owner: AuthorizedInventory, index: NavigationQueryIndex, list: Projection,
  selector: ReturnType<typeof listSelector>, scope: DetCbor, seq: bigint, signal: AbortSignal, continuation: boolean) {
  const observation = observationFor(owner, index);
  const git = owner.gitAllowed?.() ?? true;
  const cache = observation.lenses ??= new Map();
  const key = selector.kind === "lens" ? JSON.stringify([git, selector]) : undefined;
  const prior = key && cache.get(key);
  const live = selector.kind === "lens" && owner.scopeKey && (selector.attentionView !== undefined
    || (observation.hasAttachments ??= index.threads.some(thread => !!thread.prs?.length)));
  if (prior && (continuation || !live)) return { ...prior, seq };
  const anchors = new Map<string, number>();
  function lookup(thread: NavigationThreadSummary | NavigationRow) {
    const id = threadListAnchor(thread.source, thread.id);
    const item = list.row(list.anchor?.(id) ?? unavailable()).item;
    if (!(item instanceof Map)) return unavailable();
    const copy = new Map(item);
    copy.delete(16);
    if (!git) copy.delete(9);
    return copy;
  }
  if (selector.kind === "exact") {
    const thread = authorizedThread(owner, index, selector.selector);
    anchors.set(threadListAnchor(thread.source, thread.id), 0);
    const item = lookup(thread);
    item.set(16, revision(encodeCbor(item)).subarray(0, 16));
    return projectCollection([item], seq, anchors);
  }
  const request = {
    protocol: 2, consumer: "main-sidebar", query: selector.query, backend: selector.backend, attentionView: selector.attentionView,
  } as const;
  const projected = live && owner.scopeKey ? await liveLens(owner.scopeKey, index, request, signal)
    : projectNavigationQuery({ index, request });
  signal.throwIfAborted();
  const { counts, coverage, collectionSize, attentionReactionFacets, lensReactionFacets } = projected;
  const metadata = lensMetadata.parse(defined({ counts, coverage, collectionSize, attentionReactionFacets,
    lensReactionFacets }), "encode", []).wire;
  const entries = projected.entries.map(entry => ({ entry, item: lookup(entry.row) }));
  const attention = selector.query.lens === "attention";
  if (attention && !selector.attentionView) entries.sort((a, b) => Number(b.item.get(7)) - Number(a.item.get(7)));
  const rows = entries.map(({ entry, item }, i) => {
    const { row, placement, orderKey, siblingOrder } = entry;
    if (selector.attentionView) item.set(7, entry.attentionRank ?? 0);
    if (row.prCount !== undefined) item.set(13, row.prCount);
    else if (live) item.delete(13);
    anchors.set(threadListAnchor(row.source, row.id), i);
    item.set(18, desktopEntry.parse(defined({
      fields: navigationFields(row, entryFields, git), orderKey, siblingOrder,
      attentionRank: attention ? Number(item.get(7)) : undefined,
      ...(placement.kind === "child" ? { parent: placement.parent } : { directoryAncestors: placement.directoryAncestors }),
    }), "encode", []).wire);
    item.set(16, revision(encodeCbor(item)).subarray(0, 16));
    return item;
  });
  const result = projectCollection(rows, seq, anchors, { scope: tuple(Id.THREAD_LIST, scope), metadata });
  if (key && result.backingBytes <= MAX_PWF3_PROJECTION_BYTES && (cache.get(key)?.seq ?? -1n) <= seq) {
    cache.set(key, result);
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
  }
  return result;
}

export async function ownerProjection(owner: AuthorizedInventory, request: CollectionRead, seq: bigint, signal: AbortSignal) {
  const { collection_id: id, scope_params: scope } = request;
  signal.throwIfAborted();
  const selector = id === Id.THREAD_LIST && scope !== null ? listSelector(scope) : undefined;
  if (!selector && unsupportedInventoryScope(request)) return unavailable();
  if (id === Id.PEER_DIRECTORY) return projectCollection(owner.peers().map(peerRow), seq);
  const index = await owner.index(signal, selector?.kind === "lens" ? selector.backend : undefined);
  signal.throwIfAborted();
  const { threads, directories } = index;
  if (id === Id.THREAD_LIST) {
    const observation = observationFor(owner, index);
    const projection = observation.list ?? await readThreadList(observation, signal, buildList);
    signal.throwIfAborted();
    return selector ? selectList(owner, index, projection, selector, scope, seq, signal, !!request.cursor) : { ...projection, seq };
  }

  async function buildList(sharedSignal: AbortSignal) {
    const observation = observationFor(owner, index);
    const order = await owner.attentionOrder?.(index, sharedSignal);
    sharedSignal.throwIfAborted();
    const byId = observation.lookups.threads ??= new Map(threads.map(t => [buildThreadIdentityKey(t.source, t.id), t]));
    const roots = new Map<NavigationThreadSummary, string>();
    function root(thread: NavigationThreadSummary) {
      const path = new Set<NavigationThreadSummary>();
      let current = thread;
      while (!roots.has(current) && current.parentThreadId && !path.has(current)) {
        path.add(current);
        const parent = byId.get(buildThreadIdentityKey(current.parentThreadBackend ?? current.source, current.parentThreadId));
        if (!parent) break;
        current = parent;
      }
      const id = roots.get(current) ?? current.id;
      for (const item of path) roots.set(item, id);
      return id;
    }
    const rows = threads.map(thread => {
      const key = buildThreadIdentityKey(thread.source, thread.id);
      const pending = index.inputRequestThreadKeys?.has(key) || index.approvalRequestThreadKeys?.has(key)
        || index.userInputRequestThreadKeys?.has(key) || index.openQuestionThreadKeys?.has(key);
      const row = tuple(thread.id, thread.parentThreadId, root(thread), thread.title,
        (thread.queueHeld ? 2 : 0) | Number(isNavigationThreadRunning(thread)), thread.source === "codex" ? 1 : thread.source === "claude" ? 2 : 3,
        order?.members.get(navigationAttentionIdentity(thread))?.rank ?? 0, thread.updatedAt ?? 0,
        thread.primaryGitRepository, thread.linkedDirectories.length,
        Number(thread.inbox.inInbox), Number(!!pending), thread.prs?.length, thread.queuedTurns?.length ?? 0);
      const origin = owner.origin?.(thread.source, thread.id);
      if (origin) row.set(15, origin);
      row.set(17, thread.source);
      row.set(16, revision(encodeCbor(row)).subarray(0, 16));
      return row;
    });
    const projection = projectCollection(rows, seq, new Map(threads.map((t, i) => [threadListAnchor(t.source, t.id), i])));
    observation.list = projection;
    return projection;
  }

  if (id === Id.PROJECT_DIRS) {
    const prior = projectLists.get(index);
    if (prior) return { ...prior, seq };
    const projection = projectCollection(directories.map(d => tuple(d.key, d.label, d.path)), seq,
      new Map(directories.map((d, i) => [d.key, i])));
    projectLists.set(index, projection);
    return { ...projection };
  }
  // Thread scopes use {1: thread_id, 2: backend}, Git scopes {1: dir_id}.
  if (!(scope instanceof Map)) return unavailable();
  // Retain the pre-freeze flat ThreadKey for existing collection clients.
  const summary = id === Id.THREAD_QUEUE && typeof scope.get(1) !== "string" ? queueThread(scope) : undefined;
  const key = summary?.threadId ?? scope.get(1);
  if (id === Id.WORKSPACE_BRANCHES || id === Id.WORKSPACE_COMMITS) {
    if (scope.size !== 1) return unavailable();
    return gitProjection(index, key, id, seq);
  }
  if (scope.size !== 2) return unavailable();
  const backend = summary?.backend ?? scope.get(2);
  if (typeof backend !== "string" || !isAppServerBackendKind(backend) || typeof key !== "string") return unavailable();
  const observation = observationFor(owner, index);
  const thread = authorizedThread(owner, index, { backend, threadId: key });
  // Todos and dependencies can advance independently of the index. Start a
  // fresh observation on every initial read. Continuations use its snapshot;
  // the service authenticates the cursor against its revision before paging.
  const retained = detailCollections[id as keyof typeof detailCollections];
  if (id === Id.THREAD_QUEUE) owner.authorizeDetail?.();
  const external = id === Id.THREAD_TODOS || id === Id.THREAD_DEPENDENCIES || id === Id.THREAD_QUEUE || id === Id.SCHEDULED_ACTIONS
    || retained !== undefined && owner.detailPage !== undefined;
  if (external) {
    let keys = observation.externalKeys.get(thread);
    if (!keys) {
      keys = new Map();
      observation.externalKeys.set(thread, keys);
    }
    const variant = summary ? "summary" : id;
    const cacheKey = keys.get(variant) ?? Symbol();
    keys.set(variant, cacheKey);
    if (request.cursor) {
      const snapshot = readRetainedProjection(cacheKey);
      if (!snapshot) throw Object.assign(new Error("Collection snapshot expired"), { code: WireErrorCode.ERR_CURSOR_EXPIRED });
      return { ...snapshot, seq };
    }
    const snapshot = summary ? queueProjection(owner, thread, summary, seq, signal) : retained && owner.detailPage
      ? await projectRetainedDetail(owner.detailPage, thread, retained, seq, signal)
      : await projectScoped(owner, thread, id, seq, observation, index, signal);
    signal.throwIfAborted();
    retainProjection(cacheKey, snapshot);
    return { ...snapshot };
  }
  let pages = observation.scoped.get(thread);
  if (!pages) {
    pages = new Map();
    observation.scoped.set(thread, pages);
  }
  const prior = pages.get(id);
  if (prior) return { ...prior, seq };
  const projection = await projectScoped(owner, thread, id, seq, observation, index, signal);
  signal.throwIfAborted();
  if ((pages.get(id)?.seq ?? -1n) < seq) pages.set(id, projection);
  return { ...projection };
}

class BoundedRows {
  readonly values: DetCbor[] = [];
  private bytes = 64;

  add(row: DetCbor) {
    this.bytes += encodeCbor(row).length + 32;
    if (this.bytes > MAX_PWF3_PROJECTION_BYTES) throw Object.assign(new Error("Thread detail projection exceeded its byte budget"), {
      code: WireErrorCode.ERR_OVERLOADED_BUSY,
    });
    this.values.push(row);
  }
}

async function projectRetainedDetail(readPage: NonNullable<AuthorizedInventory["detailPage"]>, thread: NavigationThreadSummary,
  name: DetailCollection, seq: bigint, signal: AbortSignal) {
  const rows = new BoundedRows();
  let cursor: string | undefined;
  let revision: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await readPage(thread, name, cursor, signal).catch((error: unknown) => {
      if (error instanceof NavigationQueryError && error.code === "navigation_cursor_expired") {
        throw Object.assign(new Error(error.message, { cause: error }), { code: WireErrorCode.ERR_CURSOR_EXPIRED });
      }
      throw error;
    });
    if (!page || page.name !== name || revision !== undefined && page.revision !== revision
      || page.complete === Boolean(page.nextCursor) || (cursor !== undefined && cursor === page.nextCursor)) {
      throw Object.assign(new Error("Thread details changed during projection"), { code: WireErrorCode.ERR_CURSOR_EXPIRED });
    }
    revision = page.revision;
    const values = page.values;
    const projected = name === "subAgents" ? (values.subAgents ?? []).map(s => tuple(s.monitorId, s.task, s.displayTitle))
      : name === "prs" ? (values.prs ?? []).map(p => tuple(p.org, p.repo, p.number, p.title))
      : (values.permissionTransitionLog ?? []).map(a => tuple(a.id, a.fromExecutionMode, a.toExecutionMode, a.status, a.occurredAt));
    for (const row of projected) rows.add(row);
    cursor = page.nextCursor;
  } while (cursor);
  return projectCollection(rows.values, seq);
}

async function projectScoped(owner: AuthorizedInventory, thread: NavigationThreadSummary, id: Id,
  seq: bigint, observation: Observation, index: NavigationQueryIndex, signal: AbortSignal) {
  switch (id) {
    case Id.WORKSPACE_DIRS: {
      const byPath = observation.lookups.byPath ??= new Map(index.directories.map(d => [d.path, d]));
      return projectWorkspaceDirs(thread.linkedDirectories.map(link => {
        const directory = byPath.get(link.path);
        const git = directory?.gitStatus ?? {};
        return projectWorkspaceGitSummary(git, { dirId: directory?.key ?? link.id, path: link.path,
          gitFlags: 0, gitRev: revision(Buffer.from(JSON.stringify(git))).subarray(0, 16) });
      }), seq);
    }
    case Id.THREAD_QUEUE: {
      const rows = new BoundedRows();
      for (const q of owner.queue?.(thread) ?? thread.queuedTurns ?? []) rows.add(tuple(q.queueEntryId, q.origin, q.displayText, q.createdAt));
      return projectCollection(rows.values, seq);
    }
    case Id.THREAD_PRS:
      return projectCollection((thread.prs ?? []).map(p => tuple(p.org, p.repo, p.number, p.title)), seq);
    case Id.THREAD_SUBAGENTS:
      return projectCollection((thread.subAgents ?? []).map(s => tuple(s.monitorId, s.task, s.displayTitle)), seq);
    case Id.THREAD_AUDIT_LOGS:
      return projectCollection((thread.permissionTransitionLog ?? []).map(a =>
        tuple(a.id, a.fromExecutionMode, a.toExecutionMode, a.status, a.occurredAt)), seq);
    case Id.SCHEDULED_ACTIONS: {
      if (owner.scheduled) {
        const rows = new BoundedRows();
        for await (const action of owner.scheduled(thread, signal)) {
          rows.add(tuple(action.id, action.kind, action.status, action.displayText, action.scheduledFor));
        }
        return projectCollection(rows.values, seq);
      }
      return projectCollection((thread.pendingWakes ?? []).flatMap(w => w.kind === "scheduled_action"
        ? [tuple(w.actionId, w.actionKind, w.status, w.displayText, w.wakesAt)] : []), seq);
    }
    case Id.THREAD_TODOS: {
      const rows = new BoundedRows();
      for (const todo of await owner.todos(thread)) rows.add(tuple(todo.id, todo.title, todo.status));
      return projectCollection(rows.values, seq);
    }
    case Id.THREAD_DEPENDENCIES: {
      const rows = new BoundedRows();
      for (const dep of await owner.dependencies(thread)) rows.add(tuple(dep.id, dep.mode, dep.onFailure));
      return projectCollection(rows.values, seq);
    }
    default:
      return unavailable();
  }
}

export function projectWorkspaceFullRow(
  row: NavigationRow | NavigationThreadSummary,
  options: {
    git?: boolean;
    orderKey?: string;
    siblingOrder?: number;
    attentionRank?: number;
    parent?: { backend: NavigationThreadSummary["source"]; threadId: string };
    directoryAncestors?: string[];
  } = {},
) {
  const git = options.git ?? true;
  const backend = row.source;
  const threadId = row.id;
  const providerKind = backend === "codex" ? 1 : backend === "claude" ? 2 : 3;
  const statusFlags = (row.queueHeld ? 2 : 0) | Number(isNavigationThreadRunning(row));
  const linkedRepoCount = "linkedDirectories" in row ? row.linkedDirectories.length : 0;
  const prBadgeCount = "prCount" in row ? row.prCount : "prs" in row ? row.prs?.length : undefined;
  const queueDepth = "queuedTurns" in row && Array.isArray(row.queuedTurns)
    ? row.queuedTurns.length
    : "queuedTurnCount" in row && typeof row.queuedTurnCount === "number"
      ? row.queuedTurnCount : 0;
  const rowRev = revision(encodeCbor([backend, threadId, row.title, row.updatedAt ?? 0])).subarray(0, 16);
  const fields = navigationFields(row, entryFields, git);
  if (!("rowRevision" in fields)) fields.rowRevision = Buffer.from(rowRev).toString("base64url");
  if (!("ordinaryChildCount" in fields)) fields.ordinaryChildCount = 0;
  if (!("nativeSubAgentGroupPresent" in fields)) fields.nativeSubAgentGroupPresent = false;
  if (!("queueCount" in fields)) fields.queueCount = queueDepth;
  if (!("queueState" in fields)) fields.queueState = "unknown";
  if (!("linkedDirectories" in fields)) fields.linkedDirectories = [];
  const navigation = defined({
    fields,
    orderKey: options.orderKey ?? "",
    siblingOrder: options.siblingOrder,
    attentionRank: options.attentionRank,
    parent: options.parent,
    directoryAncestors: options.directoryAncestors,
  });
  const base = {
    threadId,
    ...(row.parentThreadId ? { parentId: row.parentThreadId } : {}),
    rootId: row.parentThreadId ?? threadId,
    title: row.title,
    statusFlags,
    providerKind: providerKind as 1 | 2 | 3,
    attentionRank: BigInt(options.attentionRank ?? 0),
    updatedAtMs: BigInt(Math.max(0, row.updatedAt ?? 0)),
    ...(git && "primaryGitRepository" in row && row.primaryGitRepository ? { primaryRepoKey: row.primaryGitRepository } : {}),
    linkedRepoCount,
    unreadCount: Number(row.inbox?.inInbox ?? false),
    pendingCount: 0,
    ...(prBadgeCount !== undefined ? { prBadgeCount } : {}),
    queueDepth,
    rowRev,
    backend,
    navigation: decodeValue(desktopEntry, desktopEntry.parse(navigation, "encode", []).wire),
  };
  return base;
}
