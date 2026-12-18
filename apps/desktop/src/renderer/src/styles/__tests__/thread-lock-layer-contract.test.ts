import { describe, expect, it } from "vitest";

import { appCss, firstCssRuleBody } from "./css-rule-body";

/**
 * Pins the stacking and dimming contract for a locked thread column.
 *
 * The transcript and composer dim behind `.thread-lock-layer`, while the
 * column's own overlays (`.thread-todo-stack`, `.thread-find`) stay undimmed
 * above `.thread-lock-layer` so the operator can read/dispatch to-do cards
 * (such as a handoff to a new thread) and search the transcript without a
 * translucent overlay bleeding the lock card through. jsdom performs no layout
 * or stacking, so this suite pins the declarations.
 */
function zIndex(selector: string): number {
  const match = /z-index:\s*(-?\d+);/.exec(firstCssRuleBody(selector));
  if (!match) throw new Error(`Expected ${selector} to declare a z-index`);
  return Number(match[1]);
}

describe("thread lock layer contract", () => {
  it("stacks the column's overlays above the lock layer, and the lock layer above transcript chrome", () => {
    const lock = zIndex(".thread-lock-layer");
    expect(lock, "lock layer must stay above transcript chrome").toBeGreaterThan(
      zIndex(".transcript-list__scroll-bottom"),
    );
    for (const overlay of [".thread-todo-stack", ".thread-find"]) {
      expect(zIndex(overlay), `${overlay} must stack above the lock layer`).toBeGreaterThan(lock);
    }
  });

  it("excludes the column's overlays from locked-thread dimming so they stay opaque above the lock card", () => {
    const dimSelectorMatch = /^\.thread-view__primary--locked\s*>\s*[^\n]+/m.exec(appCss);
    expect(dimSelectorMatch, "Expected locked-thread dim selector in app.css").not.toBeNull();
    const dimSelector = dimSelectorMatch![0];
    for (const overlay of [".thread-todo-stack", ".thread-find"]) {
      expect(dimSelector, `${overlay} must be excluded from locked-thread dimming`).toContain(
        `:not(${overlay})`,
      );
    }
  });

  it("isolates a locked column so its overlays and lock layer stay under the context rail", () => {
    // Without the isolation, the column's overlays (29, 30) outrank the
    // sibling `.context-rail` (10) and would cover its flyout.
    expect(firstCssRuleBody(".thread-view__primary--locked")).toMatch(/isolation:\s*isolate;/);
  });
});
