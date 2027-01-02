import type { FactoryRepoThread } from "./factory-delivery-loop";
import type { FederationCapability } from "./contracts/federation";
import type { AppServerBackendKind, ThreadGitWorkingState } from "./contracts/normalized-app-server";
import type { FactoryAutopilotMode } from "./factory-autopilot";
import type { FactoryPostMergeContinuationProjection } from "./factory-continuation";
import { isPendingTurnId } from "./turn-placeholder";
import { classifyFactoryChangedFileGroup } from "./factory-proof";
import {
  FACTORY_CODING_BUDGET_MODES,
  factoryDailyLimitRefusalReason,
  resolveFactoryCodingBudgetMode,
  type FactoryCodingBudgetMode,
  type FactoryDailyLimitRefusal,
} from "./factory-budget";
import {
  factoryBudgetHold, type FactoryBudgetHold, type FactoryBudgetHoldContext, type FactoryLocalHold,
} from "./factory-budget-hold";
export type { FactoryLocalHold } from "./factory-budget-hold";
export {
  FACTORY_CODING_BUDGET_MODES,
  resolveFactoryCodingBudgetMode,
  type FactoryCodingBudgetMode,
};

export const FACTORY_WORKFLOW_STEP_KINDS = [
  "commit",
  "review",
  "prompt",
  "rebase",
  "open_pr",
  "verify",
  "land_local",
] as const;
export type FactoryWorkflowStepKind = (typeof FACTORY_WORKFLOW_STEP_KINDS)[number];

export const FACTORY_OPEN_PR_AUTHORITIES = ["ask", "auto_draft", "auto_ready"] as const;
export type FactoryOpenPrAuthority = (typeof FACTORY_OPEN_PR_AUTHORITIES)[number];
export const FACTORY_OPEN_PR_AUTHORITY_LABELS = {
  ask: "Asks you first",
  auto_draft: "Auto (Draft PR)",
  auto_ready: "Auto (Ready PR)",
} satisfies Record<FactoryOpenPrAuthority, string>;

export const FACTORY_WORKFLOW_GATES = ["auto", "pause", ...FACTORY_OPEN_PR_AUTHORITIES] as const;
export type FactoryWorkflowGate = (typeof FACTORY_WORKFLOW_GATES)[number];

export type FactoryWorkflowPromptWhen = "always" | "logic";
export type FactoryPrMode = "early" | "late" | "local";

export function factoryOpenPrAuthority(step?: Pick<FactoryWorkflowStep, "gate" | "draft">): FactoryOpenPrAuthority {
  if (step?.gate === "auto_draft" || step?.gate === "auto_ready") return step.gate;
  if (step?.gate === "auto") return step.draft ? "auto_draft" : "auto_ready";
  return "ask";
}

export function withFactoryOpenPrAuthority(step: FactoryWorkflowStep, authority: FactoryOpenPrAuthority): FactoryWorkflowStep {
  return { ...step, gate: authority === "ask" ? "ask" : "auto", draft: authority === "auto_draft" };
}

export const MAX_FACTORY_WORKFLOW_NAME_LENGTH = 80;
export const MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH = 40;
export const MAX_FACTORY_WORKFLOW_BADGE_LENGTH = 18;
export const MAX_FACTORY_PROMPT_TEXT_LENGTH = 16_000;
export const DEFAULT_FACTORY_REVIEW_FIX_ROUNDS = 2;

export interface FactoryWorkflowStep {
  /**
   * PR Late investigation policy. "auto", the default, needs a Claude design child for UI changes,
   * except on Claude threads, which design their own. "required" needs one for every change on every
   * backend. "off" is an explicit operator exemption, never UX evidence.
   */
  uxReview?: "auto" | "required" | "off";
  /** Operator-selected catalog names, in model, simulation, scaling order. */
  auditSkills?: [string, string, string];
  /** Stable identifier within a workflow; workflow runs key step records on this id. */
  id: string;
  kind: FactoryWorkflowStepKind;
  label: string;
  /** Optional completion badge (<= 18 chars) rendered on rows, cards, and drawers. */
  badge?: string;
  /** `"ask"` applies to `open_pr` (`Ask me first`). `"pause"` pauses Semi-auto after the step passes. */
  gate: FactoryWorkflowGate;
  /** Defaults to true. `commit` and `open_pr` are always enabled. */
  enabled?: boolean;
  /** `prompt` only: run on every branch or only when Logic files changed. */
  when?: FactoryWorkflowPromptWhen;
  /** `prompt` only: inline prompt text containing optional `[$skill](path)` mentions. */
  text?: string;
  /** `prompt` only: reusable prompt snippet id (exclusive with inline `text`). */
  snippetId?: string;
  /**
   * `commit` only: optional idle minutes (5..60) before Semi-auto asks the thread to commit.
   * `null` or `undefined` disables auto-commit (explicit opt-in).
   */
  autoCommitIdleMin?: number | null;
  /** `review` only: whether Semi-auto automatically dispatches finding-fix rounds. */
  resolveFindings?: boolean;
  /** `review` only: maximum fix rounds (1..3, default 2). */
  fixRounds?: number;
  /** `open_pr` only: open the pull request as a draft. */
  draft?: boolean;
}

export interface FactoryWorkflow {
  id: string;
  name: string;
  builtin: boolean;
  revision: number;
  steps: FactoryWorkflowStep[];
}

export type FactoryPromptSnippetScope = "profile" | `directory:${string}`;

export interface FactoryPromptSnippet {
  id: string;
  name: string;
  scope: FactoryPromptSnippetScope;
  text: string;
  revision: number;
}

export type FactoryProjectModelRole = "decision" | "investigation" | "review" | "repair" | "fallback";

export type FactoryCodingRole = Exclude<FactoryProjectModelRole, "decision">;

export function reviewFloor(backend: string, model: string, effort?: string) {
  if (backend === "codex") {
    if (!["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"].includes(model) || !["high", "xhigh", "max", "ultra"].includes(effort ?? "")) {
      return "Choose GPT-6.2-Sol or GPT-6.3-Astra at High or higher for Codex review.";
    }
  } else if (effort && /^(none|minimal|low)$/i.test(effort)) {
    return "Choose at least Medium effort for independent review.";
  }
}

export interface FactoryRoleAlternative {
  backend: string;
  model: string;
  accountRef: string;
  reasoningEffort?: string;
  contextWindow?: number;
}

export type FactoryModelOptions = Partial<Record<FactoryCodingRole, {
  /** Additional operator-attested choices in dispatch order. Never tried after submission. */
  alternatives?: FactoryRoleAlternative[];
  reasoningEffort?: string;
  /** Constraint on the advertised model, never a request to enlarge its window. */
  contextWindow?: number;
  accountRef?: string;
}>> & { decision?: { accountRef: string } };

export interface FactoryModelSelection {
  models: Partial<Record<FactoryProjectModelRole, string>>;
  modelOptions?: FactoryModelOptions;
}

export interface FactoryProjectAutomation extends FactoryModelSelection {
  mode: "observe" | "live";
  paused: boolean;
  excludedThreadRefs: string[];
  repairAuthority: "ask" | "auto_push";
  mergeAuthority: "observe" | "auto_low";
  /** Operator-authorized daily ceiling in USD. Zero forbids spending. */
  spendUsd: number;
  /** Guaranteed per-invocation maximum. Absent when the cost is unknown. */
  jevMaxUsd?: number;
  /** Operator-attested upper bound per coding turn, including retries. */
  turnMaxUsd?: number;
  /**
   * Optional explicit operator opt-in (`"unlimited"`) to disable the Factory dollar budget
   * for eligible subscription-covered coding turns. Defaults to `"capped"` when omitted.
   */
  codingBudgetMode?: FactoryCodingBudgetMode;
}

export function resolveFactoryProjectAutomation(assignment?: FactoryProjectWorkflowAssignment): FactoryProjectAutomation {
  return assignment?.automation ?? {
    mode: "observe", paused: false, excludedThreadRefs: [], repairAuthority: "ask",
    mergeAuthority: "observe", spendUsd: 0, models: {},
  };
}

export type FactoryProjectSetupRequest =
  | { projectKey: string }
  | {
    projectKey: string;
    action: "preview" | "save";
    expectedRevision: string;
    reattestCosts?: boolean;
    expectedPlanDigest?: string;
    assignment: FactoryProjectWorkflowAssignment;
    tracked: boolean;
  };

/** Maximum daily admissions independent of cost or subscription. */
export const FACTORY_LAUNCH_REQUEST_CEILINGS = {
  threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8,
} as const;

/** Why Factory itself paused a held thread. An operator's own pause has no reason to repeat. */
export function factoryHoldReason(run?: Pick<FactoryWorkflowRun, "log">): string | undefined {
  return factoryHoldNote(run)?.detail;
}

/** The note Factory wrote when it held a thread. It names the step that was refused, which the plan may have left since. */
function factoryHoldNote(run?: Pick<FactoryWorkflowRun, "log">): FactoryWorkflowLogEntry | undefined {
  const note = run?.log?.findLast((entry) => entry.event === "note");
  return note?.stepLabel === "Autopilot" ? undefined : note;
}

/**
 * A hold's reason for display. It is led by the step that was refused once the
 * plan has moved to another, so a reader never takes it for that step's refusal.
 */
export function factoryHeldStepReason(hold: FactoryLocalHold | undefined, nextStepId: string | undefined): string | undefined {
  if (!hold?.reason) return undefined;
  return hold.stepLabel && hold.stepId !== nextStepId ? `${hold.stepLabel} was held: ${hold.reason}` : hold.reason;
}

/**
 * Why a PR Late receipt no longer covers the branch, so its step runs again.
 * Undefined when it still does, or when there is no receipt.
 */
export function factoryReceiptStaleReason(
  receipt: Pick<FactoryWorkflowCompletedStep, "headOid" | "baseOid" | "policyKey"> | undefined,
  current: { headOid?: string; baseOid?: string; policyKey?: string },
): string | undefined {
  if (!receipt) return undefined;
  if (receipt.policyKey && current.policyKey && receipt.policyKey !== current.policyKey) {
    return "The workflow or its settings changed since this step passed.";
  }
  if (receipt.baseOid && current.baseOid && receipt.baseOid !== current.baseOid) {
    return "The base branch moved since this step passed.";
  }
  if (current.headOid && receipt.headOid !== current.headOid) return "The branch has new commits since this step passed.";
  return undefined;
}

export function factoryLocalHold(run: Pick<FactoryWorkflowRun, "log" | "heldUntil"> | undefined, now: number): FactoryLocalHold | undefined {
  if (!run?.heldUntil || run.heldUntil <= now) return undefined;
  const note = factoryHoldNote(run);
  return {
    until: run.heldUntil,
    ...(note ? { at: note.at, stepId: note.stepId, stepLabel: note.stepLabel } : {}),
    ...(note?.detail ? { reason: note.detail } : {}),
  };
}

/** Nothing was charged or sent. The same request can be admitted once `until` starts a new UTC day. */
export class FactoryDailyLimitReached extends Error {
  readonly until: number;
  /** A higher daily limit admits the request today. `turn` alone exceeds the whole limit, so waiting never helps. */
  readonly dollars?: "spent" | "turn";
  /** Set when a limit other than Project setup's applies, so raising that one changes nothing. */
  readonly limitNote?: string;
  /** The amounts that were compared. Set with `dollars` by the ledger. */
  readonly refusal?: FactoryDailyLimitRefusal;
  constructor(message: string, until: number, dollars?: "spent" | "turn", limitNote?: string, refusal?: FactoryDailyLimitRefusal) {
    super(message);
    this.until = until;
    this.dollars = dollars;
    this.limitNote = limitNote;
    this.refusal = refusal;
  }
}

/** `then` finishes the advice for a surface that needs one more action after the limit is raised. */
export function factoryDailyLimitReason({ message, dollars, limitNote, refusal }: FactoryDailyLimitReached, then = ""): string {
  const never = dollars === "turn";
  if (dollars && refusal) return factoryDailyLimitRefusalReason(refusal, !never, then);
  if (dollars && limitNote) return message + "." + (never ? "" : " Continues after 00:00 UTC.") + " " + limitNote;
  return message + "." + (never ? "" : " Continues after 00:00 UTC.")
    + (dollars ? ` ${never ? "R" : "To continue sooner, r"}aise the daily limit in Project setup${then}.` : "");
}

/** Why a selected coding model cannot dispatch now, and which advertised models could.
 * Explanation only. It never grants authority or changes an approved model. */
export interface FactoryDispatchHold {
  model: string;
  reason: string;
  alternatives: FactoryDispatchAlternative[];
  /** Every eligible alternative, including those left out of the bounded list. */
  alternativeCount: number;
}

export interface FactoryDispatchAlternative {
  backend: string;
  model: string;
  /** Only the saved fallback under a confirmed plan is approved. Anything else needs the operator. */
  approval: "approved_fallback" | "operator";
}

/** Threads that share the same cause are counted together. */
export interface FactoryProjectDispatchHold extends FactoryDispatchHold {
  roles: ("investigation" | "review" | "repair")[];
  threadBackend: string;
  threads: number;
}

export interface FactorySubscriptionCodingPlanSummary {
  /** Every ineligible role has verified identity and billing policy, but lacks included quota. */
  quotaOnly?: true;
  eligible: boolean;
  reason?: string;
  coveredPlans?: string[];
  disclosures?: string[];
}

export interface FactoryCodingBudgetState {
  /** Requested/saved project option (`"capped"` default or `"unlimited"` opt-in). */
  mode: FactoryCodingBudgetMode;
  /** True only when subscription unlimited coding is attested, eligible, and not blocked by an explicit higher-level dollar cap or pause. */
  effectiveUnlimited: boolean;
  /** Why `mode === "unlimited"` is currently held and cannot bypass the dollar budget. */
  holdReason?: string;
}

