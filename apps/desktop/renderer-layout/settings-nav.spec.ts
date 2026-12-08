import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// The real Settings nav (settings-nav-fixture.tsx), measured in Chromium.
// jsdom has no layout, so these are the geometry rules the nav's density
// rests on: every row on one rhythm, every row tall enough for its caret
// target, and every highlight and focus ring inside its own row where no
// neighbour or scroll clip can cut it.

type Theme = "dark" | "light";

async function openNav(page: Page, options: { theme?: Theme; height?: number } = {}) {
  await page.setViewportSize({ width: 1200, height: options.height ?? 1100 });
  await page.goto(`/settings-nav.html?theme=${options.theme ?? "dark"}`);
  await expect(page.locator(".settings-nav__button").first()).toBeVisible();
}

type RowBox = { label: string; category: string; top: number; bottom: number };

// Every section row, in order, with the category it sits under.
async function measureRows(page: Page): Promise<RowBox[]> {
  return page.locator(".settings-nav__category").evaluateAll((categories) => categories.flatMap((category) => {
    const name = category.querySelector(".settings-nav__group-label")?.textContent ?? "";
    return [...category.querySelectorAll(".settings-nav__row")].map((row) => {
      const rect = row.getBoundingClientRect();
      return {
        label: row.querySelector(".settings-nav__button")?.textContent ?? "",
        category: name,
        top: rect.top,
        bottom: rect.bottom,
      };
    });
  }));
}

async function laneGap(page: Page): Promise<number> {
  return page.locator(".settings-nav__category").first().evaluate(
    (category) => Number.parseFloat(getComputedStyle(category).rowGap),
  );
}

test("every section row sits one lane gap below the row above it, caret or not", async ({ page }) => {
  await openNav(page);
  const gap = await laneGap(page);
  expect(gap).toBeGreaterThanOrEqual(1);
  // All groups collapsed: the rows are the whole list.
  await expect(page.locator(".settings-nav__caret[aria-expanded='true']")).toHaveCount(0);

  const rows = await measureRows(page);
  expect(rows.length).toBeGreaterThan(10);
  const offRhythm = rows.slice(1)
    .map((row, index) => ({ above: rows[index]!, row }))
    .filter(({ above, row }) => above.category === row.category)
    .map(({ above, row }) => ({ above: above.label, below: row.label, space: row.top - above.bottom }))
    .filter(({ space }) => Math.abs(space - gap) > 0.5);
  // A collapsed sublist is zero height. As a lane item of its own it still
  // took a gap, so a row with a caret sat 2px further from the next row.
  expect(offRhythm).toEqual([]);
});

test("an open sublist starts one lane gap below its row and leaves none when it closes", async ({ page }) => {
  await openNav(page);
  const gap = await laneGap(page);
  const carets = page.locator(".settings-nav__caret");
  const count = await carets.count();
  expect(count).toBeGreaterThan(0);
  const before = await measureRows(page);

  for (let index = 0; index < count; index += 1) {
    const caret = carets.nth(index);
    await caret.click();
    await expect(caret).toHaveAttribute("aria-expanded", "true");
    const opened = await caret.evaluate((element) => {
      const item = element.closest(".settings-nav__row")!;
      const sublist = document.getElementById(element.getAttribute("aria-controls")!)!;
      const first = sublist.querySelector(".settings-nav__subbutton, .settings-nav__subgroup-label")!;
      return {
        label: item.querySelector(".settings-nav__button")?.textContent,
        space: first.getBoundingClientRect().top - item.getBoundingClientRect().bottom,
      };
    });
    expect(Math.abs(opened.space - gap), `${opened.label} opens ${opened.space}px off its row`).toBeLessThanOrEqual(0.5);

    await caret.click();
    await expect(caret).toHaveAttribute("aria-expanded", "false");
    await expect.poll(async () => {
      const rows = await measureRows(page);
      return rows.map((row) => row.top - before[0]!.top);
    }, { message: "closing every group puts every row back" }).toEqual(
      before.map((row) => row.top - before[0]!.top),
    );
  }
});

test("every row is at least as tall as the 24px caret target it carries", async ({ page }) => {
  await openNav(page);
  const short = await page.locator(".settings-nav__row").evaluateAll((rows) => rows
    .map((row) => {
      const caret = row.querySelector(".settings-nav__caret, .settings-nav__caret-spacer")!.getBoundingClientRect();
      return {
        label: row.querySelector(".settings-nav__button")?.textContent,
        row: row.getBoundingClientRect().height,
        caretWidth: caret.width,
        caretHeight: caret.height,
      };
    })
    .filter((entry) => entry.row < 24 || entry.caretWidth < 24 || entry.caretHeight < 24));
  expect(short).toEqual([]);
});

for (const height of [1100, 640]) {
  test(`every nav focus ring and highlight stays inside its row and the lane at ${height}px`, async ({ page }) => {
    await openNav(page, { height });
    const escapes: unknown[] = [];
    let visited = 0;
    // Keyboard focus, so :focus-visible paints exactly what an operator sees.
    for (let step = 0; step < 80; step += 1) {
      await page.keyboard.press("Tab");
      const state = await page.evaluate(() => {
        const focused = document.activeElement as HTMLElement | null;
        const lane = document.querySelector(".settings-nav__sections")!;
        if (!focused || !lane.contains(focused)) return { inLane: false, passed: focused?.closest(".settings-content") != null };
        const style = getComputedStyle(focused);
        const box = focused.getBoundingClientRect();
        const clip = lane.getBoundingClientRect();
        const row = focused.closest(".settings-nav__row");
        const rows = [...lane.querySelectorAll(".settings-nav__row")];
        const next = row ? rows[rows.indexOf(row) + 1] : undefined;
        return {
          inLane: true,
          passed: false,
          label: focused.getAttribute("aria-label") ?? focused.textContent,
          focusVisible: focused.matches(":focus-visible"),
          // A ring is painted at all: `outline: none` computes a 0px width,
          // which would otherwise pass the reach check below.
          ringDrawn: style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) >= 2,
          // The ring's outer edge, measured from the border box outward.
          ringReach: Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth),
          insideLane: box.top >= clip.top - 0.5 && box.bottom <= clip.bottom + 0.5,
          clearOfNext: next ? next.getBoundingClientRect().top - box.bottom : null,
        };
      });
      if (state.passed) break;
      if (!state.inLane) continue;
      visited += 1;
      if (
        !state.focusVisible
        || !state.ringDrawn
        || state.ringReach! > 0
        || !state.insideLane
        || (state.clearOfNext !== null && state.clearOfNext < 1)
      ) {
        escapes.push(state);
      }
    }
    expect(visited).toBeGreaterThan(20);
    expect(escapes).toEqual([]);
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`the Settings nav passes WCAG 2.2 AA, target size included, in the ${theme} theme`, async ({ page }) => {
    await openNav(page, { theme });
    const results = await new AxeBuilder({ page })
      .include(".settings-nav")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(results.violations.map((violation) => ({
      id: violation.id,
      targets: violation.nodes.map((node) => node.target.join(" ")),
    }))).toEqual([]);
  });
}
