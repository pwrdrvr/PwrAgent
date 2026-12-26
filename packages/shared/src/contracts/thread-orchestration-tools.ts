import type {
  AppServerBackendKind,
  AppServerReviewTarget,
  CodexThreadEnvironmentRuntime,
  LinkedDirectorySummary,
  ThreadExecutionMode,
  ThreadIdentifier,
  ThreadWorkspaceHandoffDirection,
  ThreadWorkspaceHandoffStrategy,
} from "./normalized-app-server";
import type { FederationInstanceId } from "./federation";
import type { ThreadWorktreeRegistration } from "./navigation";
import type {
  CodexEnvironmentStartupFailure,
  CreatedThreadEnvironmentReport,
  QueueReceipt,
  ReviewAfterAction,
  ReviewRunMode,
  StartReviewRequest,
  ThreadAutoPinFailure,
} from "./agent";
import type { MessagingChannelKind, MessagingConversationKind } from "./messaging";
import type {
  InitialThreadContinueAfter,
  ThreadDependency,
} from "./thread-dependencies";

export const PWRAGENT_THREAD_ORCHESTRATION_OPERATION_NAMES = [
  "attach_thread_directory",
  "detach_thread_directory",
  "handoff_task",
  "move_thread_workspace",
  "register_thread_worktree",
  "stop_thread",
  "steer_thread",
  "send_message_to_thread",
  "start_review",
] as const;

export type PwrAgentThreadOrchestrationOperationName =
  (typeof PWRAGENT_THREAD_ORCHESTRATION_OPERATION_NAMES)[number];

export const PWRAGENT_THREAD_ORCHESTRATION_ERROR_CODES = [
  "invalid_arguments",
  "not_found",
  "no_active_turn",
  "peer_unavailable",
  "forbidden",
  "stale_target",
  "ambiguous_owner",
  "unsupported_backend",
  "unsupported_capability",
  "unsupported_workspace",
  "branch_already_checked_out",
  "unsupported_operation",
  "ambiguous_workspace",
  "requires_confirmation",
  "turn_start_failed",
  "project_paused",
  "provider_automation_restricted",
  "internal_error",
] as const;

export type PwrAgentThreadOrchestrationErrorCode =
  (typeof PWRAGENT_THREAD_ORCHESTRATION_ERROR_CODES)[number];

export const DEFAULT_MOVE_THREAD_WORKSPACE_STRATEGY =
  "detached-changes" satisfies ThreadWorkspaceHandoffStrategy;

export type PwrAgentThreadOrchestrationContext = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  callId?: string;
  turnId?: string;
  now?: number;
};

export type HandoffTaskSeedMode = "clean" | "fork";
export const HANDOFF_TASK_SEED_MODES = ["clean", "fork"] as const;

export type HandoffTaskGroupingMode = "none" | "subthread";
export const HANDOFF_TASK_GROUPING_MODES = ["none", "subthread"] as const;

export type HandoffTaskWorkspaceMode =
  | "same"
  | "same_workspace"
  | "project_local"
  | "new_worktree"
  | "none";
export const HANDOFF_TASK_WORKSPACE_MODES = [
  "same",
  "same_workspace",
  "project_local",
  "new_worktree",
  "none",
] as const;

export type HandoffTaskMessagingAttachmentMode =
  | "none"
  | "auto"
  | "current_conversation"
  | "new_child";
export const HANDOFF_TASK_MESSAGING_ATTACHMENT_MODES = [
  "none",
  "auto",
  "current_conversation",
  "new_child",
] as const;

export type ThreadFileSource = { sourcePath: string };

