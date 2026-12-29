import type { FederationRemoteTarget } from "./contracts/federation";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";
import { factoryDailyLimitSources, type FactoryCodingBudgetMode } from "./factory-budget";

export const factorySetupGrants = [
  "track_project", "pr_late", "route_jev", "observe_merge", "open_ready_pr", "repair_push", "semi_auto",
  "model_plan", "daily_spend", "decision_calls", "coding_turns",
  "auto_merge_low",
] as const;

export type FactorySetupGrant = typeof factorySetupGrants[number];

/** Where the operator resolves a blocker. Navigation only: opening one grants nothing. */
export type FactorySetupRemedy = "project_setup" | "factory" | "decision_account" | "github" | "pr_automation" | "skills";

export interface FactorySetupBlocker {
  grant: FactorySetupGrant;
  reason: string;
  /**
   * `configuration`: a setting is missing. `authority`: only the operator can allow it.
   * `evidence`: the owner must read current state again. `policy`: a stricter rule wins.
   */
  kind?: "configuration" | "authority" | "evidence" | "policy";
  remedy?: FactorySetupRemedy;
}

/** An offered setting. Never selected for the operator, implied by another grant or counted as remaining. */
export type FactorySetupOptIn = FactorySetupPlan["changes"][number];

export type FactorySpendingGrant = "daily_spend" | "decision_calls" | "coding_turns";

/** Untrusted suggestions. Never apply these amounts directly or infer a cost from a model. */
export interface FactorySetupPreferences extends Partial<import("./factory-workflow").FactoryModelSelection> {
  dailyUsd?: number;
  decisionMaxUsd?: number;
  turnMaxUsd?: number;
  codingBudgetMode?: FactoryCodingBudgetMode;
  semiAuto?: boolean;
  autoMergeLow?: boolean;
}

/** What the operator reads before entering an amount. Display and bounds only, never authority. */
export interface FactorySetupSpending {
  period: "utc_day";
  scope: "project";
  /** Saved operator limit. Zero authorizes nothing. */
  currentDailyUsd: number;
  /** A starting value for the operator to review, not a default that applies itself. */
  offeredDailyUsd: number;
  /** Lower of these and the approved amount is enforced. */
  limits: { source: "repository" | "machine" | "fleet" | "default"; usd: number }[];
  decision?: {
    provider: "jev" | "openai";
    model: string;
    account: string;
    /** `operator`: only the operator can state the most one call costs. */
    bound: "operator" | "computed";
    maxUsd?: number;
    enabled: boolean;
    /** Approving calls also requires this route change. */
    requiresRoute: boolean;
    /** An approval in effect now that the route change would end. */
    replaces?: { model: string; maxUsd: number };
  };
  codingTurns: {
    confirmed: boolean;
    maxUsd?: number;
    budgetMode?: FactoryCodingBudgetMode;
    unlimitedEligible?: boolean;
    unlimitedHoldReason?: string;
    subscriptionPlans?: string[];
    disclosures?: string[];
  };
  requestCeilings: { threadsPerProjectDay: number; turnsPerThreadDay: number; decisionsPerThreadDay: number };
  /** Why an unoffered spending grant is unavailable. Separate from proposal prerequisites. */
  holds: { grant: FactorySpendingGrant; reason: string }[];
}

/** Entered on the local operator card. Never accepted from an Agent or over MCP. */
export interface FactorySpendingApproval {
  dailyUsd?: number;
  decisionMaxUsd?: number;
  turnMaxUsd?: number;
  codingBudgetMode?: FactoryCodingBudgetMode;
}

export interface FactorySetupPlan {
  preferences?: FactorySetupPreferences;
  codingPlan?: { digest: string; requiresConfirmation: boolean };
  optIns?: FactorySetupOptIn[];
  spending?: FactorySetupSpending;
  info?: { setting: string; value: string }[];
  projectKey: string;
  instanceId: string;
  instanceLabel?: string;
  repositoryKey?: string;
  revision: string;
  head: string;
  changes: { grant: FactorySetupGrant; setting: string; before: unknown; after: unknown }[];
  requiredGrants: FactorySetupGrant[];
  prerequisites: FactorySetupBlocker[];
}

