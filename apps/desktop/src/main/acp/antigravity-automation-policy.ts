import type { ProviderAutomationConditionalRuleHook } from "@pwragent/owner-core/provider-automation-policy";
import {
  isValidAntigravityApiBillingAttestation,
  type AntigravityApiBillingAttestation,
  type AntigravityBillingDetectionStatus,
} from "@pwragent/shared/antigravity-billing";

export const ANTIGRAVITY_AUTOMATION_RULE_IDS = {
  CONSUMER_PLAN: "antigravity-consumer-plan",
  BILLING_UNKNOWN: "antigravity-billing-unknown",
  ATTESTATION_REQUIRED: "antigravity-attestation-required",
  API_BILLING: "antigravity-api-billing",
} as const;

/**
 * Builds PWR-271's conditional provider automation policy rule hook for
 * `"acp:antigravity"` (plugging directly into PWR-270's
 * `ProviderAutomationPolicyEvaluator` / `registerProviderAutomationConditionalRule`).
 *
 * Policy invariants:
 * - Fail-closed default: when `configuredMode === "inherit_policy"`, automated
 *   invocations are restricted (`require_human_dispatch`) whenever billing mode
 *   is `"consumer_oauth"` OR `"unknown"`. Only a conclusively confirmed
 *   `"api_billing"` detection allows automated invocations by default.
 * - Attestation gate: even if `configuredMode === "allow"` (for example via a
 *   hand-edited `config.toml`), automated invocations remain blocked unless a
 *   valid API-rate billing attestation is present OR `"api_billing"` was
 *   conclusively confirmed by `agy`.
 */
export function createAntigravityAutomationPolicyRule(options: {
  getBillingStatus: () => AntigravityBillingDetectionStatus;
  getAttestation?: () => AntigravityApiBillingAttestation | undefined;
}): ProviderAutomationConditionalRuleHook {
  return ({ entry }) => {
    const billing = options.getBillingStatus();
    const configuredMode = entry?.mode ?? "inherit_policy";
    const entryAttestation = isValidAntigravityApiBillingAttestation(entry?.attestation)
      ? entry?.attestation
      : undefined;
    const attestation = entryAttestation ?? options.getAttestation?.();
    const hasValidAttestation = isValidAntigravityApiBillingAttestation(attestation);

    if (configuredMode === "allow") {
      if (hasValidAttestation || billing.billingMode === "api_billing") {
        return undefined;
      }
      return {
        decision: "require_human_dispatch",
        ruleId: ANTIGRAVITY_AUTOMATION_RULE_IDS.ATTESTATION_REQUIRED,
        reason:
          "Disabling Antigravity's automated invocation restriction requires confirming API-rate billing in Settings → Antigravity.",
        enforcesAttestation: true,
      };
    }

    if (billing.billingMode === "api_billing") {
      return {
        decision: "allow",
        ruleId: ANTIGRAVITY_AUTOMATION_RULE_IDS.API_BILLING,
        reason: billing.detail ?? "Antigravity confirmed API-rate billing.",
      };
    }

    if (billing.billingMode === "consumer_oauth") {
      return {
        decision: "require_human_dispatch",
        ruleId: ANTIGRAVITY_AUTOMATION_RULE_IDS.CONSUMER_PLAN,
        reason:
          "Antigravity is on a Google consumer OAuth plan, which restricts automated invocations. Direct operator clicks are allowed; agent handoffs and messages are redirected to To-Do cards.",
        enforcesAttestation: true,
      };
    }

    return {
      decision: "require_human_dispatch",
      ruleId: ANTIGRAVITY_AUTOMATION_RULE_IDS.BILLING_UNKNOWN,
      reason:
        "Antigravity billing mode could not be verified as API-rate billing. Automated invocations are restricted by default; confirm API-rate billing in Settings → Antigravity to disable.",
      enforcesAttestation: true,
    };
  };
}
