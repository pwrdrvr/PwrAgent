import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// The realistic image gallery (transcript-images-fixture.tsx): every message
// shape that carries images, with the captures operators actually paste.

async function openGallery(page: Page, theme: "dark" | "light", width?: number) {
  // Keep every lazy image within the viewport so the whole gallery decodes.
  await page.setViewportSize({ width: 900, height: 5800 });
  await page.goto("/transcript-images.html");
  await page.waitForFunction(() => Boolean(window.transcriptImages));
  await page.evaluate(({ theme, width }) => {
    window.transcriptImages.setTheme(theme);
    window.transcriptImages.render({ width });
  }, { theme, width });
  const content = page.locator(".transcript-list__content");
  const imageCount = await content.locator("img[alt]").count();
  await expect.poll(() => content.locator("img").evaluateAll((images: HTMLImageElement[]) =>
    images.filter((image) => image.complete && image.naturalWidth > 0).length,
  )).toBe(imageCount);
  await expect(content.locator('button[data-image-state="pending"]')).toHaveCount(0);
  return content;
}

test("every image frame hugs its picture and every user-role gallery sits outside its bubble", async ({ page }) => {
  const content = await openGallery(page, "dark");
  const report = await content.evaluate((content) => {
    const problems: string[] = [];
    const buttons = [...content.querySelectorAll<HTMLButtonElement>(
      "button.transcript-message__image-button, button.transcript-activity__image-button",
    )];
    for (const button of buttons) {
      const image = button.querySelector("img")!;
      const name = image.alt;
      const frame = button.getBoundingClientRect();
      const picture = image.getBoundingClientRect();
      const fit = button.dataset.imageFit;
      if (fit === "cover") {
        // Covered frames (singles with their own aspect, strips, mosaic
        // tiles) are filled edge to edge: no bars anywhere.
        for (const edge of ["left", "top", "right", "bottom"] as const) {
          if (Math.abs(frame[edge] - picture[edge]) >= 1) {
            problems.push(`${name}: ${edge} bar of ${Math.abs(frame[edge] - picture[edge]).toFixed(1)}px`);
          }
        }
        if (button.dataset.tileLayout === "single" && !button.dataset.aspectClass?.startsWith("ultra")) {
          const frameRatio = frame.width / frame.height;
          const naturalRatio = image.naturalWidth / image.naturalHeight;
          if (Math.abs(frameRatio - naturalRatio) / naturalRatio > 0.01) {
            problems.push(`${name}: frame ratio ${frameRatio.toFixed(3)} vs image ${naturalRatio.toFixed(3)}`);
          }
        }
      } else if (fit === "intrinsic") {
        // A small picture shows at its own size, never enlarged.
        if (Math.abs(picture.width - image.naturalWidth) >= 1 || Math.abs(picture.height - image.naturalHeight) >= 1) {
          problems.push(`${name}: intrinsic image drawn at ${picture.width}×${picture.height}`);
        }
        if (frame.width > Math.max(44, image.naturalWidth) + 1 || frame.height > Math.max(44, image.naturalHeight) + 1) {
          problems.push(`${name}: intrinsic frame ${frame.width}×${frame.height} wider than its target`);
        }
      } else {
        problems.push(`${name}: unexpected fit ${fit ?? "none"}`);
      }

      // A user-role message's gallery is never inside a bordered bubble,
      // except a combined delivery's flat member sections.
      const bubble = button.closest("article.transcript-message--user, article.transcript-message--injected");
      if (bubble && !button.closest(".transcript-delivery")) {
        problems.push(`${name}: inside a ${bubble.className} bubble`);
      }
    }
    return { problems, buttons: buttons.length };
  });

  expect(report.buttons).toBeGreaterThan(20);
  expect(report.problems).toEqual([]);
});

test("a mosaic in a narrow transcript shrinks as a whole and keeps its tiles' shape", async ({ page }) => {
  // 420px is the transcript column of a 1280px window with the right rail
  // open: the 82% user-turn column is narrower than a mosaic's full width.
  const content = await openGallery(page, "dark", 420);
  const report = await content.evaluate((content) => {
    const problems: string[] = [];
    const grids = [...content.querySelectorAll<HTMLElement>(
      ".transcript-message__image-grid:is([data-grid-mode='grid-2'], [data-grid-mode='grid-3'])",
    )];
    for (const grid of grids) {
      const fullWidth = Number.parseFloat(grid.style.width);
      const gridRect = grid.getBoundingClientRect();
      const scale = gridRect.width / fullWidth;
      const fullTile = grid.dataset.gridMode === "grid-2" ? 180 : 128;
      const name = `${grid.dataset.gridMode} of ${grid.children.length}`;
      for (const tile of grid.querySelectorAll<HTMLElement>("button")) {
        const rect = tile.getBoundingClientRect();
        // Every row is the full-size row scaled by the same factor as the
        // gallery's width; a fixed row height stretches the tiles tall.
        if (Math.abs(rect.height - fullTile * scale) > 1.5) {
          problems.push(`${name}: tile ${rect.width.toFixed(1)}×${rect.height.toFixed(1)} at scale ${scale.toFixed(3)}`);
        }
        if (rect.right > gridRect.right + 0.5 || rect.bottom > gridRect.bottom + 0.5) {
          problems.push(`${name}: tile overflows its gallery`);
        }
      }
    }
    return { problems, grids: grids.length, scales: grids.map((grid) => grid.getBoundingClientRect().width) };
  });

  expect(report.grids).toBeGreaterThan(3);
  // The column really is narrower than a full mosaic.
  expect(Math.min(...report.scales)).toBeLessThan(364);
  expect(report.problems).toEqual([]);
});

