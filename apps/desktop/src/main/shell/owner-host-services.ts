import { forkOwnerWorker } from "../node-worker-process";
import { createFileKeyEncryption } from "../headless/file-key-encryption";
import { resolveActiveProfilePath } from "../profile";
import { isE2eFileKeySecretStorageEnabled } from "../settings/desktop-secret-store";
import { tagSecretEncryption } from "../settings/secret-encryption-envelope";
import { broadcastInboundPreview } from "./ipc/messaging-status";
import { broadcastManagedRuntimeProgress } from "./managed-runtime-progress-broadcast";
import { broadcastAgentEvent, broadcastCodexEnvironmentSetupProgress } from "./ipc/agent-ipc";
import { createOpenThreadInUi } from "./native-voice/open-thread-in-ui";
import { getIdentityOwner } from "../federation/owner-access";
import { createStorageMaintenanceView } from "./storage-maintenance-window";
import { app, BrowserWindow, dialog, nativeImage, powerMonitor, safeStorage, shell } from "electron";
import { resolveAppBuildMetadata } from "./app-build-metadata";
import { openExternal, openPath } from "./open-external";
import type { OwnerHostServices } from "../owner-host";
import { broadcastAppearanceChange } from "./appearance-broadcast";
import { syncThemedDockIcon } from "./themed-dock-icon";
import { onLocalAgentMembershipChange, subscribersForChannel } from "./window-channels";
import { requestShowThread } from "./window-show-thread";
import { requestOpenThreadMaintenance } from "./window-open-thread-maintenance";
import { getDesktopNotificationService } from "./notifications/desktop-notification-service";
import { cancelAppUpdateDownload, checkForAppUpdatesNow, downloadAppUpdate, installDownloadedAppUpdate, readAppUpdateStateToken, readAppUpdateStatus, readMessagingInstallTarget, reserveAppUpdateQuit, subscribeAppUpdateNotices } from "./auto-updater";
import { getCurrentQuitBlockers, requestQuit } from "./quit-manager";
import { relaunchDesktop } from "./desktop-relaunch";
import { sendStarMapCommand } from "./star-map/star-map-command-bus";
import { readStarMapView } from "./star-map/star-map-view-registry";
import { sendFactoryUiCommand } from "./factory-command-bus";
import { readOperatorFocus } from "./native-voice/operator-focus-registry";
import { createReplayClientsFromEnv } from "./testing/replay-runtime";
import { resolveDefaultCodexHome } from "@pwrdrvr/codex-discovery";
import { ComputerUseRuntime } from "../codex-app-server/computer-use-runtime";
import { integratedTerminalOutputSource } from "./ipc/integrated-terminal";
import { getMainLogger } from "../log";

