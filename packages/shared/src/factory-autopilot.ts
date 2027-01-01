import type { FactoryTrackerKind } from "./factory-delivery-loop";
import type {
  FactoryDeliveryLoopStageWipCaps,
  FactoryPlacementPolicy,
} from "./factory-placement";
import type { FactoryReviewCoverageMode } from "./factory-review-coverage";
import type {
  FactoryReviewTier1ProviderPreference,
  FactoryReviewTriageSnapshot,
} from "./factory-review-triage";
import type { FactoryWorkflowStep } from "./factory-workflow";
import type { FactoryWorkItem } from "./factory-work-item";

export const FACTORY_AUTOPILOT_LANES = ["Needs you", "Agents working", "Waiting", "Intake"] as const;
export type FactoryAutopilotLane = (typeof FACTORY_AUTOPILOT_LANES)[number];

export const FACTORY_AUTOPILOT_STAGE_LABELS = ["Triage", "Spec", "Build", "Verify", "Review", "Land"] as const;
export type FactoryAutopilotStageLabel = (typeof FACTORY_AUTOPILOT_STAGE_LABELS)[number];

export const FACTORY_AUTOPILOT_STAGES = ["triage", "spec", "build", "verify", "review", "land"] as const;
export type FactoryAutopilotStage = (typeof FACTORY_AUTOPILOT_STAGES)[number];

export type FactoryAutopilotStageState = "done" | "active" | "blocked" | "waiting";
export type FactoryAutopilotTrack = Record<FactoryAutopilotStageLabel, FactoryAutopilotStageState>;

export type FactoryAutopilotMode = "off" | "observe" | "semi_auto" | "enforce";

export const FACTORY_WALKTHROUGH_QUEUES = [
  "needs_you",
  "ready_to_merge",
  "backlog",
] as const;
export type FactoryWalkthroughQueueId = (typeof FACTORY_WALKTHROUGH_QUEUES)[number];

export type FactoryWalkthroughReviewTiming = "none" | "before_message" | "after_message";

export type FactoryPrMergeableState =
  | "clean"
  | "mergeable"
  | "conflicting"
  | "dirty"
  | "blocked"
  | "unknown";

export interface FactoryLinkedThreadInfo {
  backend: string;
  threadId: string;
  threadRef: string;
  title?: string;
  updatedAt?: number;
  running: boolean;
  snoozedUntil?: number;
  settledAt?: number;
  /** Number of non-terminal (open) PRs attached to this thread. */
  openPrCount: number;
  /** True only when this PR is the sole remaining non-terminal PR on the thread and the thread is not settled. */
  canCloseAndSettle: boolean;
}

export interface FactoryClientMergeQueueEntry {
  prNumber: number;
  prUrl: string;
  headOid: string;
  method: "squash";
  armedAt: number;
  armedBy: string;
  status: "waiting" | "merging" | "merged" | "cancelled" | "blocked";
  lastReason?: string;
  updatedAt: number;
}

export type FactoryRiskBand = "low" | "medium" | "high";

export type FactorySeatCount = 0 | 1 | 2;

export const FACTORY_POLICY_PATH = ".pwragent/FACTORY.md" as const;
export const FACTORY_WORKFLOWS_DIR = ".pwragent/workflows" as const;

export const FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS = [
  "AGENTS.md",
  "**/AGENTS.md",
  "CLAUDE.md",
  "**/CLAUDE.md",
  ".agents/skills/**",
  ".github/workflows/**",
  ".pwragent/FACTORY.md",
  ".pwragent/workflows/**",
] as const;

export interface FactoryPolicySource {
  ref: string;
  commitOid: string;
  path: ".pwragent/FACTORY.md";
  found: boolean;
  rawMarkdown?: string;
}

export interface FactoryRepoWorkflowDocument {
  path: string;
  name: string;
  description?: string;
  steps?: FactoryWorkflowStep[];
  instructionsMarkdown?: string;
}

/**
 * Which open pull requests become Factory items without an explicit import.
 * - `linked` (default): only PRs attached to a local or federated PwrAgent thread.
 * - `mine`: also the authenticated GitHub viewer's own PRs.
 * - `all`: every open PR, bots included (solo or operator-owned repositories).
 */
export type FactoryPrImportPolicy = "linked" | "mine" | "all";

