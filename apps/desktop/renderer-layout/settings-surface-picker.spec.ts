import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

/**
 * The Messaging Routes surface picker opened inside the Settings sheet, in
 * real Chromium. The panel is a non-modal dialog portalled to <body>; the
 * sheet is a modal whose focus trap used to pull the first Tab out of the
 * panel to the sheet's first control and leave the panel open over it.
 *
 * jsdom runs no focus navigation, has no layout, and moves no focus on a
 * press, so the unit and model tests emulate all three. This checks them
 * where they really happen: Tab and Shift+Tab, Chromium's own Tab stop for
 * an overflowing scroller, a press on something that cannot take focus, and
 * Escape closing the picker before the sheet. Axe runs on the open panel in
 * both themes.
 */

const panel = (page: Page) => page.getByRole("dialog", { name: "Surface", exact: true });
const search = (page: Page) => page.getByRole("combobox", { name: "Find a surface" });
const trigger = (page: Page) => page.getByRole("button", { name: /^Surface: / });
const manual = (page: Page) => page.getByRole("button", { name: "Enter an ID manually..." });

async function openPicker(page: Page, query = "") {
  await page.goto(`/settings-surface-picker.html${query}`);
  await trigger(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(search(page)).toBeFocused();
}

for (const theme of ["dark", "light"] as const) {
  test(`open picker in the Settings sheet passes axe WCAG 2.2 AA (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 840 });
    await openPicker(page, `?theme=${theme}`);
    // The list overflows, so a scroller Tab stop would be in play.
    const list = page.getByRole("listbox", { name: "Surface options" });
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    expect((await runAxeAudit(page)).violations).toEqual([]);

    await search(page).fill("no such surface");
    await expect(page.getByRole("status")).toHaveText("No matching surfaces.");
    expect((await runAxeAudit(page)).violations).toEqual([]);
  });
}

test("Tab walks the panel's own stops, then closes it and moves on past the trigger", async ({ page }) => {
  await openPicker(page);
  await page.keyboard.press("Tab");
  // Not a row, and not the overflowing list Chromium would otherwise stop on.
  await expect(manual(page)).toBeFocused();
  await expect(panel(page)).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  await expect(search(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(panel(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "After" })).toBeFocused();
});

test("Shift+Tab from the search field closes the panel and moves back past the trigger", async ({ page }) => {
  await openPicker(page);
  await page.keyboard.press("Shift+Tab");
  await expect(panel(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Before" })).toBeFocused();
});

test("with no manual entry, Tab from the search field closes the panel", async ({ page }) => {
  await openPicker(page, "?manual=0");
  await page.keyboard.press("Tab");
  await expect(panel(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "After" })).toBeFocused();
});

test("a press on the panel's icon, a heading or the list keeps focus in the search field", async ({ page }) => {
  await openPicker(page);
  for (const target of [
    panel(page).locator(".project-picker__search-icon"),
    panel(page).locator(".project-picker__section").first(),
    page.getByRole("listbox", { name: "Surface options" }),
  ]) {
    await target.click({ position: { x: 2, y: 2 } });
    await expect(panel(page)).toBeVisible();
    await expect(search(page)).toBeFocused();
  }
  // And the next Tab still belongs to the panel.
  await page.keyboard.press("Tab");
  await expect(manual(page)).toBeFocused();
});

test("a press on a row picks it and returns focus to the trigger", async ({ page }) => {
  await openPicker(page);
  await page.getByRole("option", { name: /Meadow 1/ }).click();
  await expect(panel(page)).toBeHidden();
  await expect(trigger(page)).toBeFocused();
  await expect(trigger(page)).toHaveAccessibleName(/^Surface: Meadow 1/);
});

test("Escape closes the picker, then the sheet", async ({ page }) => {
  await openPicker(page);
  await page.keyboard.press("Tab");
  await expect(manual(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(trigger(page)).toBeFocused();
  await expect(page.getByTestId("sheet-closed")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("sheet-closed")).toBeVisible();
});
