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

  it("lifts the track's edge to a stronger neutral on a switch that can be pressed", () => {
    // The switch is a bare track since the trailing settings rows; its edge
    // rests at --text-muted, so the lift is the next neutral step up.
    const lift = hoverRules.find((rule) =>
      rule.selectors.some(
        (selector) => selector.includes(":not(:disabled)")
          && selector.includes(":not(.is-locked)")
          && selector.endsWith(" .settings-switch__track"),
      ));
    expect(lift?.body).toMatch(/border-color:\s*var\(--text-secondary\)/);
    const track = appStyleRules.find((rule) => rule.selectors.includes(".settings-switch__track"));
    expect(track?.body).toMatch(/border:\s*[\d.]+px solid var\(--text-muted\)/);
  });

  it("keeps accent off hover", () => {
    // UI-THEME: hover is neutral; `--accent-border` belongs to focus and
    // selection.
    for (const rule of hoverRules) {
      expect(rule.body, rule.selectors.join(", ")).not.toMatch(/--accent/);
    }
  });
});
