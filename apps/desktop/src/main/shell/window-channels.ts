import {
  recordOperatorWindowFocus,
  setActiveOperatorWindowResolver,
} from "./native-voice/operator-focus-registry";
import { AGENT_EVENT_CHANNEL } from "../../shared/ipc";
import { flushRendererAgentEvents, forgetRendererAgentEvents } from "./renderer-agent-event-delivery";
import { BrowserWindow, type WebContents } from "electron";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { isFederationWindowWebContents } from "./federation-window-registry";
import {
  isLocalOnlyMainWindowEventChannel,
  type LocalOnlyMainWindowEventChannel,
} from "./main-window-channels";

/**
 * Per-window channel-subscription registry.
 *
 * Why: messaging-status broadcasts (and any future push-event channel)
 * used to fan out to `BrowserWindow.getAllWindows()` — meaning a
 * second BrowserWindow that didn't care about a channel still paid
 * the IPC + JSON serialize/deserialize cost in its own renderer
 * process. As secondary windows accumulate (Messaging Activity now,
 * possibly Settings-as-window or a Diagnostics surface later), this
 * scales linearly with no opt-in.
 *
 * How it works:
 *
 * 1. At creation, each window calls `registerWindowChannels(window,
 *    kind, channels)` listing the channels its renderer subscribes
 *    to. The main window registers ALL channels (it's the canonical
 *    receiver); the activity window registers `[]` because it polls.
 * 2. Broadcasters call `subscribersForChannel(channel)` and only
 *    iterate the returned `WebContents` set. Skipped windows pay zero
 *    cost.
 * 3. Cleanup is automatic via the window's `closed` event — the
 *    registry entry is dropped before the broadcaster has a chance to
 *    iterate a destroyed window.
 *
 * The registry is keyed by `WebContents` (each `BrowserWindow` has
 * exactly one) so it survives reparenting and matches the API
 * broadcasters actually use (`window.webContents.send`).
 */

/** Identifier for each known window kind. Keep in sync with the
 *  per-window registration sites. */
export const WINDOW_KIND_FEDERATION_ACTIVITY = "federation-activity" as const;
export const WINDOW_KIND_MAIN = "main" as const;
export const WINDOW_KIND_MESSAGING_ACTIVITY = "messaging-activity" as const;
export const WINDOW_KIND_STAR_MAP = "star-map" as const;
export const WINDOW_KIND_CHANGELOG = "changelog" as const;
export const WINDOW_KIND_LICENSE_DOCUMENT = "license-document" as const;
export const WINDOW_KIND_APP_LOGS = "app-logs" as const;
export const WINDOW_KIND_MARKDOWN_FILES = "markdown-files" as const;
export const WINDOW_KIND_SUB_AGENT_TRANSCRIPT = "sub-agent-transcript" as const;
export const WINDOW_KIND_TOOL_OUTPUT_INCIDENT_EXPLORER =
  "tool-output-incident-explorer" as const;
export const WINDOW_KIND_AUTOMATION_RUN = "automation-run" as const;
export const WINDOW_KIND_USAGE_ACTIVITY = "usage-activity" as const;
export const WINDOW_KIND_RESEARCH = "research" as const;
export const WINDOW_KIND_RESOURCES = "resources" as const;
export const WINDOW_KIND_AUTOMATIONS = "automations" as const;
export const WINDOW_KIND_FACTORY = "factory" as const;
export type WindowKind =
  | typeof WINDOW_KIND_FEDERATION_ACTIVITY
  | typeof WINDOW_KIND_MAIN
  | typeof WINDOW_KIND_MESSAGING_ACTIVITY
  | typeof WINDOW_KIND_STAR_MAP
  | typeof WINDOW_KIND_CHANGELOG
  | typeof WINDOW_KIND_LICENSE_DOCUMENT
  | typeof WINDOW_KIND_APP_LOGS
  | typeof WINDOW_KIND_MARKDOWN_FILES
  | typeof WINDOW_KIND_AUTOMATION_RUN
  | typeof WINDOW_KIND_USAGE_ACTIVITY
  | typeof WINDOW_KIND_RESEARCH
  | typeof WINDOW_KIND_RESOURCES
  | typeof WINDOW_KIND_AUTOMATIONS
  | typeof WINDOW_KIND_FACTORY
  | typeof WINDOW_KIND_SUB_AGENT_TRANSCRIPT
  | typeof WINDOW_KIND_TOOL_OUTPUT_INCIDENT_EXPLORER;

