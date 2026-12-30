import { isFactoryWorktreePoolSize, type FactoryWorktreePoolSnapshot } from "@pwragent/shared/factory-delivery-loop";
import {
  evaluateDeliveryLoopTick,
  measureFactoryActiveWip,
  isLocalDeliveryLoopIssue,
  isWorktreeBackedDeliveryLoopAction,
  type FactoryDeliveryLoopStore,
} from "@pwragent/owner-core/factory-delivery-loop";
import { isDeepStrictEqual } from "node:util";
import {
  canAdoptFactoryIssue,
  factoryOwnershipThreadKey,
  projectFactoryDeliveryOwnership,
  type FactoryRepoPullRequest,
  type FactoryRepoThread,
} from "@pwragent/owner-core/factory-delivery-ownership";
import {
  acquireFactoryExecutionLease,
  DEFAULT_FACTORY_LEASE_GRACE_MS,
  DEFAULT_FACTORY_LEASE_TTL_MS,
  FactoryLeaseHeartbeatTracker,
  isFactoryLeasePastGrace,
  reclaimStaleFactoryLeases,
  reconcileLeasesOnRefineryHandoff,
  type FactoryLeaseRealityCheck,
} from "@pwragent/owner-core/factory-leases";
import { mergePlacementPoliciesWithRatchet } from "@pwragent/owner-core/factory-placement";
import type { ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryRefineryAuthorityDecision } from "@pwragent/shared/factory-refinery";
import {
  normalizeEnabledTrackers,
} from "@pwragent/owner-core/factory-tracker";
import type { FactoryWorkItemDagStore } from "@pwragent/owner-core/factory-work-item-dag";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import {
  normalizeAtlassianJql,
  normalizeAtlassianSite,
  normalizeJiraProjectKey,
} from "@pwragent/shared/factory-atlassian-scope";
import {
  computeDeliveryLoopContentFingerprint,
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  FACTORY_DELIVERY_LOOP_INTAKE_TRIAGE_OUTCOMES,
  FACTORY_DELIVERY_LOOP_ISSUE_SOURCES,
  FACTORY_DELIVERY_LOOP_STATES,
  FACTORY_TRACKER_KINDS,
  factoryPlacementBlockCheck,
  isFactoryExecutionTarget,
  isFactoryPlacementBlockReason,
  MAX_FACTORY_STAGE_WIP_CAP,
  validateDeliveryLoopRunDisposition,
  type FactoryDeliveryLoopActionKind,
  type FactoryDeliveryLoopAttemptCategory,
  type FactoryDeliveryLoopBlockingIssueRef,
  type FactoryDeliveryLoopCaps,
  type FactoryDeliveryLoopCheckRun,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopConfigSources,
  type FactoryDeliveryLoopIntakeTriageOutcome,
  type FactoryDeliveryLoopIntakeTriageRecord,
  type FactoryDeliveryLoopIssueAttempts,
  type FactoryDeliveryLoopIssueInput,
  type FactoryLinearIssueCounts,
  type FactoryAtlassianIssueCounts,
  type FactoryAtlassianPrdScope,
  type FactoryAtlassianScopeOptions,
  type FactoryLinearScopeOptions,
  type FactoryDeliveryLoopIssueSource,
  type FactoryDeliveryLoopLiveTask,
  type FactoryDeliveryLoopLocalItemInput,
  type FactoryDeliveryLoopMode,
  type FactoryDeliveryLoopPerTickCaps,
  type FactoryDeliveryLoopPlannedAction,
  type FactoryDeliveryLoopPreflightStatus,
  type FactoryDeliveryLoopPullRequest,
  type FactoryDeliveryLoopRedMainMetadata,
  type FactoryDeliveryLoopRunDisposition,
  type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopStageWipCaps,
  type FactoryDeliveryLoopState,
  type FactoryDeliveryLoopSubtaskProposal,
  type FactoryDeliveryLoopTaskRole,
  type FactoryDeliveryLoopTickResult,
  type FactoryDeliveryLoopBlocker,
  type FactoryDeliveryLoopTrackerAvailability,
  type FactoryExecutionLease,
  type FactoryGitHubAuthorAssociation,
  type FactoryItemPlacementOverride,
  type FactoryLeaseReclaimResult,
  type FactoryPlacementBlockReason,
  type FactoryPlacementExplanation,
  type FactoryPlacementHolder,
  type FactoryPlacementHostSummary,
  type FactoryPlacementPolicy,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import { isUntrustedExternalWorkItem } from "@pwragent/shared/factory-external-work";
import type { DeliveryLoopIntakeTriageResult } from "./factory-intake-triage";
import { createFactoryDeliveryLoopStorage } from "../storage/factory-admission-storage";
import {
  projectDagReadinessOntoIssues,
  syncMutatedDeliveryLoopIssuesToDag,
} from "./factory-work-item-dag-hydration";

const GITHUB_LOGIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

const VALID_STATES = new Set<string>(FACTORY_DELIVERY_LOOP_STATES);
const VALID_SOURCES = new Set<string>(FACTORY_DELIVERY_LOOP_ISSUE_SOURCES);
const VALID_TRACKER_KINDS = new Set<string>(FACTORY_TRACKER_KINDS);
const VALID_PREFLIGHT_STATUSES = new Set<string>(["none", "running", "posted", "skipped"]);
const VALID_PR_STATES = new Set<string>(["open", "closed", "merged"]);
const VALID_MERGEABLE_STATES = new Set<string>(["clean", "dirty", "conflicting", "blocked", "unknown"]);
const VALID_CHECK_STATUSES = new Set<string>(["queued", "in_progress", "completed"]);
const VALID_CHECK_CONCLUSIONS = new Set<string>([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
]);
const VALID_REVIEW_STATES = new Set<string>(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]);
const VALID_AUTHOR_ASSOCIATIONS = new Set<string>([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
]);
const VALID_TASK_ROLES = new Set<string>(["builder", "fixer", "reviewer", "researcher"]);
const VALID_TASK_CATEGORIES = new Set<string>([
  "implement",
  "ci_fix",
  "review_fix",
  "merge_queue_fix",
  "no_ci",
  "reviewer_boot",
  "preflight",
]);
const VALID_TASK_STATUSES = new Set<string>(["running", "completed", "failed", "cancelled", "superseded"]);
const VALID_TRIAGE_OUTCOMES = new Set<string>(FACTORY_DELIVERY_LOOP_INTAKE_TRIAGE_OUTCOMES);
const VALID_TRIAGE_ROUTES = new Set<string>(["agent-ready", "needs-human", "unclear", "duplicate"]);
const VALID_TRIAGE_KINDS = new Set<string>(["question", "bug", "feature", "chore"]);
const VALID_TRIAGE_SENSITIVE = new Set<string>([
  "none",
  "auth",
  "permissions",
  "payments",
  "pii",
  "migration",
  "infra",
  "secrets",
]);
const MAX_TICK_ISSUES = 500;
const DEFAULT_SCHEDULER_POLL_INTERVAL_MS = 15_000;

export interface FactoryDeliveryLoopSyncResult {
  trackerCoverage?: {
    selected: FactoryTrackerKind[];
    explicit: boolean;
    complete: Record<FactoryTrackerKind, boolean>;
    linearScoped: boolean;
    jiraScoped: boolean;
  };
  issues: FactoryDeliveryLoopIssueInput[];
  linearIssueCounts?: FactoryLinearIssueCounts;
  linearReadFailed?: boolean;
  /** Issue IDs observed in the current Linear list, excluding retained local history. */
  fetchedLinearIssueIds?: ReadonlySet<string>;
  openPullRequests?: readonly FactoryRepoPullRequest[];
  warnings?: string[];
  /** True when the Linear sync returned the complete active issue set (not truncated or failed). */
  fullLinearSync?: boolean;
  /** True when the GitHub sync returned the complete active issue set (not truncated or failed). */
  githubFullSync?: boolean;
  atlassianIssueCounts?: FactoryAtlassianIssueCounts;
  /** True when a configured Jira scope could not be read. */
  atlassianReadFailed?: boolean;
  /**
   * Jira issue IDs this read returned for the current site, project, and JQL.
   * Retained Jira rows outside it are history, never dispatch or adoption candidates.
   */
  fetchedAtlassianIssueIds?: ReadonlySet<string>;
  /** Fetched Jira issue IDs whose links were not fully read; they hold until a read sees every blocker. */
  unhydratedAtlassianIssueIds?: ReadonlySet<string>;
  /** Ordered ready-front node IDs hydrated from the work-item DAG. */
  readyFrontIds?: string[];
  /** Task IDs freshly confirmed actively running on their executing host during this sync. */
  observedActiveTaskIds?: readonly string[];
  /**
   * Deferred DAG persistence callback invoked by the runtime ONLY after
   * post-sync abort, config re-validation, owner lease, and warning checks pass.
   */
  commitDagSync?: () => {
    issues: FactoryDeliveryLoopIssueInput[];
    readyFrontIds?: string[];
    warnings?: string[];
  };
}

/** Identifies the tracker scope (Linear and Jira) a read or observation belongs to. */
function linearScopeKey(config: FactoryDeliveryLoopConfig | undefined): string {
  return JSON.stringify([
    config?.linearTeamKey,
    config?.linearProjectId,
    config?.atlassianSite,
    config?.atlassianProjectKey,
    config?.atlassianJql,
  ]);
}

/**
 * Keeps a Jira row only while its key belongs to the configured Jira project
 * and its ID to the configured site; a cleared or changed project or site
 * hides the previous scope's rows.
 */
function isInAtlassianScope(config: FactoryDeliveryLoopConfig, issue: FactoryDeliveryLoopIssueInput): boolean {
  const projectKey = config.atlassianProjectKey;
  if (typeof projectKey !== "string" || !issue.key.toUpperCase().startsWith(`${projectKey.toUpperCase()}-`)) return false;
  const site = normalizeAtlassianSite(config.atlassianSite);
  return site === undefined || issue.id.startsWith(`atlassian:${site}:`);
}

/**
 * Narrows synced Jira rows to the issues this read returned, so a JQL filter,
 * a site change, or a partial read never dispatches retained history. With
 * `unhydrated`, it also holds issues whose blockers were not fully read.
 */
function restrictAtlassianToFetched<T extends { id: string; source?: string }>(
  issues: T[],
  fetched: ReadonlySet<string> | undefined,
  unhydrated?: ReadonlySet<string>,
): T[] {
  if (!issues.some((issue) => issue.source === "atlassian")) return issues;
  return issues.filter((issue) => (
    issue.source !== "atlassian"
    || (fetched !== undefined && fetched.has(issue.id) && !unhydrated?.has(issue.id))
  ));
}

/**
 * Drops Jira rows on a machine without an Atlassian Rovo MCP connection.
 * Rows persisted while a connection existed are neither shown nor
 * dispatched until it returns.
 */
function withoutUnavailableAtlassian<T extends { source?: string }>(
  issues: T[],
  availableTrackers: FactoryDeliveryLoopTrackerAvailability | undefined,
): T[] {
  if (availableTrackers?.atlassian === true) return issues;
  return issues.some((issue) => issue.source === "atlassian")
    ? issues.filter((issue) => issue.source !== "atlassian")
    : issues;
}

function isAtlassianIssueId(id: string): boolean {
  return id.startsWith("atlassian:");
}

function restrictLinearIntake(
  config: FactoryDeliveryLoopConfig,
  issues: FactoryDeliveryLoopIssueInput[],
  fetchedIds?: ReadonlySet<string>,
): FactoryDeliveryLoopIssueInput[] {
  const scoped = issues.some((issue) => issue.source === "atlassian")
    ? issues.filter((issue) => issue.source !== "atlassian" || isInAtlassianScope(config, issue))
    : issues;
  if (!config.linearProjectId && config.linearTeamKey !== null && fetchedIds === undefined) return scoped;
  return scoped.filter((issue) => (
    (issue.source !== undefined && issue.source !== "linear")
    || (config.linearTeamKey !== null && fetchedIds?.has(issue.id))
  ));
}

export interface FactoryDeliveryLoopDispatchResult {
  /** Explicit `false` indicates placement failed closed without dispatching a turn. */
  placed?: boolean;
  /** Structured reason when placement blocked dispatch fail-closed. */
  blockReason?: FactoryPlacementBlockReason;
  /** Human-readable explanation when placement blocked dispatch. */
  blockDetail?: string;
  /** Why each machine was or was not chosen. */
  explanations?: FactoryPlacementExplanation[];
  /** The machine this item waits for. */
  heldBy?: FactoryPlacementHolder;
  taskId?: string;
  /** Unique per-turn run identity so reused owning threads classify every turn independently. */
  runId?: string;
  hostLabel?: string;
  /** Executing host Federation instanceId (local or peer/Outpost). */
  hostInstanceId?: string;
  /** Physical machine ID for CPU-checkout deduplication. */
  machineId?: string;
  /** Executing host's local projectKey (`directory:...`). */
  ownerProjectKey?: string;
  /** True when placed onto a verified Contained Outpost. */
  isContainedOutpost?: boolean;
  /** Optional physical-machine CPU checkout requestId associated with this lease. */
  cpuCheckoutRequestId?: string;
  /** Singleton Refinery fencing epoch under which dispatch was admitted. */
  refineryEpoch?: number;
  /** Key of the remote dispatch that produced this result. */
  dispatchKey?: string;
  /** Owning thread reference for worktree-backed builder/fixer tasks. */
  owningThreadId?: string;
  /** Isolated worktree path bound to `owningThreadId`. */
  owningWorktreePath?: string;
  /** True when dispatch resumed an existing owning thread/worktree. */
  reusedOwningThread?: boolean;
}

export interface FactoryDeliveryLoopCancelTaskInput {
  projectKey: string;
  issueId: string;
  issueKey: string;
  source?: FactoryDeliveryLoopIssueSource;
  taskId: string;
  role: FactoryDeliveryLoopTaskRole;
  category: FactoryDeliveryLoopAttemptCategory | "preflight";
  reason: string;
  cleanupWorktree: boolean;
  owningThreadId?: string;
  owningWorktreePath?: string;
}

export interface FactoryDeliveryLoopCleanupWorktreeInput {
  projectKey: string;
  issueId: string;
  issueKey: string;
  source?: FactoryDeliveryLoopIssueSource;
  threadId: string;
  worktreePath?: string;
  reason: string;
}

export interface FactoryDeliveryLoopLivePorts {
  disarmAutoMerge?: (input: {
    projectKey: string;
    prNumber: number;
    headOid: string;
    reason: string;
  }) => Promise<void>;
  armAutoMerge?: (input: {
    projectKey: string;
    prNumber: number;
    headOid: string;
  }) => Promise<void>;
  dispatchTask?: (input: {
    projectKey: string;
    action: FactoryDeliveryLoopPlannedAction;
    issue: FactoryDeliveryLoopIssueInput;
    policy?: FactoryPolicy;
    reserveDispatch?: () => void;
    /** The effective config: stored settings over the repository policy. */
    config?: FactoryDeliveryLoopConfig;
  }) => Promise<FactoryDeliveryLoopDispatchResult | void>;
  /** Interrupt an actively running turn without deleting its worktree. */
  interruptTask?: (input: FactoryDeliveryLoopCancelTaskInput) => Promise<void>;
  /** Cancel an actively running task and optionally clean up its terminal worktree. */
  cancelTask?: (input: FactoryDeliveryLoopCancelTaskInput) => Promise<void>;
  /** Safely archive/clean up an owning non-primary worktree for a terminal work item. */
  cleanupWorktree?: (input: FactoryDeliveryLoopCleanupWorktreeInput) => Promise<void>;
  transitionIssueState?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source?: FactoryDeliveryLoopIssueSource;
    sourceTodoId?: string;
    teamKey?: string;
    previousState?: FactoryDeliveryLoopState;
    nextState: FactoryDeliveryLoopState;
    reason: string;
    /** `statusName` is the tracker status the issue now has (Jira), when known. */
  }) => Promise<{ statusName?: string } | void>;
  postEscalationComment?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source?: FactoryDeliveryLoopIssueSource;
    sourceTodoId?: string;
    reason: string;
  }) => Promise<void>;
  /** Posts a non-escalation status comment (e.g. no_change_needed evidence, input_required question, triage note). */
  postIssueComment?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source?: FactoryDeliveryLoopIssueSource;
    sourceTodoId?: string;
    body: string;
  }) => Promise<void>;
  /** Code-owned tracker label / duplicate link write (never invoked directly by the model). */
  applyIssueLabel?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source?: FactoryDeliveryLoopIssueSource;
    sourceTodoId?: string;
    label?: string;
    duplicateOf?: string;
  }) => Promise<void>;
  /** Jev / System One intake triage invoked before spinning up a builder worktree. */
  triageIssue?: (input: {
    projectKey: string;
    issue: FactoryDeliveryLoopIssueInput;
    existingIssues: readonly FactoryDeliveryLoopIssueInput[];
    specNeededThreshold?: number;
    /** The tick's effective config and policy, for Confluence PRD context. */
    config?: FactoryDeliveryLoopConfig;
    policy?: FactoryPolicy;
  }) => Promise<DeliveryLoopIntakeTriageResult>;
  /** Optional hook to materialize proposed subtasks as tracked child blockers. */
  createSubtasks?: (input: {
    projectKey: string;
    parentIssue: FactoryDeliveryLoopIssueInput;
    subtasks: readonly FactoryDeliveryLoopSubtaskProposal[];
  }) => Promise<FactoryDeliveryLoopBlockingIssueRef[]>;
}

export interface FactoryDeliveryLoopRuntimeOptions {
  boardChecks?: Pick<import("./factory-board-checks").FactoryBoardChecks, "observeEnrollment" | "beginDelivery" | "invalidate">;
  store?: FactoryDeliveryLoopStore;
  dagStore?: FactoryWorkItemDagStore;
  leaseHeld(): boolean;
  requireOwnerLease?(): void;
  reserveDispatch?(): () => void;
  readRepoThreads?: (projectKey: string) => Promise<readonly FactoryRepoThread[]>;
  readLinearTeamKey?: (projectKey: string) => Promise<string | undefined>;
  readLinearScopeOptions?: (teamKey: string | undefined, signal: AbortSignal) => Promise<FactoryLinearScopeOptions>;
  /** Sites, Jira projects and Confluence spaces; served from an in-memory cache, never SQLite. */
  readAtlassianScopeOptions?: (site: string | undefined, signal: AbortSignal) => Promise<FactoryAtlassianScopeOptions>;
  readRepoPolicy?: (projectKey: string) => Promise<ParsedFactoryPolicy | undefined>;
  checkTrackerAvailability?: (input: {
    projectKey: string;
    config?: FactoryDeliveryLoopConfig;
    signal?: AbortSignal;
  }) => Promise<FactoryDeliveryLoopTrackerAvailability>;
  syncProjectIssues?: (input: {
    projectKey: string;
    config: FactoryDeliveryLoopConfig;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    policy?: FactoryPolicy;
    signal: AbortSignal;
    persistToDag?: boolean;
  }) => Promise<FactoryDeliveryLoopSyncResult>;
  ports?: FactoryDeliveryLoopLivePorts;
  /** Evaluates local Singleton Refinery authority before any automatic live placement. */
  evaluateRefineryAuthority?: (projectKey: string) => Promise<FactoryRefineryAuthorityDecision>;
  worktreePool?: {
    summary(projectKey: string): FactoryWorktreePoolSnapshot;
    inspect(projectKey: string): Promise<FactoryWorktreePoolSnapshot>;
    trim(projectKey: string, capacity: number, purge?: boolean): Promise<void>;
  };
  /** Owner & forge reality oracle for stale-lease reclamation and Refinery handoff reconciliation. */
  checkLeaseReality?: (
    projectKey: string,
    issue: FactoryDeliveryLoopIssueInput,
    lease: FactoryExecutionLease,
  ) => Promise<FactoryLeaseRealityCheck>;
  /** Releases an associated physical-machine CPU checkout when a lease completes or is reclaimed. */
  releaseCpuCheckout?: (lease: FactoryExecutionLease) => Promise<void>;
  /** Lists candidate local + Federation hosts for placement inspection & UI selectors. */
  listPlacementHosts?: (projectKey: string) => Promise<FactoryPlacementHostSummary[]>;
  /** Local Federation instanceId for durable lease ownership records. */
  localInstanceId?: string;
  /** Execution lease TTL in ms (default 10 minutes). */
  leaseTtlMs?: number;
  /** Stale-lease grace window after TTL expiry in ms (default 2 minutes). */
  leaseGraceMs?: number;
  schedulerPollIntervalMs?: number;
  onSchedulerError?: (projectKey: string, error: unknown) => void;
  now?: () => number;
}

export interface FactoryDeliveryLoopRuntime {
  inspectWorktreePool(projectKey: string): Promise<FactoryWorktreePoolSnapshot>;
  enrollDryRun(args: { projectKey: string; linearTeamKey?: string; linearProjectId?: string }): Promise<FactoryDeliveryLoopConfig>;
  command(rawRequest: unknown): Promise<FactoryDeliveryLoopSnapshot>;
  readLinearScopeOptions(rawTeamKey?: unknown): Promise<FactoryLinearScopeOptions>;
  readAtlassianScopeOptions(rawSite?: unknown): Promise<FactoryAtlassianScopeOptions>;
  adoptCoordinatorThread(input: { projectKey: string; threadRef: string; issueKeys: string[] }): Promise<FactoryDeliveryLoopSnapshot>;
  evaluateTick(input: {
    projectKey: string;
    issues?: readonly FactoryDeliveryLoopIssueInput[];
    issueIds?: readonly string[];
    dryRunOverride?: boolean;
  }): Promise<{ snapshot: FactoryDeliveryLoopSnapshot; tick: FactoryDeliveryLoopTickResult }>;
  start(): void;
  stop(): void;
  runScheduledSweep(): Promise<number>;
}

/**
 * Config fields that resolveConfig fills from the repo `.pwragent/FACTORY.md`
 * policy (or the profile's `config.toml` policy) whenever the stored
 * Delivery loop config leaves them unset.
 */
const POLICY_DERIVED_DELIVERY_LOOP_KEYS = [
  "linearTeamKey",
  "linearProjectId",
  "atlassianSite",
  "atlassianProjectKey",
  "atlassianJql",
  "enabledTrackers",
  "redMainEnabled",
  "specNeededThreshold",
  "worktreePoolSize",
  "placement",
] as const;

type PolicyDerivedDeliveryLoopKey = (typeof POLICY_DERIVED_DELIVERY_LOOP_KEYS)[number];

/**
 * Returns the config to store after a command. The effective config carries
 * policy defaults merged in on read; storing that merged view would turn
 * today's repo defaults into a profile override after any unrelated change,
 * such as the WIP cap or enrollment, and later `.pwragent/FACTORY.md` edits
 * would silently stop applying. A policy-derived field is stored only when
 * the profile already stored it or the command set it explicitly.
 */
function toStoredDeliveryLoopConfig(
  next: FactoryDeliveryLoopConfig,
  stored: FactoryDeliveryLoopConfig | undefined,
  explicit: ReadonlySet<PolicyDerivedDeliveryLoopKey>,
  cleared: ReadonlySet<PolicyDerivedDeliveryLoopKey> = new Set(),
  explicitStageWip = false,
): FactoryDeliveryLoopConfig {
  const persistedCaps: FactoryDeliveryLoopCaps = {
    ...next.caps,
    perTick: { ...next.caps.perTick },
  };
  if (!explicitStageWip) {
    if (stored?.caps.stageWip !== undefined) {
      persistedCaps.stageWip = { ...stored.caps.stageWip };
    } else {
      delete persistedCaps.stageWip;
    }
  }
  const persisted: FactoryDeliveryLoopConfig = {
    ...next,
    caps: persistedCaps,
    // Never freeze repo `.pwragent/FACTORY.md` intake.label into stored config
    // on unrelated commands (enroll, WIP cap, mode, etc.); preserve whatever
    // releaseLabel was previously stored (or the built-in default "factory").
    releaseLabel: stored?.releaseLabel ?? defaultFactoryDeliveryLoopConfig(next.projectKey, { now: 0 }).releaseLabel,
  };
  for (const key of POLICY_DERIVED_DELIVERY_LOOP_KEYS) {
    if (!cleared.has(key) && (explicit.has(key) || stored?.[key] !== undefined)) continue;
    delete persisted[key];
  }
  return persisted;
}

function resolveDeliveryLoopConfigSources(
  stored: FactoryDeliveryLoopConfig | undefined,
  policy: FactoryPolicy | undefined,
): FactoryDeliveryLoopConfigSources {
  // Where each setting comes from once the stored profile choice is cleared.
  const trackersFallback = policy?.intake.trackers !== undefined
    ? (policy.intake.trackersSource ?? "repo")
    : "default";
  const redMainFallback = policy?.intake.redMainSource ?? "default";
  const trackersStored = stored?.enabledTrackers !== undefined;
  const redMainStored = stored?.redMainEnabled !== undefined;
  const hasScopeOverride = stored?.linearProjectId !== undefined || stored?.linearTeamKey !== undefined;
  const hasPolicyScope = policy?.intake.linearTeam !== undefined || policy?.intake.linearProject !== undefined;
  const hasAtlassianOverride = stored?.atlassianSite !== undefined
    || stored?.atlassianProjectKey !== undefined
    || stored?.atlassianJql !== undefined;
  const hasPolicyAtlassian = policy?.intake.atlassianSite !== undefined
    || policy?.intake.atlassianProject !== undefined
    || policy?.intake.atlassianJql !== undefined;
  const overridesRepo = {
    trackers: trackersStored && trackersFallback === "repo",
    redMain: redMainStored && redMainFallback === "repo",
  };
  return {
    worktreePoolSize: stored?.worktreePoolSize !== undefined ? "profile" : policy?.worktreePoolSizeSource,
    trackers: trackersStored ? "profile" : trackersFallback,
    redMain: redMainStored ? "profile" : redMainFallback,
    ...(hasScopeOverride || hasPolicyScope ? {
      linearScope: hasScopeOverride || policy?.intake.linearScopeFromProfile ? "profile" : "repo",
      ...(hasScopeOverride && hasPolicyScope ? { linearScopeOverridesPolicy: true } : {}),
    } : {}),
    ...(hasAtlassianOverride || hasPolicyAtlassian ? {
      atlassianScope: hasAtlassianOverride ? "profile" : "repo",
      ...(hasAtlassianOverride && hasPolicyAtlassian ? { atlassianScopeOverridesPolicy: true } : {}),
    } : {}),
    ...(overridesRepo.trackers || overridesRepo.redMain ? { overridesRepo } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Factory delivery loop request.");
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, field: string, maxLen = 512): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value.trim();
}

function optionalText(value: unknown, maxLen = 256): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined;
}

