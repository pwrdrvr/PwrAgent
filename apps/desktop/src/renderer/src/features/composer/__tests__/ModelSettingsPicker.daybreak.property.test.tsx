import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import fc from "fast-check";
import type { CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ModelSettingsPicker } from "../ModelSettingsPicker";

afterEach(cleanup);

type Daybreak = "daybreakBlue" | "daybreakRed";
type CatalogModel = { id: string; label: string; cyber: CyberAccessProgram[] };
type Command =
  | { kind: "badge"; model: number; pick: Daybreak | "icon" }
  | { kind: "row"; model: number }
  | { kind: "toggle"; program: Daybreak };
type Scenario = {
  models: CatalogModel[];
  start: { model: number; program: CyberAccessProgram | undefined };
  commands: Command[];
};
type State = { value: string; program: CyberAccessProgram | undefined };

const LABELS = ["Alpha", "Beta", "Gamma", "Delta"];
const DAYBREAK: Daybreak[] = ["daybreakBlue", "daybreakRed"];
const LABEL: Record<Daybreak, string> = { daybreakBlue: "Daybreak Blue", daybreakRed: "Daybreak Red" };

const catalogModel = (index: number): fc.Arbitrary<CatalogModel> =>
  fc.subarray(["standard", ...DAYBREAK] as CyberAccessProgram[], { minLength: 1 })
    .map((cyber) => ({ id: `gpt-model-${index}`, label: LABELS[index]!, cyber }));

const scenario: fc.Arbitrary<Scenario> = fc.integer({ min: 1, max: 4 }).chain((count) => fc.record({
  models: fc.tuple(...Array.from({ length: count }, (_, index) => catalogModel(index))),
  start: fc.record({
    model: fc.integer({ min: 0, max: count - 1 }),
    program: fc.constantFrom<CyberAccessProgram | undefined>(undefined, "standard", ...DAYBREAK),
  }),
  commands: fc.array(fc.oneof(
    fc.record({
      kind: fc.constant("badge" as const),
      model: fc.integer({ min: 0, max: count - 1 }),
      pick: fc.constantFrom<Daybreak | "icon">("icon", ...DAYBREAK),
    }),
    fc.record({ kind: fc.constant("row" as const), model: fc.integer({ min: 0, max: count - 1 }) }),
    fc.record({ kind: fc.constant("toggle" as const), program: fc.constantFrom(...DAYBREAK) }),
  ), { minLength: 1, maxLength: 12, size: "max" }),
}));

const isDaybreak = (program: CyberAccessProgram | undefined): program is Daybreak =>
  program === "daybreakBlue" || program === "daybreakRed";

/**
 * The independent oracle. A badge name turns its own program on for its
 * model; the badge icon keeps the thread's Daybreak program when the model
 * runs it, else takes the model's first. A row click never turns Daybreak on:
 * it keeps the program, or drops to Standard when the new model cannot run
 * the thread's Daybreak program. The toggle flips its program on the
 * selected model when that model runs the result.
 * Returns undefined when the command has no target in the rendered picker.
 */
function expected(models: CatalogModel[], state: State, command: Command): State | undefined {
  const selected = models.find((model) => model.id === state.value)!;
  if (command.kind === "badge") {
    const target = models[command.model]!;
    const available = target.cyber.filter(isDaybreak);
    if (!available.length) return undefined;
    if (command.pick !== "icon" && !available.includes(command.pick)) return undefined;
    const program = command.pick !== "icon" ? command.pick
      : isDaybreak(state.program) && available.includes(state.program) ? state.program
      : available[0]!;
    return { value: target.id, program };
  }
  if (command.kind === "row") {
    const target = models[command.model]!;
    if (target.id === state.value) return state;
    const drops = isDaybreak(state.program) && !target.cyber.includes(state.program)
      && target.cyber.includes("standard");
    return { value: target.id, program: drops ? "standard" : state.program };
  }
  const offered = selected.cyber.includes(command.program);
  if (!offered) return undefined;
  const next = state.program === command.program ? "standard" : command.program;
  return selected.cyber.includes(next) ? { ...state, program: next } : state;
}

