import type { CyberAccessProgram } from "../codex-daybreak";
import type { ForgeCli } from "../forge-product";
import type { FACTORY_BUILDER_ISOLATION } from "./durable-turn-requests";
import type { CodexThreadSkillProfile } from "./codex-skill-profiles";
import type { ProjectForgeAutomation } from "../project-forge-automation";
import type { ProviderConcurrencyWaitState } from "../provider-automation-policy";
import type { AppServerTurnInputItem } from "./normalized-app-server";
import type {
  AcpBackendId,
  ArchiveThreadCleanupResult,
  AppServerBackendScope,
  AppServerBuiltinBackendKind,
  AppServerBackendKind,
  AppServerPendingRequestNotification,
  AppServerThreadActivityDetail,
  AppServerThreadImagePart,
  AppServerReviewContext,
  AppServerThreadReviewEntry,
  AppServerThreadStatus,
  AppServerThreadSummary,
  AppServerThreadTitleSource,
  CodexEnvironmentAction,
  CodexEnvironmentExecutionTarget,
  CodexThreadEnvironmentRuntime,
  LinkedDirectorySummary,
  ThreadExecutionMode,
  ThreadGitWorkingState,
  ThreadIdentifier,
  WorktreeSnapshotSummary,
} from "./normalized-app-server";
import type {
  MessagingChannelKind,
  MessagingConversationKind,
  MessagingToolUpdateMode,
} from "./messaging";
import type { DesktopGhDiscoverySnapshot, DesktopProviderModelDefaults } from "./settings";
import type { BackendAcpSessionRuntimeState, StartupProviderRefreshStatus } from "./backend";
import type { AutomationThreadSummary } from "./automations";
import type { CelestialIconId } from "./celestial";
import type { ThreadToolIncidentNoticeState } from "./tool-output-incidents";
import type {
  FederatedThreadRef,
  FederationCapability,
  FederationInstanceId,
  FederationPeerSummary,
  FederationRemoteTarget,
  FederationTarget,
} from "./federation";
import type {
  TaskMonitorCompletionSource,
  TaskMonitorUsageSnapshot,
} from "./task-monitor-tools";
import type { ThreadHandoffOrigin } from "./thread-orchestration-tools";
import type { ThreadSpendAlert } from "../token-usage-pricing";
import { codexProviderIdOfModel } from "../codex-model-providers";
import { codexModelProviderPickerValue, parseProviderPickerValue, providerPickerValue } from "../provider-picker";

/** Local durable alert inbox. Acknowledgement removes a delivered entry. */
export type ListPendingThreadSpendAlertsRequest = { limit?: number };
export type ListPendingThreadSpendAlertsResponse = {
  alerts: Array<{ backend: AppServerBackendKind; alert: ThreadSpendAlert }>;
  hasMore: boolean;
};

export type AcknowledgeThreadSpendAlertRequest = {
  alertId: string;
  backend?: AppServerBackendKind;
  threadId: string;
};

export type AcknowledgeThreadSpendAlertResponse = {
  acknowledged: boolean;
  backend: AppServerBackendKind;
  threadId: string;
};

export type AcknowledgeThreadEnvironmentFailureRequest = {
  federationTarget?: FederationTarget;
  acknowledgedAt?: number;
  backend?: AppServerBackendKind;
  threadId: string;
};

export type AcknowledgeThreadEnvironmentFailureResponse = {
  acknowledged: boolean;
  backend: AppServerBackendKind;
  threadId: string;
};

export type InboxReason = "new-thread" | "updated-since-seen";

export type ThreadInboxState = {
  inInbox: boolean;
  reason?: InboxReason;
  lastSeenAt?: number;
  lastSeenUpdatedAt?: number;
};

export const AGENT_PERSONA_INSTRUCTIONS_LINE_GUIDANCE = 200;

/** A requested designation is not authority until its runtime refresh succeeds. */
export type ThreadAgentChangeStatus = {
  enabled: boolean;
  error?: string;
  /** Owner request time, used to distinguish repeated failures with identical text. */
  requestedAt?: number;
};

/**
 * How an Agent's instructions reach the model.
 *
 * Absent means PwrAgent delivers them through the backend on every thread
 * start, resume and edit. `workspace-file` means the thread's own working
 * directory holds them in an instruction file the backend reads, as the Star
 * Map and Voice managers do, so PwrAgent must not send them a second time.
 */
export type ThreadAgentInstructionsDelivery = "workspace-file";

export type ThreadAgentMetadata = {
  name: string;
  instructions?: string;
  instructionsDelivery?: ThreadAgentInstructionsDelivery;
  instructionLineCount: number;
  instructionsTooLong: boolean;
  updatedAt: number;
};

/**
 * Agent metadata selected before a launchpad has materialized a thread.
 * The overlay store normalizes this into `ThreadAgentMetadata` after start.
 */
export type NavigationLaunchpadAgent = Pick<
  ThreadAgentMetadata,
  "name" | "instructions" | "instructionsDelivery"
>;

export type NavigationThreadSummary = AppServerThreadSummary & {
  codexSkillProfile?: CodexThreadSkillProfile;
  /** Read-only stack membership projected by this checkout's owner. */
  stacks?: import("../stacks/stack-status").ThreadStackMembership[];
  stackMemberships?: import("../stacks/stack-status").CompactStackMembership[];
  /** Owner-selected sidebar lead when the bounded stack memberships cannot prove it. */
  stackLeadPrKey?: string;
  /** Owner-projected navigation group. Workspace paths still come from linkedDirectories. */
  checkoutProject?: NavigationCheckoutProject;
  /** Most recent completed probe for `gitWorkingState`, even when its value was unchanged. */
  gitWorkingStateFetchedAt?: number;
  /** See `NavigationRow.homeProject`. */
  homeProject?: NavigationRowHomeProject;
  /** Present when this row describes a thread owned by another PwrAgent instance. */
  federation?: {
    ref: FederatedThreadRef;
    instanceLabel: string;
    peerStatus?: FederationPeerSummary["status"];
    /** Capabilities the owning instance granted this viewer, whether the
     * peer is connected directly or advertised through a gateway relay. */
    capabilities?: FederationCapability[];
    /**
     * This row was carried into the viewer with a mounted parent rather than
     * selected by its own viewer-owned pin. Per-row removal is unavailable;
     * removing the parent removes the derived row with it.
     */
    derivedFromMountedParent?: boolean;
    /**
     * The owning instance's celestial identity icon, resolved from the
     * federation-wide assignment map at stamping time. Absent for peers
     * that haven't been assigned one (e.g. pre-celestial builds) —
     * renderers fall back to a placeholder glyph.
     */
    celestialIcon?: CelestialIconId;
  };
  /** Live worker owned by this thread; independent of the parent turn status. */
  hasActiveSubAgent?: boolean;
  /**
   * Background tasks the agent started are still running after its turn
   * ended. The thread list shows it working; the composer stays open.
   */
  hasBackgroundTasks?: boolean;
  /**
   * Commands the agent started are still running, but the agent will not act
   * again on its own when they exit (a Codex background terminal such as a
   * dev server). The row shows a quiet mark; the thread is not working.
   */
  hasAgentCommands?: boolean;
  /** Earliest live Antigravity timer. Never carries the wake prompt. */
  scheduledReturn?: { at?: number; recurring: boolean; waiting: boolean };
  inbox: ThreadInboxState;
  /**
   * Normalized host/owner/repository identity resolved from the thread's
   * primary workspace by the desktop main process.
   */
  primaryGitRepository?: string;
  /** Automatically dispatch bounded repair turns for newly failing/conflicting attached PRs. */
  prAutoDispatchEnabled?: boolean;
  /** Durable, cancellable PR repair waiting for its main-process send time. */
  prAutoDispatchPending?: ThreadPrAutoDispatchPending;
  /**
   * A navigation row's Auto-fix marker: a repair is pending or being tried
   * (claimed for dispatch, before its submission returns). It drives the
   * row's Scheduled chip; only `prAutoDispatchPending` is cancellable.
   */
  prAutoDispatchActive?: true;
  /** Last provider model-migration revision acknowledged by this thread. */
  modelMigrationRevision?: string;
  /** Last explicit model/reasoning change made outside a migration. */
  modelSettingsManuallyUpdatedAt?: number;
  /** Total-spend warning waiting for a local renderer to receive it. */
  threadSpendAlertPending?: ThreadSpendAlert;
  /**
   * Optional Agent/persona marker. When present, this thread is intended
   * to act as a personal Agent surface.
   */
  agent?: ThreadAgentMetadata;
  agentChange?: ThreadAgentChangeStatus;
  /**
   * Per-thread Token Miser override. `true`/`false` force the gate on or off
   * for this thread regardless of the global setting; absent means follow the
   * global setting. Set from the composer's thread menu — gating adds a
   * synchronous helper round trip per large tool result, so a latency-
   * sensitive thread wants a way to opt out without touching Settings.
   */
  tokenMiserEnabled?: boolean;
  /** Absent follows the profile default. */
  monitorJobSuggestionsEnabled?: boolean;
  jobMonitorCreationEnabled?: boolean;
  /** User-curated position in the pinned section. Lower ranks sort first. */
  pinnedRank?: string;
  /**
   * When the owner's operator settled this root thread: filed away in its
   * project's Settled section until it is unsettled or a turn starts on it.
   * Owner-held, like the pin, and never set together with one. Absent from
   * an owner that predates Settle.
   */
  settledAt?: number;
  /**
   * Epoch ms until which this thread is hidden in its project's Snoozed
   * section. Waking requires no write: the thread is awake once
   * `now >= snoozedUntil`. Keeps `pinnedRank` and restores its pinned slot
   * when it wakes.
   */
  snoozedUntil?: number;
  /** Epoch ms when the operator snoozed this thread. */
  snoozedAt?: number;
  /** Latest recorded `turn/failed` timestamp on this thread, for snooze Attention breakthrough. */
  lastTurnFailedAt?: number;
  /** Whether the thread has an open operator question (async or interactive). */
  hasOpenQuestion?: boolean;
  /**
   * The owner's turn queue holds a message for this thread that waits on the
   * operator (`isNavigationQueuedTurnHeld`): it never sends until they retry
   * or delete it. Set by the owner on navigation rows; absent from owners
   * that predate it. A held thread is an Attention member, like an approval.
   */
  queueHeld?: true;
  /**
   * The thread has an active Continue After registration on its owner: it
   * resumes itself once its prerequisites are met. Set by the owner on
   * navigation rows; absent from owners that predate it.
   */
  dependencyWaiting?: true;
  /**
   * An active Continue After delivery for this thread cannot be confirmed
   * (`threadDependencyNeedsDeliveryReview`): only the operator can retire it.
   * Set by the owner on navigation rows; absent from owners that predate it.
   * Like a held message, it makes the thread an Attention member.
   */
  dependencyReview?: true;
  /**
   * This thread asks the operator to act, and Continue After waits are
   * blocked until then: it holds a `marked_done` wait on it with `blockedOn:
   * "operator"`. The waiting thread wears it instead when the prerequisite
   * cannot show the request (`threadDependencyRequestShownOnPrerequisite`),
   * and always from owners that predate requests. Set by the owner on
   * navigation rows; absent from owners that predate holds. Like a held
   * message, it makes the thread an Attention member.
   */
  dependencyBlocked?: true;
  /**
   * UI-only sub-thread relationship. The child remains an independent
   * agent thread; this only controls sidebar grouping.
   */
  parentThreadId?: ThreadIdentifier;
  /** Provider that owns `parentThreadId`; defaults to this thread's provider. */
  parentThreadBackend?: AppServerBackendKind;
  /** Federation instance that owns the parent when it differs from this thread's owner. */
  parentThreadInstanceId?: FederationInstanceId;
  /**
   * Set only when this thread inherited copied context by forking another
   * thread. Renderer surfaces use this to distinguish fork baseline history
   * from edits made by the forked thread itself.
   */
  forkSourceThreadId?: ThreadIdentifier;
  /** User-curated child order, stored on the parent thread overlay. */
  subthreadOrder?: ThreadIdentifier[];
  /** Persisted disclosure state for the parent's child section. */
  subthreadsCollapsed?: boolean;
  retainedBranchDriftPairs?: ThreadBranchDriftPair[];
  /**
   * Pending permission mode change waiting for the active turn to end.
   * Populated only when a user toggled while a turn was running; the
   * registry queues the change and applies it at the resume boundary.
   * Lives in registry memory only — not persisted across app restart.
   */
  queuedExecutionMode?: ThreadExecutionMode;
  /** Native target of a queued Antigravity access selection. */
  queuedNativeMode?: string;
  /** Wall-clock ms when the queue entry was created. */
  queuedExecutionModeAt?: number;
  /**
   * Turns waiting in the owning instance's main-process FIFO (registry
   * ThreadTurnQueue), in dispatch order. Merged into every navigation
   * snapshot so ALL windows — including federated viewers and windows
   * that did not submit the entry — can render and rehydrate queued
   * messages. Like queuedExecutionMode, the queue itself is registry
   * memory; this is its read projection.
   */
  queuedTurns?: ThreadQueuedTurnSummary[];
  /**
   * Per-thread permission-mode transition log (audit trail). Persisted
   * via the overlay store, capped at
   * `MAX_PERMISSION_TRANSITION_LOG_ENTRIES` with oldest-first eviction.
   */
  permissionTransitionLog?: ThreadPermissionTransition[];
  /**
   * Per-thread messaging binding transition log. Persisted via the
   * overlay store so bind/unbind actions appear inline in the chat
   * transcript after the navigation snapshot refreshes.
   */
  messagingBindingTransitionLog?: ThreadMessagingBindingTransition[];
  /**
   * Per-thread turn-failure audit log. Persisted via the overlay store,
   * capped at `MAX_TURN_FAILURE_LOG_ENTRIES`. Materialized into durable
   * `turn-failed:<turnId>` transcript entries so a failed turn stays
   * visible across reconciliation and restart.
   */
  turnFailureLog?: ThreadTurnFailure[];
  /**
   * Per-thread questionnaire audit log. Persisted via the overlay store
   * and rendered as synthetic "Previous work" transcript activity so
   * request-user-input interactions stay visible even when the backend
   * rollout omits them from durable transcript items.
   */
  questionnaireActivityLog?: ThreadQuestionnaireActivity[];
  /**
   * Per-thread rewind log. Persisted via the overlay store; each rewind
   * shows as one marker row where its removed turns were.
   */
  rewindLog?: ThreadRewindRecord[];
  /**
   * Per-thread child-thread launch log. Persisted via the overlay store for
   * agent tool launches (`handoff_task`, `create_instance_thread`) so a
   * durable card with a live ThreadChip appears inline in the transcript.
   */
  launchedThreadLog?: ThreadLaunchedThread[];
  optimisticUserMessage?: {
    text: string;
    imageParts?: AppServerThreadImagePart[];
    createdAt?: number;
  };
  optimisticActiveTurn?: {
    id: ThreadIdentifier;
    statusText?: string;
    startedAt?: number;
    reviewDisplayText?: string;
  };
  /** Per-thread emoji reactions, ordered by insertion. */
  reactions?: string[];
  /** Present while the thread is locked against new turns. */
  lock?: ThreadLock;
  /** The thread's worktree checkout is hibernated; the next send restores it. */
  checkoutHibernated?: boolean;
  /** The operator exempted this thread's checkout from hibernation. */
  keepCheckoutAwake?: boolean;
  /** Pull requests known for this thread's linked directories + branch history. */
  prs?: PrSummary[];
  /** Codex environments discovered from the active thread workspace. */
  codexEnvironmentOptions?: CodexEnvironmentOption[];
  /**
   * Messaging platform conversations bound to this thread. Each binding
   * represents a single conversation (DM, channel, topic, etc.) on one
   * platform. The renderer renders one chip per active binding and lets
   * the user unbind from the desktop side via the chip menu.
   */
  messagingBindings?: MessagingThreadBindingSummary[];
  /**
   * Compact automation state for the thread. Detailed records and run
   * history are fetched through automation IPC; this summary only keeps
   * navigation refreshes and thread chrome honest.
   */
  automationSummary?: AutomationThreadSummary;
  /**
   * Durable summaries of delegated sub-agents (task monitors) spawned from
   * this thread. Stored in the thread overlay so monitor status and cost
   * survive app restart exactly as reported by the monitor lifecycle.
   */
  subAgents?: ThreadSubAgentSummary[];
  /** Owner-projected composer rows, independent of lazily loaded sub-agent history. */
  activeSubAgents?: ThreadActiveSubAgent[];
  /** The composer preview omitted some eligible rows. */
  activeSubAgentsIncomplete?: true;
  /** At least one omitted composer row is available in the paged Sub-agents panel. */
  activeSubAgentsMoreInPanel?: true;
  /**
   * Owner-projected active PR watches, on selected detail only, like
   * `activeSubAgents`. Never written to the navigation store.
   */
  activePrWatches?: import("./thread-tools").ThreadPullRequestWatchSummary[];
  /**
   * The owner's active CI watches on the thread, set on navigation rows from
   * one read per index build. A viewer draws a peer row's eye from it. Never
   * written to the navigation store.
   */
  prCiWatches?: import("./thread-pr-watches").ThreadPrCiWatchMark[];
  /**
   * Owner-projected pending wakes, on selected detail only, like
   * `activePrWatches`. Absent from an owner that predates them. Never written
   * to the navigation store.
   */
  pendingWakes?: import("./thread-pending-wakes").ThreadPendingWake[];
  /** The owner could not read every wake source, so `pendingWakes` may miss one. */
  pendingWakesIncomplete?: true;
  /** The owner's agent follow-ups are suspended by loop protection, even with none waiting. */
  pendingWakesFollowUpsSuspended?: true;
  pendingWakesMonitorWakesSuspended?: true;
  /** Durable origin metadata for threads created by an Agent handoff tool. */
  handoffOrigin?: ThreadHandoffOrigin;
  /**
   * The provider thread and workspace exist, but its first scheduled action
   * has not started yet.
   */
  scheduledStart?: ThreadScheduledStart;
};

export type ThreadScheduledStart = {
  actionId: string;
  scheduledFor: number;
  state: "scheduled" | "cancelled" | "failed";
};

export type ThreadQueuedTurnSummary = {
  /** Registry queue entry id — matches thread/turnQueue/updated events. */
  queueEntryId: string;
  origin: "manual" | "automation" | "messaging" | "scheduled";
  /** Explicit dispatch override. Otherwise the owner uses the current session model. */
  model?: string;
  /** First text item of the queued input, truncated for display. */
  displayText: string;
  createdAt: number;
  /** 0-based dispatch position within the thread's queue. */
  position: number;
  manualReleaseRequired?: boolean;
  holdReason?: string;
  /** The operator paused it; dispatch passes over it until it is resumed. */
  paused?: boolean;
  /**
   * The owner's count of pause changes to this entry. A reader keeps the
   * `paused` it has when a read carries an older count.
   */
  pauseRevision?: number;
  /**
   * Live provider concurrency wait state when this queued turn is held for a
   * per-provider in-flight slot. Never persisted to SQLite.
   */
  concurrencyWait?: ProviderConcurrencyWaitState;
  /**
   * Generated display title for a message too long to show as typed. Absent
   * until the helper answers, and from owners that predate it; show
   * `displayText` then.
   */
  title?: string;
};

/**
 * One-thread projection used by latency-sensitive turn admission. Producers
 * must not populate it by building a navigation-wide snapshot.
 */
export type ThreadAdmissionState = {
  /** Fresh receiving-owner proof that this worker is eligible for restricted Factory admission. */
  factoryBuilderIsolation?: typeof FACTORY_BUILDER_ISOLATION;
  activeTurn?: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
    turnId: string;
  };
  pendingRequest?: AppServerPendingRequestNotification;
  thread?: NavigationThreadSummary;
  threadStatus?: AppServerThreadStatus;
};

export type ThreadSubAgentStatus =
  | "pending"
  | "running"
  | "cancelling"
  | "blocked"
  | "failed"
  | "success"
  | "failure"
  | "cancelled";

export type TokenMiserSubAgentAccounting = {
  currency: "USD";
  disposition?: "summarized" | "passed_through";
  decisionSource?: "helper" | "policy";
  originalModel: string;
  originalServiceTier?: string;
  baselineParentTokens: number;
  baselineParentCostMicros: number;
  cachedReplayCount?: number;
  cachedBaselineTokens?: number;
  cachedBaselineCostMicros?: number;
  gateModel: string;
  gateTotalTokens: number;
  gateCostMicros: number;
  revealedParentTokens: number;
  revealedParentCostMicros: number;
  cachedRevealedTokens?: number;
  /** Cached revealed cost includes full prompt replay overhead on retrieval requests. */
  cachedRevealedCostMicros?: number;
  savingsMicros: number;
};

export type ThreadActiveSubAgent = Pick<ThreadSubAgentSummary,
  | "monitorId" | "task" | "status" | "createdAt" | "updatedAt" | "monitorThreadId" | "monitorTurnId"
  | "agentName" | "attemptId" | "displayTitle"
>;

export type ThreadSubAgentSummary = {
  /** Fixed-size request provenance captured when the monitor was delegated. */
  causalMessagingSource?: import("./normalized-app-server").MessagingCausalSourceRef;
  causalMessagingAmbiguous?: boolean;
  monitorId: string;
  /** Set by producers that reuse a monitor ID for multiple attempts. */
  attemptId?: string;
  task: string;
  /** Frozen card label for a PwrAgent Job Monitor. Older cards omit it. */
  displayTitle?: string;
  status: ThreadSubAgentStatus;
  createdAt: number;
  updatedAt: number;
  /**
   * PwrAgent process-runtime UUID that created this sub-agent attempt.
   *
   * This lives in the existing thread-overlay JSON rather than its own sqlite
   * column. A replacement process can therefore distinguish its own work from
   * work still owned by another live PwrAgent instance sharing the profile.
   * Older summaries omit it and use the conservative sole-runtime fallback.
   */
  ownerRuntimeInstanceId?: string;
  /**
   * Backend-registry generation that created this sub-agent attempt.
   *
   * A settings-driven registry replacement stays in the same process and
   * therefore keeps the same runtime UUID. This generation id lets the new
   * registry retire only work from its replaced predecessor. Other live
   * processes remain authoritative through ownerRuntimeInstanceId.
   */
  ownerRegistrySessionId?: string;
  backend?: AppServerBackendKind;
  agentName?: string;
  agentRole?: string;
  preferredModel?: string;
  preferredReasoningEffort?: string;
  preferredFastMode?: boolean;
  monitorThreadId?: ThreadIdentifier;
  monitorTurnId?: ThreadIdentifier;
  /**
   * Frozen workspace, branch, and pull-request context for a code review.
   * Present only on `review:` summaries. The provider transcript does not
   * retain this metadata, so thread replay reattaches it by `monitorTurnId`.
   */
  reviewContext?: AppServerReviewContext;
  /**
   * The parent turn this sub-agent ran inside. Set for Token Miser gates so
   * the Pricing rail can nest a gate under the turn it happened in — the gate's
   * own usage line carries the helper's turn, not the parent's.
   */
  parentTurnId?: ThreadIdentifier;
  /** The monitor delivery that prompted this monitor's setup, when known. */
  triggeringMonitorId?: string;
  lastMessage?: string;
  outcome?: "success" | "failure" | "cancelled";
  completedAt?: number;
  completionSource?: TaskMonitorCompletionSource;
  monitorUsage?: TaskMonitorUsageSnapshot;
  tokenMiserAccounting?: TokenMiserSubAgentAccounting;
  pollIntervalSeconds?: number;
  heartbeatIntervalSeconds?: number;
  startupTimeoutSeconds?: number;
};

/**
 * Renderer-facing slice of a single active messaging binding for a
 * thread. Carries enough to render the chip + the unbind action without
 * exposing the full `MessagingBindingRecord` (which has adapter-opaque
 * routing state the UI must not parse).
 */
export type MessagingThreadBindingSummary = {
  /** Stable id of the binding row in sqlite — pass back to unbind. */
  bindingId: string;
  connectionId?: string;
  platform: MessagingChannelKind;
  /**
   * Conversation kind (DM / channel / topic / thread). Drives the chip
   * label prefix: `DM:` for dm, `SG:` for Telegram topic+channel,
   * `SRV:` for Discord channel/thread, etc.
   */
  conversationKind?: MessagingConversationKind;
  /**
   * Title of this conversation node itself (DM peer name, channel
   * name, topic name when known). Renderer-only — not used for routing.
   */
  conversationTitle?: string;
  /**
   * Title of the immediate parent. For Telegram topics this is the
   * supergroup name; for Discord channels it's the guild name; for
   * Discord threads it's the parent channel name.
   */
  parentTitle?: string;
  /**
   * Two levels up. Today: Discord threads and categorized channels — the
   * guild name.
   */
  ancestorTitle?: string;
  /** Wall-clock ms when the binding last had inbound or outbound activity. */
  activeAt?: number;
};

