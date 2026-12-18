import { expect, test, type Page } from "@playwright/test";
import type { ColumnFitScenario } from "./thread-column-fit-fixture";

type Focus = "composer" | "terminal" | "other";
type Case = {
  name: string;
  windowHeight: number;
  scenario: Omit<ColumnFitScenario, "fit">;
  focus: Focus;
  maximize?: boolean;
};

const ORDER: Record<Focus, string> = {
  composer: "tray draft terminal",
  other: "tray draft terminal",
  terminal: "tray draft peek",
};

const cases: Case[] = [
  {
    name: "an 810px window with a ten-line draft, three images and the terminal keeps a third for the transcript while typing",
    windowHeight: 810,
    scenario: { terminalHeight: 300, draftLines: 10, attachments: 3 },
    focus: "composer",
  },
  {
    name: "a taller terminal with focus in it folds the draft to a peek and keeps its height",
    windowHeight: 810,
    scenario: { terminalHeight: 400, draftLines: 10, attachments: 3 },
    focus: "terminal",
  },
  {
    name: "a tall window that holds everything changes nothing",
    windowHeight: 1200,
    scenario: { terminalHeight: 260, draftLines: 1, attachments: 0 },
    focus: "composer",
  },
  {
    name: "the app's 640px minimum with a 560px terminal and a long draft keeps every part inside the column",
    windowHeight: 640,
    scenario: { terminalHeight: 560, draftLines: 20, attachments: 3 },
    focus: "composer",
  },
  {
    name: "a maximized terminal takes the column and leaves the transcript three lines",
    windowHeight: 810,
    scenario: { terminalHeight: 300, draftLines: 10, attachments: 3 },
    focus: "other",
    maximize: true,
  },
];

async function openFixture(page: Page) {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/thread-column-fit.html");
  await page.waitForFunction(() => Boolean(window.columnFit));
  return pageErrors;
}

/** A settled column does no more work: no fit writes over a dozen frames.
 *  A fit that re-triggers itself (a resize it causes feeding the next run)
 *  shows up here as writes on every frame. */
async function expectIdle(page: Page, label: string) {
  await page.evaluate(() => window.columnFit.takeCounters());
  await page.evaluate(async () => {
    for (let frame = 0; frame < 12; frame += 1) await new Promise(requestAnimationFrame);
  });
  const idle = await page.evaluate(() => window.columnFit.takeCounters());
  expect(idle.columnWrites, `O7 ${label}: a settled column writes nothing`).toBe(0);
}

async function mount(page: Page, windowHeight: number, scenario: ColumnFitScenario) {
  await page.setViewportSize({ width: 1000, height: windowHeight });
  await page.mouse.move(0, 0);
  await page.evaluate((value) => window.columnFit.reset(value), scenario);
  await page.locator(".thread-terminal-panel .xterm-helper-textarea").waitFor({ state: "attached" });
}

for (const { name, windowHeight, scenario, focus, maximize } of cases) {
  test(name, async ({ page }) => {
    const pageErrors = await openFixture(page);
    await mount(page, windowHeight, { ...scenario, fit: true });
    await page.evaluate((target) => window.columnFit.focus(target), focus);
    if (maximize) await page.getByRole("separator", { name: "Resize terminal" }).dblclick();
    const layout = await page.evaluate(() => window.columnFit.measure());
    const terminal = layout.terminal!;
    expect(terminal, "the terminal panel is painted").toBeDefined();

    expect(layout.composerBottom, "O3 the composer ends above the terminal").toBeLessThanOrEqual(terminal.top + 1);
    expect(terminal.bottom, "O3 the terminal ends inside the column").toBeLessThanOrEqual(layout.columnBottom + 1);

    if (maximize) {
      expect(layout.maximized, "O6 the column is marked maximized").toBe(true);
      expect(layout.transcript, "O6 the transcript keeps three lines").toBeCloseTo(layout.lineHeight * 3 + 20, 0);
      expect(terminal.bottom, "O6 the terminal runs to the column's end").toBeCloseTo(layout.columnBottom, 0);
      expect(layout.fit, "O6 the unfocused draft peeks").toContain("peek");
    } else {
      // Short of the floor only when nothing else can give: every step has
      // applied and an unfocused terminal is down to its 140px minimum.
      const exhausted = layout.fit === ORDER[focus]
        && (focus === "terminal" || terminal.height <= 141);
      if (!exhausted) {
        expect(layout.transcript, `O1 the transcript keeps its floor (fit "${layout.fit}")`)
          .toBeGreaterThanOrEqual(layout.floor - 1);
      }
      if (focus === "terminal") {
        expect(layout.fit, "O2 a focused terminal never gives up height").not.toContain("terminal");
        expect(layout.terminalCap, "O2 a focused terminal has no cap").toBe("");
        expect(terminal.height, "O2 a focused terminal keeps its remembered height")
          .toBeCloseTo(scenario.terminalHeight, 0);
      } else {
        expect(layout.fit, "O2 a draft with focus never folds").not.toContain("peek");
      }
    }

    if (layout.fit.includes("peek")) {
      expect(layout.trayHeight, "O4 the peek hides the tray").toBe(0);
      expect(layout.peek, "O4 the pill says what the fold hides").toMatch(/^8 more lines · 3 attachments$/);
    } else {
      expect(layout.peek, "O4 no pill without a peek").toBeNull();
    }

    const short = layout.transcript < 10 * layout.lineHeight;
    expect(layout.short, "O5 a transcript under ten lines is marked short").toBe(short);
    await page.locator(".transcript-message").first().hover();
    const hovered = await page.evaluate(() => window.columnFit.measure());
    if (short) {
      expect(hovered.actionsPosition, "O5 a short transcript's copy row does not pin over its text").toBe("static");
      expect(hovered.scrollBottomCentered, "O5 a short transcript's jump button leaves the reading column").toBe(false);
    } else {
      expect(hovered.actionsPosition, "O5 a tall transcript still pins the copy row").toBe("sticky");
    }
    await expectIdle(page, name);
    expect(pageErrors).toEqual([]);
  });
}

