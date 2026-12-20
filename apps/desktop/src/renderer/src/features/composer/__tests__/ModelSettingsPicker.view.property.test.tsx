import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ModelSettingsPicker, type ModelSettingsSearchEntry } from "../ModelSettingsPicker";

afterEach(cleanup);

/**
 * The model panel's views, run against a small model of the rules:
 *
 * - Opening shows Recent when the host asks for it, else the editor, with
 *   an empty search field.
 * - Typing shows search results and marks no tab; the Recent tab or a
 *   provider row clears the search and shows that tab.
 * - A search pick, the chosen model's included, shows its provider's
 *   editor and clears the search.
 * - A Recent row makes its setting Current and stays on Recent; Current
 *   always names the host's setting with its effort.
 */
type Provider = "codex" | "claude";
type Setting = { provider: Provider; model: string; effort: string };
const LABELS: Record<Provider, string> = { codex: "OpenAI", claude: "Claude" };
const MODELS: Record<Provider, { id: string; label: string }[]> = {
  codex: [{ id: "sol", label: "GPT-6.1-Sol" }, { id: "terra", label: "GPT-6.1-Terra" }],
  claude: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5.5" }],
};
const EFFORTS = ["low", "medium", "high"];
const ENTRIES: ModelSettingsSearchEntry[] = (["codex", "claude"] as const).flatMap((provider) =>
  MODELS[provider].map((model) => ({
    key: `${provider}-${model.id}`, provider: LABELS[provider], providerValue: provider, model: model.label, modelValue: model.id,
  })));
const RECENTS: Setting[] = [
  { provider: "codex", model: "sol", effort: "high" },
  { provider: "claude", model: "sonnet", effort: "medium" },
];
const modelLabel = (setting: Setting) => MODELS[setting.provider].find((model) => model.id === setting.model)!.label;
const same = (a: Setting, b: Setting) => a.provider === b.provider && a.model === b.model && a.effort === b.effort;

type Model = { open: boolean; view: "recent" | "editor"; query: string; setting: Setting; startOpen: boolean };
type Real = Record<string, never>;

function Host(props: { startOpen: boolean }) {
  const [setting, setSetting] = useState<Setting>({ provider: "claude", model: "opus", effort: "low" });
  return (
    <ModelSettingsPicker
      provider={{
        label: LABELS[setting.provider],
        showInPill: true,
        choices: {
          options: [{ value: "codex", label: "OpenAI" }, { value: "claude", label: "Claude" }],
          value: setting.provider,
          onChange: (value) => setSetting((current) => ({ ...current, provider: value as Provider, model: MODELS[value as Provider][0]!.id })),
        },
      }}
      model={{
        value: setting.model, label: modelLabel(setting), kind: setting.provider, models: MODELS[setting.provider],
        onChange: (model) => setSetting((current) => ({ ...current, model })),
      }}
      effort={{ stops: EFFORTS, value: setting.effort, onChange: (effort) => setSetting((current) => ({ ...current, effort })) }}
      recents={{
        startOpen: props.startOpen,
        label: "Recent settings",
        sections: [{
          rows: RECENTS.map((recent, index) => ({
            key: `r${index}`, provider: LABELS[recent.provider], model: modelLabel(recent), effort: recent.effort,
            effortStops: EFFORTS, selected: same(recent, setting), onPick: () => setSetting(recent),
          })),
        }],
      }}
      search={{
        entries: () => ENTRIES,
        onPick: (entry) => setSetting((current) => ({
          provider: entry.providerValue as Provider, model: entry.modelValue, effort: current.effort,
        })),
      }}
    />
  );
}

const panel = () => screen.queryByRole("dialog", { name: "Model settings" });
const searching = (model: Model) => model.query.trim() !== "";
const matches = (query: string) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return ENTRIES.filter((entry) => words.every((word) => `${entry.provider} ${entry.model}`.toLowerCase().includes(word)));
};

function check(model: Model): void {
  const pill = screen.getByRole("button", { name: /^Model settings/ });
  expect(pill.getAttribute("aria-label")).toContain(`${modelLabel(model.setting)}, ${model.setting.effort}`);
  const dialog = panel();
  expect(Boolean(dialog)).toBe(model.open);
  if (!dialog) return;
  expect(within(dialog).getByRole("textbox", { name: "Search models" })).toHaveProperty("value", model.query);
  const onRecent = model.view === "recent" && !searching(model);
  const onEditor = model.view === "editor" && !searching(model);
  expect(within(dialog).getByRole("button", { name: "Recent" }).getAttribute("aria-pressed")).toBe(String(onRecent));
  const current = within(dialog).queryByRole("region", { name: "Current" });
  expect(Boolean(current)).toBe(onRecent);
  if (current) {
    expect(current.textContent).toContain(`${LABELS[model.setting.provider]} · ${modelLabel(model.setting)}`);
    expect(within(current).getByRole("slider", { name: "Effort" }).getAttribute("aria-valuetext")).toBe(model.setting.effort);
  }
  const editor = within(dialog).queryByRole("listbox", { name: "Model" });
  expect(Boolean(editor)).toBe(onEditor);
  if (editor) {
    expect(within(editor).getByRole("option", { selected: true }).getAttribute("aria-label") ?? within(editor).getByRole("option", { selected: true }).textContent)
      .toContain(modelLabel(model.setting));
  }
  if (searching(model)) {
    const found = matches(model.query);
    const results = within(dialog).queryByRole("listbox", { name: "Search results" });
    if (found.length === 0 && !results) expect(within(dialog).getByRole("status").textContent).toBe("No models match");
    else expect(results).not.toBeNull();
  }
}

