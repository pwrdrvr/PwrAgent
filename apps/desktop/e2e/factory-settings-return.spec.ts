import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { openFactoryBoard } from "./fixtures/factory-board";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";

const git = promisify(execFile);
const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_FACTORY_RETURN_CAPTURE_DIR;

/*
 * I5. Rule: Connect on a Factory tracker row opens that tracker's Settings
 * section in the main window, and Back to Factory brings the Factory window
 * forward on the project and view Connect was pressed from: raised when it
 * is still open, reopened when it was closed in between.
 */
for (const theme of (captureDir ? ["light", "dark"] : ["dark"]) as ("light" | "dark")[]) {
  test(`Connect round-trips through Settings back to the same Factory place (${theme})`, async () => {
    const app = await launchElectronApp({
      fixturePath,
      appearance: { theme },
      env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
      preLaunchHook: async (homeRoot) => {
        const checkout = path.join(await realpath(homeRoot), "Dormer");
        await mkdir(checkout);
        await git("git", ["init", "--template=", "-b", "main"], { cwd: checkout });
        await git("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
          "commit", "--allow-empty", "--no-gpg-sign", "-m", "Dormer base"], { cwd: checkout });
        await seedProfileOverlayState(homeRoot, {
          directoryLaunchpads: [{
            directoryKey: `directory:${checkout}`, directoryKind: "directory", directoryLabel: "Dormer",
            directoryPath: checkout, registeredAt: 1, createdAt: 1, updatedAt: 1,
            backend: "codex", workMode: "local", executionMode: "default", prompt: "",
          }],
        });
      },
    });
    try {
      const focusedUrl = () => app.electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getFocusedWindow()?.webContents.getURL() ?? "");
      const factoryWindowCount = () => app.electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().filter((window) => window.webContents.getURL().endsWith("#factory")).length);
      const returnBar = app.window.getByTestId("settings-factory-return");
      const connectLinear = async (factory: Page) => {
        const trackers = factory.getByTestId("factory-trackers");
        await expect(trackers).toBeVisible();
        await trackers.getByTestId("factory-connect-linear").click();
        await expect(returnBar).toContainText("Connecting Linear · Dormer · Backlog");
        await expect(app.window.getByRole("button", { name: "Back to Factory", exact: true })).toBeVisible();
      };
      const expectBacklog = async (factory: Page) => {
        await expect(factory.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }))
          .toHaveAttribute("aria-selected", "true");
        await expect(factory.getByTestId("factory-scope")).toContainText("Dormer");
      };

      let factory = await openFactoryBoard(app, "sidebar", { scope: "all", homeView: "queue" });
      await factory.getByTestId("factory-track-list").getByRole("button", { name: /Track.*Dormer/ }).click();
      await expect(factory.getByTestId("factory-workflow-tracking-receipt")).toContainText("Tracking Dormer");
      await factory.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();

      // Raised: Factory moves on while Settings is open, and Back puts it back.
      await connectLinear(factory);
      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await returnBar.screenshot({ path: path.join(captureDir, `settings-return-bar-${theme}.png`) });
      }
      await factory.getByTestId("factory-views").getByRole("tab", { name: /^Board/ }).click();
      await app.window.getByRole("button", { name: "Back to Factory", exact: true }).click();
      await expect(returnBar).toHaveCount(0);
      await expect.poll(focusedUrl).toMatch(/#factory$/);
      await expectBacklog(factory);

      // Reopened: the Factory window is closed during the detour.
      await connectLinear(factory);
      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.close();
      });
      await expect.poll(factoryWindowCount).toBe(0);
      const [reopened] = await Promise.all([
        app.electronApp.waitForEvent("window", { timeout: 10_000 }),
        app.window.getByRole("button", { name: "Back to Factory", exact: true }).click(),
      ]);
      factory = reopened;
      await expect(returnBar).toHaveCount(0);
      await expectBacklog(factory);
      expect(await factoryWindowCount()).toBe(1);

      // Stay in Settings forgets the way back without moving Factory.
      await connectLinear(factory);
      await factory.getByTestId("factory-views").getByRole("tab", { name: /^Board/ }).click();
      await app.window.getByRole("button", { name: "Stay in Settings", exact: true }).click();
      await expect(returnBar).toHaveCount(0);
      await factory.bringToFront();
      await factory.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(factory.getByTestId("factory-views").getByRole("tab", { name: /^Board/ }))
        .toHaveAttribute("aria-selected", "true");
    } finally {
      await app.close();
    }
  });
}
