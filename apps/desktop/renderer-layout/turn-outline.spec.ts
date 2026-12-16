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

async function render(page: Page, width: number, height?: number, unreadFromTurn?: number) {
  await page.evaluate(
    ({ width, height, unreadFromTurn }) => window.turnOutline.render({ width, height, unreadFromTurn }),
    { width, height, unreadFromTurn },
  );
  // ResizeObserver delivers the pane width after the first frame.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

test("the rail shows from 512px on the left edge and never covers a message; a narrow pane insets the rows", async ({ page }) => {
  await open(page, "dark");
  for (const width of [480, 511, 512, 650, 860, 1015, 1039, 1040, 1100, 1300]) {
    await render(page, width);
    const report = await page.evaluate(() => {
      const rail = document.querySelector(".turn-outline__rail")?.getBoundingClientRect();
      const list = document.querySelector(".transcript-list")!.getBoundingClientRect();
      const overlaps: string[] = [];
      let firstLeft = Infinity;
      for (const message of document.querySelectorAll(".transcript-message")) {
        const box = message.getBoundingClientRect();
        const visible = box.bottom > list.top && box.top < list.bottom;
        if (!visible) continue;
        firstLeft = Math.min(firstLeft, box.left);
        if (rail && box.right > rail.left && box.left < rail.right && box.bottom > rail.top && box.top < rail.bottom) {
          overlaps.push(message.closest("[data-entry-id]")?.getAttribute("data-entry-id") ?? "?");
        }
      }
      return {
        placement: document.querySelector(".turn-outline")?.getAttribute("data-placement"),
        padding: getComputedStyle(document.querySelector(".transcript-list__items")!).paddingLeft,
        rail: Boolean(rail),
        // The right edge is the scrollbar's, the find bar's and the to-do cards'.
        onLeftEdge: rail ? rail.left - list.left === 8 : true,
        inside: rail ? rail.left >= list.left && rail.right <= list.right && rail.top >= list.top && rail.bottom <= list.bottom : true,
        airBeforeRows: rail ? firstLeft - rail.right >= 8 : true,
        overlaps,
      };
    });
    expect(report.rail, `rail at ${width}px`).toBe(width >= 512);
    expect(report.placement, `placement at ${width}px`).toBe(width >= 1040 ? "gutter" : width >= 512 ? "inset" : undefined);
    expect(report.padding, `scroller padding at ${width}px`).toBe(width >= 512 && width < 1040 ? "40px" : "16px");
    expect(report.onLeftEdge, `rail on the left edge at ${width}px`).toBe(true);
    expect(report.inside, `rail inside the pane at ${width}px`).toBe(true);
    expect(report.airBeforeRows, `air between the rail and the rows at ${width}px`).toBe(true);
    expect(report.overlaps, `messages under the rail at ${width}px`).toEqual([]);
  }
});

test("a short thread previews the mark under the pointer beside the rail", async ({ page }) => {
  await open(page, "dark");
  await render(page, 1100);
  const marks = page.locator(".turn-outline__marks");
  const box = (await marks.boundingBox())!;
  // The tenth of twelve marks: the failed turn.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * (9.5 / 12));
  const card = page.locator(".turn-outline__preview");
  await expect(card).toBeVisible();
  // Still up once the hovered mark has finished changing: a mark that moved
  // under the card used to close it within a frame or two.
  await page.waitForTimeout(400);
  await expect(card).toBeVisible();
  await expect.poll(() => card.evaluate(element => getComputedStyle(element).opacity)).toBe("1");
  await expect(card.locator(".turn-outline__preview-meta")).toContainText("Turn 10 of 12");
  await expect(card.locator(".turn-outline__preview-meta")).toContainText("Failed");
  await expect(card.locator(".turn-outline__preview-prompt")).toHaveText("The macOS unit lane timed out, look at the log");
  const placed = await page.evaluate(() => {
    const preview = document.querySelector(".turn-outline__preview")!.getBoundingClientRect();
    const rail = document.querySelector(".turn-outline__rail")!.getBoundingClientRect();
    return { rightOfRail: preview.left >= rail.right - 1, inViewport: preview.right <= innerWidth && preview.top >= 0 && preview.bottom <= innerHeight };
  });
  expect(placed).toEqual({ rightOfRail: true, inViewport: true });
  // A short thread's hover opens no list.
  await expect(page.locator(".turn-outline__panel")).toBeHidden();
});

for (const theme of ["dark", "light"] as const) {
  test(`a narrow pane's list stays in the pane and passes axe (${theme})`, async ({ page }) => {
    await open(page, theme);
    await render(page, 560);
    await page.locator(".turn-outline__rail").focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".turn-outline__item")).toHaveCount(12);
    const fits = await page.evaluate(() => {
      const box = document.querySelector(".turn-outline__panel")!.getBoundingClientRect();
      const list = document.querySelector(".transcript-list")!.getBoundingClientRect();
      return box.top >= list.top && box.bottom <= list.bottom && box.left >= list.left && box.right <= list.right - 16;
    });
    expect(fits).toBe(true);
    const { violations } = await runAxeAudit(page, ".turn-outline");
    expect(violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`)).toEqual([]);
  });

  test(`Jump to new shows while the New line is above the view and lands on it (${theme})`, async ({ page }) => {
    await open(page, theme);
    // A short pane opens at the latest rows; unread from turn six puts the
    // New line out of sight above them.
    await render(page, 1100, 320, 6);
    const pill = page.getByRole("button", { name: "Jump to new" });
    await expect(pill).toBeVisible();
    // Top-left, clear of the rail: the top-right is the to-do cards' corner.
    const corner = await page.evaluate(() => {
      const box = document.querySelector(".transcript-list__jump-new")!.getBoundingClientRect();
      const list = document.querySelector(".transcript-list")!.getBoundingClientRect();
      const rail = document.querySelector(".turn-outline__rail")!.getBoundingClientRect();
      return { left: box.left - list.left, top: box.top - list.top, clearOfRail: box.bottom <= rail.top };
    });
    expect(corner).toEqual({ left: 8, top: 8, clearOfRail: true });
    const { violations } = await runAxeAudit(page, ".transcript-list__jump-new");
    expect(violations.map((violation) => violation.id)).toEqual([]);
    await pill.click();
    await expect(pill).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => {
      const line = document.querySelector(".transcript-new-divider")!.getBoundingClientRect();
      const list = document.querySelector(".transcript-list__items")!.getBoundingClientRect();
      return line.top >= list.top && line.bottom <= list.bottom;
    })).toBe(true);
  });
}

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
      return box.top >= list.top && box.bottom <= list.bottom && box.left >= list.left && box.right <= list.right - 16;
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
