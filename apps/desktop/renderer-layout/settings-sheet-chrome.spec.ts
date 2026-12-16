import { expect, test, type Page } from "@playwright/test";

/**
 * The real Settings screen as the app's sheet, against the full-window layer
 * it replaced, in real Chromium. The sheet opens over the app, so window
 * chrome that only made sense while Settings filled the window must go: the
 * second messaging status bar, the title bar's window drag region, and the
 * nav width macOS reserves for the masthead the sheet hides.
 *
 * jsdom computes no `-webkit-app-region` and lays out nothing, so this reads
 * both where Chromium resolves them. The layer runs first as the control: it
 * shows the oracle sees a drag region and a status bar when they are there.
 */

const titlebar = (page: Page) => page.locator(".settings-titlebar");

/** Every element in the title bar, with its resolved app region. */
async function titlebarRegions(page: Page) {
  return await titlebar(page).evaluate((bar) => [bar, ...bar.querySelectorAll("*")].map((element) => ({
    element: `${element.tagName.toLowerCase()}.${[...element.classList].join(".")}`,
    region: getComputedStyle(element).getPropertyValue("-webkit-app-region"),
  })));
}

const navWidth = async (page: Page) =>
  await page.locator(".settings-nav").evaluate((nav) => nav.getBoundingClientRect().width);

test("the full-window layer keeps its window chrome", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/settings-nav.html?pane=general&messaging=1&shell=1");
  await expect(titlebar(page).locator(".messaging-status-bar")).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { messagingStatusReads?: number }).messagingStatusReads ?? 0))
    .toBeGreaterThan(0);
  const regions = await titlebarRegions(page);
  expect(regions.find((entry) => entry.element.startsWith("header."))?.region).toBe("drag");
  expect(await navWidth(page)).toBe(216);
});

test("the sheet's title bar is the dialog's header, not window chrome", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/settings-nav.html?pane=general&messaging=1&sheet=1");
  const sheet = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(sheet.getByRole("button", { name: "Exit Settings", exact: true })).toBeVisible();
  // The app's own title bar carries the messaging status above the sheet, so
  // Settings never mounts a second one: two frames on, nothing has read the
  // statuses a mounted bar reads on its first effect.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => (window as Window & { messagingStatusReads?: number }).messagingStatusReads ?? 0)).toBe(0);
  await expect(sheet.locator(".messaging-status-bar")).toHaveCount(0);
  // A press anywhere in the header must reach the page, not grab the window.
  expect((await titlebarRegions(page)).filter((entry) => entry.region === "drag")).toEqual([]);
  // No masthead to fit, so the nav keeps the 188px column.
  expect(await navWidth(page)).toBe(188);
});
