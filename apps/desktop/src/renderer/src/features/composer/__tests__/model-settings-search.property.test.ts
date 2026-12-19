import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import type { ProviderPickerEntry } from "@pwragent/shared/provider-picker";
import {
  MODEL_SETTINGS_SEARCH_LIMIT,
  searchModelSettings,
  type ModelSettingsQuickSection,
  type ModelSettingsSearchEntry,
} from "../ModelSettingsPicker";
import { modelSettingsSearchEntries } from "../model-settings-search";

/**
 * The model panel's search. A row matches when every word of the query is
 * in its provider's name or its model's name, ignoring case. Models keep
 * catalog order and are capped; the quick rows keep their sections.
 */

// Short names from a small alphabet, so words and names often overlap.
const nameArbitrary = fc.stringMatching(/^[A-Za-z0-9. -]{0,10}$/);
const wordArbitrary = fc.stringMatching(/^[A-Za-z0-9.-]{1,4}$/);
const queryArbitrary = fc.oneof(
  fc.array(wordArbitrary, { maxLength: 3 }).map((words) => words.join(" ")),
  fc.array(fc.oneof(wordArbitrary, fc.constantFrom(" ", "  ", "\t")), { maxLength: 5 }).map((parts) => parts.join("")),
);
const entryArbitrary = fc.record({ provider: nameArbitrary, model: nameArbitrary });
const entriesArbitrary = fc.array(entryArbitrary, { maxLength: 90, size: "max" }).map((entries) =>
  entries.map((entry, index): ModelSettingsSearchEntry => ({
    ...entry, key: `e${index}`, providerValue: `p:${entry.provider}`, modelValue: `m${index}`,
  })));
const sectionsArbitrary = fc.array(fc.record({
  heading: fc.option(fc.record({ title: nameArbitrary }), { nil: undefined }),
  rows: fc.array(fc.record({ provider: fc.option(nameArbitrary, { nil: undefined }), model: nameArbitrary }), { maxLength: 5 }),
}), { maxLength: 3 }).map((sections) => sections.map((section, sectionIndex): ModelSettingsQuickSection => ({
  ...(section.heading ? { heading: section.heading } : {}),
  rows: section.rows.map((row, index) => ({
    key: `s${sectionIndex}-${index}`, ...(row.provider !== undefined ? { provider: row.provider } : {}),
    model: row.model, selected: false, onPick: () => undefined,
  })),
})));

/** The oracle: each word in either name, compared lowercased. */
function holdsEveryWord(query: string, names: (string | undefined)[]): boolean {
  const words = query.split(/[ \t]+/).filter((word) => word !== "");
  return words.length > 0 && words.every((word) =>
    names.some((name) => (name ?? "").toLowerCase().includes(word.toLowerCase())));
}

describe("searchModelSettings", () => {
  it("matches the oracle: every word in a name, catalog order, capped, sections kept", () => {
    fc.assert(fc.property(queryArbitrary, entriesArbitrary, sectionsArbitrary, (query, entries, sections) => {
      const result = searchModelSettings(query, entries, sections);
      const expected = entries.filter((entry) => holdsEveryWord(query, [entry.provider, entry.model]));
      expect(result.modelCount).toBe(expected.length);
      expect(result.models).toEqual(expected.slice(0, MODEL_SETTINGS_SEARCH_LIMIT));
      expect(result.sections.map((section) => section.rows.map((row) => row.key))).toEqual(sections
        .map((section) => section.rows.filter((row) => holdsEveryWord(query, [row.provider, row.model])).map((row) => row.key))
        .filter((keys) => keys.length > 0));
    }), { numRuns: 100 });
  });

  it("narrows as words are added, and ignores case and spacing", () => {
    fc.assert(fc.property(queryArbitrary, wordArbitrary, entriesArbitrary, (query, word, entries) => {
      const keys = (q: string) => searchModelSettings(q, entries, []).models.map((entry) => entry.key);
      const base = searchModelSettings(query, entries, []);
      const narrowed = searchModelSettings(`${query} ${word}`, entries, []);
      const baseAll = new Set(entries.filter((entry) => holdsEveryWord(query, [entry.provider, entry.model])).map((entry) => entry.key));
      // Adding a word never adds a match (for a query that already had one).
      if (base.modelCount > 0) {
        expect(narrowed.modelCount).toBeLessThanOrEqual(base.modelCount);
        for (const entry of narrowed.models) expect(baseAll.has(entry.key)).toBe(true);
      }
      expect(keys(query.toUpperCase())).toEqual(keys(query.toLowerCase()));
      expect(keys(`  ${query.split(" ").join("   ")} `)).toEqual(keys(query));
    }), { numRuns: 100 });
  });

  it("finds nothing for an empty or blank query", () => {
    const entries: ModelSettingsSearchEntry[] = [
      { key: "a", provider: "Claude", providerValue: "claude", model: "Opus 5.5", modelValue: "opus" },
    ];
    for (const query of ["", "   ", "\t"]) {
      expect(searchModelSettings(query, entries, [{ rows: [{ key: "r", model: "Opus", selected: false, onPick: () => undefined }] }]))
        .toEqual({ models: [], modelCount: 0, sections: [] });
    }
  });
});

describe("modelSettingsSearchEntries", () => {
  const modelArbitrary = fc.record({
    id: fc.constantFrom("a", "b", "c", "d"),
    label: fc.option(fc.constantFrom("Alpha", "Beta"), { nil: undefined }),
  });
  const providerArbitrary = fc.uniqueArray(fc.record({
    value: fc.constantFrom("codex", "claude", "codex-provider:x", "acp:grok", "acp:opencode"),
    label: nameArbitrary,
    models: fc.array(modelArbitrary, { maxLength: 6 }),
  }), { selector: (entry) => entry.value, maxLength: 5 });

  it("lists the rail's providers in its order, each model once, and nothing from providers the rail leaves out or dims", () => {
    fc.assert(fc.property(providerArbitrary, fc.func(fc.boolean()), fc.func(fc.boolean()), fc.boolean(), (providers, offered, dimmed, reverse) => {
      const entries = providers.map((provider): ProviderPickerEntry => ({
        value: provider.value, backend: "claude", models: provider.models as BackendModelOption[],
      }));
      const shown = providers.filter((provider) => offered(provider.value));
      const options = (reverse ? [...shown].reverse() : shown).map((provider) => ({
        value: provider.value, label: provider.label, ...(dimmed(provider.value) ? { unavailable: true } : {}),
      }));
      // A dimmed provider cannot run now: it stays in the rail, not in search.
      const expected = options.filter((option) => !option.unavailable).flatMap((option) => {
        const models = providers.find((provider) => provider.value === option.value)!.models;
        return models
          .filter((model, index) => models.findIndex((other) => other.id === model.id) === index)
          .map((model) => [option.value, option.label, model.label ?? model.id, model.id]);
      });
      expect(modelSettingsSearchEntries(entries, options)
        .map((entry) => [entry.providerValue, entry.provider, entry.model, entry.modelValue])).toEqual(expected);
    }), { numRuns: 100 });
  });
});
