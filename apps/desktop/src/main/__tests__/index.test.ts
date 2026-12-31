import childProcess from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import fc from "fast-check";
import legacyOwnerBoot from "./fixtures/legacy-owner-boot.json";
import { recordOwnerCalls, recordCall, assertOwnerHooksBeforeWork } from "./helpers/owner-startup-recording";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { resolve } from "node:path";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import type { BrowserWindow } from "electron";
import type {
  applyRememberedLinuxPasswordStore,
  relaunchForLinuxSecretStore,
} from "../shell/linux-password-store";
import { ElectronQuitModel } from "./helpers/electron-quit-model";

const leaseManagerState = vi.hoisted(() => ({ constructed: false }));

const appEventHandlers = new Map<string, (...args: unknown[]) => void>();
const powerMonitorEventHandlers = new Map<string, (...args: unknown[]) => void>();
const processEventHandlers = new Map<string, (...args: unknown[]) => void>();
// Captures the listeners createMainWindow's return value registers via
// `window.on(...)` — lets tests drive the main window's "close" handler
// (quit-on-main-window-close).
const mainRenderer = new EventEmitter();
const mainWindowHandlers = new Map<string, (...args: unknown[]) => void>();
const installWindowFrameSyncMock = vi.fn();
const wireWindowControlsBridgeMock = vi.fn();
const createMainWindowMock = vi.fn();
const rearmHotCpuProfileMock = vi.fn(() => false);
const listRearmableHotCpuProfilesMock = vi.fn(async () => []);
const stopWindowDiagnosticsMock = vi.fn<() => Promise<void>>();
const registerAppServerIpcHandlersMock = vi.fn();
const registerNativeVoiceIpcHandlersMock = vi.fn();
const registerAudioTranscriptionIpcMock = vi.fn();
const installPermissionPolicyMock = vi.fn();
const nativeVoiceMediaRulesFixture = { check: vi.fn(), request: vi.fn() };
const startAppServerOwnerNavigationMock = vi.fn(async () => undefined);
const pruneOperatorRequestsMock = vi.fn();
const disposeAppServerIpcHandlersMock = vi.fn();
const closeDesktopSettingsCommandDiscoveryMock = vi.fn<() => Promise<void>>();
const preparePrPollingShutdownMock = vi.fn();
const registerAgentIpcHandlersMock = vi.fn();
const disposeAgentIpcHandlersMock = vi.fn();
const registerScheduledActionIpcHandlersMock = vi.fn();
const disposeScheduledActionIpcHandlersMock = vi.fn();
const disposeScheduledThreadActionServiceMock = vi.fn();
const startScheduledThreadActionServiceMock = vi.fn();
const startDesktopAutomationServiceMock = vi.fn();
const registerApplicationIpcHandlersMock = vi.fn();
const disposeApplicationIpcHandlersMock = vi.fn();
const registerAutomationIpcHandlersMock = vi.fn();
const registerPersonaIpcMock = vi.fn();
const disposeAutomationIpcHandlersMock = vi.fn();
const registerAppMetadataIpcHandlersMock = vi.fn();
const disposeAppMetadataIpcHandlersMock = vi.fn();
const registerClipboardIpcHandlersMock = vi.fn();
const disposeClipboardIpcHandlersMock = vi.fn();
const registerAppIconDragIpcHandlersMock = vi.fn();
const disposeAppIconDragIpcHandlersMock = vi.fn();
const registerAppUpdateIpcHandlersMock = vi.fn();
const disposeAppUpdateIpcHandlersMock = vi.fn();
const initAutoUpdaterMock = vi.fn();
const rebindAutoUpdaterConfigStoreSubscriptionMock = vi.fn();
const checkForAppUpdatesNowMock = vi.fn();
const showAppLogWindowMock = vi.fn();
const showChangelogWindowMock = vi.fn();
const showLicenseWindowMock = vi.fn();
const showThirdPartyNoticesWindowMock = vi.fn();
const registerImageNormalizationIpcHandlersMock = vi.fn();
const disposeImageNormalizationIpcHandlersMock = vi.fn();
const registerIntegratedTerminalIpcHandlersMock = vi.fn();
const disposeIntegratedTerminalIpcHandlersMock = vi.fn();
const registerDiagnosticsIpcHandlersMock = vi.fn();
const disposeDiagnosticsIpcHandlersMock = vi.fn();
const stopAllCodexEnvironmentDetachedCommandsMock = vi.fn(() => 0);
const registerComposerDraftIpcHandlersMock = vi.fn();
const disposeComposerDraftIpcHandlersMock = vi.fn();
const registerFederationIpcHandlersMock = vi.fn();
const disposeFederationIpcHandlersMock = vi.fn();
const disposeThreadTodoIpcHandlersMock = vi.fn();
const registerStarMapIpcHandlersMock = vi.fn();
const disposeStarMapIpcHandlersMock = vi.fn();
const registerPreloadLogIpcHandlersMock = vi.fn();
const disposePreloadLogIpcHandlersMock = vi.fn();
const registerProfilesIpcHandlersMock = vi.fn();
const disposeProfilesIpcHandlersMock = vi.fn();
const listDesktopPwrAgentProfilesMock = vi.fn();
const openDesktopPwrAgentProfileMock = vi.fn();
const registerRendererErrorIpcHandlersMock = vi.fn();
const disposeRendererErrorIpcHandlersMock = vi.fn();
const registerBootInfoIpcHandlersMock = vi.fn();
const disposeBootInfoIpcHandlersMock = vi.fn();
const registerQuitBlockerIpcHandlersMock = vi.fn();
const disposeQuitBlockerIpcHandlersMock = vi.fn();
const registerRuntimeIdentityIpcHandlersMock = vi.fn();
const disposeRuntimeIdentityIpcHandlersMock = vi.fn();
const registerSettingsIpcHandlersMock = vi.fn();
const disposeSettingsIpcHandlersMock = vi.fn();
const registerWindowPointerIpcHandlersMock = vi.fn();
const disposeWindowPointerIpcHandlersMock = vi.fn();
const initializeMainLoggerMock = vi.fn();
const resolveMainLogProfileNameMock = vi.fn((decision: BootDecisionLike) => {
  switch (decision.kind) {
    case "open":
      return String(decision.profileName);
    case "missing-named-profile":
      return String(decision.requestedName);
    case "missing-default-profile":
      return String(decision.configuredName);
    case "no-profile-configured":
      return "bootstrap";
    default:
      return "bootstrap";
  }
});
const requestOpenSettingsMock = vi.fn();
const requestOpenNewThreadMock = vi.fn();
const requestQuitMock = vi.fn(async () => true);
const allowImmediateQuitMock = vi.fn();
const isQuitAllowedMock = vi.fn(() => true);
const mainLogInfoMock = vi.fn();
const mainLogWarnMock = vi.fn();
const mainLogErrorMock = vi.fn();
const initializeAppStateMock = vi.fn();
const runStartupStorageMaintenanceMock = vi.fn<typeof import("../storage-maintenance").runStartupStorageMaintenance>();
const disposeAppStateMock = vi.fn();
const stopProfileRuntimeHeartbeatRefreshMock = vi.fn();
const isAppStateInitializedMock = vi.fn();
const prewarmWindowsJobWrapperMock = vi.fn<() => Promise<void>>();
const messagingRuntimeStartMock = vi.fn<() => Promise<void>>();
const remoteBackendMock = vi.fn();
const federationRuntimeRestartMock = vi.fn<() => Promise<void>>();
const federationShutdownExitingMock = vi.fn();
const disposeDesktopFederationRuntimeMock = vi.fn<() => Promise<void>>();
const stopPeerOperatorRequestsMock = vi.fn();
const drainRemoteProjectClonesMock = vi.fn<() => Promise<void>>();
const connectedPeerTargetsMock = vi.fn(() => [] as Array<{
  target: { scope: "remote"; instanceId: string };
  label: string;
  capabilities: Array<
    | "event_subscriptions"
    | "remote_window"
    | "thread_detail"
    | "thread_navigation"
  >;
}>);
const federationPeerStatusChangedMock = vi.fn(
  (_listener?: (instanceId: string, status: string) => void) => () => {},
);
const federationPeerLabelsChangedMock = vi.fn(() => () => {});
const rendererEventSubscriptions = new Map<number, Array<{
  sourceInstanceId: string;
  eventClasses: string[];
}>>();
const setRemoteWindowEventSubscriptionMock = vi.fn((
  webContentsId: number,
  sourceInstanceId: string,
  capabilities: string[],
) => {
  const subscriptions = [{
    sourceInstanceId,
    eventClasses: [
      ...(capabilities.includes("thread_navigation")
        ? ["navigation", "star_map"]
        : []),
      ...(capabilities.includes("thread_detail") ? ["transcript"] : []),
    ],
  }];
  rendererEventSubscriptions.set(webContentsId, subscriptions);
  return subscriptions;
});
const clearRendererEventSubscriptionsMock = vi.fn((webContentsId: number) => {
  rendererEventSubscriptions.delete(webContentsId);
});
const rendererWantsRemoteEventMock = vi.fn((
  webContentsId: number,
  sourceInstanceId: string,
  eventClass: string,
) => rendererEventSubscriptions.get(webContentsId)?.some(
  (subscription) =>
    subscription.sourceInstanceId === sourceInstanceId
    && subscription.eventClasses.includes(eventClass),
) ?? false);
const messagingLeaseStartMock = vi.fn<() => Promise<void>>();
const messagingLeaseShutdownSyncMock = vi.fn();
const getRuntimeMessagingLeaseCoordinatorMock = vi.fn();
const getExistingRuntimeMessagingLeaseCoordinatorMock = vi.fn();
const federationLeaseShutdownSyncMock = vi.fn();
const getRuntimeFederationLeaseCoordinatorMock = vi.fn();
const getExistingRuntimeFederationLeaseCoordinatorMock = vi.fn();
const requestBindingRevokeAllForThreadMock = vi.fn();
const setMessagingArchiveCleanerMock = vi.fn();
const setMessagingAgentToolServiceMock = vi.fn();
const setMessagingWorkingUpdatesSettingsMock = vi.fn();
const setPwrAgentAppManagementHandlerMock = vi.fn();
const setPwrAgentStarMapHandlerMock = vi.fn();
const setPwrAgentFactoryHandlerMock = vi.fn();
const setPwrAgentOpenAIDecisionsHandlerMock = vi.fn();
const setPwrAgentFederationHandlerMock = vi.fn();
const setStarMapIntakeFederationHandlerFactoryMock = vi.fn();
const setFederatedThreadMessageHandlerMock = vi.fn();
const setFederatedThreadInspectionHandlerMock = vi.fn();
const setFederatedThreadMutationHandlerMock = vi.fn();
const setFederatedThreadReactionsHandlerMock = vi.fn();
const setFederatedThreadControlHandlerMock = vi.fn();
const setAgentThreadActionsMock = vi.fn();
const appServerArchiveThreadMock = vi.fn();
const appServerSetThreadPinMock = vi.fn();
const appServerMarkThreadSeenMock = vi.fn();
const synchronizeProviderRuntimeSelectionsMock = vi.fn(async () => undefined);
const listThreadsMock = vi.fn<(request?: unknown) => Promise<unknown[]>>();
const refreshProvidersAtStartupMock = vi.fn<() => Promise<void>>(
  async () => undefined,
);
const startThreadArchiveSweeperMock = vi.fn();
const scheduleTokenMiserLegacyCleanupMock = vi.fn();
const startupBackgroundMocks = {
  startCodexIdleThreadUnsubscriber: vi.fn(),
  startCodexAppServerRecycler: vi.fn(),
  startAcpIdleSessionCloser: vi.fn(),
  beginRestartContinuationDispatch: vi.fn(),
  resumeArchiveCleanupsAtStartup: vi.fn(async () => undefined),
  prepareTokenMiserRuntimeAtStartup: vi.fn(async () => undefined),
};
const disposeDesktopMessagingRuntimeMock = vi.fn();
const registerMessagingStatusIpcHandlersMock = vi.fn();
const disposeMessagingStatusIpcHandlersMock = vi.fn();
const registerMcpConnectionIpcHandlersMock = vi.fn();
const disposeMcpConnectionIpcHandlersMock = vi.fn();
const startMcpConnectionGatewayServiceMock = vi.fn<() => Promise<void>>();
const closeMcpConnectionGatewayServiceMock = vi.fn<() => Promise<void>>();
const registerMessagingRbacIpcHandlersMock = vi.fn();
const setApplicationMenuMock = vi.fn();
const activeProfileMenuItem = { checked: true };
const allMachinesMenuItem = { checked: false };
const buildFromTemplateMock = vi.fn((template: unknown) => ({
  kind: "menu",
  template,
  getMenuItemById: (id: string) => {
    if (id === "active-profile") return activeProfileMenuItem;
    if (id === "all-machines") return allMachinesMenuItem;
    return undefined;
  },
}));
const shellOpenExternalMock = vi.fn(async () => undefined);
const shellOpenPathMock = vi.fn(async () => "");
const shellShowItemInFolderMock = vi.fn();
const showMessageBoxSyncMock = vi.fn(() => 0);
const setNameMock = vi.fn();
const showAboutPanelMock = vi.fn();
const appFocusMock = vi.fn();
const getAppPathMock = vi.fn(() => "/test/app");
const getVersionMock = vi.fn(() => "1.0.0-alpha.0");
const whenReadyMock = vi.fn(() => Promise.resolve());
const appendSwitchMock = vi.fn();
const relaunchMock = vi.fn();
const exitMock = vi.fn();
const isEncryptionAvailableMock = vi.fn(() => true);
const getSelectedStorageBackendMock = vi.fn(() => "gnome_libsecret");
const applyRememberedLinuxPasswordStoreMock = vi.fn<typeof applyRememberedLinuxPasswordStore>();
const relaunchForLinuxSecretStoreMock = vi.fn<typeof relaunchForLinuxSecretStore>();
const quitMock = vi.fn();
const getAllWindowsMock = vi.fn<() => unknown[]>(() => []);
const dockSetIconMock = vi.fn();
const dockSetMenuMock = vi.fn();
const protocolHandleMock = vi.fn();
const protocolRegisterSchemesAsPrivilegedMock = vi.fn();
const nativeImageMock = {
  isEmpty: vi.fn(() => false),
};
const nativeImageCreateFromPathMock = vi.fn(() => nativeImageMock);
const startupProfilerInstance = {
  start: vi.fn<() => Promise<void>>(),
  stop: vi.fn<() => Promise<void>>(),
  attachWindow: vi.fn(),
};
const StartupCpuProfilerMock = vi.fn(function StartupCpuProfiler() {
  return startupProfilerInstance;
});
const resolveDeveloperModeMock = vi.fn(() => true);
const isCodexBootstrapDeferredMock = vi.fn(() => false);
const refreshStartupDiscoveryMock = vi.fn<() => Promise<void>>(
  async () => undefined,
);
const resolveCodexCommandMock = vi.fn(async () => ({ command: "/cached/codex", source: "config" as const }));
const resolveMcpGatewayEnabledMock = vi.fn(() => true);
const getDesktopSettingsServiceMock = vi.fn(() => ({
  resolveDeveloperMode: resolveDeveloperModeMock,
  isCodexBootstrapDeferred: isCodexBootstrapDeferredMock,
  refreshStartupDiscovery: refreshStartupDiscoveryMock,
  resolveCodexCommand: resolveCodexCommandMock,
  resolveMcpGatewayEnabled: resolveMcpGatewayEnabledMock,
  readModelsConfig: vi.fn(() => ({})),
  onOutpostModelProxySecretsChanged: vi.fn(() => () => undefined),
}));
const profileFocusRequestWatcherStopMock = vi.fn();
const resolveActiveProfileNameMock = vi.fn(() => "default");
const startProfileFocusRequestWatcherMock = vi.fn(() => ({
  stop: profileFocusRequestWatcherStopMock,
}));
// Default to the "happy path" boot decision so existing tests that
// don't care about the boot-decision branching continue to exercise
// the normal in-flight initialization. Tests that specifically want
// to cover bootstrap mode override this mock per-case.
type BootDecisionLike = Record<string, unknown>;
const resolveProfileBootDecisionMock = vi.fn<() => BootDecisionLike>(() => ({
  kind: "open",
  profileName: "default",
  profileDir: "/tmp/pwragent/profiles/default",
  source: "migration",
}));
const cleanupBootstrapProfileMock = vi.fn();
const buildDockProfileSnapshotMock = vi.fn(() => ({
  schemaVersion: 2 as const,
  pwragentHome: "/tmp/pwragent",
  defaultProfile: "default",
  profiles: [{ name: "default" }],
}));
const writeDockProfileSnapshotMock = vi.fn();

vi.mock("electron", () => ({
  session: { defaultSession: { fixture: "default-session" } },
  powerMonitor: {
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      powerMonitorEventHandlers.set(event, handler);
    }),
  },
  app: {
    setName: setNameMock,
    isPackaged: false,
    getAppPath: getAppPathMock,
    getPath: vi.fn((name: string) => `/tmp/${name}`),
    getVersion: getVersionMock,
    showAboutPanel: showAboutPanelMock,
    focus: appFocusMock,
    whenReady: whenReadyMock,
    commandLine: { appendSwitch: appendSwitchMock },
    relaunch: relaunchMock,
    exit: exitMock,
    dock: {
      setIcon: dockSetIconMock,
      setMenu: dockSetMenuMock,
    },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      appEventHandlers.set(event, handler);
    }),
    quit: quitMock,
  },
  BrowserWindow: {
    getAllWindows: getAllWindowsMock,
    getFocusedWindow: vi.fn(() => null),
    fromWebContents: (contents: unknown) => getAllWindowsMock().find(
      (window) => (window as { webContents: unknown }).webContents === contents,
    ),
  },
  safeStorage: {
    isEncryptionAvailable: isEncryptionAvailableMock,
    getSelectedStorageBackend: getSelectedStorageBackendMock,
  },
  Menu: {
    setApplicationMenu: setApplicationMenuMock,
    buildFromTemplate: buildFromTemplateMock,
  },
  shell: {
    openExternal: shellOpenExternalMock,
    openPath: shellOpenPathMock,
    showItemInFolder: shellShowItemInFolderMock,
  },
  dialog: {
    showMessageBoxSync: showMessageBoxSyncMock,
  },
  protocol: {
    handle: protocolHandleMock,
    registerSchemesAsPrivileged: protocolRegisterSchemesAsPrivilegedMock,
  },
  nativeImage: {
    createFromPath: nativeImageCreateFromPathMock,
  },
}));

vi.mock("../shell/linux-password-store", () => ({
  applyRememberedLinuxPasswordStore: applyRememberedLinuxPasswordStoreMock,
  relaunchForLinuxSecretStore: relaunchForLinuxSecretStoreMock,
}));

vi.mock("../shell/window", () => ({
  createMainWindow: createMainWindowMock,
  getRendererEntry: () => ({ kind: "file", value: "/fixture/renderer/index.html" }),
  isFederationWindowWebContents: vi.fn(() => false),
  listRearmableHotCpuProfiles: listRearmableHotCpuProfilesMock,
  rearmHotCpuProfile: rearmHotCpuProfileMock,
  rebindWindowConfigStoreSubscriptions: vi.fn(),
  stopWindowDiagnostics: stopWindowDiagnosticsMock,
  syncHotCpuProfilersFromSettings: vi.fn(),
}));

// A startup prewarm can leave its suspended no-op target behind on quick quit.
vi.mock("../windows-job-wrapper", () => ({
  prewarmWindowsJobWrapper: prewarmWindowsJobWrapperMock,
}));

vi.mock("../shell/app-menu-bridge", () => ({
  wireAppMenuBridge: vi.fn(),
}));

// Both reach `ipcMain` / `app.on`, which the electron mock above does not
// carry; they have their own tests.
vi.mock("../shell/window-controls-bridge", () => ({
  wireWindowControlsBridge: wireWindowControlsBridgeMock,
}));

vi.mock("../shell/window-frame-sync", () => ({
  installWindowFrameSync: installWindowFrameSyncMock,
}));

vi.mock("../shell/window-open-settings", () => ({
  registerSettingsWindowOpener: vi.fn(),
  requestOpenSettings: requestOpenSettingsMock,
}));

vi.mock("../shell/window-open-new-thread", () => ({
  requestOpenNewThread: requestOpenNewThreadMock,
}));

vi.mock("../shell/quit-manager", () => ({
  appQuitManager: {
    allowImmediateQuit: allowImmediateQuitMock,
    isQuitAllowed: isQuitAllowedMock,
  },
  requestQuit: requestQuitMock,
  getCurrentQuitBlockers: () => ({ count: 0 }),
}));

vi.mock("../shell/ipc/app-server", () => ({
  appServerService: {
    archiveThread: appServerArchiveThreadMock,
    setThreadPin: appServerSetThreadPinMock,
    markThreadSeen: appServerMarkThreadSeenMock,
  },
  registerAppServerIpcHandlers: registerAppServerIpcHandlersMock,
  startAppServerOwnerNavigation: startAppServerOwnerNavigationMock,
  disposeAppServerIpcHandlers: disposeAppServerIpcHandlersMock,
}));

vi.mock("../shell/ipc/agent-ipc", () => ({
  registerAgentIpcHandlers: registerAgentIpcHandlersMock,
  disposeAgentIpcHandlers: disposeAgentIpcHandlersMock,
}));

vi.mock("../shell/ipc/native-voice", () => ({
  nativeVoiceBusy: () => false,
  nativeVoiceMediaRules: nativeVoiceMediaRulesFixture,
  registerNativeVoiceIpcHandlers: registerNativeVoiceIpcHandlersMock,
}));

vi.mock("../shell/ipc/audio-transcription", () => ({
  registerAudioTranscriptionIpc: registerAudioTranscriptionIpcMock,
}));

vi.mock("../shell/permission-policy", () => ({
  installPermissionPolicy: installPermissionPolicyMock,
}));

vi.mock("../shell/ipc/thread-todos-ipc", () => ({
  registerThreadTodoIpcHandlers: vi.fn(),
  disposeThreadTodoIpcHandlers: disposeThreadTodoIpcHandlersMock,
}));

vi.mock("../shell/ipc/thread-pull-request-merge-ipc", () => ({
  registerThreadPullRequestMergeIpcHandlers: vi.fn(),
}));

vi.mock("../shell/ipc/codex-environment-editor-ipc", () => ({
  registerCodexEnvironmentEditorIpcHandlers: vi.fn(),
}));

vi.mock("../shell/ipc/operator-requests-ipc", () => ({
  registerOperatorRequestIpcHandlers: vi.fn(),
}));

