import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.resolve(testDir, "../app.css"), "utf8");

const HAIRLINE_SELECTOR =
  ':root:is([data-platform="linux"], [data-platform="win32"]):not([data-window-frame="maximized"]):not([data-fullscreen="true"]) #root::after';

const WIN32_GEOMETRY_SELECTOR = ':root[data-platform="win32"] #root::after';

/** Where a rule's own declaration block sits in app.css. */
function ruleRange(selector: string): { start: number; end: number } {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `app.css should declare ${selector}`).toBeGreaterThan(-1);
  return { start, end: css.indexOf("\n}", start) };
}

function hairlineRange(): { start: number; end: number } {
  return ruleRange(HAIRLINE_SELECTOR);
}

function hairlineBody(): string {
  const { start, end } = hairlineRange();
  return css.slice(start, end);
}

function win32GeometryBody(): string {
  const { start, end } = ruleRange(WIN32_GEOMETRY_SELECTOR);
  return css.slice(start, end);
}

/**
 * The window's own edge on Linux, where Electron draws none (a frameless
 * window there gets an `OpaqueFrameView` with no border, no rounded corners,
 * and no drop shadow on X11), and on Windows, where DWM's default dark-grey
 * border vanishes between two of our dark windows.
 *
 * None of this is checkable from macOS, and the renderer suite never runs with
 * `data-platform="linux"` or `"win32"`, so these assertions read the
 * stylesheet.
 */
describe("window edge hairline", () => {
  it("paints a hairline that costs no layout and swallows no clicks", () => {
    const body = hairlineBody();

    expect(body).toContain("position: fixed;");
    expect(body).toContain("inset: 0;");
    expect(body).toContain("border: 1px solid var(--border-strong);");
    // A frameless window is still resizable — `FramelessView::
    // ResizingBorderHitTest` uses an inside-bounds resize border with 16px
    // corner grabs, directly under this overlay. Without `pointer-events:
    // none` the hairline eats every resize drag and every click on whatever
    // sits at the window's edge.
    expect(body).toContain("pointer-events: none;");
  });

  it("keeps the edge above every layer in the file", () => {
    // The window's edge is chrome; no app layer should paint over it. Derived
    // rather than pinned to a number, so a new layer that outranks it fails
    // here instead of clipping the edge on a machine no one tests on.
    const hairline = /z-index:\s*(\d+);/.exec(hairlineBody());
    expect(hairline, "the hairline should declare a z-index").not.toBeNull();

    // Exclude the hairline's own declaration by POSITION, not by value:
    // filtering on the number would also drop a different rule that happened
    // to declare 10001, and the test would pass while that rule — later in
    // source order, so painted on top at equal z-index — covered the edge.
    const { start, end } = hairlineRange();
    const ceiling = Math.max(
      ...[...css.matchAll(/z-index:\s*(\d+)/g)]
        .filter((match) => (match.index ?? 0) < start || (match.index ?? 0) >= end)
        .map((match) => Number(match[1])),
    );
    expect(Number(hairline?.[1])).toBeGreaterThan(ceiling);
  });

  it("drops the edge when the window is flush with the screen", () => {
    // A maximized window has no edge to show, and `data-window-frame` follows
    // the WINDOW's maximize events rather than our caption button — Super+Up
    // and a tiling keybind maximize without going through it. A fullscreen
    // window is just as flush.
    expect(HAIRLINE_SELECTOR).toContain(':not([data-window-frame="maximized"])');
    expect(HAIRLINE_SELECTOR).toContain(':not([data-fullscreen="true"])');
  });

  it("paints on Linux and Windows and leaves macOS to the window server", () => {
    expect(HAIRLINE_SELECTOR).toContain('[data-platform="linux"]');
    expect(HAIRLINE_SELECTOR).toContain('[data-platform="win32"]');
    const edgeRules = [...css.matchAll(/\n([^\n{]*#root::after)\s*\{/g)]
      .map((match) => match[1]);
    for (const selector of edgeRules) {
      expect(selector).not.toContain("darwin");
    }
  });

  it("gives the edge to every window, not only the one painting a strip", () => {
    // `#root`, not `.app-shell`: the auxiliary windows keep the native Linux
    // frame, whose GTK border vanishes against our own dark surfaces, and they
    // render no `.app-shell` at all.
    //
    // Read app.css for it. Asserting that HAIRLINE_SELECTOR — this file's own
    // constant — contains "#root::after" compares a literal to itself and
    // stays green however the stylesheet is rewritten.
    const declared = [
      ...css.matchAll(/\n(:root[^\n{]*\[data-platform="(?:linux|win32)"\][^\n{]*::after)\s*\{/g),
    ]
      .map((match) => match[1])
      .filter((selector) => selector !== WIN32_GEOMETRY_SELECTOR);

    expect(declared, "app.css should declare exactly one painted edge").toEqual([
      HAIRLINE_SELECTOR,
    ]);
    expect(declared[0]).toContain("#root::after");
    expect(declared[0]).not.toContain(".app-shell");
  });

  it("stays square-cornered on Linux", () => {
    // There is no rounded-corner option for a frameless window: Electron
    // handles `roundedCorners` inside `#if BUILDFLAG(IS_WIN)`, and the only
    // way to round one is `transparent: true`, which Electron documents as
    // giving up resizing. A `border-radius` here would round the hairline
    // while the window itself stayed square, leaving the corner pixels
    // outside the line.
    expect(hairlineBody()).not.toContain("border-radius");
  });

  it("follows the Windows 11 corner, one pixel inside DWM's border", () => {
    // DWM rounds a restored window to 8px and draws its own 1px border along
    // the outermost pixels. A square line at inset 0 would be clipped at
    // every corner and could sit under that border, so on Windows the line
    // moves one pixel in, with the radius that stays concentric with 8px.
    const body = win32GeometryBody();
    expect(body).toContain("inset: 1px;");
    expect(body).toContain("border-radius: 7px;");
    // Geometry only: whether the edge paints at all stays with the shared
    // rule, so maximize and fullscreen drop it on Windows as on Linux.
    expect(body).not.toContain("content:");
  });
});
