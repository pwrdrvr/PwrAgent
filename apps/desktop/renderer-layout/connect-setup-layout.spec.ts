import { expect, test, type Locator, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

/**
 * PwrAgent Connect in Settings, in real Chromium with the real stylesheet:
 * the saved-gateway card in each synthetic state (`?connect=` in
 * settings-nav-fixture.tsx) and the setup wizard while its work runs.
 *
 * The card laws come from `checkConnectLayout`: blocks in a stack keep 8px
 * apart, no text sits within 6px of a control, and nothing overflows. The
 * wizard laws are about movement and reach: what a run reports must be on
 * screen while it runs, and a status update never moves what is already shown.
 */

const card = (page: Page) => page.getByRole("region", { name: "PwrAgent Connect", exact: true });

async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

/** Viewport top of `locator`, after layout settles. */
async function top(locator: Locator) {
  await settle(locator.page());
  return await locator.evaluate(node => node.getBoundingClientRect().top, undefined, { timeout: 5000 });
}

/** Whether `locator` is painted on screen: inside the viewport and hit at its centre, not clipped or covered. */
async function shown(locator: Locator) {
  await settle(locator.page());
  return await locator.evaluate(node => {
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + Math.min(rect.height / 2, 8);
    const hit = document.elementFromPoint(x, y);
    return rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight && Boolean(hit && node.contains(hit));
  });
}

for (const theme of ["dark", "light"] as const) {
  for (const state of ["published", "candidate", "failing", "dns", "partial", "client"]) {
    test(`the ${state} Connect card keeps its blocks apart and text clear of controls (${theme})`, async ({ page }, testInfo) => {
      await page.goto(`/settings-nav.html?pane=federation&sheet=1&connect=${state}&theme=${theme}`);
      const section = card(page);
      await expect(section).toBeVisible();
      if (state === "client") {
        await section.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(section.getByRole("button", { name: "Open the sign-in page again" })).toBeVisible();
      } else {
        await expect(section.getByText(state === "partial" ? /Setup stopped/ : "Gateway setup saved")).toBeVisible();
      }
      await section.evaluate(node => node.setAttribute("data-connect-card", ""));
      for (const width of [1440, 650]) {
        await page.setViewportSize({ width, height: 2600 });
        await settle(page);
        if (state === "published") {
          const copy = section.getByRole("button", { name: /Copy relay grant for iPhone/ });
          await expect(copy).toHaveCount(2);
          for (const button of await copy.all()) {
            await button.focus();
            await expect(button).toBeFocused();
            expect(await shown(button)).toBe(true);
          }
          if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
            await section.locator(".cloudflare-setup:has(.connect-devices)").last().screenshot({
              path: testInfo.outputPath(`relay-grants-${theme}-${width}.png`),
            });
          }
        }
        const layout = await page.evaluate(() => window.checkConnectLayout("[data-connect-card]"));
        expect(layout.violations, `${width}px`).toEqual([]);
        expect(layout.checkedGapPairs).toBeGreaterThan(4);
        expect(layout.checkedClearancePairs).toBeGreaterThan(4);
      }
      const axe = await runAxeAudit(page, "[data-connect-card]");
      expect(axe.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target.join(" ")) }))).toEqual([]);
    });
  }
}

