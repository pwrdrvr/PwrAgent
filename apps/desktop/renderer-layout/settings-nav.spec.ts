import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { MACOS_TRAFFIC_LIGHT_POSITION } from "../src/main/shell/macos-window-chrome";
import { runAxeAudit } from "./axe-audit";

// The real Settings nav (settings-nav-fixture.tsx), measured in Chromium.
// jsdom has no layout, so these are the geometry rules the nav's density
// rests on: every row on one rhythm, every row tall enough for its caret
// target, and every highlight and focus ring inside its own row where no
// neighbour or scroll clip can cut it.

type Theme = "dark" | "light";

async function waitForSettingsLayout(page: Page) {
  // The baseline and the post-interaction layout must use the same font
  // metrics. A bundled face downloads only once text asks for it, so the
  // screen first draws in the fallback face, whose line box differs: on the
  // Ubuntu CI runner, 25px rows on a 27px pitch, which then grow to Geist's
  // 26px and 28px. Load every face the screen draws in, then wait for the
  // swap's layout to paint.
  const faces = await page.locator("#root").evaluate(async (root) => {
    const fonts = new Set([root, ...root.querySelectorAll("*")].map((element) => {
      const style = getComputedStyle(element);
      return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    }));
    const loaded = (await Promise.all([...fonts].map((font) => document.fonts.load(font)))).flat();
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return {
      loaded: loaded.length,
      pending: [...document.fonts]
        .filter((face) => face.status === "loading")
        .map((face) => `${face.family} ${face.weight}`),
    };
  });
  // Nothing loaded would mean no rule names a bundled face, and the wait
  // above proved nothing.
  expect(faces.loaded, "no bundled face matched the Settings screen's fonts").toBeGreaterThan(0);
  expect(faces.pending, "bundled faces still loading after the font wait").toEqual([]);
}