vi.mock("../shell/ipc/project-search-ipc", () => ({
  registerProjectSearchIpcHandlers: vi.fn(),
}));

vi.mock("../shell/ipc/resource-checkout-ipc", () => ({
  registerResourceCheckoutIpcHandlers: vi.fn(),
}));

vi.mock("../resource-checkouts/checkout-runtime", () => {
  const service = { read: vi.fn(), subscribe: vi.fn() };
  return {
    initializeResourceCheckouts: vi.fn(async () => service),
    getResourceCheckoutService: vi.fn(() => service),
    disposeResourceCheckouts: vi.fn(async () => {}),
  };
});

vi.mock("../shell/ipc/agent-notifications-ipc", () => ({
  registerAgentNotificationIpcHandlers: vi.fn(),
}));

vi.mock("../shell/ipc/scheduled-actions-ipc", () => ({
  registerScheduledActionIpcHandlers: registerScheduledActionIpcHandlersMock,
  disposeScheduledActionIpcHandlers: disposeScheduledActionIpcHandlersMock,
}));

vi.mock("../scheduled-actions/scheduled-thread-action-service", () => ({
  initializeScheduledThreadActionService: () => ({ start: startScheduledThreadActionServiceMock }),
  disposeScheduledThreadActionService: disposeScheduledThreadActionServiceMock,
}));

vi.mock("../shell/ipc/applications", () => ({
  registerApplicationIpcHandlers: registerApplicationIpcHandlersMock,
  disposeApplicationIpcHandlers: disposeApplicationIpcHandlersMock,
}));

vi.mock("../shell/ipc/automation-ipc", () => ({
  registerAutomationIpcHandlers: registerAutomationIpcHandlersMock,
  disposeAutomationIpcHandlers: disposeAutomationIpcHandlersMock,
}));

vi.mock("../shell/ipc/persona-ipc", () => ({
  registerPersonaIpc: registerPersonaIpcMock,
}));

vi.mock("../shell/ipc/app-metadata", () => ({
  registerAppMetadataIpcHandlers: registerAppMetadataIpcHandlersMock,
  disposeAppMetadataIpcHandlers: disposeAppMetadataIpcHandlersMock,
}));

vi.mock("../shell/ipc/clipboard", () => ({
  registerClipboardIpcHandlers: registerClipboardIpcHandlersMock,
  disposeClipboardIpcHandlers: disposeClipboardIpcHandlersMock,
  requestPasteWithoutFormatting: vi.fn(),
}));

vi.mock("../shell/ipc/app-icon-drag", () => ({
  registerAppIconDragIpcHandlers: registerAppIconDragIpcHandlersMock,
  disposeAppIconDragIpcHandlers: disposeAppIconDragIpcHandlersMock,
}));

vi.mock("../shell/auto-updater", () => ({
  checkForAppUpdatesNow: checkForAppUpdatesNowMock,
  registerAppUpdateIpcHandlers: registerAppUpdateIpcHandlersMock,
  disposeAppUpdateIpcHandlers: disposeAppUpdateIpcHandlersMock,
  initAutoUpdater: initAutoUpdaterMock,
  rebindAutoUpdaterConfigStoreSubscription: rebindAutoUpdaterConfigStoreSubscriptionMock,
  subscribeAppUpdateNotices: () => () => {},
  readMessagingInstallTarget: () => undefined,
}));
vi.mock("../shell/ipc/app-update-notices", () => ({
  registerAppUpdateNoticeIpcHandlers: vi.fn(),
  disposeAppUpdateNoticeIpcHandlers: vi.fn(),
}));

const isUpdateInstallInProgressMock = vi.fn(() => false);
const isUpdateInstallUpdaterQuitReadyMock = vi.fn(() => false);
const setUpdateInstallPreparationHandlerMock = vi.fn();
vi.mock("../shell/update-install-state", () => ({
  isUpdateInstallInProgress: () => isUpdateInstallInProgressMock(),
  isUpdateInstallUpdaterQuitReady: () =>
    isUpdateInstallUpdaterQuitReadyMock(),
  setUpdateInstallPreparationHandler: setUpdateInstallPreparationHandlerMock,
}));

vi.mock("../shell/app-log-window", () => ({
  showAppLogWindow: showAppLogWindowMock,
}));

vi.mock("../shell/changelog-window", () => ({
  showChangelogWindow: showChangelogWindowMock,
}));

vi.mock("../shell/license-document-window", () => ({
  showLicenseWindow: showLicenseWindowMock,
  showThirdPartyNoticesWindow: showThirdPartyNoticesWindowMock,
}));

vi.mock("../shell/ipc/image-normalization", () => ({
  registerImageNormalizationIpcHandlers: registerImageNormalizationIpcHandlersMock,
  disposeImageNormalizationIpcHandlers: disposeImageNormalizationIpcHandlersMock,
}));

vi.mock("../shell/ipc/integrated-terminal", () => ({
  registerIntegratedTerminalIpcHandlers: registerIntegratedTerminalIpcHandlersMock,
  disposeIntegratedTerminalIpcHandlers: disposeIntegratedTerminalIpcHandlersMock,
}));

vi.mock("../shell/ipc/diagnostics", () => ({
  registerDiagnosticsIpcHandlers: registerDiagnosticsIpcHandlersMock,
  disposeDiagnosticsIpcHandlers: disposeDiagnosticsIpcHandlersMock,
}));

vi.mock("../app-server/codex-environment-runtime", () => ({
  stopAllCodexEnvironmentDetachedCommands:
    stopAllCodexEnvironmentDetachedCommandsMock,
}));

vi.mock("../shell/ipc/composer-drafts", () => ({
  registerComposerDraftIpcHandlers: registerComposerDraftIpcHandlersMock,
  disposeComposerDraftIpcHandlers: disposeComposerDraftIpcHandlersMock,
}));

vi.mock("../shell/ipc/federation", () => ({
  registerFederationIpcHandlers: registerFederationIpcHandlersMock,
  disposeFederationIpcHandlers: disposeFederationIpcHandlersMock,
}));

vi.mock("../shell/ipc/star-map", () => ({
  registerStarMapIpcHandlers: registerStarMapIpcHandlersMock,
  disposeStarMapIpcHandlers: disposeStarMapIpcHandlersMock,
}));

vi.mock("../shell/ipc/preload-log", () => ({
  registerPreloadLogIpcHandlers: registerPreloadLogIpcHandlersMock,
  disposePreloadLogIpcHandlers: disposePreloadLogIpcHandlersMock,
}));

vi.mock("../shell/ipc/profiles", () => ({
  registerProfilesIpcHandlers: registerProfilesIpcHandlersMock,
  disposeProfilesIpcHandlers: disposeProfilesIpcHandlersMock,
  listDesktopPwrAgentProfiles: listDesktopPwrAgentProfilesMock,
  listDesktopPwrAgentProfilesForMenu: () =>
    listDesktopPwrAgentProfilesMock().profiles,
  openDesktopPwrAgentProfile: openDesktopPwrAgentProfileMock,
}));

vi.mock("../shell/ipc/renderer-error", () => ({
  registerRendererErrorIpcHandlers: registerRendererErrorIpcHandlersMock,
  disposeRendererErrorIpcHandlers: disposeRendererErrorIpcHandlersMock,
}));

vi.mock("../shell/ipc/boot-info", () => ({
  registerBootInfoIpcHandlers: registerBootInfoIpcHandlersMock,
  disposeBootInfoIpcHandlers: disposeBootInfoIpcHandlersMock,
}));

vi.mock("../shell/ipc/quit-blockers", () => ({
  registerQuitBlockerIpcHandlers: registerQuitBlockerIpcHandlersMock,
  disposeQuitBlockerIpcHandlers: disposeQuitBlockerIpcHandlersMock,
}));

vi.mock("../shell/ipc/codex-user-update", () => ({
  registerCodexUserUpdateIpc: vi.fn(),
  disposeCodexUserUpdateIpc: vi.fn(),
}));

vi.mock("../shell/ipc/restart-gate", () => ({
  registerRestartGateIpcHandlers: vi.fn(),
  disposeRestartGateIpcHandlers: vi.fn(),
}));

vi.mock("../shell/ipc/launchpad-access-notice", () => ({
  registerLaunchpadAccessNoticeIpcHandlers: vi.fn(),
  disposeLaunchpadAccessNoticeIpcHandlers: vi.fn(),
}));

vi.mock("../shell/ipc/runtime-identity", () => ({
  registerRuntimeIdentityIpcHandlers: registerRuntimeIdentityIpcHandlersMock,
  disposeRuntimeIdentityIpcHandlers: disposeRuntimeIdentityIpcHandlersMock,
}));

vi.mock("../shell/ipc/settings", () => ({
  registerSettingsIpcHandlers: registerSettingsIpcHandlersMock,
  disposeSettingsIpcHandlers: disposeSettingsIpcHandlersMock,
}));

vi.mock("../shell/ipc/keybindings", () => ({
  registerKeybindingsIpcHandlers: vi.fn(),
  disposeKeybindingsIpcHandlers: vi.fn(),
  getKeybindingsSnapshot: vi.fn(() => ({ overrides: {}, filePath: "/tmp/keybindings.toml" })),
  onKeybindingsChanged: vi.fn(() => () => undefined),
}));

vi.mock("../shell/ipc/saved-prompts-ipc", () => ({
  registerSavedPromptsIpcHandlers: vi.fn(),
}));

vi.mock("../shell/ipc/window-pointer", () => ({
  registerWindowPointerIpcHandlers: registerWindowPointerIpcHandlersMock,
  disposeWindowPointerIpcHandlers: disposeWindowPointerIpcHandlersMock,
}));

vi.mock("../log", () => ({
  getMainLogFilePath: vi.fn(() => "/tmp/profile-dev.main.log"),
  initializeMainLogger: initializeMainLoggerMock,
  resolveMainLogProfileName: resolveMainLogProfileNameMock,
  switchMainLogProfile: vi.fn(),
  getMainLogger: vi.fn(() => ({
    info: mainLogInfoMock,
    warn: mainLogWarnMock,
    error: mainLogErrorMock,
  })),
}));

vi.mock("../messaging/messaging-runtime", () => { const mocked = {
  getDesktopMessagingRuntime: vi.fn(() => ({
    start: messagingRuntimeStartMock,
    requestBindingRevokeAllForThread: requestBindingRevokeAllForThreadMock,
    onPlatformStatus: vi.fn(() => () => {}),
    getPlatformStatuses: vi.fn(() => []),
    setAppUpdateControls: vi.fn(),
    endStartRetries: vi.fn(),
  })),
  disposeDesktopMessagingRuntime: disposeDesktopMessagingRuntimeMock,
}; return { ...mocked, initializeDesktopMessagingRuntime: mocked.getDesktopMessagingRuntime }; });

vi.mock("../federation/federation-runtime", () => { const mocked = {
  federationEventClassForMethod: vi.fn(() => "transcript"),
  setFederationMessagingPlatformStatusReader: vi.fn(),
  setFederationMessagingBindingRevoker: vi.fn(),
  getDesktopFederationRuntime: vi.fn(() => ({
    onRemoteBackendEvent: vi.fn(() => () => {}),
    setAgentEventPublisher: vi.fn(),
    setEnvironmentSetupProgressPublisher: vi.fn(),
    setFactoryPeerHandler: vi.fn(),
    factoryRevision: vi.fn(),
    prepareFactoryLocalIdentity: vi.fn().mockResolvedValue(undefined),
    localFederationInstanceId: () => "pwr_local",
    factoryLocalIdentity: () => ({ instanceId: "pwr_local", machineId: "mach_local" }),
    setRemoteProjectService: vi.fn(),
    abortRemoteProjectClones: vi.fn(),
    drainRemoteProjectClones: drainRemoteProjectClonesMock,
    shutdown: { exiting: federationShutdownExitingMock },
    hydrateLiveThreadMessageOrigin: (event: AgentEvent) => event,
    restart: federationRuntimeRestartMock,
    remoteBackend: remoteBackendMock,
    connectedPeerTargets: connectedPeerTargetsMock,
    onPeerStatusChanged: federationPeerStatusChangedMock,
    onPeerLabelsChanged: federationPeerLabelsChangedMock,
    setRemoteWindowEventSubscription: setRemoteWindowEventSubscriptionMock,
    clearRendererEventSubscriptions: clearRendererEventSubscriptionsMock,
    rendererWantsRemoteEvent: rendererWantsRemoteEventMock,
  })),
  disposeDesktopFederationRuntime: disposeDesktopFederationRuntimeMock,
}; return { ...mocked, initializeDesktopFederationRuntime: mocked.getDesktopFederationRuntime, getExistingDesktopFederationRuntime: mocked.getDesktopFederationRuntime }; });

vi.mock("../runtime-messaging-lease", () => { const mocked = {
  disposeRuntimeMessagingLeaseCoordinator: vi.fn(),
  getRuntimeMessagingLeaseCoordinator: getRuntimeMessagingLeaseCoordinatorMock,
  getExistingRuntimeMessagingLeaseCoordinator:
    getExistingRuntimeMessagingLeaseCoordinatorMock,
}; return { ...mocked, initializeRuntimeMessagingLeaseCoordinator: mocked.getRuntimeMessagingLeaseCoordinator }; });

vi.mock("../runtime-federation-lease", () => { const mocked = {
  disposeRuntimeFederationLeaseCoordinator: vi.fn(),
  getRuntimeFederationLeaseCoordinator: getRuntimeFederationLeaseCoordinatorMock,
  getExistingRuntimeFederationLeaseCoordinator:
    getExistingRuntimeFederationLeaseCoordinatorMock,
}; return { ...mocked, initializeRuntimeFederationLeaseCoordinator: mocked.getRuntimeFederationLeaseCoordinator }; });

const getAppStateModeMock = vi.fn<() => "active-profile" | "bootstrap" | null>(() => "active-profile");
vi.mock("../state/app-state", () => ({
  initializeAppState: initializeAppStateMock,
  hadExistingAppStateDatabase: vi.fn(() => true),
  getAppStateDb: vi.fn(() => ({ raw: { prepare: () => ({ all: () => [] }) }, getMeta: () => undefined })),
  getAppStateMode: () => getAppStateModeMock(),
  disposeAppState: disposeAppStateMock,
  markProfileRendererReady: vi.fn(),
  stopProfileRuntimeHeartbeatRefresh: stopProfileRuntimeHeartbeatRefreshMock,
  isAppStateInitialized: isAppStateInitializedMock,
  getAppOverlayStore: vi.fn(() => ({
    rememberRemoteThreadTarget: vi.fn(),
    listRemoteThreadTargets: vi.fn(),
  })),
  recordBootDecision: vi.fn(),
}));

vi.mock("../storage/desktop-runtime-storage", async () => ({
  ...await vi.importActual<typeof import("../storage/desktop-runtime-storage")>("../storage/desktop-runtime-storage"),
  createThreadReviewStorage: () => ({ trackingStartedAt: () => 1 }),
  createResearchStorage: () => ({
    activeRuns: () => [],
    get: vi.fn(),
    runIdForStartKey: vi.fn(),
    create: vi.fn(() => { throw new Error("Startup must not create research work"); }),
    append: vi.fn(() => { throw new Error("Startup has no active research runs"); }),
  }),
}));

vi.mock("../storage/desktop-operator-request-storage", () => ({
  createOperatorRequestStorage: () => ({ prune: pruneOperatorRequestsMock }),
}));

vi.mock("../storage-maintenance", () => ({
  runStartupStorageMaintenance: runStartupStorageMaintenanceMock,
  interruptStartupStorageMaintenance: vi.fn(async () => {}),
}));

vi.mock("../settings/desktop-settings-singleton", () => { const mocked = {
  closeDesktopSettingsCommandDiscovery: closeDesktopSettingsCommandDiscoveryMock,
  disposeDesktopConfigStore: vi.fn(),
  disposeDesktopSettingsService: vi.fn(),
  getDesktopConfigStore: vi.fn(() => ({
    read: vi.fn((domain: string) =>
      domain === "onboarding"
        ? { completed: !isCodexBootstrapDeferredMock() }
        : { settings: { developerMode: resolveDeveloperModeMock() } },
    ),
    subscribe: vi.fn(() => () => undefined),
    subscribeCodexModelProviders: vi.fn(() => () => undefined),
  })),
  getDesktopSettingsService: getDesktopSettingsServiceMock,
}; return { ...mocked, initializeDesktopSettingsService: mocked.getDesktopSettingsService }; });

vi.mock("../profile", () => ({
  resolvePwragentRoot: vi.fn(() => resolve(process.env.PWRAGENT_HOME ?? "test-pwragent-root")),
  PWRAGENT_PROFILE_AUTO_CREATE_ENV: "PWRAGENT_PROFILE_AUTO_CREATE",
  buildDockProfileSnapshot: buildDockProfileSnapshotMock,
  findLiveProfileRuntimeMarkers: vi.fn(() => []),
  requestProfileInstanceFocus: vi.fn(() => false),
  resolveActiveProfileDir: vi.fn(() => resolve(process.env.PWRAGENT_HOME ?? "test-pwragent-root", "profiles", "default")),
  resolveActiveProfileName: resolveActiveProfileNameMock,
  resolveProfileDir: vi.fn((name: string) => resolve(process.env.PWRAGENT_HOME ?? "test-pwragent-root", "profiles", name)),
  setActiveProfileNameForBootstrapGraduation: vi.fn((name: string) => name),
  getProcessRuntimeIdentity: () => ({ instanceId: "runtime-v2-startup-fixture", startedAt: 1 }),
  isProcessAlive: vi.fn((pid: number) => pid === process.pid),
  isProfileRuntimeIdentityLive: vi.fn(() => false),
  startProfileFocusRequestWatcher: startProfileFocusRequestWatcherMock,
  resolveProfileBootDecision: resolveProfileBootDecisionMock,
  cleanupBootstrapProfile: cleanupBootstrapProfileMock,
  writeDockProfileSnapshot: writeDockProfileSnapshotMock,
}));

const runtimeMessagingLeaseCoordinatorMock = {
  start: messagingLeaseStartMock,
  shutdownSync: messagingLeaseShutdownSyncMock,
  stopRecovery: vi.fn(),
};

const runtimeFederationLeaseCoordinatorMock = {
  snapshot: () => ({ leaseHeld: false }),
  shutdownSync: federationLeaseShutdownSyncMock,
  stopRecovery: vi.fn(),
};

vi.mock("../app-server/backend-registry", () => { const mocked = {
  getExistingDesktopBackendRegistry: vi.fn(() => ({
    ...startupBackgroundMocks,
    startThreadArchiveSweeper: startThreadArchiveSweeperMock,
    stopRunningTurnsForShutdown: vi.fn(async () => undefined),
  })),
  getDesktopBackendRegistry: vi.fn(() => ({
    setCreationNavigationReader: vi.fn(),
    setFactoryPoolPathLookup: vi.fn(),
    setForgeReadHandlers: vi.fn(),
    setForgePrToolHandler: vi.fn(),
    setForgeToolPolicyResolver: vi.fn(),
    setForgeToolRuleWriter: vi.fn(),
    setForgeProjectLabelResolver: vi.fn(),
    setThreadPullRequestStatusToolHandler: vi.fn(),
    setThreadPullRequestCanonicalizer: vi.fn(),
    setReviewPullRequestLookup: vi.fn(),
    setStackThreadActivityReader: vi.fn(),
    setPullRequestReferenceResolver: vi.fn(),
    setThreadPrimaryGitRepositoryReader: vi.fn(),
    setThreadAutoCompactionReader: vi.fn(),
    setThreadTurnRecoveryReader: vi.fn(),
    setThreadTurnRecoveryController: vi.fn(),
    setThreadTurnRecoveryOperatorActivityHook: vi.fn(),
    setThreadProjectRepositoryResolver: vi.fn(),
    setLocalPullRequestAuthorityResolver: vi.fn(),
    setThreadMaintenanceToolHandler: vi.fn(),
    setResearchHandler: vi.fn(),
    setResourceCheckoutHandler: vi.fn(),
    setThreadDependencyToolHandler: vi.fn(),
    setThreadDependenciesPeerHandler: vi.fn(),
    setThreadPrWatchesPeerHandler: vi.fn(),
    setThreadPullRequestWatchToolHandler: vi.fn(),
    setDirectoryGitStatusWriter: vi.fn(),
    setThreadPullRequestDetachHandler: vi.fn(),
    setThreadPullRequestRefreshHandler: vi.fn(),
    setProjectForgeAutomationHandler: vi.fn(),
    setThreadGitWorkingStateRefreshHandler: vi.fn(),
    setThreadPrAutoDispatchHandler: vi.fn(),
    onCodexAppServerRestartStatusChanged: vi.fn(() => () => {}),
    onThreadArchiveSweepStatusChanged: vi.fn(() => () => {}),
    ...startupBackgroundMocks,
    onEvent: vi.fn(() => () => {}),
    synchronizeProviderRuntimeSelections: synchronizeProviderRuntimeSelectionsMock,
    listThreads: listThreadsMock,
    markStartupProviderRefreshPending: vi.fn(),
    refreshProvidersAtStartup: refreshProvidersAtStartupMock,
    scheduleTokenMiserLegacyCleanup: scheduleTokenMiserLegacyCleanupMock,
    setMessagingAgentToolService: setMessagingAgentToolServiceMock,
    setKnowledgeService: vi.fn(),
    setEmbeddingAgentTool: vi.fn(),
    setProjectSearchTool: vi.fn(),
    setMessagingWorkingUpdatesSettings: setMessagingWorkingUpdatesSettingsMock,
    setPwrAgentAppManagementHandler: setPwrAgentAppManagementHandlerMock,
    getAppManagementRuntimeId: vi.fn(() => "fixture-runtime"),
    canManagePwrAgent: vi.fn(async () => false),
    prepareAgentRestartVerification: vi.fn(async () => () => {}),
    setPwrAgentStarMapHandler: setPwrAgentStarMapHandlerMock,
    setPwrAgentFactoryHandler: setPwrAgentFactoryHandlerMock,
    setSetupProposals: vi.fn(),
    setPwrAgentThreadTodoHandler: vi.fn(),
    listPendingServerRequests: vi.fn(() => []),
    setPwrAgentOpenAIDecisionsHandler: setPwrAgentOpenAIDecisionsHandlerMock,
    setPwrAgentFederationHandler: setPwrAgentFederationHandlerMock,
    setAgentCreatedThreadObserver: vi.fn(),
    setStarMapIntakeFederationHandlerFactory:
      setStarMapIntakeFederationHandlerFactoryMock,
    setFederatedThreadMessageHandler: setFederatedThreadMessageHandlerMock,
    setLocalFederationInstanceId: vi.fn(),
    setFederatedThreadInspectionHandler:
      setFederatedThreadInspectionHandlerMock,
    setFederatedThreadMutationHandler: setFederatedThreadMutationHandlerMock,
    setFederatedThreadReactionsHandler: setFederatedThreadReactionsHandlerMock,
    setFederatedThreadControlHandler: setFederatedThreadControlHandlerMock,
    setAgentThreadActions: setAgentThreadActionsMock,
    setMessagingArchiveCleaner: setMessagingArchiveCleanerMock,
  })),
}; return { ...mocked, initializeDesktopBackendRegistry: mocked.getDesktopBackendRegistry }; });