/** Check states drive the PR chip dot color only. */
export type PrChipState =
  | "failing"
  | "passing"
  | "pending"
  | "unknown";

export type PrLegacyChipState = "merged" | "draft" | "closed";

export type PrLifecycleState = "open" | "merged" | "closed";
export type PrReviewState = "draft" | "ready_for_review";
export type PrMergeState = "mergeable" | "conflicting" | "unknown";
/** A way to land a PR. `ThreadTodoMergeMethod` is the same set. */
/** A layer of one of GitHub's own stacks: `number` names the stack, `position` counts from 1 at its bottom. */
export type PrGithubStack = { number: number; position: number; size: number };

export type PrMergeMethod = "squash" | "rebase" | "merge";

/**
 * Where a PR stands in its base branch's merge queue (GitHub) or merge train
 * (GitLab). `not_queued`: the base branch requires the queue and the PR is
 * not in it. `group_checks_running`: the forge is testing the PR's merge group.
 * `merging`: the group passed and the forge is landing it. `unmergeable`:
 * the group failed and the forge is about to remove the PR. `removed`: the
 * PR left the queue without merging. `merged_by_queue`: the queue landed it.
 * The names match PwrGit's (pwrdrvr/PwrGit#586) where the meaning is the same.
 */
export type PrMergeQueueState =
  | "not_queued"
  | "queued"
  | "group_checks_running"
  | "merging"
  | "unmergeable"
  | "removed"
  | "merged_by_queue";

/** Why the forge removed a PR from its queue. `other` keeps the forge's text. */
export type PrMergeQueueRemovalReason =
  | "checks_failed"
  | "checks_timed_out"
  | "merge_conflict"
  | "other";

export type PrMergeQueueStatus = {
  /** GitHub calls it a merge queue, GitLab a merge train. */
  kind: "merge_queue" | "merge_train";
  state: PrMergeQueueState;
  /** 1-based place in the queue, when the forge reports one. */
  position?: number;
  /** Epoch milliseconds. */
  enqueuedAt?: number;
  /** Epoch milliseconds of the removal, for `removed`. */
  removedAt?: number;
  removedReason?: PrMergeQueueRemovalReason;
  /** The forge's own reason, for `other`. Untrusted, capped short. */
  removedReasonText?: string;
};

export const DEFAULT_PULL_REQUEST_PROVIDER = "github.com";
export type PullRequestProvider = string;

export type PrSummary = {
  /**
   * Forge host that owns the PR namespace, e.g. "github.com" or a future
   * GitHub Enterprise/GitLab host. Owner/repo/number are only unique inside
   * this provider.
   */
  provider: PullRequestProvider;
  number: number;
  /** Destination repo owner/namespace, e.g. "pwrdrvr". Never the source fork. */
  org: string;
  /** Destination repo name, e.g. "PwrAgent". PR numbers belong to this repo. */
  repo: string;
  /** Source fork used for workspace eligibility; never part of the status key. */
  sourceRepository?: { provider: PullRequestProvider; org: string; repo: string };
  /** Last observed pull request title, when the provider returns one. */
  title?: string;
  /**
   * Label names, read only for a repository that a project's Forge
   * Automation hands-off rule names with a label pattern
   * (`handsOffLabelRepositories`). Absent means not read, never "no labels".
   */
  labels?: string[];
  /**
   * Branch the PR is proposing to merge into. Used to default a review to the
   * PR's actual target, including stacked pull requests.
   */
  baseRefName?: string;
  /** Authoritative base tip from the same provider response as the head. */
  baseSha?: string;
  /** Branch containing the PR changes, when the provider returns one. */
  headRefName?: string;
  /**
   * Linked directory workspaces where this PR was discovered for its thread.
   * This is thread-local provenance, not provider status. It prevents a PR
   * found through one linked worktree from constraining actions in another
   * worktree that shares the same Git object database.
   */
  linkedDirectoryPaths?: string[];
  /** Thread-local operator/agent attachment intent; never provider status. */
  explicitlyAttached?: true;
  /**
   * Thread-local operator intent: Auto-fix stays off for this one PR while
   * the thread's Auto-fix is on. Never provider status; every merge of an
   * attachment list carries it through `pullRequestAttachmentIntent`.
   */
  autoFixOff?: true;
  /**
   * Deprecated compatibility alias for `checkState`. New writers keep this
   * check-only so review/lifecycle/mergeability never collide with checks.
   */
  state: PrChipState | PrLegacyChipState;
  checkState?: PrChipState;
  /**
   * GitHub reported at least one non-terminal check in the same status
   * snapshot. This is intentionally separate from `checkState`: a PR can
   * have a failed check while other checks are still running.
   */
  checksStillRunning?: boolean;
  /**
   * Every check on the head was skipped or neutral, so a `passing` state
   * means nothing was tested. Absent from older builds and federated peers;
   * treat absence as "checks ran".
   */
  checksAllSkipped?: true;
  lifecycleState?: PrLifecycleState;
  reviewState?: PrReviewState;
  mergeState?: PrMergeState;
  /**
   * Present only when the PR's base branch has a merge queue or merge train.
   * Absent from older builds and peers: treat absence as "no queue known".
   */
  mergeQueue?: PrMergeQueueStatus;
  /**
   * The merge methods the destination repository allows, read with the
   * status poll. Absent from older builds, peers, GitLab and rows cached
   * before it existed: treat absence as "not known", never as "none".
   */
  allowedMergeMethods?: PrMergeMethod[];
  /**
   * Whether the authenticated forge account has permission to merge this
   * pull/merge request, read with the status poll (GitHub
   * `baseRepository.viewerPermission` in WRITE/MAINTAIN/ADMIN; GitLab
   * `user.can_merge` / `userPermissions.canMerge`). Absent from older builds,
   * peers, cached rows before it existed, or when the forge omits it: treat
   * absence as "not known", never as "cannot merge".
   */
  viewerCanMerge?: boolean;
  /**
   * True when the forge reports the open PR is blocked by branch protection
   * or required status checks (GitHub `mergeStateStatus` in `BLOCKED` or
   * `BEHIND`). Absent when clean, non-blocking, terminal, or unread.
   */
  mergeProtectionBlocked?: boolean;
  /**
   * Whether the authenticated forge account is permitted to bypass branch
   * protection / required checks when merging (GitHub `viewerCanMergeAsAdmin`).
   * Absent from older builds, peers, GitLab, or when the forge omits it.
   */
  viewerCanMergeAsAdmin?: boolean;
  /**
   * The PR's layer in one of GitHub's own stacks, read with the status poll.
   * GitHub keeps a layer in its stack after the layers below it merge and it
   * retargets to trunk, and merges it only through its asynchronous merge.
   * Absent when the PR is in no stack, and from older builds, peers and GitLab.
   */
  githubStack?: PrGithubStack;
  /** Head commit observed with this status snapshot. */
  headSha?: string;
  /** Direct destination for the first failed CI check in this snapshot. */
  failedCheckUrl?: string;
  /**
   * Commit OIDs attached to this PR when the provider returns them. Used to
   * keep merged PR commits from reading as local-only after the remote head
   * branch is deleted.
   */
  commitShas?: string[];
  /**
   * Diff size, commit count, and lifecycle timestamps for the PR hover card.
   *
   * Every one of these is OPTIONAL and stays that way. Three separate sources
   * legitimately omit them: a federated peer on a build that predates them, a
   * row cached before the fields existed, and — permanently — any PR that
   * reached a terminal lifecycle before the upgrade, because
   * `collectPrPollTargets` drops terminal PRs from the poll rotation and
   * nothing ever refreshes that row again. Readers MUST treat absence as "not
   * known" and render nothing, never as zero.
   */
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  /**
   * Total commits on the PR. Distinct from `commitShas`, which the GraphQL
   * transport only ever populates with the head commit.
   */
  commitCount?: number;
  /** Epoch milliseconds. Immutable, so age stays exact without re-polling. */
  createdAt?: number;
  /** Epoch milliseconds; set only on the matching terminal lifecycle. */
  mergedAt?: number;
  closedAt?: number;
  url: string;
};

export type ThreadPrAutoDispatchEventKind =
  | "ci-failure"
  | "merge-conflict";

/**
 * Whether a thread's row shows Auto-fix as Scheduled: a repair is pending or
 * being tried. Rows from owners that predate the marker carry only the
 * pending repair, and a pendingUpdated patch sets both.
 */
export function isThreadPrAutoDispatchScheduled(
  thread: Pick<NavigationThreadSummary, "prAutoDispatchActive" | "prAutoDispatchPending">,
): boolean {
  return thread.prAutoDispatchActive === true || thread.prAutoDispatchPending !== undefined;
}

export type ThreadPrAutoDispatchPending = {
  fingerprint: string;
  prKey: string;
  prNumber: number;
  prTitle?: string;
  prUrl: string;
  failedCheckUrl?: string;
  headSha: string;
  eventKinds: ThreadPrAutoDispatchEventKind[];
  createdAt: number;
  scheduledAt: number;
};

export function normalizePullRequestProvider(
  provider: PullRequestProvider | undefined,
): PullRequestProvider {
  return (provider ?? DEFAULT_PULL_REQUEST_PROVIDER).trim().toLowerCase()
    || DEFAULT_PULL_REQUEST_PROVIDER;
}

type PullRequestIdentity = Pick<PrSummary, "provider" | "org" | "repo" | "number">;

/**
 * The destination URL owns the number's namespace. Older GitHub observations
 * persisted the source fork in org/repo, so every key and cache reader must
 * prefer the URL over those legacy fields. URL-less references retain their
 * explicit identity (for example detach requests).
 */
