import {
  ProviderAutomationRestrictedError,
  evaluateProviderAutomationPolicy,
  type ProviderAutomationConditionalRuleHook,
} from "@pwragent/owner-core/provider-automation-policy";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopProviderAutomationStatus,
  DesktopProviderConcurrencyStatus,
  ProviderAutomationPolicyEvaluation,
  ProviderAutomationPolicyTable,
  ProviderInvocationCallerOrigin,
} from "@pwragent/shared/provider-automation-policy";
import { normalizeMaxConcurrentTurns } from "@pwragent/shared/provider-automation-policy";
import {
  getProviderAutomationConditionalRule,
  registerProviderAutomationConditionalRule,
} from "./provider-automation-policy-rules";

let providerAutomationPoliciesResolver:
  | (() => ProviderAutomationPolicyTable | undefined)
  | undefined;

let providerConcurrencyStatusResolver:
  | ((provider: AppServerBackendKind) => DesktopProviderConcurrencyStatus | undefined)
  | undefined;

export function setProviderAutomationPoliciesResolver(
  resolver: (() => ProviderAutomationPolicyTable | undefined) | undefined,
): void {
  providerAutomationPoliciesResolver = resolver;
}

export function setProviderConcurrencyStatusResolver(
  resolver:
    | ((provider: AppServerBackendKind) => DesktopProviderConcurrencyStatus | undefined)
    | undefined,
): void {
  providerConcurrencyStatusResolver = resolver;
}

export function resolveDesktopProviderConcurrencyStatus(
  provider: AppServerBackendKind,
  policies?: ProviderAutomationPolicyTable,
): DesktopProviderConcurrencyStatus {
  const live = providerConcurrencyStatusResolver?.(provider);
  const resolvedPolicies =
    policies ?? providerAutomationPoliciesResolver?.() ?? {};
  const configuredCap =
    normalizeMaxConcurrentTurns(resolvedPolicies[provider]?.maxConcurrentTurns) ?? null;
  if (live) {
    return {
      inFlightCount: live.inFlightCount,
      queuedCount: live.queuedCount,
      effectiveCap: configuredCap,
    };
  }
  return {
    inFlightCount: 0,
    queuedCount: 0,
    effectiveCap: configuredCap,
  };
}

export {
  ProviderAutomationRestrictedError,
  isProviderAutomationRestrictedError,
} from "@pwragent/owner-core/provider-automation-policy";
export {
  getProviderAutomationConditionalRule,
  registerProviderAutomationConditionalRule,
  type ProviderAutomationConditionalRuleHook,
};

/**
 * Single authoritative main-process evaluator for per-provider automated
 * invocation restrictions. Reads the live config-store policy table and any
 * registered provider-specific conditional rule hook.
 */
export function evaluateDesktopProviderAutomationPolicy(params: {
  provider: AppServerBackendKind;
  callerOrigin: ProviderInvocationCallerOrigin;
  policies?: ProviderAutomationPolicyTable;
  conditionalRule?: ProviderAutomationConditionalRuleHook;
}): ProviderAutomationPolicyEvaluation {
  const policies =
    params.policies
    ?? providerAutomationPoliciesResolver?.()
    ?? {};
  const conditionalRule =
    params.conditionalRule
    ?? getProviderAutomationConditionalRule(params.provider);
  return evaluateProviderAutomationPolicy({
    provider: params.provider,
    callerOrigin: params.callerOrigin,
    policies,
    conditionalRule,
  });
}

export function assertDesktopProviderAutomationAllowed(params: {
  provider: AppServerBackendKind;
  callerOrigin: ProviderInvocationCallerOrigin;
  policies?: ProviderAutomationPolicyTable;
  conditionalRule?: ProviderAutomationConditionalRuleHook;
}): ProviderAutomationPolicyEvaluation {
  const evaluation = evaluateDesktopProviderAutomationPolicy(params);
  if (evaluation.decision === "require_human_dispatch") {
    throw new ProviderAutomationRestrictedError(evaluation);
  }
  return evaluation;
}

export function resolveDesktopProviderAutomationStatus(
  provider: AppServerBackendKind,
  policies?: ProviderAutomationPolicyTable,
): DesktopProviderAutomationStatus {
  const evaluation = evaluateDesktopProviderAutomationPolicy({
    provider,
    callerOrigin: "automation",
    policies,
  });
  const concurrency = resolveDesktopProviderConcurrencyStatus(provider, policies);
  return {
    provider,
    configuredMode: evaluation.configuredMode,
    effectiveDecision: evaluation.decision,
    source:
      evaluation.source === "operator_caller" ? "default" : evaluation.source,
    ...(evaluation.reason ? { reason: evaluation.reason } : {}),
    ...(evaluation.ruleId ? { ruleId: evaluation.ruleId } : {}),
    ...(evaluation.attestation ? { attestation: evaluation.attestation } : {}),
    inFlightCount: concurrency.inFlightCount,
    queuedCount: concurrency.queuedCount,
    effectiveCap: concurrency.effectiveCap,
  };
}
