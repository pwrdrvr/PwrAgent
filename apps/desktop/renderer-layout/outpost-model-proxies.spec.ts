import { expect, test, type Locator, type Page } from "@playwright/test";
import type { TailscaleFixtureConfig } from "./federation-tailscale-fixture";

async function mountProxies(page: Page, theme: TailscaleFixtureConfig["theme"]) {
  await page.goto("/federation-tailscale.html");
  await page.waitForFunction(() => Boolean(window.tailscaleAuditFixture));
  const config: TailscaleFixtureConfig = { theme, scenario: "outpost-proxies" };
  await page.evaluate(config => window.tailscaleAuditFixture!.mount(config), config);
  const section = page.getByRole("region", { name: "Outpost Model Proxies" });
  await section.evaluate((element) => element.setAttribute("data-audit", "outpost-proxies"));
  return section;
}

/** The card's insets, hit tests and overflow, from the fixture's shared checks. */
async function cardViolations(page: Page) {
  const result = await page.evaluate(() => window.tailscaleAuditFixture!.checkInvariants(
    "[data-audit='outpost-proxies']",
  ));
  return result.violations;
}

/** The box of `target` against `.settings-content`'s visible scrollport. */
async function scrollportPlacement(page: Page, target: Locator) {
  const port = (await page.locator(".settings-content").boundingBox())!;
  const box = (await target.boundingBox())!;
  return { top: box.y - port.y, bottom: port.y + port.height - (box.y + box.height) };
}

for (const theme of ["dark", "light"] as const) {
  test(`a saved Outpost proxy keeps its result on screen and inside its card (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    const section = await mountProxies(page, theme);
    await expect(section.getByText("Refuseless", { exact: true })).toBeVisible();

    // At rest the list draws plain rows. The accent-bordered card is the
    // editing drawer, so no idle row wears it.
    await expect.soft(section.locator(".codex-provider-card")).toHaveCount(0);
    expect.soft(await cardViolations(page), "at rest").toEqual([]);

    await section.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(section.locator(".codex-provider-card")).toHaveCount(1);
    await section.getByText("Generate new", { exact: true }).click();
    // Measure the whole form at once: the pinned section header and the
    // pinned Save bar cover whatever scrolls under them by design.
    await page.setViewportSize({ width: 1200, height: 2000 });
    await section.evaluate((element) => element.scrollIntoView({ block: "start" }));
    expect.soft(await cardViolations(page), "editing").toEqual([]);
    await page.setViewportSize({ width: 1200, height: 900 });

    // Save from the bottom of the tall form, where the button sits after the
    // operator scrolls down to it.
    const save = section.getByRole("button", { name: "Save proxy" });
    await save.evaluate((button) => button.scrollIntoView({ block: "end" }));
    await save.click();

    const result = section.getByRole("status").filter({ hasText: "config.toml" });
    await expect(result).toBeVisible();

    // The result lands where the form was and stays in the scrollport; the
    // collapse must not carry the pane down to Recent Federation Activity.
    const placement = await scrollportPlacement(page, result);
    expect.soft(placement.top, "result top is on screen").toBeGreaterThanOrEqual(0);
    expect.soft(placement.bottom, "result bottom is on screen").toBeGreaterThanOrEqual(0);
    // Focus moves into the result rather than dropping to <body> with the
    // unmounted Save button.
    expect.soft(await result.evaluate((element) => element.contains(document.activeElement))).toBe(true);

    // The snippet grows to its lines and never paints over the buttons.
    const copy = result.getByRole("button", { name: "Copy Outpost config" });
    const snippet = result.locator("pre");
    const snippetBox = (await snippet.boundingBox())!;
    const copyBox = (await copy.boundingBox())!;
    expect.soft(snippetBox.y + snippetBox.height, "snippet ends above the buttons").toBeLessThanOrEqual(copyBox.y);
    expect.soft(await snippet.evaluate((pre) => pre.scrollHeight <= pre.clientHeight + 1), "snippet shows every line")
      .toBe(true);
    expect.soft(await cardViolations(page), "after save").toEqual([]);
  });
}

test("entering an existing placeholder drops the snippet for the one it replaced", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  const section = await mountProxies(page, "dark");
  const snippet = section.getByRole("status").filter({ hasText: "config.toml" });

  await section.getByRole("button", { name: "Edit", exact: true }).click();
  await section.getByText("Generate new", { exact: true }).click();
  await section.getByRole("button", { name: "Save proxy" }).click();
  await expect(snippet).toBeVisible();

  // The generated token is replaced, so its snippet would now configure the
  // Outpost with a placeholder the host rejects.
  await section.getByRole("button", { name: "Edit", exact: true }).click();
  await section.getByText("Enter existing", { exact: true }).click();
  await section.getByLabel("Existing placeholder token").fill("ph_aa11bb22cc33dd44ee55ff6677889900");
  await section.getByRole("button", { name: "Save proxy" }).click();
  await expect(section.locator("[data-outpost-proxy-id='refuseless']")).toHaveClass(/outpost-proxy-entry/);
  await expect(snippet).toHaveCount(0);
});

test("cancelling an Outpost proxy edit keeps the proxy on screen and focuses its Edit", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  const section = await mountProxies(page, "dark");
  await section.getByRole("button", { name: "Edit", exact: true }).click();
  // The status line stays with the proxy while it is edited.
  await expect(section.locator(".codex-provider-card .outpost-proxy-entry__status")).toHaveCount(1);
  const cancel = section.getByRole("button", { name: "Cancel" });
  await cancel.evaluate((button) => button.scrollIntoView({ block: "end" }));
  await cancel.click();

  const entry = section.locator("[data-outpost-proxy-id='refuseless']");
  await expect(entry).toHaveClass(/outpost-proxy-entry/);
  const placement = await scrollportPlacement(page, entry);
  expect(placement.top, "entry top is on screen").toBeGreaterThanOrEqual(0);
  expect(placement.bottom, "entry bottom is on screen").toBeGreaterThanOrEqual(0);
  await expect(entry.getByRole("button", { name: "Edit", exact: true })).toBeFocused();
});
