import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPathWithin } from "../../../shared/path-within";
import type { OwnerHostServices } from "../../owner-host";
import { PWRAGENT_HOME_ENV, resolvePwragentRoot } from "../../profile";

function resolveCanonicalPath(target: string): string {
  const absolute = path.resolve(target);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return absolute;
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function assertDisposablePwragentRoot(): void {
  const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const operatorRoot = fold(resolveCanonicalPath(path.join(os.homedir(), ".pwragent")));
  const resolvedRoot = fold(resolveCanonicalPath(resolvePwragentRoot()));
  if (resolvedRoot === operatorRoot || isPathWithin(operatorRoot, resolvedRoot)) {
    throw new Error(
      `Refusing to install test owner host against operator PwrAgent root (${resolvedRoot}). `
      + `Run tests via \`pnpm test\` (vitest.workspace.mts) or set ${PWRAGENT_HOME_ENV} to a disposable temp directory.`,
    );
  }
}

/** Standalone owner tests explicitly supply the host their old Electron mocks represented. */
export async function installTestOwnerHost(): Promise<void> {
  assertDisposablePwragentRoot();
  const { installOwnerHostServices } = await import("../../owner-host");
  const electron = await import("electron");
  const windowChannels = await import("../window-channels");
  const { requestShowThread } = await import("../window-show-thread");
  const exported = <K extends keyof typeof electron>(key: K): (typeof electron)[K] | undefined =>
    Object.hasOwn(electron, key) ? electron[key] : undefined;
  const app = exported("app");
  const links = exported("shell");
  const secretStorage = exported("safeStorage");
  const image = exported("nativeImage");
  const windows = exported("BrowserWindow");
  const dialogs = exported("dialog");
  const unavailable = (): never => { throw new Error("The test must supply this owner host capability."); };
  const host: OwnerHostServices = {
    application: {
      getVersion: () => app?.getVersion?.() ?? "0.0.0",
      get isPackaged() { return app?.isPackaged ?? false; },
      getPath: (name) => app?.getPath(name) ?? unavailable(),
      relaunch: () => app?.relaunch(),
      quit: () => app?.quit(),
    },
    secrets: {
      isEncryptionAvailable: () => secretStorage?.isEncryptionAvailable?.() ?? false,
      getSelectedStorageBackend: () => secretStorage?.getSelectedStorageBackend?.() ?? "unavailable",
      encryptString: (value) => secretStorage?.encryptString(value) ?? unavailable(),
      decryptString: (value) => secretStorage?.decryptString(value) ?? unavailable(),
    },
    links: {
      openExternal: async (url) => { await links?.openExternal(url); },
      openPath: async (path) => await links?.openPath(path) ?? unavailable(),
      trashItem: async (path) => { await links?.trashItem(path); },
      showItemInFolder: (path) => links?.showItemInFolder(path),
    },
    images: { createFromBuffer: async (buffer) => image?.createFromBuffer(buffer) ?? unavailable() },
    renderer: { subscribers: (channel) => windowChannels.subscribersForChannel(channel), agentEvent: () => {}, environmentSetupProgress: () => {}, inboundPreview: () => {}, managedRuntimeProgress: () => {} },
    appearance: { broadcast: () => {}, syncDock: () => {} },
    threads: { showThread: requestShowThread, openMaintenance: unavailable, openThread: unavailable },
    notifications: {
      notifyAttention: () => {},
      notifyTerminal: () => {},
      notifyApproval: () => {},
      clearAttentionKey: () => {},
    },
    ui: {
      isWindowVisible: () => windows?.getAllWindows?.().some((window) => !window.isDestroyed() && window.isVisible() && !window.isMinimized()) ?? false,
      pickFiles: async (options, parent) => {
        const window = parent as Electron.BrowserWindow | undefined ?? windows?.getFocusedWindow?.();
        if (!dialogs) return unavailable();
        return window ? await dialogs.showOpenDialog(window, options) : await dialogs.showOpenDialog(options);
      },
      explainLocalNetwork: async () => {},
    },
    starMap: { sendCommand: async () => undefined, readView: () => undefined, readFocus: () => undefined },
    factory: { sendCommand: async () => undefined, readFocus: () => undefined },
    updates: { check: unavailable, read: unavailable, install: unavailable, requestQuit: unavailable },
    workers: { forkClaudeSessionReader: unavailable },
    storageMaintenance: { createView: unavailable, forkWorker: unavailable },
    replayClients: () => undefined,
  };
  installOwnerHostServices(host);
}
