import { expect, test, type Locator, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { TailscaleFixtureConfig } from "./federation-tailscale-fixture";

async function mountProxies(
  page: Page,
  theme: TailscaleFixtureConfig["theme"],
  scenario: TailscaleFixtureConfig["scenario"] = "outpost-proxies",
) {
  await page.goto("/federation-tailscale.html");
  await page.waitForFunction(() => Boolean(window.tailscaleAuditFixture));
  const config: TailscaleFixtureConfig = { theme, scenario };
  await page.evaluate(config => window.tailscaleAuditFixture!.mount(config), config);
  const section = page.getByRole("region", { name: "Outpost model access" });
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

type Rect = { top: number; bottom: number; left: number; right: number };

/** Each diagnostic row's box, its text boxes and its action buttons. */
async function diagnosticRows(section: Locator) {
  return section.locator("[data-outpost-diagnostic]").evaluateAll((rows) => rows.map((row) => {
    const rect = (element: Element): Rect => {
      const { top, bottom, left, right } = element.getBoundingClientRect();
      return { top, bottom, left, right };
    };
    return {
      code: row.getAttribute("data-outpost-diagnostic"),
      error: row.classList.contains("outpost-proxy-diagnostic--error"),
      row: rect(row),
      title: rect(row.querySelector(".outpost-proxy-diagnostic__title")!),
      details: [...row.querySelectorAll(".outpost-proxy-diagnostic__detail")].map(rect),
      actions: [...row.querySelectorAll(".outpost-proxy-diagnostic__actions .button")].map(rect),
    };
  }));
}

const overlaps = (a: Rect, b: Rect) =>
  a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

for (const theme of ["dark", "light"] as const) {
  test(`Outpost setup diagnostics read as one list: errors first, actions beside their text (${theme})`, async ({ page }) => {
    for (const width of [650, 1200]) {
      await page.setViewportSize({ width, height: 1800 });
      const section = await mountProxies(page, theme, "outpost-diagnostics");
      // The card's own header pins at the top; start the card there so nothing
      // in the list sits under it.
      await section.evaluate((element) => element.scrollIntoView({ block: "start" }));
      const rows = await diagnosticRows(section);
      expect(rows.map((row) => row.code), `${width}px`).toEqual([
        "unmatched_placeholder_rejection",
        "outpost_outdated",
        "provider_id_conflict",
        "outpost_outdated",
      ]);
      expect.soft(rows.map((row) => row.error), `${width}px errors lead`).toEqual([true, true, true, false]);
      for (const row of rows) {
        // The detail follows its title directly; an action never pushes it down.
        expect.soft(row.details[0]!.top - row.title.bottom, `${width}px ${row.code} title→detail`).toBeLessThanOrEqual(4);
        for (const action of row.actions) {
          expect.soft(action.left >= row.row.left && action.right <= row.row.right
            && action.top >= row.row.top && action.bottom <= row.row.bottom, `${width}px ${row.code} action inside row`)
            .toBe(true);
          for (const text of [row.title, ...row.details]) {
            expect.soft(overlaps(action, text), `${width}px ${row.code} action clear of text`).toBe(false);
          }
        }
      }
      // One finding is said once: the proxy's own line names the conflict
      // briefly and leaves the fix to the list.
      await expect.soft(section.locator(".outpost-proxy-entry__status[role='alert']")).toHaveCount(0);
      expect.soft(await cardViolations(page), `${width}px`).toEqual([]);
      if (width === 650) {
        expect((await runAxeAudit(page, "[data-audit='outpost-proxies']")).violations, `${width}px ${theme}`).toEqual([]);
      }
    }
  });
}

test("Switch to Dual mode asks first, from the keyboard, and Cancel hands focus back", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 1600 });
  const section = await mountProxies(page, "dark", "outpost-diagnostics-client");
  const row = section.locator("[data-outpost-diagnostic='client_mode_topology']");
  const switchButton = row.getByRole("button", { name: "Switch to Dual mode" });
  await switchButton.focus();
  await page.keyboard.press("Enter");

  const confirm = row.getByRole("group", { name: "Confirm Dual mode" });
  await expect(confirm).toContainText("Studio gateway");
  const cancel = confirm.getByRole("button", { name: "Cancel" });
  await expect(cancel).toBeFocused();
  const ring = await page.evaluate(() => window.tailscaleAuditFixture!.checkFocusRing(
    "[data-outpost-diagnostic='client_mode_topology'] .outpost-proxy-diagnostic__confirm .button--secondary",
  ));
  expect.soft(ring.violations).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(confirm).toHaveCount(0);
  await expect(switchButton).toBeFocused();

  // The re-enroll walkthrough waits behind its disclosure.
  const toggle = row.getByRole("button", { name: "How to fix" });
  const steps = row.locator(".outpost-proxy-diagnostic__step-list");
  await expect(steps).toBeHidden();
  await toggle.click();
  await expect(steps).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect.soft(await cardViolations(page), "steps open").toEqual([]);
});

test("Update Outpost reports success in its row and offers no second update", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 1600 });
  const section = await mountProxies(page, "dark", "outpost-diagnostics");
  const row = section.locator("[data-outpost-diagnostic='outpost_outdated']", { hasText: "Juniper build runner" });
  await row.getByRole("button", { name: "Update Outpost" }).click();
  await expect(row.getByRole("status")).toContainText("The Outpost is restarting.");
  await expect(row.getByRole("button")).toHaveCount(0);
  expect.soft(await cardViolations(page), "after update").toEqual([]);
});

test("Import token opens the Migrate form and takes focus to its paste field", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  const section = await mountProxies(page, "dark", "outpost-diagnostics");
  await section.evaluate((element) => element.scrollIntoView({ block: "start" }));
  await section.getByRole("button", { name: "Import token" }).click();
  const input = section.getByLabel("Legacy proxy configuration");
  await expect(input).toBeFocused();
  // On screen and clear of the card's pinned header.
  const header = (await section.locator(".settings-section__header-button").boundingBox())!;
  const placement = await scrollportPlacement(page, input);
  expect.soft(placement.top, "paste field top is on screen").toBeGreaterThanOrEqual(0);
  expect.soft(placement.bottom, "paste field bottom is on screen").toBeGreaterThanOrEqual(0);
  expect.soft((await input.boundingBox())!.y, "below the pinned header").toBeGreaterThanOrEqual(header.y + header.height);
});
