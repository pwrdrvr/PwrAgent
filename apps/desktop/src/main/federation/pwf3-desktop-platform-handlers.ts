import { summarizeThreadAgentChange } from "@pwragent/shared/navigation-state";
import { parentReply } from "@pwragent/shared/contracts/pwf3-placement";
import { stageIntakeAttachments } from "./federation-turn-input-attachments";
import type {
  CompactThreadResponse, ControlThreadTurnRecoveryRequest, ControlThreadTurnRecoveryResponse, StartReviewRequest, StartReviewResponse,
} from "@pwragent/shared/contracts/agent";
import { authenticateClaudeReviewSource } from "./review-source";
import { stripVTControlCharacters } from "node:util";
import { randomBytes } from "node:crypto";
import { basename, join, relative, sep } from "node:path";
import { readCodexEnvironmentActionRuns } from "@pwragent/shared/codex-environment-action-runs";
import { threadTodoMessageOriginFromUnknown } from "@pwragent/shared/contracts/thread-todos";
import { authenticateMessageOrigin } from "@pwragent/federation/federation-message-origin";
import { CommandError, wallDeadline, type CommandWork } from "@pwragent/owner-core/pwf3-command-receipts";
import type { CallMcpAppToolRequest, ReadMcpAppRequest } from "@pwragent/shared/contracts/agent";
import { mcpConnectionsForPeer, type McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { NavigationLaunchpadAgent } from "@pwragent/shared/contracts/navigation";
import type { AppServerListSkillsResponse, AppServerThreadMessageOrigin, AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import type { ListOperatorRequestsResponse } from "@pwragent/shared/contracts/operator-requests";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  ptyStreamAck, workspacePageError, type commands, type queries, type ReplayCursor, type ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import { factoryPeerLocalItemsResponse } from "@pwragent/shared/contracts/pwf3-factory-reads";
import { encodeValue, projectValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import type { AgentNotificationsSnapshot } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { projectCodexEnvironmentRuntimeForWire } from "../app-server/pwf3-owner-projections";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ClaudeTurnActiveError } from "../claude/claude-backend";
import { ThreadSettingsConflict } from "../app-server/thread-settings-state";
import type { OwnerContext, QueryResult } from "../app-server/pwf3-domain-dispatch";
import type { DesktopOwnerStorage } from "../storage/desktop-overlay-store";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { destinationOperation, packDestination } from "./pwf3-destinations";
import type { FederationMessagingDestinationOperation, FederationMessagingDestinationResult } from "./federation-messaging-tools";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import { local, page, revision, omitUndefinedFields, type DesktopServices, type PlatformReads, type PlatformWrites } from "./pwf3-desktop-domain-adapter";
import { runReviewedTodoStart, type ReviewedTodoWorkflow } from "./pwf3-todo-start";
import type { ChangeTarget, createDesktopEventPublisher } from "./pwf3-desktop-event-publisher";
import { projectReply } from "../app-server/pwf3-reply-drift";
import type { FederationPtyService } from "./federation-pty-service";

type Thread = ReturnType<typeof local>;
type BackendOperation<K extends keyof import("./federation-backend-bridge").FederationBackendOperations> =
  NonNullable<import("./federation-backend-bridge").FederationBackendOperations[K]>;
type Read = OwnerContext & { signal: AbortSignal };
type Write = OwnerContext & CommandWork;
type Selector<K extends keyof typeof queries> = Infer<(typeof queries)[K]["selector"]>;
type Input<K extends keyof typeof commands> = Infer<(typeof commands)[K]["input"]>;
type Result<K extends keyof typeof commands> = Infer<(typeof commands)[K]["result"]>;
const previousFactoryItems = factoryPeerLocalItemsResponse(false);

export type TodoScope = Selector<"todo.review">;
type FileEntry = { path: string; size: number | bigint };
type Status = { id: string; status: string; version: string | number };
type Policy = { enabled: boolean; version: string | number };
type Allocation = Selector<"checkout.status">;
type Session = Result<"pty.open">;
type Usage = Pick<ThreadUsageLineRecord, "inputTokens" | "outputTokens" | "totalCostMicros">;
type Change<T> = (request: T, caller: Write) => Promise<boolean>;
type PlacementChange<K extends keyof typeof commands, T> =
  (input: T & Input<K>, caller: Write) => Promise<NonNullable<Result<K>["placementResult" & keyof Result<K>]>>;
type ThreadChange<K extends keyof typeof commands> = Change<Thread & Input<K>>;
type TodoChange<K extends keyof typeof commands> = Change<{ scope: TodoScope } & Input<K>>;
type RunChange<K extends keyof typeof commands> = Change<{ runId: string } & Input<K>>;
type Destination = Selector<"messaging.binding">;
type List<T> = Promise<readonly T[]>;
type Pr = QueryResult<"git.forge">["items"][number];
type Item = QueryResult<"research.readItem">;
type Lifecycle = QueryResult<"admin.update">["typedState"];

// Owner ports, grouped by the service holding the authority. A mutation
// returns false only for a confirmed refusal. A lost acknowledgement throws
// and CommandReceipts records uncertainty. Never send a wire envelope to a
// service or attach a requester's signal to admitted work.
export interface DesktopPlatformServices extends DesktopServices {
  ownerState?: (topic: "identity" | "shutdown" | "star_map", after?: string) =>
    QueryResult<"owner.watch">["typedState"] | Promise<QueryResult<"owner.watch">["typedState"]>;
  work?: ReturnType<typeof import("./pwf3-owner-work").ownerWork>;
  // State ports return only local, viewer-authorized rows. The connection
  // lifetime outlives individual RPCs, and ends all of its replay producers.
  snapshots?: {
    publisher: Pick<ReturnType<typeof createDesktopEventPublisher>, "capture" | "visible">;
    lifetime(viewer: string): AbortSignal | undefined;
    operator(caller: Read): Promise<QueryResult<"operator.state">["typedState"]>;
    notifications(caller: Read): Promise<QueryResult<"notifications.state">["typedState"]>;
    factory(projectKey: string, caller: Read): Promise<QueryResult<"factory.state">["typedState"]>;
    checkout(resourceId: string, caller: Read): Promise<QueryResult<"checkout.state">["typedState"]>;
  };
  analyzeTools?: (thread: ReturnType<typeof local>) => Promise<import("@pwragent/shared/contracts/tool-output-incidents").AnalyzeThreadToolHistoryResponse>;
  overlay: Pick<DesktopOwnerStorage, "getThreadOverlayState" | "readThreadToolAccounting">;
  registry: DesktopServices["registry"] & Pick<DesktopBackendRegistry,
    "inspectTokenMiserOutput" | "accessAgentMemorySettings" | "setThreadAgent"
    | "readMcpApp" | "callMcpAppTool" | "previewThreadRewind" | "rewindThread"
    | "locateQueuedEntry" | "getQueuedTurnsForThread" | "updateQueuedTurnInput" | "cancelQueuedTurnWithDisposition"
    | "releaseQueuedTurnWithDisposition" | "moveQueuedTurn" | "setQueuedTurnPaused" | "stopSubAgent"
    | "setThreadCheckoutHibernation" | "stopCodexEnvironmentAction" | "setThreadExecutionMode" | "validateThreadSettingsChange">;
  workspacePage?(selector: Selector<"navigation.workspace">, caller: Read): Promise<QueryResult<"navigation.workspace">>;
  launchpadConfig?(selector: Selector<"navigation.launchpad">, caller: Read): Promise<QueryResult<"navigation.launchpad">>;
  searchMetadata?(selector: Selector<"search.metadata">, caller: Read): Promise<QueryResult<"search.metadata">>;
  recordCreation?(authority: NonNullable<OwnerContext["threadAuthority"]>, created: ThreadKey): void;
  replaceQueuedMessage?: import("./federation-backend-bridge").FederationBackendOperations["replaceQueuedMessage"];
  launchpadInput?(caller: Write, dirId: string, text: string, refs: NonNullable<Input<"launchpad.materialize">["resources"]>):
    Promise<AppServerTurnInputItem[]>;
  filePush?(caller: Write, ref: Input<"file.push">["ref"]): Promise<Result<"file.push">>;
  files: {
    resolve?(selector: Selector<"files.resolve">, caller: Read): Promise<QueryResult<"files.resolve">>;
    listSkills(request: import("@pwragent/shared/contracts/normalized-app-server").AppServerListSkillsRequest,
      caller: Read): Promise<AppServerListSkillsResponse>;
    references(): Promise<{ files: { path: string; label: string }[] }>;
    recent(thread: Thread, caller: Read): List<FileEntry>;
    browse(thread: Thread, path: string, caller: Read): List<FileEntry>;
    record: ThreadChange<"files.record">;
    size(thread: Thread, path: string, caller: Read): Promise<number>;
  };
  ledger?: (thread: Thread) => Promise<NonNullable<QueryResult<"usage.pricing">["pricing"]>>;
  familyPricing?: (request: import("@pwragent/shared/thread-family-pricing").ReadThreadFamilyPricingRequest) =>
    Promise<import("@pwragent/shared/thread-family-pricing").ReadThreadFamilyPricingResponse>;
  usage: {
    activity(thread: Thread, caller: Read): List<Usage>;
    pricing(thread: Thread, caller: Read): Promise<Usage>;
    readWindow?(request: NonNullable<Selector<"usage.activity">["window"]>): Promise<NonNullable<QueryResult<"usage.activity">["report"]>>;
    analyze?(request: Thread & NonNullable<Selector<"usage.analysis">["options"]>): Promise<NonNullable<QueryResult<"usage.analysis">["report"]>>;
  };
  mcp: {
    listConnections(): Promise<McpConnectionStatus[]>;
    // App bindings are minted for a specific viewer and invocation.
    resolve(viewer: string, appId: string): ReadMcpAppRequest | undefined;
    reload(caller: Write, thread?: Thread): Promise<boolean>;
  };
  workspace: {
    launchpad(dirId: string, caller: Read): Promise<{ command: string; path: string }>;
    remove: PlacementChange<"directory.remove", { dirId: string }>;
    archive: PlacementChange<"directory.archive", { dirId: string }>;
    seen: PlacementChange<"directory.seen", { dirId: string }>;
    settle: PlacementChange<"directory.settle", { dirId: string }>;
    ensure(request: Parameters<BackendOperation<"ensureDirectoryLaunchpad">>[0]): Promise<NonNullable<Result<"launchpad.ensure">["ensured"]>>;
    attach: BackendOperation<"attachDirectoryToThread">;
    detach: BackendOperation<"detachDirectoryFromThread">;
    materialize(request: Omit<Input<"launchpad.materialize">, "resources" | "messageOrigin"> & {
      dirId: string; messageOrigin?: AppServerThreadMessageOrigin; resolveInput?: () => Promise<AppServerTurnInputItem[]>;
    }, caller: Write): Promise<Result<"launchpad.materialize"> | false>;
    manage: BackendOperation<"manageLaunchpadCreation">;
    available(dirId: string, caller: Read): Promise<boolean>;
  };
  placement: {
    releaseAttention(lease: string, caller: Write): Promise<boolean>;
    archive: PlacementChange<"thread.archive", Thread>;
    restore: PlacementChange<"thread.restore", Thread>;
    undoArchive: PlacementChange<"thread.undoArchive", Thread>;
    react: ThreadChange<"thread.reaction">;
    pin: Change<Thread & { pinned: boolean; rank?: string }>;
    undo: PlacementChange<"thread.undoPlacement", Thread>;
    reorderThreads: PlacementChange<"thread.reorderPins", { projectKey: string }>;
    reorderDirectories: PlacementChange<"directory.reorderPins", object>;
    mount: BackendOperation<"mountRemoteChild">;
    parent: BackendOperation<"setThreadParent">;
    mutate: BackendOperation<"mutateThreadParentV1">;
    order: BackendOperation<"updateSubthreadOrder">;
    collapse: BackendOperation<"setSubthreadsCollapsed">;
  };
  turns: {
    // Use the exact revision advertised by the owner's queue projection.
    queueRevision(thread: Thread, entry: string): Uint8Array | undefined;
    latestTurnId(thread: Thread): string | undefined;
    messageId(thread: Thread, turnId: string): Promise<string | undefined>;
    recover(request: ControlThreadTurnRecoveryRequest): Promise<ControlThreadTurnRecoveryResponse>;
    review(request: StartReviewRequest): Promise<StartReviewResponse>;
    control: BackendOperation<"controlActiveTurn">;
    dismissFailed: BackendOperation<"dismissFailedSubAgents">;
    compact(request: Thread): Promise<CompactThreadResponse>;
    schedule(request: Thread & Input<"schedule.upsert">, caller: Write): Promise<string | undefined>;
    cancel: ThreadChange<"schedule.cancel">;
    run: ThreadChange<"schedule.run">;
    execution: BackendOperation<"setThreadExecutionMode">;
    queueExecution: BackendOperation<"queueThreadExecutionMode">;
    cancelExecution: BackendOperation<"cancelThreadExecutionModeQueue">;
    option: BackendOperation<"setAcpSessionRuntimeOption">;
    agent(agentId: string, caller: Write): NavigationLaunchpadAgent | undefined;
    decide: BackendOperation<"submitServerRequest">;
    guardian: BackendOperation<"approveGuardianDeniedAction">;
    continueEnvironment: BackendOperation<"continueThreadEnvironmentStartup">;
    acknowledgeEnvironment: BackendOperation<"acknowledgeThreadEnvironmentFailure">;
    dependency: Change<Thread & Extract<Input<"dependency.write">, { action: string }>>;
    manageDependency(request: Thread & Extract<Input<"dependency.write">, { dependencyMutation: unknown }>["dependencyMutation"],
      caller: Write): Promise<NonNullable<Result<"dependency.write">["dependencyReply"]>>;
  };
  git: {
    readForge?(input: NonNullable<Selector<"git.forge">["forgeRead"]>, caller: Read):
      Promise<NonNullable<QueryResult<"git.forge">["forgeReply"]>>;
    pulls(projectKey: string, caller: Read): List<Pr>;
    review?(input: Selector<"git.review">, caller: Read): Promise<QueryResult<"git.review">>;
    preflight(pull: Selector<"git.preflight">, caller: Read): Promise<QueryResult<"git.preflight">>;
    heldWakes: BackendOperation<"listProjectHeldWakeups">;
    drift: BackendOperation<"checkThreadBranchDrift">;
    plan: BackendOperation<"readThreadCommitPushPlan">;
    unpublished: BackendOperation<"listWorktreeUnpublishedCommits">;
    patch: BackendOperation<"getWorktreeUnpublishedCommitDiff">;
    commits(dirId: string, caller: Read): List<QueryResult<"git.commits">["items"][number]>;
    diff(dirId: string, base: string, head: string, caller: Read): List<{ path: string; patch: string }>;
    lock: BackendOperation<"readThreadWorktreeLock">;
    detach: BackendOperation<"detachThreadPullRequest">;
    autoDispatch: BackendOperation<"setThreadPrAutoDispatch">;
    cancelDispatch: BackendOperation<"cancelThreadPrAutoDispatch">;
    dispatch: BackendOperation<"sendThreadPrAutoDispatchNow">;
    watch: BackendOperation<"manageThreadPrWatchesV1">;
    automation: BackendOperation<"setProjectForgeAutomation">;
    resolveWake: BackendOperation<"resolveProjectHeldWakeups">;
    merge(request: Infer<(typeof commands)["git.merge"]["target"]> & Input<"git.merge">,
      caller: Write): Promise<Result<"git.merge">>;
    squashMerge(request: Infer<(typeof commands)["git.squashMerge"]["target"]> & Input<"git.squashMerge">,
      caller: Write): Promise<Result<"git.squashMerge"> | undefined>;
    expectBranch: BackendOperation<"updateThreadExpectedBranch">;
    retainDrift: BackendOperation<"retainThreadBranchDrift">;
    switchBranch: BackendOperation<"switchThreadBranch">;
    draft: BackendOperation<"draftThreadCommitMessage">;
    commitPush: BackendOperation<"commitAndPushThread">;
    handoff: BackendOperation<"handoffThreadWorkspace">;
    recreate: BackendOperation<"recreateThreadWorktree">;
    moveMain: BackendOperation<"moveThreadToMainCheckout">;
    remove: BackendOperation<"removeLockedThreadWorktrees">;
  };
  pty: DesktopServices["pty"] & {
    service: DesktopServices["pty"]["service"] & Pick<FederationPtyService, "snapshot"> & Partial<Pick<FederationPtyService, "ack">>;
    sessions(viewer: string, thread?: Thread): Iterable<Session>;
    rename?: Change<{ sessionId: string } & Input<"pty.rename">>;
    state(viewer: string, session: string, lease: string): QueryResult<"pty.state">;
    open(input: Input<"pty.open">, caller: Write): Promise<Session>;
    detach: Change<{ sessionId: string } & Input<"pty.detach">>;
    reattach: Change<{ sessionId: string } & Input<"pty.reattach">>;
  };
  streams: {
    open(serviceId: string, input: Input<"tcp.open">, caller: Write): Promise<Result<"tcp.open">>;
    close(serviceId: string, input: Input<"tcp.close">, caller: Write): Promise<boolean>;
  };
  todos: {
    reviews(scope: TodoScope, caller: Read): List<ThreadReview>;
    environment(thread: Thread, caller: Read): Promise<Status>;
    autoFix(thread: Thread, caller: Read): Promise<Policy>;
    write: TodoChange<"todo.write">;
    review: TodoChange<"todo.review">;
    resolve: TodoChange<"todo.resolve">;
    batch: TodoChange<"todo.batch">;
    check: TodoChange<"todo.check">;
    project: TodoChange<"todo.project">;
    access: TodoChange<"todo.access">;
    action: TodoChange<"todo.action">;
    reviewedStart: ReviewedTodoWorkflow;
    plan: TodoChange<"todo.plan">;
    disarm: TodoChange<"todo.disarm">;
    deploy: TodoChange<"todo.deploy">;
    acknowledge(feedId: string, sequence: bigint, caller: Write): Promise<boolean>;
  };
  operator: {
    requests(thread: Thread, filter: Selector<"operator.requests">["filter"], caller: Read): Promise<ListOperatorRequestsResponse>;
    reply: ThreadChange<"operator.reply">;
  };
  notifications: {
    snapshot(thread: Thread, caller: Read): Promise<AgentNotificationsSnapshot>;
    seen: ThreadChange<"notifications.seen">;
    dismiss: ThreadChange<"notifications.dismiss">;
    manage: ThreadChange<"notifications.manage">;
  };
  handoff: {
    prepare(input: Input<"handoff.prepare">, caller: Write): Promise<Result<"handoff.prepare">>;
    send(input: Thread & Input<"handoff.send">, caller: Write): Promise<Result<"handoff.send">>;
    import(input: Input<"handoff.import">, caller: Write): Promise<Result<"handoff.import">>;
  };
  messaging: {
    resolve?(operation: FederationMessagingDestinationOperation, caller: Read | Write): Promise<FederationMessagingDestinationResult>;
    originals?(selector: Selector<"messaging.originals">, caller: Read): Promise<QueryResult<"messaging.originals">>;
    exportOriginal?(context: Selector<"messaging.originals">["context"], input: Input<"messaging.exportOriginal">,
      caller: Write): Promise<Result<"messaging.exportOriginal">>;
    supportsPdf(destination: Destination, caller: Read): Promise<boolean>;
    destinations(caller: Read): List<Destination>;
    binding(destination: Destination, caller: Read): Promise<Status>;
    deliver: Change<Destination & Input<"messaging.deliver">>;
    unbind(request: Thread & Input<"messaging.unbind">, caller: Write): Promise<Result<"messaging.unbind">>;
    upload: Change<Destination & Input<"messaging.upload">>;
  };
  factory: {
    status(request: NonNullable<Selector<"factory.policies">["fleet"]>, caller: Read):
      Promise<NonNullable<QueryResult<"factory.policies">["fleetStatus"]>>;
    dispatch(request: NonNullable<Extract<Input<"factory.step">, { runId: string }>["dispatch"]>, caller: Write):
      Promise<NonNullable<Result<"factory.step">["dispatched"]>>;
    configure(request: NonNullable<Extract<Input<"factory.autopilot">, { enabled: boolean }>["configure"]>, caller: Write):
      Promise<NonNullable<Result<"factory.autopilot">["configured"]>>;
    items(projectKey: string, caller: Read): List<Extract<Input<"factory.step">, { runId: string }>>;
    pulls(projectKey: string, caller: Read): List<Pr>;
    policies(projectKey: string, caller: Read): List<Policy>;
    peerItems?: BackendOperation<"readFactoryPeerLocalItems">;
    peerPulls?: BackendOperation<"readFactoryPeerPrStates">;
    peerPolicies: BackendOperation<"readFactoryPeerPolicies">;
    advance: BackendOperation<"advanceFactoryLocalStep">;
    open: BackendOperation<"openFactoryLocalPullRequest">;
    control: BackendOperation<"controlFactoryThreadContinuation">;
    setMode: BackendOperation<"setFactoryPeerAutopilotMode">;
    sync: BackendOperation<"syncFactoryRefineryAssignment">;
  };
  research: {
    snapshot(runId: string, caller: Read): Promise<{ state: Status; cursor: ReplayCursor }>;
    changes(runId: string, since: bigint, caller: Read): List<Item>;
    events(runId: string, caller: Read): List<Status>;
    search(runId: string, query: string, caller: Read): List<Item>;
    item(runId: string, itemId: string, caller: Read): Promise<Item>;
    harnessStatus(runId: string, caller: Read): Promise<Status>;
    harnessCheck(runId: string, caller: Read): Promise<Policy>;
    swarms(caller: Read): List<{ id: string; name: string }>;
    work: RunChange<"research.work">;
    prepare: RunChange<"research.prepare">;
    withdraw: RunChange<"research.withdraw">;
    update: RunChange<"research.update">;
    start: RunChange<"research.harnessStart">;
    reconcile: RunChange<"research.harnessReconcile">;
  };
  checkout: {
    authority?: ReturnType<typeof import("./pwf3-checkout-operations").bindCheckoutAuthority>;
    discover(caller: Read): List<{ resourceId: string; displayName: string }>;
    status(allocation: Allocation, caller: Read): Promise<Status>;
  };
  host: {
    capture(caller: Read): Promise<Status & Pick<QueryResult<"admin.capture">, "capture">>;
    shutdown(caller: Read): Promise<Lifecycle>;
    update(caller: Read): Promise<Lifecycle>;
    policy(caller: Read): Promise<Policy & { facts?: QueryResult<"admin.hostPolicy">["facts"] }>;
    peers(caller: Read): List<QueryResult<"admin.peers">["items"][number]>;
    probe(caller: Read): Promise<QueryResult<"admin.probe">>;
    launch(input: Input<"admin.launch">, caller: Write): Promise<boolean>;
    trust(projectKey: string, input: Input<"admin.trust">, caller: Write): Promise<NonNullable<Result<"admin.trust">["trustResult"]>>;
    icon(input: Input<"admin.icon">, caller: Write): Promise<NonNullable<Result<"admin.icon">["assignments"]>>;
    name(input: Input<"admin.name">, caller: Write): Promise<NonNullable<Result<"admin.name">["entries"]>>;
    intake(input: import("@pwragent/shared/contracts/star-map").StarMapIntakeRequest, caller: Write): Promise<NonNullable<Result<"admin.intake">["intakeResult"]>>;
    peerPolicy: Change<Input<"admin.peerPolicy">>;
    membership(input: Input<"admin.membership">, caller: Write): Promise<boolean | "full" | "contained">;
  };
  outpost?: {
    modelSync?(input: Input<"outpost.modelSync">, caller: Write): Promise<boolean | NonNullable<Result<"outpost.modelSync">["sync"]>>;
    update?(input: Input<"outpost.update">, caller: Write): Promise<boolean | NonNullable<Result<"outpost.update">["installation"]>>;
    shutdown?: Change<Input<"outpost.shutdown">>;
  };
}

function reject(code: E = E.ERR_SCOPE_DENIED): never {
  throw new CommandError(code);
}

function same(a: ThreadKey, b: ThreadKey) {
  return a.backend === b.backend && a.threadId === b.threadId;
}

function projectCreation(response: Awaited<ReturnType<BackendOperation<"manageLaunchpadCreation">>>, operationId: string) {
  const { operation, cancellationAccepted } = omitUndefinedFields(response);
  if (operation && operation.operationId !== operationId) reject();
  if (!operation?.result?.scheduledAction) return omitUndefinedFields({ operation, cancellationAccepted });
  const { id, kind, origin, status, scheduledFor, createdAt, updatedAt } = operation.result.scheduledAction;
  return omitUndefinedFields({ cancellationAccepted, operation: { ...operation, result: { ...operation.result,
    scheduledAction: { id, kind, origin, status, scheduledFor, createdAt, updatedAt },
  } } });
}

function status({ id, status, version }: Status) {
  return { id, status, revision: revision([id, status, version]) };
}

export function policy({ enabled, version }: Policy) {
  return { enabled, revision: revision([enabled, version]) };
}

function file({ path, size }: FileEntry) {
  return { path, name: basename(path), length: BigInt(size) };
}

function totals(line: Usage) {
  return { inputTokens: BigInt(line.inputTokens), outputTokens: BigInt(line.outputTokens), costMicros: BigInt(line.totalCostMicros) };
}

async function location(d: DesktopPlatformServices, viewer: string, path: string) {
  const result = await d.projects.handle(viewer, "listRoots", { action: "listRoots" });
  if (result.action !== "listRoots") reject(E.ERR_INTERNAL);
  for (const root of result.roots) {
    const suffix = relative(root, path);
    const segments = suffix ? suffix.split(sep) : [];
    if (!segments.includes("..") && join(root, ...segments) === path) return { root, segments };
  }
  return reject();
}

async function memory(d: DesktopPlatformServices, thread: Thread) {
  const value = await d.registry.accessAgentMemorySettings({ ...thread, operation: { action: "read_index" } });
  if (!("content" in value)) reject(E.ERR_INTERNAL);
  return value;
}

// Large ANSI scrollback cannot be byte-sliced. Fall back to the latest
// complete UTF-8 text after removing terminal controls, retaining the parser tail.
export function terminalScreen(data: string, pendingEscape?: string) {
  const pending = Buffer.byteLength(pendingEscape ?? "");
  const limit = 131072 - pending;
  if (limit < 0) reject(E.ERR_ITEM_TOO_LARGE);
  if (Buffer.byteLength(data) <= limit) return { screen: Buffer.from(data), clipped: false };
  const text = Buffer.from(stripVTControlCharacters(data));
  let start = Math.max(0, text.length - limit);
  while (start < text.length && (text[start] & 0xc0) === 0x80) start++;
  return { screen: text.subarray(start), clipped: true };
}

async function terminalSnapshot(d: DesktopPlatformServices, viewer: string, sessionId: string, lease: string, last: bigint) {
  if (!d.pty.owns(viewer, sessionId, lease)) reject();
  const result = await d.pty.service.snapshot(viewer, { sessionId });
  if (!d.pty.owns(viewer, sessionId, lease) || result.sessionId !== sessionId) reject();
  if (!result.snapshot) reject(E.ERR_RESOURCE_NOT_FOUND);
  const { cols, rows, seq, data, pendingEscape, timestamp, truncated } = result.snapshot;
  const outputSeq = BigInt(seq);
  const { screen, clipped } = terminalScreen(data, pendingEscape);
  return {
    session: omitUndefinedFields({ sessionId, lease, columns: cols, rows, thread: result.thread, outputSeq, cwd: result.cwd,
      shell: result.shell, foregroundCommand: result.foregroundCommand, status: result.status }),
    screen, reset: last !== outputSeq, timestamp, truncated: clipped || truncated, ...(pendingEscape !== undefined && { pendingEscape }),
  };
}

export function boundedBody(value: string) {
  const limit = 32768;
  if (Buffer.byteLength(value) <= limit) return value;
  let end = 0;
  let bytes = 0;
  for (const character of value) {
    bytes += Buffer.byteLength(character);
    if (bytes > limit) break;
    end += character.length;
  }
  return value.slice(0, end);
}

export function operatorText({ method, params }: ListOperatorRequestsResponse["serverRequests"][number]["notification"]) {
  const lines = params.prompt ? [params.prompt] : [];
  if (method === "mcpServer/elicitation/request" && typeof params.message === "string" && params.message !== params.prompt) {
    lines.push(params.message);
  }
  if (method === "item/tool/requestUserInput" && Array.isArray(params.questions)) {
    for (const question of params.questions) {
      if (typeof question?.question !== "string") continue;
      lines.push(question.question);
      if (!Array.isArray(question.options)) continue;
      for (const option of question.options) {
        if (typeof option?.label !== "string") continue;
        const detail = typeof option.description === "string" && option.description ? " — " + option.description : "";
        lines.push("- " + option.label + detail);
      }
    }
  }
  return boundedBody(lines.join("\n") || method);
}

// A history read must not run an operator-initiated analysis or persist any
// invocations. Retain only the projected summaries (at most 50 per read).
function historyReader(d: DesktopPlatformServices): PlatformReads["toolsHistory"] {
  type Items = QueryResult<"tools.history">["items"];
  const snapshots = new Map<string, { scope: string; items: Items }>();
  return async ({ thread, cursor, limit = 200, detail }, caller) => {
    if (detail) {
      if (cursor) reject(E.ERR_INVALID_REQUEST);
      const target = local(thread);
      const report = detail === "accounting"
        ? { accounting: await d.overlay.readThreadToolAccounting(target) }
        : await d.analyzeTools?.(target) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      if (report.accounting.invocations.some(row => row.backend !== target.backend || row.threadId !== target.threadId)
        || report.accounting.alerts.some(row => row.backend !== target.backend || row.threadId !== target.threadId)) reject(E.ERR_SCOPE_DENIED);
      return omitUndefinedFields({ items: [], ...report });
    }
    const scope = JSON.stringify([caller.authenticatedOrigin, caller.callerNamespace, thread.backend, thread.threadId]);
    let items: Items;
    let token: Buffer;
    let start = 0;
    if (cursor) {
      if (cursor.length !== 20) reject(E.ERR_CURSOR_EXPIRED);
      token = Buffer.from(cursor);
      start = token.readUInt32BE();
      const saved = snapshots.get(token.toString("hex", 4));
      if (!saved || saved.scope !== scope || !start || start >= saved.items.length) reject(E.ERR_CURSOR_EXPIRED);
      items = saved.items;
    } else {
      const accounting = await d.overlay.readThreadToolAccounting(local(thread));
      items = accounting.summaries.map(row => ({
        tool: row.toolName, calls: row.invocationCount, tokens: BigInt(row.estimatedOutputTokens),
      }));
      if (items.length <= limit) return { items };
      token = randomBytes(20);
      if (snapshots.size >= 64) snapshots.delete(snapshots.keys().next().value!);
      snapshots.set(token.toString("hex", 4), { scope, items });
    }
    const end = start + limit;
    token.writeUInt32BE(end);
    return { items: items.slice(start, end), ...(end < items.length && { nextCursor: token }) };
  };
}

function readsFor(d: DesktopPlatformServices): PlatformReads {
  const { registry, files, usage, git, messaging, host, research, factory, todos } = d;
  function capture<T>(target: ChangeTarget,
    c: Read, load: (ports: NonNullable<DesktopPlatformServices["snapshots"]>) => Promise<T>) {
    const ports = d.snapshots ?? reject(E.ERR_PROFILE_UNSUPPORTED);
    const viewer = c.authenticatedOrigin;
    const lifetime = ports.lifetime(viewer) ?? reject(E.ERR_PEER_DISCONNECTED);
    return ports.publisher.capture(viewer, target, lifetime, c.signal, () => load(ports));
  }
  function inbox(topic: "operator" | "notifications", scope: { owner: string }, c: Read) {
    return capture({ topic, scope }, c, async ports => {
      const { items } = await ports[topic](c);
      if (items.length > 200) reject(E.ERR_ITEM_TOO_LARGE);
      return { items: items.filter(({ thread }) =>
        ports.publisher.visible(c.authenticatedOrigin, { topic, scope, thread })) };
    });
  }
  return {
    async queueLookup({ queueEntryId }) {
      const match = registry.locateQueuedEntry(queueEntryId);
      if (!match?.thread) return match?.admitted ? { admitted: match.admitted } : {};
      const revision = d.turns.queueRevision(match.thread, queueEntryId);
      return revision ? { waiting: { thread: match.thread, revision } } : {};
    },
    async navigationWorkspace(s, c) {
      const page = await d.workspacePage?.(s, c) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      const error = workspacePageError(s, page);
      if (error) reject(error);
      return page;
    },
    async launchpadStatus(s, c) {
      const response = await d.workspace.manage({ action: "read", operationId: s.operationId }, c.authenticatedOrigin);
      const creationStatus = projectCreation(response, s.operationId);
      if (s.creationStatus) return { creationStatus };
      const operation = response.operation ?? reject(E.ERR_CONFLICT);
      const { operationId, directoryKey, backend, threadId, submittedAt, startedAt, updatedAt, finishedAt, cancellable, error, phase } = operation;
      return omitUndefinedFields({ operationId, directoryKey, backend, threadId, submittedAt: BigInt(submittedAt), startedAt: BigInt(startedAt),
        updatedAt: BigInt(updatedAt), finishedAt: finishedAt === undefined ? undefined : BigInt(finishedAt), cancellable, error, phase });
    },
    async navigationLaunchpad(s, c) {
      const result = await d.launchpadConfig?.(s, c) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      if ((result.directoryKey && result.directoryKey !== s.directoryKey)
        || (result.unchanged && s.knownRevision !== result.revision)) reject();
      return result;
    },
    async searchMetadata(s, c) {
      const result = await d.searchMetadata?.(s, c) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      if (s.rankedMetadata && (!result.matches || result.threads.length || result.matches.length > s.limit
        || result.matches.length > result.totalCount || result.matches.some(item => s.backend && s.backend !== "all" && item.source !== s.backend))) reject();
      if (result.threads.length > s.limit || result.threads.length > result.totalCount
        || result.threads.some(item => s.backend && s.backend !== "all" && item.backend !== s.backend)) reject();
      return result;
    },
    async filesResolve(s, c) {
      const result = await files.resolve?.({ ...s, thread: local(s.thread) }, c) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      const references = new Set(s.references);
      if (result.files.some(file => !references.has(file.reference))) reject();
      return result;
    },
    async messagingOriginals(s, c) {
      local(s.context.thread);
      return await messaging.originals?.(s, c) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
    },
    operatorState: (s, c) => inbox("operator", s, c),
    notificationsState: (s, c) => inbox("notifications", s, c),
    factoryState: (scope, c) => capture({ topic: "factory", scope }, c, async ports => {
      const state = await ports.factory(scope.projectKey, c);
      if (state.items.length > 200 || state.policies.length > 200 || state.prStates.length > 200) reject(E.ERR_ITEM_TOO_LARGE);
      if (state.items.some(item => item.projectKey !== scope.projectKey)) reject();
      return state;
    }),
    checkoutState: (scope, c) => capture({ topic: "checkout", scope }, c, async ports => {
      const state = await ports.checkout(scope.resourceId, c);
      if (state.allocations.length > 200) reject(E.ERR_ITEM_TOO_LARGE);
      if (state.resource.id !== scope.resourceId) reject();
      return state;
    }),
    async directoryBrowse(s, c) {
      const viewer = c.authenticatedOrigin;
      const result = await d.projects.handle(viewer, "browse", { action: "browse",
        location: await location(d, viewer, s.path), filter: s.filter,
      });
      if (result.action !== "browse") reject(E.ERR_INTERNAL);
      const folders = result.folders.map(name => ({ name, path: join(s.path, name), length: 0n }));
      return { ...page(folders, s), truncated: result.truncated };
    },
    directoryLaunchpad: (s, c) => d.workspace.launchpad(s.dirId, c),
    async threadSkills(s, c) {
      if (s.skillRequest) {
        const { backend, threadId } = local(s.thread);
        if (threadId !== (s.skillRequest.threadId ?? "catalog")) reject();
        const { bundledSkillRoots: _roots, ...skillListing } = await files.listSkills({ backend, ...s.skillRequest }, c);
        if (skillListing.backend !== backend) reject();
        return { items: [], skillListing: omitUndefinedFields(skillListing) };
      }
      const result = await files.listSkills(local(s.thread), c);
      if (result.backend !== s.thread.backend) reject();
      return page(result.data.flatMap(group => group.skills.map(({ name, path }) => ({ id: path ?? name, name }))), s);
    },
    async usageActivity(s, c) {
      if (!s.window) return page((await usage.activity(local(s.thread), c)).map(totals), s);
      if (s.cursor || s.limit || s.window.to < s.window.from) reject(E.ERR_INVALID_REQUEST);
      const result = await usage.readWindow?.(s.window) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      const report = omitUndefinedFields(result);
      if (!s.window.includeAccountTokenUsage) delete report.accountTokenUsage;
      return { items: [], report };
    },
    async usagePricing(t, c) {
      const thread = local(t);
      if (!t.ledger && !t.lineage) return totals(await usage.pricing(thread, c));
      const pricing = await d.ledger?.(thread) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      const matchesThread = (record: { backend: string; threadId: string }) =>
        record.backend === thread.backend && record.threadId === thread.threadId;
      // `readThreadPricing` intentionally includes sub-agent usage lines whose
      // `parentThreadId` matches the queried thread.
      const matchesLine = (line: { backend: string; threadId: string; parentThreadId?: string }) =>
        line.backend === thread.backend
        && (line.threadId === thread.threadId || line.parentThreadId === thread.threadId);
      if (
        !pricing.lines.every(matchesLine)
        || !pricing.summaries.every(matchesThread)
        || (pricing.compactions && !pricing.compactions.every(matchesThread))
      ) {
        reject(E.ERR_SCOPE_DENIED);
      }
      const total = { inputTokens: 0n, outputTokens: 0n, costMicros: 0n };
      for (const line of pricing.lines) {
        total.inputTokens += BigInt(line.inputTokens);
        total.outputTokens += BigInt(line.outputTokens);
        total.costMicros += BigInt(line.totalCostMicros);
      }
      const family = t.lineage ? await d.familyPricing?.({ ...thread, ...t.lineage }) ?? reject(E.ERR_PROFILE_UNSUPPORTED) : undefined;
      return omitUndefinedFields({ ...total, ...(t.ledger && { pricing }), family });
    },
    async usageAnalysis(t, c) {
      const thread = local(t);
      const summary = totals(await usage.pricing(thread, c));
      if (!t.options) return summary;
      c.signal.throwIfAborted();
      const report = await usage.analyze?.({ ...thread, ...t.options }) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      return { ...summary, report: omitUndefinedFields(report) };
    },
    async outputInspect({ thread, outputId, offset, source }) {
      const result = await registry.inspectTokenMiserOutput({ ...local(thread), objectId: outputId, offset, source: source ?? "original" });
      if (!result.available) {
        if (!source) reject(E.ERR_RESOURCE_NOT_FOUND);
        return { text: "", end: true, range: { available: false as const } };
      }
      const text = boundedBody(result.text);
      const nextOffset = text.length === result.text.length ? result.nextOffset : result.offset + text.length;
      const range = omitUndefinedFields({ available: true as const, offset: result.offset, nextOffset, totalCharacters: result.totalCharacters });
      return { text, end: nextOffset === undefined, ...(source && { range }) };
    },
    toolsHistory: historyReader(d),
    async rewindPreview({ thread, turnId, promptTarget }, c) {
      const t = local(thread);
      if (promptTarget) {
        if ((promptTarget.turnId ?? promptTarget.messageId) !== turnId) reject(E.ERR_INVALID_REQUEST);
        const result = await registry.previewThreadRewind({ ...t, target: promptTarget });
        if (!same(t, result) || result.target.messageId !== promptTarget.messageId
          || result.target.turnId !== promptTarget.turnId) reject(E.ERR_PROFILE_UNSUPPORTED);
        const { unavailableReason, filesUnavailableReason, files: previewFiles } = result;
        if (previewFiles && previewFiles.paths.length > 200) reject(E.ERR_ITEM_TOO_LARGE);
        return { items: [], rewindPreview: omitUndefinedFields({ unavailableReason, filesUnavailableReason, files: previewFiles }) };
      }
      const messageId = await d.turns.messageId(t, turnId) ?? reject(E.ERR_RESOURCE_NOT_FOUND);
      const result = await registry.previewThreadRewind({ ...t, target: { turnId, messageId } });
      if (!same(t, result) || result.unavailableReason || result.filesUnavailableReason || !result.files) {
        reject(E.ERR_PROFILE_UNSUPPORTED);
      }
      if (result.files.paths.length > 200) reject(E.ERR_ITEM_TOO_LARGE);
      const items = [];
      for (const path of result.files.paths) {
        c.signal.throwIfAborted();
        items.push(file({ path, size: await files.size(t, path, c) }));
      }
      return { items };
    },
    async mcpConnections(s) {
      if (s.mcpDetails) {
        const connections = omitUndefinedFields(mcpConnectionsForPeer(await d.mcp.listConnections()));
        const { items, nextCursor } = page(connections, s);
        return { items: [], connectionPage: items, ...(nextCursor && { nextCursor }) };
      }
      return page(mcpConnectionsForPeer(await d.mcp.listConnections()).map(({ id, state }) =>
        status({ id, status: state, version: state })), s);
    },
    async mcpApp({ appId, invocation }, c) {
      if (invocation) {
        if (appId !== invocation.itemId) reject();
        const app = await registry.readMcpApp(invocation);
        return { id: app.binding, name: app.tool, mcpDocument: omitUndefinedFields(app) };
      }
      const binding = d.mcp.resolve(c.authenticatedOrigin, appId) ?? reject();
      if (binding.federationTarget) reject();
      const app = await registry.readMcpApp(binding);
      if (app.binding !== appId) reject();
      return { id: app.binding, name: app.tool };
    },
    async agentMemory(t) {
      if (t.memoryRead) {
        const result = await registry.accessAgentMemorySettings({ ...local(t), operation: t.memoryRead });
        if ("noteIds" in result) return { text: "", revision: revision(result.noteIds), memoryResult: result };
        return { text: result.content, revision: revision(result.revision),
          memoryResult: { version: result.revision, exists: result.exists } };
      }
      const index = await memory(d, local(t));
      return { text: index.content, revision: revision(index.revision) };
    },
    async filesRecent(s, c) {
      if (!s.references) return page((await files.recent(local(s.thread), c)).map(file), s);
      const { items, nextCursor } = page((await files.references()).files, s);
      return { items: [], recentFiles: items, ...(nextCursor && { nextCursor }) };
    },
    filesBrowse: async (s, c) => page((await files.browse(local(s.thread), s.path, c)).map(file), s),
    gitForge: async (s, c) => s.forgeRead
      ? { items: [], forgeReply: await git.readForge?.(s.forgeRead, c) ?? reject(E.ERR_PROFILE_UNSUPPORTED) }
      : page([...await git.pulls(s.projectKey, c)], s),
    gitReview: (s, c) => git.review?.(s, c) ?? reject(E.ERR_PROFILE_UNSUPPORTED),
    gitPreflight: (s, c) => git.preflight(s, c),
    async gitHeldWakes(s) {
      const result = await git.heldWakes({ directoryKey: s.projectKey });
      const { items, nextCursor } = page(result.wakeups, s);
      return omitUndefinedFields({
        items: items.map(w => status({ id: w.entryId, status: w.source, version: w.createdAt })),
        nextCursor, ...(s.detailed && { wakeups: items }),
      });
    },
    async gitDrift(s) {
      if (!("gitThread" in s)) reject(E.ERR_PROFILE_UNSUPPORTED);
      return { gitResult: omitUndefinedFields(await git.drift({
        ...local(s.gitThread), ...(s.expectedBranch && { expectedBranch: s.expectedBranch }),
      })) };
    },
    async gitPlan(s) {
      if (!("gitThread" in s)) reject(E.ERR_PROFILE_UNSUPPORTED);
      return { gitResult: omitUndefinedFields(await git.plan(local(s.gitThread))) };
    },
    async gitCommits(s, c) {
      if (!s.unpublished) return page([...await git.commits(s.dirId, c)], s);
      const { thread, ...bounds } = s.unpublished;
      const worktreeCommits = await git.unpublished({ ...local(thread), worktreePath: s.dirId, ...bounds });
      return { items: [], worktreeCommits: omitUndefinedFields(worktreeCommits) };
    },
    async gitDiff(s, c) {
      if ("selected" in s) reject(E.ERR_PROFILE_UNSUPPORTED);
      if (!s.unpublished) return page([...await git.diff(s.dirId, s.base, s.head, c)], s);
      const { thread, ...bounds } = s.unpublished;
      const worktreeDiff = await git.patch({ ...local(thread), worktreePath: s.dirId, commitSha: s.head, path: s.base, ...bounds });
      return { items: [], worktreeDiff: omitUndefinedFields(worktreeDiff) };
    },
    async gitLock(s) {
      if (!("gitThread" in s)) reject(E.ERR_PROFILE_UNSUPPORTED);
      return { gitResult: omitUndefinedFields(await git.lock({ ...local(s.gitThread), worktreePath: s.worktreePath })) };
    },
    async ptyState({ sessionId, lease }, { authenticatedOrigin: viewer }) {
      if (!d.pty.owns(viewer, sessionId, lease)) reject();
      const result = d.pty.state(viewer, sessionId, lease);
      if (result.typedState.sessionId !== sessionId) reject();
      return result;
    },
    async ptyList(s, { authenticatedOrigin: viewer }) {
      const thread = s.thread && local(s.thread);
      return page([...d.pty.sessions(viewer, thread)].filter(item => (!thread || (item.thread && same(thread, item.thread)))
        && d.pty.owns(viewer, item.sessionId, item.lease)), s);
    },
    ptySnapshot: (s, c) => terminalSnapshot(d, c.authenticatedOrigin, s.sessionId, s.lease, s.lastOutputSeq),
    messagingPdf: async (s, c) => ({ enabled: await messaging.supportsPdf(s, c) }),
    async messagingDestinations(s, c) {
      if (!s.lookup) return page([...await messaging.destinations(c)], s);
      if (!messaging.resolve || s.cursor || s.limit) reject(E.ERR_INVALID_REQUEST);
      const { context: { thread, ...facts }, query } = s.lookup;
      const result = await messaging.resolve(destinationOperation({ ...facts, ...local(thread) }, query), c);
      if (query.kind === "discover" && "allowed" in result && result.allowed) reject();
      return { items: [], reply: packDestination(result) };
    },
    messagingBinding: async (s, c) => status(await messaging.binding(s, c)),
    adminWorkspace: async (s, c) => ({ enabled: await d.workspace.available(s.dirId, c) }),
    adminCapture: async (selector, c) => {
      const result = await host.capture(c);
      return { ...status(result), ...(selector.observation && result.capture && { capture: result.capture }) };
    },
    adminShutdown: (scope, c) => capture({ topic: "shutdown", scope }, c, () => host.shutdown(c)),
    adminUpdate: (scope, c) => capture({ topic: "update", scope }, c, () => host.update(c)),
    async adminHostPolicy(selector, c) {
      const current = await host.policy(c);
      return { ...policy(current), ...(selector.facts && current.facts && { facts: current.facts }) };
    },
    adminPeers: async (s, c) => page([...await host.peers(c)], s),
    adminProbe: (_, c) => host.probe(c),
    async factoryItems(s, c) {
      if (!s.peerQuery) return page((await factory.items(s.projectKey, c)).filter(i => i.projectKey === s.projectKey), s);
      if (s.projectKey !== "fleet" || s.cursor || s.limit) reject(E.ERR_INVALID_REQUEST);
      const { recovery, ...query } = s.peerQuery;
      const result = await factory.peerItems?.(query, { signal: c.signal, deadlineAt: wallDeadline(c) })
        ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      const requested = new Set(s.peerQuery.repositoryKeys
        .map(key => normalizeCanonicalRepositoryKey(key))
        .filter((key): key is string => Boolean(key)));
      if (result.items.some(item => item.peer || !item.repositoryKey || !requested.has(item.repositoryKey))
        || (result.deliveryOwnership && (!s.peerQuery.deliveryOwnership
          || Object.keys(result.deliveryOwnership).some(key => !requested.has(key))))) reject();
      const peer = omitUndefinedFields(result);
      return { items: [], peerResult: recovery ? peer : projectValue(previousFactoryItems, peer).value };
    },
    async factoryPrStates(s, c) {
      if (!s.peerQuery) return page([...await factory.pulls(s.projectKey, c)], s);
      if (s.projectKey !== "fleet" || s.cursor || s.limit) reject(E.ERR_INVALID_REQUEST);
      const result = await factory.peerPulls?.(s.peerQuery, { signal: c.signal, deadlineAt: wallDeadline(c) })
        ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      const requested = new Set(s.peerQuery.pullRequests.map(pr => String(pr.number)));
      if (Object.keys(result.states).some(key => !requested.has(key))) reject();
      return { items: [], peerResult: omitUndefinedFields(result) };
    },
    async factoryPolicies(s, c) {
      if (s.repositories) {
        if (s.fleet || s.cursor || s.limit || s.projectKey !== "fleet") reject(E.ERR_INVALID_REQUEST);
        const peerPolicies = await factory.peerPolicies({ repositoryKeys: s.repositories }, { signal: c.signal, deadlineAt: wallDeadline(c) });
        const requested = new Set(s.repositories
          .map(key => normalizeCanonicalRepositoryKey(key))
          .filter((key): key is string => Boolean(key)));
        if (peerPolicies.policies.some(entry => !requested.has(entry.repositoryKey))) reject();
        return { items: [], peerPolicies: omitUndefinedFields(peerPolicies) };
      }
      if (!s.fleet) return page((await factory.policies(s.projectKey, c)).map(policy), s);
      if (s.cursor || s.limit || s.projectKey !== "fleet") reject(E.ERR_INVALID_REQUEST);
      return { items: [], fleetStatus: omitUndefinedFields(await factory.status(s.fleet, c)) };
    },
    async todoReview(scope, c) {
      const items = (await todos.reviews(scope, c)).filter(r => !r.federationTarget
        && (scope.kind !== "thread" || same(scope.thread, r))).map(r => ({
        reviewId: r.id, thread: local(r), status: r.status, revision: revision([r.id, r.updatedAt]),
      }));
      if (items.length > 200) reject(E.ERR_ITEM_TOO_LARGE);
      return { items };
    },
    todoEnvironment: async (s, c) => status(await todos.environment(local(s), c)),
    todoAutoFix: async (s, c) => policy(await todos.autoFix(local(s), c)),
    async operatorRequests(s, c) {
      const thread = local(s.thread);
      const { questions, serverRequests, errors, unavailableInstances } = await d.operator.requests(thread, s.filter, c);
      if (errors?.length || unavailableInstances?.length) reject(E.ERR_INTERNAL);
      const items = serverRequests.flatMap(({ backend, federationTarget, notification, createdAt }) => {
        const { threadId, requestId } = notification.params;
        return federationTarget || !same(thread, { backend, threadId }) ? []
          : [{ requestId, thread, text: operatorText(notification), createdAtMs: BigInt(createdAt) }];
      });
      for (const q of questions) {
        if (q.federationTarget || !same(thread, q)) continue;
        const text = q.questions.flatMap(item => [item.title, ...(item.options ?? [])]).join("\n");
        items.push({ requestId: q.messageId, thread, text: boundedBody(text), createdAtMs: BigInt(q.createdAt) });
      }
      return page(items, s);
    },
    async notificationsSnapshot(s, c) {
      const thread = local(s.thread);
      const { unread, scheduled, earlier } = await d.notifications.snapshot(thread, c);
      const seen = new Set<string>();
      const items = [];
      for (const n of [...unread, ...scheduled, ...earlier]) {
        if (n.federationTarget || !same(thread, n) || seen.has(n.id)) continue;
        seen.add(n.id);
        items.push({ requestId: n.id, thread, text: [n.title, n.body].filter(Boolean).join("\n"), createdAtMs: BigInt(n.deliveredAt ?? n.scheduledFor) });
      }
      return page(items, s);
    },
    async researchSnapshot(s, c) {
      const { state, cursor } = await research.snapshot(s.runId, c);
      return { typedState: status(state), snapshot: cursor };
    },
    researchChanges: async (s, c) => page((await research.changes(s.runId, s.since, c)).filter(i => i.runId === s.runId), s),
    researchEvents: async (s, c) => page((await research.events(s.runId, c)).map(status), s),
    researchSearch: async (s, c) => page((await research.search(s.runId, s.query, c)).filter(i => i.runId === s.runId), s),
    async researchReadItem(s, c) {
      const item = await research.item(s.runId, s.itemId, c);
      if (item.runId !== s.runId || item.itemId !== s.itemId) reject();
      return item;
    },
    researchHarnessStatus: async (s, c) => status(await research.harnessStatus(s.runId, c)),
    researchHarnessCheck: async (s, c) => policy(await research.harnessCheck(s.runId, c)),
    researchListMathosSwarms: async (s, c) => page([...await research.swarms(c)], s),
    async checkoutDiscovery(s, c) {
      if (!s.authorityQuery) return page((await d.checkout.discover(c)).map(r => ({ id: r.resourceId, name: r.displayName })), s);
      if (c.callerNamespace || s.cursor || s.limit || !d.checkout.authority) reject();
      const authorityReply = await d.checkout.authority.query(c.authenticatedOrigin, s.authorityQuery);
      return { items: [], authorityReply };
    },
    ownerWatch: ({ owner, interest, after }, c) => capture({ topic: "owner", scope: { owner, interest } }, c, async () => {
      if (interest === "star_map") return await d.ownerState?.(interest, after) ?? { interest };
      if (after) reject();
      if (interest === "identity" || interest === "shutdown") {
        return d.ownerState?.(interest) ?? reject(E.ERR_PROFILE_UNSUPPORTED);
      }
      return { interest };
    }),
    todoCards: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).reads.todoCards(...args),
    operatorQueue: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).reads.operatorQueue(...args),
    researchRecords: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).reads.researchRecords(...args),
    notificationsInbox: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).reads.notificationsInbox(...args),
    setupProposals: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).reads.setupProposals(...args),
    checkoutStatus: async (s, c) => status(await d.checkout.status(s, c)),
  };
}

