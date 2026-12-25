import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";

declare global {
  interface Window {
    measureReceipts(): {
      bounds: ReturnType<typeof checkNoHorizontalOverflow>;
      hits: ReturnType<typeof checkInteractiveHitTests>;
    };
  }
}

const capture = process.env.PWRAGENT_RECEIPTS_CAPTURE_DIR;

async function measure(page: Page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return window.measureReceipts();
  });
}

async function shoot(page: Page, name: string) {
  if (capture) await page.screenshot({ path: `${capture}/${name}.png`, animations: "disabled" });
}

test("a long to-do card never covers the receipts under the transcript", async ({ page }) => {
  await page.goto("/thread-receipts.html?todo");
  const stack = page.locator(".thread-todo-card");
  const dismiss = page.getByRole("button", { name: "Dismiss setup proposal" });
  await expect(dismiss).toBeVisible();
  for (const [width, height] of [[1200, 340], [1200, 420], [1200, 760], [650, 400], [650, 720]] as const) {
    await page.setViewportSize({ width, height });
    for (const expanded of [false, true]) {
      const more = stack.locator(".thread-todo-card__more").first();
      if (expanded && await more.isVisible()) await more.click();
      const { hits, bounds } = await measure(page);
      await shoot(page, `deck-${width}x${height}${expanded ? "-open" : ""}`);
      expect(hits.checked).toBeGreaterThan(3);
      expect([...hits.violations, ...bounds.violations], `${width}x${height} ${expanded}`).toEqual([]);
      const card = (await stack.boundingBox())!;
      const receipt = (await page.getByRole("article", { name: "Setup proposal" }).boundingBox())!;
      expect(card.y + card.height, `${width}x${height}`).toBeLessThanOrEqual(receipt.y + 1);
      if (expanded && await more.isVisible()) await more.click();
    }
  }
  await page.setViewportSize({ width: 1200, height: 420 });
  await dismiss.click();
  await expect(page.getByRole("article", { name: "Setup proposal" })).toHaveCount(0);
  await page.reload();
  await expect(stack).toBeVisible();
  await expect(page.getByRole("article", { name: "Setup proposal" })).toHaveCount(0);
});

// 200% zoom, a long draft and the delegations list each leave the transcript almost no height.
test("receipt controls stay reachable when the transcript is nearly gone", async ({ page }) => {
  for (const [width, height, reply] of [[1200, 340, 66], [1200, 450, 150], [720, 450, 150], [720, 400, 66]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("/thread-receipts.html?scenario=delegations&todo");
    await page.getByRole("textbox", { name: "Reply" }).evaluate((node, px) => { node.style.height = `${px}px`; }, reply);
    const card = page.getByRole("article", { name: "Setup proposal" });
    const deck = page.locator(".thread-todo-card");
    await expect(card).toBeVisible();
    await expect.poll(async () => {
      const [above, below] = [await deck.boundingBox(), await card.boundingBox()];
      return above!.y + above!.height - below!.y;
    }, { message: `${width}x${height}` }).toBeLessThanOrEqual(1);
    await shoot(page, `short-${width}x${height}`);
    await card.getByRole("button", { name: "Details" }).click({ trial: true, timeout: 2_000 });
    await card.getByRole("button", { name: "Dismiss setup proposal" }).click({ trial: true, timeout: 2_000 });
    // What no longer fits can still be scrolled to.
    await deck.getByRole("button", { name: "Start thread", exact: true }).scrollIntoViewIfNeeded();
    await expect(deck.getByRole("button", { name: "Start thread", exact: true })).toBeInViewport();
  }
});

test("a settled setup takes one line, says what was kept, and covers the Agent it created", async ({ page }) => {
  await page.goto("/thread-receipts.html?details");
  const card = page.getByRole("article", { name: "Setup proposal" });
  await expect(card).toContainText("Rest denied");
  await expect(card).toContainText("The 4 changes you approved earlier were kept.");
  await expect(page.getByRole("region", { name: "Delegations" })).toHaveCount(0);
  await page.getByRole("button", { name: /Setup and delegations/ }).click();
  const history = page.getByRole("region", { name: "Setup and delegation history" });
  await expect(history.getByRole("listitem")).toHaveCount(2);
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    for (const width of [650, 900, 1440]) {
      await page.setViewportSize({ width, height: 620 });
      const { bounds, hits } = await measure(page);
      await shoot(page, `settled-${theme}-${width}`);
      expect(bounds.checkedControls).toBeGreaterThan(1);
      expect([...bounds.violations, ...hits.violations], theme + " " + width).toEqual([]);
      expect((await card.boundingBox())!.height, theme + " " + width).toBeLessThanOrEqual(width === 1440 ? 42 : 68);
    }
    for (const surface of [".persona-inline", ".persona-history"]) {
      const { violations } = await runAxeAudit(page, surface);
      expect(violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), theme + surface).toEqual([]);
    }
  }
  await card.getByRole("button", { name: "Dismiss setup proposal" }).press("Enter");
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Reply" })).toBeFocused();
  await shoot(page, "dismissed-with-history");
  const show = history.getByRole("button", { name: "Show in thread: Setup · orchard" });
  await show.press("Enter");
  await expect(card).toContainText("Rest denied");
  await expect(history.getByRole("button", { name: "Hide from thread: Setup · orchard" })).toBeFocused();
});