class TogglePill implements fc.Command<Model, Real> {
  check = () => true;
  run(model: Model): void {
    act(() => { fireEvent.click(screen.getByRole("button", { name: /^Model settings/ })); });
    if (model.open) model.open = false;
    else Object.assign(model, { open: true, view: model.startOpen ? "recent" : "editor", query: "" });
    check(model);
  }
  toString = () => "TogglePill";
}

class ShowRecent implements fc.Command<Model, Real> {
  check = (model: Readonly<Model>) => model.open;
  run(model: Model): void {
    fireEvent.click(within(panel()!).getByRole("button", { name: "Recent" }));
    Object.assign(model, { view: "recent", query: "" });
    check(model);
  }
  toString = () => "ShowRecent";
}

class ClickProvider implements fc.Command<Model, Real> {
  constructor(readonly provider: Provider) {}
  check = (model: Readonly<Model>) => model.open;
  run(model: Model): void {
    const rail = within(panel()!).getByRole("listbox", { name: "Provider" });
    fireEvent.click(within(rail).getByRole("option", { name: LABELS[this.provider] }));
    if (this.provider !== model.setting.provider) {
      model.setting = { ...model.setting, provider: this.provider, model: MODELS[this.provider][0]!.id };
    }
    Object.assign(model, { view: "editor", query: "" });
    check(model);
  }
  toString = () => `ClickProvider(${this.provider})`;
}

class Type implements fc.Command<Model, Real> {
  constructor(readonly text: string) {}
  check = (model: Readonly<Model>) => model.open;
  run(model: Model): void {
    fireEvent.change(within(panel()!).getByRole("textbox", { name: "Search models" }), { target: { value: this.text } });
    model.query = this.text;
    check(model);
  }
  toString = () => `Type(${JSON.stringify(this.text)})`;
}

class PickSearch implements fc.Command<Model, Real> {
  constructor(readonly index: number) {}
  check = (model: Readonly<Model>) => model.open && searching(model) && matches(model.query).length > 0;
  run(model: Model): void {
    const found = matches(model.query);
    const entry = found[this.index % found.length]!;
    const results = within(panel()!).getByRole("listbox", { name: "Search results" });
    fireEvent.click(within(results).getByRole("option", { name: `${entry.provider}, ${entry.model}` }));
    model.setting = { ...model.setting, provider: entry.providerValue as Provider, model: entry.modelValue };
    Object.assign(model, { view: "editor", query: "" });
    check(model);
  }
  toString = () => `PickSearch(${this.index})`;
}

class PickRecent implements fc.Command<Model, Real> {
  constructor(readonly index: number) {}
  check = (model: Readonly<Model>) => model.open && model.view === "recent" && !searching(model);
  run(model: Model): void {
    const recent = RECENTS[this.index % RECENTS.length]!;
    const rows = within(panel()!).getByRole("listbox", { name: "Recent settings" });
    fireEvent.click(within(rows).getByRole("option", { name: `${LABELS[recent.provider]}, ${modelLabel(recent)}, ${recent.effort} effort` }));
    model.setting = recent;
    check(model);
  }
  toString = () => `PickRecent(${this.index})`;
}

class StepEffort implements fc.Command<Model, Real> {
  constructor(readonly up: boolean) {}
  check = (model: Readonly<Model>) => model.open && !searching(model);
  run(model: Model): void {
    fireEvent.keyDown(within(panel()!).getByRole("slider", { name: "Effort" }), { key: this.up ? "ArrowRight" : "ArrowLeft" });
    const at = EFFORTS.indexOf(model.setting.effort);
    model.setting = { ...model.setting, effort: EFFORTS[Math.max(0, Math.min(EFFORTS.length - 1, at + (this.up ? 1 : -1)))]! };
    check(model);
  }
  toString = () => `StepEffort(${this.up ? "up" : "down"})`;
}

const commands = [
  fc.constant(new TogglePill()),
  fc.constant(new ShowRecent()),
  fc.constantFrom<Provider>("codex", "claude").map((provider) => new ClickProvider(provider)),
  fc.constantFrom("sol", "opus", "claude", "openai gpt", "5.5", "zzz", " ", "SON", "gpt terra").map((text) => new Type(text)),
  fc.nat(3).map((index) => new PickSearch(index)),
  fc.nat(1).map((index) => new PickRecent(index)),
  fc.boolean().map((up) => new StepEffort(up)),
];

function runModel(startOpen: boolean, sequence: Iterable<fc.Command<Model, Real>>): void {
  render(<Host startOpen={startOpen} />);
  const model: Model = { open: false, view: "editor", query: "", setting: { provider: "claude", model: "opus", effort: "low" }, startOpen };
  try {
    fc.modelRun(() => ({ model, real: {} }), sequence);
  } finally {
    cleanup();
  }
}

describe("model panel views", () => {
  it("follow the model for any sequence of opens, tabs, searches and picks", () => {
    fc.assert(fc.property(fc.boolean(), fc.commands(commands, { size: "max", maxCommands: 30 }), (startOpen, sequence) => {
      runModel(startOpen, sequence);
    }), { numRuns: 5 });
  });

  it("opens the chosen model's editor when search finds the model already chosen", () => {
    runModel(true, [new TogglePill(), new Type("opus"), new PickSearch(0)]);
  });
});
