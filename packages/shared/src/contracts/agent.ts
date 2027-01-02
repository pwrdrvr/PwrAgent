import type { CyberAccessProgram } from "../codex-daybreak";
import type {
  AppServerApprovalPolicy,
  AppServerBackendKind,
  AppServerReasoningSummary,
  AppServerMcpElicitationResponse,
  AppServerNotification,
  AppServerThreadActivityEntry,
  AppServerThreadMessageOrigin,
  AppServerThreadImagePart,
  LinkedDirectorySummary,
  MessagingCausalSourceRef,
  ThreadExecutionMode,
  AppServerReviewDelivery,
  AppServerReviewTarget,
  AppServerTurnInputItem,
  AppServerLocalImageInputItem,
  CodexThreadEnvironmentRuntime,
  ThreadIdentifier,
} from "./normalized-app-server";
import type { CausalMessagingContext } from "../messaging-causal-context";
import type {
  BackendAcpRuntimeOptionSource,
  BackendAcpSessionRuntimeState,
} from "./backend";
import type {
  DirectorySummaryKind,
  LaunchpadWorkMode,
  LaunchpadWorktreeBase,
  NavigationDirectoryGitStatus,
  NavigationLaunchpadFileAttachment,
  NavigationLaunchpadAgent,
  NavigationLaunchpadDraft,
  NavigationLaunchpadDefaults,
  NavigationLaunchpadImageAttachment,
} from "./navigation";
import type { FederationInstanceId, FederationTarget } from "./federation";
import type { CodexThreadSkillProfile } from "./codex-skill-profiles";
import type {
  ScheduledThreadAction,
  ScheduledThreadTurnPayload,
} from "./scheduled-thread-actions";

export type StartThreadRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  /**
   * When present, start the thread with Agent/persona metadata.
   */
  agent?: NavigationLaunchpadAgent;
  executionMode?: ThreadExecutionMode;
  cwd?: string;
  directoryKey?: string;
  model?: string;
  approvalPolicy?: AppServerApprovalPolicy;
  sandbox?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  mcpConnectionIds?: string[];
  mcpProviderServersEnabled?: boolean;
  codexSkillProfileId?: string;
  workMode?: LaunchpadWorkMode;
  branchName?: string;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  acpRuntime?: BackendAcpSessionRuntimeState;
  parentThreadId?: ThreadIdentifier;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: FederationInstanceId;
};

export type StartThreadResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  executionMode: ThreadExecutionMode;
  pinnedRank?: string;
  autoPinFailure?: ThreadAutoPinFailure;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  codexEnvironmentStartupFailure?: CodexEnvironmentStartupFailure;
  codexSkillProfile?: CodexThreadSkillProfile;
  codexSkillProfilePersistenceFailure?: { message: string };
};

export type CodexEnvironmentStartupFailure = {
  message: string;
  phase: "setup" | "action";
  worktreeCleanupAvailable: boolean;
};

/** Reserved environment selector that starts a thread with no environment. */
export const THREAD_ENVIRONMENT_NONE = "none";

/**
 * The environment an agent-created thread started with, and how its setup
 * went in that thread's workspace.
 */
export type CreatedThreadEnvironmentReport = {
  /**
   * `requested`: the caller named it. `inherited`: the parent thread's
   * selection, in the same project. `project`: the project's new-thread
   * preset. `none`: the thread has no environment.
   */
  source: "requested" | "inherited" | "project" | "none";
  /** The caller's id or name, as given. */
  requested?: string;
  environmentId?: string;
  environmentName?: string;
  /**
   * Absent when there is no environment. `completed` and `failed` describe a
   * setup that ran in the thread's workspace. `reused`: setup did not run
   * again, and the thread reuses the parent's setup. `skipped`: there is no setup
   * script, or the environment runs remotely. `not_applied`: the owner did
   * not apply the requested environment.
   */
  setup?: "completed" | "failed" | "reused" | "skipped" | "not_applied";
  setupExitCode?: number;
  setupDurationMs?: number;
  /** The end of the setup output, when setup failed. */
  setupOutputTail?: string;
  message: string;
};

export type ThreadAutoPinFailure = {
  message: string;
};

export type ForkThreadRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  sourceThreadId: ThreadIdentifier;
  parentThreadId?: ThreadIdentifier;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: FederationInstanceId;
  executionMode?: ThreadExecutionMode;
  directoryKind?: DirectorySummaryKind;
  directoryLabel?: string;
  directoryPath?: string;
  workMode?: LaunchpadWorkMode;
  worktreeBranchMode?: "attached" | "detached";
  excludedWorktreePaths?: string[];
  branchName?: string;
  model?: string;
  modelProvider?: string;
  approvalPolicy?: AppServerApprovalPolicy;
  sandbox?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  /**
   * Inclusive turn id for mid-thread fork (turns after `lastTurnId` are
   * omitted). Only for an owner whose backend advertises
   * `threadForkFromTurn.scope: "any-turn"`; others refuse it rather than fork
   * at the tip.
   */
  lastTurnId?: string;
  /**
   * Exclusive turn id for mid-thread fork (this turn and later turns are
   * omitted). Same capability rule as `lastTurnId`; never both.
   */
  beforeTurnId?: string;
  /** Carry the source thread's goal into the fork without auto-continuing immediately. */
  deferGoalContinuation?: boolean;
  /**
   * Renderer-owned key used to correlate setup progress while a fork request is
   * still preparing a new worktree and no destination thread id exists yet.
   */
  codexEnvironmentSetupProgressKey?: string;
};

export type ForkThreadResponse = {
  backend: AppServerBackendKind;
  sourceThreadId: ThreadIdentifier;
  threadId: ThreadIdentifier;
  executionMode: ThreadExecutionMode;
  pinnedRank?: string;
  autoPinFailure?: ThreadAutoPinFailure;
  linkedDirectory?: LinkedDirectorySummary;
  workMode: LaunchpadWorkMode;
  gitBranch?: string;
  observedGitBranch?: string;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  codexEnvironmentStartupFailure?: CodexEnvironmentStartupFailure;
};

export type ThreadMigrationOperation = "move" | "copy";

export type ThreadMigrationCopyStrategy = "detached-destination";

export type ThreadMigrationRunStatus =
  | "pending"
  | "restoring-source"
  | "copying"
  | "validating"
  | "worktree"
  | "archiving-source"
  | "completed"
  | "failed"
  | "cancelled";

export type ThreadMigrationSourceProfileSummary = {
  profile: string;
  displayName: string;
  codexHome: string;
  source: "default" | "directory" | "config";
  exists: boolean;
  selected: boolean;
  available: boolean;
  unavailableReason?: string;
  accountEmail?: string;
};

