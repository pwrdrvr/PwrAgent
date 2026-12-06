import { randomInt } from "node:crypto";
import { expect, test } from "@playwright/test";
import { generatedLayouts, regressionLayouts } from "./scenarios";

test("sidebar lanes fit and every painted PR number stays readable", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/");
  await page.waitForFunction(() => typeof window.checkRendererLayout === "function");

  const seed = Number(process.env.PWRAGENT_LAYOUT_SEED ?? randomInt(-(2 ** 31), 2 ** 31));
  if (!Number.isInteger(seed) || (seed | 0) !== seed) {
    throw new Error("PWRAGENT_LAYOUT_SEED must be a signed 32-bit integer");
  }
  for (const { name, scenario } of [...regressionLayouts, ...generatedLayouts(seed)]) {
    await test.step(name, async () => {
      const result = await page.evaluate((layout) => window.checkRendererLayout(layout), scenario);
      expect(pageErrors).toEqual([]);
      expect(result.lanes, "measured sidebar lanes").toBeGreaterThan(0);
      expect(result.sidebarRows.length, "rendered sidebar thread rows").toBeGreaterThan(0);
      for (const row of result.sidebarRows) {
        if (scenario.density === "minimal") {
          expect(row.titleRollups, `${row.key} has a visible title-line PR rollup`).toBe(1);
        } else {
          expect(row.numberedLeads, `${row.key} has a visible numbered lead PR chip`).toBe(1);
        }
      }
      if (scenario.threads.some((thread) => thread.workerTitle)) {
        expect(result.activityLines, "rendered expanded workers and their activity").toBeGreaterThan(0);
      }
      const repoOf = (pr?: { org: string; repo: string }) => pr && `${pr.org}/${pr.repo}`;
      if (scenario.density !== "minimal" && scenario.threads.some((thread) => thread.stacked
        && repoOf(thread.prs[1]) !== repoOf(thread.prs[0]))) {
        expect(result.prefixedStackChips, "rendered a repository-prefixed sidebar stack chip").toBeGreaterThan(0);
      }
      // The transcript and review picker draw every PR of the selected thread.
      if (scenario.threads[0].prs.some((pr) => pr.reviewState === "draft")) {
        expect(result.draftBars.measured, "measured a draft PR's bar against its dot and number").toBeGreaterThan(0);
      }
      if (scenario.density !== "minimal"
        && scenario.threads.some((thread) => thread.stacked && thread.prs[1]?.reviewState === "draft")) {
        expect(result.draftBars.stacked, "measured a stacked draft PR's bar against its stack tag").toBeGreaterThan(0);
      }
      expect(result.hasAutoFix, "the Details PR row renders a visible Auto-fix button").toBe(true);
      // Details lists the PRs in the workspace's own repository, which holds
      // each scenario's lead PR.
      const workspace = repoOf(scenario.threads[0].prs[0]);
      const workspacePrs = scenario.threads[0].prs.filter((pr) => repoOf(pr) === workspace);
      expect(result.numbers.details, "measured the primary workspace's PRs in Details").toBe(workspacePrs.length);
      for (const surface of ["prs-panel", "review-picker", "transcript"]) {
        expect(result.numbers[surface] ?? 0, `measured PR numbers in ${surface}`).toBe(scenario.threads[0].prs.length);
      }
      expect(result.findings, `${name} at ${scenario.sidebarWidth}px sidebar / ${scenario.railWidth}px rail`).toEqual([]);
    });
  }
});

test("directory Unpinned and Settled dividers keep identical spacing in flow and stuck at bottom", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/");
  await page.waitForFunction(() => typeof window.checkDirectorySectionDividers === "function");

  for (const density of ["minimal", "compact", "mission-control"] as const) {
    await test.step(`collapsed Unpinned (${density})`, async () => {
      const metrics = await page.evaluate((options) => window.checkDirectorySectionDividers(options), {
        theme: "dark" as const,
        density,
        unpinnedCollapsed: true,
      });
      expect(pageErrors).toEqual([]);
      expect(metrics.unpinnedStuckAtTop, "Unpinned starts stuck at bottom").toBe(true);
      expect(metrics.settledStuckAtTop, "Settled starts stuck at bottom").toBe(true);
      expect(metrics.stuckPitch).toBeCloseTo(24, 1);
      expect(metrics.stuckGap).toBeCloseTo(0, 1);
      expect(metrics.flowPitch, "normal-flow pitch matches bottom-stuck pitch").toBeCloseTo(metrics.stuckPitch, 1);
      expect(metrics.flowGap, "stacked dividers meet flush in normal flow").toBeCloseTo(0, 1);
      expect(metrics.minSweepPitch, "pitch never compresses mid-scroll").toBeCloseTo(metrics.stuckPitch, 1);
      expect(metrics.maxSweepPitch, "pitch never stretches mid-scroll").toBeCloseTo(metrics.stuckPitch, 1);
      expect(metrics.unpinnedOriginFlowError, "Unpinned origin aligns with normal-flow top").toBeLessThanOrEqual(0.5);
      expect(metrics.settledOriginFlowError, "Settled origin aligns with normal-flow top").toBeLessThanOrEqual(0.5);
      expect(metrics.pinnedToUnpinnedGap, "card-to-Unpinned seam stays 4px").toBeCloseTo(4, 1);
    });

    await test.step(`expanded Unpinned (${density})`, async () => {
      const metrics = await page.evaluate((options) => window.checkDirectorySectionDividers(options), {
        theme: "light" as const,
        density,
        unpinnedCollapsed: false,
      });
      expect(pageErrors).toEqual([]);
      expect(metrics.unpinnedOriginFlowError, "Unpinned origin aligns with normal-flow top").toBeLessThanOrEqual(0.5);
      expect(metrics.settledOriginFlowError, "Settled origin aligns with normal-flow top").toBeLessThanOrEqual(0.5);
      expect(metrics.pinnedToUnpinnedGap, "card-to-Unpinned seam stays 4px").toBeCloseTo(4, 1);
      expect(metrics.unpinnedToRowGap, "Unpinned-to-card seam stays 4px").toBeCloseTo(4, 1);
      expect(metrics.rowToSettledGap, "card-to-Settled seam matches 4px").toBeCloseTo(4, 1);
    });
  }
});
