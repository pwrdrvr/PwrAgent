import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  resolveFactoryViewBarLayout,
  type FactoryViewBarLayout,
  type FactoryViewBarMeasurements,
} from "../factory-viewbar-layout";

/*
 * Rule: the view bar never keeps a layout its contents do not fit. The
 * stylesheet's width breakpoints pick a minimum; the resolver may only move
 * later (inline → stacked → split), and only when the parts measured on this
 * render would otherwise share pixels.
 */

const RANK: Record<FactoryViewBarLayout, number> = { inline: 0, stacked: 1, split: 2 };
const LAYOUTS: readonly FactoryViewBarLayout[] = ["inline", "stacked", "split"];

const width = (max: number) => fc.integer({ min: 0, max });

const measurements: fc.Arbitrary<FactoryViewBarMeasurements> = fc.record({
  contentWidth: width(1600),
  scopeMinWidth: width(240),
  tabsWidth: width(320),
  rightWidth: width(900),
  inlineGap: width(24),
  stackedGap: width(24),
  minimum: fc.constantFrom(...LAYOUTS),
});

function inlineWidth(input: FactoryViewBarMeasurements): number {
  return input.scopeMinWidth + input.inlineGap * 2 + input.tabsWidth + input.rightWidth;
}

function stackedWidth(input: FactoryViewBarMeasurements): number {
  return input.scopeMinWidth + input.stackedGap + input.rightWidth;
}

describe("resolveFactoryViewBarLayout", () => {
  it("never goes earlier than the stylesheet's minimum", () => {
    fc.assert(fc.property(measurements, (input) => {
      expect(RANK[resolveFactoryViewBarLayout(input)]).toBeGreaterThanOrEqual(RANK[input.minimum]);
    }));
  });

  it("keeps a row only when every part on it fits", () => {
    fc.assert(fc.property(measurements, (input) => {
      const layout = resolveFactoryViewBarLayout(input);
      if (layout === "inline") expect(inlineWidth(input)).toBeLessThanOrEqual(input.contentWidth);
      if (layout === "stacked") expect(stackedWidth(input)).toBeLessThanOrEqual(input.contentWidth);
    }));
  });

  it("moves later only when the earlier layout does not fit", () => {
    fc.assert(fc.property(measurements, (input) => {
      const layout = resolveFactoryViewBarLayout(input);
      if (RANK[layout] <= RANK[input.minimum]) return;
      if (layout === "stacked") expect(inlineWidth(input)).toBeGreaterThan(input.contentWidth);
      if (layout === "split") expect(stackedWidth(input)).toBeGreaterThan(input.contentWidth);
    }));
  });

  it("never moves earlier when the right cluster grows or the bar narrows", () => {
    fc.assert(fc.property(measurements, width(400), width(400), (input, grow, narrow) => {
      const before = resolveFactoryViewBarLayout(input);
      const after = resolveFactoryViewBarLayout({
        ...input,
        rightWidth: input.rightWidth + grow,
        contentWidth: Math.max(0, input.contentWidth - narrow),
      });
      expect(RANK[after]).toBeGreaterThanOrEqual(RANK[before]);
    }));
  });

  it("moves an extreme fleet strip off the tabs' row just above the compact breakpoint", () => {
    // Measured in Chromium at a 1121px window: scope 160, tabs 211, extreme
    // fleet 474 + Brief 65 + read status 192 + Help 28 with 8px gaps, in a
    // 1097px content box. The same parts fit inline at 1280px.
    const input: FactoryViewBarMeasurements = {
      contentWidth: 1097,
      scopeMinWidth: 160,
      tabsWidth: 211,
      rightWidth: 474 + 65 + 192 + 28 + 8 * 3,
      inlineGap: 12,
      stackedGap: 8,
      minimum: "inline",
    };
    expect(resolveFactoryViewBarLayout(input)).toBe("stacked");
    expect(resolveFactoryViewBarLayout({ ...input, contentWidth: 1256 })).toBe("inline");
  });

  it("checks a forced stacked row against its own width", () => {
    // Counterexample from review: inline fits but the stacked gap does not,
    // so a stacked minimum must fall through to split.
    expect(resolveFactoryViewBarLayout({
      contentWidth: 10,
      scopeMinWidth: 0,
      tabsWidth: 0,
      rightWidth: 0,
      inlineGap: 0,
      stackedGap: 11,
      minimum: "stacked",
    })).toBe("split");
  });
});
