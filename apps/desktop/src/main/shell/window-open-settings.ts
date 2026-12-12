import { BrowserWindow } from "electron";
import { WINDOW_OPEN_SETTINGS_CHANNEL } from "../../shared/ipc";
import { subscribersForChannel } from "./window-channels";
import { isFederationWindowWebContents } from "./window";

export type SettingsWindowRequest = { section?: string; subsection?: string };

let settingsWindowOpener: ((request: SettingsWindowRequest) => void) | undefined;

/**
 * Registers how to open a local main window that shows Settings once its
 * renderer is ready. Startup owns window creation, its quit-on-close wiring
 * and the shutdown gate, so it supplies this rather than this module creating
 * a window itself.
 */
export function registerSettingsWindowOpener(
  opener: ((request: SettingsWindowRequest) => void) | undefined,
): void {
  settingsWindowOpener = opener;
}

/**
 * Main → renderer push: tell the main-window renderer to open the
 * Settings overlay. Triggered from the PwrAgent → Settings… menu
 * item (macOS) or File → Settings… (Linux/Windows), and from the menu
 * items that land on one section (About, New Profile…, Manage
 * Profiles…). `subsection` names a sub-screen within `section`.
 * Settings is an
 * in-renderer overlay, not a separate BrowserWindow, so the main
 * process can't open it directly — it sends a message and the
 * renderer's App shell switches `mainView` to "settings".
 *
 * Picks the focused window first (typical case: the user just used
 * the menu so the main window IS the focused one), then falls back
 * to any main-window subscriber from the window-channel registry.
 * The fallback matters when the focused surface is a secondary
 * window (Messaging Activity, Logs, Changelog, Factory) — those don't
 * host the Settings overlay, so we have to dispatch to the actual main
 * window. With no local main window at all, it opens one that shows
 * Settings when its renderer is ready; a federation window never
 * receives the request.
 */
export function requestOpenSettings(
  section?: string,
  subsection?: string,
): void {
  const focused = BrowserWindow.getFocusedWindow();
  // Remote federation windows register the main-window channels but must
  // never host the LOCAL Settings overlay — dispatch to a local window
  // even when a federation window is the focused one.
  const subscribers = subscribersForChannel(
    WINDOW_OPEN_SETTINGS_CHANNEL,
  ).filter((subscriber) => !isFederationWindowWebContents(subscriber));

  // Prefer the focused main-window subscriber. If the user invoked
  // the menu while a secondary window was focused, fall through to
  // any registered main-window subscriber (typically just one).
  if (focused && !focused.isDestroyed()) {
    const focusedSubscriber = subscribers.find(
      (subscriber) => subscriber === focused.webContents,
    );
    if (focusedSubscriber) {
      // Bring the window forward in case it's behind a sibling.
      focused.show();
      focusedSubscriber.send(WINDOW_OPEN_SETTINGS_CHANNEL, section, subsection);
      return;
    }
  }

  const fallback = subscribers[0];
  if (!fallback) {
    settingsWindowOpener?.({
      ...(section !== undefined ? { section } : {}),
      ...(subsection !== undefined ? { subsection } : {}),
    });
    return;
  }
  const fallbackWindow = BrowserWindow.fromWebContents(fallback);
  if (fallbackWindow && !fallbackWindow.isDestroyed()) {
    fallbackWindow.show();
  }
  fallback.send(WINDOW_OPEN_SETTINGS_CHANNEL, section, subsection);
}
