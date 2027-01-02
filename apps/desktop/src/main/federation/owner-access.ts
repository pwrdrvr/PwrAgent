import {
  getDesktopFederationRuntime,
  getExistingDesktopFederationRuntime,
  type DesktopFederationRuntime,
} from "./federation-runtime";
import type { FederationRemoteBackendClient, FederationBackendOperations } from "./federation-backend-bridge";
import { FederationCoordinator, type FederationProtocolEngine } from "./federation-coordinator";
import type { FederationRemoteTarget, FederationTarget } from "@pwragent/shared/contracts/federation";

export {
  federationEventClassForMethod,
  setFederationMessagingBindingRevoker,
  setFederationMessagingPlatformStatusReader,
} from "./federation-runtime";
export { isPwf3ObservationDeniedError } from "./pwf3-viewer-observation-gate";

// Structural ports preserve optional startup and runtime replacement. No proxy,
// method copying or per-request allocation. Protocol controls stay in the adapter.
export type ThreadBackend = Pick<FederationRemoteBackendClient,
  "accessAgentMemory" | "acknowledgeThreadEnvironmentFailure" | "advanceFactoryLocalStep"
  | "analyzeThreadToolHistory" | "analyzeUsageActivity" | "archiveThread" | "attachDirectoryToThread"
  | "continueThreadEnvironmentStartup" | "controlFactoryThreadContinuation"
  | "detachDirectoryFromThread" | "detachThreadPullRequest" | "ensureDirectoryLaunchpad"
  | "getWorktreeUnpublishedCommitDiff" | "handoffThreadWorkspace" | "inspectTokenMiserOutput"
  | "listFactoryPeerProjects" | "listModelSettingsRecents" | "listProjectHeldWakeups"
  | "listRecentFileReferences" | "listSkills" | "listThreads" | "listWorktreeUnpublishedCommits"
  | "manageThreadDependencies" | "markThreadSeen" | "moveThreadToMainCheckout"
  | "openFactoryLocalPullRequest" | "readFactoryPeerLocalItems" | "readFactoryPeerPolicies"
  | "readFactoryPeerPrStates" | "readThread" | "readThreadFamilyPricing" | "readThreadWorktreeLock"
  | "readUsageActivity" | "recordModelSettingsRecent" | "recordRecentFileReferences"
  | "recreateThreadWorktree" | "refreshThreadGitWorkingState" | "refreshThreadPullRequests"
  | "removeLockedThreadWorktrees" | "reorderDirectoryPins" | "reorderThreadPins"
  | "resolveProjectHeldWakeups" | "restoreThread" | "setDirectoryPin" | "setFactoryPeerAutopilotMode"
  | "setProjectForgeAutomation" | "setSubthreadsCollapsed" | "setThreadAgent"
  | "setThreadCheckoutHibernation" | "setThreadJobMonitorCreation" | "setThreadLock" | "setThreadParent"
  | "setThreadPin" | "setThreadReaction" | "setThreadSettledV1" | "setThreadSnoozeV1"
  | "setThreadTokenMiser" | "settleDirectoryUnpinnedV1" | "syncFactoryRefineryAssignment" | "readFactoryPeerStatus"
  | "dispatchFactoryPeerThread" | "configureFactoryPeer"
  | "undoThreadPlacementV1" | "updateSubthreadOrder"
>;
export type BackendPort<K extends keyof FederationBackendOperations> = Pick<FederationBackendOperations, K>;
type Port<K extends Exclude<keyof DesktopFederationRuntime, "remoteBackend">> = Pick<DesktopFederationRuntime, K>;
type Remote<K extends keyof FederationRemoteBackendClient> = {
  remoteBackend(target: FederationRemoteTarget): Pick<FederationRemoteBackendClient, K>;
};

