import { expect, test } from "@playwright/test";

test("opens an isolated app, grants just one call, and retains the transcript result", async ({ page }) => {
  await page.goto("/mcp-app.html");
  await page.getByRole("button", { name: "Open app" }).click();
  const frame = page.frameLocator("iframe");
  await expect(page.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");
  await expect(frame.getByText("3.2.1 writable")).toBeVisible();
  await expect(frame.getByText("Sunny")).toBeVisible();
  await frame.getByRole("button", { name: "Refresh forecast" }).click();
  await page.getByRole("button", { name: "Decline" }).click();
  await expect(frame.getByText("The operator declined this call.")).toBeVisible();
  await frame.getByRole("button").click();
  await expect(page.getByText(/"city": "Oslo"/)).toBeVisible();
  await page.getByRole("button", { name: "Allow once" }).click();
  await expect(frame.getByText("Rain tomorrow")).toBeVisible();
  await page.getByRole("button", { name: "Close app" }).click();
  await expect(page.locator("iframe")).toHaveCount(0);
  await page.goto("/mcp-app.html?offline");
  await page.getByRole("button", { name: "Open app" }).click();
  await expect(page.getByRole("status")).toContainText("Owner disconnected.");
  await expect(page.getByRole("button", { name: "Retry app" })).toBeVisible();
  await expect(page.getByText("Original forecast result")).toBeVisible();
});

test("opens a read-only peer app without advertising or prompting for tool calls", async ({ page }) => {
  await page.goto("/mcp-app.html?readonly");
  await page.getByRole("button", { name: "Open app" }).click();
  const frame = page.frameLocator("iframe");
  await expect(frame.getByText("Sunny")).toBeVisible();
  await frame.getByRole("button", { name: "Refresh forecast" }).click();
  await expect(frame.getByText("This app operation is unavailable.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow once" })).toHaveCount(0);
  await expect(frame.getByText("3.2.1 read-only")).toBeVisible();
  await expect(page.getByText("Original forecast result")).toBeVisible();
});
