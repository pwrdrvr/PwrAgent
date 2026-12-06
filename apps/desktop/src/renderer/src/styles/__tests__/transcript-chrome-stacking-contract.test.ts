import { describe, expect, it } from "vitest";

import { appCss, firstCssRuleBody } from "./css-rule-body";

/**
 * The transcript's chrome (the scroll fades and the "Jump to latest message"
 * button) and the locked-thread dim sit beside `.transcript-list__items`, not
 * inside it. Rows inside the scroller declare their own z-index: pinned
 * activity headers carry an always-opaque surface at 4–6, and sticky
 * Markdown table headers at 3–4. If the scroller is not its own stacking
 * context, those values compete with the chrome's directly, and an expanded
 * "Turn usage" header at the bottom of the transcript painted its surface
 * over the top of the jump button.
 *
 * The rule: every z-index inside the scroller is local to it. jsdom performs
 * no stacking, so this pins the declarations that produce it and models the
 * consequence: with no isolation, any positive z-index inside the scroller
 * that reaches the chrome's is an overlap.
 */
function zIndexOf(body: string): number | undefined {
  const match = /z-index:\s*(-?\d+);/.exec(body);
  return match ? Number(match[1]) : undefined;
}

function scrollerEstablishesStackingContext(): boolean {
  const body = firstCssRuleBody(".transcript-list__items");
  if (/isolation:\s*isolate;/.test(body)) return true;
  const positioned = /position:\s*(relative|absolute|fixed|sticky);/.test(body);
  return positioned && zIndexOf(body) !== undefined;
}

/** Every top-level rule scoped under the scroller that declares a z-index. */
function zIndexedRulesInsideScroller(): Array<{ selector: string; zIndex: number }> {
  const rules: Array<{ selector: string; zIndex: number }> = [];
  for (const match of appCss.matchAll(/(?:^|\n)([^\n{}@/][^{}]*?)\s*\{([^{}]*)\}/g)) {
    const selector = match[1]!.trim();
    const zIndex = zIndexOf(match[2]!);
    if (zIndex === undefined || zIndex <= 0) continue;
    if (!/\.transcript-list__items\s/.test(selector)) continue;
    rules.push({ selector, zIndex });
  }
  return rules;
}

describe("transcript chrome stacking contract", () => {
  it("keeps every z-index inside the scroller below the fades and the jump button", () => {
    const button = zIndexOf(firstCssRuleBody(".transcript-list__scroll-bottom"))!;
    const fade = zIndexOf(firstCssRuleBody(".transcript-list__fade"))!;
    expect(button, "the jump button must stay above the bottom fade").toBeGreaterThan(fade);

    const inside = zIndexedRulesInsideScroller();
    // The pinned activity headers are the rows that covered the button; if the
    // scan stops finding them, it has stopped scanning the right rules.
    expect(inside.length).toBeGreaterThan(0);

    if (scrollerEstablishesStackingContext()) return;
    const covering = inside.filter((rule) => rule.zIndex >= fade);
    expect(
      covering.map((rule) => `${rule.selector} (z-index ${rule.zIndex})`),
      "rows inside an unisolated scroller paint over the transcript chrome",
    ).toEqual([]);
  });

  it("isolates the scroller so its rows never outrank chrome or the lock layer beside it", () => {
    expect(scrollerEstablishesStackingContext()).toBe(true);
  });
});
