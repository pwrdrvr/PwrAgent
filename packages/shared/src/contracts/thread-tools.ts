import type {
  AppServerBackendKind,
  AppServerThreadActivityStatus,
  AppServerThreadMessage,
  AppServerThreadReplayPagination,
  AppServerThreadTurnMetadata,
  ThreadGitWorkingState,
  AppServerThreadStatus,
  AppServerTranscriptPhase,
  ThreadExecutionMode,
  ThreadIdentifier,
  ThreadTokenMiserSavings,
  ThreadWorkspaceHandoffDirection,
  ThreadWorkspaceHandoffStrategy,
  WorktreeLockedKept,
} from "./normalized-app-server";
import type { ThreadPricingSummary } from "../token-usage-pricing";
import type {
  FederatedSearchInstanceSummary,
  FederatedSearchPeerFailure,
  FederationInstanceId,
} from "./federation";
import type { LinkedDirectorySummary } from "./normalized-app-server";
import type {
  MessagingThreadBindingSummary,
  PrSummary,
  RefreshThreadPullRequestsResponse,
  ThreadAgentMetadata,
  ThreadPrAutoDispatchPending,
} from "./navigation";
import type {
  HandoffTaskGroupingMode,
  HandoffTaskSeedMode,
  HandoffTaskWorkspaceMode,
  MoveThreadWorkspacePhase,
  MoveThreadWorkspaceStatus,
  ThreadHandoffOrigin,
  ThreadHandoffOriginWorkspace,
} from "./thread-orchestration-tools";
import type {
  ThreadSearchContentMode,
  ThreadSearchConfidenceBand,
  ThreadSearchMatchReason,
  ThreadSearchScopeName,
  ThreadSearchSemanticMode,
  ThreadSearchSnippet,
  ThreadSearchUnavailableScope,
} from "./thread-search";

/** @deprecated Use PWRAGENT_TOOL_NAMESPACE for advertised dynamic tools. */
export const PWRAGENT_THREAD_TOOL_NAMESPACE = "pwragent_threads";

export const PWRAGENT_THREAD_INSPECTION_OPERATION_NAMES = [
  "search_threads",
  "read_thread",
  "export_thread_message",
  "list_pending_thread_messages",
  "handle_pending_thread_messages",
  "get_thread_status",
  "attach_thread_pull_request",
  "detach_thread_pull_request",
  "check_thread_pull_request_status",
  "watch_thread_pull_request",
  "rename_current_thread",
  "manage_thread_reactions",
  "manage_thread_dependencies",
  "schedule_follow_up",
  "notify_operator",
  "agent_memory",
  "mutate_thread",
  "mutate_threads",
  "mark_project_read",
  "scan_thread_maintenance",
  "apply_thread_maintenance",
  "open_thread_maintenance",
] as const;

export type PwrAgentThreadInspectionOperationName =
  (typeof PWRAGENT_THREAD_INSPECTION_OPERATION_NAMES)[number];

export const DEFAULT_THREAD_INSPECTION_SEARCH_LIMIT = 10;
export const DEFAULT_THREAD_INSPECTION_RECENT_LIMIT = 100;
export const MAX_THREAD_INSPECTION_SEARCH_LIMIT = 100;
export const MAX_BULK_THREAD_MUTATION_TARGETS = 100;
export const MAX_THREAD_READ_EVALUATION_PRICING_SUMMARIES = 16;

export const PWRAGENT_THREAD_INSPECTION_ERROR_CODES = [
  "invalid_arguments",
  "not_found",
  "peer_unavailable",
  "forbidden",
  "unsupported_operation",
  "project_paused",
  "internal_error",
] as const;

export type PwrAgentThreadInspectionErrorCode =
  (typeof PWRAGENT_THREAD_INSPECTION_ERROR_CODES)[number];

export type PwrAgentThreadInspectionContext = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  now?: number;
  /**
   * Trusted invoking turn, used when owner resolution reaches a peer. Its
   * live access mode also outranks the thread's stored one.
   */
  turnId?: string;
  /** Trusted tool call id, used to anchor an operator confirmation card. */
  callId?: string;
};

export type SearchThreadsToolArgs = {
  query?: string;
  backend?: AppServerBackendKind | "all";
  /** Restrict the search to one connected Federation instance. */
  instanceId?: FederationInstanceId;
  /** Defaults to true. Set false to search only the local instance. */
  includeRemote?: boolean;
  includeArchived?: boolean;
  agentOnly?: boolean;
  projectKeys?: string[];
  directoryPaths?: string[];
  models?: string[];
  updatedAfter?: number;
  updatedBefore?: number;
  contentMode?: ThreadSearchContentMode;
  semanticMode?: ThreadSearchSemanticMode;
  limit?: number;
};

export type PendingThreadMessage = import("./agent").QueueReceipt & {
  queueEntryId: string;
  position: number;
  createdAt: number;
  delivery: "steer" | "new_turn";
  sender: NonNullable<import("./normalized-app-server").AppServerThreadMessageOrigin["sourceThread"]>;
  text: string;
  textOffset: number;
  nextTextOffset?: number;
  attachments: Array<{ type: string; name?: string; sizeBytes?: number; sha256?: string }>;
  attachmentCount: number;
  blockedBy?: string;
};

export type GetThreadStatusToolArgs = {
  /**
   * Defaults to the invoking PwrAgent thread's backend when omitted.
   */
  backend?: AppServerBackendKind;
  /**
   * Defaults to the invoking PwrAgent thread id when omitted.
   */
  threadId?: ThreadIdentifier;
  /**
   * Federation instance that owns the thread. When omitted, PwrAgent first
   * checks the local instance, then resolves a remembered or connected peer.
   */
  instanceId?: FederationInstanceId;
  /**
   * Defaults to true. Set false to restrict resolution to the local instance.
   */
  includeRemote?: boolean;
};

export type ExportThreadMessageToolArgs = Pick<
  ReadThreadToolArgs, "backend" | "threadId" | "instanceId" | "before" | "limit"
> & {
  messageId: string;
  /** Verify the full UTF-8 text before export. Required for page-relative IDs. */
  messageSha256?: string;
  /** Relative to the invoking thread's workspace, never the source's. */
  path: string;
};

