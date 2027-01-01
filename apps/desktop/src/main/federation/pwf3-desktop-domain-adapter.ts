import { isStaleSteerError } from "../scheduled-actions/steer-turn-admission";
import { OwnerOperationError, type OwnerOperationContext, type OwnerThreadService, type TurnContext, type OwnerTurns } from "@pwragent/owner-core/owner-capabilities";
import { REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE } from "@pwragent/shared/contracts/remote-projects";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { DURABLE_TURN_REQUEST_RETENTION_MS, FACTORY_ADMISSION_CALLER_SCOPE } from "@pwragent/shared/contracts/durable-turn-requests";
import { Pwf3GrantScope } from "@pwragent/shared/contracts/pwf3";
import { authenticateMessageOrigin, authenticateMessagingOrigin } from "@pwragent/federation/federation-message-origin";
import { resolveTurnInputSource } from "@pwragent/owner-core/turn-input-source";
import { revision as wireRevision } from "@pwragent/federation/pwf3/cbor";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { projectWorkspaceGitSummary } from "@pwragent/owner-core/pwf3-domain-projections";
import { CommandError, commandWireOwner, type CommandProgress, type CommandReceiptStore, type CommandWork } from "@pwragent/owner-core/pwf3-command-receipts";
import type { FederationCapability, FederationLoadStatus } from "@pwragent/shared/contracts/federation";
import { navigationWorkingStatePath } from "@pwragent/shared/navigation-query-events";
import { resolveLandedPullRequest } from "@pwragent/shared/landed-pull-request";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  attributedOrigin, commands, queries, type CommandTag, type Dispatch, type DomainRead, type Lookup, type ResourceRef, type ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import type { DesktopApplicationsSnapshot } from "@pwragent/shared/contracts/settings";
import type { MessagingPlatformStatus } from "@pwragent/shared/contracts/messaging";
import type { FactoryPeerProjectsResponse } from "@pwragent/shared/factory-projection";
import { resolveDurableFederationCallerOrigin } from "@pwragent/shared/provider-automation-policy";
import {
  validateFactoryPeerConfigureRequest,
  validateFactoryPeerDispatchRequest,
} from "../factory/factory-federation-peer";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import { projectCodexEnvironmentRuntimeForWire, projectCreatedThread } from "../app-server/pwf3-owner-projections";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ThreadSettingsConflict } from "../app-server/thread-settings-state";
import { commandHandlers, DomainDispatcher, startOwnedThread, type OwnerCommands, type OwnerContext, type OwnerQueries } from "../app-server/pwf3-domain-dispatch";
import { type FederationServices, ServiceLinkRefusal } from "./federation-services";
import { SERVICE_LEASE_MS } from "./federation-service-socket";
import type { FederationPtyService } from "./federation-pty-service";
import type { RemoteProjectService } from "./remote-project-service";

type QueryTag = DomainRead["tag"];
type Method<K> = K extends `${infer D}.${infer A}` ? `${D}${Capitalize<A>}` : never;
type Bindings<K extends string> = { [T in K]: readonly [Method<T>, FederationCapability] };

// A scope covers a family of operations. Require the specific feature too,
// including for lookups and for calls delegated through a gateway.
const queryBindings = {
  "directory.roots": ["directoryRoots", "remote_project_management_v1"],
  "directory.browse": ["directoryBrowse", "remote_project_management_v1"],
  "directory.launchpad": ["directoryLaunchpad", "launchpad_metadata"],
  "thread.admission": ["threadAdmission", "thread_navigation"],
  "thread.skills": ["threadSkills", "file_pull"],
  "thread.backends": ["threadBackends", "thread_navigation"],
  "model.recents": ["modelRecents", "thread_detail"],
  "usage.activity": ["usageActivity", "thread_detail"],
  "usage.pricing": ["usagePricing", "thread_detail"],
  "usage.analysis": ["usageAnalysis", "thread_detail"],
  "output.inspect": ["outputInspect", "thread_detail"],
  "tools.history": ["toolsHistory", "thread_detail"],
  "queue.lookup": ["queueLookup", "turn_control"],
  "turn.active": ["turnActive", "turn_control"],
  "rewind.preview": ["rewindPreview", "turn_control"],
  "mcp.connections": ["mcpConnections", "thread_mcp_connections"],
  "mcp.threadConnections": ["mcpThreadConnections", "thread_mcp_connections"],
  "mcp.describe": ["mcpDescribe", "thread_mcp_connections"],
  "mcp.app": ["mcpApp", "thread_mcp_connections"],
  "mcp.servers": ["mcpServers", "thread_mcp_connections"],
  "agent.memory": ["agentMemory", "turn_control"],
  "files.recent": ["filesRecent", "file_pull"],
  "files.browse": ["filesBrowse", "file_pull"],
  "git.forge": ["gitForge", "thread_navigation"],
  "git.review": ["gitReview", "thread_navigation"],
  "git.preflight": ["gitPreflight", "thread_navigation"],
  "git.heldWakes": ["gitHeldWakes", "thread_navigation"],
  "git.drift": ["gitDrift", "thread_navigation"],
  "git.plan": ["gitPlan", "thread_navigation"],
  "git.pullRequests": ["gitPullRequests", "thread_navigation"],
  "git.status": ["gitStatus", "thread_navigation"],
  "git.workingState": ["gitWorkingState", "thread_navigation"],
  "git.commits": ["gitCommits", "thread_navigation"],
  "git.diff": ["gitDiff", "thread_navigation"],
  "git.lock": ["gitLock", "thread_navigation"],
  "pty.state": ["ptyState", "remote_pty"],
  "pty.list": ["ptyList", "remote_pty"],
  "pty.snapshot": ["ptySnapshot", "remote_pty"],
  "tcp.servers": ["tcpServers", "service_forward_v2"],
  "tcp.services": ["tcpServices", "service_forward_v2"],
  "messaging.pdf": ["messagingPdf", "messaging_route"],
  "messaging.platforms": ["messagingPlatforms", "messaging_route"],
  "messaging.destinations": ["messagingDestinations", "messaging_destinations"],
  "messaging.binding": ["messagingBinding", "messaging_route"],
  "admin.workspace": ["adminWorkspace", "peer_roles_v1"],
  "admin.applications": ["adminApplications", "peer_roles_v1"],
  "admin.capture": ["adminCapture", "peer_roles_v1"],
  "admin.load": ["adminLoad", "peer_roles_v1"],
  "admin.shutdown": ["adminShutdown", "peer_roles_v1"],
  "admin.update": ["adminUpdate", "peer_roles_v1"],
  "admin.hostPolicy": ["adminHostPolicy", "peer_roles_v1"],
  "admin.peers": ["adminPeers", "peer_roles_v1"],
  "admin.probe": ["adminProbe", "peer_roles_v1"],
  "factory.items": ["factoryItems", "factory_federation_v2"],
  "factory.prStates": ["factoryPrStates", "factory_federation_v2"],
  "factory.projects": ["factoryProjects", "factory_federation_v2"],
  "factory.policies": ["factoryPolicies", "factory_federation_v2"],
  "todo.review": ["todoReview", "thread_todos"],
  "todo.environment": ["todoEnvironment", "thread_todos"],
  "todo.autoFix": ["todoAutoFix", "thread_todos"],
  "operator.state": ["operatorState", "operator_requests"],
  "notifications.state": ["notificationsState", "agent_notifications"],
  "factory.state": ["factoryState", "factory_federation_v2"],
  "checkout.state": ["checkoutState", "factory_federation_v2"],
  "navigation.workspace": ["navigationWorkspace", "thread_navigation"],
  "navigation.launchpad": ["navigationLaunchpad", "launchpad_metadata"],
  "search.metadata": ["searchMetadata", "federated_search"],
  "files.resolve": ["filesResolve", "file_pull"],
  "messaging.originals": ["messagingOriginals", "messaging_original_attachments_v1"],
  "launchpad.status": ["launchpadStatus", "launchpad_metadata"],
  "operator.requests": ["operatorRequests", "operator_requests"],
  "notifications.snapshot": ["notificationsSnapshot", "agent_notifications"],
  "research.snapshot": ["researchSnapshot", "thread_research"],
  "research.changes": ["researchChanges", "thread_research"],
  "research.events": ["researchEvents", "thread_research"],
  "research.search": ["researchSearch", "thread_research"],
  "research.readItem": ["researchReadItem", "thread_research"],
  "research.harnessStatus": ["researchHarnessStatus", "thread_research"],
  "research.harnessCheck": ["researchHarnessCheck", "thread_research"],
  "research.listMathosSwarms": ["researchListMathosSwarms", "thread_research"],
  "checkout.discovery": ["checkoutDiscovery", "factory_federation_v2"],
  "checkout.status": ["checkoutStatus", "factory_federation_v2"],
  "owner.watch": ["ownerWatch", "thread_navigation"],
  "todo.cards": ["todoCards", "thread_todos"],
  "operator.queue": ["operatorQueue", "operator_requests"],
  "research.records": ["researchRecords", "thread_research"],
  "notifications.inbox": ["notificationsInbox", "agent_notifications"],
  "setup.proposals": ["setupProposals", "setup_proposals"],
} as const satisfies Bindings<QueryTag>;

