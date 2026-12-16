import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// The turn outline (TranscriptTurnOutline.tsx) and the "New" line, rendered
// from the real TranscriptList and app.css. One page load per theme; the
// widths loop in the page so the spec stays a few seconds in CI.

async function open(page: Page, theme: "dark" | "light") {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/turn-outline.html");
  await page.waitForFunction(() => Boolean(window.turnOutline));
  await page.evaluate((theme) => window.turnOutline.setTheme(theme), theme);
}

async function render(page: Page, width: number) {
  await page.evaluate((width) => window.turnOutline.render({ width }), width);
  // ResizeObserver delivers the pane width after the first frame.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

test("the rail never covers a message, the scrollbar strip or the transcript's width, and hides below 1040px", async ({ page }) => {
  await open(page, "dark");
  for (const width of [650, 860, 1039, 1040, 1100, 1300]) {
    await render(page, width);
    const report = await page.evaluate(() => {
      const rail = document.querySelector(".turn-outline__rail")?.getBoundingClientRect();
      const list = document.querySelector(".transcript-list")!.getBoundingClientRect();
      const overlaps: string[] = [];
      if (rail) {
        for (const message of document.querySelectorAll(".transcript-message")) {
          const box = message.getBoundingClientRect();
          const visible = box.bottom > list.top && box.top < list.bottom;
          if (visible && box.right > rail.left && box.left < rail.right && box.bottom > rail.top && box.top < rail.bottom) {
            overlaps.push(message.closest("[data-entry-id]")?.getAttribute("data-entry-id") ?? "?");
          }
        }
      }
      return {
        padding: getComputedStyle(document.querySelector(".transcript-list__items")!).paddingRight,
        rail: Boolean(rail),
        inside: rail ? rail.left >= list.left && rail.right <= list.right && rail.top >= list.top && rail.bottom <= list.bottom : true,
        // TranscriptList treats the scroller's right 16px as its scrollbar.
        clearOfScrollbar: rail ? rail.right <= list.right - 16 : true,
        overlaps,
      };
    });
    expect(report.rail, `rail at ${width}px`).toBe(width >= 1040);
    expect(report.clearOfScrollbar, `rail clear of the scrollbar at ${width}px`).toBe(true);
    expect(report.padding, `scroller padding at ${width}px`).toBe("12px");
    expect(report.inside, `rail inside the pane at ${width}px`).toBe(true);
    expect(report.overlaps, `messages under the rail at ${width}px`).toEqual([]);
  }
});

for (const theme of ["dark", "light"] as const) {
  test(`the open outline stays in the pane and passes axe (${theme})`, async ({ page }) => {
    await open(page, theme);
    await render(page, 1100);
    await page.locator(".turn-outline__rail").focus();
    await page.keyboard.press("ArrowDown");
    const panel = page.locator(".turn-outline__panel");
    await expect(panel).toBeVisible();
    await expect(page.locator(".turn-outline__item")).toHaveCount(12);
    await expect(page.locator(".turn-outline__item").nth(9).locator(".turn-outline__meta")).toHaveText("Failed");
    await expect(page.locator(".turn-outline__item").nth(11).locator(".turn-outline__meta")).toHaveText("Running");
    const fits = await page.evaluate(() => {
      const box = document.querySelector(".turn-outline__panel")!.getBoundingClientRect();
      const list = document.querySelector(".transcript-list")!.getBoundingClientRect();
      return box.top >= list.top && box.bottom <= list.bottom && box.left >= list.left;
    });
    expect(fits).toBe(true);
    const divider = page.locator(".transcript-new-divider");
    await expect(divider).toHaveCount(1);
    await expect(divider.locator("xpath=..")).toHaveAttribute("data-entry-id", "prompt-11");
    // Scoped to what this surface adds; the transcript's own cards have their
    // own audits.
    for (const scope of [".turn-outline", ".transcript-new-divider"]) {
      const { violations } = await runAxeAudit(page, scope);
      expect(violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`), scope).toEqual([]);
    }
  });
}