export interface FactorySetupOutcome {
  status: "applied" | "partial" | "failed" | "stale";
  readback: { setting: string; value: unknown }[];
  remaining: FactorySetupBlocker[];
}

/** Changes that earlier versions of this request already applied, with their last owner readback. */
export interface SetupAppliedChanges {
  version: number;
  grants: FactorySetupGrant[];
  readback: FactorySetupOutcome["readback"];
  readbackAt?: number;
}

export interface SetupCaller {
  backend: string;
  threadId: string;
  turnId?: string;
}

export interface SetupThread {
  backend: AppServerBackendKind;
  threadId: string;
}

export type SetupWorkerState = "uncertain" | "unavailable" | "archived" | "missing" | "changed" | "other_owner";

/** Why the Setup Agent recorded for this project cannot be used now. */
export interface SetupWorkerIssue {
  state: SetupWorkerState;
  /** Absent only when creation was never acknowledged. */
  thread?: SetupThread;
  /** Written for the operator, including what to do next. */
  message: string;
}

/** The recorded worker is known to be unusable, so the operator may approve a new one. Every other state waits. */
export function replaceableSetupWorker({ state }: SetupWorkerIssue) {
  return state === "archived" || state === "missing" || state === "changed";
}

export interface SetupDiscovery {
  plan: FactorySetupPlan;
  /** A null candidate requires operator approval to create a new Agent. */
  agent: (SetupThread & { name: string }) | null;
  /** Set only while the recorded Setup Agent cannot be used. Never set together with an agent. */
  worker?: SetupWorkerIssue;
}

export interface SetupProposal extends SetupDiscovery {
  id: string;
  version: number;
  origin: SetupThread;
  originTitle?: string;
  readbackAt?: number;
  authority?: "one-shot";
  createdAt: number;
  expiresAt: number;
  status: "pending" | "applying" | "applied" | "partial" | "denied" | "stale" | "expired" | "failed" | "blocked";
  approvedGrants: FactorySetupGrant[];
  approvedSpending?: FactorySpendingApproval;
  outcome?: FactorySetupOutcome;
  applied?: SetupAppliedChanges;
  /** The operator closed what is left. Applied changes stay in effect and the request can be reopened. */
  closedAt?: number;
  reason?: string;
  deliveryFailed?: boolean;
  deliveryUncertain?: boolean;
  bootstrapUncertain?: boolean;
  dismissedFrom?: "stale" | "failed";
  selfApprovalRefused?: boolean;
  /** Owner clock reading when this snapshot was read. Viewer timing only, never authority. */
  ownerNow?: number;
  /** Owning peer stamped by a viewer; absent on the owner itself. */
  federationTarget?: FederationRemoteTarget;
  /** Owning machine display label stamped by a viewer or derived from plan metadata. */
  ownerLabel?: string;
}

export type SetupProposalDecision = { id: string; version: number } & (
  | { action: "approve"; grants: FactorySetupGrant[]; spending?: FactorySpendingApproval }
  | { action: "deny"; reason?: string }
  | { action: "refresh" | "retry" }
);

/** Decision sent from an operator window, naming the owning peer for remote proposals. */
export type SetupProposalDecisionInput = SetupProposalDecision & {
  federationTarget?: FederationRemoteTarget;
};

/** Wire reply for listing setup proposals from an owner, stamped with the owner's clock. */
export interface SetupProposalListResponse {
  proposals: SetupProposal[];
  ownerNow: number;
}

/** Wire reply for deciding a setup proposal on its owner, stamped with the owner's clock. */
export interface SetupProposalDecideResponse {
  proposal: SetupProposal;
  ownerNow: number;
}

