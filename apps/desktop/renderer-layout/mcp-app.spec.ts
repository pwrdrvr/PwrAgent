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

test("routes an app message once with several open views", async ({ page }) => {
  const views = 3;
  await page.goto(`/mcp-app.html?views=${views}`);
  for (let i = 0; i < views; i++) {
    await page.getByRole("button", { name: "Open app" }).first().click();
    await expect(page.frameLocator("iframe").nth(i).getByText("Sunny")).toBeVisible();
  }
  // Count host source lookups for one real ping from each sandbox.
  await page.evaluate(() => {
    const getSource = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "source")!.get!;
    Object.defineProperty(MessageEvent.prototype, "source", { configurable: true, get(this: MessageEvent) {
      if (this.data?.method === "ping") document.body.dataset.lookups = String(Number(document.body.dataset.lookups ?? 0) + 1);
      return getSource.call(this);
    } });
  });
  for (const iframe of page.frames().slice(1)) {
    await iframe.evaluate(() => new Promise<void>(resolve => {
      function receive(event: MessageEvent) {
        if (event.data?.id !== "probe") return;
        window.removeEventListener("message", receive);
        resolve();
      }
      window.addEventListener("message", receive);
      parent.postMessage({ jsonrpc: "2.0", method: "ping", id: "probe" }, "*");
    }));
  }
  expect(await page.locator("body").getAttribute("data-lookups")).toBe(String(views));
});
