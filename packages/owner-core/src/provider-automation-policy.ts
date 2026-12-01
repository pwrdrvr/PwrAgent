import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT,
  PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
  formatProviderAutomationRestrictionReason,
  isOperatorCallerOrigin,
  normalizeMaxConcurrentTurns,
  normalizeProviderAutomationPolicies,
  type DesktopProviderAutomationPolicyEntry,
  type DesktopProviderAutomationStatus,
  type DesktopProviderConcurrencyStatus,
  type ProviderAutomationPolicyDecisionKind,
  type ProviderAutomationPolicyEvaluation,
  type ProviderAutomationPolicyTable,
  type ProviderInvocationCallerOrigin,
} from "@pwragent/shared/provider-automation-policy";

export type ProviderAutomationConditionalRuleContext = {
  provider: AppServerBackendKind;
  callerOrigin: ProviderInvocationCallerOrigin;
  entry?: DesktopProviderAutomationPolicyEntry;
};

export type ProviderAutomationConditionalRuleResult = {
  decision: ProviderAutomationPolicyDecisionKind;
  ruleId: string;
  reason: string;
  /**
   * When true, a `"require_human_dispatch"` result overrides an unattested
   * operator `mode: "allow"` (used by PWR-271 for Antigravity API-billing
   * attestation enforcement). When false or omitted, explicit operator
   * `mode: "allow"` takes precedence over the conditional default rule.
   */
  enforcesAttestation?: boolean;
};

export type ProviderAutomationConditionalRuleHook = (
  context: ProviderAutomationConditionalRuleContext,
) => ProviderAutomationConditionalRuleResult | undefined;

export class ProviderAutomationRestrictedError extends Error {
  readonly code = PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE;
  readonly evaluation: ProviderAutomationPolicyEvaluation;

  constructor(evaluation: ProviderAutomationPolicyEvaluation, message?: string) {
    super(
      message
      ?? evaluation.reason
      ?? formatProviderAutomationRestrictionReason({
        provider: evaluation.provider,
      }),
    );
    this.name = "ProviderAutomationRestrictedError";
    this.evaluation = evaluation;
  }
}

export function isProviderAutomationRestrictedError(
  error: unknown,
): error is ProviderAutomationRestrictedError {
  if (error instanceof ProviderAutomationRestrictedError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; name?: unknown };
  return (
    candidate.code === PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE
    || candidate.name === "ProviderAutomationRestrictedError"
  );
}

/**
 * Pure, single-source-of-truth policy evaluation function.
 *
 * Precedence:
 * 1. Explicit operator callers (`operator`, `federated_operator`) are ALWAYS
 *    allowed.
 * 2. Explicit operator restriction (`mode === "require_human_dispatch"`) ALWAYS
 *    restricts non-operator callers.
 * 3. Explicit operator allow (`mode === "allow"`) allows non-operator callers,
 *    UNLESS a provider conditional rule returns `decision: "require_human_dispatch"`
 *    with `enforcesAttestation: true`.
 * 4. Inherit policy (`mode === "inherit_policy"` or unset) consults the
 *    provider's conditional rule hook, defaulting to `"allow"` when none
 *    applies.
 */
export function evaluateProviderAutomationPolicy(params: {
  provider: AppServerBackendKind;
  callerOrigin: ProviderInvocationCallerOrigin;
  policies?: ProviderAutomationPolicyTable;
  conditionalRule?: ProviderAutomationConditionalRuleHook;
}): ProviderAutomationPolicyEvaluation {
  const { provider, callerOrigin, conditionalRule } = params;
  const normalizedPolicies = normalizeProviderAutomationPolicies(
    params.policies,
  );
  const entry = normalizedPolicies[provider];
  const configuredMode =
    entry?.mode ?? PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT;
  const attestation = entry?.attestation;

  if (isOperatorCallerOrigin(callerOrigin)) {
    return {
      provider,
      callerOrigin,
      decision: "allow",
      configuredMode,
      source: "operator_caller",
      ...(attestation ? { attestation } : {}),
    };
  }

  if (configuredMode === "require_human_dispatch") {
    return {
      provider,
      callerOrigin,
      decision: "require_human_dispatch",
      configuredMode,
      source: "operator_override",
      reason: formatProviderAutomationRestrictionReason({ provider }),
      ...(attestation ? { attestation } : {}),
    };
  }

  const ruleResult = conditionalRule?.({
    provider,
    callerOrigin,
    entry,
  });

  if (configuredMode === "allow") {
    if (
      ruleResult
      && ruleResult.decision === "require_human_dispatch"
      && ruleResult.enforcesAttestation === true
    ) {
      return {
        provider,
        callerOrigin,
        decision: "require_human_dispatch",
        configuredMode,
        source: "provider_rule",
        ruleId: ruleResult.ruleId,
        reason: formatProviderAutomationRestrictionReason({
          provider,
          customReason: ruleResult.reason,
        }),
        ...(attestation ? { attestation } : {}),
      };
    }
    return {
      provider,
      callerOrigin,
      decision: "allow",
      configuredMode,
      source: "operator_override",
      ...(attestation ? { attestation } : {}),
    };
  }

  if (ruleResult) {
    return {
      provider,
      callerOrigin,
      decision: ruleResult.decision,
      configuredMode,
      source: "provider_rule",
      ruleId: ruleResult.ruleId,
      ...(ruleResult.decision === "require_human_dispatch"
        ? {
            reason: formatProviderAutomationRestrictionReason({
              provider,
              customReason: ruleResult.reason,
            }),
          }
        : {}),
      ...(attestation ? { attestation } : {}),
    };
  }

  return {
    provider,
    callerOrigin,
    decision: "allow",
    configuredMode,
    source: "default",
    ...(attestation ? { attestation } : {}),
  };
}

