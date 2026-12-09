import { expect, test, type Page } from "@playwright/test";

/**
 * A thread card's branch and folder rows cut long values short, and hovering
 * one shows the whole value. A proportional tooltip wrapped by the browser
 * put `fix/` alone on the first line, then broke the rest at hyphens. These
 * values are identifiers (`data-tooltip-format="identifier"`): mono, lines
 * ending between path segments, no stranded first segment, and a value
 * longer than three lines elided in the middle.
 *
 * The oracle reads the lines Chromium actually drew, one character rect at a
 * time, so it judges the layout the same way whether the app or the browser
 * decided where lines end. Run against the plain tooltip, it reports the
 * stranded `fix/` from the report.
 */
const BRANCH = "fix/nightly-zig-0-15-linker-flags-for-cross-compiled-macos-arm64-targets";
const WORKTREE = "/Users/avery/.pwragent/worktrees/q7k2m9xp/harbor-build/packages/cross-toolchain/zig-linker-flags";
const ARCHIVE = "/Volumes/Archive/clients/northwind-logistics/monorepo-snapshots/2026-11-30/services/"
  + "route-optimizer/vendor/third_party/zig-cross-toolchain-patches/darwin-arm64/linker-scripts";
const ARCHIVE_START = "/Volumes/";
const ARCHIVE_END = "/linker-scripts";
// IDENTIFIER_TOOLTIP_COLUMNS / 3, rounded up: the shortest line that may end
// before a segment instead of cutting it.
const MIN_FILL = 19;

type DrawnTooltip = { lines: string[]; outside: string[]; fontFamily: string };

async function hoverTooltip(page: Page, selector: string): Promise<DrawnTooltip> {
  await page.mouse.move(0, 0);
  await page.locator(selector).hover();
  const tooltip = page.locator(".data-tooltip-layer");
  await expect(tooltip).toBeVisible();
  return tooltip.evaluate((element): DrawnTooltip => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const right = box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
    const left = box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    const rows: { top: number; text: string }[] = [];
    const outside: string[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      // The screen-reader label is clipped to a pixel on purpose.
      if (node.parentElement?.closest(".identifier-tooltip__label")) continue;
      const text = node.textContent ?? "";
      for (let index = 0; index < text.length; index += 1) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const rect = range.getClientRects()[0];
        if (!rect || rect.width === 0) continue;
        if (rect.left < left - 0.5 || rect.right > right + 0.5) outside.push(text[index]!);
        const row = rows.find((candidate) => Math.abs(candidate.top - rect.top) < 2);
        if (row) row.text += text[index];
        else rows.push({ top: rect.top, text: text[index]! });
      }
    }
    rows.sort((a, b) => a.top - b.top);
    const glyphs = element.querySelector(".identifier-tooltip__line") ?? element;
    return { lines: rows.map((row) => row.text), outside, fontFamily: getComputedStyle(glyphs).fontFamily };
  });
}

/** Take the drawn lines that spell `value`, in order, from the front of `lines`. */
function takeValue(lines: string[], value: string): string[] {
  const taken: string[] = [];
  while (lines.length > 0 && taken.join("").length < value.length) taken.push(lines.shift()!);
  expect(taken.join("")).toBe(value);
  return taken;
}

for (const theme of ["dark", "light"]) {
  test(`branch tooltip fills its first line instead of stranding fix/: ${theme}`, async ({ page }) => {
    await page.goto(`/thread-info-card.html?theme=${theme}&scenario=identifiers`);
    const drawn = await hoverTooltip(page, "[data-fact=branch] .thread-info-card__fact-value");
    expect(drawn.fontFamily).toContain("Mono");
    expect(drawn.outside).toEqual([]);
    const lines = takeValue([...drawn.lines], BRANCH);
    expect(lines.length).toBeGreaterThan(1);
    // The rest of the name does not fit beside `fix/`, nor on a line of its
    // own, so the first line takes as much of it as fits, cut after a hyphen.
    expect(lines[0]!.length).toBeGreaterThanOrEqual(MIN_FILL);
    for (const line of lines.slice(0, -1)) expect(line).toMatch(/[/\\_.-]$/);
  });

  test(`folder tooltip breaks paths between directories and elides a very long one: ${theme}`, async ({ page }) => {
    await page.goto(`/thread-info-card.html?theme=${theme}&scenario=identifiers`);
    const drawn = await hoverTooltip(page, "[data-fact=folder] .thread-info-card__fact-value");
    expect(drawn.fontFamily).toContain("Mono");
    expect(drawn.outside).toEqual([]);
    const remaining = [...drawn.lines];
    const worktree = takeValue(remaining, WORKTREE);
    for (const line of worktree.slice(0, -1)) {
      expect(line).toMatch(/\/$/);
      expect(line.length).toBeGreaterThanOrEqual(MIN_FILL);
    }
    // The archive path is past three lines: its start and end, joined by an
    // ellipsis that stands for whole directories.
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.length).toBeLessThanOrEqual(3);
    const archive = remaining.join("");
    expect(archive.startsWith(ARCHIVE_START)).toBe(true);
    expect(archive.endsWith(ARCHIVE_END)).toBe(true);
    expect(archive).toContain("/…/");
    // A screen reader still gets every folder whole.
    const label = await page.locator(".data-tooltip-layer .identifier-tooltip__label").textContent();
    expect(label?.split("\n")).toEqual([WORKTREE, ARCHIVE]);
  });
}

test("a branch that fits its row has no tooltip", async ({ page }) => {
  await page.goto("/thread-info-card.html?scenario=committed");
  const branch = page.locator("[data-fact=branch] .thread-info-card__fact-value");
  await expect(branch).toHaveText("feat/federated-factory");
  await branch.hover();
  // The layer opens on the hover itself; a beat later nothing has appeared.
  await page.waitForTimeout(200);
  await expect(page.locator(".data-tooltip-layer")).toHaveCount(0);
});
