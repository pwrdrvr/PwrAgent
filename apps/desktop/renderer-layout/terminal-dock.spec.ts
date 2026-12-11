import { randomInt } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import fc from "fast-check";
import type { TerminalDockScenario } from "./terminal-dock-fixture";

/**
 * The thread terminal's Right dock in the app shell, on app.css and the real
 * terminal panel. Oracles:
 *   D1 beside a right terminal the chat column keeps at least 400px, or the
 *      terminal fell back to the bottom, and only when no right terminal
 *      could have kept that;
 *   D2 a right terminal never overlaps the chat, the pinned rail panel or the
 *      rail's spine;
 *   D3 xterm's rows and columns match the last size the PTY was sent;
 *   D4 the terminal is never rebuilt: a dock change or fallback moves the
 *      same xterm.
 */

const WINDOW_HEIGHT = 900;
const WIDTHS = [1600, 1500, 1400, 1300, 1200, 1100, 1000, 900];
const CHAT_MIN = 400;
const TERMINAL_MIN = 360;
const SPINE = 48;
const RAIL_FLOOR = 240;
const EPSILON = 0.5;

async function openFixture(page: Page) {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/terminal-dock.html");
  await page.waitForFunction(() => Boolean(window.terminalDock));
  return pageErrors;
}

async function mount(page: Page, width: number, scenario: TerminalDockScenario) {
  await page.setViewportSize({ width, height: WINDOW_HEIGHT });
  await page.evaluate((value) => window.terminalDock.reset(value), scenario);
  await page.locator(".thread-terminal-panel .xterm-helper-textarea").waitFor({ state: "attached" });
  await page.evaluate(() => window.terminalDock.measure());
  expect(await page.evaluate(() => window.terminalDock.tagTerminal()), "xterm drew").toBe(true);
}

type Layout = Awaited<ReturnType<typeof measure>>;

function measure(page: Page) {
  return page.evaluate(() => window.terminalDock.measure());
}

function expectTerminalSized(layout: Layout, label: string) {
  expect(layout.xterm, `${label}: xterm reports its grid`).toBeDefined();
  expect(layout.xterm, `D3 ${label}: xterm's grid matches the PTY`).toEqual(layout.pty);
  expect(layout.sameTerminal, `D4 ${label}: the same xterm, never rebuilt`).toBe(true);
}

function expectDockOracles(layout: Layout, railPinned: boolean, label: string) {
  const terminal = layout.terminal!;
  expect(terminal, `${label}: the terminal is painted`).toBeDefined();
  if (layout.placement.dock === "right") {
    expect(layout.terminalInSide, `${label}: a right terminal sits in the right slot`).toBe(true);
    expect(layout.grip, `${label}: a right terminal's grip is vertical`).toBe("vertical");
    expect(layout.chat.width, `D1 ${label}: the chat keeps ${CHAT_MIN}px`).toBeGreaterThanOrEqual(CHAT_MIN - EPSILON);
    expect(terminal.width, `${label}: the terminal keeps its minimum`).toBeGreaterThanOrEqual(TERMINAL_MIN - EPSILON);
    expect(terminal.left, `D2 ${label}: the terminal starts after the chat`).toBeGreaterThanOrEqual(layout.chat.right - EPSILON);
    expect(terminal.right, `D2 ${label}: the terminal ends before the spine`).toBeLessThanOrEqual(layout.spine.left + EPSILON);
    if (railPinned) {
      expect(layout.railPanel, `${label}: the pinned rail shows its panel`).toBeDefined();
      expect(terminal.right, `D2 ${label}: the terminal ends before the pinned panel`)
        .toBeLessThanOrEqual(layout.railPanel!.left + EPSILON);
      expect(layout.railPanel!.width, `${label}: the pinned panel keeps its floor`)
        .toBeGreaterThanOrEqual(RAIL_FLOOR - EPSILON);
    }
    expect(layout.dockButton?.fellBack, `${label}: no fallback shown`).toBe(false);
  } else {
    expect(layout.placement.fellBack, `${label}: Right set, so the bottom is a fallback`).toBe(true);
    expect(layout.terminalInSide, `${label}: a fallen-back terminal sits under the composer`).toBe(false);
    expect(layout.dockButton?.fellBack, `D1 ${label}: the strip shows the fallback`).toBe(true);
    expect(terminal.top, `${label}: the terminal sits under the composer`)
      .toBeGreaterThanOrEqual(layout.composer!.bottom - EPSILON);
    // Necessity, from the rule's own terms rather than the fit's code: even
    // the narrowest right terminal beside the narrowest rail would have left
    // the chat short.
    const best = layout.layout.width - SPINE - (railPinned ? RAIL_FLOOR : 0) - TERMINAL_MIN;
    expect(best, `D1 ${label}: it fell back only because the window is too narrow`).toBeLessThan(CHAT_MIN);
  }
}

