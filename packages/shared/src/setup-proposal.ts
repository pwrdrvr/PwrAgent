import type { AppServerBackendKind } from "./contracts/normalized-app-server";

export const factorySetupGrants = [
  "track_project", "pr_late", "route_jev", "observe_merge", "open_ready_pr", "repair_push", "semi_auto",
] as const;

export type FactorySetupGrant = typeof factorySetupGrants[number];
export type FactorySetupBlocker = { grant: FactorySetupGrant; reason: string };

export interface FactorySetupPlan {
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
  outcome?: FactorySetupOutcome;
  reason?: string;
  deliveryFailed?: boolean;
  deliveryUncertain?: boolean;
  bootstrapUncertain?: boolean;
  dismissedFrom?: "stale" | "failed";
  selfApprovalRefused?: boolean;
}

export type SetupProposalDecision = { id: string; version: number } & (
  | { action: "approve"; grants: FactorySetupGrant[] }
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
