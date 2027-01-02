import type {
  ListThreadArtifactsRequest,
  ListThreadArtifactsResponse,
} from "@pwragent/shared/artifact-review";
import type { PersonaDirectory, PersonaMutation } from "@pwragent/shared/persona-directory";
import type { SetupProposal, SetupProposalDecisionInput } from "@pwragent/shared/setup-proposal";
import type { PlanStreamFrame } from "@pwragent/shared/plan-step-stream";
import type { SavePlanToWorkspaceRequest, SavePlanToWorkspaceResponse } from "../../../shared/plan-workspace-save";
import type {
  SavedPrompt,
  SavedPromptDeleteRequest,
  SavedPromptSaveRequest,
  SavedPromptsListRequest,
  SavedPromptsListResult,
} from "@pwragent/shared/saved-prompts";
import { subscribeToDecodedAgentEvents } from "@pwragent/shared/agent-event-subscription";
import type {
  FactoryMergeRequest, FactoryPullRequestAction, FactoryProjectsBatchRequest,
  FactoryQueueSnoozeRecord, FactoryQueueSnoozeRequest, FactoryQueueUnsnoozeRequest,
  FactoryMergeResult, FactoryReadyResult, FactoryProjectsBatchResult,
} from "@pwragent/shared/factory-proof";
import type {
  UndoThreadPlacementRequest,
  UndoThreadPlacementResponse,
  SetThreadSettledRequest,
  SetThreadSettledResponse,
  SettleDirectoryUnpinnedRequest,
  SettleDirectoryUnpinnedResponse,
} from "@pwragent/shared/contracts/thread-settle";
import type {
  SetThreadSnoozeRequest,
  SetThreadSnoozeResponse,
} from "@pwragent/shared/contracts/thread-snooze";
import type { AgentMemoryRequest, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import type { FactoryAutopilotCommand, FactoryAutopilotCommandResult } from "@pwragent/shared/factory-autopilot";
import type { FactoryAtlassianScopeOptions, FactoryDeliveryLoopCommand, FactoryDeliveryLoopSnapshot, FactoryLinearScopeOptions } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryOpenSettingsRequest, FactoryReturnState } from "@pwragent/shared/factory-settings-return";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
  FactoryProjectReadRequest,
  FactoryRemotePrSearchRequest,
  FactoryRemotePrSearchResult,
} from "@pwragent/shared/factory-projection";
import type {
  FactoryAdvanceLocalStepRequestPayload,
  FactoryAdvanceLocalStepResultPayload,
  FactoryLaunchUxActionRequestPayload,
  FactoryLaunchUxActionResultPayload,
  FactoryProjectSetupRequest,
  FactoryProjectSetupSnapshot,
  FactoryListProjectSkillsRequestPayload,
  FactoryLocalItem,
  FactoryOpenLocalPrRequestPayload,
  FactoryOpenLocalPrResultPayload,
  FactoryProjectSkillsResponse,
  FactoryReadLocalItemsRequest,
  FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import type {
  FactoryControlThreadContinuationRequest,
  FactoryControlThreadContinuationResult,
} from "@pwragent/shared/factory-continuation";
import type { AgentPreset, ManageAgentPresetsRequest } from "@pwragent/shared/contracts/agent-presets";
import type { ClaudeGatewayRequest, ClaudeGatewayResponse } from "@pwragent/shared/contracts/claude-gateway";
import type { DecisionModelListing, DecisionProviderId, DecisionProvidersReadiness } from "@pwragent/shared/decision-models";
import type {
  ReadWorktreeReflinkCapabilitiesRequest,
  ReadWorktreeReflinkCapabilitiesResponse,
  RunWorktreeReflinkRequest,
  RunWorktreeReflinkResponse,
} from "@pwragent/shared/contracts/worktree-reflink";
import type {
  ReadProjectForgeLinksRequest,
  ReadProjectForgeLinksResponse,
} from "@pwragent/shared/contracts/project-forge-links";
import type {
  CommitAndPushThreadRequest,
  CommitAndPushThreadResponse,
  DraftThreadCommitMessageRequest,
  DraftThreadCommitMessageResponse,
  ReadThreadCommitPushPlanRequest,
  ReadThreadCommitPushPlanResponse,
  SwitchThreadBranchRequest,
  SwitchThreadBranchResponse,
} from "@pwragent/shared/contracts/thread-git-actions";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import type {
  ResearchHarnessCheck,
  ResearchHarnessReconcileRequest,
  ResearchHarnessRequest,
  ResearchHarnessStatus,
  ResearchMathosSwarmsRequest,
  MathosTeamsResult,
  MathosSwarmsResult,
} from "@pwragent/shared/research-harness";
import type { ResearchProfileRunsPage, ResearchProfileRunsQuery } from "@pwragent/shared/research";
import type { Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { unwrapNavigationRead } from "../../../shared/navigation-ipc-result";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import type {
  ResearchThreadRequest,
  ResearchUpdateRequest,
  ResearchSnapshot,
  ResearchSnapshotRequest,
  ResearchUpdateReceipt,
  ResearchChange,
  ResearchChanges,
  ResearchChangesRequest,
  ResearchEventsRequest,
  ResearchEventPage,
  ResearchEvidenceRequest,
  PrepareResearchRequest,
  ResearchItemReadRequest,
  ResearchSearchRequest,
  ResearchWorkRequest,
  ResearchItemContext,
  ResearchSearchPage,
  ResearchDecisionsRequest,
  ResearchDecisionsSnapshot,
  ResearchDecisionBatchRequest,
  ResearchDecisionBatchActionRequest,
  ResearchDecisionOpenResultsRequest,
} from "@pwragent/shared/research";
import type {
  DecisionsProfileDeleteRequest,
  DecisionsProfileDeleteResult,
  DecisionsProfileList,
  DecisionsRailActiveBatches,
  DecisionsRailBatchActionRequest,
  DecisionsRailBatchActionResult,
  DecisionsRailBatchPage,
  DecisionsRailBatchRequest,
  DecisionsRailOpenResultsRequest,
  DecisionsRailOpenResultsResult,
  DecisionsRailSnapshot,
  DecisionsRailThreadRequest,
} from "@pwragent/shared/decisions-rail";
import type { LaunchpadCreationRequest, LaunchpadCreationResponse } from "@pwragent/shared/contracts/agent";
import type { DesktopTelegramPairingGrants, DesktopWorktreeFolderCheck } from "@pwragent/shared/contracts/settings";
import type { SaveTelegramConnectionRequest, TelegramConnectionStatus } from "@pwragent/shared/contracts/settings";
import type { NativeVoiceApi } from "../../../shared/native-voice";
import type { DictationApi } from "../../../shared/audio-transcription";
import type { HtmlPreviewNavigationEvent } from "../../../shared/html-preview";
import type {
  ListBackgroundTerminalsRequest,
  ListBackgroundTerminalsResponse,
  TerminateBackgroundTerminalRequest,
  TerminateBackgroundTerminalResponse,
} from "@pwragent/shared/contracts/background-terminals";
import type {
  ListThreadTodoDispatchEnvironmentsRequest,
  ListThreadTodoDispatchEnvironmentsResponse,
  ListThreadTodoProjectsResponse,
  ListThreadTodoProjectsRequest,
  ListThreadTodosRequest,
  ListThreadTodosResponse,
  ResolveThreadTodoBatchRequest,
  ResolveThreadTodoBatchResponse,
  ResolveThreadTodoRequest,
  RunThreadTodoActionRequest,
  SetThreadTodoItemCheckedRequest,
  ReviewThreadTodoCiDeploymentRequest,
  SetThreadTodoAccessRequest,
  SetThreadTodoProjectRequest,
  ThreadTodoMutationResponse,
  ThreadTodosChangedEvent,
  ThreadTodoFeedDelta,
  ThreadTodoFeedSnapshot,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  ThreadReview,
  ListThreadReviewsRequest,
  UpdateThreadReviewRequest,
  ReadReviewAutoFixRequest,
  DisarmReviewAutoFixRequest,
  ReviewAutoFixStatus,
} from "@pwragent/shared/contracts/thread-reviews";
import type {
  DismissOperatorQuestionRequest,
  OperatorQuestionThreadRequest,
  ListOperatorRequestsResponse,
  ListOperatorRequestsRequest,
  MarkOperatorItemsSeenRequest,
  OperatorRequestsChangedEvent,
} from "@pwragent/shared/contracts/operator-requests";
import type {
  ResourceCheckoutActionRequest,
  ResourceCheckoutActionResult,
  ResourceCheckoutsChangedEvent,
  ResourceCheckoutsWindowFocus,
  ResourceCheckoutsSnapshot,
  ResourceThreadRef,
} from "@pwragent/shared/contracts/resource-checkouts";
import type {
  ReadUsageActivityRequest,
  ReadUsageActivityResponse,
  AnalyzeUsageActivityRequest,
  AnalyzeUsageActivityResponse,
} from "@pwragent/shared/contracts/usage-activity";
import type {
  ReadThreadFamilyPricingRequest,
  ReadThreadFamilyPricingResponse,
} from "@pwragent/shared/thread-family-pricing";
import type { PrActivitySnapshot } from "@pwragent/shared/contracts/pr-activity";
import type {
  CancelThreadHandoffRequest,
  HandoffInstanceThreadRequest,
  HandoffInstanceThreadResult,
  RetryThreadHandoffNowRequest,
  StartThreadEvacuationRequest,
  StopThreadHandoffWaitRequest,
  ThreadEvacuationIdRequest,
  ThreadEvacuationSnapshot,
  ThreadHandoffProgress,
} from "@pwragent/shared/contracts/thread-instance-handoff";
import type {
  CancelComposerFilePushRequest,
  ComposerFilePushProgress,
  PushComposerFileRequest,
  PushComposerFileResult,
} from "@pwragent/shared/contracts/composer-file-push";
import type { NavigationAttentionViewReleaseRequest } from "@pwragent/shared/contracts/navigation";
import type { SetTranscriptForgeReferencesRequest, TranscriptForgeReferenceStatuses } from "@pwragent/shared/contracts/forge-references";
import type {
  MarkNavigationDirectorySeenRequest,
  MarkNavigationDirectorySeenResponse,
} from "@pwragent/shared/contracts/navigation";
import type {
  RemoveNavigationDirectoryRequest,
  RemoveNavigationDirectoryResponse,
} from "@pwragent/shared/contracts/navigation";
import type {
  MoveProjectPreflightRequest,
  MoveProjectPreflightResponse,
  MoveProjectRequest,
  MoveProjectResponse,
  SetProjectCheckoutGroupRequest,
} from "@pwragent/shared/contracts/navigation";
import { useEffect, useState } from "react";
import type { ReceivingFolderRequest, ReceivingFolderResponse } from "../../../shared/federation-receiving-folder";
import type { RendererErrorReport } from "../../../shared/renderer-error";
import type {
  KeybindingWriteRequest,
  KeybindingsSnapshot,
} from "../../../shared/keybindings";
import type { RendererDiagnosticLogRequest } from "../../../shared/renderer-diagnostic";
import type {
  ImageUploadFallbackRequest,
  ImageUploadFallbackResponse,
  ImageUploadNormalizationLogRequest,
} from "../../../shared/image-normalization";
import type {
  CaptureHeapSnapshotRequest,
  CaptureHeapSnapshotResult,
} from "../../../shared/heap-snapshot";
import type {
  CodexProtocolCaptureResult,
  CodexProtocolCaptureStatus,
} from "../../../shared/codex-protocol-capture";
import type { HotCpuFinalCaptureFailedEvent, HotCpuPostCapEvent, HotCpuProfileCapturedEvent, HotCpuRearmableCapture, RearmHotCpuProfileRequest } from "../../../shared/hot-cpu-profile";
import type { MainProcessErrorEvent } from "../../../shared/main-process-error";
import type { ManagedRuntimeProgress } from "../../../shared/managed-runtime-progress";
import type { CodexUserUpdateState } from "../../../shared/codex-user-update";
import type {
  PwrSuiteAppId,
  PwrSuiteInstallerActionResult,
  PwrSuiteInstallerState,
} from "../../../shared/pwrsuite-installer";
import type { BundledGitLfsAdvisoryEvent } from "../../../shared/bundled-git-lfs";
import type {
  GithubPrAuthenticationFailureEvent,
  GithubPrSamlEnforcementEvent,
} from "../../../shared/github-pr-access";
import type {
  IntegratedTerminalRenameRequest,
  IntegratedTerminalCloseRequest,
  IntegratedTerminalContextMenuRequest,
  IntegratedTerminalCreateRequest,
  IntegratedTerminalCreateResponse,
  IntegratedTerminalErrorEvent,
  IntegratedTerminalExitEvent,
  IntegratedTerminalOutputEvent,
  IntegratedTerminalResizeRequest,
  IntegratedTerminalRevealEvent,
  IntegratedTerminalSessionSummary,
  IntegratedTerminalSessionsEvent,
  IntegratedTerminalSetPanelHiddenRequest,
  IntegratedTerminalWriteRequest,
} from "../../../shared/integrated-terminal";
import type {
  QuitBlockerQueueSnapshot,
  RevealQuitBlockerRequest,
  RevealQuitBlockerResponse,
} from "../../../shared/quit-blockers";
import type { RestartGateStatus } from "../../../shared/restart-gate";
import type {
  AgentEvent,
  ReadQueuedTurnRequest,
  ReadQueuedTurnResponse,
  CancelQueuedTurnRequest,
  CancelQueuedTurnResponse,
  MoveQueuedTurnRequest,
  MoveQueuedTurnResponse,
  SetQueuedTurnPausedRequest,
  SetQueuedTurnPausedResponse,
  ReleaseQueuedTurnRequest,
  ReleaseQueuedTurnResponse,
  ControlThreadTurnRecoveryRequest,
  ControlThreadTurnRecoveryResponse,
  CheckThreadBranchDriftRequest,
  CheckThreadBranchDriftResponse,
  CompactThreadRequest,
  CompactThreadResponse,
  ForkThreadRequest,
  ForkThreadResponse,
  EnsureDirectoryLaunchpadRequest,
  EnsureDirectoryLaunchpadResponse,
  InterruptTurnRequest,
  StopThreadRequest,
  InterruptTurnResponse,
  DismissFailedSubAgentsRequest,
  DismissFailedSubAgentsResponse,
  StopSubAgentRequest,
  StopSubAgentResponse,
  LatestCodexConfigWarningResponse,
  ListCodexMcpServersRequest,
  ListCodexMcpServersResponse,
  ReadMcpAppRequest,
  ReadMcpAppResponse,
  CallMcpAppToolRequest,
  ListThreadMcpServersRequest,
  ListThreadMcpServersResponse,
  ReloadCodexMcpServersResponse,
  ReloadCodexMcpServersRequest,
  RemoveCodexMcpServerRequest,
  RemoveCodexMcpServerResponse,
  SignInThreadMcpServerRequest,
  StartCodexMcpServerLoginRequest,
  StartCodexMcpServerLoginResponse,
  MaterializeDirectoryLaunchpadRequest,
  MaterializeDirectoryLaunchpadResponse,
  ContinueThreadEnvironmentStartupRequest,
  ContinueThreadEnvironmentStartupResponse,
  SetThreadPrAutoDispatchRequest,
  SetThreadPrAutoDispatchResponse,
  SetEligibleThreadsPrAutoDispatchRequest,
  SetEligibleThreadsPrAutoDispatchResponse,
  CancelThreadPrAutoDispatchRequest,
  CancelThreadPrAutoDispatchResponse,
  SendThreadPrAutoDispatchNowRequest,
  SendThreadPrAutoDispatchNowResponse,
  ListThreadMigrationSourceThreadsRequest,
  ListThreadMigrationSourceThreadsResponse,
  ListThreadMigrationSourcesResponse,
  RetryThreadMigrationRequest,
  PickDirectoryFromDiskResponse,
  PickFileFromDiskResponse,
  PickReferenceFromDiskResponse,
  InspectPdfReferencePathsRequest,
  InspectPdfReferencePathsResponse,
  RenderComposerPdfPreviewRequest,
  RenderComposerPdfPreviewResponse,
  ReadTranscriptAudioRequest,
  RenderTranscriptPdfCoverRequest,
  RenderTranscriptPdfCoverResponse,
  OpenTranscriptPdfRequest,
  OpenTranscriptPdfResponse,
  ReadTranscriptPdfRequest,
  ReadTranscriptPdfResponse,
  ListModelSettingsRecentsRequest,
  ListModelSettingsRecentsResponse,
  ListRecentFileReferencesRequest,
  ListRecentFileReferencesResponse,
  RecordModelSettingsRecentRequest,
  RecordRecentFileReferencesRequest,
  RegisterDirectoryFromDiskRequest,
  RegisterDirectoryFromDiskResponse,
  ResetDirectoryLaunchpadRequest,
  ResetDirectoryLaunchpadResponse,
  RetainThreadBranchDriftRequest,
  RetainThreadBranchDriftResponse,
  RunCodexEnvironmentActionRequest,
  RunCodexEnvironmentActionResponse,
  StopCodexEnvironmentActionRequest,
  StopCodexEnvironmentActionResponse,
  SetCodexThreadEnvironmentRequest,
  SetCodexThreadEnvironmentResponse,
  CancelThreadExecutionModeQueueRequest,
  CancelThreadExecutionModeQueueResponse,
  QueueThreadExecutionModeRequest,
  QueueThreadExecutionModeResponse,
  ReloadCodexMcpConfigRequest,
  ReloadCodexMcpConfigResponse,
  PreviewThreadRewindRequest,
  PreviewThreadRewindResponse,
  RewindThreadRequest,
  RewindThreadResponse,
  UndoThreadRewindRequest,
  UndoThreadRewindResponse,
  SetAcpSessionRuntimeOptionRequest,
  SetAcpSessionRuntimeOptionResponse,
  SetThreadExecutionModeRequest,
  SetThreadExecutionModeResponse,
  SetThreadModelSettingsRequest,
  SetThreadModelSettingsResponse,
  ApplyThreadModelMigrationRequest,
  ApplyThreadModelMigrationResponse,
  TurnOffCodexFastEverywhereResponse,
  SteerTurnRequest,
  SteerTurnResponse,
  StartThreadRequest,
  StartThreadResponse,
  StartReviewRequest,
  StartReviewResponse,
  StartThreadMigrationRequest,
  StartThreadMigrationResponse,
  StartTurnRequest,
  SubmitThreadReplyRequest,
  SubmitThreadReplyResponse,
  StartTurnResponse,
  ApproveGuardianDeniedActionRequest,
  ApproveGuardianDeniedActionResponse,
  ListCodexHooksRequest,
  CodexTokenMiserHookConsent,
  ReadCodexTokenMiserHookConsent,
  ListCodexHooksResponse,
  SubmitServerRequestResponse,
  TrustCodexProjectRequest,
  TrustCodexProjectResponse,
  CodexEnvironmentSetupProgressEvent,
  UpdateDirectoryLaunchpadRequest,
  UpdateDirectoryLaunchpadResponse,
  UpdateThreadExpectedBranchRequest,
  UpdateThreadExpectedBranchResponse,
} from "@pwragent/shared/contracts/agent";
import type {
  AuthorizeMcpConnectionRequest,
  CancelMcpConnectionAuthorizationRequest,
  AuthorizeMcpConnectionResponse,
  SubmitMcpAuthorizationCallbackRequest,
  SubmitMcpAuthorizationCallbackResponse,
  ResolveMcpConnectionIconsRequest,
  ResolveMcpConnectionIconsResponse,
  CreateMcpConnectionRequest,
  CreateMcpConnectionResponse,
  UpdateMcpConnectionRequest,
  ProbeMcpConnectionRequest,
  TestMcpStdioConnectionRequest,
  TestMcpStdioConnectionResponse,
  ProbeMcpConnectionResponse,
  ScanAgentMcpConfigsRequest,
  ScanAgentMcpConfigsResponse,
  CopyAgentMcpConfigRequest,
  CopyAgentMcpConfigResponse,
  CopyAgentMcpConfigsRequest,
  CopyAgentMcpConfigsResponse,
  ListMcpConnectionToolsRequest,
  ListMcpConnectionToolsResponse,
  ReadMcpIpcBearerTokenStateRequest,
  ReadMcpIpcBearerTokenStateResponse,
  DescribeThreadMcpConnectionsRequest,
  DescribeThreadMcpConnectionsResponse,
  ListMcpConnectionsRequest,
  ListMcpConnectionsResponse,
  McpConnectionsChangedEvent,
  ConnectPwrSnapResponse,
  ConnectPwrGitResponse,
  OpenPwrGitResponse,
  BoatLinkTarget,
  BoatSignInMethod,
  ChangeThreadBoatSandboxRequest,
  ListThreadBoatSandboxesRequest,
  ListThreadBoatSandboxesResponse,
  ConnectBoatRequest,
  OpenBoatLinkResponse,
  SetBoatCleanupOnPrCloseRequest,
  SetBoatSandboxPolicyRequest,
  PwrGitConnectionStatus,
  OpenPwrSnapResponse,
  PwrSnapConnectionStatus,
  ReadPwrSnapConnectionStatusRequest,
  DisconnectMcpConnectionRequest,
  MutateMcpConnectionResponse,
  RemoveMcpConnectionRequest,
  SetMcpConnectionEnabledRequest,
  SetMcpConnectionSelectForNewThreadsRequest,
  SetMcpConnectionProjectToolApprovalRequest,
  SetMcpConnectionToolApprovalRequest,
  SetLinearPasteImagesRequest,
  FetchLinearPastedImagesRequest,
  FetchLinearPastedImagesResponse,
  ReadThreadMcpConnectionsRequest,
  SetThreadMcpConnectionsRequest,
  SetThreadMcpConnectionsResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import type {
  AutomationIdRequest,
  AutomationMutationResponse,
  CreateAutomationRequest,
  DraftAutomationPromptRequest,
  DraftAutomationPromptResponse,
  GetAutomationRunArtifactRequest,
  GetAutomationRunArtifactResponse,
  ListAutomationReplayCandidatesRequest,
  ListAutomationReplayCandidatesResponse,
  OpenAutomationRunWindowRequest,
  ReplayAutomationInboundRequest,
  ListAutomationLoadIssuesResponse,
  AutomationSchedulingStatus,
  ListAutomationRunsRequest,
  ListAutomationRunsResponse,
  ListAutomationsRequest,
  ListAutomationsResponse,
  RunAutomationNowResponse,
  UpdateAutomationRequest,
} from "@pwragent/shared/contracts/automations";
import type {
  ArchiveWorktreeRequest,
  ArchiveWorktreeResponse,
  ArchiveThreadRequest,
  ArchiveThreadResponse,
  AppServerListSkillsRequest,
  AppServerListSkillsResponse,
  AppServerListThreadsRequest,
  AppServerListThreadsResponse,
  AppServerPendingThreadStartReport,
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
  GetThreadFileDiffRequest,
  GetThreadFileDiffResponse,
  PersistThreadUsageActivityRequest,
  PersistThreadUsageActivityResponse,
  HandoffThreadWorkspaceRequest,
  HandoffThreadWorkspaceResponse,
  MoveThreadToMainCheckoutRequest,
  MoveThreadToMainCheckoutResponse,
  RecreateThreadWorktreeRequest,
  RecreateThreadWorktreeResponse,
  RenameThreadRequest,
  RenameThreadResponse,
  RestoreWorktreeRequest,
  RestoreWorktreeResponse,
  ResolveMissingCodexThreadsRequest,
  ResolveMissingCodexThreadsResponse,
  RestoreThreadRequest,
  RestoreThreadResponse,
  ReadThreadWorktreeLockRequest,
  ReadThreadWorktreeLockResponse,
  RemoveLockedThreadWorktreesRequest,
  RemoveLockedThreadWorktreesResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CreateScheduledThreadActionRequest,
  ScheduledThreadActionIdRequest,
  ScheduledThreadActionMutationResponse,
  UpdateScheduledThreadActionRequest,
  ListScheduledThreadActionsRequest,
  ListScheduledThreadActionsResponse,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import type {
  InspectGithubMcpSetupRequest,
  InspectGithubMcpSetupResponse,
  TestGithubMcpConnectionRequest,
  TestGithubMcpConnectionResponse,
} from "@pwragent/shared/github-mcp";
import type {
  AttachDirectoryToThreadRequest,
  AttachDirectoryToThreadResponse,
  DetachDirectoryFromThreadRequest,
  DetachDirectoryFromThreadResponse,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationQueueProjection,
  NavigationQueueProjectionRequest,
  NavigationLaunchpadConfigRequest,
  NavigationLaunchpadConfigResponse,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  GetNavigationSnapshotRequest,
  GetNavigationSnapshotTransportRequest,
  NavigationSnapshotTransportResponse,
  MarkThreadSeenRequest,
  AddRemoteThreadPinRequest,
  AddRemoteThreadPinResponse,
  FederationJumpSearchRequest,
  FederationJumpSearchProgress,
  FederationJumpSearchResponse,
  RemoveRemoteThreadPinRequest,
  HasRemoteThreadPinRequest,
  RemoveRemoteThreadPinResponse,
  SetRemoteThreadLocalPinRequest,
  SetRemoteThreadLocalPinResponse,
  ReorderDirectoryPinsRequest,
  ReorderDirectoryPinsResponse,
  ReorderThreadPinsRequest,
  ReorderThreadPinsResponse,
  SetSubthreadsCollapsedRequest,
  SetSubthreadsCollapsedResponse,
  SetDirectoryPinRequest,
  SetDirectoryPinResponse,
  SetDirectoryThreadsCollapsedRequest,
  SetDirectoryThreadsCollapsedResponse,
  SetThreadReactionRequest,
  SetThreadReactionResponse,
  SetThreadLockRequest,
  SetThreadCheckoutHibernationRequest,
  SetThreadCheckoutHibernationResponse,
  SetThreadLockResponse,
  RecentThreadLockNotesResponse,
  ThreadLockNoteRequest,
  AcknowledgeThreadEnvironmentFailureRequest,
  AcknowledgeThreadEnvironmentFailureResponse,
  ListPendingThreadSpendAlertsRequest,
  ListPendingThreadSpendAlertsResponse,
  AcknowledgeThreadSpendAlertRequest,
  AcknowledgeThreadSpendAlertResponse,
  SetThreadParentRequest,
  SetThreadParentResponse,
  SetThreadPinRequest,
  SetThreadPinResponse,
  GetGhStatusRequest,
  GetGlabStatusRequest,
  GlabStatus,
  GhStatus,
  DetachThreadPullRequestRequest,
  MergeThreadPullRequestRequest,
  MergeThreadPullRequestResponse,
  ReadThreadPullRequestMergeResponse,
  ThreadPullRequestMergeTarget,
  DetachThreadPullRequestResponse,
  RefreshThreadPullRequestsRequest,
  RefreshThreadGitWorkingStateRequest,
  RefreshThreadGitWorkingStateResponse,
  SetPullRequestPollingFocusRequest,
  SetTranscriptPullRequestsRequest,
  PullRequestPollingHealthSnapshot,
  TranscriptPullRequestStatuses,
  RefreshThreadPullRequestsResponse,
  RefreshDirectoryGitStatusesRequest,
  RefreshDirectoryGitStatusesResponse,
  ResolveEditCommitStatesRequest,
  ResolveEditCommitStatesResponse,
  ListWorktreeOtherChangesRequest,
  ListWorktreeOtherChangesResponse,
  GetWorktreeOtherChangeDiffRequest,
  GetWorktreeOtherChangeDiffResponse,
  ListWorktreeUnpublishedCommitsRequest,
  ListWorktreeUnpublishedCommitsResponse,
  GetWorktreeUnpublishedCommitDiffRequest,
  GetWorktreeUnpublishedCommitDiffResponse,
  ReadWorktreeImageRequest,
  ReadWorktreeImageResponse,
  NavigationSnapshot,
  SetThreadAgentRequest,
  SetThreadTokenMiserRequest,
  SetThreadMonitorJobSuggestionsRequest,
  SetThreadTokenMiserResponse,
  SetThreadMonitorJobSuggestionsResponse,
  SetThreadJobMonitorCreationRequest,
  SetThreadJobMonitorCreationResponse,
  SetThreadAgentResponse,
  SetNavigationBrowseModeRequest,
  SetNavigationBrowseModeResponse,
  SetPinnedGroupCollapsedRequest,
  SetPinnedGroupCollapsedResponse,
  UpdateSubthreadOrderRequest,
  UpdateSubthreadOrderResponse,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadSearchRequest, ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import type {
  InspectTokenMiserOutputRequest,
  InspectTokenMiserOutputResponse,
  AnalyzeThreadToolHistoryRequest,
  AnalyzeThreadToolHistoryResponse,
  SetThreadToolIncidentNoticeRequest,
  SetThreadToolIncidentNoticeResponse,
  OpenToolOutputIncidentExplorerWindowRequest,
  OpenToolOutputIncidentExplorerWindowResponse,
} from "@pwragent/shared/contracts/tool-output-incidents";
import type {
  PrAutoDispatchBudgetStatus,
  ListDesktopPwrAgentProfilesResponse,
  CheckDesktopCodexAuthProfileStatusRequest,
  CheckDesktopCodexAuthProfileStatusResponse,
  ClearDesktopSettingsSecretRequest,
  CompleteOnboardingCodexBootstrapRequest,
  DiscoverRecentProjectsRequest,
  DiscoverRecentProjectsResponse,
  CompleteOnboardingCodexBootstrapResponse,
  CreateDesktopCodexAuthProfileRequest,
  CreateDesktopCodexAuthProfileResponse,
  CreateDesktopPwrAgentProfileRequest,
  CreateDesktopPwrAgentProfileResponse,
  DeleteDesktopPwrAgentProfileRequest,
  DeleteDesktopPwrAgentProfileResponse,
  DesktopAppearanceDensity,
  DesktopAppearanceFonts,
  DesktopDarkTheme,
  DesktopLightTheme,
  DesktopAppearanceTheme,
  DesktopTextSize,
  DesktopMessagingContactLookupRequest,
  DesktopMessagingContactLookupResponse,
  DesktopSettingsSecretWriteResponse,
  DesktopSettingsWriteResponse,
  OpenDesktopApplicationRequest,
  OpenDesktopApplicationResponse,
  PeerApplicationWorkspaceRequest,
  ReadDesktopApplicationsRequest,
  ReadDesktopApplicationsResponse,
  OpenMarkdownFileViewerRequest,
  OpenMarkdownFileViewerResponse,
  OpenPathRequest,
  OpenPathResponse,
  ReadMarkdownFileRequest,
  SaveMarkdownCopyRequest,
  SavedMarkdownCopy,
  ReadMarkdownFileResponse,
  ReadHtmlPreviewAssetsRequest,
  ReadHtmlPreviewAssetsResponse,
  ResolveTranscriptFilesRequest,
  ResolveTranscriptFilesResponse,
  ReadMarkdownFileViewerSnapshotRequest,
  ReadMarkdownFileViewerSnapshotResponse,
  OpenDesktopPwrAgentProfileRequest,
  OpenDesktopPwrAgentProfileResponse,
  ReorderDesktopPwrAgentProfilesRequest,
  ReorderDesktopPwrAgentProfilesResponse,
  SetDesktopPwrAgentProfileMenuVisibilityRequest,
  SetDesktopPwrAgentProfileMenuVisibilityResponse,
  ReadDesktopSettingsRequest,
  ManagedCodexTrackLookup,
  ReadDesktopSettingsResponse,
  DesktopTokenMiserUsage,
  DesktopSettingsRuntimeChangedEvent,
  ReadDesktopConfigBootstrapResponse,
  ReadDesktopFullAccessPolicyResponse,
  ReadDesktopMessagingSettingsResponse,
  InspectCodeSignaturesRequest,
  InspectCodeSignaturesResponse,
  PickGhCommandResponse,
  PickGitCommandResponse,
  ManagedGitActionRequest,
  ManagedGitActionResponse,
  RefreshDesktopCodexDiscoveryRequest,
  ApiKeyMutationResponse,
  CreateApiKeyRequest,
  DeleteApiKeyRequest,
  PromoteLegacyApiKeyRequest,
  RotateApiKeyRequest,
  TestApiKeyRequest,
  TestApiKeyResponse,
  UpdateApiKeyRequest,
  SetCodexModelProviderApiKeyRequest,
  SetCodexModelProviderApiKeyResponse,
  TestCodexModelProviderRequest,
  ReplaceDesktopSettingsSecretRequest,
  SettingsCredentialTestKind,
  SettingsCredentialTestRequest,
  LineRichMenuSetupRequest,
  LineRichMenuSetupResponse,
  SettingsCredentialTestResult,
  InspectDiscordThreadPermissionsRequest,
  InspectDiscordThreadPermissionsResponse,
  ListDiscordThreadPermissionChannelsRequest,
  ListDiscordThreadPermissionChannelsResponse,
  OpenDiscordThreadPermissionRequest,
  OpenDiscordThreadPermissionResponse,
  OpenSlackAppMessagesResponse,
  OpenSlackAppSettingsResponse,
  SlackCreateAppRequest,
  SlackCreateAppResponse,
  ActivateGraduatedBootstrapProfileRequest,
  ActivateGraduatedBootstrapProfileResponse,
  DesktopBootInfo,
  GraduateDesktopBootstrapConfigToProfileRequest,
  GraduateDesktopBootstrapConfigToProfileResponse,
  SetDesktopPwrAgentProfileCodexProfileRequest,
  SetDesktopPwrAgentProfileCodexProfileResponse,
  WaitForDesktopProfileAliveRequest,
  WaitForDesktopProfileAliveResponse,
  WriteDesktopSecretsToProfileRequest,
  WriteDesktopSecretsToProfileResponse,
  SetDefaultDesktopPwrAgentProfileRequest,
  SetDefaultDesktopPwrAgentProfileResponse,
  StartDesktopCodexAuthProfileLoginRequest,
  StartDesktopCodexAuthProfileLoginResponse,
  ForgeHostDiscoverySnapshot,
  GithubEnterpriseDiscovery,
  WriteDesktopSettingsConfigRequest,
} from "@pwragent/shared/contracts/settings";
import type {
  CodexAppServerRestartResult,
  CodexAppServerRestartStatus,
  ListBackendsRequest,
  ListBackendsResponse,
  ListAcpAgentSettingsRequest,
  ListAcpAgentSettingsResponse,
  CancelProviderCatalogRefreshRequest,
  ProviderCatalogRefreshState,
  ReadProviderCatalogRefreshResponse,
  AcknowledgeAcpAgentUpdateRequest,
  AcknowledgeAcpAgentUpdateResponse,
} from "@pwragent/shared/contracts/backend";
import type {
  DesktopThreadArchiveSweepStatus,
  DesktopAutomaticArchiveRetiredNotice,
} from "@pwragent/shared/thread-archive-policy";
import type {
  ThreadMaintenanceApplyRequest,
  ThreadMaintenanceRules,
  ThreadMaintenanceRun,
  ThreadMaintenanceScan,
  ThreadMaintenanceScanProgress,
  ThreadMaintenanceScanStep,
} from "@pwragent/shared/thread-maintenance";
import type {
  CancelFederationPairingRequest,
  CancelFederationPairingResponse,
  CheckFederationRoutesRequest,
  CheckFederationRoutesResponse,
  ClaimFederationPairingRequest,
  ClaimFederationPairingResponse,
  ConfigureFederationTailscaleRequest,
  ConfigureFederationTailscaleResponse,
  FederationPairClaimProgressEvent,
  FederationPairingDeepLinkPayload,
  FederationPairingEvent,
  ListFederationPairCandidatesRequest,
  ListFederationPairCandidatesResponse,
  OpenFederationTailscaleLinkRequest,
  OpenFederationTailscaleLinkResponse,
  ReadFederationPairingRequest,
  ReadFederationPairingResponse,
  StartFederationPairingRequest,
  StartFederationPairingResponse,
  UpdateFederationPairingRequest,
  UpdateFederationPairingResponse,
  OpenFederationWindowRequest,
  OpenFederationWindowResponse,
  ReadFederationActivityRequest,
  ReadFederationActivityResponse,
  ReadFederationHealthRequest,
  ReadFederationHealthResponse,
  ReadFederationInstanceLoadRequest,
  ReadFederationInstanceLoadResponse,
  ReadFederationDiagnosticsRequest,
  ReadFederationDiagnosticsResponse,
  ReadOutpostHostPolicyRequest,
  ReadOutpostHostPolicyResponse,
  ReadOutpostModelProxiesResponse,
  SetOutpostModelProxyPlaceholderRequest,
  SetOutpostModelProxyPlaceholderResponse,
  TriggerOutpostUpdateRequest,
  TriggerOutpostUpdateResponse,
  ReadFederationPinImpactRequest,
  ReadFederationPinImpactResponse,
  ReadFederationTailscaleStatusRequest,
  ReadFederationTailscaleStatusResponse,
  ResetFederationEnrollmentRequest,
  ResetFederationEnrollmentResponse,
  SetFederationPeerRoleRequest,
  SetFederationPeerRoleResponse,
  RevokeFederationPeerRequest,
  RevokeFederationPeerResponse,
  SetFederationEventSubscriptionsRequest,
  SetFederationEventSubscriptionsResponse,
  WatchFederatedDirectorySetRequest,
  WatchFederatedDirectorySetResponse,
  GenerateFederationInviteRequest,
  GenerateFederationInviteResponse,
  ImportFederationInviteRequest,
  ImportFederationInviteResponse,
} from "@pwragent/shared/contracts/federation";
import type {
  SearchMessagingSendersRequest,
  SearchMessagingSendersResponse,
  ApproveMessagingPairingRequest,
  ApproveMessagingPairingResponse,
  ClearMessagingDefaultAgentRequest,
  ClearMessagingDefaultAgentResponse,
  GenerateMessagingPairingTokenRequest,
  GenerateMessagingPairingTokenResponse,
  GetMessagingActivitySummaryResponse,
  InboundPreviewMessage,
  ListInboundTopicsRequest,
  ListTelegramConnectionConversationsRequest,
  ListTelegramConnectionConversationsResponse,
  ListInboundTopicsResponse,
  ListMessagingActivityRequest,
  ListMessagingActivityResponse,
  ListMessagingPairingRequestsRequest,
  ListMessagingPairingRequestsResponse,
  ListMessagingRoutesResponse,
  StartInboundPreviewRequest,
  StartInboundPreviewResponse,
  StopInboundPreviewRequest,
  GetMessagingPlatformStatusesRequest,
  MessagingPairingEntry,
  MessagingPlatformStatus,
  MessagingPlatformStatusEvent,
  RejectMessagingPairingRequest,
  RevokeTelegramPairingGrantRequest,
  RejectMessagingPairingResponse,
  ResetMessagingToolUpdateBindingsRequest,
  ResetMessagingToolUpdateBindingsResponse,
  SetMessagingEnabledRequest,
  SetMessagingEnabledResponse,
  SetMessagingDefaultAgentRequest,
  SetMessagingDefaultAgentResponse,
  UnbindMessagingThreadRequest,
  UnbindMessagingThreadResponse,
} from "@pwragent/shared/contracts/messaging";
import type { SetCelestialIconRequest, SetCelestialIconResponse } from "@pwragent/shared/contracts/celestial";
import type {
  SetFederationShortNameRequest,
  SetFederationShortNameResponse,
} from "@pwragent/shared/contracts/federation-short-names";
import type {
  ReadStarMapArrangementResponse,
  ReadStarMapWorkspaceResponse,
  SetStarMapCardPositionRequest,
  OpenStarMapManagerRequest,
  OpenStarMapManagerResponse,
  StarMapIntakeResponse,
  WriteStarMapWorkspaceRequest,
} from "@pwragent/shared/contracts/star-map";
import type {
  OpenStarMapWindowRequest,
  StarMapCommand,
  StarMapCommandResult,
  StarMapViewSnapshot,
} from "@pwragent/shared/contracts/star-map-tools";
import type {
  SetProjectForgeAutomationRequest,
  SetProjectForgeAutomationResponse,
  ListProjectHeldWakeupsRequest,
  ListProjectHeldWakeupsResponse,
  ResolveProjectHeldWakeupsRequest,
  ResolveProjectHeldWakeupsResponse,
} from "@pwragent/shared/project-forge-automation";
import type {
  ReadRbacPolicyResponse,
  ReadRbacKnownSubjectsResponse,
  WriteRbacRoleRequest,
  WriteRbacRoleResponse,
  DeleteRbacRoleRequest,
  DeleteRbacRoleResponse,
  WriteRbacAttachmentRequest,
  WriteRbacAttachmentResponse,
  DeleteRbacAttachmentRequest,
  DeleteRbacAttachmentResponse,
  SetRbacEnforcedRequest,
  SetRbacEnforcedResponse,
} from "@pwragent/shared/contracts/rbac";
import type {
  ListCodexEnvironmentFilesRequest,
  ListCodexEnvironmentFilesResponse,
  ListCodexEnvironmentProjectsResponse,
  ReadCodexEnvironmentDocumentRequest,
  ReadCodexEnvironmentDocumentResponse,
  SaveCodexEnvironmentDocumentRequest,
  SaveCodexEnvironmentDocumentResponse,
} from "@pwragent/shared/contracts/codex-environment-editor";
import type {
  ClearComposerDraftRequest,
  ClearComposerDraftResponse,
  ListComposerDraftLatestRequest,
  ListSentComposerDraftsRequest,
  ListSentComposerDraftsResponse,
  ListComposerDraftLatestResponse,
  ListComposerDraftRecoveryCandidatesRequest,
  ListComposerDraftRecoveryCandidatesResponse,
  RecordComposerDraftHistoryRequest,
  RecordComposerDraftHistoryResponse,
  SaveComposerDraftRequest,
  SaveComposerDraftResponse,
} from "@pwragent/shared/contracts/composer-drafts";
import type {
  OpenSubAgentTranscriptWindowRequest,
  OpenSubAgentTranscriptWindowResponse,
} from "@pwragent/shared/contracts/subagent-transcript";
import type {
  CodexModelProviderTestResult,
  CodexModelProviderImportScan,
} from "@pwragent/shared/codex-model-providers";
import type { NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import type { SubmitServerRequestDispatchRequest } from "../../../shared/questionnaire-answer-images";
import type { StarMapIntakeDispatchRequest } from "../../../shared/star-map-intake";
import type { RuntimeIdentity } from "../../../shared/runtime-identity";
import type { WindowPointerSnapshot } from "../../../shared/window-pointer";
import type { WindowShowThreadRequest } from "../../../shared/window-show-thread";
import type { AppMenuTopLevel, AppMenuPopupRequest } from "../../../shared/app-menu";
import type { WindowControlAction, WindowOpenMainViewRequest } from "../../../shared/ipc";
import type {
  AppChangelogDocument,
  AppLogEntry,
  AppLogSnapshot,
  AppLicenseDocument,
  AppLicenseDocumentKind,
  AppMetadata,
  AppUpdateCancelResult,
  AppUpdateCheckResult,
  AppUpdateInstallProgress,
  AppUpdateInstallResult,
  AppUpdateNoticeAgent,
  AppUpdateNoticeAgentIdentity,
  AppUpdateReleaseVersions,
  AppUpdateStatus,
} from "../../../shared/app-metadata";

export type DesktopApi = Partial<NativeVoiceApi> & {
  remoteProject?: import("@pwragent/shared/contracts/remote-projects").InvokeRemoteProject;
  readThreadGoal?: (threadId: string) => Promise<import("@pwragent/shared/contracts/thread-goal").ThreadGoalState>;
  setThreadGoal?: (threadId: string, objective: string, confirmedObjective?: string) => Promise<import("@pwragent/shared/contracts/thread-goal").ThreadGoalState>;
  pauseThreadGoal?: (threadId: string) => Promise<import("@pwragent/shared/contracts/thread-goal").ThreadGoalState>;
  resumeThreadGoal?: (threadId: string) => Promise<import("@pwragent/shared/contracts/thread-goal").ThreadGoalState>;
  clearThreadGoal?: (threadId: string, confirmedObjective?: string) => Promise<import("@pwragent/shared/contracts/thread-goal").ThreadGoalState>;
  cancelThreadGoalActivation?: (threadId: string) => Promise<import("@pwragent/shared/contracts/thread-goal").ThreadGoalState>;
  replayFixtureActive?: boolean;
  copyText?: (text: string) => Promise<void>;
  copyRichText?: (payload: { text: string; html: string }) => Promise<void>;
  readTranscriptImage?: (url: string) => Promise<{ dataBase64: string; mimeType: string }>;
  listMcpConnections?: (request?: ListMcpConnectionsRequest) => Promise<ListMcpConnectionsResponse>;
  /** This machine's connection changes only; a federation viewer hears none. */
  onMcpConnectionsChanged?: (
    callback: (event: McpConnectionsChangedEvent) => void,
  ) => () => void;
  createMcpConnection?: (
    request: CreateMcpConnectionRequest,
  ) => Promise<CreateMcpConnectionResponse>;
  authorizeMcpConnection?: (
    request: AuthorizeMcpConnectionRequest,
  ) => Promise<AuthorizeMcpConnectionResponse>;
  submitMcpAuthorizationCallback?: (
    request: SubmitMcpAuthorizationCallbackRequest,
  ) => Promise<SubmitMcpAuthorizationCallbackResponse>;
  cancelMcpConnectionAuthorization?: (
    request: CancelMcpConnectionAuthorizationRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  disconnectMcpConnection?: (
    request: DisconnectMcpConnectionRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  removeMcpConnection?: (
    request: RemoveMcpConnectionRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  updateMcpConnection?: (
    request: UpdateMcpConnectionRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  probeMcpConnection?: (
    request: ProbeMcpConnectionRequest,
  ) => Promise<ProbeMcpConnectionResponse>;
  resolveMcpConnectionIcons?: (
    request?: ResolveMcpConnectionIconsRequest,
  ) => Promise<ResolveMcpConnectionIconsResponse>;
  /** Start a local command once, read its tools, and stop it. Saves nothing. */
  testMcpStdioConnection?: (
    request: TestMcpStdioConnectionRequest,
  ) => Promise<TestMcpStdioConnectionResponse>;
  /** The GitHub CLI sign-in and whether github-mcp-server is installed. Saves nothing. */
  inspectGithubMcpSetup?: (
    request?: InspectGithubMcpSetupRequest,
  ) => Promise<InspectGithubMcpSetupResponse>;
  /** Sign in to GitHub's MCP server, read its tools and skills, and disconnect. Saves nothing. */
  testGithubMcpConnection?: (
    request: TestGithubMcpConnectionRequest,
  ) => Promise<TestGithubMcpConnectionResponse>;
  /** Read-only scan of local agent CLI MCP configs; secret values stay in main. */
  scanAgentMcpConfigs?: (
    request?: ScanAgentMcpConfigsRequest,
  ) => Promise<ScanAgentMcpConfigsResponse>;
  /** Copy a discovered external CLI server into PwrAgent; secrets move directly into the vault. */
  copyAgentMcpConfig?: (
    request: CopyAgentMcpConfigRequest,
  ) => Promise<CopyAgentMcpConfigResponse>;
  /** Batch-copy discovered external CLI servers in a single read-only config scan. */
  copyAgentMcpConfigs?: (
    request: CopyAgentMcpConfigsRequest,
  ) => Promise<CopyAgentMcpConfigsResponse>;
  setMcpConnectionEnabled?: (
    request: SetMcpConnectionEnabledRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  setMcpConnectionSelectForNewThreads?: (
    request: SetMcpConnectionSelectForNewThreadsRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  setMcpConnectionToolApproval?: (
    request: SetMcpConnectionToolApprovalRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  setMcpConnectionProjectToolApproval?: (
    request: SetMcpConnectionProjectToolApprovalRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  /** Checks a pasted Boat API key and stores it encrypted on this machine. */
  connectBoat?: (request: ConnectBoatRequest) => Promise<MutateMcpConnectionResponse>;
  /** Starts a Boat sign-in; the status carries the code Boat's page asks for. */
  startBoatSignIn?: (method: BoatSignInMethod) => Promise<MutateMcpConnectionResponse>;
  cancelBoatSignIn?: () => Promise<MutateMcpConnectionResponse>;
  /** Opens Boat's page for the sign-in in flight, once the code is copied. */
  openBoatSignInPage?: () => Promise<MutateMcpConnectionResponse>;
  /** A thread's Boat sandboxes with what each has cost. This machine only. */
  listThreadBoatSandboxes?: (
    request: ListThreadBoatSandboxesRequest,
  ) => Promise<ListThreadBoatSandboxesResponse>;
  /** Stops or deletes one, or closes a tunnel into one; answers the list as it then stands. */
  changeThreadBoatSandbox?: (
    request: ChangeThreadBoatSandboxRequest,
  ) => Promise<ListThreadBoatSandboxesResponse>;
  setBoatSandboxPolicy?: (
    request: SetBoatSandboxPolicyRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  setBoatCleanupOnPrClose?: (
    request: SetBoatCleanupOnPrCloseRequest,
  ) => Promise<MutateMcpConnectionResponse>;
  openBoatLink?: (target: BoatLinkTarget) => Promise<OpenBoatLinkResponse>;
  setLinearPasteImages?: (request: SetLinearPasteImagesRequest) => Promise<void>;
  /** Images in text pasted from Linear, read through a Linear connection. */
  fetchLinearPastedImages?: (
    request: FetchLinearPastedImagesRequest,
  ) => Promise<FetchLinearPastedImagesResponse>;
  listMcpConnectionTools?: (
    request: ListMcpConnectionToolsRequest,
  ) => Promise<ListMcpConnectionToolsResponse>;
  /** Whether a local IPC connection has a session bearer token stored. */
  readMcpIpcBearerTokenState?: (
    request: ReadMcpIpcBearerTokenStateRequest,
  ) => Promise<ReadMcpIpcBearerTokenStateResponse>;
  setThreadMcpConnections?: (
    request: SetThreadMcpConnectionsRequest,
  ) => Promise<SetThreadMcpConnectionsResponse>;
  readThreadMcpConnections?: (
    request: ReadThreadMcpConnectionsRequest,
  ) => Promise<SetThreadMcpConnectionsResponse>;
  describeThreadMcpConnections?: (
    request: DescribeThreadMcpConnectionsRequest,
  ) => Promise<DescribeThreadMcpConnectionsResponse>;
  readPwrSnapConnectionStatus?: (
    request?: ReadPwrSnapConnectionStatusRequest,
  ) => Promise<PwrSnapConnectionStatus>;
  connectPwrSnap?: () => Promise<ConnectPwrSnapResponse>;
  openPwrSnap?: () => Promise<OpenPwrSnapResponse>;
  openPwrSnapDownload?: () => Promise<OpenPwrSnapResponse>;
  readPwrGitConnectionStatus?: () => Promise<PwrGitConnectionStatus>;
  connectPwrGit?: () => Promise<ConnectPwrGitResponse>;
  openPwrGit?: () => Promise<OpenPwrGitResponse>;
  openPwrGitDownload?: () => Promise<OpenPwrGitResponse>;
  readPwrSuiteInstaller?: (app: PwrSuiteAppId) => Promise<PwrSuiteInstallerState>;
  startPwrSuiteDownload?: (app: PwrSuiteAppId) => Promise<PwrSuiteInstallerState>;
  cancelPwrSuiteDownload?: (app: PwrSuiteAppId) => Promise<PwrSuiteInstallerState>;
  openPwrSuiteInstaller?: (
    app: PwrSuiteAppId,
  ) => Promise<PwrSuiteInstallerActionResult>;
  revealPwrSuiteInstaller?: (
    app: PwrSuiteAppId,
  ) => Promise<PwrSuiteInstallerActionResult>;
  onPwrSuiteInstaller?: (
    callback: (state: PwrSuiteInstallerState) => void,
  ) => () => void;
  getRuntimeIdentity?: () => Promise<RuntimeIdentity>;
  /** Whether the one-time "new threads start with Full Access" upgrade notice is pending. */
  readLaunchpadAccessNoticePending?: () => Promise<boolean>;
  /** Closes the upgrade notice for good, optionally applying Keep Auto or Use Full Access everywhere. */
  dismissLaunchpadAccessNotice?: (request?: {
    choice?: "keep-auto" | "use-full-access-everywhere";
  }) => Promise<void>;
  readAppMetadata?: () => Promise<AppMetadata>;
  readLicenseDocument?: (
    kind: AppLicenseDocumentKind,
  ) => Promise<AppLicenseDocument>;
  readChangelogDocument?: () => Promise<AppChangelogDocument>;
  openChangelogWindow?: () => Promise<void>;
  openThirdPartyNoticesWindow?: () => Promise<void>;
  readAppLogSnapshot?: () => Promise<AppLogSnapshot>;
  setAppLogDebugCollectionEnabled?: (
    enabled: boolean,
  ) => Promise<AppLogSnapshot>;
  openAppLogWindow?: () => Promise<void>;
  onAppLogEntry?: (callback: (entry: AppLogEntry) => void) => () => void;
  checkForAppUpdates?: () => Promise<AppUpdateCheckResult>;
  listAppUpdateNoticeAgents?: () => Promise<AppUpdateNoticeAgent[]>;
  setAppUpdateNoticeAgent?: (request: AppUpdateNoticeAgentIdentity & { enabled: boolean }) => Promise<boolean>;
  readAppUpdateStatus?: () => Promise<AppUpdateStatus>;
  readAppUpdateReleaseVersions?: () => Promise<AppUpdateReleaseVersions>;
  onAppUpdateStatus?: (callback: (status: AppUpdateStatus) => void) => () => void;
  /** Only an app-menu check reports here — see the channel's own comment. */
  onAppUpdateCheckResult?: (
    callback: (result: AppUpdateCheckResult) => void,
  ) => () => void;
  cancelAppUpdateDownload?: () => Promise<AppUpdateCancelResult>;
  rearmHotCpuProfile?: (request: RearmHotCpuProfileRequest) => Promise<boolean>;
  listRearmableHotCpuProfiles?: () => Promise<HotCpuRearmableCapture[]>;
  onHotCpuFinalCaptureFailed?: (callback: (event: HotCpuFinalCaptureFailedEvent) => void) => () => void;
  onMainProcessError?: (callback: (event: MainProcessErrorEvent) => void) => () => void;
  onHotCpuPostCap?: (callback: (event: HotCpuPostCapEvent) => void) => () => void;
  onHotCpuProfileCaptured?: (
    callback: (event: HotCpuProfileCapturedEvent) => void,
  ) => () => void;
  installAppUpdate?: () => Promise<AppUpdateInstallResult>;
  cancelAppUpdateInstall?: () => Promise<boolean>;
  readAppUpdateInstallProgress?: () => Promise<AppUpdateInstallProgress | null>;
  onAppUpdateInstallProgress?: (
    callback: (progress: AppUpdateInstallProgress | null) => void,
  ) => () => void;
  listAutomations?: (
    request?: ListAutomationsRequest,
  ) => Promise<ListAutomationsResponse>;
  createAutomation?: (
    request: CreateAutomationRequest,
  ) => Promise<AutomationMutationResponse>;
  updateAutomation?: (
    request: UpdateAutomationRequest,
  ) => Promise<AutomationMutationResponse>;
  deleteAutomation?: (
    request: AutomationIdRequest,
  ) => Promise<AutomationMutationResponse>;
  pauseAutomation?: (
    request: AutomationIdRequest,
  ) => Promise<AutomationMutationResponse>;
  resumeAutomation?: (
    request: AutomationIdRequest,
  ) => Promise<AutomationMutationResponse>;
  runAutomationNow?: (
    request: AutomationIdRequest,
  ) => Promise<RunAutomationNowResponse>;
  listAutomationRuns?: (
    request: ListAutomationRunsRequest,
  ) => Promise<ListAutomationRunsResponse>;
  searchAutomationSenders?: (
    request: SearchMessagingSendersRequest,
  ) => Promise<SearchMessagingSendersResponse>;
  allocateAutomationWorkspace?: () => Promise<{ path: string }>;
  listAutomationReplayCandidates?: (
    request: ListAutomationReplayCandidatesRequest,
  ) => Promise<ListAutomationReplayCandidatesResponse>;
  replayAutomationInbound?: (
    request: ReplayAutomationInboundRequest,
  ) => Promise<RunAutomationNowResponse>;
  openAutomationRunWindow?: (
    request: OpenAutomationRunWindowRequest,
  ) => Promise<{ opened: true }>;
  getAutomationRunArtifact?: (
    request: GetAutomationRunArtifactRequest,
  ) => Promise<GetAutomationRunArtifactResponse>;
  listAutomationLoadIssues?: () => Promise<ListAutomationLoadIssuesResponse>;
  /** Whether this instance runs scheduled automations or another one does. */
  readAutomationSchedulingStatus?: () => Promise<AutomationSchedulingStatus>;
  onAutomationSchedulingStatus?: (
    callback: (status: AutomationSchedulingStatus) => void,
  ) => () => void;
  /** Draft an automation task prompt from a plain-language description. */
  draftAutomationPrompt?: (
    request: DraftAutomationPromptRequest,
  ) => Promise<DraftAutomationPromptResponse>;
  listPwrAgentProfiles?: () => Promise<ListDesktopPwrAgentProfilesResponse>;
  openPwrAgentProfile?: (
    request: OpenDesktopPwrAgentProfileRequest,
  ) => Promise<OpenDesktopPwrAgentProfileResponse>;
  createPwrAgentProfile?: (
    request: CreateDesktopPwrAgentProfileRequest,
  ) => Promise<CreateDesktopPwrAgentProfileResponse>;
  setDefaultPwrAgentProfile?: (
    request: SetDefaultDesktopPwrAgentProfileRequest,
  ) => Promise<SetDefaultDesktopPwrAgentProfileResponse>;
  deletePwrAgentProfile?: (
    request: DeleteDesktopPwrAgentProfileRequest,
  ) => Promise<DeleteDesktopPwrAgentProfileResponse>;
  setPwrAgentProfileCodexProfile?: (
    request: SetDesktopPwrAgentProfileCodexProfileRequest,
  ) => Promise<SetDesktopPwrAgentProfileCodexProfileResponse>;
  /** Rejects a stale order: one that does not name exactly the current set. */
  reorderPwrAgentProfiles?: (
    request: ReorderDesktopPwrAgentProfilesRequest,
  ) => Promise<ReorderDesktopPwrAgentProfilesResponse>;
  setPwrAgentProfileMenuVisibility?: (
    request: SetDesktopPwrAgentProfileMenuVisibilityRequest,
  ) => Promise<SetDesktopPwrAgentProfileMenuVisibilityResponse>;
  /** Graduate ONLY the bootstrap profile's `config.toml` to the
   *  target real profile (theme, density, messaging acknowledgment,
   *  etc). Does NOT graduate secrets — call `writeSecretsToProfile`
   *  separately for those. The wizard's Finish path calls
   *  `writeSecretsToProfile` THEN this IPC; reversing the order
   *  strands secrets in `.bootstrap/`. No-op when the main process
   *  isn't in bootstrap mode (safe to call unconditionally). */
  graduateBootstrapConfigToProfile?: (
    request: GraduateDesktopBootstrapConfigToProfileRequest,
  ) => Promise<GraduateDesktopBootstrapConfigToProfileResponse>;
  /** Transition the running bootstrap process in-place into the graduated
   *  real profile (tearing down `.bootstrap/`, opening the profile's state and
   *  services, and reloading the main window), avoiding a second Electron
   *  process and keeping `pnpm dev` alive. */
  activateGraduatedBootstrapProfile?: (
    request: ActivateGraduatedBootstrapProfileRequest,
  ) => Promise<ActivateGraduatedBootstrapProfileResponse>;
  /** Write secrets directly to a specific profile's keychain. The
   *  wizard uses this on Finish to graduate in-memory secret values
   *  (messaging tokens and related credentials) to the operator's chosen
   *  profile without stranding them in `.bootstrap/state.db`. */
  writeSecretsToProfile?: (
    request: WriteDesktopSecretsToProfileRequest,
  ) => Promise<WriteDesktopSecretsToProfileResponse>;
  /** Returns the boot decision + state mode so the wizard can pick
   *  the right entry point (full first-run vs. slim "set up `foo`?"
   *  confirmation for a CLI/env-named missing profile). */
  getBootInfo?: () => Promise<DesktopBootInfo>;
  /** Quit the application. Used by the wizard's bootstrap-named
   *  confirmation step when the operator declines to set up the
   *  requested profile. */
  quitApp?: () => Promise<void>;
  readQuitBlockerQueue?: () => Promise<QuitBlockerQueueSnapshot>;
  revealQuitBlocker?: (
    request: RevealQuitBlockerRequest,
  ) => Promise<RevealQuitBlockerResponse>;
  /** Wait for another PwrAgent process to be alive on a target
   *  profile. The wizard's graduation path uses this to delay its
   *  own quit until the new profile's window has fully loaded —
   *  critical in dev mode where the Vite dev server dies with the
   *  bootstrap process. */
  waitForProfileAlive?: (
    request: WaitForDesktopProfileAliveRequest,
  ) => Promise<WaitForDesktopProfileAliveResponse>;
  threadServices?: (request: ServiceUiRequest) => Promise<ServiceUiResponse>;
  openFederationWindow?: (
    request: OpenFederationWindowRequest,
  ) => Promise<OpenFederationWindowResponse>;
  openAllMachinesWindow?: () => Promise<{ opened: boolean; windowId: number }>;
  readFederationActivity?: (request?: ReadFederationActivityRequest) => Promise<ReadFederationActivityResponse>;
  setFederationTrafficCapture?: (enabled: boolean) => Promise<ReadFederationActivityResponse>;
  resetFederationActivity?: () => Promise<ReadFederationActivityResponse>;
  setFederationEnabled?: (enabled: boolean) => Promise<ReadFederationActivityResponse>;
  openFederationActivity?: () => Promise<void>;
  setFederationActivityTopmost?: (enabled: boolean) => Promise<boolean>;
  readOutpostHostPolicy?: (request: ReadOutpostHostPolicyRequest) => Promise<ReadOutpostHostPolicyResponse>;
  readOutpostModelProxies?: () => Promise<ReadOutpostModelProxiesResponse>;
  reconcileOutpostModelProxies?: (options?: { retry: boolean }) => Promise<ReadOutpostModelProxiesResponse>;
  setOutpostModelProxyPlaceholder?: (
    request: SetOutpostModelProxyPlaceholderRequest,
  ) => Promise<SetOutpostModelProxyPlaceholderResponse>;
  triggerOutpostUpdate?: (
    request: TriggerOutpostUpdateRequest,
  ) => Promise<TriggerOutpostUpdateResponse>;
  readFederationHealth?: (
    request?: ReadFederationHealthRequest,
  ) => Promise<ReadFederationHealthResponse>;
  /** Copy or move a thread this instance owns to a peer, with its Git workspace. */
  handoffThreadToInstance?: (
    request: HandoffInstanceThreadRequest,
  ) => Promise<HandoffInstanceThreadResult>;
  /** Cancels a handoff this window started, while it can still be taken back. */
  cancelThreadHandoff?: (request: CancelThreadHandoffRequest) => Promise<void>;
  /** Asks a handoff held by a dropped connection to reconnect now. */
  retryThreadHandoffNow?: (request: RetryThreadHandoffNowRequest) => Promise<void>;
  /** Stops the source turn a send waits on, and sends a transcript digest instead. */
  stopThreadHandoffWait?: (request: StopThreadHandoffWaitRequest) => Promise<void>;
  /** Progress of handoffs this window started. Returns an unsubscribe. */
  onThreadHandoffProgress?: (
    callback: (progress: ThreadHandoffProgress) => void,
  ) => () => void;
  /** Starts Move Work to Another Machine. Refused while one is running. */
  startThreadEvacuation?: (request: StartThreadEvacuationRequest) => Promise<ThreadEvacuationSnapshot>;
  /** Stops what has not reached the receiver. Moved threads stay moved. */
  cancelThreadEvacuation?: (request: ThreadEvacuationIdRequest) => Promise<void>;
  retryFailedThreadEvacuation?: (request: ThreadEvacuationIdRequest) => Promise<ThreadEvacuationSnapshot>;
  /** The current or last run, or null. */
  readThreadEvacuation?: () => Promise<ThreadEvacuationSnapshot | null>;
  /** Every change to a run. Returns an unsubscribe. */
  onThreadEvacuationUpdated?: (callback: (snapshot: ThreadEvacuationSnapshot) => void) => () => void;
  /** Main asks this window to open Move Work to Another Machine (quit dialog, app menu). */
  onOpenEvacuation?: (
    callback: (request: { quitWhenDone?: boolean; targetInstanceId?: string }) => void,
  ) => () => void;
  /**
   * Copy a file from this machine to the owner of a remote thread, for a
   * composer attachment. Resolves with the owner's path to the copy.
   */
  pushComposerFile?: (
    request: PushComposerFileRequest,
  ) => Promise<PushComposerFileResult>;
  cancelComposerFilePush?: (
    request: CancelComposerFilePushRequest,
  ) => Promise<void>;
  onComposerFilePushProgress?: (
    callback: (progress: ComposerFilePushProgress) => void,
  ) => () => void;
  /** On-demand load poll for Star Map health indicators. Omitted or
   *  local instanceId samples locally; a remote id rides the
   *  short-timeout `backend.getLoadStatus` federation RPC. `load` is
   *  absent when the instance did not answer — degrade to no
   *  indicator, never an error. */
  readFederationInstanceLoad?: (
    request?: ReadFederationInstanceLoadRequest,
  ) => Promise<ReadFederationInstanceLoadResponse>;
  readFederationDiagnostics?: (
    request?: ReadFederationDiagnosticsRequest,
  ) => Promise<ReadFederationDiagnosticsResponse>;
  generateFederationInvite?: (
    request?: GenerateFederationInviteRequest,
  ) => Promise<GenerateFederationInviteResponse>;
  importFederationInvite?: (
    request: ImportFederationInviteRequest,
  ) => Promise<ImportFederationInviteResponse>;
  setFederationPeerRole?: (request: SetFederationPeerRoleRequest) => Promise<SetFederationPeerRoleResponse>;
  revokeFederationPeer?: (
    request: RevokeFederationPeerRequest,
  ) => Promise<RevokeFederationPeerResponse>;
  resetFederationEnrollment?: (
    request?: ResetFederationEnrollmentRequest,
  ) => Promise<ResetFederationEnrollmentResponse>;
  readFederationPinImpact?: (
    request: ReadFederationPinImpactRequest,
  ) => Promise<ReadFederationPinImpactResponse>;
  readFederationTailscaleStatus?: (
    request?: ReadFederationTailscaleStatusRequest,
  ) => Promise<ReadFederationTailscaleStatusResponse>;
  configureFederationCloudflare?: (
    request: import("@pwragent/shared/contracts/federation-cloudflare").CloudflareSetupRequest,
  ) => Promise<import("@pwragent/shared/contracts/federation-cloudflare").CloudflareSetupStatus>;
  configureFederationDirectConnections?: (
    request: import("@pwragent/shared/contracts/federation-direct-connections").FederationDirectConnectionsRequest,
  ) => Promise<import("@pwragent/shared/contracts/federation-direct-connections").FederationDirectConnectionsStatus>;
  configureFederationTailscale?: (
    request: ConfigureFederationTailscaleRequest,
  ) => Promise<ConfigureFederationTailscaleResponse>;
  openFederationTailscaleLink?: (
    request: OpenFederationTailscaleLinkRequest,
  ) => Promise<OpenFederationTailscaleLinkResponse>;
  startFederationPairing?: (
    request?: StartFederationPairingRequest,
  ) => Promise<StartFederationPairingResponse>;
  updateFederationPairing?: (
    request: UpdateFederationPairingRequest,
  ) => Promise<UpdateFederationPairingResponse>;
  cancelFederationPairing?: (
    request?: CancelFederationPairingRequest,
  ) => Promise<CancelFederationPairingResponse>;
  readFederationPairing?: (
    request?: ReadFederationPairingRequest,
  ) => Promise<ReadFederationPairingResponse>;
  listFederationPairCandidates?: (
    request?: ListFederationPairCandidatesRequest,
  ) => Promise<ListFederationPairCandidatesResponse>;
  claimFederationPairing?: (
    request: ClaimFederationPairingRequest,
  ) => Promise<ClaimFederationPairingResponse>;
  checkFederationRoutes?: (
    request?: CheckFederationRoutesRequest,
  ) => Promise<CheckFederationRoutesResponse>;
  onFederationPairingEvent?: (
    callback: (event: FederationPairingEvent) => void,
  ) => () => void;
  onFederationPairClaimProgress?: (
    callback: (event: FederationPairClaimProgressEvent) => void,
  ) => () => void;
  consumeFederationPairingDeepLink?: () => Promise<{
    payload: FederationPairingDeepLinkPayload | null;
  }>;
  onFederationPairingDeepLink?: (
    callback: (payload: FederationPairingDeepLinkPayload) => void,
  ) => () => void;
  setCelestialIcon?: (
    request: SetCelestialIconRequest,
  ) => Promise<SetCelestialIconResponse>;
  setFederationShortName?: (
    request: SetFederationShortNameRequest,
  ) => Promise<SetFederationShortNameResponse>;
  setFederationEventSubscriptions?: (
    request: SetFederationEventSubscriptionsRequest,
  ) => Promise<SetFederationEventSubscriptionsResponse>;
  /** See `WatchFederatedDirectorySetResponse`. */
  watchFederatedDirectorySet?: (
    request: WatchFederatedDirectorySetRequest,
  ) => Promise<WatchFederatedDirectorySetResponse>;
  readStarMapArrangement?: () => Promise<ReadStarMapArrangementResponse>;
  setStarMapCardPosition?: (
    request: SetStarMapCardPositionRequest,
  ) => Promise<ReadStarMapArrangementResponse>;
  readStarMapWorkspace?: () => Promise<ReadStarMapWorkspaceResponse>;
  writeStarMapWorkspace?: (
    request: WriteStarMapWorkspaceRequest,
  ) => Promise<ReadStarMapWorkspaceResponse>;
  dispatchStarMapIntake?: (
    request: StarMapIntakeDispatchRequest,
  ) => Promise<StarMapIntakeResponse>;
  /**
   * Push the Star Map's on-screen state to the main process for the
   * `read_star_map_view` Agent tool. Cloud membership, overflow, selection
   * and the camera exist only here, so an Agent asked about "that thread"
   * has no other source.
   */
  publishStarMapView?: (snapshot: StarMapViewSnapshot) => Promise<void>;
  /** Resolve (creating on first use) the Star Map manager thread. */
  openStarMapManager?: (
    request: OpenStarMapManagerRequest,
  ) => Promise<OpenStarMapManagerResponse>;
  /**
   * Commands an Agent tool sends the map, such as flying the camera. Each
   * one is answered exactly once through `resolveStarMapCommand`.
   */
  onStarMapCommand?: (
    callback: (command: StarMapCommand) => void,
  ) => () => void;
  resolveStarMapCommand?: (result: StarMapCommandResult) => Promise<void>;
  /**
   * Spawns or focuses the dedicated Federation Star Map window, and flies it
   * to `instanceId` once that instance is drawn.
   */
  openStarMapWindow?: (request?: OpenStarMapWindowRequest) => Promise<void>;
  /** From the Star Map window: focus the main window and open a thread there. */
  openStarMapThreadInMainWindow?: (
    request: WindowShowThreadRequest,
  ) => Promise<void>;
  /** From the Star Map window: focus the main window without navigating. */
  focusMainWindowFromStarMap?: () => Promise<void>;
  ping?: () => string;
  listSkills?: (
    request?: AppServerListSkillsRequest
  ) => Promise<AppServerListSkillsResponse>;
  getPrActivity?: () => Promise<PrActivitySnapshot>;
  /** Decisions visible to a local thread, and the batches it ran. */
  readDecisionsRail?: (request: DecisionsRailThreadRequest) => Promise<DecisionsRailSnapshot>;
  /** A local thread's running and error-stopped batches, for the strip above the composer. */
  readActiveDecisionBatches?: (request: DecisionsRailThreadRequest) => Promise<DecisionsRailActiveBatches>;
  /** One page of a batch's finished items. */
  readDecisionsRailBatch?: (request: DecisionsRailBatchRequest) => Promise<DecisionsRailBatchPage>;
  /** Stop (requests in flight finish) or Cancel (they are aborted) a running batch. */
  actOnDecisionsRailBatch?: (request: DecisionsRailBatchActionRequest) => Promise<DecisionsRailBatchActionResult>;
  /** Opens the batch's JSONL results file; main resolves the path from the batch id. */
  openDecisionsRailResults?: (request: DecisionsRailOpenResultsRequest) => Promise<DecisionsRailOpenResultsResult>;
  /** The profile-scope decisions, for Settings → AI Providers → Decisions. */
  readProfileDecisions?: () => Promise<DecisionsProfileList>;
  /** Deletes one profile-scope decision; a thread's own decisions are refused. */
  deleteProfileDecision?: (request: DecisionsProfileDeleteRequest) => Promise<DecisionsProfileDeleteResult>;
  searchResearch?: (request: ResearchSearchRequest) => Promise<ResearchSearchPage>;
  readResearchItem?: (request: ResearchItemReadRequest) => Promise<ResearchItemContext>;
  updateResearchItem?: (request: ResearchWorkRequest) => Promise<ResearchItemContext>;
  /** The thread's run summaries, or only `runId`'s. No items and no journal. */
  researchSnapshot?: (request: ResearchSnapshotRequest) => Promise<ResearchSnapshot>;
  /** The run's state and the items changed since a revision. A missing method leaves the panel unavailable. */
  researchChanges?: (request: ResearchChangesRequest) => Promise<ResearchChanges>;
  /** One page of a run's journal, newest first. */
  readResearchEvents?: (request: ResearchEventsRequest) => Promise<ResearchEventPage>;
  researchHarnessStatus?: (request: ResearchThreadRequest) => Promise<ResearchHarnessStatus>;
  checkResearchHarness?: (request: ResearchThreadRequest) => Promise<ResearchHarnessCheck>;
  reconcileResearchHarness?: (request: ResearchHarnessReconcileRequest) => Promise<ResearchUpdateReceipt>;
  revealResearchHarnessConfig?: () => Promise<void>;
  /** Settings: check the saved bridge with `hello` only. No thread, no model call, nothing written. */
  checkResearchHarnessBridge?: () => Promise<ResearchHarnessCheck>;
  /** Settings: the system file picker for the bridge program. Empty when cancelled. */
  pickResearchHarnessBridge?: () => Promise<{ path?: string }>;
  /** Settings: the MathOS teams the stored Platform key can open, on the saved origin. */
  listMathosTeams?: () => Promise<MathosTeamsResult>;
  /** New run: the saved MathOS team's swarms (each session's running or latest), read-only. */
  listMathosSwarms?: (request?: ResearchMathosSwarmsRequest) => Promise<MathosSwarmsResult>;
  researchProfileRuns?: (request?: ResearchProfileRunsQuery) => Promise<ResearchProfileRunsPage>;
  openResearchWindow?: (request?: { runId?: string }) => Promise<void>;
  onResearchWindowSelect?: (callback: (runId: string) => void) => () => void;
  startResearchHarness?: (request: ResearchHarnessRequest) => Promise<ResearchUpdateReceipt>;
  prepareResearch?: (request: PrepareResearchRequest) => Promise<{ intentId: string }>;
  withdrawResearch?: (thread: ResearchThreadRequest) => Promise<void>;
  updateResearch?: (request: ResearchUpdateRequest) => Promise<ResearchUpdateReceipt>;
  openResearchEvidence?: (request: ResearchEvidenceRequest) => Promise<OpenPathResponse>;
  /** Decision provider readiness for Research setup and run views. */
  readResearchDecisionsStatus?: () => Promise<DecisionProvidersReadiness>;
  /** Run-scoped decisions and all member decision batches for one research run. */
  readResearchDecisions?: (request: ResearchDecisionsRequest) => Promise<ResearchDecisionsSnapshot>;
  /** One page of a decision batch belonging to a member of a research run. */
  readResearchDecisionBatch?: (request: ResearchDecisionBatchRequest) => Promise<DecisionsRailBatchPage>;
  /** Stop or cancel a running decision batch belonging to a member of a research run. */
  actOnResearchDecisionBatch?: (request: ResearchDecisionBatchActionRequest) => Promise<DecisionsRailBatchActionResult>;
  /** Open the JSONL results file for a decision batch belonging to a member of a research run. */
  openResearchDecisionResults?: (request: ResearchDecisionOpenResultsRequest) => Promise<DecisionsRailOpenResultsResult>;
  onResearchChanged?: (callback: (change: ResearchChange) => void) => () => void;
  getPrAutoDispatchBudgetStatus?: () => Promise<PrAutoDispatchBudgetStatus>;
  resumePrAutoDispatchBudget?: () => Promise<PrAutoDispatchBudgetStatus>;
  getCodexRestartStatus?: () => Promise<CodexAppServerRestartStatus>;
  restartCodex?: () => Promise<CodexAppServerRestartResult>;
  /** This machine's quiet-restart gate. Local windows only. */
  getRestartGateStatus?: () => Promise<RestartGateStatus>;
  /** Start every waiting restart continuation and held work now. */
  releaseRestartGate?: () => Promise<RestartGateStatus>;
  getThreadArchiveSweepStatus?: () => Promise<DesktopThreadArchiveSweepStatus>;
  /** Resolves with the status of the finished sweep, joining a running one. */
  runThreadArchiveSweep?: () => Promise<DesktopThreadArchiveSweepStatus>;
  /** Whether to tell this profile, once, that the hourly sweep no longer archives threads. */
  getAutomaticArchiveRetiredNotice?: () => Promise<DesktopAutomaticArchiveRetiredNotice>;
  dismissAutomaticArchiveRetiredNotice?: () => Promise<void>;
  /** Read-only scan for the Thread maintenance dialog. Changes nothing. */
  scanThreadMaintenance?: (request?: {
    rules?: Partial<ThreadMaintenanceRules>;
    projectKey?: string;
    /** The steps to read. Absent: every step. */
    steps?: ThreadMaintenanceScanStep[];
    /** Idle days for this scan's hibernate step only. Settings keep theirs. */
    hibernateIdleDays?: number;
    /** Set to hear this scan's progress through onThreadMaintenanceScanProgress. */
    progressId?: string;
  }) => Promise<ThreadMaintenanceScan>;
  /** Starts a run of selections from one scan. Resolves once it starts;
   * progress and the result arrive through onThreadMaintenanceRunChanged. */
  applyThreadMaintenance?: (request: ThreadMaintenanceApplyRequest) => Promise<ThreadMaintenanceRun>;
  getThreadMaintenanceRun?: () => Promise<ThreadMaintenanceRun | null>;
  /** Stops after the item in progress. Nothing already done is undone. */
  stopThreadMaintenance?: () => Promise<void>;
  readThread?: (
    request: AppServerReadThreadRequest
  ) => Promise<AppServerReadThreadResponse>;
  manageThreadDependencies?: (
    request: import("@pwragent/shared/contracts/thread-dependencies").ManageThreadDependenciesRequest,
  ) => Promise<import("@pwragent/shared/contracts/thread-dependencies").ManageThreadDependenciesResponse>;
  /** List, read the history of, or stop the PR watches that wake local threads. */
  manageThreadPrWatches?: (
    request: import("@pwragent/shared/contracts/thread-pr-watches").ThreadPrWatchesRequest,
  ) => Promise<import("@pwragent/shared/contracts/thread-pr-watches").ThreadPrWatchesResponse>;
  /** On-demand metadata list of GitHub Pull Request Artifacts (never returns raw HTML bodies). */
  listPullRequestArtifacts?: (
    request: import("@pwragent/shared/contracts/pull-request-artifacts").ListPullRequestArtifactsRequest,
  ) => Promise<import("@pwragent/shared/contracts/pull-request-artifacts").ListPullRequestArtifactsResponse>;
  /** Publish a completed PwrAgent code-review Markdown summary to a GitHub PR's Artifacts tab. */
  publishPullRequestReviewArtifact?: (
    request: import("@pwragent/shared/contracts/pull-request-artifacts").PublishReviewArtifactRequest,
  ) => Promise<import("@pwragent/shared/contracts/pull-request-artifacts").PublishReviewArtifactResponse>;
  /** List or stop what will wake a thread later, on the instance that owns it. */
  manageThreadPendingWakes?: (
    request: import("@pwragent/shared/contracts/thread-pending-wakes").ThreadPendingWakesRequest,
  ) => Promise<import("@pwragent/shared/contracts/thread-pending-wakes").ThreadPendingWakesResponse>;
  scriptWorkbench?: import("@pwragent/shared/script-workbench").ScriptWorkbenchApi;
  workflow?: (request: import("@pwragent/shared/workflow-setup").WorkflowDesktopRequest) => Promise<unknown>;
  dreaming?: (request: import("@pwragent/shared/automation-savings").DreamingRequest) =>
    Promise<import("@pwragent/shared/automation-savings").DreamingResult>;
  readDreamingSchedule?: () => Promise<import("@pwragent/shared/automation-savings").DreamingSchedule | undefined>;
  readDreamingSchedules?: () => Promise<import("@pwragent/shared/automation-savings").DreamingSchedules>;
  readAutomationSavings?: (request: import("@pwragent/shared/automation-savings").SavingsRequest) =>
    Promise<import("@pwragent/shared/automation-savings").AutomationSavingsSummary>;
  readUsageActivity?: (request: ReadUsageActivityRequest) => Promise<ReadUsageActivityResponse>;
  /** Stored totals for a local thread and every sub-thread under it. */
  readThreadFamilyPricing?: (request: ReadThreadFamilyPricingRequest) => Promise<ReadThreadFamilyPricingResponse>;
  analyzeUsageActivity?: (request: AnalyzeUsageActivityRequest) => Promise<AnalyzeUsageActivityResponse>;
  /** Spawns or focuses the dedicated Usage Activity window, on a provider's limits when named. */
  openUsageActivity?: (request?: import("@pwragent/shared/contracts/usage-activity").OpenUsageActivityRequest) => Promise<void>;
  /** In the Usage Activity window: another surface asked to focus a provider's limits. */
  onUsageActivityFocusProvider?: (callback: (provider: string) => void) => () => void;
  /** From the Usage Activity window: focus the main window and open a thread there. */
  openUsageThreadInMainWindow?: (request: WindowShowThreadRequest) => Promise<void>;
  /** From a window serving a peer: focus the main window and open one of this machine's threads. */
  openThreadInMainWindow?: (request: WindowShowThreadRequest) => Promise<void>;
  inspectTokenMiserOutput?: (
    request: InspectTokenMiserOutputRequest,
  ) => Promise<InspectTokenMiserOutputResponse>;
  analyzeThreadToolHistory?: (
    request: AnalyzeThreadToolHistoryRequest,
  ) => Promise<AnalyzeThreadToolHistoryResponse>;
  getThreadFileDiff?: (
    request: GetThreadFileDiffRequest,
  ) => Promise<GetThreadFileDiffResponse>;
  persistThreadUsageActivity?: (
    request: PersistThreadUsageActivityRequest,
  ) => Promise<PersistThreadUsageActivityResponse>;
  archiveThread?: (
    request: ArchiveThreadRequest
  ) => Promise<ArchiveThreadResponse>;
  resolveMissingCodexThreads?: (
    request: ResolveMissingCodexThreadsRequest
  ) => Promise<ResolveMissingCodexThreadsResponse>;
  restoreThread?: (
    request: RestoreThreadRequest
  ) => Promise<RestoreThreadResponse>;
  listThreadMigrationSources?: () => Promise<ListThreadMigrationSourcesResponse>;
  listThreadMigrationSourceThreads?: (
    request: ListThreadMigrationSourceThreadsRequest,
  ) => Promise<ListThreadMigrationSourceThreadsResponse>;
  startThreadMigration?: (
    request: StartThreadMigrationRequest,
  ) => Promise<StartThreadMigrationResponse>;
  retryThreadMigration?: (
    request: RetryThreadMigrationRequest,
  ) => Promise<StartThreadMigrationResponse>;
  archiveWorktree?: (
    request: ArchiveWorktreeRequest
  ) => Promise<ArchiveWorktreeResponse>;
  restoreWorktree?: (
    request: RestoreWorktreeRequest
  ) => Promise<RestoreWorktreeResponse>;
  handoffThreadWorkspace?: (
    request: HandoffThreadWorkspaceRequest
  ) => Promise<HandoffThreadWorkspaceResponse>;
  recreateThreadWorktree?: (
    request: RecreateThreadWorktreeRequest
  ) => Promise<RecreateThreadWorktreeResponse>;
  moveThreadToMainCheckout?: (
    request: MoveThreadToMainCheckoutRequest
  ) => Promise<MoveThreadToMainCheckoutResponse>;
  readThreadWorktreeLock?: (
    request: ReadThreadWorktreeLockRequest
  ) => Promise<ReadThreadWorktreeLockResponse>;
  removeLockedThreadWorktrees?: (
    request: RemoveLockedThreadWorktreesRequest
  ) => Promise<RemoveLockedThreadWorktreesResponse>;
  renameThread?: (
    request: RenameThreadRequest
  ) => Promise<RenameThreadResponse>;
  listPendingThreadStarts?: () => Promise<AppServerPendingThreadStartReport[]>;
  startThread?: (request: StartThreadRequest) => Promise<StartThreadResponse>;
  forkThread?: (request: ForkThreadRequest) => Promise<ForkThreadResponse>;
  startReview?: (request: StartReviewRequest) => Promise<StartReviewResponse>;
  compactThread?: (
    request: CompactThreadRequest
  ) => Promise<CompactThreadResponse>;
  readMcpApp?: (request: ReadMcpAppRequest) => Promise<ReadMcpAppResponse>;
  callMcpAppTool?: (request: CallMcpAppToolRequest) => Promise<unknown>;
  listThreadMcpServers?: (
    request: ListThreadMcpServersRequest,
  ) => Promise<ListThreadMcpServersResponse>;
  reloadCodexMcpConfig?: (
    request: ReloadCodexMcpConfigRequest,
  ) => Promise<ReloadCodexMcpConfigResponse>;
  listCodexMcpServers?: (
    request?: ListCodexMcpServersRequest,
  ) => Promise<ListCodexMcpServersResponse>;
  reloadCodexMcpServers?: (
    request: ReloadCodexMcpServersRequest,
  ) => Promise<ReloadCodexMcpServersResponse>;
  signInThreadMcpServer?: (request: SignInThreadMcpServerRequest) => Promise<void>;
  startCodexMcpServerLogin?: (
    request: StartCodexMcpServerLoginRequest,
  ) => Promise<StartCodexMcpServerLoginResponse>;
  removeCodexMcpServer?: (
    request: RemoveCodexMcpServerRequest,
  ) => Promise<RemoveCodexMcpServerResponse>;
  startTurn?: (request: StartTurnRequest) => Promise<StartTurnResponse>;
  /** Replies to a local thread no composer shows: start, steer or queue. */
  submitThreadReply?: (
    request: SubmitThreadReplyRequest,
  ) => Promise<SubmitThreadReplyResponse>;
  readQueuedTurn?: (
    request: ReadQueuedTurnRequest,
  ) => Promise<ReadQueuedTurnResponse>;
  cancelQueuedTurn?: (
    request: CancelQueuedTurnRequest,
  ) => Promise<CancelQueuedTurnResponse>;
  releaseQueuedTurn?: (
    request: ReleaseQueuedTurnRequest,
  ) => Promise<ReleaseQueuedTurnResponse>;
  controlThreadTurnRecovery?: (
    request: ControlThreadTurnRecoveryRequest,
  ) => Promise<ControlThreadTurnRecoveryResponse>;
  moveQueuedTurn?: (
    request: MoveQueuedTurnRequest,
  ) => Promise<MoveQueuedTurnResponse>;
  setQueuedTurnPaused?: (
    request: SetQueuedTurnPausedRequest,
  ) => Promise<SetQueuedTurnPausedResponse>;
  listThreadTodos?: (
    request?: ListThreadTodosRequest,
  ) => Promise<ListThreadTodosResponse>;
  listThreadReviews?: (request?: ListThreadReviewsRequest) => Promise<{ reviews: ThreadReview[] }>;
  updateThreadReview?: (request: UpdateThreadReviewRequest) => Promise<{ review: ThreadReview }>;
  readReviewAutoFix?: (request: ReadReviewAutoFixRequest) => Promise<{ status: ReviewAutoFixStatus }>;
  disarmReviewAutoFix?: (
    request: DisarmReviewAutoFixRequest,
  ) => Promise<{ disarmed: boolean; status: ReviewAutoFixStatus }>;
  resolveThreadTodo?: (
    request: ResolveThreadTodoRequest,
  ) => Promise<ThreadTodoMutationResponse>;
  resolveThreadTodosBatch?: (
    request: ResolveThreadTodoBatchRequest,
  ) => Promise<ResolveThreadTodoBatchResponse>;
  /** Merge or start-thread; start_review runs through the composer instead. */
  runThreadTodoAction?: (
    request: RunThreadTodoActionRequest,
  ) => Promise<ThreadTodoMutationResponse>;
  /** The projects a card's project menu offers. */
  listThreadTodoProjects?: (request?: ListThreadTodoProjectsRequest) => Promise<ListThreadTodoProjectsResponse>;
  /** The environments a handoff card can start with on one instance. */
  listThreadTodoDispatchEnvironments?: (
    request: ListThreadTodoDispatchEnvironmentsRequest,
  ) => Promise<ListThreadTodoDispatchEnvironmentsResponse>;
  /** The operator's pick from a card's project menu. */
  /** A start card's Access pick, stored on the card's owner. */
  setThreadTodoAccess?: (
    request: SetThreadTodoAccessRequest,
  ) => Promise<ThreadTodoMutationResponse>;
  setThreadTodoProject?: (
    request: SetThreadTodoProjectRequest,
  ) => Promise<ThreadTodoMutationResponse>;
  /** Ticks or unticks one step of a card's checklist. */
  setThreadTodoItemChecked?: (
    request: SetThreadTodoItemCheckedRequest,
  ) => Promise<ThreadTodoMutationResponse>;
  /**
   * Approves the GitHub deployment gate a CI approval card showed, on the
   * card's owner, after it re-reads the run. Operator clicks only.
   */
  reviewThreadTodoCiDeployment?: (
    request: ReviewThreadTodoCiDeploymentRequest,
  ) => Promise<ThreadTodoMutationResponse>;
  /** Marker event for review details; the To-do queue follows deltas instead. */
  onThreadTodosChanged?: (
    callback: (event: ThreadTodosChangedEvent) => void,
  ) => () => void;
  /** This window's open cards at a revision; `onThreadTodosDelta` follows it. */
  snapshotThreadTodos?: () => Promise<ThreadTodoFeedSnapshot>;
  onThreadTodosDelta?: (
    callback: (delta: ThreadTodoFeedDelta) => void,
  ) => () => void;
  /** Every local thread's pending requests and open async questions. */
  listOperatorRequests?: (request?: ListOperatorRequestsRequest) => Promise<ListOperatorRequestsResponse>;
  listDismissedOperatorQuestions?: (request: OperatorQuestionThreadRequest) => Promise<string[]>;
  markOperatorItemsSeen?: (request: MarkOperatorItemsSeenRequest) => Promise<void>;
  dismissOperatorQuestion?: (request: DismissOperatorQuestionRequest) => Promise<void>;
  /** Marker event; refetch with `listOperatorRequests`. */
  onOperatorRequestsChanged?: (
    callback: (event: OperatorRequestsChangedEvent) => void,
  ) => () => void;
  /**
   * Resource checkouts. Not served yet: the Resources screen and its entry
   * points stay hidden until all three exist. See
   * apps/desktop/docs/resource-checkouts-ui.md for the contract.
   */
  /** Opens or raises Resources; `focus` selects one resource there. */
  openResourceCheckoutsWindow?: (focus?: ResourceCheckoutsWindowFocus) => Promise<void>;
  openResourceCheckoutThread?: (thread: ResourceThreadRef) => Promise<void>;
  openAutomationsWindow?: (destination?: import("../../../shared/automations-window").AutomationsDestination) => Promise<void>;
  openAutomationsLink?: (link: import("../../../shared/automations-window").AutomationsLink) => Promise<void>;
  onAutomationsDestination?: (callback: (destination: import("../../../shared/automations-window").AutomationsDestination) => void) => () => void;
  openFactoryWindow?: (destination?: "dreaming") => Promise<void>;
  onFactoryDreamingLink?: (select: () => void) => () => void;
  /**
   * Factory window: open a Settings section in the main window. `{ tracker,
   * returnState }` connects that tracker, holding Factory's place so Settings
   * can offer the way back; `{ destination }` opens that section (Director
   * voice) with no way back.
   */
  openFactorySettings?: (request: FactoryOpenSettingsRequest) => Promise<void>;
  /** Main window: the Factory place Settings' "Back to Factory" bar returns to. */
  readFactorySettingsReturn?: () => Promise<FactoryReturnState | null>;
  /** Main window: return to Factory (`true`) or forget the way back (`false`). */
  completeFactorySettingsReturn?: (returnToFactory: boolean) => Promise<void>;
  /** Factory window: the place to restore after a Settings detour, exactly once. */
  takeFactorySettingsRestore?: () => Promise<FactoryReturnState | null>;
  /** Main says a Settings place is ready for this already-open Factory window to take. */
  onFactorySettingsRestoreReady?: (callback: () => void) => () => void;
  listFactoryProjects?: () => Promise<FactoryProjectOption[]>;
  mergeFactoryPullRequest?: (request: FactoryMergeRequest) => Promise<FactoryMergeResult>;
  listFactoryQueueSnoozes?: () => Promise<FactoryQueueSnoozeRecord[]>;
  snoozeFactoryPullRequest?: (request: FactoryQueueSnoozeRequest) => Promise<FactoryQueueSnoozeRecord>;
  unsnoozeFactoryPullRequest?: (request: FactoryQueueUnsnoozeRequest) => Promise<{ removed: boolean }>;
  markFactoryPullRequestReady?: (request: FactoryPullRequestAction) => Promise<FactoryReadyResult>;
  readFactoryProjectsBatch?: (request: FactoryProjectsBatchRequest) => Promise<FactoryProjectsBatchResult>;
  searchFactoryRemotePullRequests?: (request: FactoryRemotePrSearchRequest) => Promise<FactoryRemotePrSearchResult>;
  readFactoryProject?: (request: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
  readFactoryLocalItems?: (request: FactoryReadLocalItemsRequest) => Promise<FactoryLocalItem[]>;
  advanceFactoryLocalStep?: (request: FactoryAdvanceLocalStepRequestPayload) => Promise<FactoryAdvanceLocalStepResultPayload>;
  runFactoryLaunchUxAction?: (request: FactoryLaunchUxActionRequestPayload) => Promise<FactoryLaunchUxActionResultPayload>;
  openFactoryLocalPullRequest?: (request: FactoryOpenLocalPrRequestPayload) => Promise<FactoryOpenLocalPrResultPayload>;
  factoryPublicationHandback?: (
    request: import("@pwragent/shared/factory-workflow").FactoryPublicationHandbackRequest,
  ) => Promise<import("@pwragent/shared/factory-workflow").FactoryPublicationHandbackResponse>;
  controlFactoryThreadContinuation?: (
    request: FactoryControlThreadContinuationRequest,
  ) => Promise<FactoryControlThreadContinuationResult>;
  listFactoryProjectSkills?: (request: FactoryListProjectSkillsRequestPayload) => Promise<FactoryProjectSkillsResponse>;
  factoryProjectSetup?: (request: FactoryProjectSetupRequest) => Promise<FactoryProjectSetupSnapshot>;
  readFactoryWorkflowLibrary?: () => Promise<FactoryWorkflowLibrarySnapshot>;
  readFactoryPortfolios?: () => Promise<import("@pwragent/shared/factory-portfolio").DreamingPortfolios>;
  saveFactoryWorkflowLibrary?: (library: FactoryWorkflowLibrarySnapshot) => Promise<FactoryWorkflowLibrarySnapshot>;
  readFactoryFederationPolicies?: (
    request: import("@pwragent/shared/factory-refinery").FactoryReadFederationPoliciesRequest,
  ) => Promise<import("@pwragent/shared/factory-refinery").FactoryReadFederationPoliciesResponse>;
  setFactoryPeerAutopilotMode?: (
    request: import("@pwragent/shared/factory-refinery").FactoryViewerSetPeerAutopilotModeRequest,
  ) => Promise<import("@pwragent/shared/factory-refinery").FactorySetPeerAutopilotModeResponse>;
  setFactoryRefineryHost?: (
    request: import("@pwragent/shared/factory-refinery").FactoryViewerSetRefineryHostRequest,
  ) => Promise<import("@pwragent/shared/factory-refinery").FactoryViewerSetRefineryHostResponse>;
  factoryAutopilot?: <C extends FactoryAutopilotCommand>(request: C) => Promise<FactoryAutopilotCommandResult<C>>;
  factoryFleet?: (
    request: import("@pwragent/shared/factory-fleet").FactoryFleetCommand,
  ) => Promise<import("@pwragent/shared/factory-fleet").FactoryFleetCommandResult>;
  factoryDeliveryLoop?: (request: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopSnapshot>;
  readFactoryLinearScopeOptions?: (teamKey?: string) => Promise<FactoryLinearScopeOptions>;
  readFactoryAtlassianScopeOptions?: (site?: string) => Promise<FactoryAtlassianScopeOptions>;
  readFactoryStageHistory?: (reference: string) => Promise<import("@pwragent/shared/factory-workflow").FactoryWorkflowRun | undefined>;
  openFactoryThread?: (reference: string) => Promise<void>;
  onFactoryUiCommand?: (
    callback: (command: import("@pwragent/shared/contracts/factory-tools").FactoryUiCommand) => void,
  ) => () => void;
  reportFactoryUiCommandResult?: (
    result: import("@pwragent/shared/contracts/factory-tools").FactoryUiCommandResult,
  ) => Promise<void>;
  readResourceCheckouts?: () => Promise<ResourceCheckoutsSnapshot>;
  /** Marker event; re-read with `readResourceCheckouts`. */
  onResourceCheckoutsChanged?: (
    callback: (event: ResourceCheckoutsChangedEvent) => void,
  ) => () => void;
  /** The Resources window only: the operator asked to see this resource. */
  onResourceCheckoutsFocus?: (callback: (focus: ResourceCheckoutsWindowFocus) => void) => () => void;
  performResourceCheckoutAction?: (
    request: ResourceCheckoutActionRequest,
  ) => Promise<ResourceCheckoutActionResult>;
  listScheduledThreadActions?: (
    request?: ListScheduledThreadActionsRequest,
    consumerId?: string,
  ) => Promise<ListScheduledThreadActionsResponse>;
  createScheduledThreadAction?: (
    request: CreateScheduledThreadActionRequest,
  ) => Promise<ScheduledThreadActionMutationResponse>;
  updateScheduledThreadAction?: (
    request: UpdateScheduledThreadActionRequest,
  ) => Promise<ScheduledThreadActionMutationResponse>;
  cancelScheduledThreadAction?: (
    request: ScheduledThreadActionIdRequest,
  ) => Promise<ScheduledThreadActionMutationResponse>;
  /** Read, dismiss or cancel the agent notices of this window's owner. */
  manageAgentNotifications?: (
    request: import("@pwragent/shared/contracts/scheduled-thread-actions").ManageAgentNotificationsRequest,
  ) => Promise<import("@pwragent/shared/contracts/scheduled-thread-actions").ManageAgentNotificationsResponse>;
  /** A peer's agent notices changed; read the window's notices again. */
  onAgentNotificationsChanged?: (callback: () => void) => () => void;
  sendScheduledThreadActionNow?: (
    request: ScheduledThreadActionIdRequest,
  ) => Promise<ScheduledThreadActionMutationResponse>;
  stopThread?: (request: StopThreadRequest) => Promise<void>;
  interruptTurn?: (
    request: InterruptTurnRequest
  ) => Promise<InterruptTurnResponse>;
  dismissFailedSubAgents?: (
    request: DismissFailedSubAgentsRequest,
  ) => Promise<DismissFailedSubAgentsResponse>;
  stopSubAgent?: (
    request: StopSubAgentRequest,
  ) => Promise<StopSubAgentResponse>;
  steerTurn?: (request: SteerTurnRequest) => Promise<SteerTurnResponse>;
  previewThreadRewind?: (
    request: PreviewThreadRewindRequest,
  ) => Promise<PreviewThreadRewindResponse>;
  rewindThread?: (
    request: RewindThreadRequest,
  ) => Promise<RewindThreadResponse>;
  undoThreadRewind?: (
    request: UndoThreadRewindRequest,
  ) => Promise<UndoThreadRewindResponse>;
  isClaudeResumeSessionMissing?: (request: { threadId: string }) => Promise<boolean>;
  /** A Claude thread whose session Claude Code deleted continues in a new one. */
  continueClaudeThreadInNewSession?: (
    request: { threadId: string },
  ) => Promise<{ threadId: string }>;
  /** Run Claude Code's own sign-in on this machine. */
  signInClaude?: () => Promise<void>;
  /** Abort an in-flight Claude Code sign-in process on this machine. */
  cancelClaudeSignIn?: () => Promise<void>;
  /** Claude Code's interactive LLM gateway sign-in on this machine. */
  claudeGateway?: (request: ClaudeGatewayRequest) => Promise<ClaudeGatewayResponse>;
  setThreadExecutionMode?: (
    request: SetThreadExecutionModeRequest
  ) => Promise<SetThreadExecutionModeResponse>;
  queueThreadExecutionMode?: (
    request: QueueThreadExecutionModeRequest,
  ) => Promise<QueueThreadExecutionModeResponse>;
  cancelThreadExecutionModeQueue?: (
    request: CancelThreadExecutionModeQueueRequest,
  ) => Promise<CancelThreadExecutionModeQueueResponse>;
  setAcpSessionRuntimeOption?: (
    request: SetAcpSessionRuntimeOptionRequest,
  ) => Promise<SetAcpSessionRuntimeOptionResponse>;
  setThreadModelSettings?: (
    request: SetThreadModelSettingsRequest
  ) => Promise<SetThreadModelSettingsResponse>;
  applyThreadModelMigration?: (
    request: ApplyThreadModelMigrationRequest
  ) => Promise<ApplyThreadModelMigrationResponse>;
  turnOffCodexFastEverywhere?: (
  ) => Promise<TurnOffCodexFastEverywhereResponse>;
  checkThreadBranchDrift?: (
    request: CheckThreadBranchDriftRequest
  ) => Promise<CheckThreadBranchDriftResponse>;
  updateThreadExpectedBranch?: (
    request: UpdateThreadExpectedBranchRequest
  ) => Promise<UpdateThreadExpectedBranchResponse>;
  retainThreadBranchDrift?: (
    request: RetainThreadBranchDriftRequest
  ) => Promise<RetainThreadBranchDriftResponse>;
  materializeDirectoryLaunchpad?: (
    request: MaterializeDirectoryLaunchpadRequest
  ) => Promise<MaterializeDirectoryLaunchpadResponse>;
  manageLaunchpadCreation?: (request: LaunchpadCreationRequest) => Promise<LaunchpadCreationResponse>;
  runCodexEnvironmentAction?: (
    request: RunCodexEnvironmentActionRequest,
  ) => Promise<RunCodexEnvironmentActionResponse>;
  listBackgroundTerminals?: (request: ListBackgroundTerminalsRequest) => Promise<ListBackgroundTerminalsResponse>;
  terminateBackgroundTerminal?: (request: TerminateBackgroundTerminalRequest) => Promise<TerminateBackgroundTerminalResponse>;
  approveGuardianDeniedAction?: (
    request: ApproveGuardianDeniedActionRequest,
  ) => Promise<ApproveGuardianDeniedActionResponse>;
  readCodexTokenMiserHookConsent?: (options?: ReadCodexTokenMiserHookConsent) => Promise<CodexTokenMiserHookConsent | null>;
  decideCodexTokenMiserHookConsent?: (
    id: string,
    decision: "approve" | "continue",
  ) => Promise<CodexTokenMiserHookConsent | null>;
  listCodexHooks?: (
    request?: ListCodexHooksRequest,
  ) => Promise<ListCodexHooksResponse>;
  stopCodexEnvironmentAction?: (
    request: StopCodexEnvironmentActionRequest,
  ) => Promise<StopCodexEnvironmentActionResponse>;
  setCodexThreadEnvironment?: (
    request: SetCodexThreadEnvironmentRequest,
  ) => Promise<SetCodexThreadEnvironmentResponse>;
  listCodexEnvironmentProjects?: () => Promise<ListCodexEnvironmentProjectsResponse>;
  listCodexEnvironmentFiles?: (
    request: ListCodexEnvironmentFilesRequest,
  ) => Promise<ListCodexEnvironmentFilesResponse>;
  readCodexEnvironmentDocument?: (
    request: ReadCodexEnvironmentDocumentRequest,
  ) => Promise<ReadCodexEnvironmentDocumentResponse>;
  saveCodexEnvironmentDocument?: (
    request: SaveCodexEnvironmentDocumentRequest,
  ) => Promise<SaveCodexEnvironmentDocumentResponse>;
  submitServerRequest?: (
    request: SubmitServerRequestDispatchRequest
  ) => Promise<SubmitServerRequestResponse>;
  trustCodexProject?: (
    request: TrustCodexProjectRequest,
  ) => Promise<TrustCodexProjectResponse>;
  getLatestCodexConfigWarning?: () => Promise<LatestCodexConfigWarningResponse>;
  getNavigationSnapshot?: (
    request?: GetNavigationSnapshotRequest
  ) => Promise<NavigationSnapshot>;
  readCollection?: (request: Uint8Array) => Promise<Pwf3IpcResult<Uint8Array>>;
  describePwf3Thread?: (request: Uint8Array) => Promise<Pwf3IpcResult<Uint8Array>>;
  getNavigationQueryPage?: (
    request: NavigationQueryRequest,
    consumerId?: string,
  ) => Promise<NavigationQueryPage>;
  getNavigationProjectProof?: (view: string, token: string) => Promise<readonly string[] | undefined>;
  releaseNavigationQuery?: (consumerId: string) => Promise<void>;
  releaseNavigationAttentionView?: (request: NavigationAttentionViewReleaseRequest) => Promise<void>;
  markNavigationDirectorySeen?: (request: MarkNavigationDirectorySeenRequest) => Promise<MarkNavigationDirectorySeenResponse>;
  removeNavigationDirectory?: (request: RemoveNavigationDirectoryRequest) => Promise<RemoveNavigationDirectoryResponse>;
  setProjectCheckoutGroup?: (request: SetProjectCheckoutGroupRequest) => Promise<void>;
  preflightMoveProject?: (request: MoveProjectPreflightRequest) => Promise<MoveProjectPreflightResponse>;
  moveProject?: (request: MoveProjectRequest) => Promise<MoveProjectResponse>;
  getNavigationLaunchpadConfig?: (
    request: NavigationLaunchpadConfigRequest,
    consumerId?: string,
  ) => Promise<NavigationLaunchpadConfigResponse>;
  getNavigationSelectedDetail?: (
    request: NavigationSelectedDetailRequest,
    consumerId?: string,
  ) => Promise<NavigationSelectedDetailResponse>;
  getNavigationQueueProjection?: (
    request: NavigationQueueProjectionRequest,
    consumerId?: string,
  ) => Promise<NavigationQueueProjection>;
  getNavigationSnapshotTransport?: (
    request: GetNavigationSnapshotTransportRequest,
  ) => Promise<NavigationSnapshotTransportResponse>;
  onNavigationMentionSourcesChanged?: (
    callback: () => void,
  ) => () => void;
  setNavigationResumeState?: (state: NavigationResumeState) => Promise<void>;
  setNavigationBrowseMode?: (
    request: SetNavigationBrowseModeRequest,
  ) => Promise<SetNavigationBrowseModeResponse>;
  setPinnedGroupCollapsed?: (
    request: SetPinnedGroupCollapsedRequest,
  ) => Promise<SetPinnedGroupCollapsedResponse>;
  listBackends?: (
    request?: ListBackendsRequest
  ) => Promise<ListBackendsResponse>;
  listAcpAgents?: (
    request?: ListAcpAgentSettingsRequest
  ) => Promise<ListAcpAgentSettingsResponse>;
  antigravitySetup?: (
    request: import("../../../shared/antigravity-setup").AntigravitySetupRequest,
  ) => Promise<import("../../../shared/antigravity-setup").AntigravitySetupResult>;
  grokSetup?: (
    request: import("../../../shared/grok-setup").GrokSetupRequest,
  ) => Promise<import("../../../shared/grok-setup").GrokSetupResult>;
  opencodeSetup?: (
    request: import("../../../shared/opencode-setup").OpenCodeSetupRequest,
  ) => Promise<import("../../../shared/opencode-setup").OpenCodeSetupResult>;
  /** Start the Settings all-provider catalog refresh, or join the one running. */
  startProviderCatalogRefresh?: () => Promise<ProviderCatalogRefreshState>;
  cancelProviderCatalogRefresh?: (
    request: CancelProviderCatalogRefreshRequest,
  ) => Promise<ReadProviderCatalogRefreshResponse>;
  readProviderCatalogRefresh?: () => Promise<ReadProviderCatalogRefreshResponse>;
  onProviderCatalogRefresh?: (
    callback: (state: ProviderCatalogRefreshState) => void,
  ) => () => void;
  acknowledgeAcpAgentUpdate?: (
    request: AcknowledgeAcpAgentUpdateRequest,
  ) => Promise<AcknowledgeAcpAgentUpdateResponse>;
  readTokenMiserUsage?: () => Promise<DesktopTokenMiserUsage>;
  discoverGithubEnterpriseAccounts?: () => Promise<GithubEnterpriseDiscovery>;
  discoverForgeHosts?: (request: {
    provider: "github" | "gitlab";
    recheck?: boolean;
  }) => Promise<ForgeHostDiscoverySnapshot>;
  managedEmbeddings?: (
    action: import("@pwragent/shared/managed-embeddings").ManagedEmbeddingAction,
  ) => Promise<import("@pwragent/shared/managed-embeddings").ManagedEmbeddingStatus | null>;
  readSettings?: (
    request?: ReadDesktopSettingsRequest
  ) => Promise<ReadDesktopSettingsResponse>;
  readConfigBootstrap?: () => Promise<ReadDesktopConfigBootstrapResponse>;
  readMessagingSettings?: () => Promise<ReadDesktopMessagingSettingsResponse>;
  readFullAccessPolicy?: () => Promise<ReadDesktopFullAccessPolicyResponse>;
  writeSettingsConfig?: (
    request: WriteDesktopSettingsConfigRequest
  ) => Promise<DesktopSettingsWriteResponse>;
  replaceSettingsSecret?: (
    request: ReplaceDesktopSettingsSecretRequest
  ) => Promise<DesktopSettingsSecretWriteResponse>;
  clearSettingsSecret?: (
    request: ClearDesktopSettingsSecretRequest
  ) => Promise<DesktopSettingsSecretWriteResponse>;
  createApiKey?: (
    request: CreateApiKeyRequest
  ) => Promise<ApiKeyMutationResponse>;
  updateApiKey?: (
    request: UpdateApiKeyRequest
  ) => Promise<ApiKeyMutationResponse>;
  rotateApiKey?: (
    request: RotateApiKeyRequest
  ) => Promise<ApiKeyMutationResponse>;
  deleteApiKey?: (
    request: DeleteApiKeyRequest
  ) => Promise<ApiKeyMutationResponse>;
  promoteLegacyApiKey?: (
    request: PromoteLegacyApiKeyRequest
  ) => Promise<ApiKeyMutationResponse>;
  testApiKey?: (
    request: TestApiKeyRequest
  ) => Promise<TestApiKeyResponse>;
  readManagedCodexTrackTags?: () => Promise<ManagedCodexTrackLookup | undefined>;
  refreshCodexDiscovery?: (
    request: RefreshDesktopCodexDiscoveryRequest
  ) => Promise<ReadDesktopSettingsResponse>;
  setCodexModelProviderApiKey?: (
    request: SetCodexModelProviderApiKeyRequest
  ) => Promise<SetCodexModelProviderApiKeyResponse>;
  testCodexModelProvider?: (
    request: TestCodexModelProviderRequest
  ) => Promise<CodexModelProviderTestResult>;
  /** Read the named saved providers' model lists again (all without names), for every window. */
  refreshCodexModelProviderCatalogs?: (request?: { providerIds?: string[] }) => Promise<void>;
  /** Providers the Codex config files Settings lists already define. */
  scanCodexModelProviderImports?: () => Promise<CodexModelProviderImportScan>;
  createCodexAuthProfile?: (
    request: CreateDesktopCodexAuthProfileRequest,
  ) => Promise<CreateDesktopCodexAuthProfileResponse>;
  startCodexAuthProfileLogin?: (
    request: StartDesktopCodexAuthProfileLoginRequest,
  ) => Promise<StartDesktopCodexAuthProfileLoginResponse>;
  cancelCodexAuthProfileLogin?: (
    request: { profile: string },
  ) => Promise<{ profile: string; cancelled: boolean }>;
  checkCodexAuthProfileStatus?: (
    request: CheckDesktopCodexAuthProfileStatusRequest,
  ) => Promise<CheckDesktopCodexAuthProfileStatusResponse>;
  /** Get started: recent project folders, and how each agent's read went. */
  discoverRecentProjects?: (
    request: DiscoverRecentProjectsRequest,
  ) => Promise<DiscoverRecentProjectsResponse>;
  /**
   * Wizard-issued signal that the operator picked a Codex profile model
   * and the deferred Codex `listThreads` probe may now run. Persists
   * `onboarding.completed = true` (idempotent) and kicks off the same
   * startup thread-list prefetch. Returns the fresh settings snapshot.
   */
  completeOnboardingCodexBootstrap?: (
    request?: CompleteOnboardingCodexBootstrapRequest,
  ) => Promise<CompleteOnboardingCodexBootstrapResponse>;
  pickGhCommand?: () => Promise<PickGhCommandResponse>;
  pickGitCommand?: () => Promise<PickGitCommandResponse>;
  /**
   * Re-probes git candidates and returns the refreshed snapshot. Startup
   * discovery is memoized, so a plain settings re-read serves the same
   * candidate list back — this is what a "Re-check", or a change to the
   * selected path, has to call to see anything new.
   */
  refreshGitDiscovery?: () => Promise<ReadDesktopSettingsResponse>;
  /**
   * Settings → Git → Updates: check for, download, cancel, choose (Use and
   * Roll back) or remove a PwrDrvr Git release. Returns the refreshed
   * snapshot, with `error` when the action did not complete.
   */
  managedGitAction?: (request: ManagedGitActionRequest) => Promise<ManagedGitActionResponse>;
  /**
   * Reads what the platform's code-signing system says about executables
   * PwrAgent runs but does not ship. Deliberately separate from discovery
   * so the probes only run for rows a settings pane is showing; results
   * are cached in the main process on the file's identity.
   */
  inspectCodeSignatures?: (
    request: InspectCodeSignaturesRequest,
  ) => Promise<InspectCodeSignaturesResponse>;
  /** Run the per-credential connection-test probe for a settings panel.
   *  Result contains parsed identity (bot username, model IDs, codex
   *  version) — never the secret itself. */
  testSettingsCredentials?: (
    request: SettingsCredentialTestRequest,
  ) => Promise<SettingsCredentialTestResult>;
  lineRichMenuSetup?: (request: LineRichMenuSetupRequest) => Promise<LineRichMenuSetupResponse>;
  /** The models a decision provider offers, read with the saved key. Runs no decision. */
  listDecisionModels?: (request: { provider: DecisionProviderId }) => Promise<DecisionModelListing>;
  /** Open Slack's create-from-manifest page or existing-app management. */
  openSlackCreateApp?: (
    request?: SlackCreateAppRequest,
  ) => Promise<SlackCreateAppResponse>;
  /** Open the connected Slack app's Basic Information page. */
  openSlackAppSettings?: () => Promise<OpenSlackAppSettingsResponse>;
  /** Open a direct message with the connected Slack app. */
  openSlackAppMessages?: () => Promise<OpenSlackAppMessagesResponse>;
  /** Start a native drag of PwrAgent's app icon file; call from `dragstart`. */
  startAppIconDrag?: () => void;
  listDiscordThreadPermissionChannels?: (
    request: ListDiscordThreadPermissionChannelsRequest,
  ) => Promise<ListDiscordThreadPermissionChannelsResponse>;
  inspectDiscordThreadPermissions?: (
    request: InspectDiscordThreadPermissionsRequest,
  ) => Promise<InspectDiscordThreadPermissionsResponse>;
  openDiscordThreadPermissionRequest?: (
    request?: OpenDiscordThreadPermissionRequest,
  ) => Promise<OpenDiscordThreadPermissionResponse>;
  /** Read the last-known credential-test result without firing a new
   *  probe. Used by the test-block primitive to render the previous
   *  status on settings-pane mount. */
  readLastSettingsCredentialTest?: (
    request: { kind: SettingsCredentialTestKind },
  ) => Promise<SettingsCredentialTestResult | undefined>;
  resolveMessagingContact?: (
    request: DesktopMessagingContactLookupRequest,
  ) => Promise<DesktopMessagingContactLookupResponse>;
  openApplication?: (
    request: OpenDesktopApplicationRequest
  ) => Promise<OpenDesktopApplicationResponse>;
  applicationWorkspaceExists?: (request: PeerApplicationWorkspaceRequest) => Promise<boolean>;
  readApplications?: (
    request: ReadDesktopApplicationsRequest
  ) => Promise<ReadDesktopApplicationsResponse>;
  openPath?: (request: OpenPathRequest) => Promise<OpenPathResponse>;
  revealPath?: (request: OpenPathRequest) => Promise<OpenPathResponse>;
  receivingFolder?: (request: ReceivingFolderRequest) => Promise<ReceivingFolderResponse>;
  /** Checks the configured worktree folder without blocking the main process. */
  checkWorktreeFolder?: () => Promise<DesktopWorktreeFolderCheck>;
  resolveTranscriptFiles?: (
    request: ResolveTranscriptFilesRequest
  ) => Promise<ResolveTranscriptFilesResponse>;
  revealSavedMarkdownCopy?: (id: string) => Promise<boolean>;
  saveMarkdownCopy?: (request: SaveMarkdownCopyRequest) => Promise<SavedMarkdownCopy | false>;
  readMarkdownFile?: (
    request: ReadMarkdownFileRequest
  ) => Promise<ReadMarkdownFileResponse>;
  listThreadArtifacts?: (
    request: ListThreadArtifactsRequest
  ) => Promise<ListThreadArtifactsResponse>;
  /** Saves a proposed plan into its local thread's working folder. */
  savePlanToWorkspace?: (
    request: SavePlanToWorkspaceRequest
  ) => Promise<SavePlanToWorkspaceResponse>;
  readHtmlPreviewAssets?: (
    request: ReadHtmlPreviewAssetsRequest
  ) => Promise<ReadHtmlPreviewAssetsResponse>;
  onHtmlPreviewNavigation?: (
    callback: (event: HtmlPreviewNavigationEvent) => void
  ) => () => void;
  openMarkdownFileViewer?: (
    request: OpenMarkdownFileViewerRequest
  ) => Promise<OpenMarkdownFileViewerResponse>;
  readMarkdownFileViewerSnapshot?: (
    request: ReadMarkdownFileViewerSnapshotRequest
  ) => Promise<ReadMarkdownFileViewerSnapshotResponse>;
  onMarkdownFileViewerSnapshotChanged?: (
    callback: (snapshot: ReadMarkdownFileViewerSnapshotResponse) => void
  ) => () => void;
  openSubAgentTranscriptWindow?: (
    request: OpenSubAgentTranscriptWindowRequest
  ) => Promise<OpenSubAgentTranscriptWindowResponse>;
  openToolOutputIncidentExplorerWindow?: (
    request: OpenToolOutputIncidentExplorerWindowRequest
  ) => Promise<OpenToolOutputIncidentExplorerWindowResponse>;
  onToolOutputIncidentExplorerRefresh?: (
    callback: (request?: OpenToolOutputIncidentExplorerWindowRequest) => void
  ) => () => void;
  showThreadFromToolOutputIncidentExplorer?: (
    request: WindowShowThreadRequest
  ) => Promise<void>;
  renameIntegratedTerminal?: (request: IntegratedTerminalRenameRequest) => Promise<void>;
  createIntegratedTerminal?: (
    request: IntegratedTerminalCreateRequest,
  ) => Promise<IntegratedTerminalCreateResponse>;
  showIntegratedTerminalContextMenu?: (
    request: IntegratedTerminalContextMenuRequest,
  ) => Promise<void>;
  writeIntegratedTerminal?: (
    request: IntegratedTerminalWriteRequest,
  ) => Promise<void>;
  resizeIntegratedTerminal?: (
    request: IntegratedTerminalResizeRequest,
  ) => Promise<void>;
  closeIntegratedTerminal?: (
    request: IntegratedTerminalCloseRequest,
  ) => Promise<void>;
  onIntegratedTerminalOutput?: (
    callback: (event: IntegratedTerminalOutputEvent) => void,
  ) => () => void;
  onIntegratedTerminalExit?: (
    callback: (event: IntegratedTerminalExitEvent) => void,
  ) => () => void;
  onIntegratedTerminalError?: (
    callback: (event: IntegratedTerminalErrorEvent) => void,
  ) => () => void;
  captureRenderingDiagnostics?: (seconds?: number) => Promise<import("../../../shared/rendering-diagnostics").RenderingCaptureResult>;
  stopRenderingDiagnostics?: () => Promise<import("../../../shared/rendering-diagnostics").RenderingCaptureResult | undefined>;
  captureHeapSnapshot?: (
    request: CaptureHeapSnapshotRequest,
  ) => Promise<{ delayMs: number }>;
  getCodexProtocolCaptureStatus?: () => Promise<CodexProtocolCaptureStatus>;
  startCodexProtocolCapture?: () => Promise<CodexProtocolCaptureStatus>;
  stopCodexProtocolCapture?: () => Promise<
    CodexProtocolCaptureResult | undefined
  >;
  /** Live Telemetry export state; `flushNow` is Send now. */
  readTelemetryExportStatus?: (
    request?: import("@pwragent/shared/otlp-export").TelemetryExportStatusRequest,
  ) => Promise<
    import("@pwragent/shared/contracts/federation-tools").ConfigureFederationObservabilityResult | undefined
  >;
  onHeapSnapshotCaptured?: (
    callback: (result: CaptureHeapSnapshotResult) => void,
  ) => () => void;
  listIntegratedTerminals?: () => Promise<IntegratedTerminalSessionSummary[]>;
  setIntegratedTerminalPanelHidden?: (
    request: IntegratedTerminalSetPanelHiddenRequest,
  ) => Promise<void>;
  onIntegratedTerminalSessions?: (
    callback: (event: IntegratedTerminalSessionsEvent) => void,
  ) => () => void;
  onIntegratedTerminalReveal?: (
    callback: (event: IntegratedTerminalRevealEvent) => void,
  ) => () => void;
  listThreads?: (
    request?: AppServerListThreadsRequest
  ) => Promise<AppServerListThreadsResponse>;
  searchThreads?: (
    request?: ThreadSearchRequest,
    onProgress?: (response: ThreadSearchResponse) => void,
  ) => Promise<ThreadSearchResponse>;
  cancelThreadSearch?: () => Promise<void>;
  markThreadSeen?: (request: MarkThreadSeenRequest) => Promise<unknown>;
  setThreadReaction?: (
    request: SetThreadReactionRequest
  ) => Promise<SetThreadReactionResponse>;
  setThreadLock?: (
    request: SetThreadLockRequest,
  ) => Promise<SetThreadLockResponse>;
  /** Restore a hibernated checkout now, or set Keep it awake. Runs on the owner. */
  setThreadCheckoutHibernation?: (
    request: SetThreadCheckoutHibernationRequest,
  ) => Promise<SetThreadCheckoutHibernationResponse>;
  listRecentThreadLockNotes?: () => Promise<RecentThreadLockNotesResponse>;
  rememberThreadLockNote?: (
    request: ThreadLockNoteRequest,
  ) => Promise<RecentThreadLockNotesResponse>;
  forgetThreadLockNote?: (
    request: ThreadLockNoteRequest,
  ) => Promise<RecentThreadLockNotesResponse>;
  setThreadToolIncidentNotice?: (
    request: SetThreadToolIncidentNoticeRequest,
  ) => Promise<SetThreadToolIncidentNoticeResponse>;
  listPendingThreadSpendAlerts?: (request: ListPendingThreadSpendAlertsRequest) => Promise<ListPendingThreadSpendAlertsResponse>;
  acknowledgeThreadSpendAlert?: (
    request: AcknowledgeThreadSpendAlertRequest,
  ) => Promise<AcknowledgeThreadSpendAlertResponse>;
  continueThreadEnvironmentStartup?: (
    request: ContinueThreadEnvironmentStartupRequest,
  ) => Promise<ContinueThreadEnvironmentStartupResponse>;
  acknowledgeThreadEnvironmentFailure?: (
    request: AcknowledgeThreadEnvironmentFailureRequest,
  ) => Promise<AcknowledgeThreadEnvironmentFailureResponse>;
  setThreadPin?: (
    request: SetThreadPinRequest
  ) => Promise<SetThreadPinResponse>;
  undoThreadPlacement?: (request: UndoThreadPlacementRequest) => Promise<UndoThreadPlacementResponse>;
  setThreadSettled?: (
    request: SetThreadSettledRequest,
  ) => Promise<SetThreadSettledResponse>;
  settleDirectoryUnpinned?: (
    request: SettleDirectoryUnpinnedRequest,
  ) => Promise<SettleDirectoryUnpinnedResponse>;
  setThreadSnooze?: (
    request: SetThreadSnoozeRequest,
  ) => Promise<SetThreadSnoozeResponse>;
  setThreadPrAutoDispatch?: (
    request: SetThreadPrAutoDispatchRequest,
  ) => Promise<SetThreadPrAutoDispatchResponse>;
  cancelThreadPrAutoDispatch?: (
    request: CancelThreadPrAutoDispatchRequest,
  ) => Promise<CancelThreadPrAutoDispatchResponse>;
  sendThreadPrAutoDispatchNow?: (
    request: SendThreadPrAutoDispatchNowRequest,
  ) => Promise<SendThreadPrAutoDispatchNowResponse>;
  accessAgentMemory?: (request: AgentMemoryRequest) => Promise<AgentMemoryResult>;
  setThreadAgent?: (
    request: SetThreadAgentRequest
  ) => Promise<SetThreadAgentResponse>;
  setThreadTokenMiser?: (
    request: SetThreadTokenMiserRequest
  ) => Promise<SetThreadTokenMiserResponse>;
  setThreadMonitorJobSuggestions?: (
    request: SetThreadMonitorJobSuggestionsRequest
  ) => Promise<SetThreadMonitorJobSuggestionsResponse>;
  setThreadJobMonitorCreation?: (
    request: SetThreadJobMonitorCreationRequest
  ) => Promise<SetThreadJobMonitorCreationResponse>;
  reorderThreadPins?: (
    request: ReorderThreadPinsRequest
  ) => Promise<ReorderThreadPinsResponse>;
  /**
   * Viewer-owned pins of remote federated threads (⌘K "add to my list").
   * Stored only on this instance; removal works while the owner is
   * unreachable and never archives the owner's thread.
   */
  hasRemoteThreadPin?: (request: HasRemoteThreadPinRequest) => Promise<boolean>;
  addRemoteThreadPin?: (
    request: AddRemoteThreadPinRequest
  ) => Promise<AddRemoteThreadPinResponse>;
  removeRemoteThreadPin?: (
    request: RemoveRemoteThreadPinRequest
  ) => Promise<RemoveRemoteThreadPinResponse>;
  /**
   * VIEWER-owned rank for a remote row in the local Pins section. Never
   * routed to the owner — pin or unpin and only the viewer knows.
   */
  setRemoteThreadLocalPin?: (
    request: SetRemoteThreadLocalPinRequest
  ) => Promise<SetRemoteThreadLocalPinResponse>;
  /** ⌘K federated jump search across connected peers. */
  jumpSearchRemoteThreads?: (
    request: FederationJumpSearchRequest,
    onProgress?: (progress: FederationJumpSearchProgress) => void,
  ) => Promise<FederationJumpSearchResponse>;
  setThreadParent?: (
    request: SetThreadParentRequest
  ) => Promise<SetThreadParentResponse>;
  updateSubthreadOrder?: (
    request: UpdateSubthreadOrderRequest
  ) => Promise<UpdateSubthreadOrderResponse>;
  setSubthreadsCollapsed?: (
    request: SetSubthreadsCollapsedRequest
  ) => Promise<SetSubthreadsCollapsedResponse>;
  /**
   * Directory pin IPC (plan 2026-05-09-002, Unit H). Mirror of
   * setThreadPin / reorderThreadPins minus the per-backend
   * dimension. The main-process handler validates the directoryKey
   * starts with "directory:" (rejecting workspace/unlinked).
   */
  setDirectoryPin?: (
    request: SetDirectoryPinRequest
  ) => Promise<SetDirectoryPinResponse>;
  reorderDirectoryPins?: (
    request: ReorderDirectoryPinsRequest
  ) => Promise<ReorderDirectoryPinsResponse>;
  setDirectoryThreadsCollapsed?: (
    request: SetDirectoryThreadsCollapsedRequest
  ) => Promise<SetDirectoryThreadsCollapsedResponse>;
  /** Owner-scoped per-project Forge Automation; local `directory:` keys only. */
  setProjectForgeAutomation?: (
    request: SetProjectForgeAutomationRequest
  ) => Promise<SetProjectForgeAutomationResponse>;
  listProjectHeldWakeups?: (
    request: ListProjectHeldWakeupsRequest
  ) => Promise<ListProjectHeldWakeupsResponse>;
  resolveProjectHeldWakeups?: (
    request: ResolveProjectHeldWakeupsRequest
  ) => Promise<ResolveProjectHeldWakeupsResponse>;
  refreshThreadPullRequests?: (
    request: RefreshThreadPullRequestsRequest
  ) => Promise<RefreshThreadPullRequestsResponse>;
  refreshThreadGitWorkingState?: (
    request: RefreshThreadGitWorkingStateRequest
  ) => Promise<RefreshThreadGitWorkingStateResponse>;
  /**
   * Tell the main-process PR poller which threads are selected / on screen so
   * their PRs refresh on the fast tier.
   */
  setPullRequestPollingFocus?: (
    request: SetPullRequestPollingFocusRequest
  ) => Promise<void>;
  setTranscriptPullRequests?: (
    request: SetTranscriptPullRequestsRequest,
  ) => Promise<TranscriptPullRequestStatuses>;
  setTranscriptForgeReferences?: (
    request: SetTranscriptForgeReferencesRequest,
  ) => Promise<TranscriptForgeReferenceStatuses>;
  onTranscriptForgeReferenceStatuses?: (
    callback: (statuses: TranscriptForgeReferenceStatuses) => void,
  ) => () => void;
  onTranscriptPullRequestStatuses?: (
    callback: (statuses: TranscriptPullRequestStatuses) => void,
  ) => () => void;
  getPullRequestPollingHealth?: () => Promise<PullRequestPollingHealthSnapshot>;
  onPullRequestPollingHealth?: (
    callback: (snapshot: PullRequestPollingHealthSnapshot) => void,
  ) => () => void;
  /** Allow one token-bounded GitHub probe after Chromium reports reconnection. */
  probePullRequestPollingAfterReconnect?: () => Promise<void>;
  detachThreadPullRequest?: (
    request: DetachThreadPullRequestRequest
  ) => Promise<DetachThreadPullRequestResponse>;
  /** The merge method a local thread's PR card starts on. */
  readThreadPullRequestMerge?: (
    request: ThreadPullRequestMergeTarget,
  ) => Promise<ReadThreadPullRequestMergeResponse>;
  /** Merges one of a local thread's attached PRs, as its to-do merge card would. */
  mergeThreadPullRequest?: (
    request: MergeThreadPullRequestRequest,
  ) => Promise<MergeThreadPullRequestResponse>;
  refreshDirectoryGitStatuses?: (
    request: RefreshDirectoryGitStatusesRequest
  ) => Promise<RefreshDirectoryGitStatusesResponse>;
  resolveEditCommitStates?: (
    request: ResolveEditCommitStatesRequest
  ) => Promise<ResolveEditCommitStatesResponse>;
  listWorktreeOtherChanges?: (
    request: ListWorktreeOtherChangesRequest
  ) => Promise<ListWorktreeOtherChangesResponse>;
  getWorktreeOtherChangeDiff?: (
    request: GetWorktreeOtherChangeDiffRequest
  ) => Promise<GetWorktreeOtherChangeDiffResponse>;
  listWorktreeUnpublishedCommits?: (
    request: ListWorktreeUnpublishedCommitsRequest
  ) => Promise<ListWorktreeUnpublishedCommitsResponse>;
  getWorktreeUnpublishedCommitDiff?: (
    request: GetWorktreeUnpublishedCommitDiffRequest
  ) => Promise<GetWorktreeUnpublishedCommitDiffResponse>;
  /** One side of an image diff, for the Edits rail's previews and lightbox. */
  readWorktreeImage?: (
    request: ReadWorktreeImageRequest
  ) => Promise<ReadWorktreeImageResponse>;
  /** A local project's forge pages: its repository and, for a fork, its upstream. */
  readProjectForgeLinks?: (
    request: ReadProjectForgeLinksRequest
  ) => Promise<ReadProjectForgeLinksResponse>;
  /** What the selected Git's `git worktree reflink` offers, for one worktree. */
  readWorktreeReflinkCapabilities?: (
    request: ReadWorktreeReflinkCapabilitiesRequest
  ) => Promise<ReadWorktreeReflinkCapabilitiesResponse>;
  /** Estimates, or shares, a worktree's storage with its source checkout. */
  runWorktreeReflink?: (
    request: RunWorktreeReflinkRequest
  ) => Promise<RunWorktreeReflinkResponse>;
  /** Switches a thread's checkout to another local branch, when no turn runs. */
  switchThreadBranch?: (
    request: SwitchThreadBranchRequest
  ) => Promise<SwitchThreadBranchResponse>;
  /** Branch, remotes and changes Commit & push would act on. */
  readThreadCommitPushPlan?: (
    request: ReadThreadCommitPushPlanRequest
  ) => Promise<ReadThreadCommitPushPlanResponse>;
  /** A commit message the Commit messages helper model drafts from the diff. */
  draftThreadCommitMessage?: (
    request: DraftThreadCommitMessageRequest
  ) => Promise<DraftThreadCommitMessageResponse>;
  /** Commits every change in a thread's checkout and pushes its branch. */
  commitAndPushThread?: (
    request: CommitAndPushThreadRequest
  ) => Promise<CommitAndPushThreadResponse>;
  getGlabStatus?: (request?: GetGlabStatusRequest) => Promise<GlabStatus>;
  pickGlabCommand?: () => Promise<PickGhCommandResponse>;
  getGhStatus?: (request?: GetGhStatusRequest) => Promise<GhStatus>;
  ensureDirectoryLaunchpad?: (
    request: EnsureDirectoryLaunchpadRequest
  ) => Promise<EnsureDirectoryLaunchpadResponse>;
  updateDirectoryLaunchpad?: (
    request: UpdateDirectoryLaunchpadRequest
  ) => Promise<UpdateDirectoryLaunchpadResponse>;
  setEligibleThreadsPrAutoDispatch?: (
    request: SetEligibleThreadsPrAutoDispatchRequest,
  ) => Promise<SetEligibleThreadsPrAutoDispatchResponse>;
  resetDirectoryLaunchpad?: (
    request: ResetDirectoryLaunchpadRequest
  ) => Promise<ResetDirectoryLaunchpadResponse>;
  saveComposerDraft?: (
    request: SaveComposerDraftRequest,
  ) => Promise<SaveComposerDraftResponse>;
  recordComposerDraftHistory?: (
    request: RecordComposerDraftHistoryRequest,
  ) => Promise<RecordComposerDraftHistoryResponse>;
  clearComposerDraft?: (
    request: ClearComposerDraftRequest,
  ) => Promise<ClearComposerDraftResponse>;
  listComposerDraftRecoveryCandidates?: (
    request: ListComposerDraftRecoveryCandidatesRequest,
  ) => Promise<ListComposerDraftRecoveryCandidatesResponse>;
  listComposerDraftLatest?: (request?: ListComposerDraftLatestRequest) => Promise<ListComposerDraftLatestResponse>;
  /** Messages sent from any composer, newest first, for the `/` picker's Recent tab. */
  listSentComposerDrafts?: (request?: ListSentComposerDraftsRequest) => Promise<ListSentComposerDraftsResponse>;
  /**
   * Project-directory picker (issue #223): two-step flow so the renderer
   * can show inline validation errors. `pickDirectoryFromDisk` opens the
   * OS dialog and returns the chosen path (or `canceled: true` if the
   * user dismissed). The renderer then calls `registerDirectoryFromDisk`
   * with the path so the main process can validate it's a git repo and
   * seed a launchpad in one round-trip.
   */
  pickDirectoryFromDisk?: () => Promise<PickDirectoryFromDiskResponse>;
  /** Composer file-reference picker (multi-select; paths only, no register step). */
  pickFileFromDisk?: () => Promise<PickFileFromDiskResponse>;
  dictation?: DictationApi;
  /**
   * Combined file-or-directory reference picker (macOS only — the other
   * platforms cannot combine both kinds in one OS dialog). Entries come
   * back classified by `fs.stat` so the composer can route files to the
   * tray and directories to reference chips.
   */
  pickReferenceFromDisk?: () => Promise<PickReferenceFromDiskResponse>;
  /** Check explicit local-file references by PDF magic bytes, not extension. */
  inspectPdfReferencePaths?: (
    request: InspectPdfReferencePathsRequest,
  ) => Promise<InspectPdfReferencePathsResponse>;
  /** Render an explicitly referenced PDF's low-resolution local Composer preview. */
  renderComposerPdfPreview?: (
    request: RenderComposerPdfPreviewRequest,
  ) => Promise<RenderComposerPdfPreviewResponse>;
  readTranscriptAudio?: (request: ReadTranscriptAudioRequest) => Promise<string>;
  /** Render page one of a PDF the owner retained when it was sent. */
  renderTranscriptPdfCover?: (
    request: RenderTranscriptPdfCoverRequest,
  ) => Promise<RenderTranscriptPdfCoverResponse>;
  /** Open a sent PDF's retained copy in the default app. */
  openTranscriptPdf?: (
    request: OpenTranscriptPdfRequest,
  ) => Promise<OpenTranscriptPdfResponse>;
  /** Read the whole of a PDF the owner retained when it was sent. */
  readTranscriptPdf?: (
    request: ReadTranscriptPdfRequest,
  ) => Promise<ReadTranscriptPdfResponse>;
  /** Recently referenced files for the reference picker's Files tab. */
  listRecentFileReferences?: (
    request?: ListRecentFileReferencesRequest,
  ) => Promise<ListRecentFileReferencesResponse>;
  /** Fire-and-forget record of freshly committed file references. */
  recordRecentFileReferences?: (
    request: RecordRecentFileReferencesRequest,
  ) => Promise<void>;
  /** Recently picked provider/model/reasoning combinations for a picker. */
  listModelSettingsRecents?: (
    request: ListModelSettingsRecentsRequest,
  ) => Promise<ListModelSettingsRecentsResponse>;
  manageAgentPresets?: (request: ManageAgentPresetsRequest) => Promise<AgentPreset[]>;
  /** Fire-and-forget record of a combination the operator just ran. */
  recordModelSettingsRecent?: (
    request: RecordModelSettingsRecentRequest,
  ) => Promise<void>;
  /**
   * Resolve the on-disk path of a dropped/pasted File (Electron
   * webUtils.getPathForFile). Returns "" when the File has no backing path.
   */
  getPathForFile?: (file: File) => string;
  registerDirectoryFromDisk?: (
    request: RegisterDirectoryFromDiskRequest,
  ) => Promise<RegisterDirectoryFromDiskResponse>;
  attachDirectoryToThread?: (
    request: AttachDirectoryToThreadRequest,
  ) => Promise<AttachDirectoryToThreadResponse>;
  detachDirectoryFromThread?: (
    request: DetachDirectoryFromThreadRequest,
  ) => Promise<DetachDirectoryFromThreadResponse>;
  normalizeImageForUpload?: (
    request: ImageUploadFallbackRequest
  ) => Promise<ImageUploadFallbackResponse>;
  recordImageUploadNormalization?: (
    request: ImageUploadNormalizationLogRequest
  ) => Promise<void>;
  logRendererDiagnostic?: (request: RendererDiagnosticLogRequest) => Promise<void>;
  recordStartupProfileEvent?: (
    type: string,
    detail?: Record<string, unknown>,
  ) => void;
  reportRendererError?: (report: RendererErrorReport) => Promise<void>;
  onAgentEventFrame?: (callback: (frame: PlanStreamFrame) => void) => () => void;
  onAgentEvent?: (callback: (event: AgentEvent) => void) => () => void;
  onPrAutoDispatchBudgetChanged?: (
    callback: (status: PrAutoDispatchBudgetStatus) => void,
  ) => () => void;
  onCodexRestartStatusChanged?: (
    callback: (status: CodexAppServerRestartStatus) => void,
  ) => () => void;
  onRestartGateStatusChanged?: (
    callback: (status: RestartGateStatus) => void,
  ) => () => void;
  onThreadArchiveSweepStatusChanged?: (
    callback: (status: DesktopThreadArchiveSweepStatus) => void,
  ) => () => void;
  onThreadMaintenanceRunChanged?: (
    callback: (run: ThreadMaintenanceRun) => void,
  ) => () => void;
  /** Progress of a scan this window started with a progressId. */
  onThreadMaintenanceScanProgress?: (
    callback: (progress: ThreadMaintenanceScanProgress) => void,
  ) => () => void;
  /** File → Thread Maintenance…, an agent, or a project's context menu. */
  onOpenThreadMaintenanceRequested?: (
    callback: (request: { projectKey?: string }) => void,
  ) => () => void;
  onGithubPrSamlEnforcement?: (
    callback: (event: GithubPrSamlEnforcementEvent) => void,
  ) => () => void;
  onGithubPrAuthenticationFailure?: (
    callback: (event: GithubPrAuthenticationFailureEvent) => void,
  ) => () => void;
  onBundledGitLfsAdvisory?: (
    callback: (event: BundledGitLfsAdvisoryEvent) => void,
  ) => () => void;
  /** Progress of a PwrAgent-managed Codex, Antigravity, or Grok download, as it happens. */
  onManagedRuntimeProgress?: (
    callback: (event: ManagedRuntimeProgress) => void,
  ) => () => void;
  /** The current progress of each running managed download, for a window that opened mid-download. */
  readManagedRuntimeProgress?: () => Promise<ManagedRuntimeProgress[]>;
  /** Whether a newer stock Codex is out, and any update this machine is running. */
  readCodexUserUpdate?: () => Promise<CodexUserUpdateState>;
  /** Run the offered Codex update; progress arrives through `onCodexUserUpdate`. */
  startCodexUserUpdate?: (offerId?: string) => Promise<CodexUserUpdateState>;
  onCodexUserUpdate?: (
    callback: (state: CodexUserUpdateState) => void,
  ) => () => void;
  /**
   * Subscription for main → renderer appearance broadcasts. Fired
   * whenever the user changes theme or density in Settings → the
   * write fans out to every open window so secondary surfaces
   * (changelog, app-log, license, messaging activity) can re-apply
   * `<html data-theme/data-density>` live instead of staying stuck on
   * their bootstrap-time value. The renderer's `useAppearance` hook
   * subscribes for React state; `main.tsx` also subscribes for a bare
   * DOM update so aux windows without React-Appearance follow along.
   */
  onAppearanceChanged?: (
    callback: (appearance: {
      theme: DesktopAppearanceTheme;
      darkTheme: DesktopDarkTheme;
      lightTheme: DesktopLightTheme;
      density: DesktopAppearanceDensity;
      sidebarTextSize: DesktopTextSize;
      transcriptTextSize: DesktopTextSize;
      calmMotion: boolean;
      fonts: DesktopAppearanceFonts;
    }) => void,
  ) => () => void;
  onSettingsRuntimeChanged?: (
    callback: (event?: DesktopSettingsRuntimeChangedEvent) => void,
  ) => () => void;
  onCodexEnvironmentSetupProgress?: (
    callback: (event: CodexEnvironmentSetupProgressEvent) => void,
  ) => () => void;
  getMessagingPlatformStatuses?: (
    request?: GetMessagingPlatformStatusesRequest,
  ) => Promise<MessagingPlatformStatus[]>;
  setMessagingEnabled?: (
    request: SetMessagingEnabledRequest,
  ) => Promise<SetMessagingEnabledResponse>;
  onMessagingPlatformStatusEvent?: (
    callback: (event: MessagingPlatformStatusEvent) => void,
  ) => () => void;
  /**
   * Marker event fired whenever the main process mutates a messaging
   * binding (create / refresh metadata / sync title / detach / revoke).
   * Listeners should refetch the navigation snapshot rather than
   * trying to apply per-binding diffs from the payload — that's where
   * binding chips live, and the snapshot endpoint is cheap and
   * idempotent. See `MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL`.
   */
  onMessagingBindingsChanged?: (
    callback: (event: { at: number }) => void,
  ) => () => void;
  unbindMessagingThread?: (
    request: UnbindMessagingThreadRequest,
  ) => Promise<UnbindMessagingThreadResponse>;
  resetMessagingToolUpdateBindings?: (
    request: ResetMessagingToolUpdateBindingsRequest,
  ) => Promise<ResetMessagingToolUpdateBindingsResponse>;
  listMessagingRoutes?: () => Promise<ListMessagingRoutesResponse>;
  setMessagingDefaultAgent?: (
    request: SetMessagingDefaultAgentRequest,
  ) => Promise<SetMessagingDefaultAgentResponse>;
  clearMessagingDefaultAgent?: (
    request: ClearMessagingDefaultAgentRequest,
  ) => Promise<ClearMessagingDefaultAgentResponse>;
  listMessagingActivity?: (
    request?: ListMessagingActivityRequest,
  ) => Promise<ListMessagingActivityResponse>;
  readRbacPolicy?: () => Promise<ReadRbacPolicyResponse>;
  readRbacKnownSubjects?: () => Promise<ReadRbacKnownSubjectsResponse>;
  writeRbacRole?: (
    request: WriteRbacRoleRequest,
  ) => Promise<WriteRbacRoleResponse>;
  deleteRbacRole?: (
    request: DeleteRbacRoleRequest,
  ) => Promise<DeleteRbacRoleResponse>;
  writeRbacAttachment?: (
    request: WriteRbacAttachmentRequest,
  ) => Promise<WriteRbacAttachmentResponse>;
  deleteRbacAttachment?: (
    request: DeleteRbacAttachmentRequest,
  ) => Promise<DeleteRbacAttachmentResponse>;
  setRbacEnforced?: (
    request: SetRbacEnforcedRequest,
  ) => Promise<SetRbacEnforcedResponse>;
  getMessagingActivitySummary?: () =>
    Promise<GetMessagingActivitySummaryResponse>;
  listTelegramConnections?: () => Promise<TelegramConnectionStatus[]>;
  saveTelegramConnection?: (request: SaveTelegramConnectionRequest) => Promise<TelegramConnectionStatus[]>;
  generateMessagingPairingToken?: (
    request: GenerateMessagingPairingTokenRequest,
  ) => Promise<GenerateMessagingPairingTokenResponse>;
  listMessagingPairingRequests?: (
    request?: ListMessagingPairingRequestsRequest,
  ) => Promise<ListMessagingPairingRequestsResponse>;
  approveMessagingPairing?: (
    request: ApproveMessagingPairingRequest,
  ) => Promise<ApproveMessagingPairingResponse>;
  rejectMessagingPairing?: (
    request: RejectMessagingPairingRequest,
  ) => Promise<RejectMessagingPairingResponse>;
  readTelegramPairingGrants?: (connectionId?: string) => Promise<DesktopTelegramPairingGrants | undefined>;
  revokeTelegramPairingGrant?: (request: RevokeTelegramPairingGrantRequest) => Promise<void>;
  onMessagingPairingChanged?: (
    callback: (event: { at: number; entry: MessagingPairingEntry }) => void,
  ) => () => void;
  /**
   * Start a going-forward live preview of inbound messages for a conversation
   * so the Automations editor can show what a trigger filter would match.
   */
  startInboundPreview?: (
    request: StartInboundPreviewRequest,
  ) => Promise<StartInboundPreviewResponse>;
  stopInboundPreview?: (request: StopInboundPreviewRequest) => Promise<void>;
  onInboundPreviewMessage?: (
    callback: (message: InboundPreviewMessage) => void,
  ) => () => void;
  /** List known Telegram forum topics within a group, for the topic picker. */
  listInboundTopics?: (
    request: ListInboundTopicsRequest,
  ) => Promise<ListInboundTopicsResponse>;
  /** One Telegram bot's watchable conversations, for the Automations editor. */
  listTelegramConnectionConversations?: (
    request: ListTelegramConnectionConversationsRequest,
  ) => Promise<ListTelegramConnectionConversationsResponse>;
  /** Spawns or focuses the dedicated Messaging Activity window. */
  openMessagingActivityWindow?: () => Promise<void>;
  /** Shut down the messaging runtime in *this* process and release
   *  its lease. The wizard calls this right before spawning the
   *  operator's chosen profile in a child Electron, so the bootstrap
   *  process releases adapter resources (Telegram long-poll, Discord
   *  gateway, etc.) before the child starts up — otherwise the two
   *  processes race and the upstream returns 409 / "another shard
   *  connected" / similar exclusivity errors. Idempotent. */
  shutdownMessagingRuntime?: () => Promise<void>;
  onWindowFocus?: (callback: () => void) => () => void;
  /**
   * Main → renderer push: fires on native `enter-full-screen` /
   * `leave-full-screen` for the main window. The renderer toggles
   * `<html data-fullscreen>` so the macOS traffic-light inset collapses
   * in fullscreen (the OS hides the stoplights there). Returns an
   * unsubscribe function.
   */
  onWindowFullscreen?: (
    callback: (isFullScreen: boolean) => void,
  ) => () => void;
  /**
   * Main → renderer push: fires when the user invokes the app's
   * "Settings…" menu item. The main-window shell subscribes and
   * switches its main view to the Settings overlay. Returns an
   * unsubscribe function.
   */
  onOpenSettingsRequested?: (
    callback: (section?: string, subsection?: string) => void,
  ) => () => void;
  /**
   * Main → renderer push: fires from View → Search Threads and View →
   * Automations, naming the screen to show.
   */
  onUndoThreadActionRequested?: (callback: () => void) => () => void;
  onOpenMainViewRequested?: (
    callback: (view: WindowOpenMainViewRequest) => void,
  ) => () => void;
  /**
   * Main → renderer push: fires when the user invokes File → New Thread
   * or presses the native `CmdOrCtrl+N` accelerator.
   */
  onOpenNewThreadRequested?: (callback: () => void) => () => void;
  /** `~/.pwragent/keybindings.toml`: the operator's changed shortcuts. */
  readKeybindings?: () => Promise<KeybindingsSnapshot>;
  writeKeybindings?: (
    request: KeybindingWriteRequest,
  ) => Promise<KeybindingsSnapshot>;
  /** Scoped workflow prompts, previews and revision history. */
  factoryPrompt?: (
    request: import("@pwragent/shared/prompt-template").PromptCommand,
  ) => Promise<import("@pwragent/shared/prompt-template").PromptCommandResult>;
  factoryRouting?: (
    request: import("@pwragent/shared/turn-routing").FactoryRoutingRequest,
  ) => Promise<import("@pwragent/shared/turn-routing").FactoryRoutingResult>;
  /**
   * Saved prompts for the composer's `/` picker: the operator's own, from
   * `~/.pwragent/prompts/`, and the project's `.agents/prompts/`.
   */
  readWorkerGrants?: (ref: import("@pwragent/shared/assigned-agents").TaskThread) => Promise<string[]>;
  readPersonaDirectory?: () => Promise<PersonaDirectory>;
  mutatePersona?: (input: PersonaMutation) => Promise<PersonaDirectory>;
  dispatchPersona?: (
    input: import("@pwragent/shared/persona-directory").PersonaDispatchRequest,
  ) => Promise<import("@pwragent/shared/persona-directory").PersonaDispatchResult>;
  listSetupProposals?: () => Promise<SetupProposal[]>;
  decideSetupProposal?: (input: SetupProposalDecisionInput) => Promise<SetupProposal>;
  onPersonaDirectoryChanged?: (listener: () => void) => () => void;
  onSetupProposalsChanged?: (listener: () => void) => () => void;
  listSavedPrompts?: (
    request: SavedPromptsListRequest,
  ) => Promise<SavedPromptsListResult>;
  saveSavedPrompt?: (
    request: SavedPromptSaveRequest,
  ) => Promise<SavedPrompt>;
  /** Deletes one of the operator's own prompts; a repository's never. */
  deleteSavedPrompt?: (request: SavedPromptDeleteRequest) => Promise<void>;
  /** Main → renderer push when the file changes, from any profile's window. */
  onKeybindingsChanged?: (
    callback: (snapshot: KeybindingsSnapshot) => void,
  ) => () => void;
  /**
   * Main -> renderer push: focuses an existing thread from an
   * out-of-app surface such as a native notification.
   */
  onShowThreadRequested?: (
    callback: (request: WindowShowThreadRequest) => void,
  ) => () => void;
  onShowQuitBlockersRequested?: (
    callback: (snapshot: QuitBlockerQueueSnapshot) => void,
  ) => () => void;
  /**
   * Main → renderer push: fires when the user invokes Help →
   * Replay Onboarding…. Re-opens the first-run wizard overlay
   * without flipping the persisted `onboarding.completed` flag.
   */
  onReplayOnboardingRequested?: (callback: () => void) => () => void;
  /** Main → renderer push from Help → Copy Diagnostics Info. */
  onCopyLocalDiagnosticsInfoRequested?: (callback: () => void) => () => void;
  /** The focused composer claims literal paste; other fields use native paste. */
  onPasteWithoutFormattingRequested?: (callback: (text: string) => boolean) => () => void;
  pasteWithoutFormatting?: () => void;
  getWindowPointerSnapshot?: () => Promise<WindowPointerSnapshot>;
  /**
   * Windows custom title-bar menu bar (win32 only). `getAppMenuModel`
   * returns the top-level entries for the painted bar; `popupAppMenu`
   * pops the real native submenu at a button's bottom-left. The native
   * menu (`installApplicationMenu`) stays the single source of truth.
   */
  getAppMenuModel?: () => Promise<AppMenuTopLevel[]>;
  popupAppMenu?: (request: AppMenuPopupRequest) => void;
  /**
   * Linux painted caption buttons (linux only). `runWindowControl` runs one
   * min/max/close on this window; `onWindowFrameState` reports the window's
   * own maximize changes, which is what the glyph and the painted window
   * hairline draw from. See `lib/window-frame.ts`.
   */
  runWindowControl?: (action: WindowControlAction) => Promise<void>;
  onWindowFrameState?: (
    callback: (maximized: boolean) => void,
  ) => () => void;
  platform?: string;
  /**
   * `process.getSystemVersion()`, e.g. "27.2.1" on macOS. The window edge
   * hairline reads its major version to follow the OS window corner, which
   * macOS 26 enlarged. See `lib/window-frame.ts`.
   */
  systemVersion?: string;
  versions?: {
    chrome?: string;
    electron?: string;
    node?: string;
  };
};

const filledDesktopApis = new WeakMap<DesktopApi, DesktopApi>();

/**
 * Main sends another owner's page with the owner's facts once, in
 * `remoteOwner`, and its rows as the owner selected them. Every reader in
 * this window gets rows already filled in from that block. The filled rows
 * share the block's values, so they cost the window no copies.
 */
function withExpandedTransportData(api: DesktopApi): DesktopApi {
  let filled = filledDesktopApis.get(api);
  if (!filled) {
    // Expand plan changes after the context bridge and share the result across window listeners.
    const subscribeFrames = api.onAgentEventFrame;
    const subscribeEvents = subscribeFrames && subscribeToDecodedAgentEvents(subscribeFrames);
    const results = Reflect.get(api, "navigationResults");
    const member = (key: string | symbol): unknown => {
      if (key === "onAgentEvent" && subscribeEvents) return subscribeEvents;
      const value: unknown = results && Object.hasOwn(results, key)
        ? Reflect.get(results, key) : Reflect.get(api, key);
      if (typeof value !== "function") return value;
      if (key === "getNavigationQueryPage") return filledNavigationRead(value as NavigationPageRead);
      if (key === "readThread" && results && Object.hasOwn(results, key)) return rendererNavigationRead(value as BridgeRead);
      if (key === "getNavigationLaunchpadConfig" || key === "getNavigationSelectedDetail"
        || key === "getNavigationQueueProjection") return rendererNavigationRead(value as BridgeRead);
      return value;
    };
    // A view, not a copy: tests and the preload may replace a member of the
    // underlying object later, and every other member must stay live.
    //
    // The view's target is an empty object, not the API. The preload's API is
    // frozen by Electron's contextBridge, and a proxy may not answer
    // differently from a frozen target: the read would throw in the app while
    // passing against an unfrozen test double. Own keys and descriptors are
    // reported from the API, so spreading the view still copies each member.
    filled = new Proxy({} as DesktopApi, {
      get: (_target, key) => member(key),
      has: (_target, key) => Reflect.has(api, key),
      set: (_target, key, value) => Reflect.set(api, key, value),
      deleteProperty: (_target, key) => Reflect.deleteProperty(api, key),
      // A test spy redefines the member. It must land on the API, where reads look.
      defineProperty: (_target, key, descriptor) => Reflect.defineProperty(api, key, descriptor),
      ownKeys: () => Reflect.ownKeys(api),
      getOwnPropertyDescriptor: (_target, key) => {
        const own = Reflect.getOwnPropertyDescriptor(api, key);
        return own && { value: member(key), enumerable: own.enumerable, configurable: true, writable: true };
      },
    });
    filledDesktopApis.set(api, filled);
  }
  return filled;
}

// Reject only in the renderer. Electron copies Error across contextBridge
// without the owner code, retry metadata or instance identity.
type BridgeRead = (...args: unknown[]) => Promise<unknown>;
const rendererReads = new WeakMap<BridgeRead, BridgeRead>();

function rendererNavigationRead(read: BridgeRead): BridgeRead {
  let wrapped = rendererReads.get(read);
  if (!wrapped) {
    wrapped = async (...args) => unwrapNavigationRead(await read(...args));
    rendererReads.set(read, wrapped);
  }
  return wrapped;
}

type NavigationPageRead = NonNullable<DesktopApi["getNavigationQueryPage"]>;
const filledNavigationReads = new WeakMap<NavigationPageRead, NavigationPageRead>();

/** One wrapper per underlying read, so callers that depend on its identity do not re-run. */
function filledNavigationRead(read: NavigationPageRead): NavigationPageRead {
  let filled = filledNavigationReads.get(read);
  if (!filled) {
    filled = async (...args) => expandNavigationRemoteOwner(unwrapNavigationRead<NavigationQueryPage>(await read(...args)));
    filledNavigationReads.set(read, filled);
  }
  return filled;
}

export function getDesktopApi(): DesktopApi | undefined {
  const api = (window as Window & { pwragent?: DesktopApi }).pwragent;
  return api && withExpandedTransportData(api);
}

export function useDesktopApi(): DesktopApi | undefined {
  const [desktopApi, setDesktopApi] = useState<DesktopApi | undefined>(() =>
    getDesktopApi()
  );

  useEffect(() => {
    if (desktopApi) {
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;

    const refresh = (): void => {
      const nextDesktopApi = getDesktopApi();
      if (nextDesktopApi) {
        setDesktopApi(nextDesktopApi);
        return;
      }

      if (!cancelled) {
        timeoutId = setTimeout(refresh, 16);
      }
    };

    refresh();

    return () => {
      cancelled = true;
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    };
  }, [desktopApi]);

  return desktopApi;
}