export interface FactoryLocalProjectPolicy {
  worktreePoolSize?: number;
  autopilotMode?: "off" | "observe" | "semi_auto";
  /** Profile-local PR import scope; repo .pwragent/FACTORY.md never sets it. */
  prImport?: FactoryPrImportPolicy;
  /** Profile-local daily spend ceiling in USD; repo .pwragent/FACTORY.md can never raise this. */
  dailySpendUsd?: number;
  /** Profile-local max concurrent runs ceiling; repo .pwragent/FACTORY.md can never raise this. */
  maxConcurrentRuns?: number;
  /** Profile-local tracker selection override. */
  enabledTrackers?: FactoryTrackerKind[];
  /** Profile-local standing merge authority toggle; repo .pwragent/FACTORY.md can never grant this. */
  standingMergeAuthority?: boolean;
  /** Profile-local Semi-auto post-merge continuation toggle for multi-PR threads. */
  autoContinueAfterMerge?: boolean;
  /** Profile-local Federation placement & Contained Outpost isolation policy. Repo .pwragent/FACTORY.md can never weaken containment. */
  placement?: FactoryPlacementPolicy;
  /** Profile-local per-stage WIP concurrency ceilings & reserved review slots. Repo .pwragent/FACTORY.md can never raise these. */
  stageWipCaps?: Partial<FactoryDeliveryLoopStageWipCaps>;
  reviewPolicy?: Partial<FactoryPolicy["review"]> & {
    /** Human approval seats by assessed risk band. A scalar applies to all bands. */
    requiredReviewers?: FactorySeatCount | Partial<Record<FactoryRiskBand, FactorySeatCount>>;
  };
  riskRouting?: FactoryRiskRouting;
  linearTeam?: string;
  linearProject?: string;
  preferredBackend?: string;
}

export interface FactoryRiskRouting {
  allowGithubApprovedReady?: boolean;
  allowLowRiskFastPath?: boolean;
  lowRiskMaxLines?: number;
  lowRiskMaxFiles?: number;
}

export function isFactoryEnvironmentId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value) && !/\.toml$/i.test(value);
}

export interface FactoryPolicy {
  worktreePoolSize?: number;
  worktreePoolSizeSource?: "repo" | "profile";
  riskRouting?: FactoryRiskRouting;
  preferredBackend?: string;
  policySource?: "local" | "repo" | "default";
  source: FactoryPolicySource;
  autopilot: {
    mode: FactoryAutopilotMode;
    /** Before applying the local ceiling. Null means verified absent, undefined means unknown. */
    repoMode?: FactoryAutopilotMode | null;
    dailySpendUsd: number;
    maxConcurrentRuns: number;
    autoContinueAfterMerge?: boolean;
    /** Effective per-stage WIP caps & reserved review slots (repo defaults clamped by profile ceilings). */
    maxConcurrentByState?: FactoryDeliveryLoopStageWipCaps;
  };
  /** Effective Federation placement & Contained Outpost isolation policy (one-way isolation ratchet). */
  placement?: FactoryPlacementPolicy;
  /** Raw repository `.pwragent/FACTORY.md` placement policy before merging profile-local `config.toml` values. */
  repoPlacement?: FactoryPlacementPolicy;
  /** Set when the project runs on several machines, so external work always needs a Contained Outpost. */
  sharedProjectIsolation?: true;
  intake: {
    linearTeam?: string;
    linearProject?: string;
    linearScopeFromProfile?: boolean;
    label: string;
    redMain: boolean;
    /** Optional repo-declared tracker sources (e.g. ["github", "local"]). */
    trackers?: FactoryTrackerKind[];
    /** Set when `trackers` came from the profile (`config.toml`) or the repo file. */
    trackersSource?: "profile" | "repo";
    /** Set when the repo file declared `intake.red_main`. */
    redMainSource?: "repo";
    /** Optional additional GitHub issue filter labels. */
    githubLabels?: string[];
    /** Repo-declared Atlassian cloud site (`example.atlassian.net`) or cloud ID. */
    atlassianSite?: string;
    /** Repo-declared Jira project key. */
    atlassianProject?: string;
    /** Repo-declared extra JQL ANDed onto the Jira project scope. */
    atlassianJql?: string;
    /**
     * True when `atlassian_jql` is present but invalid. Jira intake stops until
     * it is fixed, because reading without the filter would widen the scope.
     */
    atlassianJqlInvalid?: boolean;
    /** Repo-declared Confluence space key holding PRDs. */
    confluenceSpace?: string;
    /** Repo-declared Confluence PRD page IDs or URLs. */
    atlassianPrdPages?: string[];
  };
  triage: {
    specNeededThreshold: number;
    sensitiveForcesHuman: boolean;
  };
  verify: {
    /** Exact stem of a trusted .codex/environments/<id>.toml file. */
    environment?: string;
    environmentError?: "invalid" | "missing" | "unreadable" | "no_setup";
    /** Display metadata only. Older owners omit these fields. */
    environmentName?: string;
    availableEnvironments?: string[];
    environmentListingFailed?: boolean;
    hasVerifyBlock?: boolean;
    commands: string[];
    uiPaths: string[];
  };
  review: {
    maxRounds: number;
    laterRounds: "new_diff" | "full_diff";
    twoTierEnabled?: boolean;
    maxAgentBatches?: number;
    threshold?: number;
    concernThreshold?: number;
    driftThreshold?: number;
    tier1Provider?: FactoryReviewTier1ProviderPreference;
    /**
     * `review.coverage` in `.pwragent/FACTORY.md`: whether a settled review still
     * covers a moved head when the change keeps coverage (`substantial`, the default)
     * or only the exact reviewed commit (`exact_head`). The operator's Settings value
     * can only make this stricter.
     */
    coverage?: FactoryReviewCoverageMode;
  };
  seats: {
    byBand: Record<FactoryRiskBand, FactorySeatCount>;
    alwaysHuman: string[];
    agentApprovalCounts: false;
  };
  workflow?: {
    name?: string;
    steps: FactoryWorkflowStep[];
  };
  /** Optional Markdown instructions body below `.pwragent/FACTORY.md` YAML frontmatter. */
  instructionsMarkdown?: string;
  /** Optional workflow definitions loaded from `.pwragent/workflows/*.md` on the default branch. */
  repoWorkflows?: FactoryRepoWorkflowDocument[];
}