const commandBindings = {
  "directory.register": ["directoryRegister", "remote_project_management_v1"],
  "directory.remove": ["directoryRemove", "remote_project_management_v1"],
  "directory.archive": ["directoryArchive", "remote_project_management_v1"],
  "directory.seen": ["directorySeen", "remote_project_management_v1"],
  "attention.release": ["attentionRelease", "thread_navigation"],
  "thread.create": ["threadCreate", "turn_control"],
  "thread.fork": ["threadFork", "turn_control"],
  "thread.archive": ["threadArchive", "thread_navigation"],
  "thread.restore": ["threadRestore", "thread_navigation"],
  "thread.undoArchive": ["threadUndoArchive", "thread_navigation"],
  "thread.rename": ["threadRename", "thread_navigation"],
  "thread.seen": ["threadSeen", "thread_navigation"],
  "thread.reaction": ["threadReaction", "thread_navigation"],
  "thread.lock": ["threadLock", "thread_navigation"],
  "thread.hibernate": ["threadHibernate", "thread_navigation"],
  "thread.pin": ["threadPin", "thread_navigation"],
  "thread.settle": ["threadSettle", "thread_settle_snooze"],
  "directory.settle": ["directorySettle", "thread_settle_snooze"],
  "thread.snooze": ["threadSnooze", "thread_settle_snooze"],
  "thread.undoPlacement": ["threadUndoPlacement", "thread_navigation"],
  "thread.reorderPins": ["threadReorderPins", "thread_navigation"],
  "directory.pin": ["directoryPin", "remote_project_management_v1"],
  "directory.reorderPins": ["directoryReorderPins", "remote_project_management_v1"],
  "thread.mount": ["threadMount", "thread_grouping"],
  "thread.parent": ["threadParent", "thread_parent_mutation_v1"],
  "thread.order": ["threadOrder", "thread_grouping"],
  "thread.collapse": ["threadCollapse", "thread_grouping"],
  "turn.start": ["turnStart", "turn_control"],
  "turn.steer": ["turnSteer", "turn_control"],
  "turn.queue": ["turnQueue", "turn_control"],
  "turn.restart": ["turnRestart", "turn_control"],
  "queue.edit": ["queueEdit", "turn_control"],
  "queue.cancel": ["queueCancel", "turn_control"],
  "queue.release": ["queueRelease", "turn_control"],
  "queue.reorder": ["queueReorder", "turn_queue_reorder"],
  "queue.pause": ["queuePause", "turn_queue_pause"],
  "turn.recover": ["turnRecover", "turn_control"],
  "review.start": ["reviewStart", "turn_control"],
  "review.pr": ["reviewPr", "turn_control"],
  "review.extended": ["reviewExtended", "turn_control"],
  "review.messaging": ["reviewMessaging", "messaging_route"],
  "turn.control": ["turnControl", "turn_control"],
  "turn.interrupt": ["turnInterrupt", "turn_control"],
  "agent.stop": ["agentStop", "turn_control"],
  "agent.dismissFailed": ["agentDismissFailed", "sub_agent_failure_dismissal"],
  "thread.compact": ["threadCompact", "turn_control"],
  "thread.rewind": ["threadRewind", "turn_control"],
  "thread.undoRewind": ["threadUndoRewind", "turn_control"],
  "schedule.upsert": ["scheduleUpsert", "scheduled_actions"],
  "schedule.cancel": ["scheduleCancel", "scheduled_actions"],
  "schedule.run": ["scheduleRun", "scheduled_actions"],
  "mcp.configure": ["mcpConfigure", "thread_mcp_connections"],
  "execution.set": ["executionSet", "turn_control"],
  "execution.queue": ["executionQueue", "turn_control"],
  "execution.cancel": ["executionCancel", "turn_control"],
  "runtime.option": ["runtimeOption", "turn_control"],
  "thread.agent": ["threadAgent", "turn_control"],
  "agent.writeMemory": ["agentWriteMemory", "turn_control"],
  "thread.tokenMiser": ["threadTokenMiser", "turn_control"],
  "thread.jobMonitor": ["threadJobMonitor", "thread_job_monitor_control"],
  "thread.model": ["threadModel", "turn_control"],
  "model.record": ["modelRecord", "thread_detail"],
  "mcp.call": ["mcpCall", "thread_mcp_connections"],
  "approval.decide": ["approvalDecide", "pending_request_control"],
  "approval.guardian": ["approvalGuardian", "pending_request_control"],
  "environment.continue": ["environmentContinue", "environment_actions"],
  "environment.acknowledge": ["environmentAcknowledge", "environment_actions"],
  "environment.run": ["environmentRun", "environment_actions"],
  "environment.stop": ["environmentStop", "environment_actions"],
  "environment.set": ["environmentSet", "environment_actions"],
  "launchpad.ensure": ["launchpadEnsure", "launchpad_metadata"],
  "directory.attach": ["directoryAttach", "remote_project_management_v1"],
  "directory.detach": ["directoryDetach", "remote_project_management_v1"],
  "launchpad.materialize": ["launchpadMaterialize", "launchpad_metadata"],
  "launchpad.manage": ["launchpadManage", "launchpad_metadata"],
  "files.record": ["filesRecord", "file_pull"],
  "git.clone": ["gitClone", "remote_project_management_v1"],
  "git.cancelClone": ["gitCancelClone", "remote_project_management_v1"],
  "git.detach": ["gitDetach", "thread_git_actions_v1"],
  "git.autoDispatch": ["gitAutoDispatch", "thread_git_actions_v1"],
  "git.cancelDispatch": ["gitCancelDispatch", "thread_git_actions_v1"],
  "git.dispatch": ["gitDispatch", "thread_git_actions_v1"],
  "git.watch": ["gitWatch", "thread_pr_watch_control_v1"],
  "git.automation": ["gitAutomation", "project_forge_automation"],
  "git.resolveWake": ["gitResolveWake", "thread_git_actions_v1"],
  "git.merge": ["gitMerge", "thread_pull_request_merge_v1"],
  "git.squashMerge": ["gitSquashMerge", "thread_pull_request_merge_v1"],
  "git.expectedBranch": ["gitExpectedBranch", "thread_git_actions_v1"],
  "git.retainDrift": ["gitRetainDrift", "thread_git_actions_v1"],
  "git.switch": ["gitSwitch", "thread_git_actions_v1"],
  "git.draft": ["gitDraft", "thread_git_actions_v1"],
  "git.commitPush": ["gitCommitPush", "thread_git_actions_v1"],
  "git.handoff": ["gitHandoff", "thread_git_actions_v1"],
  "git.newWorktree": ["gitNewWorktree", "thread_git_actions_v1"],
  "git.recreate": ["gitRecreate", "thread_git_actions_v1"],
  "git.moveMain": ["gitMoveMain", "thread_git_actions_v1"],
  "git.remove": ["gitRemove", "thread_git_actions_v1"],
  "pty.open": ["ptyOpen", "remote_pty"],
  "pty.resize": ["ptyResize", "remote_pty"],
  "pty.detach": ["ptyDetach", "remote_pty"],
  "pty.reattach": ["ptyReattach", "remote_pty"],
  "pty.close": ["ptyClose", "remote_pty"],
  "tcp.stopServer": ["tcpStopServer", "service_forward_v2"],
  "todo.change": ["todoChange", "thread_todos"],
  "operator.respond": ["operatorRespond", "operator_requests"],
  "research.apply": ["researchApply", "thread_research"],
  "notifications.change": ["notificationsChange", "agent_notifications"],
  "setup.decide": ["setupDecide", "setup_proposals"],
  "tcp.declareLink": ["tcpDeclareLink", "service_forward_v2"],
  "tcp.lease": ["tcpLease", "service_forward_v2"],
  "tcp.renew": ["tcpRenew", "service_forward_v2"],
  "tcp.release": ["tcpRelease", "service_forward_v2"],
  "tcp.open": ["tcpOpen", "service_forward_v2"],
  "tcp.close": ["tcpClose", "service_forward_v2"],
  "tcp.remove": ["tcpRemove", "service_forward_v2"],
  "dependency.write": ["dependencyWrite", "thread_dependencies_v1"],
  "todo.write": ["todoWrite", "thread_todos"],
  "todo.review": ["todoReview", "thread_todos"],
  "todo.resolve": ["todoResolve", "thread_todos"],
  "todo.batch": ["todoBatch", "thread_todos"],
  "todo.check": ["todoCheck", "thread_todos"],
  "todo.project": ["todoProject", "thread_todos"],
  "todo.access": ["todoAccess", "thread_todos"],
  "todo.action": ["todoAction", "thread_todos"],
  "todo.plan": ["todoPlan", "thread_todos"],
  "todo.disarm": ["todoDisarm", "thread_todos"],
  "todo.deploy": ["todoDeploy", "thread_todos"],
  "todo.ack": ["todoAck", "thread_todos"],
  "operator.reply": ["operatorReply", "operator_requests"],
  "notifications.seen": ["notificationsSeen", "agent_notifications"],
  "notifications.dismiss": ["notificationsDismiss", "agent_notifications"],
  "notifications.manage": ["notificationsManage", "agent_notifications"],
  "handoff.prepare": ["handoffPrepare", "thread_handoff"],
  "handoff.send": ["handoffSend", "thread_handoff"],
  "handoff.import": ["handoffImport", "thread_handoff"],
  "messaging.deliver": ["messagingDeliver", "messaging_route"],
  "messaging.unbind": ["messagingUnbind", "messaging_binding_revoke_v1"],
  "file.push": ["filePush", "file_push"],
  "messaging.exportOriginal": ["messagingExportOriginal", "messaging_original_attachments_v1"],
  "pty.rename": ["ptyRename", "remote_pty"],
  "messaging.upload": ["messagingUpload", "messaging_files"],
  "factory.step": ["factoryStep", "factory_federation_v2"],
  "factory.pr": ["factoryPr", "factory_federation_v2"],
  "factory.continuation": ["factoryContinuation", "factory_federation_v2"],
  "factory.autopilot": ["factoryAutopilot", "factory_federation_v2"],
  "factory.refinery": ["factoryRefinery", "factory_federation_v2"],
  "research.work": ["researchWork", "thread_research"],
  "research.prepare": ["researchPrepare", "thread_research"],
  "research.withdraw": ["researchWithdraw", "thread_research"],
  "research.update": ["researchUpdate", "thread_research"],
  "research.harnessStart": ["researchHarnessStart", "thread_research"],
  "research.harnessReconcile": ["researchHarnessReconcile", "thread_research"],
  "checkout.request": ["checkoutRequest", "factory_federation_v2"],
  "checkout.extend": ["checkoutExtend", "factory_federation_v2"],
  "checkout.release": ["checkoutRelease", "factory_federation_v2"],
  "checkout.cancel": ["checkoutCancel", "factory_federation_v2"],
  "checkout.delegate": ["checkoutDelegate", "factory_federation_v2"],
  "admin.reloadMcp": ["adminReloadMcp", "peer_roles_v1"],
  "admin.launch": ["adminLaunch", "peer_roles_v1"],
  "admin.trust": ["adminTrust", "peer_roles_v1"],
  "admin.icon": ["adminIcon", "peer_roles_v1"],
  "admin.name": ["adminName", "peer_roles_v1"],
  "admin.intake": ["adminIntake", "peer_roles_v1"],
  "admin.peerPolicy": ["adminPeerPolicy", "peer_roles_v1"],
  "admin.membership": ["adminMembership", "peer_roles_v1"],
  "outpost.modelSync": ["outpostModelSync", "outpost_model_sync_v1"],
  "outpost.update": ["outpostUpdate", "outpost_self_update_v1"],
  "outpost.shutdown": ["outpostShutdown", "outpost_host_policy_v1"],
} as const satisfies Bindings<CommandTag>;

type Registry = Pick<DesktopBackendRegistry,
  "getActiveTurnForThread" | "isThreadLocked" | "listBackends" | "listThreadMcpServers" | "describeThreadMcpConnections"
  | "readThreadMcpConnections" | "setThreadMcpConnections" | "setThreadLock" | "renameThread" | "startThread" | "forkThread"
  | "setThreadJobMonitorCreation" | "setThreadTokenMiser" | "setThreadModelSettings" | "interruptTurn"
  | "validateThreadSettingsChange"
  | "runCodexEnvironmentAction" | "setCodexThreadEnvironment" | "undoThreadRewind"
  | "onEvent" | "unsnoozeThreadAndAncestorsOnOperatorReply" | "submitTurn" | "submitTurnIfIdle" | "steerTurn"
  | "resolveNextTurnExecutionMode" | "resolveTurnExecutionMode" | "assertAgentMessageWithinThreadAccess">;

type Request = DomainRead | Dispatch | Lookup;
type Policy = {
  capabilities(viewer: string): readonly FederationCapability[];
  // Check the complete target (including nested targets and any revisions)
  // on the owner. Receipt lookups have no typedInput.
  authorize(context: OwnerContext, request: Request, caps: readonly FederationCapability[]): boolean;
};

