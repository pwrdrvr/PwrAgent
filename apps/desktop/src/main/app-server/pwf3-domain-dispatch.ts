import type { DesktopBackendRegistry } from "./backend-registry";
import type { OwnerOperationContext } from "@pwragent/owner-core/owner-capabilities";
import type { ThreadAuthority } from "@pwragent/owner-core/thread-origin";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import {
  CommandReceipts, type CommandCaller, type CommandProgress, type CommandReceiptStore, type CommandWork,
} from "@pwragent/owner-core/pwf3-command-receipts";
import type {
  commands, queries, CommandTag, Dispatch, DomainRead, Lookup, PeerRole,
} from "@pwragent/shared/contracts/pwf3-registry";
import { reportReplyDrift } from "./pwf3-reply-drift";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";

type QueryTag = keyof typeof queries;
type Query<K extends QueryTag> = Extract<DomainRead, { tag: K }>;
type Command<K extends CommandTag> = Extract<Dispatch, { tag: K }>;
export type QueryResult<K extends QueryTag> = Infer<(typeof queries)[K]["result"]>;
type Progress<K extends CommandTag> = CommandProgress<Infer<(typeof commands)[K]["result"]>>;
type Method<K extends string> = K extends `${infer Domain}.${infer Action}` ? `${Domain}${Capitalize<Action>}` : never;

export interface OwnerContext extends CommandCaller {
  /** Only ConnectOperations stamps this after checking explicit device consent. */
  readonly phoneSettings?: true;
  readonly route?: readonly string[];
  readonly operation?: OwnerOperationContext;
  readonly threadAuthority?: ThreadAuthority;
  /** Recheck the admitted request just before a deferred owner effect. */
  recheck?: () => void;
  readonly currentAccess?: () => {
    caps: readonly FederationCapability[];
    grants: bigint;
    threadAuthority?: ThreadAuthority;
  } | undefined;
  role: PeerRole;
}

type ReadContext = OwnerContext & { signal: AbortSignal };

// The composition root binds local services here. They apply target-specific
// policy and revision checks at execution, and use the reserved work ID for
// queueing. A disconnected requester cannot cancel accepted work.
export type OwnerQueries = {
  [K in QueryTag as Method<K>]: (selector: Query<K>["selector"], context: ReadContext) => Promise<QueryResult<K>>;
};
export type OwnerCommands = {
  [K in CommandTag as Method<K>]: (target: Command<K>["target"], input: Command<K>["typedInput"],
    context: OwnerContext, work: CommandWork) => Promise<Progress<K>>;
};

type QueryHandlers = {
  [K in QueryTag]: (services: OwnerQueries, request: Query<K>, context: ReadContext) => Promise<QueryResult<K>>;
};
type CommandHandlers = {
  [K in CommandTag]: (services: Pick<OwnerCommands, Method<K>>, request: Command<K>, context: OwnerContext,
    work: CommandWork) => Promise<Progress<K>>;
};

