import type { CelestialIconId } from "./celestial";
import type {
  OutpostModelProxyListenerRejection,
  OutpostModelProxyRuntimeSnapshot,
  OutpostModelProxyStatusEntry,
} from "../outpost-model-proxy";
import type {
  AppServerBackendKind,
  AppServerBackendScope,
  AppServerThreadSummary,
  ThreadExecutionMode,
  ThreadIdentifier,
} from "./normalized-app-server";

export const FEDERATION_PROTOCOL_VERSION = 1;
export const FEDERATION_INVITE_VERSION = 1;
export const FEDERATION_TRANSPORT_VERSION = 1;

export const FEDERATION_CAPABILITIES = [
  "pwf3_ready_v1",
  "remote_window",
  "thread_navigation",
  "navigation_snapshot_deltas",
  "navigation_page_deltas_v1",
  "navigation_range_revalidation_v1",
  "navigation_group_invalidations",
  "thread_grouping",
  "archive_subthread_promotion_v1",
  "thread_parent_mutation_v1",
  "thread_detail",
  "turn_control",
  "durable_turn_requests_v1",
  "durable_steer_requests_v1",
  "scheduled_actions",
  "pending_request_control",
  "environment_actions",
  "remote_project_management_v1",
  "launchpad_metadata",
  "federated_search",
  "messaging_route",
  "messaging_destinations",
  "messaging_files",
  "messaging_original_attachments_v1",
  "pwrsnap_connection",
  "gateway_relay",
  /**
   * The sender enforces full split horizon on `federation.peerDirectoryPage`
   * (never echoing connected or disconnected entries learned from a neighbor
   * back to that neighbor, and sending only connected downstream peers
   * upstream to its configured gateway).
   */
  "peer_directory_split_horizon_v1",
  "peer_roles_v1",
  /** A member declares its own containment; a contained declaration is sticky at the receiver. */
  "member_role_declaration_v1",
  "outpost_host_policy_v1",
  "outpost_model_sync_v1",
  "outpost_self_update_v1",
  "contained_messaging_upload_v1",
  "remote_pty",
  "service_forward_v1",
  /** Windowed, owner-pushed service streams; see `FEDERATION_SERVICE_V2_CAPABILITY`. */
  "service_forward_v2",
  "file_push",
  "thread_handoff",
  /**
   * The receiver imports continuation handoffs (package v3): a fresh thread on
   * any backend from a summary, with Git state as a bundle.
   */
  "thread_handoff_continuation_v1",
  "file_pull",
  "event_subscriptions",
  "turn_input_blobs",
  "resumable_blobs",
  "transport_brotli",
  "shutdown_notice",
  /**
   * The owner announces every change to the directory set it serves, while
   * a viewer holds a `directory_set` subscription. See
   * `NAVIGATION_DIRECTORY_SET_CHANGED_METHOD`.
   */
  "navigation_directory_set_events",
  /**
   * The owner answers `backend.moveQueuedTurn`, so a viewer can reorder the
   * thread's queued messages. A viewer offers no drag without it.
   */
  "turn_queue_reorder",
  /** Owner-side gateway inventory and per-thread MCP selection. */
  "thread_mcp_connections",
  /** The owning instance accepts per-thread Job Monitor creation settings. */
  "thread_job_monitor_control",
  /** Owner-local To-do and tracked review reads, mutations, and invalidations. */
  "thread_todos",
  /**
   * The owner answers `threadTodos.snapshot` and sends `thread/todos/delta`
   * events, so a viewer applies card changes instead of re-listing. A viewer
   * keeps `threadTodos.list` and the change markers without it.
   */
  "thread_todo_feed",
  /**
   * The owner applies a handoff card's Where, environment and speed from
   * `threadTodos.runAction`, sends the model to a peer start, and answers
   * `threadTodos.listDispatchEnvironments`. A viewer shows an older owner's
   * card with its model chip only.
   */
  "thread_todo_dispatch_target",
  /** The owner accepts messageTarget on a handoff instead of starting a thread. */
  "thread_todo_message",
  /** The owner accepts startNewThread on a handoff proposed for an existing thread. */
  "thread_todo_start_from_message",
  /**
   * The owner answers `threadTodos.raisePlan`, raising a handoff card's
   * steps as the started thread's own `plan` card. A viewer starting a
   * thread there sends the prompt alone without it.
   */
  "thread_todo_plan",
  /**
   * The owner honors a handoff card's `placement` and the operator's pick
   * from `threadTodos.runAction`. A viewer shows an older owner's card as a
   * sub-thread, which is what that owner makes, and sends no placement.
   */
  "thread_todo_placement",
  /**
   * The owner files a handoff's thread as a sibling of the raising thread,
   * and does so when the card names no placement. A viewer offers Sibling
   * only to such an owner, and treats an older owner's default as a
   * sub-thread.
   */
  "thread_todo_placement_sibling",
  /**
   * A start card's owner stores an operator's Access pick
   * (`threadTodos.setAccess`) and applies the destination's own access
   * modes. A viewer offers the Access menu only on such an owner's cards.
   */
  "thread_todo_access",
  /** Owner-persisted async question dismissals and change notifications. */
  "operator_questions",
  "operator_requests",
  /**
   * The owner answers `backend.setQueuedTurnPaused` and skips paused entries
   * when it dispatches, so a viewer can pause the thread's queued messages.
   * A viewer offers no pause without it.
   */
  "turn_queue_pause",
  /** The owner accepts attempt-qualified sub-agent dismissals under turn_control. */
  "sub_agent_failure_dismissal",
  /**
   * The owner accepts `THREAD_DISPLAY_MAX_ACCOUNTING_TURNS` turns in one
   * accounting display read and `THREAD_DISPLAY_MAX_PAGE_ROWS` rows in one
   * display page, so a viewer refresh is one read per resource. A viewer
   * keeps the legacy 256-turn chunks and 20-row pages without it.
   */
  "thread_display_bulk_reads",
  /**
   * The owner answers `backend.readTurnAssistantReply` with one finished
   * turn's reply, its images materialized. A messaging gateway without it
   * reads a transcript page at every bound turn end.
   */
  "turn_assistant_reply",
  /**
   * The owner answers `backend.manageThreadPrWatchesV1`: a viewer reads a
   * thread's watch history, stops a watch, and arms Watch CI there. Its
   * navigation rows also carry `prCiWatches`. A viewer shows an older
   * owner's watches read-only.
   */
  "thread_pr_watch_control_v1",
  /**
   * The owner answers `backend.readThreadPullRequestMergeV1` and
   * `backend.mergeThreadPullRequestV1`: a viewer merges a PR attached to one
   * of the owner's threads from its PR card, and the owner validates and
   * runs it as its own window's merge. A viewer offers no merge without it.
   */
  "thread_pull_request_merge_v1",
  /**
   * The owner sends each of its Directories projects' Forge Automation on
   * its rows and answers `backend.setProjectForgeAutomation`,
   * `backend.listProjectHeldWakeups` and `backend.resolveProjectHeldWakeups`.
   * A viewer offers no Forge Automation menu items without it.
   */
  "project_forge_automation",
  /**
   * The owner reads `prKey` on `backend.setThreadPrAutoDispatch` as one
   * PR's Auto-fix switch, and its navigation rows carry `autoFixOff` on that
   * PR. An older owner would toggle the whole thread, so a viewer offers no
   * per-PR switch without it.
   */
  "thread_pull_request_auto_fix_v1",
  /**
   * The owner answers `backend.manageThreadDependencies`: a viewer manages
   * Continue After on the owner's threads, finds the owner's registrations
   * that wait on its own threads, and marks a prerequisite done there. A
   * viewer offers Continue After on an older owner's threads read-only.
   */
  "thread_dependencies_v1",
  /**
   * The owner keeps the messaging contact a Continue After create carries,
   * so the turn the wait starts is checked against that contact's role. A
   * viewer refuses a contact's create toward an owner without it, which
   * would run the wait as the peer.
   */
  "thread_dependency_provenance_v1",
  /**
   * The owner records, on its `marked_done` wait, that the owner of the
   * prerequisite thread told that thread about it (`record_notice`). The
   * prerequisite's owner tells a peer's wait only through an owner with it,
   * so an owner that cannot keep the record is never told again and again.
   */
  "thread_dependency_notices_v1",
  "thread_dependency_turns_v1",
  /**
   * The owner takes `hold` on its `marked_done` waits: the prerequisite's
   * thread says why it is not done yet, and whether only the operator can
   * unblock it. A viewer sends a hold only to an owner with it.
   */
  "thread_dependency_holds_v1",
  /**
   * The owner shows a hold on the operator on the prerequisite thread it
   * keeps, and takes `check_notices` when a peer's hold on one changes. For
   * an owner without it the waiting thread keeps the request.
   */
  "thread_dependency_requests_v1",
  /**
   * Owner-local Research runs, Harness reads/imports/execution, and live
   * `thread/research/changed` notifications. The owner stays the only writer
   * and keeps all Harness secrets local.
   */
  "thread_research",
  /**
   * The owner answers `agentNotifications.snapshot` and
   * `agentNotifications.manage`, and sends `agentNotifications/updated` to
   * `agent_notifications` subscribers, so a viewer shows the owner's agent
   * notices. The owner keeps them, their schedule, bounds and read state.
   */
  "agent_notifications",
  /**
   * The owner holds Settle and Snooze on its threads (`settledAt`,
   * `snoozedUntil`, `snoozedAt`, and its projects' Settled/Snoozed sections)
   * and answers `backend.setThreadSettledV1`, `backend.settleDirectoryUnpinnedV1`,
   * and `backend.setThreadSnoozeV1`. A viewer offers neither Settle nor Snooze
   * on an older owner's threads.
   */
  "thread_settle_snooze",
  /**
   * The owner switches a thread's branch and commits and pushes its checkout
   * for a viewer, from Details › Folders & git. See
   * `THREAD_GIT_ACTIONS_CAPABILITY`.
   */
  "thread_git_actions_v1",
  /**
   * The owner accepts `answerImages` on `backend.submitServerRequest`: it
   * resolves each staged blob, keeps it as a thread-owned file, and appends
   * the path to that question's answers. A viewer offers no screenshots on
   * an older owner's questions, which would drop them silently.
   */
  "questionnaire_answer_images_v1",
  /**
   * The owner answers Federated Factory peer RPCs (`backend.readFactoryPeerLocalItems`,
   * `backend.readFactoryPeerPrStates`, `backend.advanceFactoryLocalStep`, and
   * `backend.openFactoryLocalPullRequest`) matched by canonical repository key.
   */
  "factory_federation_v1",
  /**
   * The owner answers Federated Factory v2 RPCs: peer repository discovery
   * (`backend.listFactoryPeerProjects`), peer Semi-auto policy inspection &
   * toggling (`backend.readFactoryPeerPolicies`, `backend.setFactoryPeerAutopilotMode`),
   * and fenced singleton per-repo Refinery assignment sync
   * (`backend.syncFactoryRefineryAssignment`).
   */
  "factory_federation_v2",
  /**
   * The owner answers `backend.readFactoryPeerStatus`, starts keyed work at
   * most once through `backend.dispatchFactoryPeerThread`, and accepts
   * `backend.configureFactoryPeer` within its own operator's enrollment.
   */
  "factory_federation_v3",
  /**
   * The owner accepts v2 tri-state `NavigationThreadFilter` (`states` and
   * `git`) on `directory-index` and `directory` queries and reports
   * `threadGitStates` counts on the directory index.
   */
  "navigation_thread_filter_v2",
  /**
   * The owner accepts `filters.threadFilter` on federated metadata search
   * (`search.metadata`) and applies it before ranking and limiting.
   */
  "thread_search_filter_v1",
  /**
   * The peer understands optional `host.build` startup build diagnostics on
   * PWF3 directory entries (`directoryMetadata.host` key 14). Older peers
   * reject unknown keys in closed DetCBOR records, so senders omit
   * `host.build` on PWF3 until the recipient advertises this capability.
   */
  "host_build_identity_v1",
  /**
   * The owner answers `setupProposals.list` and `setupProposals.decide` (and
   * native PWF3 `setup.proposals` / `setup.decide`), and sends
   * `setupProposals/updated` to `setup_proposals` subscribers so an
   * authenticated remote operator can review and decide Setup Proposals
   * through the owning instance. Reading additionally requires `thread_detail`
   * and `pending_request_control`; deciding requires `pending_request_control`
   * and `turn_control`. Contained peers and Agents are denied.
   */
  "setup_proposals",
  /**
   * The owner answers `backend.revokeThreadMessagingBindingV1`, unbinding one
   * messaging conversation from a thread it owns as its own window's Unbind
   * does. A viewer offers no Unbind on an older owner's threads. See
   * `MESSAGING_BINDING_REVOKE_FEDERATION_CAPABILITY`.
   */
  "messaging_binding_revoke_v1",
  /** Attempt-bound Verify retry through the operator-only PWF3 Factory step. */
  "factory_verify_retry",
] as const;

