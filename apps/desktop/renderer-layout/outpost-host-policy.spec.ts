import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { TailscaleFixtureConfig } from "./federation-tailscale-fixture";

test("Refresh retries an unavailable Outpost policy on the same connection", async ({ page }) => {
  await page.goto("/federation-tailscale.html");
  await page.waitForFunction(() => Boolean(window.tailscaleAuditFixture));
  const config: TailscaleFixtureConfig = { theme: "light", scenario: "outpost-policy", failFirstPolicyRead: true };
  await page.evaluate(config => window.tailscaleAuditFixture!.mount(config), config);
  const policy = page.getByRole("group", { name: "Host policy for Juniper build runner" });
  await expect(policy).toContainText("Host policy is unavailable.");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(policy.getByText("Auto on")).toBeVisible();
});

for (const theme of ["light", "dark"] as const) {
  test(`Outpost policy reflows and remains readable in ${theme} theme`, async ({ page }) => {
    await page.goto("/federation-tailscale.html");
    await page.waitForFunction(() => Boolean(window.tailscaleAuditFixture));
    const config: TailscaleFixtureConfig = { theme, scenario: "outpost-policy" };
    await page.evaluate(config => window.tailscaleAuditFixture!.mount(config), config);
    const panel = page.locator(".federation-peers");
    const policy = panel.getByRole("group", { name: "Host policy for Juniper build runner" });
    await expect(policy.getByText("Default off")).toBeVisible();
    await expect(policy.getByText("Auto on")).toBeVisible();
    await expect(policy.getByText("The gateway it joined through limits it to Contained", { exact: false })).toBeVisible();
    await expect(panel.getByRole("group", { name: "Host policy for Cedar archive runner" })).toContainText("doesn’t share host policy");
    await expect(policy.locator("button, input, select, [tabindex]")).toHaveCount(0);

    for (const width of [650, 900, 1200, 1440]) {
      await page.setViewportSize({ width, height: 1080 });
      await panel.scrollIntoViewIfNeeded();
      const geometry = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const measured = window.tailscaleAuditFixture!.checkInvariants(".federation-peers");
        return { ...measured, columns: getComputedStyle(document.querySelector(".federation-peers .settings-aboutkv")!).gridTemplateColumns };
      });
      expect(geometry.checkedControls).toBeGreaterThan(0);
      expect(geometry.violations, `${width}px ${theme}`).toEqual([]);
      expect(geometry.columns.split(" ").length).toBe(width === 650 ? 1 : 2);
      const audit = await runAxeAudit(page, ".federation-peers .host-policy");
      expect(audit.violations, `${width}px ${theme}`).toEqual([]);
    }
  });
}
