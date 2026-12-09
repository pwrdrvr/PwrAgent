import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import type { AxeResults } from "axe-core";

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const EXTRA_RULES = [
  "label-content-name-mismatch",
  "aria-allowed-role",
  "aria-dialog-name",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

function expectRulesExecuted(results: AxeResults, rules: string[]) {
  // Inapplicable rules ran but found no matching elements in this scope.
  const reportedRules = new Set([
    ...results.passes,
    ...results.violations,
    ...results.incomplete,
    ...results.inapplicable,
  ].map((result) => result.id));
  expect(rules.filter((rule) => !reportedRules.has(rule)), "axe rules missing from scan results").toEqual([]);
}

export async function runAxeAudit(page: Page, include?: string) {
  // options() replaces runOnly, and withTags() and withRules() each set it.
  // Separate builders let both rule sets run on the same scope.
  const wcagBuilder = new AxeBuilder({ page }).withTags(WCAG_TAGS);
  const extraBuilder = new AxeBuilder({ page }).withRules(EXTRA_RULES);
  if (include) {
    wcagBuilder.include(include);
    extraBuilder.include(include);
  }
  const wcag = await wcagBuilder.analyze();
  const extra = await extraBuilder.analyze();
  expectRulesExecuted(wcag, ["target-size"]);
  expectRulesExecuted(extra, EXTRA_RULES);
  return {
    violations: [...wcag.violations, ...extra.violations],
    incomplete: [...wcag.incomplete, ...extra.incomplete],
  };
}