test("the floor holds as the draft grows line by line while typing and never shrinks the box", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 810, { terminalHeight: 260, draftLines: 1, attachments: 0, fit: true });
  await page.evaluate(() => window.columnFit.focus("composer"));
  let previousEditorHeight = 0;
  for (const lines of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15]) {
    await page.evaluate((value) => window.columnFit.setDraftLines(value), lines);
    const layout = await page.evaluate(() => window.columnFit.measure());
    if (layout.fit !== ORDER.composer || (layout.terminal?.height ?? 0) > 141) {
      expect(layout.transcript, `transcript floor at ${lines} lines (fit "${layout.fit}")`)
        .toBeGreaterThanOrEqual(layout.floor - 1);
    }
    expect(layout.composerClipped, `the composer shows all of its box at ${lines} lines`).toBeLessThanOrEqual(1);
    expect(layout.editorHeight, `editor height must never shrink at ${lines} lines (was ${previousEditorHeight})`)
      .toBeGreaterThanOrEqual(previousEditorHeight - 1);
    previousEditorHeight = layout.editorHeight;
  }
  await page.evaluate(() => window.columnFit.setDraftLines(1));
  const settled = await page.evaluate(() => window.columnFit.measure());
  expect(settled.fit, "back to one line, the draft cap comes back off").not.toContain("draft");
  expect(pageErrors).toEqual([]);
});

test("typing more lines or clicking into a scrolled capped draft preserves scrollTop with zero column writes or peek commits", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 810, { terminalHeight: 300, draftLines: 14, attachments: 0, fit: true });
  await page.evaluate(() => window.columnFit.focus("composer"));
  const initial = await page.evaluate(() => window.columnFit.measure());
  expect(initial.fit).toContain("draft");
  expect(initial.draftMaxScrollTop).toBeGreaterThan(40);

  // Scroll to the bottom of the capped draft.
  await page.evaluate((top) => window.columnFit.setDraftScrollTop(top), initial.draftMaxScrollTop);
  const scrolled = await page.evaluate(() => window.columnFit.measure());
  expect(scrolled.draftScrollTop).toBeGreaterThan(40);

  // Focus away (to transcript, not terminal so no peek) and click into the
  // bottom visible line of the scrolled composer.
  await page.evaluate(() => window.columnFit.takeCounters());
  await page.evaluate(() => window.columnFit.focus("other"));
  await page.locator(".composer-tiptap-input__editor p").last().click();
  const afterRefocus = await page.evaluate(() => window.columnFit.measure());
  const refocusWork = await page.evaluate(() => window.columnFit.takeCounters());
  expect(afterRefocus.draftScrollTop, "clicking into the bottom of a scrolled capped draft must not jump to top")
    .toBeCloseTo(scrolled.draftScrollTop, 0);
  expect(refocusWork.columnWrites, "settled refocus performs zero column writes").toBe(0);

  // Add 10 more lines while scrolled at the bottom (simulating Shift+Enter newlines).
  await page.evaluate(() => window.columnFit.takeCounters());
  for (let lines = 15; lines <= 24; lines += 1) {
    await page.evaluate((value) => window.columnFit.setDraftLines(value), lines);
  }
  const afterTyping = await page.evaluate(() => window.columnFit.measure());
  const typingWork = await page.evaluate(() => window.columnFit.takeCounters());
  expect(afterTyping.draftScrollTop, "adding newlines in a capped draft must not reset scrollTop to top")
    .toBeCloseTo(scrolled.draftScrollTop, 0);
  expect(typingWork.columnWrites, "overflowing newlines trigger zero column writes").toBe(0);
  expect(typingWork.commits.peek ?? 0, "overflowing newlines trigger zero ComposerPeekBar renders").toBe(0);
  await expectIdle(page, "after typing in capped draft");
  expect(pageErrors).toEqual([]);
});

