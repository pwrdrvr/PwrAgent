import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import axe, { type AxeResults } from "axe-core";

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const EXTRA_RULES = [
  "label-content-name-mismatch",
  "aria-allowed-role",
  "aria-dialog-name",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

// Match axe's default tag resolution (excluding experimental/deprecated rules
// that are disabled by default) so WCAG tags and extra rules run in one pass.
const WCAG_RULE_IDS = axe
  .getRules(WCAG_TAGS)
  .filter((rule) => !rule.tags.includes("experimental") && !rule.tags.includes("deprecated"))
  .map((rule) => rule.ruleId);

export function wcagWithExtraRules(extraRules: readonly string[] = EXTRA_RULES): string[] {
  return [...new Set([...WCAG_RULE_IDS, ...extraRules])];
}

function expectRulesExecuted(results: AxeResults, rules: readonly string[]) {
  // Inapplicable rules ran but found no matching elements in this scope.
  const reportedRules = new Set([
    ...results.passes,
    ...results.violations,
    ...results.incomplete,
    ...results.inapplicable,
  ].map((result) => result.id));
  expect(rules.filter((rule) => !reportedRules.has(rule)), "axe rules missing from scan results").toEqual([]);
}

export async function runAxeAudit(
  page: Page,
  include?: string,
  extraRules: readonly string[] = EXTRA_RULES,
) {
  const builder = new AxeBuilder({ page }).withRules(wcagWithExtraRules(extraRules));
  if (include) {
    builder.include(include);
  }
  const results = await builder.analyze();
  expectRulesExecuted(results, ["target-size", ...extraRules]);
  return {
    violations: results.violations,
    incomplete: results.incomplete,
  };
}
