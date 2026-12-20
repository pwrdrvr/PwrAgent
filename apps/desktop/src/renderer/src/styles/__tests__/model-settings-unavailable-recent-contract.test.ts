import { describe, expect, it } from "vitest";

import { cssRuleBody } from "./css-rule-body";

/**
 * A Recent setting whose provider cannot run is dimmed whole, like the
 * provider's rail row. Inside the open composer panel the meter's lit ticks
 * take the accent (`.model-settings--open .model-settings__meter i.is-on`)
 * and the speed bolts are always the accent, so a rule that muted only the
 * row's text left those lit and the row read as half available. jsdom
 * resolves no `var()` colors, so the declarations are pinned here.
 */
describe("dimmed Recent rows", () => {
  it("mutes the row's text, provider, effort name and speed bolts, and Current's alike", () => {
    const body = cssRuleBody(`
      .model-settings__quick-row.is-unavailable,
      .model-settings__quick-row.is-unavailable .model-settings__pill-provider,
      .model-settings__quick-row.is-unavailable .model-settings__pill-effort,
      .model-settings__quick-row.is-unavailable .model-settings__pill-bolt,
      .model-settings__current-row.is-unavailable,
      .model-settings__current-row.is-unavailable .model-settings__pill-provider,
      .model-settings__current-row.is-unavailable .model-settings__pill-bolt
    `);
    expect(body).toMatch(/(^|[;\s])color:\s*var\(--text-muted\);/);
  });

  it("mutes the meter's lit ticks over the open panel's accent", () => {
    // Four classes and an element outrank the open panel's three and one.
    const body = cssRuleBody(".model-settings__quick-row.is-unavailable .model-settings__meter i.is-on");
    expect(body).toMatch(/(^|[;\s])background:\s*var\(--text-muted\);/);
  });
});
