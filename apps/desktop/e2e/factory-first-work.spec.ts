import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { openFactoryBoard } from "./fixtures/factory-board";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";

const git = promisify(execFile);
const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_FACTORY_FIRST_WORK_CAPTURE_DIR;
const baseline = process.env.PWRAGENT_FACTORY_FIRST_WORK_BASELINE === "1";

for (const theme of (captureDir ? ["light", "dark"] : ["dark"]) as ("light" | "dark")[]) {
  test(`starts the first Local item with Federation off (${theme})`, async () => {
    const title = "Document how Dormer starts";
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
      const factory = await openFactoryBoard(app, "sidebar", { scope: "all", homeView: "queue" });
      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(650, 900);
      });
      const capture = async (name: string) => {
        if (!captureDir) return;
        await mkdir(captureDir, { recursive: true });
        await factory.getByTestId("factory-window").screenshot({ path: path.join(captureDir, `${name}-${theme}.png`) });
      };
      const track = factory.getByTestId("factory-track-list").getByRole("button", { name: /Track.*Dormer/ });
      if (baseline) await capture("pwr547-before");
      await track.click();
      if (baseline) {
        await expect(factory.getByRole("alert")).toContainText("Factory Autopilot requires the active owner lease.");
      }
      await expect(factory.getByTestId("factory-workflow-tracking-receipt")).toContainText("Tracking Dormer");
      await factory.getByRole("tab", { name: /Backlog/ }).click();
      await expect(factory.getByTestId("factory-first-work")).toContainText("Setup finishes when the first item starts");
      await factory.getByRole("button", { name: "Add work", exact: true }).click();
      await factory.getByRole("textbox", { name: "Work title" }).fill(title);
      await factory.getByRole("button", { name: "Add to Backlog", exact: true }).click();
      await expect(factory.getByRole("listitem").filter({ hasText: title })).toContainText("Ready");
      await expect(factory.getByTestId("factory-first-work")).toContainText("Setup finishes when the first item starts");
      await capture("pwr547-after");
      await factory.getByRole("button", { name: "Go Live", exact: true }).click();
      await expect(factory.getByTestId("factory-first-work")).toContainText("First work started", { timeout: 60_000 });
      await expect(factory.getByTestId("factory-first-work").getByRole("button", { name: "Open thread" })).toBeVisible();
    } finally {
      await app.close();
    }
  });
}
