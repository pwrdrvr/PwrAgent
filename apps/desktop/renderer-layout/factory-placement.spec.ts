import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

const POLICY_VIEWPORTS = [
  { name: "narrow-drawer", width: 420, height: 1180 },
  { name: "standard-drawer", width: 560, height: 1180 },
] as const;

const BACKLOG_VIEWPORTS = [
  { name: "narrow", width: 650, height: 900 },
  { name: "medium", width: 980, height: 900 },
  { name: "wide", width: 1440, height: 900 },
] as const;

for (const theme of ["dark", "light"] as const) {
  test(`PWR-301 Factory policy placement & isolation satisfies geometric, focus, popover, and a11y invariants (${theme})`, async ({ page }) => {
    for (const vp of POLICY_VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`/factory-placement.html?surface=policy&variant=fail-closed&theme=${theme}`);
      await expect(page.getByTestId("factory-placement-isolation-section")).toBeVisible();
      await expect(page.getByTestId("factory-outpost-fail-closed-alert")).toBeVisible();

      const audit = await page.evaluate((label) => (
        window.__factoryPlacementAudit!.checkSurface(label)
      ), `policy-${theme}-${vp.name}`);
      expect(audit.checkedControls).toBeGreaterThan(0);
      expect(audit.hitTestedControls).toBeGreaterThan(0);
      expect(audit.violations, `policy geometric/hit-test violations at ${vp.width}px (${theme})`).toEqual([]);

      await page.keyboard.press("Tab");
      const focusViolations = await page.evaluate((label) => (
        window.__factoryPlacementAudit!.checkFocusRings(label, [
          "[data-testid='factory-placement-target-select']",
          "[data-testid='factory-external-pr-outpost-toggle']",
        ])
      ), `policy-focus-${theme}-${vp.name}`);
      expect(focusViolations, `policy focus ring violations at ${vp.width}px (${theme})`).toEqual([]);
    }

    const axe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .withRules(A11Y_EXTRA_RULES)
      .analyze();
    expect(axe.violations).toEqual([]);
  });

  test(`PWR-301 Factory backlog capacity strip, leases, and per-item placement satisfy geometric, hit-test, and a11y invariants (${theme})`, async ({ page }) => {
    for (const vp of BACKLOG_VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`/factory-placement.html?surface=backlog&variant=healthy&theme=${theme}`);
      await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
      await expect(page.getByTestId("factory-loop-capacity-strip")).toBeVisible();

      const audit = await page.evaluate((label) => (
        window.__factoryPlacementAudit!.checkSurface(label)
      ), `backlog-${theme}-${vp.name}`);
      expect(audit.checkedControls).toBeGreaterThan(0);
      expect(audit.hitTestedControls).toBeGreaterThan(0);
      expect(audit.violations, `backlog geometric/hit-test violations at ${vp.width}px (${theme})`).toEqual([]);

      await page.keyboard.press("Tab");
      const focusViolations = await page.evaluate((label) => (
        window.__factoryPlacementAudit!.checkFocusRings(label, [
          "[data-testid='factory-reclaim-dry-run-button']",
          "[data-testid='factory-item-placement-iss-4']",
        ])
      ), `backlog-focus-${theme}-${vp.name}`);
      expect(focusViolations, `backlog focus ring violations at ${vp.width}px (${theme})`).toEqual([]);
    }

    const axe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .withRules(A11Y_EXTRA_RULES)
      .analyze();
    expect(axe.violations).toEqual([]);
  });
}