export type ListThreadMigrationSourcesResponse = {
  activeCodexProfile: string;
  profiles: ThreadMigrationSourceProfileSummary[];
};

export type ThreadMigrationSourceThreadSummary = {
  sourceProfile: string;
  threadId: ThreadIdentifier;
  title: string;
  summary?: string;
  projectKey?: string;
  createdAt?: number;
  updatedAt?: number;
  archivedAt?: number;
  gitBranch?: string;
  gitOriginUrl?: string;
  linkedDirectories: LinkedDirectorySummary[];
};

export type ThreadMigrationSourceProjectGroup = {
  key: string;
  label: string;
  path?: string;
  threads: ThreadMigrationSourceThreadSummary[];
};

export type ListThreadMigrationSourceThreadsRequest = {
  sourceProfile: string;
  archived?: boolean;
  filter?: string;
};

export type ListThreadMigrationSourceThreadsResponse = {
  sourceProfile: string;
  fetchedAt: number;
  projects: ThreadMigrationSourceProjectGroup[];
};

export type StartThreadMigrationRequest = {
  sourceProfile: string;
  operation: ThreadMigrationOperation;
  copyStrategy?: ThreadMigrationCopyStrategy;
  threadIds: ThreadIdentifier[];
};

export type RetryThreadMigrationRequest = {
  sourceProfile: string;
  operation: ThreadMigrationOperation;
  copyStrategy?: ThreadMigrationCopyStrategy;
  threadId: ThreadIdentifier;
};

export type ThreadMigrationRunItem = {
  sourceProfile: string;
  sourceThreadId: ThreadIdentifier;
  destinationThreadId?: ThreadIdentifier;
  status: ThreadMigrationRunStatus;
  error?: string;
  warnings?: string[];
  diagnostics?: {
    sourceTitle?: string;
    sourceArchivedAt?: number;
    sourceProjectKey?: string;
    sourceDirectoryPath?: string;
    sourceDirectoryExists?: boolean;
    sourceWorktreePath?: string;
    sourceGitBranch?: string;
    sourceWorktreeExists?: boolean;
    sourceBranchExists?: boolean;
    requestedDirectoryPath?: string;
    requestedWorkMode?: LaunchpadWorkMode;
    requestedWorktreeBranchMode?: "attached" | "detached";
    requestedBranchName?: string;
    destinationDirectoryPath?: string;
    destinationWorktreePath?: string;
    destinationWorkMode?: LaunchpadWorkMode;
    archivedSource?: boolean;
  };
  validation?: {
    sourceMessageCount: number;
    destinationMessageCount: number;
    matched: boolean;
  };
};

export type StartThreadMigrationResponse = {
  runId: string;
  operation: ThreadMigrationOperation;
  startedAt: number;
  items: ThreadMigrationRunItem[];
};

export type StartTurnRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /**
   * Renderer-reserved FIFO identity. Lets queue lifecycle events correlate a
   * locally projected draft even when admission races ahead of the IPC reply.
   */
  queueEntryId?: string;
  input: AppServerTurnInputItem[];
  clientUserMessageId?: string;
  executionMode?: ThreadExecutionMode;
  approvalPolicy?: AppServerApprovalPolicy;
  sandbox?: string;
  model?: string;
  collaborationMode?: AppServerCollaborationModeRequest;
  serviceTier?: string;
  reasoningEffort?: string;
  reasoningSummary?: AppServerReasoningSummary;
  fastMode?: boolean;
  /** True when submitted from a review card's Auto-fix / Fix control. */
  reviewFix?: boolean;
  acpRuntime?: BackendAcpSessionRuntimeState;
};

export type ContinueThreadEnvironmentStartupRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** Recovery for a failed launch created before the owner retained requests. */
  fallbackTurn?: Omit<StartTurnRequest, "backend" | "threadId" | "federationTarget">;
};

export type ContinueThreadEnvironmentStartupResponse = Pick<
  MaterializeDirectoryLaunchpadResponse,
  "backend" | "threadId" | "turnId" | "scheduledAction" | "turnStartFailure"
>;

/** Admission snapshot. Position is one-based, including paused rows. */
export type QueueReceipt = {
  queueEntryId?: string;
  /** One-based FIFO slot, including paused entries. */
  position?: number;
  /** Composer place when paused or hidden predecessors make it differ from the FIFO slot. */
  sendPosition?: number;
  queueBlocker?: "review_auto_fix" | "earlier_turn" | "active_turn" | "held" | "paused"
    | "provider_capacity" | "dispatch_in_flight" | "dispatch_suspended";
};

export type StartTurnResponse = QueueReceipt & {
  /** Accepted, but failed before dispatch returned. */
  turnError?: import("../turn-error").ThreadTurnError;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId: string;
  queueStatus?: "started" | "queued";
  /** Owner-clock creation time for ordering queue state against snapshots. */
  queueEntryCreatedAt?: number;
};

/**
 * An operator's reply to a thread no composer shows. The owner's FIFO
 * starts it, steers it into the running turn, or queues it, as a composer
 * reply would; it carries no turn settings.
 */
export type SubmitThreadReplyRequest = {
  federationTarget?: import("./federation").FederationRemoteTarget;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  input: AppServerTurnInputItem[];
};

/** The FIFO took the reply: it started a turn, or waits to steer or start. */
export type SubmitThreadReplyResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  queueStatus: "started" | "queued";
  queueEntryId: string;
};

export type ReadQueuedTurnRequest = {
  /** Recover portable attachment bytes before moving a peer-owned entry to a draft. */
  forEdit?: boolean;
  federationTarget?: FederationTarget;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  queueEntryId: string;
};

export type ReadQueuedTurnResponse = {
  imageParts?: AppServerThreadImagePart[];
  contentHash: string;
  queueEntryId: string;
  input: AppServerTurnInputItem[];
  messageOrigin?: AppServerThreadMessageOrigin;
};

export type CancelQueuedTurnRequest = {
  /** Refuse editing if the authoritative input changed since inspection. */
  expectedContentHash?: string;
  federationTarget?: FederationTarget;
  queueEntryId: string;
};

export type CancelQueuedTurnResponse = {
  queueEntryId: string;
  cancelled: boolean;
  /**
   * Owner-authoritative lifecycle result. Optional so a newer viewer remains
   * compatible with peers that only return the legacy boolean.
   */
  disposition?: "cancelled" | "already_admitted" | "not_found" | "content_changed";
  turnId?: string;
};

export type MoveQueuedTurnRequest = {
  federationTarget?: FederationTarget;
  queueEntryId: string;
  /**
   * The entry to land in front of. Omitted, the entry moves to the end of
   * its FIFO. An anchor rather than an index, so a head that starts while the
   * operator drags cannot shift the target by one place.
   */
  beforeQueueEntryId?: string;
};