for (const sidebarHidden of [false, true]) {
  for (const railPinned of [false, true]) {
    const shell = `${sidebarHidden ? "sidebar hidden" : "sidebar shown"}, rail ${railPinned ? "pinned" : "unpinned"}`;
    test(`a right terminal holds the dock oracles from 1600px to 900px and back (${shell})`, async ({ page }) => {
      const pageErrors = await openFixture(page);
      await mount(page, WIDTHS[0]!, { dock: "right", sidebarHidden, railPinned });
      const seen = new Set<string>();
      for (const width of [...WIDTHS, ...WIDTHS.slice(0, -1).reverse()]) {
        await page.setViewportSize({ width, height: WINDOW_HEIGHT });
        const layout = await measure(page);
        const label = `${width}px, ${shell}`;
        seen.add(layout.placement.dock);
        expectDockOracles(layout, railPinned, label);
        expectTerminalSized(layout, label);
      }
      // The widest window always has room; every shell but the roomiest falls
      // back somewhere in the sweep, so both branches of the oracle ran.
      expect(seen.has("right"), `${shell}: docked right at some width`).toBe(true);
      if (!sidebarHidden || railPinned) expect(seen.has("bottom"), `${shell}: fell back at some width`).toBe(true);
      expect(pageErrors).toEqual([]);
    });
  }
}

test("switching the dock carries the same focused xterm across and resizes its PTY", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 1400, { dock: "bottom", sidebarHidden: false, railPinned: false });
  await page.locator(".thread-terminal-panel .xterm-helper-textarea").focus();
  const bottom = await measure(page);
  expect(bottom.placement).toEqual({ dock: "bottom", fellBack: false });
  expectTerminalSized(bottom, "bottom");

  await page.evaluate(() => window.terminalDock.update({ dock: "right" }));
  const right = await measure(page);
  expect(right.placement).toEqual({ dock: "right", fellBack: false });
  expectDockOracles(right, false, "after switching to Right");
  expectTerminalSized(right, "after switching to Right");
  expect(right.terminalFocused, "the shell keeps focus across the move").toBe(true);
  expect(right.xterm!.rows, "a right terminal runs the layout's height").toBeGreaterThan(bottom.xterm!.rows);

  await page.evaluate(() => window.terminalDock.update({ dock: "bottom" }));
  const back = await measure(page);
  expect(back.placement).toEqual({ dock: "bottom", fellBack: false });
  expectTerminalSized(back, "back at the bottom");
  expect(back.xterm, "back at the bottom, the same grid as before").toEqual(bottom.xterm);
  expect(back.terminalFocused, "the shell keeps focus on the way back").toBe(true);
  expect(pageErrors).toEqual([]);
});

test("the strip's dock button switches the setting", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 1400, { dock: "bottom", sidebarHidden: false, railPinned: false });
  await page.getByRole("button", { name: "Dock terminal at the right" }).click();
  const right = await measure(page);
  expect(right.placement.dock).toBe("right");
  expectTerminalSized(right, "after the dock button");
  await page.getByRole("button", { name: "Dock terminal at the bottom" }).click();
  expect((await measure(page)).placement.dock).toBe("bottom");
  expect(pageErrors).toEqual([]);
});

