import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// Settings → Federation on the real Settings screen (settings-nav-fixture.tsx,
// `?pane=federation&cloudflare=…`): an older sign-in gateway that runs with no
// account API token loaded. PwrAgent Connect and its Cloudflare Access setup both say
// what still works, and Repair and pair iPhone is the one way on; nothing overflows and
// axe is clean in both themes. `PWRAGENT_SCREENSHOT_CAPTURE=1` keeps a capture
// of each card in the test output directory for review.

const WIDTHS = [960, 1440] as const;
const VIEWPORT_HEIGHT = 4200;

async function openPane(page: Page, query: string) {
  await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
  await page.goto(`/settings-nav.html?pane=federation&${query}`);
  await expect(page.getByRole("region", { name: "PwrAgent Connect" })).toBeVisible();
}

async function overflowing(page: Page, selector: string) {
  return page.locator(selector).evaluateAll((elements) => elements.flatMap((element) => {
    const box = element.getBoundingClientRect();
    const card = element.closest(".settings-panel")?.getBoundingClientRect();
    return card && (box.left < card.left - 0.5 || box.right > card.right + 0.5)
      ? [{ element: element.className, text: element.textContent?.slice(0, 60), width: box.width, left: box.left, card: card.left }] : [];
  }));
}

for (const theme of ["dark", "light"] as const) {
  test(`an older sign-in gateway offers one Repair and pair iPhone in the Connect card (${theme})`, async ({ page }, testInfo) => {
    await openPane(page, `theme=${theme}&cloudflare=older`);
    const connect = page.getByRole("region", { name: "PwrAgent Connect" });
    await expect(connect.getByText(/missing the Access application audience and Access team domain/)).toBeVisible();
    const route = connect.getByRole("group", { name: "iPhone route" });
    await expect(route).toContainText("Access values missing");
    await expect(connect.getByRole("button", { name: "Repair and pair iPhone" })).toBeVisible();
    await expect(connect.getByRole("button", { name: "Use protected gateway" })).toHaveCount(0);
    await expect(connect.getByRole("button", { name: "Open Cloudflare Access" })).toHaveCount(0);
    await expect(connect.getByRole("button", { name: "Set up Cloudflare Access" })).toHaveCount(0);
    const readiness = connect.getByRole("status").filter({ hasText: /tunnel and computer federation keep working/ });
    await expect(readiness).toBeVisible();
    await expect(connect.getByText("Gateway connected", { exact: true })).toBeVisible();
    const phone = connect.getByRole("group", { name: "iPhone pairing" });
    await expect(phone.getByRole("button", { name: "Repair and pair iPhone" })).toBeVisible();
    await expect(phone).not.toContainText(/step 2/i);
    await expect(connect.getByRole("button", { name: "Sign in with Cloudflare", exact: true })).toBeVisible();
    const advanced = connect.locator(".cloudflare-setup__advanced");
    await advanced.locator(":scope > summary").click();
    await expect(advanced.getByRole("button", { name: "Sign in with Cloudflare" })).toBeVisible();
    await expect(advanced.getByLabel("Cloudflare setup API token")).toBeHidden();
    // Computer pairing codes stay in their own card.
    await expect(page.getByRole("region", { name: "Pairing", exact: true }).getByText(/iPhone/)).toHaveCount(0);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
      expect(await overflowing(page, ".connect-repair, .connect-route__node, .cloudflare-setup__phone, [role=status], [role=note]"), `${width}px`)
        .toEqual([]);
    }
    await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
    const { violations } = await runAxeAudit(page, ".settings-content");
    expect(violations.map((violation) => ({
      id: violation.id, targets: violation.nodes.map((node) => node.target.join(" ")),
    }))).toEqual([]);
    // The explanations name saved fields, never credentials. (The card's setup
    // form describes service tokens, so check the explanations themselves.)
    for (const explanation of [readiness, route, phone]) {
      expect(await explanation.innerText()).not.toMatch(/secret|cf-access|token id/i);
    }
    if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
      await connect.locator(".connect-repair").screenshot({ path: testInfo.outputPath(`repair-idle-${theme}.png`) });
      await connect.locator(".cloudflare-setup__state").first().screenshot({ path: testInfo.outputPath(`cloudflare-older-${theme}.png`) });
    }
  });
}

