import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  describeCodexModelProviderEntry,
  describeOpenCodeModelProviderEntry,
  formatOpenCodeProviderLabel,
  partitionProviderPickerEntries,
  type ProviderPickerEntry,
} from "@pwragent/shared/provider-picker";
import { formatBackendLabel } from "../../lib/backend-label";
import type { ComposerDropdownOption } from "./ComposerDropdown";
import type { ModelSettingsChoice } from "./ModelSettingsPicker";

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