export type FactoryRunRole =
  | "Intake"
  | "Triage"
  | "Spec"
  | "Builder"
  | "Verifier"
  | "Reviewer"
  | "Steward"
  | "Policy"
  | "Land"
  | "Monitor";

export type FactoryRunStatus =
  | "active"
  | "needs_you"
  | "waiting"
  | "paused"
  | "taken_over"
  | "completed"
  | "cancelled";

export type FactoryRunSource =
  | {
    kind: "manual_pr";
    repository: string;
    repositoryId: string;
    prNumber: number;
    url: string;
    /** Epoch ms the operator imported this PR explicitly. Imported runs are never pruned by scope. */
    importedAt?: number;
  }
  | {
    kind: "issue";
    workItem: FactoryWorkItem;
    referenceLabel: string;
    url?: string;
  }
  | {
    kind: "red_main";
    repository: string;
    workflowName: string;
    runId?: string;
    url?: string;
  };

export function factoryRunMatchesRepository(run: FactoryRun, repository: string, repositoryId: string): boolean {
  if (run.source.kind === "manual_pr" && !run.source.repositoryId.includes("/") && !repositoryId.includes("/")) {
    return run.source.repositoryId === repositoryId;
  }
  return run.repository.toLowerCase() === repository.toLowerCase();
}

export type FactoryRunStepKind =
  | "attached_pr"
  | "triaged"
  | "spec_skipped"
  | "spec_drafted"
  | "spec_approved"
  | "builder_started"
  | "builder_opened_pr"
  | "verifier_started"
  | "verifier_passed"
  | "verifier_failed"
  | "review_started"
  | "review_round"
  | "review_settled"
  | "steward_push"
  | "seats_evaluated"
  | "enqueued"
  | "merged"
  | "post_merge"
  | "reverted"
  | "paused"
  | "resumed"
  | "taken_over"
  | "cap_hit"
  | "observe_would"
  | "snoozed"
  | "client_merge_queued"
  | "client_merge_cancelled"
  | "client_merged"
  | "closed_pr";

export type FactoryRunStepStatus = "done" | "running" | "waiting" | "gate";

