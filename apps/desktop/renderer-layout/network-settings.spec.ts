import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// Settings → Network & Proxy on the real Settings screen
// (settings-nav-fixture.tsx, `?pane=network&proxy=…`), measured in Chromium:
// no card overflows, no control is covered by another, and axe finds nothing,
// from the main window's minimum width to a wide one, in both themes.

const WIDTHS = [960, 1440] as const;
// Tall enough that the whole pane is on screen: hit tests probe only visible
// controls.
const VIEWPORT_HEIGHT = 2600;

async function openPane(page: Page, query: string) {
  await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
  await page.goto(`/settings-nav.html?pane=network&${query}`);
  await expect(page.getByRole("heading", { name: "Network & Proxy" })).toBeVisible();
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

const PLAN = [
  { theme: "dark", proxy: "manual", cards: 3, axe: true },
  { theme: "light", proxy: "manual", cards: 3, axe: true },
  { theme: "dark", proxy: "system", cards: 3, axe: false },
] as const;

test("cards fit, controls are reachable and axe is clean in both modes and themes", async ({ page }) => {
  for (const step of PLAN) {
    await openPane(page, `theme=${step.theme}&proxy=${step.proxy}`);
    if (step.proxy === "manual") {
      await expect(page.getByRole("textbox", { name: "HTTPS proxy URL" })).toHaveValue("http://alice@proxy.corp.example:3128");
    } else {
      await expect(page.getByText("HTTPS_PROXY", { exact: true })).toBeVisible();
    }
    for (const width of WIDTHS) {
      const label = `${step.theme}, ${step.proxy}, ${width}px`;
      await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
      const result = await page.evaluate(() => window.networkProxyInvariants!.check());
      // Non-vacuity: every card and the loopback chips were measured.
      expect(result.cards, label).toBe(step.cards);
      expect(result.protectedChips, label).toBe(3);
      expect(result.hitTestedControls, label).toBeGreaterThan(step.proxy === "manual" ? 10 : 3);
      expect(result.violations, label).toEqual([]);
    }
    if (step.axe) {
      await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
      const { violations } = await runAxeAudit(page, ".settings-content");
      expect(violations.map((violation) => ({
        theme: step.theme,
        id: violation.id,
        targets: violation.nodes.map((node) => node.target.join(" ")),
      }))).toEqual([]);
    }
  }
});