export type DesktopDomainOptions = Policy & {
  threadService?: OwnerThreadService;
  turnService?: OwnerTurns;
  accepted?(viewer: string, thread: ReturnType<typeof local>, outcome: import("./turn-input-viewers").TurnInputOutcome): void;
  origin?: OwnerOperationContext["origin"];
  owner: string;
  // Supply SqliteCommandReceiptStore from the profile's storage adapter.
  store: CommandReceiptStore;
  registry?: Registry;
  launchDirectoryExists?: (path: string) => Promise<boolean>;
  admissionState?: OwnerQueries["threadAdmission"];
  listProviders?: import("./federation-backend-bridge").FederationBackendOperations["listBackends"];
  admitSteer?: import("./federation-backend-bridge").FederationBackendOperations["steerTurn"];
  navigation?: {
    markLocalThreadSeen: typeof import("../app-server/mark-local-thread-seen").markLocalThreadSeen;
    setLocalDirectoryPin: typeof import("../app-server/local-directory-pins").setLocalDirectoryPin;
    setLocalThreadSnooze: typeof import("../app-server/thread-snooze-service").setLocalThreadSnooze;
    setLocalThreadSettled: typeof import("../app-server/thread-settle-service").setLocalThreadSettled;
  };
  admin?: {
    readApplications(): Promise<DesktopApplicationsSnapshot>;
    getLoadStatus(): Promise<FederationLoadStatus>;
  };
  recents?: Pick<typeof import("../storage/desktop-recents-service"), "listModelSettingsRecents" | "recordModelSettingsRecent">;
  messagingPlatforms?: () => Promise<MessagingPlatformStatus[]>;
  factoryProjects?: (viewer: string, request?: import("@pwragent/shared/factory-projection").FactoryPeerProjectsRequest) => Promise<FactoryPeerProjectsResponse>;
  // An immutable, viewer-filtered navigation observation and its owner cursor.
  workspaceGit?: {
    working(thread: ThreadKey, context: Parameters<OwnerQueries["gitWorkingState"]>[1]): ReturnType<OwnerQueries["gitWorkingState"]>;
    patch(thread: ThreadKey, revision: Uint8Array, context: Parameters<OwnerQueries["gitDiff"]>[1]): ReturnType<OwnerQueries["gitDiff"]>;
  };
  gitRefresh?: Partial<Pick<import("./federation-backend-bridge").FederationBackendOperations,
    "refreshDirectoryGitStatuses" | "refreshThreadGitWorkingState" | "refreshThreadPullRequests">>;
  inventory?(viewer: string, signal: AbortSignal): Promise<{
    index: NavigationQueryIndex;
    snapshot: { epoch: bigint; seq: bigint };
  }>;
  projects?: Pick<RemoteProjectService, "handle">;
  tcp?: {
    services: Pick<FederationServices, "list" | "lease" | "release" | "renew" | "remove" | "ownsLease"> & Partial<Pick<FederationServices, "declareLink" | "listServers" | "stopServer">>;
    threads(viewer: string): Iterable<ThreadKey>;
    // Point lookup against the same live visibility index as threads().
    hasThread(viewer: string, thread: ThreadKey): boolean;
  };
  pty?: {
    terminateBackground?: import("./federation-backend-bridge").FederationBackendOperations["terminateBackgroundTerminal"];
    service: Pick<FederationPtyService, "resize" | "close">;
    owns(viewer: string, session: string, lease: string, stream?: number): boolean;
  };
  // The composition root owns the durable link-origin index.
  recordCreation?(authority: NonNullable<OwnerContext["threadAuthority"]>, created: ThreadKey): void;
  allowExecutionOverrides?(context: OwnerContext, request: Dispatch, caps: readonly FederationCapability[]): boolean;
  // Resolve only owner-verified, caller/target-bound references. An absent
  // resolver disables submissions with resources, never strips them.
  input?(context: OwnerContext, thread: ThreadKey, text: string, refs: ResourceRef[]): Promise<AppServerTurnInputItem[]>;
  // Optional native platform operations. Each consumes the exact registered
  // selector or target and typed input, never an embedded method envelope.
  reads?: Partial<OwnerQueries>;
  writes?: Partial<OwnerCommands>;
};

function deny(code: E = E.ERR_SCOPE_DENIED): never {
  throw new CommandError(code);
}

export function local({ threadId, backend }: ThreadKey) {
  if (!isAppServerBackendKind(backend)) deny(E.ERR_PROFILE_UNSUPPORTED);
  return { threadId, backend };
}

export function revision(value: unknown) {
  const json = JSON.stringify(value, (_, item) => typeof item === "bigint" ? { integer: String(item) } : item);
  return createHash("sha256").update(json).digest().subarray(0, 16);
}

export function page<T>(items: T[], { cursor, limit = 200 }: { cursor?: Uint8Array; limit?: number }) {
  const start = cursor?.length === 20 ? Buffer.from(cursor).readUInt32BE() : 0;
  if (cursor && (!start || start >= items.length || !revision(items).equals(cursor.subarray(4)))) deny(E.ERR_CURSOR_EXPIRED);
  const end = start + limit;
  if (end >= items.length) return { items: items.slice(start) };
  const nextCursor = Buffer.concat([Buffer.alloc(4), revision(items)]);
  nextCursor.writeUInt32BE(end);
  return { items: items.slice(start, end), nextCursor };
}

const completed = { state: "completed", outcome: "completed" } as const;
const failed = { state: "completed", outcome: "failed" } as const;

function registryReads(registry: Registry, { admissionState: admission, listProviders }: DesktopDomainOptions): Partial<OwnerQueries> {
  return {
    async threadBackends(selector) {
      if (selector.providerQuery) {
        if (selector.cursor || selector.limit) deny(E.ERR_INVALID_REQUEST);
        const result = await listProviders?.(selector.providerQuery) ?? unsupported();
        const backends = result.backends.map(provider => {
          const runtime = provider.acp?.runtime;
          if (!runtime?.agentCapabilities || !provider.acp) return provider;
          const caps = runtime.agentCapabilities;
          // Closed PWF3 wire schemas reject provider-native extensions like
          // `raw` and `_meta` (e.g. Antigravity and Grok ACP capabilities).
          const agentCapabilities = omitUndefinedFields({
            loadSession: caps.loadSession,
            sessionHistoryReplay: caps.sessionHistoryReplay,
            session: caps.session && {
              list: caps.session.list,
              resume: caps.session.resume,
              close: caps.session.close,
              delete: caps.session.delete,
              fork: caps.session.fork,
              cancel: caps.session.cancel,
              additionalDirectories: caps.session.additionalDirectories,
            },
            prompt: caps.prompt && {
              image: caps.prompt.image,
              audio: caps.prompt.audio,
              embeddedContext: caps.prompt.embeddedContext,
            },
            mcp: caps.mcp && {
              http: caps.mcp.http,
              sse: caps.mcp.sse,
              acp: caps.mcp.acp,
              stdio: caps.mcp.stdio,
            },
            auth: caps.auth && {
              logout: caps.auth.logout,
            },
            providers: caps.providers,
          });
          return { ...provider, acp: { ...provider.acp, runtime: { ...runtime, agentCapabilities } } };
        });
        return { items: [], providers: omitUndefinedFields({ ...result, backends }) };
      }
      const { backends } = await registry.listBackends();
      return page(backends.map(({ kind, label }) => ({ id: kind, name: label })), selector);
    },
    async threadAdmission(thread, context) {
      if (thread.ownerAdmission) return admission ? admission(thread, context) : unsupported();
      const target = local(thread);
      const status = await registry.isThreadLocked(target) ? "locked"
        : registry.getActiveTurnForThread(target) ? "busy" : "idle";
      return { id: thread.threadId, status, revision: revision([thread.backend, thread.threadId, status]) };
    },
    async turnActive(thread) {
      const active = registry.getActiveTurnForThread(local(thread));
      return active ? { turnId: active.turnId } : {};
    },
    async mcpThreadConnections(selector) {
      if (selector.mcpDetails) {
        const mcpSelection = await registry.readThreadMcpConnections(local(selector.thread));
        return { items: [], mcpSelection };
      }
      const { connections } = await registry.describeThreadMcpConnections(local(selector.thread));
      return page(connections.map(({ connectionId, state, configured }) => ({
        id: connectionId, status: state, revision: revision([connectionId, state, configured]),
      })), selector);
    },
    async mcpDescribe(selector) {
      if (selector.mcpDetails) {
        const { backend, threadId, ...report } = await registry.describeThreadMcpConnections(local(selector.thread));
        if (backend !== selector.thread.backend || threadId !== selector.thread.threadId) deny();
        // Older viewers reject unknown record keys, even optional ones.
        if (!selector.mcpAuthorizationFailures) delete report.authorizationFailures;
        if (!selector.mcpEventDiscovery) {
          report.connections = report.connections.map(({ eventDiscovery: _outcome, ...connection }) => connection);
        }
        return { items: [], mcpReport: omitUndefinedFields(report) };
      }
      const { connections } = await registry.describeThreadMcpConnections(local(selector.thread));
      return page(connections.map(({ connectionId, displayName }) => ({ id: connectionId, name: displayName })), selector);
    },
    async mcpServers(selector) {
      if (selector.mcpDetails) {
        const { backend, threadId, ...inventory } = await registry.listThreadMcpServers({
          ...local(selector.thread), ...selector.mcpDetails,
        });
        if (backend !== selector.thread.backend || threadId !== selector.thread.threadId) deny();
        return { items: [], mcpInventory: omitUndefinedFields(inventory) };
      }
      const { servers } = await registry.listThreadMcpServers(local(selector.thread));
      return page(servers.map(({ name }) => ({ id: name, name })), selector);
    },
  };
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += ch.length;
  }
  return value.slice(0, end);
}

// One owner-local subscription while work is outstanding. Install before
// submission because even a terminal event can precede the admission ACK.
function queueProgress(registry: Registry, update: DomainDispatcher["receipts"]["update"]) {
  const pending = new Map<string, {
    work: CommandWork;
    thread: ThreadKey;
    queuedCommand: boolean;
    includeRefusalReason: boolean;
    observed: boolean;
    startedTurnId: string | undefined;
    timer: NodeJS.Timeout;
  }>();
  let unsubscribe: (() => void) | undefined;
  function forget(id: string) {
    clearTimeout(pending.get(id)?.timer);
    pending.delete(id);
    if (!pending.size) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  }
  return async <T extends { status: string }>(work: CommandWork, thread: ThreadKey, queuedCommand: boolean,
    submit: () => Promise<T>, includeRefusalReason = false) => {
    unsubscribe ??= registry.onEvent(({ backend, federationTarget, notification }) => {
      if (federationTarget || notification.method !== "thread/turnQueue/updated") return;
      const { queueEntryId, threadId, status, turnId, terminalStatus, errorMessage } = notification.params;
      if (typeof queueEntryId !== "string") return;
      const item = pending.get(queueEntryId);
      if (!item || backend !== item.thread.backend || threadId !== item.thread.threadId) return;
      item.observed = true;
      const trimmedError = typeof errorMessage === "string" ? errorMessage.trim() : "";
      const refusalReason = status === "cancelled" && item.includeRefusalReason && trimmedError.length > 0
        ? truncateUtf8(trimmedError, 1024) : undefined;
      const result = item.queuedCommand ? { queueEntryId }
        : turnId ? { turnId }
        : refusalReason ? { refusalReason } : undefined;
      try {
        if (status === "started" && turnId) {
          item.startedTurnId = turnId;
          update(item.work, { state: "dispatched", result });
        } else if (status === "failed") {
          // As in DurableTurnRequestService, a lost submission ACK cannot
          // establish a provider outcome. Preserve any confirmed start.
          const receipt = update(item.work, { state: "uncertain" });
          if (receipt.state !== "dispatched") forget(queueEntryId);
        } else if (status === "cancelled" || status === "terminal") {
          // An availability transition (idle, notLoaded) is not a provider outcome.
          const outcome = status !== "terminal" ? status
            : terminalStatus === "turn/cancelled" || terminalStatus === "cancelled" ? "cancelled"
            : terminalStatus === "turn/completed" || terminalStatus === "completed" ? "completed"
            : terminalStatus === "turn/failed" || terminalStatus === "failed" ? "failed" : undefined;
          if (!outcome) return;
          update(item.work, { state: "completed", outcome, result });
          forget(queueEntryId);
        }
      } catch (error) {
        if (!(error instanceof CommandError && error.code === E.ERR_RESOURCE_NOT_FOUND)) throw error;
        forget(queueEntryId);
      }
    });
    const timer = setTimeout(() => forget(work.workId), DURABLE_TURN_REQUEST_RETENTION_MS).unref();
    const item = { work, thread, queuedCommand, includeRefusalReason, observed: false, startedTurnId: undefined, timer };
    pending.set(work.workId, item);
    try {
      const result = await submit();
      if (result.status === "busy") forget(work.workId);
      return { result, progress: item };
    } catch (error) {
      // Validation may throw before enqueue. Conversely an overlay write can
      // throw after admission, when the registry still owns the queued work.
      if (!item.observed) forget(work.workId);
      throw error;
    }
  };
}

