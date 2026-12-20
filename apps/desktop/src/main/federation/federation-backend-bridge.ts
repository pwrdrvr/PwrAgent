import type { CommandTag, Dispatch, DomainRead, Lookup, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import type { QueryResult } from "../app-server/pwf3-domain-dispatch";
import type { AgentMemoryRequest, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import {
  pickFederatedForkThreadIngress,
  pickFederatedReplaceQueuedMessageIngress,
  pickFederatedStartThreadIngress,
  pickFederatedStartTurnIngress,
  pickFederatedSteerTurnIngress,
  type FederationReplaceQueuedMessageRequest,
  type FederationStartTurnRequest,
  type FederationWireTurnInputItem,
} from "./federation-turn-ingress";
export {
  FEDERATION_FORK_THREAD_INGRESS_POLICY,
  FEDERATION_REPLACE_QUEUED_MESSAGE_INGRESS_POLICY,
  FEDERATION_START_THREAD_INGRESS_POLICY,
  FEDERATION_START_TURN_INGRESS_POLICY,
  FEDERATION_STEER_TURN_INGRESS_POLICY,
  pickFederatedForkThreadIngress,
  pickFederatedReplaceQueuedMessageIngress,
  pickFederatedStartThreadIngress,
  pickFederatedStartTurnIngress,
  pickFederatedSteerTurnIngress,
  type FederationReplaceQueuedMessageIngressFieldPolicy,
  type FederationReplaceQueuedMessageRequest,
  type FederationStartTurnIngressFieldPolicy,
  type FederationStartTurnRequest,
  type FederationStripOrForwardPolicy,
  type FederationTurnInputBlobReference,
  type FederationWireTurnInputItem,
} from "./federation-turn-ingress";
import { isAgentMemoryRead } from "@pwragent/shared/contracts/agent-memory";
import { registerNavigationBackendHandlers, type NavigationBackendOperations } from "./federation-navigation-handlers";
import { startTurnInputOutcome, steerInputOutcome, type TurnInputOutcome } from "./turn-input-viewers";
import type {
  ManageThreadDependenciesRequest,
  ManageThreadDependenciesResponse,
} from "@pwragent/shared/contracts/thread-dependencies";
import {
  readSetThreadSettledRequest,
  readUndoThreadPlacementTokens,
  type UndoThreadPlacementResponse,
  readSettleDirectoryUnpinnedRequest,
  type SetThreadSettledRequest,
  type SetThreadSettledResponse,
  type SettleDirectoryUnpinnedRequest,
  type SettleDirectoryUnpinnedResponse,
} from "@pwragent/shared/contracts/thread-settle";
import {
  readSetThreadSnoozeRequest,
  type SetThreadSnoozeRequest,
  type SetThreadSnoozeResponse,
} from "@pwragent/shared/contracts/thread-snooze";
import { authenticateMessageOrigin, type ResolvedSourceInstance } from "@pwragent/federation/federation-message-origin";
import { resolveTurnInputSource, type TurnInputSource } from "@pwragent/owner-core/turn-input-source";
import {
  FEDERATION_BACKEND_METHODS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  federationReviewRoute,
  type FederationBackendMethod,
} from "@pwragent/federation/federation-backend-methods";
import type {
  LaunchpadCreationRequest,
  LaunchpadCreationResponse,
  ReadTranscriptPdfRequest,
  ReadTranscriptPdfResponse,
  RenderTranscriptPdfCoverRequest,
  RenderTranscriptPdfCoverResponse,
} from "@pwragent/shared/contracts/agent";
import {
  MAX_TRANSCRIPT_PDF_CHUNK_BYTES,
  MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES,
  type ReadRetainedTranscriptPdfChunkRequest,
  type ReadRetainedTranscriptPdfChunkResponse,
} from "../pdf/transcript-pdf-cover";
export { authenticateMessageOrigin } from "@pwragent/federation/federation-message-origin";
import { ForgeReadError, type ForgeReadRequest } from "../pr-status/forge-tool-contract";
import { THREAD_PR_WATCHES_UNSUPPORTED_MESSAGE } from "../pr-status/thread-pr-watches-federation";
import {
  THREAD_PULL_REQUEST_MERGE_FORBIDDEN_MESSAGE,
  THREAD_PULL_REQUEST_MERGE_UNSUPPORTED_MESSAGE,
} from "../pr-status/thread-pull-request-merge-federation";
import {
  THREAD_GIT_ACTIONS_FORBIDDEN_MESSAGE,
  THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE,
} from "../app-server/thread-git-actions-federation";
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
  FactoryAdvanceLocalStepRequestPayload,
  FactoryAdvanceLocalStepResultPayload,
  FactoryOpenLocalPrRequestPayload,
  FactoryOpenLocalPrResultPayload,
  FactoryPeerLocalItemsRequest,
  FactoryPeerLocalItemsResponse,
} from "@pwragent/shared/factory-workflow";
import {
  validateFactoryPeerLocalItemsRequest,
  validateFactoryPeerPoliciesRequest,
  validateFactoryPeerProjectsRequest,
  validateFactoryPeerPrStatesRequest,
  validateFactoryRemoteAdvanceStepRequest,
  validateFactoryRemoteControlContinuationRequest,
  validateFactoryRemoteOpenPrRequest,
  validateFactorySetPeerAutopilotModeRequest,
  validateFactorySyncRefineryAssignmentRequest,
} from "../factory/factory-federation-peer";
import type {
  CommitAndPushThreadRequest,
  CommitAndPushThreadResponse,
  DraftThreadCommitMessageRequest,
  DraftThreadCommitMessageResponse,
  ReadThreadCommitPushPlanRequest,
  ReadThreadCommitPushPlanResponse,
  SwitchThreadBranchRequest,
  SwitchThreadBranchResponse,
  ThreadGitActionRefusal,
} from "@pwragent/shared/contracts/thread-git-actions";

/** A peer's PR card merge: `gh pr merge` (60s) plus merge-queue reads. */
const MERGE_THREAD_PULL_REQUEST_TIMEOUT_MS = 180_000;
// Each covers the owner's own worst case, so a viewer never reports a switch
// or a push as failed while the owner is still running it. The owner gives
// each Git read 15s and each write 120s (thread-git-actions.ts).
/** Branch-state reads (15s each), then `git switch` (120s). */
const SWITCH_THREAD_BRANCH_TIMEOUT_MS = 240_000;
/** Six reads plus two per remote, 15s each. */
const READ_THREAD_COMMIT_PUSH_PLAN_TIMEOUT_MS = 180_000;
/** The owner's Commit messages helper may take 90s; a late draft only falls back to typing one. */
const DRAFT_THREAD_COMMIT_MESSAGE_TIMEOUT_MS = 120_000;
/** The plan's reads, then `git add`, `git commit` and `git push` at 120s each. */
const COMMIT_AND_PUSH_THREAD_TIMEOUT_MS = 600_000;
import {
  HANDOFF_TO_NEW_WORKTREE_UNSUPPORTED_MESSAGE,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ListBackgroundTerminalsRequest,
  ListBackgroundTerminalsResponse,
  TerminateBackgroundTerminalRequest,
  TerminateBackgroundTerminalResponse,
} from "@pwragent/shared/contracts/background-terminals";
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
import type {
  FederationThreadPrWatchesRequestV1,
  ThreadPrWatchesResponse,
} from "@pwragent/shared/contracts/thread-pr-watches";
import type { AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ListProjectHeldWakeupsRequest,
  ListProjectHeldWakeupsResponse,
  ResolveProjectHeldWakeupsRequest,
  ResolveProjectHeldWakeupsResponse,
  SetProjectForgeAutomationRequest,
  SetProjectForgeAutomationResponse,
} from "@pwragent/shared/project-forge-automation";
import {
  federationReadThreadDedupKey,
  projectFederationThreadRead,
  materializeFederationThreadRead,
  type FederationThreadReadData, type FederationThreadReadRequest, type FederationThreadReadResponse,
} from "./federation-thread-read";
import type { NavigationAttentionViewReleaseRequest } from "@pwragent/shared/contracts/navigation";
import { projectFederatedLaunchpad } from "@pwragent/shared/contracts/navigation";
import type {
  FederationMergeThreadPullRequestRequestV1,
  FederationMergeThreadPullRequestResultV1,
  FederationReadThreadPullRequestMergeRequestV1,
  ReadThreadPullRequestMergeResponse,
} from "@pwragent/shared/contracts/navigation";
import type {
  MarkNavigationDirectorySeenRequest,
  MarkNavigationDirectorySeenResponse,
} from "@pwragent/shared/contracts/navigation";
import type {
  RemoveNavigationDirectoryRequest,
  RemoveNavigationDirectoryResponse,
} from "@pwragent/shared/contracts/navigation";
import { conditionalThreadRead } from "../app-server/conditional-thread-read";
import { MAX_QUESTIONNAIRE_ANSWER_IMAGES } from "../app-server/questionnaire-answer-images";
import {
  validateArchivedThreadLookup,
  type FederationArchivedThreadLookupRequest,
  type FederationArchivedThreadLookupResponse,
  type FederationProjectPage,
  type FederationProjectPageRequest,
} from "./federation-collection-reads";
import type {
  InspectTokenMiserOutputRequest,
  InspectTokenMiserOutputResponse,
  AnalyzeThreadToolHistoryRequest,
  AnalyzeThreadToolHistoryResponse,
} from "@pwragent/shared/contracts/tool-output-incidents";
import type {
  AppServerBackendKind,
  AppServerListSkillsRequest,
  AppServerListSkillsResponse,
  AppServerListThreadsRequest,
  AppServerListThreadsResponse,
  AppServerReadThreadResponse,
  AppServerLocalFileInputItem,
  AppServerLocalImageInputItem,
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
  ArchiveThreadRequest,
  ArchiveThreadResponse,
  RestoreThreadRequest,
  RestoreThreadResponse,
  HandoffThreadWorkspaceRequest,
  HandoffThreadWorkspaceResponse,
  MoveThreadToMainCheckoutRequest,
  MoveThreadToMainCheckoutResponse,
  ReadThreadWorktreeLockRequest,
  ReadThreadWorktreeLockResponse,
  RemoveLockedThreadWorktreesRequest,
  RemoveLockedThreadWorktreesResponse,
  RecreateThreadWorktreeRequest,
  RecreateThreadWorktreeResponse,
  ResolveThreadRequest,
  ResolveThreadResponse,
  RenameThreadRequest,
  RenameThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ReadQueuedTurnRequest,
  ReadQueuedTurnResponse,
  CancelQueuedTurnRequest,
  CancelQueuedTurnResponse,
  ReleaseQueuedTurnRequest,
  ReleaseQueuedTurnResponse,
  ControlThreadTurnRecoveryRequest,
  ControlThreadTurnRecoveryResponse,
  MoveQueuedTurnRequest,
  MoveQueuedTurnResponse,
  SetQueuedTurnPausedRequest,
  SetQueuedTurnPausedResponse,
  CancelThreadExecutionModeQueueRequest,
  CancelThreadExecutionModeQueueResponse,
  CheckThreadBranchDriftRequest,
  CheckThreadBranchDriftResponse,
  CompactThreadRequest,
  CompactThreadResponse,
  PreviewThreadRewindRequest,
  PreviewThreadRewindResponse,
  RewindThreadRequest,
  RewindThreadResponse,
  UndoThreadRewindRequest,
  UndoThreadRewindResponse,
  ControlActiveTurnRequest,
  ControlActiveTurnResponse,
  CodexEnvironmentSetupProgressEvent,
  ForkThreadRequest,
  ForkThreadResponse,
  EnsureDirectoryLaunchpadRequest,
  EnsureDirectoryLaunchpadResponse,
  InterruptTurnRequest,
  InterruptTurnResponse,
  ReadMcpAppRequest,
  ReadMcpAppResponse,
  CallMcpAppToolRequest,
  ListThreadMcpServersRequest,
  ListThreadMcpServersResponse,
  ListModelSettingsRecentsRequest,
  ListModelSettingsRecentsResponse,
  ListRecentFileReferencesResponse,
  MaterializeDirectoryLaunchpadOptions,
  MaterializeDirectoryLaunchpadRequest,
  MaterializeDirectoryLaunchpadResponse,
  ContinueThreadEnvironmentStartupRequest,
  ContinueThreadEnvironmentStartupResponse,
  SetThreadPrAutoDispatchRequest,
  SetThreadPrAutoDispatchResponse,
  CancelThreadPrAutoDispatchRequest,
  CancelThreadPrAutoDispatchResponse,
  SendThreadPrAutoDispatchNowRequest,
  SendThreadPrAutoDispatchNowResponse,
  QueueThreadExecutionModeRequest,
  QueueThreadExecutionModeResponse,
  RecordModelSettingsRecentRequest,
  RecordRecentFileReferencesRequest,
  RetainThreadBranchDriftRequest,
  RetainThreadBranchDriftResponse,
  ReloadCodexMcpConfigRequest,
  ReloadCodexMcpConfigResponse,
  ResolveActiveTurnRequest,
  ResolveActiveTurnResponse,
  RunCodexEnvironmentActionRequest,
  RunCodexEnvironmentActionResponse,
  SetAcpSessionRuntimeOptionRequest,
  SetAcpSessionRuntimeOptionResponse,
  SetCodexThreadEnvironmentRequest,
  SetCodexThreadEnvironmentResponse,
  SetThreadExecutionModeRequest,
  SetThreadExecutionModeResponse,
  SetThreadModelSettingsRequest,
  SetThreadModelSettingsResponse,
  SteerTurnRequest,
  SteerTurnResponse,
  StartTurnResponse,
  StartReviewRequest,
  StartReviewResponse,
  StartThreadRequest,
  StartThreadResponse,
  DismissFailedSubAgentsRequest,
  DismissFailedSubAgentsResponse,
  StopSubAgentRequest,
  StopSubAgentResponse,
  StopCodexEnvironmentActionRequest,
  StopCodexEnvironmentActionResponse,
  SubmitServerRequestRequest,
  SubmitServerRequestResponse,
  ApproveGuardianDeniedActionRequest,
  ApproveGuardianDeniedActionResponse,
  TrustCodexProjectRequest,
  TrustCodexProjectResponse,
  UpdateThreadExpectedBranchRequest,
  UpdateThreadExpectedBranchResponse,
} from "@pwragent/shared/contracts/agent";
import type {
  CreateScheduledThreadActionRequest,
  ListScheduledThreadActionsRequest,
  ListScheduledThreadActionsResponse,
  ScheduledThreadActionIdRequest,
  ScheduledThreadActionMutationResponse,
  SteerFallbackInputSource,
  UpdateScheduledThreadActionRequest,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import type {
  DetachThreadPullRequestRequest,
  DetachThreadPullRequestResponse,
  FederationJumpSearchRequest,
  FederationJumpSearchResponse,
  GetNavigationSnapshotRequest,
  GetNavigationSnapshotTransportRequest,
  GetWorktreeUnpublishedCommitDiffRequest,
  GetWorktreeUnpublishedCommitDiffResponse,
  ListWorktreeUnpublishedCommitsRequest,
  ListWorktreeUnpublishedCommitsResponse,
  MarkThreadSeenRequest,
  MarkThreadSeenResponse,
  AcknowledgeThreadEnvironmentFailureRequest,
  AcknowledgeThreadEnvironmentFailureResponse,
  SetThreadReactionRequest,
  SetThreadReactionResponse,
  SetThreadLockRequest,
  SetThreadCheckoutHibernationRequest,
  SetThreadCheckoutHibernationResponse,
  SetThreadLockResponse,
  SetThreadPinRequest,
  SetThreadPinResponse,
  ReorderThreadPinsRequest,
  ReorderThreadPinsResponse,
  SetDirectoryPinRequest,
  SetDirectoryPinResponse,
  ReorderDirectoryPinsRequest,
  ReorderDirectoryPinsResponse,
  FederationNavigationPageResult,
  FederationNavigationPageRequest,
  NavigationQueueProjection,
  NavigationQueueProjectionRequest,
  NavigationLaunchpadConfigRequest,
  NavigationLaunchpadConfigResponse,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  NavigationSnapshot,
  NavigationSnapshotTransportResponse,
  NavigationThreadSummary,
  AttachDirectoryToThreadRequest,
  AttachDirectoryToThreadResponse,
  DetachDirectoryFromThreadRequest,
  DetachDirectoryFromThreadResponse,
  RefreshDirectoryGitStatusesRequest,
  RefreshDirectoryGitStatusesResponse,
  RefreshOwnedThreadGitWorkingStateRequest,
  RefreshOwnedThreadPullRequestsRequest,
  RefreshThreadGitWorkingStateResponse,
  RefreshThreadPullRequestsResponse,
  SetThreadAgentRequest,
  SetThreadAgentResponse,
  SetThreadTokenMiserRequest,
  SetThreadTokenMiserResponse,
  SetThreadJobMonitorCreationRequest,
  SetThreadJobMonitorCreationResponse,
  SetThreadParentRequest,
  SetThreadParentResponse,
  SetSubthreadsCollapsedRequest,
  SetSubthreadsCollapsedResponse,
  ThreadAdmissionState,
  UpdateSubthreadOrderRequest,
  UpdateSubthreadOrderResponse,
} from "@pwragent/shared/contracts/navigation";
import type {
  FederationCapability,
  FederationThreadSearchRequest,
  FederationThreadSearchResponse,
  FederationInstanceId,
  FederatedThreadRef,
  FederationLoadStatus,
  FederationRequestEnvelope,
} from "@pwragent/shared/contracts/federation";
import type {
  FederationContentSearchRequest,
  ThreadSearchResponse,
} from "@pwragent/shared/contracts/thread-search";
import type { ListBackendsRequest, ListBackendsResponse } from "@pwragent/shared/contracts/backend";
import type {
  DescribeThreadMcpConnectionsRequest,
  DescribeThreadMcpConnectionsResponse,
  ListMcpConnectionsResponse,
  ReadThreadMcpConnectionsRequest,
  SetThreadMcpConnectionsRequest,
  SetThreadMcpConnectionsResponse,
  PwrSnapConnectionStatus,
} from "@pwragent/shared/contracts/mcp-connections";
import type { MessagingPlatformStatus } from "@pwragent/shared/contracts/messaging";
import type {
  DesktopApplicationsSnapshot,
  OpenDesktopApplicationRequest,
  OpenDesktopApplicationResponse,
} from "@pwragent/shared/contracts/settings";
import type { SetCelestialIconRequest, SetCelestialIconResponse } from "@pwragent/shared/contracts/celestial";
import type {
  SetFederationShortNameRequest,
  SetFederationShortNameResponse,
} from "@pwragent/shared/contracts/federation-short-names";
import type { StarMapIntakeRequest, StarMapIntakeResponse } from "@pwragent/shared/contracts/star-map";
import type {
  MutateThreadParentV1Request,
  PwrAgentThreadInspectionResponse,
} from "@pwragent/shared/contracts/thread-tools";
import {
  isAppServerBackendKind,
  normalizeNavigationSnapshotThreadKeys,
} from "@pwragent/shared/contracts/navigation";
import { qualifyThreadUrlsInText } from "@pwragent/shared/contracts/thread-link";
import type { RemoteProjectAction, RemoteProjectRequest, RemoteProjectResult } from "@pwragent/shared/contracts/remote-projects";
import type { FederationRouter } from "./federation-router";
import { hasFederationErrorCode } from "./federation-rpc";
import type {
  FederationRpcEndpoint,
  FederationRpcRequestOptions,
} from "./federation-rpc";
import { retainReplayAudio } from "../app-server/retain-replay-audio";
import {
  fitNormalizedReplayWithinByteBudget,
  pageNormalizedReplay,
  threadReplayCursorIdSpace,
} from "../app-server/thread-replay-pagination";
import { FEDERATION_MAX_FRAME_BYTES } from "./federation-transport";
import type {
  DurableTurnReceipt,
  FederationSubmitDurableTurnRequest,
  FederationGetDurableTurnRequest,
  DurableSteerReceipt,
  FederationSubmitDurableSteerRequest,
} from "@pwragent/shared/contracts/durable-turn-requests";
import { DurableTurnRequestError, type DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";

export const FEDERATION_RESPONSE_BYTE_BUDGET =
  FEDERATION_MAX_FRAME_BYTES - 64 * 1024;

import { durableFederationCallerScope } from "@pwragent/shared/contracts/durable-turn-requests";
export { durableFederationCallerScope } from "@pwragent/shared/contracts/durable-turn-requests";

/**
 * Load queries answer from in-memory OS counters plus one statfs, so a
 * healthy peer replies well inside a second. Callers fan the query out
 * across the fleet and degrade to "no load block" on timeout — a slow
 * peer must cost seconds, not the default 30s RPC leash.
 */
export const FEDERATION_LOAD_STATUS_TIMEOUT_MS = 2_500;

export type FederationReadTranscriptImageRequest = {
  url: string;
};

export type FederatedTranscriptImageResponse = {
  dataBase64: string;
  mimeType: string;
};

export type FederationReadTranscriptPdfRequest = ReadRetainedTranscriptPdfChunkRequest;
export type FederationReadTranscriptPdfResponse = ReadRetainedTranscriptPdfChunkResponse;

/** What a viewer hears when the owning instance predates federated PDF reads. */
export const TRANSCRIPT_PDF_READ_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to view this PDF.";

/**
 * Maximum chunks accepted for one federated PDF read. With 2 MiB chunks a
 * 64 MiB PDF takes 32 chunks; allowing up to 256 lets an owner cap chunks as
 * low as 256 KiB while preventing a hostile peer from stalling with tiny chunks.
 */
export const MAX_TRANSCRIPT_PDF_READ_CHUNKS = 256;
const TRANSCRIPT_PDF_HEADER_PREFIX = Buffer.from("%PDF-");
const CANONICAL_BASE64_BODY = /^[A-Za-z0-9+/]*$/;

function isCanonicalBase64(value: string, expectedBytes: number): boolean {
  const expectedLength = Math.ceil(expectedBytes / 3) * 4;
  if (value.length !== expectedLength) return false;
  const remainder = expectedBytes % 3;
  const expectedPadding = remainder === 0 ? 0 : 3 - remainder;
  const bodyLength = expectedLength - expectedPadding;
  if (expectedPadding > 0 && !value.endsWith("=".repeat(expectedPadding))) {
    return false;
  }
  return CANONICAL_BASE64_BODY.test(value.slice(0, bodyLength));
}

/**
 * Assemble a peer's retained PDF from bounded `backend.readTranscriptPdf`
 * chunks. Single-chunk PDFs return in one round trip with no extra copy;
 * multi-chunk PDFs pre-allocate once (`O(n)` total bytes copied) and enforce
 * the 64 MB ceiling, PDF signature, canonical base64, consistent `fileVersion`,
 * exact chunk bounds, chunk count cap, and optional abort signal.
 */
export async function readFederatedTranscriptPdf(
  fetchChunk: (
    request: FederationReadTranscriptPdfRequest,
    signal?: AbortSignal,
  ) => Promise<FederationReadTranscriptPdfResponse>,
  request: { path: string },
  options?: {
    chunkBytes?: number;
    maxTotalBytes?: number;
    maxChunks?: number;
    signal?: AbortSignal;
  },
): Promise<ReadTranscriptPdfResponse> {
  const maxChunkBytes = options?.chunkBytes ?? MAX_TRANSCRIPT_PDF_CHUNK_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES;
  const maxChunks = options?.maxChunks ?? MAX_TRANSCRIPT_PDF_READ_CHUNKS;
  const signal = options?.signal;

  let offset = 0;
  let totalBytes: number | undefined;
  let expectedFileVersion: string | undefined;
  let hasExpectedFileVersion = false;
  let assembled: Uint8Array | undefined;
  let chunks = 0;

  while (totalBytes === undefined || offset < totalBytes) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("PDF transfer cancelled.");
    }
    if (chunks >= maxChunks) {
      throw new Error("The remote PDF exceeded the maximum number of transfer chunks.");
    }
    chunks += 1;
    let chunk: FederationReadTranscriptPdfResponse;
    try {
      chunk = await fetchChunk(
        {
          path: request.path,
          offset,
          maxBytes: maxChunkBytes,
        },
        signal,
      );
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error(TRANSCRIPT_PDF_READ_UNSUPPORTED_MESSAGE, { cause: error });
      }
      throw error;
    }
    if (!chunk || typeof chunk !== "object") {
      throw new Error("The remote PDF returned malformed chunk data.");
    }
    if (
      chunk.fileVersion !== undefined
      && (typeof chunk.fileVersion !== "string" || chunk.fileVersion.length === 0)
    ) {
      throw new Error("The remote PDF returned malformed chunk data.");
    }
    if (
      typeof chunk.totalBytes !== "number"
      || !Number.isSafeInteger(chunk.totalBytes)
      || chunk.totalBytes < TRANSCRIPT_PDF_HEADER_PREFIX.byteLength
    ) {
      throw new Error("The remote attachment is not a PDF.");
    }
    if (chunk.totalBytes > maxTotalBytes) {
      throw new Error("This PDF is too large to preview.");
    }
    if (totalBytes === undefined) {
      totalBytes = chunk.totalBytes;
      expectedFileVersion = chunk.fileVersion;
      hasExpectedFileVersion = true;
    } else if (
      chunk.totalBytes !== totalBytes
      || (hasExpectedFileVersion && chunk.fileVersion !== expectedFileVersion)
    ) {
      throw new Error("The remote PDF changed while it was being read.");
    }
    if (
      typeof chunk.offset !== "number"
      || chunk.offset !== offset
      || typeof chunk.bytesRead !== "number"
      || !Number.isSafeInteger(chunk.bytesRead)
      || chunk.bytesRead <= 0
      || chunk.bytesRead > maxChunkBytes
      || offset + chunk.bytesRead > totalBytes
    ) {
      throw new Error("The remote PDF returned out-of-bounds data.");
    }
    if (
      typeof chunk.dataBase64 !== "string"
      || !isCanonicalBase64(chunk.dataBase64, chunk.bytesRead)
    ) {
      throw new Error("The remote PDF returned malformed chunk data.");
    }
    const decoded = Buffer.from(chunk.dataBase64, "base64");
    if (decoded.byteLength !== chunk.bytesRead) {
      throw new Error("The remote PDF returned malformed chunk data.");
    }
    if (
      offset === 0
      && chunk.bytesRead >= TRANSCRIPT_PDF_HEADER_PREFIX.byteLength
      && !decoded.subarray(0, TRANSCRIPT_PDF_HEADER_PREFIX.byteLength)
        .equals(TRANSCRIPT_PDF_HEADER_PREFIX)
    ) {
      throw new Error("The remote attachment is not a PDF.");
    }
    if (offset === 0 && chunk.bytesRead === totalBytes) {
      return {
        data: new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength),
      };
    }
    assembled ??= new Uint8Array(totalBytes);
    assembled.set(decoded, offset);
    offset += chunk.bytesRead;
    if (
      offset >= TRANSCRIPT_PDF_HEADER_PREFIX.byteLength
      && offset - chunk.bytesRead < TRANSCRIPT_PDF_HEADER_PREFIX.byteLength
      && !Buffer.from(
        assembled.buffer,
        assembled.byteOffset,
        TRANSCRIPT_PDF_HEADER_PREFIX.byteLength,
      ).equals(TRANSCRIPT_PDF_HEADER_PREFIX)
    ) {
      throw new Error("The remote attachment is not a PDF.");
    }
  }
  if (!assembled || offset !== totalBytes) {
    throw new Error("The remote PDF transfer ended before all bytes arrived.");
  }
  return { data: assembled };
}