export type MoveQueuedTurnResponse = {
  queueEntryId: string;
  /**
   * `held`: the entry, or a place in front of the anchor, is held for
   * retry; nothing moves past a hold. `anchor_not_found`: the anchor left
   * the queue (it started, or was cancelled) before the move ran.
   */
  disposition: "moved" | "unchanged" | "not_found" | "anchor_not_found" | "held";
  /** The FIFO's entry ids in dispatch order after the request. */
  queueEntryIds?: string[];
};

export type SetQueuedTurnPausedRequest = {
  federationTarget?: FederationTarget;
  queueEntryId: string;
  /** True holds the entry back from dispatch; false puts it back in line. */
  paused: boolean;
};

export type SetQueuedTurnPausedResponse = {
  queueEntryId: string;
  /**
   * `held`: the entry is held for retry and cannot pause until Retry or
   * Delete answers it. `not_found`: it already started or was removed.
   */
  disposition: "updated" | "unchanged" | "not_found" | "held";
  /** Whether the entry is paused after the request, while it is queued. */
  paused?: boolean;
  /** See `ThreadQueuedTurnSummary.pauseRevision`. */
  pauseRevision?: number;
};

export type ReleaseQueuedTurnRequest = {
  federationTarget?: FederationTarget;
  queueEntryId: string;
};

export type ReleaseQueuedTurnResponse = {
  queueEntryId: string;
  disposition:
    | "started"
    | "blocked"
    | "busy"
    | "not_found"
    | "not_head"
    | "not_held";
  turnId?: string;
  errorMessage?: string;
};

export type ControlThreadTurnRecoveryRequest = {
  federationTarget?: FederationTarget;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  action: import("../turn-recovery").ThreadTurnRecoveryAction;
};

export type ControlThreadTurnRecoveryResponse = {
  status: import("../turn-recovery").AppServerThreadTurnRecoveryStatus | null;
  dispatched?: boolean;
  turnId?: string;
};

/**
 * Product execution modes; independent of native protocol delivery.
 * `claude-code-review` sends Claude Code's `/code-review` as a turn of the
 * Claude thread itself; its effort level travels as `reasoningEffort`.
 */
export type ReviewRunMode = "codex-sub-agent" | "pwragent-sub-agent" | "claude-code-review";

/**
 * What the thread does once the review lands. `auto-fix` sends the review's
 * findings to the thread's own agent, which fixes, defers or declines each.
 * `wait` leaves them on the To-do card for the operator.
 */
export type ReviewAfterAction = "auto-fix" | "wait";

export type StartReviewRequest = {
  /** Owner-generated messaging provenance for a Claude Code review turn. */
  messagingSource?: MessagingCausalSourceRef;
  /**
   * Owner-only: the contact who asked for the review, or the mark that none
   * can be verified. Turns that follow the review act for them. Absent for
   * the local operator. Never part of a peer's request.
   */
  requestedBy?: CausalMessagingContext;
  /**
   * Omitted means `wait`, so an owner never starts fixing for a viewer that
   * did not ask. Viewers send it only to an owner whose backend advertises
   * the `reviewAutoFix` capability.
   */
  afterReview?: ReviewAfterAction;
  /**
   * The thread's next instruction, e.g. "Make a PR". The owner sends it once
   * after a successful review and any Auto-fix turn that review started. It
   * belongs to the thread and never reaches the reviewer. Federation requires THREADS_CORE 25.
   */
  continuation?: string;
  /** Omitted legacy requests use native review unless provider/workspace constraints require managed review. */
  runMode?: ReviewRunMode;
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  target: AppServerReviewTarget;
  delivery?: AppServerReviewDelivery;
  cwd?: string;
  /**
   * Backend that should actually run the review, when the operator overrode it
   * away from the thread's own backend. Codex's native `review/start` cannot
   * change provider, so any value here that differs from `backend` forces the
   * PwrAgent-managed review path. Optional so peers that predate reviewer
   * overrides keep running reviews on the thread's backend; viewers gate the
   * override UI on the `review_overrides` federation capability rather than
   * sending this field and hoping an older owner honors it.
   */
  reviewBackend?: AppServerBackendKind;
  model?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  /**
   * Cyber access for this review alone. Omitted, a Codex review inherits the
   * thread's program. Codex's `review/start` cannot name one, so Daybreak runs
   * on the PwrAgent Sub Agent. Local owners only: Federation does not carry it.
   */
  cyberAccessProgram?: CyberAccessProgram;
};

export type StartReviewResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  reviewThreadId: ThreadIdentifier;
  turnId: string;
};

export type InterruptTurnRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  turnId: string;
};

export type StopThreadRequest = Omit<InterruptTurnRequest, "turnId">;

export type InterruptTurnResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId: string;
};

export type ResolveActiveTurnRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
};

export type ResolveActiveTurnResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId?: string;
};

export type ControlActiveTurnRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  operation: "stop" | "steer";
  requestId: string;
  expectedTurnId?: string;
  input?: AppServerTurnInputItem[];
  messageOrigin?: AppServerThreadMessageOrigin;
};

export type ControlActiveTurnErrorCode =
  | "forbidden"
  | "invalid_arguments"
  | "no_active_turn"
  | "stale_target"
  | "unsupported_backend"
  | "unsupported_capability"
  | "project_paused"
  | "provider_automation_restricted";

export type ControlActiveTurnResponse =
  | (QueueReceipt & {
      ok: true;
      backend: AppServerBackendKind;
      threadId: ThreadIdentifier;
      requestId: string;
      turnId: string;
      disposition: "interrupted" | "queued" | "steered";
      idempotentReplay?: boolean;
    })
  | {
      ok: false;
      backend: AppServerBackendKind;
      threadId: ThreadIdentifier;
      requestId: string;
      error: {
        code: ControlActiveTurnErrorCode;
        message: string;
        activeTurnId?: string;
        expectedTurnId?: string;
      };
    };

export type StopSubAgentRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  monitorId: string;
};

export type StopSubAgentResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  monitorId: string;
  stoppedAt: number;
};

export type FailedSubAgentAttempt = {
  monitorId: string;
  attemptId: string;
};

export type DismissFailedSubAgentsRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  attempts: FailedSubAgentAttempt[];
};

export type DismissFailedSubAgentsResponse = {
  dismissedCount: number;
};

export type CompactThreadRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
};

export type CompactThreadResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId: string;
  itemId?: string;
};

export type CodexMcpInventoryDetail = "toolsAndAuthOnly" | "full";

export type CodexMcpAuthStatus =
  | "unknown"
  | "unsupported"
  | "notLoggedIn"
  | "bearerToken"
  | "oAuth";

