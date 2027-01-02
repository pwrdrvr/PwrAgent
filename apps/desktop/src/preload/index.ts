import type {
  ListThreadArtifactsRequest,
  ListThreadArtifactsResponse,
} from "@pwragent/shared/artifact-review";
import type { PersonaDirectory, PersonaMutation } from "@pwragent/shared/persona-directory";
import type { SetupProposal, SetupProposalDecisionInput } from "@pwragent/shared/setup-proposal";
import { describePwf3Thread, desktopNavigationReads, readCollection } from "./pwf3-collection";
import type {
  FactoryMergeRequest, FactoryPullRequestAction, FactoryProjectsBatchRequest,
  FactoryQueueSnoozeRecord, FactoryQueueSnoozeRequest, FactoryQueueUnsnoozeRequest,
  FactoryMergeResult, FactoryReadyResult, FactoryProjectsBatchResult,
} from "@pwragent/shared/factory-proof";
import type { PlanStreamFrame } from "@pwragent/shared/plan-step-stream";
import { subscribeToAgentEventFrames, subscribeToDecodedAgentEvents } from "@pwragent/shared/agent-event-subscription";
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
import type {
  ResourceCheckoutActionRequest, ResourceCheckoutActionResult, ResourceCheckoutsSnapshot, ResourceCheckoutsChangedEvent, ResourceCheckoutsWindowFocus, ResourceThreadRef,
} from "@pwragent/shared/contracts/resource-checkouts";
import type { AgentMemoryRequest, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import { AGENT_MEMORY_CHANNEL, AGENT_PRESETS_CHANNEL } from "../shared/ipc";
import type { AgentPreset, ManageAgentPresetsRequest } from "@pwragent/shared/contracts/agent-presets";
import type { ClaudeGatewayRequest, ClaudeGatewayResponse } from "@pwragent/shared/contracts/claude-gateway";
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
import type { DecisionModelListing, DecisionProviderId, DecisionProvidersReadiness } from "@pwragent/shared/decision-models";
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
import type { DesktopTelegramPairingGrants, DesktopWorktreeFolderCheck } from "@pwragent/shared/contracts/settings";
import type { SaveTelegramConnectionRequest, TelegramConnectionStatus } from "@pwragent/shared/contracts/settings";
import { RESEARCH_PROFILE_RUNS_CHANNEL, RESEARCH_OPEN_WINDOW_CHANNEL, RESEARCH_WINDOW_SELECT_EVENT_CHANNEL } from "../shared/ipc";
import { RESEARCH_HARNESS_STATUS_CHANNEL, RESEARCH_HARNESS_START_CHANNEL, RESEARCH_HARNESS_CHECK_CHANNEL, RESEARCH_HARNESS_RECONCILE_CHANNEL, RESEARCH_HARNESS_REVEAL_CONFIG_CHANNEL, RESEARCH_HARNESS_SETTINGS_CHECK_CHANNEL, RESEARCH_HARNESS_PICK_BRIDGE_CHANNEL, RESEARCH_MATHOS_TEAMS_CHANNEL, RESEARCH_MATHOS_SWARMS_CHANNEL } from "../shared/ipc";
import {
  RESEARCH_SNAPSHOT_CHANNEL,
  RESEARCH_UPDATE_CHANNEL,
  RESEARCH_CHANGED_EVENT_CHANNEL,
  RESEARCH_OPEN_EVIDENCE_CHANNEL,
  RESEARCH_PREPARE_CHANNEL,
  RESEARCH_SEARCH_CHANNEL,
  RESEARCH_ITEM_CHANNEL,
  RESEARCH_WORK_CHANNEL,
  RESEARCH_WITHDRAW_CHANNEL,
  RESEARCH_EVENTS_CHANNEL,
  RESEARCH_CHANGES_CHANNEL,
  RESEARCH_DECISIONS_STATUS_CHANNEL,
  RESEARCH_DECISIONS_CHANNEL,
  RESEARCH_DECISION_BATCH_CHANNEL,
  RESEARCH_DECISION_BATCH_ACTION_CHANNEL,
  RESEARCH_DECISION_OPEN_RESULTS_CHANNEL,
} from "../shared/ipc";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import { FEDERATION_REMOTE_PROJECT_CHANNEL, FEDERATION_SERVICES_CHANNEL } from "../shared/ipc";
import type { InvokeRemoteProject } from "@pwragent/shared/contracts/remote-projects";
import {
  DICTATION_AUDIO_CHANNEL, DICTATION_CANCEL_CHANNEL, DICTATION_EVENT_CHANNEL,
  DICTATION_FINISH_CHANNEL, DICTATION_INSTALL_APPLE_ASSETS_CHANNEL, DICTATION_START_CHANNEL,
  type DictationApi, type DictationEvent,
} from "../shared/audio-transcription";
import {
  HTML_PREVIEW_NAVIGATION_CHANNEL,
  type HtmlPreviewNavigationEvent,
} from "../shared/html-preview";
import { DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL, DIAGNOSTICS_STOP_RENDERING_CHANNEL, type RenderingCaptureResult } from "../shared/rendering-diagnostics";
import {
  NATIVE_VOICE_CAMERA_CHANNEL, NATIVE_VOICE_CAMERA_FRAME_CHANNEL, NATIVE_VOICE_CAMERA_CUE_CHANNEL, NATIVE_VOICE_CAMERA_REPEAT_CHANNEL,
  type VoiceCameraRequest, type VoiceCameraFrame, type VoiceCameraCue, type VoiceCameraRepeatCheck,
} from "../shared/native-voice-camera";
import type {
  ListBackgroundTerminalsRequest,
  ListBackgroundTerminalsResponse,
  TerminateBackgroundTerminalRequest,
  TerminateBackgroundTerminalResponse,
} from "@pwragent/shared/contracts/background-terminals";
import {
  AGENT_LIST_BACKGROUND_TERMINALS_CHANNEL,
  AGENT_TERMINATE_BACKGROUND_TERMINAL_CHANNEL,
  AGENT_APPROVE_GUARDIAN_DENIED_ACTION_CHANNEL,
  AGENT_LIST_CODEX_HOOKS_CHANNEL,
  AGENT_READ_TOKEN_MISER_HOOK_CONSENT_CHANNEL,
  AGENT_DECIDE_TOKEN_MISER_HOOK_CONSENT_CHANNEL,
} from "../shared/ipc";
import type { ReceivingFolderRequest, ReceivingFolderResponse } from "../shared/federation-receiving-folder";
import { SETTINGS_RECEIVING_FOLDER_CHANNEL, SETTINGS_WORKTREE_FOLDER_CHECK_CHANNEL } from "../shared/ipc";
import { WORKTREE_REFLINK_CAPABILITIES_CHANNEL, WORKTREE_REFLINK_RUN_CHANNEL } from "../shared/ipc";
import type { SavePlanToWorkspaceRequest, SavePlanToWorkspaceResponse } from "../shared/plan-workspace-save";
import { PROJECT_FORGE_LINKS_READ_CHANNEL } from "../shared/ipc";
import type {
  ReadProjectForgeLinksRequest,
  ReadProjectForgeLinksResponse,
} from "@pwragent/shared/contracts/project-forge-links";
import {
  THREAD_GIT_COMMIT_AND_PUSH_CHANNEL,
  THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL,
  THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL,
  THREAD_GIT_SWITCH_BRANCH_CHANNEL,
} from "../shared/ipc";
import type {
  ReadWorktreeReflinkCapabilitiesRequest,
  ReadWorktreeReflinkCapabilitiesResponse,
  RunWorktreeReflinkRequest,
  RunWorktreeReflinkResponse,
} from "@pwragent/shared/contracts/worktree-reflink";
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
import {
  NATIVE_VOICE_CAPABILITY_CHANNEL, NATIVE_VOICE_START_CHANNEL, NATIVE_VOICE_STOP_CHANNEL,
  NATIVE_VOICE_TEXT_CHANNEL, NATIVE_VOICE_EVENT_CHANNEL,
  NATIVE_VOICE_RESPOND_CHANNEL, OPERATOR_FOCUS_PUBLISH_CHANNEL,
  type NativeVoiceStart, type NativeVoiceStop, type NativeVoiceText, type NativeVoiceEvent,
  type NativeVoiceResponse,
} from "../shared/native-voice";
import { USAGE_ACTIVITY_ANALYZE_CHANNEL } from "../shared/ipc";
import {
  FACTORY_ADMISSION_CHANNEL, FACTORY_AUTOPILOT_CHANNEL, FACTORY_DELIVERY_LOOP_CHANNEL, FACTORY_FLEET_CHANNEL, FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL, FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL,
  FACTORY_LANDING_CHANNEL, FACTORY_OPEN_THREAD_CHANNEL, FACTORY_READ_STAGE_HISTORY_CHANNEL,
  FACTORY_MERGE_PR_CHANNEL,
  FACTORY_LIST_SNOOZES_CHANNEL,
  FACTORY_SNOOZE_PR_CHANNEL,
  FACTORY_UNSNOOZE_PR_CHANNEL,
  FACTORY_READY_PR_CHANNEL,
  FACTORY_PROJECTS_BATCH_CHANNEL, FACTORY_REMOTE_PR_SEARCH_CHANNEL,
  FACTORY_OPEN_WINDOW_CHANNEL, FACTORY_SELECT_DREAMING_CHANNEL, FACTORY_PROJECT_READ_CHANNEL, FACTORY_PROJECTS_CHANNEL,
  FACTORY_OPEN_SETTINGS_CHANNEL, FACTORY_READ_SETTINGS_RETURN_CHANNEL,
  FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, FACTORY_SETTINGS_RESTORE_READY_CHANNEL,
  SCRIPT_WORKBENCH_CHANNEL,
  WORKFLOW_CHANNEL, DREAMING_CHANNEL, DREAMING_SCHEDULE_CHANNEL, AUTOMATION_SAVINGS_CHANNEL, FACTORY_UI_COMMAND_CHANNEL, FACTORY_UI_COMMAND_RESULT_CHANNEL, USAGE_ACTIVITY_READ_CHANNEL,
  FACTORY_READ_LOCAL_ITEMS_CHANNEL, FACTORY_ADVANCE_LOCAL_STEP_CHANNEL, FACTORY_LAUNCH_UX_ACTION_CHANNEL, FACTORY_OPEN_LOCAL_PR_CHANNEL, FACTORY_PUBLICATION_HANDBACK_CHANNEL,
  FACTORY_CONTROL_THREAD_CONTINUATION_CHANNEL,
  FACTORY_LIST_PROJECT_SKILLS_CHANNEL, FACTORY_PROJECT_SETUP_CHANNEL, FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL, FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL,
  FACTORY_READ_PORTFOLIOS_CHANNEL,
  FACTORY_READ_FEDERATION_POLICIES_CHANNEL, FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL, FACTORY_SET_REFINERY_HOST_CHANNEL,
} from "../shared/ipc";
import type { FactoryAutopilotCommand, FactoryAutopilotCommandResult } from "@pwragent/shared/factory-autopilot";
import type { FactoryAtlassianScopeOptions, FactoryDeliveryLoopCommand, FactoryDeliveryLoopSnapshot, FactoryLinearScopeOptions } from "@pwragent/shared/factory-delivery-loop";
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
  FactoryPublicationHandbackRequest,
  FactoryPublicationHandbackResponse,
  FactoryProjectSkillsResponse,
  FactoryReadLocalItemsRequest,
  FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import type {
  FactoryControlThreadContinuationRequest,
  FactoryControlThreadContinuationResult,
} from "@pwragent/shared/factory-continuation";
import { THREAD_FAMILY_PRICING_READ_CHANNEL } from "../shared/ipc";
import {
  USAGE_ACTIVITY_OPEN_THREAD_CHANNEL,
  USAGE_ACTIVITY_OPEN_WINDOW_CHANNEL,
  WINDOW_OPEN_THREAD_IN_MAIN_CHANNEL,
} from "../shared/ipc";
import { createUsageActivityFocusSubscription } from "./usage-activity-focus";
import { signalNativeCopies } from "./native-copy-signal";
import { createPlainTextPasteSubscription } from "./plain-text-paste";
import { PASTE_WITHOUT_FORMATTING_CHANNEL } from "../shared/plain-text-paste";
import type {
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
  ListThreadTodoDispatchEnvironmentsRequest,
  ListThreadTodoDispatchEnvironmentsResponse,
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
  ReadUsageActivityRequest,
  ReadUsageActivityResponse,
  AnalyzeUsageActivityRequest,
  AnalyzeUsageActivityResponse,
  OpenUsageActivityRequest,
} from "@pwragent/shared/contracts/usage-activity";
import type {
  ReadThreadFamilyPricingRequest,
  ReadThreadFamilyPricingResponse,
} from "@pwragent/shared/thread-family-pricing";
import type { PrActivitySnapshot } from "@pwragent/shared/contracts/pr-activity";
import { subscribeHeapSnapshot } from "./heap-snapshot";
import { subscribeBundledGitLfsAdvisory } from "./bundled-git-lfs-advisory";
import { subscribeGithubPrAuthenticationFailure } from "./github-pr-authentication-notice";
import { unwrapNavigationRead, withTranscriptRead } from "../shared/navigation-ipc-result";
import {
  KEYBINDINGS_CHANGED_CHANNEL,
  KEYBINDINGS_READ_CHANNEL,
  KEYBINDINGS_WRITE_CHANNEL,
  SAVED_PROMPTS_DELETE_CHANNEL,
  FACTORY_ROUTING_CHANNEL,
  FACTORY_PROMPT_CHANNEL,
  SAVED_PROMPTS_LIST_CHANNEL,
  SAVED_PROMPTS_SAVE_CHANNEL,
} from "../shared/ipc";
import type {
  SavedPrompt,
  SavedPromptDeleteRequest,
  SavedPromptSaveRequest,
  SavedPromptsListRequest,
  SavedPromptsListResult,
} from "@pwragent/shared/saved-prompts";
import type {
  KeybindingWriteRequest,
  KeybindingsSnapshot,
} from "../shared/keybindings";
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
import {
  NAVIGATION_MOVE_PROJECT_CHANNEL,
  NAVIGATION_PREFLIGHT_MOVE_PROJECT_CHANNEL,
  NAVIGATION_SET_PROJECT_CHECKOUT_GROUP_CHANNEL,
} from "../shared/ipc";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  DEFAULT_NAVIGATION_BROWSE_MODE,
  normalizeNavigationBrowseMode,
} from "@pwragent/shared/contracts/navigation";
import {
  DESKTOP_UI_LAYOUT_DEFAULTS,
  DESKTOP_DARK_THEME_DEFAULT,
  DESKTOP_LIGHT_THEME_DEFAULT,
  DESKTOP_APPEARANCE_FONTS_DEFAULT,
  DESKTOP_TEXT_SIZE_DEFAULT,
  isDesktopAppearanceDensity,
  isDesktopDarkTheme,
  isDesktopLightTheme,
  isDesktopTextSize,
  normalizeDesktopAppearanceFonts,
} from "@pwragent/shared/contracts/settings";
import { normalizeNavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import type {
  ApplyThreadModelMigrationRequest,
  ApplyThreadModelMigrationResponse,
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
  CancelThreadExecutionModeQueueRequest,
  CancelThreadExecutionModeQueueResponse,
  EnsureDirectoryLaunchpadRequest,
  EnsureDirectoryLaunchpadResponse,
  ForkThreadRequest,
  ForkThreadResponse,
  InterruptTurnRequest,
  StopThreadRequest,
  InterruptTurnResponse,
  DismissFailedSubAgentsRequest,
  DismissFailedSubAgentsResponse,
  StopSubAgentRequest,
  StopSubAgentResponse,
  ListCodexMcpServersRequest,
  ListCodexMcpServersResponse,
  ReadMcpAppRequest,
  ReadMcpAppResponse,
  CallMcpAppToolRequest,
  ListThreadMcpServersRequest,
  ListThreadMcpServersResponse,
  MaterializeDirectoryLaunchpadRequest,
  MaterializeDirectoryLaunchpadResponse,
  QueueThreadExecutionModeRequest,
  QueueThreadExecutionModeResponse,
  ReloadCodexMcpConfigRequest,
  ReloadCodexMcpConfigResponse,
  ReloadCodexMcpServersResponse,
  ReloadCodexMcpServersRequest,
  RemoveCodexMcpServerRequest,
  RemoveCodexMcpServerResponse,
  PreviewThreadRewindRequest,
  PreviewThreadRewindResponse,
  RewindThreadRequest,
  RewindThreadResponse,
  UndoThreadRewindRequest,
  UndoThreadRewindResponse,
  SignInThreadMcpServerRequest,
  StartCodexMcpServerLoginRequest,
  StartCodexMcpServerLoginResponse,
  LatestCodexConfigWarningResponse,
  SetAcpSessionRuntimeOptionRequest,
  SetAcpSessionRuntimeOptionResponse,
  SetThreadExecutionModeRequest,
  SetThreadExecutionModeResponse,
  SetThreadModelSettingsRequest,
  SetThreadModelSettingsResponse,
  SetThreadPrAutoDispatchRequest,
  SetThreadPrAutoDispatchResponse,
  SetEligibleThreadsPrAutoDispatchRequest,
  SetEligibleThreadsPrAutoDispatchResponse,
  CancelThreadPrAutoDispatchRequest,
  CancelThreadPrAutoDispatchResponse,
  SendThreadPrAutoDispatchNowRequest,
  SendThreadPrAutoDispatchNowResponse,
  TurnOffCodexFastEverywhereResponse,
  SteerTurnRequest,
  SteerTurnResponse,
  CheckThreadBranchDriftRequest,
  CheckThreadBranchDriftResponse,
  CompactThreadRequest,
  CompactThreadResponse,
  CodexEnvironmentSetupProgressEvent,
  ContinueThreadEnvironmentStartupRequest,
  ContinueThreadEnvironmentStartupResponse,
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
  StartReviewRequest,
  StartReviewResponse,
  StartThreadMigrationRequest,
  StartThreadMigrationResponse,
  StartThreadRequest,
  StartThreadResponse,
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
  DisconnectMcpConnectionRequest,
  MutateMcpConnectionResponse,
  RemoveMcpConnectionRequest,
  SetMcpConnectionEnabledRequest,
  SetMcpConnectionSelectForNewThreadsRequest,
  SetMcpConnectionProjectToolApprovalRequest,
  SetMcpConnectionToolApprovalRequest,
  BoatLinkTarget,
  BoatSignInMethod,
  ChangeThreadBoatSandboxRequest,
  ListThreadBoatSandboxesRequest,
  ListThreadBoatSandboxesResponse,
  ConnectBoatRequest,
  OpenBoatLinkResponse,
  SetBoatCleanupOnPrCloseRequest,
  SetBoatSandboxPolicyRequest,
  SetLinearPasteImagesRequest,
  FetchLinearPastedImagesRequest,
  FetchLinearPastedImagesResponse,
  ReadThreadMcpConnectionsRequest,
  SetThreadMcpConnectionsRequest,
  SetThreadMcpConnectionsResponse,
  ConnectPwrGitResponse,
  ConnectPwrSnapResponse,
  OpenPwrGitResponse,
  OpenPwrSnapResponse,
  PwrGitConnectionStatus,
  PwrSnapConnectionStatus,
  ReadPwrSnapConnectionStatusRequest,
} from "@pwragent/shared/contracts/mcp-connections";
import type {
  AutomationIdRequest,
  AutomationMutationResponse,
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
  DraftAutomationPromptRequest,
  DraftAutomationPromptResponse,
  GetAutomationRunArtifactRequest,
  GetAutomationRunArtifactResponse,
  CreateAutomationRequest,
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
  DesktopAppearanceDensity,
  DesktopAppearanceFonts,
  DesktopDarkTheme,
  DesktopLightTheme,
  DesktopAppearanceTheme,
  DesktopTextSize,
  ListDesktopPwrAgentProfilesResponse,
  PrAutoDispatchBudgetStatus,
  InspectCodeSignaturesRequest,
  InspectCodeSignaturesResponse,
  PickGhCommandResponse,
  PickGitCommandResponse,
  ManagedGitActionRequest,
  ManagedGitActionResponse,
  CheckDesktopCodexAuthProfileStatusRequest,
  CheckDesktopCodexAuthProfileStatusResponse,
  ClearDesktopSettingsSecretRequest,
  CompleteOnboardingCodexBootstrapRequest,
  DiscoverRecentProjectsRequest,
  DiscoverRecentProjectsResponse,
  CompleteOnboardingCodexBootstrapResponse,
  CreateDesktopPwrAgentProfileRequest,
  CreateDesktopPwrAgentProfileResponse,
  CreateDesktopCodexAuthProfileRequest,
  CreateDesktopCodexAuthProfileResponse,
  DeleteDesktopPwrAgentProfileRequest,
  DeleteDesktopPwrAgentProfileResponse,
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
  GithubEnterpriseDiscovery,
  WriteDesktopSettingsConfigRequest,
} from "@pwragent/shared/contracts/settings";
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
  MessagingPlatformStatus,
  MessagingPlatformStatusEvent,
  MessagingPairingEntry,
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
import type {
  ListBackendsRequest,
  ListBackendsResponse,
  CodexAppServerRestartResult,
  CodexAppServerRestartStatus,
  ListAcpAgentSettingsRequest,
  ListAcpAgentSettingsResponse,
  CancelProviderCatalogRefreshRequest,
  ProviderCatalogRefreshState,
  ReadProviderCatalogRefreshResponse,
  AcknowledgeAcpAgentUpdateRequest,
  AcknowledgeAcpAgentUpdateResponse,
} from "@pwragent/shared/contracts/backend";
import type {
  SetThreadAgentRequest,
  SetThreadTokenMiserRequest,
  SetThreadMonitorJobSuggestionsRequest,
  SetThreadTokenMiserResponse,
  SetThreadMonitorJobSuggestionsResponse,
  SetThreadJobMonitorCreationRequest,
  SetThreadJobMonitorCreationResponse,
  SetThreadAgentResponse,
  GetNavigationSnapshotRequest,
  GetNavigationSnapshotTransportRequest,
  NavigationBrowseMode,
  AttachDirectoryToThreadRequest,
  AttachDirectoryToThreadResponse,
  DetachDirectoryFromThreadRequest,
  DetachDirectoryFromThreadResponse,
  AddRemoteThreadPinRequest,
  AddRemoteThreadPinResponse,
  FederationJumpSearchRequest,
  FederationJumpSearchProgress,
  FederationJumpSearchResponse,
  MarkThreadSeenRequest,
  MarkThreadSeenResponse,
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
  SetThreadParentRequest,
  SetThreadParentResponse,
  SetThreadPinRequest,
  SetThreadPinResponse,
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
  PullRequestPollingHealthSnapshot,
  SetPullRequestPollingFocusRequest,
  SetTranscriptPullRequestsRequest,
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
  NavigationSnapshotTransportResponse,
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
import type { NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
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
  GenerateFederationInviteRequest,
  GenerateFederationInviteResponse,
  ImportFederationInviteRequest,
  ImportFederationInviteResponse,
  OpenFederationWindowRequest,
  OpenFederationWindowResponse,
  ReadFederationActivityRequest,
  ReadFederationActivityResponse,
  ReadFederationHealthRequest,
  ReadFederationHealthResponse,
  ReadOutpostHostPolicyRequest,
  ReadOutpostHostPolicyResponse,
  ReadOutpostModelProxiesResponse,
  SetOutpostModelProxyPlaceholderRequest,
  SetOutpostModelProxyPlaceholderResponse,
  TriggerOutpostUpdateRequest,
  TriggerOutpostUpdateResponse,
  ReadFederationInstanceLoadRequest,
  ReadFederationInstanceLoadResponse,
  ReadFederationDiagnosticsRequest,
  ReadFederationDiagnosticsResponse,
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
} from "@pwragent/shared/contracts/federation";
import type {
  OpenSubAgentTranscriptWindowRequest,
  OpenSubAgentTranscriptWindowResponse,
} from "@pwragent/shared/contracts/subagent-transcript";
import type {
  HandoffInstanceThreadRequest,
  HandoffInstanceThreadResult,
  CancelThreadHandoffRequest,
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
  OperatorFocusSnapshot,
  OpenStarMapWindowRequest,
  StarMapCommand,
  StarMapCommandResult,
  StarMapViewSnapshot,
} from "@pwragent/shared/contracts/star-map-tools";
import type {
  CodexModelProviderTestResult,
  CodexModelProviderImportScan,
} from "@pwragent/shared/codex-model-providers";
import type { WindowControlAction, WindowOpenMainViewRequest } from "../shared/ipc";
import type { SubmitServerRequestDispatchRequest } from "../shared/questionnaire-answer-images";
import type { StarMapIntakeDispatchRequest } from "../shared/star-map-intake";
import type { RendererErrorReport } from "../shared/renderer-error";
import type { RendererDiagnosticLogRequest } from "../shared/renderer-diagnostic";
import {
  readAllMachinesWindowFromArgv,
  readFederationWindowLabelFromArgv,
  readFederationWindowTargetFromArgv,
} from "../shared/federation-window";
import type {
  ImageUploadFallbackRequest,
  ImageUploadFallbackResponse,
  ImageUploadNormalizationLogRequest,
} from "../shared/image-normalization";
import type { HotCpuFinalCaptureFailedEvent, HotCpuPostCapEvent, HotCpuProfileCapturedEvent, HotCpuRearmableCapture, RearmHotCpuProfileRequest } from "../shared/hot-cpu-profile";
import type { MainProcessErrorEvent } from "../shared/main-process-error";
import type { ManagedRuntimeProgress } from "../shared/managed-runtime-progress";
import type { CodexUserUpdateState } from "../shared/codex-user-update";
import type {
  PwrSuiteAppId,
  PwrSuiteInstallerActionResult,
  PwrSuiteInstallerState,
} from "../shared/pwrsuite-installer";
import type { BundledGitLfsAdvisoryEvent } from "../shared/bundled-git-lfs";
import type {
  GithubPrAuthenticationFailureEvent,
  GithubPrSamlEnforcementEvent,
} from "../shared/github-pr-access";
import type {
  CaptureHeapSnapshotRequest,
  CaptureHeapSnapshotResult,
} from "../shared/heap-snapshot";
import type {
  CodexProtocolCaptureResult,
  CodexProtocolCaptureStatus,
} from "../shared/codex-protocol-capture";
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
} from "../shared/integrated-terminal";
import type {
  QuitBlockerQueueSnapshot,
  RevealQuitBlockerRequest,
  RevealQuitBlockerResponse,
} from "../shared/quit-blockers";
import type { RestartGateStatus } from "../shared/restart-gate";
import {
  AGENT_READ_QUEUED_TURN_CHANNEL,
  AGENT_CANCEL_QUEUED_TURN_CHANNEL,
  AGENT_RELEASE_QUEUED_TURN_CHANNEL,
  AGENT_CONTROL_THREAD_TURN_RECOVERY_CHANNEL,
  AGENT_MOVE_QUEUED_TURN_CHANNEL,
  AGENT_SET_QUEUED_TURN_PAUSED_CHANNEL,
  SCHEDULED_ACTIONS_CANCEL_CHANNEL,
  AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL,
  SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL,
  AGENT_NOTIFICATIONS_MANAGE_CHANNEL,
  SCHEDULED_ACTIONS_CREATE_CHANNEL,
  SCHEDULED_ACTIONS_LIST_CHANNEL,
  SCHEDULED_ACTIONS_SEND_NOW_CHANNEL,
  SCHEDULED_ACTIONS_UPDATE_CHANNEL,
  THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  THREAD_TODOS_DELTA_EVENT_CHANNEL,
  THREAD_TODOS_LIST_CHANNEL,
  THREAD_TODOS_SNAPSHOT_CHANNEL,
  THREAD_REVIEWS_LIST_CHANNEL,
  THREAD_REVIEWS_UPDATE_CHANNEL,
  THREAD_REVIEWS_READ_AUTO_FIX_CHANNEL,
  THREAD_REVIEWS_DISARM_AUTO_FIX_CHANNEL,
  THREAD_TODOS_LIST_PROJECTS_CHANNEL,
  THREAD_TODOS_RESOLVE_CHANNEL,
  THREAD_TODOS_RESOLVE_BATCH_CHANNEL,
  THREAD_TODOS_RUN_ACTION_CHANNEL,
  THREAD_PULL_REQUEST_MERGE_CHANNEL,
  THREAD_PULL_REQUEST_READ_MERGE_CHANNEL,
  THREAD_TODOS_SET_ITEM_CHECKED_CHANNEL,
  THREAD_TODOS_REVIEW_CI_DEPLOYMENT_CHANNEL,
  THREAD_TODOS_SET_ACCESS_CHANNEL,
  THREAD_TODOS_SET_PROJECT_CHANNEL,
  THREAD_TODOS_LIST_DISPATCH_ENVIRONMENTS_CHANNEL,
  OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL,
  RESOURCE_CHECKOUTS_CHANGED_CHANNEL,
  RESOURCE_CHECKOUTS_FOCUS_CHANNEL,
  RESOURCE_CHECKOUTS_READ_CHANNEL,
  RESOURCE_CHECKOUTS_OPEN_THREAD_CHANNEL,
  RESOURCE_CHECKOUTS_WINDOW_OPEN_CHANNEL,
  RESOURCE_CHECKOUTS_PERFORM_CHANNEL,
  OPERATOR_REQUESTS_DISMISS_QUESTION_CHANNEL,
  OPERATOR_REQUESTS_LIST_CHANNEL,
  OPERATOR_QUESTIONS_LIST_DISMISSED_CHANNEL,
  OPERATOR_REQUESTS_MARK_SEEN_CHANNEL,
  AGENT_CANCEL_THREAD_EXECUTION_MODE_QUEUE_CHANNEL,
  AGENT_APPLY_THREAD_MODEL_MIGRATION_CHANNEL,
  AGENT_EVENT_CHANNEL,
  AGENT_PLAN_STREAM_CHANNEL,
  AGENT_FORK_THREAD_CHANNEL,
  AGENT_LATEST_CODEX_CONFIG_WARNING_CHANNEL,
  APPEARANCE_CHANGED_EVENT_CHANNEL,
  AGENT_CHECK_THREAD_BRANCH_DRIFT_CHANNEL,
  AGENT_COMPACT_THREAD_CHANNEL,
  AGENT_CONTROL_THREAD_GOAL_CHANNEL,
  AGENT_READ_MCP_APP_CHANNEL,
  AGENT_CALL_MCP_APP_TOOL_CHANNEL,
  AGENT_LIST_THREAD_MCP_SERVERS_CHANNEL,
  AGENT_RELOAD_CODEX_MCP_CONFIG_CHANNEL,
  CODEX_MCP_SERVERS_LIST_CHANNEL,
  CODEX_MCP_SERVERS_RELOAD_CHANNEL,
  CODEX_THREAD_MCP_SERVER_SIGN_IN_CHANNEL,
  CODEX_MCP_SERVER_LOGIN_CHANNEL,
  CODEX_MCP_SERVER_REMOVE_CHANNEL,
  AGENT_INTERRUPT_TURN_CHANNEL,
  AGENT_STOP_THREAD_CHANNEL,
  AGENT_DISMISS_FAILED_SUB_AGENTS_CHANNEL,
  AGENT_STOP_SUB_AGENT_CHANNEL,
  AGENT_MATERIALIZE_DIRECTORY_LAUNCHPAD_CHANNEL,
  AGENT_LAUNCHPAD_CREATION_CHANNEL,
  AGENT_QUEUE_THREAD_EXECUTION_MODE_CHANNEL,
  AGENT_RETAIN_THREAD_BRANCH_DRIFT_CHANNEL,
  AGENT_PREVIEW_THREAD_REWIND_CHANNEL,
  AGENT_REWIND_THREAD_CHANNEL,
  AGENT_UNDO_THREAD_REWIND_CHANNEL,
  AGENT_IS_CLAUDE_RESUME_SESSION_MISSING_CHANNEL,
  AGENT_CONTINUE_CLAUDE_THREAD_IN_NEW_SESSION_CHANNEL,
  AGENT_SIGN_IN_CLAUDE_CHANNEL,
  AGENT_CANCEL_CLAUDE_SIGN_IN_CHANNEL,
  AGENT_CLAUDE_GATEWAY_CHANNEL,
  AGENT_RUN_CODEX_ENVIRONMENT_ACTION_CHANNEL,
  AGENT_STOP_CODEX_ENVIRONMENT_ACTION_CHANNEL,
  AGENT_SET_CODEX_THREAD_ENVIRONMENT_CHANNEL,
  CODEX_ENVIRONMENT_EDITOR_LIST_FILES_CHANNEL,
  CODEX_ENVIRONMENT_EDITOR_LIST_PROJECTS_CHANNEL,
  CODEX_ENVIRONMENT_EDITOR_READ_CHANNEL,
  CODEX_ENVIRONMENT_EDITOR_SAVE_CHANNEL,
  AGENT_SET_ACP_SESSION_RUNTIME_OPTION_CHANNEL,
  AGENT_SET_THREAD_EXECUTION_MODE_CHANNEL,
  AGENT_SET_THREAD_MODEL_SETTINGS_CHANNEL,
  AGENT_SET_THREAD_PR_AUTO_DISPATCH_CHANNEL,
  AGENT_CANCEL_THREAD_PR_AUTO_DISPATCH_CHANNEL,
  AGENT_SEND_THREAD_PR_AUTO_DISPATCH_NOW_CHANNEL,
  AGENT_TURN_OFF_CODEX_FAST_EVERYWHERE_CHANNEL,
  AGENT_LIST_PENDING_THREAD_STARTS_CHANNEL,
  AGENT_START_THREAD_CHANNEL,
  AGENT_START_REVIEW_CHANNEL,
  AGENT_START_TURN_CHANNEL,
  AGENT_SUBMIT_THREAD_REPLY_CHANNEL,
  AGENT_STEER_TURN_CHANNEL,
  AGENT_SUBMIT_SERVER_REQUEST_CHANNEL,
  AGENT_TRUST_CODEX_PROJECT_CHANNEL,
  AGENT_UPDATE_THREAD_EXPECTED_BRANCH_CHANNEL,
  ACP_AGENTS_LIST_CHANNEL,
  ANTIGRAVITY_SETUP_CHANNEL,
  GROK_SETUP_CHANNEL,
  OPENCODE_SETUP_CHANNEL,
  ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL,
  PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL,
  PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL,
  PROVIDER_CATALOG_REFRESH_READ_CHANNEL,
  PROVIDER_CATALOG_REFRESH_START_CHANNEL,
  AUTOMATIONS_CREATE_CHANNEL,
  AUTOMATIONS_DELETE_CHANNEL,
  AUTOMATIONS_DRAFT_PROMPT_CHANNEL,
  AUTOMATIONS_GET_RUN_ARTIFACT_CHANNEL,
  AUTOMATIONS_LIST_CHANNEL, AUTOMATIONS_OPEN_CHANNEL, AUTOMATIONS_READY_CHANNEL, AUTOMATIONS_LINK_CHANNEL,
  AUTOMATIONS_LIST_RUNS_CHANNEL,
  AUTOMATIONS_LOAD_ISSUES_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_READ_CHANNEL,
  AUTOMATIONS_ALLOCATE_WORKSPACE_CHANNEL,
  AUTOMATIONS_LIST_REPLAY_CANDIDATES_CHANNEL,
  AUTOMATIONS_REPLAY_INBOUND_CHANNEL,
  AUTOMATION_RUN_WINDOW_OPEN_CHANNEL,
  AUTOMATIONS_SEARCH_SENDERS_CHANNEL,
  AUTOMATIONS_PAUSE_CHANNEL,
  AUTOMATIONS_RESUME_CHANNEL,
  AUTOMATIONS_RUN_NOW_CHANNEL,
  AUTOMATIONS_UPDATE_CHANNEL,
  APP_CHANGELOG_DOCUMENT_READ_CHANNEL,
  APP_CHANGELOG_WINDOW_OPEN_CHANNEL,
  APP_LOG_DEBUG_COLLECTION_SET_CHANNEL,
  APP_LOG_ENTRY_EVENT_CHANNEL,
  APP_LOG_SNAPSHOT_READ_CHANNEL,
  APP_LOG_WINDOW_OPEN_CHANNEL,
  APP_LICENSE_DOCUMENT_READ_CHANNEL,
  APP_METADATA_READ_CHANNEL,
  APP_THIRD_PARTY_NOTICES_WINDOW_OPEN_CHANNEL,
  APP_UPDATE_CANCEL_DOWNLOAD_CHANNEL,
  APP_UPDATE_CANCEL_INSTALL_CHANNEL,
  APP_UPDATE_CHECK_CHANNEL,
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  APP_UPDATE_INSTALL_CHANNEL,
  APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL,
  APP_UPDATE_INSTALL_PROGRESS_READ_CHANNEL,
  APP_UPDATE_NOTICE_AGENTS_CHANNEL,
  APP_UPDATE_NOTICE_AGENT_SET_CHANNEL,
  APP_UPDATE_RELEASES_READ_CHANNEL,
  APP_UPDATE_STATUS_EVENT_CHANNEL,
  APP_UPDATE_STATUS_READ_CHANNEL,
  CLIPBOARD_WRITE_RICH_TEXT_CHANNEL,
  CLIPBOARD_WRITE_TEXT_CHANNEL,
  TRANSCRIPT_IMAGE_READ_CHANNEL,
  APP_SERVER_LIST_SKILLS_CHANNEL,
  APP_SERVER_GET_PR_ACTIVITY_CHANNEL,
  DECISIONS_PROFILE_DELETE_CHANNEL,
  DECISIONS_PROFILE_LIST_CHANNEL,
  DECISIONS_RAIL_ACTIVE_CHANNEL,
  DECISIONS_RAIL_BATCH_ACTION_CHANNEL,
  DECISIONS_RAIL_BATCH_CHANNEL,
  DECISIONS_RAIL_OPEN_RESULTS_CHANNEL,
  DECISIONS_RAIL_SNAPSHOT_CHANNEL,
  APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL,
  APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL,
  PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
  APP_SERVER_GET_CODEX_RESTART_STATUS_CHANNEL,
  APP_SERVER_RESTART_CODEX_CHANNEL,
  CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
  RESTART_GATE_RELEASE_CHANNEL,
  RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL,
  RESTART_GATE_STATUS_CHANNEL,
  APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL,
  APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL,
  APP_SERVER_GET_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL,
  APP_SERVER_DISMISS_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL,
  THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
  APP_SERVER_SCAN_THREAD_MAINTENANCE_CHANNEL,
  APP_SERVER_APPLY_THREAD_MAINTENANCE_CHANNEL,
  APP_SERVER_GET_THREAD_MAINTENANCE_RUN_CHANNEL,
  APP_SERVER_STOP_THREAD_MAINTENANCE_CHANNEL,
  THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL,
  THREAD_MAINTENANCE_SCAN_PROGRESS_EVENT_CHANNEL,
  WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL,
  GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_READ_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  CODEX_USER_UPDATE_READ_CHANNEL,
  CODEX_USER_UPDATE_START_CHANNEL,
  APP_SERVER_LIST_THREADS_CHANNEL,
  THREAD_SEARCH_CHANNEL,
  THREAD_SEARCH_PROGRESS_CHANNEL,
  THREAD_SEARCH_CANCEL_CHANNEL,
  APP_SERVER_ARCHIVE_THREAD_CHANNEL,
  APP_SERVER_ARCHIVE_WORKTREE_CHANNEL,
  APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL,
  APP_SERVER_MOVE_THREAD_TO_MAIN_CHECKOUT_CHANNEL,
  APP_SERVER_READ_THREAD_WORKTREE_LOCK_CHANNEL,
  APP_SERVER_REMOVE_LOCKED_THREAD_WORKTREES_CHANNEL,
  APP_SERVER_RECREATE_THREAD_WORKTREE_CHANNEL,
  APP_SERVER_PERSIST_THREAD_USAGE_ACTIVITY_CHANNEL,
  APP_SERVER_RESOLVE_MISSING_CODEX_THREADS_CHANNEL,
  APP_SERVER_RESTORE_THREAD_CHANNEL,
  APP_SERVER_RESTORE_WORKTREE_CHANNEL,
  APP_SERVER_RENAME_THREAD_CHANNEL,
  APP_SERVER_READ_THREAD_CHANNEL,
  APP_SERVER_INSPECT_TOKEN_MISER_OUTPUT_CHANNEL,
  APP_SERVER_ANALYZE_THREAD_TOOL_HISTORY_CHANNEL,
  APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL,
  APPLICATION_WORKSPACE_EXISTS_CHANNEL,
  APPLICATIONS_READ_CHANNEL,
  APPLICATION_OPEN_CHANNEL,
  MARKDOWN_COPY_REVEAL_CHANNEL,
  MARKDOWN_COPY_SAVE_CHANNEL,
  MARKDOWN_FILE_READ_CHANNEL,
  THREAD_ARTIFACTS_LIST_CHANNEL,
  PLAN_SAVE_TO_WORKSPACE_CHANNEL,
  HTML_PREVIEW_ASSETS_READ_CHANNEL,
  TRANSCRIPT_FILES_RESOLVE_CHANNEL,
  MARKDOWN_FILE_VIEWER_OPEN_CHANNEL,
  MARKDOWN_FILE_VIEWER_SNAPSHOT_CHANGED_CHANNEL,
  MARKDOWN_FILE_VIEWER_SNAPSHOT_READ_CHANNEL,
  SUB_AGENT_TRANSCRIPT_WINDOW_OPEN_CHANNEL,
  TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL,
  TOOL_OUTPUT_INCIDENT_EXPLORER_REFRESH_EVENT_CHANNEL,
  TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL,
  DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL,
  DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL,
  DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL,
  DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL,
  DIAGNOSTICS_TELEMETRY_EXPORT_STATUS_CHANNEL,
  INTEGRATED_TERMINAL_RENAME_CHANNEL,
  INTEGRATED_TERMINAL_CLOSE_CHANNEL,
  INTEGRATED_TERMINAL_CONTEXT_MENU_CHANNEL,
  INTEGRATED_TERMINAL_CREATE_CHANNEL,
  INTEGRATED_TERMINAL_ERROR_CHANNEL,
  INTEGRATED_TERMINAL_EXIT_CHANNEL,
  INTEGRATED_TERMINAL_LIST_CHANNEL,
  INTEGRATED_TERMINAL_OUTPUT_CHANNEL,
  INTEGRATED_TERMINAL_RESIZE_CHANNEL,
  INTEGRATED_TERMINAL_REVEAL_CHANNEL,
  INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
  INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL,
  INTEGRATED_TERMINAL_WRITE_CHANNEL,
  PATH_OPEN_CHANNEL,
  PATH_REVEAL_CHANNEL,
  BACKEND_LIST_CHANNEL,
  FEDERATION_READ_ACTIVITY_CHANNEL,
  FEDERATION_RESET_ACTIVITY_CHANNEL,
  FEDERATION_SET_TRAFFIC_CAPTURE_CHANNEL,
  FEDERATION_SET_ENABLED_CHANNEL,
  FEDERATION_OPEN_ACTIVITY_CHANNEL,
  FEDERATION_ACTIVITY_TOPMOST_CHANNEL,
  FEDERATION_GET_HEALTH_CHANNEL,
  FEDERATION_READ_INSTANCE_LOAD_CHANNEL,
  FEDERATION_READ_OUTPOST_HOST_POLICY_CHANNEL,
  FEDERATION_READ_OUTPOST_MODEL_PROXIES_CHANNEL,
  FEDERATION_RECONCILE_OUTPOST_MODEL_PROXIES_CHANNEL,
  FEDERATION_SET_OUTPOST_MODEL_PROXY_PLACEHOLDER_CHANNEL,
  FEDERATION_TRIGGER_OUTPOST_UPDATE_CHANNEL,
  FEDERATION_GET_DIAGNOSTICS_CHANNEL,
  FEDERATION_GENERATE_INVITE_CHANNEL,
  FEDERATION_IMPORT_INVITE_CHANNEL,
  FEDERATION_OPEN_WINDOW_CHANNEL,
  FEDERATION_OPEN_ALL_MACHINES_WINDOW_CHANNEL,
  FEDERATION_PIN_IMPACT_CHANNEL,
  FEDERATION_RESET_ENROLLMENT_CHANNEL,
  FEDERATION_SET_PEER_ROLE_CHANNEL,
  FEDERATION_REVOKE_PEER_CHANNEL,
  FEDERATION_HANDOFF_THREAD_CHANNEL,
  FEDERATION_PUSH_COMPOSER_FILE_CHANNEL,
  FEDERATION_CANCEL_COMPOSER_FILE_PUSH_CHANNEL,
  FEDERATION_COMPOSER_FILE_PUSH_PROGRESS_CHANNEL,
  FEDERATION_CANCEL_HANDOFF_THREAD_CHANNEL,
  FEDERATION_HANDOFF_THREAD_PROGRESS_CHANNEL,
  FEDERATION_STOP_HANDOFF_THREAD_WAIT_CHANNEL,
  FEDERATION_EVACUATION_CANCEL_CHANNEL,
  FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL,
  FEDERATION_EVACUATION_SNAPSHOT_CHANNEL,
  FEDERATION_EVACUATION_START_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  WINDOW_OPEN_EVACUATION_CHANNEL,
  FEDERATION_RETRY_HANDOFF_THREAD_NOW_CHANNEL,
  FEDERATION_SET_CELESTIAL_ICON_CHANNEL,
  FEDERATION_SET_SHORT_NAME_CHANNEL,
  FEDERATION_SET_EVENT_SUBSCRIPTIONS_CHANNEL,
  FEDERATION_WATCH_DIRECTORY_SET_CHANNEL,
  STAR_MAP_COMMAND_CHANNEL,
  STAR_MAP_COMMAND_RESULT_CHANNEL,
  STAR_MAP_FOCUS_MAIN_WINDOW_CHANNEL,
  STAR_MAP_INTAKE_CHANNEL,
  STAR_MAP_OPEN_THREAD_IN_MAIN_CHANNEL,
  STAR_MAP_OPEN_MANAGER_CHANNEL,
  STAR_MAP_OPEN_WINDOW_CHANNEL,
  STAR_MAP_PUBLISH_VIEW_CHANNEL,
  STAR_MAP_READ_ARRANGEMENT_CHANNEL,
  STAR_MAP_READ_WORKSPACE_CHANNEL,
  STAR_MAP_SET_CARD_POSITION_CHANNEL,
  STAR_MAP_WRITE_WORKSPACE_CHANNEL,
  FEDERATION_TAILSCALE_CONFIGURE_CHANNEL,
  FEDERATION_TAILSCALE_OPEN_LINK_CHANNEL,
  FEDERATION_TAILSCALE_STATUS_CHANNEL,
  FEDERATION_PAIRING_START_CHANNEL,
  FEDERATION_PAIRING_UPDATE_CHANNEL,
  FEDERATION_PAIRING_CANCEL_CHANNEL,
  FEDERATION_PAIRING_READ_CHANNEL,
  FEDERATION_PAIRING_EVENT_CHANNEL,
  FEDERATION_PAIRING_LIST_CANDIDATES_CHANNEL,
  FEDERATION_PAIRING_CLAIM_CHANNEL,
  FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL,
  FEDERATION_PAIRING_CONSUME_DEEP_LINK_CHANNEL,
  FEDERATION_PAIRING_DEEP_LINK_CHANNEL,
  FEDERATION_CHECK_ROUTES_CHANNEL,
  FEDERATION_CLOUDFLARE_SETUP_CHANNEL,
  FEDERATION_DIRECT_CONNECTIONS_CHANNEL,
  CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL,
  COMPOSER_DRAFT_CLEAR_CHANNEL,
  COMPOSER_DRAFT_LIST_CANDIDATES_CHANNEL,
  COMPOSER_DRAFT_LIST_LATEST_CHANNEL,
  COMPOSER_DRAFT_LIST_SENT_CHANNEL,
  COMPOSER_DRAFT_RECORD_HISTORY_CHANNEL,
  COMPOSER_DRAFT_SAVE_CHANNEL,
  NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL,
  HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
  HOT_CPU_POST_CAP_EVENT_CHANNEL,
  HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
  MAIN_PROCESS_ERROR_EVENT_CHANNEL,
  HOT_CPU_PROFILE_REARM_CHANNEL,
  HOT_CPU_PROFILE_REARMABLE_CHANNEL,
  IMAGE_UPLOAD_FALLBACK_CHANNEL,
  IMAGE_UPLOAD_NORMALIZATION_LOG_CHANNEL,
  MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL,
  MCP_CONNECTION_PWRSNAP_CONNECT_CHANNEL,
  MCP_CONNECTION_PWRSNAP_DOWNLOAD_CHANNEL,
  MCP_CONNECTION_PWRSNAP_OPEN_CHANNEL,
  MCP_CONNECTION_PWRSNAP_STATUS_CHANNEL,
  MCP_CONNECTION_PWRGIT_STATUS_CHANNEL,
  PWRSUITE_INSTALLER_CANCEL_CHANNEL,
  PWRSUITE_INSTALLER_EVENT_CHANNEL,
  PWRSUITE_INSTALLER_OPEN_CHANNEL,
  PWRSUITE_INSTALLER_READ_CHANNEL,
  PWRSUITE_INSTALLER_REVEAL_CHANNEL,
  PWRSUITE_INSTALLER_START_CHANNEL,
  MCP_CONNECTION_PWRGIT_CONNECT_CHANNEL,
  MCP_CONNECTION_PWRGIT_OPEN_CHANNEL,
  MCP_CONNECTION_PWRGIT_DOWNLOAD_CHANNEL,
  MCP_CONNECTION_BOAT_CONNECT_CHANNEL,
  MCP_CONNECTION_BOAT_OPEN_CHANNEL,
  MCP_CONNECTION_BOAT_SIGN_IN_CANCEL_CHANNEL,
  MCP_CONNECTION_BOAT_SIGN_IN_CHANNEL,
  MCP_CONNECTION_BOAT_SIGN_IN_OPEN_CHANNEL,
  MCP_CONNECTION_BOAT_THREAD_SANDBOXES_CHANNEL,
  MCP_CONNECTION_BOAT_THREAD_SANDBOX_CHANGE_CHANNEL,
  MCP_CONNECTION_SET_BOAT_CLEANUP_ON_PR_CLOSE_CHANNEL,
  MCP_CONNECTION_SET_BOAT_SANDBOX_POLICY_CHANNEL,
  MCP_CONNECTION_AUTHORIZE_CHANNEL,
  MCP_CONNECTION_SUBMIT_AUTHORIZE_CALLBACK_CHANNEL,
  MCP_CONNECTION_CANCEL_AUTHORIZE_CHANNEL,
  MCP_CONNECTION_CREATE_CHANNEL,
  MCP_CONNECTION_DISCONNECT_CHANNEL,
  MCP_CONNECTION_LIST_CHANNEL,
  MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
  MCP_CONNECTION_REMOVE_CHANNEL,
  MCP_CONNECTION_SET_ENABLED_CHANNEL,
  MCP_CONNECTION_SET_SELECT_FOR_NEW_THREADS_CHANNEL,
  MCP_CONNECTION_SET_TOOL_APPROVAL_CHANNEL,
  MCP_CONNECTION_SET_PROJECT_TOOL_APPROVAL_CHANNEL,
  MCP_CONNECTION_SET_LINEAR_PASTE_IMAGES_CHANNEL,
  MCP_CONNECTION_FETCH_LINEAR_PASTED_IMAGES_CHANNEL,
  MCP_CONNECTION_LIST_TOOLS_CHANNEL,
  MCP_CONNECTION_READ_IPC_BEARER_TOKEN_STATE_CHANNEL,
  MCP_CONNECTION_SET_THREAD_CHANNEL,
  MCP_CONNECTION_READ_THREAD_CHANNEL,
  MCP_CONNECTION_DESCRIBE_THREAD_CHANNEL,
  MCP_CONNECTION_UPDATE_CHANNEL,
  MCP_CONNECTION_PROBE_CHANNEL,
  MCP_CONNECTION_RESOLVE_ICONS_CHANNEL,
  MCP_CONNECTION_TEST_STDIO_CHANNEL,
  MCP_CONNECTION_GITHUB_INSPECT_CHANNEL,
  MCP_CONNECTION_GITHUB_TEST_CHANNEL,
  MCP_CONNECTION_SCAN_AGENT_IMPORTS_CHANNEL,
  MCP_CONNECTION_COPY_AGENT_IMPORT_CHANNEL,
  MCP_CONNECTION_COPY_AGENT_IMPORTS_BATCH_CHANNEL,
  MESSAGING_APPROVE_PAIRING_CHANNEL,
  MESSAGING_CLEAR_DEFAULT_AGENT_CHANNEL,
  MESSAGING_GENERATE_PAIRING_TOKEN_CHANNEL,
  MESSAGING_LIST_TELEGRAM_CONNECTIONS_CHANNEL,
  MESSAGING_SAVE_TELEGRAM_CONNECTION_CHANNEL,
  MESSAGING_GET_ACTIVITY_SUMMARY_CHANNEL,
  MESSAGING_GET_PLATFORM_STATUSES_CHANNEL,
  MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL,
  MESSAGING_LIST_ACTIVITY_CHANNEL,
  MESSAGING_RBAC_READ_POLICY_CHANNEL,
  MESSAGING_RBAC_READ_SUBJECTS_CHANNEL,
  MESSAGING_RBAC_WRITE_ROLE_CHANNEL,
  MESSAGING_RBAC_DELETE_ROLE_CHANNEL,
  MESSAGING_RBAC_WRITE_ATTACHMENT_CHANNEL,
  MESSAGING_RBAC_DELETE_ATTACHMENT_CHANNEL,
  MESSAGING_RBAC_SET_ENFORCED_CHANNEL,
  MESSAGING_LIST_INBOUND_TOPICS_CHANNEL,
  MESSAGING_LIST_PAIRING_REQUESTS_CHANNEL,
  MESSAGING_LIST_ROUTES_CHANNEL,
  MESSAGING_OPEN_ACTIVITY_WINDOW_CHANNEL,
  MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL,
  MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL,
  MESSAGING_REJECT_PAIRING_CHANNEL,
  MESSAGING_READ_TELEGRAM_PAIRING_GRANTS_CHANNEL,
  MESSAGING_LIST_TELEGRAM_CONNECTION_CONVERSATIONS_CHANNEL,
  MESSAGING_REVOKE_TELEGRAM_PAIRING_GRANT_CHANNEL,
  MESSAGING_RESET_TOOL_UPDATE_BINDINGS_CHANNEL,
  MESSAGING_SET_ENABLED_CHANNEL,
  MESSAGING_SET_DEFAULT_AGENT_CHANNEL,
  MESSAGING_SHUTDOWN_RUNTIME_CHANNEL,
  MESSAGING_START_INBOUND_PREVIEW_CHANNEL,
  MESSAGING_STOP_INBOUND_PREVIEW_CHANNEL,
  MESSAGING_UNBIND_THREAD_CHANNEL,
  NAVIGATION_GET_GH_STATUS_CHANNEL,
  NAVIGATION_GET_GLAB_STATUS_CHANNEL,
  NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL,
  NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL,
  NAVIGATION_DETACH_THREAD_PR_CHANNEL,
  NAVIGATION_LIST_MODEL_SETTINGS_RECENTS_CHANNEL,
  NAVIGATION_LIST_RECENT_FILE_REFERENCES_CHANNEL,
  NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL,
  NAVIGATION_PICK_FILE_FROM_DISK_CHANNEL,
  NAVIGATION_PICK_REFERENCE_FROM_DISK_CHANNEL,
  NAVIGATION_INSPECT_PDF_REFERENCE_PATHS_CHANNEL,
  NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL,
  NAVIGATION_READ_TRANSCRIPT_AUDIO_CHANNEL,
  NAVIGATION_RENDER_TRANSCRIPT_PDF_COVER_CHANNEL,
  NAVIGATION_OPEN_TRANSCRIPT_PDF_CHANNEL,
  NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL,
  NAVIGATION_RECORD_MODEL_SETTINGS_RECENT_CHANNEL,
  NAVIGATION_RECORD_RECENT_FILE_REFERENCES_CHANNEL,
  NAVIGATION_REFRESH_THREAD_PRS_CHANNEL,
  NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL,
  GITHUB_PR_POLLING_HEALTH_READ_CHANNEL,
  GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL,
  NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL,
  NAVIGATION_SET_PR_POLLING_FOCUS_CHANNEL,
  TRANSCRIPT_SET_PULL_REQUESTS_CHANNEL,
  TRANSCRIPT_PULL_REQUEST_STATUSES_CHANNEL,
  TRANSCRIPT_SET_FORGE_REFERENCES_CHANNEL,
  TRANSCRIPT_FORGE_REFERENCE_STATUSES_CHANNEL,
  NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL,
  NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL,
  NAVIGATION_LIST_WORKTREE_OTHER_CHANGES_CHANNEL,
  NAVIGATION_GET_WORKTREE_OTHER_CHANGE_DIFF_CHANNEL,
  NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL,
  NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
  NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL,
  NAVIGATION_READ_WORKTREE_IMAGE_CHANNEL,
  FEDERATION_JUMP_SEARCH_CHANNEL,
  FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL,
  NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL,
  NAVIGATION_REMOVE_REMOTE_THREAD_PIN_CHANNEL,
  NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL,
  NAVIGATION_SET_REMOTE_THREAD_LOCAL_PIN_CHANNEL,
  NAVIGATION_REORDER_DIRECTORY_PINS_CHANNEL,
  NAVIGATION_REORDER_THREAD_PINS_CHANNEL,
  NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL,
  NAVIGATION_MARK_THREAD_SEEN_CHANNEL,
  NAVIGATION_SET_BROWSE_MODE_CHANNEL,
  NAVIGATION_SET_RESUME_STATE_CHANNEL,
  NAVIGATION_SET_PINNED_GROUP_COLLAPSED_CHANNEL,
  NAVIGATION_SET_SUBTHREADS_COLLAPSED_CHANNEL,
  NAVIGATION_SET_DIRECTORY_PIN_CHANNEL,
  NAVIGATION_SET_DIRECTORY_THREADS_COLLAPSED_CHANNEL,
  NAVIGATION_SET_PROJECT_FORGE_AUTOMATION_CHANNEL,
  NAVIGATION_LIST_PROJECT_HELD_WAKEUPS_CHANNEL,
  NAVIGATION_RESOLVE_PROJECT_HELD_WAKEUPS_CHANNEL,
  NAVIGATION_SET_THREAD_PARENT_CHANNEL,
  NAVIGATION_SET_THREAD_AGENT_CHANNEL,
  NAVIGATION_SET_THREAD_TOKEN_MISER_CHANNEL,
  NAVIGATION_SET_THREAD_MONITOR_JOB_SUGGESTIONS_CHANNEL,
  NAVIGATION_SET_THREAD_JOB_MONITOR_CREATION_CHANNEL,
  NAVIGATION_SET_THREAD_PIN_CHANNEL,
  NAVIGATION_SET_THREAD_SETTLED_CHANNEL,
  NAVIGATION_UNDO_THREAD_PLACEMENT_CHANNEL,
  WINDOW_UNDO_THREAD_ACTION_CHANNEL,
  NAVIGATION_SETTLE_DIRECTORY_UNPINNED_CHANNEL,
  NAVIGATION_SET_THREAD_SNOOZE_CHANNEL,
  NAVIGATION_SET_THREAD_REACTION_CHANNEL,
  NAVIGATION_SET_THREAD_LOCK_CHANNEL,
  NAVIGATION_SET_THREAD_CHECKOUT_HIBERNATION_CHANNEL,
  NAVIGATION_RECENT_THREAD_LOCK_NOTES_CHANNEL,
  NAVIGATION_REMEMBER_THREAD_LOCK_NOTE_CHANNEL,
  NAVIGATION_FORGET_THREAD_LOCK_NOTE_CHANNEL,
  NAVIGATION_SET_THREAD_TOOL_INCIDENT_NOTICE_CHANNEL,
  NAVIGATION_PENDING_THREAD_SPEND_ALERTS_CHANNEL,
  NAVIGATION_ACKNOWLEDGE_THREAD_SPEND_ALERT_CHANNEL,
  NAVIGATION_CONTINUE_THREAD_ENVIRONMENT_STARTUP_CHANNEL,
  NAVIGATION_ACKNOWLEDGE_THREAD_ENVIRONMENT_FAILURE_CHANNEL,
  NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL,
  NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL,
  NAVIGATION_QUERY_RELEASE_CHANNEL,
  NAVIGATION_PROJECT_PROOF_CHANNEL,
  NAVIGATION_ATTENTION_VIEW_RELEASE_CHANNEL,
  NAVIGATION_REMOVE_DIRECTORY_CHANNEL,
  NAVIGATION_MARK_DIRECTORY_SEEN_CHANNEL,
  NAVIGATION_SNAPSHOT_CHANNEL,
  NAVIGATION_UPDATE_SUBTHREAD_ORDER_CHANNEL,
  NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL,
  ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL,
  PRELOAD_LOG_CHANNEL,
  STARTUP_PROFILE_EVENT_CHANNEL,
  PROFILES_CREATE_CHANNEL,
  APP_GET_BOOT_INFO_CHANNEL,
  APP_QUIT_CHANNEL,
  APP_WAIT_FOR_PROFILE_ALIVE_CHANNEL,
  QUIT_BLOCKERS_READ_CHANNEL,
  QUIT_BLOCKER_REVEAL_CHANNEL,
  PROFILES_ACTIVATE_GRADUATED_BOOTSTRAP_CHANNEL,
  PROFILES_DELETE_CHANNEL,
  PROFILES_GRADUATE_BOOTSTRAP_CONFIG_CHANNEL,
  PROFILES_LIST_CHANNEL,
  PROFILES_OPEN_CHANNEL,
  PROFILES_REORDER_CHANNEL,
  PROFILES_SET_CODEX_PROFILE_CHANNEL,
  PROFILES_SET_DEFAULT_CHANNEL,
  PROFILES_SET_MENU_VISIBILITY_CHANNEL,
  PROFILES_WRITE_SECRETS_CHANNEL,
  RENDERER_ERROR_REPORT_CHANNEL,
  RUNTIME_IDENTITY_CHANNEL,
  LAUNCHPAD_ACCESS_NOTICE_DISMISS_CHANNEL,
  LAUNCHPAD_ACCESS_NOTICE_READ_CHANNEL,
  SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL,
  SETTINGS_CLEAR_SECRET_CHANNEL,
  SETTINGS_API_KEY_CREATE_CHANNEL,
  SETTINGS_API_KEY_UPDATE_CHANNEL,
  SETTINGS_API_KEY_ROTATE_CHANNEL,
  SETTINGS_API_KEY_DELETE_CHANNEL,
  SETTINGS_API_KEY_PROMOTE_LEGACY_CHANNEL,
  SETTINGS_API_KEY_TEST_CHANNEL,
  SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL,
  SETTINGS_SET_CODEX_MODEL_PROVIDER_KEY_CHANNEL,
  SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL,
  SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL,
  SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL,
  SETTINGS_CREATE_CODEX_AUTH_PROFILE_CHANNEL,
  SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL,
  SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL,
  SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL,
  SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL,
  SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL,
  SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL,
  SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL,
  SETTINGS_START_APP_ICON_DRAG_CHANNEL,
  SETTINGS_INSPECT_CODE_SIGNATURES_CHANNEL,
  SETTINGS_PICK_GH_COMMAND_CHANNEL,
  SETTINGS_PICK_GLAB_COMMAND_CHANNEL,
  SETTINGS_PICK_GIT_COMMAND_CHANNEL,
  SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL,
  SETTINGS_MANAGED_GIT_ACTION_CHANNEL,
  SETTINGS_DISCOVER_GITHUB_ENTERPRISE_CHANNEL,
  SETTINGS_DISCOVER_FORGE_HOSTS_CHANNEL,
  SETTINGS_READ_CHANNEL,
  TOKEN_MISER_READ_USAGE_CHANNEL,
  SETTINGS_READ_BOOTSTRAP_CHANNEL,
  SETTINGS_READ_FULL_ACCESS_POLICY_CHANNEL,
  SETTINGS_READ_MESSAGING_CHANNEL,
  SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
  SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL,
  SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL,
  SETTINGS_REPLACE_SECRET_CHANNEL,
  SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL,
  SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
  SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
  SETTINGS_TEST_CREDENTIALS_CHANNEL,
  SETTINGS_LINE_RICH_MENU_CHANNEL,
  SETTINGS_LIST_DECISION_MODELS_CHANNEL,
  SETTINGS_WRITE_CONFIG_CHANNEL,
  SETTINGS_MANAGED_EMBEDDINGS_CHANNEL,
  THREAD_MIGRATION_LIST_SOURCES_CHANNEL,
  THREAD_MIGRATION_LIST_SOURCE_THREADS_CHANNEL,
  THREAD_MIGRATION_RETRY_CHANNEL,
  THREAD_MIGRATION_START_CHANNEL,
  WINDOW_FOCUS_SYNC_CHANNEL,
  WINDOW_FULLSCREEN_SYNC_CHANNEL,
  WINDOW_CONTROL_CHANNEL,
  WINDOW_FRAME_SYNC_CHANNEL,
  WINDOW_OPEN_MAIN_VIEW_CHANNEL,
  WINDOW_OPEN_NEW_THREAD_CHANNEL,
  WINDOW_OPEN_SETTINGS_CHANNEL,
  WINDOW_POINTER_SNAPSHOT_CHANNEL,
  WINDOW_REPLAY_ONBOARDING_CHANNEL,
  WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL,
  WINDOW_SHOW_THREAD_CHANNEL,
  WINDOW_SHOW_QUIT_BLOCKERS_CHANNEL,
  APP_MENU_MODEL_CHANNEL,
  APP_MENU_POPUP_CHANNEL,
} from "../shared/ipc";
import type { AppMenuTopLevel, AppMenuPopupRequest } from "../shared/app-menu";
import type { RuntimeIdentity } from "../shared/runtime-identity";
import type { WindowPointerSnapshot } from "../shared/window-pointer";
import type { WindowShowThreadRequest } from "../shared/window-show-thread";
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
} from "../shared/app-metadata";