export function resolvePullRequestIdentity(
  pr: PullRequestIdentity & { url?: string; sourceRepository?: PrSummary["sourceRepository"] },
): PullRequestIdentity & Pick<PrSummary, "sourceRepository"> {
  if (pr.url) {
    try {
      // Shared contracts run without Node or DOM globals. Accept only absolute
      // HTTP(S) forge links, excluding credentials, query strings and fragments.
      const url = pr.url.trim().match(/^https?:\/\/([^/?#:@\s]+)(?::\d+)?(\/[^?#]*)/i);
      if (url) {
        const match = url[2]!.match(/^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/|$)/)
          ?? url[2]!.match(/^\/(.+)\/([^/]+)\/-\/merge_requests\/([1-9]\d*)(?:\/|$)/);
        if (match) {
          const number = Number(match[3]);
          const org = match[1]!.split("/").map(decodeURIComponent).join("/");
          const repo = decodeURIComponent(match[2]!);
          if (Number.isSafeInteger(number)) {
            const provider = url[1]!.toLowerCase();
            // Legacy GitHub rows stored the source fork in org/repo. Preserve
            // that association before replacing their destination identity.
            const sourceRepository = pr.sourceRepository ?? (
              normalizePullRequestProvider(pr.provider) === provider
              && pr.org && pr.repo
              && (pr.org.toLowerCase() !== org.toLowerCase() || pr.repo.toLowerCase() !== repo.toLowerCase())
                ? { provider, org: pr.org, repo: pr.repo }
                : undefined
            );
            return { provider, org, repo, number, ...(sourceRepository ? { sourceRepository } : {}) };
          }
        }
      }
    } catch {
      // An unrecognized URL cannot override an explicit reference identity.
    }
  }
  return {
    provider: normalizePullRequestProvider(pr.provider),
    org: pr.org,
    repo: pr.repo,
    number: pr.number,
    ...(pr.sourceRepository ? { sourceRepository: pr.sourceRepository } : {}),
  };
}

export function buildPullRequestStatusKey(
  pr: PullRequestIdentity & { url?: string },
): string {
  const identity = resolvePullRequestIdentity(pr);
  return `${identity.provider}/${identity.org.toLowerCase()}/${identity.repo.toLowerCase()}#${identity.number}`;
}

/**
 * Automatic fork attachments belong to their source workspace. An explicit
 * attachment also belongs to its destination workspace, so an upstream checkout
 * can monitor a deliberately attached contribution without admitting other forks.
 */
export function pullRequestMatchesRepositoryKey(
  pr: PrSummary,
  repositoryKey: string | undefined,
): boolean {
  if (!repositoryKey) return false;
  const identity = resolvePullRequestIdentity(pr);
  const key = (repository: Pick<PrSummary, "provider" | "org" | "repo">): string =>
    [repository.provider, repository.org, repository.repo]
      .map((part) => part.trim().toLowerCase()).join("/");
  return key(identity.sourceRepository ?? identity) === repositoryKey
    || (pr.explicitlyAttached === true && key(identity) === repositoryKey);
}

/** Thread-local intent fields that live on an attachment, not provider status. */
export type PullRequestAttachmentIntent = Pick<PrSummary, "explicitlyAttached" | "autoFixOff">;

/**
 * The thread-local intent of one or more rows for the same PR, unioned. A
 * merge that rebuilds an attachment from provider status spreads this so the
 * thread's own choices survive the refresh.
 */
export function pullRequestAttachmentIntent(
  ...rows: Array<PullRequestAttachmentIntent | undefined>
): PullRequestAttachmentIntent {
  return {
    ...(rows.some((row) => row?.explicitlyAttached === true) ? { explicitlyAttached: true } : {}),
    ...(rows.some((row) => row?.autoFixOff === true) ? { autoFixOff: true } : {}),
  };
}

export type DirectorySummaryKind = "directory" | "workspace" | "unlinked";
/**
 * `attention` is the work-queue lens: threads with a live turn or waiting to
 * be reviewed. `drafts` is the other state lens: threads holding unsent
 * composer text on this machine. The remaining three are browsing lenses over
 * every thread.
 */
export type NavigationBrowseMode =
  | "attention"
  | "drafts"
  | "inbox"
  | "recents"
  | "directories";

export const NAVIGATION_BROWSE_MODES = [
  "attention",
  "drafts",
  "inbox",
  "recents",
  "directories",
] as const satisfies readonly NavigationBrowseMode[];

export const DEFAULT_NAVIGATION_BROWSE_MODE: NavigationBrowseMode = "inbox";

/**
 * One kind of Attention member: the rows of the Attention card, which an
 * operator can pick to narrow the lens to that kind alone. Each is the exact
 * predicate its count uses (`NavigationCounts`), so a narrowed list holds the
 * number its row showed:
 *
 * - `active`: a live turn, sub-agent or background task anywhere.
 * - `active-local` / `active-remote`: the same, split by whether the thread
 *   is a peer's (`federation.ref.target.scope === "remote"`). The card
 *   offers the split only while peer work is running.
 * - `review`: unread and idle. An unread thread that is still running
 *   counts as in progress, not as to review, here as in the counts.
 * - `approval`: waiting on an approval (command, file change, review, or
 *   empty-form MCP confirmation). Shown in the card only when non-zero.
 * - `input`: waiting on structured input (questionnaires or MCP form/URL
 *   elicitations). Shown in the card only when non-zero.
 * - `question`: has an open async operator question. Shown in the card only
 *   when non-zero.
 * - `failed`: has an unread turn failure. Shown in the card only when
 *   non-zero.
 * - `held`: a queued message waits on the operator (`queueHeld`). Held
 *   threads are Attention members even once read. Shown in the card only
 *   when non-zero.
 * - `delivery`: a Continue After delivery needs the operator's review
 *   (`dependencyReview`). Like `held`, such threads are Attention members
 *   even once read. Shown in the card only when non-zero.
 * - `blocked`: asks the operator to act while other threads wait
 *   (`dependencyBlocked`). Like `held`, such threads are Attention members
 *   even once read. Shown in the card only when non-zero.
 * - `waiting`: has an active Continue After registration
 *   (`dependencyWaiting`). Waiting adds no thread to Attention; on Attention
 *   it narrows to members that also wait. Shown in the card only when
 *   non-zero.
 *
 * The Directories lens filters by the same kinds (`NavigationThreadFilter`)
 * over every thread outside Settled, without the Attention membership test.
 */
export type NavigationAttentionScope =
  | "active"
  | "active-local"
  | "active-remote"
  | "review"
  | "approval"
  | "input"
  | "question"
  | "failed"
  | "held"
  | "delivery"
  | "blocked"
  | "waiting";

export const NAVIGATION_ATTENTION_SCOPES = [
  "active",
  "active-local",
  "active-remote",
  "review",
  "approval",
  "input",
  "question",
  "failed",
  "held",
  "delivery",
  "blocked",
  "waiting",
] as const satisfies readonly NavigationAttentionScope[];

export const NAVIGATION_GIT_FILTER_KINDS = [
  "uncommitted",
  "unpushed",
] as const;

export type NavigationGitFilterKind = (typeof NAVIGATION_GIT_FILTER_KINDS)[number];

/** Tri-state list for any facet: includes OR; excludes veto. */
export type NavigationTriList<K extends string = string> = {
  include?: K[];
  exclude?: K[];
};

/**
 * Window-local machine filter for the All Machines viewer (include-only).
 * Never sent to an owner: it decides which owners are queried.
 */
export type NavigationMachineFilter = {
  include?: FederationInstanceId[];
};

/**
 * Counts of ordinary non-settled threads by Git working-tree state on the
 * directory index. `unknown` counts threads without `gitWorkingState`.
 */
export type NavigationGitStateCounts = {
  uncommitted: number;
  unpushed: number;
  unknown: number;
};

/**
 * The Directories lens's thread filter: v2 tri-state `states`, `git` (working
 * tree), and `reactions` facets ANDed together (within a facet, includes OR
 * and excludes veto). Legacy `state` is still read (folded into
 * `states.include`) and written only to v1 owners. Each project lists only its
 * matching threads outside Settled, and a project with none is left out.
 * Window-local view state: never persisted, never federated as a preference.
 */
export type NavigationThreadFilter = {
  state?: NavigationAttentionScope;
  states?: NavigationTriList<NavigationAttentionScope>;
  git?: NavigationTriList<NavigationGitFilterKind>;
  reactions?: NavigationReactionFilter;
};

/**
 * The sidebar's emoji filter over a lens. With nothing listed every thread
 * passes. `include` shows only threads carrying at least one of its emoji
 * (OR), and `exclude` hides a thread carrying any of its emoji, winning over
 * `include`. An emoji is listed at most once across both. Window-local view
 * state: never persisted, never federated as a preference. Rules and
 * normalization live in `navigation-reaction-filter.ts`.
 */
export type NavigationReactionFilter = {
  include?: string[];
  exclude?: string[];
};

/** How many lens threads carry `emoji`, counted without the emoji filter. */
export type NavigationReactionFacet = {
  emoji: string;
  count: number;
};

/** At most this many emoji across `include` and `exclude`. */
export const NAVIGATION_REACTION_FILTER_MAX_EMOJI = 32;
/** One emoji, including skin tone and ZWJ sequences, fits in this many UTF-16 units. */
export const NAVIGATION_REACTION_MAX_LENGTH = 32;
/** A lens page reports at most this many facets, most-used first. */
export const NAVIGATION_REACTION_FACET_LIMIT = 64;

/**
 * Classifies a pending server request into the two grouped Attention wait
 * buckets: `"approval"` (command/file/review/MCP empty-form approvals) or
 * `"input"` (questionnaires and MCP form/URL elicitations). Matches
 * `operator-waits.ts` so counts and sidebar chips agree.
 */
export function classifyPendingServerRequestAttentionKind(
  request: AppServerPendingRequestNotification,
): "approval" | "input" {
  if (request.method === "item/tool/requestUserInput") {
    return "input";
  }
  if (request.method === "mcpServer/elicitation/request") {
    const mode = typeof request.params.mode === "string"
      ? request.params.mode.trim().toLowerCase()
      : "";
    if (mode === "url") {
      return "input";
    }
    const serverName = typeof request.params.serverName === "string"
      ? request.params.serverName.trim()
      : "";
    const meta = request.params._meta && typeof request.params._meta === "object"
      && !Array.isArray(request.params._meta)
      ? (request.params._meta as Record<string, unknown>)
      : undefined;
    const isComputerUsePrompt =
      serverName === "cua_repl" && meta?.connector_id === "computer-use";
    if (request.params.requestedSchema === undefined && isComputerUsePrompt) {
      return "approval";
    }
    const schema = request.params.requestedSchema
      && typeof request.params.requestedSchema === "object"
      && !Array.isArray(request.params.requestedSchema)
      ? (request.params.requestedSchema as Record<string, unknown>)
      : undefined;
    if (schema?.type === "object") {
      const properties = schema.properties
        && typeof schema.properties === "object"
        && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};
      if (Object.keys(properties).length === 0) {
        return "approval";
      }
    }
    return "input";
  }
  return "approval";
}

/**
 * Whether a queued turn waits on the operator: held for retry
 * (`manualReleaseRequired`), or paused by its owner with a reason (such as a
 * wake held while its project's forge activity is paused). A turn the
 * operator paused without a reason, or one waiting for a provider slot, is
 * not held: it sends once they resume it or the slot frees.
 */
export function isNavigationQueuedTurnHeld(
  turn: Pick<ThreadQueuedTurnSummary, "manualReleaseRequired" | "paused" | "holdReason">,
): boolean {
  return turn.manualReleaseRequired === true || (turn.paused === true && Boolean(turn.holdReason));
}

/**
 * The thread waits on the operator outside a turn: a held message, a
 * Continue After delivery to review, or a request other threads wait on.
 * Any makes it an Attention member, even once read and through Snooze, as
 * an approval does.
 */
export function navigationThreadWaitsOnOperator(
  thread: Pick<NavigationThreadSummary, "queueHeld" | "dependencyReview" | "dependencyBlocked">
    & { queuedTurns?: NavigationThreadSummary["queuedTurns"] },
): boolean {
  return thread.dependencyReview === true || thread.dependencyBlocked === true || navigationThreadQueueHeld(thread);
}

/** The row's own mark, or a full snapshot's queue, says a message is held. */
export function navigationThreadQueueHeld(
  thread: Pick<NavigationThreadSummary, "queueHeld"> & { queuedTurns?: NavigationThreadSummary["queuedTurns"] },
): boolean {
  return thread.queueHeld === true || (thread.queuedTurns?.some(isNavigationQueuedTurnHeld) ?? false);
}

/** Whether a thread has a recorded turn failure newer than its last-seen mark. */
export function navigationThreadHasUnreadTurnFailure(
  thread: Pick<NavigationThreadSummary, "lastTurnFailedAt" | "turnFailureLog" | "inbox">,
): boolean {
  const latestFailureAt = thread.lastTurnFailedAt
    ?? thread.turnFailureLog?.reduce((max, entry) => Math.max(max, entry.occurredAt), 0);
  return latestFailureAt !== undefined
    && latestFailureAt > 0
    && latestFailureAt > (thread.inbox.lastSeenAt ?? 0);
}

/** A live turn, a running sub-agent, or background tasks that outlived the turn. */
export function isNavigationThreadRunning(
  thread: Pick<NavigationThreadSummary, "threadStatus" | "hasActiveSubAgent" | "hasBackgroundTasks">,
): boolean {
  return thread.threadStatus === "active"
    || thread.hasActiveSubAgent === true
    || thread.hasBackgroundTasks === true;
}

/**
 * Whether an Attention member is of `scope`'s kind. The owner filters a
 * narrowed lens with it, and a viewer re-applies it to a page from an owner
 * that predates the field. Its predicates are the ones `NavigationCounts`
 * counts with, so a narrowed lens lists exactly the number the Attention
 * card showed beside the row that narrowed it.
 */
export function navigationThreadInAttentionScope(
  thread: Pick<
    NavigationThreadSummary,
    "threadStatus" | "hasActiveSubAgent" | "hasBackgroundTasks" | "inbox" | "federation"
    | "snoozedUntil" | "snoozedAt" | "settledAt" | "lastTurnFailedAt" | "turnFailureLog" | "hasOpenQuestion"
    | "queueHeld" | "dependencyWaiting" | "dependencyReview" | "dependencyBlocked"
  > & { queuedTurns?: NavigationThreadSummary["queuedTurns"] },
  scope: NavigationAttentionScope,
  options?: {
    now?: number;
    needsInput?: boolean;
    hasApproval?: boolean;
    hasInputRequest?: boolean;
    hasOpenQuestion?: boolean;
  },
): boolean {
  const running = isNavigationThreadRunning(thread);
  const hasApproval = options?.hasApproval === true;
  const hasInputRequest = options?.hasInputRequest === true;
  const hasOpenQuestion = options?.hasOpenQuestion === true || thread.hasOpenQuestion === true;
  const held = navigationThreadQueueHeld(thread);
  const delivery = thread.dependencyReview === true;
  const blocked = thread.dependencyBlocked === true;
  const waiting = thread.dependencyWaiting === true;
  const snoozed = options?.now !== undefined
    && thread.snoozedUntil !== undefined
    && Number.isFinite(thread.snoozedUntil)
    && options.now < thread.snoozedUntil
    && thread.settledAt === undefined;
  if (snoozed) {
    const latestFailureAt = thread.lastTurnFailedAt
      ?? thread.turnFailureLog?.reduce((max, entry) => Math.max(max, entry.occurredAt), 0);
    const failedBreakthrough = latestFailureAt !== undefined && latestFailureAt > 0
      && latestFailureAt >= (thread.snoozedAt ?? 0) && latestFailureAt > (thread.inbox.lastSeenAt ?? 0);
    const breaksThrough = options?.needsInput === true
      || hasApproval
      || hasInputRequest
      || hasOpenQuestion
      || held
      || delivery
      || blocked
      || failedBreakthrough;
    if (!breaksThrough) return false;
    switch (scope) {
      case "active":
        return running;
      case "active-local":
        return running && thread.federation?.ref.target.scope !== "remote";
      case "active-remote":
        return running && thread.federation?.ref.target.scope === "remote";
      case "review":
        return !running;
      case "approval":
        return hasApproval;
      case "input":
        return hasInputRequest;
      case "question":
        return hasOpenQuestion;
      case "failed":
        return failedBreakthrough;
      case "held":
        return held;
      case "delivery":
        return delivery;
      case "blocked":
        return blocked;
      case "waiting":
        return waiting;
    }
  }
  switch (scope) {
    case "active":
      return running;
    case "active-local":
      return running && thread.federation?.ref.target.scope !== "remote";
    case "active-remote":
      return running && thread.federation?.ref.target.scope === "remote";
    case "review":
      return !running && (thread.inbox.inInbox || options?.needsInput === true || hasApproval || hasInputRequest || held || delivery || blocked);
    case "approval":
      return hasApproval;
    case "input":
      return hasInputRequest;
    case "question":
      return hasOpenQuestion;
    case "failed":
      return navigationThreadHasUnreadTurnFailure(thread);
    case "held":
      return held;
    case "delivery":
      return delivery;
    case "blocked":
      return blocked;
    case "waiting":
      return waiting;
  }
}

/**
 * The one allowlist for a persisted / bridged lens value. Lives here rather
 * than in the desktop app because three processes decode it independently —
 * main (sqlite), preload (the pre-paint `additionalArguments` hint), and the
 * renderer — and a hand-copied list drifts: preload's copy silently omitted
 * `attention`, so an operator whose saved lens was Attention got Inbox on the
 * first paint and then a jump, which is the exact flicker the bootstrap hint
 * exists to prevent.
 */
export function normalizeNavigationBrowseMode(
  value: unknown,
): NavigationBrowseMode {
  return NAVIGATION_BROWSE_MODES.includes(value as NavigationBrowseMode)
    ? (value as NavigationBrowseMode)
    : DEFAULT_NAVIGATION_BROWSE_MODE;
}
export type LaunchpadWorkMode = "local" | "worktree";

/**
 * What a new worktree starts from when no base branch is named.
 * `current_branch` follows the project checkout, as the launchpad picker
 * does. `default_branch` skips it: that checkout's branch can hold another
 * thread's unpublished work.
 */
export type LaunchpadWorktreeBase = "current_branch" | "default_branch";

export type CodexEnvironmentOption = {
  id: string;
  name: string;
  sourcePath: string;
  setupScript?: string;
  cleanupScript?: string;
  /** Native Windows environments use PowerShell; absent preserves legacy POSIX execution. */
  shell?: "powershell";
  actions: CodexEnvironmentAction[];
};

export type NavigationLaunchpadDefaults = {
  backend: AppServerBackendKind;
  codexSkillProfileId?: string | null;
  /** Keeps a Codex endpoint selected even while its model is unset. */
  codexModelProviderId?: string;
  executionMode: ThreadExecutionMode;
  workMode?: LaunchpadWorkMode;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  acpRuntime?: BackendAcpSessionRuntimeState;
  providerSettings?: Partial<Record<string, NavigationLaunchpadProviderSettings>>;
};

/** The same provider identity used by the new-thread picker and Settings. */
export function navigationLaunchpadProviderKey(launchpad: Pick<NavigationLaunchpadDefaults, "backend" | "model" | "codexModelProviderId">): string {
  return launchpad.backend === "codex" && launchpad.codexModelProviderId
    ? codexModelProviderPickerValue(launchpad.codexModelProviderId)
    : providerPickerValue(launchpad.backend, launchpad.model);
}

export type NavigationLaunchpadProviderSettings = {
  codexSkillProfileId?: string | null;
  executionMode?: ThreadExecutionMode;
  model?: string;
  reasoningEffort?: string;
  reasoningEffortsByModel?: Record<string, string>;
  serviceTier?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  acpRuntime?: BackendAcpSessionRuntimeState;
  /** @deprecated Read only to migrate legacy provider-specific environment choices. */
  codexEnvironmentId?: string;
  /** @deprecated Environment execution target now belongs to the launchpad. */
  codexEnvironmentExecutionTarget?: CodexEnvironmentExecutionTarget;
  /** @deprecated Environment action now belongs to the launchpad. */
  codexEnvironmentActionId?: string;
};

const NAVIGATION_LAUNCHPAD_PROVIDER_SETTING_KEYS = [
  "codexSkillProfileId",
  "executionMode",
  "model",
  "reasoningEffort",
  "reasoningEffortsByModel",
  "serviceTier",
  "fastMode",
  "cyberAccessProgram",
  "acpRuntime",
] as const satisfies readonly (keyof NavigationLaunchpadProviderSettings)[];

/** Lift legacy environments and split backend-wide Codex settings by endpoint. */
function normalizeNavigationLaunchpadProviders<T extends NavigationLaunchpadDefaults>(launchpad: T): T {
  const active = launchpad.providerSettings?.[launchpad.backend];
  const environment = !("codexEnvironmentId" in launchpad) && active?.codexEnvironmentId
    ? {
        codexEnvironmentId: active.codexEnvironmentId,
        codexEnvironmentExecutionTarget: active.codexEnvironmentExecutionTarget,
        codexEnvironmentActionId: active.codexEnvironmentActionId,
      }
    : {};
  if (!launchpad.providerSettings) return launchpad;
  const providerSettings = Object.fromEntries(
    Object.entries(launchpad.providerSettings).map(([backend, settings]) => [
      backend, settings ? extractNavigationLaunchpadProviderSettings(settings) : settings,
    ]),
  );
  // Older snapshots kept every Codex or OpenCode endpoint in the backend-wide
  // bucket. Split per-model memory and move selected settings to their provider.
  for (const multiProviderBackend of ["codex", "acp:opencode"] as const) {
    const legacy = providerSettings[multiProviderBackend];
    if (!legacy) continue;
    const selectedKey = providerPickerValue(multiProviderBackend, legacy.model);
    const memories = new Map<string, Record<string, string>>();
    for (const [model, effort] of Object.entries(legacy.reasoningEffortsByModel ?? {})) {
      const key = providerPickerValue(multiProviderBackend, model);
      const memory = memories.get(key) ?? {};
      memory[model] = effort;
      memories.set(key, memory);
    }
    const selected = memories.size > 0
      ? { ...legacy, reasoningEffortsByModel: memories.get(selectedKey) }
      : legacy;
    if (selectedKey !== multiProviderBackend) {
      delete providerSettings[multiProviderBackend];
      providerSettings[selectedKey] = { ...selected, ...providerSettings[selectedKey] };
    } else {
      providerSettings[multiProviderBackend] = selected;
    }
    for (const [key, memory] of memories) {
      providerSettings[key] = {
        ...providerSettings[key],
        reasoningEffortsByModel: { ...memory, ...providerSettings[key]?.reasoningEffortsByModel },
      };
    }
  }
  return { ...launchpad, ...environment, providerSettings };
}

export function extractNavigationLaunchpadProviderSettings(
  source: Partial<NavigationLaunchpadDefaults>,
): NavigationLaunchpadProviderSettings {
  const settings: NavigationLaunchpadProviderSettings = {};
  const providerSource = source as Partial<NavigationLaunchpadProviderSettings>;
  for (const key of NAVIGATION_LAUNCHPAD_PROVIDER_SETTING_KEYS) {
    if (key in providerSource) {
      settings[key] = providerSource[key] as never;
    }
  }
  return settings;
}

function hasNavigationLaunchpadProviderSettingPatch(
  patch: Partial<NavigationLaunchpadDefaults>,
): boolean {
  return NAVIGATION_LAUNCHPAD_PROVIDER_SETTING_KEYS.some((key) => key in patch);
}

function mergeNavigationLaunchpadProviderSettings(
  current: NavigationLaunchpadProviderSettings,
  patch: NavigationLaunchpadProviderSettings,
): NavigationLaunchpadProviderSettings {
  const next: NavigationLaunchpadProviderSettings = { ...current };
  for (const key of NAVIGATION_LAUNCHPAD_PROVIDER_SETTING_KEYS) {
    if (key in patch) {
      const value = patch[key];
      if (value === undefined) {
        delete next[key];
      } else {
        next[key] = value as never;
      }
    }
  }
  return next;
}

function isEmptyNavigationLaunchpadProviderSettings(
  settings: NavigationLaunchpadProviderSettings | undefined,
): boolean {
  return !settings || Object.keys(settings).length === 0;
}

function normalizeReasoningEffortsByModel(
  map: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!map) {
    return undefined;
  }
  const entries = Object.entries(map).filter(
    (entry): entry is [string, string] =>
      typeof entry[0] === "string" &&
      entry[0].trim().length > 0 &&
      typeof entry[1] === "string" &&
      entry[1].trim().length > 0,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function applyNavigationLaunchpadModelReasoningMemory(
  current: NavigationLaunchpadProviderSettings,
  patch: NavigationLaunchpadProviderSettings,
): NavigationLaunchpadProviderSettings {
  const next = { ...patch };
  const selectedModel =
    typeof patch.model === "string" && patch.model.trim()
      ? patch.model
      : current.model;
  const currentMap = normalizeReasoningEffortsByModel(
    current.reasoningEffortsByModel,
  );
  const nextMap = currentMap ? { ...currentMap } : {};

  if ("model" in patch && !("reasoningEffort" in patch)) {
    const rememberedReasoning =
      typeof patch.model === "string" ? nextMap[patch.model] : undefined;
    if (rememberedReasoning) {
      next.reasoningEffort = rememberedReasoning;
    }
  }

  if ("reasoningEffort" in patch && selectedModel) {
    if (typeof patch.reasoningEffort === "string" && patch.reasoningEffort.trim()) {
      nextMap[selectedModel] = patch.reasoningEffort;
    } else {
      delete nextMap[selectedModel];
    }
  }

  if (
    Object.keys(nextMap).length > 0 ||
    current.reasoningEffortsByModel !== undefined ||
    "reasoningEffortsByModel" in patch
  ) {
    next.reasoningEffortsByModel = normalizeReasoningEffortsByModel(nextMap);
  }

  return next;
}

function seedNavigationLaunchpadProviderSettings<T extends NavigationLaunchpadDefaults>(
  launchpad: T,
): Partial<Record<string, NavigationLaunchpadProviderSettings>> {
  const providerSettings = { ...(launchpad.providerSettings ?? {}) };
  const key = navigationLaunchpadProviderKey(launchpad);
  const extracted = extractNavigationLaunchpadProviderSettings(launchpad);
  // Once `providerSettings` exists, top-level `executionMode` is a projection
  // unless `providerSettings[key]` already recorded an explicit choice OR the
  // top-level value differs from the built-in default (never silently escalate
  // an explicit lower top-level access mode like "default" or "auto").
  if (
    launchpad.providerSettings !== undefined
    && providerSettings[key]?.executionMode === undefined
    && extracted.executionMode === resolveDefaultLaunchpadExecutionMode(key)
  ) {
    delete extracted.executionMode;
  }
  providerSettings[key] = mergeNavigationLaunchpadProviderSettings(
    providerSettings[key] ?? {},
    extracted,
  );
  return providerSettings;
}

/**
 * Providers whose new threads start with Full Access when nothing else says
 * otherwise. Other providers (Kimi, OpenCode, Gemini, or agents with their own
 * native mode selector) keep Default Access.
 */
const FULL_ACCESS_DEFAULT_BACKENDS: ReadonlySet<AppServerBackendKind> = new Set([
  "codex",
  "claude",
  "acp:antigravity",
  "acp:grok",
]);

/** Whether Settings offers an access default for this provider. */
export function supportsProviderExecutionModeDefault(
  backend: AppServerBackendKind,
): boolean {
  return FULL_ACCESS_DEFAULT_BACKENDS.has(backend);
}

/**
 * Access for a new thread when its launchpad has none saved for the provider:
 * exact provider-picker override from Settings, then base backend override
 * (so custom Codex model providers inherit Codex's access choice unless they
 * set their own), then Full Access for supported providers, else Default Access.
 */
export function resolveDefaultLaunchpadExecutionMode(
  backend: string,
  providerDefaults?: Record<string, Pick<DesktopProviderModelDefaults, "executionMode">>,
): ThreadExecutionMode {
  const base = parseProviderPickerValue(backend).backend;
  if (!supportsProviderExecutionModeDefault(base)) return "default";
  return (
    providerDefaults?.[backend]?.executionMode
    ?? providerDefaults?.[base]?.executionMode
    ?? "full-access"
  );
}

function clearNavigationLaunchpadProviderFields<T extends NavigationLaunchpadDefaults>(
  launchpad: T,
): T {
  return {
    ...launchpad,
    codexModelProviderId: undefined,
    codexSkillProfileId: undefined,
    // Unset, not "default": the projection then resolves the new provider's
    // own default instead of carrying this one's access across.
    executionMode: undefined as unknown as ThreadExecutionMode,
    model: undefined,
    reasoningEffort: undefined,
    serviceTier: undefined,
    fastMode: undefined,
    cyberAccessProgram: undefined,
    acpRuntime: undefined,
  };
}

export function projectNavigationLaunchpadProviderSettings<
  T extends NavigationLaunchpadDefaults,
>(
  launchpad: T,
  providerDefaults?: Record<string, Pick<DesktopProviderModelDefaults, "executionMode">>,
): T {
  const hasExplicitProviderMap = launchpad.providerSettings !== undefined;
  launchpad = normalizeNavigationLaunchpadProviders(launchpad);
  const legacySettings = extractNavigationLaunchpadProviderSettings(launchpad);
  const key = navigationLaunchpadProviderKey(launchpad);
  const providerSettings = launchpad.providerSettings?.[key];
  if (
    hasExplicitProviderMap
    && providerSettings?.executionMode === undefined
    && legacySettings.executionMode === resolveDefaultLaunchpadExecutionMode(key)
  ) {
    delete legacySettings.executionMode;
  }
  const settings = {
    ...legacySettings,
    ...(providerSettings ?? {}),
  };
  return {
    ...launchpad,
    codexModelProviderId: launchpad.backend === "codex"
      ? parseProviderPickerValue(key).codexModelProviderId
      : undefined,
    codexSkillProfileId: launchpad.backend === "codex" ? settings.codexSkillProfileId : undefined,
    executionMode:
      settings.executionMode
      ?? resolveDefaultLaunchpadExecutionMode(key, providerDefaults),
    model: settings.model,
    reasoningEffort: settings.reasoningEffort,
    serviceTier: settings.serviceTier,
    fastMode: settings.fastMode,
    cyberAccessProgram: settings.cyberAccessProgram,
    acpRuntime: settings.acpRuntime,
  };
}

export function applyNavigationLaunchpadProviderSettingsPatch<
  T extends NavigationLaunchpadDefaults,
>(
  launchpad: T,
  patch: Partial<T>,
  providerDefaults?: Record<string, Pick<DesktopProviderModelDefaults, "executionMode">>,
): T {
  launchpad = normalizeNavigationLaunchpadProviders(launchpad);
  const providerPatch = extractNavigationLaunchpadProviderSettings(patch);
  const backend = patch.backend ?? launchpad.backend;
  const providerSettings = seedNavigationLaunchpadProviderSettings(launchpad);
  const codexModelProviderId = backend !== "codex" ? undefined
    : "codexModelProviderId" in patch ? patch.codexModelProviderId
    : patch.model ? codexProviderIdOfModel(patch.model)
    : backend === launchpad.backend ? launchpad.codexModelProviderId ?? codexProviderIdOfModel(launchpad.model)
    : undefined;
  const openCodeModel = backend !== "acp:opencode" ? undefined
    : "model" in patch ? patch.model
    : backend === launchpad.backend ? launchpad.model
    : undefined;
  const providerKey = navigationLaunchpadProviderKey({ backend, codexModelProviderId, model: openCodeModel });
  const switched = providerKey !== navigationLaunchpadProviderKey(launchpad);

  if (hasNavigationLaunchpadProviderSettingPatch(patch)) {
    const currentProviderSettings = providerSettings[providerKey] ?? {};
    const normalizedProviderPatch = applyNavigationLaunchpadModelReasoningMemory(
      currentProviderSettings,
      providerPatch,
    );
    providerSettings[providerKey] = mergeNavigationLaunchpadProviderSettings(
      currentProviderSettings,
      normalizedProviderPatch,
    );
    if (isEmptyNavigationLaunchpadProviderSettings(providerSettings[providerKey])) {
      delete providerSettings[providerKey];
    }
  }

  const base =
    !switched
      ? { ...launchpad, ...patch, codexModelProviderId, providerSettings }
      : {
          ...clearNavigationLaunchpadProviderFields(launchpad),
          ...patch,
          backend,
          codexModelProviderId,
          providerSettings,
        };
  return projectNavigationLaunchpadProviderSettings(base as T, providerDefaults);
}

/** Carry an explicit model choice from a viewer's draft to the instance that runs it. */
export function applyLaunchpadDraftSettingsPatch(
  draft: NavigationLaunchpadDraft,
  patch: Partial<NavigationLaunchpadDraft>,
  rememberModelSettings?: boolean,
  providerDefaults?: Record<string, Pick<DesktopProviderModelDefaults, "executionMode">>,
): NavigationLaunchpadDraft {
  const next = applyNavigationLaunchpadProviderSettingsPatch(draft, patch, providerDefaults);
  if ("model" in patch || "reasoningEffort" in patch) {
    return {
      ...next,
      pendingModelPreference: rememberModelSettings ? {
        provider: navigationLaunchpadProviderKey(next),
        model: next.model,
        reasoningEffort: next.reasoningEffort,
      } : undefined,
    };
  }
  if (navigationLaunchpadProviderKey(next) !== navigationLaunchpadProviderKey(draft)) {
    return { ...next, pendingModelPreference: undefined };
  }
  return next;
}

/**
 * Apply a defaults patch whose provider settings belong to `provider`. They
 * are filed under that provider while the defaults keep their own, unless
 * the patch names a backend. Without this, a patch with no backend lands
 * under whichever provider the defaults hold.
 */
export function applyNavigationLaunchpadDefaultsPatch<
  T extends NavigationLaunchpadDefaults,
>(defaults: T, patch: Partial<T>, provider: string): T {
  const normalizedDefaults = normalizeNavigationLaunchpadProviders(defaults);
  const originalKey = navigationLaunchpadProviderKey(normalizedDefaults);
  if (patch.backend !== undefined || provider === originalKey) {
    return applyNavigationLaunchpadProviderSettingsPatch(normalizedDefaults, patch);
  }
  const providerSettings = seedNavigationLaunchpadProviderSettings(normalizedDefaults);
  if (hasNavigationLaunchpadProviderSettingPatch(patch)) {
    const providerPatch = extractNavigationLaunchpadProviderSettings(patch);
    const currentProviderSettings = providerSettings[provider] ?? {};
    const normalizedProviderPatch = applyNavigationLaunchpadModelReasoningMemory(
      currentProviderSettings,
      providerPatch,
    );
    providerSettings[provider] = mergeNavigationLaunchpadProviderSettings(
      currentProviderSettings,
      normalizedProviderPatch,
    );
    if (isEmptyNavigationLaunchpadProviderSettings(providerSettings[provider])) {
      delete providerSettings[provider];
    }
  }
  const nonProviderPatch: Partial<T> = { ...patch };
  for (const key of NAVIGATION_LAUNCHPAD_PROVIDER_SETTING_KEYS) {
    delete (nonProviderPatch as Record<string, unknown>)[key];
  }
  delete nonProviderPatch.providerSettings;
  return projectNavigationLaunchpadProviderSettings({
    ...normalizedDefaults,
    ...nonProviderPatch,
    providerSettings,
  });
}

export function changedProviderModelDefaultBackends(
  previous: Record<string, DesktopProviderModelDefaults>,
  next: Record<string, DesktopProviderModelDefaults>,
): string[] {
  return [...new Set([
    ...Object.keys(previous),
    ...Object.keys(next),
  ])].filter((backend) => {
    const before = previous[backend];
    const after = next[backend];
    return before?.model !== after?.model
      || before?.reasoningEffortsByModel[before.model ?? ""]
        !== after?.reasoningEffortsByModel[after.model ?? ""];
  });
}

/** Replace only provider model choices; retain the launchpad's unsent content. */
export function applyNavigationLaunchpadProviderModelDefaults<T extends NavigationLaunchpadDefaults>(
  value: T,
  defaults: Record<string, DesktopProviderModelDefaults>,
  changedBackends: string[],
  includeAll = false,
): T {
  const relevantBackends = changedBackends.filter((backend) =>
    includeAll
    || navigationLaunchpadProviderKey(value) === backend
    || value.providerSettings?.[backend] !== undefined
  );
  if (relevantBackends.length === 0) return value;
  const seeded = applyNavigationLaunchpadProviderSettingsPatch(value, {});
  const providerSettings = { ...seeded.providerSettings };
  for (const backend of relevantBackends) {
    const preference = defaults[backend];
    providerSettings[backend] = {
      ...providerSettings[backend],
      model: preference?.model,
      reasoningEffort: preference?.reasoningEffortsByModel[preference.model ?? ""],
      reasoningEffortsByModel: preference?.reasoningEffortsByModel,
    };
  }
  return projectNavigationLaunchpadProviderSettings({ ...seeded, providerSettings });
}

export function changedProviderExecutionModeDefaultBackends(
  previous: Record<string, DesktopProviderModelDefaults>,
  next: Record<string, DesktopProviderModelDefaults>,
): string[] {
  return [...new Set([
    ...Object.keys(previous),
    ...Object.keys(next),
  ])].filter((backend) =>
    supportsProviderExecutionModeDefault(parseProviderPickerValue(backend).backend)
    && (
      previous[backend]?.executionMode !== next[backend]?.executionMode
      || resolveDefaultLaunchpadExecutionMode(backend, previous)
        !== resolveDefaultLaunchpadExecutionMode(backend, next)
    )
  );
}

/**
 * Replace only the access choice for each changed provider, as a model
 * default change does; the launchpad's model, prompt, and other providers
 * stay as they were.
 */
export function applyNavigationLaunchpadProviderExecutionModeDefaults<
  T extends NavigationLaunchpadDefaults,
>(
  value: T,
  defaults: Record<string, DesktopProviderModelDefaults>,
  changedBackends: string[],
  includeAll = false,
): T {
  const relevantBackends = changedBackends.filter((backend) =>
    includeAll
    || navigationLaunchpadProviderKey(value) === backend
    || value.providerSettings?.[backend] !== undefined
  );
  if (relevantBackends.length === 0) return value;
  const seeded = applyNavigationLaunchpadProviderSettingsPatch(value, {});
  const providerSettings = { ...seeded.providerSettings };
  for (const backend of relevantBackends) {
    providerSettings[backend] = {
      ...providerSettings[backend],
      executionMode: resolveDefaultLaunchpadExecutionMode(backend, defaults),
    };
  }
  return projectNavigationLaunchpadProviderSettings({ ...seeded, providerSettings }, defaults);
}

/**
 * Legacy helper retained for compatibility. Before Auto became the default, an
 * unset access projected to "default" and was saved as if chosen. Only forgets
 * saved "default" values for Codex and Claude (never widens to other backends).
 * Returns the input unchanged when nothing applies.
 */
const LEGACY_AUTO_MIGRATION_BACKENDS: ReadonlySet<string> = new Set([
  "codex",
  "claude",
]);

export function forgetLegacyDefaultLaunchpadExecutionModes<
  T extends NavigationLaunchpadDefaults,
>(value: T): T {
  let changed = false;
  let providerSettings = value.providerSettings;
  for (const [backend, settings] of Object.entries(value.providerSettings ?? {})) {
    if (
      !LEGACY_AUTO_MIGRATION_BACKENDS.has(backend)
      || settings?.executionMode !== "default"
    ) {
      continue;
    }
    const { executionMode: _executionMode, ...rest } = settings;
    providerSettings = { ...providerSettings };
    if (Object.keys(rest).length > 0) {
      providerSettings[backend as AppServerBackendKind] = rest;
    } else {
      delete providerSettings[backend as AppServerBackendKind];
    }
    changed = true;
  }
  const clearTopLevel =
    LEGACY_AUTO_MIGRATION_BACKENDS.has(value.backend)
    && value.executionMode === "default";
  if (!changed && !clearTopLevel) return value;
  const next = {
    ...value,
    ...(clearTopLevel
      ? { executionMode: undefined as unknown as ThreadExecutionMode }
      : {}),
  };
  if (providerSettings && Object.keys(providerSettings).length > 0) {
    next.providerSettings = providerSettings;
  } else {
    delete next.providerSettings;
  }
  return projectNavigationLaunchpadProviderSettings(next);
}

export type NavigationLaunchpadDraft = NavigationLaunchpadDefaults & {
  /** Identifies the edit across an optimistic submission and its asynchronous owner save. */
  draftEditId?: string;
  directoryKey: string;
  directoryKind: DirectorySummaryKind;
  directoryLabel: string;
  directoryPath?: string;
  /**
   * Tiptap JSON document for the rich-text composer. When present, the
   * renderer restores the editor state directly instead of re-parsing
   * `prompt` as markdown — round-tripping markdown is lossy for inline
   * marks and creates phantom blank lines for empty paragraphs.
   */
  editorDocument?: Record<string, unknown>;
  imageAttachments?: NavigationLaunchpadImageAttachment[];
  fileAttachments?: NavigationLaunchpadFileAttachment[];
  /**
   * Creates the materialized thread as an Agent. This is launchpad-specific
   * rather than a sticky provider default: ordinary threads remain the
   * default for each new draft.
   */
  agent?: NavigationLaunchpadAgent;
  /** The saved preset copied into this draft, if any. Never part of an Agent thread. */
  agentPresetId?: string;
  /** This MCP selection belongs to the unsent Agent setup, including Custom. */
  agentDraftMcpSelection?: true;
  /** MCP connections selected for the thread created from this launchpad. */
  mcpConnectionIds?: string[];
  /**
   * True while `mcpConnectionIds` is exactly what the connections marked
   * "Select for new threads" seeded, and the operator has not edited it.
   *
   * Drafts outlive a visit -- one per directory, kept until it is sent -- so
   * without this a default set once would freeze into every draft it touched,
   * and a later change in Settings would reach none of them. While it is true
   * the draft is re-seeded each time it is opened; any edit to the selection
   * clears it, and from then on the selection is the operator's.
   */
  mcpConnectionIdsFromDefaults?: boolean;
  /**
   * Whether the backend's own configured MCP servers stay available to the
   * thread. Undefined means yes. Only Codex can honor `false`; see
   * `SetThreadMcpConnectionsRequest`.
   */
  mcpProviderServersEnabled?: boolean;
  prompt: string;
  registeredAt?: number;
  /** A removed directory may retain its draft for recovery without advertising a project. */
  hiddenFromDirectoryList?: true;
  settingsTouchedAt?: number;
  /**
   * Viewer-local fingerprint of the owning instance's sticky launchpad settings
   * when this peer draft last synced from it. Lets a viewer with no unsent text
   * refresh when the owner's sticky state moves forward, without comparing wall
   * clocks across machines.
   */
  syncedOwnerSettingsKey?: string;
  /** The viewer explicitly picked a model or effort to remember after an accepted peer launch. */
  pendingModelPreference?: { provider: string; model?: string; reasoningEffort?: string };
  /** Explicit messaging `/new` override for this project. */
  messagingToolUpdateMode?: MessagingToolUpdateMode;
  /**
   * Saved Auto-fix PR choice for this launchpad. New launchpads seed this from
   * the profile default so a later profile-default change does not silently
   * rewrite a launchpad the operator has already configured.
   */
  prAutoDispatchEnabled?: boolean;
  /**
   * Token Miser choice for the thread created from this launchpad. Absent
   * follows the profile setting; true/false creates an explicit thread
   * override before the first turn starts.
   */
  tokenMiserEnabled?: boolean;
  workMode: LaunchpadWorkMode;
  branchName?: string;
  /** Instance that owns the thread this viewer-side launchpad will create. */
  federationTarget?: FederationTarget;
  parentThreadId?: string;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: FederationInstanceId;
  parentThreadTitle?: string;
  /**
   * The thread card this launchpad was spawned from. May differ from
   * `parentThreadId`: forking/sub-threading a child re-parents the new thread to
   * the group root (`parentThreadId`), but the new thread is inserted directly
   * below this source card and the source card renders as the orange "composing"
   * highlight. Undefined for the plain directory new-thread launchpad.
   */
  sourceThreadId?: string;
  codexEnvironmentId?: string;
  codexEnvironmentExecutionTarget?: CodexEnvironmentExecutionTarget;
  /**
   * @deprecated Environment setup execution is config-driven from the selected
   * environment's setup script. This field is kept only so old persisted
   * launchpad rows can deserialize.
   */
  codexEnvironmentSetupEnabled?: boolean;
  codexEnvironmentActionId?: string;
  codexEnvironmentOptions?: CodexEnvironmentOption[];
  createdAt: number;
  updatedAt: number;
};

export type NavigationLaunchpadImageAttachment = {
  originalInput?: Extract<AppServerTurnInputItem, { type: "image" | "localImage" }>;
  id: string;
  height?: number;
  name: string;
  size: number;
  type: string;
  url: string;
  width?: number;
};

/**
 * A file referenced by path from the composer's attachment tray
 * (drag-and-drop or the "+ Add file…" picker). Path-only by design —
 * contents are never captured; the outgoing text carries a
 * `[@label](~/path)` reference the agent reads itself.
 */
export type NavigationLaunchpadFileAttachment = {
  originalInput?: Extract<AppServerTurnInputItem, { type: "file" | "localFile" }>;
  id: string;
  /** Display label, normally the file's basename. */
  label: string;
  /** Absolute on-disk path. */
  path: string;
};

/**
 * Per-branch metadata for the composer branch picker. `branches` carries the
 * recency-ordered names for back-compat; `branchDetails` carries the same
 * branches (same order) enriched with the data the picker renders.
 */
export type NavigationGitBranchDetail = {
  name: string;
  /** Last commit time on the branch tip, in unix seconds. */
  lastCommitAt?: number;
  /**
   * Checked out by a worktree other than the current one. The current branch
   * reports `currentBranch` instead of `inUse` so the picker can show a
   * distinct "current" affordance.
   */
  inUse?: boolean;
};

export type NavigationGitCommitSummary = {
  sha: string;
  shortSha: string;
  /** Commit time in unix seconds. */
  committedAt?: number;
  subject: string;
};

export type NavigationDirectoryGitStatus = {
  currentBranch?: string;
  defaultBranch?: string;
  upstreamBranch?: string;
  /** Reported when the selected checkout has an unborn HEAD. */
  worktreeCreationAvailable?: boolean;
  worktreeCreationUnavailableReason?: string;
  ahead?: number;
  behind?: number;
  branches?: string[];
  branchDetails?: NavigationGitBranchDetail[];
  /** Candidate refs for creating a new worktree base. Includes local branches and remote-tracking refs. */
  baseBranches?: string[];
  baseBranchDetails?: NavigationGitBranchDetail[];
  /** Most recent commits on the checked-out branch, newest first. */
  recentCommits?: NavigationGitCommitSummary[];
  handoffBranches?: string[];
  /**
   * `remote.origin.url`, normalized by `normalizeGitOriginUrl` to
   * `host/owner/repo`.
   *
   * The one thing about a checkout that is the same on every machine. A
   * directory is identified everywhere else by its absolute path, which
   * is correct for a per-machine lens and useless for a fleet-wide one —
   * the Star Map's Projects lens drew the same repo once per machine, and
   * twice on a machine holding two clones. Absent for a checkout with no
   * origin, and for a directory that is not a Git repository at all.
   */
  originRepository?: string;
  /** Normalized fetch remote repositories, including origin, for fork/upstream matching. */
  remoteRepositories?: string[];
  syncState?:
    | "in-sync"
    | "ahead"
    | "behind"
    | "diverged"
    | "untracked"
    | "status-unavailable";
  /** True when the local directory path no longer exists on disk. */
  directoryMissing?: boolean;
  statusUnavailableReason?: string;
};

export type ProjectCheckoutGroup = {
  preferredPath: string;
  paths: string[];
  repositoryKey?: string;
};

export type ProjectPathRedirect = {
  /** Canonical previous project checkout path that was moved or relinked. */
  fromPath: string;
  /** Canonical destination project checkout path. */
  toPath: string;
  /** Epoch ms when the move or relink was recorded. */
  movedAt: number;
  /** Normalized repository identity when known. */
  repositoryKey?: string;
};

export type MoveProjectBlockerCode =
  | "active-turn"
  | "running-environment"
  | "locked-thread"
  | "source-is-worktree"
  | "source-missing-for-move"
  | "target-exists-for-move"
  | "target-missing-for-relink"
  | "target-inside-source"
  | "same-path"
  | "target-not-git-repo";

export type MoveProjectBlocker = {
  code: MoveProjectBlockerCode;
  message: string;
  threadId?: string;
  threadTitle?: string;
};

export type MoveProjectSuggestedTarget = {
  path: string;
  label: string;
  repositoryKey?: string;
};

export type MoveProjectPreflightRequest = {
  sourcePath: string;
  targetPath?: string;
  mode?: "move" | "relink";
};

export type MoveProjectPreflightResponse = {
  sourcePath: string;
  sourceExists: boolean;
  sourceIsGitRepo: boolean;
  sourceIsWorktree: boolean;
  repositoryKey?: string;
  suggestedTargets: MoveProjectSuggestedTarget[];
  activeMainCheckoutThreadCount: number;
  worktreeThreadCount: number;
  settledThreadCount: number;
  archivedOrHibernatedSnapshotCount: number;
  linkedWorktreePaths: string[];
  blockers: MoveProjectBlocker[];
  canProceed: boolean;
};

export type MoveProjectRequest = {
  sourcePath: string;
  targetPath: string;
  mode: "move" | "relink";
};

export type MoveProjectResponse = {
  sourcePath: string;
  targetPath: string;
  mode: "move" | "relink";
  movedOnDisk: boolean;
  repairedWorktreePaths: string[];
  movedMainCheckoutThreads: number;
  skippedThreads: Array<{
    threadId: string;
    title?: string;
    reason: string;
  }>;
  updatedSnapshots: number;
  warnings: string[];
};

export type SetProjectCheckoutGroupRequest = {
  /** The checkout by which the editor opened the group. */
  projectPath: string;
  /** The group as shown when the editor opened, empty for an ungrouped checkout. */
  previousPaths: string[];
  group: ProjectCheckoutGroup;
};

export type NavigationCheckoutProject = {
  key: string;
  label: string;
  repositoryKey?: string;
};

export type NavigationDirectorySummary = {
  key: string;
  kind: DirectorySummaryKind;
  label: string;
  path?: string;
  /** Explicitly grouped checkout roots. The row path is the preferred checkout. */
  checkoutPaths?: string[];
  /** Local filesystem-verified spellings folded into this owner project. */
  caseAliasKeys?: string[];
  /**
   * The row was derived from a mounted remote thread, but this viewer has not
   * registered a matching local checkout yet. The Directories lens keeps the
   * thread discoverable under this placeholder while suppressing actions that
   * require a local path. Registering the project replaces the placeholder on
   * the next snapshot.
   */
  localAvailability?: "unconfigured";
  /**
   * Placeholder rows only: the repository of the peer checkout the row
   * stands for, from the remote thread's linked directory. A local checkout
   * reports its own through `gitStatus` instead.
   */
  repositoryKey?: string;
  repositoryKeys?: string[];
  threadKeys: string[];
  needsAttentionCount: number;
  latestUpdatedAt?: number;
  gitStatus?: NavigationDirectoryGitStatus;
  /** Owner sample time, independent of the index page's observation. */
  gitStatusFetchedAt?: number;
  launchpad?: NavigationLaunchpadDraft;
  /**
   * User-curated position in the pinned section of the Directories
   * lens. Lower numeric ranks (parsed from the string) sort first;
   * undefined means unpinned. Only `kind: "directory"` summaries can
   * carry a `pinnedRank` — the synthesized `workspace` and `unlinked`
   * pseudo-directories are filtered at both the snapshot builder
   * (`buildDirectorySummaries`) and the IPC handler
   * (`setDirectoryPin`) so this field stays meaningful.
   */
  pinnedRank?: string;
  /**
   * Sticky per-directory preference for hiding the unpinned
   * "Unpinned" section while keeping pinned threads visible.
   */
  directoryThreadsCollapsed?: boolean;
  /** The Settled section's fold. Absent means folded. */
  settledCollapsed?: boolean;
  /** The Snoozed section's fold. Absent means folded. */
  snoozedCollapsed?: boolean;
  /**
   * The owner's Forge Automation for this project. Absent means the
   * defaults. A peer window's rows carry what the peer stored, and so does a
   * placeholder row with a `peerProject`. Other placeholder rows never
   * carry it.
   */
  forgeAutomation?: ProjectForgeAutomation;
  /** See `NavigationDirectoryRow.peerProject`. */
  peerProject?: NavigationPeerProject;
};

/**
 * The one peer project a placeholder row stands for: every thread under the
 * row lives in that project on that peer. Forge Automation changes for the
 * row go to `target`, naming the project by the owner's own `directoryKey`.
 */
export type NavigationPeerProject = {
  target: FederationRemoteTarget;
  directoryKey: string;
};

/** The owner's Directories project a thread row is filed under. */
export type NavigationRowHomeProject = {
  /** The owner's `directory:<path>` key. */
  directoryKey: string;
  /** The project's Forge Automation. Absent means the defaults. */
  forgeAutomation?: ProjectForgeAutomation;
};

/** Owner hashes of the current repository identity and compact directory descriptor. */
export type NavigationDirectoryGitRevisions = { version: 1; repository: string; descriptor: string };
/** Complete dependencies of the collection, including off-page rows. */
export type NavigationDirectoryGitProof = {
  readonly version: 1;
  readonly directories: readonly (readonly [key: string, revision: string])[];
};

export type NavigationDirectoryGitStatusUpdatedNotification = {
  method: "navigation/directoryGitStatus/updated";
  params: {
    directoryKey: string;
    gitStatus: NavigationDirectoryGitStatus | null;
    fetchedAt: number;
    directoryGitRevisions?: NavigationDirectoryGitRevisions;
  };
};

/**
 * Live update for a thread's per-worktree git working state (the
 * dirty/unpushed thread-row chips). Keyed by the thread's working
 * directory (`projectKey` — the worktree path for worktree threads,
 * the checkout path for local threads), so every thread that shares
 * that working directory refreshes together. Published by the main
 * process whenever the background working-state probe lands a fresh
 * result or invalidates a worktree after a git-mutating turn, so chips
 * update without waiting for the next navigation snapshot re-fetch.
 * Mirrors `navigation/directoryGitStatus/updated` for the per-repo
 * directory status row.
 */
export type NavigationThreadGitWorkingStateUpdatedNotification = {
  method: "navigation/threadGitWorkingState/updated";
  params: {
    /** Thread working directory the state was probed for. */
    worktreePath: string;
    gitWorkingState: ThreadGitWorkingState | null;
    fetchedAt: number;
  };
};

export type RefreshThreadGitWorkingStateRequest = {
  backend: AppServerBackendKind;
  threadId: string;
  /** User inspection bypasses cache freshness; scheduled focus refreshes do not. */
  trigger: "scheduled" | "user";
  /**
   * Route the refresh to the instance that owns the thread's worktree. The
   * owner's Git info store applies its own cache and user-refresh budget.
   */
  federationTarget?: FederationTarget;
};

/** What a viewer sends to the owner: no onward routing target. */
export type RefreshOwnedThreadGitWorkingStateRequest = Omit<
  RefreshThreadGitWorkingStateRequest,
  "federationTarget"
>;

export type RefreshThreadGitWorkingStateResponse = {
  scheduled: boolean;
};

export type RefreshDirectoryGitStatusesRequest = {
  directoryKeys: string[];
  /** Route filesystem inspection to the instance that owns these directories. */
  federationTarget?: FederationTarget;
  force?: boolean;
};

export type RefreshDirectoryGitStatusesResponse = {
  scheduledCount: number;
};

/**
 * One accumulated edited-file group to resolve git commit state for. `key`
 * is the rail's stable group key; `paths` are the absolute file paths the
 * group edited.
 */
export type EditGroupCommitInput = {
  key: string;
  paths: string[];
};

/**
 * Live Git state for an edited-file group, resolved against the worktree
 * rather than the agent's command transcript. A group is `committed` when none
 * of its files still have uncommitted working-tree changes; `commitSha` is the
 * most recent commit touching those files, and `pushed` reflects whether that
 * commit is reachable from any remote ref (omitted when it can't be told).
 * This is a current file-state hint, not turn-to-commit provenance.
 */
export type EditGroupCommitState = {
  committed: boolean;
  commitSha?: string;
  shortSha?: string;
  pushed?: boolean;
  /**
   * Absolute paths in this group that git ignores (matched by `.gitignore` /
   * excludes). Such files never enter a commit, so the group can read
   * `committed`/`pushed` from its tracked files while these are flagged
   * separately — a per-file "ignored" chip plus a group-level count — so a
   * `.gitignore`'d file isn't silently implied to be committed.
   */
  ignoredPaths?: string[];
};

export type ResolveEditCommitStatesRequest = {
  worktreePath: string;
  groups: EditGroupCommitInput[];
};

export type ResolveEditCommitStatesResponse = {
  states: Record<string, EditGroupCommitState>;
};

export type WorktreeOtherChangeStatus =
  | "added"
  | "copied"
  | "deleted"
  | "modified"
  | "renamed"
  | "typechange"
  | "untracked"
  | "unknown";

export type WorktreeOtherChangeEntry = {
  path: string;
  repoPath: string;
  status: WorktreeOtherChangeStatus;
  staged: boolean;
  unstaged: boolean;
  binary?: boolean;
  sizeBytes?: number;
  additions?: number;
  removals?: number;
};

export type ListWorktreeOtherChangesRequest = {
  worktreePath: string;
  /** Absolute paths already represented by agent-turn edit groups. */
  excludePaths?: string[];
  /** Bounded by the main process; callers can request a smaller cap. */
  maxFiles?: number;
};

export type ListWorktreeOtherChangesResponse = {
  changes: WorktreeOtherChangeEntry[];
  totalChanges: number;
  truncated: boolean;
  maxFiles: number;
};

export type GetWorktreeOtherChangeDiffRequest = {
  worktreePath: string;
  path: string;
  /** Bounded by the main process; callers can request a smaller cap. */
  maxBytes?: number;
};

export type GetWorktreeOtherChangeDiffResponse = {
  detail?: AppServerThreadActivityDetail;
};

export type WorktreeUnpublishedCommitFile = {
  path: string;
  repoPath: string;
  binary?: boolean;
  additions?: number;
  removals?: number;
};

export type WorktreeUnpublishedCommit = {
  sha: string;
  shortSha: string;
  subject: string;
  committedAt?: number;
  files: WorktreeUnpublishedCommitFile[];
  totalFiles: number;
  filesTruncated: boolean;
  additions: number;
  removals: number;
};

export type ListWorktreeUnpublishedCommitsRequest = {
  /** Owning thread identity; required when `federationTarget` is remote. */
  backend?: AppServerBackendKind;
  threadId?: ThreadIdentifier;
  federationTarget?: FederationTarget;
  worktreePath: string;
  /** Bounded by the main process; callers can request a smaller cap. */
  maxCommits?: number;
  /** Bounded per commit by the main process. */
  maxFilesPerCommit?: number;
};

export type ListWorktreeUnpublishedCommitsResponse = {
  commits: WorktreeUnpublishedCommit[];
  totalCommits: number;
  truncated: boolean;
  maxCommits: number;
  maxFilesPerCommit: number;
};

export type GetWorktreeUnpublishedCommitDiffRequest = {
  /** Owning thread identity; required when `federationTarget` is remote. */
  backend?: AppServerBackendKind;
  threadId?: ThreadIdentifier;
  federationTarget?: FederationTarget;
  worktreePath: string;
  commitSha: string;
  path: string;
  /** Bounded by the main process; callers can request a smaller cap. */
  maxBytes?: number;
};

export type GetWorktreeUnpublishedCommitDiffResponse = {
  detail?: AppServerThreadActivityDetail;
};

/** Which revision of a worktree file to read image bytes from. */
export type WorktreeImageRevision =
  | { kind: "worktree" }
  | { kind: "head" }
  | { kind: "commit"; sha: string }
  /** The commit's first parent: the "before" of a commit's change. */
  | { kind: "commitParent"; sha: string };

export type ReadWorktreeImageRequest = {
  worktreePath: string;
  /** Absolute path inside `worktreePath`. */
  path: string;
  revision: WorktreeImageRevision;
};

/**
 * One side of an image diff. `missing` is the ordinary answer for the other
 * side of an add or a delete, not an error, so callers can ask for both sides
 * unconditionally.
 */
export type ReadWorktreeImageResponse =
  | { kind: "image"; mediaType: string; bytes: Uint8Array }
  | { kind: "missing" }
  | { kind: "tooLarge"; sizeBytes: number }
  | { kind: "lfsPointer" }
  | { kind: "unsupported" };

const WORKTREE_IMAGE_MEDIA_TYPES = new Map<string, string>([
  ["apng", "image/apng"],
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["gif", "image/gif"],
  ["ico", "image/x-icon"],
  ["jfif", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);

/**
 * Media type for a raster image path the renderer can preview, or undefined.
 * Extension-based on purpose: git says a blob is binary, not what it is. SVG
 * is left out — it is text, and its edits already read as a text diff.
 */
export function worktreeImageMediaType(filePath: string): string | undefined {
  const name = filePath.slice(
    Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1,
  );
  const dot = name.lastIndexOf(".");
  if (dot <= 0) {
    return undefined;
  }
  return WORKTREE_IMAGE_MEDIA_TYPES.get(name.slice(dot + 1).toLowerCase());
}

/**
 * Ceiling on one previewed side. The bytes are copied across IPC and decoded
 * twice (thumbnail and pixel diff), so a repository's 200 MB PSD-like asset
 * must not stall the renderer for a picture nobody can see anyway.
 */
export const WORKTREE_IMAGE_MAX_BYTES = 16 * 1024 * 1024;

const ACP_BACKEND_ID_PREFIX = "acp:";
const ACP_REGISTRY_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export function isAppServerBuiltinBackendKind(
  value: string,
): value is AppServerBuiltinBackendKind {
  return value === "codex" || value === "claude";
}

export function buildAcpBackendId(registryId: string): AcpBackendId {
  const normalizedRegistryId = registryId.trim();
  if (!ACP_REGISTRY_ID_PATTERN.test(normalizedRegistryId)) {
    throw new Error(`Invalid ACP registry id: ${registryId}`);
  }
  return `${ACP_BACKEND_ID_PREFIX}${normalizedRegistryId}`;
}

export function isAcpBackendId(value: string): value is AcpBackendId {
  if (!value.startsWith(ACP_BACKEND_ID_PREFIX)) {
    return false;
  }
  return ACP_REGISTRY_ID_PATTERN.test(value.slice(ACP_BACKEND_ID_PREFIX.length));
}

export function isAppServerBackendKind(
  value: string,
): value is AppServerBackendKind {
  return isAppServerBuiltinBackendKind(value) || isAcpBackendId(value);
}

export type ThreadIdentityKeyParts = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
};

export function buildThreadIdentityKey(
  backend: AppServerBackendKind,
  threadId: ThreadIdentifier,
): string {
  return `${backend}:${threadId}`;
}

/**
 * Pre-v48 representation retained only at compatibility boundaries such as
 * protocol-v1 federation and the shared profile database. Internal and public
 * identities use `buildThreadIdentityKey`.
 */
export function buildLegacyEncodedThreadIdentityKey(
  backend: AppServerBackendKind,
  threadId: ThreadIdentifier,
): string {
  return `${encodeURIComponent(backend)}:${threadId}`;
}

/**
 * Directory-key prefix for a sub-thread launchpad
 * (`subthread:<source>:<parent>:<mode>[:<machine>]`). Sub-thread launchpads are transient,
 * thread-scoped composers — never a project directory — so several layers must
 * recognize and exclude them. Centralized here so the key format has one source
 * of truth and the exclusions can't drift apart.
 */
export const SUBTHREAD_LAUNCHPAD_KEY_PREFIX = "subthread:";

export function isSubthreadLaunchpadKey(directoryKey: string): boolean {
  return directoryKey.startsWith(SUBTHREAD_LAUNCHPAD_KEY_PREFIX);
}

/**
 * Where a viewer stores its draft for a directory another instance owns:
 * `peer:<encoded instance id>:<owner's directory key>`.
 *
 * A remote window speaks the owner's own keys, such as
 * `directory:/Users/name/src/app`. Two Macs with one home layout share those
 * keys, so a viewer that stored the remote draft under the owner's key shared
 * one row with its own local draft for the same path. The owner's key stays on
 * the wire; only the viewer's storage adds the owner.
 *
 * Sub-thread keys already name the parent's machine, so they keep their key.
 * The composer scope for the same draft is `launchpad:<storage key>`.
 */
export const REMOTE_LAUNCHPAD_KEY_PREFIX = "peer:";

export function buildRemoteLaunchpadStorageKey(
  instanceId: FederationInstanceId,
  directoryKey: string,
): string {
  return `${REMOTE_LAUNCHPAD_KEY_PREFIX}${encodeURIComponent(instanceId)}:${directoryKey}`;
}

export function isRemoteLaunchpadStorageKey(key: string): boolean {
  return parseRemoteLaunchpadStorageKey(key) !== undefined;
}

export function parseRemoteLaunchpadStorageKey(
  key: string,
): { instanceId: FederationInstanceId; directoryKey: string } | undefined {
  if (!key.startsWith(REMOTE_LAUNCHPAD_KEY_PREFIX)) return undefined;
  const rest = key.slice(REMOTE_LAUNCHPAD_KEY_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0 || separator === rest.length - 1) return undefined;
  try {
    return {
      instanceId: decodeURIComponent(rest.slice(0, separator)),
      directoryKey: rest.slice(separator + 1),
    };
  } catch {
    return undefined;
  }
}

/**
 * The key a viewer stores a launchpad draft under: the directory key itself
 * for a local draft or a sub-thread, otherwise one that names the owner.
 */
export function launchpadStorageKey(
  directoryKey: string,
  owner: FederationTarget | undefined,
): string {
  return owner?.scope === "remote" && !isSubthreadLaunchpadKey(directoryKey)
    ? buildRemoteLaunchpadStorageKey(owner.instanceId, directoryKey)
    : directoryKey;
}

export function parseThreadIdentityKey(
  threadKey: string,
): ThreadIdentityKeyParts | undefined {
  const separatorIndex = threadKey.startsWith(ACP_BACKEND_ID_PREFIX)
    ? threadKey.indexOf(":", ACP_BACKEND_ID_PREFIX.length)
    : threadKey.indexOf(":");
  if (separatorIndex <= 0) {
    return undefined;
  }

  const backendPart = threadKey.slice(0, separatorIndex);
  let backend: string;
  try {
    // Accept the pre-v48 percent-encoded ACP representation on read so
    // persisted state and copied links remain usable. New keys keep the ACP
    // backend id intact and are parsed structurally above.
    backend = decodeURIComponent(backendPart);
  } catch {
    return undefined;
  }

  if (!isAppServerBackendKind(backend)) {
    return undefined;
  }

  return {
    backend,
    threadId: threadKey.slice(separatorIndex + 1),
  };
}

export function normalizeThreadIdentityKey(
  threadKey: string,
): string | undefined {
  const parsed = parseThreadIdentityKey(threadKey);
  return parsed
    ? buildThreadIdentityKey(parsed.backend, parsed.threadId)
    : undefined;
}

export function encodeLegacyThreadIdentityKey(
  threadKey: string,
): string | undefined {
  const parsed = parseThreadIdentityKey(threadKey);
  return parsed
    ? buildLegacyEncodedThreadIdentityKey(parsed.backend, parsed.threadId)
    : undefined;
}

export type NavigationSnapshot = {
  /** Messaging browse progress; an unanswered owner is not an empty result. */
  federationRefresh?: { pendingPeers: number; failedPeers: number };
  backend: AppServerBackendScope;
  fetchedAt: number;
  /** Source instance for this snapshot. Omitted for the local default instance. */
  federationTarget?: FederationTarget;
  unchanged: boolean;
  threads: NavigationThreadSummary[];
  inboxThreadKeys: string[];
  directories: NavigationDirectorySummary[];
  launchpadDefaults: NavigationLaunchpadDefaults;
  /** Background provider hydration after a durable startup publication. */
  providerRefresh?: StartupProviderRefreshStatus;
};

/** Normalize thread-key fields received from pre-v48 stores or older peers. */
export function normalizeNavigationSnapshotThreadKeys(
  snapshot: NavigationSnapshot,
): NavigationSnapshot {
  const normalize = (threadKey: string): string =>
    normalizeThreadIdentityKey(threadKey) ?? threadKey;
  return {
    ...snapshot,
    inboxThreadKeys: snapshot.inboxThreadKeys.map(normalize),
    directories: snapshot.directories.map((directory) => ({
      ...directory,
      threadKeys: directory.threadKeys.map(normalize),
    })),
  };
}

/** Preserve the protocol-v1 wire representation for older federation peers. */
export function encodeNavigationSnapshotThreadKeysForProtocolV1(
  snapshot: NavigationSnapshot,
): NavigationSnapshot {
  const encode = (threadKey: string): string =>
    encodeLegacyThreadIdentityKey(threadKey) ?? threadKey;
  return {
    ...snapshot,
    inboxThreadKeys: snapshot.inboxThreadKeys.map(encode),
    directories: snapshot.directories.map((directory) => ({
      ...directory,
      threadKeys: directory.threadKeys.map(encode),
    })),
  };
}

export type GetNavigationSnapshotRequest = {
  backend?: AppServerBackendScope;
  federationTarget?: FederationTarget;
  filter?: string;
  forceRefresh?: boolean;
  /**
   * Await per-thread Git working state instead of serving the cache. Only a
   * caller that reads `thread.gitWorkingState` to make a decision — the
   * messenger's review picker, which compares dirt and base-branch drift
   * across a multi-project thread's workspaces — should set this. Every other
   * snapshot serves the durable cache and converges in the background.
   */
  probeWorkingStates?: boolean;
};

/**
 * Opt-in revision transport layered over the full navigation snapshot API.
 * Sending `transport.protocol` advertises client support; callers that omit
 * it retain the legacy complete-snapshot response contract.
 */
export type GetNavigationSnapshotTransportRequest =
  GetNavigationSnapshotRequest & {
    transport: {
      baseRevision?: string;
      protocol: 1;
      selection?: NavigationSnapshotTransportSelection;
    };
  };

/**
 * The materialized navigation collection a revision client wants to retain.
 * `threads` is intentionally an identity set rather than a query: lenses and
 * search remain client-side projections over the received collection.
 */
export type NavigationSnapshotTransportSelection =
  | { kind: "all" }
  | { kind: "threads"; threadKeys: string[] };

/**
 * Stable shared revision-history scope. `forceRefresh` is a scheduling hint
 * and does not change the semantic snapshot population.
 */
export function buildNavigationSnapshotTransportScopeKey(
  request: GetNavigationSnapshotRequest,
): string {
  return JSON.stringify({
    backend: request.backend ?? "all",
    federationTarget: request.federationTarget ?? { scope: "local" },
    filter: request.filter ?? "",
  });
}

export type NavigationSnapshotTransportFull = {
  kind: "full";
  revision: string;
  snapshot: NavigationSnapshot;
};

export type NavigationSnapshotTransportUnchanged = {
  kind: "unchanged";
  revision: string;
};

export type NavigationSnapshotTransportDelta = {
  kind: "delta";
  baseRevision: string;
  revision: string;
  fetchedAt: number;
  removedThreadKeys: string[];
  upsertedThreads: NavigationThreadSummary[];
  /** Complete thread order, present only when identities moved or changed. */
  threadKeys?: string[];
  removedDirectoryKeys: string[];
  upsertedDirectories: NavigationDirectorySummary[];
  /** Complete directory order, present only when identities moved or changed. */
  directoryKeys?: string[];
  addedInboxThreadKeys?: string[];
  removedInboxThreadKeys?: string[];
  /** Complete inbox order, present only when existing identities moved. */
  inboxThreadKeys?: string[];
  launchpadDefaults?: NavigationLaunchpadDefaults;
  providerRefresh?: NavigationSnapshot["providerRefresh"];
};

export type NavigationSnapshotTransportChanges = {
  kind: "changes";
  baseRevision: string;
  revision: string;
  changes: NavigationSnapshotTransportDelta[];
};

export type NavigationSnapshotTransportResponse =
  | NavigationSnapshotTransportFull
  | NavigationSnapshotTransportUnchanged
  | NavigationSnapshotTransportDelta
  | NavigationSnapshotTransportChanges;

/**
 * Versioned, bounded replacement for the alpha NavigationSnapshot collection.
 *
 * This version belongs to the application read contract. It is deliberately
 * independent of the federation framing and authorization versions: knowing
 * how to read a page must never expand a peer's grants.
 */
export const NAVIGATION_QUERY_PROTOCOL_VERSION = 2 as const;
export const NAVIGATION_QUERY_MAX_PAGE_ROWS = 100;
/** 256 KiB application message minus the reserved 4 KiB outer envelope. */
export const NAVIGATION_INDEX_MAX_INPUT_BYTES = 32 * 1024 * 1024;
export const NAVIGATION_QUERY_MAX_RESULT_BYTES = 252 * 1024;

export type NavigationQueryConsumerClass =
  | "main-sidebar"
  | "settings"
  | "remote-window"
  | "star-map"
  | "search"
  | "mentions"
  | "exact-link"
  | "messaging-browse"
  | "agent-tool";

export type NavigationIdentity = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Omitted for the instance serving the page. */
  ownerInstanceId?: FederationInstanceId;
};

export type NavigationCounts = {
  /** Distinct ordinary threads. Native workers are not independent rows. */
  total: number;
  active: number;
  /** Active mounted-peer rows in a viewer-local index; already included in active. */
  activeRemote?: number;
  /** Owner pin population, independent of retained membership pages. */
  pinned?: number;
  unread: number;
  /** Unread and idle. Active and review are exclusive in sidebar counts. */
  review: number;
  /** Attention threads waiting on an approval (including MCP approval). Omitted when zero. */
  approval?: number;
  /** Attention threads waiting on structured input (questionnaires or MCP input). Omitted when zero. */
  input?: number;
  /** Attention threads with an open async operator question. Omitted when zero. */
  question?: number;
  /** Attention threads with an unread turn failure. Omitted when zero. */
  failed?: number;
  /** Attention threads holding a message that waits on the operator. Omitted when zero. */
  held?: number;
  /** Attention threads with a Continue After delivery to review. Omitted when zero. */
  delivery?: number;
  /** Attention threads with a Continue After prerequisite held on the operator. Omitted when zero. */
  blocked?: number;
  /** Attention threads with an active Continue After registration. Omitted when zero. */
  waiting?: number;
  /**
   * The Directories lens card's counts: for each state kind, the ordinary
   * threads outside Settled that match it (`navigationThreadMatchesState`),
   * without the Attention membership test. Zero kinds are omitted. Set only
   * on the directory index; absent from older owners.
   */
  threadStates?: Partial<Record<NavigationAttentionScope, number>>;
  /**
   * The Directories lens card's working-tree counts across ordinary threads
   * outside Settled: uncommitted (`dirtyFiles > 0 || untrackedFiles > 0`),
   * unpushed (`unpushedCommits > 0`), and unknown (no `gitWorkingState`). Set
   * only on the directory index; absent from older owners.
   */
  threadGitStates?: NavigationGitStateCounts;
  /**
   * Distinct providers among the counted threads, sorted. Set only on the
   * directory index and the whole-map Star Map page, which count every
   * thread. Absent from older owners.
   */
  backends?: AppServerBackendKind[];
  /**
   * Distinct provider identities among the counted threads, sorted: the
   * backend kind, or `codex:@<provider>` for a Codex thread on a registered
   * model provider (`threadProviderIdentity`). Set wherever `backends` is.
   * Absent from older owners, which a viewer reads through `backends`.
   */
  providers?: string[];
};

export type NavigationQueryCoverage = {
  state: "checking" | "degraded" | "complete";
  failedProviders?: number;
  pendingProviders?: number;
};

export type NavigationRowFederation = {
  ref: FederatedThreadRef;
  instanceLabel: string;
  peerStatus?: FederationPeerSummary["status"];
  capabilities?: FederationCapability[];
  derivedFromMountedParent?: boolean;
  celestialIcon?: CelestialIconId;
};

export type NavigationRowAgent = {
  name: string;
  instructionLineCount: number;
  instructionsTooLong: boolean;
  updatedAt: number;
};

/**
 * Explicit collection row. Keep this an allowlist rather than deriving it
 * from NavigationThreadSummary: adding a detail field to that legacy type must
 * not expand cold navigation traffic.
 *
 * `id`, `source`, `linkedDirectories`, and `inbox` intentionally retain the
 * renderer's ordinary row vocabulary during the migration. `ref` is the
 * durable protocol identity; consumers must use it for owner-routed reads.
 */
export type NavigationRow = {
  contextWindow?: NavigationThreadSummary["contextWindow"];
  /** Read compatibility for owners that still include full stacks on rows. */
  stacks?: NavigationThreadSummary["stacks"];
  stackMemberships?: NavigationThreadSummary["stackMemberships"];
  stackLeadPrKey?: string;
  ref: NavigationIdentity;
  rowRevision: string;
  id: ThreadIdentifier;
  source: AppServerBackendKind;
  title: string;
  titleSource: NavigationThreadSummary["titleSource"];
  createdAt?: number;
  updatedAt?: number;
  archivedAt?: number;
  threadStatus?: AppServerThreadStatus;
  /** Owner-projected runtime activity, without loading worker history. */
  hasActiveSubAgent?: boolean;
  /** Owner-projected background tasks that outlived their turn. */
  hasBackgroundTasks?: boolean;
  /** Owner-projected commands that outlived their turn without waking the agent. */
  hasAgentCommands?: boolean;
  scheduledReturn?: NavigationThreadSummary["scheduledReturn"];
  inbox: ThreadInboxState;
  projectKey?: string;
  checkoutProject?: NavigationCheckoutProject;
  linkedDirectories: LinkedDirectorySummary[];
  linkedDirectoriesTruncated?: boolean;
  gitBranch?: string;
  gitOriginUrl?: string;
  observedGitBranch?: string;
  gitWorkingState?: ThreadGitWorkingState;
  gitWorkingStateFetchedAt?: number;
  primaryGitRepository?: string;
  federation?: NavigationRowFederation;
  pinnedRank?: string;
  /** Epoch ms when the operator settled this thread; absent when active. */
  settledAt?: number;
  /** Epoch ms until which this thread is hidden in Snoozed. */
  snoozedUntil?: number;
  /** Epoch ms when the operator snoozed this thread. */
  snoozedAt?: number;
  /** Latest recorded `turn/failed` timestamp on this thread. */
  lastTurnFailedAt?: number;
  /** Whether the thread has an open operator question. */
  hasOpenQuestion?: boolean;
  /** A queued message waits on the operator. Absent from older owners. */
  queueHeld?: true;
  /** An active Continue After registration. Absent from older owners. */
  dependencyWaiting?: true;
  /** A Continue After delivery needs the operator's review. Absent from older owners. */
  dependencyReview?: true;
  /** Asks the operator to act while other threads wait. Absent from older owners. */
  dependencyBlocked?: true;
  parentThreadId?: ThreadIdentifier;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: FederationInstanceId;
  ordinaryChildCount: number;
  /** Viewer inventory only: children whose owner differs from this mounted parent. */
  viewerChildCount?: number;
  /**
   * Of `ordinaryChildCount`, the children settled apart from this row's tray
   * and drawn in the project's Settled section. Sent on the project's Pins
   * page and on Directories queries that split out Settled.
   */
  settledChildCount?: number;
  /**
   * Of `ordinaryChildCount`, the children snoozed apart from this row's tray
   * and drawn in the project's Snoozed section. Sent only on a Directories
   * query that splits out Snoozed.
   */
  snoozedChildCount?: number;
  nativeSubAgentGroupPresent: boolean;
  nativeSubAgentCount?: number;
  subthreadsCollapsed?: boolean;
  reactions?: string[];
  reactionsTruncated?: boolean;
  lock?: ThreadLock;
  checkoutHibernated?: boolean;
  keepCheckoutAwake?: boolean;
  prs?: PrSummary[];
  prsTruncated?: boolean;
  /** Total attachments when the compact PR preview omits some of them. */
  prCount?: number;
  messagingBindings?: MessagingThreadBindingSummary[];
  messagingBindingsTruncated?: boolean;
  automationSummary?: AutomationThreadSummary;
  agent?: NavigationRowAgent;
  agentChange?: ThreadAgentChangeStatus;
  executionMode?: ThreadExecutionMode;
  model?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  workspaceHandoff?: {
    available: boolean;
    unavailableReason?: string;
  };
  needsInput?: boolean;
  queueCount: number;
  queueState: "unknown" | "ready";
  queuedExecutionMode?: ThreadExecutionMode;
  queuedNativeMode?: string;
  prAutoDispatchEnabled?: boolean;
  /** The thread's pending, cancellable Auto-fix repair. Absent from older owners. */
  prAutoDispatchPending?: ThreadPrAutoDispatchPending;
  /** An Auto-fix repair is pending or being tried. Absent from older owners. */
  prAutoDispatchActive?: true;
  /** The owner's active CI watches; absent from an owner that predates them. */
  prCiWatches?: import("./thread-pr-watches").ThreadPrCiWatchMark[];
  scheduledStart?: ThreadScheduledStart;
  /**
   * `group-members` pages only: the owner's Directories project for a thread
   * it owns. A viewer reads pinned rows through these pages, and a project
   * it has no checkout of shows as a placeholder row, which takes the
   * project's Forge Automation from here. Absent from older owners, other
   * pages, and threads outside a configured project.
   */
  homeProject?: NavigationRowHomeProject;
};

export type NavigationDirectoryRow = {
  key: string;
  kind: DirectorySummaryKind;
  /**
   * Under a `directory-index` thread filter: how many of this project's
   * threads match it. Absent without a filter and from older owners.
   */
  threadFilterMatchCount?: number;
  label: string;
  path?: string;
  checkoutPaths?: string[];
  /** Star Map geometry only. Configured groups for this origin with no visible threads on this owner. */
  emptyCheckoutGroupCount?: number;
  /**
   * Cross-machine repository identity for this row: the directory's
   * `remote.origin.url` as `host/owner/repo`, from
   * `gitStatus.originRepository`.
   *
   * `key` is a path, and a path is local to one machine. This is how a
   * fleet-wide view knows that `~/pwrdrvr/PwrAgnt` here and
   * `~/src/PwrAgent` on the Mac Mini are one project. Absent when the
   * owning instance could not read an origin, or is too old to send one —
   * consumers must fall back to `key`.
   */
  repositoryKey?: string;
  /** Configured fetch remote identities from `gitStatus.remoteRepositories`. */
  repositoryKeys?: string[];
  localAvailability?: "unconfigured";
  counts: NavigationCounts;
  /** Revision of the local members displayed by this owner, excluding mounted peer rows. */
  ownerMembershipRevision?: string;
  pinnedRootCount: number;
  unpinnedRootCount: number;
  /** Ordinary threads under unpinned directory roots, including all descendants.
   * Absent on older serving instances; independent of pagination/disclosure.
   */
  unpinnedThreadCount?: number;
  /**
   * Rows at the top of the Settled section: each settled root, and each
   * sub-thread settled while its parent is not. Absent, or zero, draws no
   * Settled section. An owner that predates Settle never sends it, and its
   * viewers list every unpinned root together.
   */
  settledRootCount?: number;
  /** Ordinary threads in the Settled section, including all descendants. */
  settledThreadCount?: number;
  /** Settled roots: the part of `unpinnedRootCount` that Settled holds. */
  settledUnpinnedRootCount?: number;
  /** The part of `unpinnedThreadCount` that Settled holds. */
  settledUnpinnedThreadCount?: number;
  /**
   * Rows at the top of the Snoozed section: each actively snoozed root (pinned
   * or unpinned) and each sub-thread snoozed while its parent is not. Absent
   * or zero draws no Snoozed section.
   */
  snoozedRootCount?: number;
  /** Ordinary threads in the Snoozed section, including all descendants. */
  snoozedThreadCount?: number;
  /** Actively snoozed pinned roots: the part of `pinnedRootCount` that Snoozed holds. */
  snoozedPinnedRootCount?: number;
  /** Actively snoozed unpinned roots: the part of `unpinnedRootCount` that Snoozed holds. */
  snoozedUnpinnedRootCount?: number;
  /** The part of `unpinnedThreadCount` that Snoozed holds. */
  snoozedUnpinnedThreadCount?: number;
  /** Earliest future wake time (`snoozedUntil`) among actively snoozed threads in this project. */
  nextSnoozeWakeAt?: number;
  latestUpdatedAt?: number;
  pinnedRank?: string;
  directoryThreadsCollapsed?: boolean;
  /** The Settled section's fold. Absent means folded. */
  settledCollapsed?: boolean;
  /** The Snoozed section's fold. Absent means folded. */
  snoozedCollapsed?: boolean;
  /**
   * The owner's Forge Automation. Absent means defaults. A placeholder row
   * carries it only with a `peerProject`, as that peer stored it.
   */
  forgeAutomation?: ProjectForgeAutomation;
  /**
   * Placeholder rows only, when all their threads live in one peer project.
   * Absent when the threads come from several projects or peers, or from an
   * owner that does not report a thread's project.
   */
  peerProject?: NavigationPeerProject;
  /** Time of the cached Git sample on the owning machine. */
  gitStatusFetchedAt?: number;
  gitStatus?: {
    currentBranch?: string;
    defaultBranch?: string;
    upstreamBranch?: string;
    ahead?: number;
    behind?: number;
    syncState?: NavigationDirectoryGitStatus["syncState"];
    directoryMissing?: boolean;
    statusUnavailableReason?: string;
    worktreeCreationAvailable?: boolean;
    worktreeCreationUnavailableReason?: string;
  };
  /** Launchpad existence only. Read the launchpad/config resource on demand. */
  launchpadPresent: boolean;
  launchpadBackend?: AppServerBackendKind;
};

export type NavigationStarMapFilterKey = "attention" | "approval" | "pr" | "unpushed" | "pinned" | "agent";
export type NavigationStarMapFilterSelection = Partial<Record<NavigationStarMapFilterKey, "neutral" | "include" | "exclude">>;
export type NavigationStarMapFacetCounts = {
  matches: Record<NavigationStarMapFilterKey, number>;
  active: number;
  unread: number;
  /**
   * Emoji carried by the map's Attention population, counted before the
   * emoji filter so a click never changes a count. Most-used first.
   */
  attentionReactions?: NavigationReactionFacet[];
};

export type NavigationModelInventoryRow = {
  backend: AppServerBackendKind;
  model?: string;
  modelMigrationRevision?: string;
  threadCount: number;
  fastThreadCount: number;
};

export type NavigationMessagingQueryFilters = {
  filter?: string;
  agentOnly?: boolean;
  allowedBackends?: AppServerBackendKind[];
  excludeFullAccess?: boolean;
  directoryKey?: string;
};

export type NavigationQuery =
  | ({ kind: "messaging-threads" } & NavigationMessagingQueryFilters)
  | ({ kind: "messaging-projects"; scratchpadFirst?: boolean } & NavigationMessagingQueryFilters)
  | { kind: "model-inventory" }
  | {
      kind: "directory-index";
      filter?: string;
      /** Composer autocomplete ranks referenceable directories before paging. */
      match?: "mention";
      /** Exact compact descriptors for off-page selected directories, at most 100. */
      keys?: string[];
      /** Exact owner paths for a path-only link; never a fuzzy path match. */
      paths?: string[];
      /**
       * The Directories lens's thread filter: list only projects with a
       * matching thread outside Settled, each with `threadFilterMatchCount`.
       * Counts stay unfiltered. An older owner ignores the field and lists
       * every project, without match counts.
       */
      threadFilter?: NavigationThreadFilter;
    }
  | {
      kind: "lens";
      lens: "attention" | "inbox" | "recents";
      filter?: string;
      /**
       * Updated and Created (`inbox`, `recents`) with pinned threads on top:
       * split the lens by its root's pin, so the Pinned group and the
       * time-sorted list page independently. A thread's whole
       * subtree goes with its root. An owner that honors the split answers
       * with `collectionSize` (the pinned bucket's root count); an older
       * owner ignores the field and answers with every thread, which the
       * viewer then filters by each root's own pin.
       */
      roots?: "pinned" | "unpinned";
      /**
       * Attention only: list just one kind of member. Ranks still come from
       * the whole queue, so narrowing never moves a thread. An older owner
       * ignores the field and answers with the whole queue.
       */
      attention?: NavigationAttentionScope;
      /**
       * Narrow the lens by emoji. The sidebar sends it on Attention, Updated
       * and Created (both the Pinned group and the list), from those lens
       * cards' emoji chips; the owner filters before paging. An older owner
       * ignores the field; the viewer then filters the page itself, as it
       * does for `attention`.
       */
      reactions?: NavigationReactionFilter;
    }
  | {
      kind: "directory";
      directoryKey: string;
      roots?: "all" | "pinned" | "unpinned";
      /**
       * Split threads by Settle: `exclude` lists the ones outside Settled
       * (Pinned, Unpinned, or a pinless project's flat list) and `only` the
       * Settled section. A settled thread's subtree goes with it, and a
       * sub-thread settled while its parent is not is listed as a root of
       * Settled. Absent lists every thread where it would be without Settle,
       * which is what a viewer that predates Settle asks for. An owner that
       * predates Settle ignores the field and has no settled threads to split.
       */
      settled?: "exclude" | "only";
      /**
       * Split threads by Snooze: `exclude` leaves out actively snoozed threads
       * (and their trays) and `only` lists the Snoozed section. A snoozed
       * thread keeps its pin and restores its pinned slot when it wakes.
       */
      snoozed?: "exclude" | "only";
      /** Parent rows whose children are explicitly disclosed by the viewer. */
      disclosedParentThreadKeys?: string[];
      /**
       * The Directories lens's thread filter: list only the project's
       * matching threads outside Settled and Snoozed (Snooze breakthroughs
       * still match), each as its own row with no tray, split by `roots`
       * on its own pin. An older owner ignores the field; the viewer then
       * filters the page itself.
       */
      threadFilter?: NavigationThreadFilter;
    }
  | {
      kind: "children";
      parent: NavigationIdentity;
      /** Directories only: both parent and children must belong to this serving inventory's project. */
      directoryKey?: string;
      /**
       * With `directoryKey`: leave out each child settled while this parent
       * is not, since the Settled section draws it. Without a directory, exclude
       * every child in a settled tray. Absent lists every child.
       */
      settled?: "exclude";
      /**
       * With `directoryKey`: leave out each child snoozed while this parent
       * is not, since the Snoozed section draws it. Absent lists every child.
       */
      snoozed?: "exclude";
    }
  | {
      kind: "group-members";
      roots: NavigationIdentity[];
      /** Archive planning needs ancestry and project membership without PR previews. */
      membershipOnly?: true;
    }
  | {
      kind: "exact";
      identities: NavigationIdentity[];
      includeAncestry?: boolean;
      /** Exclude filed trays when resolving sidebar drafts. */
      settled?: "exclude";
      /** Single-thread selection in Directories stops ancestry at that thread's home project. */
      ancestryScope?: "directory";
      /**
       * Viewer inventory only, and never sent to a peer: include each peer
       * identity's row as held by this machine's peer summary cache, which
       * reads owners in the background and keeps an offline owner's last
       * rows. The read never waits on a peer.
       * Exact-link consumers only read retained rows; they add no watch.
       */
      resolveFromOwners?: true;
    }
  | {
      kind: "search";
      text: string;
    }
  | {
      kind: "star-map";
      /** Primary project geometry key; scopes card continuation to this project. */
      projectKey?: string;
      filters: NavigationStarMapFilterSelection;
      /**
       * Narrow the map by emoji, ANDed with the existing facets. The Star Map
       * sends it from the Attention chip's hover card; the owner filters before
       * paging. An older owner ignores the field; the viewer then filters the
       * page itself.
       */
      reactions?: NavigationReactionFilter;
    }
  | {
      kind: "star-map-geometry";
    };

export type NavigationQueryAnchor =
  | { kind: "thread"; ref: NavigationIdentity }
  | { kind: "directory"; key: string };

export type NavigationQueryRequest = {
  protocol: typeof NAVIGATION_QUERY_PROTOCOL_VERSION;
  /** Viewer inventory includes this machine's mounts; it is never served over Federation. Defaults to owner. */
  inventory?: "owner" | "viewer";
  consumer: NavigationQueryConsumerClass;
  /** Bounded attribution. Exact-link demand gets interactive admission and pins skip the archive planning wait. */
  readReason?: "demand" | "refresh" | "continuation" | "rebaseline" | "pins";
  /** Opaque counters and fixed vocabulary only; ignored by semantic query identity. */
  diagnostic?: {
    /** Random renderer-lifetime token; never a machine or thread identifier. */
    origin?: string;
    view: number;
    effect: number;
    logical: number;
    attempt: number;
    cause: "demand" | "refresh" | "continuation" | "rebaseline" | "pins" | "turn" | "thread" | "metadata" | "federation" | "messaging-bindings" | "timer" | "visibility" | "event";
    invalidations: number;
    /** Refresh entry point, separate from the event that invalidated this read. */
    caller?: string;
    trigger?: string;
  };
  backend?: AppServerBackendScope;
  federationTarget?: FederationTarget;
  query: NavigationQuery;
  /** Window lifetime, independent of pages, lenses and transport connections. */
  attentionView?: {
    id: string;
    promoteOnTurnEnd: boolean;
  };
  /** At most 100. Owners may return fewer rows to satisfy the byte budget. */
  pageSize?: number;
  cursor?: string;
  /** Explicit rebaseline at a visible identity after cursor expiry; never combined with a cursor. */
  anchor?: NavigationQueryAnchor;
  /** One deadline across admission, relays and a bounded page transaction. */
  deadlineAt?: number;
  /** Unchanged is legal only for a complete baseline of this exact query. */
  completeBaselineRevision?: string;
  /** Local window transport only. Empty requests a full baseline. Echo its token when accepting a delta. */
  windowPageBase?: string;
  /** Local IPC only. Opt into a proof dictionary for this window lifetime. */
  windowProjectProofView?: string;
  /** Conditional acknowledgment of exactly the retained range, never a complete baseline. */
  retainedRange?: { revision: string; ownerEpoch: string; start: number; count: number };
};

/** Transcript chips and their hover cards need thread facts, without sidebar enrichment. */
export function isThreadLinkNavigationQuery(request: {
  query: NavigationQuery;
  consumer?: NavigationQueryConsumerClass;
}): boolean {
  return request.consumer === "exact-link" && request.query.kind === "exact";
}

export type NavigationQueryPlacement =
  | {
      kind: "root";
      /** Directory exact read for a root with a native parent. Nearest first,
       * before filing splits the tray. Empty when the parent is outside this project. */
      directoryAncestors?: NavigationIdentity[];
    }
  | { kind: "child"; parent: NavigationIdentity };

export type NavigationQueryEntry = {
  row: NavigationRow;
  /** Opaque within this query generation; compare only inside this page set. */
  orderKey: string;
  /** Exact owner reads: position in the native parent's complete ordinary-child order, before batching. */
  siblingOrder?: number;
  /** Owner/view-local turn rank. Never compare ranks from different owners. */
  attentionRank?: number;
  placement: NavigationQueryPlacement;
};

export type NavigationQueryPage = {
  protocol: typeof NAVIGATION_QUERY_PROTOCOL_VERSION;
  queryKey: string;
  generation: string;
  ownerEpoch: string;
  countsRevision: string;
  /** Serving process's input observation, comparable only within ownerEpoch. */
  observation?: number;
  coverage: NavigationQueryCoverage;
  counts: NavigationCounts;
  /** Exact item count for the queried collection, distinct from thread facet counts. */
  collectionSize?: number;
  /** The owner applied directory mention filtering and ranking before paging. */
  directoryMatch?: "mention";
  selectionDirectory?: NavigationDirectoryRow;
  /** Complete projection dependencies, before pagination. Omitted when
   * coverage or the bounded metadata budget cannot establish an exclusion. */
  metadataDependencies?: NavigationMetadataDependencies;
  /** Complete row/count dependencies for a partial `children` page, independent
   * of project-wide `selectionDirectory` count dependencies. */
  childRowDependencies?: NavigationMetadataDependencies;
  /** Local IPC only. On a reference, the remainder belongs to this page. */
  windowProjectProof?: { token: string; remainder?: Omit<NavigationMetadataDependencies, "threadKeys"> };
  /** Peer owners of rows and parents in the complete viewer inventory.
   * A local mount publication or an uncertain baseline withdraws this proof. */
  viewerRowOwners?: readonly string[];
  directoryGitProof?: NavigationDirectoryGitProof;
  facets?: NavigationStarMapFacetCounts;
  /**
   * Main-sidebar `directory-index` pages: the emoji Attention's members
   * carry, for the Attention card's chips. Counted over the whole queue,
   * before any scope or emoji filter, so a click never changes a count; the
   * page is always read, so the card has them from any lens. Most-used first.
   */
  attentionReactionFacets?: NavigationReactionFacet[];
  /**
   * Main-sidebar `directory-index` pages: the emoji Updated's threads carry,
   * which are Created's too (every ordinary thread outside Settled), for those
   * two lens cards' chips. Counted before any emoji filter, like
   * `attentionReactionFacets`. Most-used first.
   */
  lensReactionFacets?: NavigationReactionFacet[];
  entries: NavigationQueryEntry[];
  /** Local window transport, expanded before applying owner paging semantics.
   * Negative slots consume the next changed entry. Others copy a baseline slot. */
  windowPagePatch?: {
    token: string;
    ownerContentBytes?: number;
    base?: string;
    slots?: number[];
    directories?: true;
    orderKeys?: Record<number, string>;
    /** Restore dependencies from this exact window base, independently of the peer's patch. */
    metadataUnchanged?: true;
  };
  /** Offset of this page in its immutable owner generation. Omitted means zero. */
  rangeStart?: number;
  directories?: NavigationDirectoryRow[];
  modelGroups?: NavigationModelInventoryRow[];
  nextCursor?: string;
  complete: boolean;
  unchanged?: boolean;
  /** Empty payload confirms these already retained rows; continuation remains explicit. */
  rangeUnchanged?: { start: number; count: number };
  /**
   * Set by a viewer on a page another instance owns, never by the owner.
   * See `navigation-remote-owner.ts`.
   */
  remoteOwner?: NavigationRemoteOwner;
};

/** Continuation pages one range revalidation can serve with its head page. */
export const NAVIGATION_RANGE_REVALIDATION_MAX_PAGES = 16;

/** Frozen for navigation_range_revalidation_v1. Bit i of a range page's `inherit` names field i. */
export const NAVIGATION_RANGE_INHERITED_FIELDS = [
  "protocol", "queryKey", "generation", "ownerEpoch", "countsRevision", "observation", "coverage", "counts",
  "collectionSize", "directoryMatch", "selectionDirectory", "metadataDependencies", "childRowDependencies",
  "viewerRowOwners", "directoryGitProof", "facets", "attentionReactionFacets", "lensReactionFacets",
] as const satisfies readonly (keyof NavigationQueryPage)[];

/** A continuation page the viewer still holds, by the page size it was read with. */
export type FederationNavigationRangeBase = {
  pageSize: number;
  /** That raw owner page's token. The owner compares only its own fingerprints. */
  base: string;
  reuseOwnerMetadata?: true;
};

/** With navigation_page_deltas_v1, offer an empty string for a fresh bounded page or echo the
 * token of the raw owner page this viewer still holds. Window and revision proofs are separate. */
export type FederationNavigationPageRequest = NavigationQueryRequest & {
  ownerPageBase?: string;
  /** This viewer can restore metadataDependencies from that exact raw owner page. */
  reuseOwnerMetadata?: true;
  /** With navigation_range_revalidation_v1, on a head read only: the continuations this
   * viewer holds, in order. It sends no cursors. The owner follows its own, authorizes each
   * page and may stop early. The viewer reads whatever the reply omits page by page. */
  ownerRange?: FederationNavigationRangeBase[];
  /** Only with ownerRange. This reader can resolve references across the offered bases. */
  reuseRangeRows?: true;
};
/** No base means a full page. With a base, keep its collection order unless a slot or length
 * changes. A base with no edits acknowledges every retained row. Only metadataUnchanged
 * permits reuse of dependencies. All other page fields are fresh. */
export type FederationNavigationPagePatch = {
  token: string;
  base?: string;
  /** Only on explicit opt-in with a matching base. Absence never implies reuse. */
  metadataUnchanged?: true;
  /** Unspecified slots retain the same position. -1 consumes the next changed payload. */
  slots?: Record<number, number>;
  length?: number;
  orderKeys?: Record<number, string>;
  /** With reuseRangeRows, a -1 slot can take its payload from another offered base
   * (head = 0, continuations = 1..N). The check binds the row and fresh order key
   * to this patch and position. Resolve before applying the ordinary page patch. */
  rangeRows?: Record<number, [page: number, slot: number, check: string]>;
  /** Range pages only: these NAVIGATION_RANGE_INHERITED_FIELDS bits are absent here and equal the
   * head page's, as the viewer expanded it. Restored before the patch is checked. */
  inherit?: number;
};
export type FederationNavigationRangePage = NavigationQueryPage & { ownerPagePatch?: FederationNavigationPagePatch };
export type FederationNavigationPageResult = FederationNavigationRangePage & {
  /** Head replies only: the continuations of this generation, in order, each patched against
   * the matching ownerRange base. The whole reply fits NAVIGATION_QUERY_MAX_RESULT_BYTES. */
  ownerRangePages?: FederationNavigationRangePage[];
};

/** One owner's facts for a whole page, as its viewer knows them. */
export type NavigationRemoteOwner = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  peerStatus?: FederationPeerSummary["status"];
  capabilities?: FederationCapability[];
  celestialIcon?: CelestialIconId;
  /** This viewer's disclosure for the page's directories, by directory key. */
  directoryThreadsCollapsed?: Record<string, boolean>;
  /** This viewer's Settled fold for the page's directories, by directory key. */
  settledCollapsed?: Record<string, boolean>;
  /** This viewer's Snoozed fold for the page's directories, by directory key. */
  snoozedCollapsed?: Record<string, boolean>;
  /**
   * UTF-8 bytes of the owner's content as it arrived, recorded when rows are
   * filled in. Its presence marks a page whose rows are already filled in.
   */
  ownerContentBytes?: number;
  /** Set by the viewer from a decoded collection frame, never from a legacy response. */
  codecBytes?: number;
};

export type NavigationMetadataDependencies = {
  version: 1;
  /** JSON tuples [ownerInstanceId or null, backend, threadId]. */
  threadKeys: readonly string[];
  /** Viewer-local raw attachment keys. Owner proofs only certify an empty set. */
  prKeys: string[];
  prKeysComplete?: true;
  /** Paths that can change projected rows, independent of count dependencies. */
  workingStatePaths?: string[];
};

/** Selected launchpad configuration excludes unsent text, attachments and environment output. */
export type NavigationLaunchpadConfiguration = Pick<NavigationLaunchpadDraft,
  | "draftEditId"
  | "backend"
  | "codexModelProviderId"
  | "codexSkillProfileId"
  | "executionMode"
  | "workMode"
  | "model"
  | "reasoningEffort"
  | "serviceTier"
  | "fastMode"
  | "cyberAccessProgram"
  | "acpRuntime"
  | "providerSettings"
  | "directoryKey"
  | "directoryKind"
  | "directoryLabel"
  | "directoryPath"
  | "agent"
  | "agentPresetId"
  | "agentDraftMcpSelection"
  | "mcpConnectionIds"
  | "registeredAt"
  | "settingsTouchedAt"
  | "messagingToolUpdateMode"
  | "prAutoDispatchEnabled"
  | "tokenMiserEnabled"
  | "branchName"
  | "federationTarget"
  | "parentThreadId"
  | "parentThreadBackend"
  | "parentThreadInstanceId"
  | "parentThreadTitle"
  | "sourceThreadId"
  | "codexEnvironmentOptions"
  | "codexEnvironmentId"
  | "codexEnvironmentExecutionTarget"
  | "codexEnvironmentActionId"
  | "createdAt"
  | "updatedAt"
>;

/** Independent defaults and one explicitly selected launchpad; never a collection. */
/** An applied Agent setup owns its connection choices for one launch. */
export function hasAgentDraftMcpSelection(draft: Pick<NavigationLaunchpadDraft, "agentDraftMcpSelection" | "agentPresetId">): boolean {
  return draft.agentDraftMcpSelection === true || draft.agentPresetId !== undefined;
}

export function redactLaunchpadAgentDraft<T extends Pick<NavigationLaunchpadDraft,
  "agent" | "agentPresetId" | "agentDraftMcpSelection" | "mcpConnectionIds" | "mcpConnectionIdsFromDefaults">>(draft: T): T {
  const { agent: _agent, agentPresetId: _presetId, agentDraftMcpSelection: _draftSelection, ...shared } = draft;
  if (hasAgentDraftMcpSelection(draft) || (draft.agent && draft.mcpConnectionIdsFromDefaults !== true)) {
    delete shared.mcpConnectionIds;
    delete shared.mcpConnectionIdsFromDefaults;
  }
  return shared as T;
}

/** Only the viewer that composed an unsent draft may recover its input. */
export function projectFederatedLaunchpad(draft: NavigationLaunchpadDraft): NavigationLaunchpadDraft {
  const {
    editorDocument: _editor,
    imageAttachments: _images,
    fileAttachments: _files,
    syncedOwnerSettingsKey: _syncedOwnerSettingsKey,
    pendingModelPreference: _pendingModelPreference,
    ...configuration
  } = redactLaunchpadAgentDraft(draft);
  return { ...configuration, prompt: "" };
}

export type NavigationLaunchpadConfigRequest = {
  protocol: typeof NAVIGATION_QUERY_PROTOCOL_VERSION;
  federationTarget?: FederationTarget;
  directoryKey?: string;
  knownRevision?: string;
};

export type NavigationLaunchpadConfigResponse = {
  protocol: typeof NAVIGATION_QUERY_PROTOCOL_VERSION;
  revision: string;
  defaults?: NavigationLaunchpadDefaults;
  directoryKey?: string;
  launchpad?: NavigationLaunchpadConfiguration;
  directoryGitStatus?: NavigationDirectoryGitStatus;
  gitStatusFetchedAt?: number;
  unchanged?: boolean;
};

export type NavigationWorkspaceDirectory = Pick<NavigationDirectorySummary, "key" | "label" | "path" | "gitStatus">;

export type NavigationSelectedDetailRequest = {
  /** Federation viewers advertise that they can load retained action logs separately. */
  supportsPagedEnvironmentActionRuns?: boolean;
  protocol: typeof NAVIGATION_QUERY_PROTOCOL_VERSION;
  /** Explicit hover-card demand. Reads only bounded, read-only display facts. */
  lookup?: "thread-link";
  /** Explicit review inspection may await this thread's working-state probe. */
  probeWorkingStates?: boolean;
  /** Explicit review/handoff demand for only this thread's linked workspaces. */
  includeWorkspaceConfiguration?: boolean;
  /** Narrow inline workspace probes to the primary directory when callers do not inspect every repo. */
  workspaceDirectoryScope?: "primary" | "all";
  ref: NavigationIdentity;
  federationTarget?: FederationTarget;
  knownRevision?: string;
  /** Collections have independent paging and never gate composer configuration. */
  collection?: { name: NavigationDetailCollectionName | "prs" | "stackLayers" | "workspaceDirectories"; cursor?: string };
};

export const NAVIGATION_DETAIL_COLLECTION_NAMES = [
  "subAgents", "codexNativeSubAgents", "permissionTransitionLog",
  "messagingBindingTransitionLog", "turnFailureLog", "questionnaireActivityLog", "rewindLog",
  "launchedThreadLog", "worktreeSnapshots", "retainedBranchDriftPairs", "subthreadOrder",
] as const;
type ThreadCollectionName = typeof NAVIGATION_DETAIL_COLLECTION_NAMES[number];
export type NavigationDetailCollectionName = ThreadCollectionName | "environmentActionRuns";
export type NavigationDetailCollections = Pick<NavigationThreadSummary, ThreadCollectionName> & {
  environmentActionRuns?: CodexThreadEnvironmentRuntime["actionRuns"];
};

export type NavigationSelectedDetailResponse = {
  /** Viewer-attached size of the validated native description, excluding the RPC envelope. */
  codecBytes?: number;
  protocol: typeof NAVIGATION_QUERY_PROTOCOL_VERSION;
  /** Acknowledges a bounded lookup on owners that support it. */
  lookup?: "thread-link";
  ref: NavigationIdentity;
  revision: string;
  readiness: "ready" | "failed";
  identity: "present" | "archived" | "deleted" | "denied" | "unresolved";
  /** Exact configuration. Historical arrays are read using the collection manifest. */
  thread?: NavigationThreadSummary;
  collections?: Array<{ name: NavigationDetailCollectionName; revision: string; count: number }>;
  collectionPage?: {
    name: NavigationDetailCollectionName | "prs" | "stackLayers" | "workspaceDirectories";
    revision: string;
    values: NavigationDetailCollections & Pick<NavigationThreadSummary, "prs"> & {
      stackLayers?: import("../stacks/stack-status").SelectedStackLayer[];
      workspaceDirectories?: NavigationWorkspaceDirectory[];
    };
    complete: boolean;
    nextCursor?: string;
  };
  workspaceDirectories?: NavigationWorkspaceDirectory[];
  /** Inline `workspaceDirectories` omitted additional linked directories; page the `workspaceDirectories` collection for the full list. */
  workspaceDirectoriesIncomplete?: true;
  unchanged?: boolean;
};

/** An ordinary selection can resolve to archived display facts. Full archived
 * configurations include a collection manifest, even when it is empty. */
export function isArchivedLinkDetail(detail: NavigationSelectedDetailResponse): boolean {
  return detail.identity === "archived" && detail.collections === undefined && !detail.collectionPage && !detail.unchanged;
}

export type NavigationQueueProjectionRequest = {
  protocol: typeof NAVIGATION_QUERY_PROTOCOL_VERSION;
  ref: NavigationIdentity;
  federationTarget?: FederationTarget;
  knownRevision?: string;
  cursor?: string;
  /** One deadline across queue admission, relay and a possible page restart. */
  deadlineAt?: number;
};

export type NavigationQueueProjection = {
  /** Owner bytes admitted by main, attached only at the window IPC boundary. */
  codecBytes?: number;
  protocol: typeof NAVIGATION_QUERY_PROTOCOL_VERSION;
  ref: NavigationIdentity;
  revision: string;
  readiness: "loading" | "ready" | "failed";
  complete: boolean;
  entries: ThreadQueuedTurnSummary[];
  queuedExecutionMode?: ThreadExecutionMode;
  queuedNativeMode?: string;
  nextCursor?: string;
  unchanged?: boolean;
};

export type SetNavigationBrowseModeRequest = {
  browseMode: NavigationBrowseMode;
};

export type SetNavigationBrowseModeResponse = {
  browseMode: NavigationBrowseMode;
};

export type SetPinnedGroupCollapsedRequest = {
  collapsed: boolean;
};

export type SetPinnedGroupCollapsedResponse = {
  collapsed: boolean;
};

export type MarkThreadSeenRequest = {
  backend?: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** When the thread was seen. The owner's clock when omitted. */
  seenAt?: number;
  /**
   * The seen watermark: the thread's `updatedAt` as the caller saw it. The
   * thread is unread while its `updatedAt` is newer. Build it with
   * `threadSeenWatermark`.
   *
   * When omitted, every owner keeps the watermark it already stores and
   * records only `seenAt`, so the thread's unread state does not change.
   * Omission never means "read up to now". A caller that cannot know the
   * thread's `updatedAt` must not move the watermark; marking such a thread
   * unread would otherwise mark it read.
   */
  seenUpdatedAt?: number;
};

export type MarkThreadSeenResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  seenAt: number;
  seenUpdatedAt?: number;
};