// Explicit bindings are intentional. A registry addition must choose a local
// service. Retired backend methods have no Q/D opcode (§8.9).
export const queryHandlers: QueryHandlers = {
  "directory.roots": (s, r, c) => s.directoryRoots(r.selector, c),
  "directory.browse": (s, r, c) => s.directoryBrowse(r.selector, c),
  "directory.launchpad": (s, r, c) => s.directoryLaunchpad(r.selector, c),
  "thread.admission": (s, r, c) => s.threadAdmission(r.selector, c),
  "thread.skills": (s, r, c) => s.threadSkills(r.selector, c),
  "thread.backends": (s, r, c) => s.threadBackends(r.selector, c),
  "model.recents": (s, r, c) => s.modelRecents(r.selector, c),
  "usage.activity": (s, r, c) => s.usageActivity(r.selector, c),
  "usage.pricing": (s, r, c) => s.usagePricing(r.selector, c),
  "usage.analysis": (s, r, c) => s.usageAnalysis(r.selector, c),
  "output.inspect": (s, r, c) => s.outputInspect(r.selector, c),
  "tools.history": (s, r, c) => s.toolsHistory(r.selector, c),
  "queue.lookup": (s, r, c) => s.queueLookup(r.selector, c),
  "turn.active": (s, r, c) => s.turnActive(r.selector, c),
  "rewind.preview": (s, r, c) => s.rewindPreview(r.selector, c),
  "mcp.connections": (s, r, c) => s.mcpConnections(r.selector, c),
  "mcp.threadConnections": (s, r, c) => s.mcpThreadConnections(r.selector, c),
  "mcp.describe": (s, r, c) => s.mcpDescribe(r.selector, c),
  "mcp.app": (s, r, c) => s.mcpApp(r.selector, c),
  "mcp.servers": (s, r, c) => s.mcpServers(r.selector, c),
  "agent.memory": (s, r, c) => s.agentMemory(r.selector, c),
  "files.recent": (s, r, c) => s.filesRecent(r.selector, c),
  "files.browse": (s, r, c) => s.filesBrowse(r.selector, c),
  "git.forge": (s, r, c) => s.gitForge(r.selector, c),
  "git.review": (s, r, c) => s.gitReview(r.selector, c),
  "git.preflight": (s, r, c) => s.gitPreflight(r.selector, c),
  "git.heldWakes": (s, r, c) => s.gitHeldWakes(r.selector, c),
  "git.drift": (s, r, c) => s.gitDrift(r.selector, c),
  "git.plan": (s, r, c) => s.gitPlan(r.selector, c),
  "git.pullRequests": (s, r, c) => s.gitPullRequests(r.selector, c),
  "git.status": (s, r, c) => s.gitStatus(r.selector, c),
  "git.workingState": (s, r, c) => s.gitWorkingState(r.selector, c),
  "git.commits": (s, r, c) => s.gitCommits(r.selector, c),
  "git.diff": (s, r, c) => s.gitDiff(r.selector, c),
  "git.lock": (s, r, c) => s.gitLock(r.selector, c),
  "pty.state": (s, r, c) => s.ptyState(r.selector, c),
  "pty.list": (s, r, c) => s.ptyList(r.selector, c),
  "pty.snapshot": (s, r, c) => s.ptySnapshot(r.selector, c),
  "tcp.servers": (s, r, c) => s.tcpServers(r.selector, c),
  "tcp.services": (s, r, c) => s.tcpServices(r.selector, c),
  "messaging.pdf": (s, r, c) => s.messagingPdf(r.selector, c),
  "messaging.platforms": (s, r, c) => s.messagingPlatforms(r.selector, c),
  "messaging.destinations": (s, r, c) => s.messagingDestinations(r.selector, c),
  "messaging.binding": (s, r, c) => s.messagingBinding(r.selector, c),
  "admin.workspace": (s, r, c) => s.adminWorkspace(r.selector, c),
  "admin.applications": (s, r, c) => s.adminApplications(r.selector, c),
  "admin.capture": (s, r, c) => s.adminCapture(r.selector, c),
  "admin.load": (s, r, c) => s.adminLoad(r.selector, c),
  "admin.shutdown": (s, r, c) => s.adminShutdown(r.selector, c),
  "admin.update": (s, r, c) => s.adminUpdate(r.selector, c),
  "admin.hostPolicy": (s, r, c) => s.adminHostPolicy(r.selector, c),
  "admin.peers": (s, r, c) => s.adminPeers(r.selector, c),
  "admin.probe": (s, r, c) => s.adminProbe(r.selector, c),
  "factory.items": (s, r, c) => s.factoryItems(r.selector, c),
  "factory.prStates": (s, r, c) => s.factoryPrStates(r.selector, c),
  "factory.projects": (s, r, c) => s.factoryProjects(r.selector, c),
  "factory.policies": (s, r, c) => s.factoryPolicies(r.selector, c),
  "todo.review": (s, r, c) => s.todoReview(r.selector, c),
  "todo.environment": (s, r, c) => s.todoEnvironment(r.selector, c),
  "todo.autoFix": (s, r, c) => s.todoAutoFix(r.selector, c),
  "operator.state": (s, r, c) => s.operatorState(r.selector, c),
  "notifications.state": (s, r, c) => s.notificationsState(r.selector, c),
  "factory.state": (s, r, c) => s.factoryState(r.selector, c),
  "checkout.state": (s, r, c) => s.checkoutState(r.selector, c),
  "navigation.workspace": (s, r, c) => s.navigationWorkspace(r.selector, c),
  "navigation.launchpad": (s, r, c) => s.navigationLaunchpad(r.selector, c),
  "search.metadata": (s, r, c) => s.searchMetadata(r.selector, c),
  "files.resolve": (s, r, c) => s.filesResolve(r.selector, c),
  "messaging.originals": (s, r, c) => s.messagingOriginals(r.selector, c),
  "launchpad.status": (s, r, c) => s.launchpadStatus(r.selector, c),
  "operator.requests": (s, r, c) => s.operatorRequests(r.selector, c),
  "notifications.snapshot": (s, r, c) => s.notificationsSnapshot(r.selector, c),
  "research.snapshot": (s, r, c) => s.researchSnapshot(r.selector, c),
  "research.changes": (s, r, c) => s.researchChanges(r.selector, c),
  "research.events": (s, r, c) => s.researchEvents(r.selector, c),
  "research.search": (s, r, c) => s.researchSearch(r.selector, c),
  "research.readItem": (s, r, c) => s.researchReadItem(r.selector, c),
  "research.harnessStatus": (s, r, c) => s.researchHarnessStatus(r.selector, c),
  "research.harnessCheck": (s, r, c) => s.researchHarnessCheck(r.selector, c),
  "research.listMathosSwarms": (s, r, c) => s.researchListMathosSwarms(r.selector, c),
  "checkout.discovery": (s, r, c) => s.checkoutDiscovery(r.selector, c),
  "checkout.status": (s, r, c) => s.checkoutStatus(r.selector, c),
  "owner.watch": (s, r, c) => s.ownerWatch(r.selector, c),
  "todo.cards": (s, r, c) => s.todoCards(r.selector, c),
  "operator.queue": (s, r, c) => s.operatorQueue(r.selector, c),
  "research.records": (s, r, c) => s.researchRecords(r.selector, c),
  "notifications.inbox": (s, r, c) => s.notificationsInbox(r.selector, c),
  "setup.proposals": (s, r, c) => s.setupProposals(r.selector, c),
};