function recordPreloadLog(
  level: "debug" | "info" | "warn",
  message: string,
  details?: unknown,
): void {
  ipcRenderer.send(PRELOAD_LOG_CHANNEL, {
    details,
    level,
    message,
  });
}

function isEnvEnabled(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}

signalNativeCopies(window, ipcRenderer);

const startupProfileEnabled =
  isEnvEnabled(process.env.PWRAGENT_STARTUP_PROFILE) ||
  isEnvEnabled(process.env.PWRAGENT_STARTUP_CPU_PROFILING);
const preloadStartedAt = performance.now();

function recordStartupProfileRendererEvent(
  type: string,
  detail?: Record<string, unknown>,
): void {
  if (!startupProfileEnabled) {
    return;
  }

  ipcRenderer.send(STARTUP_PROFILE_EVENT_CHANNEL, {
    source: "renderer",
    type,
    detail: {
      preloadElapsedMs: Number((performance.now() - preloadStartedAt).toFixed(3)),
      ...(detail ?? {}),
    },
  });
}

async function invokeWithStartupProfileTiming<T>(
  label: string,
  channel: string,
  ...args: unknown[]
): Promise<T> {
  if (!startupProfileEnabled) {
    return await ipcRenderer.invoke(channel, ...args);
  }

  const startedAt = performance.now();
  recordStartupProfileRendererEvent("ipc-renderer:start", {
    channel,
    label,
  });

  try {
    const result = await ipcRenderer.invoke(channel, ...args);
    recordStartupProfileRendererEvent("ipc-renderer:end", {
      channel,
      durationMs: Number((performance.now() - startedAt).toFixed(3)),
      label,
      ok: true,
    });
    return result as T;
  } catch (error) {
    recordStartupProfileRendererEvent("ipc-renderer:end", {
      channel,
      durationMs: Number((performance.now() - startedAt).toFixed(3)),
      error: error instanceof Error ? error.message : String(error),
      label,
      ok: false,
    });
    throw error;
  }
}