export type ReadThreadToolArgs = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /**
   * Federation instance that owns the thread. When omitted, PwrAgent first
   * checks the local instance, then resolves a remembered or connected peer.
   */
  instanceId?: FederationInstanceId;
  /**
   * Defaults to true. Set false to restrict resolution to the local instance.
   */
  includeRemote?: boolean;
  /**
   * Provider pagination cursor returned by a previous read_thread response.
   */
  before?: string;
  /** Return exact message prefixes and continuation offsets instead of compact summaries. Implicit with itemId. */
  verbatim?: boolean;
  /** Message ID on this history page. Return just its text page, preferring messages over entries. */
  itemId?: string;
  /** UTF-16 offset into the original message. Requires itemId and defaults to zero. */
  textOffset?: number;
  /** Opaque snapshot returned with a truncated message. Requires the same caller, source and itemId. */
  textCursor?: string;
  /**
   * Maximum transcript entries to return. The newest entries of the page are
   * kept. Implementations clamp this to a bounded product limit.
   */
  limit?: number;
  /**
   * Include normalized transcript messages in the response. Defaults to true.
   */
  includeMessages?: boolean;
  /**
   * Include normalized timeline entries in the response. Defaults to true.
   */
  includeEntries?: boolean;
  /**
   * Include current thread status when the backend can provide it.
   * Defaults to true.
   */
  includeStatus?: boolean;
  /**
   * Include the owning instance's effective Token Miser state and bounded
   * aggregate pricing and Token Miser evidence. Defaults to false.
   */
  includeEvaluation?: boolean;
  /**
   * Maximum characters retained in each text-like transcript field.
   * Implementations clamp this to a bounded product limit.
   */
  maxCharsPerEntry?: number;
};

export type MarkProjectReadToolArgs = {
  /** Exact directory key from list_instance_projects; directory:<absolute path> for a checkout. */
  projectKey: string;
  /** Omit for this instance. No implicit cross-instance project matching. */
  instanceId?: FederationInstanceId;
};

export type MarkProjectReadResult = {
  projectKey: string;
  instanceId: FederationInstanceId;
  isLocal: boolean;
  changedCount: number;
};

export type ScanThreadMaintenanceToolArgs = {
  /** Limit the scan to one project: its main checkout path. */
  projectKey?: string;
  rules?: Partial<import("../thread-maintenance").ThreadMaintenanceRules>;
  /** Read a scan an earlier call started, waiting while it runs. Pass alone. */
  scanId?: string;
};

export type ApplyThreadMaintenanceToolArgs = {
  scanId: string;
  archive?: import("../thread-maintenance").ThreadMaintenanceApplyRequest["archive"];
  removeCheckouts?: import("../thread-maintenance").ThreadMaintenanceApplyRequest["removeCheckouts"];
  trashCheckouts?: import("../thread-maintenance").ThreadMaintenanceApplyRequest["trashCheckouts"];
  removeBuildOutputs?: import("../thread-maintenance").ThreadMaintenanceApplyRequest["removeBuildOutputs"];
  removeEmptyFolders?: boolean;
  /** Idle checkouts to hibernate, from the scan's hibernate list. */
  hibernate?: import("../thread-maintenance").ThreadMaintenanceApplyRequest["hibernate"];
  /** Return what would run without asking the operator or changing anything. */
  dryRun?: boolean;
};

export type OpenThreadMaintenanceToolArgs = {
  projectKey?: string;
};

/** A bounded, agent-sized view of one maintenance scan. */
export type ThreadMaintenanceScanToolResult = {
  scanId: string;
  finishedAt: number;
  rules: import("../thread-maintenance").ThreadMaintenanceRules;
  projectKey?: string;
  threads: {
    checked: number;
    idleCount: number;
    kept: Record<string, number>;
    skipped?: string;
    projects: Array<{
      key: string;
      label: string;
      idleCount: number;
      kept: Record<string, number>;
      idle: Array<{
        backend: string;
        threadId: ThreadIdentifier;
        title: string;
        lastActivityAt: number;
        workspace: import("../thread-maintenance").ThreadMaintenanceWorkspace["kind"];
        changedFiles?: number;
        changedBytes?: number;
        worktreePath?: string;
        subThreads: number;
        space?: import("../thread-maintenance").ThreadMaintenanceSpace;
      }>;
    }>;
    /** True when idle rows were cut to fit. idleCount stays exact. */
    truncated: boolean;
  };
  checkouts: {
    /** Largest reviewed Cargo profiles, capped independently of checkout rows. */
    buildOutputs?: import("../thread-maintenance").ThreadMaintenanceBuildOutput[];
    /** Complete count and allocation, including rows omitted by the cap. */
    buildOutputCount?: number;
    buildOutputSpace?: import("../thread-maintenance").ThreadMaintenanceSpace;
    removable: Array<{ backend: string; threadId: ThreadIdentifier; worktreePath: string; workspace?: string; space?: import("../thread-maintenance").ThreadMaintenanceSpace }>;
    repositoryGone: Array<{ worktreePath: string; missingRepositoryPath?: string; space?: import("../thread-maintenance").ThreadMaintenanceSpace }>;
    /** PwrAgent checkouts no thread refers to. Review them in the dialog. */
    unreferenced: Array<{ worktreePath: string; workspace: string; space?: import("../thread-maintenance").ThreadMaintenanceSpace }>;
    coverage?: import("../thread-maintenance").ThreadMaintenanceCoverage;
    kept: Record<string, number>;
    emptyFolders: number;
    skipped?: string;
    truncated: boolean;
  };
  /** Idle checkouts that can hibernate. Absent from owners without the step. */
  hibernate?: {
    idleDays: number;
    maxSnapshotMb: number;
    checked: number;
    items: Array<{
      backend: string;
      threadId: ThreadIdentifier;
      title: string;
      worktreePath: string;
      lastActivityAt: number;
      changedFiles: number;
      changedBytes: number;
      space?: import("../thread-maintenance").ThreadMaintenanceSpace;
      /** The archive list offers this thread too. Pick one, not both. */
      offeredForArchive?: boolean;
    }>;
    /** Active within idleDays; not idle yet. */
    notIdleYet?: number;
    /** Already hibernated, from owners that reported it; current owners omit it. */
    alreadyHibernated?: number;
    coverage?: import("../thread-maintenance").ThreadMaintenanceCoverage;
    kept: Record<string, number>;
    skipped?: string;
    truncated: boolean;
  };
  expired: { enabled: boolean; retentionDays: number };
  failureCount: number;
  failures: import("../thread-maintenance").ThreadMaintenanceFailure[];
  /** The latest run, when one exists. */
  run?: ThreadMaintenanceRunToolResult;
  guidance: string;
};