export const commandHandlers: CommandHandlers = {
  "directory.register": (s, r, c, w) => s.directoryRegister(r.target, r.typedInput, c, w),
  "directory.remove": (s, r, c, w) => s.directoryRemove(r.target, r.typedInput, c, w),
  "directory.archive": (s, r, c, w) => s.directoryArchive(r.target, r.typedInput, c, w),
  "directory.seen": (s, r, c, w) => s.directorySeen(r.target, r.typedInput, c, w),
  "attention.release": (s, r, c, w) => s.attentionRelease(r.target, r.typedInput, c, w),
  "thread.create": (s, r, c, w) => s.threadCreate(r.target, r.typedInput, c, w),
  "thread.fork": (s, r, c, w) => s.threadFork(r.target, r.typedInput, c, w),
  "thread.archive": (s, r, c, w) => s.threadArchive(r.target, r.typedInput, c, w),
  "thread.restore": (s, r, c, w) => s.threadRestore(r.target, r.typedInput, c, w),
  "thread.undoArchive": (s, r, c, w) => s.threadUndoArchive(r.target, r.typedInput, c, w),
  "thread.rename": (s, r, c, w) => s.threadRename(r.target, r.typedInput, c, w),
  "thread.seen": (s, r, c, w) => s.threadSeen(r.target, r.typedInput, c, w),
  "thread.reaction": (s, r, c, w) => s.threadReaction(r.target, r.typedInput, c, w),
  "thread.lock": (s, r, c, w) => s.threadLock(r.target, r.typedInput, c, w),
  "thread.hibernate": (s, r, c, w) => s.threadHibernate(r.target, r.typedInput, c, w),
  "thread.pin": (s, r, c, w) => s.threadPin(r.target, r.typedInput, c, w),
  "thread.settle": (s, r, c, w) => s.threadSettle(r.target, r.typedInput, c, w),
  "directory.settle": (s, r, c, w) => s.directorySettle(r.target, r.typedInput, c, w),
  "thread.snooze": (s, r, c, w) => s.threadSnooze(r.target, r.typedInput, c, w),
  "thread.undoPlacement": (s, r, c, w) => s.threadUndoPlacement(r.target, r.typedInput, c, w),
  "thread.reorderPins": (s, r, c, w) => s.threadReorderPins(r.target, r.typedInput, c, w),
  "directory.pin": (s, r, c, w) => s.directoryPin(r.target, r.typedInput, c, w),
  "directory.reorderPins": (s, r, c, w) => s.directoryReorderPins(r.target, r.typedInput, c, w),
  "thread.mount": (s, r, c, w) => s.threadMount(r.target, r.typedInput, c, w),
  "thread.parent": (s, r, c, w) => s.threadParent(r.target, r.typedInput, c, w),
  "thread.order": (s, r, c, w) => s.threadOrder(r.target, r.typedInput, c, w),
  "thread.collapse": (s, r, c, w) => s.threadCollapse(r.target, r.typedInput, c, w),
  "turn.start": (s, r, c, w) => s.turnStart(r.target, r.typedInput, c, w),
  "turn.steer": (s, r, c, w) => s.turnSteer(r.target, r.typedInput, c, w),
  "turn.queue": (s, r, c, w) => s.turnQueue(r.target, r.typedInput, c, w),
  "turn.restart": (s, r, c, w) => s.turnRestart(r.target, r.typedInput, c, w),
  "queue.edit": (s, r, c, w) => s.queueEdit(r.target, r.typedInput, c, w),
  "queue.cancel": (s, r, c, w) => s.queueCancel(r.target, r.typedInput, c, w),
  "queue.release": (s, r, c, w) => s.queueRelease(r.target, r.typedInput, c, w),
  "queue.reorder": (s, r, c, w) => s.queueReorder(r.target, r.typedInput, c, w),
  "queue.pause": (s, r, c, w) => s.queuePause(r.target, r.typedInput, c, w),
  "turn.recover": (s, r, c, w) => s.turnRecover(r.target, r.typedInput, c, w),
  "review.start": (s, r, c, w) => s.reviewStart(r.target, r.typedInput, c, w),
  "review.pr": (s, r, c, w) => s.reviewPr(r.target, r.typedInput, c, w),
  "review.extended": (s, r, c, w) => s.reviewExtended(r.target, r.typedInput, c, w),
  "review.messaging": (s, r, c, w) => s.reviewMessaging(r.target, r.typedInput, c, w),
  "turn.control": (s, r, c, w) => s.turnControl(r.target, r.typedInput, c, w),
  "turn.interrupt": (s, r, c, w) => s.turnInterrupt(r.target, r.typedInput, c, w),
  "agent.stop": (s, r, c, w) => s.agentStop(r.target, r.typedInput, c, w),
  "agent.dismissFailed": (s, r, c, w) => s.agentDismissFailed(r.target, r.typedInput, c, w),
  "thread.compact": (s, r, c, w) => s.threadCompact(r.target, r.typedInput, c, w),
  "thread.rewind": (s, r, c, w) => s.threadRewind(r.target, r.typedInput, c, w),
  "thread.undoRewind": (s, r, c, w) => s.threadUndoRewind(r.target, r.typedInput, c, w),
  "schedule.upsert": (s, r, c, w) => s.scheduleUpsert(r.target, r.typedInput, c, w),
  "schedule.cancel": (s, r, c, w) => s.scheduleCancel(r.target, r.typedInput, c, w),
  "schedule.run": (s, r, c, w) => s.scheduleRun(r.target, r.typedInput, c, w),
  "mcp.configure": (s, r, c, w) => s.mcpConfigure(r.target, r.typedInput, c, w),
  "execution.set": (s, r, c, w) => s.executionSet(r.target, r.typedInput, c, w),
  "execution.queue": (s, r, c, w) => s.executionQueue(r.target, r.typedInput, c, w),
  "execution.cancel": (s, r, c, w) => s.executionCancel(r.target, r.typedInput, c, w),
  "runtime.option": (s, r, c, w) => s.runtimeOption(r.target, r.typedInput, c, w),
  "thread.agent": (s, r, c, w) => s.threadAgent(r.target, r.typedInput, c, w),
  "agent.writeMemory": (s, r, c, w) => s.agentWriteMemory(r.target, r.typedInput, c, w),
  "thread.tokenMiser": (s, r, c, w) => s.threadTokenMiser(r.target, r.typedInput, c, w),
  "thread.jobMonitor": (s, r, c, w) => s.threadJobMonitor(r.target, r.typedInput, c, w),
  "thread.model": (s, r, c, w) => s.threadModel(r.target, r.typedInput, c, w),
  "model.record": (s, r, c, w) => s.modelRecord(r.target, r.typedInput, c, w),
  "mcp.call": (s, r, c, w) => s.mcpCall(r.target, r.typedInput, c, w),
  "approval.decide": (s, r, c, w) => s.approvalDecide(r.target, r.typedInput, c, w),
  "approval.guardian": (s, r, c, w) => s.approvalGuardian(r.target, r.typedInput, c, w),
  "environment.continue": (s, r, c, w) => s.environmentContinue(r.target, r.typedInput, c, w),
  "environment.acknowledge": (s, r, c, w) => s.environmentAcknowledge(r.target, r.typedInput, c, w),
  "environment.run": (s, r, c, w) => s.environmentRun(r.target, r.typedInput, c, w),
  "environment.stop": (s, r, c, w) => s.environmentStop(r.target, r.typedInput, c, w),
  "environment.set": (s, r, c, w) => s.environmentSet(r.target, r.typedInput, c, w),
  "launchpad.ensure": (s, r, c, w) => s.launchpadEnsure(r.target, r.typedInput, c, w),
  "directory.attach": (s, r, c, w) => s.directoryAttach(r.target, r.typedInput, c, w),
  "directory.detach": (s, r, c, w) => s.directoryDetach(r.target, r.typedInput, c, w),
  "launchpad.materialize": (s, r, c, w) => s.launchpadMaterialize(r.target, r.typedInput, c, w),
  "launchpad.manage": (s, r, c, w) => s.launchpadManage(r.target, r.typedInput, c, w),
  "files.record": (s, r, c, w) => s.filesRecord(r.target, r.typedInput, c, w),
  "git.clone": (s, r, c, w) => s.gitClone(r.target, r.typedInput, c, w),
  "git.cancelClone": (s, r, c, w) => s.gitCancelClone(r.target, r.typedInput, c, w),
  "git.detach": (s, r, c, w) => s.gitDetach(r.target, r.typedInput, c, w),
  "git.autoDispatch": (s, r, c, w) => s.gitAutoDispatch(r.target, r.typedInput, c, w),
  "git.cancelDispatch": (s, r, c, w) => s.gitCancelDispatch(r.target, r.typedInput, c, w),
  "git.dispatch": (s, r, c, w) => s.gitDispatch(r.target, r.typedInput, c, w),
  "git.watch": (s, r, c, w) => s.gitWatch(r.target, r.typedInput, c, w),
  "git.automation": (s, r, c, w) => s.gitAutomation(r.target, r.typedInput, c, w),
  "git.resolveWake": (s, r, c, w) => s.gitResolveWake(r.target, r.typedInput, c, w),
  "git.merge": (s, r, c, w) => s.gitMerge(r.target, r.typedInput, c, w),
  "git.squashMerge": (s, r, c, w) => s.gitSquashMerge(r.target, r.typedInput, c, w),
  "git.expectedBranch": (s, r, c, w) => s.gitExpectedBranch(r.target, r.typedInput, c, w),
  "git.retainDrift": (s, r, c, w) => s.gitRetainDrift(r.target, r.typedInput, c, w),
  "git.switch": (s, r, c, w) => s.gitSwitch(r.target, r.typedInput, c, w),
  "git.draft": (s, r, c, w) => s.gitDraft(r.target, r.typedInput, c, w),
  "git.commitPush": (s, r, c, w) => s.gitCommitPush(r.target, r.typedInput, c, w),
  "git.handoff": (s, r, c, w) => s.gitHandoff(r.target, r.typedInput, c, w),
  "git.newWorktree": (s, r, c, w) => s.gitNewWorktree(r.target, r.typedInput, c, w),
  "git.recreate": (s, r, c, w) => s.gitRecreate(r.target, r.typedInput, c, w),
  "git.moveMain": (s, r, c, w) => s.gitMoveMain(r.target, r.typedInput, c, w),
  "git.remove": (s, r, c, w) => s.gitRemove(r.target, r.typedInput, c, w),
  "pty.open": (s, r, c, w) => s.ptyOpen(r.target, r.typedInput, c, w),
  "pty.resize": (s, r, c, w) => s.ptyResize(r.target, r.typedInput, c, w),
  "pty.detach": (s, r, c, w) => s.ptyDetach(r.target, r.typedInput, c, w),
  "pty.reattach": (s, r, c, w) => s.ptyReattach(r.target, r.typedInput, c, w),
  "pty.close": (s, r, c, w) => s.ptyClose(r.target, r.typedInput, c, w),
  "tcp.stopServer": (s, r, c, w) => s.tcpStopServer(r.target, r.typedInput, c, w),
  "todo.change": (s, r, c, w) => s.todoChange(r.target, r.typedInput, c, w),
  "operator.respond": (s, r, c, w) => s.operatorRespond(r.target, r.typedInput, c, w),
  "research.apply": (s, r, c, w) => s.researchApply(r.target, r.typedInput, c, w),
  "notifications.change": (s, r, c, w) => s.notificationsChange(r.target, r.typedInput, c, w),
  "setup.decide": (s, r, c, w) => s.setupDecide(r.target, r.typedInput, c, w),
  "tcp.declareLink": (s, r, c, w) => s.tcpDeclareLink(r.target, r.typedInput, c, w),
  "tcp.lease": (s, r, c, w) => s.tcpLease(r.target, r.typedInput, c, w),
  "tcp.renew": (s, r, c, w) => s.tcpRenew(r.target, r.typedInput, c, w),
  "tcp.release": (s, r, c, w) => s.tcpRelease(r.target, r.typedInput, c, w),
  "tcp.open": (s, r, c, w) => s.tcpOpen(r.target, r.typedInput, c, w),
  "tcp.close": (s, r, c, w) => s.tcpClose(r.target, r.typedInput, c, w),
  "tcp.remove": (s, r, c, w) => s.tcpRemove(r.target, r.typedInput, c, w),
  "dependency.write": (s, r, c, w) => s.dependencyWrite(r.target, r.typedInput, c, w),
  "todo.write": (s, r, c, w) => s.todoWrite(r.target, r.typedInput, c, w),
  "todo.review": (s, r, c, w) => s.todoReview(r.target, r.typedInput, c, w),
  "todo.resolve": (s, r, c, w) => s.todoResolve(r.target, r.typedInput, c, w),
  "todo.batch": (s, r, c, w) => s.todoBatch(r.target, r.typedInput, c, w),
  "todo.check": (s, r, c, w) => s.todoCheck(r.target, r.typedInput, c, w),
  "todo.project": (s, r, c, w) => s.todoProject(r.target, r.typedInput, c, w),
  "todo.access": (s, r, c, w) => s.todoAccess(r.target, r.typedInput, c, w),
  "todo.action": (s, r, c, w) => s.todoAction(r.target, r.typedInput, c, w),
  "todo.plan": (s, r, c, w) => s.todoPlan(r.target, r.typedInput, c, w),
  "todo.disarm": (s, r, c, w) => s.todoDisarm(r.target, r.typedInput, c, w),
  "todo.deploy": (s, r, c, w) => s.todoDeploy(r.target, r.typedInput, c, w),
  "todo.ack": (s, r, c, w) => s.todoAck(r.target, r.typedInput, c, w),
  "operator.reply": (s, r, c, w) => s.operatorReply(r.target, r.typedInput, c, w),
  "notifications.seen": (s, r, c, w) => s.notificationsSeen(r.target, r.typedInput, c, w),
  "notifications.dismiss": (s, r, c, w) => s.notificationsDismiss(r.target, r.typedInput, c, w),
  "notifications.manage": (s, r, c, w) => s.notificationsManage(r.target, r.typedInput, c, w),
  "handoff.prepare": (s, r, c, w) => s.handoffPrepare(r.target, r.typedInput, c, w),
  "handoff.send": (s, r, c, w) => s.handoffSend(r.target, r.typedInput, c, w),
  "handoff.import": (s, r, c, w) => s.handoffImport(r.target, r.typedInput, c, w),
  "messaging.deliver": (s, r, c, w) => s.messagingDeliver(r.target, r.typedInput, c, w),
  "messaging.unbind": (s, r, c, w) => s.messagingUnbind(r.target, r.typedInput, c, w),
  "file.push": (s, r, c, w) => s.filePush(r.target, r.typedInput, c, w),
  "messaging.exportOriginal": (s, r, c, w) => s.messagingExportOriginal(r.target, r.typedInput, c, w),
  "pty.rename": (s, r, c, w) => s.ptyRename(r.target, r.typedInput, c, w),
  "messaging.upload": (s, r, c, w) => s.messagingUpload(r.target, r.typedInput, c, w),
  "factory.step": (s, r, c, w) => s.factoryStep(r.target, r.typedInput, c, w),
  "factory.pr": (s, r, c, w) => s.factoryPr(r.target, r.typedInput, c, w),
  "factory.continuation": (s, r, c, w) => s.factoryContinuation(r.target, r.typedInput, c, w),
  "factory.autopilot": (s, r, c, w) => s.factoryAutopilot(r.target, r.typedInput, c, w),
  "factory.refinery": (s, r, c, w) => s.factoryRefinery(r.target, r.typedInput, c, w),
  "research.work": (s, r, c, w) => s.researchWork(r.target, r.typedInput, c, w),
  "research.prepare": (s, r, c, w) => s.researchPrepare(r.target, r.typedInput, c, w),
  "research.withdraw": (s, r, c, w) => s.researchWithdraw(r.target, r.typedInput, c, w),
  "research.update": (s, r, c, w) => s.researchUpdate(r.target, r.typedInput, c, w),
  "research.harnessStart": (s, r, c, w) => s.researchHarnessStart(r.target, r.typedInput, c, w),
  "research.harnessReconcile": (s, r, c, w) => s.researchHarnessReconcile(r.target, r.typedInput, c, w),
  "checkout.request": (s, r, c, w) => s.checkoutRequest(r.target, r.typedInput, c, w),
  "checkout.extend": (s, r, c, w) => s.checkoutExtend(r.target, r.typedInput, c, w),
  "checkout.release": (s, r, c, w) => s.checkoutRelease(r.target, r.typedInput, c, w),
  "checkout.cancel": (s, r, c, w) => s.checkoutCancel(r.target, r.typedInput, c, w),
  "checkout.delegate": (s, r, c, w) => s.checkoutDelegate(r.target, r.typedInput, c, w),
  "admin.reloadMcp": (s, r, c, w) => s.adminReloadMcp(r.target, r.typedInput, c, w),
  "admin.launch": (s, r, c, w) => s.adminLaunch(r.target, r.typedInput, c, w),
  "admin.trust": (s, r, c, w) => s.adminTrust(r.target, r.typedInput, c, w),
  "admin.icon": (s, r, c, w) => s.adminIcon(r.target, r.typedInput, c, w),
  "admin.name": (s, r, c, w) => s.adminName(r.target, r.typedInput, c, w),
  "admin.intake": (s, r, c, w) => s.adminIntake(r.target, r.typedInput, c, w),
  "admin.peerPolicy": (s, r, c, w) => s.adminPeerPolicy(r.target, r.typedInput, c, w),
  "admin.membership": (s, r, c, w) => s.adminMembership(r.target, r.typedInput, c, w),
  "outpost.modelSync": (s, r, c, w) => s.outpostModelSync(r.target, r.typedInput, c, w),
  "outpost.update": (s, r, c, w) => s.outpostUpdate(r.target, r.typedInput, c, w),
  "outpost.shutdown": (s, r, c, w) => s.outpostShutdown(r.target, r.typedInput, c, w),
};

