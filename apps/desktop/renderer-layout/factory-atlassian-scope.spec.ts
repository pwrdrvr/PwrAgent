import { test, expect } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type {} from "./factory-v3-1-fixture";

const JIRA_TEXT = /jira|atlassian|confluence/i;

test("Jira scope pickers, PRD badge, and counts stay usable at narrow and wide viewports", async ({ page }) => {
  for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/factory-v3-1.html?theme=${theme}&atlassian=1`);
    await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
    const backlog = page.getByTestId("factory-backlog");
    const card = backlog.getByTestId("factory-delivery-loop");
    const scope = card.getByRole("group", { name: "Jira intake scope" });
    const site = scope.getByRole("combobox", { name: "Atlassian site" });
    const project = scope.getByRole("combobox", { name: "Jira project" });
    await expect(site).toContainText("acme.atlassian.net");
    await expect(project).toContainText("ACME");
    await expect(card.getByText("Confluence PRD · 2 pages · space PRD")).toBeVisible();
    await page.evaluate(() => window.factoryInvariants!.waitSettled());
    const layout = await page.evaluate(() => window.factoryInvariants!.checkSurface({ surface: "factory-backlog" }));
    expect(layout.stats.checkedControls).toBeGreaterThan(2);
    expect(layout.violations).toEqual([]);

    await project.click();
    const popup = page.getByRole("listbox");
    await expect(popup).toBeVisible();
    const bounds = await popup.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(800);
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    await expect(project).toBeFocused();

    // A site change clears the project and offers that site's projects.
    await site.click();
    await page.getByRole("option", { name: /acme-ops\.atlassian\.net/ }).click();
    await expect(site).toContainText("acme-ops.atlassian.net");
    await expect(project).toContainText("Choose project");
    await project.click();
    await page.getByRole("option", { name: /OPS/ }).click();
    await expect(project).toContainText("OPS");

    await backlog.getByRole("tab", { name: "Jira", exact: true }).click();
    await expect(backlog.getByRole("heading", { name: "Connected to Jira OPS" })).toBeVisible();
    const repository = backlog.locator(".factory-backlog__scope-row").filter({
      has: page.getByRole("heading", { name: "Connected to Jira OPS" }),
    });
    await expect(repository.getByLabel("Jira issue counts")).toHaveText("0 issues in To Do (4 in Backlog, 2 In Progress)");
    const axe = await runAxeAudit(page, "[data-testid='factory-backlog']");
    expect(axe.violations.map((v) => ({ id: v.id, selectors: v.nodes.map((node) => node.target) }))).toEqual([]);
  }
});

test("a machine without Atlassian Rovo MCP shows no Jira chrome anywhere in Factory", async ({ page }) => {
  for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/factory-v3-1.html?theme=${theme}`);
    for (const view of [/^Backlog/, /^Setup/]) {
      const tab = page.getByTestId("factory-views").getByRole("tab", { name: view });
      if (await tab.count() === 0) continue;
      await tab.click();
      await page.evaluate(() => window.factoryInvariants!.waitSettled());
      const text = await page.locator("body").innerText();
      expect(text).not.toMatch(JIRA_TEXT);
      const labels = await page.$$eval("[aria-label], [title], [placeholder]", (elements) => elements.flatMap((element) => (
        ["aria-label", "title", "placeholder"].map((name) => element.getAttribute(name) ?? "")
      )));
      expect(labels.filter((label) => JIRA_TEXT.test(label))).toEqual([]);
    }
  }
});

test("Setup step 2 offers Jira with its scope and PRD badge only on a configured machine", async ({ page }) => {
  for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(`/factory-guided-setup.html?scene=setup-workflow&theme=${theme}&atlassian=1`);
    const panel = page.getByTestId("factory-setup-step-workflow");
    await expect(panel).toBeVisible();
    const scope = panel.getByRole("group", { name: "Jira intake scope" });
    await expect(scope.getByRole("combobox", { name: "Atlassian site" })).toContainText("acme.atlassian.net");
    await expect(scope.getByRole("combobox", { name: "Jira project" })).toContainText("ATL");
    await expect(panel.getByText("Confluence PRD · 2 pages · space PRD")).toBeVisible();
    expect(await page.evaluate(() => window.guidedSetupInvariants!.checkGeometry("setup-atlassian"))).toEqual([]);
    const axe = await runAxeAudit(page, "[data-testid='factory-setup-step-workflow']");
    expect(axe.violations.map((v) => ({ id: v.id, selectors: v.nodes.map((node) => node.target) }))).toEqual([]);

    await page.goto(`/factory-guided-setup.html?scene=setup-workflow&theme=${theme}`);
    await expect(panel).toBeVisible();
    expect(await panel.innerText()).not.toMatch(JIRA_TEXT);
  }
});
