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

test("renders collapsible bounded ACP reasoning blocks alongside split interject responses", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const turn = { id: "turn-grok-1", status: "completed" as const, startedAt: 1_000, completedAt: 10_000, durationMs: 9_000 };
    const longReasoning = Array.from(
      { length: 24 },
      (_, index) => `Step ${index + 1}: Inspecting build progress toast rows and spinner glyphs in the screenshot.`,
    ).join("\n\n");
    window.transcriptLayout.renderEntries([
      { type: "message", id: "user:1", role: "user", text: "What's in this image?", turn, createdAt: 1_000 },
      {
        type: "reasoning",
        id: "reasoning:turn-grok-1:0",
        status: "completed",
        createdAt: 1_100,
        completedAt: 3_500,
        durationMs: 2_400,
        summary: [],
        content: [longReasoning],
        turn,
      },
      { type: "message", id: "user:1:steer", role: "user", text: "Does it have any spinners in it?", turn, createdAt: 2_000 },
      {
        type: "message",
        id: "assistant:turn-grok-1:0",
        role: "assistant",
        phase: "final",
        text: "A dark toast panel with two in-progress builds, including fragments like “hecks run with and”.",
        turn,
        createdAt: 3_600,
      },
      {
        type: "reasoning",
        id: "reasoning:turn-grok-1:1",
        status: "completed",
        createdAt: 6_000,
        completedAt: 7_200,
        durationMs: 1_200,
        summary: [],
        content: ["Checking whether the image contains any spinners."],
        turn,
      },
      {
        type: "message",
        id: "assistant:turn-grok-1:1",
        role: "assistant",
        phase: "final",
        text: "Yes. Each of the two build rows has a small orange circular spinner on the left.",
        turn,
        createdAt: 7_300,
      },
    ], { height: 640 });
  });

  const assistantBubbles = page.locator("article.transcript-message--assistant");
  await expect(assistantBubbles).toHaveCount(2);
  await expect(assistantBubbles.nth(0)).toContainText("hecks run with and");
  await expect(assistantBubbles.nth(1)).toContainText("orange circular spinner");
  const toggles = page.locator(".transcript-reasoning__toggle");
  await expect(toggles).toHaveCount(2);
  await toggles.first().click();

  const body = page.locator(".transcript-reasoning__body").first();
  await expect(body).toBeVisible();
  const box = await body.boundingBox();
  expect(box?.height ?? 0).toBeLessThanOrEqual(282);
  const scrollable = await body.evaluate((element) => element.scrollHeight > element.clientHeight);
  expect(scrollable).toBe(true);
});