type CreationRegistry = Pick<DesktopBackendRegistry, "startThread" | "renameThread">;

/** One effect for an admitted creation. Each ingress resolves its own project and allowed settings first. */
export async function startOwnedThread(registry: CreationRegistry, settings: Parameters<CreationRegistry["startThread"]>[0],
  options: {
    recheck?: () => void;
    created?: (thread: Awaited<ReturnType<CreationRegistry["startThread"]>>) => void | Promise<void>;
    title?: string;
    optionalTitle?: boolean;
  }) {
  options.recheck?.();
  const thread = await registry.startThread({ ...settings, rejectExecutionModePromotion: true });
  await options.created?.(thread);
  if (options.title !== undefined) {
    const name = registry.renameThread({ backend: thread.backend, threadId: thread.threadId, name: options.title });
    if (options.optionalTitle) await name.catch(() => {});
    else await name;
  }
  return thread;
}

export class DomainDispatcher {
  readonly receipts: CommandReceipts;

  constructor(owner: string, store: CommandReceiptStore,
    private readonly reads: OwnerQueries, private readonly writes: OwnerCommands) {
    this.receipts = new CommandReceipts(owner, store, encodeCbor, undefined, reportReplyDrift);
  }

  read(request: DomainRead, context: OwnerContext, signal: AbortSignal) {
    // Indexing the table loses the correlation between the discriminant
    // and the selected handler. Only widen at this immediate call site.
    const handle = queryHandlers[request.tag] as
      (services: OwnerQueries, query: DomainRead, caller: ReadContext) => Promise<QueryResult<QueryTag>>;
    return handle(this.reads, request, { ...context, signal });
  }

  dispatch(request: Dispatch, context: OwnerContext) {
    return this.receipts.dispatch(context, request, (work, command) => {
      const handle = commandHandlers[command.tag] as
        (services: OwnerCommands, input: Dispatch, caller: OwnerContext, work: CommandWork) => Promise<CommandProgress>;
      return handle(this.writes, command, context, work);
    });
  }

  receipt(request: Lookup, context: OwnerContext) {
    return this.receipts.lookup(context, request);
  }
}