export const FEDERATION_SHUTDOWN_METHOD = "federation/shutdown";
export const FEDERATION_SHUTDOWN_CHANGED_METHOD = "federation/shutdown/changed";
/** Local health changed without a peer transition, e.g. Access refused sign-in before dialing. */
export const FEDERATION_HEALTH_CHANGED_METHOD = "federation/health/changed";

export type FederationShutdownNotice = {
  shutdownId: string;
  revision: number;
  state: "scheduled" | "cancelled" | "exiting";
  reason: "quit";
  /** null means the operator paused automatic quit or is waiting for work. */
  deadlineAt: number | null;
};

export type FederationPeerShutdown = FederationShutdownNotice & {
  instanceId: FederationInstanceId;
  label: string;
};

export function isFederationShutdownNotice(value: unknown): value is FederationShutdownNotice {
  if (!value || typeof value !== "object") return false;
  const notice = value as Partial<FederationShutdownNotice>;
  return typeof notice.shutdownId === "string" && notice.shutdownId.length > 0
    && notice.shutdownId.length <= 128
    && Number.isSafeInteger(notice.revision) && notice.revision! > 0
    && ["scheduled", "cancelled", "exiting"].includes(notice.state ?? "")
    && notice.reason === "quit"
    && (notice.deadlineAt === null || (typeof notice.deadlineAt === "number" && Number.isFinite(notice.deadlineAt)));
}

export type FederationCapability = (typeof FEDERATION_CAPABILITIES)[number];

/**
 * Backend-event streams are opt-in and intentionally split by consumer need.
 * Unknown notification methods fall into `transcript`, the most restrictive
 * class, so a new producer cannot silently widen navigation-only subscribers.
 */
export const FEDERATION_EVENT_CLASSES = [
  "navigation",
  "transcript",
  "pending_requests",
  "scheduled_actions",
  "star_map",
  /** Threadless; carries only `navigation/directorySet/changed`. */
  "directory_set",
  /**
   * Threadless; carries only `THREAD_TODO_FEED_ACKNOWLEDGED_METHOD`. A relay
   * that does not know the class drops it, so the acknowledgement proves
   * every hop relays `thread/todos/delta`.
   */
  "todo_feed",
  /**
   * Threadless; carries only `agentNotifications/updated`. A notice is the
   * owner's, not one thread's, so a viewer follows every owner it connects
   * to without following its threads. A relay that predates the class drops
   * it, and the viewer then reads the owner's notices when it connects.
   */
  "agent_notifications",
  /**
   * Threadless; carries only `setupProposals/updated`. Setup proposals belong
   * to their owning instance, so a viewer follows connected peers' setup
   * proposal changes without following every thread.
   */
  "setup_proposals",
] as const;

export type FederationEventClass =
  (typeof FEDERATION_EVENT_CLASSES)[number];

export type FederationThreadSelection =
  | { kind: "all" }
  | {
      kind: "threads";
      threads: Array<{
        backend: AppServerBackendKind;
        threadId: ThreadIdentifier;
      }>;
    };

export type FederationEventSubscription = {
  sourceInstanceId: FederationInstanceId;
  eventClasses: FederationEventClass[];
  /** Absent means `all` for peers that predate filtered subscriptions. */
  threadSelection?: FederationThreadSelection;
  /** Class-specific demand. When present, a missing class has no thread interest. */
  eventClassSelections?: Partial<Record<FederationEventClass, FederationThreadSelection>>;
};

export type FederationEventSubscriptionConsumer =
  | "star_map"
  | "thread_view"
  | "queue_projection"
  /** The To-dos list of every computer. It brings no agent event to the window; see `rendererWantsRemoteEvent`. */
  | "action_inbox";

export type SetFederationEventSubscriptionsRequest = {
  consumer?: FederationEventSubscriptionConsumer;
  /** Independent mounted queue consumers must not replace one another. */
  consumerInstanceId?: string;
  subscriptions: FederationEventSubscription[];
};

export type SetFederationEventSubscriptionsResponse = {
  subscriptions: FederationEventSubscription[];
};

export type WatchFederatedDirectorySetRequest = {
  instanceId: FederationInstanceId;
};

/**
 * `watch` is null until the owner acknowledges the watch, and for an owner
 * that cannot announce directory-set changes. An index read that began under
 * `generation` still reflects the owner's directory set while a later
 * response returns the same generation.
 */
export type WatchFederatedDirectorySetResponse = {
  watch: { generation: number } | null;
};

export type FederationInstanceRole = "gateway" | "client" | "dual";

export type FederationConnectionState =
  | "disabled"
  | "listening"
  | "connecting"
  | "handshaking"
  | "connected"
  | "degraded"
  | "rejected"
  | "revoked"
  | "disconnected";

export type FederationInstanceId = string;
export type FederationPeerId = FederationInstanceId;
export type FederationRequestId = string;
export type FederationSessionId = string;

