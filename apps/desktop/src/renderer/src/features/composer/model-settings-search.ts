import type { ProviderPickerEntry } from "@pwragent/shared/provider-picker";
import type { ModelSettingsSearchEntry } from "./ModelSettingsPicker";

/**
 * Every model the model panel's search can find: each provider the rail
 * offers, in the rail's order, with the models that provider's entry lists.
 * A provider that cannot run now stays in the rail, dimmed, but offers
 * nothing to find, and neither does one the rail leaves out.
 */
export function modelSettingsSearchEntries(
  entries: readonly ProviderPickerEntry[],
  options: readonly { value: string; label: string; unavailable?: boolean }[],
): ModelSettingsSearchEntry[] {
  const byValue = new Map(entries.map((entry) => [entry.value, entry]));
  const found: ModelSettingsSearchEntry[] = [];
  for (const option of options) {
    const entry = byValue.get(option.value);
    if (!entry || option.unavailable) continue;
    const seen = new Set<string>();
    for (const model of entry.models) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      found.push({
        key: JSON.stringify([option.value, model.id]),
        provider: option.label,
        providerValue: option.value,
        model: model.label ?? model.id,
        modelValue: model.id,
      });
    }
  }
  return found;
}