export interface FactoryRunStep {
  id: string;
  stage: FactoryAutopilotStage;
  kind: FactoryRunStepKind;
  status: FactoryRunStepStatus;
  title: string;
  detail: string;
  undoNote?: string;
  wouldHave?: string;
  startedAt: number;
  completedAt?: number;
  evidenceRef?: string;
  threadRef?: string;
  spendUsd?: number;
}

export type FactoryTriageRoute = "agent-ready" | "needs-human" | "unclear" | "duplicate";
export type FactoryTriageKind = "question" | "bug" | "feature" | "chore";
export type FactoryTriageSensitiveArea =
  | "none"
  | "auth"
  | "permissions"
  | "payments"
  | "pii"
  | "migration"
  | "infra"
  | "secrets";

export interface FactoryTriageResult {
  route: FactoryTriageRoute;
  rawRoute: FactoryTriageRoute;
  kind: FactoryTriageKind;
  sensitive: FactoryTriageSensitiveArea;
  specNeeded: number;
  duplicateOf: string;
  answerOnly?: number;
  overriddenBySensitive: boolean;
  probabilities: Record<string, Record<string, number>>;
  candidates: string[];
  triagedAt: number;
  labelWritten?: string;
}

export interface FactoryApprovalRecord {
  actor: string;
  actorKind: "human" | "agent";
  commitOid: string;
  directedRun?: boolean;
  approvedAt: number;
  source: "github" | "operator";
}

export interface FactorySeatEvaluation {
  commitOid: string;
  requiredSeats: FactorySeatCount;
  band?: FactoryRiskBand;
  score?: number;
  jevMissing?: boolean;
  alwaysHumanMatches: string[];
  sensitiveMatches: Array<{ path: string; kind: string }>;
  approvals: FactoryApprovalRecord[];
  filledSeats: number;
  satisfied: boolean;
  reasons: string[];
}

export interface FactoryReviewComment {
  id: string;
  author: string;
  authorKind: "human" | "bot";
  body: string;
  path?: string;
  line?: number;
  commitOid?: string;
  url?: string;
  createdAt: number;
}

export interface FactoryReviewState {
  round: number;
  maxRounds: number;
  lastReviewedHeadOid?: string;
  lastReviewId?: string;
  lastReviewDiffScope?: "full_diff" | "new_diff";
  postedFindingKeys: string[];
  addressedCommentIds?: string[];
  pendingComments?: FactoryReviewComment[];
  settled: boolean;
  openBlockers: number;
  roundCapHit: boolean;
  stewardPushes: number;
  /** Latest two-tier review triage snapshot, strictly bound to its exact headOid. */
  triage?: FactoryReviewTriageSnapshot;
}

export interface FactoryVerificationEvidence {
  headOid: string;
  checksState: "passed" | "failed" | "pending" | "absent" | "conflict";
  verifierPassed?: boolean;
  artifacts: Array<{ kind: "command" | "screenshot" | "video" | "log"; label: string; reference?: string }>;
  verifiedAt: number;
}

export interface FactorySpecState {
  required: boolean;
  approved: boolean;
  approvedBy?: string;
  approvedAt?: number;
  specPrUrl?: string;
  openQuestions?: number;
  threadRef?: string;
}

export interface FactoryRunThreads {
  spec?: string;
  builder?: string;
  verifier?: string;
  reviewer?: string;
  steward?: string;
}

export type FactoryRunBlockerKind =
  | "checks_failed"
  | "review_blocked"
  | "round_cap"
  | "seats_needed"
  | "spec_approval"
  | "triage_human"
  | "spend_cap"
  | "concurrency_cap"
  | "merge_hold"
  | "hands_off"
  | "forge_paused"
  | "head_moved"
  | "verifier_failed"
  | "enqueue_failed"
  | "dispatch_failed"
  | "reverted";

export interface FactoryPostMergeState {
  mergedAt: number;
  mergeCommitOid?: string;
  requesterNotifiedAt?: number;
  requesterNotice?: string;
  changelogAppendedAt?: number;
  changelogEntry?: string;
  revertDetectedAt?: number;
  revertCommitOid?: string;
  revertSubject?: string;
  evalCaseId?: string;
  evalCohortPath?: string;
}

export type FactoryConditionalMergeStatus =
  | "waiting_turn"
  | "waiting_review_and_ci"
  | "merging"
  | "queued"
  | "merged"
  | "aborted"
  | "cancelled";

