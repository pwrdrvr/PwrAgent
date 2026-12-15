import path from "node:path";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";
import { StateDb } from "../src/main/state/state-db";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { AutomationSavingsStore } from "@pwragent/sqlite-storage/automation-savings-store";

for (const theme of ["dark", "light"] as const) {
  test("Usage savings keeps all data and controls visible in " + theme, async () => {
    const app = await launchElectronApp({
      fixturePath: path.resolve("e2e/fixtures/smoke/replay.fixture.json"),
      appearance: { theme },
      preLaunchHook: async (root) => {
        const db = StateDb.open(stateDbPathForHomeRoot(root));
        try {
          const ledger = new AutomationSavingsStore(db);
          const now = Date.now();
          db.raw.transaction(() => {
            for (let d = 0; d < 30; d++) {
              for (let i = 0; i < 15 + (d * 13 % 23) + (30 - d); i++) {
                const workflow = i % 3 !== 0;
                const runId = d + "-" + i;
                const names = workflow
                  ? ["pr-ready-to-merge", "ci-red-triage-and-fix", "factory-issue-delivery", "release-checks", "weekly-maintenance"]
                  : ["pr-preflight-check", "ci-failure-classifier", "stale-todo-sweeper", "sync-milestones", "verify-dependencies"];
                ledger.record(runId, { at: now - d * 86400000, kind: workflow ? "workflow" : "script",
                  slug: names[Math.floor((i % 10) / 2)]!, runId, units: workflow ? 4 : 1,
                  measuredMicros: workflow ? (i % 5 + 1) * 53000 : 0, estimatedMicros: 0 });
              }
            }
          })();
        } finally {
          db.close();
        }
      },
    });
    try {
      const opened = app.electronApp.waitForEvent("window");
      await app.window.evaluate(() => (window as unknown as { pwragent: DesktopApi }).pwragent.openUsageActivity!());
      const page = await opened;
      await page.emulateMedia({ reducedMotion: "reduce" });
      const browser = await app.electronApp.browserWindow(page);
      const savings = page.getByRole("button", { name: "Savings", exact: true });
      await savings.click();
      const slider = page.getByRole("slider", { name: "Saved per day" });
      await expect(slider).toBeVisible();
      await expect(page.locator(".savings-tables tbody tr")).toHaveCount(10);
      for (const width of [1440, 1100, 820, 650]) {
        await browser.evaluate((win, w) => win.setContentSize(w, 860), width);
        await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        const geometry = await page.locator(".savings-view").evaluate((root) => {
          const controls = [...root.querySelectorAll("button, [role=slider]")];
          const tables = [...root.querySelectorAll("table")].map((node) => node.getBoundingClientRect());
          return {
            width: root.clientWidth, content: root.scrollWidth, controls: controls.length,
            misses: controls.filter((node) => {
              const rect = node.getBoundingClientRect();
              return !node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            }).map((node) => node.outerHTML.slice(0, 100)),
            clipped: [...root.querySelectorAll("th, td, dd, button")].filter((node) =>
              !node.clientWidth || node.scrollWidth > node.clientWidth + 1).map((node) => node.textContent),
            stacked: tables[1]!.top >= tables[0]!.bottom,
          };
        });
        expect(geometry.controls).toBeGreaterThanOrEqual(10);
        expect(geometry.content).toBeLessThanOrEqual(geometry.width + 1);
        expect(geometry.misses).toEqual([]);
        expect(geometry.clipped).toEqual([]);
        expect(geometry.stacked).toBe(width <= 1040);
      }
      await slider.focus();
      await slider.press("Home");
      await expect(slider).toHaveAttribute("aria-valuenow", "1");
      await slider.press("ArrowRight");
      await expect(slider).toHaveAttribute("aria-valuenow", "2");
      await expect(slider).toHaveAttribute("aria-valuetext", /Measured spend.*LLM spend.*Substituted-run cost/);
      await page.getByRole("button", { name: "90d", exact: true }).click();
      await expect(slider).toHaveAttribute("aria-valuemax", "90");
      await page.getByRole("button", { name: "smart", exact: true }).click();
      await expect(page.getByText(/10 min each/)).toBeVisible();
    } finally {
      await app.close();
    }
  });
}