recordPreloadLog("debug", "start", {
  contextIsolated: process.contextIsolated,
  platform: process.platform,
  electron: process.versions.electron
});
recordStartupProfileRendererEvent("preload-start", {
  contextIsolated: process.contextIsolated,
  platform: process.platform,
});

const isDevelopment = process.env.NODE_ENV !== "production";

const subscribeToAgentEvent = subscribeToDecodedAgentEvents(
  (callback) => {
    const generation = crypto.randomUUID();
    const listener = (_event: Electron.IpcRendererEvent, frame: PlanStreamFrame, sourceGeneration?: string) => {
      if (sourceGeneration !== undefined && sourceGeneration !== generation) return;
      callback(frame);
    };
    ipcRenderer.on(AGENT_EVENT_CHANNEL, listener);
    void ipcRenderer.invoke(AGENT_PLAN_STREAM_CHANNEL, generation, true)
      .catch((error) => recordPreloadLog("warn", "Could not enable compact plan delivery", String(error)));
    return () => {
      ipcRenderer.off(AGENT_EVENT_CHANNEL, listener);
      void ipcRenderer.invoke(AGENT_PLAN_STREAM_CHANNEL, generation, false)
        .catch((error) => recordPreloadLog("warn", "Could not close compact plan delivery", String(error)));
    };
  },
);

const subscribeToUsageActivityFocus = createUsageActivityFocusSubscription(ipcRenderer);

let federationJumpSearchRequestSequence = 0;
let threadSearchRequestSequence = 0;

// The first link can arrive after preload but before Factory mounts.
let pendingDreamingLink = false;
const dreamingListeners = new Set<() => void>();
ipcRenderer.on(FACTORY_SELECT_DREAMING_CHANNEL, () => {
  pendingDreamingLink = !dreamingListeners.size;
  for (const select of dreamingListeners) select();
});