/** Owner-assessed evidence. A hold never confers a band or merge authority. */
export interface FactoryMergeAssessment {
  status: "assessed" | "hold";
  headOid: string;
  baseOid: string;
  band?: FactoryRiskBand;
  reason: string;
  protectedPaths: string[];
  files: Array<{ path: string; previousPath?: string; additions: number; deletions: number }>;
  additions?: number;
  deletions?: number;
  intent?: string;
  tests: string[];
  reviews: string[];
  provider?: string;
  model?: string;
  fallback?: string;
  spendUsd?: number;
  routeReason?: string;
  reservedUsd?: number;
  spendStatus?: "estimated" | "unavailable";
  diffSha256?: string;
}

export interface FactoryConditionalMergeGate {
  lowRiskOnly?: true;
  publication?: boolean;
  /** Immutable publication identity, separate from the last observed base. */
  publishedBaseOid?: string;
  reviewedHeadOid?: string;
  recommendation?: "hold" | "merge" | "human_review";
  assessment?: FactoryMergeAssessment;
  riskBand?: FactoryRiskBand;
  requiredHumanSeats?: number;
  filledHumanSeats?: number;
  baseOid?: string;
  id: string;
  projectKey: string;
  repository: string;
  prNumber: number;
  prUrl: string;
  method: "squash" | "merge" | "rebase";
  requestedSkills: string[];
  instructions: string;
  initialHeadOid?: string;
  targetHeadOid?: string;
  threadRef: string;
  threadBackend: string;
  threadId: string;
  threadInstanceId?: string;
  turnId?: string;
  queueEntryId?: string;
  status: FactoryConditionalMergeStatus;
  armedAt: number;
  updatedAt: number;
  turnCompletedAt?: number;
  decisionTodoId?: string;
  reason?: string;
}

