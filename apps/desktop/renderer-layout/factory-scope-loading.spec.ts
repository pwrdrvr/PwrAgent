import { test, expect } from "@playwright/test";
import type {} from "./factory-v3-1-fixture";

const TRACKERS = [
  { name: "Linear", source: "linear", query: "linearScope=many", parent: "Linear team", project: "Linear project" },
  { name: "Jira", source: "atlassian", query: "atlassian=1", parent: "Atlassian site", project: "Jira project" },
] as const;

for (const tracker of TRACKERS) {
  test(`the ${tracker.name} scope fields keep their size and place when their lists finish loading`, async ({ page }) => {
    for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
      // Tall enough that nothing scrolls, so a moved row cannot be hidden by a moved pane.
      await page.setViewportSize({ width, height: 1400 });
      await page.goto(`/factory-v3-1.html?theme=${theme}&${tracker.query}&scopeOptions=held`);
      await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
      const card = page.getByTestId("factory-backlog").getByTestId("factory-trackers");
      const row = card.locator(`[data-tracker-source='${tracker.source}']`);
      const parent = row.getByLabel(tracker.parent, { exact: true });
      const project = row.getByLabel(tracker.project, { exact: true });
      await expect(parent).toHaveRole("textbox");
      await expect(project).toHaveRole("textbox");
      const measure = async () => {
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        return {
          parent: await parent.boundingBox(),
          project: await project.boundingBox(),
          rows: await card.locator("[data-tracker-source]").evaluateAll((rows) => rows.map((element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return { source: element.getAttribute("data-tracker-source"), x, y, width, height };
          })),
        };
      };
      const loading = await measure();
      expect(loading.rows.length).toBeGreaterThan(1);

      await page.evaluate(() => window.factoryInvariants!.releaseScopeOptions());
      await expect(parent).toHaveRole("combobox");
      await expect(project).toHaveRole("combobox");
      expect(await measure()).toEqual(loading);
    }
  });
}
