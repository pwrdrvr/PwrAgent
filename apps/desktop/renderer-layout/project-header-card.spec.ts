import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

type ContainmentWindow = typeof window & {
  checkProjectCardContainment: () => {
    checked: number;
    escapes: Array<{ case: string; target: string; overflowPx: number }>;
  };
  checkProjectCardVisibility: () => Array<{ case: string; problem: string }>;
  readProjectCardHeaders: () => Array<{ case: string; header: string }>;
};

for (const theme of ["dark", "light"] as const) {
  test(`project card keeps a long checkout branch inside the card in ${theme}`, async ({ page }) => {
    await page.goto(`/project-header-card.html?theme=${theme}`);
    await expect(page.locator("[data-case]")).toHaveCount(11);
    // Forge rows answer asynchronously, as they do from main.
    await expect(page.locator('[data-case="forge-fork"] .project-card__target-state').first()).toHaveText("Fork");
    await expect(page.locator('[data-case="forge-unbroken-host"] .project-card__section-title').first())
      .toHaveText("On scm0042.engineering.corp.example.internal");
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });

    const containment = await page.evaluate(() => (window as ContainmentWindow).checkProjectCardContainment());
    expect(containment.checked).toBeGreaterThan(30);
    expect(containment.escapes).toEqual([]);
    // Containment also passes for a row clipped away, so the row must show.
    const hidden = await page.evaluate(() => (window as ContainmentWindow).checkProjectCardVisibility());
    expect(hidden).toEqual([]);

    // The eyebrow names the card; the branch has its own row under the path.
    const headers = await page.evaluate(() => (window as ContainmentWindow).readProjectCardHeaders());
    for (const { case: id, header } of headers) {
      if (id.startsWith("remote")) expect(header, id).toMatch(/^Project on \S/);
      else expect(header, id).toBe("Project");
    }

    // Assistive tech hears the branch whole, once, with its ahead count.
    const ahead = page.locator('[data-case="prefixed-ahead"] .project-card__branch .pr-status-card__branch-full');
    await expect(ahead).toHaveText("harold/pwr-684-linux-clipboard-parity, 12 ahead");

    const audit = await runAxeAudit(page, "main");
    expect(audit.violations).toEqual([]);
  });
}
