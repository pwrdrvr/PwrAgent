import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatCodexProviderModelId } from "@pwragent/shared/codex-model-providers";
import type { BackendModelOption, CodexModelProviderCatalogState } from "@pwragent/shared/contracts/backend";
import {
  buildProviderPickerEntries,
  codexModelProviderPickerValue,
  type ProviderPickerBackend,
} from "@pwragent/shared/provider-picker";
import { modelSettingsSearchEntries } from "../model-settings-search";
import { providerPickerDropdownOptions, recentProviderState } from "../provider-picker-options";

/**
 * The provider rail. Every provider the owner offers keeps its place, in
 * the owner's order. A registered model provider that cannot run now (its
 * last catalog read failed, or it offers no model) is dimmed there, never
 * moved or dropped; a backend never is. Search finds only what can run.
 */
const PROVIDER_IDS = ["mathos", "refuseless", "flint", "acme"];
const UPSTREAM_IDS = ["gpt-oss-120b", "qwen3-coder", "deepseek-v4.1"];

const providerArbitrary = fc.record({
  id: fc.constantFrom(...PROVIDER_IDS),
  models: fc.uniqueArray(fc.constantFrom(...UPSTREAM_IDS), { maxLength: UPSTREAM_IDS.length }),
  status: fc.constantFrom<CodexModelProviderCatalogState["status"]>("ready", "unavailable", "off", "pending"),
  reportsState: fc.boolean(),
});
const ownerArbitrary = fc.record({
  codexModels: fc.uniqueArray(fc.constantFrom(...UPSTREAM_IDS), { maxLength: UPSTREAM_IDS.length }),
  openAiOff: fc.boolean(),
  providers: fc.uniqueArray(providerArbitrary, { selector: (entry) => entry.id, maxLength: PROVIDER_IDS.length }),
  others: fc.subarray(["claude", "acp:grok"] as const),
});
type Owner = typeof ownerArbitrary extends fc.Arbitrary<infer T> ? T : never;

/** A Recent setting: on a registered model provider, on OpenAI, or on another backend. */
const recentArbitrary = fc.oneof(
  fc.record({
    on: fc.constant("provider" as const),
    id: fc.constantFrom(...PROVIDER_IDS),
    model: fc.constantFrom(...UPSTREAM_IDS),
  }),
  fc.record({ on: fc.constant("openai" as const), model: fc.option(fc.constantFrom(...UPSTREAM_IDS), { nil: undefined }) }),
  fc.record({ on: fc.constantFrom("claude" as const, "acp:grok" as const) }),
);

function toBackends(owner: Owner): ProviderPickerBackend[] {
  const models: BackendModelOption[] = [
    ...owner.codexModels.map((id) => ({ id, label: id })),
    ...owner.providers.flatMap((provider) => provider.models.map((model) => ({
      id: formatCodexProviderModelId(provider.id, model), label: model, providerId: provider.id,
    }))),
  ];
  return [
    {
      kind: "codex",
      launchpadOptions: { models },
      ...(owner.openAiOff ? { codexOpenAiProviderEnabled: false as const } : {}),
      codexModelProviders: owner.providers.filter((provider) => provider.reportsState).map((provider) => ({
        id: provider.id,
        name: provider.id.toUpperCase(),
        status: provider.status,
        listedCount: provider.models.length,
        ...(provider.status === "unavailable" ? { error: "fetch failed" } : {}),
      })),
    },
    ...owner.others.map((kind) => ({ kind, launchpadOptions: { models: [{ id: `${kind}-model`, label: "M" }] } })),
  ];
}

/** The oracle, from the owner's own description rather than the partition. */
function cannotRun(owner: Owner, value: string): boolean {
  const provider = owner.providers.find((candidate) => value.endsWith(candidate.id) && value !== "codex");
  if (!provider) return false;
  return (provider.reportsState && provider.status === "unavailable") || provider.models.length === 0;
}

describe("the provider rail", () => {
  it("keeps every provider in the owner's order and dims exactly those that cannot run", () => {
    fc.assert(fc.property(ownerArbitrary, (owner) => {
      const entries = buildProviderPickerEntries(toBackends(owner));
      const { options } = providerPickerDropdownOptions(entries, undefined);
      expect(options.map((option) => option.value)).toEqual(entries.map((entry) => entry.value));
      for (const option of options) {
        expect(Boolean(option.unavailable), option.value).toBe(cannotRun(owner, option.value));
      }
    }), { numRuns: 100 });
  });

  it("finds only models of providers that can run, and every one of theirs", () => {
    fc.assert(fc.property(ownerArbitrary, (owner) => {
      const entries = buildProviderPickerEntries(toBackends(owner));
      const { options } = providerPickerDropdownOptions(entries, undefined);
      const found = modelSettingsSearchEntries(entries, options);
      const runnable = entries.filter((entry) => !cannotRun(owner, entry.value));
      expect(found.map((row) => [row.providerValue, row.modelValue])).toEqual(
        runnable.flatMap((entry) => entry.models.map((model) => [entry.value, model.id])));
    }), { numRuns: 100 });
  });

  it("dims a Recent setting exactly when its provider's rail row is dimmed, with that row's tooltip", () => {
    fc.assert(fc.property(ownerArbitrary, fc.array(recentArbitrary, { maxLength: 6 }), (owner, recents) => {
      const entries = buildProviderPickerEntries(toBackends(owner));
      const { options } = providerPickerDropdownOptions(entries, undefined);
      for (const recent of recents) {
        const state = recent.on === "provider"
          ? recentProviderState(options, "codex", formatCodexProviderModelId(recent.id, recent.model))
          : recent.on === "openai"
            ? recentProviderState(options, "codex", recent.model)
            : recentProviderState(options, recent.on, `${recent.on}-model`);
        // Only a registered model provider can be dimmed; OpenAI and other
        // backends never are.
        const row = recent.on === "provider"
          ? options.find((option) => option.value === codexModelProviderPickerValue(recent.id))
          : undefined;
        const dimmed = row !== undefined && cannotRun(owner, row.value);
        expect(Boolean(state.unavailable), JSON.stringify(recent)).toBe(dimmed);
        expect(Boolean(state.unavailable)).toBe(Boolean(row?.unavailable));
        expect(state.unavailableReason).toBe(
          dimmed ? [row.description, row.tooltip].filter(Boolean).join(". ") || undefined : undefined);
      }
    }), { numRuns: 100 });
  });
});
