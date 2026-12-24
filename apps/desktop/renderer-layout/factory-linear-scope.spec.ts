import { test, expect, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type {} from "./factory-v3-1-fixture";

test("Linear scope pickers stay usable with a whole-team warning at narrow and wide viewports", async ({ page }) => {
  for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/factory-v3-1.html?theme=${theme}&linearScope=1`);
    await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
    const backlog = page.getByTestId("factory-backlog");
    const card = backlog.getByTestId("factory-trackers");
    const linear = card.locator("[data-tracker-source='linear']");
    // The Linear source is the same row shape as every tracker: name, scope, action, then its pickers.
    await expect(linear.locator(".factory-tracker__name")).toHaveText("Linear");
    await expect(linear.getByRole("switch", { name: "Watch Linear" })).toBeChecked();
    const team = linear.getByRole("combobox", { name: "Linear team" });
    const project = linear.getByRole("combobox", { name: "Linear project" });
    await expect(team).toHaveText("AST");
    await expect(project).toHaveText("Whole team");
    await expect(card.getByRole("status")).toContainText("Scoped to whole team AST");
    await page.evaluate(() => window.factoryInvariants!.waitSettled());
    const layout = await page.evaluate(() => window.factoryInvariants!.checkSurface({ surface: "factory-backlog" }));
    expect(layout.stats.checkedControls).toBeGreaterThan(2);
    expect(layout.violations).toEqual([]);

    await card.getByRole("button", { name: "Choose project" }).click();
    const popup = page.getByRole("listbox");
    await expect(popup).toBeVisible();
    const bounds = await popup.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    await expect(project).toBeFocused();
    await project.click();
    await page.getByRole("option", { name: "Aster Web" }).click();
    await expect(project).toHaveText("Aster Web");
    await expect(backlog.getByTestId("factory-delivery-loop").getByRole("button", { name: "Live", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect(card.getByText("Scoped to whole team AST")).toHaveCount(0);
    await backlog.getByRole("tab", { name: "Linear", exact: true }).click();
    await expect(backlog.getByRole("heading", { name: "Connected to AST / Aster Web" })).toBeVisible();
    const repository = backlog.locator(".factory-backlog__scope-row").filter({
      has: page.getByRole("heading", { name: "Connected to AST / Aster Web" }),
    });
    await expect(repository.getByRole("list", { name: "Linear issue counts" })).toContainText("7 in In Progress");
    const axe = await runAxeAudit(page, "[data-testid='factory-backlog']");
    expect(axe.violations.map((v) => ({ id: v.id, selectors: v.nodes.map((node) => node.target) }))).toEqual([]);
  }
});

/**
 * Record every distinct place the open picker and its field take, once a frame,
 * from the picker's first frame until the returned reader runs. Two samples
 * around an action miss a box that moves and comes back, and a picker left
 * behind by a field that moved without it.
 */
async function recordPickerFrames(page: Page) {
  await page.evaluate(() => {
    const place = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return `${x},${y} ${width}x${height}`;
    };
    const frames = { count: 0, places: [] as string[] };
    const sample = () => {
      const picker = document.querySelector(".factory-linear-project-picker");
      const field = document.querySelector("[data-tracker-source='linear'] [aria-label='Linear project']");
      if (picker && field) {
        frames.count += 1;
        const current = `picker ${place(picker)}, field ${place(field)}`;
        if (frames.places.at(-1) !== current) frames.places.push(current);
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    (window as Window & { pickerFrames?: typeof frames }).pickerFrames = frames;
  });
  return () => page.evaluate(() => (
    window as Window & { pickerFrames?: { count: number; places: string[] } }
  ).pickerFrames!);
}

test("past 30 projects, Choose project opens a fixed-size search popover that passes axe", async ({ page }) => {
  for (const [theme, width] of [["dark", 650], ["light", 1440]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/factory-v3-1.html?theme=${theme}&linearScope=many`);
    await page.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
    const card = page.getByTestId("factory-backlog").getByTestId("factory-trackers");
    const project = card.locator("[data-tracker-source='linear']").getByRole("combobox", { name: "Linear project" });
    await expect(project).toHaveText("Whole team");
    await expect(project).toHaveAttribute("aria-haspopup", "dialog");
    // The fixture mounts without the app's font preload. Until the bundled faces
    // land, text wraps in a fallback font and the swap moves the field.
    await page.evaluate(() => window.factoryInvariants!.waitSettled());
    const readPickerFrames = await recordPickerFrames(page);

    await card.getByRole("button", { name: "Choose project" }).click();
    const dialog = page.getByRole("dialog", { name: "Linear project" });
    const search = dialog.getByRole("combobox", { name: "Find a Linear project" });
    await expect(search).toBeFocused();
    const opened = await dialog.boundingBox();
    expect(opened).not.toBeNull();
    expect(opened!.x).toBeGreaterThanOrEqual(0);
    expect(opened!.x + opened!.width).toBeLessThanOrEqual(width);
    expect(opened!.y + opened!.height).toBeLessThanOrEqual(800);
    const axe = await runAxeAudit(page, "[role='dialog']");
    expect(axe.violations.map((v) => ({ id: v.id, selectors: v.nodes.map((node) => node.target) }))).toEqual([]);

    // Only the list changes as the search narrows; the box keeps its size and place.
    for (const query of ["a", "ast-1", "zzz"]) {
      await search.fill(query);
      expect(await dialog.boundingBox()).toEqual(opened);
    }
    await expect(dialog.getByRole("status")).toHaveText("No projects match “zzz”.");
    await page.evaluate(() => window.factoryInvariants!.waitSettled());
    const frames = await readPickerFrames();
    expect(frames.count).toBeGreaterThan(2);
    expect(frames.places).toHaveLength(1);
    const emptyAxe = await runAxeAudit(page, "[role='dialog']");
    expect(emptyAxe.violations.map((v) => ({ id: v.id, selectors: v.nodes.map((node) => node.target) }))).toEqual([]);

    await search.fill("ast-web");
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(project).toBeFocused();
    await expect(project).toHaveText("Aster Web");

    // Typing on the closed field keeps going in the search: the opening key
    // and the ones after it, in order.
    await page.keyboard.type("ar");
    await expect(search).toHaveValue("ar");
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
});