export type CodexMcpResourceSummary = {
  name: string;
  title?: string;
  uri: string;
};

export type CodexMcpResourceTemplateSummary = {
  name: string;
  title?: string;
  uriTemplate: string;
};

export type CodexMcpServerSummary = {
  /** Missing on older Codex versions. Null identifies a thread-wide registration. */
  environmentId?: string | null;
  name: string;
  authStatus: CodexMcpAuthStatus;
  startupStatus?: "starting" | "ready" | "failed" | "cancelled";
  startupError?: string;
  tools: string[];
  resources?: CodexMcpResourceSummary[];
  resourceTemplates?: CodexMcpResourceTemplateSummary[];
};

export type ListCodexMcpServersRequest = {
  detail?: CodexMcpInventoryDetail;
};

export type ListCodexMcpServersResponse = {
  codexHome: string;
  detail: CodexMcpInventoryDetail;
  servers: CodexMcpServerSummary[];
};

export type ReloadCodexMcpServersRequest = {
  codexHome: string;
};

export type ReloadCodexMcpServersResponse = {
  codexHome: string;
  queued: true;
};

export type SignInThreadMcpServerRequest = { threadId: ThreadIdentifier; name: string; environmentId: string | null };

export type StartCodexMcpServerLoginRequest = {
  codexHome: string;
  name: string;
};

export type StartCodexMcpServerLoginResponse = {
  loginId?: string;
  codexHome: string;
  name: string;
  authorizationUrl: string;
};

export type RemoveCodexMcpServerRequest = {
  codexHome: string;
  name: string;
};

export type RemoveCodexMcpServerResponse = {
  codexHome: string;
  name: string;
  removed: true;
};

export type ReadMcpAppRequest = {
  backend: "codex";
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  turnId: string;
  itemId: string;
};

export type ReadMcpAppResponse = {
  /** Identifies the invocation and registration that supplied this document. */
  binding: string;
  server: string;
  tool: string;
  resourceUri: string;
  network?: { resourceDomains: string[]; connectDomains: string[] };
  html: string;
  arguments: unknown;
  result: unknown;
};

export type CallMcpAppToolRequest = ReadMcpAppRequest & {
  binding: string;
  tool: string;
  arguments: Record<string, unknown>;
};

export type ListThreadMcpServersRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  detail?: CodexMcpInventoryDetail;
};

export type ListThreadMcpServersResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  detail: CodexMcpInventoryDetail;
  servers: CodexMcpServerSummary[];
};

export type ReloadCodexMcpConfigRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
};

export type ReloadCodexMcpConfigResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  queued: true;
};

export type SteerTurnDelivery = "next" | "now";

export type SteerTurnRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  input: AppServerTurnInputItem[];
  expectedTurnId: string;
  requestId: string;
  /**
   * When the message reaches the running turn. `"next"` (the default) joins
   * at the turn's next boundary, usually the next tool call. `"now"` cuts off
   * the response being streamed; only an owner advertising
   * `capabilities.interruptSteerTurn` accepts it.
   */
  delivery?: SteerTurnDelivery;
  /**
   * Durable fallback accepted by main together with the steer request. Main
   * schedules it when the expected target is already stale or a native
   * review cannot accept steering.
   */
  fallback?: {
    displayText: string;
    imageAttachments?: NavigationLaunchpadImageAttachment[];
    fileAttachments?: NavigationLaunchpadFileAttachment[];
    turn: ScheduledThreadTurnPayload;
  };
};

/** The owner's refusal to steer a native review. Nothing reached the provider. */
export const NATIVE_REVIEW_STEER_REFUSAL =
  "Native review steering is unsupported; queue a follow-up instead.";

export type SteerTurnResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId: string;
  disposition?: "held" | "queued" | "steered" | "scheduled" | "started";
  queueEntryId?: string;
  queueEntryCreatedAt?: number;
  holdReason?: string;
  /** Why this steer was accepted as an automatic follow-up instead. */
  fallbackReason?: "native-review";
  scheduledAction?: ScheduledThreadAction;
};

export type AcpThreadRewindPoint = {
  promptIndex: number;
  createdAt?: number;
  fileSnapshotCount: number;
  hasFileChanges: boolean;
  promptPreview: string;
};

export type ThreadRewindMode = "conversation" | "conversation-and-files";

/**
 * The prompt a rewind goes back before. The rewind removes that prompt's turn
 * and every later turn. `messageId` is the transcript user message; `turnId`
 * is its turn when the provider reports one.
 */
export type ThreadRewindTarget = {
  messageId: string;
  turnId?: string;
};

export type PreviewThreadRewindRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  target: ThreadRewindTarget;
};

/** What a rewind to before one prompt would put back, read without changing anything. */
export type PreviewThreadRewindResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  target: ThreadRewindTarget;
  /** Why this prompt cannot be rewound at all right now. */
  unavailableReason?: string;
  /** The files a conversation-and-files rewind restores, from a dry run. */
  files?: {
    paths: string[];
    insertions: number;
    deletions: number;
  };
  /** Why this prompt's files cannot be restored, where the provider otherwise can. */
  filesUnavailableReason?: string;
};

export type RewindThreadRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  target: ThreadRewindTarget;
  mode: ThreadRewindMode;
  /** Turns the rewind removes, as the caller counted them; the marker shows it. */
  removedTurnCount?: number;
};

export type RewindThreadResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  target: ThreadRewindTarget;
  mode: ThreadRewindMode;
  updatedAt: number;
  /** The removed prompt's text, when the provider returns it. */
  promptText?: string;
  /** Files the rewind restored, for a conversation-and-files rewind. */
  restoredFileCount?: number;
  /** The rewind's entry in the thread's rewind log. */
  rewindId?: string;
};

export type UndoThreadRewindRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  rewindId: string;
};

export type UndoThreadRewindResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  rewindId: string;
  updatedAt: number;
};

export type SetThreadExecutionModeRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  executionMode: ThreadExecutionMode;
  /**
   * Optional ACP runtime mode paired with this access change (used by hybrid
   * providers like Antigravity so process access and native mode transition
   * atomically through one owner state machine).
   */
  acpMode?: {
    source: BackendAcpRuntimeOptionSource;
    optionId: string;
    value: string;
  };
};

export type SetThreadExecutionModeResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  executionMode: ThreadExecutionMode;
};

export type QueueThreadExecutionModeRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  executionMode: ThreadExecutionMode;
};

export type QueueThreadExecutionModeResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /**
   * The mode that is now queued. Mirrors the request field name on
   * `ThreadOverlayState` / `NavigationThreadSummary` so the renderer can
   * apply the response straight onto its snapshot.
   */
  queuedExecutionMode: ThreadExecutionMode;
  queuedAt: number;
};

export type CancelThreadExecutionModeQueueRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
};

export type CancelThreadExecutionModeQueueResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /**
   * The currently-applied execution mode. Returned so the renderer
   * doesn't need a separate read to refresh after cancel.
   */
  executionMode: ThreadExecutionMode;
};

export type SetThreadModelSettingsRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  model?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  /** Clear the saved override even if the catalog no longer lists programs. */
  resetCyberAccess?: true;
};

export type SetThreadModelSettingsResponse = SetThreadModelSettingsRequest;

export type SetThreadPrAutoDispatchRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  enabled: boolean;
  /**
   * Switch Auto-fix for this one attached PR (its status key) and leave the
   * thread's own Auto-fix as it is. A remote owner needs
   * `thread_pull_request_auto_fix_v1`; an older one would toggle the thread.
   */
  prKey?: string;
};

export type SetThreadPrAutoDispatchResponse = SetThreadPrAutoDispatchRequest;

/**
 * Applies an Auto-fix PR preference only to existing threads that have an
 * open pull request attached to their primary GitHub workspace. The main
 * process resolves eligibility so detached and informational PR links never
 * become automation targets.
 */
export type SetEligibleThreadsPrAutoDispatchRequest = {
  enabled: boolean;
  /** Preview the authoritative target set without changing any thread. */
  dryRun?: boolean;
};

export type SetEligibleThreadsPrAutoDispatchResponse = {
  enabled: boolean;
  /** Threads with an eligible primary attached PR at the time of the request. */
  eligibleThreadCount: number;
  /** Threads whose saved preference was actually changed. */
  updatedThreadCount: number;
};

export type CancelThreadPrAutoDispatchRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  fingerprint: string;
};

export type CancelThreadPrAutoDispatchResponse =
  CancelThreadPrAutoDispatchRequest & { cancelled: boolean };

/**
 * Same shape as the cancel request, including its optional
 * `federationTarget` — both operations address a pending dispatch that
 * only exists in the owning instance's coordinator.
 */
export type SendThreadPrAutoDispatchNowRequest =
  CancelThreadPrAutoDispatchRequest;

export type SendThreadPrAutoDispatchNowResponse =
  SendThreadPrAutoDispatchNowRequest & { accepted: boolean };

export type ApplyThreadModelMigrationRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** Creation time from the provider summary, used to exclude newer threads. */
  threadCreatedAt?: number;
  /** Current provider-reported model, used when no overlay model is recorded. */
  threadModel?: string;
};

export type ApplyThreadModelMigrationResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  status:
    | "none"
    | "already-applied"
    | "acknowledged-manual-change"
    | "acknowledged-new-thread"
    | "acknowledged-source-model"
    | "metadata-unavailable"
    | "applied"
    | "unavailable"
    | "not-owner";
  revision?: string;
  model?: string;
  reasoningEffort?: string;
};

export type TurnOffCodexFastEverywhereResponse = {
  launchpadCount: number;
  threadCount: number;
};

export type SetAcpSessionRuntimeOptionRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  source: BackendAcpRuntimeOptionSource;
  optionId: string;
  value: string;
};

export type SetAcpSessionRuntimeOptionResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  runtimeState?: BackendAcpSessionRuntimeState;
};

export type CheckThreadBranchDriftRequest = {
  backend: AppServerBackendKind;
  expectedBranch?: string;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
};

export type CheckThreadBranchDriftResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  expectedBranch?: string;
  observedBranch?: string;
  drifted: boolean;
  checkedAt: number;
};

export type UpdateThreadExpectedBranchRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  branch: string;
};

export type UpdateThreadExpectedBranchResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  branch: string;
  updatedAt: number;
};

export type RetainThreadBranchDriftRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  expectedBranch: string;
  observedBranch: string;
};

export type RetainThreadBranchDriftResponse = RetainThreadBranchDriftRequest & {
  retainedAt: number;
};

export type SubmitServerRequestRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  turnId?: string;
  requestId: string;
  response: Record<string, unknown> | AppServerMcpElicitationResponse;
  /**
   * Screenshots the operator attached to a questionnaire answer. The answer
   * protocol carries only text, so the owner keeps each image as a
   * thread-owned file and appends its path to that question's answers.
   * Only staged, path-only items cross IPC and federation.
   */
  answerImages?: QuestionnaireAnswerImage[];
};

export type QuestionnaireAnswerImage = {
  questionId: string;
  image: AppServerLocalImageInputItem;
};

export type SubmitServerRequestResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId?: string;
  requestId: string;
};

export type ApproveGuardianDeniedActionRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  event: Record<string, unknown>;
};

export type ApproveGuardianDeniedActionResponse = {
  approved: boolean;
};

export type CodexHookMetadataSummary = {
  key: string;
  eventName: string;
  matcher: string | null;
  statusMessage: string | null;
  sourcePath: string;
  source: string;
  pluginId: string | null;
  enabled: boolean;
  isManaged: boolean;
  currentHash: string;
  trustStatus: string;
  handlerType: string;
  command?: string;
  server?: string;
  tool?: string;
};

export type CodexTokenMiserHookConsent = {
  id: string;
  status: "needsApproval" | "approved" | "declined";
  hooks: CodexHookMetadataSummary[];
  previouslyApprovedCommands?: Record<string, string>;
};

export type ReadCodexTokenMiserHookConsent = {
  revealDeclined?: boolean;
  includeSettled?: boolean;
};

export type CodexHooksListDirectoryEntry = {
  cwd: string;
  hooks: CodexHookMetadataSummary[];
  warnings: string[];
  errors: Array<{ path: string; message: string }>;
};

export type ListCodexHooksRequest = {
  federationTarget?: FederationTarget;
  cwds?: string[];
};

export type ListCodexHooksResponse = {
  supported: boolean;
  data: CodexHooksListDirectoryEntry[];
};

export type TrustCodexProjectRequest = {
  federationTarget?: FederationTarget;
  projectPath: string;
  configPath?: string;
};

export type TrustCodexProjectResponse = {
  projectPath: string;
  configPath?: string;
  trusted: boolean;
};

export type EnsureDirectoryLaunchpadRequest = {
  /**
   * Owning instance for filesystem-derived launchpad metadata. Remote viewer
   * drafts may still be persisted locally, but branch/status inspection must
   * run on this target.
   */
  federationTarget?: FederationTarget;
  directoryKey: string;
  directoryKind: DirectorySummaryKind;
  directoryLabel: string;
  directoryPath?: string;
  /**
   * Existing repository/worktree path to probe for branch choices when the
   * launchpad's target path is stale, missing, or has not been created yet.
   */
  gitStatusSourcePath?: string;
  /**
   * Latest owner-sourced status already present in the navigation snapshot.
   * Used as a filesystem-safe fallback when an older owner does not advertise
   * the dedicated launchpad metadata RPC.
   */
  gitStatus?: NavigationDirectoryGitStatus;
  currentBranch?: string;
  parentThreadId?: string;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: FederationInstanceId;
  parentThreadTitle?: string;
  preferredBackend?: AppServerBackendKind;
  registeredAt?: number;
};

