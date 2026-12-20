import type { WebContents } from "electron";
import { WINDOW_SHOW_THREAD_CHANNEL } from "../../shared/ipc";
import type { WindowShowThreadRequest } from "../../shared/window-show-thread";
import { isFederationWindowWebContents } from "./window";
import { subscribersForChannel } from "./window-channels";
import { requestShowThread } from "./window-show-thread";

let primaryMainWindowThreadOpener:
  | ((initialThread: WindowShowThreadRequest) => void)
  | undefined;

/**
 * Registers how to open a local main window that navigates to `initialThread`
 * once its renderer is ready. Startup owns window creation, its quit-on-close
 * wiring and the shutdown gate, so it supplies this rather than this module
 * creating a window itself.
 */
export function registerPrimaryMainWindowThreadOpener(
  opener: ((initialThread: WindowShowThreadRequest) => void) | undefined,
): void {
  primaryMainWindowThreadOpener = opener;
}

/**
 * The main window that auxiliary windows (Star Map, Usage Activity) target
 * for cross-window actions. Federation remote-viewer windows subscribe to the
 * same channel but front another instance's threads, so they are never a
 * valid target for a local thread.
 */
export function primaryMainWindowWebContents(): WebContents | undefined {
  return subscribersForChannel(WINDOW_SHOW_THREAD_CHANNEL).find(
    (subscriber) => !isFederationWindowWebContents(subscriber),
  );
}

/**
 * An auxiliary or remote-viewer window's request to show a local thread in
 * the main window. A request without a backend and thread id is ignored. When
 * no local main window is open, opens one targeting the requested thread if
 * startup registered an opener.
 */
export function requestShowThreadInPrimaryMainWindow(request: WindowShowThreadRequest | undefined): void {
  if (typeof request?.backend !== "string" || typeof request?.threadId !== "string") return;
  const target = primaryMainWindowWebContents();
  if (target) {
    requestShowThread(request, { preferWebContents: target });
    return;
  }
  primaryMainWindowThreadOpener?.(request);
}
