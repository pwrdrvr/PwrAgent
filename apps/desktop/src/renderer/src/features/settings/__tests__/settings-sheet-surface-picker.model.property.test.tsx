// Model of who owns the keyboard while the Messaging Routes surface picker is
// open inside the Settings sheet. The sheet is a modal with a focus trap; the
// picker's panel is a non-modal dialog portalled to <body> that registers
// with the layer stack and tabs through. The promise, from
// apps/desktop/docs/accessibility.md:
//
// - While the panel is open, focus is in the panel. Tab walks its controls;
//   past either end the panel closes and focus moves on from the trigger.
// - Escape closes the topmost layer only: the panel, then the sheet.
// - Outside the panel, Tab cycles the sheet's controls and never leaves it.
//
// jsdom runs no sequential focus navigation and no mousedown focus, so
// `pressTab` and `press` below emulate Chromium's: a press on something that
// cannot take focus moves focus to <body> unless the press is prevented.
import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessagingSurfacePicker } from "../../../components/MessagingSurfacePicker";
import { pressEscape, pressKey, pressTab } from "../../../test/tab-walk";
import { SettingsSheet } from "../SettingsSheet";

afterEach(cleanup);

const options = [
  { value: "channel-a", label: "Orchard", kind: "channel" as const, detail: "C_ORCHARD" },
  { value: "channel-b", label: "Meadow", kind: "channel" as const, detail: "C_MEADOW" },
  { value: "dm", label: "Alex and Sam", kind: "dm" as const, detail: "D_FRIENDS" },
];

type Spot = "before" | "trigger" | "after" | "search" | "manual" | "body" | "elsewhere";

type Command =
  | { kind: "open" }
  | { kind: "tab"; shift: boolean }
  | { kind: "escape" }
  | { kind: "type"; query: string }
  | { kind: "arrow" }
  | { kind: "enter" }
  | { kind: "pressBlank"; where: "icon" | "heading" | "list" | "row" }
  | { kind: "pressOutside" };

type Scenario = { allowManual: boolean; commands: Command[] };

const command: fc.Arbitrary<Command> = fc.oneof(
  { arbitrary: fc.constant({ kind: "open" as const }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("tab" as const), shift: fc.boolean() }), weight: 6 },
  { arbitrary: fc.constant({ kind: "escape" as const }), weight: 2 },
  {
    arbitrary: fc.record({ kind: fc.constant("type" as const), query: fc.constantFrom("", "mea", "zzz") }),
    weight: 2,
  },
  { arbitrary: fc.constant({ kind: "arrow" as const }), weight: 1 },
  { arbitrary: fc.constant({ kind: "enter" as const }), weight: 1 },
  {
    arbitrary: fc.record({
      kind: fc.constant("pressBlank" as const),
      where: fc.constantFrom("icon" as const, "heading" as const, "list" as const, "row" as const),
    }),
    weight: 2,
  },
  { arbitrary: fc.constant({ kind: "pressOutside" as const }), weight: 1 },
);

const scenario: fc.Arbitrary<Scenario> = fc.record({
  allowManual: fc.boolean(),
  commands: fc.array(command, { minLength: 1, maxLength: 24, size: "max" }),
});

/** Chromium's mousedown default: focus the press's focusable ancestor, or
 *  drop focus to <body> when there is none. */
function press(target: Element): void {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  act(() => {
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
  });
  act(() => {
    target.dispatchEvent(event);
  });
  if (event.defaultPrevented) return;
  const focusable = target.closest<HTMLElement>("button,input,[tabindex]");
  act(() => {
    if (focusable) focusable.focus();
    else (document.activeElement as HTMLElement | null)?.blur();
  });
}

function matches(query: string): number {
  const q = query.trim().toLowerCase();
  return options.filter((option) => `${option.label} ${option.detail}`.toLowerCase().includes(q)).length;
}

