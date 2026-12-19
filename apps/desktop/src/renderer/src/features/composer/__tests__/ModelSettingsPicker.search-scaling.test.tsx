import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MODEL_SETTINGS_SEARCH_LIMIT, ModelSettingsPicker, type ModelSettingsSearchEntry } from "../ModelSettingsPicker";

afterEach(cleanup);

/**
 * The search's work per keystroke: one read of the host's catalog, one scan
 * of it, and at most MODEL_SETTINGS_SEARCH_LIMIT result rows, whatever the
 * catalog's size. Nothing is read while no query is typed.
 */
function measure(models: number, query: string) {
  let reads = 0;
  let scanned = 0;
  const catalog: ModelSettingsSearchEntry[] = Array.from({ length: models }, (_, index) => ({
    key: `m${index}`,
    provider: `Provider ${index % 7}`,
    providerValue: `p${index % 7}`,
    model: `Model ${index} alpha`,
    modelValue: `m${index}`,
  }));
  render(
    <ModelSettingsPicker
      provider={{
        label: "Provider 0",
        choices: { options: [{ value: "p0", label: "Provider 0" }], value: "p0", onChange: () => undefined },
      }}
      model={{ value: "m0", label: "Model 0", kind: "claude", models: [{ id: "m0", label: "Model 0" }], onChange: () => undefined }}
      search={{
        entries: () => {
          reads += 1;
          // Count each entry the filter will visit through the array.
          return new Proxy(catalog, {
            get(target, property, receiver) {
              if (typeof property === "string" && /^\d+$/.test(property)) scanned += 1;
              return Reflect.get(target, property, receiver);
            },
          });
        },
        onPick: () => undefined,
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
  const panel = screen.getByRole("dialog", { name: "Model settings" });
  const field = within(panel).getByRole("textbox", { name: "Search models" });
  const readsBeforeQuery = reads;
  let typed = "";
  for (const character of query) {
    typed += character;
    fireEvent.change(field, { target: { value: typed } });
  }
  const rows = within(panel).queryAllByRole("option").filter((row) => row.closest('[aria-label="Search results"]'));
  cleanup();
  return { readsBeforeQuery, reads, scanned, rows: rows.length };
}

describe("model search work", () => {
  // Before the placement fix every picker render ran twice: placing after
  // each commit set an equal placement, which React renders once more
  // before bailing out. Five keystrokes read the catalog ten times.
  it("reads the catalog once per keystroke, scans it once, and renders a bounded result", () => {
    const query = "alpha";
    const results = [100, 200, 400].map((models) => ({ models, ...measure(models, query) }));
    for (const result of results) {
      expect(result.readsBeforeQuery).toBe(0);
      expect(result.reads).toBeLessThanOrEqual(query.length);
      expect(result.scanned).toBeLessThanOrEqual(result.reads * result.models);
      expect(result.rows).toBe(MODEL_SETTINGS_SEARCH_LIMIT);
    }
  });
});