test("reserves exact height across image grids, extreme aspects, and real canvas alpha probing", async ({ page }) => {
  // Keep every lazy image within the viewport while measuring this fixture.
  const height = 2000;
  await page.setViewportSize({ ...page.viewportSize()!, height });
  await open(page);
  const beforeContentHeight = await page.evaluate((height) => {
    function makePngDataUrl(width: number, height: number, transparent: boolean): string {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      if (!transparent) {
        ctx.fillStyle = "#182230";
        ctx.fillRect(0, 0, width, height);
      }
      ctx.fillStyle = "#ff8a1f";
      ctx.fillRect(Math.floor(width / 4), Math.floor(height / 4), Math.max(1, Math.floor(width / 2)), Math.max(1, Math.floor(height / 2)));
      return canvas.toDataURL("image/png");
    }

    function makeSvgDataUrl(width: number, height: number, label: string): string {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#1a1f2b"/><text x="50%" y="50%" fill="#f7f3eb" font-size="24" text-anchor="middle">${label}</text></svg>`;
      return `data:image/svg+xml;base64,${btoa(svg)}`;
    }

    const normalUrl = makeSvgDataUrl(1200, 800, "normal");
    const ultraTallUrl = makeSvgDataUrl(100, 9000, "tall");
    const ultraWideUrl = makeSvgDataUrl(4000, 120, "wide");
    const transparentPngUrl = makePngDataUrl(96, 96, true);
    const opaquePngUrl = makePngDataUrl(96, 96, false);

    window.transcriptLayout.renderEntries([
      {
        type: "message",
        id: "user-single",
        role: "user",
        text: "Single detached screenshot",
        parts: [
          { type: "text", text: "Single detached screenshot" },
          { type: "image", url: normalUrl, alt: "Single normal" },
        ],
      },
      {
        type: "message",
        id: "user-five",
        role: "user",
        text: "Five grid captures",
        parts: [
          { type: "text", text: "Five grid captures" },
          { type: "image", url: normalUrl, alt: "Grid 1" },
          { type: "image", url: normalUrl, alt: "Grid 2" },
          { type: "image", url: normalUrl, alt: "Grid 3" },
          { type: "image", url: normalUrl, alt: "Grid 4" },
          { type: "image", url: normalUrl, alt: "Grid 5" },
        ],
      },
      {
        type: "message",
        id: "user-image-only",
        role: "user",
        text: "",
        parts: [{ type: "image", url: opaquePngUrl, alt: "Image only opaque" }],
      },
      {
        type: "message",
        id: "assistant-extremes-and-alpha",
        role: "assistant",
        text: "",
        parts: [{ type: "image", url: ultraTallUrl, alt: "Ultra tall strip" }],
      },
      {
        type: "message",
        id: "assistant-wide",
        role: "assistant",
        text: "",
        parts: [{ type: "image", url: ultraWideUrl, alt: "Ultra wide strip" }],
      },
      {
        type: "message",
        id: "assistant-alpha",
        role: "assistant",
        text: "",
        parts: [{ type: "image", url: transparentPngUrl, alt: "Transparent PNG" }],
      },
      {
        type: "message",
        id: "anchor-tail",
        role: "assistant",
        text: "Tail anchor message",
      },
    ], { height });

    return document.querySelector(".transcript-list__content")!.getBoundingClientRect().height;
  }, height);

  const content = page.locator(".transcript-list__content");
  const tile = (alt: string) => content.getByRole("button").filter({
    has: page.getByAltText(alt, { exact: true }),
  });
  // The browser can finish loading an image before React commits its metadata.
  await expect.poll(() => content.locator("img").evaluateAll((images: HTMLImageElement[]) =>
    images.filter((image) => image.complete && image.naturalWidth > 0).length,
  )).toBe(10);
  await expect(tile("Ultra tall strip")).toHaveAttribute("data-aspect-class", "ultra-tall");
  await expect(tile("Ultra wide strip")).toHaveAttribute("data-aspect-class", "ultra-wide");
  await expect(tile("Transparent PNG")).toHaveAttribute("data-has-alpha", "true");
  await expect(tile("Image only opaque")).toHaveAttribute("data-aspect-class", "small");
  await expect(tile("Image only opaque")).not.toHaveAttribute("data-has-alpha");

  const result = await content.evaluate((content) => {
    const tile = (alt: string) =>
      content.querySelector<HTMLImageElement>(`img[alt="${alt}"]`)!.closest<HTMLButtonElement>("button")!;
    const grid5 = tile("Grid 1").parentElement!;
    const grid5Tile3 = tile("Grid 3").getBoundingClientRect();
    const grid5Tile5 = tile("Grid 5").getBoundingClientRect();

    return {
      contentHeight: content.getBoundingClientRect().height,
      singleHeight: tile("Single normal").getBoundingClientRect().height,
      tallRect: {
        width: tile("Ultra tall strip").getBoundingClientRect().width,
        height: tile("Ultra tall strip").getBoundingClientRect().height,
      },
      wideRect: {
        width: tile("Ultra wide strip").getBoundingClientRect().width,
        height: tile("Ultra wide strip").getBoundingClientRect().height,
      },
      grid5TrailingRightAligned: Math.abs(grid5Tile5.right - grid5Tile3.right) < 1,
      grid5TileWidth: tile("Grid 1").getBoundingClientRect().width,
      grid5TileHeight: tile("Grid 1").getBoundingClientRect().height,
      grid5Mode: grid5.getAttribute("data-grid-mode"),
    };
  });

  expect(Math.abs(result.contentHeight - beforeContentHeight)).toBeLessThan(1);
  expect(result.singleHeight).toBeCloseTo(240, 0);
  expect(result.tallRect).toEqual({ width: 180, height: 240 });
  expect(result.wideRect).toEqual({ width: 380, height: 240 });
  expect(result.grid5Mode).toBe("grid-3");
  expect(result.grid5TileWidth).toBeCloseTo(112, 0);
  expect(result.grid5TileHeight).toBeCloseTo(112, 0);
  expect(result.grid5TrailingRightAligned).toBe(true);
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
