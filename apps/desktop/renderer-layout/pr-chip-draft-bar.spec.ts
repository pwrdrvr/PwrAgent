import { expect, test, type Page } from "@playwright/test";

/**
 * A draft PR chip carries a short gray bar under its PR: the marker that says
 * "draft" apart from the dot's check color. It only reads as a marker when it
 * sits under the PR number.
 *
 * Centered on the whole label, the bar of an `org/repo#n` chip landed under
 * the middle of the repository name. There it read as an underline of the
 * name, and in the Star Map's compact composer it ran into the descender of
 * any `g`, `p` or `y` above it. The number has no descenders, and it is what
 * the draft state belongs to.
 *
 * The prefix-free sidebar chip is the control: its bar stays centered under
 * the dot and number, exactly as before.
 */

const EDITOR_TEXT_SIZES = ["xs", "sm", "md", "lg", "xl"] as const;

async function open(page: Page, editorTextSize: (typeof EDITOR_TEXT_SIZES)[number]) {
  await page.goto("/pr-chip-draft-bar.html");
  await page.waitForFunction(() => Boolean(window.prChipDraftBar));
  await page.evaluate(async () => {
    await Promise.all(['500 11px "Geist Mono"', '400 14px "Geist Sans"']
      .map((font) => document.fonts.load(font)));
  });
  await page.evaluate(async (size) => {
    window.prChipDraftBar.render({ editorTextSize: size });
    await document.fonts.ready;
  }, editorTextSize);
  // Two draft chips in each composer, one in each sidebar surface.
  await page.waitForFunction(() => document.querySelectorAll(".pr-chip__draft-bar").length === 6);
}

type Measured = {
  surface: string;
  label: string;
  barLeft: number;
  barRight: number;
  numberLeft: number;
  numberRight: number;
  leadCenter: number;
};

async function measure(page: Page): Promise<Measured[]> {
  return page.evaluate(() => {
    // The `#n` run of a label, wherever the markup splits its text.
    const numberRect = (label: Element) => {
      const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      const texts: Text[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text);
      const full = texts.map((text) => text.data).join("");
      let start = full.lastIndexOf("#");
      const range = document.createRange();
      let offset = 0;
      for (const text of texts) {
        if (start >= offset && start <= offset + text.data.length) {
          range.setStart(text, start - offset);
          start = Number.POSITIVE_INFINITY;
        }
        offset += text.data.length;
      }
      const last = texts[texts.length - 1];
      range.setEnd(last, last.data.length);
      return range.getBoundingClientRect();
    };
    return [...document.querySelectorAll<HTMLElement>("[data-surface]")].flatMap((surface) =>
      [...surface.querySelectorAll<HTMLElement>(".pr-chip--draft")].map((chip) => {
        const label = chip.querySelector(".pr-chip__label")!;
        const bar = chip.querySelector(".pr-chip__draft-bar")!.getBoundingClientRect();
        const number = numberRect(label);
        const lead = (chip.querySelector(".pr-chip__lead") ?? chip).getBoundingClientRect();
        return {
          surface: surface.dataset.surface ?? "",
          label: label.textContent ?? "",
          barLeft: bar.left,
          barRight: bar.right,
          numberLeft: number.left,
          numberRight: number.right,
          leadCenter: lead.left + lead.width / 2,
        };
      }));
  });
}

