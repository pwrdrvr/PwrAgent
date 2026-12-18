import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  PROVIDER_AUTOMATION_POLICY_MODE_DEFAULT,
  PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
  formatProviderAgentDispatchRedirectReason,
  formatProviderAutomationRestrictionReason,
  isAgentDispatchCallerOrigin,
  isOperatorCallerOrigin,
  normalizeMaxConcurrentTurns,
  normalizeProviderAutomationGlobalDefault,
  normalizeProviderAutomationPolicies,
  type DesktopProviderAutomationPolicyEntry,
  type DesktopProviderAutomationStatus,
  type DesktopProviderConcurrencyStatus,
  type ProviderAutomationGlobalDefaultMode,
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
   * operator `mode: "allow"` for providers requiring an attestation.
   * When false or omitted, explicit operator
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
 * 2. Explicit per-provider restriction (`mode === "require_human_dispatch"`)
 *    ALWAYS restricts all non-operator callers.
 * 3. Explicit per-provider agent-dispatch routing
 *    (`mode === "require_human_for_agent_dispatch"`) restricts agent handoffs,
 *    cross-thread messages, and steering (`agent`, `federated_agent`) while
 *    allowing background automation callers — UNLESS an attestation-enforcing
 *    conditional provider rule (`enforcesAttestation: true`) blocks all
 *    non-operator callers.
 * 4. Explicit per-provider allow (`mode === "allow"`) allows non-operator
 *    callers (overriding a stricter global default), UNLESS a conditional
 *    provider rule returns `decision: "require_human_dispatch"` with
 *    `enforcesAttestation: true`.
 * 5. Inherit policy (`mode === "inherit_policy"` or unset):
 *    a. A conditional provider rule returning `decision: "require_human_dispatch"`
 *       takes precedence over a more permissive global default.
 *    b. Otherwise, `globalDefault` (`"allow"`,
 *       `"require_human_for_agent_dispatch"`, or `"require_human_dispatch"`)
 *       governs non-operator callers.
 *    c. When `globalDefault === "allow"` (the shipped default), a permitting
 *       conditional rule returns `source: "provider_rule"`, otherwise
 *       `source: "default"`.
 */
export function evaluateProviderAutomationPolicy(params: {
  provider: AppServerBackendKind;
  callerOrigin: ProviderInvocationCallerOrigin;
  globalDefault?: ProviderAutomationGlobalDefaultMode;
  policies?: ProviderAutomationPolicyTable;
  conditionalRule?: ProviderAutomationConditionalRuleHook;
}): ProviderAutomationPolicyEvaluation {
  const { provider, callerOrigin, conditionalRule } = params;
  const effectiveGlobalDefault = normalizeProviderAutomationGlobalDefault(
    params.globalDefault,
  );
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

  if (configuredMode === "require_human_for_agent_dispatch") {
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
    if (isAgentDispatchCallerOrigin(callerOrigin)) {
      return {
        provider,
        callerOrigin,
        decision: "require_human_dispatch",
        configuredMode,
        source: "operator_override",
        reason: formatProviderAgentDispatchRedirectReason({
          provider,
          scope: "provider_override",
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

  if (ruleResult && ruleResult.decision === "require_human_dispatch") {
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

  if (effectiveGlobalDefault === "require_human_dispatch") {
    return {
      provider,
      callerOrigin,
      decision: "require_human_dispatch",
      configuredMode,
      source: "global_default",
      reason: formatProviderAutomationRestrictionReason({
        provider,
        inheritedFromGlobalDefault: true,
      }),
      ...(attestation ? { attestation } : {}),
    };
  }

  if (effectiveGlobalDefault === "require_human_for_agent_dispatch") {
    if (isAgentDispatchCallerOrigin(callerOrigin)) {
      return {
        provider,
        callerOrigin,
        decision: "require_human_dispatch",
        configuredMode,
        source: "global_default",
        reason: formatProviderAgentDispatchRedirectReason({
          provider,
          scope: "global_default",
        }),
        ...(attestation ? { attestation } : {}),
      };
    }
    return {
      provider,
      callerOrigin,
      decision: "allow",
      configuredMode,
      source: ruleResult ? "provider_rule" : "global_default",
      ...(ruleResult ? { ruleId: ruleResult.ruleId } : {}),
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

export function buildProviderAutomationStatus(params: {
  provider: AppServerBackendKind;
  globalDefault?: ProviderAutomationGlobalDefaultMode;
  policies?: ProviderAutomationPolicyTable;
  conditionalRule?: ProviderAutomationConditionalRuleHook;
  concurrencyStatus?: DesktopProviderConcurrencyStatus;
}): DesktopProviderAutomationStatus {
  const normalizedPolicies = normalizeProviderAutomationPolicies(
    params.policies,
  );
  const entry = normalizedPolicies[params.provider];
  const configuredCap = normalizeMaxConcurrentTurns(entry?.maxConcurrentTurns);
  const effectiveCap =
    params.concurrencyStatus !== undefined
      ? params.concurrencyStatus.effectiveCap
      : (configuredCap ?? null);
  const background = evaluateProviderAutomationPolicy({
    provider: params.provider,
    callerOrigin: "automation",
    globalDefault: params.globalDefault,
    policies: normalizedPolicies,
    conditionalRule: params.conditionalRule,
  });
  const agent = evaluateProviderAutomationPolicy({
    provider: params.provider,
    callerOrigin: "agent",
    globalDefault: params.globalDefault,
    policies: normalizedPolicies,
    conditionalRule: params.conditionalRule,
  });
  return {
    provider: params.provider,
    configuredMode: background.configuredMode,
    effectiveDecision: background.decision,
    agentDispatchDecision: agent.decision,
    agentDispatchSource:
      agent.source === "operator_caller" ? "default" : agent.source,
    ...(agent.reason ? { agentDispatchReason: agent.reason } : {}),
    source:
      background.source === "operator_caller" ? "default" : background.source,
    ...(background.reason ? { reason: background.reason } : {}),
    ...(background.ruleId ? { ruleId: background.ruleId } : {}),
    ...(background.attestation ? { attestation: background.attestation } : {}),
    inFlightCount: params.concurrencyStatus?.inFlightCount ?? 0,
    queuedCount: params.concurrencyStatus?.queuedCount ?? 0,
    effectiveCap,
  };
}

/**
 * Stateful registry wrapping {@link evaluateProviderAutomationPolicy} with
 * registered per-provider conditional rule hooks.
 */
export class ProviderAutomationPolicyEvaluator {
  private readonly readPolicies: () => ProviderAutomationPolicyTable | undefined;
  private readonly readGlobalDefault?: () =>
    | ProviderAutomationGlobalDefaultMode
    | undefined;
  private readonly conditionalRules = new Map<
    AppServerBackendKind,
    ProviderAutomationConditionalRuleHook
  >();

  constructor(options: {
    readPolicies: () => ProviderAutomationPolicyTable | undefined;
    readGlobalDefault?: () => ProviderAutomationGlobalDefaultMode | undefined;
  }) {
    this.readPolicies = options.readPolicies;
    this.readGlobalDefault = options.readGlobalDefault;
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
      globalDefault: this.readGlobalDefault?.(),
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
    return buildProviderAutomationStatus({
      provider,
      globalDefault: this.readGlobalDefault?.(),
      policies: this.readPolicies(),
      conditionalRule: this.conditionalRules.get(provider),
      concurrencyStatus,
    });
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
