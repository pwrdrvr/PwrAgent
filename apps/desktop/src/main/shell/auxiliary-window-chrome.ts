import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
} from "electron";
import { macosTitleBarChrome } from "./macos-window-chrome";
import { readBootstrapAppearance } from "../settings/appearance-bootstrap";
import { themedTitleBarOverlay } from "./native-appearance";
import { attachWindowFullscreenSync } from "./window-fullscreen-sync";

const supportsPerWindowMenuBar =
  process.platform === "linux" || process.platform === "win32";
const supportsMoveTop = process.platform !== "linux";
const linuxRaiseRetryDelaysMs = [100, 350, 800] as const;
const firstOpenFallbackDelayMs = 1_000;
const postLoadRaiseDelayMs = 100;

const hiddenMenuBarWindows = new Set<BrowserWindow>();
const auxiliaryWindowTitles = new Map<number, string>();
const explicitTopmostChoices = new WeakMap<BrowserWindow, boolean>();
const auxiliaryWindowRaiseRetryTimers = new Map<
  number,
  Array<ReturnType<typeof setTimeout>>
>();

/**
 * Replay E2E sizes a window past a small display, as `createMainWindow`
 * allows for the main window. macOS otherwise caps a resize at the screen's
 * visible height. Portfolio captures need it for the Star Map and Factory
 * windows: the lab guest's display is 1920x1080 at 1x, and a 2x capture is
 * a 3200x2000 window at zoom 200%.
 */
export function e2eLargerThanScreenOption(
  isPackaged: () => boolean,
): Pick<BrowserWindowConstructorOptions, "enableLargerThanScreen"> {
  return {
    enableLargerThanScreen:
      process.env.PWRAGENT_E2E === "1"
      && process.env.PWRAGENT_E2E_LARGER_THAN_SCREEN === "1"
      && !isPackaged(),
  };
}

export function auxiliaryWindowChromeOptions(): Pick<
  BrowserWindowConstructorOptions,
  | "autoHideMenuBar"
  | "roundedCorners"
  | "titleBarStyle"
  | "trafficLightPosition"
  | "titleBarOverlay"
  | "fullscreenable"
  | "maximizable"
> {
  if (process.platform === "darwin") {
    // Secondary windows (Changelog / License / Logs / Activity) are
    // supporting surfaces, not the app shell. macOS native fullscreen
    // would hide the stoplights and strand the reserved inset in
    // `.activity-titlebar` (the dead gap we fix on the main window), and
    // a fullscreened helper window jumps to its own Space, away from the
    // work it's meant to support — so turn fullscreen OFF. With
    // `fullscreenable` false the green traffic light reverts to its
    // classic macOS Zoom: a windowed maximize that fills the screen
    // without leaving the current Space. Keep `maximizable` true so that
    // button stays live (it'd grey out otherwise). The exception is a window
    // opened from a full-screen window: see `followSourceFullScreen`.
    return {
      ...macosTitleBarChrome(),
      fullscreenable: false,
      maximizable: true,
    };
  }

  if (process.platform === "win32") {
    // Frameless + Window Controls Overlay, like the main window — the native
    // title bar (and the white system band) is gone; the OS draws themed
    // min/max/close at the top-right, blended into the renderer's
    // `.activity-titlebar` header. Aux windows have NO application menu, so
    // there's no painted menu bar here — just the seamless caption buttons.
    // autoHideMenuBar stays true so no phantom native bar can appear.
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: themedTitleBarOverlay(readBootstrapAppearance()),
      autoHideMenuBar: true,
    };
  }

  if (process.platform === "linux") {
    // Frameless, matching the main window (`mainWindowChromeOptions`): Linux
    // has neither macOS stoplights nor a Window Controls Overlay, so the
    // native title bar is dropped and each auxiliary window's
    // `.activity-titlebar` strip paints `WindowControls` at the right edge.
    // Keep corners square so the renderer's `#root::after` edge hairline is
    // not clipped on Electron 43+.
    return {
      titleBarStyle: "hidden",
      roundedCorners: false,
    };
  }

  return {
    autoHideMenuBar: true,
  };
}

export function hideAuxiliaryWindowMenuBar(window: BrowserWindow): void {
  if (!supportsPerWindowMenuBar) return;

  hiddenMenuBarWindows.add(window);
  window.setAutoHideMenuBar(true);
  window.setMenuBarVisibility(false);
  window.once("closed", () => {
    hiddenMenuBarWindows.delete(window);
  });
}

export function registerAuxiliaryWindowTitle(
  window: BrowserWindow,
  title: string,
): void {
  auxiliaryWindowTitles.set(window.id, title);
  window.setTitle(title);
  window.webContents.on("page-title-updated", (event) => {
    event.preventDefault();
    window.setTitle(auxiliaryWindowTitles.get(window.id) ?? title);
  });
  window.once("closed", () => {
    auxiliaryWindowTitles.delete(window.id);
  });
}

/** The window now shows something else under the same window, such as a renamed thread. */
export function updateAuxiliaryWindowTitle(window: BrowserWindow, title: string): void {
  if (window.isDestroyed() || !auxiliaryWindowTitles.has(window.id)) return;
  if (auxiliaryWindowTitles.get(window.id) === title) return;
  auxiliaryWindowTitles.set(window.id, title);
  window.setTitle(title);
}

