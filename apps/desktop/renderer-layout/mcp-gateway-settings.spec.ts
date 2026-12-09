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
const THEMES = ["dark", "light"] as const;

// Tall enough that the whole section is on screen without scrolling: hit tests
// only probe visible controls, and axe scrolling a target under the section's
// sticky header reports it as obscured. Keyboard focus never lands there (a
// Tab walk over this pane, General and Git found no obscured focus).
const VIEWPORT_HEIGHT = 3200;

async function openGateway(page: Page, query: string, width: number) {
  await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
  await page.goto(`/settings-nav.html?pane=plugins&mcp=rows&${query}`);
  await expect(page.locator(".mcp-gateway-status")).toBeVisible();
  // Rows and their tool lists fill in from the stub API.
  await expect(page.locator("article.settings-mcp-row")).toHaveCount(7);
  await page.waitForLoadState("networkidle");
}

async function openDrawers(page: Page) {
  // DOM clicks, not pointer clicks: a toggle squeezed to 0px cannot take a
  // pointer, and the name check below should report that, not a timeout.
  await page.evaluate(() => {
    for (const toggle of document.querySelectorAll<HTMLButtonElement>(".settings-mcp-row__toggle[aria-expanded='false']")) {
      toggle.click();
    }
  });
  await expect(page.locator(".settings-mcp-row__toggle[aria-expanded='false']")).toHaveCount(0);
  // Clicking scrolled each row into view; measure from the top, with nothing
  // under the section's sticky header.
  await page.evaluate(() => new Promise<void>((resolve) => {
    for (const element of document.querySelectorAll(".settings-content, .settings-content *")) {
      if (element.scrollTop > 0) element.scrollTop = 0;
    }
    window.scrollTo(0, 0);
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

for (const theme of THEMES) {
  for (const gateway of ["on", "off"] as const) {
    test(`gateway ${gateway}, ${theme}: controls end their rows with no overflow or covered controls`, async ({ page }) => {
      for (const width of WIDTHS) {
        await openGateway(page, `theme=${theme}&gateway=${gateway}`, width);
        await openDrawers(page);
        const result = await page.evaluate(() => window.mcpGatewayInvariants!.check());
        // Non-vacuity: the rows, their drawers and the strip were all measured.
        expect(result.rows, `${width}px`).toBe(7);
        expect(result.policyRows, `${width}px`).toBeGreaterThan(3);
        expect(result.endChecks, `${width}px`).toBeGreaterThan(3);
        expect(result.hitTestedControls, `${width}px`).toBeGreaterThan(20);
        expect(result.namesChecked, `${width}px`).toBe(7);
        expect(result.violations, `${width}px`).toEqual([]);
      }
    });
  }

  test(`axe WCAG 2.2 AA on the gateway section with drawers open, ${theme}`, async ({ page }) => {
    await openGateway(page, `theme=${theme}`, 960);
    await openDrawers(page);
    const { violations } = await runAxeAudit(page, ".settings-content");
    expect(violations.map((violation) => ({
      id: violation.id,
      targets: violation.nodes.map((node) => node.target.join(" ")),
    }))).toEqual([]);
  });
}
