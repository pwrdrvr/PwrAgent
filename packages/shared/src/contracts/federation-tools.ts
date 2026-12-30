import type { ThreadFileSource } from "./thread-orchestration-tools";
import type { AdvertiseServiceArgs, ThreadService } from "./federation-services";
import type { FederationAssignedRoleMismatch, FederationMemberContainment, FederationPeerRole, FederationReceiverPermissions } from "./federation";
import type {
  FederatedSearchInstanceSummary,
  FederatedSearchPeerFailure,
  FederationBuildInfo,
  FederationCapability,
  FederationConnectionPath,
  FederationConnectionState,
  FederationHostInfo,
  FederationInstanceId,
  FederationInstanceRole,
  FederationLoadStatus,
  FederationTransferStats,
} from "./federation";
import type {
  DirectorySummaryKind,
  LaunchpadWorkMode,
  LaunchpadWorktreeBase,
} from "./navigation";
import type {
  AppServerBackendKind,
  ThreadExecutionMode,
  ThreadIdentifier,
} from "./normalized-app-server";
import type {
  CodexEnvironmentStartupFailure,
  CreatedThreadEnvironmentReport,
} from "./agent";
import type { BackendModelOption, BackendSummary } from "./backend";
import type { HandoffInstanceThreadToolArgs, HandoffInstanceThreadResult } from "./thread-instance-handoff";

export const PWRAGENT_FEDERATION_OPERATION_NAMES = [
  "advertise_service",
  "list_services",
  "remove_service",
  "list_federation_instances",
  "list_instance_projects",
  "create_instance_thread",
  "search_federation_threads",
  "list_attention_threads",
  "push_instance_file",
  "handoff_instance_thread",
  "get_federation_telemetry",
  "configure_federation_observability",
] as const;

export type PwrAgentFederationOperationName =
  (typeof PWRAGENT_FEDERATION_OPERATION_NAMES)[number];

export const FEDERATION_THREAD_PLACEMENT_TOOLS: ReadonlySet<string> = new Set([
  "list_federation_instances",
  "list_instance_projects",
  "create_instance_thread",
] satisfies PwrAgentFederationOperationName[]);

export const PWRAGENT_FEDERATION_ERROR_CODES = [
  "invalid_arguments",
  "not_found",
  "peer_unavailable",
  "forbidden",
  "turn_start_failed",
  /** The owner may have done the work. Check there before repeating it. */
  "outcome_unknown",
  "internal_error",
] as const;

export type PwrAgentFederationErrorCode =
  (typeof PWRAGENT_FEDERATION_ERROR_CODES)[number];

export type PwrAgentFederationContext = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  callId?: string;
  turnId?: string;
};

/**
 * One row of the fleet directory an agent can route work across. The local
 * instance is always present (even with federation disabled) so agent flows
 * never fork on federation availability.
 */
