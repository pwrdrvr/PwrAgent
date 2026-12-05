import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../.local/factory-v3-1-screenshots");

for (const theme of ["dark", "light"] as const) {
  test(`Factory v3.1 usability layout & screenshots (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/factory-v3-1.html?theme=${theme}`);

    await expect(page.getByTestId("factory-merge-all")).toContainText("Merge all ready (4)");
    await expect(page.getByTestId("factory-scope")).toContainText("All tracked · 2");
    await expect(page.getByTestId("factory-scope")).toContainText("+3 untracked");
    await expect(page.getByText(/Today \$/)).toHaveCount(0);

    // Select failed Dependabot PR #4255 to inspect CI X icon, Deps / Config chip, Careful · Deps, and unified Overview.
    await page.getByTestId("factory-queue-rail").getByRole("button", { name: /bump react and react-dom/i }).click();
    await expect(page.getByTestId("factory-ci-tile")).toHaveAttribute("data-tone", "bad");
    await expect(page.getByTestId("factory-risk-tile")).toContainText("Careful · Deps");
    await expect(page.getByTestId("factory-decision-card").getByRole("button", { name: "Open thread" })).toHaveCount(0);
    await expect(page.getByTestId("factory-decision-card").getByRole("button", { name: "Close PR" })).toBeVisible();

    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await mkdir(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `queue-${theme}.png`) });
    }

    // Open Honest Project Scope Picker popover.
    await page.getByTestId("factory-scope").click();
    await expect(page.getByTestId("factory-scope-menu")).toBeVisible();
    await expect(page.getByText("In sidebar · not tracked · 3")).toBeVisible();
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `scope-${theme}.png`) });
    }
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("factory-scope-menu")).toHaveCount(0);

    // Open Zero-Ceremony Local-First Autopilot drawer.
    await page.getByTestId("factory-autopilot-pill").click();
    await expect(page.getByTestId("factory-local-autopilot")).toBeVisible();
    await expect(page.getByTestId("factory-policy-source")).toContainText("Profile");
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `autopilot-${theme}.png`) });
    }

    // Navigate to Unified Backlog + Delivery loop.
    await page.getByTestId("factory-local-autopilot").getByRole("button", { name: "Backlog" }).click();
    await expect(page.getByTestId("factory-delivery-loop")).toBeVisible();
    await expect(page.getByText("2 of 2 in pipeline")).toBeVisible();
    await expect(page.getByText("Loop picks this up when a WIP slot opens").first()).toBeVisible();
    if (process.env.FACTORY_V31_SCREENSHOTS === "1") {
      await page.screenshot({ path: resolve(SCREENSHOT_DIR, `backlog-${theme}.png`) });
    }
  });
}
