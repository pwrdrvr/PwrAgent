import path from "node:path";
import { mkdir, realpath } from "node:fs/promises";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";
import { fileURLToPath } from "node:url";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const capture = process.env.PWRAGENT_FACTORY_OWNER_CAPTURE_DIR;

test("Automations keeps one independent window, selection and normal bounds", async () => {
  const app = await launchElectronApp({
    fixturePath: path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/smoke/replay.fixture.json"),
  });
  const open = async () => {
    const [page] = await Promise.all([
      app.electronApp.waitForEvent("window"),
      app.window.getByRole("button", { name: "Open automations" }).first().click(),
    ]);
    await page.waitForURL(/#automations\?section=automations/);
    return page;
  };
  try {
    const page = await open();
    const nav = page.getByRole("navigation", { name: "Automation navigation" });
    await expect(nav.getByRole("button")).toHaveText(["+New Automation", "Agents", "All Automations", "Workflows", "Scripts"]);
    await expect(app.window.locator("main.app-main")).not.toHaveAttribute("inert");
    await nav.getByRole("button", { name: "Workflows" }).click();
    const workflows = page.getByRole("region", { name: "Workflow browser" });
    await expect(workflows).toBeVisible();
    await page.mouse.move(10, 10);
    if (capture) await page.screenshot({ path: path.join(capture, "workflows.png") });
    await page.keyboard.press("Escape");
    await expect(workflows).toBeVisible();
    await page.evaluate(() => (window as Window & { pwragent?: DesktopApi }).pwragent!.openThreadInMainWindow!({
      backend: "codex", threadId: "thread-smoke",
    }));
    await expect.poll(() => app.window.evaluate(() => document.hasFocus())).toBe(true);
    await expect(workflows).toBeVisible();
    await app.window.getByRole("button", { name: "Open automations" }).first().click();
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
    expect(app.electronApp.windows().filter(item => item.url().includes("#automations?"))).toEqual([page]);
    await expect(workflows).toBeVisible();
    await nav.getByRole("button", { name: "All Automations" }).click();
    for (const width of [860, 859, 640, 639, 420]) {
      await app.electronApp.evaluate(({ BrowserWindow }, width) => {
        BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes("#automations?"))!.setSize(width, 480);
      }, width);
      await expect.poll(() => nav.evaluate(element => ({
        stacked: getComputedStyle(element).flexDirection === "row",
        reachable: element.scrollWidth <= element.clientWidth && Array.from(element.querySelectorAll("button"))
          .every(button => button.getBoundingClientRect().width > 0 && button.getBoundingClientRect().right <= innerWidth),
      }))).toEqual({ stacked: width < 640, reachable: true });
    }
    const size = () => app.electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes("#automations?"))?.getSize());
    const before = await size();
    await page.close();
    const reopened = await open();
    await expect(reopened.getByRole("navigation", { name: "Automation navigation" })).toBeVisible();
    expect(await size()).toEqual(before);
    if (capture) await reopened.screenshot({ path: path.join(capture, "reopened.png") });
  } finally {
    await app.close();
  }
});

test("search the owner for a working directory beyond the first 100", async () => {
  const paths: string[] = [];
  const app = await launchElectronApp({
    fixturePath: path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/smoke/replay.fixture.json"),
    async preLaunchHook(root) {
      const home = await realpath(root);
      for (let i = 0; i < 102; i++) {
        const directory = path.join(home, "orchard-" + String(i).padStart(3, "0"));
        await mkdir(directory);
        paths.push(directory);
      }
      await seedProfileOverlayState(root, {
        directoryLaunchpads: paths.map((directoryPath, i) => ({
          directoryPath, directoryLabel: path.basename(directoryPath), directoryKey: "directory:" + directoryPath,
          directoryKind: "directory", registeredAt: i + 1, createdAt: i + 1, updatedAt: i + 1,
          backend: "codex", workMode: "local", executionMode: "default", prompt: "",
        })),
      });
    },
  });
  try {
    const [page] = await Promise.all([
      app.electronApp.waitForEvent("window"),
      app.window.getByRole("button", { name: "Open automations" }).first().click(),
    ]);
    await page.getByRole("button", { name: "New Automation", exact: true }).click();
    await page.getByText(/^Advanced settings/).click();
    const first = await page.evaluate(async () => {
      const api = (window as Window & { pwragent?: DesktopApi }).pwragent!;
      const result = await api.getNavigationQueryPage!({
        protocol: 2, consumer: "settings", query: { kind: "directory-index", filter: "" }, pageSize: 100,
      });
      return result.directories?.map(row => row.path) ?? [];
    });
    expect(first).toHaveLength(100);
    const target = paths.find(directory => !first.includes(directory))!;
    await page.getByRole("button", { name: "Choose a project" }).click();
    const input = page.getByPlaceholder("Find a directory");
    await input.fill(path.basename(target));
    const option = page.getByRole("option", { name: new RegExp(path.basename(target)) });
    await expect(option).toBeVisible();
    if (capture) await page.screenshot({ path: path.join(capture, "directory-search.png") });
    await option.click();
    await expect(page.getByPlaceholder("Inherit the Agent's directory")).toHaveValue(target);
  } finally {
    await app.close();
  }
});