function parseCapInt(value: unknown, field: string, min = 1, max = 200): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Cap '${field}' must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseMode(value: unknown): FactoryDeliveryLoopMode {
  if (value === "dry_run" || value === "live") return value;
  throw new Error("Delivery loop mode must be 'dry_run' or 'live'.");
}

function parseEnabledTrackers(raw: unknown, field = "enabledTrackers"): FactoryTrackerKind[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Factory delivery loop '${field}' must be an array.`);
  }
  const parsed: FactoryTrackerKind[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry !== "string" || !VALID_TRACKER_KINDS.has(entry)) {
      throw new Error(`Invalid Factory delivery loop ${field}[${i}].`);
    }
    parsed.push(entry as FactoryTrackerKind);
  }
  return normalizeEnabledTrackers(parsed) ?? [];
}

function parseRedMainMetadata(raw: unknown, prefix: string): FactoryDeliveryLoopRedMainMetadata {
  const rec = asRecord(raw);
  return {
    repository: requireText(rec.repository, `${prefix}.redMain.repository`, 256),
    workflowName: requireText(rec.workflowName, `${prefix}.redMain.workflowName`, 256),
    runId: requireText(rec.runId, `${prefix}.redMain.runId`, 128),
    ...(rec.branch !== undefined ? { branch: requireText(rec.branch, `${prefix}.redMain.branch`, 256) } : {}),
    ...(rec.headSha !== undefined ? { headSha: requireText(rec.headSha, `${prefix}.redMain.headSha`, 128) } : {}),
    ...(rec.url !== undefined ? { url: requireText(rec.url, `${prefix}.redMain.url`, 1024) } : {}),
  };
}

function parseCapsPatch(raw: unknown): Partial<Omit<FactoryDeliveryLoopCaps, "perTick" | "stageWip">> & {
  perTick?: Partial<FactoryDeliveryLoopPerTickCaps>;
  stageWip?: Partial<FactoryDeliveryLoopStageWipCaps>;
} {
  const input = asRecord(raw);
  const patch: Partial<Omit<FactoryDeliveryLoopCaps, "perTick" | "stageWip">> & {
    perTick?: Partial<FactoryDeliveryLoopPerTickCaps>;
    stageWip?: Partial<FactoryDeliveryLoopStageWipCaps>;
  } = {};

  for (const key of [
    "implement",
    "ciFix",
    "reviewFix",
    "mergeQueueFix",
    "noCiTicks",
    "totalAttempts",
    "reviewerBootRetries",
    "infraFailures",
  ] as const) {
    if (input[key] !== undefined) {
      patch[key] = parseCapInt(input[key], key);
    }
  }

  if (input.perTick !== undefined) {
    const rawPerTick = asRecord(input.perTick);
    const perTickPatch: Partial<FactoryDeliveryLoopPerTickCaps> = {};
    for (const key of ["implement", "fix", "reviewer", "preflight", "notifications"] as const) {
      if (rawPerTick[key] !== undefined) {
        perTickPatch[key] = parseCapInt(rawPerTick[key], `perTick.${key}`, 1, 50);
      }
    }
    patch.perTick = perTickPatch;
  }

  if (input.stageWip !== undefined) {
    const rawStage = asRecord(input.stageWip);
    const stagePatch: Partial<FactoryDeliveryLoopStageWipCaps> = {};
    for (const key of ["implement", "fix", "review", "preflight"] as const) {
      if (rawStage[key] !== undefined) {
        stagePatch[key] = parseCapInt(rawStage[key], `stageWip.${key}`, 0, MAX_FACTORY_STAGE_WIP_CAP);
      }
    }
    if (rawStage.reservedReviewSlots !== undefined) {
      stagePatch.reservedReviewSlots = parseCapInt(
        rawStage.reservedReviewSlots,
        "stageWip.reservedReviewSlots",
        0,
        MAX_FACTORY_STAGE_WIP_CAP,
      );
    }
    if (rawStage.maxTotalConcurrent !== undefined) {
      stagePatch.maxTotalConcurrent = parseCapInt(
        rawStage.maxTotalConcurrent,
        "stageWip.maxTotalConcurrent",
        1,
        MAX_FACTORY_STAGE_WIP_CAP * 4,
      );
    }
    patch.stageWip = stagePatch;
  }

  return patch;
}

function parsePlacementPolicy(raw: unknown, field = "placement"): FactoryPlacementPolicy {
  const input = asRecord(raw);
  const policy: FactoryPlacementPolicy = {};
  if (input.executionTarget !== undefined) {
    if (!isFactoryExecutionTarget(input.executionTarget)) {
      throw new Error(`Invalid Factory delivery loop ${field}.executionTarget.`);
    }
    policy.executionTarget = input.executionTarget;
  }
  if (input.pinnedInstanceId !== undefined) {
    policy.pinnedInstanceId = requireText(input.pinnedInstanceId, `${field}.pinnedInstanceId`, 256);
  }
  if (input.pinnedHostLabel !== undefined) {
    policy.pinnedHostLabel = requireText(input.pinnedHostLabel, `${field}.pinnedHostLabel`, 256);
  }
  if (input.requireOutpostForExternalPrs !== undefined) {
    if (typeof input.requireOutpostForExternalPrs !== "boolean") {
      throw new Error(`Invalid Factory delivery loop ${field}.requireOutpostForExternalPrs.`);
    }
    policy.requireOutpostForExternalPrs = input.requireOutpostForExternalPrs;
  }
  return policy;
}

function parseOverrideFlag(raw: unknown, field: string): boolean {
  if (typeof raw !== "boolean") throw new Error(`Invalid Factory delivery loop ${field}.`);
  return raw;
}

function parseItemPlacementOverride(raw: unknown, field = "override"): FactoryItemPlacementOverride {
  const input = asRecord(raw);
  if (!isFactoryExecutionTarget(input.executionTarget)) {
    throw new Error(`Invalid Factory delivery loop ${field}.executionTarget.`);
  }
  return {
    executionTarget: input.executionTarget,
    ...(input.pinnedInstanceId !== undefined
      ? { pinnedInstanceId: requireText(input.pinnedInstanceId, `${field}.pinnedInstanceId`, 256) }
      : {}),
    ...(input.pinnedHostLabel !== undefined
      ? { pinnedHostLabel: requireText(input.pinnedHostLabel, `${field}.pinnedHostLabel`, 256) }
      : {}),
    ...(input.takeoverFromInstanceId !== undefined
      ? { takeoverFromInstanceId: requireText(input.takeoverFromInstanceId, `${field}.takeoverFromInstanceId`, 256) }
      : {}),
    ...(input.ignoreSoftAvailability !== undefined
      ? { ignoreSoftAvailability: parseOverrideFlag(input.ignoreSoftAvailability, `${field}.ignoreSoftAvailability`) }
      : {}),
    ...(input.updatedAt !== undefined ? { updatedAt: parseFiniteNumber(input.updatedAt, `${field}.updatedAt`) } : {}),
  };
}

function parseExecutionLease(raw: unknown, field: string): FactoryExecutionLease {
  const input = asRecord(raw);
  if (typeof input.role !== "string" || !VALID_TASK_ROLES.has(input.role)) {
    throw new Error(`Invalid Factory delivery loop ${field}.role.`);
  }
  if (typeof input.category !== "string" || !VALID_TASK_CATEGORIES.has(input.category)) {
    throw new Error(`Invalid Factory delivery loop ${field}.category.`);
  }
  const generation = parseNonNegInt(input.generation, `${field}.generation`);
  if (generation < 1) {
    throw new Error(`Invalid Factory delivery loop ${field}.generation.`);
  }
  return {
    generation,
    hostInstanceId: requireText(input.hostInstanceId, `${field}.hostInstanceId`, 256),
    ...(input.hostLabel !== undefined ? { hostLabel: requireText(input.hostLabel, `${field}.hostLabel`, 256) } : {}),
    ...(input.machineId !== undefined ? { machineId: requireText(input.machineId, `${field}.machineId`, 256) } : {}),
    ...(input.ownerProjectKey !== undefined
      ? { ownerProjectKey: requireText(input.ownerProjectKey, `${field}.ownerProjectKey`, 1024) }
      : {}),
    ...(typeof input.isContainedOutpost === "boolean" ? { isContainedOutpost: input.isContainedOutpost } : {}),
    threadRef: requireText(input.threadRef, `${field}.threadRef`, 1024),
    ...(input.worktreePath !== undefined
      ? { worktreePath: requireText(input.worktreePath, `${field}.worktreePath`, 1024) }
      : {}),
    role: input.role as FactoryDeliveryLoopTaskRole,
    category: input.category as FactoryDeliveryLoopAttemptCategory | "preflight",
    refineryEpoch: parseNonNegInt(input.refineryEpoch, `${field}.refineryEpoch`),
    acquiredAt: parseFiniteNumber(input.acquiredAt, `${field}.acquiredAt`),
    lastHeartbeatAt: parseFiniteNumber(input.lastHeartbeatAt, `${field}.lastHeartbeatAt`),
    leaseExpiresAt: parseFiniteNumber(input.leaseExpiresAt, `${field}.leaseExpiresAt`),
    ...(input.cpuCheckoutRequestId !== undefined
      ? { cpuCheckoutRequestId: requireText(input.cpuCheckoutRequestId, `${field}.cpuCheckoutRequestId`, 256) }
      : {}),
  };
}

function parseFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value;
}

function parseNonNegInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value;
}

function parseState(value: unknown, field: string): FactoryDeliveryLoopState {
  if (typeof value !== "string" || !VALID_STATES.has(value)) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value as FactoryDeliveryLoopState;
}

function parseAttempts(raw: unknown, prefix: string): FactoryDeliveryLoopIssueAttempts {
  const input = asRecord(raw);
  const refundedRaw = asRecord(input.refundedBy);
  const refundedBy: Partial<Record<FactoryDeliveryLoopAttemptCategory, number>> = {};
  for (const [key, val] of Object.entries(refundedRaw)) {
    if (!VALID_TASK_CATEGORIES.has(key) || key === "preflight") {
      throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.refundedBy key.`);
    }
    refundedBy[key as FactoryDeliveryLoopAttemptCategory] = parseNonNegInt(
      val,
      `${prefix}.attempts.refundedBy.${key}`,
    );
  }
  if (!Array.isArray(input.failureLog)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.failureLog.`);
  }
  const failureLog = input.failureLog.map((entry, idx) => {
    const rec = asRecord(entry);
    if (typeof rec.category !== "string" || !VALID_TASK_CATEGORIES.has(rec.category) || rec.category === "preflight") {
      throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.failureLog[${idx}].category.`);
    }
    if (rec.classification !== "infra" && rec.classification !== "functional") {
      throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.failureLog[${idx}].classification.`);
    }
    const classification: "infra" | "functional" = rec.classification;
    return {
      at: parseFiniteNumber(rec.at, `${prefix}.attempts.failureLog[${idx}].at`),
      ...(rec.taskId !== undefined ? { taskId: requireText(rec.taskId, `${prefix}.attempts.failureLog[${idx}].taskId`, 256) } : {}),
      category: rec.category as FactoryDeliveryLoopAttemptCategory,
      classification,
      reason: requireText(rec.reason, `${prefix}.attempts.failureLog[${idx}].reason`, 1024),
      ...(rec.refundedCategory !== undefined
        ? {
          refundedCategory: (
            typeof rec.refundedCategory === "string"
            && VALID_TASK_CATEGORIES.has(rec.refundedCategory)
            && rec.refundedCategory !== "preflight"
          )
            ? rec.refundedCategory as FactoryDeliveryLoopAttemptCategory
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.failureLog[${idx}].refundedCategory.`);
            })(),
        }
        : {}),
      ...(rec.durationMs !== undefined ? { durationMs: parseFiniteNumber(rec.durationMs, `${prefix}.attempts.failureLog[${idx}].durationMs`) } : {}),
    };
  });
  return {
    implement: parseNonNegInt(input.implement, `${prefix}.attempts.implement`),
    ciFix: parseNonNegInt(input.ciFix, `${prefix}.attempts.ciFix`),
    reviewFix: parseNonNegInt(input.reviewFix, `${prefix}.attempts.reviewFix`),
    mergeQueueFix: parseNonNegInt(input.mergeQueueFix, `${prefix}.attempts.mergeQueueFix`),
    noCiTicks: parseNonNegInt(input.noCiTicks, `${prefix}.attempts.noCiTicks`),
    reviewerBootRetries: parseNonNegInt(input.reviewerBootRetries, `${prefix}.attempts.reviewerBootRetries`),
    total: parseNonNegInt(input.total, `${prefix}.attempts.total`),
    infra: parseNonNegInt(input.infra, `${prefix}.attempts.infra`),
    refundedTotal: parseNonNegInt(input.refundedTotal, `${prefix}.attempts.refundedTotal`),
    refundedBy,
    failureLog,
    ...(input.lastClassifiedTaskId !== undefined
      ? { lastClassifiedTaskId: requireText(input.lastClassifiedTaskId, `${prefix}.attempts.lastClassifiedTaskId`, 256) }
      : {}),
    resetCount: parseNonNegInt(input.resetCount, `${prefix}.attempts.resetCount`),
  };
}

function parseLiveTask(raw: unknown, field: string): FactoryDeliveryLoopLiveTask {
  const input = asRecord(raw);
  if (typeof input.role !== "string" || !VALID_TASK_ROLES.has(input.role)) {
    throw new Error(`Invalid Factory delivery loop ${field}.role.`);
  }
  if (typeof input.category !== "string" || !VALID_TASK_CATEGORIES.has(input.category)) {
    throw new Error(`Invalid Factory delivery loop ${field}.category.`);
  }
  if (typeof input.status !== "string" || !VALID_TASK_STATUSES.has(input.status)) {
    throw new Error(`Invalid Factory delivery loop ${field}.status.`);
  }
  return {
    taskId: requireText(input.taskId, `${field}.taskId`, 256),
    ...(input.runId !== undefined ? { runId: requireText(input.runId, `${field}.runId`, 512) } : {}),
    role: input.role as FactoryDeliveryLoopTaskRole,
    category: input.category as FactoryDeliveryLoopAttemptCategory | "preflight",
    startedAt: parseFiniteNumber(input.startedAt, `${field}.startedAt`),
    lastUpdatedAt: parseFiniteNumber(input.lastUpdatedAt, `${field}.lastUpdatedAt`),
    status: input.status as FactoryDeliveryLoopLiveTask["status"],
    ...(input.hostLabel !== undefined ? { hostLabel: requireText(input.hostLabel, `${field}.hostLabel`, 256) } : {}),
    ...(input.hostInstanceId !== undefined
      ? { hostInstanceId: requireText(input.hostInstanceId, `${field}.hostInstanceId`, 256) }
      : {}),
    ...(input.machineId !== undefined ? { machineId: requireText(input.machineId, `${field}.machineId`, 256) } : {}),
    ...(input.ownerProjectKey !== undefined
      ? { ownerProjectKey: requireText(input.ownerProjectKey, `${field}.ownerProjectKey`, 1024) }
      : {}),
    ...(typeof input.isContainedOutpost === "boolean" ? { isContainedOutpost: input.isContainedOutpost } : {}),
    ...(input.leaseGeneration !== undefined
      ? { leaseGeneration: parseNonNegInt(input.leaseGeneration, `${field}.leaseGeneration`) }
      : {}),
    ...(input.leaseExpiresAt !== undefined
      ? { leaseExpiresAt: parseFiniteNumber(input.leaseExpiresAt, `${field}.leaseExpiresAt`) }
      : {}),
    ...(input.targetHeadOid !== undefined ? { targetHeadOid: requireText(input.targetHeadOid, `${field}.targetHeadOid`, 128) } : {}),
    ...(input.failureReason !== undefined ? { failureReason: requireText(input.failureReason, `${field}.failureReason`, 2048) } : {}),
    ...(typeof input.madeProgress === "boolean" ? { madeProgress: input.madeProgress } : {}),
    ...(input.output !== undefined ? { output: input.output } : {}),
    ...(input.assistantMessageId !== undefined
      ? { assistantMessageId: requireText(input.assistantMessageId, `${field}.assistantMessageId`, 256) }
      : {}),
    ...(input.previousAssistantMessageId !== undefined
      ? { previousAssistantMessageId: requireText(input.previousAssistantMessageId, `${field}.previousAssistantMessageId`, 256) }
      : {}),
    ...(input.disposition !== undefined
      ? { disposition: parseRunDisposition(input.disposition, `${field}.disposition`) }
      : {}),
  };
}

function parseRunDisposition(raw: unknown, field: string): FactoryDeliveryLoopRunDisposition {
  const validated = validateDeliveryLoopRunDisposition(raw);
  if (!validated.ok) {
    throw new Error(`Invalid Factory delivery loop ${field}: ${validated.errors.join(" ")}`);
  }
  return validated.value;
}

function parseIntakeTriageRecord(raw: unknown, field: string): FactoryDeliveryLoopIntakeTriageRecord {
  const rec = asRecord(raw);
  if (typeof rec.outcome !== "string" || !VALID_TRIAGE_OUTCOMES.has(rec.outcome)) {
    throw new Error(`Invalid Factory delivery loop ${field}.outcome.`);
  }
  if (typeof rec.route !== "string" || !VALID_TRIAGE_ROUTES.has(rec.route)) {
    throw new Error(`Invalid Factory delivery loop ${field}.route.`);
  }
  if (typeof rec.kind !== "string" || !VALID_TRIAGE_KINDS.has(rec.kind)) {
    throw new Error(`Invalid Factory delivery loop ${field}.kind.`);
  }
  if (typeof rec.sensitive !== "string" || !VALID_TRIAGE_SENSITIVE.has(rec.sensitive)) {
    throw new Error(`Invalid Factory delivery loop ${field}.sensitive.`);
  }
  if (typeof rec.overriddenBySensitive !== "boolean") {
    throw new Error(`Invalid Factory delivery loop ${field}.overriddenBySensitive.`);
  }
  return {
    outcome: rec.outcome as FactoryDeliveryLoopIntakeTriageOutcome,
    route: rec.route as FactoryDeliveryLoopIntakeTriageRecord["route"],
    kind: rec.kind as FactoryDeliveryLoopIntakeTriageRecord["kind"],
    sensitive: rec.sensitive as FactoryDeliveryLoopIntakeTriageRecord["sensitive"],
    specNeeded: parseFiniteNumber(rec.specNeeded, `${field}.specNeeded`),
    ...(rec.answerOnly !== undefined ? { answerOnly: parseFiniteNumber(rec.answerOnly, `${field}.answerOnly`) } : {}),
    ...(rec.duplicateOf !== undefined ? { duplicateOf: requireText(rec.duplicateOf, `${field}.duplicateOf`, 256) } : {}),
    overriddenBySensitive: rec.overriddenBySensitive,
    ...(rec.labelApplied !== undefined ? { labelApplied: requireText(rec.labelApplied, `${field}.labelApplied`, 64) } : {}),
    reason: requireText(rec.reason, `${field}.reason`, 1024),
    triagedAt: parseFiniteNumber(rec.triagedAt, `${field}.triagedAt`),
    ...(rec.contentFingerprint !== undefined
      ? { contentFingerprint: requireText(rec.contentFingerprint, `${field}.contentFingerprint`, 64) }
      : {}),
  };
}

function parsePullRequest(raw: unknown, prefix: string): FactoryDeliveryLoopPullRequest {
  const input = asRecord(raw);
  const number = parseNonNegInt(input.number, `${prefix}.pr.number`);
  if (number < 1) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr.number.`);
  }
  if (typeof input.state !== "string" || !VALID_PR_STATES.has(input.state)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr.state.`);
  }
  if (typeof input.mergeableState !== "string" || !VALID_MERGEABLE_STATES.has(input.mergeableState)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr.mergeableState.`);
  }
  if (typeof input.autoMergeArmed !== "boolean") {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr.autoMergeArmed.`);
  }
  if (!Array.isArray(input.checks) || !Array.isArray(input.reviews) || !Array.isArray(input.reviewThreads)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr collections.`);
  }
  const checks: FactoryDeliveryLoopCheckRun[] = input.checks.map((check, idx) => {
    const rec = asRecord(check);
    if (typeof rec.status !== "string" || !VALID_CHECK_STATUSES.has(rec.status)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.checks[${idx}].status.`);
    }
    if (rec.conclusion !== undefined && (typeof rec.conclusion !== "string" || !VALID_CHECK_CONCLUSIONS.has(rec.conclusion))) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.checks[${idx}].conclusion.`);
    }
    return {
      name: requireText(rec.name, `${prefix}.pr.checks[${idx}].name`, 256),
      status: rec.status as FactoryDeliveryLoopCheckRun["status"],
      ...(rec.conclusion !== undefined ? { conclusion: rec.conclusion as FactoryDeliveryLoopCheckRun["conclusion"] } : {}),
      ...(typeof rec.isRequired === "boolean" ? { isRequired: rec.isRequired } : {}),
    };
  });
  const reviews = input.reviews.map((review, idx) => {
    const rec = asRecord(review);
    if (typeof rec.authorAssociation !== "string" || !VALID_AUTHOR_ASSOCIATIONS.has(rec.authorAssociation)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviews[${idx}].authorAssociation.`);
    }
    if (typeof rec.state !== "string" || !VALID_REVIEW_STATES.has(rec.state)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviews[${idx}].state.`);
    }
    if (typeof rec.body !== "string") {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviews[${idx}].body.`);
    }
    return {
      id: requireText(rec.id, `${prefix}.pr.reviews[${idx}].id`, 256),
      authorLogin: requireText(rec.authorLogin, `${prefix}.pr.reviews[${idx}].authorLogin`, 128),
      authorAssociation: rec.authorAssociation as FactoryGitHubAuthorAssociation,
      state: rec.state as FactoryDeliveryLoopPullRequest["reviews"][number]["state"],
      ...(rec.commitOid !== undefined ? { commitOid: requireText(rec.commitOid, `${prefix}.pr.reviews[${idx}].commitOid`, 128) } : {}),
      body: rec.body,
      submittedAt: parseFiniteNumber(rec.submittedAt, `${prefix}.pr.reviews[${idx}].submittedAt`),
      ...(typeof rec.isBot === "boolean" ? { isBot: rec.isBot } : {}),
    };
  });
  const reviewThreads = input.reviewThreads.map((thread, idx) => {
    const rec = asRecord(thread);
    if (typeof rec.isResolved !== "boolean" || !Array.isArray(rec.comments)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviewThreads[${idx}].`);
    }
    return {
      id: requireText(rec.id, `${prefix}.pr.reviewThreads[${idx}].id`, 256),
      isResolved: rec.isResolved,
      commentCount: parseNonNegInt(rec.commentCount, `${prefix}.pr.reviewThreads[${idx}].commentCount`),
      comments: rec.comments.map((comment, cIdx) => {
        const c = asRecord(comment);
        if (typeof c.authorAssociation !== "string" || !VALID_AUTHOR_ASSOCIATIONS.has(c.authorAssociation)) {
          throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].authorAssociation.`);
        }
        if (typeof c.body !== "string") {
          throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].body.`);
        }
        return {
          id: requireText(c.id, `${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].id`, 256),
          authorLogin: requireText(c.authorLogin, `${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].authorLogin`, 128),
          authorAssociation: c.authorAssociation as FactoryGitHubAuthorAssociation,
          ...(typeof c.isBot === "boolean" ? { isBot: c.isBot } : {}),
          body: c.body,
          createdAt: parseFiniteNumber(c.createdAt, `${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].createdAt`),
        };
      }),
    };
  });
  let externalTeamsPending: string[] | undefined;
  if (input.externalTeamsPending !== undefined) {
    if (!Array.isArray(input.externalTeamsPending)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.externalTeamsPending.`);
    }
    externalTeamsPending = input.externalTeamsPending.map((team, idx) =>
      requireText(team, `${prefix}.pr.externalTeamsPending[${idx}]`, 128));
  }
  return {
    number,
    url: requireText(input.url, `${prefix}.pr.url`, 1024),
    title: requireText(input.title, `${prefix}.pr.title`, 512),
    state: input.state as FactoryDeliveryLoopPullRequest["state"],
    headBranch: requireText(input.headBranch, `${prefix}.pr.headBranch`, 256),
    headOid: requireText(input.headOid, `${prefix}.pr.headOid`, 128),
    ...(input.headCommittedAt !== undefined ? { headCommittedAt: parseFiniteNumber(input.headCommittedAt, `${prefix}.pr.headCommittedAt`) } : {}),
    ...(input.authorLogin !== undefined ? { authorLogin: requireText(input.authorLogin, `${prefix}.pr.authorLogin`, 128) } : {}),
    ...(input.authorAssociation !== undefined
      ? {
        authorAssociation: (
          typeof input.authorAssociation === "string" && VALID_AUTHOR_ASSOCIATIONS.has(input.authorAssociation)
        )
          ? input.authorAssociation as FactoryGitHubAuthorAssociation
          : (() => {
            throw new Error(`Invalid Factory delivery loop ${prefix}.pr.authorAssociation.`);
          })(),
      }
      : {}),
    ...(typeof input.isCrossRepository === "boolean" ? { isCrossRepository: input.isCrossRepository } : {}),
    mergeableState: input.mergeableState as FactoryDeliveryLoopPullRequest["mergeableState"],
    autoMergeArmed: input.autoMergeArmed,
    checks,
    reviews,
    reviewThreads,
    ...(externalTeamsPending ? { externalTeamsPending } : {}),
  };
}