export type ThreadOwner = Port<
  "assertRemoteNavigationQueryProtocol" | "connectedOwnerGrants" | "connectedPeerTargets" | "factoryLocalIdentity"
  | "health" | "hydrateThreadMessageOrigins" | "knownLocalInstanceId"
  | "listFactoryPlacementPeers" | "listVisiblePeers" | "localFederationInstanceId"
  | "localPlacementHostInfo" | "navigationActionOwnerLabel"
  | "peerChildSource" | "publishThreadTodosChanged" | "remoteMarkNavigationDirectorySeen"
  | "remoteNavigationLaunchpadConfig" | "remoteNavigationOwner"
  | "remoteNavigationQueueProjection" | "remoteNavigationReader"
  | "remoteNavigationSelectedDetail" | "remoteNavigationSnapshot"
  | "remoteReleaseNavigationAttentionView" | "remoteRemoveNavigationDirectory"
  | "remoteTargetSupportsCapability" | "remoteThreadSummaries" | "searchThreadContent"
  | "setEventSubscriptions" | "ungroupRemoteChildrenOfArchivedThread"
> & { remoteBackend(target: FederationRemoteTarget): ThreadBackend };
export const getThreadOwner = (): ThreadOwner => getDesktopFederationRuntime();
export const existingThreadOwner = (): ThreadOwner | undefined => getExistingDesktopFederationRuntime();

export type GitOwner = Port<
  "connectedPeerTargets" | "remoteTargetSupportsCapability"
> & Remote<
  keyof import("../app-server/thread-git-actions-federation").ThreadGitActionsOwner
  | "readThreadPullRequestMergeV1" | "mergeThreadPullRequestV1"
  | "refreshThreadPullRequests" | "refreshDirectoryGitStatuses"
>;
export const getGitOwner = (): GitOwner => getDesktopFederationRuntime();

export type FactoryOwnerPort = Port<
  "factoryExecutorHost" | "factoryLocalIdentity" | "getDurableTurnRequest"
  | "knownLocalInstanceId" | "localFederationInstanceId"
  | "onRemoteBackendEvent" | "submitDurableTurnRequest"
> & Remote<"getLoadStatus" | "resolveThreadAdmissionState" | "controlActiveTurn" | "cancelQueuedTurn" | "startTurn" | "startReview"> & {
  localBackend(): BackendPort<
    "getLoadStatus" | "resolveThreadAdmissionState" | "controlActiveTurn" | "cancelQueuedTurn">;
};
export const getFactoryOwner = (): FactoryOwnerPort => getDesktopFederationRuntime();
export const existingFactoryOwner = (): FactoryOwnerPort | undefined => getExistingDesktopFederationRuntime();

/** What the fleet reads from Federation: who is there, and each owner's own answers. */
export type FactoryFleetFederation = Port<
  "knownLocalInstanceId" | "listFactoryPlacementPeers" | "localPlacementHostInfo"
> & Remote<"readFactoryPeerStatus" | "configureFactoryPeer">;
/** What a coordinator may ask one owner while handing it an item. */
export type FactoryDispatchRemote = Pick<FederationRemoteBackendClient,
  "readThreadMetadata" | "startThread" | "startTurn" | "readFactoryPeerLocalItems" | "dispatchFactoryPeerThread">;

export type MessagingOwner = Port<
  "consumeMessagingFile" | "knownLocalInstanceId" | "localFederationInstanceId"
  | "receiverPermissions" | "requestMessagingAttachments" | "requestMessagingDestination"
> & import("../messaging/desktop-backend-bridge").DesktopMessagingFederationBridge;
export const getMessagingOwner = (): MessagingOwner => getDesktopFederationRuntime();

/** A viewer's Unbind of a peer thread's messaging conversation. */
export type MessagingUnbindOwner = Port<"connectedPeerTargets"> & Remote<"revokeThreadMessagingBindingV1">;
export const getMessagingUnbindOwner = (): MessagingUnbindOwner => getDesktopFederationRuntime();

export type QueueOwner = Port<
  "localFederationInstanceId" | "publishOperatorQuestionsChanged"
  | "publishOperatorRequestsChanged" | "publishThreadTodoDelta"
  | "publishThreadTodosChanged" | "remotePeerSupportsTodoPlan"
  | "requestThreadTodoOperation"
>;

