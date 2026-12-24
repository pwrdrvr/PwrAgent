import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { openModelSettings } from "../../../test/model-settings";
import { ModelSettingsPicker } from "../ModelSettingsPicker";
import { SteppedLevelBar } from "../SteppedLevelBar";

afterEach(cleanup);

// A release belongs to the setting and scale on which the press started.
// A refresh of the same data can land mid-drag without cancelling the pick.
it.each([
  { change: "same catalog", expected: ["high"] },
  { change: "insert a level", expected: [] },
  { change: "switch models", expected: [] },
  { change: "disable the panel", expected: [] },
  { change: "update the saved effort", expected: [] },
])("handles a captured effort press across a refresh: $change", ({ change, expected }) => {
  const changes: string[] = [];
  const picker = (update?: string) => {
    const model = update === "switch models" ? "sol" : "astra";
    return (
      <ModelSettingsPicker
        disabled={update === "disable the panel"}
        model={{ value: model, label: model, kind: "codex", models: [], onChange: vi.fn() }}
        effort={{
          stops: update === "insert a level" ? ["low", "medium", "high", "xhigh"] : ["low", "high", "xhigh"],
          value: update === "update the saved effort" ? "xhigh" : "low",
          onChange: (value) => changes.push(value),
        }}
      />
    );
  };
  const { rerender } = render(picker());
  const panel = openModelSettings();
  const slider = panel.querySelector('[role="slider"]')!;
  fireEvent.pointerDown(slider.querySelector('[data-effort="high"]')!, { pointerId: 1, button: 0 });
  rerender(picker(change));
  fireEvent.pointerUp(slider, { pointerId: 1 });
  expect(changes).toEqual(expected);
});

it("drops the preview when the catalog temporarily offers only Default", () => {
  const picker = (stops: string[]) => (
    <ModelSettingsPicker
      model={{ value: "opus", label: "Opus", kind: "claude", models: [], onChange: vi.fn() }}
      effort={{
        stops,
        defaultOption: { value: "default", label: "Default" },
        value: "default",
        onChange: vi.fn(),
      }}
    />
  );
  const { rerender } = render(picker(["low", "high"]));
  const panel = openModelSettings();
  fireEvent.pointerDown(panel.querySelector('[data-effort="high"]')!, { pointerId: 1, button: 0 });
  const heading = () => panel.querySelector(".model-settings__label-value")?.textContent;
  expect(heading()).toBe("high");
  rerender(picker([]));
  rerender(picker(["low", "high"]));
  expect(heading()).toBe("Default");
});

it("only publishes transitions during a drag within a single level", () => {
  const preview = vi.fn();
  const commit = vi.fn();
  const { getByRole } = render(
    <SteppedLevelBar
      ariaLabel="Effort"
      dataAttribute="effort"
      value={0}
      valueText="low"
      stops={["low", "medium", "high"].map((key) => ({ key, tick: key }))}
      onPreviewChange={preview}
      onCommit={commit}
    />,
  );
  const slider = getByRole("slider");
  vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 300, 35));
  fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 220 });
  for (let x = 221; x < 253; x++) fireEvent.pointerMove(slider, { pointerId: 1, buttons: 1, clientX: x });
  fireEvent.pointerUp(slider, { pointerId: 1 });
  expect(commit.mock.calls).toEqual([[1]]);
  expect(preview.mock.calls).toEqual([[1], [undefined]]);
});