test("one repair action reaches the QR without opening Advanced or asking for a token", async ({ page }) => {
  await openPane(page, "theme=dark&cloudflare=older&repair=success");
  await page.setViewportSize({ width: 760, height: 720 });
  const connect = page.getByRole("region", { name: "PwrAgent Connect" });
  await connect.getByRole("button", { name: "Repair and pair iPhone" }).click();
  await expect(connect.locator(".connect-qr svg")).toBeVisible();
  // The repair result should refresh account management without waiting for the five-second poll.
  await expect(connect.getByRole("button", { name: "Sign in with Cloudflare", exact: true })).toHaveCount(0, { timeout: 1500 });
  await expect(connect.getByRole("button", { name: "Check now" })).toBeVisible();
  const copy = connect.getByRole("button", { name: "Copy pairing link" });
  await expect(connect.locator(".connect-qr")).toBeFocused();
  await expect(connect.locator(".connect-qr svg")).toBeInViewport({ ratio: 1 });
  await expect(copy).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  await expect(copy).toBeFocused();
  await expect(connect.locator(".cloudflare-setup__advanced")).toHaveJSProperty("open", false);
  await expect(connect.getByLabel("Cloudflare setup API token")).toBeHidden();
  await expect(connect.getByRole("switch", { name: "Cloudflare Access for this gateway" })).toBeVisible();
  expect(await overflowing(page, ".connect-gateway :is(.connect-qr, .settings-copyvalue, .settings-switch):visible")).toEqual([]);
});

// Each repair state on the real Settings screen: a step in progress, and
// every stop with only its own way on. Nothing overflows, axe is clean and no
// credential appears.
const REPAIR_STATES = [
  { repair: "sign-in", current: "Sign in to Cloudflare", buttons: ["Cancel"] },
  { repair: "read", current: "Read Access values", buttons: ["Cancel"] },
  { repair: "check", current: "Check Connect", buttons: [] },
  { repair: "account-token", node: "Signed out", buttons: ["Connect with an account token", "Repair again"] },
  { repair: "refused", node: "Read refused", buttons: ["Sign in with Cloudflare instead"] },
  { repair: "no-organization", node: "No organization", buttons: ["Open Zero Trust", "Repair again"] },
  { repair: "unavailable", node: "No answer", buttons: ["Repair again"] },
  { repair: "missing", node: "Values not returned", buttons: ["Repair again"] },
] as const;

for (const theme of ["dark", "light"] as const) {
  test(`Repair and pair iPhone shows each step and stop without overflow (${theme})`, async ({ page }, testInfo) => {
    for (const state of REPAIR_STATES) {
      await openPane(page, `theme=${theme}&cloudflare=older&repair=${state.repair}`);
      const connect = page.getByRole("region", { name: "PwrAgent Connect" });
      await connect.getByRole("button", { name: "Repair and pair iPhone" }).click();
      const repair = connect.locator(".connect-repair");
      if ("current" in state) {
        await expect(repair.getByRole("list", { name: "Repair steps" }).locator("[aria-current=step]")).toContainText(state.current);
        await expect(connect.getByText("iPhones · Repairing")).toBeVisible();
      } else {
        await expect(repair.getByRole("alert")).toBeVisible();
        await expect(connect.getByRole("group", { name: "iPhone route" })).toContainText(state.node);
        await expect(connect.getByText("iPhones · Stopped")).toBeVisible();
      }
      await expect(repair.getByRole("button")).toHaveText([...state.buttons]);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
        expect(await overflowing(page, ".connect-repair, .connect-route__node, .connect-repair__step, .connect-repair button"),
          `${state.repair} ${width}px`).toEqual([]);
      }
      await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
      const { violations } = await runAxeAudit(page, ".settings-content");
      expect(violations.map((violation) => ({
        id: violation.id, targets: violation.nodes.map((node) => node.target.join(" ")),
      })), state.repair).toEqual([]);
      expect(await repair.innerText()).not.toMatch(/secret|cf-access|token id|bearer/i);
      if (state.repair === "account-token") {
        await repair.getByRole("button", { name: "Connect with an account token" }).click();
        const token = connect.getByLabel("Cloudflare setup API token");
        await expect(token).toBeVisible();
        await expect(token).toBeFocused();
      }
      if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
        await repair.screenshot({ path: testInfo.outputPath(`repair-${state.repair}-${theme}.png`) });
      }
    }
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`an expired gateway token offers renewal, not re-pairing (${theme})`, async ({ page }, testInfo) => {
    for (const { query, name } of [
      { query: "cloudflare=expired", name: "Renew and reconnect" },
      { query: "cloudflare=expired&repair=read", name: "Cancel" },
      { query: "cloudflare=expired&repair=renewal", name: "Repair again" },
      { query: "cloudflare=expired&repair=checks", name: "Repair again" },
      { query: "cloudflare=expiring", name: "Renew token" },
    ]) {
      await openPane(page, `theme=${theme}&${query}`);
      const connect = page.getByRole("region", { name: "PwrAgent Connect" });
      if (query.includes("repair=")) await connect.getByRole("button", { name: "Renew and reconnect" }).click();
      const phone = connect.getByRole("group", { name: "iPhone pairing" });
      await expect(phone.getByRole("button", { name })).toBeVisible();
      await expect(phone.getByRole("button", { name: "Repair and pair iPhone" })).toHaveCount(0);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
        expect(await overflowing(page, ".connect-repair, .connect-route__node, .connect-repair__step, [aria-label=\"iPhone pairing\"] :is(p, button):visible"),
          `${query} ${width}px`).toEqual([]);
      }
      await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
      const { violations } = await runAxeAudit(page, ".settings-content");
      expect(violations.map((violation) => ({
        id: violation.id, targets: violation.nodes.map((node) => node.target.join(" ")),
      })), query).toEqual([]);
      if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
        await phone.screenshot({ path: testInfo.outputPath(`${query.replace(/\W+/g, "-")}-${theme}.png`) });
      }
    }
  });
}

