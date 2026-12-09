import { expect, test, type Locator, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { TailscaleFixtureConfig } from "./federation-tailscale-fixture";

const WIDTHS = [650, 900, 1200, 1440] as const;
// The renderer-layout job runs one worker against a 10-minute limit with
// little headroom, so the expensive checks run at the edges only: the full
// two-pass axe audit once per theme at the narrowest width, and the oracle
// at the narrowest and widest. The geometry checks still cover every width.
const AXE_WIDTH = 650;
const EDGE_WIDTHS = [650, 1440] as const;
// Labels every current peer advertises; matched case-insensitively so the
// oracle reads the inline list and the disclosure alike.
const SAMPLE_CAPABILITY_LABELS = ["open a remote workspace", "browse and create threads", "read transcripts"];

async function mount(page: Page, theme: TailscaleFixtureConfig["theme"]) {
  await page.goto("/federation-tailscale.html");
  await page.waitForFunction(() => Boolean(window.tailscaleAuditFixture));
  const config: TailscaleFixtureConfig = { theme, scenario: "peer-capabilities" };
  await page.evaluate(config => window.tailscaleAuditFixture!.mount(config), config);
}

function peerCard(page: Page, label: string): Locator {
  return page.locator(".federation-peers .settings-aboutkv div:has(> dt)")
    .filter({ has: page.locator("dt", { hasText: label }) });
}

async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

type Box = { top: number; bottom: number };
type Anchors = Record<"peerAccess" | "receiverPermissions" | "browse" | "revoke", Box>;

/**
 * A box relative to the card's own top, so a scroll (a click scrolls its
 * target into view) cannot read as movement within the card.
 */
async function cardBox(card: Locator, locator: Locator): Promise<Box> {
  const [cardRect, rect] = [await card.boundingBox(), await locator.boundingBox()];
  if (!cardRect || !rect) throw new Error("Box is not rendered");
  return { top: rect.y - cardRect.y, bottom: rect.y + rect.height - cardRect.y };
}

async function anchors(card: Locator): Promise<Anchors> {
  return {
    peerAccess: await cardBox(card, card.getByRole("combobox", { name: "Peer access for Juniper build runner" })),
    receiverPermissions: await cardBox(card, card.getByText(/^Remote shells:/)),
    browse: await cardBox(card, card.getByRole("button", { name: "Browse remote threads" })),
    revoke: await cardBox(card, card.getByRole("button", { name: "Revoke", exact: true })),
  };
}

/** Card-relative tops of every painted text run that names a sample capability. */
async function paintedCapabilityTops(card: Locator): Promise<number[]> {
  return card.evaluate((element, samples) => {
    const cardTop = element.getBoundingClientRect().top;
    const tops: number[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.toLowerCase() ?? "";
      for (const sample of samples) {
        const at = text.indexOf(sample);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + sample.length);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) tops.push(rect.top - cardTop);
      }
    }
    return tops;
  }, SAMPLE_CAPABILITY_LABELS);
}

async function expectCapabilitiesBelowControls(card: Locator, label: string, minimumPainted: number) {
  const lowestAnchor = Math.max(...Object.values(await anchors(card)).map(anchor => anchor.bottom));
  const tops = await paintedCapabilityTops(card);
  // Hidden labels paint nothing; an empty check would pass vacuously.
  expect(tops.length, `${label}: painted capability labels`).toBeGreaterThanOrEqual(minimumPainted);
  for (const top of tops) {
    expect(top, `${label}: a capability label paints above the peer's controls`).toBeGreaterThanOrEqual(lowestAnchor);
  }
}

test("A peer's capability list never paints above its access, permissions, or actions", async ({ page }) => {
  await mount(page, "light");
  const card = peerCard(page, "Juniper build runner");
  // The code before the disclosure painted the list inline, so the toggle is optional here.
  const toggle = card.locator(".federation-peer-capabilities__toggle");
  for (const width of EDGE_WIDTHS) {
    await page.setViewportSize({ width, height: 1080 });
    await settle(page);
    const hasToggle = await toggle.count() > 0;
    await expectCapabilitiesBelowControls(card, `${width}px as rendered`, hasToggle ? 0 : SAMPLE_CAPABILITY_LABELS.length);
    if (!hasToggle) continue;
    await toggle.click();
    await settle(page);
    await expectCapabilitiesBelowControls(card, `${width}px opened`, SAMPLE_CAPABILITY_LABELS.length);
    await toggle.click();
  }
});

