import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));

const capture = process.env.PWRAGENT_FACTORY_OWNER_CAPTURE_DIR;

test("manage a role without granting tools or dispatching a worker", async () => {
  const app = await launchElectronApp({
    fixturePath,
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
  });
  try {
    const [page] = await Promise.all([
      app.electronApp.waitForEvent("window"),
      app.window.getByRole("button", { name: "Open automations" }).first().click(),
    ]);
    await expect(page).toHaveURL(/#automations\?/);
    await page.getByRole("navigation", { name: "Automation navigation" })
      .getByRole("button", { name: "Agents", exact: true }).click();
    const panel = page.getByRole("region", { name: "Agents", exact: true });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    await button("Create").click();
    const form = panel.getByRole("form", { name: "Create role" });
    await form.getByLabel("Name", { exact: true }).fill("Fixture reviewer");
    await expect(form.getByLabel("Slug")).toHaveValue("fixture-reviewer");
    await form.getByLabel("Description").fill("Fixture only");
    await button("Create role").click();
    await expect(panel.getByText(/None. Workers can’t call/)).toBeVisible();
    if (capture) await page.screenshot({ path: path.join(capture, "roles.png") });
    await app.electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes("#automations?"))!.setSize(560, 600);
    });
    await button("‹ Agents").click();
    await panel.getByRole("button", { name: /Fixture reviewer/ }).click();
    await expect(button("‹ Agents")).toBeVisible();
    expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    if (capture) await page.screenshot({ path: path.join(capture, "narrow.png") });
    await button("Pause").click();
    await button("Resume").click();
    await button("Duplicate").click();
    await expect(form.getByLabel("Slug")).toHaveValue("fixture-reviewer-copy");
    await form.getByLabel("Slug").fill("fixture-reviewer");
    await expect(button("Create role")).toBeDisabled();
    await button("Cancel").click();
    await button("Discard").click();
    await button("Role actions").click();
    await panel.getByRole("menuitem", { name: "Delete…" }).click();
    await button("Delete").click();
    await expect(panel.getByText("Fixture reviewer", { exact: true })).toHaveCount(0);
  } finally {
    await app.close();
  }
});