export type FederationLocalTarget = {
  scope: "local";
};

export type FederationRemoteTarget = {
  instanceId: FederationInstanceId;
  scope: "remote";
};

/**
 * Window-level target for the consolidated All Machines viewer. Never sent as
 * a single-peer RPC `FederationTarget` — the viewer fans out to the local
 * owner and each included connected peer using their own `FederationTarget`.
 */
export type FederationAllInstancesTarget = {
  scope: "all";
};

export type FederationWindowTarget =
  | FederationRemoteTarget
  | FederationAllInstancesTarget;

export function isFederationAllInstancesTarget(
  target: FederationTarget | FederationWindowTarget | undefined,
): target is FederationAllInstancesTarget {
  return target?.scope === "all";
}

export type FederationTarget =
  | FederationLocalTarget
  | FederationRemoteTarget;

export type FederatedThreadRef = {
  backend: AppServerBackendKind;
  target: FederationTarget;
  threadId: ThreadIdentifier;
};

export type FederatedBackendScope = {
  backend: AppServerBackendScope;
  target: FederationTarget;
};

export type FederationCapabilitySet = {
  protocolVersion: number;
  capabilities: FederationCapability[];
};

/**
 * Static host facts an instance advertises to enrolled peers. Refreshed on
 * every reconnect; `diskFreeBytes` is a snapshot from the last handshake or
 * directory broadcast, not a live reading. `machineId` is minted once per
 * PwrAgent root (`<root>/machine-id`) and shared by every profile on the
 * machine — instances with the same machineId run on the same hardware and
 * compete for its CPUs/RAM.
 */
export type FederationReceiverPermissions = {
  remoteShells: boolean;
  portForwarding?: boolean;
  filePush: boolean;
  filePull?: boolean;
  filePullOutsideThreadDirectories?: boolean;
};

export type FederationBuildKind = "packaged" | "development";

export const MAX_FEDERATION_APP_VERSION_LENGTH = 64;
export const MAX_FEDERATION_BUILD_COMMIT_SHA_LENGTH = 64;
export const MAX_FEDERATION_BUILD_BRANCH_LENGTH = 80;

export function sanitizeFederationAppVersion(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[^\x20-\x7E]/g, "").trim().slice(0, MAX_FEDERATION_APP_VERSION_LENGTH);
  return cleaned.length > 0 ? cleaned : undefined;
}

const SAFE_COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const SENSITIVE_BRANCH_PREFIXES = [
  "ghp_",
  "gho_",
  "ghs_",
  "ghu_",
  "github_pat_",
  "glpat-",
  "sk-",
  "xoxb-",
  "xoxp-",
  "akia",
];

/**
 * Startup build diagnostics captured once at process start and carried via
 * `FederationHostInfo`. Never includes local filesystem paths (`appPath`,
 * `checkoutPath`), private content, or credentials.
 */
export type FederationBuildInfo = {
  kind: FederationBuildKind;
  /** Startup Git commit SHA (lowercase hex, 7-64 chars) for development builds. */
  commitSha?: string;
  /**
   * Startup Git branch name for development builds, omitted on detached HEAD
   * or when unavailable/unsafe. Bounded and sanitized for enrolled peers;
   * deliberately omitted from external OTLP export for branch privacy.
   */
  branch?: string;
  /** True when a development build started on a detached HEAD. */
  detachedHead?: boolean;
};

export function sanitizeFederationBuildCommitSha(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (
    normalized.length < 7
    || normalized.length > MAX_FEDERATION_BUILD_COMMIT_SHA_LENGTH
    || !SAFE_COMMIT_SHA_RE.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

export function sanitizeFederationBuildBranch(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "HEAD") return undefined;
  if (
    trimmed.startsWith("/")
    || trimmed.startsWith("~")
    || trimmed.startsWith("-")
    || trimmed.includes("..")
    || trimmed.includes("//")
    || !SAFE_BRANCH_RE.test(trimmed)
  ) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (SENSITIVE_BRANCH_PREFIXES.some((prefix) => lower.includes(prefix))) {
    return undefined;
  }
  const bounded = trimmed
    .slice(0, MAX_FEDERATION_BUILD_BRANCH_LENGTH)
    .replace(/[/.]+$/, "");
  return bounded.length > 0 ? bounded : undefined;
}

export function sanitizeFederationBuildInfo(
  value: unknown,
): FederationBuildInfo | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<FederationBuildInfo>;
  if (candidate.kind === "packaged") {
    return { kind: "packaged" };
  }
  if (candidate.kind !== "development") {
    return undefined;
  }
  const commitSha = sanitizeFederationBuildCommitSha(candidate.commitSha);
  const detachedHead = candidate.detachedHead === true
    || (typeof candidate.branch === "string" && candidate.branch.trim() === "HEAD");
  const branch = detachedHead
    ? undefined
    : sanitizeFederationBuildBranch(candidate.branch);
  return {
    kind: "development",
    ...(commitSha ? { commitSha } : {}),
    ...(detachedHead ? { detachedHead: true } : branch ? { branch } : {}),
  };
}

export function sanitizeFederationHostInfo(
  host: FederationHostInfo | undefined,
): FederationHostInfo | undefined {
  if (!host || typeof host !== "object") return undefined;
  const appVersion = sanitizeFederationAppVersion(host.appVersion);
  const build = sanitizeFederationBuildInfo(host.build);
  if (host.appVersion === appVersion && host.build === undefined && build === undefined) {
    return host;
  }
  const { appVersion: _rawVersion, build: _rawBuild, ...rest } = host;
  return {
    ...rest,
    ...(appVersion !== undefined ? { appVersion } : {}),
    ...(build ? { build } : {}),
  };
}

export type FederationHostInfo = {
  /** Startup probe through Codex's native workspace-write sandbox. Older
   * peers omit this; a failed probe leaves the Outpost reachable for reads. */
  codexSandbox?: {
    status: "ready" | "failed";
    checkedAt: string;
    error?: string;
  };
  /** Retained peer identity on finite-lived compute; absence means unspecified.
   * Connection loss never implies pause, deletion or peer expiry. */
  outpost?: {
    kind: "outpost";
    /** Compute/product role, separate from federation client/gateway/dual. */
    role: "remote_agent";
    persistence: "memory_and_disk" | "disk_only" | "none" | "unknown";
    retainUntil: number | null;
    /** Codex history remains on the owner; federation is not disaster recovery. */
    threadStorage: "owner";
    /** How the Outpost runtime is packaged/installed, when known. */
    installKind?: "docker" | "npm" | "unknown";
    /** True only when this Outpost can safely update itself via npm and restart under a supervisor. */
    selfUpdateSupported?: boolean;
  };
  /** PwrAgent version running on this instance (e.g. "1.6.20"). Absent on older peers. */
  appVersion?: string;
  /** Startup build diagnostics (packaged/development, commit SHA, branch). Absent on older peers. */
  build?: FederationBuildInfo;
  platform?: string;
  osVersion?: string;
  hostname?: string;
  arch?: string;
  cpuCount?: number;
  /** `os.cpus()[0].model`, e.g. "Apple M5 Max"; absent on older peers. */
  cpuModel?: string;
  memoryBytes?: number;
  diskFreeBytes?: number;
  machineId?: string;
  /**
   * Best-effort guest detection. True when the OS reports a hypervisor;
   * absent when it could not tell or the peer predates the field — never
   * read absence as "bare metal".
   */
  virtualMachine?: boolean;
};

/**
 * Live load reading sampled on the owning instance at answer time.
 * Deliberately a sibling of {@link FederationHostInfo}, not an extension:
 * host facts are static and advertised on handshake, load is queried on
 * demand (`backend.getLoadStatus`) and never gossiped. Instances sharing
 * `FederationHostInfo.machineId` run on the same hardware and report the
 * same underlying load — dedupe by machineId when aggregating.
 * `loadAvg*` are 0 on Windows (Node's `os.loadavg()` contract);
 * `diskFreeBytes` measures the volume holding the PwrAgent root and is
 * omitted when the read fails.
 */
export type FederationLoadStatus = {
  loadAvg1: number;
  loadAvg5: number;
  loadAvg15: number;
  /**
   * Cores the load averages are measured against. Carried in the reading
   * itself because a load average is uninterpretable without it — 3.3 is
   * idle on a 16-core box and badly oversubscribed on a 2-core one — and
   * the handshake host block is not available for the local instance.
   */
  cpuCount?: number;
  /**
   * Memory the instance could hand to new work — reclaimable cache
   * included, since the kernel will simply drop it under demand.
   *
   * Deliberately NOT `os.freemem()`, which on macOS counts only truly free
   * pages: a healthy 16 GB Mac with a few GB of file cache reports ~140 MB
   * there while its pressure gauge sits in the green, and presenting that as
   * free RAM reads as a machine about to die.
   */
  availableMemoryBytes: number;
  /** Installed RAM, so `availableMemoryBytes` can be read as a share. */
  totalMemoryBytes?: number;
  /** Live counterpart of the handshake snapshot `FederationHostInfo.diskFreeBytes`. */
  diskFreeBytes?: number;
  sampledAt: number;
};

