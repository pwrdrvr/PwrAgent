import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { openFactoryBoard, seedFactoryBoard } from "./fixtures/factory-board";
import { serveFactoryTimelineBoard } from "./fixtures/factory-timeline-board";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_FACTORY_CAPTURE_DIR;
const captureBaseline = process.env.PWRAGENT_FACTORY_CAPTURE_BASELINE === "1";

async function resizeFactory(
  app: Awaited<ReturnType<typeof launchElectronApp>>,
  factory: Page,
  width: number,
  height: number,
) {
  await app.electronApp.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(size.width, size.height);
  }, { width, height });
  await expect.poll(() => factory.evaluate(() => window.innerWidth)).toBe(width);
}

test("switches to Timeline, supports keyboard/hover-card/collapse, zooms 55+ PRs responsively with zero CLS, and passes WCAG AA", async () => {
  const app = await launchElectronApp({
    fixturePath,
    appearance: { theme: "dark" },
    contextRailPinned: false,
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    preLaunchHook: async (homeRoot) => { await seedFactoryBoard(homeRoot); },
  });

  try {
    const factory = await openFactoryBoard(app);
    await factory.emulateMedia({ reducedMotion: "reduce" });
    await resizeFactory(app, factory, 1440, 900);
    await serveFactoryTimelineBoard(app.electronApp, { count: 55 });
    await factory.getByRole("button", { name: "Refresh pull requests", exact: true }).click();

    // Switch to Timeline view
    const boardViewGroup = factory.getByRole("group", { name: "Board view", exact: true });
    await boardViewGroup.getByRole("button", { name: "Timeline", exact: true }).click();
    const timeline = factory.getByTestId("factory-timeline-view");
    await expect(timeline).toBeVisible();

    // Active agents strip & peer indicator
    const agentsStrip = timeline.getByRole("region", { name: "Active agents", exact: true });
    await expect(agentsStrip).toBeVisible();
    await expect(agentsStrip.getByText(/\d+ on peers/)).toBeVisible();

    // Reload health label so the contrived MacBook Pro host label is applied before screenshots.
    await factory.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(timeline.getByText(/MacBook Pro/).first()).toBeVisible();

    // Dwell summary band shows real non-zero dwell time and callout chips
    await expect(timeline.getByRole("heading", { name: "Where the last 30 hours went", exact: true })).toBeVisible();
    await expect(timeline.getByText(/Ready, not queued · longest ready/)).toBeVisible();

    // Drafts group starts collapsed and expands on click
    const draftsHeader = timeline.getByRole("button", { name: /^Drafts\b/ });
    await expect(draftsHeader).toHaveAttribute("aria-expanded", "false");
    await draftsHeader.click();
    await expect(draftsHeader).toHaveAttribute("aria-expanded", "true");

    // Fixed geometry contract: 34px group headers, 58px PR rows
    const geometry = await factory.evaluate(() => {
      const header = document.querySelector<HTMLElement>(".factory-timeline__group-header");
      const row = document.querySelector<HTMLElement>(".factory-timeline__row");
      const lane = document.querySelector<HTMLElement>(".factory-timeline__lane");
      return {
        headerHeight: header?.getBoundingClientRect().height ?? 0,
        rowHeight: row?.getBoundingClientRect().height ?? 0,
        laneHeight: lane?.getBoundingClientRect().height ?? 0,
      };
    });
    expect(geometry.headerHeight).toBe(34);
    expect(geometry.rowHeight).toBe(58);
    expect(geometry.laneHeight).toBe(58);

    // Zoom with 55+ rows updates CSS custom properties smoothly (<16ms frame budget)
    const canvas = factory.getByTestId("factory-timeline-canvas");
    await expect(canvas).toHaveAttribute("data-zoom", "narrow");
    const zoomIn = timeline.getByRole("button", { name: "Zoom in", exact: true });
    const zoomOut = timeline.getByRole("button", { name: "Zoom out", exact: true });
    const nowBtn = timeline.getByRole("button", { name: "Now", exact: true });

    const zoomDurationMs = await factory.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
      const canvasEl = document.querySelector<HTMLElement>('[data-testid="factory-timeline-canvas"]');
      if (!btn || !canvasEl) throw new Error("Timeline zoom controls missing");
      const start = performance.now();
      btn.click();
      // Force style resolution to measure full recalc cost
      void getComputedStyle(canvasEl).width;
      return performance.now() - start;
    });
    expect(zoomDurationMs).toBeLessThan(16);
    await expect(canvas).toHaveAttribute("data-zoom", "wide");
    expect(await canvas.evaluate((el) => el.style.getPropertyValue("--pph"))).toBe("64px");

    await zoomIn.click();
    expect(await canvas.evaluate((el) => el.style.getPropertyValue("--pph"))).toBe("110px");
    await zoomOut.click();
    await zoomOut.click();
    await expect(canvas).toHaveAttribute("data-zoom", "narrow");
    expect(await canvas.evaluate((el) => el.style.getPropertyValue("--pph"))).toBe("40px");
    await nowBtn.click();

    // Sticky time axis & now pill stay pinned at the top when scrolling vertically through 55+ PRs
    const stickyCheck = await factory.evaluate(() => {
      const grid = document.querySelector<HTMLElement>(".factory-timeline__grid");
      const axis = document.querySelector<HTMLElement>(".factory-timeline__axis");
      const nowPill = document.querySelector<HTMLElement>(".factory-timeline__now-pill");
      if (!grid || !axis || !nowPill) throw new Error("Timeline grid/axis missing");
      grid.scrollTop = 420;
      const gridTop = grid.getBoundingClientRect().top;
      const axisTop = axis.getBoundingClientRect().top;
      const nowTop = nowPill.getBoundingClientRect().top;
      return { scrollTop: grid.scrollTop, gridTop, axisTop, nowTop };
    });
    expect(stickyCheck.scrollTop).toBeGreaterThan(200);
    expect(Math.abs(stickyCheck.axisTop - stickyCheck.gridTop)).toBeLessThanOrEqual(2);
    expect(stickyCheck.nowTop).toBeGreaterThanOrEqual(stickyCheck.gridTop);

    // Task tabs (e.g. Prepare) keep vertical scrolling even while Timeline is the selected viewMode
    await factory.getByRole("button", { name: "Prepare", exact: true }).click();
    const prepareOverflowY = await factory.locator(".factory-queue").evaluate(
      (el) => getComputedStyle(el).overflowY,
    );
    expect(prepareOverflowY).toBe("auto");
    await factory.getByRole("group", { name: "Project view" }).getByRole("button", { name: "Board", exact: true }).click();
    await expect(timeline).toBeVisible();

    // Hover/focus portal card renders directly inside document.body and links aria-describedby
    await timeline.locator(".factory-timeline__grid").evaluate((el) => {
      if (el.scrollTop === 0) return;
      return new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true });
        el.scrollTop = 0;
      });
    });
    // The row's select button (its title band) takes focus and names the hover card.
    const firstRow = timeline.locator(".factory-timeline__row-open").first();
    await firstRow.focus();
    const hoverCard = factory.locator("body > .factory-timeline__hovercard");
    await expect(hoverCard).toBeVisible();
    await expect(firstRow).toHaveAttribute("aria-describedby", /.+/);
    const describedBy = await firstRow.getAttribute("aria-describedby");
    await expect(hoverCard).toHaveAttribute("id", describedBy!);

    // Keyboard navigation: ArrowDown moves to next row, Enter opens Decision Drawer, Escape restores focus
    await firstRow.press("ArrowDown");
    const secondRow = timeline.locator(".factory-timeline__row-open").nth(1);
    await expect(secondRow).toBeFocused();
    await secondRow.press("Enter");
    const drawer = factory.getByRole("complementary");
    await expect(drawer).toBeVisible();
    await factory.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(secondRow).toBeFocused();

    // Zero CLS during background revalidation
    const beforeRefreshTop = await timeline.evaluate((el) => el.getBoundingClientRect().top);
    await factory.getByRole("button", { name: "Refresh pull requests", exact: true }).click();
    await expect(factory.getByRole("button", { name: "Refresh pull requests", exact: true })).toBeEnabled();
    const afterRefreshTop = await timeline.evaluate((el) => el.getBoundingClientRect().top);
    expect(afterRefreshTop).toBe(beforeRefreshTop);

    // WCAG 2.2 AA audit on populated Timeline
    const axeResults = await new AxeBuilder({ page: factory })
      .setLegacyMode(true)
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeResults.violations).toEqual([]);
  } finally {
    await app.close();
  }
});

