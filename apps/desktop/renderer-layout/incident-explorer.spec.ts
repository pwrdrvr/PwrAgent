import { expect, test } from "@playwright/test";

test("Linux Incident Explorer actions and caption buttons fit at 200% zoom", async ({ page }) => {
  // The 840px minimum native window has a 420 CSS px viewport at 200% zoom.
  await page.setViewportSize({ width: 420, height: 480 });
  await page.goto("/incident-explorer.html");
  const titlebar = page.locator(".incident-explorer .activity-titlebar");
  const actions = ["Open thread Review a long thread title", "Analyze history", "Refresh", "Minimize", "Maximize", "Close"];
  for (const name of actions) {
    await expect(titlebar.getByRole("button", { name, exact: true })).toBeEnabled();
  }

  for (const width of [420, 560, 680, 681, 840]) {
    await page.setViewportSize({ width, height: 480 });
    const { overflow, hitTests } = await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return window.checkIncidentTitlebar();
    });
    expect([...overflow.violations, ...hitTests.violations], `${width}px title bar geometry`).toEqual([]);
    expect(overflow.checkedControls).toBe(actions.length);
    expect(hitTests.checked).toBe(actions.length);
  }
});
