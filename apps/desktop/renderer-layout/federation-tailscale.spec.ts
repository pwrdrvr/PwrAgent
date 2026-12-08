import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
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
}> = [
  { scenario: "ready", readyText: "Connected to example-tailnet" },
  { scenario: "stale-port", readyText: "Out of date" },
  { scenario: "funnel-active", readyText: "Reachable from the internet." },
  { scenario: "macos-tcc", readyText: "macOS is blocking PwrAgent from reading Tailscale" },
  {
    scenario: "linux-operator",
    readyText: "Let PwrAgent change Tailscale Serve",
    expandFunnel: true,
  },
  { scenario: "client", readyText: "Accept peers here" },
];

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

test.describe("Federation Tailscale geometric & accessibility invariants", () => {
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
          await expect(page.getByText(entry.readyText).first()).toBeVisible();
          if (entry.scenario === "ready") {
            await expect(page.getByRole("button", { name: "Invite another computer" })).toBeVisible();
          }
          if (entry.expandFunnel) {
            await page.getByRole("button", { name: /Public internet access/i }).click();
            await expect(page.getByText("Let PwrAgent change Tailscale Funnel")).toBeVisible();
          }

          const result = await page.evaluate(() =>
            window.tailscaleAuditFixture!.checkInvariants(),
          );
          expect(pageErrors, "no uncaught page errors").toEqual([]);
          expect(result.checkedControls, "measured real controls").toBeGreaterThan(0);
          expect(result.violations, `violations in ${viewport.label} ${entry.scenario}`).toEqual([]);
        });
      }
    }
  });

  for (const theme of ["dark", "light"] as const) {
    test(`WCAG 2.2 AA and label-content-name-mismatch pass in ${theme} theme across key states`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1200, height: 1000 });
      await page.goto("/federation-tailscale.html");
      await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

      for (const entry of SCENARIOS) {
        await test.step(`${theme} ${entry.scenario}`, async () => {
          await page.evaluate(
            (cfg) => window.tailscaleAuditFixture!.mount(cfg),
            { theme, scenario: entry.scenario },
          );
          await expect(page.getByText(entry.readyText).first()).toBeVisible();
          if (entry.expandFunnel) {
            await page.getByRole("button", { name: /Public internet access/i }).click();
            await expect(page.getByText("Let PwrAgent change Tailscale Funnel")).toBeVisible();
          }

          const results = await new AxeBuilder({ page })
            .include(".settings-content")
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
            .analyze();
          const extra = await new AxeBuilder({ page })
            .include(".settings-content")
            .withRules(A11Y_EXTRA_RULES)
            .analyze();

          expect(
            [...results.violations, ...extra.violations].map((v) => ({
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