test("a resize step re-fits with two column writes, then goes idle", async ({ page }) => {
  // Each frame of a window drag re-fits: the current fit is measured in
  // place, one step lower is probed, and the chosen fit is put back. Writing
  // values that did not change cost a third write (and its mutation) per frame.
  const pageErrors = await openFixture(page);
  await mount(page, 810, { terminalHeight: 300, draftLines: 10, attachments: 3, fit: true });
  await page.evaluate(() => window.columnFit.focus("composer"));
  const settled = await page.evaluate(() => window.columnFit.measure());
  expect(settled.fit, "the drag starts with steps applied").toBe("tray draft");
  for (const height of [808, 806, 808]) {
    await page.evaluate(() => window.columnFit.takeCounters());
    await page.setViewportSize({ width: 1000, height });
    const layout = await page.evaluate(() => window.columnFit.measure());
    const work = await page.evaluate(() => window.columnFit.takeCounters());
    expect(layout.fit, `fit at ${height}px`).toBe("tray draft");
    expect(work.columnWrites, `column writes for the ${height}px step`).toBeLessThanOrEqual(2);
  }
  await expectIdle(page, "after the drag");
  expect(pageErrors).toEqual([]);
});

test("folding and unfolding the draft re-fits in one pass and goes idle", async ({ page }) => {
  // The pill follows the fold through CSS in the same frame, so the fit
  // measures the composer it will paint. When React mounted the pill a frame
  // later, every unfold fitted the column three times (23 column writes);
  // a kept terminal cap is also no longer re-derived from an uncapped column.
  const pageErrors = await openFixture(page);
  await mount(page, 810, { terminalHeight: 400, draftLines: 10, attachments: 3, fit: true });
  await page.evaluate(() => window.columnFit.focus("composer"));
  await page.evaluate(() => window.columnFit.measure());
  for (const [target, fit, budget] of [
    ["terminal", "tray draft peek", 2],
    ["composer", "tray draft terminal", 4],
    ["terminal", "tray draft peek", 2],
    ["composer", "tray draft terminal", 4],
  ] as const) {
    await page.evaluate(() => window.columnFit.takeCounters());
    await page.evaluate((value) => window.columnFit.focus(value), target);
    const layout = await page.evaluate(() => window.columnFit.measure());
    const work = await page.evaluate(() => window.columnFit.takeCounters());
    expect(layout.fit, `fit with focus in the ${target}`).toBe(fit);
    expect(work.columnWrites, `column writes when focus moves to the ${target}`).toBeLessThanOrEqual(budget);
  }
  await expectIdle(page, "after folding");
  expect(pageErrors).toEqual([]);
});

test("the pill's count is right in the frame the peek shows it", async ({ page }) => {
  // While the draft is unfolded the pill holds a placeholder count, and the
  // fit turns `peek` on from an animation-frame callback. A recount left to
  // React's scheduler committed a task later, so the folded draft painted
  // "1 more line" (CI read it from a later rAF callback of the same frame).
  // This observer is created after the pill's, so its callback runs after
  // the pill's recount in the same microtask checkpoint, before any paint.
  const pageErrors = await openFixture(page);
  await mount(page, 810, { terminalHeight: 300, draftLines: 10, attachments: 3, fit: true });
  await page.evaluate(() => window.columnFit.focus("other"));
  const unfolded = await page.evaluate(() => window.columnFit.measure());
  expect(unfolded.fit, "the draft starts unfolded").not.toContain("peek");
  await page.evaluate(() => {
    const column = document.querySelector<HTMLElement>(".thread-view__primary")!;
    const seen: string[] = [];
    const probe = new MutationObserver(() => {
      const fit = (column.getAttribute("data-column-fit") ?? "").split(/\s+/);
      if (!fit.includes("peek")) return;
      seen.push(document.querySelector(".composer__peek-button")?.textContent ?? "(no pill)");
    });
    probe.observe(column, { attributes: true, attributeFilter: ["data-column-fit"] });
    Object.assign(window, { peekProbe: { probe, seen } });
  });
  await page.getByRole("separator", { name: "Resize terminal" }).dblclick();
  const folded = await page.evaluate(() => window.columnFit.measure());
  const seen = await page.evaluate(() => {
    const { probe, seen } = (window as unknown as { peekProbe: { probe: MutationObserver; seen: string[] } }).peekProbe;
    probe.disconnect();
    return seen;
  });
  expect(folded.fit, "the maximized terminal folds the draft").toContain("peek");
  expect(seen.length, "the probe saw the fold").toBeGreaterThan(0);
  for (const label of seen) {
    expect(label, "the pill as the peek turns on").toBe("8 more lines · 3 attachments");
  }
  expect(pageErrors).toEqual([]);
});

test("without the column fit, the same column leaves the transcript under its floor", async ({ page }) => {
  // The negative control: the oracles above have something to catch.
  await openFixture(page);
  await mount(page, 810, { terminalHeight: 300, draftLines: 10, attachments: 3, fit: false });
  await page.evaluate(() => window.columnFit.focus("composer"));
  const layout = await page.evaluate(() => window.columnFit.measure());
  expect(layout.fit).toBe("");
  expect(layout.transcript).toBeLessThan(layout.floor - 1);
});
