import { describe, expect, it } from "vitest";

import { appCss, firstCssRuleBody } from "./css-rule-body";

/**
 * The transcript's chrome (the scroll fades and the "Jump to latest message"
 * button) sits beside `.transcript-list__items`, and the scroller is not its
 * own stacking context. Rows inside it that pin (expanded activity headers
 * with an opaque surface, sticky Markdown table headers) declare z-indexes in
 * that shared context so they ride above the fades, which would otherwise
 * wash out a header pinned at the scrollport's top edge. The button must then
 * outrank every one of them: at z-index 3 an expanded "Turn usage" header (5)
 * resting at the bottom of the transcript painted over its top half.
 *
 * The order is: fades < every pinned row < jump button. jsdom performs no
 * stacking, so this pins the declarations that produce it.
 */
const cssWithoutComments = appCss.replace(/\/\*[\s\S]*?\*\//g, "");

function zIndexOf(body: string): number | undefined {
  const match = /z-index:\s*(-?\d+)\s*;/.exec(body.replace(/\/\*[\s\S]*?\*\//g, ""));
  return match ? Number(match[1]) : undefined;
}

function declaredZIndex(selector: string): number {
  const zIndex = zIndexOf(firstCssRuleBody(selector));
  if (zIndex === undefined) throw new Error(`Expected ${selector} to declare a z-index`);
  return zIndex;
}

/**
 * Every rule that renders inside the scroller and declares a positive z-index:
 * transcript rows scoped under `.transcript-list__items`, and Markdown blocks
 * (the transcript renders assistant Markdown, including sticky table headers).
 */
function zIndexedRulesInsideScroller(): Array<{ selector: string; zIndex: number }> {
  const rules: Array<{ selector: string; zIndex: number }> = [];
  for (const match of cssWithoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1]!.trim().replace(/\s+/g, " ");
    if (selector.startsWith("@")) continue;
    const zIndex = zIndexOf(match[2]!);
    if (zIndex === undefined || zIndex <= 0) continue;
    if (!/\.transcript-list__items\s|\.thread-markdown__/.test(selector)) continue;
    rules.push({ selector, zIndex });
  }
  return rules;
}

describe("transcript chrome stacking contract", () => {
  it("leaves the scroller in the column's stacking context so pinned rows ride above the fades", () => {
    const scroller = firstCssRuleBody(".transcript-list__items").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(scroller).not.toMatch(/isolation:\s*isolate/);
    expect(zIndexOf(scroller)).toBeUndefined();

    const fade = declaredZIndex(".transcript-list__fade");
    expect(
      declaredZIndex(".thread-markdown__table-wrap[data-sticky-header=\"true\"]"),
      "a sticky table header pins at the scrollport's top edge, under the top fade's band",
    ).toBeGreaterThan(fade);
  });

  it("stacks the jump button above the fades and every row that renders inside the scroller", () => {
    const button = declaredZIndex(".transcript-list__scroll-bottom");
    expect(button, "the jump button must stay above the bottom fade").toBeGreaterThan(
      declaredZIndex(".transcript-list__fade"),
    );

    const inside = zIndexedRulesInsideScroller();
    // The pinned activity headers and sticky table headers are what this
    // guards; if the scan stops finding them, it has stopped scanning the
    // right rules.
    expect(inside.map((rule) => rule.selector).join("\n")).toContain(".transcript-activity__header");
    expect(inside.map((rule) => rule.selector).join("\n")).toContain(".thread-markdown__th");

    const covering = inside.filter((rule) => rule.zIndex >= button);
    expect(
      covering.map((rule) => `${rule.selector} (z-index ${rule.zIndex})`),
      "rows inside the scroller that paint over the jump button",
    ).toEqual([]);
  });
});