/** A scan still running when the call's wait ended. It keeps running. */
export type ThreadMaintenanceScanPendingToolResult = {
  scanId: string;
  running: true;
  startedAt: number;
  projectKey?: string;
  run?: ThreadMaintenanceRunToolResult;
  guidance: string;
};

export type ThreadMaintenanceRunToolResult = {
  runId: string;
  scanId: string;
  running: boolean;
  startedAt: number;
  finishedAt?: number;
  steps: import("../thread-maintenance").ThreadMaintenanceStepResult[];
  problems: import("../thread-maintenance").ThreadMaintenanceProblem[];
  guidance?: string;
};

export type ThreadMaintenancePlanToolResult = {
  scanId: string;
  archive: number;
  removeCheckouts: number;
  trashCheckouts: number;
  removeBuildOutputs?: number;
  removeEmptyFolders: boolean;
  hibernate: number;
  snapshotApprovals: Array<{ threadId: ThreadIdentifier; title: string; bytes: number }>;
};

export type MutateThreadToolArgs = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /**
   * Federation instance that owns the thread. When omitted, PwrAgent first
   * checks the local instance, then resolves a remembered or connected peer.
   */
  instanceId?: FederationInstanceId;
  /** Defaults to true. Set false to restrict resolution to the local instance. */
  includeRemote?: boolean;
  /**
   * Renames the PwrAgent thread itself. This does not rename any attached
   * Telegram topic, Discord thread, or other messaging surface.
   */
  title?: string;
  model?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  executionMode?: ThreadExecutionMode;
  /**
   * Moves the thread to another project: the absolute path of a Git checkout
   * or worktree root on the instance that owns the thread. The thread is
   * relinked to it; no files are copied.
   */
  projectPath?: string;
  /**
   * `true` archives the thread, removing the worktrees PwrAgent created for
   * it. `false` restores an archived one, the way Settings → Archived
   * Threads does. Never beside another change: an archived thread has no
   * settings left to change, and a restore is worth confirming on its own.
   */
  archive?: boolean;
  /**
   * Only valid with `archive: true`. When false (the default), the thread is
   * marked archived immediately and worktree removal runs asynchronously in the
   * bounded background cleanup queue. Set true to wait for worktree removal to
   * finish before returning.
   */
  waitForCleanup?: boolean;
  /** Pins or unpins the thread on the instance that owns it. */
  pinned?: boolean;
  /**
   * `false` marks the thread read. `true` marks it unread again, which moves
   * its seen watermark behind its last update, so a thread with no update
   * time cannot be marked unread.
   */
  unread?: boolean;
  /**
   * `true` locks the thread: every new, queued or steered turn on it is
   * refused, from the operator, automations, messaging, peers and agent
   * tools, until it is unlocked. A running turn is not interrupted. `false`
   * unlocks it and drops the note. Use it to park a thread whose worktree has
   * been handed to another agent.
   */
  locked?: boolean;
  /**
   * Why the thread is locked, shown to the operator on the thread. Locks the
   * thread when `locked` is omitted, and replaces the note of a thread that
   * is already locked. Cannot be combined with `locked: false`.
   */
  lockNote?: string;
  /**
   * `true` settles the thread (moves it out of active lenses and active Factory
   * PR thread lists, e.g. when superseded by a replacement thread). `false`
   * unsettles it. Refused while the thread has a running turn.
   */
  settled?: boolean;
  /**
   * Makes the thread a sub-thread of this thread, which must be another
   * thread on the same instance. The link only groups the two in the
   * sidebar: the child does not see the parent's transcript. A pinned
   * thread loses its pin, and its own sub-threads move with it.
   */
  parentThreadId?: ThreadIdentifier;
  /** Provider of `parentThreadId`. Defaults to this thread's `backend`. */
  parentBackend?: AppServerBackendKind;
  /**
   * `true` makes a sub-thread top-level again. Cannot be combined with
   * `parentThreadId`.
   */
  detachFromParent?: boolean;
  /**
   * Validate and report the requested mutations without applying them.
   */
  dryRun?: boolean;
};

export type BulkThreadMutationTarget = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /**
   * Federation instance that owns the thread. When omitted, PwrAgent first
   * checks the local instance, then resolves a remembered or connected peer
   * unless `includeRemote` is false.
   */
  instanceId?: FederationInstanceId;
};

export type MutateThreadsToolArgs = {
  /**
   * Threads to mutate in one call (1 to 100 targets). Duplicates after the
   * first occurrence are reported as `skipped` (`duplicate_target`).
   */
  targets: BulkThreadMutationTarget[];
  /** Defaults to true. Set false to restrict resolution to the local instance. */
  includeRemote?: boolean;
  /**
   * `true` archives each thread, running slow worktree cleanup asynchronously
   * by default (`waitForCleanup: false`). `false` restores each archived
   * thread. Cannot be combined with other mutation fields.
   */
  archive?: boolean;
  /**
   * Only valid with `archive: true`. Defaults to false (mark archived
   * immediately and run worktree teardown asynchronously in the bounded
   * background cleanup queue). Set true to wait for cleanup to complete.
   */
  waitForCleanup?: boolean;
  /** `true` settles each idle thread; `false` unsettles it. */
  settled?: boolean;
  /** `false` marks each thread read; `true` marks it unread. */
  unread?: boolean;
  /** `true` pins each thread; `false` unpins it. */
  pinned?: boolean;
  /** `true` locks each thread; `false` unlocks it. */
  locked?: boolean;
  /**
   * Why each thread is locked. Locks when `locked` is omitted; cannot be
   * combined with `locked: false`.
   */
  lockNote?: string;
  /** Validate and report per-target outcomes without applying changes. */
  dryRun?: boolean;
};

/** Versioned owner-side parent mutation. Existing signed requests stay frozen. */
export type MutateThreadParentV1Request = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  parentThreadId?: ThreadIdentifier;
  parentBackend?: AppServerBackendKind;
  detachFromParent?: boolean;
  dryRun: boolean;
};

