import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import { formatUnavailableModelMessage } from "@pwragent/shared/unavailable-model";
import { findOfferedModelOption } from "@pwragent/shared/model-context-variant";

type RequestedModelSettings = {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
};

/** Validate new requests before defaults can silently discard an invalid choice. */
export function assertThreadModelSettingsAvailable(
  backend: AppServerBackendKind,
  options: BackendLaunchpadOptions | undefined,
  requested: RequestedModelSettings,
  resolvedModel?: string,
): void {
  if (requested.fastMode !== undefined && typeof requested.fastMode !== "boolean") {
    throw new Error("fastMode is not supported unless it is a boolean. Pass true or false, or omit fastMode.");
  }
  const models = options?.models ?? [];
  const model = findOfferedModelOption(models, requested.model ?? resolvedModel);
  if (requested.model !== undefined && !model) {
    throw new Error(formatUnavailableModelMessage({
      backend,
      model: requested.model,
      availableModels: models.map((candidate) => candidate.id),
    }));
  }
  if (requested.reasoningEffort !== undefined) {
    const efforts = model?.supportsReasoning
      ? model.reasoningEfforts ?? options?.reasoningEfforts ?? []
      : [];
    if (!efforts.includes(requested.reasoningEffort)) {
      throw new Error(`reasoningEffort="${requested.reasoningEffort}" is not supported for backend="${backend}", model="${model?.id ?? "default"}". Available reasoning efforts: ${efforts.join(", ") || "none; omit reasoningEffort"}.`);
    }
  }
  const supportsFast = backend === "codex" && model?.supportsFast === true;
  if (requested.fastMode === true && !supportsFast) {
    throw new Error(`fastMode=true is not supported for backend="${backend}", model="${model?.id ?? "default"}". Omit fastMode or choose a model that supports Fast.`);
  }
  if (requested.serviceTier !== undefined) {
    const tiers = backend === "codex"
      ? model?.serviceTiers ?? options?.serviceTiers ?? []
      : [];
    const tier = requested.serviceTier === "fast" ? "priority" : requested.serviceTier;
    if (!tiers.includes(tier) && !(tier === "priority" && supportsFast)) {
      throw new Error(`serviceTier="${requested.serviceTier}" is not supported for backend="${backend}", model="${model?.id ?? "default"}". Available service tiers: ${tiers.join(", ") || (supportsFast ? "priority" : "none; omit serviceTier")}.`);
    }
  }
}
