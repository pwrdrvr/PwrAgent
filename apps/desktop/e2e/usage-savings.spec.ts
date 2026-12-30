import path from "node:path";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";
import { StateDb } from "../src/main/state/state-db";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { AutomationSavingsStore } from "@pwragent/sqlite-storage/automation-savings-store";
import { AutomationStore } from "@pwragent/sqlite-storage/automation-store";
import { ThreadTodoStore } from "../src/main/storage/thread-todo-store";

/**
 * Cards as the Dreaming workflow writes them, in the thread its schedule runs
 * in. The last carries a draft too long for the card detail, so its detail
 * keeps only the evidence and the draft rides the message prompt's first line.
 */
const dreamingCards = [
  ["script test", "pr-checks-summary", "Token Miser · 42 runs in 7 days · 1.86 USD · 610000 tokens", "script_test"],
  ["routing rule test", "ci-log-digest", "Token Miser · 18 runs in 7 days · 0.74 USD · 240000 tokens", "routing_rule_test"],
  ["workflow validate", "release-checks", "Factory · 9 runs in 7 days · 2.10 USD · 820000 tokens", "workflow_validate"],
] as const;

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
          const automations = new AutomationStore(db);
          automations.createAutomation({
            id: "dreaming-schedule", backend: "codex", threadId: "thread-smoke", name: "Dreaming", taskPrompt: "",
            executionMode: "script", scriptSlug: "dreaming", status: "enabled",
            schedule: { kind: "interval", every: 24, unit: "hours" }, nextRunAt: now + 6 * 3600000, now: now - 86400000,
          });
          automations.createRun({ id: "dreaming-last-run", automationId: "dreaming-schedule", trigger: "scheduled", now: now - 18 * 3600000 });
          automations.markRunTerminal({ runId: "dreaming-last-run", status: "completed", now: now - 18 * 3600000 + 40000 });
          const todos = new ThreadTodoStore(db);
          for (const [index, [tool, slug, evidence, name]] of dreamingCards.entries()) {
            const long = index === dreamingCards.length - 1;
            const draft = name + " " + JSON.stringify(long ? { slug, steps: Array(40).fill("verify " + slug) } : { slug });
            const line = evidence + ". Test this draft with " + draft;
            todos.insert({
              id: "dreaming-" + slug, backend: "codex", threadId: "thread-smoke", key: "dreaming-" + slug, kind: "handoff",
              title: "Review " + tool + " for " + slug,
              detail: long ? evidence : line,
              action: {
                type: "send_message",
                prompt: line + "\nReport the test result and assess fit. Do not publish or change any configuration.",
                target: { backend: "codex", threadId: "thread-smoke" },
              },
              now,
            });
          }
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
      const slider = page.getByRole("slider", { name: "Modeled savings per day" });
      await expect(slider).toBeVisible();
      await expect(page.locator(".savings-tables tbody tr")).toHaveCount(10);
      const open = page.getByRole("button", { name: "Open Dreaming in Factory" });
      await expect(open).toBeVisible();
      await expect(page.getByRole("button", { name: "Preview scan" })).toHaveCount(0);
      for (const width of [1440, 1100, 820, 650]) {
        await browser.evaluate((win, w) => win.setContentSize(w, 860), width);
        await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        const geometry = await page.locator(".savings-view").evaluate((root) => {
          const controls = [...root.querySelectorAll("button, [role=slider]")];
          const tables = [...root.querySelectorAll(".savings-tables table")].map((node) => node.getBoundingClientRect());
          // Hit-test each control and restore scroll positions.
          const scrollers: Element[] = [];
          for (let node: Element | null = root; node; node = node.parentElement) scrollers.push(node);
          const scrolled = scrollers.map((node) => [node.scrollTop, node.scrollLeft] as const);
          const misses = controls.filter((node) => {
            node.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
            const rect = node.getBoundingClientRect();
            return !node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }).map((node) => node.outerHTML.slice(0, 100));
          scrollers.forEach((node, index) => { [node.scrollTop, node.scrollLeft] = scrolled[index]!; });
          return {
            width: root.clientWidth, content: root.scrollWidth, controls: controls.length, misses,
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
      const factoryPromise = app.electronApp.waitForEvent("window");
      await open.click();
      const factory = await factoryPromise;
      const dreaming = factory.getByRole("tabpanel", { name: "Dreaming" });
      await expect(dreaming).toBeVisible();
      await expect(dreaming).toContainText("Scheduled · Daily");
      await expect(dreaming.getByText("Review to-do")).toHaveCount(dreamingCards.length);
      for (const [tool, slug, evidence] of dreamingCards) {
        await dreaming.locator(".factory-dream__row").filter({ hasText: "Review " + tool + " for " + slug })
          .getByText("Review to-do").click();
        const review = factory.getByRole("dialog");
        await expect(review.locator("pre")).toHaveText(/^\w+ \{"slug":/);
        await expect(review).toContainText(evidence);
        await factory.keyboard.press("Escape");
      }
      await dreaming.getByRole("button", { name: "Preview scan" }).click();
      await expect(dreaming).toContainText("Scan evidence");
      await factory.getByRole("button", { name: "Back to projects" }).click();
      await expect(dreaming).toHaveCount(0);
      await open.click();
      await expect(dreaming).toBeVisible();
      await slider.focus();
      await slider.press("Home");
      await expect(slider).toHaveAttribute("aria-valuenow", "1");
      await slider.press("ArrowRight");
      await expect(slider).toHaveAttribute("aria-valuenow", "2");
      await expect(slider).toHaveAttribute("aria-valuetext", /Modeled savings .*Avoided turns worth .*Measured spend .*Estimated spend/);
      await page.getByRole("button", { name: "90d", exact: true }).click();
      await expect(slider).toHaveAttribute("aria-valuemax", "90");
      await page.getByRole("button", { name: "Smart", exact: true }).click();
      await expect(page.getByText("10 min per avoided turn")).toBeVisible();
    } finally {
      await app.close();
    }
  });
}