// Desktop services can explicitly set optional fields to undefined. Wire
// structs require omission, and must still reject undeclared fields.
/**
 * The wire has no key for the planned time, and a viewer on an older build
 * would refuse the whole reply over one. It still reads "Reconnecting".
 */
function withoutNextAttempt(status: MessagingPlatformStatus): MessagingPlatformStatus {
  return {
    ...status,
    degradationReasons: status.degradationReasons?.map((reason) =>
      reason.kind === "reconnecting" ? { ...reason, nextAttemptAt: undefined } : reason),
  };
}

export function omitUndefinedFields<T extends object>(result: T): T {
  const copy = structuredClone(result);
  function omit(value: object) {
    for (const [key, field] of Object.entries(value)) {
      if (field === undefined) Reflect.deleteProperty(value, key);
      else if (field && typeof field === "object") omit(field);
    }
  }
  omit(copy);
  return copy;
}

export function nativeTurnContext(owner: string, caller: OwnerContext,
  origin: NonNullable<DesktopDomainOptions["origin"]>, executing = false): TurnContext {
  const principal = caller.authenticatedOrigin;
  return {
    owner, principal, route: caller.route ?? [principal], delegatedNamespace: caller.callerNamespace,
    ...(!executing && { monotonicDeadline: caller.monotonicDeadline, signal: caller.signal }),
    current() {
      const live = caller.currentAccess?.();
      if (!live) return;
      const grants = live.grants & caller.grants;
      return {
        control: (grants & 7n) === 7n && live.caps.includes("turn_control"),
        durable: live.caps.includes("durable_turn_requests_v1"),
        attachments: !!(grants & 512n) && live.caps.includes("turn_input_blobs"),
      };
    },
    allows: target => !!caller.currentAccess?.()?.threadAuthority?.allows(() => [origin(target)]),
  };
}

function registryWrites(registry: Registry, options: DesktopDomainOptions,
  update: DomainDispatcher["receipts"]["update"]): Partial<OwnerCommands> {
  const track = queueProgress(registry, update);
  function source(context: OwnerContext, origin?: Parameters<typeof authenticateMessageOrigin>[0]["messageOrigin"]) {
    if (origin) return resolveTurnInputSource({ messageOrigin: origin });
    return resolveDurableFederationCallerOrigin({ callerScope: context.callerNamespace }) === "federated_operator"
      ? "federation" : "automation";
  }
  function attribution(context: OwnerContext, origin: Parameters<typeof authenticateMessageOrigin>[0]["messageOrigin"],
    contact?: Parameters<typeof authenticateMessagingOrigin>[0]) {
    const messageOrigin = contact ? authenticateMessagingOrigin(contact, context.authenticatedOrigin)
      : authenticateMessageOrigin({ messageOrigin: origin, sourceInstanceId: context.authenticatedOrigin });
    const turnInputSource = source(context, messageOrigin);
    const origins = { federation: "manual", messaging: "messaging" } as const;
    return { messageOrigin, turnInputSource,
      origin: turnInputSource === "federation" || turnInputSource === "messaging" ? origins[turnInputSource] : "automation" as const };
  }
  async function input(context: OwnerContext, target: ThreadKey, message: { input: string; resources?: ResourceRef[] }) {
    if (!message.resources?.length) return [{ type: "text" as const, text: message.input }];
    if (!options.input) deny(E.ERR_PROFILE_UNSUPPORTED);
    return options.input(context, target, message.input, message.resources);
  }
  return {
    async threadCreate(_, { backend, projectKey, title, cwd, ...settings }, context) {
      if (!isAppServerBackendKind(backend)) return failed;
      if (cwd !== undefined && !isAbsolute(cwd)) return failed;
      if (projectKey !== undefined) {
        const observation = await options.inventory?.(context.authenticatedOrigin, new AbortController().signal);
        const project = observation?.index.directories.find(dir => dir.key === projectKey);
        if (!project?.path || !isAbsolute(project.path) || project.localAvailability === "unconfigured"
          || project.kind === "unlinked") return failed;
        if (cwd && cwd !== project.path) return failed;
        cwd = project.path;
      }
      const { threadAuthority } = context;
      if (!options.recordCreation || !threadAuthority) return failed;
      const recordCreation = options.recordCreation.bind(options);
      const created = await startOwnedThread(registry, { ...settings, backend, cwd, directoryKey: projectKey }, {
        title, recheck: () => context.recheck?.(), created({ backend, threadId }) { recordCreation(threadAuthority, { backend, threadId }); },
      });
      return { ...completed, result: omitUndefinedFields(projectCreatedThread("thread.create", created)) };
    },
    async threadFork(thread, { turnId, title, projectKey, ...settings }, context) {
      if (!options.recordCreation || !context.threadAuthority) return failed;
      const project = projectKey === undefined ? undefined : (await options.inventory?.(
        context.authenticatedOrigin, new AbortController().signal,
      ))?.index.directories.find(dir => dir.key === projectKey);
      if (projectKey !== undefined && (!project?.path || !isAbsolute(project.path)
        || project.localAvailability === "unconfigured" || project.kind === "unlinked")) return failed;
      if (settings.directoryPath && (!isAbsolute(settings.directoryPath)
        || (project && project.path !== settings.directoryPath))) return failed;
      const fork = await registry.forkThread({
        ...settings, ...(project && { directoryKind: project.kind, directoryLabel: project.label, directoryPath: project.path }),
        backend: local(thread).backend, sourceThreadId: thread.threadId, lastTurnId: turnId,
      });
      const result = { backend: fork.backend, threadId: fork.threadId };
      options.recordCreation(context.threadAuthority, result);
      if (title !== undefined) await registry.renameThread({ ...result, name: title });
      return { ...completed, result: omitUndefinedFields(projectCreatedThread("thread.fork", fork)) };
    },
    async threadLock(thread, { enabled, placementInput }, context) {
      const result = await registry.setThreadLock({ ...local(thread), locked: enabled, ...placementInput }, {
        source: "peer", sourceInstanceId: context.authenticatedOrigin,
      });
      return placementInput ? placementResponse(result) : completed;
    },
    async threadTokenMiser(thread, { enabled }) {
      await registry.setThreadTokenMiser({ ...local(thread), enabled: enabled === "inherit" ? null : enabled });
      return completed;
    },
    async threadJobMonitor(thread, { enabled }) {
      await registry.setThreadJobMonitorCreation({ ...local(thread), enabled });
      return completed;
    },
    async threadModel(thread, model, context) {
      if (model.backend !== thread.backend) return failed;
      if (model.phoneSettings) {
        if (!context.phoneSettings || !model.modelOptions?.model || model.model !== model.modelOptions.model) return failed;
        try {
          const authorize = () => {
            context.recheck?.();
            if (!context.currentAccess?.()) throw new CommandError(E.ERR_SCOPE_DENIED);
          };
          const modelResult = omitUndefinedFields(await registry.setThreadModelSettings({ ...local(thread),
            model: model.modelOptions.model, reasoningEffort: model.modelOptions.reasoningEffort }, {
            expectedRevision: model.phoneSettings.expectedRevision, authorize,
          }));
          return { ...completed, result: { revision: revision(modelResult), modelResult } };
        } catch (error) {
          return error instanceof ThreadSettingsConflict || error instanceof CommandError ? failed : { state: "uncertain" as const };
        }
      }
      if (model.modelOptions) {
        const modelResult = omitUndefinedFields(await registry.setThreadModelSettings({ ...local(thread), ...model.modelOptions }));
        return { ...completed, result: { revision: revision(modelResult), modelResult } };
      }
      await registry.setThreadModelSettings({ ...local(thread), model: model.model, reasoningEffort: model.effort });
      return completed;
    },
    async mcpConfigure(thread, { connections, mcpOptions }) {
      const mcpSelection = await registry.setThreadMcpConnections({ ...local(thread), connectionIds: connections, ...mcpOptions });
      return mcpOptions ? { ...completed, result: { revision: revision(mcpSelection), mcpSelection } } : completed;
    },
    async environmentRun(thread, { actionId, environmentRequest }) {
      const raw = await registry.runCodexEnvironmentAction({
        ...local(thread), actionId, ...environmentRequest,
      });
      const environmentResult = omitUndefinedFields({
        ...raw,
        codexEnvironmentRuntime: projectCodexEnvironmentRuntimeForWire(raw.codexEnvironmentRuntime),
      });
      return environmentRequest ? { ...completed, result: { revision: revision(environmentResult), environmentResult } } : completed;
    },
    async environmentSet(thread, { environmentId, environmentRequest }) {
      const raw = await registry.setCodexThreadEnvironment({
        ...local(thread), ...(!environmentRequest?.clear && { environmentId }),
        ...(environmentRequest?.actionId && { actionId: environmentRequest.actionId }),
      });
      const environmentResult = omitUndefinedFields({
        ...raw,
        ...(raw.codexEnvironmentRuntime
          ? { codexEnvironmentRuntime: projectCodexEnvironmentRuntimeForWire(raw.codexEnvironmentRuntime) }
          : {}),
      });
      return environmentRequest ? { ...completed, result: { revision: revision(environmentResult), environmentResult } } : completed;
    },
    async turnInterrupt(thread, { expectedTurnId }) {
      const target = local(thread);
      if (registry.getActiveTurnForThread(target)?.turnId !== expectedTurnId) return failed;
      await registry.interruptTurn({ ...target, turnId: expectedTurnId });
      return completed;
    },
    async turnStart(thread, message, context, work) {
      const target = local(thread);
      const items = await input(context, target, message);
      const run = <T>(submit: () => Promise<T>) => options.turnService && options.origin
        ? options.turnService.start(nativeTurnContext(options.owner, context, options.origin, true), target, submit) : submit();
      const accepted = (turnId?: string) => {
        if (message.mountCreatedThreads !== false) {
          options.accepted?.(context.authenticatedOrigin, target, turnId
            ? { kind: "turn", turnId } : { kind: "queued", queueEntryId: work.workId });
        }
      };
      const { queuePolicy, input: _text, resources: _refs, messageOrigin: claimed, messagingOrigin, mountCreatedThreads: _mount,
        acpRuntime, clearDeveloperInstructions, collaborationMode, joinRunning, ...rest } = message;
      const settings = {
        ...rest,
        ...(joinRunning && { delivery: "steer" as const }),
        ...(collaborationMode && { collaborationMode: clearDeveloperInstructions ? {
          mode: collaborationMode.mode, settings: { ...collaborationMode.settings, developerInstructions: null },
        } : collaborationMode }),
        ...(acpRuntime && { acpRuntime: {
          ...acpRuntime, configValues: acpRuntime.configValues && Object.fromEntries(acpRuntime.configValues.map(({ key, value }) => [key, value])),
        } }),
      };
      const { turnInputSource, messageOrigin, origin } = attribution(context, claimed, messagingOrigin);
      // Admission and attachments take time, and access can change meanwhile.
      // The registry checks a queued message again when it starts.
      if (messagingOrigin && !messagingOrigin.fullAccess
        && await registry.resolveNextTurnExecutionMode(target) === "full-access") return failed;
      // Bounded work must go through submitTurn's checkout verification,
      // provider isolation and submit-if-idle fence, even with reject policy.
      if (queuePolicy === "reject" && !message.boundedStart) {
        // The idle path forwards the queue entry directly, unlike submitTurn
        // which translates queueEntryId and takes the source separately.
        const entry = { ...settings, ...target, messageOrigin, input: items, origin, id: work.workId, turnInputSource };
        const { result } = await track(work, target, false, () => run(() => registry.submitTurnIfIdle(entry)));
        if (result.status === "busy") return failed;
        accepted(result.turnId);
        if (turnInputSource === "federation") {
          await registry.unsnoozeThreadAndAncestorsOnOperatorReply(target.backend, target.threadId);
        }
        return { state: "dispatched", result: { turnId: result.turnId } };
      }
      const { result, progress } = await track(work, target, false, () => run(() => registry.submitTurn({
        ...settings, ...target, messageOrigin, input: items, origin: message.boundedStart ? "manual" : origin, queueEntryId: work.workId,
      }, turnInputSource)), thread.refusalReason === true);
      accepted(result.status === "queued" ? progress.startedTurnId : result.turnId);
      return result.status === "queued" ? { state: "accepted" }
        : { state: "dispatched", result: { turnId: result.turnId } };
    },
    async turnQueue(thread, message, context, work) {
      const target = local(thread);
      const items = await input(context, target, message);
      const { input: _text, resources: _refs, messageOrigin: claimed, ...settings } = message;
      const { turnInputSource, messageOrigin, origin } = attribution(context, claimed);
      const { result } = await track(work, target, true, () => registry.submitTurn({
        ...settings, ...target, messageOrigin, input: items, origin, queueEntryId: work.workId,
      }, turnInputSource));
      return { state: result.status === "queued" ? "accepted" : "dispatched", result: { queueEntryId: result.entry.id } };
    },
    async turnSteer(thread, message, context, work) {
      const target = local(thread);
      const { turnInputSource, messageOrigin, origin } = attribution(context, message.messageOrigin, message.messagingOrigin);
      const request = {
        ...(message.delivery && { delivery: message.delivery }),
        ...target, input: await input(context, target, message), expectedTurnId: message.expectedTurnId, requestId: work.workId,
      };
      if (message.followUp && options.admitSteer) {
        const { displayText, text, collaborationMode, clearDeveloperInstructions, ...settings } = message.followUp;
        const response = await options.admitSteer({
          ...request, fallback: { displayText, turn: {
            ...settings,
            ...(collaborationMode && { collaborationMode: clearDeveloperInstructions ? {
              mode: collaborationMode.mode, settings: { ...collaborationMode.settings, developerInstructions: null },
            } : collaborationMode }),
            input: text?.map(text => ({ type: "text" as const, text })) ?? request.input,
          } },
        }, "federation");
        const { scheduledAction, turnId, disposition, holdReason, fallbackReason, queueEntryId, queueEntryCreatedAt } = response;
        const action = scheduledAction && {
          id: scheduledAction.id, status: scheduledAction.status, scheduledFor: scheduledAction.scheduledFor,
          queueEntryId: scheduledAction.queueEntryId, turnId: scheduledAction.turnId,
          errorMessage: scheduledAction.errorMessage, manualReleaseRequired: scheduledAction.manualReleaseRequired,
          holdCause: scheduledAction.holdCause, createdAt: scheduledAction.createdAt, updatedAt: scheduledAction.updatedAt,
        };
        return { state: "dispatched", result: omitUndefinedFields({
          turnId, disposition, holdReason, fallbackReason, queueEntryId, queueEntryCreatedAt, action,
        }) };
      }
      try {
        const result = await registry.steerTurn(request, messageOrigin, turnInputSource);
        return { state: "dispatched", result: { turnId: result.turnId } };
      } catch (error) {
        if (message.fallback === "none" || !isStaleSteerError(error)) throw error;
        if (message.fallback === "start") {
          const { result: started } = await track(work, target, false, () => registry.submitTurnIfIdle({
            ...target, messageOrigin, input: request.input, origin,
          }));
          if (started.status === "busy") return failed;
          return { state: "dispatched", result: { turnId: started.turnId, disposition: "started" } };
        }
        const { result: queued } = await track(work, target, false, () => registry.submitTurn({
          ...target, messageOrigin, input: request.input, origin, queueEntryId: work.workId,
        }, turnInputSource));
        return queued.status === "queued"
          // The queue ID is the provisional turn identity, as in local queue admission.
          ? { state: "accepted", result: { turnId: queued.entry.id, disposition: "queued", queueEntryId: queued.entry.id } }
          : { state: "dispatched", result: { turnId: queued.turnId, disposition: "started" } };
      }
    },
  };
}

