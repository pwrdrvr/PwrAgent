import { createHash } from "node:crypto";
import { Pwf3CollectionId as Id, Pwf3FrameType, WireErrorCode as E, wireRetryable, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import type { DurableTurnPayload, DurableTurnReceipt, SubmitDurableTurnRequest, GetDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import { connectOrigin, hostId } from "@pwragent/federation/connect";
import { formatDirectoryDisplayLabel, SCRATCH_WORKSPACE_LABEL } from "@pwragent/shared/directory-navigation";
import { isAppServerBackendKind, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind, AppServerReadThreadRequest, AppServerThreadReplay, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import {
  forgeMergeMethods,
  settleMergeMethod,
  threadTodoCiDeploymentReviewRequest,
  threadTodoSeenExecutionMode,
  threadTodoSeenNativeAccessMode,
  type ThreadTodo,
  type ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import { boundedText, inventoryScope, project, threadRow } from "./connect-inventory";
import { CborSizeError, encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { encodeWireError } from "@pwragent/federation/pwf3/codec";
import { CollectionRpc } from "@pwragent/federation/pwf3-navigation/rpc";
import { ConnectDashboard, type DashboardGateway } from "./connect-dashboard";
import { DashboardStreams } from "./connect-dashboard-streams";
import { ConnectFeed } from "./connect-feed";
import { body, record, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Options, type Session } from "@pwragent/federation/pwf3-transport/session";
import { findLocalNavigationThread, type NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import type { CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { prSummariesEqual } from "../app-server/thread-pull-request-summaries";
import { createCollectionService, MAX_PWF3_PROJECTION_BYTES, projectCollection } from "../app-server/pwf3-collection-service";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";

// The phone has no general-purpose owner projection. Bind only the snapshot
// from the local inventory that this request was authorized to see.
const deniedSources = {} as CollectionSources;
for (const id of Object.values(Id)) {
  deniedSources[id] = () => {
    throw Object.assign(new Error("Collection unavailable"), { code: E.ERR_SCOPE_DENIED });
  };
}

type Observation = { pr: PrSummary; fetchedAt: number };

export interface ConnectBackendChoice {
  id: AppServerBackendKind;
  label: string;
  defaultModel?: string;
}

export interface ConnectTodoStartedThread {
  backend: string;
  threadId: string;
  instanceId?: string;
  instanceLabel?: string;
  setupFailure?: string;
}

export interface ConnectTodoPort {
  list(thread?: { backend: AppServerBackendKind; threadId: string }): Promise<readonly ThreadTodo[]> | readonly ThreadTodo[];
  isRunning?(id: string): boolean;
  defaultMergeMethod?(): ThreadTodoMergeMethod;
  projectMergeMethod?(projectKey: string): ThreadTodoMergeMethod | undefined;
  runAction(request: {
    id: string;
    backend: AppServerBackendKind;
    threadId: string;
    revision: number;
    actionId: string;
    start?: {
      model: string;
      promptHash: Uint8Array;
      executionMode: "inherit" | "default" | "auto" | "full-access";
      nativeAccessMode?: string;
    };
  }): Promise<{ updatedAt: number; startedThread?: ConnectTodoStartedThread; result?: string }>;
  resolve(request: {
    id: string;
    backend: AppServerBackendKind;
    threadId: string;
    revision: number;
    status: "done" | "dismissed";
  }): Promise<{ updatedAt: number }>;
  check(request: {
    id: string;
    stepId: string;
    backend: AppServerBackendKind;
    threadId: string;
    revision: number;
    checked: boolean;
  }): Promise<{ updatedAt: number }>;
  approveCi(request: {
    id: string;
    backend: AppServerBackendKind;
    threadId: string;
    revision: number;
    url: string;
  }): Promise<{ updatedAt: number; result?: string }>;
}

interface Owner {
  canonicalReview(pr: PrSummary, signal: AbortSignal): Promise<PrSummary | undefined>;
  verify?(thread: NavigationThreadSummary, pr: PrSummary, signal: AbortSignal): Promise<Observation | undefined>;
  ownerName?(): string;
  gateway?: DashboardGateway;
  replies?: {
    ownerId(): string;
    submit(scope: string, submission: SubmitDurableTurnRequest, digest: string): Promise<DurableTurnReceipt>;
    get(scope: string, lookup: GetDurableTurnRequest): Promise<DurableTurnReceipt | null>;
  };
  backends?(): Promise<readonly ConnectBackendChoice[]> | readonly ConnectBackendChoice[];
  createThread?(request: {
    backend: AppServerBackendKind;
    projectKey?: string;
    cwd?: string;
    model?: string;
    title?: string;
  }): Promise<{ backend: AppServerBackendKind; threadId: string; executionMode: ThreadExecutionMode }>;
  todos?: ConnectTodoPort;
  index(signal: AbortSignal): Promise<Inventory>;
  read(request: AppServerReadThreadRequest & { preserveAutomaticArchive: true }): Promise<{ replay?: AppServerThreadReplay }>;
}

type CachedCommand = {
  hash: Buffer;
  snapshot: Map<number, DetCbor>;
};

const TODO_PRIORITY: Record<string, number> = {
  start_review: 1,
  merge_pull_request: 2,
  approve_ci: 3,
  start_thread: 4,
  send_message: 5,
  mark_dependency_done: 6,
  add_forge_hands_off_rule: 7,
};

function sameReview(left: PrSummary, right: PrSummary) {
  return left.url === right.url && left.provider === right.provider && left.org === right.org
    && left.repo === right.repo && left.number === right.number;
}

function sameStatus(left: PrSummary, right: PrSummary) {
  return left.baseSha === right.baseSha && prSummariesEqual([left], [right]);
}

function attachment(thread: NavigationThreadSummary, key: ReturnType<typeof record>) {
  return thread.prs?.slice(0, 8).find(pr => pr.provider === key.get(1) && pr.org === key.get(2)
    && pr.repo === key.get(3) && pr.number === key.get(4));
}

export function opaqueConnectProjectKey(dirKey: string): string {
  return "proj:" + createHash("sha256").update(dirKey, "utf8").digest("base64url").slice(0, 22);
}

function approvableCiEntries(todo: ThreadTodo) {
  return (todo.ciApprovals ?? [])
    .filter(entry =>
      entry.environments.length > 0
      && Buffer.byteLength(entry.url, "utf8") <= 512
      && Boolean(threadTodoCiDeploymentReviewRequest(todo, entry)))
    .slice(0, 8);
}

function connectTodoActionType(todo: ThreadTodo): string | undefined {
  if (todo.action) return todo.action.type;
  if (approvableCiEntries(todo).length) return "approve_ci";
  return undefined;
}

function mergeLabel(method: ThreadTodoMergeMethod) {
  return method === "squash" ? "Squash & merge" : method === "rebase" ? "Rebase & merge" : "Merge PR";
}

function formatTodoAction(todo: ThreadTodo, todos: ConnectTodoPort) {
  const action = todo.action;
  if (!action) {
    const approvals = approvableCiEntries(todo);
    if (!approvals.length) return undefined;
    const rows = approvals.map(entry => tuple(
      entry.url,
      boundedText(entry.repository, 160),
      BigInt(entry.runId),
      entry.ref ? boundedText(entry.ref, 160) : undefined,
      entry.environments.slice(0, 16).map(env => boundedText(env, 100)),
    ));
    return tuple("approve_ci", "Approve GHA", undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, rows);
  }
  if (action.type === "start_review") {
    return tuple("start_review", "Start review", action.pullRequest ? boundedText(action.pullRequest, 240) : undefined);
  }
  if (action.type === "merge_pull_request") {
    const projectKey = todo.targetProject?.key ?? todo.sourceProject?.key;
    const method = settleMergeMethod({
      offered: forgeMergeMethods(action.pullRequest.includes("/-/merge_requests/") ? "gitlab" : "github"),
      remembered: projectKey ? todos.projectMergeMethod?.(projectKey) : undefined,
      fallback: todos.defaultMergeMethod?.(),
    });
    return tuple("merge_pull_request", mergeLabel(method), boundedText(action.pullRequest, 240), method);
  }
  if (action.type === "start_thread") {
    const preview = boundedText(action.prompt, 1000);
    // Only emit promptHash when the phone receives the entire prompt verbatim;
    // truncated prompts must be reviewed and started on desktop.
    const promptHash = preview === action.prompt
      ? createHash("sha256").update(action.prompt, "utf8").digest()
      : undefined;
    const executionMode = threadTodoSeenExecutionMode(action);
    const nativeMode = threadTodoSeenNativeAccessMode(action);
    return tuple("start_thread", "Start thread", undefined, undefined,
      preview, promptHash,
      action.backend ?? todo.dispatchDefaults?.thread.backend,
      action.title ? boundedText(action.title, 160) : undefined,
      executionMode, nativeMode);
  }
  if (action.type === "send_message") {
    return tuple("send_message", "Send message", undefined, undefined,
      boundedText(action.prompt, 1000), undefined,
      action.target.backend,
      action.target.title ? boundedText(action.target.title, 160) : undefined);
  }
  if (action.type === "mark_dependency_done") {
    return tuple("mark_dependency_done", "Mark done");
  }
  if (action.type === "add_forge_hands_off_rule") {
    return tuple("add_forge_hands_off_rule", "Add rule", boundedText(action.repository, 240));
  }
  return undefined;
}

function todoRow(todo: ThreadTodo, thread: NavigationThreadSummary, todos: ConnectTodoPort) {
  const projectLabel = todo.targetProject?.label ?? todo.sourceProject?.label;
  const action = formatTodoAction(todo, todos);
  const githubOnlyNote = !action && todo.ciApprovals?.length
    ? ["Review on GitHub:", ...todo.ciApprovals.slice(0, 2).map(e => e.url)].join(" ")
    : undefined;
  const detailText = [todo.detail, githubOnlyNote].filter(Boolean).join("\n") || undefined;
  const steps = todo.items?.length
    ? todo.items.slice(0, 32).map(step => tuple(step.id, boundedText(step.text, 300), step.checked, step.prerequisite || undefined))
    : undefined;
  return tuple(
    todo.id,
    todo.backend,
    todo.threadId,
    thread.title ? boundedText(thread.title, 160) : undefined,
    projectLabel ? boundedText(projectLabel, 100) : undefined,
    boundedText(todo.title, 200),
    detailText ? boundedText(detailText, 1000) : undefined,
    todo.kind,
    BigInt(todo.updatedAt),
    todo.error ? boundedText(todo.error, 400) : undefined,
    todos.isRunning?.(todo.id) || undefined,
    action,
    steps,
  );
}

function buildLocalThreadLookup(index: Inventory): (backend: string, threadId: string) => NavigationThreadSummary | undefined {
  // For multi-todo scans on unaccelerated snapshots, avoid O(M * N) findLast scans.
  let map: Map<string, NavigationThreadSummary> | undefined;
  return (backend, threadId) => {
    if (!map) {
      map = new Map();
      for (const thread of index.threads) {
        if (!thread.federation) map.set(`${thread.source}\0${thread.id}`, thread);
      }
    }
    return isAppServerBackendKind(backend) ? map.get(`${backend}\0${threadId}`) : undefined;
  };
}

function refuseCommandError(error: unknown, refuse: (code: E, message?: string) => void) {
  if (error instanceof ThreadTodoError) {
    const code = error.code === "conflict" ? E.ERR_CONFLICT
      : error.code === "not_found" ? E.ERR_RESOURCE_NOT_FOUND : E.ERR_INVALID_REQUEST;
    return refuse(code, boundedText(error.message, 240));
  }
  if (error instanceof Error && "wireCode" in error && typeof (error as { wireCode?: unknown }).wireCode === "number") {
    return refuse((error as { wireCode: E }).wireCode, boundedText(error.message, 240));
  }
  const message = error instanceof Error ? boundedText(error.message, 240) : undefined;
  return refuse(E.ERR_INVALID_REQUEST, message);
}

function todoRevisionBytes(updatedAt: number): Buffer {
  const bytes = Buffer.alloc(16);
  bytes.writeBigUInt64BE(BigInt(Math.max(0, Math.trunc(updatedAt))), 0);
  return bytes;
}

function parseTodoRevisionMs(value: unknown): number | undefined {
  if (!(value instanceof Uint8Array) || value.length !== 16) return undefined;
  for (let i = 8; i < 16; i++) if (value[i] !== 0) return undefined;
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  const ms = Number(view.getBigUint64(0));
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

function makeReceiptSnapshot(params: {
  requestId: string;
  localId: string;
  hash: Buffer;
  tag: string;
  target: ReadonlyMap<number, DetCbor>;
  result?: Map<number, DetCbor>;
  acceptedAt: number;
  updatedAt: number;
}) {
  const snapshot = tuple(
    params.requestId,
    params.localId,
    params.hash,
    "completed",
    params.acceptedAt,
    params.updatedAt,
    params.updatedAt + 3600_000,
    undefined,
    params.result,
    "completed",
    params.tag,
    params.target,
  );
  const epoch = createHash("sha256").update(encodeCbor(snapshot)).digest().readBigUInt64BE();
  snapshot.set(13, tuple(epoch, 0n));
  return snapshot;
}

export class ConnectReads {
  private readonly verifying = new Map<string, { pr: PrSummary; result: Promise<Observation | undefined> }>();
  private readonly projections = new WeakMap<object, ReturnType<typeof project>>();
  private readonly collections = createCollectionService();
  private readonly rpc = new CollectionRpc(() => { throw new Error("Owner cannot initiate viewer requests"); });
  private readonly feeds = new Map<Session, ConnectFeed>();
  private readonly commandReceipts = new Map<string, CachedCommand>();
  private readonly commandInFlight = new Map<string, { hash: Buffer; promise: Promise<Map<number, DetCbor>> }>();
  private sequence = 1n;
  private busy = 0;

  private readonly aggregate?: DashboardStreams;

  constructor(private readonly owner: Owner) {
    if (owner.gateway) this.aggregate = new DashboardStreams(new ConnectDashboard(owner.gateway, async (session, cursor, signal, knownRev) => {
      const index = await this.inventory(signal);
      return this.collections.read("local:" + session.peer, {
        collection_id: Id.THREAD_LIST, scope_params: inventoryScope, cursor, page_limit: 50, known_rev: knownRev,
      }, { ...deniedSources, [Id.THREAD_LIST]: () => this.dashboard(index, session) });
    }));
  }

  private async inventory(signal: AbortSignal) {
    const index = await this.owner.index(signal);
    signal.throwIfAborted();
    return index;
  }

  private cacheCommand(key: string, entry: CachedCommand) {
    if (this.commandReceipts.size >= 128 && !this.commandReceipts.has(key)) {
      const oldest = this.commandReceipts.keys().next().value;
      if (oldest !== undefined) this.commandReceipts.delete(oldest);
    }
    this.commandReceipts.set(key, entry);
  }

  // A selection can only refresh a URL already attached by this owner.
  // Coalesce duplicate taps across phones. Keep a slot until the provider
  // settles even if a viewer times out or leaves the screen.
  private async verify(thread: NavigationThreadSummary, pr: PrSummary, signal: AbortSignal) {
    const key = JSON.stringify([thread.source, thread.id, pr.url]);
    const active = this.verifying.get(key);
    // A second viewer must not join a lookup started against older status.
    if (active && !sameStatus(active.pr, pr)) return;
    let pending = active?.result;
    if (!pending) {
      if (!this.owner.verify || this.verifying.size >= 4) return;
      pending = this.owner.verify(thread, pr, AbortSignal.timeout(7000))
        .catch(() => undefined).finally(() => this.verifying.delete(key));
      this.verifying.set(key, { pr, result: pending });
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
    return new Promise<Observation | undefined>(resolve => {
      const finish = () => resolve(undefined);
      deadline.addEventListener("abort", finish, { once: true });
      void pending.then(result => {
        deadline.removeEventListener("abort", finish);
        resolve(result);
      });
    });
  }

  private dashboard(index: Inventory, session: Session) {
    let value = this.projections.get(index);
    if (!value) {
      value = project(index, this.sequence);
      if (value.backingBytes <= MAX_PWF3_PROJECTION_BYTES) this.projections.set(index, value);
    }
    // Keep one row projection across versions and renames. Bind the small
    // metadata overlay to the revision used for cursors and known-rev reads.
    if ((session.profiles?.get(1) ?? 0) < 3 || !this.owner.ownerName) return value;
    const metadata = tuple(index.coverage?.state ?? "complete", this.owner.ownerName());
    const revision = createHash("sha256").update(value.revision).update(encodeCbor(metadata)).digest();
    return { ...value, metadata, revision };
  }

  invalidateOwnerName() {
    this.aggregate?.invalidate();
    for (const [session, events] of this.feeds) {
      if (!events.thread && (session.profiles?.get(1) ?? 0) >= 3) events.log.rotate();
    }
  }

  invalidate(changed?: ReadonlySet<string>) {
    this.aggregate?.invalidate();
    this.sequence++;
    for (const [session, events] of this.feeds) {
      const thread = events.thread;
      if (thread && changed && !changed.has(thread)) continue;
      session.refresh();
      events.log.rotate();
    }
  }

  invalidateRemote(owner: string) { this.aggregate?.invalidate(owner); }
  refreshDashboard() { this.aggregate?.refresh(); }
  dispose() { this.aggregate?.dispose(); }

  closed = (session: Session) => {
    this.feeds.delete(session);
    this.aggregate?.closed(session);
  };

  private async handleConnectCommand(
    tag: "thread.create" | "todo.action" | "todo.resolve" | "todo.check" | "todo.deploy",
    dispatch: boolean,
    args: ReturnType<typeof record>,
    signal: AbortSignal,
    session: Session,
    streamId: number,
    refuse: (code: E, message?: string) => void,
  ) {
    const peer = session.peer;
    if (!peer || (session.scopes & 15n) !== 15n || (session.profiles?.get(1) ?? 0) < 5
      || args.get(2) !== session.localId || args.has(dispatch ? 8 : 5)) {
      return refuse(E.ERR_SCOPE_DENIED);
    }
    if (tag !== "thread.create" && ((session.profiles?.get(3) ?? 0) < 1 || !this.owner.todos)) {
      return refuse(E.ERR_SCOPE_DENIED);
    }
    if (tag === "thread.create" && (!this.owner.createThread || !this.owner.backends)) {
      return refuse(E.ERR_SCOPE_DENIED);
    }
    const requestId = string(args.get(3));
    if (!hostId.test(requestId)) return refuse(E.ERR_INVALID_REQUEST);
    const target = record(args.get(dispatch ? 6 : 4));
    const cacheKey = `${peer}:${tag}:${requestId}`;
    if (!dispatch) {
      const cached = this.commandReceipts.get(cacheKey);
      if (!cached) return refuse(E.ERR_RESOURCE_NOT_FOUND);
      session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(cached.snapshot) });
      return;
    }
    const createdAt = args.get(4);
    const hash = args.get(5);
    const input = record(args.get(7));
    const digest = createHash("sha256").update(encodeCbor(tuple(tag, session.localId,
      undefined, undefined, undefined, target, input))).digest();
    if (!(hash instanceof Uint8Array) || !digest.equals(hash)
      || typeof createdAt !== "number" || !Number.isSafeInteger(createdAt)) {
      return refuse(E.ERR_INVALID_REQUEST);
    }
    const existing = this.commandReceipts.get(cacheKey);
    if (existing) {
      if (!existing.hash.equals(digest)) return refuse(E.ERR_CONFLICT);
      session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(existing.snapshot) });
      return;
    }
    const pending = this.commandInFlight.get(cacheKey);
    if (pending) {
      if (!pending.hash.equals(digest)) return refuse(E.ERR_CONFLICT);
      try {
        const snapshot = await pending.promise;
        if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(snapshot) });
      } catch (error) {
        return refuseCommandError(error, refuse);
      }
      return;
    }

    // Decouple accepted in-flight mutation from the first stream's abort signal
    // so an idempotent retry coalesced onto `commandInFlight` still settles cleanly.
    const opSignal = AbortSignal.timeout(30_000);
    const execute = async (): Promise<Map<number, DetCbor>> => {
      const acceptedAt = Date.now();
      if (tag === "thread.create") {
        // Target must be this exact owner. Input may only specify backend,
        // projectKey (or "scratch"), model, and optional title — never cwd or
        // elevated executionMode.
        if (target.size !== 1 || target.get(1) !== session.localId) {
          throw Object.assign(new Error("Owner target mismatch"), { wireCode: E.ERR_SCOPE_DENIED });
        }
        for (const key of input.keys()) {
          if (key < 1 || key > 4) {
            throw Object.assign(new Error("Disallowed thread creation option"), { wireCode: E.ERR_SCOPE_DENIED });
          }
        }
        const backendRaw = string(input.get(1));
        const availableBackends = await this.owner.backends!();
        opSignal.throwIfAborted();
        if (!isAppServerBackendKind(backendRaw) || !availableBackends.some(b => b.id === backendRaw)) {
          throw Object.assign(new Error("Selected provider is unavailable on this computer."), { wireCode: E.ERR_INVALID_REQUEST });
        }
        const projectKeyRaw = input.has(2) ? string(input.get(2)) : undefined;
        const model = input.has(3) ? string(input.get(3)).trim() || undefined : undefined;
        const title = input.has(4) ? string(input.get(4)).trim().slice(0, 200) || undefined : undefined;
        let cwd: string | undefined;
        let resolvedProjectKey: string | undefined;
        if (projectKeyRaw && projectKeyRaw !== "scratch") {
          const index = await this.inventory(opSignal);
          const dir = (index.directories ?? []).find(candidate =>
            opaqueConnectProjectKey(candidate.key) === projectKeyRaw && candidate.kind !== "unlinked" && candidate.kind !== "workspace"
            && candidate.localAvailability !== "unconfigured" && Boolean(candidate.path));
          if (!dir?.path) {
            throw Object.assign(new Error("Selected project is unavailable on this computer."), { wireCode: E.ERR_SCOPE_DENIED });
          }
          cwd = dir.path;
          resolvedProjectKey = dir.key;
        }
        session.refresh();
        if ((session.scopes & 15n) !== 15n) {
          throw Object.assign(new Error("Send permission revoked"), { wireCode: E.ERR_SCOPE_DENIED });
        }
        const created = await this.owner.createThread!({
          backend: backendRaw,
          projectKey: resolvedProjectKey,
          cwd,
          model,
          title,
        });
        this.invalidate();
        const result = tuple(created.threadId, created.backend, created.executionMode);
        return makeReceiptSnapshot({
          requestId, localId: session.localId, hash: digest, tag, target, result, acceptedAt, updatedAt: Date.now(),
        });
      }

      // All to-do commands must bind a verified local thread scope.
      if (target.get(1) !== "thread") {
        throw Object.assign(new Error("Thread target required"), { wireCode: E.ERR_SCOPE_DENIED });
      }
      const threadTuple = record(target.get(2));
      const threadId = string(threadTuple.get(1));
      const backendRaw = string(threadTuple.get(2));
      if (!isAppServerBackendKind(backendRaw)) {
        throw Object.assign(new Error("Invalid backend"), { wireCode: E.ERR_INVALID_REQUEST });
      }
      const index = await this.inventory(opSignal);
      const thread = findLocalNavigationThread(index, backendRaw, threadId);
      session.refresh();
      if (!thread || (session.scopes & 15n) !== 15n) {
        throw Object.assign(new Error("Thread unavailable"), { wireCode: E.ERR_SCOPE_DENIED });
      }
      const itemId = string(input.get(1));
      const revision = parseTodoRevisionMs(input.get(2));
      if (revision === undefined) {
        throw Object.assign(new Error("Invalid card revision"), { wireCode: E.ERR_INVALID_REQUEST });
      }
      const todos = this.owner.todos!;
      let result: Map<number, DetCbor>;
      if (tag === "todo.resolve") {
        const res = await todos.resolve({ id: itemId, backend: backendRaw, threadId, revision, status: "dismissed" });
        result = tuple(todoRevisionBytes(res.updatedAt));
      } else if (tag === "todo.check") {
        const sep = itemId.indexOf(":");
        const checked = input.get(3);
        if (sep <= 0 || sep === itemId.length - 1 || typeof checked !== "boolean") {
          throw Object.assign(new Error("Invalid checklist item"), { wireCode: E.ERR_INVALID_REQUEST });
        }
        const todoId = itemId.slice(0, sep);
        const stepId = itemId.slice(sep + 1);
        const res = await todos.check({ id: todoId, stepId, backend: backendRaw, threadId, revision, checked });
        result = tuple(todoRevisionBytes(res.updatedAt));
      } else if (tag === "todo.deploy") {
        const url = string(input.get(3));
        const res = await todos.approveCi({ id: itemId, backend: backendRaw, threadId, revision, url });
        result = tuple(todoRevisionBytes(res.updatedAt));
      } else {
        const actionId = string(input.get(3));
        let start: {
          model: string;
          promptHash: Uint8Array;
          executionMode: "inherit" | "default" | "auto" | "full-access";
          nativeAccessMode?: string;
        } | undefined;
        if (input.has(4)) {
          const startRec = record(input.get(4));
          const promptHash = startRec.get(3);
          const executionMode = startRec.get(4);
          if (!(promptHash instanceof Uint8Array) || promptHash.length !== 32
            || (executionMode !== "inherit" && executionMode !== "default" && executionMode !== "auto" && executionMode !== "full-access")) {
            throw Object.assign(new Error("Invalid start review payload"), { wireCode: E.ERR_INVALID_REQUEST });
          }
          start = {
            model: string(startRec.get(1)),
            promptHash,
            executionMode,
            nativeAccessMode: startRec.has(5) ? string(startRec.get(5)) : "none",
          };
        }
        const res = await todos.runAction({ id: itemId, backend: backendRaw, threadId, revision, actionId, start });
        const started = res.startedThread ? tuple(
          res.startedThread.backend,
          res.startedThread.threadId,
          res.startedThread.instanceId,
          res.startedThread.instanceLabel ? boundedText(res.startedThread.instanceLabel, 120) : undefined,
          res.startedThread.setupFailure ? boundedText(res.startedThread.setupFailure, 500) : undefined,
        ) : undefined;
        result = tuple(todoRevisionBytes(res.updatedAt), started, res.result ? boundedText(res.result, 1000) : undefined);
      }
      this.invalidate(new Set([JSON.stringify([backendRaw, threadId])]));
      return makeReceiptSnapshot({
        requestId, localId: session.localId, hash: digest, tag, target, result, acceptedAt, updatedAt: Date.now(),
      });
    };

    const job = execute();
    this.commandInFlight.set(cacheKey, { hash: digest, promise: job });
    try {
      const snapshot = await job;
      this.cacheCommand(cacheKey, { hash: digest, snapshot });
      if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(snapshot) });
    } catch (error) {
      return refuseCommandError(error, refuse);
    } finally {
      this.commandInFlight.delete(cacheKey);
    }
  }

  handle: Options["handle"] = async (frame, signal, session) => {
    const { streamId } = frame;
    const refuse = (code: E, message?: string) => {
      if (!signal.aborted) session.send({ lane: 2, flags: 0, streamId, frameType: 3,
        payload: encodeWireError({ code, retryable: wireRetryable[code], ...(message ? { message } : {}) }) });
    };
    const envelope = body(frame.payload);
    let feed = this.feeds.get(session);
    if (!feed) {
      feed = new ConnectFeed(session);
      this.feeds.set(session, feed);
    }
    if (frame.lane === 3) {
      if (this.aggregate && !envelope.has(5) && frame.frameType === Pwf3FrameType.EventStream.SUB_OPEN
        && envelope.get(2) === "dashboard") {
        return this.aggregate.open(frame, signal, session, feed.server);
      }
      if (envelope.has(5) || !await feed.server.handle(frame, signal, session)) session.close();
      return;
    }
    // A direct device pin never authorizes a route or delegated caller.
    if (envelope.has(5)) return refuse(E.ERR_SCOPE_DENIED);
    const method = envelope.get(1);
    if (method !== "collection.read" && method !== "thread.history"
      && method !== "command.dispatch" && method !== "command.receipt") return refuse(E.ERR_SCOPE_DENIED);
    if (this.busy >= 8) return refuse(E.ERR_OVERLOADED_BUSY);
    this.busy++;
    try {
      if (await this.rpc.handle(session, frame, signal, async (request, abort, page) => {
        const scope = request.scope_params;

        // Connect v5 launch targets (sanitized projects + Scratch + selectable backends).
        // CollectionRpc normalizes `tuple("roots")` to `null`.
        if (request.collection_id === Id.PROJECT_DIRS) {
          if ((scope !== null && !(scope instanceof Map && scope.get(1) === "roots"))
            || (session.scopes & 3n) !== 3n || (session.profiles?.get(1) ?? 0) < 5) {
            return failure(E.ERR_SCOPE_DENIED);
          }
          const [index, backends] = await Promise.all([
            this.inventory(abort),
            Promise.resolve(this.owner.backends?.() ?? []),
          ]);
          abort.throwIfAborted();
          const seen = new Set<string>();
          const dirs = (index.directories ?? [])
            .filter(dir => dir.kind !== "unlinked" && dir.kind !== "workspace"
              && dir.localAvailability !== "unconfigured" && Boolean(dir.path))
            .map(dir => ({
              key: opaqueConnectProjectKey(dir.key),
              label: formatDirectoryDisplayLabel(dir) || dir.label || "Project",
              defaultBackend: undefined as string | undefined,
            }))
            .filter(dir => {
              if (seen.has(dir.key)) return false;
              seen.add(dir.key);
              return true;
            })
            .sort((a, b) => a.label.localeCompare(b.label));
          const rows = [
            tuple("scratch", SCRATCH_WORKSPACE_LABEL, "scratch"),
            ...dirs.slice(0, 199).map(dir => tuple(dir.key, boundedText(dir.label, 100), "project", dir.defaultBackend)),
          ];
          const backendRows = backends.slice(0, 32).map(b => tuple(b.id, boundedText(b.label, 64), b.defaultModel));
          const metadata = tuple(backendRows, backends[0]?.id);
          const snapshot = projectCollection(rows, this.sequence, undefined, { scope: tuple("roots"), metadata });
          session.refresh();
          abort.throwIfAborted();
          return this.collections.read("connect:" + session.peer, request, {
            ...deniedSources,
            [Id.PROJECT_DIRS]: () => ({
              ...snapshot, epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n,
            }),
          }, page, true);
        }

        if (!(scope instanceof Map)) return failure(E.ERR_SCOPE_DENIED);

        // Connect v5 open To-do cards (global feed or single thread).
        // CollectionRpc unwraps `tuple("thread", threadKey)` to `threadKey`.
        if (request.collection_id === Id.THREAD_TODOS) {
          if ((session.scopes & 3n) !== 3n || (session.profiles?.get(1) ?? 0) < 5
            || (session.profiles?.get(3) ?? 0) < 1 || !this.owner.todos) {
            return failure(E.ERR_SCOPE_DENIED);
          }
          const index = await this.inventory(abort);
          let list: readonly ThreadTodo[];
          if (scope.get(1) === "feed" && scope.get(2) === "connect") {
            list = await this.owner.todos.list();
          } else {
            const key = scope.get(1) === "thread" ? record(scope.get(2)) : scope;
            if (key.size !== 2 || typeof key.get(1) !== "string" || typeof key.get(2) !== "string") {
              return failure(E.ERR_SCOPE_DENIED);
            }
            const threadId = string(key.get(1));
            const backend = string(key.get(2));
            if (!isAppServerBackendKind(backend) || !findLocalNavigationThread(index, backend, threadId)) {
              return failure(E.ERR_SCOPE_DENIED);
            }
            list = await this.owner.todos.list({ backend, threadId });
          }
          abort.throwIfAborted();
          const lookupThread = list.length > 4
            ? buildLocalThreadLookup(index)
            : (b: string, id: string) => findLocalNavigationThread(index, b, id);
          const openTodos: Array<{ item: ThreadTodo; thread: NavigationThreadSummary }> = [];
          for (const item of list) {
            if (item.status !== "open") continue;
            const thread = lookupThread(item.backend, item.threadId);
            if (thread) openTodos.push({ item, thread });
          }
          openTodos.sort((a, b) => {
            const pa = TODO_PRIORITY[connectTodoActionType(a.item) ?? ""] ?? 99;
            const pb = TODO_PRIORITY[connectTodoActionType(b.item) ?? ""] ?? 99;
            if (pa !== pb) return pa - pb;
            return b.item.updatedAt - a.item.updatedAt || a.item.id.localeCompare(b.item.id);
          });
          const rows = openTodos.slice(0, 100).map(({ item, thread }) => todoRow(item, thread, this.owner.todos!));
          const snapshot = projectCollection(rows, this.sequence);
          session.refresh();
          abort.throwIfAborted();
          return this.collections.read("connect:" + session.peer, request, {
            ...deniedSources,
            [Id.THREAD_TODOS]: () => ({
              ...snapshot, epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n,
            }),
          }, page, true);
        }

        if (request.collection_id !== Id.THREAD_LIST) return failure(E.ERR_SCOPE_DENIED);
        if (scope.get(1) === "gateway") {
          if (!this.aggregate) return failure(E.ERR_SCOPE_DENIED);
          return this.aggregate.read(session, request, abort, page);
        }
        const exact = scope.get(1) === "exact" && (scope.get(2) === "summary" || scope.get(2) === "compact");
        if (!exact && !encodeCbor(scope).equals(encodeCbor(inventoryScope))) return failure(E.ERR_SCOPE_DENIED);
        // A one-shot selection must not invalidate the active list or transcript.
        const cursor = exact ? undefined : feed.select();
        const index = await this.inventory(abort);
        let snapshot: ReturnType<typeof project>;
        if (exact) {
          const key = record(scope.get(3));
          const thread = findLocalNavigationThread(index, string(key.get(2)), string(key.get(1)));
          if (!thread) return failure(E.ERR_SCOPE_DENIED);
          if (scope.has(4)) {
            const selector = record(scope.get(4));
            const linked = attachment(thread, selector);
            if (!linked || !session.peer?.startsWith("device-") || (session.profiles?.get(1) ?? 0) < 4) {
              return failure(E.ERR_SCOPE_DENIED);
            }
            // The navigation index can stay unchanged across registry updates.
            const before = await this.owner.canonicalReview(linked, abort);
            abort.throwIfAborted();
            if (before && !sameReview(before, linked)) return failure(E.ERR_SCOPE_DENIED);
            const observation = before && await this.verify(thread, before, abort);
            const latest = await this.inventory(abort);
            const current = findLocalNavigationThread(latest, thread.source, thread.id);
            const attached = current && attachment(current, selector);
            if (!current || !attached || attached.url !== linked.url) return failure(E.ERR_SCOPE_DENIED);
            const after = await this.owner.canonicalReview(attached, abort);
            if (after && !sameReview(after, attached)) return failure(E.ERR_SCOPE_DENIED);
            const valid = observation && before && after && sameStatus(before, after)
              && sameReview(observation.pr, after);
            const row = threadRow({ ...current, prs: [valid ? observation.pr : after ?? attached] }, latest,
              latest.evaluatedAt ?? Date.now(), "exact");
            snapshot = projectCollection([row], this.sequence, undefined,
              valid ? { scope, metadata: tuple(observation.fetchedAt) } : undefined);
          } else {
            const row = threadRow(thread, index, index.evaluatedAt ?? Date.now(), scope.get(2) === "compact" ? "compact" : "exact");
            snapshot = projectCollection([row], this.sequence);
          }
        } else snapshot = this.dashboard(index, session);
        session.refresh();
        abort.throwIfAborted();
        return this.collections.read("connect:" + session.peer, request, {
          ...deniedSources, [Id.THREAD_LIST]: () => ({
            ...snapshot, ...(cursor ?? { epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n }),
          }),
        }, page, true);
      })) return;
      const args = record(envelope.get(3));
      const dispatch = method === "command.dispatch";
      const reply = method !== "thread.history";
      if (reply) {
        const tag = args.get(1);
        if (tag === "thread.create" || tag === "todo.action" || tag === "todo.resolve"
          || tag === "todo.check" || tag === "todo.deploy") {
          await this.handleConnectCommand(tag, dispatch, args, signal, session, streamId, refuse);
          return;
        }
        const target = record(args.get(dispatch ? 6 : 4));
        const id = string(target.get(1)), source = string(target.get(2));
        const commands = this.owner.replies;
        const peer = session.peer;
        if (!commands || !peer || (session.scopes & 7n) !== 7n || tag !== "turn.start"
          || args.get(2) !== session.localId || args.has(dispatch ? 8 : 5)) return refuse(E.ERR_SCOPE_DENIED);
        const requestId = string(args.get(3));
        if (!hostId.test(requestId)) return refuse(E.ERR_INVALID_REQUEST);
        const thread = findLocalNavigationThread(await this.inventory(signal), source, id);
        session.refresh();
        signal.throwIfAborted();
        if (!thread || (session.scopes & 7n) !== 7n) return refuse(E.ERR_SCOPE_DENIED);
        // Keep the existing durable identity and canonical local payload hash
        // so an interrupted submission survives the wire protocol upgrade.
        const scope = `phone:${peer}`;
        let receipt: DurableTurnReceipt | null;
        if (dispatch) {
          const input = record(args.get(7));
          if (input.has(2) || input.get(3) !== "queue") return refuse(E.ERR_SCOPE_DENIED);
          const createdAt = args.get(4);
          const text = string(input.get(1));
          const digest = createHash("sha256").update(encodeCbor(tuple("turn.start", session.localId,
            undefined, undefined, undefined, target, input))).digest();
          const hash = args.get(5);
          if (!(hash instanceof Uint8Array) || !digest.equals(hash) || typeof createdAt !== "number"
            || !Number.isSafeInteger(createdAt) || !text.trim() || Buffer.byteLength(text) > 16384) {
            return refuse(E.ERR_INVALID_REQUEST);
          }
          // Construct a local text-only turn. No caller-selected modes, tools,
          // attachments, owner override or arbitrary backend request fields.
          const request: DurableTurnPayload = {
            backend: thread.source, threadId: thread.id, input: [{ type: "text", text }],
          };
          const clientRequest = { version: 1 as const, id: requestId, createdAt };
          const canonical = canonicalDurableTurnRequest(commands.ownerId(), { clientRequest, request });
          const payloadHash = createHash("sha256").update(canonical).digest("hex");
          receipt = await commands.submit(scope, { request, clientRequest: { ...clientRequest, payloadHash } }, digest.toString("hex"));
        } else {
          receipt = await commands.get(scope, { id: requestId, backend: thread.source, threadId: thread.id });
        }
        session.refresh();
        signal.throwIfAborted();
        if (!receipt) return refuse(E.ERR_RESOURCE_NOT_FOUND);
        if (receipt.id !== requestId || receipt.threadId !== id || receipt.backend !== source
          || receipt.ownerInstanceId !== commands.ownerId()) return refuse(E.ERR_SCOPE_DENIED);
        const result = receipt.result?.turnId ? tuple(receipt.result.turnId) : undefined;
        const queued = receipt.result?.queueStatus === "queued";
        const hash = dispatch ? args.get(5) : Buffer.from(receipt.nativePayloadHash ?? receipt.payloadHash, "hex");
        const snapshot = tuple(requestId, session.localId, hash, receipt.state, receipt.acceptedAt, receipt.updatedAt,
          receipt.expiresAt, queued ? receipt.queueEntryId : undefined, result, receipt.outcome, "turn.start", target);
        // Receipt lookup has no replay stream. Each immutable receipt version
        // has its own epoch, independent of navigation and connection changes.
        const epoch = createHash("sha256").update(encodeCbor(snapshot)).digest().readBigUInt64BE();
        snapshot.set(13, tuple(epoch, 0n));
        session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(snapshot) });
        return;
      }
      const target = record(args.get(1));
      const id = string(target.get(1)), source = string(target.get(2));
      if ((session.scopes & 3n) !== 3n || args.has(4)) return refuse(E.ERR_SCOPE_DENIED);
      const key = JSON.stringify([source, id]);
      const before = args.has(3) ? feed.resolve(key, string(args.get(3))) : undefined;
      if (args.has(3) && !before) return refuse(E.ERR_CURSOR_EXPIRED);
      const thread = findLocalNavigationThread(await this.inventory(signal), source, id);
      if (!thread) return refuse(E.ERR_SCOPE_DENIED);
      const { epoch, seq } = feed.select({ threadId: id, backend: source });
      const { replay } = await this.owner.read({
        backend: thread.source, threadId: thread.id, before, limit: Math.min(10, Number(args.get(2))), viewOnly: true,
        includeTurns: true, countsAsActivity: false, includeAccounting: false, preserveAutomaticArchive: true,
      });
      if (!replay) return refuse(E.ERR_RESOURCE_NOT_FOUND);
      signal.throwIfAborted();
      const latest = await this.inventory(signal);
      session.refresh();
      const current = findLocalNavigationThread(latest, source, id);
      if (!current || signal.aborted) return refuse(E.ERR_SCOPE_DENIED);
      const turns = replay.messages.map(message => {
        if (Buffer.byteLength(message.text) > 262144) throw new CborSizeError();
        const items = [];
        for (let offset = 0; offset < message.text.length || !offset;) {
          const text = boundedText(message.text.slice(offset), 10000);
          items.push(tuple(message.id, message.role, text, connectOrigin(message.origin?.kind) ?? "local", offset));
          if (!text) break;
          offset += text.length;
        }
        return tuple(message.id, items);
      });
      feed.sendPage(key, replay.messages[0]?.id,
        replay.pagination.hasPreviousPage ? replay.pagination.previousCursor : undefined, anchor => {
          session.send({ lane: 2, streamId, flags: 0, frameType: 2,
            payload: fields(tuple(turns, anchor, undefined, tuple(epoch, seq))) });
        });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "request_conflict") return refuse(E.ERR_CONFLICT);
      refuse(error instanceof CborSizeError ? E.ERR_ITEM_TOO_LARGE : E.ERR_INVALID_REQUEST);
    } finally {
      this.busy--;
    }
  };
}