for (const theme of (captureDir ? ["dark", "light"] : ["light"]) as ("dark" | "light")[]) {
  test(`renders Timeline cleanly with zero WCAG AA violations in ${theme} theme`, async () => {
    const app = await launchElectronApp({
      fixturePath,
      appearance: { theme },
      contextRailPinned: false,
      env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
      preLaunchHook: async (homeRoot) => { await seedFactoryBoard(homeRoot); },
    });
    try {
      const factory = await openFactoryBoard(app);
      await factory.emulateMedia({ reducedMotion: "reduce" });
      await resizeFactory(app, factory, 1440, 900);
      await serveFactoryTimelineBoard(app.electronApp);
      await factory.evaluate(() => window.dispatchEvent(new Event("focus")));
      await factory.getByRole("button", { name: "Refresh pull requests", exact: true }).click();

      if (captureDir && captureBaseline) {
        await factory.mouse.move(0, 0);
        await factory.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await expect(factory.locator("body > .viewport-tooltip")).toBeHidden();
        await mkdir(captureDir, { recursive: true });
        await factory.locator(".factory-window").screenshot({
          path: path.join(captureDir, `timeline-before-${theme}.png`),
        });
        return;
      }

      const boardViewGroup = factory.getByRole("group", { name: "Board view", exact: true });
      await boardViewGroup.getByRole("button", { name: "Timeline", exact: true }).click();
      const timeline = factory.getByTestId("factory-timeline-view");
      await expect(timeline).toBeVisible();

      const axeResults = await new AxeBuilder({ page: factory })
        .setLegacyMode(true)
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(axeResults.violations).toEqual([]);

      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await factory.locator(".factory-window").screenshot({
          path: path.join(captureDir, `timeline-after-${theme}.png`),
        });
      }
    } finally {
      await app.close();
    }
  });
}
