import { expect, test, type Locator, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { TailscaleFixtureConfig } from "./federation-tailscale-fixture";

const WIDTHS = [650, 900, 1200, 1440] as const;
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

type Anchors = Record<"peerAccess" | "receiverPermissions" | "browse" | "revoke", { top: number; bottom: number }>;

async function anchors(card: Locator): Promise<Anchors> {
  const box = async (locator: Locator) => {
    const rect = await locator.boundingBox();
    if (!rect) throw new Error("Anchor is not rendered");
    return { top: rect.y, bottom: rect.y + rect.height };
  };
  return {
    peerAccess: await box(card.getByRole("combobox", { name: "Peer access for Juniper build runner" })),
    receiverPermissions: await box(card.getByText(/^Remote shells:/)),
    browse: await box(card.getByRole("button", { name: "Browse remote threads" })),
    revoke: await box(card.getByRole("button", { name: "Revoke", exact: true })),
  };
}

/** Viewport tops of every painted text run that names a sample capability. */
async function paintedCapabilityTops(card: Locator): Promise<number[]> {
  return card.evaluate((element, samples) => {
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
        if (rect.width > 0 && rect.height > 0) tops.push(rect.top);
      }
    }
    return tops;
  }, SAMPLE_CAPABILITY_LABELS);
}

test("A peer's capability list never paints above its access, permissions, or actions", async ({ page }) => {
  await mount(page, "light");
  const card = peerCard(page, "Juniper build runner");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 1080 });
    await settle(page);
    const placed = await anchors(card);
    const lowestAnchor = Math.max(...Object.values(placed).map(anchor => anchor.bottom));
    for (const top of await paintedCapabilityTops(card)) {
      expect(top, `${width}px: a capability label paints above the peer's controls`).toBeGreaterThanOrEqual(lowestAnchor);
    }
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

    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1080 });
      await panel.scrollIntoViewIfNeeded();
      await settle(page);
      const collapsed = await anchors(card);
      const toggleBox = (await toggle.boundingBox())!;
      for (const anchor of Object.values(collapsed)) {
        expect(anchor.bottom, `${width}px ${theme}: control below the disclosure`).toBeLessThanOrEqual(toggleBox.y);
      }
      const closedGeometry = await page.evaluate(() => window.tailscaleAuditFixture!.checkInvariants(".federation-peers"));
      expect(closedGeometry.violations, `${width}px ${theme} closed`).toEqual([]);
      expect((await runAxeAudit(page, ".federation-peers")).violations, `${width}px ${theme} closed`).toEqual([]);

      await toggle.click();
      await settle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(card.getByRole("list", { name: "Capabilities of Juniper build runner" })).toBeVisible();
      await expect(list.getByRole("listitem").filter({ hasText: /^Open a remote workspace$/ })).toHaveCount(1);
      expect(await anchors(card), `${width}px ${theme}: opening moved a control`).toEqual(collapsed);
      const listBox = (await list.boundingBox())!;
      expect(listBox.y).toBeGreaterThanOrEqual(toggleBox.y + toggleBox.height);
      const openGeometry = await page.evaluate(() => window.tailscaleAuditFixture!.checkInvariants(".federation-peers"));
      expect(openGeometry.checkedControls).toBeGreaterThan(0);
      expect(openGeometry.violations, `${width}px ${theme} open`).toEqual([]);
      expect((await runAxeAudit(page, ".federation-peers")).violations, `${width}px ${theme} open`).toEqual([]);

      await toggle.click();
      await expect(list).toBeHidden();
    }
  });
}

test("The disclosure works from the keyboard", async ({ page }) => {
  await mount(page, "dark");
  const card = peerCard(page, "Juniper build runner");
  const toggle = card.getByRole("button", { name: /^Capabilities/ });
  await toggle.focus();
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
