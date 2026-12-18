import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

test("Scripts bounds a large catalog, fits narrow windows and exposes keyboard navigation", async ({ page }) => {
  await page.goto("/script-workbench.html");
  await expect(page.getByLabel("JavaScript source")).toBeVisible();
  await expect(page.locator(".sw-rows button")).toHaveCount(100);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.locator(".sw-rows button").first()).toContainText("check-0100");
  await expect(page.locator(".sw-rows button")).toHaveCount(100);
  for (const width of [650, 900, 1200, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    expect(await page.evaluate(() => (window as Window & { inspectScripts?: () => unknown }).inspectScripts!())).toEqual([]);
  }
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    const results = await runAxeAudit(page, ".sw");
    expect(results.violations.map(v => [v.id, v.nodes[0]?.failureSummary, v.nodes[0]?.target])).toEqual([]);
  }
  await page.getByRole("tab", { name: "Source" }).press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Permissions" })).toBeFocused();
});