export type FederationInstanceDescriptor = {
  instanceId: FederationInstanceId;
  label: string;
  isLocal: boolean;
  status: FederationConnectionState;
  capabilities: FederationCapability[];
  role?: FederationInstanceRole;
  /** Operator-written purpose notes ("Studio Mac — PwrSnap dev"). */
  notes?: string;
  /** Celestial icon token assigned by the Star Map surface. */
  icon?: string;
  profileName?: string;
  /**
   * Static host facts (OS, arch, CPU count, RAM, disk free, machineId).
   * Instances sharing a machineId run on the same hardware — their CPU/RAM
   * capacity must not be summed.
   */
  host?: FederationHostInfo;
  /** Absent on older peers; never infer permission from protocol support. */
  receiverPermissions?: FederationReceiverPermissions;
  /**
   * Live load reading, present only when the caller asked for it via
   * `includeLoad` AND the instance answered within the short load-query
   * timeout. Instances sharing `host.machineId` report the same
   * underlying load — dedupe by machineId when aggregating.
   */
  load?: FederationLoadStatus;
  /** Gateway-observed carrier path when unambiguous. Never identifies Wi-Fi or Ethernet. */
  connection?: FederationConnectionPath;
  /** Current owner quit notice, when present. Absence does not promise availability. */
  shutdown?: "scheduled" | "exiting";
  unavailableReason?: string;
  /**
   * Local instance only: whether this instance is contained and why. When
   * `effectiveRole` is contained, its models get only the contained agent
   * tools and every peer refuses its requests to operate other instances.
   */
  containment?: FederationMemberContainment;
  /** Peers only: the role this peer assigns the local instance, as it last said. */
  assignsLocalRole?: FederationPeerRole;
  /**
   * Peers only, when `assignsLocalRole` differs from the local instance's
   * effective role. `refused`: the peer refuses the local instance's
   * requests to operate other instances.
   */
  assignedRoleMismatch?: FederationAssignedRoleMismatch;
  /** Active wire protocol version observed on the direct link (e.g. `3` for PWF3, `1` for legacy). */
  protocolVersion?: number;
  /** Active transport protocol on the direct link (`pwf3` or `legacy`). */
  transportProtocol?: "pwf3" | "legacy";
  /** Negotiated PWF3 core features (e.g. `["zstd", "native"]`) on an active direct PWF3 session. */
  pwf3Features?: string[];
};

export type ListFederationInstancesToolArgs = {
  /**
   * Case-insensitive substring filter matched against label, notes,
   * profile name, instance id, and host facts (hostname, platform, arch,
   * OS version). Ignored when continuing from a cursor.
   */
  query?: string;
  /** Page size, 1-100. Defaults to 25. */
  limit?: number;
  /** Continuation token from a previous truncated result. Short-lived. */
  cursor?: string;
  /**
   * When true, attach a live `load` block (CPU load averages, available
   * RAM, free disk) to each reachable instance via a short-timeout
   * on-demand query. Instances that fail to answer in time simply omit
   * `load`. Continuation pages reuse the loads sampled when the listing
   * was built.
   */
  includeLoad?: boolean;
};

export type ListFederationInstancesResult = {
  federationEnabled: boolean;
  instances: FederationInstanceDescriptor[];
  /** Total instances matching the query across all pages. */
  totalCount: number;
  /**
   * Present when more instances remain. Pass back as `cursor` promptly —
   * tokens expire after about a minute.
   */
  nextCursor?: string;
};

export type PushInstanceFileToolArgs = {
  instanceId: FederationInstanceId;
  sourcePath: string;
  name?: string;
};

export type PushInstanceFileResult = {
  instanceId: FederationInstanceId;
  path: string;
  sizeBytes: number;
  sha256: string;
};

export type ListInstanceProjectsToolArgs = {
  instanceId: FederationInstanceId;
  /** Read one exact owner directory key instead of paging the inventory. */
  projectKey?: string;
  cursor?: string;
  limit?: number;
};

export type FederationInstanceProjectSummary = {
  /** Directory key to pass to create_instance_thread as projectKey. */
  key: string;
  label: string;
  kind: DirectorySummaryKind;
  path?: string;
  checkoutPaths?: string[];
  /**
   * The checkout's origin as `host/owner/repo`, and its other fetch
   * remotes. One project can have a different name on each machine;
   * these say which projects are the same repository. Absent from older
   * instances and from checkouts with no remote.
   */
  repositoryKey?: string;
  repositoryKeys?: string[];
  /**
   * `unconfigured`: the instance lists the project only because one of its
   * threads names it. It has no checkout there to start a thread in.
   */
  localAvailability?: "unconfigured";
  /**
   * Whether the project has a configured launchpad draft (environment,
   * model, execution-mode presets). Threads can be created either way;
   * without one, instance-level defaults apply.
   */
  hasLaunchpad: boolean;
  backend?: AppServerBackendKind;
  workMode?: LaunchpadWorkMode;
  model?: string;
  executionMode?: ThreadExecutionMode;
};

