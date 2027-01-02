import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/*
 * The Factory window at 650px: every decision surface keeps its words
 * readable and its one primary action in reach (PWR-549, P1-08 … P2-10).
 *
 * Oracle, per surface, measured in Chromium:
 * - no two painted text runs draw over each other;
 * - no text is cut off without an ellipsis;
 * - nothing scrolls sideways;
 * - the primary action sits inside the viewport and is the topmost element
 *   where the operator clicks it, at the top of the details and again after
 *   scrolling them to the end.
 * Then axe finds no WCAG A/AA violation in the Factory window.
 */

const WIDTH = 650;
const HEIGHT = 800;
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function open(page: Page, query: string) {
  await page.setViewportSize({ width: WIDTH, height: HEIGHT });
  await page.goto(`/factory-v3-1.html?theme=light${query}`);
  await page.evaluate(() => window.factoryInvariants!.waitSettled());
}

async function settle(page: Page) {
  await page.evaluate(() => window.factoryInvariants!.waitSettled());
}

/** At 650px the Queue and the detail share one column; go back to the list first. */
async function selectRailRow(page: Page, title: string | RegExp) {
  const back = page.getByTestId("factory-narrow-back");
  if (await back.isVisible()) await back.click();
  await page.locator(".factory-rail-row", { hasText: title }).first().click();
  await settle(page);
}

async function expectSheet(page: Page, options: {
  surface: string;
  root: string;
  primary: string;
  scroller?: string;
  ignoreTextSelector?: string;
}) {
  const result = await page.evaluate((opts) => window.factoryInvariants!.checkDecisionSheet(opts), options);
  expect(result.violations, `${options.surface}: ${JSON.stringify(result.violations, null, 2)}`).toEqual([]);
  expect(result.stats.textRuns, `${options.surface} painted no text`).toBeGreaterThan(3);
  return result;
}

async function expectNoAxeViolations(page: Page, surface: string) {
  const results = await new AxeBuilder({ page })
    .include("[data-testid='factory-window']")
    .withTags(WCAG_TAGS)
    .analyze();
  const violations = results.violations.map((violation) => ({
    id: violation.id,
    help: violation.help,
    targets: violation.nodes.slice(0, 4).map((node) => node.target.join(" ")),
  }));
  expect(violations, `${surface}: ${JSON.stringify(violations, null, 2)}`).toEqual([]);
}