export type HandoffTaskToolArgs = {
  selection?: import("../turn-routing").FactorySelection;
  attachments?: ThreadFileSource[];
  modelOptions?: import("./backend").ModelOptionSelections;
  task: string;
  title?: string;
  context?: string;
  seedMode?: HandoffTaskSeedMode;
  groupingMode?: HandoffTaskGroupingMode;
  workspaceMode?: HandoffTaskWorkspaceMode;
  /**
   * Optional source project/repository directory for workspace-backed handoffs.
   * When omitted, the invoking thread's current workspace is used.
   */
  cwd?: string;
  messagingAttachment?: HandoffTaskMessagingAttachmentMode;
  backend?: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  executionMode?: ThreadExecutionMode;
  approvalPolicy?: string;
  sandbox?: string;
  /**
   * Existing ref for a detached worktree, or existing local branch for an
   * attached worktree.
   */
  branchName?: string;
  /** For new_worktree. Defaults to detached. Attached requires branchName. */
  worktreeBranchMode?: "attached" | "detached";
  /**
   * Environment id or name from the project's `.codex/environments/`, or
   * `none`. Omitted: a same-project child inherits the parent's environment.
   */
  environment?: string;
  /**
   * Optional durable Continue After wait registered on the child thread as
   * soon as its initial turn starts (e.g. resume after the parent's PR merges).
   */
  continueAfter?: InitialThreadContinueAfter;
};

export type SendMessageToThreadToolArgs = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /**
   * Owning remote instance when known from create_instance_thread,
   * search_federation_threads, or a cross-instance thread link. Omit for
   * local threads and legacy callers; PwrAgent falls back to durable lookup.
   */
  instanceId?: FederationInstanceId;
  /**
   * Defaults to true. Set false to restrict resolution to the local instance.
   */
  includeRemote?: boolean;
  /** Replace only this sender’s pending message; never enqueue on a miss. */
  replaceQueueEntryId?: string;
  /** Default delivery prefers steering and shares a delivery with other waiting agent messages. */
  delivery?: "new_turn";
  attachments?: ThreadFileSource[];
  prompt: string;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  executionMode?: ThreadExecutionMode;
  approvalPolicy?: string;
  sandbox?: string;
};

export type ThreadTurnControlToolTargetArgs = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /**
   * Owning remote instance when known. Omit for local threads and legacy
   * links; PwrAgent falls back to durable ownership and peer discovery.
   */
  instanceId?: FederationInstanceId;
  /** Defaults to true. Set false to restrict resolution to this instance. */
  includeRemote?: boolean;
  /**
   * Stable caller-generated idempotency key. Retry the same action with the
   * same value; never reuse it for different arguments.
   */
  requestId: string;
  /**
   * Optional compare-and-act guard. When supplied, PwrAgent refuses to act if
   * the owning instance reports a different active turn.
   */
  expectedTurnId?: string;
};

export type StopThreadToolArgs = ThreadTurnControlToolTargetArgs;

export type SteerThreadToolArgs = ThreadTurnControlToolTargetArgs & {
  attachments?: ThreadFileSource[];
  prompt: string;
};

export const START_REVIEW_RUN_MODES = [
  "codex-sub-agent",
  "pwragent-sub-agent",
  "claude-code-review",
] as const satisfies readonly ReviewRunMode[];

export const START_REVIEW_AFTER_ACTIONS = [
  "auto-fix",
  "wait",
] as const satisfies readonly ReviewAfterAction[];

export type StartReviewRequestAgentToolFieldPolicy =
  | "tool_arg"
  | "context_owned"
  | "server_fixed";

/**
 * Exhaustive classification of every field on `StartReviewRequest` across the
 * `start_review` agent-tool boundary. Adding a field to `StartReviewRequest`
 * fails typecheck until it is explicitly exposed as a `tool_arg` or kept
 * `context_owned` / `server_fixed`.
 */
export const START_REVIEW_REQUEST_AGENT_TOOL_POLICY = {
  backend: "context_owned",
  threadId: "context_owned",
  federationTarget: "context_owned",
  messagingSource: "context_owned",
  delivery: "server_fixed",
  target: "tool_arg",
  runMode: "tool_arg",
  afterReview: "tool_arg",
  cwd: "tool_arg",
  reviewBackend: "tool_arg",
  model: "tool_arg",
  reasoningEffort: "tool_arg",
  serviceTier: "tool_arg",
  fastMode: "tool_arg",
  // Only the operator selects Daybreak; an agent's review inherits the thread's.
  cyberAccessProgram: "context_owned",
} as const satisfies Record<keyof StartReviewRequest, StartReviewRequestAgentToolFieldPolicy>;

