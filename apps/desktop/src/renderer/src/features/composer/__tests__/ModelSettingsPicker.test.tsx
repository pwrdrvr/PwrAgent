import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import type { CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelSettingsPicker, ModelSettingsQuickList } from "../ModelSettingsPicker";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Speed bolts", () => {
  it.each([
    { tiers: [] }, { tiers: ["fast"] }, { tiers: ["ultrafast"] }, { tiers: ["fast", "ultrafast"] },
  ] as const)(
    "only draws the advertised tiers %j and unsets a pressed tier",
    ({ tiers }) => {
      const onChange = vi.fn();
      const model = { value: "sol", label: "Sol", kind: "codex" as const, models: [], onChange: vi.fn() };
      const { rerender } = render(<ModelSettingsPicker model={model} speed={{
        options: ["standard", ...tiers], value: "standard", onChange,
      }} />);
      fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
      const group = screen.queryByRole("group", { name: "Speed" });
      if (!tiers.length) {
        expect(group).toBeNull();
        return;
      }
      expect(within(group!).getAllByRole("button")).toHaveLength(tiers.length);
      const tier = tiers[0]!;
      const bolt = within(group!).getByRole("button", { name: tier === "fast" ? "Fast" : "Ultrafast" });
      expect(bolt.querySelectorAll("svg")).toHaveLength(tier === "fast" ? 1 : 2);
      fireEvent.click(bolt);
      rerender(<ModelSettingsPicker model={model} speed={{ options: ["standard", ...tiers], value: tier, onChange }} />);
      expect(bolt).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(bolt);
      expect(onChange.mock.calls).toEqual([[tier], ["standard"]]);
    },
  );
});

