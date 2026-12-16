import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

declare global {
  interface Window {
    checkLineage(): unknown[];
    lineageReads: { lineageOnly?: boolean; lineageFocus?: { threadId: string; turnId?: string }; lineageLimit?: number }[];
  }
}

const WIDTHS = [650, 900, 1200, 1440];

async function open(page: Page, theme: string) {
  await page.goto("/task-lineage.html?theme=" + theme);
  const lineage = page.getByRole("region", { name: "Task lineage" });
  await expect(lineage).toContainText("126 tasks");
  await page.evaluate(() => document.fonts.ready);
  return lineage;
}

/** No overflow, overlap, unmarked clipping, or covered control at any rail width. */
async function expectFits(page: Page) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 1400 });
    expect(await page.evaluate(() => window.checkLineage()), `at ${width}px`).toEqual([]);
  }
}

for (const theme of ["dark", "light"]) {
  test(`a failed reviewer in a large fan-out is one jump away in ${theme}`, async ({ page }) => {
    const lineage = await open(page, theme);
    const tree = lineage.getByRole("tree");
    // Totals cover the whole turn; the list says how much of it is loaded.
    await expect(lineage).toContainText("100 of 126 listed");
    await expect(lineage.getByText("26 tasks not loaded. Totals include them.")).toBeVisible();
    const run = tree.getByRole("treeitem", { name: /PR review fan-out/ });
    await expect(run).toContainText("120 tasks");
    await expect(run).toContainText("94 listed");
    await expect(tree.getByRole("treeitem", { name: /Review shard 19/ })).toBeVisible();
    await expect(lineage.getByRole("button", { name: "2 missing prices" })).toBeEnabled();
    await expectFits(page);
    expect((await runAxeAudit(page, ".task-lineage")).violations).toEqual([]);
    await lineage.screenshot({ path: test.info().outputPath(`lineage-${theme}.png`) });

    await lineage.getByRole("button", { name: "1 failed" }).click();
    const failed = tree.getByRole("treeitem", { name: /Review shard 19/ });
    await expect(failed).toBeFocused();
    await expect(failed).toHaveAttribute("aria-selected", "true");
    const details = lineage.getByRole("group", { name: "Reviewer details" });
    await expect(details).toContainText("review-19");
    await expect(details).toContainText("timeout");
    await expect(details).toContainText("15 minute limit");
    await expectFits(page);
    expect((await runAxeAudit(page, ".task-lineage")).violations).toEqual([]);
    await lineage.screenshot({ path: test.info().outputPath(`lineage-failed-${theme}.png`) });

    await details.getByRole("button", { name: "Focus here" }).click();
    await expect(lineage.getByRole("navigation", { name: "Called by" })).toContainText("Lead");
    await expect(lineage.getByRole("button", { name: "Back to latest turn" })).toBeVisible();
    await expectFits(page);
    await lineage.screenshot({ path: test.info().outputPath(`lineage-focused-${theme}.png`) });
  });
}

test("walks the lineage tree with the keyboard", async ({ page }) => {
  const lineage = await open(page, "dark");
  const tree = lineage.getByRole("tree");
  const items = tree.getByRole("treeitem");
  await items.first().focus();
  await expect(items.first()).toBeFocused();

  // Builder is first and open: Left closes it, Right opens it and then enters it.
  const builder = tree.getByRole("treeitem", { name: /Build the CSV encoder/ });
  await expect(builder).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowLeft");
  await expect(builder).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("ArrowRight");
  await expect(builder).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tree.getByRole("treeitem", { name: /Run the export suite/ })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(builder).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(builder).toHaveAttribute("aria-selected", "true");
  await expect(lineage.getByRole("group", { name: "Builder details" })).toBeVisible();
  await page.keyboard.press("o");
  await expect(page.locator("#root")).toHaveAttribute("data-open", "builder");

  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.first()).toBeFocused();

  // Escape from a details control returns to the selected row.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Escape");
  await expect(builder).toBeFocused();
});

test("loads the rest of a truncated turn without changing its totals", async ({ page }) => {
  const lineage = await open(page, "dark");
  const total = await lineage.locator(".rail-summary-card__primary").first().textContent();
  await lineage.getByRole("button", { name: "Load more" }).click();
  await expect(lineage.getByText(/not loaded/)).toHaveCount(0);
  await expect(lineage).not.toContainText("of 126 listed");
  await expect(lineage.locator(".rail-summary-card__primary").first()).toHaveText(total ?? "");
  expect(await page.evaluate(() => window.lineageReads.at(-1))).toMatchObject({ lineageOnly: true, lineageLimit: 200 });
  await expectFits(page);
});

test("switches between recent turns and the whole thread", async ({ page }) => {
  const lineage = await open(page, "light");
  const picker = lineage.getByRole("combobox", { name: "Turn" });
  await expect(picker).toContainText("Latest turn");
  await picker.click();
  await page.getByRole("option", { name: /Turn at/ }).filter({ hasText: "Nightly triage" }).click();
  await expect(lineage).toContainText("Nightly triage of export failures");
  expect(await page.evaluate(() => window.lineageReads.at(-1)?.lineageFocus)).toMatchObject({ threadId: "lead", turnId: "turn-2" });
  await expectFits(page);

  await lineage.getByRole("combobox", { name: "Turn" }).click();
  await page.getByRole("option", { name: /All turns/ }).click();
  await expect(lineage.getByRole("tree")).toContainText("Set up the release checklist");
  await expect(lineage.getByRole("tree")).toContainText("Review PR #5457");
  await expectFits(page);
  expect((await runAxeAudit(page, ".task-lineage")).violations).toEqual([]);
  await lineage.screenshot({ path: test.info().outputPath("lineage-all-turns-light.png") });

  await lineage.getByRole("button", { name: "Back to latest turn" }).click();
  await expect(lineage.getByRole("combobox", { name: "Turn" })).toContainText("Latest turn");
  await expect(lineage.getByRole("treeitem", { name: /PR review fan-out/ })).toBeVisible();
});