test("maximized at the right, the terminal covers the chat column without rewrapping it", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 1600, { dock: "right", sidebarHidden: false, railPinned: true });
  const docked = await measure(page);
  expect(docked.placement.dock).toBe("right");

  await page.evaluate(() => window.terminalDock.maximize(true));
  const maximized = await measure(page);
  const terminal = maximized.terminal!;
  expect(terminal.left, "the terminal starts at the layout's left edge").toBeCloseTo(maximized.layout.left, 0);
  expect(terminal.right, "and runs to the pinned rail").toBeCloseTo(maximized.railPanel!.left, 0);
  expect(maximized.chat.width, "the chat column keeps its width under it").toBeCloseTo(docked.chat.width, 0);
  expect(maximized.chatVisible, "the covered chat column is hidden").toBe(false);
  expectTerminalSized(maximized, "maximized");

  await page.getByRole("separator", { name: "Resize terminal, maximized" }).press("Enter");
  const restored = await measure(page);
  expect(restored.terminal!.width, "restored to its docked width").toBeCloseTo(docked.terminal!.width, 0);
  expect(restored.chatVisible).toBe(true);
  expectTerminalSized(restored, "restored");
  expect(pageErrors).toEqual([]);
});

// Maximized at the right, the terminal hides the chat column. Focus held
// there fell to the page: the next keystrokes reached neither the draft nor
// the shell.
test("maximizing a right terminal from the composer takes focus into the shell", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 1500, { dock: "right", sidebarHidden: true, railPinned: false });
  await page.locator(".composer-tiptap-input__editor").focus();
  await page.evaluate(() => window.terminalDock.toggleMaximized());
  const maximized = await measure(page);
  expect(maximized.chatVisible, "the column is covered").toBe(false);
  expect(maximized.terminalFocused, "focus follows into the shell").toBe(true);
  expect(pageErrors).toEqual([]);
});

test("the vertical grip steps the width with the arrow keys", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 1500, { dock: "right", sidebarHidden: true, railPinned: false, terminalWidth: 520 });
  const before = await measure(page);
  expect(before.terminal!.width).toBeCloseTo(520, 0);
  const grip = page.getByRole("separator", { name: "Resize terminal" });
  await grip.press("ArrowLeft");
  await grip.press("ArrowLeft");
  const wider = await measure(page);
  expect(wider.terminal!.width, "two steps left grow it 32px").toBeCloseTo(552, 0);
  expectDockOracles(wider, false, "after growing");
  expectTerminalSized(wider, "after growing");
  await grip.press("ArrowRight");
  expect((await measure(page)).terminal!.width, "a step right shrinks it 16px").toBeCloseTo(536, 0);
  expect(pageErrors).toEqual([]);
});

test("closing a right terminal gives the chat its width back, and reopening docks it right again", async ({ page }) => {
  const pageErrors = await openFixture(page);
  await mount(page, 1400, { dock: "right", sidebarHidden: false, railPinned: false });
  const open = await measure(page);
  await page.evaluate(() => window.terminalDock.toggle());
  const closed = await measure(page);
  expect(closed.terminal, "closed, no terminal paints").toBeUndefined();
  expect(closed.chat.right, "the chat runs to the spine").toBeCloseTo(closed.spine.left, 0);
  await page.evaluate(() => window.terminalDock.toggle());
  const reopened = await measure(page);
  expect(reopened.terminal!.width).toBeCloseTo(open.terminal!.width, 0);
  expectTerminalSized(reopened, "reopened");
  expect(pageErrors).toEqual([]);
});