const desktopApi = Object.freeze({
  dictation: {
    start: (id) => ipcRenderer.invoke(DICTATION_START_CHANNEL, id),
    audio: (id, pcm) => ipcRenderer.invoke(DICTATION_AUDIO_CHANNEL, id, pcm),
    finish: (id) => ipcRenderer.invoke(DICTATION_FINISH_CHANNEL, id),
    cancel: (id) => ipcRenderer.invoke(DICTATION_CANCEL_CHANNEL, id),
    installAppleAssets: () => ipcRenderer.invoke(DICTATION_INSTALL_APPLE_ASSETS_CHANNEL),
    onEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, value: DictationEvent) => callback(value);
      ipcRenderer.on(DICTATION_EVENT_CHANNEL, listener);
      return () => { ipcRenderer.removeListener(DICTATION_EVENT_CHANNEL, listener); };
    },
  } satisfies DictationApi,
  manageThreadDependencies: async (request: import("@pwragent/shared/contracts/thread-dependencies").ManageThreadDependenciesRequest): Promise<import("@pwragent/shared/contracts/thread-dependencies").ManageThreadDependenciesResponse> =>
    await ipcRenderer.invoke("thread:dependencies", request),
  manageThreadPrWatches: async (request: import("@pwragent/shared/contracts/thread-pr-watches").ThreadPrWatchesRequest): Promise<import("@pwragent/shared/contracts/thread-pr-watches").ThreadPrWatchesResponse> =>
    await ipcRenderer.invoke("thread:prWatches", request),
  listPullRequestArtifacts: async (
    request: import("@pwragent/shared/contracts/pull-request-artifacts").ListPullRequestArtifactsRequest,
  ): Promise<import("@pwragent/shared/contracts/pull-request-artifacts").ListPullRequestArtifactsResponse> =>
    await ipcRenderer.invoke("pwragent:pull-request-artifacts:list", request),
  publishPullRequestReviewArtifact: async (
    request: import("@pwragent/shared/contracts/pull-request-artifacts").PublishReviewArtifactRequest,
  ): Promise<import("@pwragent/shared/contracts/pull-request-artifacts").PublishReviewArtifactResponse> =>
    await ipcRenderer.invoke("pwragent:pull-request-artifacts:publish-review", request),
  manageThreadPendingWakes: async (request: import("@pwragent/shared/contracts/thread-pending-wakes").ThreadPendingWakesRequest): Promise<import("@pwragent/shared/contracts/thread-pending-wakes").ThreadPendingWakesResponse> =>
    await ipcRenderer.invoke("thread:pendingWakes", request),
  nativeVoiceCapability: () => ipcRenderer.invoke(NATIVE_VOICE_CAPABILITY_CHANNEL),
  startNativeVoice: (request: NativeVoiceStart) => ipcRenderer.invoke(NATIVE_VOICE_START_CHANNEL, request),
  stopNativeVoice: (request: NativeVoiceStop) => ipcRenderer.invoke(NATIVE_VOICE_STOP_CHANNEL, request),
  sendNativeVoiceCameraCue: (request: VoiceCameraCue) => ipcRenderer.invoke(NATIVE_VOICE_CAMERA_CUE_CHANNEL, request),
  setNativeVoiceCamera: (request: VoiceCameraRequest) => ipcRenderer.invoke(NATIVE_VOICE_CAMERA_CHANNEL, request),
  analyzeNativeVoiceCamera: (request: VoiceCameraFrame) => ipcRenderer.invoke(NATIVE_VOICE_CAMERA_FRAME_CHANNEL, request),
  checkNativeVoiceCameraRepeat: (request: VoiceCameraRepeatCheck) => ipcRenderer.invoke(NATIVE_VOICE_CAMERA_REPEAT_CHANNEL, request),
  sendNativeVoiceText: (request: NativeVoiceText) => ipcRenderer.invoke(NATIVE_VOICE_TEXT_CHANNEL, request),
  respondToNativeVoice: (request: NativeVoiceResponse): Promise<void> => ipcRenderer.invoke(NATIVE_VOICE_RESPOND_CHANNEL, request),
  publishOperatorFocus: (focus: OperatorFocusSnapshot): Promise<void> => ipcRenderer.invoke(OPERATOR_FOCUS_PUBLISH_CHANNEL, focus),
  onNativeVoiceEvent: (callback: (event: NativeVoiceEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, notification: NativeVoiceEvent) => callback(notification);
    ipcRenderer.on(NATIVE_VOICE_EVENT_CHANNEL, listener);
    return () => { ipcRenderer.removeListener(NATIVE_VOICE_EVENT_CHANNEL, listener); };
  },
  ping: () => "pong",
  onPasteWithoutFormattingRequested: createPlainTextPasteSubscription(ipcRenderer),
  pasteWithoutFormatting: (): void => { ipcRenderer.send(PASTE_WITHOUT_FORMATTING_CHANNEL); },
  replayFixtureActive: Boolean(process.env.PWRAGENT_REPLAY_FIXTURE_PATH),
  // Clipboard writes go through the main process: the sandboxed preload's
  // `electron` module does not expose `clipboard`.
  copyText: async (text: string): Promise<void> => {
    await ipcRenderer.invoke(CLIPBOARD_WRITE_TEXT_CHANNEL, text);
  },
  copyRichText: async (payload: { text: string; html: string }): Promise<void> => {
    await ipcRenderer.invoke(CLIPBOARD_WRITE_RICH_TEXT_CHANNEL, payload);
  },
  readTranscriptImage: async (url: string): Promise<{ dataBase64: string; mimeType: string }> =>
    await ipcRenderer.invoke(TRANSCRIPT_IMAGE_READ_CHANNEL, url),
  listMcpConnections: async (request?: ListMcpConnectionsRequest): Promise<ListMcpConnectionsResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_LIST_CHANNEL, request),
  onMcpConnectionsChanged: (
    callback: (event: McpConnectionsChangedEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: McpConnectionsChangedEvent,
    ) => callback(payload);
    ipcRenderer.on(MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  createMcpConnection: async (
    request: CreateMcpConnectionRequest,
  ): Promise<CreateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_CREATE_CHANNEL, request),
  authorizeMcpConnection: async (
    request: AuthorizeMcpConnectionRequest,
  ): Promise<AuthorizeMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_AUTHORIZE_CHANNEL, request),
  submitMcpAuthorizationCallback: async (
    request: SubmitMcpAuthorizationCallbackRequest,
  ): Promise<SubmitMcpAuthorizationCallbackResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SUBMIT_AUTHORIZE_CALLBACK_CHANNEL, request),
  cancelMcpConnectionAuthorization: async (
    request: CancelMcpConnectionAuthorizationRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_CANCEL_AUTHORIZE_CHANNEL, request),
  disconnectMcpConnection: async (
    request: DisconnectMcpConnectionRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_DISCONNECT_CHANNEL, request),
  removeMcpConnection: async (
    request: RemoveMcpConnectionRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_REMOVE_CHANNEL, request),
  updateMcpConnection: async (
    request: UpdateMcpConnectionRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_UPDATE_CHANNEL, request),
  probeMcpConnection: async (
    request: ProbeMcpConnectionRequest,
  ): Promise<ProbeMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PROBE_CHANNEL, request),
  resolveMcpConnectionIcons: async (
    request: ResolveMcpConnectionIconsRequest = {},
  ): Promise<ResolveMcpConnectionIconsResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_RESOLVE_ICONS_CHANNEL, request),
  testMcpStdioConnection: async (
    request: TestMcpStdioConnectionRequest,
  ): Promise<TestMcpStdioConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_TEST_STDIO_CHANNEL, request),
  inspectGithubMcpSetup: async (
    request: InspectGithubMcpSetupRequest = {},
  ): Promise<InspectGithubMcpSetupResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_GITHUB_INSPECT_CHANNEL, request),
  testGithubMcpConnection: async (
    request: TestGithubMcpConnectionRequest,
  ): Promise<TestGithubMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_GITHUB_TEST_CHANNEL, request),
  scanAgentMcpConfigs: async (
    request: ScanAgentMcpConfigsRequest = {},
  ): Promise<ScanAgentMcpConfigsResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SCAN_AGENT_IMPORTS_CHANNEL, request),
  copyAgentMcpConfig: async (
    request: CopyAgentMcpConfigRequest,
  ): Promise<CopyAgentMcpConfigResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_COPY_AGENT_IMPORT_CHANNEL, request),
  copyAgentMcpConfigs: async (
    request: CopyAgentMcpConfigsRequest,
  ): Promise<CopyAgentMcpConfigsResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_COPY_AGENT_IMPORTS_BATCH_CHANNEL, request),
  setMcpConnectionEnabled: async (
    request: SetMcpConnectionEnabledRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SET_ENABLED_CHANNEL, request),
  setMcpConnectionSelectForNewThreads: async (
    request: SetMcpConnectionSelectForNewThreadsRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(
      MCP_CONNECTION_SET_SELECT_FOR_NEW_THREADS_CHANNEL,
      request,
    ),
  setMcpConnectionToolApproval: async (
    request: SetMcpConnectionToolApprovalRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SET_TOOL_APPROVAL_CHANNEL, request),
  setMcpConnectionProjectToolApproval: async (
    request: SetMcpConnectionProjectToolApprovalRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SET_PROJECT_TOOL_APPROVAL_CHANNEL, request),
  connectBoat: async (request: ConnectBoatRequest): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_BOAT_CONNECT_CHANNEL, request),
  startBoatSignIn: async (method: BoatSignInMethod): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_BOAT_SIGN_IN_CHANNEL, { method }),
  cancelBoatSignIn: async (): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_BOAT_SIGN_IN_CANCEL_CHANNEL),
  openBoatSignInPage: async (): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_BOAT_SIGN_IN_OPEN_CHANNEL),
  listThreadBoatSandboxes: async (
    request: ListThreadBoatSandboxesRequest,
  ): Promise<ListThreadBoatSandboxesResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_BOAT_THREAD_SANDBOXES_CHANNEL, request),
  changeThreadBoatSandbox: async (
    request: ChangeThreadBoatSandboxRequest,
  ): Promise<ListThreadBoatSandboxesResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_BOAT_THREAD_SANDBOX_CHANGE_CHANNEL, request),
  setBoatSandboxPolicy: async (
    request: SetBoatSandboxPolicyRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SET_BOAT_SANDBOX_POLICY_CHANNEL, request),
  setBoatCleanupOnPrClose: async (
    request: SetBoatCleanupOnPrCloseRequest,
  ): Promise<MutateMcpConnectionResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SET_BOAT_CLEANUP_ON_PR_CLOSE_CHANNEL, request),
  openBoatLink: async (target: BoatLinkTarget): Promise<OpenBoatLinkResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_BOAT_OPEN_CHANNEL, { target }),
  setLinearPasteImages: async (request: SetLinearPasteImagesRequest): Promise<void> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SET_LINEAR_PASTE_IMAGES_CHANNEL, request),
  fetchLinearPastedImages: async (
    request: FetchLinearPastedImagesRequest,
  ): Promise<FetchLinearPastedImagesResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_FETCH_LINEAR_PASTED_IMAGES_CHANNEL, request),
  listMcpConnectionTools: async (
    request: ListMcpConnectionToolsRequest,
  ): Promise<ListMcpConnectionToolsResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_LIST_TOOLS_CHANNEL, request),
  readMcpIpcBearerTokenState: async (
    request: ReadMcpIpcBearerTokenStateRequest,
  ): Promise<ReadMcpIpcBearerTokenStateResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_READ_IPC_BEARER_TOKEN_STATE_CHANNEL, request),
  setThreadMcpConnections: async (
    request: SetThreadMcpConnectionsRequest,
  ): Promise<SetThreadMcpConnectionsResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_SET_THREAD_CHANNEL, request),
  readThreadMcpConnections: async (
    request: ReadThreadMcpConnectionsRequest,
  ): Promise<SetThreadMcpConnectionsResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_READ_THREAD_CHANNEL, request),
  describeThreadMcpConnections: async (
    request: DescribeThreadMcpConnectionsRequest,
  ): Promise<DescribeThreadMcpConnectionsResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_DESCRIBE_THREAD_CHANNEL, request),
  readPwrSnapConnectionStatus: async (
    request: ReadPwrSnapConnectionStatusRequest = {},
  ): Promise<PwrSnapConnectionStatus> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PWRSNAP_STATUS_CHANNEL, request),
  connectPwrSnap: async (): Promise<ConnectPwrSnapResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PWRSNAP_CONNECT_CHANNEL),
  openPwrSnap: async (): Promise<OpenPwrSnapResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PWRSNAP_OPEN_CHANNEL),
  openPwrSnapDownload: async (): Promise<OpenPwrSnapResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PWRSNAP_DOWNLOAD_CHANNEL),
  readPwrGitConnectionStatus: async (): Promise<PwrGitConnectionStatus> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PWRGIT_STATUS_CHANNEL),
  connectPwrGit: async (): Promise<ConnectPwrGitResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PWRGIT_CONNECT_CHANNEL),
  openPwrGit: async (): Promise<OpenPwrGitResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PWRGIT_OPEN_CHANNEL),
  openPwrGitDownload: async (): Promise<OpenPwrGitResponse> =>
    await ipcRenderer.invoke(MCP_CONNECTION_PWRGIT_DOWNLOAD_CHANNEL),
  readPwrSuiteInstaller: async (
    app: PwrSuiteAppId,
  ): Promise<PwrSuiteInstallerState> =>
    await ipcRenderer.invoke(PWRSUITE_INSTALLER_READ_CHANNEL, app),
  startPwrSuiteDownload: async (
    app: PwrSuiteAppId,
  ): Promise<PwrSuiteInstallerState> =>
    await ipcRenderer.invoke(PWRSUITE_INSTALLER_START_CHANNEL, app),
  cancelPwrSuiteDownload: async (
    app: PwrSuiteAppId,
  ): Promise<PwrSuiteInstallerState> =>
    await ipcRenderer.invoke(PWRSUITE_INSTALLER_CANCEL_CHANNEL, app),
  openPwrSuiteInstaller: async (
    app: PwrSuiteAppId,
  ): Promise<PwrSuiteInstallerActionResult> =>
    await ipcRenderer.invoke(PWRSUITE_INSTALLER_OPEN_CHANNEL, app),
  revealPwrSuiteInstaller: async (
    app: PwrSuiteAppId,
  ): Promise<PwrSuiteInstallerActionResult> =>
    await ipcRenderer.invoke(PWRSUITE_INSTALLER_REVEAL_CHANNEL, app),
  onPwrSuiteInstaller: (
    callback: (state: PwrSuiteInstallerState) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: PwrSuiteInstallerState,
    ) => callback(payload);
    ipcRenderer.on(PWRSUITE_INSTALLER_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(PWRSUITE_INSTALLER_EVENT_CHANNEL, listener);
    };
  },
  readAppMetadata: async (): Promise<AppMetadata> =>
    await ipcRenderer.invoke(APP_METADATA_READ_CHANNEL),
  readLicenseDocument: async (
    kind: AppLicenseDocumentKind,
  ): Promise<AppLicenseDocument> =>
    await ipcRenderer.invoke(APP_LICENSE_DOCUMENT_READ_CHANNEL, kind),
  readChangelogDocument: async (): Promise<AppChangelogDocument> =>
    await ipcRenderer.invoke(APP_CHANGELOG_DOCUMENT_READ_CHANNEL),
  openChangelogWindow: async (): Promise<void> => {
    await ipcRenderer.invoke(APP_CHANGELOG_WINDOW_OPEN_CHANNEL);
  },
  openThirdPartyNoticesWindow: async (): Promise<void> => {
    await ipcRenderer.invoke(APP_THIRD_PARTY_NOTICES_WINDOW_OPEN_CHANNEL);
  },
  readAppLogSnapshot: async (): Promise<AppLogSnapshot> =>
    await ipcRenderer.invoke(APP_LOG_SNAPSHOT_READ_CHANNEL),
  setAppLogDebugCollectionEnabled: async (
    enabled: boolean,
  ): Promise<AppLogSnapshot> =>
    await ipcRenderer.invoke(APP_LOG_DEBUG_COLLECTION_SET_CHANNEL, enabled),
  openAppLogWindow: async (): Promise<void> => {
    await ipcRenderer.invoke(APP_LOG_WINDOW_OPEN_CHANNEL);
  },
  onAppLogEntry: (callback: (entry: AppLogEntry) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: AppLogEntry) =>
      callback(payload);
    ipcRenderer.on(APP_LOG_ENTRY_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(APP_LOG_ENTRY_EVENT_CHANNEL, listener);
    };
  },
  checkForAppUpdates: async (): Promise<AppUpdateCheckResult> =>
    await ipcRenderer.invoke(APP_UPDATE_CHECK_CHANNEL),
  readAppUpdateStatus: async (): Promise<AppUpdateStatus> =>
    await ipcRenderer.invoke(APP_UPDATE_STATUS_READ_CHANNEL),
  listAppUpdateNoticeAgents: async (): Promise<AppUpdateNoticeAgent[]> =>
    await ipcRenderer.invoke(APP_UPDATE_NOTICE_AGENTS_CHANNEL),
  setAppUpdateNoticeAgent: async (request: AppUpdateNoticeAgentIdentity & { enabled: boolean }): Promise<boolean> =>
    await ipcRenderer.invoke(APP_UPDATE_NOTICE_AGENT_SET_CHANNEL, request),
  readAppUpdateReleaseVersions: async (): Promise<AppUpdateReleaseVersions> =>
    await ipcRenderer.invoke(APP_UPDATE_RELEASES_READ_CHANNEL),
  onAppUpdateStatus: (
    callback: (status: AppUpdateStatus) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: AppUpdateStatus,
    ) => callback(payload);
    ipcRenderer.on(APP_UPDATE_STATUS_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(APP_UPDATE_STATUS_EVENT_CHANNEL, listener);
    };
  },
  onAppUpdateCheckResult: (
    callback: (result: AppUpdateCheckResult) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: AppUpdateCheckResult,
    ) => callback(payload);
    ipcRenderer.on(APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL, listener);
    };
  },
  cancelAppUpdateDownload: async (): Promise<AppUpdateCancelResult> =>
    await ipcRenderer.invoke(APP_UPDATE_CANCEL_DOWNLOAD_CHANNEL),
  rearmHotCpuProfile: (request: RearmHotCpuProfileRequest): Promise<boolean> =>
    ipcRenderer.invoke(HOT_CPU_PROFILE_REARM_CHANNEL, request),
  listRearmableHotCpuProfiles: (): Promise<HotCpuRearmableCapture[]> =>
    ipcRenderer.invoke(HOT_CPU_PROFILE_REARMABLE_CHANNEL),
  onHotCpuFinalCaptureFailed: (callback: (event: HotCpuFinalCaptureFailedEvent) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: HotCpuFinalCaptureFailedEvent) => callback(payload);
    ipcRenderer.on(HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL, listener);
    };
  },
  onMainProcessError: (callback: (event: MainProcessErrorEvent) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: MainProcessErrorEvent) => callback(payload);
    ipcRenderer.on(MAIN_PROCESS_ERROR_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(MAIN_PROCESS_ERROR_EVENT_CHANNEL, listener);
    };
  },
  onHotCpuPostCap: (callback: (event: HotCpuPostCapEvent) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: HotCpuPostCapEvent) => callback(payload);
    ipcRenderer.on(HOT_CPU_POST_CAP_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(HOT_CPU_POST_CAP_EVENT_CHANNEL, listener);
    };
  },
  onHotCpuProfileCaptured: (
    callback: (event: HotCpuProfileCapturedEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: HotCpuProfileCapturedEvent,
    ) => callback(payload);
    ipcRenderer.on(HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL, listener);
    };
  },
  installAppUpdate: async (): Promise<AppUpdateInstallResult> =>
    await ipcRenderer.invoke(APP_UPDATE_INSTALL_CHANNEL),
  cancelAppUpdateInstall: async (): Promise<boolean> =>
    await ipcRenderer.invoke(APP_UPDATE_CANCEL_INSTALL_CHANNEL),
  readAppUpdateInstallProgress: async (): Promise<AppUpdateInstallProgress | null> =>
    await ipcRenderer.invoke(APP_UPDATE_INSTALL_PROGRESS_READ_CHANNEL),
  onAppUpdateInstallProgress: (
    callback: (progress: AppUpdateInstallProgress | null) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: AppUpdateInstallProgress | null,
    ) => callback(payload);
    ipcRenderer.on(APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL, listener);
    };
  },
  listAutomations: async (
    request?: ListAutomationsRequest,
  ): Promise<ListAutomationsResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_LIST_CHANNEL, request),
  createAutomation: async (
    request: CreateAutomationRequest,
  ): Promise<AutomationMutationResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_CREATE_CHANNEL, request),
  updateAutomation: async (
    request: UpdateAutomationRequest,
  ): Promise<AutomationMutationResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_UPDATE_CHANNEL, request),
  deleteAutomation: async (
    request: AutomationIdRequest,
  ): Promise<AutomationMutationResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_DELETE_CHANNEL, request),
  pauseAutomation: async (
    request: AutomationIdRequest,
  ): Promise<AutomationMutationResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_PAUSE_CHANNEL, request),
  resumeAutomation: async (
    request: AutomationIdRequest,
  ): Promise<AutomationMutationResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_RESUME_CHANNEL, request),
  runAutomationNow: async (
    request: AutomationIdRequest,
  ): Promise<RunAutomationNowResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_RUN_NOW_CHANNEL, request),
  listAutomationRuns: async (
    request: ListAutomationRunsRequest,
  ): Promise<ListAutomationRunsResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_LIST_RUNS_CHANNEL, request),
  searchAutomationSenders: async (
    request: SearchMessagingSendersRequest,
  ): Promise<SearchMessagingSendersResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_SEARCH_SENDERS_CHANNEL, request),
  allocateAutomationWorkspace: async (): Promise<{ path: string }> =>
    await ipcRenderer.invoke(AUTOMATIONS_ALLOCATE_WORKSPACE_CHANNEL),
  listAutomationReplayCandidates: async (
    request: ListAutomationReplayCandidatesRequest,
  ): Promise<ListAutomationReplayCandidatesResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_LIST_REPLAY_CANDIDATES_CHANNEL, request),
  replayAutomationInbound: async (
    request: ReplayAutomationInboundRequest,
  ): Promise<RunAutomationNowResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_REPLAY_INBOUND_CHANNEL, request),
  openAutomationRunWindow: async (
    request: OpenAutomationRunWindowRequest,
  ): Promise<{ opened: true }> =>
    await ipcRenderer.invoke(AUTOMATION_RUN_WINDOW_OPEN_CHANNEL, request),
  getAutomationRunArtifact: async (
    request: GetAutomationRunArtifactRequest,
  ): Promise<GetAutomationRunArtifactResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_GET_RUN_ARTIFACT_CHANNEL, request),
  listAutomationLoadIssues: async (): Promise<ListAutomationLoadIssuesResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_LOAD_ISSUES_CHANNEL),
  readAutomationSchedulingStatus: async (): Promise<AutomationSchedulingStatus> =>
    await ipcRenderer.invoke(AUTOMATIONS_SCHEDULING_STATUS_READ_CHANNEL),
  onAutomationSchedulingStatus: (
    callback: (status: AutomationSchedulingStatus) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      status: AutomationSchedulingStatus,
    ) => callback(status);
    ipcRenderer.on(AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL, listener);
    };
  },
  draftAutomationPrompt: async (
    request: DraftAutomationPromptRequest,
  ): Promise<DraftAutomationPromptResponse> =>
    await ipcRenderer.invoke(AUTOMATIONS_DRAFT_PROMPT_CHANNEL, request),
  listPwrAgentProfiles: async (): Promise<ListDesktopPwrAgentProfilesResponse> =>
    await ipcRenderer.invoke(PROFILES_LIST_CHANNEL),
  openPwrAgentProfile: async (
    request: OpenDesktopPwrAgentProfileRequest,
  ): Promise<OpenDesktopPwrAgentProfileResponse> =>
    await ipcRenderer.invoke(PROFILES_OPEN_CHANNEL, request),
  createPwrAgentProfile: async (
    request: CreateDesktopPwrAgentProfileRequest,
  ): Promise<CreateDesktopPwrAgentProfileResponse> =>
    await ipcRenderer.invoke(PROFILES_CREATE_CHANNEL, request),
  setDefaultPwrAgentProfile: async (
    request: SetDefaultDesktopPwrAgentProfileRequest,
  ): Promise<SetDefaultDesktopPwrAgentProfileResponse> =>
    await ipcRenderer.invoke(PROFILES_SET_DEFAULT_CHANNEL, request),
  deletePwrAgentProfile: async (
    request: DeleteDesktopPwrAgentProfileRequest,
  ): Promise<DeleteDesktopPwrAgentProfileResponse> =>
    await ipcRenderer.invoke(PROFILES_DELETE_CHANNEL, request),
  setPwrAgentProfileCodexProfile: async (
    request: SetDesktopPwrAgentProfileCodexProfileRequest,
  ): Promise<SetDesktopPwrAgentProfileCodexProfileResponse> =>
    await ipcRenderer.invoke(PROFILES_SET_CODEX_PROFILE_CHANNEL, request),
  reorderPwrAgentProfiles: async (
    request: ReorderDesktopPwrAgentProfilesRequest,
  ): Promise<ReorderDesktopPwrAgentProfilesResponse> =>
    await ipcRenderer.invoke(PROFILES_REORDER_CHANNEL, request),
  setPwrAgentProfileMenuVisibility: async (
    request: SetDesktopPwrAgentProfileMenuVisibilityRequest,
  ): Promise<SetDesktopPwrAgentProfileMenuVisibilityResponse> =>
    await ipcRenderer.invoke(PROFILES_SET_MENU_VISIBILITY_CHANNEL, request),
  graduateBootstrapConfigToProfile: async (
    request: GraduateDesktopBootstrapConfigToProfileRequest,
  ): Promise<GraduateDesktopBootstrapConfigToProfileResponse> =>
    await ipcRenderer.invoke(PROFILES_GRADUATE_BOOTSTRAP_CONFIG_CHANNEL, request),
  activateGraduatedBootstrapProfile: async (
    request: ActivateGraduatedBootstrapProfileRequest,
  ): Promise<ActivateGraduatedBootstrapProfileResponse> =>
    await ipcRenderer.invoke(PROFILES_ACTIVATE_GRADUATED_BOOTSTRAP_CHANNEL, request),
  writeSecretsToProfile: async (
    request: WriteDesktopSecretsToProfileRequest,
  ): Promise<WriteDesktopSecretsToProfileResponse> =>
    await ipcRenderer.invoke(PROFILES_WRITE_SECRETS_CHANNEL, request),
  getBootInfo: async (): Promise<DesktopBootInfo> =>
    await invokeWithStartupProfileTiming(
      "getBootInfo",
      APP_GET_BOOT_INFO_CHANNEL,
    ),
  quitApp: async (): Promise<void> => await ipcRenderer.invoke(APP_QUIT_CHANNEL),
  readQuitBlockerQueue: async (): Promise<QuitBlockerQueueSnapshot> =>
    await ipcRenderer.invoke(QUIT_BLOCKERS_READ_CHANNEL),
  revealQuitBlocker: async (
    request: RevealQuitBlockerRequest,
  ): Promise<RevealQuitBlockerResponse> =>
    await ipcRenderer.invoke(QUIT_BLOCKER_REVEAL_CHANNEL, request),
  waitForProfileAlive: async (
    request: WaitForDesktopProfileAliveRequest,
  ): Promise<WaitForDesktopProfileAliveResponse> =>
    await ipcRenderer.invoke(APP_WAIT_FOR_PROFILE_ALIVE_CHANNEL, request),
  threadServices: async (request: ServiceUiRequest): Promise<ServiceUiResponse> =>
    await ipcRenderer.invoke(FEDERATION_SERVICES_CHANNEL, request),
  openFederationWindow: async (
    request: OpenFederationWindowRequest,
  ): Promise<OpenFederationWindowResponse> =>
    await ipcRenderer.invoke(FEDERATION_OPEN_WINDOW_CHANNEL, request),
  openAllMachinesWindow: async (): Promise<{ opened: boolean; windowId: number }> =>
    await ipcRenderer.invoke(FEDERATION_OPEN_ALL_MACHINES_WINDOW_CHANNEL),
  readFederationActivity: async (request?: ReadFederationActivityRequest): Promise<ReadFederationActivityResponse> =>
    await ipcRenderer.invoke(FEDERATION_READ_ACTIVITY_CHANNEL, request),
  setFederationTrafficCapture: async (enabled: boolean): Promise<ReadFederationActivityResponse> =>
    await ipcRenderer.invoke(FEDERATION_SET_TRAFFIC_CAPTURE_CHANNEL, enabled),
  resetFederationActivity: async (): Promise<ReadFederationActivityResponse> =>
    await ipcRenderer.invoke(FEDERATION_RESET_ACTIVITY_CHANNEL),
  setFederationEnabled: async (enabled: boolean): Promise<ReadFederationActivityResponse> =>
    await ipcRenderer.invoke(FEDERATION_SET_ENABLED_CHANNEL, enabled),
  openFederationActivity: async (): Promise<void> =>
    await ipcRenderer.invoke(FEDERATION_OPEN_ACTIVITY_CHANNEL),
  setFederationActivityTopmost: async (enabled: boolean): Promise<boolean> =>
    await ipcRenderer.invoke(FEDERATION_ACTIVITY_TOPMOST_CHANNEL, enabled),
  readFederationHealth: async (
    request?: ReadFederationHealthRequest,
  ): Promise<ReadFederationHealthResponse> =>
    await ipcRenderer.invoke(FEDERATION_GET_HEALTH_CHANNEL, request),
  readOutpostHostPolicy: async (request: ReadOutpostHostPolicyRequest): Promise<ReadOutpostHostPolicyResponse> =>
    await ipcRenderer.invoke(FEDERATION_READ_OUTPOST_HOST_POLICY_CHANNEL, request),
  readOutpostModelProxies: async (): Promise<ReadOutpostModelProxiesResponse> =>
    await ipcRenderer.invoke(FEDERATION_READ_OUTPOST_MODEL_PROXIES_CHANNEL),
  reconcileOutpostModelProxies: async (options?: { retry: boolean }): Promise<ReadOutpostModelProxiesResponse> =>
    await ipcRenderer.invoke(FEDERATION_RECONCILE_OUTPOST_MODEL_PROXIES_CHANNEL, options),
  setOutpostModelProxyPlaceholder: async (
    request: SetOutpostModelProxyPlaceholderRequest,
  ): Promise<SetOutpostModelProxyPlaceholderResponse> =>
    await ipcRenderer.invoke(FEDERATION_SET_OUTPOST_MODEL_PROXY_PLACEHOLDER_CHANNEL, request),
  triggerOutpostUpdate: async (
    request: TriggerOutpostUpdateRequest,
  ): Promise<TriggerOutpostUpdateResponse> =>
    await ipcRenderer.invoke(FEDERATION_TRIGGER_OUTPOST_UPDATE_CHANNEL, request),
  remoteProject: ((instanceId, request) =>
    ipcRenderer.invoke(FEDERATION_REMOTE_PROJECT_CHANNEL, instanceId, request)) satisfies InvokeRemoteProject,
  readFederationInstanceLoad: async (
    request?: ReadFederationInstanceLoadRequest,
  ): Promise<ReadFederationInstanceLoadResponse> =>
    await ipcRenderer.invoke(FEDERATION_READ_INSTANCE_LOAD_CHANNEL, request),
  readFederationDiagnostics: async (
    request?: ReadFederationDiagnosticsRequest,
  ): Promise<ReadFederationDiagnosticsResponse> =>
    await ipcRenderer.invoke(FEDERATION_GET_DIAGNOSTICS_CHANNEL, request),
  generateFederationInvite: async (
    request?: GenerateFederationInviteRequest,
  ): Promise<GenerateFederationInviteResponse> =>
    await ipcRenderer.invoke(FEDERATION_GENERATE_INVITE_CHANNEL, request),
  importFederationInvite: async (
    request: ImportFederationInviteRequest,
  ): Promise<ImportFederationInviteResponse> =>
    await ipcRenderer.invoke(FEDERATION_IMPORT_INVITE_CHANNEL, request),
  setFederationPeerRole: async (request: SetFederationPeerRoleRequest): Promise<SetFederationPeerRoleResponse> =>
    await ipcRenderer.invoke(FEDERATION_SET_PEER_ROLE_CHANNEL, request),
  revokeFederationPeer: async (
    request: RevokeFederationPeerRequest,
  ): Promise<RevokeFederationPeerResponse> =>
    await ipcRenderer.invoke(FEDERATION_REVOKE_PEER_CHANNEL, request),
  handoffThreadToInstance: async (
    request: HandoffInstanceThreadRequest,
  ): Promise<HandoffInstanceThreadResult> =>
    await ipcRenderer.invoke(FEDERATION_HANDOFF_THREAD_CHANNEL, request),
  cancelThreadHandoff: async (request: CancelThreadHandoffRequest): Promise<void> =>
    await ipcRenderer.invoke(FEDERATION_CANCEL_HANDOFF_THREAD_CHANNEL, request),
  retryThreadHandoffNow: async (request: RetryThreadHandoffNowRequest): Promise<void> =>
    await ipcRenderer.invoke(FEDERATION_RETRY_HANDOFF_THREAD_NOW_CHANNEL, request),
  stopThreadHandoffWait: async (request: StopThreadHandoffWaitRequest): Promise<void> =>
    await ipcRenderer.invoke(FEDERATION_STOP_HANDOFF_THREAD_WAIT_CHANNEL, request),
  onThreadHandoffProgress: (
    callback: (progress: ThreadHandoffProgress) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ThreadHandoffProgress,
    ) => callback(payload);
    ipcRenderer.on(FEDERATION_HANDOFF_THREAD_PROGRESS_CHANNEL, listener);
    return () => {
      ipcRenderer.off(FEDERATION_HANDOFF_THREAD_PROGRESS_CHANNEL, listener);
    };
  },
  startThreadEvacuation: async (
    request: StartThreadEvacuationRequest,
  ): Promise<ThreadEvacuationSnapshot> =>
    await ipcRenderer.invoke(FEDERATION_EVACUATION_START_CHANNEL, request),
  cancelThreadEvacuation: async (request: ThreadEvacuationIdRequest): Promise<void> =>
    await ipcRenderer.invoke(FEDERATION_EVACUATION_CANCEL_CHANNEL, request),
  retryFailedThreadEvacuation: async (
    request: ThreadEvacuationIdRequest,
  ): Promise<ThreadEvacuationSnapshot> =>
    await ipcRenderer.invoke(FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL, request),
  readThreadEvacuation: async (): Promise<ThreadEvacuationSnapshot | null> =>
    await ipcRenderer.invoke(FEDERATION_EVACUATION_SNAPSHOT_CHANNEL),
  onThreadEvacuationUpdated: (
    callback: (snapshot: ThreadEvacuationSnapshot) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ThreadEvacuationSnapshot,
    ) => callback(payload);
    ipcRenderer.on(FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL, listener);
    };
  },
  onOpenEvacuation: (
    callback: (request: { quitWhenDone?: boolean; targetInstanceId?: string }) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { quitWhenDone?: boolean; targetInstanceId?: string },
    ) => callback(payload ?? {});
    ipcRenderer.on(WINDOW_OPEN_EVACUATION_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_OPEN_EVACUATION_CHANNEL, listener);
    };
  },
  pushComposerFile: async (
    request: PushComposerFileRequest,
  ): Promise<PushComposerFileResult> =>
    await ipcRenderer.invoke(FEDERATION_PUSH_COMPOSER_FILE_CHANNEL, request),
  cancelComposerFilePush: async (
    request: CancelComposerFilePushRequest,
  ): Promise<void> =>
    await ipcRenderer.invoke(FEDERATION_CANCEL_COMPOSER_FILE_PUSH_CHANNEL, request),
  onComposerFilePushProgress: (
    callback: (progress: ComposerFilePushProgress) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ComposerFilePushProgress,
    ) => callback(payload);
    ipcRenderer.on(FEDERATION_COMPOSER_FILE_PUSH_PROGRESS_CHANNEL, listener);
    return () => {
      ipcRenderer.off(FEDERATION_COMPOSER_FILE_PUSH_PROGRESS_CHANNEL, listener);
    };
  },
  resetFederationEnrollment: async (
    request?: ResetFederationEnrollmentRequest,
  ): Promise<ResetFederationEnrollmentResponse> =>
    await ipcRenderer.invoke(FEDERATION_RESET_ENROLLMENT_CHANNEL, request),
  readFederationPinImpact: async (
    request: ReadFederationPinImpactRequest,
  ): Promise<ReadFederationPinImpactResponse> =>
    await ipcRenderer.invoke(FEDERATION_PIN_IMPACT_CHANNEL, request),
  readFederationTailscaleStatus: async (
    request?: ReadFederationTailscaleStatusRequest,
  ): Promise<ReadFederationTailscaleStatusResponse> =>
    await ipcRenderer.invoke(FEDERATION_TAILSCALE_STATUS_CHANNEL, request),
  configureFederationCloudflare: async (
    request: import("@pwragent/shared/contracts/federation-cloudflare").CloudflareSetupRequest,
  ): Promise<import("@pwragent/shared/contracts/federation-cloudflare").CloudflareSetupStatus> =>
    await ipcRenderer.invoke(FEDERATION_CLOUDFLARE_SETUP_CHANNEL, request),
  configureFederationDirectConnections: async (
    request: import("@pwragent/shared/contracts/federation-direct-connections").FederationDirectConnectionsRequest,
  ): Promise<import("@pwragent/shared/contracts/federation-direct-connections").FederationDirectConnectionsStatus> =>
    await ipcRenderer.invoke(FEDERATION_DIRECT_CONNECTIONS_CHANNEL, request),
  configureFederationTailscale: async (
    request: ConfigureFederationTailscaleRequest,
  ): Promise<ConfigureFederationTailscaleResponse> =>
    await ipcRenderer.invoke(FEDERATION_TAILSCALE_CONFIGURE_CHANNEL, request),
  openFederationTailscaleLink: async (
    request: OpenFederationTailscaleLinkRequest,
  ): Promise<OpenFederationTailscaleLinkResponse> =>
    await ipcRenderer.invoke(FEDERATION_TAILSCALE_OPEN_LINK_CHANNEL, request),
  startFederationPairing: async (
    request?: StartFederationPairingRequest,
  ): Promise<StartFederationPairingResponse> =>
    await ipcRenderer.invoke(FEDERATION_PAIRING_START_CHANNEL, request),
  updateFederationPairing: async (
    request: UpdateFederationPairingRequest,
  ): Promise<UpdateFederationPairingResponse> =>
    await ipcRenderer.invoke(FEDERATION_PAIRING_UPDATE_CHANNEL, request),
  cancelFederationPairing: async (
    request?: CancelFederationPairingRequest,
  ): Promise<CancelFederationPairingResponse> =>
    await ipcRenderer.invoke(FEDERATION_PAIRING_CANCEL_CHANNEL, request),
  readFederationPairing: async (
    request?: ReadFederationPairingRequest,
  ): Promise<ReadFederationPairingResponse> =>
    await ipcRenderer.invoke(FEDERATION_PAIRING_READ_CHANNEL, request),
  listFederationPairCandidates: async (
    request?: ListFederationPairCandidatesRequest,
  ): Promise<ListFederationPairCandidatesResponse> =>
    await ipcRenderer.invoke(FEDERATION_PAIRING_LIST_CANDIDATES_CHANNEL, request),
  claimFederationPairing: async (
    request: ClaimFederationPairingRequest,
  ): Promise<ClaimFederationPairingResponse> =>
    await ipcRenderer.invoke(FEDERATION_PAIRING_CLAIM_CHANNEL, request),
  checkFederationRoutes: async (
    request?: CheckFederationRoutesRequest,
  ): Promise<CheckFederationRoutesResponse> =>
    await ipcRenderer.invoke(FEDERATION_CHECK_ROUTES_CHANNEL, request),
  onFederationPairingEvent: (
    callback: (event: FederationPairingEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: FederationPairingEvent,
    ) => callback(payload);
    ipcRenderer.on(FEDERATION_PAIRING_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(FEDERATION_PAIRING_EVENT_CHANNEL, listener);
    };
  },
  onFederationPairClaimProgress: (
    callback: (event: FederationPairClaimProgressEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: FederationPairClaimProgressEvent,
    ) => callback(payload);
    ipcRenderer.on(FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL, listener);
    return () => {
      ipcRenderer.off(FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL, listener);
    };
  },
  consumeFederationPairingDeepLink: async (): Promise<{
    payload: FederationPairingDeepLinkPayload | null;
  }> => await ipcRenderer.invoke(FEDERATION_PAIRING_CONSUME_DEEP_LINK_CHANNEL),
  onFederationPairingDeepLink: (
    callback: (payload: FederationPairingDeepLinkPayload) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: FederationPairingDeepLinkPayload,
    ) => callback(payload);
    ipcRenderer.on(FEDERATION_PAIRING_DEEP_LINK_CHANNEL, listener);
    return () => {
      ipcRenderer.off(FEDERATION_PAIRING_DEEP_LINK_CHANNEL, listener);
    };
  },
  setCelestialIcon: async (
    request: SetCelestialIconRequest,
  ): Promise<SetCelestialIconResponse> =>
    await ipcRenderer.invoke(FEDERATION_SET_CELESTIAL_ICON_CHANNEL, request),
  setFederationShortName: async (
    request: SetFederationShortNameRequest,
  ): Promise<SetFederationShortNameResponse> =>
    await ipcRenderer.invoke(FEDERATION_SET_SHORT_NAME_CHANNEL, request),
  setFederationEventSubscriptions: async (
    request: SetFederationEventSubscriptionsRequest,
  ): Promise<SetFederationEventSubscriptionsResponse> =>
    await ipcRenderer.invoke(FEDERATION_SET_EVENT_SUBSCRIPTIONS_CHANNEL, request),
  watchFederatedDirectorySet: async (
    request: WatchFederatedDirectorySetRequest,
  ): Promise<WatchFederatedDirectorySetResponse> =>
    await ipcRenderer.invoke(FEDERATION_WATCH_DIRECTORY_SET_CHANNEL, request),
  readStarMapArrangement: async (): Promise<ReadStarMapArrangementResponse> =>
    await ipcRenderer.invoke(STAR_MAP_READ_ARRANGEMENT_CHANNEL),
  setStarMapCardPosition: async (
    request: SetStarMapCardPositionRequest,
  ): Promise<ReadStarMapArrangementResponse> =>
    await ipcRenderer.invoke(STAR_MAP_SET_CARD_POSITION_CHANNEL, request),
  readStarMapWorkspace: async (): Promise<ReadStarMapWorkspaceResponse> =>
    await ipcRenderer.invoke(STAR_MAP_READ_WORKSPACE_CHANNEL),
  writeStarMapWorkspace: async (
    request: WriteStarMapWorkspaceRequest,
  ): Promise<ReadStarMapWorkspaceResponse> =>
    await ipcRenderer.invoke(STAR_MAP_WRITE_WORKSPACE_CHANNEL, request),
  dispatchStarMapIntake: async (
    request: StarMapIntakeDispatchRequest,
  ): Promise<StarMapIntakeResponse> =>
    await ipcRenderer.invoke(STAR_MAP_INTAKE_CHANNEL, request),
  publishStarMapView: async (snapshot: StarMapViewSnapshot): Promise<void> =>
    await ipcRenderer.invoke(STAR_MAP_PUBLISH_VIEW_CHANNEL, snapshot),
  openStarMapManager: async (
    request: OpenStarMapManagerRequest,
  ): Promise<OpenStarMapManagerResponse> =>
    await ipcRenderer.invoke(STAR_MAP_OPEN_MANAGER_CHANNEL, request),
  onStarMapCommand: (
    callback: (command: StarMapCommand) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: StarMapCommand,
    ) => callback(payload);
    ipcRenderer.on(STAR_MAP_COMMAND_CHANNEL, listener);
    return () => {
      ipcRenderer.off(STAR_MAP_COMMAND_CHANNEL, listener);
    };
  },
  resolveStarMapCommand: async (result: StarMapCommandResult): Promise<void> =>
    await ipcRenderer.invoke(STAR_MAP_COMMAND_RESULT_CHANNEL, result),
  openStarMapWindow: async (request?: OpenStarMapWindowRequest): Promise<void> => {
    await ipcRenderer.invoke(STAR_MAP_OPEN_WINDOW_CHANNEL, request);
  },
  openStarMapThreadInMainWindow: async (
    request: WindowShowThreadRequest,
  ): Promise<void> => {
    await ipcRenderer.invoke(STAR_MAP_OPEN_THREAD_IN_MAIN_CHANNEL, request);
  },
  focusMainWindowFromStarMap: async (): Promise<void> => {
    await ipcRenderer.invoke(STAR_MAP_FOCUS_MAIN_WINDOW_CHANNEL);
  },
  readLaunchpadAccessNoticePending: async (): Promise<boolean> =>
    await ipcRenderer.invoke(LAUNCHPAD_ACCESS_NOTICE_READ_CHANNEL),
  dismissLaunchpadAccessNotice: async (request?: {
    choice?: "keep-auto" | "use-full-access-everywhere";
  }): Promise<void> => {
    await ipcRenderer.invoke(LAUNCHPAD_ACCESS_NOTICE_DISMISS_CHANNEL, request);
  },
  ...(isDevelopment
    ? {
        getRuntimeIdentity: async (): Promise<RuntimeIdentity> =>
          await ipcRenderer.invoke(RUNTIME_IDENTITY_CHANNEL),
      }
    : {}),
  listThreads: async (
    request?: AppServerListThreadsRequest
  ): Promise<AppServerListThreadsResponse> =>
    await invokeWithStartupProfileTiming(
      "listThreads",
      APP_SERVER_LIST_THREADS_CHANNEL,
      request,
    ),
  searchThreads: async (
    request?: ThreadSearchRequest,
    onProgress?: (response: ThreadSearchResponse) => void,
  ): Promise<ThreadSearchResponse> => {
    const searchId = ++threadSearchRequestSequence;
    const listener = (_event: Electron.IpcRendererEvent, update: { searchId: number; response: ThreadSearchResponse }): void => {
      if (update.searchId === searchId) onProgress?.(update.response);
    };
    ipcRenderer.on(THREAD_SEARCH_PROGRESS_CHANNEL, listener);
    try {
      return await ipcRenderer.invoke(THREAD_SEARCH_CHANNEL, request, searchId);
    } finally {
      ipcRenderer.removeListener(THREAD_SEARCH_PROGRESS_CHANNEL, listener);
    }
  },
  cancelThreadSearch: async (): Promise<void> => {
    await ipcRenderer.invoke(THREAD_SEARCH_CANCEL_CHANNEL);
  },
  listSkills: async (
    request?: AppServerListSkillsRequest
  ): Promise<AppServerListSkillsResponse> =>
    await ipcRenderer.invoke(APP_SERVER_LIST_SKILLS_CHANNEL, request),
  getPrActivity: async (): Promise<PrActivitySnapshot> =>
    await ipcRenderer.invoke(APP_SERVER_GET_PR_ACTIVITY_CHANNEL),
  readDecisionsRail: async (request: DecisionsRailThreadRequest): Promise<DecisionsRailSnapshot> =>
    await ipcRenderer.invoke(DECISIONS_RAIL_SNAPSHOT_CHANNEL, request),
  readActiveDecisionBatches: async (request: DecisionsRailThreadRequest): Promise<DecisionsRailActiveBatches> =>
    await ipcRenderer.invoke(DECISIONS_RAIL_ACTIVE_CHANNEL, request),
  readDecisionsRailBatch: async (request: DecisionsRailBatchRequest): Promise<DecisionsRailBatchPage> =>
    await ipcRenderer.invoke(DECISIONS_RAIL_BATCH_CHANNEL, request),
  actOnDecisionsRailBatch: async (request: DecisionsRailBatchActionRequest): Promise<DecisionsRailBatchActionResult> =>
    await ipcRenderer.invoke(DECISIONS_RAIL_BATCH_ACTION_CHANNEL, request),
  openDecisionsRailResults: async (request: DecisionsRailOpenResultsRequest): Promise<DecisionsRailOpenResultsResult> =>
    await ipcRenderer.invoke(DECISIONS_RAIL_OPEN_RESULTS_CHANNEL, request),
  readProfileDecisions: async (): Promise<DecisionsProfileList> =>
    await ipcRenderer.invoke(DECISIONS_PROFILE_LIST_CHANNEL),
  deleteProfileDecision: async (request: DecisionsProfileDeleteRequest): Promise<DecisionsProfileDeleteResult> =>
    await ipcRenderer.invoke(DECISIONS_PROFILE_DELETE_CHANNEL, request),
  searchResearch: async (request: ResearchSearchRequest): Promise<ResearchSearchPage> =>
    await ipcRenderer.invoke(RESEARCH_SEARCH_CHANNEL, request),
  readResearchItem: async (request: ResearchItemReadRequest): Promise<ResearchItemContext> =>
    await ipcRenderer.invoke(RESEARCH_ITEM_CHANNEL, request),
  updateResearchItem: async (request: ResearchWorkRequest): Promise<ResearchItemContext> =>
    await ipcRenderer.invoke(RESEARCH_WORK_CHANNEL, request),
  researchSnapshot: async (request: ResearchSnapshotRequest): Promise<ResearchSnapshot> =>
    await ipcRenderer.invoke(RESEARCH_SNAPSHOT_CHANNEL, request),
  researchChanges: async (request: ResearchChangesRequest): Promise<ResearchChanges> =>
    await ipcRenderer.invoke(RESEARCH_CHANGES_CHANNEL, request),
  researchHarnessStatus: async (request: ResearchThreadRequest): Promise<ResearchHarnessStatus> =>
    await ipcRenderer.invoke(RESEARCH_HARNESS_STATUS_CHANNEL, request),
  checkResearchHarness: async (request: ResearchThreadRequest): Promise<ResearchHarnessCheck> =>
    await ipcRenderer.invoke(RESEARCH_HARNESS_CHECK_CHANNEL, request),
  reconcileResearchHarness: async (request: ResearchHarnessReconcileRequest): Promise<ResearchUpdateReceipt> =>
    await ipcRenderer.invoke(RESEARCH_HARNESS_RECONCILE_CHANNEL, request),
  revealResearchHarnessConfig: async (): Promise<void> =>
    await ipcRenderer.invoke(RESEARCH_HARNESS_REVEAL_CONFIG_CHANNEL),
  checkResearchHarnessBridge: async (): Promise<ResearchHarnessCheck> =>
    await ipcRenderer.invoke(RESEARCH_HARNESS_SETTINGS_CHECK_CHANNEL),
  pickResearchHarnessBridge: async (): Promise<{ path?: string }> =>
    await ipcRenderer.invoke(RESEARCH_HARNESS_PICK_BRIDGE_CHANNEL),
  listMathosTeams: async (): Promise<MathosTeamsResult> =>
    await ipcRenderer.invoke(RESEARCH_MATHOS_TEAMS_CHANNEL),
  listMathosSwarms: async (request?: ResearchMathosSwarmsRequest): Promise<MathosSwarmsResult> =>
    await ipcRenderer.invoke(RESEARCH_MATHOS_SWARMS_CHANNEL, request),
  researchProfileRuns: async (request?: ResearchProfileRunsQuery): Promise<ResearchProfileRunsPage> =>
    await ipcRenderer.invoke(RESEARCH_PROFILE_RUNS_CHANNEL, request),
  openResearchWindow: async (request?: { runId?: string }): Promise<void> =>
    await ipcRenderer.invoke(RESEARCH_OPEN_WINDOW_CHANNEL, request),
  /** The Research window is told which run to select when it is opened again. */
  onResearchWindowSelect: (callback: (runId: string) => void): (() => void) => {
    const listener = (_event: unknown, runId: unknown) => { if (typeof runId === "string") callback(runId); };
    ipcRenderer.on(RESEARCH_WINDOW_SELECT_EVENT_CHANNEL, listener);
    return () => { ipcRenderer.removeListener(RESEARCH_WINDOW_SELECT_EVENT_CHANNEL, listener); };
  },
  startResearchHarness: async (request: ResearchHarnessRequest): Promise<ResearchUpdateReceipt> =>
    await ipcRenderer.invoke(RESEARCH_HARNESS_START_CHANNEL, request),
  readResearchEvents: async (request: ResearchEventsRequest): Promise<ResearchEventPage> =>
    await ipcRenderer.invoke(RESEARCH_EVENTS_CHANNEL, request),
  prepareResearch: async (request: PrepareResearchRequest): Promise<{ intentId: string }> =>
    await ipcRenderer.invoke(RESEARCH_PREPARE_CHANNEL, request),
  withdrawResearch: async (request: ResearchThreadRequest): Promise<void> =>
    await ipcRenderer.invoke(RESEARCH_WITHDRAW_CHANNEL, request),
  updateResearch: async (request: ResearchUpdateRequest): Promise<ResearchUpdateReceipt> =>
    await ipcRenderer.invoke(RESEARCH_UPDATE_CHANNEL, request),
  openResearchEvidence: async (request: ResearchEvidenceRequest): Promise<OpenPathResponse> =>
    await ipcRenderer.invoke(RESEARCH_OPEN_EVIDENCE_CHANNEL, request),
  readResearchDecisionsStatus: async (): Promise<DecisionProvidersReadiness> =>
    await ipcRenderer.invoke(RESEARCH_DECISIONS_STATUS_CHANNEL),
  readResearchDecisions: async (request: ResearchDecisionsRequest): Promise<ResearchDecisionsSnapshot> =>
    await ipcRenderer.invoke(RESEARCH_DECISIONS_CHANNEL, request),
  readResearchDecisionBatch: async (request: ResearchDecisionBatchRequest): Promise<DecisionsRailBatchPage> =>
    await ipcRenderer.invoke(RESEARCH_DECISION_BATCH_CHANNEL, request),
  actOnResearchDecisionBatch: async (request: ResearchDecisionBatchActionRequest): Promise<DecisionsRailBatchActionResult> =>
    await ipcRenderer.invoke(RESEARCH_DECISION_BATCH_ACTION_CHANNEL, request),
  openResearchDecisionResults: async (request: ResearchDecisionOpenResultsRequest): Promise<DecisionsRailOpenResultsResult> =>
    await ipcRenderer.invoke(RESEARCH_DECISION_OPEN_RESULTS_CHANNEL, request),
  onResearchChanged: (callback: (change: ResearchChange) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, change: ResearchChange) => callback(change);
    ipcRenderer.on(RESEARCH_CHANGED_EVENT_CHANNEL, listener);
    return () => ipcRenderer.off(RESEARCH_CHANGED_EVENT_CHANNEL, listener);
  },
  getPrAutoDispatchBudgetStatus: async (): Promise<PrAutoDispatchBudgetStatus> =>
    await ipcRenderer.invoke(APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL),
  resumePrAutoDispatchBudget: async (): Promise<PrAutoDispatchBudgetStatus> =>
    await ipcRenderer.invoke(APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL),
  getCodexRestartStatus: async (): Promise<CodexAppServerRestartStatus> =>
    await ipcRenderer.invoke(APP_SERVER_GET_CODEX_RESTART_STATUS_CHANNEL),
  restartCodex: async (): Promise<CodexAppServerRestartResult> =>
    await ipcRenderer.invoke(APP_SERVER_RESTART_CODEX_CHANNEL),
  getRestartGateStatus: async (): Promise<RestartGateStatus> =>
    await ipcRenderer.invoke(RESTART_GATE_STATUS_CHANNEL),
  releaseRestartGate: async (): Promise<RestartGateStatus> =>
    await ipcRenderer.invoke(RESTART_GATE_RELEASE_CHANNEL),
  getThreadArchiveSweepStatus: async (): Promise<DesktopThreadArchiveSweepStatus> =>
    await ipcRenderer.invoke(APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL),
  runThreadArchiveSweep: async (): Promise<DesktopThreadArchiveSweepStatus> =>
    await ipcRenderer.invoke(APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL),
  getAutomaticArchiveRetiredNotice: async (): Promise<DesktopAutomaticArchiveRetiredNotice> =>
    await ipcRenderer.invoke(APP_SERVER_GET_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL),
  dismissAutomaticArchiveRetiredNotice: async (): Promise<void> =>
    await ipcRenderer.invoke(APP_SERVER_DISMISS_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL),
  scanThreadMaintenance: async (request?: {
    rules?: Partial<ThreadMaintenanceRules>;
    projectKey?: string;
    steps?: ThreadMaintenanceScanStep[];
    hibernateIdleDays?: number;
    progressId?: string;
  }): Promise<ThreadMaintenanceScan> =>
    await ipcRenderer.invoke(APP_SERVER_SCAN_THREAD_MAINTENANCE_CHANNEL, request),
  applyThreadMaintenance: async (request: ThreadMaintenanceApplyRequest): Promise<ThreadMaintenanceRun> =>
    await ipcRenderer.invoke(APP_SERVER_APPLY_THREAD_MAINTENANCE_CHANNEL, request),
  getThreadMaintenanceRun: async (): Promise<ThreadMaintenanceRun | null> =>
    await ipcRenderer.invoke(APP_SERVER_GET_THREAD_MAINTENANCE_RUN_CHANNEL),
  stopThreadMaintenance: async (): Promise<void> =>
    await ipcRenderer.invoke(APP_SERVER_STOP_THREAD_MAINTENANCE_CHANNEL),
  listBackends: async (
    request?: ListBackendsRequest
  ): Promise<ListBackendsResponse> =>
    unwrapNavigationRead<ListBackendsResponse>(await invokeWithStartupProfileTiming(
      "listBackends",
      BACKEND_LIST_CHANNEL,
      request,
    )),
  listAcpAgents: async (
    request?: ListAcpAgentSettingsRequest,
  ): Promise<ListAcpAgentSettingsResponse> =>
    await ipcRenderer.invoke(ACP_AGENTS_LIST_CHANNEL, request),
  antigravitySetup: (request: import("../shared/antigravity-setup").AntigravitySetupRequest):
    Promise<import("../shared/antigravity-setup").AntigravitySetupResult> =>
    ipcRenderer.invoke(ANTIGRAVITY_SETUP_CHANNEL, request),
  grokSetup: (request: import("../shared/grok-setup").GrokSetupRequest):
    Promise<import("../shared/grok-setup").GrokSetupResult> =>
    ipcRenderer.invoke(GROK_SETUP_CHANNEL, request),
  opencodeSetup: (request: import("../shared/opencode-setup").OpenCodeSetupRequest):
    Promise<import("../shared/opencode-setup").OpenCodeSetupResult> =>
    ipcRenderer.invoke(OPENCODE_SETUP_CHANNEL, request),
  startProviderCatalogRefresh: async (): Promise<ProviderCatalogRefreshState> =>
    await ipcRenderer.invoke(PROVIDER_CATALOG_REFRESH_START_CHANNEL),
  cancelProviderCatalogRefresh: async (
    request: CancelProviderCatalogRefreshRequest,
  ): Promise<ReadProviderCatalogRefreshResponse> =>
    await ipcRenderer.invoke(PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL, request),
  readProviderCatalogRefresh:
    async (): Promise<ReadProviderCatalogRefreshResponse> =>
      await ipcRenderer.invoke(PROVIDER_CATALOG_REFRESH_READ_CHANNEL),
  onProviderCatalogRefresh: (
    callback: (state: ProviderCatalogRefreshState) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: ProviderCatalogRefreshState,
    ) => callback(state);
    ipcRenderer.on(PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL, listener);
    };
  },
  acknowledgeAcpAgentUpdate: async (
    request: AcknowledgeAcpAgentUpdateRequest,
  ): Promise<AcknowledgeAcpAgentUpdateResponse> =>
    await ipcRenderer.invoke(ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL, request),
  readTokenMiserUsage: async (): Promise<DesktopTokenMiserUsage> =>
    await ipcRenderer.invoke(TOKEN_MISER_READ_USAGE_CHANNEL),
  discoverGithubEnterpriseAccounts: async (): Promise<GithubEnterpriseDiscovery> =>
    await ipcRenderer.invoke(SETTINGS_DISCOVER_GITHUB_ENTERPRISE_CHANNEL),
  discoverForgeHosts: async (request: { provider: "github" | "gitlab"; recheck?: boolean }) =>
    await ipcRenderer.invoke(SETTINGS_DISCOVER_FORGE_HOSTS_CHANNEL, request),
  managedEmbeddings: async (
    action: import("@pwragent/shared/managed-embeddings").ManagedEmbeddingAction,
  ): Promise<import("@pwragent/shared/managed-embeddings").ManagedEmbeddingStatus | null> =>
    await ipcRenderer.invoke(SETTINGS_MANAGED_EMBEDDINGS_CHANNEL, action),
  readSettings: async (
    request?: ReadDesktopSettingsRequest,
  ): Promise<ReadDesktopSettingsResponse> =>
    await invokeWithStartupProfileTiming(
      "readSettings",
      SETTINGS_READ_CHANNEL,
      request,
    ),
  readKeybindings: async (): Promise<KeybindingsSnapshot> =>
    await invokeWithStartupProfileTiming(
      "readKeybindings",
      KEYBINDINGS_READ_CHANNEL,
    ),
  writeKeybindings: async (
    request: KeybindingWriteRequest,
  ): Promise<KeybindingsSnapshot> =>
    await ipcRenderer.invoke(KEYBINDINGS_WRITE_CHANNEL, request),
  factoryPrompt: async (
    request: import("@pwragent/shared/prompt-template").PromptCommand,
  ): Promise<import("@pwragent/shared/prompt-template").PromptCommandResult> =>
    await ipcRenderer.invoke(FACTORY_PROMPT_CHANNEL, request),
  factoryRouting: async (
    request: import("@pwragent/shared/turn-routing").FactoryRoutingRequest,
  ): Promise<import("@pwragent/shared/turn-routing").FactoryRoutingResult> =>
    await ipcRenderer.invoke(FACTORY_ROUTING_CHANNEL, request),
  readWorkerGrants: async (ref: import("@pwragent/shared/assigned-agents").TaskThread): Promise<string[]> =>
    await ipcRenderer.invoke("personas:grants", ref),
  readPersonaDirectory: async (): Promise<PersonaDirectory> =>
    await ipcRenderer.invoke("personas:read"),
  mutatePersona: async (input: PersonaMutation): Promise<PersonaDirectory> =>
    await ipcRenderer.invoke("personas:change", input),
  dispatchPersona: async (
    input: import("@pwragent/shared/persona-directory").PersonaDispatchRequest,
  ): Promise<import("@pwragent/shared/persona-directory").PersonaDispatchResult> =>
    await ipcRenderer.invoke("personas:dispatch", input),
  listSetupProposals: async (): Promise<SetupProposal[]> =>
    await ipcRenderer.invoke("setup-proposals:list"),
  decideSetupProposal: async (input: SetupProposalDecisionInput): Promise<SetupProposal> =>
    await ipcRenderer.invoke("setup-proposals:decide", input),
  onPersonaDirectoryChanged: (listener: () => void): (() => void) => {
    const onChange = () => listener();
    ipcRenderer.on("personas:changed", onChange);
    return () => { ipcRenderer.removeListener("personas:changed", onChange); };
  },
  onSetupProposalsChanged: (listener: () => void): (() => void) => {
    const onChange = () => listener();
    ipcRenderer.on(SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL, onChange);
    return () => { ipcRenderer.removeListener(SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL, onChange); };
  },
  listSavedPrompts: async (
    request: SavedPromptsListRequest,
  ): Promise<SavedPromptsListResult> =>
    await ipcRenderer.invoke(SAVED_PROMPTS_LIST_CHANNEL, request),
  saveSavedPrompt: async (
    request: SavedPromptSaveRequest,
  ): Promise<SavedPrompt> =>
    await ipcRenderer.invoke(SAVED_PROMPTS_SAVE_CHANNEL, request),
  deleteSavedPrompt: async (request: SavedPromptDeleteRequest): Promise<void> =>
    await ipcRenderer.invoke(SAVED_PROMPTS_DELETE_CHANNEL, request),
  onKeybindingsChanged: (
    callback: (snapshot: KeybindingsSnapshot) => void,
  ): (() => void) => {
    // keybindings.toml changed: a save in any window, or a hand edit.
    const listener = (
      _event: Electron.IpcRendererEvent,
      snapshot: KeybindingsSnapshot,
    ) => callback(snapshot);
    ipcRenderer.on(KEYBINDINGS_CHANGED_CHANNEL, listener);
    return () => {
      ipcRenderer.off(KEYBINDINGS_CHANGED_CHANNEL, listener);
    };
  },
  readConfigBootstrap: async (): Promise<ReadDesktopConfigBootstrapResponse> =>
    await invokeWithStartupProfileTiming(
      "readConfigBootstrap",
      SETTINGS_READ_BOOTSTRAP_CHANNEL,
    ),
  readMessagingSettings: async (): Promise<ReadDesktopMessagingSettingsResponse> =>
    await ipcRenderer.invoke(SETTINGS_READ_MESSAGING_CHANNEL),
  readFullAccessPolicy: async (): Promise<ReadDesktopFullAccessPolicyResponse> =>
    await ipcRenderer.invoke(SETTINGS_READ_FULL_ACCESS_POLICY_CHANNEL),
  writeSettingsConfig: async (
    request: WriteDesktopSettingsConfigRequest,
  ): Promise<DesktopSettingsWriteResponse> =>
    await ipcRenderer.invoke(SETTINGS_WRITE_CONFIG_CHANNEL, request),
  replaceSettingsSecret: async (
    request: ReplaceDesktopSettingsSecretRequest,
  ): Promise<DesktopSettingsSecretWriteResponse> =>
    await ipcRenderer.invoke(SETTINGS_REPLACE_SECRET_CHANNEL, request),
  clearSettingsSecret: async (
    request: ClearDesktopSettingsSecretRequest,
  ): Promise<DesktopSettingsSecretWriteResponse> =>
    await ipcRenderer.invoke(SETTINGS_CLEAR_SECRET_CHANNEL, request),
  createApiKey: async (
    request: CreateApiKeyRequest,
  ): Promise<ApiKeyMutationResponse> =>
    await ipcRenderer.invoke(SETTINGS_API_KEY_CREATE_CHANNEL, request),
  updateApiKey: async (
    request: UpdateApiKeyRequest,
  ): Promise<ApiKeyMutationResponse> =>
    await ipcRenderer.invoke(SETTINGS_API_KEY_UPDATE_CHANNEL, request),
  rotateApiKey: async (
    request: RotateApiKeyRequest,
  ): Promise<ApiKeyMutationResponse> =>
    await ipcRenderer.invoke(SETTINGS_API_KEY_ROTATE_CHANNEL, request),
  deleteApiKey: async (
    request: DeleteApiKeyRequest,
  ): Promise<ApiKeyMutationResponse> =>
    await ipcRenderer.invoke(SETTINGS_API_KEY_DELETE_CHANNEL, request),
  promoteLegacyApiKey: async (
    request: PromoteLegacyApiKeyRequest,
  ): Promise<ApiKeyMutationResponse> =>
    await ipcRenderer.invoke(SETTINGS_API_KEY_PROMOTE_LEGACY_CHANNEL, request),
  testApiKey: async (
    request: TestApiKeyRequest,
  ): Promise<TestApiKeyResponse> =>
    await ipcRenderer.invoke(SETTINGS_API_KEY_TEST_CHANNEL, request),
  readManagedCodexTrackTags: async (): Promise<ManagedCodexTrackLookup | undefined> =>
    await ipcRenderer.invoke(SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL),
  refreshCodexDiscovery: async (
    request: RefreshDesktopCodexDiscoveryRequest,
  ): Promise<ReadDesktopSettingsResponse> =>
    await ipcRenderer.invoke(SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL, request),
  setCodexModelProviderApiKey: async (
    request: SetCodexModelProviderApiKeyRequest,
  ): Promise<SetCodexModelProviderApiKeyResponse> =>
    await ipcRenderer.invoke(SETTINGS_SET_CODEX_MODEL_PROVIDER_KEY_CHANNEL, request),
  testCodexModelProvider: async (
    request: TestCodexModelProviderRequest,
  ): Promise<CodexModelProviderTestResult> =>
    await ipcRenderer.invoke(SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL, request),
  refreshCodexModelProviderCatalogs: async (request?: { providerIds?: string[] }): Promise<void> =>
    await ipcRenderer.invoke(SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL, request),
  scanCodexModelProviderImports: async (): Promise<CodexModelProviderImportScan> =>
    await ipcRenderer.invoke(SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL),
  createCodexAuthProfile: async (
    request: CreateDesktopCodexAuthProfileRequest,
  ): Promise<CreateDesktopCodexAuthProfileResponse> =>
    await ipcRenderer.invoke(SETTINGS_CREATE_CODEX_AUTH_PROFILE_CHANNEL, request),
  startCodexAuthProfileLogin: async (
    request: StartDesktopCodexAuthProfileLoginRequest,
  ): Promise<StartDesktopCodexAuthProfileLoginResponse> =>
    await ipcRenderer.invoke(
      SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
      request,
    ),
  cancelCodexAuthProfileLogin: async (
    request: { profile: string },
  ): Promise<{ profile: string; cancelled: boolean }> =>
    await ipcRenderer.invoke(
      SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
      request,
    ),
  checkCodexAuthProfileStatus: async (
    request: CheckDesktopCodexAuthProfileStatusRequest,
  ): Promise<CheckDesktopCodexAuthProfileStatusResponse> =>
    await ipcRenderer.invoke(
      SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL,
      request,
    ),
  discoverRecentProjects: async (
    request: DiscoverRecentProjectsRequest,
  ): Promise<DiscoverRecentProjectsResponse> =>
    await ipcRenderer.invoke(SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL, request),
  completeOnboardingCodexBootstrap: async (
    request?: CompleteOnboardingCodexBootstrapRequest,
  ): Promise<CompleteOnboardingCodexBootstrapResponse> =>
    await ipcRenderer.invoke(
      ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL,
      request,
    ),
  pickGhCommand: async (): Promise<PickGhCommandResponse> =>
    await ipcRenderer.invoke(SETTINGS_PICK_GH_COMMAND_CHANNEL),
  pickGlabCommand: async (): Promise<PickGhCommandResponse> =>
    await ipcRenderer.invoke(SETTINGS_PICK_GLAB_COMMAND_CHANNEL),
  pickGitCommand: async (): Promise<PickGitCommandResponse> =>
    await ipcRenderer.invoke(SETTINGS_PICK_GIT_COMMAND_CHANNEL),
  refreshGitDiscovery: async (): Promise<ReadDesktopSettingsResponse> =>
    await ipcRenderer.invoke(SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL),
  managedGitAction: async (
    request: ManagedGitActionRequest,
  ): Promise<ManagedGitActionResponse> =>
    await ipcRenderer.invoke(SETTINGS_MANAGED_GIT_ACTION_CHANNEL, request),
  inspectCodeSignatures: async (
    request: InspectCodeSignaturesRequest,
  ): Promise<InspectCodeSignaturesResponse> =>
    await ipcRenderer.invoke(SETTINGS_INSPECT_CODE_SIGNATURES_CHANNEL, request),
  testSettingsCredentials: async (
    request: SettingsCredentialTestRequest,
  ): Promise<SettingsCredentialTestResult> =>
    await ipcRenderer.invoke(SETTINGS_TEST_CREDENTIALS_CHANNEL, request),
  lineRichMenuSetup: async (request: LineRichMenuSetupRequest): Promise<LineRichMenuSetupResponse> =>
    await ipcRenderer.invoke(SETTINGS_LINE_RICH_MENU_CHANNEL, request),
  listDecisionModels: async (request: { provider: DecisionProviderId }): Promise<DecisionModelListing> =>
    await ipcRenderer.invoke(SETTINGS_LIST_DECISION_MODELS_CHANNEL, request),
  openSlackCreateApp: async (
    request?: SlackCreateAppRequest,
  ): Promise<SlackCreateAppResponse> =>
    await ipcRenderer.invoke(SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL, request),
  openSlackAppSettings: async (): Promise<OpenSlackAppSettingsResponse> =>
    await ipcRenderer.invoke(SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL),
  openSlackAppMessages: async (): Promise<OpenSlackAppMessagesResponse> =>
    await ipcRenderer.invoke(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL),
  startAppIconDrag: (): void => {
    ipcRenderer.send(SETTINGS_START_APP_ICON_DRAG_CHANNEL);
  },
  listDiscordThreadPermissionChannels: async (
    request: ListDiscordThreadPermissionChannelsRequest,
  ): Promise<ListDiscordThreadPermissionChannelsResponse> =>
    await ipcRenderer.invoke(
      SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL,
      request,
    ),
  inspectDiscordThreadPermissions: async (
    request: InspectDiscordThreadPermissionsRequest,
  ): Promise<InspectDiscordThreadPermissionsResponse> =>
    await ipcRenderer.invoke(
      SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL,
      request,
    ),
  openDiscordThreadPermissionRequest: async (
    request?: OpenDiscordThreadPermissionRequest,
  ): Promise<OpenDiscordThreadPermissionResponse> =>
    await ipcRenderer.invoke(
      SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL,
      request,
    ),
  readLastSettingsCredentialTest: async (
    request: { kind: SettingsCredentialTestKind },
  ): Promise<SettingsCredentialTestResult | undefined> =>
    await ipcRenderer.invoke(SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL, request),
  resolveMessagingContact: async (
    request: DesktopMessagingContactLookupRequest,
  ): Promise<DesktopMessagingContactLookupResponse> =>
    await ipcRenderer.invoke(
      SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL,
      request,
    ),
  openApplication: async (
    request: OpenDesktopApplicationRequest,
  ): Promise<OpenDesktopApplicationResponse> =>
    await ipcRenderer.invoke(APPLICATION_OPEN_CHANNEL, request),
  applicationWorkspaceExists: async (request: PeerApplicationWorkspaceRequest): Promise<boolean> =>
    await ipcRenderer.invoke(APPLICATION_WORKSPACE_EXISTS_CHANNEL, request),
  readApplications: async (
    request: ReadDesktopApplicationsRequest,
  ): Promise<ReadDesktopApplicationsResponse> =>
    await ipcRenderer.invoke(APPLICATIONS_READ_CHANNEL, request),
  openPath: async (request: OpenPathRequest): Promise<OpenPathResponse> =>
    await ipcRenderer.invoke(PATH_OPEN_CHANNEL, request),
  revealPath: async (request: OpenPathRequest): Promise<OpenPathResponse> =>
    await ipcRenderer.invoke(PATH_REVEAL_CHANNEL, request),
  receivingFolder: async (request: ReceivingFolderRequest): Promise<ReceivingFolderResponse> =>
    await ipcRenderer.invoke(SETTINGS_RECEIVING_FOLDER_CHANNEL, request),
  checkWorktreeFolder: async (): Promise<DesktopWorktreeFolderCheck> =>
    await ipcRenderer.invoke(SETTINGS_WORKTREE_FOLDER_CHECK_CHANNEL),
  resolveTranscriptFiles: async (
    request: ResolveTranscriptFilesRequest,
  ): Promise<ResolveTranscriptFilesResponse> =>
    await ipcRenderer.invoke(TRANSCRIPT_FILES_RESOLVE_CHANNEL, request),
  revealSavedMarkdownCopy: async (id: string): Promise<boolean> =>
    await ipcRenderer.invoke(MARKDOWN_COPY_REVEAL_CHANNEL, id),
  saveMarkdownCopy: async (request: SaveMarkdownCopyRequest): Promise<SavedMarkdownCopy | false> =>
    await ipcRenderer.invoke(MARKDOWN_COPY_SAVE_CHANNEL, request),
  readMarkdownFile: async (
    request: ReadMarkdownFileRequest,
  ): Promise<ReadMarkdownFileResponse> =>
    await ipcRenderer.invoke(MARKDOWN_FILE_READ_CHANNEL, request),
  listThreadArtifacts: async (
    request: ListThreadArtifactsRequest,
  ): Promise<ListThreadArtifactsResponse> =>
    await ipcRenderer.invoke(THREAD_ARTIFACTS_LIST_CHANNEL, request),
  savePlanToWorkspace: async (
    request: SavePlanToWorkspaceRequest,
  ): Promise<SavePlanToWorkspaceResponse> =>
    await ipcRenderer.invoke(PLAN_SAVE_TO_WORKSPACE_CHANNEL, request),
  readHtmlPreviewAssets: async (
    request: ReadHtmlPreviewAssetsRequest,
  ): Promise<ReadHtmlPreviewAssetsResponse> =>
    await ipcRenderer.invoke(HTML_PREVIEW_ASSETS_READ_CHANNEL, request),
  onHtmlPreviewNavigation: (
    callback: (event: HtmlPreviewNavigationEvent) => void,
  ): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: HtmlPreviewNavigationEvent) => {
      callback(payload);
    };
    ipcRenderer.on(HTML_PREVIEW_NAVIGATION_CHANNEL, listener);
    return () => {
      ipcRenderer.off(HTML_PREVIEW_NAVIGATION_CHANNEL, listener);
    };
  },
  openMarkdownFileViewer: async (
    request: OpenMarkdownFileViewerRequest,
  ): Promise<OpenMarkdownFileViewerResponse> =>
    await ipcRenderer.invoke(MARKDOWN_FILE_VIEWER_OPEN_CHANNEL, request),
  readMarkdownFileViewerSnapshot: async (
    request: ReadMarkdownFileViewerSnapshotRequest,
  ): Promise<ReadMarkdownFileViewerSnapshotResponse> =>
    await ipcRenderer.invoke(MARKDOWN_FILE_VIEWER_SNAPSHOT_READ_CHANNEL, request),
  onMarkdownFileViewerSnapshotChanged: (
    callback: (snapshot: Readonly<ReadMarkdownFileViewerSnapshotResponse>) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ReadMarkdownFileViewerSnapshotResponse,
    ) => callback(payload);
    ipcRenderer.on(MARKDOWN_FILE_VIEWER_SNAPSHOT_CHANGED_CHANNEL, listener);
    return () => {
      ipcRenderer.off(MARKDOWN_FILE_VIEWER_SNAPSHOT_CHANGED_CHANNEL, listener);
    };
  },
  openSubAgentTranscriptWindow: async (
    request: OpenSubAgentTranscriptWindowRequest,
  ): Promise<OpenSubAgentTranscriptWindowResponse> =>
    await ipcRenderer.invoke(SUB_AGENT_TRANSCRIPT_WINDOW_OPEN_CHANNEL, request),
  openToolOutputIncidentExplorerWindow: async (
    request: OpenToolOutputIncidentExplorerWindowRequest,
  ): Promise<OpenToolOutputIncidentExplorerWindowResponse> =>
    await ipcRenderer.invoke(
      TOOL_OUTPUT_INCIDENT_EXPLORER_WINDOW_OPEN_CHANNEL,
      request,
    ),
  onToolOutputIncidentExplorerRefresh: (
    callback: (
      request?: OpenToolOutputIncidentExplorerWindowRequest,
    ) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      request?: OpenToolOutputIncidentExplorerWindowRequest,
    ) => callback(request);
    ipcRenderer.on(
      TOOL_OUTPUT_INCIDENT_EXPLORER_REFRESH_EVENT_CHANNEL,
      listener,
    );
    return () => {
      ipcRenderer.off(
        TOOL_OUTPUT_INCIDENT_EXPLORER_REFRESH_EVENT_CHANNEL,
        listener,
      );
    };
  },
  showThreadFromToolOutputIncidentExplorer: async (
    request: WindowShowThreadRequest,
  ): Promise<void> => {
    await ipcRenderer.invoke(
      TOOL_OUTPUT_INCIDENT_EXPLORER_SHOW_THREAD_CHANNEL,
      request,
    );
  },
  renameIntegratedTerminal: async (request: IntegratedTerminalRenameRequest): Promise<void> =>
    ipcRenderer.invoke(INTEGRATED_TERMINAL_RENAME_CHANNEL, request),
  createIntegratedTerminal: async (
    request: IntegratedTerminalCreateRequest,
  ): Promise<IntegratedTerminalCreateResponse> =>
    await ipcRenderer.invoke(INTEGRATED_TERMINAL_CREATE_CHANNEL, request),
  showIntegratedTerminalContextMenu: async (
    request: IntegratedTerminalContextMenuRequest,
  ): Promise<void> => {
    await ipcRenderer.invoke(INTEGRATED_TERMINAL_CONTEXT_MENU_CHANNEL, request);
  },
  writeIntegratedTerminal: async (
    request: IntegratedTerminalWriteRequest,
  ): Promise<void> => {
    await ipcRenderer.invoke(INTEGRATED_TERMINAL_WRITE_CHANNEL, request);
  },
  resizeIntegratedTerminal: async (
    request: IntegratedTerminalResizeRequest,
  ): Promise<void> => {
    await ipcRenderer.invoke(INTEGRATED_TERMINAL_RESIZE_CHANNEL, request);
  },
  closeIntegratedTerminal: async (
    request: IntegratedTerminalCloseRequest,
  ): Promise<void> => {
    await ipcRenderer.invoke(INTEGRATED_TERMINAL_CLOSE_CHANNEL, request);
  },
  onIntegratedTerminalOutput: (
    callback: (event: IntegratedTerminalOutputEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: IntegratedTerminalOutputEvent,
    ) => callback(payload);
    ipcRenderer.on(INTEGRATED_TERMINAL_OUTPUT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(INTEGRATED_TERMINAL_OUTPUT_CHANNEL, listener);
    };
  },
  onIntegratedTerminalExit: (
    callback: (event: IntegratedTerminalExitEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: IntegratedTerminalExitEvent,
    ) => callback(payload);
    ipcRenderer.on(INTEGRATED_TERMINAL_EXIT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(INTEGRATED_TERMINAL_EXIT_CHANNEL, listener);
    };
  },
  onIntegratedTerminalError: (
    callback: (event: IntegratedTerminalErrorEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: IntegratedTerminalErrorEvent,
    ) => callback(payload);
    ipcRenderer.on(INTEGRATED_TERMINAL_ERROR_CHANNEL, listener);
    return () => {
      ipcRenderer.off(INTEGRATED_TERMINAL_ERROR_CHANNEL, listener);
    };
  },
  captureRenderingDiagnostics: (seconds = 10): Promise<RenderingCaptureResult> =>
    ipcRenderer.invoke(DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL, seconds),
  stopRenderingDiagnostics: (): Promise<RenderingCaptureResult | undefined> =>
    ipcRenderer.invoke(DIAGNOSTICS_STOP_RENDERING_CHANNEL),
  captureHeapSnapshot: async (
    request: CaptureHeapSnapshotRequest,
  ): Promise<{ delayMs: number }> =>
    await ipcRenderer.invoke(
      DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL,
      request,
    ),
  getCodexProtocolCaptureStatus: async (): Promise<CodexProtocolCaptureStatus> =>
    await ipcRenderer.invoke(
      DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL,
    ),
  startCodexProtocolCapture: async (): Promise<CodexProtocolCaptureStatus> =>
    await ipcRenderer.invoke(DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL),
  stopCodexProtocolCapture: async (): Promise<
    CodexProtocolCaptureResult | undefined
  > => await ipcRenderer.invoke(DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL),
  readTelemetryExportStatus: async (
    request?: import("@pwragent/shared/otlp-export").TelemetryExportStatusRequest,
  ): Promise<
    import("@pwragent/shared/contracts/federation-tools").ConfigureFederationObservabilityResult | undefined
  > => await ipcRenderer.invoke(DIAGNOSTICS_TELEMETRY_EXPORT_STATUS_CHANNEL, request),
  onHeapSnapshotCaptured: (
    callback: (result: CaptureHeapSnapshotResult) => void,
  ): (() => void) => subscribeHeapSnapshot(ipcRenderer, callback),
  listIntegratedTerminals: async (): Promise<
    IntegratedTerminalSessionSummary[]
  > => await ipcRenderer.invoke(INTEGRATED_TERMINAL_LIST_CHANNEL),
  setIntegratedTerminalPanelHidden: async (
    request: IntegratedTerminalSetPanelHiddenRequest,
  ): Promise<void> => {
    await ipcRenderer.invoke(
      INTEGRATED_TERMINAL_SET_PANEL_HIDDEN_CHANNEL,
      request,
    );
  },
  onIntegratedTerminalSessions: (
    callback: (event: IntegratedTerminalSessionsEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: IntegratedTerminalSessionsEvent,
    ) => callback(payload);
    ipcRenderer.on(INTEGRATED_TERMINAL_SESSIONS_CHANNEL, listener);
    return () => {
      ipcRenderer.off(INTEGRATED_TERMINAL_SESSIONS_CHANNEL, listener);
    };
  },
  onIntegratedTerminalReveal: (
    callback: (event: IntegratedTerminalRevealEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: IntegratedTerminalRevealEvent,
    ) => callback(payload);
    ipcRenderer.on(INTEGRATED_TERMINAL_REVEAL_CHANNEL, listener);
    return () => {
      ipcRenderer.off(INTEGRATED_TERMINAL_REVEAL_CHANNEL, listener);
    };
  },
  scriptWorkbench: (request: import("@pwragent/shared/script-workbench").ScriptWorkbenchRequest) =>
    ipcRenderer.invoke(SCRIPT_WORKBENCH_CHANNEL, request),
  workflow: async (request: import("@pwragent/shared/workflow-setup").WorkflowDesktopRequest) => await ipcRenderer.invoke(WORKFLOW_CHANNEL, request),
  dreaming: async (request: import("@pwragent/shared/automation-savings").DreamingRequest) =>
    await ipcRenderer.invoke(DREAMING_CHANNEL, request),
  readDreamingSchedule: async () => await ipcRenderer.invoke(DREAMING_SCHEDULE_CHANNEL),
  readDreamingSchedules: async () => await ipcRenderer.invoke(DREAMING_SCHEDULE_CHANNEL, "list"),
  readAutomationSavings: async (request: import("@pwragent/shared/automation-savings").SavingsRequest) =>
    await ipcRenderer.invoke(AUTOMATION_SAVINGS_CHANNEL, request),
  readUsageActivity: async (request: ReadUsageActivityRequest): Promise<ReadUsageActivityResponse> =>
    await ipcRenderer.invoke(USAGE_ACTIVITY_READ_CHANNEL, request),
  factoryLanding: async (request: unknown): Promise<unknown> =>
    await ipcRenderer.invoke(FACTORY_LANDING_CHANNEL, request),
  factoryAdmission: async (request: unknown): Promise<unknown> =>
    await ipcRenderer.invoke(FACTORY_ADMISSION_CHANNEL, request),
  factoryAutopilot: async <C extends FactoryAutopilotCommand>(request: C): Promise<FactoryAutopilotCommandResult<C>> =>
    await ipcRenderer.invoke(FACTORY_AUTOPILOT_CHANNEL, request),
  factoryFleet: (
    request: import("@pwragent/shared/factory-fleet").FactoryFleetCommand,
  ): Promise<import("@pwragent/shared/factory-fleet").FactoryFleetCommandResult> =>
    ipcRenderer.invoke(FACTORY_FLEET_CHANNEL, request),
  factoryDeliveryLoop: async (request: FactoryDeliveryLoopCommand): Promise<FactoryDeliveryLoopSnapshot> =>
    await ipcRenderer.invoke(FACTORY_DELIVERY_LOOP_CHANNEL, request),
  readFactoryLinearScopeOptions: async (teamKey?: string): Promise<FactoryLinearScopeOptions> =>
    await ipcRenderer.invoke(FACTORY_LINEAR_SCOPE_OPTIONS_CHANNEL, teamKey),
  readFactoryAtlassianScopeOptions: async (site?: string): Promise<FactoryAtlassianScopeOptions> =>
    await ipcRenderer.invoke(FACTORY_ATLASSIAN_SCOPE_OPTIONS_CHANNEL, site),
  mergeFactoryPullRequest: (request: FactoryMergeRequest): Promise<FactoryMergeResult> => ipcRenderer.invoke(FACTORY_MERGE_PR_CHANNEL, request),
  listFactoryQueueSnoozes: (): Promise<FactoryQueueSnoozeRecord[]> => ipcRenderer.invoke(FACTORY_LIST_SNOOZES_CHANNEL),
  snoozeFactoryPullRequest: (request: FactoryQueueSnoozeRequest): Promise<FactoryQueueSnoozeRecord> => ipcRenderer.invoke(FACTORY_SNOOZE_PR_CHANNEL, request),
  unsnoozeFactoryPullRequest: (request: FactoryQueueUnsnoozeRequest): Promise<{ removed: boolean }> => ipcRenderer.invoke(FACTORY_UNSNOOZE_PR_CHANNEL, request),
  markFactoryPullRequestReady: (request: FactoryPullRequestAction): Promise<FactoryReadyResult> => ipcRenderer.invoke(FACTORY_READY_PR_CHANNEL, request),
  readFactoryProjectsBatch: (request: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> => ipcRenderer.invoke(FACTORY_PROJECTS_BATCH_CHANNEL, request),
  searchFactoryRemotePullRequests: (request: FactoryRemotePrSearchRequest): Promise<FactoryRemotePrSearchResult> => ipcRenderer.invoke(FACTORY_REMOTE_PR_SEARCH_CHANNEL, request),
  readFactoryProject: async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> =>
    await ipcRenderer.invoke(FACTORY_PROJECT_READ_CHANNEL, request),
  readFactoryLocalItems: (request: FactoryReadLocalItemsRequest): Promise<FactoryLocalItem[]> =>
    ipcRenderer.invoke(FACTORY_READ_LOCAL_ITEMS_CHANNEL, request),
  advanceFactoryLocalStep: (request: FactoryAdvanceLocalStepRequestPayload): Promise<FactoryAdvanceLocalStepResultPayload> =>
    ipcRenderer.invoke(FACTORY_ADVANCE_LOCAL_STEP_CHANNEL, request),
  runFactoryLaunchUxAction: (request: FactoryLaunchUxActionRequestPayload): Promise<FactoryLaunchUxActionResultPayload> =>
    ipcRenderer.invoke(FACTORY_LAUNCH_UX_ACTION_CHANNEL, request),
  openFactoryLocalPullRequest: (request: FactoryOpenLocalPrRequestPayload): Promise<FactoryOpenLocalPrResultPayload> =>
    ipcRenderer.invoke(FACTORY_OPEN_LOCAL_PR_CHANNEL, request),
  factoryPublicationHandback: (
    request: FactoryPublicationHandbackRequest,
  ): Promise<FactoryPublicationHandbackResponse> =>
    ipcRenderer.invoke(FACTORY_PUBLICATION_HANDBACK_CHANNEL, request),
  controlFactoryThreadContinuation: (
    request: FactoryControlThreadContinuationRequest,
  ): Promise<FactoryControlThreadContinuationResult> =>
    ipcRenderer.invoke(FACTORY_CONTROL_THREAD_CONTINUATION_CHANNEL, request),
  listFactoryProjectSkills: (request: FactoryListProjectSkillsRequestPayload): Promise<FactoryProjectSkillsResponse> =>
    ipcRenderer.invoke(FACTORY_LIST_PROJECT_SKILLS_CHANNEL, request),
  factoryProjectSetup: (request: FactoryProjectSetupRequest): Promise<FactoryProjectSetupSnapshot> =>
    ipcRenderer.invoke(FACTORY_PROJECT_SETUP_CHANNEL, request),
  readFactoryWorkflowLibrary: (): Promise<FactoryWorkflowLibrarySnapshot> =>
    ipcRenderer.invoke(FACTORY_READ_WORKFLOW_LIBRARY_CHANNEL),
  readFactoryPortfolios: () => ipcRenderer.invoke(FACTORY_READ_PORTFOLIOS_CHANNEL),
  saveFactoryWorkflowLibrary: (library: FactoryWorkflowLibrarySnapshot): Promise<FactoryWorkflowLibrarySnapshot> =>
    ipcRenderer.invoke(FACTORY_SAVE_WORKFLOW_LIBRARY_CHANNEL, library),
  readFactoryFederationPolicies: (
    request: import("@pwragent/shared/factory-refinery").FactoryReadFederationPoliciesRequest,
  ): Promise<import("@pwragent/shared/factory-refinery").FactoryReadFederationPoliciesResponse> =>
    ipcRenderer.invoke(FACTORY_READ_FEDERATION_POLICIES_CHANNEL, request),
  setFactoryPeerAutopilotMode: (
    request: import("@pwragent/shared/factory-refinery").FactoryViewerSetPeerAutopilotModeRequest,
  ): Promise<import("@pwragent/shared/factory-refinery").FactorySetPeerAutopilotModeResponse> =>
    ipcRenderer.invoke(FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL, request),
  setFactoryRefineryHost: (
    request: import("@pwragent/shared/factory-refinery").FactoryViewerSetRefineryHostRequest,
  ): Promise<import("@pwragent/shared/factory-refinery").FactoryViewerSetRefineryHostResponse> =>
    ipcRenderer.invoke(FACTORY_SET_REFINERY_HOST_CHANNEL, request),
  openAutomationsWindow: (destination?: import("../shared/automations-window").AutomationsDestination): Promise<void> =>
    ipcRenderer.invoke(AUTOMATIONS_OPEN_CHANNEL, destination),
  openAutomationsLink: (link: import("../shared/automations-window").AutomationsLink): Promise<void> =>
    ipcRenderer.invoke(AUTOMATIONS_LINK_CHANNEL, link),
  onAutomationsDestination: (callback: (destination: import("../shared/automations-window").AutomationsDestination) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, destination: import("../shared/automations-window").AutomationsDestination) =>
      callback(destination);
    ipcRenderer.on(AUTOMATIONS_OPEN_CHANNEL, listener);
    void ipcRenderer.invoke(AUTOMATIONS_READY_CHANNEL);
    return () => { ipcRenderer.removeListener(AUTOMATIONS_OPEN_CHANNEL, listener); };
  },
  openFactoryWindow: (destination?: "dreaming"): Promise<void> =>
    ipcRenderer.invoke(FACTORY_OPEN_WINDOW_CHANNEL, destination),
  onFactoryDreamingLink: (select: () => void) => {
    dreamingListeners.add(select);
    if (pendingDreamingLink) {
      pendingDreamingLink = false;
      select();
    }
    return () => { dreamingListeners.delete(select); };
  },
  openFactorySettings: (
    request: import("@pwragent/shared/factory-settings-return").FactoryOpenSettingsRequest,
  ): Promise<void> => ipcRenderer.invoke(FACTORY_OPEN_SETTINGS_CHANNEL, request),
  readFactorySettingsReturn: (): Promise<
    import("@pwragent/shared/factory-settings-return").FactoryReturnState | null
  > => ipcRenderer.invoke(FACTORY_READ_SETTINGS_RETURN_CHANNEL),
  completeFactorySettingsReturn: (returnToFactory: boolean): Promise<void> =>
    ipcRenderer.invoke(FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, returnToFactory),
  takeFactorySettingsRestore: (): Promise<
    import("@pwragent/shared/factory-settings-return").FactoryReturnState | null
  > => ipcRenderer.invoke(FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL),
  onFactorySettingsRestoreReady: (callback: () => void): (() => void) => {
    const listener = (): void => {
      callback();
    };
    ipcRenderer.on(FACTORY_SETTINGS_RESTORE_READY_CHANNEL, listener);
    return () => {
      ipcRenderer.off(FACTORY_SETTINGS_RESTORE_READY_CHANNEL, listener);
    };
  },
  listFactoryProjects: (): Promise<FactoryProjectOption[]> => ipcRenderer.invoke(FACTORY_PROJECTS_CHANNEL),
  readFactoryStageHistory: (reference: string): Promise<import("@pwragent/shared/factory-workflow").FactoryWorkflowRun | undefined> =>
    ipcRenderer.invoke(FACTORY_READ_STAGE_HISTORY_CHANNEL, reference),
  openFactoryThread: (reference: string): Promise<void> => ipcRenderer.invoke(FACTORY_OPEN_THREAD_CHANNEL, reference),
  onFactoryUiCommand: (
    callback: (command: import("@pwragent/shared/contracts/factory-tools").FactoryUiCommand) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      command: import("@pwragent/shared/contracts/factory-tools").FactoryUiCommand,
    ): void => {
      callback(command);
    };
    ipcRenderer.on(FACTORY_UI_COMMAND_CHANNEL, listener);
    return () => {
      ipcRenderer.off(FACTORY_UI_COMMAND_CHANNEL, listener);
    };
  },
  reportFactoryUiCommandResult: async (
    result: import("@pwragent/shared/contracts/factory-tools").FactoryUiCommandResult,
  ): Promise<void> =>
    await ipcRenderer.invoke(FACTORY_UI_COMMAND_RESULT_CHANNEL, result),
  readThreadFamilyPricing: async (request: ReadThreadFamilyPricingRequest): Promise<ReadThreadFamilyPricingResponse> =>
    await ipcRenderer.invoke(THREAD_FAMILY_PRICING_READ_CHANNEL, request),
  analyzeUsageActivity: async (request: AnalyzeUsageActivityRequest): Promise<AnalyzeUsageActivityResponse> =>
    await ipcRenderer.invoke(USAGE_ACTIVITY_ANALYZE_CHANNEL, request),
  openUsageActivity: async (request?: OpenUsageActivityRequest): Promise<void> =>
    await ipcRenderer.invoke(USAGE_ACTIVITY_OPEN_WINDOW_CHANNEL, request),
  onUsageActivityFocusProvider: subscribeToUsageActivityFocus,
  openUsageThreadInMainWindow: async (request: WindowShowThreadRequest): Promise<void> =>
    await ipcRenderer.invoke(USAGE_ACTIVITY_OPEN_THREAD_CHANNEL, request),
  openThreadInMainWindow: async (request: WindowShowThreadRequest): Promise<void> =>
    await ipcRenderer.invoke(WINDOW_OPEN_THREAD_IN_MAIN_CHANNEL, request),
  inspectTokenMiserOutput: async (
    request: InspectTokenMiserOutputRequest,
  ): Promise<InspectTokenMiserOutputResponse> =>
    await ipcRenderer.invoke(APP_SERVER_INSPECT_TOKEN_MISER_OUTPUT_CHANNEL, request),
  analyzeThreadToolHistory: async (
    request: AnalyzeThreadToolHistoryRequest,
  ): Promise<AnalyzeThreadToolHistoryResponse> =>
    await ipcRenderer.invoke(
      APP_SERVER_ANALYZE_THREAD_TOOL_HISTORY_CHANNEL,
      request,
    ),
  getThreadFileDiff: async (
    request: GetThreadFileDiffRequest,
  ): Promise<GetThreadFileDiffResponse> =>
    await ipcRenderer.invoke(APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL, request),
  persistThreadUsageActivity: async (
    request: PersistThreadUsageActivityRequest,
  ): Promise<PersistThreadUsageActivityResponse> =>
    await ipcRenderer.invoke(
      APP_SERVER_PERSIST_THREAD_USAGE_ACTIVITY_CHANNEL,
      request,
    ),
  archiveThread: async (
    request: ArchiveThreadRequest,
  ): Promise<ArchiveThreadResponse> =>
    await ipcRenderer.invoke(APP_SERVER_ARCHIVE_THREAD_CHANNEL, request),
  resolveMissingCodexThreads: async (
    request: ResolveMissingCodexThreadsRequest,
  ): Promise<ResolveMissingCodexThreadsResponse> =>
    await ipcRenderer.invoke(
      APP_SERVER_RESOLVE_MISSING_CODEX_THREADS_CHANNEL,
      request,
    ),
  restoreThread: async (
    request: RestoreThreadRequest,
  ): Promise<RestoreThreadResponse> =>
    await ipcRenderer.invoke(APP_SERVER_RESTORE_THREAD_CHANNEL, request),
  listThreadMigrationSources: async (): Promise<ListThreadMigrationSourcesResponse> =>
    await ipcRenderer.invoke(THREAD_MIGRATION_LIST_SOURCES_CHANNEL),
  listThreadMigrationSourceThreads: async (
    request: ListThreadMigrationSourceThreadsRequest,
  ): Promise<ListThreadMigrationSourceThreadsResponse> =>
    await ipcRenderer.invoke(THREAD_MIGRATION_LIST_SOURCE_THREADS_CHANNEL, request),
  startThreadMigration: async (
    request: StartThreadMigrationRequest,
  ): Promise<StartThreadMigrationResponse> =>
    await ipcRenderer.invoke(THREAD_MIGRATION_START_CHANNEL, request),
  retryThreadMigration: async (
    request: RetryThreadMigrationRequest,
  ): Promise<StartThreadMigrationResponse> =>
    await ipcRenderer.invoke(THREAD_MIGRATION_RETRY_CHANNEL, request),
  archiveWorktree: async (
    request: ArchiveWorktreeRequest,
  ): Promise<ArchiveWorktreeResponse> =>
    await ipcRenderer.invoke(APP_SERVER_ARCHIVE_WORKTREE_CHANNEL, request),
  restoreWorktree: async (
    request: RestoreWorktreeRequest,
  ): Promise<RestoreWorktreeResponse> =>
    await ipcRenderer.invoke(APP_SERVER_RESTORE_WORKTREE_CHANNEL, request),
  handoffThreadWorkspace: async (
    request: HandoffThreadWorkspaceRequest,
  ): Promise<HandoffThreadWorkspaceResponse> =>
    await ipcRenderer.invoke(APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL, request),
  recreateThreadWorktree: async (
    request: RecreateThreadWorktreeRequest,
  ): Promise<RecreateThreadWorktreeResponse> =>
    await ipcRenderer.invoke(APP_SERVER_RECREATE_THREAD_WORKTREE_CHANNEL, request),
  moveThreadToMainCheckout: async (
    request: MoveThreadToMainCheckoutRequest,
  ): Promise<MoveThreadToMainCheckoutResponse> =>
    await ipcRenderer.invoke(APP_SERVER_MOVE_THREAD_TO_MAIN_CHECKOUT_CHANNEL, request),
  readThreadWorktreeLock: async (
    request: ReadThreadWorktreeLockRequest,
  ): Promise<ReadThreadWorktreeLockResponse> =>
    await ipcRenderer.invoke(APP_SERVER_READ_THREAD_WORKTREE_LOCK_CHANNEL, request),
  removeLockedThreadWorktrees: async (
    request: RemoveLockedThreadWorktreesRequest,
  ): Promise<RemoveLockedThreadWorktreesResponse> =>
    await ipcRenderer.invoke(APP_SERVER_REMOVE_LOCKED_THREAD_WORKTREES_CHANNEL, request),
  renameThread: async (
    request: RenameThreadRequest,
  ): Promise<RenameThreadResponse> =>
    await ipcRenderer.invoke(APP_SERVER_RENAME_THREAD_CHANNEL, request),
  listPendingThreadStarts: async (): Promise<AppServerPendingThreadStartReport[]> =>
    await ipcRenderer.invoke(AGENT_LIST_PENDING_THREAD_STARTS_CHANNEL),
  startThread: async (
    request: StartThreadRequest
  ): Promise<StartThreadResponse> =>
    await ipcRenderer.invoke(AGENT_START_THREAD_CHANNEL, request),
  forkThread: async (
    request: ForkThreadRequest,
  ): Promise<ForkThreadResponse> =>
    await ipcRenderer.invoke(AGENT_FORK_THREAD_CHANNEL, request),
  startReview: async (
    request: StartReviewRequest
  ): Promise<StartReviewResponse> =>
    await ipcRenderer.invoke(AGENT_START_REVIEW_CHANNEL, request),
  compactThread: async (
    request: CompactThreadRequest
  ): Promise<CompactThreadResponse> =>
    await ipcRenderer.invoke(AGENT_COMPACT_THREAD_CHANNEL, request),
  readThreadGoal: async (threadId: string) =>
    await ipcRenderer.invoke(AGENT_CONTROL_THREAD_GOAL_CHANNEL, { threadId, action: "read" }),
  setThreadGoal: async (threadId: string, objective: string, confirmedObjective?: string) =>
    await ipcRenderer.invoke(AGENT_CONTROL_THREAD_GOAL_CHANNEL, { threadId, objective, confirmedObjective, action: "set" }),
  pauseThreadGoal: async (threadId: string) =>
    await ipcRenderer.invoke(AGENT_CONTROL_THREAD_GOAL_CHANNEL, { threadId, action: "pause" }),
  resumeThreadGoal: async (threadId: string) =>
    await ipcRenderer.invoke(AGENT_CONTROL_THREAD_GOAL_CHANNEL, { threadId, action: "resume" }),
  clearThreadGoal: async (threadId: string, confirmedObjective?: string) =>
    await ipcRenderer.invoke(AGENT_CONTROL_THREAD_GOAL_CHANNEL, { threadId, confirmedObjective, action: "clear" }),
  cancelThreadGoalActivation: async (threadId: string) =>
    await ipcRenderer.invoke(AGENT_CONTROL_THREAD_GOAL_CHANNEL, { threadId, action: "cancel" }),
  readMcpApp: async (request: ReadMcpAppRequest): Promise<ReadMcpAppResponse> =>
    await ipcRenderer.invoke(AGENT_READ_MCP_APP_CHANNEL, request),
  callMcpAppTool: async (request: CallMcpAppToolRequest): Promise<unknown> =>
    await ipcRenderer.invoke(AGENT_CALL_MCP_APP_TOOL_CHANNEL, request),
  listThreadMcpServers: async (
    request: ListThreadMcpServersRequest,
  ): Promise<ListThreadMcpServersResponse> =>
    await ipcRenderer.invoke(AGENT_LIST_THREAD_MCP_SERVERS_CHANNEL, request),
  reloadCodexMcpConfig: async (
    request: ReloadCodexMcpConfigRequest,
  ): Promise<ReloadCodexMcpConfigResponse> =>
    await ipcRenderer.invoke(AGENT_RELOAD_CODEX_MCP_CONFIG_CHANNEL, request),
  listCodexMcpServers: async (
    request: ListCodexMcpServersRequest = {},
  ): Promise<ListCodexMcpServersResponse> =>
    await ipcRenderer.invoke(CODEX_MCP_SERVERS_LIST_CHANNEL, request),
  reloadCodexMcpServers: async (
    request: ReloadCodexMcpServersRequest,
  ): Promise<ReloadCodexMcpServersResponse> =>
    await ipcRenderer.invoke(CODEX_MCP_SERVERS_RELOAD_CHANNEL, request),
  signInThreadMcpServer: async (request: SignInThreadMcpServerRequest): Promise<void> =>
    await ipcRenderer.invoke(CODEX_THREAD_MCP_SERVER_SIGN_IN_CHANNEL, request),
  startCodexMcpServerLogin: async (
    request: StartCodexMcpServerLoginRequest,
  ): Promise<StartCodexMcpServerLoginResponse> =>
    await ipcRenderer.invoke(CODEX_MCP_SERVER_LOGIN_CHANNEL, request),
  removeCodexMcpServer: async (
    request: RemoveCodexMcpServerRequest,
  ): Promise<RemoveCodexMcpServerResponse> =>
    await ipcRenderer.invoke(CODEX_MCP_SERVER_REMOVE_CHANNEL, request),
  startTurn: async (
    request: StartTurnRequest
  ): Promise<StartTurnResponse> =>
    await ipcRenderer.invoke(AGENT_START_TURN_CHANNEL, request),
  submitThreadReply: async (
    request: SubmitThreadReplyRequest,
  ): Promise<SubmitThreadReplyResponse> =>
    await ipcRenderer.invoke(AGENT_SUBMIT_THREAD_REPLY_CHANNEL, request),
  readQueuedTurn: async (
    request: ReadQueuedTurnRequest,
  ): Promise<ReadQueuedTurnResponse> =>
    await ipcRenderer.invoke(AGENT_READ_QUEUED_TURN_CHANNEL, request),
  cancelQueuedTurn: async (
    request: CancelQueuedTurnRequest,
  ): Promise<CancelQueuedTurnResponse> =>
    await ipcRenderer.invoke(AGENT_CANCEL_QUEUED_TURN_CHANNEL, request),
  releaseQueuedTurn: async (
    request: ReleaseQueuedTurnRequest,
  ): Promise<ReleaseQueuedTurnResponse> =>
    await ipcRenderer.invoke(AGENT_RELEASE_QUEUED_TURN_CHANNEL, request),
  controlThreadTurnRecovery: async (
    request: ControlThreadTurnRecoveryRequest,
  ): Promise<ControlThreadTurnRecoveryResponse> =>
    await ipcRenderer.invoke(AGENT_CONTROL_THREAD_TURN_RECOVERY_CHANNEL, request),
  moveQueuedTurn: async (
    request: MoveQueuedTurnRequest,
  ): Promise<MoveQueuedTurnResponse> =>
    await ipcRenderer.invoke(AGENT_MOVE_QUEUED_TURN_CHANNEL, request),
  setQueuedTurnPaused: async (
    request: SetQueuedTurnPausedRequest,
  ): Promise<SetQueuedTurnPausedResponse> =>
    await ipcRenderer.invoke(AGENT_SET_QUEUED_TURN_PAUSED_CHANNEL, request),
  listThreadTodos: async (
    request?: ListThreadTodosRequest,
  ): Promise<ListThreadTodosResponse> =>
    unwrapNavigationRead(await ipcRenderer.invoke(THREAD_TODOS_LIST_CHANNEL, request ?? {})),
  listThreadReviews: async (request?: ListThreadReviewsRequest): Promise<{ reviews: ThreadReview[] }> =>
    await ipcRenderer.invoke(THREAD_REVIEWS_LIST_CHANNEL, request ?? {}),
  updateThreadReview: async (request: UpdateThreadReviewRequest): Promise<{ review: ThreadReview }> =>
    await ipcRenderer.invoke(THREAD_REVIEWS_UPDATE_CHANNEL, request),
  readReviewAutoFix: async (request: ReadReviewAutoFixRequest): Promise<{ status: ReviewAutoFixStatus }> =>
    await ipcRenderer.invoke(THREAD_REVIEWS_READ_AUTO_FIX_CHANNEL, request),
  disarmReviewAutoFix: async (
    request: DisarmReviewAutoFixRequest,
  ): Promise<{ disarmed: boolean; status: ReviewAutoFixStatus }> =>
    await ipcRenderer.invoke(THREAD_REVIEWS_DISARM_AUTO_FIX_CHANNEL, request),
  resolveThreadTodo: async (
    request: ResolveThreadTodoRequest,
  ): Promise<ThreadTodoMutationResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_RESOLVE_CHANNEL, request),
  resolveThreadTodosBatch: async (
    request: ResolveThreadTodoBatchRequest,
  ): Promise<ResolveThreadTodoBatchResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_RESOLVE_BATCH_CHANNEL, request),
  runThreadTodoAction: async (
    request: RunThreadTodoActionRequest,
  ): Promise<ThreadTodoMutationResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_RUN_ACTION_CHANNEL, request),
  listThreadTodoProjects: async (request?: ListThreadTodoProjectsRequest): Promise<ListThreadTodoProjectsResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_LIST_PROJECTS_CHANNEL, request ?? {}),
  setThreadTodoProject: async (
    request: SetThreadTodoProjectRequest,
  ): Promise<ThreadTodoMutationResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_SET_PROJECT_CHANNEL, request),
  setThreadTodoAccess: async (
    request: SetThreadTodoAccessRequest,
  ): Promise<ThreadTodoMutationResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_SET_ACCESS_CHANNEL, request),
  listThreadTodoDispatchEnvironments: async (
    request: ListThreadTodoDispatchEnvironmentsRequest,
  ): Promise<ListThreadTodoDispatchEnvironmentsResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_LIST_DISPATCH_ENVIRONMENTS_CHANNEL, request),
  setThreadTodoItemChecked: async (
    request: SetThreadTodoItemCheckedRequest,
  ): Promise<ThreadTodoMutationResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_SET_ITEM_CHECKED_CHANNEL, request),
  reviewThreadTodoCiDeployment: async (
    request: ReviewThreadTodoCiDeploymentRequest,
  ): Promise<ThreadTodoMutationResponse> =>
    await ipcRenderer.invoke(THREAD_TODOS_REVIEW_CI_DEPLOYMENT_CHANNEL, request),
  onThreadTodosChanged: (
    callback: (event: ThreadTodosChangedEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ThreadTodosChangedEvent,
    ) => callback(payload);
    ipcRenderer.on(THREAD_TODOS_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(THREAD_TODOS_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  snapshotThreadTodos: async (): Promise<ThreadTodoFeedSnapshot> =>
    await ipcRenderer.invoke(THREAD_TODOS_SNAPSHOT_CHANNEL),
  onThreadTodosDelta: (
    callback: (delta: ThreadTodoFeedDelta) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ThreadTodoFeedDelta,
    ) => callback(payload);
    ipcRenderer.on(THREAD_TODOS_DELTA_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(THREAD_TODOS_DELTA_EVENT_CHANNEL, listener);
    };
  },
  ...(process.argv.includes("--pwragent-resource-checkouts") ? {
    openResourceCheckoutsWindow: (focus?: ResourceCheckoutsWindowFocus): Promise<void> =>
      ipcRenderer.invoke(RESOURCE_CHECKOUTS_WINDOW_OPEN_CHANNEL, focus),
    openResourceCheckoutThread: (thread: ResourceThreadRef): Promise<void> => ipcRenderer.invoke(RESOURCE_CHECKOUTS_OPEN_THREAD_CHANNEL, thread),
    readResourceCheckouts: (): Promise<ResourceCheckoutsSnapshot> =>
      ipcRenderer.invoke(RESOURCE_CHECKOUTS_READ_CHANNEL),
    performResourceCheckoutAction: (request: ResourceCheckoutActionRequest): Promise<ResourceCheckoutActionResult> =>
      ipcRenderer.invoke(RESOURCE_CHECKOUTS_PERFORM_CHANNEL, request),
    onResourceCheckoutsChanged: (callback: (event: ResourceCheckoutsChangedEvent) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: ResourceCheckoutsChangedEvent) => callback(payload);
      ipcRenderer.on(RESOURCE_CHECKOUTS_CHANGED_CHANNEL, listener);
      return () => { ipcRenderer.off(RESOURCE_CHECKOUTS_CHANGED_CHANNEL, listener); };
    },
    onResourceCheckoutsFocus: (callback: (focus: ResourceCheckoutsWindowFocus) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: ResourceCheckoutsWindowFocus) => callback(payload);
      ipcRenderer.on(RESOURCE_CHECKOUTS_FOCUS_CHANNEL, listener);
      return () => { ipcRenderer.off(RESOURCE_CHECKOUTS_FOCUS_CHANNEL, listener); };
    },
  } : {}),
  listOperatorRequests: async (request?: ListOperatorRequestsRequest): Promise<ListOperatorRequestsResponse> =>
    await ipcRenderer.invoke(OPERATOR_REQUESTS_LIST_CHANNEL, request),
  listDismissedOperatorQuestions: async (request: OperatorQuestionThreadRequest): Promise<string[]> =>
    await ipcRenderer.invoke(OPERATOR_QUESTIONS_LIST_DISMISSED_CHANNEL, request),
  markOperatorItemsSeen: async (
    request: MarkOperatorItemsSeenRequest,
  ): Promise<void> =>
    await ipcRenderer.invoke(OPERATOR_REQUESTS_MARK_SEEN_CHANNEL, request),
  dismissOperatorQuestion: async (
    request: DismissOperatorQuestionRequest,
  ): Promise<void> =>
    await ipcRenderer.invoke(OPERATOR_REQUESTS_DISMISS_QUESTION_CHANNEL, request),
  onOperatorRequestsChanged: (
    callback: (event: OperatorRequestsChangedEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: OperatorRequestsChangedEvent,
    ) => callback(payload);
    ipcRenderer.on(OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  listScheduledThreadActions: async (
    request?: ListScheduledThreadActionsRequest,
    consumerId?: string,
  ): Promise<ListScheduledThreadActionsResponse> =>
    await ipcRenderer.invoke(SCHEDULED_ACTIONS_LIST_CHANNEL, request, consumerId),
  createScheduledThreadAction: async (
    request: CreateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse> =>
    await ipcRenderer.invoke(SCHEDULED_ACTIONS_CREATE_CHANNEL, request),
  updateScheduledThreadAction: async (
    request: UpdateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse> =>
    await ipcRenderer.invoke(SCHEDULED_ACTIONS_UPDATE_CHANNEL, request),
  cancelScheduledThreadAction: async (
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse> =>
    await ipcRenderer.invoke(SCHEDULED_ACTIONS_CANCEL_CHANNEL, request),
  sendScheduledThreadActionNow: async (
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse> =>
    await ipcRenderer.invoke(SCHEDULED_ACTIONS_SEND_NOW_CHANNEL, request),
  manageAgentNotifications: async (
    request: import("@pwragent/shared/contracts/scheduled-thread-actions").ManageAgentNotificationsRequest,
  ): Promise<import("@pwragent/shared/contracts/scheduled-thread-actions").ManageAgentNotificationsResponse> =>
    await ipcRenderer.invoke(AGENT_NOTIFICATIONS_MANAGE_CHANNEL, request),
  onAgentNotificationsChanged: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on(AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  stopThread: async (request: StopThreadRequest): Promise<void> =>
    await ipcRenderer.invoke(AGENT_STOP_THREAD_CHANNEL, request),
  interruptTurn: async (
    request: InterruptTurnRequest
  ): Promise<InterruptTurnResponse> =>
    await ipcRenderer.invoke(AGENT_INTERRUPT_TURN_CHANNEL, request),
  dismissFailedSubAgents: async (
    request: DismissFailedSubAgentsRequest,
  ): Promise<DismissFailedSubAgentsResponse> =>
    await ipcRenderer.invoke(AGENT_DISMISS_FAILED_SUB_AGENTS_CHANNEL, request),
  stopSubAgent: async (
    request: StopSubAgentRequest,
  ): Promise<StopSubAgentResponse> =>
    await ipcRenderer.invoke(AGENT_STOP_SUB_AGENT_CHANNEL, request),
  steerTurn: async (
    request: SteerTurnRequest
  ): Promise<SteerTurnResponse> =>
    await ipcRenderer.invoke(AGENT_STEER_TURN_CHANNEL, request),
  previewThreadRewind: async (
    request: PreviewThreadRewindRequest,
  ): Promise<PreviewThreadRewindResponse> =>
    await ipcRenderer.invoke(AGENT_PREVIEW_THREAD_REWIND_CHANNEL, request),
  rewindThread: async (
    request: RewindThreadRequest,
  ): Promise<RewindThreadResponse> =>
    await ipcRenderer.invoke(AGENT_REWIND_THREAD_CHANNEL, request),
  undoThreadRewind: async (
    request: UndoThreadRewindRequest,
  ): Promise<UndoThreadRewindResponse> =>
    await ipcRenderer.invoke(AGENT_UNDO_THREAD_REWIND_CHANNEL, request),
  isClaudeResumeSessionMissing: async (request: { threadId: string }): Promise<boolean> =>
    await ipcRenderer.invoke(AGENT_IS_CLAUDE_RESUME_SESSION_MISSING_CHANNEL, request),
  continueClaudeThreadInNewSession: async (
    request: { threadId: string },
  ): Promise<{ threadId: string }> =>
    await ipcRenderer.invoke(AGENT_CONTINUE_CLAUDE_THREAD_IN_NEW_SESSION_CHANNEL, request),
  signInClaude: async (): Promise<void> => await ipcRenderer.invoke(AGENT_SIGN_IN_CLAUDE_CHANNEL),
  cancelClaudeSignIn: async (): Promise<void> => await ipcRenderer.invoke(AGENT_CANCEL_CLAUDE_SIGN_IN_CHANNEL),
  claudeGateway: async (request: ClaudeGatewayRequest): Promise<ClaudeGatewayResponse> =>
    await ipcRenderer.invoke(AGENT_CLAUDE_GATEWAY_CHANNEL, request),
  setThreadExecutionMode: async (
    request: SetThreadExecutionModeRequest
  ): Promise<SetThreadExecutionModeResponse> =>
    await ipcRenderer.invoke(AGENT_SET_THREAD_EXECUTION_MODE_CHANNEL, request),
  queueThreadExecutionMode: async (
    request: QueueThreadExecutionModeRequest,
  ): Promise<QueueThreadExecutionModeResponse> =>
    await ipcRenderer.invoke(
      AGENT_QUEUE_THREAD_EXECUTION_MODE_CHANNEL,
      request,
    ),
  cancelThreadExecutionModeQueue: async (
    request: CancelThreadExecutionModeQueueRequest,
  ): Promise<CancelThreadExecutionModeQueueResponse> =>
    await ipcRenderer.invoke(
      AGENT_CANCEL_THREAD_EXECUTION_MODE_QUEUE_CHANNEL,
      request,
    ),
  setAcpSessionRuntimeOption: async (
    request: SetAcpSessionRuntimeOptionRequest,
  ): Promise<SetAcpSessionRuntimeOptionResponse> =>
    await ipcRenderer.invoke(
      AGENT_SET_ACP_SESSION_RUNTIME_OPTION_CHANNEL,
      request,
    ),
  setThreadModelSettings: async (
    request: SetThreadModelSettingsRequest
  ): Promise<SetThreadModelSettingsResponse> =>
    await ipcRenderer.invoke(AGENT_SET_THREAD_MODEL_SETTINGS_CHANNEL, request),
  setThreadPrAutoDispatch: async (
    request: SetThreadPrAutoDispatchRequest,
  ): Promise<SetThreadPrAutoDispatchResponse> =>
    await ipcRenderer.invoke(
      AGENT_SET_THREAD_PR_AUTO_DISPATCH_CHANNEL,
      request,
    ),
  cancelThreadPrAutoDispatch: async (
    request: CancelThreadPrAutoDispatchRequest,
  ): Promise<CancelThreadPrAutoDispatchResponse> =>
    await ipcRenderer.invoke(
      AGENT_CANCEL_THREAD_PR_AUTO_DISPATCH_CHANNEL,
      request,
    ),
  sendThreadPrAutoDispatchNow: async (
    request: SendThreadPrAutoDispatchNowRequest,
  ): Promise<SendThreadPrAutoDispatchNowResponse> =>
    await ipcRenderer.invoke(
      AGENT_SEND_THREAD_PR_AUTO_DISPATCH_NOW_CHANNEL,
      request,
    ),
  applyThreadModelMigration: async (
    request: ApplyThreadModelMigrationRequest,
  ): Promise<ApplyThreadModelMigrationResponse> =>
    await ipcRenderer.invoke(
      AGENT_APPLY_THREAD_MODEL_MIGRATION_CHANNEL,
      request,
    ),
  turnOffCodexFastEverywhere:
    async (): Promise<TurnOffCodexFastEverywhereResponse> =>
      await ipcRenderer.invoke(
        AGENT_TURN_OFF_CODEX_FAST_EVERYWHERE_CHANNEL,
      ),
  checkThreadBranchDrift: async (
    request: CheckThreadBranchDriftRequest
  ): Promise<CheckThreadBranchDriftResponse> =>
    await ipcRenderer.invoke(AGENT_CHECK_THREAD_BRANCH_DRIFT_CHANNEL, request),
  updateThreadExpectedBranch: async (
    request: UpdateThreadExpectedBranchRequest
  ): Promise<UpdateThreadExpectedBranchResponse> =>
    await ipcRenderer.invoke(AGENT_UPDATE_THREAD_EXPECTED_BRANCH_CHANNEL, request),
  retainThreadBranchDrift: async (
    request: RetainThreadBranchDriftRequest
  ): Promise<RetainThreadBranchDriftResponse> =>
    await ipcRenderer.invoke(AGENT_RETAIN_THREAD_BRANCH_DRIFT_CHANNEL, request),
  materializeDirectoryLaunchpad: async (
    request: MaterializeDirectoryLaunchpadRequest
  ): Promise<MaterializeDirectoryLaunchpadResponse> =>
    await ipcRenderer.invoke(AGENT_MATERIALIZE_DIRECTORY_LAUNCHPAD_CHANNEL, request),
  manageLaunchpadCreation: async (request: import("@pwragent/shared/contracts/agent").LaunchpadCreationRequest) =>
    await ipcRenderer.invoke(AGENT_LAUNCHPAD_CREATION_CHANNEL, request),
  runCodexEnvironmentAction: async (
    request: RunCodexEnvironmentActionRequest,
  ): Promise<RunCodexEnvironmentActionResponse> =>
    await ipcRenderer.invoke(
      AGENT_RUN_CODEX_ENVIRONMENT_ACTION_CHANNEL,
      request,
    ),
  listBackgroundTerminals: async (request: ListBackgroundTerminalsRequest): Promise<ListBackgroundTerminalsResponse> =>
    await ipcRenderer.invoke(AGENT_LIST_BACKGROUND_TERMINALS_CHANNEL, request),
  terminateBackgroundTerminal: async (request: TerminateBackgroundTerminalRequest): Promise<TerminateBackgroundTerminalResponse> =>
    await ipcRenderer.invoke(AGENT_TERMINATE_BACKGROUND_TERMINAL_CHANNEL, request),
  approveGuardianDeniedAction: async (
    request: ApproveGuardianDeniedActionRequest,
  ): Promise<ApproveGuardianDeniedActionResponse> =>
    await ipcRenderer.invoke(AGENT_APPROVE_GUARDIAN_DENIED_ACTION_CHANNEL, request),
  readCodexTokenMiserHookConsent: async (
    options?: ReadCodexTokenMiserHookConsent,
  ): Promise<CodexTokenMiserHookConsent | null> =>
    await ipcRenderer.invoke(AGENT_READ_TOKEN_MISER_HOOK_CONSENT_CHANNEL, options),
  decideCodexTokenMiserHookConsent: async (
    id: string,
    decision: "approve" | "continue",
  ): Promise<CodexTokenMiserHookConsent | null> =>
    await ipcRenderer.invoke(AGENT_DECIDE_TOKEN_MISER_HOOK_CONSENT_CHANNEL, id, decision),
  listCodexHooks: async (
    request?: ListCodexHooksRequest,
  ): Promise<ListCodexHooksResponse> =>
    await ipcRenderer.invoke(AGENT_LIST_CODEX_HOOKS_CHANNEL, request),
  stopCodexEnvironmentAction: async (
    request: StopCodexEnvironmentActionRequest,
  ): Promise<StopCodexEnvironmentActionResponse> =>
    await ipcRenderer.invoke(
      AGENT_STOP_CODEX_ENVIRONMENT_ACTION_CHANNEL,
      request,
    ),
  setCodexThreadEnvironment: async (
    request: SetCodexThreadEnvironmentRequest,
  ): Promise<SetCodexThreadEnvironmentResponse> =>
    await ipcRenderer.invoke(
      AGENT_SET_CODEX_THREAD_ENVIRONMENT_CHANNEL,
      request,
    ),
  listCodexEnvironmentProjects: async (): Promise<ListCodexEnvironmentProjectsResponse> =>
    await ipcRenderer.invoke(CODEX_ENVIRONMENT_EDITOR_LIST_PROJECTS_CHANNEL),
  listCodexEnvironmentFiles: async (
    request: ListCodexEnvironmentFilesRequest,
  ): Promise<ListCodexEnvironmentFilesResponse> =>
    await ipcRenderer.invoke(CODEX_ENVIRONMENT_EDITOR_LIST_FILES_CHANNEL, request),
  readCodexEnvironmentDocument: async (
    request: ReadCodexEnvironmentDocumentRequest,
  ): Promise<ReadCodexEnvironmentDocumentResponse> =>
    await ipcRenderer.invoke(CODEX_ENVIRONMENT_EDITOR_READ_CHANNEL, request),
  saveCodexEnvironmentDocument: async (
    request: SaveCodexEnvironmentDocumentRequest,
  ): Promise<SaveCodexEnvironmentDocumentResponse> =>
    await ipcRenderer.invoke(CODEX_ENVIRONMENT_EDITOR_SAVE_CHANNEL, request),
  submitServerRequest: async (
    request: SubmitServerRequestDispatchRequest
  ): Promise<SubmitServerRequestResponse> =>
    await ipcRenderer.invoke(AGENT_SUBMIT_SERVER_REQUEST_CHANNEL, request),
  trustCodexProject: async (
    request: TrustCodexProjectRequest,
  ): Promise<TrustCodexProjectResponse> =>
    await ipcRenderer.invoke(AGENT_TRUST_CODEX_PROJECT_CHANNEL, request),
  getLatestCodexConfigWarning: async (): Promise<LatestCodexConfigWarningResponse> =>
    await ipcRenderer.invoke(AGENT_LATEST_CODEX_CONFIG_WARNING_CHANNEL),
  getNavigationSnapshot: async (
    request?: GetNavigationSnapshotRequest,
  ): Promise<NavigationSnapshot> =>
    await invokeWithStartupProfileTiming(
      "getNavigationSnapshot",
      NAVIGATION_SNAPSHOT_CHANNEL,
      request,
    ),
  readCollection,
  describePwf3Thread,
  ...withTranscriptRead(desktopNavigationReads(), request =>
    invokeWithStartupProfileTiming("readThread", APP_SERVER_READ_THREAD_CHANNEL, request)),
  releaseNavigationQuery: async (consumerId: string): Promise<void> =>
    await ipcRenderer.invoke(NAVIGATION_QUERY_RELEASE_CHANNEL, consumerId),
  getNavigationProjectProof: async (view: string, token: string): Promise<readonly string[] | undefined> =>
    await ipcRenderer.invoke(NAVIGATION_PROJECT_PROOF_CHANNEL, view, token),
  releaseNavigationAttentionView: async (request: NavigationAttentionViewReleaseRequest): Promise<void> =>
    await ipcRenderer.invoke(NAVIGATION_ATTENTION_VIEW_RELEASE_CHANNEL, request),
  markNavigationDirectorySeen: async (request: MarkNavigationDirectorySeenRequest): Promise<MarkNavigationDirectorySeenResponse> =>
    await ipcRenderer.invoke(NAVIGATION_MARK_DIRECTORY_SEEN_CHANNEL, request),
  removeNavigationDirectory: async (request: RemoveNavigationDirectoryRequest): Promise<RemoveNavigationDirectoryResponse> =>
    await ipcRenderer.invoke(NAVIGATION_REMOVE_DIRECTORY_CHANNEL, request),
  setProjectCheckoutGroup: async (request: SetProjectCheckoutGroupRequest): Promise<void> =>
    await ipcRenderer.invoke(NAVIGATION_SET_PROJECT_CHECKOUT_GROUP_CHANNEL, request),
  preflightMoveProject: async (request: MoveProjectPreflightRequest): Promise<MoveProjectPreflightResponse> =>
    await ipcRenderer.invoke(NAVIGATION_PREFLIGHT_MOVE_PROJECT_CHANNEL, request),
  moveProject: async (request: MoveProjectRequest): Promise<MoveProjectResponse> =>
    await ipcRenderer.invoke(NAVIGATION_MOVE_PROJECT_CHANNEL, request),
  getNavigationSnapshotTransport: async (
    request: GetNavigationSnapshotTransportRequest,
  ): Promise<NavigationSnapshotTransportResponse> =>
    await invokeWithStartupProfileTiming(
      "getNavigationSnapshotTransport",
      NAVIGATION_SNAPSHOT_CHANNEL,
      request,
    ),
  setNavigationResumeState: async (state: NavigationResumeState): Promise<void> =>
    await ipcRenderer.invoke(NAVIGATION_SET_RESUME_STATE_CHANNEL, state),
  setNavigationBrowseMode: async (
    request: SetNavigationBrowseModeRequest,
  ): Promise<SetNavigationBrowseModeResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_BROWSE_MODE_CHANNEL, request),
  setPinnedGroupCollapsed: async (
    request: SetPinnedGroupCollapsedRequest,
  ): Promise<SetPinnedGroupCollapsedResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_PINNED_GROUP_COLLAPSED_CHANNEL, request),
  markThreadSeen: async (
    request: MarkThreadSeenRequest,
  ): Promise<MarkThreadSeenResponse> =>
    await ipcRenderer.invoke(NAVIGATION_MARK_THREAD_SEEN_CHANNEL, request),
  setThreadReaction: async (
    request: SetThreadReactionRequest,
  ): Promise<SetThreadReactionResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_REACTION_CHANNEL, request),
  setThreadLock: async (
    request: SetThreadLockRequest,
  ): Promise<SetThreadLockResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_LOCK_CHANNEL, request),
  setThreadCheckoutHibernation: async (
    request: SetThreadCheckoutHibernationRequest,
  ): Promise<SetThreadCheckoutHibernationResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_CHECKOUT_HIBERNATION_CHANNEL, request),
  listRecentThreadLockNotes: async (): Promise<RecentThreadLockNotesResponse> =>
    await ipcRenderer.invoke(NAVIGATION_RECENT_THREAD_LOCK_NOTES_CHANNEL),
  rememberThreadLockNote: async (
    request: ThreadLockNoteRequest,
  ): Promise<RecentThreadLockNotesResponse> =>
    await ipcRenderer.invoke(NAVIGATION_REMEMBER_THREAD_LOCK_NOTE_CHANNEL, request),
  forgetThreadLockNote: async (
    request: ThreadLockNoteRequest,
  ): Promise<RecentThreadLockNotesResponse> =>
    await ipcRenderer.invoke(NAVIGATION_FORGET_THREAD_LOCK_NOTE_CHANNEL, request),
  setThreadToolIncidentNotice: async (
    request: SetThreadToolIncidentNoticeRequest,
  ): Promise<SetThreadToolIncidentNoticeResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_SET_THREAD_TOOL_INCIDENT_NOTICE_CHANNEL,
      request,
    ),
  listPendingThreadSpendAlerts: async (request: ListPendingThreadSpendAlertsRequest): Promise<ListPendingThreadSpendAlertsResponse> =>
    ipcRenderer.invoke(NAVIGATION_PENDING_THREAD_SPEND_ALERTS_CHANNEL, request),
  acknowledgeThreadSpendAlert: async (
    request: AcknowledgeThreadSpendAlertRequest,
  ): Promise<AcknowledgeThreadSpendAlertResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_ACKNOWLEDGE_THREAD_SPEND_ALERT_CHANNEL,
      request,
    ),
  continueThreadEnvironmentStartup: async (
    request: ContinueThreadEnvironmentStartupRequest,
  ): Promise<ContinueThreadEnvironmentStartupResponse> =>
    await ipcRenderer.invoke(NAVIGATION_CONTINUE_THREAD_ENVIRONMENT_STARTUP_CHANNEL, request),
  acknowledgeThreadEnvironmentFailure: async (
    request: AcknowledgeThreadEnvironmentFailureRequest,
  ): Promise<AcknowledgeThreadEnvironmentFailureResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_ACKNOWLEDGE_THREAD_ENVIRONMENT_FAILURE_CHANNEL,
      request,
    ),
  setThreadPin: async (
    request: SetThreadPinRequest,
  ): Promise<SetThreadPinResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_PIN_CHANNEL, request),
  undoThreadPlacement: async (request: UndoThreadPlacementRequest): Promise<UndoThreadPlacementResponse> =>
    await ipcRenderer.invoke(NAVIGATION_UNDO_THREAD_PLACEMENT_CHANNEL, request),
  setThreadSettled: async (
    request: SetThreadSettledRequest,
  ): Promise<SetThreadSettledResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_SETTLED_CHANNEL, request),
  settleDirectoryUnpinned: async (
    request: SettleDirectoryUnpinnedRequest,
  ): Promise<SettleDirectoryUnpinnedResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SETTLE_DIRECTORY_UNPINNED_CHANNEL, request),
  setThreadSnooze: async (
    request: SetThreadSnoozeRequest,
  ): Promise<SetThreadSnoozeResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_SNOOZE_CHANNEL, request),
  accessAgentMemory: async (request: AgentMemoryRequest): Promise<AgentMemoryResult> =>
    await ipcRenderer.invoke(AGENT_MEMORY_CHANNEL, request),
  setThreadAgent: async (
    request: SetThreadAgentRequest,
  ): Promise<SetThreadAgentResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_AGENT_CHANNEL, request),
  setThreadTokenMiser: async (
    request: SetThreadTokenMiserRequest,
  ): Promise<SetThreadTokenMiserResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_TOKEN_MISER_CHANNEL, request),
  setThreadMonitorJobSuggestions: async (
    request: SetThreadMonitorJobSuggestionsRequest,
  ): Promise<SetThreadMonitorJobSuggestionsResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_MONITOR_JOB_SUGGESTIONS_CHANNEL, request),
  setThreadJobMonitorCreation: async (
    request: SetThreadJobMonitorCreationRequest,
  ): Promise<SetThreadJobMonitorCreationResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_JOB_MONITOR_CREATION_CHANNEL, request),
  reorderThreadPins: async (
    request: ReorderThreadPinsRequest,
  ): Promise<ReorderThreadPinsResponse> =>
    await ipcRenderer.invoke(NAVIGATION_REORDER_THREAD_PINS_CHANNEL, request),
  hasRemoteThreadPin: async (request: HasRemoteThreadPinRequest): Promise<boolean> =>
    await ipcRenderer.invoke(NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL, request),
  addRemoteThreadPin: async (
    request: AddRemoteThreadPinRequest,
  ): Promise<AddRemoteThreadPinResponse> =>
    await ipcRenderer.invoke(NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL, request),
  removeRemoteThreadPin: async (
    request: RemoveRemoteThreadPinRequest,
  ): Promise<RemoveRemoteThreadPinResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_REMOVE_REMOTE_THREAD_PIN_CHANNEL,
      request,
    ),
  setRemoteThreadLocalPin: async (
    request: SetRemoteThreadLocalPinRequest,
  ): Promise<SetRemoteThreadLocalPinResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_SET_REMOTE_THREAD_LOCAL_PIN_CHANNEL,
      request,
    ),
  jumpSearchRemoteThreads: async (
    request: FederationJumpSearchRequest,
    onProgress?: (progress: FederationJumpSearchProgress) => void,
  ): Promise<FederationJumpSearchResponse> => {
    federationJumpSearchRequestSequence += 1;
    const requestId = federationJumpSearchRequestSequence;
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: {
        requestId: number;
        progress: FederationJumpSearchProgress;
      },
    ): void => {
      if (payload.requestId === requestId) {
        onProgress?.(payload.progress);
      }
    };
    ipcRenderer.on(FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL, listener);
    try {
      return await ipcRenderer.invoke(
        FEDERATION_JUMP_SEARCH_CHANNEL,
        requestId,
        request,
      );
    } finally {
      ipcRenderer.off(FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL, listener);
    }
  },
  setThreadParent: async (
    request: SetThreadParentRequest,
  ): Promise<SetThreadParentResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_THREAD_PARENT_CHANNEL, request),
  updateSubthreadOrder: async (
    request: UpdateSubthreadOrderRequest,
  ): Promise<UpdateSubthreadOrderResponse> =>
    await ipcRenderer.invoke(NAVIGATION_UPDATE_SUBTHREAD_ORDER_CHANNEL, request),
  setSubthreadsCollapsed: async (
    request: SetSubthreadsCollapsedRequest,
  ): Promise<SetSubthreadsCollapsedResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_SUBTHREADS_COLLAPSED_CHANNEL, request),
  setDirectoryPin: async (
    request: SetDirectoryPinRequest,
  ): Promise<SetDirectoryPinResponse> =>
    await ipcRenderer.invoke(NAVIGATION_SET_DIRECTORY_PIN_CHANNEL, request),
  reorderDirectoryPins: async (
    request: ReorderDirectoryPinsRequest,
  ): Promise<ReorderDirectoryPinsResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_REORDER_DIRECTORY_PINS_CHANNEL,
      request,
    ),
  setDirectoryThreadsCollapsed: async (
    request: SetDirectoryThreadsCollapsedRequest,
  ): Promise<SetDirectoryThreadsCollapsedResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_SET_DIRECTORY_THREADS_COLLAPSED_CHANNEL,
      request,
    ),
  setProjectForgeAutomation: async (
    request: SetProjectForgeAutomationRequest,
  ): Promise<SetProjectForgeAutomationResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_SET_PROJECT_FORGE_AUTOMATION_CHANNEL,
      request,
    ),
  listProjectHeldWakeups: async (
    request: ListProjectHeldWakeupsRequest,
  ): Promise<ListProjectHeldWakeupsResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_LIST_PROJECT_HELD_WAKEUPS_CHANNEL,
      request,
    ),
  resolveProjectHeldWakeups: async (
    request: ResolveProjectHeldWakeupsRequest,
  ): Promise<ResolveProjectHeldWakeupsResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_RESOLVE_PROJECT_HELD_WAKEUPS_CHANNEL,
      request,
    ),
  refreshThreadPullRequests: async (
    request: RefreshThreadPullRequestsRequest,
  ): Promise<RefreshThreadPullRequestsResponse> =>
    await invokeWithStartupProfileTiming(
      "refreshThreadPullRequests",
      NAVIGATION_REFRESH_THREAD_PRS_CHANNEL,
      request,
    ),
  refreshThreadGitWorkingState: async (
    request: RefreshThreadGitWorkingStateRequest,
  ): Promise<RefreshThreadGitWorkingStateResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL,
      request,
    ),
  setPullRequestPollingFocus: async (
    request: SetPullRequestPollingFocusRequest,
  ): Promise<void> =>
    await ipcRenderer.invoke(NAVIGATION_SET_PR_POLLING_FOCUS_CHANNEL, request),
  setTranscriptPullRequests: async (
    request: SetTranscriptPullRequestsRequest,
  ): Promise<TranscriptPullRequestStatuses> =>
    await ipcRenderer.invoke(TRANSCRIPT_SET_PULL_REQUESTS_CHANNEL, request),
  onTranscriptPullRequestStatuses: (
    callback: (statuses: TranscriptPullRequestStatuses) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      statuses: TranscriptPullRequestStatuses,
    ) => callback(statuses);
    ipcRenderer.on(TRANSCRIPT_PULL_REQUEST_STATUSES_CHANNEL, listener);
    return () => ipcRenderer.off(TRANSCRIPT_PULL_REQUEST_STATUSES_CHANNEL, listener);
  },
  setTranscriptForgeReferences: async (
    request: SetTranscriptForgeReferencesRequest,
  ): Promise<TranscriptForgeReferenceStatuses> =>
    await ipcRenderer.invoke(TRANSCRIPT_SET_FORGE_REFERENCES_CHANNEL, request),
  onTranscriptForgeReferenceStatuses: (
    callback: (statuses: TranscriptForgeReferenceStatuses) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      statuses: TranscriptForgeReferenceStatuses,
    ) => callback(statuses);
    ipcRenderer.on(TRANSCRIPT_FORGE_REFERENCE_STATUSES_CHANNEL, listener);
    return () => ipcRenderer.off(TRANSCRIPT_FORGE_REFERENCE_STATUSES_CHANNEL, listener);
  },
  getPullRequestPollingHealth: async (): Promise<PullRequestPollingHealthSnapshot> =>
    await ipcRenderer.invoke(GITHUB_PR_POLLING_HEALTH_READ_CHANNEL),
  onPullRequestPollingHealth: (
    callback: (snapshot: PullRequestPollingHealthSnapshot) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      snapshot: PullRequestPollingHealthSnapshot,
    ) => callback(snapshot);
    ipcRenderer.on(GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL, listener);
    return () => ipcRenderer.off(GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL, listener);
  },
  probePullRequestPollingAfterReconnect: async (): Promise<void> =>
    await ipcRenderer.invoke(
      NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL,
    ),
  detachThreadPullRequest: async (
    request: DetachThreadPullRequestRequest,
  ): Promise<DetachThreadPullRequestResponse> =>
    await ipcRenderer.invoke(NAVIGATION_DETACH_THREAD_PR_CHANNEL, request),
  readThreadPullRequestMerge: async (
    request: ThreadPullRequestMergeTarget,
  ): Promise<ReadThreadPullRequestMergeResponse> =>
    await ipcRenderer.invoke(THREAD_PULL_REQUEST_READ_MERGE_CHANNEL, request),
  mergeThreadPullRequest: async (
    request: MergeThreadPullRequestRequest,
  ): Promise<MergeThreadPullRequestResponse> =>
    await ipcRenderer.invoke(THREAD_PULL_REQUEST_MERGE_CHANNEL, request),
  refreshDirectoryGitStatuses: async (
    request: RefreshDirectoryGitStatusesRequest,
  ): Promise<RefreshDirectoryGitStatusesResponse> =>
    await invokeWithStartupProfileTiming(
      "refreshDirectoryGitStatuses",
      NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL,
      request,
    ),
  resolveEditCommitStates: async (
    request: ResolveEditCommitStatesRequest,
  ): Promise<ResolveEditCommitStatesResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL,
      request,
    ),
  listWorktreeOtherChanges: async (
    request: ListWorktreeOtherChangesRequest,
  ): Promise<ListWorktreeOtherChangesResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_LIST_WORKTREE_OTHER_CHANGES_CHANNEL,
      request,
    ),
  getWorktreeOtherChangeDiff: async (
    request: GetWorktreeOtherChangeDiffRequest,
  ): Promise<GetWorktreeOtherChangeDiffResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_GET_WORKTREE_OTHER_CHANGE_DIFF_CHANNEL,
      request,
    ),
  listWorktreeUnpublishedCommits: async (
    request: ListWorktreeUnpublishedCommitsRequest,
  ): Promise<ListWorktreeUnpublishedCommitsResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL,
      request,
    ),
  getWorktreeUnpublishedCommitDiff: async (
    request: GetWorktreeUnpublishedCommitDiffRequest,
  ): Promise<GetWorktreeUnpublishedCommitDiffResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL,
      request,
    ),
  readWorktreeImage: async (
    request: ReadWorktreeImageRequest,
  ): Promise<ReadWorktreeImageResponse> =>
    await ipcRenderer.invoke(NAVIGATION_READ_WORKTREE_IMAGE_CHANNEL, request),
  readWorktreeReflinkCapabilities: async (
    request: ReadWorktreeReflinkCapabilitiesRequest,
  ): Promise<ReadWorktreeReflinkCapabilitiesResponse> =>
    await ipcRenderer.invoke(WORKTREE_REFLINK_CAPABILITIES_CHANNEL, request),
  runWorktreeReflink: async (
    request: RunWorktreeReflinkRequest,
  ): Promise<RunWorktreeReflinkResponse> =>
    await ipcRenderer.invoke(WORKTREE_REFLINK_RUN_CHANNEL, request),
  readProjectForgeLinks: async (
    request: ReadProjectForgeLinksRequest,
  ): Promise<ReadProjectForgeLinksResponse> =>
    await ipcRenderer.invoke(PROJECT_FORGE_LINKS_READ_CHANNEL, request),
  switchThreadBranch: async (
    request: SwitchThreadBranchRequest,
  ): Promise<SwitchThreadBranchResponse> =>
    await ipcRenderer.invoke(THREAD_GIT_SWITCH_BRANCH_CHANNEL, request),
  readThreadCommitPushPlan: async (
    request: ReadThreadCommitPushPlanRequest,
  ): Promise<ReadThreadCommitPushPlanResponse> =>
    await ipcRenderer.invoke(THREAD_GIT_READ_COMMIT_PUSH_PLAN_CHANNEL, request),
  draftThreadCommitMessage: async (
    request: DraftThreadCommitMessageRequest,
  ): Promise<DraftThreadCommitMessageResponse> =>
    await ipcRenderer.invoke(THREAD_GIT_DRAFT_COMMIT_MESSAGE_CHANNEL, request),
  commitAndPushThread: async (
    request: CommitAndPushThreadRequest,
  ): Promise<CommitAndPushThreadResponse> =>
    await ipcRenderer.invoke(THREAD_GIT_COMMIT_AND_PUSH_CHANNEL, request),
  getGhStatus: async (request?: GetGhStatusRequest): Promise<GhStatus> =>
    await invokeWithStartupProfileTiming(
      "getGhStatus",
      NAVIGATION_GET_GH_STATUS_CHANNEL,
      request,
    ),
  getGlabStatus: async (request?: GetGlabStatusRequest): Promise<GlabStatus> =>
    await invokeWithStartupProfileTiming(
      "getGlabStatus",
      NAVIGATION_GET_GLAB_STATUS_CHANNEL,
      request,
    ),
  ensureDirectoryLaunchpad: async (
    request: EnsureDirectoryLaunchpadRequest,
  ): Promise<EnsureDirectoryLaunchpadResponse> =>
    await ipcRenderer.invoke(NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL, request),
  updateDirectoryLaunchpad: async (
    request: UpdateDirectoryLaunchpadRequest,
  ): Promise<UpdateDirectoryLaunchpadResponse> =>
    await ipcRenderer.invoke(NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL, request),
  setEligibleThreadsPrAutoDispatch: async (
    request: SetEligibleThreadsPrAutoDispatchRequest,
  ): Promise<SetEligibleThreadsPrAutoDispatchResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL,
      request,
    ),
  resetDirectoryLaunchpad: async (
    request: ResetDirectoryLaunchpadRequest,
  ): Promise<ResetDirectoryLaunchpadResponse> =>
    await ipcRenderer.invoke(NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL, request),
  saveComposerDraft: async (
    request: SaveComposerDraftRequest,
  ): Promise<SaveComposerDraftResponse> =>
    await ipcRenderer.invoke(COMPOSER_DRAFT_SAVE_CHANNEL, request),
  recordComposerDraftHistory: async (
    request: RecordComposerDraftHistoryRequest,
  ): Promise<RecordComposerDraftHistoryResponse> =>
    await ipcRenderer.invoke(COMPOSER_DRAFT_RECORD_HISTORY_CHANNEL, request),
  clearComposerDraft: async (
    request: ClearComposerDraftRequest,
  ): Promise<ClearComposerDraftResponse> =>
    await ipcRenderer.invoke(COMPOSER_DRAFT_CLEAR_CHANNEL, request),
  listComposerDraftRecoveryCandidates: async (
    request: ListComposerDraftRecoveryCandidatesRequest,
  ): Promise<ListComposerDraftRecoveryCandidatesResponse> =>
    await ipcRenderer.invoke(COMPOSER_DRAFT_LIST_CANDIDATES_CHANNEL, request),
  listComposerDraftLatest: async (request?: ListComposerDraftLatestRequest): Promise<ListComposerDraftLatestResponse> =>
    await ipcRenderer.invoke(COMPOSER_DRAFT_LIST_LATEST_CHANNEL, request),
  listSentComposerDrafts: async (request?: ListSentComposerDraftsRequest): Promise<ListSentComposerDraftsResponse> =>
    await ipcRenderer.invoke(COMPOSER_DRAFT_LIST_SENT_CHANNEL, request),
  pickDirectoryFromDisk: async (): Promise<PickDirectoryFromDiskResponse> =>
    await ipcRenderer.invoke(NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL),
  pickFileFromDisk: async (): Promise<PickFileFromDiskResponse> =>
    await ipcRenderer.invoke(NAVIGATION_PICK_FILE_FROM_DISK_CHANNEL),
  pickReferenceFromDisk: async (): Promise<PickReferenceFromDiskResponse> =>
    await ipcRenderer.invoke(NAVIGATION_PICK_REFERENCE_FROM_DISK_CHANNEL),
  inspectPdfReferencePaths: async (
    request: InspectPdfReferencePathsRequest,
  ): Promise<InspectPdfReferencePathsResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_INSPECT_PDF_REFERENCE_PATHS_CHANNEL,
      request,
    ),
  renderComposerPdfPreview: async (
    request: RenderComposerPdfPreviewRequest,
  ): Promise<RenderComposerPdfPreviewResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL,
      request,
    ),
  readTranscriptAudio: async (request: ReadTranscriptAudioRequest): Promise<string> =>
    await ipcRenderer.invoke(NAVIGATION_READ_TRANSCRIPT_AUDIO_CHANNEL, request),
  renderTranscriptPdfCover: async (
    request: RenderTranscriptPdfCoverRequest,
  ): Promise<RenderTranscriptPdfCoverResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_RENDER_TRANSCRIPT_PDF_COVER_CHANNEL,
      request,
    ),
  openTranscriptPdf: async (
    request: OpenTranscriptPdfRequest,
  ): Promise<OpenTranscriptPdfResponse> =>
    await ipcRenderer.invoke(NAVIGATION_OPEN_TRANSCRIPT_PDF_CHANNEL, request),
  readTranscriptPdf: async (
    request: ReadTranscriptPdfRequest,
  ): Promise<ReadTranscriptPdfResponse> =>
    await ipcRenderer.invoke(NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL, request),
  listRecentFileReferences: async (
    request: ListRecentFileReferencesRequest = {},
  ): Promise<ListRecentFileReferencesResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_LIST_RECENT_FILE_REFERENCES_CHANNEL,
      request,
    ),
  recordRecentFileReferences: async (
    request: RecordRecentFileReferencesRequest,
  ): Promise<void> =>
    await ipcRenderer.invoke(
      NAVIGATION_RECORD_RECENT_FILE_REFERENCES_CHANNEL,
      request,
    ),
  listModelSettingsRecents: async (
    request: ListModelSettingsRecentsRequest,
  ): Promise<ListModelSettingsRecentsResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_LIST_MODEL_SETTINGS_RECENTS_CHANNEL,
      request,
    ),
  manageAgentPresets: (request: ManageAgentPresetsRequest): Promise<AgentPreset[]> =>
    ipcRenderer.invoke(AGENT_PRESETS_CHANNEL, request),
  recordModelSettingsRecent: async (
    request: RecordModelSettingsRecentRequest,
  ): Promise<void> =>
    await ipcRenderer.invoke(
      NAVIGATION_RECORD_MODEL_SETTINGS_RECENT_CHANNEL,
      request,
    ),
  /**
   * Resolve the on-disk path of a dropped/pasted File object. Electron
   * removed the legacy `File.path` augmentation; `webUtils.getPathForFile`
   * is its sandbox-safe replacement. Returns "" for synthetic Files that
   * have no backing path.
   */
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  registerDirectoryFromDisk: async (
    request: RegisterDirectoryFromDiskRequest,
  ): Promise<RegisterDirectoryFromDiskResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL,
      request,
    ),
  onNavigationMentionSourcesChanged: (
    callback: () => void,
  ): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on(NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(
        NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
        listener,
      );
    };
  },
  attachDirectoryToThread: async (
    request: AttachDirectoryToThreadRequest,
  ): Promise<AttachDirectoryToThreadResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL,
      request,
    ),
  detachDirectoryFromThread: async (
    request: DetachDirectoryFromThreadRequest,
  ): Promise<DetachDirectoryFromThreadResponse> =>
    await ipcRenderer.invoke(
      NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL,
      request,
    ),
  reportRendererError: async (report: RendererErrorReport): Promise<void> => {
    await ipcRenderer.invoke(RENDERER_ERROR_REPORT_CHANNEL, report);
  },
  normalizeImageForUpload: async (
    request: ImageUploadFallbackRequest,
  ): Promise<ImageUploadFallbackResponse> =>
    await ipcRenderer.invoke(IMAGE_UPLOAD_FALLBACK_CHANNEL, request),
  recordImageUploadNormalization: async (
    request: ImageUploadNormalizationLogRequest,
  ): Promise<void> => {
    await ipcRenderer.invoke(IMAGE_UPLOAD_NORMALIZATION_LOG_CHANNEL, request);
  },
  logRendererDiagnostic: async (
    request: RendererDiagnosticLogRequest,
  ): Promise<void> => {
    recordPreloadLog(request.level, request.message, request.details);
  },
  recordStartupProfileEvent: (
    type: string,
    detail?: Record<string, unknown>,
  ): void => {
    recordStartupProfileRendererEvent(type, detail);
  },
  onWindowFocus: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on(WINDOW_FOCUS_SYNC_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_FOCUS_SYNC_CHANNEL, listener);
    };
  },
  onWindowFullscreen: (
    callback: (isFullScreen: boolean) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload?: { isFullScreen?: unknown },
    ) => callback(Boolean(payload?.isFullScreen));
    ipcRenderer.on(WINDOW_FULLSCREEN_SYNC_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_FULLSCREEN_SYNC_CHANNEL, listener);
    };
  },
  // Linux paints its own caption buttons: a frameless window there has no
  // stoplights and no Window Controls Overlay to hand them to. Invoke, not
  // send, so a control that never reached a handler rejects rather than
  // looking like it worked. It resolves with nothing — the glyph redraws from
  // the frame-state pushes below, not from this call.
  runWindowControl: (action: WindowControlAction): Promise<void> =>
    ipcRenderer.invoke(WINDOW_CONTROL_CHANNEL, action) as Promise<void>,
  onWindowFrameState: (
    callback: (maximized: boolean) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload?: { maximized?: unknown },
    ) => callback(Boolean(payload?.maximized));
    ipcRenderer.on(WINDOW_FRAME_SYNC_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_FRAME_SYNC_CHANNEL, listener);
    };
  },
  onOpenSettingsRequested: (
    callback: (section?: string, subsection?: string) => void,
  ): (() => void) => {
    // Main → renderer push from the PwrAgent → Settings… menu item.
    // App.tsx subscribes and switches `mainView` to "settings".
    const listener = (
      _event: Electron.IpcRendererEvent,
      section?: unknown,
      subsection?: unknown,
    ) =>
      callback(
        typeof section === "string" ? section : undefined,
        typeof subsection === "string" ? subsection : undefined,
      );
    ipcRenderer.on(WINDOW_OPEN_SETTINGS_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_OPEN_SETTINGS_CHANNEL, listener);
    };
  },
  onUndoThreadActionRequested: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on(WINDOW_UNDO_THREAD_ACTION_CHANNEL, listener);
    return () => { ipcRenderer.off(WINDOW_UNDO_THREAD_ACTION_CHANNEL, listener); };
  },
  onOpenMainViewRequested: (
    callback: (view: WindowOpenMainViewRequest) => void,
  ): (() => void) => {
    // Main → renderer push from View → Search Threads / View → Automations.
    const listener = (_event: Electron.IpcRendererEvent, view: unknown) => {
      if (view === "automations" || view === "search") {
        callback(view);
      }
    };
    ipcRenderer.on(WINDOW_OPEN_MAIN_VIEW_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_OPEN_MAIN_VIEW_CHANNEL, listener);
    };
  },
  onOpenNewThreadRequested: (callback: () => void): (() => void) => {
    // Main → renderer push from File → New Thread / CmdOrCtrl+N.
    const listener = () => callback();
    ipcRenderer.on(WINDOW_OPEN_NEW_THREAD_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_OPEN_NEW_THREAD_CHANNEL, listener);
    };
  },
  onShowThreadRequested: (
    callback: (request: WindowShowThreadRequest) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      request: WindowShowThreadRequest,
    ) => callback(request);
    ipcRenderer.on(WINDOW_SHOW_THREAD_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_SHOW_THREAD_CHANNEL, listener);
    };
  },
  onShowQuitBlockersRequested: (
    callback: (snapshot: QuitBlockerQueueSnapshot) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      snapshot: QuitBlockerQueueSnapshot,
    ) => callback(snapshot);
    ipcRenderer.on(WINDOW_SHOW_QUIT_BLOCKERS_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_SHOW_QUIT_BLOCKERS_CHANNEL, listener);
    };
  },
  onReplayOnboardingRequested: (callback: () => void): (() => void) => {
    // Main → renderer push from Help → Replay Onboarding…
    const listener = () => callback();
    ipcRenderer.on(WINDOW_REPLAY_ONBOARDING_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_REPLAY_ONBOARDING_CHANNEL, listener);
    };
  },
  onCopyLocalDiagnosticsInfoRequested: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on(WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL, listener);
    };
  },
  getWindowPointerSnapshot: async (): Promise<WindowPointerSnapshot> =>
    await ipcRenderer.invoke(WINDOW_POINTER_SNAPSHOT_CHANNEL),
  onAgentEvent: subscribeToAgentEvent,
  onAgentEventFrame: subscribeToAgentEventFrames(subscribeToAgentEvent),
  onPrAutoDispatchBudgetChanged: (
    callback: (status: PrAutoDispatchBudgetStatus) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      status: PrAutoDispatchBudgetStatus,
    ) => callback(status);
    ipcRenderer.on(PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  onCodexRestartStatusChanged: (
    callback: (status: CodexAppServerRestartStatus) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      status: CodexAppServerRestartStatus,
    ) => callback(status);
    ipcRenderer.on(CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  onRestartGateStatusChanged: (
    callback: (status: RestartGateStatus) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      status: RestartGateStatus,
    ) => callback(status);
    ipcRenderer.on(RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  onThreadMaintenanceRunChanged: (
    callback: (run: ThreadMaintenanceRun) => void,
  ): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, run: ThreadMaintenanceRun) => callback(run);
    ipcRenderer.on(THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  onThreadMaintenanceScanProgress: (
    callback: (progress: ThreadMaintenanceScanProgress) => void,
  ): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: ThreadMaintenanceScanProgress) => callback(progress);
    ipcRenderer.on(THREAD_MAINTENANCE_SCAN_PROGRESS_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(THREAD_MAINTENANCE_SCAN_PROGRESS_EVENT_CHANNEL, listener);
    };
  },
  onOpenThreadMaintenanceRequested: (
    callback: (request: { projectKey?: string }) => void,
  ): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, request: unknown) => {
      const projectKey = request && typeof request === "object"
        && typeof (request as { projectKey?: unknown }).projectKey === "string"
        ? (request as { projectKey: string }).projectKey
        : undefined;
      callback(projectKey ? { projectKey } : {});
    };
    ipcRenderer.on(WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL, listener);
    return () => {
      ipcRenderer.off(WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL, listener);
    };
  },
  onThreadArchiveSweepStatusChanged: (
    callback: (status: DesktopThreadArchiveSweepStatus) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      status: DesktopThreadArchiveSweepStatus,
    ) => callback(status);
    ipcRenderer.on(THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  onGithubPrSamlEnforcement: (
    callback: (event: GithubPrSamlEnforcementEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: GithubPrSamlEnforcementEvent,
    ) => callback(payload);
    ipcRenderer.on(GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL, listener);
    };
  },
  onManagedRuntimeProgress: (
    callback: (event: ManagedRuntimeProgress) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ManagedRuntimeProgress,
    ) => callback(payload);
    ipcRenderer.on(MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL, listener);
    };
  },
  readManagedRuntimeProgress: async (): Promise<ManagedRuntimeProgress[]> =>
    await ipcRenderer.invoke(MANAGED_RUNTIME_PROGRESS_READ_CHANNEL),
  readCodexUserUpdate: async (): Promise<CodexUserUpdateState> =>
    await ipcRenderer.invoke(CODEX_USER_UPDATE_READ_CHANNEL),
  startCodexUserUpdate: async (offerId?: string): Promise<CodexUserUpdateState> =>
    await ipcRenderer.invoke(CODEX_USER_UPDATE_START_CHANNEL, offerId),
  onCodexUserUpdate: (
    callback: (state: CodexUserUpdateState) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: CodexUserUpdateState,
    ) => callback(payload);
    ipcRenderer.on(CODEX_USER_UPDATE_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(CODEX_USER_UPDATE_EVENT_CHANNEL, listener);
    };
  },
  onGithubPrAuthenticationFailure: (
    callback: (event: GithubPrAuthenticationFailureEvent) => void,
  ): (() => void) => {
    return subscribeGithubPrAuthenticationFailure(ipcRenderer, callback);
  },
  onBundledGitLfsAdvisory: (
    callback: (event: BundledGitLfsAdvisoryEvent) => void,
  ): (() => void) => {
    return subscribeBundledGitLfsAdvisory(ipcRenderer, callback);
  },
  onAppearanceChanged: (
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
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: {
        theme: DesktopAppearanceTheme;
        darkTheme: DesktopDarkTheme;
        lightTheme: DesktopLightTheme;
        density: DesktopAppearanceDensity;
        sidebarTextSize: DesktopTextSize;
        transcriptTextSize: DesktopTextSize;
        calmMotion: boolean;
        fonts?: unknown;
      },
    ) => callback({
      ...payload,
      // The family reaches a CSS custom property, so it passes the shared
      // gate here too, not only where main read it.
      fonts: normalizeDesktopAppearanceFonts(payload.fonts),
    });
    ipcRenderer.on(APPEARANCE_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(APPEARANCE_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  onSettingsRuntimeChanged: (
    callback: (event?: DesktopSettingsRuntimeChangedEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload?: DesktopSettingsRuntimeChangedEvent,
    ) => callback(payload);
    ipcRenderer.on(SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  onCodexEnvironmentSetupProgress: (
    callback: (event: CodexEnvironmentSetupProgressEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: CodexEnvironmentSetupProgressEvent,
    ) => callback(payload);
    ipcRenderer.on(CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL, listener);
    return () => {
      ipcRenderer.off(CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL, listener);
    };
  },
  getMessagingPlatformStatuses: async (
    request?: GetMessagingPlatformStatusesRequest,
  ): Promise<MessagingPlatformStatus[]> =>
    await invokeWithStartupProfileTiming(
      "getMessagingPlatformStatuses",
      MESSAGING_GET_PLATFORM_STATUSES_CHANNEL,
      request,
    ),
  setMessagingEnabled: async (
    request: SetMessagingEnabledRequest,
  ): Promise<SetMessagingEnabledResponse> =>
    await ipcRenderer.invoke(MESSAGING_SET_ENABLED_CHANNEL, request),
  unbindMessagingThread: async (
    request: UnbindMessagingThreadRequest,
  ): Promise<UnbindMessagingThreadResponse> =>
    await ipcRenderer.invoke(MESSAGING_UNBIND_THREAD_CHANNEL, request),
  resetMessagingToolUpdateBindings: async (
    request: ResetMessagingToolUpdateBindingsRequest,
  ): Promise<ResetMessagingToolUpdateBindingsResponse> =>
    await ipcRenderer.invoke(
      MESSAGING_RESET_TOOL_UPDATE_BINDINGS_CHANNEL,
      request,
    ),
  listMessagingRoutes: async (): Promise<ListMessagingRoutesResponse> =>
    await ipcRenderer.invoke(MESSAGING_LIST_ROUTES_CHANNEL),
  setMessagingDefaultAgent: async (
    request: SetMessagingDefaultAgentRequest,
  ): Promise<SetMessagingDefaultAgentResponse> =>
    await ipcRenderer.invoke(MESSAGING_SET_DEFAULT_AGENT_CHANNEL, request),
  clearMessagingDefaultAgent: async (
    request: ClearMessagingDefaultAgentRequest,
  ): Promise<ClearMessagingDefaultAgentResponse> =>
    await ipcRenderer.invoke(MESSAGING_CLEAR_DEFAULT_AGENT_CHANNEL, request),
  listMessagingActivity: async (
    request?: ListMessagingActivityRequest,
  ): Promise<ListMessagingActivityResponse> =>
    await ipcRenderer.invoke(MESSAGING_LIST_ACTIVITY_CHANNEL, request),
  readRbacPolicy: async (): Promise<ReadRbacPolicyResponse> =>
    await ipcRenderer.invoke(MESSAGING_RBAC_READ_POLICY_CHANNEL),
  readRbacKnownSubjects: async (): Promise<ReadRbacKnownSubjectsResponse> =>
    await ipcRenderer.invoke(MESSAGING_RBAC_READ_SUBJECTS_CHANNEL),
  writeRbacRole: async (
    request: WriteRbacRoleRequest,
  ): Promise<WriteRbacRoleResponse> =>
    await ipcRenderer.invoke(MESSAGING_RBAC_WRITE_ROLE_CHANNEL, request),
  deleteRbacRole: async (
    request: DeleteRbacRoleRequest,
  ): Promise<DeleteRbacRoleResponse> =>
    await ipcRenderer.invoke(MESSAGING_RBAC_DELETE_ROLE_CHANNEL, request),
  writeRbacAttachment: async (
    request: WriteRbacAttachmentRequest,
  ): Promise<WriteRbacAttachmentResponse> =>
    await ipcRenderer.invoke(MESSAGING_RBAC_WRITE_ATTACHMENT_CHANNEL, request),
  deleteRbacAttachment: async (
    request: DeleteRbacAttachmentRequest,
  ): Promise<DeleteRbacAttachmentResponse> =>
    await ipcRenderer.invoke(MESSAGING_RBAC_DELETE_ATTACHMENT_CHANNEL, request),
  setRbacEnforced: async (
    request: SetRbacEnforcedRequest,
  ): Promise<SetRbacEnforcedResponse> =>
    await ipcRenderer.invoke(MESSAGING_RBAC_SET_ENFORCED_CHANNEL, request),
  getMessagingActivitySummary:
    async (): Promise<GetMessagingActivitySummaryResponse> =>
      await ipcRenderer.invoke(MESSAGING_GET_ACTIVITY_SUMMARY_CHANNEL),
  listTelegramConnections: async (): Promise<TelegramConnectionStatus[]> =>
    await ipcRenderer.invoke(MESSAGING_LIST_TELEGRAM_CONNECTIONS_CHANNEL),
  saveTelegramConnection: async (request: SaveTelegramConnectionRequest): Promise<TelegramConnectionStatus[]> =>
    await ipcRenderer.invoke(MESSAGING_SAVE_TELEGRAM_CONNECTION_CHANNEL, request),
  generateMessagingPairingToken: async (
    request: GenerateMessagingPairingTokenRequest,
  ): Promise<GenerateMessagingPairingTokenResponse> =>
    await ipcRenderer.invoke(MESSAGING_GENERATE_PAIRING_TOKEN_CHANNEL, request),
  listMessagingPairingRequests: async (
    request?: ListMessagingPairingRequestsRequest,
  ): Promise<ListMessagingPairingRequestsResponse> =>
    await ipcRenderer.invoke(MESSAGING_LIST_PAIRING_REQUESTS_CHANNEL, request),
  approveMessagingPairing: async (
    request: ApproveMessagingPairingRequest,
  ): Promise<ApproveMessagingPairingResponse> =>
    await ipcRenderer.invoke(MESSAGING_APPROVE_PAIRING_CHANNEL, request),
  rejectMessagingPairing: async (
    request: RejectMessagingPairingRequest,
  ): Promise<RejectMessagingPairingResponse> =>
    await ipcRenderer.invoke(MESSAGING_REJECT_PAIRING_CHANNEL, request),
  readTelegramPairingGrants: async (connectionId?: string): Promise<DesktopTelegramPairingGrants | undefined> =>
    await ipcRenderer.invoke(MESSAGING_READ_TELEGRAM_PAIRING_GRANTS_CHANNEL, connectionId),
  revokeTelegramPairingGrant: async (request: RevokeTelegramPairingGrantRequest): Promise<void> =>
    await ipcRenderer.invoke(MESSAGING_REVOKE_TELEGRAM_PAIRING_GRANT_CHANNEL, request),
  openMessagingActivityWindow: async (): Promise<void> => {
    await ipcRenderer.invoke(MESSAGING_OPEN_ACTIVITY_WINDOW_CHANNEL);
  },
  shutdownMessagingRuntime: async (): Promise<void> => {
    await ipcRenderer.invoke(MESSAGING_SHUTDOWN_RUNTIME_CHANNEL);
  },
  onMessagingPlatformStatusEvent: (
    callback: (event: MessagingPlatformStatusEvent) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: MessagingPlatformStatusEvent,
    ) => callback(payload);
    ipcRenderer.on(MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL, listener);
    };
  },
  onMessagingBindingsChanged: (
    callback: (event: { at: number }) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { at: number },
    ) => callback(payload);
    ipcRenderer.on(MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  onMessagingPairingChanged: (
    callback: (event: { at: number; entry: MessagingPairingEntry }) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { at: number; entry: MessagingPairingEntry },
    ) => callback(payload);
    ipcRenderer.on(MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL, listener);
    };
  },
  startInboundPreview: async (
    request: StartInboundPreviewRequest,
  ): Promise<StartInboundPreviewResponse> =>
    await ipcRenderer.invoke(MESSAGING_START_INBOUND_PREVIEW_CHANNEL, request),
  stopInboundPreview: async (request: StopInboundPreviewRequest): Promise<void> => {
    await ipcRenderer.invoke(MESSAGING_STOP_INBOUND_PREVIEW_CHANNEL, request);
  },
  listInboundTopics: async (
    request: ListInboundTopicsRequest,
  ): Promise<ListInboundTopicsResponse> =>
    await ipcRenderer.invoke(MESSAGING_LIST_INBOUND_TOPICS_CHANNEL, request),
  listTelegramConnectionConversations: async (
    request: ListTelegramConnectionConversationsRequest,
  ): Promise<ListTelegramConnectionConversationsResponse> =>
    await ipcRenderer.invoke(MESSAGING_LIST_TELEGRAM_CONNECTION_CONVERSATIONS_CHANNEL, request),
  onInboundPreviewMessage: (
    callback: (message: InboundPreviewMessage) => void,
  ): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: InboundPreviewMessage,
    ) => callback(payload);
    ipcRenderer.on(MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.off(MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL, listener);
    };
  },
  // Windows custom title-bar menu bar (see shared/app-menu.ts). The renderer
  // reads the top-level model once on mount and pops the live native submenu on
  // click / Alt-mnemonic. No-op surface on macOS/Linux (the bar isn't mounted).
  getAppMenuModel: async (): Promise<AppMenuTopLevel[]> =>
    await invokeWithStartupProfileTiming(
      "getAppMenuModel",
      APP_MENU_MODEL_CHANNEL,
    ),
  popupAppMenu: (request: AppMenuPopupRequest): void => {
    ipcRenderer.send(APP_MENU_POPUP_CHANNEL, request);
  },
  platform: process.platform,
  systemVersion:
    typeof process.getSystemVersion === "function"
      ? process.getSystemVersion()
      : undefined,
  versions: {
    chrome: process.versions.chrome,
    electron: process.versions.electron,
    node: process.versions.node
  }
});

