import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";

type Measurements = {
  bounds: ReturnType<typeof checkNoHorizontalOverflow>;
  hits: ReturnType<typeof checkInteractiveHitTests>;
};

declare global {
  interface Window {
    measureWorkflow(): Measurements;
  }
}

async function measure(page: Page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return window.measureWorkflow();
  });
}

test("manual preview keeps its controls reachable beside a long revision and a skipped candidate", async ({ page }) => {
  await page.goto("/workflow-receipts.html");
  await page.getByRole("button", { name: "Triggers", exact: true }).click();
  const preview = page.getByRole("button", { name: "Preview manual run" });
  await preview.press("Enter");
  await expect(page.getByText("1. primary · Skipped")).toBeVisible();
  await expect(page.getByText("2. backup · Selected")).toBeVisible();
  const surface = page.locator("section").filter({ has: page.getByRole("heading", { name: "Before you run" }) }).last();
  await expect(surface.getByText("b".repeat(64))).toBeVisible();
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => document.documentElement.setAttribute("data-theme", value), theme);
    for (const width of [650, 960, 1440]) {
      await page.setViewportSize({ width, height: 2400 });
      const { bounds, hits } = await measure(page);
      expect(bounds.checkedControls).toBeGreaterThan(5);
      expect(hits.checked).toBeGreaterThan(5);
      expect([...bounds.violations, ...hits.violations], theme + " " + width).toEqual([]);
    }
    const { violations } = await runAxeAudit(page, ".wf");
    expect(violations.map(v => [v.id, v.nodes.map(n => n.target)]), theme).toEqual([]);
  }
  await page.getByRole("button", { name: "Hide preview" }).press("Enter");
  await expect(preview).toBeFocused();
});

test("linked workflow receipts expose the worker, route and prompt at narrow and wide widths", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/workflow-receipts.html");
  await expect(page.getByRole("button", { name: /^review Entry · agent_turn\b/ })).toBeVisible();
  const step = page.locator(".wf-step");
  await expect(step).toBeVisible();
  await step.locator(":scope > summary").press("Enter");
  await step.getByText("Model route · item 1").click();
  await expect(step.getByText("Why this model")).toBeVisible();
  await expect(step.getByText(/review.pull_request · repository/)).toBeVisible();
  await step.getByRole("button", { name: "Open task" }).click();
  await expect(step.getByRole("button", { name: "Refresh status" })).toBeVisible();
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => document.documentElement.setAttribute("data-theme", value), theme);
    for (const width of [650, 960, 1440]) {
      await page.setViewportSize({ width, height: 2400 });
      const { bounds, hits } = await measure(page);
      expect(bounds.checkedLanes).toBeGreaterThan(0);
      expect(bounds.checkedControls).toBeGreaterThan(5);
      expect(hits.checked).toBeGreaterThan(5);
      expect([...bounds.violations, ...hits.violations], theme + " " + width).toEqual([]);
    }
    const { violations } = await runAxeAudit(page, ".wf");
    expect(violations.map(v => [v.id, v.nodes.map(n => [n.target, n.failureSummary])]), theme).toEqual([]);
  }

  // Demonstrate that the bounds check sees a clipped control in this receipt.
  const mutation = await page.addStyleTag({ content: ".wf-step button { min-width: 2000px !important }" });
  const { bounds } = await measure(page);
  await mutation.evaluate(node => { node.parentNode?.removeChild(node); });
  expect(errors).toEqual([]);
  expect(bounds.violations.some(v => v.invariant === "control-clipped" || v.invariant === "no-horizontal-overflow")).toBe(true);
});