export type SetThreadReactionRequest = {
  backend?: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  emoji: string;
  /** true → add the reaction; false → remove it */
  present: boolean;
};

export type SetThreadReactionResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  reactions: string[];
};

/**
 * Who set a thread lock. `messaging` is a contact on a bound chat's status card.
 * `handoff` is a Move to another machine: the lock carries a `continuation`.
 */
export type ThreadLockSource = "operator" | "agent_tool" | "peer" | "messaging" | "handoff";

/**
 * Where a moved thread's work continues. Kept on the source's lock so opening
 * the thread later, settled or not, links to the thread that took it over.
 */
export type ThreadLockContinuation = {
  /** The machine the thread moved to. */
  instanceId: FederationInstanceId;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  handoffId: string;
  /** The machine's label when the thread moved, for when it is offline. */
  instanceLabel?: string;
  /** The title when the thread moved. A live link shows the current one. */
  title?: string;
  /** Epoch milliseconds. */
  movedAt: number;
};

/**
 * A lock parks a thread: every path that starts or steers a turn refuses it
 * until the thread is unlocked. The operator uses it when the thread's
 * worktree has been handed to another agent, so nothing (a habitual reply,
 * CI auto-repair, PR auto-fix, a queued message, messaging, a peer, or an
 * agent tool) touches the worktree from here meanwhile. A running turn is not
 * interrupted.
 */
