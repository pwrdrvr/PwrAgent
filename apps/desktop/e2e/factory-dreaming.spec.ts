import path from "node:path";
import { AutomationSavingsStore } from "@pwragent/sqlite-storage/automation-savings-store";
import { AutomationStore } from "@pwragent/sqlite-storage/automation-store";
import { StateDb } from "../src/main/state/state-db";
import { SqliteOverlayStore } from "../src/main/storage/overlay-store-sqlite";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { openFactoryBoard, seedFactoryBoard } from "./fixtures/factory-board";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";

const captureDir = process.env.FACTORY_DREAMING_CAPTURE;
function seedRecurringWorkflow(db: StateDb, now: number) {
  const ledger = new AutomationSavingsStore(db);
  for (let i = 0; i < 4; ++i) {
    const runId = "scan-" + i;
    ledger.record(runId, { at: now - (i + 1) * 60000, kind: "workflow", slug: "release-checks",
      runId, units: 1, measuredMicros: 350000, estimatedMicros: 0 });
  }
}

for (const theme of (captureDir ? ["dark", "light"] : ["dark"]) as ("light" | "dark")[]) {
  test(`Factory previews recurring work from the owner without running or enrolling (${theme})`, async () => {
    const app = await launchElectronApp({
      appearance: { theme },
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
          seedRecurringWorkflow(db, now);
        } finally {
          db.close();
        }
      },
    });
    try {
      const page = await openFactoryBoard(app, "sidebar");
      const capture = async (name: string) => {
        if (captureDir) await page.screenshot({ path: path.join(captureDir, theme + "-" + name + ".png"), animations: "disabled" });
      };
      await expect(page.getByRole("tab", { name: /Board/ })).toBeVisible();
      await capture("factory");
      const trigger = page.getByRole("tab", { name: /^Dreaming/ });
      await expect(trigger).toBeVisible();
      await trigger.click();
      const dialog = page.getByRole("tabpanel", { name: "Dreaming" });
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
      if (captureDir) {
        const nativeWindow = await app.electronApp.browserWindow(page);
        for (const width of [650, 1100, 1440]) {
          await nativeWindow.evaluate((window, size) => window.setContentSize(size, 900), width);
          await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
          await capture(String(width));
        }
      }
      await trigger.focus();
      await page.keyboard.press("ArrowLeft");
      await expect(page.getByRole("tab", { name: /^Backlog/ })).toBeFocused();
      await app.window.evaluate(() => (window as unknown as { pwragent: DesktopApi }).pwragent.openFactoryWindow!("dreaming"));
      await expect(trigger).toHaveAttribute("aria-selected", "true");
      await expect(dialog).toContainText("release-checks");
    } finally {
      await app.close();
    }
  });
}

test("a local owner turns repeated work into one reviewable worktree offer for the selected project", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve("e2e/fixtures/smoke/replay.fixture.json"),
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    async preLaunchHook(root) {
      await seedFactoryBoard(root);
      const db = StateDb.open(stateDbPathForHomeRoot(root));
      try {
        const overlays = new SqliteOverlayStore(db);
        const actor = { backend: "codex" as const, threadId: "thread-smoke" };
        await overlays.setThreadAgent({ ...actor, agent: { name: "Release desk" } });
        await overlays.setThreadExecutionMode({ ...actor, executionMode: "full-access" });
        seedRecurringWorkflow(db, Date.now());
      } finally {
        db.close();
      }
    },
  });
  try {
    const page = await openFactoryBoard(app, "sidebar");
    const tab = page.getByRole("tab", { name: /^Dreaming/ });
    await tab.click();
    const panel = page.getByRole("tabpanel", { name: "Dreaming" });
    await panel.getByRole("combobox", { name: "Scan scope" }).click();
    await page.getByRole("option", { name: "Entire local profile" }).click();
    await panel.getByRole("combobox", { name: "Unassigned work destination" }).click();
    await page.getByRole("option", { name: /Unassigned → Aster/ }).click();
    await panel.getByRole("combobox", { name: "Dreaming Agent" }).click();
    await page.getByRole("option", { name: "Release desk" }).click();
    await panel.getByRole("button", { name: "Preview scan" }).click();
    await expect(panel).toContainText("No paid classification needed");
    await expect(panel).toContainText("release-checks");
    const capture = async (stage: string) => {
      if (captureDir) await page.screenshot({ path: path.join(captureDir, `owner-${stage}.png`), animations: "disabled" });
    };
    await capture("destination");
    const status = () => page.evaluate(() =>
      (window as unknown as { pwragent: DesktopApi }).pwragent.dreaming!({ action: "status" }));
    expect((await status()).scans ?? []).toHaveLength(0);
    await panel.getByRole("button", { name: "Run now" }).click();
    await expect(panel).toContainText("Run requested");
    await expect.poll(async () => (await status()).scans?.[0]?.open.length).toBe(1);
    const saved = await status();
    expect(saved.scans).toMatchObject([{
      targetProjectKey: expect.stringMatching(/\/aster$/),
      actor: { backend: "codex", threadId: "thread-smoke" },
      open: [{ key: expect.stringMatching(/^dream-build-/) }],
    }]);
    expect(saved.startedFixes ?? []).toHaveLength(0);
    await panel.getByRole("button", { name: "Refresh" }).click();
    const review = panel.getByText("Review to-do", { exact: true });
    await expect(review).toBeVisible();
    await capture("offer");
    await review.click();
    await expect(panel.getByRole("button", { name: "Start in worktree" })).toBeEnabled();
    await expect(panel).toContainText("Default Access");
    await capture("review");
    await page.keyboard.press("Escape");
    await expect(review).toBeFocused();
    expect((await status()).scans).toEqual(saved.scans);
  } finally {
    await app.close();
  }
});
