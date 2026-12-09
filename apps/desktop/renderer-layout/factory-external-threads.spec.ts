import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

test("external thread actions, focus, and hold reasons remain visible across themes and widths", async ({ page }) => {
  for (const theme of ["dark", "light"]) {
    await page.setViewportSize({ width: 1200, height: 980 });
    await page.goto(`/factory-v3-1.html?theme=${theme}&outside=after`);
    await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
    const section = page.getByRole("region", { name: "Managed outside Factory" });
    await expect(section.getByText("Coordinate the Aster archive rollout")).toBeVisible();
    await expect(section.getByText("Studio Mac")).toBeVisible();
    await expect(section.getByText("Active", { exact: true })).toBeVisible();
    await expect(section.getByText("Keep archived schedules out of reports")).toBeVisible();
    await expect(page.getByTestId("factory-dry-run-plan").getByText("Skipped", { exact: true })).toHaveCount(3);
    const adopt = section.getByRole("button", { name: "Adopt 2…" });
    for (const width of [650, 1200]) {
      await page.setViewportSize({ width, height: 980 });
      await adopt.scrollIntoViewIfNeeded();
      await expect(adopt).toBeVisible();
      const layout = await page.evaluate(() => window.factoryInvariants!.checkSurface({ surface: "factory-backlog" }));
      expect(layout.stats.checkedControls).toBeGreaterThan(0);
      expect(layout.violations.filter((violation) => JSON.stringify(violation).includes("factory-outside"))).toEqual([]);
      await adopt.click();
      const dialog = page.getByRole("dialog", { name: "Adopt into Factory" });
      await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
      const bounds = await dialog.boundingBox();
      expect(bounds?.height).toBeLessThan(520);
      await expect(dialog.getByRole("checkbox", { name: /AST-16/ })).toBeChecked();
      await dialog.getByRole("checkbox", { name: /AST-19/ }).uncheck();
      await expect(dialog.getByText("1 selected")).toBeVisible();
      if (width === 650) {
        const audit = await runAxeAudit(page, ".factory-adopt");
        expect(audit.violations.map((violation) => violation.id)).toEqual([]);
      }
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await expect(adopt).toBeFocused();
    }
  }
});