export type ThreadLock = {
  /** Why the thread is locked, shown on the thread and in the sidebar. */
  note?: string;
  /** Epoch milliseconds. */
  lockedAt: number;
  source: ThreadLockSource;
  /** For `source: "peer"`: the instance that locked it. */
  sourceInstanceId?: FederationInstanceId;
  /** For `source: "handoff"`: the thread that took the work over. */
  continuation?: ThreadLockContinuation;
};

export type SetThreadLockRequest = {
  backend?: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** true locks the thread, or replaces the note of a locked thread; false unlocks it. */
  locked: boolean;
  /** Ignored when unlocking. Omitted keeps a locked thread's note; blank clears it. */
  note?: string;
};

export type SetThreadLockResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Absent once unlocked. */
  lock?: ThreadLock;
  /** The lock an unlock removed, so a caller can put it back. */
  previousLock?: ThreadLock;
};

/**
 * Brings a hibernated checkout back now, or sets whether the thread is kept
 * awake. Keeping it awake also restores a hibernated checkout. Runs on the
 * thread's owner.
 */
export type SetThreadCheckoutHibernationRequest = {
  backend?: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** Restore the hibernated checkout now. */
  restore?: boolean;
  /** Exempt the thread from hibernation, or end the exemption. Omitted leaves it. */
  keepAwake?: boolean;
};

export type SetThreadCheckoutHibernationResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  keepAwake: boolean;
  /** The checkout is still hibernated, for example after a refused restore. */
  hibernated: boolean;
  /** Why the restore was refused. The missing-worktree card takes over. */
  restoreError?: string;
};

/**
 * Short notes the operator saved in the lock dialog, newest first. Kept per
 * profile on this machine, whichever instance owns the locked thread.
 */
export type RecentThreadLockNotesResponse = {
  notes: string[];
};

/** Remembers or forgets one recent lock note. */
export type ThreadLockNoteRequest = {
  note: string;
};

export type SetThreadPinRequest = {
  backend?: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** Rank within the pinned section. Null/undefined removes the pin. */
  pinnedRank?: string | null;
  /** Owner appends a new pin after its complete order; false removes it. */
  pinned?: boolean;
};

export type SetThreadPinResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  pinnedRank?: string;
};

/**
 * Viewer-owned pin of a thread that lives on another PwrAgent instance.
 * Stored only on the viewing instance (`remote_thread_pins`); the owning
 * instance never learns it has been pinned. The cached summary/label render
 * the row while the owner is unreachable.
 */
export type RemoteThreadPin = {
  ref: FederatedThreadRef;
  addedAt: number;
  /** Viewer-local mount identity, read only by archive-proof consumers. */
  mountToken?: string;
  /** Peer display label captured at pin/refresh time. */
  instanceLabel: string;
  /** Last successfully fetched summary (unstamped), for offline rendering. */
  summary?: NavigationThreadSummary;
  /**
   * How this pin came to exist. "companion" marks a parent pulled in when one
   * of its sub-threads was pinned; "child" marks a cross-instance child mounted
   * by create_instance_thread. Absent = explicit.
   */
  pinnedVia?: "explicit" | "companion" | "child";
  /**
   * VIEWER-owned rank in the local pinned section. Completely independent
   * of the owner's own pinnedRank (which never crosses into the viewer's
   * list): pin or unpin here and only the viewer knows.
   */
  localPinnedRank?: string;
  /**
   * Set when the owning instance was revoked or its gateway pairing was
   * forgotten. Tombstoned pins are hidden rather than deleted, because
   * revoking and re-enrolling to repair a peer is routine and the operator
   * would otherwise have to re-find and re-pin every thread. Cleared when
   * that instance connects again.
   */
  revokedAt?: number;
};