vi.mock("../shell/ipc/messaging-status", () => ({
  registerMessagingStatusIpcHandlers: registerMessagingStatusIpcHandlersMock,
  disposeMessagingStatusIpcHandlers: disposeMessagingStatusIpcHandlersMock,
}));

vi.mock("../shell/ipc/mcp-connections", () => ({
  registerMcpConnectionIpcHandlers: registerMcpConnectionIpcHandlersMock,
  disposeMcpConnectionIpcHandlers: disposeMcpConnectionIpcHandlersMock,
}));

vi.mock("../mcp-connections/mcp-connection-gateway-service", () => { const mocked = {
  getMcpConnectionGatewayService: vi.fn(() => ({
    start: startMcpConnectionGatewayServiceMock,
    close: closeMcpConnectionGatewayServiceMock,
  })),
  disposeMcpConnectionGatewayService: vi.fn(async () => undefined),
}; return { ...mocked, initializeMcpConnectionGatewayService: mocked.getMcpConnectionGatewayService, getExistingMcpConnectionGatewayService: mocked.getMcpConnectionGatewayService }; });

vi.mock("../shell/ipc/messaging-rbac", () => ({
  registerMessagingRbacIpcHandlers: registerMessagingRbacIpcHandlersMock,
}));

vi.mock("../shell/diagnostics/startup-cpu-profiler", () => ({
  StartupCpuProfiler: StartupCpuProfilerMock,
}));

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve();
  }
}

