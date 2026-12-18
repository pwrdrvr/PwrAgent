import { BrowserWindow } from "electron";
import { WINDOW_OPEN_EVACUATION_CHANNEL } from "../../shared/ipc";
import { subscribersForChannel } from "./window-channels";
import { isFederationWindowWebContents } from "./window";

/** What Move Work to Another Machine opens with. */
export type OpenEvacuationRequest = {
  /** Check "Quit PwrAgent when every thread has moved" (from the quit dialog). */
  quitWhenDone?: boolean;
  /** Preselect a machine (from a peer's menu). */
  targetInstanceId?: string;
};

/**
 * Opens Move Work to Another Machine in the focused main window, or the first
 * one. False when no main window can show it.
 */
export function requestOpenEvacuation(request: OpenEvacuationRequest = {}): boolean {
  const focused = BrowserWindow.getFocusedWindow();
  const subscribers = subscribersForChannel(WINDOW_OPEN_EVACUATION_CHANNEL)
    .filter((subscriber) => !isFederationWindowWebContents(subscriber));
  const target = (focused && !focused.isDestroyed()
    ? subscribers.find((subscriber) => subscriber === focused.webContents)
    : undefined) ?? subscribers[0];
  if (!target) return false;
  const window = BrowserWindow.fromWebContents(target);
  if (window && !window.isDestroyed()) {
    window.show();
    window.focus();
  }
  target.send(WINDOW_OPEN_EVACUATION_CHANNEL, request);
  return true;
}
