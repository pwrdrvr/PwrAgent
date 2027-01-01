import { app, BrowserWindow, type WebContents } from "electron";
import { getMainLogger } from "../log";
import {
  applyWindowSecurityHardening,
  rendererPreloadWebPreferences,
  getRendererEntry,
} from "./window";
import {
  WINDOW_KIND_STAR_MAP,
  registerWindowChannels,
} from "./window-channels";
import {
  AGENT_EVENT_CHANNEL,
  APPEARANCE_CHANGED_EVENT_CHANNEL,
  GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL,
  KEYBINDINGS_CHANGED_CHANNEL,
  NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
  SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
  WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL,
} from "../../shared/ipc";
import {
  readBootstrapAppearance,
  themedWindowAdditionalArguments,
} from "../settings/appearance-bootstrap";
import { themedWindowBackgroundColor } from "./native-appearance";
import {
  auxiliaryWindowChromeOptions,
  e2eLargerThanScreenOption,
  hideAuxiliaryWindowMenuBar,
  registerAuxiliaryWindowTitle,
  showAndFocusAuxiliaryWindow,
  showAuxiliaryWindowWhenReady,
} from "./auxiliary-window-chrome";
import {
  placementForSourceDisplay,
  positionWindowForSourceDisplay,
  type WindowPlacementSource,
} from "./window-placement";
import { attachWindowFullscreenSync } from "./window-fullscreen-sync";

const log = getMainLogger("pwragent:star-map-window");
const STAR_MAP_WINDOW_TITLE = "Federation Star Map";
const STAR_MAP_WINDOW_WIDTH = 1280;
const STAR_MAP_WINDOW_HEIGHT = 820;

/**
 * Hash that the renderer (`main.tsx`) reads to decide whether to mount
 * the full app shell or just the Star Map surface. Loaded windows pass
 * through unchanged on reload, so the hash survives DevTools refreshes
 * and renderer crashes.
 */
const STAR_MAP_HASH = "star-map";

let starMapWindow: BrowserWindow | undefined;

/**
 * Whether a renderer message came from the Star Map surface itself.
 *
 * The preload is shared by every window, so a channel that only validates
 * its payload accepts one from Settings, Activity or a Federation viewer
 * too. For the published view that matters: it is served back to an Agent
 * as what the operator is looking at.
 */
export function isStarMapWindowWebContents(
  contents: WebContents | undefined,
): boolean {
  return (
    contents !== undefined
    && starMapWindow !== undefined
    && !starMapWindow.isDestroyed()
    && starMapWindow.webContents.id === contents.id
  );
}

/** The open map window's renderer, for commands aimed at that window. */
export function starMapWindowWebContents(): WebContents | undefined {
  return starMapWindow && !starMapWindow.isDestroyed()
    ? starMapWindow.webContents
    : undefined;
}

/**
 * Spawn (or focus, if already open) the dedicated Federation Star Map
 * window. The window reuses the same renderer bundle as the main
 * window — `main.tsx` reads `window.location.hash` and mounts a
 * standalone Star Map surface instead of the full app shell.
 *
 * Distinct OS window: own traffic lights, own focus, own lifecycle.
 * Closing the window does NOT affect the main window. Reopening
 * focuses the existing window when one is already open.
 */
export function showStarMapWindow(source: WindowPlacementSource = {}): void {
  if (starMapWindow && !starMapWindow.isDestroyed()) {
    positionWindowForSourceDisplay(starMapWindow, source);
    showAndFocusAuxiliaryWindow(starMapWindow);
    return;
  }

  const appearance = readBootstrapAppearance();
  const window = new BrowserWindow({
    ...placementForSourceDisplay(
      STAR_MAP_WINDOW_WIDTH,
      STAR_MAP_WINDOW_HEIGHT,
      source,
    ),
    width: STAR_MAP_WINDOW_WIDTH,
    height: STAR_MAP_WINDOW_HEIGHT,
    minWidth: 800,
    minHeight: 560,
    show: false,
    title: STAR_MAP_WINDOW_TITLE,
    ...auxiliaryWindowChromeOptions(),
    ...e2eLargerThanScreenOption(() => app.isPackaged),
    // Unlike the other auxiliary windows, the Star Map is meant to live
    // full-screen on its own macOS Space while the operator keeps the
    // regular windows in windowed mode — so native fullscreen stays ON
    // for this one.
    fullscreenable: true,
    backgroundColor: themedWindowBackgroundColor(appearance),
    webPreferences: {
      ...rendererPreloadWebPreferences(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: themedWindowAdditionalArguments(appearance),
    },
  });
  registerAuxiliaryWindowTitle(window, STAR_MAP_WINDOW_TITLE);
  hideAuxiliaryWindowMenuBar(window);

  applyWindowSecurityHardening(window);
  // This is the one auxiliary window that can go native-fullscreen, and
  // macOS hides the stoplights when it does. The renderer reserves their
  // gutter in `.star-map__chrome` and paints a drag strip across the top
  // of the sky; both read `<html data-fullscreen>` to stand down, and
  // that attribute only exists if this window forwards its fullscreen
  // transitions the way the main window does.
  attachWindowFullscreenSync(window);
  // The map is a live surface: thread status, star-map arrangement
  // deltas, and federation peer changes all arrive as agent events, so
  // this window subscribes to that push channel (unlike the polling
  // Messaging Activity window). Appearance broadcasts keep the theme in
  // sync when the operator changes it from another window. Project-directory
  // broadcasts refresh composer mention sources without waiting for their
  // time-based cache expiry. The window is
  // deliberately registered WITHOUT a federation target: remote-scoped
  // event delivery is gated per-webContents by the renderer's own
  // `setFederationEventSubscriptions` registration instead. The diagnostics
  // channel lets Help → Copy Diagnostics Info describe this focused
  // surface and its active intake target instead of falling back to the main
  // window's selected-thread context.
  registerWindowChannels(window, WINDOW_KIND_STAR_MAP, [
    AGENT_EVENT_CHANNEL,
    APPEARANCE_CHANGED_EVENT_CHANNEL,
    GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL,
    // The map's Find chip and its jump chord follow keybindings.toml.
    KEYBINDINGS_CHANGED_CHANNEL,
    NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
    // Cards follow settings such as Follow-up behavior while the map is open.
    SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
    WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL,
  ]);

  const rendererEntry = getRendererEntry();
  if (rendererEntry.kind === "url") {
    void window.loadURL(`${rendererEntry.value}#${STAR_MAP_HASH}`);
  } else {
    void window.loadFile(rendererEntry.value, { hash: STAR_MAP_HASH });
  }

  showAuxiliaryWindowWhenReady(window);

  window.on("closed", () => {
    // The top-of-function "already-open" guard prevents two star map
    // windows from coexisting, so the singleton always points at the
    // window that just closed. No need to compare references.
    starMapWindow = undefined;
    log.debug("star map window closed");
  });

  starMapWindow = window;
  log.debug("star map window created");
}
