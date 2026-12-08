import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import type { McpAddCardScenario } from "./mcp-add-server-card-fixture";

const VIEWPORTS: ReadonlyArray<{ label: string; width: number; height: number }> = [
  { label: "sidebar-narrow-430", width: 430, height: 820 },
  { label: "narrow-650", width: 650, height: 820 },
  { label: "compact-820", width: 820, height: 860 },
  { label: "standard-1200", width: 1200, height: 960 },
  { label: "wide-1440", width: 1440, height: 1000 },
];

const BATCH_PASTE_JSON = JSON.stringify({
  mcpServers: {
    "Corp Gateway": {
      url: "https://very-long-internal-mcp-gateway.engineering.corp.example.com/api/v2/workspace-endpoint/mcp",
    },
    "Atlassian - QA": {
      url: "https://mcp.atlassian.com/v2/mcp",
    },
    "Docs Example": {
      url: "https://api.example.com/mcp",
      headers: { Authorization: "Bearer YOUR_API_KEY" },
    },
    "Local Files": {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/dev/workspace"],
    },
  },
});

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "nested-interactive",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

async function prepareScenario(
  page: Page,
  theme: "dark" | "light",
  scenario: McpAddCardScenario,
  scrollContainerHeight?: number,
): Promise<void> {
  await page.evaluate(
    (cfg) => window.mcpAddCardAuditFixture!.mount(cfg),
    { theme, scenario, scrollContainerHeight },
  );
  if (scenario === "collapsed") {
    await expect(page.getByRole("button", { name: "Add server" })).toBeVisible();
    return;
  }
  if (scenario === "remote-oauth-multi") {
    await expect(page.getByText(/signs in with your browser/i)).toBeVisible();
    // Trigger inline name-clash alert to audit its layout and button hit-testing too.
    await page.getByRole("button", { name: "Add & sign in" }).click();
    await expect(page.getByText(/already uses this name for this address/i)).toBeVisible();
    return;
  }
  if (scenario === "remote-401-headers") {
    await expect(page.getByText(/Answered 401/i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Use X-Api-Key" })).toBeVisible();
    return;
  }
  if (scenario === "remote-custom-oauth") {
    await expect(page.getByText(/Signs in at sso\.identity-provider/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /Pin sso\.identity-provider/i })).toBeVisible();
    return;
  }
  if (scenario === "remote-ipc-token") {
    await expect(page.getByText(/Wants a session token/i)).toBeVisible();
    return;
  }
  if (scenario === "local-command") {
    await page.getByRole("button", { name: "Test" }).click();
    await expect(page.getByRole("button", { name: "Add anyway" })).toBeVisible();
    return;
  }
  if (scenario === "batch-paste") {
    const textarea = page.getByRole("textbox", { name: "Server", exact: true });
    await textarea.fill(BATCH_PASTE_JSON);
    await textarea.blur();
    await expect(page.getByRole("group", { name: "Servers in the paste" })).toBeVisible();
  }
}

const SCENARIOS: readonly McpAddCardScenario[] = [
  "collapsed",
  "remote-oauth-multi",
  "remote-401-headers",
  "remote-custom-oauth",
  "remote-ipc-token",
  "local-command",
  "batch-paste",
];

test.describe("McpAddServerCard geometric, sticky & accessibility invariants", () => {
  test("no horizontal overflow, clipped controls, or hit-test collisions across 650px-1440px", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.goto("/mcp-add-server-card.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

    for (const viewport of VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const theme: "dark" | "light" = viewport.width === 820 ? "light" : "dark";
      for (const scenario of SCENARIOS) {
        await test.step(`${viewport.label} ${theme} ${scenario}`, async () => {
          await prepareScenario(page, theme, scenario);
          expect(pageErrors, "no uncaught page errors").toEqual([]);
          const result = await page.evaluate(() =>
            window.mcpAddCardAuditFixture!.checkInvariants(),
          );
          expect(result.checkedControls, "measured real controls").toBeGreaterThan(0);
          expect(result.violations, `violations in ${viewport.label} ${scenario}`).toEqual([]);
        });
      }
    }
  });

  test("sticky footer stays visible and hit-testable when tall form scrolls in a short viewport", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 700, height: 500 });
    await page.goto("/mcp-add-server-card.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

    await prepareScenario(page, "dark", "remote-custom-oauth", 420);

    const footerCheck = await page.evaluate(() => {
      const scroller = document.querySelector(".settings-content");
      const primary = document.querySelector(".settings-mcp-add__primary");
      if (!scroller || !primary) return { ok: false, reason: "missing elements" };
      const scrollerRect = scroller.getBoundingClientRect();
      const btnRect = primary.getBoundingClientRect();
      const centerX = btnRect.left + btnRect.width / 2;
      const centerY = btnRect.top + btnRect.height / 2;
      const hit = document.elementFromPoint(centerX, centerY);
      return {
        ok:
          btnRect.bottom <= scrollerRect.bottom + 1
          && btnRect.top >= scrollerRect.top - 1
          && Boolean(hit && primary.contains(hit)),
        btnBottom: Math.round(btnRect.bottom),
        scrollerBottom: Math.round(scrollerRect.bottom),
        hitTag: hit?.tagName ?? null,
      };
    });

    expect(footerCheck.ok, `sticky footer check: ${JSON.stringify(footerCheck)}`).toBe(true);
  });

  test("keyboard focus rings stay unclipped across the card's primary controls", async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 820 });
    await page.goto("/mcp-add-server-card.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
    await prepareScenario(page, "dark", "remote-oauth-multi");

    const focusViolations: unknown[] = [];
    let checked = 0;
    for (let step = 0; step < 8; step += 1) {
      await page.keyboard.press("Tab");
      const result = await page.evaluate(() =>
        window.mcpAddCardAuditFixture!.checkActiveFocusRing(),
      );
      if (result.checked) checked += 1;
      focusViolations.push(...result.violations);
    }
    expect(checked).toBeGreaterThanOrEqual(4);
    expect(focusViolations).toEqual([]);
  });

  for (const theme of ["dark", "light"] as const) {
    test(`WCAG 2.2 AA and extra rules pass in ${theme} theme across all card states`, async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

      await page.setViewportSize({ width: 1200, height: 1000 });
      await page.goto("/mcp-add-server-card.html");
      await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

      for (const scenario of SCENARIOS) {
        await test.step(`${theme} ${scenario}`, async () => {
          await prepareScenario(page, theme, scenario);
          expect(pageErrors, "no uncaught page errors").toEqual([]);

          const results = await new AxeBuilder({ page })
            .include(".settings-content")
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
            .analyze();
          const extra = await new AxeBuilder({ page })
            .include(".settings-content")
            .withRules(A11Y_EXTRA_RULES)
            .analyze();

          const violations = [...results.violations, ...extra.violations].map((violation) => ({
            id: violation.id,
            impact: violation.impact,
            nodes: violation.nodes.map((node) => ({
              target: node.target,
              failureSummary: node.failureSummary,
            })),
          }));
          expect(violations, `a11y violations in ${theme} ${scenario}`).toEqual([]);
        });
      }
    });
  }
});
