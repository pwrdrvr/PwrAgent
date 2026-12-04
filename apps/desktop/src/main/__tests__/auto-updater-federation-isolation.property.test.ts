import { EventEmitter } from "node:events";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, WebContents } from "electron";
import {
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  APP_UPDATE_STATUS_EVENT_CHANNEL,
} from "../../shared/ipc";
import {
  FACTORY_WINDOW_EVENT_CHANNELS,
  mainWindowEventChannels,
} from "../shell/main-window-channels";
import { registerFederationWindowWebContents } from "../shell/federation-window-registry";
import {
  _resetWindowChannelsForTests,
  registerWindowChannels,
  WINDOW_KIND_APP_LOGS,
  WINDOW_KIND_FACTORY,
  WINDOW_KIND_MAIN,
  WINDOW_KIND_STAR_MAP,
} from "../shell/window-channels";

type UpdateEventHandler = (info?: {
  version?: string;
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
}) => void;

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
const updateEventHandlers = new Map<string, UpdateEventHandler>();
const checkForUpdatesMock = vi.fn();
const fetchMock = vi.fn();
const allWindowsRef: { current: MockWindow[] } = { current: [] };

const autoUpdaterMock = {
  allowDowngrade: false,
  allowPrerelease: false,
  autoDownload: false,
  autoInstallOnAppQuit: false,
  checkForUpdates: checkForUpdatesMock,
  currentVersion: { version: "1.6.2" },
  logger: undefined as Console | undefined,
  on: vi.fn((event: string, handler: UpdateEventHandler) => {
    updateEventHandlers.set(event, handler);
  }),
  once: vi.fn(),
  quitAndInstall: vi.fn(),
  removeListener: vi.fn(),
  setFeedURL: vi.fn(),
};

vi.mock("electron", () => ({
  app: {
    getVersion: () => "1.6.2",
    isPackaged: true,
    quit: vi.fn(),
    relaunch: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => allWindowsRef.current),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
}));

vi.mock("electron-updater", () => ({
  default: {
    autoUpdater: autoUpdaterMock,
    DebUpdater: class {},
    RpmUpdater: class {},
    PacmanUpdater: class {},
    AppImageUpdater: class {},
  },
}));

vi.mock("../shell/linux-package-updater", () => ({
  createLinuxPackageUpdater: (updater: unknown) => updater,
  authorizeLinuxPackageUpdate: () => true,
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopConfigStore: () => ({
    read: () => ({
      settings: {
        updateChannel: "latest",
        updateTrain: "stable",
      },
      sources: {
        updateChannel: "user",
        updateTrain: "user",
      },
    }),
    subscribe: () => () => {},
  }),
}));

vi.mock("../github-release-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../github-release-cache")>();
  return {
    ...actual,
    reserveAppReleaseCheck: () => {},
    fetchGitHubReleaseMetadata: (...args: Parameters<typeof actual.fetchGitHubReleaseMetadata>) =>
      fetchMock(args[0], args[1]),
  };
});