// The pinned rail's cap comes and goes with a right terminal. The gutter it
// reserves must follow in the same frame: when the gutter animated back over
// 160ms while the panel snapped wide, the panel covered the chat's right edge
// for the length of the transition, on close and on falling back alike.
test("the pinned rail never covers the chat while a right terminal closes or falls back", async ({ page }) => {
  const pageErrors = await openFixture(page);
  const firstFrame = () => page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    const chat = document.querySelector(".thread-view__primary")!.getBoundingClientRect();
    const panel = document.querySelector(".context-rail .context-panel")!.getBoundingClientRect();
    return { chatRight: chat.right, panelLeft: panel.left };
  });
  await mount(page, 1500, { dock: "right", sidebarHidden: false, railPinned: true });
  expect((await measure(page)).placement.dock).toBe("right");
  await page.evaluate(() => window.terminalDock.toggle());
  const closing = await firstFrame();
  expect(closing.chatRight, "closing: the chat ends at the rail panel").toBeLessThanOrEqual(closing.panelLeft + EPSILON);

  await page.evaluate(() => window.terminalDock.toggle());
  expect((await measure(page)).placement.dock).toBe("right");
  await page.setViewportSize({ width: 1000, height: WINDOW_HEIGHT });
  const fallingBack = await firstFrame();
  expect(fallingBack.chatRight, "falling back: the chat ends at the rail panel").toBeLessThanOrEqual(fallingBack.panelLeft + EPSILON);
  expect((await measure(page)).placement).toEqual({ dock: "bottom", fellBack: true });
  expect(pageErrors).toEqual([]);
});

// Before/after images for the PR: the bottom dock as it ships today beside
// the Right dock, in both themes. Set TERMINAL_DOCK_SCREENSHOTS to a folder.
test("captures the bottom and right docks in both themes", async ({ page }) => {
  const folder = process.env.TERMINAL_DOCK_SCREENSHOTS;
  test.skip(!folder, "set TERMINAL_DOCK_SCREENSHOTS to capture");
  await openFixture(page);
  for (const theme of ["dark", "light"] as const) {
    for (const dock of ["bottom", "right"] as const) {
      await mount(page, 1440, { dock, theme, sidebarHidden: false, railPinned: false });
      await page.evaluate(() => window.terminalDock.measure());
      await page.screenshot({ path: `${folder}/terminal-dock-${dock}-${theme}.png` });
    }
  }
  await mount(page, 1242, { dock: "right", theme: "dark", sidebarHidden: false, railPinned: true });
  await page.locator(".thread-terminal-panel__dock").hover();
  await page.evaluate(() => window.terminalDock.measure());
  await page.screenshot({ path: `${folder}/terminal-dock-fallback-dark.png` });
});

/**
 * A model of the dock over sequences the window can produce: resizes,
 * sidebar and rail toggles, setting changes, open and close, maximize, grip
 * steps and composer focus. After each step D1-D4 hold once settled, the
 * pinned rail never covers the chat or a right terminal even in the first
 * frame, the layout's attribute and CSS variables match the state, and a
 * settled layout writes nothing more.
 */
type DockCommand =
  | { kind: "window"; width: number }
  | { kind: "sidebar" }
  | { kind: "rail" }
  | { kind: "dock"; dock: "bottom" | "right" }
  | { kind: "toggle" }
  | { kind: "maximize" }
  | { kind: "grip"; key: "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" }
  | { kind: "focusComposer" };

type DockModel = {
  width: number;
  sidebarHidden: boolean;
  railPinned: boolean;
  dock: "bottom" | "right";
  open: boolean;
  maximized: boolean;
};

const dockCommand: fc.Arbitrary<DockCommand> = fc.oneof(
  fc.record({ kind: fc.constant("window" as const), width: fc.integer({ min: 900, max: 1700 }) }),
  fc.constant({ kind: "sidebar" as const }),
  fc.constant({ kind: "rail" as const }),
  fc.record({ kind: fc.constant("dock" as const), dock: fc.constantFrom("bottom" as const, "right" as const) }),
  fc.constant({ kind: "toggle" as const }),
  fc.constant({ kind: "maximize" as const }),
  fc.record({
    kind: fc.constant("grip" as const),
    key: fc.constantFrom("ArrowLeft" as const, "ArrowRight" as const, "ArrowUp" as const, "ArrowDown" as const),
  }),
  fc.constant({ kind: "focusComposer" as const }),
);

