import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  applyNavigationLaunchpadProviderSettingsPatch,
  navigationLaunchpadProviderKey,
  type NavigationLaunchpadDefaults,
} from "@pwragent/shared/contracts/navigation";
import { findModelOption } from "@pwragent/shared/model-context-variant";
import { buildProviderPickerEntries, parseProviderPickerValue } from "@pwragent/shared/provider-picker";
import { formatOwnerProviderLabel } from "../../lib/thread-provider-label";
import type { CompactComposerModelSettings } from "../composer/CompactComposer";
import { MODEL_DEFAULT_EFFORT, splitEffortChoices } from "../composer/model-settings-picker-model";
import { providerPickerDropdownOptions } from "../composer/provider-picker-options";

/** The providers that can start a thread on this machine. */
function startableProviders(backends: readonly BackendSummary[]): BackendSummary[] {
  return backends.filter((backend) => backend.available && backend.capabilities.createThread);
}

/** The catalog a provider entry offers: a Codex or OpenCode entry lists only its own provider's models. */
function entryModels(settings: NavigationLaunchpadDefaults, backends: readonly BackendSummary[]): readonly BackendModelOption[] {
  const summary = backends.find((backend) => backend.kind === settings.backend);
  if (settings.backend !== "codex" && settings.backend !== "acp:opencode") {
    return summary?.launchpadOptions?.models ?? [];
  }
  const key = navigationLaunchpadProviderKey(settings);
  const entry = buildProviderPickerEntries(startableProviders(backends)).find((candidate) => candidate.value === key);
  if (entry) return entry.models;
  if (settings.backend === "acp:opencode" && key !== "acp:opencode") return [];
  return summary?.launchpadOptions?.models ?? [];
}

function effortsFor(
  summary: BackendSummary | undefined,
  model: BackendModelOption | undefined,
): readonly string[] {
  if (model?.supportsReasoning === false) return [];
  return model?.reasoningEfforts ?? summary?.launchpadOptions?.reasoningEfforts ?? [];
}

/** The selected catalog entry, for the image gate and the pill's label. */
export function factoryBriefModelOption(
  settings: NavigationLaunchpadDefaults,
  backends: readonly BackendSummary[],
): BackendModelOption | undefined {
  const models = entryModels(settings, backends);
  return findModelOption(models, settings.model)
    ?? (settings.model ? undefined : models.find((option) => option.current));
}

/**
 * Whether the selected model can take the pasted screenshots. Only an
 * explicit negative signal gates images, as in every other composer.
 */
export function factoryBriefImagesSupported(
  settings: NavigationLaunchpadDefaults,
  backends: readonly BackendSummary[],
): boolean {
  const summary = backends.find((backend) => backend.kind === settings.backend);
  return factoryBriefModelOption(settings, backends)?.supportsImage !== false
    && summary?.acp?.runtime?.agentCapabilities?.prompt?.image !== false;
}

/**
 * Applies a provider, model or effort pick to the brief's start settings
 * through the launchpad's own patch rules, so a provider switch restores
 * that provider's remembered model, effort and access exactly as the
 * new-thread composer does. A Codex entry with no remembered model starts
 * on its catalog's current model, because its provider is named by the
 * model id.
 */
export function applyFactoryBriefSettingsPatch(
  settings: NavigationLaunchpadDefaults,
  patch: Partial<NavigationLaunchpadDefaults>,
  backends: readonly BackendSummary[],
): NavigationLaunchpadDefaults {
  const next = applyNavigationLaunchpadProviderSettingsPatch(settings, patch);
  if (next.backend !== "codex" || next.model || !("backend" in patch)) return next;
  const models = entryModels(next, backends);
  const fallback = models.find((option) => option.current) ?? models[0];
  return fallback
    ? applyNavigationLaunchpadProviderSettingsPatch(next, { model: fallback.id })
    : next;
}

/**
 * The model pill for a brief that has not started yet: provider, model and
 * effort, starting from the project's new-thread settings. `undefined`
 * until the catalog and settings are both read.
 */
