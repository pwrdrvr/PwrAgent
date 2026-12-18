import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The stack popover's layers wear their PR chips, as the `+N PRs` list's
 * rows do, and resting on a layer opens its PR's card beside the popover.
 * The popover drew bare titles: its chips are measured against the title,
 * the This PR badge and the row in real layout, and the card's pointer path
 * runs in Chromium, where React counts the card, a portal rendered inside
 * the popover, as part of it.
 *
 * Set `PWRAGENT_LAYOUT_SCREENSHOTS=1` to keep screenshots in the test output.
 */

type RowBox = {
  position: string | null;
  row: DOMRect;
  title: DOMRect;
  chip?: DOMRect;
  chipLabel?: DOMRect;
  badge?: DOMRect;
  chipLabelClipped: boolean;
  chipHidden: boolean;
};

async function measureRows(surface: Locator) {
  return surface.evaluate(async (element) => {
    // Geist can replace the fallback font between opening the two popovers.
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const box = (node: Element | null | undefined) => node?.getBoundingClientRect().toJSON() as DOMRect | undefined;
    const rows = [...element.querySelectorAll(".stack-display__list > .stack-display__layer")].map((row) => {
      const chip = row.querySelector<HTMLElement>(".pr-chip");
      const label = chip?.querySelector<HTMLElement>(".pr-chip__label");
      const style = chip && getComputedStyle(chip);
      return {
        position: row.getAttribute("data-position"),
        row: box(row)!,
        title: box(row.querySelector(".stack-display__title, .pr-rollup-popover__title"))!,
        chip: box(chip),
        chipLabel: box(label),
        badge: box(row.querySelector(".stack-display__current")),
        chipLabelClipped: Boolean(label && label.scrollWidth > label.clientWidth + 0.5),
        chipHidden: !style || style.visibility !== "visible" || Number(style.opacity) < 1,
      };
    });
    return { surface: box(element)!, rows };
  });
}

function chipViolations(name: string, measured: { surface: DOMRect; rows: RowBox[] }) {
  const problems: string[] = [];
  const inside = (inner: DOMRect, outer: DOMRect) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5
    && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
  for (const { position, row, title, chip, badge, chipLabelClipped, chipHidden } of measured.rows) {
    const at = `${name} layer ${position}`;
    if (!chip || chip.width === 0 || chip.height === 0 || chipHidden) {
      problems.push(`${at}: no visible PR chip`);
      continue;
    }
    if (!inside(chip, row)) problems.push(`${at}: chip leaves its row`);
    if (!inside(chip, measured.surface)) problems.push(`${at}: chip leaves the popover`);
    if (chipLabelClipped) problems.push(`${at}: chip number is clipped`);
    const firstRight = badge ?? chip;
    if (title.right > firstRight.left + 0.5) problems.push(`${at}: title runs under the chip`);
    if (badge && badge.right > chip.left + 0.5) problems.push(`${at}: This PR runs under the chip`);
    const titleMiddle = (title.top + title.bottom) / 2;
    if (Math.abs((chip.top + chip.bottom) / 2 - titleMiddle) > 1.5) problems.push(`${at}: chip is off the title line`);
  }
  return problems;
}

async function shoot(page: Page, name: string) {
  if (!process.env.PWRAGENT_LAYOUT_SCREENSHOTS) return;
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), clip: { x: 0, y: 0, width: 1000, height: 520 } });
}

const overlap = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

for (const titles of ["short", "long"]) {
  test(`draws each stack layer's PR chip beside its title (${titles} titles)`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`/stack-popover.html?titles=${titles}`);

    await page.getByRole("button", { name: /^Stack position/ }).click();
    const popover = page.getByRole("dialog", { name: /^Stack for/ });
    await expect(popover).toBeVisible();
    const stackRows = await measureRows(popover);
    expect(stackRows.rows.map(({ position }) => position)).toEqual(["4", "3", "2", "1"]);
    expect(chipViolations("stack popover", stackRows)).toEqual([]);
    await shoot(page, `stack-popover-${titles}`);
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();

    await page.getByRole("button", { name: /^\+\d+ PRs/ }).click();
    const list = page.getByRole("group", { name: /^Pull requests for/ });
    await expect(list).toBeVisible();
    const listRows = await measureRows(list);
    // The list holds only the thread's PRs; the merged base is not attached.
    expect(listRows.rows.map(({ position }) => position)).toEqual(["4", "3", "2"]);
    expect(chipViolations("PR list", listRows)).toEqual([]);
    // One chip, wherever it is drawn. Only the list's carries a ✕.
    for (const { position, chip, chipLabel } of listRows.rows) {
      const twin = stackRows.rows.find((row) => row.position === position)!;
      expect({ position, label: twin.chipLabel!.width, height: twin.chip!.height })
        .toEqual({ position, label: chipLabel!.width, height: chip!.height });
    }
    await shoot(page, `pr-list-${titles}`);
    expect(pageErrors).toEqual([]);
  });
}

test("keeps the stack popover while the pointer crosses into a layer's card and back", async ({ page }) => {
  await page.goto("/stack-popover.html?titles=long");
  const tag = page.getByRole("button", { name: /^Stack position/ });
  const tagBox = (await tag.boundingBox())!;
  // Opened by hover, the popover closes once the pointer leaves it.
  await page.mouse.move(tagBox.x + tagBox.width / 2, tagBox.y + tagBox.height / 2);
  const popover = page.getByRole("dialog", { name: /^Stack for/ });
  await expect(popover).toBeVisible();

  const row = async (position: number) => (await popover.locator(`[data-position="${position}"]`).boundingBox())!;
  const top = await row(4);
  await page.mouse.move(top.x + 40, tagBox.y + tagBox.height / 2, { steps: 4 });
  await page.mouse.move(top.x + 40, top.y + top.height / 2, { steps: 8 });
  const card = page.locator(".pr-status-card[role=tooltip]");
  await expect(card).toContainText("example/greenhouse#4375");
  const cardBox = (await card.boundingBox())!;
  const popoverBox = (await popover.boundingBox())!;
  expect(overlap(cardBox as DOMRect, popoverBox as DOMRect)).toBe(false);
  // Placed over the popover when there is no room beside it, the card still shows.
  const layer = (locator: typeof card) => locator.evaluate((element) => Number(getComputedStyle(element).zIndex));
  expect(await layer(card)).toBeGreaterThan(await layer(popover));
  await shoot(page, "stack-popover-card");

  // Into the card, past both hover graces.
  await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + 12, { steps: 12 });
  await page.waitForTimeout(700);
  await expect(popover).toBeVisible();
  await expect(card).toContainText("example/greenhouse#4375");

  // Back onto another layer: the popover stays, and that layer takes the card.
  const lower = await row(3);
  await page.mouse.move(lower.x + 40, lower.y + lower.height / 2, { steps: 12 });
  await page.waitForTimeout(700);
  await expect(popover).toBeVisible();
  await expect(card).toContainText("example/greenhouse#4372");

  // Away from both: each closes.
  await page.mouse.move(1500, 1500, { steps: 6 });
  await expect(popover).toBeHidden();
  await expect(card).toBeHidden();
});
