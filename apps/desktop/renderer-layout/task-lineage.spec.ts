import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

declare global {
  interface Window {
    checkLineage(): unknown[];
  }
}

for (const theme of ["dark", "light"]) {
  test(`Pricing lineage fits the rail and supports keyboard disclosure in ${theme}`, async ({ page }) => {
    await page.goto("/task-lineage.html?theme=" + theme);
    const tree = page.getByRole("region", { name: "Task Lineage" });
    await expect(tree).toContainText("4 tasks · 4 agents · $3.15");
    await page.evaluate(() => document.fonts.ready);
    for (const width of [650, 900, 1200, 1440]) {
      await page.setViewportSize({ width, height: 980 });
      expect(await page.evaluate(() => window.checkLineage())).toEqual([]);
    }
    expect((await runAxeAudit(page, ".task-lineage")).violations).toEqual([]);
    await tree.screenshot({ path: test.info().outputPath("lineage-" + theme + ".png") });
    const rows = tree.getByRole("listitem");
    await tree.getByText("Collapse all").press("Enter");
    await expect(rows).toHaveCount(1);
    await tree.getByText("Expand all").press("Space");
    await expect(rows).toHaveCount(4);
    const branch = tree.getByRole("button", { name: /1 subtask/ });
    await branch.press("Enter");
    await expect(rows).toHaveCount(3);
    await branch.press("Enter");
    await tree.getByText("Check day boundaries and totals").press("Enter");
    await expect(page.locator("#root")).toHaveAttribute("data-open", "review");
  });
}
