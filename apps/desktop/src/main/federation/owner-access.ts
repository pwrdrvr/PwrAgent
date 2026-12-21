import {
  getDesktopFederationRuntime,
  getExistingDesktopFederationRuntime,
  type DesktopFederationRuntime,
} from "./federation-runtime";
import type { FederationRemoteBackendClient } from "./federation-backend-bridge";
import { FederationCoordinator, type FederationProtocolEngine } from "./federation-coordinator";
import type { FederationRemoteTarget, FederationTarget } from "@pwragent/shared/contracts/federation";

export { federationEventClassForMethod, setFederationMessagingPlatformStatusReader } from "./federation-runtime";

// Structural ports preserve optional startup and runtime replacement. No proxy,
// method copying or per-request allocation. Protocol controls stay in the adapter.
export type RemoteOwner = Omit<FederationRemoteBackendClient,
  "protocolEngine" | "dispatchDesktop" | "readDesktop" | "desktopReceipt">;
type Port<K extends Exclude<keyof DesktopFederationRuntime, "remoteBackend">> = Pick<DesktopFederationRuntime, K>;
type Remote<K extends keyof RemoteOwner = keyof RemoteOwner> = {
  remoteBackend(target: FederationRemoteTarget): Pick<RemoteOwner, K>;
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
> & Remote;
export const getThreadOwner = (): ThreadOwner => getDesktopFederationRuntime();
export const existingThreadOwner = (): ThreadOwner | undefined => getExistingDesktopFederationRuntime();

export type GitOwner = Port<
  "connectedPeerTargets" | "remoteTargetSupportsCapability"
> & Remote;
export const getGitOwner = (): GitOwner => getDesktopFederationRuntime();

export type FactoryOwnerPort = Port<
  "factoryExecutorHost" | "factoryLocalIdentity" | "getDurableTurnRequest"
  | "knownLocalInstanceId" | "localBackend" | "localFederationInstanceId"
  | "onRemoteBackendEvent" | "submitDurableTurnRequest"
> & Remote;
export const getFactoryOwner = (): FactoryOwnerPort => getDesktopFederationRuntime();
export const existingFactoryOwner = (): FactoryOwnerPort | undefined => getExistingDesktopFederationRuntime();

export type MessagingOwner = Port<
  "consumeMessagingFile" | "knownLocalInstanceId" | "localFederationInstanceId"
  | "receiverPermissions" | "requestMessagingAttachments" | "requestMessagingDestination"
> & Remote & import("../messaging/desktop-backend-bridge").DesktopMessagingFederationBridge;
export const getMessagingOwner = (): MessagingOwner => getDesktopFederationRuntime();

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

export type ProjectionOwner = Port<
  "remoteTargetSupportsCapability" | "describePwf3Thread" | "listVisiblePeers" | "readPwf3Collection"
> & Remote;
export const getProjectionOwner = (): ProjectionOwner => getDesktopFederationRuntime();

export type FilesOwner = Port<
  "pullMarkdownFile" | "pushFile" | "resolveTranscriptFiles"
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
  | "setCloudflareSignInPending"
> & {
  readonly cloudflareGateway: Pick<DesktopFederationRuntime["cloudflareGateway"], "status" | "start" | "stop">;
};
export const getGatewayOwner = (): GatewayOwner => getDesktopFederationRuntime();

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
  "activity" | "clearRendererEventSubscriptions" | "connectedPeerTargets" | "diagnostics"
  | "generateInvite" | "health" | "importInvite" | "localBackend" | "loopbackListenPort"
  | "readOutpostModelProxies" | "readRemoteOutpostHostPolicy" | "readRemoteThreadPinImpact"
  | "reconcileOutpostModelProxies" | "remoteProject" | "resetActivity" | "resetEnrollment"
  | "revokePeer" | "setCelestialIcon" | "setDetailedTrafficCapture" | "setEnabledForSession"
  | "setFederationShortName" | "setPeerRole" | "setRendererEventSubscriptions"
  | "triggerOutpostUpdate" | "watchRemoteDirectorySet"
> & Remote<
  "getLoadStatus"
>;
export const getAdministrationOwner = (): AdministrationOwner => getDesktopFederationRuntime();

export type ToolsOwner = Remote<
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
  "connectBridge" | "connectGateway" | "getDurableTurnRequest"
  | "localFederationDisplayName" | "localFederationInstanceId" | "onPeerLabelsChanged"
  | "onRemoteBackendEvent" | "setEventSubscriptions" | "submitDurableTurnRequest"
>;
export const getConnectOwner = (): ConnectOwner => getDesktopFederationRuntime();

export type ThreadToolsOwner = Port<
  "assertRemoteNavigationQueryProtocol" | "configureFederationObservability"
  | "connectedPeerTargets" | "handoffInstanceThread" | "health" | "localBackend"
  | "localFederationInstanceId" | "mountCreatedThreadOnTurnViewers" | "pushFile"
  | "readFederationTelemetry" | "remoteNavigationLaunchpadConfig"
  | "remoteNavigationQueryPage" | "remoteNavigationSelectedDetail"
  | "requireThreadFileRoute" | "threadServices"
> & Remote;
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
