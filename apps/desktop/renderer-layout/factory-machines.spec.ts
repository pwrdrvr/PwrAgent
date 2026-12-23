import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

const PANEL = "[data-testid='factory-machines-slideover']";

async function audit(page: Page, selector: string, label: string) {
  const result = await page.evaluate(
    ([target, surface]) => window.__factoryMachinesAudit!(target!, surface!),
    [selector, label],
  );
  expect(result.checkedControls, label).toBeGreaterThan(0);
  expect(result.violations, label).toEqual([]);
  // Reviewers can capture each checked state without a second script.
  const captures = process.env.FACTORY_MACHINES_CAPTURES;
  if (captures) await page.screenshot({ path: `${captures}/${label}.png` });
}

for (const theme of ["dark", "light"] as const) {
  for (const width of [420, 1280]) {
    test(`machines view fits and is accessible in every tab (${theme}, ${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`/factory-machines.html?theme=${theme}`);
      await expect(page.getByTestId("factory-machine-studio")).toBeVisible();
      await audit(page, PANEL, `machines-${theme}-${width}`);
      expect((await runAxeAudit(page, PANEL)).violations).toEqual([]);

      await page.getByRole("button", { name: "Change availability of Home Studio" }).click();
      await page.getByRole("radio", { name: "Finish current work" }).click();
      await page.getByRole("button", { name: "Add planned time" }).click();
      await audit(page, PANEL, `availability-${theme}-${width}`);
      expect((await runAxeAudit(page, PANEL)).violations).toEqual([]);

      await page.goto(`/factory-machines.html?theme=${theme}`);
      for (const tab of ["Project workflow", "This machine"]) {
        await page.getByRole("tab", { name: tab }).click();
        await audit(page, PANEL, `${tab.toLowerCase().replaceAll(" ", "-")}-${theme}-${width}`);
        expect((await runAxeAudit(page, PANEL)).violations).toEqual([]);
      }
    });
  }

  test(`held items offer their way out without breaking the row (${theme})`, async ({ page }) => {
    for (const width of [650, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/factory-machines.html?surface=held&theme=${theme}`);
      await page.getByRole("button", { name: "Take over from Travel MacBook: Repair the retry backoff test" }).click();
      await page.getByText("How the machines compared").click();
      await expect(page.getByRole("button", { name: "Run anyway: Bound the session cleanup batch" })).toBeVisible();
      await audit(page, "main", `held-${theme}-${width}`);
    }
    expect((await runAxeAudit(page, "main")).violations).toEqual([]);
  });
}