export type RenameCurrentThreadToolArgs = {
  /** Rename only the invoking PwrAgent thread, using its trusted identity. */
  title: string;
};

export type ThreadReactionToolAction = "get" | "add" | "remove" | "set" | "clear";

export type ManageThreadReactionsToolArgs = {
  /**
   * `get` reads current reactions, `add` appends reactions, `remove` removes
   * listed reactions, `set` replaces the thread's full reaction list, and
   * `clear` removes all reactions.
   */
  action: ThreadReactionToolAction;
  /**
   * Defaults to the invoking PwrAgent thread's backend when omitted.
   */
  backend?: AppServerBackendKind;
  /**
   * Defaults to the invoking PwrAgent thread id when omitted.
   */
  threadId?: ThreadIdentifier;
  /**
   * Federation instance that owns the thread. When omitted, PwrAgent first
   * checks the local instance, then resolves a remembered or connected peer.
   */
  instanceId?: FederationInstanceId;
  /**
   * Defaults to true. Set false to restrict resolution to the local instance.
   */
  includeRemote?: boolean;
  /**
   * Single emoji shorthand for `add`, `remove`, or `set`. Cannot be combined
   * with `emojis`.
   */
  emoji?: string;
  /**
   * Ordered list of emoji for `add`, `remove`, or `set` (up to 16 unique
   * emoji). Cannot be combined with `emoji`. For `set`, pass `[]` to clear.
   */
  emojis?: string[];
  /**
   * Validate and report the resulting reactions without applying changes.
   * Ignored for `get`.
   */
  dryRun?: boolean;
};

export type ThreadReactionsResult = {
  action: ThreadReactionToolAction;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  instanceId?: FederationInstanceId;
  instanceLabel?: string;
  /** Current reactions after the operation (or projected reactions on dryRun). */
  reactions: string[];
  /** Reactions before a mutating action (omitted for `get`). */
  previousReactions?: string[];
  /** True when a mutation changed (or would change under dryRun) reactions. */
  changed: boolean;
  /** True when validated without persisting changes. */
  dryRun: boolean;
  added?: string[];
  removed?: string[];
};

export type AttachThreadPullRequestToolArgs = {
  /**
   * Defaults to the invoking PwrAgent thread's backend when omitted.
   */
  backend?: AppServerBackendKind;
  /**
   * Defaults to the invoking PwrAgent thread id when omitted.
   */
  threadId?: ThreadIdentifier;
  /**
   * Full PR/MR URL. Supports GitHub/GHE `/pull/<number>` and GitLab
   * `/merge_requests/<number>` URL shapes.
   */
  url?: string;
  /** Forge host, e.g. github.com, ghe.example.com, gitlab.example.com. */
  provider?: string;
  /** Repo owner or group. For nested GitLab groups, use the slash-separated group path. */
  org?: string;
  repo?: string;
  /**
   * PR/MR number. If provider/org/repo are omitted, the implementation may
   * infer them when the thread has exactly one primary/linked repo.
   */
  number?: number;
  /** Optional title to show until the next provider refresh can hydrate status. */
  title?: string;
};

export type AttachThreadPullRequestResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  pr: PrSummary;
  prs: PrSummary[];
};

export type DetachThreadPullRequestToolArgs = {
  /**
   * Defaults to the invoking PwrAgent thread's backend when omitted.
   */
  backend?: AppServerBackendKind;
  /**
   * Defaults to the invoking PwrAgent thread id when omitted.
   */
  threadId?: ThreadIdentifier;
  /**
   * Full PR/MR URL. Supports GitHub/GHE `/pull/<number>` and GitLab
   * `/merge_requests/<number>` URL shapes.
   */
  url?: string;
  /** Forge host, e.g. github.com, ghe.example.com, gitlab.example.com. */
  provider?: string;
  /** Repo owner or group. For nested GitLab groups, use the slash-separated group path. */
  org?: string;
  repo?: string;
  /**
   * PR/MR number. If provider/org/repo are omitted, the implementation may
   * infer them when the thread has one matching attachment or inferable repo.
   */
  number?: number;
};

export type DetachThreadPullRequestToolResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  pr: PrSummary;
  prs: PrSummary[];
  detachedPrKeys: string[];
};

export type CheckThreadPullRequestStatusToolArgs = {
  /**
   * Defaults to the invoking PwrAgent thread's backend when omitted.
   */
  backend?: AppServerBackendKind;
  /**
   * Defaults to the invoking PwrAgent thread id when omitted.
   */
  threadId?: ThreadIdentifier;
  /** Forge host for this lookup. Defaults to github.com when omitted. */
  provider?: string;
  /** Optional branch override. Defaults to the thread's observed/expected branch or HEAD. */
  branch?: string;
  /**
   * Optional cwd list for provider lookups. Defaults to the thread's linked
   * worktree/local directories, or a neutral cwd when only attached PR URLs
   * need to be refreshed.
   */
  directoryPaths?: string[];
};

export type CheckThreadPullRequestStatusResult =
  RefreshThreadPullRequestsResponse & {
    requestedAt: number;
    branch: string;
    directoryPaths: string[];
    prAutomation: ThreadPullRequestAutomationStatus;
  };

export type ThreadPullRequestAutomationStatus = {
  backgroundPollingEnabled: boolean;
  /** Global Git setting that permits automatic PR repair turns. */
  autoFixAllowed: boolean;
  autoFixEnabled: boolean;
  /** Monitoring ownership for this thread. This does not identify the current turn as an Auto-fix repair turn. */
  autoFixActive: boolean;
  /**
   * Why the thread's Factory policy keeps a new failure from starting a repair,
   * though `autoFixActive` says this thread owns the monitoring. Stack and
   * hands-off blockers are per PR and stay in `guidance`. A federated watch
   * result leaves this out; its `guidance` carries the reason.
   */
  autoFixHold?: string;
  autoFixPending?: ThreadPrAutoDispatchPending;
  watches?: ThreadPullRequestWatchSummary[];
  /**
   * Where each primary attached PR stands on the way to merge: reviewed at
   * its head or not, findings settled, CI green. See
   * docs/pr-review-readiness.md.
   */
  reviewReadiness?: ThreadPullRequestReviewReadiness[];
  /**
   * The thread's project Forge Automation gates, when the thread files
   * under a Directories project. Read-only: an agent proposes a hands-off
   * rule with an add_todo `add_forge_hands_off_rule` card.
   */
  forgeAutomation?: ThreadForgeAutomationGates;
  guidance: string;
};