function bindGit(options: DesktopDomainOptions, reads: Partial<OwnerQueries>) {
  type Context = Parameters<OwnerQueries["gitStatus"]>[1];
  async function observe(context: Context) {
    const observation = await options.inventory!(context.authenticatedOrigin, context.signal);
    context.signal.throwIfAborted();
    return observation;
  }
  function summary(directory: NavigationQueryIndex["directories"][number]) {
    if (!directory.path || directory.localAvailability === "unconfigured") deny();
    const git = directory.gitStatus ?? {};
    return projectWorkspaceGitSummary(git, {
      dirId: directory.key, path: directory.path, gitFlags: 0,
      gitRev: wireRevision(Buffer.from(JSON.stringify(git))).subarray(0, 16),
    });
  }
  async function lookup(thread: ThreadKey, context: Context) {
    const { index } = await observe(context);
    const row = index.threads.find(item => !item.federation && item.source === thread.backend && item.id === thread.threadId);
    if (!row) deny();
    return { index, row };
  }
  reads.gitStatus = async ({ dirId, directoryRefresh }, context) => {
    if (directoryRefresh) {
      const { additional, force } = directoryRefresh;
      if (!options.gitRefresh?.refreshDirectoryGitStatuses) deny(E.ERR_PROFILE_UNSUPPORTED);
      return options.gitRefresh.refreshDirectoryGitStatuses(omitUndefinedFields({ directoryKeys: [dirId, ...additional], force }));
    }
    const { index, snapshot } = await observe(context);
    const directory = index.directories.find(item => item.key === dirId);
    if (!directory) deny();
    return { typedState: summary(directory), snapshot };
  };
  reads.gitWorkingState = async (selector, context) => {
    if ("selected" in selector) return options.workspaceGit?.working(selector.thread, context) ?? deny(E.ERR_PROFILE_UNSUPPORTED);
    if (selector.refreshTrigger) {
      if (!options.gitRefresh?.refreshThreadGitWorkingState) deny(E.ERR_PROFILE_UNSUPPORTED);
      const { scheduled } = await options.gitRefresh.refreshThreadGitWorkingState({
        ...local(selector.thread), trigger: selector.refreshTrigger,
      });
      return { items: [], scheduled };
    }
    const { row, index } = await lookup(selector.thread, context);
    const directories = new Map(index.directories.map(item => [item.path, item]));
    const activePath = navigationWorkingStatePath(row);
    return page(row.linkedDirectories.map(link => {
      const parent = directories.get(link.path) ?? deny();
      if (link.kind !== "worktree") return summary(parent);
      const path = link.worktreePath ?? deny();
      const workspace = directories.get(path);
      // Only the active checkout owns the thread-level probe. Never copy
      // branch or divergence from the repository root into a worktree.
      const active = path === activePath;
      const state = active ? row.gitWorkingState : undefined;
      const currentBranch = (active ? row.observedGitBranch : undefined) ?? link.gitBranch
        ?? workspace?.gitStatus?.currentBranch ?? (active ? row.gitBranch : undefined);
      const landed = Boolean(state && resolveLandedPullRequest({
        prs: row.prs,
        gitWorkingState: state,
        branch: currentBranch,
        repositoryKey: link.repositoryKey ?? row.primaryGitRepository,
      }));
      const gitStatus = {
        ...workspace?.gitStatus,
        originRepository: workspace?.gitStatus?.originRepository ?? parent.gitStatus?.originRepository,
        currentBranch,
        ahead: landed ? 0 : (state?.baseAheadCommitCount ?? workspace?.gitStatus?.ahead ?? state?.unpushedCommits),
        behind: landed ? 0 : (state?.baseBehindCommitCount ?? workspace?.gitStatus?.behind),
      };
      return summary({ ...parent, path, gitStatus });
    }), selector);
  };
  reads.gitPullRequests = async (selector, context) => {
    if (selector.refreshIntent) {
      if (!options.gitRefresh?.refreshThreadPullRequests) deny(E.ERR_PROFILE_UNSUPPORTED);
      const result = await options.gitRefresh.refreshThreadPullRequests({ ...local(selector.thread), ...selector.refreshIntent });
      if (result.backend !== selector.thread.backend || result.threadId !== selector.thread.threadId) deny();
      return { items: [], pullRefresh: omitUndefinedFields(result) };
    }
    const { row } = await lookup(selector.thread, context);
    return page((row.prs ?? []).map(({ org, repo, number, title }) => ({ org, repo, number, title: title ?? "" })), selector);
  };
}