async function replayDock(page: Page, start: Omit<DockModel, "open" | "maximized">, commands: DockCommand[]) {
  const model: DockModel = { ...start, open: true, maximized: false };
  await mount(page, model.width, {
    dock: model.dock,
    sidebarHidden: model.sidebarHidden,
    railPinned: model.railPinned,
  });
  for (const [step, command] of commands.entries()) {
    const label = `step ${step} ${JSON.stringify(command)} in ${JSON.stringify(model)}`;
    if (command.kind === "window") {
      model.width = command.width;
      await page.setViewportSize({ width: command.width, height: WINDOW_HEIGHT });
    } else if (command.kind === "sidebar") {
      model.sidebarHidden = !model.sidebarHidden;
      await page.evaluate((sidebarHidden) => window.terminalDock.update({ sidebarHidden }), model.sidebarHidden);
    } else if (command.kind === "rail") {
      model.railPinned = !model.railPinned;
      await page.evaluate((railPinned) => window.terminalDock.update({ railPinned }), model.railPinned);
    } else if (command.kind === "dock") {
      model.dock = command.dock;
      await page.evaluate((dock) => window.terminalDock.update({ dock }), command.dock);
    } else if (command.kind === "toggle") {
      model.open = !model.open;
      // Closing ends a maximize.
      if (!model.open) model.maximized = false;
      await page.evaluate(() => window.terminalDock.toggle());
    } else if (command.kind === "maximize") {
      model.maximized = model.open ? !model.maximized : true;
      model.open = true;
      await page.evaluate(() => window.terminalDock.toggleMaximized());
    } else if (command.kind === "grip") {
      if (!model.open) continue;
      const grip = page.locator('.thread-terminal-panel:not([hidden]) [role="separator"]');
      // A step along the grip's own axis gives a maximized terminal its
      // place back; the other axis's keys do nothing.
      const vertical = await grip.getAttribute("aria-orientation") === "vertical";
      if (vertical === (command.key === "ArrowLeft" || command.key === "ArrowRight")) model.maximized = false;
      await grip.press(command.key);
    } else {
      await page.locator(".composer-tiptap-input__editor").focus();
    }

    const first = await page.evaluate(() => window.terminalDock.firstFrame());
    // Pinning the rail fades its panel in over a gutter that grows with it;
    // that is the rail's own entrance, so only other steps are checked.
    // Every other change of the rail's width (window, sidebar, the dock
    // setting) moves the panel and its gutter together.
    if (first.railPanel && command.kind !== "rail") {
      expect(first.chat.right, `first frame, ${label}: the pinned rail never covers the chat`)
        .toBeLessThanOrEqual(first.railPanel.left + EPSILON);
    }
    if (first.side) {
      const end = first.railPanel?.left ?? first.spine.left;
      expect(first.side.right, `first frame, ${label}: a right terminal never runs under the rail`)
        .toBeLessThanOrEqual(end + EPSILON);
    }

    const layout = await measure(page);
    expect(layout.dockAttribute, `${label}: the layout carries the Right setting`)
      .toBe(model.dock === "right" ? "right" : null);
    if (!model.open) {
      expect(layout.terminal, `${label}: closed, no terminal paints`).toBeUndefined();
      expect([layout.sideWidthVar, layout.railCapVar, layout.sideOpen], `${label}: closed, no right-dock writes`)
        .toEqual(["", "", false]);
    } else {
      expectTerminalSized(layout, label);
      if (model.dock === "bottom") {
        expect(layout.placement, `${label}: Bottom set`).toEqual({ dock: "bottom", fellBack: false });
      }
      if (layout.placement.dock === "right") {
        expect(layout.sideWidthVar, `${label}: a right terminal's width is written`).not.toBe("");
        expect(layout.railCapVar === "", `${label}: the rail cap follows the pin`).toBe(!model.railPinned);
        if (model.maximized) {
          expect(layout.terminal!.left, `${label}: maximized, from the layout's left edge`).toBeCloseTo(layout.layout.left, 0);
          expect(layout.chatVisible, `${label}: maximized, the chat is covered`).toBe(false);
        } else {
          expectDockOracles(layout, model.railPinned, label);
        }
      } else {
        expect([layout.sideWidthVar, layout.railCapVar], `${label}: no right-dock writes at the bottom`).toEqual(["", ""]);
        if (model.dock === "right") expectDockOracles(layout, model.railPinned, label);
      }
    }
    expect(await page.evaluate(() => window.terminalDock.idleWrites()), `${label}: a settled dock writes nothing`).toBe(0);
  }
}

