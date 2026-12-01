import { describe, expect, it } from "vitest";
import { appCss, cssRuleBody } from "./css-rule-body";

/*
 * The rule: a composer popover has a height cap, so the rows past the cap stay
 * inside it (they scroll, or an inner list does). The thread options menu set
 * `overflow: visible`, and once the controls a narrow composer folds into ⋮
 * made it taller than the cap, the rows past it spilled out of the box's
 * bottom, over the composer and off the window.
 *
 * Asserted on the declarations, not through getComputedStyle: jsdom does not
 * expand the `overflow` shorthand into `overflow-y`, so it reports the base
 * rule's `auto` for a menu a later `overflow: visible` lets spill in Chromium.
 */

/** Classes on a composer popover's own box, the element with the height cap. */
const POPOVER_CLASSES = [
  "composer-dropdown__menu",
  "composer-thread-options__menu",
  "branch-picker__menu",
  "reference-picker__pop",
];

/** `overflow-y` values that let content paint past the box: `visible` and
 *  the CSS-wide keywords that resolve to it (its initial value). */
const SPILLING_VALUES = new Set(["visible", "initial", "unset", "revert", "revert-layer"]);

type Rule = { selector: string; body: string };

/** Every innermost rule in app.css whose selector list targets a popover box. */
function popoverBoxRules(): Rule[] {
  const rules: Rule[] = [];
  for (const match of appCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectorList = match[1]!.replace(/\/\*[\s\S]*?\*\//g, "").trim();
    const targetsPopover = selectorList.split(",").some((selector) => {
      // The subject is the last compound; a popover class earlier in the
      // selector styles something inside the box, not the box itself, and a
      // pseudo-element is painted by the box rather than being it.
      const subject = selector.trim().split(/\s+|>|\+|~/).filter(Boolean).at(-1) ?? "";
      if (/::?(?:before|after|marker|placeholder|backdrop|selection)\b/.test(subject)) return false;
      return POPOVER_CLASSES.some((name) => new RegExp(`\\.${name}(?![\\w-])`).test(subject));
    });
    if (targetsPopover) rules.push({ selector: selectorList, body: match[2]! });
  }
  return rules;
}

/** The y-axis overflow each `overflow` / `overflow-y` declaration in a body sets. */
function declaredOverflowY(body: string): string[] {
  const values: string[] = [];
  for (const declaration of body.replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
    const match = /^\s*(overflow|overflow-y)\s*:\s*([^!]+?)\s*(?:!important)?\s*$/.exec(declaration);
    if (!match) continue;
    const parts = match[2]!.trim().split(/\s+/);
    // `overflow: <x> <y>`; a single value sets both axes.
    values.push(match[1] === "overflow" ? (parts[1] ?? parts[0]!) : parts[0]!);
  }
  return values;
}

describe("composer menu overflow", () => {
  it("caps the height of every composer menu and scrolls past it", () => {
    // The premise: the cap and the scrolling live on the shared menu rule.
    const base = cssRuleBody(".composer-dropdown__menu");
    expect(base).toMatch(/max-height:\s*min\(/);
    expect(declaredOverflowY(base)).toEqual(["auto"]);
  });

  it("reads the y axis of every overflow declaration form", () => {
    expect(declaredOverflowY("overflow: visible;")).toEqual(["visible"]);
    expect(declaredOverflowY("overflow: visible auto;")).toEqual(["auto"]);
    expect(declaredOverflowY("overflow: clip visible;")).toEqual(["visible"]);
    expect(declaredOverflowY("overflow-y: unset !important;")).toEqual(["unset"]);
    expect(declaredOverflowY("overflow-x: visible; overflow-wrap: anywhere;")).toEqual([]);
  });

  it("never lets a popover's own box overflow visibly", () => {
    const rules = popoverBoxRules();
    // The scan reads the thread options menu's own rule.
    expect(rules.some((rule) => rule.selector === ".composer-thread-options__menu")).toBe(true);
    const spilling = rules
      .filter((rule) => declaredOverflowY(rule.body).some((value) => SPILLING_VALUES.has(value)))
      .map((rule) => rule.selector);
    expect(spilling).toEqual([]);
  });
});