/**
 * `backend.readTurnAssistantReply`: the reply one finished turn wrote, for a
 * messaging gateway posting it. The owner reads that turn alone.
 */
export type FederationReadTurnAssistantReplyRequest = {
  backend: AppServerBackendKind;
  threadId: string;
  turnId: string;
  itemId?: string;
  /**
   * The reply text the gateway is posting. It picks the message when no item
   * id is known. The owner only matches it against its own turn and never
   * reads images from it.
   */
  text: string;
};

export type FederationReadTurnAssistantReplyResponse = {
  /** Owner-local images are `pwragent-image://` URLs the owner serves. */
  message: AppServerThreadMessage | null;
};

/** The caller supplies the receiver's authenticated peer and messaging-route admission. */
export function federationTurnInputSource(
  sourceInstanceId: string,
  messageOrigin: AppServerThreadMessageOrigin | undefined,
  messagingRouteAuthorized = false,
): TurnInputSource {
  if (messageOrigin === undefined) return "federation";
  if (messageOrigin?.kind === "messaging") return messagingRouteAuthorized ? "messaging" : "unknown";
  // The authenticated peer attests to an attributed sender on its instance.
  // A kind without a usable sender reference has no such evidence.
  const sender = messageOrigin?.sourceThread;
  if (!sender || sender.instanceId !== sourceInstanceId || !isAppServerBackendKind(sender.backend)
    || typeof sender.threadId !== "string" || !sender.threadId.trim()) return "unknown";
  return resolveTurnInputSource({ messageOrigin });
}

export type FederationStarMapIntakeAttachment =
  | Pick<AppServerLocalImageInputItem, "type" | "name" | "path">
  | Pick<AppServerLocalFileInputItem, "type" | "name" | "path">;

export type FederationStarMapIntakeRequest =
  Omit<StarMapIntakeRequest, "attachments"> & {
    attachments?: FederationStarMapIntakeAttachment[];
  };

type FederationWireStarMapIntakeRequest =
  Omit<FederationStarMapIntakeRequest, "attachments"> & {
    attachments?: FederationWireTurnInputItem[];
  };

type FederationWireSubmitServerRequestRequest =
  Omit<SubmitServerRequestRequest, "answerImages"> & {
    answerImages?: Array<{
      questionId: string;
      image: FederationWireTurnInputItem;
    }>;
  };

/**
 * Resolve a viewer's answer screenshots into owner-local images. Only blobs
 * the viewer uploaded resolve; a raw owner path from a peer is refused.
 */
async function resolveFederationAnswerImages(
  resolver: ResolveIncomingFederationTurnInput | undefined,
  wireImages: FederationWireSubmitServerRequestRequest["answerImages"],
  sourceInstanceId: FederationInstanceId,
): Promise<SubmitServerRequestRequest["answerImages"]> {
  if (!wireImages) return undefined;
  if (!Array.isArray(wireImages)) {
    throw new Error("Invalid answer images.");
  }
  // Refuse before fetching: every blob named here would be downloaded.
  if (wireImages.length > MAX_QUESTIONNAIRE_ANSWER_IMAGES) {
    throw new Error(
      `An answer accepts at most ${MAX_QUESTIONNAIRE_ANSWER_IMAGES} screenshots.`,
    );
  }
  const images = await resolveFederationTurnInput(
    resolver,
    wireImages.map((entry) => entry.image),
    sourceInstanceId,
  );
  return wireImages.map((entry, index) => {
    const image = images[index];
    if (typeof entry.questionId !== "string" || image?.type !== "localImage") {
      throw new Error("Answer images must resolve to staged local images.");
    }
    return { questionId: entry.questionId, image };
  });
}

type FederationWireControlActiveTurnRequest =
  Omit<ControlActiveTurnRequest, "input"> & {
    input?: FederationWireTurnInputItem[];
  };

export type PrepareOutgoingFederationTurnInput = (
  input: readonly AppServerTurnInputItem[],
) => Promise<FederationWireTurnInputItem[]>;

export type ResolveIncomingFederationTurnInput = (
  input: readonly FederationWireTurnInputItem[],
  sourceInstanceId: FederationInstanceId,
) => Promise<AppServerTurnInputItem[]>;

async function resolveFederationTurnInput(
  resolver: ResolveIncomingFederationTurnInput | undefined,
  input: readonly FederationWireTurnInputItem[],
  sourceInstanceId: FederationInstanceId,
): Promise<AppServerTurnInputItem[]> {
  if (resolver) {
    return await resolver(input, sourceInstanceId);
  }
  for (const item of input) {
    if (
      item.type === "federationBlob"
      || item.type === "localImage"
      || item.type === "localFile"
      || item.type === "file"
      || (
        item.type === "image"
        && (item.url.startsWith("data:") || item.url.startsWith("file:"))
      )
    ) {
      throw new Error(
        "Federation attachment references require the staged-input resolver.",
      );
    }
  }
  return input as AppServerTurnInputItem[];
}

/** Durable v1 cannot verify owner-local references or rewrite hashed inputs. */
/**
 * A missing turn id would list the whole thread's items, which is what this
 * request exists to avoid, so a malformed request is refused outright.
 */
function parseTurnAssistantReplyRequest(
  params: unknown,
): FederationReadTurnAssistantReplyRequest {
  const request = params as Partial<FederationReadTurnAssistantReplyRequest> | undefined;
  if (
    !request
    || typeof request.backend !== "string"
    || !isAppServerBackendKind(request.backend)
    || typeof request.threadId !== "string" || !request.threadId
    || typeof request.turnId !== "string" || !request.turnId
    || (request.itemId !== undefined && typeof request.itemId !== "string")
    || typeof request.text !== "string"
  ) {
    throw new Error("Invalid turn reply request.");
  }
  return {
    backend: request.backend,
    threadId: request.threadId,
    turnId: request.turnId,
    ...(request.itemId ? { itemId: request.itemId } : {}),
    text: request.text,
  };
}

function assertDurableFederationTurnInput(input: unknown): void {
  if (!Array.isArray(input)) throw new DurableTurnRequestError("request_invalid");
  for (const item of input) {
    if (!item || typeof item !== "object"
      || item.type === "localImage" || item.type === "localFile") {
      throw new DurableTurnRequestError("request_invalid");
    }
    if (item.type === "image") {
      let protocol: string;
      try { protocol = new URL(item.url).protocol; }
      catch { throw new DurableTurnRequestError("request_invalid"); }
      if (protocol === "file:") throw new DurableTurnRequestError("request_invalid");
    }
  }
}

export type FederationRefreshThreadPullRequestsRequest =
  RefreshOwnedThreadPullRequestsRequest;

function localizeRefreshThreadPullRequestsRequest(
  request: RefreshOwnedThreadPullRequestsRequest,
): FederationRefreshThreadPullRequestsRequest {
  return {
    backend: request.backend,
    threadId: request.threadId,
    ...(request.provider ? { provider: request.provider } : {}),
    ...(request.trigger ? { trigger: request.trigger } : {}),
  };
}

/**
 * The owner refreshes its own worktree; a viewer cannot name a relay target,
 * and a malformed thread reference never reaches the owner's thread lookups.
 */
function localizeRefreshThreadGitWorkingStateRequest(
  request: RefreshOwnedThreadGitWorkingStateRequest,
): RefreshOwnedThreadGitWorkingStateRequest {
  if (
    typeof request?.backend !== "string"
    || typeof request.backend !== "string"
    || !isAppServerBackendKind(request.backend)
    || typeof request.threadId !== "string"
    || !request.threadId.trim()
  ) {
    throw new Error("Git working-state refresh needs a valid thread reference.");
  }
  return {
    backend: request.backend,
    threadId: request.threadId,
    trigger: request.trigger === "user" ? "user" : "scheduled",
  };
}

type FederationMaterializeDirectoryLaunchpadRequest =
  Omit<MaterializeDirectoryLaunchpadRequest, "input"> & {
    input?: FederationWireTurnInputItem[];
    messageOrigin?: AppServerThreadMessageOrigin;
  };

export type FederationMountRemoteChildRequest = {
  ref: FederatedThreadRef;
  summary: NavigationThreadSummary;
  instanceLabel: string;
};

export type FederationMountRemoteChildResponse = {
  mounted: true;
};

function authenticateScheduledTurnOrigin<
  T extends {
    turn?: { messageOrigin?: AppServerThreadMessageOrigin };
  },
>(params: {
  request: T;
  resolveSourceInstance?: (
    instanceId: string,
  ) => ResolvedSourceInstance | undefined;
  sourceInstanceId: string;
}): T {
  const messageOrigin = params.request.turn?.messageOrigin;
  if (!params.request.turn || !messageOrigin) {
    return params.request;
  }
  return {
    ...params.request,
    turn: {
      ...params.request.turn,
      messageOrigin: authenticateMessageOrigin({
        messageOrigin,
        resolveSourceInstance: params.resolveSourceInstance,
        sourceInstanceId: params.sourceInstanceId,
      }),
    },
  };
}

function authenticateClaudeReviewSource(
  backend: StartReviewRequest["backend"],
  runMode: StartReviewRequest["runMode"],
  source: StartReviewRequest["messagingSource"],
  sourceInstanceId: string,
): NonNullable<StartReviewRequest["messagingSource"]> {
  if (backend !== "claude" || runMode !== "claude-code-review"
    || typeof source?.ownerId !== "string" || !source.ownerId
    || typeof source.requestId !== "string" || !source.requestId
    || (source.instanceId !== undefined && source.instanceId !== sourceInstanceId)) {
    throw new Error("The messaging contact's permissions could not be preserved for this review.");
  }
  return { ...source, instanceId: sourceInstanceId };
}

/** What a viewer hears when the owning instance cannot unlock and remove a worktree. */
export const REMOVE_LOCKED_WORKTREES_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to unlock and remove this worktree.";

/** One Unlock and Remove covers one archive notice, never a bulk sweep. */
const MAX_REMOVE_LOCKED_WORKTREES = 100;

/**
 * The worktrees a viewer asked the owner to unlock and remove. Each must
 * name its thread and the exact lock text the operator saw, so a malformed
 * entry is refused outright rather than read as an approval.
 */
function parseRemoveLockedThreadWorktrees(worktrees: unknown): RemoveLockedThreadWorktreesRequest["worktrees"] {
  if (!Array.isArray(worktrees) || worktrees.length > MAX_REMOVE_LOCKED_WORKTREES) {
    throw new Error("Invalid locked worktree removal request.");
  }
  return worktrees.map((item: unknown) => {
    const entry = item as Partial<RemoveLockedThreadWorktreesRequest["worktrees"][number]> | undefined;
    if (
      !entry
      || typeof entry.backend !== "string"
      || !isAppServerBackendKind(entry.backend)
      || typeof entry.threadId !== "string" || !entry.threadId
      || typeof entry.worktreePath !== "string" || !entry.worktreePath
      || typeof entry.approvedLockReason !== "string"
    ) {
      throw new Error("Invalid locked worktree removal request.");
    }
    return { backend: entry.backend, threadId: entry.threadId, worktreePath: entry.worktreePath,
      approvedLockReason: entry.approvedLockReason };
  });
}

/** What a viewer hears when the owning instance cannot reorder its queue. */
export const QUEUED_TURN_REORDER_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to reorder its queued messages.";

/** What a viewer hears when the owning instance has no project Forge Automation. */
export const PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to change its project Forge Automation.";

/** The owner's own requests: a viewer's window target is never sent on. */
export type FederationSetProjectForgeAutomationRequest =
  Omit<SetProjectForgeAutomationRequest, "federationTarget">;
export type FederationListProjectHeldWakeupsRequest =
  Omit<ListProjectHeldWakeupsRequest, "federationTarget">;
export type FederationResolveProjectHeldWakeupsRequest =
  Omit<ResolveProjectHeldWakeupsRequest, "federationTarget">;

/** What a viewer hears when the owning instance predates the extended review routes. */
export const EXTENDED_REVIEW_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to review several pull requests together or run Claude Code's /code-review.";

/** An owner without the extended review routes says so plainly. */
async function withExtendedReviewOwner<T>(
  route: ReturnType<typeof federationReviewRoute>,
  request: () => Promise<T>,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (route === "extended" && hasFederationErrorCode(error, "method_not_found")) {
      throw new Error(EXTENDED_REVIEW_UNSUPPORTED_MESSAGE, { cause: error });
    }
    throw error;
  }
}

/** What a viewer hears when the owning instance cannot pause its queue. */
export const QUEUED_TURN_PAUSE_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to pause its queued messages.";

// The owner method table lives in @pwragent/federation, shared with the
// Outpost. Re-exported here so existing desktop imports keep working.
export {
  FEDERATION_BACKEND_METHODS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  type FederationBackendMethod,
};

export const FEDERATION_BACKEND_EVENT_METHOD = "backend.event";
export const FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD =
  "backend.environmentSetupProgress";

export type FederationBackendEventNotification = {
  method: typeof FEDERATION_BACKEND_EVENT_METHOD;
  params: import("./federation-event-stream").FederationStreamPayload;
};

export type FederationEnvironmentSetupProgressNotification = {
  method: typeof FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD;
  params: CodexEnvironmentSetupProgressEvent;
};

export function additionalFederationBackendCapabilities(
  envelope: FederationRequestEnvelope,
): readonly FederationCapability[] {
  const required: FederationCapability[] = [];
  type PlacementOrigin = Pick<AppServerThreadMessageOrigin, "kind" | "causalMessagingSource" | "causalMessagingAmbiguous">;
  const payload = envelope.params as { messageOrigin?: PlacementOrigin; request?: { messageOrigin?: PlacementOrigin } } | undefined;
  const origin = envelope.method === FEDERATION_BACKEND_METHODS.submitTurnRequest ? payload?.request?.messageOrigin : payload?.messageOrigin;
  if (origin?.kind === "messaging" || origin?.causalMessagingSource
    || (envelope.method === FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad && origin?.causalMessagingAmbiguous)
    || envelope.method === FEDERATION_BACKEND_METHODS.startMessagingClaudeReview) required.push("messaging_route");
  if (envelope.method === FEDERATION_BACKEND_METHODS.createMessagingReviewTodo
    && (envelope.params as CreateScheduledThreadActionRequest | undefined)?.review?.runMode === "claude-code-review") {
    required.push("turn_control", "messaging_route");
  }
  if (envelope.method === FEDERATION_BACKEND_METHODS.updateSubthreadOrder
    && (envelope.params as UpdateSubthreadOrderRequest | undefined)?.archivePromotion) required.push("archive_subthread_promotion_v1");
  if (envelope.method === FEDERATION_BACKEND_METHODS.submitTurnRequest
    || envelope.method === FEDERATION_BACKEND_METHODS.getTurnRequest) required.push("durable_turn_requests_v1");
  if (envelope.method === FEDERATION_BACKEND_METHODS.submitSteerRequest
    || envelope.method === FEDERATION_BACKEND_METHODS.getSteerRequest) required.push("durable_steer_requests_v1");
  if (envelope.method === FEDERATION_BACKEND_METHODS.steerTurn
    && (envelope.params as Partial<SteerTurnRequest> | undefined)?.fallback) required.push("scheduled_actions");
  if (envelope.method === FEDERATION_BACKEND_METHODS.callMcpAppTool) required.push("thread_detail");
  if (envelope.method === FEDERATION_BACKEND_METHODS.listSkills) {
    const backend = (envelope.params as AppServerListSkillsRequest | undefined)?.backend;
    if (backend === "acp:antigravity" || backend === "acp:grok") required.push("file_pull");
  }
  if (envelope.method === FEDERATION_BACKEND_METHODS.setThreadJobMonitorCreation) required.push("turn_control");
  return required;
}