function parseIssueInputList(raw: unknown): FactoryDeliveryLoopIssueInput[] {
  if (!Array.isArray(raw)) {
    throw new Error("Factory delivery loop evaluate_tick 'issues' must be an array.");
  }
  if (raw.length > MAX_TICK_ISSUES) {
    throw new Error(`Factory delivery loop evaluate_tick accepts at most ${MAX_TICK_ISSUES} issues.`);
  }
  return raw.map((item, idx) => {
    const prefix = `issues[${idx}]`;
    const input = asRecord(item);
    if (!Array.isArray(input.labels)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.labels.`);
    }
    const labels = input.labels.map((label, lIdx) => {
      if (typeof label !== "string" || label.length > 128) {
        throw new Error(`Invalid Factory delivery loop ${prefix}.labels[${lIdx}].`);
      }
      return label;
    });
    if (!Array.isArray(input.blockedBy)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.blockedBy.`);
    }
    const blockedBy: FactoryDeliveryLoopBlockingIssueRef[] = input.blockedBy.map((ref, bIdx) => {
      const rec = asRecord(ref);
      return {
        id: requireText(rec.id, `${prefix}.blockedBy[${bIdx}].id`, 256),
        key: requireText(rec.key, `${prefix}.blockedBy[${bIdx}].key`, 64),
        state: parseState(rec.state, `${prefix}.blockedBy[${bIdx}].state`),
      };
    });
    if (typeof input.preflightStatus !== "string" || !VALID_PREFLIGHT_STATUSES.has(input.preflightStatus)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.preflightStatus.`);
    }
    if (
      input.agentReviewVerdict !== undefined
      && input.agentReviewVerdict !== "approve"
      && input.agentReviewVerdict !== "request_changes"
    ) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.agentReviewVerdict.`);
    }
    let autoMergeDisarmed: FactoryDeliveryLoopIssueInput["autoMergeDisarmed"];
    if (input.autoMergeDisarmed !== undefined) {
      const rec = asRecord(input.autoMergeDisarmed);
      autoMergeDisarmed = {
        prNumber: parseNonNegInt(rec.prNumber, `${prefix}.autoMergeDisarmed.prNumber`),
        ...(rec.previousHeadOid !== undefined
          ? { previousHeadOid: requireText(rec.previousHeadOid, `${prefix}.autoMergeDisarmed.previousHeadOid`, 128) }
          : {}),
        currentHeadOid: requireText(rec.currentHeadOid, `${prefix}.autoMergeDisarmed.currentHeadOid`, 128),
        reason: requireText(rec.reason, `${prefix}.autoMergeDisarmed.reason`, 1024),
        disarmedAt: parseFiniteNumber(rec.disarmedAt, `${prefix}.autoMergeDisarmed.disarmedAt`),
      };
    }
    let untrustedComments: FactoryDeliveryLoopIssueInput["untrustedComments"];
    if (input.untrustedComments !== undefined) {
      if (!Array.isArray(input.untrustedComments)) {
        throw new Error(`Invalid Factory delivery loop ${prefix}.untrustedComments.`);
      }
      untrustedComments = input.untrustedComments.map((comment, cIdx) => {
        const rec = asRecord(comment);
        if (rec.source !== "review" && rec.source !== "review_thread" && rec.source !== "issue_comment") {
          throw new Error(`Invalid Factory delivery loop ${prefix}.untrustedComments[${cIdx}].source.`);
        }
        if (typeof rec.quotedBody !== "string" || typeof rec.fencedData !== "string") {
          throw new Error(`Invalid Factory delivery loop ${prefix}.untrustedComments[${cIdx}].`);
        }
        return {
          authorLogin: requireText(rec.authorLogin, `${prefix}.untrustedComments[${cIdx}].authorLogin`, 128),
          ...(rec.prNumber !== undefined ? { prNumber: parseNonNegInt(rec.prNumber, `${prefix}.untrustedComments[${cIdx}].prNumber`) } : {}),
          source: rec.source,
          createdAt: parseFiniteNumber(rec.createdAt, `${prefix}.untrustedComments[${cIdx}].createdAt`),
          quotedBody: rec.quotedBody,
          fencedData: rec.fencedData,
        };
      });
    }
    return {
      id: requireText(input.id, `${prefix}.id`, 256),
      key: requireText(input.key, `${prefix}.key`, 64),
      title: requireText(input.title, `${prefix}.title`, 512),
      ...(input.description !== undefined
        ? {
          description: typeof input.description === "string" && input.description.length <= 16_384
            ? input.description
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.description.`);
            })(),
        }
        : {}),
      ...(input.source !== undefined
        ? {
          source: typeof input.source === "string" && VALID_SOURCES.has(input.source)
            ? input.source as FactoryDeliveryLoopIssueSource
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.source.`);
            })(),
        }
        : {}),
      ...(input.sourceTodoId !== undefined
        ? { sourceTodoId: requireText(input.sourceTodoId, `${prefix}.sourceTodoId`, 256) }
        : {}),
      ...(input.sourceThreadUrl !== undefined
        ? { sourceThreadUrl: requireText(input.sourceThreadUrl, `${prefix}.sourceThreadUrl`, 1024) }
        : {}),
      ...(input.externalUrl !== undefined
        ? { externalUrl: requireText(input.externalUrl, `${prefix}.externalUrl`, 1024) }
        : {}),
      ...(input.kind !== undefined
        ? {
          kind: input.kind === "issue" || input.kind === "todo" || input.kind === "brief" || input.kind === "red_main"
            ? input.kind
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.kind.`);
            })(),
        }
        : {}),
      ...(input.redMain !== undefined
        ? { redMain: parseRedMainMetadata(input.redMain, prefix) }
        : {}),
      state: parseState(input.state, `${prefix}.state`),
      ...(input.jiraStatusName !== undefined
        ? { jiraStatusName: requireText(input.jiraStatusName, `${prefix}.jiraStatusName`, 256) }
        : {}),
      labels,
      ...(input.branchName !== undefined ? { branchName: requireText(input.branchName, `${prefix}.branchName`, 256) } : {}),
      ...(input.releasedAt !== undefined ? { releasedAt: parseFiniteNumber(input.releasedAt, `${prefix}.releasedAt`) } : {}),
      updatedAt: parseFiniteNumber(input.updatedAt, `${prefix}.updatedAt`),
      blockedBy,
      preflightStatus: input.preflightStatus as FactoryDeliveryLoopPreflightStatus,
      ...(input.pr !== undefined ? { pr: parsePullRequest(input.pr, prefix) } : {}),
      ...(input.owningThreadId !== undefined
        ? { owningThreadId: requireText(input.owningThreadId, `${prefix}.owningThreadId`, 1024) }
        : {}),
      ...(input.owningWorktreePath !== undefined
        ? { owningWorktreePath: requireText(input.owningWorktreePath, `${prefix}.owningWorktreePath`, 1024) }
        : {}),
      ...(input.worktreeCleanedUpAt !== undefined
        ? { worktreeCleanedUpAt: parseFiniteNumber(input.worktreeCleanedUpAt, `${prefix}.worktreeCleanedUpAt`) }
        : {}),
      ...(input.liveTask !== undefined ? { liveTask: parseLiveTask(input.liveTask, `${prefix}.liveTask`) } : {}),
      ...(input.lastCompletedTask !== undefined
        ? { lastCompletedTask: parseLiveTask(input.lastCompletedTask, `${prefix}.lastCompletedTask`) }
        : {}),
      ...(input.agentReviewedHeadOid !== undefined
        ? { agentReviewedHeadOid: requireText(input.agentReviewedHeadOid, `${prefix}.agentReviewedHeadOid`, 128) }
        : {}),
      ...(input.agentReviewVerdict !== undefined ? { agentReviewVerdict: input.agentReviewVerdict } : {}),
      ...(autoMergeDisarmed ? { autoMergeDisarmed } : {}),
      attempts: parseAttempts(input.attempts, prefix),
      ...(input.previousStateBeforeEscalation !== undefined
        ? { previousStateBeforeEscalation: parseState(input.previousStateBeforeEscalation, `${prefix}.previousStateBeforeEscalation`) }
        : {}),
      ...(untrustedComments ? { untrustedComments } : {}),
      ...(typeof input.dagBlocked === "boolean" ? { dagBlocked: input.dagBlocked } : {}),
      ...(input.dagBlockedReason !== undefined
        ? { dagBlockedReason: requireText(input.dagBlockedReason, `${prefix}.dagBlockedReason`, 512) }
        : {}),
      ...(Array.isArray(input.dagBlockerKeys)
        ? {
          dagBlockerKeys: input.dagBlockerKeys.map((key, kIdx) =>
            requireText(key, `${prefix}.dagBlockerKeys[${kIdx}]`, 128)),
        }
        : {}),
      ...(input.parentId !== undefined ? { parentId: requireText(input.parentId, `${prefix}.parentId`, 256) } : {}),
      ...(input.parentKey !== undefined ? { parentKey: requireText(input.parentKey, `${prefix}.parentKey`, 128) } : {}),
      ...(input.claimedBy !== undefined ? { claimedBy: requireText(input.claimedBy, `${prefix}.claimedBy`, 256) } : {}),
      ...(input.lastDisposition !== undefined
        ? { lastDisposition: parseRunDisposition(input.lastDisposition, `${prefix}.lastDisposition`) }
        : {}),
      ...(input.intakeTriage !== undefined
        ? { intakeTriage: parseIntakeTriageRecord(input.intakeTriage, `${prefix}.intakeTriage`) }
        : {}),
      ...(input.operatorReplyAt !== undefined
        ? { operatorReplyAt: parseFiniteNumber(input.operatorReplyAt, `${prefix}.operatorReplyAt`) }
        : {}),
      ...(input.operatorReplyText !== undefined
        ? { operatorReplyText: requireText(input.operatorReplyText, `${prefix}.operatorReplyText`, 2048) }
        : {}),
      ...(input.authorLogin !== undefined
        ? { authorLogin: requireText(input.authorLogin, `${prefix}.authorLogin`, 128) }
        : {}),
      ...(input.authorAssociation !== undefined
        ? {
          authorAssociation: (
            typeof input.authorAssociation === "string" && VALID_AUTHOR_ASSOCIATIONS.has(input.authorAssociation)
          )
            ? input.authorAssociation as FactoryGitHubAuthorAssociation
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.authorAssociation.`);
            })(),
        }
        : {}),
      ...(typeof input.isExternalContributor === "boolean"
        ? { isExternalContributor: input.isExternalContributor }
        : {}),
      ...(input.placementOverride !== undefined
        ? { placementOverride: parseItemPlacementOverride(input.placementOverride, `${prefix}.placementOverride`) }
        : {}),
      ...(input.executionLease !== undefined
        ? { executionLease: parseExecutionLease(input.executionLease, `${prefix}.executionLease`) }
        : {}),
      ...(input.leaseGeneration !== undefined
        ? { leaseGeneration: parseNonNegInt(input.leaseGeneration, `${prefix}.leaseGeneration`) }
        : {}),
      ...(input.lastDispatchKey !== undefined
        ? { lastDispatchKey: requireText(input.lastDispatchKey, `${prefix}.lastDispatchKey`, 128) }
        : {}),
      ...(input.placementBlockedReason !== undefined
        ? {
          placementBlockedReason: isFactoryPlacementBlockReason(input.placementBlockedReason)
            ? input.placementBlockedReason
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.placementBlockedReason.`);
            })(),
        }
        : {}),
      ...(input.placementBlockedDetail !== undefined
        ? { placementBlockedDetail: requireText(input.placementBlockedDetail, `${prefix}.placementBlockedDetail`, 1024) }
        : {}),
    };
  });
}

function parseBlockingRefs(raw: unknown, prefix: string): FactoryDeliveryLoopBlockingIssueRef[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.`);
  }
  return raw.map((ref, idx) => {
    const rec = asRecord(ref);
    return {
      id: requireText(rec.id, `${prefix}[${idx}].id`, 256),
      key: requireText(rec.key, `${prefix}[${idx}].key`, 64),
      state: parseState(rec.state, `${prefix}[${idx}].state`),
    };
  });
}

function parseLocalItemInput(raw: unknown): FactoryDeliveryLoopLocalItemInput {
  const input = asRecord(raw);
  const id = requireText(input.id, "item.id", 256);
  const title = requireText(input.title, "item.title", 512);
  let source: "local_todo" | "local_brief" | undefined;
  if (input.source !== undefined) {
    if (input.source !== "local_todo" && input.source !== "local_brief") {
      throw new Error("Invalid Factory delivery loop item.source.");
    }
    source = input.source;
  }
  let labels: string[] | undefined;
  if (input.labels !== undefined) {
    if (!Array.isArray(input.labels)) {
      throw new Error("Invalid Factory delivery loop item.labels.");
    }
    labels = input.labels.map((label, idx) => {
      if (typeof label !== "string" || label.length > 128) {
        throw new Error(`Invalid Factory delivery loop item.labels[${idx}].`);
      }
      return label;
    });
  }
  let preflightStatus: FactoryDeliveryLoopPreflightStatus | undefined;
  if (input.preflightStatus !== undefined) {
    if (typeof input.preflightStatus !== "string" || !VALID_PREFLIGHT_STATUSES.has(input.preflightStatus)) {
      throw new Error("Invalid Factory delivery loop item.preflightStatus.");
    }
    preflightStatus = input.preflightStatus as FactoryDeliveryLoopPreflightStatus;
  }
  return {
    id,
    ...(input.key !== undefined ? { key: requireText(input.key, "item.key", 64) } : {}),
    title,
    ...(input.description !== undefined
      ? {
        description: typeof input.description === "string" && input.description.length <= 16_384
          ? input.description
          : (() => {
            throw new Error("Invalid Factory delivery loop item.description.");
          })(),
      }
      : {}),
    ...(source ? { source } : {}),
    ...(input.sourceTodoId !== undefined ? { sourceTodoId: requireText(input.sourceTodoId, "item.sourceTodoId", 256) } : {}),
    ...(input.sourceThreadUrl !== undefined ? { sourceThreadUrl: requireText(input.sourceThreadUrl, "item.sourceThreadUrl", 1024) } : {}),
    ...(input.state !== undefined ? { state: parseState(input.state, "item.state") } : {}),
    ...(labels ? { labels } : {}),
    ...(input.branchName !== undefined ? { branchName: requireText(input.branchName, "item.branchName", 256) } : {}),
    ...(input.blockedBy !== undefined ? { blockedBy: parseBlockingRefs(input.blockedBy, "item.blockedBy") } : {}),
    ...(preflightStatus ? { preflightStatus } : {}),
    ...(input.placementOverride !== undefined
      ? { placementOverride: parseItemPlacementOverride(input.placementOverride, "item.placementOverride") }
      : {}),
    ...(typeof input.isExternalContributor === "boolean"
      ? { isExternalContributor: input.isExternalContributor }
      : {}),
  };
}

function parseCommand(rawRequest: unknown): FactoryDeliveryLoopCommand {
  const input = asRecord(rawRequest);
  const action = requireText(input.action, "action", 64);
  const projectKey = requireText(input.projectKey, "projectKey", 512);

  switch (action) {
    case "adopt_thread": {
      if (!Array.isArray(input.issueKeys) || input.issueKeys.length === 0 || input.issueKeys.length > 100) {
        throw new Error("Select between 1 and 100 issues to adopt.");
      }
      return {
        action: "adopt_thread",
        projectKey,
        threadRef: requireText(input.threadRef, "threadRef", 2048),
        issueKeys: [...new Set(input.issueKeys.map((key) => requireText(key, "issueKey", 128).toUpperCase()))],
      };
    }
    case "snapshot":
      return {
        action: "snapshot",
        projectKey,
        linearTeamKey: optionalText(input.linearTeamKey, 64),
        ...(typeof input.refresh === "boolean" ? { refresh: input.refresh } : {}),
        ...(input.inspectWorktreePool === true ? { inspectWorktreePool: true } : {}),
        ...(input.cached === true ? { cached: true } : {}),
      };
    case "set_worktree_pool_size":
      if (!isFactoryWorktreePoolSize(input.worktreePoolSize)) throw new Error("Factory worktree pool size must be an integer between 0 and 8.");
      return { action, projectKey, worktreePoolSize: input.worktreePoolSize };
    case "purge_worktree_pool":
      return { action, projectKey };
    case "enroll":
      return {
        action: "enroll",
        projectKey,
        linearTeamKey: optionalText(input.linearTeamKey, 64),
        linearProjectId: optionalText(input.linearProjectId, 128),
        ...(input.enabledTrackers !== undefined
          ? { enabledTrackers: parseEnabledTrackers(input.enabledTrackers) }
          : {}),
      };
    case "set_trackers":
      return {
        action: "set_trackers",
        projectKey,
        ...(input.completeWorkflowSetup === true ? { completeWorkflowSetup: true } : {}),
        ...(input.enabledTrackers === null
          ? { enabledTrackers: null }
          : input.enabledTrackers !== undefined
            ? { enabledTrackers: parseEnabledTrackers(input.enabledTrackers) }
            : {}),
        ...(input.redMainEnabled === null || typeof input.redMainEnabled === "boolean"
          ? { redMainEnabled: input.redMainEnabled }
          : {}),
      };
    case "set_linear_team": {
      const linearTeamKey = optionalText(input.linearTeamKey, 64);
      if (!linearTeamKey) {
        throw new Error("set_linear_team requires a 'linearTeamKey' field.");
      }
      return { action: "set_linear_team", projectKey, linearTeamKey };
    }
    case "set_linear_scope": {
      if (input.usePolicyDefaults === true) {
        if (input.linearTeamKey !== undefined || input.linearProjectId !== undefined) {
          throw new Error("Reset Linear scope without supplying a team or project.");
        }
        return { action, projectKey, usePolicyDefaults: true };
      }
      const linearTeamKey = input.linearTeamKey == null
        ? input.linearTeamKey
        : requireText(input.linearTeamKey, "linearTeamKey", 64);
      const linearProjectId = input.linearProjectId == null
        ? input.linearProjectId
        : requireText(input.linearProjectId, "linearProjectId", 128);
      if (linearTeamKey === undefined && linearProjectId === undefined) {
        throw new Error("Set or clear the Linear team or project.");
      }
      return { action, projectKey, linearTeamKey, linearProjectId };
    }
    case "set_atlassian_scope": {
      if (input.usePolicyDefaults === true) {
        if (input.atlassianSite !== undefined || input.atlassianProjectKey !== undefined || input.atlassianJql !== undefined) {
          throw new Error("Reset the Jira scope without supplying a site, project, or JQL.");
        }
        return { action, projectKey, usePolicyDefaults: true };
      }
      const parseScopeField = (
        value: unknown,
        normalize: (raw: unknown) => string | undefined,
        label: string,
      ): string | null | undefined => {
        if (value === undefined || value === null) return value;
        const normalized = normalize(value);
        if (!normalized) throw new Error(`Invalid ${label}.`);
        return normalized;
      };
      const atlassianSite = parseScopeField(input.atlassianSite, normalizeAtlassianSite, "Atlassian site");
      const atlassianProjectKey = parseScopeField(input.atlassianProjectKey, normalizeJiraProjectKey, "Jira project key");
      // An empty JQL string clears the filter, like null.
      const atlassianJql = typeof input.atlassianJql === "string" && input.atlassianJql.trim() === ""
        ? null
        : parseScopeField(input.atlassianJql, normalizeAtlassianJql, "Jira JQL filter");
      if (atlassianSite === undefined && atlassianProjectKey === undefined && atlassianJql === undefined) {
        throw new Error("Set or clear the Atlassian site, Jira project, or JQL filter.");
      }
      return {
        action,
        projectKey,
        ...(atlassianSite !== undefined ? { atlassianSite } : {}),
        ...(atlassianProjectKey !== undefined ? { atlassianProjectKey } : {}),
        ...(atlassianJql !== undefined ? { atlassianJql } : {}),
      };
    }
    case "set_enrolled":
      if (typeof input.enrolled !== "boolean") {
        throw new Error("set_enrolled requires a boolean 'enrolled' field.");
      }
      return { action: "set_enrolled", projectKey, enrolled: input.enrolled };
    case "set_mode":
      return {
        action: "set_mode", projectKey, mode: parseMode(input.mode),
        ...(input.completeAuthoritySetup === true ? { completeAuthoritySetup: true } : {}),
      };
    case "set_preflight":
      if (typeof input.enabled !== "boolean") {
        throw new Error("set_preflight requires a boolean 'enabled' field.");
      }
      return { action: "set_preflight", projectKey, enabled: input.enabled };
    case "set_intake_triage": {
      if (typeof input.enabled !== "boolean") {
        throw new Error("set_intake_triage requires a boolean 'enabled' field.");
      }
      let specNeededThreshold: number | undefined;
      if (input.specNeededThreshold !== undefined) {
        const val = parseFiniteNumber(input.specNeededThreshold, "specNeededThreshold");
        if (val < 0 || val > 1) {
          throw new Error("set_intake_triage 'specNeededThreshold' must be between 0 and 1.");
        }
        specNeededThreshold = val;
      }
      return {
        action: "set_intake_triage",
        projectKey,
        enabled: input.enabled,
        ...(specNeededThreshold !== undefined ? { specNeededThreshold } : {}),
      };
    }
    case "record_operator_reply":
      return {
        action: "record_operator_reply",
        projectKey,
        issueId: requireText(input.issueId, "issueId", 256),
        ...(input.replyText !== undefined ? { replyText: requireText(input.replyText, "replyText", 2048) } : {}),
      };
    case "update_caps":
      return { action: "update_caps", projectKey, caps: parseCapsPatch(input.caps) };
    case "set_placement_policy":
      return {
        action: "set_placement_policy",
        projectKey,
        placement: input.placement === null ? null : parsePlacementPolicy(input.placement, "placement"),
      };
    case "set_item_placement":
      return {
        action: "set_item_placement",
        projectKey,
        issueId: requireText(input.issueId, "issueId", 256),
        override: input.override === null ? null : parseItemPlacementOverride(input.override, "override"),
      };
    case "reclaim_leases":
      return {
        action: "reclaim_leases",
        projectKey,
        ...(typeof input.dryRun === "boolean" ? { dryRun: input.dryRun } : {}),
        ...(input.maxReclaim !== undefined
          ? { maxReclaim: parseCapInt(input.maxReclaim, "maxReclaim", 1, 100) }
          : {}),
      };
    case "add_owner_login":
    case "remove_owner_login": {
      const login = requireText(input.login, "login", 64).replace(/^@/, "");
      if (!GITHUB_LOGIN_RE.test(login)) {
        throw new Error("GitHub login must contain 1-39 letters, digits, or hyphens.");
      }
      return { action, projectKey, login };
    }
    case "evaluate_tick": {
      if (input.issueIds !== undefined && (!Array.isArray(input.issueIds) || input.issueIds.length > MAX_TICK_ISSUES)) {
        throw new Error(`Factory delivery loop evaluate_tick accepts up to ${MAX_TICK_ISSUES} issueIds.`);
      }
      return {
        action: "evaluate_tick",
        projectKey,
        ...(Array.isArray(input.issueIds) ? { issueIds: input.issueIds.map((id) => requireText(id, "issueId", 256)) } : {}),
        ...(input.issues !== undefined ? { issues: parseIssueInputList(input.issues) } : {}),
        ...(typeof input.dryRunOverride === "boolean" ? { dryRunOverride: input.dryRunOverride } : {}),
      };
    }
    case "upsert_local_item":
      return {
        action: "upsert_local_item",
        projectKey,
        item: parseLocalItemInput(input.item),
      };
    case "transition_local_item":
      return {
        action: "transition_local_item",
        projectKey,
        issueId: requireText(input.issueId, "issueId", 256),
        nextState: parseState(input.nextState, "nextState"),
        ...(input.blockedBy !== undefined
          ? { blockedBy: parseBlockingRefs(input.blockedBy, "blockedBy") }
          : {}),
      };
    default:
      throw new Error(`Unsupported Factory delivery loop action '${action}'.`);
  }
}

function liveTaskSpecForAction(action: FactoryDeliveryLoopActionKind): {
  role: FactoryDeliveryLoopTaskRole;
  category: FactoryDeliveryLoopAttemptCategory | "preflight";
} | undefined {
  switch (action) {
    case "dispatch_preflight":
      return { role: "researcher", category: "preflight" };
    case "dispatch_implement":
      return { role: "builder", category: "implement" };
    case "dispatch_ci_fix":
      return { role: "fixer", category: "ci_fix" };
    case "dispatch_review_fix":
      return { role: "fixer", category: "review_fix" };
    case "dispatch_merge_queue_fix":
      return { role: "fixer", category: "merge_queue_fix" };
    case "dispatch_review":
      return { role: "reviewer", category: "reviewer_boot" };
    default:
      return undefined;
  }
}

function shortStableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

function hasLiveExecutionPorts(ports?: FactoryDeliveryLoopLivePorts): boolean {
  return Boolean(
    ports
    && (ports.disarmAutoMerge
      || ports.armAutoMerge
      || ports.dispatchTask
      || ports.interruptTask
      || ports.cancelTask
      || ports.cleanupWorktree
      || ports.transitionIssueState
      || ports.postEscalationComment
      || ports.postIssueComment
      || ports.applyIssueLabel
      || ports.triageIssue),
  );
}

