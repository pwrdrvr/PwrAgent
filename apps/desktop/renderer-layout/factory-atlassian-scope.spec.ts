import { test, expect } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type {} from "./factory-placement-fixture";
import type {} from "./factory-v3-1-fixture";

const JIRA_TEXT = /jira|atlassian|confluence/i;

test("Jira scope pickers, PRD badge, and counts stay usable at narrow and wide viewports", async ({ page }) => {
  for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/factory-v3-1.html?theme=${theme}&atlassian=1`);
    await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
    const backlog = page.getByTestId("factory-backlog");
    const card = backlog.getByTestId("factory-trackers");
    const jira = card.locator("[data-tracker-source='atlassian']");
    const scope = jira.getByRole("group", { name: "Jira intake scope" });
    const site = scope.getByRole("combobox", { name: "Atlassian site" });
    const project = scope.getByRole("combobox", { name: "Jira project" });
    await expect(site).toContainText("acme.atlassian.net");
    await expect(project).toContainText("ACME");
    const prd = card.locator("[data-tracker-source='confluence']");
    await expect(prd.locator(".factory-tracker__name")).toHaveText("Confluence PRD");
    await expect(prd.locator(".factory-tracker__scope")).toContainText("2 pages in space PRD");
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
    const prd = panel.locator("[data-tracker-source='confluence']");
    await expect(prd.locator(".factory-tracker__name")).toHaveText("Confluence PRD");
    await expect(prd.locator(".factory-tracker__scope")).toContainText("2 pages in space PRD");
    expect(await page.evaluate(() => window.guidedSetupInvariants!.checkGeometry("setup-atlassian"))).toEqual([]);
    const axe = await runAxeAudit(page, "[data-testid='factory-setup-step-workflow']");
    expect(axe.violations.map((v) => ({ id: v.id, selectors: v.nodes.map((node) => node.target) }))).toEqual([]);

    await page.goto(`/factory-guided-setup.html?scene=setup-workflow&theme=${theme}`);
    await expect(panel).toBeVisible();
    expect(await panel.innerText()).not.toMatch(JIRA_TEXT);
  }
});

/*
 * Rule: every tracker source is one row shape. On a Backlog watching Linear,
 * GitHub and Jira with a PRD scope, the Jira, Linear and Confluence rows share
 * left edge, width, height, icon box, name column and action column.
 */
test("Atlassian and Linear tracker rows render with equal geometry", async ({ page }) => {
  for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/factory-placement.html?surface=backlog&variant=healthy&crowded=1&theme=${theme}`);
    const card = page.getByTestId("factory-trackers");
    await expect(card).toBeVisible();
    const rows = await card.evaluate((root) => {
      const box = (element: Element | null) => {
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return { x: rect.x, right: rect.right, width: rect.width, height: rect.height };
      };
      return Object.fromEntries(["linear", "atlassian", "github"].map((source) => {
        const row = root.querySelector(`[data-tracker-source='${source}'] > .factory-tracker__row`);
        return [source, {
          row: box(row),
          icon: box(row?.querySelector(".factory-tracker__icon") ?? null),
          name: box(row?.querySelector(".factory-tracker__name") ?? null),
          action: box(row?.querySelector(".factory-tracker__action") ?? null),
        }];
      }));
    });
    const prd = await page.locator("[data-tracker-source='confluence'] > .factory-tracker__row").evaluate((row) => {
      const rect = row.getBoundingClientRect();
      const icon = row.querySelector(".factory-tracker__icon")!.getBoundingClientRect();
      return { height: rect.height, iconWidth: icon.width, iconHeight: icon.height };
    });
    const label = `${width}px (${theme})`;
    const reference = rows.linear;
    for (const source of ["atlassian", "github"] as const) {
      const other = rows[source];
      for (const part of ["row", "icon", "name", "action"] as const) {
        expect(reference[part], `linear ${part} at ${label}`).not.toBeNull();
        expect(other[part], `${source} ${part} at ${label}`).not.toBeNull();
      }
      expect(other.row!.x, `${source} row left at ${label}`).toBeCloseTo(reference.row!.x, 0);
      expect(other.row!.width, `${source} row width at ${label}`).toBeCloseTo(reference.row!.width, 0);
      expect(other.row!.height, `${source} row height at ${label}`).toBeCloseTo(reference.row!.height, 0);
      expect(other.icon!.width, `${source} icon width at ${label}`).toBeCloseTo(reference.icon!.width, 0);
      expect(other.icon!.height, `${source} icon height at ${label}`).toBeCloseTo(reference.icon!.height, 0);
      expect(other.icon!.x, `${source} icon left at ${label}`).toBeCloseTo(reference.icon!.x, 0);
      expect(other.name!.x, `${source} name left at ${label}`).toBeCloseTo(reference.name!.x, 0);
      expect(other.action!.right, `${source} action right at ${label}`).toBeCloseTo(reference.action!.right, 0);
    }
    expect(prd.height, `PRD row height at ${label}`).toBeCloseTo(rows.atlassian.row!.height, 0);
    expect(prd.iconWidth, `PRD icon width at ${label}`).toBeCloseTo(rows.atlassian.icon!.width, 0);
    const layout = await page.evaluate(() => window.__factoryPlacementAudit!.checkSurface("trackers"));
    expect(layout.violations, `tracker card geometry at ${label}`).toEqual([]);
  }
});
