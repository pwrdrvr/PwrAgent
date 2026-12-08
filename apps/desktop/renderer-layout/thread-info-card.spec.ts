import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { ThreadInfoCardScenario } from "./thread-info-card-fixture";

/**
 * The sidebar's thread card replaced the branch chip's tooltip, so what it
 * says about the branch must be readable in the card itself. At the shipped
 * card width, the base-drift sentence is never cut by an ellipsis and stays
 * inside the card, a to-do title takes at most two lines, and every row's
 * counts fit beside their values.
 */
const scenarios: ThreadInfoCardScenario[] = ["committed", "uncommitted", "unpushed", "todos", "fork", "longest"];

for (const scenario of scenarios) {
  test(`thread card shows its Git state whole: ${scenario}`, async ({ page }) => {
    await page.goto(`/thread-info-card.html?scenario=${scenario}`);
    const card = page.getByTestId("card");
    await expect(card).toBeVisible();

    const rows = await card.locator(".thread-info-card__fact").evaluateAll((facts) => {
      const box = facts[0]!.closest("[data-testid=card]")!.getBoundingClientRect();
      return facts.map((fact) => {
        const value = fact.querySelector<HTMLElement>(".thread-info-card__fact-value")!;
        const meta = fact.querySelector<HTMLElement>(".thread-info-card__fact-meta");
        const valueBox = value.getBoundingClientRect();
        const metaBox = meta?.getBoundingClientRect();
        return {
          text: value.textContent ?? "",
          drift: value.classList.contains("thread-info-card__fact-value--wrap"),
          clamped: value.classList.contains("thread-info-card__fact-value--clamp"),
          height: valueBox.height,
          clipped: value.scrollWidth > value.clientWidth + 0.5,
          valueInside: valueBox.width > 0 && valueBox.right <= box.right + 0.5 && valueBox.bottom <= box.bottom + 0.5,
          metaInside: !metaBox || (metaBox.left >= valueBox.right - 0.5 && metaBox.right <= box.right + 0.5),
        };
      });
    });
    expect(await card.evaluate((element) => element.getBoundingClientRect().width)).toBe(312);

    const drift = rows.filter((row) => row.drift);
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ clipped: false, valueInside: true });
    // A to-do title is prose: at most two lines, inside the card. One line
    // is the height of a value that never wraps.
    const line = Math.min(...rows.filter((row) => !row.drift && !row.clamped).map((row) => row.height));
    expect(line).toBeGreaterThan(0);
    for (const row of rows.filter((candidate) => candidate.clamped)) {
      expect({ text: row.text, lines: Math.round(row.height / line), valueInside: row.valueInside })
        .toEqual({ text: row.text, lines: Math.min(Math.round(row.height / line), 2), valueInside: true });
    }
    for (const row of rows) {
      expect({ text: row.text, metaInside: row.metaInside }).toEqual({ text: row.text, metaInside: true });
    }
    // Unread to-dos read differently from the other rows' muted counts.
    const colors = await card.locator(".thread-info-card__fact-meta").evaluateAll((metas) => metas.map((meta) => ({
      unread: meta.classList.contains("thread-info-card__fact-meta--unread"),
      color: getComputedStyle(meta).color,
    })));
    const muted = colors.find((meta) => !meta.unread)!.color;
    for (const meta of colors.filter((candidate) => candidate.unread)) {
      expect(meta.color).not.toBe(muted);
    }
  });
}

// The to-dos row's unread count is accent text on the card's surface.
for (const theme of ["dark", "light"]) {
  test(`thread card passes axe with unread to-dos and every Git row: ${theme}`, async ({ page }) => {
    await page.goto(`/thread-info-card.html?theme=${theme}&scenario=longest`);
    await expect(page.getByTestId("card")).toBeVisible();
    const results = await new AxeBuilder({ page })
      .include("[data-testid=card]")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });
}
