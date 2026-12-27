import { FactoryDailyLimitReached } from "@pwragent/shared/factory-workflow";
import {
  decisionResponseModelMatchesAuthority,
  readyDecisionProviders,
  resolveDecisionModelSettings,
} from "@pwragent/shared/decision-models";
import { selectFactoryDecisionRoute } from "@pwragent/shared/factory-landing-risk";
import { readDecisionProvidersReadiness, type DecisionSettingsReader } from "./openai-decisions/decision-provider-targets";
import type { OpenAIDecisionsService } from "./openai-decisions/openai-decisions-service";
import type { FactoryRecoveryOwnerPorts, RecoveryClassifier } from "./factory-launch-recovery";

export function createRecoveryClassifier(
  decisions: Pick<OpenAIDecisionsService, "invoke">,
  settings: DecisionSettingsReader,
  reserveSpend: FactoryRecoveryOwnerPorts["reserveSpend"],
): RecoveryClassifier {
  return async ({ event, automation, claimId, authorize, reserved, definition, input, signal }) => {
    const ready = readyDecisionProviders(await readDecisionProvidersReadiness(settings));
    const route = selectFactoryDecisionRoute({
      ...automation, openaiReady: ready.includes("openai"),
      jevModel: ready.includes("jev") ? resolveDecisionModelSettings(settings.resolveDecisionModelSettings()).jevModel : undefined,
    });
    if ("hold" in route) throw new Error(route.hold);
    const { backend, threadId, projectKey, threadRef } = event;
    const { model, provider, maxUsd } = route;
    const expectedApiKeyId = provider === "openai"
      ? settings.resolveOpenAIDecisionsSettings().apiKeyId : settings.resolveDecisionModelSettings().jev?.apiKeyId;
    if (!expectedApiKeyId) throw new Error("Confirm the decision account in Settings.");
    if (Buffer.byteLength(JSON.stringify({ definition, input })) > 256 * 1024) throw new Error("Decision evidence too large.");
    let preparing = false;
    let dispatched = false;
    let settle: ((actualUsd: number) => Promise<void>) | undefined;
    let settled = false;
    let refused: FactoryDailyLimitReached | undefined;
    const result = await decisions.invoke({ backend, threadId }, {
      definition: { ...definition, provider }, input, detail: "compact",
    }, signal ?? AbortSignal.timeout(60_000), undefined, {
      provider, model, expectedApiKeyId,
      prepareDispatch: async () => {
        if (preparing) throw new Error("Duplicate recovery classification.");
        preparing = true;
        await authorize();
        try {
          settle = await reserveSpend({ kind: "decision", projectKey, threadRef, claimId, maxUsd, planDigest: automation.planDigest });
        } catch (error) {
          if (error instanceof FactoryDailyLimitReached) refused = error;
          throw error;
        }
        reserved(model, maxUsd);
        await authorize();
        return () => {
          if (dispatched) throw new Error("Duplicate recovery classification.");
          dispatched = true;
        };
      },
    }).catch((error: unknown) => {
      // The decision service may report its own error for a call that never left.
      throw refused ?? error;
    });
    const usage = result.usage as { priceStatus?: unknown; estimatedCostUsd?: unknown } | undefined;
    const cost = usage?.estimatedCostUsd;
    const estimatedUsd = usage?.priceStatus === "estimated"
      && typeof cost === "number"
      && Number.isFinite(cost)
      && cost >= 0
      ? cost
      : undefined;
    const modelConfirmed = result.provider === provider
      && decisionResponseModelMatchesAuthority(provider, model, result.model);
    if (!dispatched || !modelConfirmed) {
      // Persist an overrun even when the response fails confirmation, but never
      // release a reservation downward for an unconfirmed provider or model.
      if (settle && !settled && estimatedUsd !== undefined && estimatedUsd > maxUsd) {
        settled = true;
        await settle(estimatedUsd).catch(() => undefined);
      }
      throw new Error("Decision plan changed.");
    }
    // Settle eligible priced receipts exactly once; unpriced responses keep
    // the full reservation ceiling.
    if (settle && !settled && estimatedUsd !== undefined) {
      settled = true;
      await settle(estimatedUsd);
    }
    return { answers: result.answers, estimatedUsd };
  };
}
