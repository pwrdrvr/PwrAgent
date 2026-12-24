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
