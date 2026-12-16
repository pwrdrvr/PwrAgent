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
  "general", "keyboard", "saved-prompts", "updates", "applications", "network", "plugins",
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
      label: label.querySelector(":scope > .settings-field__title > span")?.textContent ?? "",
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
test("every switch and segmented row ends at its control at each window width, the column stops at 880px, and page headings keep their help readable", async ({ page }) => {
  test.setTimeout(150_000);
  const widestFirst = [...WINDOW_WIDTHS].sort((a, b) => b - a);
  const rows = new Map<number, CompactRow[]>(widestFirst.map((width) => [width, []]));
  const wideColumns: Array<{ pane: string; width: number }> = [];
  const headings: Array<{ pane: string; width: number } & ReturnType<Window["checkSettingsHeading"]>> = [];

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
      headings.push({ pane: id, width, ...await page.evaluate(() => window.checkSettingsHeading(340)) });
    }
  }

  // Soft, so one run reports the column and both widths: these were three
  // tests before they shared the pane loads, and a failure in one must not
  // hide the others.
  expect.soft(wideColumns.length).toBeGreaterThanOrEqual(PANES.length);
  expect.soft(wideColumns.filter((column) => column.width > 880), "columns wider than 880px").toEqual([]);

  // The page heading's help text keeps 340px beside the heading's buttons,
  // or the buttons drop below it. Plugins' four buttons once squeezed it into
  // a column under 300px at the 960px window minimum, and only AI Providers
  // wrapped.
  expect.soft(headings.length).toBe(PANES.length * WINDOW_WIDTHS.length);
  expect.soft(headings.filter((heading) => heading.width === 960 && heading.wrapped).length, "headings wrapped at 960px").toBeGreaterThan(0);
  expect.soft(
    headings.filter((heading) => heading.violations.length).map(({ pane, width, helpWidth, headWidth, violations }) => ({
      pane,
      width,
      helpWidth: Math.round(helpWidth),
      headWidth,
      violations: violations.map((violation) => `${violation.invariant}: ${violation.detail}`),
    })),
    "page headings",
  ).toEqual([]);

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
  const [buttonWidth, rowWidth] = await button.evaluate((element) => [
    element.getBoundingClientRect().width,
    element.closest(".settings-field")!.getBoundingClientRect().width,
  ]);
  expect(buttonWidth).toBeLessThan(rowWidth / 2);
});

// The row grammar: every field names one of three layouts, and each layout
// has one place for its control. A trailing or value row ends at what it
// shows, so the row carries no empty tail; a stacked row starts its control
// under the label. The chrome above the rows says nothing twice: no chip that
// only reads "default", no card eyebrow that repeats the pane's or its group's. A hub index's
// rows keep the card's inset, and a control group keeps its source order.
type FieldLayout = {
  pane: string;
  label: string;
  layouts: string[];
  besideLabel: boolean;
  contentRight: number;
  contentLeft: number;
  fieldRight: number;
  labelLeft: number;
};

async function measureFieldLayouts(page: Page, pane: string): Promise<FieldLayout[]> {
  return page.locator(".settings-content .settings-field").evaluateAll((fields, paneId) => fields.flatMap((field) => {
    const label = field.querySelector(":scope > .settings-field__label");
    const column = field.querySelector(":scope > .settings-field__control");
    const fieldRect = field.getBoundingClientRect();
    if (!label || !column || fieldRect.width === 0) return [];
    const labelRect = label.getBoundingClientRect();
    // What the control column holds: its elements' boxes and its text, not
    // the column itself.
    let contentLeft = Infinity;
    let contentRight = -Infinity;
    const take = (rect: DOMRect) => {
      if (rect.width === 0 || rect.height === 0) return;
      contentLeft = Math.min(contentLeft, rect.left);
      contentRight = Math.max(contentRight, rect.right);
    };
    for (const element of column.querySelectorAll("*")) take(element.getBoundingClientRect());
    const walker = document.createTreeWalker(column, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) take(rect);
    }
    if (contentRight === -Infinity) return [];
    const columnRect = column.getBoundingClientRect();
    return [{
      pane: paneId,
      label: label.querySelector(":scope > .settings-field__title > span")?.textContent
        ?? label.textContent?.trim().slice(0, 40) ?? "",
      layouts: [...field.classList].filter((name) => name.startsWith("settings-field--")),
      besideLabel: columnRect.top < labelRect.bottom - 0.5,
      contentRight,
      contentLeft,
      fieldRight: fieldRect.right - Number.parseFloat(getComputedStyle(field).paddingRight),
      labelLeft: labelRect.left,
    }];
  }), pane);
}

function layoutProblems(fields: FieldLayout[]) {
  return fields.flatMap((field) => {
    const layouts = field.layouts.filter((name) => ["settings-field--trailing", "settings-field--value", "settings-field--stacked"].includes(name));
    if (layouts.length !== 1) return [{ pane: field.pane, label: field.label, problem: `layouts: ${field.layouts.join(" ") || "none"}` }];
    const layout = layouts[0]!.slice("settings-field--".length);
    if (layout === "stacked" || !field.besideLabel) {
      if (field.besideLabel) return [{ pane: field.pane, label: field.label, problem: "stacked control beside the label" }];
      return Math.abs(field.contentLeft - field.labelLeft) <= 1
        ? []
        : [{ pane: field.pane, label: field.label, problem: `${layout} control does not start under the label` }];
    }
    return Math.abs(field.contentRight - field.fieldRight) <= 1
      ? []
      : [{ pane: field.pane, label: field.label, problem: `${layout} row ends ${Math.round(field.fieldRight - field.contentRight)}px short of its edge` }];
  });
}