function bindProjects(projects: NonNullable<DesktopDomainOptions["projects"]>, reads: Partial<OwnerQueries>,
  writes: Partial<OwnerCommands>) {
  reads.directoryRoots = async (selector, context) => {
    const result = await projects.handle(context.authenticatedOrigin, "listRoots", { action: "listRoots" });
    if (result.action !== "listRoots") deny(E.ERR_INTERNAL);
    return page(result.roots.map(root => ({ id: root, name: root })), selector);
  };
  // A cancellation names the original native request, not the internal
  // work UUID. Keep project and delegated namespaces isolated on the owner.
  const cloneId = (context: OwnerContext, project: string | undefined, id: string) =>
    createHash("sha256").update(JSON.stringify([context.callerNamespace, project, id])).digest("hex");
  writes.gitClone = async (target, { repository, branch, folderName, root }, context) => {
    if (!("requestId" in context) || typeof context.requestId !== "string") return failed;
    const project = "projectKey" in target ? target.projectKey : undefined;
    if (Boolean(project) === Boolean(root)) return failed;
    try {
      const result = await projects.handle(context.authenticatedOrigin, "clone", {
        action: "clone", root: project ?? root, url: repository, branch, folderName,
        requestId: cloneId(context, project, context.requestId),
      });
      return result.action === "clone" ? { ...completed, result: result.project } : failed;
    } catch (error) {
      if (error instanceof Error && error.message === REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE) {
        return { ...completed, result: { cancelled: true } };
      }
      throw error;
    }
  };
  writes.gitCancelClone = async (target, { requestId }, context) => {
    const result = await projects.handle(context.authenticatedOrigin, "cancelClone", {
      action: "cancelClone", requestId: cloneId(context, "projectKey" in target ? target.projectKey : undefined, requestId),
    });
    return result.action === "cancelClone" ? { ...completed, result: { requested: result.requested } } : failed;
  };
}

function bindTcp(tcp: NonNullable<DesktopDomainOptions["tcp"]>, reads: Partial<OwnerQueries>, writes: Partial<OwnerCommands>) {
  const { services } = tcp;
  const leases = new Map<string, {
    viewer: string; thread: ReturnType<typeof local>; serviceId: string; port: number; expiresAtMs: bigint;
  }>();
  async function* visible(viewer: string, signal?: AbortSignal, serviceId?: string) {
    for (const key of tcp.threads(viewer)) {
      signal?.throwIfAborted();
      const thread = local(key);
      for (const service of await services.list(thread, serviceId)) yield { thread, service };
    }
  }
  function ownedLease(viewer: string, serviceId: string, input: Parameters<OwnerCommands["tcpRenew"]>[1], cleanup = false) {
    const lease = leases.get(input.lease);
    if (!lease || lease.viewer !== viewer || serviceId !== input.serviceId || serviceId !== lease.serviceId
      || lease.port !== input.port || input.expiresAtMs !== lease.expiresAtMs || lease.expiresAtMs <= BigInt(Date.now())) return;
    // A viewer that lost access can still close its streams and release the lease.
    if (cleanup) return lease;
    if (!tcp.hasThread(viewer, lease.thread)) return;
    if (services.ownsLease(viewer, input.lease, serviceId, input.port)) return lease;
    leases.delete(input.lease);
  }
  // Discovery includes undeclared listeners. The owner verifies process
  // ownership independently of the advertised service index.
  reads.tcpServers = async (selector, { signal }) => {
    signal.throwIfAborted();
    const servers = await services.listServers?.(local(selector)) ?? unsupported();
    return { servers: servers.slice(0, 64).map(({ serverId, port, command, shortLived }) => ({
      serverId, port, command, ...(selector.shortLived && shortLived && { shortLived }),
    })) };
  };
  writes.tcpStopServer = async (target, { serverId, port }, caller) => {
    if (!services.stopServer) return unsupported();
    await services.stopServer(local(target), serverId, port, caller.recheck);
    return completed;
  };
  reads.tcpServices = async (selector, context) => {
    const items = [];
    if (selector.declarations) {
      if (!selector.thread) deny(E.ERR_INVALID_REQUEST);
      const thread = local(selector.thread);
      const servicesForThread = tcp.hasThread(context.authenticatedOrigin, thread) ? await services.list(thread) : [];
      const { items: declarations, nextCursor } = page(servicesForThread, selector);
      return { items: [], declarations, ...(nextCursor && { nextCursor }) };
    }
    if (selector.thread) {
      const thread = local(selector.thread);
      if (tcp.hasThread(context.authenticatedOrigin, thread)) {
        for (const { serviceId, name, port } of await services.list(thread)) {
          items.push({ serviceId, name, port });
        }
      }
      return page(items, selector);
    }
    for await (const { service: { serviceId, name, port } } of visible(context.authenticatedOrigin, context.signal)) {
      items.push({ serviceId, name, port });
    }
    return page(items, selector);
  };
  writes.tcpDeclareLink = async (target, endpoint, caller) => {
    try {
      const result = await services.declareLink?.({ ...local(target), ...endpoint }, caller.recheck) ?? unsupported();
      return { ...completed, result };
    } catch (error) {
      if (!(error instanceof ServiceLinkRefusal)) throw error;
      // Access can change while checking the thread. Never disclose its evidence after revocation.
      if (!target.refusalReason) return failed;
      try { caller.recheck?.(); }
      catch { return failed; }
      return { ...failed, result: { refusalReason: error.reason } };
    }
  };
  writes.tcpLease = async ({ serviceId }, { port, requestedExpiry }, { authenticatedOrigin: viewer, recheck }) => {
    for await (const { service, thread } of visible(viewer, undefined, serviceId)) {
      if (service.serviceId !== serviceId || service.port !== port) continue;
      const now = BigInt(Date.now());
      for (const [id, lease] of leases) if (lease.expiresAtMs <= now) leases.delete(id);
      if (requestedExpiry <= now || !tcp.hasThread(viewer, thread)) return failed;
      recheck?.();
      const { leaseId } = await services.lease(viewer, thread, serviceId);
      try { recheck?.(); }
      catch (error) {
        services.release(viewer, leaseId);
        throw error;
      }
      const expiresAtMs = now + BigInt(SERVICE_LEASE_MS);
      if (!tcp.hasThread(viewer, thread) || expiresAtMs <= BigInt(Date.now())) {
        services.release(viewer, leaseId);
        return failed;
      }
      leases.set(leaseId, { viewer, thread, serviceId, port, expiresAtMs });
      return { ...completed, result: { serviceId, lease: leaseId, port, expiresAtMs } };
    }
    return failed;
  };
  writes.tcpRenew = async ({ serviceId }, input, { authenticatedOrigin: viewer }) => {
    const lease = ownedLease(viewer, serviceId, input);
    if (!lease) return failed;
    services.renew(viewer, input.lease);
    const expiresAtMs = BigInt(Date.now() + SERVICE_LEASE_MS);
    leases.set(input.lease, { ...lease, expiresAtMs });
    return { ...completed, result: { ...input, expiresAtMs } };
  };
  writes.tcpRelease = async ({ serviceId }, input, { authenticatedOrigin: viewer }) => {
    if (!ownedLease(viewer, serviceId, input, true)) return failed;
    services.release(viewer, input.lease);
    leases.delete(input.lease);
    return completed;
  };
  writes.tcpRemove = async ({ serviceId }, input, { authenticatedOrigin: viewer, recheck }) => {
    const lease = ownedLease(viewer, serviceId, input);
    if (!lease) return failed;
    const current = await services.list(lease.thread);
    if (!current.some(service => service.serviceId === serviceId && service.port === input.port)) return failed;
    // A release, renewal or visibility change can race the authoritative lookup.
    if (ownedLease(viewer, serviceId, input) !== lease) return failed;
    recheck?.();
    services.remove(lease.thread, serviceId);
    // FederationServices removes this service for all viewers in the same turn.
    for (const [id, entry] of leases) if (entry.serviceId === serviceId) leases.delete(id);
    return completed;
  };
  return ownedLease;
}

function bindPty(pty: NonNullable<DesktopDomainOptions["pty"]>, writes: Partial<OwnerCommands>) {
  writes.ptyResize = async ({ sessionId }, { lease, streamId, columns, rows }, { authenticatedOrigin: viewer }) => {
    if (!pty.owns(viewer, sessionId, lease, streamId)) return failed;
    pty.service.resize(viewer, { sessionId, cols: columns, rows });
    return completed;
  };
  writes.ptyClose = async ({ sessionId }, input, { authenticatedOrigin: viewer }) => {
    if ("backgroundThread" in input) {
      if (!pty.terminateBackground) unsupported();
      const result = await pty.terminateBackground({ ...local(input.backgroundThread), processId: sessionId });
      return { ...completed, result: { revision: revision(result), terminated: result.terminated } };
    }
    const { lease, retainHistory, streamId } = input;
    if (!pty.owns(viewer, sessionId, lease, streamId)) return failed;
    pty.service.close(viewer, { sessionId, ...(retainHistory !== undefined && { retainHistory }),
      ...(streamId !== undefined && { pwf3StreamId: streamId }) });
    return completed;
  };
}

function viewerDesktopAdminPolicy(request: Request): { mask: bigint; capability: FederationCapability } | undefined {
  if ("selector" in request) {
    if ((request.tag === "admin.capture" || request.tag === "admin.load" || request.tag === "admin.applications")
      && request.selector.observation === true
      && request.selector.viewer === true) {
      if (request.tag === "admin.capture") return { mask: 3n, capability: "pwrsnap_connection" };
      if (request.tag === "admin.applications") return { mask: 3n, capability: "remote_window" };
      return { mask: 1n, capability: "thread_navigation" };
    }
    if (request.tag === "admin.workspace" && request.selector.viewer === true) {
      return { mask: 3n, capability: "remote_window" };
    }
    return undefined;
  }
  if ("viewer" in request.target && request.target.viewer === true) {
    if (request.tag === "admin.launch") return { mask: 4n, capability: "remote_window" };
    if (request.tag === "admin.reloadMcp") return { mask: 4n, capability: "turn_control" };
    if (request.tag === "admin.icon" || request.tag === "admin.name") return { mask: 4n, capability: "thread_navigation" };
    if (request.tag === "admin.intake") {
      const hasResources = "typedInput" in request && Boolean(request.typedInput.resources?.length);
      return { mask: hasResources ? (4n | 512n) : 4n, capability: "environment_actions" };
    }
  }
  return undefined;
}

