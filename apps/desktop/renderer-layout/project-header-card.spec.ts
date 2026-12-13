import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

type ContainmentWindow = typeof window & {
  checkProjectCardContainment: () => {
    checked: number;
    escapes: Array<{ case: string; target: string; overflowPx: number }>;
  };
  readProjectCardHeaders: () => Array<{ case: string; header: string }>;
};

for (const theme of ["dark", "light"] as const) {
  test(`project card keeps a long checkout branch inside the card in ${theme}`, async ({ page }) => {
    await page.goto(`/project-header-card.html?theme=${theme}`);
    await expect(page.locator("[data-case]")).toHaveCount(6);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });

    const containment = await page.evaluate(() => (window as ContainmentWindow).checkProjectCardContainment());
    expect(containment.checked).toBeGreaterThan(30);
    expect(containment.escapes).toEqual([]);

    // The eyebrow names the card; the branch has its own row under the path.
    const headers = await page.evaluate(() => (window as ContainmentWindow).readProjectCardHeaders());
    for (const { case: id, header } of headers) {
      expect(header, id).toBe(id === "remote" ? "Project on Build box / studio" : "Project");
    }

    // Assistive tech hears the branch whole, once, with its ahead count.
    const ahead = page.locator('[data-case="prefixed-ahead"] .project-card__branch .pr-status-card__branch-full');
    await expect(ahead).toHaveText("harold/pwr-684-linux-clipboard-parity, 12 ahead");

    const audit = await runAxeAudit(page, "main");
    expect(audit.violations).toEqual([]);
  });
}