async function openNav(page: Page, options: { theme?: Theme; height?: number } = {}) {
  await page.setViewportSize({ width: 1200, height: options.height ?? 1100 });
  await page.goto(`/settings-nav.html?theme=${options.theme ?? "dark"}`);
  await expect(page.locator(".settings-nav__button").first()).toBeVisible();
  await waitForSettingsLayout(page);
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
  // Hold the bundled faces back, as a loaded CI runner does, so without the
  // wait in `waitForSettingsLayout` the `before` rows are likely measured in
  // the fallback face. Likely, not certain: a slow first render can still let
  // Geist land first.
  await page.route("**/*.{woff,woff2}", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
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

// The stoplight group macOS floats over the nav's top-left corner: three 14px
// buttons at a 20px pitch, so 60px wide from MACOS_TRAFFIC_LIGHT_POSITION.
const STOPLIGHTS = {
  left: MACOS_TRAFFIC_LIGHT_POSITION.x,
  top: MACOS_TRAFFIC_LIGHT_POSITION.y,
  right: MACOS_TRAFFIC_LIGHT_POSITION.x + 60,
  bottom: MACOS_TRAFFIC_LIGHT_POSITION.y + 14,
};

// What the operator sees under the stoplights, read after every way the nav
// can be moved without a scrollbar: keyboard focus and scripted
// `scrollIntoView` both scroll an `overflow: hidden` box, and so does a
// plain `scrollTop` write.
async function readStoplightBand(page: Page, stoplights: typeof STOPLIGHTS) {
  return page.locator(".settings-nav").evaluate((nav, lights) => {
    const masthead = nav.querySelector(".settings-nav__masthead")!;
    const exit = nav.querySelector(".settings-nav__exit")!;
    const band = masthead.getBoundingClientRect();
    const exitBox = exit.getBoundingClientRect();
    const centreY = (lights.top + lights.bottom) / 2;
    const chain: HTMLElement[] = [];
    for (let node: HTMLElement | null = nav as HTMLElement; node; node = node.parentElement) chain.push(node);
    return {
      mastheadTop: band.top,
      mastheadHeight: band.height,
      // How far Exit reaches into the stoplight rectangle: 0 when clear.
      exitOverlap: Math.max(0, Math.min(exitBox.bottom, lights.bottom) - Math.max(exitBox.top, lights.top))
        * Math.max(0, Math.min(exitBox.right, lights.right) - Math.max(exitBox.left, lights.left)),
      // Every button's centre must land on the masthead, the drag region the
      // stoplights are drawn over, never on a control.
      hits: [0, 1, 2].map((index) => {
        const hit = document.elementFromPoint(lights.left + 7 + index * 20, centreY);
        return hit != null && masthead.contains(hit);
      }),
      // The nav and every box above it: a non-zero offset anywhere in that
      // chain carries the masthead with it.
      scrolled: chain.filter((node) => node.scrollTop !== 0).map((node) => node.className || node.tagName),
    };
  }, stoplights);
}

// 100px is below the nav's pinned rows (masthead, Exit, search: 128px), so
// the nav overflows and the scroll has somewhere to go: that is a small
// window at high zoom. The other heights are the full window and its
// 640px minimum, where nothing should move either.
for (const height of [100, 128, 640, 1100]) {
  test(`the masthead stays pinned under the stoplights and Exit clears them at ${height}px`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height });
    await page.goto("/settings-nav.html?theme=dark");
    await expect(page.locator(".settings-nav__exit")).toBeVisible();
    await waitForSettingsLayout(page);
    const expectClear = async (after: string) => {
      const band = await readStoplightBand(page, STOPLIGHTS);
      expect(band, after).toEqual({
        mastheadTop: 0,
        mastheadHeight: 40,
        exitOverlap: 0,
        hits: [true, true, true],
        scrolled: [],
      });
    };

    await expectClear("on open");
    // Keyboard focus walks Exit, the search field, and into the section
    // list; focusing a control below the fold scrolls its clipping ancestors.
    for (let step = 0; step < 4; step += 1) {
      await page.keyboard.press("Tab");
      await expectClear(`after Tab ${step + 1}`);
    }
    // A reveal aligns its target to the top, then the bottom, of every
    // scrolling ancestor it can move.
    for (const block of ["start", "end"] as const) {
      await page.locator(".settings-nav").evaluate((nav, align) => {
        for (const target of nav.querySelectorAll<HTMLElement>(".settings-search, .settings-nav__button")) {
          target.scrollIntoView({ block: align });
        }
      }, block);
      await expectClear(`after scrollIntoView({ block: "${block}" })`);
    }
    // And a script that writes the offset directly, on every ancestor.
    await page.locator(".settings-nav").evaluate((nav) => {
      for (let node: Element | null = nav; node; node = node.parentElement) node.scrollTop = 1_000_000;
    });
    await expectClear("after scrollTop writes");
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

async function expectProviderCatalogToFit(page: Page, platforms: number) {
  await expect(page.locator(".messaging-status-chip")).toHaveCount(platforms);
  await waitForSettingsLayout(page);
  const report = await page.evaluate(() => window.checkProviderCatalog());
  expect(report.violations).toEqual([]);
  expect(report.checked).toBeGreaterThanOrEqual(platforms ? 3 : 2);
  expect(report.actions).toBe(2);
}

/** Scrolls the page to its end, past the Providers card at its top. */
async function scrollPastProviders(page: Page) {
  await page.locator(".settings-content").evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await waitForSettingsLayout(page);
}

test("AI providers opens on the Providers list with Refresh and Set up an agent in view", async ({ page }) => {
  for (const [width, theme, platforms] of [[650, "dark", 6], [960, "light", 6], [1440, "dark", 0]] as const) {
    await page.setViewportSize({ width, height: 540 });
    await page.goto(`/settings-nav.html?pane=models&theme=${theme}${platforms ? "&messaging" : ""}`);
    const pane = page.getByRole("region", { name: "Model settings" });
    const providers = pane.getByRole("region", { name: "Providers" });
    const refresh = page.getByRole("button", { name: "Refresh all providers" });
    const setUp = providers.getByRole("button", { name: "Set up an agent" });
    await expect(refresh).toBeEnabled();
    expect(await pane.locator(".settings-head").first().getByRole("button")
      .allTextContents()).toEqual(["Collapse all", "Expand all"]);
    expect(await page.locator(".settings-titlebar").getByRole("button", { name: /Refresh/ }).count()).toBe(0);
    expect(await providers.locator(".provider-catalog__actions").getByRole("button")
      .allTextContents()).toEqual(["Refresh all providers", "Set up an agent"]);
    // Providers is the first card, and its bar comes before the first
    // provider row: both actions are on screen without scrolling.
    expect(await providers.evaluate((card) =>
      card.parentElement!.querySelector(":scope > .settings-panel") === card)).toBe(true);
    expect(await refresh.evaluate((button) => {
      const index = document.querySelector("[aria-label='Provider index']")!;
      return Boolean(button.compareDocumentPosition(index) & Node.DOCUMENT_POSITION_FOLLOWING);
    })).toBe(true);
    await waitForSettingsLayout(page);
    expect(await page.locator(".settings-content").evaluate((node) => node.scrollTop)).toBe(0);
    await expect(refresh).toBeInViewport({ ratio: 1 });
    await expect(setUp).toBeInViewport({ ratio: 1 });
    await expectProviderCatalogToFit(page, platforms);
    const refreshBox = await refresh.boundingBox();
    await refresh.click();
    const cancel = providers.getByRole("button", { name: "Cancel refresh" });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await expect(providers.getByRole("status")).toContainText("0 of 1");
    await expectProviderCatalogToFit(page, platforms);
    expect(await cancel.boundingBox()).toEqual(refreshBox);
    const audit = await runAxeAudit(page, ".settings-content .provider-catalog");
    expect(audit.violations.map((violation) => violation.id)).toEqual([]);
    const chrome = await runAxeAudit(page, ".settings-titlebar");
    expect(chrome.violations.map((violation) => violation.id)).toEqual([]);
    await cancel.click();
    await expect(refresh).toBeInViewport({ ratio: 1 });
    await expect(pane.getByRole("alert")).toHaveCount(0);
  }
});

for (const [failure, detail] of [
  ["start", "Cannot start discovery"],
  ["cancel", "Cannot stop discovery"],
  ["provider", "Discovery timed out"],
] as const) {
  test(`provider refresh shows a ${failure} failure under its button`, async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 540 });
    await page.goto(`/settings-nav.html?pane=models&messaging&refreshFailure=${failure}`);
    const pane = page.getByRole("region", { name: "Model settings" });
    await page.getByRole("button", { name: "Refresh all providers" }).click();
    if (failure === "cancel") await page.getByRole("button", { name: "Cancel refresh" }).click();
    const result = pane.getByText(detail);
    await expect(result).toBeInViewport({ ratio: 1 });
    await expect(pane.getByRole("alert")).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => window.noticeMessage)).toBeUndefined();
  });
}

