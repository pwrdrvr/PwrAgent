import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { openFactoryBoard, seedFactoryBoard } from "./fixtures/factory-board";
import { serveFactoryKanbanFocusBoard } from "./fixtures/factory-kanban-board";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_FACTORY_CAPTURE_DIR;
const before = process.env.PWRAGENT_FACTORY_CAPTURE_BASELINE === "1";
const columns = ["Needs you", "Draft / Building", "Checks & Review", "Ready to land"] as const;

type App = Awaited<ReturnType<typeof launchElectronApp>>;

async function launch(theme: "dark" | "light") {
  return await launchElectronApp({
    fixturePath, appearance: { theme }, contextRailPinned: false,
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    preLaunchHook: async (homeRoot) => { await seedFactoryBoard(homeRoot); },
  });
}

async function resizeFactory(app: App, factory: Page, width: number, height: number) {
  await app.electronApp.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(size.width, size.height);
  }, { width, height });
  await expect.poll(() => factory.evaluate(() => window.innerWidth)).toBe(width);
}

async function openBoard(app: App, width: number, height: number) {
  const factory = await openFactoryBoard(app);
  await serveFactoryKanbanFocusBoard(app.electronApp);
  await resizeFactory(app, factory, width, height);
  await factory.getByRole("button", { name: "Refresh pull requests", exact: true }).click();
  const queue = factory.getByRole("region", { name: "Outcomes", exact: true });
  await expect(queue.getByRole("region", { name: "Checks & Review", exact: true }).locator("[data-row-key]")).toHaveCount(6);
  return { factory, queue };
}

/** The element's box lies inside the Outcomes pane's visible area, left of the drawer. */
async function expectBesideDrawer(element: Locator, queue: Locator, drawer: Locator) {
  await expect(element).toBeInViewport({ ratio: 1 });
  const [box, pane, aside] = await Promise.all([element.boundingBox(), queue.boundingBox(), drawer.boundingBox()]);
  expect(box && pane && aside).toBeTruthy();
  expect(box!.y).toBeGreaterThanOrEqual(pane!.y - 1);
  expect(box!.y + box!.height).toBeLessThanOrEqual(pane!.y + pane!.height + 1);
  expect(box!.x + box!.width).toBeLessThanOrEqual(aside!.x + 1);
}

test("keeps the selected Kanban card and its column beside the detail drawer at every desktop width", async () => {
  const app = await launch("dark");
  try {
    const { factory, queue } = await openBoard(app, 1440, 820);
    const drawer = factory.getByRole("complementary");
    for (const width of [1440, 1200, 900]) {
      await resizeFactory(app, factory, width, 820);
      for (const column of columns) {
        // The deepest card in each column is the one a wrapped board pushes furthest away.
        const card = queue.getByRole("region", { name: column, exact: true }).locator("[data-row-key]").last();
        const key = await card.getAttribute("data-row-key");
        await card.click();
        await expect(drawer).toBeVisible();

        const region = queue.getByRole("region", { name: column, exact: true });
        const selected = region.locator(`[data-row-key="${key}"]`);
        await expect(selected).toHaveAttribute("aria-expanded", "true");
        // Only the selected column shows: nothing wraps into a second row.
        for (const other of columns.filter((name) => name !== column)) {
          await expect(queue.getByRole("region", { name: other, exact: true })).toHaveCount(0);
        }
        const switcher = queue.getByRole("group", { name: "Board columns", exact: true });
        await expect(switcher.getByRole("button", { pressed: true })).toHaveCount(1);
        await expectBesideDrawer(region.getByRole("heading", { level: 2 }), queue, drawer);
        await expectBesideDrawer(selected, queue, drawer);
        await expectBesideDrawer(switcher, queue, drawer);

        // ArrowUp / ArrowDown stay in the active column.
        await selected.focus();
        await selected.press("ArrowUp");
        await expect(region.locator("[data-row-key]:focus")).toHaveCount(1);

        // Escape restores all four columns and returns focus to the selected card.
        await factory.keyboard.press("Escape");
        await expect(drawer).toBeHidden();
        for (const name of columns) await expect(queue.getByRole("region", { name, exact: true })).toBeVisible();
        await expect(queue.locator(`[data-row-key="${key}"]`)).toBeFocused();
      }
    }

    // Narrow windows keep the full-width drawer and hide the board behind it.
    await resizeFactory(app, factory, 700, 820);
    await queue.getByRole("region", { name: "Checks & Review", exact: true }).locator("[data-row-key]").first().click();
    await expect(drawer).toBeVisible();
    await expect(queue).toBeHidden();
    expect(await factory.locator(".factory-window").evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(700);
    await factory.keyboard.press("Escape");
    await expect(queue.getByRole("region", { name: "Checks & Review", exact: true }).locator("[data-row-key]").first()).toBeFocused();
  } finally {
    await app.close();
  }
});

for (const theme of (captureDir ? ["dark", "light"] : []) as ("dark" | "light")[]) {
  test(`captures a Checks & Review card selected beside the drawer (${theme})`, async () => {
    const app = await launch(theme);
    try {
      const { factory, queue } = await openBoard(app, 1440, 900);
      await mkdir(captureDir!, { recursive: true });
      const suffix = `${theme}-${before ? "before" : "after"}.png`;
      await factory.locator(".factory-window").screenshot({ path: path.join(captureDir!, `kanban-board-${suffix}`) });
      await queue.getByRole("region", { name: "Checks & Review", exact: true }).locator("[data-row-key]").nth(3).click();
      await expect(factory.getByRole("complementary").getByRole("heading", { level: 2 }).first()).toBeFocused();
      await factory.locator(".factory-window").screenshot({ path: path.join(captureDir!, `kanban-drawer-checks-review-${suffix}`) });
    } finally {
      await app.close();
    }
  });
}