test("every field row follows its layout, and card chrome says nothing twice", async ({ page }) => {
  test.setTimeout(150_000);
  const problems = new Map<number, ReturnType<typeof layoutProblems>>();
  const counts = new Map<number, number>();
  const repeated: Array<{ pane: string; text: string }> = [];
  for (const width of [...WINDOW_WIDTHS].sort((a, b) => b - a)) {
    await openPane(page, PANES[0], width);
    const found: FieldLayout[] = [];
    for (const id of PANES) {
      await page.evaluate((section) => window.settingsNavFixture!.selectSection(section), id);
      await expect(page.locator(".settings-content .settings-head").first()).toBeVisible();
      // Cards that start collapsed hold rows too.
      const expandAll = page.locator(".settings-content").getByRole("button", { name: "Expand all" });
      if (await expandAll.count() && await expandAll.first().isEnabled()) {
        await expandAll.first().click();
        await page.waitForTimeout(250);
      }
      // So do groups, which Expand all leaves alone.
      const collapsedGroups = page.locator(
        ".settings-content .settings-section-group.settings-panel--is-collapsed > .settings-panel__header",
      );
      while (await collapsedGroups.count()) {
        await collapsedGroups.first().click();
        await page.waitForTimeout(250);
      }
      await settle(page);
      found.push(...await measureFieldLayouts(page, id));
      if (width !== WINDOW_WIDTHS[0]) continue;
      repeated.push(...await page.locator(".settings-content").evaluate((content, paneId) => {
        const label = (element: Element | null | undefined) => element?.textContent?.trim().toLowerCase();
        const paneEyebrow = label(content.querySelector(".settings-head__eyebrow"));
        const chrome = [
          // Neither the pane head's eyebrow nor, inside a group, the group's.
          ...[...content.querySelectorAll(".settings-section__header-main > .eyebrow")]
            .filter((eyebrow) => {
              const group = eyebrow.closest(".settings-panel")?.parentElement?.closest(".settings-section-group");
              const groupEyebrow = label(group?.querySelector(":scope > .settings-panel__header .eyebrow"));
              return [paneEyebrow, groupEyebrow].includes(label(eyebrow));
            })
            .map((eyebrow) => `eyebrow ${eyebrow.textContent}`),
          ...[...content.querySelectorAll(".settings-source, .settings-card__chip")]
            .filter((chip) => chip.textContent?.trim().toLowerCase() === "default")
            .map((chip) => `chip ${chip.textContent}`),
          // A hub index row keeps the card's 18px row inset on both sides.
          ...[...content.querySelectorAll(".settings-section__body .settings-index__row")].filter((row) => {
            const box = row.getBoundingClientRect();
            const card = row.closest(".settings-panel")!.getBoundingClientRect();
            return box.width > 0 && (box.left - card.left < 17 || card.right - box.right < 17);
          }).map((row) => `index row at the card edge ${row.querySelector(".settings-index__name")?.textContent ?? ""}`),
          // A row's own control group (a select and its button, a button and
          // its status) reads in source order; only the pending wrapper puts
          // its indicator first.
          ...[...content.querySelectorAll(".settings-field .settings-control-row:not(.settings-control-row--pending)")]
            .filter((group) => {
              const boxes = [...group.children].map((child) => child.getBoundingClientRect())
                .filter((box) => box.width > 0);
              // On one line (their boxes overlap vertically), each item
              // starts after the one before it.
              return boxes.some((box, index) => index > 0
                && box.top < boxes[index - 1]!.bottom && box.bottom > boxes[index - 1]!.top
                && box.left < boxes[index - 1]!.right - 1);
            })
            .map((group) => `controls out of order ${group.closest(".settings-field")?.querySelector(".settings-field__title > span")?.textContent ?? ""}`),
        ];
        return chrome.map((text) => ({ pane: paneId, text }));
      }, id));
    }
    counts.set(width, found.length);
    problems.set(width, layoutProblems(found));
  }
  for (const [width, count] of counts) {
    // A handful means the panes did not load and every rule passed on nothing.
    expect.soft(count, `field rows at ${width}px`).toBeGreaterThan(150);
    expect.soft(problems.get(width), `field layout problems at ${width}px`).toEqual([]);
  }
  expect.soft(repeated, "repeated card chrome").toEqual([]);
});

// A value row draws its value in the row's secondary color, but a warning
// value (a setting that is on and never loaded) keeps the warning color.
test("a warning value in a value row keeps its warning color", async ({ page }) => {
  await openPane(page, "general", 1440);
  const [warning, expected] = await page.locator(".settings-content").evaluate((content) => {
    const row = document.createElement("div");
    row.className = "settings-field settings-field--value";
    row.innerHTML = '<div class="settings-field__label"><span class="settings-field__title"><span>Gate</span></span></div>'
      + '<div class="settings-field__control"><span class="settings-field__value settings-field__value--warn">Enabled, not running</span></div>';
    const reference = document.createElement("span");
    reference.style.color = "var(--status-warning-text)";
    content.append(row, reference);
    return [
      getComputedStyle(row.querySelector(".settings-field__value--warn")!).color,
      getComputedStyle(reference).color,
    ];
  });
  expect(warning).toBe(expected);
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