export function setupProposalOwnerLabel(proposal: Pick<SetupProposal, "ownerLabel" | "plan">): string {
  return proposal.ownerLabel?.trim() || proposal.plan.instanceLabel?.trim() || proposal.plan.instanceId;
}

export function setupProposalMatchesOwner(
  proposal: Pick<SetupProposal, "federationTarget">,
  target?: FederationRemoteTarget,
): boolean {
  return (proposal.federationTarget?.instanceId ?? null) === (target?.instanceId ?? null);
}

export interface SetupProposalRequester {
  /** Audit an already refused request. Cannot resolve, refresh or issue a grant. */
  recordRefusal?(caller: SetupCaller, proposalId: string): void;
  discover(caller: SetupCaller, projectKey: string, preferences?: FactorySetupPreferences): Promise<SetupDiscovery>;
  request(caller: SetupCaller, projectKey: string, preferences?: FactorySetupPreferences): Promise<SetupProposal>;
  status(caller: SetupCaller, proposalId: string, version?: number): Promise<SetupProposal>;
}

/** Local operator only. Neither this port nor its inputs cross the MCP boundary. */
export interface SetupProposalOperator {
  subscribe(listener: () => void): () => void;
  list(): Promise<SetupProposal[]>;
  decide(input: SetupProposalDecision): Promise<SetupProposal>;
}

/** The exact millionths of a dollar an amount states, or undefined for a finer one. Multiplying alone
 * is not exact: $2.01 becomes 2009999.9999999998 millionths and $4.03 becomes 4030000.0000000005. */
export function spendMicros(usd: number): number | undefined {
  const micros = Math.round(usd * 1_000_000);
  return Number.isSafeInteger(micros) && micros / 1_000_000 === usd ? micros : undefined;
}

/** Zero, missing, fractional-micro and non-finite amounts never authorize spending. */
export function isSpendAmount(usd: unknown): usd is number {
  return typeof usd === "number" && usd > 0 && spendMicros(usd) !== undefined;
}

/** Whole cents, or every digit of a smaller amount without scientific notation. */
export function formatSpendUsd(usd: number) {
  if (!Number.isFinite(usd)) return "$" + String(usd);
  const cents = usd.toFixed(2);
  if (Number(cents) === usd) return "$" + cents;
  const text = String(usd);
  if (!/[eE]/.test(text)) return "$" + text;
  const decimal = usd.toFixed(12).replace(/\.?0+$/, "");
  if (usd > 0 && decimal === "0") return "<$0.000000000001";
  return "$" + decimal;
}

export function offeredSetupGrants(plan: FactorySetupPlan): FactorySetupGrant[] {
  return [...new Set((plan.optIns ?? []).map((change) => change.grant))];
}

/** The daily limit that would be enforced after an approval. */
export function effectiveDailyUsd(spending: FactorySetupSpending, dailyUsd = spending.currentDailyUsd) {
  return Math.min(dailyUsd, ...spending.limits.map((limit) => limit.usd));
}

/** One reason an approval can't be sent, and the choice or amount that resolves it. */
export interface SetupSpendingIssue {
  message: string;
  /** Absent when the plan and the approval don't match, so no control on the card can fix it. */
  grant?: FactorySetupGrant;
}

/** The ledger rounds a finer limit down. */
const limitMicros = (usd: number) => spendMicros(usd) ?? Math.floor(usd * 1_000_000);

/** PR Late investigates, reviews and repairs up to twice before it opens a PR. */
const BRANCH_CODING_TURNS = 4;

/** What one decision call leaves for coding turns. Both hold their maximums against the same daily limit. */
const codingMicros = (limit: number, call = 0) =>
  Math.max(0, limitMicros(limit) - (spendMicros(call) ?? Math.ceil(call * 1_000_000)));