type ReviewRequestArgKey = {
  [K in keyof typeof START_REVIEW_REQUEST_AGENT_TOOL_POLICY]:
    (typeof START_REVIEW_REQUEST_AGENT_TOOL_POLICY)[K] extends "tool_arg" ? K : never;
}[keyof typeof START_REVIEW_REQUEST_AGENT_TOOL_POLICY];

// Continuation belongs to the calling thread, never to the reviewer.
export type StartReviewToolArgKey = ReviewRequestArgKey | "continuation";

export const START_REVIEW_TOOL_ARG_KEYS = (
  Object.entries(START_REVIEW_REQUEST_AGENT_TOOL_POLICY) as Array<
    [keyof StartReviewRequest, StartReviewRequestAgentToolFieldPolicy]
  >
)
  .filter(([, policy]) => policy === "tool_arg")
  .map<StartReviewToolArgKey>(([key]) => key as ReviewRequestArgKey)
  .concat("continuation") as readonly StartReviewToolArgKey[];

/**
 * Exhaustive classification of every `AppServerReviewTarget["type"]` variant
 * supported by `start_review`.
 */
export const START_REVIEW_TARGET_AGENT_TOOL_POLICY = {
  uncommittedChanges: "supported",
  baseBranch: "supported",
  pullRequest: "supported",
  pullRequests: "supported",
  commit: "supported",
  custom: "supported",
  branch: "supported",
  path: "supported",
} as const satisfies Record<AppServerReviewTarget["type"], "supported">;

export const START_REVIEW_TARGET_TYPES = Object.keys(
  START_REVIEW_TARGET_AGENT_TOOL_POLICY,
) as readonly AppServerReviewTarget["type"][];

export type StartReviewToolArgs = Pick<StartReviewRequest, ReviewRequestArgKey> & { continuation?: string };

export type MoveThreadWorkspaceToolArgs = {
  /**
   * Optional backend override. Omitted defaults to the invoking thread backend.
   * A same-thread move must use the invoking thread backend.
   */
  backend?: AppServerBackendKind;
  direction?: ThreadWorkspaceHandoffDirection;
  /** Existing checkout/worktree root for direction="to-project". */
  targetPath?: string;
  strategy?: ThreadWorkspaceHandoffStrategy;
  /** Repository/local checkout path that owns the worktree relationship. */
  repositoryPath?: string;
  /** Current workspace path before handoff. */
  sourcePath?: string;
  sourceBranch?: string;
  leaveLocalBranch?: string;
  newBranchName?: string;
  /** Start the new worktree at this ref and leave the source untouched. */
  baseRef?: string;
};

export type RegisterThreadWorktreeToolArgs = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  worktreePath: string;
  /** Omit to register; inspect reads the receipt, unregister revokes it. */
  action?: "register" | "unregister" | "inspect";
};

export type RegisterThreadWorktreeResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  worktreePath: string;
  registered: boolean;
  valid?: boolean;
  registration?: ThreadWorktreeRegistration;
  message: string;
};

export type AttachThreadDirectoryWorkspaceMode = "local" | "new_worktree";
export const ATTACH_THREAD_DIRECTORY_WORKSPACE_MODES = [
  "local",
  "new_worktree",
] as const;

export type AttachThreadDirectoryWorktreeBranchMode = "attached" | "detached";
export const ATTACH_THREAD_DIRECTORY_WORKTREE_BRANCH_MODES = [
  "attached",
  "detached",
] as const;

export type AttachThreadDirectoryToolArgs = {
  /**
   * Optional backend override. Omitted defaults to the invoking thread backend.
   * The first implementation supports current-thread attachment only.
   */
  backend?: AppServerBackendKind;
  /**
   * Repository/local checkout path to attach, or to use as the parent repo for a
   * new worktree. In Default Access, untrusted paths require operator
   * confirmation before they grant agent read/write/delete scope.
   */
  path: string;
  /**
   * `local` attaches the repository directory itself. `new_worktree` asks
   * PwrAgent to allocate a managed worktree for that repository and attach it
   * after the source repo path is trusted.
   */
  workspaceMode?: AttachThreadDirectoryWorkspaceMode;
  /**
   * Existing base branch/ref used when workspaceMode is "new_worktree".
   * This is not the new feature branch name.
   */
  branchName?: string;
  /**
   * Whether the allocated worktree should be checked out on an attached branch
   * or as a detached HEAD. Defaults to detached.
   */
  worktreeBranchMode?: AttachThreadDirectoryWorktreeBranchMode;
};