function replay({ allowManual, commands }: Scenario): void {
  const onClose = vi.fn();
  const onChange = vi.fn();
  render(
    <SettingsSheet layerRef={createRef<HTMLDivElement>()} onClose={onClose}>
      <button type="button">Before</button>
      <MessagingSurfacePicker
        fieldLabel="Surface"
        value=""
        options={options}
        filterConversations
        allowManual={allowManual}
        onChange={onChange}
      />
      <button type="button">After</button>
    </SettingsSheet>,
  );
  const before = screen.getByRole("button", { name: "Before" });
  const after = screen.getByRole("button", { name: "After" });
  const trigger = screen.getByRole("button", { name: /^Surface: / });

  const spot = (): Spot => {
    const active = document.activeElement;
    if (active === null || active === document.body) return "body";
    if (active === before) return "before";
    if (active === after) return "after";
    if (active === trigger) return "trigger";
    if (active.getAttribute("role") === "combobox") return "search";
    if (active.textContent?.includes("Enter an ID manually")) return "manual";
    return "elsewhere";
  };
  const panel = () => screen.queryByRole("dialog", { name: "Surface" });

  // The model.
  let open = false;
  let focus: Spot = "before";
  let query = "";
  let closes = 0;
  let chosen = 0;
  const ring: Spot[] = ["before", "trigger", "after"];
  const step = (from: Spot, shift: boolean): Spot => {
    const at = ring.indexOf(from);
    // Focus outside the sheet's controls is pulled to the near edge.
    if (at === -1) return shift ? "after" : "before";
    return ring[(at + (shift ? ring.length - 1 : 1)) % ring.length]!;
  };

  act(() => before.focus());
  const check = (label: string) => {
    const actual = { label, open: panel() !== null, focus: spot(), closes: onClose.mock.calls.length, chosen: onChange.mock.calls.length };
    expect(actual).toEqual({ label, open, focus, closes, chosen });
    // The invariant the bug broke, stated on its own.
    if (actual.open) expect(panel()).toContainElement(document.activeElement as HTMLElement);
  };

  for (const [index, cmd] of commands.entries()) {
    const label = `${index}: ${JSON.stringify(cmd)}`;
    switch (cmd.kind) {
      case "open":
        if (open) continue; // A press on the trigger of an open picker closes it; "pressOutside" covers closing.
        act(() => trigger.focus());
        fireEvent.click(trigger);
        open = true;
        focus = "search";
        query = "";
        break;
      case "tab":
        pressTab({ shift: cmd.shift });
        if (open) {
          if (!cmd.shift && focus === "search" && allowManual) focus = "manual";
          else if (cmd.shift && focus === "manual") focus = "search";
          else {
            open = false;
            focus = cmd.shift ? "before" : "after";
          }
        } else {
          focus = step(focus, cmd.shift);
        }
        break;
      case "escape":
        pressEscape();
        if (open) {
          open = false;
          focus = "trigger";
        } else {
          closes += 1;
        }
        break;
      case "type":
        if (!open || focus !== "search") continue;
        fireEvent.change(screen.getByRole("combobox"), { target: { value: cmd.query } });
        query = cmd.query;
        break;
      case "arrow":
        if (!open || focus !== "search") continue;
        pressKey("ArrowDown");
        break;
      case "enter":
        if (!open || focus !== "search") continue;
        pressKey("Enter");
        if (matches(query) > 0) {
          open = false;
          focus = "trigger";
          chosen += 1;
        }
        break;
      case "pressBlank": {
        if (!open) continue;
        const target = cmd.where === "icon"
          ? document.querySelector(".messaging-surface-picker__panel .project-picker__search-icon")
          : cmd.where === "heading"
            ? document.querySelector(".messaging-surface-picker__panel .project-picker__section")
            : cmd.where === "list"
              ? screen.queryByRole("listbox")
              : document.querySelector(".messaging-surface-picker__panel [role='option'] .project-picker__row-name");
        if (target === null) continue; // No rows match the query.
        press(target);
        // A press inside the open panel keeps focus where it was.
        break;
      }
      case "pressOutside":
        press(before);
        open = false;
        focus = "before";
        break;
    }
    check(label);
  }
}

describe("keyboard ownership of the surface picker inside the Settings sheet", () => {
  // Shrunk counterexample: a press on the panel's search icon, which cannot
  // take focus, dropped focus to <body>. The next Tab found focus outside the
  // sheet and in no layer, so the trap pulled it to the sheet's first control
  // and the panel stayed open over the sheet.
  it("keeps focus in the panel after a press on its search icon", () => {
    replay({
      allowManual: true,
      commands: [{ kind: "open" }, { kind: "pressBlank", where: "icon" }, { kind: "tab", shift: false }],
    });
  });

  it("walks search, manual entry, then on past the trigger", () => {
    replay({
      allowManual: true,
      commands: [{ kind: "open" }, { kind: "tab", shift: false }, { kind: "tab", shift: false }, { kind: "tab", shift: false }],
    });
  });

  it("closes from the search field on Tab when it is the panel's only control", () => {
    replay({ allowManual: false, commands: [{ kind: "open" }, { kind: "tab", shift: false }, { kind: "escape" }] });
  });

  it("agrees with the model over generated sequences", () => {
    fc.assert(
      fc.property(scenario, (input) => {
        cleanup();
        replay(input);
      }),
      // A mounted tree per run, so five in CI. Searched locally at 1,000
      // runs with the count raised here; do not commit a larger one.
      { numRuns: 5 },
    );
  });
});
