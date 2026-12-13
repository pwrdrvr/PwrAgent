import type { App, BrowserWindow } from "electron";
import { WINDOW_FRAME_SYNC_CHANNEL, type WindowFrameState } from "../../shared/ipc";

/**
 * Mirror the window's maximize state into its renderer.
 *
 * Two surfaces draw from it and neither can ask the DOM: the painted Linux
 * caption button picks its glyph from it, and the window hairline — the edge
 * app.css paints because no OS gives one dark window an edge that survives
 * against another — has to disappear once the frame is flush with the
 * screen.
 *
 * The glyph follows the WINDOW, not the last button press. A `maximize()` the
 * window manager declines fires nothing, and a maximize from somewhere else
 * entirely — a double-click on the drag strip, Super+Up, a tiling keybind —
 * fires all the same. Only the window's own events describe both.
 *
 * Attached to EVERY window kind (`installWindowFrameSync` in index.ts), not
 * only the shell window that paints a strip: the hairline is painted by every
 * window, including the auxiliary ones, and a window whose state never
 * arrives would keep its hairline while maximized.
 */
const attachedWindows = new WeakSet<BrowserWindow>();
const installedApps = new WeakSet<WindowCreatingApp>();

export function attachWindowFrameSync(window: BrowserWindow): void {
  if (typeof window.on !== "function") {
    return;
  }
  if (attachedWindows.has(window)) {
    return;
  }
  attachedWindows.add(window);

  const send = (): void => {
    if (typeof window.isDestroyed === "function" && window.isDestroyed()) {
      return;
    }
    if (
      typeof window.webContents?.isDestroyed === "function"
      && window.webContents.isDestroyed()
    ) {
      return;
    }
    if (typeof window.webContents?.send !== "function") {
      return;
    }
    window.webContents.send(WINDOW_FRAME_SYNC_CHANNEL, {
      maximized:
        typeof window.isMaximized === "function" ? window.isMaximized() : false,
    } satisfies WindowFrameState);
  };

  window.on("maximize", send);
  window.on("unmaximize", send);

  // The renderer can mount AFTER a maximize has already happened — a window
  // restored maximized from its saved bounds, a dev HMR reload, a
  // renderer-crash reload that keeps the same BrowserWindow. Re-emit on every
  // load so the glyph and the hairline match reality instead of the restored
  // default the renderer bootstraps with. Same reasoning (and same lack of a
  // synchronous pre-paint bootstrap) as `window-fullscreen-sync.ts`: argv is
  // frozen at construction and cannot describe a later transition.
  if (typeof window.webContents?.on === "function") {
    window.webContents.on("did-finish-load", send);
  }
}

/** The slice of `app` the installer subscribes to. */
export type WindowCreatingApp = Pick<App, "on">;

/**
 * The platforms whose windows paint their own edge hairline (`#root::after`
 * in app.css) and so need to know when the window is maximized.
 *
 * - **Linux** gives frameless windows (both the main shell and the auxiliary
 *   windows) no border edge at all.
 * - **Windows** draws a 1px DWM border, but with "Show accent color on title
 *   bars and window borders" off (the default) it is a dark grey that
 *   disappears where one of our dark windows overlaps another.
 * - **macOS** draws a drop shadow and a faint outline with it, and a
 *   `hiddenInset` window's own edge pixels are just its content (a capture
 *   without the shadow shows pure black there). A dark shadow has nothing to
 *   darken against our near-black surfaces, so the window behind shows no
 *   seam. Zoom (the green button on the auxiliary windows) fills the screen,
 *   so the edge drops there as it does for a maximize.
 */
export const WINDOW_EDGE_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set([
  "linux",
  "win32",
  "darwin",
]);

/**
 * Push maximize state to every window's renderer, on the platforms that draw
 * from it.
 *
 * Hooked on `browser-window-created` rather than called from each creator: the
 * hairline in `app.css` is painted by every window — the shell window AND the
 * auxiliary ones — so a window that never reported would keep its hairline
 * while maximized. There are a dozen window creators in this directory; there
 * is one of these.
 */
export function installWindowFrameSync(
  app: WindowCreatingApp,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!WINDOW_EDGE_PLATFORMS.has(platform)) return;
  if (installedApps.has(app)) return;
  installedApps.add(app);

  app.on("browser-window-created", (_event, window) => {
    attachWindowFrameSync(window);
  });
}