test("dragging the pane narrower keeps the reading line on its image while galleries above rescale", async ({ page }) => {
  // Decode the whole gallery first, so only the drag changes layout.
  await openGallery(page, "dark");
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.evaluate(() => window.transcriptImages.render({ width: 860, height: 700 }));
  const tolerance = 1;
  const report = await page.evaluate(async (tolerance) => {
    const frame = async (update?: () => void) => {
      await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      update?.();
      // Sample in a task after the frame's resize observers have run.
      await new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          channel.port2.close();
          resolve();
        };
        channel.port2.postMessage(null);
      });
    };
    // Let the list finish its own resize pass before the reader scrolls.
    await document.fonts.ready;
    await frame();
    await frame();
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const image = scroller.querySelector<HTMLElement>('img[alt="Handoff iPhone portrait"]')!.closest("button")!;
    const top = () => image.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    // Put the reading line (32px down) inside the handoff capture, below
    // the single images that rescale with the column.
    scroller.scrollTop += top() - 12;
    scroller.dispatchEvent(new Event("scroll"));
    await frame();
    await frame();
    const start = top();
    const startScroll = scroller.scrollTop;
    const sample = (width: number) => ({ width, drift: Math.abs(top() - start) });
    let previous = sample(860);
    const consecutiveDrifts = [];
    // Apply a new width on every frame. Chromium can expose the new layout
    // one frame before its scroll correction. The next resize still happens
    // on schedule, so a correction that keeps getting superseded fails here.
    for (let width = 852; width >= 380; width -= 8) {
      await frame(() => window.transcriptImages.render({ width, height: 700 }));
      const current = sample(width);
      if (previous.drift >= tolerance && current.drift >= tolerance) {
        consecutiveDrifts.push({ previous, current });
      }
      previous = current;
    }
    await frame();
    return {
      consecutiveDrifts,
      finalDrift: sample(380).drift,
      scrollChange: Math.abs(scroller.scrollTop - startScroll),
    };
  }, tolerance);
  expect(report.scrollChange, "The resize should require a scroll correction").toBeGreaterThan(tolerance);
  expect(report.consecutiveDrifts, "Image drift across consecutive resize frames").toEqual([]);
  expect(report.finalDrift, "Image drift after the drag ends").toBeLessThan(tolerance);
});

test("a failed or unavailable image keeps its mosaic tile and stays inside the gallery", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 2000 });
  await page.goto("/transcript-images.html");
  await page.waitForFunction(() => Boolean(window.transcriptImages));
  await page.evaluate(() => {
    const { sources } = window.transcriptImages;
    const good = Object.values(sources)[0] as string;
    const broken = "data:image/png;base64,AAAA";
    const unavailable = { type: "image" as const, url: good, alt: "Gone", unavailableReason: "Image no longer available" };
    window.transcriptImages.renderEntries([
      {
        type: "message", id: "two-with-broken", role: "user", text: "Two",
        parts: [
          { type: "text", text: "Two" },
          { type: "image", url: good, alt: "Good A" },
          { type: "image", url: broken, alt: "Broken A" },
        ],
      },
      {
        type: "message", id: "five-with-gone", role: "assistant", text: "",
        parts: [
          { type: "image", url: good, alt: "Good 1" },
          unavailable,
          { type: "image", url: good, alt: "Good 3" },
          { type: "image", url: broken, alt: "Broken 4" },
          { type: "image", url: good, alt: "Good 5" },
        ],
      },
      { type: "message", id: "tail", role: "assistant", text: "Tail" },
    ] as never);
  });
  const content = page.locator(".transcript-list__content");
  await expect(content.locator(".transcript-message__image-fallback")).toHaveCount(3);

  const problems = await content.evaluate((content) => {
    const found: string[] = [];
    const grids = content.querySelectorAll<HTMLElement>(
      ".transcript-message__image-grid:is([data-grid-mode='grid-2'], [data-grid-mode='grid-3'])",
    );
    for (const grid of grids) {
      const gridRect = grid.getBoundingClientRect();
      const tileWidths = [...grid.querySelectorAll(":scope > .transcript-message__image-button")]
        .map((tile) => tile.getBoundingClientRect().width);
      for (const child of grid.children) {
        const rect = child.getBoundingClientRect();
        const name = `${grid.dataset.gridMode} ${child.className}`;
        // A card's box stretches to its row, so unless it clips, check what
        // it draws too.
        const parts = getComputedStyle(child).overflow === "hidden"
          ? [child]
          : [child, ...child.querySelectorAll("*")];
        for (const part of parts) {
          const partRect = part.getBoundingClientRect();
          if (partRect.width === 0 || partRect.height === 0) continue;
          if (partRect.left < gridRect.left - 0.5 || partRect.right > gridRect.right + 0.5
            || partRect.top < gridRect.top - 0.5 || partRect.bottom > gridRect.bottom + 0.5) {
            found.push(`${name}: ${part.tagName.toLowerCase()} spills out of its gallery`);
            break;
          }
        }
        // A fallback card takes a whole tile, not one sixth-width track.
        if (rect.width < Math.min(...tileWidths) - 1) {
          found.push(`${name}: ${rect.width.toFixed(1)}px wide, narrower than a tile`);
        }
      }
    }
    return found;
  });
  expect(problems).toEqual([]);
});

for (const theme of ["dark", "light"] as const) {
  test(`the image gallery passes WCAG 2.2 AA in the ${theme} theme`, async ({ page }) => {
    await openGallery(page, theme);
    const results = await new AxeBuilder({ page })
      .include(".transcript-list__content")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(results.violations.map((violation) => ({
      id: violation.id,
      targets: violation.nodes.map((node) => node.target.join(" ")),
    }))).toEqual([]);
  });
}