function formatDispositionCommentBody(
  issueKey: string,
  disposition: FactoryDeliveryLoopRunDisposition,
): string {
  switch (disposition.disposition) {
    case "no_change_needed":
      return [
        `**Factory Delivery Loop settled ${issueKey}: No change needed**`,
        "",
        `Summary: ${disposition.summary}`,
        ...(disposition.evidence ? [`Evidence: ${disposition.evidence}`] : []),
      ].join("\n");
    case "duplicate":
      return [
        `**Factory Delivery Loop marked ${issueKey} as Duplicate**`,
        "",
        `Canonical reference: ${disposition.duplicateOf ?? "unspecified"}`,
        `Summary: ${disposition.summary}`,
      ].join("\n");
    case "blocked_needs_input":
      return [
        `**Factory Delivery Loop paused ${issueKey}: Input Required**`,
        "",
        `Question / missing prerequisite: ${disposition.question ?? disposition.summary}`,
        "",
        "Reply or update the issue details/workflow state to resume automated delivery (automatic retries are halted).",
      ].join("\n");
    case "deferred":
      return [
        `**Factory Delivery Loop deferred ${issueKey}**`,
        "",
        `Summary: ${disposition.summary}`,
        `Resume condition: ${disposition.resumeCondition ?? "Resume when ready"}`,
        "",
        "Worktree and revision are preserved until moved back to an active state.",
      ].join("\n");
    case "split_into_subtasks":
      return [
        `**Factory Delivery Loop split ${issueKey} into subtasks**`,
        "",
        `Summary: ${disposition.summary}`,
        "",
        ...(disposition.subtasks ?? []).map((sub, idx) =>
          `${idx + 1}. ${sub.key ? `${sub.key}: ` : ""}${sub.title}${sub.createdIssueId ? ` (${sub.createdIssueId})` : ""}`),
        "",
        "Parent work item is paused until child subtasks settle.",
      ].join("\n");
    case "escalated":
      return `**Factory Delivery Loop escalated ${issueKey}** (${disposition.failureClass ?? "functional"}): ${disposition.summary}`;
    case "pr_opened":
      return `**Factory Delivery Loop opened PR for ${issueKey}**: ${disposition.summary}`;
  }
}

function formatTriageCommentBody(
  issueKey: string,
  triage: FactoryDeliveryLoopIntakeTriageRecord,
): string {
  return [
    `**Factory Intake Triage routed ${issueKey} → ${triage.outcome}**`,
    "",
    `Reason: ${triage.reason}`,
    ...(triage.duplicateOf ? [`Duplicate of: ${triage.duplicateOf}`] : []),
    ...(triage.labelApplied ? [`Label applied: \`${triage.labelApplied}\``] : []),
  ].join("\n");
}

/**
 * Records the Jira status a successful tracker transition left the issue in,
 * so a later sync can tell Factory's own coarse move from a person's. Rides
 * the same issue write as the state change. A transition that reports no
 * status clears the record, which falls back to keeping the local state.
 */
function recordTrackerTransitionStatus(
  issue: FactoryDeliveryLoopIssueInput,
  transition: { statusName?: string } | undefined,
): FactoryDeliveryLoopIssueInput {
  if (!transition || issue.source !== "atlassian") return issue;
  const statusName = transition.statusName?.trim() || undefined;
  if (issue.jiraStatusName === statusName) return issue;
  const { jiraStatusName: _previous, ...rest } = issue;
  return statusName ? { ...rest, jiraStatusName: statusName } : rest;
}

interface PartialPortProgress {
  dispatchSucceeded: boolean;
  dispatchMeta?: FactoryDeliveryLoopDispatchResult;
  executionLease?: FactoryExecutionLease;
  interruptSucceeded: boolean;
  cleanupWorktreeSucceeded: boolean;
  disarmSucceeded: boolean;
  transitionSucceeded: boolean;
  labelApplied?: string;
  createdSubtasks?: FactoryDeliveryLoopBlockingIssueRef[];
  triagePartial?: {
    record: FactoryDeliveryLoopIntakeTriageRecord;
    targetState: FactoryDeliveryLoopState;
    disposition?: FactoryDeliveryLoopRunDisposition;
  };
}

function applyPartialIssueProgressOnPortError(params: {
  issue: FactoryDeliveryLoopIssueInput;
  planned: FactoryDeliveryLoopPlannedAction;
  evaluatedAt: number;
  progress: PartialPortProgress;
  allocateDispatchSeq: () => number;
}): FactoryDeliveryLoopIssueInput {
  const { issue, planned, evaluatedAt, progress, allocateDispatchSeq } = params;
  const hasCreatedSubtasks = Boolean(progress.createdSubtasks && progress.createdSubtasks.length > 0);
  const hasAnyProgress = progress.dispatchSucceeded
    || progress.interruptSucceeded
    || progress.cleanupWorktreeSucceeded
    || progress.disarmSucceeded
    || progress.transitionSucceeded
    || Boolean(progress.triagePartial)
    || Boolean(progress.labelApplied)
    || hasCreatedSubtasks;

  if (!hasAnyProgress) return issue;

  if (progress.triagePartial) {
    const partialPlan: FactoryDeliveryLoopPlannedAction = {
      ...planned,
      action: "wait",
      nextState: progress.transitionSucceeded ? progress.triagePartial.targetState : issue.state,
      disarmAutoMerge: progress.disarmSucceeded ? planned.disarmAutoMerge : false,
      ...(progress.disarmSucceeded && planned.autoMergeDisarmed
        ? { autoMergeDisarmed: planned.autoMergeDisarmed }
        : { autoMergeDisarmed: undefined }),
      cancelTask: undefined,
      cleanupWorktreeThreadId: progress.cleanupWorktreeSucceeded ? planned.cleanupWorktreeThreadId : undefined,
      nextAttempts: issue.attempts,
      recordedDisposition: undefined,
    };
    return applyPlannedActionToIssue(issue, partialPlan, evaluatedAt, undefined, 0, {
      triageResult: {
        record: progress.triagePartial.record,
        nextState: progress.transitionSucceeded ? progress.triagePartial.targetState : issue.state,
        ...(progress.transitionSucceeded && progress.triagePartial.disposition
          ? { disposition: progress.triagePartial.disposition }
          : {}),
        ...(progress.labelApplied ? { labelApplied: progress.labelApplied } : {}),
      },
    });
  }

  const nextDispatchSeq = progress.dispatchSucceeded && !planned.deferredByTickCap && liveTaskSpecForAction(planned.action)
    ? allocateDispatchSeq()
    : 0;
  const preserveClassificationAndDisposition = progress.dispatchSucceeded
    || progress.interruptSucceeded
    || progress.transitionSucceeded
    || hasCreatedSubtasks;
  let partialAction = planned.action;
  if (!progress.dispatchSucceeded && planned.action.startsWith("dispatch_")) {
    partialAction = "wait";
  } else if (planned.action === "arm_auto_merge") {
    partialAction = "wait";
  } else if (planned.action === "escalate" && !progress.transitionSucceeded && !progress.interruptSucceeded) {
    partialAction = "wait";
  }

  const partialPlan: FactoryDeliveryLoopPlannedAction = {
    ...planned,
    action: partialAction,
    nextState: progress.transitionSucceeded ? planned.nextState : issue.state,
    disarmAutoMerge: progress.disarmSucceeded ? planned.disarmAutoMerge : false,
    ...(progress.disarmSucceeded && planned.autoMergeDisarmed
      ? { autoMergeDisarmed: planned.autoMergeDisarmed }
      : { autoMergeDisarmed: undefined }),
    cancelTask: progress.interruptSucceeded && planned.cancelTask
      ? {
        ...planned.cancelTask,
        cleanupWorktree: progress.cleanupWorktreeSucceeded,
      }
      : undefined,
    cleanupWorktreeThreadId: progress.cleanupWorktreeSucceeded ? planned.cleanupWorktreeThreadId : undefined,
    nextAttempts: preserveClassificationAndDisposition ? planned.nextAttempts : issue.attempts,
    recordedDisposition: preserveClassificationAndDisposition ? planned.recordedDisposition : undefined,
    clearBlockedDisposition: progress.transitionSucceeded ? planned.clearBlockedDisposition : undefined,
  };
  const partialExtras = progress.labelApplied || hasCreatedSubtasks || progress.executionLease
    ? {
      ...(progress.labelApplied ? { labelApplied: progress.labelApplied } : {}),
      ...(hasCreatedSubtasks ? { createdSubtasks: progress.createdSubtasks } : {}),
      ...(progress.executionLease ? { executionLease: progress.executionLease } : {}),
    }
    : undefined;
  return applyPlannedActionToIssue(
    issue,
    partialPlan,
    evaluatedAt,
    progress.dispatchSucceeded ? progress.dispatchMeta : undefined,
    nextDispatchSeq,
    partialExtras,
  );
}

function areDeliveryLoopAttemptsEqual(
  a: FactoryDeliveryLoopIssueAttempts,
  b: FactoryDeliveryLoopIssueAttempts,
): boolean {
  if (a === b) return true;
  if (
    a.implement !== b.implement
    || a.ciFix !== b.ciFix
    || a.reviewFix !== b.reviewFix
    || a.mergeQueueFix !== b.mergeQueueFix
    || a.noCiTicks !== b.noCiTicks
    || a.reviewerBootRetries !== b.reviewerBootRetries
    || a.total !== b.total
    || a.infra !== b.infra
    || a.refundedTotal !== b.refundedTotal
    || a.resetCount !== b.resetCount
    || a.lastClassifiedTaskId !== b.lastClassifiedTaskId
    || a.failureLog.length !== b.failureLog.length
  ) {
    return false;
  }
  const aRefundKeys = Object.keys(a.refundedBy) as Array<keyof typeof a.refundedBy>;
  const bRefundKeys = Object.keys(b.refundedBy);
  if (aRefundKeys.length !== bRefundKeys.length) return false;
  for (const key of aRefundKeys) {
    if (a.refundedBy[key] !== b.refundedBy[key]) return false;
  }
  for (let i = 0; i < a.failureLog.length; i += 1) {
    const left = a.failureLog[i]!;
    const right = b.failureLog[i]!;
    if (left === right) continue;
    if (
      left.at !== right.at
      || left.taskId !== right.taskId
      || left.category !== right.category
      || left.classification !== right.classification
      || left.reason !== right.reason
      || left.durationMs !== right.durationMs
      || left.refundedCategory !== right.refundedCategory
    ) {
      return false;
    }
  }
  return true;
}

function applyPlannedActionToIssue(
  issue: FactoryDeliveryLoopIssueInput,
  planned: FactoryDeliveryLoopPlannedAction,
  now: number,
  dispatchMeta?: FactoryDeliveryLoopDispatchResult,
  dispatchSeq = 0,
  extras?: {
    triageResult?: {
      record: FactoryDeliveryLoopIntakeTriageRecord;
      nextState: FactoryDeliveryLoopState;
      disposition?: FactoryDeliveryLoopRunDisposition;
      labelApplied?: string;
    };
    labelApplied?: string;
    createdSubtasks?: FactoryDeliveryLoopBlockingIssueRef[];
    executionLease?: FactoryExecutionLease;
    clearExecutionLease?: boolean;
    placementBlocked?: {
      reason: FactoryPlacementBlockReason;
      detail?: string;
    };
    clearPlacementBlocked?: boolean;
  },
): FactoryDeliveryLoopIssueInput {
  let preflightStatus = issue.preflightStatus;
  if (planned.action === "dispatch_preflight" && !extras?.placementBlocked) {
    preflightStatus = "running";
  }

  const nextState: FactoryDeliveryLoopState = extras?.triageResult
    ? extras.triageResult.nextState
    : extras?.placementBlocked
      ? issue.state
      : planned.nextState;

  const nextPr = issue.pr
    ? {
      ...issue.pr,
      autoMergeArmed: planned.disarmAutoMerge
        ? false
        : planned.action === "arm_auto_merge"
          ? true
          : issue.pr.autoMergeArmed,
    }
    : undefined;

  const autoMergeDisarmed = planned.autoMergeDisarmed
    ?? (planned.action === "arm_auto_merge" ? undefined : issue.autoMergeDisarmed);

  const previousStateBeforeEscalation = planned.action === "escalate"
    ? issue.state
    : nextState !== "requires_human"
      ? undefined
      : issue.previousStateBeforeEscalation;

  const liveTaskSpec = !planned.deferredByTickCap && !extras?.placementBlocked
    ? liveTaskSpecForAction(planned.action)
    : undefined;
  const cancelledRunningTask = Boolean(planned.cancelTask);
  const dispatchedTaskId = liveTaskSpec
    ? (dispatchMeta?.taskId ?? `dl-${issue.id}-${planned.action}-${now}`)
    : undefined;
  const priorAssistantMessageId = liveTaskSpec
    && dispatchedTaskId
    && issue.lastCompletedTask?.taskId === dispatchedTaskId
    ? issue.lastCompletedTask.assistantMessageId
    : undefined;
  const acquiredLease = liveTaskSpec ? extras?.executionLease : undefined;
  const nextLiveTask: FactoryDeliveryLoopLiveTask | undefined = liveTaskSpec && dispatchedTaskId
    ? {
      taskId: dispatchedTaskId,
      runId: dispatchMeta?.runId ?? `${dispatchedTaskId}@${now}#${dispatchSeq}`,
      role: liveTaskSpec.role,
      category: planned.dispatchCategory ?? liveTaskSpec.category,
      startedAt: now,
      lastUpdatedAt: now,
      status: "running",
      ...(dispatchMeta?.hostLabel ? { hostLabel: dispatchMeta.hostLabel } : {}),
      ...(dispatchMeta?.hostInstanceId ?? acquiredLease?.hostInstanceId
        ? { hostInstanceId: dispatchMeta?.hostInstanceId ?? acquiredLease?.hostInstanceId }
        : {}),
      ...(dispatchMeta?.machineId ?? acquiredLease?.machineId
        ? { machineId: dispatchMeta?.machineId ?? acquiredLease?.machineId }
        : {}),
      ...(dispatchMeta?.ownerProjectKey ?? acquiredLease?.ownerProjectKey
        ? { ownerProjectKey: dispatchMeta?.ownerProjectKey ?? acquiredLease?.ownerProjectKey }
        : {}),
      ...(typeof (dispatchMeta?.isContainedOutpost ?? acquiredLease?.isContainedOutpost) === "boolean"
        ? { isContainedOutpost: dispatchMeta?.isContainedOutpost ?? acquiredLease?.isContainedOutpost }
        : {}),
      ...(acquiredLease ? { leaseGeneration: acquiredLease.generation, leaseExpiresAt: acquiredLease.leaseExpiresAt } : {}),
      ...(issue.pr?.headOid ? { targetHeadOid: issue.pr.headOid } : {}),
      ...(priorAssistantMessageId ? { previousAssistantMessageId: priorAssistantMessageId } : {}),
    }
    : (cancelledRunningTask || planned.action === "escalate")
      ? undefined
      : issue.liveTask;

  const nextExecutionLease: FactoryExecutionLease | undefined = acquiredLease
    ? acquiredLease
    : (cancelledRunningTask || planned.action === "escalate" || extras?.clearExecutionLease)
      ? undefined
      : issue.executionLease;

  const nextLeaseGeneration = Math.max(
    issue.leaseGeneration ?? 0,
    issue.executionLease?.generation ?? 0,
    acquiredLease?.generation ?? 0,
  ) || undefined;
  const nextLastDispatchKey = dispatchMeta?.dispatchKey ?? issue.lastDispatchKey;

  const nextPlacementBlockedReason: FactoryPlacementBlockReason | undefined = extras?.placementBlocked
    ? extras.placementBlocked.reason
    : (liveTaskSpec || extras?.clearPlacementBlocked || cancelledRunningTask || planned.action === "escalate")
      ? undefined
      : issue.placementBlockedReason;
  const nextPlacementBlockedDetail: string | undefined = extras?.placementBlocked
    ? extras.placementBlocked.detail
    : (liveTaskSpec || extras?.clearPlacementBlocked || cancelledRunningTask || planned.action === "escalate")
      ? undefined
      : issue.placementBlockedDetail;

  const nextLastCompletedTask: FactoryDeliveryLoopLiveTask | undefined = cancelledRunningTask && issue.liveTask
    ? {
      ...issue.liveTask,
      status: "cancelled",
      lastUpdatedAt: now,
      failureReason: planned.cancelTask!.reason,
      madeProgress: false,
    }
    : issue.lastCompletedTask;

  const cleanedUpWorktree = Boolean(planned.cancelTask?.cleanupWorktree || planned.cleanupWorktreeThreadId);
  const isWorktreeDispatch = Boolean(liveTaskSpec && isWorktreeBackedDeliveryLoopAction(planned.action));
  const nextOwningThreadId = cleanedUpWorktree
    ? undefined
    : isWorktreeDispatch
      ? (dispatchMeta?.owningThreadId ?? nextLiveTask?.taskId ?? issue.owningThreadId)
      // A read-only step can be the one that learns about a builder whose start reply was lost.
      : issue.owningThreadId ?? dispatchMeta?.owningThreadId;
  const nextOwningWorktreePath = cleanedUpWorktree
    ? undefined
    : isWorktreeDispatch
      ? (dispatchMeta?.owningWorktreePath ?? issue.owningWorktreePath)
      : issue.owningThreadId ? issue.owningWorktreePath : (dispatchMeta?.owningWorktreePath ?? issue.owningWorktreePath);
  const nextWorktreeCleanedUpAt = cleanedUpWorktree
    ? now
    : isWorktreeDispatch
      ? undefined
      : issue.worktreeCleanedUpAt;

  let nextLastDisposition: FactoryDeliveryLoopRunDisposition | undefined = issue.lastDisposition;
  if (extras?.triageResult?.disposition) {
    nextLastDisposition = extras.triageResult.disposition;
  } else if (planned.recordedDisposition) {
    if (
      planned.recordedDisposition.disposition === "split_into_subtasks"
      && planned.recordedDisposition.subtasks
      && extras?.createdSubtasks
      && extras.createdSubtasks.length > 0
    ) {
      nextLastDisposition = {
        ...planned.recordedDisposition,
        subtasks: planned.recordedDisposition.subtasks.map((sub, idx) => ({
          ...sub,
          ...(extras.createdSubtasks?.[idx]?.id ? { createdIssueId: extras.createdSubtasks[idx]!.id } : {}),
          ...(extras.createdSubtasks?.[idx]?.key && !sub.key ? { key: extras.createdSubtasks[idx]!.key } : {}),
        })),
      };
    } else {
      nextLastDisposition = planned.recordedDisposition;
    }
  } else if (planned.clearBlockedDisposition) {
    nextLastDisposition = undefined;
  }

  let nextIntakeTriage: FactoryDeliveryLoopIntakeTriageRecord | undefined = issue.intakeTriage;
  if (extras?.triageResult) {
    nextIntakeTriage = {
      ...extras.triageResult.record,
      ...(extras.triageResult.labelApplied ? { labelApplied: extras.triageResult.labelApplied } : {}),
    };
  } else if (extras?.labelApplied && issue.intakeTriage && !issue.intakeTriage.labelApplied) {
    nextIntakeTriage = {
      ...issue.intakeTriage,
      labelApplied: extras.labelApplied,
    };
  }

  let nextBlockedBy = issue.blockedBy;
  if (extras?.createdSubtasks && extras.createdSubtasks.length > 0) {
    const existingIds = new Set(issue.blockedBy.map((b) => b.id));
    const added = extras.createdSubtasks.filter((child) => !existingIds.has(child.id));
    if (added.length > 0) {
      nextBlockedBy = [...issue.blockedBy, ...added];
    }
  }

  let nextLabels = issue.labels;
  const labelForLocal = extras?.triageResult?.labelApplied ?? extras?.labelApplied;
  if (labelForLocal && isLocalDeliveryLoopIssue(issue)) {
    const lower = labelForLocal.toLowerCase();
    if (!issue.labels.some((entry) => entry.trim().toLowerCase() === lower)) {
      nextLabels = [...issue.labels, labelForLocal];
    }
  }

  const nextOperatorReplyText = isWorktreeDispatch ? undefined : issue.operatorReplyText;
  const nextAttempts = extras?.placementBlocked ? issue.attempts : planned.nextAttempts;

  const changed = nextState !== issue.state
    || preflightStatus !== issue.preflightStatus
    || planned.disarmAutoMerge
    || planned.action === "arm_auto_merge"
    || !areDeliveryLoopAttemptsEqual(nextAttempts, issue.attempts)
    || (autoMergeDisarmed !== issue.autoMergeDisarmed
      && JSON.stringify(autoMergeDisarmed) !== JSON.stringify(issue.autoMergeDisarmed))
    || previousStateBeforeEscalation !== issue.previousStateBeforeEscalation
    || (nextLiveTask !== issue.liveTask
      && JSON.stringify(nextLiveTask) !== JSON.stringify(issue.liveTask))
    || (nextExecutionLease !== issue.executionLease
      && JSON.stringify(nextExecutionLease) !== JSON.stringify(issue.executionLease))
    || nextLeaseGeneration !== issue.leaseGeneration
    || nextLastDispatchKey !== issue.lastDispatchKey
    || nextPlacementBlockedReason !== issue.placementBlockedReason
    || nextPlacementBlockedDetail !== issue.placementBlockedDetail
    || (nextLastCompletedTask !== issue.lastCompletedTask
      && JSON.stringify(nextLastCompletedTask) !== JSON.stringify(issue.lastCompletedTask))
    || nextOwningThreadId !== issue.owningThreadId
    || nextOwningWorktreePath !== issue.owningWorktreePath
    || nextWorktreeCleanedUpAt !== issue.worktreeCleanedUpAt
    || (nextLastDisposition !== issue.lastDisposition
      && JSON.stringify(nextLastDisposition) !== JSON.stringify(issue.lastDisposition))
    || (nextIntakeTriage !== issue.intakeTriage
      && JSON.stringify(nextIntakeTriage) !== JSON.stringify(issue.intakeTriage))
    || nextBlockedBy !== issue.blockedBy
    || nextLabels !== issue.labels
    || nextOperatorReplyText !== issue.operatorReplyText;

  if (!changed) return issue;

  return {
    id: issue.id,
    key: issue.key,
    title: issue.title,
    ...(issue.description !== undefined ? { description: issue.description } : {}),
    ...(issue.source !== undefined ? { source: issue.source } : {}),
    ...(issue.sourceTodoId !== undefined ? { sourceTodoId: issue.sourceTodoId } : {}),
    ...(issue.sourceThreadUrl !== undefined ? { sourceThreadUrl: issue.sourceThreadUrl } : {}),
    ...(issue.externalUrl !== undefined ? { externalUrl: issue.externalUrl } : {}),
    ...(issue.kind !== undefined ? { kind: issue.kind } : {}),
    ...(issue.redMain !== undefined ? { redMain: issue.redMain } : {}),
    state: nextState,
    labels: nextLabels,
    ...(issue.branchName !== undefined ? { branchName: issue.branchName } : {}),
    ...(issue.releasedAt !== undefined ? { releasedAt: issue.releasedAt } : {}),
    updatedAt: now,
    blockedBy: nextBlockedBy,
    preflightStatus,
    ...(nextPr ? { pr: nextPr } : {}),
    ...(nextOwningThreadId ? { owningThreadId: nextOwningThreadId } : {}),
    ...(nextOwningWorktreePath ? { owningWorktreePath: nextOwningWorktreePath } : {}),
    ...(issue.adoptedThread ? { adoptedThread: true } : {}),
    ...(nextWorktreeCleanedUpAt !== undefined ? { worktreeCleanedUpAt: nextWorktreeCleanedUpAt } : {}),
    ...(nextLiveTask ? { liveTask: nextLiveTask } : {}),
    ...(nextLastCompletedTask ? { lastCompletedTask: nextLastCompletedTask } : {}),
    ...(issue.agentReviewedHeadOid ? { agentReviewedHeadOid: issue.agentReviewedHeadOid } : {}),
    ...(issue.agentReviewVerdict ? { agentReviewVerdict: issue.agentReviewVerdict } : {}),
    ...(autoMergeDisarmed ? { autoMergeDisarmed } : {}),
    attempts: nextAttempts,
    ...(previousStateBeforeEscalation ? { previousStateBeforeEscalation } : {}),
    ...(issue.untrustedComments ? { untrustedComments: issue.untrustedComments } : {}),
    ...(issue.dagBlocked !== undefined ? { dagBlocked: issue.dagBlocked } : {}),
    ...(issue.dagBlockedReason !== undefined ? { dagBlockedReason: issue.dagBlockedReason } : {}),
    ...(issue.dagBlockerKeys !== undefined ? { dagBlockerKeys: issue.dagBlockerKeys } : {}),
    ...(issue.parentId !== undefined ? { parentId: issue.parentId } : {}),
    ...(issue.parentKey !== undefined ? { parentKey: issue.parentKey } : {}),
    ...(issue.claimedBy !== undefined ? { claimedBy: issue.claimedBy } : {}),
    ...(nextLastDisposition ? { lastDisposition: nextLastDisposition } : {}),
    ...(nextIntakeTriage ? { intakeTriage: nextIntakeTriage } : {}),
    ...(issue.operatorReplyAt !== undefined ? { operatorReplyAt: issue.operatorReplyAt } : {}),
    ...(nextOperatorReplyText ? { operatorReplyText: nextOperatorReplyText } : {}),
    ...(issue.authorLogin !== undefined ? { authorLogin: issue.authorLogin } : {}),
    ...(issue.authorAssociation !== undefined ? { authorAssociation: issue.authorAssociation } : {}),
    ...(issue.isExternalContributor !== undefined ? { isExternalContributor: issue.isExternalContributor } : {}),
    ...(issue.placementOverride !== undefined ? { placementOverride: issue.placementOverride } : {}),
    ...(nextExecutionLease ? { executionLease: nextExecutionLease } : {}),
    ...(nextLeaseGeneration !== undefined ? { leaseGeneration: nextLeaseGeneration } : {}),
    ...(nextLastDispatchKey !== undefined ? { lastDispatchKey: nextLastDispatchKey } : {}),
    ...(nextPlacementBlockedReason !== undefined ? { placementBlockedReason: nextPlacementBlockedReason } : {}),
    ...(nextPlacementBlockedDetail !== undefined ? { placementBlockedDetail: nextPlacementBlockedDetail } : {}),
  };
}

