import type { AppServerBackendKind } from "./contracts/normalized-app-server";

export const factorySetupGrants = [
  "track_project", "pr_late", "route_jev", "observe_merge", "open_ready_pr", "repair_push", "semi_auto",
  "daily_spend", "decision_calls",
] as const;

export type FactorySetupGrant = typeof factorySetupGrants[number];
export type FactorySetupBlocker = { grant: FactorySetupGrant; reason: string };

/** An offered setting. Never selected for the operator, implied by another grant or counted as remaining. */
export type FactorySetupOptIn = FactorySetupPlan["changes"][number];

export type FactorySpendingGrant = "daily_spend" | "decision_calls";

/** What the operator reads before entering an amount. Display and bounds only, never authority. */
export interface FactorySetupSpending {
  period: "utc_day";
  scope: "project";
  /** Saved operator limit. Zero authorizes nothing. */
  currentDailyUsd: number;
  /** A starting value for the operator to review, not a default that applies itself. */
  offeredDailyUsd: number;
  /** Lower of these and the approved amount is enforced. */
  limits: { source: "repository" | "machine" | "default"; usd: number }[];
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
}

export interface FactorySetupPlan {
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

export interface SetupCaller {
  backend: string;
  threadId: string;
  turnId?: string;
}

export interface SetupThread {
  backend: AppServerBackendKind;
  threadId: string;
}

export interface SetupDiscovery {
  plan: FactorySetupPlan;
  /** A null candidate requires operator approval to create a new Agent. */
  agent: (SetupThread & { name: string }) | null;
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
  reason?: string;
  deliveryFailed?: boolean;
  deliveryUncertain?: boolean;
  bootstrapUncertain?: boolean;
  dismissedFrom?: "stale" | "failed";
  selfApprovalRefused?: boolean;
}

export type SetupProposalDecision = { id: string; version: number } & (
  | { action: "approve"; grants: FactorySetupGrant[]; spending?: FactorySpendingApproval }
  | { action: "deny"; reason?: string }
  | { action: "refresh" | "retry" }
);

export interface SetupProposalRequester {
  /** Audit an already refused request. Cannot resolve, refresh or issue a grant. */
  recordRefusal?(caller: SetupCaller, proposalId: string): void;
  discover(caller: SetupCaller, projectKey: string): Promise<SetupDiscovery>;
  request(caller: SetupCaller, projectKey: string): Promise<SetupProposal>;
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