export type SetRemoteThreadLocalPinRequest = {
  ref: FederatedThreadRef;
  /** Rank within the viewer's pinned section. Null/undefined removes it. */
  pinnedRank?: string | null;
  /** Compare the viewer's current rank before applying a delayed action. */
  expectedPinnedRank?: string | null;
  /** Owner appends a new pin after its complete order; false removes it. */
  pinned?: boolean;
};

export type SetRemoteThreadLocalPinResponse = {
  ref: FederatedThreadRef;
  pinnedRank?: string;
  /** Whether the compare-and-set changed the pin, when an expected rank was supplied. */
  applied?: boolean;
};

export type AddRemoteThreadPinRequest = {
  ref: FederatedThreadRef;
  /** Summary the caller already holds (e.g. a ⌘K result) so the pinned row
   *  can render before the next peer fetch. */
  summary?: NavigationThreadSummary;
  instanceLabel?: string;
  /** Restore this archived viewer mount only when the row is still absent. */
  restoreArchivedMount?: RemoteThreadPin;
};

export type AddRemoteThreadPinResponse = {
  pin: RemoteThreadPin;
  /** The same viewer membership publication broadcast before this reply. */
  publication?: RemoteThreadPinPublication;
};

export type RemoteThreadPinPublication = {
  publicationId: string;
  backend: AppServerBackendKind;
  instanceId: string;
  threadId: string;
  pinned: true;
  /** All departing root anchors when the mount also ranks a companion. */
  anchorChanges?: NavigationIdentity[];
};

/** Exact persisted viewer membership, independent of loaded navigation pages. */
export type HasRemoteThreadPinRequest = {
  ref: FederatedThreadRef;
};

export type RemoveRemoteThreadPinRequest = {
  ref: FederatedThreadRef;
};

export type RemoveRemoteThreadPinResponse = {
  removed: boolean;
};

/** ⌘K federated jump search: query connected peers' navigation summaries. */
export type FederationJumpSearchRequest = {
  /** Desktop-only. Search all eligible peers except the primary mentions page owner. */
  mentions?: { primaryInstanceId?: FederationInstanceId };
  query: string;
  /** Max remote rows returned. Clamped to 1..50; default 8. */
  limit?: number;
};

export type FederationJumpSearchResponse = {
  /** A failed, unready, or unadmitted owner must not certify an empty fleet. */
  incomplete?: boolean;
  notes?: string[];
  /** Compact navigation-compatible search placeholders, not hydrated thread
   * state. Owner matching precedes projection. Viewers stamp `federation`;
   * selecting a result fetches authoritative navigation/thread state.
   */
  results: NavigationThreadSummary[];
};

/** Cumulative Cmd+K results after one more connected peer settles. */
export type FederationJumpSearchProgress = FederationJumpSearchResponse & {
  /** Peers that have replied, failed, or reached their existing deadline. */
  completedPeerCount: number;
  /** Navigation-capable peers included in this search request. */
  totalPeerCount: number;
  /** True once every included peer has settled. */
  complete: boolean;
};

export type SetThreadAgentRequest = {
  federationTarget?: FederationTarget;
  backend?: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /**
   * Null removes the Agent marker. Non-null marks this thread as an
   * Agent/persona thread with compact instructions.
   */
  agent: {
    name: string;
    instructions?: string;
  } | null;
};

export type SetThreadAgentResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  agent?: ThreadAgentMetadata;
  agentChange?: ThreadAgentChangeStatus;
};

export type SetThreadTokenMiserRequest = {
  federationTarget?: FederationTarget;
  backend?: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Null clears the override so the thread follows the global setting. */
  enabled: boolean | null;
};

export type SetThreadTokenMiserResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  tokenMiserEnabled?: boolean;
};

export type SetThreadMonitorJobSuggestionsRequest = {
  backend?: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Null clears the override so the thread follows the global setting. */
  enabled: boolean | null;
};

export type SetThreadMonitorJobSuggestionsResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  monitorJobSuggestionsEnabled?: boolean;
};

export type SetThreadJobMonitorCreationRequest = {
  backend?: "codex" | "claude" | AcpBackendId;
  threadId: ThreadIdentifier;
  enabled: boolean;
  federationTarget?: FederationTarget;
};

export type SetThreadJobMonitorCreationResponse = {
  threadId: ThreadIdentifier;
  enabled: boolean;
};

/**
 * Thread pins have two tiers: pins kept at top, then ordinary pins (see
 * `isKeptAtTopRank`). A direction move stays inside the pin's tier. An anchor
 * move adopts the anchor's tier. `keepAtTop` crosses tiers explicitly: `true`
 * moves the pin to the bottom of the kept tier, `false` to the top of the
 * ordinary pins.
 */
export type NavigationRelativePinMove = {
  key: string;
} & (
  | { direction: "up" | "down"; anchorKey?: never; placement?: never; keepAtTop?: never }
  | { anchorKey: string; placement: "before" | "after"; direction?: never; keepAtTop?: never }
  | { keepAtTop: boolean; direction?: never; anchorKey?: never; placement?: never }
);

export type ReorderThreadPinsRequest = {
  federationTarget?: FederationTarget;
  /**
   * Complete pinned order across ALL backends, first item at the top.
   * Entries are local (`buildThreadIdentityKey`) or federated
   * (`federatedThreadIdentityKey`) thread identity keys, so local and remote
   * pins can be interleaved without collapsing an owner collision. Pin order
   * is global, not per-backend (mirrors directory pinning).
   */
  threadKeys?: string[];
  /** Owner-revalidated move preserving every unloaded pin. Exclusive with threadKeys. */
  move?: NavigationRelativePinMove;
};

export type ReorderThreadPinsResponse = {
  /** Thread identity key -> pin rank. */
  pinnedRanks: Record<string, string>;
};

export type SetThreadParentRequest = {
  federationTarget?: FederationTarget;
  backend?: AppServerBackendKind;
  threadId: ThreadIdentifier;
  parentThreadId?: ThreadIdentifier | null;
  parentThreadBackend?: AppServerBackendKind | null;
  parentThreadInstanceId?: FederationInstanceId | null;
  /** Owner-side compare-and-set guard for a relationship read before an action. */
  expectedParent?: { threadId: ThreadIdentifier; backend: AppServerBackendKind; instanceId?: FederationInstanceId } | null;
};

export type SetThreadParentResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  parentThreadId?: ThreadIdentifier;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: FederationInstanceId;
};

export type NavigationRelativeChildMove = {
  threadId: ThreadIdentifier;
  anchorThreadId: ThreadIdentifier;
  placement: "before" | "after";
};

/** Versioned, per-owner archive boundary. Remote rows remain cached pins. */
export type ArchiveSubthreadPromotion = {
  archived: { backend: AppServerBackendKind; threadId: string; instanceId: string };
  /** The direct slot under the surviving ancestor, including older archives. */
  anchor: { backend: AppServerBackendKind; threadId: string; instanceId: string };
  expectedParent: { threadId: string; backend: AppServerBackendKind; instanceId?: string } | null;
  expectedChildOrder: string[];
  parent: { backend: AppServerBackendKind; threadId: string; instanceId: string } | null;
  parentSummary?: NavigationThreadSummary;
  parentInstanceLabel?: string;
  children: { ref: FederatedThreadRef; summary: NavigationThreadSummary; instanceLabel: string }[];
  dryRun?: boolean;
};

export type UpdateSubthreadOrderRequest = {
  federationTarget?: FederationTarget;
  backend?: AppServerBackendKind;
  parentThreadId: ThreadIdentifier;
} & (
  | { threadIds: ThreadIdentifier[]; insertAfter?: never; move?: never; archivePromotion?: never }
  | { threadIds?: never; move?: never; archivePromotion?: never; insertAfter: { threadId: ThreadIdentifier; sourceThreadId: ThreadIdentifier } }
  | { threadIds?: never; insertAfter?: never; archivePromotion?: never; move: NavigationRelativeChildMove }
  | { threadIds?: never; insertAfter?: never; move?: never; archivePromotion: ArchiveSubthreadPromotion }
);

export type UpdateSubthreadOrderResponse = {
  backend: AppServerBackendKind;
  parentThreadId: ThreadIdentifier;
  /** Relative moves acknowledge acceptance without returning the complete order. */
  threadIds?: ThreadIdentifier[];
};

export type SetSubthreadsCollapsedRequest = {
  federationTarget?: FederationTarget;
  backend?: AppServerBackendKind;
  parentThreadId: ThreadIdentifier;
  collapsed: boolean;
};

export type SetSubthreadsCollapsedResponse = {
  backend: AppServerBackendKind;
  parentThreadId: ThreadIdentifier;
  collapsed: boolean;
};

/**
 * Directory pinning (mirror of thread pinning, sans the `backend`
 * dimension). Directory keys are globally unique — a directory
 * contains threads from any backend, so the pin order is global, not
 * per-backend. The IPC handler additionally rejects non-`directory`
 * `kind` summaries (workspace / unlinked pseudo-directories cannot
 * be pinned).
 */
export type SetDirectoryPinRequest = {
  /** A remote-viewer window edits the selected owner's pins. */
  federationTarget?: FederationTarget;
  directoryKey: string;
  /** Rank within the pinned section. Null/undefined removes the pin. */
  pinnedRank?: string | null;
  /** Owner appends a new pin after its complete order; false removes it. */
  pinned?: boolean;
};

export type SetDirectoryPinResponse = {
  directoryKey: string;
  pinnedRank?: string;
};

export type ReorderDirectoryPinsRequest = {
  /** A remote-viewer window edits the selected owner's complete pin order. */
  federationTarget?: FederationTarget;
  /** Complete pinned order, first item at the top. */
  directoryKeys?: string[];
  /** Owner-revalidated move preserving every unloaded pin. Exclusive with directoryKeys. */
  move?: NavigationRelativePinMove;
};

export type ReorderDirectoryPinsResponse = {
  pinnedRanks: Record<string, string>;
};

export type SetDirectoryThreadsCollapsedRequest = {
  directoryKey: string;
  collapsed: boolean;
  /** The section to fold. Absent is Unpinned, the only section an older main process knows. */
  section?: "settled" | "snoozed";
  /**
   * Remote-viewer disclosures are viewer-owned display state. The target
   * namespaces the local preference; it is never routed to the owner.
   */
  federationTarget?: FederationTarget;
};

export type SetDirectoryThreadsCollapsedResponse = {
  directoryKey: string;
  collapsed: boolean;
  section?: "settled" | "snoozed";
};

/**
 * Tells the main-process PR poller which threads the operator is actually
 * looking at, so their PRs poll on the fast tier and everything else backs off.
 *
 * Main has no other way to know this — selection lives entirely in renderer
 * route state. Without this signal the poller can only treat every open project
 * equally, which is what forces the budget to be spread thin.
 */
export type SetPullRequestPollingFocusRequest = {
  /** Thread keys (`backend:threadId`) currently selected or on screen. */
  threadKeys: string[];
};

/** Ephemeral, window-owned interest in PR links; never attaches a PR to a thread. */
export type SetTranscriptPullRequestsRequest = {
  updates: { url: string; visible: boolean }[];
  removedUrls: string[];
};

export type TranscriptPullRequestStatuses = {
  statuses: { pr: PrSummary; fetchedAt: number }[];
  /**
   * Status keys of subscribed PR links whose number the forge says is not a
   * pull request (on GitHub, an issue or a stack). The chip resolves them as
   * forge references instead, and nothing polls them as PRs again.
   */
  notPullRequests?: string[];
};

export type PullRequestHostOutageReason =
  | "unreachable"
  | "rate_limited"
  | "server_error";

export type PullRequestHostOutage = {
  /** Canonical forge hostname (e.g. "github.com" or a GitHub Enterprise host). */
  host: string;
  reason: PullRequestHostOutageReason;
  /** Epoch milliseconds when this host entered its current outage. */
  startedAt: number;
};

/**
 * Ephemeral, owner-local polling health for PR hover cards.
 * `checkedAtByPrKey` carries only in-memory timestamps of successful live
 * provider reads (never persisted `pr_status_cache.fetched_at`), populated
 * while any host is in an outage so cards can state "Last checked …"
 * accurately without per-poll SQLite writes or navigation churn.
 */
export type PullRequestPollingHealthSnapshot = {
  outagesByHost: Record<string, PullRequestHostOutage>;
  checkedAtByPrKey: Record<string, number>;
};

export type RefreshThreadPullRequestsRequest = {
  backend?: AppServerBackendKind;
  /** Route the lookup to the instance that owns the thread and its checkout. */
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** Forge host for this lookup. Defaults to github.com while GitHub is the only provider. */
  provider?: PullRequestProvider;
  /**
   * Refresh intent controls main-process coalescing. Scheduled polling is
   * rate-limited globally and per PR; direct user interaction gets a much
   * shorter per-PR cooldown and bypasses the global GitHub token bucket.
   * Post-turn refreshes also bypass the scheduled bucket so a PR opened
   * during a turn can appear as soon as the turn ends.
   */
  trigger?: "scheduled" | "user" | "post-turn";
  /** Branch the renderer believes the thread is on. */
  branch: string;
  /**
   * Resolved cwds to ask `gh` about. The renderer pre-resolves
   * worktree-vs-local paths so the main process doesn't need to
   * re-walk the snapshot.
   */
  directoryPaths: string[];
  /** Include status freshness metadata in the response. Used by agent tools. */
  includeStatusFreshness?: boolean;
};

/**
 * Federation refresh intent. The owner resolves branch and checkout paths
 * from its maintained thread state instead of trusting viewer filesystem data.
 */
export type RefreshOwnedThreadPullRequestsRequest = Pick<
  RefreshThreadPullRequestsRequest,
  "backend" | "provider" | "threadId" | "trigger"
>;

export type DetachThreadPullRequestRequest = {
  backend?: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  pr: Pick<PrSummary, "provider" | "org" | "repo" | "number">;
};

export type DetachThreadPullRequestResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  detachedPrKeys: string[];
  prs: PrSummary[];
};

/**
 * A thread whose attached PR the operator merges from its PR card. A peer's
 * thread names its owner, which reads the method and runs the merge.
 */
export type ThreadPullRequestMergeTarget = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Set for a peer's thread; its owner merges, as `THREAD_PULL_REQUEST_MERGE_CAPABILITY`. */
  federationTarget?: FederationTarget;
};

/** The owner reads its project's method and merges a PR for a viewer. */
export const THREAD_PULL_REQUEST_MERGE_CAPABILITY =
  "thread_pull_request_merge_v1" satisfies FederationCapability;

/**
 * The merge method a thread's PR card starts on: the operator's last pick for
 * the thread's project, which to-do merge cards share, then Settings' default.
 */
export type ReadThreadPullRequestMergeResponse = {
  remembered?: PrMergeMethod;
  fallback: PrMergeMethod;
  /**
   * The thread's project label when its Forge Automation never merges its
   * pull requests. The card offers no merge and the owner refuses one. An
   * older owner leaves it out.
   */
  neverMergeProject?: string;
  /**
   * With `neverMergeProject`, the base branches the project still merges
   * into: a PR into one of them is offered as in any project. An older
   * owner leaves it out, and then no PR is offered.
   */
  mergeBranches?: string[];
};

export type MergeThreadPullRequestRequest = ThreadPullRequestMergeTarget & {
  /** One of the thread's attached PRs; main refuses any other. */
  url: string;
  method: PrMergeMethod;
  /** The pick came from the method list, so it becomes the project's. */
  rememberMethod?: boolean;
  /**
   * Operator explicitly chose to bypass branch protection / required checks
   * (GitHub `--admin`) when permitted by the forge.
   */
  bypassChecks?: boolean;
  /**
   * The PR is in a GitHub stack whose layers below it are still open, and the
   * operator chose to merge those layers with it: their numbers, as the card
   * listed them. GitHub's asynchronous merge lands every open layer below the
   * one merged, so main refuses when any other lower layer is open. Local
   * merges only: a peer's merge request does not carry it.
   */
  mergeOpenLayersBelow?: number[];
};

export type MergeThreadPullRequestResponse = {
  summary: string;
  /** Added to the base branch's merge queue rather than merged. */
  queued?: boolean;
};

/**
 * A viewer's request to the thread's owner, as
 * `backend.readThreadPullRequestMergeV1`. It names one of the owner's own
 * threads, which answers with a `ReadThreadPullRequestMergeResponse`.
 */
export type FederationReadThreadPullRequestMergeRequestV1 = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
};

/** A viewer's merge, as `backend.mergeThreadPullRequestV1`, run by the owner. */
export type FederationMergeThreadPullRequestRequestV1 = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  url: string;
  method: PrMergeMethod;
  rememberMethod?: boolean;
  bypassChecks?: boolean;
};

/**
 * The owner's answer to a viewer's merge. A refusal crosses as a result,
 * not a thrown error, so the viewer shows the owner's own reason.
 */
export type FederationMergeThreadPullRequestResultV1 =
  | ({ ok: true } & MergeThreadPullRequestResponse)
  | { ok: false; message: string };

export type AttachDirectoryToThreadRequest = {
  backend?: AppServerBackendKind;
  /** Route known remote directory paths to the instance that owns the thread. */
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** Absolute path the user picked from the system dialog. */
  path: string;
  /**
   * Backend the directory's launchpad should default to if the directory has
   * not already been registered.
   */
  preferredBackend?: AppServerBackendKind;
};

export type AttachDirectoryToThreadFailureReason =
  | "inaccessible"
  | "not-a-directory";

export type AttachDirectoryToThreadResponse =
  | {
      ok: true;
      backend: AppServerBackendKind;
      threadId: ThreadIdentifier;
      directory: LinkedDirectorySummary;
    }
  | {
      ok: false;
      backend: AppServerBackendKind;
      threadId: ThreadIdentifier;
      reason: AttachDirectoryToThreadFailureReason;
      message: string;
    };

export type DetachDirectoryFromThreadFailureReason =
  | "not-found"
  | "primary-directory"
  | "last-directory"
  | "not-attached";

export type DetachDirectoryFromThreadRequest = {
  backend?: AppServerBackendKind;
  /** Route detachment to the instance that owns the thread and its attachments. */
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  directory: Pick<
    LinkedDirectorySummary,
    "id" | "kind" | "label" | "path" | "worktreePath"
  >;
};

export type DetachDirectoryFromThreadResponse =
  | {
      ok: true;
      backend: AppServerBackendKind;
      threadId: ThreadIdentifier;
      directories: LinkedDirectorySummary[];
    }
  | {
      ok: false;
      backend: AppServerBackendKind;
      threadId: ThreadIdentifier;
      reason: DetachDirectoryFromThreadFailureReason;
      message: string;
    };

export type PullRequestProviderAvailability = {
  provider: string;
  cli: ForgeCli;
  available: boolean;
  error?: string;
};

export type RefreshThreadPullRequestsResponse = {
  providerAvailable?: boolean;
  providerAvailability?: PullRequestProviderAvailability[];
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  provider: PullRequestProvider;
  prs: PrSummary[];
  /**
   * Wall-clock ms for the provider/cache check that produced the returned
   * statuses. Undefined means no successful provider check has been recorded.
   */
  lastStatusCheckAt?: number;
  /** Milliseconds elapsed since `lastStatusCheckAt`, computed by main. */
  lastStatusCheckAgeMs?: number;
  /** True when main accepted this request and started a provider refresh. */
  refreshStarted?: boolean;
  /**
   * Present when main intentionally skipped the refresh because the attached
   * remote instance is disconnected/unsupported, the thread no longer exists,
   * or the owner has no PR refresh context for the thread.
   */
  skippedReason?:
    | "remote_refresh_unsupported"
    | "remote_peer_unavailable"
    | "thread_not_found"
    | "no_refresh_context";
  /** GitHub CLI availability; use providerAvailable for provider-neutral callers. */
  ghAvailable: boolean;
  /**
   * True when main short-circuited the gh fetch because the lookup's
   * known PRs are already in terminal lifecycle states (`merged` or
   * `closed`). Returned PRs are the persisted overlay snapshot.
   */
  shortCircuited?: boolean;
};

