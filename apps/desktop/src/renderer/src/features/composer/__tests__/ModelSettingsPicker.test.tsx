import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import type { CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaybreakIndicator } from "../../DaybreakIndicator";
import { ModelSettingsPicker, type ModelSettingsSearchEntry } from "../ModelSettingsPicker";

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
  it("bounds sidebar catalog reads across rows and refreshes", () => {
    let reads = 0;
    const size = 32;
    const count = 16;
    const rows = (daybreakAvailability: "available" | "enrollmentRequired") => {
      const models = Array.from({ length: size }, (_, index) => ({
        get id() { reads++; return String(index); },
        availableAccessPrograms: { cyber: ["daybreakBlue" as const], daybreakAvailability },
      }));
      return <>{Array.from({ length: count }, (_, index) => (
        <DaybreakIndicator key={index} compact model={String(size - 1)} program="daybreakBlue" models={models} />
      ))}</>;
    };
    const view = render(rows("available"));
    expect(view.container.childElementCount).toBe(count);
    view.rerender(rows("enrollmentRequired"));
    expect(view.container).toBeEmptyDOMElement();
    // Each snapshot gets one index pass plus constant work per row.
    expect(reads).toBeLessThanOrEqual(2 * (size + 3 * count));
  });

  // Codex names no programs until it has fetched the account's catalog. The
  // thread still requests its saved program then, so the mark must not vanish.
  it.each([true, false])("withdraws the saved indicator only when the owner refuses access (compact %s)", (compact) => {
    const indicator = (daybreakAvailability?: "available" | "enrollmentRequired" | "default") => (
      <DaybreakIndicator compact={compact} model="a" program="daybreakBlue" models={[{
        id: "a", availableAccessPrograms: { cyber: ["standard", "daybreakBlue"], daybreakAvailability },
      }]} />
    );
    const view = render(indicator("available"));
    expect(screen.getByRole("img", { name: "Daybreak Blue on" })).toBeInTheDocument();
    view.rerender(indicator("enrollmentRequired"));
    expect(view.container).toBeEmptyDOMElement();
    for (const unknown of [undefined, "default"] as const) {
      view.rerender(indicator(unknown));
      expect(screen.getByRole("img", { name: "Daybreak Blue on" })).toBeInTheDocument();
    }
    view.rerender(<DaybreakIndicator compact={compact} model="a" program="daybreakBlue" />);
    expect(view.container).toBeEmptyDOMElement();
  });

  it("keeps an unconfirmed saved program visible and lets it be turned off, but never offers another", () => {
    const onSelect = vi.fn();
    const onReset = vi.fn();
    const picker = (program?: CyberAccessProgram) => (
      <ModelSettingsPicker model={{
        value: "a", label: "Model A", kind: "codex", cyber: { program, onSelect, onReset }, onChange: vi.fn(),
        models: [{ id: "a", label: "Model A" }],
      }} />
    );
    const view = render(picker("daybreakBlue"));
    fireEvent.click(screen.getByRole("button", { name: /^Model settings.*Daybreak Blue on/ }));
    const toggle = screen.getByRole("button", { name: "Daybreak Blue" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).toHaveAttribute("aria-description", expect.stringContaining("hasn’t confirmed"));
    expect(screen.queryByRole("button", { name: "Daybreak Red" })).toBeNull();
    fireEvent.click(toggle);
    expect(onReset).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
    view.rerender(picker());
    expect(screen.queryByRole("button", { name: /Daybreak/ })).toBeNull();
  });

  it.each(["enrollmentRequired", "unavailableForModel"] as const)(
    "removes all access hints on a %s refresh, including stale saved choices",
    (availability) => {
      const onSelect = vi.fn();
      const picker = (daybreakAvailability: typeof availability | "available") => (
        <ModelSettingsPicker model={{
          value: "a", label: "Model A", kind: "codex", cyber: { program: "daybreakBlue", onSelect }, onChange: vi.fn(),
          models: ["a", "b"].map((id) => ({
            id, label: id, availableAccessPrograms: { cyber: ["standard", "daybreakBlue"], daybreakAvailability },
          })),
        }} />
      );
      const view = render(picker("available"));
      fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
      expect(screen.getByRole("button", { name: "Daybreak Blue" })).toBeInTheDocument();
      view.rerender(picker(availability));
      expect(document.body.innerHTML).not.toMatch(/daybreak|cyber|trusted access|data-program|access-tag|toggle-hint/i);
      expect(document.querySelector(".model-settings__toggles")).toBeNull();
      expect(onSelect).not.toHaveBeenCalled();
    },
  );

  it.each(["daybreakBlue", "daybreakRed"] as const)("makes %s discoverable without implicitly enabling it", (program) => {
    const onSelect = vi.fn();
    const onChange = vi.fn();
    const label = program === "daybreakBlue" ? "Daybreak Blue" : "Daybreak Red";
    render(
      <ModelSettingsPicker model={{
        value: "gpt-6.2-sol", label: "Current", kind: "codex", cyber: { onSelect }, onChange,
        models: [
          { id: "gpt-6.2-sol", label: "Current", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard"] } },
          { id: "gpt-6-sol", label: "Older", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard", program] } },
        ],
      }} />
    );
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Other/ }));
    expect(screen.getByRole("img", { name: label })).toBeInTheDocument();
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
          { id: "gpt-6.2-sol", label: "Current", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard"] } },
          { id: "gpt-6-sol", label: "Older", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard", "daybreakBlue", "daybreakRed"] } },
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
          { id: "gpt-6.2-sol", label: "Current", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard"] } },
          { id: "gpt-6-sol", label: "Older", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard", "daybreakBlue", "daybreakRed"] } },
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
          { id: "gpt-6-sol", label: "Older", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard", "daybreakBlue"] } },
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
          { id: "astra", current: true, availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard"] } },
          { id: "sol", current: true, availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard", "daybreakBlue"] } },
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
    const blue = () => screen.getByRole("button", { name: "Daybreak Blue" });
    const choose = (name: string) => fireEvent.click(screen.getByRole("option", { name: new RegExp(name) }));
    choose("sol");
    expect(blue()).toHaveAttribute("aria-pressed", "false");
    expect(selected).not.toHaveBeenCalled();
    fireEvent.click(blue());
    expect(blue()).toHaveAttribute("aria-pressed", "true");
    choose("astra");
    expect(screen.getByRole("status")).toHaveTextContent("Daybreak Blue off for astra");
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
    choose("sol");
    expect(blue()).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("status")).toBeNull();
    expect(selected.mock.calls).toEqual([["daybreakBlue"], ["standard"]]);
    fireEvent.click(blue());
    choose("astra");
    expect(screen.queryByRole("button", { name: "Daybreak Blue" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(blue()).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the existing picker for a standard-only account", () => {
    render(
      <ModelSettingsPicker model={{
        value: "sol", label: "Sol", kind: "codex", cyber: { onSelect: vi.fn() }, onChange: vi.fn(),
        models: [{ id: "sol", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard"] } }],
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
 * the provider rail. The tab shows the current setting first, with its
 * effort right under it. Any provider row, the chosen one's included,
 * opens that provider's editor.
 */
describe("ModelSettingsPicker Recent tab", () => {
  type Setting = { provider: "codex" | "claude"; model: string; effort: string };
  const LABELS = { codex: "OpenAI", claude: "Claude" } as const;
  const MODELS = {
    codex: [{ id: "sol", label: "GPT-6.1-Sol" }],
    claude: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5.5" }],
  } as const;
  const SEARCH: ModelSettingsSearchEntry[] = [
    { key: "c-sol", provider: "OpenAI", providerValue: "codex", model: "GPT-6.1-Sol", modelValue: "sol" },
    { key: "a-opus", provider: "Claude", providerValue: "claude", model: "Opus 5.5", modelValue: "opus" },
    { key: "a-sonnet", provider: "Claude", providerValue: "claude", model: "Sonnet 5.5", modelValue: "sonnet" },
  ];

  function renderWithRecents(startOpen: boolean) {
    const onPickRecent = vi.fn();
    const onProvider = vi.fn();
    const onEffort = vi.fn();
    const onSearchPick = vi.fn();
    const recent: Setting = { provider: "codex", model: "sol", effort: "high" };
    function Host() {
      const [setting, setSetting] = useState<Setting>({ provider: "claude", model: "opus", effort: "low" });
      const label = (value: Setting) => MODELS[value.provider].find((entry) => entry.id === value.model)!.label;
      return (
        <ModelSettingsPicker
          provider={{
            label: LABELS[setting.provider],
            showInPill: true,
            choices: {
              options: [{ value: "codex", label: "OpenAI" }, { value: "claude", label: "Claude", description: "Runs on Claude Code" }],
              value: setting.provider,
              onChange: onProvider,
            },
          }}
          model={{
            value: setting.model, label: label(setting), kind: setting.provider,
            models: MODELS[setting.provider],
            onChange: () => undefined,
          }}
          effort={{
            stops: ["low", "medium", "high"],
            value: setting.effort,
            onChange: (effort) => {
              onEffort(effort);
              setSetting((current) => ({ ...current, effort }));
            },
          }}
          recents={{
            startOpen,
            label: "Recent settings",
            sections: [{ rows: [{
              key: "r", provider: "OpenAI", model: "GPT-6.1-Sol", effort: "high", effortStops: ["low", "medium", "high"],
              speed: "ultrafast",
              selected: setting.provider === recent.provider && setting.model === recent.model && setting.effort === recent.effort,
              onPick: () => {
                onPickRecent();
                setSetting(recent);
              },
            }] }],
          }}
          search={{
            entries: () => SEARCH,
            onPick: (entry) => {
              onSearchPick(entry.key);
              setSetting({ provider: entry.providerValue as Setting["provider"], model: entry.modelValue, effort: "medium" });
            },
          }}
        />
      );
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
    return { panel: screen.getByRole("dialog", { name: "Model settings" }), onPickRecent, onProvider, onEffort, onSearchPick };
  }
  const current = (panel: HTMLElement) => within(panel).getByRole("region", { name: "Current" });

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

  it("shows the current setting with its effort on the Recent tab, so effort changes there", () => {
    const { panel, onEffort } = renderWithRecents(true);
    expect(current(panel)).toHaveTextContent("Claude · Opus 5.5");
    const slider = within(current(panel)).getByRole("slider", { name: "Effort" });
    expect(slider).toHaveAttribute("aria-valuetext", "low");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onEffort).toHaveBeenCalledWith("medium");
    expect(within(panel).getByRole("button", { name: "Recent" })).toHaveAttribute("aria-pressed", "true");
  });

  it("makes a picked recent setting Current and keeps the panel open on it", () => {
    const { panel, onPickRecent, onProvider, onEffort } = renderWithRecents(true);
    fireEvent.click(within(panel).getByRole("option", { name: /^OpenAI, GPT-6.1-Sol/ }));
    expect(onPickRecent).toHaveBeenCalledTimes(1);
    expect(onProvider).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Model settings" })).toBe(panel);
    expect(current(panel)).toHaveTextContent("OpenAI · GPT-6.1-Sol");
    // Clicking the row that is already the setting applies nothing again.
    fireEvent.click(within(panel).getByRole("option", { name: /^OpenAI, GPT-6.1-Sol/ }));
    expect(onPickRecent).toHaveBeenCalledTimes(1);
    // The row's effort is one more click away: high to medium.
    const slider = within(current(panel)).getByRole("slider", { name: "Effort" });
    expect(slider).toHaveAttribute("aria-valuetext", "high");
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(onEffort).toHaveBeenLastCalledWith("medium");
  });

  it("opens on the editor when the host does not ask for Recent", () => {
    const { panel } = renderWithRecents(false);
    expect(within(panel).getByRole("button", { name: "Recent" })).toHaveAttribute("aria-pressed", "false");
    expect(within(panel).getByRole("listbox", { name: "Model" })).toBeTruthy();
  });

  it("moves a provider's details into its rail row's tooltip", () => {
    const { panel } = renderWithRecents(true);
    const claude = within(panel).getByRole("option", { name: "Claude" });
    expect(claude).toHaveAttribute("data-tooltip", "Runs on Claude Code");
    expect(claude).not.toHaveTextContent("Runs on Claude Code");
  });

  it("searches every provider's models and the recent rows, and a match opens its provider's editor", () => {
    const { panel, onSearchPick } = renderWithRecents(true);
    const field = within(panel).getByRole("textbox", { name: "Search models" });
    fireEvent.change(field, { target: { value: "sol" } });
    const results = within(panel).getByRole("listbox", { name: "Search results" });
    expect(within(results).getAllByRole("option").map((row) => row.getAttribute("aria-label"))).toEqual([
      "OpenAI, GPT-6.1-Sol",
      "OpenAI, GPT-6.1-Sol, high effort, Ultrafast",
    ]);
    expect(within(panel).getByRole("button", { name: "Recent" })).toHaveAttribute("aria-pressed", "false");

    fireEvent.change(field, { target: { value: "nothing like it" } });
    expect(within(panel).getByRole("status")).toHaveTextContent("No models match");

    fireEvent.change(field, { target: { value: "claude sonnet" } });
    fireEvent.click(within(panel).getByRole("option", { name: "Claude, Sonnet 5.5" }));
    expect(onSearchPick).toHaveBeenCalledWith("a-sonnet");
    expect(field).toHaveValue("");
    expect(within(within(panel).getByRole("listbox", { name: "Model" })).getByRole("option", { name: "Sonnet 5.5" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("makes a Recent match Current on the Recent tab, and applies the chosen one nothing again", () => {
    // Regression: a Recent match applied but left the results up, with its
    // effort out of reach, and the chosen one applied itself again.
    const { panel, onPickRecent } = renderWithRecents(true);
    const field = within(panel).getByRole("textbox", { name: "Search models" });
    fireEvent.change(field, { target: { value: "sol" } });
    fireEvent.click(within(panel).getByRole("option", { name: "OpenAI, GPT-6.1-Sol, high effort, Ultrafast" }));
    expect(onPickRecent).toHaveBeenCalledTimes(1);
    expect(field).toHaveValue("");
    expect(within(panel).getByRole("button", { name: "Recent" })).toHaveAttribute("aria-pressed", "true");
    expect(current(panel)).toHaveTextContent("OpenAI · GPT-6.1-Sol");
    expect(within(current(panel)).getByRole("slider", { name: "Effort" })).toHaveAttribute("aria-valuetext", "high");

    fireEvent.change(field, { target: { value: "sol" } });
    fireEvent.click(within(panel).getByRole("option", { name: "OpenAI, GPT-6.1-Sol, high effort, Ultrafast" }));
    expect(onPickRecent).toHaveBeenCalledTimes(1);
    expect(field).toHaveValue("");
    expect(current(panel)).toBeTruthy();
  });

  it("clears the search when a tab is chosen, and returns to that tab", () => {
    const { panel } = renderWithRecents(true);
    const field = within(panel).getByRole("textbox", { name: "Search models" });
    fireEvent.change(field, { target: { value: "opus" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Recent" }));
    expect(field).toHaveValue("");
    expect(current(panel)).toBeTruthy();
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
describe("ModelSettingsPicker provider rail names", () => {
  // Every case: the name cut short or not, with details or without, and
  // the provider able to run or dimmed.
  it.each([false, true].flatMap((cut) => [false, true].flatMap((details) =>
    [false, true].map((unavailable) => ({ cut, details, unavailable })))))(
    "names a cut provider in its tooltip and only then %j",
    ({ cut, details, unavailable }) => {
      const label = "Workstation llama.cpp Qwen3 Coder";
      const measured = (node: HTMLElement, cutWidth: number, wholeWidth: number) =>
        node.classList.contains("model-settings__option-label") && node.textContent === label && cut
          ? cutWidth : wholeWidth;
      vi.spyOn(HTMLElement.prototype, "scrollWidth", "get")
        .mockImplementation(function (this: HTMLElement) { return measured(this, 221, 80); });
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get")
        .mockImplementation(function (this: HTMLElement) { return measured(this, 87, 80); });
      render(<ModelSettingsPicker
        provider={{
          label,
          choices: {
            options: [
              { value: "codex", label: "OpenAI" },
              {
                value: "workstation",
                label,
                ...(details ? { description: "Runs on Codex · 1 model" } : {}),
                ...(unavailable ? { unavailable: true } : {}),
              },
            ],
            value: "codex",
            onChange: vi.fn(),
          },
        }}
        model={{ value: "sol", label: "Sol", kind: "codex", models: [], onChange: vi.fn() }}
      />);
      fireEvent.click(screen.getByRole("button", { name: /^Model settings/ }));
      const row = within(screen.getByRole("listbox", { name: "Provider" })).getByRole("option", { name: label });
      const tooltip = cut
        ? [label, details ? "Runs on Codex · 1 model" : undefined].filter(Boolean).join(" — ")
        : details ? "Runs on Codex · 1 model" : null;
      expect(row.getAttribute("data-tooltip")).toBe(tooltip);
      expect(row.classList.contains("tooltip-target")).toBe(tooltip !== null);
      // A screen reader already hears the whole name; it gets the details only.
      expect(row.getAttribute("aria-description")).toBe(details ? "Runs on Codex · 1 model" : null);
      expect(row).not.toHaveTextContent("Runs on Codex");
      expect(row.classList.contains("is-unavailable")).toBe(unavailable);
      expect(screen.queryByRole("button", { name: "Unavailable" })).toBeNull();
    },
  );
});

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