for (const viewport of [{ width: 1440, height: 920 }, { width: 650, height: 640 }]) {
  const at = `${viewport.width}px`;

  test(`Connect pairs desktops with an address and code at ${at}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const section = card(page);
    const checkPairing = async () => {
      await section.getByRole("group", { name: "Computer pairing" }).evaluate(node => node.setAttribute("data-connect-card", ""));
      await settle(page);
      const result = await page.evaluate(() => window.checkConnectLayout("[data-connect-card]"));
      expect(result.checkedGapPairs).toBeGreaterThan(0);
      expect(result.checkedClearancePairs).toBeGreaterThan(0);
      expect(result.violations).toEqual([]);
    };
    const click = (name: string) => section.getByRole("button", { name, exact: true }).click();
    await page.goto("/settings-nav.html?pane=federation&sheet=1&connect=published");
    await click("Pair a computer");
    await expect(section.getByText("ABCD-2345", { exact: true })).toBeVisible();
    await expect(section.getByRole("group", { name: "Computer pairing" }).getByText("wss://studio.example.test", { exact: true })).toBeVisible();
    await expect(section.getByLabel("Cloudflare client transfer password")).toHaveCount(0);
    await expect.poll(() => shown(section.getByRole("button", { name: "Copy pairing code" }))).toBe(true);
    await checkPairing();

    // Show code must reopen Connect even when its section was collapsed.
    const header = section.locator(".settings-section__header-button").first();
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "Show code", exact: true }).click();
    await expect(header).toHaveAttribute("aria-expanded", "true", { timeout: 2000 });
    await expect(section.getByText("ABCD-2345", { exact: true })).toBeVisible();

    await page.goto("/settings-nav.html?pane=federation&sheet=1");
    await click("Connect to a gateway");
    await section.getByLabel("Connect address", { exact: true }).fill("studio.example.test");
    await click("Review address");
    await expect(section.getByText("wss://studio.example.test", { exact: true })).toBeVisible();
    await click("Confirm and sign in");
    await section.getByLabel("Connect pairing code").fill("ABCD-2345");
    await checkPairing();
    await click("Pair this computer");
    await expect(section.getByRole("status", { name: "Cloudflare client connection" })).toContainText("Studio Mac");
  });

  test(`a full invite that needs Access sign-in shows reachable recovery steps at ${at}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.clock.install();
    await page.goto("/federation-tailscale.html");
    await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
    await page.evaluate(() => window.tailscaleAuditFixture!.mount({ theme: "dark", scenario: "pairing-join" }));
    await page.getByRole("button", { name: "Paste a full invite instead" }).click();
    await page.getByLabel("Full invite").fill("pwragent-federation:eyJ2ZXJzaW9uIjoxfQ");
    const footer = page.locator(".guided-setup__footer");
    const before = await top(footer);
    await page.getByRole("button", { name: "Import invite" }).click();
    await expect(page.getByRole("heading", { name: /Connecting to/ })).toBeVisible();
    expect(await top(footer)).toBe(before);
    await page.clock.fastForward(11_000);
    await expect(page.getByRole("heading", { name: "Enrollment pending" })).toBeVisible();
    expect(await top(footer)).toBe(before);
    const recovery = page.getByText(/If this gateway uses Cloudflare Access/);
    await recovery.scrollIntoViewIfNeeded();
    expect(await shown(recovery)).toBe(true);
    const gap = await recovery.evaluate(node =>
      node.nextElementSibling!.getBoundingClientRect().top - node.getBoundingClientRect().bottom);
    expect(gap).toBeGreaterThanOrEqual(8);
    expect(await shown(page.getByRole("button", { name: "Done", exact: true }))).toBe(true);
    const layout = await page.evaluate(() => window.tailscaleAuditFixture!.checkInvariants(".guided-setup"));
    expect(layout.checkedControls).toBeGreaterThan(0);
    expect(layout.violations).toEqual([]);
  });

  test(`Connect keeps the footer steady through browser sign-in and expiry at ${at}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/settings-nav.html?pane=federation&sheet=1&connectProgress=1&holdAuthorization=1");
    await page.getByRole("button", { name: "Set up PwrAgent Connect", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Set up PwrAgent Connect" });
    const footer = dialog.locator(".guided-setup__footer");
    const start = await top(footer);
    const signIn = dialog.getByRole("button", { name: "Sign in with Cloudflare", exact: true });
    await signIn.click();
    const pending = footer.locator(".settings-pending");
    await expect(pending).toBeVisible();
    expect(await shown(pending)).toBe(true);
    expect(await top(footer)).toBe(start);
    await page.evaluate(() => window.finishAuthorization!());
    await expect(dialog.getByRole("alert")).toContainText("expired");
    expect(await shown(dialog.getByRole("alert"))).toBe(true);
    expect(await top(footer)).toBe(start);
    await expect(signIn).toBeEnabled();
  });

  test(`checking the gateway pauses QR pairing without moving Cancel or stealing focus at ${at}`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: 2600 });
    await page.goto("/settings-nav.html?pane=federation&sheet=1&connect=invite");
    const section = card(page);
    const cancel = section.getByRole("button", { name: "Cancel pairing" });
    const check = section.getByRole("button", { name: "Check now" });
    const qr = section.locator(".connect-qr svg");
    await expect(qr).toBeVisible();
    const start = await top(cancel);
    await check.click();
    await expect(qr).toHaveCount(0);
    await expect(cancel).toBeEnabled();
    expect(await top(cancel)).toBe(start);
    await cancel.focus();
    await page.evaluate(() => window.finishCheck!());
    await expect(qr).toBeVisible();
    await expect(cancel).toBeFocused();
    expect(await top(cancel)).toBe(start);
    await check.click();
    await expect(qr).toHaveCount(0);
    await cancel.click();
    await expect(cancel).toHaveCount(0);
    await page.evaluate(() => window.finishCheck!());
    await expect(section.getByRole("button", { name: "Pair iPhone" })).toBeEnabled();
    await expect(qr).toHaveCount(0);
  });

  test(`Connect setup shows a running choice on screen at ${at}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/settings-nav.html?pane=federation&sheet=1&connect=zones&holdZone=1");
    await page.getByRole("button", { name: "Set up PwrAgent Connect", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Set up PwrAgent Connect" });
    await dialog.getByRole("button", { name: "Sign in with Cloudflare", exact: true }).click();
    await dialog.getByRole("button", { name: /team-01\.example\.test/ }).click();
    const pending = dialog.locator(".settings-pending");
    await expect(pending).toContainText("Checking domain");
    expect(await shown(pending)).toBe(true);
    await page.evaluate(() => window.finishZone!());
    await expect(dialog.getByLabel("Gateway hostname")).toBeVisible();
  });

  test(`Connect setup's address step holds still while the allowlist is typed at ${at}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/settings-nav.html?pane=federation&sheet=1&connectProgress=1");
    await page.getByRole("button", { name: "Set up PwrAgent Connect", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Set up PwrAgent Connect" });
    await dialog.getByRole("button", { name: "Sign in with Cloudflare", exact: true }).click();
    const listener = dialog.getByText(/^Listener · /);
    const before = await top(listener);
    await dialog.getByLabel("Who can sign in").fill("test@example.test");
    expect(await top(listener)).toBe(before);
    await dialog.getByLabel("Who can sign in").fill("");
    expect(await top(listener)).toBe(before);
  });

  for (const outcome of ["fails", "succeeds"] as const) {
    test(`Connect setup keeps its progress rows in place when creation ${outcome} at ${at}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto("/settings-nav.html?pane=federation&sheet=1&connectProgress=1");
      await page.getByRole("button", { name: "Set up PwrAgent Connect", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Set up PwrAgent Connect" });
      const click = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
      await click("Sign in with Cloudflare");
      await dialog.getByLabel("Who can sign in").fill("test@example.test");
      await click("Review changes");
      await click("Create in Cloudflare");
      await expect.poll(() => page.evaluate(() => Boolean(window.finishProvision))).toBe(true);
      await page.evaluate(() => {
        window.connectProgress = ["Checking hostname availability", "Creating the gateway credential", "Configuring the tunnel"];
      });
      const rows = ["Checking hostname availability", "Creating the gateway credential"].map(text => dialog.getByText(text, { exact: true }));
      await expect(rows[1]!).toBeVisible();
      const before = await Promise.all(rows.map(top));
      if (outcome === "fails") {
        await page.evaluate(() => window.finishProvision!("Cloudflare refused the DNS record: lab.example.test already has a CNAME (synthetic)."));
        const alert = dialog.getByRole("alert");
        await expect(alert).toBeVisible();
        expect(await shown(alert)).toBe(true);
      } else {
        await page.evaluate(() => window.finishProvision!());
        await expect(dialog.getByRole("button", { name: "Continue to pairing" })).toBeVisible();
      }
      expect(await Promise.all(rows.map(top))).toEqual(before);
      if (outcome === "succeeds") {
        await click("Continue to pairing");
        await click("Pair a computer");
        await expect(dialog.getByText("ABCD-2345", { exact: true })).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Pair iPhone" })).toBeEnabled();
      }
    });
  }
}
