import { OwnerDirectory } from "./owner-directory";
import { OwnerHistoryTail, type TailProvider } from "./history-tail";
import { OwnerTailIndex } from "./history-tail-index";
import { OwnerTranscripts, type TranscriptSource } from "./owner-transcripts";
import type { NavigationQueueProjection, ThreadQueuedTurnSummary, NavigationQueryPage, NavigationQueryRequest, NavigationSelectedDetailRequest, NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import { projectNavigationQuery, type NavigationQueryIndex, type NavigationQueryMaterialization } from "./navigation-query-projection";
import type { AppServerReadThreadRequest, AppServerReadThreadResponse, RenameThreadRequest, RenameThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { durableFederationCallerScope, DurableTurnRequestError, type SubmitDurableTurnRequest, type GetDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import type { DurableTurnRequestService } from "./durable-turn-request-service";
import type { ThreadAuthority } from "./thread-origin";

type Thread = Pick<RenameThreadRequest, "backend" | "threadId">;
export type RenameThread = Omit<RenameThreadRequest, "federationTarget">;

// Constructed by the authenticated ingress, never deserialized from input.
// A route names the originating principal first and the receiving hop last.
export interface OwnerContext {
  readonly owner: string;
  readonly principal: string;
  readonly delegatedNamespace?: string;
  readonly route: readonly string[];
  /** Wall-clock deadline from a local caller or a legacy peer's envelope. */
  readonly deadlineAt?: number;
  /** PWF3 deadline on the performance.now() clock, which wall-clock changes do not move. */
  readonly monotonicDeadline?: number;
  readonly signal?: AbortSignal;
}

function expired({ deadlineAt, monotonicDeadline }: OwnerContext) {
  return (deadlineAt !== undefined && deadlineAt <= Date.now())
    || (monotonicDeadline !== undefined && monotonicDeadline <= performance.now());
}

export interface OwnerOperationContext extends OwnerContext {
  readonly grants: { readonly renameThread: boolean };
  readonly threads: ThreadAuthority;
  readonly origin: (thread: Thread) => string | undefined;
}

export class OwnerOperationError extends Error {
  constructor(readonly reason: "denied" | "origin" | "deadline", message: string) {
    super(message);
  }
}

export interface OwnerThreadService {
  // Receipt reads and retries need the same authorization without an effect.
  authorizeRename(context: OwnerOperationContext, target: Thread): void;
  rename(context: OwnerOperationContext, request: RenameThread): Promise<RenameThreadResponse>;
}

export interface SidebarContext extends OwnerContext {
  // Re-evaluate against the authenticated connection, including the hop.
  readonly current: () => { navigation: boolean; git: boolean };
}

export interface DetailContext extends OwnerContext {
  readonly current: () => { detail: boolean; git: boolean };
}

export interface QueueSource {
  entries(ref: Thread): Iterable<ThreadQueuedTurnSummary>;
  mode(ref: Thread): { mode?: NavigationQueueProjection["queuedExecutionMode"]; nativeMode?: string } | undefined;
}

export type DetailOptions = {
  signal?: AbortSignal;
  includePendingWakes?: boolean;
  inlineEnvironmentActionRuns?: boolean;
};

export interface DetailSource {
  read(request: NavigationSelectedDetailRequest, options: DetailOptions): Promise<NavigationSelectedDetailResponse>;
  active?(): Promise<boolean>;
  peer?: boolean;
  legacyViewer?: boolean;
  scopedRevision?: boolean;
}

export const workspaceFields = [
  "gitBranch", "gitOriginUrl", "observedGitBranch", "primaryGitRepository", "checkoutProject",
  "handoffOrigin", "activePrWatches", "prCiWatches", "prAutoDispatchPending",
  "workspaceMissing", "workspaceHibernated", "workspaceHandoff", "codexEnvironmentRuntime", "codexEnvironmentOptions",
  "projectKey", "stackLeadPrKey", "gitWorkingState", "gitWorkingStateFetchedAt", "homeProject", "prs",
] as const;

const workspaceCollections = new Set(["prs", "stackLayers", "workspaceDirectories",
  "retainedBranchDriftPairs", "worktreeSnapshots", "environmentActionRuns"]);

function withoutWorkspace(result: NavigationSelectedDetailResponse, includeDirectories?: boolean) {
  const thread = result.thread && { ...result.thread, linkedDirectories: [] };
  if (thread) for (const key of workspaceFields) Reflect.deleteProperty(thread, key);
  return {
    ...result, thread,
    collections: result.collections?.filter(item => !workspaceCollections.has(item.name)),
    workspaceDirectories: includeDirectories && thread ? [] : undefined,
    workspaceDirectoriesIncomplete: undefined,
  };
}

export interface SidebarSource {
  scopeKey: string;
  loadIndex(): Promise<NavigationQueryIndex>;
}

type ReadPage = (context: SidebarContext, request: NavigationQueryRequest, source: SidebarSource) => Promise<NavigationQueryPage>;

export class OwnerNavigationService {
  constructor(private readonly readPage: ReadPage) {}

  authorize(context: SidebarContext, git = false) {
    context.signal?.throwIfAborted();
    if (expired(context)) {
      throw new OwnerOperationError("deadline", "Sidebar deadline expired");
    }
    const grants = context.current();
    if (!context.owner || !context.principal || context.route[0] !== context.principal
      || !grants.navigation || (git && !grants.git)) {
      throw new OwnerOperationError("denied", "Sidebar is not permitted");
    }
    return grants;
  }

  authorizeDetail(context: DetailContext, git = false) {
    context.signal?.throwIfAborted();
    if (expired(context)) {
      throw new OwnerOperationError("deadline", "Selected detail deadline expired");
    }
    const grants = context.current();
    if (!context.owner || !context.principal || context.route[0] !== context.principal
      || !grants.detail || (git && !grants.git)) {
      throw new OwnerOperationError("denied", "Selected detail is not permitted");
    }
    return grants;
  }

  // Capture one synchronous FIFO and its dispatch mode. The projection owns
  // paging and byte admission, never a second observation of the registry.
  queue<T>(context: DetailContext, thread: Thread, source: QueueSource,
    project: (entries: Iterable<ThreadQueuedTurnSummary>,
      mode: Pick<NavigationQueueProjection, "queuedExecutionMode" | "queuedNativeMode">) => T): T {
    this.authorizeDetail(context);
    const ref = { backend: thread.backend, threadId: thread.threadId };
    const mode = source.mode(ref);
    const result = project(source.entries(ref), {
      ...(mode?.mode && { queuedExecutionMode: mode.mode }),
      ...(mode?.nativeMode !== undefined && { queuedNativeMode: mode.nativeMode }),
    });
    this.authorizeDetail(context);
    return result;
  }

  async selectedDetail(context: DetailContext, request: NavigationSelectedDetailRequest,
    source: DetailSource): Promise<NavigationSelectedDetailResponse> {
    const { git } = this.authorizeDetail(context, request.probeWorkingStates
      || !!request.collection && workspaceCollections.has(request.collection.name));
    // Scope revision acknowledgments so an unprivileged read cannot keep a
    // previously visible workspace. Preserve unprefixed legacy revisions.
    const prefix = !git ? "thread." : source.scopedRevision ? "git." : "";
    // An absent active identity can still be an archived link. Decide before
    // loading any facts. A denied lookup is never a signal to try again.
    const archivedOnly = request.lookup !== "thread-link" && source.active && !await source.active();
    if (archivedOnly && (request.collection || request.probeWorkingStates)) {
      throw new OwnerOperationError("denied", "Inactive thread");
    }
    this.authorizeDetail(context, git);
    const result = await source.read({
      ...request, lookup: archivedOnly ? "thread-link" : request.lookup,
      knownRevision: request.knownRevision?.startsWith(prefix) ? request.knownRevision.slice(prefix.length) : undefined,
      includeWorkspaceConfiguration: git && request.includeWorkspaceConfiguration,
    }, {
      signal: context.signal, includePendingWakes: source.peer,
      inlineEnvironmentActionRuns: !!source.legacyViewer && request.supportsPagedEnvironmentActionRuns !== true,
    });
    this.authorizeDetail(context, git);
    const { backend, threadId } = request.ref;
    if (archivedOnly && result.identity !== "archived" || result.ref.backend !== backend || result.ref.threadId !== threadId
      || result.thread && (result.thread.id !== threadId || result.thread.source !== backend)) {
      throw new OwnerOperationError("denied", "Unavailable selected identity");
    }
    const visible = git ? result : withoutWorkspace(result, request.includeWorkspaceConfiguration);
    if (!prefix && !archivedOnly) return visible;
    return {
      ...visible, lookup: archivedOnly ? undefined : visible.lookup,
      revision: visible.collectionPage ? visible.revision : prefix + visible.revision,
    };
  }

  async sidebar(context: SidebarContext, request: NavigationQueryRequest, source: SidebarSource) {
    this.authorize(context);
    if (request.inventory === "viewer" && context.principal !== context.owner) {
      throw new OwnerOperationError("denied", "Viewer inventory is local");
    }
    const page = await this.readPage(context, request, source);
    this.authorize(context);
    return page;
  }

  // Materialize one observation for codecs that own their page boundaries.
  // Only live ranks and PR overlays need the store's view lifetime.
  async collection(context: SidebarContext, request: NavigationQueryRequest, index: NavigationQueryIndex,
    liveScope?: string): Promise<NavigationQueryMaterialization> {
    this.authorize(context);
    if (!liveScope) return projectNavigationQuery({ index, request });
    const source = { scopeKey: liveScope, loadIndex: async () => index };
    const first = await this.sidebar(context, request, source);
    const entries = [...first.entries];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await this.sidebar(context, { ...request, cursor }, source);
      entries.push(...page.entries);
      cursor = page.nextCursor;
    }
    return { ...first, directories: first.directories ?? [], entries };
  }
}

export interface TurnContext extends OwnerContext {
  current(): { control: boolean; durable: boolean; attachments: boolean } | undefined;
  allows(target: Thread): boolean;
}

export function assertPortableTurnInput(input: SubmitDurableTurnRequest["request"]["input"]) {
  if (!Array.isArray(input)) throw new DurableTurnRequestError("request_invalid");
  for (const item of input) {
    if (!item || typeof item !== "object" || item.type === "localImage" || item.type === "localFile"
      || (item.type as string) === "federationBlob") throw new DurableTurnRequestError("request_invalid");
    if (item.type === "image") {
      let protocol: string;
      try { protocol = new URL(item.url).protocol; }
      catch { throw new DurableTurnRequestError("request_invalid"); }
      if (protocol === "file:") throw new DurableTurnRequestError("request_invalid");
    }
  }
}

export class OwnerTurns {
  authorize(context: TurnContext, target: Thread, durable = false, attachments = false) {
    context.signal?.throwIfAborted();
    if (expired(context)) {
      throw new OwnerOperationError("deadline", "Turn deadline expired");
    }
    const access = context.current();
    if (!context.owner || !context.principal || context.route[0] !== context.principal || !access?.control
      || (durable && !access.durable) || (attachments && !access.attachments)) {
      throw new OwnerOperationError("denied", "Turn is not permitted");
    }
    if (!context.allows(target)) throw new OwnerOperationError("origin", "Thread origin mismatch");
  }

  start<T>(context: TurnContext, target: Thread, submit: () => Promise<T>) {
    this.authorize(context, target);
    return submit();
  }

  async submit(context: TurnContext, inbox: DurableTurnRequestService, submission: SubmitDurableTurnRequest,
    nativePayloadHash?: string, requireAttachments = false) {
    if (!submission?.request) throw new DurableTurnRequestError("request_invalid");
    const check = (attached = false) => this.authorize(context, submission.request, true, requireAttachments || attached);
    check();
    if (context.principal !== context.owner) assertPortableTurnInput(submission.request?.input);
    const scope = durableFederationCallerScope(context.principal, context.delegatedNamespace);
    const result = await inbox.submit(scope, submission, nativePayloadHash, { check, requireAttachments });
    check(result.requiresBlobGrant);
    return result;
  }

  async get(context: TurnContext, inbox: DurableTurnRequestService, request: GetDurableTurnRequest) {
    const check = (attached = false) => this.authorize(context, request, true, attached);
    check();
    const result = await inbox.get(durableFederationCallerScope(context.principal, context.delegatedNamespace), request, check);
    check(result?.requiresBlobGrant);
    return result;
  }
}

export interface HistorySource extends Partial<TailProvider> {
  readThread(request: AppServerReadThreadRequest & { preserveAutomaticArchive?: true }): Promise<AppServerReadThreadResponse>;
}

// Display reads retain the caller's enrichment policy. Snapshot reads are
// observations, including every provider continuation during a capture.
export class OwnerHistory {
  readonly tail: OwnerHistoryTail;
  readonly windows: OwnerTailIndex;

  constructor(private readonly source: HistorySource) {
    this.tail = new OwnerHistoryTail(source);
    this.windows = new OwnerTailIndex(this.tail);
  }

  readThread(request: AppServerReadThreadRequest) {
    const { backend = "codex", federationTarget: _target, ...fields } = request;
    return this.source.readThread({ ...fields, backend });
  }

  snapshot(request: Pick<AppServerReadThreadRequest, "backend" | "threadId" | "limit" | "before">) {
    return this.source.readThread({
      ...request, includeTurns: true, includeAccounting: false, viewOnly: true,
      preserveAutomaticArchive: true, countsAsActivity: false,
    });
  }
}

export interface OwnerCapabilitiesHost {
  readonly history: OwnerHistory;
  readonly directory: OwnerDirectory;
  readonly transcripts: OwnerTranscripts;
  readonly turns: OwnerTurns;
  readonly navigation: OwnerNavigationService;
  readonly threads: OwnerThreadService;
}

interface ThreadCommandPort {
  renameThread(request: RenameThread): Promise<RenameThreadResponse>;
}

export function createOwnerCapabilitiesHost(port: ThreadCommandPort & Partial<TranscriptSource>,
  navigation: OwnerNavigationService, history: OwnerHistory): OwnerCapabilitiesHost {
  return {
    navigation,
    history,
    directory: new OwnerDirectory(),
    transcripts: new OwnerTranscripts(port.onEvent ? { onEvent: listener => port.onEvent!(listener) } : undefined),
    ...createOwnerThreadCommands(port),
  };
}

// Standalone bridge hosts can bind the same commands without loading desktop navigation.
export function createOwnerThreadCommands(port: ThreadCommandPort): Pick<OwnerCapabilitiesHost, "threads" | "turns"> {
  function authorizeRename(context: OwnerOperationContext, target: Thread) {
    context.signal?.throwIfAborted();
    if (expired(context)) {
      throw new OwnerOperationError("deadline", "Rename deadline expired");
    }
    if (!context.owner || !context.principal || context.route[0] !== context.principal || !context.grants.renameThread) {
      throw new OwnerOperationError("denied", "Rename is not permitted");
    }
    if (!context.threads.allows(() => [context.origin(target)])) {
      throw new OwnerOperationError("origin", "Thread origin mismatch");
    }
  }

  return {
    turns: new OwnerTurns(),
    threads: {
      authorizeRename,
      async rename(context, { backend = "codex", threadId, name, expectedName }) {
        authorizeRename(context, { backend, threadId });
        // The owner's naming lifecycle serializes the compare-and-set, provider
        // write, metadata and notification. Once admitted it owns completion.
        return port.renameThread({
          backend, threadId, name, ...(expectedName !== undefined && { expectedName }),
        });
      },
    },
  };
}