test("a refreshed gateway pairs, and a build mismatch is a note beside it", async ({ page }, testInfo) => {
  for (const scenario of ["refreshed", "mismatch"] as const) {
    await openPane(page, `theme=dark&cloudflare=${scenario}`);
    const connect = page.getByRole("region", { name: "PwrAgent Connect" });
    await expect(connect.getByRole("button", { name: "Pair iPhone" })).toBeVisible();
    await expect(connect.getByRole("group", { name: "iPhone route" })).toHaveCount(0);
    await expect(connect.getByRole("button", { name: "Repair and pair iPhone" })).toHaveCount(0);
    await expect(connect.getByRole("note")).toHaveCount(scenario === "mismatch" ? 1 : 0);
    if (scenario === "mismatch") await expect(connect.getByRole("note")).toContainText("Install matching PwrAgent builds");
    if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
      await connect.screenshot({ path: testInfo.outputPath(`connect-${scenario}-dark.png`) });
    }
  }
});

for (const theme of ["dark", "light"] as const) {
  test(`computers whose tokens are due can be renewed one by one (${theme})`, async ({ page }, testInfo) => {
    await openPane(page, `theme=${theme}&connect=tokens`);
    const connect = page.getByRole("region", { name: "PwrAgent Connect" });
    await expect(connect.getByText("Gateway connected", { exact: true })).toBeVisible();
    await expect(connect.getByRole("note").filter({ hasText: /own Cloudflare token expires .* Check now renews it/ })).toBeVisible();
    // Open without a click: the notice that brought the operator here says to renew.
    const rows = connect.locator(".cloudflare-setup__funnel .cloudflare-setup__client");
    await expect(rows).toHaveCount(4);
    const laptop = rows.filter({ hasText: "Travel laptop" });
    await expect(laptop).toContainText(/Expired .*This computer cannot connect/);
    await expect(rows.filter({ hasText: "Build server" })).toContainText("in 9 days");
    await expect(rows.getByRole("button", { name: "Renew token" })).toHaveCount(2);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: VIEWPORT_HEIGHT });
      expect(await overflowing(page, ".cloudflare-setup__client, .cloudflare-setup__client *, .cloudflare-setup__checks"), `${width}px`).toEqual([]);
    }
    const edges = await rows.getByRole("button", { name: "Renew token" }).evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().right));
    expect(new Set(edges.map(Math.round)).size, "Renew lines up between rows").toBe(1);
    await page.setViewportSize({ width: WIDTHS[0], height: VIEWPORT_HEIGHT });
    const { violations } = await runAxeAudit(page, ".settings-content");
    expect(violations.map((violation) => ({
      id: violation.id, targets: violation.nodes.map((node) => node.target.join(" ")),
    }))).toEqual([]);
    if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
      await connect.locator(".cloudflare-setup__state").first().screenshot({ path: testInfo.outputPath(`tokens-card-${theme}.png`) });
      await connect.locator("details", { has: page.getByText("Add a computer or manage clients") }).last().screenshot({ path: testInfo.outputPath(`tokens-clients-${theme}.png`) });
    }
    await laptop.getByRole("button", { name: "Renew token" }).click();
    await expect(connect.getByRole("status").filter({ hasText: /Travel laptop can connect until/ })).toBeVisible();
    await expect(rows.getByRole("button", { name: "Renew token" })).toHaveCount(1);
  });

  test(`the token notice names each computer and fits a narrow window (${theme})`, async ({ page }, testInfo) => {
    await openPane(page, `theme=${theme}&connect=tokens&notice`);
    const notice = page.locator('[data-notice-id="cloudflare-token-expiry"]');
    await expect(notice).toContainText("Travel laptop");
    await expect(notice).toContainText("This gateway");
    for (const width of [650, 960]) {
      await page.setViewportSize({ width, height: 900 });
      const box = (await notice.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(await notice.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    }
    if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
      await notice.screenshot({ path: testInfo.outputPath(`token-notice-${theme}.png`) });
    }
  });
}