describe("bootstrapApp", async () => {
  it.each(["active-profile", "bootstrap"] as const)("the production main entry installs its host before owner access (%s)", async (mode) => {
    if (mode === "bootstrap") resolveProfileBootDecisionMock.mockReturnValue({ kind: "no-profile-configured" });
    const host = await import("../owner-host");
    expect(() => host.getOwnerHostServices()).toThrow(/before startOwnerServices/);
    const events: string[] = [];
    const install = host.installOwnerHostServices;
    vi.spyOn(host, "installOwnerHostServices").mockImplementation((services) => {
      install(services);
      expect(host.getOwnerHostServices()).toBe(services);
      events.push("host-installed");
    });
    const modules = await Promise.all([
      import("../app-server/backend-registry"),
      import("../app-server/desktop-app-server-service"),
      import("../settings/desktop-settings-singleton"),
      import("../settings/config-store/desktop-config-store-singleton"),
      import("../federation/federation-runtime"),
      import("../messaging/messaging-runtime"),
      import("../runtime-lease-manager"),
      import("../runtime-federation-lease"),
      import("../runtime-messaging-lease"),
      import("../mcp-connections/mcp-connection-gateway-service"),
      import("../scheduled-actions/scheduled-thread-action-service"),
      import("../automations/desktop-automation-service"),
    ]);
    for (const namespace of modules) {
      const getters = namespace as unknown as Record<string, () => unknown>;
      for (const [name, getter] of Object.entries(getters)) {
        if (!/^get(?:Desktop|Runtime|McpConnection|ScheduledThreadAction)/.test(name) || typeof getter !== "function") continue;
        const original = vi.isMockFunction(getter) ? getter.getMockImplementation() : getter;
        const observer = vi.spyOn(getters, name);
        observer.mockImplementation(() => {
          host.getOwnerHostServices();
          events.push(name);
          return original?.();
        });
        if (original) onTestFinished(() => { observer.mockImplementation(original); });
      }
    }
    // Calibrate the observer against the exact early-access failure before
    // loading the real thin entry, shell bootstrap and composition root.
    const registry = await import("../app-server/backend-registry");
    expect(() => registry.getDesktopBackendRegistry()).toThrow(/before startOwnerServices/);
    startupProfilerInstance.start.mockResolvedValue();
    await import("../index");
    await flushMicrotasks();
    expect(events[0]).toBe("host-installed");
    expect(events).toContain("getDesktopBackendRegistry");
    expect(events).toContain("getDesktopSettingsService");
    expect(events).toContain("getDesktopFederationRuntime");
    expect(createMainWindowMock).toHaveBeenCalled();
  });

  it.each(["desktop", "headless"] as const)("%s host preserves the recorded owner hooks and starts intake only after all bindings", async (hostName) => {
    const advisory = await import("../bundled-git-lfs-advisory");
    const pendingWakes = await import("../app-server/navigation-detail-service");
    const capabilities = await import("../app-server/owner-capabilities");
    const rendererSpy = vi.spyOn(capabilities, "subscribeLocalTranscript");
    onTestFinished(() => rendererSpy.mockRestore());
    const advisorySpy = vi.spyOn(advisory, "setBundledGitLfsAdvisory");
    const projectorSpy = vi.spyOn(pendingWakes, "setNavigationDetailPendingWakesProjector");
    const progress = await import("../managed-runtime-progress");
    const preview = await import("../messaging/inbound-preview-bus");
    const federation = await import("../federation/federation-runtime");
    const progressSpy = vi.spyOn(progress, "subscribeManagedRuntimeProgress");
    const previewSpy = vi.spyOn(preview, "setInboundPreviewSink");
    startupProfilerInstance.start.mockResolvedValue();
    if (hostName === "desktop") {
      await import("../index");
    } else {
      const profileDirectory = mkdtempSync(resolve(os.tmpdir(), "owner-host-equivalence-"));
      onTestFinished(() => rmSync(profileDirectory, { recursive: true, force: true }));
      const { createHeadlessOwnerHostServices } = await import("../headless/owner-host-services");
      const { startOwnerServices } = await import("../owner-services");
      const { issueProviderDiscoveryPermit } = await import("../settings/provider-discovery-permit");
      const host = createHeadlessOwnerHostServices({
        profileDirectory, onQuit: () => {},
        runtime: { version: "0.1.0", isPackaged: false, appRoot: profileDirectory, resourcesPath: resolve(profileDirectory, "resources") },
      });
      const owners = await startOwnerServices(host, { bootMode: "active-profile", startedAt: 0 });
      owners.prewarm(issueProviderDiscoveryPermit("startup"));
    }
    await flushMicrotasks();
    const { getDesktopBackendRegistry } = await import("../app-server/backend-registry");
    const { getDesktopAppServerService } = await import("../app-server/desktop-app-server-service");
    const service = getDesktopAppServerService();
    const { getDesktopFederationRuntime } = await import("../federation/federation-runtime");
    const { getDesktopConfigStore } = await import("../settings/desktop-settings-singleton");
    const records = [
      ...recordCall("factoryLaunch.recovery", service.installFactoryLaunchRecovery),
      ...recordCall("factoryLaunch.owner", service.installFactoryLaunchOwner),
      ...recordOwnerCalls(getDesktopBackendRegistry, "registry", /^(set|on)/),
      ...recordOwnerCalls(getDesktopFederationRuntime, "federation", /^(set|on)/),
      ...recordOwnerCalls(getDesktopConfigStore, "config", /^subscribe(CodexModelProviders)?$/),
      ...recordCall("renderer.subscribe", rendererSpy),
      ...recordCall("setBundledGitLfsAdvisory", advisorySpy),
      ...recordCall("setNavigationDetailPendingWakesProjector", projectorSpy),
      ...recordCall("subscribeManagedRuntimeProgress", progressSpy),
      ...recordCall("setFederationMessagingPlatformStatusReader", federation.setFederationMessagingPlatformStatusReader),
      ...recordCall("setFederationMessagingBindingRevoker", federation.setFederationMessagingBindingRevoker),
      ...recordCall("setInboundPreviewSink", previewSpy),
      ...recordCall("state.initialize", initializeAppStateMock),
      ...recordCall("maintenance.start", runStartupStorageMaintenanceMock),
      ...recordCall("operatorRequests.prune", pruneOperatorRequestsMock),
      ...recordCall("navigation.start", startAppServerOwnerNavigationMock),
      ...recordCall("scheduled.start", startScheduledThreadActionServiceMock),
      ...recordCall("automations.start", startDesktopAutomationServiceMock),
      ...recordCall("gateway.start", startMcpConnectionGatewayServiceMock),
      ...recordCall("federation.start", federationRuntimeRestartMock),
      ...recordCall("messaging.start", messagingLeaseStartMock),
      ...recordCall("threads.prewarm", listThreadsMock),
      ...recordCall("providers.refresh", refreshProvidersAtStartupMock),
    ];
    const uiOnlySubscribers = new Set([
      ...legacyOwnerBoot.uiOnlySubscribers.map((name) => name.replace(/getDesktopFederationRuntime\(\)/g, "federation")),
      "federation.onPeerLabelsChanged",
    ]);
    const events = records.sort((a, b) => a.order - b.order).map((record) => record.name).filter((name) => !uiOnlySubscribers.has(name));
    const legacy = legacyOwnerBoot.events.map((name) => name.replace(/getDesktopBackendRegistry\(\)/g, "registry")
      .replace(/getDesktopFederationRuntime\(\)/g, "federation"));
    const isHandler = (name: string) => /^(registry|federation)\.set/.test(name)
      || ["setBundledGitLfsAdvisory", "setNavigationDetailPendingWakesProjector",
        "setFederationMessagingPlatformStatusReader", "setFederationMessagingBindingRevoker",
        "setInboundPreviewSink"].includes(name);
    const legacyHandlers = legacy.filter(isHandler);
    // Include the owner handlers added after the boot recording.
    const coreHandlers = legacyHandlers.flatMap((name) => {
      if (name === "registry.setThreadPullRequestCanonicalizer") {
        return [name, "registry.setReviewPullRequestLookup", "registry.setStackThreadActivityReader"];
      }
      if (name === "registry.setPwrAgentAppManagementHandler") return ["registry.setResourceCheckoutHandler", name];
      if (name === "registry.setPwrAgentOpenAIDecisionsHandler") {
        return [name, "registry.setSetupProposals", "registry.setPwrAgentFactoryHandler", "registry.setResearchHandler"];
      }
      if (name === "registry.setFederatedThreadMutationHandler") return [name, "registry.setFederatedThreadReactionsHandler"];
      if (name === "setNavigationDetailPendingWakesProjector") return [name, "federation.setFactoryPeerHandler"];
      if (name === "registry.setMessagingAgentToolService") return [name, "registry.setMessagingWorkingUpdatesSettings"];
      if (name === "setFederationMessagingPlatformStatusReader") return [name, "setFederationMessagingBindingRevoker"];
      return [name];
    });
    const handlers = [
      "registry.setKnowledgeService",
      "registry.setEmbeddingAgentTool",
      "registry.setProjectSearchTool",
      "registry.setCreationNavigationReader",
      "federation.setRemoteProjectService",
      ...coreHandlers,
      "registry.setThreadAutoCompactionReader",
      "registry.setThreadTurnRecoveryReader",
      "registry.setThreadTurnRecoveryController",
      "registry.setThreadTurnRecoveryOperatorActivityHook",
      "registry.setPwrAgentThreadTodoHandler",
    ];
    expect(events.filter(isHandler)).toEqual([...handlers, "registry.setFactoryPoolPathLookup"]);
    // A single owner listener now carries the renderer subscription.
    expect(events.filter(name => name === "transcripts.subscribe")).toHaveLength(1);
    // Core subscribers retain their recorded order.
    const coreSubscriber = /^(maintenance|working|renderer)\.subscribe$/;
    expect(events.filter((name) => coreSubscriber.test(name)))
      .toEqual(legacy.filter((name) => coreSubscriber.test(name)));
    const starts: Record<string, string> = {
      runStartupStorageMaintenance: "maintenance.start",
      startAppServerOwnerNavigation: "navigation.start",
      getScheduledThreadActionService: "scheduled.start",
      getDesktopAutomationService: "automations.start",
      "getMcpConnectionGatewayService().start": "gateway.start",
      "getDesktopFederationRuntime().restart": "federation.start",
      "getRuntimeMessagingLeaseCoordinator().start": "messaging.start",
    };
    const originalStarts = legacyOwnerBoot.events.flatMap((name) => starts[name.replace(/\s+/g, "")] ?? []);
    expect(events.filter((name) => name.endsWith(".start"))).toEqual(originalStarts);
    expect(events.filter((name) => name.startsWith("config."))).toEqual([
      ...(hostName === "desktop" && process.platform === "darwin" && process.arch === "arm64" ? ["config.subscribe"] : []),
      "config.subscribe",
      "config.subscribe",
      // [observability]: a saved Telemetry export change reaches the hub.
      "config.subscribe",
      "config.subscribe",
      "config.subscribeCodexModelProviders",
      "config.subscribe",
    ]);
    expect(events.filter((name) => name.startsWith("federation.on"))).toEqual([
      "federation.onRemoteBackendEvent",
      "federation.onRemoteBackendEvent",
    ]);
    expect(events.filter((name) => name.startsWith("registry.on"))).toEqual([
      "registry.onEvent",
      "registry.onCodexAppServerRestartStatusChanged",
      "registry.onThreadArchiveSweepStatusChanged",
    ]);
    expect(events.filter((name) => name === "factoryWorktreePool.subscribe")).toHaveLength(1);
    assertOwnerHooksBeforeWork(events, ["registry.setFactoryPoolPathLookup"], ["factoryWorktreePool.subscribe"]);
    assertOwnerHooksBeforeWork(events, [...coreHandlers, "research.subscribe", "factoryAutopilot.subscribe"], ["maintenance.start"]);
    // Both owners observe Factory Autopilot turn/queue lifecycle and mount membership before navigation and intake start.
    expect(events.filter((name) => name === "factoryAutopilot.subscribe")).toHaveLength(1);
    expect(events.filter((name) => name === "operatorRequestMounts.subscribe")).toHaveLength(1);
    assertOwnerHooksBeforeWork(events, [
      ...handlers, "research.subscribe", "factoryAutopilot.subscribe", "threadTodos.subscribe", "operatorRequests.subscribe", "operatorRequests.prune",
      "operatorRequestMounts.subscribe", "factoryLaunch.recovery", "factoryLaunch.owner",
    ], ["navigation.start", "scheduled.start", "automations.start", "gateway.start", "federation.start", "messaging.start"]);
    // Auto-compaction and turn-recovery dispatch through the registry, so they observe only once every handler is bound.
    expect(events.filter((name) => name === "autoCompaction.subscribe")).toHaveLength(1);
    expect(events.filter((name) => name === "turnRecovery.subscribe")).toHaveLength(1);
    assertOwnerHooksBeforeWork(events, handlers, ["autoCompaction.subscribe", "turnRecovery.subscribe"]);
    // The unmodified boot recording exposes the ordering defect this extraction fixes.
    expect(() => assertOwnerHooksBeforeWork(legacy, legacyHandlers, ["federation.restart"]))
      .toThrow(/setMessagingArchiveCleaner/);
    advisorySpy.mockRestore();
    projectorSpy.mockRestore();
    progressSpy.mockRestore();
    previewSpy.mockRestore();
  });

  it("does not read Factory lease state when federation startup resolves after shutdown", async () => {
    let finishFederation!: () => void;
    const runningFederation = new Promise<void>((resolve) => { finishFederation = resolve; });
    federationRuntimeRestartMock.mockReturnValueOnce(runningFederation);
    const { getRuntimeLeaseManager } = await import("../runtime-lease-manager");
    let restoreSnapshot: (() => void) | undefined;
    try {
      await import("../index");
      await flushMicrotasks();
      expect(federationRuntimeRestartMock).toHaveBeenCalledOnce();
      const snapshot = vi.spyOn(getRuntimeLeaseManager(), "snapshot");
      restoreSnapshot = () => { snapshot.mockRestore(); };
      const { prepareOwnerShutdown } = await import("../owner-services");
      prepareOwnerShutdown();
      snapshot.mockClear();
      finishFederation();
      await flushMicrotasks();
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      finishFederation();
      restoreSnapshot?.();
    }
  });

  it("never starts intake after shutdown wins an unfinished owner boot", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("SIGTERM", "SIGINT"), fc.integer({ min: 0, max: 4 }), async (signal, microtasks) => {
      resetBootstrapHarness();
      startupProfilerInstance.start.mockResolvedValue();
      let finishMaintenance!: () => void;
      runStartupStorageMaintenanceMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishMaintenance = resolve; }));
      await import("../shell/index");
      await flushMicrotasks();
      expect(finishMaintenance).toBeTypeOf("function");
      for (let index = 0; index < microtasks; index++) await Promise.resolve();
      processEventHandlers.get(signal)?.(signal);
      await vi.waitFor(() => expect(quitMock).toHaveBeenCalled());
      finishMaintenance();
      await flushMicrotasks();
      expect(startMcpConnectionGatewayServiceMock).not.toHaveBeenCalled();
      expect(federationRuntimeRestartMock).not.toHaveBeenCalled();
      expect(messagingLeaseStartMock).not.toHaveBeenCalled();
      expect(createMainWindowMock).not.toHaveBeenCalled();
    }), { numRuns: 4 });
  });

  function resetBootstrapHarness(): void {
    leaseManagerState.constructed = false;
    appEventHandlers.clear();
    powerMonitorEventHandlers.clear();
    processEventHandlers.clear();
    vi.spyOn(process, "once").mockImplementation(
      (event: string | symbol, handler: (...args: unknown[]) => void) => {
        processEventHandlers.set(String(event), handler);
        return process;
      },
    );
    // installBootErrorHandlers attaches an unhandledRejection listener via
    // process.on. The module re-imports per test, so without this spy the real
    // process accumulates a listener each time (MaxListenersExceededWarning).
    vi.spyOn(process, "on").mockImplementation(
      (event: string | symbol, handler: (...args: unknown[]) => void) => {
        processEventHandlers.set(String(event), handler);
        return process;
      },
    );
    mainWindowHandlers.clear();
    mainRenderer.removeAllListeners();
    createMainWindowMock.mockReset();
    // createMainWindow returns the BrowserWindow; index.ts wraps each call in
    // quitAppOnMainWindowClose(window), which calls window.on("close", …).
    // Return a stub that records its listeners so tests can invoke them.
    createMainWindowMock.mockImplementation(() => ({
      webContents: mainRenderer,
      on: (event: string, handler: (...args: unknown[]) => void) => {
        mainWindowHandlers.set(event, handler);
      },
      once: (event: string, handler: (...args: unknown[]) => void) => {
        mainWindowHandlers.set(event, handler);
      },
      isVisible: () => false,
    }));
    registerAppServerIpcHandlersMock.mockReset();
    registerNativeVoiceIpcHandlersMock.mockReset();
    registerAudioTranscriptionIpcMock.mockReset();
    installPermissionPolicyMock.mockReset();
    startAppServerOwnerNavigationMock.mockClear();
    disposeAppServerIpcHandlersMock.mockReset();
    closeDesktopSettingsCommandDiscoveryMock.mockReset();
    closeDesktopSettingsCommandDiscoveryMock.mockResolvedValue(undefined);
    registerAgentIpcHandlersMock.mockReset();
    disposeAgentIpcHandlersMock.mockReset();
    registerScheduledActionIpcHandlersMock.mockReset();
    disposeScheduledActionIpcHandlersMock.mockReset();
    disposeScheduledThreadActionServiceMock.mockReset();
    startScheduledThreadActionServiceMock.mockReset();
    startDesktopAutomationServiceMock.mockReset();
    registerApplicationIpcHandlersMock.mockReset();
    disposeApplicationIpcHandlersMock.mockReset();
    registerAppUpdateIpcHandlersMock.mockReset();
    disposeAppUpdateIpcHandlersMock.mockReset();
    initAutoUpdaterMock.mockReset();
    rebindAutoUpdaterConfigStoreSubscriptionMock.mockReset();
    getAppStateModeMock.mockReset();
    getAppStateModeMock.mockReturnValue("active-profile");
    checkForAppUpdatesNowMock.mockReset();
    showAppLogWindowMock.mockReset();
    registerAutomationIpcHandlersMock.mockReset();
    registerPersonaIpcMock.mockReset();
    disposeAutomationIpcHandlersMock.mockReset();
    showChangelogWindowMock.mockReset();
    showLicenseWindowMock.mockReset();
    showThirdPartyNoticesWindowMock.mockReset();
    registerImageNormalizationIpcHandlersMock.mockReset();
    disposeImageNormalizationIpcHandlersMock.mockReset();
    registerIntegratedTerminalIpcHandlersMock.mockReset();
    disposeIntegratedTerminalIpcHandlersMock.mockReset();
    registerComposerDraftIpcHandlersMock.mockReset();
    disposeComposerDraftIpcHandlersMock.mockReset();
    registerFederationIpcHandlersMock.mockReset();
    disposeFederationIpcHandlersMock.mockReset();
    disposeThreadTodoIpcHandlersMock.mockReset();
    registerStarMapIpcHandlersMock.mockReset();
    disposeStarMapIpcHandlersMock.mockReset();
    registerPreloadLogIpcHandlersMock.mockReset();
    disposePreloadLogIpcHandlersMock.mockReset();
    registerProfilesIpcHandlersMock.mockReset();
    disposeProfilesIpcHandlersMock.mockReset();
    listDesktopPwrAgentProfilesMock.mockReset();
    listDesktopPwrAgentProfilesMock.mockReturnValue({
      activeProfile: "default",
      defaultProfile: "default",
      profiles: [
        {
          active: true,
          canDelete: false,
          codexProfile: {
            codexHome: "/codex/default",
            displayName: "default",
            exists: true,
            hasAuthFile: true,
            hasConfigFile: true,
            name: "default",
            selected: true,
            source: "default",
          },
          default: true,
          name: "default",
          profileDir: "/profiles/default",
        },
      ],
    });
    openDesktopPwrAgentProfileMock.mockReset();
    openDesktopPwrAgentProfileMock.mockResolvedValue({
      opened: false,
      profile: "default",
      reason: "active",
    });
    registerRendererErrorIpcHandlersMock.mockReset();
    disposeRendererErrorIpcHandlersMock.mockReset();
    registerBootInfoIpcHandlersMock.mockReset();
    disposeBootInfoIpcHandlersMock.mockReset();
    registerQuitBlockerIpcHandlersMock.mockReset();
    disposeQuitBlockerIpcHandlersMock.mockReset();
    registerRuntimeIdentityIpcHandlersMock.mockReset();
    disposeRuntimeIdentityIpcHandlersMock.mockReset();
    registerSettingsIpcHandlersMock.mockReset();
    disposeSettingsIpcHandlersMock.mockReset();
    registerWindowPointerIpcHandlersMock.mockReset();
    disposeWindowPointerIpcHandlersMock.mockReset();
    initializeMainLoggerMock.mockReset();
    resolveMainLogProfileNameMock.mockClear();
    requestOpenSettingsMock.mockReset();
    requestOpenNewThreadMock.mockReset();
    requestQuitMock.mockReset();
    requestQuitMock.mockResolvedValue(true);
    allowImmediateQuitMock.mockReset();
    isQuitAllowedMock.mockReset();
    isQuitAllowedMock.mockReturnValue(true);
    isUpdateInstallInProgressMock.mockReset();
    isUpdateInstallInProgressMock.mockReturnValue(false);
    isUpdateInstallUpdaterQuitReadyMock.mockReset();
    isUpdateInstallUpdaterQuitReadyMock.mockReturnValue(false);
    setUpdateInstallPreparationHandlerMock.mockReset();
    mainLogInfoMock.mockReset();
    mainLogWarnMock.mockReset();
    mainLogErrorMock.mockReset();
    initializeAppStateMock.mockReset();
    disposeAppStateMock.mockReset();
    stopProfileRuntimeHeartbeatRefreshMock.mockReset();
    isAppStateInitializedMock.mockReset();
    isAppStateInitializedMock.mockReturnValue(true);
    prewarmWindowsJobWrapperMock.mockReset();
    messagingRuntimeStartMock.mockReset();
    messagingRuntimeStartMock.mockResolvedValue();
    startMcpConnectionGatewayServiceMock.mockReset();
    startMcpConnectionGatewayServiceMock.mockResolvedValue();
    federationRuntimeRestartMock.mockReset();
    federationRuntimeRestartMock.mockResolvedValue();
    federationShutdownExitingMock.mockReset();
    disposeDesktopFederationRuntimeMock.mockReset();
    stopPeerOperatorRequestsMock.mockReset();
    drainRemoteProjectClonesMock.mockReset();
    disposeDesktopFederationRuntimeMock.mockResolvedValue();
    connectedPeerTargetsMock.mockReset();
    connectedPeerTargetsMock.mockReturnValue([]);
    federationPeerStatusChangedMock.mockClear();
    federationPeerLabelsChangedMock.mockClear();
    rendererEventSubscriptions.clear();
    setRemoteWindowEventSubscriptionMock.mockClear();
    clearRendererEventSubscriptionsMock.mockClear();
    rendererWantsRemoteEventMock.mockClear();
    messagingLeaseStartMock.mockReset();
    messagingLeaseStartMock.mockResolvedValue();
    messagingLeaseShutdownSyncMock.mockReset();
    getRuntimeMessagingLeaseCoordinatorMock.mockReset();
    getRuntimeMessagingLeaseCoordinatorMock.mockReturnValue(
      runtimeMessagingLeaseCoordinatorMock,
    );
    getExistingRuntimeMessagingLeaseCoordinatorMock.mockReset();
    getExistingRuntimeMessagingLeaseCoordinatorMock.mockReturnValue(
      runtimeMessagingLeaseCoordinatorMock,
    );
    federationLeaseShutdownSyncMock.mockReset();
    getRuntimeFederationLeaseCoordinatorMock.mockReset();
    getRuntimeFederationLeaseCoordinatorMock.mockReturnValue(
      runtimeFederationLeaseCoordinatorMock,
    );
    getExistingRuntimeFederationLeaseCoordinatorMock.mockReset();
    getExistingRuntimeFederationLeaseCoordinatorMock.mockReturnValue(
      runtimeFederationLeaseCoordinatorMock,
    );
    requestBindingRevokeAllForThreadMock.mockReset();
    setMessagingArchiveCleanerMock.mockReset();
    setMessagingAgentToolServiceMock.mockReset();
    setMessagingWorkingUpdatesSettingsMock.mockReset();
    setPwrAgentAppManagementHandlerMock.mockReset();
    setPwrAgentStarMapHandlerMock.mockReset();
    setPwrAgentFactoryHandlerMock.mockReset();
    setPwrAgentOpenAIDecisionsHandlerMock.mockReset();
    setPwrAgentFederationHandlerMock.mockReset();
    setStarMapIntakeFederationHandlerFactoryMock.mockReset();
    setFederatedThreadMessageHandlerMock.mockReset();
    setFederatedThreadInspectionHandlerMock.mockReset();
    setFederatedThreadMutationHandlerMock.mockReset();
    setFederatedThreadReactionsHandlerMock.mockReset();
    setFederatedThreadControlHandlerMock.mockReset();
    setAgentThreadActionsMock.mockReset();
    appServerArchiveThreadMock.mockReset();
    appServerSetThreadPinMock.mockReset();
    appServerMarkThreadSeenMock.mockReset();
    synchronizeProviderRuntimeSelectionsMock.mockReset();
    synchronizeProviderRuntimeSelectionsMock.mockResolvedValue(undefined);
    listThreadsMock.mockReset();
    listThreadsMock.mockResolvedValue([]);
    refreshProvidersAtStartupMock.mockReset();
    refreshProvidersAtStartupMock.mockResolvedValue(undefined);
    for (const mock of Object.values(startupBackgroundMocks)) mock.mockClear();
    startThreadArchiveSweeperMock.mockReset();
    scheduleTokenMiserLegacyCleanupMock.mockReset();
    resolveCodexCommandMock.mockReset();
    resolveCodexCommandMock.mockResolvedValue({ command: "/cached/codex", source: "config" });
    refreshStartupDiscoveryMock.mockReset();
    refreshStartupDiscoveryMock.mockResolvedValue(undefined);
    disposeDesktopMessagingRuntimeMock.mockReset();
    disposeDesktopMessagingRuntimeMock.mockResolvedValue(undefined);
    registerMessagingStatusIpcHandlersMock.mockReset();
    registerMessagingRbacIpcHandlersMock.mockReset();
    disposeMessagingStatusIpcHandlersMock.mockReset();
    registerMcpConnectionIpcHandlersMock.mockReset();
    disposeMcpConnectionIpcHandlersMock.mockReset();
    closeMcpConnectionGatewayServiceMock.mockReset();
    closeMcpConnectionGatewayServiceMock.mockResolvedValue();
    setApplicationMenuMock.mockReset();
    shellOpenExternalMock.mockReset();
    shellOpenPathMock.mockReset();
    shellOpenPathMock.mockResolvedValue("");
    shellShowItemInFolderMock.mockReset();
    showMessageBoxSyncMock.mockReset();
    showMessageBoxSyncMock.mockReturnValue(0);
    buildFromTemplateMock.mockClear();
    setNameMock.mockReset();
    showAboutPanelMock.mockReset();
    appFocusMock.mockReset();
    getAppPathMock.mockClear();
    getVersionMock.mockClear();
    resolveDeveloperModeMock.mockReset();
    resolveDeveloperModeMock.mockReturnValue(true);
    isCodexBootstrapDeferredMock.mockReset();
    isCodexBootstrapDeferredMock.mockReturnValue(false);
    getDesktopSettingsServiceMock.mockClear();
    dockSetIconMock.mockClear();
    dockSetMenuMock.mockClear();
    nativeImageMock.isEmpty.mockReset();
    nativeImageMock.isEmpty.mockReturnValue(false);
    nativeImageCreateFromPathMock.mockClear();
    whenReadyMock.mockReset();
    whenReadyMock.mockReturnValue(Promise.resolve());
    quitMock.mockReset();
    getAllWindowsMock.mockReset();
    getAllWindowsMock.mockReturnValue([]);
    protocolHandleMock.mockReset();
    protocolRegisterSchemesAsPrivilegedMock.mockReset();
    profileFocusRequestWatcherStopMock.mockReset();
    resolveActiveProfileNameMock.mockReset();
    resolveActiveProfileNameMock.mockReturnValue("default");
    resolveProfileBootDecisionMock.mockReset();
    resolveProfileBootDecisionMock.mockReturnValue({
      kind: "open",
      profileName: "default",
      profileDir: "/tmp/pwragent/profiles/default",
      source: "migration",
    });
    cleanupBootstrapProfileMock.mockReset();
    buildDockProfileSnapshotMock.mockReset();
    buildDockProfileSnapshotMock.mockReturnValue({
      schemaVersion: 2,
      pwragentHome: "/tmp/pwragent",
      defaultProfile: "default",
      profiles: [{ name: "default" }],
    });
    writeDockProfileSnapshotMock.mockReset();
    initializeAppStateMock.mockReset();
    // `bootstrapApp` reads `.autoVacuum` off this to log the one-time
    // `auto_vacuum` conversion, so the mock has to return the real shape.
    initializeAppStateMock.mockReturnValue({ autoVacuum: null });
    runStartupStorageMaintenanceMock.mockReset().mockResolvedValue();
    startProfileFocusRequestWatcherMock.mockClear();
    startupProfilerInstance.start.mockReset();
    startupProfilerInstance.stop.mockReset().mockResolvedValue();
    stopWindowDiagnosticsMock.mockReset().mockResolvedValue();
    startupProfilerInstance.attachWindow.mockReset();
    StartupCpuProfilerMock.mockClear();
    applyRememberedLinuxPasswordStoreMock.mockReset();
    relaunchForLinuxSecretStoreMock.mockReset();
    relaunchForLinuxSecretStoreMock.mockReturnValue(false);
    isEncryptionAvailableMock.mockReset().mockReturnValue(true);
    getSelectedStorageBackendMock.mockReset().mockReturnValue("gnome_libsecret");
    vi.resetModules();
    vi.stubEnv("PWRAGENT_DISABLE_MESSAGING", undefined);
    vi.stubEnv("PWRAGENT_DEV_DISABLE_SECRET_STORAGE", undefined);
    vi.stubEnv("PWRAGENT_E2E", undefined);
  }

  function restoreBootstrapHarness(): void {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }

  // Await the cold Vite module graph during collection, before Vitest starts
  // timing hooks or tests. Per-test resets retain the transforms but evaluate
  // the entry again with each test's startup mocks.
  resetBootstrapHarness();
  try {
    await import("../shell/index");
    await flushMicrotasks();
  } finally {
    restoreBootstrapHarness();
  }

  beforeEach(resetBootstrapHarness);

  afterEach(restoreBootstrapHarness);

  it.each([
    ["darwin", undefined],
    ["darwin", "1"],
    ["win32", undefined],
  ])("does not access Linux secret storage on %s with opt-out %s", async (platform, disabled) => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    vi.stubEnv("PWRAGENT_DEV_DISABLE_SECRET_STORAGE", disabled);

    await import("../shell/index");
    await flushMicrotasks();

    expect(applyRememberedLinuxPasswordStoreMock).not.toHaveBeenCalled();
    expect(relaunchForLinuxSecretStoreMock).not.toHaveBeenCalled();
    expect(isEncryptionAvailableMock).not.toHaveBeenCalled();
    expect(getSelectedStorageBackendMock).not.toHaveBeenCalled();
    expect(createMainWindowMock).toHaveBeenCalled();
  });

  it.each(["1", "true", "yes"])("honors the Linux secret-storage opt-out %s before safeStorage access", async (value) => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    vi.stubEnv("PWRAGENT_DEV_DISABLE_SECRET_STORAGE", value);

    await import("../shell/index");
    await flushMicrotasks();

    expect(applyRememberedLinuxPasswordStoreMock).not.toHaveBeenCalled();
    expect(relaunchForLinuxSecretStoreMock).not.toHaveBeenCalled();
    expect(isEncryptionAvailableMock).not.toHaveBeenCalled();
    expect(getSelectedStorageBackendMock).not.toHaveBeenCalled();
    expect(createMainWindowMock).toHaveBeenCalled();
  });

  it("does not access the Linux keyring in E2E mode", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    vi.stubEnv("PWRAGENT_E2E", "1");

    await import("../shell/index");
    await flushMicrotasks();

    expect(applyRememberedLinuxPasswordStoreMock).not.toHaveBeenCalled();
    expect(relaunchForLinuxSecretStoreMock).not.toHaveBeenCalled();
    expect(isEncryptionAvailableMock).not.toHaveBeenCalled();
    expect(getSelectedStorageBackendMock).not.toHaveBeenCalled();
  });

  it("applies the root's remembered store before ready and preserves that selection after a failed unlock", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    const pwragentRoot = resolve("isolated-linux-secret-store");
    vi.stubEnv("PWRAGENT_HOME", pwragentRoot);
    applyRememberedLinuxPasswordStoreMock.mockImplementation((options) => {
      expect(whenReadyMock).not.toHaveBeenCalled();
      options.appendSwitch("kwallet6");
      return "kwallet6";
    });
    isEncryptionAvailableMock.mockReturnValue(false);
    getSelectedStorageBackendMock.mockReturnValue("kwallet6");

    await import("../shell/index");
    await flushMicrotasks();

    expect(applyRememberedLinuxPasswordStoreMock).toHaveBeenCalledWith(expect.objectContaining({
      platform: "linux",
      pwragentRoot,
    }));
    expect(appendSwitchMock).toHaveBeenCalledWith("password-store", "kwallet6");
    expect(relaunchForLinuxSecretStoreMock).toHaveBeenCalledWith(expect.objectContaining({
      platform: "linux",
      pwragentRoot,
      selectedStore: "kwallet6",
      encryptionAvailable: false,
      backend: "kwallet6",
    }));
    expect(createMainWindowMock).toHaveBeenCalled();
  });

  it("exits for a Linux secret-store relaunch before initializing app state", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    const successor = Object.assign(new childProcess.ChildProcess(), { pid: 1001, unref: vi.fn() });
    const spawn = vi.spyOn(childProcess, "spawn").mockReturnValue(successor);
    onTestFinished(() => { spawn.mockRestore(); });
    const pwragentRoot = resolve("another-linux-secret-store");
    vi.stubEnv("PWRAGENT_HOME", pwragentRoot);
    isEncryptionAvailableMock.mockReturnValue(false);
    getSelectedStorageBackendMock.mockReturnValue("basic_text");
    relaunchForLinuxSecretStoreMock.mockImplementation((options) => {
      options.relaunch(["--password-store=gnome-libsecret"]);
      options.exit(0);
      return true;
    });

    await import("../shell/index");
    await flushMicrotasks();

    expect(relaunchForLinuxSecretStoreMock).toHaveBeenCalledWith(expect.objectContaining({
      pwragentRoot,
      selectedStore: undefined,
      encryptionAvailable: false,
      backend: "basic_text",
    }));
    expect(relaunchMock).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledExactlyOnceWith("/bin/sh",
      ["-c", expect.any(String), "pwragent-relaunch", process.execPath, "--password-store=gnome-libsecret"],
      { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    expect(exitMock).toHaveBeenCalledWith(0);
    expect(StartupCpuProfilerMock).not.toHaveBeenCalled();
    expect(initializeAppStateMock).not.toHaveBeenCalled();
    expect(createMainWindowMock).not.toHaveBeenCalled();
  });

  // Chromium's GTK UI sets NO_AT_BRIDGE=1 in this process after the main
  // script runs and before ready. Every process PwrAgent starts after ready
  // (agent CLIs, terminals, the secret-store probe, relaunches) inherits
  // process.env, so ready must give back the operator's value first.
  it.each([
    ["unset", undefined],
    ["1", "1"],
    ["0", "0"],
  ] as const)("gives children the operator's NO_AT_BRIDGE (%s) once ready", async (_label, operatorValue) => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    vi.stubEnv("PWRAGENT_HOME", resolve("no-at-bridge-startup"));
    vi.stubEnv("NO_AT_BRIDGE", operatorValue);
    let markReady!: () => void;
    whenReadyMock.mockReturnValue(new Promise<void>((resolveReady) => {
      markReady = resolveReady;
    }));
    let seenByFirstSpawner: string | undefined = "not called";
    relaunchForLinuxSecretStoreMock.mockImplementation((options) => {
      seenByFirstSpawner = options.env.NO_AT_BRIDGE;
      return false;
    });

    await import("../shell/index");
    // GtkUi::Initialize, between the main script and ready.
    process.env.NO_AT_BRIDGE = "1";
    markReady();
    await flushMicrotasks();

    expect(process.env.NO_AT_BRIDGE).toBe(operatorValue);
    expect(seenByFirstSpawner).toBe(operatorValue);
  });

  it("starts discovery before retention and waits only for Codex readiness", async () => {
    let select!: (value: { command: string; source: "config" }) => void;
    refreshStartupDiscoveryMock.mockReturnValue(new Promise(() => {}));
    resolveCodexCommandMock.mockImplementation(() => {
      expect(refreshStartupDiscoveryMock).toHaveBeenCalled();
      return new Promise((resolve) => { select = resolve; });
    });
    runStartupStorageMaintenanceMock.mockImplementation(async (options) => { await options.discover(); });
    await import("../shell/index");
    await flushMicrotasks();
    expect(listThreadsMock).not.toHaveBeenCalled();
    expect(createMainWindowMock).not.toHaveBeenCalled();
    resolveCodexCommandMock.mockResolvedValue({ command: "/discovered/codex", source: "config" });
    select({ command: "/discovered/codex", source: "config" });
    await flushMicrotasks();
    expect(listThreadsMock).toHaveBeenCalledWith(expect.objectContaining({ callerReason: "archive-cleanup", archived: true, forceRefresh: true }));
    expect(listThreadsMock).toHaveBeenCalledWith(expect.objectContaining({ callerReason: "archive-cleanup", archived: false, forceRefresh: true }));
    expect(createMainWindowMock).toHaveBeenCalledOnce();
  });

  it("asks a peer for the preview or the original, as the image URL does", async () => {
    const readTranscriptImage = vi.fn(async () => ({ dataBase64: "", mimeType: "image/png" }));
    remoteBackendMock.mockReturnValue({ readTranscriptImage });
    await import("../shell/index");
    await flushMicrotasks();
    const { resolveFederatedImage } = registerClipboardIpcHandlersMock.mock.calls.at(-1)![0] as {
      resolveFederatedImage: (request: object) => Promise<unknown>;
    };
    const url = "pwragent-image://file/shot.png";
    await resolveFederatedImage({ instanceId: "pwr_owner", url, preview: true });
    await resolveFederatedImage({ instanceId: "pwr_owner", url });
    expect(remoteBackendMock).toHaveBeenCalledWith({ scope: "remote", instanceId: "pwr_owner" });
    expect(readTranscriptImage.mock.calls).toEqual([[{ url, preview: true }], [{ url }]]);
  });

  it("reports missing provider readiness to maintenance instead of an empty archive list", async () => {
    resolveCodexCommandMock.mockRejectedValue(new Error("No Codex selection"));
    runStartupStorageMaintenanceMock.mockImplementation(async (options) => {
      await expect(options.discover()).rejects.toThrow("No Codex selection");
      expect(listThreadsMock).not.toHaveBeenCalled();
    });
    await import("../shell/index");
    await flushMicrotasks();
    expect(runStartupStorageMaintenanceMock).toHaveBeenCalledOnce();
    expect(createMainWindowMock).toHaveBeenCalledOnce();
  });

  it("continues startup after the storage job, including when its window closes", async () => {
    let finish!: () => void;
    runStartupStorageMaintenanceMock.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    await import("../index");
    await flushMicrotasks();
    expect(runStartupStorageMaintenanceMock).toHaveBeenCalledWith(expect.objectContaining({
      existingDatabase: true, onboardingCompleted: true,
    }));
    expect(registerSettingsIpcHandlersMock).not.toHaveBeenCalled();
    expect(createMainWindowMock).not.toHaveBeenCalled();
    appEventHandlers.get("window-all-closed")?.();
    expect(requestQuitMock).not.toHaveBeenCalled();
    finish();
    await flushMicrotasks();
    expect(registerSettingsIpcHandlersMock).toHaveBeenCalledOnce();
    expect(registerSettingsIpcHandlersMock).toHaveBeenCalledBefore(createMainWindowMock);
    expect(createMainWindowMock).toHaveBeenCalledOnce();
  });

  it("awaits startup CPU profiling before creating the first window", async () => {
    let resolveStart!: () => void;
    startupProfilerInstance.start.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    );

    await import("../shell/index");
    await flushMicrotasks();

    expect(StartupCpuProfilerMock).toHaveBeenCalledTimes(1);
    expect(startupProfilerInstance.start).toHaveBeenCalledTimes(1);
    expect(createMainWindowMock).not.toHaveBeenCalled();

    resolveStart();
    await flushMicrotasks();

    expect(messagingLeaseStartMock).toHaveBeenCalledTimes(1);
    expect(prewarmWindowsJobWrapperMock).not.toHaveBeenCalled();
    expect(createMainWindowMock).toHaveBeenCalledWith({
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
    expect(registerAppServerIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerDiagnosticsIpcHandlersMock).toHaveBeenCalledExactlyOnceWith(
      rearmHotCpuProfileMock, listRearmableHotCpuProfilesMock,
    );
    expect(registerNativeVoiceIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerAudioTranscriptionIpcMock).toHaveBeenCalledOnce();
    expect(registerAudioTranscriptionIpcMock).toHaveBeenCalledBefore(createMainWindowMock);
    expect(installPermissionPolicyMock).toHaveBeenCalledTimes(1);
    expect(installPermissionPolicyMock).toHaveBeenCalledWith(
      { fixture: "default-session" },
      {
        rendererEntry: { kind: "file", value: "/fixture/renderer/index.html" },
        media: nativeVoiceMediaRulesFixture,
      },
    );
    expect(startAppServerOwnerNavigationMock).toHaveBeenCalledTimes(1);
    expect(registerAgentIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerPersonaIpcMock).toHaveBeenCalledOnce();
    expect(registerPersonaIpcMock).toHaveBeenCalledBefore(createMainWindowMock);
    expect(registerScheduledActionIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerApplicationIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerComposerDraftIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerFederationIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerImageNormalizationIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerIntegratedTerminalIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerMcpConnectionIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerPreloadLogIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerRendererErrorIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerSettingsIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerWindowPointerIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(registerRuntimeIdentityIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(protocolRegisterSchemesAsPrivilegedMock).toHaveBeenCalledWith([
      expect.objectContaining({ scheme: "pwragent-image" }),
    ]);
    expect(protocolHandleMock).toHaveBeenCalledWith(
      "pwragent-image",
      expect.any(Function)
    );
    expect(startProfileFocusRequestWatcherMock).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ onFocus: expect.any(Function) }),
    );
    expect(setApplicationMenuMock).toHaveBeenCalledTimes(1);
  });

  it("synchronizes live provider runtimes after executable settings change", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    await import("../shell/index");
    await flushMicrotasks();
    const registration = registerSettingsIpcHandlersMock.mock.calls[0]?.[1] as
      | {
          onConfigPatchWritten?: (patch: {
            acpAgents?: Record<string, { cliPath?: string }>;
            models?: { codex?: { path?: string } };
          }) => Promise<void>;
        }
      | undefined;

    await registration?.onConfigPatchWritten?.({
      models: { codex: { path: "/replacement/codex" } },
    });
    await registration?.onConfigPatchWritten?.({
      acpAgents: { kimi: { cliPath: "/replacement/kimi" } },
    });

    expect(synchronizeProviderRuntimeSelectionsMock).toHaveBeenCalledTimes(2);
  });

  it("does not infer a boot failure when the main window is slow to show", async () => {
    vi.useFakeTimers();
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
    expect(mainLogErrorMock).not.toHaveBeenCalledWith(
      "startup failed before the main window appeared",
      expect.anything(),
    );
  });

  it("surfaces an actual startup rejection before the main window shows", async () => {
    whenReadyMock.mockReturnValue(Promise.reject(new Error("startup exploded")));

    await import("../shell/index");
    await flushMicrotasks();

    expect(showMessageBoxSyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "PwrAgent failed to start",
        detail: expect.stringContaining("startup exploded"),
      }),
    );
    expect(mainLogErrorMock).toHaveBeenCalledWith(
      "startup failed before the main window appeared",
      expect.objectContaining({ reason: "whenReady" }),
    );
  });

  it("routes post-boot uncaught exceptions to local main-window toasts instead of showing a modal dialog", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const { _resetWindowChannelsForTests, registerWindowChannels, WINDOW_KIND_MAIN } =
      await import("../shell/window-channels");
    const { MAIN_PROCESS_ERROR_EVENT_CHANNEL } = await import("../../shared/ipc");
    const send = vi.fn();
    const fakeWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      webContents: Object.assign(new EventEmitter(), {
        id: 901,
        isDestroyed: () => false,
        send,
      }),
    });
    try {
      registerWindowChannels(fakeWindow as never, WINDOW_KIND_MAIN, [
        MAIN_PROCESS_ERROR_EVENT_CHANNEL,
      ]);
      const createOptions = createMainWindowMock.mock.calls.at(-1)?.[0] as
        | { onShown?: () => void }
        | undefined;
      createOptions?.onShown?.();

      const uncaughtHandler = processEventHandlers.get("uncaughtException");
      expect(uncaughtHandler).toBeTypeOf("function");

      const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), {
        code: "ENOSPC",
      });
      uncaughtHandler!(enospc);

      expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
      expect(mainLogErrorMock).toHaveBeenCalledWith(
        "uncaught exception",
        expect.objectContaining({
          bootCompleted: true,
          error: "ENOSPC: no space left on device, write",
        }),
      );
      expect(send).toHaveBeenCalledWith(
        MAIN_PROCESS_ERROR_EVENT_CHANNEL,
        expect.objectContaining({
          origin: "uncaughtException",
          kind: "disk-full",
          code: "ENOSPC",
        }),
      );
    } finally {
      _resetWindowChannelsForTests();
    }
  });

  it("uses the PwrAgent icon for the development Dock icon on macOS", async () => {
    if (process.platform !== "darwin") {
      return;
    }
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();
    const { developmentDockIconPath } = await import("../shell/themed-dock-icon");

    // The glass or flat tile by this Mac's version; themed-dock-icon.test.ts
    // covers the choice.
    expect(nativeImageCreateFromPathMock).toHaveBeenCalledWith(
      developmentDockIconPath("/test/app"),
    );
    expect(dockSetIconMock).toHaveBeenCalledWith(nativeImageMock);
  });

  // The conversion reporting exists because a failed `auto_vacuum` rewrite
  // was otherwise invisible — leaving the profile at NONE, reclaiming nothing
  // on every hourly sweep, and re-running a full VACUUM on every launch. An
  // untested reporter would be the same silence one layer up.
  it("warns when the state.db auto_vacuum conversion fails", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    initializeAppStateMock.mockReturnValue({
      autoVacuum: {
        error: new Error("database is locked"),
        status: "failed",
      },
    });

    await import("../shell/index");
    await flushMicrotasks();

    expect(mainLogWarnMock).toHaveBeenCalledWith(
      "state.db auto_vacuum conversion failed; retrying on next launch",
      { error: "database is locked" },
    );
    // Not fatal: the window still opens.
    expect(createMainWindowMock).toHaveBeenCalledOnce();
  });

  it("logs the reclaimed space when the conversion succeeds", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    initializeAppStateMock.mockReturnValue({
      autoVacuum: {
        bytesAfter: 67 * 1024 * 1024,
        bytesBefore: 461 * 1024 * 1024,
        elapsedMs: 301.4,
        status: "converted",
      },
    });

    await import("../shell/index");
    await flushMicrotasks();

    expect(mainLogInfoMock).toHaveBeenCalledWith(
      "state.db converted to incremental auto_vacuum",
      { elapsedMs: 301, freedMb: 394, fromMb: 461, toMb: 67 },
    );
  });

  it("says nothing when the database is already converted", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    initializeAppStateMock.mockReturnValue({
      autoVacuum: { status: "already-incremental" },
    });

    await import("../shell/index");
    await flushMicrotasks();

    // The steady state for every launch after the first: no log line at all.
    for (const call of mainLogInfoMock.mock.calls) {
      expect(call[0]).not.toContain("auto_vacuum");
    }
    for (const call of mainLogWarnMock.mock.calls) {
      expect(call[0]).not.toContain("auto_vacuum");
    }
  });

  it("continues startup when the Dock profile snapshot cannot be refreshed", async () => {
    if (process.platform !== "darwin") {
      return;
    }
    startupProfilerInstance.start.mockResolvedValue();
    writeDockProfileSnapshotMock.mockImplementation(() => {
      throw new Error("cache is read-only");
    });

    await import("../shell/index");
    await flushMicrotasks();

    expect(mainLogWarnMock).toHaveBeenCalledWith(
      "failed to refresh Dock profile snapshot",
      { error: "cache is read-only" },
    );
    expect(dockSetMenuMock).toHaveBeenCalledOnce();
    expect(createMainWindowMock).toHaveBeenCalledOnce();
  });

  it("creates the first window without waiting for messaging startup", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    messagingLeaseStartMock.mockReturnValue(new Promise(() => {}));

    await import("../shell/index");
    await flushMicrotasks();

    expect(messagingLeaseStartMock).toHaveBeenCalledTimes(1);
    expect(registerMessagingStatusIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(createMainWindowMock).toHaveBeenCalledWith({
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
  });

  it("gives an Agent's thread changes the app's own archive, pin and seen paths", async () => {
    // The registry's archive alone leaves the thread's children on other
    // instances grouped under it, and its own pin and seen writes publish
    // nothing the windows redraw from. Drop this wiring and mutate_thread
    // quietly skips those steps.
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const actions = setAgentThreadActionsMock.mock.calls[0]?.[0] as
      | Record<
          "archiveThread" | "setThreadPin" | "markThreadSeen",
          (request: Record<string, unknown>) => Promise<unknown>
        >
      | undefined;
    await actions?.archiveThread({ backend: "codex", threadId: "t-1" });
    await actions?.setThreadPin({
      backend: "codex",
      threadId: "t-1",
      pinned: true,
    });
    await actions?.markThreadSeen({
      backend: "codex",
      threadId: "t-1",
      seenUpdatedAt: 5,
    });
    expect(appServerArchiveThreadMock).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "t-1",
    });
    expect(appServerSetThreadPinMock).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "t-1",
      pinned: true,
    });
    expect(appServerMarkThreadSeenMock).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "t-1",
      seenUpdatedAt: 5,
    });
  });

  it("wires the Linux window chrome bridges before startOwnerServices during bootstrap", async () => {
    // Both are mocked above so they never reach `ipcMain` / `app.on`, which
    // means nothing else in this file would notice either call going away.
    // Drop `installWindowFrameSync(app)` and every Linux window boots with no
    // maximize state: the caption glyph freezes on the restored icon and the
    // painted window hairline stays on over a maximized window. Moving either
    // call after `startOwnerServices` breaks Linux caption controls and frame
    // sync on startup auxiliary windows such as Storage Maintenance.
    const { app } = await import("electron");
    let controlsWiredBeforeMaintenance = false;
    let frameSyncWiredBeforeMaintenance = false;
    runStartupStorageMaintenanceMock.mockImplementationOnce(async () => {
      controlsWiredBeforeMaintenance =
        wireWindowControlsBridgeMock.mock.calls.length === 1;
      frameSyncWiredBeforeMaintenance =
        installWindowFrameSyncMock.mock.calls.some(([target]) => target === app);
    });
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    expect(wireWindowControlsBridgeMock).toHaveBeenCalledTimes(1);
    expect(installWindowFrameSyncMock).toHaveBeenCalledWith(app);
    expect(initializeAppStateMock).toHaveBeenCalled();
    expect(runStartupStorageMaintenanceMock).toHaveBeenCalledTimes(1);
    expect(controlsWiredBeforeMaintenance).toBe(true);
    expect(frameSyncWiredBeforeMaintenance).toBe(true);
    const ownerInitOrder = initializeAppStateMock.mock.invocationCallOrder[0];
    const maintenanceOrder = runStartupStorageMaintenanceMock.mock.invocationCallOrder[0];
    expect(wireWindowControlsBridgeMock.mock.invocationCallOrder[0]).toBeLessThan(ownerInitOrder);
    expect(installWindowFrameSyncMock.mock.invocationCallOrder[0]).toBeLessThan(ownerInitOrder);
    expect(wireWindowControlsBridgeMock.mock.invocationCallOrder[0]).toBeLessThan(maintenanceOrder);
    expect(installWindowFrameSyncMock.mock.invocationCallOrder[0]).toBeLessThan(maintenanceOrder);
  });

  it.each(["oom", "crashed", "killed", "abnormal-exit", "launch-failed", "integrity-failure", "memory-eviction", "clean-exit"])(
    "retains main-owned resources after renderer %s", async (reason) => {
      startupProfilerInstance.start.mockResolvedValue();
      await import("../shell/index");
      await flushMicrotasks();
      requestQuitMock.mockClear();
      mainRenderer.emit("render-process-gone", {}, { reason, exitCode: 1 });
      await flushMicrotasks();
      expect(requestQuitMock).not.toHaveBeenCalled();
      expect(disposeDesktopMessagingRuntimeMock).not.toHaveBeenCalled();
      expect(disposeDesktopFederationRuntimeMock).not.toHaveBeenCalled();
      expect(federationLeaseShutdownSyncMock).not.toHaveBeenCalled();
      expect(disposeAgentIpcHandlersMock).not.toHaveBeenCalled();
      expect(disposeAppServerIpcHandlersMock).not.toHaveBeenCalled();
      expect(quitMock).not.toHaveBeenCalled();
    },
  );

  it("renderer loss does not approve an unanswered quit confirmation", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    await import("../shell/index");
    await flushMicrotasks();
    requestQuitMock.mockReturnValue(new Promise(() => {}));
    mainWindowHandlers.get("close")!({ preventDefault: vi.fn() });
    mainRenderer.emit("render-process-gone", {}, { reason: "oom", exitCode: 1 });
    await flushMicrotasks();
    expect(quitMock).not.toHaveBeenCalled();
    expect(disposeDesktopMessagingRuntimeMock).not.toHaveBeenCalled();
    expect(disposeDesktopFederationRuntimeMock).not.toHaveBeenCalled();
  });

  it("quits the app when the main window is closed", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const closeHandler = mainWindowHandlers.get("close");
    expect(closeHandler).toBeTypeOf("function");
    if (!closeHandler) {
      return;
    }

    // User clicks the main window's X with a quit not yet allowed: hold the
    // window (preventDefault) and request an app-wide quit so aux windows can't
    // keep a headless, unreachable app alive.
    isQuitAllowedMock.mockReturnValue(false);
    requestQuitMock.mockClear();
    const event = { preventDefault: vi.fn() };
    closeHandler(event);
    await flushMicrotasks();

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(requestQuitMock).toHaveBeenCalledWith({
      source: "main-window-closed",
    });
  });

  it("lets the main window close once a quit is already allowed", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const closeHandler = mainWindowHandlers.get("close");
    expect(closeHandler).toBeTypeOf("function");
    if (!closeHandler) {
      return;
    }

    // app.quit() teardown re-closes the window; with the quit already allowed
    // we must NOT preventDefault or re-request — that would loop.
    isQuitAllowedMock.mockReturnValue(true);
    requestQuitMock.mockClear();
    const event = { preventDefault: vi.fn() };
    closeHandler(event);
    await flushMicrotasks();

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(requestQuitMock).not.toHaveBeenCalled();
  });

  it("releases the quit hold when the close-triggered quit request rejects", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const closeHandler = mainWindowHandlers.get("close");
    expect(closeHandler).toBeTypeOf("function");
    if (!closeHandler) {
      return;
    }

    // A rejected quit request (e.g. the confirmation dialog throws) must not
    // wedge the app: we log it and clear the in-progress hold. Proof the hold
    // released — a later window-all-closed is NOT swallowed as "already
    // quitting" but routes through the quit flow again.
    isQuitAllowedMock.mockReturnValue(false);
    requestQuitMock.mockRejectedValueOnce(new Error("quit dialog boom"));
    const event = { preventDefault: vi.fn() };
    closeHandler(event);
    await flushMicrotasks();

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(mainLogErrorMock).toHaveBeenCalledWith(
      "quit request failed; releasing quit hold",
      expect.objectContaining({ source: "main-window-closed" }),
    );

    appEventHandlers.get("window-all-closed")?.();
    await flushMicrotasks();

    expect(requestQuitMock).toHaveBeenLastCalledWith({
      source: "window-all-closed",
    });
  });

  it("lets the updater drive relaunch when window-all-closed fires during an update install", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    // quitAndInstall() closes every window as the first step of the Squirrel.Mac
    // relaunch. If we answered that window-all-closed with our own app.quit()
    // we would race the native teardown and strand the app on the old version.
    isUpdateInstallInProgressMock.mockReturnValue(true);
    isUpdateInstallUpdaterQuitReadyMock.mockReturnValue(true);
    requestQuitMock.mockClear();

    appEventHandlers.get("window-all-closed")?.();
    await flushMicrotasks();

    expect(requestQuitMock).not.toHaveBeenCalled();
  });

  it("does not intercept the updater-owned before-quit event", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    isUpdateInstallInProgressMock.mockReturnValue(true);
    isUpdateInstallUpdaterQuitReadyMock.mockReturnValue(true);
    const event = { preventDefault: vi.fn() };
    appEventHandlers.get("before-quit")?.(event);
    await vi.waitFor(() =>
      expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce(),
    );

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(quitMock).not.toHaveBeenCalled();
  });

  it("holds before-quit while update shutdown preparation is pending", async () => {
    let finishMessaging!: () => void;
    startupProfilerInstance.start.mockResolvedValue();
    disposeDesktopMessagingRuntimeMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishMessaging = resolve;
      }),
    );

    await import("../shell/index");
    await flushMicrotasks();

    isUpdateInstallInProgressMock.mockReturnValue(true);
    isUpdateInstallUpdaterQuitReadyMock.mockReturnValue(false);
    const event = { preventDefault: vi.fn() };
    appEventHandlers.get("before-quit")?.(event);
    await flushMicrotasks();

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(quitMock).not.toHaveBeenCalled();

    finishMessaging();
    await vi.waitFor(() =>
      expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce(),
    );
    expect(quitMock).not.toHaveBeenCalled();
  });

  it("creates a main window when a profile focus request arrives without one", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const watcherCalls = startProfileFocusRequestWatcherMock.mock.calls as unknown as Array<
      [string, { onFocus: () => void }]
    >;
    const onFocus = watcherCalls[0]?.[1].onFocus;
    expect(onFocus).toBeTypeOf("function");
    if (!onFocus) {
      return;
    }

    expect(createMainWindowMock).toHaveBeenCalledTimes(1);

    onFocus();

    expect(createMainWindowMock).toHaveBeenCalledTimes(2);
    expect(createMainWindowMock).toHaveBeenNthCalledWith(2, {
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
    expect(appFocusMock).toHaveBeenCalledWith({ steal: true });
  });

  it("updates macOS profile checks without replacing the native Window menu on focus", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    try {
      startupProfilerInstance.start.mockResolvedValue();
      await import("../shell/index");
      await flushMicrotasks();
      const { isFederationWindowWebContents } = await import("../shell/window");
      const local = Object.assign(new EventEmitter(), { webContents: { id: 101 } });
      const remote = Object.assign(new EventEmitter(), { webContents: { id: 102 } });
      vi.mocked(isFederationWindowWebContents).mockImplementation(
        (contents) => contents === remote.webContents,
      );
      appEventHandlers.get("browser-window-created")?.({}, local);
      appEventHandlers.get("browser-window-created")?.({}, remote);
      setApplicationMenuMock.mockClear();
      buildFromTemplateMock.mockClear();
      for (const window of [local, remote, local, remote]) {
        window.emit("focus");
        expect(activeProfileMenuItem.checked).toBe(window === local);
        window.emit("page-title-updated");
      }
      remote.emit("closed");
      expect(setApplicationMenuMock).not.toHaveBeenCalled();
      expect(buildFromTemplateMock).not.toHaveBeenCalled();
      // Ordinary activation must not override an explicitly selected window.
      getAllWindowsMock.mockReturnValue([local]);
      createMainWindowMock.mockClear();
      appEventHandlers.get("activate")?.();
      expect(createMainWindowMock).not.toHaveBeenCalled();
      expect(appFocusMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([0, 1])("raises only the last selected profile window (index %s)", async (selected) => {
    startupProfilerInstance.start.mockResolvedValue();
    await import("../shell/index");
    await flushMicrotasks();
    const { registerWindowChannels, WINDOW_KIND_MAIN } = await import("../shell/window-channels");
    const { WINDOW_OPEN_SETTINGS_CHANNEL } = await import("../../shared/ipc");
    const windows = [0, 1].map((id) => {
      const window = Object.assign(new EventEmitter(), {
        visible: true,
        webContents: Object.assign(new EventEmitter(), { id, isDestroyed: () => false }),
        getChildWindows: () => [],
        isDestroyed: () => false,
        isVisible: () => window.visible,
        isMinimized: () => false,
        show: vi.fn(),
        focus: vi.fn(),
      });
      return window;
    });
    for (const window of windows) {
      registerWindowChannels(window as unknown as BrowserWindow, WINDOW_KIND_MAIN, [WINDOW_OPEN_SETTINGS_CHANNEL]);
      appEventHandlers.get("browser-window-created")?.({}, window);
    }
    // The unit suite runs on Linux too; this exercises profile selection
    // without asking its non-macOS menu builder to inspect the fake windows.
    windows[selected]!.emit("focus");
    getAllWindowsMock.mockReturnValue(windows);
    const onFocus = (startProfileFocusRequestWatcherMock.mock.calls[0] as unknown as
      [string, { onFocus: () => void }])[1].onFocus;
    onFocus();
    expect(windows[selected]!.focus).toHaveBeenCalledOnce();
    expect(windows[selected]!.show).toHaveBeenCalledOnce();
    expect(windows[1 - selected]!.focus).not.toHaveBeenCalled();
    expect(windows[1 - selected]!.show).not.toHaveBeenCalled();
    if (selected === 1) {
      windows[1]!.visible = false;
      windows[1]!.emit("hide");
      for (const window of windows) {
        window.focus.mockClear();
        window.show.mockClear();
      }
      onFocus();
      expect(windows[0]!.focus).toHaveBeenCalledOnce();
      expect(windows[1]!.focus).not.toHaveBeenCalled();
    }
    getAllWindowsMock.mockReturnValue([]);
    for (const window of windows) window.emit("closed");
  });

  describe("Dock activation with windows open", () => {
    // Dock activation and did-resign-active are macOS events; off macOS a
    // focus also rebuilds the painted menu, which these fakes do not model.
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function bootWithWindows() {
      vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
      startupProfilerInstance.start.mockResolvedValue();
      await import("../shell/index");
      await flushMicrotasks();
      const electron = await import("electron");
      const windows = ["main", "logs"].map((name) => {
        const window = Object.assign(new EventEmitter(), {
          name,
          visible: true,
          webContents: { isDestroyed: () => false },
          getChildWindows: () => [],
          isDestroyed: () => false,
          isModal: () => false,
          isVisible: () => window.visible,
          isMinimized: () => false,
          restore: vi.fn(),
          show: vi.fn(),
          focus: vi.fn(),
        });
        appEventHandlers.get("browser-window-created")?.({}, window);
        window.emit("show");
        window.emit("focus");
        return window;
      });
      getAllWindowsMock.mockReturnValue(windows);
      const focusedMock = vi.mocked(electron.BrowserWindow.getFocusedWindow);
      onTestFinished(() => {
        focusedMock.mockReturnValue(null);
      });
      return { windows, focusedMock };
    }

    it("raises the window that was on top when the app resigned active, not AppKit's pick", async () => {
      const { windows: [main, logs], focusedMock } = await bootWithWindows();
      // The older window is brought back on top, then the operator switches apps.
      main!.emit("focus");
      appEventHandlers.get("did-resign-active")?.();
      // AppKit already made the newest window key when activate fires.
      focusedMock.mockReturnValue(logs as unknown as BrowserWindow);
      main!.focus.mockClear();
      logs!.focus.mockClear();

      appEventHandlers.get("activate")?.();
      appEventHandlers.get("did-become-active")?.();

      expect(main!.focus).toHaveBeenCalledOnce();
      expect(logs!.focus).not.toHaveBeenCalled();
      expect(createMainWindowMock).toHaveBeenCalledTimes(1);
    });

    it("keeps the top window when another window covers it", async () => {
      const { windows: [main, logs] } = await bootWithWindows();
      main!.emit("focus");
      // macOS emits "hide" on occlusion while the window is still visible.
      main!.emit("hide");
      appEventHandlers.get("did-resign-active")?.();
      main!.focus.mockClear();

      appEventHandlers.get("activate")?.();

      expect(main!.focus).toHaveBeenCalledOnce();
      expect(logs!.focus).not.toHaveBeenCalled();
    });

    it("changes nothing on a Dock click while the app is already active", async () => {
      const { windows: [main, logs] } = await bootWithWindows();
      main!.emit("focus");
      appEventHandlers.get("did-resign-active")?.();
      appEventHandlers.get("did-become-active")?.();
      logs!.emit("focus");
      main!.focus.mockClear();
      logs!.focus.mockClear();

      appEventHandlers.get("activate")?.();

      expect(main!.focus).not.toHaveBeenCalled();
      expect(logs!.focus).not.toHaveBeenCalled();
    });
  });

  it("prewarms the initial thread list after starting the first window", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    refreshStartupDiscoveryMock.mockReturnValue(new Promise(() => {}));
    listThreadsMock.mockReturnValue(new Promise(() => {}));

    await import("../shell/index");
    await flushMicrotasks();

    expect(createMainWindowMock).toHaveBeenCalledWith({
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
    expect(listThreadsMock).toHaveBeenCalledWith({
      callerReason: "startup-prewarm",
      limit: 50,
      maxPages: 1,
      skipArchivedMetadataRefresh: true,
    });
    expect(refreshProvidersAtStartupMock).toHaveBeenCalledOnce();
  });

  it("starts the archive sweeper after provider refresh without delaying the first window", async () => {
    let finishRefresh!: () => void;
    refreshProvidersAtStartupMock.mockReturnValue(new Promise<void>((resolve) => { finishRefresh = resolve; }));
    await import("../shell/index");
    await flushMicrotasks();
    expect(createMainWindowMock).toHaveBeenCalled();
    expect(startThreadArchiveSweeperMock).not.toHaveBeenCalled();
    finishRefresh();
    await flushMicrotasks();
    expect(startThreadArchiveSweeperMock).toHaveBeenCalledOnce();
  });

  it("waits for a Codex selection without waiting for unrelated startup discovery", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    let finishDiscovery: (() => void) | undefined;
    refreshStartupDiscoveryMock.mockReturnValue(new Promise(() => {}));
    resolveCodexCommandMock.mockReturnValue(new Promise((resolve) => {
      finishDiscovery = () => resolve({ command: "/discovered/codex", source: "config" });
    }));
    listThreadsMock.mockResolvedValue([]);

    await import("../shell/index");
    await flushMicrotasks();

    expect(listThreadsMock).toHaveBeenCalledWith({
      callerReason: "startup-prewarm",
      limit: 50,
      maxPages: 1,
      skipArchivedMetadataRefresh: true,
    });
    expect(refreshProvidersAtStartupMock).not.toHaveBeenCalled();
    expect(scheduleTokenMiserLegacyCleanupMock).toHaveBeenCalledOnce();

    finishDiscovery?.();
    await flushMicrotasks();

    expect(refreshProvidersAtStartupMock).toHaveBeenCalledOnce();
    expect(scheduleTokenMiserLegacyCleanupMock).toHaveBeenCalledOnce();
    expect(refreshProvidersAtStartupMock).toHaveBeenCalledWith(
      expect.objectContaining({ intent: "startup" }),
    );
  });

  it("refreshes degraded provider state when Codex selection fails", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    resolveCodexCommandMock.mockRejectedValue(new Error("No Codex executable"));
    await import("../shell/index");
    await flushMicrotasks();
    expect(refreshProvidersAtStartupMock).toHaveBeenCalledOnce();
  });

  // The native quit event owns admission, even while startup is suspended.
  // Exercise both dependency boundaries and both ways each can settle.
  it.each([
    ["selection", false], ["selection", true],
    ["providers", false], ["providers", true],
  ] as const)("startup ownership oracle: quit before %s settles (reject=%s)", async (boundary, reject) => {
    let release!: () => void;
    const dependency = new Promise<void>((resolve, fail) => {
      release = () => reject ? fail(new Error("fixture startup failure")) : resolve();
    });
    if (boundary === "selection") {
      resolveCodexCommandMock.mockImplementation(async () => {
        await dependency;
        return { command: "/fixture/codex", source: "config" };
      });
    } else {
      refreshProvidersAtStartupMock.mockReturnValue(dependency);
    }
    await import("../shell/index");
    await flushMicrotasks();
    const admitted = refreshProvidersAtStartupMock.mock.calls.length;
    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await flushMicrotasks();
    release();
    await flushMicrotasks();

    expect(refreshProvidersAtStartupMock).toHaveBeenCalledTimes(admitted);
    expect(startThreadArchiveSweeperMock).not.toHaveBeenCalled();
    for (const mock of Object.values(startupBackgroundMocks)) expect(mock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce());
  });

  it.each([
    ["selection", "cancel"], ["selection", "reject"],
    ["providers", "cancel"], ["providers", "reject"],
  ] as const)("startup ownership oracle: a %s result survives quit confirmation %s", async (boundary, outcome) => {
    let releaseStartup!: () => void;
    const dependency = new Promise<void>((resolve) => { releaseStartup = resolve; });
    if (boundary === "selection") {
      resolveCodexCommandMock.mockImplementation(async () => {
        await dependency;
        return { command: "/fixture/codex", source: "config" };
      });
    } else {
      refreshProvidersAtStartupMock.mockReturnValue(dependency);
    }
    await import("../shell/index");
    await flushMicrotasks();

    let finishConfirmation!: () => void;
    requestQuitMock.mockReturnValue(new Promise<boolean>((resolve, reject) => {
      finishConfirmation = () => outcome === "cancel"
        ? resolve(false) : reject(new Error("fixture confirmation failed"));
    }));
    isQuitAllowedMock.mockReturnValue(false);
    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    releaseStartup();
    await flushMicrotasks();
    expect(disposeAppServerIpcHandlersMock).not.toHaveBeenCalled();
    finishConfirmation();
    await flushMicrotasks();

    expect(refreshProvidersAtStartupMock).toHaveBeenCalledOnce();
    expect(startThreadArchiveSweeperMock).toHaveBeenCalledOnce();
    for (const mock of Object.values(startupBackgroundMocks)) expect(mock).toHaveBeenCalledOnce();
    expect(quitMock).not.toHaveBeenCalled();
  });

  it("skips the prewarm when the Codex bootstrap is deferred for onboarding", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    isCodexBootstrapDeferredMock.mockReturnValue(true);
    listThreadsMock.mockReturnValue(new Promise(() => {}));

    await import("../shell/index");
    await flushMicrotasks();

    expect(createMainWindowMock).toHaveBeenCalledWith({
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
    expect(listThreadsMock).not.toHaveBeenCalled();
  });

  it("wires release help links to PwrAgent destinations and bundled notices", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    type TemplateItem = {
      label?: string;
      click?: () => void | Promise<void>;
      submenu?: TemplateItem[];
    };
    const template = buildFromTemplateMock.mock.calls[0]?.[0] as
      | TemplateItem[]
      | undefined;
    // Check for Updates… and About sit in the app menu on macOS and in Help
    // elsewhere, so look through every menu rather than Help alone.
    const flat = (items: TemplateItem[]): TemplateItem[] =>
      items.flatMap((entry) => [entry, ...flat(entry.submenu ?? [])]);
    const items = flat(template ?? []);
    const item = (label: string) => {
      const found = items.find((menuItem) => menuItem.label === label);
      if (!found) {
        throw new Error(`Menu item not found: ${label}`);
      }
      return found;
    };

    item("Check for Updates…").click?.();
    expect(checkForAppUpdatesNowMock).toHaveBeenCalledWith("menu");

    item("About PwrAgent").click?.();
    expect(requestOpenSettingsMock).toHaveBeenCalledWith("about");
    expect(showAboutPanelMock).not.toHaveBeenCalled();

    item("Third-Party Notices").click?.();
    expect(showThirdPartyNoticesWindowMock).toHaveBeenCalledOnce();

    item("View License").click?.();
    expect(showLicenseWindowMock).toHaveBeenCalledOnce();

    await item("PwrAgent Website").click?.();
    expect(shellOpenExternalMock).toHaveBeenCalledWith("https://pwragent.ai");

    await item("PwrAgent Documentation").click?.();
    expect(shellOpenExternalMock).toHaveBeenCalledWith(
      "https://pwragent.ai/docs/",
    );

    await item("Report an Issue…").click?.();
    expect(shellOpenExternalMock).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/issues/new",
    );

    await item("Report a Security Vulnerability…").click?.();
    expect(shellOpenExternalMock).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/security/advisories/new",
    );

    await item("View Source").click?.();
    expect(shellOpenExternalMock).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent",
    );

    expect(
      items.find((menuItem) => menuItem.label === ["Visit", "Website"].join(" ")),
    ).toBeUndefined();
  });

  it("focuses the primary local window before checking for updates when a remote viewer window is focused", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const electron = await import("electron");
    const { isFederationWindowWebContents } = await import("../shell/window");
    const {
      _resetWindowChannelsForTests,
      registerWindowChannels,
      WINDOW_KIND_MAIN,
    } = await import("../shell/window-channels");
    const { WINDOW_SHOW_THREAD_CHANNEL } = await import("../../shared/ipc");

    type TemplateItem = {
      label?: string;
      click?: () => void | Promise<void>;
      submenu?: TemplateItem[];
    };
    const template = buildFromTemplateMock.mock.calls[0]?.[0] as
      | TemplateItem[]
      | undefined;
    const flat = (items: TemplateItem[]): TemplateItem[] =>
      items.flatMap((entry) => [entry, ...flat(entry.submenu ?? [])]);
    const checkForUpdatesItem = flat(template ?? []).find(
      (menuItem) => menuItem.label === "Check for Updates…",
    );
    if (!checkForUpdatesItem) {
      throw new Error("Menu item not found: Check for Updates…");
    }

    const events: string[] = [];
    const localWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: vi.fn(() => events.push("restore")),
      show: vi.fn(() => events.push("show")),
      focus: vi.fn(() => events.push("focus")),
      webContents: { id: 401, isDestroyed: () => false },
    });
    const remoteWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: { id: 402, isDestroyed: () => false },
    });

    const previousWindows = getAllWindowsMock.getMockImplementation();
    const focusedMock = vi.mocked(electron.BrowserWindow.getFocusedWindow);
    const previousFocused = focusedMock.getMockImplementation();
    const federationMock = vi.mocked(isFederationWindowWebContents);
    const previousFederation = federationMock.getMockImplementation();

    try {
      registerWindowChannels(
        localWindow as unknown as Electron.BrowserWindow,
        WINDOW_KIND_MAIN,
        [WINDOW_SHOW_THREAD_CHANNEL],
      );
      registerWindowChannels(
        remoteWindow as unknown as Electron.BrowserWindow,
        WINDOW_KIND_MAIN,
        [WINDOW_SHOW_THREAD_CHANNEL],
        { scope: "remote", instanceId: "pwr_m2_max" },
      );
      getAllWindowsMock.mockReturnValue([localWindow, remoteWindow]);
      focusedMock.mockReturnValue(remoteWindow as unknown as Electron.BrowserWindow);
      federationMock.mockImplementation(
        (contents) => contents === remoteWindow.webContents,
      );
      checkForAppUpdatesNowMock.mockImplementation((trigger: string) => {
        events.push(`check:${trigger}`);
      });

      checkForUpdatesItem.click?.();

      expect(events).toEqual(["restore", "show", "focus", "check:menu"]);
      expect(checkForAppUpdatesNowMock).toHaveBeenCalledWith("menu");
      expect(remoteWindow.show).not.toHaveBeenCalled();
      expect(remoteWindow.focus).not.toHaveBeenCalled();
    } finally {
      _resetWindowChannelsForTests();
      if (previousWindows) {
        getAllWindowsMock.mockImplementation(previousWindows);
      } else {
        getAllWindowsMock.mockReset();
      }
      if (previousFocused) {
        focusedMock.mockImplementation(previousFocused);
      } else {
        focusedMock.mockReset();
      }
      if (previousFederation) {
        federationMock.mockImplementation(previousFederation);
      } else {
        federationMock.mockReturnValue(false);
      }
    }
  });

  it("focuses the primary local main window before checking for updates when an auxiliary window is focused or no window is focused", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const electron = await import("electron");
    const {
      _resetWindowChannelsForTests,
      registerWindowChannels,
      WINDOW_KIND_FACTORY,
      WINDOW_KIND_MAIN,
    } = await import("../shell/window-channels");
    const { WINDOW_SHOW_THREAD_CHANNEL } = await import("../../shared/ipc");

    type TemplateItem = {
      label?: string;
      click?: () => void | Promise<void>;
      submenu?: TemplateItem[];
    };
    const template = buildFromTemplateMock.mock.calls[0]?.[0] as
      | TemplateItem[]
      | undefined;
    const flat = (items: TemplateItem[]): TemplateItem[] =>
      items.flatMap((entry) => [entry, ...flat(entry.submenu ?? [])]);
    const checkForUpdatesItem = flat(template ?? []).find(
      (menuItem) => menuItem.label === "Check for Updates…",
    );
    if (!checkForUpdatesItem) {
      throw new Error("Menu item not found: Check for Updates…");
    }

    const events: string[] = [];
    const localWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: vi.fn(() => events.push("restore")),
      show: vi.fn(() => events.push("show")),
      focus: vi.fn(() => events.push("focus")),
      webContents: { id: 411, isDestroyed: () => false },
    });
    const factoryWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: { id: 412, isDestroyed: () => false },
    });

    const previousWindows = getAllWindowsMock.getMockImplementation();
    const focusedMock = vi.mocked(electron.BrowserWindow.getFocusedWindow);
    const previousFocused = focusedMock.getMockImplementation();

    try {
      registerWindowChannels(
        localWindow as unknown as Electron.BrowserWindow,
        WINDOW_KIND_MAIN,
        [WINDOW_SHOW_THREAD_CHANNEL],
      );
      registerWindowChannels(
        factoryWindow as unknown as Electron.BrowserWindow,
        WINDOW_KIND_FACTORY,
        [],
      );
      getAllWindowsMock.mockReturnValue([localWindow, factoryWindow]);
      checkForAppUpdatesNowMock.mockImplementation((trigger: string) => {
        events.push(`check:${trigger}`);
      });

      focusedMock.mockReturnValue(factoryWindow as unknown as Electron.BrowserWindow);
      checkForUpdatesItem.click?.();
      expect(events).toEqual(["restore", "show", "focus", "check:menu"]);

      events.length = 0;
      focusedMock.mockReturnValue(null);
      checkForUpdatesItem.click?.();
      expect(events).toEqual(["restore", "show", "focus", "check:menu"]);
    } finally {
      _resetWindowChannelsForTests();
      if (previousWindows) {
        getAllWindowsMock.mockImplementation(previousWindows);
      } else {
        getAllWindowsMock.mockReset();
      }
      if (previousFocused) {
        focusedMock.mockImplementation(previousFocused);
      } else {
        focusedMock.mockReset();
      }
    }
  });

  it("wires the Profiles menu to profile opening and profile settings", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    listDesktopPwrAgentProfilesMock.mockReturnValue({
      activeProfile: "default",
      defaultProfile: "default",
      profiles: [
        {
          active: true,
          canDelete: false,
          codexProfile: {
            codexHome: "/codex/default",
            displayName: "default",
            exists: true,
            hasAuthFile: true,
            hasConfigFile: true,
            name: "default",
            selected: true,
            source: "default",
          },
          default: true,
          name: "default",
          profileDir: "/profiles/default",
          showInMenu: true,
        },
        {
          active: false,
          canDelete: true,
          codexProfile: {
            codexHome: "/codex/work",
            displayName: "work",
            exists: true,
            hasAuthFile: true,
            hasConfigFile: true,
            name: "work",
            selected: true,
            source: "directory",
          },
          default: false,
          lastUsed: new Date().toISOString(),
          name: "work",
          profileDir: "/profiles/work",
          showInMenu: true,
        },
      ],
    });

    await import("../shell/index");
    await flushMicrotasks();

    const template = buildFromTemplateMock.mock.calls[0]?.[0] as
      | Array<{
          label?: string;
          submenu?: Array<{
            label?: string;
            click?: () => void | Promise<void>;
          }>;
        }>
      | undefined;
    const profilesMenu = template?.find((item) => item.label === "Profiles");
    const item = (label: string) =>
      profilesMenu?.submenu?.find((menuItem) => menuItem.label === label);

    item("work")?.click?.();
    await flushMicrotasks();
    expect(openDesktopPwrAgentProfileMock).toHaveBeenCalledWith({
      profile: "work",
    });
    expect(setApplicationMenuMock).toHaveBeenCalledTimes(2);

    item("Manage Profiles…")?.click?.();
    expect(requestOpenSettingsMock).toHaveBeenLastCalledWith("profiles");

    item("New Profile…")?.click?.();
    expect(requestOpenSettingsMock).toHaveBeenLastCalledWith("profiles", "new");
  });

  it("coalesces burst federation peer status notifications into one menu rebuild and one connectedPeerTargets read", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    let statusListener: ((instanceId: string, status: string) => void) | undefined;
    federationPeerStatusChangedMock.mockImplementation(
      (listener?: (instanceId: string, status: string) => void) => {
        statusListener = listener;
        return () => {
          statusListener = undefined;
        };
      },
    );

    await import("../shell/index");
    await flushMicrotasks();

    expect(statusListener).toBeDefined();
    setApplicationMenuMock.mockClear();
    connectedPeerTargetsMock.mockClear();
    connectedPeerTargetsMock.mockReturnValue(
      Array.from({ length: 12 }, (_, index) => ({
        target: { scope: "remote" as const, instanceId: `peer_${index}` },
        label: `Machine ${index}`,
        capabilities: ["remote_window" as const],
      })),
    );

    // Simulate a single peer-directory replacement transitioning 12 peers synchronously.
    for (let index = 0; index < 12; index += 1) {
      statusListener?.(`peer_${index}`, "connected");
    }
    await flushMicrotasks();

    expect(setApplicationMenuMock).toHaveBeenCalledTimes(1);
    expect(connectedPeerTargetsMock).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending federation menu-refresh microtask when shutdown disposes main-process resources", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    let statusListener: ((instanceId: string, status: string) => void) | undefined;
    federationPeerStatusChangedMock.mockImplementation(
      (listener?: (instanceId: string, status: string) => void) => {
        statusListener = listener;
        return () => {
          statusListener = undefined;
        };
      },
    );

    await import("../shell/index");
    await flushMicrotasks();

    expect(statusListener).toBeDefined();
    setApplicationMenuMock.mockClear();
    connectedPeerTargetsMock.mockClear();

    // Queue a coalesced refresh right before shutdown tears down resources.
    statusListener?.("peer_1", "disconnected");
    appEventHandlers.get("will-quit")?.();
    await flushMicrotasks();

    expect(setApplicationMenuMock).not.toHaveBeenCalled();
    expect(connectedPeerTargetsMock).not.toHaveBeenCalled();
  });

  it("logs startup thread list prewarm failures without blocking startup", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    listThreadsMock.mockRejectedValue(new Error("codex unavailable"));

    await import("../shell/index");
    await flushMicrotasks();

    expect(createMainWindowMock).toHaveBeenCalledWith({
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
    expect(mainLogWarnMock).toHaveBeenCalledWith(
      "startup thread list prewarm failed",
      expect.objectContaining({
        error: "codex unavailable",
      }),
    );
  });

  it("routes File -> New Thread through the shared main-window request helper", async () => {
    await import("../shell/index");
    await flushMicrotasks();

    const template = buildFromTemplateMock.mock.calls[0]?.[0] as
      | Array<{
          label?: string;
          submenu?: Array<{
            label?: string;
            click?: () => void | Promise<void>;
          }>;
        }>
      | undefined;
    const fileMenu = template?.find((item) => item.label === "File");
    const newThread = fileMenu?.submenu?.find((menuItem) => menuItem.label === "New Thread");

    newThread?.click?.();

    expect(requestOpenNewThreadMock).toHaveBeenCalledOnce();
  });

  it("keeps a Profiles -> Remote Instances window subscribed to live transcript events", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    const peer = {
      target: { scope: "remote" as const, instanceId: "owner_one" },
      label: "Owner One",
      capabilities: [
        "event_subscriptions" as const,
        "remote_window" as const,
        "thread_detail" as const,
        "thread_navigation" as const,
      ],
    };
    connectedPeerTargetsMock.mockReturnValue([peer]);
    const remoteWindowHandlers = new Map<string, Array<() => void>>();
    const remoteWindowSend = vi.fn();
    const remoteWindow = {
      id: 42,
      webContents: {
        id: 42,
        isDestroyed: () => false,
        send: remoteWindowSend,
      },
      on: (event: string, handler: () => void) => {
        const handlers = remoteWindowHandlers.get(event) ?? [];
        handlers.push(handler);
        remoteWindowHandlers.set(event, handlers);
      },
      once: (event: string, handler: () => void) => {
        const handlers = remoteWindowHandlers.get(event) ?? [];
        handlers.push(handler);
        remoteWindowHandlers.set(event, handlers);
      },
    };
    createMainWindowMock.mockImplementation((options?: {
      federationTarget?: { scope: "remote"; instanceId: string };
    }) => options?.federationTarget
      ? remoteWindow
      : {
          on: (event: string, handler: (...args: unknown[]) => void) => {
            mainWindowHandlers.set(event, handler);
          },
          once: (event: string, handler: (...args: unknown[]) => void) => {
            mainWindowHandlers.set(event, handler);
          },
          isVisible: () => false,
        });

    await import("../shell/index");
    await flushMicrotasks();

    type TestMenuItem = {
      label?: string;
      click?: () => void;
      submenu?: TestMenuItem[];
    };
    const template = buildFromTemplateMock.mock.calls[0]?.[0] as
      | TestMenuItem[]
      | undefined;
    // One connected peer stays inline under the "Remote Instances" heading
    // in the Profiles menu rather than collapsing into a submenu.
    const profilesMenu = template?.find((item) => item.label === "Profiles");
    const owner = profilesMenu?.submenu?.find(
      (item) => item.label === peer.label,
    );

    owner?.click?.();

    expect(createMainWindowMock).toHaveBeenLastCalledWith({
      federationLabel: peer.label,
      federationTarget: peer.target,
      initialThread: undefined,
    });
    expect(setRemoteWindowEventSubscriptionMock).toHaveBeenCalledWith(
      remoteWindow.webContents.id,
      peer.target.instanceId,
      peer.capabilities,
    );

    const {
      _resetWindowChannelsForTests,
      registerWindowChannels,
      WINDOW_KIND_MAIN,
    } = await import("../shell/window-channels");
    const { AGENT_EVENT_CHANNEL } = await import("../../shared/ipc");
    _resetWindowChannelsForTests();
    registerWindowChannels(
      remoteWindow as never,
      WINDOW_KIND_MAIN,
      [AGENT_EVENT_CHANNEL],
      peer.target,
    );
    const { broadcastAgentEvent } = await vi.importActual<
      typeof import("../shell/ipc/agent-ipc")
    >("../shell/ipc/agent-ipc");
    const liveEvent = {
      backend: "codex",
      federationTarget: peer.target,
      notification: {
        method: "item/agentMessage/delta",
        params: {
          delta: "live after snapshot",
          itemId: "item-1",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      },
    } as AgentEvent;

    // The renderer's initial navigation snapshot is pull-based. A later
    // owner event must still cross the subscription gate into this window.
    broadcastAgentEvent(liveEvent);
    const { flushRendererAgentEvents } = await import("../shell/renderer-agent-event-delivery");
    flushRendererAgentEvents(remoteWindow.webContents as never);

    expect(remoteWindowSend).toHaveBeenCalledWith(
      AGENT_EVENT_CHANNEL,
      liveEvent,
    );

    broadcastAgentEvent(liveEvent);
    remoteWindowSend.mockClear();
    for (const handler of remoteWindowHandlers.get("closed") ?? []) {
      handler();
    }
    flushRendererAgentEvents(remoteWindow.webContents as never);
    expect(remoteWindowSend).not.toHaveBeenCalled();
    expect(clearRendererEventSubscriptionsMock).toHaveBeenCalledWith(
      remoteWindow.webContents.id,
      "remote-window",
    );

    remoteWindowSend.mockClear();
    broadcastAgentEvent(liveEvent);
    expect(remoteWindowSend).not.toHaveBeenCalled();
    _resetWindowChannelsForTests();
  });

  it("logs unexpected background messaging startup failures", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    messagingLeaseStartMock.mockRejectedValue(new Error("config load failed"));

    await import("../shell/index");
    await flushMicrotasks();

    expect(createMainWindowMock).toHaveBeenCalledWith({
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
    expect(mainLogErrorMock).toHaveBeenCalledWith(
      "messaging runtime failed during background startup",
      expect.objectContaining({
        error: "config load failed",
      }),
    );
  });

  it("reuses the same startup CPU profiler on app activate", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const activateHandler = appEventHandlers.get("activate");
    expect(activateHandler).toBeTypeOf("function");
    if (!activateHandler) {
      return;
    }

    activateHandler();

    expect(createMainWindowMock).toHaveBeenNthCalledWith(1, {
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
    expect(createMainWindowMock).toHaveBeenNthCalledWith(2, {
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
  });

  it("does not recreate a window from Dock activation after quit teardown begins", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    appEventHandlers.get("before-quit")?.();
    appEventHandlers.get("activate")?.();

    expect(createMainWindowMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));
  });

  it("does not recreate a window from Dock activation during an update install", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    // The update install closes every window without flipping quitInProgress;
    // window creation must still be blocked so a Dock click can't boot a fresh
    // window while Squirrel is swapping the bundle.
    isUpdateInstallInProgressMock.mockReturnValue(true);
    getAllWindowsMock.mockReturnValue([]);

    appEventHandlers.get("activate")?.();

    expect(createMainWindowMock).toHaveBeenCalledTimes(1);
  });

  it("does not recreate a window from profile focus after quit begins", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const watcherCalls = startProfileFocusRequestWatcherMock.mock.calls as unknown as Array<
      [string, { onFocus: () => void }]
    >;
    const onFocus = watcherCalls[0]?.[1].onFocus;
    expect(onFocus).toBeTypeOf("function");
    if (!onFocus) {
      return;
    }

    appEventHandlers.get("before-quit")?.();
    onFocus();

    expect(createMainWindowMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));
  });

  it("does not resume window creation when profiler startup finishes during quit", async () => {
    let finishStart!: () => void;
    startupProfilerInstance.start.mockReturnValue(new Promise<void>((resolve) => { finishStart = resolve; }));
    await import("../shell/index");
    await flushMicrotasks();
    expect(startupProfilerInstance.start).toHaveBeenCalledOnce();
    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(startupProfilerInstance.stop).toHaveBeenCalledOnce());
    finishStart();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledOnce());
    expect(createMainWindowMock).not.toHaveBeenCalled();
    expect(registerAgentIpcHandlersMock).not.toHaveBeenCalled();
    expect(registerPersonaIpcMock).not.toHaveBeenCalled();
  });

  it("flushes every capture before closing windows and permits the reentrant quit", async () => {
    let finishStartup!: () => void;
    let finishHot!: () => void;
    startupProfilerInstance.stop.mockReturnValue(new Promise<void>((resolve) => { finishStartup = resolve; }));
    stopWindowDiagnosticsMock.mockReturnValue(new Promise<void>((resolve) => { finishHot = resolve; }));
    await import("../shell/index");
    await flushMicrotasks();
    getAllWindowsMock.mockClear();
    const event = { preventDefault: vi.fn() };
    appEventHandlers.get("before-quit")?.(event);
    appEventHandlers.get("before-quit")?.(event);
    await vi.waitFor(() => expect(stopWindowDiagnosticsMock).toHaveBeenCalledOnce());
    expect(startupProfilerInstance.stop).toHaveBeenCalledOnce();
    expect(getAllWindowsMock).not.toHaveBeenCalled();
    finishStartup();
    await flushMicrotasks();
    expect(getAllWindowsMock).not.toHaveBeenCalled();
    const resumedEvent = { preventDefault: vi.fn() };
    quitMock.mockImplementation(() => appEventHandlers.get("before-quit")?.(resumedEvent));
    finishHot();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledOnce());
    expect(resumedEvent.preventDefault).not.toHaveBeenCalled();
    expect(startupProfilerInstance.stop).toHaveBeenCalledOnce();
    expect(stopWindowDiagnosticsMock).toHaveBeenCalledOnce();
  });

  it.each(["resolve", "reject"])("releases a hung flush at 10 seconds and ignores a late %s", async (settlement) => {
    vi.useFakeTimers();
    let resolveStop!: () => void;
    let rejectStop!: (error: Error) => void;
    stopWindowDiagnosticsMock.mockReturnValue(new Promise<void>((resolve, reject) => {
      resolveStop = resolve;
      rejectStop = reject;
    }));
    await import("../shell/index");
    await flushMicrotasks();
    const event = { preventDefault: vi.fn() };
    appEventHandlers.get("before-quit")?.(event);
    await vi.advanceTimersByTimeAsync(9_999);
    appEventHandlers.get("before-quit")?.(event);
    expect(quitMock).not.toHaveBeenCalled();
    expect(disposeAgentIpcHandlersMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // The retry is a setImmediate (quit-retry.ts), which the fake clock runs
    // only on a tick that advances time.
    await vi.advanceTimersByTimeAsync(1);
    expect(quitMock).toHaveBeenCalledOnce();
    expect(stopWindowDiagnosticsMock).toHaveBeenCalledOnce();
    if (settlement === "resolve") resolveStop();
    else rejectStop(new Error("late diagnostics failure"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(quitMock).toHaveBeenCalledOnce();
    expect(mainLogWarnMock).toHaveBeenCalledWith("shutdown phase timed-out", expect.objectContaining({ phase: "diagnostics" }));
  });

  it.each(["throw", "reject"])("still drains other captures after a diagnostics %s and a throwing logger", async (failure) => {
    startupProfilerInstance.stop.mockImplementation(() => {
      if (failure === "throw") throw new Error("stop failed");
      return Promise.reject(new Error("stop failed"));
    });
    let finish!: () => void;
    stopWindowDiagnosticsMock.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    mainLogWarnMock.mockImplementation((message) => {
      if (message === "shutdown phase failed") throw new Error("logger failed");
    });
    await import("../shell/index");
    await flushMicrotasks();
    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(stopWindowDiagnosticsMock).toHaveBeenCalledOnce());
    expect(quitMock).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledOnce());
  });

  it("charges diagnostics time to the existing 14 second shutdown allowance", async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    stopWindowDiagnosticsMock.mockReturnValue(new Promise<void>(() => {}));
    disposeIntegratedTerminalIpcHandlersMock.mockReturnValue(new Promise<void>(() => {}));
    disposeDesktopMessagingRuntimeMock.mockReturnValue(new Promise<void>(() => {}));
    await import("../shell/index");
    await flushMicrotasks();
    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(13_999);
    expect(quitMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(quitMock).toHaveBeenCalledOnce();
    expect(disposeAppServerIpcHandlersMock).not.toHaveBeenCalled();
  });

  it.each([false, true])("lets the updater own a pending diagnostics flush (normal quit first: %s)", async (normalQuitFirst) => {
    vi.useFakeTimers();
    stopWindowDiagnosticsMock.mockReturnValue(new Promise<void>(() => {}));
    await import("../shell/index");
    await flushMicrotasks();
    if (normalQuitFirst) appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    isUpdateInstallInProgressMock.mockReturnValue(true);
    const prepare = setUpdateInstallPreparationHandlerMock.mock.calls.at(-1)?.[0];
    expect(prepare).toBeTypeOf("function");
    const handoff = vi.fn(() => {
      isUpdateInstallUpdaterQuitReadyMock.mockReturnValue(true);
      const event = { preventDefault: vi.fn() };
      appEventHandlers.get("before-quit")?.(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
    });
    const update = prepare!().then(handoff);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(handoff).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await update;
    expect(handoff).toHaveBeenCalledOnce();
    expect(quitMock).not.toHaveBeenCalled();
    expect(stopWindowDiagnosticsMock).toHaveBeenCalledOnce();
  });

  it("stops the profile heartbeat refresh between the resource barrier and quit", async () => {
    // The heartbeat is a synchronous main-thread write every 10s. Left armed,
    // it ran inside Electron's native quit on Windows and blocked the close.
    let refreshArmed = true;
    stopProfileRuntimeHeartbeatRefreshMock.mockImplementation(() => {
      refreshArmed = false;
    });
    let refreshArmedAtQuit: boolean | undefined;
    quitMock.mockImplementation(() => {
      refreshArmedAtQuit ??= refreshArmed;
    });
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));

    expect(refreshArmedAtQuit).toBe(false);
    expect(stopProfileRuntimeHeartbeatRefreshMock).toHaveBeenCalledTimes(1);
    // Not before the runtime is released: the marker is its liveness proof.
    expect(disposeAppServerIpcHandlersMock.mock.invocationCallOrder[0]).toBeLessThan(
      stopProfileRuntimeHeartbeatRefreshMock.mock.invocationCallOrder[0],
    );
    expect(disposeAppStateMock).not.toHaveBeenCalled();
  });

  it("awaits async resource disposal before completing quit", async () => {
    let finishTerminalShutdown!: () => void;
    disposeIntegratedTerminalIpcHandlersMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishTerminalShutdown = resolve;
      }),
    );
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const event = { preventDefault: vi.fn() };
    appEventHandlers.get("before-quit")?.(event);
    await vi.waitFor(() =>
      expect(disposeIntegratedTerminalIpcHandlersMock).toHaveBeenCalledTimes(1),
    );

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(quitMock).not.toHaveBeenCalled();

    finishTerminalShutdown();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));

    expect(disposeRendererErrorIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeComposerDraftIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeIntegratedTerminalIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeFederationIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeMcpConnectionIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeSettingsIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeAppStateMock).not.toHaveBeenCalled();
    appEventHandlers.get("will-quit")?.();
    expect(disposeAppStateMock).not.toHaveBeenCalled();
    processEventHandlers.get("exit")?.();
    expect(disposeAppServerIpcHandlersMock.mock.invocationCallOrder[0]).toBeLessThan(
      disposeAppStateMock.mock.invocationCallOrder[0],
    );
    expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledTimes(1);
    expect(disposeDesktopFederationRuntimeMock).toHaveBeenCalledTimes(1);
    expect(disposeThreadTodoIpcHandlersMock).toHaveBeenCalledOnce();
    expect(disposeThreadTodoIpcHandlersMock.mock.invocationCallOrder[0]).toBeLessThan(
      disposeDesktopFederationRuntimeMock.mock.invocationCallOrder[0],
    );
    expect(closeMcpConnectionGatewayServiceMock).toHaveBeenCalledTimes(1);
    expect(disposeAppStateMock).toHaveBeenCalledTimes(1);
    expect(quitMock).toHaveBeenCalledTimes(1);

    appEventHandlers.get("before-quit")?.(event);
    await flushMicrotasks();
    expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledTimes(1);
    expect(disposeDesktopFederationRuntimeMock).toHaveBeenCalledTimes(1);
    expect(closeMcpConnectionGatewayServiceMock).toHaveBeenCalledTimes(1);
  });

  it("fences PR polling before closing discovery admission and awaits the drain before quit", async () => {
    let finishDiscovery!: () => void;
    closeDesktopSettingsCommandDiscoveryMock.mockReturnValue(new Promise<void>((resolve) => {
      finishDiscovery = resolve;
    }));
    startupProfilerInstance.start.mockResolvedValue();
    await import("../shell/index");
    await flushMicrotasks();

    const event = { preventDefault: vi.fn() };
    appEventHandlers.get("before-quit")?.(event);
    // The first call closes admission synchronously; the resource phase
    // subsequently awaits the same drain after the other owners settle.
    expect(closeDesktopSettingsCommandDiscoveryMock).toHaveBeenCalledOnce();
    expect(preparePrPollingShutdownMock).toHaveBeenCalledOnce();
    expect(preparePrPollingShutdownMock.mock.invocationCallOrder[0]).toBeLessThan(
      closeDesktopSettingsCommandDiscoveryMock.mock.invocationCallOrder[0],
    );
    await vi.waitFor(() => expect(closeDesktopSettingsCommandDiscoveryMock).toHaveBeenCalledTimes(2));
    expect(closeDesktopSettingsCommandDiscoveryMock.mock.invocationCallOrder[0]).toBeLessThan(
      stopWindowDiagnosticsMock.mock.invocationCallOrder[0],
    );
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(disposeAppServerIpcHandlersMock).not.toHaveBeenCalled();
    expect(quitMock).not.toHaveBeenCalled();

    finishDiscovery();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledOnce());
    expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce();
  });

  it("closes renderer windows before disposing their ipc handlers", async () => {
    let closeWindow!: () => void;
    const window = {
      close: vi.fn(),
      destroy: vi.fn(),
      isDestroyed: vi.fn(() => false),
      once: vi.fn((event: string, handler: () => void) => {
        if (event === "closed") {
          closeWindow = handler;
        }
      }),
    };
    getAllWindowsMock.mockReturnValue([window]);
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const event = { preventDefault: vi.fn() };
    appEventHandlers.get("before-quit")?.(event);
    await flushMicrotasks();

    expect(event.preventDefault).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(window.close).toHaveBeenCalledOnce());
    expect(disposeComposerDraftIpcHandlersMock).not.toHaveBeenCalled();
    expect(disposeAgentIpcHandlersMock).not.toHaveBeenCalled();
    expect(disposeAppServerIpcHandlersMock).not.toHaveBeenCalled();

    closeWindow();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledOnce());

    expect(disposeComposerDraftIpcHandlersMock).toHaveBeenCalledOnce();
    expect(disposeAgentIpcHandlersMock).toHaveBeenCalledOnce();
    expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce();
    expect(window.destroy).not.toHaveBeenCalled();
  });

  it("continues shutdown when closing windows changes the window snapshot", async () => {
    let mainWindowClosed!: () => void;
    let childWindowDestroyed = false;
    let racingWindowDestroyed = false;
    const childWindow = {
      close: vi.fn(() => {
        throw new Error("close called after destroy");
      }),
      destroy: vi.fn(),
      id: 2,
      isDestroyed: vi.fn(() => childWindowDestroyed),
      once: vi.fn(),
    };
    const mainWindow = {
      close: vi.fn(() => {
        childWindowDestroyed = true;
        mainWindowClosed();
      }),
      destroy: vi.fn(),
      id: 1,
      isDestroyed: vi.fn(() => false),
      once: vi.fn((event: string, handler: () => void) => {
        if (event === "closed") {
          mainWindowClosed = handler;
        }
      }),
    };
    const racingWindow = {
      close: vi.fn(() => {
        racingWindowDestroyed = true;
        throw new Error("window was destroyed while closing");
      }),
      destroy: vi.fn(),
      id: 3,
      isDestroyed: vi.fn(() => racingWindowDestroyed),
      once: vi.fn(),
    };
    getAllWindowsMock.mockReturnValue([
      mainWindow,
      childWindow,
      racingWindow,
    ]);
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledOnce());

    expect(mainWindow.close).toHaveBeenCalledOnce();
    expect(childWindow.close).not.toHaveBeenCalled();
    expect(racingWindow.close).toHaveBeenCalledOnce();
    expect(mainLogWarnMock).toHaveBeenCalledWith(
      "failed to close renderer window during shutdown",
      expect.objectContaining({
        error: "window was destroyed while closing",
        windowId: 3,
      }),
    );
    expect(disposeComposerDraftIpcHandlersMock).toHaveBeenCalledOnce();
    expect(disposeAgentIpcHandlersMock).toHaveBeenCalledOnce();
    expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce();
    expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledOnce();
  });

  it("reuses one quit barrier while messaging and app-server teardown settle", async () => {
    let finishMessaging!: () => void;
    let finishAppServer!: () => void;
    disposeDesktopMessagingRuntimeMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishMessaging = resolve;
      }),
    );
    disposeAppServerIpcHandlersMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishAppServer = resolve;
      }),
    );
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const event = { preventDefault: vi.fn() };
    appEventHandlers.get("before-quit")?.(event);
    appEventHandlers.get("before-quit")?.(event);
    await flushMicrotasks();

    await vi.waitFor(() => expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledOnce());
    expect(disposeDesktopFederationRuntimeMock).toHaveBeenCalledOnce();
    expect(disposeAppServerIpcHandlersMock).not.toHaveBeenCalled();
    expect(quitMock).not.toHaveBeenCalled();

    finishMessaging();
    await vi.waitFor(() =>
      expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce(),
    );
    expect(quitMock).not.toHaveBeenCalled();

    finishAppServer();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledOnce());
    expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledOnce();
    expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce();
  });

  it("handles messaging runtime disposal failures during shutdown", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    disposeDesktopMessagingRuntimeMock.mockRejectedValueOnce(
      new Error("adapter stop failed"),
    );

    await import("../shell/index");
    await flushMicrotasks();

    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledOnce());

    expect(mainLogWarnMock).toHaveBeenCalledWith(
      "shutdown phase failed",
      expect.objectContaining({
        error: "adapter stop failed",
        phase: "messaging",
      }),
    );
    expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce();
  });

  it("routes closing the last window through the shared quit flow", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    appEventHandlers.get("window-all-closed")?.();
    await flushMicrotasks();

    expect(requestQuitMock).toHaveBeenCalledWith({
      source: "window-all-closed",
    });
  });

  it("does not re-enter quit when the confirmation window closes after cancellation", async () => {
    let resolveQuit!: (didQuit: boolean) => void;
    isQuitAllowedMock.mockReturnValue(false);
    requestQuitMock.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveQuit = resolve;
      }),
    );
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    appEventHandlers.get("window-all-closed")?.();
    appEventHandlers.get("window-all-closed")?.();

    expect(requestQuitMock).toHaveBeenCalledTimes(1);

    resolveQuit(false);
    await flushMicrotasks();
    appEventHandlers.get("activate")?.();

    await vi.waitFor(() => expect(createMainWindowMock).toHaveBeenCalledTimes(2));
  });

  it("completes quit when all windows close after before-quit approves shutdown", async () => {
    const event = { preventDefault: vi.fn() };
    isQuitAllowedMock.mockReturnValue(false);
    requestQuitMock.mockImplementation(async () => {
      isQuitAllowedMock.mockReturnValue(true);
      return true;
    });
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    appEventHandlers.get("before-quit")?.(event);
    await flushMicrotasks();
    appEventHandlers.get("window-all-closed")?.();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(requestQuitMock).toHaveBeenCalledWith({
      performQuit: expect.any(Function),
      source: "before-quit",
    });
    expect(quitMock).toHaveBeenCalledTimes(1);
  });

  describe("under a native quit (Dock → Quit, logout, Electron's SIGTERM)", () => {
    // Route the real handlers through a model of Electron's quit state
    // machine. The quit manager is mocked here, so mirror createQuitManager's
    // no-blocker path: allow the quit and call performQuit synchronously,
    // which is what makes before-quit re-entrant.
    async function bootWithElectronQuitModel(
      options: { quitAllowed?: boolean } = {},
    ): Promise<ElectronQuitModel> {
      await import("../shell/index");
      await flushMicrotasks();
      const model = new ElectronQuitModel(["main"]);
      let quitAllowed = options.quitAllowed ?? false;
      isQuitAllowedMock.mockImplementation(() => quitAllowed);
      allowImmediateQuitMock.mockImplementation(() => {
        quitAllowed = true;
      });
      requestQuitMock.mockImplementation(
        async (options?: { performQuit?: () => void }) => {
          quitAllowed = true;
          (options?.performQuit ?? model.quit)();
          return true;
        },
      );
      quitMock.mockImplementation(model.quit);
      getAllWindowsMock.mockImplementation(() => model.browserWindows());
      for (const name of ["before-quit", "will-quit", "window-all-closed"]) {
        model.on(name, (event) => appEventHandlers.get(name)?.(event));
      }
      return model;
    }

    it("never re-enters app.quit() inside the before-quit dispatch", async () => {
      const model = await bootWithElectronQuitModel();

      await model.quitFromNativeTask();
      await model.settle();

      // Resource shutdown closes the window while Electron is not quitting,
      // so window-all-closed may come first; either it or the retry then
      // issues the final pass.
      expect(model.reentrantQuits).toBe(0);
      expect(model.emitted.filter((name) => name === "before-quit")).toHaveLength(3);
      expect(model.emitted.slice(-3)).toEqual(["before-quit", "will-quit", "quit"]);
    });

    // `quitAllowed: true` is a quit the manager already accepted whose
    // performQuit has not run yet, such as the Agent tool's deferred stop;
    // that native pass starts resource shutdown inside its own dispatch.
    it.each([false, true])("retries after the dispatch when resource shutdown settles inside it (quit already allowed: %s)", async (quitAllowed) => {
      // Shutdown rejects before it closes a window, so its retry settles in
      // the microtask checkpoint of whichever pass started it. Retried from a
      // native pass, the nested pass starts closing the window, the outer
      // pass clears is_quitting_, and only window-all-closed asking again
      // ends the quit.
      federationShutdownExitingMock.mockImplementation(() => {
        throw new Error("federation shutdown notice failed");
      });
      const model = await bootWithElectronQuitModel({ quitAllowed });

      await model.quitFromNativeTask();
      await model.settle();

      expect(mainLogWarnMock).toHaveBeenCalledWith(
        "main process shutdown barrier failed",
        expect.objectContaining({ source: "before-quit" }),
      );
      expect(model.reentrantQuits).toBe(0);
      expect(model.emitted).not.toContain("window-all-closed");
      expect(model.emitted.slice(-4)).toEqual([
        "close:main",
        "closed:main",
        "will-quit",
        "quit",
      ]);
    });
  });

  it("initializes app state in active-profile mode when boot decision is open", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    expect(initializeMainLoggerMock).toHaveBeenCalledWith({
      logDirectory: "/tmp/logs",
      profileName: "default",
    });
    // Open decision → today's flow. No bootstrap cleanup needed
    // mid-boot (the previous-boot's bootstrap dir, if any, gets
    // wiped only on `open` decisions — see comment in index.ts).
    expect(initializeAppStateMock).toHaveBeenCalledWith("active-profile", expect.any(Function), {
      recordsRendererReady: true,
    });
    expect(cleanupBootstrapProfileMock).toHaveBeenCalledTimes(1);
  });

  it("initializes app state in bootstrap mode when boot decision is no-profile-configured", async () => {
    resolveProfileBootDecisionMock.mockReturnValue({ kind: "no-profile-configured" });
    buildDockProfileSnapshotMock.mockReturnValue({
      schemaVersion: 2,
      pwragentHome: "/tmp/pwragent",
      defaultProfile: "default",
      profiles: [],
    });
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    expect(initializeMainLoggerMock).toHaveBeenCalledWith({
      logDirectory: "/tmp/logs",
      profileName: "bootstrap",
    });
    // Bootstrap mode runs the wizard against the .bootstrap/ dir.
    // No cleanup at boot — we ARE the bootstrap session that will
    // own that dir; cleanup happens at graduation in Task E.
    expect(initializeAppStateMock).toHaveBeenCalledWith("bootstrap", undefined, {
      recordsRendererReady: true,
    });
    expect(runStartupStorageMaintenanceMock).not.toHaveBeenCalled();
    expect(cleanupBootstrapProfileMock).not.toHaveBeenCalled();
    if (process.platform === "darwin") {
      expect(writeDockProfileSnapshotMock).toHaveBeenCalledWith({
        schemaVersion: 2,
        pwragentHome: "/tmp/pwragent",
        defaultProfile: "default",
        profiles: [],
      });
      const dockTemplate = buildFromTemplateMock.mock.calls.at(-1)?.[0] as
        Array<{ submenu?: Array<{ enabled?: boolean; label?: string }> }>;
      expect(dockTemplate).toEqual([
        {
          label: "Open Profile",
          submenu: [
            {
              enabled: false,
              label: "No Profiles Found",
            },
          ],
        },
      ]);
    } else {
      expect(writeDockProfileSnapshotMock).not.toHaveBeenCalled();
      expect(dockSetMenuMock).not.toHaveBeenCalled();
    }
  });

  it("initializes app state in bootstrap mode when env names a missing profile", async () => {
    resolveProfileBootDecisionMock.mockReturnValue({
      kind: "missing-named-profile",
      requestedName: "ghost",
      source: "env",
    });
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    expect(initializeMainLoggerMock).toHaveBeenCalledWith({
      logDirectory: "/tmp/logs",
      profileName: "ghost",
    });
    // PWRAGENT_PROFILE=ghost on a host that doesn't have a ghost
    // profile dir: pre-#524 silently materialized one. Now we drop
    // into bootstrap mode so the wizard can ask "set up ghost,
    // or exit?" before committing anything to disk.
    expect(initializeAppStateMock).toHaveBeenCalledWith("bootstrap", undefined, {
      recordsRendererReady: true,
    });
  });

  it("does not register runtime identity IPC in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    expect(registerRuntimeIdentityIpcHandlersMock).not.toHaveBeenCalled();

    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledOnce());
    expect(disposeApplicationIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeComposerDraftIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeIntegratedTerminalIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeFederationIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeSettingsIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeWindowPointerIpcHandlersMock).toHaveBeenCalledTimes(1);
    expect(disposeRuntimeIdentityIpcHandlersMock).not.toHaveBeenCalled();
    expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(disposeScheduledThreadActionServiceMock).toHaveBeenCalledTimes(1)
    );
    expect(
      disposeAppServerIpcHandlersMock.mock.invocationCallOrder[0],
    ).toBeLessThan(
      disposeScheduledThreadActionServiceMock.mock.invocationCallOrder[0]!,
    );
  });

  it.each(["linux", "darwin"] as const)(
    "handles %s system shutdown during profiler startup through normal cleanup without confirmation",
    async (platform) => {
      vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
      let finishStart!: () => void;
      startupProfilerInstance.start.mockImplementation(() => new Promise<void>((resolve) => {
        finishStart = resolve;
      }));
      await import("../shell/index");
      await flushMicrotasks();

      // Registration must precede the first asynchronous startup operation.
      expect(powerMonitorEventHandlers.get("shutdown")).toBeTypeOf("function");
      expect(createMainWindowMock).not.toHaveBeenCalled();
      const model = new ElectronQuitModel([]);
      let quitAllowed = false;
      isQuitAllowedMock.mockImplementation(() => quitAllowed);
      const preventDefault = vi.fn();
      allowImmediateQuitMock.mockImplementation(() => {
        expect(preventDefault).toHaveBeenCalledOnce();
        quitAllowed = true;
      });
      quitMock.mockImplementation(model.quit);
      for (const name of ["before-quit", "will-quit", "window-all-closed", "quit"]) {
        model.on(name, (event) => appEventHandlers.get(name)?.(event));
      }

      powerMonitorEventHandlers.get("shutdown")?.({ preventDefault });
      await model.settle();
      expect(model.hasQuit).toBe(true);
      expect(model.reentrantQuits).toBe(0);
      expect(requestQuitMock).not.toHaveBeenCalled();
      expect(startupProfilerInstance.stop).toHaveBeenCalledExactlyOnceWith("app-quit");
      expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledOnce();
      expect(disposeDesktopFederationRuntimeMock).toHaveBeenCalledOnce();
      expect(disposeAppServerIpcHandlersMock).toHaveBeenCalledOnce();
      expect(exitMock).not.toHaveBeenCalled();

      finishStart();
      await flushMicrotasks();
      expect(createMainWindowMock).not.toHaveBeenCalled();
      expect(initializeAppStateMock).not.toHaveBeenCalled();
    },
  );

  it("does not create the lease coordinators on early SIGTERM", async () => {
    whenReadyMock.mockReturnValue(new Promise(() => {}));
    isAppStateInitializedMock.mockReturnValue(false);
    getExistingRuntimeMessagingLeaseCoordinatorMock.mockReturnValue(null);
    getExistingRuntimeFederationLeaseCoordinatorMock.mockReturnValue(null);

    await import("../shell/index");

    const sigtermHandler = processEventHandlers.get("SIGTERM");
    expect(sigtermHandler).toBeTypeOf("function");
    if (!sigtermHandler) {
      return;
    }

    expect(() => sigtermHandler("SIGTERM")).not.toThrow();
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));

    expect(getRuntimeMessagingLeaseCoordinatorMock).not.toHaveBeenCalled();
    expect(messagingLeaseShutdownSyncMock).not.toHaveBeenCalled();
    expect(getRuntimeFederationLeaseCoordinatorMock).not.toHaveBeenCalled();
    expect(federationLeaseShutdownSyncMock).not.toHaveBeenCalled();
    expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledTimes(1);
    expect(quitMock).toHaveBeenCalledTimes(1);
  });

  it("releases the messaging and federation leases synchronously on SIGTERM", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const sigtermHandler = processEventHandlers.get("SIGTERM");
    expect(sigtermHandler).toBeTypeOf("function");
    if (!sigtermHandler) {
      return;
    }

    sigtermHandler("SIGTERM");
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));

    expect(messagingLeaseShutdownSyncMock).toHaveBeenCalledTimes(1);
    expect(federationLeaseShutdownSyncMock).toHaveBeenCalledTimes(1);
    expect(disposeDesktopMessagingRuntimeMock).toHaveBeenCalledTimes(1);
    expect(quitMock).toHaveBeenCalledTimes(1);

    appEventHandlers.get("before-quit")?.();
    expect(messagingLeaseShutdownSyncMock).toHaveBeenCalledTimes(1);
    expect(federationLeaseShutdownSyncMock).toHaveBeenCalledTimes(1);
  });

  it("stops the federation runtime before releasing its lease on graceful shutdown", async () => {
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    const sigtermHandler = processEventHandlers.get("SIGTERM");
    expect(sigtermHandler).toBeTypeOf("function");
    if (!sigtermHandler) {
      return;
    }

    sigtermHandler("SIGTERM");
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));

    expect(federationShutdownExitingMock).toHaveBeenCalledTimes(1);
    expect(federationShutdownExitingMock.mock.invocationCallOrder[0]).toBeLessThan(
      disposeDesktopFederationRuntimeMock.mock.invocationCallOrder[0],
    );

    // A peer read that ends without the runtime must find itself stopped.
    expect(stopPeerOperatorRequestsMock.mock.invocationCallOrder[0]).toBeLessThan(
      disposeDesktopFederationRuntimeMock.mock.invocationCallOrder[0],
    );

    // A replacement instance must not be able to acquire the profile lease
    // while this process's listener is still bound (EADDRINUSE deadlock).
    expect(disposeDesktopFederationRuntimeMock).toHaveBeenCalledTimes(1);
    expect(federationLeaseShutdownSyncMock).toHaveBeenCalledTimes(1);
    expect(
      disposeDesktopFederationRuntimeMock.mock.invocationCallOrder[0],
    ).toBeLessThan(
      federationLeaseShutdownSyncMock.mock.invocationCallOrder[0]!,
    );
  });

  it.each(["failed", "timed-out"])("keeps SQLite open through final quit hooks after %s federation shutdown", async (outcome) => {
    vi.useFakeTimers();
    let databaseOpen = true;
    disposeAppStateMock.mockImplementation(() => { databaseOpen = false; });
    federationLeaseShutdownSyncMock.mockImplementation(() => {
      if (!databaseOpen) throw new TypeError("The database connection is not open");
    });
    disposeDesktopFederationRuntimeMock.mockImplementation(() => outcome === "failed"
      ? Promise.reject(new Error("stop failed"))
      : new Promise<void>(() => {}));
    startupProfilerInstance.start.mockResolvedValue();
    await import("../shell/index");
    await flushMicrotasks();
    processEventHandlers.get("SIGTERM")?.("SIGTERM");
    await vi.advanceTimersByTimeAsync(13_000);
    expect(quitMock).toHaveBeenCalledTimes(1);
    expect(databaseOpen).toBe(true);
    expect(() => appEventHandlers.get("will-quit")?.()).not.toThrow();
    // Socket close events can still arrive between will-quit and process exit.
    expect(databaseOpen).toBe(true);
    processEventHandlers.get("exit")?.();
    expect(federationLeaseShutdownSyncMock).toHaveBeenCalledTimes(1);
    expect(databaseOpen).toBe(false);
    expect(disposeAppStateMock).toHaveBeenCalledTimes(1);
  });

  it("quits within the shutdown deadline when remote clone publication stalls", async () => {
    vi.useFakeTimers();
    const publication = Promise.withResolvers<void>();
    startupProfilerInstance.start.mockResolvedValue();
    drainRemoteProjectClonesMock.mockReturnValue(publication.promise);
    await import("../shell/index");
    await flushMicrotasks();

    processEventHandlers.get("SIGTERM")?.("SIGTERM");
    try {
      await vi.advanceTimersByTimeAsync(13_000);
      expect(drainRemoteProjectClonesMock).toHaveBeenCalledTimes(1);
      expect(disposeDesktopFederationRuntimeMock).toHaveBeenCalledTimes(1);
      expect(quitMock).toHaveBeenCalledTimes(1);
    } finally {
      publication.resolve();
      await flushMicrotasks();
    }
  });

  it("releases the federation lease from will-quit when the federation shutdown phase rejects", async () => {
    startupProfilerInstance.start.mockResolvedValue();
    disposeDesktopFederationRuntimeMock.mockRejectedValue(new Error("boom"));

    await import("../shell/index");
    await flushMicrotasks();

    const sigtermHandler = processEventHandlers.get("SIGTERM");
    expect(sigtermHandler).toBeTypeOf("function");
    if (!sigtermHandler) {
      return;
    }

    sigtermHandler("SIGTERM");
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));

    // The barrier's federation phase failed before its post-stop release.
    expect(disposeDesktopFederationRuntimeMock).toHaveBeenCalledTimes(1);
    expect(federationLeaseShutdownSyncMock).not.toHaveBeenCalled();

    // The final sync hook must still release, or a replacement instance
    // stays blocked until the lease TTL expires.
    appEventHandlers.get("will-quit")?.();
    expect(federationLeaseShutdownSyncMock).toHaveBeenCalledTimes(1);
  });

  it("releases the federation lease from process exit when the federation shutdown phase hangs", async () => {
    vi.useFakeTimers();
    startupProfilerInstance.start.mockResolvedValue();
    disposeDesktopFederationRuntimeMock.mockReturnValue(
      new Promise(() => {}),
    );

    await import("../shell/index");
    await flushMicrotasks();

    const sigtermHandler = processEventHandlers.get("SIGTERM");
    expect(sigtermHandler).toBeTypeOf("function");
    if (!sigtermHandler) {
      return;
    }

    sigtermHandler("SIGTERM");
    await vi.waitFor(() =>
      expect(disposeDesktopFederationRuntimeMock).toHaveBeenCalledTimes(1),
    );

    // The federation phase runs out its timeout (and the barrier its
    // global deadline) without ever reaching the post-stop release.
    await vi.advanceTimersByTimeAsync(13_000);
    await flushMicrotasks();
    expect(federationLeaseShutdownSyncMock).not.toHaveBeenCalled();

    processEventHandlers.get("exit")?.();
    expect(federationLeaseShutdownSyncMock).toHaveBeenCalledTimes(1);
  });

  it("skips messaging runtime startup when messaging is disabled for the app instance", async () => {
    vi.stubEnv("PWRAGENT_DISABLE_MESSAGING", "1");
    startupProfilerInstance.start.mockResolvedValue();

    await import("../shell/index");
    await flushMicrotasks();

    expect(messagingRuntimeStartMock).not.toHaveBeenCalled();
    expect(messagingLeaseStartMock).toHaveBeenCalledTimes(1);
    expect(mainLogInfoMock).toHaveBeenCalledWith(
      "messaging runtime disabled for this app instance",
      expect.objectContaining({
        reason: "PWRAGENT_DISABLE_MESSAGING is enabled",
      }),
    );
    expect(createMainWindowMock).toHaveBeenCalledWith({
      onShown: expect.any(Function),
      startupCpuProfiler: startupProfilerInstance,
    });
  });

  it("deduplicates concurrent bootstrap graduation calls even while app-state mode is cleared during teardown and rebinds auto-updater config store", async () => {
    resolveProfileBootDecisionMock.mockReturnValue({ kind: "no-profile-configured" });
    startupProfilerInstance.start.mockResolvedValue();
    let currentMode: "bootstrap" | "active-profile" | null = null;
    getAppStateModeMock.mockImplementation(() => currentMode);
    initializeAppStateMock.mockImplementation((mode?: "bootstrap" | "active-profile") => {
      currentMode = mode ?? "active-profile";
      return { autoVacuum: null };
    });
    disposeAppStateMock.mockImplementation(() => {
      currentMode = null;
    });

    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    disposeDesktopFederationRuntimeMock.mockImplementationOnce(async () => {
      // Simulate the window where disposeAppState() cleared mode to null
      // before startOwnerServices("active-profile") runs.
      currentMode = null;
      await teardownGate;
    });

    await import("../shell/index");
    await flushMicrotasks();

    const activate = registerProfilesIpcHandlersMock.mock.calls[0]?.[0]?.activateGraduatedBootstrapProfile as
      | ((request: { profile: string }) => Promise<{ profile: string; status: string }>)
      | undefined;
    expect(activate).toBeTypeOf("function");

    const settingsLifetime = (index: number) =>
      (registerSettingsIpcHandlersMock.mock.calls[index][1] as { isOwnerRunning: () => boolean }).isOwnerRunning;
    const bootstrapRunning = settingsLifetime(0);
    expect(bootstrapRunning()).toBe(true);
    const settingsWrites = Promise.withResolvers<void>();
    disposeSettingsIpcHandlersMock.mockReturnValueOnce(settingsWrites.promise);
    const first = activate!({ profile: "default" });
    await Promise.resolve();
    expect(bootstrapRunning()).toBe(true);
    expect(disposeSettingsIpcHandlersMock).toHaveBeenCalledTimes(1);
    settingsWrites.resolve();
    await vi.waitFor(() => expect(currentMode).toBeNull());
    expect(bootstrapRunning()).toBe(false);
    expect(registerSettingsIpcHandlersMock).toHaveBeenCalledTimes(1);
    // Second concurrent call arrives while bootstrap teardown is still in flight
    // and isBootstrapProfile() returns false.
    const second = activate!({ profile: "default" });

    releaseTeardown();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual({ profile: "default", status: "activated" });
    expect(secondResult).toEqual({ profile: "default", status: "activated" });
    expect(bootstrapRunning()).toBe(false);
    expect(settingsLifetime(1)()).toBe(true);
    expect(rebindAutoUpdaterConfigStoreSubscriptionMock).toHaveBeenCalledTimes(1);
  });

  it("aborts in-process bootstrap graduation and serializes shutdown when quit begins mid-teardown", async () => {
    resolveProfileBootDecisionMock.mockReturnValue({ kind: "no-profile-configured" });
    startupProfilerInstance.start.mockResolvedValue();
    let currentMode: "bootstrap" | "active-profile" | null = null;
    getAppStateModeMock.mockImplementation(() => currentMode);
    initializeAppStateMock.mockImplementation((mode?: "bootstrap" | "active-profile") => {
      currentMode = mode ?? "active-profile";
      return { autoVacuum: null };
    });
    disposeAppStateMock.mockImplementation(() => {
      currentMode = null;
    });

    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    disposeDesktopFederationRuntimeMock.mockImplementationOnce(async () => {
      await teardownGate;
    });

    await import("../shell/index");
    await flushMicrotasks();

    const activate = registerProfilesIpcHandlersMock.mock.calls[0]?.[0]?.activateGraduatedBootstrapProfile as
      | ((request: { profile: string }) => Promise<{ profile: string; status: string }>)
      | undefined;
    expect(activate).toBeTypeOf("function");

    const graduation = activate!({ profile: "default" });
    await flushMicrotasks();

    // Application quit starts while bootstrap teardown is in flight.
    appEventHandlers.get("before-quit")?.({ preventDefault: vi.fn() });
    await flushMicrotasks();
    // Shutdown must not finish before the in-flight graduation settles.
    expect(quitMock).not.toHaveBeenCalled();

    releaseTeardown();
    await expect(graduation).rejects.toThrow(/shutting down/i);
    await vi.waitFor(() => expect(quitMock).toHaveBeenCalledTimes(1));

    // Active-profile state must never have been initialized after quit began.
    expect(initializeAppStateMock).toHaveBeenCalledTimes(1);
    expect(initializeAppStateMock).toHaveBeenCalledWith("bootstrap", undefined, {
      recordsRendererReady: true,
    });
    expect(rebindAutoUpdaterConfigStoreSubscriptionMock).not.toHaveBeenCalled();
  });
});

