import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";
import { createMainWindow } from "../window";
import { mainWindowTitle, updateLockedMainWindowTitle } from "../main-window-title";
import type { WindowShowThreadRequest } from "../../../shared/window-show-thread";
import {
  WINDOW_OPEN_NEW_THREAD_CHANNEL,
  WINDOW_SHOW_THREAD_CHANNEL,
} from "../../../shared/ipc";

export type FederationWindowPeer = {
  target: FederationRemoteTarget;
  label: string;
  /** The machine's short display label, which the window title uses. */
  shortLabel?: string;
  capabilities: readonly FederationCapability[];
};

type FederationWindowRequest = {
  initialLaunchpad?: boolean;
  initialThread?: WindowShowThreadRequest;
};

type FederationWindowEntry = {
  focusWhenReady: boolean;
  pendingRequest?: FederationWindowRequest;
  ready: boolean;
  window: Electron.BrowserWindow;
};

/** One remote viewer per owning federation instance in this app process. */
const federationWindows = new Map<string, FederationWindowEntry>();

/** Singleton All Machines viewer for this local profile. */
let allMachinesWindowEntry: FederationWindowEntry | undefined;

export function isAllMachinesWindowWebContents(
  webContents: Electron.WebContents | undefined,
): boolean {
  if (!webContents || !allMachinesWindowEntry) return false;
  return !allMachinesWindowEntry.window.isDestroyed()
    && allMachinesWindowEntry.window.webContents.id === webContents.id;
}

export function createAllMachinesWindow(options?: {
  initialLaunchpad?: boolean;
  initialThread?: WindowShowThreadRequest;
}): Electron.BrowserWindow {
  if (allMachinesWindowEntry && !allMachinesWindowEntry.window.isDestroyed()) {
    return reuseFederationWindow(allMachinesWindowEntry, options ?? {});
  }
  allMachinesWindowEntry = undefined;

  const window = createMainWindow({
    allMachines: true,
    ...(options?.initialLaunchpad ? { initialLaunchpad: true } : {}),
    ...(options?.initialThread ? { initialThread: options.initialThread } : {}),
  });
  const entry: FederationWindowEntry = {
    focusWhenReady: false,
    ready: false,
    window,
  };
  allMachinesWindowEntry = entry;
  window.once("show", () => {
    queueMicrotask(() => {
      if (window.isDestroyed()) {
        return;
      }
      entry.ready = true;
      if (entry.focusWhenReady) {
        focusFederationWindow(window);
      }
      if (entry.pendingRequest) {
        sendFederationWindowRequest(window, entry.pendingRequest);
        entry.pendingRequest = undefined;
      }
    });
  });
  window.once("closed", () => {
    if (allMachinesWindowEntry === entry) {
      allMachinesWindowEntry = undefined;
    }
  });
  return window;
}

function focusFederationWindow(window: Electron.BrowserWindow): void {
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  window.focus();
}

function sendFederationWindowRequest(
  window: Electron.BrowserWindow,
  request: FederationWindowRequest,
): void {
  if (request.initialThread) {
    window.webContents.send(WINDOW_SHOW_THREAD_CHANNEL, request.initialThread);
  } else if (request.initialLaunchpad) {
    window.webContents.send(WINDOW_OPEN_NEW_THREAD_CHANNEL);
  }
}

function reuseFederationWindow(
  entry: FederationWindowEntry,
  request: FederationWindowRequest,
): Electron.BrowserWindow {
  if (!entry.ready) {
    entry.focusWhenReady = true;
    if (request.initialThread || request.initialLaunchpad) {
      entry.pendingRequest = request;
    }
    return entry.window;
  }

  focusFederationWindow(entry.window);
  sendFederationWindowRequest(entry.window, request);
  return entry.window;
}

export function createFederationWindow(options: {
  peer: FederationWindowPeer;
  initialLaunchpad?: boolean;
  initialThread?: WindowShowThreadRequest;
}): Electron.BrowserWindow {
  const { peer } = options;
  if (!peer.capabilities.includes("remote_window")) {
    throw new Error(
      "Federation peer does not allow remote windows (remote_window capability).",
    );
  }

  const instanceId = peer.target.instanceId;
  const runtime = getDesktopFederationRuntime();
  const existing = federationWindows.get(instanceId);
  if (existing && !existing.window.isDestroyed()) {
    runtime.setRemoteWindowEventSubscription(
      existing.window.webContents.id,
      instanceId,
      peer.capabilities,
    );
    return reuseFederationWindow(existing, options);
  }
  federationWindows.delete(instanceId);

  const window = createMainWindow({
    federationLabel: peer.label,
    ...(peer.shortLabel ? { federationTitleLabel: peer.shortLabel } : {}),
    federationTarget: peer.target,
    ...(options.initialLaunchpad ? { initialLaunchpad: true } : {}),
    initialThread: options.initialThread,
  });
  const entry: FederationWindowEntry = {
    focusWhenReady: false,
    // createMainWindow always starts hidden and shows only after the renderer
    // reaches ready-to-show, so the registry can safely attach synchronously.
    ready: false,
    window,
  };
  federationWindows.set(instanceId, entry);
  window.once("show", () => {
    // createMainWindow can show through ready-to-show or, on non-macOS,
    // through its did-finish-load fallback. Defer one microtask so the
    // creator's initial navigation is delivered first and the latest queued
    // reuse request remains authoritative.
    queueMicrotask(() => {
      if (window.isDestroyed()) {
        return;
      }
      entry.ready = true;
      if (entry.focusWhenReady) {
        focusFederationWindow(window);
      }
      if (entry.pendingRequest) {
        sendFederationWindowRequest(window, entry.pendingRequest);
        entry.pendingRequest = undefined;
      }
    });
  });
  const webContentsId = window.webContents.id;
  runtime.setRemoteWindowEventSubscription(
    webContentsId,
    peer.target.instanceId,
    peer.capabilities,
  );
  window.once("closed", () => {
    if (federationWindows.get(instanceId) === entry) {
      federationWindows.delete(instanceId);
    }
    runtime.clearRendererEventSubscriptions(webContentsId, "remote-window");
  });
  return window;
}

/**
 * Retitle every open remote window from the current peer labels, after a
 * short name arrives or changes. A peer that is not connected keeps the
 * title it had.
 */
export function refreshFederationWindowTitles(
  peers: readonly Pick<FederationWindowPeer, "target" | "label" | "shortLabel">[],
): void {
  for (const [instanceId, entry] of federationWindows) {
    const peer = peers.find((candidate) => candidate.target.instanceId === instanceId);
    if (!peer || entry.window.isDestroyed()) continue;
    updateLockedMainWindowTitle(
      entry.window,
      mainWindowTitle(peer.shortLabel ?? peer.label),
    );
  }
}
