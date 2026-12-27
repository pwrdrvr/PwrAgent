import { SetupDecisionRefused } from "@pwragent/owner-core/setup-proposal-service";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import {
  factorySetupGrants,
  type FactorySetupGrant,
  type FactorySpendingApproval,
  type SetupProposalDecideResponse,
  type SetupProposalDecision,
  type SetupProposalListResponse,
  type SetupProposalOperator,
} from "@pwragent/shared/setup-proposal";
import type { FederationRouter } from "./federation-router";

export const FEDERATION_SETUP_PROPOSAL_METHODS = {
  list: "setupProposals.list",
  decide: "setupProposals.decide",
} as const;

/**
 * Reading setup proposals requires `pending_request_control`, `thread_detail`,
 * and `setup_proposals`. Deciding additionally requires `turn_control`.
 * Contained peers are denied by `FederationRouter`.
 */
export const FEDERATION_SETUP_PROPOSAL_CAPABILITIES: Record<string, FederationCapability> = {
  [FEDERATION_SETUP_PROPOSAL_METHODS.list]: "pending_request_control",
  [FEDERATION_SETUP_PROPOSAL_METHODS.decide]: "pending_request_control",
};

export function additionalFederationSetupProposalCapabilities(
  method: string,
): FederationCapability[] | undefined {
  if (method === FEDERATION_SETUP_PROPOSAL_METHODS.list) {
    return ["setup_proposals", "thread_detail"];
  }
  if (method === FEDERATION_SETUP_PROPOSAL_METHODS.decide) {
    return ["setup_proposals", "turn_control"];
  }
  return undefined;
}

const VALID_GRANTS = new Set<string>(factorySetupGrants);

function parseSpendingApproval(raw: unknown): FactorySpendingApproval | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SetupDecisionRefused("Invalid setup spending approval.");
  }
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (key !== "dailyUsd" && key !== "decisionMaxUsd" && key !== "turnMaxUsd") {
      throw new SetupDecisionRefused("Unexpected field in setup spending approval.");
    }
    const value = input[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new SetupDecisionRefused("Invalid setup spending amount.");
    }
  }
  const { dailyUsd, decisionMaxUsd, turnMaxUsd } = input as FactorySpendingApproval;
  return {
    ...(dailyUsd === undefined ? {} : { dailyUsd }),
    ...(decisionMaxUsd === undefined ? {} : { decisionMaxUsd }),
    ...(turnMaxUsd === undefined ? {} : { turnMaxUsd }),
  };
}

/** Validate a remote operator's decision payload before touching the owner service. */
export function parseRemoteSetupProposalDecision(raw: unknown): SetupProposalDecision {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SetupDecisionRefused("Invalid setup proposal decision.");
  }
  const input = raw as Record<string, unknown>;
  if (input.federationTarget !== undefined) {
    throw new SetupDecisionRefused("Setup proposal requests must terminate at their owner.");
  }
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const version = input.version;
  if (!id || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new SetupDecisionRefused("Expected a valid setup proposal id and version.");
  }
  const action = input.action;
  if (action === "approve") {
    if (!Array.isArray(input.grants)
      || input.grants.some((grant) => typeof grant !== "string" || !VALID_GRANTS.has(grant))) {
      throw new SetupDecisionRefused("Invalid setup grants.");
    }
    const spending = parseSpendingApproval(input.spending);
    return {
      id,
      version,
      action: "approve",
      grants: input.grants as FactorySetupGrant[],
      ...(spending ? { spending } : {}),
    };
  }
  if (action === "deny") {
    if (input.reason !== undefined && typeof input.reason !== "string") {
      throw new SetupDecisionRefused("Invalid setup denial reason.");
    }
    return {
      id,
      version,
      action: "deny",
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    };
  }
  if (action === "refresh" || action === "retry") {
    return { id, version, action };
  }
  throw new SetupDecisionRefused("Unknown setup proposal action.");
}

export type LocalSetupProposalOwner = () => SetupProposalOperator | undefined;

export async function listLocalSetupProposalsForFederation(
  operator: LocalSetupProposalOwner,
  now: () => number = Date.now,
): Promise<SetupProposalListResponse> {
  const service = operator();
  if (!service) throw new Error("Setup is unavailable on this owner.");
  const proposals = await service.list();
  return { proposals, ownerNow: now() };
}

export async function decideLocalSetupProposalForFederation(
  operator: LocalSetupProposalOwner,
  raw: unknown,
  now: () => number = Date.now,
): Promise<SetupProposalDecideResponse> {
  const service = operator();
  if (!service) throw new SetupDecisionRefused("Setup is unavailable on this owner.");
  const decision = parseRemoteSetupProposalDecision(raw);
  const proposal = await service.decide(decision);
  return { proposal, ownerNow: now() };
}

/** The owner's side: an authenticated full peer's operator windows review and decide Setup Proposals here. */
export function registerFederationSetupProposalHandlers(
  router: FederationRouter,
  operator: LocalSetupProposalOwner,
  now: () => number = Date.now,
): void {
  router.registerHandler(FEDERATION_SETUP_PROPOSAL_METHODS.list, (envelope) => {
    const params = envelope.params as { federationTarget?: unknown } | undefined;
    if (params?.federationTarget !== undefined) {
      throw new Error("Setup proposal requests must terminate at their owner.");
    }
    return listLocalSetupProposalsForFederation(operator, now);
  });
  router.registerHandler(FEDERATION_SETUP_PROPOSAL_METHODS.decide, (envelope) =>
    decideLocalSetupProposalForFederation(operator, envelope.params, now));
}
