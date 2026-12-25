import { expect, test, type Page } from "@playwright/test";

// Reported: scrolled down in an artifact, the reviewer flashed and jumped to
// the top while other threads were running. Every parent render re-read the
// file, and its loading state collapsed the scroller.

type Fixture = Record<
  "open" | "renderAgain" | "updateThread" | "rewrite" | "failListing",
  () => void
> & { reads: () => number };

const run = (page: Page, action: keyof Fixture) => page.evaluate((name) =>
  (window as unknown as { artifactReviewerFixture: Fixture }).artifactReviewerFixture[name](), action);

/** Repeats `action` for many frames and returns the lowest scroll position painted. */
async function lowestScroll(page: Page, action: keyof Fixture) {
  return await page.evaluate(async (name) => {
    let lowest = Number.POSITIVE_INFINITY;
    for (let frame = 0; frame < 30; frame += 1) {
      (window as unknown as { artifactReviewerFixture: Fixture }).artifactReviewerFixture[name]();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      lowest = Math.min(lowest, document.querySelector(".artifact-review__body")?.scrollTop ?? -1);
    }
    return lowest;
  }, action);
}

test("a scrolled artifact holds its place while threads work and its file changes", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto("/artifact-reviewer.html");
  await run(page, "open");
  const step = page.getByRole("heading", { name: "Step 20" });
  await expect(step).toBeAttached();
  await step.evaluate((element) => element.scrollIntoView({ block: "start" }));
  const body = page.locator(".artifact-review__body");
  const scrollTop = await body.evaluate((element) => element.scrollTop);
  expect(scrollTop).toBeGreaterThan(500);

  expect(await lowestScroll(page, "renderAgain")).toBe(scrollTop);
  expect(await lowestScroll(page, "updateThread")).toBe(scrollTop);
  expect(await run(page, "reads")).toBe(1);

  await run(page, "rewrite");
  await run(page, "updateThread");
  await expect(page.getByText("Revision 2.")).toBeAttached();
  expect(await body.evaluate((element) => element.scrollTop)).toBe(scrollTop);

  // The notice takes a line above the document, which must stay on screen.
  await run(page, "failListing");
  await run(page, "updateThread");
  await expect(page.getByRole("alert")).toContainText("Could not list thread artifacts.");
  await expect(step).toBeInViewport();
});
