import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { BrowserWindow, WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertFederationEgress } from "@pwragent/federation/federation-egress";
import {
  FEDERATION_BACKEND_METHODS,
  FEDERATION_MEMBER_ROLE_DECLARE_METHOD,
  FEDERATION_PEER_ROLE_CHANGED_METHOD,
  FEDERATION_PEER_ROLE_METHOD,
} from "@pwragent/federation/federation-backend-methods";
import { evaluateFederationSessionPolicy } from "@pwragent/federation/federation-policy";
import {
  FEDERATION_PROTOCOL_VERSION,
  type FederationCapability,
  type FederationPeerRole,
  type FederationPeerSummary,
  type FederationProtocolEnvelope,
  type FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import {
  BUILT_IN_ROLES,
  RBAC_BUILT_IN_ROLE_IDS,
  resolveEffectivePermissions,
  type RbacSubject,
} from "@pwragent/shared/contracts/rbac";
import type { MessagingChannelKind } from "@pwragent/shared/contracts/messaging";
import {
  AGENT_EVENT_CHANNEL,
  AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL,
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL,
  APP_UPDATE_STATUS_EVENT_CHANNEL,
  APPEARANCE_CHANGED_EVENT_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL,
  BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL,
  CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL,
  CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL,
  FEDERATION_PAIRING_DEEP_LINK_CHANNEL,
  FEDERATION_PAIRING_EVENT_CHANNEL,
  GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL,
  GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL,
  GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL,
  HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
  HOT_CPU_POST_CAP_EVENT_CHANNEL,
  HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
  INTEGRATED_TERMINAL_REVEAL_CHANNEL,
  INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
  KEYBINDINGS_CHANGED_CHANNEL,
  MAIN_PROCESS_ERROR_EVENT_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
  MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL,
  MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL,
  MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL,
  MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL,
  NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
  OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL,
  PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
  PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL,
  PWRSUITE_INSTALLER_EVENT_CHANNEL,
  RESEARCH_CHANGED_EVENT_CHANNEL,
  RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL,
  SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
  SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL,
  THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL,
  THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  THREAD_TODOS_DELTA_EVENT_CHANNEL,
  WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL,
  WINDOW_OPEN_EVACUATION_CHANNEL,
  WINDOW_OPEN_MAIN_VIEW_CHANNEL,
  WINDOW_OPEN_NEW_THREAD_CHANNEL,
  WINDOW_OPEN_SETTINGS_CHANNEL,
  WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL,
  WINDOW_REPLAY_ONBOARDING_CHANNEL,
  WINDOW_SHOW_THREAD_CHANNEL,
} from "../../shared/ipc";
import * as sharedIpc from "../../shared/ipc";
import { DICTATION_EVENT_CHANNEL } from "../../shared/audio-transcription";
import { HTML_PREVIEW_NAVIGATION_CHANNEL } from "../../shared/html-preview";
import { NATIVE_VOICE_EVENT_CHANNEL } from "../../shared/native-voice";
import { PASTE_WITHOUT_FORMATTING_CHANNEL } from "../../shared/plain-text-paste";
import { STORAGE_MAINTENANCE_EVENT } from "../../shared/storage-maintenance";
import { installOwnerEgressPolicy } from "../federation/owner-egress-policy";
import {
  federationWindowTargetForWebContents,
  isFederationWindowWebContents,
  registerFederationWindowWebContents,
} from "../shell/federation-window-registry";
import {
  DESKTOP_PUSH_CHANNEL_SCOPES,
  MAIN_WINDOW_EVENT_CHANNEL_SCOPES,
  NON_MAIN_WINDOW_PUSH_CHANNEL_SCOPES,
  desktopPushChannelScope,
  isLocalOnlyMainWindowEventChannel,
  mainWindowEventChannelScope,
  mainWindowEventChannels,
  type LocalOnlyMainWindowEventChannel,
} from "../shell/main-window-channels";
import {
  WINDOW_KIND_APP_LOGS,
  WINDOW_KIND_AUTOMATION_RUN,
  WINDOW_KIND_CHANGELOG,
  WINDOW_KIND_AUTOMATIONS,
  WINDOW_KIND_FACTORY,
  WINDOW_KIND_FEDERATION_ACTIVITY,
  WINDOW_KIND_LICENSE_DOCUMENT,
  WINDOW_KIND_MAIN,
  WINDOW_KIND_MARKDOWN_FILES,
  WINDOW_KIND_MESSAGING_ACTIVITY,
  WINDOW_KIND_RESEARCH,
  WINDOW_KIND_RESOURCES,
  WINDOW_KIND_STAR_MAP,
  WINDOW_KIND_SUB_AGENT_TRANSCRIPT,
  WINDOW_KIND_TOOL_OUTPUT_INCIDENT_EXPLORER,
  WINDOW_KIND_USAGE_ACTIVITY,
  _resetWindowChannelsForTests,
  broadcastLocalMainWindowEvent,
  debugListRegisteredWindows,
  federationTargetForChannelSubscriber,
  hasRegisteredWindows,
  isLocalAutomationsWindowWebContents,
  isFactoryWindowWebContents,
  isLocalMainWindowWebContents,
  isLocalResearchWebContents,
  isLocalResourceCheckoutWebContents,
  isMainWindowWebContents,
  registerWindowChannels,
  subscribersForChannel,
  type WindowKind,
} from "../shell/window-channels";

const REMOTE_TARGET: FederationRemoteTarget = {
  scope: "remote",
  instanceId: "peer_remote_1",
};

const ALL_WINDOW_KINDS_MAP = {
  [WINDOW_KIND_FEDERATION_ACTIVITY]: true,
  [WINDOW_KIND_MAIN]: true,
  [WINDOW_KIND_MESSAGING_ACTIVITY]: true,
  [WINDOW_KIND_STAR_MAP]: true,
  [WINDOW_KIND_CHANGELOG]: true,
  [WINDOW_KIND_LICENSE_DOCUMENT]: true,
  [WINDOW_KIND_APP_LOGS]: true,
  [WINDOW_KIND_MARKDOWN_FILES]: true,
  [WINDOW_KIND_AUTOMATION_RUN]: true,
  [WINDOW_KIND_USAGE_ACTIVITY]: true,
  [WINDOW_KIND_RESEARCH]: true,
  [WINDOW_KIND_RESOURCES]: true,
  [WINDOW_KIND_AUTOMATIONS]: true,
  [WINDOW_KIND_FACTORY]: true,
  [WINDOW_KIND_SUB_AGENT_TRANSCRIPT]: true,
  [WINDOW_KIND_TOOL_OUTPUT_INCIDENT_EXPLORER]: true,
} as const satisfies Record<WindowKind, true>;

const ALL_WINDOW_KINDS = Object.keys(ALL_WINDOW_KINDS_MAP) as WindowKind[];

const ALL_ENVELOPE_KINDS_MAP = {
  request: true,
  response: true,
  error: true,
  notification: true,
  blob_chunk: true,
  service_data: true,
} as const satisfies Record<FederationProtocolEnvelope["kind"], true>;

/**
 * Independent expected allowlists for contained Outpost egress.
 * Intentionally NOT derived from production predicates so widening
 * `containedFederationMethodAllowed` or `containedFederationNotificationAllowed`
 * fails this matrix immediately.
 */
const EXPECTED_CONTAINED_REQUEST_ALLOWLIST = new Set<string>([
  "messaging.destination",
  "messaging.destination.v2",
  "messaging.originals.v1",
  FEDERATION_PEER_ROLE_METHOD,
  FEDERATION_MEMBER_ROLE_DECLARE_METHOD,
]);

const EXPECTED_CONTAINED_NOTIFICATION_ALLOWLIST = new Set<string>([
  "backend.event",
  "backend.eventStream",
  "backend.environmentSetupProgress",
  "pty.output",
  "pty.state",
  "pty.exit",
  "pty.error",
  "federation/shutdown",
  FEDERATION_PEER_ROLE_CHANGED_METHOD,
]);

/**
 * Independent expected scope sets for main-window push channels.
 * Intentionally NOT derived from `MAIN_WINDOW_EVENT_CHANNEL_SCOPES` so
 * reclassifying any local-only channel into remote-viewer delivery fails this
 * matrix immediately.
 */
const EXPECTED_LOCAL_ONLY_PUSH_CHANNELS = [
  APP_UPDATE_STATUS_EVENT_CHANNEL,
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  APP_UPDATE_INSTALL_PROGRESS_EVENT_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL,
  BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL,
  CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL,
  FEDERATION_PAIRING_DEEP_LINK_CHANNEL,
  FEDERATION_PAIRING_EVENT_CHANNEL,
  GITHUB_PR_AUTHENTICATION_FAILURE_EVENT_CHANNEL,
  GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL,
  GITHUB_PR_SAML_ENFORCEMENT_EVENT_CHANNEL,
  HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
  HOT_CPU_POST_CAP_EVENT_CHANNEL,
  HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
  MAIN_PROCESS_ERROR_EVENT_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
  MESSAGING_INBOUND_PREVIEW_EVENT_CHANNEL,
  MESSAGING_PAIRING_CHANGED_EVENT_CHANNEL,
  MESSAGING_PLATFORM_STATUS_EVENT_CHANNEL,
  NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
  PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
  PROVIDER_CATALOG_REFRESH_EVENT_CHANNEL,
  PWRSUITE_INSTALLER_EVENT_CHANNEL,
  RESEARCH_CHANGED_EVENT_CHANNEL,
  RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL,
  WINDOW_OPEN_EVACUATION_CHANNEL,
  WINDOW_OPEN_NEW_THREAD_CHANNEL,
  WINDOW_OPEN_SETTINGS_CHANNEL,
  WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL,
  WINDOW_REPLAY_ONBOARDING_CHANNEL,
] as const;

const EXPECTED_VIEWER_SCOPED_PUSH_CHANNELS = [
  AGENT_EVENT_CHANNEL,
  CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL,
  INTEGRATED_TERMINAL_REVEAL_CHANNEL,
  INTEGRATED_TERMINAL_SESSIONS_CHANNEL,
  OPERATOR_REQUESTS_CHANGED_EVENT_CHANNEL,
  SETUP_PROPOSALS_CHANGED_EVENT_CHANNEL,
  THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  THREAD_TODOS_DELTA_EVENT_CHANNEL,
  WINDOW_COPY_LOCAL_DIAGNOSTICS_INFO_CHANNEL,
  WINDOW_OPEN_MAIN_VIEW_CHANNEL,
  WINDOW_SHOW_THREAD_CHANNEL,
] as const;

const EXPECTED_SHARED_PUSH_CHANNELS = [
  AGENT_NOTIFICATIONS_CHANGED_EVENT_CHANNEL,
  APPEARANCE_CHANGED_EVENT_CHANNEL,
  KEYBINDINGS_CHANGED_CHANNEL,
  MESSAGING_BINDINGS_CHANGED_EVENT_CHANNEL,
  SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
] as const;

const CHANNEL_VALUE_BY_CONST_NAME: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(sharedIpc as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  ),
  DICTATION_EVENT_CHANNEL,
  HTML_PREVIEW_NAVIGATION_CHANNEL,
  NATIVE_VOICE_EVENT_CHANNEL,
  PASTE_WITHOUT_FORMATTING_CHANNEL,
  STORAGE_MAINTENANCE_EVENT,
};