export type EnsureDirectoryLaunchpadResponse = {
  launchpad: NavigationLaunchpadDraft;
  defaults: NavigationLaunchpadDefaults;
  /**
   * Status read while ensuring the launchpad. Returning it directly keeps the
   * branch picker independent of notification/render ordering.
   */
  gitStatus?: NavigationDirectoryGitStatus | null;
  /** Same owner sample time as the corresponding directory Git update. */
  gitStatusFetchedAt?: number;
  /**
   * The provider the instance that runs the new thread chose instead of the
   * request's `preferredBackend`, because it cannot start that one. Absent
   * when it can, when no provider was preferred, or when the owner was not
   * asked. A remote draft is stored by the viewer, whose own `defaults` say
   * nothing about the owner's providers.
   */
  preferredBackendFallback?: AppServerBackendKind;
};

export type UpdateDirectoryLaunchpadRequest = {
  /**
   * The instance that owns `directoryKey`. A viewer stores its draft for a
   * peer's directory apart from its own draft for the same key. A remote
   * window's own target wins over this one.
   */
  federationTarget?: FederationTarget;
  directoryKey: string;
  patch: Partial<
    Pick<
      NavigationLaunchpadDraft,
      | "draftEditId"
      | "imageAttachments"
      | "fileAttachments"
      | "mcpConnectionIds"
      | "mcpConnectionIdsFromDefaults"
      | "mcpProviderServersEnabled"
      | "prompt"
      | "editorDocument"
      | "backend"
      | "codexModelProviderId"
      | "executionMode"
      | "model"
      | "reasoningEffort"
      | "serviceTier"
      | "fastMode"
      | "cyberAccessProgram"
      | "acpRuntime"
      | "prAutoDispatchEnabled"
      | "tokenMiserEnabled"
      | "messagingToolUpdateMode"
      | "workMode"
      | "branchName"
      | "federationTarget"
      | "parentThreadId"
      | "parentThreadBackend"
      | "parentThreadInstanceId"
      | "parentThreadTitle"
      | "codexEnvironmentId"
      | "codexEnvironmentExecutionTarget"
      | "codexEnvironmentActionId"
      | "directoryLabel"
      | "directoryPath"
      | "agent"
      | "agentPresetId"
      | "agentDraftMcpSelection"
    >
  >;
  stickySettingsChanged?: boolean;
  /** The operator picked a model or effort directly, including a Recent choice. */
  explicitModelSelection?: boolean;
};

export type UpdateDirectoryLaunchpadResponse = {
  launchpad: NavigationLaunchpadDraft;
  defaults: NavigationLaunchpadDefaults;
};

export type ResetDirectoryLaunchpadRequest = {
  /** The instance that owns `directoryKey`, as on an update. */
  federationTarget?: FederationTarget;
  directoryKey: string;
  /** Clear submitted viewer input while retaining the project's environment. */
  preserveEnvironment?: boolean;
};

export type ResetDirectoryLaunchpadResponse = {
  directoryKey: string;
  defaults: NavigationLaunchpadDefaults;
};

export type MaterializeDirectoryLaunchpadRequest = {
  /** Viewer-generated identity, stable across progress delivery and reconnect. */
  operationId?: string;
  submittedAt?: number;
  directoryKey: string;
  federationTarget?: FederationTarget;
  launchpad?: NavigationLaunchpadDraft;
  /**
   * When present, materialize the launchpad with Agent/persona metadata.
   */
  agent?: StartThreadRequest["agent"];
  input?: AppServerTurnInputItem[];
  collaborationMode?: AppServerCollaborationModeRequest;
  reviewTarget?: AppServerReviewTarget;
  parentThreadId?: ThreadIdentifier;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: FederationInstanceId;
  /**
   * Create the provider thread and prepare its workspace now, but defer the
   * first turn or review until this wall-clock time.
   */
  scheduledFor?: number;
  /**
   * Clear the saved launchpad draft when the request is accepted instead of
   * after the workspace and environment setup finish, so the directory can
   * compose another thread while this one starts. A failure puts the
   * submitted draft back unless the launchpad has changed since.
   */
  releaseLaunchpadOnSubmit?: boolean;
  /**
   * Renderer-owned key reported as setup progress `directoryKey`, so two
   * threads starting in one directory do not share one progress stream.
   */
  codexEnvironmentSetupProgressKey?: string;
  /**
   * An environment id or name for the owner to resolve against its own
   * project config, replacing the draft's `codexEnvironmentId`. The owner
   * rejects one it cannot resolve before preparing a workspace. Owners that
   * predate this field ignore it and match the draft's id.
   */
  codexEnvironmentSelector?: string;
  /**
   * Base for a new worktree when the draft names no `branchName`. Owners
   * that predate this field ignore it and follow the checkout's current
   * branch.
   */
  worktreeBase?: LaunchpadWorktreeBase;
  /**
   * Refuse, before any thread exists, when the prepared workspace is not this
   * mode: a worktree request otherwise falls back to the project checkout.
   * Owners that predate this field ignore it and fall back.
   */
  requiredWorkMode?: LaunchpadWorkMode;
};

export type MaterializedDirectoryLaunchpadThread = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  executionMode: ThreadExecutionMode;
  pinnedRank?: string;
  autoPinFailure?: ThreadAutoPinFailure;
  linkedDirectory?: LinkedDirectorySummary;
  workMode: LaunchpadWorkMode;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  codexEnvironmentStartupFailure?: CodexEnvironmentStartupFailure;
  codexSkillProfile?: CodexThreadSkillProfile;
  codexSkillProfilePersistenceFailure?: StartThreadResponse["codexSkillProfilePersistenceFailure"];
};

