import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// The Directories filter keeps projects as the grouping, its strip and the
// tab's dot stay inside their boxes, and the Attention and Directories cards
// carry the Held, Waiting and Failed rows. Real CSS, both themes.

async function settle(page: import("@playwright/test").Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`filtered Directories keeps its projects and contains its marks in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 900 });
    await page.goto(`/thread-state-filters.html?theme=${theme}&lens=directories&state=held`);
    const sidebar = page.locator("aside.sidebar");
    const strip = sidebar.getByRole("region", { name: "Active Directories filter" });
    await expect(strip).toContainText("3 threads · 2 projects");
    await expect(strip.getByRole("button", { name: /^State Held: showing only these/ })).toBeVisible();
    await settle(page);
    // Held matches only: the read held thread behind a dependency, the pinned one and another.
    await expect(sidebar.locator(".thread-row-shell .thread-row__title")).toHaveText([
      "Dormer: Linear PRD, Architecture & Build Coordination", "Release 1.9 checklist", "Composer scroll fix",
    ]);
    await expect(sidebar.getByText("riser", { exact: true })).toHaveCount(0);
    const geometry = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const tab = box('[role="tab"][data-directory-filter="true"]');
      const dot = box(".lens-switch__filter-dot");
      const lane = box(".sidebar__scroll-region");
      const stripBox = box('[data-testid="directory-filter-strip"]');
      return {
        dotInside: dot.left >= tab.left && dot.right <= tab.right && dot.top >= tab.top && dot.bottom <= tab.bottom,
        dotSize: dot.width,
        stripInside: stripBox.left >= lane.left && stripBox.right <= lane.right,
        laneOverflow: document.querySelector(".sidebar__scroll-region")!.scrollWidth
          - document.querySelector(".sidebar__scroll-region")!.clientWidth,
      };
    });
    expect(geometry).toEqual({ dotInside: true, dotSize: 6, stripInside: true, laneOverflow: 0 });
    await page.screenshot({ path: testInfo.outputPath(`directories-held-${theme}.png`) });
    const audit = await runAxeAudit(page, "aside.sidebar");
    expect(audit.violations).toEqual([]);

    await page.getByRole("tab", { name: "Directories, showing held" }).focus();
    const card = page.getByRole("tooltip");
    await expect(card.getByRole("button", { name: /^Held/ })).toHaveAttribute("data-tri-state", "include");
    await expect(card.getByRole("button", { name: /^Waiting/ })).toContainText("2");
    await expect(card.getByRole("button", { name: /^Failed/ })).toContainText("1");
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath(`directories-card-${theme}.png`) });
    expect((await runAxeAudit(page, '[role="tooltip"]')).violations).toEqual([]);
  });

  test(`Attention card offers Held and Waiting, and rows mark a failure, in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 900 });
    await page.goto(`/thread-state-filters.html?theme=${theme}&lens=attention`);
    const sidebar = page.locator("aside.sidebar");
    await expect(sidebar.locator(".thread-row__chip--failed")).toHaveText("Failed");
    await page.getByRole("tab", { name: /^Attention,/ }).focus();
    const card = page.getByRole("tooltip");
    await expect(card.getByRole("button", { name: /^Held/ })).toContainText("A message waits for Retry or Delete");
    await expect(card.getByRole("button", { name: /^Waiting/ })).toBeVisible();
    await expect(card.getByRole("button", { name: /^Delivery to review/ })).toContainText("1");
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath(`attention-card-${theme}.png`) });
    expect((await runAxeAudit(page, '[role="tooltip"]')).violations).toEqual([]);
    expect((await runAxeAudit(page, "aside.sidebar")).violations).toEqual([]);
  });
}

for (const mode of ["windowed", "fullscreen"] as const) {
  for (const width of [280, 320, 360, 390, 440] as const) {
    test(`All Machines masthead has zero overlap on darwin ${mode} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width: 900, height: 900 });
      const fs = mode === "fullscreen" ? "&fullscreen=1" : "";
      await page.goto(`/thread-state-filters.html?theme=light&lens=directories&allMachines=1&platform=darwin${fs}&width=${width}`);
      await settle(page);
      // Viewer window hides host-only Voice / Automations / Settings controls.
      await expect(page.getByRole("button", { name: "Voice" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Open settings" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Search threads" })).toBeVisible();
      const geometry = await page.evaluate(() => {
        const header = document.querySelector(".sidebar__masthead")!.getBoundingClientRect();
        const brandGroup = document.querySelector(".sidebar__brand-group")!.getBoundingClientRect();
        const actions = document.querySelector(".sidebar__masthead-actions")!.getBoundingClientRect();
        const selectorBar = document.querySelector(".sidebar__all-machines-bar")!.getBoundingClientRect();
        const lensSwitch = document.querySelector(".lens-switch")!.getBoundingClientRect();
        return {
          brandClearOfActions: brandGroup.right <= actions.left + 0.5,
          actionsInsideSidebar: actions.right <= header.right + 9,
          selectorAlignedLeft: Math.abs(selectorBar.left - lensSwitch.left) <= 1,
          selectorAlignedRight: Math.abs(selectorBar.right - lensSwitch.right) <= 1,
        };
      });
      expect(geometry).toEqual({
        brandClearOfActions: true,
        actionsInsideSidebar: true,
        selectorAlignedLeft: true,
        selectorAlignedRight: true,
      });
      expect((await runAxeAudit(page, "aside.sidebar")).violations).toEqual([]);
    });
  }
}
