import { describe, expect, it } from "vitest";

import { cssRuleBody } from "./css-rule-body";

/**
 * Locks the standard 18px horizontal card inset on direct children of
 * `.settings-section__body` and `.settings-fields`.
 *
 * Neither `.settings-section__body` nor `.settings-fields` carries horizontal
 * padding of its own — `.settings-field` supplies `14px 18px`. Bare status,
 * empty, help, error, action, license, and federation-connection rows placed
 * directly inside a settings card body otherwise render flush against the
 * card's left border (and `.settings-field__sub` collapses to `max-width: 28ch`).
 */
describe("Settings card body inset contract", () => {
  it("insets direct text, status, help, sub, and error rows inside settings bodies and top-level field stacks", () => {
    // `.settings-row__error` is Federation Connection's unreachable-gateway
    // summary; `.pairing-task` holds the Instances card's empty state.
    const rule = cssRuleBody(
      ":where(.settings-section__body, .settings-section__body > .settings-fields) > :is( .settings-empty, .settings-field__help, .settings-field__sub, .settings-error, .settings-row__error, .pairing-task )",
    );
    expect(rule).toMatch(/\bpadding:\s*12px\s+18px\s*[;}]?/);
    expect(rule).toMatch(/\bmax-width:\s*none\s*[;}]?/);
    expect(rule).toMatch(/\bmargin:\s*0\s*[;}]?/);
  });

  it("insets direct inline-action rows inside settings bodies and top-level field stacks without affecting nested field controls", () => {
    const rule = cssRuleBody(
      ":where(.settings-section__body, .settings-section__body > .settings-fields) > :is(.settings-inline-actions)",
    );
    expect(rule).toMatch(/\bpadding:\s*12px\s+18px\s+14px\s*[;}]?/);
  });

  it("insets About error rows without doubling child padding and insets Settings Federation connection summaries", () => {
    expect(cssRuleBody(".settings-license-actions")).not.toMatch(/\bpadding:\s*14px\s+18px\b/);
    expect(cssRuleBody(".settings-license-actions > .settings-row__error")).toMatch(/\bpadding:\s*0\s+18px\s*[;}]?/);
    const federationRule = cssRuleBody(".settings-section__body > .federation-connections");
    // The inset, plus the card's value type size; a bare summary inherited
    // the body's.
    expect(federationRule.trim().split("\n").map((line) => line.trim())).toEqual([
      "margin: 0;",
      "padding: 14px 18px;",
      "font-size: 13px;",
      "line-height: 1.45;",
    ]);
  });
});
