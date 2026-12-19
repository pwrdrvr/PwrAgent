import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { openFactoryBoard, seedFactoryBoard } from "./fixtures/factory-board";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_LAUNCH_CAPTURE_DIR;
const themes = captureDir ? ["light", "dark"] as const : ["dark"] as const;

for (const theme of themes) {
  test(`previews, saves and reopens PR Late with no automatic grants (${theme})`, async () => {
    const app = await launchElectronApp({
      fixturePath, appearance: { theme }, contextRailPinned: false,
      env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
      preLaunchHook: async homeRoot => { await seedFactoryBoard(homeRoot); },
    });
    try {
      const factory = await openFactoryBoard(app, "sidebar", { scope: "aster", homeView: "queue" });
      const setup = factory.getByRole("dialog", { name: "PR Late setup" });
      const button = (name: string) => setup.getByRole("button", { name, exact: true });
      const open = async () => {
        await factory.getByTestId("factory-scope").click();
        await factory.getByRole("button", { name: "PR Late setup" }).click();
        await expect(setup).toBeVisible();
      };
      await open();
      await button("Start from PR Late").click();
      await button("Preview changes").click();
      await expect(setup.getByRole("heading", { name: "Owner preview" })).toBeVisible();
      await expect(setup).toContainText("Observation only");
      await button("Save PR Late").click();
      await expect(button("Edit PR Late")).toBeVisible();
      await factory.keyboard.press("Escape");
      await expect(setup).toBeHidden();
      await open();
      await expect(button("Edit PR Late")).toBeVisible();
      const summary = setup.locator("section").filter({ has: factory.getByRole("heading", { name: /PR Late.*Observation only/i }) });
      await expect(summary).toContainText(/Open PR · Ask.*Repairs · Ask.*Merge · Observe/);
      await expect(summary.locator("ol > li")).toHaveCount(6);
      await expect(summary.locator("ol > li").nth(1)).toContainText("Saved prompt");
      await expect(summary.locator("ol > li").nth(2)).toContainText(/Auto-fix.*2 rounds/);
      await expect(summary.locator("ol > li").nth(4)).toContainText(/Verif/);
      await expect(summary.locator("ol > li").last()).toContainText("Held");
      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await summary.screenshot({ path: path.join(captureDir, `after-pr-late-${theme}.png`), animations: "disabled" });
      }
    } finally {
      await app.close();
    }
  });
}