export type CheckoutOwner = Port<
  "onPeerStatusChanged" | "remoteThreadSummaries" | "requestFactoryCpu"
  | "requestResourceCheckout" | "localFederationInstanceId"
  | "resourceCheckoutPeerConnected" | "resourceCheckoutPeers" | "resourceCheckoutRevision"
  | "setFactoryCpuHandler" | "setResourceCheckoutHandler"
>;

export type PeerWindowOwner = Port<
  "clearRendererEventSubscriptions" | "connectedPeerTargets" | "onPeerLabelsChanged"
  | "onPeerStatusChanged" | "setRemoteWindowEventSubscription"
> & Remote<
  "readTranscriptImage"
>;
export const getPeerWindowOwner = (): PeerWindowOwner => getDesktopFederationRuntime();

export type AgentOwner = Port<
  "hydrateLiveThreadMessageOrigin" | "remoteTargetSupportsCapability"
  | "rendererWantsRemoteEvent" | "requestOperatorQuestionOperation"
> & Remote<
  "controlActiveTurn" | "approveGuardianDeniedAction" | "callMcpAppTool" | "cancelQueuedTurn"
  | "cancelThreadExecutionModeQueue" | "cancelThreadPrAutoDispatch"
  | "checkThreadBranchDrift" | "compactThread" | "controlThreadTurnRecovery"
  | "dismissFailedSubAgents" | "forkThread" | "interruptTurn" | "listBackends"
  | "listBackgroundTerminals" | "listThreadMcpServers" | "manageLaunchpadCreation"
  | "materializeDirectoryLaunchpad" | "moveQueuedTurn" | "previewThreadRewind"
  | "queueThreadExecutionMode" | "readMcpApp" | "readQueuedTurn" | "releaseQueuedTurn"
  | "reloadCodexMcpConfig" | "retainThreadBranchDrift" | "rewindThread"
  | "runCodexEnvironmentAction" | "sendThreadPrAutoDispatchNow"
  | "setAcpSessionRuntimeOption" | "setCodexThreadEnvironment" | "setQueuedTurnPaused"
  | "setThreadExecutionMode" | "setThreadModelSettings" | "setThreadPrAutoDispatch"
  | "startReview" | "startThread" | "startTurn" | "steerTurn" | "stopCodexEnvironmentAction"
  | "stopSubAgent" | "submitServerRequest" | "terminateBackgroundTerminal"
  | "trustCodexProject" | "undoThreadRewind" | "updateThreadExpectedBranch"
>;
export const getAgentOwner = (): AgentOwner => getDesktopFederationRuntime();

export type NotificationsOwner = Port<
  "connectedPeerTargets" | "listVisiblePeers" | "onPeerLabelsChanged"
  | "onPeerStatusChanged" | "onRemoteBackendEvent" | "peerErrorLabel"
  | "remotePeerSupportsTodoFeed" | "requestAgentNotifications"
  | "requestOperatorQuestionOperation" | "requestThreadTodoOperation"
  | "setEventSubscriptions" | "setTodoFeedWatches"
>;
export const getNotificationsOwner = (): NotificationsOwner => getDesktopFederationRuntime();

export type SetupProposalsOwner = Port<
  "connectedPeerTargets" | "onPeerLabelsChanged" | "onPeerStatusChanged"
  | "onRemoteBackendEvent" | "requestSetupProposalDecide" | "requestSetupProposalsList"
  | "setEventSubscriptions"
>;
export const getSetupProposalsOwner = (): SetupProposalsOwner => getDesktopFederationRuntime();

export type ProjectionOwner = Port<
  "remoteTargetSupportsCapability" | "describePwf3Thread" | "listVisiblePeers" | "readPwf3Collection"
> & Remote<
  "manageThreadPrWatchesV1" | "cancelScheduledThreadAction" | "stopSubAgent"
  | "terminateBackgroundTerminal" | "cancelQueuedTurn" | "readTranscriptAudio"
  | "renderTranscriptPdfCover" | "readTranscriptPdfBytes"
>;
export const getProjectionOwner = (): ProjectionOwner => getDesktopFederationRuntime();

export type FilesOwner = Port<
  "canAccessRemoteApplications" | "noteRemoteApplicationsScopeDenied" | "pullMarkdownFile" | "pushFile" | "resolveTranscriptFiles"
