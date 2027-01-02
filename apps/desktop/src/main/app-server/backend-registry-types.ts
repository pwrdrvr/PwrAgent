import type { CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import type {
  FactoryPrivatePrReviewModelEvidence,
} from "@pwragent/shared/factory-private-pr-review";
import type { ArchiveDisplayDemand } from "./archive-display-demand";
import type { UsageLimitObservation } from "@pwragent/shared/contracts/usage-activity";
import type { LivePricingLines } from "./live-pricing-lines";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { OwnerThreadRegistry } from "@pwragent/owner-core/thread-storage";
import { delegatedTurnAttribution } from "./delegated-turn-attribution";
import type { TurnInputSource } from "@pwragent/owner-core/turn-input-source";
import type { ManagedReviewCandidateListResult } from "./managed-review-candidate-ledger";
import type { MaintenanceDiscoveryProgress } from "./unreferenced-worktrees";
import { ArchiveWorkspaceAdmission } from "./archive-cleanup-workspace-scope";
import {
  type TokenMiserCachedReplayIndex,
  type TokenMiserPricingIndex,
} from "./token-miser-ledger-index";
import { type ForgeAgentToolAccess } from "@pwragent/shared/contracts/forge-agent-tools";
import { type McpProjectToolApprovalOffer } from "@pwragent/shared/contracts/mcp-connections";
import {
  type ForgeAgentRuleAgent,
  type ForgeAgentToolRuleApprovalNote,
  type ForgeAgentToolRuleGroup,
} from "@pwragent/shared/contracts/forge-agent-tools";
import type { ListBackgroundTerminalsResponse } from "@pwragent/shared/contracts/background-terminals";
import type { ThreadStartupStageChange } from "@pwragent/shared/thread-startup-stages";
import { type ArchiveCleanupContext } from "./archive-cleanup-queue";
import type { ProjectHeldWakeupStorage } from "../storage/desktop-runtime-storage";
import type { RestartContinuationStorage } from "../storage/desktop-runtime-storage";
import {
  type ResolveProjectHeldWakeupsRequest,
  type ResolveProjectHeldWakeupsResponse,
  type ListProjectHeldWakeupsRequest,
  type ListProjectHeldWakeupsResponse,
  type SetProjectForgeAutomationRequest,
  type SetProjectForgeAutomationResponse,
} from "@pwragent/shared/project-forge-automation";
import { type PullRequestReferenceIdentity } from "../pr-status/forge-reference";
import type { ThreadPrAutoDispatchPreferenceChange } from "../pr-status/pr-auto-dispatch";
import type { PrAttachmentDemand } from "../pr-status/pr-detection";
import type {
  DynamicToolSpec as CodexDynamicToolSpec,
  ThreadForkParams as CodexThreadForkParams,
  ThreadStartParams as CodexThreadStartParams,
  ThreadSource as CodexThreadSource,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import type {
  OverlayStoreLike,
  DesktopOwnerStorage,
} from "../storage/desktop-overlay-store";
import { type McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import {
  type AppServerApprovalPolicy,
  type AppServerReasoningSummary,
  type ArchiveThreadRequest,
  type ArchiveThreadCleanupResult,
  type ArchiveThreadResponse,
  type AppServerListSkillsResponse,
  type AppServerNotification,
  type AppServerPendingThreadStart,
  type AppServerPendingRequestNotification,
  type AppServerReadThreadResponse,
  type AppServerThreadActivityEntry,
  type AppServerThreadActivityDetail,
  type AppServerReviewContext,
  type PinnedBranchReviewVerdict,
  type AppServerReviewCouldNotRun,
  type AppServerReviewOutput,
  type AppServerThreadImagePart,
  type AppServerThreadMessageOrigin,
  type AppServerThreadReplay,
  type AppServerThreadSummary,
  type AppServerTurnInputItem,
  type AppServerBackendKind,
  type CodexThreadEnvironmentRuntime,
  type ThreadExecutionMode,
  type WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  SetThreadSettledRequest,
  SetThreadSettledResponse,
} from "@pwragent/shared/contracts/thread-settle";
import {
  type MarkThreadSeenRequest,
  type MarkThreadSeenResponse,
  type SetThreadPinRequest,
  type SetThreadParentRequest,
  type SetThreadParentResponse,
  type SetThreadPinResponse,
  type NavigationDirectoryGitStatus,
  type NavigationDirectorySummary,
  type NavigationThreadSummary,
  type NavigationLaunchpadDefaults,
  type DetachThreadPullRequestRequest,
  type DetachThreadPullRequestResponse,
  type RefreshOwnedThreadGitWorkingStateRequest,
  type RefreshOwnedThreadPullRequestsRequest,
  type RefreshThreadGitWorkingStateResponse,
  type RefreshThreadPullRequestsResponse,
  type ThreadCodexInvalidIdRecovery,
  type ThreadOverlayState,
  type ThreadSubAgentSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  type AppServerCollaborationModeRequest,
  type CodexEnvironmentSetupProgressEvent,
  type CodexEnvironmentStartupFailure,
  type ControlActiveTurnResponse,
  type ForkThreadRequest,
  type ThreadStartupStageId,
  type ListThreadMcpServersResponse,
  type CancelThreadPrAutoDispatchRequest,
  type SendThreadPrAutoDispatchNowRequest,
  type StartReviewRequest,
  type SubmitServerRequestRequest,
} from "@pwragent/shared/contracts/agent";
import {
  type BackendAccountSummary,
  type BackendModelOption,
  type BackendRateLimitSummary,
  type CodexAppServerRestartStatus,
} from "@pwragent/shared/contracts/backend";
import { type CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import {
  type MarkProjectReadToolArgs,
  type MarkProjectReadResult,
  type CheckThreadPullRequestStatusToolArgs,
  type WatchThreadPullRequestToolArgs,
  type ThreadPullRequestAutomationStatus,
  type PwrAgentThreadInspectionRequest,
  type PwrAgentThreadInspectionResponse,
} from "@pwragent/shared/contracts/thread-tools";
import {
  type ThreadMaintenanceApplyRequest,
  type ThreadMaintenanceCoverage,
  type ThreadMaintenanceKeptThread,
  type ThreadMaintenanceRules,
  type ThreadMaintenanceRun,
  type ThreadMaintenanceScan,
} from "@pwragent/shared/thread-maintenance";
import {
  type PwrAgentThreadOrchestrationResponse,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import { type AcpUsageTurnCompletion, type ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { type HelperModelId, type HelperModelResolution } from "@pwragent/shared/helper-models";
import {
  type TaskMonitorResponse,
  type TaskMonitorUsageSnapshot,
} from "@pwragent/shared/contracts/task-monitor-tools";
import {
  CodexAppServerClient,
  type CodexPwrdrvrTokenMiserActivation,
  type CodexServerCapabilities,
  type HelperThreadToolCallHandler,
} from "../codex-app-server/desktop-client";
import {
  type CodexAppServerProcessSample,
  type CodexAppServerRecycleOutcome,
  type CodexAppServerRecycleSettings,
  type CodexAppServerRecycleStatus,
} from "../codex-app-server/app-server-recycle-policy";
import type { CodexAppServerRolloverOutcome } from "@pwragent/owner-core/codex-app-server/app-server-installation";
import {
  type CodexInvalidResponseMessageIdRecoveryResult,
  type CodexRecoveryBlockingTurn,
} from "../codex-app-server/invalid-response-message-id-recovery";
import { type DirectoryEnrichmentCaller } from "./thread-directory-enricher";
import { type WorktreeContainerCleanup } from "./worktree-container-service";
import { type ThreadArchiveCandidate } from "./thread-archive-sweeper";
import {
  ThreadTitleGenerationService,
  type ThreadTitleGenerator,
  type ThreadTitleGenerationResult,
} from "@pwragent/owner-core/thread-title-generation-service";
import {
  type ThreadTurnQueueEntry,
  type ThreadTurnQueueOrigin,
} from "@pwragent/owner-core/thread-turn-queue";
import type { MessagingStoreLike } from "../storage/desktop-runtime-storage";



export type InitializeResult = {
  serverInfo?: {
    name?: string;
    version?: string;
  };
  methods?: string[];
  userAgent?: string;
};

/** Saves one group of one (repository, agent) forge project rule. */
export type ForgeToolRuleWriter = (update: {
  repository: string;
  agent: ForgeAgentRuleAgent;
  group: ForgeAgentToolRuleGroup;
  level: ForgeAgentToolAccess | undefined;
}) => Promise<unknown>;

/** What the agent is told about how a forge write was approved. */
export type ForgeWriteApprovalNotes = {
  /** A project rule set to Allow ran the call without a card. */
  approval?: ForgeAgentToolRuleApprovalNote;
  /** The card's "Always allow" choice, and whether its rule was saved. */
  rememberedRule?:
    | { rule: string; saved: true }
    | { rule: string; saved: false; error: string };
};

export type BackendClient = {
  /** The bundled skill roots this App Server was given, and whether it registered them. */
  readSkillExtraRoots?(): { roots: readonly string[]; registered: boolean } | undefined;
  listBackgroundTerminals?(threadId: string): Promise<ListBackgroundTerminalsResponse>;
  terminateBackgroundTerminal?(threadId: string, processId: string): Promise<boolean>;
  cleanBackgroundTerminals?(threadId: string): Promise<boolean>;
  approveGuardianDeniedAction?(threadId: string, event: Record<string, unknown>): Promise<boolean>;
  listHooks?: CodexAppServerClient["listHooks"];
  batchWriteConfig?: CodexAppServerClient["batchWriteConfig"];
  readConfigRequirements?: CodexAppServerClient["readConfigRequirements"];
  consumeRateLimitResetCredit?: CodexAppServerClient["consumeRateLimitResetCredit"];
  sampleThread?: CodexAppServerClient["sampleThread"];
  cancelThreadSample?: CodexAppServerClient["cancelThreadSample"];
  exportThreadForHandoff?(threadId: string): Promise<import("@pwragent/shared/contracts/thread-instance-handoff").ThreadHandoffExport>;
  startDirectorWorker?: CodexAppServerClient["startDirectorWorker"];
  isDirectorWorker?: CodexAppServerClient["isDirectorWorker"];
  startRealtime?: CodexAppServerClient["startRealtime"];
  stopRealtime?: CodexAppServerClient["stopRealtime"];
  appendRealtimeText?: CodexAppServerClient["appendRealtimeText"];
  onRealtimeEvent?: CodexAppServerClient["onRealtimeEvent"];
  onRealtimeDisconnect?: CodexAppServerClient["onRealtimeDisconnect"];
  close(): Promise<void>;
  getInitializeResult(): Promise<InitializeResult>;
  readServerCapabilities?(): Promise<CodexServerCapabilities>;
  hasPendingFirstTurn?: CodexAppServerClient["hasPendingFirstTurn"];
  readThreadGoal?: CodexAppServerClient["readThreadGoal"];
  setThreadGoal?: CodexAppServerClient["setThreadGoal"];
  clearThreadGoal?: CodexAppServerClient["clearThreadGoal"];
  isTokenMiserActivationNegotiated?(): boolean;
  readCodexHome?(): Promise<string>;
  readConfiguredMcpServerNames?(params?: {
    cwd?: string;
  }): Promise<string[]>;
  invalidateThreadListings?: CodexAppServerClient["invalidateThreadListings"];
  shouldDeferArchivedThreadMetadataRefresh?: CodexAppServerClient["shouldDeferArchivedThreadMetadataRefresh"];
  scheduleArchivedThreadMetadataRefresh?: CodexAppServerClient["scheduleArchivedThreadMetadataRefresh"];
  checkPinnedNavigationArchiveDisplay?: CodexAppServerClient["checkPinnedNavigationArchiveDisplay"];
  checkThreadLinkArchiveDisplay?: CodexAppServerClient["checkThreadLinkArchiveDisplay"];
  listThreads(
    params?: {
      archived?: boolean;
      enrichDirectories?: boolean;
      revalidateDirectories?: boolean;
      filter?: string;
      limit?: number;
      maxPages?: number;
      requireComplete?: boolean;
      skipArchivedMetadataRefresh?: boolean;
      cacheOnlyArchivedMetadata?: boolean;
      deadlineAt?: number;
    },
    diagnostics?: { callerReason?: string; ownerId?: string },
    /** Called when rows are returned with an unexhausted cursor, including on a coalesced read. */
    onIncompletePageWalk?: () => void,
  ): Promise<AppServerThreadSummary[]>;
  listArchiveCleanupThreadsPage?: CodexAppServerClient["listArchiveCleanupThreadsPage"];
  readArchivedThreadMembership?: CodexAppServerClient["readArchivedThreadMembership"];
  /** The listing above honors `sortKey: "updated_at"`. */
  archiveCleanupRecencyReads?: boolean;
  readArchiveCleanupThreadSummary?: CodexAppServerClient["readArchiveCleanupThreadSummary"];
  enrichArchiveCleanupThreads?: CodexAppServerClient["enrichArchiveCleanupThreads"];
  listNativeSubAgentThreads?(
    params?: {
      ancestorThreadId?: string;
      filter?: string;
      limit?: number;
      all?: boolean;
      archived?: boolean;
      includeInternalSubAgents?: boolean;
    },
    diagnostics?: { callerReason?: string; ownerId?: string },
  ): Promise<AppServerThreadSummary[]>;
  /** A thread's configured model, without reading its turns. */
  readThreadModelSettings?(params: {
    threadId: string;
  }): Promise<{ model?: string; reasoningEffort?: string } | undefined>;
  readThreadPricingSnapshot?: CodexAppServerClient["readThreadPricingSnapshot"];
  /** The configured Codex model provider a thread runs on, if Codex reported one. */
  modelProviderForThread?(threadId: string): string | undefined;
  /** Any model provider Codex reported for a thread, `openai` for its default. */
  reportedModelProviderForThread?(threadId: string): string | undefined;
  enrichThreadDirectories?(
    threads: AppServerThreadSummary[],
    caller?: DirectoryEnrichmentCaller,
  ): Promise<AppServerThreadSummary[]>;
  deleteThread?(params: { threadId: string }): Promise<{ threadId: string }>;
  discardUnusedThread?(params: { threadId: string }): Promise<void>;
  archiveThread?(params: { threadId: string }): Promise<{ threadId: string }>;
  retireReviewThread?: CodexAppServerClient["retireReviewThread"];
  restoreThread?(params: { threadId: string }): Promise<{ threadId: string }>;
  renameThread?(params: { threadId: string; name: string }): Promise<{ threadId: string }>;
  updateThreadMetadata?(params: {
    daybreakEnabled?: boolean;
    threadId: string;
    gitInfo?: {
      branch?: string | null;
      originUrl?: string | null;
      sha?: string | null;
    } | null;
  }): Promise<{ threadId: string }>;
  updateThreadWorkspace?(params: {
    threadId: string;
    cwd: string;
  }): Promise<{ threadId: string }>;
  generateTitle?: ThreadTitleGenerator["generateTitle"];
  resolveHelperModelSelection?(params: {
    helper: HelperModelId;
    model?: string;
    reasoningEffort?: string;
  }): Promise<HelperModelResolution>;
  generateStructuredObject?(params: {
    requireExactModel?: boolean;
    signal?: AbortSignal;
    helper: HelperModelId;
    model?: string;
    reasoningEffort?: string;
    prompt: string;
    schema: Record<string, unknown>;
    system?: string;
    disableExecution?: boolean;
    isMatch: (record: Record<string, unknown>) => boolean;
    timeoutMs?: number;
    /** Model answering budget, separate from the protocol round-trips. */
    turnTimeoutMs?: number;
  }): ReturnType<ThreadTitleGenerator["generateTitle"]>;
  /**
   * One ephemeral helper turn that may call the supplied PwrAgent dynamic
   * tools. Optional: only Codex advertises dynamic tools, so a backend
   * without it simply has no agent-driven intake path.
   */
  runHelperToolTurn?(params: {
    helper: HelperModelId;
    model?: string;
    reasoningEffort?: string;
    prompt: string;
    system?: string;
    dynamicTools: CodexDynamicToolSpec[];
    onToolCall: HelperThreadToolCallHandler;
    timeoutMs?: number;
    turnTimeoutMs?: number;
  }): Promise<{ status: "ok" } | { status: "failed"; reason: string }>;
  listSkills(params?: {
    cwd?: string;
    cwds?: string[];
  }): Promise<AppServerListSkillsResponse["data"]>;
  onNotification(
    listener: (notification: AppServerNotification) => void | Promise<void>
  ): () => void;
  onRequest?(
    listener: (
      request: AppServerPendingRequestNotification
    ) => Promise<unknown> | unknown
  ): () => void;
  readThread(params: {
    threadId: string;
    deferCommandOutput?: boolean;
    includeTurns?: boolean;
    before?: string;
    limit?: number;
  }): Promise<AppServerReadThreadResponse["replay"]>;
  readThreadCompletionDelta?: CodexAppServerClient["readThreadCompletionDelta"];
  readHistoryTail?: CodexAppServerClient["readHistoryTail"];
  readThreadSummary?(threadId: string, options?: { ifRunning?: boolean }): Promise<AppServerThreadSummary>;
  readThreadName?(threadId: string): Promise<string | undefined>;
  readThreadActivity?(params: { threadId: string; turnId: string; entryId: string; itemIds?: string[] }): Promise<AppServerThreadActivityEntry>;
  readThreadToolInvocation?(params: { threadId: string; turnId: string; itemId: string }): Promise<AppServerThreadActivityDetail[]>;
  readThreadTurn?(params: { threadId: string; turnId: string }): Promise<AppServerThreadReplay>;
  prepareFreshNativeVoiceThread?(params: Parameters<CodexAppServerClient["refreshThreadTools"]>[0]): Promise<boolean>;
  resumeNativeVoiceThread?(params: Parameters<CodexAppServerClient["resumeNativeVoiceThread"]>[0]): Promise<void>;
  refreshThreadTools?(params: Parameters<CodexAppServerClient["refreshThreadTools"]>[0]): Promise<void>;
  injectThreadItems?(params: { threadId: string; items: unknown[] }): Promise<void>;
  provideThreadDeveloperInstructions?: CodexAppServerClient["provideThreadDeveloperInstructions"];
  provideThreadSkillExclusions?: CodexAppServerClient["provideThreadSkillExclusions"];
  replaceThreadDeveloperInstructions?(
    params: Parameters<CodexAppServerClient["replaceThreadDeveloperInstructions"]>[0],
  ): Promise<void>;
  startThread(params: {
    skillExclusions?: readonly string[];
    cwd?: string;
    ephemeral?: boolean;
    model?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    approvalsReviewer?: "user" | "auto_review";
    sandbox?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
    cyberAccessProgram?: CyberAccessProgram;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    config?: CodexThreadStartParams["config"];
    defaultModeRequestUserInput?: boolean;
    dynamicTools?: CodexDynamicToolSpec[];
    threadSource?: CodexThreadSource;
    pwrdrvrTokenMiser?: CodexPwrdrvrTokenMiserActivation;
    developerInstructions?: string;
    includeStartScope?: boolean;
  }): Promise<{ threadId: string; codexHome?: string }>;
  forkThread?(params: {
    skillExclusions?: readonly string[];
    threadId: string;
    lastTurnId?: string;
    beforeTurnId?: string;
    path?: string;
    cwd?: string;
    model?: string;
    modelProvider?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    approvalsReviewer?: "user" | "auto_review";
    sandbox?: string;
    serviceTier?: string;
    fastMode?: boolean;
    deferGoalContinuation?: boolean;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    config?: CodexThreadForkParams["config"];
  }): Promise<{ threadId: string }>;
  readTurnRoot?(params: { threadId: string; turnId: string }): Promise<string | undefined>;
  startTurn(params: {
    threadId: string;
    clientUserMessageId?: string;
    onFactoryBuilderConfigReplaced?: () => void;
    onTerminalResult?: Parameters<CodexAppServerClient["startTurn"]>[0]["onTerminalResult"];
    agentMemoryContext?: string;
    additionalContext?: Parameters<CodexAppServerClient["startTurn"]>[0]["additionalContext"];
    parentTurnId?: string;
    rootTurnId?: string;
    input: AppServerTurnInputItem[];
    onInputTextPrepared?: (text: string | undefined) => void;
    cwd?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    approvalsReviewer?: "user" | "auto_review";
    sandbox?: string;
    model?: string;
    collaborationMode?: AppServerCollaborationModeRequest;
    serviceTier?: string;
    reasoningEffort?: string;
    reasoningSummary?: AppServerReasoningSummary;
    fastMode?: boolean;
    cyberAccessProgram?: CyberAccessProgram;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    config?: CodexThreadStartParams["config"];
    defaultModeRequestUserInput?: boolean;
    dynamicTools?: CodexDynamicToolSpec[];
    requireThreadResume?: boolean;
    reloadThreadForMcpConfig?: true | "if_supported";
    pwrdrvrTokenMiser?: CodexPwrdrvrTokenMiserActivation | null;
  }): Promise<{
    threadId: string;
    turnId: string;
  }>;
  startFactoryBuilderTurn?: CodexAppServerClient["startFactoryBuilderTurn"];
  recoverInvalidPersistedResponseMessageIds?(params: {
    failureMessage: string;
    forkLineageThreadIds?: string[];
    onWaitingForTurns?: (
      turns: CodexRecoveryBlockingTurn[],
    ) => void | Promise<void>;
    signal?: AbortSignal;
    threadId: string;
  }): Promise<CodexInvalidResponseMessageIdRecoveryResult>;
  startReview?(params: {
    threadId: string;
    target: StartReviewRequest["target"];
    delivery?: StartReviewRequest["delivery"];
    model?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
    cwd?: string;
    codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
    config?: CodexThreadStartParams["config"];
    dynamicTools?: CodexDynamicToolSpec[];
    requireThreadResume?: boolean;
  }): Promise<{ threadId: string; reviewThreadId: string; turnId: string }>;
  listModels?(diagnostics?: {
    callerReason?: string;
    ownerId?: string;
  }): Promise<BackendModelOption[]>;
  isAuthenticationRequired?(): boolean;
  getAppServerRestartStatus?(): CodexAppServerRestartStatus;
  onAppServerRestartStatusChanged?(
    listener: (status: CodexAppServerRestartStatus) => void,
  ): () => void;
  onAppServerUnexpectedExit?(listener: (threadIds?: ReadonlySet<string>) => void): () => void;
  restartAppServer?(): Promise<void>;
  unsubscribeIdleThreads?(params: {
    idleMs: number;
    isThreadBusy: (threadId: string) => boolean;
    threadIds?: readonly string[];
  }): Promise<string[] | void>;
  resetAppServerRestarts?(reason: string): void;
  hasAppServerProcess?(): boolean;
  listModelsIfRunning?: CodexAppServerClient["listModelsIfRunning"];
  readAppServerExecutable?(): { command: string; version?: string } | undefined;
  readAppServerProcessSample?(options?: {
    includeDescendants?: boolean;
    minUptimeMs?: number;
  }): Promise<CodexAppServerProcessSample | undefined>;
  getAppServerRecycleStatus?(): CodexAppServerRecycleStatus;
  /**
   * Move new work onto the Codex now selected, draining the old process
   * (`app-server-generation-pool.ts`). Absent on clients without generations,
   * which restart at an idle boundary instead.
   */
  rolloverAppServer?(params: { selection: number }): Promise<CodexAppServerRolloverOutcome>;
  readAppServerGenerationStatus?(): { current: number };
  checkAppServerHealth?(settingsOverride?: CodexAppServerRecycleSettings): Promise<void>;
  maybeRecycleIdleAppServer?(params: {
    settings: CodexAppServerRecycleSettings;
    isQuiescent: () => boolean;
  }): Promise<CodexAppServerRecycleOutcome | void>;
  readAccount?(): Promise<BackendAccountSummary>;
  readRateLimits?(): Promise<BackendRateLimitSummary[]>;
  readAccountUsage?(): Promise<unknown>;
  interruptTurn(params: {
    threadId: string;
    turnId: string;
  }): Promise<{ threadId: string; turnId: string }>;
  revertThread?(params: {
    threadId: string;
    beforeTurnId: string;
  }): Promise<void>;
  compactThread?(params: {
    threadId: string;
    model?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
  }): Promise<{ threadId: string; turnId: string; itemId?: string }>;
  readMcpApp?: CodexAppServerClient["readMcpApp"];
  callMcpAppTool?: CodexAppServerClient["callMcpAppTool"];
  listMcpServers?(params: {
    threadId?: string;
    detail: ListThreadMcpServersResponse["detail"];
  }): Promise<ListThreadMcpServersResponse["servers"]>;
  reloadMcpConfig?(): Promise<void>;
  startMcpServerOAuthLogin?(params: {
    name: string;
    threadId?: string;
    environmentId?: string | null;
  }): Promise<{ authorizationUrl: string; loginId?: string }>;
  removeMcpServer?(params: { name: string }): Promise<void>;
  steerTurn?(params: {
    threadId: string;
    input: AppServerTurnInputItem[];
    onInputTextPrepared?: (text: string | undefined) => void;
    expectedTurnId: string;
  }): Promise<{ threadId: string; turnId: string }>;
  setTurnApprovalReviewer?(params: {
    threadId: string;
    turnId: string;
    approvalsReviewer: "user" | "auto_review";
  }): Promise<{ status: "applied" | "targetUnavailable" }>;
  setThreadPermissions?(params: {
    threadId: string;
    cwd?: string;
    model?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    approvalsReviewer?: "user" | "auto_review";
    sandbox?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
  }): Promise<{ threadId: string }>;
  trustProject?(params: {
    projectPath: string;
    configPath?: string;
  }): Promise<{ projectPath: string; configPath?: string }>;
};

export type PendingThreadStartDescriptor = Pick<AppServerPendingThreadStart,
  "startId" | "title" | "directoryKey" | "directoryLabel" | "progressThread" | "prompt"
>;

export type PendingThreadStartSource = Pick<AppServerPendingThreadStart,
  "backend" | "cwd" | "model" | "workMode" | "parentThreadId" | "parentThreadBackend" | "parentThreadInstanceId"
>;

export type PendingThreadStartReporter = {
  setupProgress: (event: Omit<CodexEnvironmentSetupProgressEvent, "directoryKey">) => void;
  /** A worktree or provider step; setup steps follow `setupProgress`. */
  stage: (id: ThreadStartupStageId, change?: ThreadStartupStageChange) => void;
  land(threadId: string, failure?: CodexEnvironmentStartupFailure): Promise<void>;
};

export type BackendRegistryForkThreadRequest = ForkThreadRequest & {
  pendingStart?: PendingThreadStartDescriptor;
  importedWorktree?: { repositoryPath: string; worktreePath: string };
  rejectOccupiedBranch?: boolean;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  /** Run the environment's setup even when the fork is not a new worktree. */
  rerunCodexEnvironmentSetup?: boolean;
  onPreparedWorkspaceRollback?: (rollback: (() => Promise<void>) | undefined) => void;
  onCodexEnvironmentSetupProgress?: (
    event: CodexEnvironmentSetupProgressEvent,
  ) => void;
  sourceThreadPath?: string;
};

export type QuitThreadSource = {
  backend: AppServerBackendKind;
  threadId: string;
  threadKey: string;
  source: string;
  turnId?: string;
};

/** A started Codex tool item; `itemType` is lowercased with separators removed. */
export type LiveCodexToolItem = { turnId: string; itemType: string; turnEnded?: boolean };

export type PendingServerRequest = {
  /** Owner-created approval. The durable workflow's signal controls withdrawal. */
  workflow?: true;
  owner?: { backend: AppServerBackendKind; threadId: string; turnId?: string; elicitationId?: string };
  /**
   * A sub-agent raised it on `owner`, and it waits on the thread that owns
   * that sub-agent. It ends with the sub-agent's turn or when the sub-agent
   * unloads, not when the owning thread does.
   */
  subAgent?: true;
  /**
   * The turn that raised it ended while it waited on its own thread. If
   * that thread turns out to be a worker, the request is withdrawn rather
   * than moved to the worker's owner.
   */
  raisedTurnEnded?: true;
  backend: AppServerBackendKind;
  notification: AppServerPendingRequestNotification;
  resolve: (response: SubmitServerRequestRequest["response"]) => void;
  reject: (error: Error) => void;
};

export type ThreadTitleService = Pick<ThreadTitleGenerationService, "generateTitle"> & {
  canGenerateTitle?: (backend: AppServerBackendKind) => boolean;
};

/**
 * A thread an agent tool created on this instance, reported with the
 * calling turn. The parent, when the thread is grouped, is on this instance.
 */
export type AgentCreatedThreadObserver = (
  turn: { backend: AppServerBackendKind; threadId: string; turnId?: string },
  created: {
    backend: AppServerBackendKind;
    threadId: string;
    title?: string;
    parent?: { backend: AppServerBackendKind; threadId: string };
  },
) => void;

export type ThreadPullRequestStatusToolHandler = (
  args: CheckThreadPullRequestStatusToolArgs,
  context: PwrAgentThreadInspectionRequest["context"],
) => PwrAgentThreadInspectionResponse | Promise<PwrAgentThreadInspectionResponse>;

export type ThreadPullRequestCanonicalizer = (
  prs: PrSummary[],
  demand?: PrAttachmentDemand,
  verifyAttachments?: boolean,
) => PrSummary[] | Promise<PrSummary[]>;

export type LocalPullRequestAuthorityResolver = (prKey: string) => boolean;

/**
 * Asks the forge which repository a PR URL names now. A renamed repository's
 * old URL still resolves, and the answer carries the current name. Undefined
 * means the forge could not say (offline, no CLI, budget, not found).
 */
export type PullRequestReferenceResolver = (params: {
  url: string;
  cwd?: string;
}) => Promise<Pick<PullRequestReferenceIdentity, "provider" | "org" | "repo" | "url"> | undefined>;

export type ThreadPullRequestWatchToolHandler = (
  args: WatchThreadPullRequestToolArgs,
  /** The calling turn's messaging contact, from its stored origin; never from arguments. */
  provenance?: CausalMessagingContext,
) => PwrAgentThreadInspectionResponse | Promise<PwrAgentThreadInspectionResponse>;

export type DirectoryGitStatusWriter = (params: {
  directory?: NavigationDirectorySummary;
  directoryKey: string;
  fetchedAt: number;
  gitStatus?: NavigationDirectoryGitStatus;
}) => void | Promise<void>;

export type ThreadPullRequestDetachHandler = (
  request: DetachThreadPullRequestRequest,
) => Promise<DetachThreadPullRequestResponse>;

export type ThreadPrWatchesPeerHandler = (
  request: import("@pwragent/shared/contracts/thread-pr-watches").FederationThreadPrWatchesRequestV1,
) => Promise<import("@pwragent/shared/contracts/thread-pr-watches").ThreadPrWatchesResponse>;

/** The desktop app-server service's owner-side Forge Automation requests. */
export type ProjectForgeAutomationHandler = {
  set(
    request: Omit<SetProjectForgeAutomationRequest, "federationTarget">,
  ): Promise<SetProjectForgeAutomationResponse>;
  listHeldWakeups(
    request: Omit<ListProjectHeldWakeupsRequest, "federationTarget">,
  ): Promise<ListProjectHeldWakeupsResponse>;
  resolveHeldWakeups(
    request: Omit<ResolveProjectHeldWakeupsRequest, "federationTarget">,
  ): Promise<ResolveProjectHeldWakeupsResponse>;
};

export type ThreadPullRequestRefreshHandler = (
  request: RefreshOwnedThreadPullRequestsRequest,
) => Promise<RefreshThreadPullRequestsResponse>;

export type ThreadGitWorkingStateRefreshHandler = (
  request: RefreshOwnedThreadGitWorkingStateRequest,
) => Promise<RefreshThreadGitWorkingStateResponse>;

export type ThreadPrAutoDispatchHandler = {
  preferenceChanged: (change: ThreadPrAutoDispatchPreferenceChange) => Promise<void>;
  preferencesChanged?: (
    changes: ThreadPrAutoDispatchPreferenceChange[],
  ) => Promise<void>;
  cancelPending: (request: CancelThreadPrAutoDispatchRequest) => Promise<boolean>;
  /** Auto-fix switched off, or back on, for one PR of the thread. */
  pullRequestChanged?: (request: {
    backend: AppServerBackendKind;
    threadId: string;
    prKey: string;
    enabled: boolean;
  }) => Promise<void>;
  /** A lock or unlock moves the thread out of or back into the Auto-fix election. */
  lockChanged?: (request: {
    backend: AppServerBackendKind;
    threadId: string;
    locked: boolean;
  }) => Promise<void>;
  sendPendingNow: (
    request: SendThreadPrAutoDispatchNowRequest,
  ) => Promise<boolean>;
  inspect?: (
    request: {
      backend: AppServerBackendKind;
      threadId: string;
    },
    context?: PwrAgentThreadInspectionRequest["context"],
  ) => Promise<ThreadPullRequestAutomationStatus>;
};

export type ThreadTitleGenerationLogStatus =
  | ThreadTitleGenerationResult["status"]
  | "applied"
  | "requesting"
  | "skipped";

export type ThreadTitleHelperResult = Extract<
  ThreadTitleGenerationResult,
  { status: "generated" | "invalid" }
>;

export type WorktreeArchiveCandidate = {
  repositoryPath: string;
  worktreePath: string;
};

export type ProjectHeldWakeupStoreLike = ProjectHeldWakeupStorage;
export type RestartContinuationStoreLike = RestartContinuationStorage;

/** A running turn a quiet restart stops and continues after the restart. */
export type QuietRestartTarget = {
  backend: AppServerBackendKind;
  threadId: string;
  turnId: string;
};

export type ArchiveCleanupMetadata = {
  workspaceRevision?: number;
  activeThreads: AppServerThreadSummary[];
  archivedThreads: AppServerThreadSummary[];
  thread: AppServerThreadSummary;
  overlaysByThreadKey?: Map<string, ThreadOverlayState | undefined>;
  /** Overlay evidence already read for the worktree's scoped inventory. */
  worktreeOverlayFor?: (key: string) => ThreadOverlayState | undefined;
  activeChildren?: AppServerThreadSummary[];
  legacyParentBackends?: Set<AppServerBackendKind>;
  worktreeEvidence?: {
    externalPaths: Set<string>;
    activeByPath: Map<string, AppServerThreadSummary[]>;
    archivedByPath: Map<string, AppServerThreadSummary[]>;
  };
  /** The paths of each listed thread that can relate to the listed scopes.
   * Absent for a thread: every one of its paths. */
  ownershipPaths?: WeakMap<AppServerThreadSummary, readonly string[]>;
  /** Identity keys (`buildThreadIdentityKey`) of active threads whose provider
   * row reported no workspace of its own; overlay links alone cannot prove them
   * disjoint from a checkout, and keying by identity survives row enrichment. */
  unknownWorkspaceThreadKeys?: ReadonlySet<string>;
};

export type ArchiveCleanupDiscoveryRequest = {
  backend: AppServerBackendKind;
  threadId: string;
  context?: ArchiveCleanupContext;
  targetThread?: AppServerThreadSummary;
  codexRolloutMissing?: boolean;
  /** Complete membership/overlays before candidate discovery; no Git probes. */
  identityOnly?: boolean;
  /** Fresh global membership/overlays, with Git probes limited to this scope. */
  ownershipScope?: string;
  removalAdmission?: ArchiveWorkspaceAdmission;
  /** A serial container repair needs current archived membership for its owner. */
  verifyArchivedTarget?: boolean;
  /** Collects each identity row before overlay merging, for the fleet index. */
  fleetRows?: Array<{ backend: AppServerBackendKind; base: AppServerThreadSummary; overlay?: ThreadOverlayState; archived: boolean }>;
  onDiscoveryProgress?: (progress: MaintenanceDiscoveryProgress) => void;
};

export type ArchiveWorktreeRemovalAdmission = {
  backend: AppServerBackendKind;
  threadId: string;
  worktreePath: string;
  containerPath?: string;
  scope: ArchiveWorkspaceAdmission;
};

export type ArchivedWorktreeRepairReport = {
  archivedThreads: number;
  discoveredWorktrees: number;
  missingWorktrees: number;
  protectedWorktrees: number;
  protectedWorktreeDetails: Array<{
    worktreePath: string;
    externallyManaged: boolean;
    /** True when the checkout is kept only because active threads have unknown workspaces. */
    unknownWorkspaceOnly?: boolean;
    activeThreads: Array<{ backend: AppServerBackendKind; threadId: string; projectKey?: string }>;
  }>;
  candidates: Array<{ backend: AppServerBackendKind; threadId: string; worktreePath: string }>;
  cleanup: ArchiveThreadCleanupResult[];
  emptyContainerCandidates: Array<{ backend: AppServerBackendKind; threadId: string; worktreePath: string; containerIdentity: NonNullable<WorktreeContainerCleanup["identity"]> }>;
  containerCleanup: WorktreeContainerCleanup[];
  /** Read-only audits only: PwrAgent worktrees no thread refers to. */
  unreferencedWorktrees?: string[];
  unreferencedTruncated?: boolean;
  /** Why unreferenced checkouts could not be listed this time. */
  unreferencedUnavailable?: string;
  inventory?: { roots: string[]; paths: string[]; repositories?: string[]; providers: NonNullable<ThreadMaintenanceCoverage["providers"]>;
    keptPaths?: { path: string; reason: string }[];
    owners?: { path: string; threads: ThreadMaintenanceKeptThread[]; candidates: ThreadArchiveCandidate[] }[] };
};

export type WorktreeRestoreCandidate = {
  branch?: string;
  repositoryPath?: string;
  snapshot?: WorktreeSnapshotSummary;
  worktreePath: string;
};

export type TaskMonitorCancellationState = {
  finalizing: boolean;
  promise: Promise<TaskMonitorResponse<"cancel_monitor_delegation">>;
  requestPersisted: Promise<void>;
  resolve: (
    response: TaskMonitorResponse<"cancel_monitor_delegation">,
  ) => void;
  summary: string;
};

export type TaskMonitorMcpAccess = {
  connectionIds: string[];
  selectionOwner: { backend: AppServerBackendKind; threadId: string };
  automation?: {
    grantedConnectionIds?: string[];
    serverAliases?: Record<string, string[]>;
    toolAllowlist?: string[];
  };
};

export type TaskMonitorDelegationRecord = {
  causalContext?: Pick<AppServerThreadMessageOrigin, "causalMessagingSource" | "causalMessagingAmbiguous">;
  activeCommandCount: number;
  backend: AppServerBackendKind;
  /**
   * The prompt that started the monitor. A Claude recovery turn can start in
   * a fresh session, so it repeats the brief.
   */
  brief?: string;
  createdAt: number;
  cwd?: string;
  executionMode?: ThreadExecutionMode;
  finalHandoffPrompt?: string;
  lastActivityAt: number;
  latestUsage?: TaskMonitorUsageSnapshot;
  monitorId: string;
  mcpAccess?: TaskMonitorMcpAccess;
  pendingMcpApprovalCount?: number;
  deniedMcpTools?: Set<string>;
  monitorThreadId?: string;
  monitorTurnId?: string;
  parentBackend: AppServerBackendKind;
  parentThreadId: string;
  parentTurnId: string;
  wakeGeneration?: number;
  triggeringMonitorId?: string;
  rootTurnId?: string;
  heartbeatIntervalSeconds: number;
  pollIntervalSeconds: number;
  preferredModel: string;
  preferredReasoningEffort: string;
  persistedStatus?: ThreadSubAgentSummary["status"];
  /** The latest progress the monitor reported, oldest first. */
  recentProgress?: string[];
  runtimeModel?: string;
  cancellation?: TaskMonitorCancellationState;
  finalizationStarted?: boolean;
  recoveryAttempted?: boolean;
  terminalFailure?: string;
  recoveredAfter?: "completed" | "failed" | "cancelled";
  staleInterruptAttempted?: boolean;
  /**
   * A Claude monitor ended its turn while a background watcher ran. The
   * watcher's notification starts the next turn, so no recovery runs.
   */
  awaitingClaudeTaskWake?: boolean;
  startupTimeoutSeconds: number;
  task: string;
};

/** Local-owner-only review of a verified, committed branch range. */
export type PinnedManagedBranchReview = {
  id: string;
  context: AppServerReviewContext & { baseCommit: string; headCommit: string; baseBranch: string };
  beforeTurn(): Promise<void>;
  observe(
    reviewerThreadId: string, turnId: string,
    result?: PinnedBranchReviewVerdict | "failed" | "cancelled",
  ): void;
};

export type PrivatePrReviewTerminalOutcome =
  | {
    result: "clear";
    findingCount: 0;
    reviewerThreadId: string;
    turnId: string;
    actualBackend: AppServerBackendKind;
    actualModel?: string;
    actualEffort?: string;
  }
  | {
    result: "findings";
    findingCount: number;
    reviewerThreadId: string;
    turnId: string;
    actualBackend: AppServerBackendKind;
    actualModel?: string;
    actualEffort?: string;
  }
  | {
    result: "inconclusive" | "failed" | "cancelled";
    reason?: string;
    reviewerThreadId: string;
    turnId: string;
    actualBackend: AppServerBackendKind;
    actualModel?: string;
    actualEffort?: string;
  };

/**
 * Local-owner-only, isolated private review of an ownerless contributor PR at
 * its exact head commit. Never attaches to an unrelated implementation thread,
 * never checks out contributor code, and never enables repairs or GitHub writes.
 */
export type PinnedPrivatePrReview = {
  id: string;
  repository: string;
  prNumber: number;
  prUrl: string;
  isFork: boolean;
  /** Authorized project review model and effort pinned at selection and rechecked before dispatch. */
  model: string;
  reasoningEffort: string;
  modelEvidence: FactoryPrivatePrReviewModelEvidence;
  context: AppServerReviewContext & {
    workspacePath: string;
    repositoryPath: string;
    baseCommit: string;
    headCommit: string;
    pullRequest: NonNullable<AppServerReviewContext["pullRequest"]>;
  };
  beforeTurn(): Promise<void>;
  onStarted(
    reviewerThreadId: string,
    turnId: string,
    observed?: { actualBackend?: AppServerBackendKind; actualModel?: string; actualEffort?: string },
  ): void;
  onSettled(outcome: PrivatePrReviewTerminalOutcome): void;
};

export type ReviewSubAgentRecord = {
  /** Backend running the review child. */
  backend: AppServerBackendKind;
  /** Local managed review's Git checkout root at start, for repository-relative findings. */
  checkoutRoot?: string;
  /**
   * Workspace, branch, and pull request the review was started against,
   * resolved once at start. Held on the record so the completion entry reports
   * the same facts as the start entry rather than re-deriving them from a
   * thread that may have moved on.
   */
  context?: AppServerReviewContext;
  pinnedBranchReview?: PinnedManagedBranchReview;
  privatePrReview?: PinnedPrivatePrReview;
  factoryLaunchId?: string;
  createdAt: number;
  displayText: string;
  fastMode?: boolean;
  latestUsage?: TaskMonitorUsageSnapshot;
  mode: "managed" | "native";
  model?: string;
  /** Last model named by the provider for this review, independent of the requested alias. */
  reportedModel?: string;
  /** First observed model that deviated from the authorized pin; sticky through settlement. */
  reportedModelMismatch?: string;
  /** Last reasoning effort named by the provider for this review, independent of the request. */
  reportedReasoningEffort?: string;
  /** First observed reasoning effort that deviated from the authorized pin; sticky through settlement. */
  reportedEffortMismatch?: string;
  reasoningEffort?: string;
  /** Backend owning the thread being reviewed. */
  parentBackend: AppServerBackendKind;
  parentThreadId: string;
  serviceTier?: string;
  reviewThreadId: string;
  task: string;
  turnId: string;
};

export type ReviewTerminal = {
  backend: AppServerBackendKind;
  candidateLedgerSnapshot?: ManagedReviewCandidateListResult;
  completedAt?: number;
  errorMessage?: string;
  method: "turn/completed" | "turn/failed" | "turn/cancelled";
  output?: Extract<AppServerNotification, { method: "turn/completed" }>["params"]["turn"]["output"];
  /** Observed model named by the provider on the terminal notification, independent of the request. */
  reportedModel?: string;
  /** Observed reasoning effort named by the provider on the terminal notification, independent of the request. */
  reportedReasoningEffort?: string;
  submittedOutput?: AppServerReviewOutput;
  /** The reviewer's own report that it could not review. */
  submittedCouldNotRun?: AppServerReviewCouldNotRun;
  threadId: string;
  turnId: string;
};

export type AgentAntigravityReviewAccess = {
  fullAccess: boolean;
  /** Owner-provided patch for a pinned PR, relative to the review workspace. */
  pinnedPatchFile?: string;
};

export type PendingReviewStartRecord = {
  agentRequestKey?: string;
  agentAntigravityAccess?: AgentAntigravityReviewAccess;
  agentCallerExecutionMode?: ThreadExecutionMode;
  turnAttribution?: ReturnType<typeof delegatedTurnAttribution>;
  pendingReviewId: string;
  backend: AppServerBackendKind;
  threadId: string;
  invokingTurnId: string;
  /**
   * True after `invokingTurnId` completed while a turn-boundary handoff,
   * dispatch suspension, or in-flight start held the thread. Rebinds to the
   * next started turn or drains once dispatch becomes available.
   */
  awaitingTurnBoundary?: true;
  request: StartReviewRequest;
  createdAt: number;
  updatedAt: number;
  idempotencyKey?: string;
  status: "scheduled" | "starting" | "started" | "cancelled" | "failed";
  reviewThreadId?: string;
  reviewTurnId?: string;
  error?: string;
};

export type CodexNativeSubAgentTool =
  | "spawnAgent"
  | "sendInput"
  | "resumeAgent"
  | "wait"
  | "closeAgent";

export type CodexNativeSubAgentCall = {
  activityBoundary?: boolean;
  item: Record<string, unknown>;
  itemId?: string;
  parentTurnId?: string;
  receiverThreadIds: string[];
  receiverThreadNames: Map<string, string>;
  tool: string;
};

export type CodexNativeSubAgentReconciliation = {
  attempts: number;
  parentThreadId: string;
  receiverThreadId: string;
  startedAt: number;
  timer?: NodeJS.Timeout;
};

export type CodexNativeSubAgentNotification = {
  lastMessage?: string;
  receiverThreadId: string;
  status: ThreadSubAgentSummary["status"];
};

export type TaskMonitorTokenUsageBreakdown = {
  cacheWriteInputTokens?: number;
  cachedInputTokens?: number;
  inputTokens?: number;
  uncachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
};

export type TaskMonitorTokenUsageRecords = {
  currentUsage?: TaskMonitorTokenUsageBreakdown;
  latestUsage?: TaskMonitorTokenUsageBreakdown;
  totalUsage?: TaskMonitorTokenUsageBreakdown;
};

// Running tally of observed context replays within one live turn. Each model
// request inside a turn resubmits the working context (one "replay"); the
// protocol reports it as a fresh `last` breakdown while `total.inputTokens`
// grows by that request's input. A replay is "hot" when its input was
// predominantly cache-served, else "cold" (cache miss).
export type ObservedContextReplayTally = {
  coldReplayCount: number;
  coldReplayUncachedTokens: number;
  hotReplayCachedTokens: number;
  hotReplayCount: number;
};

export type LiveThreadContextWindowObservation = {
  finalContextTokens: number;
  modelContextWindow: number;
  peakContextTokens: number;
};

// Per-thread replay-observation cursor.
export type ObservedContextReplayCursor = {
  // High-water mark of the session's cumulative `total.inputTokens`. A replay is
  // counted only when this grows, which makes duplicate re-emissions and a
  // forked thread's inherited baseline no-ops.
  cumulativeInputTokens: number;
  // Approximate working-context size after the most recent observed request
  // (its input plus its output). Used to cap COLD replay attribution: a cold
  // request's uncached tokens include both the replayed context AND any fresh
  // prompt/tool content submitted with it — only the portion up to the prior
  // context size is replay overhead; the rest would have been paid regardless.
  // Absent until the thread's first observed request (e.g. right after app
  // start), in which case cold attribution falls back to the full uncached.
  lastContextTokens?: number;
};

export type ThreadCompactionBoundary = {
  itemId?: string;
  threadId: string;
  turnId?: string;
};

export type ObservedContextWindowDrop = {
  cumulativeInputTokens: number;
  currentContextTokens: number;
  previousCumulativeInputTokens: number;
  previousContextTokens: number;
};

export type ReportedCompactionRequestBoundary = {
  cumulativeInputTokens?: number;
  itemId?: string;
  observedAt: number;
  turnId?: string;
};

export type TaskMonitorTokenUsage = TaskMonitorUsageSnapshot["tokenUsage"];

/** A snapshot without its summary; every count except cache writes is set. */
export type TaskMonitorUsageTotals = Omit<TaskMonitorUsageSnapshot, "summary" | "tokenUsage"> & {
  tokenUsage: Required<Omit<TaskMonitorTokenUsage, "cacheWriteInputTokens">>
    & Pick<TaskMonitorTokenUsage, "cacheWriteInputTokens">;
};

export type PersistedCodexNativeUsageBackfill = {
  completedAt?: number;
  monitorTurnId?: string;
  usage: TaskMonitorUsageSnapshot;
};

export type TokenMiserLedgerIndexes = {
  pricing: TokenMiserPricingIndex;
  replays: TokenMiserCachedReplayIndex;
};

export type ThreadPricingLedger = NonNullable<AppServerReadThreadResponse["pricing"]>;

export type ClaudeTurnTimes = { completedAt?: number; startedAt?: number };

export type CodexDiscoveryObserver = {
  /**
   * Codex answered `initialize`. Its model, account, and rate-limit reads all
   * wait on that handshake, so what remains after it is those reads.
   */
  onCodexConnected?: () => void;
};

export type ModelSettings = {
  codexModelProviderId?: string;
  model?: string;
  reasoningEffort?: string;
  reasoningEffortsByModel?: Record<string, string>;
  /** Used when neither the requested effort nor the destination model's remembered effort is supported. */
  fallbackReasoningEfforts?: readonly (string | undefined)[];
  serviceTier?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  providerSettings?: NavigationLaunchpadDefaults["providerSettings"];
};

export type CodexFastModeMismatchWarning = {
  threadId: string;
  turnId: string;
  expectedFastMode: boolean;
  observedFastMode: boolean;
  observedServiceTier?: string | null;
};

export type ObservedCodexSettings = {
  fastMode?: boolean;
  serviceTier?: string | null;
  rawServiceTier?: string | null;
  observedAt: number;
};

export type ThreadListCallerReason =
  | "archive-cleanup"
  | "branch-drift"
  | "ipc-list-threads"
  | "messaging-navigation-snapshot"
  | "navigation-snapshot"
  | "startup-prewarm"
  | "title-generation"
  | "workspace-handoff"
  | (string & {});

export type RegistryThreadListParams = {
  archived?: boolean;
  backend?: AppServerBackendKind;
  callerReason?: ThreadListCallerReason;
  enrichDirectories?: boolean;
  skipPendingDirectoryEnrichment?: boolean;
  requireComplete?: boolean;
  filter?: string;
  forceRefresh?: boolean;
  limit?: number;
  maxPages?: number;
  skipArchivedMetadataRefresh?: boolean;
  /** A shared index may acquire a display reader after this listing starts. */
  archiveDisplay?: ArchiveDisplayDemand;
  /** Use archived metadata already in memory and leave refresh scheduling to display readers. */
  cacheOnlyArchivedMetadata?: boolean;
};

export type StartupProviderThreadRefresh = Readonly<{
  deferredCodexArchiveMetadata?: true;
  backends: readonly AppServerBackendKind[];
  threads: readonly AppServerThreadSummary[];
}>;

export type McpGatewayConversationConsent = {
  readOnlyOnly?: boolean;
  schemaRevision: string;
  selectionRevision?: string;
  approved: boolean;
};

export type ArchivedMetadataObservation = {
  cleanupGeneration: number;
  scheduledGeneration?: number;
  /** Recheck admitted displays only if this listing changes its own membership fence. */
  pendingMembership?: Map<ThreadListCacheState, () => void>;
};

export type ThreadListCacheState = {
  /** Scoped cache entries that supplied a stack aggregate with deferred picker choices. */
  stackChildren?: Map<string, ThreadListCacheState>;
  archived: boolean;
  forceRefresh?: boolean;
  requiresSuccessfulCodexRead?: boolean;
  backend?: AppServerBackendKind;
  /** An aggregate cache entry forwards display demand to its nested Codex observation. */
  codexArchiveDisplay?: ArchiveDisplayDemand;
  /** Startup can publish a successful active read even if worker discovery was incomplete. */
  deferredArchiveMetadata?: "startup" | "cache-only";
  waitingForArchiveDisplay?: boolean;
  /** Settles at the active provider read, ahead of worker and overlay discovery. */
  archivedMetadataObservation?: PromiseWithResolvers<ArchivedMetadataObservation | undefined>;
  completeCodexInventory?: boolean;
  observationSequence?: number;
  lookupOnly?: boolean;
  retainedById?: Map<string, AppServerThreadSummary>;
  expiresAt?: number;
  promise?: Promise<AppServerThreadSummary[]>;
  providerRead?: {
    observationSequence: number;
    result: Promise<{ threads: AppServerThreadSummary[]; enriched: boolean }>;
  };
  threads?: AppServerThreadSummary[];
};

export type ThreadListCacheHit = {
  cacheKey: string;
  expiresInMs?: number;
  pending: boolean;
  source: "exact" | "navigation-shared";
  threadCount?: number;
  value: Promise<AppServerThreadSummary[]> | AppServerThreadSummary[];
};

/**
 * One row of a directory, reduced to what deciding a new thread's visibility
 * needs: how to reach its top-level ancestor, whether that ancestor renders,
 * and how to address it for a pin.
 */
export type CreatedThreadVisibilityRow = Pick<NavigationThreadSummary, "settledAt" | "snoozedUntil"> & {
  backend: AppServerBackendKind;
  /** Absent once the walk reaches a row this directory renders top-level. */
  parentKey?: string;
  pinned: boolean;
  /**
   * True when this directory renders the row as a peer's thread. Its pin lives
   * in `remote_thread_pins`, not the local thread overlay, so the local
   * mutators must not be aimed at it.
   */
  remote: boolean;
  subthreadsCollapsed: boolean;
  threadId: string;
};

export type CreatedThreadDirectoryVisibility = Pick<
  NavigationDirectorySummary,
  "key" | "kind" | "path" | "checkoutPaths"
> & {
  directoryThreadsCollapsed: boolean;
  hasPinnedTopLevelThread: boolean;
  /** Keyed exactly as `directory.threadKeys` names each row. */
  rowsByThreadKey: ReadonlyMap<string, CreatedThreadVisibilityRow>;
  /**
   * `<backend>:<threadId>` for every row above, including the peer-owned ones
   * that `rowsByThreadKey` files under a federated key. A creation request
   * names its parent by backend and id alone, so this is the only way to find
   * a remote parent's row from one.
   */
  rowKeysByLocalKey: ReadonlyMap<string, string>;
};

export type MessagingArchiveCleanupStore = Pick<
  MessagingStoreLike,
  | "deletePendingIntentsForThread"
  | "findActiveBindingsForBackend"
  | "findActiveBindingsForThread"
  | "revokeBinding"
> & Partial<Pick<MessagingStoreLike, "deletePendingIntentsForThreads" | "findActiveBindings">>;

export type MessagingArchiveCleaner = {
  requestBindingRevokeAllForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
    origin: "thread-archive" | "thread-settle";
    federationTarget?: FederationTarget;
  }): Promise<{
    notifiedCount: number;
    revokedCount: number;
  }>;
  requestBindingRevokeAllForThreads?(params: {
    threads: ReadonlyArray<{ backend: AppServerBackendKind; threadId: string }>;
    origin: "thread-archive" | "thread-settle";
    federationTarget?: FederationTarget;
  }): Promise<{
    notifiedCount: number;
    revokedCount: number;
  }>;
};

export type MessagingArchiveCleanupResult = {
  error?: string;
  notifiedCount?: number;
  pendingIntentCount: number;
  revokedCount: number;
};

/**
 * What the backend registry needs from the MCP connection gateway.
 *
 * Named rather than inlined because it is no longer one method: the registry
 * registers bridges for a turn, records when a selection reached the agent,
 * and answers the agent tool's read operations. Tests supply a stub for
 * exactly this shape.
 */
/** A project grant a tool approval card offers, and what accepting it writes. */
export type McpProjectToolApprovalCardOffer = {
  connectionId: string;
  repository: string;
  offer: McpProjectToolApprovalOffer;
};

export type BackendRegistryMcpConnectionService =
  Pick<McpConnectionGatewayService, "registerBridge">
  // Everything past bridge registration is optional so a test can stub the
  // one method it exercises. A runtime that supplies only `registerBridge`
  // still starts turns; it just cannot answer the agent tool's reads, which
  // the handler reports rather than crashing on.
  & Partial<
    Pick<
      McpConnectionGatewayService,
      | "noteThreadHandover"
      | "threadHandoverAt"
      | "listConnectionTools"
      | "peekThreadBridge"
      | "listConnections"
      | "setConnectionProjectToolApproval"
      | "createConnection"
      | "probeConnection"
      | "requestGatewayToolOperation"
      | "observeGatewaySelection"
      | "closeThreadSessions"
      | "readThreadSessionStates"
      | "reconnectThreadConnection"
      | "setThreadRootsResolver"
      | "noteThreadDirectoriesChanged"
    >
  >;

/** See `DesktopBackendRegistry.readThreadHandoffSettings`. */
export type HandoffSourceSettings = {
  executionMode: ThreadExecutionMode;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  /** The thread's environment, when it runs one locally. */
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  /** The thread's sidebar parent, which a sibling handoff is filed under. */
  parentThread?: {
    backend: AppServerBackendKind;
    threadId: string;
    instanceId?: string;
  };
};

/** See `DesktopBackendRegistry.setAgentThreadActions`. */
export type AgentThreadActions = {
  markProjectRead?: (args: MarkProjectReadToolArgs) => Promise<MarkProjectReadResult>;
  archiveThread: (request: ArchiveThreadRequest) => Promise<ArchiveThreadResponse>;
  setThreadPin: (request: SetThreadPinRequest) => Promise<SetThreadPinResponse>;
  markThreadSeen: (
    request: MarkThreadSeenRequest,
  ) => Promise<MarkThreadSeenResponse>;
  /** The sidebar's own path, so every window hears the new grouping. */
  setThreadParent?: (
    request: SetThreadParentRequest,
  ) => Promise<SetThreadParentResponse>;
  /** Settles or unsettles a thread through the owner's own path. */
  setThreadSettled?: (
    request: SetThreadSettledRequest,
  ) => Promise<SetThreadSettledResponse>;
  /** Batched local settle/unsettle in one SQLite commit. */
  setThreadsSettled?: (request: {
    threads: readonly { backend: AppServerBackendKind; threadId: string; seenUpdatedAt?: number }[];
    settled: boolean;
  }) => Promise<Array<{
    backend: AppServerBackendKind;
    threadId: string;
    settledAt?: number;
    refusal?: SetThreadSettledResponse["refusal"];
    changed: boolean;
    error?: string;
  }>>;
  /** Batched local pin/unpin in one SQLite commit. */
  setThreadsPin?: (request: {
    threads: readonly { backend: AppServerBackendKind; threadId: string }[];
    pinned: boolean;
  }) => Promise<Array<{
    backend: AppServerBackendKind;
    threadId: string;
    pinnedRank?: string;
    changed: boolean;
    error?: string;
  }>>;
  /** Batched local seen/unread watermark update in one SQLite commit. */
  markThreadsSeen?: (request: {
    threads: readonly { backend: AppServerBackendKind; threadId: string; seenAt?: number; seenUpdatedAt?: number }[];
  }) => Promise<Array<MarkThreadSeenResponse & { changed: boolean; error?: string }>>;
  /** Mutates a local thread's emoji reactions through the canonical owner path. */
  mutateThreadReactions?: (request: {
    backend: AppServerBackendKind;
    threadId: string;
    mutation: import("@pwragent/shared/thread-reactions").ThreadReactionMutation;
    dryRun?: boolean;
    maxReactions?: number;
  }) => Promise<
    | {
        ok: true;
        backend: AppServerBackendKind;
        threadId: string;
        previousReactions: string[];
        reactions: string[];
        changed: boolean;
        added: string[];
        removed: string[];
      }
    | {
        ok: false;
        code: "max_reactions_exceeded";
        message: string;
      }
  >;
};

/** The app-level Thread maintenance service, injected so the registry never
 * imports the runtime that constructs it. */
export type ThreadMaintenanceToolHandler = {
  /** Runs a scan the service retains under `scanId`. */
  scan: (request: { rules?: Partial<ThreadMaintenanceRules>; projectKey?: string; scanId: string }) => Promise<ThreadMaintenanceScan>;
  getScan: (scanId: string) => ThreadMaintenanceScan | undefined;
  getRun: () => ThreadMaintenanceRun | undefined;
  start: (request: ThreadMaintenanceApplyRequest) => { run: ThreadMaintenanceRun; done: Promise<ThreadMaintenanceRun> };
  open: (request: { projectKey?: string }) => boolean;
};

/**
 * A turn's origin during provider admission, before its exact turn ID is
 * available and any message origin row can be written.
 */
export type StartingTurnOrigin = {
  backend: AppServerBackendKind;
  threadId: string;
  admittedCodexTurnSequence?: number;
  origin?: AppServerThreadMessageOrigin;
  turnInputSource?: TurnInputSource;
  reviewFix?: boolean;
  turnId?: string;
};

export type PendingThreadMessageContext = {
  backend: AppServerBackendKind;
  createdAt: number;
  admittedCodexTurnSequence?: number;
  id: string;
  messageId?: string;
  imageParts?: AppServerThreadImagePart[];
  retainedInput?: AppServerTurnInputItem[];
  origin?: AppServerThreadMessageOrigin;
  /**
   * Registered by an ACP turn start for its prompt. The prompt's own user
   * item (`user:<turnId>`) claims it by turn, and the start writes its origin
   * as that row, so the item carries the origin without writing it again.
   */
  turnStartPrompt?: true;
  text?: string;
  threadId: string;
  turnId?: string;
  turnEnded?: boolean;
};

export type AcceptedThreadControlRequest = {
  promise: Promise<PwrAgentThreadOrchestrationResponse>;
  signature: string;
};

export type AcceptedDynamicToolCall = {
  promise: Promise<unknown>;
  signature: string;
};

export type AcceptedActiveTurnControlRequest = {
  promise: Promise<ControlActiveTurnResponse>;
  signature: string;
};

export type CodexRetryableTurnStart = {
  kind: "turn";
  params: {
    routing?: ThreadTurnQueueEntry["routing"];
    backend: "codex";
    threadId: string;
    input: AppServerTurnInputItem[];
    origin?: ThreadTurnQueueOrigin;
    turnInputSource?: TurnInputSource;
    reviewFix?: boolean;
    executionMode?: ThreadExecutionMode;
    approvalPolicy?: AppServerApprovalPolicy;
    sandbox?: string;
    model?: string;
    collaborationMode?: AppServerCollaborationModeRequest;
    serviceTier?: string;
    reasoningEffort?: string;
    reasoningSummary?: AppServerReasoningSummary;
    fastMode?: boolean;
    clientUserMessageId?: string;
    messageOrigin?: AppServerThreadMessageOrigin;
    agentMessageOrigins?: AppServerThreadMessageOrigin[];
    agentMessages?: ThreadTurnQueueEntry["agentMessages"];
  };
  terminalObserved?: boolean;
  turnId?: string;
};

export type BackendRegistryOverlayStoreLike = OverlayStoreLike & Partial<Pick<OwnerThreadRegistry, "getThreadMetadata" | "updateThreadMetadata">> & Partial<
  Pick<
    DesktopOwnerStorage,
    | "acknowledgeThreadEnvironmentFailure"
    | "adoptLegacyRemoteDirectoryLaunchpad"
    | "initializeNavigationUnreadBaseline"
    | "recordNavigationStartupCreation"
    | "readThreadGitWorkingStateCache"
    | "markStackUpdateUnread"
    | "completeThreadUsageTurn"
    | "completeThreadUsageTurns"
    | "repairUnfinishedThreadUsageTurns"
    | "readThreadUsageTurnTimeRepairCandidates"
    | "repairThreadUsageTurnTimes"
    | "readUsageActivity"
    | "listRemoteThreadPins"
    | "readProjectCheckoutGroups"
    | "readProjectPathRedirects"
    | "migrateProjectDirectoryPath"
    | "countWorktreeSnapshotsForRepository"
    | "listThreadCompactions"
    | "readLatestThreadCompactionAt"
    | "readThreadContextWindow"
    | "recordThreadCompaction"
    | "readTokenMiserGatePricingLines"
    | "readTokenMiserLegacyReplayCounts"
    | "reconcileOrphanedThreadSubAgents"
    | "moveLegacyThreadSubAgents"
    | "moveLegacyThreadUsageActivities"
    | "readThreadUsageActivities"
    | "readThreadUsageActivityForTurn"
    | "readThreadTurnUsageLines"
    | "readThreadLatestCumulativeUsage"
    | "readThreadTurnTimings"
    | "readThreadPricingPage"
    | "readPricingHistoryRevision"
    | "readThreadSpendMicros"
    | "readThreadUsageSettings"
    | "markThreadToolInvocationsNoisy"
    | "setThreadSpendAlertPending"
    | "persistThreadToolInvocationBoundary"
    | "observeToolCompletion"
    | "finishToolTurn"
    | "upsertThreadToolInvocations"
    | "upsertThreadSubAgents"
    | "upsertThreadUsageLines"
    | "writeThreadGitWorkingStateCacheEntry"
    | "getVoiceManagerThread"
    | "clearVoiceManagerThread"
    | "getArchiveCleanupOverlayStates"
    | "readArchiveCleanupChangeToken"
    | "listFinishedMonitorWorkerThreadKeys"
  >
>;

export type CodexRetryableCompaction = {
  kind: "compact";
  params: { backend: "codex"; threadId: string };
  invalidIdRecoveryAttempted?: boolean;
  lifecycleStarted?: boolean;
  terminalObserved?: boolean;
  turnId?: string;
};

export type CodexRetryableOperation = CodexRetryableTurnStart | CodexRetryableCompaction;

export type PendingCodexInvalidIdRecovery = CodexRetryableOperation & {
  audit: ThreadCodexInvalidIdRecovery;
  failureMessage: string;
  /** The last status told to the operator was `waiting`. */
  reportedWaiting: boolean;
  completion: Promise<{
    backend: "codex";
    threadId: string;
    turnId: string;
  }>;
  reject: (error: unknown) => void;
  resolve: (result: {
    backend: "codex";
    threadId: string;
    turnId: string;
  }) => void;
};

/** A pricing publish a flush held back for its caller to send. */
export type DeferredThreadPricing = {
  activeTurnIds: string[];
};

export type PendingLiveThreadUsageLine = {
  backend: AppServerBackendKind;
  line: ThreadUsageLineRecord;
  observationSequence: number;
  acpCompletion?: AcpUsageTurnCompletion;
  limitObservation?: UsageLimitObservation;
};

export type LiveThreadUsageBatch = {
  deferredPricing?: DeferredThreadPricing;
  pricingTargets: { activeTurnIds: Set<string>; backend: AppServerBackendKind; threadId: string }[];
};

/**
 * A running native worker's latest usage, not yet in sqlite: the card's copy,
 * and its priced usage lines by id (one per worker turn).
 */
export type LiveCodexNativeSubAgentUsage = Pick<
  ThreadSubAgentSummary,
  "monitorUsage" | "preferredModel" | "preferredReasoningEffort" | "updatedAt"
> & {
  lines: LivePricingLines;
};

/**
 * A running managed review or task monitor's latest usage, held in memory
 * until turn terminal, completion, cancellation, or shutdown so streaming
 * token updates do not thrash SQLite on every LLM response.
 */
export type LiveTaskMonitorUsage = {
  kind: "review" | "monitor";
  backend: AppServerBackendKind;
  /** Backend column stamped on the usage lines (matches SQLite readThreadPricing). */
  usageLineBackend: AppServerBackendKind;
  parentBackend: AppServerBackendKind;
  parentThreadId: string;
  monitorId: string;
  monitorThreadId: string;
  monitorTurnId?: string;
  lines: LivePricingLines;
  lineSequences: Map<string, number>;
  monitorUsage?: TaskMonitorUsageSnapshot;
  cardDirty: boolean;
  sequence: number;
  updatedAt: number;
  reviewRecord?: ReviewSubAgentRecord;
  monitorRecord?: TaskMonitorDelegationRecord;
};

export type LiveThreadUsageEmitWork = {
  backend: AppServerBackendKind;
  derivationFinished: boolean;
  derivationKey: string;
  derivationTail: Promise<void>;
  observationSequence: number;
  observedAt: number;
  precedingDerivation: Promise<void>;
  settleDerivation: () => void;
  settled: Promise<void>;
  settle: () => void;
  threadId: string;
};

export type RecentlyCompletedThreadUsageTurn = {
  acpPromptSettling?: true;
  completedAt?: number;
  startedAt?: number;
  turnId: string;
};

export type LiveThreadUsageAggregate = {
  latestUsage?: TaskMonitorTokenUsageBreakdown;
  usage: TaskMonitorTokenUsageBreakdown;
};

export type LiveThreadRequestUsageEntry = {
  observedAt: number;
  tokens: TaskMonitorTokenUsageBreakdown;
};

export type LiveThreadRequestPricingCache = {
  key: string;
  valid: boolean;
  catalogId?: string;
  currency?: "USD";
  provider?: string;
  serviceTier?: string;
  firstRateId?: string;
  firstCatalogVersion?: string;
  apiRateIds?: readonly string[];
  catalogVersions?: readonly (string | undefined)[];
  codexCreditsValid?: boolean;
  codexCreditRateIds?: readonly string[];
  codexCreditTotalMicros?: number;
  cacheWriteInputCostMicros?: number;
  cachedInputCostMicros?: number;
  outputCostMicros?: number;
  totalCostMicros?: number;
  uncachedInputCostMicros?: number;
};

export type LiveThreadRequestUsage = {
  cumulativeInputTokens: number;
  latestRequest: LiveThreadRequestUsageEntry;
  length: number;
  previous?: LiveThreadRequestUsage;
  requestTotal: TaskMonitorTokenUsageBreakdown;
  pricingCache?: LiveThreadRequestPricingCache;
  readonly requests: ReadonlyArray<LiveThreadRequestUsageEntry>;
};

export type RequestComponentsCost = {
  cacheWriteInputCostMicros: number;
  cachedInputCostMicros: number;
  catalogId: string;
  catalogVersion?: string;
  currency: "USD";
  outputCostMicros: number;
  provider: string;
  rateId?: string;
  requestPricing: NonNullable<ThreadUsageLineRecord["requestPricing"]>;
  serviceTier: string;
  totalCostMicros: number;
  uncachedInputCostMicros: number;
};

export type DerivedLiveThreadTokenUsage = {
  // Whether turnTokenUsage is a real measurement of this turn — a per-turn
  // delta or a per-request "last" snapshot — vs a fallback to a whole-thread
  // total we could not decompose.
  attributed: boolean;
  cumulativeTokenUsage?: TaskMonitorTokenUsageBreakdown;
  turnTokenUsage: TaskMonitorTokenUsageBreakdown | unknown;
  /**
   * The `total - latest` baseline, set only on the call that first seeds it
   * for a `(thread, turn)`. For a fork's first observed turn this equals the
   * context copied in at the fork point.
   */
  seededBaselineTokenUsage?: TaskMonitorTokenUsageBreakdown;
};
