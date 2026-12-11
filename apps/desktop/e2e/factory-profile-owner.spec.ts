import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { openFactoryBoard } from "./fixtures/factory-board";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";

const git = promisify(execFile);
const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_FACTORY_OWNER_CAPTURE_DIR;
const baseline = process.env.PWRAGENT_FACTORY_OWNER_BASELINE === "1";

for (const theme of (captureDir ? ["light", "dark"] : ["dark"]) as ("light" | "dark")[]) {
  test(`tracks a local Git checkout and previews delivery with Federation off (${theme})`, async () => {
    let projectKey = "";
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
        projectKey = `directory:${checkout}`;
        await seedProfileOverlayState(homeRoot, {
          directoryLaunchpads: [{
            directoryKey: projectKey, directoryKind: "directory", directoryLabel: "Dormer",
            directoryPath: checkout, registeredAt: 1, createdAt: 1, updatedAt: 1,
            backend: "codex", workMode: "local", executionMode: "default", prompt: "",
          }],
        });
      },
    });
    try {
      const factory = await openFactoryBoard(app, "sidebar", { scope: "all", homeView: "queue" });
      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(650, 900);
      });
      const track = factory.getByTestId("factory-track-list").getByRole("button", { name: /Track.*Dormer/ });
      await expect(track).toBeInViewport();
      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await factory.getByTestId("factory-window").screenshot({
          path: path.join(captureDir, `factory-first-use-${baseline ? "before" : "after"}-${theme}.png`),
        });
      }
      await track.click();
      if (captureDir && baseline) {
        await expect(factory.getByRole("alert")).toContainText("Factory Autopilot requires the active owner lease.");
        return;
      }
      await expect(factory.getByTestId("factory-workflow-tracking-receipt")).toContainText("Tracking Dormer");
      const preview = await factory.evaluate((key) => (window as Window & { pwragent?: DesktopApi }).pwragent!.factoryDeliveryLoop!({
        action: "evaluate_tick", projectKey: key, dryRunOverride: true,
      }), projectKey);
      expect(preview.lastTick?.dryRun).toBe(true);
    } finally {
      await app.close();
    }
  });
}
