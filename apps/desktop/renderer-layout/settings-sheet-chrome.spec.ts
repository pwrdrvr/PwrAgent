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

test("Connect setup receives clicks above the Settings sheet and returns focus on Escape", async ({ page }) => {
  await page.goto("/settings-nav.html?pane=federation&sheet=1");
  const open = page.getByRole("button", { name: "Set up PwrAgent Connect", exact: true });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Set up PwrAgent Connect" });
  await expect(dialog).toBeVisible();
  // The dialog can hold focus and be reported visible even behind the sheet.
  for (const width of [1440, 650]) {
    await page.setViewportSize({ width, height: 850 });
    const hits = await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return window.checkConnectSetupHits();
    });
    expect(hits.violations).toEqual([]);
    expect(hits.checked).toBeGreaterThan(0);
    const token = dialog.getByLabel("API token", { exact: true });
    await token.click();
    await expect(token).toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
});

for (const viewport of [{ width: 1440, height: 920 }, { width: 650, height: 500 }]) {
  test(`Connect keeps its frame and controls still during progress at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/settings-nav.html?pane=federation&sheet=1&connectProgress=1");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (value: string) => { document.body.dataset.copied = value; },
      } });
    });
    await page.getByRole("button", { name: "Set up PwrAgent Connect", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Set up PwrAgent Connect" });
    const click = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
    await click("Sign in with Cloudflare");
    await dialog.getByLabel("Gateway hostname").fill("lab");
    await dialog.getByLabel("Who can sign in").fill("test@example.test");
    await click("Review changes");
    await expect(dialog.getByRole("button", { name: "Create in Cloudflare" })).toBeEnabled();
    const geometry = () => dialog.evaluate(async root => {
      await document.fonts.ready;
      return [".guided-setup", ".guided-setup__close", ".guided-setup__rail", ".guided-setup__footer"].map(selector => {
        const { x, y, width, height } = root.querySelector(selector)!.getBoundingClientRect();
        return { selector, x, y, width, height };
      });
    });
    const review = await geometry();
    await click("Create in Cloudflare");
    await expect.poll(() => page.evaluate(() => Boolean(window.finishProvision))).toBe(true);
    for (const count of [1, 4, 7]) {
      await page.evaluate(n => {
        window.connectProgress = Array.from({ length: n }, (_, i) => `Setting up resource ${i + 1}`);
      }, count);
      await expect(dialog.locator(".settings-pending")).toContainText(`Setting up resource ${count}`);
      await expect(dialog.locator(".settings-pending")).toBeInViewport();
      if (count === 1) {
        // The app shell disables text selection. Prove an actual click selects
        // just the DNS name, and that copying still works during provisioning.
        await dialog.getByText("lab.example.test", { exact: true }).click();
        expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("lab.example.test");
        await click("Copy hostname");
        await expect(page.locator("body")).toHaveAttribute("data-copied", "lab.example.test");
      }
      expect(await geometry()).toEqual(review);
    }
    await page.evaluate(() => window.finishProvision!());
    await expect(dialog.getByRole("button", { name: "Continue to pairing" })).toBeInViewport();
    expect(await geometry()).toEqual(review);
    const last = dialog.getByText("Admission check 15");
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    expect(await geometry()).toEqual(review);
  });
}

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