/** Electron implements the owner contracts; owner modules never import this file. */
export function createDesktopOwnerHostServices(): OwnerHostServices {
  return {
    disableAutomaticCheckoutHibernation: !app.isPackaged,
    createComputerUseRuntime: (env) => new ComputerUseRuntime({
      codexHome: () => env().CODEX_HOME || resolveDefaultCodexHome(),
      executorId: () => env().BROWSER_USE_ACCESS_EXECUTOR_ID,
      warn: (message) => getMainLogger("pwragent:computer-use").warn(message),
    }),
    localTerminalOutputSource: (ownerInstanceId) =>
      typeof integratedTerminalOutputSource === "function"
        ? integratedTerminalOutputSource(ownerInstanceId)
        : undefined,
    async confirmFederationPairing(code, words) {
      const result = await dialog.showMessageBox({
        type: "question", buttons: ["Cancel", "Pair"], defaultId: 0, cancelId: 0,
        message: "Do both devices show the same pairing code and words?",
        detail: [code, words.join(" ")].join("\n"),
      });
      return result.response === 1;
    },
    isOnBattery: () => powerMonitor.isOnBatteryPower(),
    application: {
      getVersion: () => app.getVersion(),
      get isPackaged() { return app.isPackaged; },
      getBuildMetadata: () => resolveAppBuildMetadata(),
      getPath: (name) => app.getPath(name),
      relaunch: relaunchDesktop,
      quit: () => app.quit(),
    },
    secrets: isE2eFileKeySecretStorageEnabled(process.env, app.isPackaged)
      ? createFileKeyEncryption(resolveActiveProfilePath("state"))
      : tagSecretEncryption(safeStorage, "desktop-safe-storage"),
    links: {
      openExternal: (url) => openExternal(url),
      openPath,
      showItemInFolder: (path) => shell.showItemInFolder(path),
      trashItem: (path) => shell.trashItem(path),
    },
    images: {
      createFromBuffer: async (buffer) => nativeImage.createFromBuffer(buffer),
      ...(process.platform === "win32"
        ? {
            readWindowsFileIcon: async (filePath: string) =>
              await app.getFileIcon(filePath, { size: "normal" }).catch(() => undefined),
          }
        : {}),
    },
    renderer: {
      subscribers: subscribersForChannel,
      onLocalAgentMembershipChange,
      agentEvent: (...args) => broadcastAgentEvent(...args),
      environmentSetupProgress: (event) => broadcastCodexEnvironmentSetupProgress(event),
      inboundPreview: (message) => broadcastInboundPreview(message),
      managedRuntimeProgress: (event) => broadcastManagedRuntimeProgress(event),
    },
    appearance: { broadcast: broadcastAppearanceChange, syncDock: syncThemedDockIcon },
    threads: { showThread: requestShowThread, openMaintenance: requestOpenThreadMaintenance, openThread: createOpenThreadInUi({ localInstanceId: async () => (await getIdentityOwner().health()).instanceId }) },
    notifications: {
      notifyAttention: (params) => getDesktopNotificationService().notifyAttention(params),
      notifyTerminal: (params) => getDesktopNotificationService().notifyTerminal(params),
      notifyApproval: (params) => getDesktopNotificationService().notifyApproval(params),
      clearAttentionKey: (key) => getDesktopNotificationService().clearAttentionKey(key),
    },
    ui: {
      isWindowVisible: () => BrowserWindow.getAllWindows().some((window) =>
        !window.isDestroyed() && window.isVisible() && !window.isMinimized()),
      pickFiles: async (options, parent) => {
        const window = (parent as BrowserWindow | undefined) ?? BrowserWindow.getFocusedWindow();
        return window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      },
  explainLocalNetwork: async (hostname) => {
    const { response } = await dialog.showMessageBox({
      type: "info",
      title: "Federation local network access",
      message: "Federation may need local network access",
      detail: `Your configured gateway (${hostname}) resolves to an internal network address. `
        + "When PwrAgent connects, macOS may ask to allow local network access. Choose Allow so Federation can reach your gateway.\n\n"
        + "If access was denied previously, macOS will not ask again. Enable PwrAgent in System Settings → Privacy & Security → Local Network. "
        + "Private addresses reached through a router or VPN may not need this permission.",
      buttons: ["Continue", "Open System Settings"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response === 1) {
      await openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork");
    }
  },
    },
    starMap: { sendCommand: sendStarMapCommand, readView: readStarMapView, readFocus: readOperatorFocus },
    factory: { sendCommand: sendFactoryUiCommand, readFocus: readOperatorFocus },
    updates: { reserveQuit: () => reserveAppUpdateQuit(), stateToken: () => readAppUpdateStateToken(), check: (source) => checkForAppUpdatesNow(source),
      download: (options) => downloadAppUpdate(options), cancelDownload: (version) => cancelAppUpdateDownload(version),
      read: () => readAppUpdateStatus(), subscribeToNotices: (listener) => subscribeAppUpdateNotices(listener),
      messagingInstallTarget: readMessagingInstallTarget,
      messagingInstallBlockerCount: () => getCurrentQuitBlockers({ includeIdleTerminals: true }).count,
      install: (options) => installDownloadedAppUpdate(options), requestQuit: (options) => requestQuit(options) },
    workers: {
      forkClaudeSessionReader: async (path, env) => forkOwnerWorker(path, env),
    },
    storageMaintenance: {
      createView: createStorageMaintenanceView,
      forkWorker: (path) => forkOwnerWorker(path),
    },
    replayClients: createReplayClientsFromEnv,
  };
}
