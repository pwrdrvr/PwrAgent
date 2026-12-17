import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// Settings → Plugins & MCPs → PwrAgent gateway, on the real Settings screen
// (settings-nav-fixture.tsx, `?pane=plugins&mcp=rows`): the gateway status
// strip and the managed connection rows, measured in Chromium.
//
// The strip's switch and each opened row's policy switches end their row; the
// section never overflows, and no control is covered by another, from the
// main window's minimum width to a wide one, in both themes, with the gateway
// on and off.

// The main window's minimum width (960px, as settings-rows.spec.ts), one
// between, and a wide one.
const WIDTHS = [960, 1100, 1440] as const;

// Tall enough that the whole section is on screen without scrolling: hit tests
// only probe visible controls, and axe scrolling a target under the section's
// sticky header reports it as obscured. Keyboard focus never lands there (a
// Tab walk over this pane, General and Git found no obscured focus).
const VIEWPORT_HEIGHT = 3200;

async function openGateway(page: Page, query: string) {
  await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
  await page.goto(`/settings-nav.html?pane=plugins&mcp=rows&${query}`);
  await expect(page.locator(".mcp-gateway-status")).toBeVisible();
  // Rows and their tool lists fill in from the stub API.
  await expect(page.locator("article.settings-mcp-row")).toHaveCount(8);
  await page.waitForLoadState("networkidle");
}

async function settle(page: Page) {
  // Measure from the top, with nothing under the section's sticky header.
  await page.evaluate(() => new Promise<void>((resolve) => {
    for (const element of document.querySelectorAll(".settings-content, .settings-content *")) {
      if (element.scrollTop > 0) element.scrollTop = 0;
    }
    window.scrollTo(0, 0);
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

async function openDrawers(page: Page) {
  // DOM clicks, not pointer clicks: a toggle squeezed to 0px cannot take a
  // pointer, and the name check should report that, not a timeout.
  await page.evaluate(() => {
    for (const toggle of document.querySelectorAll<HTMLButtonElement>(".settings-mcp-row__toggle[aria-expanded='false']")) {
      toggle.click();
    }
  });
  await expect(page.locator(".settings-mcp-row__toggle[aria-expanded='false']")).toHaveCount(0);
  await settle(page);
}

// Three page loads in all. Width is what moves the layout, so the dark theme
// with the gateway on is measured at every width, by resizing one page rather
// than reloading. The off state (amber strip, disabled switches) and the light
// theme are measured at the minimum width, the tightest; axe runs once per
// theme. The Renderer layout CI job has a 10-minute limit it already runs
// within seconds of.
const PLAN = [
  { theme: "dark", gateway: "on", widths: WIDTHS, axe: true },
  { theme: "dark", gateway: "off", widths: [WIDTHS[0]], axe: false },
  { theme: "light", gateway: "on", widths: [WIDTHS[0]], axe: true },
] as const;

test("controls end their rows with no overflow, covered control or axe violation", async ({ page }) => {
  for (const step of PLAN) {
    await openGateway(page, `theme=${step.theme}&gateway=${step.gateway}`);
    await openDrawers(page);
    if (step.gateway === "on") {
      // Non-vacuity: the Console row's access report and rename offer are
      // drawn. With the gateway off no row reads its server.
      const consoleRow = page.locator("article.settings-mcp-row", { hasText: "console.pwrapps.example" });
      await expect(consoleRow.locator(".settings-mcp-row__access-workspace")).toHaveCount(4);
      await expect(consoleRow.getByRole("button", { name: "Rename to PwrApps" })).toBeVisible();
    }
    for (const width of step.widths) {
      const label = `${step.theme}, gateway ${step.gateway}, ${width}px`;
      if (width !== WIDTHS[0]) {
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
        await settle(page);
      }
      const result = await page.evaluate(() => window.mcpGatewayInvariants!.check());
      // Non-vacuity: the rows, their drawers and the strip were all measured.
      expect(result.rows, label).toBe(8);
      expect(result.policyRows, label).toBeGreaterThan(3);
      expect(result.endChecks, label).toBeGreaterThan(3);
      expect(result.hitTestedControls, label).toBeGreaterThan(20);
      expect(result.namesChecked, label).toBe(8);
      expect(result.violations, label).toEqual([]);
    }
    if (step.axe) {
      await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
      await settle(page);
      const { violations } = await runAxeAudit(page, ".settings-content");
      expect(violations.map((violation) => ({
        theme: step.theme,
        id: violation.id,
        targets: violation.nodes.map((node) => node.target.join(" ")),
      }))).toEqual([]);
    }
  }
});