// Decode the appearance hint passed from main via
// `webPreferences.additionalArguments`. The inline bootstrap script in
// index.html reads `window.__pwragentAppearance` synchronously, before
// any React code runs, to set data-theme / data-density on `<html>` —
// this is what prevents flash-of-wrong-theme on launch. The TOML
// (read by `readBootstrapAppearance` in main) is source of truth; the
// renderer's writeSettingsConfig IPC keeps it in sync.
const APPEARANCE_ARG_PREFIX = "--pwragent-appearance=";
function readBootstrapAppearance(): {
  theme: "system" | "dark" | "light";
  darkTheme: DesktopDarkTheme;
  lightTheme: DesktopLightTheme;
  density: DesktopAppearanceDensity;
  sidebarTextSize: DesktopTextSize;
  transcriptTextSize: DesktopTextSize;
  calmMotion: boolean;
  fonts: DesktopAppearanceFonts;
} {
  for (const arg of process.argv) {
    if (!arg.startsWith(APPEARANCE_ARG_PREFIX)) continue;
    try {
      const raw = JSON.parse(arg.slice(APPEARANCE_ARG_PREFIX.length));
      const theme =
        raw && (raw.theme === "system" || raw.theme === "dark" || raw.theme === "light")
          ? raw.theme
          : "system";
      const darkTheme =
        raw && typeof raw.darkTheme === "string"
          && isDesktopDarkTheme(raw.darkTheme)
          ? raw.darkTheme
          : DESKTOP_DARK_THEME_DEFAULT;
      const lightTheme =
        raw && typeof raw.lightTheme === "string"
          && isDesktopLightTheme(raw.lightTheme)
          ? raw.lightTheme
          : DESKTOP_LIGHT_THEME_DEFAULT;
      // Shared guards, not hand-copied literal lists: a density or notch
      // added to the shared lists must not silently coerce to the default
      // on first paint only (the flash this bootstrap exists to prevent).
      const density =
        raw && typeof raw.density === "string"
          && isDesktopAppearanceDensity(raw.density)
          ? raw.density
          : "mission-control";
      const sidebarTextSize =
        raw && typeof raw.sidebarTextSize === "string"
          && isDesktopTextSize(raw.sidebarTextSize)
          ? raw.sidebarTextSize
          : DESKTOP_TEXT_SIZE_DEFAULT;
      const transcriptTextSize =
        raw && typeof raw.transcriptTextSize === "string"
          && isDesktopTextSize(raw.transcriptTextSize)
          ? raw.transcriptTextSize
          : DESKTOP_TEXT_SIZE_DEFAULT;
      const calmMotion = raw?.calmMotion === true;
      return {
        theme,
        darkTheme,
        lightTheme,
        density,
        sidebarTextSize,
        transcriptTextSize,
        calmMotion,
        // The inline script quotes each family straight into CSS; the
        // shared gate is what makes that safe.
        fonts: normalizeDesktopAppearanceFonts(raw?.fonts),
      };
    } catch {
      break;
    }
  }
  return {
    theme: "system",
    darkTheme: DESKTOP_DARK_THEME_DEFAULT,
    lightTheme: DESKTOP_LIGHT_THEME_DEFAULT,
    density: "mission-control",
    sidebarTextSize: DESKTOP_TEXT_SIZE_DEFAULT,
    transcriptTextSize: DESKTOP_TEXT_SIZE_DEFAULT,
    calmMotion: false,
    fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT },
  };
}
const bootstrapAppearance = readBootstrapAppearance();

