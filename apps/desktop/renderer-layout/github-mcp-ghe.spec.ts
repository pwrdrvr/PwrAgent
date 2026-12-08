import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const A11Y_EXTRA_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

const CAPTURE_DIR = process.env.PWRAGENT_CAPTURE_GHE_SCREENSHOTS
  ? path.resolve(process.cwd(), "../../.local/pr-screenshots")
  : undefined;

async function maybeCapture(
  theme: "dark" | "light",
  locatorOrPage: { screenshot: (options: { path: string }) => Promise<Buffer> },
  name: string,
): Promise<void> {
  if (!CAPTURE_DIR || theme !== "light") return;
  fs.mkdirSync(CAPTURE_DIR, { recursive: true });
  await locatorOrPage.screenshot({ path: path.join(CAPTURE_DIR, `${name}.png`) });
}

test.describe("GitHub MCP Enterprise geometric & accessibility invariants", () => {
  test("no overflow or hit-test collisions across 650px-1440px in list and Enterprise modal", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));

    await page.goto("/github-mcp-ghe.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

    for (const viewport of [
      { label: "narrow-650", width: 650, height: 860, theme: "dark" as const },
      { label: "standard-1200", width: 1200, height: 960, theme: "light" as const },
    ]) {
      await test.step(`${viewport.label} installed list + GHE modal`, async () => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.evaluate(
          (cfg) => window.githubMcpGheFixture!.mount(cfg),
          { theme: viewport.theme, scenario: "list-installed" as const },
        );
        await expect(page.getByRole("button", { name: "Add GitHub Enterprise" })).toBeVisible();

        const listResult = await page.evaluate(() =>
          window.githubMcpGheFixture!.checkInvariants(".settings-content"),
        );
        expect(pageErrors).toEqual([]);
        expect(listResult.checkedControls).toBeGreaterThan(0);
        expect(listResult.violations).toEqual([]);

        await page.getByRole("button", { name: "Add GitHub Enterprise" }).click();
        const dialog = page.getByRole("dialog", { name: "GitHub Enterprise" });
        await expect(dialog).toBeVisible();
        await expect(
          dialog.getByRole("radiogroup", { name: /^Host/ }).getByRole("radio", { name: /acme\.ghe\.com/ }),
        ).toBeVisible();

        const modalResult = await page.evaluate(() =>
          window.githubMcpGheFixture!.checkInvariants(".plugin-store__body"),
        );
        expect(pageErrors).toEqual([]);
        expect(modalResult.checkedControls).toBeGreaterThan(0);
        expect(modalResult.violations).toEqual([]);

        // Another host (signed-out GHES) inside modal at this viewport
        const anotherRadio = dialog
          .getByRole("radiogroup", { name: /^Host/ })
          .getByRole("radio", { name: /Another host/ });
        await anotherRadio.click();
        const anotherInput = dialog.getByRole("textbox", { name: "Another host" });
        await anotherInput.fill("signed-out.acme.com");
        await anotherInput.blur();
        await expect(
          dialog.getByRole("button", { name: "Copy sign-in command for signed-out.acme.com" }),
        ).toBeVisible();

        const anotherHostResult = await page.evaluate(() =>
          window.githubMcpGheFixture!.checkInvariants(".plugin-store__body"),
        );
        expect(pageErrors).toEqual([]);
        expect(anotherHostResult.checkedControls).toBeGreaterThan(0);
        expect(anotherHostResult.violations).toEqual([]);

        // Close add modal and check Edit dialog for GHES at this viewport
        await dialog.getByRole("button", { name: "Close" }).click();
        await page.locator('[data-connection-id="github-ghes-signed-out"]').getByRole("button", { name: "Edit" }).click();
        const editDialog = page.getByRole("dialog", { name: /Edit/ });
        await expect(editDialog.locator(".settings-github-fixedhost")).toBeVisible();

        const editResult = await page.evaluate(() =>
          window.githubMcpGheFixture!.checkInvariants(".settings-confirm-dialog"),
        );
        expect(pageErrors).toEqual([]);
        expect(editResult.checkedControls).toBeGreaterThan(0);
        expect(editResult.violations).toEqual([]);
      });
    }
  });

  for (const theme of ["dark", "light"] as const) {
    test(`WCAG 2.2 AA and label-content-name-mismatch pass in ${theme} theme across all GitHub Enterprise flows`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1200, height: 1280 });
      await page.goto("/github-mcp-ghe.html");
      await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

      const runAxe = async (include: string) => {
        const results = await new AxeBuilder({ page })
          .include(include)
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        const extra = await new AxeBuilder({ page })
          .include(include)
          .withRules(A11Y_EXTRA_RULES)
          .analyze();
        expect(
          [...results.violations, ...extra.violations].map((v) => ({
            id: v.id,
            impact: v.impact,
            targets: v.nodes.map((n) => n.target.join(" ")),
          })),
        ).toEqual([]);
      };

      // 1. Suggested list (public GitHub + GitHub Enterprise Add…)
      await page.evaluate(
        (cfg) => window.githubMcpGheFixture!.mount(cfg),
        { theme, scenario: "list-suggested" as const },
      );
      await expect(page.getByRole("button", { name: "Set up GitHub" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add GitHub Enterprise" })).toBeVisible();
      await runAxe(".settings-content");
      await maybeCapture(theme, page.locator(".settings-content"), `after-suggested-${theme}`);

      // 2. Public GitHub setup view ("Set up an enterprise host" link in lede)
      await page.getByRole("button", { name: "Set up GitHub" }).click();
      const publicDialog = page.getByRole("dialog", { name: "GitHub" });
      await expect(publicDialog.getByRole("button", { name: "Set up an enterprise host" })).toBeVisible();
      await expect(publicDialog.getByText("Signed in as @slee")).toBeVisible();
      await runAxe(".plugin-store");
      await maybeCapture(theme, publicDialog, `after-github-public-modal-${theme}`);

      // 3. Plugin store catalog (GitHub + GitHub Enterprise tiles)
      await publicDialog.getByRole("button", { name: /Plugin store/ }).click();
      const catalog = page.getByRole("dialog", { name: "Plugin store" });
      await expect(catalog.getByRole("region", { name: "GitHub Enterprise" })).toBeVisible();
      await runAxe(".plugin-store");
      await maybeCapture(theme, catalog, `after-store-catalog-${theme}`);

      // 4. GitHub Enterprise modal — GHE.com tenant (tested)
      await catalog.getByRole("button", { name: "Add GitHub Enterprise" }).click();
      const gheDialog = page.getByRole("dialog", { name: "GitHub Enterprise" });
      const hostGroup = gheDialog.getByRole("radiogroup", { name: /^Host/ });
      const tenantCard = hostGroup.getByRole("radio", { name: /acme\.ghe\.com/ });
      await expect(tenantCard).toHaveAttribute("aria-checked", "true");
      await gheDialog.getByRole("button", { name: "Test" }).click();
      await expect(gheDialog.getByText(/Signed in to acme\.ghe\.com/)).toBeVisible();
      await runAxe(".plugin-store");
      await maybeCapture(theme, gheDialog, `after-ghe-tenant-modal-${theme}`);

      // 5. GitHub Enterprise modal — self-hosted Enterprise Server (fixed local card)
      await hostGroup.getByRole("radio", { name: /github\.acme\.com/ }).click();
      await expect(gheDialog.getByText(/GitHub hosts MCP servers for github\.com and GHE\.com tenants only/)).toBeVisible();
      await expect(gheDialog.getByLabel("Name")).toHaveValue("");
      await expect(gheDialog.getByLabel("Name")).toHaveAttribute("placeholder", "GitHub · github.acme.com");
      await gheDialog.locator(".plugin-store__body").evaluate((el) => {
        el.scrollTop = 0;
      });
      await runAxe(".plugin-store");
      await maybeCapture(theme, gheDialog, `after-ghe-server-modal-${theme}`);

      // 6. Another host states: empty (no github.com leak), http:// warning, signed-out form, github.com error
      await hostGroup.getByRole("radio", { name: /Another host/ }).click();
      await expect(gheDialog.getByText("Choose a host to see the account and server options.")).toBeVisible();
      await expect(gheDialog.getByText("api.githubcopilot.com")).toHaveCount(0);
      const anotherInput = gheDialog.getByRole("textbox", { name: "Another host" });
      await anotherInput.fill("http://signed-out.acme.com");
      await anotherInput.blur();
      await expect(gheDialog.getByText(/Connects over HTTPS/)).toBeVisible();
      await expect(gheDialog.getByRole("button", { name: "Copy sign-in command for signed-out.acme.com" })).toBeVisible();
      await runAxe(".plugin-store");
      await maybeCapture(theme, gheDialog, `after-ghe-another-host-signed-out-${theme}`);

      await anotherInput.fill("github.com");
      await anotherInput.blur();
      await expect(gheDialog.getByRole("button", { name: "Set up GitHub instead" })).toBeVisible();
      await runAxe(".plugin-store");

      // 7. Custom server probe for a GHE.com tenant URL
      await gheDialog.getByRole("button", { name: /Plugin store/ }).click();
      await page.getByRole("dialog", { name: "Plugin store" }).getByRole("button", { name: "Add server" }).click();
      const customDialog = page.getByRole("dialog", { name: "Custom server" });
      await customDialog.getByPlaceholder("https://mcp.example.com/mcp").fill("https://copilot-api.acme.ghe.com/mcp");
      await customDialog.getByRole("button", { name: "Check" }).click();
      await expect(customDialog.getByRole("button", { name: "Set up GitHub Enterprise" })).toBeVisible();
      await runAxe(".plugin-store");
      await maybeCapture(theme, customDialog, `after-custom-probe-tenant-${theme}`);

      // 8. Installed rows (github.com, GHE.com tenant, signed-out GHES, missing-server GHES)
      await page.evaluate(
        (cfg) => window.githubMcpGheFixture!.mount(cfg),
        { theme, scenario: "list-installed" as const },
      );
      await expect(page.getByText("gh signed out")).toBeVisible();
      await expect(page.getByText("Server missing")).toBeVisible();
      await runAxe(".settings-content");
      await maybeCapture(theme, page.locator(".settings-content"), `after-installed-rows-${theme}`);

      // 9. Edit dialog for GHES connection
      await page.locator('[data-connection-id="github-ghes-signed-out"]').getByRole("button", { name: "Edit" }).click();
      const editDialog = page.getByRole("dialog", { name: /Edit/ });
      await expect(editDialog.locator(".settings-github-fixedhost")).toBeVisible();
      await runAxe(".settings-confirm-dialog");
      await maybeCapture(theme, editDialog, `after-edit-ghes-${theme}`);

      // 10. Missing github-mcp-server on Enterprise Server
      await page.evaluate(
        (cfg) => window.githubMcpGheFixture!.mount(cfg),
        { theme, scenario: "ghe-missing-binary" as const },
      );
      await page.getByRole("button", { name: "Add GitHub Enterprise" }).click();
      const missingDialog = page.getByRole("dialog", { name: "GitHub Enterprise" });
      await missingDialog
        .getByRole("radiogroup", { name: /^Host/ })
        .getByRole("radio", { name: /github\.acme\.com/ })
        .click();
      await expect(missingDialog.getByText(/Enterprise Server needs/)).toBeVisible();
      await runAxe(".plugin-store");
      await maybeCapture(theme, missingDialog, `after-ghe-server-missing-${theme}`);
    });
  }
});
