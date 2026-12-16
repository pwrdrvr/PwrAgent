import { eligibleEmbeddingKey, resolveEmbeddingSettings } from "../embeddings/embedding-config";
import {
  API_KEY_FEATURE_META,
  evaluateApiKeyEligibility,
  type ApiKeyFeatureBinding,
  type ApiKeyFeatureId,
  type ApiKeyRecord,
  type LegacyApiKeySlotStatus,
} from "@pwragent/shared/api-keys";
import { DECISION_LOCAL_DEFAULT_ENDPOINT } from "@pwragent/shared/decision-models";
import { MATHOS_PLATFORM_DEFAULT_ORIGIN } from "@pwragent/shared/research-harness";
import type { DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import type { DesktopSettingsConfig } from "./desktop-config";

/**
 * Index every feature (and Codex custom provider) binding by `keyId` in a
 * single O(P) pass so projection reads stay O(K + P) instead of O(K * P).
 */
export function indexApiKeyBindings(
  config: DesktopSettingsConfig,
): Map<string, ApiKeyFeatureBinding[]> {
  const byKeyId = new Map<string, ApiKeyFeatureBinding[]>();
  const add = (keyId: string | undefined, binding: ApiKeyFeatureBinding): void => {
    if (!keyId) return;
    const list = byKeyId.get(keyId);
    if (list) list.push(binding);
    else byKeyId.set(keyId, [binding]);
  };
  add(config.models?.audioTranscriptionApiKeyId, {
    feature: "audio_transcription",
    label: API_KEY_FEATURE_META.audio_transcription.label,
  });
  add(config.models?.openaiDecisions?.apiKeyId, {
    feature: "openai_decisions",
    label: API_KEY_FEATURE_META.openai_decisions.label,
  });
  add(config.models?.embeddings?.apiKeyId, {
    feature: "embeddings",
    label: API_KEY_FEATURE_META.embeddings.label,
  });
  add(config.models?.decisionModels?.jev?.apiKeyId, {
    feature: "decision_jev",
    label: API_KEY_FEATURE_META.decision_jev.label,
  });
  add(config.models?.decisionModels?.local?.apiKeyId, {
    feature: "decision_local",
    label: API_KEY_FEATURE_META.decision_local.label,
  });
  for (const provider of config.models?.codex?.providers ?? []) {
    add(provider.apiKeyId, {
      feature: "codex_model_provider",
      targetId: provider.id,
      label: `Codex · ${provider.name}`,
    });
  }
  add(config.research?.mathos?.apiKeyId, {
    feature: "research_mathos",
    label: API_KEY_FEATURE_META.research_mathos.label,
  });
  add(config.research?.harness?.apiKeyId, {
    feature: "research_harness_model",
    label: API_KEY_FEATURE_META.research_harness_model.label,
  });
  for (const proxy of config.federation?.outpostModelProxies ?? []) {
    add(proxy.apiKeyId, {
      feature: "outpost_model_proxy",
      targetId: proxy.id,
      label: `Outpost proxy · ${proxy.name}`,
    });
  }
  return byKeyId;
}

/** Enumerate every feature (and Codex custom provider) currently bound to `keyId`. */
export function collectApiKeyBindings(
  config: DesktopSettingsConfig,
  keyId: string,
): ApiKeyFeatureBinding[] {
  return indexApiKeyBindings(config).get(keyId) ?? [];
}

export type FeatureBindTarget = {
  feature: ApiKeyFeatureId;
  targetId?: string;
  force?: boolean;
};

/**
 * Build config patch edits that bind `key` to requested targets.
 * Without `force: true`, only features that have neither a named key binding
 * nor a legacy secret are auto-bound (non-destructive auto-binding).
 */
export function buildBindFeaturesPatch(
  config: DesktopSettingsConfig,
  key: ApiKeyRecord,
  targets: readonly FeatureBindTarget[],
  legacySlots: LegacyApiKeySlotStatus,
): { patch: DesktopSettingsConfigPatch; touchedCodexProviders: boolean } {
  const patch: DesktopSettingsConfigPatch = {};
  let touchedCodexProviders = false;
  let decisionModels = config.models?.decisionModels ? structuredClone(config.models.decisionModels) : undefined;
  let decisionDirty = false;
  let openaiDecisions = config.models?.openaiDecisions ? { ...config.models.openaiDecisions } : undefined;
  let openaiDecisionsDirty = false;
  const codexProviders = config.models?.codex?.providers ? structuredClone(config.models.codex.providers) : undefined;
  let codexDirty = false;
  const outpostProxies = config.federation?.outpostModelProxies
    ? structuredClone(config.federation.outpostModelProxies)
    : undefined;
  let outpostProxiesDirty = false;

  for (const target of targets) {
    const force = target.force === true;
    switch (target.feature) {
      case "audio_transcription": {
        if (!evaluateApiKeyEligibility(key, "audio_transcription").eligible) break;
        const alreadyBound = Boolean(config.models?.audioTranscriptionApiKeyId) || legacySlots.audioTranscription;
        if (!force && alreadyBound) break;
        patch.models = { ...(patch.models ?? {}), audioTranscriptionApiKeyId: key.id };
        break;
      }
      case "openai_decisions": {
        if (!evaluateApiKeyEligibility(key, "openai_decisions").eligible) break;
        const alreadyBound = Boolean(config.models?.openaiDecisions?.apiKeyId) || legacySlots.openaiDecisions;
        if (!force && alreadyBound) break;
        openaiDecisions = { ...(openaiDecisions ?? {}), apiKeyId: key.id };
        openaiDecisionsDirty = true;
        break;
      }
      case "embeddings": {
        const embeddings = resolveEmbeddingSettings(config.models?.embeddings);
        if (!embeddings || (!force && embeddings.apiKeyId)) break;
        const candidate = { ...embeddings, apiKeyId: key.id };
        if (!eligibleEmbeddingKey(candidate, [key])) break;
        patch.models = { ...(patch.models ?? {}), embeddings: candidate };
        break;
      }
      case "decision_jev": {
        if (!evaluateApiKeyEligibility(key, "decision_jev").eligible) break;
        const alreadyBound = Boolean(config.models?.decisionModels?.jev?.apiKeyId) || legacySlots.decisionJev;
        if (!force && alreadyBound) break;
        decisionModels = {
          ...(decisionModels ?? {}),
          jev: { ...(decisionModels?.jev ?? {}), apiKeyId: key.id },
        };
        decisionDirty = true;
        break;
      }
      case "decision_local": {
        const endpoint = config.models?.decisionModels?.local?.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT;
        if (!evaluateApiKeyEligibility(key, "decision_local", endpoint).eligible) break;
        const alreadyBound = Boolean(config.models?.decisionModels?.local?.apiKeyId) || legacySlots.decisionLocal;
        if (!force && alreadyBound) break;
        decisionModels = {
          ...(decisionModels ?? {}),
          local: { ...(decisionModels?.local ?? {}), apiKeyId: key.id },
        };
        decisionDirty = true;
        break;
      }
      case "codex_model_provider": {
        if (!target.targetId || !codexProviders) break;
        const index = codexProviders.findIndex((entry) => entry.id === target.targetId);
        if (index === -1) break;
        const provider = codexProviders[index]!;
        if (!evaluateApiKeyEligibility(key, "codex_model_provider", provider.baseUrl).eligible) break;
        const alreadyBound = Boolean(provider.apiKeyId)
          || legacySlots.codexModelProviderIds.includes(provider.id);
        if (!force && alreadyBound) break;
        codexProviders[index] = { ...provider, apiKeyId: key.id };
        codexDirty = true;
        touchedCodexProviders = true;
        break;
      }
      case "research_mathos": {
        const origin = config.research?.mathos?.origin ?? MATHOS_PLATFORM_DEFAULT_ORIGIN;
        if (!evaluateApiKeyEligibility(key, "research_mathos", origin).eligible) break;
        const alreadyBound = Boolean(config.research?.mathos?.apiKeyId) || legacySlots.researchMathos;
        if (!force && alreadyBound) break;
        patch.research = {
          ...(patch.research ?? {}),
          mathos: { ...(patch.research?.mathos ?? {}), apiKeyId: key.id },
        };
        break;
      }
      case "research_harness_model": {
        const harness = config.research?.harness;
        if (!harness?.command) break;
        if (!evaluateApiKeyEligibility(key, "research_harness_model", harness.endpoint).eligible) break;
        const alreadyBound = Boolean(harness.apiKeyId);
        if (!force && alreadyBound) break;
        patch.research = {
          ...(patch.research ?? {}),
          harness: { ...harness, apiKeyId: key.id },
        };
        break;
      }
      case "outpost_model_proxy": {
        if (!target.targetId || !outpostProxies) break;
        const index = outpostProxies.findIndex((entry) => entry.id === target.targetId);
        if (index === -1) break;
        const proxy = outpostProxies[index]!;
        if (proxy.codexProviderId || !evaluateApiKeyEligibility(key, "outpost_model_proxy", proxy.upstreamUrl).eligible) break;
        const alreadyBound = Boolean(proxy.apiKeyId);
        if (!force && alreadyBound) break;
        outpostProxies[index] = { ...proxy, apiKeyId: key.id };
        outpostProxiesDirty = true;
        break;
      }
    }
  }

  if (decisionDirty && decisionModels) {
    patch.models = { ...(patch.models ?? {}), decisionModels };
  }
  if (openaiDecisionsDirty && openaiDecisions) {
    patch.models = { ...(patch.models ?? {}), openaiDecisions };
  }
  if (codexDirty && codexProviders) {
    patch.models = {
      ...(patch.models ?? {}),
      codex: { ...(patch.models?.codex ?? {}), providers: codexProviders },
    };
  }
  if (outpostProxiesDirty && outpostProxies) {
    patch.federation = {
      ...(patch.federation ?? {}),
      outpostModelProxies: outpostProxies,
    };
  }
  return { patch, touchedCodexProviders };
}

/**
 * Build config patch edits that clear every binding to `keyId` that is no
 * longer valid — either all bindings (when `updatedKey` is undefined, i.e.
 * deleting the key) or any binding that fails eligibility after an edit.
 */
export function buildClearInvalidBindingsPatch(
  config: DesktopSettingsConfig,
  keyId: string,
  updatedKey?: ApiKeyRecord,
): { patch: DesktopSettingsConfigPatch; touchedCodexProviders: boolean } {
  const shouldClear = (feature: ApiKeyFeatureId, endpointUrl?: string): boolean => {
    if (!updatedKey) return true;
    return !evaluateApiKeyEligibility(updatedKey, feature, endpointUrl).eligible;
  };

  const patch: DesktopSettingsConfigPatch = {};
  let touchedCodexProviders = false;

  if (
    config.models?.audioTranscriptionApiKeyId === keyId
    && shouldClear("audio_transcription")
  ) {
    patch.models = { ...(patch.models ?? {}), audioTranscriptionApiKeyId: null };
  }

  if (
    config.models?.openaiDecisions?.apiKeyId === keyId
    && shouldClear("openai_decisions")
  ) {
    const { apiKeyId: _dropped, ...rest } = config.models.openaiDecisions;
    patch.models = { ...(patch.models ?? {}), openaiDecisions: rest };
  }

  const embeddings = resolveEmbeddingSettings(config.models?.embeddings);
  if (embeddings?.apiKeyId === keyId && (!updatedKey || !eligibleEmbeddingKey(embeddings, [updatedKey]))) {
    patch.models = { ...(patch.models ?? {}), embeddings: { ...embeddings, apiKeyId: undefined } };
  }

  const decision = config.models?.decisionModels;
  if (decision) {
    const clearJev = decision.jev?.apiKeyId === keyId && shouldClear("decision_jev");
    const localEndpoint = decision.local?.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT;
    const clearLocal = decision.local?.apiKeyId === keyId
      && shouldClear("decision_local", localEndpoint);
    if (clearJev || clearLocal) {
      const nextDecision = structuredClone(decision);
      if (clearJev && nextDecision.jev) delete nextDecision.jev.apiKeyId;
      if (clearLocal && nextDecision.local) delete nextDecision.local.apiKeyId;
      patch.models = { ...(patch.models ?? {}), decisionModels: nextDecision };
    }
  }

  const providers = config.models?.codex?.providers;
  if (providers?.some((p) => p.apiKeyId === keyId && shouldClear("codex_model_provider", p.baseUrl))) {
    const nextProviders = providers.map((provider) => {
      if (provider.apiKeyId === keyId && shouldClear("codex_model_provider", provider.baseUrl)) {
        const { apiKeyId: _dropped, ...rest } = provider;
        return rest;
      }
      return provider;
    });
    patch.models = {
      ...(patch.models ?? {}),
      codex: { ...(patch.models?.codex ?? {}), providers: nextProviders },
    };
    touchedCodexProviders = true;
  }

  const mathosOrigin = config.research?.mathos?.origin ?? MATHOS_PLATFORM_DEFAULT_ORIGIN;
  if (
    config.research?.mathos?.apiKeyId === keyId
    && shouldClear("research_mathos", mathosOrigin)
  ) {
    patch.research = {
      ...(patch.research ?? {}),
      mathos: { ...(patch.research?.mathos ?? {}), apiKeyId: null },
    };
  }

  const harness = config.research?.harness;
  if (
    harness?.apiKeyId === keyId
    && shouldClear("research_harness_model", harness.endpoint)
  ) {
    const { apiKeyId: _dropped, ...rest } = harness;
    patch.research = {
      ...(patch.research ?? {}),
      harness: rest,
    };
  }

  const outpostProxies = config.federation?.outpostModelProxies;
  if (outpostProxies?.some((p) => p.apiKeyId === keyId && shouldClear("outpost_model_proxy", p.upstreamUrl))) {
    const nextProxies = outpostProxies.map((proxy) => {
      if (proxy.apiKeyId === keyId && shouldClear("outpost_model_proxy", proxy.upstreamUrl)) {
        const { apiKeyId: _dropped, ...rest } = proxy;
        return rest;
      }
      return proxy;
    });
    patch.federation = {
      ...(patch.federation ?? {}),
      outpostModelProxies: nextProxies,
    };
  }

  return { patch, touchedCodexProviders };
}