export type FederationBackendOperations = NavigationBackendOperations & {
  releaseNavigationAttentionView?(request: NavigationAttentionViewReleaseRequest, rpcOptions?: FederationRpcRequestOptions): Promise<void>;
  markNavigationDirectorySeen?(request: MarkNavigationDirectorySeenRequest, rpcOptions?: FederationRpcRequestOptions): Promise<MarkNavigationDirectorySeenResponse>;
  removeNavigationDirectory?(request: RemoveNavigationDirectoryRequest, rpcOptions?: FederationRpcRequestOptions): Promise<RemoveNavigationDirectoryResponse>;
  getProjectPage?(
    request: FederationProjectPageRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationProjectPage>;
  lookupArchivedThreads?(
    request: FederationArchivedThreadLookupRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationArchivedThreadLookupResponse>;
  getNavigationSnapshot(
    request?: GetNavigationSnapshotRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationSnapshot>;
  /**
   * Optional for test doubles and non-desktop adapters. When absent, the RPC
   * handler is omitted so callers receive method_not_found and may use their
   * bounded legacy fallback without forcing a persistent owner refresh.
   */
  searchNavigationThreads?(
    request: FederationJumpSearchRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationJumpSearchResponse>;
  /**
   * Optional on owner adapters so mixed-version peers return method_not_found
   * and callers can select the explicit legacy list fallback.
   */
  searchFederatedThreads?(
    request: FederationThreadSearchRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationThreadSearchResponse>;
  searchThreadContent?(
    request: FederationContentSearchRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<ThreadSearchResponse>;
  cancelThreadContentSearch?(
    request: { searchId: string },
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<void>;
  listThreads(
    request?: AppServerListThreadsRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<AppServerListThreadsResponse>;
  resolveThread(
    request: ResolveThreadRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<ResolveThreadResponse>;
  isCodexThreadActive?(threadId: string): Promise<boolean>;
  resolveThreadAdmissionState?(request: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<ThreadAdmissionState>;
  readThread(
    request: FederationThreadReadRequest,
  ): Promise<FederationThreadReadData>;
  /**
   * Optional on owner adapters: an owner without it does not advertise
   * `turn_assistant_reply`, and a gateway reads a transcript page instead.
   */
  readTurnAssistantReply?(
    request: FederationReadTurnAssistantReplyRequest,
  ): Promise<FederationReadTurnAssistantReplyResponse>;
  readUsageActivity(request: ReadUsageActivityRequest): Promise<ReadUsageActivityResponse>;
  readThreadFamilyPricing(request: ReadThreadFamilyPricingRequest, rpcOptions?: FederationRpcRequestOptions): Promise<ReadThreadFamilyPricingResponse>;
  analyzeUsageActivity(request: AnalyzeUsageActivityRequest): Promise<AnalyzeUsageActivityResponse>;
  inspectTokenMiserOutput(request: InspectTokenMiserOutputRequest): Promise<InspectTokenMiserOutputResponse>;
  analyzeThreadToolHistory(
    request: AnalyzeThreadToolHistoryRequest,
  ): Promise<AnalyzeThreadToolHistoryResponse>;
  readTranscriptImage(
    request: FederationReadTranscriptImageRequest,
  ): Promise<FederatedTranscriptImageResponse>;
  readTranscriptAudio?(request: { path: string }): Promise<string>;
  renderTranscriptPdfCover?(
    request: RenderTranscriptPdfCoverRequest,
  ): Promise<RenderTranscriptPdfCoverResponse>;
  readTranscriptPdf?(
    request: FederationReadTranscriptPdfRequest,
  ): Promise<FederationReadTranscriptPdfResponse>;
  supportsMessagingPdfTools?(request: { backend: AppServerBackendKind; threadId: string }): Promise<boolean>;
  listSkills(
    request?: AppServerListSkillsRequest,
  ): Promise<AppServerListSkillsResponse>;
  listBackends(request?: ListBackendsRequest): Promise<ListBackendsResponse>;
  markThreadSeen(request: MarkThreadSeenRequest): Promise<MarkThreadSeenResponse>;
  continueThreadEnvironmentStartup?(request: ContinueThreadEnvironmentStartupRequest, fallbackInputSource?: TurnInputSource): Promise<ContinueThreadEnvironmentStartupResponse>;
  acknowledgeThreadEnvironmentFailure?(request: AcknowledgeThreadEnvironmentFailureRequest): Promise<AcknowledgeThreadEnvironmentFailureResponse>;
  setThreadReaction(
    request: SetThreadReactionRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<SetThreadReactionResponse>;
  /**
   * Wait Until Done, which v1.3.15 folded into Continue After. Peers on
   * v1.3.13–14 still call it: reads answer that nothing waits, and changes
   * are refused with a request to update.
   */
  legacyManageThreadMergeHolds(request: unknown): Promise<{ holds: []; dependents: [] }>;
  /**
   * Continue After on this owner's threads. Optional on owner adapters so a
   * viewer of an older owner receives method_not_found.
   */
  manageThreadDependencies?(request: unknown, options?: { requesterInstanceId?: string }): Promise<ManageThreadDependenciesResponse>;
  setThreadLock(
    request: SetThreadLockRequest,
    options?: { requesterInstanceId?: string },
  ): Promise<SetThreadLockResponse>;
  setThreadCheckoutHibernation?(request: SetThreadCheckoutHibernationRequest): Promise<SetThreadCheckoutHibernationResponse>;
  setThreadPin(request: SetThreadPinRequest): Promise<SetThreadPinResponse>;
  /** Settle on this owner's threads; absent on owners that predate `thread_settle_snooze`. */
  setThreadSettledV1?(request: Omit<SetThreadSettledRequest, "federationTarget">): Promise<SetThreadSettledResponse>;
  settleDirectoryUnpinnedV1?(request: Omit<SettleDirectoryUnpinnedRequest, "federationTarget">): Promise<SettleDirectoryUnpinnedResponse>;
  /** Snooze on this owner's threads; absent on owners that predate `thread_settle_snooze`. */
  undoThreadPlacementV1?(tokens: string[]): Promise<UndoThreadPlacementResponse>;
  setThreadSnoozeV1?(request: Omit<SetThreadSnoozeRequest, "federationTarget">): Promise<SetThreadSnoozeResponse>;
  reorderThreadPins(
    request: ReorderThreadPinsRequest,
  ): Promise<ReorderThreadPinsResponse>;
  setDirectoryPin?(request: Omit<SetDirectoryPinRequest, "federationTarget">): Promise<SetDirectoryPinResponse>;
  reorderDirectoryPins?(request: Omit<ReorderDirectoryPinsRequest, "federationTarget">): Promise<ReorderDirectoryPinsResponse>;
  mountRemoteChild(
    request: FederationMountRemoteChildRequest,
  ): Promise<FederationMountRemoteChildResponse>;
  mutateThreadParentV1(request: MutateThreadParentV1Request): Promise<PwrAgentThreadInspectionResponse>;
  setThreadParent(
    request: SetThreadParentRequest,
  ): Promise<SetThreadParentResponse>;
  updateSubthreadOrder(
    request: UpdateSubthreadOrderRequest,
  ): Promise<UpdateSubthreadOrderResponse>;
  setSubthreadsCollapsed(
    request: SetSubthreadsCollapsedRequest,
  ): Promise<SetSubthreadsCollapsedResponse>;
  readForge(request: ForgeReadRequest, options?: FederationRpcRequestOptions): Promise<unknown>;
  detachThreadPullRequest(
    request: DetachThreadPullRequestRequest,
  ): Promise<DetachThreadPullRequestResponse>;
  setThreadPrAutoDispatch(
    request: SetThreadPrAutoDispatchRequest,
  ): Promise<SetThreadPrAutoDispatchResponse>;
  cancelThreadPrAutoDispatch(
    request: CancelThreadPrAutoDispatchRequest,
  ): Promise<CancelThreadPrAutoDispatchResponse>;
  sendThreadPrAutoDispatchNow(
    request: SendThreadPrAutoDispatchNowRequest,
  ): Promise<SendThreadPrAutoDispatchNowResponse>;
  /**
   * Optional on owner adapters so a viewer of an older owner receives
   * method_not_found and keeps the watches read-only.
   */
  manageThreadPrWatchesV1?(
    request: FederationThreadPrWatchesRequestV1,
  ): Promise<ThreadPrWatchesResponse>;
  /**
   * Optional on owner adapters so a viewer of an older owner receives
   * method_not_found and offers no merge. The owner parses each request
   * against its own allowlist.
   */
  readThreadPullRequestMergeV1?(
    request: unknown,
  ): Promise<ReadThreadPullRequestMergeResponse>;
  mergeThreadPullRequestV1?(
    request: unknown,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationMergeThreadPullRequestResultV1>;
  /**
   * Optional on owner adapters so a viewer of an older owner receives
   * method_not_found and offers no branch switch or Commit & push. The owner
   * parses each request against its own allowlist.
   */
  switchThreadBranch?(request: unknown): Promise<SwitchThreadBranchResponse>;
  readThreadCommitPushPlan?(request: unknown): Promise<ReadThreadCommitPushPlanResponse>;
  draftThreadCommitMessage?(request: unknown): Promise<DraftThreadCommitMessageResponse>;
  commitAndPushThread?(request: unknown): Promise<CommitAndPushThreadResponse>;
  /**
   * Optional on owner adapters, like `moveQueuedTurn`: an owner without
   * `project_forge_automation` answers method_not_found.
   */
  setProjectForgeAutomation?(
    request: FederationSetProjectForgeAutomationRequest,
  ): Promise<SetProjectForgeAutomationResponse>;
  listProjectHeldWakeups?(
    request: FederationListProjectHeldWakeupsRequest,
  ): Promise<ListProjectHeldWakeupsResponse>;
  resolveProjectHeldWakeups?(
    request: FederationResolveProjectHeldWakeupsRequest,
  ): Promise<ResolveProjectHeldWakeupsResponse>;
  archiveThread(request: ArchiveThreadRequest): Promise<ArchiveThreadResponse>;
  restoreThread(request: RestoreThreadRequest): Promise<RestoreThreadResponse>;
  startThread(request: StartThreadRequest): Promise<StartThreadResponse>;
  forkThread(
    request: ForkThreadRequest,
    options?: Pick<
      MaterializeDirectoryLaunchpadOptions,
      "onCodexEnvironmentSetupProgress"
    >,
  ): Promise<ForkThreadResponse>;
  startTurn(request: FederationStartTurnRequest, turnInputSource?: TurnInputSource): Promise<StartTurnResponse>;
  replaceQueuedMessage?(request: FederationReplaceQueuedMessageRequest): Promise<StartTurnResponse>;
  readQueuedTurn(
    request: ReadQueuedTurnRequest,
  ): Promise<ReadQueuedTurnResponse>;
  cancelQueuedTurn(
    request: CancelQueuedTurnRequest,
  ): Promise<CancelQueuedTurnResponse>;
  releaseQueuedTurn(
    request: ReleaseQueuedTurnRequest,
  ): Promise<ReleaseQueuedTurnResponse>;
  /** Optional so older owners answer method_not_found cleanly. */
  controlThreadTurnRecovery?(
    request: ControlThreadTurnRecoveryRequest,
  ): Promise<ControlThreadTurnRecoveryResponse>;
  /**
   * Optional on owner adapters so a viewer of an older owner receives
   * method_not_found and can say which instance to update.
   */
  moveQueuedTurn?(
    request: MoveQueuedTurnRequest,
  ): Promise<MoveQueuedTurnResponse>;
  /** Optional for the same reason as `moveQueuedTurn`. */
  setQueuedTurnPaused?(
    request: SetQueuedTurnPausedRequest,
  ): Promise<SetQueuedTurnPausedResponse>;
  startReview(request: StartReviewRequest): Promise<StartReviewResponse>;
  listScheduledThreadActions(
    request?: ListScheduledThreadActionsRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<ListScheduledThreadActionsResponse>;
  createScheduledThreadAction(
    request: CreateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse>;
  updateScheduledThreadAction(
    request: UpdateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse>;
  cancelScheduledThreadAction(
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse>;
  sendScheduledThreadActionNow(
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse>;
  compactThread(request: CompactThreadRequest): Promise<CompactThreadResponse>;
  rewindThread(request: RewindThreadRequest): Promise<RewindThreadResponse>;
  previewThreadRewind(request: PreviewThreadRewindRequest): Promise<PreviewThreadRewindResponse>;
  undoThreadRewind(request: UndoThreadRewindRequest): Promise<UndoThreadRewindResponse>;
  listMcpConnections(): Promise<ListMcpConnectionsResponse>;
  readThreadMcpConnections(
    request: ReadThreadMcpConnectionsRequest,
  ): Promise<SetThreadMcpConnectionsResponse>;
  setThreadMcpConnections(
    request: SetThreadMcpConnectionsRequest,
  ): Promise<SetThreadMcpConnectionsResponse>;
  describeThreadMcpConnections(
    request: DescribeThreadMcpConnectionsRequest,
  ): Promise<DescribeThreadMcpConnectionsResponse>;
  readMcpApp(request: ReadMcpAppRequest): Promise<ReadMcpAppResponse>;
  callMcpAppTool(request: CallMcpAppToolRequest): Promise<unknown>;
  listThreadMcpServers(
    request: ListThreadMcpServersRequest,
  ): Promise<ListThreadMcpServersResponse>;
  reloadCodexMcpConfig(
    request: ReloadCodexMcpConfigRequest,
  ): Promise<ReloadCodexMcpConfigResponse>;
  controlActiveTurn?(
    request: ControlActiveTurnRequest,
  ): Promise<ControlActiveTurnResponse>;
  resolveActiveTurn(
    request: ResolveActiveTurnRequest,
  ): Promise<ResolveActiveTurnResponse>;
  interruptTurn(request: InterruptTurnRequest): Promise<InterruptTurnResponse>;
  dismissFailedSubAgents(request: DismissFailedSubAgentsRequest): Promise<DismissFailedSubAgentsResponse>;
  stopSubAgent(request: StopSubAgentRequest): Promise<StopSubAgentResponse>;
  steerTurn(request: SteerTurnRequest, fallbackInputSource?: SteerFallbackInputSource): Promise<SteerTurnResponse>;
  setThreadExecutionMode(
    request: SetThreadExecutionModeRequest,
  ): Promise<SetThreadExecutionModeResponse>;
  queueThreadExecutionMode(
    request: QueueThreadExecutionModeRequest,
  ): Promise<QueueThreadExecutionModeResponse>;
  cancelThreadExecutionModeQueue(
    request: CancelThreadExecutionModeQueueRequest,
  ): Promise<CancelThreadExecutionModeQueueResponse>;
  setAcpSessionRuntimeOption(
    request: SetAcpSessionRuntimeOptionRequest,
  ): Promise<SetAcpSessionRuntimeOptionResponse>;
  accessAgentMemory(request: AgentMemoryRequest): Promise<AgentMemoryResult>;
  setThreadAgent(
    request: SetThreadAgentRequest,
  ): Promise<SetThreadAgentResponse>;
  setThreadTokenMiser(
    request: SetThreadTokenMiserRequest,
  ): Promise<SetThreadTokenMiserResponse>;
  setThreadJobMonitorCreation(
    request: Omit<SetThreadJobMonitorCreationRequest, "federationTarget">,
  ): Promise<SetThreadJobMonitorCreationResponse>;
  setThreadModelSettings(
    request: SetThreadModelSettingsRequest,
  ): Promise<SetThreadModelSettingsResponse>;
  checkThreadBranchDrift(
    request: CheckThreadBranchDriftRequest,
  ): Promise<CheckThreadBranchDriftResponse>;
  updateThreadExpectedBranch(
    request: UpdateThreadExpectedBranchRequest,
  ): Promise<UpdateThreadExpectedBranchResponse>;
  retainThreadBranchDrift(
    request: RetainThreadBranchDriftRequest,
  ): Promise<RetainThreadBranchDriftResponse>;
  submitServerRequest(
    request: SubmitServerRequestRequest,
  ): Promise<SubmitServerRequestResponse>;
  approveGuardianDeniedAction(
    request: ApproveGuardianDeniedActionRequest,
  ): Promise<ApproveGuardianDeniedActionResponse>;
  runCodexEnvironmentAction(
    request: RunCodexEnvironmentActionRequest,
  ): Promise<RunCodexEnvironmentActionResponse>;
  listBackgroundTerminals(request: ListBackgroundTerminalsRequest): Promise<ListBackgroundTerminalsResponse>;
  terminateBackgroundTerminal(request: TerminateBackgroundTerminalRequest): Promise<TerminateBackgroundTerminalResponse>;
  stopCodexEnvironmentAction(
    request: StopCodexEnvironmentActionRequest,
  ): Promise<StopCodexEnvironmentActionResponse>;
  setCodexThreadEnvironment(
    request: SetCodexThreadEnvironmentRequest,
    onSetupProgress?: (event: CodexEnvironmentSetupProgressEvent) => void,
  ): Promise<SetCodexThreadEnvironmentResponse>;
  refreshThreadPullRequests(
    request: FederationRefreshThreadPullRequestsRequest,
  ): Promise<RefreshThreadPullRequestsResponse>;
  refreshDirectoryGitStatuses(
    request: RefreshDirectoryGitStatusesRequest,
  ): Promise<RefreshDirectoryGitStatusesResponse>;
  refreshThreadGitWorkingState(
    request: RefreshOwnedThreadGitWorkingStateRequest,
  ): Promise<RefreshThreadGitWorkingStateResponse>;
  ensureDirectoryLaunchpad(
    request: EnsureDirectoryLaunchpadRequest,
  ): Promise<EnsureDirectoryLaunchpadResponse>;
  listRecentFileReferences(): Promise<ListRecentFileReferencesResponse>;
  recordRecentFileReferences(
    request: RecordRecentFileReferencesRequest,
  ): Promise<void>;
  listModelSettingsRecents(
    request: ListModelSettingsRecentsRequest,
  ): Promise<ListModelSettingsRecentsResponse>;
  recordModelSettingsRecent(
    request: RecordModelSettingsRecentRequest,
  ): Promise<void>;
  attachDirectoryToThread(
    request: AttachDirectoryToThreadRequest,
  ): Promise<AttachDirectoryToThreadResponse>;
  detachDirectoryFromThread(
    request: DetachDirectoryFromThreadRequest,
  ): Promise<DetachDirectoryFromThreadResponse>;
  listWorktreeUnpublishedCommits(
    request: ListWorktreeUnpublishedCommitsRequest,
  ): Promise<ListWorktreeUnpublishedCommitsResponse>;
  getWorktreeUnpublishedCommitDiff(
    request: GetWorktreeUnpublishedCommitDiffRequest,
  ): Promise<GetWorktreeUnpublishedCommitDiffResponse>;
  materializeDirectoryLaunchpad(
    request: MaterializeDirectoryLaunchpadRequest,
    options?: MaterializeDirectoryLaunchpadOptions & {
      sourceInstanceId?: FederationInstanceId;
      turnInputSource?: TurnInputSource;
    },
  ): Promise<MaterializeDirectoryLaunchpadResponse>;
  manageLaunchpadCreation?(
    request: LaunchpadCreationRequest,
    sourceInstanceId?: FederationInstanceId,
  ): Promise<LaunchpadCreationResponse>;
  handoffThreadWorkspace(
    request: HandoffThreadWorkspaceRequest,
  ): Promise<HandoffThreadWorkspaceResponse>;
  recreateThreadWorktree?(
    request: RecreateThreadWorktreeRequest,
  ): Promise<RecreateThreadWorktreeResponse>;
  moveThreadToMainCheckout?(
    request: MoveThreadToMainCheckoutRequest,
  ): Promise<MoveThreadToMainCheckoutResponse>;
  readThreadWorktreeLock?(
    request: ReadThreadWorktreeLockRequest,
  ): Promise<ReadThreadWorktreeLockResponse>;
  removeLockedThreadWorktrees?(
    request: RemoveLockedThreadWorktreesRequest,
  ): Promise<RemoveLockedThreadWorktreesResponse>;
  renameThread(request: RenameThreadRequest): Promise<RenameThreadResponse>;
  applicationWorkspaceExists(targetPath: string): Promise<boolean>;
  readApplications(): Promise<DesktopApplicationsSnapshot>;
  openApplication(
    request: OpenDesktopApplicationRequest,
  ): Promise<OpenDesktopApplicationResponse>;
  readMessagingPlatformStatuses(): Promise<MessagingPlatformStatus[]>;
  readPwrSnapConnectionStatus(): Promise<PwrSnapConnectionStatus>;
  getLoadStatus(): Promise<FederationLoadStatus>;
  trustCodexProject(
    request: TrustCodexProjectRequest,
  ): Promise<TrustCodexProjectResponse>;
  setCelestialIcon(
    request: SetCelestialIconRequest,
  ): Promise<SetCelestialIconResponse>;
  /**
   * Optional so test doubles need not implement it; without it the handler
   * is not registered and callers receive method_not_found, which is also
   * what a gateway that predates short names answers.
   */
  setFederationShortName?(
    request: SetFederationShortNameRequest,
  ): Promise<SetFederationShortNameResponse>;
  starMapIntake(
    request: FederationStarMapIntakeRequest,
    turnInputSource: "federation",
  ): Promise<StarMapIntakeResponse>;
  /** Federated Factory peer reads & remote step execution (`factory_federation_v1`). */
  readFactoryPeerLocalItems?(
    request: FactoryPeerLocalItemsRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryPeerLocalItemsResponse>;
  readFactoryPeerPrStates?(
    request: FactoryPeerPrStatesRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryPeerPrStatesResponse>;
  advanceFactoryLocalStep?(
    request: Omit<FactoryAdvanceLocalStepRequestPayload, "instanceId">,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryAdvanceLocalStepResultPayload>;
  openFactoryLocalPullRequest?(
    request: Omit<FactoryOpenLocalPrRequestPayload, "instanceId">,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryOpenLocalPrResultPayload>;
  /** Federated Factory v2 RPCs (`factory_federation_v2`). */
  listFactoryPeerProjects?(
    request?: FactoryPeerProjectsRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryPeerProjectsResponse>;
  readFactoryPeerPolicies?(
    request: FactoryPeerPoliciesRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryPeerPoliciesResponse>;
  setFactoryPeerAutopilotMode?(
    request: FactorySetPeerAutopilotModeRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactorySetPeerAutopilotModeResponse>;
  syncFactoryRefineryAssignment?(
    request: FactorySyncRefineryAssignmentRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactorySyncRefineryAssignmentResponse>;
  controlFactoryThreadContinuation?(
    request: Omit<FactoryControlThreadContinuationRequest, "instanceId">,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryControlThreadContinuationResult>;
};

export const REMOTE_PROJECT_METHODS = {
  listRoots: FEDERATION_BACKEND_METHODS.listRemoteProjectRoots,
  browse: FEDERATION_BACKEND_METHODS.browseRemoteProjectFolders,
  register: FEDERATION_BACKEND_METHODS.registerRemoteProjectFolder,
  clone: FEDERATION_BACKEND_METHODS.cloneRemoteProjectRepository,
  cancelClone: FEDERATION_BACKEND_METHODS.cancelRemoteProjectClone,
} satisfies Record<RemoteProjectAction, FederationBackendMethod>;

// Older owners ignore top-level scope on the thread methods. A shared
// request must use a distinct method that those owners cannot dispatch.
function agentMemoryMethod(request: AgentMemoryRequest) {
  const read = isAgentMemoryRead(request.operation);
  if (request.scope !== undefined) {
    return read ? FEDERATION_BACKEND_METHODS.readScopedMemory : FEDERATION_BACKEND_METHODS.writeScopedMemory;
  }
  return read ? FEDERATION_BACKEND_METHODS.readAgentMemory : FEDERATION_BACKEND_METHODS.writeAgentMemory;
}

export function registerFederationBackendHandlers(params: {
  router: FederationRouter;
  backend: FederationBackendOperations;
  remoteProjects?: (source: FederationInstanceId, action: RemoteProjectAction, input: unknown) => Promise<RemoteProjectResult>;
  durableTurnRequests?: DurableTurnRequestService;
  resolveSourceInstance?: (
    instanceId: string,
  ) => ResolvedSourceInstance | undefined;
  onEnvironmentSetupProgress?: (
    event: CodexEnvironmentSetupProgressEvent,
    targetInstanceId: string,
  ) => void;
  resolveTurnInput?: ResolveIncomingFederationTurnInput;
  /**
   * A peer's start or steer was accepted. The owner keeps the authenticated
   * sender beside the turn so a thread an agent creates during it can be
   * mounted where the operator asked for it.
   */
  onTurnInputAccepted?: (
    sourceInstanceId: FederationInstanceId,
    thread: { backend: AppServerBackendKind; threadId: string },
    outcome: TurnInputOutcome,
  ) => void;
}): void {
  const remoteProjects = params.remoteProjects;
  if (remoteProjects) {
    for (const action of Object.keys(REMOTE_PROJECT_METHODS) as RemoteProjectAction[]) {
      params.router.registerHandler(REMOTE_PROJECT_METHODS[action], (envelope) =>
        remoteProjects(envelope.sourceInstanceId, action, envelope.params));
    }
  }
  const turnInputAccepted = (
    sourceInstanceId: FederationInstanceId,
    thread: { backend: AppServerBackendKind; threadId: string },
    outcome: TurnInputOutcome,
  ): void => {
    try {
      params.onTurnInputAccepted?.(sourceInstanceId, thread, outcome);
    } catch {
      // Bookkeeping for a later mount must never fail the accepted input.
    }
  };
  if (params.durableTurnRequests) {
    const service = params.durableTurnRequests;
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.submitTurnRequest, async (envelope) => {
      const request = envelope.params as FederationSubmitDurableTurnRequest;
      assertDurableFederationTurnInput(request?.request?.input);
      return service.submit(durableFederationCallerScope(envelope.sourceInstanceId, request?.callerScope), request);
    });
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.getTurnRequest, async (envelope) => {
      const request = envelope.params as FederationGetDurableTurnRequest;
      return service.get(durableFederationCallerScope(envelope.sourceInstanceId, request?.callerScope), request);
    });
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.submitSteerRequest, async (envelope) => {
      const request = envelope.params as FederationSubmitDurableSteerRequest;
      assertDurableFederationTurnInput(request?.request?.input);
      return service.submitSteer(durableFederationCallerScope(envelope.sourceInstanceId, request?.callerScope), request);
    });
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.getSteerRequest, async (envelope) => {
      const request = envelope.params as FederationGetDurableTurnRequest;
      return service.getSteer(durableFederationCallerScope(envelope.sourceInstanceId, request?.callerScope), request);
    });
  }
  const forwardEnvironmentSetupProgress = (
    event: CodexEnvironmentSetupProgressEvent,
    targetInstanceId: FederationInstanceId,
  ): void => {
    try {
      params.onEnvironmentSetupProgress?.(event, targetInstanceId);
    } catch {
      // A disconnected viewer must not interrupt the owner-side setup command.
    }
  };

  registerNavigationBackendHandlers(params);
  if (params.backend.releaseNavigationAttentionView) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.releaseNavigationAttentionView,
      async (envelope) => params.backend.releaseNavigationAttentionView!(envelope.params as NavigationAttentionViewReleaseRequest,
        { requesterInstanceId: envelope.sourceInstanceId, deadlineAt: envelope.deadlineAt }));
  }
  if (params.backend.markNavigationDirectorySeen) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.markNavigationDirectorySeen,
      async (envelope) => params.backend.markNavigationDirectorySeen!(envelope.params as MarkNavigationDirectorySeenRequest));
  }
  if (params.backend.removeNavigationDirectory) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.removeNavigationDirectory,
      async (envelope) => {
        const request = envelope.params as RemoveNavigationDirectoryRequest;
        if (request.archiveThreads) throw new Error("Archiving projects requires thread control.");
        return params.backend.removeNavigationDirectory!(request);
      });
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.archiveNavigationDirectory,
      async (envelope) => params.backend.removeNavigationDirectory!({
        ...envelope.params as RemoveNavigationDirectoryRequest, archiveThreads: true, federationTarget: undefined,
      }));
  }
  for (const method of [FEDERATION_BACKEND_METHODS.getNavigationSnapshot, FEDERATION_BACKEND_METHODS.getNavigationDescendantPage]) {
    params.router.registerHandler(method, async () => {
      throw new Error("This alpha navigation snapshot protocol is no longer supported. Upgrade the requesting PwrAgent instance to use bounded navigation query protocol 2.");
    });
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.getProjectPage,
    async (envelope) => {
      const request = (envelope.params ?? {}) as FederationProjectPageRequest;
      const rpcOptions = { deadlineAt: envelope.deadlineAt };
      if (params.backend.getProjectPage) {
        return await params.backend.getProjectPage(request, rpcOptions);
      }
      throw new Error("Bounded project navigation is unavailable. Upgrade the owner PwrAgent instance to use navigation query protocol 2.");
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.lookupArchivedThreads,
    async (envelope) => {
      const request = envelope.params as FederationArchivedThreadLookupRequest;
      const ids = validateArchivedThreadLookup(request);
      if (ids.size === 0) return { threads: [] };
      if (params.backend.lookupArchivedThreads) {
        return await params.backend.lookupArchivedThreads(request, {
          deadlineAt: envelope.deadlineAt,
        });
      }
      throw new Error("Exact archived-thread lookup is unavailable. Upgrade the owner PwrAgent instance before resolving archived threads.");
    },
  );
  if (params.backend.searchNavigationThreads) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.searchNavigationThreads,
      async (envelope) => {
        if (!params.backend.searchNavigationThreads) {
          throw new Error("Bounded navigation search became unavailable.");
        }
        return await params.backend.searchNavigationThreads(
          envelope.params as FederationJumpSearchRequest,
        );
      },
    );
  }
  if (params.backend.searchFederatedThreads) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.searchFederatedThreads,
      async (envelope) => {
        if (!params.backend.searchFederatedThreads) {
          throw new Error("Bounded federated search became unavailable.");
        }
        return await params.backend.searchFederatedThreads(
          envelope.params as FederationThreadSearchRequest,
          { deadlineAt: envelope.deadlineAt },
        );
      },
    );
  }
  if (params.backend.searchThreadContent) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.searchThreadContent, async (envelope) =>
      await params.backend.searchThreadContent!(envelope.params as FederationContentSearchRequest, {
        deadlineAt: envelope.deadlineAt, requesterInstanceId: envelope.sourceInstanceId,
      }));
  }
  if (params.backend.cancelThreadContentSearch) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.cancelThreadContentSearch, async (envelope) =>
      await params.backend.cancelThreadContentSearch!(envelope.params as { searchId: string }, {
        requesterInstanceId: envelope.sourceInstanceId,
      }));
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listThreads,
    async () => {
      throw new Error("Upgrade the requesting PwrAgent instance: full federation thread lists are retired; use bounded navigation queries or exact resolution.");
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.resolveThread,
    async (envelope) =>
      await params.backend.resolveThread(
        envelope.params as ResolveThreadRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.resolveThreadAdmissionState,
    async (envelope) => {
      if (!params.backend.resolveThreadAdmissionState) {
        throw new Error("Targeted thread admission state is unavailable.");
      }
      return await params.backend.resolveThreadAdmissionState(
        envelope.params as {
          backend: AppServerBackendKind;
          threadId: string;
        },
      );
    },
  );
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.readUsageActivity,
    async (envelope) => await params.backend.readUsageActivity(envelope.params as ReadUsageActivityRequest));
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.readThreadFamilyPricing,
    async (envelope) => await params.backend.readThreadFamilyPricing(envelope.params as ReadThreadFamilyPricingRequest));
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.analyzeUsageActivity,
    async (envelope) => await params.backend.analyzeUsageActivity(envelope.params as AnalyzeUsageActivityRequest));
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.inspectTokenMiserOutput,
    async (envelope) => await params.backend.inspectTokenMiserOutput(
      envelope.params as InspectTokenMiserOutputRequest,
    ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.analyzeThreadToolHistory,
    async (envelope) =>
      await params.backend.analyzeThreadToolHistory(
        envelope.params as AnalyzeThreadToolHistoryRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readThread,
    async (envelope) => {
      const request = envelope.params as FederationThreadReadRequest;
      let response = await params.backend.readThread(request);

      // Federation needs the complete replay to mint reliable cursors for a
      // backend that does not expose native pagination. Some backends honor
      // before/limit while still reporting supportsPagination=false, so retry
      // without those bounds only after the bounded read proves that native
      // pagination is unavailable.
      if (
        request.includeTurns !== false
        && request.limit !== 0
        && !response.replay.pagination.supportsPagination
        && (request.before !== undefined || request.limit !== undefined)
      ) {
        const boundedReadDurationMs = response.readDurationMs;
        const {
          before: _before,
          limit: _limit,
          ...unpagedRequest
        } = request;
        response = await params.backend.readThread(unpagedRequest);
        if (typeof boundedReadDurationMs === "number") {
          response = {
            ...response,
            readDurationMs:
              boundedReadDurationMs + (response.readDurationMs ?? 0),
          };
        }
      }

      // Bound non-paginating replays before they reach the federation
      // transport's per-frame receive ceiling.
      //
      // The trim rewrites the page, so it can also invalidate the page's
      // cursor, and the id space that cursor lives in belongs to whoever paged
      // the replay. Paging it here makes it ours, resolved by entry id against
      // the merged replay on the way back in. Leaving an already-paged replay
      // alone leaves the cursor with the backend, whose own cursor need not be
      // a transcript entry id at all — Codex returns an opaque
      // `thread/turns/list` cursor. Either way this replay has overlay-owned
      // rows merged into it, and neither space can resolve one of those.
      const alreadyPaged = response.replay.pagination.supportsPagination;
      const pagedReplay = alreadyPaged
        ? response.replay
        : pageNormalizedReplay(response.replay, { ...request, backend: response.backend });
      // Count the response wrapper once. Replacing its JSON null with the
      // replay adds exactly the replay's serialized size minus four bytes.
      const responseWrapperBytes =
        Buffer.byteLength(JSON.stringify({ ...response, replay: null }), "utf8") - 4;
      const replay = fitNormalizedReplayWithinByteBudget({
        backend: response.backend,
        // `response.backend` rather than `request.backend`: the request field
        // is optional and the remote forwarding path passes it through
        // undefined, while the response always names the backend the owner
        // actually read with.
        cursorIdSpace: alreadyPaged
          ? threadReplayCursorIdSpace(response.backend)
          : "entry-id",
        replay: await retainReplayAudio(pagedReplay, { backend: response.backend, threadId: response.threadId }),
        maxBytes: FEDERATION_RESPONSE_BYTE_BUDGET - responseWrapperBytes,
        measureJsonBytes: (value) => Buffer.byteLength(JSON.stringify(value), "utf8"),
      });
      return projectFederationThreadRead(
        conditionalThreadRead({ ...response, replay }, request.knownRevision, request.knownPrefixes),
      );
    },
  );
  if (params.backend.readTurnAssistantReply) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.readTurnAssistantReply,
      async (envelope) =>
        await params.backend.readTurnAssistantReply!(
          parseTurnAssistantReplyRequest(envelope.params),
        ),
    );
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readTranscriptImage,
    async (envelope) =>
      await params.backend.readTranscriptImage(
        envelope.params as FederationReadTranscriptImageRequest,
      ),
  );
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.readTranscriptAudio, async (envelope) => {
    const request = envelope.params as { path?: unknown } | undefined;
    if (!params.backend.readTranscriptAudio || typeof request?.path !== "string") {
      throw new Error("Audio playback unavailable on this owner.");
    }
    return await params.backend.readTranscriptAudio({ path: request.path });
  });
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.renderTranscriptPdfCover,
    async (envelope) => {
      // A peer names only the path; the owner renders it only if it is one
      // of its own threads' retained PDFs.
      const request = envelope.params as Partial<RenderTranscriptPdfCoverRequest> | undefined;
      if (!params.backend.renderTranscriptPdfCover) {
        throw new Error("This instance cannot render attachment covers.");
      }
      return await params.backend.renderTranscriptPdfCover({
        path: typeof request?.path === "string" ? request.path : "",
      });
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readTranscriptPdf,
    async (envelope) => {
      // A peer names only the path and optional byte range; the owner reads it
      // only if it is one of its own threads' retained PDFs.
      const request = envelope.params as Partial<FederationReadTranscriptPdfRequest> | undefined;
      if (!params.backend.readTranscriptPdf) {
        throw new Error("This instance cannot read attachment PDFs.");
      }
      return await params.backend.readTranscriptPdf({
        path: typeof request?.path === "string" ? request.path : "",
        ...(request?.offset !== undefined ? { offset: request.offset } : {}),
        ...(request?.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
      });
    },
  );
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.supportsMessagingPdfTools, async (envelope) =>
    await params.backend.supportsMessagingPdfTools?.(envelope.params as { backend: AppServerBackendKind; threadId: string }) ?? false);
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listSkills,
    async (envelope) =>
      await params.backend.listSkills(
        (envelope.params ?? {}) as AppServerListSkillsRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listBackends,
    async (envelope) =>
      await params.backend.listBackends(
        (envelope.params ?? {}) as ListBackendsRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.markThreadSeen,
    async (envelope) =>
      await params.backend.markThreadSeen(
        envelope.params as MarkThreadSeenRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.continueThreadEnvironmentStartup,
    async (envelope) => {
      if (!params.backend.continueThreadEnvironmentStartup) throw new Error("Upgrade the thread owner to continue environment startup.");
      const request = envelope.params as Omit<ContinueThreadEnvironmentStartupRequest, "fallbackTurn"> & {
        fallbackTurn?: Omit<NonNullable<ContinueThreadEnvironmentStartupRequest["fallbackTurn"]>, "input"> & {
          input: FederationWireTurnInputItem[];
          messageOrigin?: AppServerThreadMessageOrigin;
        };
      };
      const fallbackTurn = request.fallbackTurn
        ? {
            ...request.fallbackTurn,
            input: await resolveFederationTurnInput(params.resolveTurnInput, request.fallbackTurn.input, envelope.sourceInstanceId),
            messageOrigin: authenticateMessageOrigin({
              messageOrigin: request.fallbackTurn.messageOrigin,
              resolveSourceInstance: params.resolveSourceInstance,
              sourceInstanceId: envelope.sourceInstanceId,
            }),
          }
        : undefined;
      if (!fallbackTurn) return await params.backend.continueThreadEnvironmentStartup({ ...request, fallbackTurn });
      const source = federationTurnInputSource(envelope.sourceInstanceId, fallbackTurn.messageOrigin);
      return await params.backend.continueThreadEnvironmentStartup({ ...request, fallbackTurn }, source);
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.acknowledgeThreadEnvironmentFailure,
    async (envelope) => {
      if (!params.backend.acknowledgeThreadEnvironmentFailure) throw new Error("Upgrade the thread owner to acknowledge environment failures.");
      return await params.backend.acknowledgeThreadEnvironmentFailure(envelope.params as AcknowledgeThreadEnvironmentFailureRequest);
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadReaction,
    async (envelope) =>
      await params.backend.setThreadReaction(
        envelope.params as SetThreadReactionRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.manageThreadMergeHolds,
    async (envelope) => await params.backend.legacyManageThreadMergeHolds(
      envelope.params,
    ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadLock,
    async (envelope) =>
      await params.backend.setThreadLock(
        envelope.params as SetThreadLockRequest,
        { requesterInstanceId: envelope.sourceInstanceId },
      ),
  );
  if (params.backend.setThreadCheckoutHibernation) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.setThreadCheckoutHibernation, async (envelope) => {
      const request = envelope.params as SetThreadCheckoutHibernationRequest;
      return await params.backend.setThreadCheckoutHibernation!({
        backend: request.backend,
        threadId: request.threadId,
        ...(typeof request.restore === "boolean" ? { restore: request.restore } : {}),
        ...(typeof request.keepAwake === "boolean" ? { keepAwake: request.keepAwake } : {}),
      });
    });
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadPin,
    async (envelope) =>
      await params.backend.setThreadPin(
        envelope.params as SetThreadPinRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.reorderThreadPins,
    async (envelope) =>
      await params.backend.reorderThreadPins(
        envelope.params as ReorderThreadPinsRequest,
      ),
  );
  if (params.backend.setDirectoryPin) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.setDirectoryPin, async (envelope) => {
      const request = envelope.params as SetDirectoryPinRequest;
      return await params.backend.setDirectoryPin!({
        directoryKey: request.directoryKey,
        pinned: request.pinned,
        pinnedRank: request.pinnedRank,
      });
    });
  }
  if (params.backend.reorderDirectoryPins) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.reorderDirectoryPins, async (envelope) => {
      const request = envelope.params as ReorderDirectoryPinsRequest;
      return await params.backend.reorderDirectoryPins!({ directoryKeys: request.directoryKeys, move: request.move });
    });
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.mountRemoteChild,
    async (envelope) =>
      await params.backend.mountRemoteChild(
        envelope.params as FederationMountRemoteChildRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.mutateThreadParentV1,
    async (envelope) => await params.backend.mutateThreadParentV1(envelope.params as MutateThreadParentV1Request),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadParent,
    async (envelope) =>
      await params.backend.setThreadParent(
        envelope.params as SetThreadParentRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.updateSubthreadOrder,
    async (envelope) =>
      await params.backend.updateSubthreadOrder(
        envelope.params as UpdateSubthreadOrderRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setSubthreadsCollapsed,
    async (envelope) =>
      await params.backend.setSubthreadsCollapsed(
        envelope.params as SetSubthreadsCollapsedRequest,
      ),
  );
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.readForge, async (envelope) => {
    try {
      return { ok: true, data: await params.backend.readForge(envelope.params as ForgeReadRequest, { deadlineAt: envelope.deadlineAt }) };
    } catch (error) {
      if (error instanceof ForgeReadError) return { ok: false, error: { code: error.code, message: error.message } };
      throw error;
    }
  });
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.detachThreadPullRequest,
    async (envelope) =>
      await params.backend.detachThreadPullRequest(
        envelope.params as DetachThreadPullRequestRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadPrAutoDispatch,
    async (envelope) =>
      await params.backend.setThreadPrAutoDispatch(
        envelope.params as SetThreadPrAutoDispatchRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.cancelThreadPrAutoDispatch,
    async (envelope) =>
      await params.backend.cancelThreadPrAutoDispatch(
        envelope.params as CancelThreadPrAutoDispatchRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.sendThreadPrAutoDispatchNow,
    async (envelope) =>
      await params.backend.sendThreadPrAutoDispatchNow(
        envelope.params as SendThreadPrAutoDispatchNowRequest,
      ),
  );
  if (params.backend.setThreadSettledV1) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.setThreadSettledV1, async (envelope) => {
      const request = readSetThreadSettledRequest(envelope.params);
      if (!request) throw new Error("Invalid Settle request.");
      return await params.backend.setThreadSettledV1!(request);
    });
  }
  if (params.backend.settleDirectoryUnpinnedV1) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.settleDirectoryUnpinnedV1, async (envelope) => {
      const request = readSettleDirectoryUnpinnedRequest(envelope.params);
      if (!request) throw new Error("Invalid Settle Unpinned request.");
      return await params.backend.settleDirectoryUnpinnedV1!(request);
    });
  }
  if (params.backend.undoThreadPlacementV1) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.undoThreadPlacementV1, async (envelope) => {
      const tokens = readUndoThreadPlacementTokens(envelope.params);
      if (!tokens) throw new Error("Invalid thread Undo request.");
      return await params.backend.undoThreadPlacementV1!(tokens);
    });
  }
  if (params.backend.setThreadSnoozeV1) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.setThreadSnoozeV1, async (envelope) => {
      const request = readSetThreadSnoozeRequest(envelope.params);
      if (!request) throw new Error("Invalid Snooze request.");
      return await params.backend.setThreadSnoozeV1!(request);
    });
  }
  if (params.backend.manageThreadDependencies) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.manageThreadDependencies,
      async (envelope) => await params.backend.manageThreadDependencies!(
        envelope.params, { requesterInstanceId: envelope.sourceInstanceId },
      ),
    );
  }
  if (params.backend.manageThreadPrWatchesV1) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.manageThreadPrWatchesV1,
      async (envelope) =>
        await params.backend.manageThreadPrWatchesV1!(
          envelope.params as FederationThreadPrWatchesRequestV1,
        ),
    );
  }
  if (params.backend.readThreadPullRequestMergeV1) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.readThreadPullRequestMergeV1,
      async (envelope) => await params.backend.readThreadPullRequestMergeV1!(envelope.params),
    );
  }
  if (params.backend.mergeThreadPullRequestV1) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.mergeThreadPullRequestV1,
      async (envelope) => await params.backend.mergeThreadPullRequestV1!(envelope.params, { deadlineAt: envelope.deadlineAt }),
    );
  }
  if (params.backend.switchThreadBranch) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.switchThreadBranch,
      async (envelope) => await params.backend.switchThreadBranch!(envelope.params),
    );
  }
  if (params.backend.readThreadCommitPushPlan) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.readThreadCommitPushPlan,
      async (envelope) => await params.backend.readThreadCommitPushPlan!(envelope.params),
    );
  }
  if (params.backend.draftThreadCommitMessage) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.draftThreadCommitMessage,
      async (envelope) => await params.backend.draftThreadCommitMessage!(envelope.params),
    );
  }
  if (params.backend.commitAndPushThread) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.commitAndPushThread,
      async (envelope) => await params.backend.commitAndPushThread!(envelope.params),
    );
  }
  if (params.backend.setProjectForgeAutomation) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.setProjectForgeAutomation,
      async (envelope) =>
        await params.backend.setProjectForgeAutomation!(
          envelope.params as FederationSetProjectForgeAutomationRequest,
        ),
    );
  }
  if (params.backend.listProjectHeldWakeups) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.listProjectHeldWakeups,
      async (envelope) =>
        await params.backend.listProjectHeldWakeups!(
          envelope.params as FederationListProjectHeldWakeupsRequest,
        ),
    );
  }
  if (params.backend.resolveProjectHeldWakeups) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.resolveProjectHeldWakeups,
      async (envelope) =>
        await params.backend.resolveProjectHeldWakeups!(
          envelope.params as FederationResolveProjectHeldWakeupsRequest,
        ),
    );
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.archiveThread,
    async (envelope) =>
      await params.backend.archiveThread(
        envelope.params as ArchiveThreadRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.undoArchiveThreadV1,
    async (envelope) => {
      const request = envelope.params as RestoreThreadRequest;
      if (!Number.isFinite(request?.expectedArchivedAt)) throw new Error("Invalid archive Undo request.");
      return await params.backend.restoreThread(request);
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.restoreThread,
    async (envelope) =>
      await params.backend.restoreThread(
        envelope.params as RestoreThreadRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.startThread,
    async (envelope) =>
      await params.backend.startThread(
        pickFederatedStartThreadIngress(envelope.params),
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.forkThread,
    async (envelope) =>
      await params.backend.forkThread(
        pickFederatedForkThreadIngress(envelope.params),
        {
          onCodexEnvironmentSetupProgress: (event) => {
            forwardEnvironmentSetupProgress(event, envelope.sourceInstanceId);
          },
        },
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.startTurn,
    async (envelope) => {
      const rawRequest = envelope.params as Omit<
        FederationStartTurnRequest,
        "input"
      > & { input: FederationWireTurnInputItem[]; turnInputSource?: unknown; mountCreatedThreads?: false };
      const messageOrigin = authenticateMessageOrigin({
        messageOrigin: rawRequest?.messageOrigin,
        resolveSourceInstance: params.resolveSourceInstance,
        sourceInstanceId: envelope.sourceInstanceId,
      });
      const input = await resolveFederationTurnInput(
        params.resolveTurnInput,
        rawRequest?.input,
        envelope.sourceInstanceId,
      );
      const request = pickFederatedStartTurnIngress(rawRequest, input, messageOrigin);
      const response = await params.backend.startTurn(
        request,
        federationTurnInputSource(envelope.sourceInstanceId, messageOrigin, true),
      );
      if (rawRequest.mountCreatedThreads !== false) {
        turnInputAccepted(envelope.sourceInstanceId, { backend: response.backend, threadId: response.threadId },
          startTurnInputOutcome(response));
      }
      return response;
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.replaceQueuedMessage,
    async (envelope) => {
      if (!params.backend.replaceQueuedMessage) {
        throw new Error("Queued message replacement is unavailable on this instance.");
      }
      const rawRequest = envelope.params as Omit<FederationReplaceQueuedMessageRequest, "input"> & { input: FederationWireTurnInputItem[] };
      const messageOrigin = authenticateMessageOrigin({
        messageOrigin: rawRequest?.messageOrigin,
        resolveSourceInstance: params.resolveSourceInstance,
        sourceInstanceId: envelope.sourceInstanceId,
      });
      const input = await resolveFederationTurnInput(
        params.resolveTurnInput,
        rawRequest?.input,
        envelope.sourceInstanceId,
      );
      return await params.backend.replaceQueuedMessage(
        pickFederatedReplaceQueuedMessageIngress(rawRequest, input, messageOrigin),
      );
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readQueuedTurn,
    async (envelope) =>
      await params.backend.readQueuedTurn(
        envelope.params as ReadQueuedTurnRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.cancelQueuedTurn,
    async (envelope) =>
      await params.backend.cancelQueuedTurn(
        envelope.params as CancelQueuedTurnRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.releaseQueuedTurn,
    async (envelope) =>
      await params.backend.releaseQueuedTurn(
        envelope.params as ReleaseQueuedTurnRequest,
      ),
  );
  if (params.backend.controlThreadTurnRecovery) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.controlThreadTurnRecovery,
      async (envelope) =>
        await params.backend.controlThreadTurnRecovery!(
          envelope.params as ControlThreadTurnRecoveryRequest,
        ),
    );
  }
  if (params.backend.setQueuedTurnPaused) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.setQueuedTurnPaused,
      async (envelope) =>
        await params.backend.setQueuedTurnPaused!(
          envelope.params as SetQueuedTurnPausedRequest,
        ),
    );
  }
  if (params.backend.moveQueuedTurn) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.moveQueuedTurn,
      async (envelope) =>
        await params.backend.moveQueuedTurn!(
          envelope.params as MoveQueuedTurnRequest,
        ),
    );
  }
  for (const method of [FEDERATION_BACKEND_METHODS.startReview, FEDERATION_BACKEND_METHODS.startPullRequestReview,
    FEDERATION_BACKEND_METHODS.startExtendedReview]) {
    params.router.registerHandler(method, async (envelope) => {
      const request = envelope.params as StartReviewRequest;
      if (request.messagingSource !== undefined) throw new Error("Use the messaging Claude review route to preserve the contact's permissions.");
      return await params.backend.startReview(request);
    });
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.startMessagingClaudeReview,
    async (envelope) => {
      const request = envelope.params as StartReviewRequest;
      return await params.backend.startReview({
        ...request,
        messagingSource: authenticateClaudeReviewSource(request.backend, request.runMode, request.messagingSource, envelope.sourceInstanceId),
      });
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listScheduledThreadActions,
    async (envelope) =>
      await params.backend.listScheduledThreadActions(
        (envelope.params ?? {}) as ListScheduledThreadActionsRequest,
        { deadlineAt: envelope.deadlineAt, requesterInstanceId: envelope.sourceInstanceId },
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.createMessagingReviewTodo,
    async (envelope) => {
      const request = envelope.params as CreateScheduledThreadActionRequest;
      const review = request.review;
      if (request.kind !== "review" || request.origin !== "messaging" || !review?.todo?.id) {
        throw new Error("A messaging review to-do is required.");
      }
      const messagingSource = review.runMode === "claude-code-review" || review.messagingSource !== undefined
        ? authenticateClaudeReviewSource(request.backend, review.runMode, review.messagingSource, envelope.sourceInstanceId)
        : undefined;
      return await params.backend.createScheduledThreadAction({ ...request, review: { ...review, messagingSource } });
    },
  );
  for (const method of [
    FEDERATION_BACKEND_METHODS.createScheduledThreadAction,
    FEDERATION_BACKEND_METHODS.createScheduledPullRequestReview,
    FEDERATION_BACKEND_METHODS.createScheduledExtendedReview,
  ]) {
    params.router.registerHandler(
      method,
      async (envelope) => {
        const request = envelope.params as CreateScheduledThreadActionRequest;
        if (request.review?.messagingSource !== undefined || (request.origin === "messaging" && request.review?.todo)) {
          throw new Error("Use the messaging review to-do route to preserve admission and contact permissions.");
        }
        return await params.backend.createScheduledThreadAction(
          authenticateScheduledTurnOrigin({
            request,
            resolveSourceInstance: params.resolveSourceInstance,
            sourceInstanceId: envelope.sourceInstanceId,
          }),
        );
      },
    );
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.updateScheduledThreadAction,
    async (envelope) => {
      const request = envelope.params as UpdateScheduledThreadActionRequest;
      return await params.backend.updateScheduledThreadAction(
        authenticateScheduledTurnOrigin({
          request,
          resolveSourceInstance: params.resolveSourceInstance,
          sourceInstanceId: envelope.sourceInstanceId,
        }),
      );
    },
  );
  for (const method of [
    FEDERATION_BACKEND_METHODS.updateScheduledPullRequestReview,
    FEDERATION_BACKEND_METHODS.updateScheduledExtendedReview,
  ]) {
    params.router.registerHandler(
      method,
      async (envelope) => {
        const request = envelope.params as UpdateScheduledThreadActionRequest;
        return await params.backend.updateScheduledThreadAction(
          authenticateScheduledTurnOrigin({
            request,
            resolveSourceInstance: params.resolveSourceInstance,
            sourceInstanceId: envelope.sourceInstanceId,
          }),
        );
      },
    );
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.cancelScheduledThreadAction,
    async (envelope) =>
      await params.backend.cancelScheduledThreadAction(
        envelope.params as ScheduledThreadActionIdRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.sendScheduledThreadActionNow,
    async (envelope) =>
      await params.backend.sendScheduledThreadActionNow(
        envelope.params as ScheduledThreadActionIdRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.compactThread,
    async (envelope) =>
      await params.backend.compactThread(
        envelope.params as CompactThreadRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.rewindThread,
    async (envelope) =>
      await params.backend.rewindThread(
        envelope.params as RewindThreadRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.previewThreadRewind,
    async (envelope) =>
      await params.backend.previewThreadRewind(
        envelope.params as PreviewThreadRewindRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.undoThreadRewind,
    async (envelope) =>
      await params.backend.undoThreadRewind(
        envelope.params as UndoThreadRewindRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listMcpConnections,
    async () => await params.backend.listMcpConnections(),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readThreadMcpConnections,
    async (envelope) =>
      await params.backend.readThreadMcpConnections(
        envelope.params as ReadThreadMcpConnectionsRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadMcpConnections,
    async (envelope) =>
      await params.backend.setThreadMcpConnections(
        envelope.params as SetThreadMcpConnectionsRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.describeThreadMcpConnections,
    async (envelope) =>
      await params.backend.describeThreadMcpConnections(
        envelope.params as DescribeThreadMcpConnectionsRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readMcpApp,
    async (envelope) => await params.backend.readMcpApp(envelope.params as ReadMcpAppRequest),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.callMcpAppTool,
    async (envelope) => await params.backend.callMcpAppTool(envelope.params as CallMcpAppToolRequest),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listThreadMcpServers,
    async (envelope) =>
      await params.backend.listThreadMcpServers(
        envelope.params as ListThreadMcpServersRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.reloadCodexMcpConfig,
    async (envelope) =>
      await params.backend.reloadCodexMcpConfig(
        envelope.params as ReloadCodexMcpConfigRequest,
      ),
  );
  if (params.backend.controlActiveTurn) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.controlActiveTurn,
      async (envelope) => {
        const {
          input: wireInput,
          ...request
        } = envelope.params as FederationWireControlActiveTurnRequest;
        const messageOrigin = authenticateMessageOrigin({
          messageOrigin: request.messageOrigin,
          resolveSourceInstance: params.resolveSourceInstance,
          sourceInstanceId: envelope.sourceInstanceId,
        });
        const input = wireInput
          ? await resolveFederationTurnInput(
              params.resolveTurnInput,
              wireInput,
              envelope.sourceInstanceId,
            )
          : undefined;
        const response = await params.backend.controlActiveTurn!({
          ...request,
          ...(input ? { input } : {}),
          ...(messageOrigin ? { messageOrigin } : {}),
        });
        if (request.operation === "steer") {
          turnInputAccepted(envelope.sourceInstanceId, { backend: response.backend, threadId: response.threadId },
            steerInputOutcome(response));
        }
        return response;
      },
    );
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.resolveActiveTurn,
    async (envelope) =>
      await params.backend.resolveActiveTurn(
        envelope.params as ResolveActiveTurnRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.interruptTurn,
    async (envelope) =>
      await params.backend.interruptTurn(
        envelope.params as InterruptTurnRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.dismissFailedSubAgents,
    async (envelope) =>
      await params.backend.dismissFailedSubAgents(envelope.params as DismissFailedSubAgentsRequest),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.stopSubAgent,
    async (envelope) =>
      await params.backend.stopSubAgent(
        envelope.params as StopSubAgentRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.steerTurn,
    async (envelope) => {
      const rawRequest = envelope.params as SteerTurnRequest & { mountCreatedThreads?: false };
      const request = pickFederatedSteerTurnIngress(rawRequest);
      const response = await params.backend.steerTurn(request, "federation");
      if (rawRequest.mountCreatedThreads !== false) {
        turnInputAccepted(envelope.sourceInstanceId, { backend: response.backend, threadId: response.threadId },
          steerInputOutcome(response));
      }
      return response;
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadExecutionMode,
    async (envelope) =>
      await params.backend.setThreadExecutionMode(
        envelope.params as SetThreadExecutionModeRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.queueThreadExecutionMode,
    async (envelope) =>
      await params.backend.queueThreadExecutionMode(
        envelope.params as QueueThreadExecutionModeRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.cancelThreadExecutionModeQueue,
    async (envelope) =>
      await params.backend.cancelThreadExecutionModeQueue(
        envelope.params as CancelThreadExecutionModeQueueRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setAcpSessionRuntimeOption,
    async (envelope) =>
      await params.backend.setAcpSessionRuntimeOption(
        envelope.params as SetAcpSessionRuntimeOptionRequest,
      ),
  );
  for (const method of [
    FEDERATION_BACKEND_METHODS.readAgentMemory, FEDERATION_BACKEND_METHODS.writeAgentMemory,
    FEDERATION_BACKEND_METHODS.readScopedMemory, FEDERATION_BACKEND_METHODS.writeScopedMemory,
  ]) {
    params.router.registerHandler(method, async (envelope) => {
      const request = envelope.params as AgentMemoryRequest;
      if (!request || agentMemoryMethod(request) !== method) {
        throw new Error("Agent memory action does not match this request.");
      }
      return await params.backend.accessAgentMemory(request);
    });
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadAgent,
    async (envelope) =>
      await params.backend.setThreadAgent(
        envelope.params as SetThreadAgentRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadTokenMiser,
    async (envelope) =>
      await params.backend.setThreadTokenMiser(
        envelope.params as SetThreadTokenMiserRequest,
      ),
  );
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.setThreadJobMonitorCreation, async (envelope) => {
    const request = envelope.params as SetThreadJobMonitorCreationRequest | undefined;
    if (!request || typeof request.threadId !== "string" || !request.threadId.trim()
      || typeof request.enabled !== "boolean" || request.federationTarget !== undefined
      || (request.backend !== undefined && request.backend !== "codex")) {
      throw new Error("Changing Job Monitors requires an owner-local Codex thread and an enabled state.");
    }
    const { threadId, enabled } = request;
    if (!await params.backend.isCodexThreadActive?.(threadId)) {
      throw new Error("The Codex thread is no longer available on the owning instance.");
    }
    if (envelope.deadlineAt !== undefined && envelope.deadlineAt <= Date.now()) {
      throw new Error("The Job Monitors request expired before it could be applied.");
    }
    return await params.backend.setThreadJobMonitorCreation({ threadId, enabled });
  });
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setThreadModelSettings,
    async (envelope) =>
      await params.backend.setThreadModelSettings(
        envelope.params as SetThreadModelSettingsRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.checkThreadBranchDrift,
    async (envelope) =>
      await params.backend.checkThreadBranchDrift(
        envelope.params as CheckThreadBranchDriftRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.updateThreadExpectedBranch,
    async (envelope) =>
      await params.backend.updateThreadExpectedBranch(
        envelope.params as UpdateThreadExpectedBranchRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.retainThreadBranchDrift,
    async (envelope) =>
      await params.backend.retainThreadBranchDrift(
        envelope.params as RetainThreadBranchDriftRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.submitServerRequest,
    async (envelope) => {
      const {
        answerImages: wireAnswerImages,
        ...request
      } = envelope.params as FederationWireSubmitServerRequestRequest;
      const answerImages = await resolveFederationAnswerImages(
        params.resolveTurnInput,
        wireAnswerImages,
        envelope.sourceInstanceId,
      );
      return await params.backend.submitServerRequest({
        ...request,
        ...(answerImages ? { answerImages } : {}),
      });
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.approveGuardianDeniedAction,
    async (envelope) =>
      await params.backend.approveGuardianDeniedAction(
        envelope.params as ApproveGuardianDeniedActionRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.runCodexEnvironmentAction,
    async (envelope) =>
      await params.backend.runCodexEnvironmentAction(
        envelope.params as RunCodexEnvironmentActionRequest,
      ),
  );
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.listBackgroundTerminals, async (envelope) =>
    await params.backend.listBackgroundTerminals(envelope.params as ListBackgroundTerminalsRequest),
  );
  params.router.registerHandler(FEDERATION_BACKEND_METHODS.terminateBackgroundTerminal, async (envelope) =>
    await params.backend.terminateBackgroundTerminal(envelope.params as TerminateBackgroundTerminalRequest),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.stopCodexEnvironmentAction,
    async (envelope) =>
      await params.backend.stopCodexEnvironmentAction(
        envelope.params as StopCodexEnvironmentActionRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment,
    async (envelope) =>
      await params.backend.setCodexThreadEnvironment(
        envelope.params as SetCodexThreadEnvironmentRequest,
        (event) => {
          forwardEnvironmentSetupProgress(event, envelope.sourceInstanceId);
        },
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.refreshThreadPullRequests,
    async (envelope) =>
      await params.backend.refreshThreadPullRequests(
        localizeRefreshThreadPullRequestsRequest(
          envelope.params as RefreshOwnedThreadPullRequestsRequest,
        ),
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.refreshDirectoryGitStatuses,
    async (envelope) =>
      await params.backend.refreshDirectoryGitStatuses(
        envelope.params as RefreshDirectoryGitStatusesRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.refreshThreadGitWorkingState,
    async (envelope) =>
      await params.backend.refreshThreadGitWorkingState(
        localizeRefreshThreadGitWorkingStateRequest(
          envelope.params as RefreshOwnedThreadGitWorkingStateRequest,
        ),
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.ensureDirectoryLaunchpad,
    async (envelope) => {
      const response = await params.backend.ensureDirectoryLaunchpad(
        envelope.params as EnsureDirectoryLaunchpadRequest,
      );
      return { ...response, launchpad: projectFederatedLaunchpad(response.launchpad) };
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listRecentFileReferences,
    async () => await params.backend.listRecentFileReferences(),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.recordRecentFileReferences,
    async (envelope) =>
      await params.backend.recordRecentFileReferences(
        envelope.params as RecordRecentFileReferencesRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listModelSettingsRecents,
    async (envelope) =>
      await params.backend.listModelSettingsRecents(
        envelope.params as ListModelSettingsRecentsRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.recordModelSettingsRecent,
    async (envelope) =>
      await params.backend.recordModelSettingsRecent(
        envelope.params as RecordModelSettingsRecentRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.attachDirectoryToThread,
    async (envelope) =>
      await params.backend.attachDirectoryToThread(
        envelope.params as AttachDirectoryToThreadRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.detachDirectoryFromThread,
    async (envelope) =>
      await params.backend.detachDirectoryFromThread(
        envelope.params as DetachDirectoryFromThreadRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.listWorktreeUnpublishedCommits,
    async (envelope) =>
      await params.backend.listWorktreeUnpublishedCommits(
        envelope.params as ListWorktreeUnpublishedCommitsRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.getWorktreeUnpublishedCommitDiff,
    async (envelope) =>
      await params.backend.getWorktreeUnpublishedCommitDiff(
        envelope.params as GetWorktreeUnpublishedCommitDiffRequest,
      ),
  );
  if (params.backend.manageLaunchpadCreation) {
    params.router.registerHandler(FEDERATION_BACKEND_METHODS.manageLaunchpadCreation, async (envelope) =>
      await params.backend.manageLaunchpadCreation!(envelope.params as LaunchpadCreationRequest, envelope.sourceInstanceId));
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
    async (envelope) => {
      const {
        messageOrigin: claimedMessageOrigin,
        input: wireInput,
        ...request
      } = envelope.params as FederationMaterializeDirectoryLaunchpadRequest;
      const messageOrigin = authenticateMessageOrigin({
        messageOrigin: claimedMessageOrigin,
        resolveSourceInstance: params.resolveSourceInstance,
        sourceInstanceId: envelope.sourceInstanceId,
      });
      // Only diagnostic text crosses this boundary before registration. Blob
      // resolution can outlive the connection and must belong to the operation.
      const input = wireInput?.filter((item) => item.type === "text");
      return await params.backend.materializeDirectoryLaunchpad(
        {
          ...request,
          ...(input ? { input } : {}),
        },
        {
          ...(wireInput ? { resolveInput: () => resolveFederationTurnInput(
            params.resolveTurnInput,
            wireInput,
            envelope.sourceInstanceId,
          ) } : {}),
          ...(messageOrigin ? { messageOrigin } : {}),
          sourceInstanceId: envelope.sourceInstanceId,
          turnInputSource: federationTurnInputSource(envelope.sourceInstanceId, messageOrigin, true),
          onCodexEnvironmentSetupProgress: (event) => {
            forwardEnvironmentSetupProgress(event, envelope.sourceInstanceId);
          },
        },
      );
    },
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.handoffThreadWorkspace,
    async (envelope) =>
      await params.backend.handoffThreadWorkspace(
        envelope.params as HandoffThreadWorkspaceRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.handoffThreadWorkspaceToNewWorktree,
    async (envelope) => {
      const request = envelope.params as HandoffThreadWorkspaceRequest;
      if (request.direction !== "local-to-worktree" && request.direction !== "worktree-to-worktree") {
        throw new Error("This handoff only moves a thread into a new worktree.");
      }
      return await params.backend.handoffThreadWorkspace(request);
    },
  );
  if (params.backend.recreateThreadWorktree) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.recreateThreadWorktree,
      async (envelope) => {
        const request = envelope.params as RecreateThreadWorktreeRequest;
        return await params.backend.recreateThreadWorktree!({
          backend: request.backend,
          threadId: request.threadId,
          worktreePath: request.worktreePath,
          ...(request.skipCheckpoint === true ? { skipCheckpoint: true } : {}),
          ...(request.detached === true ? { detached: true } : {}),
        });
      },
    );
  }
  if (params.backend.moveThreadToMainCheckout) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.moveThreadToMainCheckout,
      async (envelope) => {
        const request = envelope.params as MoveThreadToMainCheckoutRequest;
        return await params.backend.moveThreadToMainCheckout!({
          backend: request.backend,
          threadId: request.threadId,
          worktreePath: request.worktreePath,
        });
      },
    );
  }
  if (params.backend.readThreadWorktreeLock) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.readThreadWorktreeLock,
      async (envelope) => {
        const request = envelope.params as ReadThreadWorktreeLockRequest;
        return await params.backend.readThreadWorktreeLock!({
          backend: request.backend,
          threadId: request.threadId,
          worktreePath: request.worktreePath,
        });
      },
    );
  }
  if (params.backend.removeLockedThreadWorktrees) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.removeLockedThreadWorktrees,
      async (envelope) => {
        const request = envelope.params as RemoveLockedThreadWorktreesRequest;
        return await params.backend.removeLockedThreadWorktrees!({
          worktrees: parseRemoveLockedThreadWorktrees(request?.worktrees),
        });
      },
    );
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.renameThread,
    async (envelope) =>
      await params.backend.renameThread(
        envelope.params as RenameThreadRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.applicationWorkspaceExists,
    async (envelope) => await params.backend.applicationWorkspaceExists((envelope.params as { targetPath: string }).targetPath),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readApplications,
    async () => await params.backend.readApplications(),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readMessagingPlatformStatuses,
    async () => await params.backend.readMessagingPlatformStatuses(),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.readPwrSnapConnectionStatus,
    async () => await params.backend.readPwrSnapConnectionStatus(),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.getLoadStatus,
    async () => await params.backend.getLoadStatus(),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.openApplication,
    async (envelope) =>
      await params.backend.openApplication(
        envelope.params as OpenDesktopApplicationRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.trustCodexProject,
    async (envelope) =>
      await params.backend.trustCodexProject(
        envelope.params as TrustCodexProjectRequest,
      ),
  );
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.setCelestialIcon,
    async (envelope) =>
      await params.backend.setCelestialIcon(
        envelope.params as SetCelestialIconRequest,
      ),
  );
  const setFederationShortName = params.backend.setFederationShortName?.bind(params.backend);
  if (setFederationShortName) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.setFederationShortName,
      async (envelope) =>
        await setFederationShortName(
          envelope.params as SetFederationShortNameRequest,
        ),
    );
  }
  params.router.registerHandler(
    FEDERATION_BACKEND_METHODS.starMapIntake,
    async (envelope) => {
      const {
        attachments: wireAttachments,
        ...request
      } = envelope.params as FederationWireStarMapIntakeRequest;
      const attachments = wireAttachments
        ? await resolveFederationTurnInput(
            params.resolveTurnInput,
            wireAttachments,
            envelope.sourceInstanceId,
          )
        : undefined;
      if (
        attachments?.some(
          (item) => item.type !== "localImage" && item.type !== "localFile",
        )
      ) {
        throw new Error(
          "Star Map intake attachments must resolve to staged local inputs.",
        );
      }
      return await params.backend.starMapIntake({
        ...request,
        ...(attachments
          ? {
              attachments:
                attachments as FederationStarMapIntakeAttachment[],
            }
          : {}),
      }, "federation");
    },
  );
  if (params.backend.readFactoryPeerLocalItems) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.readFactoryPeerLocalItems,
      async (envelope) =>
        await params.backend.readFactoryPeerLocalItems!(
          validateFactoryPeerLocalItemsRequest(envelope.params),
        ),
    );
  }
  if (params.backend.readFactoryPeerPrStates) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.readFactoryPeerPrStates,
      async (envelope) =>
        await params.backend.readFactoryPeerPrStates!(
          validateFactoryPeerPrStatesRequest(envelope.params),
        ),
    );
  }
  if (params.backend.advanceFactoryLocalStep) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep,
      async (envelope) =>
        await params.backend.advanceFactoryLocalStep!(
          validateFactoryRemoteAdvanceStepRequest(envelope.params),
        ),
    );
  }
  if (params.backend.openFactoryLocalPullRequest) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.openFactoryLocalPullRequest,
      async (envelope) =>
        await params.backend.openFactoryLocalPullRequest!(
          validateFactoryRemoteOpenPrRequest(envelope.params),
        ),
    );
  }
  if (params.backend.listFactoryPeerProjects) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.listFactoryPeerProjects,
      async (envelope) =>
        await params.backend.listFactoryPeerProjects!(
          validateFactoryPeerProjectsRequest(envelope.params),
        ),
    );
  }
  if (params.backend.readFactoryPeerPolicies) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.readFactoryPeerPolicies,
      async (envelope) =>
        await params.backend.readFactoryPeerPolicies!(
          validateFactoryPeerPoliciesRequest(envelope.params),
        ),
    );
  }
  if (params.backend.setFactoryPeerAutopilotMode) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.setFactoryPeerAutopilotMode,
      async (envelope) =>
        await params.backend.setFactoryPeerAutopilotMode!(
          validateFactorySetPeerAutopilotModeRequest(envelope.params),
        ),
    );
  }
  if (params.backend.syncFactoryRefineryAssignment) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.syncFactoryRefineryAssignment,
      async (envelope) =>
        await params.backend.syncFactoryRefineryAssignment!(
          validateFactorySyncRefineryAssignmentRequest(envelope.params),
        ),
    );
  }
  if (params.backend.controlFactoryThreadContinuation) {
    params.router.registerHandler(
      FEDERATION_BACKEND_METHODS.controlFactoryThreadContinuation,
      async (envelope) =>
        await params.backend.controlFactoryThreadContinuation!(
          validateFactoryRemoteControlContinuationRequest(envelope.params),
        ),
    );
  }
}

function singleFlightRpcKey(method: string, params: unknown): string {
  return JSON.stringify([method, params], (key, value: unknown) => {
    if (key === "deadlineAt" || key === "diagnostic") return undefined;
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value;
  });
}

// Keep the discriminant correlated with the selector, target and typed
// input. Outpost-only operations never belong to the desktop surface.
export type DesktopCommand = {
  [K in Exclude<CommandTag, `outpost.${string}`>]: Omit<Extract<Dispatch, { tag: K }>, "owner" | "payloadHash">
}[Exclude<CommandTag, `outpost.${string}`>];

export interface DesktopDomainClient {
  read<Q extends DomainRead>(query: Q, signal?: AbortSignal): Promise<QueryResult<Q["tag"]>>;
  dispatch(command: DesktopCommand, signal?: AbortSignal): Promise<Receipt>;
  receipt(lookup: Lookup, signal?: AbortSignal): Promise<Receipt>;
}

export class FederationRemoteBackendClient implements FederationBackendOperations {
  private readonly pendingThreadReads = new Map<string, Promise<AppServerReadThreadResponse>>();
  constructor(
    private readonly rpc: FederationRpcEndpoint,
    private readonly transformReadThreadResponse: (
      response: AppServerReadThreadResponse,
    ) =>
      | AppServerReadThreadResponse
      | Promise<AppServerReadThreadResponse> = (response) => response,
    private readonly prepareTurnInput?: PrepareOutgoingFederationTurnInput,
    private readonly senderInstanceId?: () => FederationInstanceId,
    private readonly desktop?: () => DesktopDomainClient | undefined,
  ) {}

  // Resolve for every invocation. A window can survive migration, revocation
  // and reconnection. Only the standalone transport has no native domain.
  private requireDesktop() {
    const client = this.desktop?.();
    if (!client) throw new Error("This operation requires PWF3.");
    return client;
  }

  async readDesktop<Q extends DomainRead>(query: Q, signal?: AbortSignal) {
    return this.requireDesktop().read(query, signal);
  }

  async dispatchDesktop(command: DesktopCommand, signal?: AbortSignal) {
    return this.requireDesktop().dispatch(command, signal);
  }

  async desktopReceipt(lookup: Lookup, signal?: AbortSignal) {
    return this.requireDesktop().receipt(lookup, signal);
  }

  async remoteProject(request: RemoteProjectRequest): Promise<RemoteProjectResult> {
    return await this.rpc.request<RemoteProjectResult>({
      method: REMOTE_PROJECT_METHODS[request.action], params: request,
      ...(request.action === "clone" ? { timeoutMs: 300_000 } : {}),
    });
  }

  /**
   * A bare thread link means "a thread on the machine reading this", and the
   * reader is the owner. Name this machine on every link the operator wrote
   * here — `#` chips, pasted sidebar links, restored drafts — so the owner's
   * agent opens our thread instead of looking for it among its own.
   */
  private qualifyThreadLinks(input: readonly AppServerTurnInputItem[]): AppServerTurnInputItem[] {
    const instanceId = this.senderInstanceId?.();
    if (!instanceId) return [...input];
    return input.map((item) => item.type === "text"
      ? { ...item, text: qualifyThreadUrlsInText(item.text, instanceId) }
      : item);
  }

  async getNavigationQueryPage(
    request: FederationNavigationPageRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationNavigationPageResult> {
    return await this.rpc.request<FederationNavigationPageResult>({
      method: FEDERATION_BACKEND_METHODS.getNavigationQueryPage,
      params: request,
      singleFlightKey: singleFlightRpcKey(FEDERATION_BACKEND_METHODS.getNavigationQueryPage, request),
      ...rpcOptions,
    });
  }

  async releaseNavigationAttentionView(request: NavigationAttentionViewReleaseRequest, rpcOptions?: FederationRpcRequestOptions): Promise<void> {
    return this.rpc.request<void>({ method: FEDERATION_BACKEND_METHODS.releaseNavigationAttentionView, params: request, ...rpcOptions });
  }

  async markNavigationDirectorySeen(request: MarkNavigationDirectorySeenRequest, rpcOptions?: FederationRpcRequestOptions): Promise<MarkNavigationDirectorySeenResponse> {
    return this.rpc.request<MarkNavigationDirectorySeenResponse>({
      method: FEDERATION_BACKEND_METHODS.markNavigationDirectorySeen, params: request, ...rpcOptions,
    });
  }

  async removeNavigationDirectory(request: RemoveNavigationDirectoryRequest, rpcOptions?: FederationRpcRequestOptions): Promise<RemoveNavigationDirectoryResponse> {
    return this.rpc.request<RemoveNavigationDirectoryResponse>({
      method: request.archiveThreads ? FEDERATION_BACKEND_METHODS.archiveNavigationDirectory
        : FEDERATION_BACKEND_METHODS.removeNavigationDirectory, params: request, ...rpcOptions,
    });
  }

  async getNavigationLaunchpadConfig(
    request: NavigationLaunchpadConfigRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationLaunchpadConfigResponse> {
    return await this.rpc.request<NavigationLaunchpadConfigResponse>({
      method: FEDERATION_BACKEND_METHODS.getNavigationLaunchpadConfig,
      params: request,
      singleFlightKey: singleFlightRpcKey(FEDERATION_BACKEND_METHODS.getNavigationLaunchpadConfig, request),
      ...rpcOptions,
    });
  }

  async getNavigationSelectedDetail(
    request: NavigationSelectedDetailRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationSelectedDetailResponse> {
    const method = request.lookup === "thread-link"
      ? FEDERATION_BACKEND_METHODS.getNavigationThreadLinkDetail
      : FEDERATION_BACKEND_METHODS.getNavigationSelectedDetail;
    const params = request.lookup || request.collection
      ? request
      : { ...request, supportsPagedEnvironmentActionRuns: true };
    return await this.rpc.request<NavigationSelectedDetailResponse>({
      // Older peers must report an unsupported method instead of interpreting
      // a hover-card request as an ordinary selected-thread read.
      method,
      params,
      singleFlightKey: singleFlightRpcKey(method, params),
      ...rpcOptions,
    });
  }

  async getNavigationQueueProjection(
    request: NavigationQueueProjectionRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationQueueProjection> {
    return await this.rpc.request<NavigationQueueProjection>({
      method: FEDERATION_BACKEND_METHODS.getNavigationQueueProjection,
      params: request,
      singleFlightKey: singleFlightRpcKey(FEDERATION_BACKEND_METHODS.getNavigationQueueProjection, request),
      ...rpcOptions,
    });
  }

  async getProjectPage(
    request: FederationProjectPageRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationProjectPage> {
    return await this.rpc.request({
      method: FEDERATION_BACKEND_METHODS.getProjectPage,
      params: request,
      ...rpcOptions,
    });
  }

  async lookupArchivedThreads(
    request: FederationArchivedThreadLookupRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationArchivedThreadLookupResponse> {
    return await this.rpc.request({
      method: FEDERATION_BACKEND_METHODS.lookupArchivedThreads,
      params: request,
      ...rpcOptions,
    });
  }

  async getNavigationSnapshot(
    request: GetNavigationSnapshotRequest = {},
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationSnapshot> {
    return normalizeNavigationSnapshotThreadKeys(
      await this.rpc.request<NavigationSnapshot>({
        method: FEDERATION_BACKEND_METHODS.getNavigationSnapshot,
        params: request,
        ...rpcOptions,
      }),
    );
  }

  async getNavigationSnapshotTransport(
    request: GetNavigationSnapshotTransportRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<NavigationSnapshot | NavigationSnapshotTransportResponse> {
    return await this.rpc.request<
      NavigationSnapshot | NavigationSnapshotTransportResponse
    >({
      method: FEDERATION_BACKEND_METHODS.getNavigationSnapshot,
      params: request,
      ...rpcOptions,
    });
  }

  async searchNavigationThreads(
    request: FederationJumpSearchRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationJumpSearchResponse> {
    return await this.rpc.request<FederationJumpSearchResponse>({
      method: FEDERATION_BACKEND_METHODS.searchNavigationThreads,
      params: request,
      ...rpcOptions,
    });
  }

  async searchFederatedThreads(
    request: FederationThreadSearchRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationThreadSearchResponse> {
    return await this.rpc.request<FederationThreadSearchResponse>({
      method: FEDERATION_BACKEND_METHODS.searchFederatedThreads,
      params: request,
      ...rpcOptions,
    });
  }

  async searchThreadContent(
    request: FederationContentSearchRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<ThreadSearchResponse> {
    return await this.rpc.request<ThreadSearchResponse>({
      method: FEDERATION_BACKEND_METHODS.searchThreadContent, params: request, ...rpcOptions,
    });
  }

  async cancelThreadContentSearch(request: { searchId: string }): Promise<void> {
    await this.rpc.request({ method: FEDERATION_BACKEND_METHODS.cancelThreadContentSearch, params: request });
  }

  async listThreads(
    _request: AppServerListThreadsRequest = {},
    _rpcOptions?: FederationRpcRequestOptions,
  ): Promise<AppServerListThreadsResponse> {
    throw new Error("Upgrade the requesting PwrAgent instance: full federation thread lists are retired; use bounded navigation queries or exact resolution.");
  }

  async resolveThread(
    request: ResolveThreadRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<ResolveThreadResponse> {
    return await this.rpc.request<ResolveThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.resolveThread,
      params: request,
      ...rpcOptions,
    });
  }

  async resolveThreadAdmissionState(request: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<ThreadAdmissionState> {
    return await this.rpc.request<ThreadAdmissionState>({
      method: FEDERATION_BACKEND_METHODS.resolveThreadAdmissionState,
      params: request,
    });
  }

  async readThread(
    request: FederationThreadReadRequest,
  ): Promise<FederationThreadReadData> {
    const key = federationReadThreadDedupKey(request);
    const pending = this.pendingThreadReads.get(key);
    if (pending) return await pending;
    const read = this.rpc.request<FederationThreadReadResponse>({
      method: FEDERATION_BACKEND_METHODS.readThread,
      params: request,
    }).then((response) => this.transformReadThreadResponse(materializeFederationThreadRead(response)));
    // Share concurrent card/window hydration, without caching a settled replay.
    // The RPC layer still owns admission; cap only this deduplication metadata.
    if (this.pendingThreadReads.size < 32) this.pendingThreadReads.set(key, read);
    try { return await read; }
    finally {
      if (this.pendingThreadReads.get(key) === read) this.pendingThreadReads.delete(key);
    }
  }

  async readTurnAssistantReply(
    request: FederationReadTurnAssistantReplyRequest,
  ): Promise<FederationReadTurnAssistantReplyResponse> {
    const response = await this.rpc.request<FederationReadTurnAssistantReplyResponse>({
      method: FEDERATION_BACKEND_METHODS.readTurnAssistantReply,
      params: request,
    });
    if (!response.message) {
      return { message: null };
    }
    // The same transform a thread read gets, so the reply's images route
    // through the owner exactly as they would from a transcript page.
    const transformed = await this.transformReadThreadResponse({
      backend: request.backend,
      fetchedAt: Date.now(),
      threadId: request.threadId,
      replay: {
        entries: [],
        messages: [response.message],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    });
    return { message: transformed.replay.messages[0] ?? null };
  }

  async readUsageActivity(request: ReadUsageActivityRequest): Promise<ReadUsageActivityResponse> {
    return await this.rpc.request<ReadUsageActivityResponse>({ method: FEDERATION_BACKEND_METHODS.readUsageActivity, params: request });
  }

  async readThreadFamilyPricing(
    request: ReadThreadFamilyPricingRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<ReadThreadFamilyPricingResponse> {
    return await this.rpc.request<ReadThreadFamilyPricingResponse>({
      method: FEDERATION_BACKEND_METHODS.readThreadFamilyPricing,
      params: request,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async analyzeUsageActivity(request: AnalyzeUsageActivityRequest): Promise<AnalyzeUsageActivityResponse> {
    return await this.rpc.request<AnalyzeUsageActivityResponse>({ method: FEDERATION_BACKEND_METHODS.analyzeUsageActivity, params: request, timeoutMs: 120_000 });
  }

  async inspectTokenMiserOutput(request: InspectTokenMiserOutputRequest): Promise<InspectTokenMiserOutputResponse> {
    return await this.rpc.request<InspectTokenMiserOutputResponse>({
      method: FEDERATION_BACKEND_METHODS.inspectTokenMiserOutput,
      params: request,
    });
  }

  async analyzeThreadToolHistory(
    request: AnalyzeThreadToolHistoryRequest,
  ): Promise<AnalyzeThreadToolHistoryResponse> {
    return await this.rpc.request<AnalyzeThreadToolHistoryResponse>({
      method: FEDERATION_BACKEND_METHODS.analyzeThreadToolHistory,
      params: request,
    });
  }

  async readTranscriptImage(
    request: FederationReadTranscriptImageRequest,
  ): Promise<FederatedTranscriptImageResponse> {
    return await this.rpc.request<FederatedTranscriptImageResponse>({
      method: FEDERATION_BACKEND_METHODS.readTranscriptImage,
      params: request,
    });
  }

  async readTranscriptAudio(request: { path: string }): Promise<string> {
    return await this.rpc.request<string>({ method: FEDERATION_BACKEND_METHODS.readTranscriptAudio, params: { path: request.path } });
  }

  async renderTranscriptPdfCover(
    request: RenderTranscriptPdfCoverRequest,
  ): Promise<RenderTranscriptPdfCoverResponse> {
    return await this.rpc.request<RenderTranscriptPdfCoverResponse>({
      method: FEDERATION_BACKEND_METHODS.renderTranscriptPdfCover,
      params: { path: request.path },
    });
  }

  private readonly pendingTranscriptPdfReads = new Map<
    string,
    {
      controller: AbortController;
      waiters: number;
      promise: Promise<ReadTranscriptPdfResponse>;
    }
  >();

  async readTranscriptPdf(
    request: FederationReadTranscriptPdfRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FederationReadTranscriptPdfResponse> {
    return await this.rpc.request<FederationReadTranscriptPdfResponse>({
      method: FEDERATION_BACKEND_METHODS.readTranscriptPdf,
      params: {
        path: request.path,
        ...(request.offset !== undefined ? { offset: request.offset } : {}),
        ...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
      },
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async readTranscriptPdfBytes(
    request: ReadTranscriptPdfRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ReadTranscriptPdfResponse> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("PDF transfer cancelled.");
    }
    const key = request.path;
    let pending = this.pendingTranscriptPdfReads.get(key);
    if (!pending) {
      const controller = new AbortController();
      const promise = readFederatedTranscriptPdf(
        async (chunkRequest, chunkSignal) =>
          await this.readTranscriptPdf(chunkRequest, { signal: chunkSignal }),
        { path: request.path },
        { signal: controller.signal },
      ).finally(() => {
        if (this.pendingTranscriptPdfReads.get(key) === pending) {
          this.pendingTranscriptPdfReads.delete(key);
        }
      });
      pending = { controller, waiters: 0, promise };
      this.pendingTranscriptPdfReads.set(key, pending);
    }
    pending.waiters += 1;
    const active = pending;
    if (!signal) {
      try {
        return await active.promise;
      } finally {
        active.waiters = Math.max(0, active.waiters - 1);
      }
    }
    return await new Promise<ReadTranscriptPdfResponse>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        active.waiters = Math.max(0, active.waiters - 1);
        if (active.waiters === 0) {
          active.controller.abort(signal.reason);
        }
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error("PDF transfer cancelled."),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      active.promise.then(
        (response) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          active.waiters = Math.max(0, active.waiters - 1);
          resolve(response);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          active.waiters = Math.max(0, active.waiters - 1);
          reject(error);
        },
      );
    });
  }

  async supportsMessagingPdfTools(request: { backend: AppServerBackendKind; threadId: string }): Promise<boolean> {
    return await this.rpc.request({ method: FEDERATION_BACKEND_METHODS.supportsMessagingPdfTools, params: request });
  }

  async listSkills(
    request: AppServerListSkillsRequest = {},
  ): Promise<AppServerListSkillsResponse> {
    return await this.rpc.request<AppServerListSkillsResponse>({
      method: FEDERATION_BACKEND_METHODS.listSkills,
      params: request,
    });
  }

  async listBackends(
    request: ListBackendsRequest = {},
  ): Promise<ListBackendsResponse> {
    return await this.rpc.request<ListBackendsResponse>({
      method: FEDERATION_BACKEND_METHODS.listBackends,
      params: request,
      singleFlightKey: singleFlightRpcKey(FEDERATION_BACKEND_METHODS.listBackends, request),
      ...(request.refreshAntigravityQuota === true ? { timeoutMs: 45_000 } : {}),
    });
  }

  async archiveThread(
    request: ArchiveThreadRequest,
  ): Promise<ArchiveThreadResponse> {
    return await this.rpc.request<ArchiveThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.archiveThread,
      params: request,
      // The owner gathers active and archived thread inventories before
      // archiving, then performs worktree and messaging cleanup.
      timeoutMs: 120_000,
    });
  }

  async restoreThread(
    request: RestoreThreadRequest,
  ): Promise<RestoreThreadResponse> {
    return await this.rpc.request<RestoreThreadResponse>({
      // An older owner accepts ordinary restore but does not enforce the
      // archive generation. Guarded Undo must never use that route.
      method: request.expectedArchivedAt === undefined
        ? FEDERATION_BACKEND_METHODS.restoreThread
        : FEDERATION_BACKEND_METHODS.undoArchiveThreadV1,
      params: request,
    });
  }

  async setThreadPin(
    request: SetThreadPinRequest,
  ): Promise<SetThreadPinResponse> {
    return await this.rpc.request<SetThreadPinResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadPin,
      params: request,
    });
  }

  async continueThreadEnvironmentStartup(request: ContinueThreadEnvironmentStartupRequest): Promise<ContinueThreadEnvironmentStartupResponse> {
    const qualified = request.fallbackTurn ? this.qualifyThreadLinks(request.fallbackTurn.input) : undefined;
    const input = qualified && this.prepareTurnInput ? await this.prepareTurnInput(qualified) : qualified;
    return await this.rpc.request<ContinueThreadEnvironmentStartupResponse>({
      method: FEDERATION_BACKEND_METHODS.continueThreadEnvironmentStartup,
      params: { ...request, ...(request.fallbackTurn && input ? { fallbackTurn: { ...request.fallbackTurn, input } } : {}) },
    });
  }

  async acknowledgeThreadEnvironmentFailure(request: AcknowledgeThreadEnvironmentFailureRequest): Promise<AcknowledgeThreadEnvironmentFailureResponse> {
    return await this.rpc.request<AcknowledgeThreadEnvironmentFailureResponse>({
      method: FEDERATION_BACKEND_METHODS.acknowledgeThreadEnvironmentFailure,
      params: request,
    });
  }

  async setThreadReaction(
    request: SetThreadReactionRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<SetThreadReactionResponse> {
    return await this.rpc.request<SetThreadReactionResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadReaction,
      params: request,
      ...rpcOptions,
    });
  }

  async legacyManageThreadMergeHolds(request: unknown): Promise<{ holds: []; dependents: [] }> {
    return await this.rpc.request<{ holds: []; dependents: [] }>({ method: FEDERATION_BACKEND_METHODS.manageThreadMergeHolds, params: request });
  }

  async setThreadSettledV1(request: Omit<SetThreadSettledRequest, "federationTarget">): Promise<SetThreadSettledResponse> {
    return await this.rpc.request<SetThreadSettledResponse>({ method: FEDERATION_BACKEND_METHODS.setThreadSettledV1, params: request });
  }

  async settleDirectoryUnpinnedV1(
    request: Omit<SettleDirectoryUnpinnedRequest, "federationTarget">,
  ): Promise<SettleDirectoryUnpinnedResponse> {
    return await this.rpc.request<SettleDirectoryUnpinnedResponse>({ method: FEDERATION_BACKEND_METHODS.settleDirectoryUnpinnedV1, params: request });
  }

  async undoThreadPlacementV1(tokens: string[]): Promise<UndoThreadPlacementResponse> {
    return await this.rpc.request<UndoThreadPlacementResponse>({
      method: FEDERATION_BACKEND_METHODS.undoThreadPlacementV1,
      params: tokens,
    });
  }

  async setThreadSnoozeV1(
    request: Omit<SetThreadSnoozeRequest, "federationTarget">,
  ): Promise<SetThreadSnoozeResponse> {
    return await this.rpc.request<SetThreadSnoozeResponse>({ method: FEDERATION_BACKEND_METHODS.setThreadSnoozeV1, params: request });
  }

  async manageThreadDependencies(request: ManageThreadDependenciesRequest): Promise<ManageThreadDependenciesResponse> {
    return await this.rpc.request<ManageThreadDependenciesResponse>({ method: FEDERATION_BACKEND_METHODS.manageThreadDependencies, params: request });
  }

  async setThreadLock(
    request: SetThreadLockRequest,
  ): Promise<SetThreadLockResponse> {
    return await this.rpc.request<SetThreadLockResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadLock,
      params: request,
    });
  }

  async setThreadCheckoutHibernation(
    request: SetThreadCheckoutHibernationRequest,
  ): Promise<SetThreadCheckoutHibernationResponse> {
    // A restore runs Git and can run project setup on the owner.
    return await this.rpc.request<SetThreadCheckoutHibernationResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadCheckoutHibernation,
      params: request,
      timeoutMs: 600_000,
    });
  }

  async reorderThreadPins(
    request: ReorderThreadPinsRequest,
  ): Promise<ReorderThreadPinsResponse> {
    return await this.rpc.request<ReorderThreadPinsResponse>({
      method: FEDERATION_BACKEND_METHODS.reorderThreadPins,
      params: request,
    });
  }

  async setDirectoryPin(
    request: Omit<SetDirectoryPinRequest, "federationTarget">,
  ): Promise<SetDirectoryPinResponse> {
    return await this.requestDirectoryPins(FEDERATION_BACKEND_METHODS.setDirectoryPin, request);
  }

  async reorderDirectoryPins(
    request: Omit<ReorderDirectoryPinsRequest, "federationTarget">,
  ): Promise<ReorderDirectoryPinsResponse> {
    return await this.requestDirectoryPins(FEDERATION_BACKEND_METHODS.reorderDirectoryPins, request);
  }

  private async requestDirectoryPins<T>(method: FederationBackendMethod, params: unknown): Promise<T> {
    try {
      return await this.rpc.request<T>({ method, params });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error("Update PwrAgent on the owning instance to change project pins from this window.");
      }
      throw error;
    }
  }

  async mountRemoteChild(
    request: FederationMountRemoteChildRequest,
  ): Promise<FederationMountRemoteChildResponse> {
    return await this.rpc.request<FederationMountRemoteChildResponse>({
      method: FEDERATION_BACKEND_METHODS.mountRemoteChild,
      params: request,
    });
  }

  async mutateThreadParentV1(request: MutateThreadParentV1Request): Promise<PwrAgentThreadInspectionResponse> {
    return await this.rpc.request<PwrAgentThreadInspectionResponse>({
      method: FEDERATION_BACKEND_METHODS.mutateThreadParentV1,
      params: request,
    });
  }

  async setThreadParent(
    request: SetThreadParentRequest,
  ): Promise<SetThreadParentResponse> {
    return await this.rpc.request<SetThreadParentResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadParent,
      params: request,
    });
  }

  async updateSubthreadOrder(
    request: UpdateSubthreadOrderRequest,
  ): Promise<UpdateSubthreadOrderResponse> {
    return await this.rpc.request<UpdateSubthreadOrderResponse>({
      method: FEDERATION_BACKEND_METHODS.updateSubthreadOrder,
      params: request,
    });
  }

  async setSubthreadsCollapsed(
    request: SetSubthreadsCollapsedRequest,
  ): Promise<SetSubthreadsCollapsedResponse> {
    return await this.rpc.request<SetSubthreadsCollapsedResponse>({
      method: FEDERATION_BACKEND_METHODS.setSubthreadsCollapsed,
      params: request,
    });
  }

  async markThreadSeen(
    request: MarkThreadSeenRequest,
  ): Promise<MarkThreadSeenResponse> {
    return await this.rpc.request<MarkThreadSeenResponse>({
      method: FEDERATION_BACKEND_METHODS.markThreadSeen,
      params: request,
    });
  }

  async readForge(request: ForgeReadRequest, options?: FederationRpcRequestOptions): Promise<unknown> {
    try {
      const reply = await this.rpc.request<{ ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }>({
        method: FEDERATION_BACKEND_METHODS.readForge, params: request, ...options,
      });
      if (!reply.ok) throw new ForgeReadError(reply.error.code, reply.error.message);
      return reply.data;
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) throw new ForgeReadError("unavailable", "Update PwrAgent on the owning instance to use forge read tools.");
      throw error;
    }
  }

  async detachThreadPullRequest(
    request: DetachThreadPullRequestRequest,
  ): Promise<DetachThreadPullRequestResponse> {
    return await this.rpc.request<DetachThreadPullRequestResponse>({
      method: FEDERATION_BACKEND_METHODS.detachThreadPullRequest,
      params: request,
    });
  }

  async setThreadPrAutoDispatch(
    request: SetThreadPrAutoDispatchRequest,
  ): Promise<SetThreadPrAutoDispatchResponse> {
    return await this.rpc.request<SetThreadPrAutoDispatchResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadPrAutoDispatch,
      params: request,
    });
  }

  async cancelThreadPrAutoDispatch(
    request: CancelThreadPrAutoDispatchRequest,
  ): Promise<CancelThreadPrAutoDispatchResponse> {
    return await this.rpc.request<CancelThreadPrAutoDispatchResponse>({
      method: FEDERATION_BACKEND_METHODS.cancelThreadPrAutoDispatch,
      params: request,
    });
  }

  async sendThreadPrAutoDispatchNow(
    request: SendThreadPrAutoDispatchNowRequest,
  ): Promise<SendThreadPrAutoDispatchNowResponse> {
    return await this.rpc.request<SendThreadPrAutoDispatchNowResponse>({
      method: FEDERATION_BACKEND_METHODS.sendThreadPrAutoDispatchNow,
      params: request,
    });
  }

  async manageThreadPrWatchesV1(
    request: FederationThreadPrWatchesRequestV1,
  ): Promise<ThreadPrWatchesResponse> {
    try {
      return await this.rpc.request<ThreadPrWatchesResponse>({
        method: FEDERATION_BACKEND_METHODS.manageThreadPrWatchesV1,
        params: request,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        return {
          ok: false,
          error: { code: "federation_unsupported", message: THREAD_PR_WATCHES_UNSUPPORTED_MESSAGE },
        };
      }
      if (hasFederationErrorCode(error, "capability_denied")) {
        return {
          ok: false,
          error: {
            code: "forbidden",
            message: "The owning instance does not let this one control its threads.",
          },
        };
      }
      throw error;
    }
  }

  async readThreadPullRequestMergeV1(
    request: FederationReadThreadPullRequestMergeRequestV1,
  ): Promise<ReadThreadPullRequestMergeResponse> {
    return await this.requestThreadPullRequestMerge<ReadThreadPullRequestMergeResponse>(
      FEDERATION_BACKEND_METHODS.readThreadPullRequestMergeV1,
      request,
    );
  }

  async mergeThreadPullRequestV1(
    request: FederationMergeThreadPullRequestRequestV1,
  ): Promise<FederationMergeThreadPullRequestResultV1> {
    return await this.requestThreadPullRequestMerge<FederationMergeThreadPullRequestResultV1>(
      FEDERATION_BACKEND_METHODS.mergeThreadPullRequestV1,
      request,
      // The owner's `gh pr merge` alone may take 60s, and a queue adds reads:
      // the default 30s would report a merge that is still landing as failed.
      MERGE_THREAD_PULL_REQUEST_TIMEOUT_MS,
    );
  }

  async switchThreadBranch(request: SwitchThreadBranchRequest): Promise<SwitchThreadBranchResponse> {
    return await this.requestThreadGitAction<SwitchThreadBranchResponse>(
      FEDERATION_BACKEND_METHODS.switchThreadBranch,
      { backend: request.backend, threadId: request.threadId, branch: request.branch },
      SWITCH_THREAD_BRANCH_TIMEOUT_MS,
    );
  }

  async readThreadCommitPushPlan(request: ReadThreadCommitPushPlanRequest): Promise<ReadThreadCommitPushPlanResponse> {
    return await this.requestThreadGitAction<ReadThreadCommitPushPlanResponse>(
      FEDERATION_BACKEND_METHODS.readThreadCommitPushPlan,
      { backend: request.backend, threadId: request.threadId },
      READ_THREAD_COMMIT_PUSH_PLAN_TIMEOUT_MS,
    );
  }

  async draftThreadCommitMessage(request: DraftThreadCommitMessageRequest): Promise<DraftThreadCommitMessageResponse> {
    return await this.requestThreadGitAction<DraftThreadCommitMessageResponse>(
      FEDERATION_BACKEND_METHODS.draftThreadCommitMessage,
      { backend: request.backend, threadId: request.threadId },
      DRAFT_THREAD_COMMIT_MESSAGE_TIMEOUT_MS,
    );
  }

  async commitAndPushThread(request: CommitAndPushThreadRequest): Promise<CommitAndPushThreadResponse> {
    return await this.requestThreadGitAction<CommitAndPushThreadResponse>(
      FEDERATION_BACKEND_METHODS.commitAndPushThread,
      { backend: request.backend, threadId: request.threadId, message: request.message, remote: request.remote },
      COMMIT_AND_PUSH_THREAD_TIMEOUT_MS,
    );
  }

  /**
   * Only the thread and the action's own fields cross, never a target. An
   * older owner, or one that withholds turn control, answers as a refusal
   * the Details rail shows like any other.
   */
  private async requestThreadGitAction<T>(
    method: FederationBackendMethod,
    params: unknown,
    timeoutMs: number,
  ): Promise<T | ThreadGitActionRefusal> {
    try {
      return await this.rpc.request<T>({ method, params, timeoutMs });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        return { ok: false, reason: "unsupported", message: THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE };
      }
      if (hasFederationErrorCode(error, "capability_denied")) {
        return { ok: false, reason: "forbidden", message: THREAD_GIT_ACTIONS_FORBIDDEN_MESSAGE };
      }
      throw error;
    }
  }

  /** An older owner, or one that withholds turn control, explains itself. */
  private async requestThreadPullRequestMerge<T>(
    method: FederationBackendMethod,
    params: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    try {
      return await this.rpc.request<T>({ method, params, ...(timeoutMs ? { timeoutMs } : {}) });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error(THREAD_PULL_REQUEST_MERGE_UNSUPPORTED_MESSAGE, { cause: error });
      }
      if (hasFederationErrorCode(error, "capability_denied")) {
        throw new Error(THREAD_PULL_REQUEST_MERGE_FORBIDDEN_MESSAGE, { cause: error });
      }
      throw error;
    }
  }

  async setProjectForgeAutomation(
    request: FederationSetProjectForgeAutomationRequest,
  ): Promise<SetProjectForgeAutomationResponse> {
    return await this.requestProjectForgeAutomation<SetProjectForgeAutomationResponse>(
      FEDERATION_BACKEND_METHODS.setProjectForgeAutomation,
      request,
    );
  }

  async listProjectHeldWakeups(
    request: FederationListProjectHeldWakeupsRequest,
  ): Promise<ListProjectHeldWakeupsResponse> {
    return await this.requestProjectForgeAutomation<ListProjectHeldWakeupsResponse>(
      FEDERATION_BACKEND_METHODS.listProjectHeldWakeups,
      request,
    );
  }

  async resolveProjectHeldWakeups(
    request: FederationResolveProjectHeldWakeupsRequest,
  ): Promise<ResolveProjectHeldWakeupsResponse> {
    return await this.requestProjectForgeAutomation<ResolveProjectHeldWakeupsResponse>(
      FEDERATION_BACKEND_METHODS.resolveProjectHeldWakeups,
      request,
    );
  }

  private async requestProjectForgeAutomation<T>(
    method: FederationBackendMethod,
    params: unknown,
  ): Promise<T> {
    try {
      return await this.rpc.request<T>({ method, params });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error(PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE);
      }
      throw error;
    }
  }

  async startThread(request: StartThreadRequest): Promise<StartThreadResponse> {
    return await this.rpc.request<StartThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.startThread,
      params: request,
    });
  }

  async forkThread(request: ForkThreadRequest): Promise<ForkThreadResponse> {
    return await this.rpc.request<ForkThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.forkThread,
      params: request,
      timeoutMs: null,
    });
  }

  async startTurn(
    request: FederationStartTurnRequest & { mountCreatedThreads?: false },
  ): Promise<StartTurnResponse> {
    const qualified = this.qualifyThreadLinks(request.input);
    const input = this.prepareTurnInput
      ? await this.prepareTurnInput(qualified)
      : qualified;
    return await this.rpc.request<StartTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.startTurn,
      params: { ...request, input },
    });
  }

  async submitTurnRequest(request: FederationSubmitDurableTurnRequest): Promise<DurableTurnReceipt> {
    // Do not transform attachments: the canonical wire request must stay stable.
    return this.rpc.request({ method: FEDERATION_BACKEND_METHODS.submitTurnRequest, params: request });
  }

  async getTurnRequest(request: FederationGetDurableTurnRequest): Promise<DurableTurnReceipt | null> {
    return this.rpc.request({ method: FEDERATION_BACKEND_METHODS.getTurnRequest, params: request });
  }

  async submitSteerRequest(request: FederationSubmitDurableSteerRequest): Promise<DurableSteerReceipt> {
    return this.rpc.request({ method: FEDERATION_BACKEND_METHODS.submitSteerRequest, params: request });
  }

  async getSteerRequest(request: FederationGetDurableTurnRequest): Promise<DurableSteerReceipt | null> {
    return this.rpc.request({ method: FEDERATION_BACKEND_METHODS.getSteerRequest, params: request });
  }

  async replaceQueuedMessage(
    request: FederationReplaceQueuedMessageRequest,
  ): Promise<StartTurnResponse> {
    const qualified = this.qualifyThreadLinks(request.input);
    const input = this.prepareTurnInput
      ? await this.prepareTurnInput(qualified)
      : qualified;
    return await this.rpc.request<StartTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.replaceQueuedMessage,
      params: { ...request, input },
    });
  }

  private async assertReviewModeOwner(backend?: AppServerBackendKind): Promise<void> {
    const response = await this.listBackends({ includeUnavailable: true });
    const owners = backend ? response.backends.filter((entry) => entry.kind === backend) : response.backends;
    if (!owners.length || (backend
      ? owners.some((entry) => entry.capabilities.reviewRunMode !== true)
      : owners.every((entry) => entry.capabilities.reviewRunMode !== true))) {
      throw new Error("This Federation owner does not support explicit review modes. Update that PwrAgent instance before choosing a mode.");
    }
  }

  async startReview(request: StartReviewRequest): Promise<StartReviewResponse> {
    if (request.runMode !== undefined) await this.assertReviewModeOwner(request.backend);
    if (request.messagingSource) {
      try {
        return await this.rpc.request<StartReviewResponse>({ method: FEDERATION_BACKEND_METHODS.startMessagingClaudeReview, params: request });
      } catch (error) {
        if (hasFederationErrorCode(error, "method_not_found")) {
          throw new Error("Update PwrAgent on the owning instance to preserve the messaging contact's permissions in Claude reviews.", { cause: error });
        }
        throw error;
      }
    }
    const route = federationReviewRoute(request);
    return await withExtendedReviewOwner(route, async () => await this.rpc.request<StartReviewResponse>({
      // A distinct route makes older owners fail closed instead of treating
      // the new target as a generic/custom review.
      method: {
        review: FEDERATION_BACKEND_METHODS.startReview,
        pullRequest: FEDERATION_BACKEND_METHODS.startPullRequestReview,
        extended: FEDERATION_BACKEND_METHODS.startExtendedReview,
      }[route],
      params: request,
    }));
  }

  async readQueuedTurn(
    request: ReadQueuedTurnRequest,
  ): Promise<ReadQueuedTurnResponse> {
    return await this.rpc.request<ReadQueuedTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.readQueuedTurn,
      params: request,
    });
  }

  async cancelQueuedTurn(
    request: CancelQueuedTurnRequest,
  ): Promise<CancelQueuedTurnResponse> {
    return await this.rpc.request<CancelQueuedTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.cancelQueuedTurn,
      params: request,
    });
  }

  async releaseQueuedTurn(
    request: ReleaseQueuedTurnRequest,
  ): Promise<ReleaseQueuedTurnResponse> {
    return await this.rpc.request<ReleaseQueuedTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.releaseQueuedTurn,
      params: request,
    });
  }

  async controlThreadTurnRecovery(
    request: ControlThreadTurnRecoveryRequest,
  ): Promise<ControlThreadTurnRecoveryResponse> {
    return await this.rpc.request<ControlThreadTurnRecoveryResponse>({
      method: FEDERATION_BACKEND_METHODS.controlThreadTurnRecovery,
      params: request,
    });
  }

  async moveQueuedTurn(
    request: MoveQueuedTurnRequest,
  ): Promise<MoveQueuedTurnResponse> {
    try {
      return await this.rpc.request<MoveQueuedTurnResponse>({
        method: FEDERATION_BACKEND_METHODS.moveQueuedTurn,
        params: request,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error(QUEUED_TURN_REORDER_UNSUPPORTED_MESSAGE);
      }
      throw error;
    }
  }

  async setQueuedTurnPaused(
    request: SetQueuedTurnPausedRequest,
  ): Promise<SetQueuedTurnPausedResponse> {
    try {
      return await this.rpc.request<SetQueuedTurnPausedResponse>({
        method: FEDERATION_BACKEND_METHODS.setQueuedTurnPaused,
        params: request,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error(QUEUED_TURN_PAUSE_UNSUPPORTED_MESSAGE);
      }
      throw error;
    }
  }

  async listScheduledThreadActions(
    request: ListScheduledThreadActionsRequest = {},
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<ListScheduledThreadActionsResponse> {
    return await this.rpc.request<ListScheduledThreadActionsResponse>({
      method: FEDERATION_BACKEND_METHODS.listScheduledThreadActions,
      params: request,
      ...rpcOptions,
    });
  }

  async createScheduledThreadAction(
    request: CreateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse> {
    if (request.review?.runMode !== undefined) await this.assertReviewModeOwner(request.backend);
    if (request.origin === "messaging" && request.review?.todo) {
      try {
        return await this.rpc.request<ScheduledThreadActionMutationResponse>({
          method: FEDERATION_BACKEND_METHODS.createMessagingReviewTodo, params: request,
        });
      } catch (error) {
        if (hasFederationErrorCode(error, "method_not_found")) {
          throw new Error("Update PwrAgent on the owning instance to admit messaging review to-dos and preserve contact permissions.", { cause: error });
        }
        throw error;
      }
    }
    const route = request.review ? federationReviewRoute(request.review) : "review";
    return await withExtendedReviewOwner(route, async () => await this.rpc.request<ScheduledThreadActionMutationResponse>({
      // A distinct route makes older owners fail closed instead of treating
      // the new target as a generic/custom review.
      method: {
        review: FEDERATION_BACKEND_METHODS.createScheduledThreadAction,
        pullRequest: FEDERATION_BACKEND_METHODS.createScheduledPullRequestReview,
        extended: FEDERATION_BACKEND_METHODS.createScheduledExtendedReview,
      }[route],
      params: request,
    }));
  }

  async updateScheduledThreadAction(
    request: UpdateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse> {
    if (request.review?.runMode !== undefined) {
      // The update contract carries only an action id. Resolve its owner backend
      // rather than requiring unrelated backend summaries to support review modes.
      await this.assertReviewModeOwner();
      let cursor: string | undefined;
      let backend: AppServerBackendKind | undefined;
      do {
        const page = await this.listScheduledThreadActions({ projectionProtocol: 2, cursor });
        backend = page.actions.find((action) => action.id === request.id)?.backend;
        cursor = page.nextCursor;
      } while (!backend && cursor);
      if (!backend) throw new Error("Scheduled review action was not found; refresh scheduled actions before updating it.");
      await this.assertReviewModeOwner(backend);
    }
    const route = request.review ? federationReviewRoute(request.review) : "review";
    return await withExtendedReviewOwner(route, async () => await this.rpc.request<ScheduledThreadActionMutationResponse>({
      // A distinct route makes older owners fail closed instead of treating
      // the new target as a generic/custom review.
      method: {
        review: FEDERATION_BACKEND_METHODS.updateScheduledThreadAction,
        pullRequest: FEDERATION_BACKEND_METHODS.updateScheduledPullRequestReview,
        extended: FEDERATION_BACKEND_METHODS.updateScheduledExtendedReview,
      }[route],
      params: request,
    }));
  }

  async cancelScheduledThreadAction(
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse> {
    return await this.rpc.request<ScheduledThreadActionMutationResponse>({
      method: FEDERATION_BACKEND_METHODS.cancelScheduledThreadAction,
      params: request,
    });
  }

  async sendScheduledThreadActionNow(
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse> {
    return await this.rpc.request<ScheduledThreadActionMutationResponse>({
      method: FEDERATION_BACKEND_METHODS.sendScheduledThreadActionNow,
      params: request,
    });
  }

  async compactThread(
    request: CompactThreadRequest,
  ): Promise<CompactThreadResponse> {
    return await this.rpc.request<CompactThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.compactThread,
      params: request,
    });
  }

  async rewindThread(
    request: RewindThreadRequest,
  ): Promise<RewindThreadResponse> {
    return await this.rpc.request<RewindThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.rewindThread,
      params: request,
    });
  }

  async previewThreadRewind(
    request: PreviewThreadRewindRequest,
  ): Promise<PreviewThreadRewindResponse> {
    return await this.rpc.request<PreviewThreadRewindResponse>({
      method: FEDERATION_BACKEND_METHODS.previewThreadRewind,
      params: request,
    });
  }

  async undoThreadRewind(
    request: UndoThreadRewindRequest,
  ): Promise<UndoThreadRewindResponse> {
    return await this.rpc.request<UndoThreadRewindResponse>({
      method: FEDERATION_BACKEND_METHODS.undoThreadRewind,
      params: request,
    });
  }

  async listMcpConnections(): Promise<ListMcpConnectionsResponse> {
    return await this.rpc.request<ListMcpConnectionsResponse>({
      method: FEDERATION_BACKEND_METHODS.listMcpConnections,
      params: {},
    });
  }

  async readThreadMcpConnections(
    request: ReadThreadMcpConnectionsRequest,
  ): Promise<SetThreadMcpConnectionsResponse> {
    return await this.rpc.request<SetThreadMcpConnectionsResponse>({
      method: FEDERATION_BACKEND_METHODS.readThreadMcpConnections,
      params: request,
    });
  }

  async setThreadMcpConnections(
    request: SetThreadMcpConnectionsRequest,
  ): Promise<SetThreadMcpConnectionsResponse> {
    return await this.rpc.request<SetThreadMcpConnectionsResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadMcpConnections,
      params: request,
    });
  }

  async describeThreadMcpConnections(
    request: DescribeThreadMcpConnectionsRequest,
  ): Promise<DescribeThreadMcpConnectionsResponse> {
    return await this.rpc.request<DescribeThreadMcpConnectionsResponse>({
      method: FEDERATION_BACKEND_METHODS.describeThreadMcpConnections,
      params: request,
    });
  }

  async readMcpApp(request: ReadMcpAppRequest): Promise<ReadMcpAppResponse> {
    return await this.rpc.request<ReadMcpAppResponse>({ method: FEDERATION_BACKEND_METHODS.readMcpApp, params: request, timeoutMs: null });
  }

  async callMcpAppTool(request: CallMcpAppToolRequest): Promise<unknown> {
    return await this.rpc.request<unknown>({ method: FEDERATION_BACKEND_METHODS.callMcpAppTool, params: request, timeoutMs: null });
  }

  async listThreadMcpServers(
    request: ListThreadMcpServersRequest,
  ): Promise<ListThreadMcpServersResponse> {
    return await this.rpc.request<ListThreadMcpServersResponse>({
      method: FEDERATION_BACKEND_METHODS.listThreadMcpServers,
      params: request,
    });
  }

  async reloadCodexMcpConfig(
    request: ReloadCodexMcpConfigRequest,
  ): Promise<ReloadCodexMcpConfigResponse> {
    return await this.rpc.request<ReloadCodexMcpConfigResponse>({
      method: FEDERATION_BACKEND_METHODS.reloadCodexMcpConfig,
      params: request,
    });
  }

  async controlActiveTurn(
    request: ControlActiveTurnRequest,
  ): Promise<ControlActiveTurnResponse> {
    const qualified = request.input && this.qualifyThreadLinks(request.input);
    const input = qualified && this.prepareTurnInput
      ? await this.prepareTurnInput(qualified)
      : qualified;
    return await this.rpc.request<ControlActiveTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.controlActiveTurn,
      params: { ...request, ...(input ? { input } : {}) },
    });
  }

  async resolveActiveTurn(
    request: ResolveActiveTurnRequest,
  ): Promise<ResolveActiveTurnResponse> {
    return await this.rpc.request<ResolveActiveTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.resolveActiveTurn,
      params: request,
    });
  }

  async interruptTurn(
    request: InterruptTurnRequest,
  ): Promise<InterruptTurnResponse> {
    return await this.rpc.request<InterruptTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.interruptTurn,
      params: request,
    });
  }

  async dismissFailedSubAgents(
    request: DismissFailedSubAgentsRequest,
  ): Promise<DismissFailedSubAgentsResponse> {
    return await this.rpc.request<DismissFailedSubAgentsResponse>({
      method: FEDERATION_BACKEND_METHODS.dismissFailedSubAgents,
      params: request,
    });
  }

  async stopSubAgent(
    request: StopSubAgentRequest,
  ): Promise<StopSubAgentResponse> {
    return await this.rpc.request<StopSubAgentResponse>({
      method: FEDERATION_BACKEND_METHODS.stopSubAgent,
      params: request,
    });
  }

  async steerTurn(request: SteerTurnRequest & { mountCreatedThreads?: false }): Promise<SteerTurnResponse> {
    // The owner's steer handler resolves no attachment blobs, so steer input
    // gets only the link pass, not `prepareTurnInput`.
    return await this.rpc.request<SteerTurnResponse>({
      method: FEDERATION_BACKEND_METHODS.steerTurn,
      params: { ...request, input: this.qualifyThreadLinks(request.input) },
    });
  }

  async setThreadExecutionMode(
    request: SetThreadExecutionModeRequest,
  ): Promise<SetThreadExecutionModeResponse> {
    return await this.rpc.request<SetThreadExecutionModeResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadExecutionMode,
      params: request,
    });
  }

  async queueThreadExecutionMode(
    request: QueueThreadExecutionModeRequest,
  ): Promise<QueueThreadExecutionModeResponse> {
    return await this.rpc.request<QueueThreadExecutionModeResponse>({
      method: FEDERATION_BACKEND_METHODS.queueThreadExecutionMode,
      params: request,
    });
  }

  async cancelThreadExecutionModeQueue(
    request: CancelThreadExecutionModeQueueRequest,
  ): Promise<CancelThreadExecutionModeQueueResponse> {
    return await this.rpc.request<CancelThreadExecutionModeQueueResponse>({
      method: FEDERATION_BACKEND_METHODS.cancelThreadExecutionModeQueue,
      params: request,
    });
  }

  async setAcpSessionRuntimeOption(
    request: SetAcpSessionRuntimeOptionRequest,
  ): Promise<SetAcpSessionRuntimeOptionResponse> {
    return await this.rpc.request<SetAcpSessionRuntimeOptionResponse>({
      method: FEDERATION_BACKEND_METHODS.setAcpSessionRuntimeOption,
      params: request,
    });
  }

  async accessAgentMemory(request: AgentMemoryRequest): Promise<AgentMemoryResult> {
    try {
      return await this.rpc.request<AgentMemoryResult>({ method: agentMemoryMethod(request), params: request });
    } catch (error) {
      if (request.scope !== undefined && hasFederationErrorCode(error, "method_not_found")) {
        throw new Error("Update PwrAgent on the owning instance to access shared memory.", { cause: error });
      }
      throw error;
    }
  }

  async setThreadAgent(
    request: SetThreadAgentRequest,
  ): Promise<SetThreadAgentResponse> {
    try {
      return await this.rpc.request<SetThreadAgentResponse>({
        method: FEDERATION_BACKEND_METHODS.setThreadAgent,
        params: request,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error("Update PwrAgent on the owning instance to change Agent status over Federation.");
      }
      throw error;
    }
  }

  async setThreadTokenMiser(
    request: SetThreadTokenMiserRequest,
  ): Promise<SetThreadTokenMiserResponse> {
    try {
      return await this.rpc.request<SetThreadTokenMiserResponse>({
        method: FEDERATION_BACKEND_METHODS.setThreadTokenMiser,
        params: request,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error("Update PwrAgent on the owning instance to change Token Miser over Federation.");
      }
      throw error;
    }
  }

  async setThreadModelSettings(
    request: SetThreadModelSettingsRequest,
  ): Promise<SetThreadModelSettingsResponse> {
    return await this.rpc.request<SetThreadModelSettingsResponse>({
      method: FEDERATION_BACKEND_METHODS.setThreadModelSettings,
      params: request,
    });
  }

  async setThreadJobMonitorCreation(
    request: Omit<SetThreadJobMonitorCreationRequest, "federationTarget">,
  ): Promise<SetThreadJobMonitorCreationResponse> {
    try {
      return await this.rpc.request<SetThreadJobMonitorCreationResponse>({
        method: FEDERATION_BACKEND_METHODS.setThreadJobMonitorCreation,
        params: request,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error("Update PwrAgent on the owning instance to change Job Monitors over Federation.");
      }
      throw error;
    }
  }

  async checkThreadBranchDrift(
    request: CheckThreadBranchDriftRequest,
  ): Promise<CheckThreadBranchDriftResponse> {
    return await this.rpc.request<CheckThreadBranchDriftResponse>({
      method: FEDERATION_BACKEND_METHODS.checkThreadBranchDrift,
      params: request,
    });
  }

  async updateThreadExpectedBranch(
    request: UpdateThreadExpectedBranchRequest,
  ): Promise<UpdateThreadExpectedBranchResponse> {
    return await this.rpc.request<UpdateThreadExpectedBranchResponse>({
      method: FEDERATION_BACKEND_METHODS.updateThreadExpectedBranch,
      params: request,
    });
  }

  async retainThreadBranchDrift(
    request: RetainThreadBranchDriftRequest,
  ): Promise<RetainThreadBranchDriftResponse> {
    return await this.rpc.request<RetainThreadBranchDriftResponse>({
      method: FEDERATION_BACKEND_METHODS.retainThreadBranchDrift,
      params: request,
    });
  }

  async submitServerRequest(
    request: SubmitServerRequestRequest,
  ): Promise<SubmitServerRequestResponse> {
    const { answerImages, ...rest } = request;
    if (!answerImages?.length) {
      return await this.rpc.request<SubmitServerRequestResponse>({
        method: FEDERATION_BACKEND_METHODS.submitServerRequest,
        params: rest,
      });
    }
    // Owner-local paths mean nothing on the owner, so the screenshots travel
    // as uploaded blobs, as a turn's images do.
    if (!this.prepareTurnInput) {
      throw new Error("Screenshots cannot be sent to this instance.");
    }
    const images = await this.prepareTurnInput(
      answerImages.map((entry) => entry.image),
    );
    const wireAnswerImages = answerImages.flatMap((entry, index) => {
      const image = images[index];
      return image ? [{ questionId: entry.questionId, image }] : [];
    });
    if (wireAnswerImages.length !== answerImages.length) {
      throw new Error("Screenshots could not be uploaded.");
    }
    return await this.rpc.request<SubmitServerRequestResponse>({
      method: FEDERATION_BACKEND_METHODS.submitServerRequest,
      params: {
        ...rest,
        answerImages: wireAnswerImages,
      } satisfies FederationWireSubmitServerRequestRequest,
    });
  }

  async approveGuardianDeniedAction(
    request: ApproveGuardianDeniedActionRequest,
  ): Promise<ApproveGuardianDeniedActionResponse> {
    return await this.rpc.request<ApproveGuardianDeniedActionResponse>({
      method: FEDERATION_BACKEND_METHODS.approveGuardianDeniedAction,
      params: request,
    });
  }

  async runCodexEnvironmentAction(
    request: RunCodexEnvironmentActionRequest,
  ): Promise<RunCodexEnvironmentActionResponse> {
    return await this.rpc.request<RunCodexEnvironmentActionResponse>({
      method: FEDERATION_BACKEND_METHODS.runCodexEnvironmentAction,
      params: request,
    });
  }

  async listBackgroundTerminals(request: ListBackgroundTerminalsRequest): Promise<ListBackgroundTerminalsResponse> {
    try {
      return await this.rpc.request<ListBackgroundTerminalsResponse>({
        method: FEDERATION_BACKEND_METHODS.listBackgroundTerminals,
        params: request,
        singleFlightKey: singleFlightRpcKey(FEDERATION_BACKEND_METHODS.listBackgroundTerminals, request),
      });
    } catch (error) {
      // An owner from before this method lists nothing; the viewer stops
      // asking instead of showing the RPC failure as an error.
      if (hasFederationErrorCode(error, "method_not_found")) {
        return { supported: false, terminals: [] };
      }
      throw error;
    }
  }

  async terminateBackgroundTerminal(request: TerminateBackgroundTerminalRequest): Promise<TerminateBackgroundTerminalResponse> {
    try {
      return await this.rpc.request<TerminateBackgroundTerminalResponse>({
        method: FEDERATION_BACKEND_METHODS.terminateBackgroundTerminal,
        params: request,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) {
        throw new Error("Update PwrAgent on the owning instance to stop agent commands over Federation.", { cause: error });
      }
      throw error;
    }
  }

  async stopCodexEnvironmentAction(
    request: StopCodexEnvironmentActionRequest,
  ): Promise<StopCodexEnvironmentActionResponse> {
    return await this.rpc.request<StopCodexEnvironmentActionResponse>({
      method: FEDERATION_BACKEND_METHODS.stopCodexEnvironmentAction,
      params: request,
    });
  }

  async setCodexThreadEnvironment(
    request: SetCodexThreadEnvironmentRequest,
  ): Promise<SetCodexThreadEnvironmentResponse> {
    return await this.rpc.request<SetCodexThreadEnvironmentResponse>({
      method: FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment,
      params: request,
      timeoutMs: null,
    });
  }

  async refreshDirectoryGitStatuses(
    request: RefreshDirectoryGitStatusesRequest,
  ): Promise<RefreshDirectoryGitStatusesResponse> {
    return await this.rpc.request<RefreshDirectoryGitStatusesResponse>({
      method: FEDERATION_BACKEND_METHODS.refreshDirectoryGitStatuses,
      params: request,
    });
  }

  async refreshThreadPullRequests(
    request: FederationRefreshThreadPullRequestsRequest,
  ): Promise<RefreshThreadPullRequestsResponse> {
    return await this.rpc.request<RefreshThreadPullRequestsResponse>({
      method: FEDERATION_BACKEND_METHODS.refreshThreadPullRequests,
      params: request,
      singleFlightKey: singleFlightRpcKey(FEDERATION_BACKEND_METHODS.refreshThreadPullRequests, {
        backend: request.backend,
        threadId: request.threadId,
      }),
    });
  }

  async refreshThreadGitWorkingState(
    request: RefreshOwnedThreadGitWorkingStateRequest,
  ): Promise<RefreshThreadGitWorkingStateResponse> {
    return await this.rpc.request<RefreshThreadGitWorkingStateResponse>({
      method: FEDERATION_BACKEND_METHODS.refreshThreadGitWorkingState,
      params: request,
      singleFlightKey: singleFlightRpcKey(FEDERATION_BACKEND_METHODS.refreshThreadGitWorkingState, {
        backend: request.backend,
        threadId: request.threadId,
      }),
    });
  }

  async ensureDirectoryLaunchpad(
    request: EnsureDirectoryLaunchpadRequest,
  ): Promise<EnsureDirectoryLaunchpadResponse> {
    return await this.rpc.request<EnsureDirectoryLaunchpadResponse>({
      method: FEDERATION_BACKEND_METHODS.ensureDirectoryLaunchpad,
      params: request,
    });
  }

  async listRecentFileReferences(): Promise<ListRecentFileReferencesResponse> {
    return await this.rpc.request<ListRecentFileReferencesResponse>({
      method: FEDERATION_BACKEND_METHODS.listRecentFileReferences,
      params: {},
    });
  }

  async recordRecentFileReferences(
    request: RecordRecentFileReferencesRequest,
  ): Promise<void> {
    await this.rpc.request<void>({
      method: FEDERATION_BACKEND_METHODS.recordRecentFileReferences,
      params: request,
    });
  }

  async listModelSettingsRecents(
    request: ListModelSettingsRecentsRequest,
  ): Promise<ListModelSettingsRecentsResponse> {
    return await this.rpc.request<ListModelSettingsRecentsResponse>({
      method: FEDERATION_BACKEND_METHODS.listModelSettingsRecents,
      params: request,
    });
  }

  async recordModelSettingsRecent(
    request: RecordModelSettingsRecentRequest,
  ): Promise<void> {
    await this.rpc.request<void>({
      method: FEDERATION_BACKEND_METHODS.recordModelSettingsRecent,
      params: request,
    });
  }

  async attachDirectoryToThread(
    request: AttachDirectoryToThreadRequest,
  ): Promise<AttachDirectoryToThreadResponse> {
    return await this.rpc.request<AttachDirectoryToThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.attachDirectoryToThread,
      params: request,
    });
  }

  async detachDirectoryFromThread(
    request: DetachDirectoryFromThreadRequest,
  ): Promise<DetachDirectoryFromThreadResponse> {
    return await this.rpc.request<DetachDirectoryFromThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.detachDirectoryFromThread,
      params: request,
    });
  }

  async listWorktreeUnpublishedCommits(
    request: ListWorktreeUnpublishedCommitsRequest,
  ): Promise<ListWorktreeUnpublishedCommitsResponse> {
    return await this.rpc.request<ListWorktreeUnpublishedCommitsResponse>({
      method: FEDERATION_BACKEND_METHODS.listWorktreeUnpublishedCommits,
      params: request,
    });
  }

  async getWorktreeUnpublishedCommitDiff(
    request: GetWorktreeUnpublishedCommitDiffRequest,
  ): Promise<GetWorktreeUnpublishedCommitDiffResponse> {
    return await this.rpc.request<GetWorktreeUnpublishedCommitDiffResponse>({
      method: FEDERATION_BACKEND_METHODS.getWorktreeUnpublishedCommitDiff,
      params: request,
    });
  }

  async materializeDirectoryLaunchpad(
    request: MaterializeDirectoryLaunchpadRequest,
    options?: MaterializeDirectoryLaunchpadOptions,
  ): Promise<MaterializeDirectoryLaunchpadResponse> {
    const qualified = request.input && this.qualifyThreadLinks(request.input);
    const input = qualified && this.prepareTurnInput
      ? await this.prepareTurnInput(qualified)
      : qualified;
    return await this.rpc.request<MaterializeDirectoryLaunchpadResponse>({
      method: FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      timeoutMs: null,
      params: {
        ...request,
        ...(input ? { input } : {}),
        ...(options?.messageOrigin
          ? { messageOrigin: options.messageOrigin }
          : {}),
      } satisfies FederationMaterializeDirectoryLaunchpadRequest,
    });
  }

  async manageLaunchpadCreation(request: LaunchpadCreationRequest): Promise<LaunchpadCreationResponse> {
    return await this.rpc.request<LaunchpadCreationResponse>({
      method: FEDERATION_BACKEND_METHODS.manageLaunchpadCreation,
      params: request,
    });
  }

  async handoffThreadWorkspace(
    request: HandoffThreadWorkspaceRequest,
  ): Promise<HandoffThreadWorkspaceResponse> {
    // Older owners know only the original method and must refuse these moves.
    const toNewWorktree = request.direction === "worktree-to-worktree" || Boolean(request.baseRef);
    try {
      return await this.rpc.request<HandoffThreadWorkspaceResponse>({
        method: toNewWorktree
          ? FEDERATION_BACKEND_METHODS.handoffThreadWorkspaceToNewWorktree
          : FEDERATION_BACKEND_METHODS.handoffThreadWorkspace,
        params: request,
      });
    } catch (error) {
      if (toNewWorktree && hasFederationErrorCode(error, "method_not_found")) {
        throw new Error(HANDOFF_TO_NEW_WORKTREE_UNSUPPORTED_MESSAGE);
      }
      throw error;
    }
  }

  // Both run Git on the owner, which can take a while on a large checkout.
  async recreateThreadWorktree(
    request: RecreateThreadWorktreeRequest,
  ): Promise<RecreateThreadWorktreeResponse> {
    return await this.rpc.request<RecreateThreadWorktreeResponse>({
      method: FEDERATION_BACKEND_METHODS.recreateThreadWorktree,
      params: request,
      timeoutMs: 120_000,
    });
  }

  async moveThreadToMainCheckout(
    request: MoveThreadToMainCheckoutRequest,
  ): Promise<MoveThreadToMainCheckoutResponse> {
    return await this.rpc.request<MoveThreadToMainCheckoutResponse>({
      method: FEDERATION_BACKEND_METHODS.moveThreadToMainCheckout,
      params: request,
      timeoutMs: 120_000,
    });
  }

  /** An owner too old to read locks reports none: its handoff keeps a locked worktree. */
  async readThreadWorktreeLock(
    request: ReadThreadWorktreeLockRequest,
  ): Promise<ReadThreadWorktreeLockResponse> {
    try {
      return await this.rpc.request<ReadThreadWorktreeLockResponse>({
        method: FEDERATION_BACKEND_METHODS.readThreadWorktreeLock,
        params: request,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) return { worktreePath: request.worktreePath };
      throw error;
    }
  }

  /** Checkpoints and removes on the owner, which can take a while. */
  async removeLockedThreadWorktrees(
    request: RemoveLockedThreadWorktreesRequest,
  ): Promise<RemoveLockedThreadWorktreesResponse> {
    try {
      return await this.rpc.request<RemoveLockedThreadWorktreesResponse>({
        method: FEDERATION_BACKEND_METHODS.removeLockedThreadWorktrees,
        params: request,
        timeoutMs: 300_000,
      });
    } catch (error) {
      if (hasFederationErrorCode(error, "method_not_found")) throw new Error(REMOVE_LOCKED_WORKTREES_UNSUPPORTED_MESSAGE);
      throw error;
    }
  }

  async renameThread(
    request: RenameThreadRequest,
  ): Promise<RenameThreadResponse> {
    return await this.rpc.request<RenameThreadResponse>({
      method: FEDERATION_BACKEND_METHODS.renameThread,
      params: request,
    });
  }

  async openApplication(
    request: OpenDesktopApplicationRequest,
  ): Promise<OpenDesktopApplicationResponse> {
    return await this.rpc.request<OpenDesktopApplicationResponse>({
      method: FEDERATION_BACKEND_METHODS.openApplication,
      params: request,
    });
  }

  async applicationWorkspaceExists(targetPath: string): Promise<boolean> {
    return await this.rpc.request<boolean>({
      method: FEDERATION_BACKEND_METHODS.applicationWorkspaceExists,
      params: { targetPath },
    });
  }

  async readApplications(): Promise<DesktopApplicationsSnapshot> {
    return await this.rpc.request<DesktopApplicationsSnapshot>({
      method: FEDERATION_BACKEND_METHODS.readApplications,
      params: {},
    });
  }

  async readMessagingPlatformStatuses(): Promise<MessagingPlatformStatus[]> {
    return await this.rpc.request<MessagingPlatformStatus[]>({
      method: FEDERATION_BACKEND_METHODS.readMessagingPlatformStatuses,
      params: {},
    });
  }

  async readPwrSnapConnectionStatus(): Promise<PwrSnapConnectionStatus> {
    return await this.rpc.request<PwrSnapConnectionStatus>({
      method: FEDERATION_BACKEND_METHODS.readPwrSnapConnectionStatus,
      params: {},
    });
  }

  async getLoadStatus(): Promise<FederationLoadStatus> {
    return await this.rpc.request<FederationLoadStatus>({
      method: FEDERATION_BACKEND_METHODS.getLoadStatus,
      params: {},
      timeoutMs: FEDERATION_LOAD_STATUS_TIMEOUT_MS,
    });
  }

  async trustCodexProject(
    request: TrustCodexProjectRequest,
  ): Promise<TrustCodexProjectResponse> {
    return await this.rpc.request<TrustCodexProjectResponse>({
      method: FEDERATION_BACKEND_METHODS.trustCodexProject,
      params: request,
    });
  }

  async setCelestialIcon(
    request: SetCelestialIconRequest,
  ): Promise<SetCelestialIconResponse> {
    return await this.rpc.request<SetCelestialIconResponse>({
      method: FEDERATION_BACKEND_METHODS.setCelestialIcon,
      params: request,
    });
  }

  async setFederationShortName(
    request: SetFederationShortNameRequest,
  ): Promise<SetFederationShortNameResponse> {
    return await this.rpc.request<SetFederationShortNameResponse>({
      method: FEDERATION_BACKEND_METHODS.setFederationShortName,
      params: request,
    });
  }

  async starMapIntake(
    request: FederationStarMapIntakeRequest,
  ): Promise<StarMapIntakeResponse> {
    const attachments = request.attachments && this.prepareTurnInput
      ? await this.prepareTurnInput(
          request.attachments as AppServerTurnInputItem[],
        )
      : request.attachments;
    return await this.rpc.request<StarMapIntakeResponse>({
      method: FEDERATION_BACKEND_METHODS.starMapIntake,
      params: {
        ...request,
        ...(attachments ? { attachments } : {}),
      } satisfies FederationWireStarMapIntakeRequest,
      // Resolution + thread materialization can outlive the default 30s
      // (Grok call + worktree preparation), so give intake a longer leash.
      timeoutMs: 120_000,
    });
  }

  async readFactoryPeerLocalItems(
    request: FactoryPeerLocalItemsRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryPeerLocalItemsResponse> {
    return await this.rpc.request<FactoryPeerLocalItemsResponse>({
      method: FEDERATION_BACKEND_METHODS.readFactoryPeerLocalItems,
      params: request,
      timeoutMs: 15_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async readFactoryPeerPrStates(
    request: FactoryPeerPrStatesRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryPeerPrStatesResponse> {
    return await this.rpc.request<FactoryPeerPrStatesResponse>({
      method: FEDERATION_BACKEND_METHODS.readFactoryPeerPrStates,
      params: request,
      timeoutMs: 15_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async advanceFactoryLocalStep(
    request: Omit<FactoryAdvanceLocalStepRequestPayload, "instanceId">,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryAdvanceLocalStepResultPayload> {
    return await this.rpc.request<FactoryAdvanceLocalStepResultPayload>({
      method: FEDERATION_BACKEND_METHODS.advanceFactoryLocalStep,
      params: request,
      timeoutMs: 90_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async openFactoryLocalPullRequest(
    request: Omit<FactoryOpenLocalPrRequestPayload, "instanceId">,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryOpenLocalPrResultPayload> {
    return await this.rpc.request<FactoryOpenLocalPrResultPayload>({
      method: FEDERATION_BACKEND_METHODS.openFactoryLocalPullRequest,
      params: request,
      timeoutMs: 120_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async listFactoryPeerProjects(
    request: FactoryPeerProjectsRequest = { includeUntracked: true },
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryPeerProjectsResponse> {
    return await this.rpc.request<FactoryPeerProjectsResponse>({
      method: FEDERATION_BACKEND_METHODS.listFactoryPeerProjects,
      params: request,
      timeoutMs: 10_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async readFactoryPeerPolicies(
    request: FactoryPeerPoliciesRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryPeerPoliciesResponse> {
    return await this.rpc.request<FactoryPeerPoliciesResponse>({
      method: FEDERATION_BACKEND_METHODS.readFactoryPeerPolicies,
      params: request,
      timeoutMs: 10_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async setFactoryPeerAutopilotMode(
    request: FactorySetPeerAutopilotModeRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactorySetPeerAutopilotModeResponse> {
    return await this.rpc.request<FactorySetPeerAutopilotModeResponse>({
      method: FEDERATION_BACKEND_METHODS.setFactoryPeerAutopilotMode,
      params: request,
      timeoutMs: 15_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async syncFactoryRefineryAssignment(
    request: FactorySyncRefineryAssignmentRequest,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactorySyncRefineryAssignmentResponse> {
    return await this.rpc.request<FactorySyncRefineryAssignmentResponse>({
      method: FEDERATION_BACKEND_METHODS.syncFactoryRefineryAssignment,
      params: request,
      timeoutMs: 10_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }

  async controlFactoryThreadContinuation(
    request: Omit<FactoryControlThreadContinuationRequest, "instanceId">,
    rpcOptions?: FederationRpcRequestOptions,
  ): Promise<FactoryControlThreadContinuationResult> {
    return await this.rpc.request<FactoryControlThreadContinuationResult>({
      method: FEDERATION_BACKEND_METHODS.controlFactoryThreadContinuation,
      params: request,
      timeoutMs: 90_000,
      ...(rpcOptions?.deadlineAt !== undefined ? { deadlineAt: rpcOptions.deadlineAt } : {}),
      ...(rpcOptions?.signal ? { signal: rpcOptions.signal } : {}),
    });
  }
}
