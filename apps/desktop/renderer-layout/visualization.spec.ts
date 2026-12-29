import { expect, test } from "@playwright/test";
import type {} from "./transcript-fixture";

test("inline visualizations stay isolated, interactive and within the transcript", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate(() => window.transcriptLayout.visualization(`
    <div style="height:410px"><button type="button">Add</button><output>0</output></div>
    <script>
      document.querySelector("button").onclick = () => document.querySelector("output").textContent = "1";
    </script>
  `));
  const frame = page.frameLocator("figure iframe");
  await frame.getByRole("button", { name: "Add" }).click();
  await expect(frame.locator("output")).toHaveText("1");
  await expect.poll(async () => (await page.locator("figure iframe").boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(410);
  await expect(page.locator("figure iframe")).toHaveAttribute("sandbox", "allow-scripts");
  for (const [width, theme] of [[320, "dark"], [736, "light"], [1440, "dark"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    const { hits, overflow } = await page.evaluate(async (mode) => {
      document.documentElement.dataset.theme = mode;
      await document.fonts.ready;
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return window.transcriptLayout.visualizationControls();
    }, theme);
    expect(overflow.checkedControls).toBeGreaterThan(0);
    expect([...hits.violations, ...overflow.violations]).toEqual([]);
    await expect(frame.locator("output")).toHaveText("1");
  }
  await page.getByRole("button", { name: /Expand visualization/ }).click();
  await expect(page.getByRole("dialog").locator("iframe")).toBeVisible();
  await page.frameLocator('[role="dialog"] iframe').getByRole("button", { name: "Add" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(frame.locator("output")).toHaveText("1");
  await page.getByRole("button", { name: /Reload visualization/ }).click();
  await expect(frame.locator("output")).toHaveText("0");
});
