import { collections, detail, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import type { DescribeRequest, DescribeResult } from "../../shared/pwf3-navigation";
import { navigationAttentionIdentity } from "@pwragent/owner-core/navigation-attention-order";
import { projectNavigationQuery, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { projectWorkspaceGitSummary } from "@pwragent/owner-core/pwf3-domain-projections";
import { encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { peerRow } from "@pwragent/federation/pwf3-navigation/directory";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3CollectionId as Id, WireErrorCode, unsupportedInventoryScope, type CollectionRead, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { threadListAnchor, type PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { type NavigationDirectorySummary, buildThreadIdentityKey, isAppServerBackendKind, isNavigationThreadRunning, type NavigationSelectedDetailResponse, type NavigationThreadSummary, type ThreadQueuedTurnSummary } from "@pwragent/shared/contracts/navigation";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  MAX_PWF3_PROJECTION_BYTES, projectCollection, projectWorkspaceBranches, projectWorkspaceDirs,
  readRetainedProjection, retainProjection, type Pwf3CollectionProjection,
} from "./pwf3-collection-service";
import { getDesktopNavigationDetailService } from "./navigation-detail-service";
import { getDesktopBackendRegistry } from "./backend-registry";
import { NavigationQueryError } from "./navigation-query-store";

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
  index(signal: AbortSignal): Promise<NavigationQueryIndex>;
  todos(thread: NavigationThreadSummary): Promise<readonly Pick<ThreadTodo, "id" | "title" | "status">[]>;
  dependencies(thread: NavigationThreadSummary): Promise<readonly Pick<ThreadDependency, "id" | "mode" | "onFailure">[]>;
  detailPage?(this: void, thread: NavigationThreadSummary, name: DetailCollection, cursor: string | undefined,
    signal: AbortSignal): Promise<NavigationSelectedDetailResponse["collectionPage"]>;
  authorizeDetail?(): void;
  queue?(thread: NavigationThreadSummary): Iterable<ThreadQueuedTurnSummary>;
  scheduled?(thread: NavigationThreadSummary, signal: AbortSignal): AsyncIterable<ScheduledThreadAction>;
  peers(): readonly PeerDirectoryEntry[];
}

export const readPwf3DetailPage: NonNullable<AuthorizedInventory["detailPage"]> = async (thread, name, cursor, signal) =>
  (await getDesktopNavigationDetailService().readSelectedDetail({ protocol: 2,
    ref: { backend: thread.source, threadId: thread.id }, collection: { name, cursor } }, { signal })).collectionPage;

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
  pendingList?: { controller: AbortController; result: Promise<Projection>; readers: number };
  threads?: Map<string, NavigationThreadSummary>;
  byPath?: Map<string | undefined, NavigationDirectorySummary>;
  scoped: WeakMap<NavigationThreadSummary, Map<Id, Projection>>;
  externalKeys: WeakMap<NavigationThreadSummary, Map<Id | "summary", symbol>>;
};
const observations = new WeakMap<AuthorizedInventory, WeakMap<NavigationQueryIndex, Observation>>();

function observationFor(owner: AuthorizedInventory, index: NavigationQueryIndex) {
  let indexes = observations.get(owner);
  if (!indexes) {
    indexes = new WeakMap();
    observations.set(owner, indexes);
  }
  let observation = indexes.get(index);
  if (!observation) {
    observation = { scoped: new WeakMap(), externalKeys: new WeakMap() };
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
  const byId = observation.threads ??= new Map(threads.map(t => [buildThreadIdentityKey(t.source, t.id), t]));
  const thread = byId.get(buildThreadIdentityKey(backend, key)) ?? unavailable();
  if (thread.source !== backend || thread.id !== key) return unavailable();
  return thread;
}

export async function describeThread(owner: AuthorizedInventory, request: DescribeRequest,
  snapshot: DescribeResult["snapshot"], signal: AbortSignal): Promise<DescribeResult> {
  signal.throwIfAborted();
  owner.authorizeDetail?.();
  const index = await owner.index(signal);
  signal.throwIfAborted();
  const thread = authorizedThread(owner, index, request.thread);
  // A header is a view-only read even on selection. Never resume a provider
  // or expose workspace paths without an independently authorized Git read.
  const header: DescribeResult["header"] = {
    threadId: thread.id,
    ...(thread.model && { model: thread.model }),
    ...(thread.executionMode && { executionMode: thread.executionMode }),
    ...(thread.threadStatus && { providerState: thread.threadStatus }),
    workspaceCount: thread.linkedDirectories.length,
    inline: [],
    manifest: new Map(),
  };
  if (owner.queue) {
    const queue = queueProjection(owner, thread, snapshot.seq, signal);
    header.manifest.set(Id.THREAD_QUEUE, { count: queue.length, rev: queue.revision });
  }
  const result = { thread: request.thread, header, snapshot };
  encodeValue(detail, result);
  return result;
}

function queueProjection(owner: AuthorizedInventory, thread: NavigationThreadSummary, seq: bigint, signal: AbortSignal) {
  const rows = new BoundedRows();
  const anchors = new Map<string, number>();
  for (const entry of owner.queue?.(thread) ?? thread.queuedTurns ?? []) {
    signal.throwIfAborted();
    const { queueEntryId, origin, displayText, createdAt, position, paused } = entry;
    const fields = { queueEntryId, origin, displayText, createdAtMs: BigInt(createdAt), position, paused: !!paused };
    const digest = revision(encodeCbor(tuple(queueEntryId, origin, displayText, createdAt, position, !!paused)));
    anchors.set(queueEntryId, rows.values.length);
    rows.add(encodeValue(collections[Id.THREAD_QUEUE].item, { ...fields, revision: digest.subarray(0, 16) }));
  }
  return projectCollection(rows.values, seq, anchors);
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

export function listSelector(scope: DetCbor) {
  try {
    const value = decodeValue(collections[Id.THREAD_LIST].scope, scope);
    if (value.projection === "full" && value.kind === "exact") return value;
    if (value.projection === "full" && value.kind === "lens") {
      const { lensId, filter, attentionLease } = value.selector;
      if ((lensId === "inbox" || lensId === "recents" || lensId === "attention")
        && (filter === undefined || filter === "pinned" || filter === "unpinned")
        && attentionLease === undefined) {
        return { kind: "lens" as const, lens: lensId, roots: filter } as const;
      }
    }
  } catch (error) {
    if (error instanceof SchemaError) return unavailable();
    throw error;
  }
  throw Object.assign(new Error("Unsupported thread list selector"), { code: WireErrorCode.ERR_INVALID_REQUEST });
}

function selectList(owner: AuthorizedInventory, index: NavigationQueryIndex, list: Projection,
  selector: ReturnType<typeof listSelector>, seq: bigint) {
  const observation = observationFor(owner, index);
  const cache = observation.lenses ??= new Map();
  const key = selector.kind === "lens" ? selector.lens + "/" + selector.roots : undefined;
  const prior = key && cache.get(key);
  if (prior) return { ...prior, seq };
  const threads = selector.kind === "exact" ? [authorizedThread(owner, index, selector.selector)]
    : projectNavigationQuery({ index, request: { protocol: 2, consumer: "main-sidebar", query: selector } })
      .entries.map(({ row }) => row);
  const anchors = new Map<string, number>();
  const rows = threads.map(thread => {
    const id = threadListAnchor(thread.source, thread.id);
    const position = list.anchor?.(id) ?? unavailable();
    return { id, item: list.row(position).item ?? unavailable() };
  });
  if (selector.kind === "lens" && selector.lens === "attention") {
    const rank = (item: DetCbor) => item instanceof Map ? Number(item.get(7)) : 0;
    rows.sort((a, b) => rank(b.item) - rank(a.item));
  }
  const result = projectCollection(rows.map(({ id, item }, i) => {
    anchors.set(id, i);
    return item;
  }), seq, anchors);
  if (key) cache.set(key, result);
  return result;
}

export async function ownerProjection(owner: AuthorizedInventory, request: CollectionRead, seq: bigint, signal: AbortSignal) {
  const { collection_id: id, scope_params: scope } = request;
  signal.throwIfAborted();
  const selector = id === Id.THREAD_LIST && scope !== null ? listSelector(scope) : undefined;
  if (!selector && unsupportedInventoryScope(request)) return unavailable();
  if (id === Id.PEER_DIRECTORY) return projectCollection(owner.peers().map(peerRow), seq);
  const index = await owner.index(signal);
  signal.throwIfAborted();
  const { threads, directories } = index;
  if (id === Id.THREAD_LIST) {
    const observation = observationFor(owner, index);
    const projection = observation.list ?? await readThreadList(observation, signal, buildList);
    signal.throwIfAborted();
    return selector ? selectList(owner, index, projection, selector, seq) : { ...projection, seq };
  }

  async function buildList(sharedSignal: AbortSignal) {
    const observation = observationFor(owner, index);
    const order = await owner.attentionOrder?.(index, sharedSignal);
    sharedSignal.throwIfAborted();
    const byId = observation.threads ??= new Map(threads.map(t => [buildThreadIdentityKey(t.source, t.id), t]));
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
    const snapshot = summary ? queueProjection(owner, thread, seq, signal) : retained && owner.detailPage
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
      const byPath = observation.byPath ??= new Map(index.directories.map(d => [d.path, d]));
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