/** A started turn holds its full maximum for the rest of the UTC day, because no provider reports its final cost.
 * Returns the most a turn can cost and still leave room for one branch and one decision call. */
function codingTurnRoom(limit: number, call?: number) {
  const each = Math.floor(codingMicros(limit, call) / BRANCH_CODING_TURNS);
  // Whole cents read better. A limit too small for them keeps every digit.
  return (each < 10_000 ? each : Math.floor(each / 10_000) * 10_000) / 1_000_000;
}

/** Restates both amounts, because 35 meant as cents is $35.00 here. Suggests only amounts within the limit. */
function overDailyLimit(
  spending: FactorySetupSpending, usd: number, unit: string, limit: number, { current = false, enter = limit, purpose = "" } = {},
) {
  const source = spending.limits.find((entry) => entry.usd === limit)?.source;
  return (current ? "The current maximum of " : "") + formatSpendUsd(usd) + " per " + unit
    + " exceeds " + formatSpendUsd(limit) + " per day" + (source ? " (set by " + factoryDailyLimitSources[source] + ")" : "") + "."
    + (current ? "" : " Enter " + formatSpendUsd(enter) + " or less" + purpose + ".");
}

/** A positive amount can still be finer than the ledger counts. */
function amountIssue(usd: number | undefined, missing: string) {
  return usd !== undefined && usd > 0 && usd < 1_000_000 && spendMicros(usd) === undefined
    ? "Enter an amount with at most 6 decimal places." : missing;
}

/** One rule for the card, the approval service and the owner write. Empty only for an approval that can be sent.
 * Lists each grant once, so the card can mark every amount that needs a change. */