vi.mock("../log", () => ({
  getMainLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock("../shell/update-install-state", () => ({
  markUpdateInstallInProgress: vi.fn(),
  markUpdateInstallUpdaterQuitReady: vi.fn(),
  prepareForUpdateInstall: vi.fn(),
}));

type WindowRole = "local-main" | "federation-viewer" | "auxiliary";

interface MockWindow extends EventEmitter {
  role: WindowRole;
  destroyed: boolean;
  closed: boolean;
  send: ReturnType<typeof vi.fn>;
  unregisterFederation?: () => void;
  isDestroyed: () => boolean;
  webContents: {
    id: number;
    isDestroyed: () => boolean;
    send: ReturnType<typeof vi.fn>;
  };
}

type Op =
  | { kind: "open"; role: WindowRole }
  | { kind: "close"; index: number }
  | { kind: "destroyWithoutClose"; index: number }
  | { kind: "progress"; percent: number }
  | { kind: "menuCheck" }
  | { kind: "ipcReadStatus"; index: number }
  | { kind: "ipcReadReleases"; index: number }
  | { kind: "ipcCheck"; index: number }
  | { kind: "ipcInstall"; index: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant("open" as const),
    role: fc.constantFrom<WindowRole>("local-main", "federation-viewer", "auxiliary"),
  }),
  fc.record({ kind: fc.constant("close" as const), index: fc.nat(12) }),
  fc.record({ kind: fc.constant("destroyWithoutClose" as const), index: fc.nat(12) }),
  fc.record({ kind: fc.constant("progress" as const), percent: fc.integer({ min: 1, max: 99 }) }),
  fc.constant({ kind: "menuCheck" as const }),
  fc.record({ kind: fc.constant("ipcReadStatus" as const), index: fc.nat(12) }),
  fc.record({ kind: fc.constant("ipcReadReleases" as const), index: fc.nat(12) }),
  fc.record({ kind: fc.constant("ipcCheck" as const), index: fc.nat(12) }),
  fc.record({ kind: fc.constant("ipcInstall" as const), index: fc.nat(12) }),
);

async function replayOperations(ops: readonly Op[]): Promise<{
  totalStatusSends: number;
  totalCheckResultSends: number;
  wastedNonLocalMainSends: number;
}> {
  const updater = await import("../shell/auto-updater");
  const requestQuit = vi.fn(async () => true);

  allWindowsRef.current = [];
  _resetWindowChannelsForTests();
  ipcHandlers.clear();
  checkForUpdatesMock.mockReset();
  checkForUpdatesMock.mockResolvedValue({
    isUpdateAvailable: false,
    updateInfo: { version: "1.6.2" },
  });
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => [],
  });

  updater.registerAppUpdateIpcHandlers({ requestQuit });
  updater.initAutoUpdater();
  await updater.checkForAppUpdatesNow("startup");

  let nextId = 1000;
  let totalStatusSends = 0;
  let totalCheckResultSends = 0;
  let wastedNonLocalMainSends = 0;
  const openWindows: MockWindow[] = [];

  const openWindow = (role: WindowRole): MockWindow => {
    const id = nextId++;
    const send = vi.fn();
    const win = Object.assign(new EventEmitter(), {
      role,
      destroyed: false,
      closed: false,
      send,
      isDestroyed() {
        return this.destroyed || this.closed;
      },
      webContents: {
        id,
        isDestroyed() {
          return win.destroyed || win.closed;
        },
        send,
      },
    }) as MockWindow;

    if (role === "local-main") {
      registerWindowChannels(
        win as unknown as BrowserWindow,
        WINDOW_KIND_MAIN,
        mainWindowEventChannels(),
      );
    } else if (role === "federation-viewer") {
      const target = { scope: "remote" as const, instanceId: `pwr_peer_${id}` };
      const unregister = registerFederationWindowWebContents(id, target);
      win.unregisterFederation = unregister;
      win.once("closed", unregister);
      registerWindowChannels(
        win as unknown as BrowserWindow,
        WINDOW_KIND_MAIN,
        mainWindowEventChannels(target),
        target,
      );
    } else {
      const kind = id % 3 === 0
        ? WINDOW_KIND_FACTORY
        : id % 3 === 1
          ? WINDOW_KIND_STAR_MAP
          : WINDOW_KIND_APP_LOGS;
      const channels = kind === WINDOW_KIND_FACTORY ? FACTORY_WINDOW_EVENT_CHANNELS : [];
      registerWindowChannels(win as unknown as BrowserWindow, kind, channels);
    }

    openWindows.push(win);
    allWindowsRef.current = openWindows.filter((entry) => !entry.closed);
    return win;
  };

  const resetSendCounts = (): void => {
    for (const win of openWindows) {
      win.send.mockClear();
    }
  };

  const assertBroadcastDelivery = (expectedChannel: string): void => {
    let localMainDeliveries = 0;
    let liveLocalMains = 0;
    for (const win of openWindows) {
      const matchingCalls = win.send.mock.calls.filter(([channel]) => channel === expectedChannel);
      const count = matchingCalls.length;
      if (expectedChannel === APP_UPDATE_STATUS_EVENT_CHANNEL) {
        totalStatusSends += count;
      } else if (expectedChannel === APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL) {
        totalCheckResultSends += count;
      }
      if (win.role === "local-main" && !win.destroyed && !win.closed) {
        liveLocalMains += 1;
        expect(count).toBeGreaterThanOrEqual(1);
        localMainDeliveries += count;
      } else {
        wastedNonLocalMainSends += count;
        expect(count).toBe(0);
      }
    }
    if (liveLocalMains === 0) {
      expect(localMainDeliveries).toBe(0);
    }
  };

  try {
    // Seed at least one window of each kind so the very first operation can
    // already target local, remote, or auxiliary windows.
    openWindow("local-main");
    openWindow("federation-viewer");
    openWindow("auxiliary");

    for (const op of ops) {
      if (op.kind === "open") {
        openWindow(op.role);
        continue;
      }
      if (op.kind === "close") {
        const live = openWindows.filter((win) => !win.closed);
        if (live.length === 0) continue;
        const target = live[op.index % live.length]!;
        target.closed = true;
        target.destroyed = true;
        target.emit("closed");
        allWindowsRef.current = openWindows.filter((entry) => !entry.closed);
        continue;
      }
      if (op.kind === "destroyWithoutClose") {
        const live = openWindows.filter((win) => !win.closed && !win.destroyed);
        if (live.length === 0) continue;
        const target = live[op.index % live.length]!;
        target.destroyed = true;
        continue;
      }
      if (op.kind === "progress") {
        resetSendCounts();
        updateEventHandlers.get("download-progress")?.({
          version: "1.6.3",
          percent: op.percent,
          transferred: op.percent * 1000,
          total: 100_000,
        });
        assertBroadcastDelivery(APP_UPDATE_STATUS_EVENT_CHANNEL);
        continue;
      }
      if (op.kind === "menuCheck") {
        resetSendCounts();
        await updater.checkForAppUpdatesNow("menu");
        assertBroadcastDelivery(APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL);
        continue;
      }

      const live = openWindows.filter((win) => !win.closed);
      if (live.length === 0) continue;
      const caller = live[op.index % live.length]!;
      const event = { sender: caller.webContents as unknown as WebContents };

      if (op.kind === "ipcReadStatus" && caller.role === "federation-viewer") {
        const result = await ipcHandlers.get("app:read-update-status")?.(event);
        expect(result).toEqual({ status: "idle" });
      } else if (op.kind === "ipcReadReleases" && caller.role === "federation-viewer") {
        fetchMock.mockClear();
        checkForUpdatesMock.mockClear();
        const result = await ipcHandlers.get("app:read-update-releases")?.(event);
        expect(result).toEqual(
          expect.objectContaining({
            stable: {
              latest: expect.objectContaining({ unavailableReason: expect.any(String) }),
              prerelease: expect.objectContaining({ unavailableReason: expect.any(String) }),
            },
            beta: {
              latest: expect.objectContaining({ unavailableReason: expect.any(String) }),
              prerelease: expect.objectContaining({ unavailableReason: expect.any(String) }),
            },
          }),
        );
        expect(fetchMock).not.toHaveBeenCalled();
        expect(checkForUpdatesMock).not.toHaveBeenCalled();
      } else if (op.kind === "ipcCheck" && caller.role === "federation-viewer") {
        checkForUpdatesMock.mockClear();
        const result = await ipcHandlers.get("app:check-for-updates")?.(event);
        expect(result).toEqual(expect.objectContaining({ status: "skipped" }));
        expect(checkForUpdatesMock).not.toHaveBeenCalled();
      } else if (op.kind === "ipcInstall" && caller.role === "federation-viewer") {
        requestQuit.mockClear();
        autoUpdaterMock.quitAndInstall.mockClear();
        const result = await ipcHandlers.get("app:install-update")?.(event);
        expect(result).toEqual({
          status: "error",
          message: "A remote window cannot update this instance.",
        });
        expect(requestQuit).not.toHaveBeenCalled();
        expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
      }
    }
    return {
      totalStatusSends,
      totalCheckResultSends,
      wastedNonLocalMainSends,
    };
  } finally {
    for (const win of openWindows) {
      if (!win.closed) {
        win.closed = true;
        win.emit("closed");
      }
    }
    allWindowsRef.current = [];
    _resetWindowChannelsForTests();
    updater.disposeAppUpdateIpcHandlers();
  }
}