export type ThreadForgeAutomationGates = {
  project: string;
  /** Destination repository (`owner/name`), with an optional label pattern. */
  handsOff: Array<{ repository: string; label?: string }>;
  /** The thread's primary PRs, each with what the gates make of it. */
  pullRequests: Array<{
    url: string;
    /**
     * Labels as last read. Absent means not read: labels are read only for
     * a repository a label rule names, so a label rule cannot match yet.
     */
    labels?: string[];
    /** The rule that leaves it to its maintainers, and the label that matched. */
    handsOff?: { repository: string; label?: string; matchedLabel?: string };
    /** The operator switched Auto-fix off for this PR in this thread. */
    autoFixOff?: true;
  }>;
};

export type ThreadPullRequestReviewReadiness = {
  prUrl: string;
  prNumber: number;
  /**
   * `needs_review` and `ready_to_merge` are when PwrAgent offers a review or
   * a merge. The rest wait: `findings_open`, `ci_pending`, `ci_failing`,
   * `ci_untested`, `conflicting`, `draft`, `queued`, `no_head`,
   * `stack_parent_open`, `closed`.
   */
  readiness: string;
  headSha?: string;
  /** A review covers this head's change, whatever CI says. */
  reviewed: boolean;
  /** The newest review covering the head, and its unsettled findings. */
  reviewId?: string;
  openFindings?: number;
};

/**
 * `success` and `failure` are CI outcomes at the watched head. `merged` and
 * `closed` are terminal outcomes: they wake the thread when the PR is merged
 * or closed without merge, whatever CI does first.
 */
export type ThreadPullRequestWatchEvent =
  | "success"
  | "failure"
  | "merged"
  | "closed";

/** CI watches end at a head; terminal watches end at merge or close. */
export type ThreadPullRequestWatchKind = "checks" | "terminal";

/**
 * How a merged PR landed. Forges do not report this directly, so PwrAgent
 * infers it from the merge commit and says `unknown` when the evidence is
 * ambiguous. `mergeMethodEvidence` names the evidence either way.
 */
export type PullRequestMergeMethod = "merge" | "squash" | "rebase" | "unknown";

export type PullRequestTerminalDetails = {
  outcome: "merged" | "closed";
  prKey: string;
  prUrl: string;
  prNumber: number;
  prTitle?: string;
  baseBranch?: string;
  headSha?: string;
  mergeMethod?: PullRequestMergeMethod;
  mergeMethodEvidence?: string;
  mergeCommitSha?: string;
  mergedBy?: string;
  /** ISO-8601. */
  mergedAt?: string;
  closedBy?: string;
  /** ISO-8601. */
  closedAt?: string;
  /** Set when the forge lookup failed and only cached status was available. */
  detailsUnavailableReason?: string;
};

/**
 * `watch` (the default) arms watches. `list` returns the thread's waiting
 * watches, and `cancel` stops one of them by `watchId`.
 */
type WatchThreadPullRequestAction = "watch" | "list" | "cancel";

export type WatchThreadPullRequestToolArgs = {
  /** Absent means `watch`, the only action before list and cancel existed. */
  action?: WatchThreadPullRequestAction;
  /** The watch `cancel` stops, from `list` or an earlier `watch` result. */
  watchId?: string;
  /** Defaults to the invoking PwrAgent thread's backend when omitted. */
  backend?: AppServerBackendKind;
  /** Defaults to the invoking PwrAgent thread id when omitted. */
  threadId?: ThreadIdentifier;
  /** Full PR/MR URL. Omit only when the thread has exactly one attached PR or number is provided. */
  url?: string;
  /**
   * PR/MR number in this thread's primary workspace repository. When not yet
   * attached, PwrAgent verifies and attaches the primary-repo PR before arming.
   */
  number?: number;
  /**
   * Events that should wake the thread. Defaults to both success and failure.
   * Add merged and/or closed to also wake when the PR reaches a terminal state.
   */
  notifyOn?: ThreadPullRequestWatchEvent[];
  /**
   * Arm the CI watch for the next result even when a final outcome is already
   * known at this head, for a re-run PwrAgent did not request. The known
   * outcome becomes the watch's baseline and cannot fire it.
   */
  waitForNextResult?: boolean;
};

/**
 * The CI outcome a watch saw when it was armed. It cannot fire the watch: the
 * watch waits for checks to run again, or for a failure on another check.
 */
export type ThreadPullRequestWatchBaseline = {
  outcome: "success" | "failure";
  observedAt: number;
  failedCheckUrl?: string;
  /** Set when PwrAgent requested the re-run that made the outcome stale. */
  rerunRequestedAt?: number;
  runAttempt?: number;
};

export type ThreadPullRequestWatchSummary = {
  watchId: string;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  prKey: string;
  prUrl: string;
  prNumber: number;
  prTitle?: string;
  /** For a terminal watch, the head when it was requested. It does not bind the watch. */
  headSha: string;
  notifyOn: ThreadPullRequestWatchEvent[];
  createdAt: number;
  failureHandledByAutoFix: boolean;
  /** Absent on rows written before terminal watches existed: those are `checks`. */
  kind?: ThreadPullRequestWatchKind;
  baseline?: ThreadPullRequestWatchBaseline;
  /**
   * The CI run attempt this watch waits for, when PwrAgent requested the
   * re-run. Unlike the baseline's copy, it stays while checks run, and a
   * push drops it. Rows written before it existed carry only the baseline's.
   */
  runAttempt?: number;
  /** The re-run's workflow run or GitLab pipeline, beside `runAttempt`. */
  runId?: number;
  /**
   * Who armed the watch: an agent through `watch_thread_pull_request`, or the
   * operator through Watch CI. Absent means an agent: older rows predate it.
   */
  createdBy?: "agent" | "operator";
  /** The head this CI watch was armed at before a push moved it. */
  followedFrom?: string;
  /**
   * The messaging contact whose turn armed the watch. The turn it starts
   * keeps that contact as its source, so its tool calls are checked against
   * the contact's role. Watches merged from different requesters are
   * ambiguous.
   */
  causalMessagingSource?: import("./normalized-app-server").MessagingCausalSourceRef;
  causalMessagingAmbiguous?: boolean;
};

