import { randomInt } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import fc from "fast-check";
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

/*
 * Rule: the Board's body keeps its scroll lane whether or not the pre-PR read
 * error banner shows. The banner sits between the Board bar and the body; it
 * must take its own height, never the body's flexible row, so the body stays
 * inside the Board and below the banner and scrolls its own outcomes.
 */
test("Factory Board body keeps its scroll lane under the pre-PR error banner", async ({ page }) => {
  await page.goto("/factory-viewbar.html?theme=dark");
  await page.waitForFunction(() => window.factoryViewbar !== undefined);
  const failures: string[] = [];
  for (const width of [650, 900, 1024, 1280, 1440]) {
    for (const height of [480, 800]) {
      await page.setViewportSize({ width, height });
      for (const prePrError of [false, true]) {
        const label = `banner=${prePrError} @${width}x${height}`;
        const { board } = await page.evaluate(async (state) => {
          await window.factoryViewbar!.render(state);
          return window.factoryViewbar!.check();
        }, { view: "board" as const, mode: "kanban" as const, fleet: "busy" as const, prePrError });
        expect(board, `Board body measured for ${label}`).not.toBeNull();
        if (!board) continue;
        expect(board.bannerBottom !== null, `banner shown for ${label}`).toBe(prePrError);
        if (board.boardBottom > board.viewportHeight + 0.5) {
          failures.push(`${label}: Board ends at ${board.boardBottom}px, past the ${board.viewportHeight}px window`);
        }
        if (board.workspaceBottom > board.boardBottom + 0.5) {
          failures.push(`${label}: body ends at ${board.workspaceBottom}px, past the Board's ${board.boardBottom}px`);
        }
        if (board.bannerBottom !== null && board.bannerBottom > board.workspaceTop + 0.5) {
          failures.push(`${label}: banner ends at ${board.bannerBottom}px, under the body's top ${board.workspaceTop}px`);
        }
        if (board.queueScrollHeight <= board.queueClientHeight) {
          failures.push(
            `${label}: body does not scroll (${board.queueScrollHeight}px content in ${board.queueClientHeight}px)`,
          );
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

/*
 * Rule: the Fleet pill's headline is working + needs you, and its accessible
 * name states both counts. The 363 threads managed outside Factory, stale
 * workers and an offline Refinery are rows in the popover, never in the
 * headline. The popover opens from the keyboard and returns focus on Escape.
 */
test("Fleet pill names working and needs-you counts only, and its popover is keyboard-reachable", async ({ page }) => {
  for (const theme of ["dark", "light"] as const) {
    await page.goto(`/factory-viewbar.html?theme=${theme}`);
    await page.waitForFunction(() => window.factoryViewbar !== undefined);
    for (const width of [650, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [fleet, name] of [["busy", "2 working 0 needs you"], ["extreme", "2 working 1 needs you"]] as const) {
        await page.evaluate((state) => window.factoryViewbar!.render(state), {
          view: "backlog" as const,
          mode: "kanban" as const,
          fleet,
        });
        const pill = page.getByTestId("factory-fleet-health");
        await expect(pill, `${fleet} @${width}px (${theme})`).toHaveAccessibleName(name);
        await pill.focus();
        await page.keyboard.press("Enter");
        const popover = page.getByRole("dialog", { name: "Fleet" });
        await expect(popover).toBeVisible();
        await expect(popover.getByRole("region", { name: "Not counted above" })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(popover).toHaveCount(0);
        await expect(pill).toBeFocused();
      }
    }
  }
});

/*
 * Rule: the view bar's layout depends only on what it holds now and how wide
 * it is, never on how it got there. After any sequence of window resizes,
 * fleet changes, view switches, and the pre-PR banner coming and going, the
 * live bar settles on the layout a freshly mounted bar picks for the same
 * state, with no control overlapping another and the Board body in its lane.
 */
type ModelStep =
  | { kind: "width"; width: number }
  | { kind: "fleet"; fleet: FleetLoad }
  | { kind: "view"; view: ViewbarFixtureState["view"]; mode: ViewbarFixtureState["mode"] }
  | { kind: "banner"; prePrError: boolean }
  | { kind: "parts"; noBrief: boolean; noFleet: boolean };

interface ModelScenario {
  width: number;
  start: ViewbarFixtureState;
  steps: ModelStep[];
}

// Both sides of every breakpoint and of the content-measured switch points,
// plus anything else the window allows.
const modelWidths = fc.oneof(
  fc.constantFrom(420, 560, 561, 960, 961, 1120, 1121, 1280),
  fc.integer({ min: 420, max: 1600 }),
);
const modelViews = fc.constantFrom(...VIEWS);
const modelStep: fc.Arbitrary<ModelStep> = fc.oneof(
  fc.record({ kind: fc.constant("width" as const), width: modelWidths }),
  fc.record({ kind: fc.constant("fleet" as const), fleet: fc.constantFrom(...FLEETS) }),
  modelViews.map((view) => ({ kind: "view" as const, ...view })),
  fc.record({ kind: fc.constant("banner" as const), prePrError: fc.boolean() }),
  fc.record({ kind: fc.constant("parts" as const), noBrief: fc.boolean(), noFleet: fc.boolean() }),
);
const modelScenario: fc.Arbitrary<ModelScenario> = fc.record({
  width: modelWidths,
  start: fc.record({
    view: fc.constantFrom("queue" as const, "board" as const, "backlog" as const),
    mode: fc.constantFrom("kanban" as const, "timeline" as const),
    fleet: fc.constantFrom(...FLEETS),
    prePrError: fc.boolean(),
  }),
  steps: fc.array(modelStep, { minLength: 3, maxLength: 8, size: "max" }),
});

async function replayModel(page: Page, scenario: ModelScenario): Promise<void> {
  await page.goto("/factory-viewbar.html?theme=dark");
  await page.waitForFunction(() => window.factoryViewbar !== undefined);
  let width = scenario.width;
  let state: ViewbarFixtureState = { ...scenario.start };
  await page.setViewportSize({ width, height: 640 });
  const failures: string[] = [];
  const checkStep = async (label: string) => {
    const result = await page.evaluate(async (next) => {
      await window.factoryViewbar!.render(next);
      return window.factoryViewbar!.check();
    }, state);
    const fresh = await page.evaluate((next) => window.factoryViewbar!.freshLayout(next), state);
    const where = `${label} ${JSON.stringify(state)} @${width}px`;
    if (result.layout !== fresh) failures.push(`${where}: live bar is ${result.layout}, a fresh one is ${fresh}`);
    for (const violation of result.violations) failures.push(`${where}: [${violation.invariant}] ${violation.detail}`);
    const board = result.board;
    if (board) {
      if (board.workspaceBottom > board.boardBottom + 0.5) failures.push(`${where}: Board body leaves the Board`);
      if (board.bannerBottom !== null && board.bannerBottom > board.workspaceTop + 0.5) {
        failures.push(`${where}: banner overlaps the Board body`);
      }
    }
  };
  await checkStep("start");
  for (const [index, step] of scenario.steps.entries()) {
    if (step.kind === "width") {
      width = step.width;
      await page.setViewportSize({ width, height: 640 });
    } else if (step.kind === "fleet") {
      state = { ...state, fleet: step.fleet };
    } else if (step.kind === "view") {
      state = { ...state, view: step.view, mode: step.mode };
    } else if (step.kind === "banner") {
      state = { ...state, prePrError: step.prePrError };
    } else {
      state = { ...state, noBrief: step.noBrief, noFleet: step.noFleet };
    }
    await checkStep(`step ${index + 1} ${step.kind}`);
  }
  expect(failures, `scenario ${JSON.stringify(scenario)}`).toEqual([]);
}

// Pinned from the generated model. Each failed against a broken variant of
// useFactoryViewBarLayout and passes on the real hook.
test("view bar returns to an earlier layout when the window widens again", async ({ page }) => {
  // Caught a hook that only ever moved to later layouts: split at 560px stayed
  // split after the window grew to 1440px.
  await replayModel(page, {
    width: 560,
    start: { view: "queue", mode: "kanban", fleet: "extreme", prePrError: false },
    steps: [{ kind: "width", width: 970 }, { kind: "width", width: 1440 }],
  });
});

test("view bar re-measures when a right-cluster part appears", async ({ page }) => {
  // Caught a hook that stopped watching the right cluster's children: the
  // fleet strip came back at 1121px and the bar stayed inline over the tabs.
  // Nothing else may change in that step, since removing a watched part
  // also wakes the hook.
  await replayModel(page, {
    width: 1121,
    start: { view: "backlog", mode: "kanban", fleet: "extreme", prePrError: false, noBrief: true, noFleet: true },
    steps: [{ kind: "parts", noBrief: true, noFleet: false }],
  });
});

test.describe("generated view bar transitions", () => {
  const replaySeed = process.env.PWRAGENT_LAYOUT_SEED;
  test.skip(
    process.env.PWRAGENT_VIEWBAR_LAYOUT_SEARCH !== "1" && replaySeed === undefined,
    "Set PWRAGENT_VIEWBAR_LAYOUT_SEARCH=1 to run the generated view bar model",
  );

  test("settle on the layout a fresh bar picks", async ({ page }) => {
    const seed = Number(replaySeed ?? randomInt(-(2 ** 31), 2 ** 31));
    if (!Number.isInteger(seed) || (seed | 0) !== seed) {
      throw new Error("PWRAGENT_LAYOUT_SEED must be a signed 32-bit integer");
    }
    const scenarios = fc.sample(modelScenario, { seed, numRuns: 5 });
    for (const [index, scenario] of scenarios.entries()) {
      await test.step(`view bar seed ${seed}, case ${index + 1}`, () => replayModel(page, scenario));
    }
  });
});
