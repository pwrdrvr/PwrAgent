import { randomInt } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import fc from "fast-check";
import {
  REACTION_RECENTS_LIMIT,
  REACTION_RECENTS_STORAGE_KEY,
} from "../src/renderer/src/features/navigation/reaction-picker-model";

/**
 * A popover with its own search field keeps one box while the operator types.
 *
 * The composer branch picker took its width from the longest branch name still
 * listed and its height from the row count. Pinned by its bottom edge above
 * the trigger, it narrowed and dropped the search field toward the trigger on
 * every keystroke. The reaction picker measured its own height to place itself
 * above its anchor, so a shorter result list moved it.
 *
 * The oracle: after any sequence of queries (matching some rows, one row, or
 * none), the panel's box and the search field's box equal the ones measured
 * when the picker opened, and the panel lies inside the viewport. A fixed box
 * is no use if a field mid-window pushes its top, and the search field with
 * it, off the screen.
 */

type Box = { x: number; y: number; width: number; height: number };
type Picker = {
  name: string;
  open: (page: Page) => Promise<void>;
  panel: string;
  search: string;
};

const pickers: Picker[] = [
  {
    name: "composer branch picker",
    open: (page) => page.locator('[data-fixture="composer"] .composer-dropdown__button').click(),
    panel: '[data-fixture="composer"] .branch-picker__menu',
    search: '[data-fixture="composer"] .branch-picker__search-input',
  },
  {
    name: "handoff dialog branch field",
    open: (page) => page.locator('[data-fixture="dialog"] .composer-dropdown__button').click(),
    panel: '[data-fixture="dialog"] .branch-picker__menu',
    search: '[data-fixture="dialog"] .branch-picker__search-input',
  },
  {
    name: "dialog branch field with little room above",
    open: (page) => page.locator('[data-fixture="dialog-high"] .composer-dropdown__button').click(),
    panel: '[data-fixture="dialog-high"] .branch-picker__menu',
    search: '[data-fixture="dialog-high"] .branch-picker__search-input',
  },
  {
    name: "review base-branch picker",
    open: (page) => page.locator('[data-fixture="review"] .composer__review-input').click(),
    panel: '[data-fixture="review"] .review-branch-picker__menu',
    search: '[data-fixture="review"] .branch-picker__search-input',
  },
  {
    name: "reaction picker",
    open: (page) => page.getByRole("button", { name: "Add reaction" }).click(),
    panel: ".reaction-picker",
    // The row, not the input: a clear button joins the row once it has text.
    search: ".reaction-picker__search",
  },
];

// Substrings of the fixture's branch names and emoji names, plus misses.
const queries = fc.constantFrom(
  "",
  "m",
  "main",
  "feat",
  "origin/",
  "acp",
  "test/transcript-scroll-detach-base",
  "wip",
  "smile",
  "heart",
  "zzzz-no-match",
);

async function box(page: Page, selector: string): Promise<Box> {
  const measured = await page.locator(selector).boundingBox();
  if (!measured) {
    throw new Error(`${selector} is not rendered`);
  }
  return measured;
}

function fillSearch(page: Page, picker: Picker, query: string): Promise<void> {
  return page.locator(`${picker.panel} input[type="text"], ${picker.panel} input[type="search"]`).first().fill(query);
}

async function reopen(page: Page, picker: Picker): Promise<{ panel: Box; search: Box }> {
  await page.keyboard.press("Escape");
  await page.mouse.click(1590, 10);
  await expect(page.locator(picker.panel)).toHaveCount(0);
  await picker.open(page);
  await expect(page.locator(picker.panel)).toBeVisible();
  return { panel: await box(page, picker.panel), search: await box(page, picker.search) };
}

test.beforeEach(async ({ page }) => {
  await page.goto("/pickers.html");
  await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
});

for (const picker of pickers) {
  test(`${picker.name} keeps its box while filtering`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    // The reported case first: a full list, then one long name.
    const opened = await reopen(page, picker);
    expect(opened.panel.height, "the panel opened with rows to filter").toBeGreaterThan(170);
    expect(opened.panel.y, "the panel's top is on screen").toBeGreaterThanOrEqual(0);
    await fillSearch(page, picker, "test/transcript-scroll-detach-base");
    expect(await box(page, picker.panel)).toEqual(opened.panel);
    expect(await box(page, picker.search)).toEqual(opened.search);

    const seed = Number(process.env.PWRAGENT_LAYOUT_SEED ?? randomInt(-(2 ** 31), 2 ** 31));
    await fc.assert(
      fc.asyncProperty(fc.array(queries, { minLength: 1, maxLength: 6 }), async (sequence) => {
        const start = await reopen(page, picker);
        for (const query of sequence) {
          await fillSearch(page, picker, query);
          expect(await box(page, picker.panel), `panel after "${query}"`).toEqual(start.panel);
          expect(await box(page, picker.search), `search field after "${query}"`).toEqual(start.search);
        }
      }),
      // Literal and small: each run is a dozen Chromium round trips.
      { numRuns: 5, seed },
    );
    expect(pageErrors).toEqual([]);
  });
}