vi.mock("../settings/config-store/desktop-config-store-singleton", async () => {
  const settings = await import("../settings/desktop-settings-singleton");
  return {
    initializeDesktopConfigStore: () => settings.getDesktopConfigStore(),
    getDesktopConfigStore: () => settings.getDesktopConfigStore(),
    disposeDesktopConfigStore: () => settings.disposeDesktopConfigStore(),
  };
});

vi.mock("../runtime-lease-manager", () => {
  const manager = {
    markExited: vi.fn(), acquire: vi.fn(() => ({ acquired: true })), release: vi.fn(),
    snapshot: vi.fn(() => ({ instanceId: "fixture-runtime", leaseHeld: true })),
  };
  return {
    initializeRuntimeLeaseManager: () => { leaseManagerState.constructed = true; return manager; },
    disposeRuntimeLeaseManager: () => { leaseManagerState.constructed = false; },
    getRuntimeLeaseManager: () => {
      if (!leaseManagerState.constructed) throw new Error("Owner lease manager accessed before startOwnerServices().");
      return manager;
    },
    getExistingRuntimeLeaseManager: () => leaseManagerState.constructed ? manager : undefined,
  };
});

vi.mock("../app-server/desktop-app-server-service", () => {
  const service = {
    archiveThread: appServerArchiveThreadMock,
    factoryLaunchPublicationPorts: () => ({ resolveOrigin: vi.fn(), requestGithub: vi.fn(), attach: vi.fn() }),
    installFactoryLaunchRecovery: vi.fn(() => () => undefined),
    installFactoryLaunchOwner: vi.fn(),
    onPrStatusTransition: vi.fn(() => () => undefined),
    setOnboardingProjectSeedPromise: vi.fn(),
    setThreadPin: appServerSetThreadPinMock,
    markThreadSeen: appServerMarkThreadSeenMock,
    setThreadParent: vi.fn(),
    setThreadDependencyWaitRegisteredHook: vi.fn(),
    preparePrPollingShutdown: preparePrPollingShutdownMock,
    stopPeerOperatorRequests: stopPeerOperatorRequestsMock,
    close: vi.fn(async () => {}),
  };
  return {
    appServerService: service,
    disposeDesktopAppServerService: vi.fn(),
    getDesktopAppServerService: () => service,
    initializeDesktopAppServerService: () => service,
    startAppServerOwnerNavigation: startAppServerOwnerNavigationMock,
  };
});

vi.mock("../automations/desktop-automation-service", () => ({
  initializeDesktopAutomationService: () => ({ start: startDesktopAutomationServiceMock, onSchedulingStatusChanged: () => () => undefined }),
  prepareDesktopAutomationShutdown: vi.fn(),
  disposeDesktopAutomationService: vi.fn(),
}));