/**
 * Observed frame bytes for one direct peer. Legacy counts encrypted
 * envelopes. PWF3 counts encoded data frames and directory deltas
 * before record encryption. Neither includes network overhead. The
 * counters live only in the observing process: they start at first
 * activity and reset on app restart, never persisted or gossiped.
 *
 * On a gateway the counters attribute per peer socket, including
 * relayed sibling traffic on both legs. On a client, all remote
 * traffic rides the single gateway socket and lands on the gateway's
 * row. Handshake/auth frames and WebSocket keepalives are not counted.
 */
export type FederationTransferStats = {
  /** Observed frame bytes sent to the peer. */
  bytesSent: number;
  /** Observed frame bytes received from the peer. */
  bytesReceived: number;
  envelopesSent: number;
  envelopesReceived: number;
  /** When counting began (first observed activity in this process). */
  since: number;
  lastActivityAt: number;
};

/** Receiver-owned permission role, independent of the peer's topology role. */
export type FederationPeerRole = "full" | "contained";

export const PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY = "peer_directory_split_horizon_v1" satisfies FederationCapability;
export const HOST_BUILD_IDENTITY_CAPABILITY = "host_build_identity_v1" satisfies FederationCapability;

export const OUTPOST_HOST_POLICY_CAPABILITY = "outpost_host_policy_v1" satisfies FederationCapability;
export const OUTPOST_HOST_POLICY_METHOD = "federation.outpostHostPolicy.read.v1";

export const OUTPOST_SELF_UPDATE_CAPABILITY = "outpost_self_update_v1" satisfies FederationCapability;
export const OUTPOST_SELF_UPDATE_METHOD = "federation.outpostUpdate.trigger.v1";

export type TriggerOutpostUpdateRequest = {
  peerId: FederationInstanceId;
  /** Optional strict semver (e.g. "1.6.21") or "latest". Defaults to the gateway's version or "latest". */
  targetVersion?: string;
};

export type TriggerOutpostUpdateResponse = {
  status: "updated" | "up_to_date" | "unsupported" | "failed";
  currentVersion?: string;
  targetVersion?: string;
  restarting?: boolean;
  message: string;
};

/** Operator settings projected by the owner. Paths, command configuration and secrets stay local. */
export type OutpostHostPolicyFacts = {
  federationRole: FederationPeerRole;
  effectiveRole: FederationPeerRole;
  executionModes: readonly ThreadExecutionMode[];
  agentNetworkByMode: Readonly<Record<"default" | "auto", boolean>>;
  approvals: "ask" | "never";
  codexOpenAiProviderEnabled: boolean;
};

export type ReadOutpostHostPolicyRequest = { instanceId: FederationInstanceId };
export type ReadOutpostHostPolicyResponse = { policy: OutpostHostPolicyFacts | null };

/** Preserve missing legacy trust; a malformed new role never widens it. */
export function normalizeFederationPeerRole(value: unknown): FederationPeerRole {
  return value === undefined || value === "full" ? "full" : "contained";
}

/**
 * The containment a member enforces on itself. Its own setting can contain
 * it, and so can its upstream gateway, which owns the decision for the whole
 * member. No other peer's assignment changes it, so a member never holds a
 * per-peer answer to "am I contained".
 */
export function effectiveFederationMemberRole(
  configured: FederationPeerRole,
  gatewayAssigned?: FederationPeerRole,
): FederationPeerRole {
  return configured === "contained" || gatewayAssigned === "contained" ? "contained" : "full";
}

/** This member's own containment, and where it came from. */
export type FederationMemberContainment = {
  /** The member's own setting: PWRAGENT_OUTPOST_FEDERATION_ROLE, or `[federation] member_role`. */
  configuredRole: FederationPeerRole;
  /**
   * The role the upstream gateway assigns this member, as the gateway last
   * reported it. Absent without an upstream gateway, or before it answers.
   */
  gatewayAssignedRole?: FederationPeerRole;
  /** What the member enforces: see effectiveFederationMemberRole. */
  effectiveRole: FederationPeerRole;
};

/**
 * How a peer's assignment differs from the role this member enforces.
 * `refused`: the peer contains a member that acts as full, so it refuses
 * that member's requests to operate other instances. `wider`: the peer would
 * allow more than the member allows itself, which changes nothing.
 */
export type FederationAssignedRoleMismatch = "refused" | "wider";

export function federationAssignedRoleMismatch(
  effective: FederationPeerRole,
  assigned: FederationPeerRole | undefined,
): FederationAssignedRoleMismatch | undefined {
  if (assigned === undefined || assigned === effective) return undefined;
  return assigned === "contained" ? "refused" : "wider";
}

export type FederationPeerSummary = {
  /** Missing legacy values retain full access; only local operator actions change this. */
  permissionRole?: FederationPeerRole;
  id: FederationPeerId;
  label: string;
  role: FederationInstanceRole;
  status: FederationConnectionState;
  capabilities: FederationCapability[];
  canRevoke?: boolean;
  protocolVersion?: number;
  /** Negotiated bounded application read contract; independent of grants. */
  navigationQueryProtocol?: 2;
  resourceCheckoutProtocol?: 2;
  endpoint?: string;
  profileName?: string;
  /** Assigned celestial identity icon, when the assignment map knows one. */
  celestialIcon?: CelestialIconId;
  /**
   * The federation's short name for this machine, for faces too small for
   * `label` (see `federation-short-names.ts`). Attached only on health
   * reads — never advertised in the peer directory, since every instance
   * resolves it from its own copy of the short-name map.
   */
  shortLabel?: string;
  /** Whether `shortLabel` is the gateway's choice or the operator's. */
  shortLabelSource?: "auto" | "override";
  /**
   * Operator-written purpose notes for the instance ("Studio Mac — PwrSnap
   * dev + screen recording"). Advertised on handshake and peer-directory
   * gossip; read by orchestration agents when routing work.
   */
  notes?: string;
  host?: FederationHostInfo;
  /** Absent on older peers; never infer permission from protocol support. */
  receiverPermissions?: FederationReceiverPermissions;
  /**
   * This instance's locally counted wire transfer with the peer.
   * Attached only on health/diagnostics reads — never advertised in
   * the peer directory, because the numbers describe the observer's
   * own socket, not the peer.
   */
  transfer?: FederationTransferStats;
  /**
   * Active direct transport protocol observed by this instance (`pwf3` or
   * `legacy`). Attached only on health/diagnostics reads, never gossiped.
   */
  transportProtocol?: "pwf3" | "legacy";
  /**
   * The directly connected peer that relays to this one. Attached only on
   * health reads, only while connected through it, and never gossiped.
   */
  viaPeerId?: FederationPeerId;
  /**
   * Negotiated PWF3 core feature names (e.g. `["zstd", "native"]`) on an
   * active direct PWF3 session. Attached only on health reads, never gossiped.
   */
  pwf3Features?: string[];
  /**
   * Negotiated PWF3 profile versions (e.g. `{ navigation: 1, threads_core: 2 }`)
   * on an active direct PWF3 session. Attached only on health reads, never gossiped.
   */
  pwf3Profiles?: Record<string, number>;
  /**
   * The role this peer assigns the local instance, as it last reported over
   * its direct connection. Attached only on health reads; absent when the
   * peer has not said (older software, or never directly connected).
   */
  assignsLocalRole?: FederationPeerRole;
  lastConnectedAt?: number;
  lastActivityAt?: number;
  revokedAt?: number;
  unavailableReason?: string;
};

/**
 * Client-side pairing record: which gateway this instance imported an
 * invite for. Present whenever pinned gateway material exists, even
 * while the connection is failing — an enrolled-but-broken client must
 * be distinguishable from a never-enrolled one.
 */
export type FederationClientEnrollment = {
  gatewayInstanceId: FederationInstanceId;
  gatewayUrl?: string;
  enrolledAt?: number;
  /** Invite imported but the first enroll connection has not completed. */
  pendingInvite: boolean;
};

/**
 * Outer-transport schemes a federation gateway endpoint may use. Every
 * endpoint carries the same mandatory Noise IK channel and pinned-identity
 * authentication; the scheme only selects the reachability path.
 */
export const FEDERATION_ENDPOINT_SCHEMES = ["ws", "wss", "ssh"] as const;

export type FederationEndpointScheme =
  (typeof FEDERATION_ENDPOINT_SCHEMES)[number];

export type ParsedFederationEndpoint = {
  /** Lowercased scheme, without the trailing colon. */
  scheme: FederationEndpointScheme;
  /** Lowercased host, without userinfo or port. Brackets kept for IPv6. */
  host: string;
  /** Lowercased `host` or `host:port` — the credential-scoping identity. */
  hostPort: string;
  /** Userinfo before `@`, if any. Never contains a password. */
  user?: string;
  /** True only for schemes whose outer hop is TLS. */
  isTls: boolean;
};