export function setupSpendingIssues(
  plan: FactorySetupPlan, grants: readonly FactorySetupGrant[], amounts: FactorySpendingApproval = {},
): SetupSpendingIssue[] {
  const issues: SetupSpendingIssue[] = [];
  function add(message: string, grant?: FactorySetupGrant) {
    if (!grant || !issues.some((issue) => issue.grant === grant)) issues.push(grant ? { message, grant } : { message });
    return issues;
  }
  const daily = grants.includes("daily_spend");
  const calls = grants.includes("decision_calls");
  const coding = grants.includes("coding_turns");
  const automatic = grants.includes("semi_auto") || grants.includes("auto_merge_low");
  const offered = offeredSetupGrants(plan);
  const { spending } = plan;
  const dailyMissing = amountIssue(amounts.dailyUsd, "Enter a daily limit above $0.");
  const callMissing = amountIssue(amounts.decisionMaxUsd, "Enter the most one decision call can cost. It must be above $0.");
  // A daily limit that is itself wrong can't be quoted as the one another amount exceeds.
  const exceeds = (usd: number, limit: number) => limit > 0 && usd > limit && (!daily || isSpendAmount(amounts.dailyUsd));
  if ((amounts.turnMaxUsd !== undefined || amounts.codingBudgetMode !== undefined) && !coding) {
    return add("Review the coding cost approval again.");
  }
  if (coding && !plan.codingPlan) {
    return add("Coding turns are unavailable.");
  }
  if (amounts.codingBudgetMode !== undefined
    && amounts.codingBudgetMode !== "capped"
    && amounts.codingBudgetMode !== "unlimited") {
    return add("Choose capped or subscription unlimited coding mode.", "coding_turns");
  }
  if (amounts.codingBudgetMode === "unlimited" && amounts.turnMaxUsd !== undefined) {
    return add("Unlimited subscription mode does not use a per-turn dollar maximum.", "coding_turns");
  }
  if (plan.codingPlan && (coding || automatic)) {
    if (!spending || (coding && !offered.includes("coding_turns"))) return add("Coding turns are unavailable.");
    const left = plan.requiredGrants.find((grant) => (grant === "route_jev" || grant === "model_plan") && !grants.includes(grant));
    if (left) add("Include the reviewed models and decision route.", left);
    if (plan.codingPlan.requiresConfirmation && !coding) add("Confirm coding costs before enabling automation.", "coding_turns");
    const limit = effectiveDailyUsd(spending, daily ? amounts.dailyUsd : undefined);
    const unlimitedCoding = coding
      ? amounts.codingBudgetMode === "unlimited"
      : spending.codingTurns.budgetMode === "unlimited";
    const turn = coding ? amounts.turnMaxUsd : spending.codingTurns.maxUsd;
    const call = calls ? amounts.decisionMaxUsd : spending.decision?.maxUsd;
    if (!(limit > 0)) add(daily ? dailyMissing : "Set a daily limit before enabling automation.", "daily_spend");
    if (unlimitedCoding) {
      if (!spending.codingTurns.unlimitedEligible) {
        add(spending.codingTurns.unlimitedHoldReason
          ?? "Unlimited coding mode requires eligible verified subscription plans and no explicit repository, machine, or fleet daily limit.",
        "coding_turns");
      }
    } else if (turn === undefined || turn < 0 || spendMicros(turn) === undefined) {
      add(coding ? amountIssue(turn, "Enter the most one coding turn can cost, or 0 if it has no marginal cost.")
        : "Confirm coding costs before enabling automation.", "coding_turns");
    } else if (exceeds(turn, limit)) {
      const branchUsd = codingTurnRoom(limit, isSpendAmount(call) && call < limit ? call : 0);
      add(overDailyLimit(spending, turn, "coding turn", limit, {
        current: !coding, ...(branchUsd > 0 ? { enter: branchUsd, purpose: " to finish a branch in a day" } : {}),
      }),
        coding || offered.includes("coding_turns") ? "coding_turns" : "daily_spend");
    }
    if (!isSpendAmount(call)) {
      add(calls ? callMissing : "Allow decision calls and enter the most one can cost.", "decision_calls");
    } else if (exceeds(call, limit)) {
      add(overDailyLimit(spending, call, "decision call", limit, { current: !calls }), calls ? "decision_calls" : "daily_spend");
    }
  }
  // An amount without its grant is a mismatch between what was shown and sent.
  if ((amounts.dailyUsd !== undefined && !daily) || (amounts.decisionMaxUsd !== undefined && !calls)) {
    return add("Review the spending approval again.");
  }
  if (!daily && !calls) return issues;
  if (!spending || (daily && !offered.includes("daily_spend")) || (calls && !offered.includes("decision_calls"))) {
    return add("Spending is not offered in this proposal.");
  }
  if (daily && !isSpendAmount(amounts.dailyUsd)) add(dailyMissing, "daily_spend");
  if (!calls) return issues;
  const { decision } = spending;
  if (!decision) return add("Select a decision model first.");
  const limit = effectiveDailyUsd(spending, daily ? amounts.dailyUsd : undefined);
  if (!(limit > 0)) add("Decision calls need a daily limit above $0.", "daily_spend");
  if (decision.requiresRoute && !grants.includes("route_jev")) add("Include the Jev route to allow its calls.", "route_jev");
  if (plan.requiredGrants.includes("track_project") && !grants.includes("track_project")) {
    add("Include project tracking to allow decision calls.", "track_project");
  }
  if (decision.bound === "computed" && amounts.decisionMaxUsd !== undefined) return add("Review the spending approval again.");
  const max = decision.bound === "computed" ? decision.maxUsd : amounts.decisionMaxUsd;
  if (!isSpendAmount(max)) add(callMissing, "decision_calls");
  else if (exceeds(max, limit)) {
    // The operator can't change a computed maximum, only the limit it has to fit.
    add(overDailyLimit(spending, max, "decision call", limit, { current: decision.bound === "computed" }),
      decision.bound === "computed" && daily ? "daily_spend" : "decision_calls");
  }
  return issues;
}

