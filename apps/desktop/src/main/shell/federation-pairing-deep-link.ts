import { BrowserWindow } from "electron";
import type { FederationPairingDeepLinkPayload } from "@pwragent/shared/contracts/federation";
import { parseFederationPairingUri } from "@pwragent/shared/federation-pairing";
import { FEDERATION_PAIRING_DEEP_LINK_CHANNEL } from "../../shared/ipc";
import { isFederationWindowWebContents } from "./federation-window-registry";
import { subscribersForChannel } from "./window-channels";

let pendingDeepLink: FederationPairingDeepLinkPayload | null = null;

/**
 * Extracts the first valid `pwragent://pair?host=...&code=...` URI from a
 * process argv vector (Windows / Linux cold start and second-instance launches).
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

/**
 * Parses and routes a `pwragent://pair?host=<encoded>&code=<XXXX-XXXX>` URL to
 * a local main window so the renderer can open the Join pairing flow prefilled
 * (never auto-submitting). Remote federation viewer windows are never targeted.
 *
 * When no local main window is mounted yet (e.g. macOS cold-start `open-url`
 * before `whenReady`), queues the sanitized payload until the renderer consumes
 * it on mount.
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
  const subscribers = subscribersForChannel(
    FEDERATION_PAIRING_DEEP_LINK_CHANNEL,
  ).filter((subscriber) => !isFederationWindowWebContents(subscriber));

  const focused = BrowserWindow?.getFocusedWindow?.();
  if (focused && !focused.isDestroyed()) {
    const focusedSubscriber = subscribers.find(
      (subscriber) => subscriber === focused.webContents,
    );
    if (focusedSubscriber) {
      pendingDeepLink = null;
      focused.show();
      focusedSubscriber.send(FEDERATION_PAIRING_DEEP_LINK_CHANNEL, payload);
      return true;
    }
  }

  const fallback = subscribers[0];
  if (fallback) {
    pendingDeepLink = null;
    const fallbackWindow = BrowserWindow?.fromWebContents?.(fallback);
    if (fallbackWindow && !fallbackWindow.isDestroyed()) {
      fallbackWindow.show();
    }
    fallback.send(FEDERATION_PAIRING_DEEP_LINK_CHANNEL, payload);
    return true;
  }

  pendingDeepLink = payload;
  return true;
}

export function consumePendingFederationPairingDeepLink(): FederationPairingDeepLinkPayload | null {
  const next = pendingDeepLink;
  pendingDeepLink = null;
  return next;
}

export function _resetFederationPairingDeepLinkForTests(): void {
  pendingDeepLink = null;
}