/** A provider the instance can start threads on, with its exact model IDs. */
export type FederationInstanceBackendSummary = {
  backend: AppServerBackendKind;
  label: string;
  models: string[];
  /**
   * The same model options as the UI picker, including display labels and
   * selectable IDs (which may be aliases). Pass the id, never the label, to
   * thread creation. Optional for compatibility with older tool responses.
   */
  modelOptions?: BackendModelOption[];
  /** The model a new thread gets when none is named. */
  defaultModel?: string;
  /** Execution modes offered by this provider on the instance. Optional for older responses. */
  executionModes?: BackendSummary["executionModes"];
};

export type ListInstanceProjectsResult = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  isLocal: boolean;
  projects: FederationInstanceProjectSummary[];
  complete: boolean;
  nextCursor?: string;
  /** Available providers, so a named model need not be guessed. */
  backends?: FederationInstanceBackendSummary[];
  /** Why `backends` is missing when the instance could not list them. */
  backendsError?: string;
};

export type CreateInstanceThreadToolArgs = {
  attachments?: ThreadFileSource[];
  modelOptions?: import("./backend").ModelOptionSelections;
  serviceTier?: string;
  instanceId: FederationInstanceId;
  /** Directory key from list_instance_projects. */
  projectKey: string;
  /** Initial prompt for the created thread's first turn. */
  input?: string;
  /** Override the target project's configured backend for this new thread. */
  backend?: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  executionMode?: ThreadExecutionMode;
  fastMode?: boolean;
  /**
   * Explicit Token Miser choice for the created thread. The owning instance
   * applies this launchpad override before the initial turn starts. Supported
   * only when the selected project's effective backend is Codex.
   */
  tokenMiserEnabled?: boolean;
  workMode?: LaunchpadWorkMode;
  /** Existing base branch/ref for workMode=worktree, e.g. `origin/main`. */
  branchName?: string;
  /**
   * Base for a new worktree when `branchName` is omitted. `default_branch`
   * also skips the base saved on the project's launchpad. Owners that
   * predate this field start from the checkout's current branch.
   */
  worktreeBase?: LaunchpadWorktreeBase;
  /**
   * Fail instead of starting in another mode, as when `workMode=worktree`
   * cannot create a worktree and would share the project checkout. Owners
   * that predate this field fall back; check the result's `workMode`.
   */
  requiredWorkMode?: LaunchpadWorkMode;
  /**
   * Group the created thread beneath the calling thread, even when the two
   * threads live on different federation instances. Defaults to ungrouped.
   */
  groupingMode?: "none" | "subthread";
  /**
   * Environment id or name, resolved by the owning instance, or `none`.
   * Omitted: a same-project local thread inherits the calling thread's
   * environment; otherwise the project's preset applies.
   */
  environment?: string;
};

export type CreateInstanceThreadResult = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  isLocal: boolean;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  executionMode: ThreadExecutionMode;
  workMode: LaunchpadWorkMode;
  turnId?: string;
  groupingMode: "none" | "subthread";
  groupedUnderThreadId?: ThreadIdentifier;
  /** Canonical link, including instanceId for a remote owner on newer peers. */
  threadUrl?: string;
  threadLink?: string;
  message: string;
  turnStartFailure?: {
    message: string;
    phase: "turn" | "review";
  };
  codexEnvironmentStartupFailure?: CodexEnvironmentStartupFailure;
  /** The thread's environment and its setup result. */
  environment?: CreatedThreadEnvironmentReport;
};

export const FEDERATION_SEARCH_SCOPES = ["all", "local", "remote"] as const;

export type FederationSearchScope = (typeof FEDERATION_SEARCH_SCOPES)[number];

