import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../.local/pwr-301-screenshots");

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

for (const theme of ["dark", "light"] as const) {
  test(`PWR-301 Factory policy placement & isolation passes a11y and layout (${theme})`, async ({ page }) => {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    await page.setViewportSize({ width: 560, height: 1180 });
    await page.goto(`/factory-placement.html?surface=policy&variant=fail-closed&theme=${theme}`);
    await expect(page.getByTestId("factory-placement-isolation-section")).toBeVisible();
    await expect(page.getByTestId("factory-outpost-fail-closed-alert")).toBeVisible();

    const overflow = await page.evaluate(() => {
      const root = document.querySelector<HTMLElement>("main")!;
      return root.scrollWidth - root.clientWidth;
    });
    expect(overflow).toBeLessThanOrEqual(1);

    const axe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .withRules(A11Y_EXTRA_RULES)
      .analyze();
    expect(axe.violations).toEqual([]);

    await page.locator("[data-testid='factory-placement-isolation-section']").screenshot({
      path: resolve(SCREENSHOT_DIR, `policy-placement-${theme}.png`),
    });
  });

  test(`PWR-301 Factory backlog capacity strip, leases, and per-item placement passes a11y and layout (${theme})`, async ({ page }) => {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    await page.setViewportSize({ width: 1180, height: 900 });
    await page.goto(`/factory-placement.html?surface=backlog&variant=healthy&theme=${theme}`);
    await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
    await expect(page.getByTestId("factory-loop-capacity-strip")).toBeVisible();

    const overflow = await page.evaluate(() => {
      const root = document.querySelector<HTMLElement>("main")!;
      return root.scrollWidth - root.clientWidth;
    });
    expect(overflow).toBeLessThanOrEqual(1);

    const axe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .withRules(A11Y_EXTRA_RULES)
      .analyze();
    expect(axe.violations).toEqual([]);

    await page.locator("[data-testid='factory-backlog']").screenshot({
      path: resolve(SCREENSHOT_DIR, `backlog-placement-${theme}.png`),
    });
  });
}