/**
 * The single parser every federation endpoint decision goes through. Keeping
 * validation, the TLS decision, and credential scoping on one parser is
 * deliberate: a `startsWith("wss://")` check and a case-insensitive validator
 * disagreeing is exactly how credentials get attached to the wrong endpoint.
 *
 * This is written without `URL` because @pwragent/shared compiles without DOM
 * or Node lib types.
 */
export function parseFederationGatewayEndpoint(
  value: string,
): ParsedFederationEndpoint | undefined {
  const match = /^([A-Za-z]+):\/\/([^/?#]*)/.exec(value.trim());
  if (!match) return undefined;
  const scheme = match[1].toLowerCase();
  if (
    !(FEDERATION_ENDPOINT_SCHEMES as readonly string[]).includes(scheme)
  ) {
    return undefined;
  }
  const authority = match[2];
  const at = authority.lastIndexOf("@");
  const user = at >= 0 ? authority.slice(0, at) : undefined;
  const hostPort = (at >= 0 ? authority.slice(at + 1) : authority).toLowerCase();
  // Never accept credentials embedded in an endpoint URL.
  if (user !== undefined && user.includes(":")) return undefined;
  if (hostPort.length === 0) return undefined;
  // A leading "-" on the host or user would reach ssh(1) as an option rather
  // than a destination. Reject it everywhere rather than relying on argv
  // position to keep it harmless.
  if (hostPort.startsWith("-") || user?.startsWith("-")) return undefined;
  const host = hostPort.startsWith("[")
    ? hostPort.slice(0, hostPort.indexOf("]") + 1)
    : hostPort.split(":")[0];
  if (host.length === 0) return undefined;
  // URL accepts empty DNS labels, but the resolver cannot dial them. A single
  // trailing root dot is valid; a leading dot or consecutive dots are not.
  if (
    !host.startsWith("[")
    && (host.startsWith(".") || host.includes(".."))
  ) return undefined;
  return {
    scheme: scheme as FederationEndpointScheme,
    host,
    hostPort,
    user,
    isTls: scheme === "wss",
  };
}

export function isFederationGatewayEndpointUrl(value: string): boolean {
  return parseFederationGatewayEndpoint(value) !== undefined;
}

/**
 * Whether an endpoint is the operator-designated Cloudflare-fronted endpoint,
 * and may therefore be sent Cloudflare Access tokens / mTLS client keys.
 *
 * Those credentials travel in the WebSocket upgrade — before the Noise
 * handshake pins anything — so they must be scoped to a specific host the
 * operator named, never to "any wss:// URL". When no endpoint is designated,
 * only a single-endpoint configuration qualifies, which preserves the
 * pre-multi-path behavior without widening it to additional hosts.
 */
export function federationEndpointAcceptsCloudflareCredentials(params: {
  endpoint: string;
  cloudflareEndpoint?: string;
  configuredEndpointCount: number;
}): boolean {
  const parsed = parseFederationGatewayEndpoint(params.endpoint);
  if (!parsed?.isTls) return false;
  const designated = params.cloudflareEndpoint?.trim();
  if (designated) {
    const target = parseFederationGatewayEndpoint(designated);
    return target !== undefined && target.hostPort === parsed.hostPort;
  }
  return params.configuredEndpointCount <= 1;
}

export type FederationEndpointState =
  | "active"
  | "connecting"
  | "failed"
  | "idle";

export type FederationEndpointStatus = {
  url: string;
  state: FederationEndpointState;
  lastAttemptAt?: number;
  lastConnectedAt?: number;
  lastError?: string;
};

export type FederationConnectionVia = "cloudflare-tunnel" | "tailscale-funnel" | "tailscale-serve";

/**
 * The network path an authenticated session uses now, as its carrier reports it.
 * `connect-relay` is the PwrDrvr Connect WebSocket relay (TCP); `turn-udp` is a
 * TURN server. A session can move to a better path at any time.
 */
export type FederationConnectionPath = {
  kind: "direct-lan" | "direct-wan" | "turn-udp" | "connect-relay";
  /** The direct path leaves through a VPN tunnel interface. */
  vpn?: true;
  rttMs?: number;
};

/** Local authenticated transports only; never advertised in the peer directory. */
export type FederationActiveConnection = {
  peerId: FederationInstanceId;
  direction: "incoming" | "outgoing";
  /** Configured URL actually dialed by an outgoing connection. */
  endpoint?: string;
  /** Observed socket addresses, including ports; a proxy/tunnel may be the remote. */
  remoteAddress?: string;
  localAddress?: string;
  /**
   * An incoming connection that arrived through a local connector, whose own
   * socket is then the observed remote: the Cloudflare Tunnel connector, or
   * tailscaled proxying a Tailscale Funnel (public) or Serve (tailnet-only)
   * request. Display only; any local process could send the same headers.
   */
  via?: FederationConnectionVia;
  /** The client address Cloudflare reported for a tunnelled connection. Display only; never trusted. */
  reportedClientAddress?: string;
  /**
   * Set when the carrier knows its path: native QUIC, or the Connect relay.
   * It outranks every address here, which only describe the first socket.
   */
  path?: FederationConnectionPath;
  /**
   * What carries the session now, as the session itself reports it. Absent
   * when no live session can say; never derived from `endpoint`.
   */
  carrier?: "websocket" | "quic";
  /** Active transport protocol for this connection when known (`pwf3` or `legacy`). */
  protocol?: "pwf3" | "legacy";
  /** Negotiated PWF3 core features on this connection when `protocol === "pwf3"`. */
  pwf3Features?: string[];
};

/** Local dial policy and actual authenticated upstream transport. Never gossiped. */
export type FederationGatewayProtocol =
  | { state: "legacy_allowed" | "native_trial" | "native_required" | "explicit_legacy_override"; negotiated?: "legacy" | "pwf3" }
  | { state: "native_unavailable"; refusal: "migration_pinned"; negotiated?: never };

/** A Cloudflare service token that has lapsed or soon will. Without a label it is the gateway's own. */
export type CloudflareExpiringToken = { label?: string; expiresAt: string; expired: boolean };

export type FederationHealthStatus = {
  gatewayProtocol?: FederationGatewayProtocol;
  shutdownNotices?: FederationPeerShutdown[];
  /**
   * This client's Cloudflare OAuth grant needs an interactive sign-in.
   * `pending` is main's one browser sign-in, so every window can show it.
   */
  cloudflareSignInRequired?: { endpoint: string; pending?: boolean };
  /**
   * This client's Cloudflare grant ends soon (`expiresAt`, ISO). Signing in
   * again before then starts a new grant without a disconnected gap.
   */
  cloudflareSignInExpiring?: { endpoint: string; expiresAt: string; pending?: boolean };
  /** Tokens this gateway's operator should renew, soonest first. Absent when none is due. */
  cloudflareTokensExpiring?: CloudflareExpiringToken[];
  enabled: boolean;
  role: FederationInstanceRole;
  status: FederationConnectionState;
  instanceId?: FederationInstanceId;
  listenUrl?: string;
  publicUrl?: string;
  unavailableReason?: string;
  /** Client-mode gateway endpoints in configured order with live status. */
  gatewayEndpoints?: FederationEndpointStatus[];
  activeConnections?: FederationActiveConnection[];
  /** This instance's own assigned celestial identity icon. */
  localCelestialIcon?: CelestialIconId;
  /**
   * This instance's display label — the resolved `instanceLabel` config
   * value, falling back to the hostname default. Surfaces mirroring the
   * peer list need the local instance's real name, not a placeholder.
   */
  localLabel?: string;
  /**
   * Active profile name for this instance. Two profiles on one machine
   * share a label, so this is what tells them apart via
   * {@link formatFederationPeerDisplayLabel}.
   */
  localProfileName?: string;
  /** This instance's own short name, when the short-name map has one. */
  localShortLabel?: string;
  localShortLabelSource?: "auto" | "override";
  /**
   * Another live app instance holding this profile's federation lease.
   * Present when this instance keeps its federation runtime stopped because
   * the profile is already served elsewhere (mirrors the messaging lease
   * holder surface). The instanceId is the app-runtime lease owner id, not
   * a federation instance id.
   */
  leaseHolder?: {
    instanceId: string;
    processId?: number;
    cwdHint?: string;
    startedAt?: number;
  };
  peers: FederationPeerSummary[];
  clientEnrollment?: FederationClientEnrollment;
  /** This instance's own containment as a federation member. */
  memberContainment?: FederationMemberContainment;
  /** Live status of host-owned Outpost model proxies when configured. */
  outpostModelProxies?: OutpostModelProxyStatusEntry[];
  /** Unmatched/bad-placeholder rejections observed on active proxy listeners. */
  outpostModelProxyRejections?: OutpostModelProxyListenerRejection[];
};

export type ReadOutpostModelProxiesResponse = OutpostModelProxyRuntimeSnapshot;

export type SetOutpostModelProxyPlaceholderRequest = {
  peerId?: string;
  proxyId: string;
  mode: "set" | "generate" | "clear";
  /** Required when `mode === "set"`. Stored only in host Secure Storage. */
  placeholder?: string;
};

export type SetOutpostModelProxyPlaceholderResponse = {
  runtime: OutpostModelProxyRuntimeSnapshot;
  /** Returned once when `mode === "generate"` so the local operator can configure the Outpost. */
  generatedPlaceholder?: string;
  fingerprint?: string;
};

export type ReadFederationHealthRequest = Record<string, never>;

export type ReadFederationHealthResponse = {
  health: FederationHealthStatus;
};

/**
 * Renderer poll for one instance's live load (Star Map health
 * indicators). An omitted `instanceId` — or the local instance's own id —
 * samples locally; a remote id rides the `backend.getLoadStatus`
 * federation RPC.
 */
export type ReadFederationInstanceLoadRequest = {
  instanceId?: FederationInstanceId;
};

/**
 * `load` is absent when the peer is not connected, has not granted
 * `thread_navigation`, or did not answer within the short load-query
 * timeout. A polling health surface degrades to "no indicator" — this
 * response never carries an error.
 */
export type ReadFederationInstanceLoadResponse = {
  load?: FederationLoadStatus;
};

export type FederationTailscaleMode = "serve" | "funnel";

export type FederationTailscaleDeviceState =
  | "not-installed"
  | "cli-blocked"
  | "stopped"
  | "starting"
  | "needs-login"
  | "needs-approval"
  | "running"
  | "unknown";

export type FederationTailscaleDiagnosticCode =
  | "cli-not-found"
  | "cli-launched-gui"
  | "macos-app-data-blocked"
  | "macos-admin-required"
  | "daemon-unreachable"
  | "linux-operator-required"
  | "funnel-not-allowed"
  | "https-disabled"
  | "timeout"
  | "unparseable-output"
  | "command-failed";

export type FederationTailscaleDiagnosticCommand =
  | "version"
  | "status"
  | "serve-status"
  | "serve"
  | "funnel";

export type FederationTailscalePlatform = "darwin" | "linux" | "win32" | "other";

export type FederationTailscaleAppVariant = "app-store" | "standalone" | "unknown";

export type FederationTailscaleServeHandler = {
  host: string;
  port: number;
  https: boolean;
  funnel: boolean;
  proxyPort?: number;
  loopbackTarget: boolean;
};

export type FederationTailscaleServeState = {
  state: "off" | "on" | "stale-port";
  proxyPort?: number;
  funnel: boolean;
  handlers?: FederationTailscaleServeHandler[];
};

export type FederationTailscaleDiagnostic = {
  code: FederationTailscaleDiagnosticCode;
  command: FederationTailscaleDiagnosticCommand;
  /** ISO-8601 timestamp when the diagnostic was recorded. */
  checkedAt: string;
};

export type FederationTailscaleStatus = {
  installed: boolean;
  connected: boolean;
  version?: string;
  backendState?: string;
  dnsName?: string;
  hostName?: string;
  tailnetName?: string;
  /** DNS domain suffix for MagicDNS hostnames (e.g. `tail1234.ts.net`), distinct from display `tailnetName`. */
  magicDnsSuffix?: string;
  serveConfigured: boolean;
  funnelConfigured: boolean;
  gatewayUrl?: string;
  unavailableReason?: string;
  deviceState: FederationTailscaleDeviceState;
  platform: FederationTailscalePlatform;
  appVariant?: FederationTailscaleAppVariant;
  cliPath?: string;
  tailnetIPv4?: string;
  tailnetIPv6?: string;
  addressSource?: "cli" | "interface";
  magicDnsEnabled?: boolean;
  httpsCertificatesEnabled?: boolean;
  funnelAllowed?: boolean;
  serve: FederationTailscaleServeState;
  operatorRequired?: boolean;
  diagnostic?: FederationTailscaleDiagnostic;
};

export const FEDERATION_TAILSCALE_ACTIONS = [
  "serve-on",
  "funnel-on",
  "funnel-off",
  "remove",
  "repoint",
] as const;

export type FederationTailscaleAction =
  (typeof FEDERATION_TAILSCALE_ACTIONS)[number];

export function isFederationTailscaleAction(
  value: unknown,
): value is FederationTailscaleAction {
  return (
    typeof value === "string"
    && (FEDERATION_TAILSCALE_ACTIONS as readonly string[]).includes(value)
  );
}

export type ReadFederationTailscaleStatusRequest = Record<string, never>;

export type ReadFederationTailscaleStatusResponse = {
  status: FederationTailscaleStatus;
  /** Live automatic endpoints a new invite would carry right now. */
  advertisedEndpointsPreview?: string[];
};

export type ConfigureFederationTailscaleRequest = {
  /** Legacy alias: `"serve"` maps to `"serve-on"`, `"funnel"` maps to `"funnel-on"`. */
  mode?: FederationTailscaleMode;
  action?: FederationTailscaleAction;
  listenPort: number;
};

export type ConfigureFederationTailscaleResponse = {
  status: FederationTailscaleStatus;
  gatewayUrl?: string;
  /** Live automatic endpoints a new invite would carry right now. */
  advertisedEndpointsPreview?: string[];
  diagnosticCode?: FederationTailscaleDiagnosticCode;
  error?: string;
};

export const FEDERATION_TAILSCALE_LINK_TARGETS = [
  "download",
  "admin-machines",
  "admin-dns",
  "admin-acls",
  "macos-variants",
  "macos-privacy",
  "macos-users",
] as const;

export type FederationTailscaleLinkTarget =
  (typeof FEDERATION_TAILSCALE_LINK_TARGETS)[number];

export function isFederationTailscaleLinkTarget(
  value: unknown,
): value is FederationTailscaleLinkTarget {
  return (
    typeof value === "string"
    && (FEDERATION_TAILSCALE_LINK_TARGETS as readonly string[]).includes(value)
  );
}

export type OpenFederationTailscaleLinkRequest = {
  target: FederationTailscaleLinkTarget;
};

export type OpenFederationTailscaleLinkResponse = {
  opened: boolean;
};

export type FederationPairingSessionState =
  | "open"
  | "claimed"
  | "enrolled"
  | "expired"
  | "locked"
  | "cancelled";

export type FederationPairingEnrolledPeer = {
  peerId: FederationInstanceId;
  label: string;
  permissionRole: FederationPeerRole;
  remoteAddress?: string;
  via?: FederationConnectionVia;
};

export type FederationPairingSessionSnapshot = {
  /** Set only for a code issued on a protected Connect gateway. */
  connectEndpoint?: string;
  id: string;
  /** Raw 8-character normalized code without hyphen. */
  code: string;
  /** Formatted 4-4 code (`XXXX-XXXX`). */
  formattedCode: string;
  permissionRole: FederationPeerRole;
  createdAt: number;
  expiresAt: number;
  attemptsLeft: number;
  state: FederationPairingSessionState;
  lastWrongAttempt?: {
    remoteAddress?: string;
    at: number;
  };
  claimedBy?: {
    remoteAddress?: string;
    at: number;
  };
  enrolledPeer?: FederationPairingEnrolledPeer;
};

export type FederationPairingEvent =
  | {
      kind: "snapshot";
      session: FederationPairingSessionSnapshot | null;
      fullInvite?: string;
    }
  | {
      kind: "attempt-failed";
      session: FederationPairingSessionSnapshot;
      attemptsLeft: number;
      remoteAddress?: string;
    }
  | {
      kind: "claimed";
      session: FederationPairingSessionSnapshot;
      remoteAddress?: string;
    }
  | {
      kind: "enrolled";
      session: FederationPairingSessionSnapshot;
      peer: FederationPairingEnrolledPeer;
    }
  | {
      kind: "expired";
      session: FederationPairingSessionSnapshot;
    }
  | {
      kind: "locked";
      session: FederationPairingSessionSnapshot;
    }
  | {
      kind: "cancelled";
      session: FederationPairingSessionSnapshot;
    };

export type StartFederationPairingRequest = {
  permissionRole?: FederationPeerRole;
};

export type StartFederationPairingResponse = {
  session: FederationPairingSessionSnapshot;
  fullInvite: string;
};

export type UpdateFederationPairingRequest = {
  permissionRole: FederationPeerRole;
};

export type UpdateFederationPairingResponse = {
  session: FederationPairingSessionSnapshot;
  fullInvite: string;
};

export type CancelFederationPairingRequest = { sessionId?: string };

export type CancelFederationPairingResponse = {
  cancelled: boolean;
};

export type ReadFederationPairingRequest = Record<string, never>;

export type ReadFederationPairingResponse = {
  session: FederationPairingSessionSnapshot | null;
  fullInvite?: string;
};

export type FederationPairCandidate = {
  /** Opaque per-call identifier for the selected tailnet device. */
  id: string;
  hostName: string;
  dnsName?: string;
  ipv4?: string;
  os?: string;
  showingCode: boolean;
};

export type ListFederationPairCandidatesRequest = Record<string, never>;

export type ListFederationPairCandidatesResponse = {
  candidates: FederationPairCandidate[];
  offlineCount: number;
  tailnetName?: string;
  magicDnsSuffix?: string;
  unavailable?: {
    deviceState: FederationTailscaleDeviceState;
    diagnosticCode?: FederationTailscaleDiagnosticCode;
    appVariant?: FederationTailscaleAppVariant;
  };
};

export type FederationPairClaimErrorCode =
  | "unreachable"
  | "wrong-server"
  | "not-open"
  | "version"
  | "wrong-code"
  | "locked"
  | "expired"
  | "rate-limited"
  | "bad-format"
  | "auth-required"
  | "enroll-failed";

export type FederationPairingDeepLinkPayload = {
  host: string;
  code: string;
};

export type FederationPairClaimTarget =
  | { candidateId: string; hostName?: string }
  | { address: string };

export type ClaimFederationPairingRequest = {
  target: FederationPairClaimTarget;
  code: string;
  claimId?: string;
};

export type FederationPairClaimProgressStage =
  | "found"
  | "code-accepted"
  | "connecting";

export type FederationPairClaimProgressEvent = {
  claimId: string;
  stage: FederationPairClaimProgressStage;
  hostDisplay?: string;
};

export type ClaimFederationPairingResponse =
  | {
      ok: true;
      result: "connected" | "enrolled-not-connected";
      gatewayInstanceId: FederationInstanceId;
      gatewayLabel: string;
      permissionRole?: FederationPeerRole;
      endpoint?: string;
      endpointStatuses?: FederationEndpointStatus[];
      helloReachedHost: boolean;
    }
  | {
      ok: false;
      errorCode: FederationPairClaimErrorCode;
      attemptsLeft?: number;
      triedUrls?: string[];
      hostDisplay?: string;
      reason?: string;
    };

export type FederationRouteProbeKind =
  | "direct-dns"
  | "direct-ipv4"
  | "direct-lan"
  | "serve";

export type FederationRouteCheckStatus =
  | "verified"
  | "wrong-server"
  | "not-answering";

export type FederationRouteCheckFailureReason =
  | "refused"
  | "timeout"
  | "tls"
  | "error";

export type FederationRouteRemoteConfirmation = {
  status: FederationRouteCheckStatus;
  peerId: FederationInstanceId;
  peerLabel: string;
  checkedAt: string;
  reason?: FederationRouteCheckFailureReason;
};

export type FederationRouteProbeResult = {
  kind: FederationRouteProbeKind;
  url: string;
  status: FederationRouteCheckStatus;
  reason?: FederationRouteCheckFailureReason;
  checkedAt: string;
  remoteConfirmation?: FederationRouteRemoteConfirmation;
};

export type CheckFederationRoutesRequest = {
  force?: boolean;
};

export type CheckFederationRoutesResponse = {
  checkedAt: string;
  results: FederationRouteProbeResult[];
};

export type FederationDiagnosticEventKind =
  | "connect_attempt"
  | "connected"
  | "rejected"
  | "disconnected"
  | "relay"
  | "error"
  | "remote_pty_open"
  | "remote_pty_close"
  | "role_declared"
  /** On a member: its upstream gateway changed the containment it assigns. */
  | "role_assigned";

export type FederationDiagnosticEvent = {
  eventId: number;
  peerId?: FederationPeerId;
  sessionId?: FederationSessionId;
  kind: FederationDiagnosticEventKind;
  /** Most recent occurrence when the row collapses repeats. */
  createdAt: number;
  detail?: string;
  /** Number of identical consecutive occurrences collapsed into this row. */
  repeatCount?: number;
  /** First occurrence when `repeatCount` > 1. */
  firstSeenAt?: number;
};

export type ReadFederationDiagnosticsRequest = {
  limit?: number;
  peerId?: FederationPeerId;
};

export type ReadFederationDiagnosticsResponse = {
  health: FederationHealthStatus;
  events: FederationDiagnosticEvent[];
};

/**
 * What a revoke / forget-pairing does to the viewer's pinned remote
 * threads for the affected instances.
 *
 * `remember` (the default everywhere) tombstones them: the rows stop
 * rendering, but a later re-enrollment restores the operator's curated
 * list. `forget` is the explicit, irreversible discard. Defaulting to
 * `remember` keeps an un-updated or buggy caller on the non-destructive
 * path — the reverse default would silently delete operator data.
 */
export type FederationPinDisposition = "forget" | "remember";

export function isFederationPinDisposition(
  value: unknown,
): value is FederationPinDisposition {
  return value === "forget" || value === "remember";
}

export type SetFederationPeerRoleRequest = { peerId: FederationPeerId; role: FederationPeerRole };
export type SetFederationPeerRoleResponse = { peer: FederationPeerSummary };

export type RevokeFederationPeerRequest = {
  peerId: FederationPeerId;
  pinDisposition?: FederationPinDisposition;
};

export type RevokeFederationPeerResponse = {
  peer: FederationPeerSummary;
};

/** Which instances a pending revoke / forget would affect. */
export type FederationPinImpactScope =
  | { kind: "peer"; peerId: FederationPeerId }
  | { kind: "enrollment" };

export type ReadFederationPinImpactRequest = {
  scope: FederationPinImpactScope;
};

/**
 * Drives the keep-or-forget prompt. Both counts zero means the operator
 * has nothing pinned from the affected instances, so the prompt must not
 * appear at all — there is nothing to preserve or discard.
 */
export type ReadFederationPinImpactResponse = {
  /** Live pins that would be hidden (remember) or deleted (forget). */
  pinnedThreadCount: number;
  /** Pins already tombstoned by an earlier revoke of the same scope. */
  tombstonedThreadCount: number;
  /** Display labels of the affected instances, for the prompt copy. */
  instanceLabels: string[];
};

export type GenerateFederationInviteRequest = {
  permissionRole?: FederationPeerRole;
  label?: string;
  ttlMs?: number;
};

export type GenerateFederationInviteResponse = {
  invite: string;
  expiresAt: number;
};

export type ImportFederationInviteRequest = {
  invite: string;
};

export type ImportFederationInviteResponse = {
  accepted: boolean;
  gatewayInstanceId: FederationInstanceId;
  gatewayUrl: string;
  /**
   * Every endpoint the invite asked this client to dial. Surfaced so the
   * operator can see what a pasted invite configured instead of discovering
   * it only by reading config.toml.
   */
  gatewayEndpoints: string[];
};

export type ResetFederationEnrollmentRequest = {
  pinDisposition?: FederationPinDisposition;
};

export type ResetFederationEnrollmentResponse = {
  cleared: boolean;
};

export type OpenFederationWindowRequest = {
  target: FederationRemoteTarget;
  initialThread?: FederatedThreadRef & {
    /** Transcript message to reveal after the remote thread opens. */
    messageId?: string;
  };
  /** Open the target instance's ordinary new-thread launchpad on arrival. */
  initialLaunchpad?: boolean;
};

export type OpenFederationWindowResponse = {
  opened: boolean;
  windowId?: number;
  target: FederationRemoteTarget;
};

export type FederatedSearchRequest = {
  query: string;
  limit?: number;
  backend?: AppServerBackendScope;
  includeArchived?: boolean;
  projectKeys?: string[];
  updatedAfter?: number;
  updatedBefore?: number;
  threadFilter?: import("./navigation").NavigationThreadFilter;
};

/** Owner-executed generic thread search used by Federation fan-out. */
export type FederationThreadSearchRequest = FederatedSearchRequest & {
  /** Maximum rows that may cross the Federation transport. */
  limit: number;
};

export type FederationThreadSearchResponse = {
  /** Owner-ranked matches, bounded by the request limit. */
  threads: AppServerThreadSummary[];
  /** Matches on the owner before applying the transport limit. */
  totalCount: number;
  truncated: boolean;
};

export type FederatedSearchResult = {
  ref: FederatedThreadRef;
  thread: AppServerThreadSummary;
  instanceLabel: string;
  peerStatus?: FederationPeerSummary["status"];
  score: number;
};

export type FederatedSearchPeerFailure = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  error: string;
};

export type FederatedSearchInstanceSummary = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  resultCount: number;
  truncated?: boolean;
  filteredLocally?: boolean;
};