> & Remote<
  "applicationWorkspaceExists" | "openApplication" | "readApplications"
>;
export const getFilesOwner = (): FilesOwner => getDesktopFederationRuntime();

export type TelemetryOwner = Port<
  "readTelemetryExportStatus"
>;
export const getTelemetryOwner = (): TelemetryOwner => getDesktopFederationRuntime();

export type GatewayOwner = Port<
  "applyCloudflareGatewaySetting" | "clientEnrollment" | "cloudflareClientConnection"
  | "cloudflareSecurityProbes" | "generateInvite" | "health"
  | "importInvite" | "loopbackListenPort" | "restart" | "revokeEnrollment"
  | "refreshCloudflareTokenExpiry" | "setCloudflareSignInPending"
> & {
  readonly cloudflareGateway: Pick<DesktopFederationRuntime["cloudflareGateway"], "status" | "start" | "stop">;
};
export const getGatewayOwner = (): GatewayOwner => getDesktopFederationRuntime();

export type DirectConnectionsOwner = Port<"recheckDormer"> & {
  readonly dormerLinks: Pick<DesktopFederationRuntime["dormerLinks"], "find">;
  readonly pwrdrvrConnect: Pick<DesktopFederationRuntime["pwrdrvrConnect"],
    "cancelSignIn" | "signIn" | "signInUrl" | "signOut" | "status">;
};
export const getDirectConnectionsOwner = (): DirectConnectionsOwner => getDesktopFederationRuntime();

export type PairingOwner = Port<
  "gatewaySecurityProbes" | "generateInvite" | "health" | "importInvite"
  | "loopbackListenPort" | "probeGatewayRoutesViaConnectedPeer" | "revokeEnrollment"
  | "setPairingSessions"
>;
export const getPairingOwner = (): PairingOwner => getDesktopFederationRuntime();

export type ServicesOwner = Port<
  "leaveThreadServices" | "threadServiceAction"
>;
export const getServicesOwner = (): ServicesOwner => getDesktopFederationRuntime();

export type TerminalOwner = Port<
  "celestialIconFor" | "connectedPeerTargets" | "onRemotePtyEvent" | "peerErrorLabel"
  | "remotePty"
>;
export const getTerminalOwner = (): TerminalOwner => getDesktopFederationRuntime();

export type HandoffOwner = Port<
  "handoffInstanceThread" | "summarizeForHandoff"
>;
export const getHandoffOwner = (): HandoffOwner => getDesktopFederationRuntime();

export type AdministrationOwner = Port<
  "activity" | "canObserveRemoteLoadStatus" | "clearRendererEventSubscriptions" | "connectedPeerTargets" | "diagnostics"
  | "generateInvite" | "health" | "importInvite" | "loopbackListenPort" | "noteRemoteLoadScopeDenied"
  | "readOutpostModelProxies" | "readRemoteOutpostHostPolicy" | "readRemoteThreadPinImpact"
  | "reconcileOutpostModelProxies" | "remoteProject" | "resetActivity" | "resetEnrollment"
  | "revokePeer" | "setCelestialIcon" | "setDetailedTrafficCapture" | "setEnabledForSession"
  | "setFederationShortName" | "setPeerRole" | "setRendererEventSubscriptions"
  | "triggerOutpostUpdate" | "watchRemoteDirectorySet"
> & Remote<"getLoadStatus"> & {
  localBackend(): BackendPort< "getLoadStatus">;
};
export const getAdministrationOwner = (): AdministrationOwner => getDesktopFederationRuntime();

export type ToolsOwner = Port<
  "canObserveRemotePwrSnapStatus" | "noteRemotePwrSnapScopeDenied"
> & Remote<
  "cancelScheduledThreadAction" | "createScheduledThreadAction"
  | "describeThreadMcpConnections" | "listMcpConnections" | "listScheduledThreadActions"
  | "readPwrSnapConnectionStatus" | "readThreadMcpConnections"
  | "sendScheduledThreadActionNow" | "setThreadMcpConnections"
  | "updateScheduledThreadAction"
>;
export const getToolsOwner = (): ToolsOwner => getDesktopFederationRuntime();