export type DetachThreadDirectoryToolArgs = {
  /**
   * Optional backend override. Omitted defaults to the invoking thread backend.
   * The first implementation supports current-thread detachment only.
   */
  backend?: AppServerBackendKind;
  /** Preferred exact linked-directory identifier to detach. */
  directoryId?: string;
  /** Repository/local checkout path to detach. */
  path?: string;
  /** Managed worktree path to detach. */
  worktreePath?: string;
};

export type AttachThreadDirectoryResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  directory: LinkedDirectorySummary;
  workspaceMode: AttachThreadDirectoryWorkspaceMode;
  branch?: string;
  message: string;
};

export type DetachThreadDirectoryResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  detachedDirectory: LinkedDirectorySummary;
  directories: LinkedDirectorySummary[];
  message: string;
};

export type MoveThreadWorkspaceStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed";

export type MoveThreadWorkspacePhase =
  | "waiting_for_turn_boundary"
  | "preparing_workspace"
  | "updating_metadata"
  | "starting_continuation"
  | "completed"
  | "failed";

export type MoveThreadWorkspaceResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  workspaceMoveId: string;
  status: MoveThreadWorkspaceStatus;
  phase: MoveThreadWorkspacePhase;
  direction: ThreadWorkspaceHandoffDirection;
  strategy?: ThreadWorkspaceHandoffStrategy;
  repositoryPath?: string;
  sourcePath?: string;
  sourceBranch?: string;
  leaveLocalBranch?: string;
  newBranchName?: string;
  baseRef?: string;
  targetPath?: string;
  branch?: string;
  linkedDirectory?: LinkedDirectorySummary;
  warnings?: string[];
  continuationTurnId?: string;
  createdAt: number;
  updatedAt: number;
  message: string;
  error?: string;
};

export type ThreadHandoffOriginWorkspace = {
  mode: HandoffTaskWorkspaceMode;
  cwd?: string;
  branch?: string;
  linkedDirectory?: LinkedDirectorySummary;
  git:
    | { kind: "none"; worktreeCreationAvailable: false; unavailableReason: string }
    | {
        kind: "non_git";
        worktreeCreationAvailable: false;
        unavailableReason: string;
      }
    | {
        kind: "unavailable";
        worktreeCreationAvailable: false;
        unavailableReason: string;
      }
    | {
        kind: "git_local" | "git_worktree";
        repositoryState?: "unborn" | "bare" | "git_directory";
        worktreeCreationAvailable: boolean;
        unavailableReason?: string;
      };
};

export type ThreadHandoffOrigin = {
  sourceBackend: AppServerBackendKind;
  sourceThreadId: ThreadIdentifier;
  sourceTurnId?: string;
  sourceTitle?: string;
  taskTitle?: string;
  seedMode: HandoffTaskSeedMode;
  groupingMode: HandoffTaskGroupingMode;
  createdAt: number;
  workspace: ThreadHandoffOriginWorkspace;
};

export type HandoffTaskInheritedSettings = {
  backend: AppServerBackendKind;
  executionMode?: ThreadExecutionMode;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  approvalPolicy?: string;
  sandbox?: string;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
};

export type HandoffTaskMessagingAttachment =
  | {
      requested: false;
      outcome: "not_requested";
    }
  | {
      requested: true;
      outcome: "attached" | "created_and_attached";
      channel: MessagingChannelKind;
      conversation: {
        id: string;
        kind: MessagingConversationKind;
        title?: string;
      };
      createdConversation?: {
        id: string;
        kind: MessagingConversationKind;
        title?: string;
      };
    }
  | {
      requested: true;
      outcome: "not_available" | "forbidden" | "unsupported" | "failed";
      reason: string;
    };

