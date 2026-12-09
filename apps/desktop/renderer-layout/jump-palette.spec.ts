import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/**
 * The jump palette (⌘K) and the inline thread search share one row, and a
 * PR-bearing row carries focusable PR chips. Those rows were `option`s in a
 * `listbox`: an option's children are presentational, so every chip was a
 * nested interactive control (axe `nested-interactive`, WCAG 4.1.2), and a
 * chip moved out of the option broke `aria-required-children` instead. The
 * results are now a `grid` the field steers through aria-activedescendant:
 * each row's title `gridcell` is the active descendant and its chips sit in a
 * sibling `gridcell`, which may hold widgets. Axe runs on both surfaces in
 * both themes, and Tab still reaches the chips.
 */

const SURFACES = [
  { surface: "palette", field: "Jump to thread or project", grid: "Threads and projects" },
  { surface: "picker", field: "Search threads", grid: "Threads" },
] as const;

async function axeViolations(page: Page) {
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return result.violations.map((violation) => ({
    id: violation.id,
    targets: violation.nodes.map((node) => node.target.join(" ")),
  }));
}

for (const { surface, field, grid } of SURFACES) {
  test(`${surface}: PR-bearing rows pass axe WCAG 2.2 AA as a grid in dark and light`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 840 });
    for (const theme of ["dark", "light"] as const) {
      await test.step(theme, async () => {
        await page.goto(`/jump-palette.html?surface=${surface}&theme=${theme}`);
        const results = page.getByRole("grid", { name: grid, exact: true });
        await expect(results).toBeVisible();
        await expect(results.locator('[role="row"] [data-pr-chip]')).toHaveCount(3);
        await expect(page.locator('[role="option"], [role="listbox"]')).toHaveCount(0);

        // The field's active descendant is the selected row's title cell.
        const input = page.getByRole("combobox", { name: field, exact: true });
        await expect(input).toBeFocused();
        await expect(input).toHaveAttribute("aria-haspopup", "grid");
        await expect(input).toHaveAttribute("aria-expanded", "true");
        const gridId = await results.getAttribute("id");
        expect(gridId).toBeTruthy();
        await expect(input).toHaveAttribute("aria-controls", gridId!);
        const activeId = await input.getAttribute("aria-activedescendant");
        const activeCell = page.locator(`[id="${activeId}"]`);
        await expect(activeCell).toHaveAttribute("role", "gridcell");
        // Only the title cell is active, so the rest of the row is its description.
        await expect(activeCell).toHaveAccessibleDescription(/agent\/relay.*Greenhouse/);
        await expect(results.getByRole("row", { selected: true })).toContainText("Relay sensor readings");

        expect(await axeViolations(page), `WCAG 2.2 AA violations (${surface}, ${theme})`).toEqual([]);
      });
    }
  });
}

test("palette: Tab enters the active row's PR chips from the field and returns to it", async ({ page }) => {
  await page.goto("/jump-palette.html?surface=palette");
  const input = page.getByRole("combobox", { name: "Jump to thread or project", exact: true });
  await expect(input).toBeFocused();
  // Move to the two-PR row.
  const selected = page.getByRole("row", { selected: true });
  const rowCount = await page.getByRole("row").count();
  for (let step = 0; step < rowCount; step += 1) {
    if ((await selected.textContent())?.includes("Calibrate the north bed probes")) break;
    await input.press("ArrowDown");
  }
  await expect(selected).toContainText("Calibrate the north bed probes");

  await page.keyboard.press("Tab");
  const first = page.getByRole("button", { name: /^Open example\/greenhouse#4372 / });
  await expect(first).toBeFocused();
  expect(await first.evaluate((chip) => chip.closest('[role="gridcell"]')?.closest('[role="row"]')
    ?.getAttribute("aria-selected"))).toBe("true");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: /^Open example\/greenhouse#4375 / })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("button", { name: /^Open example\/greenhouse#4375 / })).toBeFocused();
});

test("palette: Settings results are grid rows that pass axe in dark and light", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 840 });
  for (const theme of ["dark", "light"] as const) {
    await test.step(theme, async () => {
      await page.goto(`/jump-palette.html?surface=palette&settings=1&theme=${theme}`);
      const input = page.getByRole("combobox", { name: "Jump to thread or project", exact: true });
      await input.fill("theme");
      const results = page.getByRole("grid", { name: "Threads, projects, and settings", exact: true });
      await expect(results.getByRole("row").filter({ hasText: "General" }).first()).toBeVisible();
      // The thread leads; Settings follow under their divider, after it.
      await expect(results.getByRole("row", { selected: true })).toContainText("Match the dashboard to the dark theme");
      await expect(results.locator(".jump-palette__section-divider", { hasText: "Settings" })).toHaveAttribute("aria-hidden", "true");

      // A Settings row's title cell is the active descendant, described by
      // where the setting lives.
      const settingRow = results.getByRole("row").filter({ hasText: "General" }).first();
      const rows = results.getByRole("row");
      const rowCount = await rows.count();
      for (let step = 0; step < rowCount; step += 1) {
        if (await settingRow.getAttribute("aria-selected") === "true") break;
        await input.press("ArrowDown");
      }
      await expect(settingRow).toHaveAttribute("aria-selected", "true");
      const activeCell = page.locator(`[id="${await input.getAttribute("aria-activedescendant")}"]`);
      await expect(activeCell).toHaveAttribute("role", "gridcell");
      await expect(activeCell).toHaveAccessibleDescription(/^General .*Settings$/);

      expect(await axeViolations(page), `WCAG 2.2 AA violations (settings, ${theme})`).toEqual([]);
    });
  }
});

test("palette: a Settings label stays whole until its path has given way, at any width", async ({ page }) => {
  // Long labels beside "Connect … first" reasons and a long path, from the
  // narrowest window to the widest palette. The path is secondary: the label
  // may only clip once the path has no width left, and nothing overflows.
  let squeezed = 0;
  for (const width of [650, 900, 1440]) {
    await test.step(`${width}px`, async () => {
      await page.setViewportSize({ width, height: 840 });
      await page.goto("/jump-palette.html?surface=palette&settings=1&connections=none");
      await page.getByRole("combobox", { name: "Jump to thread or project", exact: true }).fill("sandboxes");
      await expect(page.locator(".jump-palette__row-reason").first()).toHaveText(/first$/);
      await page.evaluate(() => document.fonts.ready);
      const rows = await page.$$eval(".jump-palette__row--setting", (elements) => elements.map((row) => {
        const part = (selector: string) => row.querySelector<HTMLElement>(selector)!;
        const title = part(".jump-palette__row-title");
        const path = part(".jump-palette__row-path");
        const reason = part(".jump-palette__row-reason");
        return {
          label: title.textContent,
          titleClipped: title.scrollWidth > title.clientWidth,
          pathWidth: path.clientWidth,
          pathClipped: path.scrollWidth > path.clientWidth,
          reasonClipped: reason.scrollWidth > reason.clientWidth,
          rowOverflow: row.scrollWidth - row.clientWidth,
        };
      }));
      expect(rows.length, "Settings rows with a reason").toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.titleClipped && row.pathWidth > 0, `${row.label} clipped beside a visible path`).toBe(false);
        expect(row.reasonClipped, `${row.label} reason clipped`).toBe(false);
        expect(row.rowOverflow, `${row.label} overflows its row`).toBeLessThanOrEqual(1);
      }
      squeezed += rows.filter((row) => row.pathClipped).length;
    });
  }
  // The sweep reached widths where the path had to give way.
  expect(squeezed).toBeGreaterThan(0);
});