function collectTsFiles(rootDir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      files.push(...collectTsFiles(fullPath));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      files.push(fullPath);
    }
  }
  return files;
}

const cleanupRegistry: Array<() => void> = [];
let nextFakeWebContentsId = 80_000;

function fakeWindow(options?: {
  destroyed?: boolean;
  send?: ReturnType<typeof vi.fn>;
  omitSend?: boolean;
}): { window: BrowserWindow; send: ReturnType<typeof vi.fn>; id: number } {
  const id = nextFakeWebContentsId++;
  const send = options?.send ?? vi.fn();
  const emitter = new EventEmitter();
  const webContents = Object.assign(new EventEmitter(), {
    id,
    isDestroyed: () => options?.destroyed === true,
    ...(options?.omitSend ? {} : { send }),
  }) as unknown as WebContents;
  const window = Object.assign(emitter, {
    webContents,
    isDestroyed: () => options?.destroyed === true,
    isFocused: () => false,
  }) as unknown as BrowserWindow;
  return { window, send, id };
}

describe("exhaustive combinatorial policy & isolation matrices (PoC vs Z3)", () => {
  afterEach(() => {
    while (cleanupRegistry.length > 0) {
      cleanupRegistry.pop()?.();
    }
    _resetWindowChannelsForTests();
  });

  it("exhaustively verifies remote viewer isolation across all 15 window kinds, all 50 main-window push channels, and defense-in-depth subscriber filtering", () => {
    const localChannels = new Set(mainWindowEventChannels(undefined));
    const viewerChannels = new Set(mainWindowEventChannels(REMOTE_TARGET));

    // Exact partition check against independent expected scope lists.
    const expectedAll = new Set<string>([
      ...EXPECTED_LOCAL_ONLY_PUSH_CHANNELS,
      ...EXPECTED_VIEWER_SCOPED_PUSH_CHANNELS,
      ...EXPECTED_SHARED_PUSH_CHANNELS,
    ]);
    expect(new Set(Object.keys(MAIN_WINDOW_EVENT_CHANNEL_SCOPES))).toEqual(expectedAll);

    for (const channel of EXPECTED_LOCAL_ONLY_PUSH_CHANNELS) {
      expect(mainWindowEventChannelScope(channel)).toBe("local_only");
      expect(isLocalOnlyMainWindowEventChannel(channel)).toBe(true);
      expect(desktopPushChannelScope(channel)).toBe("local_only");
      expect(localChannels.has(channel), `local main missing ${channel}`).toBe(true);
      expect(viewerChannels.has(channel), `remote viewer leaked ${channel}`).toBe(false);
    }

    for (const channel of EXPECTED_VIEWER_SCOPED_PUSH_CHANNELS) {
      expect(mainWindowEventChannelScope(channel)).toBe("viewer_scoped");
      expect(isLocalOnlyMainWindowEventChannel(channel)).toBe(false);
      expect(desktopPushChannelScope(channel)).toBe("viewer_scoped");
      expect(localChannels.has(channel), `local main missing ${channel}`).toBe(true);
      expect(viewerChannels.has(channel), `remote viewer missing viewer-scoped ${channel}`).toBe(true);
    }

    for (const channel of EXPECTED_SHARED_PUSH_CHANNELS) {
      expect(mainWindowEventChannelScope(channel)).toBe("shared");
      expect(isLocalOnlyMainWindowEventChannel(channel)).toBe(false);
      expect(desktopPushChannelScope(channel)).toBe("shared");
      expect(localChannels.has(channel), `local main missing ${channel}`).toBe(true);
      expect(viewerChannels.has(channel), `remote viewer missing shared ${channel}`).toBe(true);
    }

    // Prototype / unknown channel queries never misclassify as local_only or scoped.
    for (const unknown of ["toString", "constructor", "__proto__", "unknown:channel"]) {
      expect(mainWindowEventChannelScope(unknown)).toBeUndefined();
      expect(isLocalOnlyMainWindowEventChannel(unknown)).toBe(false);
      expect(desktopPushChannelScope(unknown)).toBeUndefined();
    }

    // Non-overlap between main-window and non-main-window push tables.
    for (const channel of Object.keys(NON_MAIN_WINDOW_PUSH_CHANNEL_SCOPES)) {
      expect(Object.prototype.hasOwnProperty.call(MAIN_WINDOW_EVENT_CHANNEL_SCOPES, channel)).toBe(false);
      expect(desktopPushChannelScope(channel)).toBe(
        NON_MAIN_WINDOW_PUSH_CHANNEL_SCOPES[channel as keyof typeof NON_MAIN_WINDOW_PUSH_CHANNEL_SCOPES],
      );
    }
    expect(Object.keys(DESKTOP_PUSH_CHANNEL_SCOPES).length).toBe(
      Object.keys(MAIN_WINDOW_EVENT_CHANNEL_SCOPES).length
      + Object.keys(NON_MAIN_WINDOW_PUSH_CHANNEL_SCOPES).length,
    );

    // Full Cartesian matrix: 15 WindowKinds × 2 federationTarget states = 30 combinations
    expect(hasRegisteredWindows()).toBe(false);
    expect(isMainWindowWebContents(undefined)).toBe(false);
    expect(isLocalMainWindowWebContents(undefined)).toBe(false);
    expect(isLocalResearchWebContents(undefined)).toBe(false);
    expect(isFederationWindowWebContents(undefined)).toBe(false);
    expect(federationWindowTargetForWebContents(undefined)).toBeUndefined();
    const unregisteredWin = fakeWindow();
    expect(isMainWindowWebContents(unregisteredWin.window.webContents)).toBe(false);
    expect(isLocalMainWindowWebContents(unregisteredWin.window.webContents)).toBe(false);
    expect(isLocalResearchWebContents(unregisteredWin.window.webContents)).toBe(false);
    expect(isLocalResourceCheckoutWebContents(unregisteredWin.window.webContents)).toBe(false);
    expect(isFactoryWindowWebContents(unregisteredWin.window.webContents)).toBe(false);
    expect(federationTargetForChannelSubscriber(unregisteredWin.window.webContents)).toBeUndefined();

    for (const kind of ALL_WINDOW_KINDS) {
      for (const target of [undefined, REMOTE_TARGET]) {
        for (const registeredInFederationRegistry of [false, true]) {
          const { window: win, id } = fakeWindow();
          registerWindowChannels(win, kind, [], target);
          const unregister = registeredInFederationRegistry
            ? registerFederationWindowWebContents(id, REMOTE_TARGET)
            : undefined;
          try {
            const isLocal = target === undefined && !registeredInFederationRegistry;
            expect(hasRegisteredWindows()).toBe(true);
            expect(federationTargetForChannelSubscriber(win.webContents)).toEqual(target);
            expect(isMainWindowWebContents(win.webContents)).toBe(kind === WINDOW_KIND_MAIN);
            expect(isLocalMainWindowWebContents(win.webContents)).toBe(
              isLocal && kind === WINDOW_KIND_MAIN,
            );
            expect(isLocalResearchWebContents(win.webContents)).toBe(
              isLocal && (kind === WINDOW_KIND_MAIN || kind === WINDOW_KIND_RESEARCH),
            );
            expect(isLocalResourceCheckoutWebContents(win.webContents)).toBe(
              isLocal && (kind === WINDOW_KIND_MAIN || kind === WINDOW_KIND_RESOURCES),
            );
            expect(isLocalAutomationsWindowWebContents(win.webContents)).toBe(
              isLocal && kind === WINDOW_KIND_AUTOMATIONS,
            );
            expect(isFactoryWindowWebContents(win.webContents)).toBe(
              isLocal && kind === WINDOW_KIND_FACTORY,
            );
          } finally {
            unregister?.();
          }
        }
      }
    }

    // Defense-in-depth matrix: even if a remote viewer is mistakenly registered
    // with EVERY local_only channel (either via window-channels federationTarget
    // OR via federation-window-registry alone), registerWindowChannels strips
    // local_only channels on remote viewers and subscribersForChannel /
    // broadcastLocalMainWindowEvent must NEVER deliver to either form.
    _resetWindowChannelsForTests();
    expect(hasRegisteredWindows()).toBe(false);
    const localWin = fakeWindow();
    const destroyedLocalWin = fakeWindow({ destroyed: true });
    const noSendLocalWin = fakeWindow({ omitSend: true });
    const viewerByTarget = fakeWindow();
    const viewerByRegistry = fakeWindow();
    const unregisterViewerRegistry = registerFederationWindowWebContents(
      viewerByRegistry.id,
      REMOTE_TARGET,
    );
    cleanupRegistry.push(unregisterViewerRegistry);
    expect(isFederationWindowWebContents(viewerByRegistry.window.webContents)).toBe(true);
    expect(federationWindowTargetForWebContents(viewerByRegistry.window.webContents)).toEqual(
      REMOTE_TARGET,
    );

    const allMainChannels = Object.keys(MAIN_WINDOW_EVENT_CHANNEL_SCOPES);
    registerWindowChannels(localWin.window, WINDOW_KIND_MAIN, allMainChannels);
    registerWindowChannels(destroyedLocalWin.window, WINDOW_KIND_MAIN, allMainChannels);
    registerWindowChannels(noSendLocalWin.window, WINDOW_KIND_MAIN, allMainChannels);
    registerWindowChannels(viewerByTarget.window, WINDOW_KIND_MAIN, allMainChannels, REMOTE_TARGET);
    registerWindowChannels(viewerByRegistry.window, WINDOW_KIND_MAIN, allMainChannels);

    // Registration-time stripping: viewerByTarget never retains any local_only channel.
    const listedWindows = debugListRegisteredWindows();
    expect(listedWindows).toHaveLength(5);
    const strippedViewerEntry = listedWindows[3]!;
    expect(strippedViewerEntry.kind).toBe(WINDOW_KIND_MAIN);
    for (const channel of EXPECTED_LOCAL_ONLY_PUSH_CHANNELS) {
      expect(strippedViewerEntry.channels).not.toContain(channel);
    }

    for (const channel of EXPECTED_LOCAL_ONLY_PUSH_CHANNELS) {
      const subscribers = subscribersForChannel(channel);
      expect(subscribers).toContain(localWin.window.webContents);
      expect(subscribers).not.toContain(destroyedLocalWin.window.webContents);
      expect(subscribers).not.toContain(viewerByTarget.window.webContents);
      expect(subscribers).not.toContain(viewerByRegistry.window.webContents);

      localWin.send.mockClear();
      viewerByTarget.send.mockClear();
      viewerByRegistry.send.mockClear();
      const delivered = broadcastLocalMainWindowEvent(
        channel as LocalOnlyMainWindowEventChannel,
        { probe: channel },
      );
      expect(delivered).toBe(1);
      expect(localWin.send).toHaveBeenCalledExactlyOnceWith(channel, { probe: channel });
      expect(viewerByTarget.send).not.toHaveBeenCalled();
      expect(viewerByRegistry.send).not.toHaveBeenCalled();
    }

    for (const channel of [
      ...EXPECTED_VIEWER_SCOPED_PUSH_CHANNELS,
      ...EXPECTED_SHARED_PUSH_CHANNELS,
    ]) {
      const subscribers = subscribersForChannel(channel);
      expect(subscribers).toContain(localWin.window.webContents);
      expect(subscribers).toContain(viewerByTarget.window.webContents);
      expect(subscribers).toContain(viewerByRegistry.window.webContents);
      expect(subscribers).not.toContain(destroyedLocalWin.window.webContents);
    }

    // Lifecycle cleanup: closing a window drops its window-channel entry, and
    // calling unregister clears both federation-window-registry maps.
    localWin.window.emit("closed");
    expect(isMainWindowWebContents(localWin.window.webContents)).toBe(false);
    expect(subscribersForChannel(APPEARANCE_CHANGED_EVENT_CHANNEL)).not.toContain(
      localWin.window.webContents,
    );
    unregisterViewerRegistry();
    expect(isFederationWindowWebContents(viewerByRegistry.window.webContents)).toBe(false);
    expect(federationWindowTargetForWebContents(viewerByRegistry.window.webContents)).toBeUndefined();
  });

  it("enforces zero unclassified preload push channels and zero orphaned subscribersForChannel lookups across the desktop app", () => {
    const desktopSrcDir = path.resolve(__dirname, "../..");
    const preloadDir = path.join(desktopSrcDir, "preload");
    const mainDir = path.join(desktopSrcDir, "main");

    // 1. Every ipcRenderer.on / ipc.on channel in preload must be classified in
    //    DESKTOP_PUSH_CHANNEL_SCOPES so new push channels cannot bypass review.
    const preloadPushChannels = new Set<string>();
    for (const file of collectTsFiles(preloadDir)) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\b(?:ipcRenderer|ipc)\.on\(\s*([A-Z0-9_]+)/g)) {
        const constName = match[1]!;
        const value = CHANNEL_VALUE_BY_CONST_NAME[constName];
        expect(value, `preload push constant ${constName} missing from shared channel map`).toBeDefined();
        preloadPushChannels.add(value!);
      }
    }
    expect(preloadPushChannels.size).toBeGreaterThanOrEqual(70);
    for (const channel of preloadPushChannels) {
      expect(
        desktopPushChannelScope(channel),
        `preload push channel "${channel}" is missing from DESKTOP_PUSH_CHANNEL_SCOPES`,
      ).toBeDefined();
    }
    // Conversely, no dead channel entries linger in DESKTOP_PUSH_CHANNEL_SCOPES.
    for (const channel of Object.keys(DESKTOP_PUSH_CHANNEL_SCOPES)) {
      expect(
        preloadPushChannels.has(channel),
        `DESKTOP_PUSH_CHANNEL_SCOPES contains "${channel}" which no preload ipc.on subscribes to`,
      ).toBe(true);
    }

    // 2. Every subscribersForChannel(...) / rendererSubscribers(...) constant in
    //    main must be registered on at least one window (main or auxiliary).
    const registeredAuxiliaryChannels = new Set<string>();
    for (const file of collectTsFiles(path.join(mainDir, "shell"))) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/registerWindowChannels\([\s\S]*?\[([\s\S]*?)\]/g)) {
        for (const token of match[1]!.matchAll(/\b([A-Z][A-Z0-9_]+)\b/g)) {
          const value = CHANNEL_VALUE_BY_CONST_NAME[token[1]!];
          if (value) registeredAuxiliaryChannels.add(value);
        }
      }
    }
    const allRegisteredChannels = new Set<string>([
      ...Object.keys(MAIN_WINDOW_EVENT_CHANNEL_SCOPES),
      ...registeredAuxiliaryChannels,
    ]);

    const queriedChannels = new Set<string>();
    for (const file of collectTsFiles(mainDir)) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\b(?:subscribersForChannel|rendererSubscribers)\(\s*([A-Z0-9_]+)/g)) {
        const constName = match[1]!;
        const value = CHANNEL_VALUE_BY_CONST_NAME[constName];
        expect(value, `subscriber lookup constant ${constName} missing from shared channel map`).toBeDefined();
        queriedChannels.add(value!);
      }
    }
    expect(queriedChannels.size).toBeGreaterThanOrEqual(35);
    for (const channel of queriedChannels) {
      expect(
        allRegisteredChannels.has(channel),
        `main broadcasts to subscribersForChannel("${channel}") but no window registers it`,
      ).toBe(true);
    }
  });

  it("exhaustively verifies owner egress across ALL backend methods, all 6 envelope kinds, roles, and relay states", async () => {
    const roles: Array<FederationPeerRole | undefined> = ["full", "contained", undefined];
    const allBackendMethods = Object.values(FEDERATION_BACKEND_METHODS);
    for (const method of allBackendMethods) {
      expect(EXPECTED_CONTAINED_REQUEST_ALLOWLIST.has(method)).toBe(false);
    }
    const requestMethods = [
      ...allBackendMethods,
      ...EXPECTED_CONTAINED_REQUEST_ALLOWLIST,
      "pty.open",
      "file.push",
      "unknown.method",
    ];
    const notificationMethods = [
      ...EXPECTED_CONTAINED_NOTIFICATION_ALLOWLIST,
      "backend.unknownNotification",
      "diagnostics.leak",
    ];

    const envelopes: FederationProtocolEnvelope[] = [
      ...requestMethods.map((method): FederationProtocolEnvelope => ({
        id: `req-${method}`,
        kind: "request",
        method,
        params: {},
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      })),
      ...notificationMethods.map((method): FederationProtocolEnvelope => ({
        id: `notif-${method}`,
        kind: "notification",
        method,
        params: {},
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      })),
      {
        id: "blob-1",
        kind: "blob_chunk",
        transferId: "t1",
        chunkIndex: 0,
        chunkCount: 1,
        totalSize: 1,
        sha256: "deadbeef",
        name: "a.bin",
        inputType: "localFile",
        data: new Uint8Array([1]),
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      },
      {
        id: "resp-1",
        kind: "response",
        requestId: "req-1",
        result: {},
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      },
      {
        id: "err-1",
        kind: "error",
        requestId: "req-1",
        error: { code: "failed", message: "boom" },
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      },
      {
        id: "svc-1",
        kind: "service_data",
        streamId: "s1",
        seq: 0,
        data: new Uint8Array([1]),
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      },
    ];

    // Confirm every FederationProtocolEnvelope["kind"] variant is exercised.
    const coveredKinds = new Set(envelopes.map((env) => env.kind));
    for (const kind of Object.keys(ALL_ENVELOPE_KINDS_MAP) as Array<FederationProtocolEnvelope["kind"]>) {
      expect(coveredKinds.has(kind), `missing envelope kind ${kind}`).toBe(true);
    }

    let checked = 0;
    let refusedCount = 0;
    let allowedCount = 0;
    for (const role of roles) {
      for (const relayed of [false, true]) {
        const sent: FederationProtocolEnvelope[] = [];
        const sentBackpressure: FederationProtocolEnvelope[] = [];
        const audits: unknown[] = [];
        const transport = {
          sendEnvelope(env: FederationProtocolEnvelope): void {
            sent.push(env);
          },
          async sendEnvelopeWithBackpressure(env: FederationProtocolEnvelope): Promise<void> {
            sentBackpressure.push(env);
          },
        };
        installOwnerEgressPolicy(transport, role, "owner", (event) => audits.push(event));

        for (const base of envelopes) {
          const env: FederationProtocolEnvelope = {
            ...base,
            sourceInstanceId: relayed ? "other_peer" : "owner",
          };
          const expectedRefuse =
            role === "contained"
            && !relayed
            && (
              (env.kind === "request" && !EXPECTED_CONTAINED_REQUEST_ALLOWLIST.has(env.method))
              || (env.kind === "notification" && !EXPECTED_CONTAINED_NOTIFICATION_ALLOWLIST.has(env.method))
              || env.kind === "blob_chunk"
            );

          const beforeSent = sent.length;
          const beforeBackpressure = sentBackpressure.length;
          const beforeAudits = audits.length;
          if (expectedRefuse) {
            expect(() => transport.sendEnvelope(env)).toThrow("capability_denied");
            await expect(transport.sendEnvelopeWithBackpressure(env)).rejects.toThrow("capability_denied");
            expect(sent.length).toBe(beforeSent);
            expect(sentBackpressure.length).toBe(beforeBackpressure);
            expect(audits.length).toBe(beforeAudits + 2);
            expect(() => assertFederationEgress("contained", env)).toThrow("capability_denied");
            refusedCount += 1;
          } else {
            transport.sendEnvelope(env);
            await transport.sendEnvelopeWithBackpressure(env);
            expect(sent.length).toBe(beforeSent + 1);
            expect(sentBackpressure.length).toBe(beforeBackpressure + 1);
            expect(audits.length).toBe(beforeAudits);
            allowedCount += 1;
          }
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(1_100);
    expect(refusedCount).toBeGreaterThan(allBackendMethods.length);
    expect(allowedCount).toBeGreaterThan(0);
  });

  it("exhaustively verifies Federation session policy across all protocol versions, peer states, and capability sets", () => {
    const versions = [0, FEDERATION_PROTOCOL_VERSION, FEDERATION_PROTOCOL_VERSION + 1];
    const basePeer: FederationPeerSummary = {
      id: "peer_1",
      label: "Peer 1",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation", "gateway_relay"],
    };
    const peerVariants: Array<{ label: string; peer: FederationPeerSummary | undefined }> = [
      { label: "missing", peer: undefined },
      { label: "active_full", peer: { ...basePeer, permissionRole: "full" } },
      { label: "active_contained", peer: { ...basePeer, permissionRole: "contained" } },
      { label: "active_default", peer: { ...basePeer, permissionRole: undefined } },
      { label: "revoked_status", peer: { ...basePeer, status: "revoked" } },
      { label: "revoked_timestamp", peer: { ...basePeer, revokedAt: 123 } },
    ];
    const capSets: readonly (readonly FederationCapability[])[] = [
      [],
      ["gateway_relay"],
      ["thread_navigation", "gateway_relay"],
      ["thread_detail"],
    ];

    let checked = 0;
    for (const protocolVersion of versions) {
      for (const { peer } of peerVariants) {
        for (const requestedCapabilities of capSets) {
          const decision = evaluateFederationSessionPolicy({
            peer,
            protocolVersion,
            requestedCapabilities,
          });
          if (protocolVersion !== FEDERATION_PROTOCOL_VERSION) {
            expect(decision.accepted).toBe(false);
          } else if (!peer || peer.status === "revoked" || peer.revokedAt !== undefined) {
            expect(decision.accepted).toBe(false);
          } else if (requestedCapabilities.length === 0) {
            expect(decision.accepted).toBe(false);
          } else {
            expect(decision.accepted).toBe(true);
            if (decision.accepted && peer.permissionRole === "contained") {
              expect(decision.capabilities).not.toContain("gateway_relay");
            }
          }
          checked += 1;
        }
      }
    }
    expect(checked).toBe(72);
  });

  it("exhaustively verifies RBAC isolation across platforms, buckets, scopes, and built-in roles", () => {
    const platforms: readonly MessagingChannelKind[] = ["slack", "discord", "telegram"];
    const subjects: readonly RbacSubject[] = [
      { kind: "actor", platform: "slack", actorId: "u1" },
      { kind: "bucket", platform: "slack", bucket: "channel_any_user" },
      { kind: "bucket", platform: "slack", bucket: "channel_any_user", scopeId: "c1" },
      { kind: "bucket", platform: "slack", bucket: "dm_any_workspace_user" },
    ];
    const admittedOptions = [
      { channelBucket: false, dmBucket: false },
      { channelBucket: true, dmBucket: false },
      { channelBucket: false, dmBucket: true },
      { channelBucket: true, dmBucket: true },
    ];

    let checked = 0;
    let matchedCount = 0;
    let rejectedCount = 0;
    for (const role of BUILT_IN_ROLES) {
      const expectedRolePerms = new Set(role.permissions);
      const isAdmin = role.id === RBAC_BUILT_IN_ROLE_IDS.admin;
      expect(expectedRolePerms.has("thread.execution.full_access")).toBe(isAdmin);
      expect(expectedRolePerms.has("federation.remote_control")).toBe(isAdmin);

      for (const subject of subjects) {
        for (const reqPlatform of platforms) {
          for (const reqActorId of ["u1", "u2"]) {
            for (const reqConvId of ["c1", "c2"]) {
              for (const admittedVia of admittedOptions) {
                const res = resolveEffectivePermissions({
                  platform: reqPlatform,
                  actorId: reqActorId,
                  conversationId: reqConvId,
                  admittedVia,
                  roles: BUILT_IN_ROLES,
                  attachments: [{ subject, roleIds: [role.id] }],
                });

                const expectedMatch =
                  subject.platform === reqPlatform
                  && (
                    subject.kind === "actor"
                      ? subject.actorId === reqActorId
                      : subject.bucket === "channel_any_user"
                        ? admittedVia.channelBucket
                          && (subject.scopeId === undefined || subject.scopeId === reqConvId)
                        : admittedVia.dmBucket
                  );

                expect(res.rejected).toBe(!expectedMatch);
                if (expectedMatch) {
                  expect(res.roleIds).toEqual([role.id]);
                  expect(res.permissions).toEqual(expectedRolePerms);
                  expect(res.permissions.has("thread.execution.full_access")).toBe(isAdmin);
                  expect(res.permissions.has("federation.remote_control")).toBe(isAdmin);
                  matchedCount += 1;
                } else {
                  expect(res.roleIds).toEqual([]);
                  expect(res.permissions.size).toBe(0);
                  rejectedCount += 1;
                }
                checked += 1;
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(BUILT_IN_ROLES.length * subjects.length * platforms.length * 2 * 2 * 4);
    expect(matchedCount).toBeGreaterThan(0);
    expect(rejectedCount).toBeGreaterThan(0);
  });
});
