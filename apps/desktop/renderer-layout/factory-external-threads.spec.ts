import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

async function openExternalFilter(page: Page) {
  await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
  const backlog = page.getByTestId("factory-backlog");
  await backlog.getByRole("tablist", { name: "Backlog source" }).getByRole("tab", { name: "External", exact: true }).click();
  return backlog.getByRole("list", { name: "Held outside Factory" });
}

/*
 * Rule: work held outside Factory is a Backlog filter, not a headline count.
 * Every External row is dimmed and chipped, and adding outside threads and
 * held issues leaves the Fleet pill's working and needs-you counts unchanged.
 */
test("external rows carry the External chip, read dimmed, and never change the Fleet headline", async ({ page }) => {
  for (const theme of ["dark", "light"]) {
    await page.setViewportSize({ width: 1200, height: 980 });
    await page.goto(`/factory-v3-1.html?theme=${theme}`);
    await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
    const pill = page.getByTestId("factory-fleet-health");
    // With nothing to report the pill is absent, which is a 0 / 0 headline.
    const [working, needsYou] = await pill.count() === 0 ? ["0", "0"] : await pill.evaluate((element) => (
      ["working", "needs-you"].map((count) => element.querySelector(`[data-count='${count}']`)?.textContent ?? "")
    ));
    const intakeTitle = page.getByRole("list", { name: "Intake" }).locator(".factory-brow__title").first();
    const intakeColor = await intakeTitle.evaluate((element) => getComputedStyle(element).color);
    await expect(page.getByTestId("factory-backlog").getByRole("tab", { name: "External", exact: true })).toHaveCount(0);

    await page.goto(`/factory-v3-1.html?theme=${theme}&outside=after`);
    await expect(pill).toHaveAccessibleName(`${working} working ${needsYou} needs you`);

    const list = await openExternalFilter(page);
    const rows = list.getByRole("listitem");
    // Two outside threads and the issue a tracker holds; issues an outside thread owns are listed under it.
    await expect(rows).toHaveCount(3);
    for (const row of await rows.all()) {
      await expect(row).toHaveAttribute("data-external", "true");
      await expect(row.locator(".factory-brow__external-chip")).toHaveText("External");
      const color = await row.locator(".factory-brow__title").evaluate((element) => getComputedStyle(element).color);
      expect(color, "External row titles use the secondary text color").not.toBe(intakeColor);
    }
    const axe = await runAxeAudit(page, "[data-testid='factory-backlog']");
    expect(axe.violations.map((v) => ({ id: v.id, selectors: v.nodes.map((node) => node.target) }))).toEqual([]);
  }
});

test("external thread actions, focus, and hold reasons remain visible across themes and widths", async ({ page }) => {
  for (const theme of ["dark", "light"]) {
    await page.setViewportSize({ width: 1200, height: 980 });
    await page.goto(`/factory-v3-1.html?theme=${theme}&outside=after`);
    const section = await openExternalFilter(page);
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

test("keeps focus inside the adoption dialog while the owner saves", async ({ page }) => {
  await page.goto("/factory-v3-1.html?outside=busy");
  const section = await openExternalFilter(page);
  await section.getByRole("button", { name: "Adopt 2…" }).click();
  const dialog = page.getByRole("dialog", { name: "Adopt into Factory" });
  await dialog.getByRole("button", { name: "Adopt into Factory" }).click();
  await expect(dialog.getByRole("button", { name: "Adopting…" })).toBeDisabled();
  await page.keyboard.press("Tab");
  await expect(dialog).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
});

/*
 * Idle outside threads collapse into one popover line, so 40 of them keep the
 * popover inside the window; its Show link opens the External filter, where
 * the last of them is listed and its Open thread action is reachable.
 */
test("keeps the last external thread and Backlog action reachable in a short fleet popover", async ({ page }) => {
  await page.setViewportSize({ width: 950, height: 560 });
  await page.goto("/factory-v3-1.html?outside=overflow");
  await page.getByTestId("factory-fleet-health").click();
  const popover = page.getByTestId("factory-fleet-popover");
  const bounds = await popover.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(560);
  await expect(popover).toContainText("41 other threads in scope are idle. They aren’t counted above.");
  await expect(popover.getByRole("listitem").filter({ hasText: "Audit archive batch" })).toHaveCount(0);
  const review = popover.getByTestId("factory-fleet-primary");
  await expect(review).toHaveText("Review in Backlog");
  await expect(review).toBeInViewport();
  const show = popover.getByRole("button", { name: "Show" });
  await show.scrollIntoViewIfNeeded();
  await expect(show).toBeInViewport();
  await show.click();
  await expect(popover).toHaveCount(0);
  const list = page.getByTestId("factory-backlog").getByRole("list", { name: "Held outside Factory" });
  const lastThread = list.getByRole("listitem").filter({ hasText: "Audit archive batch 40" });
  const open = lastThread.getByRole("button", { name: "Open thread" });
  await open.scrollIntoViewIfNeeded();
  await expect(open).toBeInViewport();
});