// Decode the navigation preference hint passed from main via
// `webPreferences.additionalArguments`. React reads this during the
// initial useState call so the thread lens is correct before first paint.
const NAVIGATION_ARG_PREFIX = "--pwragent-navigation-preferences=";
function readBootstrapNavigationPreferences(): {
  browseMode: NavigationBrowseMode;
  resumeState?: NavigationResumeState;
  pinnedGroupCollapsed: boolean;
  pinnedThreadsOnTop: boolean;
} {
  for (const arg of process.argv) {
    if (!arg.startsWith(NAVIGATION_ARG_PREFIX)) continue;
    try {
      const raw = JSON.parse(arg.slice(NAVIGATION_ARG_PREFIX.length));
      // Shared allowlist, not a hand-copied one: this decoder used to list
      // only inbox/recents/directories, so an operator whose saved lens was
      // Attention got Inbox at first paint and then a visible jump — the
      // exact flicker this bootstrap hint exists to prevent.
      return {
        browseMode: normalizeNavigationBrowseMode(raw?.browseMode),
        resumeState: normalizeNavigationResumeState(raw?.resumeState),
        pinnedGroupCollapsed: raw?.pinnedGroupCollapsed === true,
        pinnedThreadsOnTop: raw?.pinnedThreadsOnTop !== false,
      };
    } catch {
      break;
    }
  }
  return { browseMode: DEFAULT_NAVIGATION_BROWSE_MODE, pinnedGroupCollapsed: false, pinnedThreadsOnTop: true };
}
const bootstrapNavigationPreferences = readBootstrapNavigationPreferences();