/**
 * The reaction picker opens on its Recent + Quick tab, so its fixed box is
 * sized for that view: a full Recent row and the two Quick rows fill the body
 * without scrolling and without a band of empty panel under them. Larger
 * categories and search results scroll inside the same box. Sized for the
 * longest category instead, the panel opened twice as tall as its rows.
 */
test("reaction picker's box fits its default Recent and Quick rows", async ({ page }) => {
  // A full Recent row: as many recents as the picker keeps.
  const recents = ["👀", "🚀", "🎉", "6️⃣", "5️⃣", "4️⃣", "3️⃣", "2️⃣", "1️⃣"]
    .slice(0, REACTION_RECENTS_LIMIT);
  expect(recents).toHaveLength(REACTION_RECENTS_LIMIT);
  await page.evaluate(([key, value]) => {
    window.localStorage.setItem(key, value);
  }, [REACTION_RECENTS_STORAGE_KEY, JSON.stringify(recents)] as const);
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
  await page.getByRole("button", { name: "Add reaction" }).click();
  await expect(page.locator(".reaction-picker__section-label")).toHaveText(["Recent", "Quick"]);

  const fit = await page.locator(".reaction-picker__body").evaluate((body) => {
    const sections = body.querySelectorAll(".reaction-picker__section");
    const last = sections[sections.length - 1];
    const paddingBottom = Number.parseFloat(getComputedStyle(body).paddingBottom);
    return {
      overflow: body.scrollHeight - body.clientHeight,
      emptyBelowRows:
        body.getBoundingClientRect().bottom - paddingBottom - last.getBoundingClientRect().bottom,
    };
  });
  expect(fit.overflow, "the default rows fit without scrolling").toBeLessThanOrEqual(0);
  expect(fit.emptyBelowRows, "no empty band under the default rows").toBeLessThanOrEqual(2);
});

/**
 * Quick is the picker's fixed palette, so all of it is on screen when the
 * picker opens, whatever else the thread already carries. A thread with a
 * reaction outside Recent and Quick adds an "On this thread" row; placed above
 * Quick in the 264px box, it pushed Quick's second row below the fold.
 */
test("reaction picker opens with every Quick reaction visible on a reacted thread", async ({ page }) => {
  const recents = ["👀", "🚀", "🎉", "6️⃣", "5️⃣", "4️⃣", "3️⃣", "2️⃣", "1️⃣"]
    .slice(0, REACTION_RECENTS_LIMIT);
  await page.evaluate(([key, value]) => {
    window.localStorage.setItem(key, value);
  }, [REACTION_RECENTS_STORAGE_KEY, JSON.stringify(recents)] as const);

  // One row and two rows of reactions that are in neither Recent nor Quick.
  const onThread = ["🦀", "🍕", "🌮", "🎸", "🧪", "🛰️", "🪐", "🧩", "🦉"];
  for (const current of [onThread.slice(0, 1), onThread]) {
    await page.goto(`/pickers.html?current=${encodeURIComponent(JSON.stringify(current))}`);
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
    await page.getByRole("button", { name: "Add reaction" }).click();
    await expect(page.getByRole("group", { name: "On this thread" })).toBeVisible();

    const hidden = await page.locator(".reaction-picker__body").evaluate((body) => {
      const visible = body.getBoundingClientRect();
      const quick = [...body.querySelectorAll(".reaction-picker__section")]
        .find((section) => section.querySelector(".reaction-picker__section-label")?.textContent === "Quick");
      if (!quick) {
        return ["no Quick section"];
      }
      return [...quick.querySelectorAll(".reaction-picker__option")]
        .filter((option) => {
          const box = option.getBoundingClientRect();
          return box.top < visible.top || box.bottom > visible.bottom;
        })
        .map((option) => option.getAttribute("aria-label") ?? option.textContent ?? "");
    });
    expect(hidden, `Quick reactions out of view with ${current.length} on the thread`).toEqual([]);
  }
});

/**
 * A Select whose trigger no `className` or surface rule reaches still draws
 * field chrome. Before the `:where(.select-trigger)` fallback, such a trigger
 * wore the user agent's gray fill and outset border (Federation Mode did).
 */
test("a Select with no class or surface rule draws no browser button chrome", async ({ page }) => {
  await page.goto("/pickers.html");
  await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
  const result = await page.evaluate(() => window.auditBareSelectChrome!());
  expect(result.checked, "measured the bare trigger").toBe(1);
  expect(result.violations).toEqual([]);
});