interface Entry {
  kind: WindowKind;
  channels: Set<string>;
  webContents: WebContents;
  federationTarget?: FederationRemoteTarget;
}

const entries = new Map<WebContents, Entry>();
let localMainRegistrationEpoch = 0;

export function getLocalMainWindowRegistrationEpoch(): number {
  return localMainRegistrationEpoch;
}

// Seal owner batches against the old recipient set before changing it.
let flushLocalAgentEvents: (() => void) | undefined;

export function onLocalAgentMembershipChange(flush: () => void) {
  flushLocalAgentEvents = flush;
  return () => {
    if (flushLocalAgentEvents === flush) flushLocalAgentEvents = undefined;
  };
}

function receivesLocalAgentEvents(contents: WebContents) {
  const entry = entries.get(contents);
  return !!entry && !entry.federationTarget && entry.channels.has(AGENT_EVENT_CHANNEL);
}

export function registerWindowChannels(
  window: BrowserWindow,
  kind: WindowKind,
  channels: readonly string[],
  federationTarget?: FederationRemoteTarget,
): void {
  const webContents = window.webContents;
  const effectiveChannels = federationTarget
    ? channels.filter((channel) => !isLocalOnlyMainWindowEventChannel(channel))
    : channels;
  if (receivesLocalAgentEvents(webContents) !== (!federationTarget && effectiveChannels.includes(AGENT_EVENT_CHANNEL))) {
    flushLocalAgentEvents?.();
  }
  flushRendererAgentEvents(webContents);
  entries.set(webContents, {
    kind,
    channels: new Set(effectiveChannels),
    webContents,
    ...(federationTarget ? { federationTarget } : {}),
  });
  if (kind === WINDOW_KIND_MAIN && !federationTarget) {
    localMainRegistrationEpoch += 1;
  }
  if ((kind === WINDOW_KIND_MAIN && !federationTarget) || kind === WINDOW_KIND_FACTORY) {
    setActiveOperatorWindowResolver(() => {
      const focused = typeof BrowserWindow?.getFocusedWindow === "function"
        ? BrowserWindow.getFocusedWindow()
        : null;
      if (!focused || focused.isDestroyed()) return undefined;
      const entry = entries.get(focused.webContents);
      if (!entry) return undefined;
      if (entry.kind === WINDOW_KIND_FACTORY) {
        return { webContents: focused.webContents, kind: "factory" };
      }
      if (entry.kind === WINDOW_KIND_MAIN && entry.federationTarget === undefined) {
        return { webContents: focused.webContents, kind: "main" };
      }
      return undefined;
    });
    const isWindowAliveAndFocused = (): boolean =>
      (typeof window.isDestroyed !== "function" || !window.isDestroyed())
      && typeof window.isFocused === "function"
      && window.isFocused();
    const recordFocus = () => recordOperatorWindowFocus(webContents, kind);
    window.on("focus", recordFocus);
    if (typeof webContents.on === "function") {
      webContents.on("focus", recordFocus);
    }
    window.on("show", () => {
      if (isWindowAliveAndFocused()) recordFocus();
    });
    if (isWindowAliveAndFocused()) {
      recordFocus();
    }
  }
  window.on("close", () => {
    if (receivesLocalAgentEvents(webContents)) flushLocalAgentEvents?.();
    flushRendererAgentEvents(webContents);
  });
  window.on("closed", () => {
    forgetRendererAgentEvents(webContents);
    entries.delete(webContents);
  });
}

export function federationTargetForChannelSubscriber(
  webContents: WebContents,
): FederationRemoteTarget | undefined {
  return entries.get(webContents)?.federationTarget;
}

/** Any main window: this instance's own profile or a federation viewer. */
export function isMainWindowWebContents(
  webContents: WebContents | undefined,
): boolean {
  return (webContents ? entries.get(webContents) : undefined)?.kind === WINDOW_KIND_MAIN;
}