// Layout preferences, decoded here for the same reason the lens above is:
// the sandboxed preload cannot import the main-process module that encodes
// them, so the shape is agreed by the argv contract rather than by a shared
// import. `layout-prefs-bootstrap.test.ts` pins that contract.
//
// The defaults come from the shared constant the main-process bootstrap
// and the settings service also read: a decoder that fell back to a
// different rail state than the one main would have sent would paint the
// flicker this hint exists to remove.
const LAYOUT_ARG_PREFIX = "--pwragent-layout-preferences=";
function readBootstrapLayoutPreferences(): {
  contextRailPinned: boolean;
  sidebarHidden: boolean;
  projectIndexHidden: boolean;
  projectIndexWidth: number | null;
} {
  const defaults = DESKTOP_UI_LAYOUT_DEFAULTS;
  for (const arg of process.argv) {
    if (!arg.startsWith(LAYOUT_ARG_PREFIX)) continue;
    try {
      const raw = JSON.parse(arg.slice(LAYOUT_ARG_PREFIX.length)) as
        | {
          contextRailPinned?: unknown;
          sidebarHidden?: unknown;
          projectIndexHidden?: unknown;
          projectIndexWidth?: unknown;
        }
        | null;
      return {
        contextRailPinned: typeof raw?.contextRailPinned === "boolean"
          ? raw.contextRailPinned
          : defaults.contextRailPinned,
        sidebarHidden: typeof raw?.sidebarHidden === "boolean"
          ? raw.sidebarHidden
          : defaults.sidebarHidden,
        projectIndexHidden: typeof raw?.projectIndexHidden === "boolean"
          ? raw.projectIndexHidden
          : defaults.projectIndexHidden,
        projectIndexWidth: typeof raw?.projectIndexWidth === "number"
          && Number.isFinite(raw.projectIndexWidth)
          && raw.projectIndexWidth > 0
          ? Math.round(raw.projectIndexWidth)
          : defaults.projectIndexWidth,
      };
    } catch {
      break;
    }
  }
  return defaults;
}
const bootstrapLayoutPreferences = readBootstrapLayoutPreferences();
const bootstrapFederationTarget = readFederationWindowTargetFromArgv(
  process.argv,
);
const bootstrapFederationLabel = readFederationWindowLabelFromArgv(
  process.argv,
);
const bootstrapAllMachinesWindow = readAllMachinesWindowFromArgv(
  process.argv,
);