test.describe("terminal dock model", () => {
  // Pinned sequences: each crosses the fallback boundary or the rail cap
  // while the terminal is maximized, closed or being resized. The first
  // caught a right terminal with a fixed flex basis running under the rail
  // for the frame between a window shrink and the next fit.
  test("a maximized right terminal falls back and returns as the window narrows and widens", async ({ page }) => {
    const pageErrors = await openFixture(page);
    await replayDock(page, { width: 1500, sidebarHidden: false, railPinned: true, dock: "right" }, [
      { kind: "maximize" },
      { kind: "window", width: 1000 },
      { kind: "window", width: 1600 },
      { kind: "grip", key: "ArrowLeft" },
      { kind: "rail" },
    ]);
    expect(pageErrors).toEqual([]);
  });

  // Caught the pinned rail's panel snapping to a new width while its gutter
  // animated: widening the window or toggling the sidebar (any dock), and
  // turning Right off with the terminal open, covered the chat for 160ms.
  test("the pinned rail's panel moves with its gutter as the window, sidebar and setting change", async ({ page }) => {
    const pageErrors = await openFixture(page);
    await replayDock(page, { width: 1014, sidebarHidden: false, railPinned: true, dock: "bottom" }, [
      { kind: "window", width: 1481 },
      { kind: "sidebar" },
      { kind: "dock", dock: "right" },
      { kind: "dock", dock: "bottom" },
    ]);
    expect(pageErrors).toEqual([]);
  });

  test("a closed right terminal reopens fitted after the sidebar and rail change", async ({ page }) => {
    const pageErrors = await openFixture(page);
    await replayDock(page, { width: 1300, sidebarHidden: true, railPinned: false, dock: "right" }, [
      { kind: "toggle" },
      { kind: "sidebar" },
      { kind: "rail" },
      { kind: "toggle" },
      { kind: "dock", dock: "bottom" },
      { kind: "dock", dock: "right" },
    ]);
    expect(pageErrors).toEqual([]);
  });

  const replaySeed = process.env.PWRAGENT_LAYOUT_SEED;
  test("generated dock sequences hold the dock oracles", async ({ page }) => {
    test.skip(
      process.env.PWRAGENT_TERMINAL_DOCK_SEARCH !== "1" && replaySeed === undefined,
      "Set PWRAGENT_TERMINAL_DOCK_SEARCH=1 to run the generated dock model",
    );
    test.setTimeout(10 * 60_000);
    const seed = Number(replaySeed ?? randomInt(-(2 ** 31), 2 ** 31));
    const runs = Number(process.env.MBT_RUNS ?? 5);
    const pageErrors = await openFixture(page);
    const cases = fc.sample(fc.record({
      width: fc.integer({ min: 900, max: 1700 }),
      sidebarHidden: fc.boolean(),
      railPinned: fc.boolean(),
      dock: fc.constantFrom("bottom" as const, "right" as const),
      commands: fc.array(dockCommand, { minLength: 4, maxLength: 10, size: "max" }),
    }), { seed, numRuns: runs });
    for (const [index, { commands, ...start }] of cases.entries()) {
      await test.step(`dock seed ${seed}, case ${index + 1}: ${JSON.stringify({ start, commands })}`, async () => {
        await replayDock(page, start, commands);
        expect(pageErrors).toEqual([]);
      });
    }
  });
});
