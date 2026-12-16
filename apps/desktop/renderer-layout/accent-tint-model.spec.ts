import { randomInt } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import fc from "fast-check";
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import type { AccentTintScenario, AccentTintSurface } from "./accent-tint-model-fixture";
import { THEME_APPEARANCES } from "./theme-appearances";

/**
 * Text on a surface that can paint an accent tint clears WCAG AA in every
 * branch its component renders, in every appearance, on every flat surface
 * the component can sit on, hovered or focused. docs/UI-THEME.md promises
 * contrast "against the darkest background a token can land on".
 *
 * Set `MBT_RUNS` to widen the search and `PWRAGENT_LAYOUT_SEED` to replay a
 * reported seed.
 */

const surfaceArb: fc.Arbitrary<AccentTintSurface> = fc.oneof(
  fc.record({ kind: fc.constant("logs" as const), segment: fc.constantFrom("error" as const, "info" as const, "debug" as const), pressed: fc.boolean(), debugOff: fc.boolean() }),
  fc.record({ kind: fc.constant("prRollup" as const), menuTarget: fc.boolean(), member: fc.boolean(), health: fc.boolean() }),
  fc.record({ kind: fc.constant("stackLayer" as const), current: fc.boolean(), hasUrl: fc.boolean(), health: fc.boolean(), thread: fc.boolean(), thisPr: fc.boolean(), stale: fc.boolean() }),
  fc.record({ kind: fc.constant("automationScreen" as const), matches: fc.boolean() }),
  fc.record({ kind: fc.constant("automationEditor" as const), matched: fc.boolean(), displayName: fc.boolean(), multipleSources: fc.boolean(), history: fc.boolean() }),
  fc.record({ kind: fc.constant("settingsOption" as const), active: fc.boolean(), isDefault: fc.boolean() }),
  fc.record({ kind: fc.constant("starCluster" as const), pressed: fc.boolean(), parentGroup: fc.boolean(), overview: fc.boolean() }),
  fc.record({ kind: fc.constant("reviewPr" as const), checked: fc.boolean(), branch: fc.boolean(), ageBreak: fc.boolean(), chipState: fc.constantFrom("passing" as const, "failing" as const, "pending" as const, "unknown" as const) }),
);

const scenarioArb: fc.Arbitrary<AccentTintScenario> = fc.record({
  appearance: fc.constantFrom(...THEME_APPEARANCES),
  backdrop: fc.constantFrom("--bg-app" as const, "--bg-panel" as const, "--bg-panel-elevated" as const, "--bg-sidebar" as const, "--bg-panel-hover" as const),
  force: fc.constantFrom("none" as const, "hover" as const, "focus-visible" as const),
  surface: surfaceArb,
}).map(({ appearance, ...rest }) => ({ ...rest, theme: appearance.theme, colorTheme: appearance.colorTheme }));

async function open(page: Page): Promise<CDPSession> {
  await page.goto("/accent-tint-model.html");
  await page.waitForFunction(() => Boolean(window.accentTintModel));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  return cdp;
}

/** Every contrast failure or undecided node in one rendered scenario. */
async function audit(page: Page, cdp: CDPSession, scenario: AccentTintScenario): Promise<string[]> {
  await page.evaluate(async (input) => {
    window.accentTintModel.render(input);
    await document.fonts.ready;
  }, scenario);
  if (scenario.force !== "none") {
    const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "#case [data-force]" });
    // A branch with nothing to point at (a stack layer with no PR link) has
    // no element to force, and renders as it does unforced.
    for (const nodeId of nodeIds) {
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [scenario.force] });
    }
  }
  const results = await new AxeBuilder({ page }).include("#case").withRules(["color-contrast"]).analyze();
  const nodes = (list: typeof results.violations) => list.find((result) => result.id === "color-contrast")?.nodes ?? [];
  return [
    ...nodes(results.violations).map((node) => `${node.target.join(" ")}: ${node.failureSummary?.split("\n").pop()}`),
    ...nodes(results.incomplete)
      // A decorative glyph (the parent cluster's ↳) is aria-hidden and not
      // text, so axe cannot rate it. Any other undecided node fails.
      .filter((node) => !(
        /aria-hidden="true"/.test(node.html)
        && node.any.every((check) => /only non-text characters/.test(check.message))
      ))
      .map((node) => `undecided ${node.target.join(" ")}: ${node.any.map((check) => check.message).join("; ")}`),
  ];
}

/** Counterexamples, each named for the defect it caught. */
const regressions: Array<{ name: string; scenario: AccentTintScenario }> = [
  {
    // Shrunk: the row's own action button read --accent, transparent over the
    // match tint (4.47:1). Only muted text had been audited.
    name: "a matched automation row's action button clears AA on the tint",
    scenario: {
      theme: "light",
      backdrop: "--bg-app",
      force: "none",
      surface: { kind: "automationEditor", matched: true, displayName: false, multipleSources: false, history: false },
    },
  },
  {
    // Shrunk against the pre-fix stylesheet: dark --text-muted on the tint
    // over a hovered surface read 4.29:1. The fixed-case spec only sits on
    // --bg-app, where dark passed.
    name: "a checked review PR row clears AA in dark over a hovered surface",
    scenario: {
      theme: "dark",
      backdrop: "--bg-panel-hover",
      force: "none",
      surface: { kind: "reviewPr", checked: true, branch: false, ageBreak: false, chipState: "passing" },
    },
  },
];

for (const { name, scenario } of regressions) {
  test(name, async ({ page }) => {
    const cdp = await open(page);
    expect(await audit(page, cdp, scenario)).toEqual([]);
  });
}

test("text on accent-tinted surfaces clears AA in every branch, theme, backdrop and state", async ({ page }) => {
  const runs = Number(process.env.MBT_RUNS ?? 5);
  // A local search outlasts the default; CI's five runs stay inside it.
  if (runs > 5) test.setTimeout(runs * 500);
  const cdp = await open(page);
  const seed = Number(process.env.PWRAGENT_LAYOUT_SEED ?? randomInt(-(2 ** 31), 2 ** 31));
  if (!Number.isInteger(seed) || (seed | 0) !== seed) {
    throw new Error("PWRAGENT_LAYOUT_SEED must be a signed 32-bit integer");
  }
  await test.step(`fast-check seed ${seed}`, async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, async (scenario) => {
      expect(await audit(page, cdp, scenario), JSON.stringify(scenario)).toEqual([]);
    }), { seed, numRuns: runs });
  });
});
