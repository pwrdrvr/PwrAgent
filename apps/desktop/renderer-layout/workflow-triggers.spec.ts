import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

test("incoming triggers stay operable at narrow widths in both themes", async ({ page }) => {
  await page.goto("/workflow-receipts.html");
  const activate = async (name: string) => page.getByRole("button", { name, exact: true }).press("Enter");
  await activate("Triggers");
  await activate("Manage signed webhook");
  await expect(page.getByRole("button", { name: "Copy URL" })).toBeVisible();
  await activate("Edit event rules");
  const catalog = page.getByRole("combobox", { name: "Event catalog" });
  await catalog.press("Enter");
  await expect(page.getByRole("option", { name: "github.issue.opened" })).toBeAttached();
  await page.keyboard.press("Escape");
  await expect(catalog).toBeFocused();
  await activate("Add event rule");
  await expect(page.getByRole("switch", { name: "Enable rule 1" })).toBeDisabled();
  await expect(page.getByText(/Catalog events and signed webhooks require/)).toBeVisible();
  await activate("Add payload field");
  await activate("Add header filter");
  await page.getByLabel("Header filter name 1").fill("x-branch");
  await page.getByLabel("Header value for x-branch").fill("main");
  await activate("Add body filter");
  await activate("Try with example");
  await expect(page.getByRole("button", { name: "Test preview" })).toBeVisible();
  const measure = () => page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return window.measureWorkflow();
  });
  for (const theme of ["dark", "light"]) {
    await page.evaluate(value => document.documentElement.setAttribute("data-theme", value), theme);
    for (const width of [420, 650, 960, 1440]) {
      await page.setViewportSize({ width, height: 3600 });
      const { bounds, hits } = await measure();
      expect(bounds.checkedControls).toBeGreaterThan(20);
      expect(hits.checked).toBeGreaterThan(20);
      expect([...bounds.violations, ...hits.violations], theme + " " + width).toEqual([]);
    }
    const { violations } = await runAxeAudit(page, ".wf-incoming");
    expect(violations.map(v => [v.id, v.nodes.map(n => [n.target, n.failureSummary])]), theme).toEqual([]);
  }
  const mutation = await page.addStyleTag({ content: ".wf-incoming button { min-width: 2000px !important }" });
  const { bounds } = await measure();
  await mutation.evaluate(node => { node.parentNode?.removeChild(node); });
  expect(bounds.violations.some(v => v.invariant === "control-clipped" || v.invariant === "no-horizontal-overflow")).toBe(true);
});