export type GhStatus = {
  permissionState?: "sufficient" | "limited" | "insufficient" | "unknown";
  /** `gh` binary discovered. */
  installed: boolean;
  /** Resolved command path PwrAgent will spawn. */
  command?: string;
  /** Version parsed from `gh --version`. */
  version?: string;
  /** Discovery candidates checked while resolving gh. */
  discovery?: DesktopGhDiscoverySnapshot;
  /** Authenticated against github.com. */
  loggedIn: boolean;
  /** Login name parsed from `gh auth status`. */
  account?: string;
  /** OAuth/PAT scopes. */
  scopes: string[];
  /** True when scopes include `repo` (or `public_repo` for restricted). */
  hasRepoScope: boolean;
  /** Raw stderr/stdout from `gh auth status`, for displaying in the UI. */
  rawOutput?: string;
  /** Why we returned this result, for display in the UI. */
  reason?: string;
};

export type GlabStatus = GhStatus & { host: string };

export type GetGlabStatusRequest = {
  recheck?: boolean;
  host?: string;
};

export type GetGhStatusRequest = {
  /** When true, invalidate the cached `gh --version` probe and re-check. */
  recheck?: boolean;
};

/**
 * Persisted per-directory overlay. Carries directory pin order and
 * directory-specific display preferences. Mirrors
 * `ThreadOverlayState`'s "single JSON payload per row, keyed by
 * identity" pattern.
 */
export type DirectoryOverlayState = {
  /**
   * Stable directory key from the navigation snapshot. Matches the
   * `key` field on `NavigationDirectorySummary`. For `kind:
   * "directory"` summaries this is `"directory:<path>"`; the pin
   * IPC handler rejects any non-directory key so workspace /
   * unlinked summaries never land here.
   */
  directoryKey: string;
  /** User-curated position in the pinned section. Undefined = unpinned. */
  pinnedRank?: string;
  /** Hide unpinned directory threads while leaving pinned threads visible. */
  directoryThreadsCollapsed?: boolean;
  /** The Settled section's fold. Absent means folded. */
  settledCollapsed?: boolean;
  /** The Snoozed section's fold. Absent means folded. */
  snoozedCollapsed?: boolean;
  /**
   * Per-project Forge Automation. Absent means the defaults. Owner-scoped:
   * only the instance that owns the project's threads stores or enforces it.
   */
  forgeAutomation?: ProjectForgeAutomation;
};

/** Operator authorization for one existing linked checkout, never inferred
 * from a provider cwd, PR link, or repository trust. Identity changes revoke it. */
export type ThreadWorktreeRegistration = {
  worktreePath: string;
  gitDirectory: string;
  commonDirectory: string;
  checkoutIdentity: string;
  gitDirectoryIdentity: string;
  authorizedAt: number;
  requestedBy: { backend: AppServerBackendKind; threadId: string };
};

export type ThreadOverlayState = {
  /** Clone-qualified stack roots for which this thread is the lead. */
  stackLead?: string[];
  codexSkillProfile?: CodexThreadSkillProfile;
  /** This Codex thread uses MCP for PwrAgent tools. Absent means Dynamic Tools. */
  codexAgentToolsMcp?: true;
  /** Explicit native IPC selection. Older MCP overlays use HTTP. */
  codexAgentToolsMcpTransport?: "stdio";
  /** Names needed for capability guidance and Research admission in the initial Codex dynamic catalog. */
  codexCapabilityToolNames?: string[];
  /** Older capability lists omitted checkout tools even when Codex received them. */
  codexCheckoutToolsRecorded?: true;
  /** Absent follows the profile default. */
  monitorJobSuggestionsEnabled?: boolean;
  jobMonitorCreationEnabled?: boolean;
  /** Durable once-per-turn reminder claim, including failed delivery attempts. */
  monitorJobSuggestionTurnId?: string;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Canonical owner title, retained in compact navigation overlays. */
  title?: string;
  titleSource?: AppServerThreadTitleSource;
  /** Native name acknowledged by the owner; a later provider rename supersedes it. */
  titleNativeName?: string;
  agent?: ThreadAgentMetadata;
  queuedAgentChange?: {
    agent: NavigationLaunchpadAgent | null;
    requestedAt: number;
    error?: string;
  };
  /**
   * Per-thread Token Miser override. `true`/`false` force the gate on or off
   * for this thread regardless of the global setting; absent means follow the
   * global setting. Set from the composer's thread menu — gating adds a
   * synchronous helper round trip per large tool result, so a latency-
   * sensitive thread wants a way to opt out without touching Settings.
   */
  tokenMiserEnabled?: boolean;
  /** The operator exempted this thread's checkout from idle hibernation,
   * until they turn it back off. */
  keepCheckoutAwake?: boolean;
  executionMode?: ThreadExecutionMode;
  /**
   * Timestamp of the source that last established `executionMode`.
   * ACP navigation reconciliation uses this to reject older list snapshots.
   */
  executionModeUpdatedAt?: number;
  model?: string;
  reasoningEffort?: string;
  reasoningEffortsByModel?: Record<string, string>;
  /** Last provider model-migration revision acknowledged by this thread. */
  modelMigrationRevision?: string;
  /** Last explicit model/reasoning change made outside a migration. */
  modelSettingsManuallyUpdatedAt?: number;
  serviceTier?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  /** MCP connections supplied to this thread's harness. */
  mcpConnectionIds?: string[];
  /**
   * Shared revocation revision, replaced when an edit changes the set of
   * MCP connections. A reorder or a provider-servers toggle keeps it.
   */
  mcpSelectionRevision?: string;
  /**
   * Whether the backend's own configured MCP servers stay available to the
   * thread. Undefined means yes. Only Codex can honor `false`; see
   * `SetThreadMcpConnectionsRequest`.
   */
  mcpProviderServersEnabled?: boolean;
  /** Saved operator preference; global PR polling and Auto-fix gates control its effect. */
  prAutoDispatchEnabled?: boolean;
  /** Joined from the durable dispatch table for navigation; never stored in overlay JSON. */
  prAutoDispatchPending?: ThreadPrAutoDispatchPending;
  gitBranch?: string;
  observedGitBranch?: string;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  /**
   * Version of the PwrAgent-managed PDF tool surface supplied when this Codex
   * thread was created. Version 2 uses a loopback MCP server that can return
   * page images; older threads use a bounded initial-image fallback because
   * their initial dynamic-tool catalog cannot be replaced on resume.
   */
  messagingPdfToolCatalogVersion?: number;
  lastSeenAt?: number;
  lastSeenUpdatedAt?: number;
  dismissedAt?: number;
  snoozedUntil?: number;
  snoozedAt?: number;
  /** Compact read-only projection of latest `turnFailureLog` timestamp; not persisted directly. */
  lastTurnFailedAt?: number;
  /**
   * Records a local archive tombstone when Codex reports that the thread's
   * rollout is already missing. Codex can continue returning stale metadata
   * for that thread from `thread/list`; PwrAgent filters tombstoned rows so
   * they do not reappear after refresh or restart.
   */
  archiveTombstonedAt?: number;
  /** A restore counts as activity even when the provider keeps its old timestamp. */
  archiveRestoredAt?: number;
  /** Durable start of the current archived retention period. */
  archiveRetentionStartedAt?: number;
  retainedBranchDriftPairs?: ThreadBranchDriftPair[];
  extraLinkedDirectories: LinkedDirectorySummary[];
  worktreeRegistrations?: ThreadWorktreeRegistration[];
  /**
   * Worktrees this thread created and then left with a fresh-start move.
   * They stay on disk and are not the thread's workspace. Only thread
   * archive reads them, so it can checkpoint and remove them as before.
   */
  retainedWorktrees?: LinkedDirectorySummary[];
  worktreeSnapshots?: WorktreeSnapshotSummary[];
  /**
   * Cached repository resolution for an ACP worktree thread. ACP sessions
   * only report their working directory; mapping a tool-managed worktree cwd
   * to its parent repository checkout requires following the worktree's `.git`
   * gitdir link (filesystem only — we never spawn git for this). That mapping
   * is immutable for a given worktree path, so we resolve it once and persist
   * it here, then reuse it on every later thread-list read instead of touching
   * the filesystem again. `cwd` records the session directory the resolution
   * was computed for, so a session rebind to a different workspace re-resolves.
   * `directory` is repo-rooted (`path` = repo, `worktreePath` = the worktree),
   * which is what lets the thread group under its repository row alongside
   * Codex threads of the same repo. Only successful resolutions are stored;
   * a non-worktree / vanished cwd is left uncached so it is retried cheaply.
   */
  acpWorktreeDirectory?: {
    cwd: string;
    directory: LinkedDirectorySummary;
  };
  /**
   * Per-thread emoji reactions. Single-user model: each emoji appears at
   * most once, ordered by insertion. Used as personal status markers
   * (e.g., "needs follow-up"), not multi-user voting.
   */
  reactions?: string[];
  /** Present while the thread is locked against new turns. See {@link ThreadLock}. */
  lock?: ThreadLock;
  /**
   * Consolidated tool-output incident state for this thread: when it first
   * warned, what the operator dismissed, and what they muted. Persisted so an
   * undismissed incident is still waiting when the thread is reopened, and so
   * the cost baseline does not reset on restart.
   */
  toolIncidentNotice?: ThreadToolIncidentNoticeState;
  /**
   * Set when a local renderer confirms receipt of the total-spend alert. The
   * boundary is intentionally threshold-independent: total spend is a single
   * thread-lifetime warning, even when the configured threshold later moves.
   */
  threadSpendAlertedAt?: number;
  /** Durable alert payload retained until a local renderer acknowledges it. */
  threadSpendAlertPending?: ThreadSpendAlert;
  /** User-curated position in the pinned section. Undefined means unpinned. */
  pinnedRank?: string;
  /** Owner-local revision of the last pin, settle, or snooze change. */
  placementRevision?: string;
  /** Settled by the operator; cleared by Unsettle, a pin, archive, or any turn start. */
  settledAt?: number;
  /**
   * UI-only parent relationship. This does not grant the child agent
   * access to the parent transcript or state.
   */
  parentThreadId?: ThreadIdentifier;
  /** Provider that owns `parentThreadId`; defaults to this thread's provider. */
  parentThreadBackend?: AppServerBackendKind;
  /** Federation instance that owns the parent when it differs from this thread's owner. */
  parentThreadInstanceId?: FederationInstanceId;
  /**
   * Set only when this thread was created by forking another thread
   * (`thread/fork`). Records the source thread the fork inherited its context
   * from. Distinct from `parentThreadId`, which is an overloaded UI grouping
   * marker also set by `startThread` grouping, manual reparent, and sub-agent
   * rollup. Pricing uses this as the authoritative "this thread inherited a
   * copied-in history" signal so the fork-point context is not re-billed here.
   */
  forkSourceThreadId?: ThreadIdentifier;
  /**
   * True once the fork-point inherited-usage line (`scope: "fork-baseline"`)
   * has been persisted for this fork. Guards one-time capture of the inherited
   * baseline across restarts. Only meaningful when `forkSourceThreadId` is set.
   */
  forkBaselineCaptured?: boolean;
  /** Child thread ids in user-curated order, stored on the parent. */
  subthreadOrder?: ThreadIdentifier[];
  /** Persisted disclosure state for the parent's child section. */
  subthreadsCollapsed?: boolean;
  /**
   * Pull requests known for this thread, persisted across restarts so chips
   * appear instantly on relaunch. The list is append-only by PR identity for
   * sidebar/history purposes; status refreshes replace matching entries.
   */
  prs?: PrSummary[];
  /**
   * Normalized PR status keys the user removed from this thread. Refreshes
   * keep collecting provider state, but these keys stay hidden until a future
   * explicit re-attach flow exists.
   */
  detachedPrKeys?: string[];
  /**
   * Detached PR summaries retained for non-UI bookkeeping. These PRs stay
   * hidden from `prs`, but merged commit SHAs still need to classify local
   * worktree commits after a remote PR branch is deleted.
   */
  detachedPrs?: PrSummary[];
  /** Wall-clock ms when `prs` was last refreshed via gh. */
  prsFetchedAt?: number;
  /**
   * Stable key for the branch + directory inputs used by the last PR
   * refresh. Main only reuses a recent `prs` result when the current
   * request matches this key.
   */
  prsRefreshKey?: string;
  /**
   * PwrAgent-managed review markers and successful result artifacts. These
   * supplement the parent provider transcript because managed review child
   * threads are intentionally ephemeral.
   */
  managedReviewEntries?: AppServerThreadReviewEntry[];
  /**
   * Managed-review result entry ids that still need to be supplied to the
   * parent ACP agent. The review text remains in `managedReviewEntries`; this
   * list is only durable delivery metadata.
   */
  pendingManagedReviewContextEntryIds?: string[];
  /*
   * Delegated sub-agent and task-monitor cards are not overlay state. They
   * live one row per card in the desktop `thread_sub_agents` table, because a
   * busy thread accumulates thousands of Token Miser gate cards and every
   * overlay read and write used to carry all of them.
   */
  /** Durable origin metadata for threads created by an Agent handoff tool. */
  handoffOrigin?: ThreadHandoffOrigin;
  /** Durable unborn-thread marker, cleared when the first action starts. */
  scheduledStart?: ThreadScheduledStart;
  /**
   * Pending permission mode change waiting for the active turn to end.
   * Lives in registry memory only — the overlay store does NOT serialize
   * these fields across app restart. Surfaced on the navigation
   * snapshot so renderer + messaging can render the queued state.
   */
  queuedExecutionMode?: ThreadExecutionMode;
  queuedNativeMode?: string;
  queuedExecutionModeAt?: number;
  /**
   * Per-thread permission-mode transition audit log. Persisted to the
   * overlay store, capped at `MAX_PERMISSION_TRANSITION_LOG_ENTRIES`
   * (oldest-first eviction). Each entry records a `queued`, `applied`,
   * or `cancelled` transition; entries linked by the same `queueId`
   * represent the lifecycle of one queued change.
   */
  permissionTransitionLog?: ThreadPermissionTransition[];
  /**
   * Per-thread messaging binding transition audit log. Persisted to
   * the overlay store and rendered as synthetic transcript activity
   * entries for channel bind/unbind actions.
   */
  messagingBindingTransitionLog?: ThreadMessagingBindingTransition[];
  /**
   * Per-thread turn-failure audit log. Persisted to the overlay store,
   * capped at `MAX_TURN_FAILURE_LOG_ENTRIES` (oldest-first eviction).
   * Each entry records a backend `turn/failed` outcome and is rendered as
   * a synthetic `turn-failed:<turnId>` transcript activity entry.
   */
  turnFailureLog?: ThreadTurnFailure[];
  /**
   * Most recent automatic Codex invalid-ID repair reservation. Kept outside
   * the capped failure log so high failure volume cannot evict the durable
   * five-minute cooldown guard.
   */
  codexInvalidIdRecoveryLastAttemptedAt?: number;
  /**
   * Per-thread questionnaire audit log. Persisted to the overlay store,
   * capped at `MAX_QUESTIONNAIRE_ACTIVITY_LOG_ENTRIES` (oldest-first
   * eviction). Each entry records a request-user-input questionnaire and
   * its terminal answer/cancel state so cross-surface input remains visible
   * in the transcript after hydration.
   */
  questionnaireActivityLog?: ThreadQuestionnaireActivity[];
  /**
   * Latest rewind marker. Recording a rewind clears the thread's previous
   * supplemental transcript history, including older rewind markers.
   */
  rewindLog?: ThreadRewindRecord[];
  /**
   * Per-thread child-thread launch audit log. Persisted to the overlay store,
   * capped at `MAX_LAUNCHED_THREAD_LOG_ENTRIES` (oldest-first eviction).
   * Records child threads created via agent tools (`handoff_task`,
   * `create_instance_thread`) so a durable card with a live ThreadChip
   * stays visible in the parent transcript.
   */
  launchedThreadLog?: ThreadLaunchedThread[];
};

export const MAX_LAUNCHED_THREAD_LOG_ENTRIES = 100;

export type ThreadLaunchedThreadSource =
  | "handoff_task"
  | "create_instance_thread"
  | "todo";

export type ThreadLaunchedThread = {
  /** Stable deduplication id (e.g. handoffId or create_instance_thread id). */
  id: string;
  source: ThreadLaunchedThreadSource;
  /** Epoch ms when the child thread was launched. */
  occurredAt: number;
  /** Concise headline shown on the transcript card. */
  title: string;
  /** Optional summary text. */
  detail?: string;
  /** Optional target project display label. */
  projectLabel?: string;
  /** Optional plan/checklist step labels. */
  steps?: string[];
  startedThread: {
    backend: AppServerBackendKind;
    threadId: string;
    instanceId?: string;
    instanceLabel?: string;
    setupFailure?: string;
  };
  seedMode?: "clean" | "fork";
  groupingMode?: "subthread" | "none";
  workspaceMode?: string;
  turnStartFailure?: string;
  todoId?: string;
};

/**
 * Maximum number of permission-mode transition entries retained per
 * thread in the audit log. Older entries are evicted oldest-first when
 * the cap is exceeded.
 */
export const MAX_PERMISSION_TRANSITION_LOG_ENTRIES = 100;

export const MAX_IMMUTABLE_USAGE_ACTIVITY_ENTRIES = 100;

export const MAX_MANAGED_REVIEW_ENTRIES = 100;

export type ThreadPermissionTransitionStatus =
  | "queued"
  | "applied"
  | "cancelled";

/**
 * One entry in the per-thread permission-mode audit log. `queueId`
 * links the queued / applied|cancelled pair belonging to a single
 * user-initiated queue lifecycle.
 */
export type ThreadPermissionTransition = {
  /** ULID-shaped id, used as React key + dedupe. */
  id: string;
  fromExecutionMode: ThreadExecutionMode;
  toExecutionMode: ThreadExecutionMode;
  /**
   * Optional provider-native labels for non-Codex access modes. Codex
   * transitions continue to derive labels from the execution-mode enum.
   */
  fromLabel?: string;
  toLabel?: string;
  status: ThreadPermissionTransitionStatus;
  /** Epoch ms. */
  occurredAt: number;
  /**
   * Stable id linking the entries that belong to a single queue
   * lifecycle. Present on `queued` entries and propagated to the
   * matching `applied` / `cancelled` entry. Absent for
   * apply-immediately transitions (no queue lifecycle to link).
   */
  queueId?: string;
  /**
   * Optional human-readable note attached to the transition. Used to
   * record edge-case reasons such as auto-cancellation after repeated
   * flush failures.
   */
  note?: string;
};

/**
 * Maximum number of messaging binding transition entries retained per
 * thread. Kept separate from permission transitions so either audit
 * stream can roll independently without evicting the other.
 */
export const MAX_MESSAGING_BINDING_TRANSITION_LOG_ENTRIES = 100;

export type ThreadMessagingBindingTransitionAction = "bound" | "unbound";

/**
 * One entry in the per-thread messaging binding audit log. The title
 * fields mirror `MessagingThreadBindingSummary` so renderer code can
 * format the same conversation breadcrumb without inspecting adapter
 * routing state.
 */
export type ThreadMessagingBindingTransition = {
  id: string;
  action: ThreadMessagingBindingTransitionAction;
  bindingId: string;
  platform: MessagingChannelKind;
  conversationKind?: MessagingConversationKind;
  conversationTitle?: string;
  parentTitle?: string;
  ancestorTitle?: string;
  /** Epoch ms. */
  occurredAt: number;
};

/**
 * Maximum number of turn-failure entries retained per thread in the
 * audit log. Older entries are evicted oldest-first when the cap is
 * exceeded. Kept separate from the permission/messaging audit streams
 * so each rolls independently.
 */
export const MAX_TURN_FAILURE_LOG_ENTRIES = 100;

export type ThreadCodexInvalidIdRecovery = {
  /** Stable id shared by every transcript marker for this recovery attempt. */
  attemptId: string;
  /** Epoch ms when PwrAgent durably reserved the recovery attempt. */
  attemptedAt: number;
  /** Epoch ms when the persisted rollout repair completed successfully. */
  repairedAt?: number;
  /** Epoch ms immediately before PwrAgent resubmitted the failed request. */
  retrySubmittedAt?: number;
  /** Codex turn id returned for the one automatic resubmission. */
  retryTurnId?: string;
  /** Epoch ms when the repair or automatic resubmission failed. */
  failedAt?: number;
  /** Failure surfaced while repairing or resubmitting. */
  failure?: string;
  /** Durable backup created before the rollout rewrite. */
  backupPath?: string;
  /** Number of invalid message ids removed by the repair. */
  removedMessageIdCount?: number;
};

/**
 * One entry in the per-thread turn-failure audit log. Persisted via the
 * overlay store and materialized by the renderer into a durable
 * `turn-failed:<turnId>` transcript activity entry at the moment the
 * turn failed. This is how a backend `turn/failed` outcome survives both
 * `readThread` reconciliation and app restart — Codex does not persist a
 * failure marker in its own transcript, so we keep our own.
 */
export type ThreadTurnFailure = Pick<import("../turn-error").ThreadTurnError,
  "errorCode" | "codexErrorInfo" | "httpStatusCode"> & {
  /** Stable id, used as a React key + dedupe handle. */
  id: string;
  /**
   * The failed turn's id. The renderer derives the synthetic transcript
   * entry id (`turn-failed:<turnId>`) from this, which also lets it dedupe
   * against backends (e.g. ACP) that already emit their own failure entry.
   */
  turnId: string;
  /** Human-readable failure reason surfaced from the backend event. */
  error: string;
  /**
   * Epoch ms when the failure was observed. Preserved verbatim as the
   * transcript entry timestamp so the warning lands where it happened.
   */
  occurredAt: number;
  /**
   * PwrAgent's narrowly scoped Codex history-recovery audit trail for this
   * failed turn. Persisted before repair begins so cooldown enforcement and
   * transcript context survive process restarts.
   */
  codexInvalidIdRecovery?: ThreadCodexInvalidIdRecovery;
};

/**
 * Maximum number of questionnaire interactions retained per thread.
 * Kept separate from the other audit streams so a thread with many
 * user-input turns does not evict permission or messaging history.
 */
export const MAX_QUESTIONNAIRE_ACTIVITY_LOG_ENTRIES = 100;

/**
 * A rewind, as the transcript's marker row shows it. The provider's own
 * record of what it changed stays with the provider.
 */
export type ThreadRewindRecord = {
  id: string;
  /** Epoch ms; places the marker where the removed turns were. */
  occurredAt: number;
  /** Turns the rewind removed, when the caller counted them. */
  removedTurnCount?: number;
  /** Files the rewind restored; absent for a conversation-only rewind. */
  restoredFileCount?: number;
  /** The provider kept the removed turns, so the rewind can be undone. */
  undoable?: boolean;
  /** Set once the rewind is undone; the marker no longer shows. */
  undoneAt?: number;
};

export type ThreadQuestionnaireActivityStatus =
  | "pending"
  | "submitted"
  | "cancelled";

export type ThreadQuestionnaireActivityQuestion = {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret?: boolean;
  options?: Array<{
    label: string;
    description?: string;
  }>;
};

export type ThreadQuestionnaireActivityAnswer = {
  answers: string[];
};

/**
 * One entry in the per-thread questionnaire audit log. `requestId`
 * is the durable deduplication key. Answers are already redacted for
 * secret questions before they are persisted here.
 */
export type ThreadQuestionnaireActivity = {
  id: string;
  requestId: string;
  threadId: ThreadIdentifier;
  turnId?: string;
  itemId?: string;
  status: ThreadQuestionnaireActivityStatus;
  questions: ThreadQuestionnaireActivityQuestion[];
  answers?: Record<string, ThreadQuestionnaireActivityAnswer | undefined>;
  createdAt: number;
  updatedAt: number;
};

export type ThreadBranchDriftPair = {
  expectedBranch: string;
  observedBranch: string;
  retainedAt: number;
};

export type DirectoryLaunchpadOverlayState = NavigationLaunchpadDraft;

/** Revalidate complete owner membership before removing a registration. */
export type RemoveNavigationDirectoryRequest = {
  directoryKey: string;
  /** Archive owner-resolved members first, then recheck that the directory is empty. */
  archiveThreads?: boolean;
  displayedMembershipRevision?: string;
  federationTarget?: FederationTarget;
};
export type RemoveNavigationDirectoryResponse = {
  directoryKey: string;
  cleanup?: ArchiveThreadCleanupResult[];
  registrationRetained?: true;
  /** Archive Threads left these threads, and the project, because they were working. */
  skippedBusy?: number;
};

/** Resolve complete directory membership on its owner; never accept a renderer row allowlist. */
export type MarkNavigationDirectorySeenRequest = {
  directoryKey: string;
  displayedMembershipRevision?: string;
  federationTarget?: FederationTarget;
};
export type MarkNavigationDirectorySeenResponse = { directoryKey: string; changedCount: number };

export type NavigationAttentionViewReleaseRequest = { viewId: string; federationTarget?: FederationTarget };
