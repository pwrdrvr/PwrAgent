import { describe, expect, it } from "vitest";
import { appCss, cssRuleBody } from "./css-rule-body";

/*
 * The rule: a composer menu has a height cap, so the rows past the cap scroll
 * inside it. The thread options menu set `overflow: visible`, and once the
 * controls a narrow composer folds into ⋮ made it taller than the cap, the
 * rows past it spilled out of the box's bottom, over the composer and off the
 * window.
 *
 * Asserted on the declarations, not through getComputedStyle: jsdom does not
 * expand the `overflow` shorthand into `overflow-y`, so it reports the base
 * rule's `auto` for a menu a later `overflow: visible` lets spill in Chromium.
 */

/** Classes on a composer menu's own box, the element that has the height cap. */
const MENU_CLASSES = ["composer-dropdown__menu", "composer-thread-options__menu"];

/** Every innermost rule in app.css whose selector list targets a menu box. */
function menuBoxRules(): { selector: string; body: string }[] {
  const rules: { selector: string; body: string }[] = [];
  for (const match of appCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectorList = match[1]!.replace(/\/\*[\s\S]*?\*\//g, "").trim();
    const targetsMenu = selectorList.split(",").some((selector) => {
      // The subject is the last compound; a menu class earlier in the selector
      // styles a row inside the menu, not the menu's own box.
      const subject = selector.trim().split(/\s+|>|\+|~/).filter(Boolean).at(-1) ?? "";
      return MENU_CLASSES.some((name) => new RegExp(`\\.${name}(?![\\w-])`).test(subject));
    });
    if (targetsMenu) rules.push({ selector: selectorList, body: match[2]! });
  }
  return rules;
}

describe("composer menu overflow", () => {
  it("caps the height of every composer menu and scrolls past it", () => {
    // The premise: the cap and the scrolling live on the shared menu rule.
    const base = cssRuleBody(".composer-dropdown__menu");
    expect(base).toMatch(/max-height:\s*min\(/);
    expect(base).toMatch(/overflow-y:\s*auto;/);
  });

  it("never lets a menu's own box overflow visibly", () => {
    const rules = menuBoxRules();
    // The scan reads the thread options menu's own rule.
    expect(rules.some((rule) => rule.selector === ".composer-thread-options__menu")).toBe(true);
    const spilling = rules
      .filter((rule) => /(?:^|[\s;])overflow(?:-y)?\s*:\s*visible/.test(rule.body))
      .map((rule) => rule.selector);
    expect(spilling).toEqual([]);
  });
});
