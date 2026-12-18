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
    // The page header's Add server opens the inline card and focuses Server.
    await page.locator(".settings-head").getByRole("button", { name: "Add server", exact: true }).click();
    const card = page.getByRole("form", { name: "Add MCP server" });
    await expect(card.getByText("HTTP or local IPC", { exact: true })).toBeVisible();
    const url = card.getByLabel("Server", { exact: true });
    await expect(url).toBeFocused();
    await url.fill("unix:///run/user/1000/example-mcp/server.sock#/mcp");
    // No Check step: the anchored primary is ready as soon as there is an address.
    await expect(card.locator(".settings-mcp-add__primary")).toBeEnabled();
    await url.scrollIntoViewIfNeeded();
    await card.screenshot({ path: test.info().outputPath("mcp-ipc-settings.png") });
  } finally {
    await app.close();
  }
});
