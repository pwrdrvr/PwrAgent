import type { ProviderAutomationConditionalRuleHook } from "@pwragent/owner-core/provider-automation-policy";

/**
 * Section 6 of Google's Antigravity Terms (reviewed 2026-12-01) permits the
 * unmodified harness through supported ACP, headless CLI, and cross-harness
 * interfaces. Billing/auth detection and legacy attestations do not gate these
 * invocations. Explicit operator restrictions still take precedence in the
 * generic evaluator. Credentials remain owned by the official runtime.
 * https://antigravity.google/terms/
 */
export function createAntigravityAutomationPolicyRule(): ProviderAutomationConditionalRuleHook {
  return () => ({
    decision: "allow",
    ruleId: "antigravity-supported-harness",
    reason: "Google permits supported invocation of the unmodified Antigravity harness.",
  });
}
