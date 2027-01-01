import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

/**
 * The Search screen's help button and its notes about what was not searched.
 * The button had no variant class, so Chromium drew its own gray fill and the
 * form stretched it. The notes were one pill per machine above the results,
 * so each machine that answered late pushed every card down.
 */

type SearchWindow = Window & { reportFailures: () => void; finishSearch: () => void };

async function startSearch(page: Page, query: string): Promise<void> {
  await page.goto(`/thread-search.html?${query}`);
  await page.getByLabel("Search threads").fill("probe calibration");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
}

const finishSearch = (page: Page): Promise<void> =>
  page.evaluate(() => (window as unknown as SearchWindow).finishSearch());

for (const width of [650, 1440]) {
  test(`the help button is a square level with the field at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/thread-search.html");
    const help = page.getByRole("button", { name: "Search help" });
    const box = (await help.boundingBox())!;
    const field = (await page.getByLabel("Search threads").boundingBox())!;
    expect([box.width, box.height]).toEqual([40, 40]);
    expect(box.y).toBeCloseTo(field.y, 1);
    expect(field.height).toBeCloseTo(box.height, 1);
    await expect(help).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  });
}

test("a failure that arrives during a search moves no card", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await startSearch(page, "results=3&failures=1");
  const cards = page.locator(".thread-search-result");
  await expect(cards).toHaveCount(3);
  const tops = () => cards.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
  const before = await tops();
  const notes = page.getByRole("group", { name: "Search notes" });
  await expect(notes).toHaveCount(0);
  await page.evaluate(() => (window as unknown as SearchWindow).reportFailures());
  await expect(notes).toBeVisible();
  expect(await tops()).toEqual(before);
  await finishSearch(page);
  await expect(notes).toContainText("Some older messages weren’t checked");
  expect(await tops()).toEqual(before);
});

for (const results of [0, 1, 25]) {
  test(`the notes stay on screen and readable with ${results} results at 650px`, async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 600 });
    await startSearch(page, `results=${results}&failures=1`);
    await finishSearch(page);
    const notes = page.getByRole("group", { name: "Search notes" });
    await expect(notes).toBeVisible();
    for (const summary of await notes.locator("summary").all()) await summary.click();
    const geometry = await notes.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const body = node.closest(".thread-search__body")!.getBoundingClientRect();
      const list = document.querySelector(".thread-search-results")?.getBoundingClientRect();
      return {
        top: box.top, left: box.left, right: box.right,
        bodyLeft: body.left, bodyRight: body.right, bottom: box.bottom, bodyBottom: body.bottom,
        listBottom: list?.bottom, listHeight: list?.height,
        overflowX: node.scrollWidth - node.clientWidth,
      };
    });
    expect(geometry.overflowX).toBe(0);
    expect(geometry.left).toBeGreaterThanOrEqual(geometry.bodyLeft);
    expect(geometry.right).toBeLessThanOrEqual(geometry.bodyRight);
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.bodyBottom);
    if (results > 0) {
      expect(geometry.top).toBeGreaterThanOrEqual(geometry.listBottom! - 4);
      // Open reasons never squeeze the results out.
      expect(geometry.listHeight).toBeGreaterThan(60);
    }
  });
}

test("opening the reasons leaves their summary under the pointer", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await startSearch(page, "results=0&failures=1");
  await finishSearch(page);
  const summary = page.getByRole("group", { name: "Search notes" }).locator("summary");
  const before = await summary.boundingBox();
  await summary.click();
  await expect(page.locator(".thread-search__failure li")).toHaveCount(2);
  expect(await summary.boundingBox()).toEqual(before);
});

for (const theme of ["dark", "light"] as const) {
  test(`notes, reasons and open help pass axe in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 900 });
    await startSearch(page, `results=2&failures=1&theme=${theme}`);
    await finishSearch(page);
    await page.getByRole("group", { name: "Search notes" }).locator("summary").click();
    await page.getByRole("button", { name: "Search help" }).click();
    const { violations } = await runAxeAudit(page, ".thread-search__body");
    expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) }))).toEqual([]);
  });
}