function Host({ scenario: { models, start }, onState }: { scenario: Scenario; onState: (state: State) => void }) {
  const [state, setState] = useState<State>({ value: models[start.model]!.id, program: start.program });
  onState(state);
  const label = models.find((model) => model.id === state.value)!.label;
  return (
    <ModelSettingsPicker model={{
      value: state.value,
      label,
      kind: "codex",
      models: models.map((model) => ({
        id: model.id, label: model.label, current: true, availableAccessPrograms: { daybreakAvailability: "available", cyber: model.cyber },
      })),
      onChange: (value) => setState((current) => ({ ...current, value })),
      // As the composer does: a model with a program sets both at once.
      cyber: {
        ...(state.program ? { program: state.program } : {}),
        onSelect: (program, model) => setState((current) => ({ value: model ?? current.value, program })),
      },
    }} />
  );
}

function openPanel(): HTMLElement {
  const open = screen.queryByRole("listbox", { name: "Model" });
  if (open) return open;
  fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
  return screen.getByRole("listbox", { name: "Model" });
}

function optionFor(label: string): HTMLElement {
  const list = openPanel();
  const option = within(list).getAllByRole("option").find((candidate) =>
    candidate.querySelector(".model-settings__option-label")?.textContent === label);
  if (!option) throw new Error(`No option for ${label}`);
  return option;
}

function run(input: Scenario) {
  let state: State | undefined;
  render(<Host scenario={input} onState={(next) => { state = next; }} />);
  try {
    for (const [step, command] of input.commands.entries()) {
      const before = state!;
      const next = expected(input.models, before, command);
      if (!next) continue;
      if (command.kind === "badge") {
        const option = optionFor(input.models[command.model]!.label);
        const selector = command.pick === "icon" ? "svg" : `[data-trailing-pick="${command.pick}"]`;
        const target = option.querySelector(`.model-settings__access-tag ${selector}`)
          ?? option.querySelector(selector);
        if (!target) throw new Error(`No ${command.pick} target on ${input.models[command.model]!.label}`);
        fireEvent.click(target);
      } else if (command.kind === "row") {
        const option = optionFor(input.models[command.model]!.label);
        fireEvent.click(option.querySelector(".model-settings__option-label")!);
      } else {
        openPanel();
        fireEvent.click(screen.getByRole("button", { name: LABEL[command.program] }));
      }
      expect({ step, command, state }).toEqual({ step, command, state: next });
      // The list marks the model the host now holds.
      const selected = within(openPanel()).getAllByRole("option", { selected: true })
        .map((option) => option.querySelector(".model-settings__option-label")?.textContent);
      expect({ step, selected }).toEqual({
        step, selected: [input.models.find((model) => model.id === next.value)!.label],
      });
    }
  } finally {
    cleanup();
  }
}

const blueThenRed: CatalogModel[] = [
  { id: "gpt-model-0", label: "Alpha", cyber: ["daybreakBlue"] },
  { id: "gpt-model-1", label: "Beta", cyber: ["daybreakRed"] },
];

describe("Daybreak badge picks", () => {
  // Shrunk against the picker before badges picked: the icon only changed
  // the model and left the thread on automatic.
  it("turns on the model's only program from the badge icon", () => {
    run({ models: blueThenRed, start: { model: 0, program: undefined }, commands: [
      { kind: "badge", model: 0, pick: "icon" },
    ] });
  });

  // Shrunk against the one-target badge: Red had no target of its own, and
  // the toggle then had to flip the program on the newly picked model.
  it("picks another model's program by name, then the toggle follows that model", () => {
    run({ models: blueThenRed, start: { model: 0, program: undefined }, commands: [
      { kind: "badge", model: 1, pick: "daybreakRed" },
      { kind: "toggle", program: "daybreakBlue" },
    ] });
  });

  it("agree with the oracle for any catalog and click sequence", () => {
    fc.assert(fc.property(scenario, (input) => run(input)), { numRuns: 5 });
  });
});
