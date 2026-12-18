import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";

declare global {
  interface Window {
    finishRoutingRead(): void;
    measureRoutes(): {
      bounds: ReturnType<typeof checkNoHorizontalOverflow>;
      hits: ReturnType<typeof checkInteractiveHitTests>;
    };
  }
}

test("keyboard disclosure keeps the winning setup reachable in both themes", async ({ page }) => {
  await page.goto("/forge-routing.html");
  const picker = page.getByRole("combobox", { name: "Routing pull request" });
  await picker.press("End");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Checking saved settings…")).toBeVisible();
  await expect(picker).toBeFocused();
  await page.evaluate(() => window.finishRoutingRead());
  await expect(picker).toHaveAttribute("data-value", "github.com/example/project#72");
  const disclosure = page.locator(".forge-route summary").first();
  await expect(disclosure).toBeVisible();
  await expect(picker).toBeFocused();
  await disclosure.press("Enter");
  await expect(page.getByText(/previous check failed/)).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Open setup" })).toBeFocused();
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => document.documentElement.setAttribute("data-theme", value), theme);
    for (const width of [390, 650, 1440]) {
      await page.setViewportSize({ width, height: 1300 });
      const { bounds, hits } = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        return window.measureRoutes();
      });
      expect(bounds.checkedLanes).toBeGreaterThan(0);
      expect(hits.checked).toBeGreaterThan(3);
      expect([...bounds.violations, ...hits.violations], theme + " " + width).toEqual([]);
    }
    const { violations } = await runAxeAudit(page, ".forge-routing");
    expect(violations.map(v => [v.id, v.nodes.map(n => [n.target, n.failureSummary])]), theme).toEqual([]);
  }
  await page.addStyleTag({ content: ".forge-routing button { min-width: 2000px !important }" });
  expect(await page.evaluate(() => window.measureRoutes().bounds.violations.length)).toBeGreaterThan(0);
});