export type HandoffTaskContinueAfterResult =
  | {
      status: "registered";
      dependencyId: string;
      dependencyStatus: ThreadDependency["status"];
      projectNotice?: string;
    }
  | {
      status: "failed" | "skipped";
      error: string;
    };

export type HandoffTaskResult = {
  route?: import("../turn-routing").TurnRouteDecision;
  /** Accepted, but failed before dispatch returned. */
  turnError?: import("../turn-error").ThreadTurnError;
  backend: AppServerBackendKind;
  handoffId?: string;
  threadId: ThreadIdentifier;
  turnId?: string;
  title?: string;
  /** Canonical `pwragent://thread/…` URL for the created thread. */
  threadUrl: string;
  /**
   * Ready-made markdown link the model is told to reproduce verbatim when it
   * reports the new thread. Models paraphrase a bare `threadId` into an
   * unclickable uuid; handing them a finished link removes the assembly step.
   */
  threadLink: string;
  seedMode: HandoffTaskSeedMode;
  groupingMode: HandoffTaskGroupingMode;
  groupedUnderThreadId?: ThreadIdentifier;
  inheritedSettings: HandoffTaskInheritedSettings;
  origin: ThreadHandoffOrigin;
  workspace: ThreadHandoffOriginWorkspace;
  messagingAttachment: HandoffTaskMessagingAttachment;
  /** The child's environment and its setup result. */
  environment?: CreatedThreadEnvironmentReport;
  codexEnvironmentStartupFailure?: CodexEnvironmentStartupFailure;
  autoPinFailure?: ThreadAutoPinFailure;
  turnStartFailure?: {
    message: string;
    phase: "turn";
  };
  /** Result of registering `args.continueAfter` on the created child thread. */
  continueAfter?: HandoffTaskContinueAfterResult;
};

export type SendMessageToThreadResult = QueueReceipt & {
  /** Accepted, but failed before dispatch returned. */
  turnError?: import("../turn-error").ThreadTurnError;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Owning remote instance when the target is federated. */
  instanceId?: FederationInstanceId;
  turnId: string;
  /** A queued receipt uses the queue entry ID as the legacy turnId until dispatch. */
  disposition?: "started" | "queued";
  queueStatus?: "queued";
  /** Advice for consolidating subsequent updates while this message waits. */
  guidance?: string;
  promptPreview: string;
  /** Canonical `pwragent://thread/…` URL for the messaged thread. */
  threadUrl: string;
  /** Ready-made markdown link; see `HandoffTaskResult.threadLink`. */
  threadLink: string;
  /** Provider-normalized id of the accepted user message, when sent now. */
  messageId?: string;
  /** Deep link that opens the target thread at the accepted message. */
  messageUrl?: string;
  /** Ready-made markdown form of `messageUrl`. */
  messageLink?: string;
  settings: {
    executionMode?: ThreadExecutionMode;
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    fastMode?: boolean;
    approvalPolicy?: string;
    sandbox?: string;
  };
};

export type StopThreadResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Owning remote instance when the target is federated. */
  instanceId?: FederationInstanceId;
  requestId: string;
  turnId: string;
  disposition: "interrupted";
  interruptedAt: number;
  /** True when this response replays an already accepted requestId. */
  idempotentReplay?: boolean;
};

export type SteerThreadResult = QueueReceipt & {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Owning remote instance when the target is federated. */
  instanceId?: FederationInstanceId;
  requestId: string;
  turnId: string;
  /**
   * `steered` means the prompt reached the active turn. If that turn ended or
   * changed before admission, PwrAgent preserves the prompt as a follow-up
   * instead of losing it: `started` begins that turn immediately and `queued`
   * waits behind the target's current turn.
   */
  disposition: "steered" | "started" | "queued";
  /** Why inline steering fell back to follow-up delivery. */
  fallbackReason?: "no_active_turn" | "stale_target";
  /** The follow-up failed before its start acknowledgement arrived. */
  turnError?: import("../turn-error").ThreadTurnError;
  queueStatus?: "queued";
  guidance?: string;
  promptPreview: string;
  /** Links to the receiving thread, including while queued. */
  threadUrl?: string;
  threadLink?: string;
  messageId?: string;
  messageUrl?: string;
  messageLink?: string;
  /** True when this response replays an already accepted requestId. */
  idempotentReplay?: boolean;
};

