import { test, expect, type Page } from "@playwright/test";
import type {} from "./factory-v3-1-fixture";

const TRACKERS = [
  { name: "Linear", source: "linear", query: "linearScope=many", parent: "Linear team", project: "Linear project" },
  { name: "Jira", source: "atlassian", query: "atlassian=1", parent: "Atlassian site", project: "Jira project" },
] as const;
type Tracker = (typeof TRACKERS)[number];

/** Open Backlog with the tracker's scope lists still loading, and return a reader for its geometry. */
async function openLoading(page: Page, tracker: Tracker, theme: "dark" | "light", width: number, extra = "") {
  // Tall enough that nothing scrolls, so a moved row cannot be hidden by a moved pane.
  await page.setViewportSize({ width, height: 1400 });
  await page.goto(`/factory-v3-1.html?theme=${theme}&${tracker.query}&scopeOptions=held${extra}`);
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
  return { row, parent, project, loading, measure };
}

for (const tracker of TRACKERS) {
  test(`the ${tracker.name} scope fields keep their size and place when their lists finish loading`, async ({ page }) => {
    for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
      const { parent, project, loading, measure } = await openLoading(page, tracker, theme, width);
      await page.evaluate(() => window.factoryInvariants!.settleScopeOptions("loaded"));
      await expect(parent).toHaveRole("combobox");
      await expect(project).toHaveRole("combobox");
      expect(await measure()).toEqual(loading);
    }
  });

  test(`a long saved ${tracker.name} name shortens instead of moving the rows`, async ({ page }) => {
    for (const [theme, width] of [["dark", 420], ["light", 1440]] as const) {
      const { row, parent, project, loading, measure } = await openLoading(page, tracker, theme, width, "&longScopeNames=1");
      await page.evaluate(() => window.factoryInvariants!.settleScopeOptions("loaded"));
      await expect(parent).toHaveRole("combobox");
      await expect(project).toHaveRole("combobox");
      const loaded = await measure();
      expect(loaded.rows).toEqual(loading.rows);
      expect(loaded.project!.y).toBe(loaded.parent!.y);
      const bounds = (await row.boundingBox())!;
      expect(loaded.project!.x + loaded.project!.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    }
  });

  test(`the ${tracker.name} scope fields stay put when their lists cannot be read`, async ({ page }) => {
    const { row, parent, project, loading, measure } = await openLoading(page, tracker, "light", 1440);
    await page.evaluate(() => window.factoryInvariants!.settleScopeOptions("failed"));
    // Linear reports the failure on a line of its own below the fields; Jira says nothing.
    if (tracker.source === "linear") await expect(row.getByText("Linear lists unavailable")).toBeVisible();
    const failed = await measure();
    await expect(parent).toHaveRole("textbox");
    await expect(project).toHaveRole("textbox");
    expect({ parent: failed.parent, project: failed.project }).toEqual({ parent: loading.parent, project: loading.project });
    if (tracker.source === "atlassian") expect(failed.rows).toEqual(loading.rows);
  });
}
