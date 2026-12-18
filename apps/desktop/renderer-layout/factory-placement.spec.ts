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

/*
 * I4. Rule: the Backlog's first intake row starts above the fold. Loop settings
 * (who acts, safeguards and trackers) never push intake below the viewport,
 * even on the busiest Backlog: three trackers watched with a PRD scope,
 * threads managed outside Factory, and the safeguards controls open.
 */
const FOLD_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 650, height: 900 },
] as const;

async function firstIntakeRowTop(page: import("@playwright/test").Page): Promise<number | null> {
  return page.evaluate(() => {
    const row = document.querySelector<HTMLElement>(".factory-backlog .factory-brow[role='listitem']");
    return row ? row.getBoundingClientRect().top : null;
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`I4 first Backlog row starts above the fold on a crowded Backlog (${theme})`, async ({ page }) => {
    for (const vp of FOLD_VIEWPORTS) {
      await page.setViewportSize(vp);
      await page.goto(`/factory-placement.html?surface=backlog&variant=healthy&crowded=1&theme=${theme}`);
      await expect(page.locator(".factory-backlog .factory-brow[role='listitem']").first()).toBeVisible();
      const label = `${vp.width}x${vp.height} (${theme})`;

      const top = await firstIntakeRowTop(page);
      expect(top, `first intake row measured at ${label}`).not.toBeNull();
      expect(top!, `first intake row top at ${label}`).toBeLessThan(vp.height);

      // Safeguards expanded: the controls open over the Backlog, never above intake.
      const edit = page.getByRole("button", { name: "Edit safeguards" });
      await edit.click();
      await expect(page.getByTestId("factory-safeguards-slideover")).toBeVisible();
      const expandedTop = await firstIntakeRowTop(page);
      expect(expandedTop!, `first intake row top with safeguards open at ${label}`).toBeLessThan(vp.height);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("factory-safeguards-slideover")).toHaveCount(0);
      await expect(edit).toBeFocused();

      // Non-vacuity: three trackers are connected and outside threads are present.
      const trackers = page.getByTestId("factory-trackers");
      for (const name of ["Watch GitHub Issues", "Watch Linear", "Watch Jira"]) {
        await expect(trackers.getByRole("switch", { name }), `${name} at ${label}`).toBeChecked();
      }
      await expect(page.getByRole("tab", { name: "External", exact: true })).toBeVisible();
    }
  });
}
