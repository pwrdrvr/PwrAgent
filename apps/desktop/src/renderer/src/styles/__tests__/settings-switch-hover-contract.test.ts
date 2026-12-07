import { describe, expect, it } from "vitest";
import { appStyleRules } from "./css-style-rules";

/**
 * A Settings switch answers the pointer with a neutral border lift.
 *
 * `.settings-switch:hover` used to share a rule with `:focus-visible`. #4261
 * inserted the enterprise host-list divider between the two selectors, so the
 * switch's hover painted that divider's `--border-subtle` top border: the
 * colour the switch already had. Every `SettingsSwitch` (Settings, the
 * PwrAgent MCPs panel, automations) showed nothing on hover.
 */
const HOVER = /^\.settings-switch(?:[.:][\w-]+|:not\([^)]*\))*:hover/;

const hoverRules = appStyleRules.filter((rule) => rule.selectors.some((selector) => HOVER.test(selector)));

describe("settings switch hover", () => {
  it("is never grouped with a selector that paints something other than the switch", () => {
    expect(hoverRules.length).toBeGreaterThan(0);
    for (const rule of hoverRules) {
      for (const selector of rule.selectors) {
        expect(selector, rule.selectors.join(", ")).toMatch(/^\.settings-switch(?![\w-])/);
      }
    }
  });

  it("lifts the border to --border-strong on a switch that can be pressed", () => {
    const lift = hoverRules.find((rule) =>
      rule.selectors.some(
        (selector) => selector.includes(":not(:disabled)") && selector.includes(":not(.is-locked)"),
      ));
    expect(lift?.body).toMatch(/border-color:\s*var\(--border-strong\)/);
  });

  it("keeps accent off hover", () => {
    // UI-THEME: hover is neutral; `--accent-border` belongs to focus and
    // selection.
    for (const rule of hoverRules) {
      expect(rule.body, rule.selectors.join(", ")).not.toMatch(/--accent/);
    }
  });
});
