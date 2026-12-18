import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../.local/factory-brief-screenshots");
const PILL = /^Model for the planning thread/;
// A 1x1 PNG, pasted the way a screenshot arrives from the clipboard.
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function openBrief(page: Page, theme: "dark" | "light") {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/factory-v3-1.html?theme=${theme}`);
  await page.getByTestId("factory-new-brief").click();
  const brief = page.getByTestId("factory-brief");
  await expect(brief.getByRole("button", { name: PILL })).toBeVisible();
  return brief;
}

async function pasteScreenshot(page: Page) {
  // Screenshot runs can paste a real image so the captured thumbnail reads as one.
  const pasted = process.env.FACTORY_BRIEF_PASTE
    ? (await readFile(process.env.FACTORY_BRIEF_PASTE)).toString("base64")
    : PNG_BASE64;
  await page.getByRole("textbox", { name: "What should PwrAgnt deliver?" }).evaluate((input, base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], "screenshot.png", { type: "image/png" }));
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, pasted);
}

for (const theme of ["dark", "light"] as const) {
  // Rule: the brief is the new-thread composer — project, workspace, editor,
  // pasted screenshots, model pill and send — and every one of its controls
  // is visible inside the slideover, none clipped by it or by the composer.
  test(`New brief composer holds its controls inside the slideover in the ${theme} theme`, async ({ page }) => {
    const brief = await openBrief(page, theme);
    await brief.getByRole("textbox", { name: "What should PwrAgnt deliver?" }).fill(
      "The New brief panel should take screenshots and offer the composer's model picker.",
    );
    await pasteScreenshot(page);
    await expect(brief.getByRole("group", { name: "Pasted images" }).getByRole("img")).toHaveCount(1);

    const controls = [
      brief.getByRole("button", { name: /PwrAgnt/ }).first(),
      brief.getByRole("button", { name: "Local" }),
      brief.getByRole("button", { name: "New worktree" }),
      brief.getByRole("button", { name: PILL }),
      brief.getByRole("button", { name: "Draft specification" }),
      brief.getByRole("group", { name: "Pasted images" }),
    ];
    const slideover = await brief.boundingBox();
    const composer = await brief.getByTestId("factory-brief-composer").boundingBox();
    expect(slideover && composer).toBeTruthy();
    for (const control of controls) {
      await expect(control).toBeVisible();
      const box = (await control.boundingBox())!;
      expect(box.width).toBeGreaterThan(0);
      expect(box.x).toBeGreaterThanOrEqual(composer!.x);
      expect(box.x + box.width).toBeLessThanOrEqual(composer!.x + composer!.width + 0.5);
    }
    expect(composer!.x + composer!.width).toBeLessThanOrEqual(slideover!.x + slideover!.width + 0.5);
    // The composer draws no horizontal scroller of its own.
    const overflow = await brief.getByTestId("factory-brief-composer").evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    await page.mouse.move(0, 0);
    if (process.env.FACTORY_BRIEF_SCREENSHOTS === "1") {
      await mkdir(SCREENSHOT_DIR, { recursive: true });
      await brief.screenshot({ path: resolve(SCREENSHOT_DIR, `brief-${theme}.png`) });
      await brief.getByRole("button", { name: PILL }).click();
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `brief-model-${theme}.png`) });
      await page.keyboard.press("Escape");
    }

    const results = await new AxeBuilder({ page })
      .include("[data-testid='factory-brief']")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });
}
