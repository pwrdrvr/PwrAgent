import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

declare global {
  interface Window { setupDecisions: unknown[] }
}

// The grouped request in a short thread. The operator must see the field, the reason and the buttons without hunting.
const sizes = [[900, 760], [900, 560], [650, 420], [1200, 340]] as const;

async function open(page: Page, [width, height]: readonly [number, number], query = "") {
  await page.setViewportSize({ width, height });
  await page.goto("/thread-receipts.html?scenario=grouped" + query);
  const card = page.getByRole("article", { name: "Setup proposal" });
  const spending = card.getByRole("region", { name: "Spending" });
  return {
    card, spending,
    approve: card.getByRole("button", { name: "Approve" }),
    review: card.getByRole("button", { name: "Review each" }),
    reason: card.getByRole("status").last(),
    daily: spending.getByRole("textbox", { name: "Daily limit (USD)" }),
    perCall: spending.getByRole("textbox", { name: "Most one call can cost (USD)" }),
    perTurn: spending.getByRole("textbox", { name: /Most one turn can cost/ }),
  };
}

async function selectCosts({ spending, perCall, perTurn }: Awaited<ReturnType<typeof open>>, turn: string) {
  await spending.getByRole("checkbox", { name: "Set a daily limit for this project" }).check();
  await spending.getByRole("checkbox", { name: "Allow decision calls" }).check();
  await perCall.fill("0.03");
  await spending.getByRole("checkbox", { name: /Confirm coding costs/ }).check();
  await perTurn.fill(turn);
}

test.use({ actionTimeout: 5_000 });

for (const size of sizes) {
  test(`an amount over the daily limit is named at the field and at Approve at ${size.join("x")}`, async ({ page }) => {
    const ui = await open(page, size);
    await selectCosts(ui, "35");
    const over = "$35.00 per coding turn exceeds $5.00 per day. Enter $1.24 or less to finish a branch in a day.";
    await expect(ui.approve).toBeDisabled();
    await expect(ui.approve).toHaveAccessibleDescription(over);
    await expect(ui.reason).toHaveText(over);
    await expect(ui.perTurn).toHaveAttribute("aria-invalid", "true");
    await expect(ui.perTurn).toHaveAccessibleDescription(over);
    await expect(ui.spending.getByText(over)).toBeInViewport({ ratio: 1 });

    // From the far end of the card, back to the field by keyboard.
    await ui.card.getByText("Not included").scrollIntoViewIfNeeded();
    await ui.card.getByRole("button", { name: "Go to coding costs" }).press("Enter");
    await expect(ui.perTurn).toBeFocused();
    await expect(ui.perTurn).toBeInViewport({ ratio: 1 });
    await expect(ui.spending.getByText(over)).toBeInViewport({ ratio: 1 });
    await expect(ui.perTurn).toHaveValue("35");
    if (size[1] >= 400) await expect(ui.approve).toBeInViewport({ ratio: 1 });

    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("0.35");
    await expect(ui.perTurn).toHaveAccessibleDescription("Up to $0.35 per coding turn · Covers 14 turns a day");
    await expect(ui.approve).toBeEnabled();
    await ui.approve.press("Enter");
    expect(await page.evaluate(() => window.setupDecisions)).toEqual([expect.objectContaining({
      action: "approve", spending: { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.35 },
    })]);
  });

  test(`Review each moves to the choices it adds at ${size.join("x")}`, async ({ page }) => {
    const { card, review, approve, spending } = await open(page, size);
    const change = (name: string) => card.getByRole("checkbox", { name, exact: true });
    await card.getByText("Not included").scrollIntoViewIfNeeded();
    await expect(review).toHaveAttribute("aria-expanded", "false");
    await review.click();
    await expect(review).toHaveAttribute("aria-expanded", "true");
    await expect(change("tracked")).toBeFocused();
    await expect(change("tracked")).toBeInViewport({ ratio: 1 });
    // A narrow table head takes two lines, which leaves no room for the count in the shortest card.
    if (size[0] > 650) await expect(card.getByText("8 of 8 selected")).toBeInViewport({ ratio: 1 });
    // Tab reaches the next change, and Space clears it.
    await page.keyboard.press("Tab");
    await expect(change("workflowId")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(card.getByText("7 of 8 selected")).toBeVisible();
    await review.press("Enter");
    await expect(review).toHaveAttribute("aria-expanded", "false");
    await expect(review).toBeFocused();
    // What was cleared stays stated once its checkbox is gone.
    await expect(card.locator(".persona-diff").filter({ hasText: "workflowId" })).toContainText("Not selected");

    // A choice left out here can also be what stops the approval.
    await review.press("Enter");
    await change("modelPlan").uncheck();
    await review.press("Enter");
    await spending.getByRole("checkbox", { name: "Set a daily limit for this project" }).check();
    await expect(approve).toHaveAccessibleDescription("Include the reviewed models and decision route.");
    await card.getByRole("button", { name: "Go to changes" }).press("Enter");
    await expect(change("modelPlan")).toBeFocused();
    await expect(change("modelPlan")).toBeInViewport({ ratio: 1 });
  });
}

test("a narrower machine limit is the one the message and the readback use", async ({ page }) => {
  const ui = await open(page, [900, 560], "&machine=3");
  await selectCosts(ui, "4");
  await expect(ui.spending).toContainText("This machine allows $3.00 · $3.00 per day applies");
  await expect(ui.reason).toHaveText("$4.00 per coding turn exceeds $3.00 per day (set by this machine). Enter $0.74 or less to finish a branch in a day.");
  await ui.perTurn.fill("3");
  await expect(ui.approve).toBeEnabled();
  await expect(ui.daily).toHaveValue("5");
});

test("the request keeps its width and contrast while a field is wrong", async ({ page }) => {
  const ui = await open(page, [900, 760]);
  await selectCosts(ui, "35");
  await ui.review.click();
  // Colors are measured at rest, not partway through the switch.
  await page.addStyleTag({ content: "* { transition: none !important; }" });
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    const { violations } = await runAxeAudit(page, ".persona-inline");
    expect(violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), theme).toEqual([]);
  }
  for (const width of [1440, 900, 650, 420]) {
    await page.setViewportSize({ width, height: 760 });
    const { bounds } = await page.evaluate(() => window.measureReceipts());
    expect(bounds.checkedControls, String(width)).toBeGreaterThan(5);
    expect(bounds.violations, String(width)).toEqual([]);
  }
});
