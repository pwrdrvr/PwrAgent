import { test, expect } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type {} from "./factory-v3-1-fixture";

test("Linear scope pickers stay usable with a whole-team warning at narrow and wide viewports", async ({ page }) => {
  for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/factory-v3-1.html?theme=${theme}&linearScope=1`);
    await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
    const backlog = page.getByTestId("factory-backlog");
    const card = backlog.getByTestId("factory-delivery-loop");
    const team = card.getByRole("combobox", { name: "Linear team" });
    const project = card.getByRole("combobox", { name: "Linear project" });
    await expect(team).toHaveText("AST");
    await expect(project).toHaveText("Whole team");
    await expect(card.getByRole("status")).toContainText("Scoped to whole team AST");
    await page.evaluate(() => window.factoryInvariants!.waitSettled());
    const layout = await page.evaluate(() => window.factoryInvariants!.checkSurface({ surface: "factory-backlog" }));
    expect(layout.stats.checkedControls).toBeGreaterThan(2);
    expect(layout.violations).toEqual([]);

    await card.getByRole("button", { name: "Choose project" }).click();
    const popup = page.getByRole("listbox");
    await expect(popup).toBeVisible();
    const bounds = await popup.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    await expect(project).toBeFocused();
    await project.click();
    await page.getByRole("option", { name: "Aster Web" }).click();
    await expect(project).toHaveText("Aster Web");
    await expect(card.getByRole("button", { name: "Live", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(card.getByText("Scoped to whole team AST")).toHaveCount(0);
    await backlog.getByRole("tab", { name: "Linear", exact: true }).click();
    await expect(backlog.getByRole("heading", { name: "Connected to AST / Aster Web" })).toBeVisible();
    const repository = backlog.locator(".factory-backlog__scope-row").filter({
      has: page.getByRole("heading", { name: "Connected to AST / Aster Web" }),
    });
    await expect(repository.getByRole("list", { name: "Linear issue counts" })).toContainText("7 in In Progress");
    const axe = await runAxeAudit(page, "[data-testid='factory-backlog']");
    expect(axe.violations.map((v) => ({ id: v.id, selectors: v.nodes.map((node) => node.target) }))).toEqual([]);
  }
});
