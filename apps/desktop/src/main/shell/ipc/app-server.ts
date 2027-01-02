import { isRendererBatch } from "@pwragent/shared/renderer-metrics";
import { recorder, setRecordingListener } from "@pwragent/shared/app-observability";
import { readRetainedTranscriptAudio } from "../../app-server/transcript-audio";
import type { FactoryAdmission } from "@pwragent/owner-core/factory-admission";
import { LiveCollections } from "../../app-server/pwf3-live-collections";
import { localAttentionOrder } from "../../app-server/pwf3-attention-order";
import { readPwf3Selection, readPwf3DetailPage, readPwf3DirectoryGitStatus, readPwf3Queue, readPwf3QueueGeneration, readPwf3QueueMode, readPwf3Scheduled } from "../../app-server/pwf3-owner-projections";
import { getDesktopMessagingRuntime } from "../../messaging/messaging-runtime";
import { localThreadTodoOperations } from "../../thread-todos/thread-todo-operations";
import { describeThreadIpc, readCollectionIpc, readRemoteCollectionIpc } from "../../app-server/pwf3-collection-ipc";
import { NavigationWindowPageDeltas } from "../../app-server/navigation-window-page-deltas";
import { isAppServerBackendKind, type NavigationQueryPage } from "@pwragent/shared/contracts/navigation";
import type { SetTranscriptForgeReferencesRequest, TranscriptForgeReferenceStatuses } from "@pwragent/shared/contracts/forge-references";
import { NAVIGATION_PROJECT_PROOF_CHANNEL } from "../../../shared/ipc";
import type { AgentMemoryRequest, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import { AGENT_MEMORY_CHANNEL, AGENT_PRESETS_CHANNEL } from "../../../shared/ipc";
import type { ManageAgentPresetsRequest } from "@pwragent/shared/contracts/agent-presets";
import { manageDesktopAgentPresets } from "../../storage/desktop-agent-presets";
import type { OwnerNavigationRequest } from "../../../shared/owner-request";
import { ownerNavigationTransport } from "./navigation-reads";



import {
  THREAD_PR_WATCHES_CHANNEL,
  type ThreadPrWatchesRequest,
  type ThreadPrWatchesResponse,
} from "@pwragent/shared/contracts/thread-pr-watches";
import {
  PULL_REQUEST_ARTIFACTS_LIST_CHANNEL,
  PULL_REQUEST_ARTIFACTS_PUBLISH_REVIEW_CHANNEL,
  type ListPullRequestArtifactsRequest,
  type ListPullRequestArtifactsResponse,
  type PublishReviewArtifactRequest,
  type PublishReviewArtifactResponse,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import {
  THREAD_DEPENDENCIES_CHANNEL,
  type ManageThreadDependenciesRequest,
} from "@pwragent/shared/contracts/thread-dependencies";
import type {
  UndoThreadPlacementRequest,
  SetThreadSettledRequest,
  SetThreadSettledResponse,
  SettleDirectoryUnpinnedRequest,
  SettleDirectoryUnpinnedResponse,
} from "@pwragent/shared/contracts/thread-settle";
import type {
  SetThreadSnoozeRequest,
  SetThreadSnoozeResponse,
} from "@pwragent/shared/contracts/thread-snooze";
import {
  THREAD_PENDING_WAKES_CHANNEL,
  type ThreadPendingWakesRequest,
  type ThreadPendingWakesResponse,
} from "@pwragent/shared/contracts/thread-pending-wakes";
import {
  stopRemoteThreadPendingWake,
} from "../../app-server/thread-pending-wakes";
import { USAGE_ACTIVITY_ANALYZE_CHANNEL } from "../../../shared/ipc";
import { readAutomationSavings } from "../../automation-savings/summary";
import { readDreamingSchedule, readDreamingSchedules } from "../../storage/desktop-automation-savings";
import { AUTOMATION_SAVINGS_CHANNEL, WORKFLOW_CHANNEL, DREAMING_CHANNEL, DREAMING_SCHEDULE_CHANNEL, USAGE_ACTIVITY_READ_CHANNEL } from "../../../shared/ipc";
import { THREAD_FAMILY_PRICING_READ_CHANNEL } from "../../../shared/ipc";
import {
  USAGE_ACTIVITY_OPEN_THREAD_CHANNEL,
  USAGE_ACTIVITY_OPEN_WINDOW_CHANNEL,
  WINDOW_OPEN_THREAD_IN_MAIN_CHANNEL,
} from "../../../shared/ipc";
import type { WindowShowThreadRequest } from "../../../shared/window-show-thread";
import { showUsageActivityWindow } from "../usage-activity-window";
import { requestShowThreadInPrimaryMainWindow } from "../primary-main-window";
import type {
  ReadUsageActivityRequest,
  ReadUsageActivityResponse,
  AnalyzeUsageActivityRequest,
  AnalyzeUsageActivityResponse,
  OpenUsageActivityRequest,
} from "@pwragent/shared/contracts/usage-activity";
import { parseUsageLimitProvider } from "@pwragent/shared/contracts/usage-activity";
import type {
  ReadThreadFamilyPricingRequest,
  ReadThreadFamilyPricingResponse,
} from "@pwragent/shared/thread-family-pricing";

import { withAcpReplayReadScope } from "../../diagnostics/acp-replay-diagnostics";
import { listingDiagnostics, listingRequestFields } from "../../diagnostics/listing-diagnostics";

import { navigationIpcFailure, typedNavigationCode, type ThreadReadIpcResult } from "../../../shared/navigation-ipc-result";
import { WireErrorCode, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { NavigationAttentionViewLeases } from "../../app-server/navigation-attention-view-leases";
import type { NavigationAttentionViewReleaseRequest } from "@pwragent/shared/contracts/navigation";

import type { MarkNavigationDirectorySeenRequest } from "@pwragent/shared/contracts/navigation";
import type { RemoveNavigationDirectoryRequest } from "@pwragent/shared/contracts/navigation";
import { BrowserWindow, ipcMain } from "electron";
import { parseAntigravityTranscriptId } from "@pwragent/shared/subagent-kind";
import { localAntigravityTranscriptView } from "../subagent-transcript-window";
import type { IpcMainInvokeEvent } from "electron";
import { openPath } from "../open-external";
import {
  type ArchiveWorktreeRequest,
  type ArchiveWorktreeResponse,
  type ArchiveThreadRequest,
  type ArchiveThreadResponse,
  type AppServerListSkillsRequest,
  type AppServerListSkillsResponse,
  type AppServerListThreadsRequest,
  type AppServerListThreadsResponse,
  type PersistThreadUsageActivityRequest,
  type PersistThreadUsageActivityResponse,
  type AppServerReadThreadRequest,
  type GetThreadFileDiffRequest,
  type GetThreadFileDiffResponse,
  type HandoffThreadWorkspaceRequest,
  type HandoffThreadWorkspaceResponse,
  type MoveThreadToMainCheckoutRequest,
  type MoveThreadToMainCheckoutResponse,
  type RecreateThreadWorktreeRequest,
  type RecreateThreadWorktreeResponse,
  type RenameThreadRequest,
  type RenameThreadResponse,
  type RestoreWorktreeRequest,
  type RestoreWorktreeResponse,
  type ResolveMissingCodexThreadsRequest,
  type ResolveMissingCodexThreadsResponse,
  type RestoreThreadRequest,
  type RestoreThreadResponse,
  type ReadThreadWorktreeLockRequest,
  type ReadThreadWorktreeLockResponse,
  type RemoveLockedThreadWorktreesRequest,
  type RemoveLockedThreadWorktreesResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  isAcpBackendId,
  type AttachDirectoryToThreadRequest,
  type AttachDirectoryToThreadResponse,
  type DetachDirectoryFromThreadRequest,
  type DetachDirectoryFromThreadResponse,
  type GetGhStatusRequest,
  type GetGlabStatusRequest,
  type GlabStatus,
  type GhStatus,
  type DetachThreadPullRequestRequest,
  type DetachThreadPullRequestResponse,
  type RefreshDirectoryGitStatusesRequest,
  type RefreshDirectoryGitStatusesResponse,
  type RefreshThreadGitWorkingStateRequest,
  type RefreshThreadGitWorkingStateResponse,
  type RefreshThreadPullRequestsRequest,
  type SetPullRequestPollingFocusRequest,
  type SetTranscriptPullRequestsRequest,
  type TranscriptPullRequestStatuses,
  type RefreshThreadPullRequestsResponse,
  type MarkThreadSeenRequest,
  type MarkThreadSeenResponse,
  type AddRemoteThreadPinRequest,
  type AddRemoteThreadPinResponse,
  type FederationJumpSearchRequest,
  type FederationJumpSearchResponse,
  type RemoveRemoteThreadPinRequest,
  type HasRemoteThreadPinRequest,
  type RemoveRemoteThreadPinResponse,
  type SetRemoteThreadLocalPinRequest,
  type SetRemoteThreadLocalPinResponse,
  type ReorderDirectoryPinsRequest,
  type ReorderDirectoryPinsResponse,
  type ReorderThreadPinsRequest,
  type ReorderThreadPinsResponse,
  type SetSubthreadsCollapsedRequest,
  type SetSubthreadsCollapsedResponse,
  type SetDirectoryPinRequest,
  type SetDirectoryPinResponse,
  type SetDirectoryThreadsCollapsedRequest,
  type SetDirectoryThreadsCollapsedResponse,
  type SetThreadParentRequest,
  type SetThreadParentResponse,
  type SetThreadAgentRequest,
  type SetThreadTokenMiserRequest,
  type SetThreadMonitorJobSuggestionsRequest,
  type SetThreadMonitorJobSuggestionsResponse,
  type SetThreadJobMonitorCreationRequest,
  type SetThreadJobMonitorCreationResponse,
  type SetThreadTokenMiserResponse,
  type SetThreadAgentResponse,
  type SetThreadPinRequest,
  type SetThreadPinResponse,
  type SetThreadReactionRequest,
  type SetThreadReactionResponse,
  type SetThreadLockRequest,
  type SetThreadCheckoutHibernationRequest,
  type SetThreadCheckoutHibernationResponse,
  type SetThreadLockResponse,
  type AcknowledgeThreadEnvironmentFailureRequest,
  type AcknowledgeThreadEnvironmentFailureResponse,
  type ListPendingThreadSpendAlertsRequest,
  type AcknowledgeThreadSpendAlertRequest,
  type AcknowledgeThreadSpendAlertResponse,
  type SetNavigationBrowseModeRequest,
  type SetNavigationBrowseModeResponse,
  type SetPinnedGroupCollapsedRequest,
  type SetPinnedGroupCollapsedResponse,
  type RecentThreadLockNotesResponse,
  type ThreadLockNoteRequest,
  type ResolveEditCommitStatesRequest,
  type ResolveEditCommitStatesResponse,
  type ListWorktreeOtherChangesRequest,
  type ListWorktreeOtherChangesResponse,
  type GetWorktreeOtherChangeDiffRequest,
  type GetWorktreeOtherChangeDiffResponse,
  type ListWorktreeUnpublishedCommitsRequest,
  type ListWorktreeUnpublishedCommitsResponse,
  type GetWorktreeUnpublishedCommitDiffRequest,
  type GetWorktreeUnpublishedCommitDiffResponse,
  type ReadWorktreeImageRequest,
  type ReadWorktreeImageResponse,
  type UpdateSubthreadOrderRequest,
  type UpdateSubthreadOrderResponse,
} from "@pwragent/shared/contracts/navigation";
import {
  type SetEligibleThreadsPrAutoDispatchRequest,
  type SetEligibleThreadsPrAutoDispatchResponse,
  type EnsureDirectoryLaunchpadRequest,
  type EnsureDirectoryLaunchpadResponse,
  type ListModelSettingsRecentsRequest,
  type ListModelSettingsRecentsResponse,
  type ListRecentFileReferencesRequest,
  type ListRecentFileReferencesResponse,
  type RecordModelSettingsRecentRequest,
  type PickDirectoryFromDiskResponse,
  type PickFileFromDiskResponse,
  type PickReferenceFromDiskResponse,
  type InspectPdfReferencePathsRequest,
  type InspectPdfReferencePathsResponse,
  type RenderComposerPdfPreviewRequest,
  type RenderComposerPdfPreviewResponse,
  type ReadTranscriptAudioRequest,
  type RenderTranscriptPdfCoverRequest,
  type RenderTranscriptPdfCoverResponse,
  type OpenTranscriptPdfRequest,
  type OpenTranscriptPdfResponse,
  type ReadTranscriptPdfRequest,
  type ReadTranscriptPdfResponse,
  type RecordRecentFileReferencesRequest,
  type RegisterDirectoryFromDiskRequest,
  type RegisterDirectoryFromDiskResponse,
  type ContinueThreadEnvironmentStartupRequest,
  type ContinueThreadEnvironmentStartupResponse,
  type ListThreadMigrationSourceThreadsRequest,
  type ListThreadMigrationSourceThreadsResponse,
  type ListThreadMigrationSourcesResponse,
  type RetryThreadMigrationRequest,
  type StartThreadMigrationRequest,
  type StartThreadMigrationResponse,
  type ResetDirectoryLaunchpadRequest,
  type ResetDirectoryLaunchpadResponse,
  type UpdateDirectoryLaunchpadRequest,
  type UpdateDirectoryLaunchpadResponse,
} from "@pwragent/shared/contracts/agent";
import { type ThreadSearchRequest } from "@pwragent/shared/contracts/thread-search";
import {
  type InspectTokenMiserOutputRequest,
  type InspectTokenMiserOutputResponse,
  type AnalyzeThreadToolHistoryRequest,
  type AnalyzeThreadToolHistoryResponse,
  type SetThreadToolIncidentNoticeRequest,
  type SetThreadToolIncidentNoticeResponse,
} from "@pwragent/shared/contracts/tool-output-incidents";
import { type PrAutoDispatchBudgetStatus } from "@pwragent/shared/contracts/settings";
import {
  type CodexAppServerRestartResult,
  type CodexAppServerRestartStatus,
} from "@pwragent/shared/contracts/backend";
import {
  type DesktopThreadArchiveSweepStatus,
  type DesktopAutomaticArchiveRetiredNotice,
} from "@pwragent/shared/thread-archive-policy";
import {
  type SetProjectForgeAutomationRequest,
  type SetProjectForgeAutomationResponse,
  type ListProjectHeldWakeupsRequest,
  type ListProjectHeldWakeupsResponse,
  type ResolveProjectHeldWakeupsRequest,
  type ResolveProjectHeldWakeupsResponse,
} from "@pwragent/shared/project-forge-automation";
import { type NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import { isRemoteFederationTarget, type FederationTarget } from "@pwragent/shared/contracts/federation";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";

import { NAVIGATION_UNDO_THREAD_PLACEMENT_CHANNEL } from "../../../shared/ipc";
import { APP_SERVER_LIST_SKILLS_CHANNEL, APP_SERVER_GET_PR_ACTIVITY_CHANNEL, APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL, APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL, APP_SERVER_GET_CODEX_RESTART_STATUS_CHANNEL, APP_SERVER_RESTART_CODEX_CHANNEL, APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL, APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL, APP_SERVER_GET_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL, APP_SERVER_DISMISS_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL, BUNDLED_GIT_LFS_ADVISORY_ACK_CHANNEL, BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL, GITHUB_PR_AUTHENTICATION_FAILURE_ACK_CHANNEL, GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL, GITHUB_PR_POLLING_HEALTH_READ_CHANNEL, APP_SERVER_LIST_THREADS_CHANNEL, THREAD_SEARCH_CHANNEL, THREAD_SEARCH_PROGRESS_CHANNEL, THREAD_SEARCH_CANCEL_CHANNEL, APP_SERVER_ARCHIVE_THREAD_CHANNEL, APP_SERVER_ARCHIVE_WORKTREE_CHANNEL, APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL, APP_SERVER_MOVE_THREAD_TO_MAIN_CHECKOUT_CHANNEL, APP_SERVER_READ_THREAD_WORKTREE_LOCK_CHANNEL, APP_SERVER_REMOVE_LOCKED_THREAD_WORKTREES_CHANNEL, APP_SERVER_RECREATE_THREAD_WORKTREE_CHANNEL, APP_SERVER_PERSIST_THREAD_USAGE_ACTIVITY_CHANNEL, APP_SERVER_RESOLVE_MISSING_CODEX_THREADS_CHANNEL, APP_SERVER_RESTORE_THREAD_CHANNEL, APP_SERVER_RESTORE_WORKTREE_CHANNEL, APP_SERVER_RENAME_THREAD_CHANNEL, APP_SERVER_READ_THREAD_CHANNEL, APP_SERVER_INSPECT_TOKEN_MISER_OUTPUT_CHANNEL, APP_SERVER_ANALYZE_THREAD_TOOL_HISTORY_CHANNEL, APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL, THREAD_MIGRATION_LIST_SOURCES_CHANNEL, THREAD_MIGRATION_LIST_SOURCE_THREADS_CHANNEL, THREAD_MIGRATION_RETRY_CHANNEL, THREAD_MIGRATION_START_CHANNEL, NAVIGATION_GET_GH_STATUS_CHANNEL, NAVIGATION_GET_GLAB_STATUS_CHANNEL, NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL, NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL, NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL, NAVIGATION_LIST_WORKTREE_OTHER_CHANGES_CHANNEL, NAVIGATION_GET_WORKTREE_OTHER_CHANGE_DIFF_CHANNEL, NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL, NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL, NAVIGATION_READ_WORKTREE_IMAGE_CHANNEL, FEDERATION_JUMP_SEARCH_CHANNEL, FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL, NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL, NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL, NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL, NAVIGATION_REMOVE_REMOTE_THREAD_PIN_CHANNEL, NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL, NAVIGATION_SET_REMOTE_THREAD_LOCAL_PIN_CHANNEL, NAVIGATION_DETACH_THREAD_PR_CHANNEL, NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL, NAVIGATION_REFRESH_THREAD_PRS_CHANNEL, NAVIGATION_SET_PR_POLLING_FOCUS_CHANNEL, TRANSCRIPT_SET_PULL_REQUESTS_CHANNEL, TRANSCRIPT_PULL_REQUEST_STATUSES_CHANNEL, TRANSCRIPT_SET_FORGE_REFERENCES_CHANNEL, TRANSCRIPT_FORGE_REFERENCE_STATUSES_CHANNEL, NAVIGATION_REORDER_DIRECTORY_PINS_CHANNEL, NAVIGATION_REORDER_THREAD_PINS_CHANNEL, NAVIGATION_MARK_THREAD_SEEN_CHANNEL, NAVIGATION_SET_SUBTHREADS_COLLAPSED_CHANNEL, NAVIGATION_SET_DIRECTORY_PIN_CHANNEL, NAVIGATION_SET_DIRECTORY_THREADS_COLLAPSED_CHANNEL, NAVIGATION_SET_PROJECT_FORGE_AUTOMATION_CHANNEL, NAVIGATION_LIST_PROJECT_HELD_WAKEUPS_CHANNEL, NAVIGATION_RESOLVE_PROJECT_HELD_WAKEUPS_CHANNEL, NAVIGATION_SET_THREAD_PARENT_CHANNEL, NAVIGATION_SET_THREAD_AGENT_CHANNEL, NAVIGATION_SET_THREAD_TOKEN_MISER_CHANNEL, NAVIGATION_SET_THREAD_MONITOR_JOB_SUGGESTIONS_CHANNEL, NAVIGATION_SET_THREAD_JOB_MONITOR_CREATION_CHANNEL, NAVIGATION_SET_THREAD_PIN_CHANNEL, NAVIGATION_SET_THREAD_SETTLED_CHANNEL, NAVIGATION_SETTLE_DIRECTORY_UNPINNED_CHANNEL, NAVIGATION_SET_THREAD_SNOOZE_CHANNEL, NAVIGATION_SET_THREAD_REACTION_CHANNEL, NAVIGATION_SET_THREAD_LOCK_CHANNEL, NAVIGATION_SET_THREAD_CHECKOUT_HIBERNATION_CHANNEL, NAVIGATION_RECENT_THREAD_LOCK_NOTES_CHANNEL, NAVIGATION_REMEMBER_THREAD_LOCK_NOTE_CHANNEL, NAVIGATION_FORGET_THREAD_LOCK_NOTE_CHANNEL, NAVIGATION_SET_THREAD_TOOL_INCIDENT_NOTICE_CHANNEL, NAVIGATION_PENDING_THREAD_SPEND_ALERTS_CHANNEL, NAVIGATION_ACKNOWLEDGE_THREAD_SPEND_ALERT_CHANNEL, NAVIGATION_CONTINUE_THREAD_ENVIRONMENT_STARTUP_CHANNEL, NAVIGATION_ACKNOWLEDGE_THREAD_ENVIRONMENT_FAILURE_CHANNEL, NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL, NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL, NAVIGATION_LIST_MODEL_SETTINGS_RECENTS_CHANNEL, NAVIGATION_LIST_RECENT_FILE_REFERENCES_CHANNEL, NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL, NAVIGATION_PICK_FILE_FROM_DISK_CHANNEL, NAVIGATION_PICK_REFERENCE_FROM_DISK_CHANNEL, NAVIGATION_INSPECT_PDF_REFERENCE_PATHS_CHANNEL, NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL, NAVIGATION_READ_TRANSCRIPT_AUDIO_CHANNEL, NAVIGATION_RENDER_TRANSCRIPT_PDF_COVER_CHANNEL, NAVIGATION_OPEN_TRANSCRIPT_PDF_CHANNEL, NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL, NAVIGATION_RECORD_MODEL_SETTINGS_RECENT_CHANNEL, NAVIGATION_RECORD_RECENT_FILE_REFERENCES_CHANNEL, NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL, NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL, NAVIGATION_SET_BROWSE_MODE_CHANNEL, NAVIGATION_SET_RESUME_STATE_CHANNEL, NAVIGATION_SET_PINNED_GROUP_COLLAPSED_CHANNEL, OWNER_REQUEST_CHANNEL, NAVIGATION_QUERY_RELEASE_CHANNEL, NAVIGATION_ATTENTION_VIEW_RELEASE_CHANNEL, NAVIGATION_REMOVE_DIRECTORY_CHANNEL, NAVIGATION_MARK_DIRECTORY_SEEN_CHANNEL, NAVIGATION_SNAPSHOT_CHANNEL, NAVIGATION_UPDATE_SUBTHREAD_ORDER_CHANNEL, NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL } from "../../../shared/ipc";
import { SCRIPT_WORKBENCH_CHANNEL } from "../../../shared/ipc";
import { isLocalAutomationsWindowWebContents, isLocalMainWindowWebContents, subscribersForChannel } from "../window-channels";
import { registerFactoryIpcHandlers, disposeFactoryIpcHandlers, isLocalFactoryOperator } from "./factory-ipc";
import { registerThreadMaintenanceIpc, unregisterThreadMaintenanceIpc } from "./thread-maintenance-ipc";
import { registerWorktreeReflinkIpc, unregisterWorktreeReflinkIpc } from "./worktree-reflink-ipc";
import { registerProjectForgeLinksIpc, unregisterProjectForgeLinksIpc } from "./project-forge-links-ipc";
import { registerThreadGitActionsIpc, unregisterThreadGitActionsIpc } from "./thread-git-actions-ipc";
import {
  NAVIGATION_MOVE_PROJECT_CHANNEL,
  NAVIGATION_PREFLIGHT_MOVE_PROJECT_CHANNEL,
  NAVIGATION_SET_PROJECT_CHECKOUT_GROUP_CHANNEL,
} from "../../../shared/ipc";
import type {
  MoveProjectPreflightRequest,
  MoveProjectRequest,
  SetProjectCheckoutGroupRequest,
} from "@pwragent/shared/contracts/navigation";
import { validateProjectCheckoutGroup } from "../../app-server/project-checkout-groups";
import { moveProjectDirectory, preflightMoveProjectDirectory, type ProjectMoveDeps } from "../../app-server/project-move-service";
import { loadLocalNavigationQueryIndex } from "../../app-server/navigation-query-source";
import { getDesktopOverlayStore } from "../../storage/desktop-overlay-store";


import {
  federationWindowTargetForWebContents,
  isFederationWindowWebContents,
} from "../window";
import { getProjectionOwner } from "../../federation/owner-access";
import { manageRemoteThreadPrWatches, readThreadPrWatchesRemoteTarget } from "../../pr-status/thread-pr-watches-federation";

import { getDesktopNavigationQueryPool } from "../../app-server/navigation-query-pool";




import { timeStartupProfileOperation } from "../../diagnostics/startup-profile-events";
import { getLiveThreadFileDiff } from "../../app-server/live-diff-activity";
import {
  getThreadReplayFileDiff,
} from "../../app-server/thread-file-diff-cache";

import { appServerService, inspectPdfReferencePaths, renderExplicitComposerPdfPreview } from "../../app-server/desktop-app-server-service";
import { readRetainedTranscriptPdf, renderRetainedTranscriptPdfCover, resolveRetainedTranscriptPdf } from "../../pdf/transcript-pdf-cover";
export { appServerService, prSummariesEqual, resetAppServerServiceForTests, startAppServerOwnerNavigation } from "../../app-server/desktop-app-server-service";

/**
 * A remote window's Forge Automation requests always go to the peer it
 * fronts, whatever target the renderer stamped: the window's target was
 * fixed when main created it.
 */
function withProjectForgeWindowOwner<
  Request extends { federationTarget?: FederationTarget },
>(
  event: { sender?: IpcMainInvokeEvent["sender"] } | undefined,
  request: Request,
): Request {
  const windowTarget = federationWindowTargetForWebContents(event?.sender);
  return windowTarget ? { ...request, federationTarget: windowTarget } : request;
}

/**
 * The owner of a draft a request edits. A remote window's drafts belong to
 * its peer unless the request names another peer, as for a draft moved to
 * another machine with the Machine chip. It never edits this machine's own
 * drafts. The main window names the peer itself for a pinned peer's draft.
 */
function withLaunchpadWindowOwner<
  Request extends { federationTarget?: FederationTarget },
>(
  event: { sender?: IpcMainInvokeEvent["sender"] } | undefined,
  request: Request,
): Request {
  const windowTarget = federationWindowTargetForWebContents(event?.sender);
  return windowTarget && request.federationTarget?.scope !== "remote"
    ? { ...request, federationTarget: windowTarget }
    : request;
}

const threadSearchControllers = new Map<number, AbortController>();

const navigationQueryConsumersBySender = new Map<number, Set<string>>();
let nextTransientNavigationConsumer = 0;
async function withNavigationConsumer<T>(event: IpcMainInvokeEvent, consumerId: string | undefined,
  read: (token: string) => Promise<T>): Promise<Pwf3IpcResult<T>> {
  if (consumerId !== undefined
    && (typeof consumerId !== "string" || consumerId.length < 1 || consumerId.length > 128)) {
    return navigationIpcFailure({ code: WireErrorCode.ERR_INVALID_REQUEST,
      message: "Navigation consumer identity must contain 1 to 128 characters." });
  }
  const senderId = event.sender.id;
  let consumers = navigationQueryConsumersBySender.get(senderId);
  if (!consumers) {
    consumers = new Set();
    navigationQueryConsumersBySender.set(senderId, consumers);
    event.sender.once("destroyed", () => {
      const pool = getDesktopNavigationQueryPool();
      for (const token of navigationQueryConsumersBySender.get(senderId) ?? []) pool.release(token);
      navigationQueryConsumersBySender.delete(senderId);
      void navigationAttentionViewLeases.releaseSender(senderId);
    });
  }
  const token = JSON.stringify([senderId, consumerId ?? ++nextTransientNavigationConsumer]);
  if (!consumers.has(token) && consumers.size >= 256) {
    return navigationIpcFailure({ code: WireErrorCode.ERR_OVERLOADED_BUSY, message: "Navigation consumer budget is occupied." });
  }
  consumers.add(token);
  try {
    return { ok: true, value: await read(token) };
  } catch (error) {
    return navigationIpcFailure(error);
  } finally {
    if (consumerId === undefined) {
      consumers.delete(token);
      getDesktopNavigationQueryPool().release(token);
    }
  }
}
const windowPageDeltas = new NavigationWindowPageDeltas();
function isProjectProofCoordinate(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

const navigationAttentionViewLeases = new NavigationAttentionViewLeases((request) => appServerService.releaseNavigationAttentionView(request));

/** Sender ids that already have a destroyed-listener reaping their PR focus. */
const prPollingFocusCleanupSenderIds = new Set<number>();
const transcriptPrCleanupSenderIds = new Set<number>();


export function registerAppServerIpcHandlers(
  factoryAdmission?: Pick<FactoryAdmission, "command">,
  factoryLanding?: Parameters<typeof registerFactoryIpcHandlers>[2],
  factoryAutopilot?: Parameters<typeof registerFactoryIpcHandlers>[3],
  factoryDeliveryLoop?: Parameters<typeof registerFactoryIpcHandlers>[4],
  readFactoryLinearScopeOptions?: Parameters<typeof registerFactoryIpcHandlers>[5],
  readFactoryAtlassianScopeOptions?: Parameters<typeof registerFactoryIpcHandlers>[6],
  factoryFleet?: Parameters<typeof registerFactoryIpcHandlers>[7],
): void {
  registerRendererMetrics();
  registerFactoryIpcHandlers(
    appServerService,
    factoryAdmission,
    factoryLanding,
    factoryAutopilot,
    factoryDeliveryLoop,
    readFactoryLinearScopeOptions,
    readFactoryAtlassianScopeOptions,
    factoryFleet,
  );
  ipcMain.removeHandler(SCRIPT_WORKBENCH_CHANNEL);
  ipcMain.removeHandler(AGENT_PRESETS_CHANNEL);
  ipcMain.handle(SCRIPT_WORKBENCH_CHANNEL, async (event, request: import("@pwragent/shared/script-workbench").ScriptWorkbenchRequest) => {
    const frame = event.senderFrame;
    const local = () => (isLocalMainWindowWebContents(event.sender) || isLocalAutomationsWindowWebContents(event.sender))
      && !!frame && frame === event.senderFrame && frame === event.sender.mainFrame;
    if (!local()) throw new Error("Open Scripts in the local main window or Automations.");
    const result = await appServerService.scriptWorkbench(request);
    if (!local()) throw new Error("Scripts window changed.");
    return result;
  });
  ipcMain.handle(AGENT_PRESETS_CHANNEL, (event, request: ManageAgentPresetsRequest) => {
    if (isFederationWindowWebContents(event.sender)) {
      throw new Error("Agent presets are available in this profile's local window.");
    }
    return manageDesktopAgentPresets(request);
  });
  ipcMain.removeHandler(BUNDLED_GIT_LFS_ADVISORY_ACK_CHANNEL);
  ipcMain.handle(BUNDLED_GIT_LFS_ADVISORY_ACK_CHANNEL, (event) => {
    if (
      !isFederationWindowWebContents(event?.sender)
      && subscribersForChannel(BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL).includes(event.sender)
    ) {
      appServerService.acknowledgeBundledGitLfsAdvisory();
    }
  });
  ipcMain.removeHandler(GITHUB_PR_AUTHENTICATION_FAILURE_ACK_CHANNEL);
  ipcMain.handle(GITHUB_PR_AUTHENTICATION_FAILURE_ACK_CHANNEL, (event) => {
    if (
      !isFederationWindowWebContents(event?.sender)
      && subscribersForChannel(GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL).includes(event.sender)
    ) {
      appServerService.acknowledgeGithubPrAuthenticationNotice();
    }
  });
  ipcMain.removeHandler(GITHUB_PR_POLLING_HEALTH_READ_CHANNEL);
  ipcMain.handle(GITHUB_PR_POLLING_HEALTH_READ_CHANNEL, (event) => {
    if (isFederationWindowWebContents(event?.sender)) {
      return { outagesByHost: {}, checkedAtByPrKey: {} };
    }
    return appServerService.getPullRequestPollingHealth();
  });
  ipcMain.removeHandler(THREAD_DEPENDENCIES_CHANNEL);
  ipcMain.handle(THREAD_DEPENDENCIES_CHANNEL, async (event, request: ManageThreadDependenciesRequest) => {
    // A federation window manages its instance's threads on that instance.
    const federationTarget = federationWindowTargetForWebContents(event.sender);
    const routed = !request?.federationTarget && federationTarget ? { ...request, federationTarget } : request;
    if (routed?.action === "active" && !routed.federationTarget) return await appServerService.listActiveThreadDependencies();
    return await appServerService.manageThreadDependencies(routed);
  });
  ipcMain.removeHandler(THREAD_PR_WATCHES_CHANNEL);
  ipcMain.removeHandler(PULL_REQUEST_ARTIFACTS_LIST_CHANNEL);
  ipcMain.removeHandler(PULL_REQUEST_ARTIFACTS_PUBLISH_REVIEW_CHANNEL);
  ipcMain.handle(THREAD_PR_WATCHES_CHANNEL, async (event, request: ThreadPrWatchesRequest): Promise<ThreadPrWatchesResponse> => {
    // A peer's thread is managed on its owner, from any window.
    const remoteTarget = readThreadPrWatchesRemoteTarget(request);
    if (remoteTarget && request.action !== "active") {
      return await manageRemoteThreadPrWatches(request, remoteTarget, getProjectionOwner());
    }
    if (isFederationWindowWebContents(event.sender)) {
      return {
        ok: false,
        error: {
          code: "federation_unsupported",
          message: "PR watches are listed and stopped in a local window of the instance that owns the thread.",
        },
      };
    }
    return await appServerService.manageThreadPrWatches(request);
  });
  ipcMain.removeHandler(PULL_REQUEST_ARTIFACTS_LIST_CHANNEL);
  ipcMain.handle(
    PULL_REQUEST_ARTIFACTS_LIST_CHANNEL,
    async (event, request: ListPullRequestArtifactsRequest): Promise<ListPullRequestArtifactsResponse> => {
      if (isFederationWindowWebContents(event.sender)) {
        return {
          ok: false,
          code: "unsupported_provider",
          message: "Inspect PR artifacts from a local window of this instance.",
        };
      }
      return await appServerService.listPullRequestArtifacts(request);
    },
  );
  ipcMain.removeHandler(PULL_REQUEST_ARTIFACTS_PUBLISH_REVIEW_CHANNEL);
  ipcMain.handle(
    PULL_REQUEST_ARTIFACTS_PUBLISH_REVIEW_CHANNEL,
    async (event, request: PublishReviewArtifactRequest): Promise<PublishReviewArtifactResponse> => {
      if (isFederationWindowWebContents(event.sender)) {
        return {
          ok: false,
          code: "unsupported_provider",
          message: "Publish PR review artifacts from a local window of this instance.",
        };
      }
      return await appServerService.publishPullRequestReviewArtifact(request);
    },
  );
  ipcMain.removeHandler(THREAD_PENDING_WAKES_CHANNEL);
  ipcMain.handle(THREAD_PENDING_WAKES_CHANNEL, async (event, request: ThreadPendingWakesRequest): Promise<ThreadPendingWakesResponse> => {
    const target = request?.federationTarget;
    if (target && isRemoteFederationTarget(target)) {
      // Only the local operator of the owning instance rearms loop protection.
      if (request.action === "rearm_follow_ups" || request.action === "rearm_monitor_wakes" || request.action === "acknowledge_monitor_wake_alert") {
        return {
          ok: false,
          error: { code: "federation_unsupported", message: "Rearm automatic wakes on the instance that owns the thread." },
        };
      }
      // A peer's list arrives with its selected detail; only Stop comes here.
      if (request.action !== "stop" || typeof request.key !== "string") {
        return {
          ok: false,
          error: { code: "federation_unsupported", message: "A peer's pending wakes come with its thread detail." },
        };
      }
      const runtime = getProjectionOwner();
      const owner = { backend: request.backend, threadId: request.threadId };
      return await stopRemoteThreadPendingWake({
        cancelPrWatch: async (watchId) => {
          const response = await manageRemoteThreadPrWatches({ action: "cancel", ...owner, watchId }, target, runtime);
          return response.ok ? { ok: true }
            : { ok: false, code: response.error.code === "federation_unsupported" ? "federation_unsupported" : "failed", message: response.error.message };
        },
        cancelScheduledAction: async (actionId) => {
          await runtime.remoteBackend(target).cancelScheduledThreadAction({ id: actionId });
        },
        stopMonitor: async (monitorId) => {
          await runtime.remoteBackend(target).stopSubAgent({ ...owner, monitorId });
        },
        stopBackendTask: async (processId) => {
          const { terminated } = await runtime.remoteBackend(target).terminateBackgroundTerminal({ ...owner, processId });
          if (!terminated) throw new Error("The task has already ended.");
        },
        discardHeldMessage: async (entryId) => {
          const { cancelled } = await runtime.remoteBackend(target).cancelQueuedTurn({ queueEntryId: entryId });
          if (!cancelled) throw new Error("That message is no longer held.");
        },
      }, request.key);
    }
    if (isFederationWindowWebContents(event.sender)) {
      return {
        ok: false,
        error: { code: "federation_unsupported", message: "Pending wakes are managed on the instance that owns the thread." },
      };
    }
    return await appServerService.manageThreadPendingWakes(request);
  });

  ipcMain.removeHandler(APP_SERVER_GET_PR_ACTIVITY_CHANNEL);
  ipcMain.handle(APP_SERVER_GET_PR_ACTIVITY_CHANNEL, () => appServerService.getPrActivity());
  ipcMain.removeHandler(APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL);
  ipcMain.handle(
    APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL,
    async (event): Promise<PrAutoDispatchBudgetStatus> =>
      isFederationWindowWebContents(event?.sender)
        ? { availableTokens: 0, capacity: 0, refillPerMinute: 0, paused: false }
        : await appServerService.getPrAutoDispatchBudgetStatus(),
  );
  ipcMain.removeHandler(APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL);
  ipcMain.handle(
    APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL,
    async (event): Promise<PrAutoDispatchBudgetStatus> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot resume this machine's PR auto-dispatch budget.",
        );
      }
      return await appServerService.resumePrAutoDispatchBudget();
    },
  );
  ipcMain.removeHandler(APP_SERVER_GET_CODEX_RESTART_STATUS_CHANNEL);
  ipcMain.handle(
    APP_SERVER_GET_CODEX_RESTART_STATUS_CHANNEL,
    (event): CodexAppServerRestartStatus =>
      isFederationWindowWebContents(event?.sender)
        ? { stopped: false }
        : getDesktopBackendRegistry().getCodexAppServerRestartStatus(),
  );
  registerThreadMaintenanceIpc();
  registerWorktreeReflinkIpc();
  registerProjectForgeLinksIpc();
  registerThreadGitActionsIpc();
  ipcMain.removeHandler(NAVIGATION_SET_PROJECT_CHECKOUT_GROUP_CHANNEL);
  ipcMain.handle(NAVIGATION_SET_PROJECT_CHECKOUT_GROUP_CHANNEL, async (event, request: SetProjectCheckoutGroupRequest) => {
    if (isFederationWindowWebContents(event.sender)) {
      throw new Error("Manage project checkouts on the machine that owns them.");
    }
    const group = await validateProjectCheckoutGroup(request);
    if (getDesktopOverlayStore().setProjectCheckoutGroup(group)) {
      await getDesktopBackendRegistry().publishLocalEvent({ backend: "codex", notification: {
        method: "navigation/invalidated", params: { sourceMethod: "directory/projectCheckouts/updated" },
      } });
    }
  });
  const buildProjectMoveDeps = (): ProjectMoveDeps => {
    const registry = getDesktopBackendRegistry();
    const overlayStore = getDesktopOverlayStore();
    return {
      loadNavigationState: async () => {
        const index = await loadLocalNavigationQueryIndex({ callerReason: "move-project" });
        return { directories: index.directories, threads: index.threads };
      },
      getThreadOverlay: (identity) => overlayStore.getThreadOverlayState(identity),
      countSnapshotsForRepository: (fromPath) => overlayStore.countWorktreeSnapshotsForRepository(fromPath),
      threadHasActiveTurn: (threadId, backend) => registry.hasActiveTurn(threadId, backend),
      relinkMovedMainCheckoutThread: (relinkRequest) => registry.relinkMovedMainCheckoutThread(relinkRequest),
      migrateProjectDirectoryPath: (params) => overlayStore.migrateProjectDirectoryPath(params),
      onProjectMoved: async ({ sourcePath, targetPath }) => {
        appServerService.forgetDirectoryGitStatus(`directory:${sourcePath}`);
        appServerService.forgetDirectoryGitStatus(`directory:${targetPath}`);
        registry.invalidateAllThreadListCaches();
        await registry.publishLocalEvent({
          backend: "codex",
          notification: {
            method: "navigation/invalidated",
            params: { sourceMethod: "directory/projectMoved" },
          },
        });
      },
    };
  };
  ipcMain.removeHandler(NAVIGATION_PREFLIGHT_MOVE_PROJECT_CHANNEL);
  ipcMain.handle(NAVIGATION_PREFLIGHT_MOVE_PROJECT_CHANNEL, async (event, request: MoveProjectPreflightRequest) => {
    if (isFederationWindowWebContents(event.sender)) {
      throw new Error("Move a project on the machine that owns it.");
    }
    return await preflightMoveProjectDirectory(request, buildProjectMoveDeps());
  });
  ipcMain.removeHandler(NAVIGATION_MOVE_PROJECT_CHANNEL);
  ipcMain.handle(NAVIGATION_MOVE_PROJECT_CHANNEL, async (event, request: MoveProjectRequest) => {
    if (isFederationWindowWebContents(event.sender)) {
      throw new Error("Move a project on the machine that owns it.");
    }
    return await moveProjectDirectory(request, buildProjectMoveDeps());
  });
  ipcMain.removeHandler(APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL);
  ipcMain.handle(
    APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL,
    (event): DesktopThreadArchiveSweepStatus => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("A remote window cannot read this machine's hourly sweep.");
      }
      return getDesktopBackendRegistry().getThreadArchiveSweepStatus();
    },
  );
  ipcMain.removeHandler(APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL);
  ipcMain.handle(
    APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL,
    async (event): Promise<DesktopThreadArchiveSweepStatus> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("A remote window cannot run this machine's hourly sweep.");
      }
      const registry = getDesktopBackendRegistry();
      await registry.sweepInactiveThreads();
      return registry.getThreadArchiveSweepStatus();
    },
  );
  ipcMain.removeHandler(APP_SERVER_GET_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL);
  ipcMain.handle(
    APP_SERVER_GET_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL,
    (event): DesktopAutomaticArchiveRetiredNotice => {
      // A remote window fronts another machine, whose sweep this notice is not about.
      if (isFederationWindowWebContents(event?.sender)) return { show: false, hibernationOn: false };
      return appServerService.readAutomaticArchiveRetiredNotice();
    },
  );
  ipcMain.removeHandler(APP_SERVER_DISMISS_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL);
  ipcMain.handle(
    APP_SERVER_DISMISS_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL,
    async (event): Promise<void> => {
      if (isFederationWindowWebContents(event?.sender)) return;
      await appServerService.dismissAutomaticArchiveRetiredNotice();
    },
  );
  ipcMain.removeHandler(APP_SERVER_RESTART_CODEX_CHANNEL);
  ipcMain.handle(
    APP_SERVER_RESTART_CODEX_CHANNEL,
    async (event): Promise<CodexAppServerRestartResult> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("A remote window cannot restart this machine's Codex.");
      }
      return await getDesktopBackendRegistry().restartCodexAppServer();
    },
  );

  ipcMain.removeHandler(APP_SERVER_LIST_SKILLS_CHANNEL);
  ipcMain.handle(
    APP_SERVER_LIST_SKILLS_CHANNEL,
    async (
      _event,
      request?: AppServerListSkillsRequest,
    ): Promise<AppServerListSkillsResponse> => {
      return await appServerService.listSkills(request);
    }
  );
  ipcMain.removeHandler(APP_SERVER_LIST_THREADS_CHANNEL);
  ipcMain.handle(
    APP_SERVER_LIST_THREADS_CHANNEL,
    async (
      _event,
      request?: AppServerListThreadsRequest
    ): Promise<AppServerListThreadsResponse> => {
      return await timeStartupProfileOperation({
        type: "ipc-main:listThreads",
        detail: {
          archived: Boolean(request?.archived),
          backend: request?.backend ?? null,
        },
        operation: async () => await appServerService.listThreads(request),
      });
    }
  );
  ipcMain.removeHandler(THREAD_SEARCH_CANCEL_CHANNEL);
  ipcMain.handle(THREAD_SEARCH_CANCEL_CHANNEL, (event) => {
    threadSearchControllers.get(event.sender.id)?.abort(new Error("Search cancelled."));
  });
  ipcMain.removeHandler(THREAD_SEARCH_CHANNEL);
  ipcMain.handle(THREAD_SEARCH_CHANNEL, async (event, request: ThreadSearchRequest = {}, searchId?: number) => {
    const sender = event.sender;
    const senderId = sender.id;
    threadSearchControllers.get(senderId)?.abort(new Error("Search replaced."));
    const controller = new AbortController();
    threadSearchControllers.set(senderId, controller);
    const abort = (): void => controller.abort(new Error("Search window closed."));
    sender.once("destroyed", abort);
    try {
      return await appServerService.searchThreads(request, (response) => {
        if (!controller.signal.aborted && !sender.isDestroyed()) {
          sender.send(THREAD_SEARCH_PROGRESS_CHANNEL, { searchId, response });
        }
      }, controller.signal);
    } finally {
      sender.removeListener("destroyed", abort);
      if (threadSearchControllers.get(senderId) === controller) threadSearchControllers.delete(senderId);
    }
  });
  ipcMain.removeHandler(APP_SERVER_READ_THREAD_CHANNEL);
  ipcMain.handle(
    APP_SERVER_READ_THREAD_CHANNEL,
    async (
      _event,
      request: AppServerReadThreadRequest
    ): Promise<ThreadReadIpcResult> => {
      try {
        return await timeStartupProfileOperation({
          type: "ipc-main:readThread",
          detail: {
            backend: request.backend,
            threadId: request.threadId,
          },
          operation: async () => await withAcpReplayReadScope(
            {
              caller: "renderer",
              resource: request.display?.resource ?? "data",
              readReason: request.readReason,
            },
            async () => {
              if (request.backend === "acp:antigravity" && request.federationTarget?.scope !== "remote"
                && parseAntigravityTranscriptId(request.threadId)) {
                const view = localAntigravityTranscriptView(_event.sender, request.threadId);
                if (view) return appServerService.readThread(request, view);
              }
              return appServerService.readThread(request);
            },
            { overrideCaller: true },
          ),
        });
      } catch (error) {
        // Electron drops custom Error fields. Preserve a remote owner's
        // refusal through both bridges, without guessing from the message.
        if (request.federationTarget?.scope !== "remote" || typedNavigationCode(error) === undefined) throw error;
        return navigationIpcFailure(error);
      }
    }
  );
  ipcMain.removeHandler(WORKFLOW_CHANNEL);
  ipcMain.handle(WORKFLOW_CHANNEL, (event, request: import("@pwragent/shared/workflow-setup").WorkflowDesktopRequest) => {
    if (federationWindowTargetForWebContents(event.sender)) {
      throw new Error("Open workflows on the project owner.");
    }
    return appServerService.workflow(request);
  });
  const localDreaming = async <T>(event: IpcMainInvokeEvent, read: () => T) => {
    const frame = event.senderFrame;
    if (!isLocalFactoryOperator(event)) throw new Error("Open Dreaming in the local operator window.");
    const result = await read();
    if (frame !== event.senderFrame || !isLocalFactoryOperator(event)) throw new Error("Dreaming window changed.");
    return result;
  };
  ipcMain.removeHandler(DREAMING_CHANNEL);
  ipcMain.handle(DREAMING_CHANNEL, (event, request: import("@pwragent/shared/automation-savings").DreamingRequest) => {
    return localDreaming(event, () => appServerService.dreaming(request, "operator"));
  });
  ipcMain.removeHandler(DREAMING_SCHEDULE_CHANNEL);
  ipcMain.handle(DREAMING_SCHEDULE_CHANNEL, (event, action?: unknown) => {
    return localDreaming(event, () => action === "list" ? readDreamingSchedules() : readDreamingSchedule());
  });
  ipcMain.removeHandler(AUTOMATION_SAVINGS_CHANNEL);
  ipcMain.handle(AUTOMATION_SAVINGS_CHANNEL, (_event, request: unknown) => readAutomationSavings(request));
  ipcMain.removeHandler(USAGE_ACTIVITY_READ_CHANNEL);
  ipcMain.handle(USAGE_ACTIVITY_READ_CHANNEL, async (_event, request: ReadUsageActivityRequest): Promise<ReadUsageActivityResponse> =>
    await appServerService.readUsageActivity(request));
  ipcMain.removeHandler(THREAD_FAMILY_PRICING_READ_CHANNEL);
  ipcMain.handle(THREAD_FAMILY_PRICING_READ_CHANNEL, async (_event, request: ReadThreadFamilyPricingRequest): Promise<ReadThreadFamilyPricingResponse> => {
    if (typeof request?.backend !== "string" || typeof request?.threadId !== "string") {
      throw new Error("Thread family pricing needs a backend and thread id.");
    }
    const { lineageFocus, lineageLimit } = request;
    if (lineageFocus !== undefined && (!lineageFocus || !isAppServerBackendKind(lineageFocus.backend)
      || typeof lineageFocus.threadId !== "string" || !lineageFocus.threadId
      || (lineageFocus.turnId !== undefined && (typeof lineageFocus.turnId !== "string" || !lineageFocus.turnId)))) {
      throw new Error("Invalid lineage focus.");
    }
    if (lineageLimit !== undefined && (!Number.isSafeInteger(lineageLimit) || lineageLimit < 1)) {
      throw new Error("Invalid lineage limit.");
    }
    return await appServerService.readThreadFamilyPricing({
      lineageOnly: request.lineageOnly === true,
      ...(!request.federationTarget && request.includeLineage === true ? { includeLineage: true } : {}),
      ...(!request.federationTarget && lineageFocus ? {
        lineageFocus: { backend: lineageFocus.backend, threadId: lineageFocus.threadId, turnId: lineageFocus.turnId },
      } : {}),
      ...(!request.federationTarget && lineageLimit ? { lineageLimit } : {}),
      backend: request.backend, threadId: request.threadId, federationTarget: request.federationTarget,
    });
  });
  ipcMain.removeHandler(USAGE_ACTIVITY_ANALYZE_CHANNEL);
  ipcMain.handle(USAGE_ACTIVITY_ANALYZE_CHANNEL, async (_event, request: AnalyzeUsageActivityRequest): Promise<AnalyzeUsageActivityResponse> =>
    await appServerService.analyzeUsageActivity(request));
  ipcMain.removeHandler(USAGE_ACTIVITY_OPEN_WINDOW_CHANNEL);
  ipcMain.handle(USAGE_ACTIVITY_OPEN_WINDOW_CHANNEL, (event, request?: OpenUsageActivityRequest) => {
    showUsageActivityWindow({ sourceWindow: BrowserWindow.fromWebContents(event.sender) ?? undefined },
      { provider: parseUsageLimitProvider(request?.provider) });
  });
  ipcMain.removeHandler(USAGE_ACTIVITY_OPEN_THREAD_CHANNEL);
  ipcMain.handle(USAGE_ACTIVITY_OPEN_THREAD_CHANNEL, (_event, request: WindowShowThreadRequest) =>
    requestShowThreadInPrimaryMainWindow(request));
  ipcMain.removeHandler(WINDOW_OPEN_THREAD_IN_MAIN_CHANNEL);
  // Only this machine's threads: a peer's thread opens in its own viewer.
  ipcMain.handle(WINDOW_OPEN_THREAD_IN_MAIN_CHANNEL, (_event, request: WindowShowThreadRequest) =>
    requestShowThreadInPrimaryMainWindow(request && {
      backend: request.backend,
      threadId: request.threadId,
      ...(typeof request.messageId === "string" ? { messageId: request.messageId } : {}),
      ...(typeof request.turnId === "string" ? { turnId: request.turnId } : {}),
      ...(request.focusDelegations === true ? { focusDelegations: true } : {}),
    }));
  ipcMain.removeHandler(APP_SERVER_INSPECT_TOKEN_MISER_OUTPUT_CHANNEL);
  ipcMain.handle(APP_SERVER_INSPECT_TOKEN_MISER_OUTPUT_CHANNEL,
    async (_event, request: InspectTokenMiserOutputRequest): Promise<InspectTokenMiserOutputResponse> =>
      await appServerService.inspectTokenMiserOutput(request),
  );
  ipcMain.removeHandler(APP_SERVER_ANALYZE_THREAD_TOOL_HISTORY_CHANNEL);
  ipcMain.handle(
    APP_SERVER_ANALYZE_THREAD_TOOL_HISTORY_CHANNEL,
    async (
      _event,
      request: AnalyzeThreadToolHistoryRequest,
    ): Promise<AnalyzeThreadToolHistoryResponse> =>
      await appServerService.analyzeThreadToolHistory(request),
  );
  ipcMain.removeHandler(APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL);
  ipcMain.handle(
    APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL,
    async (
      _event,
      request: GetThreadFileDiffRequest,
    ): Promise<GetThreadFileDiffResponse> => {
      const diff =
        getLiveThreadFileDiff(request.ref) ??
        getThreadReplayFileDiff(request.ref);
      return diff === undefined
        ? { omittedReason: "Diff is no longer available for this thread entry." }
        : { diff };
    },
  );
  ipcMain.removeHandler(APP_SERVER_PERSIST_THREAD_USAGE_ACTIVITY_CHANNEL);
  ipcMain.handle(
    APP_SERVER_PERSIST_THREAD_USAGE_ACTIVITY_CHANNEL,
    async (
      _event,
      request: PersistThreadUsageActivityRequest,
    ): Promise<PersistThreadUsageActivityResponse> => {
      return await appServerService.persistThreadUsageActivity(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_ARCHIVE_THREAD_CHANNEL);
  ipcMain.handle(
    APP_SERVER_ARCHIVE_THREAD_CHANNEL,
    async (
      _event,
      request: ArchiveThreadRequest,
    ): Promise<ArchiveThreadResponse> => {
      return await appServerService.archiveThread(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_RESOLVE_MISSING_CODEX_THREADS_CHANNEL);
  ipcMain.handle(
    APP_SERVER_RESOLVE_MISSING_CODEX_THREADS_CHANNEL,
    async (
      _event,
      request: ResolveMissingCodexThreadsRequest,
    ): Promise<ResolveMissingCodexThreadsResponse> => {
      return await appServerService.resolveMissingCodexThreads(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_RESTORE_THREAD_CHANNEL);
  ipcMain.handle(
    APP_SERVER_RESTORE_THREAD_CHANNEL,
    async (
      _event,
      request: RestoreThreadRequest,
    ): Promise<RestoreThreadResponse> => {
      return await appServerService.restoreThread(request);
    },
  );
  ipcMain.removeHandler(THREAD_MIGRATION_LIST_SOURCES_CHANNEL);
  ipcMain.handle(
    THREAD_MIGRATION_LIST_SOURCES_CHANNEL,
    async (): Promise<ListThreadMigrationSourcesResponse> => {
      return await appServerService.listThreadMigrationSources();
    },
  );
  ipcMain.removeHandler(THREAD_MIGRATION_LIST_SOURCE_THREADS_CHANNEL);
  ipcMain.handle(
    THREAD_MIGRATION_LIST_SOURCE_THREADS_CHANNEL,
    async (
      _event,
      request: ListThreadMigrationSourceThreadsRequest,
    ): Promise<ListThreadMigrationSourceThreadsResponse> => {
      return await appServerService.listThreadMigrationSourceThreads(request);
    },
  );
  ipcMain.removeHandler(THREAD_MIGRATION_START_CHANNEL);
  ipcMain.handle(
    THREAD_MIGRATION_START_CHANNEL,
    async (
      _event,
      request: StartThreadMigrationRequest,
    ): Promise<StartThreadMigrationResponse> => {
      return await appServerService.startThreadMigration(request);
    },
  );
  ipcMain.removeHandler(THREAD_MIGRATION_RETRY_CHANNEL);
  ipcMain.handle(
    THREAD_MIGRATION_RETRY_CHANNEL,
    async (
      _event,
      request: RetryThreadMigrationRequest,
    ): Promise<StartThreadMigrationResponse> => {
      return await appServerService.retryThreadMigration(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_ARCHIVE_WORKTREE_CHANNEL);
  ipcMain.handle(
    APP_SERVER_ARCHIVE_WORKTREE_CHANNEL,
    async (
      _event,
      request: ArchiveWorktreeRequest,
    ): Promise<ArchiveWorktreeResponse> => {
      return await appServerService.archiveWorktree(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_RESTORE_WORKTREE_CHANNEL);
  ipcMain.handle(
    APP_SERVER_RESTORE_WORKTREE_CHANNEL,
    async (
      _event,
      request: RestoreWorktreeRequest,
    ): Promise<RestoreWorktreeResponse> => {
      return await appServerService.restoreWorktree(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL);
  ipcMain.handle(
    APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL,
    async (
      _event,
      request: HandoffThreadWorkspaceRequest,
    ): Promise<HandoffThreadWorkspaceResponse> => {
      return await appServerService.handoffThreadWorkspace(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_RECREATE_THREAD_WORKTREE_CHANNEL);
  ipcMain.handle(
    APP_SERVER_RECREATE_THREAD_WORKTREE_CHANNEL,
    async (
      _event,
      request: RecreateThreadWorktreeRequest,
    ): Promise<RecreateThreadWorktreeResponse> => {
      return await appServerService.recreateThreadWorktree(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_MOVE_THREAD_TO_MAIN_CHECKOUT_CHANNEL);
  ipcMain.handle(
    APP_SERVER_MOVE_THREAD_TO_MAIN_CHECKOUT_CHANNEL,
    async (
      _event,
      request: MoveThreadToMainCheckoutRequest,
    ): Promise<MoveThreadToMainCheckoutResponse> => {
      return await appServerService.moveThreadToMainCheckout(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_READ_THREAD_WORKTREE_LOCK_CHANNEL);
  ipcMain.handle(
    APP_SERVER_READ_THREAD_WORKTREE_LOCK_CHANNEL,
    async (
      _event,
      request: ReadThreadWorktreeLockRequest,
    ): Promise<ReadThreadWorktreeLockResponse> => {
      return await appServerService.readThreadWorktreeLock(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_REMOVE_LOCKED_THREAD_WORKTREES_CHANNEL);
  ipcMain.handle(
    APP_SERVER_REMOVE_LOCKED_THREAD_WORKTREES_CHANNEL,
    async (
      _event,
      request: RemoveLockedThreadWorktreesRequest,
    ): Promise<RemoveLockedThreadWorktreesResponse> => {
      return await appServerService.removeLockedThreadWorktrees(request);
    },
  );
  ipcMain.removeHandler(APP_SERVER_RENAME_THREAD_CHANNEL);
  ipcMain.handle(
    APP_SERVER_RENAME_THREAD_CHANNEL,
    async (
      _event,
      request: RenameThreadRequest,
    ): Promise<RenameThreadResponse> => {
      return await appServerService.renameThread(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SNAPSHOT_CHANNEL);
  ipcMain.handle(NAVIGATION_SNAPSHOT_CHANNEL, async () => {
    throw new Error("Full navigation snapshots are retired. Upgrade this window and its owning instance to navigation query protocol 2.");
  });
  const collections = new LiveCollections({
    attentionOrder: localAttentionOrder,
    detailPage: readPwf3DetailPage,
    queue: readPwf3Queue, queueMode: readPwf3QueueMode, queueGeneration: readPwf3QueueGeneration,
    scopeKey: "pwf3-local", selected: readPwf3Selection,
    scheduled: readPwf3Scheduled,
    index: (signal, backend) => loadLocalNavigationQueryIndex({ signal, backend, callerReason: "collection.read", reuseSettledLive: true }),
    directoryGitStatus: readPwf3DirectoryGitStatus,
    todos: async thread => (await localThreadTodoOperations.listTodos({
      backend: thread.source, threadId: thread.id, status: "all",
    })).todos,
    dependencies: async thread => (await appServerService.manageThreadDependencies({
      action: "list", backend: thread.source, threadId: thread.id,
    })).dependencies,
    peers: () => getProjectionOwner().listVisiblePeers().map(peer => ({
      peerId: peer.instanceId, displayName: peer.label, coreFeatures: 0n,
      domainProfiles: new Map(), statusFlags: peer.status === "connected" ? 1 : 0,
    })),
  });
  ipcMain.removeHandler("pwf3:collection.read");
  ipcMain.removeHandler("pwf3:thread.describe");
  ipcMain.handle("pwf3:thread.describe", (event, bytes: Uint8Array) => {
    const target = federationWindowTargetForWebContents(event.sender);
    return describeThreadIpc(bytes, async request => target
      ? getProjectionOwner().describePwf3Thread(target, request)
      : { ok: true, value: await collections.describe(request, AbortSignal.timeout(5000)) });
  });
  ipcMain.handle("pwf3:collection.read", async (event, bytes: Uint8Array) => {
    const target = federationWindowTargetForWebContents(event.sender);
    if (target) {
      return readRemoteCollectionIpc(bytes, request => getProjectionOwner().readPwf3Collection(target, request));
    }
    return readCollectionIpc(collections, getDesktopNavigationQueryPool(), bytes);
  });
  ipcMain.removeHandler(OWNER_REQUEST_CHANNEL);
  ipcMain.handle(OWNER_REQUEST_CHANNEL, async (event, request: OwnerNavigationRequest, consumerId?: string, sentAt?: number) => {
    const query = request.method === "backend.getNavigationQueryPage" ? request.params : undefined;
    const dispatch = () => withNavigationConsumer(event, consumerId, async (token) => {
      if (request.method !== "backend.getNavigationQueryPage") return ownerNavigationTransport.request(request, token);
      const { windowPageBase, windowProjectProofView, ...query } = navigationAttentionViewLeases.qualify(event.sender.id, request.params);
      const page = await ownerNavigationTransport.request({ ...request, params: query }, token) as NavigationQueryPage;
      if (query.consumer !== "main-sidebar" || query.cursor || typeof windowPageBase !== "string") return page;
      const project = query.query.kind === "children" && query.query.directoryKey && query.federationTarget?.scope !== "remote"
        && isProjectProofCoordinate(windowProjectProofView) ? { sender: event.sender.id, view: windowProjectProofView } : undefined;
      return windowPageDeltas.encode(token, windowPageBase, page, project);
    });
    const sink = recorder;
    if (query && sink) {
      return sink.refresh("renderer.navigation", "renderer", () =>
        sink.refresh("ipc.navigation", "renderer", () =>
          listingDiagnostics.trace("ipc", { ...listingRequestFields(query), sender: event.sender.id }, dispatch)), sentAt);
    }
    return query
      ? listingDiagnostics.trace("ipc", { ...listingRequestFields(query), sender: event.sender.id }, dispatch)
      : dispatch();
  });
  ipcMain.removeHandler(NAVIGATION_ATTENTION_VIEW_RELEASE_CHANNEL);
  ipcMain.handle(NAVIGATION_ATTENTION_VIEW_RELEASE_CHANNEL, async (event, request: NavigationAttentionViewReleaseRequest) =>
    navigationAttentionViewLeases.release(event.sender.id, request));
  ipcMain.removeHandler(NAVIGATION_QUERY_RELEASE_CHANNEL);
  ipcMain.handle(NAVIGATION_QUERY_RELEASE_CHANNEL, async (event, consumerId: string) => {
    const token = JSON.stringify([event.sender.id, consumerId]);
    navigationQueryConsumersBySender.get(event.sender.id)?.delete(token);
    getDesktopNavigationQueryPool().release(token);
  });
  ipcMain.removeHandler(NAVIGATION_PROJECT_PROOF_CHANNEL);
  ipcMain.handle(NAVIGATION_PROJECT_PROOF_CHANNEL, (event, view: unknown, token: unknown) =>
    isProjectProofCoordinate(view) && isProjectProofCoordinate(token)
      ? windowPageDeltas.readProjectProof(event.sender.id, view, token) : undefined);
  ipcMain.removeHandler(NAVIGATION_REMOVE_DIRECTORY_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_MARK_DIRECTORY_SEEN_CHANNEL);
  ipcMain.handle(NAVIGATION_MARK_DIRECTORY_SEEN_CHANNEL, async (_event, request: MarkNavigationDirectorySeenRequest) =>
    appServerService.markNavigationDirectorySeen(request));
  ipcMain.handle(NAVIGATION_REMOVE_DIRECTORY_CHANNEL, async (_event, request: RemoveNavigationDirectoryRequest) =>
    appServerService.removeNavigationDirectory(request));
  ipcMain.removeHandler(NAVIGATION_SET_RESUME_STATE_CHANNEL);
  ipcMain.handle(NAVIGATION_SET_RESUME_STATE_CHANNEL, (event, state: NavigationResumeState) => {
    if (!federationWindowTargetForWebContents(event.sender)) appServerService.setNavigationResumeState(state);
  });
  ipcMain.removeHandler(NAVIGATION_SET_BROWSE_MODE_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_BROWSE_MODE_CHANNEL,
    async (
      _event,
      request: SetNavigationBrowseModeRequest,
    ): Promise<SetNavigationBrowseModeResponse> => {
      return await appServerService.setNavigationBrowseMode(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_PINNED_GROUP_COLLAPSED_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_PINNED_GROUP_COLLAPSED_CHANNEL,
    async (
      _event,
      request: SetPinnedGroupCollapsedRequest,
    ): Promise<SetPinnedGroupCollapsedResponse> => {
      return await appServerService.setPinnedGroupCollapsed(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_MARK_THREAD_SEEN_CHANNEL);
  ipcMain.handle(
    NAVIGATION_MARK_THREAD_SEEN_CHANNEL,
    async (
      _event,
      request: MarkThreadSeenRequest,
    ): Promise<MarkThreadSeenResponse> => {
      return await appServerService.markThreadSeen(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_REACTION_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_REACTION_CHANNEL,
    async (
      _event,
      request: SetThreadReactionRequest,
    ): Promise<SetThreadReactionResponse> => {
      return await appServerService.setThreadReaction(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_LOCK_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_LOCK_CHANNEL,
    async (
      _event,
      request: SetThreadLockRequest,
    ): Promise<SetThreadLockResponse> => {
      return await appServerService.setThreadLock(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_CHECKOUT_HIBERNATION_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_CHECKOUT_HIBERNATION_CHANNEL,
    async (
      _event,
      request: SetThreadCheckoutHibernationRequest,
    ): Promise<SetThreadCheckoutHibernationResponse> => {
      return await appServerService.setThreadCheckoutHibernation(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_RECENT_THREAD_LOCK_NOTES_CHANNEL);
  ipcMain.handle(
    NAVIGATION_RECENT_THREAD_LOCK_NOTES_CHANNEL,
    async (): Promise<RecentThreadLockNotesResponse> => {
      return await appServerService.listRecentThreadLockNotes();
    },
  );
  ipcMain.removeHandler(NAVIGATION_REMEMBER_THREAD_LOCK_NOTE_CHANNEL);
  ipcMain.handle(
    NAVIGATION_REMEMBER_THREAD_LOCK_NOTE_CHANNEL,
    async (
      _event,
      request: ThreadLockNoteRequest,
    ): Promise<RecentThreadLockNotesResponse> => {
      return await appServerService.rememberThreadLockNote(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_FORGET_THREAD_LOCK_NOTE_CHANNEL);
  ipcMain.handle(
    NAVIGATION_FORGET_THREAD_LOCK_NOTE_CHANNEL,
    async (
      _event,
      request: ThreadLockNoteRequest,
    ): Promise<RecentThreadLockNotesResponse> => {
      return await appServerService.forgetThreadLockNote(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_TOOL_INCIDENT_NOTICE_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_TOOL_INCIDENT_NOTICE_CHANNEL,
    async (
      _event,
      request: SetThreadToolIncidentNoticeRequest,
    ): Promise<SetThreadToolIncidentNoticeResponse> => {
      return await appServerService.setThreadToolIncidentNotice(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_PENDING_THREAD_SPEND_ALERTS_CHANNEL);
  ipcMain.handle(NAVIGATION_PENDING_THREAD_SPEND_ALERTS_CHANNEL, async (_event, request: ListPendingThreadSpendAlertsRequest) =>
    appServerService.listPendingThreadSpendAlerts(request));
  ipcMain.removeHandler(NAVIGATION_ACKNOWLEDGE_THREAD_SPEND_ALERT_CHANNEL);
  ipcMain.handle(
    NAVIGATION_ACKNOWLEDGE_THREAD_SPEND_ALERT_CHANNEL,
    async (
      _event,
      request: AcknowledgeThreadSpendAlertRequest,
    ): Promise<AcknowledgeThreadSpendAlertResponse> => {
      return await appServerService.acknowledgeThreadSpendAlert(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_CONTINUE_THREAD_ENVIRONMENT_STARTUP_CHANNEL);
  ipcMain.handle(
    NAVIGATION_CONTINUE_THREAD_ENVIRONMENT_STARTUP_CHANNEL,
    async (_event, request: ContinueThreadEnvironmentStartupRequest): Promise<ContinueThreadEnvironmentStartupResponse> =>
      await appServerService.continueThreadEnvironmentStartup(request),
  );
  ipcMain.removeHandler(NAVIGATION_ACKNOWLEDGE_THREAD_ENVIRONMENT_FAILURE_CHANNEL);
  ipcMain.handle(
    NAVIGATION_ACKNOWLEDGE_THREAD_ENVIRONMENT_FAILURE_CHANNEL,
    async (
      _event,
      request: AcknowledgeThreadEnvironmentFailureRequest,
    ): Promise<AcknowledgeThreadEnvironmentFailureResponse> => {
      return await appServerService.acknowledgeThreadEnvironmentFailure(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_PIN_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_PIN_CHANNEL,
    async (
      _event,
      request: SetThreadPinRequest,
    ): Promise<SetThreadPinResponse> => {
      return await appServerService.setThreadPin(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_UNDO_THREAD_PLACEMENT_CHANNEL);
  ipcMain.handle(NAVIGATION_UNDO_THREAD_PLACEMENT_CHANNEL,
    async (_event, request: UndoThreadPlacementRequest) => await appServerService.undoThreadPlacement(request));
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_SETTLED_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_SETTLED_CHANNEL,
    async (_event, request: SetThreadSettledRequest): Promise<SetThreadSettledResponse> =>
      await appServerService.setThreadSettled(request),
  );
  ipcMain.removeHandler(NAVIGATION_SETTLE_DIRECTORY_UNPINNED_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SETTLE_DIRECTORY_UNPINNED_CHANNEL,
    async (_event, request: SettleDirectoryUnpinnedRequest): Promise<SettleDirectoryUnpinnedResponse> =>
      await appServerService.settleDirectoryUnpinned(request),
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_SNOOZE_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_SNOOZE_CHANNEL,
    async (_event, request: SetThreadSnoozeRequest): Promise<SetThreadSnoozeResponse> =>
      await appServerService.setThreadSnooze(request),
  );
  ipcMain.removeHandler(AGENT_MEMORY_CHANNEL);
  ipcMain.handle(
    AGENT_MEMORY_CHANNEL,
    async (_event, request: AgentMemoryRequest): Promise<AgentMemoryResult> =>
      await appServerService.accessAgentMemory(request),
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_AGENT_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_AGENT_CHANNEL,
    async (
      _event,
      request: SetThreadAgentRequest,
    ): Promise<SetThreadAgentResponse> => {
      return await appServerService.setThreadAgent(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_TOKEN_MISER_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_TOKEN_MISER_CHANNEL,
    async (
      _event,
      request: SetThreadTokenMiserRequest,
    ): Promise<SetThreadTokenMiserResponse> => {
      return await appServerService.setThreadTokenMiser(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_MONITOR_JOB_SUGGESTIONS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_MONITOR_JOB_SUGGESTIONS_CHANNEL,
    async (
      _event,
      request: SetThreadMonitorJobSuggestionsRequest,
    ): Promise<SetThreadMonitorJobSuggestionsResponse> => {
      return await appServerService.setThreadMonitorJobSuggestions(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_JOB_MONITOR_CREATION_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_JOB_MONITOR_CREATION_CHANNEL,
    async (
      event,
      request: SetThreadJobMonitorCreationRequest,
    ): Promise<SetThreadJobMonitorCreationResponse> => {
      if (typeof request?.backend === "string" && isAcpBackendId(request.backend)
        && isFederationWindowWebContents(event.sender)) {
        throw new Error("Change Job Monitors for an ACP thread in a local window on its owning instance.");
      }
      return await appServerService.setThreadJobMonitorCreation(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_REORDER_THREAD_PINS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_REORDER_THREAD_PINS_CHANNEL,
    async (
      _event,
      request: ReorderThreadPinsRequest,
    ): Promise<ReorderThreadPinsResponse> => {
      return await appServerService.reorderThreadPins(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL);
  ipcMain.handle(
    NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL,
    async (_event, request: HasRemoteThreadPinRequest): Promise<boolean> =>
      await appServerService.hasRemoteThreadPin(request),
  );
  ipcMain.handle(
    NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL,
    async (
      _event,
      request: AddRemoteThreadPinRequest,
    ): Promise<AddRemoteThreadPinResponse> => {
      return await appServerService.addRemoteThreadPin(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_REMOVE_REMOTE_THREAD_PIN_CHANNEL);
  ipcMain.handle(
    NAVIGATION_REMOVE_REMOTE_THREAD_PIN_CHANNEL,
    async (
      _event,
      request: RemoveRemoteThreadPinRequest,
    ): Promise<RemoveRemoteThreadPinResponse> => {
      return await appServerService.removeRemoteThreadPin(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_REMOTE_THREAD_LOCAL_PIN_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_REMOTE_THREAD_LOCAL_PIN_CHANNEL,
    async (
      _event,
      request: SetRemoteThreadLocalPinRequest,
    ): Promise<SetRemoteThreadLocalPinResponse> => {
      return await appServerService.setRemoteThreadLocalPin(request);
    },
  );
  ipcMain.removeHandler(FEDERATION_JUMP_SEARCH_CHANNEL);
  ipcMain.handle(
    FEDERATION_JUMP_SEARCH_CHANNEL,
    async (
      event,
      requestId: number,
      request: FederationJumpSearchRequest,
    ): Promise<FederationJumpSearchResponse> => {
      return await appServerService.jumpSearchRemoteThreads(
        request,
        (progress) => {
          // Search progress belongs to this invoke, not the global window
          // event bus. The request id disambiguates overlapping searches in
          // the same renderer; event.sender keeps it out of every other one.
          if (!event.sender?.isDestroyed?.()) {
            event.sender?.send?.(FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL, {
              requestId,
              progress,
            });
          }
        },
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_PARENT_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_THREAD_PARENT_CHANNEL,
    async (
      _event,
      request: SetThreadParentRequest,
    ): Promise<SetThreadParentResponse> => {
      return await appServerService.setThreadParent(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_UPDATE_SUBTHREAD_ORDER_CHANNEL);
  ipcMain.handle(
    NAVIGATION_UPDATE_SUBTHREAD_ORDER_CHANNEL,
    async (
      _event,
      request: UpdateSubthreadOrderRequest,
    ): Promise<UpdateSubthreadOrderResponse> => {
      return await appServerService.updateSubthreadOrder(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_SUBTHREADS_COLLAPSED_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_SUBTHREADS_COLLAPSED_CHANNEL,
    async (
      _event,
      request: SetSubthreadsCollapsedRequest,
    ): Promise<SetSubthreadsCollapsedResponse> => {
      return await appServerService.setSubthreadsCollapsed(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_DIRECTORY_PIN_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_DIRECTORY_PIN_CHANNEL,
    async (
      _event,
      request: SetDirectoryPinRequest,
    ): Promise<SetDirectoryPinResponse> => {
      return await appServerService.setDirectoryPin(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_REORDER_DIRECTORY_PINS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_REORDER_DIRECTORY_PINS_CHANNEL,
    async (
      _event,
      request: ReorderDirectoryPinsRequest,
    ): Promise<ReorderDirectoryPinsResponse> => {
      return await appServerService.reorderDirectoryPins(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_DIRECTORY_THREADS_COLLAPSED_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_DIRECTORY_THREADS_COLLAPSED_CHANNEL,
    async (
      _event,
      request: SetDirectoryThreadsCollapsedRequest,
    ): Promise<SetDirectoryThreadsCollapsedResponse> => {
      return await appServerService.setDirectoryThreadsCollapsed(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_PROJECT_FORGE_AUTOMATION_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_PROJECT_FORGE_AUTOMATION_CHANNEL,
    async (
      event,
      request: SetProjectForgeAutomationRequest,
    ): Promise<SetProjectForgeAutomationResponse> => {
      return await appServerService.setProjectForgeAutomation(
        withProjectForgeWindowOwner(event, request),
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_LIST_PROJECT_HELD_WAKEUPS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_LIST_PROJECT_HELD_WAKEUPS_CHANNEL,
    async (
      event,
      request: ListProjectHeldWakeupsRequest,
    ): Promise<ListProjectHeldWakeupsResponse> => {
      return await appServerService.listProjectHeldWakeups(
        withProjectForgeWindowOwner(event, request),
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_RESOLVE_PROJECT_HELD_WAKEUPS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_RESOLVE_PROJECT_HELD_WAKEUPS_CHANNEL,
    async (
      event,
      request: ResolveProjectHeldWakeupsRequest,
    ): Promise<ResolveProjectHeldWakeupsResponse> => {
      return await appServerService.resolveProjectHeldWakeups(
        withProjectForgeWindowOwner(event, request),
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_REFRESH_THREAD_PRS_CHANNEL,
    async (
      event,
      request: RefreshThreadPullRequestsRequest,
    ): Promise<RefreshThreadPullRequestsResponse> => {
      // Defense in depth behind renderer target stamping: a remote window's
      // lookup must be routed to the owning instance. Running an untargeted
      // lookup here would use this machine's checkout and GitHub credentials.
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "PR lookups for remote threads must target the owning instance.",
        );
      }
      return await timeStartupProfileOperation({
        type: "ipc-main:refreshThreadPullRequests",
        detail: {
          backend: request.backend ?? null,
          directoryPathCount: request.directoryPaths.length,
          threadId: request.threadId,
          trigger: request.trigger ?? null,
        },
        operation: async () =>
          await appServerService.refreshThreadPullRequests(request),
      });
    },
  );
  ipcMain.removeHandler(NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL);
  ipcMain.handle(
    NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL,
    async (
      event,
      request: RefreshThreadGitWorkingStateRequest,
    ): Promise<RefreshThreadGitWorkingStateResponse> => {
      // A remote window's refresh must name the owner. Running it untargeted
      // here would probe a path on this machine instead of the owner's.
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Git working-state refreshes for remote threads run on the owning instance.",
        );
      }
      return await appServerService.refreshThreadGitWorkingState(request);
    },
  );
  ipcMain.removeHandler(TRANSCRIPT_SET_PULL_REQUESTS_CHANNEL);
  ipcMain.handle(
    TRANSCRIPT_SET_PULL_REQUESTS_CHANNEL,
    (event, request: SetTranscriptPullRequestsRequest): TranscriptPullRequestStatuses => {
      const sender = event.sender;
      if (
        !Array.isArray(request?.updates)
        || !Array.isArray(request.removedUrls)
        || request.updates.some((item) => typeof item?.url !== "string" || typeof item?.visible !== "boolean")
        || request.removedUrls.some((url) => typeof url !== "string")
      ) throw new Error("Invalid transcript PR subscriptions");
      if (!transcriptPrCleanupSenderIds.has(sender.id)) {
        transcriptPrCleanupSenderIds.add(sender.id);
        const clear = (): void => appServerService.clearTranscriptPullRequestsForSender(sender.id);
        sender.on("render-process-gone", clear);
        sender.on("did-start-loading", clear);
        sender.once("destroyed", () => {
          transcriptPrCleanupSenderIds.delete(sender.id);
          clear();
        });
      }
      return appServerService.setTranscriptPullRequests(request, sender.id, (statuses) => {
        if (!sender.isDestroyed()) sender.send(TRANSCRIPT_PULL_REQUEST_STATUSES_CHANNEL, statuses);
      });
    },
  );
  ipcMain.removeHandler(TRANSCRIPT_SET_FORGE_REFERENCES_CHANNEL);
  ipcMain.handle(
    TRANSCRIPT_SET_FORGE_REFERENCES_CHANNEL,
    (event, request: SetTranscriptForgeReferencesRequest): TranscriptForgeReferenceStatuses => {
      const sender = event.sender;
      if (
        !Array.isArray(request?.updates)
        || !Array.isArray(request.removedUrls)
        || request.updates.some((item) => typeof item?.url !== "string" || typeof item?.visible !== "boolean")
        || request.removedUrls.some((url) => typeof url !== "string")
      ) throw new Error("Invalid transcript forge reference subscriptions");
      // The PR handler's cleanup clears both kinds of subscription.
      if (!transcriptPrCleanupSenderIds.has(sender.id)) {
        transcriptPrCleanupSenderIds.add(sender.id);
        const clear = (): void => appServerService.clearTranscriptPullRequestsForSender(sender.id);
        sender.on("render-process-gone", clear);
        sender.on("did-start-loading", clear);
        sender.once("destroyed", () => {
          transcriptPrCleanupSenderIds.delete(sender.id);
          clear();
        });
      }
      return appServerService.setTranscriptForgeReferences(request, sender.id, (statuses) => {
        if (!sender.isDestroyed()) sender.send(TRANSCRIPT_FORGE_REFERENCE_STATUSES_CHANNEL, statuses);
      });
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_PR_POLLING_FOCUS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_PR_POLLING_FOCUS_CHANNEL,
    async (event, request: SetPullRequestPollingFocusRequest): Promise<void> => {
      // A federation window's selection is a remote thread key — it would
      // never match a local poll target, so don't track it at all.
      if (isFederationWindowWebContents(event?.sender)) {
        return;
      }
      const sender = event?.sender;
      if (!sender) {
        appServerService.setPullRequestPollingFocus(request);
        return;
      }
      appServerService.setPullRequestPollingFocus(request, sender.id);
      // Focus entries are per-window; reap this window's entry when it
      // closes so its threads fall back out of the fast tier.
      if (!prPollingFocusCleanupSenderIds.has(sender.id)) {
        prPollingFocusCleanupSenderIds.add(sender.id);
        sender.once("destroyed", () => {
          prPollingFocusCleanupSenderIds.delete(sender.id);
          appServerService.clearPullRequestPollingFocusForSender(sender.id);
        });
      }
    },
  );
  ipcMain.removeHandler(NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL);
  ipcMain.handle(
    NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL,
    async (): Promise<void> => {
      // The renderer's `online` event is the app's one network-return signal.
      getDesktopMessagingRuntime().retryFailedStartsNow();
      await appServerService.probePullRequestPollingAfterReconnect();
    },
  );
  ipcMain.removeHandler(NAVIGATION_DETACH_THREAD_PR_CHANNEL);
  ipcMain.handle(
    NAVIGATION_DETACH_THREAD_PR_CHANNEL,
    async (
      event,
      request: DetachThreadPullRequestRequest,
    ): Promise<DetachThreadPullRequestResponse> => {
      // Defense in depth behind renderer stamping: a federation window's
      // detach must carry a remote target so it routes to the owning
      // instance instead of polluting this machine's overlay store.
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Detaching a pull request for a remote thread must target the owning instance.",
        );
      }
      return await appServerService.detachThreadPullRequest(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL);
  ipcMain.handle(
    NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL,
    async (
      _event,
      request: RefreshDirectoryGitStatusesRequest,
    ): Promise<RefreshDirectoryGitStatusesResponse> => {
      return await timeStartupProfileOperation({
        type: "ipc-main:refreshDirectoryGitStatuses",
        detail: {
          force: Boolean(request.force),
          keyCount: request.directoryKeys.length,
        },
        operation: async () =>
          await appServerService.refreshDirectoryGitStatusesForKeys(request),
      });
    },
  );
  ipcMain.removeHandler(NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL);
  ipcMain.handle(
    NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL,
    async (
      _event,
      request: ResolveEditCommitStatesRequest,
    ): Promise<ResolveEditCommitStatesResponse> => {
      return await appServerService.resolveEditCommitStates(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_LIST_WORKTREE_OTHER_CHANGES_CHANNEL);
  ipcMain.handle(
    NAVIGATION_LIST_WORKTREE_OTHER_CHANGES_CHANNEL,
    async (
      _event,
      request: ListWorktreeOtherChangesRequest,
    ): Promise<ListWorktreeOtherChangesResponse> => {
      return await appServerService.listWorktreeOtherChanges(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_GET_WORKTREE_OTHER_CHANGE_DIFF_CHANNEL);
  ipcMain.handle(
    NAVIGATION_GET_WORKTREE_OTHER_CHANGE_DIFF_CHANNEL,
    async (
      _event,
      request: GetWorktreeOtherChangeDiffRequest,
    ): Promise<GetWorktreeOtherChangeDiffResponse> => {
      return await appServerService.getWorktreeOtherChangeDiff(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL,
    async (
      event,
      request: ListWorktreeUnpublishedCommitsRequest,
    ): Promise<ListWorktreeUnpublishedCommitsResponse> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Unpublished commit reads for a remote thread must target the owning instance.",
        );
      }
      return await appServerService.listWorktreeUnpublishedCommits(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL);
  ipcMain.handle(
    NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL,
    async (
      event,
      request: GetWorktreeUnpublishedCommitDiffRequest,
    ): Promise<GetWorktreeUnpublishedCommitDiffResponse> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Unpublished commit reads for a remote thread must target the owning instance.",
        );
      }
      return await appServerService.getWorktreeUnpublishedCommitDiff(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_READ_WORKTREE_IMAGE_CHANNEL);
  ipcMain.handle(
    NAVIGATION_READ_WORKTREE_IMAGE_CHANNEL,
    async (
      event,
      request: ReadWorktreeImageRequest,
    ): Promise<ReadWorktreeImageResponse> => {
      // Image bytes are read from this machine's disk only. A remote thread's
      // worktree path names a directory on its owner, never on the viewer.
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("Worktree image reads are not available for remote threads.");
      }
      return await appServerService.readWorktreeImage(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_GET_GH_STATUS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_GET_GH_STATUS_CHANNEL,
    async (_event, request: GetGhStatusRequest | undefined): Promise<GhStatus> => {
      return await timeStartupProfileOperation({
        type: "ipc-main:getGhStatus",
        operation: async () => await appServerService.getGhStatus(request ?? {}),
      });
    },
  );
  ipcMain.removeHandler(NAVIGATION_GET_GLAB_STATUS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_GET_GLAB_STATUS_CHANNEL,
    async (_event, request: GetGlabStatusRequest | undefined): Promise<GlabStatus> => {
      return await timeStartupProfileOperation({
        type: "ipc-main:getGlabStatus",
        operation: async () => await appServerService.getGlabStatus(request ?? {}),
      });
    },
  );
  ipcMain.removeHandler(NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL);
  ipcMain.handle(
    NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL,
    async (
      event,
      request: EnsureDirectoryLaunchpadRequest,
    ): Promise<EnsureDirectoryLaunchpadResponse> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Remote launchpads must load filesystem metadata from the owning instance.",
        );
      }
      return await appServerService.ensureDirectoryLaunchpad(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL);
  ipcMain.handle(
    NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL,
    async (
      event,
      request: UpdateDirectoryLaunchpadRequest,
    ): Promise<UpdateDirectoryLaunchpadResponse> => {
      return await appServerService.updateDirectoryLaunchpad(
        withLaunchpadWindowOwner(event, request),
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL);
  ipcMain.handle(
    NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL,
    async (
      _event,
      request: SetEligibleThreadsPrAutoDispatchRequest,
    ): Promise<SetEligibleThreadsPrAutoDispatchResponse> => {
      return await appServerService.setEligibleThreadsPrAutoDispatch(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL);
  ipcMain.handle(
    NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL,
    async (
      event,
      request: ResetDirectoryLaunchpadRequest,
    ): Promise<ResetDirectoryLaunchpadResponse> => {
      return await appServerService.resetDirectoryLaunchpad(
        withLaunchpadWindowOwner(event, request),
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL);
  ipcMain.handle(
    NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL,
    async (event): Promise<PickDirectoryFromDiskResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { canceled: true };
      }
      // Find the window that dispatched the IPC so the system "Choose
      // folder" dialog anchors to it as a sheet on macOS. Falls back to
      // the focused window inside `pickDirectoryFromDisk`.
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      return await appServerService.pickDirectoryFromDisk(
        senderWindow ?? undefined,
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_PICK_FILE_FROM_DISK_CHANNEL);
  ipcMain.handle(
    NAVIGATION_PICK_FILE_FROM_DISK_CHANNEL,
    async (event): Promise<PickFileFromDiskResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { canceled: true };
      }
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      return await appServerService.pickFileFromDisk(
        senderWindow ?? undefined,
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_PICK_REFERENCE_FROM_DISK_CHANNEL);
  ipcMain.handle(
    NAVIGATION_PICK_REFERENCE_FROM_DISK_CHANNEL,
    async (event): Promise<PickReferenceFromDiskResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { canceled: true };
      }
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      return await appServerService.pickReferenceFromDisk(
        senderWindow ?? undefined,
      );
    },
  );
  ipcMain.removeHandler(NAVIGATION_INSPECT_PDF_REFERENCE_PATHS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_INSPECT_PDF_REFERENCE_PATHS_CHANNEL,
    async (
      event,
      request: InspectPdfReferencePathsRequest,
    ): Promise<InspectPdfReferencePathsResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "Remote file references cannot be inspected on the viewing instance.",
        );
      }
      return inspectPdfReferencePaths(request.paths ?? []);
    },
  );
  ipcMain.removeHandler(NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL);
  ipcMain.handle(
    NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL,
    async (
      event,
      request: RenderComposerPdfPreviewRequest,
    ): Promise<RenderComposerPdfPreviewResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "Remote file previews cannot be rendered on the viewing instance.",
        );
      }
      return await renderExplicitComposerPdfPreview(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_READ_TRANSCRIPT_AUDIO_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_RENDER_TRANSCRIPT_PDF_COVER_CHANNEL);
  ipcMain.handle(NAVIGATION_READ_TRANSCRIPT_AUDIO_CHANNEL, async (event, request: ReadTranscriptAudioRequest) => {
    if (request?.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
      return await getProjectionOwner().remoteBackend(request.federationTarget).readTranscriptAudio(request);
    }
    if (isFederationWindowWebContents(event?.sender)) throw new Error("Audio must be read on its owner.");
    return await readRetainedTranscriptAudio(request);
  });
  ipcMain.handle(
    NAVIGATION_RENDER_TRANSCRIPT_PDF_COVER_CHANNEL,
    async (
      event,
      request: RenderTranscriptPdfCoverRequest,
    ): Promise<RenderTranscriptPdfCoverResponse> => {
      // The retained copy lives with the thread's owner, so a peer thread's
      // cover is rendered there.
      if (request?.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
        return await getProjectionOwner()
          .remoteBackend(request.federationTarget)
          .renderTranscriptPdfCover({ path: request.path });
      }
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "Remote attachment covers cannot be rendered on the viewing instance.",
        );
      }
      return await renderRetainedTranscriptPdfCover(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_OPEN_TRANSCRIPT_PDF_CHANNEL);
  ipcMain.handle(
    NAVIGATION_OPEN_TRANSCRIPT_PDF_CHANNEL,
    async (
      event,
      request: OpenTranscriptPdfRequest,
    ): Promise<OpenTranscriptPdfResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "Remote attachments cannot be opened on the viewing instance.",
        );
      }
      // The path comes from transcript data: open only a retained PDF, so a
      // chip can never launch an app or run a script through the default
      // handler.
      const resolved = await resolveRetainedTranscriptPdf(request);
      const error = await openPath(resolved);
      return error ? { opened: false, error } : { opened: true };
    },
  );
  ipcMain.removeHandler(NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL);
  ipcMain.handle(
    NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL,
    async (
      event,
      request: ReadTranscriptPdfRequest,
    ): Promise<ReadTranscriptPdfResponse> => {
      // The retained copy lives with the thread's owner, so a peer thread's
      // PDF bytes are fetched from there in bounded chunks. Cancel remaining
      // chunks if the Files window closes mid-transfer.
      if (request?.federationTarget && isRemoteFederationTarget(request.federationTarget)) {
        const controller = new AbortController();
        const sender = event?.sender;
        const onDestroyed = () => controller.abort(new Error("PDF viewer window closed."));
        sender?.once?.("destroyed", onDestroyed);
        try {
          return await getProjectionOwner()
            .remoteBackend(request.federationTarget)
            .readTranscriptPdfBytes(
              { path: request.path },
              { signal: controller.signal },
            );
        } finally {
          sender?.off?.("destroyed", onDestroyed);
        }
      }
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "Remote attachments cannot be read on the viewing instance.",
        );
      }
      return await readRetainedTranscriptPdf(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_LIST_RECENT_FILE_REFERENCES_CHANNEL);
  ipcMain.handle(
    NAVIGATION_LIST_RECENT_FILE_REFERENCES_CHANNEL,
    async (
      event,
      request: ListRecentFileReferencesRequest = {},
    ): Promise<ListRecentFileReferencesResponse> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Remote recent files must be loaded from the owning instance.",
        );
      }
      return await appServerService.listRecentFileReferences(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_RECORD_RECENT_FILE_REFERENCES_CHANNEL);
  ipcMain.handle(
    NAVIGATION_RECORD_RECENT_FILE_REFERENCES_CHANNEL,
    async (
      event,
      request: RecordRecentFileReferencesRequest,
    ): Promise<void> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Remote recent files must be recorded on the owning instance.",
        );
      }
      await appServerService.recordRecentFileReferences(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_LIST_MODEL_SETTINGS_RECENTS_CHANNEL);
  ipcMain.handle(
    NAVIGATION_LIST_MODEL_SETTINGS_RECENTS_CHANNEL,
    async (
      event,
      request: ListModelSettingsRecentsRequest,
    ): Promise<ListModelSettingsRecentsResponse> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Remote model settings recents must be loaded from the owning instance.",
        );
      }
      return await appServerService.listModelSettingsRecents(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_RECORD_MODEL_SETTINGS_RECENT_CHANNEL);
  ipcMain.handle(
    NAVIGATION_RECORD_MODEL_SETTINGS_RECENT_CHANNEL,
    async (
      event,
      request: RecordModelSettingsRecentRequest,
    ): Promise<void> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Remote model settings recents must be recorded on the owning instance.",
        );
      }
      await appServerService.recordModelSettingsRecent(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL);
  ipcMain.handle(
    NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL,
    async (
      event,
      request: RegisterDirectoryFromDiskRequest,
    ): Promise<RegisterDirectoryFromDiskResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "Remote windows cannot register directories from the viewing instance.",
        );
      }
      return await appServerService.registerDirectoryFromDisk(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL);
  ipcMain.handle(
    NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL,
    async (
      event,
      request: AttachDirectoryToThreadRequest,
    ): Promise<AttachDirectoryToThreadResponse> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(
          request.federationTarget
          && isRemoteFederationTarget(request.federationTarget)
        )
      ) {
        throw new Error(
          "Remote directory attachments must target the owning instance.",
        );
      }
      return await appServerService.attachDirectoryToThread(request);
    },
  );
  ipcMain.removeHandler(NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL);
  ipcMain.handle(
    NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL,
    async (
      event,
      request: DetachDirectoryFromThreadRequest,
    ): Promise<DetachDirectoryFromThreadResponse> => {
      if (
        isFederationWindowWebContents(event?.sender)
        && !(request.federationTarget && isRemoteFederationTarget(request.federationTarget))
      ) {
        throw new Error("Remote directory detachments must target the owning instance.");
      }
      return await appServerService.detachDirectoryFromThread(request);
    },
  );
}

function registerRendererMetrics(): void {
  setRecordingListener(active => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send("observability:active", active);
    }
  });
  ipcMain.removeHandler("observability:batch");
  ipcMain.handle("observability:batch", (event, batch?: unknown) => {
    if (batch === undefined) return Boolean(recorder);
    if (!recorder || !isRendererBatch(batch)) return false;
    const sender = event.sender;
    const id = sender.id;
    if (!observedWindows.has(sender)) {
      observedWindows.add(sender);
      sender.once("destroyed", () => recorder?.renderer(id));
    }
    recorder.renderer(id, batch);
    return true;
  });
}

const observedWindows = new WeakSet<Electron.WebContents>();

export async function disposeAppServerIpcHandlers(): Promise<void> {
  setRecordingListener(undefined);
  ipcMain.removeHandler("observability:batch");
  disposeFactoryIpcHandlers();
  ipcMain.removeHandler(NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL);
  ipcMain.removeHandler(THREAD_DEPENDENCIES_CHANNEL);
  ipcMain.removeHandler(THREAD_PR_WATCHES_CHANNEL);
  ipcMain.removeHandler(PULL_REQUEST_ARTIFACTS_LIST_CHANNEL);
  ipcMain.removeHandler(PULL_REQUEST_ARTIFACTS_PUBLISH_REVIEW_CHANNEL);
  ipcMain.removeHandler(THREAD_PENDING_WAKES_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_ATTENTION_VIEW_RELEASE_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_MARK_DIRECTORY_SEEN_CHANNEL);
  await navigationAttentionViewLeases.dispose();
  ipcMain.removeHandler(NAVIGATION_QUERY_RELEASE_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_PROJECT_PROOF_CHANNEL);
  const pool = getDesktopNavigationQueryPool();
  for (const consumers of navigationQueryConsumersBySender.values()) {
    for (const token of consumers) pool.release(token);
  }
  navigationQueryConsumersBySender.clear();
  ipcMain.removeHandler(GITHUB_PR_AUTHENTICATION_FAILURE_ACK_CHANNEL);
  ipcMain.removeHandler(BUNDLED_GIT_LFS_ADVISORY_ACK_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_LIST_SKILLS_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_LIST_THREADS_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_READ_THREAD_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_INSPECT_TOKEN_MISER_OUTPUT_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_ANALYZE_THREAD_TOOL_HISTORY_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_PERSIST_THREAD_USAGE_ACTIVITY_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_ARCHIVE_THREAD_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_RESOLVE_MISSING_CODEX_THREADS_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_UNDO_THREAD_PLACEMENT_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_RESTORE_THREAD_CHANNEL);
  ipcMain.removeHandler(THREAD_MIGRATION_LIST_SOURCES_CHANNEL);
  ipcMain.removeHandler(THREAD_MIGRATION_LIST_SOURCE_THREADS_CHANNEL);
  ipcMain.removeHandler(THREAD_MIGRATION_START_CHANNEL);
  ipcMain.removeHandler(THREAD_MIGRATION_RETRY_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_ARCHIVE_WORKTREE_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_RESTORE_WORKTREE_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_RECREATE_THREAD_WORKTREE_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_MOVE_THREAD_TO_MAIN_CHECKOUT_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_RENAME_THREAD_CHANNEL);
  ipcMain.removeHandler(THREAD_SEARCH_CHANNEL);
  ipcMain.removeHandler(THREAD_SEARCH_CANCEL_CHANNEL);
  for (const controller of threadSearchControllers.values()) controller.abort(new Error("Search service stopped."));
  threadSearchControllers.clear();
  ipcMain.removeHandler(NAVIGATION_SNAPSHOT_CHANNEL);
  ipcMain.removeHandler("pwf3:collection.read");
  ipcMain.removeHandler("pwf3:thread.describe");
  ipcMain.removeHandler(OWNER_REQUEST_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_REMOVE_DIRECTORY_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_SET_BROWSE_MODE_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_SET_RESUME_STATE_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_SET_PINNED_GROUP_COLLAPSED_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_MARK_THREAD_SEEN_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_REACTION_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_CHECKOUT_HIBERNATION_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_LOCK_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_RECENT_THREAD_LOCK_NOTES_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_REMEMBER_THREAD_LOCK_NOTE_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_FORGET_THREAD_LOCK_NOTE_CHANNEL);
  ipcMain.removeHandler(AGENT_MEMORY_CHANNEL);
  ipcMain.removeHandler(SCRIPT_WORKBENCH_CHANNEL);
  ipcMain.removeHandler(AGENT_PRESETS_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_SET_THREAD_AGENT_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL);
  ipcMain.removeHandler(TRANSCRIPT_SET_PULL_REQUESTS_CHANNEL);
  ipcMain.removeHandler(TRANSCRIPT_SET_FORGE_REFERENCES_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_DETACH_THREAD_PR_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_LIST_WORKTREE_OTHER_CHANGES_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_GET_WORKTREE_OTHER_CHANGE_DIFF_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_READ_WORKTREE_IMAGE_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_GET_GLAB_STATUS_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_GET_GH_STATUS_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_READ_TRANSCRIPT_AUDIO_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_RENDER_TRANSCRIPT_PDF_COVER_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_OPEN_TRANSCRIPT_PDF_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL);
  unregisterThreadMaintenanceIpc();
  unregisterWorktreeReflinkIpc();
  unregisterProjectForgeLinksIpc();
  unregisterThreadGitActionsIpc();
  ipcMain.removeHandler(NAVIGATION_SET_PROJECT_CHECKOUT_GROUP_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_PREFLIGHT_MOVE_PROJECT_CHANNEL);
  ipcMain.removeHandler(NAVIGATION_MOVE_PROJECT_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_GET_CODEX_RESTART_STATUS_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_RESTART_CODEX_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_GET_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL);
  ipcMain.removeHandler(APP_SERVER_DISMISS_AUTOMATIC_ARCHIVE_RETIRED_NOTICE_CHANNEL);
}

export { APP_SERVER_LIST_THREADS_CHANNEL };
