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
    expect(pageErrors).toEqual([]);
  });
}

test("the floor holds as the draft grows line by line while typing", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 810, { terminalHeight: 300, draftLines: 1, attachments: 3, fit: true });
  await page.evaluate(() => window.columnFit.focus("composer"));
  for (const lines of [2, 4, 6, 8, 10, 12, 8, 4, 1]) {
    await page.evaluate((value) => window.columnFit.setDraftLines(value), lines);
    const layout = await page.evaluate(() => window.columnFit.measure());
    if (layout.fit !== ORDER.composer || (layout.terminal?.height ?? 0) > 141) {
      expect(layout.transcript, `transcript floor at ${lines} lines (fit "${layout.fit}")`)
        .toBeGreaterThanOrEqual(layout.floor - 1);
    }
    expect(layout.composerClipped, `the composer shows all of its box at ${lines} lines`).toBeLessThanOrEqual(1);
  }
  const settled = await page.evaluate(() => window.columnFit.measure());
  expect(settled.fit, "back to one line, the tray and draft come back").not.toContain("draft");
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
