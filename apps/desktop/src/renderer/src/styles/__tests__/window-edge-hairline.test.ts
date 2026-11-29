import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.resolve(testDir, "../app.css"), "utf8");

const HAIRLINE_SELECTOR =
  ':root:is([data-platform="linux"], [data-platform="win32"], [data-platform="darwin"]):not([data-window-frame="maximized"]):not([data-fullscreen="true"]) #root::after';

const WIN32_GEOMETRY_SELECTOR = ':root[data-platform="win32"]';
const MACOS_GEOMETRY_SELECTOR = ':root[data-platform="darwin"]';
const MACOS_SMALL_CORNER_SELECTOR =
  ':root[data-platform="darwin"][data-macos-corner="small"]';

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

function ruleBody(selector: string): string {
  const { start, end } = ruleRange(selector);
  return css.slice(start, end);
}

/**
 * The window's own edge on every platform. Linux draws none (a frameless
 * window there gets an `OpaqueFrameView` with no border, no rounded corners,
 * and no drop shadow on X11); DWM's default dark-grey border on Windows and
 * the macOS window server's dark outline and shadow both vanish where one of
 * our near-black windows overlaps another.
 *
 * The renderer suite never runs with a `data-platform` stamped, so these
 * assertions read the stylesheet.
 */
describe("window edge hairline", () => {
  it("paints a hairline that costs no layout and swallows no clicks", () => {
    const body = hairlineBody();

    expect(body).toContain("position: fixed;");
    expect(body).toContain("inset: var(--window-edge-inset, 0);");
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

  it("paints on Linux, Windows, and macOS", () => {
    expect(HAIRLINE_SELECTOR).toContain('[data-platform="linux"]');
    expect(HAIRLINE_SELECTOR).toContain('[data-platform="win32"]');
    expect(HAIRLINE_SELECTOR).toContain('[data-platform="darwin"]');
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
      ...css.matchAll(/\n(:root[^\n{]*\[data-platform="(?:linux|win32|darwin)"\][^\n{]*::after)\s*\{/g),
    ].map((match) => match[1]);

    expect(declared, "app.css should declare exactly one painted edge").toEqual([
      HAIRLINE_SELECTOR,
    ]);
    expect(declared[0]).toContain("#root::after");
    expect(declared[0]).not.toContain(".app-shell");
  });

  it("takes its geometry from properties no other rule can out-rank", () => {
    // The shared selector's `:is()` and two `:not()`s give it specificity
    // (1,4,1). A per-platform `:root[data-platform=…] #root::after` rule is
    // only (1,2,1), so an `inset` there loses to this rule's own `inset`
    // whatever the source order — which is how the Windows 1px inset first
    // shipped dead. Geometry therefore travels as custom properties, and no
    // other `#root::after` rule may declare it.
    const body = hairlineBody();
    expect(body).toContain("inset: var(--window-edge-inset, 0);");
    expect(body).toContain("border-radius: var(--window-edge-radius, 0);");

    const { start, end } = hairlineRange();
    const rivals = [...css.matchAll(/\n([^\n{]*#root::after)\s*\{([^}]*)\}/g)]
      .filter((match) => (match.index ?? 0) < start || (match.index ?? 0) >= end)
      .filter((match) => /\b(inset|border-radius)\s*:/.test(match[2] ?? ""))
      .map((match) => match[1]);
    expect(rivals).toEqual([]);
  });

  it("stays square-cornered on Linux", () => {
    // There is no rounded-corner option for a frameless window: Electron
    // handles `roundedCorners` inside `#if BUILDFLAG(IS_WIN)`, and the only
    // way to round one is `transparent: true`, which Electron documents as
    // giving up resizing. A `border-radius` here would round the hairline
    // while the window itself stayed square, leaving the corner pixels
    // outside the line. Linux sets no geometry property, so the shared
    // rule's fallbacks (inset 0, radius 0) apply.
    expect(css).not.toMatch(/:root\[data-platform="linux"\][^{]*\{[^}]*--window-edge-/);
  });

  it("follows the Windows 11 corner, one pixel inside DWM's border", () => {
    // DWM rounds a restored window to 8px and draws its own 1px border along
    // the outermost pixels. A square line at inset 0 would be clipped at
    // every corner and could sit under that border, so on Windows the line
    // moves one pixel in, with the radius that stays concentric with 8px.
    const body = ruleBody(WIN32_GEOMETRY_SELECTOR);
    expect(body).toContain("--window-edge-inset: 1px;");
    expect(body).toContain("--window-edge-radius: 7px;");
  });

  it("follows the macOS window corner for the running release", () => {
    // macOS clips our content to the window's own corner, so the line takes
    // the same radius at inset 0. Measured on macOS 27 from a `hiddenInset`
    // window's alpha mask: 16pt. Releases before macOS 26 round at 10pt, and
    // `data-macos-corner` (from the OS version) selects that radius.
    expect(ruleBody(MACOS_GEOMETRY_SELECTOR)).toContain(
      "--window-edge-radius: 16px;",
    );
    expect(ruleBody(MACOS_SMALL_CORNER_SELECTOR)).toContain(
      "--window-edge-radius: 10px;",
    );
    expect(ruleBody(MACOS_GEOMETRY_SELECTOR)).not.toContain("--window-edge-inset");
  });
});
