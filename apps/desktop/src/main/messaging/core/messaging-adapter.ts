import type { SavedPromptsListRequest, SavedPromptsListResult } from "@pwragent/shared/saved-prompts";
import type {
  AgentEvent,
  CancelThreadExecutionModeQueueRequest,
  CancelThreadExecutionModeQueueResponse,
  CancelQueuedTurnRequest,
  CancelQueuedTurnResponse,
  ReadQueuedTurnRequest,
  ReadQueuedTurnResponse,
  CompactThreadRequest,
  CompactThreadResponse,
  EnsureDirectoryLaunchpadRequest,
  EnsureDirectoryLaunchpadResponse,
  InterruptTurnRequest,
  InterruptTurnResponse,
  MaterializeDirectoryLaunchpadOptions,
  MaterializeDirectoryLaunchpadRequest,
  MaterializeDirectoryLaunchpadResponse,
  SetAcpSessionRuntimeOptionRequest,
  SetAcpSessionRuntimeOptionResponse,
  SetThreadExecutionModeRequest,
  SetThreadExecutionModeResponse,
  SetThreadModelSettingsRequest,
  SetThreadModelSettingsResponse,
  StartThreadRequest,
  StartThreadResponse,
  StartReviewRequest,
  StartReviewResponse,
  StartTurnRequest,
  StartTurnResponse,
  SteerTurnRequest,
  SteerTurnResponse,
  ApproveGuardianDeniedActionRequest,
  ApproveGuardianDeniedActionResponse,
  SubmitServerRequestRequest,
  SubmitServerRequestResponse,
  UpdateDirectoryLaunchpadRequest,
  UpdateDirectoryLaunchpadResponse,
} from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerListSkillsRequest,
  AppServerListSkillsResponse,
  AppServerThreadMessageOrigin,
  AppServerThreadPlanEntry,
  AppServerThreadStatus,
  HandoffThreadWorkspaceRequest,
  HandoffThreadWorkspaceResponse,
  ReadThreadWorktreeLockRequest,
  ReadThreadWorktreeLockResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CreateScheduledThreadActionRequest,
  ListScheduledThreadActionsRequest,
  ListScheduledThreadActionsResponse,
  ScheduledThreadActionIdRequest,
  ScheduledThreadActionMutationResponse,
  UpdateScheduledThreadActionRequest,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import type {
  GetNavigationSnapshotRequest,
  NavigationQueryRequest,
  NavigationQueryPage,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  NavigationLaunchpadConfigRequest,
  NavigationLaunchpadConfigResponse,
  NavigationSnapshot,
  NavigationThreadSummary,
  ThreadAgentMetadata,
  ThreadAdmissionState,
  ThreadMessagingBindingTransition,
  SetThreadLockRequest,
  SetThreadLockResponse,
} from "@pwragent/shared/contracts/navigation";
import type {
  FederationTarget,
  FederatedThreadRef,
  FederationInstanceId,
} from "@pwragent/shared/contracts/federation";
import type { ListBackendsRequest, ListBackendsResponse } from "@pwragent/shared/contracts/backend";
import type {
  ListThreadTodosRequest,
  ListThreadTodosResponse,
  ResolveThreadTodoRequest,
  RunThreadTodoActionRequest,
  SetThreadTodoAccessRequest,
  SetThreadTodoItemCheckedRequest,
  ThreadTodoMutationResponse,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  MessagingDeliveryControl,
  MessagingDeliveryResult,
  MessagingDeliveryScope,
  MessagingRateLimitInfo,
  MessagingAttachmentDownloadRequest,
  MessagingAttachmentDownloadResult,
  MessagingCapabilityProfile,
  MessagingDirectorySearchRequest,
  MessagingDirectorySearchResult,
  MessagingClientRateLimitStrategy,
  MessagingInboundEvent,
  MessagingImagePart,
  MessagingAdapterAuthorizationUpdate,
  MessagingAdapterRenderingPreferencesUpdate,
  MessagingChannelRef,
  MessagingConversationTitleSupportRequest,
  MessagingConversationTitleUpdateRequest,
  MessagingConversationTitleUpdateResult,
  MessagingManagedConversationActionRequest,
  MessagingManagedConversationActionResult,
  MessagingManagedConversationCreateRequest,
  MessagingManagedConversationCreateResult,
  MessagingManagedConversationRightsRequest,
  MessagingManagedConversationRightsResult,
  MessagingPrivateConversationResolveRequest,
  MessagingPrivateConversationResolveResult,
  MessagingReconnectInfo,
  MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";

export type {
  MessagingConversationTitleSupportRequest,
  MessagingConversationTitleUpdateRequest,
  MessagingConversationTitleUpdateResult,
} from "@pwragent/messaging-interface";

export type MessagingLastAssistantReply = {
  createdAt?: number;
  text: string;
};

export type MessagingActiveBackendTurn = {
  backend: AppServerBackendKind;
  threadId: string;
  turnId: string;
};

/**
 * Targeted state needed to admit one bound-thread reply. This projection must
 * stay independent of navigation-wide Git, PR, launchpad, directory, and
 * federation enrichment.
 */
export type MessagingThreadAdmissionState = ThreadAdmissionState;

export type MessagingAdapter = {
  /** Stable provider account/workspace identity, never a credential or username. */
  retainedSourceConnectionId?(): string | undefined;
  /** Reapply provider admission to a retained source without dispatching a new inbound event. */
  authorizeRetainedSource?(event: MessagingInboundEvent, verifyAccess?: boolean): boolean | undefined | Promise<boolean | undefined>;
  isAuthorizedNoticeDestination?(channel: MessagingChannelRef): boolean;
  capabilityProfile: MessagingCapabilityProfile;
  clientRateLimitStrategy?: MessagingClientRateLimitStrategy;
  resolveDirectConversation?(userId: string): Promise<MessagingPrivateConversationResolveResult>;
  deliver(intent: MessagingSurfaceIntent, control?: MessagingDeliveryControl): Promise<MessagingDeliveryResult>;
  resolveDeliveryScope?(intent: MessagingSurfaceIntent): MessagingDeliveryScope | undefined;
  updateAuthorization?(update: MessagingAdapterAuthorizationUpdate): Promise<void>;
  updateRenderingPreferences?(
    update: MessagingAdapterRenderingPreferencesUpdate,
  ): Promise<void>;
  onRateLimit?(listener: (info: MessagingRateLimitInfo) => void): () => void;
  onReconnect?(listener: (info: MessagingReconnectInfo) => void): () => void;
  downloadAttachment?(
    request: MessagingAttachmentDownloadRequest,
  ): Promise<MessagingAttachmentDownloadResult>;
  setConversationTitle?(
    request: MessagingConversationTitleUpdateRequest,
  ): Promise<MessagingConversationTitleUpdateResult>;
  supportsConversationTitle?(
    request: MessagingConversationTitleSupportRequest,
  ): boolean;
  getManagedConversationRights?(
    request: MessagingManagedConversationRightsRequest,
  ): Promise<MessagingManagedConversationRightsResult>;
  createManagedConversation?(
    request: MessagingManagedConversationCreateRequest,
  ): Promise<MessagingManagedConversationCreateResult>;
  resolvePrivateConversation?(
    request: MessagingPrivateConversationResolveRequest,
  ): Promise<MessagingPrivateConversationResolveResult>;
  closeManagedConversation?(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  reopenManagedConversation?(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  deleteManagedConversation?(
    request: MessagingManagedConversationActionRequest,
  ): Promise<MessagingManagedConversationActionResult>;
  /**
   * Search the provider's people/app directory. Only meaningful when
   * `capabilityProfile.directory?.supportsActorSearch` is true; callers must
   * check the capability rather than probing for the method, so an adapter that
   * loses the scope at runtime can turn the capability off in one place.
   */
  searchDirectoryActors?(
    request: MessagingDirectorySearchRequest,
  ): Promise<MessagingDirectorySearchResult>;
};

export type MessagingBackendBridge = {
  listAgentPresets?(): import("@pwragent/shared/contracts/agent-presets").AgentPreset[];
  listAgentPresetConnections?(): Promise<Array<Pick<import("@pwragent/shared/contracts/mcp-connections").McpConnectionStatus,
    "id" | "displayName" | "enabled" | "configured" | "state">>>;
  listNavigationOwners?(): Promise<{ owners: Array<{ target?: Extract<FederationTarget, { scope: "remote" }>; label: string }>; omitted: number }>;
  getNavigationQueryPage?(request: NavigationQueryRequest): Promise<NavigationQueryPage>;
  getNavigationSelectedDetail?(request: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse>;
  getNavigationLaunchpadConfig?(request: NavigationLaunchpadConfigRequest): Promise<NavigationLaunchpadConfigResponse>;
  getNavigationSnapshot(
    request?: GetNavigationSnapshotRequest,
    options?: { onProgress?: (snapshot: NavigationSnapshot) => Promise<void> },
  ): Promise<NavigationSnapshot>;
  getThreadAdmissionState(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }): Promise<MessagingThreadAdmissionState>;
  /**
   * Storage roots no local-file read may reach. Read through the bridge rather
   * than the backend-registry singleton: that getter constructs a registry with
   * real machine ACP discovery, so reaching for it from a tool call would make
   * sending a file trigger a PATH scan, a release fetch, and a binary probe.
   */
  getLocalFilePrivateStorageRoots?(): readonly string[];
  resolveThreadTarget?(request: {
    backend: AppServerBackendKind;
    threadId: string;
    instanceId?: FederationInstanceId;
    includeRemote?: boolean;
  }): Promise<{
    thread: NavigationThreadSummary;
    federatedThread?: FederatedThreadRef;
  } | undefined>;
  readThreadAgentMetadata?(request: {
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<ThreadAgentMetadata | undefined>;
  readThreadStatus?(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    countsAsActivity?: boolean;
  }): Promise<AppServerThreadStatus | undefined>;
  readActiveTurn?(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }): Promise<MessagingActiveBackendTurn | undefined>;
  readThreadLastAssistantMessage?(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    countsAsActivity?: boolean;
  }): Promise<string | undefined>;
  readThreadLastAssistantReply?(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    countsAsActivity?: boolean;
  }): Promise<MessagingLastAssistantReply | undefined>;
  /**
   * The text of one assistant item, read through the thread protocol. A
   * final reply owed to a conversation is read back with it, never from a
   * copy PwrAgent kept.
   */
  readThreadAssistantReply?(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    turnId: string;
    itemId: string;
  }): Promise<string | undefined>;
  /**
   * The proposed plan still waiting on the operator, read from the end of the
   * thread's transcript with the rules desktop's plan card uses.
   */
  readThreadPendingPlan?(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }): Promise<AppServerThreadPlanEntry | undefined>;
  resolveAssistantMessageImages?(request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    /**
     * The completed assistant item from the event stream, when the reply
     * finished as one. A turn end resolves from it and its turn, never from a
     * transcript page.
     */
    item?: Record<string, unknown>;
    itemId?: string;
    text: string;
    threadId: string;
    turnId?: string;
  }): Promise<MessagingImagePart[]>;
  handoffThreadWorkspace?(
    request: HandoffThreadWorkspaceRequest,
  ): Promise<HandoffThreadWorkspaceResponse>;
  /** Someone else's Git lock on a thread's worktree, so a handoff can ask first. */
  readThreadWorktreeLock?(
    request: ReadThreadWorktreeLockRequest,
  ): Promise<ReadThreadWorktreeLockResponse>;
  ensureDirectoryLaunchpad?(
    request: EnsureDirectoryLaunchpadRequest,
  ): Promise<EnsureDirectoryLaunchpadResponse>;
  materializeDirectoryLaunchpad?(
    request: MaterializeDirectoryLaunchpadRequest,
    options?: MaterializeDirectoryLaunchpadOptions,
  ): Promise<MaterializeDirectoryLaunchpadResponse>;
  updateDirectoryLaunchpad?(
    request: UpdateDirectoryLaunchpadRequest,
  ): Promise<UpdateDirectoryLaunchpadResponse>;
  startThread?(request: StartThreadRequest): Promise<StartThreadResponse>;
  submitReview?(request: StartReviewRequest): Promise<
    | {
        status: "started";
        response: StartReviewResponse;
      }
    | {
        status: "scheduled";
        pendingReviewId: string;
        invokingTurnId: string;
      }
  >;
  startTurn(
    request: StartTurnRequest & { messageOrigin?: AppServerThreadMessageOrigin },
  ): Promise<StartTurnResponse>;
  /** @deprecated All bridges admit input to the owner FIFO; this flag no longer switches admission. */
  ownsTurnQueue?: boolean;
  readQueuedTurn?(request: ReadQueuedTurnRequest): Promise<ReadQueuedTurnResponse>;
  cancelQueuedTurn?(request: CancelQueuedTurnRequest): Promise<CancelQueuedTurnResponse>;
  listScheduledThreadActions?(
    request?: ListScheduledThreadActionsRequest,
  ): Promise<ListScheduledThreadActionsResponse>;
  createScheduledThreadAction?(
    request: CreateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse>;
  updateScheduledThreadAction?(
    request: UpdateScheduledThreadActionRequest,
  ): Promise<ScheduledThreadActionMutationResponse>;
  cancelScheduledThreadAction?(
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse>;
  sendScheduledThreadActionNow?(
    request: ScheduledThreadActionIdRequest,
  ): Promise<ScheduledThreadActionMutationResponse>;
  supportsMessagingPdfTools?(request: {
    federationTarget?: FederationTarget;
    backend: AppServerBackendKind;
    threadId: string;
  }): Promise<boolean>;
  steerTurn?(
    request: SteerTurnRequest & { messageOrigin?: AppServerThreadMessageOrigin },
  ): Promise<SteerTurnResponse>;
  compactThread?(request: CompactThreadRequest): Promise<CompactThreadResponse>;
  continueClaudeThreadInNewSession?(request: {
    threadId: string;
    federationTarget?: FederationTarget;
  }): Promise<{ threadId: string }>;
  /** This machine's saved prompts for a project checkout, for `/p`. */
  listSavedPrompts?(request: SavedPromptsListRequest): Promise<SavedPromptsListResult>;
  setThreadLock?(request: SetThreadLockRequest): Promise<SetThreadLockResponse>;
  interruptTurn?(request: InterruptTurnRequest): Promise<InterruptTurnResponse>;
  listSkills?(
    request?: AppServerListSkillsRequest,
  ): Promise<Pick<AppServerListSkillsResponse, "data" | "bundledSkillRoots">>;
  listBackends?(request?: ListBackendsRequest): Promise<ListBackendsResponse>;
  setThreadExecutionMode?(
    request: SetThreadExecutionModeRequest,
  ): Promise<SetThreadExecutionModeResponse>;
  setAcpSessionRuntimeOption?(
    request: SetAcpSessionRuntimeOptionRequest,
  ): Promise<SetAcpSessionRuntimeOptionResponse>;
  cancelThreadExecutionModeQueue?(
    request: CancelThreadExecutionModeQueueRequest,
  ): Promise<CancelThreadExecutionModeQueueResponse>;
  setThreadModelSettings?(
    request: SetThreadModelSettingsRequest,
  ): Promise<SetThreadModelSettingsResponse>;
  recordMessagingBindingTransition?(request: {
    backend: AppServerBackendKind;
    threadId: string;
    transition: ThreadMessagingBindingTransition;
  }): Promise<void>;
  submitServerRequest?(
    request: SubmitServerRequestRequest,
  ): Promise<SubmitServerRequestResponse>;
  approveGuardianDeniedAction?(
    request: ApproveGuardianDeniedActionRequest,
  ): Promise<ApproveGuardianDeniedActionResponse>;
  listThreadTodos?(
    request: ListThreadTodosRequest,
  ): Promise<ListThreadTodosResponse>;
  resolveThreadTodo?(
    request: ResolveThreadTodoRequest,
  ): Promise<ThreadTodoMutationResponse>;
  runThreadTodoAction?(
    request: RunThreadTodoActionRequest,
  ): Promise<ThreadTodoMutationResponse>;
  setThreadTodoItemChecked?(
    request: SetThreadTodoItemCheckedRequest,
  ): Promise<ThreadTodoMutationResponse>;
  setThreadTodoAccess?(
    request: SetThreadTodoAccessRequest,
  ): Promise<ThreadTodoMutationResponse>;
  listTodoMachineTargets?(): Promise<Array<{
    instanceId?: string;
    label: string;
    isLocal: boolean;
  }>>;
};

export class MessagingFederatedThreadTargetError extends Error {
  constructor(
    readonly code: "peer_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "MessagingFederatedThreadTargetError";
  }
}

export type MessagingInboundListener = (
  event: MessagingInboundEvent,
) => Promise<void> | void;

export type MessagingBackendEventListener = (
  event: AgentEvent,
) => Promise<void> | void;
