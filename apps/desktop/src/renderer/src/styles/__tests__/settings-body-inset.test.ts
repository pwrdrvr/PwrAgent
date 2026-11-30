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
  it("insets direct text, status, help, sub, and error rows inside settings bodies and field stacks", () => {
    const rule = cssRuleBody(
      ":where(.settings-section__body, .settings-fields) > :where(.settings-empty, .settings-field__help, .settings-field__sub, .settings-error)",
    );
    expect(rule).toMatch(/\bpadding:\s*12px\s+18px\s*[;}]?/);
    expect(rule).toMatch(/\bmax-width:\s*none\s*[;}]?/);
    expect(rule).toMatch(/\bmargin:\s*0\s*[;}]?/);
  });

  it("insets direct inline-action rows inside settings bodies and field stacks", () => {
    const rule = cssRuleBody(
      ":where(.settings-section__body, .settings-fields) > :where(.settings-inline-actions)",
    );
    expect(rule).toMatch(/\bpadding:\s*12px\s+18px\s+14px\s*[;}]?/);
  });

  it("insets About license/changelog actions and Settings Federation connection summaries", () => {
    expect(cssRuleBody(".settings-license-actions")).toMatch(/\bpadding:\s*14px\s+18px\s+18px\s*[;}]?/);
    expect(cssRuleBody(".settings-section__body > .federation-connections")).toMatch(/\bpadding:\s*14px\s+18px\s*[;}]?/);
  });
});