export type StartReviewToolResult = {
  continuation?: string;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  pendingReviewId: string;
  status: "scheduled";
  target: AppServerReviewTarget;
  runMode?: ReviewRunMode;
  afterReview?: ReviewAfterAction;
  reviewBackend?: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  cwd?: string;
  invokingTurnId: string;
  createdAt: number;
  message: string;
};

export type PwrAgentThreadOrchestrationToolArgsByOperation = {
  attach_thread_directory: AttachThreadDirectoryToolArgs;
  detach_thread_directory: DetachThreadDirectoryToolArgs;
  handoff_task: HandoffTaskToolArgs;
  move_thread_workspace: MoveThreadWorkspaceToolArgs;
  register_thread_worktree: RegisterThreadWorktreeToolArgs;
  send_message_to_thread: SendMessageToThreadToolArgs;
  steer_thread: SteerThreadToolArgs;
  stop_thread: StopThreadToolArgs;
  start_review: StartReviewToolArgs;
};

export type PwrAgentThreadOrchestrationToolArgs<
  TOperation extends PwrAgentThreadOrchestrationOperationName =
    PwrAgentThreadOrchestrationOperationName,
> = PwrAgentThreadOrchestrationToolArgsByOperation[TOperation];

export type PwrAgentThreadOrchestrationRequest<
  TOperation extends PwrAgentThreadOrchestrationOperationName =
    PwrAgentThreadOrchestrationOperationName,
> = {
  [TOperationKey in TOperation]: {
    operation: TOperationKey;
    context: PwrAgentThreadOrchestrationContext;
    args: PwrAgentThreadOrchestrationToolArgs<TOperationKey>;
  };
}[TOperation];

export type ThreadOrchestrationTodoRedirect = {
  id: string;
  title: string;
  actionType: "start_thread" | "send_message" | "start_review";
};

export type HandoffTaskRedirectedToTodoResult = {
  redirectedToTodo: true;
  disposition: "redirected_to_todo";
  backend: AppServerBackendKind;
  reason: string;
  message: string;
  todo: ThreadOrchestrationTodoRedirect;
};

export type SendMessageToThreadRedirectedToTodoResult = {
  redirectedToTodo: true;
  disposition: "redirected_to_todo";
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  instanceId?: FederationInstanceId;
  reason: string;
  message: string;
  todo: ThreadOrchestrationTodoRedirect;
};

export type SteerThreadRedirectedToTodoResult = {
  redirectedToTodo: true;
  disposition: "redirected_to_todo";
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  instanceId?: FederationInstanceId;
  requestId: string;
  reason: string;
  message: string;
  todo: ThreadOrchestrationTodoRedirect;
  idempotentReplay?: boolean;
};

export type StartReviewRedirectedToTodoResult = {
  redirectedToTodo: true;
  disposition: "redirected_to_todo";
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  reviewBackend: AppServerBackendKind;
  reason: string;
  message: string;
  todo: ThreadOrchestrationTodoRedirect;
};

export type PwrAgentThreadOrchestrationResponse =
  | {
      ok: true;
      data:
        | AttachThreadDirectoryResult
        | DetachThreadDirectoryResult
        | HandoffTaskResult
        | { assigned: true; backend: AppServerBackendKind; threadId: string; turnId: string; route?: import("../turn-routing").TurnRouteDecision }
        | HandoffTaskRedirectedToTodoResult
        | MoveThreadWorkspaceResult
        | RegisterThreadWorktreeResult
        | SendMessageToThreadResult
        | SendMessageToThreadRedirectedToTodoResult
        | SteerThreadResult
        | SteerThreadRedirectedToTodoResult
        | StopThreadResult
        | StartReviewToolResult
        | StartReviewRedirectedToTodoResult;
    }
  | {
      ok: false;
      error: {
        code: PwrAgentThreadOrchestrationErrorCode;
        message: string;
        data?: unknown;
      };
    };
