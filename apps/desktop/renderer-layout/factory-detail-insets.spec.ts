import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { FactoryFaultInjectionKind } from "./factory-v3-1-fixture";

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../.local/factory-detail-insets-screenshots");

const VIEWPORTS: ReadonlyArray<{ label: string; width: number; height: number; split: boolean }> = [
  { label: "wide-1440", width: 1440, height: 900, split: true },
  { label: "medium-900", width: 900, height: 800, split: true },
  { label: "narrow-650", width: 650, height: 760, split: false },
  { label: "narrow-440", width: 440, height: 760, split: false },
];

const THEMES = ["dark", "light"] as const;

const LOCAL_ROW = ".factory-rail-row[data-local='true'] .factory-rail-row__select";
const PR_ROW = ".factory-rail-row:has(.factory-rail-row__num) .factory-rail-row__select";
const SPEC_CHIP = ".factory-rail-row .factory-spec-chip";

async function openFactory(page: Page, theme: "dark" | "light" = "dark"): Promise<void> {
  await page.goto(`/factory-v3-1.html?theme=${theme}&local=1&spec=1`);
  await expect(page.locator(LOCAL_ROW)).toHaveCount(1);
  await expect(page.locator(SPEC_CHIP)).toHaveCount(1);
  await page.evaluate(() => window.factoryInvariants!.waitSettled());
}

async function resetFactory(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.evaluate((nextTheme) => window.factoryInvariants!.reset(nextTheme), theme);
  await expect(page.locator(LOCAL_ROW)).toHaveCount(1);
  await expect(page.locator(SPEC_CHIP)).toHaveCount(1);
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => window.factoryInvariants!.waitSettled());
}

async function expectDetailPaneLaws(
  page: Page,
  where: string,
  expectedPane: string,
  minStackedPairs = 2,
): Promise<void> {
  const result = await page.evaluate(() => window.factoryInvariants!.checkDetailPanes());
  const pane = result.panes.find((entry) => entry.label === expectedPane);
  expect(pane, `${expectedPane} is measured at ${where}; saw ${result.panes.map((p) => p.label).join(", ")}`).toBeDefined();
  expect(pane!.checkedBoxes, `${expectedPane} glyphs and bordered boxes at ${where}`).toBeGreaterThan(10);
  expect(pane!.checkedPairs, `${expectedPane} stacked sections at ${where}`).toBeGreaterThanOrEqual(minStackedPairs);
  expect(result.violations, `detail pane spacing at ${where}`).toEqual([]);

  const surface = await page.evaluate(() => window.factoryInvariants!.checkSurface({
    surface: "factory-detail",
    allowHorizontalScrollSelector: ".factory-kanban, .factory-board__scroll",
  }));
  expect(surface.stats.checkedLanes, `scroll lanes at ${where}`).toBeGreaterThan(0);
  expect(
    surface.violations.filter((violation) => violation.invariant === "no-horizontal-overflow"
      || violation.invariant === "control-clipped"),
    `horizontal overflow at ${where}`,
  ).toEqual([]);
}

