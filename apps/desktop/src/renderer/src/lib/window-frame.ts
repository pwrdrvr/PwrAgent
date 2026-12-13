import { getDesktopApi } from "./desktop-api";

/**
 * This window's maximize state, shared by everything that draws from it.
 *
 * Two surfaces need it and neither can ask the DOM: the painted caption button
 * picks its glyph from it, and the window hairline — the edge app.css paints on
 * every platform — has to disappear once the frame is flush with the screen.
 * The window manager maximizes windows without going through our buttons (a
 * double-click on the drag strip, Super+Up, a tiling keybind), so main pushes
 * the changes (`window-frame-sync.ts`) and this follows them.
 *
 * One subscription per window, started from `main.tsx` beside the platform
 * stamp, because EVERY window kind needs the attribute — both for the edge
 * hairline and for the maximize/restore glyph in `.app-titlebar` and
 * `.activity-titlebar`. The `<html data-window-frame>` attribute is how
 * `app.css` reads it; `subscribeWindowFrame` is how components do.
 *
 * On macOS this also stamps `<html data-macos-corner>`, which tells the
 * hairline how round the window's corner is (see `macosWindowCorner`).
 */
let maximized = false;
let started = false;
/** The bridge subscription, so `__resetWindowFrameForTests` can release it. */
let release: (() => void) | undefined;
const listeners = new Set<() => void>();

function apply(next: boolean): void {
  const dataset = document.documentElement.dataset;
  const frame = next ? "maximized" : "restored";
  if (dataset.windowFrame !== frame) dataset.windowFrame = frame;
  if (next === maximized) return;
  maximized = next;
  for (const listener of [...listeners]) listener();
}

/**
 * Whether this platform's windows paint the `#root::after` edge hairline.
 * Keep in step with `WINDOW_EDGE_PLATFORMS` in main's `window-frame-sync.ts`,
 * which decides whether the state is ever sent.
 */
export function paintsWindowEdge(platform: string | undefined): boolean {
  return platform === "linux" || platform === "win32" || platform === "darwin";
}

/**
 * How round a macOS window's corner is, from `process.getSystemVersion()`.
 *
 * macOS 26 enlarged window corners. A `hiddenInset` window on macOS 27
 * measured a 16pt radius from its own alpha mask (`screencapture -o -l`);
 * releases before 26 round titled windows at 10pt. The painted hairline has
 * to follow that curve: a radius smaller than the window's is clipped at the
 * corner, and a larger one leaves the corner's pixels outside the line.
 *
 * An unreadable version answers "large", the corner of the current release.
 */
export function macosWindowCorner(
  systemVersion: string | undefined,
): "large" | "small" {
  const major = Number.parseInt(systemVersion ?? "", 10);
  return Number.isFinite(major) && major < 26 ? "small" : "large";
}

/** Call once per window, before the first render. */
export function startWindowFrameSync(
  platform: string | undefined = getDesktopApi()?.platform,
): void {
  if (started || !paintsWindowEdge(platform)) return;
  started = true;
  if (platform === "darwin") {
    document.documentElement.dataset.macosCorner = macosWindowCorner(
      getDesktopApi()?.systemVersion,
    );
  }
  // Stamp the restored default up front so the hairline paints on the first
  // frame. Main re-sends the real state on `did-finish-load`, which is what
  // corrects a window that came back already maximized.
  apply(false);
  release = getDesktopApi()?.onWindowFrameState?.(apply);
}

export function subscribeWindowFrame(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

export function isWindowMaximized(): boolean {
  return maximized;
}

/** One module instance serves a whole test file; start each test from zero. */
export function __resetWindowFrameForTests(): void {
  // Drop the bridge subscription too. Without it every previous `apply` stays
  // registered against a module-scoped fake bridge, so one emit drives all of
  // them and "from zero" is not what the next test gets.
  release?.();
  release = undefined;
  started = false;
  maximized = false;
  listeners.clear();
  delete document.documentElement.dataset.windowFrame;
  delete document.documentElement.dataset.macosCorner;
}