function check(options: DesktopDomainOptions, context: OwnerContext, request: Request, executing = false) {
  const viewer = context.authenticatedOrigin;
  const read = "selector" in request;
  const target = read ? request.selector : request.target;
  const viewerAdmin = viewerDesktopAdminPolicy(request);
  const mask = request.tag === "operator.respond" && request.target.operatorAction === "markSeen" ? 3n
    : request.tag === "operator.respond" && request.target.operatorAction === "decide" ? 7n
    : viewerAdmin ? viewerAdmin.mask
    : read ? queries[request.tag].mask : commands[request.tag].mask;
  const capability = request.tag === "operator.queue" && request.selector.kind === "listDismissed" ? "operator_questions"
    : request.tag === "operator.respond" && request.target.operatorAction === "decide"
      ? request.target.itemKind === "question" ? "operator_questions" : "pending_request_control"
    : request.tag === "operator.respond" && request.target.operatorAction === "dismiss" ? "operator_questions"
    : request.tag === "thread.admission" && request.selector.ownerAdmission ? "messaging_route"
    : request.tag === "search.metadata" && request.selector.jump ? "thread_navigation"
    : viewerAdmin ? viewerAdmin.capability
      : read ? queryBindings[request.tag][1] : commandBindings[request.tag][1];
  const live = context.currentAccess?.();
  if (context.currentAccess && !live) deny();
  if (live) context = { ...context, grants: context.grants & live.grants, threadAuthority: live.threadAuthority };
  const caps = live?.caps ?? options.capabilities(viewer);
  const wireOwner = read ? options.owner : commandWireOwner(options.owner, context, request);
  if (("owner" in request && request.owner !== wireOwner)
    || !viewer || viewer === options.owner || (mask & ~context.grants)
    || ("owner" in target && target.owner !== wireOwner)
    || !caps.includes(capability) || !options.authorize(context, request, caps)) deny();
  if (request.tag === "thread.admission" && request.selector.ownerAdmission && !(context.grants & 2048n)) deny();
  if (request.tag === "thread.backends" && request.selector.providerQuery
    && (context.callerNamespace || !caps.includes("thread_detail") || !(context.grants & 2n))) deny();
  if ((((request.tag === "factory.items" || request.tag === "factory.prStates") && request.selector.peerQuery)
    || (request.tag === "factory.policies" && request.selector.repositories))
    && (context.callerNamespace || !caps.includes("thread_navigation") || !(context.grants & 1n))) deny();
  // A contact's input needs the same grant as any other messaging control.
  if ("typedInput" in request && "messagingOrigin" in request.typedInput && request.typedInput.messagingOrigin
    && (context.callerNamespace || !caps.includes("messaging_route")
      || !(context.grants & Pwf3GrantScope.SCOPE_MESSAGING_MANAGE))) deny();
  if (request.tag === "turn.start" && request.target.refusalReason
    && (context.callerNamespace || !caps.includes("messaging_route")
      || !(context.grants & Pwf3GrantScope.SCOPE_MESSAGING_MANAGE))) deny();
  if ("typedInput" in request && attributedOrigin(request.typedInput)?.causalMessagingSource
    && (!caps.includes("messaging_route") || !(context.grants & Pwf3GrantScope.SCOPE_MESSAGING_MANAGE))) deny();
  if (request.tag === "schedule.upsert" && "typedInput" in request && request.typedInput.scheduleWrite?.turn?.messagingOrigin
    && (context.callerNamespace || !caps.includes("messaging_route")
      || !(context.grants & Pwf3GrantScope.SCOPE_MESSAGING_MANAGE))) deny();
  if (request.tag === "dependency.write") {
    if (!caps.includes("turn_control")) deny();
    if ("typedInput" in request && "dependencyMutation" in request.typedInput) {
      const { action, provenance } = request.typedInput.dependencyMutation;
      if (action === "hold" && !caps.includes("thread_dependency_holds_v1")) deny();
      if ((action === "record_notice" || action === "check_notices") && !caps.includes("thread_dependency_notices_v1")) deny();
      if (provenance && (action !== "create" || !caps.includes("thread_dependency_provenance_v1"))) deny();
    }
  }
  if (request.tag === "turn.start" && options.turnService) {
    if (!options.origin || request.target.durableFiles || ("typedInput" in request && request.typedInput.durableFiles)) deny();
    try {
      options.turnService.authorize(nativeTurnContext(options.owner, context, options.origin, executing), local(request.target));
    } catch (error) {
      if (!(error instanceof OwnerOperationError)) throw error;
      deny(error.reason === "deadline" ? E.ERR_DEADLINE_EXCEEDED : E.ERR_LINK_ORIGIN_FENCED);
    }
  }
  if (request.tag === "thread.rename" && options.threadService) {
    if (!options.origin || !context.threadAuthority) deny(E.ERR_LINK_ORIGIN_FENCED);
    const operation: OwnerOperationContext = {
      owner: options.owner, principal: viewer, delegatedNamespace: context.callerNamespace,
      route: context.route ?? [viewer], grants: { renameThread: caps.includes("turn_control") },
      threads: context.threadAuthority, origin: options.origin,
      // A durable admission transfers completion to the owner. Revalidate
      // authority before the effect, but a disconnected waiter cannot undo it.
      ...(!executing && { signal: context.signal, monotonicDeadline: context.monotonicDeadline }),
    };
    const thread = local(request.target);
    if (!executing) {
      if (operation.signal?.aborted) deny(E.ERR_CANCELLED);
      try {
        options.threadService.authorizeRename(operation, thread);
      } catch (error) {
        if (!(error instanceof OwnerOperationError)) throw error;
        deny(error.reason === "deadline" ? E.ERR_DEADLINE_EXCEEDED : E.ERR_LINK_ORIGIN_FENCED);
      }
    }
    context = { ...context, operation };
  }
  if ("typedInput" in request) {
    const input = request.typedInput;
    if (request.tag === "environment.continue" && request.typedInput.environmentRequest?.fallbackTurn) {
      const fallback = request.typedInput.environmentRequest.fallbackTurn;
      if (context.callerNamespace || (context.grants & 7n) !== 7n || !caps.includes("turn_control")
        || fallback.sandbox !== undefined || fallback.approvalPolicy !== undefined) deny();
    }
    if (request.tag === "turn.start") {
      const m = request.typedInput;
      const bounds = m.boundedStart;
      if (bounds || m.factoryBuilderIsolation || request.target.factoryAdmission || context.callerNamespace === FACTORY_ADMISSION_CALLER_SCOPE) {
        if (!request.target.factoryAdmission || context.callerNamespace !== FACTORY_ADMISSION_CALLER_SCOPE) deny();
        if (!bounds || !m.factoryBuilderIsolation || request.target.backend !== "codex" || m.queuePolicy !== "reject"
          || m.delivery !== "new_turn" || m.executionMode !== "auto" || m.approvalPolicy !== "never"
          || m.sandbox !== "workspace-write" || m.resources || m.messageOrigin || m.model || m.collaborationMode
          || m.acpRuntime || m.reviewFix || !isAbsolute(bounds.worktreePath)
          || !/^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/.test(bounds.repository)
          || BigInt(bounds.before) <= request.createdAtMs
          || BigInt(bounds.before) > request.createdAtMs + BigInt(DURABLE_TURN_REQUEST_RETENTION_MS)) deny();
      }
    }
    if (("executionMode" in input || "sandbox" in input || "approvalPolicy" in input
      || ("launchpad" in input && input.launchpad && ("executionMode" in input.launchpad
        || "sandbox" in input.launchpad || "approvalPolicy" in input.launchpad)))
      && !options.allowExecutionOverrides?.(context, request, caps)) deny();
  }
  return context;
}

function unsupported(): never {
  return deny(E.ERR_PROFILE_UNSUPPORTED);
}

function placementResponse<T extends object>(value: T) {
  const placementResult = omitUndefinedFields(value);
  return { ...completed, result: { revision: revision(placementResult), placementResult } };
}

function bindNavigation(nav: NonNullable<DesktopDomainOptions["navigation"]>, writes: Partial<OwnerCommands>) {
  writes.threadSeen = async (thread, { seq, placementInput }) => {
    if (seq > BigInt(Number.MAX_SAFE_INTEGER) || (placementInput?.keepWatermark && seq)) return failed;
    const result = await nav.markLocalThreadSeen({
      ...local(thread), ...(!placementInput?.keepWatermark && { seenUpdatedAt: Number(seq) }),
      ...(placementInput?.seenAt !== undefined && { seenAt: placementInput.seenAt }),
    });
    return placementInput ? placementResponse(result) : completed;
  };
  writes.directoryPin = async ({ dirId }, { enabled, placementInput }) => {
    if (placementInput?.rank && !enabled) return failed;
    const result = await nav.setLocalDirectoryPin({
      directoryKey: dirId, ...(placementInput?.rank ? { pinnedRank: placementInput.rank } : { pinned: enabled }),
    });
    return placementInput ? placementResponse(result) : completed;
  };
  writes.threadSnooze = async (thread, { until, placementInput }) => {
    if (until > BigInt(Number.MAX_SAFE_INTEGER)) return failed;
    const result = await nav.setLocalThreadSnooze({ ...local(thread), snoozedUntil: until ? Number(until) : null });
    return placementInput ? placementResponse(result) : result.refusal ? failed : completed;
  };
  writes.threadSettle = async (thread, { enabled, placementInput }) => {
    const { viewerMount: _local, ...result } = await nav.setLocalThreadSettled({ ...local(thread), settled: enabled, ...placementInput });
    return placementInput ? placementResponse(result) : result.refusal ? failed : completed;
  };
}

// The cutover composition requires all desktop services. Partial profiles
// continue to use createDesktopDomainAdapter, which rejects unavailable work
// before it can acquire a durable receipt.
export type DesktopServices = Required<Pick<DesktopDomainOptions,
  "registry" | "navigation" | "admin" | "recents" | "messagingPlatforms" | "factoryProjects"
  | "inventory" | "projects" | "tcp" | "pty" | "input">>;

export type PlatformReads = Omit<OwnerQueries,
  "directoryRoots" | "threadBackends" | "threadAdmission" | "turnActive" | "mcpThreadConnections" | "mcpDescribe"
  | "mcpServers" | "adminApplications" | "adminLoad" | "modelRecents" | "messagingPlatforms" | "factoryProjects"
  | "gitStatus" | "gitWorkingState" | "gitPullRequests" | "tcpServices" | "tcpServers">;
type OptionalWrites = "filePush" | "messagingExportOriginal" | "ptyRename"
  | "outpostModelSync" | "outpostUpdate" | "outpostShutdown";
export type PlatformWrites = Partial<Pick<OwnerCommands, OptionalWrites>> & Omit<OwnerCommands, OptionalWrites
  | "threadCreate" | "threadFork" | "threadRename" | "threadLock" | "threadTokenMiser" | "threadJobMonitor"
  | "threadModel" | "mcpConfigure" | "environmentRun" | "environmentSet" | "turnInterrupt" | "turnStart"
  | "turnQueue" | "turnSteer" | "modelRecord" | "threadSeen" | "directoryPin" | "threadSnooze" | "threadSettle"
  | "gitClone" | "gitCancelClone" | "tcpDeclareLink" | "tcpStopServer" | "tcpLease" | "tcpRenew" | "tcpRelease" | "tcpRemove" | "ptyResize" | "ptyClose"
  | "threadUndoRewind">;

export function createDesktopDomainDispatcher(options: DesktopDomainOptions & DesktopServices & {
  reads: PlatformReads;
  writes: PlatformWrites;
}) {
  return createDesktopDomainAdapter(options);
}