test.describe("Factory detail pane spacing", () => {
  // Rule: every Factory detail pane keeps its glyphs and bordered boxes at
  // least 16px off the split divider and the window edge, never more than
  // 32px (one padding layer, never two), starts at least 10px below its top
  // edge, and separates stacked sections; Queue rail marks keep a gap before
  // the title, whether a PR number, branch mark, or spec chip. Checked in
  // Queue split view and the Board drawer, for the pre-PR local drawer and
  // the PR decision drawer, from 1440px to 440px.
  test("detail panes keep a 16-32px inset, section gaps, and rail icon gaps from 1440px to 440px", async ({ page }) => {
    // Eight viewport and theme passes, four panes each.
    test.setTimeout(120_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await openFactory(page, THEMES[0]);

    for (const { vp, theme } of VIEWPORTS.flatMap((vp) => THEMES.map((theme) => ({ vp, theme })))) {
      await test.step(`${vp.label} (${vp.width}x${vp.height}) ${theme}`, async () => {
        await page.setViewportSize({ width: vp.width, height: vp.height });

        // Queue rail marks, then the PR decision drawer.
        await resetFactory(page, theme);
        const rail = await page.evaluate(() => window.factoryInvariants!.checkDetailPanes());
        expect(rail.railMarks, `rail marks measured at ${vp.label} ${theme}`).toBeGreaterThan(2);
        expect(
          rail.violations.filter((violation) => violation.invariant === "inline-icon-gap"),
          `rail icon gaps at ${vp.label} ${theme}`,
        ).toEqual([]);
        await page.locator(PR_ROW).first().click();
        await settle(page);
        await expectDetailPaneLaws(page, `${vp.label} ${theme} queue PR drawer`, "factory-decision-drawer");

        // Queue split view with the pre-PR local drawer.
        await resetFactory(page, theme);
        await page.locator(LOCAL_ROW).click();
        await expect(page.getByTestId("factory-local-drawer")).toBeVisible();
        await settle(page);
        if (vp.split) await expect(page.getByTestId("factory-queue-rail")).toBeVisible();
        await expectDetailPaneLaws(page, `${vp.label} ${theme} queue local drawer`, "factory-local-drawer");

        // The guided setup step pane (production wraps it in the same drawer).
        // Below 480px the Setup pill hides and setup opens from the rail strip.
        await resetFactory(page, theme);
        if (vp.width > 480) {
          await page.getByTestId("factory-setup-pill").click();
        } else {
          await page.getByTestId("factory-setup-collapsed").getByRole("button", { name: "Review" }).click();
        }
        await expect(page.getByRole("region", { name: "Factory setup" })).toBeVisible();
        await settle(page);
        await expectDetailPaneLaws(page, `${vp.label} ${theme} setup step pane`, "Factory setup", 0);

        // The same drawers opened from the Board.
        await resetFactory(page, theme);
        await page.locator(LOCAL_ROW).click();
        await settle(page);
        await page.getByTestId("factory-views").getByRole("tab", { name: /^Board/ }).click();
        await page.getByTestId("factory-board-mode").getByRole("tab", { name: "Kanban" }).click();
        await settle(page);
        await page.locator(".factory-card--local .factory-card__open").click();
        await expect(page.getByTestId("factory-local-drawer")).toBeVisible();
        await settle(page);
        await expectDetailPaneLaws(page, `${vp.label} ${theme} board local drawer`, "factory-local-drawer");
      });
    }

    expect(pageErrors, "no uncaught page errors").toEqual([]);
  });

  test("mutation kill-power: unpadded panes, doubled padding, and collapsed rail gaps fail", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openFactory(page);
    await page.locator(LOCAL_ROW).click();
    await expect(page.getByTestId("factory-local-drawer")).toBeVisible();
    await settle(page);

    const run = async (fault: FactoryFaultInjectionKind) => {
      await page.evaluate((f) => window.factoryInvariants!.injectFault(f), fault);
      return page.evaluate(() => window.factoryInvariants!.checkDetailPanes().violations);
    };

    expect(await run("none")).toEqual([]);
    const unpadded = await run("detail-pane-unpadded");
    expect(unpadded.some((violation) => violation.invariant === "pane-content-inset")).toBe(true);
    expect(unpadded.some((violation) => violation.invariant === "stacked-section-gap")).toBe(true);
    const doubled = await run("detail-pane-double-padding");
    expect(doubled.some((violation) => violation.invariant === "pane-content-inset"
      && violation.detail.includes("padded twice"))).toBe(true);
    const collapsed = await run("rail-mark-gap-collapsed");
    expect(collapsed.some((violation) => violation.invariant === "inline-icon-gap")).toBe(true);
    expect(await run("none")).toEqual([]);
  });

  // Screenshots for the pull request: set FACTORY_DETAIL_SCREENSHOTS=1.
  for (const theme of THEMES) {
    test(`captures the Queue local drawer and the setup step pane (${theme})`, async ({ page }) => {
      test.skip(process.env.FACTORY_DETAIL_SCREENSHOTS !== "1", "screenshots are captured on request");
      await mkdir(SCREENSHOT_DIR, { recursive: true });
      await page.setViewportSize({ width: 1280, height: 860 });
      await openFactory(page, theme);
      await page.locator(LOCAL_ROW).click();
      await expect(page.getByTestId("factory-local-drawer")).toBeVisible();
      await settle(page);
      const tag = process.env.FACTORY_DETAIL_SCREENSHOT_TAG ?? "current";
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `queue-local-drawer-${tag}-${theme}.png`) });

      await page.getByTestId("factory-setup-pill").click();
      await expect(page.getByRole("region", { name: "Factory setup" })).toBeVisible();
      await settle(page);
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `setup-step-pane-${tag}-${theme}.png`) });
    });
  }
});
