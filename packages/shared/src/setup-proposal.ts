import type { FederationRemoteTarget } from "./contracts/federation";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";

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
  codingTurns: { confirmed: boolean; maxUsd?: number };
  requestCeilings: { threadsPerProjectDay: number; turnsPerThreadDay: number; decisionsPerThreadDay: number };
  /** Why an unoffered spending grant is unavailable. Separate from proposal prerequisites. */
  holds: { grant: FactorySpendingGrant; reason: string }[];
}

/** Entered on the local operator card. Never accepted from an Agent or over MCP. */
export interface FactorySpendingApproval {
  dailyUsd?: number;
  decisionMaxUsd?: number;
  turnMaxUsd?: number;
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

/** Whole cents, or every digit of a smaller amount. */
export function formatSpendUsd(usd: number) {
  const cents = usd.toFixed(2);
  return "$" + (Number(cents) === usd ? cents : String(usd));
}

export function offeredSetupGrants(plan: FactorySetupPlan): FactorySetupGrant[] {
  return [...new Set((plan.optIns ?? []).map((change) => change.grant))];
}

/** The daily limit that would be enforced after an approval. */
export function effectiveDailyUsd(spending: FactorySetupSpending, dailyUsd = spending.currentDailyUsd) {
  return Math.min(dailyUsd, ...spending.limits.map((limit) => limit.usd));
}

/** One rule for the card, the approval service and the owner write. Returns the operator-facing problem. */
export function setupSpendingError(
  plan: FactorySetupPlan, grants: readonly FactorySetupGrant[], amounts: FactorySpendingApproval = {},
): string | undefined {
  const daily = grants.includes("daily_spend");
  const calls = grants.includes("decision_calls");
  const coding = grants.includes("coding_turns");
  const automatic = grants.includes("semi_auto") || grants.includes("auto_merge_low");
  if (amounts.turnMaxUsd !== undefined && !coding) return "Review the coding cost approval again.";
  if (plan.codingPlan && (coding || automatic)) {
    const { spending } = plan;
    if (!spending || (coding && !offeredSetupGrants(plan).includes("coding_turns"))) return "Coding turns are unavailable.";
    if (plan.requiredGrants.some((grant) => (grant === "route_jev" || grant === "model_plan") && !grants.includes(grant))) {
      return "Include the reviewed models and decision route.";
    }
    if (plan.codingPlan.requiresConfirmation && !coding) return "Confirm coding costs before enabling automation.";
    const limit = effectiveDailyUsd(spending, daily ? amounts.dailyUsd : undefined);
    const turn = coding ? amounts.turnMaxUsd : spending.codingTurns.maxUsd;
    const call = calls ? amounts.decisionMaxUsd : spending.decision?.maxUsd;
    if (!(limit > 0)) return "Set a daily limit before enabling automation.";
    if (turn === undefined || turn < 0 || spendMicros(turn) === undefined || turn > limit) {
      return "Confirm a coding turn maximum within the daily limit.";
    }
    if (!isSpendAmount(call) || call > limit) return "Confirm a Jev decision maximum within the daily limit.";
  }
  // An amount without its grant is a mismatch between what was shown and sent.
  if ((amounts.dailyUsd !== undefined && !daily) || (amounts.decisionMaxUsd !== undefined && !calls)) {
    return "Review the spending approval again.";
  }
  if (!daily && !calls) return undefined;
  const { spending } = plan;
  const offered = offeredSetupGrants(plan);
  if (!spending || (daily && !offered.includes("daily_spend")) || (calls && !offered.includes("decision_calls"))) {
    return "Spending is not offered in this proposal.";
  }
  if (daily && !isSpendAmount(amounts.dailyUsd)) return "Enter a daily limit above $0.";
  if (!calls) return undefined;
  const { decision } = spending;
  if (!decision) return "Select a decision model first.";
  const limit = effectiveDailyUsd(spending, daily ? amounts.dailyUsd : undefined);
  if (!(limit > 0)) return "Decision calls need a daily limit above $0.";
  if (decision.requiresRoute && !grants.includes("route_jev")) return "Include the Jev route to allow its calls.";
  if (plan.requiredGrants.includes("track_project") && !grants.includes("track_project")) {
    return "Include project tracking to allow decision calls.";
  }
  if (decision.bound === "computed" && amounts.decisionMaxUsd !== undefined) return "Review the spending approval again.";
  const max = decision.bound === "computed" ? decision.maxUsd : amounts.decisionMaxUsd;
  if (!isSpendAmount(max)) return "Enter the most one decision call can cost.";
  if (max > limit) return "The per-call maximum is above the daily limit.";
  return undefined;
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