for (const size of EDITOR_TEXT_SIZES) {
  test(`a draft chip's bar sits under its PR number (${size} editor text)`, async ({ page }) => {
    await open(page, size);
    const chips = await measure(page);
    expect(chips.map((chip) => chip.surface).sort()).toEqual([
      "compact",
      "compact",
      "composer",
      "composer",
      "sidebar-plain",
      "sidebar-prefixed",
    ]);

    for (const chip of chips) {
      const name = `${chip.surface} ${chip.label}`;
      if (chip.label.includes("/")) {
        // The whole bar lies under the number, and centered on it.
        expect.soft(chip.barLeft, `${name}: bar starts under the number`)
          .toBeGreaterThanOrEqual(chip.numberLeft - 0.5);
        expect.soft(chip.barRight, `${name}: bar ends under the number`)
          .toBeLessThanOrEqual(chip.numberRight + 0.5);
        const barCenter = (chip.barLeft + chip.barRight) / 2;
        const numberCenter = (chip.numberLeft + chip.numberRight) / 2;
        expect.soft(Math.abs(barCenter - numberCenter), `${name}: bar centered on the number`)
          .toBeLessThan(0.5);
      } else {
        // No prefix: centered under the dot and number, as it always was.
        const barCenter = (chip.barLeft + chip.barRight) / 2;
        expect.soft(Math.abs(barCenter - chip.leadCenter), `${name}: bar centered on the lead`)
          .toBeLessThan(0.5);
      }
    }
  });
}

for (const held of [false, true]) {
  test(`a delayed merge offer preserves geometry with ${held ? "a long hold" : "a split button"}`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto("/pr-chip-draft-bar.html");
    await page.evaluate((hold) => window.prChipDraftBar.renderOpenPullRequest(hold), held);
    if (held) await page.addStyleTag({ content: ".pr-status-card__merge-row, .pr-status-card__merge-reason { font-size: 18px }" });
    const chip = page.getByRole("button", { name: /Open ExampleOrg/ });
    await chip.focus();
    await chip.hover();
    const card = page.locator(".pr-status-card");
    await expect(card.getByText("Copy URL")).toBeVisible();
    const measure = () => card.evaluate(async (element) => {
      await document.fonts.ready;
      const { height, width } = element.getBoundingClientRect();
      return {
        height, width, scroll: window.scrollY,
        following: document.querySelector("p")!.getBoundingClientRect().top,
      };
    });
    await expect(card.getByText("Checking merge…")).toBeVisible();
    const pending = await measure();
    await page.evaluate(() => window.prChipDraftBar.finishLookup());
    await expect(card.getByText(held ? /Merge waits for Catalog validation/ : "Squash merge")).toBeVisible();
    expect(await measure()).toEqual(pending);
    await expect(chip).toBeFocused();
  });
}

test("keyboard focus reveals a clipped merge hold without leaving the chip", async ({ page }) => {
  await page.goto("/pr-chip-draft-bar.html");
  await page.evaluate(async () => {
    window.prChipDraftBar.renderOpenPullRequest(true);
    // The card is positioned from the chip's first focused rectangle.
    // A late font swap moves its anchor and dismisses the nested tooltip.
    await document.fonts.ready;
  });
  await page.keyboard.press("Tab");
  const chip = page.getByRole("button", { name: /Open ExampleOrg/ });
  await expect(chip).toBeFocused();
  await expect(page.getByText("Checking merge…")).toBeVisible();
  // The card loads additional fonts. Let its anchor settle before revealing
  // the hold, since moving an open tooltip's anchor dismisses it.
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    window.prChipDraftBar.finishLookup();
  });
  const reason = page.locator(".pr-status-card__merge-reason");
  await expect(reason).toBeVisible();
  expect(await reason.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  const tooltip = page.locator(".viewport-tooltip");
  await expect(tooltip).toHaveText((await reason.innerText()).trim());
  await expect(chip).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(tooltip).toHaveCount(0);
});

test("a reason that fits does not repeat in a tooltip", async ({ page }) => {
  await page.goto("/pr-chip-draft-bar.html");
  await page.evaluate(() => window.prChipDraftBar.renderOpenPullRequest(true, "CI"));
  await page.keyboard.press("Tab");
  await page.evaluate(() => window.prChipDraftBar.finishLookup());
  const reason = page.getByText("Merge waits for CI", { exact: true });
  await expect(reason).toBeVisible();
  await expect(reason).not.toHaveAttribute("title");
  await reason.hover();
  await expect(page.locator(".viewport-tooltip")).toHaveCount(0);
});
