import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  describeCodexModelProviderEntry,
  describeOpenCodeModelProviderEntry,
  formatOpenCodeProviderLabel,
  partitionProviderPickerEntries,
  providerPickerValue,
  type ProviderPickerEntry,
} from "@pwragent/shared/provider-picker";
import { formatBackendLabel } from "../../lib/backend-label";
import type { ComposerDropdownOption } from "./ComposerDropdown";
import type { ModelSettingsChoice } from "./ModelSettingsPicker";

/**
 * A provider rail row's tooltip: its details ("Runs on Codex · 9 models"),
 * then why it cannot run. It lives here, beside the rows it reads, so that
 * the Recent rows that borrow it do not load the picker component.
 */
export function providerRailTooltip(choice: Pick<ModelSettingsChoice, "description" | "tooltip">): string | undefined {
  return [choice.description, choice.tooltip].filter(Boolean).join(". ") || undefined;
}

function providerPickerOption(
  entry: ProviderPickerEntry,
  backends: BackendSummary[] | undefined,
): ComposerDropdownOption {
  if (entry.codexModelProviderId) {
    return {
      label: entry.label ?? entry.codexModelProviderId,
      value: entry.value,
      ...describeCodexModelProviderEntry(entry),
    };
  }
  if (entry.openCodeProviderId) {
    return {
      label: entry.label ?? formatOpenCodeProviderLabel(entry.openCodeProviderId),
      value: entry.value,
      ...describeOpenCodeModelProviderEntry(entry),
    };
  }
  return { label: formatBackendLabel(entry.backend, backends), value: entry.value };
}

/**
 * The provider rail's rows, in the owner's order. A model provider that
 * cannot be used now (its endpoint is down, or it offers no model) keeps its
 * place, dimmed, and its tooltip says why: a stopped local server does not
 * look deleted, and needs no section of its own.
 */
export function providerPickerDropdownOptions(
  entries: readonly ProviderPickerEntry[],
  backends: BackendSummary[] | undefined,
): { options: ModelSettingsChoice[] } {
  const unavailable = new Set(partitionProviderPickerEntries(entries).unavailable);
  return {
    options: entries.map((entry) => ({
      ...providerPickerOption(entry, backends),
      ...(unavailable.has(entry) ? { unavailable: true } : {}),
    })),
  };
}

/**
 * How a setting on the rail's provider `value` shows that provider: dimmed,
 * with the rail row's tooltip as the reason, exactly when that provider's
 * rail row is dimmed. Reads the rail's own rows so the two cannot disagree.
 */
export function providerChoiceState(
  options: readonly ModelSettingsChoice[],
  value: string,
): { unavailable?: true; unavailableReason?: string } {
  const option = options.find((candidate) => candidate.value === value);
  if (!option?.unavailable) return {};
  const reason = providerRailTooltip(option);
  return reason ? { unavailable: true, unavailableReason: reason } : { unavailable: true };
}

/** `providerChoiceState` for a Recent setting on `backend` and `model`. */
export function recentProviderState(
  options: readonly ModelSettingsChoice[],
  backend: AppServerBackendKind,
  model: string | undefined,
): { unavailable?: true; unavailableReason?: string } {
  return providerChoiceState(options, providerPickerValue(backend, model));
}