// Decode the OS home directory passed from main via
// `webPreferences.additionalArguments`. The sandboxed preload can't call
// `os.homedir()` itself, so main resolves it and forwards it here. The
// renderer reads `window.__pwragentHomeDir` to collapse long absolute
// paths to `~` for display (see renderer `lib/tildify-path`).
const HOME_DIR_ARG_PREFIX = "--pwragent-home-dir=";
function readBootstrapHomeDir(): string {
  for (const arg of process.argv) {
    if (!arg.startsWith(HOME_DIR_ARG_PREFIX)) continue;
    try {
      const raw = JSON.parse(arg.slice(HOME_DIR_ARG_PREFIX.length));
      return typeof raw === "string" ? raw : "";
    } catch {
      break;
    }
  }
  return "";
}
const bootstrapHomeDir = readBootstrapHomeDir();

// Decode the active main-process log file path passed from main via
// `webPreferences.additionalArguments` (Logs window only). The renderer uses
// `window.__pwragentLogFilePath` as a fallback so the path + reveal button stay
// available even when the live log-snapshot IPC read fails.
const LOG_FILE_PATH_ARG_PREFIX = "--pwragent-log-file-path=";
function readBootstrapLogFilePath(): string {
  for (const arg of process.argv) {
    if (!arg.startsWith(LOG_FILE_PATH_ARG_PREFIX)) continue;
    try {
      const raw = JSON.parse(arg.slice(LOG_FILE_PATH_ARG_PREFIX.length));
      return typeof raw === "string" ? raw : "";
    } catch {
      break;
    }
  }
  return "";
}
const bootstrapLogFilePath = readBootstrapLogFilePath();

if (process.contextIsolated) {
  contextBridge.exposeInMainWorld("__pwragentMetrics", {
    subscribe: (receive: (active: boolean) => void) => {
      let changed = false;
      const listener = (_event: unknown, active: boolean) => {
        changed = true;
        receive(active);
      };
      ipcRenderer.on("observability:active", listener);
      void ipcRenderer.invoke("observability:batch").then(active => {
        if (!changed) receive(active === true);
      }).catch(() => {});
      return () => {
        changed = true;
        ipcRenderer.removeListener("observability:active", listener);
      };
    },
    send: (batch: unknown) => ipcRenderer.invoke("observability:batch", batch),
  });
  contextBridge.exposeInMainWorld("pwragent", desktopApi);
  contextBridge.exposeInMainWorld("__pwragentAppearance", bootstrapAppearance);
  // Surface the OS platform synchronously so the index.html bootstrap can set
  // `<html data-platform>` before first paint. This drives platform-specific
  // window chrome in app.css (e.g. zeroing the macOS stoplight reservation on
  // Windows, where the caption buttons live in the Window Controls Overlay).
  contextBridge.exposeInMainWorld("__pwragentPlatform", process.platform);
  contextBridge.exposeInMainWorld(
    "__pwragentNavigationPreferences",
    bootstrapNavigationPreferences,
  );
  contextBridge.exposeInMainWorld(
    "__pwragentLayoutPreferences",
    bootstrapLayoutPreferences,
  );
  contextBridge.exposeInMainWorld("__pwragentHomeDir", bootstrapHomeDir);
  contextBridge.exposeInMainWorld(
    "__pwragentLogFilePath",
    bootstrapLogFilePath,
  );
  contextBridge.exposeInMainWorld(
    "__pwragentFederationTarget",
    bootstrapFederationTarget,
  );
  contextBridge.exposeInMainWorld(
    "__pwragentFederationLabel",
    bootstrapFederationLabel,
  );
  contextBridge.exposeInMainWorld(
    "__pwragentAllMachinesWindow",
    bootstrapAllMachinesWindow,
  );
  recordPreloadLog("debug", "exposed context bridge", {
    keyCount: Object.keys(desktopApi).length
  });
} else {
  recordPreloadLog("warn", "context isolation disabled; bridge not exposed");
}