export function factoryBriefModelSettings(params: {
  settings: NavigationLaunchpadDefaults | undefined;
  backends: readonly BackendSummary[] | undefined;
  disabled?: boolean;
  onPatch: (patch: Partial<NavigationLaunchpadDefaults>) => void;
}): CompactComposerModelSettings | undefined {
  const { settings, backends, disabled, onPatch } = params;
  if (!settings || !backends) return undefined;
  const providers = startableProviders(backends);
  const entries = buildProviderPickerEntries(providers);
  const providerChoices = providerPickerDropdownOptions(entries, [...backends]);
  const summary = backends.find((backend) => backend.kind === settings.backend);
  const models = entryModels(settings, backends);
  const selected = factoryBriefModelOption(settings, backends);
  const { stops, hasModelDefault } = splitEffortChoices(effortsFor(summary, selected));
  const providerValue = navigationLaunchpadProviderKey(settings);
  const modelLabel = selected?.label ?? settings.model ?? "Default model";
  const absent = Boolean(settings.model && models.length > 0 && !findModelOption(models, settings.model));
  return {
    ariaLabel: "Model for the planning thread",
    tooltip: "Provider, model and reasoning for the planning thread.",
    provider: {
      label: formatOwnerProviderLabel(settings.backend, settings.model, [...backends]),
      showInPill: true,
      ...(providers.length > 0 ? {
        choices: {
          options: providerChoices.options,
          unavailable: providerChoices.otherOptions,
          unavailableLabel: providerChoices.otherLabel,
          value: providerValue,
          onChange: (value: string) => {
            if (value === providerValue) return;
            const picked = parseProviderPickerValue(value);
            const pickedEntry = entries.find((candidate) => candidate.value === value);
            const rememberedOpenCodeModel = picked.backend === "acp:opencode"
              ? findModelOption(pickedEntry?.models ?? [], settings.providerSettings?.[value]?.model)?.id
              : undefined;
            const openCodeModel = picked.backend === "acp:opencode"
              ? rememberedOpenCodeModel
                ?? (pickedEntry?.models.find((candidate) => candidate.current) ?? pickedEntry?.models[0])?.id
              : undefined;
            onPatch({
              backend: picked.backend,
              codexModelProviderId: picked.codexModelProviderId,
              ...(openCodeModel ? { model: openCodeModel } : {}),
            });
          },
        },
      } : {}),
    },
    model: {
      value: settings.model ?? selected?.id ?? "",
      label: modelLabel,
      kind: settings.backend,
      models,
      ...(settings.backend === "codex" || settings.backend === "acp:opencode"
        ? { thread: { model: settings.model } }
        : {}),
      leadingOptions: absent && settings.model
        ? [{
            value: settings.model,
            label: settings.model,
            disabled: true,
            description: "This model is absent from this provider's catalog. Choose an available model.",
          }]
        : [],
      emptyOptions: [{ value: settings.model ?? "", label: modelLabel }],
      disabled: disabled || models.length === 0,
      onChange: (model: string) => {
        const next = findModelOption(models, model);
        const efforts = effortsFor(summary, next);
        const keep = settings.reasoningEffort && efforts.includes(settings.reasoningEffort);
        // As the new-thread composer does: a model that cannot go fast
        // drops Fast mode, and keeps a service tier only when it offers it.
        const supportsFast = settings.backend === "codex"
          && (next?.supportsFast ?? summary?.launchpadOptions?.supportsFastMode ?? false);
        const tier = settings.serviceTier ?? "";
        const keepTier = Boolean(next?.serviceTiers?.includes(tier))
          || (supportsFast && ["fast", "priority"].includes(tier));
        onPatch({
          model,
          reasoningEffort: keep
            ? settings.reasoningEffort
            : next?.defaultReasoningEffort && efforts.includes(next.defaultReasoningEffort)
              ? next.defaultReasoningEffort
              : undefined,
          ...(supportsFast ? {} : { fastMode: undefined }),
          serviceTier: keepTier ? settings.serviceTier : undefined,
        });
      },
    },
    ...(stops.length > 0 || hasModelDefault ? {
      effort: {
        stops,
        value: settings.reasoningEffort,
        ...(hasModelDefault ? { defaultOption: { value: MODEL_DEFAULT_EFFORT, label: "Default" } } : {}),
        disabled,
        onChange: (reasoningEffort: string) => onPatch({ reasoningEffort }),
      },
    } : {}),
    disabled,
  };
}