export type FederatedSearchResponse = {
  query: string;
  searchedAt: number;
  results: FederatedSearchResult[];
  totalCount: number;
  truncated: boolean;
  failures: FederatedSearchPeerFailure[];
  /** Local owner metadata before the global page is sliced. */
  localSearch?: { totalCount: number; truncated: boolean; error?: string };
  /** Peers that were queried successfully, so the UI can disclose scope. */
  searchedInstances?: FederatedSearchInstanceSummary[];
};

export type FederationEnvelopeBase = {
  id: FederationRequestId;
  protocolVersion: number;
  sourceInstanceId: FederationInstanceId;
  targetInstanceId?: FederationInstanceId;
  createdAt: number;
  deadlineAt?: number;
  hopCount?: number;
};

export type FederationRequestEnvelope<Method extends string = string, Params = unknown> =
  FederationEnvelopeBase & {
    kind: "request";
    method: Method;
    params: Params;
  };

export type FederationResponseEnvelope<Result = unknown> = FederationEnvelopeBase & {
  kind: "response";
  requestId: FederationRequestId;
  result: Result;
};

export type FederationErrorEnvelope = FederationEnvelopeBase & {
  kind: "error";
  requestId?: FederationRequestId;
  error: {
    code: string;
    message: string;
    retryable?: boolean;
  };
};

