import { readyDecisionProviders, resolveDecisionModelSettings } from "@pwragent/shared/decision-models";
import { selectFactoryDecisionRoute, type FactoryRiskAutomation } from "@pwragent/shared/factory-landing-risk";
import { readDecisionProvidersReadiness, type DecisionSettingsReader } from "../openai-decisions/decision-provider-targets";
import type { factoryLaunchAuthority } from "./factory-launch-authority";
import type { FactoryRiskPorts } from "./factory-risk-assessment";

export interface FactoryDecisionSpending {
  readRiskAutomation?: (projectKey: string, threadRef: string) =>
    Promise<(FactoryRiskAutomation & { planDigest: string; dailySpendUsd: number }) | undefined>;
  reserveSpend?: ReturnType<typeof factoryLaunchAuthority>["reserveSpend"];
}

/** Binds one decision to its approved provider, account and reservation. */
export function factoryDecisionAuthority(
  settings: DecisionSettingsReader, options: FactoryDecisionSpending,
): FactoryRiskPorts["resolveDecisionAuthority"] {
  return async (projectKey, threadRef, claimId) => {
    const { readRiskAutomation, reserveSpend } = options;
    if (!readRiskAutomation || !reserveSpend) return undefined;
    const automation = await readRiskAutomation(projectKey, threadRef);
    if (!automation?.planDigest) return undefined;
    const ready = readyDecisionProviders(await readDecisionProvidersReadiness(settings));
    const route = selectFactoryDecisionRoute({
      ...automation,
      // Revalidate the enrolled route against the authorized limit. Only a
      // new invocation needs room for another reservation in today's balance.
      spendUsd: automation.dailySpendUsd,
      jevModel: ready.includes("jev") ? resolveDecisionModelSettings(settings.resolveDecisionModelSettings()).jevModel : undefined,
      openaiReady: ready.includes("openai"),
    });
    if ("hold" in route) return route;
    const accountId = () => route.provider === "jev"
      ? settings.resolveDecisionModelSettings().jev?.apiKeyId
      : settings.resolveOpenAIDecisionsSettings().apiKeyId;
    const expectedApiKeyId = accountId();
    if (!expectedApiKeyId) return { hold: "Bind the selected decision provider to the authorized account." };
    const { planDigest } = automation;
    let settle: ((actualUsd: number) => Promise<void>) | undefined;
    let settlement: { actualUsd: number; promise: Promise<void> } | undefined;
    let previouslyClaimed = false;
    return {
      ...route,
      expectedApiKeyId,
      planDigest,
      remainingUsd: automation.spendUsd,
      reserved: () => Boolean(settle),
      previouslyClaimed: () => previouslyClaimed,
      prepareDispatch: async () => {
        // The Decisions service checks the actual wire model before admission.
        const current = await readRiskAutomation(projectKey, threadRef);
        if (!current || current.planDigest !== planDigest || current.models?.decision !== route.model
          || !(current.spendUsd > 0) || current.spendUsd < route.maxUsd
          || route.provider === "jev" && current.jevMaxUsd !== route.maxUsd
          // The key was read after the plan. Switching accounts and back leaves the plan unchanged.
          || accountId() !== expectedApiKeyId) throw new Error("Decision authority changed.");
        try {
          settle = await reserveSpend({
            projectKey, threadRef, planDigest, kind: "decision", claimId: `${claimId}:${planDigest}`, maxUsd: route.maxUsd,
          });
        } catch (error) {
          previouslyClaimed = error instanceof Error && error.message === "Factory charge already claimed";
          throw error;
        }
        return () => {};
      },
      settle: async (actualUsd) => {
        if (!settle) throw new Error("Missing Factory decision reservation.");
        if (settlement !== undefined) {
          if (settlement.actualUsd !== actualUsd) {
            throw new Error("Conflicting Factory charge");
          }
          await settlement.promise;
          return;
        }
        // Latch the in-flight settlement synchronously before awaiting so
        // concurrent callers coalesce onto a single underlying settle call.
        const run = settle(actualUsd);
        const latched = { actualUsd, promise: run };
        settlement = latched;
        try {
          await run;
        } catch (error) {
          if (!(error instanceof Error && error.message === "Factory charge exceeded its guaranteed maximum")) {
            if (settlement === latched) settlement = undefined;
          }
          throw error;
        }
      },
    };
  };
}
