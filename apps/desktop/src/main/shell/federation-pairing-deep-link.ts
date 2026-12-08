import { BrowserWindow, type WebContents } from "electron";
import type { FederationPairingDeepLinkPayload } from "@pwragent/shared/contracts/federation";
import { parseFederationPairingUri } from "@pwragent/shared/federation-pairing";
import { FEDERATION_PAIRING_DEEP_LINK_CHANNEL } from "../../shared/ipc";
import { isFederationWindowWebContents } from "./federation-window-registry";
import {
  getLocalMainWindowRegistrationEpoch,
  subscribersForChannel,
} from "./window-channels";

let pendingDeepLink: FederationPairingDeepLinkPayload | null = null;
let mainWindowOpener: (() => void) | undefined;
let windowOpenPendingEpoch: number | undefined;
const readyWebContentsIds = new Set<number>();
const observedWebContentsIds = new Set<number>();

/**
 * Registers a callback invoked when a valid pairing deep link arrives while
 * the app is ready with zero open local main windows (e.g. macOS after closing
 * all windows).
 */
export function registerFederationPairingDeepLinkWindowOpener(
  opener: (() => void) | undefined,
): void {
  mainWindowOpener = opener;
}

/**
 * Marks a local main-window renderer as having mounted its deep-link listener
 * (called when `App.tsx` invokes `consumeFederationPairingDeepLink` on mount)
 * and atomically returns any queued cold-start/loading deep link.
 */
export function markFederationPairingDeepLinkListenerReady(
  webContents: WebContents | undefined,
): FederationPairingDeepLinkPayload | null {
  if (webContents && !webContents.isDestroyed() && !isFederationWindowWebContents(webContents)) {
    const id = webContents.id;
    windowOpenPendingEpoch = undefined;
    readyWebContentsIds.add(id);
    if (!observedWebContentsIds.has(id) && typeof webContents.on === "function") {
      observedWebContentsIds.add(id);
      const clearReady = () => {
        readyWebContentsIds.delete(id);
      };
      webContents.on("did-start-loading", clearReady);
      webContents.once("destroyed", () => {
        readyWebContentsIds.delete(id);
        observedWebContentsIds.delete(id);
      });
    }
  }
  return consumePendingFederationPairingDeepLink();
}

/**
 * Extracts the first valid `pwragent://pair?host=...&code=...` URI from a
 * process argv vector (Windows / Linux cold start and cross-process focus handoff).
 */
export function extractFederationPairingDeepLinkFromArgv(
  argv: readonly string[],
): string | undefined {
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    const trimmed = arg.trim();
    if (!trimmed.toLowerCase().startsWith("pwragent://")) continue;
    if (parseFederationPairingUri(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

function isSubscriberReadyForPush(subscriber: WebContents): boolean {
  if (subscriber.isDestroyed()) return false;
  if (typeof subscriber.isLoading === "function" && subscriber.isLoading()) {
    return false;
  }
  return readyWebContentsIds.has(subscriber.id);
}

/**
 * Parses and routes a `pwragent://pair?host=<encoded>&code=<XXXX-XXXX>` URL to
 * a local main window so the renderer can open the Join pairing flow prefilled
 * (never auto-submitting). Remote federation viewer windows are never targeted.
 *
 * Only pushes directly to a local main window whose renderer has already
 * mounted its deep-link listener. If a window is still loading, keeps the
 * payload queued so `consumeFederationPairingDeepLink` delivers it on mount.
 * If zero local main windows exist (e.g. macOS with all windows closed),
 * queues the payload and invokes the registered main-window opener.
 */
export function handleFederationPairingDeepLinkUrl(rawUrl: string): boolean {
  const parsed = parseFederationPairingUri(rawUrl);
  if (!parsed) {
    return false;
  }
  const payload: FederationPairingDeepLinkPayload = {
    host: parsed.host,
    code: parsed.formattedCode,
  };
  const localSubscribers = subscribersForChannel(
    FEDERATION_PAIRING_DEEP_LINK_CHANNEL,
  ).filter((subscriber) => !isFederationWindowWebContents(subscriber));
  const currentEpoch = getLocalMainWindowRegistrationEpoch();
  if (
    localSubscribers.length > 0
    || (windowOpenPendingEpoch !== undefined && windowOpenPendingEpoch !== currentEpoch)
  ) {
    windowOpenPendingEpoch = undefined;
  }

  const readySubscribers = localSubscribers.filter(isSubscriberReadyForPush);

  const focused = BrowserWindow?.getFocusedWindow?.();
  if (focused && !focused.isDestroyed()) {
    const focusedSubscriber = readySubscribers.find(
      (subscriber) => subscriber === focused.webContents,
    );
    if (focusedSubscriber) {
      pendingDeepLink = null;
      focused.show();
      focusedSubscriber.send(FEDERATION_PAIRING_DEEP_LINK_CHANNEL, payload);
      return true;
    }
  }

  const fallback = readySubscribers[0];
  if (fallback) {
    pendingDeepLink = null;
    const fallbackWindow = BrowserWindow?.fromWebContents?.(fallback);
    if (fallbackWindow && !fallbackWindow.isDestroyed()) {
      fallbackWindow.show();
    }
    fallback.send(FEDERATION_PAIRING_DEEP_LINK_CHANNEL, payload);
    return true;
  }

  // Keep queued until a loading or newly-created local main window mounts.
  pendingDeepLink = payload;
  if (localSubscribers.length === 0 && windowOpenPendingEpoch === undefined && mainWindowOpener) {
    windowOpenPendingEpoch = currentEpoch;
    try {
      mainWindowOpener();
    } catch (error) {
      windowOpenPendingEpoch = undefined;
      throw error;
    }
    const afterOpenSubscribers = subscribersForChannel(
      FEDERATION_PAIRING_DEEP_LINK_CHANNEL,
    ).filter((subscriber) => !isFederationWindowWebContents(subscriber));
    if (
      afterOpenSubscribers.length > 0
      || getLocalMainWindowRegistrationEpoch() !== currentEpoch
    ) {
      windowOpenPendingEpoch = undefined;
    }
  }
  return true;
}

export function consumePendingFederationPairingDeepLink(): FederationPairingDeepLinkPayload | null {
  const next = pendingDeepLink;
  pendingDeepLink = null;
  return next;
}

export function _resetFederationPairingDeepLinkForTests(): void {
  pendingDeepLink = null;
  mainWindowOpener = undefined;
  windowOpenPendingEpoch = undefined;
  readyWebContentsIds.clear();
  observedWebContentsIds.clear();
}