export type SearchFederationThreadsToolArgs = {
  query: string;
  backend?: AppServerBackendKind | "all";
  includeArchived?: boolean;
  projectKeys?: string[];
  updatedAfter?: number;
  updatedBefore?: number;
  threadFilter?: import("./navigation").NavigationThreadFilter;
  /**
   * Which instances to search: `all` (default) is local plus every
   * connected peer, `local` is this instance only, `remote` is every
   * connected peer excluding local. Intersects with `instanceId` when both
   * are given.
   */
  scope?: FederationSearchScope;
  /** Restrict the search to one instance; omitted searches the whole scope. */
  instanceId?: FederationInstanceId;
  limit?: number;
};

export type FederationThreadSearchResultSummary = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  isLocal: boolean;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  title: string;
  updatedAt?: number;
  archivedAt?: number;
  projectKey?: string;
  gitBranch?: string;
  score: number;
  /** Canonical link, including instanceId for a remote owner on newer peers. */
  threadLink?: string;
};

export type SearchFederationThreadsResult = {
  query: string;
  results: FederationThreadSearchResultSummary[];
  totalCount: number;
  truncated: boolean;
  searchedInstances: FederatedSearchInstanceSummary[];
  failures: FederatedSearchPeerFailure[];
};

export type ListAttentionThreadsToolArgs = {
  /** One instance only; omitted reads this instance and every connected peer. */
  instanceId?: FederationInstanceId;
  /** Rows per instance, at most 100. Defaults to 25. */
  limit?: number;
};

/**
 * One row of an instance's Attention queue: the threads the operator's own
 * sidebar shows there, read from the owning instance.
 */
export type FederationAttentionThreadSummary = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  isLocal: boolean;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  title: string;
  updatedAt?: number;
  /** A turn or a sub-agent is running. */
  running: boolean;
  /** New activity the operator has not read. */
  unread: boolean;
  /** Waiting on an approval or another answer from the operator. */
  needsInput: boolean;
  threadLink: string;
};

export type ListAttentionThreadsResult = {
  threads: FederationAttentionThreadSummary[];
  /** True when an instance had more rows than the limit. */
  truncated: boolean;
  instances: Array<{
    instanceId: FederationInstanceId;
    instanceLabel: string;
    isLocal: boolean;
    count: number;
  }>;
  failures: Array<{
    instanceId: FederationInstanceId;
    instanceLabel: string;
    message: string;
  }>;
};

export type GetFederationTelemetryToolArgs = {
  /** Optional peer instanceId filter. Omit to inspect all connected/observed peers. */
  peerId?: FederationInstanceId;
  /** Maximum top-talker rows from the rolling 60s window (1-50, default 20). */
  topTalkersLimit?: number;
  /** Include the PWF3 telemetry counter breakdown maps. Defaults to true. */
  includeCounters?: boolean;
};

export type FederationTelemetryPeerCompression = {
  wireBytesSent: number;
  uncompressedBytesSent: number;
  wireBytesReceived: number;
  uncompressedBytesReceived: number;
  compressedFramesSent: number;
  compressedFramesReceived: number;
  savedBytesSent: number;
  savedBytesReceived: number;
};

export type FederationTelemetryPeerSummary = {
  /** Process-local OTLP label. Raw peer identities stay on the local diagnostic surface. */
  otlpPeer?: string;
  peerId: FederationInstanceId;
  label?: string;
  status: FederationConnectionState;
  protocol: "pwf3" | "legacy" | "relayed" | "disconnected";
  protocolVersion?: number;
  direction?: "incoming" | "outgoing";
  appVersion?: string;
  build?: FederationBuildInfo;
  connectedAt?: number;
  uptimeMs?: number;
  zstdEnabled?: boolean;
  pwf3Features?: string[];
  pwf3Profiles?: Record<string, number>;
  /** What carries this PWF3 session. An SSH tunnel or a proxy still counts as `websocket`. */
  pwf3Carrier?: "websocket" | "quic";
  /** The QUIC path in use at capture. It never includes addresses. */
  pwf3Path?: { kind: "direct-lan" | "direct-wan" | "turn-udp"; vpn?: boolean; rttMs: number; changes: number };
  transfer?: FederationTransferStats;
  compression?: FederationTelemetryPeerCompression;
};