for (const theme of ["light", "dark"] as const) {
  test(`Peer capabilities stay behind a disclosure that moves nothing in ${theme} theme`, async ({ page }) => {
    await mount(page, theme);
    const panel = page.locator(".federation-peers");
    const card = peerCard(page, "Juniper build runner");
    const toggle = card.getByRole("button", { name: /^Capabilities/ });
    // A hidden list leaves the accessibility tree, so find it by class while closed.
    const list = card.locator(".federation-peer-capabilities__list");

    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toHaveAccessibleName(/^Capabilities \d+ remote actions$/);
    await expect(toggle).toHaveAttribute("aria-controls", await list.getAttribute("id") ?? "missing");
    await expect(list).toBeHidden();
    // The raw wire count no longer competes with the action count.
    await expect(card.getByText(/\d+ capabilities/)).toHaveCount(0);

    // Geometry does not depend on the theme, so the width sweep runs in Light
    // and Dark checks the narrowest width, where axe measures its contrast.
    for (const width of theme === "light" ? WIDTHS : [AXE_WIDTH]) {
      await page.setViewportSize({ width, height: 1080 });
      await panel.scrollIntoViewIfNeeded();
      await settle(page);
      const collapsed = await anchors(card);
      const toggleBox = await cardBox(card, toggle);
      for (const anchor of Object.values(collapsed)) {
        expect(anchor.bottom, `${width}px ${theme}: control below the disclosure`).toBeLessThanOrEqual(toggleBox.top);
      }

      await toggle.click();
      await settle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(card.getByRole("list", { name: "Capabilities of Juniper build runner" })).toBeVisible();
      await expect(list.getByRole("listitem").filter({ hasText: /^Open a remote workspace$/ })).toHaveCount(1);
      expect(await anchors(card), `${width}px ${theme}: opening moved a control`).toEqual(collapsed);
      expect((await cardBox(card, list)).top).toBeGreaterThanOrEqual(toggleBox.bottom);
      // The open state holds every control the closed state has, plus the
      // list, so one overflow and hit-test sweep covers both states.
      const openGeometry = await page.evaluate(() => window.tailscaleAuditFixture!.checkInvariants(".federation-peers"));
      expect(openGeometry.checkedControls).toBeGreaterThan(0);
      expect(openGeometry.violations, `${width}px ${theme} open`).toEqual([]);
      if (width === AXE_WIDTH) {
        expect((await runAxeAudit(page, ".federation-peers")).violations, `${width}px ${theme} open`).toEqual([]);
      }

      await toggle.click();
      await expect(list).toBeHidden();
    }
  });
}

