import path from "node:path";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

test("fresh Sandboxer setup offers hosted sign-in without a local CLI", async ({ browserName: _browserName }, testInfo) => {
  const app = await launchElectronApp({
    fixturePath: path.join(import.meta.dirname, "fixtures/smoke/replay.fixture.json"),
  });
  try {
    await app.window.getByRole("button", { name: "Open settings", exact: true }).click();
    await app.window.getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name: "Plugins & MCPs", exact: true }).click();
    // Not signed in, Sandboxer is a one-line suggestion; its full setup opens
    // as a page of the plugin store.
    const suggestion = app.window.locator("article.settings-mcp-row").filter({
      has: app.window.locator(".settings-mcp-row__name", { hasText: /^Sandboxer$/ }),
    });
    await expect(suggestion.getByRole("button", { name: "Connect Sandboxer", exact: true })).toBeVisible();
    await suggestion.getByRole("button", { name: "Set up Sandboxer", exact: true }).click();
    const store = app.window.getByRole("dialog", { name: "Sandboxer" });
    const row = store.locator("article.settings-mcp-row");
    await expect(row.getByRole("button", { name: "Connect Sandboxer", exact: true })).toBeVisible();
    await expect(row).toContainText("separate from your PwrAgent and coding agent accounts");
    await expect(row.getByRole("button", { name: "Get Sandboxer CLI", exact: true })).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Copy setup command", exact: true })).toHaveCount(0);
    await expect(row.getByRole("switch", { name: "Offer Sandboxer to threads", exact: true })).toHaveCount(0);
    const method = row.getByRole("combobox", { name: "Sandboxer connection method", exact: true });
    await expect(method).toHaveAttribute("data-value", "hosted");
    await method.click();
    await expect(app.window.getByRole("option", { name: "Hosted · browser sign-in", exact: true })).toBeVisible();
    await expect(app.window.getByRole("option", { name: "Local CLI · existing login or API key", exact: true })).toBeVisible();
    await method.press("Escape");
    // Only the isolated fixture row; no OAuth flow, operator account or private threads.
    await row.screenshot({ path: testInfo.outputPath("sandboxer-hosted-setup.png") });
  } finally {
    await app.close();
  }
});