describe("auto-updater federation isolation & broadcast scaling model", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalE2e = process.env.PWRAGENT_E2E;
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "darwin",
    });
    process.env.NODE_ENV = "production";
    delete process.env.PWRAGENT_E2E;
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: originalPlatform,
    });
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalE2e === undefined) {
      delete process.env.PWRAGENT_E2E;
    } else {
      process.env.PWRAGENT_E2E = originalE2e;
    }
    allWindowsRef.current = [];
    _resetWindowChannelsForTests();
  });

  // Pinned counterexample: auxiliary windows (Factory, Star Map, Logs) do not
  // subscribe to app-update events, so download progress must not fan out to them.
  it("delivers update progress only to local main windows regardless of auxiliary or remote window count", async () => {
    const counts = await replayOperations([
      { kind: "open", role: "auxiliary" },
      { kind: "open", role: "auxiliary" },
      { kind: "open", role: "auxiliary" },
      { kind: "open", role: "federation-viewer" },
      { kind: "progress", percent: 25 },
      { kind: "progress", percent: 50 },
      { kind: "menuCheck" },
    ]);
    expect(counts.wastedNonLocalMainSends).toBe(0);
    expect(counts.totalStatusSends).toBe(2);
    expect(counts.totalCheckResultSends).toBeGreaterThanOrEqual(2);
  });

  // Deterministic scaling assertion: holding L=1 local main window constant and
  // scaling auxiliary windows A=4 -> 8 -> 16 and remote viewers R=2 -> 4 -> 8
  // across E=20 progress ticks must keep total IPC sends strictly O(E * L) = 20.
  it("keeps broadcast IPC count O(events * localMainWindows) as auxiliary and remote windows scale", async () => {
    const series = [
      { auxiliary: 4, remote: 2, ticks: 20 },
      { auxiliary: 8, remote: 4, ticks: 20 },
      { auxiliary: 16, remote: 8, ticks: 20 },
    ];
    for (const { auxiliary, remote, ticks } of series) {
      const ops: Op[] = [
        ...Array.from({ length: auxiliary - 1 }, () => ({ kind: "open" as const, role: "auxiliary" as const })),
        ...Array.from({ length: remote - 1 }, () => ({ kind: "open" as const, role: "federation-viewer" as const })),
        ...Array.from({ length: ticks }, (_, index) => ({
          kind: "progress" as const,
          percent: (index % 99) + 1,
        })),
      ];
      const counts = await replayOperations(ops);
      expect(counts.wastedNonLocalMainSends).toBe(0);
      expect(counts.totalStatusSends).toBe(ticks);
    }
  });

  // Pinned counterexample: once the last local main window closes while remote
  // viewer and auxiliary windows remain open, broadcasts must send 0 IPCs
  // instead of falling back to BrowserWindow.getAllWindows().
  it("sends zero update IPCs when the last local main window closes while auxiliary and remote windows stay open", async () => {
    const counts = await replayOperations([
      { kind: "close", index: 0 },
      { kind: "progress", percent: 60 },
      { kind: "menuCheck" },
    ]);
    expect(counts.wastedNonLocalMainSends).toBe(0);
    expect(counts.totalStatusSends).toBe(0);
    expect(counts.totalCheckResultSends).toBe(0);
  });

  it("holds isolation and subscriber-scoped delivery across generated window/event lifecycles", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 1, maxLength: 24, size: "max" }),
        async (ops) => {
          await replayOperations(ops);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 10) },
    );
  });
});
