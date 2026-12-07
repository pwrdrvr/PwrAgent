import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cssWithOnlyProperties } from "./css-property-cascade";

// The rule: a dense menu's rows stack with no gap, so a focused row's ring is
// drawn inside the row. Drawn 2px outside it, the ring painted over the rows
// above and below, in both focus states the shared option rule rings.
const RING_PROPERTIES = ["outline", "outline-offset"];

const ringCss = cssWithOnlyProperties(
  readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../app.css"), "utf8"),
  RING_PROPERTIES,
);

/**
 * jsdom matches `:focus-visible` on every programmatic focus. A pointer focus
 * (a clicked row, or the row the menu focuses when the pointer opened it)
 * matches `:focus` alone, so model it by making `:focus-visible` match nothing.
 */
const FOCUS_STATES = {
  keyboard: ringCss,
  pointer: ringCss.replaceAll(":focus-visible", ".never-matches"),
} as const;

afterEach(() => {
  document.head.querySelectorAll("style[data-focus-ring-test]").forEach((node) => node.remove());
  document.body.replaceChildren();
});

function focusedRow(menuClass: string, focus: keyof typeof FOCUS_STATES): HTMLButtonElement {
  const style = document.createElement("style");
  style.dataset.focusRingTest = "";
  style.textContent = FOCUS_STATES[focus];
  document.head.append(style);
  const menu = document.createElement("div");
  menu.className = menuClass;
  const rows = ["First", "Second", "Third"].map((label) => {
    const row = document.createElement("button");
    row.className = "composer-dropdown__option";
    row.textContent = label;
    menu.append(row);
    return row;
  });
  document.body.append(menu);
  rows[1]!.focus();
  expect(document.activeElement).toBe(rows[1]);
  return rows[1]!;
}

describe("composer menu row focus ring", () => {
  // Each menu's own class list. Density is the menu's class, so a dense
  // `ComposerDropdown` renders the same `--dense` menu the Run split does.
  const THREAD_OPTIONS = "composer-dropdown__menu composer-dropdown__menu--dense composer-thread-options__menu";
  const RUN_SPLIT = "composer-dropdown__menu composer-dropdown__menu--dense composer-run__menu";
  const DENSE = "composer-dropdown__menu composer-dropdown__menu--dense";
  // A picker dropdown's rows (Machine, Skill profile, Service tier) stack
  // with no gap too. Found by the local Chromium menu-layout search: with
  // the shared +2px ring, a focused picker row painted over its neighbours.
  const PICKER = "composer-dropdown__menu";
  it.each([
    { name: "thread options menu", menuClass: THREAD_OPTIONS, focus: "keyboard" },
    { name: "thread options menu", menuClass: THREAD_OPTIONS, focus: "pointer" },
    { name: "Run split menu", menuClass: RUN_SPLIT, focus: "keyboard" },
    { name: "Run split menu", menuClass: RUN_SPLIT, focus: "pointer" },
    { name: "dense dropdown", menuClass: DENSE, focus: "keyboard" },
    { name: "dense dropdown", menuClass: DENSE, focus: "pointer" },
    { name: "picker dropdown", menuClass: PICKER, focus: "keyboard" },
    { name: "picker dropdown", menuClass: PICKER, focus: "pointer" },
  ] as const)("stays inside the focused row in the $name ($focus focus)", ({ menuClass, focus }) => {
    const row = focusedRow(menuClass, focus);
    expect(Number.parseFloat(getComputedStyle(row).outlineOffset)).toBeLessThanOrEqual(-2);
  });

  it("still rings a focused option outside a menu", () => {
    // The inset is scoped to menus, whose rows touch: an option drawn
    // anywhere else keeps the shared ring.
    const holder = "composer-dropdown";
    const row = focusedRow(holder, "pointer");
    expect(getComputedStyle(row).outlineOffset).toBe("2px");
  });
});
