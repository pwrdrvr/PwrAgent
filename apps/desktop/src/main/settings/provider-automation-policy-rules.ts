import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ProviderAutomationConditionalRuleHook } from "@pwragent/owner-core/provider-automation-policy";

/**
 * Process-wide registry of provider-specific conditional automation policy
 * hooks (such as Antigravity's plan/auth detection & attestation check in
 * PWR-271). Kept separate from `desktop-settings-service.ts` so both the
 * snapshot builder and the main-process policy evaluator can read hooks
 * without forming an import cycle.
 */
const conditionalRules = new Map<
  AppServerBackendKind,
  ProviderAutomationConditionalRuleHook
>();

export function registerProviderAutomationConditionalRule(
  provider: AppServerBackendKind,
  hook: ProviderAutomationConditionalRuleHook,
): () => void {
  conditionalRules.set(provider, hook);
  return () => {
    if (conditionalRules.get(provider) === hook) {
      conditionalRules.delete(provider);
    }
  };
}

export function getProviderAutomationConditionalRule(
  provider: AppServerBackendKind,
): ProviderAutomationConditionalRuleHook | undefined {
  return conditionalRules.get(provider);
}

export function clearProviderAutomationConditionalRulesForTests(): void {
  conditionalRules.clear();
}
