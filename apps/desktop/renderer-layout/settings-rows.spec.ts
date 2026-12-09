import { expect, test, type Page } from "@playwright/test";

// Settings field rows on every pane of the real Settings screen
// (settings-nav-fixture.tsx with `?pane=`), measured in Chromium.
//
// A switch or segmented group used to sit at the start of a column that began
// 244px into the row, with the description wrapped into a 220px strip beside it
// and the rest of the row empty. The rules below are what the trailing row
// promises instead, checked on every field the panes draw rather than on a
// hand-picked sample.

// Every Settings pane, in nav order. Spelled out rather than imported:
// settings-nav.ts pulls brand SVGs the Playwright loader cannot parse. The
// first test below fails when the nav gains a pane this list lacks.
const PANES = [
  "general", "keyboard", "saved-prompts", "updates", "applications", "plugins",
  "agent-presets", "profiles", "models", "pricing", "messaging", "access-control",
  "git", "federation", "worktrees", "environments", "factory", "thread-management",
  "archived", "experimental", "troubleshooting", "about",
] as const;

// The window widths that matter: the main window's minimum, and a wide one.
const WINDOW_WIDTHS = [960, 1440] as const;

// No exemptions: the PwrAgent gateway's master switch moved out of a field row
// into its status strip (McpGatewayStatus), with the switch at the strip's end.
const EXEMPT_LABELS = new Set<string>();

type CompactRow = {
  pane: string;
  label: string;
  kind: "switch" | "segmented";
  fieldRight: number;
  controlLeft: number;
  controlRight: number;
  controlTop: number;
  controlBottom: number;
  labelLeft: number;
  labelRight: number;
  labelTop: number;
  labelBottom: number;
  columnGap: number;
};