/**
 * Why `watch_thread_pull_request` did or did not arm a watch. `already_armed`
 * means an identical active watch existed and is returned instead.
 */
export type WatchThreadPullRequestReason =
  | "armed"
  | "already_armed"
  | "outcome_already_final"
  | "pr_terminal";

export type WatchThreadPullRequestAutoAttached = {
  prKey: string;
  prUrl: string;
  prNumber: number;
  provider: string;
  org: string;
  repo: string;
};

export type WatchThreadPullRequestResult = {
  /** The CI watch, when success or failure was requested. */
  watch?: ThreadPullRequestWatchSummary;
  /** The merge/close watch, when merged or closed was requested. */
  terminalWatch?: ThreadPullRequestWatchSummary;
  /** Present when PwrAgent found and attached a primary-repo PR on the fly. */
  autoAttached?: WatchThreadPullRequestAutoAttached;
  currentOutcome?: ThreadPullRequestWatchEvent;
  /** Present when the PR is already merged or closed. */
  terminal?: PullRequestTerminalDetails;
  coveredByAutoFix: ThreadPullRequestWatchEvent[];
  prAutomation: ThreadPullRequestAutomationStatus;
  /**
   * True when every requested event has a watch waiting after this call, new
   * or already armed. A CI result that already finished leaves it false even
   * when a merge/close watch was armed beside it.
   */
  armed: boolean;
  reason: WatchThreadPullRequestReason;
  /** One plain sentence saying what will, or will not, wake the thread. */
  message: string;
};

/** What `watch_thread_pull_request` returns for `list` and `cancel`. */
export type ThreadPullRequestWatchListResult = {
  action: "list" | "cancel";
  /** The thread's waiting watches after this call, oldest first. */
  watches: ThreadPullRequestWatchSummary[];
  /** The watch `cancel` stopped. */
  cancelled?: ThreadPullRequestWatchSummary;
  /** One plain sentence saying what is, or is no longer, waiting. */
  message: string;
};

export type ThreadMutationField =
  | "title"
  | "model_settings"
  | "execution_mode"
  | "project"
  | "archive"
  | "pinned"
  | "unread"
  | "locked"
  | "lock_note"
  | "settled"
  | "parent";

export type ThreadMutationChangeStatus =
  | "would_apply"
  | "applied";

export type ThreadMutationAppliedChange = {
  field: ThreadMutationField;
  status: ThreadMutationChangeStatus;
  to?: unknown;
};

export type ThreadMutationResult = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  instanceId?: FederationInstanceId;
  instanceLabel?: string;
  dryRun: boolean;
  changes: ThreadMutationAppliedChange[];
  /**
   * True when archive succeeded and worktree teardown was queued to run
   * asynchronously in the background cleanup queue.
   */
  cleanupPending?: boolean;
  /**
   * Archive kept these worktrees because Git has them locked by someone
   * else. Agents never unlock; the operator can from the archive notice.
   */
  keptWorktrees?: WorktreeLockedKept[];
  notes?: string[];
};

export type BulkThreadMutationTargetStatus =
  | "applied"
  | "skipped"
  | "failed";

export type BulkThreadMutationTargetCode =
  | PwrAgentThreadInspectionErrorCode
  | "already_in_state"
  | "duplicate_target";

export type BulkThreadMutationTargetResult = {
  backend: AppServerBackendKind | string;
  threadId: ThreadIdentifier;
  instanceId?: FederationInstanceId;
  instanceLabel?: string;
  status: BulkThreadMutationTargetStatus;
  code?: BulkThreadMutationTargetCode;
  reason?: string;
  changes?: ThreadMutationAppliedChange[];
  cleanupPending?: boolean;
  keptWorktrees?: WorktreeLockedKept[];
  notes?: string[];
};

export type BulkThreadMutationSummary = {
  total: number;
  applied: number;
  skipped: number;
  failed: number;
  cleanupPending: number;
};

export type BulkThreadMutationResult = {
  dryRun: boolean;
  summary: BulkThreadMutationSummary;
  results: BulkThreadMutationTargetResult[];
};

export type ThreadInspectionSummary = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  instanceId?: FederationInstanceId;
  instanceLabel?: string;
  /** Canonical navigation link, including the owning instance when remote. */
  threadLink?: string;
  title: string;
  summary?: string;
  projectKey?: string;
  createdAt?: number;
  updatedAt?: number;
  /** Provider archive membership, including when no archive timestamp exists. */
  archived?: boolean;
  archivedAt?: number;
  agent?: ThreadAgentMetadata;
  handoffOrigin?: ThreadHandoffOrigin;
  executionMode?: ThreadExecutionMode;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  gitWorkingState?: ThreadGitWorkingState;
  linkedDirectories: LinkedDirectorySummary[];
  linkedRepositories?: ThreadLinkedRepositorySummary[];
  /** Per-thread emoji reactions, ordered by insertion, when present. */
  reactions?: string[];
  pullRequests?: PrSummary[];
  prAutomation?: ThreadPullRequestAutomationStatus;
  score?: number;
  confidence?: ThreadSearchConfidenceBand;
  matchReasons?: ThreadSearchMatchReason[];
  messagingBindings?: MessagingThreadBindingSummary[];
  snippets?: ThreadSearchSnippet[];
};

export type ThreadLinkedRepositorySummary = {
  /** Canonical parent checkout/repository path for this group. */
  repositoryPath: string;
  /** Directory ids whose repository/local checkout path maps to this group. */
  directoryIds: string[];
  labels: string[];
  worktreePaths: string[];
};

export type ThreadStatusInspectionSummary = ThreadInspectionSummary & {
  lastError?: import("../turn-error").ThreadTurnError;
  status?: AppServerThreadStatus;
  queuedExecutionMode?: ThreadExecutionMode;
  queuedExecutionModeAt?: number;
  /** Only this calling thread's replaceable messages in the local owner's FIFO. */
  pendingMessages?: Array<import("./agent").QueueReceipt & {
    queueEntryId: string;
    position: number;
    createdAt: number;
    promptPreview: string;
  }>;
  pendingHandoffs?: PendingThreadHandoffSummary[];
  pendingWorkspaceMoves?: PendingThreadWorkspaceMoveSummary[];
  /** Requests the operator has yet to answer. `message` only on the asker's own thread. */
  pendingApprovals?: PendingThreadApprovalSummary[];
  pendingApprovalGuidance?: string;
};