export type FederationTelemetryTopTalker = {
  peerId: string;
  protocol: "pwf3" | "legacy";
  direction: "sent" | "received";
  lane: string;
  frameType: string;
  method?: string;
  count: number;
  wireBytes: number;
  uncompressedBytes?: number;
  compressedCount?: number;
};

/** Physical `backend.getNavigationQueryPage` envelopes that crossed one link. */
export type FederationTelemetryNavigationCounts = {
  requests: number;
  requestWireBytes: number;
  replies: number;
  replyWireBytes: number;
  /** Rows and project descriptors the replies carried; a delta carries only changed ones. */
  rows: number;
  full: number;
  delta: number;
  /** A page delta that confirmed the viewer's base without changing a row. */
  emptyDelta: number;
  unchanged: number;
  rangeUnchanged: number;
  errors: number;
  /** The same read (query, page shape and bases) again after an unchanged, empty or still-pending answer. */
  duplicateRefreshes: number;
  /** The same read again after an answer with new rows: that answer was not applied. */
  staleRetries: number;
};

export type FederationTelemetryNavigationGroup = FederationTelemetryNavigationCounts & {
  /** The process-lifetime OTLP peer alias (`peers[].otlpPeer` while export is on), never a raw identity. */
  peer: string;
  /** `outbound`: this process sent the request (viewer or relay); `inbound`: it received one. */
  role: "outbound" | "inbound";
  /** `relay` when neither logical endpoint is this process. */
  route: "local" | "relay";
  query: string;
  /** The invalidating event or refresh caller when the viewer sent one, else the read reason. */
  trigger: string;
  page: "first" | "continuation";
};

/**
 * Bounded, content-free accounting of the same 60-second frame window.
 * Totals sum every link: a read this gateway relays counts once on each hop.
 */
export type FederationTelemetryNavigationSummary = FederationTelemetryNavigationCounts & {
  groups: FederationTelemetryNavigationGroup[];
  truncated: boolean;
};

export type FederationTelemetryWindowSummary = {
  windowMs: number;
  capturedAt: number;
  recordCount: number;
  capacityDropped: number;
  totalWireBytesSent: number;
  totalWireBytesReceived: number;
  totalUncompressedBytesSent: number;
  totalUncompressedBytesReceived: number;
  topTalkers: FederationTelemetryTopTalker[];
  truncated: boolean;
  /** Present when the window holds legacy navigation page reads. */
  navigation?: FederationTelemetryNavigationSummary;
};

export type Pwf3TelemetryCounterSnapshot = {
  /** Process totals. Older hosts do not expose stage counts. */
  history?: Record<string, number>;
  /** Owner attempts and elapsed microseconds, independent of request lifetimes. */
  historyTiming?: Record<string, number>;
  selections: Record<string, number>;
  emissions: Record<string, number>;
  profiles: Record<string, number>;
  fallbacks: Record<string, number>;
  outcomes: Record<string, number>;
  sentBytes: Record<string, number>;
  receivedBytes: Record<string, number>;
};

/**
 * Who chose the live OTLP exporter: `runtime` is an agent's
 * `configure_federation_observability` call for this session, `env` the
 * `PWRAGENT_FEDERATION_OTLP_*` launch variables, and `settings` the profile's
 * Settings → Troubleshooting → Telemetry export.
 */
export type FederationOtlpConfigSource = "runtime" | "env" | "settings" | "disabled";

/** Content-free category of the last failed export. */
export type FederationOtlpErrorKind = "rejected" | "timeout" | "unreachable";

export type ConfigureFederationObservabilityToolArgs = {
  /** Enable or disable live loopback OTLP/HTTP JSON export on this running instance. Omit to read current settings. */
  otlpEnabled?: boolean;
  /** Loopback OTLP/HTTP base URL (e.g. http://127.0.0.1:18889 or http://127.0.0.1:4318). */
  otlpEndpoint?: string;
  /** Export interval in milliseconds (1000-300000, default 15000). */
  otlpIntervalMs?: number;
  /** Trigger an immediate OTLP flush after applying changes. */
  flushNow?: boolean;
};

