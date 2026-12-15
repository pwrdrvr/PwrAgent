import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import fc from "fast-check";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ModelSettingsPicker } from "../ModelSettingsPicker";
import { MODEL_DEFAULT_EFFORT, splitEffortChoices } from "../model-settings-picker-model";
import { chooseEffort, effortStops, modelSettingsPill, openModelSettings } from "../../../test/model-settings";

afterEach(cleanup);

const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const PERSISTENT = "persistent";

/**
 * Persistent is a way of working, not a step above Max: a model that lists
 * it keeps working toward the goal in the same turn. It is offered only when
 * the selected model's catalog lists it, never as a stop on the effort bar,
 * and every fixed level stays one click away.
 */
function Harness(props: { efforts: string[]; initial: string | undefined; changes?: string[] }) {
  const [value, setValue] = useState(props.initial);
  const { stops, hasModelDefault } = splitEffortChoices(props.efforts);
  return (
    <ModelSettingsPicker
      model={{
        value: "gpt-6.3-astra",
        label: "Astra",
        kind: "codex",
        models: [{ id: "gpt-6.3-astra", label: "Astra" }],
        onChange: () => undefined,
      }}
      effort={{
        stops,
        value,
        ...(hasModelDefault ? { defaultOption: { value: MODEL_DEFAULT_EFFORT, label: "Default" } } : {}),
        onChange: (next) => {
          props.changes?.push(next);
          setValue(next);
        },
      }}
    />
  );
}

function persistentToggle(): HTMLElement | null {
  const panel = openModelSettings();
  return within(panel).queryByRole("button", { name: /^Persistent/ });
}

describe("ModelSettingsPicker Persistent effort", () => {
  it("offers Persistent only when the catalog lists it, and never as a bar stop", () => {
    fc.assert(fc.property(
      fc.shuffledSubarray(LEVELS, { minLength: 1 }),
      fc.boolean(),
      fc.boolean(),
      fc.nat(),
      (levels, listsPersistent, listsDefault, at) => {
        const efforts = [...levels];
        if (listsPersistent) efforts.splice(at % (efforts.length + 1), 0, PERSISTENT);
        if (listsDefault) efforts.unshift(MODEL_DEFAULT_EFFORT);
        render(<Harness efforts={efforts} initial={levels[0]} />);
        try {
          // The bar holds exactly the fixed levels, least to most.
          expect(effortStops()).toEqual(LEVELS.filter((level) => levels.includes(level)));
          expect(persistentToggle() !== null).toBe(listsPersistent);
        } finally {
          cleanup();
        }
      },
    ), {
      numRuns: 5,
      // The shrunk counterexample: Persistent listed first, then one level.
      examples: [[["minimal"], true, false, 0], [["high", "low", "max"], true, true, 3]],
    });
  });

  it("turns Persistent on, names it in the pill, and returns to a fixed level from the bar", () => {
    const changes: string[] = [];
    render(<Harness efforts={["low", "medium", "high", "xhigh", PERSISTENT]} initial="high" changes={changes} />);

    const toggle = persistentToggle()!;
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toHaveAccessibleDescription(/same turn/);
    expect(toggle).toHaveAccessibleDescription(/substantially more tokens/);
    expect(toggle).toHaveAttribute("data-tooltip", expect.stringMatching(/substantially more tokens/));
    fireEvent.click(toggle);
    expect(changes).toEqual([PERSISTENT]);
    expect(persistentToggle()).toHaveAttribute("aria-pressed", "true");
    expect(modelSettingsPill()).toHaveAccessibleName("Model settings: Astra, persistent effort");
    // While Persistent is on the bar has no chosen level.
    const bar = within(openModelSettings()).getByRole("slider", { name: "Effort" });
    expect(bar).not.toHaveAttribute("aria-valuetext", "high");

    chooseEffort("medium");
    expect(changes).toEqual([PERSISTENT, "medium"]);
    expect(persistentToggle()).toHaveAttribute("aria-pressed", "false");
    expect(modelSettingsPill()).toHaveAccessibleName("Model settings: Astra, medium effort");
  });

  it("turns Persistent off to the last fixed level chosen", () => {
    const changes: string[] = [];
    render(<Harness efforts={["low", "medium", "high", PERSISTENT]} initial="low" changes={changes} />);
    fireEvent.click(persistentToggle()!);
    fireEvent.click(persistentToggle()!);
    expect(changes).toEqual([PERSISTENT, "low"]);
  });

  it("never offers an enabled Persistent toggle that a click cannot change", () => {
    // The rule: clicking an enabled toggle always changes the effort. With no
    // level and no model default to return to, Persistent is the only effort
    // the model offers; once chosen it shows as fixed, not as a dead switch.
    fc.assert(fc.property(
      fc.subarray(LEVELS),
      fc.boolean(),
      fc.boolean(),
      (levels, listsDefault, startsPersistent) => {
        const efforts = [...(listsDefault ? [MODEL_DEFAULT_EFFORT] : []), ...levels, PERSISTENT];
        const initial = startsPersistent ? PERSISTENT : levels[0];
        const changes: string[] = [];
        render(<Harness efforts={efforts} initial={initial} changes={changes} />);
        try {
          const toggle = persistentToggle()!;
          const onlyChoice = levels.length === 0 && !listsDefault;
          if (toggle.hasAttribute("disabled")) {
            expect(onlyChoice && startsPersistent).toBe(true);
            expect(toggle).toHaveAttribute("aria-pressed", "true");
            expect(toggle).toHaveAccessibleDescription(/only effort this model offers/);
            return;
          }
          fireEvent.click(toggle);
          expect(changes).toHaveLength(1);
          expect(changes[0]).not.toBe(initial);
        } finally {
          cleanup();
        }
      },
    ), {
      numRuns: 5,
      // The counterexample: a catalog listing only Persistent, already chosen.
      examples: [[[], false, true], [[], false, false], [[], true, true]],
    });
  });

  it("turns a saved Persistent off to the model default, else a middle level", () => {
    const withDefault: string[] = [];
    render(<Harness efforts={[MODEL_DEFAULT_EFFORT, "low", "high", PERSISTENT]} initial={PERSISTENT} changes={withDefault} />);
    fireEvent.click(persistentToggle()!);
    expect(withDefault).toEqual([MODEL_DEFAULT_EFFORT]);
    cleanup();

    const withMedium: string[] = [];
    render(<Harness efforts={["low", "medium", "high", PERSISTENT]} initial={PERSISTENT} changes={withMedium} />);
    fireEvent.click(persistentToggle()!);
    expect(withMedium).toEqual(["medium"]);
  });
});