export type PendingThreadApprovalSummary = { method: string; serverName?: string; message?: string };

export type PendingThreadHandoffStatus = "starting" | "completed" | "failed";

export type PendingThreadHandoffPhase =
  | "resolving_source"
  | "awaiting_input"
  | "preparing_workspace"
  | "starting_thread"
  | "starting_turn"
  | "attaching_messaging"
  | "completed"
  | "failed";

export type PendingThreadHandoffSummary = {
  handoffId: string;
  status: PendingThreadHandoffStatus;
  phase: PendingThreadHandoffPhase;
  sourceBackend: AppServerBackendKind;
  sourceThreadId: ThreadIdentifier;
  sourceTurnId?: ThreadIdentifier;
  backend: AppServerBackendKind;
  threadId?: ThreadIdentifier;
  turnId?: ThreadIdentifier;
  title: string;
  taskPreview: string;
  seedMode: HandoffTaskSeedMode;
  groupingMode: HandoffTaskGroupingMode;
  workspaceMode: HandoffTaskWorkspaceMode;
  branchName?: string;
  workspace?: ThreadHandoffOriginWorkspace;
  createdAt: number;
  updatedAt: number;
  message?: string;
  error?: string;
};

export type PendingThreadWorkspaceMoveSummary = {
  workspaceMoveId: string;
  status: MoveThreadWorkspaceStatus;
  phase: MoveThreadWorkspacePhase;
  sourceBackend: AppServerBackendKind;
  sourceThreadId: ThreadIdentifier;
  sourceTurnId?: ThreadIdentifier;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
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
  message?: string;
  error?: string;
};

export type ThreadReadMessageSummary = Pick<
  AppServerThreadMessage,
  "id" | "role" | "origin" | "createdAt"
> & {
  text: string;
  messageUrl: string;
  messageLink: string;
  truncated?: boolean;
  /** Full UTF-8 text digest for export, returned on the first verbatim page of read.messages. */
  messageSha256?: string;
  /** Continue this message with itemId=id and textOffset=nextTextOffset. Absent at the end. */
  nextTextOffset?: number;
  /** Pass back with nextTextOffset to stay on this version without reading history again. */
  textCursor?: string;
};

export type ThreadReadEntrySummary =
  | (ThreadReadMessageSummary & {
      type: "message";
      phase?: AppServerTranscriptPhase;
      turn?: AppServerThreadTurnMetadata;
    })
  | {
      type: "activity";
      id: string;
      summary: string;
      createdAt?: number;
      status?: AppServerThreadActivityStatus;
      turn?: AppServerThreadTurnMetadata;
      details: Array<{
        id: string;
        kind: "read" | "write" | "command";
        label: string;
        markdown?: string;
        path?: string;
        url?: string;
        status?: AppServerThreadActivityStatus;
        command?: {
          displayCommand: string;
          rawCommand?: string;
          source?: "shell" | "tool" | "agent";
          cwd?: string;
          output?: string;
          exitCode?: number;
          durationMs?: number;
        };
        truncated?: boolean;
      }>;
      truncated?: boolean;
    }
  | {
      type: "plan";
      id: string;
      createdAt?: number;
      explanation?: string;
      markdown?: string;
      turn?: AppServerThreadTurnMetadata;
      steps: Array<{ step: string; status: string }>;
      truncated?: boolean;
    }
  | {
      type: "review";
      id: string;
      createdAt?: number;
      status?: AppServerThreadActivityStatus;
      review: string;
      displayText?: string;
      turn?: AppServerThreadTurnMetadata;
      truncated?: boolean;
    }
  | {
      type: "reasoning";
      id: string;
      createdAt?: number;
      completedAt?: number;
      durationMs?: number;
      status?: AppServerThreadActivityStatus;
      summary: string[];
      content: string[];
      turn?: AppServerThreadTurnMetadata;
      truncated?: boolean;
    };

export type ThreadReadResult = {
  lastError?: import("../turn-error").ThreadTurnError;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Effective Token Miser state when reported by the owning backend. */
  tokenMiserEnabled?: boolean;
  instanceId?: FederationInstanceId;
  instanceLabel?: string;
  title?: string;
  threadUrl: string;
  threadLink: string;
  limit: number;
  before?: string;
  maxCharsPerEntry: number;
  entries?: ThreadReadEntrySummary[];
  messages?: ThreadReadMessageSummary[];
  /**
   * Earlier entries of this page left out to honor `limit`. The pagination
   * cursor still starts before them, so read again with a larger `limit` to
   * see them.
   */
  omittedEntries?: number;
  /** Earlier messages of this page left out to honor `limit`. */
  omittedMessages?: number;
  lastUserMessage?: string;
  lastAssistantMessage?: string;
  pagination: AppServerThreadReplayPagination;
  status?: AppServerThreadStatus;
  evaluation?: {
    /** Effective state after applying the owning profile's gate and default. */
    tokenMiserEnabled?: boolean;
    /** Persisted per-thread override; absent means the owning profile default. */
    tokenMiserOverride?: boolean;
    pricing?: ThreadReadEvaluationPricing;
    tokenMiser?: ThreadReadEvaluationTokenMiser;
  };
};

export type ThreadReadEvaluationPricing = {
  summaries: ThreadPricingSummary[];
  summaryCount: number;
  usageLineCount: number;
  compactionCount: number;
  /** Native Antigravity sub-agents omitted from pricing totals upstream. */
  omittedSubAgentCount?: number;
  truncated: boolean;
};

export type ThreadReadEvaluationTokenMiserCodeMode = {
  unclassifiedCellCount?: number;
  callCount: number;
  commandCellCount: number | null;
  directCommandCellCount: number | null;
  dispatchClusterCount: number | null;
  multiInvocationClusterCount: number | null;
  largestDispatchCluster: number | null;
  nestedCommandInvocationCount: number | null;
  patchCellCount: number | null;
  otherCellCount: number | null;
  pollingCellCount: number | null;
  directCount: number;
  summarizedCount: number;
  passThroughCount: number;
  retrievalCount: number;
  capturedNestedInvocationCount: number | null;
  observationCount: number;
};