test("provider refresh sends a notice if the user scrolls away before failure", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await page.goto("/settings-nav.html?pane=models&refreshFailure=delayed");
  await page.getByRole("button", { name: "Refresh all providers" }).click();
  await expect(page.getByRole("button", { name: "Cancel refresh" })).toBeVisible();
  await scrollPastProviders(page);
  await page.evaluate(() => window.finishDiscovery!());
  const detail = page.getByText("Discovery timed out");
  await expect(detail).toBeAttached();
  await expect(detail).not.toBeInViewport();
  await expect.poll(() => page.evaluate(() => window.noticeMessage)).toContain("Refresh failed for Codex");
});

// The catalog re-read that follows a run fails a render after the run ends.
test("provider refresh sends a notice when the catalog read after it fails", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await page.goto("/settings-nav.html?pane=models&refreshFailure=catalog");
  await page.getByRole("button", { name: "Refresh all providers" }).click();
  await expect(page.getByRole("button", { name: "Cancel refresh" })).toBeVisible();
  await scrollPastProviders(page);
  await page.evaluate(() => {
    window.catalogFails = true;
    window.finishDiscovery!();
  });
  await expect.poll(() => page.evaluate(() => window.noticeMessage)).toContain("Catalog read failed");
});

test("provider refresh leaves an earlier failure on the page without a notice", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await page.goto("/settings-nav.html?pane=models&refreshFailure=persisted");
  await expect(page.getByRole("button", { name: "Refresh all providers" })).toBeAttached();
  await scrollPastProviders(page);
  await page.evaluate(() => window.finishRead!());
  const pane = page.getByRole("region", { name: "Model settings" });
  await expect(pane.getByRole("alert")).toContainText("Refresh failed for Codex");
  await waitForSettingsLayout(page);
  expect(await page.evaluate(() => window.noticeMessage)).toBeUndefined();
});

// ── Settings search ─────────────────────────────────────────────────────
// The results take the section list's place in the same lane, so the lane is
// their fixed box: typing must never move the field or resize the list.