export interface FactoryRun {
  id: string;
  projectKey: string;
  repository: string;
  sourceKey: string;
  source: FactoryRunSource;
  title: string;
  referenceLabel: string;
  /** Effective policy at run creation. PR observations refresh the live operator mode. */
  policy: FactoryPolicy;
  stage: FactoryAutopilotStage;
  status: FactoryRunStatus;
  activeRole?: FactoryRunRole;
  activeSummary?: string;
  blockerKind?: FactoryRunBlockerKind;
  blockerReason?: string;
  prNumber?: number;
  prUrl?: string;
  prDraft?: boolean;
  prFirstParty?: boolean;
  prFilesIncomplete?: boolean;
  /** Exact head on which all changed files were observed. Legacy rows acquire this on refresh. */
  prFilesHeadOid?: string;
  prLifecycle?: "open" | "closed" | "merged";
  mergeableState?: FactoryPrMergeableState;
  headOid?: string;
  baseOid?: string;
  changedFiles: string[];
  queuedInMergeQueue?: boolean;
  clientMergeQueue?: FactoryClientMergeQueueEntry;
  conditionalMergeGate?: FactoryConditionalMergeGate;
  snoozedUntil?: number;
  linkedThread?: FactoryLinkedThreadInfo;
  triage?: FactoryTriageResult;
  spec: FactorySpecState;
  verification?: FactoryVerificationEvidence;
  review: FactoryReviewState;
  seats?: FactorySeatEvaluation;
  postMerge?: FactoryPostMergeState;
  threads: FactoryRunThreads;
  /** Threads Factory started for a role before the one in `threads`. Their cost still counts. */
  replacedThreadRefs?: string[];
  /** Costs reported by steps that are no longer in `steps`: a retry replaced them, or the timeline dropped them. */
  earlierCosts?: { at: number; usd: number; threadRef?: string }[];
  steps: FactoryRunStep[];
  recordedObserveKeys?: string[];
  /**
   * What Factory's own work on this run cost, computed for each snapshot. The
   * stored value is not a cost: older versions added linked threads' lifetime
   * totals to it. Caps read `FactoryDayBudget`, never this.
   */
  spendUsd: number;
  /** Snapshot only. Lifetime list price of the operator's linked thread, which Factory did not start. */
  linkedThreadEstimateUsd?: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type FactoryObserveStepKind =
  | "triage_route"
  | "start_builder"
  | "start_review"
  | "stop_round_cap"
  | "seats"
  | "enqueue"
  | "post_merge";

export interface FactoryObserveEntry {
  id: string;
  projectKey: string;
  runId: string;
  step: FactoryObserveStepKind;
  dedupKey: string;
  commitOid?: string;
  prNumber?: number;
  wouldHaveAction: string;
  wouldHaveDetail: string;
  personAction?: string;
  agreed?: boolean;
  reverted?: boolean;
  createdAt: number;
  resolvedAt?: number;
}

export interface FactoryObserveSummaryRow {
  step: FactoryObserveStepKind;
  label: string;
  wouldHaveCount: number;
  wouldHaveSummary: string;
  personDidSummary: string;
  agreedPercent: number | null;
  resolvedCount: number;
}

export interface FactoryObserveSummary {
  windowDays: number;
  rows: FactoryObserveSummaryRow[];
  mergedCount: number;
  revertedCount: number;
  spendUsd: number;
  capUsd: number;
}

export interface FactoryAutopilotProjectSnapshot {
  projectKey: string;
  repository?: string;
  policy: FactoryPolicy;
  policySource?: "local" | "repo" | "default";
  repoPolicyFound?: boolean;
  /** Saved profile setting. Null when unset, absent from older owners. */
  localMode?: NonNullable<FactoryLocalProjectPolicy["autopilotMode"]> | null;
  policyWarnings: string[];
  /** Everything the daily cap compares, reservations included. Equals `budget.usedUsd`. */
  todaySpendUsd: number;
  /** The limit in force, after every source is applied. Equals `budget.limitUsd`. */
  dailySpendCapUsd: number;
  /** Absent from older owners. */
  budget?: import("./factory-budget").FactoryDayBudget;
  activeRunCount: number;
  maxConcurrentRuns: number;
  runs: FactoryRun[];
  /** The project's profile-local PR import policy. Absent from older owners (treat as `linked`). */
  prImport?: FactoryPrImportPolicy;
  /** Live linked threads for the project repository and its runs, keyed by normalized PR URL. */
  linkedThreadsByPrUrl?: Record<string, FactoryLinkedThreadInfo>;
  observeSummary: FactoryObserveSummary;
  observeEntries: FactoryObserveEntry[];
  observedAt: number;
}

export interface FactoryAutopilotSyncPrInput {
  prNumber: number;
  title: string;
  url: string;
  headOid?: string;
  baseOid?: string;
  mergeCommitOid?: string;
  filesIncomplete?: boolean;
  draft?: boolean;
  firstParty?: boolean;
  lifecycle?: "open" | "closed" | "merged";
  mergeableState?: FactoryPrMergeableState;
  changedFiles?: string[];
  checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
  reviewDecision?: "approved" | "changes_requested" | "review_required";
  author?: string;
  isBot?: boolean;
  hasLinkedThread?: boolean;
}

export type FactoryProfileOwnerStatus = {
  held: boolean;
  holder?: { runtimeInstanceId: string; deviceName: string; processId?: number };
};

type FactoryProfileOwnerCommand =
  | { action: "owner_status" }
  | { action: "take_over_owner"; expectedOwnerInstanceId: string };

export type FactoryAutopilotCommandResult<C extends FactoryAutopilotCommand> =
  C extends FactoryProfileOwnerCommand ? FactoryProfileOwnerStatus
    : C extends { action: "snapshot" | "update_local_policy" } ? FactoryAutopilotProjectSnapshot
    : C extends { action: "set_project_tracking" } ? { tracked: boolean }
    : unknown;

export type FactoryAutopilotCommand = FactoryProfileOwnerCommand | FactoryProjectAutopilotCommand;

export type FactoryProjectAutopilotCommand =
  | { action: "update_local_policy"; projectKey: string; patch: FactoryLocalProjectPolicy }
  | { action: "set_project_tracking"; projectKey: string; tracked: boolean }
  | { action: "snapshot"; projectKey: string; repository?: string }
  | {
    action: "sync_inventory";
    projectKey: string;
    repository: string;
    repositoryId: string;
    pullRequests: FactoryAutopilotSyncPrInput[];
    viewerLogin?: string;
    /** Open remote PR numbers (not Factory items) so stale unowned manual runs can be pruned. */
    outOfScopePrNumbers?: number[];
  }
  | {
    action: "attach_pr";
    projectKey: string;
    repository: string;
    repositoryId: string;
    prNumber: number;
    title: string;
    url: string;
    headOid?: string;
    baseOid?: string;
    draft?: boolean;
    firstParty?: boolean;
    lifecycle?: "open" | "closed" | "merged";
    mergeableState?: FactoryPrMergeableState;
    changedFiles?: string[];
    checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
    reviewDecision?: "approved" | "changes_requested" | "review_required";
    /** True when the operator explicitly imports a remote PR as a Factory item. */
    imported?: boolean;
  }
  | { action: "pause"; projectKey: string; runId: string; reason?: string }
  | { action: "resume"; projectKey: string; runId: string }
  | { action: "take_over"; projectKey: string; runId: string; actor?: string }
  | {
    action: "record_human_approval";
    projectKey: string;
    runId: string;
    actor: string;
    commitOid: string;
    directedRun?: boolean;
  }
  | {
    action: "record_observe_outcome";
    projectKey: string;
    entryId: string;
    personAction: string;
    agreed: boolean;
    reverted?: boolean;
  }
  | {
    action: "review_completed";
    projectKey: string;
    runId: string;
    headOid: string;
    reviewId: string;
    findings: Array<{ key?: string; path?: string; line?: number; severity: "blocker" | "important" | "nit"; summary: string }>;
    threadRef?: string;
    spendUsd?: number;
  }
  | {
    action: "steward_pushed";
    projectKey: string;
    runId: string;
    previousHeadOid?: string;
    headOid: string;
    summary: string;
    undoNote?: string;
    threadRef?: string;
    spendUsd?: number;
  }
  | {
    action: "observe_review_comments";
    projectKey: string;
    runId: string;
    headOid: string;
    comments: FactoryReviewComment[];
  }
  | {
    action: "assess_risk";
    filesIncomplete?: boolean;
    projectKey: string;
    runId: string;
    commitOid: string;
    changedFiles?: string[];
    band?: FactoryRiskBand;
    score?: number;
    jevMissing?: boolean;
    sensitiveMatches?: Array<{ path: string; kind: string }>;
  }
  | {
    action: "ingest_intake";
    projectKey: string;
    repository: string;
    linearIssues?: Array<{
      id: string;
      referenceLabel: string;
      title: string;
      body: string;
      labels: string[];
      teamKey?: string;
      url?: string;
    }>;
    githubIssues?: Array<{
      id: string;
      referenceLabel: string;
      title: string;
      body: string;
      labels: string[];
      repositoryId: string;
      number: number;
      url?: string;
    }>;
    redMainRuns?: Array<{
      repository: string;
      workflowName: string;
      runId: string;
      title?: string;
      url?: string;
    }>;
  }
  | {
    action: "triage_completed";
    projectKey: string;
    runId: string;
    result: FactoryTriageResult;
  }
  | {
    action: "spec_drafted";
    projectKey: string;
    runId: string;
    specPrUrl?: string;
    openQuestions?: number;
    threadRef?: string;
  }
  | {
    action: "spec_approved";
    projectKey: string;
    runId: string;
    actor: string;
  }
  | {
    action: "verifier_completed";
    projectKey: string;
    runId: string;
    headOid: string;
    passed: boolean;
    artifacts: FactoryVerificationEvidence["artifacts"];
    detail: string;
    threadRef?: string;
    spendUsd?: number;
  }
  | {
    action: "post_merge_completed";
    projectKey: string;
    runId: string;
    mergeCommitOid?: string;
    requesterNotified?: boolean;
    requesterNotice?: string;
    changelogAppended?: boolean;
    changelogEntry?: string;
  }
  | {
    action: "main_revert_detected";
    projectKey: string;
    runId: string;
    revertCommitOid: string;
    revertSubject: string;
    revertBody?: string;
    evalCaseId?: string;
    evalCohortPath?: string;
  }
  | {
    action: "snooze_run";
    projectKey: string;
    runId?: string;
    prNumber?: number;
    prUrl?: string;
    threadRef?: string;
    snoozedUntil: number | null;
  }
  | {
    action: "close_pr_and_settle";
    projectKey: string;
    runId?: string;
    prNumber: number;
    prUrl: string;
    settleThread: boolean;
  }
  | {
    action: "dispatch_thread_message";
    projectKey: string;
    runId?: string;
    prNumber?: number;
    threadRef: string;
    message?: string;
    reviewTiming: FactoryWalkthroughReviewTiming;
  }
  | {
    action: "squash_merge_pr";
    projectKey: string;
    runId?: string;
    prNumber: number;
    prUrl: string;
    headOid?: string;
  }
  | {
    action: "queue_client_auto_merge";
    projectKey: string;
    runId?: string;
    prNumber: number;
    prUrl: string;
    headOid: string;
  }
  | {
    action: "cancel_client_auto_merge";
    projectKey: string;
    runId: string;
  }
  | {
    action: "review_triage_completed";
    projectKey: string;
    runId: string;
    headOid: string;
    triage: FactoryReviewTriageSnapshot;
  }
  | {
    action: "refresh_pr_details";
    projectKey: string;
    runId?: string;
    prNumber: number;
    prUrl: string;
  };

/**
 * Matches a repository-relative POSIX path against a simple glob pattern
 * supporting `*`, `?`, and `**` segments in guaranteed polynomial time
 * without recursive backtracking.
 */
export function matchesFactoryGlob(rawPath: string, rawPattern: string): boolean {
  const pathSegments = splitRepoPathSegments(rawPath);
  const patternSegments = compileGlobPatternSegments(rawPattern);
  if (pathSegments.length === 0 || patternSegments.length === 0) return false;
  return matchSegments(pathSegments, patternSegments);
}

/**
 * Pre-splits a set of glob patterns once so matching `F` files against `P`
 * patterns normalizes and splits each pattern once (`O(P)`) and each path once
 * (`O(F)`) instead of `O(F × P)` times.
 */
export function createFactoryGlobMatcher(rawPatterns: readonly string[]): (rawPath: string) => boolean {
  const compiledPatterns: string[][] = [];
  const seen = new Set<string>();
  for (const rawPattern of rawPatterns) {
    const normalized = normalizeRepoPath(rawPattern);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    const segments = compileGlobPatternSegments(normalized);
    if (segments.length > 0) compiledPatterns.push(segments);
  }
  if (compiledPatterns.length === 0) {
    return () => false;
  }
  return (rawPath: string): boolean => {
    const pathSegments = splitRepoPathSegments(rawPath);
    if (pathSegments.length === 0) return false;
    for (const patternSegments of compiledPatterns) {
      if (matchSegments(pathSegments, patternSegments)) return true;
    }
    return false;
  };
}

function normalizeRepoPath(input: string): string {
  return input.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function splitRepoPathSegments(rawPath: string): string[] {
  return normalizeRepoPath(rawPath).split("/").filter(Boolean);
}

function compileGlobPatternSegments(rawPattern: string): string[] {
  const rawSegments = splitRepoPathSegments(rawPattern);
  const collapsed: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "**" && collapsed[collapsed.length - 1] === "**") continue;
    collapsed.push(seg);
  }
  return collapsed;
}