export type ResearchOwner = Port<
  "requestResearchOperation"
>;
export const getResearchOwner = (): ResearchOwner => getDesktopFederationRuntime();

export type StarMapOwner = Port<
  "broadcastStarMapArrangement" | "localFederationInstanceId"
  | "publishStarMapArrangementChanged"
> & Remote<
  "starMapIntake"
>;
export const getStarMapOwner = (): StarMapOwner => getDesktopFederationRuntime();

export type IdentityOwner = Port<
  "health"
>;
export const getIdentityOwner = (): IdentityOwner => getDesktopFederationRuntime();

export type ShutdownOwner = Port<
  "connectedPeerTargets" | "connectedShutdownPeerCount" | "remoteThreadSummaries"
  | "shutdown"
>;
export const getShutdownOwner = (): ShutdownOwner => getDesktopFederationRuntime();

export type MaintenanceOwner = Port<
  "peerSubthreadsOfLocalThreads" | "ungroupRemoteChildrenOfArchivedThread"
>;
export const getMaintenanceOwner = (): MaintenanceOwner => getDesktopFederationRuntime();

export type ConnectOwner = Port<
  "connectBridge" | "connectGateway" | "connectedPeerTargets" | "directConnectGateway" | "directListenerInfo"
  | "phoneResources" | "phoneOperations" | "getDurableTurnRequest"
  | "localFederationDisplayName" | "localFederationInstanceId" | "loopbackListenPort" | "onPeerLabelsChanged"
  | "onRemoteBackendEvent" | "openPhoneLink" | "phoneOmissions" | "setEventSubscriptions" | "setPhoneIngress"
  | "submitDurableTurnRequest"
>;
export const getConnectOwner = (): ConnectOwner => getDesktopFederationRuntime();

export type ThreadToolBackend = BackendPort<
  "readForge" | "lookupArchivedThreads" | "resolveThread" | "setThreadReaction" | "readThread" | "mutateThreadParentV1" | "archiveThread"
  | "restoreThread" | "setThreadLock" | "handoffThreadWorkspace" | "setThreadSettledV1" | "renameThread"
  | "setThreadModelSettings" | "setThreadExecutionMode" | "setThreadPin" | "markThreadSeen" | "startTurn"
  | "replaceQueuedMessage" | "controlActiveTurn" | "getLoadStatus" | "getNavigationLaunchpadConfig"
  | "listBackends" | "materializeDirectoryLaunchpad" | "getNavigationSelectedDetail" | "getNavigationQueryPage"
  | "listThreads" | "searchFederatedThreads" | "mountRemoteChild"
>;

export type ThreadToolsOwner = Port<
  "assertRemoteNavigationQueryProtocol" | "canObserveRemoteLoadStatus" | "configureFederationObservability"
  | "connectedPeerTargets" | "handoffInstanceThread" | "health"
  | "localFederationInstanceId" | "mountCreatedThreadOnTurnViewers" | "noteRemoteLoadScopeDenied" | "pushFile"
  | "readFederationTelemetry" | "remoteNavigationLaunchpadConfig"
  | "remoteNavigationQueryPage" | "remoteNavigationSelectedDetail"
  | "requireThreadFileRoute" | "threadServices"
> & Remote<keyof ThreadToolBackend | "readThreadMetadata"> & {
  localBackend(): ThreadToolBackend;
  shutdown?: Pick<DesktopFederationRuntime["shutdown"], "localNotice">;
};
export const getThreadToolsOwner = (): ThreadToolsOwner => getDesktopFederationRuntime();

export function threadCommands(target: FederationTarget | undefined,
  local: () => FederationProtocolEngine): Pick<FederationProtocolEngine, "renameThread"> {
  return FederationCoordinator.select(target, {
    local, remote: peer => getDesktopFederationRuntime().remoteBackend(peer),
  });
}

export type OutpostOwner = Port<
  "health" | "localOutpostHostPolicy" | "submitDurableTurnRequest" | "getDurableTurnRequest"
  | "readOutpostModelProxies" | "importInvite" | "revokePeer" | "whenRestartSettled"
  | "generateInvite" | "factoryLocalIdentity"
>;