const completed = { state: "completed", outcome: "completed" } as const;
const failed = { state: "completed", outcome: "failed" } as const;
async function placed<T extends object>(requested: unknown, effect: Promise<T>) {
  const value = await effect;
  if (!requested) return completed;
  const placementResult = omitUndefinedFields(value);
  return { ...completed, result: { revision: revision(placementResult), placementResult } };
}

async function confirm(result: Promise<boolean>) {
  return await result ? completed : failed;
}

// Different dispatchers can submit commands against the same registry.
// Queue revisions are checked after the preceding PWF3 edit has settled.
const queueLocks = new WeakMap<DesktopPlatformServices["registry"], PerKeyAsyncLock>();
class StaleQueueEdit extends Error {}

function writesFor(d: DesktopPlatformServices): PlatformWrites {
  const { registry, workspace, placement, turns, git, pty, todos, factory, research, checkout, host } = d;
  async function performCheckout({ authorityAction }: Pick<Input<"checkout.request">, "authorityAction">, caller: OwnerContext) {
    if (!authorityAction) reject(E.ERR_PROFILE_UNSUPPORTED);
    if (!checkout.authority || caller.callerNamespace) reject();
    return { ...completed, result: await checkout.authority.act(caller.authenticatedOrigin, authorityAction) };
  }
  function current(thread: Thread, expectedTurnId: string) {
    return (turns.latestTurnId(thread) ?? "idle") === expectedTurnId;
  }
  async function recover(t: ThreadKey, expected: string, action: ControlThreadTurnRecoveryRequest["action"], details: boolean) {
    const thread = local(t);
    if (!current(thread, expected)) return failed;
    const { status, ...rest } = await turns.recover({ ...thread, action });
    if (!details) return completed;
    const recoveryResult = omitUndefinedFields({ ...rest, ...(status && { status }) });
    return { ...completed, result: { revision: revision(recoveryResult), recoveryResult } };
  }
  async function review(t: ThreadKey, i: Input<"review.start" | "review.pr" | "review.extended" | "review.messaging">, caller: OwnerContext) {
    const thread = local(t);
    if (!current(thread, i.expectedTurnId)) return failed;
    const options = i.reviewOptions;
    const target = options?.target ?? ("pull" in i
      ? { type: "pullRequest" as const, url: `https://github.com/${i.pull.repository}/pull/${i.pull.pr}` }
      : "instructions" in i ? { type: "custom" as const, instructions: i.instructions } : undefined);
    if (!target) return failed;
    const extended = options?.runMode === "claude-code-review" || target.type === "pullRequests"
      || target.type === "branch" || target.type === "path";
    let messagingSource;
    if ("destination" in i) {
      messagingSource = authenticateClaudeReviewSource(thread.backend, options?.runMode, i.reviewSource, caller.authenticatedOrigin);
      if (i.destination.channelId !== messagingSource.requestId || i.destination.platform !== messagingSource.ownerId) return failed;
    } else if (options) {
      if (extended !== ("scope" in i) || (!extended && (target.type === "pullRequest") !== ("pull" in i))) return failed;
    }
    const reviewResult = await turns.review({
      ...thread, ...options, ...(messagingSource && { messagingSource }),
      target: target.type === "commit" ? { ...target, title: target.title ?? null } : target,
    });
    if (!same(thread, reviewResult)) return failed;
    return options ? { ...completed, result: { revision: revision(reviewResult), reviewResult } } : completed;
  }
  function queueOutcome<T extends object>(result: T) {
    return { ...completed, result: { revision: revision(result), queueResult: omitUndefinedFields(result) } };
  }
  async function editQueue<T>(thread: ThreadKey, edit: () => Promise<T>) {
    let lock = queueLocks.get(registry);
    if (!lock) queueLocks.set(registry, lock = new PerKeyAsyncLock());
    try {
      return await lock.run(JSON.stringify([thread.backend, thread.threadId]), edit);
    } catch (error) {
      if (error instanceof StaleQueueEdit) return failed;
      throw error;
    }
  }
  function queued(t: ThreadKey, input: Pick<Input<"queue.cancel">, "queueEntryId" | "expectedRevision">) {
    const thread = local(t);
    const version = turns.queueRevision(thread, input.queueEntryId);
    if (!version || !Buffer.from(version).equals(input.expectedRevision)) return;
    const rows = registry.getQueuedTurnsForThread(thread);
    if (rows.some(row => row.queueEntryId === input.queueEntryId)) return rows;
  }
  function destination(t: ThreadKey, input: Input<"queue.reorder">) {
    const rows = queued(t, input);
    if (!rows) return;
    if (input.queueOptions) {
      // A successful move returns the complete order. Refuse before the
      // mutation and recheck inside the registry guard after lock waits.
      if (rows.length > 4096) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
      return { queueEntryId: input.queueEntryId, beforeQueueEntryId: input.queueOptions.beforeQueueEntryId };
    }
    if (input.position >= rows.length) return;
    const before = rows.filter(row => row.queueEntryId !== input.queueEntryId)[input.position];
    return { queueEntryId: input.queueEntryId, beforeQueueEntryId: before?.queueEntryId };
  }
  const writes: PlatformWrites = {
    async directoryRegister(_, { path, name }, { authenticatedOrigin: viewer }) {
      // RemoteProjectService derives the label from the selected folder.
      if (name !== basename(path)) return failed;
      const result = await d.projects.handle(viewer, "register", { action: "register", location: await location(d, viewer, path) });
      return result.action === "register" ? { ...completed, result: { dirId: result.project.directoryKey } } : failed;
    },
    directoryRemove: (t, i, c, w) => placed(i.placementInput, workspace.remove({ ...t, ...i }, { ...c, ...w })),
    directoryArchive: (t, i, c, w) => placed(i.placementInput, workspace.archive({ ...t, ...i }, { ...c, ...w })),
    directorySeen: (t, i, c, w) => placed(i.placementInput, workspace.seen({ ...t, ...i }, { ...c, ...w })),
    attentionRelease: (_, i, c, w) => confirm(placement.releaseAttention(i.lease, { ...c, ...w })),
    threadArchive: (t, i, c, w) => placed(i.placementInput, placement.archive({ ...local(t), ...i }, { ...c, ...w })),
    threadRestore: (t, i, c, w) => placed(i.placementInput, placement.restore({ ...local(t), ...i }, { ...c, ...w })),
    threadUndoArchive: (t, i, c, w) => placed(i.placementInput, placement.undoArchive({ ...local(t), ...i }, { ...c, ...w })),
    threadReaction: (t, i, c, w) => confirm(placement.react({ ...local(t), ...i }, { ...c, ...w })),
    async threadHibernate(t, { enabled, restore }) {
      const response = await registry.setThreadCheckoutHibernation({
        ...local(t), ...(enabled !== undefined && { keepAwake: !enabled }), ...(restore !== undefined && { restore }),
      });
      const { hibernated, keepAwake, restoreError } = response;
      return { ...completed, result: { hibernated, keepAwake, ...(restoreError && { restoreError }) } };
    },
    threadPin: (t, i, c, w) => confirm(placement.pin({ ...local(t), pinned: i.enabled, ...(i.rank && { rank: i.rank }) }, { ...c, ...w })),
    directorySettle: (t, i, c, w) => placed(i.placementInput, workspace.settle({ ...t, ...i }, { ...c, ...w })),
    threadUndoPlacement: (t, i, c, w) => placed(i.placementInput, placement.undo({ ...local(t), ...i }, { ...c, ...w })),
    threadReorderPins: (t, i, c, w) => placed(i.placementInput, placement.reorderThreads({ projectKey: t.projectKey, ...i }, { ...c, ...w })),
    directoryReorderPins: (_, i, c, w) => placed(i.placementInput, placement.reorderDirectories(i, { ...c, ...w })),
    async threadMount(t, i) {
      if (!i.mount || i.mount.summary.id !== i.child.threadId || i.mount.summary.source !== i.child.backend
        || i.mount.summary.parentThreadId !== t.threadId || (i.mount.summary.parentThreadBackend ?? i.child.backend) !== t.backend) return failed;
      const result = await placement.mount({
        ...i.mount, ref: { ...local(i.child), target: { scope: "remote", instanceId: i.owner } },
      });
      return { ...completed, result: { revision: revision(result), mounted: result.mounted } };
    },
    async threadParent(t, i) {
      const target = local(t);
      if (!("groupAction" in i)) {
        await placement.parent({ ...target, parentThreadId: i.parent?.threadId ?? null,
          ...(i.parent && { parentThreadBackend: local(i.parent).backend }) });
        return completed;
      }
      if (i.groupAction.operation === "set") {
        const { operation: _operation, ...change } = i.groupAction;
        const assignment = omitUndefinedFields(await placement.parent({ ...target, ...change }));
        return { ...completed, result: { revision: revision(assignment), parentReply: { assignment } } };
      }
      const { operation: _operation, ...request } = i.groupAction;
      const response = await placement.mutate({ ...target, ...request });
      const inspection = projectReply("thread.parent", parentReply, { inspection: omitUndefinedFields(response) }).value;
      return { ...completed, result: { revision: revision(inspection), parentReply: inspection } };
    },
    async threadOrder(t, i) {
      const { backend, threadId: parentThreadId } = local(t);
      const action = "groupAction" in i ? i.groupAction : { threadIds: i.threads.map(child => child.threadId) };
      const ordered = omitUndefinedFields(await placement.order({ backend, parentThreadId, ...action }));
      return "groupAction" in i ? { ...completed, result: { revision: revision(ordered), ordered } } : completed;
    },
    async threadCollapse(t, i) {
      const { backend, threadId: parentThreadId } = local(t);
      const collapseResult = await placement.collapse({ backend, parentThreadId, collapsed: i.enabled });
      return i.collapseDetails ? { ...completed, result: { revision: revision(collapseResult), collapseResult } } : completed;
    },
    turnRestart: (t, i) => recover(t, i.expectedTurnId, "retry-now", !!i.recoverNow),
    queueEdit: (t, i, c) => editQueue(t, async () => {
      if ("replacement" in i) {
        const messageOrigin = authenticateMessageOrigin({ messageOrigin: i.replacement, sourceInstanceId: c.authenticatedOrigin });
        if (!d.replaceQueuedMessage || messageOrigin?.kind !== "agent" || !messageOrigin.sourceThread) return failed;
        const input = i.resources?.length ? await d.input(c, t, i.input, i.resources) : [{ type: "text" as const, text: i.input }];
        // The agent replacement service checks the sender's ownership again after
        // attachment resolution. It can assign a new FIFO entry and position.
        const { backend, threadId, queueStatus, turnError, ...result } = await d.replaceQueuedMessage({
          ...local(t), messageOrigin, input, queueEntryId: i.queueEntryId,
        });
        if (backend !== t.backend || threadId !== t.threadId || queueStatus !== "queued" || turnError) return failed;
        return { ...completed, result: omitUndefinedFields(result) };
      }
      if (!queued(t, i)) return failed;
      const items = i.resources?.length ? await d.input(c, t, i.input, i.resources) : [{ type: "text" as const, text: i.input }];
      if (!queued(t, i)) return failed;
      registry.updateQueuedTurnInput(i.queueEntryId, items);
      return completed;
    }),
    queueCancel: (t, i) => editQueue(t, async () => {
      if (!queued(t, i)) return failed;
      const result = registry.cancelQueuedTurnWithDisposition(i.queueEntryId,
        "Cancelled from a federated desktop composer.", i.queueOptions?.expectedContentHash);
      if (i.queueOptions) return queueOutcome(result);
      return result.cancelled ? completed : failed;
    }),
    queueRelease: (t, i) => editQueue(t, async () => {
      if (!queued(t, i)) return failed;
      const result = await registry.releaseQueuedTurnWithDisposition(i.queueEntryId, undefined, entry => {
        if (!same(t, entry) || !queued(t, i)) throw new StaleQueueEdit();
      });
      if (i.queueOptions) return queueOutcome(result);
      return result.disposition === "started" ? completed : failed;
    }),
    queueReorder: (t, i) => editQueue(t, async () => {
      const move = destination(t, i);
      if (!move) return failed;
      const result = await registry.moveQueuedTurn(move, entry => {
        // Another row can move while this command waits for a local editor,
        // even if the requested entry's own revision is still current.
        const current = destination(t, i);
        if (!same(t, entry) || !current || current.beforeQueueEntryId !== move.beforeQueueEntryId) {
          throw new StaleQueueEdit();
        }
      });
      if (i.queueOptions) return queueOutcome(result);
      return result.disposition === "moved" || result.disposition === "unchanged" ? completed : failed;
    }),
    queuePause: (t, i) => editQueue(t, async () => {
      if (!queued(t, i)) return failed;
      const result = await registry.setQueuedTurnPaused({ queueEntryId: i.queueEntryId, paused: i.paused }, undefined, entry => {
        if (!same(t, entry) || !queued(t, i)) throw new StaleQueueEdit();
      });
      if (i.queueOptions) return queueOutcome(result);
      return result.disposition === "updated" || result.disposition === "unchanged" ? completed : failed;
    }),
    turnRecover: (t, i) => recover(t, i.expectedTurnId,
      i.recoveryAction ?? (i.action === "resume" ? "arm" : i.action === "retry" ? "retry-now" : "cancel"), !!i.recoveryAction),
    reviewStart: review,
    reviewPr: review,
    reviewExtended: review,
    reviewMessaging: review,
    async turnControl(t, i, c, w) {
      const thread = local(t);
      if (!("operation" in i)) {
        if (i.action !== "stop" || !current(thread, i.expectedTurnId)) return failed;
        const result = await turns.control({ ...thread, operation: "stop", expectedTurnId: i.expectedTurnId, requestId: w.workId });
        return result.ok ? completed : failed;
      }
      const { resources, texts, messageOrigin, ...control } = i;
      if (i.operation === "stop" && (resources || texts || messageOrigin)) return failed;
      const input = resources?.length ? await d.input(c, t, texts?.join("\n") ?? "", resources)
        : texts?.map(text => ({ type: "text" as const, text }));
      const controlResult = omitUndefinedFields(await turns.control({
        ...thread, ...control, ...(input && { input }),
        ...(messageOrigin && { messageOrigin: authenticateMessageOrigin({ messageOrigin, sourceInstanceId: c.authenticatedOrigin }) }),
      }));
      if (controlResult.requestId !== i.requestId || !same(t, controlResult)) return failed;
      return { ...completed, result: { revision: revision(controlResult), controlResult } };
    },
    async agentStop(t, i) {
      const thread = local(t);
      if (!current(thread, i.expectedTurnId)) return failed;
      const result = await registry.stopSubAgent({ ...thread, monitorId: i.agentId });
      if (!i.stopDetails) return completed;
      if (result.monitorId !== i.agentId || !same(t, result)) return failed;
      return { ...completed, result: { revision: revision(result), stoppedAt: result.stoppedAt } };
    },
    async agentDismissFailed(t, i) {
      const thread = local(t);
      if (!current(thread, i.expectedTurnId) || !i.attempts) return failed;
      const { dismissedCount } = await turns.dismissFailed({ ...thread, attempts: i.attempts });
      return { ...completed, result: { revision: revision(dismissedCount), dismissedCount } };
    },
    async threadCompact(t, i) {
      const thread = local(t);
      if (!current(thread, i.expectedTurnId)) return failed;
      const compactResult = omitUndefinedFields(await turns.compact(thread));
      return i.compactDetails ? { ...completed, result: { revision: revision(compactResult), compactResult } } : completed;
    },
    async threadRewind(t, { toTurnId, expectedTurnId, rewindRequest }) {
      const thread = local(t);
      if (rewindRequest && (rewindRequest.target.turnId ?? rewindRequest.target.messageId) !== toTurnId) return failed;
      const messageId = rewindRequest?.target.messageId ?? await turns.messageId(thread, toTurnId);
      if (!messageId || !current(thread, expectedTurnId)) return failed;
      const result = await registry.rewindThread({
        ...thread, ...(rewindRequest ?? { target: { messageId, turnId: toTurnId }, mode: "conversation" }),
      });
      const { rewindId, updatedAt, restoredFileCount } = result;
      // Keep prompt text out of durable receipts. The caller's request ID
      // resolves the owner's UUID after a reconnect through command.receipt.
      if (!rewindId && !rewindRequest) return completed;
      const bytes = rewindId ? Buffer.from(rewindId.replaceAll("-", ""), "hex") : revision(updatedAt);
      if (bytes.length !== 16) reject(E.ERR_INTERNAL);
      const rewindResult = rewindRequest && omitUndefinedFields({ updatedAt, restoredFileCount, logged: Boolean(rewindId) });
      return { ...completed, result: { revision: bytes, ...(rewindResult && { rewindResult }) } };
    },
    async scheduleUpsert(t, i, c, w) {
      const actionId = await turns.schedule({ ...local(t), ...i }, { ...c, ...w });
      return actionId ? { ...completed, result: { actionId } } : failed;
    },
    scheduleCancel: (t, i, c, w) => confirm(turns.cancel({ ...local(t), ...i }, { ...c, ...w })),
    scheduleRun: (t, i, c, w) => confirm(turns.run({ ...local(t), ...i }, { ...c, ...w })),
    async executionSet(t, { mode, acpMode, modeDetails, phoneSettings }, context) {
      if (phoneSettings) {
        if (!context.phoneSettings) return failed;
        try {
          const authorize = () => {
            context.recheck?.();
            if (!context.currentAccess?.()) throw new CommandError(E.ERR_SCOPE_DENIED);
          };
          authorize();
          const choice = await registry.validateThreadSettingsChange(local(t), {
            kind: "access", value: phoneSettings.option ?? mode, confirmFullAccess: phoneSettings.confirmFullAccess,
          });
          if (!choice || choice.executionMode !== mode) return failed;
          const modeResult = await registry.setThreadExecutionMode({ ...local(t), ...choice }, {
            expectedRevision: phoneSettings.expectedRevision, authorize,
          });
          return { ...completed, result: { revision: revision(modeResult), modeResult } };
        } catch (error) {
          return error instanceof ThreadSettingsConflict || error instanceof CommandError || error instanceof ClaudeTurnActiveError ? failed : { state: "uncertain" as const };
        }
      }
      if (!isThreadExecutionMode(mode)) reject(E.ERR_SCOPE_DENIED);
      const modeResult = await turns.execution({ ...local(t), executionMode: mode, ...(acpMode && { acpMode }) });
      return modeDetails ? { ...completed, result: { revision: revision(modeResult), modeResult } } : completed;
    },
    async executionQueue(t, { mode, expectedTurnId, modeDetails }) {
      if (!isThreadExecutionMode(mode)) reject(E.ERR_SCOPE_DENIED);
      const thread = local(t);
      if (!current(thread, expectedTurnId)) return failed;
      const queuedMode = await turns.queueExecution({ ...thread, executionMode: mode });
      return modeDetails ? { ...completed, result: { revision: revision(queuedMode), queuedMode } } : completed;
    },
    async executionCancel(t, i) {
      const modeResult = await turns.cancelExecution(local(t));
      return i.modeDetails ? { ...completed, result: { revision: revision(modeResult), modeResult } } : completed;
    },
    async runtimeOption(t, { name, source, value }) {
      if (!source || typeof value !== "string") return failed;
      const runtimeResult = omitUndefinedFields(await turns.option({ ...local(t), source, optionId: name, value }));
      return { ...completed, result: { revision: revision(runtimeResult), runtimeResult } };
    },
    async threadAgent(t, i, c, w) {
      if (i.agentEdit) {
        const agent = i.agentEdit === "clear" ? null : i.agentEdit;
        if ((agent?.name ?? "clear") !== i.agentId) return failed;
        const overlay = await registry.setThreadAgent({ ...local(t), agent });
        const designationResult = omitUndefinedFields({
          agent: overlay.agent, agentChange: summarizeThreadAgentChange(overlay.queuedAgentChange),
        });
        return { ...completed, result: { revision: revision(designationResult), designationResult } };
      }
      const agent = turns.agent(i.agentId, { ...c, ...w });
      if (!agent) return failed;
      await registry.setThreadAgent({ ...local(t), agent });
      return completed;
    },
    async agentWriteMemory(t, i) {
      const thread = local(t);
      if (i.memoryEdit) {
        const edit = i.memoryEdit;
        if (!revision(edit.version).equals(i.revision) || (edit.action === "delete_note" && i.text)) return failed;
        // The owner compares the exact revision the editor read under its
        // per-thread file lock. A fresh read here would lose concurrent edits.
        const result = await registry.accessAgentMemorySettings({ ...thread, operation: edit.action === "write_index"
          ? { action: edit.action, content: i.text, revision: edit.version }
          : edit.action === "write_note"
            ? { action: edit.action, noteId: edit.noteId, content: i.text, revision: edit.version }
            : { action: edit.action, noteId: edit.noteId, revision: edit.version } });
        if (!("content" in result) || result.content !== i.text) return failed;
        return { ...completed, result: { revision: revision(result.revision),
          memoryVersion: { version: result.revision, exists: result.exists } } };
      }
      const current = await memory(d, thread);
      if (!revision(current.revision).equals(i.revision)) return failed;
      await registry.accessAgentMemorySettings({
        ...thread, operation: { action: "write_index", content: i.text, revision: current.revision },
      });
      return completed;
    },
    async mcpCall(t, i, c) {
      if (i.toolCall) {
        if (t.backend !== "codex" || i.arguments.length) return failed;
        // The owner re-resolves this invocation and verifies the document
        // binding against the current registration before invoking the tool.
        const result = await registry.callMcpAppTool({ backend: "codex", threadId: t.threadId,
          itemId: i.toolCall.itemId, turnId: i.expectedTurnId, binding: i.appId, tool: i.tool, arguments: i.toolCall.arguments });
        return { ...completed, result: { revision: revision([i.appId, i.toolCall.itemId]), toolReply: { result } } };
      }
      const app = d.mcp.resolve(c.authenticatedOrigin, i.appId);
      if (!app || !same(t, app) || app.turnId !== i.expectedTurnId || app.federationTarget) return failed;
      const args = Object.fromEntries(i.arguments.map(({ name, value }) => [name, value]));
      if (Object.keys(args).length !== i.arguments.length) return failed;
      const request: CallMcpAppToolRequest = { ...app, binding: i.appId, tool: i.tool, arguments: args };
      await registry.callMcpAppTool(request);
      return completed;
    },
    async approvalDecide(t, i, c) {
      const thread = local(t);
      if (!current(thread, i.expectedTurnId)) return failed;
      const response = i.answer ?? { decision: i.decision };
      let answerImages;
      if (i.screenshots) {
        const [, ...items] = await d.input(c, t, "", i.screenshots.map(s => s.ref));
        const staged = await stageIntakeAttachments(items);
        if (staged.length !== i.screenshots.length) return failed;
        answerImages = i.screenshots.map(({ questionId }, n) => {
          const file = staged[n];
          if (file.type !== "localImage") return reject(E.ERR_INVALID_REQUEST);
          return { questionId, image: { type: "localImage" as const, path: file.path, name: file.name } };
        });
        if (!current(thread, i.expectedTurnId)) return failed;
      }
      const answered = omitUndefinedFields(await turns.decide({
        ...thread, requestId: i.requestId, response, ...(answerImages && { answerImages }),
        ...(i.expectedTurnId !== "idle" && { turnId: i.expectedTurnId }),
      }));
      if (answered.requestId !== i.requestId || !same(t, answered)) return failed;
      return i.answer ? { ...completed, result: { revision: revision(answered), answered } } : completed;
    },
    async approvalGuardian(t, i) {
      const thread = local(t);
      if (!i.event || i.decision !== "approve" || i.event.status !== "denied" || i.event.id !== i.requestId
        || i.event.turn_id !== i.expectedTurnId || !current(thread, i.expectedTurnId)) return failed;
      const { approved } = await turns.guardian({ ...thread, event: i.event });
      return { ...completed, result: { revision: revision(approved), approved } };
    },
    async environmentContinue(t, { environmentRequest }) {
      const fallback = environmentRequest?.fallbackTurn;
      const { clearInstructions, ...settings } = fallback ?? {};
      const { scheduledAction, ...result } = await turns.continueEnvironment({
        ...local(t), ...(fallback && { fallbackTurn: {
          ...settings, input: fallback.input, ...(clearInstructions && fallback.collaborationMode && { collaborationMode: {
            mode: fallback.collaborationMode.mode, settings: { ...fallback.collaborationMode.settings, developerInstructions: null },
          } }),
        } }),
      });
      const environmentResult = omitUndefinedFields({ ...result, ...(scheduledAction && { scheduledActionId: scheduledAction.id }) });
      return environmentRequest ? { ...completed, result: { revision: revision(environmentResult), environmentResult } } : completed;
    },
    async environmentAcknowledge(t, { environmentRequest }) {
      const environmentResult = await turns.acknowledgeEnvironment({ ...local(t), ...environmentRequest });
      return environmentRequest ? { ...completed, result: { revision: revision(environmentResult), environmentResult } } : completed;
    },
    async environmentStop(t, i) {
      const thread = local(t);
      if (i.environmentRequest) {
        const raw = await registry.stopCodexEnvironmentAction({
          ...thread, runId: i.actionId, mode: i.environmentRequest.mode,
        });
        const environmentResult = omitUndefinedFields({
          ...raw,
          codexEnvironmentRuntime: projectCodexEnvironmentRuntimeForWire(raw.codexEnvironmentRuntime),
        });
        return { ...completed, result: { revision: revision(environmentResult), environmentResult } };
      }
      const overlay = await d.overlay.getThreadOverlayState(thread);
      const runs = readCodexEnvironmentActionRuns(overlay?.codexEnvironmentRuntime)
        .filter(run => run.actionId === i.actionId && run.status === "started");
      // A definition can have concurrent invocations. Never guess which
      // process to kill when the wire request cannot distinguish them.
      if (runs.length !== 1) return failed;
      await registry.stopCodexEnvironmentAction({ ...thread, runId: runs[0]!.runId, mode: "stop" });
      return completed;
    },
    async launchpadEnsure(t, i) {
      if (!i.ensure) return failed;
      const ensured = await workspace.ensure({ directoryKey: t.dirId, ...i.ensure });
      return { ...completed, result: { revision: revision(ensured), ensured } };
    },
    async directoryAttach(t, i) {
      const attachedDirectory = omitUndefinedFields(await workspace.attach({ ...local(t), path: i.dirId, ...i.attachment }));
      return i.attachment ? { ...completed, result: { revision: revision(attachedDirectory), attachedDirectory } } : completed;
    },
    async directoryDetach(t, i) {
      if (!i.detachment || i.detachment.id !== i.dirId) return failed;
      const detachedDirectory = omitUndefinedFields(await workspace.detach({ ...local(t), directory: i.detachment }));
      return { ...completed, result: { revision: revision(detachedDirectory), detachedDirectory } };
    },
    async launchpadMaterialize({ dirId }, { resources, messageOrigin, pwragentOrigin, ...settings }, c, w) {
      const caller = { ...c, ...w };
      const resolve = d.launchpadInput?.bind(d);
      if (!c.threadAuthority || (resources?.length && !resolve)) return failed;
      const origin = authenticateMessageOrigin({ messageOrigin, sourceInstanceId: c.authenticatedOrigin });
      // On this non-delegated command the card is the RFC's operator
      // attribution. It can be valid without a source on the sending machine.
      const card = messageOrigin?.kind === "agent" && !c.callerNamespace
        && !messageOrigin.causalMessagingSource && !messageOrigin.causalMessagingAmbiguous
        ? threadTodoMessageOriginFromUnknown(messageOrigin.threadTodo) : undefined;
      const approved = card && origin ? { ...origin, threadTodo: card, operatorApproved: true as const } : origin;
      // Register the operation before resolving its single-use attachments.
      const created = await workspace.materialize({
        ...settings, dirId,
        ...(pwragentOrigin ? { messageOrigin: { kind: "pwragent" as const } }
          : approved && { messageOrigin: approved }),
        ...(resources?.length && resolve && { resolveInput: () => resolve(caller, dirId, settings.input ?? "", resources) }),
      }, caller);
      if (!created) return failed;
      return { ...completed, result: created };
    },
    async launchpadManage(t, i, c) {
      if (!("creationKey" in t) || !("cancelCreation" in i)) return failed;
      const { operationId } = t.creationKey;
      const response = await workspace.manage({ action: "cancel", operationId }, c.authenticatedOrigin);
      const creationStatus = projectCreation(response, operationId);
      return { ...completed, result: { revision: revision(creationStatus), creationStatus } };
    },
    filesRecord: (t, i, c, w) => confirm(d.files.record({ ...local(t), ...i }, { ...c, ...w })),
    async gitDetach(t, i) {
      const slash = i.repository.lastIndexOf("/");
      if (slash < 1 || slash === i.repository.length - 1) return failed;
      const detached = omitUndefinedFields(await git.detach({ ...local(t), pr: {
        provider: i.provider ?? "github.com", org: i.repository.slice(0, slash), repo: i.repository.slice(slash + 1), number: i.pr,
      } }));
      return i.provider ? { ...completed, result: { revision: revision(detached), detached } } : completed;
    },
    async gitAutoDispatch(t, i) {
      if (!("gitThread" in t)) return failed;
      const autoFix = omitUndefinedFields(await git.autoDispatch({
        ...local(t.gitThread), enabled: i.enabled, ...(t.prKey && { prKey: t.prKey }),
      }));
      return { ...completed, result: { revision: revision(autoFix), autoFix } };
    },
    async gitCancelDispatch(t, i) {
      if (!("gitThread" in t) || !("fingerprint" in i)) return failed;
      const cancellation = await git.cancelDispatch({ ...local(t.gitThread), fingerprint: i.fingerprint });
      return { ...completed, result: { revision: revision(cancellation), cancellation } };
    },
    async gitDispatch(t, i) {
      if (!("gitThread" in t) || !("fingerprint" in i)) return failed;
      const acceptance = await git.dispatch({ ...local(t.gitThread), fingerprint: i.fingerprint });
      return { ...completed, result: { revision: revision(acceptance), acceptance } };
    },
    async gitWatch(t, i) {
      if (!("gitThread" in t) || !("watchCommand" in i)) return failed;
      const watchResult = omitUndefinedFields(await git.watch({ ...local(t.gitThread), ...i.watchCommand }));
      // The v2 result has no key for this. `prAutomation.guidance` states the same reason.
      if (watchResult.ok && watchResult.watch) delete watchResult.watch.prAutomation.autoFixHold;
      return { ...completed, result: { revision: revision(watchResult), watchResult } };
    },
    async gitAutomation(t, i) {
      if (!("automation" in i)) return failed;
      const configured = omitUndefinedFields(await git.automation({ directoryKey: t.projectKey, automation: i.automation }));
      return { ...completed, result: { revision: revision(configured), configured } };
    },
    async gitResolveWake(t, i) {
      if (!("resolutions" in i)) return failed;
      const { results } = omitUndefinedFields(await git.resolveWake({ directoryKey: t.projectKey, resolutions: i.resolutions }));
      return { ...completed, result: { revision: revision(results), results } };
    },
    async gitMerge(t, i, c, w) {
      return { ...completed, result: await git.merge({ ...t, ...i }, { ...c, ...w }) };
    },
    async gitSquashMerge(t, i, c, w) {
      const result = await git.squashMerge({ ...t, ...i }, { ...c, ...w });
      return result ? { ...completed, result } : failed;
    },
    async gitExpectedBranch(t, i) {
      if (!("gitThread" in t) || !("gitAction" in i)) return failed;
      const gitResult = omitUndefinedFields(await git.expectBranch({ ...local(t.gitThread), ...i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async gitRetainDrift(t, i) {
      if (!("gitThread" in t) || !("gitAction" in i)) return failed;
      const gitResult = omitUndefinedFields(await git.retainDrift({ ...local(t.gitThread), ...i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async gitSwitch(t, i) {
      if (!("gitThread" in t) || !("gitAction" in i)) return failed;
      const gitResult = omitUndefinedFields(await git.switchBranch({ ...local(t.gitThread), ...i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async gitDraft(t, i) {
      if (!("gitThread" in t) || !("gitAction" in i)) return failed;
      const gitResult = omitUndefinedFields(await git.draft(local(t.gitThread)));
      return { ...completed, result: { gitResult } };
    },
    async gitCommitPush(t, i) {
      if (!("gitThread" in t) || !("gitAction" in i)) return failed;
      const gitResult = omitUndefinedFields(await git.commitPush({ ...local(t.gitThread), ...i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async gitHandoff(t, i) {
      if (!("gitAction" in i) || i.gitAction.direction === "worktree-to-worktree" || i.gitAction.baseRef) return failed;
      const gitResult = omitUndefinedFields(await git.handoff({ ...local(t), ...i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async gitNewWorktree(t, i) {
      if (!("gitAction" in i) || (i.gitAction.direction !== "worktree-to-worktree" && !i.gitAction.baseRef)) return failed;
      const gitResult = omitUndefinedFields(await git.handoff({ ...local(t), ...i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async gitRecreate(t, i) {
      if (!("gitAction" in i)) return failed;
      const gitResult = omitUndefinedFields(await git.recreate({ ...local(t), ...i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async gitMoveMain(t, i) {
      if (!("gitAction" in i)) return failed;
      const gitResult = omitUndefinedFields(await git.moveMain({ ...local(t), ...i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async gitRemove(t, i) {
      if (!("gitAction" in i) || i.gitAction[0]?.backend !== t.backend || i.gitAction[0].threadId !== t.threadId) return failed;
      const gitResult = omitUndefinedFields(await git.remove({ worktrees: i.gitAction }));
      return { ...completed, result: { gitResult } };
    },
    async ptyRename(t, i, c, w) {
      if (!pty.rename || !pty.owns(c.authenticatedOrigin, t.sessionId, i.lease)) return failed;
      return confirm(pty.rename({ ...t, ...i }, { ...c, ...w }));
    },
    async ptyOpen(_, i, c, w) {
      if (i.thread) local(i.thread);
      const result = await pty.open(i, { ...c, ...w });
      return pty.owns(c.authenticatedOrigin, result.sessionId, result.lease, i.streamId) ? { ...completed, result } : failed;
    },
    async ptyDetach(t, i, c, w) {
      if (!pty.owns(c.authenticatedOrigin, t.sessionId, i.lease, i.streamId)) return failed;
      return confirm(pty.detach({ ...t, ...i }, { ...c, ...w }));
    },
    async ptyReattach(t, i, c, w) {
      const viewer = c.authenticatedOrigin;
      if (!i.lease || !pty.owns(viewer, t.sessionId, i.lease) || !await pty.reattach({ ...t, ...i }, { ...c, ...w })) return failed;
      return { ...completed, result: await terminalSnapshot(d, viewer, t.sessionId, i.lease, i.lastOutputSeq) };
    },
    async tcpOpen(t, i, c, w) {
      const result = await d.streams.open(t.serviceId, i, { ...c, ...w });
      return { ...completed, result };
    },
    tcpClose: (t, i, c, w) => confirm(d.streams.close(t.serviceId, i, { ...c, ...w })),
    async dependencyWrite(t, i, c, w) {
      if ("dependencyMutation" in i) {
        const dependencyReply = omitUndefinedFields(await turns.manageDependency(
          { ...local(t), ...i.dependencyMutation }, { ...c, ...w },
        ));
        return { ...completed, result: { revision: revision(dependencyReply), dependencyReply } };
      }
      if (!same(t, i.edge.from)) return failed;
      return confirm(turns.dependency({ ...local(t), ...i }, { ...c, ...w }));
    },
    todoWrite: (scope, i, c, w) => confirm(todos.write({ scope, ...i }, { ...c, ...w })),
    async todoReview(scope, i, c, w) {
      if (scope.kind === "thread" && !same(scope.thread, i.thread)) return failed;
      return confirm(todos.review({ scope, ...i }, { ...c, ...w }));
    },
    todoResolve: (scope, i, c, w) => confirm(todos.resolve({ scope, ...i }, { ...c, ...w })),
    todoBatch: (scope, i, c, w) => confirm(todos.batch({ scope, ...i }, { ...c, ...w })),
    todoCheck: (scope, i, c, w) => confirm(todos.check({ scope, ...i }, { ...c, ...w })),
    todoProject: (scope, i, c, w) => confirm(todos.project({ scope, ...i }, { ...c, ...w })),
    todoAccess: (scope, i, c, w) => confirm(todos.access({ scope, ...i }, { ...c, ...w })),
    todoAction: (scope, i, c, w) => i.start
      ? runReviewedTodoStart(scope, i, todos.reviewedStart)
      : confirm(todos.action({ scope, ...i }, { ...c, ...w })),
    todoPlan: (scope, i, c, w) => confirm(todos.plan({ scope, ...i }, { ...c, ...w })),
    todoDisarm: (scope, i, c, w) => confirm(todos.disarm({ scope, ...i }, { ...c, ...w })),
    todoDeploy: (scope, i, c, w) => confirm(todos.deploy({ scope, ...i }, { ...c, ...w })),
    todoAck: (t, i, c, w) => confirm(todos.acknowledge(t.feedId, i.seq, { ...c, ...w })),
    operatorReply: (t, i, c, w) => confirm(d.operator.reply({ ...local(t), ...i }, { ...c, ...w })),
    notificationsSeen: (t, i, c, w) => confirm(d.notifications.seen({ ...local(t), ...i }, { ...c, ...w })),
    notificationsDismiss: (t, i, c, w) => confirm(d.notifications.dismiss({ ...local(t), ...i }, { ...c, ...w })),
    notificationsManage: (t, i, c, w) => confirm(d.notifications.manage({ ...local(t), ...i }, { ...c, ...w })),
    handoffPrepare: async (_, i, c, w) => ({ ...completed, result: await d.handoff.prepare(i, { ...c, ...w }) }),
    handoffSend: async (t, i, c, w) => ({ ...completed, result: await d.handoff.send({ ...local(t), ...i }, { ...c, ...w }) }),
    handoffImport: async (_, i, c, w) => {
      if (!d.recordCreation || !c.threadAuthority) return failed;
      const result = await d.handoff.import(i, { ...c, ...w });
      d.recordCreation(c.threadAuthority, { backend: result.backend, threadId: result.threadId });
      return { ...completed, result };
    },
    async messagingDeliver(t, i, c, w) {
      if (!i.delivery) return confirm(d.messaging.deliver({ ...t, ...i }, { ...c, ...w }));
      const { context: { thread, ...facts }, action } = i.delivery;
      if (!d.messaging.resolve || i.resources || i.input !== action.kind || t.platform !== "retained"
        || t.channelId !== thread.threadId || t.bindingId !== thread.backend) return failed;
      const operation = destinationOperation({ ...facts, ...local(thread) }, action);
      const reply = packDestination(await d.messaging.resolve(operation, { ...c, ...w }));
      if (reply.kind === "permission") return failed;
      return { ...completed, result: { revision: revision([w.workId, action.kind]), reply } };
    },
    messagingUnbind: async (t, i, c, w) => ({ ...completed, result: await d.messaging.unbind({ ...local(t), ...i }, { ...c, ...w }) }),
    async messagingExportOriginal(t, i, c, w) {
      local(t.thread);
      if (!d.messaging.exportOriginal) return failed;
      const result = await d.messaging.exportOriginal(t, i, { ...c, ...w });
      if (result.attachmentId !== i.attachmentId) reject();
      return { ...completed, result };
    },
    async filePush(target, { ref }, c, w) {
      if (target.owner !== ref.owner || ref.purpose !== "filePush" || !(c.grants & 512n) || !d.filePush) return failed;
      const result = await d.filePush({ ...c, ...w }, ref);
      if (BigInt(result.sizeBytes) !== ref.length || result.sha256 !== Buffer.from(ref.digest).toString("hex")) reject(E.ERR_CONFLICT);
      return { ...completed, result };
    },
    messagingUpload: (t, i, c, w) => confirm(d.messaging.upload({ ...t, ...i }, { ...c, ...w })),
    async factoryStep(t, i, c, w) {
      if (!("factoryAction" in i)) {
        if (i.projectKey !== t.projectKey) return failed;
        if (i.dispatch) {
          const start = i.dispatch.operation === "start" ? i.dispatch : undefined;
          if (i.projectKey !== (start?.repositoryKey ?? "fleet") || i.runId !== i.dispatch.dispatchKey
            || i.step !== (start?.action ?? "settle") || i.generation !== BigInt(start?.refineryEpoch ?? 0)) return failed;
          const dispatched = omitUndefinedFields(await factory.dispatch(i.dispatch, { ...c, ...w }));
          return { ...completed, result: { revision: revision(dispatched), dispatched } };
        }
        return failed;
      }
      const request = i.factoryAction;
      if (t.projectKey !== request.projectKey) return failed;
      const factoryReply = omitUndefinedFields(await factory.advance(request, { deadlineAt: wallDeadline(c) }));
      return { ...completed, result: { revision: revision(factoryReply), factoryReply } };
    },
    async factoryPr(t, i, c) {
      if (!("factoryAction" in i)) return failed;
      const request = i.factoryAction;
      if (t.projectKey !== request.projectKey) return failed;
      const factoryReply = omitUndefinedFields(await factory.open(request, { deadlineAt: wallDeadline(c) }));
      return { ...completed, result: { revision: revision(factoryReply), factoryReply } };
    },
    async factoryContinuation(t, i, c) {
      if (!("factoryAction" in i)) return failed;
      const request = i.factoryAction;
      if (!same(t, request)) return failed;
      const factoryReply = omitUndefinedFields(await factory.control(request, { deadlineAt: wallDeadline(c) }));
      return { ...completed, result: { revision: revision(factoryReply), factoryReply } };
    },
    async factoryAutopilot(t, i, c, w) {
      if (!("factoryAction" in i)) {
        if (!i.configure) return failed;
        if (t.projectKey !== "fleet" || i.enabled || i.revision.some(byte => byte !== 0)) return failed;
        const configured = omitUndefinedFields(await factory.configure(i.configure, { ...c, ...w }));
        return { ...completed, result: { revision: revision(configured), configured } };
      }
      const request = i.factoryAction;
      if (t.projectKey !== request.repositoryKey) return failed;
      const factoryReply = omitUndefinedFields(await factory.setMode(request, { deadlineAt: wallDeadline(c) }));
      return { ...completed, result: { revision: revision(factoryReply), factoryReply } };
    },
    async factoryRefinery(t, i, c) {
      if (!("factoryAction" in i)) return failed;
      const request = i.factoryAction;
      if (t.projectKey !== request.assignment.repositoryKey) return failed;
      const factoryReply = omitUndefinedFields(await factory.sync(request, { deadlineAt: wallDeadline(c) }));
      return { ...completed, result: { revision: revision(factoryReply), factoryReply } };
    },
    async researchWork(t, i, c, w) {
      return t.runId === i.runId ? confirm(research.work(i, { ...c, ...w })) : failed;
    },
    researchPrepare: (t, i, c, w) => confirm(research.prepare({ ...t, ...i }, { ...c, ...w })),
    async researchWithdraw(t, i, c, w) {
      return t.runId === i.runId ? confirm(research.withdraw(i, { ...c, ...w })) : failed;
    },
    async researchUpdate(t, i, c, w) {
      return t.runId === i.runId ? confirm(research.update(i, { ...c, ...w })) : failed;
    },
    researchHarnessStart: (t, i, c, w) => confirm(research.start({ ...t, ...i }, { ...c, ...w })),
    async researchHarnessReconcile(t, i, c, w) {
      return t.runId === i.runId ? confirm(research.reconcile(i, { ...c, ...w })) : failed;
    },
    todoChange: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).writes.todoChange(...args),
    operatorRespond: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).writes.operatorRespond(...args),
    researchApply: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).writes.researchApply(...args),
    notificationsChange: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).writes.notificationsChange(...args),
    setupDecide: (...args) => (d.work ?? reject(E.ERR_PROFILE_UNSUPPORTED)).writes.setupDecide(...args),
    checkoutRequest: (_, i, c) => performCheckout(i, c),
    checkoutExtend: (_, i, c) => performCheckout(i, c),
    checkoutRelease: (_, i, c) => performCheckout(i, c),
    checkoutCancel: (_, i, c) => performCheckout(i, c),
    checkoutDelegate: (_, i, c) => performCheckout(i, c),
    adminReloadMcp: (_, i, c, w) => confirm(d.mcp.reload({ ...c, ...w }, i.reloadThread && local(i.reloadThread))),
    adminLaunch: (_, i, c, w) => confirm(host.launch(i, { ...c, ...w })),
    async adminTrust(t, i, c, w) {
      const trustResult = omitUndefinedFields(await host.trust(t.projectKey, i, { ...c, ...w }));
      if (!i.trust) return trustResult.trusted ? completed : failed;
      return { ...completed, result: { revision: revision(trustResult), trustResult } };
    },
    async adminIcon(_, i, c, w) {
      const assignments = omitUndefinedFields(await host.icon(i, { ...c, ...w }));
      return i.assignment ? { ...completed, result: { revision: revision(assignments), assignments } } : completed;
    },
    async adminName(_, i, c, w) {
      const entries = omitUndefinedFields(await host.name(i, { ...c, ...w }));
      return i.assignment ? { ...completed, result: { revision: revision(entries), entries } } : completed;
    },
    async adminIntake(t, i, c, w) {
      if (i.peerId !== t.owner || !i.intake) return failed;
      const caller = { ...c, ...w };
      const { intake, resources } = i;
      let attachments;
      if (resources?.length) {
        if (!d.launchpadInput || resources.some(ref => ref.purpose !== "turnInput")) return failed;
        const [prompt, ...items] = await d.launchpadInput(caller, "intake:" + intake.requestId, "", resources);
        if (prompt.type !== "text" || prompt.text !== "" || items.length !== resources.length) return failed;
        attachments = await stageIntakeAttachments(items);
        caller.signal?.throwIfAborted();
      }
      const intakeResult = omitUndefinedFields(await host.intake({ ...intake, ...(attachments && { attachments }) }, caller));
      return { ...completed, result: { revision: revision(intakeResult), intakeResult } };
    },
    adminPeerPolicy: (_, i, c, w) => confirm(host.peerPolicy(i, { ...c, ...w })),
    async adminMembership(_, input, c, w) {
      const assignedRole = await host.membership(input, { ...c, ...w });
      if (typeof assignedRole === "boolean") return assignedRole ? completed : failed;
      return { ...completed, result: { revision: revision([input.peerId, assignedRole]), assignedRole } };
    },
    async outpostModelSync(_, i, c, w) {
      const sync = await d.outpost!.modelSync!(i, { ...c, ...w });
      if (typeof sync === "boolean") return sync ? completed : failed;
      return { ...completed, result: { revision: revision([w.workId, sync]), sync } };
    },
    async outpostUpdate(_, i, c, w) {
      const installation = await d.outpost!.update!(i, { ...c, ...w });
      if (typeof installation === "boolean") return installation ? completed : failed;
      if (!i.details) return installation.status === "updated" || installation.status === "up_to_date" ? completed : failed;
      return { ...completed, result: { revision: revision([w.workId, installation]), installation: omitUndefinedFields(installation) } };
    },
    outpostShutdown: (_, i, c, w) => confirm(d.outpost!.shutdown!(i, { ...c, ...w })),
  };
  // An unbound operation must fail the dispatcher's pre-admission check.
  if (!d.filePush) delete writes.filePush;
  if (!d.messaging?.exportOriginal) delete writes.messagingExportOriginal;
  if (!pty?.rename) delete writes.ptyRename;
  if (!d.outpost?.modelSync) delete writes.outpostModelSync;
  if (!d.outpost?.update) delete writes.outpostUpdate;
  if (!d.outpost?.shutdown) delete writes.outpostShutdown;
  return writes;
}

// Outpost self-management has no desktop implementation. Leaving those
// three operations unbound makes dispatch reject them before admission.
export function createDesktopPlatformHandlers(deps: DesktopPlatformServices) {
  return {
    reads: readsFor(deps),
    writes: writesFor(deps),
    // Called only by the live stream consumer. Revalidate the binding on each
    // delivery so a retired stream cannot grant credit to a resumed shell.
    acknowledgePty(input: Infer<typeof ptyStreamAck>, caller: OwnerContext) {
      const { pty } = deps;
      if (!pty?.service?.ack) reject(E.ERR_PROFILE_UNSUPPORTED);
      encodeValue(ptyStreamAck, input);
      const { sessionId, lease, streamId, bytes } = input;
      const viewer = caller.authenticatedOrigin;
      if (!(caller.grants & Pwf3GrantScope.SCOPE_PTY_OPERATE) || !pty.owns(viewer, sessionId, lease, streamId)) reject();
      pty.service.ack(viewer, { sessionId, bytes });
    },
  };
}
