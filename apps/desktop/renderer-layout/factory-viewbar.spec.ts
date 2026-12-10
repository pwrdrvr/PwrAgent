import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { FleetLoad, ViewbarFixtureState } from "./factory-viewbar-fixture";

/*
 * Rule: no two Factory top-bar controls ever share pixels, none leaves its bar
 * or the viewport, and no bar grows content taller than itself — in every
 * view, at every width the window allows, with every control showing.
 *
 * The operator's screenshot: at desktop widths the Board's Kanban | Timeline
 * switch, a busy fleet strip, Brief, Updated now, Refresh, and Help outgrew
 * the right track of the symmetric viewbar grid, and the cluster painted
 * leftward over Queue | Board | Backlog. A fleet strip lighting every segment
 * is wider than any width breakpoint can budget for, so "extreme" checks the
 * bar's content-measured fallback (factory-viewbar-layout.ts) too.
 */

// The Factory window's 420px minimum, the audited widths, and both sides of
// each container breakpoint the bars change layout at: right cluster on its
// own row ≤560, tabs on their own row ≤960, compact read status ≤1120.
const WIDTHS = [420, 560, 561, 650, 881, 900, 960, 961, 1024, 1081, 1121, 1280, 1440];

const VIEWS: ReadonlyArray<Pick<ViewbarFixtureState, "view" | "mode">> = [
  { view: "queue", mode: "kanban" },
  { view: "board", mode: "kanban" },
  { view: "board", mode: "timeline" },
  { view: "backlog", mode: "kanban" },
];

const FLEETS: readonly FleetLoad[] = ["busy", "extreme"];

test("Factory top-bar controls never overlap, clip, or overflow", async ({ page }) => {
  await page.goto("/factory-viewbar.html?theme=dark");
  await page.waitForFunction(() => window.factoryViewbar !== undefined);
  const failures: string[] = [];
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 600 });
    for (const fleet of FLEETS) {
      for (const view of VIEWS) {
        const label = `${view.view}/${view.mode} fleet=${fleet} @${width}px`;
        const result = await page.evaluate(async (state) => {
          await window.factoryViewbar!.render(state);
          return window.factoryViewbar!.check();
        }, { ...view, fleet });
        const viewbar = result.bars.find((bar) => bar.bar === "factory-viewbar");
        // Non-vacuity: scope, three tabs and their group, fleet, Brief, status, Refresh, Help.
        expect(viewbar?.units ?? 0, `viewbar units measured for ${label}`).toBeGreaterThanOrEqual(9);
        expect(result.hitTested, `controls hit-tested for ${label}`).toBeGreaterThan(6);
        // Priority truncation: the scope's name stays readable however much
        // the right cluster holds ("All tracked · 6" is about 80px).
        if (result.scopeLabelWidth < 64) {
          failures.push(`${label}: scope label squeezed to ${result.scopeLabelWidth.toFixed(1)}px`);
        }
        if (view.view === "board") {
          expect(
            await page.getByTestId("factory-board-mode").isVisible(),
            `Board layout switch shown for ${label}`,
          ).toBe(true);
          if ((result.boardSummaryWidth ?? 0) < 40) {
            failures.push(`${label}: Board counts squeezed to ${result.boardSummaryWidth?.toFixed(1)}px`);
          }
        }
        for (const violation of result.violations) {
          failures.push(`${label}: [${violation.invariant}] ${violation.detail}`);
        }
      }
    }
  }
  expect(failures).toEqual([]);
});

test("Factory top bar passes axe in light and dark on the Board", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  for (const theme of ["dark", "light"] as const) {
    await page.goto(`/factory-viewbar.html?theme=${theme}`);
    await page.waitForFunction(() => window.factoryViewbar !== undefined);
    await page.evaluate(() => window.factoryViewbar!.render({ view: "board", mode: "kanban", fleet: "busy" }));
    const axe = await runAxeAudit(page);
    expect(
      axe.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
      `Factory top bar axe violations (${theme})`,
    ).toEqual([]);
  }
});