async function openSearch(
  page: Page,
  options: { theme?: Theme; height?: number; pane?: string; linear?: boolean } = {},
) {
  await page.setViewportSize({ width: 1200, height: options.height ?? 900 });
  const query = new URLSearchParams({ theme: options.theme ?? "dark" });
  if (options.pane) query.set("pane", options.pane);
  if (options.linear) query.set("linear", "1");
  await page.goto(`/settings-nav.html?${query}`);
  const field = page.getByRole("combobox", { name: "Search settings" });
  await expect(field).toBeVisible();
  await waitForSettingsLayout(page);
  return field;
}

type Box = { top: number; bottom: number; left: number; right: number };
async function boxOf(page: Page, selector: string): Promise<Box> {
  return page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
  });
}

function expectSameBox(actual: Box, expected: Box, what: string) {
  for (const edge of ["top", "bottom", "left", "right"] as const) {
    expect(Math.abs(actual[edge] - expected[edge]), `${what}: ${edge}`).toBeLessThanOrEqual(0.5);
  }
}

test("searching never moves the field and fills the section list's own lane", async ({ page }) => {
  const field = await openSearch(page);
  const fieldBox = await boxOf(page, ".settings-search");
  const laneBox = await boxOf(page, ".settings-nav__sections");

  // Many results, a few, and none.
  for (const query of ["codex", "linear", "zzqx"]) {
    await field.fill(query);
    await expect(page.locator(".settings-search-results")).toBeVisible();
    expectSameBox(await boxOf(page, ".settings-search"), fieldBox, `field for "${query}"`);
    expectSameBox(await boxOf(page, ".settings-search-results"), laneBox, `results lane for "${query}"`);
  }
  await field.fill("");
  expectSameBox(await boxOf(page, ".settings-nav__sections"), laneBox, "section list after clearing");
});

test("every result row fits its lane, with its path on one line", async ({ page }) => {
  const field = await openSearch(page);
  await field.fill("pasted linear images");
  const problems = await page.locator(".settings-search-results").evaluate((lane) => {
    const clip = lane.getBoundingClientRect();
    return [...lane.querySelectorAll<HTMLElement>("[role='option']")].flatMap((option) => {
      const box = option.getBoundingClientRect();
      const path = option.querySelector<HTMLElement>(".settings-search-results__path")!;
      const lineHeight = Number.parseFloat(getComputedStyle(path).lineHeight);
      const issues: string[] = [];
      if (box.left < clip.left - 0.5 || box.right > clip.right + 0.5) issues.push("escapes the lane");
      if (path.getBoundingClientRect().height > lineHeight + 1) issues.push("path wraps");
      return issues.map((issue) => `${option.textContent}: ${issue}`);
    });
  });
  expect(problems).toEqual([]);
});

for (const theme of ["dark", "light"] as const) {
  test(`Settings search passes WCAG 2.2 AA with results and with none, in the ${theme} theme`, async ({ page }) => {
    const field = await openSearch(page, { theme });
    for (const query of ["codex", "zzqx"]) {
      await field.fill(query);
      await field.press("ArrowDown");
      const results = await new AxeBuilder({ page })
        .include(".settings-nav")
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(results.violations.map((violation) => ({
        query,
        id: violation.id,
        targets: violation.nodes.map((node) => node.target.join(" ")),
      }))).toEqual([]);
    }
  });
}

test("the field shows a focus ring when Tab reaches it", async ({ page }) => {
  await openSearch(page);
  await page.getByRole("button", { name: /Exit Settings/ }).focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("combobox", { name: "Search settings" })).toBeFocused();
  const ring = await page.locator(".settings-search").evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
  });
  expect(ring.style).not.toBe("none");
  expect(ring.width).toBeGreaterThanOrEqual(2);
});

test("a result opens its page and reveals the setting below its card's pinned header", async ({ page }) => {
  const field = await openSearch(page, { pane: "about" });
  await field.fill("confirm quit");
  await field.press("Enter");
  const control = page.getByRole("switch", { name: "Confirm quit when threads or terminals are active" });
  await expect(control).toBeFocused();
  const placement = await control.evaluate((element) => {
    const fieldRow = element.closest<HTMLElement>(".settings-field")!;
    const header = fieldRow.closest(".settings-panel")!.querySelector(".settings-section__header-button")!;
    const pane = fieldRow.closest(".settings-content")!.getBoundingClientRect();
    const row = fieldRow.getBoundingClientRect();
    return {
      revealed: fieldRow.hasAttribute("data-search-revealed"),
      belowHeader: row.top - header.getBoundingClientRect().bottom,
      inPane: row.top >= pane.top && row.bottom <= pane.bottom,
    };
  });
  expect(placement.revealed).toBe(true);
  expect(placement.belowHeader).toBeGreaterThanOrEqual(0);
  expect(placement.inPane).toBe(true);
});

