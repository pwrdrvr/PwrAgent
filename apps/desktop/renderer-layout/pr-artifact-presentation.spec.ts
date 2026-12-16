import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import { appearanceName, THEME_APPEARANCES } from "./theme-appearances";

async function openFixture(page: Page) {
  await page.goto("/pr-artifact-presentation.html");
  await page.waitForFunction(() => Boolean(window.prArtifactFixture));
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

test.describe("PR Artifact chips, 2-page hover card, and preview shelf", () => {
  for (const width of [650, 900, 1180, 1440] as const) {
    test(`layout invariants hold at ${width}px (no chip overflow, shelf columns, open card in viewport)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openFixture(page);

      const chips = page.locator("[data-pr-artifact-chip]");
      await expect(chips).toHaveCount(6);
      await expect(chips.first()).toHaveAttribute("data-state", "ready");

      // Zero iframes anywhere for embedded_html artifacts.
      await expect(page.locator("iframe")).toHaveCount(0);

      // Chips never overflow the transcript column.
      const chipOverflow = await page.evaluate(() => {
        const container = document.querySelector(".transcript-list__items")!.getBoundingClientRect();
        return Array.from(document.querySelectorAll("[data-pr-artifact-chip]")).map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            text: el.textContent,
            overflowRight: Math.max(0, rect.right - container.right),
            overflowLeft: Math.max(0, container.left - rect.left),
          };
        });
      });
      for (const entry of chipOverflow) {
        expect(entry.overflowRight, `chip right overflow: ${entry.text}`).toBeLessThanOrEqual(1);
        expect(entry.overflowLeft, `chip left overflow: ${entry.text}`).toBeLessThanOrEqual(1);
      }

      // Shelf column count matches §5.3: 3-up at 760px column (width >= 900), 2-up at 650px.
      const shelf = page.getByRole("group", { name: "Artifacts linked in this message" });
      await expect(shelf).toBeVisible();
      const shelfColumns = await shelf.locator(".artifact-shelf__grid").evaluate((grid) => {
        const template = getComputedStyle(grid).gridTemplateColumns;
        return template.trim().split(/\s+/).length;
      });
      if (width >= 900) {
        expect(shelfColumns).toBe(3);
      } else {
        expect(shelfColumns).toBe(2);
      }

      // Single-card shelf caps width at 420px.
      await page.evaluate(() => window.prArtifactFixture.setScenario("single-card"));
      const singleCardBox = await page.locator(".artifact-card").first().boundingBox();
      expect(singleCardBox).not.toBeNull();
      expect(singleCardBox!.width).toBeLessThanOrEqual(421);

      // Open hover card stays inside viewport on both pages and switches cleanly.
      await page.evaluate(() => window.prArtifactFixture.setScenario("evidence"));
      const htmlChip = page.locator('[data-pr-artifact-chip="item"]').nth(1);
      await htmlChip.focus();

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      const page1Box = await dialog.boundingBox();
      expect(page1Box).not.toBeNull();
      expect(page1Box!.x).toBeGreaterThanOrEqual(0);
      expect(page1Box!.y).toBeGreaterThanOrEqual(0);
      expect(page1Box!.x + page1Box!.width).toBeLessThanOrEqual(width + 1);
      expect(page1Box!.y + page1Box!.height).toBeLessThanOrEqual(901);

      // Dot tabs are at least 24×24 (WCAG 2.5.8).
      const dotSizes = await dialog.locator(".pr-artifact-card__dot").evaluateAll((dots) =>
        dots.map((dot) => {
          const rect = dot.getBoundingClientRect();
          return { width: rect.width, height: rect.height };
        }),
      );
      expect(dotSizes).toHaveLength(2);
      for (const size of dotSizes) {
        expect(size.width).toBeGreaterThanOrEqual(24);
        expect(size.height).toBeGreaterThanOrEqual(24);
      }

      // Switch to page 2 and verify card remains inside viewport.
      await dialog.getByRole("tab", { name: "Pull request #5517" }).click();
      await expect(dialog.locator(".pr-artifact-card__inner")).toHaveAttribute("data-page", "1");
      const page2Box = await dialog.boundingBox();
      expect(page2Box).not.toBeNull();
      expect(page2Box!.x).toBeGreaterThanOrEqual(0);
      expect(page2Box!.y).toBeGreaterThanOrEqual(0);
      expect(page2Box!.x + page2Box!.width).toBeLessThanOrEqual(width + 1);
      expect(page2Box!.y + page2Box!.height).toBeLessThanOrEqual(901);
    });
  }

  test("the outgoing page slides out painted, and a drag keeps the track where the pointer put it", async ({ page }) => {
    // The suite defaults to Reduce Motion, where the page change is instant.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width: 1180, height: 900 });
    await openFixture(page);

    const chip = page.locator('[data-pr-artifact-chip="item"]').first();
    await chip.focus();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    // Page 1 must still paint on the first frame of the slide to page 2; it
    // hides only once the 200ms track transition has carried it out.
    const firstFrame = await dialog.evaluate(async (card) => {
      const pages = card.querySelectorAll<HTMLElement>(".pr-artifact-card__page");
      card.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="false"]')!.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return getComputedStyle(pages[0]!).visibility;
    });
    expect(firstFrame).toBe("visible");
    await expect(dialog.locator(".pr-artifact-card__page").first()).toHaveCSS("visibility", "hidden");
    await expect(dialog.locator(".pr-artifact-card__inner")).toHaveAttribute("data-page", "1");

    // Start a rightward drag on page 2. The track must sit at the dragged
    // offset (page 2's -100% plus the pointer travel), never snap to page 1's
    // 0 for a frame when the drag claims the gesture and re-renders.
    const viewport = dialog.locator(".pr-artifact-card__viewport");
    const box = (await viewport.boundingBox())!;
    const startX = box.x + box.width / 2;
    const startY = box.y + 30;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 12, startY);
    const dragOffset = await dialog.evaluate(async (card) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const track = card.querySelector<HTMLElement>(".pr-artifact-card__track")!;
      const viewportWidth = card.querySelector<HTMLElement>(".pr-artifact-card__viewport")!.offsetWidth;
      return { x: new DOMMatrixReadOnly(getComputedStyle(track).transform).m41, viewportWidth };
    });
    expect(dragOffset.x).toBeCloseTo(-dragOffset.viewportWidth + 12, 0);
    await page.mouse.up();
    // Synthetic moves are instant, so this may count as a flick; either way the
    // card stays open (a press on its body must not close a focus-opened card)
    // and the track comes to rest on whichever page the gesture chose.
    const inner = dialog.locator(".pr-artifact-card__inner");
    await expect(inner).not.toHaveClass(/is-dragging/);
    await expect.poll(async () => inner.evaluate((el) => {
      const track = el.querySelector<HTMLElement>(".pr-artifact-card__track")!;
      const viewportWidth = el.querySelector<HTMLElement>(".pr-artifact-card__viewport")!.offsetWidth;
      const restX = -viewportWidth * Number(el.getAttribute("data-page"));
      return Math.abs(new DOMMatrixReadOnly(getComputedStyle(track).transform).m41 - restX);
    })).toBeLessThan(1);
  });

  test("Reduce Motion disables page-change transitions", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1180, height: 900 });
    await openFixture(page);

    const chip = page.locator('[data-pr-artifact-chip="item"]').first();
    await chip.focus();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    const transitions = await dialog.evaluate((el) => {
      const track = el.querySelector(".pr-artifact-card__track")!;
      const viewport = el.querySelector(".pr-artifact-card__viewport")!;
      return {
        track: getComputedStyle(track).transitionDuration,
        viewport: getComputedStyle(viewport).transitionDuration,
      };
    });
    expect(transitions.track).toBe("0s");
    expect(transitions.viewport).toBe("0s");
  });

  test("passes WCAG 2.2 AA axe-core audit on every color theme (chips, card page 1 & 2, and 3-card shelf)", async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 900 });
    await openFixture(page);

    const htmlChip = page.locator('[data-pr-artifact-chip="item"]').nth(1);
    await expect(htmlChip).toHaveAttribute("data-state", "ready");

    for (const appearance of THEME_APPEARANCES) {
      await page.evaluate(async ({ theme, colorTheme }) => {
        window.prArtifactFixture.setAppearance(theme, colorTheme);
        // Let theme-switch background/border color transitions settle before axe reads contrast.
        for (const animation of document.getAnimations()) {
          animation.finish();
        }
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, appearance);

      // Page 1 open
      await htmlChip.focus();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.locator(".pr-artifact-card__inner")).toHaveAttribute("data-page", "0");

      const page1Audit = await runAxeAudit(page);
      expect(
        page1Audit.violations,
        `axe violations on page 1 (${appearanceName(appearance)})`,
      ).toEqual([]);

      // Page 2 open
      await dialog.getByRole("tab", { name: "Pull request #5517" }).click();
      await expect(dialog.locator(".pr-artifact-card__inner")).toHaveAttribute("data-page", "1");

      const page2Audit = await runAxeAudit(page);
      expect(
        page2Audit.violations,
        `axe violations on page 2 (${appearanceName(appearance)})`,
      ).toEqual([]);

      // Close before next theme iteration
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await htmlChip.blur();
    }
  });
});
