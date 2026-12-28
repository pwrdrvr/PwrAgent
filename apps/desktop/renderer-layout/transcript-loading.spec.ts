import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// The transcript cold-open state (transcript-loading-fixture.tsx) under a
// fake clock: drawn in the transcript's gutters, steady when the stall copy
// and Retry arrive, and accessible in both themes.

type Theme = "dark" | "light";

async function open(page: Page, theme: Theme = "dark") {
  await page.clock.install();
  await page.setViewportSize({ width: 800, height: 520 });
  await page.goto(`/transcript-loading.html?theme=${theme}`);
  await page.getByTestId("pane").waitFor();
}

// React schedules each next wake after it renders, so step the clock in
// short hops with a frame between them rather than one long jump.
async function advance(page: Page, ms: number) {
  for (let left = ms; left > 0; left -= 100) {
    await page.clock.runFor(Math.min(100, left));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
  }
}

test("draws the cold open in the transcript gutters and holds still when it stalls", async ({ page }) => {
  await open(page);
  await advance(page, 4_200);
  const pane = await page.getByTestId("pane").boundingBox();
  const status = page.getByRole("status");
  await expect(status).toHaveText(/Loading from Studio Mac/);
  const statusBox = (await status.boundingBox())!;
  // The old state sat flush against the pane edge.
  expect(statusBox.x - pane!.x).toBeGreaterThanOrEqual(16);
  expect(pane!.y + pane!.height - (statusBox.y + statusBox.height)).toBeGreaterThanOrEqual(8);
  const ghosts = page.locator(".transcript-loading__ghosts");
  const ghostsTop = await ghosts.evaluate((node) => node.getBoundingClientRect().top);

  await advance(page, 9_000);
  await expect(status).toHaveText(/Studio Mac hasn’t answered/);
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  // Retry is taller than the status text; the row reserves its height.
  expect(await ghosts.evaluate((node) => node.getBoundingClientRect().top)).toBe(ghostsTop);
});

for (const theme of ["dark", "light"] as const) {
  test(`the stalled cold open passes WCAG 2.2 AA in the ${theme} theme`, async ({ page }) => {
    await open(page, theme);
    await advance(page, 13_000);
    const { violations } = await runAxeAudit(page, "[data-testid='pane']");
    expect(violations.map((violation) => ({
      id: violation.id,
      targets: violation.nodes.map((node) => node.target.join(" ")),
    }))).toEqual([]);
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`keeps a refused read actionable in a narrow ${theme} pane`, async ({ page }) => {
    await page.goto(`/transcript-loading.html?theme=${theme}&failure`);
    await expect(page.getByRole("alert")).toHaveText(/owner is busy/i);
    await expect(page.getByTestId("pane")).not.toContainText("772");
    const retry = page.getByRole("button", { name: "Retry" });
    await page.keyboard.press("Tab");
    await expect(retry).toBeFocused();
    for (const width of [220, 320, 800]) {
      await page.setViewportSize({ width, height: 520 });
      const measurement = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return window.measureTranscriptRefusal();
      });
      expect(measurement).toEqual({ reads: 1, controls: 2, hits: 2, violations: [] });
    }
    const { violations } = await runAxeAudit(page, ".transcript-error");
    expect(violations.map(v => v.id)).toEqual([]);
    await page.keyboard.press("Enter");
    await expect(page.getByText("Recovered message")).toBeVisible();
    await expect(retry).toHaveCount(0);
  });
}