/** A main window on this instance's own profile, not a federation viewer. */
export function isLocalMainWindowWebContents(
  webContents: WebContents | undefined,
): boolean {
  const entry = webContents ? entries.get(webContents) : undefined;
  return entry?.kind === WINDOW_KIND_MAIN
    && entry.federationTarget === undefined
    && !isFederationWindowWebContents(webContents);
}

/**
 * A window that may read and act on this profile's research: a local main
 * window, or the Research window, which only ever shows this instance's own
 * runs. A federation viewer is neither.
 */
export function isLocalResearchWebContents(
  webContents: WebContents | undefined,
): boolean {
  const entry = webContents ? entries.get(webContents) : undefined;
  return entry?.federationTarget === undefined
    && !isFederationWindowWebContents(webContents)
    && (entry?.kind === WINDOW_KIND_MAIN || entry?.kind === WINDOW_KIND_RESEARCH);
}

export function isLocalResourceCheckoutWebContents(webContents: WebContents): boolean {
  const entry = entries.get(webContents);
  return entry?.federationTarget === undefined
    && !isFederationWindowWebContents(webContents)
    && (entry?.kind === WINDOW_KIND_MAIN || entry?.kind === WINDOW_KIND_RESOURCES);
}

export function isLocalUsageWindowWebContents(webContents: WebContents): boolean {
  const entry = entries.get(webContents);
  return entry?.kind === WINDOW_KIND_USAGE_ACTIVITY
    && entry.federationTarget === undefined
    && !isFederationWindowWebContents(webContents);
}

export function isLocalAutomationsWindowWebContents(webContents: WebContents): boolean {
  const entry = entries.get(webContents);
  return entry?.kind === WINDOW_KIND_AUTOMATIONS
    && entry.federationTarget === undefined
    && !isFederationWindowWebContents(webContents);
}

export function isFactoryWindowWebContents(webContents: WebContents): boolean {
  const entry = entries.get(webContents);
  return entry?.kind === WINDOW_KIND_FACTORY
    && entry.federationTarget === undefined
    && !isFederationWindowWebContents(webContents);
}

/** Return every WebContents that has subscribed to the given channel. */
export function subscribersForChannel(channel: string): WebContents[] {
  const localOnly = isLocalOnlyMainWindowEventChannel(channel);
  const result: WebContents[] = [];
  for (const entry of entries.values()) {
    if (
      entry.channels.has(channel)
      && !entry.webContents.isDestroyed()
      && (!localOnly
        || (entry.federationTarget === undefined
          && !isFederationWindowWebContents(entry.webContents)))
    ) {
      result.push(entry.webContents);
    }
  }
  return result;
}

/**
 * Broadcast a compile-time `"local_only"` push channel to every subscribed
 * non-destroyed local window, enforcing remote-viewer exclusion at both the
 * type level and the runtime delivery boundary.
 */
export function broadcastLocalMainWindowEvent(
  channel: LocalOnlyMainWindowEventChannel,
  ...args: unknown[]
): number {
  let delivered = 0;
  for (const webContents of subscribersForChannel(channel)) {
    if (
      !webContents.isDestroyed()
      && !isFederationWindowWebContents(webContents)
      && typeof webContents.send === "function"
    ) {
      webContents.send(channel, ...args);
      delivered += 1;
    }
  }
  return delivered;
}

/** Whether any BrowserWindow is currently registered with window-channels. */
export function hasRegisteredWindows(): boolean {
  return entries.size > 0;
}

/**
 * For diagnostics / testing: return all currently registered windows.
 * Not used in production code paths.
 */
export function debugListRegisteredWindows(): Array<{
  kind: WindowKind;
  channels: string[];
}> {
  return Array.from(entries.values()).map((entry) => ({
    kind: entry.kind,
    channels: Array.from(entry.channels),
  }));
}

/** For tests only — drop all registrations. */
export function _resetWindowChannelsForTests(): void {
  for (const contents of entries.keys()) forgetRendererAgentEvents(contents);
  entries.clear();
}