function matchSegments(
  path: readonly string[],
  pattern: readonly string[],
): boolean {
  let pIndex = 0;
  let qIndex = 0;
  let starPatternIndex = -1;
  let starPathIndex = 0;

  while (pIndex < path.length) {
    if (qIndex < pattern.length && pattern[qIndex] === "**") {
      if (qIndex === pattern.length - 1) return true;
      starPatternIndex = qIndex;
      starPathIndex = pIndex;
      qIndex += 1;
    } else if (qIndex < pattern.length && matchSegment(path[pIndex]!, pattern[qIndex]!)) {
      pIndex += 1;
      qIndex += 1;
    } else if (starPatternIndex !== -1) {
      starPathIndex += 1;
      pIndex = starPathIndex;
      qIndex = starPatternIndex + 1;
    } else {
      return false;
    }
  }
  while (qIndex < pattern.length && pattern[qIndex] === "**") qIndex += 1;
  return qIndex === pattern.length;
}

function matchSegment(value: string, pattern: string): boolean {
  let vi = 0;
  let pi = 0;
  let starIndex = -1;
  let matchIndex = 0;
  while (vi < value.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === value[vi])) {
      vi += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIndex = pi;
      matchIndex = vi;
      pi += 1;
    } else if (starIndex !== -1) {
      pi = starIndex + 1;
      matchIndex += 1;
      vi = matchIndex;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1;
  return pi === pattern.length;
}