export type ThreadReadEvaluationTokenMiser = {
  boundedCaptureCount?: number;
  savings?: ThreadTokenMiserSavings;
  /** Reducer interceptions. Explicit command captures have a separate count. */
  interceptionCount: number;
  passThroughCount?: number;
  policyPassThroughCount?: number;
  helperPassThroughCount?: number;
  helperDecisionCount?: number;
  originalCharacters: number;
  baselineParentTokens: number;
  replacementTokens: number;
  retrievedTokens: number;
  estimatedParentTokensSaved: number;
  cachedReplayCount?: number;
  cachedBaselineTokens?: number;
  cachedRevealedTokens?: number;
  estimatedCachedReplayTokensSaved?: number;
  interceptionDetailCount: number;
  codeMode?: ThreadReadEvaluationTokenMiserCodeMode;
};

export type PwrAgentThreadInspectionToolArgsByOperation = {
  manage_thread_dependencies: import("./thread-dependencies").ManageThreadDependenciesRequest;
  agent_memory: import("./agent-memory").AgentMemoryArgs;
  schedule_follow_up: import("./scheduled-thread-actions").ScheduleFollowUpToolArgs;
  notify_operator: import("./scheduled-thread-actions").NotifyOperatorToolArgs;
  search_threads: SearchThreadsToolArgs;
  read_thread: ReadThreadToolArgs;
  export_thread_message: ExportThreadMessageToolArgs;
  get_thread_status: GetThreadStatusToolArgs;
  list_pending_thread_messages: {
    limit?: number;
    afterQueueEntryId?: string;
    queueEntryId?: string;
    textOffset?: number;
  };
  handle_pending_thread_messages: {
    action: "accept" | "dismiss";
    queueEntryIds: string[];
  };
  attach_thread_pull_request: AttachThreadPullRequestToolArgs;
  detach_thread_pull_request: DetachThreadPullRequestToolArgs;
  check_thread_pull_request_status: CheckThreadPullRequestStatusToolArgs;
  watch_thread_pull_request: WatchThreadPullRequestToolArgs;
  rename_current_thread: RenameCurrentThreadToolArgs;
  manage_thread_reactions: ManageThreadReactionsToolArgs;
  mutate_thread: MutateThreadToolArgs;
  mutate_threads: MutateThreadsToolArgs;
  mark_project_read: MarkProjectReadToolArgs;
  scan_thread_maintenance: ScanThreadMaintenanceToolArgs;
  apply_thread_maintenance: ApplyThreadMaintenanceToolArgs;
  open_thread_maintenance: OpenThreadMaintenanceToolArgs;
};

export type PwrAgentThreadInspectionToolArgs<
  TOperation extends PwrAgentThreadInspectionOperationName =
    PwrAgentThreadInspectionOperationName,
> = PwrAgentThreadInspectionToolArgsByOperation[TOperation];

export type PwrAgentThreadInspectionRequest<
  TOperation extends PwrAgentThreadInspectionOperationName =
    PwrAgentThreadInspectionOperationName,
> = {
  [TOperationKey in TOperation]: {
    operation: TOperationKey;
    context: PwrAgentThreadInspectionContext;
    args: PwrAgentThreadInspectionToolArgs<TOperationKey>;
  };
}[TOperation];

export type PwrAgentThreadInspectionResponse =
  | {
      ok: true;
      data:
        | {
            threadDependencies: import("./thread-dependencies").ManageThreadDependenciesResponse;
            /** Why the stored PR conditions wait, when the project holds PR watches. */
            projectNotice?: string;
          }
        | {
            followUps: import("./scheduled-thread-actions").ScheduleFollowUpToolResult;
          }
        | {
            notifications: import("./scheduled-thread-actions").NotifyOperatorToolResult;
          }
        | { memory: import("./agent-memory").AgentMemoryResult }
        | {
            messages: PendingThreadMessage[];
            dispatchInFlight?: boolean;
            nextAfterQueueEntryId?: string;
            accepted?: string[];
            dismissed?: string[];
            guidance: string;
          }
        | {
            threads: ThreadInspectionSummary[];
            totalCount: number;
            limit: number;
            truncated: boolean;
            pendingHandoffs?: PendingThreadHandoffSummary[];
            pendingWorkspaceMoves?: PendingThreadWorkspaceMoveSummary[];
            query?: string;
            searchedScopes?: ThreadSearchScopeName[];
            unavailableScopes?: ThreadSearchUnavailableScope[];
            contentMode?: ThreadSearchContentMode;
            semanticMode?: ThreadSearchSemanticMode;
            searchedInstances?: FederatedSearchInstanceSummary[];
            federationFailures?: FederatedSearchPeerFailure[];
          }
        | {
            exported: { messageId: string; path: string; bytes: number };
          }
        | {
            read: ThreadReadResult;
          }
        | {
            thread: ThreadStatusInspectionSummary;
          }
        | {
            pullRequestReference: AttachThreadPullRequestResult;
          }
        | {
            pullRequestDetach: DetachThreadPullRequestToolResult;
          }
        | {
            pullRequestStatus: CheckThreadPullRequestStatusResult;
          }
        | {
            pullRequestWatch: WatchThreadPullRequestResult;
          }
        | {
            pullRequestWatches: ThreadPullRequestWatchListResult;
          }
        | {
            threadReactions: ThreadReactionsResult;
          }
        | {
            mutation: ThreadMutationResult;
          }
        | {
            bulkMutation: BulkThreadMutationResult;
          }
        | {
            projectRead: MarkProjectReadResult;
          }
        | {
            maintenanceScan: ThreadMaintenanceScanToolResult;
          }
        | {
            maintenanceScanPending: ThreadMaintenanceScanPendingToolResult;
          }
        | {
            maintenanceRun: ThreadMaintenanceRunToolResult;
          }
        | {
            maintenancePlan: ThreadMaintenancePlanToolResult;
            dryRun: true;
          }
        | {
            maintenanceDialog: { opened: boolean };
          };
    }
  | {
      ok: false;
      error: {
        code: PwrAgentThreadInspectionErrorCode;
        message: string;
      };
    };
