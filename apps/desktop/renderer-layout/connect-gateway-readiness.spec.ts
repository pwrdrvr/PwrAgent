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
      ? [element.textContent?.slice(0, 60) ?? element.tagName] : [];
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
    // Cloudflare Access setup lives inside the PwrAgent Connect card, so it
    // points at the one button instead of numbered steps.
    const phone = connect.getByLabel("iPhone pairing");
    await expect(phone).toContainText("The tunnel and computer federation keep working without them.");
    await expect(phone).toContainText("Choose Repair and pair iPhone under iPhones below.");
    await expect(phone.getByRole("listitem")).toHaveCount(0);
    // The numbered setup steps sit in the collapsed Advanced group.
    await connect.getByText("Advanced · authorization, connector, policies and removal").click();
    await expect(connect.getByText("Needed · iPhone pairing")).toBeVisible();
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
      if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
        await repair.screenshot({ path: testInfo.outputPath(`repair-${state.repair}-${theme}.png`) });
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
    await expect(page.getByLabel("iPhone pairing")).toHaveCount(0);
    await expect(connect.getByRole("note")).toHaveCount(scenario === "mismatch" ? 1 : 0);
    if (scenario === "mismatch") await expect(connect.getByRole("note")).toContainText("Install matching PwrAgent builds");
    if (process.env.PWRAGENT_SCREENSHOT_CAPTURE === "1") {
      await connect.screenshot({ path: testInfo.outputPath(`connect-${scenario}-dark.png`) });
    }
  }
});