describe("Cyber access", () => {
  it.each(["blue", "red"] as const)("warns about a saved %s alias without enabling a replacement", (color) => {
    const onSelect = vi.fn();
    const label = color === "red" ? "Daybreak Red" : "Daybreak Blue";
    const alias = `gpt-daybreak-${color}-latest`;
    render(
      <ModelSettingsPicker model={{
        value: alias, label: alias, kind: "codex", cyber: { onSelect }, onChange: vi.fn(),
        models: [
          { id: "gpt-6-sol", label: "Sol", availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] } },
          { id: "gpt-6-luna", label: "Luna", availableAccessPrograms: { cyber: ["standard", "daybreakRed"] } },
        ],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const toggle = screen.getByRole("button", { name: label });
    expect(toggle).toHaveAttribute("data-program", "warning");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("status")).toHaveTextContent(label + " Latest retires Dec 18.");
    expect(screen.getByRole("status")).toHaveTextContent(new RegExp("Pick a model, then enable " + color, "i"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows a focusable lock and a request link without changing the program", () => {
    const onSelect = vi.fn();
    render(
      <ModelSettingsPicker model={{
        value: "sol", label: "Sol", kind: "codex", cyber: { onSelect }, onChange: vi.fn(),
        models: [{ id: "sol", availableAccessPrograms: { cyber: ["standard"], daybreakAvailability: "enrollmentRequired" } }],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const toggle = screen.getByRole("button", { name: "Daybreak Blue" });
    toggle.focus();
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(toggle);
    expect(screen.getByRole("status")).toHaveTextContent("Needs Trusted Access for Cyber");
    expect(screen.getByRole("button", { name: /Request/ })).toBeEnabled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each(["standard", "daybreakBlue"] as const)("lets the user clear a stale %s without choosing a program", (program) => {
    const onReset = vi.fn();
    const onSelect = vi.fn();
    render(<ModelSettingsPicker model={{
      value: "sol", label: "Sol", kind: "codex", cyber: { program, onReset, onSelect },
      onChange: vi.fn(), models: [{ id: "sol" }],
    }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    fireEvent.click(screen.getByRole("button", { name: "Reset to automatic" }));
    expect(onReset).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("requires an explicit choice when the account loses access", () => {
    const onSelect = vi.fn();
    render(
      <ModelSettingsPicker model={{
        value: "sol", label: "Sol", kind: "codex", cyber: { program: "daybreakBlue", onSelect }, onChange: vi.fn(),
        models: [{ id: "sol", availableAccessPrograms: { cyber: ["standard"], daybreakAvailability: "enrollmentRequired" } }],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /Daybreak unavailable/ }));
    const stale = screen.getByRole("button", { name: "Daybreak Blue" });
    expect(stale).toHaveAttribute("data-program", "warning");
    expect(stale).toHaveAttribute("aria-pressed", "true");
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(stale);
    expect(onSelect).toHaveBeenCalledWith("standard");
  });

  it.each(["daybreakBlue", "daybreakRed"] as const)("makes %s discoverable without implicitly enabling it", (program) => {
    const onSelect = vi.fn();
    const onChange = vi.fn();
    const label = program === "daybreakBlue" ? "Daybreak Blue" : "Daybreak Red";
    render(
      <ModelSettingsPicker model={{
        value: "gpt-6.2-sol", label: "Current", kind: "codex", cyber: { onSelect }, onChange,
        models: [
          { id: "gpt-6.2-sol", label: "Current", availableAccessPrograms: { cyber: ["standard"] } },
          { id: "gpt-6-sol", label: "Older", availableAccessPrograms: { cyber: ["standard", program] } },
        ],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const button = screen.getByRole("button", { name: label });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("data-tooltip", "Current runs Standard only");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-describedby", screen.getByRole("status").id);
    expect(screen.getByRole("status")).toHaveTextContent("Current runs Standard only.");
    fireEvent.click(screen.getByRole("button", { name: /Other/ }));
    fireEvent.click(screen.getByRole("option", { name: /Older/ }));
    expect(onChange).toHaveBeenCalledWith("gpt-6-sol");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each([
    { program: undefined, row: "Current", expected: ["daybreakBlue", "gpt-6-sol"] },
    { program: "standard", row: "Older", expected: ["daybreakBlue", "gpt-6-sol"] },
    { program: "daybreakRed", row: "Current", expected: ["daybreakRed", "gpt-6-sol"] },
  ] as const)("picks a model with its Daybreak program on from its badge (thread $program on $row)", ({ program, row, expected }) => {
    const onSelect = vi.fn();
    const onChange = vi.fn();
    render(
      <ModelSettingsPicker model={{
        value: row === "Older" ? "gpt-6-sol" : "gpt-6.2-sol", label: row, kind: "codex",
        cyber: { ...(program ? { program } : {}), onSelect }, onChange,
        models: [
          { id: "gpt-6.2-sol", label: "Current", availableAccessPrograms: { cyber: ["standard"] } },
          { id: "gpt-6-sol", label: "Older", availableAccessPrograms: { cyber: ["standard", "daybreakBlue", "daybreakRed"] } },
        ],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    if (row !== "Older") fireEvent.click(screen.getByRole("button", { name: /Other/ }));
    const option = screen.getByRole("option", { name: /Older/ });
    fireEvent.click(within(option).getByRole("img", { name: /Daybreak Blue or Daybreak Red/ }));
    expect(onSelect.mock.calls).toEqual([expected]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    { program: undefined, pick: "Blue", expected: "daybreakBlue" },
    { program: undefined, pick: "Red", expected: "daybreakRed" },
    { program: "daybreakBlue", pick: "Red", expected: "daybreakRed" },
    { program: "daybreakRed", pick: "Blue", expected: "daybreakBlue" },
  ] as const)("turns on the program whose name is clicked in a two-program badge ($pick, thread $program)", ({ program, pick, expected }) => {
    const onSelect = vi.fn();
    render(
      <ModelSettingsPicker model={{
        value: "gpt-6.2-sol", label: "Current", kind: "codex",
        cyber: { ...(program ? { program } : {}), onSelect }, onChange: vi.fn(),
        models: [
          { id: "gpt-6.2-sol", label: "Current", availableAccessPrograms: { cyber: ["standard"] } },
          { id: "gpt-6-sol", label: "Older", availableAccessPrograms: { cyber: ["standard", "daybreakBlue", "daybreakRed"] } },
        ],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    fireEvent.click(screen.getByRole("button", { name: /Other/ }));
    const option = screen.getByRole("option", { name: /Older/ });
    const segment = option.querySelector(`[data-trailing-pick="${expected}"]`)!;
    expect(segment).toHaveTextContent(pick);
    expect(segment).toHaveAttribute("data-tooltip", `Use Older with Daybreak ${pick}`);
    fireEvent.click(segment);
    expect(onSelect.mock.calls).toEqual([[expected, "gpt-6-sol"]]);
  });

  it("leaves the badge inert while the model picker is disabled", () => {
    const onSelect = vi.fn();
    render(
      <ModelSettingsPicker model={{
        value: "gpt-6-sol", label: "Older", kind: "codex", disabled: true,
        cyber: { program: "standard", onSelect }, onChange: vi.fn(),
        models: [
          { id: "gpt-6-sol", label: "Older", availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] } },
        ],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const option = screen.getByRole("option", { name: /Older/ });
    const badge = within(option).getByRole("img", { name: "Daybreak Blue" });
    expect(badge).not.toHaveAttribute("data-trailing-pick");
    fireEvent.click(badge);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("never enables Daybreak on model selection, including a return after automatic switch-off", () => {
    const selected = vi.fn();
    function Picker() {
      const [value, setValue] = useState("astra");
      const [program, setProgram] = useState<CyberAccessProgram>("standard");
      return <ModelSettingsPicker model={{
        value, label: value, kind: "codex", onChange: setValue,
        models: [
          { id: "astra", current: true, availableAccessPrograms: { cyber: ["standard"] } },
          { id: "sol", current: true, availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] } },
        ],
        cyber: { program, onSelect: (next, model) => {
          selected(next);
          if (model) setValue(model);
          setProgram(next);
        } },
      }} />;
    }
    render(<Picker />);
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const blue = screen.getByRole("button", { name: "Daybreak Blue" });
    const choose = (name: string) => fireEvent.click(screen.getByRole("option", { name: new RegExp(name) }));
    choose("sol");
    expect(blue).toHaveAttribute("aria-pressed", "false");
    expect(selected).not.toHaveBeenCalled();
    fireEvent.click(blue);
    expect(blue).toHaveAttribute("aria-pressed", "true");
    choose("astra");
    expect(screen.getByRole("status")).toHaveTextContent("Daybreak Blue off for astra");
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
    choose("sol");
    expect(blue).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("status")).toBeNull();
    expect(selected.mock.calls).toEqual([["daybreakBlue"], ["standard"]]);
    fireEvent.click(blue);
    choose("astra");
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
    fireEvent.click(blue);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(blue).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("status")).toHaveTextContent("runs Standard only");
  });

  it("keeps the existing picker for a standard-only account", () => {
    render(
      <ModelSettingsPicker model={{
        value: "sol", label: "Sol", kind: "codex", cyber: { onSelect: vi.fn() }, onChange: vi.fn(),
        models: [{ id: "sol", availableAccessPrograms: { cyber: ["standard"] } }],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    expect(screen.queryByRole("button", { name: /Daybreak/ })).toBeNull();
  });
});

function renderPicker() {
  render(
    <>
      <ModelSettingsPicker
        model={{
          value: "opus", label: "Opus 5.5", kind: "claude",
          models: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5.5" }],
          onChange: () => undefined,
        }}
        effort={{ stops: ["low", "high"], value: "high", onChange: () => undefined }}
      />
      <textarea aria-label="Prompt" />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
  return screen.getByRole("dialog", { name: "Model settings" });
}

/**
 * The panel stays while the operator chooses in it. A composer once sent
 * focus to its prompt after every change, and the panel closed under the
 * cursor after one click.
 */
describe("ModelSettingsPicker focus", () => {
  it("stays open when code moves focus out of it, and closes when Tab leaves it", async () => {
    const panel = renderPicker();
    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    const option = screen.getByRole("option", { name: "Sonnet 5.5" });
    await act(async () => { fireEvent.blur(option, { relatedTarget: prompt }); });
    expect(screen.queryByRole("dialog")).toBe(panel);

    await act(async () => {
      fireEvent.keyDown(option, { key: "Tab" });
      fireEvent.blur(option, { relatedTarget: prompt });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on a pointer press outside it", async () => {
    renderPicker();
    await act(async () => { fireEvent.pointerDown(screen.getByRole("textbox", { name: "Prompt" })); });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

/**
 * A portalled panel is hidden until it is placed, and a browser will not
 * focus into a hidden element. The panel once moved focus during that
 * hidden first render, so a to-do card opened with focus nowhere.
 */
describe("ModelSettingsPicker initial focus", () => {
  it("moves focus into a portalled panel only once it is visible", async () => {
    const seen: string[] = [];
    const focus = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options) {
      const panel = this.closest<HTMLElement>(".model-settings__panel");
      if (panel) seen.push(panel.style.visibility || "visible");
      focus.call(this, options);
    });
    render(
      <ModelSettingsPicker
        size="card"
        model={{
          value: "opus", label: "Opus 5.5", kind: "claude",
          models: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5.5" }],
          onChange: () => undefined,
        }}
      />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Model settings/ })); });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain("hidden");
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Opus 5.5" }));
  });
});

/**
 * While the pill is disabled (a save in flight), the open panel takes no
 * picks. Its handlers hold the last render's props, so a second pick sent
 * the old model back with the new effort and undid the first.
 */
describe("ModelSettingsPicker while disabled", () => {
  it("ignores picks in an open panel once the pill is disabled", async () => {
    const onModel = vi.fn();
    const onEffort = vi.fn();
    const picker = (disabled: boolean) => (
      <ModelSettingsPicker
        disabled={disabled}
        model={{
          value: "opus", label: "Opus 5.5", kind: "claude",
          models: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5.5" }],
          onChange: onModel,
        }}
        effort={{ stops: ["low", "high"], value: "high", onChange: onEffort }}
      />
    );
    const { rerender } = render(picker(false));
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    rerender(picker(true));
    const panel = screen.getByRole("dialog", { name: "Model settings" });
    fireEvent.click(screen.getByRole("option", { name: "Sonnet 5.5" }));
    const slider = screen.getByRole("slider", { name: "Effort" });
    fireEvent.keyDown(slider, { key: "Home" });
    fireEvent.pointerDown(panel.querySelector("[data-effort='low']")!, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(panel.querySelector("[data-effort='low']")!, { button: 0, pointerId: 1 });
    expect(onModel).not.toHaveBeenCalled();
    expect(onEffort).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Model settings" })).toBe(panel);
    rerender(picker(false));
    fireEvent.click(screen.getByRole("option", { name: "Sonnet 5.5" }));
    expect(onModel).toHaveBeenCalledWith("sonnet");
  });

  it("names an effort the bar does not list as that effort, not the default", () => {
    render(
      <ModelSettingsPicker
        model={{ value: "m", label: "Model", kind: "claude", models: [], onChange: () => undefined }}
        effort={{ stops: ["low", "high"], value: "xhigh", defaultOption: { value: "default", label: "Default" }, onChange: () => undefined }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    expect(screen.getByRole("slider", { name: "Effort" }).getAttribute("aria-valuetext")).toBe("xhigh");
  });
});

/**
 * Above the composer the panel opens in line with its pill, over the
 * toolbar's top row (close to the pill, not past the prompt), then stays put. A pick can widen or narrow the chips before the
 * pill (a provider with another access mode) or wrap the toolbar so the pill
 * changes rows. A panel hung from the pill slid sideways and dropped under
 * the pointer choosing in it; one held over the pill covered the chips when
 * the pill moved back up a row.
 */
describe("ModelSettingsPicker composer panel position", () => {
  const rect = (left: number, top: number, width: number, height: number) => ({
    left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => undefined,
  });

  function renderInComposer() {
    const at = { pillLeft: 300, pillTop: 600, toolbarTop: 556 };
    const picker = (label: string) => (
      <div className="composer__setup">
        <ModelSettingsPicker
          model={{
            value: "opus", label, kind: "claude",
            models: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5.5" }],
            onChange: () => undefined,
          }}
        />
      </div>
    );
    const { container, rerender } = render(picker("Opus 5.5"));
    const pill = screen.getByRole("button", { name: /^Model settings/ });
    vi.spyOn(pill, "getBoundingClientRect").mockImplementation(() => rect(at.pillLeft, at.pillTop, 120, 24));
    vi.spyOn(container.querySelector(".composer__setup")!, "getBoundingClientRect")
      .mockImplementation(() => rect(0, at.toolbarTop, 760, at.pillTop + 26 - at.toolbarTop));
    const move = async (next: Partial<typeof at>, label: string) => {
      Object.assign(at, next);
      await act(async () => { rerender(picker(label)); });
    };
    // Where the panel sits in the window: its left from the pill's, and its
    // foot `calc(100% + rise)` above the pill's top (the stylesheet's 8px
    // when no inline rule says otherwise), moved by any translation.
    const placed = (panel: HTMLElement) => {
      const rise = Number(/calc\(100% \+ (-?[\d.]+)px\)/.exec(panel.style.bottom)?.[1] ?? 8);
      const shift = Number(/translateY\((-?[\d.]+)px\)/.exec(panel.style.transform)?.[1] ?? 0);
      return { left: at.pillLeft + Number.parseFloat(panel.style.left || "0"), foot: at.pillTop - rise + shift };
    };
    return { at, pill, move, placed };
  }

  it("opens over the toolbar and holds there while the pill moves under it", async () => {
    const { at, pill, move, placed } = renderInComposer();
    await act(async () => { fireEvent.click(pill); });
    const panel = screen.getByRole("dialog", { name: "Model settings" });
    // A gap over the toolbar's top row, not over the pill's own row.
    expect(placed(panel)).toEqual({ left: 300, foot: 548 });
    expect(panel.style.maxHeight).toBe("540px");

    for (const [pillLeft, pillTop, label] of [
      [420, 600, "Sonnet 5.5"],
      [180, 644, "Opus 5.5"],
      [24, 644, "Sonnet 5.5"],
      // Up onto the toolbar's top row: still clear of the panel.
      [300, 556, "Opus 5.5"],
      [300, 600, "Sonnet 5.5"],
    ] as const) {
      await move({ pillLeft, pillTop }, label);
      expect(placed(panel)).toEqual({ left: 300, foot: 548 });
      expect(placed(panel).foot).toBeLessThan(pillTop);
    }

    // Closed and opened again, it opens in line with the pill where it is now.
    at.pillLeft = 420;
    await act(async () => { fireEvent.click(pill); });
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => { fireEvent.click(pill); });
    expect(placed(screen.getByRole("dialog"))).toEqual({ left: 420, foot: 548 });
  });

  it("rises when the toolbar grows up into it, and never drops back", async () => {
    const { pill, move, placed } = renderInComposer();
    await act(async () => { fireEvent.click(pill); });
    const panel = screen.getByRole("dialog", { name: "Model settings" });
    await move({ toolbarTop: 512 }, "Sonnet 5.5");
    expect(placed(panel).foot).toBe(504);
    await move({ toolbarTop: 556 }, "Opus 5.5");
    expect(placed(panel).foot).toBe(504);
  });
});

/**
 * A new thread can start on any provider, so its panel opens on the whole
 * settings recent threads started with, behind a Recent tab at the top of
 * the provider rail. Any provider row, the chosen one's included, opens
 * that provider's editor.
 */
describe("ModelSettingsPicker Recent tab", () => {
  function renderWithRecents(startOpen: boolean) {
    const onPickRecent = vi.fn();
    const onProvider = vi.fn();
    render(
      <ModelSettingsPicker
        provider={{
          label: "Claude",
          showInPill: true,
          choices: {
            options: [{ value: "codex", label: "OpenAI" }, { value: "claude", label: "Claude" }],
            value: "claude",
            onChange: onProvider,
          },
        }}
        model={{
          value: "opus", label: "Opus 5.5", kind: "claude",
          models: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5.5" }],
          onChange: () => undefined,
        }}
        recents={{
          startOpen,
          content: (close) => (
            <ModelSettingsQuickList
              label="Recent settings"
              sections={[{ rows: [{
                key: "r", provider: "OpenAI", model: "GPT-6.1-Sol", effort: "high", effortStops: ["low", "high"],
                speed: "ultrafast", selected: false,
                onPick: () => { onPickRecent(); close(); },
              }] }]}
            />
          ),
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    return { panel: screen.getByRole("dialog", { name: "Model settings" }), onPickRecent, onProvider };
  }

  it("opens on Recent, and a provider row, the chosen one too, opens its editor", () => {
    const { panel } = renderWithRecents(true);
    const recent = within(panel).getByRole("button", { name: "Recent" });
    expect(recent).toHaveAttribute("aria-pressed", "true");
    expect(within(panel).getByRole("option", { name: "OpenAI, GPT-6.1-Sol, high effort, Ultrafast" })).toBeTruthy();
    expect(within(panel).queryByRole("listbox", { name: "Model" })).toBeNull();

    fireEvent.click(within(panel).getByRole("option", { name: "Claude" }));
    expect(within(panel).getByRole("listbox", { name: "Model" })).toBeTruthy();
    expect(recent).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(recent);
    expect(within(panel).queryByRole("listbox", { name: "Model" })).toBeNull();
  });

  it("picks a whole recent setting in one click and closes", () => {
    const { panel, onPickRecent, onProvider } = renderWithRecents(true);
    fireEvent.click(within(panel).getByRole("option", { name: /^OpenAI, GPT-6.1-Sol/ }));
    expect(onPickRecent).toHaveBeenCalledTimes(1);
    expect(onProvider).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens on the editor when the host does not ask for Recent", () => {
    const { panel } = renderWithRecents(false);
    expect(within(panel).getByRole("button", { name: "Recent" })).toHaveAttribute("aria-pressed", "false");
    expect(within(panel).getByRole("listbox", { name: "Model" })).toBeTruthy();
  });

  it("pairs 200k and 1M Claude variants on one row with inline 200k/1M options", () => {
    const onModel = vi.fn();
    const models = [
      { id: "claude-opus-5-5", label: "Opus 5.5", contextWindow: 200_000 },
      { id: "claude-opus-5-5[1m]", label: "Opus 5.5 1M", contextWindow: 1_000_000 },
      { id: "claude-haiku-5-5", label: "Haiku 5.5" },
      { id: "claude-sonnet-4-6", label: "Sonnet 4.6", contextWindow: 200_000, other: true },
      { id: "claude-sonnet-4-6[1m]", label: "Sonnet 4.6 1M", contextWindow: 1_000_000, other: true },
    ];
    const { rerender } = render(
      <ModelSettingsPicker
        model={{ value: "claude-opus-5-5", label: "Opus 5.5", kind: "claude", models, onChange: onModel }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const panel = screen.getByRole("dialog", { name: "Model settings" });
    const opus200k = within(panel).getByRole("option", { name: "Opus 5.5 (200k context)" });
    const opus1m = within(panel).getByRole("option", { name: "Opus 5.5 1M (1M context)" });
    expect(opus200k).toHaveAttribute("aria-selected", "true");
    expect(opus1m).toHaveAttribute("aria-selected", "false");
    expect(within(panel).getByRole("option", { name: "Haiku 5.5" })).toBeTruthy();

    fireEvent.click(opus1m);
    expect(onModel).toHaveBeenCalledWith("claude-opus-5-5[1m]");

    // Reopening with an Other Models 1M choice starts Other Models expanded.
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    rerender(
      <ModelSettingsPicker
        model={{ value: "claude-sonnet-4-6[1m]", label: "Sonnet 4.6 1M", kind: "claude", models, onChange: onModel }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const reopened = screen.getByRole("dialog", { name: "Model settings" });
    expect(within(reopened).getByRole("button", { name: "Other Models" })).toHaveAttribute("aria-expanded", "true");
    expect(within(reopened).getByRole("option", { name: "Sonnet 4.6 1M (1M context)" })).toHaveAttribute("aria-selected", "true");
  });

  it("checks the Default context window's variant for a thread saved with a bare Claude id", () => {
    const models = [
      { id: "claude-opus-5-5[200k]", label: "Opus 5.5", contextWindow: 200_000 },
      { id: "claude-opus-5-5[1m]", label: "Opus 5.5 1M", contextWindow: 1_000_000, defaultContextVariant: true },
    ];
    render(
      <ModelSettingsPicker
        model={{ value: "claude-opus-5-5", label: "Opus 5.5", kind: "claude", models, onChange: vi.fn() }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const panel = screen.getByRole("dialog", { name: "Model settings" });
    expect(within(panel).getByRole("option", { name: "Opus 5.5 1M (1M context)" })).toHaveAttribute("aria-selected", "true");
    expect(within(panel).getByRole("option", { name: "Opus 5.5 (200k context)" })).toHaveAttribute("aria-selected", "false");
  });

  // The automation editor lists a saved id its catalog lacks as a leading row
  // and names it in the pill; the list must check that row, not a guess.
  it("checks a leading row that names the saved id over the pair it would resolve to", () => {
    const models = [
      { id: "claude-opus-5-5[200k]", label: "Opus 5.5", contextWindow: 200_000 },
      { id: "claude-opus-5-5[1m]", label: "Opus 5.5 1M", contextWindow: 1_000_000, defaultContextVariant: true },
    ];
    render(
      <ModelSettingsPicker
        model={{
          value: "claude-opus-5-5",
          label: "claude-opus-5-5 (not in this provider's catalog)",
          kind: "claude",
          models,
          leadingOptions: [{ label: "claude-opus-5-5 (not in this provider's catalog)", value: "claude-opus-5-5" }],
          onChange: vi.fn(),
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const panel = screen.getByRole("dialog", { name: "Model settings" });
    expect(within(panel).getByRole("option", { name: "claude-opus-5-5 (not in this provider's catalog)" }))
      .toHaveAttribute("aria-selected", "true");
    expect(within(panel).getByRole("option", { name: "Opus 5.5 1M (1M context)" })).toHaveAttribute("aria-selected", "false");
  });
});

// Rule: on a paired 200k / 1M row, the model name picks the lit chip's
// window: the thread's own on the chosen row (no change), otherwise the
// Default context window's variant, or 200k when the catalog marks neither.
// A chip always picks its own window. Exactly the lit chip is marked lit.
describe("ModelSettingsPicker paired context row clicks", () => {
  type DefaultWindow = "1m" | "standard" | "unmarked";
  const catalog = (defaultWindow: DefaultWindow) => ["opus", "sonnet"].flatMap((model) => [
    {
      id: `claude-${model}[200k]`, label: model === "opus" ? "Opus 5.5" : "Sonnet 5.5",
      ...(defaultWindow === "standard" ? { defaultContextVariant: true } : {}),
    },
    {
      id: `claude-${model}[1m]`, label: model === "opus" ? "Opus 5.5 1M" : "Sonnet 5.5 1M",
      ...(defaultWindow === "1m" ? { defaultContextVariant: true } : {}),
    },
  ]).concat({ id: "claude-haiku", label: "Haiku 5.5" });

  // What the thread has saved, and the row value it selects.
  const threadValues = [
    "claude-opus[200k]", "claude-opus[1m]", "claude-sonnet[200k]", "claude-sonnet[1m]", "claude-opus", "claude-haiku",
  ];
  const targets = ["name", "200k", "1m"] as const;

  function oracle(defaultWindow: DefaultWindow, thread: string, target: (typeof targets)[number]): string | undefined {
    const resolved = thread === "claude-opus"
      ? defaultWindow === "1m" ? "claude-opus[1m]" : "claude-opus[200k]"
      : thread;
    const opusChosen = resolved.startsWith("claude-opus[");
    const wanted = target === "200k" ? "claude-opus[200k]"
      : target === "1m" ? "claude-opus[1m]"
        : opusChosen ? resolved
          : defaultWindow === "1m" ? "claude-opus[1m]" : "claude-opus[200k]";
    return wanted === resolved ? undefined : wanted;
  }

  it("picks the lit chip's window from the name and a chip's own window from the chip", () => {
    const failures: string[] = [];
    for (const defaultWindow of ["1m", "standard", "unmarked"] as const) {
      for (const thread of threadValues) {
        for (const target of targets) {
          const onChange = vi.fn();
          render(
            <ModelSettingsPicker
              model={{ value: thread, label: thread, kind: "claude", models: catalog(defaultWindow), onChange }}
            />,
          );
          fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
          const panel = screen.getByRole("dialog", { name: "Model settings" });
          // Found by structure, not accessible name, so the rule runs against
          // any markup that draws the pair.
          const name = [...panel.querySelectorAll<HTMLElement>(".model-settings__option--paired-main")]
            .find((element) => element.textContent?.includes("Opus 5.5"))!;
          const chips = [...name.closest(".model-settings__option-pair")!
            .querySelectorAll<HTMLElement>(".model-settings__context-chip")];
          const chip200k = chips.find((chip) => chip.textContent === "200k")!;
          const chip1m = chips.find((chip) => chip.textContent === "1M")!;
          const expected = oracle(defaultWindow, thread, target);
          const litWindow = expected && target === "name" ? (expected.endsWith("[1m]") ? "1m" : "200k") : undefined;
          if (litWindow) {
            const lit = [chip200k, chip1m].filter((chip) => chip.classList.contains("is-lit"));
            if (lit.length !== 1 || lit[0] !== (litWindow === "1m" ? chip1m : chip200k)) {
              failures.push(`${defaultWindow} ${thread}: lit chip is not ${litWindow}`);
            }
          }
          fireEvent.click(target === "name" ? name : target === "200k" ? chip200k : chip1m);
          const got = onChange.mock.calls.map((call) => call[0] as string);
          const want = expected ? [expected] : [];
          if (JSON.stringify(got) !== JSON.stringify(want)) {
            failures.push(`${defaultWindow} ${thread} ${target}: sent ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
          }
          cleanup();
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("picks the Default context window from a paired Other Models row's name", () => {
    const onChange = vi.fn();
    const models = [
      ...catalog("1m"),
      { id: "claude-sonnet-4-6[200k]", label: "Sonnet 4.6", other: true },
      { id: "claude-sonnet-4-6[1m]", label: "Sonnet 4.6 1M", other: true, defaultContextVariant: true },
    ];
    render(
      <ModelSettingsPicker
        model={{ value: "claude-opus[200k]", label: "Opus 5.5", kind: "claude", models, onChange }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const panel = screen.getByRole("dialog", { name: "Model settings" });
    fireEvent.click(within(panel).getByRole("button", { name: "Other Models" }));
    const name = within(panel).getByRole("option", { name: "Sonnet 4.6" });
    expect(name).toHaveAttribute("aria-description", "Uses 1M context");
    expect(within(panel).getByRole("option", { name: "Sonnet 4.6 1M (1M context)" })).toHaveClass("is-lit");
    fireEvent.click(name);
    expect(onChange).toHaveBeenCalledWith("claude-sonnet-4-6[1m]");
  });

  it("tells the name's window in its description and lands Tab on the chosen row's name", () => {
    render(
      <ModelSettingsPicker
        model={{ value: "claude-sonnet[200k]", label: "Sonnet 5.5", kind: "claude", models: catalog("1m"), onChange: vi.fn() }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    const panel = screen.getByRole("dialog", { name: "Model settings" });
    const opus = within(panel).getByRole("option", { name: "Opus 5.5" });
    const sonnet = within(panel).getByRole("option", { name: "Sonnet 5.5" });
    expect(opus).toHaveAttribute("aria-description", "Uses 1M context");
    expect(sonnet).toHaveAttribute("aria-description", "Uses 200k context");
    expect(sonnet).toHaveAttribute("aria-selected", "true");
    expect(sonnet).toHaveAttribute("tabindex", "0");
    expect(within(panel).getByRole("option", { name: "Sonnet 5.5 (200k context)" })).toHaveAttribute("tabindex", "-1");
  });
});