export type MaterializeDirectoryLaunchpadOptions = {
  /** Only the desktop gateway can supply a phone start. Never accepted from tool arguments. */
  voiceStart?: import("./pwf3-registry").VoiceStart;
  admitPhoneStart?: () => Promise<void>;
  phoneStartMode?: "default" | "full-access";
  /** Sender only. Revalidate the caller after staging remote input, immediately before sending. */
  beforeDispatch?: () => Promise<void>;
  /** Sender only. The prepared command is about to leave for the owner. */
  onDispatch?: () => void;
  /** Local host hook for the effective parent, after resolving the draft and before preparing a workspace. */
  authorizeParent?: (backend: AppServerBackendKind, threadId: ThreadIdentifier) => void;
  /** Owner-side attachment preparation runs only after startup registration. */
  resolveInput?: () => Promise<AppServerTurnInputItem[]>;
  messageOrigin?: AppServerThreadMessageOrigin;
  onCodexEnvironmentSetupProgress?: (
    event: CodexEnvironmentSetupProgressEvent,
  ) => void;
  /** Local host hook. May supply the origin for the inline first turn once its thread is known. */
  onThreadMaterialized?: (
    thread: MaterializedDirectoryLaunchpadThread,
  ) => void | AppServerThreadMessageOrigin | Promise<void | AppServerThreadMessageOrigin>;
};

export type MaterializeDirectoryLaunchpadResponse = MaterializedDirectoryLaunchpadThread & {
  turnId?: string;
  scheduledAction?: ScheduledThreadAction;
  turnStartFailure?: {
    message: string;
    phase: "turn" | "review";
  };
};

export type LaunchpadCreationStatus = {
  operationId: string;
  directoryKey: string;
  backend?: AppServerBackendKind;
  projectPath?: string;
  cwd?: string;
  title?: string;
  submittedAt: number;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  phase: "preparing" | "setup" | "creating" | "dispatching" | "cancelling" | "cancelled" | "completed" | "failed";
  cancellable: boolean;
  /** The steps begun so far, in order. Owners that predate this field omit it. */
  stages?: ThreadStartupStage[];
  /**
   * The owner's clock when this status was read. A viewer measures its clock
   * against it to count a running step's time on the owner's clock.
   */
  observedAt?: number;
  setupProgress?: CodexEnvironmentSetupProgressEvent;
  threadId?: string;
  result?: MaterializeDirectoryLaunchpadResponse;
  error?: string;
};

/**
 * One step of a thread start: creating its worktree, running its
 * environment's setup, then starting the provider's thread. Times are the
 * owner's clock. A start records only the steps it takes, so an existing
 * checkout has no worktree step and an environment without setup has no
 * setup step.
 */
export type ThreadStartupStage = {
  id: ThreadStartupStageId;
  startedAt: number;
  endedAt?: number;
  /**
   * Set when the step ended without finishing. A skipped step is not shown:
   * a worktree request that fell back to the checkout.
   */
  outcome?: "failed" | "cancelled" | "skipped";
};

export type ThreadStartupStageId = "worktree" | "setup" | "provider";

export type LaunchpadCreationRequest = {
  operationId: string;
  federationTarget?: FederationTarget;
  action: "read" | "cancel";
};

export type LaunchpadCreationResponse = {
  operation?: LaunchpadCreationStatus;
  /** Cancellation is accepted only before the first turn/review is dispatched. */
  cancellationAccepted?: boolean;
};

export type CodexEnvironmentSetupProgressEvent = {
  sequence?: number;
  operationId?: string;
  /** Owner clock, retained on every output and terminal event. */
  startedAt?: number;
  directoryKey: string;
  federationTarget?: FederationTarget;
  environmentId: string;
  environmentName: string;
  command: string;
  cwd?: string;
  phase: "started" | "stdout" | "stderr" | "completed" | "failed";
  chunk?: string;
  output?: string;
  exitCode?: number;
  durationMs?: number;
  error?: string;
  at: number;
};

export type RunCodexEnvironmentActionRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  actionId: string;
  /**
   * Current thread workspace CWD. Renderer callers should pass the same path
   * they use to open VS Code/terminal: worktreePath for Worktree threads, path
   * for Local threads. Main process re-resolves this when omitted.
   */
  cwd?: string;
};

export type RunCodexEnvironmentActionResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  codexEnvironmentRuntime: CodexThreadEnvironmentRuntime;
};

export type StopCodexEnvironmentActionRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  runId: string;
  mode: "stop" | "terminate";
};

export type StopCodexEnvironmentActionResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  codexEnvironmentRuntime: CodexThreadEnvironmentRuntime;
};

export type SetCodexThreadEnvironmentRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  environmentId?: string;
  actionId?: string;
};

export type SetCodexThreadEnvironmentResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
};

/**
 * Ask the main process to open the system "choose folder" dialog. The
 * renderer never sees the path until the user confirms — `canceled: true`
 * signals the user dismissed the dialog and the renderer should treat it
 * as a no-op (no error). The returned `path` is whatever the OS dialog
 * yielded; validation (is-this-a-git-repo, accessibility) happens in the
 * follow-up `registerDirectoryFromDisk` call so the picker can show a
 * useful error inline rather than blocking inside the dialog.
 */
export type PickDirectoryFromDiskResponse =
  | { canceled: true }
  | { canceled: false; path: string };

/**
 * Result of the composer's "Add file…" reference picker. Multi-select is
 * allowed — each picked path becomes one file-reference chip or tray
 * attachment. Files are referenced by path only; contents are never read
 * by the picker.
 */
export type PickFileFromDiskResponse =
  | { canceled: true }
  | { canceled: false; paths: string[] };

/**
 * Result of the composer's combined "Add file or directory…" reference
 * picker (macOS only — Electron can combine `openFile` + `openDirectory`
 * there; Windows/Linux dialogs cannot, so those platforms keep separate
 * file/directory pickers). Each entry is classified main-side via
 * `fs.stat`; unreadable paths are skipped.
 */
export type PickReferenceFromDiskResponse =
  | { canceled: true }
  | {
      canceled: false;
      entries: { path: string; kind: "file" | "directory" }[];
    };

/**
 * A bounded main-process PDF check for explicitly selected local-file
 * references. The check reads only the `%PDF-` signature, so it works for
 * extensionless Finder files without transporting document bytes to a model.
 */
export type InspectPdfReferencePathsRequest = {
  paths: string[];
};

export type InspectPdfReferencePathsResponse = {
  /** Explicit reference paths that resolved to regular files. */
  filePaths: string[];
  /** The regular-file subset whose first bytes are `%PDF-`. */
  pdfPaths: string[];
};

/**
 * Request a local, low-resolution Composer preview after a reference has
 * already been explicitly selected. `knownFileIdentity` is an opaque,
 * in-memory cache key: main revalidates it before deciding whether a new
 * raster is needed.
 */
export type RenderComposerPdfPreviewRequest = {
  knownFileIdentity?: string;
  path: string;
};

/**
 * UI-only local PDF preview. The image data must not be persisted in a
 * Composer draft or forwarded as a turn input.
 */