export type FederationNotificationEnvelope<
  Method extends string = string,
  Params = unknown,
> = FederationEnvelopeBase & {
  kind: "notification";
  method: Method;
  params: Params;
};

/** THREADS_CORE v2. Reserved for verified agent inbox files, including their turn references. */
export const THREAD_FILE_TRANSFER_PREFIX = "thread-file:";

/**
 * One binary chunk of a content-addressed turn attachment. The transport
 * encodes `data` after a small JSON metadata header in a binary WebSocket
 * frame; it must never pass this envelope through JSON.stringify directly.
 */
export type FederationBlobChunkEnvelope = FederationEnvelopeBase & {
  kind: "blob_chunk";
  /** Durable file push; absent for the original turn-input blob protocol. */
  purpose?: "file_push";
  transferId: string;
  chunkIndex: number;
  chunkCount: number;
  totalSize: number;
  sha256: string;
  name: string;
  mimeType?: string;
  inputType: "localFile" | "localImage";
  data: Uint8Array;
};

/**
 * One data frame of a windowed service stream (`service_forward_v2`). As with
 * `blob_chunk`, the transport sends `data` raw after a small JSON header in a
 * binary WebSocket frame, so tunnel bytes are never base64 encoded. Only peers
 * and gateways that grant `service_forward_v2` send or relay it.
 */