export interface FactoryProjectSetupSnapshot {
  verifyEnvironment?: {
    source: Omit<import("./factory-autopilot").FactoryPolicySource, "rawMarkdown">;
    verify: import("./factory-autopilot").FactoryPolicy["verify"];
  };
  requestCeilings?: typeof FACTORY_LAUNCH_REQUEST_CEILINGS;
  localPolicy?: import("./factory-autopilot").FactoryLocalProjectPolicy;
  effectiveMode: FactoryAutopilotMode;
  plan: { digest: string; summaries: string[]; holds: string[]; subscriptionCoding?: FactorySubscriptionCodingPlanSummary };
  /** Effective coding budget evaluation for this setup snapshot. */
  codingBudget?: FactoryCodingBudgetState;
  /** Present on operator and Agent readback only. Schedulers decide from the authority itself. */
  dispatchHolds?: FactoryProjectDispatchHold[];
  codingChoices?: {
    backend: string;
    model: string;
    accountRef: string;
    roles: string[];
    reasoningEfforts: string[];
    contextWindow?: number;
    sessionRequirement?: string;
  }[];
  /** Present only while the saved approval matches the current model and account. */
  decisionCalls?: FactoryDecisionCallApproval;
  projectKey: string;
  revision: string;
  tracked: boolean;
  owner: { instanceId: string; label: string };
  ownership: {
    complete: boolean;
    warnings: string[];
    /** When notices follow the blocking warnings, only the first N explain an incomplete inventory. */
    blockingWarningCount?: number;
    /** Bounded explanations for local threads held because an offline or unavailable peer owns their branch or PR. */
    heldThreads?: Record<string, string>;
  };
  eligibleThreadRefs: string[];
  assignment: FactoryProjectWorkflowAssignment;
  automation: FactoryProjectAutomation;
  /** Every daily limit. `automation.spendUsd` is the lowest. */
  dailyLimits?: import("./factory-budget").FactoryDailyLimit[];
  openPrAuthority: FactoryOpenPrAuthority;
  workflow: ResolvedProjectWorkflow;
  profileWorkflow: ResolvedProjectWorkflow;
  preview: { stepId: string; automatic: boolean; reason: string }[];
}

export interface FactoryDecisionCallApproval {
  planDigest: string;
  maxUsd: number;
}

export interface FactoryProjectWorkflowAssignment {
  /** Set only by the owner after verifying an operator's cost attestation. */
  attestedPlanDigest?: string;
  /** Operator approval for decision calls alone. Binds provider, model, account
   * and per-call maximum. Never confirms a coding model or its costs. */
  decisionCalls?: FactoryDecisionCallApproval;
  automation?: FactoryProjectAutomation;
  workflowId: string;
  openPrAuthority?: FactoryOpenPrAuthority;
  override?: {
    basedOnRevision: number;
    steps: FactoryWorkflowStep[];
  };
}

export interface FactoryWorkflowLibrarySnapshot {
  workflows: FactoryWorkflow[];
  snippets: FactoryPromptSnippet[];
  assignments: Record<string, FactoryProjectWorkflowAssignment>;
}

export function withProjectOpenPrAuthority(
  library: FactoryWorkflowLibrarySnapshot, projectKey: string, openPrAuthority: FactoryOpenPrAuthority,
): FactoryWorkflowLibrarySnapshot {
  const assignment = library.assignments[projectKey] ?? { workflowId: BUILTIN_PR_EARLY_WORKFLOW_ID };
  return { ...library, assignments: { ...library.assignments, [projectKey]: { ...assignment, openPrAuthority } } };
}

export function raisesFactoryOpenPrAuthority(
  projectKey: string, library: FactoryWorkflowLibrarySnapshot, assignment: FactoryProjectWorkflowAssignment,
): boolean {
  const rank = (snapshot: FactoryWorkflowLibrarySnapshot) => FACTORY_OPEN_PR_AUTHORITIES.indexOf(
    factoryOpenPrAuthority(resolveEffectiveProjectWorkflow(projectKey, snapshot).steps.find((step) => step.kind === "open_pr")),
  );
  return rank({ ...library, assignments: { ...library.assignments, [projectKey]: assignment } }) > rank(library);
}

export const FACTORY_OPEN_PR_AUTHORITY_OPERATOR_MESSAGE = "Raise Open PR authority from Factory's operator controls.";

export interface FactoryVerificationEvidence {
  claimId: string;
  commands: Array<{ command: string; exitCode: number; outputDigest: string }>;
  /** Owner-local receipt authenticating the exact checks, outputs and Git identities. */
  signature: string;
}

export interface FactoryLaunchUxEvidence {
  childThreadId: string;
  designTurnId: string;
  designHeadOid: string;
  reviewTurnId: string;
  reviewHeadOid: string;
}

export interface FactoryWorkflowCompletedStep {
  stepId: string;
  headOid: string;
  baseOid?: string;
  patchIds?: string[];
  /** Original paid evidence. Never use this range to approve or publish. */
  sourceRange?: { headOid: string; baseOid: string };
  auditClaimId?: string;
  ux?: FactoryLaunchUxEvidence;
  /** Hash of the effective owner policy, never prompt text. */
  policyKey?: string;
  /** Independent review verified through this commit, including signed repairs. */
  reviewedHeadOid?: string;
  verification?: FactoryVerificationEvidence;
  badge?: string;
  at: number;
  turnId?: string;
  reviewId?: string;
  model?: string;
  fallback?: string;
  spendUsd?: number;
  detail?: string;
  prNumber?: number;
  prUrl?: string;
}

/** A local reservation is not evidence that a provider accepted a Factory turn. */
export function hasFactoryTurnReceipt(threadId: string, receipt: FactoryWorkflowCompletedStep): boolean {
  const id = receipt.turnId?.trim();
  return Boolean(id && !isPendingTurnId(threadId, id));
}

export interface FactoryWorkflowRunningStep {
  /** The next provider effect awaits verified subscription quota on this same claim. */
  quotaHold?: string;
  /** Paid turn is durable and awaits same-child confirmation, never a new dispatch. */
  uxHold?: string;
  stepId: string;
  startedAt: number;
  turnId?: string;
  /** Local Commit or Abort Rebase is in progress. Never settle it from a turn notification. */
  manualActionId?: string;
  /** Only the claiming owner adapter can reconcile this effect, even on restart. */
  claim?: {
    claimId: string;
    planDigest: string;
    projectKey: string;
    worktreePath: string;
    branch: string;
    baseBranch: string;
    headOid: string;
    baseOid: string;
    policyKey: string;
    approved?: boolean;
  };
}

export interface FactoryWorkflowResumedGate {
  /** One operator-added prompt waived at this range. Never a successful turn receipt. */
  skipped?: boolean;
  baseOid?: string;
  policyKey?: string;
  stepId: string;
  headOid: string;
  at: number;
}

export interface FactoryWorkflowLogEntry {
  /** Keep the admission separate from the step receipt, which a signed repair can replace. */
  attempt?: {
    role: "investigation" | "review" | "repair";
    provider?: string;
    turnId: string;
    model: string;
    reasoningEffort?: string;
    reservedUsd: number;
    /** True when admitted under subscription unlimited coding mode (no dollar reservation). */
    unlimitedCoding?: boolean;
  };
  at: number;
  stepId: string;
  stepLabel: string;
  event: "started" | "passed" | "failed" | "skipped" | "gate_resumed" | "note";
  headOid?: string;
  badge?: string;
  detail?: string;
}

export type FactoryBlockingSource = "unconfirmed_pr" | "ux" | "quota" | "failed" | "denied";

export interface FactoryBlockingReason {
  source: FactoryBlockingSource;
  stepId: string;
  stepLabel: string;
  reason: string;
  headOid?: string;
  recoverable: boolean;
}

export type FactoryPublicationHandbackStepState =
  | "done"
  | "passed"
  | "skipped"
  | "failed"
  | "ux_hold"
  | "not_done";

export interface FactoryPublicationHandbackStep {
  stepId: string;
  label: string;
  state: FactoryPublicationHandbackStepState;
}

export interface FactoryPublicationHandback {
  id: string;
  state: "active" | "publishing" | "published" | "ended";
  projectKey: string;
  backend: AppServerBackendKind;
  threadId: string;
  threadRef: string;
  worktreePath: string;
  branch: string;
  headOid: string;
  baseBranch: string;
  policyKey: string;
  /** Display only; base branch advances do not invalidate an active handback. */
  baseOid: string;
  enrollment: string;
  blocking: FactoryBlockingReason;
  steps: FactoryPublicationHandbackStep[];
  /** Present only when handed back from a proven-settled post-turn UX hold. */
  heldClaim?: { claimId: string; stepId: string; turnId?: string };
  /** Single-attempt owner token while `state === "publishing"`. */
  attemptToken?: string;
  confirmedAt: number;
  endedAt?: number;
  endReason?: string;
  prNumber?: number;
  prUrl?: string;
}

export interface FactoryPublicationHandbackPreview {
  projectKey: string;
  backend: AppServerBackendKind;
  threadId: string;
  threadRef: string;
  title: string;
  repository: string;
  branch: string;
  headOid: string;
  baseBranch: string;
  baseOid: string;
  policyKey: string;
  enrollment: string;
  blocking: FactoryBlockingReason;
  steps: FactoryPublicationHandbackStep[];
  forgeAccess: "allow" | "auto" | "ask";
  heldClaim?: { claimId: string; stepId: string; turnId?: string };
  digest: string;
}

export type FactoryPublicationHandbackRequest =
  | { action: "preview"; projectKey: string; backend: AppServerBackendKind; threadId: string }
  | { action: "confirm"; projectKey: string; backend: AppServerBackendKind; threadId: string; digest: string }
  | { action: "return"; backend: AppServerBackendKind; threadId: string; handbackId: string };

export type FactoryPublicationHandbackResponse =
  | { ok: true; action: "preview"; preview: FactoryPublicationHandbackPreview; digest: string }
  | { ok: false; action: "preview"; refusal: string }
  | { ok: true; action: "confirm"; handback: FactoryPublicationHandback; reused?: boolean }
  | { ok: true; action: "return"; handback: FactoryPublicationHandback };

export interface FactoryLocalDispatchHold {
  stepId: string;
  stepLabel: string;
  reason: string;
  at: number;
}

export interface FactoryWorkflowRun {
  threadId: string;
  backend: AppServerBackendKind;
  workflowId: string;
  done: FactoryWorkflowCompletedStep[];
  running?: FactoryWorkflowRunningStep;
  failed?: { stepId: string; headOid?: string; baseOid?: string; policyKey?: string; reason: string; at: number };
  resumedGates: FactoryWorkflowResumedGate[];
  heldUntil?: number;
  log?: FactoryWorkflowLogEntry[];
  handback?: FactoryPublicationHandback;
  updatedAt: number;
}

export type FactoryWorkflowStepPhase = "pre_pr" | "post_pr";

export type FactoryPlannedStepStatus =
  | "done"
  | "current"
  | "running"
  | "blocked"
  | "skipped"
  | "pending";

export interface FactoryPlannedStep {
  /** A turn can move the cursor back to Commit while this exact range still has a failure. */
  currentFailure?: string;
  /** Includes inferred checkpoints, which need no stored completion. */
  pauseScope?: { baseOid: string; policyKey: string };
  step: FactoryWorkflowStep;
  phase: FactoryWorkflowStepPhase;
  status: FactoryPlannedStepStatus;
  subLabel?: string;
  blockedReason?: string;
  stale?: boolean;
  badgeApplied?: { label: string; stale: boolean; headOid: string };
}

export interface FactoryLocalBadge {
  stepId: string;
  stepLabel: string;
  label: string;
  stale: boolean;
  headOid: string;
}

export type FactoryLocalDispositionLane = "needs_you" | "pre_pr";
export type FactoryLocalPillKind = "blocked" | "decision" | "running" | "paused";

export interface FactoryLocalDisposition {
  lane: FactoryLocalDispositionLane;
  reasonRank: 1 | 2;
  pill: string;
  pillKind: FactoryLocalPillKind;
  reasonLine: string;
  auto: boolean;
  nextStep?: FactoryPlannedStep;
  pausedAfter?: FactoryPlannedStep;
  /** Set instead of `auto` while this turn keeps Factory from starting or finishing `nextStep`. Owner machine only. */
  stoppedTurn?: FactoryStoppedTurn;
}

/** A thread's latest turn, when it didn't complete. Derived from the turn, so a later completed one clears it. */
export interface FactoryStoppedTurn {
  turnId: string;
  status: "interrupted" | "cancelled" | "failed";
}

export function isStoppedTurnStatus(status: string | undefined): status is FactoryStoppedTurn["status"] {
  return status === "interrupted" || status === "cancelled" || status === "failed";
}

export interface FactoryLocalReviewState {
  status: "none" | "running" | "open" | "clean";
  baseOid?: string;
  reviewedHeadOid?: string;
  open: number;
  rounds: number;
  headOid?: string;
  reviewId?: string;
  findings?: Array<{ id: string; title: string; priority?: number }>;
}

export interface FactoryLocalGitSummary {
  dirtyFiles: number;
  localDeliveryBranchReady?: boolean;
  dirtyAdditions: number;
  dirtyDeletions: number;
  untrackedFiles: number;
  unpushedCommits: number;
  baseAheadCommitCount?: number;
  baseBehindCommitCount?: number;
  isBehindBase?: boolean;
  rebaseInProgress?: boolean;
  conflictedFiles?: string[];
  changedFiles?: string[];
  baseTipCommit?: string;
  branchAdditions?: number;
  branchDeletions?: number;
}

