import { reviewStepTooLong } from "@pwragent/shared/contracts/review-continuation";
import { PWF3_SCHEDULED_RETURN_VERSION } from "@pwragent/shared/contracts/pwf3";
import type { ThreadTurnError } from "@pwragent/shared/turn-error";
import { dependency, dependencyMetadata, type dependencySelection } from "@pwragent/shared/contracts/pwf3-dependencies";
import {
  desktopEntry, entryFields, lensMetadata, queueMetadata, queueOptions, selectedSummary, summaryFields,
  withPullRequestThreadsVersion,
} from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { configurationFields, runtime as wireCodexEnvironmentRuntime, selection } from "@pwragent/shared/contracts/pwf3-selected-detail";
import { archivedThread, archiveMetadata, pickerProject, pickerMetadata, collections, detail, scheduleMetadata, type scheduleSelection, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, SchemaError, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import type { DescribeRequest, DescribeResult } from "../../shared/pwf3-navigation";
import { navigationAttentionIdentity } from "@pwragent/owner-core/navigation-attention-order";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { projectWorkspaceGitSummary } from "@pwragent/owner-core/pwf3-domain-projections";
import { CborSizeError, encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { peerRow } from "@pwragent/federation/pwf3-navigation/directory";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3CollectionId as Id, WireErrorCode, unsupportedInventoryScope, type CollectionRead, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { inlineWorkspaceLimit, threadListAnchor, type PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { type NavigationDirectoryGitStatus, type NavigationDirectorySummary, type NavigationRow,
  buildThreadIdentityKey, isAppServerBackendKind, isNavigationThreadRunning, type NavigationSelectedDetailResponse,
  type NavigationThreadSummary, type ThreadQueuedTurnSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadMessageOrigin, CodexThreadEnvironmentRuntime } from "@pwragent/shared/contracts/normalized-app-server";
import type { commands } from "@pwragent/shared/contracts/pwf3-registry";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import { threadTodoActionProject, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { projectReply } from "./pwf3-reply-drift";
import {
  MAX_PWF3_PROJECTION_BYTES, projectCollection, projectWorkspaceBranches, projectWorkspaceDirs,
  readRetainedProjection, readRetainedRanks, retainProjection, retainRanks, type Pwf3CollectionProjection,
} from "./pwf3-collection-service";
import { getDesktopNavigationDetailService, orderWorkspaceDirectories } from "./navigation-detail-service";
import { boundedText } from "../federation/connect-inventory";
import { getDesktopBackendRegistry, ThreadInspectionUnavailable } from "./backend-registry";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { NavigationQueryError } from "./navigation-query-store";
import { workspaceFields, OwnerOperationError, type DetailSource, type OwnerNavigationService, type SidebarContext } from "@pwragent/owner-core/owner-capabilities";
import { admittedDescriptions } from "./detail-admission";
import { localSidebarContext, ownerNavigation } from "./owner-capabilities";

// The host binds these reads to the authenticated viewer before dispatch.
// A scope selects only within that inventory. It never supplies a path or peer.
type AttentionRanks = { members: ReadonlyMap<string, { rank: number }> };
const detailCollections = { [Id.THREAD_SUBAGENTS]: "subAgents", [Id.THREAD_PRS]: "prs",
  [Id.THREAD_AUDIT_LOGS]: "permissionTransitionLog" } as const;
type DetailCollection = typeof detailCollections[keyof typeof detailCollections];

export interface AuthorizedInventory {
  sidebar?: { service: OwnerNavigationService; context: SidebarContext };
  origin?(backend: string, threadId: string): string | undefined;
  attentionOrder?(index: NavigationQueryIndex, signal: AbortSignal): AttentionRanks | Promise<AttentionRanks>;
  /** Return a new immutable observation when membership or any row changes. */
  index(signal: AbortSignal, backend?: NavigationThreadSummary["source"], settledOnly?: boolean): Promise<NavigationQueryIndex>;
  /** Full cached directory Git status (branches/commits) read on demand when the navigation index holds compacted Git metadata. */
  directoryGitStatus?(directoryKey: string): NavigationDirectoryGitStatus | undefined;
  scopeKey?: string;
  selected?: DetailSource["read"];
  todoInventory?(): Promise<readonly ThreadTodo[]>;
  authorizeTodoInventory?(): void;
  todos(thread: NavigationThreadSummary): Promise<readonly Pick<ThreadTodo, "id" | "title" | "status">[]>;
  dependencies(thread: NavigationThreadSummary): Promise<readonly Pick<ThreadDependency, "id" | "mode" | "onFailure">[]>;
  detailPage?(this: void, thread: NavigationThreadSummary, name: DetailCollection, cursor: string | undefined,
    signal: AbortSignal): Promise<NavigationSelectedDetailResponse["collectionPage"]>;
  authorizeNavigation?(): void;
  authorizeDescription?(): void;
  authorizeDetail?(): void;
  authorizeSelection?(): void;
  gitAllowed?(): boolean;
  threadsVersion?(): number | undefined;
  queueGeneration?(ref: { backend: NavigationThreadSummary["source"]; threadId: string }): symbol | undefined;
  queueMode?(thread: NavigationThreadSummary): ReturnType<ReturnType<typeof getDesktopBackendRegistry>["getQueuedExecutionModeForThread"]>;
  readQueuedTurn?: ReturnType<typeof getDesktopBackendRegistry>["readQueuedTurn"];
  queue?(thread: NavigationThreadSummary): Iterable<ThreadQueuedTurnSummary>;
  picker?(request: { projectKey?: string; afterKey?: string }, signal: AbortSignal):
    Promise<Pick<import("@pwragent/shared/contracts/navigation").NavigationSnapshot,
      "backend" | "fetchedAt" | "directories" | "launchpadDefaults"> & { nextAfterKey?: string }>;
  archived?(request: { backend: Infer<typeof archivedThread>["source"]; threadIds: string[]; includeParent?: true }, signal: AbortSignal):
    Promise<Infer<typeof archiveMetadata> & { threads: Infer<typeof archivedThread>[] }>;
  waitRegistrations?(request: Infer<typeof dependencySelection>, signal: AbortSignal):
    Promise<import("@pwragent/shared/contracts/thread-dependencies").ManageThreadDependenciesResponse>;
  schedules?(request: Infer<typeof scheduleSelection>, signal: AbortSignal):
    Promise<import("@pwragent/shared/contracts/scheduled-thread-actions").ListScheduledThreadActionsResponse>;
  scheduled?(thread: NavigationThreadSummary, signal: AbortSignal): AsyncIterable<ScheduledThreadAction>;
  peers(): readonly PeerDirectoryEntry[];
}

export const readPwf3Selection: NonNullable<AuthorizedInventory["selected"]> = (request, options) =>
  getDesktopNavigationDetailService().readSelectedDetail(request, { ...options, codecBudget: true });

export const readPwf3DetailPage: NonNullable<AuthorizedInventory["detailPage"]> = async (thread, name, cursor, signal) =>
  (await getDesktopNavigationDetailService().readSelectedDetail({ protocol: 2,
    ref: { backend: thread.source, threadId: thread.id }, collection: { name, cursor } }, { signal })).collectionPage;

export const readPwf3QueuedTurn: NonNullable<AuthorizedInventory["readQueuedTurn"]> = (request, portable) =>
  getDesktopBackendRegistry().readQueuedTurn(request, portable);

export const readPwf3QueueGeneration: NonNullable<AuthorizedInventory["queueGeneration"]> = ref =>
  getDesktopBackendRegistry().queueGeneration?.(ref);

export const readPwf3QueueMode: NonNullable<AuthorizedInventory["queueMode"]> = thread =>
  getDesktopBackendRegistry().getQueuedExecutionModeForThread({ backend: thread.source, threadId: thread.id });

export const readPwf3Queue: NonNullable<AuthorizedInventory["queue"]> = thread =>
  getDesktopBackendRegistry().iterateQueuedTurnSummaries({ backend: thread.source, threadId: thread.id });

export const readPwf3DirectoryGitStatus: NonNullable<AuthorizedInventory["directoryGitStatus"]> = directoryKey =>
  getDesktopOverlayStore().readDirectoryGitStatusCacheEntry?.(directoryKey)?.gitStatus;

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
  // Handles alone survive eviction from the process-wide backing budget.
  lenses?: Map<string, symbol>;
  hasAttachments?: boolean;
  rankKey?: symbol;
  pendingRanks?: { controller: AbortController; result: Promise<Float64Array>; readers: number };
  lookups: IndexLookups;
  scoped: WeakMap<NavigationThreadSummary, Map<Id, Projection>>;
  externalKeys: WeakMap<NavigationThreadSummary, Map<Id, symbol>>;
  fullGitStatusByKey?: Map<string, NavigationDirectoryGitStatus | undefined>;
};
// Only raw lookup tables are intrinsic to the immutable index. A caller
// must still acquire that exact index through its authorized inventory.
type IndexLookups = {
  positions?: Map<string, number>;
  roots?: Map<number, string>;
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

function resolveDirectoryGitStatus(
  owner: AuthorizedInventory,
  observation: Observation,
  directory: NavigationDirectorySummary | undefined,
): NavigationDirectoryGitStatus | undefined {
  if (!directory?.gitStatus) return undefined;
  if (!owner.directoryGitStatus) return directory.gitStatus;
  const cache = observation.fullGitStatusByKey ??= new Map();
  if (cache.has(directory.key)) return cache.get(directory.key) ?? directory.gitStatus;
  const full = owner.directoryGitStatus(directory.key);
  cache.set(directory.key, full);
  return full ?? directory.gitStatus;
}

function gitProjection(owner: AuthorizedInventory, index: NavigationQueryIndex, key: unknown, id: Id, seq: bigint) {
  if (typeof key !== "string") return unavailable();
  let byKey = directoryIndexes.get(index);
  if (!byKey) {
    byKey = new Map();
    for (const directory of index.directories) {
      if (!byKey.has(directory.key)) byKey.set(directory.key, directory);
    }
    directoryIndexes.set(index, byKey);
  }
  const git = resolveDirectoryGitStatus(owner, observationFor(owner, index), byKey.get(key)) ?? unavailable();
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

// Only ranks survive live page refreshes. Keep them indexed by position in
// this immutable observation, independently of the encoded inventory size.
async function buildRanks(owner: AuthorizedInventory, index: NavigationQueryIndex, key: symbol, signal: AbortSignal) {
  const order = await owner.attentionOrder!(index, signal);
  signal.throwIfAborted();
  const ranks = new Float64Array(order.members.size ? index.threads.length : 0);
  for (let i = 0; i < ranks.length; i++) {
    ranks[i] = order.members.get(navigationAttentionIdentity(index.threads[i]))?.rank ?? 0;
  }
  retainRanks(key, ranks);
  return ranks;
}

// A cancelled reader must not abort work still needed by another request.
function readRanks(owner: AuthorizedInventory, index: NavigationQueryIndex, observation: Observation, signal: AbortSignal) {
  const key = observation.rankKey ??= Symbol();
  const cached = readRetainedRanks(key);
  if (cached) return cached;
  if (!observation.pendingRanks) {
    const controller = new AbortController();
    observation.pendingRanks = { controller, result: buildRanks(owner, index, key, controller.signal), readers: 0 };
  }
  const pending = observation.pendingRanks;
  pending.readers++;
  return new Promise<Float64Array>((resolve, reject) => {
    const cancel = () => {
      if (--pending.readers === 0) {
        observation.pendingRanks = undefined;
        pending.controller.abort();
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    const finish = () => {
      signal.removeEventListener("abort", cancel);
      if (observation.pendingRanks === pending) observation.pendingRanks = undefined;
    };
    pending.result.then(
      projection => { finish(); resolve(projection); },
      error => { finish(); reject(error); },
    );
  });
}

function threadPositions(index: NavigationQueryIndex, lookups: IndexLookups) {
  return lookups.positions ??= new Map(index.threads.map((t, i) => [buildThreadIdentityKey(t.source, t.id), i]));
}

function authorizedPosition(index: NavigationQueryIndex, lookups: IndexLookups, { backend, threadId: key }: ThreadKey) {
  if (!isAppServerBackendKind(backend)) return unavailable();
  const position = threadPositions(index, lookups).get(buildThreadIdentityKey(backend, key)) ?? unavailable();
  const thread = index.threads[position];
  if (thread.source !== backend || thread.id !== key) return unavailable();
  return position;
}

function authorizedThread(owner: AuthorizedInventory, index: NavigationQueryIndex, key: ThreadKey) {
  return index.threads[authorizedPosition(index, observationFor(owner, index).lookups, key)];
}

function rootId(index: NavigationQueryIndex, lookups: IndexLookups, position: number) {
  if (!index.threads[position].parentThreadId) return index.threads[position].id;
  const roots = lookups.roots ??= new Map();
  const cached = roots.get(position);
  if (cached !== undefined) return cached;
  const path = new Set<number>();
  while (!roots.has(position) && !path.has(position)) {
    const thread = index.threads[position];
    if (!thread.parentThreadId) break;
    path.add(position);
    const parent = threadPositions(index, lookups).get(buildThreadIdentityKey(
      thread.parentThreadBackend ?? thread.source, thread.parentThreadId));
    if (parent === undefined) break;
    position = parent;
  }
  const root = roots.get(position) ?? index.threads[position].id;
  for (const child of path) roots.set(child, root);
  return root;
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
export function projectChildSummary(thread: NavigationThreadSummary) {
  const fields = navigationFields(thread, summaryFields, true);
  const summary = projectReply("thread.summary", selectedSummary, { title: thread.title, ...fields }).value;
  return { id: thread.id, source: thread.source, ...summary };
}

type WireRuntime = Infer<typeof wireCodexEnvironmentRuntime>;
// Every local field states whether it crosses. A new one fails typecheck
// until it is classified, and "wire" needs a registered key.
const CODEX_ENVIRONMENT_RUNTIME_POLICY = {
  environmentId: "wire", environmentName: "wire", executionTarget: "wire", selectedActionIdByEnvironmentId: "wire",
  cwd: "wire", setupStatus: "wire", setupCommand: "wire", setupOutput: "wire", setupExitCode: "wire",
  setupDurationMs: "wire", setupStartedAt: "wire", setupFinishedAt: "wire", setupFailureAcknowledgedAt: "wire",
  // Captured from the owner's shell and processes. Neither leaves the owner.
  shellEnvironment: "local", actionOutput: "local",
  actions: "wire", actionRuns: "wire", sourcePath: "wire", actionId: "wire", actionName: "wire", actionCommand: "wire",
  actionStatus: "wire", actionPid: "wire", actionStartedAt: "wire", actionExitedAt: "wire", actionExitCode: "wire",
  actionExitSignal: "wire", actionDurationMs: "wire",
} as const satisfies {
  [K in keyof Required<CodexThreadEnvironmentRuntime>]: K extends keyof WireRuntime ? "wire" : "local";
};

// Persisted overlays can also hold fields no current type declares, such as
// `setupEnabled`. Only a field the policy sends crosses.
export function projectCodexEnvironmentRuntimeForWire<T extends object>(value: T): WireRuntime {
  const projected: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined || !Object.hasOwn(CODEX_ENVIRONMENT_RUNTIME_POLICY, key)
      || CODEX_ENVIRONMENT_RUNTIME_POLICY[key as keyof typeof CODEX_ENVIRONMENT_RUNTIME_POLICY] !== "wire") continue;
    projected[key] = field;
  }
  return projected as WireRuntime;
}

type CreationTag = "thread.create" | "thread.fork" | "launchpad.materialize";
type CreationReply<K extends CreationTag> = Infer<(typeof commands)[K]["result"]>;
// Names the local fields a reply has no key for. Only an empty set compiles.
type Unregistered<Local, Wire> = Exclude<keyof Local, keyof Wire>;

/**
 * The reply to a command that created a thread. The thread already exists, so
 * a field added to the local response must fail typecheck here instead of
 * making the owner's reply unsendable.
 */
export function projectCreatedThread<K extends CreationTag, T extends { codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime }>(
  _tag: K, { codexEnvironmentRuntime, ...created }: T & Record<Unregistered<T, CreationReply<K>>, never>,
) {
  return {
    ...created,
    ...(codexEnvironmentRuntime && { codexEnvironmentRuntime: projectCodexEnvironmentRuntimeForWire(codexEnvironmentRuntime) }),
  } as unknown as CreationReply<K>;
}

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
      fields.set(key, projectCodexEnvironmentRuntimeForWire(thread.codexEnvironmentRuntime));
    } else if (key === "prs" && Array.isArray(value)) {
      fields.set(key, value.map(item => item && typeof item === "object" ? normalizeWirePullRequest(item as Record<string, unknown>) : item));
    } else fields.set(key, value);
  }
  if (!git) {
    for (const key of workspaceFields) fields.delete(key);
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

async function describeSelection(owner: AuthorizedInventory, request: DescribeRequest,
  snapshot: DescribeResult["snapshot"], signal: AbortSignal): Promise<DescribeResult> {
  const { backend, threadId } = request.thread;
  if (!owner.selected || !isAppServerBackendKind(backend)) return unavailable();
  const options = request.selection!;
  const git = owner.gitAllowed?.() ?? true;
  const service = owner.sidebar?.service ?? ownerNavigation;
  const context = owner.sidebar?.context ?? localSidebarContext("local");
  let error: ThreadTurnError | undefined;
  let pending = false;
  let response: NavigationSelectedDetailResponse;
  try {
    response = await service.selectedDetail({
      ...context, signal,
      current: () => {
        if (options.inspection) owner.authorizeNavigation?.();
        if (owner.authorizeDescription) owner.authorizeDescription();
        else owner.authorizeNavigation?.();
        owner.authorizeDetail?.();
        owner.authorizeSelection?.();
        return { detail: context.current().navigation, git: owner.gitAllowed?.() ?? true };
      },
    }, {
      ...options, ref: { backend, threadId }, protocol: 2, supportsPagedEnvironmentActionRuns: true,
      lookup: request.viewOnly ? "thread-link" : undefined,
    }, {
      active: async () => {
        const index = await owner.index(signal);
        const position = threadPositions(index, observationFor(owner, index).lookups).get(buildThreadIdentityKey(backend, threadId));
        if (position === undefined) return false;
        const thread = index.threads[position];
        if (thread.source !== backend || thread.id !== threadId) return unavailable();
        return true;
      },
      read: options.inspection ? async query => {
        const index = await owner.index(signal, undefined, true);
        const key = buildThreadIdentityKey(backend, threadId);
        const position = threadPositions(index, observationFor(owner, index).lookups).get(key);
        const row = position === undefined ? undefined : index.threads[position];
        const base = { protocol: 2 as const, ref: query.ref, revision: snapshot.seq.toString() };
        // A complete active inventory cannot prove absence from the archive.
        // A cold owner must not enumerate every thread for this point read.
        const registry = getDesktopBackendRegistry();
        const exact = row ? undefined : await registry.inspectOwnedThread({ backend, threadId }, git);
        signal.throwIfAborted();
        const inspected: NavigationThreadSummary | undefined = row ?? exact?.thread;
        if (!inspected) return { ...base, readiness: "ready", identity: "deleted" };
        if (inspected.federation || inspected.source !== backend || inspected.id !== threadId) return unavailable();
        pending = exact?.pending ?? index.inputRequestThreadKeys?.has(key) ?? false;
        error = await registry.readOwnedThreadError(inspected);
        // A Codex restore can leave archivedAt on an active display row.
        const archived = exact?.archived ?? (registry.getThreadInfo({ backend, threadId })?.archived === true);
        signal.throwIfAborted();
        const { id, source, title, titleSource, threadStatus, createdAt, updatedAt, archivedAt, agent, summary,
          projectKey, executionMode, model, reasoningEffort, serviceTier, fastMode, gitWorkingState, reactions,
          linkedDirectories, handoffOrigin, prs, messagingBindings } = inspected;
        return {
          ...base, readiness: "ready", identity: archived ? "archived" : "present",
          thread: { id, source, title, titleSource, threadStatus, createdAt, updatedAt, archivedAt: archived ? archivedAt : undefined, agent, summary,
            projectKey, executionMode, model, reasoningEffort, serviceTier, fastMode, gitWorkingState, reactions,
            linkedDirectories, handoffOrigin, prs, messagingBindings, inbox: { inInbox: false } },
        };
      } : owner.selected, peer: true, scopedRevision: true,
    });
  } catch (error) {
    if (options.inspection && error instanceof ThreadInspectionUnavailable) {
      throw Object.assign(error, { code: WireErrorCode.ERR_BACKEND_UNAVAILABLE });
    }
    if (error instanceof OwnerOperationError) return unavailable();
    throw error;
  }
  const { thread, identity, readiness, collections, collectionPage, unchanged } = response;
  if (git && owner.gitAllowed?.() === false) return unavailable();
  const projected = projectReply("thread.selection", selection, defined({
    inspection: options.inspection && thread ? {
      pending,
      lastError: error ? {
        turnId: error.turnId, message: boundedText(error.message, 4096), occurredAt: error.occurredAt,
        errorCode: error.errorCode, codexErrorInfo: error.codexErrorInfo, httpStatusCode: error.httpStatusCode,
      } : undefined,
    } : undefined,
    identity, readiness, unchanged, revision: response.revision,
    configuration: thread && navigationFields(thread, configurationFields, git),
    collections, collectionPage, workspaceDirectories: response.workspaceDirectories,
    workspaceDirectoriesIncomplete: response.workspaceDirectoriesIncomplete,
  })).value;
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
      const bytes = encodeCbor(encodeValue(detail, result));
      if (bytes.length <= 252 * 1024) {
        admittedDescriptions.set(result, bytes);
        return result;
      }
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
    ...(thread.title !== undefined && { selected: projectReply("thread.summary", selectedSummary, defined({
      title: thread.title, ...navigationFields(thread, summaryFields, git), linkedDirectories: selectedLinks,
      scheduledReturn: thread.scheduledReturn,
    })).value }),
    workspaceCount: git ? thread.linkedDirectories.length : 0,
    inline: [],
    manifest: new Map(),
  };
  if (workspaces.length) {
    const observation = observationFor(owner, index);
    const byPath = observation.lookups.byPath ??= new Map(index.directories.map(d => [d.path, d]));
    for (const link of workspaces) {
      const status = resolveDirectoryGitStatus(owner, observation, byPath.get(link.path));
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
    const queue = queueProjection(owner, thread, request.thread.threadId, true, snapshot.seq, signal, "manifest");
    header.manifest.set(Id.THREAD_QUEUE, { count: queue.length, rev: queue.revision });
  }
  const result = { thread: request.thread, header, snapshot };
  owner.authorizeDetail?.();
  if (encodeCbor(encodeValue(detail, result)).length > 240 * 1024) {
    throw Object.assign(new Error("Detail header exceeds frame budget"), { code: WireErrorCode.ERR_ITEM_TOO_LARGE });
  }
  return result;
}

// Name the contact who scheduled a message only to a viewer that can read it.
// A contact's source is for the machine that can verify it, never a viewer.
function scheduledOrigin(origin: AppServerThreadMessageOrigin, contacts: boolean) {
  const { causalMessagingSource: _source, causalMessagingAmbiguous: _ambiguous, fullAccessCleared, ...messageOrigin } = origin;
  if (origin.kind !== "messaging") return { messageOrigin };
  return contacts ? { messagingOrigin: defined({ messaging: origin.messaging, fullAccess: fullAccessCleared }) } : {};
}

export function scheduledRow(action: ScheduledThreadAction, contacts = false, nextSteps = false) {
  const { id, kind, status, scheduledFor, displayText, review, turn } = action;
  const { messageOrigin, ...settings } = turn ?? {};
  // Released viewers reject a review with a field they do not know.
  const {
    cyberAccessProgram: _access, requestedBy: _requestedBy, continuation, recoverOnCancel: _recover, continuationTooLong: _large, ...sharedReview
  } = review ?? {};
  const step = !nextSteps || continuation === undefined ? {}
    : reviewStepTooLong(continuation) ? { continuationTooLong: true as const } : { continuation };
  const target = review?.target;
  const projected = review
    ? { ...action, review: { ...sharedReview, ...step,
      target: target?.type === "commit" ? { ...target, title: target.title ?? undefined } : target } }
    : messageOrigin ? { ...action, turn: { ...settings, ...scheduledOrigin(messageOrigin, contacts) } } : action;
  return projectReply("schedule.row", collections[Id.SCHEDULED_ACTIONS].item, defined({
    id, kind, status, scheduledTime: BigInt(scheduledFor), displayText: displayText.slice(0, 512), action: projected,
  })).wire;
}

export function queueRow(entry: ThreadQueuedTurnSummary) {
  const { queueEntryId, origin, displayText, createdAt, position, paused, model, manualReleaseRequired, holdReason,
    pauseRevision, concurrencyWait, title } = entry;
  const options = projectReply("queue.options", queueOptions, defined({ model, manualReleaseRequired, holdReason, pauseRevision, concurrencyWait,
    title, explicitPause: paused === false ? true : undefined }));
  const fields = { queueEntryId, origin, displayText, createdAtMs: BigInt(createdAt), position, paused: !!paused };
  const digest = revision(encodeCbor(tuple(queueEntryId, origin, displayText, createdAt, position, !!paused, options.wire)));
  return { ...fields, options: options.value, revision: digest.subarray(0, 16) };
}

// The live index establishes current membership, not FIFO lifetime. Only
// handles live here. The process-wide projection LRU owns the row backing.
const queueHandles = new WeakMap<AuthorizedInventory, Map<string, { slot: symbol; generation?: symbol }>>();

function queueProjection(owner: AuthorizedInventory, thread: NavigationThreadSummary, threadId: string, summary: boolean,
  seq: bigint, signal: AbortSignal, read: "manifest" | "initial" | "cursor") {
  const service = owner.sidebar?.service ?? ownerNavigation;
  const context = owner.sidebar?.context ?? localSidebarContext("local");
  const ref = { backend: thread.source, threadId };
  const access = {
    ...context, signal,
    current: () => {
      owner.authorizeNavigation?.();
      owner.authorizeDetail?.();
      owner.authorizeSelection?.();
      return { detail: context.current().navigation, git: owner.gitAllowed?.() ?? true };
    },
  };
  const { git } = service.authorizeDetail(access);
  let handles = queueHandles.get(owner);
  if (!handles) queueHandles.set(owner, handles = new Map());
  const key = JSON.stringify([ref.backend, ref.threadId, summary, git]);
  const previous = handles.get(key);
  const generation = owner.queueGeneration?.(ref);
  if (read === "cursor") {
    const retained = previous && previous.generation === generation && readRetainedProjection(previous.slot);
    if (!retained) throw Object.assign(new Error("Queue snapshot expired"), { code: WireErrorCode.ERR_CURSOR_EXPIRED });
    return { ...retained, seq };
  }
  const result = service.queue(access, ref, {
    entries: () => owner.queue?.(thread) ?? thread.queuedTurns ?? [],
    mode: () => summary ? owner.queueMode?.(thread) : undefined,
  }, (entries, mode) => {
    const anchors = summary ? new Map<string, number>() : undefined;
    function* rows() {
      for (const entry of entries) {
        signal.throwIfAborted();
        if (anchors) {
          const row = queueRow(entry);
          anchors.set(row.queueEntryId, anchors.size);
          yield encodeValue(collections[Id.THREAD_QUEUE].item, row);
        } else {
          yield tuple(entry.queueEntryId, entry.origin, entry.displayText, entry.createdAt);
        }
      }
    }
    return projectCollection(rows(), seq, anchors, summary ? {
      scope: tuple(Id.THREAD_QUEUE, tuple(tuple(ref.threadId, ref.backend), "summary")),
      metadata: projectReply("queue.metadata", queueMetadata, defined(mode)).wire,
    } : undefined, "queue");
  });
  if (read !== "manifest" || previous && readRetainedProjection(previous.slot)) {
    const slot = previous?.slot ?? Symbol();
    // A delayed description can observe a new generation with an older sequence.
    // Advance the handle only if the matching rows won the same retention decision.
    if (retainProjection(slot, result)) {
      handles.set(key, { slot, generation });
      if (handles.size > 256) handles.delete(handles.keys().next().value!);
    }
  }
  return { ...result };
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
    return value;
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error;
  }
  throw Object.assign(new Error("Expected queue scope"), { code: WireErrorCode.ERR_INVALID_REQUEST });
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

async function selectList(owner: AuthorizedInventory, index: NavigationQueryIndex,
  selector: ReturnType<typeof listSelector> | undefined, scope: DetCbor, seq: bigint, signal: AbortSignal,
  continuation: boolean, service: OwnerNavigationService, context: SidebarContext, git: boolean) {
  const observation = observationFor(owner, index);
  const { lookups } = observation;
  const cache = observation.lenses ??= new Map();
  const lens = selector?.kind === "lens" ? selector : undefined;
  const threadsVersion = owner.threadsVersion?.();
  const v11Pr = threadsVersion === undefined || threadsVersion >= 11;
  const timers = threadsVersion === undefined || threadsVersion >= PWF3_SCHEDULED_RETURN_VERSION;
  const key = JSON.stringify([git, v11Pr, timers, lens ?? null]);
  const exact = selector?.kind === "exact" ? authorizedPosition(index, lookups, selector.selector) : undefined;
  const live = lens && owner.scopeKey && (lens.attentionView !== undefined
    || (observation.hasAttachments ??= index.threads.some(thread => !!thread.prs?.length)));
  function cached() {
    if (exact !== undefined || (live && !continuation)) return;
    const handle = cache.get(key);
    const result = handle && readRetainedProjection(handle);
    if (result) return { ...result, seq };
  }
  const prior = cached();
  if (prior) return prior;
  function retain(result: Projection) {
    if (result.backingBytes <= MAX_PWF3_PROJECTION_BYTES) {
      const slot = cache.get(key) ?? Symbol();
      retainProjection(slot, result);
      cache.set(key, slot);
      if (cache.size > 8) cache.delete(cache.keys().next().value!);
    }
    return result;
  }
  // The live store already supplies ranks for its own Attention view.
  const ranks = !lens?.attentionView && owner.attentionOrder
    ? await readRanks(owner, index, observation, signal) : undefined;
  service.authorize(context, git);
  const shared = cached();
  if (shared) return shared;
  function itemAt(position: number) {
    const thread = index.threads[position];
    const key = buildThreadIdentityKey(thread.source, thread.id);
    const pending = index.inputRequestThreadKeys?.has(key) || index.approvalRequestThreadKeys?.has(key)
      || index.userInputRequestThreadKeys?.has(key) || index.openQuestionThreadKeys?.has(key);
    const item = tuple(thread.id, thread.parentThreadId, rootId(index, lookups, position), thread.title,
      (thread.queueHeld ? 2 : 0) | Number(isNavigationThreadRunning(thread)), thread.source === "codex" ? 1 : thread.source === "claude" ? 2 : 3,
      ranks?.[position] ?? 0, thread.updatedAt ?? 0, git ? thread.primaryGitRepository : undefined, thread.linkedDirectories.length,
      Number(thread.inbox.inInbox), Number(!!pending), thread.prs?.length, thread.queuedTurns?.length ?? 0);
    const origin = owner.origin?.(thread.source, thread.id);
    if (origin) item.set(15, origin);
    item.set(17, thread.source);
    return item;
  }
  function inventoryItem(position: number) {
    const item = itemAt(position);
    item.set(16, revision(encodeCbor(item)).subarray(0, 16));
    return item;
  }
  if (exact !== undefined) {
    const thread = index.threads[exact];
    return projectCollection([inventoryItem(exact)], seq, new Map([[threadListAnchor(thread.source, thread.id), 0]]));
  }
  if (!lens) {
    return retain(projectCollection(index.threads.map((_, i) => inventoryItem(i)), seq,
      threadPositions(index, lookups), undefined, true));
  }
  const anchors = new Map<string, number>();
  function lookup(thread: NavigationRow) {
    return itemAt(authorizedPosition(index, lookups, { backend: thread.source, threadId: thread.id }));
  }
  const request = {
    protocol: 2, consumer: "main-sidebar", query: lens.query, backend: lens.backend, attentionView: lens.attentionView,
  } as const;
  const projected = await service.collection(context, request, index, live ? owner.scopeKey : undefined);
  signal.throwIfAborted();
  const { counts, coverage, collectionSize, attentionReactionFacets, lensReactionFacets } = projected;
  const metadata = projectReply("lens.metadata", lensMetadata, defined({ counts, coverage, collectionSize, attentionReactionFacets,
    lensReactionFacets })).wire;
  const entries = projected.entries.map(entry => ({ entry, item: lookup(entry.row) }));
  const attention = lens.query.lens === "attention";
  if (attention && !lens.attentionView) entries.sort((a, b) => Number(b.item.get(7)) - Number(a.item.get(7)));
  const rows = entries.map(({ entry, item }, i) => {
    const { row, placement, orderKey, siblingOrder } = entry;
    if (lens.attentionView) item.set(7, entry.attentionRank ?? 0);
    if (row.prCount !== undefined) item.set(13, row.prCount);
    else if (live) item.delete(13);
    anchors.set(threadListAnchor(row.source, row.id), i);
    item.set(18, withPullRequestThreadsVersion(threadsVersion, () => projectReply("navigation.entry", desktopEntry, defined({
      fields: navigationFields(row, entryFields, git), orderKey, siblingOrder,
      attentionRank: attention ? Number(item.get(7)) : undefined,
      ...(placement.kind === "child" ? { parent: placement.parent } : { directoryAncestors: placement.directoryAncestors }),
    })).wire));
    item.set(16, revision(encodeCbor(item)).subarray(0, 16));
    return item;
  });
  return retain(projectCollection(rows, seq, anchors, { scope: tuple(Id.THREAD_LIST, scope), metadata }, true));
}

// Continuations use the same bounded projection pool as thread details.
// The inventory object belongs to one authenticated projection.
const todoScopes = new WeakMap<AuthorizedInventory, Map<string, symbol>>();

async function todoInventory(owner: AuthorizedInventory, request: CollectionRead, seq: bigint, signal: AbortSignal) {
  if (!owner.todoInventory || !owner.authorizeTodoInventory) return unavailable();
  owner.authorizeTodoInventory();
  const scope = decodeValue(collections[Id.THREAD_TODOS].scope, request.scope_params);
  if (scope.kind === "thread" || scope.kind === "feed" && scope.feedId !== "all") return unavailable();
  const key = scope.kind === "feed" ? "all" : "project:" + scope.projectKey;
  const slots = todoScopes.get(owner) ?? new Map<string, symbol>();
  if (request.cursor) {
    const slot = slots.get(key);
    const page = slot && readRetainedProjection(slot);
    if (!page) throw Object.assign(new Error("To-do page expired"), { code: WireErrorCode.ERR_CURSOR_EXPIRED });
    return { ...page, seq };
  }
  const cards = await owner.todoInventory();
  signal.throwIfAborted();
  owner.authorizeTodoInventory();
  const rows = new BoundedRows();
  for (const card of cards) {
    if (scope.kind === "project" && threadTodoActionProject(card)?.key !== scope.projectKey) continue;
    rows.add(tuple(card.id, card.title, card.status, tuple(card.threadId, card.backend)));
  }
  const projection = projectCollection(rows.values, seq);
  const slot = slots.get(key) ?? Symbol();
  if (retainProjection(slot, projection)) {
    if (slots.size >= 64 && !slots.has(key)) slots.delete(slots.keys().next().value!);
    slots.set(key, slot);
    todoScopes.set(owner, slots);
  }
  return { ...projection };
}

export async function ownerProjection(owner: AuthorizedInventory, request: CollectionRead, seq: bigint, signal: AbortSignal) {
  const { collection_id: id, scope_params: raw } = request;
  signal.throwIfAborted();
  const scope = id === Id.THREAD_TODOS && raw instanceof Map && raw.get(1) === "thread" && raw.get(2) instanceof Map
    ? raw.get(2)! : raw;
  if (id === Id.THREAD_LIST && scope instanceof Map && scope.has(4)
    && (scope.get(1) === "project" || scope.get(1) === "archive")) {
    const query = decodeValue(collections[Id.THREAD_LIST].scope, scope);
    owner.authorizeNavigation?.();
    if (query.kind === "project" && query.projectPicker && owner.picker) {
      const { directories, ...metadata } = await owner.picker(query.projectPicker, signal);
      signal.throwIfAborted();
      owner.authorizeNavigation?.();
      const rows = directories.map(({ threadKeys: _keys, ...item }) => projectReply("picker.project", pickerProject, defined(item)).wire);
      return projectCollection(rows, seq, undefined, { scope, metadata: projectReply("picker.metadata", pickerMetadata, defined(metadata)).wire });
    }
    if (query.kind === "archive" && query.archiveLookup && owner.archived) {
      const backend = query.selector[0]?.backend;
      if (!isAppServerBackendKind(backend) || query.selector.some(key => key.backend !== backend)) return unavailable();
      const threadIds = query.selector.map(key => key.threadId);
      const { threads, parentLinks } = await owner.archived({ backend, threadIds, ...query.archiveLookup }, signal);
      signal.throwIfAborted();
      owner.authorizeNavigation?.();
      const rows = threads.map(item => projectReply("archive.thread", archivedThread, defined(item)).wire);
      return projectCollection(rows, seq, undefined, { scope, metadata: projectReply("archive.metadata", archiveMetadata, defined({ parentLinks })).wire });
    }
    return unavailable();
  }
  const selector = id === Id.THREAD_LIST && scope !== null ? listSelector(scope) : undefined;
  if (!selector && unsupportedInventoryScope(request)) return unavailable();
  if (id === Id.THREAD_TODOS && raw === scope && scope instanceof Map && (scope.get(1) === "feed" || scope.get(1) === "project")) {
    return todoInventory(owner, request, seq, signal);
  }
  if (id === Id.PEER_DIRECTORY) return projectCollection(owner.peers().map(peerRow), seq);
  if (id === Id.THREAD_DEPENDENCIES && scope instanceof Map && scope.get(1) === "feed") {
    const query = decodeValue(collections[Id.THREAD_DEPENDENCIES].scope, scope);
    if (!owner.waitRegistrations || query.kind !== "feed" || query.feedId !== "registrations" || !query.dependencySelection) {
      return unavailable();
    }
    owner.authorizeDetail?.();
    const { dependencies, ...metadata } = await owner.waitRegistrations(query.dependencySelection, signal);
    signal.throwIfAborted();
    owner.authorizeDetail?.();
    function* rows() {
      for (const item of dependencies) yield projectReply("dependency.row", dependency, defined(item)).wire;
    }
    return projectCollection(rows(), seq, undefined, { scope, metadata: projectReply("dependency.metadata", dependencyMetadata, defined(metadata)).wire });
  }
  if (id === Id.SCHEDULED_ACTIONS && scope instanceof Map && scope.get(1) === "project") {
    const schema = collections[Id.SCHEDULED_ACTIONS];
    const query = decodeValue(schema.scope, scope);
    if (!owner.schedules || query.kind !== "project" || query.projectKey !== "scheduler" || !query.scheduleSelection) {
      return unavailable();
    }
    owner.authorizeDetail?.();
    const { contacts, nextSteps, ...selection } = query.scheduleSelection;
    const { actions, ...metadata } = await owner.schedules(selection, signal);
    signal.throwIfAborted();
    owner.authorizeDetail?.();
    function* rows() {
      for (const action of actions) yield scheduledRow(action, contacts, nextSteps);
    }
    return projectCollection(rows(), seq, undefined, { scope, metadata: projectReply("schedule.metadata", scheduleMetadata, defined(metadata)).wire });
  }
  const service = owner.sidebar?.service ?? ownerNavigation;
  const context = owner.sidebar ? { ...owner.sidebar.context, signal } : {
    ...localSidebarContext("local", signal),
    current: () => {
      owner.authorizeNavigation?.();
      return { navigation: true, git: owner.gitAllowed?.() ?? true };
    },
  };
  const index = await owner.index(signal, selector?.kind === "lens" ? selector.backend : undefined);
  signal.throwIfAborted();
  const { directories } = index;
  if (id === Id.THREAD_LIST) {
    try {
      const { git } = service.authorize(context);
      const projection = await selectList(owner, index, selector, scope, seq, signal, !!request.cursor, service, context, git);
      service.authorize(context, git);
      return projection;
    } catch (error) {
      if (error instanceof OwnerOperationError) return unavailable();
      throw error;
    }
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
  const selection = id === Id.THREAD_QUEUE && typeof scope.get(1) !== "string" ? queueThread(scope) : undefined;
  const summary = selection?.thread;
  const key = summary?.threadId ?? scope.get(1);
  if (id === Id.WORKSPACE_BRANCHES || id === Id.WORKSPACE_COMMITS) {
    if (scope.size !== 1) return unavailable();
    return gitProjection(owner, index, key, id, seq);
  }
  if (!selection && scope.size !== 2) return unavailable();
  const backend = summary?.backend ?? scope.get(2);
  if (typeof backend !== "string" || !isAppServerBackendKind(backend) || typeof key !== "string") return unavailable();
  const observation = observationFor(owner, index);
  const thread = authorizedThread(owner, index, { backend, threadId: key });
  // Todos and dependencies can advance independently of the index. Start a
  // fresh observation on every initial read. Continuations use its snapshot;
  // the service authenticates the cursor against its revision before paging.
  const retained = detailCollections[id as keyof typeof detailCollections];
  if (id === Id.THREAD_QUEUE) {
    if (selection?.kind === "entry") {
      owner.authorizeDetail?.();
      owner.authorizeSelection?.();
      const { queueEntryId, inspect } = selection;
      let entry: ThreadQueuedTurnSummary | undefined;
      for (const candidate of owner.queue?.(thread) ?? thread.queuedTurns ?? []) {
        if (candidate.queueEntryId !== queueEntryId) continue;
        entry = candidate;
        break;
      }
      if (!entry || !owner.readQueuedTurn) return unavailable();
      const forEdit = inspect?.forEdit ?? false;
      const data = await owner.readQueuedTurn({ backend, threadId: key, queueEntryId, forEdit }, forEdit);
      signal.throwIfAborted();
      owner.authorizeDetail?.();
      owner.authorizeSelection?.();
      if (data.queueEntryId !== queueEntryId) return unavailable();
      const { queueEntryId: entryId, origin, displayText, createdAtMs, position, paused, revision } = queueRow(entry);
      const parts = data.input.map(item => {
        if (item.type === "localFile" || item.type === "localImage") return unavailable();
        if (item.type !== "file") return item;
        const { data, ...fields } = item;
        if (data.length > 43692) throw Object.assign(new Error("Queue file exceeds page"), { code: WireErrorCode.ERR_ITEM_TOO_LARGE });
        const content = Buffer.from(data, "base64");
        if (content.length > 32768) throw Object.assign(new Error("Queue file exceeds page"), { code: WireErrorCode.ERR_ITEM_TOO_LARGE });
        if (content.toString("base64") !== data) return unavailable();
        return { ...fields, content };
      });
      const { contentHash, imageParts, messageOrigin } = data;
      const provenance = messageOrigin && {
        kind: messageOrigin.kind, sourceThread: messageOrigin.sourceThread, threadTodo: messageOrigin.threadTodo,
        dependencyId: messageOrigin.dependencyId, operatorApproved: messageOrigin.operatorApproved,
      };
      const input = inspect ? "" : parts.map(item => item.type === "text" ? item.text : "").join("");
      if (!inspect && parts.some(item => item.type !== "text")) return unavailable();
      const value = defined({ queueEntryId: entryId, origin, displayText, createdAtMs, position, paused, revision,
        input, resources: [],
        inspection: inspect && { contentHash, parts, imageParts, messageOrigin: provenance } });
      return projectCollection([projectReply("queue.row", collections[Id.THREAD_QUEUE].item, value).wire], seq);
    }
    return queueProjection(owner, thread, key, !!summary, seq, signal, request.cursor ? "cursor" : "initial");
  }
  const external = id === Id.THREAD_TODOS || id === Id.THREAD_DEPENDENCIES || id === Id.SCHEDULED_ACTIONS
    || retained !== undefined && owner.detailPage !== undefined;
  if (external) {
    let keys = observation.externalKeys.get(thread);
    if (!keys) {
      keys = new Map();
      observation.externalKeys.set(thread, keys);
    }
    const cacheKey = keys.get(id) ?? Symbol();
    keys.set(id, cacheKey);
    if (request.cursor) {
      const snapshot = readRetainedProjection(cacheKey);
      if (!snapshot) throw Object.assign(new Error("Collection snapshot expired"), { code: WireErrorCode.ERR_CURSOR_EXPIRED });
      return { ...snapshot, seq };
    }
    const snapshot = retained && owner.detailPage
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
        const git = resolveDirectoryGitStatus(owner, observation, directory) ?? {};
        return projectWorkspaceGitSummary(git, { dirId: directory?.key ?? link.id, path: link.path,
          gitFlags: 0, gitRev: revision(Buffer.from(JSON.stringify(git))).subarray(0, 16) });
      }), seq);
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
    directoryAncestors?: import("@pwragent/shared/contracts/navigation").NavigationIdentity[];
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
    navigation: decodeValue(desktopEntry, projectReply("navigation.entry", desktopEntry, navigation).wire),
  };
  return base;
}
