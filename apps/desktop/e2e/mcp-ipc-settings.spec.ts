import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

test("MCP server URL form accepts local IPC syntax", async () => {
  const app = await launchElectronApp({
    fixturePath: path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/readme-recents-hero/replay.fixture.json"),
  });
  try {
    const page = app.window;
    await page.getByRole("button", { name: "Open settings", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await nav.getByRole("button", { name: "Plugins & MCPs", exact: true }).click();
    await page.getByRole("button", { name: "Plugin store", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Plugin store" })
      .getByRole("button", { name: "Add server", exact: true })
      .click();
    await expect(page.getByText("HTTP over network or local IPC", { exact: true })).toBeVisible();
    const url = page.getByPlaceholder("https://mcp.example.com/mcp");
    await url.fill("unix:///run/user/1000/example-mcp/server.sock#/mcp");
    await expect(page.getByRole("button", { name: "Check", exact: true })).toBeEnabled();
    await url.scrollIntoViewIfNeeded();
    await page.locator(".settings-mcp-create").screenshot({ path: test.info().outputPath("mcp-ipc-settings.png") });
  } finally {
    await app.close();
  }
});
