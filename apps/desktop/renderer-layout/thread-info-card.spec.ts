import { expect, test } from "@playwright/test";
import type { ThreadInfoCardScenario } from "./thread-info-card-fixture";

/**
 * The sidebar's thread card replaced the branch chip's tooltip, so what it
 * says about the branch must be readable in the card itself. At the shipped
 * card width, the base-drift sentence is never cut by an ellipsis and stays
 * inside the card, and every row's counts fit beside their values.
 */
const scenarios: ThreadInfoCardScenario[] = ["committed", "uncommitted", "fork", "longest"];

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
    for (const row of rows) {
      expect({ text: row.text, metaInside: row.metaInside }).toEqual({ text: row.text, metaInside: true });
    }
  });
}