export const FACTORY_FEDERATION_CAPABILITY = "factory_federation_v1" satisfies FederationCapability;
export const FACTORY_PEER_LOCAL_ITEMS_LIMIT = 100;

export interface FactoryLocalItem {
  /** Viewer-only. A missing hold is meaningful only with a negotiated recovery response. */
  peerReportsHolds?: true;
  canSkipPrompt?: boolean;
  /** Owner-only scheduler denial for the exact head, base and policy. Stripped for federation peers. */
  dispatchHold?: FactoryLocalDispatchHold;
  /** Owner-only unconfirmed operator PR flag. Stripped for federation peers. */
  unconfirmedPr?: boolean;
  /** Stable row key (`thread:${backend}:${threadId}` or federated variant). */
  key: `thread:${string}`;
  projectKey: string;
  projectLabel: string;
  /** Canonical repository key (`host/owner/repo`) for cross-machine matching. */
  repositoryKey?: string;
  /** Owning peer's local `directory:...` project key when projected from a remote peer. */
  ownerProjectKey?: string;
  backend: AppServerBackendKind;
  threadId: string;
  threadRef: string;
  title: string;
  model?: string;
  harnessLabel?: string;
  peer?: { instanceId: string; instanceLabel: string; status?: string; verifyRetryUnavailable?: string };
  worktreePath?: string;
  branch?: string;
  detached: boolean;
  baseBranch: string;
  headOid?: string;
  agentRunning: boolean;
  lastTurnSummary?: string;
  lastActivityAt: number;
  idleSinceAt?: number;
  snoozedUntil?: number;
  git: FactoryLocalGitSummary;
  review: FactoryLocalReviewState;
  workflowId: string;
  workflowName: string;
  policyKey?: string;
  prMode: FactoryPrMode;
  localLandingWarning?: string;
  plan: FactoryPlannedStep[];
  disposition: FactoryLocalDisposition;
  badges: FactoryLocalBadge[];
  run?: FactoryWorkflowRun;
  /** Separate multi-PR post-merge continuation state when an unhandled merged PR has remaining chunks. */
  continuation?: FactoryPostMergeContinuationProjection;
  /** True when the thread has opted into the multi-PR post-merge continuation loop. */
  continuationLoopEnabled?: boolean;
  /** Local owner-only projection when PR Late upfront UX evidence is missing, pending, or awaiting same-child review. */
  uxAction?: FactoryLaunchUxActionState;
}

export type FactoryLaunchUxActionKind =
  | "start_design"
  | "restart_design"
  | "review_implementation"
  | "pending";

export interface FactoryLaunchUxActionState {
  kind: FactoryLaunchUxActionKind;
  /** Effective `investigate.uxReview` policy (`"auto"` or `"required"`). Never mutated by UX actions. */
  policy: "auto" | "required";
  headOid: string;
  baseOid: string;
  policyKey: string;
  /** Clean planning baseline commit OID (merge-base with `baseOid`) when a clean restart is required. */
  restartBaselineOid?: string;
  /** Number of commits ahead of `restartBaselineOid` that will be preserved before resetting. */
  preservedCommitCount?: number;
  /** True when an existing UX design ran after implementation commits or after a rollback. */
  lateDesign?: boolean;
  childThreadId?: string;
  childThreadRef?: string;
  designHeadOid?: string;
  designTurnId?: string;
  /** True for a `pending` turn that stopped without a recorded result. Only the operator can continue it. */
  stalled?: boolean;
  /** Durable local Git ref where existing commits were preserved during a clean restart. */
  preservedRef?: string;
  /** Commit OID preserved at `preservedRef` during a clean restart. */
  preservedHeadOid?: string;
  /** Clear explanation of what is missing and why a clean restart is or is not required. */
  explanation: string;
  refusal?: string;
}

export interface FactoryLaunchUxApproval {
  headOid: string;
  baseOid: string;
  policyKey: string;
  /** Required for `review_implementation` to bind the exact upfront design child and turn. */
  childThreadId?: string;
  designTurnId?: string;
  designHeadOid?: string;
}

export interface FactoryLaunchUxRestartConsent {
  headOid: string;
  baseOid: string;
  policyKey: string;
  baselineOid: string;
}

export type FactoryLaunchUxActionRequestPayload =
  | {
    action: "restart_baseline";
    projectKey: string;
    backend: AppServerBackendKind;
    threadId: string;
    /** Separate explicit operator consent for preserving commits and resetting the branch to `baselineOid`. */
    restartConsent: FactoryLaunchUxRestartConsent;
    /** Always refused when targeting a remote peer. */
    instanceId?: string;
  }
  | {
    action: "start_design" | "review_implementation";
    projectKey: string;
    backend: AppServerBackendKind;
    threadId: string;
    /** Explicit operator approval for launching a paid Claude opus[1m] high child turn. */
    approval: FactoryLaunchUxApproval;
    /** Always refused when targeting a remote peer. */
    instanceId?: string;
  };

export interface FactoryLaunchUxActionResultPayload {
  ok: true;
  action: "restarted_baseline" | "ux_design_started" | "ux_review_started";
  headOid: string;
  baselineOid?: string;
  preservedRef?: string;
  preservedHeadOid?: string;
  childThreadId?: string;
  childThreadRef?: string;
  turnId?: string;
}

export type FactorySkillOriginKind = "repo" | "user" | "builtin";

export interface FactoryProjectSkillCatalogEntry {
  harness: string;
  name: string;
  description?: string;
  path?: string;
  origin: FactorySkillOriginKind;
  enabled?: boolean;
  mentionOnly?: boolean;
}

export interface FactoryProjectSkill {
  name: string;
  description?: string;
  /** Repo-relative path for repo skills, `~/`-prefixed for user skills, undefined for pathless built-ins. */
  path?: string;
  /** Absolute path when known, used for tooltip inspection. */
  absolutePath?: string;
  origin: FactorySkillOriginKind;
  harnesses: string[];
  allHarnesses: string[];
  missingHarnesses: string[];
  /** Count of distinct SKILL.md paths merged into this entry. */
  sources: number;
}

export interface FactoryProjectSkillsResponse {
  /** Enabled, mentionable skills actually reported by each harness, before repository deduplication. */
  auditCatalog?: Record<string, string[]>;
  projectKey: string;
  configuredHarnesses: string[];
  skills: FactoryProjectSkill[];
}

export type FactoryAdvanceLocalStepOverrideKind =
  | "open_pr_now"
  | "skip"
  | "continue_gate"
  | "continue_without_fixing"
  | "abort_rebase"
  | "hold"
  | "release_hold"
  | "commit_only";

export type FactoryLocalLandingMethod = "squash" | "fast_forward";

export interface FactoryReadLocalItemsRequest {
  projectKeys: string[];
  /** Peer-tracked repositories visible in Backlog only. Never schedule work for them. */
  recoveryRepositories?: string[];
  /** Selected thread only. Read-only, including when the viewer has no local project. */
  verifyThread?: { backend: AppServerBackendKind; threadId: string; instanceId?: string; repositoryKey?: string };
}

export interface FactoryPeerLocalItemsRequest {
  /** Canonical `host/owner/repo` repository keys to match on the owning peer. */
  repositoryKeys: string[];
  /** Read active thread ownership for these repositories without building pre-PR workflow rows. */
  deliveryOwnership?: true;
  verifyThread?: { backend: AppServerBackendKind; threadId: string };
}

export interface FactoryPeerLocalItemsResponse {
  items: FactoryLocalItem[];
  truncated?: boolean;
  /** Present when the owner completed an authoritative ownership read. */
  deliveryOwnership?: Record<string, FactoryRepoThread[]>;
}

export interface FactoryAdvanceLocalStepRequestPayload {
  projectKey: string;
  backend: AppServerBackendKind;
  threadId: string;
  stepId: string;
  /** One local operator decision, bound to the displayed publication evidence. */
  approval?: { headOid: string; baseOid: string; policyKey: string; stoppedTurnId?: string };
  /** Retry only this failed Verify. Never authorizes publication or continuing a gate. */
  verifyRetry?: { headOid: string; baseOid: string; policyKey: string; failedAt: number };
  override?: FactoryAdvanceLocalStepOverrideKind;
  commitMessage?: string;
  branchName?: string;
  draft?: boolean;
  landing?: { method: FactoryLocalLandingMethod; headOid: string; baseOid: string };
  /** Owning Federation peer when advancing a remote pre-PR thread. */
  instanceId?: string;
  /** Owning peer's local `directory:...` project key when advancing remotely. */
  ownerProjectKey?: string;
}

export interface FactoryAdvanceLocalStepResultPayload {
  ok: true;
  action: string;
  prNumber?: number;
  prUrl?: string;
  commit?: string;
  warnings?: string[];
}

export interface FactoryOpenLocalPrRequestPayload {
  projectKey: string;
  backend: AppServerBackendKind;
  threadId: string;
  draft?: boolean;
  title?: string;
  body?: string;
  branchName?: string;
  ignoreBehindBase?: boolean;
  /** Owning Federation peer when opening a PR for a remote pre-PR thread. */
  instanceId?: string;
  /** Owning peer's local `directory:...` project key when opening remotely. */
  ownerProjectKey?: string;
}

export interface FactoryOpenLocalPrResultPayload {
  ok: true;
  prNumber: number;
  prUrl: string;
  branch: string;
  headOid: string;
}

export interface FactoryListProjectSkillsRequestPayload {
  projectKey: string;
}

export const BUILTIN_PR_EARLY_WORKFLOW_ID = "pr-early";
export const BUILTIN_PR_LATE_WORKFLOW_ID = "pr-late";
export const BUILTIN_LOCAL_DELIVERY_WORKFLOW_ID = "local-delivery";

export const FACTORY_PR_LATE_SKILLS = [
  "model-based-bug-hunt", "ge-deterministic-simulation-testing", "ge-scaling-audit",
] as const;

export const FACTORY_REPO_AUDITS = ["model-based-bug-hunt", "dst-state-machine-audit", "pwragent-scaling-audit"] as const;

export function factoryAuditSkills(available: readonly string[], override?: FactoryWorkflowStep["auditSkills"]) {
  const names = new Set(available);
  return override ?? FACTORY_REPO_AUDITS.map((name, index) => names.has(name) ? name : FACTORY_PR_LATE_SKILLS[index]!);
}

export const FACTORY_UX_TITLE = "Factory UX design";
export const FACTORY_UX_PLANNING = 'Claude threads design and implement UI or workflow work themselves unless uxReview is required. In other threads, or when it is required, request operator authority before that work for a Claude handoff_task titled "Factory UX design" (model opus[1m], high, same_workspace, subthread, environment none). Ask for design ending with FACTORY_UX_DESIGN <full HEAD>. Wait for completion before editing. Resume that child after implementation to review and confirm all fixes, ending with FACTORY_UX_CLEAR <full HEAD> only when clear.';

export const FACTORY_PR_LATE_INVESTIGATION_PROMPT = "Use the three selected project audits on this branch’s changes. Find and fix problems before publication. Test the rules against an independent model, replay credible async failures, and measure growing work at matched sizes where applicable. Record why any technique does not apply. Reproduce failures before fixing them, keep small named regressions, and commit signed fixes locally. Do not push or open a PR.";

export const FACTORY_UX_MODEL = "opus[1m]";
export const FACTORY_UX_REASONING_EFFORT = "high";

export const BUILTIN_FACTORY_WORKFLOWS: readonly FactoryWorkflow[] = [
  {
    id: BUILTIN_PR_EARLY_WORKFLOW_ID,
    name: "PR Early",
    builtin: true,
    revision: 1,
    steps: [
      {
        id: "commit",
        kind: "commit",
        label: "Commit",
        gate: "auto",
        enabled: true,
        autoCommitIdleMin: null,
      },
      {
        id: "open_pr",
        kind: "open_pr",
        label: "Open PR",
        gate: "ask",
        enabled: true,
        draft: false,
      },
    ],
  },
  {
    id: BUILTIN_PR_LATE_WORKFLOW_ID,
    name: "PR Late (Standard)",
    builtin: true,
    revision: 2,
    steps: [
      {
        id: "commit",
        kind: "commit",
        label: "Commit",
        gate: "auto",
        enabled: true,
        autoCommitIdleMin: null,
      },
      {
        id: "investigate",
        kind: "prompt",
        label: "Investigate",
        badge: "Investigated",
        gate: "auto",
        enabled: true,
        when: "always",
        text: FACTORY_PR_LATE_INVESTIGATION_PROMPT,
      },
      {
        id: "review",
        kind: "review",
        label: "/review",
        badge: "Reviewed",
        gate: "auto",
        enabled: true,
        resolveFindings: true,
        fixRounds: DEFAULT_FACTORY_REVIEW_FIX_ROUNDS,
      },
      {
        id: "rebase",
        kind: "rebase",
        label: "Rebase",
        badge: "Base refreshed",
        gate: "auto",
        enabled: true,
      },
      {
        id: "verify",
        kind: "verify",
        label: "Verify",
        badge: "Verified",
        gate: "auto",
        enabled: true,
      },
      {
        id: "open_pr",
        kind: "open_pr",
        label: "Open PR",
        gate: "ask",
        enabled: true,
        draft: false,
      },
    ],
  },
];

/**
 * Canonical policy input for owner hashing. Includes prompt contents. Never persist
 * this string or send it across the wire. The owner stores only its SHA-256 digest.
 */
export function factoryWorkflowPolicyKey(workflow: FactoryWorkflow | ResolvedProjectWorkflow): string {
  const id = "id" in workflow ? workflow.id : workflow.workflowId;
  const revision = "revision" in workflow ? workflow.revision : workflow.baseWorkflow?.revision;
  return JSON.stringify([id, revision, workflow.steps.map((step) => [
    step.id, step.kind, step.label, step.badge, step.gate, isStepEnabled(step),
    step.when, step.text, step.snippetId, step.autoCommitIdleMin, step.resolveFindings, step.fixRounds, step.draft,
    ...(step.uxReview || step.auditSkills ? [step.uxReview, step.auditSkills] : []),
  ])]);
}