test.describe("Factory decision surfaces at 650px", () => {
  test("the PR decision drawer fills the window and keeps its action pinned", async ({ page }) => {
    await open(page, "");
    // The narrow Factory opens on the Queue; choosing a PR opens its decision.
    await expect(page.getByTestId("factory-queue-rail")).toBeVisible();
    await page.locator(".factory-rail-row:has(.factory-rail-row__num) .factory-rail-row__select").first().click();
    await settle(page);
    const drawer = page.getByTestId("factory-decision-drawer");
    await expect(drawer).toBeVisible();
    await expect(page.getByTestId("factory-queue-rail")).toBeHidden();
    // Master/detail: the detail takes the whole width, not a band under the Queue.
    const box = await drawer.boundingBox();
    expect(box!.width).toBeGreaterThan(WIDTH - 24);
    await expectSheet(page, {
      surface: "pr-decision-drawer",
      root: "[data-testid='factory-decision-drawer']",
      primary: "[data-testid='factory-decision-drawer'] .button--primary",
      scroller: "[data-testid='factory-decision-drawer'] .factory-drawer-v3__scroll",
    });
    await expectNoAxeViolations(page, "pr-decision-drawer");
  });

  test("an active turn keeps PR Late recovery readable and actionable", async ({ page }) => {
    await open(page, "&local=1&late-failure&pr-late");
    await selectRailRow(page, "Stream checksum validation");
    const drawer = page.getByTestId("factory-local-drawer");
    const recovery = drawer.getByRole("button", { name: /Choose models/ });
    await expect(drawer).toContainText("Implementing session is pinned to its provider.");
    await recovery.scrollIntoViewIfNeeded();
    await expect(recovery).toBeInViewport();
    await expectSheet(page, {
      surface: "PR Late recovery",
      root: "[data-testid='factory-local-drawer']",
      primary: "[data-testid='factory-local-drawer'] .button--primary",
      scroller: "[data-testid='factory-local-drawer'] .factory-drawer-v3__scroll",
    });
    await recovery.click();
    await expect(page.getByRole("dialog", { name: "PR Late setup" })).toBeVisible();
  });

  for (const width of [650, 1440]) {
    test(`PR Late blocking section, handback preview dialog, and receipt pass layout and axe at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: HEIGHT });
      await page.goto("/factory-v3-1.html?theme=light&local=1&late-failure&pr-late");
      await settle(page);
      await selectRailRow(page, "Stream checksum validation");
      const drawer = page.getByTestId("factory-local-drawer");
      await expect(drawer.getByTestId("factory-blocking-section")).toBeVisible();
      await expectNoAxeViolations(page, `pr-late-blocking-${width}`);

      // Open handback preview dialog: full 40-char SHA & long reason wrap with zero overlap and zero axe violations.
      const openBtn = drawer.getByTestId("factory-handback-open");
      await openBtn.scrollIntoViewIfNeeded();
      await openBtn.click();
      const dialog = page.getByTestId("factory-handback-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.locator(".factory-handback-dialog__sha")).toBeVisible();
      const dialogOverflow = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      expect(dialogOverflow).toBe(false);
      await expectNoAxeViolations(page, `pr-late-handback-dialog-${width}`);

      // Confirm handback and verify receipt card layout + axe.
      await dialog.getByTestId("factory-handback-confirm").click();
      await expect(dialog).toBeHidden();
      const receipt = drawer.getByTestId("factory-handback-receipt");
      await expect(receipt).toBeVisible();
      await expect(receipt).toContainText("hb-fixture-0001");
      if (width <= 760) {
        await expectSheet(page, {
          surface: `pr-late-handback-receipt-${width}`,
          root: "[data-testid='factory-local-drawer']",
          primary: "[data-testid='factory-local-drawer'] .button--primary",
          scroller: "[data-testid='factory-local-drawer'] .factory-drawer-v3__scroll",
        });
      } else {
        const overflow = await drawer.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        expect(overflow).toBe(false);
        const primary = drawer.locator(".button--primary").first();
        await primary.scrollIntoViewIfNeeded();
        await expect(primary).toBeInViewport();
      }
      await expectNoAxeViolations(page, `pr-late-handback-receipt-${width}`);
    });
  }

  test("the Local drawer is a full-width sheet with a pinned action bar", async ({ page }) => {
    await open(page, "&local=1");
    await selectRailRow(page, "Stream checksum validation");
    const drawer = page.getByTestId("factory-local-drawer");
    await expect(drawer).toBeVisible();
    expect((await drawer.boundingBox())!.width).toBeGreaterThan(WIDTH - 24);
    await expectSheet(page, {
      surface: "local-drawer",
      root: "[data-testid='factory-local-drawer']",
      primary: "[data-testid='factory-local-drawer'] .button--primary",
      scroller: "[data-testid='factory-local-drawer'] .factory-drawer-v3__scroll",
    });
    // Back returns to the Queue, and the Queue can step to the next item.
    await page.getByTestId("factory-narrow-back").click();
    await expect(page.locator(".factory-rail-row").first()).toBeVisible();
    await expect(drawer).toBeHidden();
    await expectNoAxeViolations(page, "local-drawer");
  });

  test("every UX action keeps its copy readable and its decision pinned", async ({ page }) => {
    for (const state of ["restart", "design", "review", "stalled", "blocked"]) {
      for (const width of [WIDTH, 440]) {
        await open(page, `&local=1&ux=${state}`);
        await page.setViewportSize({ width, height: HEIGHT });
        // Axe must measure the settled hover color, not a frame of the button's fade.
        await page.addStyleTag({ content: "* { transition: none !important; }" });
        await selectRailRow(page, "Stream checksum validation");
        const surface = `ux-${state}-${width}`;
        const sheet = {
          root: "[data-testid='factory-local-drawer']",
          scroller: "[data-testid='factory-local-drawer'] .factory-drawer-v3__scroll",
        };
        const bar = page.getByTestId("factory-action-bar");
        await expectSheet(page, { ...sheet, surface, primary: "[data-testid='factory-local-drawer'] .button--primary" });
        await expect(page.getByTestId("factory-local-drawer").locator(".button--primary")).toHaveCount(1);
        // The UX decision comes before the thread's own actions, for the eye and for Tab.
        await expect(bar.locator("> *").first()).toHaveAttribute("data-testid", "factory-ux-actions");
        if (state === "blocked") await expect(bar.getByRole("button").first()).toBeDisabled();
        if (state !== "stalled" && state !== "blocked") {
          await bar.getByRole("button").first().click();
          await settle(page);
          const confirmation = page.getByTestId("factory-ux-confirm");
          await expect(confirmation).toBeFocused();
          await expect(confirmation).toBeInViewport({ ratio: 1 });
          await expect(bar.locator("> *").first()).toHaveAttribute("data-testid", "factory-ux-actions");
          if (state === "restart") {
            await expect(page.getByTestId("factory-ux-confirm-restart")).toBeDisabled();
            await page.getByRole("checkbox").click();
          }
          await expectSheet(page, { ...sheet, surface: `${surface}-confirm`, primary: "[data-testid='factory-ux-actions'] button" });
          await expect(page.locator("[data-testid='factory-ux-actions'] button").first()).toBeEnabled();
        }
        if (width === WIDTH) await expectNoAxeViolations(page, surface);
      }
    }
  });

  test("a double-click or a held Enter never approves a paid UX turn", async ({ page }) => {
    await open(page, "&local=1&ux=design");
    await selectRailRow(page, "Stream checksum validation");
    const request = page.getByTestId("factory-ux-prepare-design");
    const confirmation = page.getByTestId("factory-ux-confirm");
    await request.dblclick();
    await settle(page);
    await expect(confirmation).toBeVisible();
    await page.getByTestId("factory-ux-decline").click();
    await expect(request).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await settle(page);
    await expect(confirmation).toBeVisible();
    // One deliberate click still approves.
    await page.getByTestId("factory-ux-confirm-design").click({ delay: 20 });
    await expect(confirmation).toBeHidden();
  });

  test("stall recovery is one column with its recovery action in reach", async ({ page }) => {
    await open(page, "&local=1&stall=1");
    const back = page.getByTestId("factory-narrow-back");
    if (await back.isVisible()) await back.click();
    await page.getByTestId("factory-problem-row").first().click();
    await settle(page);
    await expect(page.getByTestId("factory-problem-detail")).toBeVisible();
    await expectSheet(page, {
      surface: "stall-recovery",
      root: "section.factory-drawer[aria-label='Problem details']",
      primary: "section.factory-drawer[aria-label='Problem details'] .button--primary",
      scroller: "section.factory-drawer[aria-label='Problem details'] .factory-drawer-v3__scroll",
    });
    await expectNoAxeViolations(page, "stall-recovery");
  });

  test("an action receipt keeps one primary follow-up in reach", async ({ page }) => {
    await open(page, "&local=1&receipt=failed");
    const back = page.getByTestId("factory-narrow-back");
    if (await back.isVisible()) await back.click();
    await page.getByTestId("factory-receipt-card").first().click();
    await settle(page);
    const pane = page.getByTestId("factory-receipt-pane");
    await expect(pane).toBeVisible();
    await expect(page.locator("section.factory-drawer[aria-label='Action progress'] .button--primary")).toHaveCount(1);
    await expectSheet(page, {
      surface: "action-receipt",
      root: "section.factory-drawer[aria-label='Action progress']",
      primary: "section.factory-drawer[aria-label='Action progress'] .button--primary",
      scroller: "section.factory-drawer[aria-label='Action progress'] .factory-drawer-v3__scroll",
    });
    await expectNoAxeViolations(page, "action-receipt");
  });

  // Rule: at 650px the Queue and the detail take turns, and the hidden side
  // is display:none. Opening a detail from the Queue moves focus into it, and
  // Back returns focus to the Queue row that opened it, never to <body>.
  test("the narrow Queue hands focus to the detail it opens and takes it back on Back", async ({ page }) => {
    await open(page, "&local=1&stall=1");
    const back = page.getByTestId("factory-narrow-back");
    if (await back.isVisible()) await back.click();
    const row = page.getByTestId("factory-problem-row").first();
    await row.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(page.getByTestId("factory-problem-detail")).toBeVisible();
    await expect(page.getByTestId("factory-queue-rail")).toBeHidden();
    await expect(page.locator("section.factory-drawer[aria-label='Problem details']")).toBeFocused();
    await back.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(page.getByTestId("factory-queue-rail")).toBeVisible();
    await expect(row).toBeFocused();
  });

  // Rule: Back focuses the selected Queue row. Counterexample found by a
  // model-based search: open the first row, step to the next item, then go
  // Back. Focus returned to the first row while the second was selected.
  test("Back after stepping in the narrow detail focuses the row stepped to", async ({ page }) => {
    await open(page, "&local=1");
    const back = page.getByTestId("factory-narrow-back");
    if (await back.isVisible()) await back.click();
    const rows = page.locator("[data-testid='factory-queue-row']");
    await rows.first().locator(".factory-rail-row__select").focus();
    await page.keyboard.press("Enter");
    await settle(page);
    const next = page.getByRole("button", { name: "Next in Queue" });
    await next.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await back.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    const selected = page.locator("[data-testid='factory-queue-row'][data-selected='true']");
    await expect(selected).toHaveAttribute("data-item-id", (await rows.nth(1).getAttribute("data-item-id"))!);
    await expect(selected.locator(".factory-rail-row__select")).toBeFocused();
  });

  test("batch preparation is a bounded list with a count and a pinned confirm", async ({ page }) => {
    await open(page, "&local=1&spec=1");
    await page.locator("[data-testid='factory-views'] [role='tab']", { hasText: "Board" }).click();
    await settle(page);
    await page.getByTestId("factory-board-batch").click();
    await settle(page);
    const sheet = page.getByTestId("factory-prepare-sheet");
    await expect(sheet).toBeVisible();
    await expectSheet(page, {
      surface: "batch-preparation",
      root: "[data-testid='factory-prepare-sheet']",
      primary: "[data-testid='factory-prepare-sheet'] .button--primary",
      scroller: "[data-testid='factory-prepare-sheet'] .factory-prepare-sheet__body",
    });
    // The pinned confirm says how much it will do before the operator commits.
    await expect(sheet.getByTestId("factory-prepare-confirm")).toContainText(/\d+ (action|step)/);
    await expectNoAxeViolations(page, "batch-preparation");
  });

  test("brief completion offers one primary action and a real Board link", async ({ page }) => {
    await open(page, "");
    await page.getByTestId("factory-new-brief").click();
    const brief = page.getByTestId("factory-brief");
    await brief.getByRole("textbox", { name: /What should .* deliver\?/ }).fill(
      "Validate snapshot upload checksums while streaming, with a resumable retry.",
    );
    await brief.getByRole("button", { name: "Draft specification" }).click();
    await expect(brief.getByRole("status").filter({ hasText: "Brief delivered" })).toBeVisible();
    await settle(page);
    await expect(brief.locator(".button--primary")).toHaveCount(1);
    await expect(brief.locator(".button--primary")).toHaveText("Open planning thread");
    await expect(brief.getByRole("button", { name: "View on Board" })).toBeVisible();
    await expectSheet(page, {
      surface: "brief-completion",
      root: "[data-testid='factory-brief']",
      primary: "[data-testid='factory-brief'] .button--primary",
    });
    await expectNoAxeViolations(page, "brief-completion");
  });

  test("director voice docks above the action bar and offers Retry while connecting", async ({ page }) => {
    await page.clock.install();
    await open(page, "&local=1&voice=connecting");
    await selectRailRow(page, "Stream checksum validation");
    await page.getByRole("button", { name: /Director voice/ }).first().click();
    const panel = page.getByRole("region", { name: "Director voice" });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await page.clock.fastForward(8_500);
    await expect(panel.getByRole("button", { name: "Retry" })).toBeVisible();
    await settle(page);
    const geometry = await page.evaluate(() => {
      const voice = document.querySelector("section[aria-label='Director voice']")!.getBoundingClientRect();
      const bar = document.querySelector("[data-testid='factory-local-drawer'] [data-testid='factory-action-bar']")?.getBoundingClientRect();
      return { voiceBottom: voice.bottom, voiceLeft: voice.left, voiceRight: voice.right, barTop: bar?.top ?? null };
    });
    expect(geometry.barTop, "action bar is mounted").not.toBeNull();
    expect(geometry.voiceBottom).toBeLessThanOrEqual(geometry.barTop! + 0.5);
    expect(geometry.voiceLeft).toBeGreaterThanOrEqual(0);
    expect(geometry.voiceRight).toBeLessThanOrEqual(WIDTH);
    await expectSheet(page, {
      surface: "local-drawer-with-voice",
      root: "[data-testid='factory-local-drawer']",
      primary: "[data-testid='factory-local-drawer'] .button--primary",
    });
    await expectSheet(page, {
      surface: "docked-voice",
      root: "section[aria-label='Director voice']",
      primary: "section[aria-label='Director voice'] button[aria-label='End director voice']",
    });
    await expectNoAxeViolations(page, "docked-voice");
  });

  // Kill power for the text-overlap oracle: two transparent sibling labels
  // drawn over each other must fail it, though the upper one is the topmost
  // element at both centres. An opaque cover between them hides the lower
  // label, so that pair is not a collision.
  test("the text-overlap oracle catches sibling labels painted over each other", async ({ page }) => {
    await open(page, "");
    await page.locator(".factory-rail-row:has(.factory-rail-row__num) .factory-rail-row__select").first().click();
    await settle(page);
    await expect(page.getByTestId("factory-decision-drawer")).toBeVisible();
    const probe = async (covered: boolean) => {
      await page.evaluate((withCover) => {
        document.getElementById("overlap-probe")?.remove();
        const wrapper = document.createElement("div");
        wrapper.id = "overlap-probe";
        wrapper.style.cssText = "position: fixed; top: 240px; left: 40px; z-index: 9999;";
        const label = (text: string) => {
          const span = document.createElement("span");
          span.textContent = text;
          span.style.cssText = "position: absolute; top: 0; left: 0; white-space: nowrap;";
          return span;
        };
        wrapper.append(label("Overlap probe lower"));
        if (withCover) {
          const cover = document.createElement("div");
          cover.style.cssText = "position: absolute; top: -4px; left: -4px; width: 320px; height: 32px; background: rgb(255, 255, 255);";
          wrapper.append(cover);
        }
        wrapper.append(label("Overlap probe upper"));
        document.querySelector("[data-testid='factory-decision-drawer']")!.append(wrapper);
      }, covered);
      const result = await page.evaluate(() => window.factoryInvariants!.checkDecisionSheet({
        surface: "overlap-probe",
        root: "[data-testid='factory-decision-drawer']",
        primary: "[data-testid='factory-decision-drawer'] .button--primary",
      }));
      return result.violations.filter((violation) => violation.invariant === "text-overlap"
        && violation.target.includes("Overlap probe lower")
        && violation.target.includes("Overlap probe upper"));
    };
    expect(await probe(false), "overlapping sibling labels").toHaveLength(1);
    expect(await probe(true), "a label hidden under an opaque cover").toEqual([]);
  });
});