test("a connection's switch is found on its row and outlined there", async ({ page }) => {
  const field = await openSearch(page, { pane: "about", linear: true });
  await field.fill("linear images");
  const first = page.getByRole("option").first();
  await expect(first).toContainText("Attach images in text pasted from Linear");
  await expect(first).not.toContainText("Connect Linear first");
  await field.press("Enter");
  const control = page.getByRole("switch", { name: "Attach images in text pasted from Linear" });
  await expect(control).toBeFocused();
  await expect(control.locator("xpath=..")).toHaveAttribute("data-search-revealed", "");
});

// A collapsed card is `inert` until React commits it open, and Chromium
// refuses focus inside it. On the page already open, that commit came after
// the reveal's frame, so the setting was outlined but focus stayed in the
// search field. jsdom has no inert focus rule, so only Chromium shows it.
async function revealedFocus(page: Page, switchName: RegExp) {
  const control = page.getByRole("switch", { name: switchName });
  await expect(control).toBeFocused();
  return control.evaluate((element) => {
    const pane = element.closest(".settings-content")!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return {
      inert: Boolean(element.closest("[inert]")),
      inPane: box.top >= pane.top && box.bottom <= pane.bottom,
      onTop: hit === element || element.contains(hit),
      revealed: element.closest(".settings-field")?.hasAttribute("data-search-revealed") ?? false,
    };
  });
}

for (const height of [900, 640]) {
  test(`a result on the open page reveals into a card the operator collapsed, at ${height}px`, async ({ page }) => {
    const field = await openSearch(page, { pane: "general", height });
    await page.getByRole("button", { name: "App", exact: true }).click();
    await expect(page.getByRole("button", { name: "App", exact: true })).toHaveAttribute("aria-expanded", "false");
    await field.fill("confirm quit");
    await field.press("Enter");
    // The switch takes focus as soon as the card stops being inert, while the
    // card is still opening (120 ms) and before the reveal's settle scroll
    // (OPEN_SETTLE_MS). A switch centred in a tall row sits below the
    // half-open clip for part of that, so measure the state it settles in.
    await expect.poll(() => revealedFocus(page, /^Confirm quit when threads or terminals are active/))
      .toEqual({ inert: false, inPane: true, onTop: true, revealed: true });
  });

  test(`a result two collapsed levels deep opens both, and its row takes focus when its control is disabled, at ${height}px`, async ({ page }) => {
    // "Soon to be removed" starts collapsed and holds Token Miser (Legacy),
    // whose switches are disabled while legacy Token Miser is off.
    const field = await openSearch(page, { pane: "general", height });
    await field.fill("capture diagnostic samples");
    await field.press("Enter");
    const control = page.getByRole("switch", { name: /^Capture diagnostic samples/ });
    await expect(control).toBeDisabled();
    const row = control.locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' settings-field ')][1]");
    await expect(row).toBeFocused();
    // Focus can land before the reveal scroll brings the row into the pane.
    await expect.poll(() => row.evaluate((element) => {
      const pane = element.closest(".settings-content")!.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        inert: Boolean(element.closest("[inert]")),
        topInPane: box.top >= pane.top && box.top < pane.bottom,
        revealed: element.hasAttribute("data-search-revealed"),
        // Keyboard focus is drawn, not left to the 2.4 s outline.
        focusRing: element.matches(":focus-visible") && style.outlineStyle !== "none",
      };
    })).toEqual({ inert: false, topInPane: true, revealed: true, focusRing: true });

    // Once revealed, the row must stay put while the nested group settles.
    const topAt = () => row.evaluate((element) =>
      Math.round(element.getBoundingClientRect().top - element.closest(".settings-content")!.getBoundingClientRect().top));
    const settled = await topAt();
    await page.waitForTimeout(400);
    expect(await topAt()).toBe(settled);
  });
}
