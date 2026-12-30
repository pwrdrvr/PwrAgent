import { createHash } from "node:crypto";
import { hostId } from "@pwragent/federation/connect";
import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import type { Read } from "@pwragent/federation/pwf3-navigation/rpc";
import { lookupStagesField, receiptStagesField, todoReopenField } from "@pwragent/federation/pwf3-transport/connect-route";
import { commandIdentity } from "@pwragent/federation/pwf3-client/commands";
import { record, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { findLocalNavigationThread, type NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import { actionIdentity, connectActionTags, connectLifetimeMs, type ConnectActionReceipts, type ConnectActionRequest } from "@pwragent/owner-core/connect-action-receipts";
import { CommandError, type CommandWork, type ConnectRefusal } from "@pwragent/owner-core/pwf3-command-receipts";
import { isDreamingBuilderKey } from "@pwragent/shared/automation-savings";
import {
  commandSchemas, commands, connectFactoryBoardRow, dispatchHashInput, dispatchKeys, lookupKeys, validatePwf3Request,
  type ConnectFactoryBoardRow, type Dispatch, type Receipt,
} from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { commandHandlers } from "../app-server/pwf3-domain-dispatch";
import type { CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { isAppServerBackendKind, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadStartupStage } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { Pwf3CollectionId as Id, Pwf3PeerRole, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  forgeMergeMethods,
  settleMergeMethod,
  threadTodoCiDeploymentReviewRequest,
  threadTodoSeenExecutionMode,
  threadTodoSeenNativeAccessMode,
  type ThreadTodo,
  type ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import { directoryOffersWorktree, formatDirectoryDisplayLabel, SCRATCH_WORKSPACE_LABEL } from "@pwragent/shared/directory-navigation";
import { FALLBACK_PROJECT_UNAVAILABLE_LABEL, sanitizeProjectDisplayName } from "@pwragent/shared/connect-display-labels";
import { createCollectionService, projectCollection } from "../app-server/pwf3-collection-service";
import { prSummariesEqual } from "../app-server/thread-pull-request-summaries";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { dreamingFeed, phoneRepeat, type PhoneDreaming } from "./connect-dreaming";
import { factoryFeed } from "./connect-factory";
import { boundedText, threadRow } from "./connect-inventory";
import type { ConnectInboxPort } from "./connect-inbox";
import {
  launchRow, maxEnvironmentBytes,
  type ConnectLaunchOptions, type ConnectLaunchRequest, type ConnectProjectEnvironments,
} from "./connect-launch";
import { refusal, refusalCode, type ConnectCaller } from "./connect-threads";

// The phone has no general-purpose owner projection. Bind only the snapshot
// from the local inventory that this request was authorized to see.
export const deniedSources = {} as CollectionSources;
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

export interface ConnectLaunchTargets {
  providers: ReadonlyMap<string, ConnectLaunchOptions>;
  /** Where New Chat opens a thread in a project that offers a worktree. */
  workspace: "local" | "worktree";
}

export type ConnectLaunchChoice = Omit<ConnectLaunchRequest, "model"> & {
  workMode?: "local" | "worktree";
  /** An environment's ID, or null for none. Absent, the one New Chat opens on. */
  environment?: string | null;
};

/** The thread exists, but its environment is not ready. */
export interface ConnectSetupFailure {
  message: string;
  phase: "setup" | "action";
  worktreeCleanupAvailable: boolean;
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
    phoneStart?: import("./connect-start-admission").PhoneStart;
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
    /** The version that the phone saw. To reopen a card, the one that its dismissal made. */
    revision: number;
    status: "done" | "dismissed" | "open";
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

/** Runs the prepared start. */
export type ConnectThreadStart = (() => Promise<{
  backend: AppServerBackendKind; threadId: string; executionMode: ThreadExecutionMode; setupFailure?: ConnectSetupFailure;
}>) & {
  /** Only a start that has a worktree or a setup to make first: the steps it has begun. */
  stages?: () => readonly ThreadStartupStage[];
};

/** This computer's own to-dos, launch targets and forge status. */
export interface ConnectActionsPort {
  index(signal: AbortSignal): Promise<Inventory>;
  canonicalReview(pr: PrSummary, signal: AbortSignal): Promise<PrSummary | undefined>;
  verify?(thread: NavigationThreadSummary, pr: PrSummary, signal: AbortSignal): Promise<Observation | undefined>;
  backends?(): Promise<readonly ConnectBackendChoice[]> | readonly ConnectBackendChoice[];
  /** What a new thread can run with, for a phone that asks (CONNECT v10). */
  launch?(): Promise<ConnectLaunchTargets>;
  /** The environments of each project that has some. One that is slow to read is left out. */
  environments?(projects: readonly { key: string; path: string }[]): Promise<ReadonlyMap<string, ConnectProjectEnvironments>>;
  actionReceipts?(): ConnectActionReceipts;
  /** Resolve settings without effects. Only the durable claimant invokes the returned start. */
  prepareThread?(request: {
    backend: AppServerBackendKind;
    projectKey?: string;
    projectLabel?: string;
    cwd?: string;
    model?: string;
    title?: string;
    /** A v10 phone's settings. Absent, the thread starts on this computer's defaults. */
    choice?: ConnectLaunchChoice;
  }): Promise<ConnectThreadStart>;
  startsThroughViewer?(): boolean;
  dreaming?(cards: readonly ThreadTodo[]): PhoneDreaming;
  factoryRuns?(): readonly import("@pwragent/shared/factory-workflow").FactoryWorkflowRun[];
  factoryBoard?(index: Inventory, cards: readonly ThreadTodo[], signal: AbortSignal): FactoryBoard | Promise<FactoryBoard>;
  todos?: ConnectTodoPort;
  /** Requests, questions and cards that wait on the operator (CONNECT v11). */
  inbox?: ConnectInboxPort;
}

export type ConnectActionTag = typeof connectActionTags[number];
export function isConnectAction(tag: unknown): tag is ConnectActionTag {
  return (connectActionTags as readonly unknown[]).includes(tag);
}

type CreateInput = Extract<Dispatch, { tag: "thread.create" }>["typedInput"];
const launchOptions = new Set<string>([
  "backend", "projectKey", "model", "title", "executionMode", "serviceTier", "reasoningEffort",
  "fastMode", "workMode", "codexEnvironmentRuntime",
] satisfies (keyof CreateInput)[]);

/** Resolve an opaque project at the owner. A remote environment only selects its ID. */
function launchChoice(input: CreateInput): ConnectLaunchChoice | undefined {
  if (Object.keys(input).some(key => !launchOptions.has(key))) throw refusal(E.ERR_SCOPE_DENIED);
  const { executionMode, serviceTier, reasoningEffort, fastMode, workMode, codexEnvironmentRuntime: environment } = input;
  if ([executionMode, serviceTier, reasoningEffort, fastMode, workMode, environment].every(v => v === undefined)) return;
  if (environment && (environment.executionTarget !== "local"
    || Object.keys(environment).some(key => key !== "environmentId" && key !== "executionTarget"))) {
    throw refusal(E.ERR_INVALID_REQUEST);
  }
  return { executionMode, serviceTier, reasoningEffort, fastMode, workMode,
    ...(environment && { environment: environment.environmentId ?? null }) };
}

/**
 * A start that takes longer is answered as still running. The phone then asks
 * for its receipt. One with a worktree or a setup is answered once accepted.
 */
export const startAnswerMs = 5_000;
const maxActions = 8;
const preparationMs = 30_000;

// Never let a storage failure become a validation refusal. The phone may
// discard its request ID when a provider rejects the launch settings.
function receiptOperation<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw refusal(E.ERR_STORAGE_IO);
  }
}

// The to-do schema limits this label to 1024 bytes. Buffer.write stops
// before a partial UTF-8 sequence, including for four-byte scalars.
function setupLabel(message: string) {
  const bytes = Buffer.alloc(1024);
  const length = bytes.write(boundedText(message, 500));
  return bytes.toString("utf8", 0, length);
}

function unconfirmed() {
  return Object.assign(new Error("This computer couldn’t confirm the outcome. Check it before trying a new request."),
    { wireCode: E.ERR_INTERNAL });
}

function recovered(receipt: Receipt) {
  // The phone treats a successful to-do response as proof of completion.
  if (receipt.state !== "completed" || !receipt.result) throw unconfirmed();
  return record(encodeValue(commandSchemas(receipt.tag).receipt, receipt)) as Map<number, DetCbor>;
}

type ActionPage = Map<number, DetCbor>;

type RunningCommand = {
  target: Buffer;
  hash: Buffer;
  readonly claimed: boolean;
  wait: () => Promise<ActionPage | undefined>;
  /** What to answer while a new thread is still starting. */
  running?: (stages?: boolean) => ActionPage;
};

/** Share a deadline across overlapping dispatches. Only one listener on the
 * owner operation survives a progress reply, however many phones retry. */
function launchWait(completion: Promise<ActionPage>, slow: Promise<void>) {
  let announced = false;
  let pending: PromiseWithResolvers<ActionPage | undefined> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (page?: ActionPage) => {
    clearTimeout(timer);
    pending?.resolve(page);
    pending = undefined;
  };
  void slow.then(() => {
    announced = true;
    finish();
  });
  void completion.then(finish, error => {
    clearTimeout(timer);
    pending?.reject(error);
    pending = undefined;
  });
  return () => {
    if (announced) return Promise.resolve(undefined);
    if (!pending) {
      pending = Promise.withResolvers<ActionPage | undefined>();
      timer = setTimeout(finish, startAnswerMs);
    }
    return pending.promise;
  };
}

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
    return tuple("start_thread", isDreamingBuilderKey(todo.key) ? "Start repair" : "Start thread", undefined, undefined,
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
    return tuple("mark_dependency_done", "Release wait");
  }
  if (action.type === "add_forge_hands_off_rule") {
    return tuple("add_forge_hands_off_rule", "Add rule", boundedText(action.repository, 240));
  }
  return undefined;
}

/** One card as a phone lists it. Its prompt is a preview; CONNECT v11 reads the whole one. */
export function connectTodoRow(todo: ThreadTodo, thread: NavigationThreadSummary, todos: ConnectTodoPort) {
  const project = todo.targetProject ?? todo.sourceProject;
  const projectLabel = sanitizeProjectDisplayName(project?.label, { projectKey: project?.key });
  const action = formatTodoAction(todo, todos);
  const githubOnlyNote = !action && todo.ciApprovals?.length
    ? ["Review on GitHub:", ...todo.ciApprovals.slice(0, 2).map(e => e.url)].join(" ")
    : undefined;
  const repeat = phoneRepeat(todo);
  const detailText = repeat ? repeat.detail + "\nRead the adopted rule on the owning computer before marking Done. Dismiss stops reminders for this repeat."
    : [todo.detail, githubOnlyNote].filter(Boolean).join("\n") || undefined;
  const steps = todo.items?.length
    ? todo.items.slice(0, 32).map(step => tuple(step.id, boundedText(step.text, 300), step.checked, step.prerequisite || undefined))
    : undefined;
  return tuple(
    todo.id,
    todo.backend,
    todo.threadId,
    thread.title ? boundedText(thread.title, 160) : undefined,
    projectLabel ? boundedText(projectLabel, 100) : undefined,
    boundedText(repeat?.title ?? todo.title, 200),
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

function todoRefusal(error: ThreadTodoError): ConnectRefusal {
  return error.code === "conflict" ? E.ERR_CONFLICT
    : error.code === "not_found" ? E.ERR_RESOURCE_NOT_FOUND : E.ERR_INVALID_REQUEST;
}

/** What a caller learns when an action fails. The message is for its operator. */
export function actionRefusal(error: unknown): { code: E; message?: string } {
  const message = error instanceof Error ? boundedText(error.message, 240) : undefined;
  if (error instanceof ThreadTodoError) {
    return { message, code: todoRefusal(error) };
  }
  if (error instanceof Error && "wireCode" in error && typeof error.wireCode === "number") {
    return { code: error.wireCode as E, message };
  }
  // A plain refusal states its code. Its text is for logs, not the phone.
  if (error instanceof Error && "code" in error && typeof error.code === "number") return { code: refusalCode(error) };
  return { code: E.ERR_INVALID_REQUEST, message };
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

function startingSnapshot(params: {
  requestId: string;
  localId: string;
  hash: Buffer;
  tag: string;
  target: ReadonlyMap<number, DetCbor>;
  acceptedAt: number;
  /** The steps, for a phone that asked. */
  stages?: readonly ThreadStartupStage[];
}) {
  const snapshot = tuple(
    params.requestId,
    params.localId,
    params.hash,
    "dispatching",
    params.acceptedAt,
    // The answer's own time dates the step that is still running.
    params.stages ? Math.min(Math.max(params.acceptedAt, Date.now()), params.acceptedAt + connectLifetimeMs) : params.acceptedAt,
    params.acceptedAt + connectLifetimeMs,
    undefined,
    undefined,
    undefined,
    params.tag,
    params.target,
  );
  const at = (ms: number) => Math.max(0, Math.round(ms));
  const steps = new Map(params.stages && [[receiptStagesField, params.stages.map(({ id, startedAt, endedAt, outcome }) =>
    tuple(id, at(startedAt), endedAt === undefined ? undefined : at(endedAt), outcome))]]);
  const epoch = createHash("sha256").update(encodeCbor(new Map([...snapshot, ...steps]))).digest().readBigUInt64BE();
  // The keys of a record go up, so the steps come after the snapshot.
  return new Map([...snapshot, [13, tuple(epoch, 0n)] as const, ...steps]);
}

type Collection = Parameters<Read>[0];
type FactoryBoard = { rows: readonly ConnectFactoryBoardRow[]; total: number };

/**
 * What an owner lets a phone do beyond reading and replying to threads. The
 * same code serves a phone paired here and one that a trusted gateway attests.
 */
export class ConnectActions {
  private readonly verifying = new Map<string, { pr: PrSummary; result: Promise<Observation | undefined> }>();
  private readonly collections = createCollectionService();
  // Only pre-admission diagnostics. Losing one cannot authorize a second effect.
  private readonly refused = new Map<string, { hash: Buffer; error: unknown; expires: number }>();
  // A phone following a slow start still needs its live diagnostic. Only
  // the durable receipt can establish completion or authorize this lookup.
  private readonly setupMessages = new Map<string, { threadId: string; message: string; expires: bigint }>();
  private readonly inFlight = new Map<string, RunningCommand>();

  /** An action reports the thread it changed, or nothing for the whole list. */
  constructor(private readonly port: ConnectActionsPort,
    private readonly changed: (backend?: string, threadId?: string) => void,
    private readonly monotonic = () => performance.now()) {}

  private async inventory(signal: AbortSignal) {
    const index = await this.port.index(signal);
    signal.throwIfAborted();
    return index;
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
      if (!this.port.verify || this.verifying.size >= 4) return;
      pending = this.port.verify(thread, pr, AbortSignal.timeout(7000))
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

  // Selectable projects, Scratch and providers for a new thread.
  async projects(caller: ConnectCaller, request: Collection, abort: AbortSignal, page: Parameters<Read>[2]) {
    // Only a v10 phone asks for launch settings, and only it can read them.
    const asked = request.scope_params instanceof Map && request.scope_params.has(2);
    const [index, backends, launch] = await Promise.all([
      this.inventory(abort),
      Promise.resolve(this.port.backends?.() ?? []),
      asked ? this.port.launch?.() : undefined,
    ]);
    abort.throwIfAborted();
    const seen = new Set<string>();
    const dirs = (index.directories ?? [])
      .filter(dir => dir.kind !== "unlinked" && dir.kind !== "workspace"
        && dir.localAvailability !== "unconfigured" && Boolean(dir.path))
      .map(dir => ({
        key: opaqueConnectProjectKey(dir.key),
        label: sanitizeProjectDisplayName(formatDirectoryDisplayLabel(dir), { projectKey: dir.key })
          ?? sanitizeProjectDisplayName(dir.label, { projectKey: dir.key })
          ?? FALLBACK_PROJECT_UNAVAILABLE_LABEL,
        defaultBackend: undefined as string | undefined,
        workspace: launch && directoryOffersWorktree(dir) ? launch.workspace : undefined,
        source: { key: dir.key, path: dir.path! },
      }))
      .filter(dir => {
        if (seen.has(dir.key)) return false;
        seen.add(dir.key);
        return true;
      })
      .sort((a, b) => a.label.localeCompare(b.label))
      .slice(0, 199);
    const environments = asked ? await this.port.environments?.(dirs.map(dir => dir.source)) : undefined;
    abort.throwIfAborted();
    let environmentBytes = maxEnvironmentBytes;
    const environmentCells = (key: string) => {
      const found = environments?.get(key);
      if (!found?.options.length) return [];
      const options = found.options.map(({ id, name }) => tuple(id, name));
      environmentBytes -= encodeCbor(options).length;
      // Past the limit the start still uses the one this computer opens on.
      return environmentBytes < 0 ? [] : [options, found.opens];
    };
    const rows = [
      tuple("scratch", SCRATCH_WORKSPACE_LABEL, "scratch"),
      ...dirs.map(dir => tuple(dir.key, boundedText(dir.label, 100), "project", dir.defaultBackend, dir.workspace,
        ...environmentCells(dir.source.key))),
    ];
    const backendRows = backends.slice(0, 32).flatMap(b => {
      const row = tuple(b.id, boundedText(b.label, 64), b.defaultModel);
      if (!asked) return [row];
      const options = launch?.providers.get(b.id);
      return options ? [row.set(4, launchRow(options))] : [];
    });
    const metadata = tuple(backendRows, backends[0]?.id);
    const snapshot = projectCollection(rows, 1n, undefined, { scope: tuple("roots", asked || undefined), metadata });
    abort.throwIfAborted();
    if (!caller.allows(3n)) return failure(E.ERR_SCOPE_DENIED);
    return this.collections.read("connect:" + caller.receipts, request, {
      ...deniedSources,
      [Id.PROJECT_DIRS]: () => ({
        ...snapshot, epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n,
      }),
    }, page, true);
  }

  private todoFeed(caller: ConnectCaller, request: Collection, page: Parameters<Read>[2],
    scope: DetCbor, rows: DetCbor[], total: number) {
    const snapshot = projectCollection(rows, 1n, undefined, { scope, metadata: tuple(total) });
    return this.collections.read("connect:" + caller.receipts, request, {
      ...deniedSources,
      [Id.THREAD_TODOS]: () => ({
        ...snapshot, epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n,
      }),
    }, page, true);
  }

  // The same bounded, schema-checked projection serves the phone and its
  // gateway-local voice call. No broader Agent tool is involved.
  async board(caller: ConnectCaller, signal: AbortSignal) {
    if (!caller.allows(3n) || !this.port.factoryBoard || !this.port.inbox) throw refusal(E.ERR_SCOPE_DENIED);
    const index = await this.inventory(signal);
    if (!caller.allows(3n)) throw refusal(E.ERR_SCOPE_DENIED);
    const page = await this.port.factoryBoard(index, this.port.inbox.todos(), signal);
    signal.throwIfAborted();
    if (!caller.allows(3n)) throw refusal(E.ERR_SCOPE_DENIED);
    let budget = 180 * 1024;
    const rows: DetCbor[] = [];
    for (const entry of page.rows) {
      if (rows.length === 100) break;
      const row = encodeValue(connectFactoryBoardRow, entry);
      budget -= encodeCbor(row).length;
      if (budget < 0) break;
      rows.push(row);
    }
    return { rows, total: Math.max(page.rows.length, page.total) };
  }

  // Open to-do cards, for one thread or for every thread on this computer.
  // CollectionRpc unwraps `tuple("thread", threadKey)` to `threadKey`.
  async todos(caller: ConnectCaller, request: Collection, abort: AbortSignal, page: Parameters<Read>[2]) {
    const scope = request.scope_params;
    if (!(scope instanceof Map) || !this.port.todos) return failure(E.ERR_SCOPE_DENIED);
    if (scope.get(1) === "feed" && scope.get(2) === "connect-factory-board") {
      const { rows, total } = await this.board(caller, abort);
      if (!caller.allows(3n)) return failure(E.ERR_SCOPE_DENIED);
      return this.todoFeed(caller, request, page, scope, rows, total);
    }
    const index = await this.inventory(abort);
    let list: readonly ThreadTodo[];
    const dreaming = scope.get(1) === "feed" && scope.get(2) === "connect-dreaming";
    if (dreaming || scope.get(1) === "feed" && scope.get(2) === "connect-factory") {
      if (!caller.allows(3n)) return failure(E.ERR_SCOPE_DENIED);
      // The normal feed enriches every card with provider defaults. Only
      // the reviewed Inbox item needs those settings here.
      const cards = this.port.inbox?.todos() ?? await this.port.todos.list();
      abort.throwIfAborted();
      if (!caller.allows(3n)) return failure(E.ERR_SCOPE_DENIED);
      if (dreaming && !this.port.dreaming) return failure(E.ERR_SCOPE_DENIED);
      const running = (id: string) => !!this.port.todos?.isRunning?.(id);
      const now = Date.now(), viewerOnly = this.port.startsThroughViewer?.();
      const factory = factoryFeed(index, dreaming ? [] : cards,
        this.port.factoryRuns?.() ?? [], running, opaqueConnectProjectKey, now, viewerOnly);
      const feed: import("@pwragent/shared/contracts/pwf3-registry").ConnectDreamingRow[] = dreaming
        ? [...dreamingFeed(index, cards, this.port.dreaming!(cards), running, opaqueConnectProjectKey, now, viewerOnly), ...factory]
        : factory;
      // Prefer proposals and holds ahead of recent thread activity. Leave room
      // for the collection envelope even for multibyte titles and checklists.
      const rows: DetCbor[] = [];
      let budget = 180 * 1024;
      for (const entry of feed) {
        const row = tuple(entry.kind, entry.title, entry.projectKey, entry.project, entry.updatedAt,
          entry.detail, entry.todoId, entry.state, entry.steps, entry.until,
          entry.scope, entry.source, entry.count, entry.coverage,
          entry.child && tuple(entry.child.threadId, entry.child.backend), entry.scanScopes);
        budget -= encodeCbor(row).length;
        if (budget < 0 || rows.length === 100) break;
        rows.push(row);
      }
      if (!caller.allows(3n)) return failure(E.ERR_SCOPE_DENIED);
      return this.todoFeed(caller, request, page, scope, rows, feed.length);
    }
    if (scope.get(1) === "feed" && scope.get(2) === "connect") {
      list = await this.port.todos.list();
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
      list = await this.port.todos.list({ backend, threadId });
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
    const rows = openTodos.slice(0, 100).map(({ item, thread }) => connectTodoRow(item, thread, this.port.todos!));
    const snapshot = projectCollection(rows, 1n);
    abort.throwIfAborted();
    if (!caller.allows(3n)) return failure(E.ERR_SCOPE_DENIED);
    return this.collections.read("connect:" + caller.receipts, request, {
      ...deniedSources,
      [Id.THREAD_TODOS]: () => ({
        ...snapshot, epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n,
      }),
    }, page, true);
  }

  // Check one attached review with its forge. Never fetches any other URL.
  async review(caller: ConnectCaller, request: Collection, abort: AbortSignal, page: Parameters<Read>[2]) {
    const scope = record(request.scope_params);
    const key = record(scope.get(3)), selector = record(scope.get(4));
    const thread = findLocalNavigationThread(await this.inventory(abort), string(key.get(2)), string(key.get(1)));
    const linked = thread && attachment(thread, selector);
    if (!linked) return failure(E.ERR_SCOPE_DENIED);
    // The navigation index can stay unchanged across registry updates.
    const before = await this.port.canonicalReview(linked, abort);
    abort.throwIfAborted();
    if (!caller.allows(3n) || (before && !sameReview(before, linked))) return failure(E.ERR_SCOPE_DENIED);
    const observation = before && await this.verify(thread, before, abort);
    const latest = await this.inventory(abort);
    const current = findLocalNavigationThread(latest, thread.source, thread.id);
    const attached = current && attachment(current, selector);
    if (!current || !attached || attached.url !== linked.url) return failure(E.ERR_SCOPE_DENIED);
    const after = await this.port.canonicalReview(attached, abort);
    if (after && !sameReview(after, attached)) return failure(E.ERR_SCOPE_DENIED);
    const valid = observation && before && after && sameStatus(before, after)
      && sameReview(observation.pr, after);
    const row = threadRow({ ...current, prs: [valid ? observation.pr : after ?? attached] }, latest,
      latest.evaluatedAt ?? Date.now(), "exact");
    const snapshot = projectCollection([row], 1n, undefined,
      valid ? { scope, metadata: tuple(observation.fetchedAt) } : undefined);
    abort.throwIfAborted();
    if (!caller.allows(3n)) return failure(E.ERR_SCOPE_DENIED);
    return this.collections.read("connect:" + caller.receipts, request, {
      ...deniedSources, [Id.THREAD_LIST]: () => ({ ...snapshot, epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n }),
    }, page, true);
  }

  /** Run one action at most once per request ID, or look up its receipt. */
  async command(tag: ConnectActionTag, dispatch: boolean, args: ReturnType<typeof record>, caller: ConnectCaller) {
    if (!this.port.actionReceipts || !caller.allows(15n)
      || (tag === "thread.create" ? !this.port.prepareThread || !this.port.backends : !this.port.todos)) {
      throw refusal(E.ERR_SCOPE_DENIED);
    }
    const command = dispatch ? validatePwf3Request("command.dispatch", args) : undefined;
    const identity = command ? commandIdentity(command) : validatePwf3Request("command.receipt", args);
    if (identity.tag !== tag || identity.callerScope !== undefined || identity.owner !== caller.owner) throw refusal(E.ERR_SCOPE_DENIED);
    const request: ConnectActionRequest = identity;
    const { requestId } = request;
    if (!hostId.test(requestId)) throw refusal(E.ERR_INVALID_REQUEST);
    const target = record(args.get((dispatch ? dispatchKeys : lookupKeys).target));
    const cacheKey = actionIdentity(caller.receipts, request);
    const receipts = receiptOperation(() => this.port.actionReceipts!());
    const pending = this.inFlight.get(cacheKey);
    const targetBytes = Buffer.from(encodeCbor(target));
    const failed = this.refused.get(cacheKey);
    // Until this handler claims the request, another handler can win with
    // different input or a different target. Its receipt takes precedence.
    if (!command) {
      const existing = pending?.running && pending.claimed
        ? undefined : receiptOperation(() => receipts.lookup(cacheKey, request));
      if (existing) {
        const setup = this.setupMessages.get(cacheKey);
        if (existing.tag === "thread.create" && existing.result?.codexEnvironmentStartupFailure && setup
          && setup.expires === existing.expiresAtMs && setup.threadId === existing.result.threadId) {
          const result = existing.result;
          return recovered({ ...existing, result: { ...result,
            codexEnvironmentStartupFailure: { ...existing.result.codexEnvironmentStartupFailure, message: setup.message },
          } });
        }
        return recovered(existing);
      }
      if (pending && !pending.target.equals(targetBytes)) throw refusal(E.ERR_CONFLICT);
      if (pending?.running) return pending.running(args.has(lookupStagesField));
      if (failed && failed.expires > Date.now()) throw failed.error;
      throw refusal(E.ERR_RESOURCE_NOT_FOUND);
    }
    const createdAt = Number(command.createdAtMs);
    const input = record(args.get(dispatchKeys.typedInput));
    const digest = createHash("sha256").update(encodeCbor(dispatchHashInput(command))).digest();
    if (!digest.equals(command.payloadHash) || !Number.isSafeInteger(createdAt)) throw refusal(E.ERR_INVALID_REQUEST);
    const lookup = () => receiptOperation(() => receipts.lookup(cacheKey, request, digest));
    const existing = pending?.claimed ? undefined : lookup();
    if (existing) return recovered(existing);
    if (pending && !pending.hash.equals(digest)) throw refusal(E.ERR_CONFLICT);
    if (pending) return this.answer(pending, caller, lookup);
    if (failed && failed.expires > Date.now() && !failed.hash.equals(digest)) throw refusal(E.ERR_CONFLICT);
    // A phone that chooses its settings also follows a slow start's receipt.
    const choice = command.tag === "thread.create" ? launchChoice(command.typedInput) : undefined;
    const follows = choice !== undefined;
    if (this.inFlight.size >= maxActions) {
      if (!follows) throw refusal(E.ERR_OVERLOADED_BUSY);
      throw Object.assign(new Error("This computer is busy with other actions. Try again shortly."),
        { wireCode: E.ERR_OVERLOADED_BUSY });
    }

    // Decouple accepted in-flight mutation from the first stream's abort signal
    // so an idempotent retry coalesced onto `inFlight` still settles cleanly.
    const budget = command.tag === "todo.action" && command.typedInput.voiceStart ? 120_000 : preparationMs;
    const deadline = this.monotonic() + budget;
    const controller = new AbortController();
    const opSignal = controller.signal;
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const error = refusal(E.ERR_DEADLINE_EXCEEDED);
      timeout.reject(error);
      controller.abort(error);
    }, budget);
    const acceptedAt = Date.now();
    let following = false;
    let attemptedClaim = false;
    let work: CommandWork | undefined;
    let terminalRefusal: ThreadTodoError | undefined;
    let stages: ConnectThreadStart["stages"];
    const slow = Promise.withResolvers<void>();
    const claim = () => {
      if (opSignal.aborted || this.monotonic() >= deadline) throw refusal(E.ERR_DEADLINE_EXCEEDED);
      if (!caller.allows(15n)) throw refusal(E.ERR_SCOPE_DENIED);
      // From this point only the durable claim governs the effect. Its
      // completion can take longer than the preparation deadline.
      clearTimeout(timer);
      attemptedClaim = true;
      const admission = receiptOperation(() => receipts.claim(cacheKey, request, digest, createdAt, acceptedAt));
      if (admission.prior) return recovered(admission.prior);
      work = admission.work;
    };
    const complete = (result: Map<number, DetCbor>) => recovered(receipts.complete(work!, { result }));
    const execute = async (): Promise<Map<number, DetCbor>> => {
      if (command.tag === "thread.create") {
        if (command.target.owner !== caller.owner) throw refusal(E.ERR_SCOPE_DENIED);
        const { backend: backendRaw, projectKey: projectKeyRaw } = command.typedInput;
        const availableBackends = await this.port.backends!();
        opSignal.throwIfAborted();
        if (!isAppServerBackendKind(backendRaw) || !availableBackends.some(b => b.id === backendRaw)) {
          throw Object.assign(new Error("Selected provider is unavailable on this computer."), { wireCode: E.ERR_INVALID_REQUEST });
        }
        const model = command.typedInput.model?.trim() || undefined;
        const title = boundedText(command.typedInput.title?.trim() ?? "", 200) || undefined;
        const worktree = choice?.workMode === "worktree";
        let cwd: string | undefined;
        let project: { key: string; label?: string } | undefined;
        if (projectKeyRaw && projectKeyRaw !== "scratch") {
          const index = await this.inventory(opSignal);
          const dir = (index.directories ?? []).find(candidate =>
            opaqueConnectProjectKey(candidate.key) === projectKeyRaw && candidate.kind !== "unlinked" && candidate.kind !== "workspace"
            && candidate.localAvailability !== "unconfigured" && Boolean(candidate.path));
          if (!dir?.path) {
            throw Object.assign(new Error("Selected project is unavailable on this computer."), { wireCode: E.ERR_SCOPE_DENIED });
          }
          if (worktree && !directoryOffersWorktree(dir)) {
            throw Object.assign(new Error("This project can’t start a worktree now. Choose Local."), { wireCode: E.ERR_INVALID_REQUEST });
          }
          cwd = dir.path;
          project = dir;
        } else if (worktree) {
          throw Object.assign(new Error("Scratch has no worktrees. Choose Local."), { wireCode: E.ERR_INVALID_REQUEST });
        }
        if (!caller.allows(15n)) {
          throw Object.assign(new Error("Send permission revoked"), { wireCode: E.ERR_SCOPE_DENIED });
        }
        const start = await this.port.prepareThread!({
          backend: backendRaw,
          projectKey: project?.key,
          projectLabel: project?.label,
          cwd,
          model,
          title,
          ...(choice ? { choice } : {}),
        });
        const prior = claim();
        if (prior) return prior;
        if (start.stages) {
          stages = start.stages;
          slow.resolve();
        }
        // Use the same typed owner handler as native peers with only the prepared
        // creation port installed. Retain the principal's original durable claim.
        const progress = await commandHandlers["thread.create"]({
          async threadCreate(_target, _input, context) {
            context.recheck?.();
            const { threadId, backend, executionMode, setupFailure } = await start();
            return { state: "completed", outcome: "completed", result: {
              threadId, backend, executionMode,
              ...(setupFailure && { codexEnvironmentStartupFailure: {
                ...setupFailure, message: boundedText(setupFailure.message, 500) || "Setup failed.",
              } }),
            } };
          },
        }, command, {
          authenticatedOrigin: caller.origin ?? caller.receipts, callerNamespace: caller.receipts,
          grants: 15n, role: Pwf3PeerRole.client,
          recheck() { if (!caller.allows(15n)) throw refusal(E.ERR_SCOPE_DENIED); },
        }, work!);
        this.changed();
        const created = progress.result;
        if (!created || progress.state !== "completed" || progress.outcome !== "completed") throw unconfirmed();
        const result = encodeValue(commands["thread.create"].result, created);
        const receipt = receipts.complete(work!, { result });
        if (following && created.codexEnvironmentStartupFailure) {
          this.setupMessages.set(cacheKey, { threadId: created.threadId,
            message: created.codexEnvironmentStartupFailure.message, expires: receipt.expiresAtMs });
          if (this.setupMessages.size > 128) this.setupMessages.delete(this.setupMessages.keys().next().value!);
        }
        return recovered(receipt);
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
      if (!thread || !caller.allows(15n)) {
        throw Object.assign(new Error("Thread unavailable"), { wireCode: E.ERR_SCOPE_DENIED });
      }
      const itemId = string(input.get(1));
      const revision = parseTodoRevisionMs(input.get(2));
      if (revision === undefined) {
        throw Object.assign(new Error("Invalid card revision"), { wireCode: E.ERR_INVALID_REQUEST });
      }
      const todos = this.port.todos!;
      const run = async <T>(operation: () => Promise<T>) => {
        try {
          return await operation();
        } catch (error) {
          if (error instanceof ThreadTodoError) {
            receipts.complete(work!, { refused: todoRefusal(error) });
            terminalRefusal = error;
          }
          throw error;
        }
      };
      let result: Map<number, DetCbor>;
      if (tag === "todo.resolve") {
        const reopen = input.get(todoReopenField);
        if (reopen !== undefined && reopen !== true) {
          throw Object.assign(new Error("Invalid to-do change"), { wireCode: E.ERR_INVALID_REQUEST });
        }
        const prior = claim();
        if (prior) return prior;
        const res = await run(() => todos.resolve({
          id: itemId, backend: backendRaw, threadId, revision, status: reopen ? "open" : "dismissed",
        }));
        result = tuple(todoRevisionBytes(res.updatedAt));
      } else if (tag === "todo.check") {
        const sep = itemId.indexOf(":");
        const checked = input.get(3);
        if (sep <= 0 || sep === itemId.length - 1 || typeof checked !== "boolean") {
          throw Object.assign(new Error("Invalid checklist item"), { wireCode: E.ERR_INVALID_REQUEST });
        }
        const todoId = itemId.slice(0, sep);
        const stepId = itemId.slice(sep + 1);
        const prior = claim();
        if (prior) return prior;
        const res = await run(() => todos.check({ id: todoId, stepId, backend: backendRaw, threadId, revision, checked }));
        result = tuple(todoRevisionBytes(res.updatedAt));
      } else if (tag === "todo.deploy") {
        const url = string(input.get(3));
        const prior = claim();
        if (prior) return prior;
        const res = await run(() => todos.approveCi({ id: itemId, backend: backendRaw, threadId, revision, url }));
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
        const ref = command.tag === "todo.action" && command.typedInput.voiceStart;
        const phoneStart = ref && caller.bindStart?.(ref);
        if (ref && (!phoneStart || ref.operation !== requestId || !start || start.executionMode !== "default"
          || start.nativeAccessMode !== "none")) throw refusal(E.ERR_SCOPE_DENIED);
        const prior = claim();
        if (prior) return prior;
        const res = await run(() => todos.runAction({ id: itemId, backend: backendRaw, threadId, revision, actionId, start,
          ...(phoneStart && { phoneStart }) }));
        const started = res.startedThread ? tuple(
          res.startedThread.backend,
          res.startedThread.threadId,
          res.startedThread.instanceId,
          res.startedThread.instanceLabel ? boundedText(res.startedThread.instanceLabel, 120) : undefined,
          res.startedThread.setupFailure ? setupLabel(res.startedThread.setupFailure) : undefined,
        ) : undefined;
        result = tuple(todoRevisionBytes(res.updatedAt), started, res.result ? boundedText(res.result, 1000) : undefined);
      }
      this.changed(backendRaw, threadId);
      return complete(result);
    };

    this.refused.delete(cacheKey);
    const completion = Promise.race([execute(), timeout.promise]).catch((error: unknown) => {
      if (work && (!terminalRefusal || error !== terminalRefusal)) throw unconfirmed();
      if (!attemptedClaim) {
        // A competing handler may have won while this one was preparing.
        if (!caller.allows(15n)) throw refusal(E.ERR_SCOPE_DENIED);
        const prior = lookup();
        if (prior) return recovered(prior);
      }
      if (follows && !work) {
        this.refused.set(cacheKey, { hash: digest, error, expires: acceptedAt + connectLifetimeMs });
        if (this.refused.size > 128) this.refused.delete(this.refused.keys().next().value!);
      }
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      this.inFlight.delete(cacheKey);
    });
    const job: RunningCommand = {
      hash: digest, target: targetBytes,
      get claimed() { return work !== undefined; },
      wait: follows ? launchWait(completion, slow.promise) : () => completion,
      ...(follows ? { running: (ask = false) => {
        following = true;
        return startingSnapshot({ requestId, localId: caller.owner, hash: digest, tag, target, acceptedAt,
          ...(ask && { stages: stages?.() ?? [] }) });
      } } : {}),
    };
    this.inFlight.set(cacheKey, job);
    return this.answer(job, caller, lookup);
  }

  /** The result, or for a new thread that takes a while, that it is still starting. */
  private async answer(job: RunningCommand, caller: ConnectCaller, lookup: () => Receipt | undefined) {
    const result = await job.wait().catch((error: unknown) => {
      // Once claimed, loss of the caller's grant cannot prove there was no effect.
      if (!caller.allows(15n)) throw job.claimed ? unconfirmed() : refusal(E.ERR_SCOPE_DENIED);
      // A replacement session can still read the winner when the session
      // that began preparation has disconnected. Never inherit its grant.
      if (!job.claimed && refusalCode(error) === E.ERR_SCOPE_DENIED) {
        const prior = lookup();
        if (prior) return recovered(prior);
      }
      throw error;
    });
    if (!caller.allows(15n)) {
      if (result || job.claimed) throw unconfirmed();
      throw refusal(E.ERR_SCOPE_DENIED);
    }
    if (result) return result;
    if (!job.claimed) {
      const prior = lookup();
      if (prior) return recovered(prior);
    }
    return job.running!();
  }
}
