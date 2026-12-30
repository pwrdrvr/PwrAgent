import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

test.use({ timezoneId: "America/New_York", locale: "en-US" });

async function open(page: Page, theme: "dark" | "light", width: number, height = 900) {
  await page.clock.setFixedTime(new Date("2026-12-29T23:20:00-05:00"));
  await page.setViewportSize({ width, height });
  await page.goto(`/usage-attribution.html?theme=${theme}`);
  await page.getByRole("group", { name: "Period" }).getByRole("button", { name: "Since reset" }).click();
  await expect(page.getByRole("region", { name: "Cost attribution" })).toBeVisible();
}

test("the attribution strip and used-time chart fit from narrow to wide", async ({ page }) => {
  await open(page, "dark", 1440);
  await page.getByRole("group", { name: "Place cost" }).getByRole("button", { name: "When used" }).click();
  await expect(page.locator(".usage-timeline__hatch").first()).toBeVisible();
  // Only the turn cut by the reset without usage times is a guess over the period.
  await expect(page.locator(".usage-timeline__legend")).toContainText("Import the archive · $4.25 est.");
  await expect(page.locator(".usage-timeline__legend").getByText(/est\./)).toHaveCount(1);
  for (const width of [1440, 1100, 820, 650]) {
    await page.setViewportSize({ width, height: 900 });
    const problems = await page.evaluate(() => {
      const found: string[] = [];
      const strip = document.querySelector(".usage-attribution__items")!;
      const bounds = strip.getBoundingClientRect();
      const items = [...strip.children].map((item) => item.getBoundingClientRect());
      if (items.length < 4) found.push("items missing");
      items.forEach((item, index) => {
        if (item.left < bounds.left - 0.5 || item.right > bounds.right + 0.5 || item.bottom > bounds.bottom + 0.5) found.push(`item ${index} leaves the strip`);
        items.slice(index + 1).forEach((other) => {
          if (item.left < other.right - 0.5 && other.left < item.right - 0.5 && item.top < other.bottom - 0.5 && other.top < item.bottom - 0.5) found.push(`item ${index} overlaps`);
        });
      });
      for (const text of strip.querySelectorAll<HTMLElement>("dt, dd")) if (text.scrollWidth > text.clientWidth + 1) found.push(`clipped: ${text.textContent}`);
      for (const hatch of document.querySelectorAll(".usage-timeline__hatch")) {
        const inner = hatch.getBoundingClientRect();
        const stack = hatch.parentElement!.getBoundingClientRect();
        if (inner.top < stack.top - 0.5 || inner.bottom > stack.bottom + 0.5) found.push("hatch leaves its bar");
      }
      const keys = [...document.querySelectorAll(".usage-timeline__key")].map((key) => key.getBoundingClientRect());
      // Keys that share a line sit level, whatever mark each one draws.
      for (const key of keys) for (const other of keys) {
        if (key.top < other.bottom && other.top < key.bottom && Math.abs((key.top + key.bottom) - (other.top + other.bottom)) > 1) found.push("legend keys sit unevenly");
      }
      return found;
    });
    expect(problems, `at ${width}px`).toEqual([]);
  }
});

test("the chart marks the reset its longest turn crossed, though only the window's start shows it", async ({ page }) => {
  await open(page, "dark", 1280);
  await page.getByRole("group", { name: "Period" }).getByRole("button", { name: "Today" }).click();
  await expect(page.locator(".usage-timeline__reset")).toHaveCount(1);
  await expect(page.locator(".usage-timeline__reset")).toHaveAttribute("title", /^Weekly limit window began 12\/29\/2026, 8:40:00/);
});

for (const theme of ["dark", "light"] as const) {
  test(`the attribution strip, placement switch and reset split pass axe in ${theme}`, async ({ page }) => {
    await open(page, theme, 1280);
    await page.getByRole("region", { name: "Cost attribution" }).getByRole("button", { name: "List the turns outside the total" }).click();
    await page.getByRole("button", { name: /Survey the orchard/ }).first().click();
    await expect(page.locator(".usage-inspector__resets")).toHaveText("Weekly limit reset during this turn: $205.69 before 08:40 PM, $49.73 after 08:40 PM");
    expect((await runAxeAudit(page, ".usage-attribution")).violations).toEqual([]);
    expect((await runAxeAudit(page, ".usage-timeline")).violations).toEqual([]);
    expect((await runAxeAudit(page, ".usage-inspector")).violations).toEqual([]);
  });
}