export function getAuxiliaryWindowMenuTitle(window: BrowserWindow): string {
  return auxiliaryWindowTitles.get(window.id) ?? window.getTitle();
}

export function showAndFocusAuxiliaryWindow(window: BrowserWindow): void {
  raiseAuxiliaryWindow(window);
  scheduleAuxiliaryWindowRaiseRetries(window);
}

/**
 * On macOS a window that cannot go full screen, shown over a full-screen
 * window, joins that window's Space and is drawn above it until it closes:
 * focusing the full-screen window does not send it behind (measured on the
 * macOS E2E VM). Opened from a full-screen window, an auxiliary window may go
 * full screen instead, and macOS gives it its own Space beside the source.
 * Once it leaves full screen it is a windowed helper again, whose green button
 * zooms.
 */
export function followSourceFullScreen(
  window: BrowserWindow,
  sourceWindow: BrowserWindow | null | undefined,
): void {
  if (process.platform !== "darwin") return;
  if (!sourceWindow || sourceWindow.isDestroyed() || !sourceWindow.isFullScreen()) return;
  // A window that may already go full screen, such as the Star Map, keeps its own rules.
  if (window.isFullScreenable()) return;

  attachWindowFullscreenSync(window);
  window.setFullScreenable(true);
  window.once("show", () => {
    if (!window.isDestroyed() && !window.isFullScreen()) window.setFullScreen(true);
  });
  window.on("leave-full-screen", () => {
    if (!window.isDestroyed()) window.setFullScreenable(false);
  });
}

/**
 * Shows a new auxiliary window once it can paint. Pass the window it was
 * opened from, so it can follow that window into full screen on macOS.
 */
export function showAuxiliaryWindowWhenReady(
  window: BrowserWindow,
  sourceWindow?: BrowserWindow | null,
): void {
  followSourceFullScreen(window, sourceWindow);
  let shown = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let postLoadTimer: ReturnType<typeof setTimeout> | undefined;

  const clearFirstOpenTimers = (): void => {
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    if (postLoadTimer) {
      clearTimeout(postLoadTimer);
      postLoadTimer = undefined;
    }
  };

  const showOnce = (): void => {
    if (shown) return;

    shown = true;
    clearFirstOpenTimers();
    showAndFocusAuxiliaryWindow(window);
  };

  window.once("ready-to-show", showOnce);
  window.webContents.once("did-finish-load", () => {
    if (shown) return;

    postLoadTimer = setTimeout(showOnce, postLoadRaiseDelayMs);
  });
  fallbackTimer = setTimeout(showOnce, firstOpenFallbackDelayMs);

  window.once("closed", () => {
    clearFirstOpenTimers();
  });
}

function raiseAuxiliaryWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) {
    return;
  }
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  if (supportsMoveTop) {
    window.moveTop();
  } else {
    pulseAuxiliaryWindowToTop(window);
  }
  window.focus();
}

function scheduleAuxiliaryWindowRaiseRetries(window: BrowserWindow): void {
  if (supportsMoveTop) return;

  clearAuxiliaryWindowRaiseRetries(window);
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  for (const [index, delayMs] of linuxRaiseRetryDelaysMs.entries()) {
    const timer = setTimeout(() => {
      if (auxiliaryWindowRaiseRetryTimers.get(window.id) !== timers) {
        return;
      }
      if (window.isDestroyed()) {
        clearAuxiliaryWindowRaiseRetries(window);
        return;
      }
      raiseAuxiliaryWindow(window);
      if (index === linuxRaiseRetryDelaysMs.length - 1) {
        auxiliaryWindowRaiseRetryTimers.delete(window.id);
      }
    }, delayMs);
    timers.push(timer);
  }
  auxiliaryWindowRaiseRetryTimers.set(window.id, timers);
  window.once("closed", () => {
    clearAuxiliaryWindowRaiseRetries(window);
  });
}

function clearAuxiliaryWindowRaiseRetries(window: BrowserWindow): void {
  const timers = auxiliaryWindowRaiseRetryTimers.get(window.id);
  if (!timers) return;

  for (const timer of timers) {
    clearTimeout(timer);
  }
  auxiliaryWindowRaiseRetryTimers.delete(window.id);
}

function pulseAuxiliaryWindowToTop(window: BrowserWindow): void {
  const wasAlwaysOnTop = window.isAlwaysOnTop();
  window.setAlwaysOnTop(true);
  setTimeout(() => {
    if (window.isDestroyed()) {
      return;
    }
    const explicitChoice = explicitTopmostChoices.get(window);
    if (explicitChoice !== undefined) {
      window.setAlwaysOnTop(explicitChoice);
    } else if (!wasAlwaysOnTop) {
      window.setAlwaysOnTop(false);
    }
  }, 250);
}

/** User ownership supersedes transient Linux window-raise pulses. */
export function setAuxiliaryWindowAlwaysOnTop(window: BrowserWindow, enabled: boolean): void {
  explicitTopmostChoices.set(window, enabled);
  clearAuxiliaryWindowRaiseRetries(window);
  window.setAlwaysOnTop(enabled);
}

export function reapplyAuxiliaryWindowMenuBars(): void {
  if (!supportsPerWindowMenuBar) return;

  for (const window of hiddenMenuBarWindows) {
    if (window.isDestroyed()) {
      hiddenMenuBarWindows.delete(window);
      continue;
    }
    window.setAutoHideMenuBar(true);
    window.setMenuBarVisibility(false);
  }
}