export type ConfigureFederationObservabilityResult = {
  localInstanceId?: FederationInstanceId;
  otlpSource: FederationOtlpConfigSource;
  otlpExporter: GetFederationTelemetryResult["otlpExporter"];
  envVars: {
    endpoint: string;
    intervalMs: string;
    allowRemote: string;
  };
  flushed?: boolean;
};

export type GetFederationTelemetryResult = {
  /** Scope of wireBytes and transfer counters across mixed connections. */
  byteAccounting?: string;
  capturedAt: number;
  federationEnabled: boolean;
  localInstanceId?: FederationInstanceId;
  localAppVersion?: string;
  localBuild?: FederationBuildInfo;
  otlpExporter: {
    enabled: boolean;
    source?: FederationOtlpConfigSource;
    endpoint?: string;
    intervalMs?: number;
    exportedBatches?: number;
    failedBatches?: number;
    lastExportAt?: number;
    lastErrorAt?: number;
    lastErrorKind?: FederationOtlpErrorKind;
    /** HTTP status when `lastErrorKind` is `rejected`. */
    lastErrorStatus?: number;
    /** Failed attempts since the last delivered export; 0 when healthy. */
    consecutiveFailures?: number;
    /** Items rejected by the collector in HTTP 200 OTLP partialSuccess replies. */
    partialRejections?: number;
  };
  peers: FederationTelemetryPeerSummary[];
  peersTruncated: boolean;
  pwf3Counters?: Pwf3TelemetryCounterSnapshot;
  resetsAndRefusals: {
    subResetsSent: number;
    subResetsReceived: number;
    subResetsByReason: Record<string, number>;
    refusalsTotal: number;
    refusalsByReason: Record<string, number>;
  };
  recentTraffic60s: FederationTelemetryWindowSummary;
};

export type PwrAgentFederationToolArgs<
  TOperation extends PwrAgentFederationOperationName,
> = {
  advertise_service: AdvertiseServiceArgs;
  list_services: Record<string, never>;
  remove_service: { serviceId: string };
  list_federation_instances: ListFederationInstancesToolArgs;
  list_instance_projects: ListInstanceProjectsToolArgs;
  push_instance_file: PushInstanceFileToolArgs;
  handoff_instance_thread: HandoffInstanceThreadToolArgs;
  create_instance_thread: CreateInstanceThreadToolArgs;
  search_federation_threads: SearchFederationThreadsToolArgs;
  list_attention_threads: ListAttentionThreadsToolArgs;
  get_federation_telemetry: GetFederationTelemetryToolArgs;
  configure_federation_observability: ConfigureFederationObservabilityToolArgs;
}[TOperation];

export type PwrAgentFederationRequest<
  TOperation extends PwrAgentFederationOperationName =
    PwrAgentFederationOperationName,
> = {
  [TOperationKey in TOperation]: {
    operation: TOperationKey;
    context: PwrAgentFederationContext;
    args: PwrAgentFederationToolArgs<TOperationKey>;
  };
}[TOperation];

export type PwrAgentFederationResponse =
  | {
      ok: true;
      data:
        | ThreadService
        | { services: ThreadService[] }
        | { removed: true }
        | ListFederationInstancesResult
        | PushInstanceFileResult
        | (HandoffInstanceThreadResult & { threadLink: string })
        | ListInstanceProjectsResult
        | CreateInstanceThreadResult
        | SearchFederationThreadsResult
        | ListAttentionThreadsResult
        | GetFederationTelemetryResult
        | ConfigureFederationObservabilityResult;
    }
  | {
      ok: false;
      error: {
        code: PwrAgentFederationErrorCode;
        message: string;
        data?: unknown;
      };
    };