export function createDesktopDomainAdapter(options: DesktopDomainOptions): DomainDispatcher {
  const reads: Partial<OwnerQueries> = options.registry ? registryReads(options.registry, options) : {};
  const writes: Partial<OwnerCommands> = options.registry ? registryWrites(options.registry, options,
    (work, progress) => dispatcher.receipts.update(work, progress)) : {};
  const { admin, recents, threadService } = options;
  if (threadService) {
    writes.threadRename = async (thread, { title, expectedName }, { operation }) => {
      if (!operation) return failed;
      try {
        await threadService.rename(operation, { ...local(thread), name: title, expectedName });
      } catch (error) {
        if (error instanceof OwnerOperationError) return failed;
        throw error;
      }
      return completed;
    };
  }
  const registry = options.registry;
  if (registry) {
    writes.threadUndoRewind = async (target, { requestId, undoDetails }, caller) => {
      if (target.backend !== "claude") return failed;
      let receipt;
      try {
        receipt = dispatcher.receipt({
          tag: "thread.rewind", owner: options.owner, target, requestId, callerScope: caller.callerNamespace,
        }, caller);
      } catch (error) {
        if (error instanceof CommandError) return failed;
        throw error;
      }
      if (receipt.tag !== "thread.rewind" || receipt.outcome !== "completed" || !receipt.result) return failed;
      if (receipt.result.rewindResult?.logged === false) return failed;
      const hex = Buffer.from(receipt.result.revision).toString("hex");
      const rewindId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
      const result = await registry.undoThreadRewind({ ...local(target), rewindId });
      if (!undoDetails) return completed;
      if (result.rewindId !== rewindId || result.backend !== target.backend || result.threadId !== target.threadId) return failed;
      return { ...completed, result: { revision: revision(result.updatedAt), undoneAt: result.updatedAt } };
    };
  }
  if (admin) {
    reads.adminApplications = async selector => {
      if (selector.observation) return { items: [], applications: omitUndefinedFields(await admin.readApplications()) };
      const { terminals, editors } = await admin.readApplications();
      return page([...editors, ...terminals].map(({ id, name }) => ({ id, name })), selector);
    };
    reads.adminLoad = async selector => {
      const load = await admin.getLoadStatus();
      const capacity = load.cpuCount ?? 0;
      if (!capacity && !selector.observation) unsupported();
      return {
        capacity, busy: Math.min(capacity, Math.max(0, Math.round(load.loadAvg1))),
        ...(selector.observation && { load: omitUndefinedFields(load) }),
      };
    };
  }
  if (recents) {
    reads.modelRecents = async selector => {
      const items = recents.listModelSettingsRecents(selector.recentScope ?? "composer");
      if (selector.recentScope) return { items: [], settings: omitUndefinedFields(items) };
      return page(items.flatMap(({ backend, model, reasoningEffort }) =>
        model ? [{ backend, model, ...(reasoningEffort && { effort: reasoningEffort }) }] : []), selector);
    };
    writes.modelRecord = async (_, input) => {
      if ("recentScope" in input) {
        recents.recordModelSettingsRecent(input.recentScope, input.recent);
        return completed;
      }
      const { backend, model, effort } = input;
      if (!isAppServerBackendKind(backend)) return failed;
      recents.recordModelSettingsRecent("composer", { backend, model, reasoningEffort: effort });
      return completed;
    };
  }
  if (options.navigation) bindNavigation(options.navigation, writes);
  if (options.messagingPlatforms) {
    const platforms = options.messagingPlatforms;
    reads.messagingPlatforms = async selector => selector.observation
      ? { items: [], platforms: omitUndefinedFields((await platforms()).map(withoutNextAttempt)) }
      : page((await platforms()).map(({ platform, health, changedAt }) => ({
        id: platform, status: health, revision: revision([platform, health, changedAt]),
      })), selector);
  }
  if (options.factoryProjects) {
    const projects = options.factoryProjects;
    reads.factoryProjects = async (selector, context) => {
      if (selector.projectSelection) {
        if (selector.cursor || selector.limit) deny(E.ERR_INVALID_REQUEST);
        return { items: [], catalog: omitUndefinedFields(await projects(context.authenticatedOrigin, selector.projectSelection)) };
      }
      const result = await projects(context.authenticatedOrigin);
      if (result.truncated) deny(E.ERR_ITEM_TOO_LARGE);
      return page(result.projects.map(({ ownerProjectKey, label }) => ({ id: ownerProjectKey, name: label })), selector);
    };
  }
  if (options.inventory) bindGit(options, reads);
  if (options.projects) bindProjects(options.projects, reads, writes);
  const ownsLease = options.tcp && bindTcp(options.tcp, reads, writes);
  if (options.pty) bindPty(options.pty, writes);
  Object.assign(reads, options.reads);
  const compare = reads.gitDiff;
  reads.gitDiff = async (selector, context) => "selected" in selector
    ? options.workspaceGit?.patch(selector.thread, selector.revision, context) ?? deny(E.ERR_PROFILE_UNSUPPORTED)
    : compare?.(selector, context) ?? unsupported();
  Object.assign(writes, options.writes);
  const handlers = Object.fromEntries(Object.values(queryBindings).map(([method]) =>
    [method, reads[method] ?? unsupported])) as OwnerQueries;

  const actions = Object.fromEntries(Object.values(commandBindings).map(([method]) =>
    [method, writes[method] ?? unsupported])) as OwnerCommands;

  class DesktopDispatcher extends DomainDispatcher {
    override async read(request: DomainRead, context: OwnerContext, signal: AbortSignal) {
      signal.throwIfAborted();
      check(options, context, request);
      const result = await super.read(request, context, signal);
      signal.throwIfAborted();
      check(options, context, request);
      return result;
    }

    override async dispatch(request: Dispatch, context: OwnerContext) {
      check(options, context, request);
      if ((request.tag === "thread.model" || request.tag === "execution.set") && request.typedInput.phoneSettings) {
        if (!context.phoneSettings || !options.registry) deny();
        // Replays retain their original outcome even if the catalog or thread
        // has since changed. Every lookup still checks today's authority.
        let replay = false;
        try {
          this.receipts.lookup(context, { tag: request.tag, owner: request.owner,
            requestId: request.requestId, target: request.target });
          replay = true;
        } catch (error) {
          if (!(error instanceof CommandError) || error.code !== E.ERR_RESOURCE_NOT_FOUND) throw error;
        }
        if (!replay) try {
          const choice = await options.registry.validateThreadSettingsChange(local(request.target), request.tag === "thread.model"
            ? { kind: "model", model: request.typedInput.model, reasoningEffort: request.typedInput.modelOptions?.reasoningEffort }
            : { kind: "access", value: request.typedInput.phoneSettings.option ?? request.typedInput.mode,
              confirmFullAccess: request.typedInput.phoneSettings.confirmFullAccess });
          if (request.tag === "execution.set" && choice?.executionMode !== request.typedInput.mode) {
            throw new Error("The access choice changed. Read its current settings before saving.");
          }
        } catch (error) {
          throw new CommandError(E.ERR_INVALID_REQUEST, error instanceof Error ? error.message : "These settings are unavailable.");
        }
        check(options, context, request);
      }
      if (!writes[commandBindings[request.tag][0]]) unsupported();
      if ((request.tag === "thread.create" || request.tag === "thread.fork" || request.tag === "handoff.import")
        && (!options.recordCreation || !context.threadAuthority)) unsupported();
      if (request.tag === "launchpad.materialize" && options.launchDirectoryExists) {
        const draft = request.typedInput.launchpad;
        // The index can outlive a checkout. Only the owner can check its
        // path. Scratch creates a workspace during launch and needs no copy.
        if (draft?.directoryKind === "directory" && draft.directoryPath
          && !await options.launchDirectoryExists(draft.directoryPath)) {
          // Missing receipt throws ERR_RESOURCE_NOT_FOUND before admission.
          // If already admitted, dispatch still compares the original hash
          // and returns its receipt even when the folder has since moved.
          const { owner, tag, target, requestId } = request;
          this.receipts.lookup(context, { owner, tag, target, requestId });
        }
      }
      if (request.tag === "file.push" && (request.typedInput.ref.owner !== options.owner
        || request.typedInput.ref.purpose !== "filePush")) deny();
      if (request.tag === "turn.steer" && !options.writes?.turnSteer) {
        const { fallback, followUp, messageOrigin } = request.typedInput;
        if (followUp) {
          if (fallback !== "queue" || messageOrigin || context.callerNamespace || !options.admitSteer
            || !options.capabilities(context.authenticatedOrigin).includes("scheduled_actions")) deny();
        }
      }
      if ((request.tag === "turn.start" || request.tag === "turn.queue" || request.tag === "turn.steer")
        && request.typedInput.resources?.length && !options.input && !options.writes?.[commandBindings[request.tag][0]]) unsupported();
      if (request.tag === "turn.start" || request.tag === "turn.queue" || request.tag === "turn.steer") {
        const { backend } = local(request.target);
        assertDesktopProviderAutomationAllowed({
          provider: backend, callerOrigin: request.tag === "turn.start" && request.typedInput.boundedStart
              ? "factory" : resolveDurableFederationCallerOrigin({ callerScope: context.callerNamespace }),
        });
      }
      if (request.tag === "turn.start" && request.typedInput.messageOrigin?.kind === "agent") {
        const { executionMode, sandbox, approvalPolicy, messageOrigin } = request.typedInput;
        if (executionMode !== undefined || sandbox !== undefined || approvalPolicy !== undefined) {
          if (!options.registry) unsupported();
          try {
            await options.registry.assertAgentMessageWithinThreadAccess({
              ...local(request.target), messageOrigin, executionMode, sandbox, approvalPolicy,
            });
          } catch {
            deny();
          }
        }
      }
      if (request.tag === "turn.start" && request.typedInput.messagingOrigin && !request.typedInput.messagingOrigin.fullAccess) {
        // The peer decides whether a contact may use Full Access, from the
        // access it last read. Refuse a reply that it cleared for less, before
        // admission so that the contact can learn why. turnStart checks again.
        if (await options.registry?.resolveNextTurnExecutionMode(local(request.target)) === "full-access") deny(E.ERR_CONFLICT);
      }
      if (request.tag === "turn.steer" && request.typedInput.messagingOrigin && !request.typedInput.messagingOrigin.fullAccess) {
        // A steer joins the turn that runs now. The registry checks again.
        if (await options.registry?.resolveTurnExecutionMode(local(request.target), request.typedInput.expectedTurnId) === "full-access") {
          deny(E.ERR_CONFLICT);
        }
      }
      if (request.tag === "factory.step" && "dispatch" in request.typedInput && request.typedInput.dispatch) {
        try {
          validateFactoryPeerDispatchRequest(request.typedInput.dispatch);
        } catch {
          deny(E.ERR_INVALID_REQUEST);
        }
      }
      if (request.tag === "factory.autopilot" && "configure" in request.typedInput && request.typedInput.configure) {
        try {
          validateFactoryPeerConfigureRequest(request.typedInput.configure);
        } catch {
          deny(E.ERR_INVALID_REQUEST);
        }
      }
      // Admission is asynchronous. Revalidate the stored copy immediately
      // before execution, including all target-specific revision checks.
      return this.receipts.dispatch(context, request, (work, command) => {
        let admitted: OwnerContext;
        try {
          admitted = check(options, context, command, true);
        } catch {
          return Promise.resolve(failed);
        }
        if (command.tag === "tcp.open" || command.tag === "tcp.close" || command.tag === "tcp.remove") {
          const { serviceId } = command.target;
          if (!ownsLease?.(context.authenticatedOrigin, serviceId, { serviceId, ...command.typedInput }, command.tag === "tcp.close")) {
            return Promise.resolve(failed);
          }
        }
        // Only widen at the correlated table lookup, as in DomainDispatcher.
        const handle = commandHandlers[command.tag] as (services: OwnerCommands, input: Dispatch,
          caller: OwnerContext, work: CommandWork) => Promise<CommandProgress>;
        const caller = { ...admitted, requestId: command.requestId, recheck() {
          context.signal?.throwIfAborted();
          check(options, context, command, true);
        } };
        return handle(actions, command, caller, work);
      });
    }

    override receipt(request: Lookup, context: OwnerContext) {
      return super.receipt(request, check(options, context, request));
    }
  }

  const dispatcher: DomainDispatcher = new DesktopDispatcher(options.owner, options.store, handlers, actions);
  return dispatcher;
}