export type RenderComposerPdfPreviewResponse =
  | {
      fileIdentity: string;
      unchanged: true;
    }
  | {
      dataUrl: string;
      fileIdentity: string;
      height: number;
      pageCount: number;
      unchanged: false;
      width: number;
    };

/** Load a retained audio clip from its owner on a playback gesture. */
export type ReadTranscriptAudioRequest = { path: string; federationTarget?: FederationTarget };

/** Page one of a sent PDF that the owner retained in the thread's assets. */
export type RenderTranscriptPdfCoverRequest = {
  path: string;
  /** The instance that owns the thread, and so the retained copy. */
  federationTarget?: FederationTarget;
};

/**
 * UI-only cover image. The owner renders it from its immutable retained copy,
 * so a path always yields the same cover and callers may cache it by path.
 */
export type RenderTranscriptPdfCoverResponse = {
  dataUrl: string;
  height: number;
  pageCount: number;
  width: number;
};

/** Open a sent PDF's retained copy in the operating system's default app. */
export type OpenTranscriptPdfRequest = {
  path: string;
};

export type OpenTranscriptPdfResponse = {
  opened: boolean;
  error?: string;
};

/** The whole of a sent PDF that the owner retained in the thread's assets. */
export type ReadTranscriptPdfRequest = {
  path: string;
  /** The instance that owns the thread, and so the retained copy. */
  federationTarget?: FederationTarget;
};

/**
 * The retained copy's bytes, for the Files window's PDF viewer. The owner
 * returns bytes rather than a URL, so the viewer never loads a local file.
 */
export type ReadTranscriptPdfResponse = {
  data: Uint8Array;
};

/**
 * Recently referenced files for the composer's reference picker. The main
 * process persists a small most-recent-first list of paths (capped,
 * deduped by path) and computes each label from the path's basename.
 */
export type ListRecentFileReferencesResponse = {
  files: { label: string; path: string }[];
};

export type ListRecentFileReferencesRequest = {
  /** Owning instance whose recent-file history should be read. */
  federationTarget?: FederationTarget;
};

/** Fire-and-forget record of freshly committed file references. */
export type RecordRecentFileReferencesRequest = {
  /** Owning instance whose recent-file history should be updated. */
  federationTarget?: FederationTarget;
  paths: string[];
};

/**
 * Which picker a model-settings recent belongs to. Reviewer overrides are the
 * first consumer; the composer's own provider/model/reasoning row is the
 * intended second, which is why the history is scoped rather than named for
 * reviews.
 */
export type ModelSettingsRecentsScope = "review" | "composer" | "todo-dispatch";

/**
 * One remembered provider/model/reasoning combination. Recorded only when the
 * operator picked it explicitly — a run that used the thread's own settings is
 * not a choice worth replaying, and recording it would push real picks off the
 * list.
 */
export type ModelSettingsRecent = {
  backend: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
};

/** A picked reviewer. Recents never keep its Cyber access. */
export type ReviewerSettings = ModelSettingsRecent & {
  cyberAccessProgram?: CyberAccessProgram;
};

export type ListModelSettingsRecentsResponse = {
  recents: ModelSettingsRecent[];
};

export type ListModelSettingsRecentsRequest = {
  /** Owning instance whose recents should be read. */
  federationTarget?: FederationTarget;
  scope: ModelSettingsRecentsScope;
};

/** Fire-and-forget record of a combination the operator just ran. */
export type RecordModelSettingsRecentRequest = {
  /** Owning instance whose recents should be updated. */
  federationTarget?: FederationTarget;
  scope: ModelSettingsRecentsScope;
  recent: ModelSettingsRecent;
};

export type RegisterDirectoryFromDiskRequest = {
  /** Absolute path the user picked from the system dialog. */
  path: string;
  /**
   * Backend the new directory's launchpad should default to. The launchpad
   * defaults are otherwise loaded from the overlay store.
   */
  preferredBackend?: AppServerBackendKind;
  /**
   * Explicit registration timestamp (epoch ms). Used by onboarding project
   * seeding to preserve newest-checked order when registering a batch.
   */
  registeredAt?: number;
};

/** Why a registration attempt failed — drives the inline error copy. */
export type RegisterDirectoryFromDiskFailureReason =
  | "inaccessible"
  | "not-a-directory";

export type RegisterDirectoryFromDiskResponse =
  | {
      ok: true;
      /**
       * Primary Git checkout when detected, otherwise the selected folder
       * path. The directoryKey uses this path with the `directory:` prefix.
       */
      directoryPath: string;
      /** Selected linked checkout root, when it differs from the project path. */
      checkoutPath?: string;
      directoryKey: string;
      directoryLabel: string;
      currentBranch?: string;
      launchpad: NavigationLaunchpadDraft;
      defaults: NavigationLaunchpadDefaults;
      /** Git status read during registration; null means the folder is not a Git repository. */
      gitStatus?: NavigationDirectoryGitStatus | null;
      gitStatusFetchedAt?: number;
    }
  | {
      ok: false;
      reason: RegisterDirectoryFromDiskFailureReason;
      /** Human-readable reason for surfacing in the picker UI. */
      message: string;
    };

export type AgentEvent = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  notification: AppServerNotification;
  /** Other turn ID retired by this inline Codex review terminal. */
  relatedReviewTurnId?: string;
  /**
   * Complete all-provider owner-local directory dependencies for this row-only event,
   * including off-page descendants. Absence (or an unknown version) grants
   * no exclusion authority. Never applies to another owner's viewer mounts
   * or to membership changes. Owners omit the field when it exceeds bounds.
   */
  navigationDirectoryScope?: { version: 1; directoryKeys: string[] };
  /** Forge-confirmed status key aliases for the local renderer. Never federated. */
  navigationPullRequestKeyAliases?: string[];
  /** Internal owner-local navigation notice that must not be broadcast to remote Federation peers. */
  federationLocalOnly?: true;
  /** Navigable owner of a stream notice, captured before a private helper is finalized. */
  errorNoticeContext?: {
    backend: AppServerBackendKind;
    threadId: string;
    title?: string;
    taskMonitor?: boolean;
    automationName?: string;
  };
  /**
   * Optional main-process display model for live protocol notifications whose
   * raw params are expensive for React to parse on every update.
   */
  rendererActivityEntry?: AppServerThreadActivityEntry;
  /** Owner-selected pricing timestamp for a live token usage notification. */
  usagePricingAt?: number;
  /** Safe, retained previews resolved by main at an item completion boundary. */
  rendererImageParts?: AppServerThreadImagePart[];
};

export type LatestCodexConfigWarningResponse = {
  event?: AgentEvent;
};

export type AppServerCollaborationModeRequest = {
  mode: "default" | "plan";
  settings?: {
    model?: string;
    reasoningEffort?: string;
    developerInstructions?: string | null;
  };
};