/**
 * Coding turns one PR Late branch reserves before its PR: its review and each
 * prompt that always runs. Repairs add more. Zero for every other workflow,
 * whose steps reserve nothing.
 */
export function factoryLaunchTurnsPerBranch(workflow: Pick<ResolvedProjectWorkflow, "workflowId" | "steps">): number {
  if (workflow.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID) return 0;
  return partitionWorkflowStepsByPhase(workflow.steps).prePr.filter((step) =>
    isStepEnabled(step) && (step.kind === "review" || (step.kind === "prompt" && step.when !== "logic"))).length;
}

/** Migrate saved overrides in memory. Mandatory gates retain their stable receipt ids. */
export function normalizeFactoryPrLateSteps(steps: readonly FactoryWorkflowStep[]): FactoryWorkflowStep[] {
  const template = BUILTIN_FACTORY_WORKFLOWS.find((workflow) => workflow.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
  const reserved = new Set(template.steps.map((step) => step.id));
  const saved = normalizeWorkflowSteps(steps.filter((step) => step.kind !== "land_local"));
  const { prePr, postPr } = partitionWorkflowStepsByPhase(saved);
  const extra = prePr.filter((step) => step.kind === "prompt" && !reserved.has(step.id));
  const result: FactoryWorkflowStep[] = [];
  for (const required of template.steps) {
    const custom = saved.find((step) => step.kind === required.kind
      && (step.kind !== "prompt" || (step.id === required.id && prePr.includes(step))));
    const step = { ...required };
    if (custom) {
      step.label = custom.label;
      step.badge = custom.badge;
      if (custom.gate === "pause") step.gate = "pause";
      if (step.kind === "prompt") {
        if (custom.uxReview) step.uxReview = custom.uxReview;
        if (custom.auditSkills) step.auditSkills = [...custom.auditSkills];
        if (custom.snippetId) {
          step.snippetId = custom.snippetId;
          // The owner binds the resolved text to this step before planning.
          if (custom.text === undefined) delete step.text;
          else step.text = custom.text;
        } else if (custom.text?.trim()) {
          step.text = custom.text;
        }
      }
      if (step.kind === "review") {
        if (custom.resolveFindings === false) step.resolveFindings = false;
        if (Number.isInteger(custom.fixRounds)) step.fixRounds = Math.min(3, Math.max(1, custom.fixRounds!));
      }
      if (step.kind === "open_pr" && factoryOpenPrAuthority(custom) === "auto_ready") step.gate = "auto";
    }
    result.push(step);
    if (step.kind === "prompt") result.push(...extra);
  }
  // Never move a prompt that acts on an existing PR into the launch pipeline.
  const used = new Set(saved.map((step) => step.id));
  for (const step of postPr) {
    if (step.kind !== "prompt") continue;
    let id = step.id;
    if (reserved.has(id)) {
      id = "post-" + id;
      while (used.has(id)) id = "post-" + id;
      used.add(id);
    }
    result.push({ ...step, id });
  }
  return result;
}

const LOCAL_DELIVERY_STEPS: FactoryWorkflowStep[] = [
  { id: "commit", kind: "commit", label: "Commit", gate: "auto" },
  { id: "verify", kind: "verify", label: "Verify", gate: "auto" },
  { id: "review", kind: "review", label: "/review", gate: "auto" },
  { id: "rebase", kind: "rebase", label: "Rebase", gate: "auto" },
  { id: "land_local", kind: "land_local", label: "Land locally", gate: "ask" },
];

export function cloneFactoryWorkflowStep(step: FactoryWorkflowStep): FactoryWorkflowStep {
  return { ...step };
}

export function cloneFactoryWorkflow(workflow: FactoryWorkflow): FactoryWorkflow {
  return {
    ...workflow,
    steps: workflow.steps.map(cloneFactoryWorkflowStep),
  };
}

export function isStepEnabled(step: FactoryWorkflowStep): boolean {
  if (step.kind === "commit" || step.kind === "open_pr" || step.kind === "land_local" || step.kind === "verify") return true;
  return step.enabled !== false;
}

/**
 * Normalizes a workflow's step list: ensures `commit` is first and one `open_pr`
 * step exists somewhere after `commit`. Every other step (`review`, `prompt`,
 * `rebase`) may be placed before `open_pr` (pre-PR) OR after `open_pr` (post-PR).
 */
export function normalizeWorkflowSteps(steps: readonly FactoryWorkflowStep[]): FactoryWorkflowStep[] {
  const seenIds = new Set<string>();
  const normalized: FactoryWorkflowStep[] = [];
  let commitStep: FactoryWorkflowStep | undefined;
  let openPrFound = false;
  const local = steps.some((step) => step.kind === "land_local");

  for (const raw of steps) {
    const id = raw.id.trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const label = raw.label.trim().slice(0, MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH) || defaultStepLabel(raw.kind);
    const badge = raw.badge?.trim().slice(0, MAX_FACTORY_WORKFLOW_BADGE_LENGTH) || undefined;
    const step: FactoryWorkflowStep = {
      ...raw,
      id,
      label,
      ...(badge ? { badge } : { badge: undefined }),
      enabled: raw.kind === "commit" || raw.kind === "open_pr" ? true : raw.enabled !== false,
      ...(raw.kind === "open_pr" && raw.gate !== "ask" && raw.gate !== "pause"
        ? withFactoryOpenPrAuthority({ ...raw, id, label, badge, enabled: true }, factoryOpenPrAuthority(raw))
        : { gate: raw.kind === "open_pr" || raw.kind === "land_local" ? "ask" : raw.gate === "pause" ? "pause" : "auto" }),
    };
    if (step.kind === "commit") {
      if (!commitStep) commitStep = step;
      continue;
    }
    if (step.kind === "open_pr") {
      if (openPrFound || local) continue;
      openPrFound = true;
    }
    normalized.push(step);
  }

  const head: FactoryWorkflowStep = commitStep ?? {
    id: "commit",
    kind: "commit",
    label: "Commit",
    gate: "auto",
    enabled: true,
    autoCommitIdleMin: null,
  };
  if (!openPrFound && !local) {
    normalized.push({
      id: "open_pr",
      kind: "open_pr",
      label: "Open PR",
      gate: "ask",
      enabled: true,
      draft: false,
    });
  }
  return [head, ...normalized];
}

export function defaultStepLabel(kind: FactoryWorkflowStepKind): string {
  switch (kind) {
    case "commit": return "Commit";
    case "review": return "/review";
    case "prompt": return "Custom prompt";
    case "rebase": return "Rebase";
    case "open_pr": return "Open PR";
    case "verify": return "Verify";
    case "land_local": return "Land locally";
  }
}

/**
 * Derives PR mode from step order: a workflow is `"late"` when any enabled
 * `review`, `prompt`, or `rebase` step sits before `open_pr`; otherwise `"early"`.
 */
export function factoryPrModeOf(steps: readonly FactoryWorkflowStep[]): FactoryPrMode {
  if (steps.some((step) => step.kind === "land_local")) return "local";
  for (const step of steps) {
    if (step.kind === "open_pr") return "early";
    if (step.kind === "commit") continue;
    if (isStepEnabled(step)) return "late";
  }
  return "early";
}

export function partitionWorkflowStepsByPhase(steps: readonly FactoryWorkflowStep[]): {
  prePr: FactoryWorkflowStep[];
  postPr: FactoryWorkflowStep[];
} {
  const prePr: FactoryWorkflowStep[] = [];
  const postPr: FactoryWorkflowStep[] = [];
  let seenOpenPr = false;
  for (const step of steps) {
    if (!seenOpenPr) {
      prePr.push(step);
      if (step.kind === "open_pr") seenOpenPr = true;
    } else {
      postPr.push(step);
    }
  }
  return { prePr, postPr };
}

export function allFactoryWorkflows(customWorkflows: readonly FactoryWorkflow[] = []): FactoryWorkflow[] {
  const byId = new Map<string, FactoryWorkflow>();
  for (const builtin of BUILTIN_FACTORY_WORKFLOWS) {
    byId.set(builtin.id, cloneFactoryWorkflow(builtin));
  }
  byId.set(BUILTIN_LOCAL_DELIVERY_WORKFLOW_ID, {
    id: BUILTIN_LOCAL_DELIVERY_WORKFLOW_ID, name: "Local delivery", builtin: true, revision: 1,
    steps: LOCAL_DELIVERY_STEPS.map(cloneFactoryWorkflowStep),
  });
  for (const custom of customWorkflows) {
    if (!custom.id || byId.has(custom.id)) continue;
    byId.set(custom.id, {
      ...custom,
      builtin: false,
      steps: normalizeWorkflowSteps(custom.steps),
    });
  }
  return [...byId.values()];
}

export interface ResolvedProjectWorkflow {
  workflowId: string;
  workflowName: string;
  source: "builtin" | "library" | "customized" | "repo";
  prMode: FactoryPrMode;
  steps: FactoryWorkflowStep[];
  libraryChangedSinceOverride: boolean;
  baseWorkflow?: FactoryWorkflow;
}

export function resolveEffectiveProjectWorkflow(
  projectKey: string,
  library: FactoryWorkflowLibrarySnapshot,
  repoWorkflow?: { name?: string; steps: FactoryWorkflowStep[] },
  localOnly = false,
): ResolvedProjectWorkflow {
  const workflows = allFactoryWorkflows(library.workflows);
  const assignment = library.assignments[projectKey];
  const fallback = localOnly ? BUILTIN_LOCAL_DELIVERY_WORKFLOW_ID : BUILTIN_PR_EARLY_WORKFLOW_ID;
  const base = workflows.find((candidate) => candidate.id === (assignment?.workflowId ?? fallback))
    ?? workflows.find((candidate) => candidate.id === fallback)!;
  const late = !localOnly && base.id === BUILTIN_PR_LATE_WORKFLOW_ID;
  const profileSteps = assignment?.override?.steps.length ? assignment.override.steps
    : localOnly && base.id === BUILTIN_PR_LATE_WORKFLOW_ID ? LOCAL_DELIVERY_STEPS : base.steps;
  const ceiling = assignment?.openPrAuthority ?? factoryOpenPrAuthority(profileSteps.find((step) => step.kind === "open_pr"));
  const byDeliveryMode = (input: FactoryWorkflowStep[]) => {
    if (localOnly) {
      const requiredIds = new Set(LOCAL_DELIVERY_STEPS.map((step) => step.id));
      const prompts = input.filter((step) => step.kind === "prompt" && !requiredIds.has(step.id.trim()));
      const requiredSteps = LOCAL_DELIVERY_STEPS.map((required) => ({
        ...required, ...input.find((step) => step.kind === required.kind), id: required.id, enabled: true,
      }));
      return normalizeWorkflowSteps([requiredSteps[0]!, ...prompts, ...requiredSteps.slice(1)]);
    }
    return late ? normalizeFactoryPrLateSteps(input)
      : normalizeWorkflowSteps(input.filter((step) => step.kind !== "land_local"));
  };
  // A default-branch workflow may restrict PR Late publication. It cannot
  // replace the mandatory steps or introduce executable prompts.
  if (!late && repoWorkflow && repoWorkflow.steps.length > 0) {
    const steps = byDeliveryMode(repoWorkflow.steps).map((step) => {
      if (step.kind !== "open_pr") return step;
      const requested = factoryOpenPrAuthority(step);
      const rank = FACTORY_OPEN_PR_AUTHORITIES.indexOf(requested);
      return rank > FACTORY_OPEN_PR_AUTHORITIES.indexOf(ceiling) ? withFactoryOpenPrAuthority(step, ceiling) : step;
    });
    return {
      workflowId: "repo",
      workflowName: repoWorkflow.name?.trim() || "Repo workflow",
      source: "repo",
      prMode: factoryPrModeOf(steps),
      steps,
      libraryChangedSinceOverride: false,
    };
  }
  const repoAllowsReady = !repoWorkflow?.steps.length
    || factoryOpenPrAuthority(repoWorkflow.steps.find((step) => step.kind === "open_pr")) === "auto_ready";
  const steps = byDeliveryMode(profileSteps).map((step) => {
    if (step.kind !== "open_pr") return step;
    if (late) return withFactoryOpenPrAuthority(step, ceiling === "auto_ready" && repoAllowsReady ? "auto_ready" : "ask");
    return assignment?.openPrAuthority ? withFactoryOpenPrAuthority(step, assignment.openPrAuthority) : step;
  });

  if (assignment?.override && assignment.override.steps.length > 0) {
    return {
      workflowId: base.id,
      workflowName: localOnly && base.builtin ? "Local delivery" : base.name,
      source: "customized",
      prMode: factoryPrModeOf(steps),
      steps,
      libraryChangedSinceOverride: base.revision > assignment.override.basedOnRevision,
      baseWorkflow: base,
    };
  }
  return {
    workflowId: base.id,
    workflowName: localOnly && base.builtin ? "Local delivery" : base.name,
    source: base.builtin ? "builtin" : "library",
    prMode: factoryPrModeOf(steps),
    steps,
    libraryChangedSinceOverride: false,
    baseWorkflow: base,
  };
}

export function resolvePromptSnippet(
  snippetId: string,
  projectKey: string,
  snippets: readonly FactoryPromptSnippet[],
): FactoryPromptSnippet | undefined {
  const projectMatch = snippets.find((snippet) => snippet.id === snippetId && snippet.scope === projectKey);
  if (projectMatch) return projectMatch;
  return snippets.find((snippet) => snippet.id === snippetId && snippet.scope === "profile");
}

export interface ResolvedStepPrompt {
  text: string;
  source: "inline" | "snippet_project" | "snippet_profile" | "snippet_missing";
  snippetName?: string;
  overridesProfile?: boolean;
}

export function resolveStepPromptText(
  step: FactoryWorkflowStep,
  projectKey: string,
  snippets: readonly FactoryPromptSnippet[],
): ResolvedStepPrompt {
  if (step.snippetId) {
    const projectMatch = snippets.find((snippet) => snippet.id === step.snippetId && snippet.scope === projectKey);
    const profileMatch = snippets.find((snippet) => snippet.id === step.snippetId && snippet.scope === "profile");
    if (projectMatch) {
      return {
        text: projectMatch.text,
        source: "snippet_project",
        snippetName: projectMatch.name,
        overridesProfile: Boolean(profileMatch),
      };
    }
    if (profileMatch) {
      return {
        text: profileMatch.text,
        source: "snippet_profile",
        snippetName: profileMatch.name,
      };
    }
    return {
      text: step.text ?? "",
      source: "snippet_missing",
    };
  }
  return {
    text: step.text ?? "",
    source: "inline",
  };
}

export interface LocalThreadInclusionInput {
  projectKey?: string;
  archivedAt?: number;
  settledAt?: number;
  locked?: boolean;
  agentRunning?: boolean;
  hasGitDirectory: boolean;
  hasOpenPr: boolean;
  /** True when an unhandled merged PR on this thread has remaining plan steps or an opted-in continuation loop. */
  hasPendingContinuation?: boolean;
  gitWorkingState?: Pick<
    ThreadGitWorkingState,
    "dirtyFiles" | "untrackedFiles" | "baseAheadCommitCount" | "unpushedCommits"
  >;
}

/**
 * Pure rule (§1) for whether a PwrAgent thread enters Factory as a local item.
 */
export function isFactoryLocalThread(
  input: LocalThreadInclusionInput,
  trackedProjectKeys: ReadonlySet<string>,
): boolean {
  if (!input.projectKey || !trackedProjectKeys.has(input.projectKey)) return false;
  if (input.archivedAt !== undefined || input.settledAt !== undefined) return false;
  if (input.locked === true && input.agentRunning !== true) return false;
  if (!input.hasGitDirectory) return false;
  if (input.hasOpenPr) return false;
  if (input.agentRunning === true) return true;
  if (input.hasPendingContinuation === true) return true;
  const git = input.gitWorkingState;
  if (!git) return false;
  const dirty = (git.dirtyFiles ?? 0) + (git.untrackedFiles ?? 0);
  const ahead = git.baseAheadCommitCount ?? 0;
  const unpushed = git.unpushedCommits ?? 0;
  return dirty > 0 || ahead > 0 || unpushed > 0;
}

export interface LocalPlanThreadInput {
  workflowId?: string;
  policyKey?: string;
  branchReady?: boolean;
  headOid?: string;
  agentRunning: boolean;
  git: FactoryLocalGitSummary;
  review: FactoryLocalReviewState;
  changedFiles?: readonly string[];
}

function isWorkingTreeClean(git: FactoryLocalGitSummary): boolean {
  return (git.dirtyFiles ?? 0) + (git.untrackedFiles ?? 0) === 0;
}

function hasLogicChangedFiles(files: readonly string[] | undefined): boolean {
  if (!files || files.length === 0) return true;
  return files.some((file) => classifyFactoryChangedFileGroup(file) === "Logic");
}

function normalizedOid(oid: string | undefined): string | undefined {
  const trimmed = oid?.trim().toLowerCase();
  return trimmed || undefined;
}

function findDoneRecord(
  run: FactoryWorkflowRun | undefined,
  stepId: string,
): FactoryWorkflowCompletedStep | undefined {
  return run?.done.find((entry) => entry.stepId === stepId);
}

function pendingWorkflowPause(
  plan: readonly FactoryPlannedStep[],
  nextStep: FactoryPlannedStep,
  run: FactoryWorkflowRun | undefined,
  headOid: string | undefined,
): FactoryPlannedStep | undefined {
  const head = normalizedOid(headOid);
  let lastDone: FactoryPlannedStep | undefined;
  let resumed: Map<string, FactoryWorkflowResumedGate> | undefined;
  for (const entry of plan) {
    if (entry === nextStep) break;
    if (entry.status !== "done") continue;
    lastDone = entry;
    // A signed repair can complete investigation and review together on a
    // new head. Neither receipt is consent to skip an earlier PR Late gate.
    if (!entry.pauseScope) continue;
    resumed ??= new Map(run?.resumedGates.map((gate) => [gate.stepId, gate]));
    const gate = resumed.get(entry.step.id);
    if (!head || !gate || gate.skipped || normalizedOid(gate.headOid) !== head || gate.policyKey !== entry.pauseScope.policyKey
      || gate.baseOid !== entry.pauseScope.baseOid) return entry;
  }
  // Other workflows pause only after the most recent completed step.
  if (lastDone?.step.gate === "pause" && !lastDone.pauseScope && !(head && run?.resumedGates.some((gate) =>
    gate.stepId === lastDone.step.id && normalizedOid(gate.headOid) === head && !gate.policyKey))) return lastDone;
}

/**
 * Computes step plan + badges for a local thread's pre-PR workflow steps (commit through open_pr).
 * Guarantees:
 * - No step after a non-done, non-skipped step is ever `done`.
 * - At most one step is the active next step (first step neither `done` nor `skipped`).
 * - A badge is fresh iff its recorded headOid equals current HEAD and the working tree is clean.
 */
export function deriveLocalPrePrPlan(
  thread: LocalPlanThreadInput,
  allSteps: readonly FactoryWorkflowStep[],
  run?: FactoryWorkflowRun,
): { plan: FactoryPlannedStep[]; badges: FactoryLocalBadge[] } {
  const local = factoryPrModeOf(allSteps) === "local";
  const late = !local && (thread.workflowId ?? run?.workflowId) === BUILTIN_PR_LATE_WORKFLOW_ID;
  const { prePr } = partitionWorkflowStepsByPhase(late ? normalizeFactoryPrLateSteps(allSteps) : normalizeWorkflowSteps(allSteps));
  const enabledSteps = prePr.filter(isStepEnabled);
  const clean = isWorkingTreeClean(thread.git);
  const head = normalizedOid(thread.headOid);
  const ahead = (thread.git.baseAheadCommitCount ?? 0) > 0 || (thread.git.unpushedCommits ?? 0) > 0;
  const behind = thread.git.baseBehindCommitCount ?? (thread.git.isBehindBase ? 1 : 0);
  const base = normalizedOid(thread.git.baseTipCommit);
  const failed = run?.failed;
  const failureApplies = failed && (!late || ((!failed.policyKey || failed.policyKey === thread.policyKey)
    && (!failed.baseOid || failed.baseOid === base) && (!failed.headOid || failed.headOid === head)));
  const changedFiles = thread.changedFiles ?? thread.git.changedFiles;
  if (local && thread.git.rebaseInProgress) {
    const plan: FactoryPlannedStep[] = enabledSteps.map((step) => step.kind === "rebase" ? {
      step, phase: "pre_pr", status: "blocked", subLabel: "Rebase in progress", blockedReason: "Finish or abort the local rebase.",
    } : { step, phase: "pre_pr", status: "pending" });
    return { plan, badges: [] };
  }

  const plan: FactoryPlannedStep[] = [];
  const badges: FactoryLocalBadge[] = [];
  let prevDone = true;

  const skips = new Set(late && run?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
    ? run.resumedGates.filter(gate => gate.skipped && head && base && thread.policyKey
      && gate.headOid === head && gate.baseOid === base && gate.policyKey === thread.policyKey).map(gate => gate.stepId)
    : []);
  const records = new Map<string, FactoryWorkflowCompletedStep>();
  const duplicate = new Set<string>();
  for (const record of run?.done ?? []) {
    const id = record.stepId;
    if (records.has(id)) duplicate.add(id);
    else records.set(id, record);
  }
  const badged = new Set<string>();
  for (const step of enabledSteps) {
    const doneRecord = records.get(step.id);
    const proof = doneRecord?.verification;
    const exact = doneRecord && thread.policyKey && run?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
      && doneRecord.policyKey === thread.policyKey && doneRecord.headOid === head
      && base && doneRecord.baseOid === base && !duplicate.has(step.id)
      && (!failureApplies || failed.stepId !== step.id)
      && ((step.kind !== "prompt" && step.kind !== "review") || hasFactoryTurnReceipt(run.threadId, doneRecord))
      && (step.kind !== "review" || (doneRecord.reviewId?.trim() && doneRecord.reviewedHeadOid === head
        && thread.review.status !== "running" && thread.review.open === 0))
      && (step.kind !== "verify" || (doneRecord.reviewedHeadOid === head
        && proof?.claimId && proof.signature && proof.commands?.length
        && proof.commands.every((check) => check.exitCode === 0 && check.outputDigest)));
    const doneAtCurrentHead = Boolean(
      doneRecord && head && normalizedOid(doneRecord.headOid) === head && clean
        && (late ? exact : !doneRecord.policyKey && !doneRecord.verification),
    );
    const badgeLabel = step.badge?.trim() || doneRecord?.badge?.trim();
    if (doneRecord && badgeLabel) {
      badged.add(step.id);
      badges.push({
        stepId: step.id,
        stepLabel: step.label,
        label: badgeLabel,
        stale: !doneAtCurrentHead,
        headOid: doneRecord.headOid,
      });
    }

    if (!prevDone) {
      const stale = Boolean(doneRecord && !doneAtCurrentHead);
      plan.push({
        step,
        phase: "pre_pr",
        status: "pending",
        ...(stale ? { subLabel: "Re-run · new work", stale: true } : {}),
      });
      continue;
    }

    let status: FactoryPlannedStepStatus = "current";
    let subLabel: string | undefined;
    let blockedReason: string | undefined;

    switch (step.kind) {
      case "commit": {
        if (late && thread.agentRunning) {
          status = "running";
          subLabel = "Waiting for the implementing turn to finish";
        } else if (late && (!clean || !head || !base || !thread.policyKey || thread.branchReady === false
          || !(thread.git.baseAheadCommitCount && thread.git.baseAheadCommitCount > 0)
          || thread.git.rebaseInProgress || thread.git.conflictedFiles?.length)) {
          status = "blocked";
          blockedReason = !clean ? "Commit or set aside unfinished edits."
            : "Wait for a clean work branch with commits ahead of a known base.";
        } else if (local && thread.git.localDeliveryBranchReady === false) {
          status = "blocked";
          subLabel = "Delivery branch needed";
          blockedReason = "Switch to a delivery branch before committing.";
        } else if (clean && ahead) {
          status = "done";
          subLabel = `↑${thread.git.baseAheadCommitCount ?? thread.git.unpushedCommits}`;
        } else if (thread.agentRunning || run?.running?.stepId === step.id) {
          status = "running";
          subLabel = "Agent working";
        } else {
          status = "current";
          const totalDirty = (thread.git.dirtyFiles ?? 0) + (thread.git.untrackedFiles ?? 0);
          subLabel = totalDirty > 0 ? `${totalDirty} uncommitted` : "Uncommitted";
        }
        break;
      }
      case "review": {
        const reviewHead = normalizedOid(thread.review.headOid);
        const reviewCleanAtHead = thread.review.status === "clean"
          && clean
          && Boolean(head && reviewHead && reviewHead === head);
        const maxRounds = Math.max(1, Math.min(3, step.fixRounds ?? DEFAULT_FACTORY_REVIEW_FIX_ROUNDS));
        const localReviewClean = thread.review.status === "clean" && clean && Boolean(head && base)
          && normalizedOid(thread.review.reviewedHeadOid) === head
          && (behind > 0 || normalizedOid(thread.review.baseOid) === base);
        if (local ? localReviewClean : doneAtCurrentHead || (!late && reviewCleanAtHead)) {
          status = "done";
          subLabel = "0 open";
        } else if (thread.review.status === "running" || run?.running?.stepId === step.id) {
          status = "running";
          subLabel = run?.running?.uxHold ?? "Reviewing";
        } else if (thread.review.status === "open" && thread.review.open > 0) {
          // The launch adapter owns per-review repair counts. The summary counts unrelated reviews too.
          const outOfRounds = step.resolveFindings === false || (!late && thread.review.rounds >= maxRounds);
          if (outOfRounds) {
            status = "blocked";
            blockedReason = `${thread.review.open} open ${thread.review.open === 1 ? "finding" : "findings"}`;
            subLabel = blockedReason;
          } else {
            status = "current";
            subLabel = `${thread.review.open} ${thread.review.open === 1 ? "finding" : "findings"}`;
          }
        } else if (failureApplies && failed.stepId === step.id && (!head || normalizedOid(failed.headOid) === head)) {
          status = "blocked";
          blockedReason = failed.reason;
          subLabel = "Review failed";
        } else {
          status = "current";
          subLabel = doneRecord ? "Re-run · new work" : "Not run";
        }
        break;
      }
      case "verify": {
        if (doneAtCurrentHead && base && base === normalizedOid(doneRecord?.baseOid)) {
          status = "done";
          subLabel = "Passed at current head and base";
        } else if (run?.running?.stepId === step.id) {
          status = "running";
          subLabel = "Verifying";
        } else if (failureApplies && failed.stepId === step.id && normalizedOid(failed.headOid) === head) {
          status = "blocked";
          blockedReason = failed.reason;
          subLabel = "Verify failed";
        } else {
          subLabel = doneRecord ? "Verification is stale" : "Not run";
        }
        break;
      }
      case "land_local": {
        if (doneAtCurrentHead) {
          status = "done";
          subLabel = "Landed locally";
        } else {
          subLabel = "Ready to land locally";
        }
        break;
      }
      case "prompt": {
        if (step.id !== "investigate" && skips.has(step.id)) {
          status = "skipped";
          subLabel = "Skipped by operator at this commit";
        } else if (step.when === "logic" && !hasLogicChangedFiles(changedFiles)) {
          status = "skipped";
          subLabel = "No Logic changes";
        } else if (doneAtCurrentHead) {
          status = "done";
          subLabel = badgeLabel ?? "Passed";
        } else if (run?.running?.stepId === step.id) {
          status = "running";
          subLabel = run.running.uxHold ?? "Running";
        } else if (failureApplies && failed.stepId === step.id && (!head || normalizedOid(failed.headOid) === head)) {
          status = "blocked";
          blockedReason = failed.reason;
          subLabel = "Step failed";
        } else {
          status = "current";
          subLabel = doneRecord ? "Re-run · new work" : undefined;
        }
        break;
      }
      case "rebase": {
        if (thread.git.conflictedFiles && thread.git.conflictedFiles.length > 0) {
          status = "blocked";
          blockedReason = `${thread.git.conflictedFiles.length} ${thread.git.conflictedFiles.length === 1 ? "conflict" : "conflicts"}`;
          subLabel = blockedReason;
        } else if (thread.git.rebaseInProgress || run?.running?.stepId === step.id) {
          status = "running";
          subLabel = "Rebasing";
        } else if (late && doneAtCurrentHead) {
          status = "done";
          subLabel = "Base refreshed";
        } else if (!late && behind === 0) {
          status = "skipped";
          subLabel = "Up to date";
        } else if (failureApplies && failed.stepId === step.id && (!head || normalizedOid(failed.headOid) === head)) {
          status = "blocked";
          blockedReason = failed.reason;
          subLabel = "Conflicts";
        } else {
          status = "current";
          subLabel = behind > 0 ? `↓${behind} behind` : "Refresh base";
        }
        break;
      }
      case "open_pr": {
        if (run?.running?.stepId === step.id) {
          status = "running";
          subLabel = "Opening PR";
        } else if (failureApplies && failed.stepId === step.id && (!head || normalizedOid(failed.headOid) === head)) {
          status = "blocked";
          blockedReason = failed.reason;
          subLabel = "Push failed";
        } else {
          status = "current";
          subLabel = step.draft ? "Draft PR" : "Ready";
        }
        break;
      }
    }

    const badgeApplied = status === "done" && badgeLabel && (doneRecord?.headOid || head)
      ? { label: badgeLabel, stale: false, headOid: doneRecord?.headOid ?? head! }
      : undefined;

    if (status === "current" && failureApplies && failed.stepId === step.id && normalizedOid(failed.headOid) === head) {
      status = "blocked";
      subLabel = `${step.label} failed`;
      blockedReason = failed.reason;
    }
    plan.push({
      step,
      phase: "pre_pr",
      status,
      ...(subLabel ? { subLabel } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      ...(doneRecord && !doneAtCurrentHead ? { stale: true } : {}),
      ...(late && status === "done" && step.gate === "pause" && base && thread.policyKey
        ? { pauseScope: { baseOid: base, policyKey: thread.policyKey } } : {}),
      ...(badgeApplied ? { badgeApplied } : {}),
    });

    if (status !== "done" && status !== "skipped") {
      prevDone = false;
    }
  }

  // Ensure badges for a review that passed via ThreadReview without a run record also appear.
  for (const planned of plan) {
    if (planned.badgeApplied && !badged.has(planned.step.id)) {
      badges.push({
        stepId: planned.step.id,
        stepLabel: planned.step.label,
        label: planned.badgeApplied.label,
        stale: false,
        headOid: planned.badgeApplied.headOid,
      });
    }
  }

  if (late && failureApplies && run?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
    && failed.headOid === head && failed.baseOid === base && failed.policyKey === thread.policyKey) {
    const entry = plan.find(row => row.step.id === failed.stepId);
    if (entry && entry.status !== "done" && entry.status !== "skipped") entry.currentFailure = failed.reason;
  }
  return { plan, badges };
}

/**
 * Computes post-PR workflow steps (any enabled steps configured AFTER `open_pr`).
 * Enables PR Early workflows to run `/review` and arbitrary custom prompts (Cat -> Dog -> Frog)
 * on PRs with an owning thread.
 */
export function derivePostPrWorkflowPlan(
  input: {
    headOid?: string;
    agentRunning: boolean;
    review: FactoryLocalReviewState;
    changedFiles?: readonly string[];
    behindBase?: number;
    hasConflicts?: boolean;
  },
  allSteps: readonly FactoryWorkflowStep[],
  run?: FactoryWorkflowRun,
): { plan: FactoryPlannedStep[]; badges: FactoryLocalBadge[] } {
  const { postPr } = partitionWorkflowStepsByPhase(normalizeWorkflowSteps(allSteps));
  const enabledSteps = postPr.filter(isStepEnabled);
  if (enabledSteps.length === 0) return { plan: [], badges: [] };

  const head = normalizedOid(input.headOid);
  const plan: FactoryPlannedStep[] = [];
  const badges: FactoryLocalBadge[] = [];
  let prevDone = true;

  for (const step of enabledSteps) {
    const doneRecord = findDoneRecord(run, step.id);
    const doneAtCurrentHead = Boolean(doneRecord && head && normalizedOid(doneRecord.headOid) === head);
    const badgeLabel = step.badge?.trim() || doneRecord?.badge?.trim();
    if (doneRecord && badgeLabel) {
      badges.push({
        stepId: step.id,
        stepLabel: step.label,
        label: badgeLabel,
        stale: !doneAtCurrentHead,
        headOid: doneRecord.headOid,
      });
    }

    if (!prevDone) {
      plan.push({
        step,
        phase: "post_pr",
        status: "pending",
        ...(doneRecord && !doneAtCurrentHead ? { subLabel: "Re-run · new head", stale: true } : {}),
      });
      continue;
    }

    let status: FactoryPlannedStepStatus = "current";
    let subLabel: string | undefined;
    let blockedReason: string | undefined;

    if (step.kind === "review") {
      const reviewHead = normalizedOid(input.review.headOid);
      const reviewCleanAtHead = input.review.status === "clean"
        && Boolean(head && reviewHead && reviewHead === head);
      const maxRounds = Math.max(1, Math.min(3, step.fixRounds ?? DEFAULT_FACTORY_REVIEW_FIX_ROUNDS));
      if (doneAtCurrentHead || reviewCleanAtHead) {
        status = "done";
        subLabel = "0 open";
      } else if (input.review.status === "running" || run?.running?.stepId === step.id) {
        status = "running";
        subLabel = "Reviewing";
      } else if (input.review.status === "open" && input.review.open > 0) {
        if (step.resolveFindings === false || input.review.rounds >= maxRounds) {
          status = "blocked";
          blockedReason = `${input.review.open} open ${input.review.open === 1 ? "finding" : "findings"}`;
          subLabel = blockedReason;
        } else {
          status = "current";
          subLabel = `${input.review.open} ${input.review.open === 1 ? "finding" : "findings"}`;
        }
      } else {
        status = "current";
        subLabel = "Not run";
      }
    } else if (step.kind === "prompt") {
      if (step.when === "logic" && !hasLogicChangedFiles(input.changedFiles)) {
        status = "skipped";
        subLabel = "No Logic changes";
      } else if (doneAtCurrentHead) {
        status = "done";
        subLabel = badgeLabel ?? "Passed";
      } else if (run?.running?.stepId === step.id) {
        status = "running";
        subLabel = "Running";
      } else if (run?.failed?.stepId === step.id && (!head || normalizedOid(run.failed.headOid) === head)) {
        status = "blocked";
        blockedReason = run.failed.reason;
        subLabel = "Step failed";
      } else {
        status = "current";
      }
    } else if (step.kind === "rebase") {
      if (input.hasConflicts) {
        status = "blocked";
        blockedReason = "Merge conflicts";
        subLabel = "Conflicts";
      } else if (run?.running?.stepId === step.id) {
        status = "running";
        subLabel = "Rebasing";
      } else if ((input.behindBase ?? 0) === 0) {
        status = "skipped";
        subLabel = "Up to date";
      } else {
        status = "current";
        subLabel = `↓${input.behindBase} behind`;
      }
    }

    plan.push({
      step,
      phase: "post_pr",
      status,
      ...(subLabel ? { subLabel } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      ...(doneRecord && !doneAtCurrentHead ? { stale: true } : {}),
    });

    if (status !== "done" && status !== "skipped") {
      prevDone = false;
    }
  }

  return { plan, badges };
}

function runningPillForStep(step: FactoryWorkflowStep): string {
  switch (step.kind) {
    case "commit": return "Agent working";
    case "review": return "Reviewing";
    case "prompt": return step.label;
    case "rebase": return "Rebasing";
    case "open_pr": return "Opening PR";
    case "verify": return "Verifying";
    case "land_local": return "Landing locally";
  }
}

function decisionPillForStep(step: FactoryWorkflowStep): string {
  switch (step.kind) {
    case "commit": return "Uncommitted";
    case "review": return "Run /review";
    case "prompt": return step.label;
    case "rebase": return "Rebase";
    case "open_pr": return "Open PR";
    case "verify": return "Verify";
    case "land_local": return "Land locally";
  }
}

/** The pill beside this line names the next step. Names the refused one too once the plan has moved. */
function budgetHoldLine(next: FactoryPlannedStep, hold: FactoryLocalHold | undefined, { headline }: FactoryBudgetHold): string {
  return hold?.stepLabel && hold.stepId !== next.step.id ? `${headline} · ${hold.stepLabel} was refused` : headline;
}

/**
 * The daily-limit hold on a branch, against the owner's live budget and setup.
 * A peer's branch is compared with nothing, because its limits are not these.
 */
export function factoryItemBudgetHold(
  item: Pick<FactoryLocalItem, "run" | "peer" | "threadRef" | "git" | "continuation">,
  context: FactoryBudgetHoldContext, now: number,
): FactoryBudgetHold | undefined {
  const finished = item.continuation ? "The pull request for this branch merged"
    : item.git.baseAheadCommitCount === 0 ? "This branch has no commits to merge" : undefined;
  return factoryBudgetHold(factoryLocalHold(item.run, now), {
    ...(item.peer ? {} : { ...context, threadRef: item.threadRef }), ...(finished ? { finished } : {}),
  }, now);
}

/** The same item, with a budget hold's line saying what is true now. Its lane, step and permissions do not change. */
export function withCurrentFactoryBudgetHold(item: FactoryLocalItem, context: FactoryBudgetHoldContext, now: number): FactoryLocalItem {
  const { disposition, run } = item;
  const next = disposition.nextStep;
  // Only a step that waits for the hold shows its line. A running, blocked, paused or merged branch says something else.
  if (item.peer || !next || disposition.pillKind !== "decision" || item.continuation) return item;
  const current = factoryItemBudgetHold(item, context, now);
  if (!current) return item;
  const reasonLine = budgetHoldLine(next, factoryLocalHold(run, now), current);
  return reasonLine === disposition.reasonLine ? item : { ...item, disposition: { ...disposition, reasonLine } };
}

export const FACTORY_BLOCKING_PREFIXES = {
  pinnedProvider: "Implementing session is pinned to its provider.",
  humanDispatch: "Provider requires human dispatch.",
  missingUpfrontUx: "Missing upfront UX design.",
  designFollowedImplementation: "Design followed implementation.",
  uxCheckNeeded: "UX check needed at ",
} as const;

export const FACTORY_UNCONFIRMED_PR_REASON =
  "PR unconfirmed. Check GitHub. Ask the thread to run create_pull_request again to attach the existing PR. It won't send a second request.";

export function isUnrecoverableBlockingReason(reason: string): boolean {
  return reason.startsWith(FACTORY_BLOCKING_PREFIXES.pinnedProvider)
    || reason.startsWith(FACTORY_BLOCKING_PREFIXES.humanDispatch)
    || reason.startsWith(FACTORY_BLOCKING_PREFIXES.missingUpfrontUx)
    || reason.startsWith(FACTORY_BLOCKING_PREFIXES.designFollowedImplementation);
}

export function factoryBlockingAction(
  blocking: Pick<FactoryBlockingReason, "source" | "stepLabel" | "reason">,
  harnessLabel: string,
): string {
  const { source, stepLabel, reason } = blocking;
  if (source === "unconfirmed_pr") {
    return "Check GitHub for an existing pull request before asking the thread to attach it.";
  }
  if (source === "quota") {
    return "Factory continues when quota returns.";
  }
  if (reason.startsWith(FACTORY_BLOCKING_PREFIXES.pinnedProvider)) {
    return `${stepLabel} must run on ${harnessLabel}, which owns this thread. Choose a ${harnessLabel} model in PR Late setup. If Factory can't start ${harnessLabel} turns, exclude this thread or hand back publication.`;
  }
  if (reason.startsWith(FACTORY_BLOCKING_PREFIXES.humanDispatch)) {
    return `Only a person can start ${harnessLabel} turns, so Factory can't run ${stepLabel} here. Exclude this thread or hand back publication.`;
  }
  if (reason.startsWith(FACTORY_BLOCKING_PREFIXES.missingUpfrontUx)
    || reason.startsWith(FACTORY_BLOCKING_PREFIXES.designFollowedImplementation)) {
    return "This commit can't pass the UX check. Hand back publication, or set UX review to Off for Investigate in PR Late setup if this project doesn't need it.";
  }
  if (reason.startsWith(FACTORY_BLOCKING_PREFIXES.uxCheckNeeded) || source === "ux") {
    return "Resume the UX child. Factory continues when it clears this commit.";
  }
  if (source === "denied") {
    return "Check PR Late setup, model accounts, and project grants on the owning machine.";
  }
  return `Inspect ${stepLabel} in the implementing thread or PR Late setup before retrying.`;
}

function recordedHoldHeadOid(run: FactoryWorkflowRun | undefined, stepId: string, hold: string): string | undefined {
  if (!run?.log?.length) return undefined;
  const prefix = hold.slice(0, 80);
  for (let i = run.log.length - 1; i >= 0; i--) {
    const entry = run.log[i]!;
    if (entry.stepId === stepId && entry.event === "note" && entry.detail
      && (hold.startsWith(entry.detail) || entry.detail.startsWith(prefix))) {
      return entry.headOid;
    }
  }
  return undefined;
}

export function factoryHandbackMismatchReason(
  handback: FactoryPublicationHandback,
  current: {
    projectKey?: string;
    ownerProjectKey?: string;
    worktreePath?: string;
    branch?: string;
    detached?: boolean;
    headOid?: string;
    baseBranch?: string;
    policyKey?: string;
    enrollment?: string;
    enrolled?: boolean;
    requireCheckout?: boolean;
  },
): string | undefined {
  if (current.enrolled === false) return "This thread left PR Late";
  const projectKey = current.ownerProjectKey ?? current.projectKey;
  if (projectKey && projectKey !== handback.projectKey) return "This thread left PR Late";
  if (current.enrollment !== undefined && current.enrollment !== handback.enrollment) {
    return "PR Late settings changed";
  }
  if (current.detached) return "The thread changed branch or worktree";
  if (current.requireCheckout) {
    if (!current.worktreePath || !current.branch || !current.headOid) {
      return "The thread changed branch or worktree";
    }
    if (!current.baseBranch || !current.policyKey) {
      return "PR Late settings changed";
    }
  }
  if (current.worktreePath !== undefined && current.worktreePath !== handback.worktreePath) {
    return "The thread changed branch or worktree";
  }
  if (current.branch !== undefined && current.branch !== handback.branch) {
    return "The thread changed branch or worktree";
  }
  if (current.baseBranch !== undefined && current.baseBranch !== handback.baseBranch) {
    return "PR Late settings changed";
  }
  if (current.policyKey !== undefined && current.policyKey !== handback.policyKey) {
    return "PR Late settings changed";
  }
  if (current.headOid !== undefined && current.headOid !== handback.headOid) {
    return `The branch moved to ${current.headOid.slice(0, 10)}`;
  }
  return undefined;
}

export function activeFactoryHandback(
  item: Pick<FactoryLocalItem, "run" | "projectKey" | "ownerProjectKey" | "worktreePath" | "branch" | "headOid" | "baseBranch" | "policyKey"> & {
    detached?: boolean;
  },
  enrollment?: string,
): FactoryPublicationHandback | undefined {
  const handback = item.run?.handback;
  if (!handback || (handback.state !== "active" && handback.state !== "publishing")) return undefined;
  if (factoryHandbackMismatchReason(handback, {
    ...item,
    requireCheckout: true,
    ...(enrollment !== undefined ? { enrollment } : {}),
  })) {
    return undefined;
  }
  return handback;
}

export function factoryHandbackSteps(
  item: Pick<FactoryLocalItem, "plan" | "run" | "headOid" | "policyKey" | "git">,
): FactoryPublicationHandbackStep[] {
  const { run, headOid, policyKey, git } = item;
  const exact = (entry: { headOid?: string; baseOid?: string; policyKey?: string }) =>
    Boolean(headOid && git.baseTipCommit && policyKey)
    && entry.headOid === headOid && entry.baseOid === git.baseTipCommit && entry.policyKey === policyKey;
  return item.plan
    .filter((entry) => entry.phase === "pre_pr" && entry.step.kind !== "open_pr")
    .map((entry) => {
      const { step } = entry;
      if (step.kind === "commit") {
        const cleanCommitted = entry.status === "done"
          || (Boolean(headOid) && git.dirtyFiles === 0 && git.untrackedFiles === 0
            && Number(git.baseAheadCommitCount ?? git.unpushedCommits ?? 0) > 0);
        return { stepId: step.id, label: step.label, state: cleanCommitted ? "done" : "not_done" };
      }
      const state: FactoryPublicationHandbackStepState = run?.running?.stepId === step.id && run.running.uxHold
        ? "ux_hold"
        : run?.resumedGates.some((gate) => gate.skipped && gate.stepId === step.id && exact(gate))
          ? "skipped"
          : run?.failed?.stepId === step.id && exact(run.failed)
            ? "failed"
            : run?.done.some((done) => done.stepId === step.id && exact(done))
              ? "passed"
              : "not_done";
      return { stepId: step.id, label: step.label, state };
    });
}

export function factoryBlockingReason(
  item: Pick<FactoryLocalItem, "workflowId" | "prMode" | "plan" | "run" | "headOid" | "policyKey" | "git" | "dispatchHold" | "unconfirmedPr" | "disposition">,
): FactoryBlockingReason | undefined {
  if (item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || item.prMode !== "late") return undefined;
  const stepLabel = (stepId: string) => item.plan.find((entry) => entry.step.id === stepId)?.step.label ?? stepId;
  if (item.unconfirmedPr || item.disposition?.pill === "PR unconfirmed") {
    return {
      source: "unconfirmed_pr",
      stepId: "open_pr",
      stepLabel: stepLabel("open_pr"),
      reason: FACTORY_UNCONFIRMED_PR_REASON,
      ...(item.headOid ? { headOid: item.headOid } : {}),
      recoverable: true,
    };
  }
  const running = item.run?.running;
  if (running?.uxHold) {
    const headOid = recordedHoldHeadOid(item.run, running.stepId, running.uxHold)
      ?? item.headOid
      ?? running.claim?.headOid;
    return {
      source: "ux",
      stepId: running.stepId,
      stepLabel: stepLabel(running.stepId),
      reason: running.uxHold,
      ...(headOid ? { headOid } : {}),
      recoverable: !isUnrecoverableBlockingReason(running.uxHold),
    };
  }
  if (running?.quotaHold) {
    const headOid = item.headOid ?? running.claim?.headOid;
    return {
      source: "quota",
      stepId: running.stepId,
      stepLabel: stepLabel(running.stepId),
      reason: running.quotaHold,
      ...(headOid ? { headOid } : {}),
      recoverable: true,
    };
  }
  const failed = item.run?.failed;
  const base = item.git.baseTipCommit;
  if (failed && item.run?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
    && item.headOid && base && item.policyKey
    && failed.headOid === item.headOid && failed.baseOid === base && failed.policyKey === item.policyKey) {
    return {
      source: "failed",
      stepId: failed.stepId,
      stepLabel: stepLabel(failed.stepId),
      reason: failed.reason,
      headOid: failed.headOid,
      recoverable: !isUnrecoverableBlockingReason(failed.reason),
    };
  }
  const issue = item.plan.find((entry) => entry.currentFailure);
  if (issue?.currentFailure) {
    return {
      source: "failed",
      stepId: issue.step.id,
      stepLabel: issue.step.label,
      reason: issue.currentFailure,
      ...(item.headOid ? { headOid: item.headOid } : {}),
      recoverable: !isUnrecoverableBlockingReason(issue.currentFailure),
    };
  }
  if (item.dispatchHold) {
    return {
      source: "denied",
      stepId: item.dispatchHold.stepId,
      stepLabel: item.dispatchHold.stepLabel,
      reason: item.dispatchHold.reason,
      ...(item.headOid ? { headOid: item.headOid } : {}),
      recoverable: !isUnrecoverableBlockingReason(item.dispatchHold.reason),
    };
  }
  return undefined;
}

export function disposeLocalThread(params: {
  plan: readonly FactoryPlannedStep[];
  autopilotMode: FactoryAutopilotMode;
  headOid?: string;
  agentRunning: boolean;
  idleSinceAt?: number;
  now?: number;
  run?: FactoryWorkflowRun;
  continuation?: FactoryPostMergeContinuationProjection;
  /** Only for a workflow whose steps wait for the thread's last turn to complete. */
  stoppedTurn?: FactoryStoppedTurn;
  /** Local owner UX action projection when upfront UX design or same-child review is missing or in flight. */
  uxAction?: FactoryLaunchUxActionState;
  workflowId?: string;
  branch?: string;
  detached?: boolean;
  worktreePath?: string;
  baseBranch?: string;
  policyKey?: string;
  dispatchHold?: FactoryLocalDispatchHold;
  unconfirmedPr?: boolean;
}): FactoryLocalDisposition {
  const {
    plan, autopilotMode, headOid, agentRunning, idleSinceAt, run, continuation, stoppedTurn, uxAction,
    workflowId, branch, detached, worktreePath, baseBranch, policyKey, dispatchHold, unconfirmedPr,
  } = params;
  const now = params.now ?? Date.now();
  const nextStep = plan.find((entry) => entry.status === "current" || entry.status === "running" || entry.status === "blocked");

  // 0. Multi-PR post-merge continuation takes precedence while the thread is idle
  // waiting to start its next wave after a merged PR.
  if (continuation && !agentRunning) {
    const prNumber = continuation.mergedPr.prNumber;
    if (continuation.status === "failed") {
      return {
        lane: "needs_you",
        reasonRank: 1,
        pill: "Continuation failed",
        pillKind: "blocked",
        reasonLine: continuation.lastError
          ? `PR #${prNumber} merged · ${continuation.lastError}`
          : `PR #${prNumber} merged · Could not start next chunk`,
        auto: false,
      };
    }
    if (continuation.autoEligible) {
      return {
        lane: "pre_pr",
        reasonRank: 2,
        pill: "Next chunk",
        pillKind: "decision",
        reasonLine: `PR #${prNumber} merged · Semi-auto starting next chunk`,
        auto: true,
      };
    }
    const remainingText = continuation.plan
      ? ` (${continuation.plan.remainingSteps} ${continuation.plan.remainingSteps === 1 ? "step" : "steps"} left)`
      : "";
    return {
      lane: "needs_you",
      reasonRank: 2,
      pill: continuation.status === "paused" ? "Paused" : `PR #${prNumber} merged`,
      pillKind: continuation.status === "paused" ? "paused" : "decision",
      reasonLine: continuation.status === "paused"
        ? `PR #${prNumber} merged · Continuation paused${remainingText}`
        : `PR #${prNumber} merged · Start next chunk${remainingText}`,
      auto: false,
    };
  }
  if (!nextStep) {
    return {
      lane: "needs_you",
      reasonRank: 2,
      pill: "Open PR",
      pillKind: "decision",
      reasonLine: "All pre-PR steps passed",
      auto: false,
    };
  }

  const isPrLate = (workflowId ?? run?.workflowId) === BUILTIN_PR_LATE_WORKFLOW_ID;
  if (isPrLate && unconfirmedPr) {
    return {
      lane: "needs_you",
      reasonRank: 1,
      pill: "PR unconfirmed",
      pillKind: "blocked",
      reasonLine: FACTORY_UNCONFIRMED_PR_REASON,
      auto: false,
      nextStep,
    };
  }

  const handback = isPrLate ? run?.handback : undefined;
  if (handback && (handback.state === "active" || handback.state === "publishing")
    && !factoryHandbackMismatchReason(handback, {
      worktreePath,
      branch,
      detached,
      headOid,
      baseBranch,
      policyKey,
      requireCheckout: true,
    })) {
    const short = (headOid ?? handback.headOid).slice(0, 10);
    const reasonLine = `Waiting for this thread to open the PR at ${short}`;
    if (agentRunning) {
      return {
        lane: "pre_pr",
        reasonRank: 2,
        pill: "Handed to thread · turn running",
        pillKind: "running",
        reasonLine,
        auto: false,
        nextStep,
      };
    }
    return {
      lane: "needs_you",
      reasonRank: 2,
      pill: "Handed to thread",
      pillKind: "paused",
      reasonLine,
      auto: false,
      nextStep,
    };
  }

  const isSemiAuto = autopilotMode === "semi_auto" || autopilotMode === "enforce";
  const isHeld = Boolean(run?.heldUntil && run.heldUntil > now);

  function waitForTurn({ turnId, status }: FactoryStoppedTurn, next: FactoryPlannedStep): FactoryLocalDisposition {
    const failed = status === "failed";
    return {
      lane: "needs_you",
      reasonRank: 2,
      pill: failed ? "Turn failed" : "Turn stopped",
      pillKind: "decision",
      reasonLine: `${next.step.label} · The last turn in this thread ${failed ? "failed" : "was stopped"}, so Factory is waiting`,
      auto: false,
      nextStep: next,
      stoppedTurn: { turnId, status },
    };
  }
  // A claimed step also waits, because its result can start a repair. Its own stopped turn is a failure instead.
  if (stoppedTurn && isSemiAuto && !isHeld && !agentRunning && run?.running?.claim && run.running.turnId !== stoppedTurn.turnId) {
    return waitForTurn(stoppedTurn, nextStep);
  }

  if (run?.running?.quotaHold && !agentRunning && !isHeld) {
    return {
      lane: "needs_you", reasonRank: 2, pill: "Plan quota", pillKind: "decision",
      reasonLine: run.running.quotaHold, auto: false, nextStep,
    };
  }

  // An explicitly approved Factory UX child turn is currently running in this worktree.
  if (uxAction?.kind === "pending" && !agentRunning && !isHeld) {
    return {
      lane: uxAction.stalled ? "needs_you" : "pre_pr",
      reasonRank: 2,
      pill: uxAction.designHeadOid ? "UX review" : "UX design",
      pillKind: uxAction.stalled ? "decision" : "running",
      reasonLine: uxAction.explanation,
      auto: false,
      nextStep,
    };
  }

  // A finished paid turn waiting on the design child is not still coding.
  if (run?.running?.uxHold && !agentRunning && !isHeld) {
    return {
      lane: "needs_you", reasonRank: 2,
      pill: uxAction && uxAction.kind !== "review_implementation" ? "UX design" : "UX review", pillKind: "decision",
      reasonLine: uxAction?.explanation ?? run.running.uxHold, auto: false, nextStep,
    };
  }

  // A cleanly restarted PR Late branch at 0 commits ahead stays actionable for upfront UX design approval.
  if (uxAction?.kind === "start_design" && nextStep.step.kind === "commit" && nextStep.status === "blocked" && !agentRunning && !isHeld) {
    return {
      lane: "needs_you",
      reasonRank: 2,
      pill: "UX design",
      pillKind: "decision",
      reasonLine: uxAction.explanation,
      auto: false,
      nextStep,
    };
  }

  if (agentRunning && isPrLate) {
    if (run?.running?.uxHold) {
      return {
        lane: "pre_pr", reasonRank: 2, pill: "UX review · turn running", pillKind: "running",
        reasonLine: run.running.uxHold, auto: false, nextStep,
      };
    }
    if (run?.running?.quotaHold) {
      return {
        lane: "pre_pr", reasonRank: 2, pill: "Plan quota · turn running", pillKind: "running",
        reasonLine: run.running.quotaHold, auto: false, nextStep,
      };
    }
    const issue = plan.find((entry) => entry.currentFailure);
    if (issue) {
      return {
        lane: "pre_pr", reasonRank: 2, pill: `${issue.step.label} failed · turn running`, pillKind: "running",
        reasonLine: issue.currentFailure!, auto: false, nextStep,
      };
    }
    if (dispatchHold && isSemiAuto) {
      return {
        lane: "pre_pr", reasonRank: 2, pill: "Dispatch held · turn running", pillKind: "running",
        reasonLine: dispatchHold.reason, auto: false, nextStep,
      };
    }
  }

  // 1. Running step (or active agent turn) stays in Pre-PR background.
  if (nextStep.status === "running" || agentRunning) {
    const pill = nextStep.status === "running" ? runningPillForStep(nextStep.step) : "Agent working";
    return {
      lane: "pre_pr",
      reasonRank: 2,
      pill,
      pillKind: "running",
      reasonLine: nextStep.subLabel || pill,
      auto: false,
      nextStep,
    };
  }

  // 2. Blocked step always needs the operator at rank 1.
  if (nextStep.status === "blocked") {
    // A failed Verify and a later stopped implementing turn require independent decisions.
    if (stoppedTurn && isSemiAuto && !isHeld && nextStep.step.kind === "verify" && run?.failed?.stepId === nextStep.step.id) {
      return waitForTurn(stoppedTurn, nextStep);
    }
    const pill = nextStep.step.kind === "rebase"
      ? "Conflicts"
      : nextStep.step.kind === "review"
        ? (nextStep.subLabel || "Findings")
        : "Blocked";
    return {
      lane: "needs_you",
      reasonRank: 1,
      pill,
      pillKind: "blocked",
      reasonLine: nextStep.blockedReason || nextStep.subLabel || "Needs attention",
      auto: false,
      nextStep,
    };
  }

  // 3. Require consent for the current range before starting another step.
  const pausedAfter = isSemiAuto && !isHeld ? pendingWorkflowPause(plan, nextStep, run, headOid) : undefined;
  if (pausedAfter) {
    return {
      lane: "needs_you",
      reasonRank: 2,
      pill: "Paused",
      pillKind: "paused",
      reasonLine: `Paused after ${pausedAfter.step.label} · next: ${nextStep.step.label}`,
      auto: false,
      nextStep,
      pausedAfter,
    };
  }

  // 4. Semi-auto auto-advance check (never when Off, Observe, held, or open_pr ask gate).
  if (isSemiAuto && !isHeld) {
    const step = nextStep.step;
    let canAuto = false;
    if (step.kind === "commit") {
      const idleMin = step.autoCommitIdleMin;
      if (typeof idleMin === "number" && idleMin >= 5 && idleSinceAt !== undefined) {
        canAuto = now - idleSinceAt >= idleMin * 60_000;
      }
    } else if (step.kind === "open_pr") {
      canAuto = factoryOpenPrAuthority(step) !== "ask";
    } else if (step.kind === "land_local") {
      canAuto = false;
    } else {
      canAuto = true;
    }

    if (canAuto && stoppedTurn && step.kind !== "commit") return waitForTurn(stoppedTurn, nextStep);
    if (canAuto && isPrLate && dispatchHold) {
      return {
        lane: "needs_you",
        reasonRank: 1,
        pill: "Dispatch held",
        pillKind: "blocked",
        reasonLine: `Last dispatch held · ${dispatchHold.reason}`,
        auto: false,
        nextStep,
      };
    }
    if (canAuto) {
      return {
        lane: "pre_pr",
        reasonRank: 2,
        pill: step.label,
        pillKind: "decision",
        reasonLine: `Semi-auto queued · ${step.label}`,
        auto: true,
        nextStep,
      };
    }
  }

  // 5. Waiting on operator.
  const pill = decisionPillForStep(nextStep.step);
  // Without its reason, a waiting branch looks like one Factory ignored.
  const hold = factoryLocalHold(run, now);
  // This reads no budget. Its line only says that the budget holds the thread, and `withCurrentFactoryBudgetHold` adds what is true now.
  const budgetHold = factoryBudgetHold(hold, {}, now);
  // The reason belongs to the step that was refused. New commits or a newer base can
  // send the plan back to an earlier step, which must not be shown as the one refused.
  const held = factoryHeldStepReason(hold, nextStep.step.id);
  return {
    lane: "needs_you",
    reasonRank: 2,
    pill,
    pillKind: "decision",
    reasonLine: budgetHold ? budgetHoldLine(nextStep, hold, budgetHold) : held && held !== hold?.reason
      ? `${nextStep.step.label} is next${nextStep.subLabel ? ` (${nextStep.subLabel})` : ""} · ${held}`
      : held ? `${nextStep.step.label} · ${held}`
        : nextStep.subLabel ? `${nextStep.step.label} · ${nextStep.subLabel}` : `Next: ${nextStep.step.label}`,
    auto: false,
    nextStep,
  };
}

/**
 * Lists any remaining enabled pre-PR steps that would be skipped by `Open PR now`,
 * and flags which of them carry a `pause` gate (requiring operator confirmation).
 */
export function inspectOpenPrNowOverride(plan: readonly FactoryPlannedStep[]): {
  skippedSteps: FactoryPlannedStep[];
  skippedPauseGates: FactoryPlannedStep[];
  requiresConfirmation: boolean;
} {
  const skippedSteps = plan.filter(
    (entry) => entry.phase === "pre_pr"
      && entry.step.kind !== "commit"
      && entry.step.kind !== "open_pr"
      && entry.status !== "done"
      && entry.status !== "skipped",
  );
  const skippedPauseGates = skippedSteps.filter((entry) => entry.step.gate === "pause");
  return {
    skippedSteps,
    skippedPauseGates,
    requiresConfirmation: skippedPauseGates.length > 0,
  };
}

/**
 * Carries completed step records across a rebase when every commit's `git patch-id --stable`
 * matches 1:1 (order-preserved). Any mismatch leaves the records on their old head so they
 * render as stale (`↻`) and re-run.
 */
export function carryBadgesAcrossRebase(
  done: readonly FactoryWorkflowCompletedStep[],
  oldHeadOid: string,
  newHeadOid: string,
  oldPatchIds: readonly string[],
  newPatchIds: readonly string[],
): FactoryWorkflowCompletedStep[] {
  const oldHead = normalizedOid(oldHeadOid);
  const newHead = normalizedOid(newHeadOid);
  if (!oldHead || !newHead || oldHead === newHead) return [...done];
  if (oldPatchIds.length === 0 || oldPatchIds.length !== newPatchIds.length) return [...done];
  for (let i = 0; i < oldPatchIds.length; i++) {
    if (!oldPatchIds[i] || oldPatchIds[i] !== newPatchIds[i]) return [...done];
  }
  return done.map((entry) =>
    !entry.policyKey && normalizedOid(entry.headOid) === oldHead
      ? { ...entry, headOid: newHead, patchIds: [...newPatchIds] }
      : entry,
  );
}

/** Formats passed fresh badges as a concise markdown checklist line for PR descriptions. */
export function formatWorkflowBadgeChecklist(
  badges: readonly FactoryLocalBadge[],
  headOid?: string,
): string | undefined {
  const fresh = badges.filter((badge) => !badge.stale);
  if (fresh.length === 0) return undefined;
  const names = [...new Set(fresh.map((badge) => badge.label))];
  const shortHead = headOid ? ` at \`${headOid.slice(0, 7)}\`` : "";
  return `- [x] ${names.join(" · ")}${shortHead}`;
}

const ORIGIN_PRIORITY: Record<FactorySkillOriginKind, number> = {
  repo: 0,
  user: 1,
  builtin: 2,
};

/**
 * De-duplicates skills across configured harnesses + direct repo scan.
 * Keyed case-insensitively by skill name; prefers repo > user > builtin path.
 */
export function dedupeProjectSkills(
  entries: readonly FactoryProjectSkillCatalogEntry[],
  configuredHarnesses: readonly string[],
): FactoryProjectSkill[] {
  const allHarnesses = [...new Set(configuredHarnesses.filter(Boolean))];
  const byKey = new Map<string, {
    name: string;
    description?: string;
    path?: string;
    absolutePath?: string;
    origin: FactorySkillOriginKind;
    harnesses: Set<string>;
    distinctPaths: Set<string>;
  }>();

  for (const entry of entries) {
    if (entry.enabled === false) continue;
    const trimmedName = entry.name.trim();
    if (!trimmedName) continue;
    const key = trimmedName.toLowerCase();
    const existing = byKey.get(key);
    const normalizedPath = entry.path?.trim() || undefined;
    if (!existing) {
      const harnesses = new Set<string>();
      if (entry.harness) harnesses.add(entry.harness);
      const distinctPaths = new Set<string>();
      if (normalizedPath) distinctPaths.add(normalizedPath);
      byKey.set(key, {
        name: trimmedName,
        ...(entry.description?.trim() ? { description: entry.description.trim() } : {}),
        ...(normalizedPath ? { path: normalizedPath, absolutePath: normalizedPath } : {}),
        origin: entry.origin,
        harnesses,
        distinctPaths,
      });
      continue;
    }

    if (entry.harness) existing.harnesses.add(entry.harness);
    if (normalizedPath) existing.distinctPaths.add(normalizedPath);
    if (!existing.description && entry.description?.trim()) {
      existing.description = entry.description.trim();
    }
    const betterOrigin = ORIGIN_PRIORITY[entry.origin] < ORIGIN_PRIORITY[existing.origin];
    const fillMissingPath = !existing.path && Boolean(normalizedPath);
    if (betterOrigin || fillMissingPath) {
      existing.origin = betterOrigin ? entry.origin : existing.origin;
      if (normalizedPath) {
        existing.path = normalizedPath;
        existing.absolutePath = normalizedPath;
      }
      if (entry.description?.trim()) existing.description = entry.description.trim();
    }
  }

  return [...byKey.values()]
    .map((item) => {
      const harnesses = allHarnesses.length > 0
        ? allHarnesses.filter((h) => item.harnesses.has(h) || item.origin === "repo")
        : [...item.harnesses].sort();
      const harnessSet = new Set(harnesses);
      const missingHarnesses = allHarnesses.filter((h) => !harnessSet.has(h));
      return {
        name: item.name,
        ...(item.description ? { description: item.description } : {}),
        ...(item.path ? { path: item.path } : {}),
        ...(item.absolutePath ? { absolutePath: item.absolutePath } : {}),
        origin: item.origin,
        harnesses,
        allHarnesses,
        missingHarnesses,
        sources: Math.max(1, item.distinctPaths.size),
      };
    })
    .sort((a, b) => {
      const originDiff = ORIGIN_PRIORITY[a.origin] - ORIGIN_PRIORITY[b.origin];
      if (originDiff !== 0) return originDiff;
      return a.name.localeCompare(b.name);
    });
}

const SKILL_LINK_PATTERN = /\[\$([A-Za-z0-9][A-Za-z0-9:_-]*)\]\(([^)\s]+)\)/g;

/**
 * Rewrites repo-relative skill mention paths (`.agents/skills/...`, `.claude/skills/...`)
 * to the thread's worktree absolute path at send time, and degrades missing harness skills
 * to plain `$name` with non-fatal warning notes.
 */
export function resolveWorkflowPromptSkills(params: {
  text: string;
  harness: string;
  worktreeRoot?: string;
  availableSkills?: readonly FactoryProjectSkill[];
}): { text: string; warnings: string[] } {
  const { text, harness, worktreeRoot, availableSkills } = params;
  const warnings: string[] = [];
  const skillByName = new Map(
    (availableSkills ?? []).map((skill) => [skill.name.toLowerCase(), skill]),
  );
  const root = worktreeRoot?.replace(/[\\/]+$/, "");

  const resolved = text.replace(SKILL_LINK_PATTERN, (_full, name: string, rawPath: string) => {
    const skill = skillByName.get(name.toLowerCase());
    if (skill && skill.harnesses.length > 0 && !skill.harnesses.includes(harness)) {
      warnings.push(`$${name} is not available in ${harness}`);
      return `$${name}`;
    }
    const isRelative = !rawPath.startsWith("/") && !rawPath.startsWith("~") && !/^[A-Za-z]:[\\/]/.test(rawPath);
    if (isRelative && root) {
      return `[$${name}](${root}/${rawPath.replace(/^\.\//, "")})`;
    }
    return `[$${name}](${rawPath})`;
  });

  return { text: resolved, warnings };
}