test("delegations stay compact, and work that needs a look is never swept away", async ({ page }) => {
  await page.goto("/thread-receipts.html?scenario=delegations&details");
  const list = page.getByRole("region", { name: "Delegations" });
  await expect(list.locator("[data-delegation-row]")).toHaveCount(4);
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    for (const width of [650, 1200]) {
      await page.setViewportSize({ width, height: 900 });
      const { bounds, hits } = await measure(page);
      expect(hits.checked).toBeGreaterThan(5);
      expect([...bounds.violations, ...hits.violations], theme + " " + width).toEqual([]);
      await shoot(page, `delegations-${theme}-${width}`);
    }
  }
  // 200% zoom on a small window. A title shortens before its row grows.
  for (const width of [400, 500]) {
    await page.setViewportSize({ width, height: 900 });
    for (const toggle of await list.locator(".persona-task-toggle").all()) {
      expect((await toggle.boundingBox())!.height, String(width)).toBeLessThanOrEqual(30);
    }
  }
  await page.setViewportSize({ width: 1200, height: 900 });
  await list.getByRole("button", { name: "Dismiss finished" }).press("Enter");
  await expect(list.locator("[data-delegation-row]")).toHaveCount(2);
  await expect(list).toContainText("Draft the announcement");
  await expect(list).toContainText("Couldn’t confirm the result posted here.");
  await expect(list.getByRole("button", { name: "Dismiss Draft the announcement" })).toHaveCount(0);
  await list.getByRole("button", { name: "Dismiss Confirm the signing window" }).press("Enter");
  await expect(list.locator("[data-delegation-row]")).toHaveCount(1);
  await page.reload();
  await expect(list.locator("[data-delegation-row]")).toHaveCount(1);
  await page.getByRole("button", { name: /Setup and delegations/ }).click();
  await page.getByRole("button", { name: "Show in thread: Audit the export format" }).click();
  await expect(list).toContainText("Audit the export format");
});

test("a pending decision has no dismiss control", async ({ page }) => {
  await page.goto("/thread-receipts.html?scenario=pending&todo");
  const card = page.getByRole("article", { name: "Setup proposal" });
  await expect(card.getByRole("button", { name: "Approve" })).toBeEnabled();
  await expect(card.getByRole("button", { name: /Dismiss/ })).toHaveCount(0);
  await expect(card).toContainText("Already applied in v3");
  await shoot(page, "pending");
});

test("remote M4 Mini setup proposals render unambiguous local deadlines across time zones", async ({ browser, baseURL }) => {
  const v1Now = Date.UTC(2026, 11, 22, 21, 25, 40); // 4:25:40 PM EST (14m left on v1)
  const v2Now = Date.UTC(2026, 11, 22, 21, 48, 9);  // 4:48:09 PM EST (15m left on v2)
  const zones = [
    { timezoneId: "America/New_York", v1Date: "Dec 22, 2026", v1Time: "4:39 PM", v2Time: "5:03 PM" },
    { timezoneId: "America/Los_Angeles", v1Date: "Dec 22, 2026", v1Time: "1:39 PM", v2Time: "2:03 PM" },
    { timezoneId: "UTC", v1Date: "Dec 22, 2026", v1Time: "9:39 PM", v2Time: "10:03 PM" },
    { timezoneId: "Asia/Tokyo", v1Date: "Dec 23, 2026", v1Time: "6:39 AM", v2Time: "7:03 AM" },
  ] as const;

  for (const zone of zones) {
    const context = await browser.newContext({
      baseURL,
      locale: "en-US",
      timezoneId: zone.timezoneId,
      viewport: { width: 1200, height: 760 },
    });
    const page = await context.newPage();
    try {
      await page.clock.install({ time: v1Now });
      await page.goto("/thread-receipts.html?scenario=m4-v1-pending");
      const card = page.getByRole("article", { name: "Setup proposal" });
      await expect(card).toContainText("Configure PwrAgent on M4 Mini");
      await expect(card).toContainText("Owner · M4 Mini");
      await expect(card).toContainText(zone.v1Date);
      await expect(card).toContainText(zone.v1Time);
      await expect(card).toContainText("14m left");
      expect(await card.textContent()).not.toMatch(/\b12\/22\/26\b/);

      await page.clock.setFixedTime(v2Now);
      await page.goto("/thread-receipts.html?scenario=m4-v1-expired");
      const expiredCard = page.getByRole("article", { name: "Setup proposal" });
      await expiredCard.getByRole("button", { name: "Details" }).click();
      await expect(expiredCard).toContainText("15-minute review window ended; not dismissed or denied");
      await expect(expiredCard).toContainText("does not approve changes or raise the $0 spending cap");
      await expect(expiredCard.getByRole("button", { name: "Refresh proposal" })).toBeVisible();

      await page.goto("/thread-receipts.html?scenario=m4-v2-refreshed");
      const refreshedCard = page.getByRole("article", { name: "Setup proposal" });
      await expect(refreshedCard).toContainText("v2");
      await expect(refreshedCard).toContainText(zone.v2Time);
      await expect(refreshedCard).toContainText("15m left");
      await expect(refreshedCard).toContainText("does not approve changes or raise the $0 spending cap");

      const { bounds, hits } = await measure(page);
      expect([...bounds.violations, ...hits.violations], zone.timezoneId).toEqual([]);
      const { violations } = await runAxeAudit(page, ".persona-inline");
      expect(violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), zone.timezoneId).toEqual([]);
    } finally {
      await context.close();
    }
  }
});