/**
 * Stateful registry wrapping {@link evaluateProviderAutomationPolicy} with
 * registered per-provider conditional rule hooks (for example PWR-271's
 * Antigravity plan/auth detection + attestation hook).
 */
export class ProviderAutomationPolicyEvaluator {
  private readonly readPolicies: () => ProviderAutomationPolicyTable | undefined;
  private readonly conditionalRules = new Map<
    AppServerBackendKind,
    ProviderAutomationConditionalRuleHook
  >();

  constructor(options: {
    readPolicies: () => ProviderAutomationPolicyTable | undefined;
  }) {
    this.readPolicies = options.readPolicies;
  }

  registerConditionalRule(
    provider: AppServerBackendKind,
    hook: ProviderAutomationConditionalRuleHook,
  ): () => void {
    this.conditionalRules.set(provider, hook);
    return () => {
      if (this.conditionalRules.get(provider) === hook) {
        this.conditionalRules.delete(provider);
      }
    };
  }

  evaluate(params: {
    provider: AppServerBackendKind;
    callerOrigin: ProviderInvocationCallerOrigin;
  }): ProviderAutomationPolicyEvaluation {
    return evaluateProviderAutomationPolicy({
      provider: params.provider,
      callerOrigin: params.callerOrigin,
      policies: this.readPolicies(),
      conditionalRule: this.conditionalRules.get(params.provider),
    });
  }

  assertAllowed(params: {
    provider: AppServerBackendKind;
    callerOrigin: ProviderInvocationCallerOrigin;
  }): ProviderAutomationPolicyEvaluation {
    const evaluation = this.evaluate(params);
    if (evaluation.decision === "require_human_dispatch") {
      throw new ProviderAutomationRestrictedError(evaluation);
    }
    return evaluation;
  }

  statusForProvider(
    provider: AppServerBackendKind,
    concurrencyStatus?: DesktopProviderConcurrencyStatus,
  ): DesktopProviderAutomationStatus {
    const policies = normalizeProviderAutomationPolicies(this.readPolicies());
    const entry = policies[provider];
    const evaluation = this.evaluate({
      provider,
      callerOrigin: "automation",
    });
    const configuredCap = normalizeMaxConcurrentTurns(entry?.maxConcurrentTurns);
    const effectiveCap =
      concurrencyStatus !== undefined
        ? concurrencyStatus.effectiveCap
        : (configuredCap ?? null);
    return {
      provider,
      configuredMode: evaluation.configuredMode,
      effectiveDecision: evaluation.decision,
      source:
        evaluation.source === "operator_caller" ? "default" : evaluation.source,
      ...(evaluation.reason ? { reason: evaluation.reason } : {}),
      ...(evaluation.ruleId ? { ruleId: evaluation.ruleId } : {}),
      ...(evaluation.attestation ? { attestation: evaluation.attestation } : {}),
      inFlightCount: concurrencyStatus?.inFlightCount ?? 0,
      queuedCount: concurrencyStatus?.queuedCount ?? 0,
      effectiveCap,
    };
  }

  statusesForProviders(
    providers: readonly AppServerBackendKind[],
  ): Record<string, DesktopProviderAutomationStatus> {
    const result: Record<string, DesktopProviderAutomationStatus> = {};
    for (const provider of providers) {
      result[provider] = this.statusForProvider(provider);
    }
    return result;
  }
}