export type FederationServiceDataEnvelope = FederationEnvelopeBase & {
  kind: "service_data";
  streamId: string;
  /** Counts data frames per direction from 0. */
  seq: number;
  /** Half-closes this direction after `data`. */
  fin?: boolean;
  data: Uint8Array;
};

export type FederationProtocolEnvelope =
  | FederationRequestEnvelope
  | FederationResponseEnvelope
  | FederationErrorEnvelope
  | FederationNotificationEnvelope
  | FederationBlobChunkEnvelope
  | FederationServiceDataEnvelope;

export function isFederationCapability(
  value: unknown,
): value is FederationCapability {
  return (
    typeof value === "string" &&
    (FEDERATION_CAPABILITIES as readonly string[]).includes(value)
  );
}

export function isFederationEventClass(
  value: unknown,
): value is FederationEventClass {
  return (
    typeof value === "string"
    && (FEDERATION_EVENT_CLASSES as readonly string[]).includes(value)
  );
}

/**
 * Narrow a capability-name list to the capabilities THIS build knows.
 * Unknown names from newer builds are ignored, never an error — that is
 * what lets capability additions ship without breaking older peers.
 */
export function filterKnownFederationCapabilities(
  value: readonly string[],
): FederationCapability[] {
  return value.filter(isFederationCapability);
}

export function isFederationInstanceId(value: unknown): value is FederationInstanceId {
  if (typeof value !== "string") return false;
  if (value.length < 3 || value.length > 120) return false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    const isDigit = code >= 48 && code <= 57;
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    if (!isDigit && !isUpper && !isLower && ch !== "-" && ch !== "_") {
      return false;
    }
  }
  return true;
}

export function buildFederatedThreadRef(params: {
  backend: AppServerBackendKind;
  instanceId?: FederationInstanceId;
  threadId: ThreadIdentifier;
}): FederatedThreadRef {
  return {
    backend: params.backend,
    target: params.instanceId
      ? { scope: "remote", instanceId: params.instanceId }
      : { scope: "local" },
    threadId: params.threadId,
  };
}

export function isRemoteFederationTarget(
  target: FederationTarget,
): target is FederationRemoteTarget {
  return target.scope === "remote";
}

/**
 * The machine label and any non-default profile name. The bare machine
 * label represents its default profile, even when other profiles are visible.
 * Star Map cards can show the parts separately; the single-line formatters
 * join them.
 *
 * `shortLabel` passes through for surfaces that draw the short machine name.
 */
export function formatFederationPeerDisplayLabelParts(
  peer: { label: string; profileName?: string; shortLabel?: string },
): { label: string; profileName?: string; shortLabel?: string } {
  return {
    label: peer.label,
    ...(peer.profileName && peer.profileName !== "default" ? { profileName: peer.profileName } : {}),
    ...(peer.shortLabel ? { shortLabel: peer.shortLabel } : {}),
  };
}

export function formatFederationPeerDisplayLabel(
  peer: { label: string; profileName?: string },
): string {
  const parts = formatFederationPeerDisplayLabelParts(peer);
  return parts.profileName
    ? `${parts.label} / ${parts.profileName}`
    : parts.label;
}

/**
 * The single-line name a compact face draws: the federation's short name
 * for the machine when it has one, with the same profile suffix as
 * `formatFederationPeerDisplayLabel`. Pair it with that full label as the
 * tooltip, so the exact machine name is one hover away.
 */
export function formatFederationPeerShortDisplayLabel(
  peer: { label: string; profileName?: string; shortLabel?: string },
): string {
  const parts = formatFederationPeerDisplayLabelParts(peer);
  const machine = parts.shortLabel ?? parts.label;
  return parts.profileName ? `${machine} / ${parts.profileName}` : machine;
}

/** A legacy destination can share a host label with the known default profile. */
export function formatFederationPeerTargetLabels(
  peer: { label: string; profileName?: string; shortLabel?: string },
  visiblePeers: readonly { label: string; profileName?: string }[] | ((label: string) => boolean),
): { label: string; shortLabel?: string } {
  const unknownProfile = !peer.profileName && (typeof visiblePeers === "function"
    ? visiblePeers(peer.label)
    : visiblePeers.some(candidate => candidate.label === peer.label && candidate.profileName === "default"));
  const qualifier = unknownProfile ? " (profile unknown)" : "";
  return {
    label: `${formatFederationPeerDisplayLabel(peer)}${qualifier}`,
    ...(peer.shortLabel ? { shortLabel: `${formatFederationPeerShortDisplayLabel(peer)}${qualifier}` } : {}),
  };
}

export function federationTargetKey(target: FederationTarget): string {
  return isRemoteFederationTarget(target) ? `remote:${target.instanceId}` : "local";
}

export function federatedThreadIdentityKey(ref: FederatedThreadRef): string {
  return `${federationTargetKey(ref.target)}:${ref.backend}:${ref.threadId}`;
}

/** Process-local envelope traffic. Bytes exclude WebSocket/TCP/TLS framing. */
export type FederationActivityCounts = {
  requests: number;
  responses: number;
  notifications: number;
  other: number;
  dataBytes: number;
  wireBytes: number;
};
export type FederationActivityTotals = {
  sent: FederationActivityCounts;
  received: FederationActivityCounts;
};
export type FederationPayloadSizeStats = {
  count: number;
  averageBytes?: number;
  /** Estimated nearest-rank median; logarithmic bucket midpoint (~1.1% error). */
  p50Bytes?: number;
  minBytes?: number;
  maxBytes?: number;
};
export type FederationActivitySizes = Record<
  "sent" | "received",
  Record<"requests" | "responses", FederationPayloadSizeStats>
>;
export type FederationActivitySeries = {
  sizes: FederationActivitySizes;
  lifetime: FederationActivityTotals;
  windows: Record<"1m" | "5m" | "10m" | "1h", FederationActivityTotals>;
  /** One-second amounts; at is the inclusive start of each bucket. */
  history: Array<{ at: number; totals: FederationActivityTotals }>;
};
export type FederationActivitySnapshot = {
  since: number;
  at: number;
  bucketMs: number;
  physical: FederationActivitySeries;
  peers: Array<{ peerId: string; series: FederationActivitySeries }>;
  logical: Array<{ peerId: string; series: FederationActivitySeries }>;
};
export type ReadFederationActivityResponse = {
  /** Local info-level frame capture deadline, absent when inactive. */
  detailedLoggingUntil?: number;
  activity: FederationActivitySnapshot;
  health: FederationHealthStatus;
  configuredMode: "disabled" | "client" | "gateway" | "dual";
  running: boolean;
};

export type ReadFederationActivityRequest = {
  includeHistory?: boolean;
  historyPeerId?: string;
  historyView?: "physical" | "logical";
  /**
   * Trailing seconds of one-second history to return, 1-3600. Omitted means
   * the full hour. The Star Map popover draws one minute and should not
   * serialize 3,600 buckets every two seconds to do it.
   */
  historySeconds?: number;
};
