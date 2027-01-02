import { PWF3_VISUALIZATION_SNAPSHOT_VERSION } from "@pwragent/shared/contracts/pwf3";
import { OWNER_INTEREST_VERSIONS, type OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { isDeepStrictEqual } from "node:util";
import { OwnerDirectory, type DirectoryRow, type DirectorySink } from "@pwragent/owner-core/owner-directory";
import { findReflectionWitness, nativeRouteRevision, preferRoute, reflects, relayWeight, routeRank, type RouteRank } from "./pwf3-route-rank";
import { directorySummary, factoryPeerCapabilities } from "./pwf3-directory";
import { LegacyDirectoryReceivers, type LegacyPeer, directoryDelta, directoryPage as FEDERATION_PEER_DIRECTORY_PAGE_METHOD } from "./legacy-directory";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import type { LinkOpen } from "@pwragent/shared/contracts/pwf3-registry";
import { TranscriptDelivery } from "./transcript-delivery";
import { FederationCoordinator, type OwnerEngineProvider } from "./federation-coordinator";
import { LegacyV2Engine } from "./legacy-thread-engine";
import { NAVIGATION_EVENT_METHODS, navigationInvalidationForLocalEvent } from "./navigation-invalidation";
import { Pwf3Engine } from "./pwf3-thread-engine";
import { NativePendingRequests } from "./native-pending-requests";
import { starMapEntryEvents, starMapWireEntries } from "./pwf3-star-map-feed";
import { subAgentActivityNotice } from "./pwf3-sub-agent-activity-feed";
import { threadListNotice, threadListRefreshNotice } from "./pwf3-thread-list-feed";
import { admittedDetails, admittedQueues, detailReadKey, queueReadKey } from "../app-server/detail-admission";
import { NAVIGATION_REMOTE_OWNER_MAX_BYTES } from "@pwragent/shared/navigation-remote-owner";
import { localDetailContext, localEngine, localSidebarContext, ownerCapabilities } from "../app-server/owner-capabilities";
import { dispatchReviewedTodoStart } from "./pwf3-todo-start";
import { getThreadReviewService } from "../thread-reviews/thread-review-runtime";
import { getThreadTodoService } from "../thread-todos/thread-todo-runtime";
import type { RunThreadTodoActionRequest } from "@pwragent/shared/contracts/thread-todos";
import { THREAD_FILE_MIME } from "../app-server/thread-file-delivery";
import type { DescribeRequest } from "../../shared/pwf3-navigation";
import { dial as dialPwf3, Pwf3CarrierUnavailableError } from "@pwragent/federation/pwf3-transport/client-dialer";
import type { Session as Pwf3Session } from "@pwragent/federation/pwf3-transport/session";
import { PWF3_VERSION, Pwf3ProfileId, Pwf3PeerRole, Pwf3CoreFeature, Pwf3GrantScope, WireErrorCode, wireRetryable, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import type {
  ConfigureFederationObservabilityResult,
  ConfigureFederationObservabilityToolArgs,
  GetFederationTelemetryResult,
  GetFederationTelemetryToolArgs,
} from "@pwragent/shared/contracts/federation-tools";
import type { TelemetryExportStatusRequest } from "@pwragent/shared/otlp-export";
import { formatPwf3CoreFeatures, Pwf3LiveSessions, sessionPath } from "./pwf3-live-sessions";
import { Pwf3ObservabilityHub, pwf3WireErrorName } from "./pwf3-observability";
import { countHistory } from "./pwf3-telemetry";
import { phoneRelayGrant } from "./connect-phone-grants";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { bindDesktopEngine, desktopGatewayGrants, DesktopRemoteBackend, DesktopThreadServices, type DesktopNativeClient } from "./pwf3-desktop-engine";
import { omitUndefinedFields } from "./pwf3-desktop-domain-adapter";
import { Pwf3ViewerObservationGate } from "./pwf3-viewer-observation-gate";
import {
  createNativeServiceRpc, declareNativeThreadService, listNativeThreadServices, NativeEventSubscriptionManager,
  listNativeThreadServers, stopNativeThreadServer,
  removeNativeThreadService, requestNativeAgentNotifications, requestNativeMessagingDestination,
  requestNativeMessagingOriginals, requestNativeOperatorQuestionOperation, requestNativeOutpostHostPolicy,
  requestNativeOutpostModels, requestNativeOutpostUpdate,
  requestNativeResearchOperation, requestNativeResolveTranscriptFiles, requestNativeResourceCheckout,
  requestNativeSetupProposalDecide, requestNativeSetupProposalsList,
  requestNativeThreadTodoOperation,
} from "./pwf3-desktop-remote-services";
import { migrationMethod, migrationProof, restoreGatewayMigration, verifyMigration, type GatewayMigration } from "./pwf3-migration";
import { gatewayPin, pairingAuthorities, ProductionPolicy, trustedPeerPin } from "./pwf3-production-policy";
import { resolveActiveProfileName, resolveActiveProfilePath } from "../profile";
import { prepareCarrier, type CarrierConfig } from "./pwf3-carrier-host";
import { observeQuicUpgrade, Pwf3QuicUpgrader } from "./pwf3-quic-upgrade";
import { openRelay, RelayError, type RelayLink } from "@pwragent/federation/pwf3-transport/shared-relay";
import { ConnectError } from "@pwragent/federation/pwr-connect/errors";
import { identityKeyOf } from "@pwragent/federation/pwr-connect/key";
import { DormerLinkFinder } from "./dormer-link";
import { PWRDRVR_CONNECT_ENDPOINT, PWRDRVR_CONNECT_ORIGIN, PwrDrvrConnect, type PhoneIngress } from "./pwrdrvr-connect";
import { readRetainedTranscriptAudio } from "../app-server/transcript-audio";
import { parseTranscriptImageUrl } from "@pwragent/shared/transcript-image-sources";
import { deliverFileChangeDeltaParts } from "@pwragent/shared/file-change-delta-parts";
import { TranscriptSubscribers } from "./transcript-subscribers";
import { isStreamingDeltaMethod, StreamingDeltaCoalescer } from "../app-server/streaming-delta-coalescer";
import type { FactoryCpuRequest, FactoryCpuStatus } from "@pwragent/owner-core/resource-checkout-authority";
import type {
  FactoryControlThreadContinuationRequest,
  FactoryControlThreadContinuationResult,
} from "@pwragent/shared/factory-continuation";
import type {
  FactoryPeerProjectsRequest,
  FactoryPeerProjectsResponse,
  FactoryPeerPrStatesRequest,
  FactoryPeerPrStatesResponse,
} from "@pwragent/shared/factory-projection";
import type {
  FactoryPeerPoliciesRequest,
  FactoryPeerPoliciesResponse,
  FactorySetPeerAutopilotModeRequest,
  FactorySetPeerAutopilotModeResponse,
  FactorySyncRefineryAssignmentRequest,
  FactorySyncRefineryAssignmentResponse,
} from "@pwragent/shared/factory-refinery";
import type {
  FactoryPeerConfigureRequest,
  FactoryPeerConfigureResponse,
  FactoryPeerStatusRequest,
  FactoryPeerStatusResponse,
} from "@pwragent/shared/factory-fleet";
import type {
  FactoryPeerDispatchRequest,
  FactoryPeerDispatchResponse,
} from "@pwragent/shared/factory-dispatch";
import type {
  FactoryAdvanceLocalStepRequestPayload,
  FactoryAdvanceLocalStepResultPayload,
  FactoryOpenLocalPrRequestPayload,
  FactoryOpenLocalPrResultPayload,
  FactoryPeerLocalItemsRequest,
  FactoryPeerLocalItemsResponse,
} from "@pwragent/shared/factory-workflow";
import { CHECKOUT_FEDERATION_METHOD } from "../resource-checkouts/resource-checkout-service";
import { recorder as appRecorder, type QueueMode } from "@pwragent/shared/app-observability";
import { FACTORY_CPU_FEDERATION_METHOD, registerFactoryCpuFederationHandler } from "../resource-checkouts/factory-cpu-federation";
import type { AgentMemoryRequest, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import { FederationRoleDeniedError } from "@pwragent/federation/federation-router";
import { REMOTE_PROJECT_MANAGEMENT_CAPABILITY, type RemoteProjectRequest, type RemoteProjectResult } from "@pwragent/shared/contracts/remote-projects";
import type { RemoteProjectService } from "./remote-project-service";
import { appendFederationRefusalAudit } from "@pwragent/federation/federation-refusal-audit";
import { containedFederationNotificationAllowed } from "@pwragent/federation/federation-backend-methods";
import { FEDERATION_MEMBER_ROLE_DECLARE_METHOD, FEDERATION_PEER_ROLE_METHOD, FEDERATION_PEER_ROLE_CHANGED_METHOD, FEDERATION_PROBE_ROUTE_METHOD } from "@pwragent/federation/federation-backend-methods";
import {
  resolveFederatedCallerOrigin,
} from "@pwragent/shared/provider-automation-policy";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import {
  HOST_BUILD_IDENTITY_CAPABILITY,
  OUTPOST_HOST_POLICY_CAPABILITY,
  OUTPOST_HOST_POLICY_METHOD,
  OUTPOST_SELF_UPDATE_CAPABILITY,
  OUTPOST_SELF_UPDATE_METHOD,
  PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY,
  sanitizeFederationHostInfo,
  type FederationPeerRole,
  type ReadOutpostHostPolicyResponse,
  type TriggerOutpostUpdateRequest,
  type TriggerOutpostUpdateResponse,
} from "@pwragent/shared/contracts/federation";
import { decodeOutpostHostPolicy, OUTPOST_HOST_POLICY_METHOD_CAPABILITIES, projectOutpostHostPolicy,
  registerOutpostHostPolicyHandler } from "./outpost-host-policy";
import {
  expandOutpostProxyGrants,
  OutpostModelProxyManager,
  type OutpostModelProxyPeerCheck,
} from "./outpost-model-proxy-manager";
import { OUTPOST_SYNC_CAPABILITY, OUTPOST_SYNC_METHOD, OutpostModelSync, registerOutpostModelSync,
  type ProxyDeclaration } from "./outpost-model-sync";
import {
  describeTriggerOutpostUpdateFailure,
  normalizeTriggerOutpostUpdateReply,
  registerOutpostSelfUpdate,
} from "./outpost-self-update";
import {
  isStrictOutpostSemver,
  isValidOutpostUpdateTargetVersion,
  type OutpostModelProxyProvisioningReason,
  type OutpostModelProxyRuntimeSnapshot,
} from "@pwragent/shared/outpost-model-proxy";
import { applicationHost as app, getOptionalOwnerHostServices, getOwnerHostServices, type RendererEventSink } from "../owner-host";
import { isE2eMemorySecretStorageEnabled } from "../settings/desktop-secret-store";
import type { TerminalOutputSource } from "../terminal/terminal-output-reader";
import { installOwnerEgressPolicy } from "./owner-egress-policy";
import {
  clearGatewayAssignedMemberRole,
  configuredMemberRole,
  localMemberContainment,
  localMemberRole,
  recordGatewayAssignedMemberRole,
} from "../member-containment";
import {
  invalidatePeerActiveDependencies,
  readFederationThreadDependenciesRequest,
  readFederationThreadDependencyProvenance,
} from "../app-server/thread-dependencies-federation";
import { pushResumableBlob, type ResumableBlobTransport } from "@pwragent/federation/federation-blob-sender";
import { CloudflareAccessJwtVerifier } from "@pwragent/federation/cloudflare-access-jwt";
import type { CloudflareOriginProbes } from "@pwragent/federation/cloudflare-origin-probes";
import type { FederationPairingSessions } from "@pwragent/federation/federation-pairing";
import {
  executePeerRouteProbeRequest,
  type PeerRouteProbeResponse,
  type PeerRouteProbeTargetResult,
} from "./federation-pairing-service";
import { detachOwnedThreadDirectory } from "../app-server/thread-directory-detach";
import type { ThreadTodoFeedDelta, ThreadTodosChangedEvent } from "@pwragent/shared/contracts/thread-todos";
import { FEDERATION_OPERATOR_QUESTION_CAPABILITIES, FEDERATION_OPERATOR_QUESTION_METHODS,
  registerFederationOperatorQuestionHandlers, type OperatorQuestionOperation,
  type OperatorQuestionOperationRequest, type OperatorQuestionOperationResponse } from "./federation-operator-questions";
import { localOperatorQuestionOperations } from "../operator-requests/operator-request-runtime";
import { listLocalThreadEnvironments, localThreadTodoOperations } from "../thread-todos/thread-todo-operations";
import { localResearchOperations } from "../research/research-operations";
import { manageLocalAgentNotifications } from "../scheduled-actions/agent-notification-operations";
import {
  FEDERATION_AGENT_NOTIFICATION_CAPABILITIES,
  FEDERATION_AGENT_NOTIFICATION_METHODS,
  registerFederationAgentNotificationHandlers,
} from "./federation-agent-notifications";
import {
  additionalFederationSetupProposalCapabilities,
  FEDERATION_SETUP_PROPOSAL_CAPABILITIES,
  FEDERATION_SETUP_PROPOSAL_METHODS,
  registerFederationSetupProposalHandlers,
} from "./federation-setup-proposals";
import type {
  SetupProposalDecideResponse,
  SetupProposalDecision,
  SetupProposalListResponse,
} from "@pwragent/shared/setup-proposal";
import { desktopThreadPullRequestMergeDeps } from "../pr-status/desktop-thread-pull-request-merge";
import {
  mergeThreadPullRequest,
  readThreadPullRequestMerge,
  readThreadPullRequestMergeThread,
} from "../pr-status/thread-pull-request-merge";
import { mergeThreadPullRequestForPeer } from "../pr-status/thread-pull-request-merge-federation";
import { serveThreadGitActionsForPeer } from "../app-server/thread-git-actions-federation";
import { FEDERATION_THREAD_TODO_CAPABILITIES, FEDERATION_THREAD_TODO_METHODS, registerFederationThreadTodoHandlers,
  type ThreadTodoOperation, type ThreadTodoOperationRequest, type ThreadTodoOperationResponse } from "./federation-thread-todos";
import {
  FEDERATION_RESEARCH_CAPABILITIES,
  FEDERATION_RESEARCH_METHODS,
  LONG_RUNNING_FEDERATION_RESEARCH_OPERATIONS,
  registerFederationResearchHandlers,
  type ResearchOperation,
  type ResearchOperationRequest,
  type ResearchOperationResponse,
} from "./federation-research";
import { createTerminalHistoryStore } from "../terminal/terminal-history";
import type {
  ServiceForward,
  ServiceThread,
  ServiceUiRequest,
  ServiceUiResponse,
  ThreadServer,
  ThreadService,
} from "@pwragent/shared/contracts/federation-services";
import {
  FEDERATION_SERVICE_METHODS,
  FEDERATION_SERVICE_CAPABILITY,
  FEDERATION_SERVICE_V2_CAPABILITY,
} from "@pwragent/shared/contracts/federation-services";
import { FederationServices, registerFederationServices, SERVICE_METHOD_CAPABILITIES, ServiceLinkRefusal, serviceThread } from "./federation-services";
import {
  forwardedLinkUrl, parseServiceLink, SERVICE_MIN_PORT, serviceForLink, threadNamesLoopbackPort, type ServiceLink,
} from "./federation-service-links";
import { FederationServiceForwarder } from "./federation-service-forwarder";
import { ThreadServers, THREAD_SERVER_SCAN_MS } from "./thread-servers";
import type { PhoneLinkTarget } from "./connect-links";
import { SERVICE_LEASE_MS } from "./federation-service-socket";
import { serviceDataEnvelope } from "./federation-service-stream";
import { resolveDefaultCodexHome } from "@pwrdrvr/codex-discovery";
import { isThreadVisualizationOutput } from "../visualization-outputs";
import { previewSelector, pullDesktopMarkdown, FederationFilePullReader, FILE_PULL_MARKDOWN_METHOD, FILE_RESOLVE_TRANSCRIPT_METHOD, readFederatedAcpSkills, resolveFilePullThread } from "./federation-file-pull";
import type {
  HandoffInstanceThreadRequest,
  HandoffInstanceThreadResult,
  ThreadHandoffContinuationChoice,
  ThreadHandoffSummarizeState,
} from "@pwragent/shared/contracts/thread-instance-handoff";
import { resolveActiveProfileDir } from "../profile";
import { ThreadInstanceHandoffService, THREAD_HANDOFF_METHODS, type ImportInstanceThreadRequest, type ThreadHandoffSendOptions, type ThreadHandoffSummary } from "./thread-instance-handoff-service";
import type { ContinuationHandoffBackend } from "@pwragent/federation/thread-instance-handoff-service";
import { createContinuationHandoffBackend } from "./thread-continuation-handoff-backend";
import { threadHistoryDigest } from "@pwragent/federation/thread-handoff-package";
import { FEDERATION_MESSAGING_DESTINATION_METHOD, handleFederationMessagingDestination,
  type FederationMessagingDestinationOperation, type FederationMessagingDestinationResult } from "./federation-messaging-tools";
import { FederationMessagingAttachmentExports, MESSAGING_ORIGINALS_CAPABILITY, MESSAGING_ORIGINALS_METHOD } from "./federation-messaging-attachments";
import type {
  PwrAgentMessagingRequest,
  PwrAgentMessagingResponse,
} from "@pwragent/shared/contracts/messaging-tools";
import {
  FederationFilePushReceiver,
  FederationFilePushReceipts,
  FILE_PUSH_MAX_BYTES,
  FILE_PUSH_METHODS,
  type FilePushResult,
  FILE_PUSH_METHOD_CAPABILITIES,
  registerFilePushHandlers,
  pushFederationFile,
  type PushFederationFileOptions,
} from "./federation-file-push";
import { summarizeThreadAgentChange } from "@pwragent/shared/navigation-state";
import { revision as nativeRevision } from "./pwf3-desktop-domain-adapter";
import { FederationShutdown } from "./federation-shutdown";
import {
  FEDERATION_HEALTH_CHANGED_METHOD,
  FEDERATION_SHUTDOWN_CHANGED_METHOD,
} from "@pwragent/shared/contracts/federation";
import { NAVIGATION_DIRECTORY_SET_CHANGED_METHOD } from "@pwragent/shared/navigation-query-events";
import { THREAD_TODO_FEED_ACKNOWLEDGED_METHOD } from "@pwragent/shared/thread-todo-feed";
import { mcpConnectionsForPeer } from "@pwragent/shared/contracts/mcp-connections";
import { projectThreadDisplayEvent } from "../app-server/thread-display-events";
import { federationTrafficCaptureUntil, setFederationTrafficCapture, saveFederationTrafficHistory } from "./federation-traffic-capture";
import type { CloudflareClientConnection, ConnectOmission } from "@pwragent/shared/contracts/federation-cloudflare";
import type { NavigationAttentionViewReleaseRequest } from "@pwragent/shared/contracts/navigation";
import { cloudflareConnector } from "./cloudflare-connector";
import { connectOwnerPort } from "./connect-owner";
import { CloudflareGateway } from "./cloudflare-gateway";
import { CloudflareTokenExpiryWatch } from "./cloudflare-token-expiry";
import {
  CloudflareAccessVerificationTargetCache,
  loadCloudflareSetup,
  loadPwrDrvrConnectAccount,
  savePwrDrvrConnectAccount,
} from "./cloudflare-setup-storage";
import { getCloudflareAccessSignIn } from "./cloudflare-access-sign-in";
import { CloudflareAccessRefusedError, CloudflareSignInRequiredError } from "./cloudflare-access-oauth";
import type {
  MarkNavigationDirectorySeenRequest,
  MarkNavigationDirectorySeenResponse,
} from "@pwragent/shared/contracts/navigation";
import type {
  RemoveNavigationDirectoryRequest,
  RemoveNavigationDirectoryResponse,
} from "@pwragent/shared/contracts/navigation";
import { markLocalNavigationDirectorySeen, removeLocalNavigationDirectory } from "../app-server/navigation-directory-actions";
import { loadViewerNavigationPins } from "../app-server/navigation-viewer-pins";
import {
  isPeerChildOfLocalThread,
  peerSubthreadChildren,
  type PeerChildSource,
  updateLocalSubthreadOrder,
} from "../app-server/subthread-order-actions";
import type { ReadQueuedTurnRequest, ReadQueuedTurnResponse } from "@pwragent/shared/contracts/agent";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Socket } from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import type {
  ReadFederationActivityRequest,
  ReadFederationActivityResponse,
  FederationCapability,
  FederationConnectionState,
  FederationDiagnosticEvent,
  FederationEndpointStatus,
  FederationEventClass,
  FederationEventSubscription,
  FederationThreadSelection,
  FederationHealthStatus,
  FederationHostInfo,
  FederationInstanceId,
  FederationInstanceRole,
  FederationLoadStatus,
  FederationNotificationEnvelope,
  FederationServiceDataEnvelope,
  FederationPeerSummary,
  FederationPinDisposition,
  FederationProtocolEnvelope,
  FederationSessionId,
  ReadFederationPinImpactRequest,
  ReadFederationPinImpactResponse,
  ResetFederationEnrollmentRequest,
} from "@pwragent/shared/contracts/federation";
import type {
  InspectTokenMiserOutputRequest,
  InspectTokenMiserOutputResponse,
  AnalyzeThreadToolHistoryRequest,
  AnalyzeThreadToolHistoryResponse,
} from "@pwragent/shared/contracts/tool-output-incidents";
import type {
  AgentEvent,
  CancelQueuedTurnResponse,
  ReleaseQueuedTurnResponse,
  CodexEnvironmentSetupProgressEvent,
  ForkThreadResponse,
  MaterializeDirectoryLaunchpadResponse,
  ListModelSettingsRecentsRequest,
  ListModelSettingsRecentsResponse,
  ListRecentFileReferencesResponse,
  SetCodexThreadEnvironmentResponse,
  StartThreadResponse,
  SteerTurnResponse,
} from "@pwragent/shared/contracts/agent";
import type {
  ArchiveSubthreadPromotion,
  AttachDirectoryToThreadResponse,
  DetachDirectoryFromThreadRequest,
  DetachDirectoryFromThreadResponse,
  MarkThreadSeenResponse,
  RefreshOwnedThreadGitWorkingStateRequest,
  RefreshThreadGitWorkingStateResponse,
  RefreshThreadPullRequestsResponse,
  SetThreadAgentRequest,
  SetThreadAgentResponse,
} from "@pwragent/shared/contracts/navigation";
import type {
  AppServerListSkillsResponse,
  AppServerListThreadsResponse,
  AppServerReadThreadResponse,
  AppServerThreadSummary,
  RenameThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CreateScheduledThreadActionRequest,
  ListScheduledThreadActionsRequest,
  ListScheduledThreadActionsResponse,
  ManageAgentNotificationsRequest,
  ManageAgentNotificationsResponse,
  ScheduledThreadActionIdRequest,
  ScheduledThreadActionMutationResponse,
  SteerFallbackInputSource,
  UpdateScheduledThreadActionRequest,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { TodoUnavailableInstance } from "@pwragent/shared/contracts/thread-todos";
import type { MessagingPlatformStatus } from "@pwragent/shared/contracts/messaging";
import type {
  FederationRevokeThreadMessagingBindingRequestV1,
  FederationRevokeThreadMessagingBindingResultV1,
} from "@pwragent/shared/contracts/messaging-binding-revoke";
import type { PwrSnapConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { OpenDesktopApplicationResponse } from "@pwragent/shared/contracts/settings";
import {
  FEDERATION_CAPABILITIES,
  FEDERATION_INVITE_VERSION,
  FEDERATION_PROTOCOL_VERSION,
  buildFederatedThreadRef,
  federatedThreadIdentityKey,
  federationEndpointAcceptsCloudflareCredentials,
  isFederationGatewayEndpointUrl,
  isFederationInstanceId,
  isFederationEventClass,
  formatFederationPeerDisplayLabel,
  formatFederationPeerShortDisplayLabel,
  formatFederationPeerTargetLabels,
  isRemoteFederationTarget,
  type FederationRemoteTarget,
  type FederationTarget,
} from "@pwragent/shared/contracts/federation";
import {
  navigationInvalidationMayChangeMembership,
  navigationQueryEventRequiresRefresh,
} from "@pwragent/shared/navigation-query-events";
import {
  MAX_CELESTIAL_ASSIGNMENTS,
  isCelestialIconAssignment,
  isCelestialIconId,
  mergeCelestialIconAssignments,
  pickCelestialIcon,
  type CelestialIconAssignment,
  type CelestialIconId,
  type SetCelestialIconRequest,
  type SetCelestialIconResponse,
} from "@pwragent/shared/contracts/celestial";
import { buildPrependPinRank } from "@pwragent/shared/thread-pins";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import {
  type NavigationRemoteOwner,
  buildThreadIdentityKey,
  encodeLegacyThreadIdentityKey,
  isAppServerBackendKind,
  type AttachDirectoryToThreadRequest,
  type GetNavigationSnapshotRequest,
  type GetWorktreeUnpublishedCommitDiffRequest,
  type GetWorktreeUnpublishedCommitDiffResponse,
  type ListWorktreeUnpublishedCommitsRequest,
  type ListWorktreeUnpublishedCommitsResponse,
  type MarkThreadSeenRequest,
  type SetThreadPinRequest,
  type SetThreadPinResponse,
  type SetThreadReactionRequest,
  type SetThreadLockRequest,
  type SetThreadCheckoutHibernationRequest,
  type SetThreadCheckoutHibernationResponse,
  type SetThreadLockResponse,
  type SetThreadReactionResponse,
  type DetachThreadPullRequestRequest,
  type DetachThreadPullRequestResponse,
  type ReorderThreadPinsRequest,
  type ReorderThreadPinsResponse,
  type NavigationQueryPage,
  type FederationNavigationPageRequest,
  type FederationNavigationPageResult,
  type NavigationQueryRequest,
  type NavigationQueueProjection,
  type NavigationQueueProjectionRequest,
  type NavigationLaunchpadConfigRequest,
  type NavigationLaunchpadConfigResponse,
  type NavigationSelectedDetailRequest,
  type NavigationSelectedDetailResponse,
  type NavigationSnapshot,
  type NavigationSnapshotTransportResponse,
  type NavigationThreadSummary,
  type SetThreadParentRequest,
  type SetSubthreadsCollapsedRequest,
  type SetSubthreadsCollapsedResponse,
  type UpdateSubthreadOrderRequest,
  type UpdateSubthreadOrderResponse,
} from "@pwragent/shared/contracts/navigation";
import { sortSubthreadSummaries } from "@pwragent/shared/subthreads";
import {
  isStarMapArrangementEntry,
  type StarMapArrangementEntry,
  type StarMapIntakeRequest,
  type StarMapIntakeResponse,
} from "@pwragent/shared/contracts/star-map";
import { resolveThreadTerminalCwd } from "@pwragent/shared/thread-terminal";
import {
  type ReadMarkdownFileRequest,
  type ReadMarkdownFileResponse,
  type ResolveTranscriptFilesRequest,
  type ResolveTranscriptFilesResponse,
  type DesktopApplicationsSnapshot,
  DESKTOP_FEDERATION_PROTOCOL_MODE_DEFAULT,
  type DesktopFederationMode,
  type OpenDesktopApplicationRequest,
} from "@pwragent/shared/contracts/settings";
import {
  type AppServerListSkillsRequest,
  type AppServerBackendKind,
  type RenameThreadRequest,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  type CancelQueuedTurnRequest,
  type ReleaseQueuedTurnRequest,
  type ControlThreadTurnRecoveryRequest,
  type ControlThreadTurnRecoveryResponse,
  type ForkThreadRequest,
  type EnsureDirectoryLaunchpadRequest,
  type MaterializeDirectoryLaunchpadRequest,
  type MaterializeDirectoryLaunchpadOptions,
  type ContinueThreadEnvironmentStartupRequest,
  type ContinueThreadEnvironmentStartupResponse,
  type CancelThreadPrAutoDispatchRequest,
  type CancelThreadPrAutoDispatchResponse,
  type SendThreadPrAutoDispatchNowRequest,
  type SendThreadPrAutoDispatchNowResponse,
  type RecordModelSettingsRecentRequest,
  type RecordRecentFileReferencesRequest,
  type ResolveActiveTurnRequest,
  type ResolveActiveTurnResponse,
  type SetCodexThreadEnvironmentRequest,
  type StartThreadRequest,
  type SteerTurnRequest,
  type StartTurnResponse,
} from "@pwragent/shared/contracts/agent";
import {
  type ListMcpConnectionsResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import {
  type SetFederationShortNameRequest,
  type SetFederationShortNameResponse,
  type FederationInstanceShortName,
} from "@pwragent/shared/contracts/federation-short-names";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { markLocalThreadSeen } from "../app-server/mark-local-thread-seen";
import { threadArchiveRefusalText } from "@pwragent/shared/contracts/thread-settle";
import { archiveLocalThreadUnlessBusy } from "../app-server/thread-archive-refusal";
import {
  afterLocalThreadParentChanged,
  setLocalThreadSettled,
  settleLocalDirectoryUnpinned,
} from "../app-server/thread-settle-service";
import { setLocalThreadSnooze } from "../app-server/thread-snooze-service";
import { undoLocalThreadPlacement } from "../app-server/thread-placement-undo";
import { setLocalDirectoryPin, reorderLocalDirectoryPins } from "../app-server/local-directory-pins";
import { linkedDirectoryForRegistration, registerDirectoryFromDisk } from "../app-server/directory-registration-service";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { threadFamilyPricingForPeer } from "../app-server/thread-family-pricing";
import { createLocalThreadFamilyPricingReader } from "../app-server/thread-family-pricing-source";
import { createScratchProjectDirectory, resolveScratchProjectsRoots } from "../app-server/scratch-projects";
import { dispatchStarMapIntake } from "../app-server/star-map-intake";
import { spawnTerminalPty } from "../terminal/integrated-terminal-service";
import { registerWorktreeTerminalOwner } from "../terminal/worktree-terminals";
import {
  observeFederatedCompletedItemRendererImageParts,
  readTranscriptImageProtocolRequest,
  rewriteFederatedTranscriptImageUrlForRenderer,
  rewriteFederatedTranscriptImageUrlsForRenderer,
  sanitizeFederatedNotificationImageContent,
  sanitizeFederatedRendererImageParts,
  toFederatedTranscriptImageProtocolUrl,
} from "../transcript-images";
import {
  readRetainedTranscriptPdfChunk,
  renderRetainedTranscriptPdfCover,
} from "../pdf/transcript-pdf-cover";
import {
  readThreadForPeer,
  readTurnAssistantReplyForPeer,
} from "./federation-owner-thread-reads";
import { getMainLogger } from "../log";
import {
  applicationWorkspaceExists,
  openDesktopApplication,
} from "../settings/application-discovery";
import { getMcpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { isAppStateInitialized } from "../storage/desktop-runtime-storage";
import { desktopFederationState, createFederationStorage, createDurableTurnRequestStorage, type FederationStorage } from "../storage/desktop-federation-storage";
import { DurableTurnRequestService, DurableTurnRequestError } from "@pwragent/owner-core/durable-turn-request-service";
import { bindOwnerTurnInbox, startOwnerTurn } from "./owner-turn-inbox";
import { durableFederationCallerScope } from "./federation-backend-bridge";
import type { TurnInputSource } from "@pwragent/owner-core/turn-input-source";
import {
  TurnInputViewers,
  mountCreatedThreadOnTurnViewers,
  type CreatedThreadPublication,
  type CreatedThread,
} from "./turn-input-viewers";
import { FACTORY_BUILDER_ISOLATION } from "@pwragent/shared/contracts/durable-turn-requests";
import type {
  SubmitDurableTurnRequest,
  GetDurableTurnRequest,
  DurableTurnReceipt,
  SubmitDurableSteerRequest,
  DurableSteerReceipt,
} from "@pwragent/shared/contracts/durable-turn-requests";
import {
  getExistingRuntimeFederationLeaseCoordinator,
  getRuntimeFederationLeaseCoordinator,
} from "../runtime-federation-lease";
import {
  listModelSettingsRecents,
  recordModelSettingsRecent,
} from "../storage/desktop-recents-service";
import {
  listRecentFileReferencePaths,
  recordRecentFileReferencePaths,
} from "../storage/desktop-recents-service";
import { DesktopMessagingBackendBridge } from "../messaging/desktop-backend-bridge";
import { getDesktopNavigationQueryStore, NavigationQueryError } from "../app-server/navigation-query-store";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import {
  awaitStartupProviderCoverage,
  getNavigationDirectorySetAnnouncer,
  isArchivePlanningQuery,
  loadLocalNavigationQueryIndex,
  loadLocalNavigationDisplayIndex,
  loadSidebarNavigationQueryIndex,
  isSidebarDisplayQuery,
  nonLiveNavigationSummaryRevision,
  navigationPullRequestProjection,
  isExplicitSettledPrRequest,
  navigationQueryShowsStacks,
  subscribedThreadsMayReferencePullRequest,
} from "../app-server/navigation-query-source";
import { resolveNavigationWorktreeProjects } from "../app-server/navigation-worktree-projects";
import { getDesktopNavigationDetailService } from "../app-server/navigation-detail-service";
import {
  REPLACEMENT_MAX_BYTES,
  REPLACEMENT_MAX_PAGES,
  type FederationReplacementPage,
} from "./federation-replacement-pages";
import { FederationMergeBootstrap, type FederationBootstrapCursor } from "./federation-merge-bootstrap";
import {
  createFederationEnrollmentInvite,
  decodeFederationInvite,
  encodeFederationInvite,
} from "./federation-enrollment";
import { searchFederatedContent } from "./federated-content-search-service";
import type { ThreadSearchRequest, ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import {
  collectFederationHostInfo,
  collectFederationLoadStatus,
  readOrCreateFederationMachineId,
} from "./federation-host-info";
import { defaultInstanceLabel } from "./federation-instance-label";
import {
  FederationShortNameCoordinator,
  type FederationShortNameInstance,
} from "./federation-short-names";
import { generateFederationShortNames } from "./federation-short-name-generator";
import { FederationActivityLedger } from "./federation-activity-ledger";
import { FederationRestartCoalescer } from "./federation-restart-coalescer";
import { FederationTransferLedger } from "./federation-transfer-ledger";
import { lookupFederationArchivedThreads, readFederationPinnedSnapshot } from "./federation-collection-client";
import {
  projectFederationArchivedThreads,
  projectFederationProjectPage,
  partitionFederationCollection,
  validateArchivedThreadLookup,
} from "./federation-collection-reads";
import { RemoteThreadSummaryCache } from "./remote-thread-summary-cache";
import { listingDiagnostics } from "../diagnostics/listing-diagnostics";
import {
  FederationAccountingStream,
  FEDERATION_EVENT_STREAM_METHOD,
  pickFederatedAgentEventFields,
  type FederationEventStreamCursor,
} from "./federation-event-stream";
import { hydrateFederatedThreadMessageOrigins } from "./federated-thread-origin-hydrator";
import {
  FEDERATION_BACKEND_EVENT_METHOD,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD,
  additionalFederationBackendCapabilities,
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendEventNotification,
  type FederationBackendOperations,
  type FederationEnvironmentSetupProgressNotification,
  type FederationRefreshThreadPullRequestsRequest,
  type FederationStartTurnRequest,
} from "./federation-backend-bridge";
import type { FederationThreadReadData, FederationThreadReadRequest } from "./federation-thread-read";
import {
  FederationTurnInputAttachmentReceiver,
  hasFederationTurnInputAttachments,
  prepareOutgoingFederationTurnInput,
} from "./federation-turn-input-attachments";
import {
  applyFederationLeaseSnapshot,
  buildFederationHealthStatus,
  publicPeerSummary,
} from "./federation-health";
import {
  resolveFederationRuntimeConfig,
  type FederationRuntimeConfig,
} from "./federation-runtime-config";
import {
  FEDERATION_PTY_EXIT_METHOD,
  FEDERATION_PTY_OUTPUT_METHOD,
  FEDERATION_PTY_STATE_METHOD,
  FEDERATION_PTY_METHOD_CAPABILITIES,
  FederationPtyService,
  FederationRemotePtyClient,
  isFederationPtyStreamMethod,
  registerFederationPtyHandlers,
  type FederationPtyStreamEvent,
  type FederationRemotePtyOperations,
} from "./federation-pty-service";
import { FederationRouter, type FederationRouterConnection } from "./federation-router";
import {
  FederationRpcEndpoint,
  hasFederationErrorCode,
  type FederationRpcRequestOptions,
} from "./federation-rpc";
import { navigationRequestForOwner } from "./federation-navigation-query";
import {
  FederationPeerUnavailableError,
} from "./federation-peer-unavailable-error";
import {
  classifyFederationClientFailure,
  redactFederationDiagnostic,
} from "./federation-redaction";
import {
  connectFederationClient,
  FEDERATION_CLOSE_REPLACED_CODE,
  FEDERATION_CLOSE_REVOKED_CODE,
  FederationGatewayWebSocketServer,
  type FederationClientWebSocketClient,
  type FederationEnvelopeSendCallbacks,
  type FederationGatewayConnection,
} from "./federation-transport";
import {
  buildFederationAdvertisedEndpoints,
  collectFederationInterfaceAddresses,
  type FederationTailscaleAdvertisement,
} from "./federation-advertised-endpoints";
import { orderFederationEndpointAttempts } from "./federation-endpoints";
import {
  dialFederationSshEndpoint,
  isFederationSshEndpointUrl,
  parseFederationSshEndpoint,
} from "./federation-ssh";
import { noiseKeyPairFromRawPrivate } from "./federation-noise";
import { federationReconnectDelayMs } from "./federation-reconnect-policy";
import { FederationConnectionFailureLog } from "./federation-connection-failure-log";
import { federationLocalNetworkFailureHint, federationLocalNetworkNotice } from "./federation-local-network";

const log = getMainLogger("pwragent:federation-runtime");

// Keep the Access notice actionable without losing the independent reason
// the alternate route failed. Never copy raw socket errors or join URLs.
class ConnectAndAccessFailure extends Error {
  constructor(readonly access: Error, connect: string) {
    super(`${connect}. ${access.message}`);
  }
}

function connectDiagnostic(error: unknown) {
  if (error instanceof ConnectError && /^[a-z_]{1,64}$/.test(error.code)) return `PwrDrvr Connect: ${error.code}`;
  if (error instanceof RelayError) return `PwrDrvr Connect relay: ${error.reason}`;
  return "PwrDrvr Connect could not establish a session";
}

// Unlike an expired grant, a rejected access token can refresh on the next dial.
class CloudflareAccessTokenRejectedError extends Error {
  constructor(readonly statusCode: 401 | 403, cause: unknown) {
    super(`Cloudflare rejected the sign-in access token (HTTP ${statusCode})`, { cause });
  }
}

export class FederationNavigationUpgradeRequiredError extends Error {
  readonly code = "navigation_upgrade_required";

  constructor(label: string) {
    super(
      `${label} does not support bounded navigation reads. Upgrade that peer before browsing its threads.`,
    );
    this.name = "FederationNavigationUpgradeRequiredError";
  }
}

/** A peer's merge refreshes PR status the way a peer's refresh request does. */
function peerThreadPullRequestMergeDeps() {
  return desktopThreadPullRequestMergeDeps(async (thread) => await getDesktopBackendRegistry()
    .refreshOwnedThreadPullRequests({ backend: thread.backend, threadId: thread.threadId, trigger: "user" }));
}

export function navigationWireResponseThreadCount(
  response: NavigationSnapshot | NavigationSnapshotTransportResponse,
): number {
  if ("threads" in response) {
    return response.threads.length;
  }
  switch (response.kind) {
    case "full":
      return response.snapshot.threads.length;
    case "delta":
      return response.upsertedThreads.length;
    case "changes":
      return response.changes.reduce(
        (count, change) => count + change.upsertedThreads.length,
        0,
      );
    case "unchanged":
      return 0;
  }
}

/** @deprecated Alpha single-frame replacement; negotiated atomic pages replace it. */
const FEDERATION_PEER_DIRECTORY_METHOD = "federation.peerDirectory";
const FEDERATION_CELESTIAL_ICONS_METHOD = "federation.celestialIcons";
/**
 * The short-name map, sent on connect and on change like the celestial map.
 * A new notification rather than a field on a signed message: a peer that
 * predates it routes the unknown notification as handled and drops it.
 */
const FEDERATION_SHORT_NAMES_METHOD = "federation.instanceShortNames";
const FEDERATION_STAR_MAP_ARRANGEMENT_METHOD = "federation.starMapArrangement";
const FEDERATION_EVENT_SUBSCRIPTION_METHOD = "federation.eventSubscription";
const FEDERATION_EVENT_RELAY_MAX_HOPS = 4;
/**
 * How long a celestial tombstone stays in the map after the removal. Long
 * enough for every enrolled peer to reconnect at least once and merge the
 * removal; after that the entry is pure bloat and gets deleted locally.
 */
const CELESTIAL_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60_000;
const DUPLICATE_IDENTITY_NOTE_TTL_MS = 5 * 60_000;
/**
 * How long a gateway remembers a just-closed direct connection so an in-flight
 * peer directory echoed by a pre-split-horizon (<= 1.6.22) dual hub cannot
 * resurrect that peer into a zombie relay loop.
 */
const LEGACY_ECHO_GUARD_WINDOW_MS = 60_000;
/** A session must last this long before it counts as stable enough to reset backoff. */
const FEDERATION_STABLE_SESSION_MS = 60_000;
/**
 * How long before a Cloudflare grant ends that its sign-in prompt appears: a
 * day, or the grant's last quarter when that is shorter, so a short grant is
 * not inside its warning the moment a sign-in completes.
 */
const CLOUDFLARE_SIGN_IN_EXPIRY_WARNING_MS = 24 * 60 * 60_000;
const SIGN_IN_EXPIRY_RECHECK_MS = 60 * 60_000;

function rewriteLiveTranscriptImagesForFederation(
  event: AgentEvent,
  ownerInstanceId: FederationInstanceId,
): AgentEvent {
  if (event.rendererImageParts?.length) {
    event = { ...event, rendererImageParts: event.rendererImageParts.map((image) => ({
      ...image,
      url: rewriteFederatedTranscriptImageUrlForRenderer(image.url, ownerInstanceId),
    })) };
  }
  if (
    event.notification.method !== "item/started"
    && event.notification.method !== "item/completed"
  ) {
    return event;
  }
  const params = event.notification.params as Record<string, unknown>;
  const itemValue = params.item;
  if (
    !itemValue
    || typeof itemValue !== "object"
    || Array.isArray(itemValue)
  ) {
    return event;
  }
  const item = itemValue as Record<string, unknown>;
  if (item.type !== "userMessage" || !Array.isArray(item.content)) {
    return event;
  }
  let changed = false;
  const content = item.content.map((part) => {
    if (
      !part
      || typeof part !== "object"
      || Array.isArray(part)
      || !("type" in part)
      || !("url" in part)
      || part.type !== "image"
      || typeof part.url !== "string"
      || parseTranscriptImageUrl(part.url).kind !== "local-file"
    ) {
      return part;
    }
    changed = true;
    return {
      ...part,
      url: toFederatedTranscriptImageProtocolUrl(ownerInstanceId, part.url),
    };
  });
  if (!changed) {
    return event;
  }
  return {
    ...event,
    notification: {
      ...event.notification,
      params: {
        ...params,
        item: {
          ...item,
          content,
        },
      },
    },
  } as AgentEvent;
}

/** What this instance advertises to every peer it connects to. */
export const DEFAULT_CAPABILITIES: FederationCapability[] = [
  "navigation_page_deltas_v1",
  "navigation_range_revalidation_v1",
  "navigation_group_invalidations",
  "remote_window",
  "thread_navigation",
  "thread_grouping",
  "archive_subthread_promotion_v1",
  "thread_parent_mutation_v1",
  "thread_detail",
  "turn_control",
  "durable_turn_requests_v1",
  "durable_steer_requests_v1",
  "scheduled_actions",
  "pending_request_control",
  "environment_actions",
  REMOTE_PROJECT_MANAGEMENT_CAPABILITY,
  "launchpad_metadata",
  "federated_search",
  "messaging_route",
  "messaging_destinations",
  "messaging_files",
  MESSAGING_ORIGINALS_CAPABILITY,
  "pwrsnap_connection",
  "gateway_relay",
  PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY,
  "peer_roles_v1",
  "member_role_declaration_v1",
  OUTPOST_HOST_POLICY_CAPABILITY,
  OUTPOST_SYNC_CAPABILITY,
  OUTPOST_SELF_UPDATE_CAPABILITY,
  "contained_messaging_upload_v1",
  // Federation is a same-operator trust domain and turn_control already
  // permits code execution via agent turns, so the direct shell defaults to
  // granted — but stays a dedicated capability so it is revocable on its own.
  "remote_pty",
  FEDERATION_SERVICE_CAPABILITY,
  FEDERATION_SERVICE_V2_CAPABILITY,
  "file_push",
  "thread_handoff",
  "thread_handoff_continuation_v1",
  "file_pull",
  "event_subscriptions",
  "turn_input_blobs",
  "resumable_blobs",
  // Signed transport negotiation; not a user-authorized remote action.
  "transport_brotli",
  "shutdown_notice",
  "navigation_directory_set_events",
  "turn_queue_reorder",
  "turn_queue_pause",
  "sub_agent_failure_dismissal",
  "turn_assistant_reply",
  "project_forge_automation",
  "thread_pull_request_auto_fix_v1",
  "thread_mcp_connections",
  "thread_job_monitor_control",
  "thread_todos",
  "thread_todo_feed",
  "thread_todo_dispatch_target",
  "thread_todo_message",
  "thread_todo_start_from_message",
  "thread_todo_plan",
  "thread_todo_placement",
  "thread_todo_placement_sibling",
  "thread_todo_access",
  "operator_questions",
  "operator_requests",
  "thread_display_bulk_reads",
  "thread_pr_watch_control_v1",
  "thread_pull_request_merge_v1",
  "thread_dependencies_v1",
  "thread_dependency_provenance_v1",
  "thread_dependency_notices_v1",
  "thread_dependency_turns_v1",
  "thread_dependency_holds_v1",
  "thread_dependency_requests_v1",
  "thread_research",
  "agent_notifications",
  "setup_proposals",
  "thread_settle_snooze",
  "thread_git_actions_v1",
  "questionnaire_answer_images_v1",
  "factory_federation_v1",
  "factory_federation_v2",
  "factory_federation_v3",
  "factory_verify_retry",
  "navigation_thread_filter_v2",
  "thread_search_filter_v1",
  "messaging_binding_revoke_v1",
];

const REMOTE_THREAD_SUMMARY_EVENT_CONSUMER_ID =
  "remote-thread-summary-cache";
/** This viewer's `directory_set` subscriptions, one per watched peer. */
const DIRECTORY_SET_EVENT_CONSUMER_ID = "directory-set-watch";
/** This viewer's `todo_feed` subscriptions, one per owner a To-do view follows. */
const TODO_FEED_EVENT_CONSUMER_ID = "todo-feed-watch";
/**
 * How long a peer stays watched after a machine menu last asked about it.
 * The menus ask every peer as they open, so this is how long the owner keeps
 * announcing (and re-checking every 5 minutes) after the menus go unused.
 */
const DIRECTORY_SET_WATCH_IDLE_MS = 10 * 60_000;

type FederationCelestialIconsNotification = {
  method: typeof FEDERATION_CELESTIAL_ICONS_METHOD;
  params: {
    assignments: CelestialIconAssignment[];
  };
};

type FederationStarMapArrangementNotification = {
  method: typeof FEDERATION_STAR_MAP_ARRANGEMENT_METHOD;
  params: {
    entries: StarMapArrangementEntry[];
    bootstrap?: Omit<FederationReplacementPage<StarMapArrangementEntry>, "entries">;
  };
};

function encodeStarMapEntriesForProtocolV1(
  entries: StarMapArrangementEntry[],
): StarMapArrangementEntry[] {
  return entries.map((entry) => ({
    ...entry,
    threadKey:
      encodeLegacyThreadIdentityKey(entry.threadKey) ?? entry.threadKey,
  }));
}

type FederationEventSubscriptionNotification = {
  method: typeof FEDERATION_EVENT_SUBSCRIPTION_METHOD;
  params: {
    eventClasses: FederationEventClass[];
    threadSelection?: FederationThreadSelection;
    eventClassSelections?: FederationEventSubscription["eventClassSelections"];
    starMapBootstrap?: FederationBootstrapCursor;
    eventStream?: { protocol: 1; subscriptionId: string; fileChangeDeltaParts?: true; planStepChanges?: true };
  };
};

type IncomingEventSubscription = {
  delivery?: TranscriptDelivery;
  fileChangeDeltaParts?: boolean;
  planStepChanges?: boolean;
  stream?: { epoch: string; sequence: number; accounting: FederationAccountingStream };
  /** Lifetime of this Star Map interest, independent of other event classes. */
  starMapBootstrapToken?: object;
  eventClasses: Set<FederationEventClass>;
  threadSelection: FederationThreadSelection;
  eventClassSelections?: FederationEventSubscription["eventClassSelections"];
  viaPeerId: FederationInstanceId;
};

/** An owner feed this viewer holds open on a native link. */
type NativeWatchTopic = OwnerEvent["interest"] | "operator";
type NativeWatch = {
  signal?: AbortSignal;
  route?: string;
  hasBase: boolean;
  acknowledged: boolean;
  suspend(): void;
};

type DesiredEventSubscription = {
  eventClasses: Set<FederationEventClass>;
  threadSelection: FederationThreadSelection;
  eventClassSelections?: FederationEventSubscription["eventClassSelections"];
};

export { navigationInvalidationForLocalEvent };

type RelayedEventSubscription = IncomingEventSubscription & {
  eventStream?: { protocol: 1; subscriptionId: string; fileChangeDeltaParts?: true; planStepChanges?: true };
  starMapBootstrap?: FederationBootstrapCursor;
  sourceInstanceId: FederationInstanceId;
  subscriberInstanceId: FederationInstanceId;
};

export function federationEventClassForMethod(
  method: string,
): FederationEventClass {
  if (method === "thread/scheduledAction/updated") {
    return "scheduled_actions";
  }
  if (method === "thread/operatorQuestions/changed" || method === "thread/subAgentFailures/dismissed"
    || method === "thread/research/changed") {
    // Dismissal and Research state are readable with thread_detail access.
    return "transcript";
  }
  if (
    method === "item/tool/requestUserInput"
    || method === "mcpServer/elicitation/request"
    || method === "mcpServer/elicitation/complete"
    || method === "applyPatchApproval"
    || method === "execCommandApproval"
    || method === "serverRequest/resolved"
    || method.toLowerCase().includes("requestapproval")
  ) {
    return "pending_requests";
  }
  if (
    method === "starMap/arrangement/changed"
    || method === "starMap/intake/status"
    || method === "federation/celestialIcons/changed"
  ) {
    return "star_map";
  }
  if (method === "navigation/invalidated" || method === "thread/todos/changed" || method === "thread/todos/delta"
    || method === "thread/operatorRequests/changed") {
    return "navigation";
  }
  // What each running sub-agent is doing: a thread row's Sub-agents tray
  // draws it, so navigation subscribers take the payload itself. It is not a
  // NAVIGATION_EVENT_METHODS member, so it never becomes an invalidation; it
  // changes per tool call and leaves every row and collection as it was.
  // Peers that predate it classify it as transcript and drop it.
  if (method === "thread/subAgentActivity/updated") {
    return "navigation";
  }
  // Backend capability refreshes carry only `{ backend }` and let remote
  // viewers refresh composer/sidebar backend catalogs without invalidating
  // thread collections.
  if (method === "backend/acpRuntimeCapabilities/updated") {
    return "navigation";
  }
  if (method === NAVIGATION_DIRECTORY_SET_CHANGED_METHOD) {
    return "directory_set";
  }
  if (method === THREAD_TODO_FEED_ACKNOWLEDGED_METHOD) {
    return "todo_feed";
  }
  if (method === "agentNotifications/updated") {
    return "agent_notifications";
  }
  if (method === "setupProposals/updated") {
    return "setup_proposals";
  }
  // Fail closed: newly introduced notification methods do not reach
  // navigation-only or Star Map subscribers until explicitly classified.
  return "transcript";
}

/** Older peers receive full events without stream sequencing or patches. */
export function unsequencedFederationEventPayload(event: AgentEvent): AgentEvent {
  return {
    backend: event.backend,
    notification: event.notification,
    ...pickFederatedAgentEventFields(event),
  };
}

/** A local event as this owner sends it to a federated viewer. */
export function projectLocalEventForFederation(event: AgentEvent, ownerInstanceId: FederationInstanceId): AgentEvent {
  // Rebuild from the exhaustive Federation policy allowlist so owner-local and
  // viewer-attached fields can never leak across egress hops.
  event = {
    backend: event.backend,
    notification: event.notification,
    ...pickFederatedAgentEventFields(event),
  };
  // Grok command descriptions and skill paths can come from files outside the
  // thread. Each viewer reads its replacement through the owner's file policy.
  if (event.backend === "acp:grok" && event.notification.method === "thread/availableCommands/updated") {
    event = { ...event, notification: { method: "skills/changed", params: { threadId: event.notification.params.threadId } } };
  }
  return rewriteLiveTranscriptImagesForFederation(projectThreadDisplayEvent(event), ownerInstanceId);
}

function eventSubscriptionKey(params: {
  sourceInstanceId: FederationInstanceId;
  subscriberInstanceId: FederationInstanceId;
}): string {
  return `${params.sourceInstanceId}\u0000${params.subscriberInstanceId}`;
}

function equalEventClassSets(
  left: ReadonlySet<FederationEventClass> | undefined,
  right: ReadonlySet<FederationEventClass> | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function selectionForEventClass(
  subscription: DesiredEventSubscription,
  eventClass: FederationEventClass,
): FederationThreadSelection {
  return subscription.eventClassSelections
    ? subscription.eventClassSelections[eventClass] ?? { kind: "threads", threads: [] }
    : subscription.threadSelection;
}

function eventClassSelectionsForWire(
  subscription: DesiredEventSubscription,
  supportsLegacySelection: boolean,
): FederationEventSubscription["eventClassSelections"] {
  if (subscription.eventClassSelections) return subscription.eventClassSelections;
  // A relay may not have the owner's delta capability advertisement. Keep a
  // sparse selector explicit on the new wire shape even for a single class.
  return !supportsLegacySelection && subscription.eventClasses.size > 0
    && subscription.threadSelection.kind === "threads"
    ? Object.fromEntries([...subscription.eventClasses].map((eventClass) => [
        eventClass, subscription.threadSelection,
      ]))
    : undefined;
}

function normalizeEventClassSelections(
  eventClasses: readonly FederationEventClass[],
  value: FederationEventSubscription["eventClassSelections"],
): FederationEventSubscription["eventClassSelections"] {
  if (value === undefined) return undefined;
  return Object.fromEntries(eventClasses.map((eventClass) => {
    const selection = value?.[eventClass];
    return [eventClass, selection?.kind === "all"
      || (selection?.kind === "threads" && Array.isArray(selection.threads))
      ? normalizeFederationThreadSelection(selection)
      : { kind: "threads", threads: [] }];
  }));
}

/** Union demand within a class, never the Cartesian product of classes and IDs. */
function mergeEventSubscription(
  left: DesiredEventSubscription | undefined,
  right: DesiredEventSubscription,
): DesiredEventSubscription {
  const eventClasses = new Set([...(left?.eventClasses ?? []), ...right.eventClasses]);
  const selections: NonNullable<FederationEventSubscription["eventClassSelections"]> = {};
  let threadSelection: FederationThreadSelection | undefined;
  for (const eventClass of eventClasses) {
    const a = left?.eventClasses.has(eventClass) ? selectionForEventClass(left, eventClass) : undefined;
    const b = right.eventClasses.has(eventClass) ? selectionForEventClass(right, eventClass) : undefined;
    const selected = b ? mergeFederationThreadSelections(a, b) : a!;
    selections[eventClass] = selected;
    threadSelection = mergeFederationThreadSelections(threadSelection, selected);
  }
  const legacySelection = threadSelection ?? { kind: "threads", threads: [] };
  return {
    eventClasses,
    threadSelection: legacySelection,
    ...([...eventClasses].some((eventClass) =>
      !equalFederationThreadSelections(selections[eventClass], legacySelection))
      ? { eventClassSelections: selections } : {}),
  };
}

function equalEventSubscriptions(
  left: DesiredEventSubscription | undefined,
  right: DesiredEventSubscription | undefined,
): boolean {
  if (!left || !right) return left === right;
  return equalEventClassSets(left.eventClasses, right.eventClasses)
    && [...left.eventClasses].every((eventClass) => equalFederationThreadSelections(
      selectionForEventClass(left, eventClass), selectionForEventClass(right, eventClass),
    ));
}

function normalizeFederationThreadSelection(
  value: unknown,
): FederationThreadSelection {
  if (
    !value
    || typeof value !== "object"
    || (value as { kind?: unknown }).kind !== "threads"
    || !Array.isArray((value as { threads?: unknown }).threads)
  ) {
    return { kind: "all" };
  }
  const byKey = new Map<
    string,
    Extract<FederationThreadSelection, { kind: "threads" }>["threads"][number]
  >();
  for (const candidate of (value as { threads: unknown[] }).threads) {
    if (!candidate || typeof candidate !== "object") continue;
    const backend = (candidate as { backend?: unknown }).backend;
    const threadId = (candidate as { threadId?: unknown }).threadId;
    if (
      typeof backend !== "string"
      || !isAppServerBackendKind(backend)
      || typeof threadId !== "string"
    ) {
      continue;
    }
    byKey.set(buildThreadIdentityKey(backend, threadId), { backend, threadId });
  }
  return {
    kind: "threads",
    threads: [...byKey.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, thread]) => thread),
  };
}

function mergeFederationThreadSelections(
  left: FederationThreadSelection | undefined,
  right: FederationThreadSelection,
): FederationThreadSelection {
  if (!left) return right;
  if (left.kind === "all" || right.kind === "all") {
    return { kind: "all" };
  }
  return normalizeFederationThreadSelection({
    kind: "threads",
    threads: [...left.threads, ...right.threads],
  });
}

function federationThreadSelectionKey(
  selection: FederationThreadSelection,
): string {
  return selection.kind === "all"
    ? "all"
    : JSON.stringify(selection.threads.map((thread) =>
        buildThreadIdentityKey(thread.backend, thread.threadId)
      ));
}

function equalFederationThreadSelections(
  left: FederationThreadSelection | undefined,
  right: FederationThreadSelection | undefined,
): boolean {
  if (!left || !right) return left === right;
  return federationThreadSelectionKey(left) === federationThreadSelectionKey(right);
}

function federationThreadSelectionIncludes(
  superset: FederationThreadSelection | undefined,
  subset: FederationThreadSelection | undefined,
): boolean {
  if (!superset || !subset) return false;
  if (superset.kind === "all") return true;
  if (subset.kind === "all") return false;
  const available = threadSelectionKeySet(superset.threads);
  return subset.threads.every((thread) => available.has(buildThreadIdentityKey(thread.backend, thread.threadId)));
}

const threadSelectionKeySets = new WeakMap<
  readonly { backend: AppServerBackendKind; threadId: string }[],
  ReadonlySet<string>
>();

function threadSelectionKeySet(
  threads: readonly { backend: AppServerBackendKind; threadId: string }[],
): ReadonlySet<string> {
  let keySet = threadSelectionKeySets.get(threads);
  if (!keySet) {
    const next = new Set<string>();
    for (const thread of threads) {
      next.add(buildThreadIdentityKey(thread.backend, thread.threadId));
    }
    threadSelectionKeySets.set(threads, next);
    keySet = next;
  }
  return keySet;
}

export function eventMatchesThreadSelection(
  event: AgentEvent,
  eventClass: FederationEventClass,
  selection: FederationThreadSelection,
  matchesPullRequest?: (threads: readonly { backend: AppServerBackendKind; threadId: string }[]) => boolean,
): boolean {
  if (selection.kind === "all") return true;
  // A directory set, a To-do feed and agent notices belong to the owner,
  // never to one thread.
  if (eventClass === "directory_set" || eventClass === "todo_feed"
    || eventClass === "agent_notifications" || eventClass === "setup_proposals") return true;
  // Private execution threads do not appear in navigation. Notice events
  // name their visible owner separately, so its sparse subscribers receive
  // both the incident and model-progress recovery before the terminal event.
  const noticeOwner = event.errorNoticeContext;
  if (noticeOwner && threadSelectionKeySet(selection.threads).has(
    buildThreadIdentityKey(noticeOwner.backend, noticeOwner.threadId),
  )) {
    return true;
  }
  const params = event.notification.params as Record<string, unknown> | undefined;
  if (eventClass === "navigation" && event.notification.method === "navigation/invalidated") {
    const sourceMethod = params?.sourceMethod;
    if (sourceMethod === "thread/settled/updated") {
      // Settle/Unsettle never creates or reparents threads, so sparse thread
      // subscribers only need invalidations naming one of their subscribed IDs.
      const batchIds = Array.isArray(params?.threadIds)
        ? params.threadIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
      const targetIds = batchIds.length > 0
        ? batchIds
        : (typeof params?.threadId === "string" && params.threadId ? [params.threadId] : []);
      if (targetIds.length === 0) return true;
      const selectedKeys = threadSelectionKeySet(selection.threads);
      return targetIds.some((id) => selectedKeys.has(buildThreadIdentityKey(event.backend, id)));
    }
    if (sourceMethod === "pullRequest/status/updated" && matchesPullRequest) {
      return selection.threads.length > 0 && matchesPullRequest(selection.threads);
    }
    if (navigationInvalidationMayChangeMembership(sourceMethod)) return true;
  }
  const nestedThread = params?.thread as Record<string, unknown> | undefined;
  const scheduledAction =
    event.notification.method === "thread/scheduledAction/updated"
      ? params?.action as Record<string, unknown> | undefined
      : undefined;
  const threadId =
    typeof scheduledAction?.threadId === "string"
      ? scheduledAction.threadId
      : typeof params?.threadId === "string"
        ? params.threadId
        : typeof nestedThread?.id === "string"
          ? nestedThread.id
          : undefined;
  // Some navigation invalidations (for example PR status observations) name
  // a shared resource rather than one thread. Sparse consumers still need the
  // tiny invalidation so they can refresh their selected rows; the expensive
  // snapshot response remains filtered.
  if (!threadId) return eventClass === "navigation" || event.notification.method === "federation/eventStream/changed"
    || ((event.notification.method === "thread/todoDetails/changed" || event.notification.method === "thread/operatorRequestDetails/changed")
      && selection.threads.length > 0);
  const actionBackend =
    typeof scheduledAction?.backend === "string"
    && isAppServerBackendKind(scheduledAction.backend)
      ? scheduledAction.backend
      : event.backend;
  const key = buildThreadIdentityKey(actionBackend, threadId);
  return threadSelectionKeySet(selection.threads).has(key);
}

function eventClassAllowedByCapabilities(
  eventClass: FederationEventClass,
  capabilities: readonly FederationCapability[],
): boolean {
  if (!capabilities.includes("event_subscriptions")) return false;
  switch (eventClass) {
    case "navigation":
    case "star_map":
      return capabilities.includes("thread_navigation");
    case "transcript":
      return capabilities.includes("thread_detail");
    case "pending_requests":
      return capabilities.includes("pending_request_control");
    case "scheduled_actions":
      return capabilities.includes("scheduled_actions");
    case "directory_set":
      return capabilities.includes("thread_navigation");
    case "todo_feed":
      return capabilities.includes("thread_navigation") && capabilities.includes("thread_detail") && capabilities.includes("thread_todo_feed");
    case "agent_notifications":
      // It names only a thread; the notices themselves are read with
      // thread_detail.
      return capabilities.includes("thread_navigation");
    case "setup_proposals":
      return capabilities.includes("setup_proposals")
        && capabilities.includes("thread_detail")
        && capabilities.includes("pending_request_control");
  }
}

type FactoryPeerHandler = {
  syncPeer?: (instanceId: string) => Promise<void>;
  readPeerLocalItems: (request: FactoryPeerLocalItemsRequest) => Promise<FactoryPeerLocalItemsResponse>;
  readPeerPrStates: (request: FactoryPeerPrStatesRequest) => Promise<FactoryPeerPrStatesResponse>;
  advanceLocalStep: (
    request: Omit<FactoryAdvanceLocalStepRequestPayload, "instanceId">,
  ) => Promise<FactoryAdvanceLocalStepResultPayload>;
  openLocalPullRequest: (
    request: Omit<FactoryOpenLocalPrRequestPayload, "instanceId">,
  ) => Promise<FactoryOpenLocalPrResultPayload>;
  listPeerProjects?: (request: FactoryPeerProjectsRequest) => Promise<FactoryPeerProjectsResponse>;
  readPeerPolicies?: (request: FactoryPeerPoliciesRequest) => Promise<FactoryPeerPoliciesResponse>;
  setPeerAutopilotMode?: (request: FactorySetPeerAutopilotModeRequest) => Promise<FactorySetPeerAutopilotModeResponse>;
  syncRefineryAssignment?: (request: FactorySyncRefineryAssignmentRequest) => Promise<FactorySyncRefineryAssignmentResponse>;
  /** The caller is the authenticated peer, never a value from the request. */
  readPeerStatus?: (request: FactoryPeerStatusRequest, callerInstanceId: string) => Promise<FactoryPeerStatusResponse>;
  dispatchPeerThread?: (request: FactoryPeerDispatchRequest, callerInstanceId: string) => Promise<FactoryPeerDispatchResponse>;
  configurePeer?: (request: FactoryPeerConfigureRequest, callerInstanceId: string) => Promise<FactoryPeerConfigureResponse>;
  controlThreadContinuation?: (
    request: Omit<FactoryControlThreadContinuationRequest, "instanceId">,
  ) => Promise<FactoryControlThreadContinuationResult>;
};

/** The thread whose ports a window shows. */
type ServiceView = {
  viewId: string; instanceId: string; thread: ServiceThread;
};

function serviceViewKey({ instanceId, thread }: ServiceView) {
  return JSON.stringify([instanceId, thread.backend, thread.threadId]);
}

type ServiceDiscovery = {
  views: number;
  servers?: {
    at: number; source: AbortSignal | FederationRpcEndpoint | undefined; abort: AbortController;
    found: Promise<ThreadServer[] | undefined>;
  };
};

/** Prefixes a paired phone's lease on a port of this machine. No Federation peer has this name. */
const PHONE_PEER = "phone:";

/** How long the declared ports wait for a machine that is slow to find its servers. */
const FIND_SERVERS_WAIT_MS = 1500;

/** Covers the owner's transcript search and its probe of the port. */
const SERVICE_LINK_TIMEOUT_MS = 20_000;

/** One read of what deciding a relayed route needs, for callers that decide many. */
type PeerRouting = {
  storedById: ReadonlyMap<FederationInstanceId, FederationPeerSummary>;
  gatewayId: FederationInstanceId | undefined;
};

export class DesktopFederationRuntime {
  constructor(private readonly preferredEngine?: OwnerEngineProvider) {}

  private readonly messagingAttachmentExports = new FederationMessagingAttachmentExports({
    directory: path.join(resolveActiveProfileDir(), "state", "messaging-attachment-exports"),
    native: peer => {
      const client = this.application?.client(peer);
      if (!client) return undefined;
      return {
        sendAttachment: client.sendAttachment.bind(client),
        requestOriginals: (req, receiptId) => requestNativeMessagingOriginals(client, req, receiptId),
      };
    },
    receiveAllowed: () => this.receiverPermissions().filePush,
    sendAllowed: () => this.receiverPermissions().filePull === true,
    rpc: (instanceId) => this.rpcFor({ scope: "remote", instanceId }),
  });

  async requestMessagingAttachments(instanceId: string, request: Extract<PwrAgentMessagingRequest, {
    operation: "list_messaging_attachments" | "export_messaging_attachment";
  }>): Promise<PwrAgentMessagingResponse> {
    if (!this.remotePeerAdvertisesCapability(instanceId, MESSAGING_ORIGINALS_CAPABILITY)) {
      return { ok: false, error: { code: "unsupported_operation",
        message: "The original messaging owner is unavailable or needs an original-attachment export upgrade. Upgrade both peers; owner-local cache paths cannot be used on this machine." } };
    }
    const thread = await getDesktopBackendRegistry().resolveThread({ backend: request.context.backend, threadId: request.context.threadId });
    if (!thread || thread.source !== request.context.backend || thread.id !== request.context.threadId) {
      return { ok: false, error: { code: "forbidden", message: "Original attachments require a thread on this execution owner." } };
    }
    try {
      return await this.messagingAttachmentExports.request(instanceId, request);
    } catch {
      return { ok: false, error: { code: "peer_unavailable", message: "The original messaging owner did not complete an authorized transfer. Check file permissions and peer availability, then request the original again." } };
    }
  }

  private resourceCheckoutHandler?: (source: string, request: unknown) => unknown;

  factoryRevision(kind: "items" | "policies"): void {
    this.application?.publisher.factoryRevision(kind);
  }

  resourceCheckoutRevision(): void {
    this.application?.publisher.checkoutRevision();
  }

  setResourceCheckoutHandler(handler: (source: string, request: unknown) => unknown): void {
    this.resourceCheckoutHandler = handler;
  }

  // Only a directory received from the enrolled upstream gateway may vouch for a sibling.
  private readonly checkoutMembers = new Set<string>();
  private checkoutDirectorySource?: FederationRouterConnection;
  private checkoutGatewayDirectory = new Map<string, FederationPeerSummary>();

  private checkoutRoster?: {
    gateway?: string; binding?: FederationRouterConnection; authFailed: boolean; externalVersion: number;
    peers: ReadonlyMap<string, "connected" | "disconnected">;
  };

  private checkoutPeerState(
    id: string, direct: ReturnType<FederationRouter["getConnection"]>,
    enrolled: FederationPeerSummary | undefined, gateway: string | undefined,
  ): "connected" | "disconnected" | undefined {
    const upstream = gateway && this.router?.getConnection(gateway);
    const sibling = gateway === this.gatewayInstanceId && gateway && this.lastConnectionFailureKind !== "auth"
      ? this.checkoutGatewayDirectory.get(id) : undefined;
    if (this.assignedRoles.get(id) === "contained" || enrolled?.permissionRole === "contained" || enrolled?.status === "revoked" || enrolled?.revokedAt
      || (sibling?.permissionRole !== undefined && sibling.permissionRole !== "full") || sibling?.status === "revoked" || sibling?.status === "rejected" || sibling?.revokedAt) return;
    if (id === gateway && this.lastConnectionFailureKind === "auth") return;
    if (direct) return direct.resourceCheckoutProtocol === 2 ? "connected" : undefined;
    if (id === gateway) return "disconnected";
    if (upstream && upstream === this.checkoutDirectorySource && upstream.resourceCheckoutProtocol === 2 && sibling?.status === "connected") {
      return sibling.resourceCheckoutProtocol === 2 ? "connected" : undefined;
    }
    if (enrolled || sibling?.resourceCheckoutProtocol === 2 || sibling?.status === "disconnected" && this.checkoutMembers.has(id)) return "disconnected";
    return undefined;
  }

  private checkoutGatewayId(): string | undefined {
    return isAppStateInitialized() ? desktopFederationState.read("gatewayInstanceId") || undefined : this.gatewayInstanceId;
  }

  resourceCheckoutPeerConnected(id: string): boolean {
    return localMemberRole() === "full" && this.checkoutPeerState(id, this.router?.getConnection(id),
      this.store().getPeer(id), this.checkoutGatewayId()) === "connected";
  }

  resourceCheckoutPeers(known: Iterable<string> = []): ReadonlyMap<string, "connected" | "disconnected"> {
    if (localMemberRole() !== "full") return new Map();
    if (!this.router && !this.checkoutGatewayDirectory.size && known[Symbol.iterator]().next().done) return new Map();
    const gateway = this.checkoutGatewayId();
    const authFailed = this.lastConnectionFailureKind === "auth";
    // Another process sharing the profile can revoke an enrollment. Local changes invalidate at their source.
    const externalVersion = isAppStateInitialized() ? desktopFederationState.externalChangeVersion() : 0;
    const cached = this.checkoutRoster;
    const binding = gateway ? this.router?.getConnection(gateway) : undefined;
    if (cached && cached.gateway === gateway && cached.binding === binding && cached.authFailed === authFailed && cached.externalVersion === externalVersion) {
      return cached.peers;
    }
    const peers = new Map<string, "connected" | "disconnected">();
    const ids = new Set(this.checkoutGatewayDirectory.keys());
    for (const connection of this.router?.listConnections() ?? []) ids.add(connection.peerId);
    if (gateway) ids.add(gateway);
    const enrolled = new Map(this.store().listPeers({ includeRevoked: true }).map(peer => [peer.id, peer]));
    for (const id of enrolled.keys()) ids.add(id);
    for (const id of ids) {
      const status = this.checkoutPeerState(id, this.router?.getConnection(id), enrolled.get(id), gateway);
      if (status) peers.set(id, status);
    }
    this.checkoutRoster = { gateway, binding, authFailed, externalVersion, peers };
    return peers;
  }

  async requestResourceCheckout<T>(instanceId: FederationInstanceId, request: unknown): Promise<T> {
    if (!this.resourceCheckoutPeerConnected(instanceId)) throw new FederationRoleDeniedError("Checkout authority unavailable.");
    const native = this.application?.client(instanceId);
    const result = native
      ? await requestNativeResourceCheckout<T>(native, request)
      : await this.rpcFor({ scope: "remote", instanceId }).request<T>({
        method: CHECKOUT_FEDERATION_METHOD, params: request, timeoutMs: 1_500,
      });
    if (!this.resourceCheckoutPeerConnected(instanceId)) throw new FederationRoleDeniedError("Checkout authority unavailable.");
    return result;
  }

  private factoryCpuHandler?: (gateway: string, request: unknown) => FactoryCpuStatus | null;

  setFactoryCpuHandler(handler: (gateway: string, request: unknown) => FactoryCpuStatus | null): void {
    this.factoryCpuHandler = handler;
  }

  private factoryPeerHandler?: FactoryPeerHandler;

  setFactoryPeerHandler(handler: FactoryPeerHandler | undefined): void {
    this.factoryPeerHandler = handler;
  }

  async requestFactoryCpu(instanceId: FederationInstanceId, request: FactoryCpuRequest): Promise<FactoryCpuStatus | null> {
    if (localMemberRole() !== "full" || !this.router?.getConnection(instanceId)) {
      throw new FederationRoleDeniedError("The selected Factory CPU authority is unavailable.");
    }
    return await this.rpcFor({ scope: "remote", instanceId }).request({
      method: FACTORY_CPU_FEDERATION_METHOD, params: request, timeoutMs: 1_500,
    });
  }

  /**
   * This instance's federation id when it has one, without creating it. An
   * instance with no id yet cannot be named by anyone, so a routing check
   * needs nothing more.
   */
  knownLocalInstanceId(): FederationInstanceId | undefined {
    if (this.localInstanceId) return this.localInstanceId;
    const existing = desktopFederationState.read("instanceId");
    if (existing) this.localInstanceId = existing;
    return existing;
  }

  async consumeMessagingFile(sourceInstanceId: string, file: FilePushResult): Promise<Uint8Array> {
    if (!this.receiverPermissions().filePush) throw new Error("Incoming files are disabled on the messaging owner.");
    // Receipt scope belongs to the acknowledged upload, so promotion must not
    // invalidate a scoped receipt. A contained peer still cannot claim a
    // general upload; both accepted scopes remain bound to the same source.
    const sources = [`contained-messaging:${sourceInstanceId}`];
    if (this.peerRole(sourceInstanceId) === "full") sources.push(sourceInstanceId);
    const bytes = await this.messagingFileReceipts.consume(sources, file, FILE_PUSH_MAX_BYTES);
    if (!this.receiverPermissions().filePush) throw new Error("Incoming files were disabled during the transfer.");
    return bytes;
  }

  async requestMessagingDestination(instanceId: FederationInstanceId, operation: FederationMessagingDestinationOperation): Promise<FederationMessagingDestinationResult> {
    if (!this.remotePeerAdvertisesCapability(instanceId, "messaging_destinations")) {
      throw new Error("The messaging owner is unavailable or does not support retained destinations. Upgrade that owner.");
    }
    const native = this.application?.client(instanceId);
    if (native) return await requestNativeMessagingDestination(native, operation);
    return await this.rpcFor({ scope: "remote", instanceId }).request({
      method: FEDERATION_MESSAGING_DESTINATION_METHOD, params: operation, timeoutMs: 30_000,
    });
  }
  /** Factory probes only the explicitly selected executor on this gateway. */
  factoryExecutorHost(instanceId: FederationInstanceId): FederationHostInfo | undefined {
    if (instanceId === this.knownLocalInstanceId()) return this.localHostInfo;
    if (localMemberRole() !== "full") return undefined;
    const connection = this.router?.getConnection(instanceId);
    if (!connection || !connection.capabilities.includes("thread_navigation")
        || !connection.capabilities.includes("turn_control") || !connection.capabilities.includes("durable_turn_requests_v1")) return undefined;
    const peer = this.store().getPeer(instanceId);
    if (peer?.status === "connected" && !peer.revokedAt && (!peer.permissionRole || peer.permissionRole === "full")) {
      return peer.host;
    }
    return undefined;
  }

  async prepareFactoryLocalIdentity(): Promise<void> {
    this.ensureLocalInstanceId();
    this.factoryLocalMachineId = await readOrCreateFederationMachineId();
  }

  factoryLocalIdentity(): { instanceId: FederationInstanceId; machineId?: string } {
    return {
      instanceId: this.ensureLocalInstanceId(),
      machineId: this.factoryLocalMachineId ?? this.localHostInfo?.machineId,
    };
  }

  private durableTurnRequests?: DurableTurnRequestService;
  private unsubscribeDurableTurnEvents?: () => void;
  /** Which peer viewers sent input to each running turn on this owner. */
  private readonly turnViewers = new TurnInputViewers();

  /** Adapter must authenticate callerScope and check its grants on every call.
   * Target is the original owner recorded in the client's outbox, never discovery.
   */
  async submitDurableTurnRequest(
    callerScope: string,
    request: SubmitDurableTurnRequest,
    target?: FederationRemoteTarget,
    nativePayloadHash?: string,
    current?: () => boolean,
  ): Promise<DurableTurnReceipt> {
    if (target) {
      this.assertDurableTurnPeer(target);
      return this.remoteBackend(target).submitTurnRequest({ ...request, callerScope });
    }
    return localEngine(this.ensureLocalInstanceId(), ownerCapabilities(getDesktopBackendRegistry()), undefined, {
      inbox: this.durableTurnRequestService(), nativePayloadHash, current,
    }).turns.submit({ ...request, callerScope });
  }

  async getDurableTurnRequest(
    callerScope: string,
    request: GetDurableTurnRequest,
    target?: FederationRemoteTarget,
  ): Promise<DurableTurnReceipt | null> {
    if (target) {
      this.assertDurableTurnPeer(target);
      return this.remoteBackend(target).getTurnRequest({ ...request, callerScope });
    }
    return localEngine(this.ensureLocalInstanceId(), ownerCapabilities(getDesktopBackendRegistry()), undefined, {
      inbox: this.durableTurnRequestService(),
    }).turns.get({ ...request, callerScope });
  }

  async submitDurableSteerRequest(
    callerScope: string,
    request: SubmitDurableSteerRequest,
    target?: FederationRemoteTarget,
  ): Promise<DurableSteerReceipt> {
    if (target) {
      this.assertDurableTurnPeer(target, "durable_steer_requests_v1");
      return this.remoteBackend(target).submitSteerRequest({ ...request, callerScope });
    }
    return this.durableTurnRequestService().submitSteer(durableFederationCallerScope(this.ensureLocalInstanceId(), callerScope), request);
  }

  async getDurableSteerRequest(
    callerScope: string,
    request: GetDurableTurnRequest,
    target?: FederationRemoteTarget,
  ): Promise<DurableSteerReceipt | null> {
    if (target) {
      this.assertDurableTurnPeer(target, "durable_steer_requests_v1");
      return this.remoteBackend(target).getSteerRequest({ ...request, callerScope });
    }
    return this.durableTurnRequestService().getSteer(durableFederationCallerScope(this.ensureLocalInstanceId(), callerScope), request);
  }

  private assertDurableTurnPeer(target: FederationRemoteTarget, capability: FederationCapability = "durable_turn_requests_v1"): void {
    const grants = this.connectedOwnerGrants(target.instanceId);
    if (!grants?.includes(capability) || !grants.includes("turn_control")) {
      throw new DurableTurnRequestError("request_unsupported");
    }
  }

  connectedOwnerGrants(instanceId: FederationInstanceId): readonly FederationCapability[] | undefined {
    if (instanceId === this.localInstanceId) return undefined;
    const direct = this.router?.getConnection(instanceId);
    if (direct) return direct.capabilities;
    const advertised = this.remotePeerDirectory.get(instanceId);
    const nextHop = this.nextHopPeerId(instanceId);
    if (advertised?.status !== "connected" || !nextHop || !this.router?.getConnection(nextHop)) return undefined;
    const peer = this.resolveEffectivePeer(instanceId, this.safeGetStoredPeer(instanceId), advertised, undefined);
    return peer?.status === "connected" ? peer.capabilities : undefined;
  }

  private readonly viewerObservationGate = new Pwf3ViewerObservationGate();

  private isNativePeerRoute(instanceId: FederationInstanceId): boolean {
    const direct = this.router?.getConnection(instanceId);
    const hop = direct ? undefined : this.nextHopPeerId(instanceId);
    return (direct ?? (hop ? this.router?.getConnection(hop) : undefined))?.wireVersion === 3;
  }

  private remoteObservationRoute(instanceId: FederationInstanceId) {
    return {
      capabilities: this.connectedOwnerGrants(instanceId),
      isNativeRoute: this.isNativePeerRoute(instanceId),
      native: this.application?.client(instanceId),
    };
  }

  canAccessRemoteApplications(target: FederationRemoteTarget): boolean {
    return this.viewerObservationGate.canAccessRemoteApplications(
      target.instanceId,
      this.remoteObservationRoute(target.instanceId),
    );
  }

  noteRemoteApplicationsScopeDenied(target: FederationRemoteTarget): void {
    const native = this.application?.client(target.instanceId);
    if (!native) return;
    this.viewerObservationGate.noteScopeDenied("applications", target.instanceId, native.sessionSignal);
  }

  canObserveRemotePwrSnapStatus(target: FederationRemoteTarget): boolean {
    return this.viewerObservationGate.canObserveRemotePwrSnapStatus(
      target.instanceId,
      this.remoteObservationRoute(target.instanceId),
    );
  }

  noteRemotePwrSnapScopeDenied(target: FederationRemoteTarget): void {
    const native = this.application?.client(target.instanceId);
    if (!native) return;
    this.viewerObservationGate.noteScopeDenied("pwrsnap", target.instanceId, native.sessionSignal);
  }

  canObserveRemoteLoadStatus(target: FederationRemoteTarget): boolean {
    return this.viewerObservationGate.canObserveRemoteLoadStatus(
      target.instanceId,
      this.remoteObservationRoute(target.instanceId),
    );
  }

  noteRemoteLoadScopeDenied(target: FederationRemoteTarget): void {
    const native = this.application?.client(target.instanceId);
    if (!native) return;
    this.viewerObservationGate.noteScopeDenied("load", target.instanceId, native.sessionSignal);
  }

  localOutpostHostPolicy(): ReadOutpostHostPolicyResponse {
    return { policy: projectOutpostHostPolicy(getOwnerHostServices().runtimePolicy, localMemberRole) };
  }

  async readRemoteOutpostHostPolicy(instanceId: FederationInstanceId): Promise<ReadOutpostHostPolicyResponse> {
    if (!this.connectedOwnerGrants(instanceId)?.includes(OUTPOST_HOST_POLICY_CAPABILITY) || localMemberRole() === "contained") {
      return { policy: null };
    }
    const native = this.application?.client(instanceId);
    if (native) return await requestNativeOutpostHostPolicy(native);
    const response = await this.rpcFor({ scope: "remote", instanceId }).request<{ policy?: unknown } | null>({
      method: OUTPOST_HOST_POLICY_METHOD,
      params: {},
      timeoutMs: 5_000,
    });
    return { policy: decodeOutpostHostPolicy(response?.policy) };
  }

  private durableTurnRequestService(): DurableTurnRequestService {
    if (!this.durableTurnRequests) {
      const binding = bindOwnerTurnInbox(this.ensureLocalInstanceId(), getDesktopBackendRegistry(),
        this.localBackend(), this.turnViewers, createDurableTurnRequestStorage(),
        id => this.resolveThreadMessageOriginInstance(id));
      this.durableTurnRequests = binding.service;
      this.unsubscribeDurableTurnEvents = binding.unsubscribe;
    }
    return this.durableTurnRequests;
  }

  private sessionEnabledOverride?: boolean;
  private router?: FederationRouter;
  private server?: FederationGatewayWebSocketServer;
  pwf3Config?: CarrierConfig;
  readonly pwf3Policy = new ProductionPolicy();
  private productionCarrier?: CarrierConfig;
  private application?: ReturnType<typeof bindDesktopEngine>;
  private gatewayCapabilities?: FederationCapability[];
  private gatewayCheckoutV2 = false;
  private readonly legacyLinks = new Map<string, FederationGatewayConnection>();
  // A signed legacy offer permits one trial. Only a verified PWF3 session
  // makes its proof durable and prohibits future legacy reconnects.
  private pendingGatewayMigration?: string;
  private gatewayMigrated = false;
  private gatewayAutomatic = false;

  private gatewayProtocol(): FederationHealthStatus["gatewayProtocol"] {
    const negotiated = this.client
      ? { negotiated: this.client.wireVersion === 3 ? "pwf3" as const : "legacy" as const }
      : {};
    if (this.gatewayMigrated && this.gatewayAutomatic) {
      if (!this.client && this.lastConnectionFailureKind) {
        return { state: "native_unavailable", refusal: "migration_pinned" };
      }
      return { state: "native_required", ...negotiated };
    }
    if (this.gatewayMigrated) return { state: "explicit_legacy_override", ...negotiated };
    return { state: this.gatewayAutomatic && this.pendingGatewayMigration ? "native_trial" : "legacy_allowed", ...negotiated };
  }

  private migrationFailed = false;
  private carrierStartupFailed = false;

  private nativeAdminList?: readonly string[];
  private nativeAdminSet = new Set<string>();

  private nativeAdmins(config = getDesktopSettingsService().readFederationConfig()) {
    if (this.nativeAdminList !== config.nativePeerAdmins) {
      this.nativeAdminList = config.nativePeerAdmins;
      this.nativeAdminSet = new Set(this.nativeAdminList);
    }
    return this.nativeAdminSet;
  }

  private nativeManageList?: readonly string[];
  private nativeManageSet = new Set<string>();

  private nativeManagePeers(config = getDesktopSettingsService().readFederationConfig()) {
    // The config store replaces domain snapshots when settings change.
    if (config.nativeThreadManagePeers !== this.nativeManageList) {
      this.nativeManageList = config.nativeThreadManagePeers;
      this.nativeManageSet = new Set(this.nativeManageList);
    }
    return this.nativeManageSet;
  }

  private protocolMode() {
    return getDesktopSettingsService().readFederationConfig().protocolMode ?? DESKTOP_FEDERATION_PROTOCOL_MODE_DEFAULT;
  }

  private activeCarrier() {
    const mode = this.protocolMode();
    if (mode === "force_legacy" || this.carrierStartupFailed) return;
    // Explicit test carriers can exercise the transport with default settings.
    return this.pwf3Config ?? (mode === "experimental_v3" || mode === "auto" ? this.productionCarrier : undefined);
  }

  private disableCarrierForStartup() {
    this.application?.dispose();
    this.application = undefined;
    this.gatewayCapabilities = undefined;
    this.productionCarrier = undefined;
    this.carrierStartupFailed = true;
    // Key-store errors can include sensitive material. Never log their text.
    log.warn("PWF3 initialization failed. Continuing with legacy federation for this startup.");
  }

  private carrierAbort?: AbortController;
  private readonly quicUpgrade = new Pwf3QuicUpgrader();
  private reviewedStarts = new AbortController();
  private migratingPwf3Client = false;
  private replacingWithQuic = false;
  /** The route that prepared a QUIC session, so that the next walk starts there. */
  private quicRoute?: string;
  pwf3Session?: Pwf3Session;
  readonly dormerLinks = new DormerLinkFinder();
  /** This run wanted a Dormer and had none it could use. */
  private dormerWanted = false;
  /** This run started on a Dormer lacking `vpn-preference` while `prefer` was configured. */
  private dormerVpnPreferenceWanted = false;
  /** The Dormer executable path selected for this run's QUIC carrier. */
  private dormerCommandPath?: string;
  readonly pwrdrvrConnect = new PwrDrvrConnect({
    load: loadPwrDrvrConnectAccount,
    save: savePwrDrvrConnectAccount,
    openExternal: async url => { await getOptionalOwnerHostServices()?.links.openExternal(url); },
    origin: () => getDesktopSettingsService().readFederationConfig().pwrdrvrConnectOrigin?.trim() || PWRDRVR_CONNECT_ORIGIN,
    log: (message, fields) => log.info(message, fields),
  });

  /** The process that opens native QUIC links, from the operator's path or an installed Dormer. */
  private async quicCommand(): Promise<[string, ...string[]] | undefined> {
    this.dormerWanted = false;
    this.dormerVpnPreferenceWanted = false;
    this.dormerCommandPath = undefined;
    const { quicLinkPath, directConnections, vpnPreference } = getDesktopSettingsService().readFederationConfig();
    if (quicLinkPath) {
      if (path.isAbsolute(quicLinkPath)) return [quicLinkPath];
      log.warn("quic_link_path must be an absolute path. QUIC stays off.");
      return;
    }
    if (!directConnections) return;
    const dormer = await this.dormerLinks.find();
    if (dormer?.state === "ready") {
      this.dormerCommandPath = dormer.command[0];
      this.dormerVpnPreferenceWanted = !dormer.vpnPreference && vpnPreference === "prefer";
      return dormer.command;
    }
    this.dormerWanted = true;
    log.info("Direct connections stay off. No Dormer that shares pwr-link was found.", { state: dormer?.state ?? "missing" });
  }

  /** Looks again after the operator updated Dormer, and starts using it. */
  async recheckDormer() {
    const dormer = await this.dormerLinks.find(true);
    const vpnNowSupported = this.dormerVpnPreferenceWanted && dormer?.state === "ready" && dormer.vpnPreference;
    const commandChanged = this.dormerCommandPath !== undefined
      && dormer?.state === "ready"
      && dormer.command[0] !== this.dormerCommandPath;
    if (dormer?.state === "ready" && (this.dormerWanted || vpnNowSupported || commandChanged)) {
      // A second click while this restart runs must not ask for another.
      this.dormerWanted = false;
      this.dormerVpnPreferenceWanted = false;
      this.dormerCommandPath = dormer.command[0];
      await this.restart();
    }
    return dormer;
  }

  /** The identities of active Federation members, and of the gateway. Signing in to Connect is never enough. */
  private pinnedIdentities(members: boolean, gateway: boolean): ReadonlySet<string> {
    const pems = members
      ? this.store().listPeerRecords().filter(peer => peer.revokedAt === undefined && peer.status !== "revoked"
        && peer.status !== "rejected" && peer.status !== "disabled").map(peer => peer.pinnedPublicKeyPem) : [];
    if (gateway) pems.push(desktopFederationState.read("gatewayPublicKey"));
    const identities = new Set<string>();
    for (const pem of pems) {
      try {
        if (pem) identities.add(identityKeyOf(pem));
      } catch {
        // A pin that cannot be read matches nobody.
      }
    }
    return identities;
  }

  private phoneIngress?: PhoneIngress;

  /** PwrAgent Connect's phone gateway, from when it opens until it closes or changes. */
  setPhoneIngress(ingress: PhoneIngress | undefined) {
    this.phoneIngress = ingress;
    this.pwrdrvrConnect.phonesChanged();
  }

  /** Adds PwrDrvr Connect as another route. A failure leaves every other route as it was. */
  private async attachPwrDrvrConnect(mode: DesktopFederationMode, label: string, answers: boolean) {
    const carrier = this.productionCarrier;
    const { directConnections, pwrdrvrConnectPhones } = getDesktopSettingsService().readFederationConfig();
    if (!directConnections) return;
    if (!carrier || carrier !== this.activeCarrier()) return;
    const upstream = mode === "client" || mode === "dual";
    try {
      const { privateKeyPem } = await getDesktopSettingsService().getOrCreateFederationIdentityKeyPair();
      if (this.stopping || carrier !== this.productionCarrier) return;
      await this.pwrdrvrConnect.attach({
        name: label || defaultInstanceLabel(),
        roles: answers ? ["host", "viewer"] : ["viewer"],
        identityPrivateKeyPem: privateKeyPem,
        trusted: identity => this.pinnedIdentities(answers, false).has(identity),
        paired: () => this.pinnedIdentities(answers, upstream),
        answer: async (join, signal) => openRelay(join, { ...carrier, identity: await carrier.keys.loadOrCreate() }, signal),
        // Only a gateway has phones. A change of this setting restarts Federation, which ends their sessions.
        phones: () => {
          const ingress = answers && pwrdrvrConnectPhones ? this.phoneIngress : undefined;
          return ingress && { ...ingress, answer: (key, join, signal) => ingress.answer(key, join, signal, carrier.quic) };
        },
        online: () => {
          if (this.client || this.stopping) return;
          // Signing in can add a route after a Cloudflare-only walk parked.
          if (this.parked && this.connectGatewayRoute()) {
            this.parked = false;
            this.scheduleReconnect(true);
          } else this.expediteReconnect();
        },
      });
    } catch {
      // Key-store and account errors can include sensitive material.
      log.warn("PwrDrvr Connect could not start. Other routes are not affected.");
    }
  }

  // The relay cannot carry legacy traffic or pair a new member. Use the
  // same eligibility for dialing and deciding whether a retry can help.
  private connectGatewayRoute() {
    if (!this.pwrdrvrConnect.available || !this.gatewayAutomatic
      || !this.productionCarrier?.adaptClient || this.productionCarrier !== this.activeCarrier()
      || desktopFederationState.read("pendingInviteToken") || !desktopFederationState.read("gatewayPwf3Migration")) return;
    const { directConnections, pwrdrvrConnectRoute } = getDesktopSettingsService().readFederationConfig();
    return directConnections ? pwrdrvrConnectRoute ?? "fallback" : undefined;
  }

  private gatewayAttempts() {
    const attempts = orderFederationEndpointAttempts(this.configuredEndpoints);
    const route = this.connectGatewayRoute();
    if (route === "first") attempts.unshift(PWRDRVR_CONNECT_ENDPOINT);
    else if (route) attempts.push(PWRDRVR_CONNECT_ENDPOINT);
    const prepared = this.quicRoute;
    this.quicRoute = undefined;
    return prepared && attempts.includes(prepared)
      ? [prepared, ...attempts.filter(route => route !== prepared)] : attempts;
  }

  private async connectPwf3(
    options: Parameters<typeof connectFederationClient>[0],
    epoch: number,
    generation: number,
    securePairing: boolean,
    onVerified?: () => void,
    migrating = false,
  ) {
    const carrier = this.activeCarrier();
    if (!carrier?.adaptClient) return;
    const current = () => !this.stopping && this.walkEpoch === epoch && this.connectionGeneration === generation;
    if (!current()) return;
    const { gatewayInstanceId: id, gatewayPublicKeyPem: pem } = options;
    // A migrated full gateway already has a negotiated desktop capability
    // set. Carry only those operations into the reverse native direction.
    const full = this.peerRole(id) === "full";
    const migrated = full && this.gatewayCapabilities
      ? trustedPeerPin(id, pem, "full", this.gatewayCapabilities, this.receiverPermissions()).scopes : 0n;
    const manage = full && this.nativeManagePeers().has(id) ? Pwf3GrantScope.SCOPE_THREAD_MANAGE : 0n;
    const { pinScopes, requestScopes } = desktopGatewayGrants(migrated, manage);
    const admin = full && this.nativeAdmins().has(id) ? Pwf3GrantScope.SCOPE_PEER_ADMIN : 0n;
    const pin = gatewayPin(id, pem, pinScopes | admin);
    this.carrierAbort?.abort();
    const controller = new AbortController();
    this.carrierAbort = controller;
    const route = this.gatewayUrl;
    const identity = await carrier.keys.loadOrCreate();
    if (!current() || controller.signal.aborted) return;
    const features = carrier === this.productionCarrier
      && typeof carrier.features === "bigint"
      && Array.isArray(options.capabilities)
      ? (options.capabilities.includes("transport_brotli")
        ? carrier.features | Pwf3CoreFeature.CORE_ZSTD
        : carrier.features & ~Pwf3CoreFeature.CORE_ZSTD)
      : carrier.features;
    const dialOptions = {
      ...carrier, features, endpoint: options.url, pin, identity, ready: undefined,
      // Requesting a scope cannot grant it. The owner must have independently
      // named this pinned full peer and rechecks the list during dispatch.
      requestScopes: full && this.gatewayCapabilities?.includes("peer_roles_v1")
        ? requestScopes | Pwf3GrantScope.SCOPE_PEER_ADMIN : requestScopes,
      headers: options.headers,
      clientCertificate: options.clientCertificate,
      clientPrivateKey: options.clientPrivateKey,
      createSocket: options.createSocket,
      securePairing: securePairing
        || !this.configuredEndpointUrls.has(options.url)
        || !/^(http|ws):/i.test(options.url),
      pins: () => desktopFederationState.read("gatewayInstanceId") === id
        && desktopFederationState.read("gatewayPublicKey") === pem ? [pin] : [],
    };
    const prepared = await this.quicUpgrade.take(id);
    if (!current() || controller.signal.aborted) {
      prepared?.session.close();
      return;
    }
    const upgradeOptions = () => ({ ...dialOptions, scopes: dialOptions.scopes & requestScopes });
    let relay: RelayLink | undefined;
    if (!prepared && route === PWRDRVR_CONNECT_ENDPOINT) {
      relay = await this.pwrdrvrConnect.dial(identityKeyOf(pem),
        (join, signal) => openRelay(join, { ...upgradeOptions(), pin }, signal), controller.signal);
      // Close only this session. The link also carries the QUIC session that replaces it.
      const { session } = relay;
      controller.signal.addEventListener("abort", () => session.close(), { once: true });
    }
    const result = prepared ?? (relay ? { session: relay.session, closed: sessionClosed(relay.session) }
      : await dialPwf3(dialOptions, controller.signal));
    if (!result) return;
    const { session, closed } = result;
    if (!current() || controller.signal.aborted) {
      session.close();
      return;
    }
    try {
      onVerified?.();
      this.migratingPwf3Client = migrating;
      const client = carrier.adaptClient(session, {
        onEnvelope: options.onEnvelope,
      });
      carrier.ready?.(session);
      relay?.release();
      if (prepared) {
        // The gateway pins the same way for either carrier. A changed pin or a
        // stop must also reach a session that no socket of ours owns.
        const unsubscribe = carrier.subscribePins(() => session.refresh());
        const stop = () => session.close();
        controller.signal.addEventListener("abort", stop, { once: true });
        session.signal.addEventListener("abort", () => {
          unsubscribe();
          controller.signal.removeEventListener("abort", stop);
        }, { once: true });
        // A pin change while the session waited here had no listener.
        session.refresh();
        prepared.release();
      } else if (carrier.quic) {
        this.quicUpgrade.start({
          session, pin, quic: carrier.quic,
          options: upgradeOptions(),
          ...(relay ? { dial: relay.upgrade.bind(relay) } : {}),
          adopt: () => {
            if (this.stopping || this.walkEpoch !== epoch) return;
            this.quicRoute = route;
            // The gateway may have closed the old session already.
            if (this.pwf3Session === session) this.replacingWithQuic = true;
            if (this.client === client) client.close();
            else this.expediteReconnect();
          },
        });
      }
      return { client, session, closed };
    } catch (error) {
      session.close();
      throw error;
    } finally {
      this.migratingPwf3Client = false;
    }
  }
  readonly cloudflareGateway = new CloudflareGateway({
    load: loadCloudflareSetup,
    enabled: () => getDesktopSettingsService().readFederationConfig().cloudflareGatewayEnabled !== false,
    probes: (port) => this.loopbackListenPort() === port ? this.server?.securityProbes : undefined,
    connector: cloudflareConnector,
  });
  private readonly cloudflareTokenExpiry = new CloudflareTokenExpiryWatch({
    load: loadCloudflareSetup,
    enabled: () => getDesktopSettingsService().readFederationConfig().cloudflareGatewayEnabled !== false,
    changed: () => this.publishHealthChanged(),
  });

  private client?: FederationClientWebSocketClient;
  private localInstanceId?: FederationInstanceId;
  private instanceLabel?: string;
  private instanceNotes?: string;
  private localHostInfo?: FederationHostInfo;
  private factoryLocalMachineId?: string;
  private listenUrl?: string;
  private gatewayUrl?: string;
  private gatewayInstanceId?: FederationInstanceId;
  private endpointList: readonly string[] = [];
  private configuredEndpointUrls = new Set<string>();

  private get configuredEndpoints() {
    return this.endpointList;
  }

  private set configuredEndpoints(endpoints: readonly string[]) {
    // Keep exact membership independent of attempt ordering. A full failed
    // walk must not rescan the list to check every plain route.
    this.endpointList = endpoints;
    this.configuredEndpointUrls = new Set(endpoints);
  }

  private readonly endpointStatuses = new Map<
    string,
    Omit<FederationEndpointStatus, "url">
  >();
  private nativeUpdate: import("../app-server/pwf3-domain-dispatch").QueryResult<"admin.update">["typedState"] = {
    state: "pending", progress: 0,
  };

  private publishUpdate(state: typeof this.nativeUpdate.state) {
    this.nativeUpdate = { state, progress: state === "completed" ? 100 : 0 };
    this.application?.publisher.lifecycleChanged("update", this.nativeUpdate);
  }

  private localShutdownState() {
    const state = this.shutdown.phase;
    return { state, progress: state === "completed" ? 100 : 0 };
  }

  readonly shutdown = new FederationShutdown({
    localChanged: () => {
      this.application?.publisher.lifecycleChanged("shutdown", this.localShutdownState());
      this.application?.publisher.ownerChanged(this.shutdown.localNotice());
    },
    instanceId: () => this.ensureLocalInstanceId(),
    connections: () => this.router?.listConnections() ?? [],
    label: (peerId) => this.visiblePeers().find((peer) => peer.id === peerId)?.label ?? peerId,
    changed: (notices) => this.publishAgentEvent?.({
      backend: "codex",
      notification: { method: FEDERATION_SHUTDOWN_CHANGED_METHOD, params: { notices } },
    }),
  });

  connectedShutdownPeerCount(): number {
    return this.router?.listConnections().length ?? 0;
  }

  private readonly rpcByPeer = new Map<FederationInstanceId, FederationRpcEndpoint>();
  // A dual host can keep many downstream RPCs throughout an upstream outage.
  // After the first sweep only endpoints opened since then need another check.
  private readonly rpcsOpenedDuringOutage = new Set<FederationInstanceId>();
  // Windows resolve independent adapters. Only share pending compatibility
  // reads within one endpoint lifetime, including the origin hydration await.
  private readonly pendingReadsByRpc = new WeakMap<FederationRpcEndpoint, Map<string, Promise<AppServerReadThreadResponse>>>();
  private directory = new OwnerDirectory();
  private readonly directorySenders = new WeakMap<FederationRouterConnection, ReturnType<typeof LegacyV2Engine.directory>>();
  private readonly pendingTerminalRecovery = new Map<string, {
    peer: string; session: string; via: string; timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly routeRevisions = new Map<string, { link: FederationRouterConnection; upstream?: string; revision: string; transit?: string }>();
  private readonly relayWeight = relayWeight();
  private readonly routeRanks = new WeakMap<FederationPeerSummary, RouteRank>();
  private readonly advertisedRevision = new WeakMap<FederationPeerSummary, string>();
  private readonly advertisedSupport = new WeakMap<FederationPeerSummary, PeerDirectoryEntry>();
  private readonly peerDirectoryReceivers = new LegacyDirectoryReceivers();
  private readonly arrangementBootstrap = new FederationMergeBootstrap<StarMapArrangementEntry>();
  private readonly arrangementBootstrapCursors = new Map<string, FederationBootstrapCursor>();
  private readonly turnInputAttachmentReceiver =
    new FederationTurnInputAttachmentReceiver();
  private readonly remotePeerDirectory = new Map<
    FederationInstanceId,
    FederationPeerSummary
  >();
  /** Latest complete peer directory received from each direct advertising peer. */
  private readonly remotePeerDirectoriesBySource = new Map<
    FederationInstanceId,
    Map<FederationInstanceId, FederationPeerSummary>
  >();
  /** Legacy test-harness directory sources injected without a transport sourcePeerId. */
  private readonly syntheticPeerDirectorySources = new Set<FederationInstanceId>();
  /** Authenticated direct relay peer (`viaPeerId`) for each relayed peer in `remotePeerDirectory`. */
  private readonly remotePeerRoutes = new Map<
    FederationInstanceId,
    FederationInstanceId
  >();
  /** Winning directory source for every entry in `remotePeerDirectory` (connected or offline), for full split horizon. */
  private readonly remotePeerSources = new Map<
    FederationInstanceId,
    FederationInstanceId
  >();
  /** Recently closed direct or relayed peer connections, kept in insertion order for O(1) amortized expiry pruning when rejecting echoes from pre-split-horizon dual hubs. */
  private readonly recentPeerDisconnects = new Map<
    FederationInstanceId,
    { disconnectedAt: number; lastConnectedAt?: number; direct: boolean }
  >();
  /** Connected default profiles that share a host label with a legacy peer. */
  private connectedDefaultLabels?: { byPeer: Map<string, string>; counts: Map<string, number> };
  /**
   * The role each directly connected peer assigns this instance, as it last
   * said. Only the upstream gateway's entry decides containment
   * (recordAssignedRole); the rest are shown to the operator and agents.
   */
  private readonly assignedRoles = new Map<FederationInstanceId, FederationPeerRole>();
  /** Short names for every instance; the root gateway generates them. */
  private readonly shortNames = new FederationShortNameCoordinator({
    readMeta: () => isAppStateInitialized()
      ? desktopFederationState.read("shortNames") ?? ""
      : undefined,
    writeMeta: (value) => {
      if (isAppStateInitialized()) {
        desktopFederationState.write("shortNames", value);
      }
    },
    isCoordinator: () => this.actsAsCelestialCoordinator(),
    listInstances: () => this.shortNameInstances(),
    generate: async (plan) => await generateFederationShortNames({
      plan,
      generate: async (params) =>
        await getDesktopBackendRegistry().generateStructuredObject({
          ...params,
          helper: "federation_instance_names",
        }),
    }),
    broadcast: (entries, excludePeerId) =>
      this.broadcastShortNames(entries, excludePeerId),
    sendTo: (peerId, entries) => this.sendShortNames(peerId, entries),
    publishChanged: () => this.publishShortNamesChanged(),
    log: (message, fields) => log.info(message, fields),
  });
  /** Lazily loaded from state.db meta; authoritative copy on the gateway. */
  private celestialAssignments?: Map<
    FederationInstanceId,
    CelestialIconAssignment
  >;
  private readonly publishedPeerStatuses = new Map<
    FederationInstanceId,
    {
      status: FederationConnectionState;
      unavailableReason?: string;
      label?: string;
      profileName?: string;
    }
  >();
  private publishAgentEvent?: RendererEventSink["agentEvent"];
  private publishEnvironmentSetupProgress?: (
    event: CodexEnvironmentSetupProgressEvent,
  ) => void;
  private ptyService?: FederationPtyService;
  private services?: FederationServices;
  private readonly serviceForwarder = new FederationServiceForwarder();
  private readonly outpostSync = new OutpostModelSync(async (peer, rows) => {
    if (!this.canProvisionOutpost(peer)) return "failed";
    const native = this.application?.client(peer);
    if (native) return await requestNativeOutpostModels(native, rows);
    return await this.rpcFor({ scope: "remote", instanceId: peer }).request({
      method: OUTPOST_SYNC_METHOD, params: rows, timeoutMs: 10_000,
    });
  }, () => this.publishHealthChanged());

  private readonly outpostModelProxyManager = new OutpostModelProxyManager({
    readConfigs: () => this.readConfiguredOutpostModelProxies(),
    readRawConfigs: () => {
      try {
        return getDesktopSettingsService().resolveOutpostModelProxies?.() ?? [];
      } catch {
        return [];
      }
    },
    readFederationMode: () => this.readRuntimeConfig().mode,
    readPlaceholder: (proxyId) =>
      getDesktopSettingsService().readOutpostModelProxyPlaceholder(proxyId),
    readPlaceholders: () =>
      getDesktopSettingsService().prepareOutpostModelProxyPlaceholders(true, this.enrolledOutposts()),
    sync: (byPeer) => this.syncOutpostProxies(byPeer),
    provisioning: (peer, id) => this.outpostSync.snapshot(peer, id),
    resolveApiKey: (proxy) =>
      getDesktopSettingsService().resolveOutpostModelProxyApiKey(proxy),
    readFederationGate: () => this.readOutpostModelProxyGate(),
    authorizePeer: (peerId) => this.authorizeOutpostModelProxyPeer(peerId),
    log: (event, fields) => log.info("outpost model proxy", { event, ...fields }),
    onStatusChanged: () => this.publishHealthChanged(),
  });
  private readonly serviceViews = new Map<number, ServiceView>();
  private readonly serviceDiscovery = new Map<string, ServiceDiscovery>();
  private readonly listCancellations = new Map<number, Set<() => void>>();
  private readonly pendingServiceLists = new Map<string, {
    source?: AbortSignal;
    abort: AbortController;
    promise: Promise<ThreadService[]>;
    waiters: number;
  }>();
  private releaseWorktreeTerminalOwner?: () => void;
  private filePushReceiver?: FederationFilePushReceiver;
  private threadHandoffService?: ThreadInstanceHandoffService;
  private continuationHandoffBackend?: ContinuationHandoffBackend;
  private readonly messagingFileReceipts = new FederationFilePushReceipts();
  private readonly handoffFileReceipts = new Map<string, { peerId: string; sizeBytes: number; sha256: string }>();
  private readonly remotePtyEventListeners = new Set<
    (event: FederationPtyStreamEvent) => void
  >();
  private readonly remoteBackendEventListeners = new Set<
    (event: AgentEvent) => void | Promise<void>
  >();
  private readonly peerStatusListeners = new Set<(instanceId: FederationInstanceId, status: FederationConnectionState) => void>();
  private readonly peerLabelListeners = new Set<() => void>();
  private readonly listenerStartedListeners = new Set<() => void>();
  private readonly desiredEventSubscriptions = new Map<
    string,
    Map<FederationInstanceId, DesiredEventSubscription>
  >();
  private readonly incomingEventSubscriptions = new Map<
    FederationInstanceId,
    IncomingEventSubscription
  >();
  /**
   * Peers whose directory sets this viewer watches. `live` means the owner
   * acknowledged the current subscription; `generation` moves whenever what
   * the viewer may assume about that peer's directory set changes. `release`
   * ends the watch once the menus stop asking about the peer.
   */
  private readonly directorySetWatches = new Map<
    FederationInstanceId,
    { generation: number; live: boolean; release: ReturnType<typeof setTimeout> }
  >();
  /** Shared by every watch, so a watch started later never reuses a generation. */
  private directorySetGeneration = 0;
  /**
   * Owners whose To-do feed a view follows. `route` is the peer the owner's
   * last `todo_feed` acknowledgement arrived through. It is cleared when the
   * owner's status changes, and it counts only while envelopes to the owner
   * still leave through that peer.
   */
  private readonly todoFeedWatches = new Map<FederationInstanceId, { route?: FederationInstanceId }>();
  private lastPublishedTodoFeed?: { epoch: string; revision: number };
  private readonly sentNavigationSubscriptions = new Set<FederationInstanceId>();
  private readonly desiredEventStreams = new Map<FederationInstanceId, { id: string; fullNavigation: boolean }>();
  private readonly receivedEventStreams = new Map<FederationInstanceId, {
    epoch: string;
    sequence: number;
    accounting: FederationAccountingStream;
  }>();
  private readonly nativeEventSubscriptions = new NativeEventSubscriptionManager({
    onStreamReady: peerId => {
      if (!this.receivedEventStreams.has(peerId)) {
        this.receivedEventStreams.set(peerId, {
          epoch: randomUUID(), sequence: 0, accounting: new FederationAccountingStream(),
        });
      }
    },
    onStreamCleared: peerId => {
      this.receivedEventStreams.delete(peerId);
    },
    onEvent: event => {
      // Native transcript deltas have already passed the owner's flush window.
      this.publishReceivedBackendEvent(event, isStreamingDeltaMethod(event.notification.method));
    },
  });
  private readonly relayedEventSubscriptions = new Map<
    string,
    RelayedEventSubscription
  >();
  private readonly subscribersViaRelay = new Map<FederationInstanceId, Set<FederationInstanceId>>();
  private readonly transcriptSubscribers = new TranscriptSubscribers();
  private ownerText?: ReturnType<typeof ownerCapabilities>["transcripts"]["stream"];
  private readonly localEventStream = new StreamingDeltaCoalescer((event) => this.broadcastLocalBackendEvent(event));
  private unsubscribeLocalBackendEvents?: () => void;
  private readonly restarts = new FederationRestartCoalescer(() => this.restartNow());
  private remoteThreadSummaryCache: RemoteThreadSummaryCache | undefined;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private accessRefreshTimer?: ReturnType<typeof setTimeout>;
  private signInExpiryTimer?: ReturnType<typeof setTimeout>;
  /**
   * Dialing stopped on a failure no retry can fix: a lapsed Cloudflare sign-in
   * or a credential Cloudflare refused, on the only eligible route.
   * A runtime restart or a newly available Connect route resumes dialing.
   */
  private parked = false;
  // The dial promise owns this token. Its finally cannot clear a newer dial.
  private connectionAttempt?: symbol;
  private reconnectAttempt = 0;
  private readonly connectionFailureLog = new FederationConnectionFailureLog();
  // Per-client completion fence; separate from the whole endpoint walk epoch.
  private connectionGeneration = 0;
  /** Bumped only by stop(), so an in-flight endpoint walk can detect teardown. */
  private walkEpoch = 0;
  private lastConnectedAt?: number;
  private stopping = true;
  private blobLifetime = new AbortController();
  private lastConnectionError?: string;
  private lastConnectionFailureKind?: "auth" | "access" | "replaced" | "transport";
  private readonly cloudflareJwtVerifier = new CloudflareAccessJwtVerifier();
  private readonly cloudflareVerificationTargetCache =
    new CloudflareAccessVerificationTargetCache({ warn: message => log.warn(message) });
  private pairingSessions?: FederationPairingSessions;
  private cloudflareSignInRequiredEndpoint?: string;
  private cloudflareSignInPending = false;
  private cloudflareSignInExpiring?: { endpoint: string; expiresAt: number };
  /** Peer ids the gateway recently flagged for duplicate-identity churn. */
  private readonly duplicateIdentitySuspectedAt = new Map<
    FederationInstanceId,
    number
  >();
  /**
   * Per-peer wire counters, fed by the transports' envelope taps.
   * Deliberately a runtime-lifetime field (not reset in stop/restart):
   * the operator's baseline-vs-optimized comparison spans reconnects.
   */
  private readonly transferLedger = new FederationTransferLedger();
  private readonly activityLedger = new FederationActivityLedger();
  private readonly liveSessions = new Pwf3LiveSessions();
  private readonly pwf3Observability = new Pwf3ObservabilityHub({
    sessions: this.liveSessions,
    readOtlpSettings: () => {
      const saved = getDesktopSettingsService().readObservabilityConfig();
      return { enabled: saved.otlpEnabled, endpoint: saved.otlpEndpoint, intervalMs: saved.otlpIntervalMs };
    },
    onWireTransfer: (info) => {
      this.transferLedger.record(info);
      this.activityLedger.recordPwf3Frame(info);
    },
    appendAudit: (entry) => {
      if (isAppStateInitialized()) {
        this.store().appendAudit(entry);
      }
    },
    countLegacyConnections: () =>
      (this.server?.activeConnectionCount() ?? 0)
      + (this.client && !this.pwf3Session ? 1 : 0),
    readPeerIdentity: (peerId) => {
      const advertised = this.remotePeerDirectory.get(peerId);
      const stored = this.safeGetStoredPeer(peerId);
      const host = (advertised && this.remotePeerSources.get(peerId) === peerId
        ? advertised.host
        : undefined) ?? stored?.host ?? advertised?.host;
      if (!host?.appVersion && !host?.build) return undefined;
      return { appVersion: host.appVersion, build: host.build };
    },
    isStopping: () => this.stopping,
  });
  private gatewayListenerError?: string;

  setAgentEventPublisher(publisher: RendererEventSink["agentEvent"]): void {
    this.publishAgentEvent = publisher;
  }

  setEnvironmentSetupProgressPublisher(
    publisher: (event: CodexEnvironmentSetupProgressEvent) => void,
  ): void {
    this.publishEnvironmentSetupProgress = publisher;
  }

  onRemoteBackendEvent(
    listener: (event: AgentEvent) => void | Promise<void>,
  ): () => void {
    this.remoteBackendEventListeners.add(listener);
    return () => {
      this.remoteBackendEventListeners.delete(listener);
    };
  }

  /**
   * Watch a peer's directory set. Returns the watch generation once the owner
   * has acknowledged the watch, else undefined. An index read that began
   * under a generation still reflects the owner's directory set while the
   * generation is unchanged: it moves on every announced change, peer status
   * change and re-sent subscription. An owner without
   * `navigation_directory_set_events` is never watched. Each call keeps the
   * watch for another `DIRECTORY_SET_WATCH_IDLE_MS`.
   */
  watchRemoteDirectorySet(instanceId: FederationInstanceId): { generation: number } | undefined {
    if (!isFederationInstanceId(instanceId)) {
      return undefined;
    }
    const target = { scope: "remote", instanceId } as const;
    const peer = this.connectedPeerTargets().find((candidate) => candidate.target.instanceId === instanceId);
    if (
      !peer
      || !this.remoteTargetSupportsCapability(target, "navigation_directory_set_events")
      || !this.remoteTargetSupportsCapability(target, "event_subscriptions")
    ) {
      return undefined;
    }
    let watch = this.directorySetWatches.get(instanceId);
    if (watch) {
      watch.release.refresh();
    } else {
      const release = setTimeout(() => {
        this.directorySetWatches.delete(instanceId);
        this.sendDirectorySetSubscriptions();
      }, DIRECTORY_SET_WATCH_IDLE_MS);
      release.unref?.();
      watch = { generation: ++this.directorySetGeneration, live: false, release };
      this.directorySetWatches.set(instanceId, watch);
      this.sendDirectorySetSubscriptions();
    }
    const native = this.nativeWatches.get(instanceId)?.get("directory_set");
    const current = native ? native.hasBase && native.acknowledged && !native.signal?.aborted : watch.live;
    return current ? { generation: watch.generation } : undefined;
  }

  /** What was read before this point may miss a change. */
  private moveDirectorySetWatch(instanceId: FederationInstanceId): void {
    const watch = this.directorySetWatches.get(instanceId);
    if (watch) watch.generation = ++this.directorySetGeneration;
  }

  private sendDirectorySetSubscriptions(): void {
    this.setEventSubscriptions(
      DIRECTORY_SET_EVENT_CONSUMER_ID,
      [...this.directorySetWatches.keys()].map((sourceInstanceId) => ({
        sourceInstanceId,
        eventClasses: ["directory_set" as const],
        // The class is threadless (`eventMatchesThreadSelection`). An empty
        // selection leaves the merged legacy selection, which an older relay
        // applies to every class, exactly as the other consumers made it.
        threadSelection: { kind: "threads" as const, threads: [] },
      })),
    );
  }

  /** Nothing read before this point may be trusted until the owner acknowledges again. */
  private unacknowledgeDirectorySetWatch(instanceId: FederationInstanceId): void {
    const watch = this.directorySetWatches.get(instanceId);
    if (watch) {
      watch.generation = ++this.directorySetGeneration;
      watch.live = false;
    }
  }

  setEventSubscriptions(
    consumerId: string,
    subscriptions: readonly FederationEventSubscription[],
  ): FederationEventSubscription[] {
    const priorConsumer = this.desiredEventSubscriptions.get(consumerId);
    const normalized = new Map<
      FederationInstanceId,
      DesiredEventSubscription
    >();
    for (const subscription of subscriptions) {
      if (!isFederationInstanceId(subscription.sourceInstanceId)) continue;
      const eventClasses = subscription.eventClasses.filter(isFederationEventClass);
      if (eventClasses.length === 0) continue;
      const current = normalized.get(subscription.sourceInstanceId);
      normalized.set(subscription.sourceInstanceId, mergeEventSubscription(current, {
        eventClasses: new Set(eventClasses),
        threadSelection: normalizeFederationThreadSelection(subscription.threadSelection),
        eventClassSelections: normalizeEventClassSelections(eventClasses, subscription.eventClassSelections),
      }));
    }
    const affected = new Set([...(priorConsumer?.keys() ?? []), ...normalized.keys()]);
    const previous = this.aggregateDesiredEventSubscriptions(affected);
    if (normalized.size > 0) {
      this.desiredEventSubscriptions.set(consumerId, normalized);
    } else {
      this.desiredEventSubscriptions.delete(consumerId);
    }
    const next = this.aggregateDesiredEventSubscriptions(affected);
    for (const sourceInstanceId of affected) {
      if (
        equalEventSubscriptions(previous.get(sourceInstanceId), next.get(sourceInstanceId))
      ) {
        // A renderer can already cover this chat's entire selection. Its
        // marker subscription carries no approval bodies for the chat.
        if (!consumerId.startsWith("renderer:")
          && (priorConsumer?.get(sourceInstanceId)?.eventClasses.has("pending_requests")
            || normalized.get(sourceInstanceId)?.eventClasses.has("pending_requests"))) {
          this.nativePendingRequests.followedChanged(sourceInstanceId);
        }
        continue;
      }
      this.sendDesiredEventSubscription(
        sourceInstanceId,
        next.get(sourceInstanceId) ?? {
          eventClasses: new Set(),
          threadSelection: { kind: "threads", threads: [] },
        },
      );
    }
    return [...normalized].map(([sourceInstanceId, subscription]) => ({
      sourceInstanceId,
      eventClasses: [...subscription.eventClasses],
      threadSelection: subscription.threadSelection,
      ...(subscription.eventClassSelections ? { eventClassSelections: subscription.eventClassSelections } : {}),
    }));
  }

  setRendererEventSubscriptions(
    webContentsId: number,
    consumerId: "remote-window" | "star-map" | "thread-view" | "action-inbox" | `queue-projection:${string}`,
    subscriptions: readonly FederationEventSubscription[],
  ): FederationEventSubscription[] {
    const key = `renderer:${webContentsId}:${consumerId}`;
    if (subscriptions.length && !this.desiredEventSubscriptions.has(key)
      && this.desiredEventSubscriptions.size >= 256) {
      throw new Error("Federation event consumer admission is full. Close another view and retry.");
    }
    if (Buffer.byteLength(JSON.stringify(subscriptions)) > 252 * 1024) {
      throw new Error("Federation event selection exceeds its byte budget.");
    }
    return this.setEventSubscriptions(
      key,
      subscriptions,
    );
  }

  /**
   * A native window owns only source-wide row invalidations. Scheduled
   * actions, detail, and Star Map interests belong to their
   * mounted renderer consumers, not to the lifetime of the native window.
   */
  setRemoteWindowEventSubscription(
    webContentsId: number,
    sourceInstanceId: FederationInstanceId,
    capabilities: readonly FederationCapability[],
  ): FederationEventSubscription[] {
    return this.setRendererEventSubscriptions(
      webContentsId,
      "remote-window",
      [{
        sourceInstanceId,
        eventClasses: (["navigation"] as const).filter((eventClass) =>
          eventClassAllowedByCapabilities(eventClass, capabilities)
        ),
        threadSelection: { kind: "all" },
      }],
    );
  }

  clearRendererEventSubscriptions(
    webContentsId: number,
    consumerId?: "remote-window" | "star-map" | "thread-view" | "action-inbox" | `queue-projection:${string}`,
  ): void {
    const prefix = `renderer:${webContentsId}:`;
    if (consumerId) {
      this.setEventSubscriptions(`${prefix}${consumerId}`, []);
      return;
    }
    for (const key of [...this.desiredEventSubscriptions.keys()]) {
      if (key.startsWith(prefix)) {
        this.setEventSubscriptions(key, []);
      }
    }
  }

  rendererWantsRemoteEvent(
    webContentsId: number,
    sourceInstanceId: FederationInstanceId,
    eventClass: FederationEventClass,
    event?: AgentEvent,
  ): boolean {
    const prefix = `renderer:${webContentsId}:`;
    for (const [consumerId, subscriptions] of
      this.desiredEventSubscriptions) {
      const subscription = subscriptions.get(sourceInstanceId);
      // A transcript stream can also carry navigation events for another
      // window. Its recovery invalidates both consumers' owner projections.
      const subscriptionClass = event?.notification.method === "federation/eventStream/changed"
        && subscription?.eventClasses.has("navigation") ? "navigation" : eventClass;
      if (
        consumerId.startsWith(prefix)
        // The inbox reads a changed owner's queues again. Its own markers reach
        // the window, so every other owner's thread events must not follow.
        && consumerId !== `${prefix}action-inbox`
        && subscription?.eventClasses.has(subscriptionClass)
        && (!event || subscriptionClass === "star_map" || eventMatchesThreadSelection(
          event, subscriptionClass, selectionForEventClass(subscription, subscriptionClass),
        ))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Fires whenever any peer's connection status changes. Used by the
   * application menu to keep its Remote Instances listing current.
   */
  onPeerStatusChanged(listener: (instanceId: FederationInstanceId, status: FederationConnectionState) => void): () => void {
    this.peerStatusListeners.add(listener);
    return () => {
      this.peerStatusListeners.delete(listener);
    };
  }

  /**
   * Fires whenever any peer's displayed label changes without a connectivity
   * transition — a short-name update, or a peer directory replacement or
   * reconnect that renames an already-connected peer (including replacing the
   * initial "Gateway" fallback with the gateway's advertised label).
   */
  onPeerLabelsChanged(listener: () => void): () => void {
    this.peerLabelListeners.add(listener);
    return () => {
      this.peerLabelListeners.delete(listener);
    };
  }

  onListenerStarted(listener: () => void): () => void {
    this.listenerStartedListeners.add(listener);
    return () => {
      this.listenerStartedListeners.delete(listener);
    };
  }

  connectedPeerTargets(options?: { factory?: boolean }): Array<{
    factoryRoute?: "legacy" | "contained" | "pwf3";
    target: FederationRemoteTarget;
    label: string;
    /**
     * `label` with the federation's short name for the machine, for window
     * titles and the Remote Instances menu. Absent when the machine has no
     * short name. `label` stays the full name for tooltips and agents.
     */
    shortLabel?: string;
    capabilities: FederationCapability[];
    navigationQueryProtocol?: 2;
  }> {
    const peers = this.visiblePeers().filter((peer) => peer.status === "connected");
    const defaults = new Set(peers.filter(peer => peer.profileName === "default").map(peer => peer.label));
    return peers.map((peer) => {
      const shortLabel = this.shortNames.shortLabelFor(peer.id, peer.label);
      return {
        target: { scope: "remote", instanceId: peer.id },
        ...formatFederationPeerTargetLabels({ ...peer, shortLabel }, label => defaults.has(label)),
        capabilities: [...peer.capabilities],
        ...(options?.factory ? this.factoryRoute(peer) : {}),
        navigationQueryProtocol: peer.navigationQueryProtocol,
      };
    });
  }

  private factoryRoute(peer: { id: FederationInstanceId; permissionRole?: FederationPeerRole; capabilities: readonly FederationCapability[] }) {
    const factoryRoute = this.assignedRoles.get(peer.id) === "contained" || peer.permissionRole === "contained"
      ? "contained" : this.isNativePeerRoute(peer.id) ? "pwf3" : "legacy";
    const capabilities = factoryRoute === "pwf3"
      ? [...factoryPeerCapabilities(peer.id, peer.capabilities, this.application?.navigation(peer.id)?.directory?.peers.get(peer.id))]
      : peer.capabilities.filter(cap => cap !== "factory_verify_retry");
    return { factoryRoute, capabilities } as const;
  }

  /** Connected computers a phone paired here cannot fully reach, and why. */
  phoneOmissions(): { label: string; reason: ConnectOmission }[] {
    return this.connectedPeerTargets().flatMap(({ target: { instanceId }, label }) => {
      const direct = this.router?.getConnection(instanceId);
      const contribution = this.connectBridge.contribution(instanceId);
      if (contribution === "open") return [];
      const reason: ConnectOmission = !direct ? "relayed" : direct.wireVersion !== 3 ? "protocol"
        : contribution === "list" ? "read-only" : contribution === "access" ? "access" : "update";
      return [{ label, reason }];
    });
  }

  /** Non-revoked enrolled and relayed peers with current connection status. */
  listVisiblePeers(): Array<{
    instanceId: string;
    label: string;
    status: FederationPeerSummary["status"];
    capabilities: FederationCapability[];
  }> {
    try {
      const peers = this.visiblePeers().filter((peer) => peer.status !== "revoked");
      const defaults = new Set(peers.filter((peer) => peer.profileName === "default").map((peer) => peer.label));
      return peers.map((peer) => {
        const shortLabel = this.shortNames.shortLabelFor(peer.id, peer.label);
        const formatted = formatFederationPeerTargetLabels({ ...peer, shortLabel }, (label) => defaults.has(label));
        return {
          instanceId: peer.id,
          label: formatted.shortLabel ?? formatted.label,
          status: peer.status,
          capabilities: [...peer.capabilities],
        };
      });
    } catch {
      return [];
    }
  }

  /** Local host hardware/containment metadata for Factory multi-host placement. */
  localPlacementHostInfo(): {
    instanceId: string;
    machineId?: string;
    isOutpost: boolean;
    effectiveRole: FederationPeerRole;
    isContainedOutpost: boolean;
    isAlwaysOn: boolean;
    isInteractive: boolean;
    cpuCount?: number;
    platform?: string;
  } {
    const host = this.localHostInfo;
    const machineId = this.factoryLocalMachineId ?? host?.machineId;
    const isOutpost = host?.outpost?.kind === "outpost";
    const effectiveRole: FederationPeerRole = localMemberRole();
    const isContainedOutpost = isOutpost && effectiveRole === "contained";
    const isAlwaysOn = isOutpost || !process.versions.electron;
    const isInteractive = !isAlwaysOn && Boolean(process.versions.electron);
    return {
      instanceId: this.knownLocalInstanceId() ?? "local",
      ...(machineId ? { machineId } : {}),
      isOutpost,
      effectiveRole,
      isContainedOutpost,
      isAlwaysOn,
      isInteractive,
      ...(host?.cpuCount !== undefined ? { cpuCount: host.cpuCount } : {}),
      ...(host?.platform ? { platform: host.platform } : {}),
    };
  }

  /**
   * Non-revoked Federation peers with hardware, Outpost, and containment
   * metadata for Factory multi-host placement (including Contained Outposts,
   * which a full Refinery host may dispatch untrusted workloads onto).
   */
  listFactoryPlacementPeers(): Array<{
    instanceId: string;
    label: string;
    status: FederationPeerSummary["status"];
    capabilities: FederationCapability[];
    machineId?: string;
    isOutpost: boolean;
    effectiveRole: FederationPeerRole;
    isContainedOutpost: boolean;
    isAlwaysOn: boolean;
    isInteractive: boolean;
    cpuCount?: number;
    platform?: string;
  }> {
    try {
      const peers = this.visiblePeers().filter((peer) => peer.status !== "revoked");
      const defaults = new Set(peers.filter((peer) => peer.profileName === "default").map((peer) => peer.label));
      return peers.map((peer) => {
        const shortLabel = this.shortNames.shortLabelFor(peer.id, peer.label);
        const formatted = formatFederationPeerTargetLabels({ ...peer, shortLabel }, (label) => defaults.has(label));
        const host = peer.host;
        const isOutpost = host?.outpost?.kind === "outpost";
        const effectiveRole: FederationPeerRole =
          this.assignedRoles.get(peer.id) === "contained" || peer.permissionRole === "contained"
            ? "contained"
            : "full";
        const isContainedOutpost = isOutpost && effectiveRole === "contained";
        const isAlwaysOn = isOutpost;
        const isInteractive = !isOutpost && (host?.platform === "darwin" || host?.platform === "win32");
        return {
          instanceId: peer.id,
          label: formatted.shortLabel ?? formatted.label,
          status: peer.status,
          capabilities: effectiveRole === "full" && peer.status === "connected"
            ? [...factoryPeerCapabilities(peer.id, peer.capabilities, this.application?.navigation(peer.id)?.directory?.peers.get(peer.id))]
            : [...peer.capabilities],
          ...(host?.machineId ? { machineId: host.machineId } : {}),
          isOutpost,
          effectiveRole,
          isContainedOutpost,
          isAlwaysOn,
          isInteractive,
          ...(host?.cpuCount !== undefined ? { cpuCount: host.cpuCount } : {}),
          ...(host?.platform ? { platform: host.platform } : {}),
        };
      });
    } catch {
      return [];
    }
  }

  assertRemoteNavigationQueryProtocol(
    target: FederationRemoteTarget,
  ): void {
    const id = target.instanceId;
    if (id === this.localInstanceId) throw this.peerUnavailable(id);
    const direct = this.router?.getConnection(id);
    const peer = direct ? { status: "connected", navigationQueryProtocol: direct.navigationQueryProtocol }
      : this.navigationPeer(id);
    // Remembered metadata is not a protocol negotiation. During reconnect the
    // peer may still carry the previous process's capabilities.
    if (!peer || peer.status !== "connected") {
      throw this.peerUnavailable(target.instanceId);
    }
    if (peer.navigationQueryProtocol !== 2) {
      throw this.navigationUpgradeRequired(target.instanceId);
    }
  }

  remoteTargetSupportsCapability(
    target: FederationRemoteTarget,
    capability: FederationCapability,
  ): boolean {
    const id = target.instanceId;
    const direct = this.router?.getConnection(id);
    if (direct) return direct.capabilities.includes(capability);
    // Match visiblePeers' precedence using only the requested peer's records.
    if (id === this.localInstanceId || !isFederationInstanceId(id)) return false;
    let stored: FederationPeerSummary | undefined;
    try {
      stored = this.store().getPeer(id);
    } catch {
      stored = undefined;
    }
    const peer = this.resolveEffectivePeer(
      id,
      stored,
      this.remotePeerDirectory.get(id),
      undefined,
    );
    return peer?.status === "connected" && peer.capabilities.includes(capability);
  }

  /** A toolbar toggle belongs to this process, never the shared profile settings. */
  async setEnabledForSession(enabled: boolean): Promise<void> {
    // A settings-driven restart may already be running. Apply this choice after
    // it finishes so restart() cannot coalesce away the operator's toggle.
    await this.restarts.pending()?.catch(() => undefined);
    this.sessionEnabledOverride = enabled;
    await this.restart();
  }

  async restart(): Promise<void> {
    // Startup reads config before asynchronous host/key/lease work. A later
    // request may carry an invite or mode change that startup has not seen.
    // Coalesce requests into another pass, and await all passes before returning.
    return await this.restarts.request();
  }

  /** Resolves once any start or restart already in flight has finished, without starting another. */
  async whenRestartSettled(): Promise<void> {
    await this.restarts.pending()?.catch(() => undefined);
  }

  /** The start or restart passes in flight, rejecting if one fails, without starting another. */
  pendingRestart(): Promise<void> | undefined {
    return this.restarts.pending();
  }

  async stop(): Promise<void> {
    this.pendingGatewayMigration = undefined;
    await this.stopTransport();
  }

  private async stopTransport(): Promise<void> {
    this.reviewedStarts.abort();
    this.reviewedStarts = new AbortController();
    this.stopping = true;
    const cloneDrain = this.remoteProjectService?.drainClones();
    this.ownerText?.flush();
    this.localEventStream.flush();
    this.blobLifetime.abort(new Error("Federation stopped."));
    this.parked = false;
    this.shortNames.dispose();
    this.cloudflareTokenExpiry.stop();
    await this.cloudflareGateway.stop();
    this.outpostSync.reset();
    await this.outpostModelProxyManager.stop();
    this.connectionAttempt = undefined;
    for (const peer of this.shutdown.snapshot()) this.shutdown.disconnected(peer.instanceId);
    this.carrierAbort?.abort();
    this.quicUpgrade.stop();
    this.quicRoute = undefined;
    this.pwrdrvrConnect.detach();
    this.replacingWithQuic = false;
    this.pwf3Session = undefined;
    this.liveSessions.clear();
    this.viewerObservationGate.clear();
    this.pwf3Observability.stop();
    this.legacyLinks.clear();
    this.gatewayCheckoutV2 = false;
    this.migrationFailed = false;
    this.application?.dispose();
    this.application = undefined;
    this.gatewayCapabilities = undefined;
    this.productionCarrier = undefined;
    this.connectionGeneration += 1;
    this.walkEpoch += 1;
    const previouslyConnectedPeerIds = new Set<FederationInstanceId>();
    if (isAppStateInitialized()) {
      for (const peer of this.visiblePeers()) {
        if (peer.status === "connected") {
          previouslyConnectedPeerIds.add(peer.id);
        }
      }
    } else {
      for (const connection of this.router?.listConnections() ?? []) {
        previouslyConnectedPeerIds.add(connection.peerId);
      }
      for (const [peerId, peer] of this.remotePeerDirectory) {
        if (peer.status === "connected") {
          previouslyConnectedPeerIds.add(peerId);
        }
      }
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    clearTimeout(this.accessRefreshTimer);
    this.accessRefreshTimer = undefined;
    clearTimeout(this.signInExpiryTimer);
    this.signInExpiryTimer = undefined;
    this.unsubscribeLocalBackendEvents?.();
    this.unsubscribeLocalBackendEvents = undefined;
    this.ownerText?.flush();
    this.localEventStream.flush();
    this.unsubscribeDurableTurnEvents?.();
    this.unsubscribeDurableTurnEvents = undefined;
    this.durableTurnRequests = undefined;
    this.remoteThreadSummaryCache?.dispose();
    this.remoteThreadSummaryCache = undefined;
    this.directory.dispose();
    this.routeRevisions.clear();
    for (const key of this.pendingTerminalRecovery.keys()) this.dropTerminalRecovery(key);
    this.peerDirectoryReceivers.clear();
    this.arrangementBootstrap.invalidate();
    this.arrangementBootstrapCursors.clear();
    // Owner shutdown kills every remote session immediately, mirroring how
    // the local panel's shells die with the app.
    await this.filePushReceiver?.dispose().catch((error) => {
      log.warn("Could not clean up incoming file transfers", error);
    });
    this.filePushReceiver = undefined;
    await this.messagingAttachmentExports.reset();
    this.threadHandoffService = undefined;
    this.handoffFileReceipts.clear();
    this.messagingFileReceipts.clear();
    this.serviceViews.clear();
    for (const discovery of this.serviceDiscovery.values()) discovery.servers?.abort.abort();
    this.serviceDiscovery.clear();
    for (const waiters of this.listCancellations.values()) {
      for (const cancel of waiters) cancel();
    }
    this.listCancellations.clear();
    this.pendingServiceLists.clear();
    this.serviceForwarder.dispose();
    this.services?.dispose();
    this.services = undefined;
    this.releaseWorktreeTerminalOwner?.();
    this.releaseWorktreeTerminalOwner = undefined;
    await this.ptyService?.disposeAll();
    this.ptyService = undefined;
    this.client?.close();
    this.client = undefined;
    await this.server?.stop();
    this.server = undefined;
    this.router = undefined;
    this.listenUrl = undefined;
    this.gatewayUrl = undefined;
    this.checkoutRoster = undefined;
    this.checkoutMembers.clear();
    this.checkoutDirectorySource = undefined;
    this.checkoutGatewayDirectory.clear();
    this.gatewayInstanceId = undefined;
    this.configuredEndpoints = [];
    this.endpointStatuses.clear();
    this.rpcByPeer.clear();
    this.rpcsOpenedDuringOutage.clear();
    this.connectedDefaultLabels = undefined;
    this.remotePeerDirectory.clear();
    this.remotePeerDirectoriesBySource.clear();
    this.syntheticPeerDirectorySources.clear();
    this.remotePeerRoutes.clear();
    this.remotePeerSources.clear();
    this.recentPeerDisconnects.clear();
    this.assignedRoles.clear();
    invalidatePeerActiveDependencies(this);
    // Notify status listeners only AFTER router and peer directory state are
    // cleared so synchronous readers (like the application menu) observe zero
    // connected peers rather than the pre-stop snapshot.
    for (const peerId of previouslyConnectedPeerIds) {
      this.publishPeerStatus(
        peerId,
        "disconnected",
        "Federation runtime stopped.",
      );
    }
    this.publishedPeerStatuses.clear();
    this.incomingEventSubscriptions.clear();
    this.subscribersViaRelay.clear();
    this.transcriptSubscribers.clear();
    this.syncDirectorySetWatchers();
    this.sentNavigationSubscriptions.clear();
    // Desired subscriptions outlive a restart and are re-sent; so do watches.
    for (const instanceId of this.directorySetWatches.keys()) {
      this.unacknowledgeDirectorySetWatch(instanceId);
    }
    for (const watch of this.todoFeedWatches.values()) delete watch.route;
    this.desiredEventStreams.clear();
    this.nativeEventSubscriptions.clearAll();
    for (const peer of this.nativeWatches.keys()) this.clearNativeWatches(peer);
    this.receivedEventStreams.clear();
    this.relayedEventSubscriptions.clear();
    this.reconnectAttempt = 0;
    this.connectionFailureLog.reset();
    this.lastConnectionError = undefined;
    this.lastConnectionFailureKind = undefined;
    this.gatewayListenerError = undefined;
    this.setCloudflareSignInRequired(undefined);
    this.setCloudflareSignInExpiring(undefined);
    await cloneDrain;
  }

  async setDetailedTrafficCapture(enabled: boolean): Promise<ReadFederationActivityResponse> {
    setFederationTrafficCapture(enabled);
    if (enabled) {
      const { resolveActiveProfilePath } = await import("../profile");
      const file = await saveFederationTrafficHistory(resolveActiveProfilePath("state/diagnostics"));
      log.info("federation preceding traffic captured", { file });
    }
    return this.activity();
  }

  async resetActivity(): Promise<ReadFederationActivityResponse> {
    this.activityLedger.reset();
    return this.activity();
  }

  async activity(request?: ReadFederationActivityRequest): Promise<ReadFederationActivityResponse> {
    return {
      activity: this.activityLedger.snapshot(Date.now(), request),
      detailedLoggingUntil: federationTrafficCaptureUntil(),
      health: await this.health(),
      configuredMode: resolveFederationRuntimeConfig(
        getDesktopSettingsService().readFederationConfig(),
      ).mode,
      running: Boolean(this.listenUrl || this.pwf3Session || this.client || this.reconnectTimer || this.connectionAttempt || this.parked),
    };
  }

  /** Read the saved token dates again, after a setup change. */
  refreshCloudflareTokenExpiry(): Promise<void> {
    return this.cloudflareTokenExpiry.refresh();
  }

  async applyCloudflareGatewaySetting(): Promise<void> {
    void this.cloudflareTokenExpiry.refresh();
    if (getDesktopSettingsService().readFederationConfig().cloudflareGatewayEnabled === false) {
      this.server?.closeCloudflareConnections();
      await this.cloudflareGateway.stop();
    } else if ((await loadCloudflareSetup())?.dnsId) {
      await this.cloudflareGateway.start();
    }
  }

  readonly connectBridge = new ConnectBridge();
  phoneResources() { return this.application?.resources; }
  phoneOperations() { return this.application?.operations; }

  connectGateway(listenPort: number, tailscale = false) {
    if (this.stopping || this.loopbackListenPort() !== listenPort
      || (!tailscale && getDesktopSettingsService().readFederationConfig().cloudflareGatewayEnabled === false)) return undefined;
    return this.server;
  }

  /** Gateway server reachable directly over tailnet (wildcard or tailnet-IP bind). */
  directConnectGateway(listenPort: number) {
    if (this.stopping || !this.server || this.boundListenPort() !== listenPort) return undefined;
    return this.server;
  }

  /** Current listener mode, host, port, and live status for Direct over tailnet phone routing. */
  directListenerInfo() {
    const config = getDesktopSettingsService().readFederationConfig();
    const boundPort = this.boundListenPort();
    const listenHostMatch = /^ws:\/\/(\[[^\]]+\]|[^/:]+):(\d+)$/i.exec(this.listenUrl ?? "");
    const liveHost = listenHostMatch?.[1];
    return {
      mode: config.mode,
      listenHost: liveHost ?? config.listenHost,
      listenPort: boundPort ?? config.listenPort,
      listenerRunning: !this.stopping && Boolean(this.server) && boundPort !== undefined,
    };
  }

  cloudflareSecurityProbes(listenPort: number) {
    if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535
      || this.stopping || !this.server || this.loopbackListenPort() !== listenPort) {
      // Say why when the runtime knows: "enable the gateway" reads as a missing
      // setting when the listener is enabled and failed to bind, or is running
      // on an address the tunnel cannot reach.
      const bound = !this.stopping && this.server && this.loopbackListenPort() === undefined
        ? /^ws:\/\/([^/]+)$/.exec(this.listenUrl ?? "")?.[1]
        : undefined;
      throw new Error(this.gatewayListenerError
        ? `The gateway is not listening on port ${listenPort}: ${this.gatewayListenerError}`
        : bound
          ? `The gateway listens on ${bound}, which the Cloudflare tunnel cannot reach. Listen on 127.0.0.1 or 0.0.0.0.`
          : "Enable the gateway on the selected port, listening on 127.0.0.1 or 0.0.0.0, before Cloudflare setup or validation.");
    }
    return this.server.securityProbes;
  }

  /**
   * Attaches the in-memory short-code pairing coordinator so the active
   * gateway HTTP listener serves `/pwragent-pair` and `/pwragent-federation/pair`
   * and notifies pairing completion when Noise IK enrollment finishes.
   */
  setPairingSessions(sessions: FederationPairingSessions | undefined): void {
    this.pairingSessions = sessions;
    this.server?.setPairingSessions(sessions);
  }

  /** Returns the active gateway listener's probe registry regardless of bind host. */
  gatewaySecurityProbes(): CloudflareOriginProbes | undefined {
    if (this.stopping || !this.server) return undefined;
    return this.server.securityProbes;
  }

  /**
   * Asks a directly connected enrolled peer to probe this gateway's configured
   * route URLs with an armed `X-PwrAgent-Security-Probe` challenge so the host
   * can verify off-host reachability. Gracefully returns `undefined` when no
   * connected peer supports the method or responds in time.
   */
  async probeGatewayRoutesViaConnectedPeer(params: {
    probeId: string;
    targets: Array<{ url: string }>;
  }): Promise<PeerRouteProbeResponse | undefined> {
    if (this.stopping || !this.server || params.targets.length === 0) {
      return undefined;
    }
    const incoming = this.server.activeConnections();
    const tried = new Set<string>();
    for (const conn of incoming) {
      if (tried.has(conn.peerId) || tried.size >= 2) continue;
      tried.add(conn.peerId);
      try {
        const reply = await this.rpcFor({
          scope: "remote",
          instanceId: conn.peerId,
        }).request<{ results?: PeerRouteProbeTargetResult[] }>({
          method: FEDERATION_PROBE_ROUTE_METHOD,
          params: {
            probeId: params.probeId,
            targets: params.targets.map((target) => ({ url: target.url })),
          },
          timeoutMs: 4_500,
        });
        if (Array.isArray(reply?.results) && reply.results.length > 0) {
          const record = this.store().getPeer(conn.peerId);
          const peerLabel = record?.label?.trim() || conn.peerId;
          return {
            peerId: conn.peerId,
            peerLabel,
            results: reply.results,
          };
        }
      } catch {
        // Older peers without federation.probeRoute.v1 or offline peers degrade silently.
      }
    }
    return undefined;
  }

  /**
   * This client's connection through its Cloudflare endpoint, for the setup
   * pane: the state Federation health reports, narrowed to that one path.
   */
  cloudflareClientConnection(endpoint: string): CloudflareClientConnection {
    const host = (url: string | undefined) => {
      try { return url ? new URL(url).host.toLowerCase() : undefined; } catch { return undefined; }
    };
    const target = host(endpoint);
    const gateway = this.gatewayInstanceId ? this.diagnosticInstanceLabel(this.gatewayInstanceId) : undefined;
    if (this.client && this.gatewayUrl) {
      const lastConnectedAt = this.endpointStatuses.get(this.gatewayUrl)?.lastConnectedAt;
      return {
        endpoint,
        state: host(this.gatewayUrl) === target ? "connected" : "elsewhere",
        gateway,
        since: lastConnectedAt ? new Date(lastConnectedAt).toISOString() : undefined,
      };
    }
    const endpointError = [...this.endpointStatuses].find(([url]) => host(url) === target)?.[1].lastError;
    return {
      endpoint,
      state: this.lastConnectionFailureKind === "auth" || this.lastConnectionFailureKind === "access"
        ? "rejected"
        : this.reconnectTimer || this.connectionAttempt ? "connecting" : "disconnected",
      gateway,
      detail: this.lastConnectionError ?? endpointError,
    };
  }

  /** The port the running gateway listener is bound to. */
  private boundListenPort(): number | undefined {
    if (this.stopping || !this.server) return undefined;
    const match = /:(\d+)$/.exec(this.listenUrl ?? "");
    return match ? Number(match[1]) : undefined;
  }

  /** The gateway port reachable on IPv4 loopback, including an all-interface bind. */
  loopbackListenPort(): number | undefined {
    return /^ws:\/\/(?:127\.0\.0\.1|0\.0\.0\.0):\d+$/.test(this.listenUrl ?? "") ? this.boundListenPort() : undefined;
  }

  async health(): Promise<FederationHealthStatus> {
    const config = this.readRuntimeConfig();
    // One read of the peer table answers every relayed row below. Health is
    // polled, and a client can see its whole federation through one gateway.
    let routing: PeerRouting | undefined;
    const relayOf = (peerId: string) => {
      routing ??= { storedById: this.safeListStoredPeersMap() ?? new Map(), gatewayId: this.configuredGatewayInstanceId() };
      return this.nextHopPeerId(peerId, routing.storedById, routing.gatewayId);
    };
    const health = buildFederationHealthStatus({
      config,
      // Transfer counters attach here and only here — visiblePeers()
      // feeds the gossiped peer directory too, and these numbers
      // describe OUR socket with each peer, not facts about the peer.
      // Short names resolve here too: every instance reads its own copy
      // of the map, so they are never gossiped with the directory.
      // A legacy directory row can carry any field, so drop every one that
      // only this instance may state before adding what it observed itself.
      peers: this.visiblePeers().map(({
        assignsLocalRole: _role, viaPeerId: _via, transportProtocol: _protocol, transfer: _transfer,
        pwf3Features: _features, pwf3Profiles: _profiles, shortLabel: _short, shortLabelSource: _source, ...peer
      }) => {
        const transfer = this.transferLedger.snapshot(peer.id);
        const short = this.shortNames.shortNameFor(peer.id, peer.label);
        // Only what the peer told this instance directly; a gossiped
        // directory entry cannot speak for how another peer treats us.
        const assignsLocalRole = this.assignedRoles.get(peer.id);
        const direct = this.router?.getConnection(peer.id);
        const pwf3 = direct?.wireVersion === 3 ? this.liveSessions.active.get(peer.id) : undefined;
        const transportProtocol = direct?.wireVersion === 3
          ? ("pwf3" as const)
          : peer.status === "connected" && direct
            ? ("legacy" as const)
            : undefined;
        const viaPeerId = !direct && peer.status === "connected" ? relayOf(peer.id) : undefined;
        return transfer || short || assignsLocalRole || pwf3 || transportProtocol || viaPeerId
          ? {
              ...peer,
              ...(transfer ? { transfer } : {}),
              ...(short ? { shortLabel: short.shortLabel, shortLabelSource: short.source } : {}),
              ...(assignsLocalRole ? { assignsLocalRole } : {}),
              ...(transportProtocol ? { transportProtocol } : {}),
              ...(viaPeerId ? { viaPeerId } : {}),
              ...(pwf3 ? { pwf3Features: pwf3.features, pwf3Profiles: pwf3.profiles } : {}),
            }
          : peer;
      }),
      instanceId: this.ensureLocalInstanceId(),
      listenUrl: this.listenUrl,
      unavailableReason: this.gatewayListenerError,
    });
    health.shutdownNotices = this.shutdown.snapshot();
    health.memberContainment = localMemberContainment();
    if (this.cloudflareTokenExpiry.expiring.length) health.cloudflareTokensExpiring = this.cloudflareTokenExpiry.expiring;
    if (config.cloudflareAccessOAuthEnabled && this.cloudflareSignInRequiredEndpoint) {
      health.cloudflareSignInRequired = {
        endpoint: this.cloudflareSignInRequiredEndpoint,
        ...(this.cloudflareSignInPending ? { pending: true } : {}),
      };
    } else if (config.cloudflareAccessOAuthEnabled && this.cloudflareSignInExpiring) {
      health.cloudflareSignInExpiring = {
        endpoint: this.cloudflareSignInExpiring.endpoint,
        expiresAt: new Date(this.cloudflareSignInExpiring.expiresAt).toISOString(),
        ...(this.cloudflareSignInPending ? { pending: true } : {}),
      };
    }
    if (
      config.mode === "client" ||
      config.mode === "dual"
    ) {
      // An auth-class failure (bad pin, revoked enrollment, version
      // skew) is terminal until the operator re-pairs — reporting it as
      // "connecting" hides the problem behind an infinite retry loop.
      health.status = this.client
        ? "connected"
        : this.lastConnectionFailureKind === "auth"
          ? "rejected"
          // A "replaced" eviction will reconnect (and evict the sibling
          // back) — degraded, not a clean connecting/disconnected, so
          // the panel surfaces the duplicate-identity explanation.
          : this.lastConnectionFailureKind === "replaced"
            ? "degraded"
            : this.reconnectTimer || this.connectionAttempt
              ? "connecting"
              : "disconnected";
      health.gatewayProtocol = this.gatewayProtocol();
      health.unavailableReason = this.lastConnectionError;
      const endpoints =
        this.configuredEndpoints.length > 0
          ? this.configuredEndpoints
          : config.gatewayEndpoints;
      health.gatewayEndpoints = endpoints.map((url) => ({
        url,
        state: "idle",
        ...this.endpointStatuses.get(url),
      }));
    }
    health.activeConnections = (this.server?.activeConnections() ?? [])
      .filter(conn => this.router?.getConnection(conn.peerId)?.wireVersion !== 3)
      // The legacy protocol has no other carrier.
      .map(conn => ({ ...conn, carrier: "websocket", protocol: "legacy" }));
    const incomingPeers = new Set(
      health.activeConnections
        .filter((conn) => conn.direction === "incoming")
        .map((conn) => conn.peerId),
    );
    for (const active of this.liveSessions.active.values()) {
      const direct = this.router?.getConnection(active.peerId);
      if (active.direction === "incoming" && !incomingPeers.has(active.peerId)
        && (!direct || direct.wireVersion === 3)) {
        incomingPeers.add(active.peerId);
        const path = sessionPath(active);
        health.activeConnections.push({
          peerId: active.peerId,
          direction: "incoming",
          ...active.ingress,
          ...(path ? { path } : {}),
          carrier: active.carrier,
          protocol: "pwf3",
          pwf3Features: [...active.features],
        });
      }
    }
    if (this.client && this.gatewayInstanceId && this.gatewayUrl) {
      // Read the session itself. Two computers that dial each other share one
      // registry entry, and it can describe the incoming half.
      const outgoing = this.client.wireVersion === 3 ? this.pwf3Session : undefined;
      const path = outgoing && sessionPath({ path: outgoing.carrierPath, relayed: outgoing.relayed });
      const carrier = this.client.wireVersion === 3 ? outgoing?.carrier : "websocket";
      health.activeConnections.push({
        peerId: this.gatewayInstanceId,
        direction: "outgoing",
        endpoint: this.gatewayUrl,
        ...(path ? { path } : {}),
        ...(carrier ? { carrier } : {}),
        protocol: this.client.wireVersion === 3 ? "pwf3" : "legacy",
        ...(outgoing ? { pwf3Features: formatPwf3CoreFeatures(outgoing.features) } : {}),
      });
    }
    if (this.gatewayListenerError) {
      health.status = "degraded";
      health.unavailableReason = this.gatewayListenerError;
    }
    // Prefer the configured endpoint list: a profile that only ever used
    // multi-path endpoints has no legacy `gateway_url`, and the enrollment
    // card would otherwise show a paired gateway with no address.
    health.clientEnrollment = this.readClientEnrollment(
      config.gatewayEndpoints[0],
    );
    health.localCelestialIcon = this.activeCelestialAssignments().find(
      (assignment) => assignment.instanceId === health.instanceId,
    )?.icon;
    // Resolved from settings rather than `this.instanceLabel` so the label
    // is correct even before the runtime has started (federation disabled,
    // or health read during boot).
    health.localLabel =
      config.instanceLabel || defaultInstanceLabel();
    const localShort = health.instanceId
      ? this.shortNames.shortNameFor(health.instanceId, health.localLabel)
      : undefined;
    health.localShortLabel = localShort?.shortLabel;
    health.localShortLabelSource = localShort?.source;
    health.localProfileName = isAppStateInitialized()
      ? desktopFederationState.read("profileName") || undefined
      : undefined;
    // A live holder elsewhere keeps this instance's federation runtime
    // stopped; surface that (with the holder's identity while it is still
    // live) the same way the messaging lease does, instead of a bare
    // "disconnected".
    const federationLeaseSnapshot = isAppStateInitialized()
      ? getExistingRuntimeFederationLeaseCoordinator()?.snapshot()
      : undefined;
    applyFederationLeaseSnapshot(health, federationLeaseSnapshot);
    if (this.sessionEnabledOverride === false) {
      health.unavailableReason = "Federation is stopped for this app instance.";
    }
    const proxySnapshot = this.outpostModelProxyManager.snapshot();
    if (proxySnapshot.proxies.length > 0) {
      health.outpostModelProxies = proxySnapshot.proxies;
    }
    if (proxySnapshot.listenerRejections && proxySnapshot.listenerRejections.length > 0) {
      health.outpostModelProxyRejections = proxySnapshot.listenerRejections;
    }
    return health;
  }

  async readFederationTelemetry(
    args?: GetFederationTelemetryToolArgs,
  ): Promise<GetFederationTelemetryResult> {
    const health = await this.health();
    return this.pwf3Observability.snapshotTelemetry({
      health,
      localAppVersion: this.localHostInfo?.appVersion,
      localBuild: this.localHostInfo?.build,
      peerId: args?.peerId,
      topTalkersLimit: args?.topTalkersLimit,
      includeCounters: args?.includeCounters,
    });
  }

  private observabilityIdentity(instanceId?: string) {
    return {
      ...(instanceId ? { instanceId } : {}),
      appVersion: this.localHostInfo?.appVersion,
      build: this.localHostInfo?.build,
      hostName: this.localHostInfo?.hostname,
      profileName: resolveActiveProfileName(),
    };
  }

  async configureFederationObservability(
    args: ConfigureFederationObservabilityToolArgs,
  ): Promise<
    | { ok: true; data: ConfigureFederationObservabilityResult }
    | { ok: false; message: string }
  > {
    return this.pwf3Observability.configureOtlp(
      args,
      this.observabilityIdentity(this.ensureLocalInstanceId()),
    );
  }

  /** Apply a changed Telemetry export setting to the live exporter. */
  refreshObservabilitySettings(): void {
    this.pwf3Observability.refreshOtlpSettings();
  }

  /**
   * Settings → Telemetry export status. `endAgentSession` hands control back
   * to the saved setting after the operator changes it; `flushNow` is Send now.
   */
  async readTelemetryExportStatus(
    request: TelemetryExportStatusRequest = {},
  ): Promise<ConfigureFederationObservabilityResult | undefined> {
    if (request.endAgentSession) this.pwf3Observability.clearOtlpSessionChoice();
    // A status view must not create a Federation identity on a profile that
    // never turned Federation on.
    const result = await this.pwf3Observability.configureOtlp(
      { flushNow: request.flushNow === true },
      this.observabilityIdentity(this.knownLocalInstanceId()),
    );
    return result.ok ? result.data : undefined;
  }

  readOutpostModelProxies(): OutpostModelProxyRuntimeSnapshot {
    return this.outpostModelProxyManager.snapshot();
  }

  async reconcileOutpostModelProxies(retry = false): Promise<OutpostModelProxyRuntimeSnapshot> {
    if (retry) this.outpostSync.retry();
    return await this.outpostModelProxyManager.reconcile();
  }

  async triggerOutpostUpdate(request: TriggerOutpostUpdateRequest): Promise<TriggerOutpostUpdateResponse> {
    if (localMemberRole() !== "full") {
      return { status: "unsupported", message: "Only a full Federation host can trigger Outpost updates." };
    }
    if (!isAppStateInitialized()) {
      return { status: "failed", message: "Federation state is not initialized yet." };
    }
    const peer = this.store().getPeer(request.peerId);
    if (!peer || peer.revokedAt || peer.status === "revoked") {
      const sibling = this.remotePeerDirectory.get(request.peerId);
      if (sibling) {
        return {
          status: "unsupported",
          currentVersion: sibling.host?.appVersion,
          message: "Remote updates must be triggered from the Outpost's enrolled gateway.",
        };
      }
      return { status: "failed", message: "Outpost is not enrolled on this host." };
    }
    const connection = this.router?.getConnection(request.peerId);
    if (!connection) {
      return {
        status: "failed",
        currentVersion: peer.host?.appVersion,
        message: "Outpost is offline. Wait for it to reconnect and try again.",
      };
    }
    if (!connection.capabilities.includes(OUTPOST_SELF_UPDATE_CAPABILITY)) {
      return {
        status: "unsupported",
        currentVersion: peer.host?.appVersion,
        message: peer.host?.outpost?.installKind === "docker"
          ? "Containerized Outposts cannot self-update in place; rebuild or pull the container image on the Docker host."
          : "This Outpost build does not support remote self-update yet. Upgrade it once on its host.",
      };
    }
    const localVersion = app.getVersion();
    const rawTargetVersion = request.targetVersion !== undefined
      ? request.targetVersion
      : isStrictOutpostSemver(localVersion) ? localVersion.trim() : "latest";
    if (!isValidOutpostUpdateTargetVersion(rawTargetVersion)) {
      return {
        status: "failed",
        currentVersion: peer.host?.appVersion,
        message: "Target version must be a valid semver string or 'latest'.",
      };
    }
    const targetVersion = rawTargetVersion.trim();
    try {
      const native = this.application?.client(request.peerId);
      const reply = native
        ? await requestNativeOutpostUpdate(native, targetVersion)
        : await this.rpcFor({ scope: "remote", instanceId: request.peerId }).request({
          method: OUTPOST_SELF_UPDATE_METHOD,
          params: { targetVersion },
          timeoutMs: 130_000,
        });
      return normalizeTriggerOutpostUpdateReply(reply, {
        currentVersion: peer.host?.appVersion,
        targetVersion,
      });
    } catch (error) {
      return {
        status: "failed",
        currentVersion: peer.host?.appVersion,
        targetVersion,
        message: describeTriggerOutpostUpdateFailure(error),
      };
    }
  }

  private readOutpostModelProxyGate():
    | { allowed: true }
    | { allowed: false; reason: "federation_disabled" | "standby"; detail: string } {
    const config = this.readRuntimeConfig();
    if (localMemberRole() === "contained") {
      return { allowed: false, reason: "federation_disabled", detail: "Only a full host can serve Outpost model proxies." };
    }
    if (config.mode === "disabled") {
      return {
        allowed: false,
        reason: "federation_disabled",
        detail: "Federation is disabled. Enable Federation (gateway, client, or dual) so host PwrAgent can authorize the Outpost.",
      };
    }
    if (isAppStateInitialized()) {
      const lease = getExistingRuntimeFederationLeaseCoordinator()?.snapshot();
      if (lease && !lease.leaseHeld && lease.disabledReasonKind === "lease_held") {
        return {
          allowed: false,
          reason: "standby",
          detail: "Another active PwrAgent instance for this profile holds the Federation lease and serves this proxy.",
        };
      }
    }
    if (this.stopping) {
      return {
        allowed: false,
        reason: "federation_disabled",
        detail: "Federation runtime is stopped.",
      };
    }
    return { allowed: true };
  }

  private authorizeOutpostModelProxyPeer(peerId: string): OutpostModelProxyPeerCheck {
    const enrolled = isAppStateInitialized()
      ? this.store().getPeer(peerId)
      : undefined;
    if (enrolled) {
      const revoked = enrolled.status === "revoked" || Boolean(enrolled.revokedAt);
      if (revoked) {
        return {
          authorized: false,
          code: "peer_revoked",
          label: enrolled.label,
          role: enrolled.permissionRole,
          connected: false,
        };
      }
      return {
        authorized: true,
        label: enrolled.label,
        role: enrolled.permissionRole,
        connected: Boolean(this.router?.getConnection(peerId)) || enrolled.status === "connected",
      };
    }
    const sibling = this.remotePeerDirectory.get(peerId);
    if (sibling) {
      const revoked = sibling.status === "revoked" || Boolean(sibling.revokedAt);
      if (revoked) {
        return {
          authorized: false,
          code: "peer_revoked",
          label: sibling.label,
          role: sibling.permissionRole,
          connected: false,
        };
      }
      return {
        authorized: true,
        label: sibling.label,
        role: sibling.permissionRole,
        connected: sibling.status === "connected",
      };
    }
    return { authorized: false, code: "peer_not_enrolled" };
  }

  private enrolledOutposts(): string[] {
    if (!isAppStateInitialized()) return [];
    return this.store().listPeers().filter((peer) =>
      peer.host?.outpost?.kind === "outpost" && !peer.revokedAt && peer.status !== "revoked"
      && peer.id !== this.gatewayInstanceId).map((peer) => peer.id);
  }

  private canProvisionOutpost(id: string): boolean {
    if (localMemberRole() !== "full" || !isAppStateInitialized() || !this.readOutpostModelProxyGate().allowed
      || id === this.gatewayInstanceId || !this.router?.getConnection(id)?.capabilities.includes(OUTPOST_SYNC_CAPABILITY)) {
      return false;
    }
    const peer = this.store().getPeer(id);
    return peer?.host?.outpost?.kind === "outpost" && !peer.revokedAt && peer.status !== "revoked";
  }

  private syncOutpostProxies(byPeer: Map<string, ProxyDeclaration[]>): void {
    if (!isAppStateInitialized() || localMemberRole() !== "full") return;
    // Even an empty snapshot matters when the last grant was removed offline.
    const enrolled = new Set(this.enrolledOutposts());
    for (const id of enrolled) {
      const connection = this.router?.getConnection(id);
      if (!connection) {
        this.outpostSync.update(id, "offline", connection);
        continue;
      }
      if (this.canProvisionOutpost(id)) {
        this.outpostSync.update(id, byPeer.get(id) ?? [], connection);
        continue;
      }
      const peer = this.store().getPeer?.(id);
      const reason: OutpostModelProxyProvisioningReason = localMemberRole() !== "full"
        ? "contained_host"
        : !connection.capabilities.includes(OUTPOST_SYNC_CAPABILITY)
          ? "outpost_outdated"
          : peer?.host?.outpost?.kind !== "outpost"
            ? "legacy_outpost_identity"
            : "not_enrolled_gateway";
      this.outpostSync.update(id, "manual", connection, reason);
    }
    for (const id of byPeer.keys()) {
      if (enrolled.has(id)) continue;
      const directConnection = this.router?.getConnection(id);
      const directPeer = this.store().getPeer?.(id);
      const reason: OutpostModelProxyProvisioningReason = directPeer && !directPeer.revokedAt && directPeer.status !== "revoked"
        ? (directConnection && !directConnection.capabilities.includes(OUTPOST_SYNC_CAPABILITY)
          ? "outpost_outdated"
          : directPeer.host?.outpost?.kind !== "outpost"
            ? "legacy_outpost_identity"
            : "not_enrolled_gateway")
        : "not_enrolled_gateway";
      this.outpostSync.update(id, "manual", directConnection, reason);
    }
  }

  private readConfiguredOutpostModelProxies() {
    try {
      const settings = getDesktopSettingsService();
      const proxies = settings.resolveOutpostModelProxies?.() ?? [];
      return expandOutpostProxyGrants(proxies, settings.resolveCodexModelProviders?.() ?? [],
        proxies.some((proxy) => proxy.allOutposts) ? this.enrolledOutposts() : []);
    } catch {
      return [];
    }
  }

  private scheduleOutpostModelProxyReconcileIfConfigured(
    affectedPeerIds?: Iterable<string>,
  ): void {
    const rawProxies = (() => {
      try {
        return getDesktopSettingsService().resolveOutpostModelProxies?.() ?? [];
      } catch {
        return [];
      }
    })();
    const configured = this.readConfiguredOutpostModelProxies();
    if (rawProxies.length === 0 && configured.length === 0 && !this.outpostModelProxyManager.snapshot().proxies.length) {
      return;
    }
    if (affectedPeerIds !== undefined && !rawProxies.some((proxy) => proxy.allOutposts)) {
      const affected = affectedPeerIds instanceof Set ? affectedPeerIds : new Set(affectedPeerIds);
      if (affected.size === 0 || (!configured.some((proxy) => affected.has(proxy.authorizedPeerId))
        && !this.outpostModelProxyManager.snapshot().proxies.some((proxy) => affected.has(proxy.authorizedPeerId)))) {
        return;
      }
    }
    void this.reconcileOutpostModelProxies().catch((error) => {
      log.warn("outpost model proxy reconcile failed", {
        error: redactFederationDiagnostic(error instanceof Error ? error.message : String(error)),
      });
    });
  }

  /** Read only this profile’s pin and route, without projecting the peer directory. */
  clientEnrollment(): FederationHealthStatus["clientEnrollment"] {
    return this.readClientEnrollment(this.readRuntimeConfig().gatewayEndpoints[0]);
  }

  private readClientEnrollment(
    configuredGatewayUrl: string,
  ): FederationHealthStatus["clientEnrollment"] {
    if (!isAppStateInitialized()) return undefined;
    const state = desktopFederationState;
    const gatewayInstanceId = state.read("gatewayInstanceId");
    if (!gatewayInstanceId) return undefined;
    const enrolledAtRaw = state.read("gatewayEnrolledAt");
    const enrolledAt = enrolledAtRaw ? Number(enrolledAtRaw) : Number.NaN;
    return {
      gatewayInstanceId,
      gatewayUrl: configuredGatewayUrl || undefined,
      enrolledAt: Number.isFinite(enrolledAt) ? enrolledAt : undefined,
      pendingInvite: Boolean(state.read("pendingInviteToken")),
    };
  }

  /**
   * Forget the client-side pairing: drop the pinned gateway identity,
   * signing key, Noise key, and any pending invite token, then restart
   * the runtime. A client-only instance falls back to disabled mode so
   * it does not sit in a doomed reconnect loop against nothing.
   */
  async resetEnrollment(
    request?: ResetFederationEnrollmentRequest,
  ): Promise<{ cleared: boolean }> {
    const state = desktopFederationState;
    const hadEnrollment = Boolean(
      state.read("gatewayInstanceId"),
    );
    // The gateway's assignment belongs to the pairing being forgotten.
    clearGatewayAssignedMemberRole();
    this.pendingGatewayMigration = undefined;
    state.write("gatewayPwf3Migration", "");
    this.gatewayMigrated = false;
    state.write("gatewayInstanceId", "");
    state.write("gatewayPublicKey", "");
    state.write("gatewayNoisePublicKey", "");
    state.write("pendingInviteToken", "");
    state.write("gatewayEnrolledAt", "");
    // The endpoint list and its last-good memory belong to the pairing being
    // forgotten. Leaving them behind would keep a dual-mode instance dialing
    // the forgotten gateway with no pins left to satisfy it.
    state.write("gatewayLastEndpoint", "");
    const settingsService = getDesktopSettingsService();
    const mode = this.readRuntimeConfig().mode;
    if (mode === "client" || mode === "disabled") {
      // A pure client's own key material only matters to the gateway it
      // just forgot, so drop it too. This is the documented recovery when
      // the stored keys became undecryptable (keychain identity change):
      // the next enrollment mints fresh keys and the new invite pins
      // them. Gateway/dual instances keep their keys — enrolled clients
      // pinned them.
      await settingsService.clearSecret("federationInstancePrivateKey");
      await settingsService.clearSecret("federationNoiseStaticPrivateKey");
    }
    await settingsService.writeConfigPatchTargeted({
      federation: {
        gatewayUrl: "",
        gatewayEndpoints: [],
        ...(mode === "client" ? { mode: "disabled" as const } : {}),
      },
    });
    // The forgotten federation's icon map goes with it: peer entries are
    // meaningless outside that federation and would otherwise occupy icons
    // in whatever federation this instance joins next. The local entry
    // stays so this machine's own mark survives the reset.
    //
    // Deliberately a hard delete, not a tombstone: this is local amnesia
    // about a federation we are leaving, not an authoritative statement
    // about those instances (which keep their icons among themselves). A
    // dual instance's still-connected downstream clients therefore re-add
    // their own entries on the next broadcast, which is the correct
    // outcome — only the forgotten upstream's peers stay gone.
    const celestialMap = this.celestialAssignmentMap();
    const localInstanceId = this.ensureLocalInstanceId();
    let celestialChanged = false;
    for (const instanceId of [...celestialMap.keys()]) {
      if (instanceId === localInstanceId) continue;
      celestialMap.delete(instanceId);
      celestialChanged = true;
    }
    if (celestialChanged) {
      this.persistCelestialAssignments();
      this.publishCelestialIconsChanged();
    }
    // Every pinned instance reachable only through the forgotten gateway
    // goes with it, not just the gateway's own threads — those rows are
    // exactly as unreachable, and leaving them behind was the gap in the
    // first cut of this cleanup.
    const pinDisposition = request?.pinDisposition ?? "remember";
    const pinCountsByInstance = await getDesktopOverlayStore()
      .countRemoteThreadPinsByInstance();
    for (const instanceId of this.enrollmentScopedPinInstanceIds(
      pinCountsByInstance,
    )) {
      await this.cleanupRemoteThreadPins(instanceId, pinDisposition);
    }
    await this.restart();
    return { cleared: hadEnrollment };
  }

  async diagnostics(request: {
    limit?: number;
    peerId?: FederationInstanceId;
  }): Promise<{
    health: FederationHealthStatus;
    events: FederationDiagnosticEvent[];
  }> {
    return {
      health: await this.health(),
      events: this.store().listAudit(request).map((entry) => ({
        ...entry,
        detail: entry.detail
          ? redactFederationDiagnostic(entry.detail)
          : undefined,
      })),
    };
  }

  peerRole(
    peerId: string,
    storedById?: ReadonlyMap<FederationInstanceId, FederationPeerSummary>,
  ): FederationPeerRole {
    const stored = storedById ? storedById.get(peerId) : this.safeGetStoredPeer(peerId);
    return this.effectivePeerRole(peerId, stored);
  }

  private effectivePeerRole(peerId: string, stored: FederationPeerSummary | undefined): FederationPeerRole {
    if (stored?.permissionRole === "contained") return "contained";
    if (
      !this.router?.getConnection(peerId)
      && this.remotePeerDirectory.get(peerId)?.permissionRole === "contained"
    ) {
      return "contained";
    }
    return stored?.permissionRole ?? "full";
  }

  /**
   * A member's own containment, declared over its direct connection. A
   * contained member's operator chose that limit, so this instance enforces it
   * from then on, whatever role the invite assigned. The ratchet only
   * tightens: a member that later declares `full`, or a model on it that took
   * its keys and connects to declare it, changes nothing. Only this
   * instance's operator relaxes a role, with setPeerRole.
   */
  private async receiveMemberRoleDeclaration(
    sourceInstanceId: string,
    sourcePeerId: string | undefined,
    params: unknown,
  ): Promise<{ role: FederationPeerRole }> {
    const declared = (params as { role?: unknown } | undefined)?.role;
    const peer = this.store().getPeer(sourceInstanceId);
    // A relayed declaration speaks for a peer this instance did not enroll.
    if (peer && sourcePeerId === sourceInstanceId && declared === "contained" && peer.permissionRole !== "contained") {
      await this.setPeerRole(sourceInstanceId, "contained");
      this.store().appendAudit({ peerId: sourceInstanceId, kind: "role_declared", createdAt: Date.now(),
        detail: "member declared contained; assigned role is now contained" });
    }
    return { role: this.peerRole(sourceInstanceId) };
  }

  /**
   * Tells a directly connected peer this member's own containment, on every
   * connection, so a peer enforces it even when the invite assigned `full`.
   * The reply is the role that peer assigns.
   */
  private declareMemberRole(peerId: string, capabilities: readonly string[]): void {
    if (this.router?.getConnection(peerId)?.wireVersion === 3) {
      const roles = this.application?.peerRoles(peerId);
      if (roles) void roles.declare(configuredMemberRole()).then(assigned => {
        if (assigned) this.recordAssignedRole(peerId, assigned);
      }).catch(() => log.warn("Native member role declaration was not confirmed", { peerId }));
      return;
    }
    // A peer from before declarations can still say how it treats us.
    const declares = capabilities.includes("member_role_declaration_v1");
    if (!declares && !capabilities.includes("peer_roles_v1")) return;
    const role = configuredMemberRole();
    void this.rpcFor({ scope: "remote", instanceId: peerId })
      .request<{ role?: FederationPeerRole }>(declares
        ? { method: FEDERATION_MEMBER_ROLE_DECLARE_METHOD, params: { role }, timeoutMs: 10_000 }
        : { method: FEDERATION_PEER_ROLE_METHOD, params: {}, timeoutMs: 10_000 })
      .then((reply) => {
        if (reply?.role !== "full" && reply?.role !== "contained") return;
        if (reply.role !== role) log.info("federation peer assigns a different role", { peerId, declared: role, assigned: reply.role });
        this.recordAssignedRole(peerId, reply.role);
      })
      .catch((error: unknown) => log.warn("federation member role declaration failed", { peerId, error: error instanceof Error ? error.message : String(error) }));
  }

  /**
   * A directly connected peer's own word on the role it assigns this
   * instance: the reply to a declaration, or a push when its operator
   * changes the role. A relayed claim speaks for nobody and is ignored.
   */
  private receivePeerRoleChanged(envelope: FederationNotificationEnvelope, sourcePeerId: string | undefined): void {
    if (!sourcePeerId || sourcePeerId !== envelope.sourceInstanceId) return;
    const role = (envelope.params as { role?: unknown } | undefined)?.role;
    if (role !== "full" && role !== "contained") return;
    this.recordAssignedRole(sourcePeerId, role);
  }

  /**
   * Only the upstream gateway's assignment decides whether this member is
   * contained, for every peer at once: the gateway refuses a contained
   * member's requests to any peer, so no other peer's word may leave this
   * member believing it is full anywhere.
   */
  private recordAssignedRole(peerId: string, role: FederationPeerRole): void {
    const previous = this.assignedRoles.get(peerId);
    if (previous !== role) this.checkoutRoster = undefined;
    this.assignedRoles.set(peerId, role);
    if (peerId === this.gatewayInstanceId) {
      const { before, after } = recordGatewayAssignedMemberRole(peerId, role);
      if (before !== after) {
        log.info("federation gateway changed this member's containment", { gatewayInstanceId: peerId, before, after });
        this.store().appendAudit({ peerId, kind: "role_assigned", createdAt: Date.now(),
          detail: `gateway assigns ${role}; this member is now ${after}` });
      }
    }
    if (previous !== role) this.publishHealthChanged();
  }

  async setPeerRole(peerId: string, role: FederationPeerRole): Promise<FederationPeerSummary> {
    this.checkoutRoster = undefined;
    this.viewerObservationGate.clearPeer(peerId);
    this.store().setPeerRole(peerId, role, Date.now());
    this.pwf3Policy.refresh();
    const connection = this.router?.getConnection(peerId);
    if (connection && role === "contained") {
      connection.capabilities = connection.capabilities.filter((capability) => capability !== "gateway_relay");
    } else if (connection?.relaySupported && !connection.capabilities.includes("gateway_relay")) {
      connection.capabilities = [...connection.capabilities, "gateway_relay"];
    }
    if (role === "contained" && this.remotePeerDirectoriesBySource.delete(peerId)) {
      this.reconcileRemotePeerDirectory({
        disconnectReason: "Federation relay peer role changed to contained.",
      });
    }
    if (connection?.wireVersion === 3) {
      const roles = this.application?.peerRoles(peerId);
      if (roles) void roles.assign(role).catch(() => log.warn("Native peer role notice was not confirmed", { peerId }));
      const port = this.application?.directoryPort(peerId);
      if (role === "contained") port?.retire();
      else if (this.isAuthorizedPeerDirectorySource(peerId)) port?.start();
    }
    if (role === "contained") this.retireDirectoryBinding(peerId);
    if (connection && connection.wireVersion !== 3) this.sendEnvelopeToTarget(peerId, { id: randomUUID(), kind: "notification",
      method: FEDERATION_PEER_ROLE_CHANGED_METHOD, params: { role }, protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: this.ensureLocalInstanceId(), targetInstanceId: peerId, createdAt: Date.now() });
    this.broadcastPeerDirectory();
    this.scheduleOutpostModelProxyReconcileIfConfigured([peerId]);
    return publicPeerSummary(this.store().getPeer(peerId)!);
  }

  async revokePeer(
    peerId: FederationInstanceId,
    request?: { pinDisposition?: FederationPinDisposition },
  ): Promise<FederationPeerSummary> {
    const store = this.store();
    const peer = store.getPeer(peerId);
    if (!peer) {
      throw new Error("Federation peer is not enrolled.");
    }
    const revokedAt = Date.now();
    this.checkoutRoster = undefined;
    this.viewerObservationGate.clearPeer(peerId);
    store.revokePeer(peerId, revokedAt);
    if (isAppStateInitialized()) desktopFederationState.rememberPeerPwf3Checkout(peerId, undefined);
    this.pwf3Policy.refresh();
    this.server?.closePeer(peerId);
    this.unregisterPeer(peerId);
    if (peer.capabilities.includes("turn_control")) {
      void Promise.resolve().then(() => getDesktopBackendRegistry().pauseGoalsAfterTurnControlRevocation())
        .catch((error) => log.warn("Could not clean up Codex goals after peer access was revoked", { peerId, error }));
    }
    this.remotePeerDirectory.delete(peerId);
    this.remotePeerRoutes.delete(peerId);
    this.remotePeerSources.delete(peerId);
    this.recentPeerDisconnects.delete(peerId);
    if (this.remotePeerDirectoriesBySource.delete(peerId)) {
      this.reconcileRemotePeerDirectory({
        disconnectReason: "Federation peer was revoked.",
      });
    }
    this.scheduleOutpostModelProxyReconcileIfConfigured([peerId]);
    this.publishPeerStatus(peerId, "revoked");
    this.broadcastPeerDirectory();
    // Free the revoked instance's celestial icon and propagate the removal
    // so it cannot squat one of the five ids forever.
    this.removeCelestialAssignment(peerId, revokedAt);
    this.shortNames.remove(peerId, revokedAt);
    await this.cleanupRemoteThreadPins(
      peerId,
      request?.pinDisposition ?? "remember",
      revokedAt,
    );
    return publicPeerSummary({
      ...peer,
      status: "revoked",
      revokedAt,
    });
  }

  /**
   * Put away (or discard) one instance's pinned rows. They must stop
   * rendering either way: unlike a peer that is merely offline, a revoked
   * instance is unreachable FOR CAUSE, so leaving the rows to dim would be
   * noise the operator cannot act on.
   *
   * `remember` tombstones, and is the default. Revoking a peer and
   * re-enrolling it to clear up a problem is a routine repair, and hard
   * deletion would make the operator re-find and re-pin every thread each
   * time. `forget` is reserved for the operator explicitly asking to
   * discard. Best-effort throughout: pin bookkeeping must never block or
   * fail the revocation itself.
   */
  private async cleanupRemoteThreadPins(
    instanceId: FederationInstanceId,
    disposition: FederationPinDisposition,
    revokedAt?: number,
  ): Promise<void> {
    try {
      // A revoked instance's drafts stop rendering with its pins.
      this.remoteThreadSummaryCache?.forgetWatchedThreads(instanceId);
      this.remoteThreadSummaryCache?.invalidate(instanceId);
      const overlayStore = getDesktopOverlayStore();
      const affected =
        disposition === "forget"
          ? await overlayStore.removeRemoteThreadPinsForInstance({ instanceId })
          : await overlayStore.tombstoneRemoteThreadPinsForInstance({
              instanceId,
              revokedAt,
            });
      if (affected === 0) {
        return;
      }
      log.info("remote thread pins cleaned up after revocation", {
        instanceId,
        disposition,
        affected,
      });
      await getDesktopBackendRegistry().publishLocalEvent({
        backend: "codex",
        notification: {
          method: "navigation/remoteThreadPins/changed",
          params: { instanceId, pinned: false },
        },
      });
    } catch (error) {
      log.warn("remote thread pin cleanup failed", {
        instanceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * A peer that connects again has been re-enrolled (federation policy
   * refuses revoked peers), so its tombstoned pins are live again. This is
   * the payoff for tombstoning: the revoke → fix → re-enroll cycle returns
   * the operator's curated list without them lifting a finger.
   */
  private async restoreRemoteThreadPins(
    instanceId: FederationInstanceId,
  ): Promise<void> {
    try {
      const restored = await getDesktopOverlayStore()
        .restoreRemoteThreadPinsForInstance({ instanceId });
      if (restored === 0) {
        return;
      }
      this.remoteThreadSummaryCache?.invalidate(instanceId);
      log.info("remote thread pins restored after re-enrollment", {
        instanceId,
        restored,
      });
      await getDesktopBackendRegistry().publishLocalEvent({
        backend: "codex",
        notification: {
          method: "navigation/remoteThreadPins/changed",
          params: { instanceId, pinned: true },
        },
      });
    } catch (error) {
      log.warn("remote thread pin restore failed", {
        instanceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * How many pinned threads a pending revoke / forget would affect, so the
   * renderer can skip the keep-or-forget prompt entirely when the operator
   * has nothing pinned from the affected instances.
   */
  async readRemoteThreadPinImpact(
    request: ReadFederationPinImpactRequest,
  ): Promise<ReadFederationPinImpactResponse> {
    const countsByInstance = await getDesktopOverlayStore()
      .countRemoteThreadPinsByInstance();
    const instanceIds =
      request.scope.kind === "peer"
        ? [request.scope.peerId]
        : this.enrollmentScopedPinInstanceIds(countsByInstance);
    let pinnedThreadCount = 0;
    let tombstonedThreadCount = 0;
    const instanceLabels: string[] = [];
    let visible: FederationPeerSummary[];
    try {
      visible = this.visiblePeers();
    } catch {
      visible = [];
    }
    for (const instanceId of instanceIds) {
      const counts = countsByInstance.get(instanceId);
      if (!counts) {
        continue;
      }
      pinnedThreadCount += counts.live;
      tombstonedThreadCount += counts.revoked;
      const peer = visible.find((candidate) => candidate.id === instanceId);
      instanceLabels.push(
        peer ? formatFederationPeerDisplayLabel(peer) : instanceId,
      );
    }
    return { pinnedThreadCount, tombstonedThreadCount, instanceLabels };
  }

  /**
   * Instances whose pins a "forget gateway pairing" would affect: the
   * gateway itself plus every pinned instance this viewer reaches only
   * THROUGH it. A directly connected peer (a dual instance's own enrolled
   * client) survives the upstream reset, so its pins must not be touched —
   * the same reasoning `resetEnrollment` applies to celestial icons.
   */
  private enrollmentScopedPinInstanceIds(
    countsByInstance: ReadonlyMap<string, unknown>,
  ): FederationInstanceId[] {
    return [...countsByInstance.keys()].filter(
      (instanceId) => !this.router?.getConnection(instanceId),
    );
  }

  async generateInvite(request: {
    permissionRole?: FederationPeerRole;
    label?: string;
    ttlMs?: number;
    /**
     * Reads the tailnet identity to advertise. Injected by the caller because
     * the Tailscale service reaches back into this runtime to verify the
     * listener, so reading it from here would close a dependency cycle. It
     * stays a thunk so an operator who pinned an explicit advertised list
     * never pays for a Tailscale CLI spawn whose result is discarded.
     */
    readTailscaleAdvertisement?: () => Promise<
      FederationTailscaleAdvertisement | undefined
    >;
  }): Promise<{ invite: string; expiresAt: number; enrollmentId: string }> {
    const config = this.readRuntimeConfig();
    const mode = config.mode;
    if (mode !== "gateway" && mode !== "dual") {
      throw new Error(
        "Invites are issued by the gateway. Switch Mode to gateway or dual first.",
      );
    }
    const advertisedEndpoints = config.advertisedEndpoints;
    const gatewayEndpoints =
      advertisedEndpoints.length > 0
        ? advertisedEndpoints
        : await this.defaultAdvertisedEndpoints(
            config,
            request.readTailscaleAdvertisement,
          );
    const gatewayUrl = gatewayEndpoints[0];
    if (!gatewayUrl) {
      throw new Error("Federation gateway URL is not configured.");
    }
    const now = Date.now();
    const expiresAt = now + Math.max(60_000, Math.min(request.ttlMs ?? 3_600_000, 86_400_000));
    const gatewayIdentity = await getDesktopSettingsService()
      .getOrCreateFederationIdentityKeyPair();
    const noise =
      await getDesktopSettingsService().getOrCreateFederationNoiseStaticKeyPair();
    const entry = createFederationEnrollmentInvite({
      store: this.store(),
      token: randomBytes(24).toString("base64url"),
      gatewayInstanceId: this.ensureLocalInstanceId(),
      generatedAt: now,
      expiresAt,
      label: request.label,
      permissionRole: request.permissionRole ?? "full",
      role: "client",
      endpoint: gatewayUrl,
    });
    return {
      invite: encodeFederationInvite({
        version: FEDERATION_INVITE_VERSION,
        token: entry.token,
        gatewayInstanceId: this.ensureLocalInstanceId(),
        gatewayPublicKeyPem: gatewayIdentity.publicKeyPem,
        gatewayUrl,
        gatewayEndpoints: [...gatewayEndpoints],
        gatewayNoisePublicKey: noise.publicKeyBase64,
        expiresAt,
      }),
      expiresAt,
      enrollmentId: entry.id,
    };
  }

  /**
   * End whatever one invite led to: revoke the peer that enrolled with it,
   * which closes its live session, or retire the invite if nobody used it.
   */
  async revokeEnrollment(enrollmentId: string): Promise<void> {
    const store = this.store();
    const enrollment = store.getEnrollment(enrollmentId);
    if (!enrollment) return;
    if (enrollment.status === "pending") {
      store.revokePendingEnrollment(enrollmentId);
      return;
    }
    if (!enrollment.peerId) return;
    const peer = store.getPeer(enrollment.peerId);
    if (peer && peer.status !== "revoked") await this.revokePeer(enrollment.peerId);
  }

  /**
   * Endpoints for an invite when the operator has pinned no advertised list.
   *
   * Synthesized from names that follow the machine rather than from whatever
   * address it happens to hold today — an invite outlives a DHCP lease, and a
   * literal that has since moved leaves every enrolled client dialing a
   * stranger. See federation-advertised-endpoints.ts for the ordering rules.
   */
  private async defaultAdvertisedEndpoints(
    config: FederationRuntimeConfig,
    readTailscaleAdvertisement?: () => Promise<
      FederationTailscaleAdvertisement | undefined
    >,
  ): Promise<string[]> {
    const publicUrl = config.publicUrl;
    if (!publicUrl && !this.listenUrl) {
      // Nothing designated a URL and no listener is up to name. Minting an
      // invite here would hand a peer endpoints that cannot answer until the
      // bind is repaired — most often another instance already holds the port,
      // since every profile defaults to the same one. Say that instead.
      throw new Error(
        this.gatewayListenerError
          ? `Federation gateway is not listening: ${this.gatewayListenerError}`
          : "Federation gateway is not listening yet. Wait for it to start, or set a Public URL.",
      );
    }
    const tailscale = await readTailscaleAdvertisement?.();
    const endpoints = buildFederationAdvertisedEndpoints({
      listenHost: config.listenHost,
      // Advertise the port the listener holds. It differs from the
      // configured one only for `listen_port = 0`, where the OS chose it.
      listenPort: this.boundListenPort() ?? config.listenPort,
      hostname: hostname(),
      platform: process.platform,
      interfaceAddresses: collectFederationInterfaceAddresses(),
      ...(publicUrl ? { publicUrl } : {}),
      ...(tailscale ? { tailscale } : {}),
    });
    if (endpoints.length > 0) return endpoints;
    // Nothing on this machine produced a usable candidate (an unusable
    // hostname on a listener bound to a wildcard with no external address).
    // The listener URL is wrong for a remote peer, but a caller that can see
    // it can still repair it by hand, which beats an invite with no endpoint.
    const fallbackUrl = publicUrl || this.listenUrl;
    return fallbackUrl ? [fallbackUrl] : [];
  }

  async importInvite(invite: string, connectEndpoint?: string): Promise<{
    accepted: boolean;
    gatewayInstanceId: FederationInstanceId;
    gatewayUrl: string;
    gatewayEndpoints: string[];
  }> {
    const payload = decodeFederationInvite(invite);
    const state = desktopFederationState;
    if (connectEndpoint && (state.read("gatewayInstanceId") || payload.gatewayUrl !== connectEndpoint
      || payload.gatewayEndpoints?.some(url => url !== connectEndpoint))) {
      throw new Error("The gateway changed during pairing. Check this computer’s Federation settings.");
    }
    // Importing on a listening instance must not silently kill its
    // listener: gateway/dual become dual, everything else becomes client.
    const currentMode = this.readRuntimeConfig().mode;
    const gatewayEndpoints = payload.gatewayEndpoints ?? [payload.gatewayUrl];
    const configure = () => getDesktopSettingsService().writeConfigPatchTargeted({
      federation: {
        mode:
          currentMode === "gateway" || currentMode === "dual"
            ? "dual"
            : "client",
        gatewayUrl: payload.gatewayUrl,
        gatewayEndpoints,
        ...(connectEndpoint ? {
          cloudflareEndpoint: connectEndpoint,
          cloudflareAccessOAuthEnabled: true,
          cloudflareAccessServiceAuthEnabled: false,
          cloudflareMtlsEnabled: false,
        } : {}),
      },
    });
    // Connect refuses to replace an enrolled peer. A failed config save
    // must not leave pins that would block the next pairing attempt.
    if (connectEndpoint) {
      await configure();
      if (state.read("gatewayInstanceId")) throw new Error("The gateway changed during pairing.");
    }
    // A new pairing starts with no assignment; the gateway states its own.
    clearGatewayAssignedMemberRole();
    this.pendingGatewayMigration = undefined;
    state.write("gatewayPwf3Migration", "");
    this.gatewayMigrated = false;
    state.write("gatewayInstanceId", payload.gatewayInstanceId);
    state.write("gatewayPublicKey", payload.gatewayPublicKeyPem);
    state.write(
      "gatewayNoisePublicKey",
      payload.gatewayNoisePublicKey,
    );
    // A new gateway identity invalidates any endpoint memory from before.
    state.write("gatewayLastEndpoint", "");
    state.write("pendingInviteToken", payload.token);
    state.write("gatewayEnrolledAt", String(Date.now()));
    if (!connectEndpoint) await configure();
    await this.restart();
    return {
      accepted: true,
      gatewayInstanceId: payload.gatewayInstanceId,
      gatewayUrl: payload.gatewayUrl,
      gatewayEndpoints,
    };
  }

  async requestThreadTodoOperation<K extends ThreadTodoOperation>(
    target: FederationRemoteTarget, operation: K, request: ThreadTodoOperationRequest<K>,
  ): Promise<ThreadTodoOperationResponse<K>> {
    if (operation === "runAction" && request && "cyberAccessProgram" in request && request.cyberAccessProgram !== undefined) {
      const run = request as RunThreadTodoActionRequest;
      const todo = await dispatchReviewedTodoStart(target.instanceId, () => this.application?.domain(target.instanceId), run, this.reviewedStarts.signal);
      return { todo } as ThreadTodoOperationResponse<K>;
    }
    if (operation === "runAction" && request && "startNewThread" in request && request.startNewThread === true
      && this.todoQueueUnavailableInstance(target, "thread_todo_start_from_message")?.reason === "unsupported") {
      throw new Error("Update the card's PwrAgent owner to start a new thread from this handoff.");
    }
    if (operation === "runAction" && request && "messageTarget" in request && request.messageTarget !== undefined
      && this.todoQueueUnavailableInstance(target, "thread_todo_message")?.reason === "unsupported") {
      throw new Error("Update the card's PwrAgent owner to send requests to existing threads.");
    }
    // An older owner ignores placement and nests the thread anyway, so an
    // operator's pick must not reach it.
    if (operation === "runAction" && request && "placement" in request && request.placement !== undefined
      && this.todoQueueUnavailableInstance(target, "thread_todo_placement")?.reason === "unsupported") {
      throw new Error("Update the card's PwrAgent owner to choose where the new thread is filed.");
    }
    // An owner without siblings would drop the pick and nest the thread.
    if (operation === "runAction" && request && "placement" in request && request.placement === "sibling"
      && this.todoQueueUnavailableInstance(target, "thread_todo_placement_sibling")?.reason === "unsupported") {
      throw new Error("Update the card's PwrAgent owner to start a sibling thread.");
    }
    const unavailable = this.todoQueueUnavailableInstance(target, "thread_todos")
      ?? (operation === "raisePlan" ? this.todoQueueUnavailableInstance(target, "thread_todo_plan") : undefined);
    if (unavailable) {
      if (operation === "listTodos") {
        return { todos: [], unavailableInstances: [unavailable] } as ThreadTodoOperationResponse<K>;
      }
      if (unavailable.reason === "disconnected") throw new Error(`${unavailable.label} is disconnected.`);
      throw new Error(operation === "raisePlan" && this.todoQueueUnavailableInstance(target, "thread_todos") === undefined
        ? "This Federation owner does not support plan cards. Update that PwrAgent instance."
        : "This Federation owner does not support To-dos. Update that PwrAgent instance.");
    }
    const native = this.application?.client(target.instanceId);
    if (native) {
      return await requestNativeThreadTodoOperation(native, operation, (request ?? {}) as Record<string, unknown>) as ThreadTodoOperationResponse<K>;
    }
    return await this.rpcFor(target).request({ method: FEDERATION_THREAD_TODO_METHODS[operation], params: request,
      // The owner's run, or its GitHub review, can outlast an RPC timeout;
      // its card says how it ended either way.
      ...(operation === "runAction" || operation === "reviewCiDeployment" ? { timeoutMs: null } : {}),
    });
  }

  async requestOperatorQuestionOperation<K extends OperatorQuestionOperation>(
    target: FederationRemoteTarget, operation: K, request: OperatorQuestionOperationRequest<K>,
  ): Promise<OperatorQuestionOperationResponse<K>> {
    const queueOperation = operation === "list" || operation === "listPending" || operation === "markSeen" || operation === "reply";
    const unavailable = this.todoQueueUnavailableInstance(target, queueOperation ? "operator_requests" : "operator_questions");
    // A local refusal covers every scope. A plain reply would cause a
    // compatibility retry for each thread against the same unavailable peer.
    const emptyRead = (value: unknown) => ("batchThreads" in request && request.batchThreads
      ? { batch: "complete", value } : value) as OperatorQuestionOperationResponse<K>;
    if (unavailable) {
      if (operation === "list") {
        return emptyRead({ serverRequests: [], questions: [], seenKeys: [], unavailableInstances: [unavailable] });
      }
      if (operation === "listPending") return emptyRead([]);
      if (unavailable.reason === "disconnected") throw new Error(`${unavailable.label} is disconnected.`);
      throw new Error(`This Federation owner does not support ${queueOperation ? "the operator request queue" : "question dismissals"}. Update that PwrAgent instance.`);
    }
    if (operation === "listPending" && !this.remotePeerAdvertisesCapability(target.instanceId, "pending_request_control")) {
      return emptyRead([]);
    }
    const native = this.application?.client(target.instanceId);
    if (native) return await requestNativeOperatorQuestionOperation(native, operation, request) as OperatorQuestionOperationResponse<K>;
    const rpc = this.rpcFor(target);
    const input = { method: FEDERATION_OPERATOR_QUESTION_METHODS[operation], params: request };
    const observer = appRecorder;
    if (!observer?.operatorQueue || (operation !== "list" && operation !== "listPending")) {
      return await rpc.request(input);
    }
    const extra = "batchThreads" in request ? request.batchThreads?.length ?? 0 : 0;
    const scopes = "threadId" in request && request.threadId ? 1 + extra : 0;
    let mode: QueueMode = "error";
    try {
      const reply = await rpc.request<OperatorQuestionOperationResponse<K>>(input);
      const batch = (reply as { batch?: unknown } | null)?.batch;
      mode = batch === "complete" || batch === "split" ? batch : extra ? "fallback" : scopes ? "thread" : "full";
      return reply;
    } finally {
      if (observer === appRecorder) observer.operatorQueue(target.instanceId, operation, mode, scopes);
    }
  }

  /**
   * A peer's agent notices: its snapshot, or a dismiss or cancel there. A
   * peer without `agent_notifications` has none to show.
   */
  async requestAgentNotifications(
    target: FederationRemoteTarget,
    request: ManageAgentNotificationsRequest,
  ): Promise<ManageAgentNotificationsResponse> {
    // Reading needs thread_detail and changing needs turn_control, as the
    // owner's router requires. A peer that grants neither is not asked.
    const grant = request.action === "snapshot" ? "thread_detail" : "turn_control";
    const unsupported = this.todoQueueUnavailableInstance(target, "agent_notifications");
    const unavailable = unsupported ?? this.todoQueueUnavailableInstance(target, grant);
    if (unavailable) {
      if (request.action === "snapshot") return { ok: true, snapshot: { unread: [], scheduled: [], earlier: [] } };
      return { ok: false, error: { code: "unavailable", message: unavailable.reason === "disconnected"
        ? `${unavailable.label} is disconnected.`
        : unsupported
          ? `${unavailable.label} does not share agent notices. Update that PwrAgent instance.`
          : `${unavailable.label} does not allow this machine to change its notices.` } };
    }
    const { federationTarget: _target, ...owned } = request as ManageAgentNotificationsRequest & { federationTarget?: unknown };
    const native = this.application?.client(target.instanceId);
    if (native) return await requestNativeAgentNotifications(native, owned);
    return await this.rpcFor(target).request({
      method: request.action === "snapshot"
        ? FEDERATION_AGENT_NOTIFICATION_METHODS.snapshot
        : FEDERATION_AGENT_NOTIFICATION_METHODS.manage,
      params: owned,
    });
  }

  /**
   * Read a connected peer's Setup Proposals, stamped with the owner's clock.
   * Requires `setup_proposals`, `thread_detail`, and `pending_request_control`.
   */
  async requestSetupProposalsList(
    target: FederationRemoteTarget,
  ): Promise<SetupProposalListResponse> {
    const unavailable = this.todoQueueUnavailableInstance(target, "setup_proposals")
      ?? this.todoQueueUnavailableInstance(target, "thread_detail")
      ?? this.todoQueueUnavailableInstance(target, "pending_request_control");
    if (unavailable) {
      if (unavailable.reason === "disconnected") throw new Error(`${unavailable.label} is disconnected.`);
      return { proposals: [], ownerNow: Date.now() };
    }
    const native = this.application?.client(target.instanceId);
    if (native) return await requestNativeSetupProposalsList(native);
    return await this.rpcFor(target).request({
      method: FEDERATION_SETUP_PROPOSAL_METHODS.list,
      params: {},
    });
  }

  /**
   * Submit an operator Setup Proposal decision to its owning instance.
   * Requires `setup_proposals`, `pending_request_control`, and `turn_control`.
   */
  async requestSetupProposalDecide(
    target: FederationRemoteTarget,
    decision: SetupProposalDecision,
  ): Promise<SetupProposalDecideResponse> {
    const unsupported = this.todoQueueUnavailableInstance(target, "setup_proposals");
    const unavailable = unsupported
      ?? this.todoQueueUnavailableInstance(target, "pending_request_control")
      ?? this.todoQueueUnavailableInstance(target, "turn_control");
    if (unavailable) {
      if (unavailable.reason === "disconnected") {
        throw new Error(`${unavailable.label} is disconnected. Reconnect to review or decide this proposal.`);
      }
      throw new Error(unsupported
        ? `${unavailable.label} does not support remote Setup Proposal decisions. Update that PwrAgent instance.`
        : `${unavailable.label} does not allow this machine to decide its Setup Proposals.`);
    }
    const { federationTarget: _target, ...owned } = decision as SetupProposalDecision & { federationTarget?: unknown };
    const native = this.application?.client(target.instanceId);
    if (native) return await requestNativeSetupProposalDecide(native, owned);
    return await this.rpcFor(target).request({
      method: FEDERATION_SETUP_PROPOSAL_METHODS.decide,
      params: owned,
      // Applying a setup receipt can create a Setup Agent and read back settings.
      timeoutMs: null,
    });
  }

  async requestResearchOperation<K extends ResearchOperation>(
    target: FederationRemoteTarget,
    operation: K,
    request: ResearchOperationRequest<K>,
  ): Promise<ResearchOperationResponse<K>> {
    const unavailable = this.todoQueueUnavailableInstance(target, "thread_research");
    if (unavailable) {
      if (unavailable.reason === "disconnected") throw new Error(`${unavailable.label} is disconnected.`);
      throw new Error("This Federation owner does not support Research runs. Update that PwrAgent instance.");
    }
    const native = this.application?.client(target.instanceId);
    if (native) {
      return await requestNativeResearchOperation(native, operation, (request ?? {}) as Record<string, unknown>) as ResearchOperationResponse<K>;
    }
    return await this.rpcFor(target).request({
      method: FEDERATION_RESEARCH_METHODS[operation],
      params: request,
      ...(LONG_RUNNING_FEDERATION_RESEARCH_OPERATIONS.has(operation) ? { timeoutMs: null } : {}),
    });
  }

  publishOperatorQuestionsChanged(params: { backend: AppServerBackendKind; threadId: string }): void {
    this.forwardLocalBackendEvent({ backend: params.backend,
      notification: { method: "thread/operatorQuestions/changed", params } });
  }

  publishOperatorRequestsChanged(params: { reason: "requests" | "questions" | "seen"; backend?: AppServerBackendKind; threadId?: string }): void {
    // Thread-scoped question changes also reach the registry publisher.
    const thread = params.backend && params.threadId ? { backend: params.backend, threadId: params.threadId } : undefined;
    if (params.reason !== "questions" || !thread) this.application?.publisher.operatorChanged(undefined, params.reason, thread);
    this.forwardLocalBackendEvent({ backend: params.backend ?? "codex",
      notification: { method: "thread/operatorRequests/changed", params } });
    this.forwardLocalBackendEvent({ backend: params.backend ?? "codex",
      notification: { method: "thread/operatorRequestDetails/changed", params } });
  }

  /** One card change from this owner's live To-do feed. */
  publishThreadTodoDelta(delta: ThreadTodoFeedDelta): void {
    this.lastPublishedTodoFeed = { epoch: delta.epoch, revision: delta.revision };
    this.application?.publisher.ownerChanged({ interest: "todo_feed", delta: omitUndefinedFields(delta) });
    this.forwardLocalBackendEvent({ backend: delta.backend ?? "codex",
      notification: { method: "thread/todos/delta", params: delta } });
  }

  /**
   * The owner answers `threadTodos.raisePlan`, so a thread started there
   * from a card gets the card's steps as its own `plan` card.
   */
  remotePeerSupportsTodoPlan(target: FederationRemoteTarget): boolean {
    return this.todoQueueUnavailableInstance(target, "thread_todos") === undefined
      && this.todoQueueUnavailableInstance(target, "thread_todo_plan") === undefined;
  }

  /**
   * The owner serves `threadTodos.snapshot` and sends this viewer its deltas.
   * A native feed needs its own current ACK, even on a direct link.
   * A legacy direct connection uses capabilities. Through a legacy gateway,
   * a relay that predates the class drops it, so the acknowledgement arrives
   * only when every hop relays deltas, and the owner sends deltas exactly to
   * subscriptions that carry the class. Until it arrives, and after the
   * owner's status or route changes, the owner is listed on its markers.
   */
  remotePeerSupportsTodoFeed(target: FederationRemoteTarget): boolean {
    const instanceId = target.instanceId;
    if (this.todoQueueUnavailableInstance(target, "thread_todos") !== undefined) return false;
    const direct = this.router?.getConnection(instanceId);
    const hop = direct ? instanceId : this.nextHopPeerId(instanceId);
    const native = this.nativeWatches.get(instanceId)?.get("todo_feed");
    const connection = direct ?? (hop ? this.router?.getConnection(hop) : undefined);
    if (native || connection?.wireVersion === 3) {
      return !!native?.acknowledged && native.hasBase && !native.signal?.aborted && hop !== undefined && native.route === hop
        && (!direct || direct.capabilities.includes("thread_todo_feed"));
    }
    if (direct) return this.directPeerAdvertises(instanceId, instanceId, "thread_todo_feed");
    const route = this.todoFeedWatches.get(instanceId)?.route;
    return route !== undefined && route === hop;
  }

  /**
   * Subscribes to exactly these owners' `todo_feed` acknowledgements; see
   * `remotePeerSupportsTodoFeed`. The class is threadless, and the empty
   * selection leaves the merged selection of the other consumers unchanged.
   */
  setTodoFeedWatches(instanceIds: readonly FederationInstanceId[]): void {
    const next = new Set(instanceIds.filter(isFederationInstanceId));
    for (const instanceId of [...this.todoFeedWatches.keys()]) {
      if (!next.has(instanceId)) this.todoFeedWatches.delete(instanceId);
    }
    for (const instanceId of next) {
      if (!this.todoFeedWatches.has(instanceId)) this.todoFeedWatches.set(instanceId, {});
    }
    this.setEventSubscriptions(TODO_FEED_EVENT_CONSUMER_ID, [...next].map((sourceInstanceId) => ({
      sourceInstanceId,
      eventClasses: ["todo_feed" as const],
      threadSelection: { kind: "threads" as const, threads: [] },
    })));
  }

  private directPeerAdvertises(
    instanceId: FederationInstanceId,
    viaPeerId: FederationInstanceId | undefined,
    capability: FederationCapability,
  ): boolean {
    if (viaPeerId !== instanceId) return false;
    return this.router?.getConnection(instanceId)?.capabilities.includes(capability) ?? false;
  }

  publishThreadTodosChanged(
    event: ThreadTodosChangedEvent,
    options?: {
      skipNativeInvalidation?: boolean;
      nativeOnly?: boolean;
      feedEpoch?: string;
      feedRevision?: number;
    },
  ): void {
    if (!options?.skipNativeInvalidation) {
      const delta: ThreadTodoFeedDelta = {
        epoch: options?.feedEpoch ?? this.lastPublishedTodoFeed?.epoch ?? "",
        revision: options?.feedRevision ?? this.lastPublishedTodoFeed?.revision ?? 0,
        ...(event.backend !== undefined && event.threadId !== undefined
          ? { backend: event.backend, threadId: event.threadId }
          : {}),
      };
      this.application?.publisher.ownerChanged({ interest: "todo_feed", delta });
    }
    if (options?.nativeOnly) return;
    this.forwardLocalBackendEvent({ backend: event.backend ?? "codex",
      notification: { method: "thread/todos/changed", params: event } });
    // Detail-only viewers have no navigation subscription. Keep the sparse
    // navigation marker for background queues and also refresh selected details.
    this.forwardLocalBackendEvent({ backend: event.backend ?? "codex",
      notification: { method: "thread/todoDetails/changed", params: event } });
  }

  private remoteProjectService?: RemoteProjectService;

  setRemoteProjectService(service: RemoteProjectService): void {
    this.remoteProjectService = service;
  }

  abortRemoteProjectClones(): void {
    this.remoteProjectService?.abortClones();
  }

  drainRemoteProjectClones(): Promise<void> | undefined {
    return this.remoteProjectService?.drainClones();
  }

  remoteProjectViewerIsUncontained(instanceId: string): boolean {
    const enrolled = this.store().getPeer(instanceId);
    const relayed = this.remotePeerDirectory.get(instanceId);
    return [enrolled, relayed].every((peer) => peer?.permissionRole !== "contained"
      && peer?.status !== "revoked" && peer?.revokedAt === undefined);
  }

  async remoteProject(target: FederationRemoteTarget, request: RemoteProjectRequest): Promise<RemoteProjectResult> {
    if (localMemberRole() === "contained") throw new FederationRoleDeniedError("This instance cannot manage projects on other owners.");
    if (!this.remoteTargetSupportsCapability(target, REMOTE_PROJECT_MANAGEMENT_CAPABILITY)) {
      throw new Error("Update PwrAgent on the owning instance to add projects remotely.");
    }
    return await this.remoteBackend(target).remoteProject(request);
  }

  requireThreadFileRoute(instanceId: string): void {
    const hop = this.router?.getConnection(instanceId) ? instanceId : this.nextHopPeerId(instanceId);
    const next = hop ? this.router?.getConnection(hop) : undefined;
    if (!next?.pwf3ThreadFiles?.canSend()) throw new Error("Thread attachments require PWF3 THREADS_CORE v2 with blob write.");
  }

  remoteBackend(target: FederationRemoteTarget): FederationRemoteBackendClient {
    const rpc = this.rpcFor(target);
    let pendingReads = this.pendingReadsByRpc.get(rpc);
    if (!pendingReads) {
      pendingReads = new Map();
      this.pendingReadsByRpc.set(rpc, pendingReads);
    }
    return new DesktopRemoteBackend(
      () => this.application?.client(target.instanceId),
      () => getDesktopBackendRegistry().getLocalFilePrivateStorageRoots(),
      rpc,
      async (response) =>
        await this.hydrateThreadMessageOrigins(
          rewriteFederatedTranscriptImageUrlsForRenderer(
            response,
            target.instanceId,
          ),
          target.instanceId,
        ),
      async (input) => {
        if (!hasFederationTurnInputAttachments(input)) {
          return [...input];
        }
        if (
          !this.remotePeerAdvertisesCapability(
            target.instanceId,
            "turn_input_blobs",
          )
        ) {
          throw new Error(
            `${this.peerErrorLabel(target.instanceId)} does not support binary turn attachments.`,
          );
        }
        if (input.some((item) => item.type === "localFile" && item.mimeType === THREAD_FILE_MIME)) {
          this.requireThreadFileRoute(target.instanceId);
        }
        return await prepareOutgoingFederationTurnInput({
          input,
          localInstanceId: this.ensureLocalInstanceId(),
          targetInstanceId: target.instanceId,
          privateStorageRoots:
            getDesktopBackendRegistry().getLocalFilePrivateStorageRoots(),
          sendEnvelope: async (envelope) =>
            await this.sendEnvelopeToTargetWithBackpressure(
              target.instanceId,
              envelope,
            ),
        });
      },
      () => this.ensureLocalInstanceId(),
      this.preferredEngine && (() => this.preferredEngine?.(target)),
      pendingReads,
      () => {
        // A backend may outlive a route. Capture the owner's endpoint per read.
        // retireRelayedRoute forgets it even when the gateway session survives.
        const route = this.rpcFor(target);
        return () => this.rpcByPeer.get(target.instanceId) === route;
      },
    );
  }

  hydrateLiveThreadMessageOrigin(event: AgentEvent): AgentEvent {
    if (
      event.notification.method !== "item/started"
      && event.notification.method !== "item/completed"
    ) {
      return event;
    }
    const notificationParams = event.notification.params as Record<string, unknown>;
    const itemValue = notificationParams.item;
    if (
      !itemValue
      || typeof itemValue !== "object"
      || Array.isArray(itemValue)
    ) {
      return event;
    }
    const item = itemValue as Record<string, unknown>;
    const originValue = item.origin;
    if (
      item.type !== "userMessage"
      || !originValue
      || typeof originValue !== "object"
      || Array.isArray(originValue)
    ) {
      return event;
    }
    const origin = originValue as Record<string, unknown>;
    const sourceThreadValue = origin.sourceThread;
    if (
      !sourceThreadValue
      || typeof sourceThreadValue !== "object"
      || Array.isArray(sourceThreadValue)
    ) {
      return event;
    }
    const sourceThread = sourceThreadValue as Record<string, unknown>;
    if (typeof sourceThread.instanceId !== "string") {
      return event;
    }
    const instance = this.resolveThreadMessageOriginInstance(
      sourceThread.instanceId,
    );
    if (!instance) {
      return event;
    }
    const {
      celestialIcon: _callerCelestialIcon,
      instanceLabel: _callerInstanceLabel,
      ...trustedSourceThread
    } = sourceThread;

    return {
      ...event,
      notification: {
        ...event.notification,
        params: {
          ...notificationParams,
          item: {
            ...item,
            origin: {
              ...origin,
              sourceThread: {
                ...trustedSourceThread,
                instanceLabel: instance.label,
                ...(instance.celestialIcon
                  ? { celestialIcon: instance.celestialIcon }
                  : {}),
              },
            },
          },
        },
      },
    } as AgentEvent;
  }

  private resolveThreadMessageOriginInstance(
    instanceId: FederationInstanceId,
  ): { label: string; celestialIcon?: CelestialIconId } | undefined {
    let visible: FederationPeerSummary[] = [];
    try {
      visible = this.visiblePeers();
    } catch {
      // Early boot tests may not have initialized the app-state DB yet.
    }
    let peer = visible.find((candidate) => candidate.id === instanceId);
    if (!peer) {
      try {
        peer = this.store().getPeer(instanceId);
      } catch {
        // A source id remains actionable even when peer metadata is gone.
      }
    }
    return peer
      ? {
          label: formatFederationPeerDisplayLabel(peer),
          celestialIcon:
            this.celestialIconFor(instanceId) ?? peer.celestialIcon,
        }
      : undefined;
  }

  async hydrateThreadMessageOrigins(
    response: AppServerReadThreadResponse,
    ownerInstanceId = this.ensureLocalInstanceId(),
  ): Promise<AppServerReadThreadResponse> {
    return await hydrateFederatedThreadMessageOrigins({
      localInstanceId: this.ensureLocalInstanceId(),
      ownerInstanceId,
      response,
      resolveInstance: (instanceId) =>
        this.resolveThreadMessageOriginInstance(instanceId),
      resolveThread: async (source) => {
        const resolveOnInstance = async (instanceId: FederationInstanceId) => {
          if (instanceId === this.ensureLocalInstanceId()) {
            return await getDesktopBackendRegistry().resolveThread({
              backend: source.backend,
              threadId: source.threadId,
            });
          }
          return (
            await this.remoteBackend({ scope: "remote", instanceId }).resolveThread({
              backend: source.backend,
              threadId: source.threadId,
            })
          ).thread;
        };
        const preferred = await resolveOnInstance(source.instanceId).catch(
          () => undefined,
        );
        if (preferred) {
          return { instanceId: source.instanceId, thread: preferred };
        }
        if (!source.discoverAcrossInstances) {
          return undefined;
        }

        const candidateInstanceIds = new Set<FederationInstanceId>([
          this.ensureLocalInstanceId(),
          ...this.connectedPeerTargets()
            .filter((peer) => peer.capabilities.includes("thread_navigation"))
            .map((peer) => peer.target.instanceId),
        ]);
        candidateInstanceIds.delete(source.instanceId);
        const matches = (
          await Promise.all(
            [...candidateInstanceIds].map(async (instanceId) => {
              const thread = await resolveOnInstance(instanceId).catch(
                () => undefined,
              );
              return thread ? { instanceId, thread } : undefined;
            }),
          )
        ).filter(
          (match): match is {
            instanceId: FederationInstanceId;
            thread: AppServerThreadSummary;
          } => Boolean(match),
        );
        return matches.length === 1 ? matches[0] : undefined;
      },
    });
  }

  /**
   * The same backend-operations surface {@link remoteBackend} exposes for a
   * peer, served by this instance. Lets callers (the federation agent tools)
   * treat local and remote targets uniformly.
   */
  localBackend(): FederationBackendOperations {
    return localBackendOperations(() => this.factoryPeerHandler);
  }

  /** Federation's own listeners, which no thread may forward or stop. */
  private readonly controlPorts = (): number[] => {
    const ports = new Set<number>([
      getDesktopSettingsService().readFederationConfig().listenPort ?? 47830,
    ]);
    for (const port of this.outpostModelProxyManager.activeAndConfiguredPorts()) {
      ports.add(port);
    }
    return [...ports];
  };

  private readonly threadServers = new ThreadServers({ blockedPorts: () => this.controlPorts() });

  threadServices(): FederationServices {
    this.services ??= new DesktopThreadServices({
      instanceId: this.ensureLocalInstanceId(),
      allowForwarding: () => this.receiverPermissions().portForwarding,
      blockedPorts: this.controlPorts,
      servers: this.threadServers,
      threadExists: async (thread) => await getDesktopBackendRegistry().isThreadActiveForService(thread),
      threadNamesPort: async (thread, port) => {
        if (await this.threadServers.listens(thread, port)) return true;
        const registry = getDesktopBackendRegistry();
        return await threadNamesLoopbackPort(port, {
          readTerminals: () => registry.readThreadTerminalScreens(thread),
          readPage: async (before) => (await registry.readThread({
            ...thread, ...(before ? { before } : {}), limit: 100, viewOnly: true, includeAccounting: false,
            countsAsActivity: false, preserveAutomaticArchive: true,
          })).replay,
        });
      },
    });
    return this.services;
  }

  /** The window closed or reloaded: end its forwards and its view. */
  leaveThreadServices(windowId: number): void {
    this.serviceForwarder.leave(windowId);
    this.leaveServiceView(windowId);
  }

  /**
   * The window shows another thread. Its forwards stay up, since a browser tab
   * may be using one, until Stop Forwarding, the window closes, or the owner
   * withdraws the port.
   */
  private leaveServiceView(windowId: number): void {
    const view = this.serviceViews.get(windowId);
    if (!view) return;
    this.serviceViews.delete(windowId);
    const key = serviceViewKey(view);
    const discovery = this.serviceDiscovery.get(key);
    if (discovery && --discovery.views === 0) {
      this.serviceDiscovery.delete(key);
      discovery.servers?.abort.abort();
    }
    for (const cancel of this.listCancellations.get(windowId) ?? []) cancel();
    this.listCancellations.delete(windowId);
  }

  private listRemoteThreadServices(
    rpc: FederationRpcEndpoint | undefined,
    native: ReturnType<ReturnType<typeof bindDesktopEngine>["client"]>,
    instanceId: string,
    thread: ServiceThread,
    windowId: number,
  ): Promise<ThreadService[]> {
    const key = JSON.stringify([instanceId, thread.backend, thread.threadId]);
    let entry = this.pendingServiceLists.get(key);
    const source = native?.sessionSignal;
    if (entry && entry.source !== source) {
      entry.abort.abort(new Error("The service route changed."));
      entry = undefined;
    }
    if (!entry) {
      const abort = new AbortController();
      const request = native
        ? listNativeThreadServices(native, thread, abort.signal)
        : rpc!.request<ThreadService[]>({
          method: FEDERATION_SERVICE_METHODS.list,
          params: thread,
          timeoutMs: null,
          signal: abort.signal,
          singleFlightKey: `services.v1.list:${thread.backend}:${thread.threadId}`,
        });
      const promise = request.then(services => {
        if (source && !this.application?.serviceRouteActive(instanceId, source)) {
          throw new Error("The native service route changed.");
        }
        return services;
      }).finally(() => {
        if (this.pendingServiceLists.get(key) === created) {
          this.pendingServiceLists.delete(key);
        }
      });
      // Prevent unhandled rejections if every waiter leaves before a mock or late RPC settles.
      void promise.catch(() => undefined);
      const created = { source, abort, promise, waiters: 0 };
      entry = created;
      this.pendingServiceLists.set(key, entry);
    }
    const shared = entry;
    shared.waiters++;
    const cancellations = this.listCancellations.get(windowId) ?? new Set<() => void>();
    this.listCancellations.set(windowId, cancellations);
    return new Promise<ThreadService[]>((resolve, reject) => {
      const cancel = () => {
        if (--shared.waiters === 0) {
          if (this.pendingServiceLists.get(key) === shared) this.pendingServiceLists.delete(key);
          shared.abort.abort();
        }
        reject(new Error("Service viewer closed or changed thread."));
      };
      cancellations.add(cancel);
      shared.promise.then(resolve, reject).finally(() => {
        cancellations.delete(cancel);
        if (!cancellations.size && this.listCancellations.get(windowId) === cancellations) {
          this.listCancellations.delete(windowId);
        }
      });
    });
  }

  /** A missing domain client on a native route is a disconnect, not a legacy peer. */
  private serviceTransport(instanceId: string) {
    const native = this.application?.client(instanceId);
    if (native) return { native, rpc: undefined };
    const direct = this.router?.getConnection(instanceId);
    const hop = !direct && this.router ? this.nextHopPeerId(instanceId) : undefined;
    if ((direct ?? (hop ? this.router?.getConnection(hop) : undefined))?.wireVersion === 3) {
      throw new Error("The native service route is no longer available.");
    }
    return { native: undefined, rpc: this.rpcFor({ scope: "remote", instanceId }) };
  }

  async threadServiceAction(windowId: number, input: ServiceUiRequest): Promise<ServiceUiResponse> {
    const thread = serviceThread(input);
    const instanceId = input.instanceId ?? this.ensureLocalInstanceId();
    const remote = instanceId !== this.ensureLocalInstanceId();
    if (input.action === "open_link") return await this.openServiceLink(windowId, thread, instanceId, input.url);
    const previousView = this.serviceViews.get(windowId);
    if (input.action === "watch" && (!previousView || previousView.viewId !== input.viewId
      || previousView.instanceId !== instanceId || previousView.thread.backend !== thread.backend
      || previousView.thread.threadId !== thread.threadId)) {
      this.leaveServiceView(windowId);
      const started = { viewId: input.viewId, instanceId, thread };
      this.serviceViews.set(windowId, started);
      const key = serviceViewKey(started);
      const discovery = this.serviceDiscovery.get(key) ?? { views: 0 };
      discovery.views++;
      this.serviceDiscovery.set(key, discovery);
    }
    const view = this.serviceViews.get(windowId);
    const discovery = view && this.serviceDiscovery.get(serviceViewKey(view));
    const isViewing = (): boolean => Boolean(
      view && view.viewId === input.viewId && view.instanceId === instanceId
      && view.thread.backend === thread.backend && view.thread.threadId === thread.threadId
      && this.serviceViews.get(windowId) === view,
    );
    const assertViewing = (): void => {
      if (!isViewing()) throw new Error("Service viewer closed or changed thread.");
    };
    if (input.action === "leave") {
      if (view?.viewId === input.viewId) this.leaveServiceView(windowId);
      return { services: [], forwards: [] };
    }
    assertViewing();
    if (input.action === "disconnect") {
      if (typeof input.forwardId !== "string") throw new Error("Select a forward to disconnect.");
      this.serviceForwarder.disconnect(windowId, input.forwardId);
    }
    const remotePeer = remote ? this.visiblePeers().find((candidate) => candidate.id === instanceId) : undefined;
    if (remote) {
      if (remotePeer?.status !== "connected" || !this.viewerCapabilitiesFor(instanceId, remotePeer).includes(FEDERATION_SERVICE_CAPABILITY)) {
        throw new Error("Service forwarding requires a connected owner and gateway with service_forward_v1 support.");
      }
    }
    if (remote && input.action === "connect") this.assertPeerForwards(remotePeer);
    const { native, rpc } = remote ? this.serviceTransport(instanceId) : { native: undefined, rpc: undefined };
    if (input.action === "remove") {
      if (typeof input.serviceId !== "string") throw new Error("Select a service to remove.");
      if (native) {
        const service = (await listNativeThreadServices(native, thread)).find(entry => entry.serviceId === input.serviceId);
        assertViewing();
        if (!service) throw new Error("Service is no longer advertised.");
        await removeNativeThreadService(native, service.serviceId, service.port);
        assertViewing();
        this.pendingServiceLists.delete(JSON.stringify([instanceId, thread.backend, thread.threadId]));
      } else if (rpc) {
        await rpc.request({ method: FEDERATION_SERVICE_METHODS.remove, params: { ...thread, serviceId: input.serviceId } });
        assertViewing();
        const key = JSON.stringify([instanceId, thread.backend, thread.threadId]);
        this.pendingServiceLists.delete(key);
        rpc.invalidateSingleFlight?.(`services.v1.list:${thread.backend}:${thread.threadId}`);
      } else {
        this.threadServices().remove(thread, input.serviceId);
      }
    }
    if (input.action === "stop_server") {
      const { serverId, port } = input;
      if (typeof serverId !== "string" || !Number.isInteger(port)) throw new Error("Select a server to stop.");
      if (native) {
        await stopNativeThreadServer(native, thread, serverId, port!, SERVICE_LINK_TIMEOUT_MS);
      } else if (rpc) {
        await rpc.request({ method: FEDERATION_SERVICE_METHODS.stopServer, params: { ...thread, serverId, port }, timeoutMs: SERVICE_LINK_TIMEOUT_MS });
      } else {
        await this.threadServers.stop(thread, serverId, port!);
      }
      if (discovery) {
        discovery.servers?.abort.abort();
        discovery.servers = undefined;
      }
      assertViewing();
    }
    const finding = view && discovery && (input.discover || input.action === "stop_server")
      ? this.findThreadServers(view, discovery, rpc, native) : undefined;
    const scan = discovery?.servers;
    let services: ThreadService[];
    try {
      services = native || rpc
        ? await this.listRemoteThreadServices(rpc, native, instanceId, thread, windowId)
        : await this.threadServices().list(thread);
    } catch (error) {
      if (input.action === "watch" && !isViewing()) {
        return { services: [], forwards: [], cancelled: true };
      }
      throw error;
    }
    if (input.action === "watch" && !isViewing()) return { services: [], forwards: [], cancelled: true };
    assertViewing();
    // Never use caller-supplied owner/address/protocol to construct a listener or URL.
    if (!Array.isArray(services) || services.length > 64 || services.some((service) => service.ownerInstanceId !== instanceId
      || service.backend !== thread.backend || service.threadId !== thread.threadId
      || !["http", "https", "tcp"].includes(service.protocol))) throw new Error("Invalid service inventory from owner.");
    const serviceIds = new Set(services.map((service) => service.serviceId));
    for (const forward of this.serviceForwarder.list(windowId, instanceId, thread)) {
      if (!serviceIds.has(forward.service.serviceId)) this.serviceForwarder.disconnect(windowId, forward.forwardId);
    }
    if (input.action === "connect") {
      if (!native && !rpc) throw new Error("This service already runs on this machine. Connect from a remote thread viewer.");
      const service = services.find((entry) => entry.serviceId === input.serviceId);
      if (!service) throw new Error("Service is no longer advertised.");
      const live = new Set(this.serviceForwarder.list(windowId, instanceId, thread).map((forward) => forward.forwardId));
      const forward = await this.connectService(windowId, service, native ? createNativeServiceRpc(native, service) : rpc!, remotePeer);
      try { assertViewing(); }
      catch (error) {
        // A forward that was already up belongs to an earlier click.
        if (!live.has(forward.forwardId)) this.serviceForwarder.disconnect(windowId, forward.forwardId);
        throw error;
      }
    }
    const forwards = this.serviceForwarder.list(windowId, instanceId, thread).filter((forward) => forward.localPort > 0);
    // A poll that looks for no servers must answer as soon as its list does.
    const servers = finding && await finding;
    if (input.action === "watch" && !isViewing()) return { services: [], forwards: [], cancelled: true };
    assertViewing();
    const found = servers && scan === discovery?.servers && { servers };
    // Most threads have no ports; their viewers poll without reading
    // permissions or peers.
    if (!services.length && !servers?.length) return { services, forwards, ...found };
    if (remote) {
      const allowed = remotePeer?.receiverPermissions?.portForwarding;
      return { services, forwards, ...found, forwarding: allowed === undefined ? "unknown" : allowed ? "allowed" : "blocked" };
    }
    // The owner shows which peers hold a lease, so its operator can see that
    // a port is in use. Lease state is in memory; this reads no storage.
    const serviceHolders = services.flatMap((service) => {
      const holders = this.threadServices().leaseHolders(service.serviceId);
      return holders.length ? [{ serviceId: service.serviceId, holders }] : [];
    });
    const peersById = serviceHolders.length
      ? new Map(this.visiblePeers().map((candidate) => [candidate.id, candidate]))
      : undefined;
    const inbound = serviceHolders.map(({ serviceId, holders }) => ({
      serviceId,
      peerLabels: holders.map((peerId) => {
        if (peerId.startsWith(PHONE_PEER)) return "iPhone";
        const peer = peersById?.get(peerId);
        return peer?.shortLabel ?? peer?.label ?? "Federation peer";
      }),
    }));
    return {
      services,
      forwards,
      ...found,
      forwarding: this.receiverPermissions().portForwarding ? "allowed" : "blocked",
      inbound,
    };
  }

  /** The viewed thread's running servers, or undefined when its owner cannot tell, or not yet. */
  private async findThreadServers(
    view: ServiceView,
    discovery: ServiceDiscovery,
    rpc: FederationRpcEndpoint | undefined,
    native: ReturnType<ReturnType<typeof bindDesktopEngine>["client"]>,
  ): Promise<ThreadServer[] | undefined> {
    const source = native?.sessionSignal ?? rpc;
    let asked = discovery.servers;
    // The owner scans no more often than this, so asking sooner learns nothing.
    if ((native || rpc) && (!asked || asked.source !== source
      || (Number.isFinite(asked.at) && (Date.now() < asked.at || Date.now() - asked.at >= THREAD_SERVER_SCAN_MS)))) {
      asked?.abort.abort();
      const abort = new AbortController();
      const found = native
        ? listNativeThreadServers(native, view.thread, AbortSignal.any([abort.signal, AbortSignal.timeout(SERVICE_LINK_TIMEOUT_MS)]))
          .catch(() => undefined) // Older owners can still list declared ports.
        : this.listRemoteThreadServers(view.thread, rpc!);
      const next = asked = discovery.servers = { at: Infinity, source, abort, found };
      void found.then(() => { next.at = Date.now(); });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const servers = await Promise.race([
        native || rpc ? asked!.found : this.threadServers.list(view.thread),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), FIND_SERVERS_WAIT_MS); }),
      ]);
      if (asked !== discovery.servers || (native?.sessionSignal
        && !this.application?.serviceRouteActive(view.instanceId, native.sessionSignal))) return undefined;
      return servers;
    } finally {
      clearTimeout(timer);
    }
  }

  private async listRemoteThreadServers(thread: ServiceThread, rpc: FederationRpcEndpoint): Promise<ThreadServer[] | undefined> {
    try {
      const reply = await rpc.request<ThreadServer[]>({
        method: FEDERATION_SERVICE_METHODS.listServers, params: thread, timeoutMs: SERVICE_LINK_TIMEOUT_MS,
      });
      return Array.isArray(reply) ? reply.slice(0, 64).filter((server) => typeof server?.serverId === "string"
        && Number.isInteger(server.port) && typeof server.command === "string") : undefined;
    } catch {
      // An owner without this answers `method_not_found`. Declared ports still show.
      return undefined;
    }
  }

  private assertPeerForwards(peer: FederationPeerSummary | undefined): void {
    if (peer?.receiverPermissions?.portForwarding !== false) return;
    throw new ServiceLinkRefusal("forwarding_disabled");
  }

  private connectService(
    windowId: number,
    service: ThreadService,
    rpc: Parameters<FederationServiceForwarder["connect"]>[2],
    peer: FederationPeerSummary | undefined,
    fromLink = false,
    checkRoute?: () => void,
  ): Promise<ServiceForward> {
    const instanceId = service.ownerInstanceId;
    // Windowed streams need both ends; an older gateway refuses the open and the forward falls back to v1.
    const streams = this.viewerCapabilitiesFor(instanceId, peer)
      .includes(FEDERATION_SERVICE_V2_CAPABILITY) ? 2 : 1;
    return this.serviceForwarder.connect(windowId, service, rpc, {
      streams, fromLink,
      openTcp: streams === 2 ? async (lease, port, receive, closed, signal) => {
        checkRoute?.();
        return this.application?.tryTcp(instanceId, lease, port, receive, closed, signal);
      } : undefined,
    });
  }

  /**
   * A loopback link names a port on the machine that wrote it. For another
   * machine's thread, forward that port and move the link to the forward.
   */
  private async openServiceLink(
    windowId: number,
    thread: ServiceThread,
    instanceId: string,
    url: string | undefined,
  ): Promise<ServiceUiResponse> {
    const link = parseServiceLink(url);
    if (!url || !link) throw new Error("Only links to this thread's own machine can be forwarded.");
    if (instanceId === this.ensureLocalInstanceId()) return { services: [], forwards: [], linkUrl: url };
    const peer = this.visiblePeers().find((candidate) => candidate.id === instanceId);
    const machineId = this.localHostInfo?.machineId;
    if (machineId && peer?.host?.machineId === machineId && peer.host.outpost?.kind !== "outpost") {
      // Another profile on this machine shares its loopback.
      return { services: [], forwards: [], linkUrl: url };
    }
    const { service, forward } = await this.forwardLink(windowId, thread, instanceId, link);
    return { services: [service], forwards: [forward], linkUrl: forwardedLinkUrl(url, forward.localPort) };
  }

  /** Ask the owner to declare the port a link names, and forward it to `windowId`. */
  private async forwardLink(
    windowId: number, thread: ServiceThread, instanceId: string, link: ServiceLink,
    phoneRoute?: { bind: () => void; check: () => void },
  ) {
    const peer = this.visiblePeers().find((candidate) => candidate.id === instanceId);
    if (link.port < SERVICE_MIN_PORT) throw new Error(`Port ${link.port} cannot be forwarded. Ports start at ${SERVICE_MIN_PORT}.`);
    if (peer?.status !== "connected") throw new Error("The machine that runs this thread is not connected.");
    if (!this.viewerCapabilitiesFor(instanceId, peer).includes(FEDERATION_SERVICE_CAPABILITY)) {
      throw new Error("Service forwarding requires a connected owner and gateway with service_forward_v1 support.");
    }
    this.assertPeerForwards(peer);
    const { native, rpc } = this.serviceTransport(instanceId);
    let service: ThreadService | undefined;
    if (native) {
      service = await declareNativeThreadService(native, { ...thread, ...link }, SERVICE_LINK_TIMEOUT_MS, phoneRoute?.bind);
      phoneRoute?.check();
    } else if (rpc) {
      try {
        service = await rpc.request<ThreadService>({
          method: FEDERATION_SERVICE_METHODS.declareLink, params: { ...thread, ...link }, timeoutMs: SERVICE_LINK_TIMEOUT_MS,
        });
      } catch (error) {
        if ((error as { code?: unknown } | undefined)?.code !== "method_not_found") throw error;
        // An owner that predates links can still forward a port its agent advertised.
        const services = await rpc.request<ThreadService[]>({
          method: FEDERATION_SERVICE_METHODS.list, params: thread, timeoutMs: SERVICE_LINK_TIMEOUT_MS,
        });
        service = Array.isArray(services) ? serviceForLink(link, services) : undefined;
        if (!service) {
          throw new Error(`The machine that runs this thread needs a newer PwrAgent to open links. Update it, or ask the agent to advertise port ${link.port}.`, { cause: error });
        }
      }
    }
    // Never build a listener or URL from another thread's or owner's service.
    if (!service || service.ownerInstanceId !== instanceId || service.backend !== thread.backend
      || service.threadId !== thread.threadId || service.port !== link.port) {
      throw new Error("Invalid service declaration from owner.");
    }
    const checkRoute = native && phoneRoute?.check;
    const transport = native ? createNativeServiceRpc(native, service, checkRoute) : rpc!;
    const forward = await this.connectService(windowId, service, transport, peer, true, checkRoute);
    return { service, forward };
  }

  /** Phones have no window. Each page gets its own number, below any window's. */
  private phoneLinks = 0;

  /**
   * The port behind a localhost link that a phone paired here tapped. This
   * machine leases its own port as it does to a peer, and forwards another
   * owner's as its own viewer would, so each owner's rules decide.
   */
  async openPhoneLink(device: string, request: LinkOpen, signal: AbortSignal): Promise<PhoneLinkTarget> {
    const thread = serviceThread(request.thread);
    const { protocol, host, port, owner } = request;
    const link: ServiceLink = { protocol, host, port };
    if (owner !== undefined && owner !== this.ensureLocalInstanceId()) {
      const windowId = --this.phoneLinks;
      let ingress: AbortSignal | undefined;
      const close = () => {
        ingress?.removeEventListener("abort", close);
        this.serviceForwarder.leave(windowId);
      };
      const checkRoute = () => {
        if (ingress && !this.application?.serviceRouteActive(owner, ingress)) {
          throw new Error("The native service route changed.");
        }
      };
      try {
        signal.throwIfAborted();
        const { forward } = await this.forwardLink(windowId, thread, owner, link, {
          // Pin the live session after hashing, immediately before the only dispatch.
          bind: () => {
            ingress = this.application?.serviceRouteSignal(owner);
            if (!ingress) throw new Error("The native service route changed.");
            checkRoute();
          },
          check: checkRoute,
        });
        signal.throwIfAborted();
        checkRoute();
        ingress?.addEventListener("abort", close, { once: true });
        return {
          close,
          check: () => {
            checkRoute();
            if (!this.serviceForwarder.list(windowId, owner, thread).length) throw new Error("The computer that runs this thread stopped forwarding the port.");
          },
          connect: async () => {
            const socket = new Socket({ allowHalfOpen: true });
            socket.on("error", () => {});
            socket.connect(forward.localPort, "127.0.0.1");
            await once(socket, "connect");
            return { socket, touch() {}, close: () => { socket.destroy(); } };
          },
        };
      } catch (error) {
        close();
        throw error;
      }
    }
    const services = this.threadServices();
    const peerId = PHONE_PEER + device;
    const service = await services.declareLink({ ...thread, ...link });
    const { leaseId } = await services.lease(peerId, thread, service.serviceId);
    const renewal = setInterval(() => {
      try { services.renew(peerId, leaseId); }
      catch { clearInterval(renewal); }
    }, SERVICE_LEASE_MS / 3);
    renewal.unref();
    const close = () => {
      clearInterval(renewal);
      services.release(peerId, leaseId);
    };
    if (signal.aborted) {
      close();
      signal.throwIfAborted();
    }
    return {
      close,
      check: () => {
        if (!services.ownsLease(peerId, leaseId, service.serviceId, service.port)) {
          throw new Error("The computer that runs this thread stopped forwarding the port.");
        }
      },
      connect: async () => {
        const { socket, check, close } = await services.openRaw(peerId, leaseId, service.port);
        return { socket, touch: check, close };
      },
    };
  }

  receiverPermissions(config = getDesktopSettingsService().readFederationConfig()) {
    return {
      remoteShells: config.allowRemoteShells !== false,
      portForwarding: config.allowPortForwarding === true,
      filePush: config.allowFilePush === true,
      filePull: config.allowFilePull === true,
      filePullOutsideThreadDirectories: config.allowFilePullOutsideThreadDirectories === true,
    };
  }

  async resolveTranscriptFiles(target: FederationRemoteTarget, request: ResolveTranscriptFilesRequest) {
    const peer = this.visiblePeers().find((candidate) => candidate.id === target.instanceId);
    const blocked = (reason: NonNullable<ResolveTranscriptFilesResponse["unavailable"]>["reason"]): ResolveTranscriptFilesResponse =>
      ({ files: [], unavailable: { reason, owner: peer?.label } });
    if (!peer || peer.status === "revoked") return blocked("unavailable");
    if (!peer.capabilities.includes("file_pull")) return blocked("unsupported");
    if (peer.receiverPermissions?.filePull !== true) {
      return blocked(peer.receiverPermissions?.filePull === false ? "disabled" : "unavailable");
    }
    try {
      const native = this.application?.client(target.instanceId);
      if (native) return await requestNativeResolveTranscriptFiles(native, request);
      const { files } = await this.rpcFor(target).request<ResolveTranscriptFilesResponse>({
        method: FILE_RESOLVE_TRANSCRIPT_METHOD,
        params: { references: request.references, thread: request.thread },
      });
      return { files };
    } catch {
      return blocked(peer.status === "connected" ? "unavailable" : "offline");
    }
  }

  async pullMarkdownFile(target: FederationRemoteTarget, request: ReadMarkdownFileRequest) {
    const peer = this.visiblePeers().find((candidate) => candidate.id === target.instanceId);
    if (!peer?.capabilities.includes("file_pull")) throw new Error("The owning machine does not support file pull. Update PwrAgent on that machine.");
    if (peer.receiverPermissions?.filePull !== true) throw new Error("File pull is disabled on the owning machine. Enable Allow file pull in its Federation settings.");
    const native = this.application?.client(target.instanceId);
    if (native) {
      const compatible = native.threadsVersion < PWF3_VISUALIZATION_SNAPSHOT_VERSION
        ? { ...request, visualizationMessageId: undefined, visualizationTurnId: undefined }
        : request;
      return await pullDesktopMarkdown(native.transfers, compatible);
    }
    return await this.rpcFor(target).request<ReadMarkdownFileResponse>({
      method: FILE_PULL_MARKDOWN_METHOD,
      params: { ...previewSelector(request), thread: request.thread },
    });
  }

  async pushFile(target: FederationRemoteTarget, sourcePath: string, name?: string, options?: PushFederationFileOptions) {
    const peer = this.visiblePeers().find((candidate) => candidate.id === target.instanceId);
    if (!peer?.capabilities.includes("file_push")) throw new Error("The target does not support file push.");
    if (peer.receiverPermissions?.filePush !== true) throw new Error("The target does not allow incoming files.");
    const native = this.application?.client(target.instanceId);
    if (native) {
      const signal = options?.signal ? AbortSignal.any([options.signal, this.blobLifetime.signal]) : this.blobLifetime.signal;
      return pushFederationFile(native, sourcePath, name, { ...options, signal },
        this.resumableBlobTransport(target, true).waitForReconnect);
    }
    if (this.supportsResumableBlobs(target.instanceId)) {
      const signal = options?.signal ? AbortSignal.any([options.signal, this.blobLifetime.signal]) : this.blobLifetime.signal;
      return await pushResumableBlob(this.resumableBlobTransport(target), sourcePath, name, { ...options, signal });
    }
    return await pushFederationFile(this.rpcFor(target), sourcePath, name, options);
  }

  /** Wake only the upstream link that routes this handoff's target. */
  retryHandoffNow(targetInstanceId: string): void {
    if (!this.reconnectTimer || this.stopping || this.router?.getConnection(targetInstanceId)) return;
    const gateway = this.configuredGatewayInstanceId();
    const routedVia = this.remotePeerRoutes.get(targetInstanceId);
    if (routedVia && routedVia !== gateway) return;
    if (!gateway || (targetInstanceId !== gateway && !this.remotePeerDirectory.has(targetInstanceId))) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    void this.connectToGateway().catch((error) => this.handleClientConnectionFailure(error));
  }

  private supportsResumableBlobs(instanceId: string): boolean {
    if (!this.remotePeerAdvertisesCapability(instanceId, "resumable_blobs")) return false;
    const nextHop = this.nextHopPeerId(instanceId);
    const route = this.router?.getConnection(instanceId) ?? (nextHop ? this.router?.getConnection(nextHop) : undefined);
    if (route) return route.capabilities.includes("resumable_blobs");
    // Preserve the negotiated route feature during a drop between packaging
    // and push. Health still gates begin; a missing live socket is not a reason
    // to turn a held resumable handoff into a legacy single-shot send.
    const gateway = this.configuredGatewayInstanceId();
    return !gateway || gateway === instanceId
      || this.visiblePeers().some((peer) => peer.id === gateway && peer.capabilities.includes("resumable_blobs"));
  }

  private resumableBlobTransport(target: FederationRemoteTarget, native = false): ResumableBlobTransport {
    // The PWF3 session aborts before the carrier's closed promise removes the
    // upstream route and rejects outstanding RPCs. A send in that interval
    // still belongs to the link being replaced and must resume from a checkpoint.
    const upstreamSignal = () => {
      const nextHop = this.router?.getConnection(target.instanceId) ? target.instanceId : this.nextHopPeerId(target.instanceId);
      return nextHop === this.gatewayInstanceId ? this.pwf3Session?.signal : undefined;
    };
    const isConnected = () => !upstreamSignal()?.aborted && this.supportsResumableBlobs(target.instanceId)
      && this.visiblePeers().some(peer => peer.id === target.instanceId && peer.status === "connected");
    const waitForReconnect = async (signal?: AbortSignal): Promise<void> => {
      while (true) {
        signal?.throwIfAborted();
        if (this.stopping) throw new Error("Federation stopped.");
        const peer = this.visiblePeers().find((candidate) => candidate.id === target.instanceId);
        if (peer?.status === "revoked") throw new Error("The receiving peer was revoked.");
        if (peer?.status === "connected" && !upstreamSignal()?.aborted
          && (native ? this.application?.client(target.instanceId) : this.supportsResumableBlobs(target.instanceId))) return;
        await new Promise<void>((resolve, reject) => {
          const cleanup = (): void => {
            this.peerStatusListeners.delete(done);
            signal?.removeEventListener("abort", abort);
          };
          const done = (): void => { cleanup(); resolve(); };
          const abort = (): void => { cleanup(); reject(signal?.reason); };
          this.peerStatusListeners.add(done);
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
        });
      }
    };
    return {
      localInstanceId: this.ensureLocalInstanceId(), targetInstanceId: target.instanceId,
      isConnected,
      connection: () => {
        const rpc = this.rpcFor(target);
        const link = upstreamSignal();
        const didDisconnect = (): boolean => link?.aborted === true || this.rpcByPeer.get(target.instanceId) !== rpc;
        return { rpc, didDisconnect, send: async (envelope) => {
          if (didDisconnect()) throw this.peerUnavailable(target.instanceId);
          await this.sendEnvelopeToTargetWithBackpressure(target.instanceId, envelope);
        } };
      },
      waitForReconnect,
      cancel: (identity) => {
        // A disconnected peer cannot receive cancellation. Deliver the tombstone
        // when health reports it connected; its 24-hour expiry also survives us.
        void waitForReconnect(this.blobLifetime.signal).then(async () => {
          await this.rpcFor(target).request({ method: FILE_PUSH_METHODS.cancel, params: identity, timeoutMs: null,
            signal: this.blobLifetime.signal });
        }).catch(() => undefined);
      },
    };
  }

  /** Writes one thread's handoff summary ahead of its transfer, for a bulk move. */
  async summarizeForHandoff(params: {
    targetInstanceId: string;
    backend: AppServerBackendKind;
    threadId: string;
    handoffId: string;
    choice: ThreadHandoffContinuationChoice;
    signal: AbortSignal;
    onState: (state: ThreadHandoffSummarizeState) => void;
  }): Promise<ThreadHandoffSummary> {
    const continuation = this.continuationHandoffBackend;
    const handoff = this.threadHandoffService;
    if (!continuation || !handoff) throw new Error("Federation is not running on this machine.");
    await handoff.preflightContinuation({
      targetInstanceId: params.targetInstanceId,
      sourceThreadId: params.threadId,
      sourceBackend: params.backend,
      operation: "move",
    });
    return await continuation.summarize({
      backend: params.backend, threadId: params.threadId, handoffId: params.handoffId,
      mode: params.choice.summaryMode ?? "agent", runningPolicy: params.choice.runningPolicy ?? "wrap_up",
      signal: params.signal, onState: params.onState,
    });
  }

  async handoffInstanceThread(request: HandoffInstanceThreadRequest, sourceInstanceId?: string, sendOptions?: ThreadHandoffSendOptions): Promise<HandoffInstanceThreadResult> {
    if (!sourceInstanceId || sourceInstanceId === this.localFederationInstanceId()) {
      if (!this.threadHandoffService) throw new Error("Federation is not running on the source instance.");
      return await this.threadHandoffService.send(request, sendOptions);
    }
    const peer = this.visiblePeers().find((candidate) => candidate.id === sourceInstanceId);
    if (!peer?.capabilities.includes("thread_handoff")) throw new Error("Update PwrAgent on the source machine to enable thread handoff.");
    const native = this.application?.client(sourceInstanceId);
    if (native) return native.sendHandoff(request);
    return await this.rpcFor({ scope: "remote", instanceId: sourceInstanceId }).request<HandoffInstanceThreadResult>({
      method: THREAD_HANDOFF_METHODS.send, params: request, timeoutMs: null,
    });
  }

  /**
   * Viewer-side control client for a peer's remote PTY sessions. Streamed
   * output/exit/error frames arrive via {@link onRemotePtyEvent}.
   */
  remotePty(target: FederationRemoteTarget): FederationRemotePtyOperations {
    const peer = this.visiblePeers().find((candidate) => candidate.id === target.instanceId);
    if (peer?.receiverPermissions?.remoteShells === false) throw new Error("The target does not allow remote shells.");
    // Disconnect retires the RPC endpoint, but a terminal can survive it.
    const client = () => new FederationRemotePtyClient(this.rpcFor(target));
    return this.application?.remotePty(target.instanceId, client) ?? client();
  }

  private nativeReader(target: FederationRemoteTarget) {
    return this.application?.navigation(target.instanceId) ?? this.application?.reader(target.instanceId);
  }

  private missingNativeReader(target: FederationRemoteTarget) {
    const code = this.listVisiblePeers().some(peer => peer.instanceId === target.instanceId && peer.status === "connected")
      ? WireErrorCode.ERR_UPGRADE_REQUIRED : WireErrorCode.ERR_PEER_OFFLINE;
    return { ok: false as const, error: { code, retryable: wireRetryable[code] } };
  }

  async readPwf3Collection(target: FederationRemoteTarget, request: CollectionRead) {
    return this.nativeReader(target)?.read(request, 5000, AbortSignal.timeout(5000)) ?? this.missingNativeReader(target);
  }

  async describePwf3Thread(target: FederationRemoteTarget, request: DescribeRequest) {
    return this.nativeReader(target)?.describe(request, 5000, AbortSignal.timeout(5000)) ?? this.missingNativeReader(target);
  }

  onRemotePtyEvent(
    listener: (event: FederationPtyStreamEvent) => void,
  ): () => void {
    this.remotePtyEventListeners.add(listener);
    return () => {
      this.remotePtyEventListeners.delete(listener);
    };
  }

  private rpcFor(target: FederationRemoteTarget): FederationRpcEndpoint {
    if (!isRemoteFederationTarget(target)) {
      throw new Error("Federation target is not remote.");
    }
    let rpc = this.rpcByPeer.get(target.instanceId);
    if (!rpc) {
      rpc = new FederationRpcEndpoint({
        localInstanceId: this.ensureLocalInstanceId(),
        remoteInstanceId: target.instanceId,
        sendEnvelope: (envelope, callbacks) =>
          this.sendEnvelopeToTarget(target.instanceId, envelope, callbacks),
        cancelEnvelope: (envelopeId) =>
          this.cancelEnvelopeToTarget(target.instanceId, envelopeId),
        sendOneWay: (envelope) => this.sendServiceFrame(target.instanceId, envelope),
      });
      this.rpcByPeer.set(target.instanceId, rpc);
      if (!this.client && this.lastConnectionError) this.rpcsOpenedDuringOutage.add(target.instanceId);
    }
    return rpc;
  }

  /** The owner's page with every row filled in, for callers inside this process. */
  async remoteNavigationQueryPage(
    target: FederationRemoteTarget,
    request: NavigationQueryRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationQueryPage> {
    const page = await this.remoteNavigationReader(target, request, rpcOptions)(request);
    return expandNavigationRemoteOwner({ ...page, remoteOwner: this.remoteNavigationOwner(target) });
  }

  /** Bind one engine across legacy page resizing and baseline repair. */
  remoteNavigationReader(
    target: FederationRemoteTarget,
    request: NavigationQueryRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): (page: FederationNavigationPageRequest) => Promise<FederationNavigationPageResult> {
    if (request.inventory === "viewer") throw new Error("Viewer navigation inventory is available only on its local machine.");
    if (request.query.kind === "exact" && request.query.resolveFromOwners) {
      throw new Error("Owner-resolved navigation is available only to this machine's viewer inventory.");
    }
    const engine = FederationCoordinator.sidebar(request, this.navigationEngines(target));
    return async page => {
      try {
        const result = await engine.sidebar(navigationRequestForOwner(page, target), rpcOptions);
        rpcOptions?.signal?.throwIfAborted();
        return result;
      } catch (error) {
        if (hasFederationErrorCode(error, "method_not_found")) throw this.navigationUpgradeRequired(target.instanceId);
        throw error;
      }
    };
  }

  /** Resolve one owner with the same metadata precedence as visiblePeers(). */
  private navigationPeer(id: FederationInstanceId) {
    if (id === this.localInstanceId || !isFederationInstanceId(id)) return undefined;
    const direct = this.router?.getConnection(id);
    const effective = this.resolveEffectivePeer(
      id,
      this.store().getPeer(id),
      this.remotePeerDirectory.get(id),
      direct,
    );
    if (!effective) return undefined;
    return {
      remembered: effective,
      label: effective.label,
      profileName: effective.profileName,
      status: effective.status,
      navigationQueryProtocol: effective.navigationQueryProtocol,
      celestialIcon: direct ? undefined : effective.celestialIcon,
    };
  }

  private updateConnectedDefaultLabel(id: string, peer?: Pick<FederationPeerSummary, "status" | "profileName" | "label">): void {
    const index = this.connectedDefaultLabels;
    if (!index) return;
    const previous = index.byPeer.get(id);
    const label = peer?.status === "connected" && peer.profileName === "default" ? peer.label : undefined;
    if (previous === label) return;
    if (previous !== undefined) {
      index.byPeer.delete(id);
      const remaining = index.counts.get(previous)! - 1;
      if (remaining) index.counts.set(previous, remaining);
      else index.counts.delete(previous);
    }
    if (label !== undefined) {
      index.byPeer.set(id, label);
      index.counts.set(label, (index.counts.get(label) ?? 0) + 1);
    }
  }

  private hasConnectedDefaultLabel(label: string): boolean {
    if (!this.connectedDefaultLabels) {
      const peers = this.visiblePeers();
      this.connectedDefaultLabels = { byPeer: new Map(), counts: new Map() };
      for (const peer of peers) this.updateConnectedDefaultLabel(peer.id, peer);
    }
    return this.connectedDefaultLabels.counts.has(label);
  }

  /** Read this viewer's current owner metadata after the page RPC settles. */
  remoteNavigationOwner(target: FederationRemoteTarget): NavigationRemoteOwner {
    const id = target.instanceId;
    const peer = this.navigationPeer(id);
    const instanceLabel = peer?.status === "connected"
      ? formatFederationPeerTargetLabels(peer, label => this.hasConnectedDefaultLabel(label)).label : id;
    return {
      instanceId: id,
      instanceLabel,
      capabilities: this.viewerCapabilitiesFor(id, peer?.remembered),
      peerStatus: peer?.status ?? "connected",
      celestialIcon: peer && (this.celestialIconFor(id) ?? peer.celestialIcon),
    };
  }

  async remoteReleaseNavigationAttentionView(target: FederationRemoteTarget, request: NavigationAttentionViewReleaseRequest): Promise<void> {
    this.assertRemoteNavigationQueryProtocol(target);
    const { federationTarget: _target, ...ownerRequest } = request;
    await this.remoteBackend(target).releaseNavigationAttentionView(ownerRequest);
  }

  async remoteMarkNavigationDirectorySeen(target: FederationRemoteTarget, request: MarkNavigationDirectorySeenRequest): Promise<MarkNavigationDirectorySeenResponse> {
    this.assertRemoteNavigationQueryProtocol(target);
    const { federationTarget: _target, ...ownerRequest } = request;
    try {
      return await this.remoteBackend(target).markNavigationDirectorySeen(ownerRequest);
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) throw this.navigationUpgradeRequired(target.instanceId);
      throw error;
    }
  }

  async remoteRemoveNavigationDirectory(target: FederationRemoteTarget, request: RemoveNavigationDirectoryRequest): Promise<RemoveNavigationDirectoryResponse> {
    this.assertRemoteNavigationQueryProtocol(target);
    const { federationTarget: _target, ...ownerRequest } = request;
    try {
      return await this.remoteBackend(target).removeNavigationDirectory(ownerRequest);
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) throw this.navigationUpgradeRequired(target.instanceId);
      throw error;
    }
  }

  async remoteNavigationLaunchpadConfig(
    target: FederationRemoteTarget,
    request: NavigationLaunchpadConfigRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationLaunchpadConfigResponse> {
    this.assertRemoteNavigationQueryProtocol(target);
    const backend = this.remoteBackend(target);
    if (!backend.getNavigationLaunchpadConfig) throw this.navigationUpgradeRequired(target.instanceId);
    const { federationTarget: _federationTarget, ...ownerRequest } = request;
    try {
      return await backend.getNavigationLaunchpadConfig(ownerRequest, rpcOptions);
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) throw this.navigationUpgradeRequired(target.instanceId);
      throw error;
    }
  }

  private navigationEngines(target: FederationRemoteTarget) {
    return FederationCoordinator.bind({
      preferred: this.preferredEngine && (() => this.preferredEngine?.(target)),
      client: () => {
        let clientError: CommandError | undefined;
        if (this.application?.client) {
          try {
            const client = this.application.client(target.instanceId);
            if (client) return client;
          } catch (error) {
            if (!(error instanceof CommandError)) throw error;
            clientError = error;
          }
        }
        const navigation = this.nativeReader(target);
        return navigation && {
          navigation,
          peer: target.instanceId,
          ...(clientError ? { workspacePage: () => Promise.reject(clientError) } : {}),
        };
      },
      rpc: () => {
        this.assertRemoteNavigationQueryProtocol(target);
        return this.rpcFor(target);
      },
    });
  }

  async remoteNavigationSelectedDetail(
    target: FederationRemoteTarget,
    request: NavigationSelectedDetailRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationSelectedDetailResponse> {
    const engine = FederationCoordinator.remote(this.navigationEngines(target));
    let response: NavigationSelectedDetailResponse;
    try {
      response = await engine.selectedDetail(request, rpcOptions);
      rpcOptions?.signal?.throwIfAborted();
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) throw this.navigationUpgradeRequired(target.instanceId);
      throw error;
    }
    const admission = admittedDetails.get(response);
    const { codecBytes: _untrusted, ...content } = response;
    const ownerInstanceId = target.instanceId;
    const stamped: NavigationSelectedDetailResponse = {
      ...content, ref: { ...response.ref, ownerInstanceId },
      ...(admission?.codecBytes && { codecBytes: admission.codecBytes }),
    };
    if (response.thread) {
      const { instanceId, ...owner } = this.remoteNavigationOwner(target);
      stamped.thread = {
        ...response.thread,
        federation: {
          ...owner,
          ref: buildFederatedThreadRef({ backend: response.thread.source, instanceId, threadId: response.thread.id }),
        },
      };
    }
    // Only the viewer-added block has a separate JSON limit. The owner's
    // response was admitted by its engine before any fields were overwritten.
    const stamp = { ownerInstanceId, federation: stamped.thread?.federation, codecBytes: stamped.codecBytes };
    if (Buffer.byteLength(JSON.stringify(stamp)) > NAVIGATION_REMOTE_OWNER_MAX_BYTES) {
      throw new NavigationQueryError("navigation_item_too_large", "Navigation stamp exceeds its result budget.");
    }
    if (admission) admittedDetails.set(stamped, admission);
    return stamped;
  }

  async remoteNavigationQueueProjection(
    target: FederationRemoteTarget,
    request: NavigationQueueProjectionRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationQueueProjection> {
    const engine = FederationCoordinator.remote(this.navigationEngines(target));
    try {
      const page = await engine.queue(request, rpcOptions);
      rpcOptions?.signal?.throwIfAborted();
      const ownerInstanceId = target.instanceId;
      if (Buffer.byteLength(JSON.stringify({ ownerInstanceId })) > NAVIGATION_REMOTE_OWNER_MAX_BYTES) {
        throw new NavigationQueryError("navigation_item_too_large", "Navigation stamp exceeds its result budget.");
      }
      const stamped = { ...page, ref: { ...page.ref, ownerInstanceId } };
      const bytes = admittedQueues.get(page);
      if (bytes !== undefined) admittedQueues.set(stamped, bytes);
      return stamped;
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw this.navigationUpgradeRequired(target.instanceId);
      }
      throw error;
    }
  }

  async remoteNavigationSnapshot(
    target: FederationRemoteTarget,
    _request: Pick<GetNavigationSnapshotRequest, "backend" | "filter">,
    _selectionOverride?: FederationThreadSelection,
    _rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationSnapshot> {
    throw this.navigationUpgradeRequired(target.instanceId);
  }

  /** Resolve even a disconnected owner without requiring a live connection
   * or creating a local identity during startup and shutdown. */
  peerErrorLabel(id: FederationInstanceId): string {
    try {
      const peer = this.resolveEffectivePeer(
        id,
        isAppStateInitialized() ? this.store().getPeer(id) : undefined,
        this.remotePeerDirectory.get(id),
        this.router?.getConnection(id),
      );
      if (peer?.label && peer.label !== id) {
        return formatFederationPeerShortDisplayLabel({
          ...peer, shortLabel: this.shortNames.shortLabelFor(id, peer.label),
        });
      }
    } catch {
      // The profile may already be closed when outstanding requests fail.
    }
    return "Unknown peer";
  }

  private navigationUpgradeRequired(id: FederationInstanceId): FederationNavigationUpgradeRequiredError {
    return new FederationNavigationUpgradeRequiredError(this.peerErrorLabel(id));
  }

  private peerUnavailable(id: FederationInstanceId): FederationPeerUnavailableError {
    return new FederationPeerUnavailableError(id, `Federation peer “${this.peerErrorLabel(id)}” is not connected.`);
  }

  navigationActionOwnerLabel(target?: FederationTarget): string {
    if (target?.scope === "remote") return this.peerErrorLabel(target.instanceId);
    return "this machine";
  }

  private diagnosticInstanceLabel(instanceId: string): string {
    // Diagnostics must not disrupt transport during startup/teardown.
    try {
      if (instanceId === this.ensureLocalInstanceId()) {
        return this.instanceLabel || defaultInstanceLabel();
      }
      const visible = this.visiblePeers();
      const peer = visible.find((candidate) => candidate.id === instanceId)
        ?? this.remotePeerDirectory.get(instanceId as FederationInstanceId)
        ?? this.store().getPeer(instanceId as FederationInstanceId);
      return peer ? formatFederationPeerDisplayLabel(peer) : instanceId;
    } catch {
      return instanceId;
    }
  }

  private todoQueueUnavailableInstance(
    target: FederationRemoteTarget,
    capability: FederationCapability,
  ): TodoUnavailableInstance | undefined {
    const direct = this.router?.getConnection(target.instanceId);
    const peer = direct ? undefined : this.visiblePeerForCapabilities(target.instanceId);
    const connected = direct || peer?.status === "connected";
    const reason = !connected ? "disconnected"
      : !this.viewerCapabilitiesFor(target.instanceId, peer).includes(capability) ? "unsupported"
        : undefined;
    return reason ? { instanceId: target.instanceId, label: this.diagnosticInstanceLabel(target.instanceId), reason } : undefined;
  }

  private remotePeerAdvertisesCapability(
    instanceId: FederationInstanceId,
    capability: FederationCapability,
  ): boolean {
    const direct = this.router?.getConnection(instanceId);
    return (direct?.capabilities ?? this.visiblePeerForCapabilities(instanceId)?.capabilities ?? []).includes(capability);
  }

  private visiblePeerForCapabilities(instanceId: FederationInstanceId): FederationPeerSummary | undefined {
    try {
      return this.visiblePeers(new Set([instanceId]))[0];
    } catch {
      // The peer store may be unavailable early in startup.
      return undefined;
    }
  }

  private async stampRemotePinnedSummaryPage(
    target: FederationRemoteTarget,
    response: NavigationSnapshot,
  ): Promise<NavigationSnapshot> {
    const stamped = this.stampRemoteNavigationThreads(target, response.threads);
    return {
      ...response,
      federationTarget: target,
      unchanged: false,
      threads: stamped.threads,
      inboxThreadKeys: response.inboxThreadKeys.map(
        (threadKey) =>
          stamped.threadKeyBySourceKey.get(threadKey) ?? threadKey,
      ),
      directories: response.directories.map((directory) => ({
        ...directory,
        threadKeys: directory.threadKeys.map(
          (threadKey) =>
            stamped.threadKeyBySourceKey.get(threadKey) ?? threadKey,
        ),
      })),
    };
  }

  private stampRemoteNavigationThreads(
    target: FederationRemoteTarget,
    responseThreads: readonly NavigationThreadSummary[],
  ): {
    threads: NavigationThreadSummary[];
    threadKeyBySourceKey: Map<string, string>;
  } {
    // visiblePeers reads the app-state db (local instance id); during
    // early boot or in store-injected test harnesses that db may be
    // absent — fall back to the bare store record (mirrors the menu's
    // peer-lookup guard in main/index.ts).
    let visible: FederationPeerSummary[];
    try {
      visible = this.visiblePeers();
    } catch {
      visible = [];
    }
    const visiblePeer = visible.find(
      (candidate) => candidate.id === target.instanceId,
    );
    const peer = visiblePeer ?? this.store().getPeer(target.instanceId);
    // Same composed label as connectedPeerTargets so search chips and
    // thread rows agree with the window title on multi-profile peers.
    const instanceLabel = peer
      ? formatFederationPeerDisplayLabel(peer)
      : target.instanceId;
    const capabilities = this.viewerCapabilitiesFor(
      target.instanceId,
      visiblePeer,
    );
    const peerStatus = visiblePeer?.status ?? peer?.status;
    const threadKeyBySourceKey = new Map<string, string>();
    const threads = responseThreads.map((thread) => {
      const sourceKey = thread.federation?.ref
        ? federatedThreadIdentityKey(thread.federation.ref)
        : buildThreadIdentityKey(thread.source, thread.id);
      const existingOwner = thread.federation?.ref.target;
      const ownerInstanceId = existingOwner
        && isRemoteFederationTarget(existingOwner)
        ? existingOwner.instanceId
        : target.instanceId;
      const ownerVisiblePeer = visible.find(
        (candidate) => candidate.id === ownerInstanceId,
      );
      const ownerPeer =
        ownerVisiblePeer ?? this.store().getPeer(ownerInstanceId);
      const ownerLabel = ownerInstanceId === target.instanceId
        ? instanceLabel
        : ownerPeer
          ? formatFederationPeerDisplayLabel(ownerPeer)
          : thread.federation?.instanceLabel ?? ownerInstanceId;
      const ref = buildFederatedThreadRef({
        backend: thread.source,
        instanceId: ownerInstanceId,
        threadId: thread.id,
      });
      threadKeyBySourceKey.set(
        sourceKey,
        federatedThreadIdentityKey(ref),
      );
      return {
        ...thread,
        federation: {
          ref,
          instanceLabel: ownerLabel,
          peerStatus:
            ownerInstanceId === target.instanceId
              ? peerStatus
              : ownerVisiblePeer?.status ?? ownerPeer?.status,
          capabilities:
            ownerInstanceId === target.instanceId
              ? capabilities
              : this.viewerCapabilitiesFor(ownerInstanceId, ownerVisiblePeer),
          celestialIcon: ownerVisiblePeer?.celestialIcon,
        },
      };
    });
    return { threads, threadKeyBySourceKey };
  }

  /**
   * The granted set the VIEWER can act on for a peer: the live connection's
   * capabilities for a direct peer, the gateway-advertised set for a relayed
   * one. Both are authoritative — PTY relays through gateways as of #1289,
   * so nothing is withheld from a relayed peer.
   *
   * Single source of truth for every viewer-side stamp — the live snapshot
   * rows AND the pinned-row fallback served from cache. Copying the rule
   * into the fallback path instead would let the two drift, and the drift
   * that matters is silent: a pinned row offering a capability the live row
   * refuses, or withholding one it grants. `connectedPeerTargets()` is NOT a
   * substitute — it only knows directly connected peers.
   */
  private viewerCapabilitiesFor(
    instanceId: FederationInstanceId,
    visiblePeer: FederationPeerSummary | undefined,
  ): FederationCapability[] {
    const directConnection = this.router?.getConnection(instanceId);
    return directConnection
      ? [...directConnection.capabilities]
      : [...(visiblePeer?.capabilities ?? [])];
  }

  /** How this instance's sub-thread groups count a peer's threads as children. */
  peerChildSource(): PeerChildSource {
    return {
      localInstanceId: async () => (await this.health()).instanceId,
      summaries: this.remoteThreadSummaries(),
    };
  }

  /**
   * Stamped peer navigation summaries for bounded Cmd+K search and
   * the pinned-remote-thread merge. Unsupported full reads reject.
   * Navigation-based (not `listThreads`) so remote rows carry PR chips and
   * share local matching semantics without sending a full snapshot per query.
   */
  remoteThreadSummaries(): RemoteThreadSummaryCache {
    this.remoteThreadSummaryCache ??= new RemoteThreadSummaryCache({
      peers: () => this.connectedPeerTargets(),
      fetchSnapshot: (target, selection, rpcOptions) =>
        this.remoteNavigationSnapshot(target, {}, selection, rpcOptions),
      fetchPinnedSnapshot: async (target, threadKeys, rpcOptions, state) =>
        await this.stampRemotePinnedSummaryPage(target,
          await readFederationPinnedSnapshot(this.remoteBackend(target), threadKeys, rpcOptions, state,
            this.remoteTargetSupportsCapability(target, "navigation_page_deltas_v1"),
            this.remoteTargetSupportsCapability(target, "navigation_range_revalidation_v1"))),
      onPinnedRefreshProblem: (problem) => {
        log.warn("remote thread pin navigation refresh could not supply mounted rows", problem);
      },
      searchPeer: async (target, request, rpcOptions) => {
        const startedAt = Date.now();
        const backend = this.remoteBackend(target);
        if (!backend.searchNavigationThreads) {
          const unavailable = new Error(
            "Remote peer does not support bounded navigation search.",
          ) as Error & { code?: string };
          unavailable.code = "method_not_found";
          throw unavailable;
        }
        try {
          const response = rpcOptions
            ? await backend.searchNavigationThreads(request, rpcOptions)
            : await backend.searchNavigationThreads(request);
          const durationMs = Date.now() - startedAt;
          if (durationMs >= 1_000) {
            const responseBytes = Buffer.byteLength(
              JSON.stringify(response),
              "utf8",
            );
            log.info("remote bounded navigation search was slow", {
              durationMs,
              instanceId: target.instanceId,
              instanceLabel: this.diagnosticInstanceLabel(target.instanceId),
              method: "backend.searchNavigationThreads",
              queryLength: request.query.length,
              responseBytes,
              resultCount: response.results.length,
            });
          }
          return this.stampRemoteNavigationThreads(
            target,
            response.results,
          ).threads;
        } catch (error) {
          const durationMs = Date.now() - startedAt;
          const code =
            typeof error === "object"
            && error !== null
            && "code" in error
            && typeof error.code === "string"
              ? error.code
              : undefined;
          if (code === "method_not_found") {
            log.info("remote navigation search requires an owner upgrade", {
              instanceId: target.instanceId,
              instanceLabel: this.diagnosticInstanceLabel(target.instanceId),
              method: "backend.searchNavigationThreads",
              code,
            });
          } else {
            log.warn("remote bounded navigation search failed", {
              code,
              durationMs,
              error: error instanceof Error ? error.message : String(error),
              instanceId: target.instanceId,
              instanceLabel: this.diagnosticInstanceLabel(target.instanceId),
              method: "backend.searchNavigationThreads",
              queryLength: request.query.length,
            });
          }
          throw error;
        }
      },
      fetchArchivedThreads: async (target, backend, threadIds, rpcOptions) =>
        await lookupFederationArchivedThreads(
          this.remoteBackend(target), backend, threadIds, rpcOptions,
        ),
      peerStatus: (instanceId) => {
        try {
          const visible = this.visiblePeers();
          const peer = visible.find((candidate) => candidate.id === instanceId);
          return peer
            ? {
                status: peer.status,
                label: formatFederationPeerDisplayLabel(peer),
                celestialIcon: peer.celestialIcon,
                capabilities: this.viewerCapabilitiesFor(instanceId, peer),
              }
            : {};
        } catch {
          // Early boot: the app-state db backing visiblePeers may be absent.
          return {};
        }
      },
      hasNavigationSubscription: (instanceId, peer) => this.hasNavigationSubscription(instanceId, peer),
      routeSupportsGroupInvalidations: instanceId => this.routeSupportsGroupInvalidations(instanceId),
      onPeerInterestChanged: (interests) => {
        const byInstanceId = new Map(
          interests.map((interest) => [interest.instanceId, interest]),
        );
        this.setEventSubscriptions(
          REMOTE_THREAD_SUMMARY_EVENT_CONSUMER_ID,
          this.connectedPeerTargets()
            .filter(
              (peer) =>
                byInstanceId.has(peer.target.instanceId)
                && peer.capabilities.includes("event_subscriptions"),
            )
            .map((peer) => {
              const interest = byInstanceId.get(peer.target.instanceId)!;
              return {
                sourceInstanceId: peer.target.instanceId,
                eventClasses: ["navigation" as const],
                // An older gateway also filters relayed notifications by ID;
                // it must see broad demand until its discovery rules upgrade.
                threadSelection: this.routeSupportsGroupInvalidations(peer.target.instanceId) ? interest.threadSelection : { kind: "all" as const },
              };
            }),
        );
      },
      // Pinned-summary refreshes land in the background (the snapshot
      // merge never awaits a peer) — poke the renderer so its next
      // navigation refresh serves the fresh rows.
      onPinnedSummariesRefreshed: (instanceId, rowChanges) => {
        void getDesktopBackendRegistry()
          .publishLocalEvent({
            backend: "codex",
            notification: {
              method: "navigation/remoteThreadPins/changed",
              params: { instanceId, ...(rowChanges ? { rowChanges } : {}) },
            },
          })
          .catch((error: unknown) => {
            log.warn("remote pin summary refresh publish failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      },
      onArchivedMountsRemoved: (refs) => {
        const byInstance = new Map<string, Array<(typeof refs)[number]>>();
        for (const ref of refs) {
          if (!isRemoteFederationTarget(ref.target)) continue;
          const group = byInstance.get(ref.target.instanceId);
          if (group) group.push(ref);
          else byInstance.set(ref.target.instanceId, [ref]);
        }
        for (const [instanceId, group] of byInstance) {
          const single = group.length === 1 ? group[0] : undefined;
          void getDesktopBackendRegistry().publishLocalEvent({
            backend: single?.backend ?? "codex",
            notification: {
              method: "navigation/remoteThreadPins/changed",
              params: single
                ? { instanceId, threadId: single.threadId, pinned: false }
                : { instanceId, pinned: false, membershipChanged: true },
            },
          }).catch((error: unknown) => {
            log.warn("archived mount removal publish failed", { error: String(error) });
          });
        }
      },
    });
    return this.remoteThreadSummaryCache;
  }

  /** This machine's threads' sub-threads on peers, by parent identity key,
   * from saved pins. Reads local state only, so an offline peer's children
   * still count. */
  async peerSubthreadsOfLocalThreads(): Promise<Map<string, string[]>> {
    const pins = await getDesktopOverlayStore().listRemoteThreadPins();
    // No pins, no peer sub-threads. Only the identity is needed, not the
    // peer and config reads health() does, which could fail the sweep.
    return pins.length ? peerSubthreadChildren(pins, this.ensureLocalInstanceId()) : new Map();
  }

  /** Promote cross-instance children before the archive removes their row. */
  async ungroupRemoteChildrenOfArchivedThread(params: {
    backend: AppServerBackendKind;
    parentThreadId: string;
    expectedParent?: SetThreadParentRequest["expectedParent"];
  }): Promise<void> {
    const localInstanceId = (await this.health()).instanceId;
    if (!localInstanceId) return;
    const store = getDesktopOverlayStore();
    const archived = await store.getThreadOverlayState({ backend: params.backend, threadId: params.parentThreadId });
    const expected = params.expectedParent;
    if (expected !== undefined && (expected === null ? Boolean(archived?.parentThreadId)
      : archived?.parentThreadId !== expected.threadId
        || (archived.parentThreadBackend ?? params.backend) !== expected.backend
        || archived.parentThreadInstanceId !== expected.instanceId)) {
      throw new Error("Thread grouping changed before archive. Refresh the group and try again.");
    }
    // A pin's saved snapshot can trail its peer, which may already have moved
    // the thread under another parent. Read pins the way the sidebar and
    // sub-thread ordering do: this refreshes each snapshot a reachable peer
    // changed and drops pins it proved archived, without waiting on a peer.
    // The full pins read back then hold that live-or-fallback view, and they
    // are also what this store's own promotion boundary validates against.
    // Every local archive runs this, so a failed refresh (such as a pin over
    // the navigation row budget) falls back to the saved snapshots instead of
    // blocking the archive.
    try {
      await loadViewerNavigationPins(store, this.remoteThreadSummaries());
    } catch (error) {
      log.warn("archive promotion could not refresh pins from the live peer view", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const pins = await store.listRemoteThreadPins();
    const remoteChildren = pins.filter((pin) => pin.summary && isRemoteFederationTarget(pin.ref.target)
      && isPeerChildOfLocalThread({ ownerInstanceId: pin.ref.target.instanceId, summary: pin.summary,
        parent: { backend: params.backend, threadId: params.parentThreadId }, localInstanceId }));
    // The local SQLite boundary already handles an entirely local branch.
    const savedRemoteChildren = pins.filter((pin) => archived?.subthreadOrder?.includes(pin.ref.threadId));
    if (!archived?.parentThreadInstanceId && remoteChildren.length === 0 && savedRemoteChildren.length === 0) return;
    const localChildren = store.readArchiveSubthreadChildren({ backend: params.backend, threadId: params.parentThreadId });
    const children = [
      ...localChildren.map((summary) => ({ ref: buildFederatedThreadRef({ backend: summary.source,
        threadId: summary.id, instanceId: localInstanceId }), summary, instanceLabel: localInstanceId })),
      ...remoteChildren.map((pin) => ({ ref: pin.ref, summary: pin.summary!, instanceLabel: pin.instanceLabel })),
    ];
    // A leaf needs no promotion even if its remote parent is offline or has
    // never been mounted on this owner. Retained slots still need recovery.
    if (!children.length && !savedRemoteChildren.length) return;
    let cursor = archived;
    let cursorOwner = localInstanceId;
    let anchor = { backend: params.backend, threadId: params.parentThreadId, instanceId: localInstanceId };
    let parent: ArchiveSubthreadPromotion["parent"] = null;
    let parentSummary: NavigationThreadSummary | undefined;
    let parentInstanceLabel: string | undefined;
    const ancestryDeadlineAt = Date.now() + 10_000;
    const seen = new Set<string>();
    while (cursor?.parentThreadId) {
      const owner: string = cursor.parentThreadInstanceId ?? cursorOwner;
      const backend = cursor.parentThreadBackend ?? cursor.backend;
      const threadId = cursor.parentThreadId;
      const key = `${owner}:${backend}:${threadId}`;
      if (seen.has(key)) throw new Error("Cyclic archive ancestry. Refresh the group before archiving.");
      seen.add(key);
      const local = owner === localInstanceId ? await store.getThreadOverlayState({ backend, threadId }) : undefined;
      const cachedPin = pins.find((pin) => isRemoteFederationTarget(pin.ref.target)
        && pin.ref.target.instanceId === owner && pin.ref.backend === backend && pin.ref.threadId === threadId);
      let remote: NavigationThreadSummary | undefined;
      if (owner !== localInstanceId) {
        const target = { scope: "remote" as const, instanceId: owner };
        const page = await this.remoteNavigationQueryPage(target, {
          protocol: 2, consumer: "remote-window", inventory: "owner", backend, pageSize: 1,
          query: { kind: "exact", includeAncestry: false, identities: [{ backend, threadId, ownerInstanceId: owner }] },
          deadlineAt: ancestryDeadlineAt,
        }, { deadlineAt: ancestryDeadlineAt });
        if (page.protocol !== 2 || !page.complete || page.unchanged || page.nextCursor) {
          throw new Error("Wait for complete ancestor discovery before archiving.");
        }
        remote = page.entries.find(({ row }) => row.ref.backend === backend && row.ref.threadId === threadId
          && row.ref.ownerInstanceId === owner && row.source === backend && row.id === threadId)?.row;
        if (!remote) {
          if (page.coverage.state !== "complete") throw new Error("Wait for complete ancestor discovery before archiving.");
          const response = await this.remoteBackend(target).lookupArchivedThreads({ backend, threadIds: [threadId], includeParent: true },
            { deadlineAt: ancestryDeadlineAt });
          const thread = response.threads.find((row) => row.source === backend && row.id === threadId && row.archivedAt !== undefined);
          if (thread) {
            const link = response.parentLinks?.find((row) => row.backend === backend && row.threadId === threadId);
            if (!link) throw new Error("Upgrade the ancestor owner before resolving archived parent links.");
            remote = { inbox: { inInbox: false }, ...thread, parentThreadId: link.parentThreadId,
              parentThreadBackend: link.parentThreadBackend, parentThreadInstanceId: link.parentThreadInstanceId };
          }
        }
      }
      if (!local && !remote) throw new Error("The surviving ancestor is unavailable. Refresh the group before archiving.");
      if (local?.archiveRetentionStartedAt === undefined && local?.archiveTombstonedAt === undefined
        && remote?.archivedAt === undefined) {
        parent = { backend, threadId, instanceId: owner };
        parentSummary = remote;
        parentInstanceLabel = cachedPin?.instanceLabel ?? remote?.federation?.instanceLabel;
        break;
      }
      anchor = { backend, threadId, instanceId: owner };
      cursorOwner = owner;
      cursor = local ?? { ...remote!, backend, threadId, executionMode: "default", extraLinkedDirectories: [] };
    }
    // A child owner can publish its new parent before a later participant
    // disconnects. Saved direct-child slots retain that successful part of a
    // prior attempt even after this viewer has refreshed its cached summary.
    for (const pin of savedRemoteChildren) {
      if (!parent || !pin.summary || !isRemoteFederationTarget(pin.ref.target)
        || pin.summary.archivedAt !== undefined || pin.summary.parentThreadId !== parent.threadId
        || (pin.summary.parentThreadBackend ?? pin.summary.source) !== parent.backend
        || pin.summary.parentThreadInstanceId !== (pin.ref.target.instanceId === parent.instanceId ? undefined : parent.instanceId)
        || children.some(({ ref }) => federatedThreadIdentityKey(ref) === federatedThreadIdentityKey(pin.ref))) continue;
      children.push({ ref: pin.ref, summary: pin.summary, instanceLabel: pin.instanceLabel });
    }
    if (!children.length) return;
    if (new Set(children.map(({ ref }) => ref.threadId)).size !== children.length) {
      throw new Error("Ambiguous child identities. Refresh the group before archiving.");
    }
    const ordered = sortSubthreadSummaries(archived ?? {}, children.map((entry) => ({ ...entry,
      id: entry.ref.threadId, createdAt: entry.summary.createdAt })));
    const promotion: ArchiveSubthreadPromotion = {
      archived: { backend: params.backend, threadId: params.parentThreadId, instanceId: localInstanceId },
      anchor, expectedParent: archived?.parentThreadId ? { threadId: archived.parentThreadId,
        backend: archived.parentThreadBackend ?? params.backend, instanceId: archived.parentThreadInstanceId } : null,
      expectedChildOrder: archived?.subthreadOrder ?? [],
      parent, parentSummary, parentInstanceLabel, children: ordered.map(({ ref, summary, instanceLabel }) => ({ ref, summary, instanceLabel })),
    };
    const participants = new Set(ordered.flatMap(({ ref }) =>
      isRemoteFederationTarget(ref.target) ? [ref.target.instanceId] : []));
    participants.add(localInstanceId);
    if (parent) participants.add(parent.instanceId);
    // Resolve all capabilities before the first mutation. Never detach as an
    // offline or mixed-version fallback: leave the archive available to retry.
    for (const instanceId of participants) {
      if (instanceId === localInstanceId) continue;
      const target = { scope: "remote" as const, instanceId };
      this.assertRemoteNavigationQueryProtocol(target);
      if (!this.remoteTargetSupportsCapability(target, "thread_grouping")
        || !this.remoteTargetSupportsCapability(target, "archive_subthread_promotion_v1")) {
        throw new Error(`Archive child promotion is unavailable or denied on ${this.peerErrorLabel(instanceId)}.`);
      }
    }
    const apply = async (instanceId: string, dryRun: boolean) => {
      if (instanceId === localInstanceId) {
        const { threadIds, remoteMountsChanged } = store.applyArchiveSubthreadPromotion({ ...promotion, dryRun }, instanceId);
        if (remoteMountsChanged) await getDesktopBackendRegistry().publishLocalEvent({
          backend: params.backend,
          notification: { method: "navigation/remoteThreadPins/changed", params: { instanceId, membershipChanged: true } },
        });
        return threadIds;
      }
      const response = await this.remoteBackend({ scope: "remote", instanceId }).updateSubthreadOrder({
        backend: parent?.backend ?? params.backend, parentThreadId: parent?.threadId ?? params.parentThreadId,
        archivePromotion: { ...promotion, dryRun },
      });
      this.remoteThreadSummaryCache?.invalidate(instanceId);
      return response.threadIds ?? [];
    };
    for (const instanceId of participants) await apply(instanceId, true);
    store.prepareArchiveSubthreadPromotion(promotion, localInstanceId);
    // Commit the ancestor's slot replacement after every child owner accepts
    // the guarded relationship change; then refresh this viewer's cache.
    const commitOrder = [...participants].filter((id) => id !== localInstanceId && id !== parent?.instanceId);
    if (parent && parent.instanceId !== localInstanceId) commitOrder.push(parent.instanceId);
    commitOrder.push(localInstanceId);
    let parentOrder: string[] | undefined;
    for (const instanceId of commitOrder) {
      const order = await apply(instanceId, false);
      if (instanceId === parent?.instanceId) parentOrder = order;
    }
    if (parentSummary && parent && parentOrder) {
      await store.updateRemoteThreadPinSnapshots([{
        ref: buildFederatedThreadRef({ backend: parent.backend, threadId: parent.threadId, instanceId: parent.instanceId }),
        summary: { ...parentSummary, subthreadOrder: parentOrder }, instanceLabel: parentInstanceLabel ?? parent.instanceId,
      }]);
    }
  }

  async searchThreadContent(
    request: ThreadSearchRequest,
    local: (request: ThreadSearchRequest, signal?: AbortSignal) => Promise<ThreadSearchResponse>,
    onProgress?: (response: ThreadSearchResponse) => void,
    signal?: AbortSignal,
  ): Promise<ThreadSearchResponse> {
    const visible = this.visiblePeers();
    const localInstanceId = this.localInstanceId ?? "local";
    const localLabel = this.readRuntimeConfig().instanceLabel || defaultInstanceLabel();
    const localShortLabel = this.localInstanceId
      ? this.shortNames.shortNameFor(this.localInstanceId, localLabel)?.shortLabel
      : undefined;
    return await searchFederatedContent({
      request,
      local,
      localInstance: {
        instanceId: localInstanceId,
        label: localLabel,
        shortLabel: localShortLabel,
      },
      signal,
      onProgress,
      peers: visible
        .filter((peer) =>
          peer.status === "connected"
          && peer.capabilities.includes("thread_detail"),
        )
        .map((peer) => ({
          instanceId: peer.id,
          label: formatFederationPeerDisplayLabel(peer),
          shortLabel: peer.shortLabel,
          supportsThreadFilter: peer.capabilities.includes("thread_search_filter_v1"),
          backend: this.remoteBackend({ scope: "remote", instanceId: peer.id }),
        })),
    });
  }

  private async restartNow(): Promise<void> {
    try {
      // A queued restart can replace the reconnect timer after migration.
      // Keep its verified trial until the dial, a new invite, reset or shutdown.
      await this.stopTransport();
      this.shortNames.revive();
      const config = this.readRuntimeConfig();
      this.instanceLabel =
        config.instanceLabel || defaultInstanceLabel();
      this.instanceNotes = config.instanceNotes;
      try {
        this.localHostInfo = await collectFederationHostInfo();
      } catch {
        this.localHostInfo = undefined;
      }
      const mode = config.mode;
      // Host telemetry belongs to this process even when another instance
      // holds the Federation lease or Federation networking is disabled.
      this.pwf3Observability.start(this.observabilityIdentity());
      // The profile-scoped lease decides which app instance may run federation
      // for this profile: instances sharing a profile present the same
      // federation instance identity, so without the lease two of them evict
      // each other from the gateway in a connect/replace loop.
      if (isAppStateInitialized()) {
        const leaseCoordinator = getRuntimeFederationLeaseCoordinator();
        const leaseGate = await leaseCoordinator.applyMode(this, mode, this.sessionEnabledOverride === false);
        if (!leaseGate.enabled) {
          if (leaseGate.disabledReasonKind === "lease_held") {
            this.lastConnectionError = leaseGate.disabledReason;
          }
          await this.outpostModelProxyManager.reconcile();
          return;
        }
        try {
          await this.startAfterLeaseAcquired(mode, config);
        } catch (error) {
          // A startup failure after acquisition (e.g. unreadable federation
          // key material) must not keep the profile lease with no runtime
          // behind it: release so another instance can take over,
          // mirroring the messaging lease's startup-failure cleanup.
          await leaseCoordinator.releaseAfterStartupFailure(this);
          throw error;
        }
        return;
      }
      if (mode === "disabled") {
        await this.outpostModelProxyManager.reconcile();
        return;
      }
      await this.startAfterLeaseAcquired(mode, config);
    } finally {
      this.publishHealthChanged();
    }
  }

  private readRuntimeConfig(): FederationRuntimeConfig {
    const config = resolveFederationRuntimeConfig(
      getDesktopSettingsService().readFederationConfig(),
    );
    if (this.sessionEnabledOverride === false) return { ...config, mode: "disabled" };
    if (this.sessionEnabledOverride && config.mode === "disabled") {
      return { ...config, mode: config.gatewayEndpoints.length ? "client" : "gateway" };
    }
    return config;
  }

  private async startAfterLeaseAcquired(
    mode: DesktopFederationMode,
    config: FederationRuntimeConfig,
  ): Promise<void> {
    this.stopping = false;
    this.blobLifetime = new AbortController();
    // Startup fence: a concurrent stop flips `stopping` and bumps `walkEpoch`.
    // A stale startup continuation must not create or publish sockets
    // afterwards (the same guard connectToGateway uses per attempt).
    const startupEpoch = this.walkEpoch;
    const startupAborted = (): boolean =>
      this.stopping || this.walkEpoch !== startupEpoch;

    const localInstanceId = this.ensureLocalInstanceId();
    const router = new FederationRouter({
      localInstanceId,
      isDraining: () => this.shutdown.draining,
      peerRole: (peerId) => this.peerRole(peerId),
      auditRefusal: (event) => {
        this.pwf3Observability.recordRefusal({
          peerId: event.peerId,
          reason: event.reason,
          surface: "router",
        });
        appendFederationRefusalAudit(path.join(resolveActiveProfileDir(), "state"), event);
      },
      trustedRelayPeerId: () =>
        this.gatewayInstanceId
        ?? (isAppStateInitialized()
          ? desktopFederationState.read("gatewayInstanceId") || undefined
          : undefined),
      authenticatesRelayedOrigin: (claimedSourceInstanceId, sourcePeerId) =>
        this.authenticatesRelayedOrigin(claimedSourceInstanceId, sourcePeerId),
      resolveRelayNextHop: (targetInstanceId) =>
        this.nextHopPeerId(targetInstanceId),
      methodCapabilities: {
        [FEDERATION_PEER_ROLE_METHOD]: "peer_roles_v1",
        ...OUTPOST_HOST_POLICY_METHOD_CAPABILITIES,
        [OUTPOST_SYNC_METHOD]: OUTPOST_SYNC_CAPABILITY,
        [OUTPOST_SELF_UPDATE_METHOD]: OUTPOST_SELF_UPDATE_CAPABILITY,
        [FEDERATION_MEMBER_ROLE_DECLARE_METHOD]: "member_role_declaration_v1",
        [FEDERATION_PROBE_ROUTE_METHOD]: "peer_roles_v1",
        ...FEDERATION_BACKEND_METHOD_CAPABILITIES,
        [FEDERATION_MESSAGING_DESTINATION_METHOD]: "messaging_route",
        "messaging.destination.v2": "messaging_files",
        [MESSAGING_ORIGINALS_METHOD]: MESSAGING_ORIGINALS_CAPABILITY,
        ...FEDERATION_THREAD_TODO_CAPABILITIES,
        ...FEDERATION_OPERATOR_QUESTION_CAPABILITIES,
        ...FEDERATION_RESEARCH_CAPABILITIES,
        ...FEDERATION_AGENT_NOTIFICATION_CAPABILITIES,
        ...FEDERATION_SETUP_PROPOSAL_CAPABILITIES,
        ...FEDERATION_PTY_METHOD_CAPABILITIES,
        ...SERVICE_METHOD_CAPABILITIES,
        ...FILE_PUSH_METHOD_CAPABILITIES,
        [THREAD_HANDOFF_METHODS.send]: "thread_handoff",
        [THREAD_HANDOFF_METHODS.import]: "thread_handoff",
        [THREAD_HANDOFF_METHODS.prepare]: "thread_handoff",
        [FILE_PULL_MARKDOWN_METHOD]: "file_pull",
        [FILE_RESOLVE_TRANSCRIPT_METHOD]: "file_pull",
      },
      additionalRequiredCapabilities: (envelope) => envelope.method === MESSAGING_ORIGINALS_METHOD
        ? ["messaging_route", "thread_navigation"]
        : envelope.method === FEDERATION_MESSAGING_DESTINATION_METHOD
        ? ((envelope.params as FederationMessagingDestinationOperation)?.kind === "request"
          && (envelope.params as { request?: { operation?: string } }).request?.operation === "send_messaging_file"
          ? ["thread_navigation", "file_push"] : ["thread_navigation"])
        : envelope.method === FEDERATION_THREAD_TODO_METHODS.viewerStart
        ? ["thread_detail", "environment_actions"]
        : envelope.method === FEDERATION_THREAD_TODO_METHODS.runAction
        ? ["environment_actions"]
        : envelope.method === THREAD_HANDOFF_METHODS.import
          ? ["file_push", "turn_control", "environment_actions"]
          : envelope.method === THREAD_HANDOFF_METHODS.send
            ? ["turn_control", "environment_actions"]
            : envelope.method === THREAD_HANDOFF_METHODS.prepare
              ? ["environment_actions"]
              : additionalFederationSetupProposalCapabilities(envelope.method)
                ?? additionalFederationBackendCapabilities(envelope),
    });
    router.registerHandler(migrationMethod, async (envelope, source) => {
      const carrier = this.productionCarrier;
      const link = source && this.legacyLinks.get(source);
      if (!source || source !== envelope.sourceInstanceId || !carrier || !link
        || !this.pwf3Policy.gatewayReady || !link.capabilities.includes("pwf3_ready_v1")) {
        throw new Error("Migration requires a direct authenticated legacy connection");
      }
      const identity = await carrier.keys.loadOrCreate();
      const peer = this.store().getPeer(source);
      if (!peer?.pinnedPublicKeyPem || peer.revokedAt !== undefined || carrier !== this.productionCarrier
        || this.legacyLinks.get(source) !== link || router.getConnection(source)?.sendEnvelope !== link.sendEnvelope) {
        throw new Error("Migration peer unavailable");
      }
      const pin = carrier.pins().find(candidate => candidate.id === source);
      if (!pin) throw new Error("Migration peer not pinned");
      const grant = verifyMigration(envelope.params, pin, peer.pinnedPublicKeyPem, identity.id, link.sessionId);
      desktopFederationState.rememberPeerPwf3Checkout(source, link.resourceCheckoutProtocol === 2 ? peer.pinnedPublicKeyPem : undefined);
      return migrationProof(identity, source, link.sessionId, grant.scopes);
    });
    router.registerHandler(FEDERATION_PEER_ROLE_METHOD, (envelope) => ({ role: this.peerRole(envelope.sourceInstanceId) }));
    registerOutpostHostPolicyHandler(router, () => this.localOutpostHostPolicy());
    const pinnedGatewayOnOutpost = () => !this.stopping && this.localHostInfo?.outpost?.kind === "outpost"
      && this.gatewayInstanceId && this.gatewayInstanceId === desktopFederationState.read("gatewayInstanceId")
      && desktopFederationState.read("gatewayPublicKey") ? this.gatewayInstanceId : undefined;
    const syncProviders = registerOutpostModelSync(router, {
      pinnedGatewayOnOutpost,
      replace: (gateway, declarations) => getDesktopSettingsService().syncOutpostProviders(gateway, declarations),
    });
    const installUpdate = registerOutpostSelfUpdate(router, {
      pinnedGatewayOnOutpost,
      currentVersion: () => app.getVersion(),
      // A restart, not a stop: the headless host exits with its restart code
      // so the supervisor starts the installed version.
      requestRestart: () => {
        app.relaunch();
        app.quit();
      },
    });
    router.registerNotificationHandler(FEDERATION_PEER_ROLE_CHANGED_METHOD, (envelope, sourcePeerId) =>
      this.receivePeerRoleChanged(envelope, sourcePeerId));
    router.registerHandler(FEDERATION_MEMBER_ROLE_DECLARE_METHOD, (envelope, sourcePeerId) =>
      this.receiveMemberRoleDeclaration(envelope.sourceInstanceId, sourcePeerId, envelope.params));
    router.registerHandler(FEDERATION_PROBE_ROUTE_METHOD, async (envelope, sourcePeerId) => {
      if (
        !this.gatewayInstanceId
        || sourcePeerId !== this.gatewayInstanceId
        || envelope.sourceInstanceId !== this.gatewayInstanceId
      ) {
        throw new FederationRoleDeniedError(
          "Only the directly connected gateway may request route probes.",
        );
      }
      const payload = (envelope.params ?? {}) as {
        probeId?: unknown;
        targets?: unknown;
      };
      const allowedEndpoints = [
        ...this.configuredEndpoints,
        ...(this.gatewayUrl ? [this.gatewayUrl] : []),
      ];
      return await executePeerRouteProbeRequest({
        probeId: payload.probeId,
        targets: payload.targets,
        allowedGatewayEndpoints: allowedEndpoints,
      });
    });
    router.registerBlobChunkHandler(async (envelope) => {
      if (envelope.purpose === "file_push") {
        if (!this.filePushReceiver) throw new Error("File receiver is unavailable.");
        await this.filePushReceiver.receiveBlob(envelope);
        return;
      }
      await this.turnInputAttachmentReceiver.receive(
        envelope,
        envelope.sourceInstanceId,
      );
    });
    router.registerHandler(FEDERATION_MESSAGING_DESTINATION_METHOD, async (envelope) =>
      await handleFederationMessagingDestination(envelope.params as FederationMessagingDestinationOperation, envelope.sourceInstanceId,
        this.peerRole(envelope.sourceInstanceId) === "contained"));
    router.registerHandler(MESSAGING_ORIGINALS_METHOD, (envelope) =>
      this.messagingAttachmentExports.handle(envelope.sourceInstanceId, envelope.params,
        this.peerRole(envelope.sourceInstanceId) === "contained"));
    router.registerHandler("messaging.destination.v2", async (envelope) => {
      const operation = envelope.params as { kind?: string; authorization?: FederationMessagingDestinationOperation;
        method?: string; input?: Record<string, unknown> };
      if (operation?.kind !== "upload" || operation.authorization?.kind !== "authorize"
        || operation.authorization.check.tool !== "send_messaging_file"
        || !Object.values(FILE_PUSH_METHODS).includes(operation.method as typeof FILE_PUSH_METHODS[keyof typeof FILE_PUSH_METHODS])
        || operation.input?.binary === true) throw new FederationRoleDeniedError("Invalid scoped messaging upload.");
      const permission = await handleFederationMessagingDestination(operation.authorization, envelope.sourceInstanceId,
        this.peerRole(envelope.sourceInstanceId) === "contained");
      if (!("allowed" in permission) || !permission.allowed || !this.filePushReceiver) {
        throw new FederationRoleDeniedError("Messaging upload is not authorized for this thread.");
      }
      if (operation.method === FILE_PUSH_METHODS.begin && operation.input?.name !== "messaging-upload.bin") {
        throw new FederationRoleDeniedError("Scoped uploads use the messaging attachment name.");
      }
      return await this.filePushReceiver.handle(`contained-messaging:${envelope.sourceInstanceId}`, operation.method!, operation.input);
    });
    registerFederationThreadTodoHandlers(router, localThreadTodoOperations);
    registerFederationOperatorQuestionHandlers(router);
    registerFederationResearchHandlers(router, localResearchOperations);
    registerFederationAgentNotificationHandlers(router, manageLocalAgentNotifications);
    registerFederationSetupProposalHandlers(router, () => getDesktopBackendRegistry().setupProposalOperator);
    router.registerHandler(CHECKOUT_FEDERATION_METHOD, (envelope) => {
      if (!this.resourceCheckoutHandler || !this.resourceCheckoutPeerConnected(envelope.sourceInstanceId)) {
        throw new FederationRoleDeniedError("This Federation owner does not provide checkout access to the peer.");
      }
      return this.resourceCheckoutHandler(envelope.sourceInstanceId, envelope.params);
    });
    registerFactoryCpuFederationHandler({
      router,
      enrolledPeer: (instanceId) => this.store().getPeer(instanceId),
      // The upstream gateway is authenticated by its pinned enrollment,
      // even when it has no downstream peer-store row.
      pinnedGateway: () => this.gatewayInstanceId === desktopFederationState.read("gatewayInstanceId")
        && desktopFederationState.read("gatewayPublicKey") ? this.gatewayInstanceId : undefined,
      execute: (gateway, request) => {
        if (localMemberRole() !== "full" || !this.factoryCpuHandler) {
          throw new FederationRoleDeniedError("Factory CPU is unavailable.");
        }
        return this.factoryCpuHandler(gateway, request);
      },
    });
    const ownerBackend = localBackendOperations(() => this.factoryPeerHandler, () => this.receiverPermissions());
    registerFederationBackendHandlers({
      router,
      ownerHost: () => ownerCapabilities(getDesktopBackendRegistry()),
      backend: ownerBackend,
      remoteProjects: async (source, action, input) => {
        const service = this.remoteProjectService;
        if (this.stopping || !service || !this.remoteProjectViewerIsUncontained(source)
          || !this.remoteTargetSupportsCapability({ scope: "remote", instanceId: source }, REMOTE_PROJECT_MANAGEMENT_CAPABILITY)) {
          throw new FederationRoleDeniedError("This viewer needs a project-management grant on the owning instance.");
        }
        return await service.handle(source, action, input);
      },
      durableTurnRequests: this.durableTurnRequestService(),
      resolveTurnInput: async (input, sourceInstanceId) =>
        await this.turnInputAttachmentReceiver.resolveInput(
          input,
          sourceInstanceId,
        ),
      resolveSourceInstance: (instanceId) =>
        this.resolveThreadMessageOriginInstance(instanceId),
      onEnvironmentSetupProgress: (event, targetInstanceId) => {
        this.sendEnvironmentSetupProgress(event, targetInstanceId);
      },
      onTurnInputAccepted: (sourceInstanceId, thread, outcome) => {
        this.turnViewers.accepted(sourceInstanceId, thread, outcome);
      },
    });
    const push = {
      directory: () => getDesktopSettingsService().readFederationConfig().filePushDirectory?.trim() || app.getPath("downloads"),
      onCompleted: (peerId: string, result: FilePushResult) => {
        if (this.handoffFileReceipts.size >= 128) this.handoffFileReceipts.delete(this.handoffFileReceipts.keys().next().value!);
        this.handoffFileReceipts.set(result.path, { peerId, sizeBytes: result.sizeBytes, sha256: result.sha256 });
        this.messagingFileReceipts.record(peerId, result);
      },
    };
    this.filePushReceiver = new FederationFilePushReceiver({ ...push, allowed: () => this.receiverPermissions().filePush });
    registerFilePushHandlers(router, this.filePushReceiver);
    this.threadHandoffService = new ThreadInstanceHandoffService({
      backend: getDesktopBackendRegistry(),
      directory: path.join(resolveActiveProfileDir(), "state", "thread-handoffs"),
      // A history-only thread lands where a new Workspaces thread would.
      createHistoryWorkspace: () => createScratchProjectDirectory(),
      localInstanceId: () => this.ensureLocalInstanceId(),
      push: (instanceId, source, options) => this.pushFile({ scope: "remote", instanceId }, source, undefined, options),
      supportsResumable: (instanceId) => this.supportsResumableBlobs(instanceId),
      retryNow: (instanceId) => this.retryHandoffNow(instanceId),
      remoteImport: (instanceId, request) => this.application?.client(instanceId)?.importHandoff(request) ?? this.rpcFor({ scope: "remote", instanceId }).request({
        method: THREAD_HANDOFF_METHODS.import, params: request, timeoutMs: null,
      }),
      assertTarget: (instanceId) => {
        const peer = this.visiblePeers().find((candidate) => candidate.id === instanceId);
        if (!peer || !["thread_handoff", "turn_control", "environment_actions", "file_push"].every((capability) => peer.capabilities.includes(capability as typeof peer.capabilities[number]))) {
          throw new Error("The receiving instance must support thread handoff, turn control, environment actions, and file push.");
        }
        if (peer.receiverPermissions?.filePush !== true) throw new Error("Enable Allow file push on the receiving instance.");
      },
      assertMovable: async (threadId, backend = "codex") => {
        const scheduled = await ownerBackend.listScheduledThreadActions({ backend, threadId });
        if (scheduled.actions.length) throw new Error("Cancel the source thread's scheduled actions before Move, or use Copy.");
      },
      continuation: this.continuationHandoffBackend = createContinuationHandoffBackend({
        registry: () => getDesktopBackendRegistry(),
        settle: async (request) => await setLocalThreadSettled(request),
        historyDigest: threadHistoryDigest,
        assertAutomationAllowed: (provider) => assertDesktopProviderAutomationAllowed({ provider, callerOrigin: "federated_agent" }),
        log,
      }),
      supportsContinuation: (instanceId) => this.visiblePeers().some((peer) =>
        peer.id === instanceId && peer.capabilities.includes("thread_handoff_continuation_v1")),
      machineLabel: (instanceId) => {
        if (!instanceId) {
          const label = this.readRuntimeConfig().instanceLabel || defaultInstanceLabel();
          const id = this.localFederationInstanceId();
          return (id ? this.shortNames.shortLabelFor(id, label) : undefined) ?? label;
        }
        const peer = this.visiblePeers().find((candidate) => candidate.id === instanceId);
        return peer ? this.shortNames.shortLabelFor(peer.id, peer.label) ?? peer.label : "the receiving machine";
      },
      prepareTarget: (instanceId, request) => this.application?.client(instanceId)?.prepareHandoff(request) ?? this.rpcFor({ scope: "remote", instanceId }).request({
        method: THREAD_HANDOFF_METHODS.prepare, params: request, timeoutMs: null,
      }),
      receipt: (sourceInstanceId, file) => {
        const receipt = this.handoffFileReceipts.get(file.path);
        return this.receiverPermissions().filePush && receipt?.peerId === sourceInstanceId
          && receipt.sizeBytes === file.sizeBytes && receipt.sha256 === file.sha256;
      },
    });
    router.registerHandler(THREAD_HANDOFF_METHODS.send, (envelope) =>
      this.threadHandoffService!.send(envelope.params as HandoffInstanceThreadRequest));
    router.registerHandler(THREAD_HANDOFF_METHODS.import, (envelope) => {
      const params = envelope.params as ImportInstanceThreadRequest;
      if (params?.automatedInitiator === true) {
        assertDesktopProviderAutomationAllowed({
          provider: "codex",
          callerOrigin: "federated_agent",
        });
      }
      return this.threadHandoffService!.receive(envelope.sourceInstanceId, params);
    });
    router.registerHandler(THREAD_HANDOFF_METHODS.prepare, async (envelope) => {
      const params = envelope.params as Parameters<ThreadInstanceHandoffService["prepare"]>[0];
      if (params?.automatedInitiator === true) {
        assertDesktopProviderAutomationAllowed({
          provider: "codex",
          callerOrigin: "federated_agent",
        });
      }
      if (!this.receiverPermissions().filePush) {
        throw new Error("Enable incoming files on the receiving machine before handing off a thread.");
      }
      return await this.threadHandoffService!.prepare(params);
    });
    const filePullReader = new FederationFilePullReader({
      isVisualizationOutput: (file, thread) => isThreadVisualizationOutput(file, thread, {
        codexHome: thread.backend === "codex"
          ? getDesktopSettingsService().resolveStartupCodexHome() ?? resolveDefaultCodexHome()
          : undefined,
        agentSessionId: thread.backend === "acp:antigravity"
          ? getDesktopBackendRegistry().getAntigravityAgentSessionId(thread.threadId)
          : undefined,
      }),
      permissions: () => this.receiverPermissions(),
      resolveThread: (backend, threadId) =>
        resolveFilePullThread(getDesktopBackendRegistry(), backend, threadId),
    });
    router.registerHandler(FILE_PULL_MARKDOWN_METHOD, (envelope) => filePullReader.readMarkdown(envelope.params));
    router.registerHandler(FILE_RESOLVE_TRANSCRIPT_METHOD, (envelope) => filePullReader.resolveTranscript(envelope.params));
    this.ptyService = new FederationPtyService({
      historyStore: createTerminalHistoryStore(this.ensureLocalInstanceId()),
      allowOpen: () => this.receiverPermissions().remoteShells,
      spawnPty: async (params) => await spawnTerminalPty(params),
      resolveThreadCwd: async ({ backend, threadId }) => {
        // Owner-resolved shell + cwd from THIS instance's thread state; the
        // viewer never sends a path, so a compromised viewer cannot pick the
        // cwd or binary.
        const threads = await getDesktopBackendRegistry().listThreads({
          backend,
          callerReason: "federation-remote-pty",
        });
        const thread = threads.find((candidate) => candidate.id === threadId);
        if (!thread) {
          // Refuse rather than fall through to the home-directory default: a
          // shell should only ever open for a thread this instance actually
          // has. (A thread that exists but has no directory still gets the
          // same home fallback the local panel uses.)
          throw new Error(
            "Remote terminal thread was not found on the owning instance.",
          );
        }
        return resolveThreadTerminalCwd(thread);
      },
      sendNotification: (peerId, method, params) =>
        this.sendPtyNotification(peerId, method, params),
      onAudit: (entry) => {
        // The audit trail must show which machine drove the shell, not just
        // its opaque instance id.
        const label =
          this.store().getPeer(entry.peerId)?.label
          ?? this.remotePeerDirectory.get(entry.peerId)?.label
          ?? entry.peerId;
        this.store().appendAudit({
          peerId: entry.peerId,
          sessionId: entry.sessionId,
          kind: entry.kind,
          createdAt: Date.now(),
          detail: `${entry.detail} · ${label}`,
        });
      },
      log: {
        info: (message, meta) => log.info(message, meta),
        warn: (message, meta) => log.warn(message, meta),
      },
    });
    this.releaseWorktreeTerminalOwner = registerWorktreeTerminalOwner(this.ptyService);
    registerFederationPtyHandlers({
      router, service: this.ptyService,
      snapshotRaw: async (via, peer, request) => {
        if (!this.application) throw new Error("No PWF3 terminal session");
        return this.application.openRaw(peer, request, via);
      },
      openRelayed: async (via, peer, request) => {
        if (!this.application) throw new Error("No PWF3 terminal relay");
        return this.application.openRaw(peer, request, via);
      },
      openRaw: async (peer, request) => {
        if (!this.application) throw new Error("No PWF3 terminal session");
        return this.application.openRaw(peer, request);
      },
    });
    // One random prefix and a counter name every stream frame, as the RPC endpoint does.
    const serviceFramePrefix = `federation-service:${randomUUID()}:`;
    let serviceFrames = 0;
    const serviceRoute = (peerId: FederationInstanceId) => ({
      id: `${serviceFramePrefix}${(serviceFrames += 1)}`,
      sourceInstanceId: this.ensureLocalInstanceId(),
      targetInstanceId: peerId,
      createdAt: Date.now(),
    });
    registerFederationServices(router, this.threadServices(), {
      link: {
        notify: (peerId, method, params) => this.sendServiceFrame(peerId, {
          ...serviceRoute(peerId),
          kind: "notification",
          method,
          params,
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
        }),
        sendData: (peerId, frame) => this.sendServiceFrame(peerId, serviceDataEnvelope(frame, serviceRoute(peerId))),
      },
      viewer: this.serviceForwarder,
    });
    this.router = router;
    this.subscribeLocalBackendEvents();

    const noise =
      await getDesktopSettingsService().getOrCreateFederationNoiseStaticKeyPair();
    if (startupAborted()) return;
    const noiseStatic = noiseKeyPairFromRawPrivate(
      Buffer.from(noise.privateKeyBase64, "base64"),
    );

    const pairingHosts: string[] = [];
    this.application?.dispose();
    this.application = undefined;
    this.gatewayCapabilities = undefined;
    this.productionCarrier = undefined;
    this.carrierStartupFailed = false;
    const protocolMode = this.protocolMode();
    if (!this.pwf3Config && (protocolMode === "experimental_v3" || protocolMode === "auto")) {
      try {
        this.productionCarrier = this.pwf3Policy.build(
          getDesktopSettingsService(), localInstanceId, resolveActiveProfilePath("state/pwf3"),
          pairingHosts,
          pin => {
            const peer = this.store().getPeer(pin.id);
            if (peer?.revokedAt || peer?.status === "revoked") return { ...pin, revoked: true };
            return peer?.permissionRole === "contained" ? { ...pin, scopes: pin.scopes & 1n } : pin;
          },
          () => {
            // Reserve even revoked or invalid local identities against SAS shadowing.
            const pins = new Map<string, ReturnType<typeof gatewayPin> | undefined>();
            const config = getDesktopSettingsService().readFederationConfig();
            const permissions = this.receiverPermissions(config);
            const manage = this.nativeManagePeers(config);
            const admins = this.nativeAdmins(config);
            for (const peer of this.store().listPeerRecords({ includeRevoked: true })) {
              if (!peer.pinnedPublicKeyPem && peer.revokedAt === undefined && peer.status !== "revoked") continue;
              pins.set(peer.id, undefined);
              if (!peer.pinnedPublicKeyPem || peer.revokedAt !== undefined || peer.status === "revoked"
                || peer.status === "rejected" || peer.status === "disabled" || peer.id === localInstanceId) continue;
              try {
                pins.set(peer.id, trustedPeerPin(peer.id, peer.pinnedPublicKeyPem, peer.permissionRole,
                  peer.capabilities, permissions, manage.has(peer.id) && this.effectivePeerRole(peer.id, peer) === "full",
                  admins.has(peer.id) && this.effectivePeerRole(peer.id, peer) === "full"));
              } catch {
                // An unusable legacy key must never fall through to another pin.
              }
            }
            return pins;
          },
          {
            compressionEnabled: config.compressionEnabled,
            allowUnpackagedE2eMemorySecretStorage: isE2eMemorySecretStorageEnabled(process.env, app.isPackaged),
          },
        );
        const carrier = this.productionCarrier;
        if (carrier) {
          const command = await this.quicCommand();
          if (startupAborted()) return;
          if (command) {
            const connect = this.pwrdrvrConnect;
            carrier.quic = {
              command, busy: session => this.application?.busy(session) ?? false,
              // Read for each attempt. Nothing asks a STUN server before a sign-in.
              get iceServers() { return connect.iceServers; },
              get vpnPreference() { return getDesktopSettingsService().readFederationConfig().vpnPreference ?? "avoid"; },
            };
            carrier.observeQuic = observeQuicUpgrade;
          }
          const consume = (id: string) => {
            const pairing = this.pairingSessions;
            const open = pairing?.getSnapshot().session;
            if (!pairing || !open || open.state !== "open" || open.id !== id) throw new Error("Pairing closed");
            const result = pairing.cancel();
            if (!result.cancelled) throw new Error("Pairing cancelled");
            if (result.cancelledEnrollmentId) this.store().revokePendingEnrollment(result.cancelledEnrollmentId);
            return open.code;
          };
          this.pwf3Policy.approval = {
            consumeCode: () => consume(this.pairingSessions?.getSnapshot().session?.id ?? ""),
            approve: async (_viewer, display, signal) => {
              const open = this.pairingSessions?.getSnapshot().session;
              if (!open || open.state !== "open" || signal.aborted) return false;
              if (!await getOptionalOwnerHostServices()?.confirmFederationPairing?.(display.code, display.words)) return false;
              signal.throwIfAborted();
              consume(open.id);
              return true;
            },
          };
          this.application = bindDesktopEngine(this.pwf3Policy, carrier, {
            connectBridge: this.connectBridge,
            phoneGrant: (gateway, device) => phoneRelayGrant(getDesktopSettingsService().readFederationConfig().phoneRelayGrants, gateway, device),
            phoneRoute: peer => {
              const via = this.remotePeerRoutes.get(peer);
              if (!via || this.remotePeerSources.get(peer) !== via) return;
              const row = this.remotePeerDirectoriesBySource.get(via)?.get(peer);
              if (!row || row.status !== "connected") return;
              // A preferred desktop path cannot break a tie for a phone.
              for (const [other, entries] of this.remotePeerDirectoriesBySource) {
                if (other !== via && entries.get(peer)?.status === "connected" && router.getConnection(other)) return;
              }
              const version = this.routedProfileVersion(peer, Pwf3ProfileId.CONNECT, via);
              const revision = this.advertisedRevision.get(row);
              if (version && revision) return { via, version, revision };
            },
            connectThreads: {
              threads: connectOwnerPort(getDesktopBackendRegistry(), this),
              onChanged: listener => {
                const stopEvents = getDesktopBackendRegistry().onEvent(event => {
                  if (event.federationLocalOnly || event.federationTarget?.scope === "remote") return;
                  const { method, params } = event.notification;
                  if (method !== "item/completed" && !navigationQueryEventRequiresRefresh(method, params)) return;
                  const id = (params as { threadId?: unknown } | undefined)?.threadId;
                  if (method !== "navigation/invalidated") {
                    listener(typeof id === "string" ? event.backend : undefined, typeof id === "string" ? id : undefined);
                  }
                });
                // An open thread also shows its to-do cards.
                const stopTodos = getThreadTodoService().addOnChangedListener(event => {
                  if (!event.viewerOnly) listener(event.backend, event.threadId);
                });
                return () => {
                  stopEvents();
                  stopTodos();
                };
              },
            },
            routedThreadsVersion: (peer, via) => this.routedProfileVersion(peer, Pwf3ProfileId.THREADS_CORE, via),
            routedHistory: (peer, via) => {
              if (this.remotePeerRoutes.get(peer) !== via || this.remotePeerSources.get(peer) !== via) return;
              const row = this.remotePeerDirectoriesBySource.get(via)?.get(peer);
              if (!row || row.status !== "connected") return;
              const revision = this.advertisedRevision.get(row);
              const features = this.advertisedSupport.get(row)?.coreFeatures;
              if (revision && features !== undefined) return { revision, features };
            },
            routedTcpVersion: (peer, via) => this.routedProfileVersion(peer, Pwf3ProfileId.REALTIME_TCP, via),
            routedGitVersion: (peer, via) => this.routedProfileVersion(peer, Pwf3ProfileId.WORKSPACE_GIT, via),
            routing: {
              local: localInstanceId,
              revoked: id => this.isPeerLocallyRevoked(id),
              next: id => {
                if (this.navigationPeer(id)?.status !== "connected") return;
                return router.getConnection(id) ? id : this.nextHopPeerId(id);
              },
              source: (id, via, required) => {
                if (!router.getConnection(via)?.capabilities.includes("gateway_relay")) return;
                if (id !== via && !this.authenticatesRelayedOrigin(id, via)) return;
                const peer = this.navigationPeer(id);
                if (peer?.status !== "connected") return;
                const stored = this.safeGetStoredPeer(id);
                if (stored?.status === "disabled" || stored?.status === "rejected") return;
                const advertised = peer.remembered.capabilities;
                if (required) {
                  return advertised.includes(required) && (!stored || stored.capabilities.includes(required))
                    ? [required] : undefined;
                }
                const granted = stored && new Set(stored.capabilities);
                return advertised.filter(cap => !granted || granted.has(cap));
              },
            },
            allowThreadManage: peer => this.nativeManagePeers().has(peer),
            draining: () => this.shutdown.draining,
            allowPeerAdmin: (peer, target) => target !== peer && this.nativeAdmins().has(peer)
              && this.peerRole(peer) === "full",
            executionModes: () => getOwnerHostServices().runtimePolicy?.executionModes,
            queueOutcome: event => {
              this.publishReceivedBackendEvent(event, false);
            },
            desktop: {
              durableTurns: this.durableTurnRequestService(),
              registry: getDesktopBackendRegistry(),
              backend: ownerBackend,
              reviews: localThreadTodoOperations,
              questions: localOperatorQuestionOperations,
              notices: manageLocalAgentNotifications,
              research: localResearchOperations,
              checkoutCatalog: (source, offset) => {
                if (!this.resourceCheckoutHandler || !this.resourceCheckoutPeerConnected(source)) {
                  throw new FederationRoleDeniedError("Checkout access requires a connected member.");
                }
                return this.resourceCheckoutHandler(source, { operation: "catalog", offset });
              },
              scheduledAction: async id => {
                const { getScheduledThreadActionService } = await import("../scheduled-actions/scheduled-thread-action-service.js");
                return getScheduledThreadActionService().get(id);
              },
              checkoutAction: (source, request) => {
                if (!this.resourceCheckoutHandler || !this.resourceCheckoutPeerConnected(source)) {
                  throw new FederationRoleDeniedError("Checkout access requires a connected member.");
                }
                return this.resourceCheckoutHandler(source, request);
              },
              turnViewers: this.turnViewers,
              preview: filePullReader, push,
              overlay: {
                getThreadOverlayState: (...args) => getDesktopOverlayStore().getThreadOverlayState(...args),
                readThreadToolAccounting: (...args) => getDesktopOverlayStore().readThreadToolAccounting(...args),
                readThreadPricing: (...args) => getDesktopOverlayStore().readThreadPricing(...args),
              },
              navigation: { markLocalThreadSeen, setLocalDirectoryPin, setLocalThreadSnooze, setLocalThreadSettled },
              admin: { readApplications: () => getDesktopSettingsService().readApplications(), getLoadStatus: collectFederationLoadStatus },
              outpostHost: {
                modelSync: async ({ backend, model, effort, providers }, viewer) => {
                  if (backend !== "outpost" || model !== "providers" || effort || !providers
                    || router.getConnection(viewer)?.wireVersion !== 3) return false;
                  return syncProviders(viewer, viewer, providers);
                },
                update: async ({ version }, viewer) => {
                  if (router.getConnection(viewer)?.wireVersion !== 3) return false;
                  if (pinnedGatewayOnOutpost() !== viewer || this.nativeUpdate.state === "running") return false;
                  this.publishUpdate("running");
                  try {
                    const result = await installUpdate(viewer, viewer, { targetVersion: version });
                    this.publishUpdate(result.status === "updated" || result.status === "up_to_date" ? "completed" : "failed");
                    return result;
                  } catch (error) {
                    this.publishUpdate("failed");
                    throw error;
                  }
                },
                shutdown: async ({ drainMs }, viewer, current) => {
                  const authorized = () => current() && pinnedGatewayOnOutpost() === viewer && this.nativeAdmins().has(viewer)
                    && this.peerRole(viewer) === "full" && router.getConnection(viewer)?.wireVersion === 3
                    && this.nativeUpdate.state !== "running";
                  return this.shutdown.scheduleDrain(drainMs, authorized, () => app.quit());
                },
              },
              ownerState: (topic, after) => topic === "star_map" ? this.nativeStarMap(after)
                : topic === "shutdown" ? this.shutdown.localNotice() : this.nativeIdentity(),
              adminHost: {
                membership: async (input, viewer) => {
                  if (input.peerId !== viewer || !input.member || !input.declaredRole
                    || router.getConnection(viewer)?.wireVersion !== 3) return false;
                  // The existing declaration handler can narrow an enrolled
                  // peer, but cannot elevate a contained member to full.
                  const result = await this.receiveMemberRoleDeclaration(viewer, viewer, { role: input.declaredRole });
                  return result.role;
                },
                peerPolicy: async (input, viewer) => {
                  if (input.peerId !== viewer || !input.assignedRole || router.getConnection(viewer)?.wireVersion !== 3) return false;
                  this.recordAssignedRole(viewer, input.assignedRole);
                  return true;
                },
                shutdownState: async () => this.localShutdownState(),
                updateState: async () => this.nativeUpdate,
                hostPolicy: async () => {
                  const { policy } = this.localOutpostHostPolicy();
                  return {
                    enabled: policy !== null, version: JSON.stringify(policy),
                    ...(policy && { facts: { ...policy, executionModes: [...policy.executionModes] } }),
                  };
                },
                peers: async () => this.visiblePeers().map(p => {
                  const role = Pwf3PeerRole[p.role];
                  return { peerId: p.id, role, revision: nativeRevision([p.id, role, p.permissionRole]) };
                }),
              },
              messagingOriginals: {
                list: async (viewer, selector) => {
                  const resp = await this.messagingAttachmentExports.handle(viewer, {
                    kind: "request",
                    request: {
                      operation: "list_messaging_attachments",
                      context: {
                        backend: selector.context.thread.backend as AppServerBackendKind,
                        threadId: selector.context.thread.threadId,
                        turnId: selector.context.turnId,
                        causalMessagingSource: selector.context.causalMessagingSource,
                        causalMessagingAmbiguous: selector.context.causalMessagingAmbiguous,
                        messagingTurn: selector.context.messagingTurn,
                      },
                      args: selector.cursor ? { cursor: selector.cursor } : {},
                    },
                  }, this.peerRole(viewer) === "contained") as PwrAgentMessagingResponse;
                  if (!resp.ok || !("attachments" in resp.data)) throw new Error("Failed to list messaging originals");
                  const items = resp.data.attachments.filter((a): a is import("@pwragent/shared/contracts/messaging-tools").PwrAgentMessagingAttachmentSummary =>
                    "mimeType" in a && "sha256" in a && "receivedAt" in a && "expiresAt" in a);
                  return {
                    items: items.map(a => ({
                      ...a, receivedAt: BigInt(a.receivedAt), expiresAt: BigInt(a.expiresAt),
                    })),
                    ...("nextCursor" in resp.data && resp.data.nextCursor ? { nextCursor: resp.data.nextCursor } : {}),
                  };
                },
                exportOriginal: async (viewer, ctx, input) => {
                  const resp = await this.messagingAttachmentExports.handle(viewer, {
                    kind: "request",
                    receiptId: input.receiptId,
                    request: {
                      operation: "export_messaging_attachment",
                      context: {
                        backend: ctx.thread.backend as AppServerBackendKind,
                        threadId: ctx.thread.threadId,
                        turnId: ctx.turnId,
                        causalMessagingSource: ctx.causalMessagingSource,
                        causalMessagingAmbiguous: ctx.causalMessagingAmbiguous,
                        messagingTurn: ctx.messagingTurn,
                      },
                      args: { attachmentId: input.attachmentId },
                    },
                  }, this.peerRole(viewer) === "contained") as PwrAgentMessagingResponse;
                  const a = resp.ok && "attachments" in resp.data ? resp.data.attachments[0] : undefined;
                  if (!a || !("mimeType" in a) || !("sha256" in a) || !("receivedAt" in a) || !("expiresAt" in a)) {
                    throw new Error("Failed to export messaging original");
                  }
                  return { ...a, receivedAt: BigInt(a.receivedAt), expiresAt: BigInt(a.expiresAt) };
                },
              },
              messagingDestinations: {
                resolve: (viewer, operation) => handleFederationMessagingDestination(operation, viewer, this.peerRole(viewer) === "contained"),
              },
              recents: { listModelSettingsRecents, recordModelSettingsRecent },
              messagingPlatforms: async () => await messagingPlatformStatusReader?.() ?? [],
              handoff: () => this.threadHandoffService,
              factoryProjects: async (_viewer, request) => {
                if (!this.factoryPeerHandler?.listPeerProjects) throw new Error("Factory unavailable");
                return await this.factoryPeerHandler.listPeerProjects(request ?? { includeUntracked: true });
              },
              projects: { handle: async (...args) => {
                if (!this.remoteProjectService) throw new Error("Remote projects unavailable");
                return await this.remoteProjectService.handle(...args);
              } },
              reviewedStart: { get: id => getThreadTodoService().get(id), run: localThreadTodoOperations.runAction },
              readReview: id => getThreadReviewService().get(id),
              listThreadEnvironments: listLocalThreadEnvironments,
              receiveAttachment: (...args) => this.messagingAttachmentExports.receiveAttachment(...args),
            },
            originRoot: resolveActiveProfilePath("state/pwf3/thread-origins"),
            resourceCheckoutProtocol: (id, upstream) => {
              if (upstream) return this.gatewayCheckoutV2 ? 2 : undefined;
              const key = this.store().getPeer(id)?.pinnedPublicKeyPem;
              return key && desktopFederationState.peerSupportsPwf3CheckoutV2(id, key) ? 2 : undefined;
            },
            capabilities: (id, upstream) => {
              if (upstream) return this.gatewayCapabilities;
              const peer = this.store().getPeer(id);
              if (peer?.pinnedPublicKeyPem && peer.revokedAt === undefined && peer.status !== "revoked") {
                return peer.capabilities;
              }
              return undefined;
            },
            connected: connection => this.registerGatewayConnection(connection),
            disconnected: connection => this.unregisterGatewayConnection(connection),
            sessionOpened: (session, direction) => {
              const registration = this.liveSessions.open(session, direction);
              try {
                return this.pwf3Observability.observeSession(session, direction, {
                  registration, migrated: direction === "outgoing" && this.migratingPwf3Client,
                });
              } catch {
                log.warn("PWF3 session diagnostics unavailable");
                return undefined;
              }
            },
            callbacks: peerId => ({
              onEnvelope: envelope => { void this.receiveEnvelope(envelope, peerId); },
            }),
            directory: peer => this.buildPeerDirectory(peer),
            canPublishDirectory: () => this.canOriginateNotification(FEDERATION_PEER_DIRECTORY_PAGE_METHOD),
            publishedDirectory: principal => {
              const gateway = this.configuredGatewayInstanceId();
              return this.directory.snapshot(peer => peer.id === localInstanceId || this.visibleTo(peer, principal, gateway));
            },
            supportsHostBuild: peer => this.peerSupportsHostBuild(peer),
            installDirectory: (peer, rows, removes) => this.installNativeDirectory(peer, rows, removes),
            todoInventory: async () => (await localThreadTodoOperations.listTodos({ status: "all" })).todos,
            todos: async thread => (await localThreadTodoOperations.listTodos({
              backend: thread.source, threadId: thread.id, status: "all",
            })).todos,
            dependencies: async (peer, thread) => (await getDesktopBackendRegistry().manageThreadDependenciesForPeer({
              action: "list", backend: thread.source, threadId: thread.id,
            }, peer)).dependencies,
            full: peer => this.peerRole(peer) === "full",
            inheritedOrigin: (actor, via) => actor !== via && this.authenticatesRelayedOrigin(actor, via) ? actor : undefined,
            permissions: () => this.receiverPermissions(),
            pty: () => this.ptyService,
            output: (peerId, sessionId, seq, bytes) => this.emitRemotePtyEvent({
              kind: "output", peerId,
              params: { sessionId, seq, dataBase64: Buffer.from(bytes).toString("base64") },
            }),
            exited: (peerId, params) => this.emitRemotePtyEvent({ kind: "exit", peerId, params }),
            reattached: (peer, sessionId, snapshot) => this.emitRemotePtyEvent({
              kind: "output", peerId: peer, reattached: true,
              params: { sessionId, seq: snapshot.seq, dataBase64: "", snapshot },
            }),
            services: () => this.threadServices(),
          });
        }
      } catch {
        this.disableCarrierForStartup();
      }
    }
    let answersConnect = false;
    if (mode === "gateway" || mode === "dual") {
      const gatewayIdentity = await getDesktopSettingsService()
        .getOrCreateFederationIdentityKeyPair();
      if (startupAborted()) return;
      const carrier = this.activeCarrier();
      let pwf3: Awaited<ReturnType<typeof prepareCarrier>> | undefined;
      // A partial production carrier must look unavailable to upgrading peers.
      if (carrier && (carrier === this.pwf3Config || this.pwf3Policy.gatewayReady)) {
        try {
          const create = await prepareCarrier(carrier);
          if (startupAborted()) return;
          // Route initialization subscribes to pin changes and can itself fail.
          const routes = create();
          pwf3 = () => routes;
        } catch {
          if (startupAborted()) return;
          this.disableCarrierForStartup();
        }
      }
      const server = new FederationGatewayWebSocketServer({
        pwf3,
        supportedCapabilities: FEDERATION_CAPABILITIES.filter(name =>
          name !== "pwf3_ready_v1" || (!!pwf3 && this.pwf3Policy.gatewayReady)),
        instanceLabel: (id) => this.diagnosticInstanceLabel(id),
        gatewayInstanceId: localInstanceId,
        gatewayPrivateKeyPem: gatewayIdentity.privateKeyPem,
        gatewayPublicKeyPem: gatewayIdentity.publicKeyPem,
        host: config.listenHost,
        port: config.listenPort,
        compressionEnabled: config.compressionEnabled,
        cloudflareEnabled: () => getDesktopSettingsService().readFederationConfig().cloudflareGatewayEnabled !== false,
        verifyCloudflareAccessAssertion: async ({ token }) => {
          const cfg = getDesktopSettingsService().readFederationConfig();
          if (cfg.cloudflareGatewayEnabled === false) return false;
          const target = await this.cloudflareVerificationTargetCache.resolve();
          if (!target) return undefined;
          const verified = await this.cloudflareJwtVerifier.verify({
            token,
            expectedAud: target.applicationAud,
            teamDomain: target.teamDomain,
          });
          // JWKS resolution can overlap a setup change. A stale verdict
          // cannot authorize ingress or invalidate the client's OAuth grant.
          return this.cloudflareVerificationTargetCache.isCurrent(target) ? verified : undefined;
        },
        store: this.store(),
        noiseStatic,
        pairingSessions: this.pairingSessions,
        onConnection: (connection) => {
          this.legacyLinks.set(connection.peerId, connection);
          this.registerGatewayConnection(connection);
        },
        onDisconnect: (connection) => {
          if (this.legacyLinks.get(connection.peerId) === connection) this.legacyLinks.delete(connection.peerId);
          this.unregisterGatewayConnection(connection);
        },
        onPeerReplaced: (info) => {
          if (info.duplicateInstanceIdSuspected) {
            this.duplicateIdentitySuspectedAt.set(info.peerId, Date.now());
          }
        },
        onEnvelope: (envelope, connection) => {
          if (this.legacyLinks.get(connection.peerId) === connection) void this.receiveEnvelope(envelope, connection.peerId);
        },
        onEnvelopeTransfer: (info) => {
          this.transferLedger.record(info);
          this.activityLedger.record({
            ...info,
            localInstanceId: this.ensureLocalInstanceId(),
          });
          this.pwf3Observability.recordLegacyTransfer({
            peerId: info.peerId,
            direction: info.direction,
            wireBytes: info.byteCount,
            uncompressedBytes: info.dataByteCount,
            frameType: info.envelope.kind,
          });
        },
      });
      this.server = server;
      try {
        const started = await server.start();
        if (startupAborted()) {
          // The lease was lost while the listener was binding; tear down
          // the socket we just created instead of publishing it. stop()
          // may already have cleared this.server, so go through the local.
          if (this.server === server) this.server = undefined;
          await server.stop().catch(() => undefined);
          return;
        }
        this.listenUrl = started.url;
        for (const listener of this.listenerStartedListeners) {
          try {
            listener();
          } catch {
            // Listener notifications must never abort gateway startup.
          }
        }
        answersConnect = pwf3 !== undefined;
        if (pwf3 && this.productionCarrier) {
          const advertised = buildFederationAdvertisedEndpoints({
            listenHost: config.listenHost, listenPort: started.port,
            hostname: hostname(), platform: process.platform,
            interfaceAddresses: collectFederationInterfaceAddresses(),
            ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}),
          });
          pairingHosts.push(...pairingAuthorities(started.url, [...config.advertisedEndpoints, ...advertised]));
        }
        log.info("federation gateway listening", { url: started.url });
        this.cloudflareTokenExpiry.start();
        try {
          const cloudflare = await loadCloudflareSetup();
          if (getDesktopSettingsService().readFederationConfig().cloudflareGatewayEnabled !== false
            && cloudflare?.dnsId && cloudflare.tunnelToken
            && this.loopbackListenPort() === cloudflare.listenPort
            && !startupAborted()) {
            await this.cloudflareGateway.start();
          }
        } catch (error) {
          log.warn("Cloudflare connector was not started. Check Federation settings.", {
            reason: redactFederationDiagnostic(error instanceof Error ? error.message : String(error)),
          });
        }
      } catch (error) {
        this.gatewayListenerError = redactFederationDiagnostic(
          error instanceof Error ? error.message : String(error),
        );
        await server.stop().catch(() => undefined);
        if (this.server === server) this.server = undefined;
        log.error("federation gateway failed to listen", {
          error: this.gatewayListenerError,
        });
      }
    }

    if (startupAborted()) return;
    await this.attachPwrDrvrConnect(mode, this.instanceLabel || config.instanceLabel, answersConnect);
    if (startupAborted()) return;

    let gatewayConnection: Promise<void> | undefined;
    if (mode === "client" || mode === "dual") {
      this.gatewayMigrated = Boolean(desktopFederationState.read("gatewayPwf3Migration"));
      this.gatewayAutomatic = protocolMode === "auto" || protocolMode === "experimental_v3";
      const configured = config.gatewayEndpoints;
      // Last line of defense before anything is dialed: the config file is
      // hand-editable and may predate endpoint validation.
      const endpoints = configured.filter(isFederationGatewayEndpointUrl);
      if (endpoints.length !== configured.length) {
        log.warn("ignoring invalid federation gateway endpoints", {
          ignored: configured.length - endpoints.length,
        });
      }
      this.configuredEndpoints = endpoints;
      if (endpoints.length === 0) {
        this.lastConnectionError =
          configured.length > 0
            ? "No federation gateway endpoint has a valid hostname and supported ws://, wss://, or ssh:// scheme."
            : "Federation gateway URL is not configured.";
      } else {
        const connection = this.connectToGateway().catch((error) => {
          this.handleClientConnectionFailure(error);
        });
        if (mode === "dual") gatewayConnection = connection;
        else await connection;
      }
    }
    // Dual hosts can serve their directly enrolled Outposts while the upstream
    // gateway is unreachable. Keep the local listener off the outbound dial's path.
    const localProxies = startupAborted() ? undefined : this.outpostModelProxyManager.reconcile();
    await Promise.all([localProxies, gatewayConnection]);
  }

  // One reconnect cycle: walk the endpoints in configured order and
  // stop at the first fully authenticated connection. Every endpoint runs the
  // identical pinned-identity + Noise handshake, so fallback can only change
  // reachability, never which gateway the client will trust.
  private async connectToGateway(): Promise<void> {
    if (this.stopping || this.configuredEndpoints.length === 0) return;
    const attempt = Symbol("federation connection attempt");
    this.connectionAttempt = attempt;
    this.parked = false;
    try {
      await this.walkGatewayEndpoints();
    } catch (error) {
      // A restart can win even after the last endpoint rejected but before
      // this continuation runs. Only the current walk may report a failure.
      if (!this.stopping && this.connectionAttempt === attempt) throw error;
    } finally {
      // A stopped or superseded attempt must not clear a newer dial's state.
      if (this.connectionAttempt === attempt) this.connectionAttempt = undefined;
    }
  }

  private async walkGatewayEndpoints(): Promise<void> {
    const endpoints = this.configuredEndpoints;
    if (endpoints.length === 0) return;
    const attempts = this.gatewayAttempts();
    // A restart during the walk flips `stopping` back to false, so `stopping`
    // alone would let a superseded walk keep dialing a stale endpoint list and
    // race the new one into `this.client`. `connectionGeneration` can't serve
    // here because connectClient bumps it per attempt; this epoch changes only
    // when the runtime is torn down.
    const walkEpoch = this.walkEpoch;
    const attempt = this.connectionAttempt;
    const superseded = () => this.stopping || this.walkEpoch !== walkEpoch || this.connectionAttempt !== attempt;
    const failures: string[] = [];
    let cloudflareRefusal: Error | undefined;
    let connectFailure: string | undefined;
    for (const endpoint of attempts) {
      if (superseded()) return;
      try {
        await this.connectClient(endpoint);
        return;
      } catch (error) {
        if (superseded()) return;
        const rawMessage =
          error instanceof Error ? error.message : String(error);
        // Identify the path without exposing URL credentials or query tokens.
        let endpointLabel = `Invalid endpoint (attempt ${failures.length + 1})`;
        try {
          const endpointUrl = new URL(endpoint);
          endpointLabel = `${endpointUrl.protocol}//${endpointUrl.host}`;
        } catch {
          // Diagnostic formatting must not interrupt fallback for a bad URL.
        }
        const diagnostic = endpoint === PWRDRVR_CONNECT_ENDPOINT
          ? connectDiagnostic(error) : redactFederationDiagnostic(rawMessage);
        if (endpoint === PWRDRVR_CONNECT_ENDPOINT) {
          connectFailure = diagnostic;
          failures.push(diagnostic);
        } else failures.push(`${endpointLabel}: ${diagnostic}`);
        this.endpointStatuses.set(endpoint, {
          ...this.endpointStatuses.get(endpoint),
          state: "failed",
          lastError: diagnostic,
        });
        // Every endpoint authenticates against the SAME pinned gateway
        // identity, so an auth-class failure is a property of the pairing,
        // not of this path. Walking on would waste attempts and, worse, let
        // a later endpoint's network error mask a broken pin behind an
        // endless "connecting" retry instead of surfacing as "rejected".
        //
        // A lapsed Cloudflare sign-in, or a credential Cloudflare refused, is
        // the exception: it belongs to the one Cloudflare endpoint, so a
        // fallback path may still connect. It is reported only if nothing
        // does, because it is the actionable failure.
        if (
          error instanceof CloudflareSignInRequiredError
          || error instanceof CloudflareAccessRefusedError
          || error instanceof CloudflareAccessTokenRejectedError
        ) {
          cloudflareRefusal = error;
          continue;
        }
        if (classifyFederationClientFailure(rawMessage) === "auth") {
          throw error;
        }
      }
    }
    if (cloudflareRefusal && connectFailure) throw new ConnectAndAccessFailure(cloudflareRefusal, connectFailure);
    if (cloudflareRefusal) throw cloudflareRefusal;
    throw new Error(
      "Federation gateway is unreachable on every configured endpoint. "
      + failures.join("; "),
    );
  }

  private async connectClient(gatewayUrl: string): Promise<void> {
    if (!gatewayUrl) return;
    this.endpointStatuses.set(gatewayUrl, {
      ...this.endpointStatuses.get(gatewayUrl),
      state: "connecting",
      lastAttemptAt: Date.now(),
    });
    const gatewayInstanceId = desktopFederationState.read("gatewayInstanceId");
    if (!gatewayInstanceId) {
      throw new Error("Federation client mode is missing its gateway identity.");
    }
    const gatewayPublicKeyPem = desktopFederationState.read("gatewayPublicKey");
    if (!gatewayPublicKeyPem) {
      throw new Error("Federation client mode is missing its pinned gateway key.");
    }
    this.gatewayInstanceId = gatewayInstanceId;
    const gatewayNoisePublicKeyBase64 = desktopFederationState.read(
      "gatewayNoisePublicKey",
    );
    if (!gatewayNoisePublicKeyBase64) {
      throw new Error(
        "Federation client mode is missing its pinned gateway encryption key. Re-import the federation invite.",
      );
    }
    const pendingInviteToken = desktopFederationState.read("pendingInviteToken");
    const noticeEpoch = this.walkEpoch;
    await federationLocalNetworkNotice.beforeConnect(
      gatewayUrl, () => !this.stopping && this.walkEpoch === noticeEpoch,
    );
    if (this.stopping || this.walkEpoch !== noticeEpoch) return;
    const connectionMode = pendingInviteToken ? "enroll" : "reconnect";
    const keyPair = await getDesktopSettingsService()
      .getOrCreateFederationIdentityKeyPair();
    const settingsService = getDesktopSettingsService();
    // Read current scalar settings per attempt. The walker already owns
    // the normalized endpoints, so avoid projecting both lists again.
    const config = settingsService.readFederationConfig();
    const sshEndpoint = isFederationSshEndpointUrl(gatewayUrl)
      ? parseFederationSshEndpoint(gatewayUrl)
      : undefined;
    // Cloudflare edge credentials ride the WebSocket upgrade, which happens
    // BEFORE the Noise handshake pins anything. So they must be scoped to the
    // one host the operator designated as Cloudflare-fronted — not to "any
    // wss:// URL", which would hand the Access bearer token and the mTLS client
    // key to every TLS endpoint in the fallback list.
    const acceptsCloudflareCredentials =
      federationEndpointAcceptsCloudflareCredentials({
        endpoint: gatewayUrl,
        cloudflareEndpoint: config.cloudflareEndpoint,
        configuredEndpointCount: this.configuredEndpoints.length,
      });
    const cloudflareMtlsEnabled =
      acceptsCloudflareCredentials
      && config.cloudflareMtlsEnabled;
    const cloudflareAccessEnabled =
      acceptsCloudflareCredentials
      && config.cloudflareAccessServiceAuthEnabled;
    const cloudflareSignInEnabled =
      acceptsCloudflareCredentials
      && config.cloudflareAccessOAuthEnabled;
    if (
      !acceptsCloudflareCredentials
      && (config.cloudflareMtlsEnabled
        || config.cloudflareAccessServiceAuthEnabled
        || config.cloudflareAccessOAuthEnabled)
    ) {
      log.info("federation endpoint is not the designated Cloudflare endpoint", {
        withheldCredentials: true,
      });
    }
    const cloudflareCredentials: Awaited<ReturnType<typeof settingsService.resolveFederationCloudflareCredentials>> =
      cloudflareMtlsEnabled || cloudflareAccessEnabled
        ? await settingsService.resolveFederationCloudflareCredentials()
        : {};
    if (
      cloudflareMtlsEnabled &&
      (!cloudflareCredentials.clientCertificate ||
        !cloudflareCredentials.clientPrivateKey)
    ) {
      throw new Error(
        "Cloudflare mTLS is enabled but the client certificate or private key is missing.",
      );
    }
    if (
      cloudflareAccessEnabled &&
      (!cloudflareCredentials.accessClientId ||
        !cloudflareCredentials.accessClientSecret)
    ) {
      throw new Error(
        "Cloudflare Access service auth is enabled but its credentials are missing.",
      );
    }
    // Refreshed here, before the dial: an access token lives fifteen minutes,
    // so a reconnect usually needs a new one. A lapsed grant throws the
    // sign-in-required error, which classifies as auth and stops the walk.
    const cloudflareSignIn = cloudflareSignInEnabled
      ? getCloudflareAccessSignIn()
      : undefined;
    const cloudflareAccessToken = cloudflareSignIn
      ? await cloudflareSignIn.accessToken(gatewayUrl)
      : undefined;
    const noise =
      await settingsService.getOrCreateFederationNoiseStaticKeyPair();
    if (this.stopping || this.walkEpoch !== noticeEpoch) return;
    this.gatewayUrl = gatewayUrl;
    const connectionGeneration = ++this.connectionGeneration;
    this.store().appendAudit({
      peerId: gatewayInstanceId,
      kind: "connect_attempt",
      createdAt: Date.now(),
      detail: connectionMode,
    });
    const clientSession: { id?: FederationSessionId } = {};
    let replacingLegacyWithPwf3 = false;
    // Node reports a failed ssh dial as a generic "socket hang up", so keep the
    // real cause (auth, host key, timeout) and report that instead.
    const sshFailure: { error?: Error } = {};
    const options: Parameters<typeof connectFederationClient>[0] = {
      deferReceiving: true,
      url: sshEndpoint
        ? `ws://${sshEndpoint.forwardHost}:${sshEndpoint.forwardPort}`
        : gatewayUrl,
      createSocket: sshEndpoint
        ? () =>
            dialFederationSshEndpoint(sshEndpoint, {
              onFailure: (error) => {
                sshFailure.error ??= error;
              },
            })
        : undefined,
      mode: connectionMode,
      gatewayInstanceId,
      gatewayPublicKeyPem,
      peerInstanceId: this.ensureLocalInstanceId(),
      privateKeyPem: keyPair.privateKeyPem,
      publicKeyPem: keyPair.publicKeyPem,
      capabilities: DEFAULT_CAPABILITIES.filter(
        (capability) =>
          (config.compressionEnabled !== false || capability !== "transport_brotli")
          && (!this.localHostInfo?.outpost || this.localHostInfo.outpost.selfUpdateSupported === true || capability !== OUTPOST_SELF_UPDATE_CAPABILITY),
      ),
      inviteToken: pendingInviteToken || undefined,
      label:
        this.instanceLabel ||
        config.instanceLabel?.trim() ||
        defaultInstanceLabel(),
      // Advertise which profile this instance runs so peers can tell
      // several enrollments of the same machine apart in their UI.
      profileName: desktopFederationState.read("profileName") || undefined,
      // Always a string: present-but-empty clears the gateway's stored
      // notes when the operator erases theirs (absent means "old client").
      notes: this.instanceNotes ?? config.instanceNotes?.trim() ?? "",
      host: this.localHostInfo,
      receiverPermissions: this.receiverPermissions(),
      // All client traffic rides this one socket, so the counters land
      // on the gateway's row — including relayed sibling traffic.
      onEnvelopeTransfer: (info) => {
        this.transferLedger.record({ ...info, peerId: gatewayInstanceId });
        this.activityLedger.record({
          ...info,
          peerId: gatewayInstanceId,
          localInstanceId: this.ensureLocalInstanceId(),
        });
        this.pwf3Observability.recordLegacyTransfer({
          peerId: gatewayInstanceId,
          direction: info.direction,
          wireBytes: info.byteCount,
          uncompressedBytes: info.dataByteCount,
          frameType: info.envelope.kind,
        });
      },
      instanceLabel: (id) => this.diagnosticInstanceLabel(id),
      role: "client",
      headers: cloudflareAccessEnabled || cloudflareAccessToken
        ? {
            ...(cloudflareAccessEnabled
              ? {
                  "CF-Access-Client-Id": cloudflareCredentials.accessClientId!,
                  "CF-Access-Client-Secret":
                    cloudflareCredentials.accessClientSecret!,
                }
              : {}),
            ...(cloudflareAccessToken
              ? { Authorization: `Bearer ${cloudflareAccessToken}` }
              : {}),
          }
        : undefined,
      clientCertificate: cloudflareMtlsEnabled
        ? cloudflareCredentials.clientCertificate
        : undefined,
      clientPrivateKey: cloudflareMtlsEnabled
        ? cloudflareCredentials.clientPrivateKey
        : undefined,
      noiseStatic: noiseKeyPairFromRawPrivate(
        Buffer.from(noise.privateKeyBase64, "base64"),
      ),
      gatewayNoisePublicKey: Buffer.from(
        gatewayNoisePublicKeyBase64,
        "base64",
      ),
      onClose: (info) => {
        if (
          this.stopping ||
          connectionGeneration !== this.connectionGeneration
        ) {
          return;
        }
        this.client = undefined;
        if (!this.pwf3Session) {
          this.pwf3Observability.recordLegacySessionDisconnected({
            peerId: gatewayInstanceId,
            direction: "outgoing",
            replaced: info?.code === FEDERATION_CLOSE_REPLACED_CODE,
          });
        }
        // 4001 is the gateway's "another connection authenticated with
        // your instance id" eviction — the signature of a cloned profile
        // state.db. Say so instead of the generic transport message, or
        // the operator sees an unexplained 30s connect/drop loop.
        const replaced = info?.code === FEDERATION_CLOSE_REPLACED_CODE;
        const revoked = info?.code === FEDERATION_CLOSE_REVOKED_CODE;
        this.lastConnectionError = replaced
          ? "Another instance connected with this federation identity "
            + "(a cloned profile state.db shares the instance id and key). "
            + "Reset federation on one of the profiles to stop the loop."
          : revoked
            ? "This instance's enrollment was revoked by the gateway. "
              + "Import a fresh invite to re-pair."
            : info
              ? `Federation gateway connection closed (${info.code}${
                  info.reason ? ` ${info.reason}` : ""
                }).`
              : "Federation gateway connection closed.";
        this.lastConnectionFailureKind = replaced
          ? "replaced"
          // Revocation is terminal until the operator re-pairs — the
          // auth kind makes health read "rejected" instead of hiding it
          // behind an endless "connecting".
          : revoked
            ? "auth"
            : "transport";
        const sessionAgeMs = this.lastConnectedAt
          ? Date.now() - this.lastConnectedAt
          : undefined;
        // Post-auth drops previously logged nothing at all; a repeating
        // short session age makes a kick loop obvious at a glance.
        log.warn("federation client session closed", {
          gatewayInstanceId,
          code: info?.code,
          reason: info?.reason,
          replaced,
          sessionAgeMs,
        });
        this.store().appendAudit({
          peerId: gatewayInstanceId,
          sessionId: clientSession.id,
          kind: "disconnected",
          createdAt: Date.now(),
          detail: replaced
            ? "replaced_by_new_session"
            : info
              ? `transport_closed:${info.code}`
              : "transport_closed",
        });
        // Unregister transport and per-peer state without pre-reconciling the
        // gateway directory source so disconnectAdvertisedPeers transitions
        // the gateway and relayed siblings in one batch with lastConnectionError
        // and broadcasts once to downstream dual-hub clients.
        this.unregisterPeer(gatewayInstanceId, { skipDirectoryReconcile: true });
        const { published, directoryChanged } =
          this.disconnectAdvertisedPeers(this.lastConnectionError);
        if (!published.has(gatewayInstanceId)) {
          this.publishPeerStatus(
            gatewayInstanceId,
            "disconnected",
            this.lastConnectionError,
          );
        }
        // Dual mode: disconnectAdvertisedPeers already broadcasts when any
        // advertised entry changed; broadcast here too if the gateway had no
        // advertised directory entries to transition.
        if (this.server && !directoryChanged) {
          this.broadcastPeerDirectory();
        }
        this.endpointStatuses.set(gatewayUrl, {
          ...this.endpointStatuses.get(gatewayUrl),
          state: "idle",
        });
        this.scheduleReconnect(replacingLegacyWithPwf3 || this.replacingWithQuic);
        this.replacingWithQuic = false;
      },
      onEnvelope: (envelope) => {
        if (
          this.stopping
          || connectionGeneration !== this.connectionGeneration
        ) {
          return;
        }
        void this.receiveEnvelope(envelope, gatewayInstanceId);
      },
    };
    const eligible = !pendingInviteToken;
    const production = this.productionCarrier;
    // Enrollment can negotiate migration on the authenticated legacy link.
    // Only dialing PWF3 requires enrollment to have already completed.
    const canMigrate = production?.adaptClient !== undefined && production === this.activeCarrier();
    const { protocolMode = DESKTOP_FEDERATION_PROTOCOL_MODE_DEFAULT, gatewayUrl: pairingUrl } =
      settingsService.readFederationConfig();
    const persisted = desktopFederationState.read("gatewayPwf3Migration");
    this.gatewayAutomatic = protocolMode === "auto" || protocolMode === "experimental_v3";
    this.gatewayMigrated = Boolean(persisted);
    const savedMigration = this.gatewayAutomatic ? persisted : undefined;
    const trial = eligible && canMigrate && !savedMigration ? this.pendingGatewayMigration : undefined;
    const proof = savedMigration || trial;
    const migrated = proof ? restoreGatewayMigration(proof,
      gatewayPin(gatewayInstanceId, gatewayPublicKeyPem), gatewayPublicKeyPem, options.peerInstanceId) : undefined;
    // Use the invite's primary URL, never its auto-discovered LAN hints.
    // Older proofs lack this flag. Without a scalar, use their primary route.
    // For a new migration without an invite URL, record the authenticated
    // legacy link that actually offered the proof, not a failed candidate.
    const pairingRoute = pairingUrl?.trim() || (migrated ? this.configuredEndpoints[0] : undefined);
    const securePairing = migrated?.securePairing ?? /^(https|wss):/i.test(pairingRoute || gatewayUrl);
    if (securePairing && !sshEndpoint && /^(http|ws):/i.test(gatewayUrl)) {
      throw new Error("Secure federation pairing requires TLS or SSH");
    }
    if (production && this.migrationFailed) throw new Error("Unexpected federation auth response (migration failed)");
    if (canMigrate && !trial) options.capabilities = [...options.capabilities, "pwf3_ready_v1"];
    this.gatewayCapabilities = migrated?.capabilities;
    this.gatewayCheckoutV2 = migrated?.checkoutV2 ?? false;
    const handleDialFailure = async (error: unknown): Promise<never> => {
      // PWF3 exposes the HTTP status. Legacy ws reports it in the message.
      const status = error instanceof Error && "statusCode" in error ? error.statusCode
        : error instanceof Error ? Number(/^Unexpected server response: (40[13])$/.exec(error.message)?.[1]) : undefined;
      // Origin setup failures cannot be repaired by refreshing the user's grant.
      if (status === 503) throw error;
      const tokenRejected = cloudflareSignIn && (status === 401 || status === 403);
      if (tokenRejected) {
        await cloudflareSignIn.invalidateAccessToken(gatewayUrl).catch(() => undefined);
      }
      if ((cloudflareAccessEnabled || cloudflareMtlsEnabled) && status === 403) {
        throw new CloudflareAccessRefusedError(new URL(gatewayUrl).host);
      }
      if (tokenRejected) throw new CloudflareAccessTokenRejectedError(status, error);
      throw sshFailure.error ?? (error instanceof Error ? error : new Error(String(error)));
    };
    let verified = false;
    const confirmMigration = () => {
      if (!trial) return;
      verified = true;
      if (this.pendingGatewayMigration !== trial) throw new Error("PWF3 migration superseded");
      try {
        desktopFederationState.write("gatewayPwf3Migration", trial);
        this.gatewayMigrated = true;
        this.pendingGatewayMigration = undefined;
      } catch (error) {
        // Never take the fallback path after a successful handshake.
        this.migrationFailed = true;
        throw error;
      }
    };
    let preferred;
    try {
      if (eligible && (!production || migrated)) {
        preferred = await this.connectPwf3(
          options,
          noticeEpoch,
          connectionGeneration,
          securePairing,
          confirmMigration,
          Boolean(trial),
        );
      }
    } catch (error) {
      // Only an explicit carrier outage permits legacy during a trial.
      // Propagate TLS, pin and authentication errors, including unknown ones.
      if (!trial || verified || !(error instanceof Pwf3CarrierUnavailableError)) {
        return handleDialFailure(error);
      }
    }
    if (this.stopping || this.walkEpoch !== noticeEpoch || connectionGeneration !== this.connectionGeneration) {
      preferred?.session.close();
      return;
    }
    if (preferred) {
      this.pwf3Session = preferred.session;
      void preferred.closed.then(() => {
        if (this.pwf3Session !== preferred.session) return;
        this.pwf3Session = undefined;
        const closeError = pwf3WireErrorName(preferred.session.closeCode);
        options.onClose?.({
          code: 1000,
          reason: closeError ? `pwf3_closed:${closeError}` : "pwf3_closed",
        });
      });
    }
    if (trial && !preferred) {
      if (this.pendingGatewayMigration !== trial) return;
      this.gatewayCapabilities = undefined;
      this.gatewayCheckoutV2 = false;
      log.warn("First PWF3 handshake unavailable. Reconnecting over pinned legacy federation.");
    }
    if (eligible && savedMigration && !preferred) {
      // An absent v3 route cannot downgrade this endpoint. The endpoint
      // walker can still try another configured route under the same pin.
      throw new Error("PWF3 carrier unavailable on this endpoint");
    }
    const client = preferred?.client ?? await connectFederationClient(options).catch(handleDialFailure);
    clientSession.id = client.sessionId;
    if (
      this.stopping ||
      connectionGeneration !== this.connectionGeneration
      || (trial && !preferred && this.pendingGatewayMigration !== trial)
    ) {
      client.close();
      return;
    }
    // A failed legacy fallback must leave the trial for the next endpoint
    // in this walk, including the gateway that originally offered it.
    if (trial && !preferred) this.pendingGatewayMigration = undefined;
    this.installEgressPolicy(client);
    const replacingGateway = this.router?.getConnection(gatewayInstanceId) !== undefined;
    this.client = client;
    this.retireDirectoryBinding(gatewayInstanceId);
    this.flushSubscriptionsForRoute(gatewayInstanceId);
    this.router?.registerConnection({
      peerId: gatewayInstanceId,
      capabilities: client.capabilities,
      wireVersion: client.wireVersion,
      streamBarrier: client.streamBarrier,
      disconnectSlowReader: () => client.close(),
      pwf3ThreadFiles: client.pwf3ThreadFiles,
      peerDirectoryPaging: client.peerDirectoryPaging,
      peerDirectoryDelta: client.peerDirectoryDelta,
      resourceCheckoutProtocol: client.resourceCheckoutProtocol,
      navigationQueryProtocol: client.navigationQueryProtocol,
      sendEnvelope: (envelope, callbacks) => callbacks ? client.sendEnvelope(envelope, callbacks) : client.sendEnvelope(envelope),
      cancelEnvelope: (envelopeId) => client.cancelEnvelope?.(envelopeId) ?? false,
      sendEnvelopeWithBackpressure: async (envelope) => {
        if (client.sendEnvelopeWithBackpressure) {
          await client.sendEnvelopeWithBackpressure(envelope);
          return;
        }
        client.sendEnvelope(envelope);
      },
    });
    this.shutdown.connected(gatewayInstanceId);
    this.syncNativeControl(gatewayInstanceId);
    // This instance can also be the OWNER of remote PTY sessions the gateway
    // is viewing; a reconnect inside the grace keeps those alive.
    this.ptyService?.notifyPeerConnected(gatewayInstanceId);
    this.recordClientConnection({
      gatewayInstanceId,
      gatewayUrl,
      client,
      connectionMode,
      connectedAt: Date.now(),
      isPwf3: Boolean(preferred),
      migrated: Boolean(trial),
    });
    if (!preferred) {
      this.pwf3Observability.recordLegacySessionConnected({
        peerId: gatewayInstanceId,
        direction: "outgoing",
        replaced: replacingGateway,
      });
    }
    this.publishPeerStatus(gatewayInstanceId, "connected");
    // Dual mode: advertise already-connected downstream peers to the newly
    // connected upstream gateway without waiting for a downstream reconnect.
    // Client mode on PWF3: announce fresh local host metadata (e.g. appVersion)
    // because direct /v3/fed/ws reconnects bypass legacy auth.reconnect.
    if (preferred) this.application?.directoryPort(gatewayInstanceId)?.start();
    if (this.server || preferred && this.application) this.broadcastPeerDirectory();
    // Icon assignments are sparse federation control-plane state rather than
    // a live backend event stream. Keep the existing reconnect convergence.
    this.broadcastCelestialIcons();
    this.shortNames.announce(gatewayInstanceId);
    this.syncDesiredEventSubscriptions(gatewayInstanceId);
    this.replayRelayedEventSubscriptions(gatewayInstanceId);
    if (pendingInviteToken) {
      desktopFederationState.write("pendingInviteToken", "");
    }
    this.markEndpointConnected(gatewayUrl);
    // Backoff is reset by session *durability*, not by the mere fact that a
    // handshake succeeded — otherwise a gateway that accepts and immediately
    // drops (restart loop, eviction) pins reconnects at 1 Hz forever, spawning
    // a fresh ssh process every second for ssh:// endpoints.
    this.lastConnectedAt = Date.now();
    if (replacingGateway && client.capabilities.includes(OUTPOST_HOST_POLICY_CAPABILITY)) this.publishHealthChanged();
    this.lastConnectionError = undefined;
    this.lastConnectionFailureKind = undefined;
    this.setCloudflareSignInRequired(undefined);
    // Replayed subscriptions require the authenticated router connection and
    // restored local subscription state before any queued envelope is handled.
    client.startReceiving();
    if (!preferred && !trial && canMigrate && client.capabilities.includes("pwf3_ready_v1")) {
      const current = () => this.client === client && !this.stopping && connectionGeneration === this.connectionGeneration
        && desktopFederationState.read("gatewayInstanceId") === gatewayInstanceId
        && desktopFederationState.read("gatewayPublicKey") === gatewayPublicKeyPem
        && !desktopFederationState.read("pendingInviteToken");
      // A timeout, a refusal or a locked key store proves nothing about the
      // gateway's identity. Keep the authenticated legacy link and offer the
      // migration again on the next connection.
      let offer: { identity: string; proof: unknown } | undefined;
      const gateway = gatewayPin(gatewayInstanceId, gatewayPublicKeyPem);
      try {
        const identity = await production.keys.loadOrCreate();
        if (!current()) return;
        const proof = await this.rpcFor({ scope: "remote", instanceId: gatewayInstanceId }).request<unknown>({
          method: migrationMethod, params: migrationProof(identity, gatewayInstanceId, client.sessionId, gateway.scopes),
          timeoutMs: 10000,
        });
        offer = { identity: identity.id, proof };
      } catch (error) {
        log.warn("PWF3 migration was not completed. Keeping pinned legacy federation until the next connection.", {
          reason: redactFederationDiagnostic(error instanceof Error ? error.message : String(error)),
        });
      }
      if (!current()) return;
      if (offer) {
        try {
          verifyMigration(offer.proof, gateway, gatewayPublicKeyPem, offer.identity, client.sessionId);
          const migration: GatewayMigration = {
            sessionId: client.sessionId, proof: offer.proof, capabilities: client.capabilities,
            checkoutV2: client.resourceCheckoutProtocol === 2,
            securePairing,
          };
          this.pendingGatewayMigration = JSON.stringify(migration);
          this.pwf3Observability.recordMigrationNegotiated({
            peerId: gatewayInstanceId,
            sessionId: client.sessionId,
          });
          replacingLegacyWithPwf3 = true;
        } catch {
          // Only a wrong signature or key is terminal for this startup.
          this.migrationFailed = true;
        }
        // The normal reconnect supervisor owns the replacement and its generation.
        client.close();
        return;
      }
    }
    log.info("federation client connected", { gatewayUrl });
    this.declareMemberRole(gatewayInstanceId, client.capabilities);
    if (cloudflareSignIn) {
      this.scheduleAccessRefresh(cloudflareSignIn, gatewayUrl, client, connectionGeneration);
      this.scheduleSignInExpiry(cloudflareSignIn, gatewayUrl, client, connectionGeneration);
    } else {
      // A connection that does not use the grant has nothing expiring.
      clearTimeout(this.signInExpiryTimer);
      this.signInExpiryTimer = undefined;
      this.setCloudflareSignInExpiring(undefined);
    }
  }

  /**
   * Ask for a new sign-in shortly before a connection's Cloudflare grant ends.
   *
   * A refresh does not extend the grant, so without this Federation runs until
   * the grant lapses mid-session and only then asks. Known only when the
   * gateway's setup file carried its grant lifetime. The timer re-checks at
   * least hourly, because a sleeping Mac pauses it while the deadline moves.
   */
  private scheduleSignInExpiry(
    signIn: ReturnType<typeof getCloudflareAccessSignIn>,
    gatewayUrl: string,
    client: FederationClientWebSocketClient,
    connectionGeneration: number,
  ): void {
    clearTimeout(this.signInExpiryTimer);
    this.signInExpiryTimer = undefined;
    const current = () =>
      !this.stopping
      && this.client === client
      && connectionGeneration === this.connectionGeneration;
    void Promise.resolve()
      .then(() => signIn.signInGrant(gatewayUrl))
      .catch(() => undefined)
      .then((grant) => {
        if (!current()) return;
        if (grant === undefined) {
          this.setCloudflareSignInExpiring(undefined);
          return;
        }
        const { signedInAt, expiresAt } = grant;
        const lead = Math.min(CLOUDFLARE_SIGN_IN_EXPIRY_WARNING_MS, (expiresAt - signedInAt) / 4);
        const untilWarning = expiresAt - lead - Date.now();
        if (untilWarning <= 0) {
          this.setCloudflareSignInExpiring({ endpoint: gatewayUrl, expiresAt });
          return;
        }
        this.setCloudflareSignInExpiring(undefined);
        this.signInExpiryTimer = setTimeout(() => {
          this.signInExpiryTimer = undefined;
          if (current()) this.scheduleSignInExpiry(signIn, gatewayUrl, client, connectionGeneration);
        }, Math.min(untilWarning, SIGN_IN_EXPIRY_RECHECK_MS));
        this.signInExpiryTimer.unref?.();
      });
  }

  /**
   * Keep a signed-in connection's Cloudflare Access grant current while it
   * stays open.
   *
   * Access checks the bearer token only at the WebSocket upgrade, so without
   * this an open connection outlives the token and the person's place on the
   * allowlist until it happens to reconnect. The refresh is where Access
   * re-evaluates the policy. A refused one ends the session here, and the
   * reconnect that follows reports that sign-in is required. A refresh that
   * fails for any other reason (offline) leaves the grant standing and is
   * retried a minute later.
   */
  private scheduleAccessRefresh(
    signIn: ReturnType<typeof getCloudflareAccessSignIn>,
    gatewayUrl: string,
    client: FederationClientWebSocketClient,
    connectionGeneration: number,
  ): void {
    clearTimeout(this.accessRefreshTimer);
    this.accessRefreshTimer = undefined;
    const current = () =>
      !this.stopping
      && this.client === client
      && connectionGeneration === this.connectionGeneration;
    void Promise.resolve()
      .then(() => signIn.refreshDueAt(gatewayUrl))
      .catch(() => undefined)
      .then((dueAt) => {
        if (!current()) return;
        const delayMs = Math.max(60_000, (dueAt ?? 0) - Date.now());
        this.accessRefreshTimer = setTimeout(() => {
          this.accessRefreshTimer = undefined;
          if (!current()) return;
          void signIn.accessToken(gatewayUrl).then(
            () => {
              if (current()) this.scheduleAccessRefresh(signIn, gatewayUrl, client, connectionGeneration);
            },
            (error: unknown) => {
              if (!current()) return;
              if (error instanceof CloudflareSignInRequiredError) {
                log.info("federation client closing: Cloudflare Access refused the sign-in refresh", { gatewayUrl });
                client.close();
                return;
              }
              log.warn("federation client could not refresh Cloudflare Access", {
                gatewayUrl,
                error: redactFederationDiagnostic(error instanceof Error ? error.message : String(error)),
              });
              this.scheduleAccessRefresh(signIn, gatewayUrl, client, connectionGeneration);
            },
          );
        }, delayMs);
        this.accessRefreshTimer.unref?.();
      });
  }

  // Track the active connection without changing configured endpoint priority.
  private markEndpointConnected(gatewayUrl: string): void {
    this.connectionFailureLog.reset();
    this.rpcsOpenedDuringOutage.clear();
    this.endpointStatuses.set(gatewayUrl, {
      ...this.endpointStatuses.get(gatewayUrl),
      state: "active",
      lastConnectedAt: Date.now(),
      lastError: undefined,
    });
  }

  private recordClientConnection(params: {
    gatewayInstanceId: FederationInstanceId;
    gatewayUrl: string;
    client: FederationClientWebSocketClient;
    connectionMode: "enroll" | "reconnect";
    connectedAt: number;
    isPwf3?: boolean;
    migrated?: boolean;
  }): void {
    const existing = this.remotePeerDirectory.get(params.gatewayInstanceId);
    const gatewaySummary: FederationPeerSummary = {
      id: params.gatewayInstanceId,
      label: existing?.label ?? this.defaultPeerLabel(params.gatewayInstanceId),
      role: "gateway",
      status: "connected",
      capabilities: [...params.client.capabilities],
      protocolVersion: params.isPwf3
        ? PWF3_VERSION
        : FEDERATION_PROTOCOL_VERSION,
      endpoint: existing?.endpoint ?? params.gatewayUrl,
      profileName: existing?.profileName,
      notes: existing?.notes,
      host: existing?.host,
      receiverPermissions: existing?.receiverPermissions,
      lastConnectedAt: params.connectedAt,
      lastActivityAt: params.connectedAt,
      canRevoke: false,
    };
    const previousSource = this.remotePeerDirectoriesBySource.get(
      params.gatewayInstanceId,
    );
    const hadStaleRelayedPeers =
      previousSource !== undefined
      && Array.from(previousSource.keys()).some(
        (id) => id !== params.gatewayInstanceId,
      );
    this.remotePeerDirectoriesBySource.set(
      params.gatewayInstanceId,
      new Map([[params.gatewayInstanceId, gatewaySummary]]),
    );
    if (hadStaleRelayedPeers) {
      this.reconcileRemotePeerDirectory({
        disconnectReason: "Federation gateway reconnected.",
      });
    } else {
      this.remotePeerDirectory.set(params.gatewayInstanceId, gatewaySummary);
    }
    this.store().appendAudit({
      peerId: params.gatewayInstanceId,
      sessionId: params.client.sessionId,
      kind: "connected",
      createdAt: params.connectedAt,
      detail: params.isPwf3
        ? (params.migrated ? "pwf3_migrate" : "pwf3_reconnect")
        : params.connectionMode,
    });
  }

  private setCloudflareSignInRequired(endpoint: string | undefined): void {
    if (this.cloudflareSignInRequiredEndpoint === endpoint) return;
    this.cloudflareSignInRequiredEndpoint = endpoint;
    this.publishHealthChanged();
  }

  private setCloudflareSignInExpiring(expiring: { endpoint: string; expiresAt: number } | undefined): void {
    if (this.cloudflareSignInExpiring?.endpoint === expiring?.endpoint
      && this.cloudflareSignInExpiring?.expiresAt === expiring?.expiresAt) return;
    this.cloudflareSignInExpiring = expiring;
    this.publishHealthChanged();
  }

  /**
   * A browser sign-in is running in main. Each window draws its sign-in
   * notice from health, so a window that did not start the sign-in shows it
   * waiting instead of offering a second one the setup latch refuses.
   */
  setCloudflareSignInPending(pending: boolean): void {
    if (this.cloudflareSignInPending === pending) return;
    this.cloudflareSignInPending = pending;
    if (this.cloudflareSignInRequiredEndpoint || this.cloudflareSignInExpiring) this.publishHealthChanged();
  }

  private publishHealthChanged(): void {
    this.publishAgentEvent?.({
      backend: "codex",
      notification: { method: FEDERATION_HEALTH_CHANGED_METHOD, params: {} },
    });
  }

  private handleClientConnectionFailure(error: unknown): void {
    if (this.stopping) return;
    const previousError = this.lastConnectionError;
    const hadClient = !!this.client;
    this.client = undefined;
    const rawMessage = error instanceof Error ? error.message : String(error);
    const access = error instanceof ConnectAndAccessFailure ? error.access : error;
    const needsAccess = access instanceof CloudflareSignInRequiredError || access instanceof CloudflareAccessRefusedError;
    const retryConnect = needsAccess && !!this.connectGatewayRoute();
    // Access rejected one route. The gateway itself hasn't rejected this peer.
    this.lastConnectionFailureKind = retryConnect ? "access" : classifyFederationClientFailure(rawMessage);
    this.lastConnectionError = redactFederationDiagnostic(rawMessage)
      + federationLocalNetworkFailureHint(rawMessage);
    if (access instanceof CloudflareSignInRequiredError) {
      this.setCloudflareSignInRequired(this.readRuntimeConfig().cloudflareEndpoint || undefined);
    }
    // A repeated failed dial owns no new relay rows. Avoid tearing down the
    // same directory on every retry, but still retire new routes and RPCs.
    const repeat = !hadClient && previousError === this.lastConnectionError
      && !this.syntheticPeerDirectorySources.size
      && !(this.gatewayInstanceId && this.remotePeerDirectoriesBySource.has(this.gatewayInstanceId));
    if (repeat) this.disconnectUnreachableRpcs(this.lastConnectionError, this.rpcsOpenedDuringOutage);
    const published = repeat ? undefined : this.disconnectAdvertisedPeers(this.lastConnectionError).published;
    if (this.gatewayInstanceId && !published?.has(this.gatewayInstanceId)) {
      this.publishPeerStatus(
        this.gatewayInstanceId,
        "disconnected",
        this.lastConnectionError,
      );
    }
    this.store().appendAudit({
      peerId: this.gatewayInstanceId,
      kind: "error",
      createdAt: Date.now(),
      detail: this.lastConnectionError,
    });
    // Nothing a retry changes, and no other path to try: stop instead of
    // logging the same local failure every minute, indefinitely.
    if (needsAccess && this.configuredEndpoints.length === 1 && !retryConnect) {
      this.parked = true;
      log.warn("federation client connection failed", {
        endpoints: this.configuredEndpoints.length,
        error: this.lastConnectionError,
      });
      log.info("federation client stopped dialing until sign-in or settings change");
      return;
    }
    const retryDelayMs = this.scheduleReconnect();
    if (retryDelayMs === undefined) return;
    // The error names every endpoint tried and why each failed; without it a
    // long outage logs nothing an operator can act on.
    const message = this.connectionFailureLog.recordFailure(Date.now(), retryDelayMs);
    if (message) log.warn(message, { error: this.lastConnectionError });
  }

  // Backoff applies per full cycle through the endpoint list; every cycle
  // re-walks the endpoints in configured order via connectToGateway.
  private scheduleReconnect(migration = false): number | undefined {
    if (this.stopping || this.reconnectTimer) return;
    if (
      this.lastConnectedAt !== undefined
      && Date.now() - this.lastConnectedAt >= FEDERATION_STABLE_SESSION_MS
    ) {
      this.reconnectAttempt = 0;
    }
    this.lastConnectedAt = undefined;
    // An authenticated migration is an intentional, one-time replacement.
    // It must not wait out the failure backoff or increase its retry count.
    const delayMs = migration ? 0 : federationReconnectDelayMs(this.reconnectAttempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopping) return;
      void this.connectToGateway().catch((error) => {
        this.handleClientConnectionFailure(error);
      });
    }, delayMs);
    return delayMs;
  }

  private expediteReconnect() {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.scheduleReconnect(true);
  }

  private installEgressPolicy(connection: FederationGatewayConnection | FederationClientWebSocketClient): void {
    // A contained member refuses its own outbound requests, on any host. The
    // guard asks for the role on each send, so a gateway that contains this
    // member mid-session takes effect on the next envelope.
    installOwnerEgressPolicy(connection, localMemberRole, () => this.ensureLocalInstanceId(),
      (event) => {
        this.pwf3Observability.recordRefusal({
          peerId: event.peerId,
          reason: event.reason,
          surface: "egress",
        });
        appendFederationRefusalAudit(path.join(resolveActiveProfileDir(), "state"), event);
      });
  }

  private registerGatewayConnection(connection: FederationGatewayConnection): void {
    this.installEgressPolicy(connection);
    // A live socket can be replaced without a disconnected status transition.
    // Transport revisions are scoped to the remote process lifetime, so a
    // replacement must not reuse any selection state from the prior session.

    const replacingPeer = this.router?.getConnection(connection.peerId) !== undefined;
    this.recentPeerDisconnects.delete(connection.peerId);
    // A directly connected peer never uses a relayed next-hop route; clear any
    // upstream-learned route immediately so split horizon does not suppress
    // advertising this direct connection back upstream.
    if (this.remotePeerRoutes.has(connection.peerId)) this.retireRelayedRoute(connection.peerId);
    this.remotePeerRoutes.delete(connection.peerId);
    // Once a peer connects directly, drop any older non-gateway relay
    // advertisements from legacy (pre-split-horizon) hubs so a subsequent
    // direct disconnect cannot fall back to a stale hub echo. Keep entries
    // from upgraded split-horizon hubs because they only advertise live
    // downstream connections, preserving failover when this direct socket
    // closes while the peer is still connected downstream of that hub.
    const configuredGatewayId = this.configuredGatewayInstanceId();
    let evictedRelayedSelf = false;
    for (const [sourceId, entries] of this.remotePeerDirectoriesBySource) {
      if (sourceId === configuredGatewayId || sourceId === connection.peerId) continue;
      if (
        this.router?.getConnection(sourceId)?.capabilities.includes(
          PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY,
        )
      ) {
        continue;
      }
      if (entries.delete(connection.peerId)) {
        evictedRelayedSelf = true;
      }
    }
    if (evictedRelayedSelf) {
      this.remotePeerSources.delete(connection.peerId);
      this.remotePeerDirectory.delete(connection.peerId);
    }
    this.rpcByPeer.get(connection.peerId)?.rejectAll(this.peerUnavailable(connection.peerId));
    this.forgetPeerRpc(connection.peerId);
    const hadSourceEntry = replacingPeer && this.remotePeerDirectoriesBySource.delete(connection.peerId);
    if (hadSourceEntry) {
      this.reconcileRemotePeerDirectory({
        disconnectReason: "Federation relay peer reconnected.",
      });
    }
    this.retireDirectoryBinding(connection.peerId);
    this.flushSubscriptionsForRoute(connection.peerId);
    this.router?.registerConnection({
      peerId: connection.peerId,
      capabilities: connection.capabilities,
      relaySupported: connection.relaySupported ?? connection.capabilities.includes("gateway_relay"),
      wireVersion: connection.wireVersion,
      streamBarrier: connection.streamBarrier,
      disconnectSlowReader: () => connection.close(),
      pwf3ThreadFiles: connection.pwf3ThreadFiles,
      peerDirectoryPaging: connection.peerDirectoryPaging,
      peerDirectoryDelta: connection.peerDirectoryDelta,
      resourceCheckoutProtocol: connection.resourceCheckoutProtocol,
      navigationQueryProtocol: connection.navigationQueryProtocol,
      sendEnvelope: connection.sendEnvelope,
      cancelEnvelope: connection.cancelEnvelope,
      sendEnvelopeWithBackpressure: connection.sendEnvelopeWithBackpressure,
    });
    if (connection.wireVersion === 3 && this.isAuthorizedPeerDirectorySource(connection.peerId)) {
      this.application?.directoryPort(connection.peerId)?.start();
    }
    this.application?.refreshNative();
    this.connectBridge.refresh();
    this.shutdown.connected(connection.peerId);
    // sessionAttached indexes the native link before host.connected runs, so
    // native control watches can replace the superseded session synchronously
    // before old.close() fires abort callbacks.
    this.syncNativeControl(connection.peerId);
    // A transport blip that healed inside the reap grace keeps the peer's
    // remote PTY sessions alive.
    this.ptyService?.notifyPeerConnected(connection.peerId);
    if (connection.wireVersion !== 3) {
      this.pwf3Observability.recordLegacySessionConnected({
        peerId: connection.peerId,
        direction: "incoming",
        replaced: replacingPeer,
      });
    }
    this.publishPeerStatus(connection.peerId, "connected");
    if (replacingPeer && connection.capabilities.includes(OUTPOST_HOST_POLICY_CAPABILITY)) this.publishHealthChanged();
    this.replayRelayedEventSubscriptions(connection.peerId);
    this.syncDesiredEventSubscriptions(connection.peerId);
    this.broadcastPeerDirectory(hadSourceEntry ? undefined : [connection.peerId]);
    // Mirrors the broadcastPeerDirectory guard: connections registered
    // before app state exists (unit harnesses) skip icon coordination.
    if (isAppStateInitialized()) {
      this.reconcileCelestialAssignments();
      this.shortNames.reconcile();
      this.shortNames.announce(connection.peerId);
    }
    this.declareMemberRole(connection.peerId, connection.capabilities);
    if (connection.capabilities.includes(OUTPOST_SYNC_CAPABILITY) && this.canProvisionOutpost(connection.peerId)) {
      const rows = this.outpostModelProxyManager.refreshPeerConnection(connection.peerId, true,
        getDesktopSettingsService().resolveOutpostModelProxies());
      if (rows) {
        this.outpostSync.update(connection.peerId, rows, this.router?.getConnection(connection.peerId));
      } else {
        void this.reconcileOutpostModelProxies().catch(() => log.warn("Outpost model sync failed"));
      }
    } else {
      this.scheduleOutpostModelProxyReconcileIfConfigured([connection.peerId]);
    }
  }

  private unregisterGatewayConnection(connection: FederationGatewayConnection): void {
    const activeConnection = this.router?.getConnection(connection.peerId);
    if (activeConnection?.sendEnvelope !== connection.sendEnvelope) {
      return;
    }
    if (connection.wireVersion !== 3) {
      this.pwf3Observability.recordLegacySessionDisconnected({
        peerId: connection.peerId,
        direction: "incoming",
      });
    }
    const provisioned = connection.capabilities.includes(OUTPOST_SYNC_CAPABILITY) && this.canProvisionOutpost(connection.peerId);
    this.recordRecentPeerDisconnect(connection.peerId, {
      direct: true,
      lastConnectedAt: this.safeGetStoredPeer(connection.peerId)?.lastConnectedAt,
    });
    const hadSourceEntry = this.remotePeerDirectoriesBySource.has(connection.peerId);
    this.unregisterPeer(connection.peerId);
    // If an upgraded split-horizon hub advertised a live downstream connection
    // for this peer during an overlapping handoff (after this direct socket
    // registered), reconcile so the route fails over cleanly instead of
    // publishing a false disconnect.
    if (!hadSourceEntry) {
      let hasRemainingSource = false;
      for (const entries of this.remotePeerDirectoriesBySource.values()) {
        if (entries.has(connection.peerId)) {
          hasRemainingSource = true;
          break;
        }
      }
      if (hasRemainingSource) {
        this.reconcileRemotePeerDirectory({
          disconnectReason: "Federation peer connection closed.",
        });
      }
    }
    if (this.remotePeerDirectory.get(connection.peerId)?.status !== "connected") {
      this.publishPeerStatus(
        connection.peerId,
        "disconnected",
        "Federation peer connection closed.",
      );
    }
    this.broadcastPeerDirectory(hadSourceEntry ? undefined : [connection.peerId]);
    if (provisioned && this.outpostModelProxyManager.refreshPeerConnection(connection.peerId, false,
      getDesktopSettingsService().resolveOutpostModelProxies())) return;
    this.scheduleOutpostModelProxyReconcileIfConfigured([connection.peerId]);
  }

  private unregisterPeer(
    peerId: FederationInstanceId,
    options?: { skipDirectoryReconcile?: boolean },
  ): void {
    void this.filePushReceiver?.disconnect(peerId).catch((error) => log.warn("Unable to suspend incoming blobs", { error }));
    this.services?.disconnect(peerId);
    this.serviceForwarder.disconnectPeer(peerId);
    this.shutdown.disconnected(peerId);
    this.clearNativeWatches(peerId);
    this.viewerObservationGate.clearPeer(peerId);
    this.retireDirectoryBinding(peerId);
    this.receivedEventStreams.delete(peerId);
    this.desiredEventStreams.delete(peerId);
    this.sentNavigationSubscriptions.delete(peerId);
    this.directory.forget(peerId);
    this.removeEventSubscriptionsForPeer(peerId);
    this.router?.unregisterConnection(peerId);
    this.application?.refreshNative();
    this.connectBridge.refresh();
    if (this.outpostSync.status(peerId)) this.outpostSync.update(peerId, "offline");
    // Remote PTY sessions this peer opened get the 10s reap grace; if the
    // peer reconnects first, registerGatewayConnection cancels the reap.
    this.ptyService?.notifyPeerDisconnected(peerId);
    const peerUnavailable = this.peerUnavailable(peerId);
    this.rpcByPeer.get(peerId)?.rejectAll(peerUnavailable);
    this.forgetPeerRpc(peerId);
    getDesktopNavigationQueryPool().cancelOwner({ scope: "remote", instanceId: peerId }, peerUnavailable);
    if (!options?.skipDirectoryReconcile && this.remotePeerDirectoriesBySource.delete(peerId)) {
      this.reconcileRemotePeerDirectory({
        disconnectReason: "Federation peer connection closed.",
      });
    }
  }

  private retireRelayedRoute(peerId: string) {
    this.disconnectRelayedPeer(peerId, "Federation route changed.");
  }

  private retireDirectoryBinding(peerId: string) {
    this.checkoutRoster = undefined;
    if (peerId === this.gatewayInstanceId) this.checkoutDirectorySource = undefined;
    this.peerDirectoryReceivers.delete(peerId);
    for (const [key, pending] of this.pendingTerminalRecovery) {
      if (pending.via === peerId || pending.peer === peerId) this.dropTerminalRecovery(key);
    }
  }

  private dropTerminalRecovery(key: string) {
    clearTimeout(this.pendingTerminalRecovery.get(key)?.timer);
    this.pendingTerminalRecovery.delete(key);
  }

  private batchedRelayedCacheInvalidations?: Set<FederationInstanceId>;

  private withBatchedRelayedCacheInvalidation(run: () => void): void {
    if (this.batchedRelayedCacheInvalidations) {
      run();
      return;
    }
    const pending = new Set<FederationInstanceId>();
    this.batchedRelayedCacheInvalidations = pending;
    try {
      run();
    } finally {
      this.batchedRelayedCacheInvalidations = undefined;
      if (pending.size > 0 && this.remoteThreadSummaryCache) {
        if (
          pending.size > 1
          && typeof this.remoteThreadSummaryCache.invalidateOwners === "function"
        ) {
          this.remoteThreadSummaryCache.invalidateOwners(pending);
        } else {
          for (const peerId of pending) {
            this.remoteThreadSummaryCache.invalidate(peerId);
          }
        }
      }
    }
  }

  private disconnectRelayedPeer(peerId: FederationInstanceId, reason?: string): void {
    for (const [key, pending] of this.pendingTerminalRecovery) {
      if (pending.peer === peerId) this.dropTerminalRecovery(key);
    }
    if (this.router?.getConnection(peerId)) return;
    this.receivedEventStreams.delete(peerId);
    this.clearNativeWatches(peerId);
    this.viewerObservationGate.clearPeer(peerId);
    this.desiredEventStreams.delete(peerId);
    this.sentNavigationSubscriptions.delete(peerId);
    if (this.batchedRelayedCacheInvalidations) {
      this.batchedRelayedCacheInvalidations.add(peerId);
    } else {
      this.remoteThreadSummaryCache?.invalidate(peerId);
    }
    this.services?.disconnect(peerId);
    this.serviceForwarder.disconnectPeer(peerId);
    const error = reason
      ? new FederationPeerUnavailableError(peerId, reason)
      : this.peerUnavailable(peerId);
    this.rpcByPeer.get(peerId)?.rejectAll(error);
    this.forgetPeerRpc(peerId);
    getDesktopNavigationQueryPool().cancelOwner({ scope: "remote", instanceId: peerId }, error);
  }

  private forgetPeerRpc(peerId: FederationInstanceId) {
    this.rpcByPeer.delete(peerId);
    // A parked gateway may never retry, so don't retain departed peer IDs.
    this.rpcsOpenedDuringOutage.delete(peerId);
  }

  private disconnectUnreachableRpcs(reason: string, peers: Iterable<FederationInstanceId> = this.rpcByPeer.keys()) {
    const gatewayId = this.gatewayInstanceId;
    for (const peerId of peers) {
      const rpc = this.rpcByPeer.get(peerId);
      if (!rpc || this.router?.getConnection(peerId)) continue;
      const route = this.remotePeerRoutes.get(peerId);
      if (route && route !== gatewayId && this.router?.getConnection(route)) continue;
      const error = new FederationPeerUnavailableError(peerId, reason);
      rpc.rejectAll(error);
      this.forgetPeerRpc(peerId);
      this.services?.disconnect(peerId);
      this.serviceForwarder.disconnectPeer(peerId);
      getDesktopNavigationQueryPool().cancelOwner({ scope: "remote", instanceId: peerId }, error);
      void this.filePushReceiver?.disconnect(peerId).catch((err) => log.warn("Unable to suspend incoming blobs", { error: err }));
    }
    this.rpcsOpenedDuringOutage.clear();
  }

  private disconnectAdvertisedPeers(reason: string): {
    published: Set<FederationInstanceId>;
    directoryChanged: boolean;
  } {
    const gatewayId = this.gatewayInstanceId;
    if (gatewayId) {
      this.remotePeerDirectoriesBySource.delete(gatewayId);
    }
    for (const syntheticSource of this.syntheticPeerDirectorySources) {
      this.remotePeerDirectoriesBySource.delete(syntheticSource);
    }
    this.syntheticPeerDirectorySources.clear();
    // Check whether any remaining live downstream hub still advertises a
    // connected route to a peer whose winning route was the dropped gateway so
    // dual-mode multi-hub topologies fail over instead of disconnecting.
    const storedById = this.safeListStoredPeersMap();
    const fallbackByPeer = new Map<
      FederationInstanceId,
      { sourceId: FederationInstanceId; peer: FederationPeerSummary }
    >();
    for (const [sourceId, entries] of this.remotePeerDirectoriesBySource) {
      if (sourceId === gatewayId) continue;
      if (!this.router?.getConnection(sourceId)) continue;
      if (!this.isAuthorizedPeerDirectorySource(sourceId, true, storedById)) {
        continue;
      }
      for (const [peerId, candidate] of entries) {
        if (candidate.status !== "connected") continue;
        if (this.isPeerLocallyRevoked(peerId, storedById)) continue;
        const current = fallbackByPeer.get(peerId);
        if (!current || this.preferNativeRoute(candidate, sourceId, current.peer, current.sourceId)) {
          fallbackByPeer.set(peerId, { sourceId, peer: candidate });
        }
      }
    }
    const rerouted: string[] = [];
    const disconnectedPeers: FederationInstanceId[] = [];
    const transitions: Array<{
      peerId: FederationInstanceId;
      status: "revoked" | "disconnected";
    }> = [];
    let directoryChanged = false;
    this.connectedDefaultLabels = undefined;
    for (const [peerId, peer] of this.remotePeerDirectory) {
      // Dual mode: a peer directly connected to THIS instance's own
      // gateway — or routed through another live downstream dual hub — is
      // still reachable when the upstream client link drops.
      if (this.router?.getConnection(peerId)) {
        // Direct connection stays live, so do not disconnect or publish
        // offline. Still clear or fail over any gateway-sourced directory
        // entry so a later direct disconnect cannot resurrect the stale
        // upstream "connected" status after the gateway is gone.
        const fallback = fallbackByPeer.get(peerId);
        if (fallback) {
          this.remotePeerDirectory.set(peerId, this.selectedDirectoryPeer(fallback.peer, peer));
          this.remotePeerRoutes.delete(peerId);
          this.remotePeerSources.set(peerId, fallback.sourceId);
        } else {
          const sourceId = this.remotePeerSources.get(peerId);
          if (!sourceId || sourceId === gatewayId || !this.router?.getConnection(sourceId)) {
            this.remotePeerDirectory.delete(peerId);
            this.remotePeerRoutes.delete(peerId);
            this.remotePeerSources.delete(peerId);
          }
        }
        continue;
      }
      const route = this.remotePeerRoutes.get(peerId);
      if (route && route !== gatewayId && this.router?.getConnection(route)) {
        continue;
      }
      const fallback = fallbackByPeer.get(peerId);
      if (fallback) {
        this.remotePeerDirectory.set(peerId, this.selectedDirectoryPeer(fallback.peer, peer));
        if (peerId !== fallback.sourceId) {
          this.remotePeerRoutes.set(peerId, fallback.sourceId);
        } else {
          this.remotePeerRoutes.delete(peerId);
        }
        this.remotePeerSources.set(peerId, fallback.sourceId);
        rerouted.push(peerId);
        directoryChanged = true;
        continue;
      }
      this.remotePeerRoutes.delete(peerId);
      this.remotePeerSources.delete(peerId);
      void this.filePushReceiver?.disconnect(peerId).catch((error) => log.warn("Unable to suspend incoming blobs", { error }));
      const nextStatus = peer.status === "revoked" ? "revoked" : "disconnected";
      if (peer.status !== nextStatus || peer.unavailableReason !== reason) {
        directoryChanged = true;
      }
      this.remotePeerDirectory.set(peerId, {
        ...peer,
        status: nextStatus,
        capabilities: [], navigationQueryProtocol: undefined, resourceCheckoutProtocol: undefined,
        unavailableReason: reason,
      });
      if (peer.status === "connected") {
        this.ptyService?.notifyPeerDisconnected(peerId);
      }
      disconnectedPeers.push(peerId);
      transitions.push({ peerId, status: nextStatus });
    }
    // Refresh grants and disconnect/retire relayed peers only after every
    // affected peer in remotePeerDirectory has been transitioned so synchronous
    // listeners never observe a partial snapshot or trigger O(N^2) rescans.
    if (directoryChanged) {
      this.application?.refreshNative();
      this.connectBridge.refresh();
    }
    this.withBatchedRelayedCacheInvalidation(() => {
      for (const peerId of disconnectedPeers) {
        this.disconnectRelayedPeer(peerId, reason);
      }
      if (directoryChanged) {
        for (const id of rerouted) this.retireRelayedRoute(id);
      }
    });
    this.disconnectUnreachableRpcs(reason);
    if (directoryChanged) {
      this.restoreSubscriptions(rerouted);
    }
    const published = new Set<FederationInstanceId>();
    for (const { peerId, status } of transitions) {
      this.publishPeerStatus(peerId, status, reason);
      published.add(peerId);
    }
    if (directoryChanged && this.server) {
      this.broadcastPeerDirectory();
    }
    return { published, directoryChanged };
  }

  private async receiveEnvelope(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): Promise<void> {
    if (envelope.kind !== "request" && this.router?.checkPeerRole(envelope, sourcePeerId, () => {
      const sourceRole = this.peerRole(sourcePeerId);
      const relayedContained =
        sourceRole !== "contained"
        && Boolean(envelope.sourceInstanceId)
        && envelope.sourceInstanceId !== sourcePeerId
        && this.router?.authenticatesOrigin(envelope, sourcePeerId) === true
        && this.peerRole(envelope.sourceInstanceId) === "contained";
      this.pwf3Observability.recordRefusal({
        peerId: relayedContained ? envelope.sourceInstanceId : sourcePeerId,
        reason: "capability_denied",
        surface: "ingress",
      });
      appendFederationRefusalAudit(
        path.join(resolveActiveProfileDir(), "state"),
        {
          peerId: relayedContained ? envelope.sourceInstanceId : sourcePeerId,
          method: "method" in envelope ? envelope.method : envelope.kind,
          role: relayedContained ? "contained" : sourceRole,
          reason: "capability_denied",
          createdAt: Date.now(),
        },
      );
    })) {
      return;
    }
    // Subscription relays authenticate their delegated subscriber and route
    // explicitly inside applyEventSubscription. Other envelopes retain the
    // router's stricter direct-or-configured-upstream origin check.
    if (this.applyEventSubscription(envelope, sourcePeerId)) {
      return;
    }
    if (
      this.router
      && !this.router.authenticatesOrigin(envelope, sourcePeerId)
    ) {
      log.warn("federation envelope claimed an unauthenticated relay origin", {
        claimedSourceInstanceId: envelope.sourceInstanceId,
        sourcePeerId,
      });
      return;
    }
    if (this.shutdown.receive(envelope, sourcePeerId)) return;
    if (this.applyPeerDirectory(envelope, sourcePeerId)) {
      return;
    }
    if (this.applyCelestialIcons(envelope, sourcePeerId)) {
      return;
    }
    if (this.applyShortNames(envelope, sourcePeerId)) {
      return;
    }
    if (this.applyStarMapArrangement(envelope, sourcePeerId)) {
      return;
    }
    if (this.publishRemotePtyStreamEvent(envelope, sourcePeerId)) {
      return;
    }
    if (this.publishRemoteEnvironmentSetupProgress(envelope, sourcePeerId)) {
      return;
    }
    if (this.publishRemoteBackendEvent(envelope, sourcePeerId)) {
      return;
    }
    if (envelope.kind === "response" || envelope.kind === "error") {
      const sourceInstanceId = envelope.sourceInstanceId;
      const originatingRpc = sourceInstanceId
        ? this.rpcByPeer.get(sourceInstanceId)
        : undefined;
      const handledByOrigin = originatingRpc?.receiveEnvelope(envelope) ?? false;
      // A gateway may report a relay failure. Successful results belong to the addressed owner.
      const handled = handledByOrigin || (envelope.kind === "error" && [...this.rpcByPeer.entries()].some(
        ([peerId, rpc]) =>
          peerId !== sourceInstanceId && rpc.receiveEnvelope(envelope),
      ));
      if (handled) return;
    }
    const router = this.router;
    const recorder = this.pwf3Observability.requestRecorder;
    if (router && recorder && envelope.kind === "request") {
      await recorder.traceRequest(sourcePeerId, envelope, () => router.routeEnvelope({ envelope, sourcePeerId }));
    } else {
      await router?.routeEnvelope({ envelope, sourcePeerId });
    }
  }

  /** Owner → viewer PTY stream frame, routed directly when possible and
   * through this client's enrolled gateway otherwise. */
  private sendPtyNotification(
    peerId: FederationInstanceId,
    method: string,
    params: unknown,
  ): boolean {
    if (method === FEDERATION_PTY_EXIT_METHOD && params && typeof params === "object"
      && "sessionId" in params && typeof params.sessionId === "string") {
      this.application?.terminalExited(peerId, params.sessionId, "owner",
        "exitCode" in params && typeof params.exitCode === "number" ? params.exitCode : null);
      if (this.application?.navigation(peerId) || this.application?.reader(peerId)) return true;
    }
    // Paired viewers only have a credit-controlled native stream and an
    // attached terminal subscription, including while the shell is reaping.
    if (peerId.startsWith("phone:")) return true;
    try {
      this.sendEnvelopeToTarget(peerId, {
        id: `federation-pty:${randomUUID()}`,
        kind: "notification",
        method,
        params,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: this.ensureLocalInstanceId(),
        targetInstanceId: peerId,
        createdAt: Date.now(),
      });
      return true;
    } catch {
      return false;
    }
  }

  private restoreTerminal(peer: string, session: string) {
    void this.application?.recoverTerminal(peer, session).catch(error => {
      log.warn("Unable to restore remote terminal output", { error: String(error) });
    });
  }

  private publishRemotePtyStreamEvent(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (
      envelope.kind !== "notification" ||
      !isFederationPtyStreamMethod(envelope.method)
    ) {
      return false;
    }
    // Gateway hop: keep the end-to-end source/target intact and let the
    // router enforce relay authorization + hop limits.
    if (
      envelope.targetInstanceId &&
      envelope.targetInstanceId !== this.ensureLocalInstanceId()
    ) {
      void this.router?.routeEnvelope({ envelope, sourcePeerId });
      return true;
    }
    const originInstanceId = envelope.sourceInstanceId ?? sourcePeerId;
    if (!isFederationInstanceId(originInstanceId)) {
      return true;
    }
    if (
      originInstanceId !== sourcePeerId
      && !this.router?.authenticatesOrigin(envelope, sourcePeerId)
    ) {
      return true;
    }
    const kind =
      envelope.method === FEDERATION_PTY_OUTPUT_METHOD
        ? "output"
        : envelope.method === FEDERATION_PTY_STATE_METHOD
          ? "state"
          : envelope.method === FEDERATION_PTY_EXIT_METHOD
            ? "exit"
            : "error";
    const event = {
      kind,
      peerId: originInstanceId,
      params: envelope.params,
    } as FederationPtyStreamEvent;
    if (event.kind === "output" && event.params?.snapshot && typeof event.params.sessionId === "string") {
      const session = event.params.sessionId;
      // A reconnect snapshot can outrun the coalesced route announcement.
      // Keep only the intent, scoped to this authenticated gateway link.
      if (sourcePeerId !== originInstanceId && this.router?.getConnection(sourcePeerId)?.wireVersion === 3
        && !this.router.getConnection(originInstanceId) && !this.remotePeerRoutes.has(originInstanceId)) {
        if (session.length <= 512 && this.pendingTerminalRecovery.size < 256) {
          const key = JSON.stringify([originInstanceId, session]);
          if (!this.pendingTerminalRecovery.has(key)) {
            // Match the PTY reconnect grace. Duplicates cannot extend it.
            const timer = setTimeout(() => this.dropTerminalRecovery(key), 10_000);
            this.pendingTerminalRecovery.set(key, { peer: originInstanceId, session, via: sourcePeerId, timer });
          }
        }
      } else this.restoreTerminal(originInstanceId, session);
    }
    if (event.kind === "exit" && typeof event.params?.sessionId === "string") {
      this.dropTerminalRecovery(JSON.stringify([originInstanceId, event.params.sessionId]));
      const settled = this.application?.terminalExited(originInstanceId, event.params.sessionId, "viewer");
      if (settled) {
        void settled.then(() => this.emitRemotePtyEvent(event));
        return true;
      }
    }
    this.emitRemotePtyEvent(event);
    return true;
  }

  private emitRemotePtyEvent(event: FederationPtyStreamEvent): void {
    for (const listener of this.remotePtyEventListeners) {
      try {
        listener(event);
      } catch (error) {
        log.warn("federation remote pty event listener failed", {
          error: error instanceof Error ? error.message : String(error),
          kind: event.kind,
        });
      }
    }
  }

  private sendEnvironmentSetupProgress(
    event: CodexEnvironmentSetupProgressEvent,
    targetInstanceId: FederationInstanceId,
  ): void {
    this.sendEnvelopeToTarget(targetInstanceId, {
      id: `federation-environment-setup:${randomUUID()}`,
      kind: "notification",
      method: FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD,
      params: event,
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: this.ensureLocalInstanceId(),
      targetInstanceId,
      createdAt: Date.now(),
    });
  }

  private publishRemoteEnvironmentSetupProgress(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (
      envelope.kind !== "notification" ||
      envelope.method !== FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD
    ) {
      return false;
    }
    const notification =
      envelope as FederationEnvironmentSetupProgressNotification & typeof envelope;
    const targetInstanceId = envelope.targetInstanceId;
    if (
      targetInstanceId &&
      targetInstanceId !== this.ensureLocalInstanceId()
    ) {
      void this.router?.routeEnvelope({ envelope, sourcePeerId });
      return true;
    }
    const sourceInstanceId = envelope.sourceInstanceId || sourcePeerId;
    if (targetInstanceId !== this.ensureLocalInstanceId()
      || !this.rpcByPeer.get(sourceInstanceId)?.hasDispatchedSetupProgressDemand(notification.params)) return true;
    this.publishEnvironmentSetupProgress?.({
      ...notification.params,
      federationTarget: {
        scope: "remote",
        instanceId: sourceInstanceId,
      },
    });
    return true;
  }

  private ensureLocalInstanceId(): FederationInstanceId {
    if (this.localInstanceId) return this.localInstanceId;
    this.localInstanceId = desktopFederationState.getOrCreateInstanceId(`pwr_${randomUUID()}`);
    return this.localInstanceId;
  }

  private store(): FederationStorage {
    return createFederationStorage();
  }

  private hasLiveNativeReader(targetInstanceId: FederationInstanceId): boolean {
    try {
      return Boolean(this.nativeReader({ scope: "remote", instanceId: targetInstanceId }));
    } catch {
      return false;
    }
  }

  /** A missing native reader on a PWF3 transport is unavailability, never a legacy peer. */
  private isUnavailableOnNativeTransport(
    targetInstanceId: FederationInstanceId,
    direct = this.router?.getConnection(targetInstanceId),
    nextHop = direct ? undefined : this.nextHopPeerId(targetInstanceId),
  ): boolean {
    const connection = direct ?? (nextHop ? this.router?.getConnection(nextHop) : undefined);
    return connection?.wireVersion === 3 && !this.hasLiveNativeReader(targetInstanceId);
  }

  private sendEnvelopeToTarget(
    targetInstanceId: FederationInstanceId,
    envelope: FederationProtocolEnvelope,
    callbacks?: FederationEnvelopeSendCallbacks,
  ): void {
    const direct = this.router?.getConnection(targetInstanceId);
    const nextHop = direct ? undefined : this.nextHopPeerId(targetInstanceId);
    if (envelope.kind === "request" && (this.shutdown.draining
      || this.shutdown.peerDraining(targetInstanceId)
      || (nextHop && this.shutdown.peerDraining(nextHop)))) {
      throw new FederationPeerUnavailableError(
        targetInstanceId, "Federation is preparing to shut down. Try again after it reconnects.",
      );
    }
    if (this.isUnavailableOnNativeTransport(targetInstanceId, direct, nextHop)) {
      throw this.peerUnavailable(targetInstanceId);
    }
    if (this.router?.sendToPeer(targetInstanceId, envelope, callbacks)) {
      return;
    }

    if (
      nextHop
      && nextHop !== targetInstanceId
      && this.router?.sendToPeer(nextHop, envelope, callbacks)
    ) {
      return;
    }

    throw this.peerUnavailable(targetInstanceId);
  }

  private cancelEnvelopeToTarget(
    targetInstanceId: FederationInstanceId,
    envelopeId: string,
  ): boolean {
    if (this.router?.cancelPeerEnvelope(targetInstanceId, envelopeId)) {
      return true;
    }
    const nextHop = this.nextHopPeerId(targetInstanceId);
    if (nextHop && nextHop !== targetInstanceId) {
      return this.router?.cancelPeerEnvelope(nextHop, envelopeId) ?? false;
    }
    return false;
  }

  /**
   * Service stream data waits for transport capacity; its credit and close
   * frames do not, because holding back credit stalls the other side.
   */
  private sendServiceFrame(
    targetInstanceId: FederationInstanceId,
    envelope: FederationNotificationEnvelope | FederationServiceDataEnvelope,
  ): void | Promise<void> {
    if (envelope.kind === "service_data") {
      return this.sendEnvelopeToTargetWithBackpressure(targetInstanceId, envelope);
    }
    this.sendEnvelopeToTarget(targetInstanceId, envelope);
  }

  private async sendEnvelopeToTargetWithBackpressure(
    targetInstanceId: FederationInstanceId,
    envelope: FederationProtocolEnvelope,
  ): Promise<void> {
    const direct = this.router?.getConnection(targetInstanceId);
    const nextHop = direct ? undefined : this.nextHopPeerId(targetInstanceId);
    if (this.isUnavailableOnNativeTransport(targetInstanceId, direct, nextHop)) {
      throw this.peerUnavailable(targetInstanceId);
    }
    if (
      await this.router?.sendToPeerWithBackpressure(
        targetInstanceId,
        envelope,
      )
    ) {
      return;
    }

    if (
      nextHop
      && nextHop !== targetInstanceId
      && await this.router?.sendToPeerWithBackpressure(nextHop, envelope)
    ) {
      return;
    }

    throw this.peerUnavailable(targetInstanceId);
  }

  private sendEnvelopeToEventSubscriber(
    subscriberInstanceId: FederationInstanceId,
    envelope: FederationProtocolEnvelope,
  ): void {
    if (this.router?.sendToPeer(subscriberInstanceId, envelope)) {
      return;
    }
    const viaPeerId = this.incomingEventSubscriptions
      .get(subscriberInstanceId)
      ?.viaPeerId;
    if (
      viaPeerId
      && this.router?.sendToPeer(viaPeerId, envelope)
    ) {
      return;
    }
    this.sendEnvelopeToTarget(subscriberInstanceId, envelope);
  }

  private async sendEnvelopeToEventSubscriberWithBackpressure(
    subscriberInstanceId: FederationInstanceId,
    envelope: FederationProtocolEnvelope,
  ): Promise<void> {
    if (await this.router?.sendToPeerWithBackpressure(subscriberInstanceId, envelope)) return;
    const viaPeerId = this.incomingEventSubscriptions.get(subscriberInstanceId)?.viaPeerId;
    if (viaPeerId && await this.router?.sendToPeerWithBackpressure(viaPeerId, envelope)) return;
    await this.sendEnvelopeToTargetWithBackpressure(subscriberInstanceId, envelope);
  }

  private safeListStoredPeersMap():
    | Map<FederationInstanceId, FederationPeerSummary>
    | undefined {
    try {
      const peers = this.store().listPeers({ includeRevoked: true });
      const byId = new Map<FederationInstanceId, FederationPeerSummary>();
      for (const peer of peers) {
        byId.set(peer.id, peer);
      }
      return byId;
    } catch {
      return undefined;
    }
  }

  private safeGetStoredPeer(id: FederationInstanceId): FederationPeerSummary | undefined {
    try {
      return this.store().getPeer(id);
    } catch {
      return undefined;
    }
  }

  private isPeerLocallyRevoked(
    id: FederationInstanceId,
    storedById?: ReadonlyMap<FederationInstanceId, FederationPeerSummary>,
  ): boolean {
    const stored = storedById ? storedById.get(id) : this.safeGetStoredPeer(id);
    return this.revokedEnrollment(stored);
  }

  private revokedEnrollment(stored: FederationPeerSummary | undefined): boolean {
    return Boolean(stored && (stored.status === "revoked" || stored.revokedAt !== undefined));
  }

  private configuredGatewayInstanceId(): FederationInstanceId | undefined {
    return this.gatewayInstanceId
      ?? (isAppStateInitialized()
        ? desktopFederationState.read("gatewayInstanceId") || undefined
        : undefined);
  }

  private nextHopPeerId(
    targetInstanceId: FederationInstanceId,
    storedById?: ReadonlyMap<FederationInstanceId, FederationPeerSummary>,
    gatewayInstanceId = this.configuredGatewayInstanceId(),
  ): FederationInstanceId | undefined {
    if (targetInstanceId === this.localInstanceId || this.isPeerLocallyRevoked(targetInstanceId, storedById)) {
      return undefined;
    }
    const routedVia = this.remotePeerRoutes.get(targetInstanceId);
    if (routedVia && routedVia !== targetInstanceId && !this.isPeerLocallyRevoked(routedVia, storedById)) {
      const connection = this.router?.getConnection(routedVia);
      if (
        connection
        && this.peerRole(routedVia, storedById) !== "contained"
        && (routedVia === gatewayInstanceId || connection.capabilities.includes("gateway_relay"))
      ) {
        return routedVia;
      }
    }
    if (
      gatewayInstanceId
      && gatewayInstanceId !== targetInstanceId
      && this.router?.getConnection(gatewayInstanceId)
    ) {
      return gatewayInstanceId;
    }
    return undefined;
  }

  private authenticatesRelayedOrigin(
    claimedSourceInstanceId: FederationInstanceId,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (claimedSourceInstanceId === this.localInstanceId) return false;
    if (this.router?.getConnection(claimedSourceInstanceId)) return false;
    if (this.isPeerLocallyRevoked(claimedSourceInstanceId) || this.isPeerLocallyRevoked(sourcePeerId)) {
      return false;
    }
    const connection = this.router?.getConnection(sourcePeerId);
    if (
      !connection
      || this.peerRole(sourcePeerId) === "contained"
      || !connection.capabilities.includes("gateway_relay")
    ) {
      return false;
    }
    return this.remotePeerRoutes.get(claimedSourceInstanceId) === sourcePeerId;
  }

  private authenticatesRelayedEnvelope(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (sourcePeerId === this.gatewayInstanceId) return true;
    if (this.router) return this.router.authenticatesOrigin(envelope, sourcePeerId);
    return false;
  }

  private isAdvertisedPeerRouteLive(id: FederationInstanceId, routing?: PeerRouting): boolean {
    if (!this.router) return true;
    if (this.syntheticPeerDirectorySources.has(id)) return true;
    const gatewayId = routing ? routing.gatewayId : this.configuredGatewayInstanceId();
    if (gatewayId && id === gatewayId) return false;
    const route = this.remotePeerRoutes.get(id);
    if (!route) {
      // Real runtime peer directories populate remotePeerRoutes for every
      // connected relayed peer. Only allow an unrouted entry when no directory
      // sources are tracked (minimal unit harnesses that seed remotePeerDirectory
      // directly without running applyPeerDirectory).
      return this.remotePeerDirectoriesBySource.size === 0;
    }
    if (route === id) return false;
    if (this.syntheticPeerDirectorySources.has(route)) return true;
    return (
      !this.isPeerLocallyRevoked(route, routing?.storedById)
      && this.peerRole(route, routing?.storedById) !== "contained"
      && Boolean(this.router.getConnection(route))
    );
  }

  private resolveEffectivePeer(
    id: FederationInstanceId,
    stored: FederationPeerSummary | undefined,
    advertised: FederationPeerSummary | undefined,
    direct: FederationRouterConnection | undefined,
    routing?: PeerRouting,
  ): FederationPeerSummary | undefined {
    const transport = direct?.wireVersion === 3 ? this.liveSessions.active.get(id) : undefined;
    return this.directory.resolve(id, stored, advertised, direct, {
      self: !!advertised && this.remotePeerSources.get(id) === id,
      label: () => this.defaultPeerLabel(id),
      role: () => this.defaultPeerRole(id),
      live: () => this.isAdvertisedPeerRouteLive(id, routing),
      version: direct ? direct.wireVersion ?? FEDERATION_PROTOCOL_VERSION : undefined,
      connectedAt: transport?.connectedAt,
    });
  }

  private visiblePeers(only?: ReadonlySet<string>): FederationPeerSummary[] {
    if (only) {
      const rows: FederationPeerSummary[] = [];
      for (const id of only) {
        if (id === this.localInstanceId) continue;
        const row = this.resolveEffectivePeer(id, this.safeGetStoredPeer(id), this.remotePeerDirectory.get(id),
          this.router?.getConnection(id));
        if (row) rows.push(row);
      }
      return this.decoratePeers(rows);
    }
    const localInstanceId = this.ensureLocalInstanceId();
    const storedById = new Map<FederationInstanceId, FederationPeerSummary>();
    for (const peer of this.store().listPeers({ includeRevoked: true })) {
      if (peer.id !== localInstanceId) {
        storedById.set(peer.id, peer);
      }
    }
    const directById = new Map<FederationInstanceId, FederationRouterConnection>();
    for (const connection of this.router?.listConnections() ?? []) {
      if (connection.peerId !== localInstanceId) {
        directById.set(connection.peerId, connection);
      }
    }
    const allIds = new Set<FederationInstanceId>();
    for (const id of this.remotePeerDirectory.keys()) {
      if (id !== localInstanceId) allIds.add(id);
    }
    for (const id of storedById.keys()) allIds.add(id);
    for (const id of directById.keys()) allIds.add(id);

    const routing: PeerRouting = { storedById, gatewayId: this.configuredGatewayInstanceId() };
    const resolved: FederationPeerSummary[] = [];
    for (const id of allIds) {
      const peer = this.resolveEffectivePeer(
        id,
        storedById.get(id),
        this.remotePeerDirectory.get(id),
        directById.get(id),
        routing,
      );
      if (peer) resolved.push(peer);
    }

    return this.decoratePeers(resolved);
  }

  private decoratePeers(resolved: FederationPeerSummary[]) {
    return resolved
      .map((peer) => {
        // Surface a recent duplicate-identity eviction storm to everyone
        // observing this peer (Settings rows here, and remote viewers via
        // the peer directory) — the flapping peer itself only ever sees
        // its own 4001 close.
        const suspectedAt = this.duplicateIdentitySuspectedAt.get(peer.id);
        return suspectedAt !== undefined
          && Date.now() - suspectedAt < DUPLICATE_IDENTITY_NOTE_TTL_MS
          && !peer.unavailableReason
          ? {
              ...peer,
              unavailableReason:
                "Multiple instances are presenting this federation identity "
                + "(likely a cloned profile state.db); its connection is "
                + "unstable until one is reset.",
            }
          : peer;
      })
      .map((peer) => ({
        ...peer,
        celestialIcon: this.celestialIconFor(peer.id) ?? peer.celestialIcon,
      }));
  }

  private defaultPeerLabel(peerId: FederationInstanceId): string {
    return peerId === desktopFederationState.read("gatewayInstanceId")
      ? "Gateway"
      : peerId;
  }

  private defaultPeerRole(peerId: FederationInstanceId): FederationInstanceRole {
    return peerId === desktopFederationState.read("gatewayInstanceId")
      ? "gateway"
      : "client";
  }

  private recordRecentPeerDisconnect(
    peerId: FederationInstanceId,
    options: { direct: boolean; lastConnectedAt?: number },
  ): void {
    const now = Date.now();
    // Insertion order is strictly chronological because updates delete before
    // re-inserting, so pruning stops at the first live entry (amortized O(1)).
    for (const [id, entry] of this.recentPeerDisconnects) {
      if (now - entry.disconnectedAt > LEGACY_ECHO_GUARD_WINDOW_MS) {
        this.recentPeerDisconnects.delete(id);
      } else {
        break;
      }
    }
    this.recentPeerDisconnects.delete(peerId);
    this.recentPeerDisconnects.set(peerId, {
      disconnectedAt: now,
      lastConnectedAt: options.lastConnectedAt,
      direct: options.direct,
    });
  }

  private isLegacyEchoedPeer(
    peer: FederationPeerSummary,
    source: FederationInstanceId,
    now: number,
    storedById?: ReadonlyMap<FederationInstanceId, FederationPeerSummary>,
  ): boolean {
    const recent = this.recentPeerDisconnects.get(peer.id);
    if (recent) {
      if (now - recent.disconnectedAt > LEGACY_ECHO_GUARD_WINDOW_MS) {
        this.recentPeerDisconnects.delete(peer.id);
      } else if (recent.direct) {
        if (
          peer.lastConnectedAt === undefined
          || recent.lastConnectedAt === undefined
          || peer.lastConnectedAt <= recent.lastConnectedAt
        ) {
          return true;
        }
      } else if (
        recent.lastConnectedAt !== undefined
        && (peer.lastConnectedAt === undefined || peer.lastConnectedAt <= recent.lastConnectedAt)
      ) {
        return true;
      }
    }
    // Block two-hub ping-pong echoes: if another live hub already owns the
    // route to this peer with a timestamp at least as recent, a pre-split-horizon
    // hub echoing the same or older timestamp is reflecting our own broadcast.
    const currentRoute = this.remotePeerRoutes.get(peer.id);
    const currentPeer = this.remotePeerDirectory.get(peer.id);
    if (
      currentRoute !== undefined
      && currentRoute !== source
      && currentPeer?.lastConnectedAt !== undefined
      && (peer.lastConnectedAt === undefined || peer.lastConnectedAt <= currentPeer.lastConnectedAt)
    ) {
      return true;
    }
    const stored = storedById ? storedById.get(peer.id) : this.safeGetStoredPeer(peer.id);
    if (
      stored?.lastConnectedAt !== undefined
      && (peer.lastConnectedAt === undefined || peer.lastConnectedAt <= stored.lastConnectedAt)
    ) {
      return true;
    }
    return false;
  }

  private buildPeerDirectory(
    recipientPeerId: FederationInstanceId,
    cache?: {
      visiblePeers?: readonly FederationPeerSummary[];
      selfSummary?: FederationPeerSummary;
    },
  ): FederationPeerSummary[] {
    const localInstanceId = this.ensureLocalInstanceId();
    const visiblePeers = cache
      ? (cache.visiblePeers ??= this.visiblePeers())
      : this.visiblePeers();
    const selfSummary = cache?.selfSummary ?? (() => {
      const localProfileName = isAppStateInitialized()
        ? desktopFederationState.read("profileName") || undefined
        : undefined;
      const compressionEnabled = this.readRuntimeConfig().compressionEnabled;
      const summary: FederationPeerSummary = {
        id: localInstanceId,
        label: this.instanceLabel || localProfileName || "Gateway",
        role: "gateway",
        status: "connected",
        capabilities: DEFAULT_CAPABILITIES.filter(
          (capability) =>
            (compressionEnabled || capability !== "transport_brotli")
            && (!this.localHostInfo?.outpost || this.localHostInfo.outpost.selfUpdateSupported === true || capability !== OUTPOST_SELF_UPDATE_CAPABILITY),
        ),
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        navigationQueryProtocol: 2,
        resourceCheckoutProtocol: 2,
        profileName: localProfileName,
        celestialIcon: this.celestialIconFor(localInstanceId),
        notes: this.instanceNotes || undefined,
        host: this.localHostInfo,
        receiverPermissions: this.receiverPermissions(),
      };
      if (cache) cache.selfSummary = summary;
      return summary;
    })();
    const peers: FederationPeerSummary[] = [selfSummary];
    if (!visiblePeers.length) return peers;
    const gateway = this.configuredGatewayInstanceId();
    for (const peer of visiblePeers) if (this.visibleTo(peer, recipientPeerId, gateway)) peers.push(peer);
    return peers;
  }

  private visibleTo(peer: FederationPeerSummary, recipient: string, gateway: string | undefined) {
    if (peer.id === recipient) return false;
    if (recipient === gateway && peer.status !== "connected") return false;
    const direct = this.router?.getConnection(peer.id);
    const via = direct ? peer.id : this.remotePeerRoutes.get(peer.id);
    if (via && this.router?.getConnection(recipient) && !this.router.sameWireVersion(recipient, via)) return false;
    if (direct) return true;
    // An eight-link route works locally. Never export a ninth link, even
    // to older readers or to checkout consumers of the raw gateway rows.
    const advertised = via && this.remotePeerDirectoriesBySource.get(via)?.get(peer.id);
    const rank = advertised && this.routeRanks.get(advertised);
    if (rank && via && (rank.links === 7 || this.reflectsTo(rank, peer.id, via, recipient))) return false;
    return via !== recipient && this.remotePeerSources.get(peer.id) !== recipient
      && (via !== undefined || !this.remotePeerDirectoriesBySource.get(recipient)?.has(peer.id));
  }

  private reflectsTo(rank: RouteRank, destination: string, via: string, candidate: string) {
    if (!rank.reflection) return false;
    if (rank.links === 2) return reflects(rank, destination, candidate);
    const announced = this.remotePeerDirectoriesBySource.get(via)?.get(candidate);
    return reflects(rank, destination, candidate, this.routeRevisions.get(candidate)?.revision)
      || !!announced && reflects(rank, destination, candidate, this.advertisedRevision.get(announced));
  }

  // Rebind a recognized mark to an existing route revision for the opaque
  // peer. On the outward arm we announce that binding, on the return arm
  // the next relay supplied it. A third party cannot test an ID alone.
  private reflectionWitness(rank: RouteRank | undefined, destination: string, via: string) {
    if (!rank?.reflection || rank.links >= 7) return;
    return findReflectionWitness(via, this.remotePeerDirectoriesBySource, this.routeRevisions, (source, route) => {
      if (source === destination || route.link.wireVersion !== 3
        || this.router?.getConnection(route.link.peerId) !== route.link
        || !this.reflectsTo(rank, destination, via, source)) return;
      const binding = route.link.peerId === via ? route.revision : route.upstream;
      if (binding?.startsWith("m1.") && routeRank(binding)) return { source, binding };
    });
  }

  private canOriginateNotification(method: string): boolean {
    return localMemberRole() !== "contained" || containedFederationNotificationAllowed(method);
  }

  private routedProfileVersion(peer: string, profile: number, via?: string) {
    const source = this.remotePeerSources.get(peer);
    if (via && source !== via) return;
    const row = source && this.remotePeerDirectoriesBySource.get(source)?.get(peer);
    return row ? this.advertisedSupport.get(row)?.domainProfiles.get(profile) : undefined;
  }

  private *directoryRows(only?: ReadonlySet<string>): IterableIterator<DirectoryRow> {
    const local = this.ensureLocalInstanceId();
    const clientOnly = !this.server && !!this.gatewayInstanceId;
    if (!only || only.has(local)) {
      const self = this.buildPeerDirectory(local, { visiblePeers: [] })[0];
      yield {
        peer: clientOnly ? { ...self, role: "client" } : self,
        features: this.productionCarrier?.features ?? 0n, profiles: this.productionCarrier?.profiles ?? new Map(),
      };
    }
    if (clientOnly) return;
    const stale = new Set(only ?? this.routeRevisions.keys());
    for (const peer of this.visiblePeers(only)) {
      const direct = this.router?.getConnection(peer.id);
      const via = direct ? peer.id : this.remotePeerRoutes.get(peer.id);
      const source = direct ? undefined : this.remotePeerSources.get(peer.id);
      const advertised = source && this.remotePeerDirectoriesBySource.get(source)?.get(peer.id);
      const remote = advertised && peer.status === "connected" ? this.advertisedSupport.get(advertised) : undefined;
      const support = direct?.wireVersion === 3 ? this.application?.directorySupport(peer.id) : undefined;
      // A gateway validates routed requests too. Bound the advertised
      // version at each relay, even when the owner is several hops away.
      let profiles = support?.profiles ?? remote?.domainProfiles ?? new Map<number, number>();
      if (remote) {
        const linkProfiles = via && via === source ? this.application?.directorySupport(via)?.profiles : undefined;
        for (const profile of [Pwf3ProfileId.REALTIME_TCP, Pwf3ProfileId.THREADS_CORE]) {
          const offered = profiles.get(profile);
          if (!offered) continue;
          const version = linkProfiles?.get(profile);
          if (version && version >= offered) continue;
          const bounded = new Map(profiles);
          if (version) bounded.set(profile, version);
          else bounded.delete(profile);
          profiles = bounded;
        }
      }
      // An upstream reconnect inside one coalescing window can leave
      // every label and route id identical while replacing all bindings.
      const link = via && this.router?.getConnection(via);
      const upstream = advertised && this.advertisedRevision.get(advertised);
      let routeRevision: string | undefined;
      if (link && peer.status === "connected") {
        stale.delete(peer.id);
        const prior = this.routeRevisions.get(peer.id);
        if (prior?.link === link && prior.upstream === upstream) {
          routeRevision = prior.revision;
        } else {
          const rank = advertised ? this.routeRanks.get(advertised) : undefined;
          const binding = link.wireVersion === 3
            ? nativeRouteRevision(this.relayWeight, rank, peer.id, advertised ? via : undefined,
              this.reflectionWitness(rank, peer.id, link.peerId))
            : { revision: randomUUID() };
          this.routeRevisions.set(peer.id, { link, upstream, ...binding });
          routeRevision = binding.revision;
        }
      }
      yield {
        peer, via, source, routeRevision, carrier: link ? link.wireVersion : undefined,
        // A downstream owner can implement the viewport through an old
        // relay that cannot forward it. Intersect this optional bit on each
        // hop without changing the advertised meaning of unrelated bits.
        features: support?.features ?? ((remote?.coreFeatures ?? 0n) & (
          via && via === source && ((this.application?.directorySupport(via)?.features ?? 0n) & Pwf3CoreFeature.CORE_HISTORY_WINDOW)
            ? -1n : ~Pwf3CoreFeature.CORE_HISTORY_WINDOW
        )),
        profiles,
      };
    }
    for (const id of stale) this.routeRevisions.delete(id);
  }

  private peerSupportsHostBuild(
    peerId: FederationInstanceId,
    storedPeer?: FederationPeerSummary,
  ): boolean {
    const advertised = this.remotePeerDirectory.get(peerId);
    const liveSelfCaps = advertised && this.remotePeerSources.get(peerId) === peerId
      ? advertised.capabilities
      : undefined;
    const connection = this.router?.getConnection(peerId);
    const capabilities = liveSelfCaps
      ?? connection?.capabilities
      ?? storedPeer?.capabilities;
    return Boolean(capabilities?.includes(HOST_BUILD_IDENTITY_CAPABILITY));
  }

  private *directorySubscribers(): IterableIterator<DirectorySink> {
    if (!this.canOriginateNotification(FEDERATION_PEER_DIRECTORY_PAGE_METHOD)) return;
    const local = this.ensureLocalInstanceId();
    // nativeEntry caches metadata by row identity. Share the alternate
    // encoding across relay subscribers, never across visibility cohorts.
    const transitRows = new Map<DirectoryRow, DirectoryRow>();
    const forTransit = (row: DirectoryRow) => {
      const binding = this.routeRevisions.get(row.peer.id);
      if (!binding?.transit || binding.revision !== row.routeRevision) return row;
      let projected = transitRows.get(row);
      if (!projected) {
        projected = { ...row, routeRevision: binding.transit };
        transitRows.set(row, projected);
      }
      return projected;
    };
    const transitWithBuild = new Map<string, Uint8Array>();
    const transitWithoutBuild = new Map<string, Uint8Array>();
    const encodedWithBuild = new Map<string, Uint8Array>();
    const encodedWithoutBuild = new Map<string, Uint8Array>();
    const gateway = this.configuredGatewayInstanceId();
    for (const connection of this.router?.listConnections() ?? []) {
      const principal = connection.peerId;
      const stored = this.safeGetStoredPeer(principal);
      if (this.revokedEnrollment(stored)) continue;
      const port = connection.wireVersion === 3 ? this.application?.directoryPort(principal) : undefined;
      if (connection.wireVersion === 3 && !port) continue;
      const transit = port && connection.capabilities.includes("gateway_relay") && this.effectivePeerRole(principal, stored) === "full";
      const build = port && this.peerSupportsHostBuild(principal);
      const encoded = transit
        ? build ? transitWithBuild : transitWithoutBuild
        : build ? encodedWithBuild : encodedWithoutBuild;
      yield FederationCoordinator.directory({
        principal, binding: connection, projection: transit ? "relay" : undefined,
        visible: row => row.peer.id === local || this.visibleTo(row.peer, principal, gateway),
        failed(error) {
          log.warn("Could not publish Federation peer directory", error);
          connection.disconnectSlowReader?.();
        },
      }, {
        native: () => port && Pwf3Engine.directory(transit ? {
          publish: (change, cache) => port.publish({
            ...change,
            upserts: change.upserts.map(forTransit),
          }, cache),
        } : port, encoded),
        legacy: () => {
          let sender = this.directorySenders.get(connection);
          if (!sender) {
            sender = LegacyV2Engine.directory(local, connection);
            this.directorySenders.set(connection, sender);
          }
          return sender;
        },
      });
    }
  }

  private broadcastPeerDirectory(keys?: Iterable<string>): void {
    if (!this.router || this.stopping || !isAppStateInitialized() && !this.application) return;
    this.directory.invalidate(ids => this.directoryRows(ids), () => this.directorySubscribers(), keys,
      error => log.warn("Could not project Federation peer directory", error));
  }

  private installNativeDirectory(source: string, rows: readonly PeerDirectoryEntry[], removes?: readonly string[]) {
    const connection = this.router?.getConnection(source);
    if (connection?.wireVersion !== 3 || !this.isAuthorizedPeerDirectorySource(source)) return;
    const peers = rows.map(directorySummary);
    this.installDirectory(source, peers, removes, source, undefined, rows);

    // A migrated connection can publish "connected" before its first self row.
    // Retry just Factory on the unsupported -> supported edge. The bridge commits
    // its replica synchronously after this callback, so read it on the next turn.
    const saved = connection.capabilities;
    if (!this.factoryPeerHandler?.syncPeer || saved.includes("factory_federation_v3")) return;
    const navigation = this.application?.navigation(source);
    const supportsFleet = (row?: PeerDirectoryEntry) =>
      factoryPeerCapabilities(source, saved, row).includes("factory_federation_v3");
    if (!navigation || supportsFleet(navigation.directory?.peers.get(source))
      || !supportsFleet(rows.find(row => row.peerId === source))) return;
    queueMicrotask(() => {
      if (this.stopping || this.router?.getConnection(source) !== connection
        || this.application?.navigation(source) !== navigation
        || !supportsFleet(navigation.directory?.peers.get(source))) return;
      void this.factoryPeerHandler?.syncPeer?.(source).catch(error => {
        log.warn("Factory project sync failed after fleet discovery", { source, error: String(error) });
      });
    });
  }

  private isAuthorizedPeerDirectorySource(
    sourceId: FederationInstanceId,
    requireConnectedNonGateway = true,
    storedById?: ReadonlyMap<FederationInstanceId, FederationPeerSummary>,
  ): boolean {
    if (this.isPeerLocallyRevoked(sourceId, storedById)) return false;
    if (this.peerRole(sourceId, storedById) === "contained") return false;
    const router = this.router;
    if (!router) return !requireConnectedNonGateway;
    const gatewayId = this.configuredGatewayInstanceId();
    const sourceConnection = router.getConnection(sourceId);
    if (sourceId === gatewayId) {
      return Boolean(sourceConnection) || !requireConnectedNonGateway;
    }
    if (!sourceConnection) return !requireConnectedNonGateway;
    return sourceConnection.capabilities.includes("gateway_relay");
  }

  private applyPeerDirectory(envelope: FederationProtocolEnvelope, sourcePeerId?: string): boolean {
    if (
      envelope.kind !== "notification" ||
      (envelope.method !== FEDERATION_PEER_DIRECTORY_METHOD
        && envelope.method !== directoryDelta && envelope.method !== FEDERATION_PEER_DIRECTORY_PAGE_METHOD)
    ) {
      return false;
    }

    if (envelope.method === FEDERATION_PEER_DIRECTORY_METHOD) {
      throw new Error("Upgrade the PwrAgent gateway: legacy peer-directory snapshots are retired; bounded paging is required.");
    }
    let storedById: Map<FederationInstanceId, FederationPeerSummary> | undefined;
    if (sourcePeerId !== undefined) {
      if (envelope.targetInstanceId && envelope.targetInstanceId !== this.ensureLocalInstanceId()) return true;
      if (this.router?.getConnection(sourcePeerId)?.wireVersion === 3 && this.application?.directoryPort(sourcePeerId)) return true;
      this.syntheticPeerDirectorySources.delete(sourcePeerId);
      if (sourcePeerId !== envelope.sourceInstanceId) return true;
      if (envelope.method !== directoryDelta) storedById = this.safeListStoredPeersMap();
      if (!this.isAuthorizedPeerDirectorySource(sourcePeerId, true, storedById)) {
        if (this.remotePeerDirectoriesBySource.delete(sourcePeerId)) {
          this.reconcileRemotePeerDirectory({
            changedSourcePeerId: sourcePeerId,
            disconnectReason: "Federation relay peer is no longer authorized to advertise peers.",
            storedById,
          });
        }
        return true;
      }
    }
    const source = sourcePeerId ?? envelope.sourceInstanceId;
    if (sourcePeerId === undefined) {
      this.syntheticPeerDirectorySources.add(source);
    }
    const change = this.peerDirectoryReceivers.receive(source, envelope, this.router?.getConnection(source));
    if (change) this.installDirectory(source, change.peers, change.removes, sourcePeerId, storedById);
    return true;
  }

  private installDirectory(source: string, peers: LegacyPeer[], removes?: readonly string[],
    sourcePeerId?: string, storedById?: ReadonlyMap<string, FederationPeerSummary>, native?: readonly PeerDirectoryEntry[]) {
    if (sourcePeerId && sourcePeerId === this.gatewayInstanceId) {
      this.checkoutRoster = undefined;
      if (!removes) {
        this.checkoutGatewayDirectory.clear();
        this.checkoutDirectorySource = this.router?.getConnection(sourcePeerId);
      }
      for (const id of removes ?? []) {
        this.checkoutGatewayDirectory.delete(id);
        this.checkoutMembers.delete(id);
      }
      // Keep offline enrollment separate from the retired transport grant.
      for (const peer of peers) {
        this.checkoutGatewayDirectory.set(peer.id, peer);
        if (peer.permissionRole === "contained" || peer.revokedAt || peer.status !== "connected" && peer.status !== "disconnected") {
          this.checkoutMembers.delete(peer.id);
        } else if (peer.status === "connected") {
          if (peer.resourceCheckoutProtocol === 2) this.checkoutMembers.add(peer.id);
          else this.checkoutMembers.delete(peer.id);
        }
      }
      if (!removes) for (const id of this.checkoutMembers) if (!this.checkoutGatewayDirectory.has(id)) this.checkoutMembers.delete(id);
    }
    const localInstanceId = this.ensureLocalInstanceId();
    const gatewayInstanceId = this.configuredGatewayInstanceId();
    const isNonGatewayPeerSource =
      sourcePeerId !== undefined && sourcePeerId !== gatewayInstanceId;
    const sourceConnection =
      sourcePeerId !== undefined ? this.router?.getConnection(sourcePeerId) : undefined;
    const sourceHasSplitHorizon = Boolean(
      sourceConnection?.capabilities.includes(PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY),
    );
    const now = Date.now();
    if (!removes) storedById ??= this.safeListStoredPeersMap();
    const sourceEntries = (removes && this.remotePeerDirectoriesBySource.get(source)) ?? new Map<string, FederationPeerSummary>();
    const changedIds = removes && new Set(removes);
    for (const id of removes ?? []) sourceEntries.delete(id);
    for (const [index, peer] of peers.entries()) {
      changedIds?.add(peer.id);
      sourceEntries.delete(peer.id);
      if (peer.id === localInstanceId) continue;
      if (source !== gatewayInstanceId && peer.id === gatewayInstanceId) continue;
      if (isNonGatewayPeerSource && peer.id !== source) {
        // Non-gateway relay hubs only contribute live downstream routes. Drop
        // offline entries, and for pre-split-horizon (<= 1.6.22) hubs also drop
        // entries for directly connected peers and stale echoed entries so an
        // older dual hub cannot trap this gateway in a zombie routing loop.
        if (peer.status !== "connected") continue;
        if (!sourceHasSplitHorizon && this.router?.getConnection(peer.id)) continue;
        if (!sourceHasSplitHorizon && this.isLegacyEchoedPeer(peer, source, now, storedById)) continue;
      }
      const { routeRevision, host: rawHost, ...summary } = peer;
      const sanitizedHost = sanitizeFederationHostInfo(rawHost);
      const entry = {
        ...summary,
        ...(sanitizedHost !== undefined ? { host: sanitizedHost } : {}),
        canRevoke: false,
      };
      const revision = native ? native[index].desktop?.routeRevision : sourceConnection?.peerDirectoryDelta && routeRevision;
      if (typeof revision === "string" && revision.length <= 64) this.advertisedRevision.set(entry, revision);
      if (native) {
        const rank = typeof revision === "string" && routeRank(revision);
        if (rank && peer.id !== source && peer.status === "connected") this.routeRanks.set(entry, rank);
        this.advertisedSupport.set(entry, native[index]);
      }
      sourceEntries.set(peer.id, entry);
    }
    for (const [key, pending] of this.pendingTerminalRecovery) {
      if (pending.via !== source || (changedIds && !changedIds.has(pending.peer))) continue;
      if (sourceEntries.get(pending.peer)?.status !== "connected") this.dropTerminalRecovery(key);
    }
    this.remotePeerDirectoriesBySource.set(source, sourceEntries);
    this.reconcileRemotePeerDirectory({
      changedSourcePeerId: source, changedIds,
      disconnectReason: "Federation peer is no longer advertised by the gateway.",
      storedById,
    });
  }

  // Gateway loss and normal reconciliation must preserve exactly the same
  // binding. Dropping a revision here retires a live route on snapshot replay.
  private selectedDirectoryPeer(candidate: FederationPeerSummary, previous?: FederationPeerSummary) {
    const selected = {
      ...candidate,
      lastConnectedAt: candidate.lastConnectedAt ?? previous?.lastConnectedAt,
      lastActivityAt: candidate.lastActivityAt ?? previous?.lastActivityAt,
      canRevoke: false,
    };
    const rank = this.routeRanks.get(candidate);
    if (rank) this.routeRanks.set(selected, rank);
    const revision = this.advertisedRevision.get(candidate);
    if (revision !== undefined) this.advertisedRevision.set(selected, revision);
    const hints = this.advertisedSupport.get(candidate);
    if (hints) this.advertisedSupport.set(selected, hints);
    return selected;
  }

  private preferNativeRoute(candidate: FederationPeerSummary, source: string, current: FederationPeerSummary, via: string) {
    const rank = this.routeRanks.get(candidate);
    const previous = this.routeRanks.get(current);
    if (rank && previous) return preferRoute(rank, source, previous, via);
    return undefined;
  }

  private reconcileRemotePeerDirectory(options: {
    changedIds?: ReadonlySet<string>;
    changedSourcePeerId?: FederationInstanceId;
    disconnectReason: string;
    storedById?: ReadonlyMap<FederationInstanceId, FederationPeerSummary>;
  }): void {
    const localInstanceId = this.ensureLocalInstanceId();
    const { changedIds } = options;
    const storedById = options.storedById ?? (changedIds ? undefined : this.safeListStoredPeersMap());
    function subset<T>(rows: Map<string, T>) {
      if (!changedIds) return new Map(rows);
      const selected = new Map<string, T>();
      for (const id of changedIds) if (rows.has(id)) selected.set(id, rows.get(id)!);
      return selected;
    }
    const previousPeers = subset(this.remotePeerDirectory);
    const previousRoutes = subset(this.remotePeerRoutes);
    const previousSources = subset(this.remotePeerSources);
    const nextPeers = new Map<FederationInstanceId, FederationPeerSummary>();
    const nextRoutes = new Map<FederationInstanceId, FederationInstanceId>();
    const nextSources = new Map<FederationInstanceId, FederationInstanceId>();

    // Opaque offers keep the incumbent/first-source policy. Independently
    // select the best ranked offer, so an earlier opaque source cannot
    // hide it when a ranked incumbent appears later in the scan.
    const ranked = new Map<string, { source: string; peer: FederationPeerSummary }>();
    const orderedSources: Array<[FederationInstanceId, Map<FederationInstanceId, FederationPeerSummary>]> = [];
    const gatewayId = this.configuredGatewayInstanceId();
    if (gatewayId) {
      const gatewayEntries = this.remotePeerDirectoriesBySource.get(gatewayId);
      if (gatewayEntries) orderedSources.push([gatewayId, gatewayEntries]);
    }
    for (const entry of this.remotePeerDirectoriesBySource) {
      if (entry[0] !== gatewayId) orderedSources.push(entry);
    }

    for (const [sourceId, entries] of orderedSources) {
      if (
        !this.isAuthorizedPeerDirectorySource(
          sourceId,
          !this.syntheticPeerDirectorySources.has(sourceId),
          storedById,
        )
      ) {
        continue;
      }
      for (const [peerId, candidate] of changedIds ? subset(entries) : entries) {
        if (peerId === localInstanceId) continue;
        if (this.isPeerLocallyRevoked(peerId, storedById)) continue;
        const direct = Boolean(this.router?.getConnection(peerId));
        if (direct && peerId !== sourceId) continue;
        if (this.routeRanks.has(candidate)) {
          const best = ranked.get(peerId);
          if (!best || this.preferNativeRoute(candidate, sourceId, best.peer, best.source)) {
            ranked.set(peerId, { source: sourceId, peer: candidate });
          }
        }
        const existing = nextPeers.get(peerId);
        const existingRoute = nextRoutes.get(peerId);
        const preferCandidate =
          !existing
          || (candidate.status === "connected" && existing.status !== "connected")
          || (
            candidate.status === existing.status
            && (
              peerId === sourceId
              || (
                existingRoute !== undefined
                && existingRoute !== sourceId
                && previousRoutes.get(peerId) === sourceId
              )
            )
          );
        if (!preferCandidate) continue;
        nextPeers.set(peerId, candidate);
        nextSources.set(peerId, sourceId);
        if (!direct && peerId !== sourceId && candidate.status === "connected") {
          nextRoutes.set(peerId, sourceId);
        } else {
          nextRoutes.delete(peerId);
        }
      }
    }

    for (const [peerId, candidate] of nextPeers) {
      const best = this.routeRanks.has(candidate) && ranked.get(peerId);
      if (best) {
        nextRoutes.set(peerId, best.source);
        nextSources.set(peerId, best.source);
      }
      nextPeers.set(peerId, this.selectedDirectoryPeer(best ? best.peer : candidate, previousPeers.get(peerId)));
    }

    const changedProxyPeerIds = new Set<string>();
    const newlyRoutedPeers: FederationInstanceId[] = [];
    const reconnectedRelayedPeers: FederationInstanceId[] = [];
    const retiredRelayedRoutes: FederationInstanceId[] = [];
    const disconnectedRelayedPeers: Array<{ peerId: FederationInstanceId; reason?: string }> = [];
    let policyReadInvalidated = false;
    let directoryChanged = previousPeers.size !== nextPeers.size;
    let nativeGrantsChanged = directoryChanged;
    let hostBuildCapabilitiesChanged = false;

    this.connectedDefaultLabels = undefined;
    for (const id of previousPeers.keys()) {
      this.remotePeerDirectory.delete(id);
      this.remotePeerRoutes.delete(id);
      this.remotePeerSources.delete(id);
    }

    for (const [peerId, peer] of nextPeers) {
      const previous = previousPeers.get(peerId);
      const nextRoute = nextRoutes.get(peerId);
      const previousHints = previous && this.advertisedSupport.get(previous);
      const hints = this.advertisedSupport.get(peer);
      const replaced = (previous && this.advertisedRevision.get(previous)) !== this.advertisedRevision.get(peer);
      if (replaced || !isDeepStrictEqual(previous, peer) || !isDeepStrictEqual(previousHints, hints)) directoryChanged = true;
      // Grants may change without replacing the endpoint. A later request
      // must go through admission again, even during an earlier hydration.
      const rpc = this.rpcByPeer.get(peerId);
      const reads = rpc && this.pendingReadsByRpc.get(rpc);
      const checkGrants = !nativeGrantsChanged || reads?.size;
      const peerAccessChanged =
        replaced
        || !previous
        || !isDeepStrictEqual(previousHints, hints)
        || previousRoutes.get(peerId) !== nextRoute
        || previous.status !== peer.status
        || previous.revokedAt !== peer.revokedAt
        || previous.permissionRole !== peer.permissionRole
        || previous.capabilities.length !== peer.capabilities.length
        || previous.capabilities.some((capability, index) => capability !== peer.capabilities[index]);
      if (peerAccessChanged) {
        this.viewerObservationGate.clearPeer(peerId);
      }
      if (replaced || (checkGrants && peerAccessChanged)) {
        nativeGrantsChanged = true;
        reads?.clear();
      }
      if (
        !previous
        || previous.status !== peer.status
        || previous.revokedAt !== peer.revokedAt
        || previous.permissionRole !== peer.permissionRole
        || previous.label !== peer.label
      ) {
        changedProxyPeerIds.add(peerId);
      }
      if (
        !previous
        || previous.status !== peer.status
        || previous.revokedAt !== peer.revokedAt
        || previous.permissionRole !== peer.permissionRole
        || previous.label !== peer.label
        || previous.profileName !== peer.profileName
        || previous.host?.appVersion !== peer.host?.appVersion
        || previous.navigationQueryProtocol !== peer.navigationQueryProtocol
        || previous.resourceCheckoutProtocol !== peer.resourceCheckoutProtocol
        || previous.unavailableReason !== peer.unavailableReason
        || previousRoutes.get(peerId) !== nextRoute
      ) {
        directoryChanged = true;
      }
      const directConnection = this.router?.getConnection(peerId);
      const nextSource = nextSources.get(peerId);
      const checkHostBuildUpgrade =
        directConnection?.wireVersion === 3 && nextSource === peerId;
      const previouslySupportedHostBuild = checkHostBuildUpgrade
        ? Boolean(
            ((previous && previousSources.get(peerId) === peerId
              ? previous.capabilities
              : undefined)
              ?? directConnection.capabilities
              ?? storedById?.get(peerId)?.capabilities)?.includes(HOST_BUILD_IDENTITY_CAPABILITY),
          )
        : false;
      this.remotePeerDirectory.set(peerId, peer);
      if (nextRoute) this.remotePeerRoutes.set(peerId, nextRoute);
      if (nextSource) this.remotePeerSources.set(peerId, nextSource);

      if (
        checkHostBuildUpgrade
        && !previouslySupportedHostBuild
        && this.peerSupportsHostBuild(peerId, storedById?.get(peerId))
      ) {
        this.directory.forget(peerId);
        directoryChanged = true;
        hostBuildCapabilitiesChanged = true;
      }

      const direct = Boolean(directConnection);
      if (peer.status === "connected") {
        const protocol = directConnection
          ? directConnection.wireVersion === 3 ? "pwf3" : "legacy"
          : "relayed";
        this.pwf3Observability.recordPeerIdentity({
          peerId,
          protocol,
          appVersion: peer.host?.appVersion,
          build: peer.host?.build,
        });
      } else if (!direct) {
        this.pwf3Observability.clearPeerIdentity(peerId);
      }
      if (peer.status === "connected") {
        if (!direct && previous?.status !== "connected") {
          this.ptyService?.notifyPeerConnected(peerId);
          newlyRoutedPeers.push(peerId);
        } else {
          if (!direct && (previousRoutes.get(peerId) !== nextRoute || replaced)) {
            retiredRelayedRoutes.push(peerId);
            this.ptyService?.notifyPeerRerouted(peerId);
            newlyRoutedPeers.push(peerId);
          }
          if (
            !direct
            && previous?.status === "connected"
            && peer.lastConnectedAt !== undefined
            && peer.lastConnectedAt !== previous.lastConnectedAt
          ) {
            reconnectedRelayedPeers.push(peerId);
          }
          if (
            previous?.status === "connected"
            && peer.capabilities.includes(OUTPOST_HOST_POLICY_CAPABILITY)
            && (
              peer.permissionRole !== previous.permissionRole
              || (peer.lastConnectedAt !== undefined && peer.lastConnectedAt !== previous.lastConnectedAt)
            )
          ) {
            policyReadInvalidated = true;
          }
        }
      } else if (!direct && (previous?.status === "connected" || this.rpcByPeer.has(peerId))) {
        if (previous?.status === "connected") {
          this.recordRecentPeerDisconnect(peerId, {
            direct: false,
            lastConnectedAt: previous.lastConnectedAt,
          });
          this.ptyService?.notifyPeerDisconnected(peerId);
        }
        disconnectedRelayedPeers.push({ peerId, reason: peer.unavailableReason });
      }
      previousPeers.delete(peerId);
    }

    // A sole gateway receives no broadcast of its own withdrawal. Retire
    // grants against the complete snapshot before publishing any changes.
    if (nativeGrantsChanged) {
      this.application?.refreshNative();
      this.connectBridge.refresh();
    } else {
      this.connectBridge.refreshSiblings(changedIds);
    }

    // Disconnect or retire relayed peers only after the complete directory
    // snapshot is installed so invalidation listeners never observe a
    // half-rebuilt map and batch invalidations avoid O(N^2) subscription rescans.
    const withdrawnRelayedPeers: FederationInstanceId[] = [];
    for (const peerId of previousPeers.keys()) {
      changedProxyPeerIds.add(peerId);
      directoryChanged = true;
      this.viewerObservationGate.clearPeer(peerId);
      if (this.router?.getConnection(peerId)) continue;
      const previousPeer = previousPeers.get(peerId);
      if (previousPeer?.status === "connected") {
        this.recordRecentPeerDisconnect(peerId, {
          direct: false,
          lastConnectedAt: previousPeer.lastConnectedAt,
        });
        this.ptyService?.notifyPeerDisconnected(peerId);
      }
      withdrawnRelayedPeers.push(peerId);
    }
    this.withBatchedRelayedCacheInvalidation(() => {
      for (const peerId of retiredRelayedRoutes) {
        this.retireRelayedRoute(peerId);
      }
      for (const { peerId, reason } of disconnectedRelayedPeers) {
        this.disconnectRelayedPeer(peerId, reason);
      }
      for (const peerId of withdrawnRelayedPeers) {
        this.disconnectRelayedPeer(peerId, options.disconnectReason);
      }
    });

    // Publish only after the complete snapshot is installed. Status listeners
    // synchronously read visiblePeers() (the application menu is one of them),
    // so notifying while this map is still being rebuilt can expose a partial
    // directory. If the remaining peers retain their previous statuses, the
    // deduplicating publisher will not fire again and that partial view can
    // remain visible indefinitely.
    let labelsChanged = false;
    for (const peer of nextPeers.values()) {
      if (this.router?.getConnection(peer.id)) {
        if (this.publishPeerStatus(peer.id, "connected", undefined, { deferLabelNotification: true })) {
          labelsChanged = true;
        }
        continue;
      }
      const status = this.isPeerLocallyRevoked(peer.id, storedById) ? "revoked" : peer.status;
      if (this.publishPeerStatus(peer.id, status, peer.unavailableReason, { deferLabelNotification: true })) {
        labelsChanged = true;
      }
    }
    for (const peerId of withdrawnRelayedPeers) {
      this.publishPeerStatus(
        peerId,
        this.isPeerLocallyRevoked(peerId, storedById) ? "revoked" : "disconnected",
        options.disconnectReason,
      );
    }
    this.scheduleOutpostModelProxyReconcileIfConfigured(changedProxyPeerIds);
    if (labelsChanged) {
      this.publishPeerLabelsChanged();
    }
    if (policyReadInvalidated) this.publishHealthChanged();
    // Re-send any desired and relayed subscriptions for peers whose relayed
    // route just came up or changed.
    if (directoryChanged || newlyRoutedPeers.length) this.restoreSubscriptions(newlyRoutedPeers);
    for (const peerId of reconnectedRelayedPeers) {
      this.application?.resumeContactQueues?.(peerId, true);
    }
    // A dual hub's clients reach the root gateway's view this way. Same
    // guard as the connect path: unit harnesses install directories
    // without app state.
    if (directoryChanged && isAppStateInitialized()) {
      this.shortNames.reconcile();
    }
    // Propagate updated directory views to other directly connected peers
    // using the winning source for split horizon, including withdrawals.
    // Client-only PWF3 instances also re-broadcast their own row when the
    // gateway newly advertises host_build_identity_v1.
    if (
      options.changedSourcePeerId
      && (
        ((directoryChanged || nativeGrantsChanged || changedIds?.size) && this.server)
        || (hostBuildCapabilitiesChanged && this.application)
      )
    ) {
      this.broadcastPeerDirectory(hostBuildCapabilitiesChanged ? undefined : changedIds);
    }
  }

  /**
   * Lazily load the persisted celestial assignment map. Every instance
   * persists the latest merged snapshot so icons survive restarts and
   * offline periods everywhere, not just on the gateway.
   */
  private celestialAssignmentMap(): Map<
    FederationInstanceId,
    CelestialIconAssignment
  > {
    if (this.celestialAssignments) return this.celestialAssignments;
    if (!isAppStateInitialized()) {
      // Pre-init (and unit-test) callers get a throwaway empty map; the
      // persisted snapshot loads on the first post-init read.
      return new Map();
    }
    const map = new Map<FederationInstanceId, CelestialIconAssignment>();
    const raw = desktopFederationState.read("celestialIconAssignments");
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (map.size >= MAX_CELESTIAL_ASSIGNMENTS) break;
            if (
              isCelestialIconAssignment(entry)
              && isFederationInstanceId(entry.instanceId)
            ) {
              map.set(entry.instanceId, entry);
            }
          }
        }
      } catch {
        // Corrupt cache — reconciliation rebuilds it.
      }
    }
    this.celestialAssignments = map;
    return map;
  }

  private persistCelestialAssignments(): void {
    if (!this.celestialAssignments || !isAppStateInitialized()) return;
    desktopFederationState.write(
      "celestialIconAssignments",
      JSON.stringify([...this.celestialAssignments.values()]),
    );
  }

  /**
   * Drop tombstones old enough that every peer has long since merged the
   * removal. Purely local hygiene — no broadcast; a peer that still carries
   * the tombstone re-shares it harmlessly and expires it on its own clock.
   *
   * Runs on both the coordinator path (reconcile) and the receive path
   * (applyCelestialIcons): a pure client never reconciles, and would
   * otherwise accumulate tombstones for the life of the process.
   */
  private expireCelestialTombstones(): boolean {
    const map = this.celestialAssignmentMap();
    let changed = false;
    for (const entry of [...map.values()]) {
      if (
        entry.removed
        && Date.now() - entry.updatedAt > CELESTIAL_TOMBSTONE_TTL_MS
      ) {
        map.delete(entry.instanceId);
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Tombstone one instance's assignment and propagate the removal. Plain
   * LWW merges only ever add, so a freed icon has to travel as a removed
   * entry that outranks the assignment it replaces.
   */
  private removeCelestialAssignment(
    instanceId: FederationInstanceId,
    removedAt: number,
  ): void {
    const map = this.celestialAssignmentMap();
    const existing = map.get(instanceId);
    if (!existing || existing.removed) return;
    map.set(instanceId, {
      instanceId,
      icon: existing.icon,
      source: "auto",
      updatedAt: Math.max(removedAt, existing.updatedAt + 1),
      removed: true,
    });
    this.persistCelestialAssignments();
    this.publishCelestialIconsChanged();
    this.broadcastCelestialIcons();
  }

  /**
   * The assignment coordinator is the root gateway — an instance with no
   * upstream enrollment. Dual instances defer to their upstream gateway; a
   * non-federated instance coordinates itself.
   */
  private actsAsCelestialCoordinator(): boolean {
    if (!this.canOriginateNotification(FEDERATION_CELESTIAL_ICONS_METHOD)) return false;
    if (!isAppStateInitialized()) return true;
    return !desktopFederationState.read("gatewayInstanceId");
  }

  /**
   * Mounts a thread an agent created during `turn` on each peer viewer that
   * sent that turn input, so the operator who asked for it sees it in their
   * own window. Best effort, and never fails the call that created it.
   */
  async mountCreatedThreadOnTurnViewers(params: {
    turn: { backend: AppServerBackendKind; threadId: string; turnId?: string };
    /** Without an instance, the thread or its parent is on this owner. */
    created: Omit<CreatedThread, "instanceId" | "instanceLabel" | "parent">
      & Partial<Pick<CreatedThread, "instanceId" | "instanceLabel">>
      & { parent?: Omit<NonNullable<CreatedThread["parent"]>, "instanceId"> & { instanceId?: FederationInstanceId } };
    alreadyMountedOn?: FederationInstanceId;
    publication?: CreatedThreadPublication;
  }): Promise<FederationInstanceId[]> {
    let localInstanceId: FederationInstanceId;
    let localLabel: string;
    try {
      localInstanceId = this.ensureLocalInstanceId();
      localLabel = this.readRuntimeConfig().instanceLabel || defaultInstanceLabel();
    } catch {
      return [];
    }
    const { parent, ...created } = params.created;
    const createdOn = created.instanceId ?? localInstanceId;
    return await mountCreatedThreadOnTurnViewers({
      viewers: this.turnViewers,
      turn: params.turn,
      created: {
        ...created,
        instanceId: createdOn,
        instanceLabel: created.instanceLabel ?? (createdOn === localInstanceId ? localLabel : createdOn),
        ...(parent ? { parent: { ...parent, instanceId: parent.instanceId ?? localInstanceId } } : {}),
      },
      localInstanceId,
      ...(params.alreadyMountedOn ? { alreadyMountedOn: params.alreadyMountedOn } : {}),
      publication: params.publication,
      mount: (viewer, request) => this.remoteBackend({ scope: "remote", instanceId: viewer }).mountRemoteChild(request),
      onError: (viewer, error) => log.warn("failed to mount a created thread on the viewer that asked for it", {
        error: error instanceof Error ? error.message : String(error),
        threadId: params.created.threadId,
        viewerInstanceId: viewer,
      }),
    });
  }

  /** The same short name used on compact federation surfaces. */
  localFederationDisplayName(): string {
    const label = this.instanceLabel || defaultInstanceLabel();
    const id = this.knownLocalInstanceId();
    return (id && this.shortNames.shortLabelFor(id, label)) || label;
  }

  /** This instance's durable federation identity (creates one if absent). */
  localFederationInstanceId(): FederationInstanceId {
    return this.ensureLocalInstanceId();
  }

  /** Local owner reads only; no peer routing or viewer control capability. */
  ownerTerminalOutputSource(): TerminalOutputSource {
    return {
      ownerInstanceId: () => this.localFederationInstanceId(),
      list: async (context) => (await this.ptyService?.listForOwnerThread(context)) ?? [],
      replay: (context, terminalId) => this.ptyService?.outputForOwnerThread(context, terminalId),
      snapshot: async (context, terminalId) =>
        await this.ptyService?.snapshotForOwnerThread(context, terminalId),
    };
  }

  /**
   * All known assignments, self-assigning the local instance on first read.
   * Includes tombstones — this is the protocol/persistence view; renderer
   * surfaces read through celestialIconFor / activeCelestialAssignments,
   * which treat removed entries as unassigned.
   */
  celestialIconAssignments(): CelestialIconAssignment[] {
    const map = this.celestialAssignmentMap();
    const localInstanceId = this.ensureLocalInstanceId();
    const local = map.get(localInstanceId);
    if (!local || local.removed) {
      map.set(localInstanceId, {
        instanceId: localInstanceId,
        icon: pickCelestialIcon(this.celestialIconsById(), localInstanceId, {
          isGateway: this.actsAsCelestialCoordinator(),
        }),
        source: "auto",
        updatedAt: local ? Math.max(Date.now(), local.updatedAt + 1) : Date.now(),
      });
      this.persistCelestialAssignments();
    }
    return [...map.values()];
  }

  private activeCelestialAssignments(): CelestialIconAssignment[] {
    return this.celestialIconAssignments().filter((entry) => !entry.removed);
  }

  celestialIconFor(
    instanceId: FederationInstanceId,
  ): CelestialIconId | undefined {
    const entry = this.celestialAssignmentMap().get(instanceId);
    return entry && !entry.removed ? entry.icon : undefined;
  }

  private celestialIconsById(): Map<string, CelestialIconId> {
    return new Map(
      [...this.celestialAssignmentMap().values()]
        .filter((entry) => !entry.removed)
        .map((entry) => [entry.instanceId, entry.icon]),
    );
  }

  /** The assignment view without one instance — used when reassigning it. */
  private celestialIconsByIdExcluding(
    instanceId: FederationInstanceId,
  ): Map<string, CelestialIconId> {
    const map = this.celestialIconsById();
    map.delete(instanceId);
    return map;
  }

  /**
   * Coordinator-side: ensure every visible peer and the local instance has
   * an icon, then broadcast the authoritative map. Runs on every peer
   * connect, so late joiners get icons without a dedicated request. The
   * broadcast goes out even when nothing changed — the peer that just
   * connected still needs the current map, and merges are idempotent.
   */
  private reconcileCelestialAssignments(): void {
    let changed = this.expireCelestialTombstones();
    if (!this.actsAsCelestialCoordinator()) {
      if (changed) {
        this.persistCelestialAssignments();
      }
      this.broadcastCelestialIcons();
      return;
    }
    const map = this.celestialAssignmentMap();
    const localInstanceId = this.ensureLocalInstanceId();
    // visiblePeers() deliberately retains revoked peers (it feeds the
    // Settings list, which must keep showing them). They are exactly what
    // this GC exists to reclaim, so every celestial pass below works off
    // the revoked-free view instead — using visiblePeers() directly would
    // both spare a revoked peer from pruning and re-assign it a live icon
    // on the next connect, undoing revokePeer's tombstone.
    const assignablePeers = this.visiblePeers().filter(
      (peer) => peer.status !== "revoked",
    );
    // GC first, so icons freed by a removal are reusable in the assignment
    // pass below. An entry that is neither the local instance, a live
    // advertised peer, nor a non-revoked enrolled peer in the store belongs
    // to a revoked or forgotten instance — or to a buggy peer's fabrication
    // — and would otherwise occupy one of the five icons forever.
    // Enrolled-but-offline peers stay in the store, so they are never
    // pruned; a nested sub-client whose hub is offline can get pruned, and
    // simply receives a fresh assignment when its hub reconnects and
    // re-advertises it.
    const activeIds = new Set<string>([localInstanceId]);
    for (const peer of assignablePeers) {
      activeIds.add(peer.id);
    }
    // listPeers() without includeRevoked already omits revoked enrollments.
    for (const peer of this.store().listPeers()) {
      activeIds.add(peer.id);
    }
    for (const entry of [...map.values()]) {
      if (entry.removed || activeIds.has(entry.instanceId)) continue;
      map.set(entry.instanceId, {
        instanceId: entry.instanceId,
        icon: entry.icon,
        source: "auto",
        updatedAt: Math.max(Date.now(), entry.updatedAt + 1),
        removed: true,
      });
      changed = true;
    }
    const local = map.get(localInstanceId);
    if (!local || local.removed) {
      map.set(localInstanceId, {
        instanceId: localInstanceId,
        icon: pickCelestialIcon(this.celestialIconsById(), localInstanceId, {
          isGateway: true,
        }),
        source: "auto",
        updatedAt: local
          ? Math.max(Date.now(), local.updatedAt + 1)
          : Date.now(),
      });
      changed = true;
    }
    for (const peer of assignablePeers) {
      const existing = map.get(peer.id);
      if (existing && !existing.removed) continue;
      map.set(peer.id, {
        instanceId: peer.id,
        icon: pickCelestialIcon(this.celestialIconsById(), peer.id),
        source: "auto",
        updatedAt: existing
          ? Math.max(Date.now(), existing.updatedAt + 1)
          : Date.now(),
      });
      changed = true;
    }
    // LWW merges can produce collisions (a client that self-assigned while
    // offline, two clients that never met). The coordinator resolves them:
    // overrides and older assignments keep their icon; newer auto entries
    // get reassigned, and the fresh updatedAt makes the fix win everywhere.
    const byIcon = new Map<CelestialIconId, CelestialIconAssignment[]>();
    for (const assignment of map.values()) {
      if (assignment.removed) continue;
      const bucket = byIcon.get(assignment.icon) ?? [];
      bucket.push(assignment);
      byIcon.set(assignment.icon, bucket);
    }
    for (const bucket of byIcon.values()) {
      if (bucket.length < 2) continue;
      const keeper = bucket.reduce((best, candidate) => {
        if (best.source !== candidate.source) {
          return best.source === "override" ? best : candidate;
        }
        return candidate.updatedAt < best.updatedAt ? candidate : best;
      });
      for (const loser of bucket) {
        if (loser === keeper || loser.source === "override") continue;
        map.set(loser.instanceId, {
          instanceId: loser.instanceId,
          icon: pickCelestialIcon(
            this.celestialIconsByIdExcluding(loser.instanceId),
            loser.instanceId,
            { isGateway: false },
          ),
          source: "auto",
          updatedAt: Date.now(),
        });
        changed = true;
      }
    }
    if (changed) {
      this.persistCelestialAssignments();
      this.publishCelestialIconsChanged();
    }
    this.broadcastCelestialIcons();
  }

  private nativeIdentity(): OwnerEvent {
    return { interest: "identity", assignments: this.celestialIconAssignments(), entries: this.shortNames.entries() };
  }

  private broadcastCelestialIcons(excludePeerId?: FederationInstanceId): void {
    if (!this.canOriginateNotification(FEDERATION_CELESTIAL_ICONS_METHOD)) return;
    const router = this.router;
    if (!router) return;
    const localInstanceId = this.ensureLocalInstanceId();
    const assignments = this.celestialIconAssignments();
    this.application?.publisher.ownerChanged(this.nativeIdentity());
    for (const connection of router.listConnections()) {
      if (connection.wireVersion === 3 || connection.peerId === excludePeerId) continue;
      connection.sendEnvelope({
        id: `federation-celestial:${randomUUID()}`,
        kind: "notification",
        method: FEDERATION_CELESTIAL_ICONS_METHOD,
        params: { assignments },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: localInstanceId,
        targetInstanceId: connection.peerId,
        createdAt: Date.now(),
      });
    }
  }

  private applyCelestialIcons(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (
      envelope.kind !== "notification" ||
      envelope.method !== FEDERATION_CELESTIAL_ICONS_METHOD
    ) {
      return false;
    }
    const notification =
      envelope as FederationCelestialIconsNotification & typeof envelope;
    return this.mergeIconAssignments(notification.params?.assignments, sourcePeerId);
  }

  private mergeIconAssignments(assignments: unknown, sourcePeerId: FederationInstanceId): boolean {
    const wellFormed = Array.isArray(assignments)
      ? assignments.filter(
          (entry): entry is CelestialIconAssignment =>
            isCelestialIconAssignment(entry)
            && isFederationInstanceId(entry.instanceId),
        )
      : [];
    if (wellFormed.length === 0) return true;
    // This is the only celestial path a pure client ever runs, so it owns
    // tombstone expiry there — reconcile is gateway-only.
    const expired = this.expireCelestialTombstones();
    // Bound the accepted set: entries for already-known instances always
    // merge, but new ids only land while the map has room. Without the cap
    // a buggy peer streaming fabricated ids would permanently bloat every
    // instance's persisted map. Tombstones are deliberately excluded from
    // the budget: they are transient bookkeeping, and counting them would
    // let a churning federation starve out real peers.
    const current = this.celestialIconAssignments();
    const known = new Set(current.map((entry) => entry.instanceId));
    let liveCount = current.filter((entry) => !entry.removed).length;
    const incoming: CelestialIconAssignment[] = [];
    let dropped = 0;
    for (const entry of wellFormed) {
      if (known.has(entry.instanceId) || liveCount < MAX_CELESTIAL_ASSIGNMENTS) {
        incoming.push(entry);
        if (!known.has(entry.instanceId)) {
          known.add(entry.instanceId);
          if (!entry.removed) liveCount += 1;
        }
      } else {
        dropped += 1;
      }
    }
    if (dropped > 0) {
      log.warn("celestial assignment snapshot exceeded the entry cap", {
        sourcePeerId,
        dropped,
      });
    }
    if (incoming.length === 0) {
      if (expired) this.persistCelestialAssignments();
      return true;
    }
    const merged = mergeCelestialIconAssignments(current, incoming);
    if (!merged.changed) {
      if (expired) this.persistCelestialAssignments();
      return true;
    }
    const map = this.celestialAssignmentMap();
    map.clear();
    for (const assignment of merged.assignments) {
      map.set(assignment.instanceId, assignment);
    }
    this.persistCelestialAssignments();
    this.publishCelestialIconsChanged();
    // Re-fan-out on change only (idempotent merges terminate the loop):
    // a dual hub forwards the gateway's map down to its own clients, and a
    // client's offline overrides ride up to the gateway the same way.
    this.broadcastCelestialIcons(sourcePeerId);
    return true;
  }

  /**
   * Fan an arrangement delta out only to explicit Star Map subscribers.
   */
  broadcastStarMapArrangement(
    entries: StarMapArrangementEntry[],
  ): void {
    if (entries.length) this.arrangementBootstrap.invalidate();
    if (!this.router || entries.length === 0) return;
    for (const event of starMapEntryEvents(entries)) this.application?.publisher.ownerChanged(event);
    for (const [subscriberInstanceId, subscription] of
      this.incomingEventSubscriptions) {
      if (!subscription.eventClasses.has("star_map")) {
        continue;
      }
      try {
        this.sendStarMapArrangementEntries(subscriberInstanceId, entries);
      } catch (error) {
        log.warn("star map arrangement delta send failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private sendStarMapArrangementEntries(
    subscriberInstanceId: FederationInstanceId,
    entries: StarMapArrangementEntry[],
  ): void {
    // Existing receivers merge each notification, including tombstones. No
    // replacement semantics, new capability, or lossy truncation is involved.
    for (const page of partitionFederationCollection(encodeStarMapEntriesForProtocolV1(entries))) {
      this.sendEnvelopeToEventSubscriber(subscriberInstanceId, {
          id: `federation-star-map:${randomUUID()}`,
          kind: "notification",
          method: FEDERATION_STAR_MAP_ARRANGEMENT_METHOD,
          params: { entries: page },
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: this.ensureLocalInstanceId(),
          targetInstanceId: subscriberInstanceId,
          createdAt: Date.now(),
      });
    }
  }

  /** Subscription convergence: push the full persisted arrangement snapshot. */
  private sendStarMapArrangementSnapshot(
    subscriberInstanceId: FederationInstanceId,
    cursor?: FederationBootstrapCursor,
  ): void {
    if (!isAppStateInitialized()) return;
    let store: ReturnType<typeof getDesktopOverlayStore>;
    try {
      // Connection churn can race overlay-store availability during boot
      // and teardown (and unit harnesses stub app-state without it); the
      // snapshot is a convergence optimization, not a correctness need.
      store = getDesktopOverlayStore();
    } catch {
      return;
    }
    const load = async (): Promise<StarMapArrangementEntry[]> => {
      const entries: StarMapArrangementEntry[] = [];
      let afterKey: string | undefined;
      let bytes = 0;
      for (let index = 0; index <= REPLACEMENT_MAX_PAGES; index += 1) {
        const page = await store.readStarMapArrangementPage(afterKey);
        bytes += Buffer.byteLength(JSON.stringify(page.entries));
        if (bytes > REPLACEMENT_MAX_BYTES || entries.length + page.entries.length > 100 * REPLACEMENT_MAX_PAGES) {
          throw new Error("Star Map bootstrap exceeds its complete-snapshot budget.");
        }
        entries.push(...page.entries);
        if (page.nextKey === undefined) return encodeStarMapEntriesForProtocolV1(entries);
        afterKey = page.nextKey;
      }
      throw new Error("Star Map bootstrap exceeds its page budget.");
    };
    const subscription = this.incomingEventSubscriptions.get(subscriberInstanceId);
    if (!subscription?.eventClasses.has("star_map")) return;
    const bootstrapToken = subscription.starMapBootstrapToken;
    void this.arrangementBootstrap.read(load, cursor ?? { protocol: 1 })
      .then(async (pages) => {
        try {
          for (const page of pages) {
            const current = this.incomingEventSubscriptions.get(subscriberInstanceId);
            if (!current?.eventClasses.has("star_map")
              || current.starMapBootstrapToken !== bootstrapToken) return;
            const { entries, ...bootstrap } = page;
            await this.sendEnvelopeToEventSubscriberWithBackpressure(subscriberInstanceId, {
              id: `federation-star-map:${randomUUID()}`,
              kind: "notification",
              method: FEDERATION_STAR_MAP_ARRANGEMENT_METHOD,
              params: { entries, ...(cursor ? { bootstrap } : {}) },
              protocolVersion: FEDERATION_PROTOCOL_VERSION,
              sourceInstanceId: this.ensureLocalInstanceId(),
              targetInstanceId: subscriberInstanceId,
              createdAt: Date.now(),
            });
          }
        } catch (error) {
          log.warn("star map arrangement snapshot send failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })
      .catch((error) => {
        log.warn("star map arrangement snapshot send failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  /** One page of the arrangement, for a native viewer that opens its map. */
  private async nativeStarMap(after?: string): Promise<OwnerEvent> {
    if (!isAppStateInitialized()) return { interest: "star_map" };
    const { entries, nextKey } = await getDesktopOverlayStore().readStarMapArrangementPage(after);
    return { interest: "star_map", entries: starMapWireEntries(entries), ...(nextKey && { next: nextKey }) };
  }

  private async mergeRemoteStarMapEntries(entries: StarMapArrangementEntry[]): Promise<void> {
    const { accepted } = await getDesktopOverlayStore().mergeStarMapArrangement(entries);
    if (accepted.length === 0) return;
    this.arrangementBootstrap.invalidate();
    this.publishStarMapArrangementChanged(accepted);
  }

  private applyStarMapArrangement(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (
      envelope.kind !== "notification" ||
      envelope.method !== FEDERATION_STAR_MAP_ARRANGEMENT_METHOD
    ) {
      return false;
    }
    if (
      envelope.targetInstanceId
      && envelope.targetInstanceId !== this.ensureLocalInstanceId()
    ) {
      this.relaySubscribedBackendEvent(envelope, sourcePeerId, "star_map");
      return true;
    }
    if (
      !envelope.targetInstanceId
      || !this.wantsRemoteEvent(envelope.sourceInstanceId, "star_map")
      || (
        envelope.sourceInstanceId !== sourcePeerId
        && !this.authenticatesRelayedEnvelope(envelope, sourcePeerId)
      )
    ) {
      return true;
    }
    if (!isAppStateInitialized()) return true;
    const notification =
      envelope as FederationStarMapArrangementNotification & typeof envelope;
    const entries = Array.isArray(notification.params?.entries)
      ? notification.params.entries.filter(isStarMapArrangementEntry)
      : [];
    const bootstrap = notification.params?.bootstrap;
    void (entries.length
      ? getDesktopOverlayStore().mergeStarMapArrangement(entries)
      : Promise.resolve({ accepted: [] as StarMapArrangementEntry[] }))
      .then(({ accepted }) => {
        if (bootstrap && typeof bootstrap.generation === "string" && bootstrap.generation.length <= 128
          && Number.isInteger(bootstrap.index) && Number.isInteger(bootstrap.total)
          && bootstrap.index >= 0 && bootstrap.index < bootstrap.total && bootstrap.total <= REPLACEMENT_MAX_PAGES) {
          const previous = this.arrangementBootstrapCursors.get(envelope.sourceInstanceId);
          if (bootstrap.index === 0
            || (previous?.generation === bootstrap.generation && previous.nextPage === bootstrap.index)) {
            if (this.arrangementBootstrapCursors.size >= 64 && !previous) {
              this.arrangementBootstrapCursors.delete(this.arrangementBootstrapCursors.keys().next().value!);
            }
            this.arrangementBootstrapCursors.set(envelope.sourceInstanceId, {
              protocol: 1, generation: bootstrap.generation, nextPage: bootstrap.index + 1,
            });
          }
        }
        if (accepted.length === 0) return;
        this.arrangementBootstrap.invalidate();
        this.publishStarMapArrangementChanged(accepted);
      })
      .catch((error) => {
        log.warn("star map arrangement merge failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return true;
  }

  publishStarMapArrangementChanged(entries: StarMapArrangementEntry[]): void {
    this.publishAgentEvent?.({
      backend: "codex",
      notification: {
        method: "starMap/arrangement/changed",
        params: { entries },
      },
    });
  }

  /**
   * Every live instance the short-name map covers: this one, then every
   * non-revoked peer that advertised a real label (a peer still labelled
   * with its own id has told us nothing to shorten).
   */
  private shortNameInstances(): FederationShortNameInstance[] {
    const local: FederationShortNameInstance = {
      id: this.ensureLocalInstanceId(),
      // restartNow resolves this before any peer can connect.
      label: this.instanceLabel || defaultInstanceLabel(),
      profileName: desktopFederationState.read("profileName") || undefined,
      host: this.localHostInfo,
    };
    return [
      local,
      ...this.visiblePeers()
        .filter((peer) =>
          peer.status !== "revoked"
          && !peer.revokedAt
          && peer.label
          && peer.label !== peer.id,
        )
        .map((peer) => ({
          id: peer.id,
          label: peer.label,
          profileName: peer.profileName,
          host: peer.host,
        })),
    ];
  }

  private broadcastShortNames(
    entries: FederationInstanceShortName[],
    excludePeerId?: string,
  ): void {
    if (this.canOriginateNotification(FEDERATION_SHORT_NAMES_METHOD)) this.application?.publisher.ownerChanged(this.nativeIdentity());
    for (const connection of this.router?.listConnections() ?? []) {
      if (connection.wireVersion === 3 || connection.peerId === excludePeerId) continue;
      this.sendShortNames(connection.peerId, entries);
    }
  }

  private sendShortNames(
    peerId: FederationInstanceId,
    entries: FederationInstanceShortName[],
  ): void {
    if (this.router?.getConnection(peerId)?.wireVersion === 3 || !this.canOriginateNotification(FEDERATION_SHORT_NAMES_METHOD)) return;
    this.router?.getConnection(peerId)?.sendEnvelope({
      id: `federation-short-names:${randomUUID()}`,
      kind: "notification",
      method: FEDERATION_SHORT_NAMES_METHOD,
      params: { entries },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: this.ensureLocalInstanceId(),
      targetInstanceId: peerId,
      createdAt: Date.now(),
    });
  }

  private applyShortNames(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (
      envelope.kind !== "notification"
      || envelope.method !== FEDERATION_SHORT_NAMES_METHOD
    ) {
      return false;
    }
    if (!isAppStateInitialized()) return true;
    const params = (envelope as { params?: { entries?: unknown } }).params;
    this.shortNames.apply(params?.entries, sourcePeerId);
    return true;
  }

  private notifyPeerLabelListeners(): void {
    for (const listener of this.peerLabelListeners) {
      try {
        listener();
      } catch (error) {
        log.warn("federation peer label listener failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private publishPeerLabelsChanged(): void {
    this.publishHealthChanged();
    this.notifyPeerLabelListeners();
  }

  private publishShortNamesChanged(): void {
    this.publishAgentEvent?.({
      backend: "codex",
      notification: {
        method: "federation/shortNames/changed",
        params: {},
      },
    });
    this.notifyPeerLabelListeners();
  }

  /**
   * Apply an operator short name, or hand the machine back to the gateway
   * with a null name. The gateway coordinates, as for celestial icons: a
   * client forwards when it can reach it, and otherwise (or when the
   * gateway predates the method) writes locally and syncs up on the next
   * reconnect.
   */
  async setFederationShortName(
    request: SetFederationShortNameRequest,
  ): Promise<SetFederationShortNameResponse> {
    if (
      !isFederationInstanceId(request?.instanceId)
      || (request.shortLabel !== null && typeof request.shortLabel !== "string")
    ) {
      throw new Error("Invalid short name request.");
    }
    const gatewayInstanceId = this.actsAsCelestialCoordinator()
      ? undefined
      : desktopFederationState.read("gatewayInstanceId") || undefined;
    if (gatewayInstanceId && this.router?.getConnection(gatewayInstanceId)) {
      try {
        const response = await this.remoteBackend({
          scope: "remote",
          instanceId: gatewayInstanceId,
        }).setFederationShortName(request);
        this.shortNames.adopt(response.entries);
        return { entries: this.shortNames.entries() };
      } catch (error) {
        if (!hasFederationErrorCode(error, "method_not_found")) throw error;
      }
    }
    return { entries: this.shortNames.setOverride(request.instanceId, request.shortLabel) };
  }

  private publishCelestialIconsChanged(): void {
    this.publishAgentEvent?.({
      backend: "codex",
      notification: {
        method: "federation/celestialIcons/changed",
        params: {
          // Renderers see the active view only — a tombstone is protocol
          // plumbing, not an icon to draw.
          assignments: this.activeCelestialAssignments(),
        },
      },
    });
  }

  /**
   * Apply an operator override, or clear one back to auto when the request
   * carries a null icon. Coordinators mutate directly; everyone else
   * forwards to the gateway when it is reachable and falls back to a local
   * LWW write that syncs up on the next reconnect.
   */
  async setCelestialIcon(
    request: SetCelestialIconRequest,
  ): Promise<SetCelestialIconResponse> {
    if (
      !isFederationInstanceId(request.instanceId)
      || (request.icon !== null && !isCelestialIconId(request.icon))
    ) {
      throw new Error("Invalid celestial icon override request.");
    }
    const gatewayInstanceId = this.actsAsCelestialCoordinator()
      ? undefined
      : desktopFederationState.read("gatewayInstanceId") || undefined;
    if (gatewayInstanceId && this.router?.getConnection(gatewayInstanceId)) {
      const response = await this.remoteBackend({
        scope: "remote",
        instanceId: gatewayInstanceId,
      }).setCelestialIcon(request);
      const merged = mergeCelestialIconAssignments(
        this.celestialIconAssignments(),
        response.assignments.filter(isCelestialIconAssignment),
      );
      if (merged.changed) {
        const map = this.celestialAssignmentMap();
        map.clear();
        for (const assignment of merged.assignments) {
          map.set(assignment.instanceId, assignment);
        }
        this.persistCelestialAssignments();
        this.publishCelestialIconsChanged();
      }
      return { assignments: this.celestialIconAssignments() };
    }
    const map = this.celestialAssignmentMap();
    const existing = map.get(request.instanceId);
    map.set(
      request.instanceId,
      request.icon === null
        ? {
            instanceId: request.instanceId,
            // Clearing an override re-runs auto assignment; the fresh
            // updatedAt makes the reset win LWW wherever the override won.
            icon: pickCelestialIcon(
              this.celestialIconsByIdExcluding(request.instanceId),
              request.instanceId,
              {
                isGateway:
                  this.actsAsCelestialCoordinator()
                  && request.instanceId === this.ensureLocalInstanceId(),
              },
            ),
            source: "auto",
            updatedAt: existing
              ? Math.max(Date.now(), existing.updatedAt + 1)
              : Date.now(),
          }
        : {
            instanceId: request.instanceId,
            icon: request.icon,
            source: "override",
            updatedAt: existing
              ? Math.max(Date.now(), existing.updatedAt + 1)
              : Date.now(),
          },
    );
    this.persistCelestialAssignments();
    this.publishCelestialIconsChanged();
    this.broadcastCelestialIcons();
    return { assignments: this.celestialIconAssignments() };
  }

  private aggregateDesiredEventSubscriptions(owners?: ReadonlySet<FederationInstanceId>): Map<
    FederationInstanceId,
    DesiredEventSubscription
  > {
    const aggregated = new Map<
      FederationInstanceId,
      DesiredEventSubscription
    >();
    for (const subscriptions of this.desiredEventSubscriptions.values()) {
      // A single route change only needs the subscriptions for that route.
      const keys = owners && owners.size < subscriptions.size ? owners : subscriptions.keys();
      for (const sourceInstanceId of keys) {
        if (owners && !owners.has(sourceInstanceId)) continue;
        const subscription = subscriptions.get(sourceInstanceId);
        if (!subscription) continue;
        const current = aggregated.get(sourceInstanceId);
        aggregated.set(sourceInstanceId, mergeEventSubscription(current, subscription));
      }
    }
    return aggregated;
  }

  private wantsRemoteEvent(
    sourceInstanceId: FederationInstanceId,
    eventClass: FederationEventClass,
    event?: AgentEvent,
  ): boolean {
    for (const subscriptions of this.desiredEventSubscriptions.values()) {
      const subscription = subscriptions.get(sourceInstanceId);
      if (subscription?.eventClasses.has(eventClass)
        && (!event || eventClass === "star_map" || eventMatchesThreadSelection(
          event, eventClass, selectionForEventClass(subscription, eventClass),
        ))) {
        return true;
      }
    }
    return false;
  }

  private remotePeerSupportsThreadSelection(instanceId: FederationInstanceId): boolean {
    const peer = this.router?.getConnection(instanceId)
      ?? this.resolveEffectivePeer(instanceId, this.safeGetStoredPeer(instanceId),
        this.remotePeerDirectory.get(instanceId), undefined);
    return peer?.navigationQueryProtocol === 2 || !!peer?.capabilities.includes("navigation_snapshot_deltas");
  }

  // A default gateway is a possible transport, not confirmation that a
  // particular owner is reachable. Its first directory installation will
  // restore desired and forwarded interests against the selected route.
  private awaitingAdvertisedRoute(owner: string): boolean {
    if (this.router?.getConnection(owner) || this.remotePeerRoutes.has(owner)) return false;
    const gateway = this.configuredGatewayInstanceId();
    return !!gateway && !!this.router?.getConnection(gateway)?.peerDirectoryPaging;
  }

  private routeSupportsGroupInvalidations(instanceId: FederationInstanceId): boolean {
    const direct = this.router?.getConnection(instanceId);
    if (direct) return direct.capabilities.includes("navigation_group_invalidations");
    const hop = this.nextHopPeerId(instanceId);
    return Boolean(hop && this.router?.getConnection(hop)?.capabilities.includes("navigation_group_invalidations"));
  }

  private hasNavigationSubscription(
    instanceId: FederationInstanceId,
    connectedPeer?: { target: FederationRemoteTarget; capabilities: FederationCapability[] },
  ): boolean {
    // Legacy navigation-only subscriptions have no stream acknowledgement.
    // Require a successful send and a connected, capable owner; sequenced
    // streams must additionally have recovered any detected gap. A native owner
    // acknowledges its thread-list watch, or announces no rows at all.
    const watch = this.nativeWatches.get(instanceId)?.get("thread_list");
    if (!this.desiredEventSubscriptions.get(REMOTE_THREAD_SUMMARY_EVENT_CONSUMER_ID)
      ?.get(instanceId)?.eventClasses.has("navigation")) return false;
    if (watch) {
      if (!watch.hasBase || !watch.acknowledged || watch.signal?.aborted) return false;
      // Mounted rows ask once per owner. Avoid rebuilding the directory for each one.
      const supports = (capability: FederationCapability) => connectedPeer
        ? connectedPeer.target.instanceId === instanceId && connectedPeer.capabilities.includes(capability)
        : this.remoteTargetSupportsCapability({ scope: "remote", instanceId }, capability);
      return supports("event_subscriptions") && supports("thread_navigation");
    }
    return this.sentNavigationSubscriptions.has(instanceId)
      && (connectedPeer ? [connectedPeer] : this.connectedPeerTargets()).some((peer) => peer.target.instanceId === instanceId
        && peer.capabilities.includes("event_subscriptions"))
      && (!this.desiredEventStreams.has(instanceId) || this.receivedEventStreams.has(instanceId));
  }

  private readonly nativeWatches = new Map<string, Map<NativeWatchTopic, NativeWatch>>();

  private clearNativeWatches(peer: string) {
    this.nativeEventSubscriptions.clear(peer);
    const watches = this.nativeWatches.get(peer);
    this.nativeWatches.delete(peer);
    if (watches) for (const watch of watches.values()) watch.suspend();
    this.nativePendingRequests.disconnected(peer);
  }

  /** Chats show a remote thread's requests. Windows read their own from the marker. */
  private readonly nativePendingRequests = new NativePendingRequests({
    followed: owner => {
      const threads = new Map<string, { backend: AppServerBackendKind; threadId: string }>();
      for (const [consumer, subscriptions] of this.desiredEventSubscriptions) {
        const subscription = subscriptions.get(owner);
        if (consumer.startsWith("renderer:") || !subscription?.eventClasses.has("pending_requests")) continue;
        const selection = selectionForEventClass(subscription, "pending_requests");
        if (selection.kind === "threads") for (const thread of selection.threads) threads.set(JSON.stringify([thread.backend, thread.threadId]), thread);
      }
      return [...threads.values()];
    },
    read: (instanceId, query) => this.requestOperatorQuestionOperation({ scope: "remote", instanceId }, "listPending", query),
    connected: owner => Boolean(this.nativeWatches.get(owner)?.get("operator")?.hasBase),
    emit: (instanceId, { backend, notification }) => this.notifyRemoteBackendEventListeners({
      backend, federationTarget: { scope: "remote", instanceId },
      notification: sanitizeFederatedNotificationImageContent(notification, instanceId),
    }),
  });

  private syncNativeControl(peer: string) {
    this.clearNativeWatches(peer);
    const connection = this.router?.getConnection(peer);
    if (connection?.wireVersion !== 3) return;
    const wanted = new Set(["identity"]);
    if (connection.capabilities.includes("shutdown_notice")) wanted.add("shutdown");
    this.syncNativeWatches(peer, wanted, true);
  }

  private remotePeerAllowsNativeTodoWatch(instanceId: FederationInstanceId): boolean {
    const target: FederationRemoteTarget = { scope: "remote", instanceId };
    return (
      this.todoQueueUnavailableInstance(target, "thread_navigation") === undefined
      && this.todoQueueUnavailableInstance(target, "thread_detail") === undefined
      && this.todoQueueUnavailableInstance(target, "event_subscriptions") === undefined
      && this.todoQueueUnavailableInstance(target, "thread_todos") === undefined
      && this.todoQueueUnavailableInstance(target, "thread_todo_feed") === undefined
    );
  }

  private syncNativeWatches(
    peer: string,
    wanted: ReadonlySet<string>,
    control: boolean,
    existingClient?: DesktopNativeClient,
  ) {
    let client = existingClient;
    if (!client) {
      try {
        client = this.application?.client(peer);
      } catch (error) {
        if (error instanceof CommandError) {
          this.clearNativeWatches(peer);
          return;
        }
        throw error;
      }
    }
    if (!client || client.threadsVersion < 5 || client.sessionSignal?.aborted) {
      this.clearNativeWatches(peer);
      return;
    }
    const watches = this.nativeWatches.get(peer) ?? new Map<NativeWatchTopic, NativeWatch>();
    this.nativeWatches.set(peer, watches);
    const topics: NativeWatchTopic[] = control
      ? ["identity", "shutdown"]
      : ["operator", "todo_feed", "agent_notifications", "scheduled_actions", "setup_proposals", "thread_dependencies", "thread_list",
        "sub_agent_activity", "directory_set", "star_map"];
    const target = { scope: "remote", instanceId: peer } as const;
    const wantsTopic = (topic: NativeWatchTopic): boolean => {
      // Navigation subscribers learn from a legacy peer that a thread began or
      // stopped waiting. A native peer reports it on this feed.
      if (topic === "operator") {
        return (wanted.has("navigation") || wanted.has("pending_requests"))
          && this.remoteTargetSupportsCapability(target, "event_subscriptions")
          && this.remoteTargetSupportsCapability(target, "thread_detail")
          && this.remoteTargetSupportsCapability(target, "operator_requests")
          && this.remoteTargetSupportsCapability(target, "pending_request_control");
      }
      if (client.threadsVersion < (OWNER_INTEREST_VERSIONS[topic] ?? 0)) return false;
      if (topic === "thread_list" || topic === "sub_agent_activity" || topic === "directory_set" || topic === "star_map") {
        return wanted.has(topic === "directory_set" || topic === "star_map" ? topic : "navigation")
          && this.remoteTargetSupportsCapability(target, "event_subscriptions")
          && this.remoteTargetSupportsCapability(target, "thread_navigation");
      }
      if (topic !== "thread_dependencies") return wanted.has(topic);
      return wanted.has("navigation")
        && this.remoteTargetSupportsCapability(target, "event_subscriptions")
        && this.remoteTargetSupportsCapability(target, "thread_navigation")
        && this.remoteTargetSupportsCapability(target, "thread_detail")
        && this.remoteTargetSupportsCapability(target, "thread_dependencies_v1")
        && this.remoteTargetSupportsCapability(target, "turn_control");
    };
    const errorCodeOf = (error: unknown): number | undefined => (
      typeof error === "number" ? error
        : error instanceof CommandError ? error.code
          : error && typeof error === "object" && "code" in error && typeof error.code === "number"
            ? error.code
            : undefined
    );
    const MAX_CURSOR_EXPIRED_RETRIES = 3;
    for (const topic of topics) {
      const existing = watches.get(topic);
      const want = wantsTopic(topic);
      const route = want && topic === "todo_feed" && this.router
        ? this.router.getConnection(peer) ? peer : this.nextHopPeerId(peer)
        : undefined;
      if (existing && want && existing.signal === client.sessionSignal && existing.route === route) continue;
      watches.delete(topic);
      existing?.suspend();
      if (!want) continue;
      let suspended = false;
      let retryAttempt = 0;
      let cursorRetries = 0;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let stream: ReturnType<DesktopNativeClient["watchOwner"]> | undefined;
      const clearRetry = () => {
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
      };
      const onAbort = () => {
        if (watches.get(topic) === handle) {
          watches.delete(topic);
          if (!watches.size && this.nativeWatches.get(peer) === watches) this.nativeWatches.delete(peer);
        }
        handle.suspend();
      };
      const handle = {
        signal: client.sessionSignal,
        route,
        hasBase: false,
        acknowledged: false,
        suspend: () => {
          suspended = true;
          if (topic === "operator") this.nativePendingRequests.disconnected(peer);
          clearRetry();
          client.sessionSignal?.removeEventListener("abort", onAbort);
          stream?.suspend();
          stream = undefined;
        },
      };
      const current = () => !suspended && this.nativeWatches.get(peer) === watches && watches.get(topic) === handle
        && !client.sessionSignal?.aborted;
      const start = () => {
        if (!current()) return;
        const failed = (error?: unknown) => {
          if (stream !== activeStream || !current()) return;
          handle.hasBase = false;
          handle.acknowledged = false;
          const code = errorCodeOf(error);
          stream = undefined;
          activeStream.suspend();
          if (topic === "operator") this.nativePendingRequests.disconnected(peer);
          if (topic === "shutdown") this.shutdown.disconnected(peer);
          // Keep the handle (and its abort listener) as a denial for this
          // session. Replaying unchanged demand cannot reopen it.
          if (code !== undefined && wireRetryable[code as WireErrorCode] === false) return;
          if (topic === "thread_dependencies" && code === WireErrorCode.ERR_CURSOR_EXPIRED
            && cursorRetries < MAX_CURSOR_EXPIRED_RETRIES) {
            cursorRetries++;
            queueMicrotask(start);
            return;
          }
          // A routed owner can go offline without losing the gateway link.
          // Keep one retry owner until the route or last consumer goes away.
          const delayMs = Math.min(15_000, 500 * (2 ** Math.min(retryAttempt, 5)));
          retryAttempt += 1;
          clearRetry();
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            start();
          }, delayMs);
          retryTimer.unref?.();
        };
        const received = <T>(deliver: (event: T) => void) => (event: T) => {
          if (stream !== activeStream || !current()) return;
          // The initial read also lands here, before the subscription can
          // be refused. Only an ACK proves progress for the retry budget.
          handle.hasBase = true;
          deliver(event);
        };
        let recovering = false;
        const acknowledged = () => {
          if (stream !== activeStream || !current()) return;
          if (handle.acknowledged) return;
          recovering = false;
          handle.acknowledged = true;
          cursorRetries = 0;
          const recovered = retryAttempt > 0;
          retryAttempt = 0;
          if (topic !== "todo_feed") return;
          this.notifyRemoteBackendEventListeners({
            backend: "codex", federationTarget: { scope: "remote", instanceId: peer },
            notification: { method: THREAD_TODO_FEED_ACKNOWLEDGED_METHOD, params: { reason: "subscribed" } },
          });
          if (recovered) {
            this.notifyRemoteBackendEventListeners({
              backend: "codex", federationTarget: { scope: "remote", instanceId: peer },
              notification: { method: "federation/eventStream/changed", params: { instanceId: peer, epoch: randomUUID() } },
            });
          }
        };
        const activeStream: ReturnType<DesktopNativeClient["watchOwner"]> = topic === "operator"
          ? client.subscribeChanges({ topic }, () => {
            // Whatever changed before this snapshot was not announced.
            if (stream !== activeStream || !current()) return;
            handle.hasBase = true;
            this.receiveNativeOperatorChange(peer, { reason: "requests" });
          }, received(({ kind, thread }) =>
            this.receiveNativeOperatorChange(peer, { reason: kind, ...thread })), failed)
          : client.watchOwner(topic, received(event => this.receiveNativeOwnerEvent(peer, event)), failed, acknowledged);
        stream = activeStream;
        activeStream.observeWatch?.({
          // watchOwner already accepts an ACK callback. subscribeChanges only
          // reports the operator snapshot, which can precede a refused open.
          acknowledged: topic === "operator" ? acknowledged : undefined,
          reset: () => {
            if (stream !== activeStream || !current()) return;
            // Give a reset one immediate replacement. A second reset before
            // the ACK must return to the same backoff as a failed open.
            if (recovering) throw new CommandError(WireErrorCode.ERR_CURSOR_EXPIRED);
            recovering = true;
            handle.acknowledged = false;
            handle.hasBase = false;
            if (topic === "operator") this.nativePendingRequests.disconnected(peer);
          },
        });
        void activeStream.resume().catch(failed);
      };
      watches.set(topic, handle);
      client.sessionSignal?.addEventListener("abort", onAbort, { once: true });
      start();
    }
    if (!watches.size) this.nativeWatches.delete(peer);
  }

  private receiveNativeOperatorChange(peer: string, change: { reason: "requests" | "questions" | "seen"; backend?: string; threadId?: string }) {
    const { reason, backend, threadId } = change;
    const thread = backend && isAppServerBackendKind(backend) && threadId ? { backend, threadId } : undefined;
    this.publishReceivedBackendEvent({ backend: thread?.backend ?? "codex", federationTarget: { scope: "remote", instanceId: peer },
      notification: { method: "thread/operatorRequests/changed", params: { reason, ...thread } } });
    if (reason === "requests") this.nativePendingRequests.changed(peer, thread);
  }

  private receiveNativeOwnerEvent(peer: string, event: OwnerEvent) {
    const target = { scope: "remote", instanceId: peer } as const;
    switch (event.interest) {
      case "shutdown":
        this.shutdown.receiveNative(peer, event.sentAt, event.notice);
        return;
      case "identity":
        if (!isAppStateInitialized() || this.isPeerLocallyRevoked(peer) || this.peerRole(peer) === "contained"
          || this.router?.getConnection(peer)?.wireVersion !== 3) return;
        this.shortNames.apply(event.entries, peer);
        this.mergeIconAssignments(event.assignments, peer);
        return;
      case "todo_feed":
        this.notifyRemoteBackendEventListeners({
          backend: event.delta?.backend ?? "codex", federationTarget: target,
          notification: event.delta ? { method: "thread/todos/delta", params: event.delta }
            : { method: "federation/eventStream/changed", params: { instanceId: peer, epoch: randomUUID() } },
        });
        return;
      case "scheduled_actions":
        this.publishReceivedBackendEvent({ backend: "codex", federationTarget: target,
          notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/scheduledAction/updated" } } });
        return;
      case "agent_notifications":
        this.publishReceivedBackendEvent({ backend: "codex", federationTarget: target,
          notification: { method: "agentNotifications/updated", params: {} } });
        return;
      case "setup_proposals":
        this.publishReceivedBackendEvent({ backend: "codex", federationTarget: target,
          notification: { method: "setupProposals/updated", params: {} } });
        return;
      case "thread_dependencies": {
        const invalidation: AgentEvent = {
          backend: "codex",
          federationTarget: target,
          notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/dependencies/updated" } },
        };
        this.remoteThreadSummaryCache?.invalidate(peer, invalidation);
        this.publishReceivedBackendEvent(invalidation);
        return;
      }
      case "thread_list": {
        // The snapshot that opens the watch lists nothing, because rows that
        // changed before it were not announced.
        const notices = (event.changes ?? []).map(change => threadListNotice(peer, change));
        if (event.partial || !notices.length || notices.includes(undefined)) notices.unshift(threadListRefreshNotice(peer));
        for (const notice of notices) {
          // The owner sends one marker to every viewer. This viewer may follow
          // only some threads.
          if (!notice || !this.wantsRemoteEvent(peer, "navigation", notice)) continue;
          if (notice.notification.method === "navigation/invalidated") this.remoteThreadSummaryCache?.invalidate(peer, notice);
          this.publishReceivedBackendEvent(notice);
        }
        return;
      }
      case "sub_agent_activity":
        for (const thread of event.threads ?? []) {
          const notice = subAgentActivityNotice(peer, thread);
          if (notice && this.wantsRemoteEvent(peer, "navigation", notice)) this.publishReceivedBackendEvent(notice);
        }
        return;
      case "directory_set":
        this.moveDirectorySetWatch(peer);
        return;
      case "star_map":
        if (event.intake) {
          this.publishReceivedBackendEvent({ backend: "codex", federationTarget: target,
            notification: { method: "starMap/intake/status", params: event.intake } });
        }
        if (event.entries?.length && isAppStateInitialized()) {
          void this.mergeRemoteStarMapEntries(event.entries).catch((error: unknown) => {
            log.warn("star map arrangement merge failed", { error: error instanceof Error ? error.message : String(error) });
          });
        }
        return;
    }
  }

  private sendDesiredEventSubscription(
    sourceInstanceId: FederationInstanceId,
    subscription: DesiredEventSubscription,
  ): void {
    if (!this.canOriginateNotification(FEDERATION_EVENT_SUBSCRIPTION_METHOD)) return;
    if (sourceInstanceId === this.ensureLocalInstanceId()) return;
    this.nativePendingRequests.followedChanged(sourceInstanceId);
    this.sentNavigationSubscriptions.delete(sourceInstanceId);
    // A native watch stays open while other demand for this owner changes.
    if (!this.nativeWatches.get(sourceInstanceId)?.get("directory_set")?.acknowledged) this.unacknowledgeDirectorySetWatch(sourceInstanceId);
    if (subscription.eventClasses.size && this.awaitingAdvertisedRoute(sourceInstanceId)) return;
    const supportsSelection = this.remotePeerSupportsThreadSelection(sourceInstanceId);
    const eventClassSelections = eventClassSelectionsForWire(subscription, supportsSelection);
    const subscriptionId = randomUUID();
    if (subscription.eventClasses.has("transcript")) {
      this.desiredEventStreams.set(sourceInstanceId, {
        id: subscriptionId,
        fullNavigation: subscription.eventClasses.has("navigation")
          && selectionForEventClass(subscription, "navigation").kind === "all",
      });
    } else {
      this.desiredEventStreams.delete(sourceInstanceId);
      this.receivedEventStreams.delete(sourceInstanceId);
    }
    let native: DesktopNativeClient | undefined;
    try {
      native = this.application?.client(sourceInstanceId);
    } catch (error) {
      if (error instanceof CommandError) {
        this.clearNativeWatches(sourceInstanceId);
        return;
      }
      throw error;
    }
    if (native) {
      if (native.sessionSignal?.aborted) {
        this.clearNativeWatches(sourceInstanceId);
        return;
      }
      const nativeInterests = new Set<string>(subscription.eventClasses);
      if (
        !nativeInterests.has("todo_feed")
        && subscription.eventClasses.has("transcript")
        && this.remotePeerAllowsNativeTodoWatch(sourceInstanceId)
      ) {
        nativeInterests.add("todo_feed");
      }
      this.syncNativeWatches(sourceInstanceId, nativeInterests, false, native);
      this.nativeEventSubscriptions.sync(sourceInstanceId, native, {
        eventClasses: subscription.eventClasses,
        threadSelection: selectionForEventClass(subscription, "transcript"),
      });
      return;
    }
    try {
      this.sendEnvelopeToTarget(sourceInstanceId, {
        id: `federation-subscription:${randomUUID()}`,
        kind: "notification",
        method: FEDERATION_EVENT_SUBSCRIPTION_METHOD,
        params: {
          eventClasses: [...subscription.eventClasses],
          ...(subscription.eventClasses.has("transcript")
            ? { eventStream: { protocol: 1, subscriptionId, fileChangeDeltaParts: true, planStepChanges: true } } : {}),
          ...(eventClassSelections ? { eventClassSelections } : {}),
          ...(subscription.eventClasses.has("star_map") ? {
            starMapBootstrap: this.arrangementBootstrapCursors.get(sourceInstanceId) ?? { protocol: 1 },
          } : {}),
          ...(supportsSelection
            ? { threadSelection: subscription.threadSelection }
            : {}),
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: this.ensureLocalInstanceId(),
        targetInstanceId: sourceInstanceId,
        createdAt: Date.now(),
      });
      if (subscription.eventClasses.has("navigation")) this.sentNavigationSubscriptions.add(sourceInstanceId);
    } catch {
      // Desired state survives disconnects and is replayed after reconnect.
    }
  }

  private subscriptionsForReplay(owners?: ReadonlySet<FederationInstanceId>): Map<FederationInstanceId, DesiredEventSubscription> {
    const previous = this.aggregateDesiredEventSubscriptions(owners);
    if (!this.remoteThreadSummaryCache?.reconcileMountedSubscriptions()) return previous;
    // setEventSubscriptions sends each changed aggregate synchronously.
    // Replay only the unchanged ones that still need the new connection.
    const next = this.aggregateDesiredEventSubscriptions(owners);
    for (const [id, subscription] of next) {
      if (!equalEventSubscriptions(previous.get(id), subscription)) next.delete(id);
    }
    return next;
  }

  private restoreSubscriptions(ids: string[]) {
    if (!ids.length) {
      this.remoteThreadSummaryCache?.reconcileMountedSubscriptions();
      return;
    }
    const changed = new Set(ids);
    for (const [key, pending] of this.pendingTerminalRecovery) {
      if (!changed.has(pending.peer)) continue;
      this.dropTerminalRecovery(key);
      if (this.remotePeerRoutes.get(pending.peer) === pending.via) this.restoreTerminal(pending.peer, pending.session);
    }
    const replay = this.subscriptionsForReplay(changed);
    for (const peerId of changed) {
      this.application?.recoverPeerTerminals?.(peerId);
      this.application?.resumeContactQueues?.(peerId, true);
      const subscription = replay.get(peerId);
      if (subscription) this.sendDesiredEventSubscription(peerId, subscription);
    }
    for (const subscription of this.relayedEventSubscriptions.values()) {
      if (!changed.has(subscription.sourceInstanceId)) continue;
      subscription.delivery?.close();
      subscription.delivery = undefined;
      this.sendRelayedEventSubscription(subscription, subscription);
    }
  }

  private syncDesiredEventSubscriptions(hop: string): void {
    for (const [sourceInstanceId, subscription] of this.subscriptionsForReplay()) {
      if ((this.router?.getConnection(sourceInstanceId) ? sourceInstanceId : this.nextHopPeerId(sourceInstanceId)) !== hop) continue;
      this.sendDesiredEventSubscription(sourceInstanceId, subscription);
    }
  }

  private applyEventSubscription(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (
      envelope.kind !== "notification"
      || envelope.method !== FEDERATION_EVENT_SUBSCRIPTION_METHOD
    ) {
      return false;
    }
    const subscriberInstanceId = envelope.sourceInstanceId;
    const sourceInstanceId = envelope.targetInstanceId;
    if (
      !isFederationInstanceId(subscriberInstanceId)
      || !sourceInstanceId
      || !isFederationInstanceId(sourceInstanceId)
    ) {
      return true;
    }
    const sourceConnection = this.router?.getConnection(sourcePeerId);
    const delegatedSubscriber = subscriberInstanceId !== sourcePeerId;
    const authenticatedSubscriptionRelay =
      delegatedSubscriber
      && (envelope.hopCount ?? 0) >= 1
      && (
        sourcePeerId === this.gatewayInstanceId
        || sourceConnection?.capabilities.includes("gateway_relay")
      );
    if (
      !sourceConnection?.capabilities.includes("event_subscriptions")
      || (delegatedSubscriber && !authenticatedSubscriptionRelay)
    ) {
      return true;
    }
    const notification =
      envelope as FederationEventSubscriptionNotification & typeof envelope;
    const requestedClasses = Array.isArray(notification.params?.eventClasses)
      ? notification.params.eventClasses.filter(isFederationEventClass)
      : [];
    const requestedThreadSelection = normalizeFederationThreadSelection(
      notification.params?.threadSelection,
    );
    const eventClassSelections = normalizeEventClassSelections(
      requestedClasses, notification.params?.eventClassSelections,
    );
    const starMapBootstrap = notification.params?.starMapBootstrap?.protocol === 1
      ? notification.params.starMapBootstrap : undefined;
    const eventStream = notification.params?.eventStream?.protocol === 1
      && typeof notification.params.eventStream.subscriptionId === "string"
      && notification.params.eventStream.subscriptionId.length <= 128
      ? notification.params.eventStream : undefined;

    if (sourceInstanceId !== this.ensureLocalInstanceId()) {
      const allowedClasses = requestedClasses.filter((eventClass) =>
        eventClassAllowedByCapabilities(
          eventClass,
          sourceConnection.capabilities,
        )
      );
      const key = eventSubscriptionKey({
        sourceInstanceId,
        subscriberInstanceId,
      });
      const relayedSubscription: RelayedEventSubscription = {
        eventStream,
        eventClassSelections,
        starMapBootstrap,
        eventClasses: new Set(allowedClasses),
        sourceInstanceId,
        subscriberInstanceId,
        threadSelection: requestedThreadSelection,
        viaPeerId: sourcePeerId,
      };
      const previous = this.relayedEventSubscriptions.get(key);
      if (previous?.viaPeerId === sourcePeerId && !previous.eventStream && !eventStream
        && previous.eventClasses.has("transcript") && relayedSubscription.eventClasses.has("transcript")
        && equalFederationThreadSelections(selectionForEventClass(previous, "transcript"),
          selectionForEventClass(relayedSubscription, "transcript"))) {
        relayedSubscription.delivery = previous.delivery;
      } else previous?.delivery?.close();
      if (allowedClasses.length > 0) {
        this.relayedEventSubscriptions.set(key, relayedSubscription);
      } else {
        this.relayedEventSubscriptions.delete(key);
      }
      this.sendRelayedEventSubscription(
        relayedSubscription,
        relayedSubscription,
      );
      return true;
    }

    const previous = this.incomingEventSubscriptions.get(subscriberInstanceId);
    const allowedClasses = subscriberInstanceId === sourcePeerId
      ? requestedClasses.filter((eventClass) =>
          eventClassAllowedByCapabilities(
            eventClass,
            sourceConnection.capabilities,
          )
        )
      : requestedClasses;
    const retainsStarMap = allowedClasses.includes("star_map")
      && previous?.eventClasses.has("star_map")
      && previous.viaPeerId === sourcePeerId;
    const nextSelection = { eventClasses: new Set(allowedClasses), eventClassSelections, threadSelection: requestedThreadSelection };
    const sameDetailInterests = previous && (["transcript", "pending_requests"] as const).every((eventClass) =>
      previous.eventClasses.has(eventClass) === allowedClasses.includes(eventClass)
      && equalFederationThreadSelections(selectionForEventClass(previous, eventClass), selectionForEventClass(nextSelection, eventClass)));
    // A sidebar/navigation-only change must not invalidate continuously
    // subscribed transcripts. An identical subscription replay still starts a
    // fresh epoch: that is the recovery handshake after a gap or reconnect.
    const sidebarInterestsChanged = previous && (!equalEventClassSets(previous.eventClasses, nextSelection.eventClasses)
      || allowedClasses.some((eventClass) => !equalFederationThreadSelections(
        selectionForEventClass(previous, eventClass), selectionForEventClass(nextSelection, eventClass))));
    const planStepChanges = eventStream?.planStepChanges === true;
    const retainedStream = eventStream && previous?.viaPeerId === sourcePeerId && previous.planStepChanges === planStepChanges
      && sameDetailInterests && sidebarInterestsChanged
      ? previous.stream : undefined;
    const oldTranscript = previous?.eventClasses.has("transcript") ? selectionForEventClass(previous, "transcript") : undefined;
    const nextTranscript = nextSelection.eventClasses.has("transcript") ? selectionForEventClass(nextSelection, "transcript") : undefined;
    // An unsequenced subscriber has no gap recovery. Its queued frames still
    // belong to it when only non-transcript interests change on the same link.
    const continuous = !!retainedStream || (!eventStream && previous?.viaPeerId === sourcePeerId
      && !previous.stream && !!oldTranscript && equalFederationThreadSelections(oldTranscript, nextTranscript));
    // Finish affected frames under their original recipients and epoch, including
    // pre-subscription bytes buffered for a different viewer of a newly selected thread.
    if (!continuous && (oldTranscript?.kind === "all" || nextTranscript?.kind === "all")) {
      this.ownerText?.flush();
      this.localEventStream.flush();
    } else if (!continuous) {
      this.flushTranscriptSelection(oldTranscript);
      this.flushTranscriptSelection(nextTranscript);
    }
    if (!continuous) previous?.delivery?.close();
    if (oldTranscript) this.transcriptSubscribers.update(subscriberInstanceId, oldTranscript, false);
    if (nextTranscript) this.transcriptSubscribers.update(subscriberInstanceId, nextTranscript, true);
    this.updateSubscriberRoute(subscriberInstanceId, previous?.viaPeerId, allowedClasses.length ? sourcePeerId : undefined);
    if (allowedClasses.length > 0) {
      this.incomingEventSubscriptions.set(subscriberInstanceId, {
        delivery: continuous ? previous?.delivery : undefined,
        fileChangeDeltaParts: eventStream?.fileChangeDeltaParts === true,
        planStepChanges,
        ...(eventStream && allowedClasses.includes("transcript") ? {
          stream: retainedStream ?? { epoch: randomUUID(), sequence: 0, accounting: new FederationAccountingStream() },
        } : {}),
        ...(allowedClasses.includes("star_map") ? {
          starMapBootstrapToken: retainsStarMap ? previous?.starMapBootstrapToken : {},
        } : {}),
        eventClasses: new Set(allowedClasses),
        eventClassSelections,
        threadSelection: requestedThreadSelection,
        viaPeerId: sourcePeerId,
      });
    } else {
      this.incomingEventSubscriptions.delete(subscriberInstanceId);
    }
    const stream = this.incomingEventSubscriptions.get(subscriberInstanceId)?.stream;
    if (stream && eventStream) {
      // A different transcript interest starts a fresh epoch. Name the last
      // frame of the old epoch only when the navigation subscription was
      // continuous. The viewer must also prove it received through that frame.
      const previousNavigationCursor = previous?.stream && previous.viaPeerId === sourcePeerId
        && previous.eventClasses.has("navigation") && nextSelection.eventClasses.has("navigation")
        && federationThreadSelectionIncludes(selectionForEventClass(previous, "navigation"), selectionForEventClass(nextSelection, "navigation"))
        ? { epoch: previous.stream.epoch, sequence: previous.stream.sequence } : undefined;
      this.router?.sendToPeer(sourcePeerId, {
        id: `federation-stream:${randomUUID()}`,
        kind: "notification",
        method: FEDERATION_EVENT_STREAM_METHOD,
        params: { subscriptionId: eventStream.subscriptionId, epoch: stream.epoch,
          ...(previousNavigationCursor ? { previousNavigationCursor } : {}) },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: this.ensureLocalInstanceId(),
        targetInstanceId: subscriberInstanceId,
        createdAt: Date.now(),
      });
    }
    if (
      allowedClasses.includes("star_map")
      && !retainsStarMap
    ) {
      this.sendStarMapArrangementSnapshot(subscriberInstanceId, starMapBootstrap);
    }
    if (!!previous?.eventClasses.has("directory_set") !== nextSelection.eventClasses.has("directory_set")) {
      this.syncDirectorySetWatchers();
    }
    const subscription = this.incomingEventSubscriptions.get(subscriberInstanceId);
    if (subscription?.eventClasses.has("directory_set")) {
      // Every subscription that carries the class, a replay included, is
      // acknowledged after any stream acknowledgement. The viewer trusts
      // nothing it read before this arrives: a relay that does not know the
      // class drops it, and the watch then never goes live.
      this.sendBackendEventToSubscriber(subscriberInstanceId, subscription, {
        backend: "codex",
        notification: {
          method: NAVIGATION_DIRECTORY_SET_CHANGED_METHOD,
          params: { reason: "subscribed" },
        },
      });
    }
    if (subscription?.eventClasses.has("todo_feed")) {
      // Every relay on the path kept the class, so every one of them relays
      // `thread/todos/delta`. Acknowledge each subscription that carries it.
      this.sendBackendEventToSubscriber(subscriberInstanceId, subscription, {
        backend: "codex",
        notification: {
          method: THREAD_TODO_FEED_ACKNOWLEDGED_METHOD,
          params: { reason: "subscribed" },
        },
      });
    }
    return true;
  }

  private relaySubscribedBackendEvent(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
    eventClass: FederationEventClass,
  ): boolean {
    const subscriberInstanceId = envelope.targetInstanceId;
    if (!subscriberInstanceId) return false;
    const subscription = this.relayedEventSubscriptions.get(
      eventSubscriptionKey({
        sourceInstanceId: envelope.sourceInstanceId,
        subscriberInstanceId,
      }),
    );
    if (!subscription?.eventClasses.has(eventClass)) return false;
    if (!this.router?.sameWireVersion(sourcePeerId, subscription.viaPeerId)) return false;
    if (envelope.kind === "notification"
      && envelope.method === FEDERATION_BACKEND_EVENT_METHOD
      && eventClass !== "star_map") {
      const event = (envelope as FederationBackendEventNotification & typeof envelope).params;
      if (event.notification.method === "thread/todos/delta"
        && !this.router?.getConnection(subscription.viaPeerId)?.capabilities.includes("thread_detail")) return false;
      if (!eventMatchesThreadSelection(event as AgentEvent, eventClass,
        selectionForEventClass(subscription, eventClass))) return false;
    }
    if (
      envelope.sourceInstanceId !== sourcePeerId
      && !this.router?.authenticatesOrigin(envelope, sourcePeerId)
    ) {
      return false;
    }
    const hopCount = envelope.hopCount ?? 0;
    if (
      hopCount >= FEDERATION_EVENT_RELAY_MAX_HOPS
      || subscription.viaPeerId === sourcePeerId
    ) {
      return false;
    }
    const forwarded = { ...envelope, hopCount: hopCount + 1 };
    if (eventClass === "transcript" && envelope.kind === "notification" && envelope.method === FEDERATION_BACKEND_EVENT_METHOD) {
      const connection = this.router.getConnection(subscription.viaPeerId);
      if (!connection) return false;
      const delivery = subscription.delivery ??= new TranscriptDelivery(connection);
      delivery.send(forwarded, !!subscription.eventStream, () =>
        this.router?.getConnection(subscription.viaPeerId) === connection
        && eventClassAllowedByCapabilities(eventClass, connection.capabilities));
      return true;
    }
    return this.router.sendToPeer(subscription.viaPeerId, forwarded);
  }

  private flushTranscriptSelection(selection?: FederationThreadSelection): void {
    if (selection?.kind === "all") {
      this.ownerText?.flush();
      this.localEventStream.flush();
    }
    else if (selection) {
      for (const { backend, threadId } of selection.threads) {
        this.ownerText?.flushLocalThread(backend, threadId);
        this.localEventStream.flushLocalThread(backend, threadId);
      }
    }
  }

  private updateSubscriberRoute(id: FederationInstanceId, previous?: FederationInstanceId, next?: FederationInstanceId): void {
    if (previous === next) return;
    if (previous && previous !== id) {
      const group = this.subscribersViaRelay.get(previous);
      group?.delete(id);
      if (!group?.size) this.subscribersViaRelay.delete(previous);
    }
    if (next && next !== id) {
      const group = this.subscribersViaRelay.get(next);
      if (group) group.add(id);
      else this.subscribersViaRelay.set(next, new Set([id]));
    }
  }

  private *subscribersForRoute(peerId: FederationInstanceId): IterableIterator<FederationInstanceId> {
    if (this.incomingEventSubscriptions.has(peerId)) yield peerId;
    const relayed = this.subscribersViaRelay.get(peerId);
    if (relayed) yield* relayed;
  }

  private flushSubscriptionsForRoute(peerId: FederationInstanceId): void {
    for (const id of this.subscribersForRoute(peerId)) {
      const sub = this.incomingEventSubscriptions.get(id)!;
      if (sub.eventClasses.has("transcript")) this.flushTranscriptSelection(selectionForEventClass(sub, "transcript"));
      sub.delivery?.close();
      sub.delivery = undefined;
    }
  }

  private removeEventSubscriptionsForPeer(peerId: FederationInstanceId): void {
    let removedDirectoryWatcher = false;
    for (const id of this.subscribersForRoute(peerId)) {
      const subscription = this.incomingEventSubscriptions.get(id)!;
      if (subscription.eventClasses.has("transcript")) {
        const selection = selectionForEventClass(subscription, "transcript");
        this.flushTranscriptSelection(selection);
        this.transcriptSubscribers.update(id, selection, false);
      }
      subscription.delivery?.close();
      this.updateSubscriberRoute(id, subscription.viaPeerId);
      removedDirectoryWatcher ||= subscription.eventClasses.has("directory_set");
      this.incomingEventSubscriptions.delete(id);
    }
    if (removedDirectoryWatcher) this.syncDirectorySetWatchers();
    for (const [key, subscription] of this.relayedEventSubscriptions) {
      if (subscription.subscriberInstanceId === peerId) {
        this.sendRelayedEventSubscription(subscription, {
          eventClasses: new Set(),
          threadSelection: { kind: "threads", threads: [] },
        });
        subscription.delivery?.close();
        this.relayedEventSubscriptions.delete(key);
        continue;
      }
      if (subscription.viaPeerId === peerId) {
        this.sendRelayedEventSubscription(subscription, {
          eventClasses: new Set(),
          threadSelection: { kind: "threads", threads: [] },
        });
        subscription.delivery?.close();
        this.relayedEventSubscriptions.delete(key);
      }
    }
  }

  private sendRelayedEventSubscription(
    subscription: RelayedEventSubscription,
    desired: DesiredEventSubscription,
  ): void {
    const target = subscription.sourceInstanceId;
    if (desired.eventClasses.size && this.awaitingAdvertisedRoute(target)) return;
    const hop = this.router?.getConnection(target) ? target : this.nextHopPeerId(target);
    if (!hop || !this.router?.sameWireVersion(subscription.viaPeerId, hop)) return;
    const supportsSelection = this.remotePeerSupportsThreadSelection(subscription.sourceInstanceId);
    const eventClassSelections = eventClassSelectionsForWire(desired, supportsSelection);
    try {
      this.sendEnvelopeToTarget(subscription.sourceInstanceId, {
        id: `federation-subscription-relay:${randomUUID()}`,
        kind: "notification",
        method: FEDERATION_EVENT_SUBSCRIPTION_METHOD,
        params: {
          eventClasses: [...desired.eventClasses],
          ...(desired.eventClasses.has("transcript") && subscription.eventStream
            ? { eventStream: subscription.eventStream } : {}),
          ...(eventClassSelections ? { eventClassSelections } : {}),
          ...(desired.eventClasses.has("star_map") && subscription.starMapBootstrap
            ? { starMapBootstrap: subscription.starMapBootstrap } : {}),
          ...(supportsSelection
            ? { threadSelection: desired.threadSelection }
            : {}),
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: subscription.subscriberInstanceId,
        targetInstanceId: subscription.sourceInstanceId,
        hopCount: 1,
        createdAt: Date.now(),
      });
    } catch {
      // A disconnected source already cleared subscriptions via its route.
    }
  }

  private replayRelayedEventSubscriptions(
    hop: FederationInstanceId | undefined = this.gatewayInstanceId,
  ): void {
    for (const subscription of this.relayedEventSubscriptions.values()) {
      const id = subscription.sourceInstanceId;
      if ((this.router?.getConnection(id) ? id : this.nextHopPeerId(id)) === hop) {
        this.sendRelayedEventSubscription(
          subscription,
          subscription,
        );
      }
    }
  }

  private peerDisplayIdentity(
    instanceId: FederationInstanceId,
  ): { label?: string; profileName?: string } | undefined {
    try {
      const peer = this.navigationPeer(instanceId);
      if (peer) return { label: peer.label, profileName: peer.profileName };
    } catch {
      // Unit harnesses without initialized state may publish synthetic statuses.
    }
    const advertised = this.remotePeerDirectory.get(instanceId);
    return advertised ? { label: advertised.label, profileName: advertised.profileName } : undefined;
  }

  private publishPeerStatus(
    instanceId: FederationInstanceId,
    status: FederationConnectionState,
    unavailableReason?: string,
    options?: { deferLabelNotification?: boolean },
  ): boolean {
    // A reconnect or directory replacement can rename an already connected peer.
    if (this.connectedDefaultLabels) this.updateConnectedDefaultLabel(instanceId, this.navigationPeer(instanceId));
    if (status !== "connected") {
      this.clearNativeWatches(instanceId);
      this.services?.disconnect(instanceId);
      this.serviceForwarder.disconnectPeer(instanceId);
      this.rpcByPeer.get(instanceId)?.rejectAll(new FederationPeerUnavailableError(instanceId, unavailableReason));
      this.forgetPeerRpc(instanceId);
      void this.filePushReceiver?.disconnect(instanceId).catch((error) => log.warn("Unable to suspend incoming blobs", { error }));
    }
    const identity = this.peerDisplayIdentity(instanceId);
    const label = identity?.label;
    const profileName = identity?.profileName;
    const previous = this.publishedPeerStatuses.get(instanceId);
    if (
      previous?.status === status
      && previous.unavailableReason === unavailableReason
    ) {
      if (previous.label === label && previous.profileName === profileName) {
        return false;
      }
      this.publishedPeerStatuses.set(instanceId, { status, unavailableReason, label, profileName });
      if (!options?.deferLabelNotification) {
        this.publishPeerLabelsChanged();
      }
      return true;
    }
    this.publishedPeerStatuses.set(instanceId, { status, unavailableReason, label, profileName });
    this.unacknowledgeDirectorySetWatch(instanceId);
    // Only a lost connection voids the To-do feed proof. A gateway replays
    // relayed subscriptions before it announces the owner as connected, so
    // the owner's acknowledgement can arrive before that transition.
    const todoFeedWatch = this.todoFeedWatches.get(instanceId);
    if (todoFeedWatch && status !== "connected") delete todoFeedWatch.route;
    // A connection transition changes whether cached remote rows are live.
    // Drop both the snapshot and any remembered refresh failure before the
    // renderer refreshes. Otherwise a fetch that races the disconnect can
    // leave a still-fresh cache marked degraded, and the reconnect refresh
    // has no reason to retry it until another navigation event arrives.
    this.remoteThreadSummaryCache?.invalidate(instanceId);

    invalidatePeerActiveDependencies(this, instanceId);

    if (status === "connected") {
      // Hooked to the status TRANSITION (this method already de-dupes
      // repeats) rather than to a specific enrollment call site, so every
      // way a peer can come back — invite redemption, gateway re-pairing,
      // a relayed peer reappearing — restores its pins through one path.
      void this.restoreRemoteThreadPins(instanceId);
    }
    for (const listener of this.peerStatusListeners) {
      try {
        listener(instanceId, status);
      } catch (error) {
        log.warn("federation peer status listener failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.publishAgentEvent?.({
      backend: "codex",
      federationTarget: {
        scope: "remote",
        instanceId,
      },
      notification: {
        method: "federation/peerStatus/changed",
        params: {
          instanceId,
          status,
          ...(unavailableReason ? { unavailableReason } : {}),
        },
      },
    });
    return false;
  }

  private subscribeLocalBackendEvents(registry = getDesktopBackendRegistry()): void {
    this.unsubscribeLocalBackendEvents?.();
    const { transcripts, directory } = ownerCapabilities(registry);
    this.directory = directory;
    this.ownerText = transcripts.stream;
    const off = transcripts.subscribe(
      LegacyV2Engine.transcript(this.transcriptSubscribers, (event, flushed) => this.forwardLocalBackendEvent(event, flushed)));
    this.unsubscribeLocalBackendEvents = () => {
      off();
      this.ownerText = undefined;
    };
  }

  private forwardLocalBackendEvent(event: AgentEvent, ownerFlushed = false): void {
    if (!this.router || !this.incomingEventSubscriptions.size) return;
    if (isStreamingDeltaMethod(event.notification.method) && !this.transcriptSubscribers.wantsDelta(event)) return;
    this.localEventStream.push(event, true, ownerFlushed);
  }

  private broadcastLocalBackendEvent(
    event: AgentEvent,
    matchesPullRequest?: (threads: readonly { backend: AppServerBackendKind; threadId: string }[]) => boolean,
  ): void {
    if (!this.router
      || event.federationLocalOnly
      || event.notification.method === "thread/start/pending"
      || event.notification.method.startsWith("thread/goal/")
      || event.notification.method.startsWith("factory/")) return;
    if (event.backend === "acp:antigravity" && event.notification.method === "backend/providerStatus/updated") {
      // Sparse gateways classify by wire method before relaying a sequenced frame.
      // Even gateways that predate ACP catalog events forward this navigation marker.
      event = { ...event, notification: {
        method: "navigation/invalidated", params: { sourceMethod: event.notification.method },
      } };
    }
    const invalidation = navigationInvalidationForLocalEvent(event);
    if (invalidation) {
      let prMatcher: ((threads: readonly { backend: AppServerBackendKind; threadId: string }[]) => boolean) | undefined;
      if (event.notification.method === "pullRequest/status/updated") {
        const prKey = typeof (event.notification.params as { prKey?: unknown } | undefined)?.prKey === "string"
          ? (event.notification.params as { prKey: string }).prKey.trim()
          : "";
        const prKeys = [
          ...(prKey ? [prKey] : []),
          ...(event.navigationPullRequestKeyAliases ?? []).filter((alias): alias is string => typeof alias === "string" && alias.trim().length > 0),
        ];
        if (prKeys.length > 0) {
          prMatcher = (threads) => subscribedThreadsMayReferencePullRequest({ threads, prKeys });
        }
      }
      this.broadcastLocalBackendEvent(invalidation, prMatcher);
    }
    const ownerInstanceId = this.ensureLocalInstanceId();
    const eventClass = federationEventClassForMethod(event.notification.method);
    let federatedEvent: AgentEvent | undefined;

    const streaming = isStreamingDeltaMethod(event.notification.method);
    const recipients = streaming ? this.transcriptSubscribers.forDelta(event) : this.incomingEventSubscriptions.keys();
    for (const subscriberInstanceId of recipients) {
      const subscription = this.incomingEventSubscriptions.get(subscriberInstanceId);
      if (!subscription) continue;
      if (!subscription.eventClasses.has(eventClass)) continue;
      if (streaming) {
        const via = this.router.getConnection(subscription.viaPeerId);
        if (!via?.capabilities.includes("event_subscriptions")
          || (subscription.viaPeerId === subscriberInstanceId
            ? !eventClassAllowedByCapabilities(eventClass, via.capabilities)
            : subscription.viaPeerId !== this.gatewayInstanceId && !via.capabilities.includes("gateway_relay"))) continue;
      }
      // Deltas go only to a viewer that follows them: a capable one on a
      // direct connection, or one whose `todo_feed` subscription reached us.
      // A gateway that predates them would not relay them as navigation
      // events, and an older viewer reads To-dos through markers.
      if (event.notification.method === "thread/todos/delta"
        && !this.router?.getConnection(subscription.viaPeerId)?.capabilities.includes("thread_detail")) continue;
      if (event.notification.method === "thread/todos/delta"
        && !subscription.eventClasses.has("todo_feed")
        && !this.directPeerAdvertises(subscriberInstanceId, subscription.viaPeerId, "thread_todo_feed")) continue;
      if (
        !streaming && eventClass !== "star_map"
        && !eventMatchesThreadSelection(
          event,
          eventClass,
          selectionForEventClass(subscription, eventClass),
          matchesPullRequest,
        )
      ) {
        continue;
      }
      federatedEvent ??= projectLocalEventForFederation(event, ownerInstanceId);
      if (federatedEvent.notification.method === "item/fileChange/outputDelta" && !subscription.fileChangeDeltaParts) {
        deliverFileChangeDeltaParts(federatedEvent, (part) => this.sendBackendEventToSubscriber(subscriberInstanceId, subscription, part));
      } else {
        this.sendBackendEventToSubscriber(subscriberInstanceId, subscription, federatedEvent);
      }
    }
  }

  private sendBackendEventToSubscriber(
    subscriberInstanceId: FederationInstanceId,
    subscription: IncomingEventSubscription,
    event: AgentEvent,
  ): void {
    try {
      const payload = subscription.stream
        ? subscription.stream.accounting.encode(event, {
            epoch: subscription.stream.epoch,
            sequence: ++subscription.stream.sequence,
          }, subscription.planStepChanges)
        : unsequencedFederationEventPayload(event);
      const id = `federation-event:${randomUUID()}`;
      const owner = this.ensureLocalInstanceId();
      if (this.incomingEventSubscriptions.get(subscriberInstanceId) !== subscription) return;
      const envelope: FederationProtocolEnvelope = {
        id,
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        params: isStreamingDeltaMethod(event.notification.method) ? { ...payload, ownerFlushed: true } : payload,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: owner,
        targetInstanceId: subscriberInstanceId,
        createdAt: Date.now(),
      };
      if (federationEventClassForMethod(event.notification.method) === "transcript") {
        const via = subscription.viaPeerId;
        const connection = this.router?.getConnection(via);
        if (!connection) return;
        const delivery = subscription.delivery ??= new TranscriptDelivery(connection);
        delivery.send(envelope, !!subscription.stream, () =>
          this.router?.getConnection(via) === connection
          && this.incomingEventSubscriptions.get(subscriberInstanceId)?.delivery === delivery
          && connection.capabilities.includes("event_subscriptions")
          && (via === subscriberInstanceId ? connection.capabilities.includes("thread_detail")
            : via === this.gatewayInstanceId || connection.capabilities.includes("gateway_relay")));
      } else {
        this.sendEnvelopeToEventSubscriber(subscriberInstanceId, envelope);
      }
      listingDiagnostics.recordLaunchDelivery("send", event, owner, subscriberInstanceId, id);
    } catch {
      // Connection teardown clears the subscription. A route that vanished
      // between iteration and send simply misses this live notification.
    }
  }

  /** Viewers watching this owner's directory set keep its announcer running. */
  private syncDirectorySetWatchers(): void {
    getNavigationDirectorySetAnnouncer().setWatched([...this.incomingEventSubscriptions.values()]
      .some((subscription) => subscription.eventClasses.has("directory_set")));
  }

  private publishRemoteBackendEvent(
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ): boolean {
    if (envelope.kind === "notification" && (envelope.method === FEDERATION_BACKEND_EVENT_METHOD
      || envelope.method === FEDERATION_EVENT_STREAM_METHOD)) {
      const owner = envelope.sourceInstanceId;
      const current = this.router?.getConnection(owner) ? owner : this.remotePeerRoutes.get(owner);
      if (current && current !== sourcePeerId) return true;
    }
    if (envelope.kind === "notification" && envelope.method === FEDERATION_EVENT_STREAM_METHOD) {
      if (envelope.targetInstanceId && envelope.targetInstanceId !== this.ensureLocalInstanceId()) {
        this.relaySubscribedBackendEvent(envelope, sourcePeerId, "transcript");
        return true;
      }
      if (envelope.targetInstanceId !== this.ensureLocalInstanceId()
        || (envelope.sourceInstanceId !== sourcePeerId && !this.authenticatesRelayedEnvelope(envelope, sourcePeerId))) return true;
      const params = envelope.params as { subscriptionId?: string; epoch?: string; previousNavigationCursor?: FederationEventStreamCursor };
      const desired = this.desiredEventStreams.get(envelope.sourceInstanceId);
      if (!params || typeof params.epoch !== "string" || params.epoch.length > 128
        || !desired || desired.id !== params.subscriptionId) return true;
      const previous = this.receivedEventStreams.get(envelope.sourceInstanceId);
      if (previous?.epoch === params.epoch) return true;
      if (previous) countHistory("viewer.legacyReset");
      const navigationContinuous = previous && previous.epoch === params.previousNavigationCursor?.epoch
        && previous.sequence === params.previousNavigationCursor.sequence;
      this.receivedEventStreams.set(envelope.sourceInstanceId, {
        epoch: params.epoch, sequence: 0, accounting: new FederationAccountingStream(),
      });
      // Recovery listeners may read synchronously, through either engine. Even a
      // continuous navigation cursor says nothing about transcript pages still
      // hydrating in another window.
      const rpc = this.rpcByPeer.get(envelope.sourceInstanceId);
      if (rpc) this.pendingReadsByRpc.get(rpc)?.clear();
      this.application?.retireReads(envelope.sourceInstanceId);
      // The acknowledgement is ordered before subsequent live events. Repair
      // an unproven navigation baseline even if the owner never emits again.
      if (!navigationContinuous) this.remoteThreadSummaryCache?.invalidate(envelope.sourceInstanceId);
      this.publishReceivedBackendEvent({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: envelope.sourceInstanceId },
        notification: {
          method: "federation/eventStream/changed",
          params: { instanceId: envelope.sourceInstanceId, epoch: params.epoch,
            ...(navigationContinuous ? { navigationContinuous: true } : {}),
            ...(navigationContinuous && desired.fullNavigation ? { fullNavigationContinuous: true } : {}) },
        },
      });
      return true;
    }
    if (
      envelope.kind !== "notification" ||
      envelope.method !== FEDERATION_BACKEND_EVENT_METHOD
    ) {
      return false;
    }

    const notification = envelope as FederationBackendEventNotification & typeof envelope;
    const eventClass = federationEventClassForMethod(
      notification.params.notification.method,
    );
    const targetInstanceId = envelope.targetInstanceId;
    if (
      targetInstanceId
      && targetInstanceId !== this.ensureLocalInstanceId()
    ) {
      this.relaySubscribedBackendEvent(envelope, sourcePeerId, eventClass);
      return true;
    }
    const sourceInstanceId = envelope.sourceInstanceId || sourcePeerId;
    if (
      !targetInstanceId
      || !this.wantsRemoteEvent(sourceInstanceId, eventClass)
    ) {
      return true;
    }
    if (
      sourceInstanceId !== sourcePeerId
      && !this.authenticatesRelayedEnvelope(envelope, sourcePeerId)
    ) {
      return true;
    }
    let decoded: AgentEvent = notification.params;
    if (notification.params.stream) {
      const stream = this.receivedEventStreams.get(sourceInstanceId);
      const cursor = notification.params.stream;
      if (!stream || stream.epoch !== cursor.epoch) return true;
      if (cursor.sequence <= stream.sequence) return true;
      const next = cursor.sequence === stream.sequence + 1
        ? stream.accounting.decode(notification.params) : undefined;
      if (!next) {
        // Drop dependent deltas until a fresh baseline is acknowledged. Do
        // not mistake a navigation timestamp for evidence of a stream gap.
        this.receivedEventStreams.delete(sourceInstanceId);
        const desired = this.aggregateDesiredEventSubscriptions().get(sourceInstanceId);
        if (desired) this.sendDesiredEventSubscription(sourceInstanceId, desired);
        return true;
      }
      stream.sequence = cursor.sequence;
      decoded = next;
    } else if (notification.params.planSplice !== undefined || notification.params.planRevision !== undefined) {
      return true;
    }
    const {
      rendererImageParts: rawRendererImageParts,
      ...federatedFields
    } = pickFederatedAgentEventFields(decoded);
    const rendererImageParts = sanitizeFederatedRendererImageParts(
      rawRendererImageParts,
      sourceInstanceId,
    );
    const sanitizedNotification = sanitizeFederatedNotificationImageContent(
      decoded.notification,
      sourceInstanceId,
    );
    const event: AgentEvent = {
      backend: decoded.backend,
      federationTarget: {
        scope: "remote",
        instanceId: sourceInstanceId,
      },
      notification: sanitizedNotification,
      ...federatedFields,
      ...(rendererImageParts !== undefined ? { rendererImageParts } : {}),
    };
    observeFederatedCompletedItemRendererImageParts(event);
    // Match retained demand directly; do not rebuild/sort the entire fleet's
    // aggregate selectors for every streamed item.
    if (!this.wantsRemoteEvent(sourceInstanceId, eventClass, event)) {
      return true;
    }
    if (event.notification.method === NAVIGATION_DIRECTORY_SET_CHANGED_METHOD) {
      // Both an acknowledgement and an announced change prove the owner holds
      // this viewer's watch; either one outdates every earlier read.
      const watch = this.directorySetWatches.get(sourceInstanceId);
      if (watch) {
        watch.generation = ++this.directorySetGeneration;
        watch.live = true;
      }
      return true;
    }
    if (event.notification.method === THREAD_TODO_FEED_ACKNOWLEDGED_METHOD) {
      const watch = this.todoFeedWatches.get(sourceInstanceId);
      if (watch) watch.route = sourcePeerId;
      // To-do views switch to the feed; windows have no use for it.
      this.notifyRemoteBackendEventListeners(event);
      return true;
    }
    if (event.backend === "acp:antigravity" && event.notification.method === "navigation/invalidated"
      && event.notification.params.sourceMethod === "backend/providerStatus/updated") {
      // Only the viewer interprets this marker. Refresh its backend catalog without
      // evicting the owner's thread lists.
      this.publishReceivedBackendEvent({ ...event, notification: {
        method: "backend/acpRuntimeCapabilities/updated", params: { backend: event.backend },
      } });
      return true;
    }
    listingDiagnostics.recordLaunchDelivery("receive", event, sourceInstanceId, sourcePeerId, envelope.id);
    // Subscribed pin snapshots stay fresh through owner events, not a TTL.
    // Every navigation invalidation can change membership, counts or row metadata;
    // transcript deltas still never trigger a collection fetch.
    if (event.notification.method === "navigation/invalidated"
      || (NAVIGATION_EVENT_METHODS.has(event.notification.method)
        && !((event.notification.method === "thread/subAgents/updated" || event.notification.method === "thread/started")
          && event.notification.params.navigationChanged === false))) {
      this.remoteThreadSummaryCache?.invalidate(sourceInstanceId, event);
    }
    const ownerFlushed = notification.params.ownerFlushed === true && isStreamingDeltaMethod(event.notification.method);
    this.publishReceivedBackendEvent(event.notification.method === "navigation/invalidated"
      ? listingDiagnostics.receiveReconciliation(event) : event, ownerFlushed);
    return true;
  }

  private publishReceivedBackendEvent(event: AgentEvent, ownerFlushed = false): void {
    if (event.federationTarget?.scope === "remote"
      && (event.notification.method === "thread/dependencies/updated"
        || (event.notification.method === "navigation/invalidated"
          && event.notification.params.sourceMethod === "thread/dependencies/updated")
        || (event.notification.method === "federation/eventStream/changed"
          && !event.notification.params.navigationContinuous))) {
      invalidatePeerActiveDependencies(this, event.federationTarget.instanceId);
    }
    this.publishAgentEvent?.(event, ownerFlushed);
    if (this.remoteBackendEventListeners.size) {
      deliverFileChangeDeltaParts(event, (part) => this.notifyRemoteBackendEventListeners(part));
    }
  }

  private notifyRemoteBackendEventListeners(event: AgentEvent): void {
    const reportFailure = (error: unknown) => log.warn("federation remote backend event listener failed", {
      error: error instanceof Error ? error.message : String(error),
      method: event.notification.method,
    });
    for (const listener of this.remoteBackendEventListeners) {
      try {
        const pending = listener(event);
        if (pending) void Promise.resolve(pending).catch(reportFailure);
      } catch (error) {
        reportFailure(error);
      }
    }
  }
}

let messagingPlatformStatusReader:
  | (() => MessagingPlatformStatus[] | Promise<MessagingPlatformStatus[]>)
  | undefined;

/**
 * Wire the local messaging runtime's platform statuses into the federation
 * backend so remote viewers can render this instance's MSG chip. Registered
 * by the owner composition root to keep the
 * federation runtime free of a messaging-runtime import cycle.
 */
export function setFederationMessagingPlatformStatusReader(
  reader:
    | (() => MessagingPlatformStatus[] | Promise<MessagingPlatformStatus[]>)
    | undefined,
): void {
  messagingPlatformStatusReader = reader;
}

let messagingBindingRevoker:
  | ((request: FederationRevokeThreadMessagingBindingRequestV1) => Promise<FederationRevokeThreadMessagingBindingResultV1>)
  | undefined;

/**
 * Wire the local messaging runtime's thread-scoped Unbind into the federation
 * backend so a peer's window can unbind this instance's conversations.
 * Registered by the owner composition root for the same cycle reason as the
 * status reader.
 */
export function setFederationMessagingBindingRevoker(
  revoker:
    | ((request: FederationRevokeThreadMessagingBindingRequestV1) => Promise<FederationRevokeThreadMessagingBindingResultV1>)
    | undefined,
): void {
  messagingBindingRevoker = revoker;
}

async function resolveFederatedWorktreeGitReadContext(request: {
  backend?: ListWorktreeUnpublishedCommitsRequest["backend"];
  threadId?: string;
  worktreePath: string;
}): Promise<{
  acceptedPushedCommitShas: string[];
  worktreePath: string;
}> {
  if (!request.backend || !request.threadId?.trim()) {
    throw new Error(
      "Federated unpublished commit reads require an owning thread identity.",
    );
  }
  const context = await getDesktopBackendRegistry()
    .resolveThreadWorktreeGitReadContext({
      backend: request.backend,
      threadId: request.threadId,
      worktreePath: request.worktreePath,
    });
  if (!context) {
    throw new Error(
      "Federated unpublished commit reads must target the owning thread's worktree.",
    );
  }
  return context;
}

/**
 * A cross-instance child is not legible on its owning instance unless the
 * remote parent is mounted beside it. Import that parent as part of accepting
 * the child creation request, or a link a viewer moves one of this instance's
 * threads into, then mirror the normal created-thread visibility rule when the
 * child's Unpinned section is collapsed.
 */
async function mountRemoteParentForLocalChild(
  request: Pick<MaterializeDirectoryLaunchpadRequest,
    "launchpad" | "parentThreadBackend" | "parentThreadId" | "parentThreadInstanceId">
    & { directoryKey?: string },
  response: Pick<MaterializeDirectoryLaunchpadResponse, "backend">,
): Promise<void> {
  const parentThreadId = request.parentThreadId?.trim();
  const parentInstanceId = request.parentThreadInstanceId?.trim();
  if (!parentThreadId || !parentInstanceId) {
    return;
  }
  const runtime = getDesktopFederationRuntime();
  const localInstanceId = (await runtime.health()).instanceId;
  if (!localInstanceId || parentInstanceId === localInstanceId) {
    return;
  }
  const parentBackend = request.parentThreadBackend ?? response.backend;
  const target = {
    scope: "remote" as const,
    instanceId: parentInstanceId,
  };
  const pool = getDesktopNavigationQueryPool();
  const deadlineAt = Date.now() + 10_000;
  const readPage = async (requestedQuery: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    const query = { ...requestedQuery, deadlineAt };
    const consumerId = `created-child-parent:${randomUUID()}`;
    try {
      // The pool is shared with windows, whose reads retain another owner's
      // page with its rows not yet filled in.
      return expandNavigationRemoteOwner(await pool.read({ consumerId, request: query, load: async ({ signal, deadlineAt }) => {
        signal.throwIfAborted();
        if (query.federationTarget && isRemoteFederationTarget(query.federationTarget)) {
          return await runtime.remoteNavigationQueryPage(query.federationTarget, query, { signal, deadlineAt });
        }
        return await getDesktopNavigationQueryStore().readPage({
          request: query, scopeKey: "renderer-local",
          pullRequests: navigationPullRequestProjection({ kind: query.query.kind, signal, backend: query.backend,
            explicitSettledDemand: isExplicitSettledPrRequest(query) }),
          loadIndex: async () => {
            const index = await loadLocalNavigationQueryIndex({ backend: query.backend, callerReason: "created-child-parent" });
            signal.throwIfAborted();
            return index;
          },
        });
      } }));
    } finally {
      pool.release(consumerId);
    }
  };
  const parentPage = await readPage({ protocol: 2, consumer: "remote-window", inventory: "owner",
    federationTarget: target, pageSize: 1,
    query: { kind: "exact", identities: [{ backend: parentBackend, threadId: parentThreadId, ownerInstanceId: parentInstanceId }],
      includeAncestry: false },
  });
  // An explicitly returned identity is usable while unrelated providers are
  // still discovering. Incomplete coverage only prevents inferring absence.
  if (parentPage.protocol !== 2 || !parentPage.complete
    || parentPage.unchanged || parentPage.nextCursor) {
    return;
  }
  const summary = parentPage.entries.find(({ row }) => row.ref.backend === parentBackend
    && row.ref.threadId === parentThreadId && row.ref.ownerInstanceId === parentInstanceId
    && row.source === parentBackend && row.id === parentThreadId)?.row;
  if (!summary || summary.archivedAt !== undefined || summary.settledAt !== undefined) return;
  const ref = buildFederatedThreadRef({
    backend: parentBackend,
    instanceId: parentInstanceId,
    threadId: parentThreadId,
  });
  const overlayStore = getDesktopOverlayStore();
  const instanceLabel =
    summary.federation?.instanceLabel ?? parentInstanceId;
  const existingPin = await overlayStore.hasRemoteThreadPin({ ref });
  if (existingPin) {
    // Snapshot refreshes must not replace viewer-owned rank or provenance.
    // In particular, creating another child cannot demote an explicit pin to
    // a companion or remove it from the viewer's Pins section.
    await overlayStore.updateRemoteThreadPinSnapshots([{
      ref,
      summary,
      instanceLabel,
    }]);
  } else {
    const updatedParentOrders: Array<{ backend: AppServerBackendKind; parentThreadId: string }> = [];
    await overlayStore.addRemoteThreadPin({
      ref,
      summary,
      instanceLabel,
      pinnedVia: "companion",
      localInstanceId,
      onLocalParentSubthreadOrderUpdated: (parent) => updatedParentOrders.push(parent),
    });
    for (const parent of updatedParentOrders) {
      await getDesktopBackendRegistry().publishLocalEvent({
        backend: parent.backend,
        notification: {
          method: "thread/subthreadOrder/updated",
          params: { parentThreadId: parent.parentThreadId },
        },
      });
    }
  }

  const launchpadDirectoryKey =
    request.launchpad?.directoryKey ?? request.directoryKey;
  const launchpadDirectoryPath = request.launchpad?.directoryPath?.trim();
  const normalizedLaunchpadDirectoryPath = launchpadDirectoryPath
    ? path.resolve(launchpadDirectoryPath)
    : undefined;
  // Query the owner with its supplied path. Resolving a POSIX-shaped path on
  // Windows adds a drive prefix and changes this exact directory-index filter.
  const directoryPage = launchpadDirectoryKey || normalizedLaunchpadDirectoryPath
    ? await readPage({ protocol: 2, consumer: "remote-window", inventory: "owner", pageSize: 2,
        query: { kind: "directory-index", keys: launchpadDirectoryKey ? [launchpadDirectoryKey] : [],
          paths: launchpadDirectoryPath ? [launchpadDirectoryPath] : [] } })
    : undefined;
  const directories = directoryPage?.protocol === 2
    && directoryPage.complete && !directoryPage.nextCursor && !directoryPage.unchanged ? directoryPage.directories ?? [] : [];
  const childDirectory = directories.find(
    (directory) => directory.key === launchpadDirectoryKey,
  ) ?? (
    normalizedLaunchpadDirectoryPath
      ? directories.find(
          (directory) =>
            directory.path
            && path.resolve(directory.path) === normalizedLaunchpadDirectoryPath,
        )
      : undefined
  );
  const localRanks = await overlayStore.listPinnedThreadOverlayRanks();
  const remotePins = await overlayStore.listRemoteThreadPins();
  const parentPin = remotePins.find(
    (pin) =>
      pin.ref.backend === ref.backend
      && pin.ref.threadId === ref.threadId
      && isRemoteFederationTarget(pin.ref.target)
      && pin.ref.target.instanceId === parentInstanceId,
  );
  const hasPinnedTopLevelThread =
    localRanks.some((entry) => !entry.parentThreadId)
    || remotePins.some(
      (pin) => pin.localPinnedRank && !pin.summary?.parentThreadId,
    );
  if (
    childDirectory?.directoryThreadsCollapsed
    && hasPinnedTopLevelThread
    && !parentPin?.localPinnedRank
  ) {
    await overlayStore.setRemoteThreadLocalPin({
      ref,
      pinnedRank: buildPrependPinRank(
        [
          ...localRanks.map((entry) => entry.pinnedRank),
          ...remotePins.map((pin) => pin.localPinnedRank),
        ],
      ),
    });
  }

  await getDesktopBackendRegistry().publishLocalEvent({
    backend: parentBackend,
    notification: {
      method: "navigation/remoteThreadPins/changed",
      params: {
        instanceId: parentInstanceId,
        threadId: parentThreadId,
        pinned: true,
        membershipChanged: !existingPin,
      },
    },
  });
}

let nextFederationNavigationConsumer = 0;

async function withFederationNavigationConsumer<T>(
  options: FederationRpcRequestOptions | undefined,
  read: (consumerId: string, scopeKey: string) => Promise<T>,
): Promise<T> {
  const pool = getDesktopNavigationQueryPool();
  const scopeKey = `federation:${options?.requesterInstanceId ?? "unknown"}`;
  const consumerId = `${scopeKey}:read:${++nextFederationNavigationConsumer}`;
  options?.signal?.throwIfAborted();
  const release = () => pool.release(consumerId);
  options?.signal?.addEventListener("abort", release, { once: true });
  try {
    const result = await read(consumerId, scopeKey);
    options?.signal?.throwIfAborted();
    return result;
  } finally {
    options?.signal?.removeEventListener("abort", release);
    release();
  }
}

// Resolve the live registry on each invocation, just like the bespoke
// adapters below. A restarted host must not retain a previous registry.
type Registry = ReturnType<typeof getDesktopBackendRegistry>;
type RegistryKey = {
  [K in keyof FederationBackendOperations & keyof Registry]: Registry[K] extends NonNullable<FederationBackendOperations[K]> ? K : never
}[keyof FederationBackendOperations & keyof Registry];
const registryOperations = [
  "readUsageActivity", "analyzeUsageActivity", "acknowledgeThreadEnvironmentFailure",
  "setThreadPrAutoDispatch", "mutateThreadParentV1", "restoreThread", "startReview",
  "moveQueuedTurn", "setQueuedTurnPaused", "compactThread", "rewindThread", "previewThreadRewind",
  "undoThreadRewind", "readThreadMcpConnections", "setThreadMcpConnections",
  "describeThreadMcpConnections", "readMcpApp", "callMcpAppTool", "listThreadMcpServers",
  "reloadCodexMcpConfig", "controlActiveTurn", "interruptTurn", "dismissFailedSubAgents",
  "stopSubAgent", "setThreadExecutionMode", "queueThreadExecutionMode",
  "cancelThreadExecutionModeQueue", "setAcpSessionRuntimeOption", "setThreadTokenMiser",
  "setThreadJobMonitorCreation", "setThreadModelSettings", "checkThreadBranchDrift",
  "updateThreadExpectedBranch", "retainThreadBranchDrift", "submitServerRequest",
  "approveGuardianDeniedAction", "runCodexEnvironmentAction", "listBackgroundTerminals",
  "terminateBackgroundTerminal", "stopCodexEnvironmentAction", "refreshDirectoryGitStatuses",
  "handoffThreadWorkspace", "recreateThreadWorktree", "moveThreadToMainCheckout",
  "readThreadWorktreeLock", "removeLockedThreadWorktrees", "trustCodexProject",
] as const satisfies readonly RegistryKey[];

type RegistryOperations = Pick<FederationBackendOperations, typeof registryOperations[number]>;
const registryBindings = Object.fromEntries(registryOperations.map(key => [
  key, async (request: never) => getDesktopBackendRegistry()[key](request),
])) as RegistryOperations;

function localBackendOperations(
  factoryPeer: () => FactoryPeerHandler | undefined,
  peerFilePermissions?: () => { filePull: boolean; filePullOutsideThreadDirectories: boolean },
): FederationBackendOperations {
  const messagingBridge = new DesktopMessagingBackendBridge();
  return {
    ...registryBindings,
    async getNavigationQueryPage(request, rpcOptions) {
      const sidebar = isSidebarDisplayQuery(request);
      return withFederationNavigationConsumer(rpcOptions, (consumerId, scopeKey) =>
        getDesktopNavigationQueryPool().read({ consumerId, scopeKey, summaryRevision: nonLiveNavigationSummaryRevision(request),
          connectionId: rpcOptions?.sidebarContext?.connectionId,
          request: { ...request, deadlineAt: rpcOptions?.deadlineAt === undefined ? request.deadlineAt
            : Math.min(request.deadlineAt ?? rpcOptions.deadlineAt, rpcOptions.deadlineAt) },
          load: ({ signal, deadlineAt }) => {
            const loadIndex = async () => {
              await awaitStartupProviderCoverage({ query: request.query, consumer: request.consumer, readReason: request.readReason, deadlineAt, signal });
              const load = sidebar ? loadSidebarNavigationQueryIndex : request.readReason === "pins" && request.query.kind === "group-members"
                ? (params: Parameters<typeof loadLocalNavigationQueryIndex>[0]) => loadLocalNavigationDisplayIndex(request, params)
                : loadLocalNavigationQueryIndex;
              const archivePlanning = request.query.kind === "group-members" || isArchivePlanningQuery(request);
              return load({ backend: request.backend,
                ...(sidebar ? { federated: true } : {}),
                useSavedStartupInventory: archivePlanning,
                reuseSettledLive: archivePlanning,
                callerReason: "federation-navigation-query", archiveDisplay: true, includeStacks: navigationQueryShowsStacks(request.query, request.consumer), signal });
            };
            if (sidebar) {
              // Only the in-process localBackend port can omit an ingress context.
              const context = rpcOptions?.sidebarContext ?? localSidebarContext("local");
              return ownerCapabilities(getDesktopBackendRegistry()).navigation.sidebar({ ...context, signal, deadlineAt }, request, { scopeKey, loadIndex });
            }
            return getDesktopNavigationQueryStore().readPage({
              request, scopeKey, loadIndex,
              pullRequests: navigationPullRequestProjection({ kind: request.query.kind, signal, backgroundValidation: false,
                backend: request.backend, explicitSettledDemand: isExplicitSettledPrRequest(request) }),
            });
          },
        }));
    },
    async releaseNavigationAttentionView(request, rpcOptions) {
      getDesktopNavigationQueryStore().releaseAttentionView(rpcOptions?.requesterInstanceId
        ? `federation:${rpcOptions.requesterInstanceId}` : "federation:unknown", request.viewId);
    },
    async markNavigationDirectorySeen(request) {
      return markLocalNavigationDirectorySeen(request);
    },
    async removeNavigationDirectory(request) {
      return removeLocalNavigationDirectory(request, (member) => this.archiveThread({ ...member, acceptsRefusal: true }));
    },
    async getNavigationLaunchpadConfig(request, rpcOptions) {
      return withFederationNavigationConsumer(rpcOptions, (consumerId, scopeKey) =>
        getDesktopNavigationQueryPool().readExact({ kind: "launchpad", consumerId, scopeKey,
          identity: JSON.stringify([request.directoryKey ?? null]), operation: JSON.stringify([request.knownRevision ?? null]),
          deadlineAt: rpcOptions?.deadlineAt,
          load: () => getDesktopNavigationDetailService().readLaunchpadConfig(request),
        }));
    },
    async getNavigationSelectedDetail(request, rpcOptions) {
      const inline = Boolean(rpcOptions?.requesterInstanceId) && request.supportsPagedEnvironmentActionRuns !== true;
      const access = rpcOptions?.detailContext;
      const service = ownerCapabilities(getDesktopBackendRegistry()).navigation;
      const context = access ?? localDetailContext("local", rpcOptions?.signal, rpcOptions?.deadlineAt);
      const { git } = service.authorizeDetail(context);
      const result = await withFederationNavigationConsumer(rpcOptions, (consumerId, scopeKey) =>
        getDesktopNavigationQueryPool().readExact({ kind: "detail", consumerId, scopeKey,
          ...detailReadKey(request, access?.connectionId, inline, git), deadlineAt: rpcOptions?.deadlineAt,
          load: ({ signal, deadlineAt }) => service.selectedDetail({ ...context, signal, deadlineAt }, request, {
            peer: true, legacyViewer: !!rpcOptions?.requesterInstanceId,
            read: (query, options) => getDesktopNavigationDetailService().readSelectedDetail(query, options),
          }),
        }));
      service.authorizeDetail(context, git);
      return result;
    },
    async getNavigationQueueProjection(request, rpcOptions) {
      const access = rpcOptions?.detailContext;
      const service = ownerCapabilities(getDesktopBackendRegistry()).navigation;
      const context = access ?? localDetailContext("local", rpcOptions?.signal, rpcOptions?.deadlineAt);
      const { git } = service.authorizeDetail(context);
      const result = await withFederationNavigationConsumer(rpcOptions, (consumerId, scopeKey) =>
        getDesktopNavigationQueryPool().readExact({ kind: "queue", consumerId, scopeKey,
          ...queueReadKey(request, access?.connectionId, git),
          deadlineAt: rpcOptions?.deadlineAt ?? request.deadlineAt,
          load: async ({ signal, deadlineAt }) => getDesktopNavigationDetailService().readQueueProjection(
            request, { service, context: { ...context, signal, deadlineAt }, connectionId: access?.connectionId },
          ),
        }));
      service.authorizeDetail(context);
      return result;
    },
    async getProjectPage(request, rpcOptions) {
      const threads = await getDesktopBackendRegistry().listThreadSearchCandidates({
        deadlineAt: rpcOptions?.deadlineAt,
      });
      // Project discovery must not reconcile the complete navigation baseline
      // or initialize seen metadata merely because a remote tool lists projects.
      const store = getDesktopOverlayStore();
      const index = store.readNavigationQueryIndex({
        backend: "all", threads, workspaceRoots: resolveScratchProjectsRoots(),
      });
      const { directories } = await resolveNavigationWorktreeProjects(index.directories, {
        threads: index.threads, signal: rpcOptions?.signal, directoryOverlays: index.directoryOverlays,
      });
      return projectFederationProjectPage({ backend: "all", fetchedAt: Date.now(),
        directories, launchpadDefaults: await store.getLaunchpadDefaults(),
      }, request);
    },
    async lookupArchivedThreads(request, rpcOptions) {
      if (validateArchivedThreadLookup(request).size === 0) return { threads: [] };
      const threads = await getDesktopBackendRegistry().listThreadSearchCandidates({
        backend: request.backend,
        archived: true,
        deadlineAt: rpcOptions?.deadlineAt,
      });
      const response = projectFederationArchivedThreads(threads, request);
      if (!request.includeParent) return response;
      const parentLinks = await Promise.all(response.threads.map(async (thread) => {
        const overlay = await getDesktopOverlayStore().getThreadOverlayState({ backend: thread.source, threadId: thread.id });
        return { backend: thread.source, threadId: thread.id, parentThreadId: overlay?.parentThreadId,
          parentThreadBackend: overlay?.parentThreadBackend, parentThreadInstanceId: overlay?.parentThreadInstanceId };
      }));
      return { ...response, parentLinks };
    },
    async getNavigationSnapshot(request = {}): Promise<NavigationSnapshot> {
      return await messagingBridge.getNavigationSnapshot(request);
    },
    async searchNavigationThreads(request) {
      return await messagingBridge.searchNavigationThreads(request);
    },
    async searchThreadContent(request, rpcOptions) {
      return await getDesktopBackendRegistry().ownerContentSearch.run(request, rpcOptions);
    },
    async cancelThreadContentSearch(request, rpcOptions) {
      getDesktopBackendRegistry().ownerContentSearch.cancel(request.searchId, rpcOptions);
    },
    async searchFederatedThreads(request, rpcOptions) {
      return await messagingBridge.searchFederatedThreads(request, rpcOptions);
    },
    async listThreads(): Promise<AppServerListThreadsResponse> {
      throw new Error("Upgrade the requesting PwrAgent instance: full federation thread lists are retired; use bounded navigation queries or exact resolution.");
    },
    async resolveThread(request) {
      const thread = await getDesktopBackendRegistry().resolveThread(request);
      return thread ? { thread } : {};
    },
    async isCodexThreadActive(threadId) {
      return await getDesktopBackendRegistry().isThreadActiveForService({ backend: "codex", threadId });
    },
    async resolveThreadAdmissionState(request) {
      const state = await new DesktopMessagingBackendBridge().getThreadAdmissionState(request);
      return await getDesktopBackendRegistry().isFactoryBuilderPrepared(request, state.thread)
        ? { ...state, factoryBuilderIsolation: FACTORY_BUILDER_ISOLATION } : state;
    },
    async readThread(
      request: FederationThreadReadRequest,
    ): Promise<FederationThreadReadData> {
      return await readThreadForPeer(getDesktopBackendRegistry(), request);
    },
    async readTurnAssistantReply(request) {
      return await readTurnAssistantReplyForPeer(getDesktopBackendRegistry(), request);
    },
    async readThreadFamilyPricing(request) {
      // An owner answers for its own threads only. Its pins of other
      // instances' sub-threads go back as referrals; the reader asks those
      // owners itself, so a read never fans out from here.
      let localInstanceId: string | undefined;
      try {
        localInstanceId = getDesktopFederationRuntime().localFederationInstanceId();
      } catch {
        // Pins still resolve by their recorded owner without it.
      }
      return threadFamilyPricingForPeer(await createLocalThreadFamilyPricingReader(localInstanceId)(
        { backend: request.backend, threadId: request.threadId }));
    },
    async inspectTokenMiserOutput(request: InspectTokenMiserOutputRequest): Promise<InspectTokenMiserOutputResponse> {
      return await getDesktopBackendRegistry().inspectTokenMiserOutput({
        backend: request.backend,
        threadId: request.threadId,
        objectId: request.objectId,
        source: request.source,
        offset: request.offset,
      });
    },
    async analyzeThreadToolHistory(
      request: AnalyzeThreadToolHistoryRequest,
    ): Promise<AnalyzeThreadToolHistoryResponse> {
      /* Runs on the instance that owns the transcript — the scan pages the
         thread's own history, which a viewer cannot reach. */
      return await getDesktopBackendRegistry().analyzeThreadToolHistory({
        backend: request.backend,
        threadId: request.threadId,
      });
    },
    async readTranscriptImage(request) {
      return await readTranscriptImageProtocolRequest(request.url, { preview: request.preview === true });
    },
    readTranscriptAudio: readRetainedTranscriptAudio,
    async renderTranscriptPdfCover(request) {
      return await renderRetainedTranscriptPdfCover(request);
    },
    async readTranscriptPdf(request) {
      return await readRetainedTranscriptPdfChunk(request);
    },
    async listSkills(
      request: AppServerListSkillsRequest = {},
    ): Promise<AppServerListSkillsResponse> {
      const backend = request.backend ?? "codex";
      const registry = getDesktopBackendRegistry();
      const response = (backend === "acp:antigravity" || backend === "acp:grok") && peerFilePermissions
        ? await readFederatedAcpSkills(request, {
          permissions: peerFilePermissions,
          resolveThread: (backend, threadId) => resolveFilePullThread(registry, backend, threadId),
          listLaunchpads: () => getDesktopOverlayStore().listDirectoryLaunchpads(),
          listSkills: (params) => registry.listSkills(params),
        })
        : await registry.listSkills({
          backend,
          refresh: request.refresh,
          catalog: request.catalog,
          cwd: request.cwd,
          cwds: request.cwds,
          threadId: request.threadId,
        });
      return {
        backend,
        fetchedAt: Date.now(),
        data: response.data,
        ...(backend === "codex"
          ? { codexSkillProfiles: getDesktopSettingsService().readModelsConfig().codex?.skillProfiles ?? [] }
          : {}),
      };
    },
    async listBackends(request = {}) {
      const registry = getDesktopBackendRegistry();
      const response = await registry.listBackends(request);
      return {
        ...response,
        backends: response.backends.map((backend) => ({
          ...backend,
          ...registry.readBackendComposerSettings(backend.kind),
        })),
      };
    },
    async markThreadSeen(
      request: MarkThreadSeenRequest,
    ): Promise<MarkThreadSeenResponse> {
      // The same path as the owner's own window, so its windows and other
      // viewers hear about a peer's mark.
      return await markLocalThreadSeen({
        backend: request.backend ?? "codex",
        seenAt: request.seenAt,
        seenUpdatedAt: request.seenUpdatedAt,
        threadId: request.threadId,
      });
    },
    async setThreadPin(
      request: SetThreadPinRequest,
    ): Promise<SetThreadPinResponse> {
      const backend = request.backend ?? "codex";
      const overlay = await getDesktopOverlayStore().setThreadPin({
        backend,
        threadId: request.threadId,
        pinned: request.pinned,
        pinnedRank: request.pinnedRank,
      });
      // Publish so this instance's own windows AND connected remote
      // viewers converge on the new pin state.
      await getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: overlay.pinnedRank
          ? {
              method: "thread/pin/added",
              params: {
                threadId: request.threadId,
                pinnedRank: overlay.pinnedRank,
              },
            }
          : {
              method: "thread/pin/removed",
              params: {
                threadId: request.threadId,
              },
            },
      });
      return {
        backend,
        threadId: request.threadId,
        pinnedRank: overlay.pinnedRank,
      };
    },
    async setThreadSettledV1(request) {
      // The same path as the owner's own window, so its windows and other
      // viewers hear about a peer's settle.
      return await setLocalThreadSettled(request);
    },
    async settleDirectoryUnpinnedV1(request) {
      return await settleLocalDirectoryUnpinned(request);
    },
    async undoThreadPlacementV1(tokens) {
      return await undoLocalThreadPlacement(tokens);
    },
    async setThreadSnoozeV1(request) {
      return await setLocalThreadSnooze(request);
    },
    async setDirectoryPin(request) {
      return await setLocalDirectoryPin(request);
    },
    async reorderDirectoryPins(request) {
      return await reorderLocalDirectoryPins(request);
    },
    async legacyManageThreadMergeHolds(request: unknown): Promise<{ holds: []; dependents: [] }> {
      // 1.3.13 and 1.3.14 viewers still ask here. Their reads see nothing;
      // anything else is told where Wait Until Done went.
      const action = request && typeof request === "object" ? (request as { action?: unknown }).action : undefined;
      if (action === "list" || action === "active") return { holds: [], dependents: [] };
      throw new Error("Wait Until Done moved into Continue After. Update PwrAgent on this machine.");
    },
    async manageThreadDependencies(request: unknown, options?: { requesterInstanceId?: string }): Promise<import("@pwragent/shared/contracts/thread-dependencies").ManageThreadDependenciesResponse> {
      const owned = readFederationThreadDependenciesRequest(request);
      if (!owned) throw new Error("Unknown Continue After action.");
      return await getDesktopBackendRegistry().manageThreadDependenciesForPeer(owned, options?.requesterInstanceId,
        readFederationThreadDependencyProvenance(request));
    },
    async setThreadLock(
      request: SetThreadLockRequest,
      options?: { requesterInstanceId?: string },
    ): Promise<SetThreadLockResponse> {
      return await getDesktopBackendRegistry().setThreadLock({
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        locked: request.locked,
        ...(request.note !== undefined ? { note: request.note } : {}),
      }, {
        source: "peer",
        ...(options?.requesterInstanceId ? { sourceInstanceId: options.requesterInstanceId } : {}),
      });
    },
    async setThreadCheckoutHibernation(request: SetThreadCheckoutHibernationRequest): Promise<SetThreadCheckoutHibernationResponse> {
      return await getDesktopBackendRegistry().setThreadCheckoutHibernation({
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        ...(request.restore !== undefined ? { restore: request.restore } : {}),
        ...(request.keepAwake !== undefined ? { keepAwake: request.keepAwake } : {}),
      });
    },
    async continueThreadEnvironmentStartup(request: ContinueThreadEnvironmentStartupRequest, fallbackInputSource?: TurnInputSource): Promise<ContinueThreadEnvironmentStartupResponse> {
      return await getDesktopBackendRegistry().continueThreadEnvironmentStartup(request, fallbackInputSource);
    },
    async setThreadReaction(
      request: SetThreadReactionRequest,
    ): Promise<SetThreadReactionResponse> {
      const backend = request.backend ?? "codex";
      const overlay = await getDesktopOverlayStore().setThreadReaction({
        backend,
        threadId: request.threadId,
        emoji: request.emoji,
        present: request.present,
      });
      const reactions = overlay.reactions ?? [];
      await getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: {
          method: "thread/reactions/updated",
          params: {
            threadId: request.threadId,
            reactions,
          },
        },
      });
      return {
        backend,
        threadId: request.threadId,
        reactions,
      };
    },
    async readMessagingPlatformStatuses(): Promise<MessagingPlatformStatus[]> {
      // Registered by the owner composition root — messaging-runtime imports
      // this module for event fan-out, so importing it back would be a
      // cycle. An unregistered reader (messaging not wired yet) reads as
      // "no platforms configured", which renders as no MSG chip.
      return await (messagingPlatformStatusReader?.() ?? []);
    },
    // A peer's Unbind. The bridge validated the request and the router
    // required turn_control. The revoker checks the binding is one this
    // owner's row for the thread shows and runs this owner's own pipeline.
    async revokeThreadMessagingBindingV1(request, options) {
      const requester = { bindingId: request.bindingId, requesterInstanceId: options?.requesterInstanceId };
      let result: FederationRevokeThreadMessagingBindingResultV1;
      try {
        if (!messagingBindingRevoker) throw new Error("Messaging is not available on this instance yet.");
        result = await messagingBindingRevoker(request);
      } catch (error) {
        // A native receipt records only that the outcome is uncertain.
        log.warn("peer messaging unbind failed", { ...requester, error });
        throw error;
      }
      log.info("peer messaging unbind", {
        ...requester,
        outcome: result.outcome,
        notifiedPlatform: result.notifiedPlatform,
      });
      return result;
    },
    async readForge(request, options) {
      const deadline = options?.deadlineAt ?? Date.now() + 60_000;
      if (deadline <= Date.now()) throw new Error("Forge read deadline expired.");
      const timeout = AbortSignal.timeout(Math.max(0, Math.min(60_000, deadline - Date.now())));
      const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      return await getDesktopBackendRegistry().readForgeForPeer(request, signal);
    },
    async detachThreadPullRequest(
      request: DetachThreadPullRequestRequest,
    ): Promise<DetachThreadPullRequestResponse> {
      // Delegates to the app-server service (PR status registry + dispatch
      // coordinator live there); the resulting thread/pullRequests/updated
      // event fans back out to remote viewers.
      return await getDesktopBackendRegistry().detachThreadPullRequest(request);
    },
    async cancelThreadPrAutoDispatch(
      request: CancelThreadPrAutoDispatchRequest,
    ): Promise<CancelThreadPrAutoDispatchResponse> {
      return await getDesktopBackendRegistry().cancelThreadPrAutoDispatch(
        request,
      );
    },
    async sendThreadPrAutoDispatchNow(
      request: SendThreadPrAutoDispatchNowRequest,
    ): Promise<SendThreadPrAutoDispatchNowResponse> {
      return await getDesktopBackendRegistry().sendThreadPrAutoDispatchNow(
        request,
      );
    },
    async manageThreadPrWatchesV1(request) {
      // The router already required the viewer's turn_control grant.
      return await getDesktopBackendRegistry().manageThreadPrWatchesForPeer(request);
    },
    // A peer's PR card merge. The router already required turn_control; the
    // owner reads only the allowlisted fields and runs the same validation,
    // holds and `gh` as its own window's merge.
    async readThreadPullRequestMergeV1(request) {
      const owned = readThreadPullRequestMergeThread(request);
      if (!owned) throw new Error("backend and threadId are required.");
      return await readThreadPullRequestMerge(peerThreadPullRequestMergeDeps(), owned);
    },
    async mergeThreadPullRequestV1(request, rpcOptions) {
      return await mergeThreadPullRequestForPeer(request, async (owned) =>
        await mergeThreadPullRequest(peerThreadPullRequestMergeDeps(), owned, rpcOptions));
    },
    // A peer's Details › Folders & git branch switch and Commit & push. The
    // router already required turn_control; each reads only its allowlisted
    // fields, runs as this instance's own window's request, and sends the
    // push URLs back without credentials.
    ...serveThreadGitActionsForPeer(() => getDesktopBackendRegistry()),
    // A peer's requests for this instance's projects. The router already
    // required turn_control; the service validates and applies them exactly
    // as it does this instance's own window's.
    async setProjectForgeAutomation(request) {
      return await getDesktopBackendRegistry().ownedProjectForgeAutomation().set(request);
    },
    async listProjectHeldWakeups(request) {
      return await getDesktopBackendRegistry().ownedProjectForgeAutomation().listHeldWakeups(request);
    },
    async resolveProjectHeldWakeups(request) {
      return await getDesktopBackendRegistry().ownedProjectForgeAutomation().resolveHeldWakeups(request);
    },
    async reorderThreadPins(
      request: ReorderThreadPinsRequest,
    ): Promise<ReorderThreadPinsResponse> {
      const pinnedRanks = await getDesktopOverlayStore().reorderThreadPins({
        threadKeys: request.threadKeys,
        ...(request.move ? { move: request.move } : {}),
      });
      // Pin order is global across backends; the backend field is
      // required by publishLocalEvent but irrelevant here (matches the
      // app-server reorder handler).
      await getDesktopBackendRegistry().publishLocalEvent({
        backend: "codex",
        notification: {
          method: "thread/pin/reordered",
          params: {
            pinnedRanks,
          },
        },
      });
      return { pinnedRanks };
    },
    async mountRemoteChild(request) {
      const target = request.ref.target;
      if (!isRemoteFederationTarget(target)) {
        throw new Error("A federated child mount must target a remote instance.");
      }
      let localInstanceId: string | undefined;
      try {
        localInstanceId = getDesktopFederationRuntime().localFederationInstanceId();
      } catch {
        // Without a federation identity no remote child can match a local parent.
      }
      const updatedParentOrders: Array<{ backend: AppServerBackendKind; parentThreadId: string }> = [];
      const mounted = await getDesktopOverlayStore().addRemoteChildMountOnce({
        ref: request.ref,
        summary: request.summary,
        instanceLabel: request.instanceLabel,
        localInstanceId,
        onLocalParentSubthreadOrderUpdated: (parent) => updatedParentOrders.push(parent),
      });
      if (!mounted) return { mounted: true };
      for (const parent of updatedParentOrders) {
        await getDesktopBackendRegistry().publishLocalEvent({
          backend: parent.backend,
          notification: {
            method: "thread/subthreadOrder/updated",
            params: { parentThreadId: parent.parentThreadId },
          },
        });
      }
      await getDesktopBackendRegistry().publishLocalEvent({
        backend: request.ref.backend,
        notification: {
          method: "navigation/remoteThreadPins/changed",
          params: {
            instanceId: target.instanceId,
            threadId: request.ref.threadId,
            pinned: true,
          },
        },
      });
      return { mounted: true };
    },
    async setThreadParent(
      request: SetThreadParentRequest,
    ) {
      const backend = request.backend ?? "codex";
      const overlay = await getDesktopOverlayStore().setThreadParent({
        backend,
        threadId: request.threadId,
        parentThreadId: request.parentThreadId,
        parentThreadBackend: request.parentThreadBackend,
        parentThreadInstanceId: request.parentThreadInstanceId,
        expectedParent: request.expectedParent,
      });
      // A working thread moved into a settled tray brings that tray back.
      await afterLocalThreadParentChanged({ backend, threadId: request.threadId });
      if (overlay.parentThreadId && overlay.parentThreadInstanceId) {
        // A viewer moved this thread under one of its own threads. Without
        // that parent mounted here, this instance cannot place the thread.
        try {
          await mountRemoteParentForLocalChild({
            parentThreadId: overlay.parentThreadId,
            parentThreadBackend: overlay.parentThreadBackend,
            parentThreadInstanceId: overlay.parentThreadInstanceId,
          }, { backend });
        } catch (error) {
          log.warn("failed to mount remote parent for a moved child", {
            error: error instanceof Error ? error.message : String(error),
            parentInstanceId: overlay.parentThreadInstanceId,
            parentThreadId: overlay.parentThreadId,
            threadId: request.threadId,
          });
        }
      }
      await getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: overlay.parentThreadId
          ? {
              method: "thread/parent/set",
              params: {
                threadId: request.threadId,
                parentThreadId: overlay.parentThreadId,
                parentThreadBackend: overlay.parentThreadBackend,
                parentThreadInstanceId: overlay.parentThreadInstanceId,
              },
            }
          : {
              method: "thread/parent/cleared",
              params: { threadId: request.threadId },
            },
      });
      return {
        backend,
        threadId: request.threadId,
        parentThreadId: overlay.parentThreadId,
        parentThreadBackend: overlay.parentThreadBackend,
        parentThreadInstanceId: overlay.parentThreadInstanceId,
      };
    },
    async updateSubthreadOrder(
      request: UpdateSubthreadOrderRequest,
    ): Promise<UpdateSubthreadOrderResponse> {
      if (request.archivePromotion) {
        const instanceId = (await getDesktopFederationRuntime().health()).instanceId;
        if (!instanceId) throw new Error("Federation identity is unavailable.");
        const { threadIds, remoteMountsChanged } = getDesktopOverlayStore().applyArchiveSubthreadPromotion(request.archivePromotion, instanceId);
        if (!request.archivePromotion.dryRun) {
          const { parent, children } = request.archivePromotion;
          for (const { ref } of children) {
            if (!isRemoteFederationTarget(ref.target) || ref.target.instanceId !== instanceId) continue;
            await getDesktopBackendRegistry().publishLocalEvent({ backend: ref.backend,
              notification: parent ? { method: "thread/parent/set", params: {
                threadId: ref.threadId, parentThreadId: parent.threadId, parentThreadBackend: parent.backend,
                parentThreadInstanceId: parent.instanceId === instanceId ? undefined : parent.instanceId,
              } } : { method: "thread/parent/cleared", params: { threadId: ref.threadId } },
            });
          }
          if (parent?.instanceId === instanceId) await getDesktopBackendRegistry().publishLocalEvent({
            backend: parent.backend, notification: { method: "thread/subthreadOrder/updated",
              params: { parentThreadId: parent.threadId, threadIds } },
          });
          await getDesktopBackendRegistry().publishLocalEvent({ backend: request.backend ?? "codex",
            notification: { method: "navigation/remoteThreadPins/changed", params: { instanceId, membershipChanged: remoteMountsChanged } },
          });
        }
        return { backend: request.backend ?? "codex", parentThreadId: request.parentThreadId, threadIds };
      }
      // A viewer sends relative moves; the owner validates them against its
      // complete child order, the same as a local drag.
      return await updateLocalSubthreadOrder(request, {
        peers: getDesktopFederationRuntime().peerChildSource(),
      });
    },
    async setSubthreadsCollapsed(
      request: SetSubthreadsCollapsedRequest,
    ): Promise<SetSubthreadsCollapsedResponse> {
      const backend = request.backend ?? "codex";
      const overlay = await getDesktopOverlayStore().setSubthreadsCollapsed({
        backend,
        parentThreadId: request.parentThreadId,
        collapsed: request.collapsed,
      });
      const collapsed = overlay.subthreadsCollapsed === true;
      await getDesktopBackendRegistry().publishLocalEvent({
        backend,
        notification: {
          method: "thread/subthreadsCollapsed/updated",
          params: {
            parentThreadId: request.parentThreadId,
            collapsed,
          },
        },
      });
      return {
        backend,
        parentThreadId: request.parentThreadId,
        collapsed,
      };
    },
    async archiveThread(request) {
      const response = await archiveLocalThreadUnlessBusy(request, async () => {
        await getDesktopFederationRuntime().ungroupRemoteChildrenOfArchivedThread({
          backend: request.backend ?? "codex", parentThreadId: request.threadId, expectedParent: request.expectedParent,
        });
      });
      // An older viewer never reads `refusal`; failing tells it nothing changed.
      if (response.refusal && !request.acceptsRefusal) throw new Error(threadArchiveRefusalText(response.refusal));
      return response;
    },
    async startThread(request: StartThreadRequest): Promise<StartThreadResponse> {
      return await getDesktopBackendRegistry().startThreadWithoutLaunchpad(request);
    },
    async forkThread(
      request: ForkThreadRequest,
      options?: Pick<
        MaterializeDirectoryLaunchpadOptions,
        "onCodexEnvironmentSetupProgress"
      >,
    ): Promise<ForkThreadResponse> {
      return await getDesktopBackendRegistry().forkThread({
        ...request,
        onCodexEnvironmentSetupProgress:
          options?.onCodexEnvironmentSetupProgress,
      });
    },
    async startTurn(
      request: FederationStartTurnRequest,
      turnInputSource?: TurnInputSource,
    ): Promise<StartTurnResponse> {
      return startOwnerTurn(getDesktopBackendRegistry(), request, turnInputSource);
    },
    async replaceQueuedMessage(request) {
      getDesktopBackendRegistry().assertProjectAcceptsThreadMessage(request);
      assertDesktopProviderAutomationAllowed({
        provider: request.backend,
        callerOrigin: resolveFederatedCallerOrigin(request.messageOrigin),
      });
      return getDesktopBackendRegistry().replaceQueuedAgentMessage(request);
    },
    async readQueuedTurn(request: ReadQueuedTurnRequest): Promise<ReadQueuedTurnResponse> {
      return getDesktopBackendRegistry().readQueuedTurn(request, request.forEdit === true);
    },
    async cancelQueuedTurn(
      request: CancelQueuedTurnRequest,
    ): Promise<CancelQueuedTurnResponse> {
      return getDesktopBackendRegistry().cancelQueuedTurnWithDisposition(
        request.queueEntryId,
        "Cancelled from a federated desktop composer.",
        request.expectedContentHash,
      );
    },
    async releaseQueuedTurn(
      request: ReleaseQueuedTurnRequest,
    ): Promise<ReleaseQueuedTurnResponse> {
      return await getDesktopBackendRegistry().releaseQueuedTurnWithDisposition(
        request.queueEntryId,
      );
    },
    async controlThreadTurnRecovery(
      request: ControlThreadTurnRecoveryRequest,
    ): Promise<ControlThreadTurnRecoveryResponse> {
      return await getDesktopBackendRegistry().controlThreadTurnRecovery({
        backend: request.backend,
        threadId: request.threadId,
        action: request.action,
      });
    },
    async listScheduledThreadActions(
      request: ListScheduledThreadActionsRequest = {},
      rpcOptions?: FederationRpcRequestOptions,
    ): Promise<ListScheduledThreadActionsResponse> {
      const { getScheduledThreadActionService } = await import(
        "../scheduled-actions/scheduled-thread-action-service.js"
      );
      if (request.projectionProtocol === 2) {
        const { cursor, deadlineAt, ...identity } = request;
        return withFederationNavigationConsumer(rpcOptions, (consumerId, scopeKey) =>
          getDesktopNavigationQueryPool().readExact({ kind: "scheduled", consumerId, scopeKey,
            identity: JSON.stringify(identity), operation: JSON.stringify({ cursor }),
            deadlineAt: rpcOptions?.deadlineAt ?? deadlineAt,
            load: async () => getScheduledThreadActionService().list(request),
          }));
      }
      return getScheduledThreadActionService().list(request);
    },
    async createScheduledThreadAction(
      request: CreateScheduledThreadActionRequest,
    ): Promise<ScheduledThreadActionMutationResponse> {
      const { getScheduledThreadActionService } = await import(
        "../scheduled-actions/scheduled-thread-action-service.js"
      );
      return await getScheduledThreadActionService().create(request);
    },
    async updateScheduledThreadAction(
      request: UpdateScheduledThreadActionRequest,
    ): Promise<ScheduledThreadActionMutationResponse> {
      const { getScheduledThreadActionService } = await import(
        "../scheduled-actions/scheduled-thread-action-service.js"
      );
      return await getScheduledThreadActionService().update(request);
    },
    async cancelScheduledThreadAction(
      request: ScheduledThreadActionIdRequest,
    ): Promise<ScheduledThreadActionMutationResponse> {
      const { getScheduledThreadActionService } = await import(
        "../scheduled-actions/scheduled-thread-action-service.js"
      );
      return await getScheduledThreadActionService().cancel(request);
    },
    async sendScheduledThreadActionNow(
      request: ScheduledThreadActionIdRequest,
    ): Promise<ScheduledThreadActionMutationResponse> {
      const { getScheduledThreadActionService } = await import(
        "../scheduled-actions/scheduled-thread-action-service.js"
      );
      return await getScheduledThreadActionService().sendNow(request);
    },
    async listMcpConnections(): Promise<ListMcpConnectionsResponse> {
      return {
        connections: mcpConnectionsForPeer(
          await getMcpConnectionGatewayService().listConnections(),
        ),
      };
    },
    async resolveActiveTurn(
      request: ResolveActiveTurnRequest,
    ): Promise<ResolveActiveTurnResponse> {
      const active = getDesktopBackendRegistry().getActiveTurnForThread(request);
      return {
        backend: request.backend,
        threadId: request.threadId,
        ...(active ? { turnId: active.turnId } : {}),
      };
    },
    async steerTurn(request: SteerTurnRequest, fallbackInputSource?: SteerFallbackInputSource): Promise<SteerTurnResponse> {
      const registry = getDesktopBackendRegistry();
      const { admitSteerTurn } = await import(
        "../scheduled-actions/steer-turn-admission.js"
      );
      const { getScheduledThreadActionService } = await import(
        "../scheduled-actions/scheduled-thread-action-service.js"
      );
      return await admitSteerTurn(
        registry,
        getScheduledThreadActionService(),
        request,
        fallbackInputSource,
      );
    },
    async accessAgentMemory(request: AgentMemoryRequest): Promise<AgentMemoryResult> {
      return await getDesktopBackendRegistry().accessAgentMemorySettings(request);
    },
    async setThreadAgent(request: SetThreadAgentRequest): Promise<SetThreadAgentResponse> {
      const backend = request.backend ?? "codex";
      const overlay = await getDesktopBackendRegistry().setThreadAgent({
        backend,
        threadId: request.threadId,
        agent: request.agent,
      });
      return { backend, threadId: request.threadId, agent: overlay.agent, agentChange: summarizeThreadAgentChange(overlay.queuedAgentChange) };
    },
    async setCodexThreadEnvironment(
      request: SetCodexThreadEnvironmentRequest,
      onSetupProgress?: (event: CodexEnvironmentSetupProgressEvent) => void,
    ): Promise<SetCodexThreadEnvironmentResponse> {
      return await getDesktopBackendRegistry().setCodexThreadEnvironment(request, onSetupProgress);
    },
    async refreshThreadPullRequests(
      request: FederationRefreshThreadPullRequestsRequest,
    ): Promise<RefreshThreadPullRequestsResponse> {
      return await getDesktopBackendRegistry().refreshOwnedThreadPullRequests(request);
    },
    async refreshThreadGitWorkingState(
      request: RefreshOwnedThreadGitWorkingStateRequest,
    ): Promise<RefreshThreadGitWorkingStateResponse> {
      return await getDesktopBackendRegistry().refreshOwnedThreadGitWorkingState(request);
    },
    async ensureDirectoryLaunchpad(request: EnsureDirectoryLaunchpadRequest) {
      return await new DesktopMessagingBackendBridge()
        .ensureDirectoryLaunchpad(request);
    },
    async listRecentFileReferences(): Promise<ListRecentFileReferencesResponse> {
      return {
        files: listRecentFileReferencePaths().map((filePath) => ({
          label: path.basename(filePath),
          path: filePath,
        })),
      };
    },
    async recordRecentFileReferences(
      request: RecordRecentFileReferencesRequest,
    ): Promise<void> {
      recordRecentFileReferencePaths(request.paths ?? []);
    },
    async listModelSettingsRecents(
      request: ListModelSettingsRecentsRequest,
    ): Promise<ListModelSettingsRecentsResponse> {
      return {
        recents: listModelSettingsRecents(request.scope),
      };
    },
    async recordModelSettingsRecent(
      request: RecordModelSettingsRecentRequest,
    ): Promise<void> {
      recordModelSettingsRecent(request.scope, request.recent);
    },
    async attachDirectoryToThread(
      request: AttachDirectoryToThreadRequest,
    ): Promise<AttachDirectoryToThreadResponse> {
      const backend = request.backend ?? "codex";
      return await getDesktopBackendRegistry().withThreadWorkspaceMutation({ backend, threadId: request.threadId }, async () => {
        const bridge = new DesktopMessagingBackendBridge();
        const registered = await registerDirectoryFromDisk(
          {
            path: request.path,
            preferredBackend: request.preferredBackend ?? backend,
          },
          {
            ensureDirectoryLaunchpad: (ensureRequest) =>
              bridge.ensureDirectoryLaunchpad(ensureRequest),
            listDirectoryLaunchpads: () => getDesktopOverlayStore().listDirectoryLaunchpads(),
          },
        );
        if (!registered.ok) {
          return {
            ok: false,
            backend,
            threadId: request.threadId,
            reason: registered.reason,
            message: registered.message,
          };
        }
        const directory = linkedDirectoryForRegistration(registered);
        const updatedOverlay = await getDesktopBackendRegistry().withArchiveWorkspaceWrite([directory.worktreePath ?? directory.path], async () => await getDesktopOverlayStore().addLinkedDirectory({
          backend,
          threadId: request.threadId,
          directory,
        }));
        await getDesktopBackendRegistry().syncThreadAdditionalDirectories?.({
          backend,
          threadId: request.threadId,
          directories: updatedOverlay?.extraLinkedDirectories ?? [directory],
        });
        await getDesktopBackendRegistry().publishLocalEvent({
          backend,
          notification: {
            method: "navigation/threadDirectories/updated",
            params: {
              reason: "selected-thread",
              threadIds: [request.threadId],
            },
          },
        });
        return {
          ok: true,
          backend,
          threadId: request.threadId,
          directory,
        };
      }, [request.path]);
    },
    async detachDirectoryFromThread(
      request: DetachDirectoryFromThreadRequest,
    ): Promise<DetachDirectoryFromThreadResponse> {
      return await detachOwnedThreadDirectory(request, {
        overlayStore: getDesktopOverlayStore(),
        registry: getDesktopBackendRegistry(),
      });
    },
    async listWorktreeUnpublishedCommits(
      request: ListWorktreeUnpublishedCommitsRequest,
    ): Promise<ListWorktreeUnpublishedCommitsResponse> {
      const context = await resolveFederatedWorktreeGitReadContext(request);
      return await getDesktopBackendRegistry().listWorktreeUnpublishedCommits(
        context.worktreePath,
        {
          acceptedPushedCommitShas: context.acceptedPushedCommitShas,
          maxCommits: request.maxCommits,
          maxFilesPerCommit: request.maxFilesPerCommit,
        },
      );
    },
    async getWorktreeUnpublishedCommitDiff(
      request: GetWorktreeUnpublishedCommitDiffRequest,
    ): Promise<GetWorktreeUnpublishedCommitDiffResponse> {
      const context = await resolveFederatedWorktreeGitReadContext(request);
      return await getDesktopBackendRegistry().getWorktreeUnpublishedCommitDiff(
        context.worktreePath,
        request.commitSha,
        request.path,
        {
          acceptedPushedCommitShas: context.acceptedPushedCommitShas,
          maxBytes: request.maxBytes,
        },
      );
    },
    async manageLaunchpadCreation(request, sourceInstanceId) {
      return await getDesktopBackendRegistry().manageLaunchpadCreation(request, sourceInstanceId);
    },
    async materializeDirectoryLaunchpad(
      request: MaterializeDirectoryLaunchpadRequest,
      options?: MaterializeDirectoryLaunchpadOptions & {
        sourceInstanceId?: FederationInstanceId;
        turnInputSource?: TurnInputSource;
      },
    ): Promise<MaterializeDirectoryLaunchpadResponse> {
      if (request.launchpad?.backend) {
        assertDesktopProviderAutomationAllowed({
          provider: request.launchpad.backend,
          callerOrigin: resolveFederatedCallerOrigin(options?.messageOrigin),
        });
      }
      const response = await getDesktopBackendRegistry()
        .materializeDirectoryLaunchpad(request, options);
      try {
        await mountRemoteParentForLocalChild(
          request,
          response,
        );
      } catch (error) {
        log.warn("failed to mount remote parent for local child", {
          error: error instanceof Error ? error.message : String(error),
          parentInstanceId: request.parentThreadInstanceId,
          parentThreadId: request.parentThreadId,
          threadId: response.threadId,
        });
      }
      return response;
    },
    async renameThread(
      request: RenameThreadRequest,
    ): Promise<RenameThreadResponse> {
      const owner = getDesktopFederationRuntime().knownLocalInstanceId() ?? "local";
      return localEngine(owner, ownerCapabilities(getDesktopBackendRegistry())).renameThread(request);
    },
    applicationWorkspaceExists,
    async readApplications(): Promise<DesktopApplicationsSnapshot> {
      return await getDesktopSettingsService().readApplications();
    },
    async openApplication(
      request: OpenDesktopApplicationRequest,
    ): Promise<OpenDesktopApplicationResponse> {
      return await openDesktopApplication(request);
    },
    async readPwrSnapConnectionStatus(): Promise<PwrSnapConnectionStatus> {
      return await getMcpConnectionGatewayService().readStatus();
    },
    async getLoadStatus(): Promise<FederationLoadStatus> {
      return await collectFederationLoadStatus();
    },
    async setCelestialIcon(
      request: SetCelestialIconRequest,
    ): Promise<SetCelestialIconResponse> {
      return await getDesktopFederationRuntime().setCelestialIcon(request);
    },
    async setFederationShortName(
      request: SetFederationShortNameRequest,
    ): Promise<SetFederationShortNameResponse> {
      return await getDesktopFederationRuntime().setFederationShortName(request);
    },
    async starMapIntake(
      request: StarMapIntakeRequest,
      turnInputSource: "federation",
    ): Promise<StarMapIntakeResponse> {
      return await dispatchStarMapIntake(request, turnInputSource);
    },
    async readFactoryPeerLocalItems(
      request: FactoryPeerLocalItemsRequest,
    ): Promise<FactoryPeerLocalItemsResponse> {
      const handler = factoryPeer();
      if (!handler) {
        throw new Error("Factory peer reads are unavailable on this instance.");
      }
      return await handler.readPeerLocalItems(request);
    },
    async readFactoryPeerPrStates(
      request: FactoryPeerPrStatesRequest,
    ): Promise<FactoryPeerPrStatesResponse> {
      const handler = factoryPeer();
      if (!handler) {
        throw new Error("Factory peer PR state reads are unavailable on this instance.");
      }
      return await handler.readPeerPrStates(request);
    },
    async advanceFactoryLocalStep(
      request: Omit<FactoryAdvanceLocalStepRequestPayload, "instanceId">,
    ): Promise<FactoryAdvanceLocalStepResultPayload> {
      const handler = factoryPeer();
      if (!handler) {
        throw new Error("Factory remote step execution is unavailable on this instance.");
      }
      return await handler.advanceLocalStep(request);
    },
    async openFactoryLocalPullRequest(
      request: Omit<FactoryOpenLocalPrRequestPayload, "instanceId">,
    ): Promise<FactoryOpenLocalPrResultPayload> {
      const handler = factoryPeer();
      if (!handler) {
        throw new Error("Factory remote PR opening is unavailable on this instance.");
      }
      return await handler.openLocalPullRequest(request);
    },
    async listFactoryPeerProjects(
      request: FactoryPeerProjectsRequest = { includeUntracked: true },
    ): Promise<FactoryPeerProjectsResponse> {
      const handler = factoryPeer();
      if (!handler?.listPeerProjects) {
        throw new Error("Factory peer project discovery is unavailable on this instance.");
      }
      return await handler.listPeerProjects(request);
    },
    async readFactoryPeerPolicies(
      request: FactoryPeerPoliciesRequest,
    ): Promise<FactoryPeerPoliciesResponse> {
      const handler = factoryPeer();
      if (!handler?.readPeerPolicies) {
        throw new Error("Factory peer policy reads are unavailable on this instance.");
      }
      return await handler.readPeerPolicies(request);
    },
    async setFactoryPeerAutopilotMode(
      request: FactorySetPeerAutopilotModeRequest,
    ): Promise<FactorySetPeerAutopilotModeResponse> {
      const handler = factoryPeer();
      if (!handler?.setPeerAutopilotMode) {
        throw new Error("Factory peer Autopilot control is unavailable on this instance.");
      }
      return await handler.setPeerAutopilotMode(request);
    },
    async syncFactoryRefineryAssignment(
      request: FactorySyncRefineryAssignmentRequest,
    ): Promise<FactorySyncRefineryAssignmentResponse> {
      const handler = factoryPeer();
      if (!handler?.syncRefineryAssignment) {
        throw new Error("Factory Refinery assignment sync is unavailable on this instance.");
      }
      return await handler.syncRefineryAssignment(request);
    },
    async readFactoryPeerStatus(
      request: FactoryPeerStatusRequest,
      _rpcOptions?: FederationRpcRequestOptions,
      callerInstanceId?: string,
    ): Promise<FactoryPeerStatusResponse> {
      const handler = factoryPeer();
      if (!handler?.readPeerStatus || !callerInstanceId) {
        throw new Error("Factory peer status is unavailable on this instance.");
      }
      return await handler.readPeerStatus(request, callerInstanceId);
    },
    async dispatchFactoryPeerThread(
      request: FactoryPeerDispatchRequest,
      _rpcOptions?: FederationRpcRequestOptions,
      callerInstanceId?: string,
    ): Promise<FactoryPeerDispatchResponse> {
      const handler = factoryPeer();
      if (!handler?.dispatchPeerThread || !callerInstanceId) {
        throw new Error("Factory peer dispatch is unavailable on this instance.");
      }
      return await handler.dispatchPeerThread(request, callerInstanceId);
    },
    async configureFactoryPeer(
      request: FactoryPeerConfigureRequest,
      _rpcOptions?: FederationRpcRequestOptions,
      callerInstanceId?: string,
    ): Promise<FactoryPeerConfigureResponse> {
      const handler = factoryPeer();
      if (!handler?.configurePeer || !callerInstanceId) {
        throw new Error("Factory peer management is unavailable on this instance.");
      }
      return await handler.configurePeer(request, callerInstanceId);
    },
    async controlFactoryThreadContinuation(
      request: Omit<FactoryControlThreadContinuationRequest, "instanceId">,
    ): Promise<FactoryControlThreadContinuationResult> {
      const handler = factoryPeer();
      if (!handler?.controlThreadContinuation) {
        throw new Error("Factory post-merge continuation is unavailable on this instance.");
      }
      return await handler.controlThreadContinuation(request);
    },
  };
}

function sessionClosed(session: Pwf3Session) {
  return new Promise<void>(resolve => {
    if (session.signal.aborted) resolve();
    else session.signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

let runtime: DesktopFederationRuntime | undefined;

export function initializeDesktopFederationRuntime(preferredEngine?: OwnerEngineProvider): DesktopFederationRuntime {
  runtime ??= new DesktopFederationRuntime(preferredEngine);
  return runtime;
}

export async function disposeDesktopFederationRuntime(): Promise<void> {
  await runtime?.stop();
  runtime = undefined;
}

/** Only startOwnerServices constructs the process owner. */
export function getDesktopFederationRuntime(): DesktopFederationRuntime {
  if (!runtime) throw new Error("getDesktopFederationRuntime is unavailable before startOwnerServices().");
  return runtime;
}

export function getExistingDesktopFederationRuntime(): DesktopFederationRuntime | undefined {
  return runtime;
}