/** What valid amounts buy in a day. `short` explains a limit that would stop Factory partway through its first branch. */
export function codingTurnCoverage(
  plan: FactorySetupPlan, grants: readonly FactorySetupGrant[], amounts: FactorySpendingApproval,
): { turns: number; short?: string } | undefined {
  const { spending } = plan;
  const { turnMaxUsd: turn, codingBudgetMode } = amounts;
  // Subscription unlimited mode and zero-marginal-cost turns do not divide a daily dollar cap.
  if (!spending || codingBudgetMode === "unlimited" || !turn || setupSpendingIssues(plan, grants, amounts).length) return undefined;
  const limit = effectiveDailyUsd(spending, amounts.dailyUsd);
  const call = amounts.decisionMaxUsd ?? spending.decision?.maxUsd;
  const branchUsd = codingTurnRoom(limit, call);
  const turns = Math.floor(codingMicros(limit, call) / spendMicros(turn)!);
  if (turns >= BRANCH_CODING_TURNS) return { turns };
  return { turns, short: `${call ? "After one decision call, " : ""}${formatSpendUsd(limit)} per day covers ${turns === 1 ? "1 coding turn" : turns + " coding turns"} at `
    + `${formatSpendUsd(turn)}. One branch can take ${BRANCH_CODING_TURNS}, so Factory would stop partway until 00:00 UTC.`
    + (branchUsd > 0 ? ` Enter ${formatSpendUsd(branchUsd)} or less to finish a branch in a day.` : "") };
}

/** The first operator-facing problem, for callers that refuse an approval. */
export function setupSpendingError(
  plan: FactorySetupPlan, grants: readonly FactorySetupGrant[], amounts: FactorySpendingApproval = {},
): string | undefined {
  return setupSpendingIssues(plan, grants, amounts)[0]?.message;
}

/** Required changes the operator can approve now. Offered settings are never part of this. */
export function approvableSetupGrants(plan: FactorySetupPlan): FactorySetupGrant[] {
  return plan.requiredGrants.filter((grant) => !plan.prerequisites.some((blocker) => blocker.grant === grant));
}

/** Inputs still missing for this request. With every change saved, whatever still holds them counts. */
export function missingSetupInputs(plan: FactorySetupPlan, blockers = plan.prerequisites): FactorySetupBlocker[] {
  return blockers.filter(({ grant }) => !plan.requiredGrants.length || plan.requiredGrants.includes(grant));
}

/** Everything left waits for an input, so there is no approval to ask for. */
export function setupNeedsInput(plan: FactorySetupPlan) {
  return approvableSetupGrants(plan).length === 0 && missingSetupInputs(plan).length > 0;
}

/** Attention, notices and navigation ask only for decisions the operator can make now. */
export function awaitsSetupApproval({ status, plan }: Pick<SetupProposal, "status" | "plan">) {
  return (status === "pending" || status === "blocked") && !setupNeedsInput(plan);
}

export type SetupNextStep = "approve" | "resolve_blockers" | "refresh" | "wait" | "none";

/** One answer for the card, Attention and the Agent tools about who acts next. */
export function setupNextStep({ status, plan, outcome, closedAt, bootstrapUncertain, worker }: Pick<SetupProposal,
  "status" | "plan" | "outcome" | "closedAt" | "bootstrapUncertain" | "worker">): SetupNextStep {
  if (closedAt !== undefined || status === "denied" || status === "applied") return "none";
  if (status === "applying") return "wait";
  if (status === "pending" || status === "blocked") return setupNeedsInput(plan) ? "resolve_blockers" : "approve";
  if (status === "partial" && outcome?.remaining.length && outcome.remaining.every((blocker) =>
    blocker.kind || plan.prerequisites.some((entry) => entry.grant === blocker.grant && entry.reason === blocker.reason))) return "resolve_blockers";
  return status === "failed" && (bootstrapUncertain || worker?.state === "other_owner") ? "none" : "refresh";
}