class SupersededFactoryOwnershipError extends Error {}

const PAUSED_BLOCKER = {
  check: "paused", detail: "The delivery loop is paused.", fix: "go_live",
} as const satisfies FactoryDeliveryLoopBlocker;
const OWNER_BLOCKER = {
  check: "owner", detail: "This instance does not hold the Factory owner lease.", fix: "take_over",
} as const satisfies FactoryDeliveryLoopBlocker;

export function createFactoryDeliveryLoopRuntime(
  options: FactoryDeliveryLoopRuntimeOptions,
): FactoryDeliveryLoopRuntime {
  const store = options.store ?? createFactoryDeliveryLoopStorage();
  const dagStore = options.dagStore;
  const now = options.now ?? Date.now;
  const liveExecutionAvailable = hasLiveExecutionPorts(options.ports);
  const pollIntervalMs = Math.max(100, options.schedulerPollIntervalMs ?? DEFAULT_SCHEDULER_POLL_INTERVAL_MS);
  const lastTickByProject = new Map<string, FactoryDeliveryLoopTickResult>();
  const lastSyncedIssuesByProject = new Map<string, FactoryDeliveryLoopIssueInput[]>();
  const lastLinearObservationByProject = new Map<string, {
    scope: string;
    ids?: ReadonlySet<string>;
    counts?: FactoryLinearIssueCounts;
    failed?: boolean;
    atlassianCounts?: FactoryAtlassianIssueCounts;
    atlassianFailed?: boolean;
  }>();
  // In-memory only: the PRD pointers the repo policy declared at the last read.
  const atlassianPrdScopeByProject = new Map<string, FactoryAtlassianPrdScope>();
  type TrackerRead = FactoryDeliveryLoopSyncResult & { observed: readonly FactoryDeliveryLoopIssueInput[] };
  const pendingTrackerReads = new Map<string, Promise<TrackerRead>>();
  const linearScopeRevisionByProject = new Map<string, number>();
  const lastOpenPullRequestsByProject = new Map<string, readonly FactoryRepoPullRequest[]>();
  const lastScheduledAtByProject = new Map<string, number>();
  const lastReconciledRefineryEpochByProject = new Map<string, number>();
  const lastReclaimByProject = new Map<string, FactoryLeaseReclaimResult>();
  const heartbeatTracker = new FactoryLeaseHeartbeatTracker();
  const leaseTtlMs = Math.max(1_000, options.leaseTtlMs ?? DEFAULT_FACTORY_LEASE_TTL_MS);
  const leaseGraceMs = Math.max(0, options.leaseGraceMs ?? DEFAULT_FACTORY_LEASE_GRACE_MS);
  const inFlightByProject = new Set<string>();
  // Snapshot reads may overlap a tick or adoption. Order evidence by when
  // each read started, independently of the order in which peers replied.
  let repoReadSequence = 0;
  const repoReads = new Map<string, {
    settled: number;
    verified: number;
    threads: readonly FactoryRepoThread[];
  }>();
  let dispatchRunSeq = 0;
  let schedulerTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let abortController = new AbortController();

  // Event-driven unblocking: invalidate cached project projections whenever the
  // persisted work-item DAG unblocks or cascades downstream dependents.
  const unsubscribeDag = dagStore?.subscribe((event) => {
    if (
      event.unblockedNodeIds.length > 0
      || event.cascadedNodes.length > 0
      || event.newlyBlockedNodeIds.length > 0
    ) {
      lastTickByProject.delete(event.projectKey);
      lastSyncedIssuesByProject.delete(event.projectKey);
    }
  });

  interface ResolvedConfig {
    config: FactoryDeliveryLoopConfig;
    stored?: FactoryDeliveryLoopConfig;
    configSources: FactoryDeliveryLoopConfigSources;
    linearConnected: boolean;
    githubConnected?: boolean;
    availableTrackers?: FactoryDeliveryLoopTrackerAvailability;
    policy?: FactoryPolicy;
    policyTeamKey?: string;
  }

  const lastResolvedConfigByProject = new Map<string, ResolvedConfig>();

  async function resolveConfig(projectKey: string, linearTeamKeyHint?: string, cached = false): Promise<ResolvedConfig> {
    const stored = store.readConfig(projectKey);
    const previous = cached ? lastResolvedConfigByProject.get(projectKey) : undefined;
    if (previous) {
      const policyTeamKey = linearTeamKeyHint ?? previous.policyTeamKey;
      return { ...previous, ...mergeStoredConfig(projectKey, stored, previous.policy, policyTeamKey), stored };
    }
    const parsedPolicy = await options.readRepoPolicy?.(projectKey);
    const policy = parsedPolicy?.policy;
    const prdPages = policy?.intake.atlassianPrdPages ?? [];
    if (policy?.intake.confluenceSpace || prdPages.length > 0) {
      atlassianPrdScopeByProject.set(projectKey, {
        ...(policy?.intake.confluenceSpace ? { confluenceSpace: policy.intake.confluenceSpace } : {}),
        prdPages: [...prdPages],
      });
    } else {
      atlassianPrdScopeByProject.delete(projectKey);
    }
    const policyTeamKey = linearTeamKeyHint
      ?? policy?.intake.linearTeam
      ?? await options.readLinearTeamKey?.(projectKey);
    const { config, configSources } = mergeStoredConfig(projectKey, stored, policy, policyTeamKey);
    const effectiveTeamKey = config.linearTeamKey;
    const availableTrackers = await options.checkTrackerAvailability?.({
      projectKey, config, signal: abortController.signal,
    });
    const resolved: ResolvedConfig = {
      config,
      ...(stored ? { stored } : {}),
      configSources,
      linearConnected: availableTrackers?.linear ?? Boolean(effectiveTeamKey || stored?.enrolled),
      ...(availableTrackers ? { githubConnected: availableTrackers.github, availableTrackers } : {}),
      ...(policy ? { policy } : {}),
      ...(policyTeamKey ? { policyTeamKey } : {}),
    };
    lastResolvedConfigByProject.set(projectKey, resolved);
    return resolved;
  }

  function mergeStoredConfig(
    projectKey: string,
    stored: FactoryDeliveryLoopConfig | undefined,
    policy: FactoryPolicy | undefined,
    policyTeamKey: string | undefined,
  ): { config: FactoryDeliveryLoopConfig; configSources: FactoryDeliveryLoopConfigSources } {
    const effectiveTeamKey = stored?.linearTeamKey !== undefined ? stored.linearTeamKey : policyTeamKey;
    const effectiveProjectId = stored?.linearProjectId !== undefined ? stored.linearProjectId : policy?.intake.linearProject;
    // A stored null clears the repo's Jira scope; undefined falls back to it.
    const atlassianScope = {
      ...(stored?.atlassianSite !== undefined || policy?.intake.atlassianSite !== undefined
        ? { atlassianSite: stored?.atlassianSite !== undefined ? stored.atlassianSite : policy?.intake.atlassianSite }
        : {}),
      ...(stored?.atlassianProjectKey !== undefined || policy?.intake.atlassianProject !== undefined
        ? { atlassianProjectKey: stored?.atlassianProjectKey !== undefined ? stored.atlassianProjectKey : policy?.intake.atlassianProject }
        : {}),
      ...(stored?.atlassianJql !== undefined || policy?.intake.atlassianJql !== undefined
        ? { atlassianJql: stored?.atlassianJql !== undefined ? stored.atlassianJql : policy?.intake.atlassianJql }
        : {}),
    };
    const policyTrackers = policy?.intake.trackers !== undefined
      ? normalizeEnabledTrackers(policy.intake.trackers)
      : undefined;
    const configSources = resolveDeliveryLoopConfigSources(stored, policy);
    // Ratchet profile/stored placement strictly against raw repo-only `.pwragent/FACTORY.md`
    // placement (`policy.repoPlacement`), never against merged `policy.placement` (which
    // includes `config.toml` values and would otherwise strip config.toml pins or prevent
    // relaxing a previously stricter profile setting).
    const profilePlacement = stored?.placement ?? policy?.placement;
    const mergedPlacement = profilePlacement !== undefined || policy?.repoPlacement !== undefined
      ? mergePlacementPoliciesWithRatchet(profilePlacement, policy?.repoPlacement)
      : undefined;
    const profileStageWip = policy?.autopilot.maxConcurrentByState;
    const totalWipCeiling = profileStageWip?.maxTotalConcurrent ?? policy?.autopilot.maxConcurrentRuns;
    const mergedStageWip = stored?.caps.stageWip !== undefined
      ? (() => {
        const caps = stored.caps.stageWip;
        if (!profileStageWip && totalWipCeiling === undefined) return caps;
        const clampField = (field: "implement" | "fix" | "review" | "preflight"): number => {
          const bounds = [caps[field]];
          if (profileStageWip?.[field] !== undefined) bounds.push(profileStageWip[field]);
          if (totalWipCeiling !== undefined) bounds.push(totalWipCeiling);
          return Math.max(1, Math.min(...bounds));
        };
        const implement = clampField("implement");
        const fix = clampField("fix");
        const review = clampField("review");
        const preflight = clampField("preflight");
        const maxTotalConcurrent = caps.maxTotalConcurrent !== undefined && totalWipCeiling !== undefined
          ? Math.max(1, Math.min(caps.maxTotalConcurrent, totalWipCeiling))
          : (caps.maxTotalConcurrent ?? totalWipCeiling);
        const reservedCap = Math.min(
          caps.reservedReviewSlots,
          review,
          maxTotalConcurrent ?? review,
          profileStageWip?.reservedReviewSlots ?? review,
        );
        return {
          implement,
          fix,
          review,
          preflight,
          reservedReviewSlots: Math.max(0, reservedCap),
          ...(maxTotalConcurrent !== undefined ? { maxTotalConcurrent } : {}),
        };
      })()
      : profileStageWip;
    // Security boundary: repo-committed .pwragent/FACTORY.md may supply shared
    // intake defaults (Linear scope, label, trackers, redMain, triage threshold)
    // and tighten placement isolation, but can NEVER grant enrollment, live
    // mode, owner logins, weaker containment, or higher caps.
    const config: FactoryDeliveryLoopConfig = stored
      ? {
        ...stored,
        caps: {
          ...stored.caps,
          ...(mergedStageWip ? { stageWip: mergedStageWip } : {}),
        },
        ...(mergedPlacement ? { placement: mergedPlacement } : {}),
        ...(stored.releaseLabel === "factory" && policy?.intake.label
          ? { releaseLabel: policy.intake.label }
          : {}),
        ...(effectiveTeamKey !== undefined ? { linearTeamKey: effectiveTeamKey } : {}),
        ...(effectiveProjectId !== undefined ? { linearProjectId: effectiveProjectId } : {}),
        ...atlassianScope,
        ...(stored.enabledTrackers === undefined && policyTrackers !== undefined
          ? { enabledTrackers: policyTrackers }
          : {}),
        ...(stored.redMainEnabled === undefined && policy?.intake.redMain !== undefined
          ? { redMainEnabled: policy.intake.redMain }
          : {}),
        ...(stored.specNeededThreshold === undefined && policy?.triage.specNeededThreshold !== undefined
          ? { specNeededThreshold: policy.triage.specNeededThreshold }
          : {}),
      }
      : (() => {
        const base = defaultFactoryDeliveryLoopConfig(projectKey, {
          linearTeamKey: effectiveTeamKey ?? undefined,
          linearProjectId: effectiveProjectId ?? undefined,
          now: 0,
        });
        return {
          ...base,
          caps: {
            ...base.caps,
            ...(mergedStageWip ? { stageWip: mergedStageWip } : {}),
          },
          ...(mergedPlacement ? { placement: mergedPlacement } : {}),
          ...atlassianScope,
          ...(policy?.intake.label ? { releaseLabel: policy.intake.label } : {}),
          ...(policyTrackers !== undefined ? { enabledTrackers: policyTrackers } : {}),
          ...(policy?.intake.redMain !== undefined ? { redMainEnabled: policy.intake.redMain } : {}),
          ...(policy?.triage.specNeededThreshold !== undefined
            ? { specNeededThreshold: policy.triage.specNeededThreshold }
            : {}),
        };
      })();
    const size = stored?.worktreePoolSize ?? policy?.worktreePoolSize;
    if (isFactoryWorktreePoolSize(size)) config.worktreePoolSize = size;
    return { config, configSources };
  }

  function requireLease(): void {
    if (options.requireOwnerLease) return options.requireOwnerLease();
    if (!options.leaseHeld()) {
      throw new Error("Factory delivery loop mutations require the active owner profile lease.");
    }
  }

  function projectIssuesWithDag(
    projectKey: string,
    issues: FactoryDeliveryLoopIssueInput[],
  ): { issues: FactoryDeliveryLoopIssueInput[]; readyFrontIds?: string[] } {
    if (!dagStore) {
      return { issues };
    }
    const dagSnapshot = dagStore.getSnapshot(projectKey, { now: now() });
    if (dagSnapshot.nodes.length === 0) {
      return { issues };
    }
    const projected = projectDagReadinessOntoIssues({
      issues,
      nodes: dagSnapshot.nodes,
      edges: dagSnapshot.edges,
      now: now(),
    });
    return {
      issues: projected.issues,
      readyFrontIds: dagSnapshot.readyFrontIds,
    };
  }

  async function observeRepoThreads(projectKey: string) {
    const sequence = ++repoReadSequence;
    const state = repoReads.get(projectKey) ?? { settled: 0, verified: 0, threads: [] };
    repoReads.set(projectKey, state);
    try {
      const threads = await options.readRepoThreads?.(projectKey) ?? [];
      if (sequence > state.verified) {
        state.verified = sequence;
        state.threads = threads;
      }
      return {
        threads: state.threads,
        assertCurrent() {
          if (options.readRepoThreads && state.settled > sequence) {
            throw new SupersededFactoryOwnershipError("Factory ownership was rechecked during delivery. Refresh and try again.");
          }
        },
      };
    } finally {
      // A newer failed read also fences old authority, but cannot erase the
      // last complete inventory used for display.
      state.settled = Math.max(state.settled, sequence);
    }
  }

  function projectOwnership(
    projectKey: string,
    issues: readonly FactoryDeliveryLoopIssueInput[],
    threads: readonly FactoryRepoThread[],
    openPullRequests = lastOpenPullRequestsByProject.get(projectKey) ?? [],
  ) {
    return projectFactoryDeliveryOwnership({
      issues,
      threads,
      openPullRequests,
      trackUnownedInProgress: Boolean(options.readRepoThreads),
    });
  }

  function buildSnapshot(
    projectKey: string,
    config: FactoryDeliveryLoopConfig,
    linearConnected: boolean,
    issues: FactoryDeliveryLoopIssueInput[],
    tick?: FactoryDeliveryLoopTickResult,
    readyFrontIdsOverride?: string[],
    trackerMeta?: {
      githubConnected?: boolean;
      availableTrackers?: FactoryDeliveryLoopTrackerAvailability;
      configSources?: FactoryDeliveryLoopConfigSources;
      lastReclaim?: FactoryLeaseReclaimResult;
      placementHosts?: FactoryPlacementHostSummary[];
      linearIssueCounts?: FactoryLinearIssueCounts;
      linearReadFailed?: boolean;
      atlassianIssueCounts?: FactoryAtlassianIssueCounts;
      atlassianReadFailed?: boolean;
      ownership?: ReturnType<typeof projectFactoryDeliveryOwnership>;
    },
  ): FactoryDeliveryLoopSnapshot {
    // Atlassian fields and rows exist only on machines with an Atlassian Rovo
    // MCP connection, so an unconfigured machine renders no Jira chrome at all.
    const atlassianConnected = trackerMeta?.availableTrackers?.atlassian === true;
    const visibleIssues = withoutUnavailableAtlassian(issues, trackerMeta?.availableTrackers);
    let enrichedIssues = visibleIssues;
    let readyFrontIds = readyFrontIdsOverride;
    if (dagStore && readyFrontIds === undefined) {
      const projected = projectIssuesWithDag(projectKey, visibleIssues);
      enrichedIssues = projected.issues;
      readyFrontIds = projected.readyFrontIds;
    }
    if (readyFrontIds && !atlassianConnected) {
      readyFrontIds = readyFrontIds.filter((id) => !isAtlassianIssueId(id));
    }
    const effectiveReclaim = trackerMeta?.lastReclaim ?? lastReclaimByProject.get(projectKey);
    const atlassianPrdScope = atlassianConnected ? atlassianPrdScopeByProject.get(projectKey) : undefined;
    return {
      projectKey,
      linearConnected,
      ...(atlassianConnected ? { atlassianConnected: true } : {}),
      ...(atlassianConnected && trackerMeta?.atlassianIssueCounts
        ? { atlassianIssueCounts: trackerMeta.atlassianIssueCounts }
        : {}),
      ...(atlassianConnected && trackerMeta?.atlassianReadFailed ? { atlassianReadFailed: true } : {}),
      ...(atlassianPrdScope ? { atlassianPrdScope } : {}),
      ...(trackerMeta?.linearIssueCounts ? { linearIssueCounts: trackerMeta.linearIssueCounts } : {}),
      ...(trackerMeta?.linearReadFailed ? { linearReadFailed: true } : {}),
      ...(trackerMeta?.githubConnected !== undefined ? { githubConnected: trackerMeta.githubConnected } : {}),
      ...(trackerMeta?.availableTrackers ? { availableTrackers: trackerMeta.availableTrackers } : {}),
      ...(trackerMeta?.configSources ? { configSources: trackerMeta.configSources } : {}),
      liveExecutionAvailable,
      config,
      ...(options.worktreePool ? { worktreePool: options.worktreePool.summary(projectKey) } : {}),
      issues: enrichedIssues,
      ...(trackerMeta?.ownership ? {
        externalThreads: trackerMeta.ownership.threads,
        dispatchHoldsByIssueId: Object.fromEntries(trackerMeta.ownership.holds),
      } : {}),
      ...(tick ? {
        lastTick: config.mode === "dry_run"
          ? { ...tick, blockedBy: PAUSED_BLOCKER }
          : !options.leaseHeld() ? { ...tick, blockedBy: OWNER_BLOCKER } : tick,
      } : {}),
      ...(effectiveReclaim ? { lastReclaim: effectiveReclaim } : {}),
      ...(trackerMeta?.placementHosts ? { placementHosts: trackerMeta.placementHosts } : {}),
      ...(readyFrontIds ? { readyFrontIds: readyFrontIds.filter((id) => !trackerMeta?.ownership?.holds.has(id)) } : {}),
    };
  }

  function readProjectTrackers(
    input: Parameters<NonNullable<FactoryDeliveryLoopRuntimeOptions["syncProjectIssues"]>>[0],
    scopeRevision: number | undefined,
  ) {
    const key = JSON.stringify([
      input.projectKey, scopeRevision, linearScopeKey(input.config), input.config.enabledTrackers,
      input.config.redMainEnabled, input.policy?.source.commitOid,
    ]);
    const pending = pendingTrackerReads.get(key);
    if (pending) return pending;
    // A snapshot and a sweep can share this read. Only the initiating snapshot
    // describes what the tracker could have retired, even for a later caller.
    const read = options.syncProjectIssues!(input)
      .then(result => ({ ...result, observed: input.persistedIssues }))
      .finally(() => pendingTrackerReads.delete(key));
    pendingTrackerReads.set(key, read);
    return read;
  }

  function invalidateChangedLinearScope(
    projectKey: string,
    before: FactoryDeliveryLoopConfig | undefined,
    after: FactoryDeliveryLoopConfig,
  ): void {
    const scopeChanged = linearScopeKey(before) !== linearScopeKey(after);
    if (scopeChanged || before?.redMainEnabled !== after.redMainEnabled
      || !isDeepStrictEqual(before?.enabledTrackers, after.enabledTrackers)) {
      options.boardChecks?.invalidate("delivery", projectKey);
    }
    if (!scopeChanged) return;
    linearScopeRevisionByProject.set(projectKey, (linearScopeRevisionByProject.get(projectKey) ?? 0) + 1);
    lastLinearObservationByProject.delete(projectKey);
    lastSyncedIssuesByProject.delete(projectKey);
    lastTickByProject.delete(projectKey);
  }

  function observeLinearScope(projectKey: string, config: FactoryDeliveryLoopConfig, result: FactoryDeliveryLoopSyncResult) {
    const observation = {
      scope: linearScopeKey(config),
      ids: result.fetchedLinearIssueIds,
      counts: result.linearIssueCounts,
      failed: result.linearReadFailed,
      atlassianCounts: result.atlassianIssueCounts,
      atlassianFailed: result.atlassianReadFailed,
    };
    lastLinearObservationByProject.set(projectKey, observation);
    return observation;
  }

  async function evaluateTickInternal(input: Parameters<FactoryDeliveryLoopRuntime["evaluateTick"]>[0],
    coverage?: { complete: boolean })
    : Promise<{ snapshot: FactoryDeliveryLoopSnapshot; tick: FactoryDeliveryLoopTickResult }> {
    const runSignal = abortController.signal;
    const scopeRevision = linearScopeRevisionByProject.get(input.projectKey);
    const scopeChanged = () => linearScopeRevisionByProject.get(input.projectKey) !== scopeRevision;
    const assertCurrentScope = () => {
      requireLease();
      if (scopeChanged()) throw new Error("Linear scope changed while the delivery loop was applying its plan.");
    };
    const initialResolved = await resolveConfig(input.projectKey);
    const persistedIssues = input.issues ? undefined : store.listIssues(input.projectKey);

    let currentIssues: FactoryDeliveryLoopIssueInput[];
    let syncWarnings: string[] = [];
    let hydratedFromSync = false;
    let syncedReadyFrontIds: string[] | undefined;
    let commitDagSync: FactoryDeliveryLoopSyncResult["commitDagSync"];
    let observedActiveTaskIdSet: Set<string> | undefined;
    let syncResult: TrackerRead | undefined;
    let fetchedLinearIssueIds: ReadonlySet<string> | undefined;
    let fetchedAtlassianIssueIds: ReadonlySet<string> | undefined;
    let unhydratedAtlassianIssueIds: ReadonlySet<string> | undefined;
    let openPullRequests: readonly FactoryRepoPullRequest[] | undefined;
    if (input.issues) {
      currentIssues = [...input.issues];
    } else if (options.syncProjectIssues) {
      // Never persist DAG mutations inside async syncProjectIssues: keep sync
      // strictly read-only until post-sync abort, config, lease, and warning checks pass.
      const synced = await readProjectTrackers({
        projectKey: input.projectKey,
        config: initialResolved.config,
        persistedIssues: persistedIssues ?? [],
        ...(initialResolved.policy ? { policy: initialResolved.policy } : {}),
        signal: runSignal,
        persistToDag: false,
      }, scopeRevision).catch((error: unknown): TrackerRead => {
        if (error instanceof Error && error.name === "AbortError") throw error;
        return {
          issues: persistedIssues ?? [], observed: [],
          warnings: [error instanceof Error ? error.message : String(error)],
        };
      });
      syncResult = synced;
      currentIssues = [...synced.issues];
      syncWarnings = synced.warnings ? [...synced.warnings] : [];
      hydratedFromSync = true;
      syncedReadyFrontIds = synced.readyFrontIds;
      commitDagSync = synced.commitDagSync;
      openPullRequests = synced.openPullRequests;
      if (openPullRequests) lastOpenPullRequestsByProject.set(input.projectKey, openPullRequests);
      observedActiveTaskIdSet = new Set(synced.observedActiveTaskIds ?? []);
      fetchedLinearIssueIds = synced.fetchedLinearIssueIds;
      fetchedAtlassianIssueIds = synced.fetchedAtlassianIssueIds;
      unhydratedAtlassianIssueIds = synced.unhydratedAtlassianIssueIds;
    } else {
      const projected = projectIssuesWithDag(input.projectKey, persistedIssues ?? []);
      currentIssues = projected.issues;
      syncedReadyFrontIds = projected.readyFrontIds;
    }

    let threads: readonly FactoryRepoThread[];
    try {
      threads = (await observeRepoThreads(input.projectKey)).threads;
    } catch (error) {
      runSignal.throwIfAborted();
      threads = repoReads.get(input.projectKey)?.threads ?? [];
      syncWarnings.push(`Factory thread ownership could not be verified: ${error instanceof Error ? error.message : String(error)}`);
    }
    const ownership = projectOwnership(input.projectKey, currentIssues, threads, openPullRequests);
    const onlyIssueIds = input.issueIds ? new Set(input.issueIds) : undefined;

    // Re-check abort/stop and re-read persisted config after async sync so stop(),
    // switching to dry_run, or unenrolling while sync was in flight cannot trigger
    // live side effects against stale config.
    if (hydratedFromSync && (stopped || runSignal.aborted)) {
      const abortError = new Error("Factory delivery loop runtime stopped while tick was in flight.");
      abortError.name = "AbortError";
      throw abortError;
    }
    const {
      config,
      linearConnected,
      githubConnected,
      availableTrackers,
      configSources,
      policy,
    } = hydratedFromSync
      ? await resolveConfig(input.projectKey)
      : initialResolved;
    let observation: ReturnType<typeof observeLinearScope> | undefined;
    if (scopeChanged() || (hydratedFromSync && linearScopeKey(initialResolved.config) !== linearScopeKey(config))) {
      syncWarnings.push("Tracker scope changed during sync. The next tick will use the updated scope.");
      fetchedLinearIssueIds = new Set();
      fetchedAtlassianIssueIds = new Set();
    } else if (syncResult) {
      observation = observeLinearScope(input.projectKey, config, syncResult);
    }
    const proof = syncResult?.trackerCoverage;
    if (coverage && proof && availableTrackers && !syncWarnings.length && !unhydratedAtlassianIssueIds?.size
      && isDeepStrictEqual(initialResolved.config, config) && initialResolved.policy?.source.commitOid === policy?.source.commitOid) {
      const required = proof.selected.filter(kind => proof.explicit || (kind === "linear" ? proof.linearScoped
        : kind === "atlassian" ? proof.jiraScoped : availableTrackers[kind]));
      coverage.complete = required.length > 0 && required.every(kind => availableTrackers[kind] && proof.complete[kind]);
    }
    const trackerMeta = {
      githubConnected, availableTrackers, configSources,
      linearIssueCounts: observation?.counts,
      linearReadFailed: observation?.failed,
      atlassianIssueCounts: observation?.atlassianCounts,
      atlassianReadFailed: observation?.atlassianFailed,
      ownership,
    };
    const effectiveDryRunOverride = input.dryRunOverride === true || !config.enrolled || config.mode === "dry_run";

    const evaluatedAt = now();
    // Extend execution leases strictly in-memory ONLY for turns freshly observed
    // actively running on their executing host during sync (zero SQLite commits).
    // Unverified or stale persisted `liveTask.status === "running"` rows are NOT
    // extended so expired leases past grace can be reclaimed automatically.
    if (observedActiveTaskIdSet && observedActiveTaskIdSet.size > 0) {
      for (const issue of currentIssues) {
        if (
          issue.executionLease
          && issue.liveTask?.status === "running"
          && observedActiveTaskIdSet.has(issue.liveTask.taskId)
        ) {
          heartbeatTracker.recordHeartbeat({
            projectKey: input.projectKey,
            issueId: issue.id,
            generation: issue.executionLease.generation,
            now: evaluatedAt,
            ttlMs: leaseTtlMs,
          });
        }
      }
    }

    const scopedCandidates = () => withoutUnavailableAtlassian(
      hydratedFromSync
        ? restrictAtlassianToFetched(
          restrictLinearIntake(config, currentIssues, fetchedLinearIssueIds),
          fetchedAtlassianIssueIds,
          unhydratedAtlassianIssueIds,
        )
        : currentIssues,
      availableTrackers,
    );
    let eligibleIssues = scopedCandidates();
    const rawTick = evaluateDeliveryLoopTick({
      config: input.dryRunOverride ? { ...config, enrolled: true } : config,
      issues: eligibleIssues,
      wipIssues: currentIssues,
      now: evaluatedAt,
      dryRunOverride: effectiveDryRunOverride,
      dispatchHolds: ownership.holds,
      onlyIssueIds,
      ...(policy?.repoPlacement ? { repoPlacementPolicy: policy.repoPlacement } : {}),
    });
    let tick: FactoryDeliveryLoopTickResult = syncWarnings.length > 0
      ? {
        ...rawTick,
        controls: {
          ...rawTick.controls,
          ok: false,
          errors: [...rawTick.controls.errors, ...syncWarnings],
        },
      }
      : rawTick;

    const finishBlocked = (blockedBy: FactoryDeliveryLoopBlocker) => {
      if (hydratedFromSync && syncWarnings.length === 0 && !scopeChanged()) {
        lastSyncedIssuesByProject.set(input.projectKey, currentIssues);
      }
      const blockedTick: FactoryDeliveryLoopTickResult = {
        ...tick, blockedBy,
        controls: { ...tick.controls, ok: false, errors: [...new Set([...tick.controls.errors, blockedBy.detail])] },
      };
      lastTickByProject.set(input.projectKey, blockedTick);
      return {
        snapshot: buildSnapshot(input.projectKey, config, linearConnected, eligibleIssues, blockedTick, syncedReadyFrontIds, trackerMeta),
        tick: blockedTick,
      };
    };

    // Dry run: zero side effects and zero SQLite commits.
    if (tick.dryRun) {
      if (config.mode === "dry_run") {
        tick = { ...tick, blockedBy: PAUSED_BLOCKER };
        lastTickByProject.set(input.projectKey, tick);
      }
      if (hydratedFromSync && syncWarnings.length === 0) {
        lastSyncedIssuesByProject.set(input.projectKey, currentIssues);
      }
      const dryRunIssues = input.issues
        ? (() => {
          const base = lastSyncedIssuesByProject.get(input.projectKey) ?? store.listIssues(input.projectKey);
          if (base.length === 0) return currentIssues;
          const mergedById = new Map<string, FactoryDeliveryLoopIssueInput>();
          for (const existing of base) mergedById.set(existing.id, existing);
          for (const issue of currentIssues) mergedById.set(issue.id, issue);
          return [...mergedById.values()];
        })()
        : restrictLinearIntake(config, currentIssues, fetchedLinearIssueIds);
      return {
        snapshot: buildSnapshot(input.projectKey, config, linearConnected, dryRunIssues, tick, syncedReadyFrontIds, trackerMeta),
        tick,
      };
    }

    if (!options.leaseHeld()) return finishBlocked(OWNER_BLOCKER);
    requireLease();

    // Fail closed if tracker or task-status reads degraded.
    if (syncWarnings.length > 0) {
      return finishBlocked({ check: "sync", detail: syncWarnings[0]!, fix: "retry_sync" });
    }

    // Refinery authority gate: automatic delivery-loop placement runs strictly on
    // the authorized Singleton Refinery host.
    let currentRefineryEpoch = 0;
    if (options.evaluateRefineryAuthority) {
      const refineryDecision = await options.evaluateRefineryAuthority(input.projectKey);
      currentRefineryEpoch = refineryDecision.epoch ?? 0;
      if (!refineryDecision.authorized) {
        // Clear reconciled epoch on authority loss so re-acquiring Refinery authority
        // (even at the same epoch) always reconciles active leases before admission.
        lastReconciledRefineryEpochByProject.delete(input.projectKey);
        const detail = `Singleton Refinery authority not held (${refineryDecision.reason}): ${refineryDecision.detail}`;
        tick = { ...tick, controls: { ...tick.controls, ok: false, errors: [...tick.controls.errors, detail] } };
        return finishBlocked({ check: "refinery", detail, fix: "reconnect" });
      }
    }

    if (!liveExecutionAvailable || (!options.ports?.dispatchTask && tick.actions.some((action) => action.action.startsWith("dispatch_")))) {
      const detail = "No Factory delivery harness is available on this host.";
      return finishBlocked({ check: "harness", detail, fix: "configure_harness" });
    }

    // Singleton Refinery handoff reconciliation: on Refinery epoch bump, reconcile
    // all active remote/local leases BEFORE admitting any new work.
    const defaultLeaseRealityCheck = async (
      issue: FactoryDeliveryLoopIssueInput,
      lease: FactoryExecutionLease,
    ): Promise<FactoryLeaseRealityCheck> => {
      if (options.checkLeaseReality) {
        return await options.checkLeaseReality(input.projectKey, issue, lease);
      }
      return {
        kind: "uncertain",
        reason: "No owner/forge lease reality oracle is wired on this host.",
      };
    };

    const preTickLeaseMutations = new Map<string, FactoryDeliveryLoopIssueInput>();
    const saveReconciledLeases = () => {
      if (!preTickLeaseMutations.size) return;
      assertCurrentScope();
      store.saveIssuesBatch(input.projectKey, [...preTickLeaseMutations.values()]);
      lastSyncedIssuesByProject.delete(input.projectKey);
    };
    if (
      currentRefineryEpoch > 0
      && lastReconciledRefineryEpochByProject.get(input.projectKey) !== currentRefineryEpoch
    ) {
      const hasActiveLeases = currentIssues.some((item) => Boolean(item.executionLease));
      if (!hasActiveLeases) {
        lastReconciledRefineryEpochByProject.set(input.projectKey, currentRefineryEpoch);
      } else {
        const handoff = await reconcileLeasesOnRefineryHandoff({
          projectKey: input.projectKey,
          newRefineryEpoch: currentRefineryEpoch,
          issues: currentIssues,
          now: evaluatedAt,
          ttlMs: leaseTtlMs,
          graceMs: leaseGraceMs,
          heartbeatTracker,
          checkOwnerAndForgeReality: defaultLeaseRealityCheck,
          ...(options.releaseCpuCheckout ? { releaseCpuCheckout: options.releaseCpuCheckout } : {}),
        });
        currentIssues = handoff.issues;
        for (const mutated of handoff.mutatedIssues) {
          preTickLeaseMutations.set(mutated.id, mutated);
        }
        if (!handoff.readyForAdmission) {
          saveReconciledLeases();
          const detail = `Refinery handoff (epoch ${currentRefineryEpoch}) is holding admission fail-closed until ${handoff.heldUncertainCount} active remote lease(s) are reconciled.`;
          const reconcilingTick: FactoryDeliveryLoopTickResult = {
            ...tick,
            blockedBy: { check: "refinery", detail, fix: "retry_sync" },
            controls: {
              ...tick.controls,
              ok: false,
              errors: [
                ...tick.controls.errors,
                detail,
              ],
            },
          };
          lastTickByProject.set(input.projectKey, reconcilingTick);
          return {
            snapshot: buildSnapshot(
              input.projectKey,
              config,
              linearConnected,
              currentIssues,
              reconcilingTick,
              syncedReadyFrontIds,
              trackerMeta,
            ),
            tick: reconcilingTick,
          };
        }
        lastReconciledRefineryEpochByProject.set(input.projectKey, currentRefineryEpoch);
      }
    }

    // Bounded stale-lease reclamation: only inspect leases past grace expiry.
    const hasExpiredLease = currentIssues.some((item) => {
      if (!item.executionLease) return false;
      return isFactoryLeasePastGrace({
        projectKey: input.projectKey,
        issueId: item.id,
        lease: item.executionLease,
        now: evaluatedAt,
        graceMs: leaseGraceMs,
        heartbeatTracker,
      }).pastGrace;
    });
    if (hasExpiredLease) {
      const reclaimed = await reclaimStaleFactoryLeases({
        projectKey: input.projectKey,
        issues: currentIssues,
        now: evaluatedAt,
        ttlMs: leaseTtlMs,
        graceMs: leaseGraceMs,
        dryRun: false,
        heartbeatTracker,
        checkOwnerAndForgeReality: defaultLeaseRealityCheck,
        ...(options.releaseCpuCheckout ? { releaseCpuCheckout: options.releaseCpuCheckout } : {}),
      });
      currentIssues = reclaimed.issues;
      for (const mutated of reclaimed.mutatedIssues) {
        preTickLeaseMutations.set(mutated.id, mutated);
      }
      lastReclaimByProject.set(input.projectKey, reclaimed.result);
      if (reclaimed.result.entries.length > 0) {
        tick = {
          ...tick,
          reclaimedLeases: reclaimed.result.entries,
        };
      }
    }

    // Re-evaluate planned actions if Refinery handoff reconciliation or stale-lease
    // reclamation mutated issue lease/task state before port execution.
    const mayDispatch = tick.actions.some((action) => !action.deferredByTickCap && action.action.startsWith("dispatch_"));
    let dispatchInventory: Awaited<ReturnType<typeof observeRepoThreads>> | undefined;
    if (preTickLeaseMutations.size > 0 || (mayDispatch && options.readRepoThreads)) {
      // Authority and lease reconciliation can await other owners. Refresh
      // the thread inventory once after those waits, before any dispatch port.
      if (options.readRepoThreads) {
        try {
          dispatchInventory = await observeRepoThreads(input.projectKey);
        } catch (error) {
          // Reconciliation may already have released CPU checkouts. Persist
          // only those changes before leaving the normal live write path.
          saveReconciledLeases();
          runSignal.throwIfAborted();
          eligibleIssues = scopedCandidates();
          const detail = `Factory thread ownership could not be verified: ${error instanceof Error ? error.message : String(error)}`;
          syncWarnings.push(detail);
          return finishBlocked({ check: "sync", detail, fix: "retry_sync" });
        }
      }
      const latestThreads = dispatchInventory?.threads ?? threads;
      runSignal.throwIfAborted();
      requireLease();
      if (hydratedFromSync) {
        const latest = store.readConfig(input.projectKey);
        if (!latest?.enrolled || latest.mode !== "live") {
          return evaluateTickInternal({ ...input, dryRunOverride: true });
        }
      }
      assertCurrentScope();
      eligibleIssues = scopedCandidates();
      trackerMeta.ownership = projectOwnership(input.projectKey, currentIssues, latestThreads, openPullRequests);
      const refreshed = evaluateDeliveryLoopTick({
        config,
        issues: eligibleIssues,
        wipIssues: currentIssues,
        now: evaluatedAt,
        dryRunOverride: effectiveDryRunOverride,
        dispatchHolds: trackerMeta.ownership.holds,
        onlyIssueIds,
        ...(policy?.repoPlacement ? { repoPlacementPolicy: policy.repoPlacement } : {}),
      });
      tick = {
        ...refreshed,
        ...(tick.reclaimedLeases ? { reclaimedLeases: tick.reclaimedLeases } : {}),
      };
    }

    // Commit hydrated tracker graph to the persisted DAG ONLY after post-sync
    // abort, config re-validation, active lease, Refinery authority, and warning checks all pass.
    assertCurrentScope();
    if (commitDagSync) {
      commitDagSync();
    }

    // Build persisted JSON diff index lazily ONLY in live mode so dry-run and degraded
    // ticks perform zero issue serialization work.
    const persistedById = new Map<string, string>();
    const persistedAdoptedById = new Map<string, FactoryDeliveryLoopIssueInput>();
    if (hydratedFromSync && persistedIssues) {
      for (const item of persistedIssues) {
        if (item.adoptedThread) persistedAdoptedById.set(item.id, item);
        else persistedById.set(item.id, JSON.stringify(item));
      }
    }
    const changedAfterHydration = (issue: FactoryDeliveryLoopIssueInput) => hydratedFromSync && (
      issue.adoptedThread
        ? !isDeepStrictEqual(persistedAdoptedById.get(issue.id), issue)
        : persistedById.get(issue.id) !== JSON.stringify(issue)
    );

    const actionByIssueId = new Map<string, FactoryDeliveryLoopPlannedAction>();
    for (const action of tick.actions) {
      actionByIssueId.set(action.issueId, action);
    }

    const ports = options.ports;
    const appliedByIssueId = new Map<string, FactoryDeliveryLoopIssueInput>();
    const dispatchedIssueIds: string[] = [];
    const mutatedIssuesById = new Map<string, FactoryDeliveryLoopIssueInput>();
    const recordMutatedIssue = (item: FactoryDeliveryLoopIssueInput): void => {
      mutatedIssuesById.set(item.id, item);
    };
    let firstPortError: unknown;
    let dispatchFailure: FactoryDeliveryLoopBlocker | undefined;
    let portsCompletedCleanly = false;
    let finishDispatch: (() => void) | undefined;
    const reserveDispatch = () => {
      assertCurrentScope();
      dispatchInventory?.assertCurrent();
      finishDispatch ??= options.reserveDispatch?.();
    };
    function acquireDispatchLease(
      issue: FactoryDeliveryLoopIssueInput,
      planned: FactoryDeliveryLoopPlannedAction,
      liveTaskSpec: NonNullable<ReturnType<typeof liveTaskSpecForAction>>,
      dispatchMeta: FactoryDeliveryLoopDispatchResult | undefined,
    ): FactoryExecutionLease | undefined {
      const dispatchedTaskId = dispatchMeta?.taskId ?? `dl-${issue.id}-${planned.action}-${evaluatedAt}`;
      const leaseResult = acquireFactoryExecutionLease({
        projectKey: input.projectKey,
        issue,
        hostInstanceId: dispatchMeta?.hostInstanceId ?? options.localInstanceId ?? "local",
        ...(dispatchMeta?.hostLabel ? { hostLabel: dispatchMeta.hostLabel } : {}),
        ...(dispatchMeta?.machineId ? { machineId: dispatchMeta.machineId } : {}),
        ...(dispatchMeta?.ownerProjectKey ? { ownerProjectKey: dispatchMeta.ownerProjectKey } : {}),
        ...(dispatchMeta?.isContainedOutpost !== undefined
          ? { isContainedOutpost: dispatchMeta.isContainedOutpost }
          : {}),
        threadRef: dispatchedTaskId,
        ...(dispatchMeta?.owningWorktreePath ? { worktreePath: dispatchMeta.owningWorktreePath } : {}),
        role: liveTaskSpec.role,
        category: planned.dispatchCategory ?? liveTaskSpec.category,
        refineryEpoch: dispatchMeta?.refineryEpoch ?? currentRefineryEpoch,
        now: evaluatedAt,
        ttlMs: leaseTtlMs,
        ...(dispatchMeta?.cpuCheckoutRequestId ? { cpuCheckoutRequestId: dispatchMeta.cpuCheckoutRequestId } : {}),
        heartbeatTracker,
        allowReplaceExisting: true,
      });
      return leaseResult.ok ? leaseResult.lease : undefined;
    }
    try {
      for (const issue of currentIssues) {
        assertCurrentScope();
        const planned = actionByIssueId.get(issue.id);
        if (!planned) {
          if (
            preTickLeaseMutations.has(issue.id)
            || changedAfterHydration(issue)
          ) {
            recordMutatedIssue(issue);
          }
          appliedByIssueId.set(issue.id, issue);
          continue;
        }
        let dispatchMeta: FactoryDeliveryLoopDispatchResult | undefined;
        let triageExtras: Parameters<typeof applyPlannedActionToIssue>[5];
        let interruptSucceeded = false;
        let cleanupWorktreeSucceeded = false;
        let disarmSucceeded = false;
        let dispatchSucceeded = false;
        let placementBlocked: { reason: FactoryPlacementBlockReason; detail?: string } | undefined;
        let transitionSucceeded = false;
        // Set only when the tracker port itself moved the issue.
        let trackerTransition: { statusName?: string } | undefined;
        let labelApplied: string | undefined;
        let createdSubtasks: FactoryDeliveryLoopBlockingIssueRef[] | undefined;
        let triagePartial: PartialPortProgress["triagePartial"];
        let issuePortError: unknown;

        if (ports) {
          try {
            // Mid-run cancellation and terminal worktree cleanup execute before
            // persisting cleared liveTask or owningThreadId.
            if (planned.cancelTask) {
              const cancelInput: FactoryDeliveryLoopCancelTaskInput = {
                projectKey: input.projectKey,
                issueId: issue.id,
                issueKey: issue.key,
                ...(issue.source ? { source: issue.source } : {}),
                taskId: planned.cancelTask.taskId,
                role: planned.cancelTask.role,
                category: planned.cancelTask.category,
                reason: planned.cancelTask.reason,
                cleanupWorktree: planned.cancelTask.cleanupWorktree,
                ...(planned.cancelTask.owningThreadId ? { owningThreadId: planned.cancelTask.owningThreadId } : {}),
                ...(issue.owningWorktreePath ? { owningWorktreePath: issue.owningWorktreePath } : {}),
              };
              if (ports.interruptTask) {
                assertCurrentScope();
                await ports.interruptTask(cancelInput);
                interruptSucceeded = true;
                if (cancelInput.cleanupWorktree && cancelInput.owningThreadId && ports.cleanupWorktree) {
                  assertCurrentScope();
                  await ports.cleanupWorktree({
                    projectKey: input.projectKey,
                    issueId: issue.id,
                    issueKey: issue.key,
                    ...(issue.source ? { source: issue.source } : {}),
                    threadId: cancelInput.owningThreadId,
                    ...(issue.owningWorktreePath ? { worktreePath: issue.owningWorktreePath } : {}),
                    reason: cancelInput.reason,
                  });
                  cleanupWorktreeSucceeded = true;
                }
              } else if (ports.cancelTask) {
                assertCurrentScope();
                await ports.cancelTask(cancelInput);
                interruptSucceeded = true;
                cleanupWorktreeSucceeded = cancelInput.cleanupWorktree;
              } else if (cancelInput.cleanupWorktree && cancelInput.owningThreadId && ports.cleanupWorktree) {
                assertCurrentScope();
                await ports.cleanupWorktree({
                  projectKey: input.projectKey,
                  issueId: issue.id,
                  issueKey: issue.key,
                  ...(issue.source ? { source: issue.source } : {}),
                  threadId: cancelInput.owningThreadId,
                  ...(issue.owningWorktreePath ? { worktreePath: issue.owningWorktreePath } : {}),
                  reason: cancelInput.reason,
                });
                cleanupWorktreeSucceeded = true;
              }
            } else if (planned.cleanupWorktreeThreadId && ports.cleanupWorktree) {
              assertCurrentScope();
              await ports.cleanupWorktree({
                projectKey: input.projectKey,
                issueId: issue.id,
                issueKey: issue.key,
                ...(issue.source ? { source: issue.source } : {}),
                threadId: planned.cleanupWorktreeThreadId,
                ...(issue.owningWorktreePath ? { worktreePath: issue.owningWorktreePath } : {}),
                reason: planned.reason,
              });
              cleanupWorktreeSucceeded = true;
            }

            // Exact-head safety: always disarm auto-merge BEFORE dispatching any fix
            // or persisting mutated state.
            if (planned.disarmAutoMerge && issue.pr && ports.disarmAutoMerge) {
              assertCurrentScope();
              await ports.disarmAutoMerge({
                projectKey: input.projectKey,
                prNumber: issue.pr.number,
                headOid: issue.pr.headOid,
                reason: planned.autoMergeDisarmed?.reason ?? planned.reason,
              });
              disarmSucceeded = true;
            }

            // Jev / System One intake triage runs BEFORE spinning up a builder worktree.
            // Owner code writes labels and workflow states; the model never mutates trackers.
            if (planned.action === "dispatch_triage" && !planned.deferredByTickCap) {
              if (!ports.triageIssue) {
                throw new Error("Factory intake triage is enabled but no Jev / System One triage provider is wired.");
              }
              const triaged = await ports.triageIssue({
                projectKey: input.projectKey,
                issue,
                existingIssues: eligibleIssues,
                specNeededThreshold: config.specNeededThreshold,
                config,
                ...(policy ? { policy } : {}),
              });
              assertCurrentScope();
              const { decision, record } = triaged;
              const targetState = decision.targetDeliveryState;
              const contentFingerprint = computeDeliveryLoopContentFingerprint(issue.title, issue.description);
              let triageDisposition: FactoryDeliveryLoopRunDisposition | undefined;
              if (decision.outcome === "duplicate" && decision.duplicateOf) {
                triageDisposition = {
                  disposition: "duplicate",
                  summary: decision.reason,
                  duplicateOf: decision.duplicateOf,
                  recordedAt: record.triagedAt || evaluatedAt,
                  issueUpdatedAtWhenRecorded: issue.updatedAt,
                  issueContentFingerprint: contentFingerprint,
                };
              } else if (decision.outcome === "spec_needed") {
                triageDisposition = {
                  disposition: "blocked_needs_input",
                  summary: decision.reason,
                  question: "Specification or clarification is required before implementation.",
                  recordedAt: record.triagedAt || evaluatedAt,
                  issueUpdatedAtWhenRecorded: issue.updatedAt,
                  issueContentFingerprint: contentFingerprint,
                };
              }
              triagePartial = {
                record,
                targetState,
                ...(triageDisposition ? { disposition: triageDisposition } : {}),
              };

              if (ports.applyIssueLabel) {
                assertCurrentScope();
                await ports.applyIssueLabel({
                  projectKey: input.projectKey,
                  issueId: issue.id,
                  issueKey: issue.key,
                  ...(issue.source ? { source: issue.source } : {}),
                  ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                  label: decision.label,
                  ...(decision.duplicateOf ? { duplicateOf: decision.duplicateOf } : {}),
                });
                labelApplied = decision.label;
              } else if (isLocalDeliveryLoopIssue(issue)) {
                labelApplied = decision.label;
              }

              if (targetState !== issue.state && ports.transitionIssueState) {
                assertCurrentScope();
                trackerTransition = (await ports.transitionIssueState({
                  projectKey: input.projectKey,
                  issueId: issue.id,
                  issueKey: issue.key,
                  ...(issue.source ? { source: issue.source } : {}),
                  ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                  ...(config.linearTeamKey ? { teamKey: config.linearTeamKey } : {}),
                  previousState: issue.state,
                  nextState: targetState,
                  reason: decision.reason,
                })) ?? {};
                transitionSucceeded = true;
              } else if (targetState !== issue.state && !ports.transitionIssueState) {
                transitionSucceeded = true;
              }

              if (!decision.dispatchBuilder && ports.postIssueComment) {
                assertCurrentScope();
                await ports.postIssueComment({
                  projectKey: input.projectKey,
                  issueId: issue.id,
                  issueKey: issue.key,
                  ...(issue.source ? { source: issue.source } : {}),
                  ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                  body: formatTriageCommentBody(issue.key, {
                    ...record,
                    ...(labelApplied ? { labelApplied } : {}),
                  }),
                });
              }

              triageExtras = {
                triageResult: {
                  record,
                  nextState: targetState,
                  ...(triageDisposition ? { disposition: triageDisposition } : {}),
                  ...(labelApplied ? { labelApplied } : {}),
                },
              };
            } else {
              const isDispatchAction = planned.action.startsWith("dispatch_") && !planned.deferredByTickCap;
              if (isDispatchAction && ports.dispatchTask) {
                // Dispatch BEFORE transitioning tracker state so a busy owning thread,
                // fail-closed placement block, or provider error never pollutes Linear
                // state without a running turn.
                assertCurrentScope();
                let result: FactoryDeliveryLoopDispatchResult | void;
                try {
                  dispatchInventory?.assertCurrent();
                  result = await ports.dispatchTask({
                    projectKey: input.projectKey,
                    action: planned,
                    issue,
                    reserveDispatch,
                    ...(policy ? { policy } : {}),
                    config,
                  });
                } catch (error) {
                  const detail = error instanceof Error ? error.message : String(error);
                  dispatchFailure ??= error instanceof SupersededFactoryOwnershipError
                    ? { check: "sync", detail, fix: "retry_sync" }
                    : { check: "harness", detail, fix: "configure_harness" };
                  throw error;
                }
                if (result && typeof result === "object") {
                  dispatchMeta = result;
                  if (result.explanations?.length) planned.placementExplanations = result.explanations;
                  if (result.placed === false) {
                    placementBlocked = {
                      reason: result.blockReason ?? "no_eligible_host_with_capacity",
                      ...(result.blockDetail ? { detail: result.blockDetail } : {}),
                    };
                    planned.placementBlockedReason = placementBlocked.reason;
                    if (result.heldBy) planned.placementHeldBy = result.heldBy;
                  } else {
                    dispatchSucceeded = true;
                  }
                } else {
                  dispatchSucceeded = true;
                }
              }

              if (!placementBlocked) {
                if ((planned.triageLabelToApply || planned.duplicateOf) && ports.applyIssueLabel) {
                  assertCurrentScope();
                  await ports.applyIssueLabel({
                    projectKey: input.projectKey,
                    issueId: issue.id,
                    issueKey: issue.key,
                    ...(issue.source ? { source: issue.source } : {}),
                    ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                    ...(planned.triageLabelToApply ? { label: planned.triageLabelToApply } : {}),
                    ...(planned.duplicateOf ? { duplicateOf: planned.duplicateOf } : {}),
                  });
                  labelApplied = planned.triageLabelToApply;
                } else if (planned.triageLabelToApply && isLocalDeliveryLoopIssue(issue)) {
                  labelApplied = planned.triageLabelToApply;
                }

                if (
                  planned.recordedDisposition?.disposition === "split_into_subtasks"
                  && planned.recordedDisposition.subtasks
                  && planned.recordedDisposition.subtasks.length > 0
                  && ports.createSubtasks
                  // Subtasks carry no author, so an outsider's text would become trusted work.
                  && !isUntrustedExternalWorkItem(issue, config)
                ) {
                  assertCurrentScope();
                  createdSubtasks = await ports.createSubtasks({
                    projectKey: input.projectKey,
                    parentIssue: issue,
                    subtasks: planned.recordedDisposition.subtasks,
                  });
                }

                if (planned.nextState !== planned.state && ports.transitionIssueState) {
                  assertCurrentScope();
                  trackerTransition = (await ports.transitionIssueState({
                    projectKey: input.projectKey,
                    issueId: issue.id,
                    issueKey: issue.key,
                    ...(issue.source ? { source: issue.source } : {}),
                    ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                    ...(config.linearTeamKey ? { teamKey: config.linearTeamKey } : {}),
                    previousState: planned.state,
                    nextState: planned.nextState,
                    reason: planned.reason,
                  })) ?? {};
                  transitionSucceeded = true;
                } else if (planned.nextState !== planned.state && !ports.transitionIssueState) {
                  transitionSucceeded = true;
                }

                if (planned.action === "arm_auto_merge" && issue.pr && ports.armAutoMerge) {
                  assertCurrentScope();
                  await ports.armAutoMerge({
                    projectKey: input.projectKey,
                    prNumber: issue.pr.number,
                    headOid: issue.pr.headOid,
                  });
                } else if (
                  planned.action === "escalate"
                  && planned.notifyEscalation !== false
                  && ports.postEscalationComment
                ) {
                  assertCurrentScope();
                  await ports.postEscalationComment({
                    projectKey: input.projectKey,
                    issueId: issue.id,
                    issueKey: issue.key,
                    ...(issue.source ? { source: issue.source } : {}),
                    ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                    reason: planned.reason,
                  });
                } else if (
                  planned.action === "transition_state"
                  && planned.recordedDisposition
                  && planned.recordedDisposition.disposition !== "pr_opened"
                  && ports.postIssueComment
                ) {
                  const enrichedDisp = createdSubtasks && planned.recordedDisposition.subtasks
                    ? {
                      ...planned.recordedDisposition,
                      subtasks: planned.recordedDisposition.subtasks.map((sub, idx) => ({
                        ...sub,
                        ...(createdSubtasks?.[idx]?.id ? { createdIssueId: createdSubtasks[idx]!.id } : {}),
                        ...(createdSubtasks?.[idx]?.key && !sub.key ? { key: createdSubtasks[idx]!.key } : {}),
                      })),
                    }
                    : planned.recordedDisposition;
                  assertCurrentScope();
                  await ports.postIssueComment({
                    projectKey: input.projectKey,
                    issueId: issue.id,
                    issueKey: issue.key,
                    ...(issue.source ? { source: issue.source } : {}),
                    ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                    body: formatDispositionCommentBody(issue.key, enrichedDisp),
                  });
                }
              }

              if (labelApplied || (createdSubtasks && createdSubtasks.length > 0)) {
                triageExtras = {
                  ...(labelApplied ? { labelApplied } : {}),
                  ...(createdSubtasks && createdSubtasks.length > 0 ? { createdSubtasks } : {}),
                };
              }
            }
          } catch (error) {
            issuePortError = error;
            if (firstPortError === undefined) {
              firstPortError = error;
            }
          }
        }

        if (issuePortError !== undefined) {
          const accepted = dispatchSucceeded ? liveTaskSpecForAction(planned.action) : undefined;
          const executionLease = accepted ? acquireDispatchLease(issue, planned, accepted, dispatchMeta) : undefined;
          // Persist crash-safe partial progress for this issue without starving
          // independent issues later in the tick.
          const applied = recordTrackerTransitionStatus(applyPartialIssueProgressOnPortError({
            issue,
            planned,
            evaluatedAt,
            progress: {
              dispatchSucceeded,
              dispatchMeta,
              executionLease,
              interruptSucceeded,
              cleanupWorktreeSucceeded,
              disarmSucceeded,
              transitionSucceeded,
              labelApplied,
              createdSubtasks,
              triagePartial,
            },
            allocateDispatchSeq: () => ++dispatchRunSeq,
          }), trackerTransition);
          if (applied !== issue || preTickLeaseMutations.has(issue.id)) {
            recordMutatedIssue(applied);
          }
          appliedByIssueId.set(issue.id, applied);
          continue;
        }

        // Release stale lease / CPU checkout when a previously running task finished,
        // was cancelled, or escalated.
        const taskNoLongerRunning = Boolean(
          issue.executionLease
          && (Boolean(planned.cancelTask)
            || planned.action === "escalate"
            || !issue.liveTask
            || issue.liveTask.status !== "running"),
        );
        if (taskNoLongerRunning && issue.executionLease) {
          heartbeatTracker.clear(input.projectKey, issue.id, issue.executionLease.generation);
          if (options.releaseCpuCheckout) {
            await options.releaseCpuCheckout(issue.executionLease).catch(() => undefined);
          }
        }

        if (dispatchSucceeded) dispatchedIssueIds.push(issue.id);
        // Acquire a fresh monotonic execution lease on successful dispatch.
        const liveTaskSpec = !planned.deferredByTickCap && !placementBlocked
          ? liveTaskSpecForAction(planned.action)
          : undefined;
        const acquiredLease = liveTaskSpec ? acquireDispatchLease(issue, planned, liveTaskSpec, dispatchMeta) : undefined;

        const nextDispatchSeq = liveTaskSpec ? ++dispatchRunSeq : 0;
        const mergedExtras: Parameters<typeof applyPlannedActionToIssue>[5] = (
          triageExtras || acquiredLease || taskNoLongerRunning || placementBlocked
        )
          ? {
            ...(triageExtras ?? {}),
            ...(acquiredLease ? { executionLease: acquiredLease } : {}),
            ...(taskNoLongerRunning && !acquiredLease ? { clearExecutionLease: true } : {}),
            ...(placementBlocked ? { placementBlocked } : {}),
          }
          : undefined;
        const applied = recordTrackerTransitionStatus(
          applyPlannedActionToIssue(issue, planned, evaluatedAt, dispatchMeta, nextDispatchSeq, mergedExtras),
          trackerTransition,
        );
        const changed = applied !== issue
          || preTickLeaseMutations.has(applied.id)
          || changedAfterHydration(applied);
        if (changed) recordMutatedIssue(applied);
        appliedByIssueId.set(issue.id, applied);
      }
      portsCompletedCleanly = firstPortError === undefined && !scopeChanged();
    } finally {
      try {
        const held = options.leaseHeld();
        // The dispatch reservation still excludes a replacement during a
        // graceful shutdown, even though the runtime stops admitting new work.
        if ((held || finishDispatch) && mutatedIssuesById.size > 0) {
          const mutatedIssues = [...mutatedIssuesById.values()];
          // Persist ONLY changed issues in 1 transaction (O(K) instead of O(N)); 0 commits when idle.
          store.saveIssuesBatch(input.projectKey, mutatedIssues);
          if (dagStore) {
            syncMutatedDeliveryLoopIssuesToDag({
              projectKey: input.projectKey,
              dagStore,
              issues: mutatedIssues,
              now: evaluatedAt,
            });
          }
        }
        if (held && portsCompletedCleanly && syncWarnings.length === 0
          && syncResult && (syncResult.fullLinearSync || syncResult.githubFullSync)) {
          const retained = new Set(currentIssues.map(item => item.id));
          const retired: string[] = [];
          for (const item of syncResult.observed) {
            const complete = item.source === "github" ? syncResult.githubFullSync
              : (item.source ?? "linear") === "linear" && syncResult.fullLinearSync;
            if (complete && !retained.has(item.id)) retired.push(item.id);
          }
          if (retired.length) store.pruneIssues?.(input.projectKey, retired);
        }
      } finally {
        finishDispatch?.();
      }
    }

    if (firstPortError !== undefined) {
      if (dispatchFailure && dispatchedIssueIds.length === 0) {
        lastTickByProject.set(input.projectKey, {
          ...tick,
          blockedBy: dispatchFailure,
          controls: { ...tick.controls, ok: false, errors: [...tick.controls.errors, dispatchFailure.detail] },
        });
      }
      throw firstPortError;
    }
    requireLease();

    // For targeted manual ticks (`input.issues`), merge updated issues over all
    // persisted project issues so sibling pipeline/backlog rows never vanish
    // from the returned snapshot.
    const updatedIssues = input.issues
      ? (() => {
        const mergedById = new Map<string, FactoryDeliveryLoopIssueInput>();
        for (const existing of store.listIssues(input.projectKey)) {
          mergedById.set(existing.id, existing);
        }
        for (const issue of currentIssues) {
          const applied = appliedByIssueId.get(issue.id) ?? issue;
          mergedById.set(applied.id, applied);
        }
        return [...mergedById.values()];
      })()
      : currentIssues.map((issue) => appliedByIssueId.get(issue.id) ?? issue);

    // Keep active adopted turns in WIP and exclude dispatches that never started.
    if (tick.wipOccupancy) {
      tick = {
        ...tick,
        wipOccupancy: {
          ...tick.wipOccupancy,
          active: measureFactoryActiveWip(updatedIssues, trackerMeta.ownership.holds),
        },
      };
    }
    tick = { ...tick, dispatchedIssueIds };
    if (dispatchedIssueIds.length === 0) {
      const deferred = tick.actions.find((action) => action.deferredByTickCap);
      const placement = tick.actions.find((action) => action.placementBlockedReason);
      const placementItem = placement ? appliedByIssueId.get(placement.issueId) : undefined;
      const waitingItem = tick.actions.find((action) => action.state === "todo" && action.action === "hold");
      const hadDispatchPlan = tick.actions.some((action) => action.action.startsWith("dispatch_"));
      const placementCheck = placement?.placementBlockedReason && factoryPlacementBlockCheck(placement.placementBlockedReason);
      const blockedBy: FactoryDeliveryLoopBlocker | undefined = placementCheck
        ? {
          check: placementCheck,
          detail: placementItem?.placementBlockedDetail ?? "No eligible Factory host can start this item.",
          fix: placementCheck === "capacity" ? "retry_sync" : "reconnect",
        }
        : deferred ? {
          check: "capacity",
          detail: deferred.reason,
          fix: !config.caps.stageWip && deferred.deferredByWipCap && deferred.wipStage === "implement"
            ? "raise_cap" : "review_capacity",
        }
        : !hadDispatchPlan ? { check: "ready", detail: waitingItem?.reason ?? "No items are ready to start.", fix: "add_work" }
        : undefined;
      if (blockedBy) tick = { ...tick, blockedBy };
    }

    lastTickByProject.set(input.projectKey, tick);
    lastSyncedIssuesByProject.delete(input.projectKey);

    const visibleIssues = hydratedFromSync ? restrictLinearIntake(config, updatedIssues, fetchedLinearIssueIds) : updatedIssues;
    return {
      snapshot: buildSnapshot(input.projectKey, config, linearConnected, visibleIssues, tick, undefined, trackerMeta),
      tick,
    };
  }

  async function runScheduledSweep(): Promise<number> {
    if (stopped) return 0;
    let held: boolean;
    try {
      held = Boolean(options.leaseHeld());
    } catch (error) {
      options.onSchedulerError?.("*", error);
      return 0;
    }
    if (!held) return 0;
    let enrolledConfigs: FactoryDeliveryLoopConfig[];
    try {
      enrolledConfigs = store.listEnrolledConfigs?.() ?? [];
    } catch (error) {
      options.onSchedulerError?.("*", error);
      return 0;
    }
    options.boardChecks?.observeEnrollment(enrolledConfigs);
    if (enrolledConfigs.length === 0) return 0;

    let evaluatedCount = 0;
    for (const cfg of enrolledConfigs) {
      if (stopped) break;
      try {
        if (!options.leaseHeld()) break;
      } catch (error) {
        options.onSchedulerError?.(cfg.projectKey, error);
        break;
      }
      if (!cfg.enrolled) continue;
      if (inFlightByProject.has(cfg.projectKey)) continue;
      const lastRunAt = lastScheduledAtByProject.get(cfg.projectKey);
      const currentNow = now();
      if (lastRunAt !== undefined && currentNow - lastRunAt < cfg.tickIntervalMs) {
        continue;
      }

      inFlightByProject.add(cfg.projectKey);
      lastScheduledAtByProject.set(cfg.projectKey, currentNow);
      const finish = options.boardChecks?.beginDelivery(cfg);
      const coverage = { complete: false };
      try {
        const result = await evaluateTickInternal({ projectKey: cfg.projectKey }, coverage);
        evaluatedCount += 1;
        if (!stopped) finish?.(result, coverage.complete);
      } catch (error) {
        finish?.();
        if (!(error instanceof Error && error.name === "AbortError")) {
          options.onSchedulerError?.(cfg.projectKey, error);
        }
      } finally {
        inFlightByProject.delete(cfg.projectKey);
      }
    }
    return evaluatedCount;
  }

  function start(): void {
    if (schedulerTimer) return;
    stopped = false;
    if (abortController.signal.aborted) {
      abortController = new AbortController();
    }
    schedulerTimer = setInterval(() => {
      void runScheduledSweep().catch((error) => {
        options.onSchedulerError?.("*", error);
      });
    }, pollIntervalMs);
    schedulerTimer.unref?.();
  }

  function stop(): void {
    stopped = true;
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = undefined;
    }
    unsubscribeDag?.();
    abortController.abort();
  }

  function enrollmentChanged(projectKey: string, enrolled: boolean): void {
    options.boardChecks?.invalidate("delivery", projectKey);
    lastScheduledAtByProject.delete(projectKey);
    if (schedulerTimer && enrolled) {
      void runScheduledSweep().catch((error) => options.onSchedulerError?.(projectKey, error));
    }
  }

  async function enrollDryRun({ projectKey, linearTeamKey, linearProjectId }: {
    projectKey: string; linearTeamKey?: string; linearProjectId?: string;
  }): Promise<FactoryDeliveryLoopConfig> {
    requireLease();
    const policyTeam = linearTeamKey ?? await options.readLinearTeamKey?.(projectKey);
    requireLease();
    let previous: FactoryDeliveryLoopConfig | undefined;
    const result = store.updateConfig(projectKey, (current) => {
      previous = current;
      if (current?.mode === "live" || (current?.enrolled
        && (!linearTeamKey || linearTeamKey === current.linearTeamKey)
        && (!linearProjectId || linearProjectId === current.linearProjectId))) return current;
      const team = linearTeamKey ?? current?.linearTeamKey ?? policyTeam;
      return {
        ...(current ?? defaultFactoryDeliveryLoopConfig(projectKey)), enrolled: true, mode: "dry_run",
        ...(team ? { linearTeamKey: team } : {}),
        ...(linearProjectId ? { linearProjectId } : {}),
        updatedAt: now(),
      };
    });
    if (result.changed) {
      invalidateChangedLinearScope(projectKey, previous, result.config);
      enrollmentChanged(projectKey, true);
    }
    return result.config;
  }

  async function evaluateTick(input: Parameters<FactoryDeliveryLoopRuntime["evaluateTick"]>[0]) {
    if (inFlightByProject.has(input.projectKey)) {
      throw new Error(`A delivery loop tick is already running for project '${input.projectKey}'.`);
    }
    inFlightByProject.add(input.projectKey);
    try {
      // Manual selections can dispatch work but cannot establish full coverage.
      if (!input.dryRunOverride) options.boardChecks?.invalidate("delivery", input.projectKey);
      return await evaluateTickInternal(input);
    } finally {
      inFlightByProject.delete(input.projectKey);
    }
  }

  async function adoptThread(
    input: { projectKey: string; threadRef: string; issueKeys: string[] },
    fromCoordinator = false,
  ) {
    const { projectKey, threadRef, issueKeys } = input;
    requireLease();
    if (inFlightByProject.has(projectKey)) {
      throw new Error("Factory is updating this project's work items. Try adopting again once the update finishes.");
    }
    inFlightByProject.add(projectKey);
    try {
      const scopeRevision = linearScopeRevisionByProject.get(projectKey);
      const { config, policy, policyTeamKey, linearConnected, githubConnected, availableTrackers } = await resolveConfig(projectKey);
      const persistedIssues = store.listIssues(projectKey);
      const signal = abortController.signal;
      const synced = options.syncProjectIssues ? await readProjectTrackers({
        projectKey, config, persistedIssues, ...(policy ? { policy } : {}), signal, persistToDag: false,
      }, scopeRevision) : undefined;
      if (synced?.warnings?.length) {
        throw new Error(`Factory could not verify the tracker issues. ${synced.warnings.join(" ")}`);
      }
      const inventory = await observeRepoThreads(projectKey);
      inventory.assertCurrent();
      const { threads } = inventory;
      signal.throwIfAborted();
      requireLease();
      const current = mergeStoredConfig(projectKey, store.readConfig(projectKey), policy, policyTeamKey);
      if (linearScopeRevisionByProject.get(projectKey) !== scopeRevision
        || linearScopeKey(current.config) !== linearScopeKey(config)) {
        throw new Error("Linear scope changed while Factory was verifying this adoption. Refresh and try again.");
      }
      const thread = threads.find((row) => row.threadRef === threadRef);
      if (!thread || thread.status === "offline") throw new Error("The selected thread is no longer available for adoption.");
      if (thread.offlineHoldReason) throw new Error(thread.offlineHoldReason);
      if (thread.adoptionAllowed === false) throw new Error("The selected project's checkout is not the thread's active workspace.");

      const issues = synced?.issues ?? persistedIssues;
      const ownership = projectOwnership(projectKey, issues, threads, synced?.openPullRequests);
      const row = ownership.threads.find((entry) => entry.threadRef === threadRef);
      const adoptable = new Set(row?.adoptableIssueKeys);
      const selectedKeys = new Set(issueKeys.map((key) => key.trim().toUpperCase()));
      const fetchedIds = synced?.fetchedLinearIssueIds;
      const inScope = restrictLinearIntake(config, issues, fetchedIds);
      const selected = withoutUnavailableAtlassian(
        synced ? restrictAtlassianToFetched(inScope, synced.fetchedAtlassianIssueIds) : inScope,
        availableTrackers,
      ).filter((issue) => selectedKeys.has(issue.key.toUpperCase()));
      if (selected.length !== selectedKeys.size
        || new Set(selected.map((issue) => issue.key.toUpperCase())).size !== selectedKeys.size) {
        throw new Error("Each selected issue must identify a unique work item in this Factory project.");
      }

      const latestById = new Map(store.listIssues(projectKey).map((issue) => [issue.id, issue]));
      const initialById = new Map(persistedIssues.map((issue) => [issue.id, issue]));
      const adoptedById = new Map<string, FactoryDeliveryLoopIssueInput>();
      for (const issue of selected) {
        const latest = latestById.get(issue.id);
        if (latest?.adoptedThread && latest.owningThreadId
          && factoryOwnershipThreadKey(latest.owningThreadId) === factoryOwnershipThreadKey(threadRef)) continue;
        const canRegister = fromCoordinator && issue.state === "in_progress" && canAdoptFactoryIssue(issue)
          && ownership.holds.get(issue.id)?.kind === "tracker_in_progress";
        if ((!adoptable.has(issue.key.toUpperCase()) && !canRegister)
          || JSON.stringify(latest) !== JSON.stringify(initialById.get(issue.id))) {
          throw new Error(`${issue.key} is no longer available for adoption into this thread.`);
        }
        adoptedById.set(issue.id, {
          ...issue,
          owningThreadId: thread.threadRef,
          ...(thread.worktreePath ? { owningWorktreePath: thread.worktreePath } : {}),
          adoptedThread: true,
        });
      }
      if (adoptedById.size) saveCommandIssues(projectKey, [...adoptedById.values()]);
      if (synced?.openPullRequests) lastOpenPullRequestsByProject.set(projectKey, synced.openPullRequests);
      const observation = synced ? observeLinearScope(projectKey, current.config, synced) : undefined;
      const updated = issues.map((issue) => adoptedById.get(issue.id) ?? issue);
      lastSyncedIssuesByProject.set(projectKey, updated);
      lastTickByProject.delete(projectKey);
      const updatedOwnership = projectOwnership(projectKey, updated, threads);
      return buildSnapshot(
        projectKey, current.config, linearConnected, restrictLinearIntake(current.config, updated, fetchedIds), undefined,
        synced?.readyFrontIds,
        {
          githubConnected, availableTrackers, configSources: current.configSources, ownership: updatedOwnership,
          linearIssueCounts: observation?.counts, linearReadFailed: observation?.failed,
          atlassianIssueCounts: observation?.atlassianCounts, atlassianReadFailed: observation?.atlassianFailed,
        },
      );
    } finally {
      inFlightByProject.delete(projectKey);
    }
  }

  // Operator writes can race a scheduled sweep. Retire both its pending
  // observation and any prior all-clear as soon as the change commits.
  function saveCommandIssues(projectKey: string, issues: readonly FactoryDeliveryLoopIssueInput[]) {
    if (store.saveIssuesBatch(projectKey, issues) > 0) options.boardChecks?.invalidate("delivery", projectKey);
  }

  async function command(rawRequest: unknown): Promise<FactoryDeliveryLoopSnapshot> {
    const cmd = parseCommand(rawRequest);

    if (cmd.action === "purge_worktree_pool") {
      requireLease();
      if (!options.worktreePool) throw new Error("Factory worktree pool is unavailable.");
      await options.worktreePool.trim(cmd.projectKey, 0, true);
      return await command({ action: "snapshot", projectKey: cmd.projectKey, inspectWorktreePool: true });
    }

    if (cmd.action === "snapshot") {
      const scopeRevision = linearScopeRevisionByProject.get(cmd.projectKey);
      const {
        config,
        linearConnected,
        githubConnected,
        availableTrackers,
        configSources,
        policy,
        policyTeamKey,
      } = await resolveConfig(cmd.projectKey, cmd.linearTeamKey, cmd.cached);
      const storedIssues = store.listIssues(cmd.projectKey);
      const scope = linearScopeKey(config);
      let observed = lastLinearObservationByProject.get(cmd.projectKey);
      if (observed?.scope !== scope) observed = undefined;
      let baseIssues = cmd.cached || config.mode === "dry_run"
        ? (lastSyncedIssuesByProject.get(cmd.projectKey) ?? storedIssues)
        : storedIssues;
      let readyFrontIdsOverride: string[] | undefined;
      if (!cmd.cached && cmd.refresh && options.syncProjectIssues && (!inFlightByProject.has(cmd.projectKey) || !observed)) {
        try {
          // Share an overlapping tick's read for the same scope. Refresh stays read-only.
          const synced = await readProjectTrackers({
            projectKey: cmd.projectKey,
            config,
            persistedIssues: storedIssues,
            ...(policy ? { policy } : {}),
            signal: abortController.signal,
            persistToDag: false,
          }, scopeRevision);
          const latest = mergeStoredConfig(cmd.projectKey, store.readConfig(cmd.projectKey), policy, policyTeamKey).config;
          if (linearScopeKey(latest) === scope && linearScopeRevisionByProject.get(cmd.projectKey) === scopeRevision) {
            observed = observeLinearScope(cmd.projectKey, config, synced);
            baseIssues = synced.issues;
            if (synced.openPullRequests) lastOpenPullRequestsByProject.set(cmd.projectKey, synced.openPullRequests);
            readyFrontIdsOverride = synced.readyFrontIds;
            lastSyncedIssuesByProject.set(cmd.projectKey, baseIssues);
          }
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") throw error;
          observed = {
            scope,
            failed: Boolean(config.linearTeamKey),
            atlassianFailed: Boolean(config.atlassianProjectKey),
          };
        }
      }
      const scoped = restrictLinearIntake(config, baseIssues, observed?.ids);
      const projected = readyFrontIdsOverride !== undefined
        ? { issues: scoped, readyFrontIds: readyFrontIdsOverride }
        : projectIssuesWithDag(cmd.projectKey, scoped);
      const threads = cmd.cached
        ? repoReads.get(cmd.projectKey)?.threads ?? []
        : (await observeRepoThreads(cmd.projectKey)).threads;
      const ownership = projectOwnership(cmd.projectKey, projected.issues, threads);
      const cachedTick = lastTickByProject.get(cmd.projectKey) ?? (
        projected.issues.length > 0
          ? evaluateDeliveryLoopTick({
            config: { ...config, enrolled: true },
            issues: projected.issues,
            wipIssues: baseIssues,
            now: now(),
            dryRunOverride: true,
            dispatchHolds: ownership.holds,
            ...(policy?.repoPlacement ? { repoPlacementPolicy: policy.repoPlacement } : {}),
          })
          : undefined
      );
      const placementHosts = !cmd.cached && options.listPlacementHosts
        ? await options.listPlacementHosts(cmd.projectKey).catch(() => undefined)
        : undefined;
      const snapshot = buildSnapshot(
        cmd.projectKey,
        config,
        linearConnected,
        projected.issues,
        cachedTick,
        projected.readyFrontIds,
        {
          githubConnected,
          availableTrackers,
          configSources,
          linearIssueCounts: linearConnected ? observed?.counts : undefined,
          linearReadFailed: observed?.failed,
          atlassianIssueCounts: observed?.atlassianCounts,
          atlassianReadFailed: observed?.atlassianFailed,
          ownership,
          ...(placementHosts ? { placementHosts } : {}),
        },
      );
      if (options.worktreePool && cmd.inspectWorktreePool) {
        snapshot.worktreePool = await options.worktreePool.inspect(cmd.projectKey);
      }
      return snapshot;
    }

    if (cmd.action === "adopt_thread") {
      return adoptThread(cmd);
    }

    if (cmd.action === "reclaim_leases") {
      const dryRun = cmd.dryRun === true;
      if (!dryRun) {
        requireLease();
        if (inFlightByProject.has(cmd.projectKey)) {
          throw new Error(`A delivery loop operation is already running for project '${cmd.projectKey}'.`);
        }
        inFlightByProject.add(cmd.projectKey);
      }
      try {
        const {
          config,
          linearConnected,
          githubConnected,
          availableTrackers,
          configSources,
          policy,
        } = await resolveConfig(cmd.projectKey);
        if (!dryRun) {
          requireLease();
          if (options.evaluateRefineryAuthority) {
            const refineryDecision = await options.evaluateRefineryAuthority(cmd.projectKey);
            if (!refineryDecision.authorized) {
              throw new Error(
                `Singleton Refinery authority is required to reclaim leases (${refineryDecision.reason}): ${refineryDecision.detail}`,
              );
            }
          }
        }
        const storedIssues = store.listIssues(cmd.projectKey);
        const evaluatedAt = now();
        const reclaimed = await reclaimStaleFactoryLeases({
          projectKey: cmd.projectKey,
          issues: storedIssues,
          now: evaluatedAt,
          ttlMs: leaseTtlMs,
          graceMs: leaseGraceMs,
          ...(cmd.maxReclaim !== undefined ? { maxReclaim: cmd.maxReclaim } : {}),
          dryRun,
          heartbeatTracker,
          checkOwnerAndForgeReality: async (issue, lease) => {
            if (options.checkLeaseReality) {
              return await options.checkLeaseReality(cmd.projectKey, issue, lease);
            }
            return {
              kind: "uncertain",
              reason: "No owner/forge lease reality oracle is wired on this host.",
            };
          },
          ...(options.releaseCpuCheckout ? { releaseCpuCheckout: options.releaseCpuCheckout } : {}),
        });
        if (!dryRun && reclaimed.mutatedIssues.length > 0) {
          saveCommandIssues(cmd.projectKey, reclaimed.mutatedIssues);
          if (dagStore) {
            syncMutatedDeliveryLoopIssuesToDag({
              projectKey: cmd.projectKey,
              dagStore,
              issues: reclaimed.mutatedIssues,
              now: evaluatedAt,
            });
          }
          lastSyncedIssuesByProject.delete(cmd.projectKey);
        }
        lastReclaimByProject.set(cmd.projectKey, reclaimed.result);
        const projected = projectIssuesWithDag(cmd.projectKey, reclaimed.issues);
        const cachedTick = config.enrolled && projected.issues.length > 0
          ? evaluateDeliveryLoopTick({
            config,
            issues: projected.issues,
            now: evaluatedAt,
            dryRunOverride: true,
            ...(policy?.repoPlacement ? { repoPlacementPolicy: policy.repoPlacement } : {}),
          })
          : undefined;
        return buildSnapshot(
          cmd.projectKey,
          config,
          linearConnected,
          projected.issues,
          cachedTick,
          projected.readyFrontIds,
          {
            githubConnected,
            availableTrackers,
            configSources,
            lastReclaim: reclaimed.result,
          },
        );
      } finally {
        if (!dryRun) {
          inFlightByProject.delete(cmd.projectKey);
        }
      }
    }

    if (cmd.action === "evaluate_tick") {
      requireLease();
      // The renderer may hold a stale Todo row. Resolve selections from fresh
      // owner data instead of letting caller-supplied states override the tracker.
      const selection = cmd.issueIds ?? cmd.issues?.map((issue) => issue.id);
      return (await evaluateTick({
        projectKey: cmd.projectKey,
        dryRunOverride: cmd.dryRunOverride,
        ...(options.syncProjectIssues ? { issueIds: selection } : { issues: cmd.issues, issueIds: cmd.issueIds }),
      })).snapshot;
    }

    requireLease();
    const {
      linearConnected,
      githubConnected,
      availableTrackers,
      policy: currentPolicy,
      policyTeamKey,
    } = await resolveConfig(
      cmd.projectKey,
      cmd.action === "enroll" ? cmd.linearTeamKey : undefined,
    );
    requireLease();
    // Re-read after the awaits: from here to the save is synchronous, so the
    // command applies to the latest row. Merging the read taken before the
    // awaits would let this save erase a write that landed in between, such
    // as another command or an agent's enrollDryRun.
    const storedConfig = store.readConfig(cmd.projectKey);
    const { config: current } = mergeStoredConfig(cmd.projectKey, storedConfig, currentPolicy, policyTeamKey);
    const updatedAt = now();
    let nextConfig: FactoryDeliveryLoopConfig = current;
    const explicitPolicyKeys = new Set<PolicyDerivedDeliveryLoopKey>();
    const clearedPolicyKeys = new Set<PolicyDerivedDeliveryLoopKey>();
    let explicitStageWip = false;

    switch (cmd.action) {
      case "enroll":
        if (cmd.linearTeamKey) explicitPolicyKeys.add("linearTeamKey");
        if (cmd.linearProjectId) explicitPolicyKeys.add("linearProjectId");
        if (cmd.enabledTrackers) explicitPolicyKeys.add("enabledTrackers");
        nextConfig = {
          ...current,
          enrolled: true,
          // Opt-in ALWAYS enters dry run first, never straight to live.
          mode: "dry_run",
          ...(cmd.linearTeamKey ? { linearTeamKey: cmd.linearTeamKey } : {}),
          ...(cmd.linearProjectId ? { linearProjectId: cmd.linearProjectId } : {}),
          ...(cmd.enabledTrackers ? { enabledTrackers: normalizeEnabledTrackers(cmd.enabledTrackers) } : {}),
          updatedAt,
        };
        break;
      case "set_trackers": {
        nextConfig = { ...current, updatedAt };
        if (cmd.completeWorkflowSetup) {
          nextConfig.workflowSavedAt = Math.max(updatedAt, (current.workflowSavedAt ?? 0) + 1);
        }
        if (cmd.enabledTrackers === null) {
          // Clear the profile choice: the effective value falls back to the
          // repo `.pwragent/FACTORY.md` (or config.toml) policy, else default.
          clearedPolicyKeys.add("enabledTrackers");
          const policyTrackers = currentPolicy?.intake.trackers !== undefined
            ? normalizeEnabledTrackers(currentPolicy.intake.trackers)
            : undefined;
          delete nextConfig.enabledTrackers;
          if (policyTrackers !== undefined) nextConfig.enabledTrackers = policyTrackers;
        } else if (cmd.enabledTrackers !== undefined) {
          explicitPolicyKeys.add("enabledTrackers");
          nextConfig.enabledTrackers = normalizeEnabledTrackers(cmd.enabledTrackers);
        }
        if (cmd.redMainEnabled === null) {
          clearedPolicyKeys.add("redMainEnabled");
          delete nextConfig.redMainEnabled;
          if (currentPolicy?.intake.redMain !== undefined) {
            nextConfig.redMainEnabled = currentPolicy.intake.redMain;
          }
        } else if (cmd.redMainEnabled !== undefined) {
          explicitPolicyKeys.add("redMainEnabled");
          nextConfig.redMainEnabled = cmd.redMainEnabled;
        }
        lastSyncedIssuesByProject.delete(cmd.projectKey);
        break;
      }
      case "set_linear_team":
      case "set_linear_scope":
        nextConfig = { ...current, updatedAt };
        if (cmd.action === "set_linear_scope" && cmd.usePolicyDefaults) {
          clearedPolicyKeys.add("linearTeamKey");
          clearedPolicyKeys.add("linearProjectId");
          nextConfig.linearTeamKey = policyTeamKey;
          nextConfig.linearProjectId = currentPolicy?.intake.linearProject;
        }
        if (cmd.linearTeamKey !== undefined) {
          explicitPolicyKeys.add("linearTeamKey");
          nextConfig.linearTeamKey = cmd.linearTeamKey;
        }
        if (cmd.action === "set_linear_scope" && cmd.linearProjectId !== undefined) {
          explicitPolicyKeys.add("linearProjectId");
          nextConfig.linearProjectId = cmd.linearProjectId;
        }
        break;
      case "set_atlassian_scope":
        // Scope only: enrollment and mode are carried over unchanged.
        nextConfig = { ...current, updatedAt };
        if (cmd.usePolicyDefaults) {
          for (const key of ["atlassianSite", "atlassianProjectKey", "atlassianJql"] as const) {
            clearedPolicyKeys.add(key);
            delete nextConfig[key];
          }
          if (currentPolicy?.intake.atlassianSite !== undefined) nextConfig.atlassianSite = currentPolicy.intake.atlassianSite;
          if (currentPolicy?.intake.atlassianProject !== undefined) nextConfig.atlassianProjectKey = currentPolicy.intake.atlassianProject;
          if (currentPolicy?.intake.atlassianJql !== undefined) nextConfig.atlassianJql = currentPolicy.intake.atlassianJql;
        }
        if (cmd.atlassianSite !== undefined) {
          explicitPolicyKeys.add("atlassianSite");
          nextConfig.atlassianSite = cmd.atlassianSite;
        }
        if (cmd.atlassianProjectKey !== undefined) {
          explicitPolicyKeys.add("atlassianProjectKey");
          nextConfig.atlassianProjectKey = cmd.atlassianProjectKey;
        }
        if (cmd.atlassianJql !== undefined) {
          explicitPolicyKeys.add("atlassianJql");
          nextConfig.atlassianJql = cmd.atlassianJql;
        }
        break;
      case "set_enrolled":
        nextConfig = {
          ...current,
          enrolled: cmd.enrolled,
          mode: cmd.enrolled && !current.enrolled ? "dry_run" : current.mode,
          updatedAt,
        };
        break;
      case "set_mode":
        if (cmd.mode === "live" && !liveExecutionAvailable) {
          throw new Error("Live delivery loop execution is not yet wired for this host; dry run is available.");
        }
        if (!current.enrolled && cmd.mode === "live") {
          throw new Error("Enroll the project in dry run before switching to live mode.");
        }
        nextConfig = {
          ...current, mode: cmd.mode, updatedAt,
          ...(cmd.completeAuthoritySetup ? { authoritySaved: true } : {}),
        };
        break;
      case "set_preflight":
        nextConfig = { ...current, preflightEnabled: cmd.enabled, updatedAt };
        break;
      case "set_intake_triage":
        if (cmd.specNeededThreshold !== undefined) explicitPolicyKeys.add("specNeededThreshold");
        nextConfig = {
          ...current,
          intakeTriageEnabled: cmd.enabled,
          ...(cmd.specNeededThreshold !== undefined ? { specNeededThreshold: cmd.specNeededThreshold } : {}),
          updatedAt,
        };
        break;
      case "record_operator_reply": {
        const existingList = store.listIssues(cmd.projectKey);
        const existing = existingList.find((entry) => entry.id === cmd.issueId);
        if (!existing) {
          throw new Error(`Factory delivery loop item '${cmd.issueId}' was not found for project '${cmd.projectKey}'.`);
        }
        const replyAt = Math.max(updatedAt, (existing.lastDisposition?.recordedAt ?? 0) + 1);
        const updated: FactoryDeliveryLoopIssueInput = {
          ...existing,
          operatorReplyAt: replyAt,
          ...(cmd.replyText ? { operatorReplyText: cmd.replyText } : {}),
          updatedAt: replyAt,
        };
        saveCommandIssues(cmd.projectKey, [updated]);
        lastSyncedIssuesByProject.delete(cmd.projectKey);
        break;
      }
      case "set_worktree_pool_size":
        explicitPolicyKeys.add("worktreePoolSize");
        nextConfig = { ...current, worktreePoolSize: cmd.worktreePoolSize, updatedAt };
        break;
      case "update_caps": {
        if (cmd.caps.stageWip !== undefined) {
          explicitStageWip = true;
        }
        const mergedStageWip = cmd.caps.stageWip !== undefined
          ? {
            implement: current.caps.stageWip?.implement ?? 2,
            fix: current.caps.stageWip?.fix ?? 2,
            review: current.caps.stageWip?.review ?? 2,
            preflight: current.caps.stageWip?.preflight ?? 2,
            reservedReviewSlots: current.caps.stageWip?.reservedReviewSlots ?? 1,
            ...(current.caps.stageWip?.maxTotalConcurrent !== undefined
              ? { maxTotalConcurrent: current.caps.stageWip.maxTotalConcurrent }
              : {}),
            ...cmd.caps.stageWip,
          }
          : current.caps.stageWip;
        const { perTick: _cmdPerTick, stageWip: _cmdStageWip, ...restCaps } = cmd.caps;
        nextConfig = {
          ...current,
          caps: {
            ...current.caps,
            ...restCaps,
            perTick: {
              ...current.caps.perTick,
              ...(cmd.caps.perTick ?? {}),
            },
            ...(mergedStageWip !== undefined ? { stageWip: mergedStageWip } : {}),
          },
          updatedAt,
        };
        break;
      }
      case "set_placement_policy": {
        nextConfig = { ...current, updatedAt };
        const repoOnlyPlacement = currentPolicy?.repoPlacement;
        if (cmd.placement === null) {
          clearedPolicyKeys.add("placement");
          delete nextConfig.placement;
          if (repoOnlyPlacement !== undefined) {
            nextConfig.placement = mergePlacementPoliciesWithRatchet(undefined, repoOnlyPlacement);
          }
        } else {
          explicitPolicyKeys.add("placement");
          nextConfig.placement = mergePlacementPoliciesWithRatchet(cmd.placement, repoOnlyPlacement);
        }
        break;
      }
      case "set_item_placement": {
        const storedList = store.listIssues(cmd.projectKey);
        const existing = storedList.find((entry) => entry.id === cmd.issueId)
          ?? lastSyncedIssuesByProject.get(cmd.projectKey)?.find((entry) => entry.id === cmd.issueId);
        if (!existing) {
          throw new Error(`Factory delivery loop item '${cmd.issueId}' was not found for project '${cmd.projectKey}'.`);
        }
        const {
          placementOverride: _prevOverride,
          placementBlockedReason: _prevBlockedReason,
          placementBlockedDetail: _prevBlockedDetail,
          ...restExisting
        } = existing;
        const updated: FactoryDeliveryLoopIssueInput = {
          ...restExisting,
          ...(cmd.override !== null
            ? {
              placementOverride: {
                ...cmd.override,
                updatedAt,
              },
            }
            : {}),
          updatedAt: existing.updatedAt,
        };
        if (JSON.stringify(updated) !== JSON.stringify(existing)) {
          const persisted = { ...updated, updatedAt };
          saveCommandIssues(cmd.projectKey, [persisted]);
          const cached = lastSyncedIssuesByProject.get(cmd.projectKey);
          if (cached) {
            lastSyncedIssuesByProject.set(
              cmd.projectKey,
              cached.map((entry) => (entry.id === persisted.id ? persisted : entry)),
            );
          }
        }
        break;
      }
      case "add_owner_login": {
        const lower = cmd.login.toLowerCase();
        const exists = current.ownerLogins.some((entry) => entry.toLowerCase() === lower);
        if (!exists) {
          nextConfig = {
            ...current,
            ownerLogins: [...current.ownerLogins, cmd.login],
            updatedAt,
          };
        }
        break;
      }
      case "remove_owner_login": {
        const lower = cmd.login.toLowerCase();
        const filtered = current.ownerLogins.filter((entry) => entry.toLowerCase() !== lower);
        if (filtered.length !== current.ownerLogins.length) {
          nextConfig = {
            ...current,
            ownerLogins: filtered,
            updatedAt,
          };
        }
        break;
      }
      case "upsert_local_item": {
        const existingList = store.listIssues(cmd.projectKey);
        const existing = existingList.find((entry) => entry.id === cmd.item.id);
        if (existing && !isLocalDeliveryLoopIssue(existing)) {
          throw new Error(
            `Factory delivery loop item '${cmd.item.id}' belongs to an external tracker (${existing.source ?? "linear"}) and cannot be mutated as a local work item.`,
          );
        }
        const defaultKey = cmd.item.key
          ?? existing?.key
          ?? `LOCAL-${shortStableHash(cmd.item.id)}`;
        const upserted: FactoryDeliveryLoopIssueInput = {
          ...(existing ?? {
            labels: [],
            blockedBy: [],
            preflightStatus: "skipped" as const,
            attempts: createEmptyDeliveryLoopAttempts(),
          }),
          id: cmd.item.id,
          key: defaultKey,
          title: cmd.item.title,
          ...(cmd.item.description !== undefined
            ? { description: cmd.item.description }
            : existing?.description !== undefined
              ? { description: existing.description }
              : {}),
          source: cmd.item.source ?? (existing?.source === "local_todo" || existing?.source === "local_brief"
            ? existing.source
            : "local_brief"),
          ...(cmd.item.sourceTodoId !== undefined
            ? { sourceTodoId: cmd.item.sourceTodoId }
            : existing?.sourceTodoId !== undefined
              ? { sourceTodoId: existing.sourceTodoId }
              : {}),
          ...(cmd.item.sourceThreadUrl !== undefined
            ? { sourceThreadUrl: cmd.item.sourceThreadUrl }
            : existing?.sourceThreadUrl !== undefined
              ? { sourceThreadUrl: existing.sourceThreadUrl }
              : {}),
          state: cmd.item.state ?? existing?.state ?? "backlog",
          labels: cmd.item.labels ?? existing?.labels ?? [],
          ...(cmd.item.branchName !== undefined
            ? { branchName: cmd.item.branchName }
            : existing?.branchName !== undefined
              ? { branchName: existing.branchName }
              : {}),
          blockedBy: cmd.item.blockedBy ?? existing?.blockedBy ?? [],
          preflightStatus: cmd.item.preflightStatus ?? existing?.preflightStatus ?? "skipped",
          ...(cmd.item.placementOverride !== undefined
            ? { placementOverride: { ...cmd.item.placementOverride, updatedAt } }
            : existing?.placementOverride !== undefined
              ? { placementOverride: existing.placementOverride }
              : {}),
          ...(cmd.item.isExternalContributor !== undefined
            ? { isExternalContributor: cmd.item.isExternalContributor }
            : existing?.isExternalContributor !== undefined
              ? { isExternalContributor: existing.isExternalContributor }
              : {}),
          updatedAt: existing?.updatedAt ?? updatedAt,
        };
        if (!existing || JSON.stringify(upserted) !== JSON.stringify(existing)) {
          const persisted = { ...upserted, updatedAt };
          saveCommandIssues(cmd.projectKey, [persisted]);
          if (dagStore) {
            syncMutatedDeliveryLoopIssuesToDag({
              projectKey: cmd.projectKey,
              dagStore,
              issues: [persisted],
              now: updatedAt,
            });
          }
          lastSyncedIssuesByProject.delete(cmd.projectKey);
        }
        break;
      }
      case "transition_local_item": {
        const existingList = store.listIssues(cmd.projectKey);
        const existing = existingList.find((entry) => entry.id === cmd.issueId);
        if (!existing) {
          throw new Error(`Factory delivery loop item '${cmd.issueId}' was not found for project '${cmd.projectKey}'.`);
        }
        if (!isLocalDeliveryLoopIssue(existing)) {
          throw new Error(
            `Factory delivery loop item '${cmd.issueId}' belongs to an external tracker (${existing.source ?? "linear"}) and cannot be transitioned as a local work item.`,
          );
        }
        const movedOutOfPaused = (
          existing.state === "requires_human"
          || existing.state === "input_required"
          || existing.state === "deferred"
          || existing.state === "waiting_on_subtasks"
          || existing.state === "duplicate"
        ) && (cmd.nextState === "todo" || cmd.nextState === "in_progress");
        const nextIntakeTriage = movedOutOfPaused && existing.intakeTriage && existing.intakeTriage.outcome !== "agent_ready"
          ? (() => {
            const {
              duplicateOf: _clearedDup,
              labelApplied: prevLabelApplied,
              ...restTriage
            } = existing.intakeTriage;
            return {
              ...restTriage,
              outcome: "agent_ready" as const,
              route: "agent-ready" as const,
              reason: "Operator moved local item back to active delivery; prior triage gate overridden.",
              contentFingerprint: computeDeliveryLoopContentFingerprint(existing.title, existing.description),
              triagedAt: updatedAt,
              ...(prevLabelApplied === "agent-ready" ? { labelApplied: "agent-ready" } : {}),
            };
          })()
          : existing.intakeTriage;
        const { lastDisposition: _clearedDisp, ...restExisting } = existing;
        const updated: FactoryDeliveryLoopIssueInput = {
          ...(movedOutOfPaused ? restExisting : existing),
          state: cmd.nextState,
          ...(cmd.blockedBy !== undefined ? { blockedBy: cmd.blockedBy } : {}),
          ...(nextIntakeTriage ? { intakeTriage: nextIntakeTriage } : {}),
          updatedAt: existing.updatedAt,
        };
        if (JSON.stringify(updated) !== JSON.stringify(existing)) {
          const persisted = { ...updated, updatedAt };
          saveCommandIssues(cmd.projectKey, [persisted]);
          if (dagStore) {
            syncMutatedDeliveryLoopIssuesToDag({
              projectKey: cmd.projectKey,
              dagStore,
              issues: [persisted],
              now: updatedAt,
            });
          }
          lastSyncedIssuesByProject.delete(cmd.projectKey);
        }
        break;
      }
    }

    let nextSources = resolveDeliveryLoopConfigSources(storedConfig, currentPolicy);
    let poolCleanupWarning: string | undefined;
    if (
      cmd.action !== "upsert_local_item"
      && cmd.action !== "transition_local_item"
      && cmd.action !== "record_operator_reply"
      && cmd.action !== "set_item_placement"
    ) {
      const persisted = toStoredDeliveryLoopConfig(
        nextConfig,
        storedConfig,
        explicitPolicyKeys,
        clearedPolicyKeys,
        explicitStageWip,
      );
      store.saveConfig(persisted);
      invalidateChangedLinearScope(cmd.projectKey, current, nextConfig);
      nextSources = resolveDeliveryLoopConfigSources(persisted, currentPolicy);
      if (cmd.action === "set_worktree_pool_size") {
        try {
          await options.worktreePool?.trim(cmd.projectKey, cmd.worktreePoolSize);
        } catch (error) {
          poolCleanupWarning = error instanceof Error ? error.message : String(error);
        }
      }
    }
    if (
      cmd.action === "enroll"
      || cmd.action === "set_enrolled"
      || cmd.action === "set_mode"
      || cmd.action === "set_linear_team"
    ) {
      enrollmentChanged(cmd.projectKey, nextConfig.enrolled);
    }
    const storedIssues = store.listIssues(cmd.projectKey);
    const baseIssues = lastSyncedIssuesByProject.get(cmd.projectKey) ?? storedIssues;
    const observed = lastLinearObservationByProject.get(cmd.projectKey);
    const projected = projectIssuesWithDag(cmd.projectKey, restrictLinearIntake(
      nextConfig, baseIssues, observed?.scope === linearScopeKey(nextConfig) ? observed.ids : undefined,
    ));
    const ownership = projectOwnership(cmd.projectKey, projected.issues, repoReads.get(cmd.projectKey)?.threads ?? []);
    const tick = projected.issues.length > 0
      ? evaluateDeliveryLoopTick({
        config: { ...nextConfig, enrolled: true },
        issues: projected.issues,
        now: updatedAt,
        dryRunOverride: true,
        dispatchHolds: ownership.holds,
        ...(currentPolicy?.repoPlacement ? { repoPlacementPolicy: currentPolicy.repoPlacement } : {}),
      })
      : undefined;
    if (tick) lastTickByProject.set(cmd.projectKey, tick);
    else lastTickByProject.delete(cmd.projectKey);

    const snapshot = buildSnapshot(
      cmd.projectKey,
      nextConfig,
      availableTrackers ? availableTrackers.linear : (linearConnected || nextConfig.enrolled),
      projected.issues,
      tick,
      projected.readyFrontIds,
      { githubConnected, availableTrackers, configSources: nextSources, ownership },
    );
    if (poolCleanupWarning !== undefined && snapshot.worktreePool) {
      snapshot.worktreePool = { ...snapshot.worktreePool, cleanupWarning: poolCleanupWarning };
    }
    return snapshot;
  }

  return {
    command,
    async inspectWorktreePool(projectKey) {
      if (!options.worktreePool) throw new Error("Factory worktree pool is unavailable.");
      return options.worktreePool.inspect(projectKey);
    },
    readLinearScopeOptions: async (rawTeamKey) => {
      const teamKey = rawTeamKey === undefined ? undefined : requireText(rawTeamKey, "Linear team", 64);
      return await options.readLinearScopeOptions?.(teamKey, abortController.signal) ?? {};
    },
    readAtlassianScopeOptions: async (rawSite) => {
      const site = rawSite === undefined || rawSite === null ? undefined : normalizeAtlassianSite(rawSite);
      if (rawSite !== undefined && rawSite !== null && !site) throw new Error("Invalid Atlassian site.");
      return await options.readAtlassianScopeOptions?.(site, abortController.signal) ?? {};
    },
    adoptCoordinatorThread: (input) => adoptThread(input, true),
    enrollDryRun,
    evaluateTick,
    start,
    stop,
    runScheduledSweep,
  };
}
