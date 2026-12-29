import path from "node:path";
import { AutomationSavingsStore } from "@pwragent/sqlite-storage/automation-savings-store";
import { AutomationStore } from "@pwragent/sqlite-storage/automation-store";
import { StateDb } from "../src/main/state/state-db";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { openFactoryBoard, seedFactoryBoard } from "./fixtures/factory-board";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";

test("Factory previews recurring work from the owner without running or enrolling", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve("e2e/fixtures/smoke/replay.fixture.json"),
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    preLaunchHook: async (root) => {
      await seedFactoryBoard(root);
      const db = StateDb.open(stateDbPathForHomeRoot(root));
      try {
        const now = Date.now();
        new AutomationStore(db).createAutomation({
          id: "dreaming-schedule", backend: "codex", threadId: "thread-smoke", name: "Dreaming", taskPrompt: "",
          executionMode: "script", scriptSlug: "dreaming", status: "paused",
          schedule: { kind: "interval", every: 24, unit: "hours" }, now: now - 86400000,
        });
        const ledger = new AutomationSavingsStore(db);
        for (let i = 0; i < 4; ++i) {
          const runId = "scan-" + i;
          ledger.record(runId, { at: now - (i + 1) * 60000, kind: "workflow", slug: "release-checks",
            runId, units: 1, measuredMicros: 350000, estimatedMicros: 0 });
        }
      } finally {
        db.close();
      }
    },
  });
  try {
    const page = await openFactoryBoard(app, "sidebar");
    const capture = async (name: string) => {
      const dir = process.env.FACTORY_DREAMING_CAPTURE;
      if (dir) await page.screenshot({ path: path.join(dir, name + ".png") });
    };
    await expect(page.getByRole("tab", { name: /Board/ })).toBeVisible();
    await capture("factory");
    const trigger = page.getByRole("button", { name: "Dreaming", exact: true });
    await expect(trigger).toBeVisible();
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Dreaming" });
    // The ledger entries have no project. Newer owners offer project
    // selection and default to the board's single checkout.
    await expect(dialog).toBeVisible();
    const scope = dialog.getByRole("combobox", { name: "Scan scope" });
    if (await scope.count()) {
      await scope.click();
      await page.getByRole("option", { name: "Entire local profile" }).click();
    }
    await expect(dialog).toContainText("Paused");
    await dialog.getByRole("button", { name: "Preview scan" }).click();
    await expect(dialog).toContainText("release-checks");
    const evidence = dialog.locator("details:not([open]) > summary").filter({ hasText: "Scan evidence" });
    if (await evidence.count()) await evidence.click();
    await expect(dialog).toContainText("4 runs");
    await expect(dialog).toContainText("$1.40");
    await expect(dialog).toContainText("Paused");
    await capture("preview");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  } finally {
    await app.close();
  }
});