test("The disclosure works from the keyboard", async ({ page }) => {
  await mount(page, "dark");
  const card = peerCard(page, "Juniper build runner");
  const toggle = card.getByRole("button", { name: /^Capabilities/ });
  // Tab in from the control before it, so the ring paints as :focus-visible.
  await card.getByRole("button", { name: "Revoke", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(toggle).toBeFocused();
  // The ring's left edge is the tight side, and the 650px card is the narrowest.
  await page.setViewportSize({ width: 650, height: 1080 });
  await settle(page);
  const ring = await page.evaluate(() =>
    window.tailscaleAuditFixture!.checkFocusRing(".federation-peer-capabilities__toggle"));
  expect(ring.violations, `650px focus ring inside ${ring.clipRoot}`).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("Older and negotiation-only peers keep their behavior", async ({ page }) => {
  await mount(page, "light");
  const legacy = peerCard(page, "Cedar archive runner");
  // No remote_window: Browse stays disabled. No receiver permissions: no claim.
  await expect(legacy.getByRole("button", { name: "Browse remote threads" })).toBeDisabled();
  await expect(legacy.getByText(/^Remote shells:/)).toHaveCount(0);
  await expect(legacy.getByRole("button", { name: /^Capabilities/ })).toHaveAccessibleName("Capabilities 2 remote actions");

  const bare = peerCard(page, "Birch relay");
  await expect(bare.getByText("Capabilities: no remote actions advertised")).toBeVisible();
  await expect(bare.getByRole("button", { name: /^Capabilities/ })).toHaveCount(0);
});

const RECEIVER_PERMISSIONS = {
  // Reports every field this build knows.
  "Juniper build runner": "Remote shells: allowed · Port forwarding: blocked · Incoming files: allowed"
    + " · File pull: allowed · File pull outside thread directories: blocked",
  // Older software omits port forwarding and both file-pull fields.
  "Alder field laptop": "Remote shells: blocked · Port forwarding: unknown · Incoming files: allowed"
    + " · File pull: unknown · File pull outside thread directories: unknown",
} as const;

for (const theme of ["light", "dark"] as const) {
  test(`A peer's celestial icon is a labeled Select and its permissions name file pull in ${theme} theme`, async ({ page }) => {
    await mount(page, theme);
    const panel = page.locator(".federation-peers");
    // The shared Select, never a browser-default control.
    await expect(panel.locator("select")).toHaveCount(0);

    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1080 });
      await settle(page);

      for (const [label, line] of Object.entries(RECEIVER_PERMISSIONS)) {
        const card = peerCard(page, label);
        await expect(card.getByText(/^Remote shells:/), `${width}px ${theme} ${label}`).toHaveText(line);

        const picker = card.getByRole("combobox", { name: `Celestial icon for ${label}` });
        await expect(picker).toBeEnabled();
        // A `has` locator resolves inside each candidate, so it starts from the page.
        const field = card.locator(".settings-field")
          .filter({ has: page.getByRole("combobox", { name: `Celestial icon for ${label}` }) });
        const fieldLabel = field.locator(".settings-field__label").getByText("Celestial icon", { exact: true });
        await expect(fieldLabel).toBeVisible();
        // The visible label sits above or beside the control, inside the card.
        const [cardRect, labelRect, pickerRect] = await Promise.all(
          [card.boundingBox(), fieldLabel.boundingBox(), picker.boundingBox()]);
        if (!cardRect || !labelRect || !pickerRect) throw new Error(`${label}: field is not rendered`);
        expect(labelRect.y, `${width}px ${theme} ${label}: label below its control`).toBeLessThanOrEqual(pickerRect.y);
        expect(pickerRect.x + pickerRect.width, `${width}px ${theme} ${label}: control leaves the card`)
          .toBeLessThanOrEqual(cardRect.x + cardRect.width + 0.5);
      }

      // The chosen icon's full name fits its trigger.
      const juniperPicker = page.getByRole("combobox", { name: "Celestial icon for Juniper build runner" });
      await expect(juniperPicker).toHaveText("Ringed planet");
      const value = juniperPicker.locator(".select-trigger__value");
      expect(await value.evaluate(element => element.scrollWidth <= element.clientWidth),
        `${width}px ${theme}: the icon name truncates`).toBe(true);

      const geometry = await page.evaluate(() => window.tailscaleAuditFixture!.checkInvariants(".federation-peers"));
      expect(geometry.violations, `${width}px ${theme}`).toEqual([]);

      await juniperPicker.click();
      const listbox = page.getByRole("listbox");
      await expect(listbox.getByRole("option")).toHaveText(
        ["Auto", "Sun", "Moon", "Ringed planet", "Steep-ring planet", "Black hole"]);
      await expect(listbox.getByRole("option", { name: "Ringed planet" })).toHaveAttribute("aria-selected", "true");
      const listRect = await listbox.boundingBox();
      if (!listRect) throw new Error("Listbox is not rendered");
      expect(listRect.x).toBeGreaterThanOrEqual(0);
      expect(listRect.x + listRect.width, `${width}px ${theme}: list leaves the window`).toBeLessThanOrEqual(width);
      if (width === AXE_WIDTH) {
        expect((await runAxeAudit(page, ".federation-peers")).violations, `${width}px ${theme}`).toEqual([]);
      }
      await page.keyboard.press("Escape");
      await expect(listbox).toHaveCount(0);
      await expect(juniperPicker).toBeFocused();
    }
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`Failed peer actions show their errors inside that peer's card in ${theme} theme`, async ({ page }) => {
    await page.goto("/federation-tailscale.html");
    await page.waitForFunction(() => Boolean(window.tailscaleAuditFixture));
    const config: TailscaleFixtureConfig = { theme, scenario: "peer-capabilities", failPeerActions: true };
    await page.evaluate(config => window.tailscaleAuditFixture!.mount(config), config);
    await page.setViewportSize({ width: 1440, height: 1080 });
    await settle(page);

    const juniper = peerCard(page, "Juniper build runner");
    await juniper.getByRole("combobox", { name: "Peer access for Juniper build runner" }).click();
    await page.getByRole("option", { name: "Contained" }).click();
    await juniper.getByRole("combobox", { name: "Celestial icon for Juniper build runner" }).click();
    await page.getByRole("option", { name: "Moon" }).click();
    const alder = peerCard(page, "Alder field laptop");
    await alder.getByRole("button", { name: "Revoke", exact: true }).click();
    await alder.getByRole("button", { name: "Confirm revoke" }).click();

    const errors = {
      access: juniper.getByText("The peer did not accept the access change.", { exact: false }),
      icon: juniper.getByText("The icon change did not reach the federation.", { exact: false }),
      revoke: alder.getByText("The revoke did not complete.", { exact: false }),
    };
    for (const error of Object.values(errors)) await expect(error).toBeVisible();
    // Each failure shows once, in its own peer's card; nothing at the top of the page.
    await expect(page.getByRole("alert")).toHaveCount(3);

    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1080 });
      await settle(page);
      for (const [name, error] of Object.entries(errors)) {
        const card = name === "revoke" ? alder : juniper;
        const [cardRect, errorRect] = await Promise.all([card.boundingBox(), error.boundingBox()]);
        if (!cardRect || !errorRect) throw new Error(`${name}: error is not rendered`);
        expect(errorRect.x, `${width}px ${theme} ${name}: error starts left of its card`).toBeGreaterThanOrEqual(cardRect.x - 0.5);
        expect(errorRect.x + errorRect.width, `${width}px ${theme} ${name}: error leaves its card`)
          .toBeLessThanOrEqual(cardRect.x + cardRect.width + 0.5);
      }
      const geometry = await page.evaluate(() => window.tailscaleAuditFixture!.checkInvariants(".federation-peers"));
      expect(geometry.violations, `${width}px ${theme}`).toEqual([]);
      if (EDGE_WIDTHS.includes(width as (typeof EDGE_WIDTHS)[number])) {
        expect((await runAxeAudit(page, ".federation-peers")).violations, `${width}px ${theme}`).toEqual([]);
      }
    }
  });
}
