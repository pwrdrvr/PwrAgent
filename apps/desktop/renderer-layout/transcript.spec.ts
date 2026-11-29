import { expect, test, type Locator, type Page } from "@playwright/test";
import fc from "fast-check";
import type { TranscriptUpdate } from "./transcript-fixture";

async function open(page: Page) {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
}

type ReadingPosition = "gallery" | "near-tail" | "top";

async function sample(page: Page, position: ReadingPosition, kind?: TranscriptUpdate) {
  return page.evaluate(async ({ position, kind }) => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const sample = () => {
      const image = document.querySelector(`img[alt="Dashboard ${position === "top" ? 0 : 8}"]`)!;
      const rect = image.getBoundingClientRect();
      return {
        top: rect.top - scroller.getBoundingClientRect().top,
        left: rect.left,
        bottomDistance: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        clickable: document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === image,
      };
    };
    let settled = !kind;
    const updated = kind && window.transcriptLayout.update(kind).finally(() => { settled = true; });
    async function sampleFrames() {
      const frames = [];
      let settledFrames = 0;
      while (settledFrames < 3) {
        frames.push(await new Promise<ReturnType<typeof sample>>((resolve) => {
          // ResizeObserver runs after RAF, before paint. Sample after the
          // rendering step so its corrections have a chance to take effect.
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            channel.port1.close();
            channel.port2.close();
            resolve(sample());
          };
          requestAnimationFrame(() => channel.port2.postMessage(null));
        }));
        if (settled) settledFrames += 1;
      }
      return frames;
    }
    const [frames] = await Promise.all([sampleFrames(), updated]);
    return frames;
  }, { position, kind });
}

function positionReader(list: Locator, position: ReadingPosition) {
  return list.evaluate((scroller, position) => {
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    const end = scroller.scrollHeight - scroller.clientHeight;
    if (position === "gallery") {
      const image = scroller.querySelector('img[alt="Dashboard 8"]')!;
      scroller.scrollTop += image.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 32;
    } else {
      scroller.scrollTop = position === "near-tail" ? end - 38 : 0;
    }
    scroller.dispatchEvent(new Event("scroll"));
    return end - scroller.scrollTop;
  }, position);
}

async function park(page: Page, position: ReadingPosition) {
  const pane = page.locator(".transcript-panel");
  // Keep the full gallery in view while its lazy images acquire their
  // intrinsic sizes. Bottom-follow during a resize can undo an individual
  // scrollIntoView before IntersectionObserver has even seen the tile.
  const originalHeight = await pane.evaluate((element) => {
    const height = element.style.height;
    element.style.height = "100vh";
    return height;
  });
  const list = pane.locator(".transcript-list__items");
  const images = list.locator("img");
  await expect(images).toHaveCount(12);
  await expect.poll(() => images.evaluateAll((elements: HTMLImageElement[]) =>
    elements.filter((image) => image.complete && image.naturalWidth > 0).length
  )).toBe(12);
  await pane.evaluate((element, height) => { element.style.height = height; }, originalHeight);
  await positionReader(list, position);
  return (await sample(page, position)).at(-1)!;
}

async function replay(
  page: Page,
  identified: boolean,
  position: ReadingPosition,
  updates: readonly TranscriptUpdate[],
) {
  await page.evaluate((hasId) => window.transcriptLayout.reset(hasId), identified);
  const before = await park(page, position);
  expect(before.clickable).toBe(true);
  // Background updates can move the scroll offset to compensate for inserted
  // content. The image itself must stay in place and under the pointer.
  for (const update of updates) {
    const frames = await sample(page, position, update);
    const context = JSON.stringify({ update, before, frames });
    for (const frame of frames) {
      expect(Math.abs(frame.top - before.top), context).toBeLessThan(1);
      expect(Math.abs(frame.left - before.left), context).toBeLessThan(1);
      expect(frame.clickable, context).toBe(true);
    }
  }
}

for (const [name, updates, identified, position] of [
  ["keeps the screenshot still when work finishes and usage arrives", ["finish", "pricing"], true, "near-tail"],
  ["keeps the screenshot still when late work changes its gallery group", ["regroup"], true, "gallery"],
  ["keeps the screenshot still while anonymous transcripts update", ["tools"], false, "gallery"],
  ["keeps the screenshot still through history, usage and image updates",
    ["loading", "saved-viewport", "prepend", "pricing", "tools", "usage", "image"], true, "gallery"],
  ["keeps the screenshot still when history lands at the top alongside a new reply",
    ["prepend-and-append"], true, "top"],
] as const) {
  test(name, async ({ page }) => {
    await open(page);
    await replay(page, identified, position, updates);
  });
}

test("End resumes following when a pane resize already reached the bottom", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.transcriptLayout.reset(true, "navigation"));

  const list = page.locator(".transcript-list__items");
  const bottomDistance = () => list.evaluate((element) =>
    element.scrollHeight - element.clientHeight - element.scrollTop);
  expect(await positionReader(list, "near-tail")).toBe(38);
  await list.evaluate((element) => {
    const panel = element.closest<HTMLElement>(".transcript-panel")!;
    panel.style.height = `${panel.clientHeight + 80}px`;
  });
  // Resize can reach the bottom, but only End expresses the intent to follow.
  await expect.poll(bottomDistance).toBeLessThanOrEqual(1);
  await list.press("End");
  await page.evaluate(() => window.transcriptLayout.appendReply());
  await expect.poll(bottomDistance).toBeLessThanOrEqual(1);
});

test("keeps focus on the first of two replayed work disclosures after an append", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.transcriptLayout.reset(true, "replay"));
  const disclosures = page.locator(".transcript-work-phase-group__toggle");
  await expect(disclosures).toHaveCount(2);
  const first = disclosures.first();
  await first.focus();
  await expect(first).toBeFocused();

  await page.evaluate(() => window.transcriptLayout.appendReply());

  await expect(disclosures).toHaveCount(2);
  await expect(first).toBeFocused();
});

const modelRuns = Number(process.env.PWRAGENT_TRANSCRIPT_LAYOUT_RUNS ?? 0);
if (modelRuns > 0) {
  test("keeps the reading position through generated background updates", async ({ page }) => {
    test.setTimeout(1500 * modelRuns + 10_000);
    await open(page);
    const updates = fc.constantFrom<TranscriptUpdate>(
      "tools", "usage", "pricing", "loading", "saved-viewport", "prepend",
      "prepend-and-append", "finish", "regroup", "image",
    );
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      fc.constantFrom<ReadingPosition>("top", "gallery", "near-tail"),
      fc.array(updates, { minLength: 1, maxLength: 12, size: "max" }),
      (identified, position, sequence) => replay(page, identified, position, sequence),
    ), {
      numRuns: modelRuns,
      seed: process.env.PWRAGENT_LAYOUT_SEED === undefined ? undefined : Number(process.env.PWRAGENT_LAYOUT_SEED),
      path: process.env.PWRAGENT_TRANSCRIPT_LAYOUT_PATH,
    });
  });
}
