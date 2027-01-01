import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// The instruction after a review is a whole prompt. However long it is, the
// review card keeps its findings and its action in view, and the status line
// stays one line with its spinner beside it.

const open = async (page: Page, query: string) => {
  await page.goto(`/review-next-step.html?${query}`);
  await expect(page.locator(".review-todo__auto")).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
};

/** What a long next step must not do, on the card and in the transcript. */
const problems = (page: Page) => page.evaluate(() => {
  const found: string[] = [];
  const card = document.querySelector<HTMLElement>(".thread-todo-card")!;
  const body = card.querySelector<HTMLElement>(".thread-todo-card__body")!;
  const view = body.getBoundingClientRect();
  if (body.scrollWidth > body.clientWidth) found.push("card scrolls sideways");
  for (const title of card.querySelectorAll(".review-todo__finding-title")) {
    const box = title.getBoundingClientRect();
    if (box.height === 0 || box.top < view.top || box.bottom > view.bottom + 0.5) found.push(`finding out of view: ${title.textContent}`);
  }
  const auto = card.querySelector(".review-todo__auto")!.getBoundingClientRect();
  const mark = card.querySelector(".review-todo__auto > :first-child")!.getBoundingClientRect();
  if (auto.height > 40) found.push(`status line is ${auto.height}px tall`);
  const firstLine = auto.top + parseFloat(getComputedStyle(card.querySelector(".review-todo__auto")!).lineHeight) / 2;
  if (Math.abs((mark.top + mark.bottom) / 2 - firstLine) > 1) found.push("glyph is off the status's first line");
  for (const step of document.querySelectorAll<HTMLElement>(".review-next-step")) {
    const text = step.querySelector<HTMLElement>(".review-next-step__text")!;
    const limit = text.classList.contains("is-expanded") ? Math.min(162, innerHeight * 0.3) : 34;
    if (text.clientHeight > limit + 0.5) found.push(`next step is ${text.clientHeight}px tall`);
    if (text.clientHeight === 0) found.push("next step is hidden");
    if (!text.classList.contains("is-expanded") && text.scrollTop !== 0) found.push("next step rests mid-text");
    if (step.getBoundingClientRect().right > step.parentElement!.getBoundingClientRect().right + 0.5) found.push("next step runs past its box");
  }
  return found;
});

for (const step of ["none", "short", "long", "unbroken"]) {
  for (const phase of ["running", "held"]) {
    test(`a ${step} next step leaves the findings in view (${phase})`, async ({ page }) => {
      await page.setViewportSize({ width: 1100, height: 760 });
      await open(page, `step=${step}&phase=${phase}`);
      expect(await problems(page)).toEqual([]);
      const more = page.getByRole("button", { name: "Show more of the next step" });
      await expect(more).toHaveCount(step === "long" || step === "unbroken" ? 2 : 0);
      if (await more.count() === 0) return;
      // Each opens on its own, scrolls inside its cap, and closes again.
      const rested = await page.locator(".thread-todo-card").evaluate((card) => card.clientHeight);
      const button = page.getByRole("button", { name: "Don't fix or continue" });
      const buttonTop = (await button.boundingBox())!.y;
      await more.first().click();
      await more.first().click();
      expect(await problems(page)).toEqual([]);
      expect((await button.boundingBox())!.y).toBe(buttonTop);
      for (const text of await page.locator(".review-next-step__text").all()) {
        expect(await text.evaluate((element) => { element.scrollTop = 60; return element.scrollTop; })).toBe(60);
      }
      const less = page.getByRole("button", { name: "Show less of the next step" });
      await less.first().click();
      await less.first().click();
      expect(await page.locator(".thread-todo-card").evaluate((card) => card.clientHeight)).toBe(rested);
      expect(await problems(page)).toEqual([]);
    });
  }
}

test("a long next step stays bounded in the rail and a narrow transcript", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 760 });
  await open(page, "step=long&place=rail&transcript=320");
  expect(await problems(page)).toEqual([]);
  const more = page.getByRole("button", { name: "Show more of the next step" });
  await more.first().click();
  await more.first().click();
  expect(await problems(page)).toEqual([]);
});

test("an opened next step ends on a cut line in a short window", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 500 });
  await open(page, "step=long&armed=step");
  const more = page.getByRole("button", { name: "Show more of the next step" });
  await expect(page.locator(".transcript-review .review-next-step")).toContainText("When the review ends:");
  await more.first().click();
  await more.first().click();
  for (const text of await page.locator(".review-next-step__text").all()) {
    const { height } = (await text.boundingBox())!;
    expect(Math.abs((height % 17) - 8.5)).toBeLessThan(1);
  }
});

test("a keyboard open keeps the toggle in view in a short window", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 300 });
  await open(page, "step=long");
  const card = page.locator(".thread-todo-card");
  await card.getByRole("button", { name: "Show more of the next step" }).press("Enter");
  const less = card.getByRole("button", { name: "Show less of the next step" });
  await expect(less).toBeFocused();
  await expect(less).toBeInViewport({ ratio: 1 });
});

for (const theme of ["dark", "light"]) {
  test(`an opened next step passes axe (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 760 });
    await open(page, `step=long&theme=${theme}`);
    await page.locator(".thread-todo-card").getByRole("button", { name: "Show more of the next step" }).click({ timeout: 5_000 });
    expect((await runAxeAudit(page, "#root")).violations).toEqual([]);
  });
}