async function settle(page: Page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function openPane(page: Page, pane: string, width: number) {
  await page.setViewportSize({ width, height: 1000 });
  // `ghe=1` seeds GitHub Enterprise hosts, so Git draws its host rows too.
  await page.goto(`/settings-nav.html?pane=${pane}&ghe=1`);
  // Not every pane is a section stack (Keyboard, About); its head is common.
  await expect(page.locator(".settings-content .settings-head").first()).toBeVisible();
  await settle(page);
}

// Every visible field whose control is a switch or a segmented group, found by
// role inside the control column (or the pending row wrapping it), not by the
// component that drew it: hand-rolled copies share the markup.
async function measureCompactRows(page: Page, pane: string): Promise<CompactRow[]> {
  return page.locator(".settings-field").evaluateAll((fields, paneId) => fields.flatMap((field) => {
    const label = field.querySelector(":scope > .settings-field__label");
    const column = field.querySelector(":scope > .settings-field__control");
    if (!label || !column) return [];
    // The control may be wrapped: in the pending row, or in an inline action
    // group whose first item is the switch (a host row that once held its
    // account picker and buttons beside the switch).
    const host = column.firstElementChild?.classList.contains("settings-control-row")
      || column.firstElementChild?.classList.contains("settings-inline-actions")
      ? column.firstElementChild
      : column;
    const control = host?.firstElementChild;
    if (!control) return [];
    const role = control.getAttribute("role")
      ?? control.querySelector(":scope > input[role=switch]")?.getAttribute("role");
    const kind = role === "switch" ? "switch" : role === "radiogroup" ? "segmented" : null;
    if (!kind) return [];
    const fieldRect = field.getBoundingClientRect();
    const controlRect = control.getBoundingClientRect();
    const labelRect = label.getBoundingClientRect();
    // A collapsed card keeps its rows in the DOM with no box.
    if (controlRect.width === 0 || controlRect.height === 0) return [];
    const style = getComputedStyle(field);
    return [{
      pane: paneId,
      label: label.firstElementChild?.textContent ?? "",
      kind,
      fieldRight: fieldRect.right - Number.parseFloat(style.paddingRight),
      controlLeft: controlRect.left,
      controlRight: controlRect.right,
      controlTop: controlRect.top,
      controlBottom: controlRect.bottom,
      labelLeft: labelRect.left,
      labelRight: labelRect.right,
      labelTop: labelRect.top,
      labelBottom: labelRect.bottom,
      columnGap: Number.parseFloat(style.columnGap) || 0,
    }];
  }), pane);
}

test("the pane list covers every section in the Settings nav", async ({ page }) => {
  await openPane(page, "general", 1440);
  await expect(page.locator(".settings-nav__row")).toHaveCount(PANES.length);
});

function misplacedRows(rows: CompactRow[]) {
  return rows.flatMap((row) => {
    // A control too wide to sit beside the label wraps under it, at the
    // row's start. That is the only other place it may be.
    if (row.controlTop >= row.labelBottom - 0.5) {
      return Math.abs(row.controlLeft - row.labelLeft) <= 1
        ? []
        : [{ pane: row.pane, label: row.label, problem: "wrapped control is not under the label" }];
    }
    const problems: string[] = [];
    if (Math.abs(row.controlRight - row.fieldRight) > 1) problems.push("control does not end the row");
    // Nothing but the gap between the label and the control.
    if (row.controlLeft - row.labelRight > row.columnGap + 1) problems.push("empty space between label and control");
    const middle = (row.controlTop + row.controlBottom) / 2;
    if (middle < row.labelTop || middle > row.labelBottom) problems.push("control is not beside its label");
    return problems.map((problem) => ({ pane: row.pane, label: row.label, problem }));
  });
}

// One SettingsScreen load, switching panes in-process instead of reloading the
// page and waiting for networkidle 22 times.
test("every switch and segmented row ends at its control at each window width, and the column stops at 880px", async ({ page }) => {
  test.setTimeout(150_000);
  const widestFirst = [...WINDOW_WIDTHS].sort((a, b) => b - a);
  const rows = new Map<number, CompactRow[]>(widestFirst.map((width) => [width, []]));
  const wideColumns: Array<{ pane: string; width: number }> = [];

  await openPane(page, PANES[0], widestFirst[0]!);

  const selectPane = async (id: (typeof PANES)[number]) => {
    await page.evaluate((section) => window.settingsNavFixture!.selectSection(section), id);
    await expect(page.locator(".settings-content .settings-head").first()).toBeVisible();
    if (id === "git") {
      // Wait for the async stub enterprise discovery to populate its row.
      await expect(page.getByText("ghe.design.example")).toBeVisible();
    }
    await settle(page);
  };

  for (const width of widestFirst) {
    if (width !== widestFirst[0]) {
      await page.setViewportSize({ width, height: 1000 });
      await settle(page);
    }
    // Measured at the width it claims, not the load's.
    expect(await page.evaluate(() => window.innerWidth), `${width}px viewport`).toBe(width);

    for (const id of PANES) {
      await selectPane(id);
      if (width === widestFirst[0]) {
        // The widest window is the one whose column the cap has to stop.
        for (const columnWidth of await page.locator(".settings-content > *").evaluateAll(
          (children) => children.map((child) => child.getBoundingClientRect().width),
        )) wideColumns.push({ pane: id, width: columnWidth });
      }
      rows.get(width)!.push(...await measureCompactRows(page, id));
    }
  }

  // Soft, so one run reports the column and both widths: these were three
  // tests before they shared the pane loads, and a failure in one must not
  // hide the others.
  expect.soft(wideColumns.length).toBeGreaterThanOrEqual(PANES.length);
  expect.soft(wideColumns.filter((column) => column.width > 880), "columns wider than 880px").toEqual([]);

  for (const width of widestFirst) {
    const measured = rows.get(width)!.filter((row) => !EXEMPT_LABELS.has(row.label));
    // The fixture draws dozens of these; a handful means the panes did not load
    // and every rule below would pass on nothing.
    expect.soft(measured.filter((row) => row.kind === "switch").length, `switch rows at ${width}px`).toBeGreaterThan(40);
    expect.soft(measured.filter((row) => row.kind === "segmented").length, `segmented rows at ${width}px`).toBeGreaterThan(5);
    // Git's GitHub Enterprise host rows: three saved, one discovered.
    expect.soft(measured.filter((row) => row.pane === "git" && row.label.startsWith("ghe.")).map((row) => row.label).sort(), `enterprise host rows at ${width}px`)
      .toEqual(["ghe.build.example", "ghe.design.example", "ghe.example.com", "ghe.port.example:8443"]);
    expect.soft(misplacedRows(measured), `misplaced rows at ${width}px`).toEqual([]);
  }
});

test("a lone button in a field keeps its own width", async ({ page }) => {
  await openPane(page, "general", 1440);
  const button = page.getByRole("button", { name: "Clear acknowledgment" });
  await expect(button).toBeVisible();
  const [buttonWidth, columnWidth] = await button.evaluate((element) => [
    element.getBoundingClientRect().width,
    element.closest(".settings-field__control")!.getBoundingClientRect().width,
  ]);
  expect(buttonWidth).toBeLessThan(columnWidth / 2);
});

test("hover lifts an off switch's edge and leaves an on switch's accent edge alone", async ({ page }) => {
  await openPane(page, "general", 1440);
  const edge = (switchLocator: ReturnType<Page["locator"]>) => switchLocator.locator(".settings-switch__track")
    .evaluate((track) => getComputedStyle(track).borderTopColor);
  for (const checked of ["true", "false"]) {
    const control = page.locator(`.settings-field [role="switch"][aria-checked="${checked}"]:not([disabled])`).first();
    await expect(control).toBeVisible();
    await page.mouse.move(0, 0);
    const resting = await edge(control);
    await control.hover();
    const hovered = await edge(control);
    if (checked === "true") expect(hovered, "on switch").toBe(resting);
    else expect(hovered, "off switch").not.toBe(resting);
  }
});
