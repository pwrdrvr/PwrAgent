import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexUserUpdateState } from "../../shared/codex-user-update";
import {
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  CODEX_USER_UPDATE_READ_CHANNEL,
  CODEX_USER_UPDATE_START_CHANNEL,
} from "../../shared/ipc";

type IpcHandler = (event: { sender?: { id: number } }, ...args: unknown[]) => Promise<unknown>;

const mock = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  listener: undefined as ((state: CodexUserUpdateState) => void) | undefined,
  readState: vi.fn<() => Promise<CodexUserUpdateState>>(),
  startUpdate: vi.fn<(offerId: string) => Promise<CodexUserUpdateState>>(),
  dispose: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: true },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      mock.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      mock.handlers.delete(channel);
    },
  },
}));

vi.mock("../codex-user-update", () => ({
  CodexUserUpdateService: class {
    subscribe(listener: (state: CodexUserUpdateState) => void) {
      mock.listener = listener;
      return () => {
        if (mock.listener === listener) mock.listener = undefined;
      };
    }

    readState = mock.readState;
    startUpdate = mock.startUpdate;
    dispose = mock.dispose;
  },
  fetchLatestCodexVersion: vi.fn(),
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    invalidateProviderRuntimeSelections: vi.fn(async () => undefined),
  }),
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readCodexUpdateTarget: vi.fn(async () => undefined),
    resolveCodexSpawnEnvAsync: vi.fn(async () => ({})),
  }),
}));

vi.mock("../shell/window", async () => await vi.importActual("../shell/federation-window-registry"));

import { registerFederationWindowWebContents } from "../shell/federation-window-registry";
import { disposeCodexUserUpdateIpc, registerCodexUserUpdateIpc } from "../shell/ipc/codex-user-update";
import {
  WINDOW_KIND_MAIN,
  _resetWindowChannelsForTests,
  registerWindowChannels,
} from "../shell/window-channels";

const OFFER: CodexUserUpdateState = {
  offerId: "homebrew-offer",
  offer: {
    installedVersion: "0.172.0",
    latestVersion: "0.173.0",
    installer: "homebrew",
    upgradeCommand: "brew upgrade --cask codex",
    canRunUpdate: true,
  },
};

const cleanupRegistry: Array<() => void> = [];

function registerWindow(id: number, viewer: boolean) {
  const send = vi.fn();
  const webContents = Object.assign(new EventEmitter(), {
    id,
    isDestroyed: () => false,
    send,
  }) as unknown as WebContents;
  const win = Object.assign(new EventEmitter(), {
    webContents,
  }) as unknown as BrowserWindow;
  if (viewer) {
    cleanupRegistry.push(
      registerFederationWindowWebContents(id, { scope: "remote", instanceId: "pwr_m4_mini" }),
    );
  }
  registerWindowChannels(
    win,
    WINDOW_KIND_MAIN,
    [CODEX_USER_UPDATE_EVENT_CHANNEL],
    viewer ? { scope: "remote", instanceId: "pwr_m4_mini" } : undefined,
  );
  return { id, send };
}

afterEach(() => {
  disposeCodexUserUpdateIpc();
  while (cleanupRegistry.length > 0) {
    cleanupRegistry.pop()?.();
  }
  _resetWindowChannelsForTests();
  mock.handlers.clear();
  mock.listener = undefined;
  vi.clearAllMocks();
});

describe("registerCodexUserUpdateIpc federation isolation", () => {
  it("isolates Codex user-update broadcasts, reads, and starts from federation viewer windows", async () => {
    mock.readState.mockResolvedValue(OFFER);
    mock.startUpdate.mockResolvedValue({
      ...OFFER,
      run: {
        id: 1,
        installer: "homebrew",
        phase: "updating",
        fromVersion: "0.172.0",
        targetVersion: "0.173.0",
        startedAt: 1,
        updatedAt: 1,
      },
    });
    registerCodexUserUpdateIpc({ refreshTargetVersion: vi.fn(async () => undefined) });

    // Manually subscribe both a local window and a federation viewer to the
    // event channel so the defense-in-depth filter in broadcast() is exercised.
    const localWindow = registerWindow(301, false);
    const viewerWindow = registerWindow(302, true);

    mock.listener?.(OFFER);
    expect(localWindow.send).toHaveBeenCalledExactlyOnceWith(
      CODEX_USER_UPDATE_EVENT_CHANNEL,
      OFFER,
    );
    expect(viewerWindow.send).not.toHaveBeenCalled();

    const readHandler = mock.handlers.get(CODEX_USER_UPDATE_READ_CHANNEL)!;
    await expect(readHandler({ sender: { id: viewerWindow.id } })).resolves.toEqual({});
    expect(mock.readState).not.toHaveBeenCalled();
    await expect(readHandler({ sender: { id: localWindow.id } })).resolves.toEqual(OFFER);
    expect(mock.readState).toHaveBeenCalledTimes(1);

    const startHandler = mock.handlers.get(CODEX_USER_UPDATE_START_CHANNEL)!;
    await expect(
      startHandler({ sender: { id: viewerWindow.id } }, OFFER.offerId),
    ).rejects.toThrow("A remote window cannot update this machine's Codex.");
    expect(mock.startUpdate).not.toHaveBeenCalled();
    await expect(
      startHandler({ sender: { id: localWindow.id } }, OFFER.offerId),
    ).resolves.toMatchObject({ run: { phase: "updating" } });
    expect(mock.startUpdate).toHaveBeenCalledExactlyOnceWith(OFFER.offerId);
  });
});
