import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { wcagWithExtraRules } from "./axe-audit";
import type { TailscaleFixtureScenario } from "./federation-tailscale-fixture";

const VIEWPORTS: ReadonlyArray<{ label: string; width: number; height: number }> = [
  { label: "narrow-650", width: 650, height: 820 },
  { label: "compact-820", width: 820, height: 860 },
  { label: "standard-1200", width: 1200, height: 960 },
  { label: "wide-1440", width: 1440, height: 1000 },
];

const SCENARIOS: ReadonlyArray<{
  scenario: TailscaleFixtureScenario;
  readyText: string;
  expandFunnel?: boolean;
  expandQr?: boolean;
  axeRoot?: string;
}> = [
  { scenario: "ready", readyText: "Connected to example-tailnet" },
  { scenario: "verified-and-connected", readyText: "In use · 1 connected" },
  { scenario: "stale-port", readyText: "Out of date" },
  { scenario: "funnel-active", readyText: "Reachable from the internet." },
  { scenario: "macos-tcc", readyText: "macOS is blocking PwrAgent from reading Tailscale" },
  {
    scenario: "linux-operator",
    readyText: "Let PwrAgent change Tailscale Serve",
    expandFunnel: true,
  },
  { scenario: "client", readyText: "Accept peers here" },
  { scenario: "client-unreachable", readyText: "Federation gateway is unreachable" },
  {
    scenario: "pairing-host-route",
    readyText: "Let another computer connect to this one",
    axeRoot: ".guided-setup",
  },
  {
    scenario: "pairing-host-code",
    readyText: "K7M4-R9T2",
    expandQr: true,
    axeRoot: ".guided-setup",
  },
  {
    scenario: "pairing-join",
    readyText: "Showing a code",
    axeRoot: ".guided-setup",
  },
  {
    scenario: "pairing-join-prefill",
    readyText: "Prefilled from a pairing link",
    axeRoot: ".guided-setup",
  },
];

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

test.describe("Federation Tailscale & Pairing geometric & accessibility invariants", () => {
  test("no overflow, clipped controls, or hit-test collisions across 650px-1440px and all states", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.goto("/federation-tailscale.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

    for (const viewport of VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const theme: "dark" | "light" = viewport.width === 820 ? "light" : "dark";
      for (const entry of SCENARIOS) {
        await test.step(`${viewport.label} ${theme} ${entry.scenario}`, async () => {
          await page.evaluate(
            (cfg) => window.tailscaleAuditFixture!.mount(cfg),
            { theme, scenario: entry.scenario },
          );
          expect(pageErrors, "no uncaught page errors").toEqual([]);
          await expect(page.getByText(entry.readyText).first()).toBeVisible();
          if (entry.scenario === "ready") {
            await expect(page.getByRole("textbox", { name: "Computer code" })).toHaveValue("11E594F4");
            await expect(
              page.getByRole("button", { name: "Show a pairing code" }).first(),
            ).toBeVisible();
            await expect(page.getByText("Verified here").first()).toBeVisible();
          }
          if (entry.scenario === "verified-and-connected") {
            await expect(page.getByText("Travel MacBook").first()).toBeVisible();
            await expect(page.getByText("Not answering").first()).toBeVisible();
          }
          if (entry.expandFunnel) {
            await page.getByRole("button", { name: /Public internet access/i }).click();
            await expect(page.getByText("Let PwrAgent change Tailscale Funnel")).toBeVisible();
          }
          if (entry.expandQr) {
            await expect(page.getByText("Verified remotely").first()).toBeVisible();
            await page.getByRole("button", { name: "Show QR code" }).click();
            await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
          }

          const result = await page.evaluate(
            (sel) => window.tailscaleAuditFixture!.checkInvariants(sel),
            entry.axeRoot,
          );
          expect(pageErrors, "no uncaught page errors").toEqual([]);
          expect(result.checkedControls, "measured real controls").toBeGreaterThan(0);
          expect(result.violations, `violations in ${viewport.label} ${entry.scenario}`).toEqual([]);
        });
      }
    }
  });

  test("jumping to Tailscale keeps the sticky header from occluding the first body row", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 760 });
    await page.goto("/federation-tailscale.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

    await page.evaluate(
      (cfg) => window.tailscaleAuditFixture!.mount(cfg),
      { theme: "dark" as const, scenario: "sticky-jump" as const },
    );
    await expect(page.getByText("Connected to example-tailnet").first()).toBeVisible();

    const occlusion = await page.evaluate(() => {
      const heading = document.querySelector("#settings-section-federation-tailscale-heading");
      const panel = heading?.closest("section.settings-panel");
      const header = panel?.querySelector(".settings-section__header-button");
      const firstRow = panel?.querySelector(".settings-field");
      if (!header || !firstRow) {
        return { found: false, headerBottom: 0, rowTop: 0, occludedByHeader: true };
      }
      const headerRect = header.getBoundingClientRect();
      const rowRect = firstRow.getBoundingClientRect();
      const probeX = rowRect.left + Math.min(24, rowRect.width / 2);
      const probeY = rowRect.top + Math.min(12, rowRect.height / 2);
      const hit = document.elementFromPoint(probeX, probeY);
      const occludedByHeader = hit ? header.contains(hit) : true;
      return {
        found: true,
        headerBottom: Math.round(headerRect.bottom),
        rowTop: Math.round(rowRect.top),
        occludedByHeader,
      };
    });

    expect(occlusion.found).toBe(true);
    expect(occlusion.occludedByHeader, "first row must not be covered by sticky header").toBe(
      false,
    );
    expect(occlusion.rowTop).toBeGreaterThanOrEqual(occlusion.headerBottom - 1);
  });

  for (const theme of ["dark", "light"] as const) {
    test(`WCAG 2.2 AA and label-content-name-mismatch pass in ${theme} theme across key states`, async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));
      await page.setViewportSize({ width: 1200, height: 1000 });
      await page.goto("/federation-tailscale.html");
      await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

      for (const entry of SCENARIOS) {
        await test.step(`${theme} ${entry.scenario}`, async () => {
          await page.evaluate(
            (cfg) => window.tailscaleAuditFixture!.mount(cfg),
            { theme, scenario: entry.scenario },
          );
          expect(pageErrors, "no uncaught page errors").toEqual([]);
          await expect(page.getByText(entry.readyText).first()).toBeVisible();
          if (entry.expandFunnel) {
            await page.getByRole("button", { name: /Public internet access/i }).click();
            await expect(page.getByText("Let PwrAgent change Tailscale Funnel")).toBeVisible();
          }
          if (entry.expandQr) {
            await expect(page.getByText("Verified remotely").first()).toBeVisible();
            await page.getByRole("button", { name: "Show QR code" }).click();
            await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
          }

          const includeSelector = entry.axeRoot ?? ".settings-content";
          const results = await new AxeBuilder({ page })
            .include(includeSelector)
            .withRules(wcagWithExtraRules(A11Y_EXTRA_RULES))
            .analyze();

          expect(
            results.violations.map((v) => ({
              id: v.id,
              impact: v.impact,
              targets: v.nodes.map((n) => n.target.join(" ")),
            })),
          ).toEqual([]);
        });
      }
    });
  }
});
