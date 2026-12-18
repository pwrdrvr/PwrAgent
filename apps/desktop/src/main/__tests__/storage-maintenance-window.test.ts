import fc from "fast-check";
import type { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { StorageMaintenanceStorage } from "@pwragent/owner-core/storage-maintenance-storage";
import { WINDOW_CONTROL_CHANNEL } from "../../shared/ipc";
import type { StorageMaintenanceCommand, StorageMaintenanceStatus } from "../../shared/storage-maintenance";
import { STORAGE_MAINTENANCE_CHANNEL } from "../../shared/storage-maintenance";
import { app, utilityProcess } from "electron";
import { getOwnerHostServices } from "../owner-host";
import { createStorageMaintenanceView } from "../shell/storage-maintenance-window";
import { applyWindowControl, type ControllableWindow } from "../shell/window-controls-bridge";
import { createTemporaryTestDirectory } from "../shell/testing/test-harness";
import * as storagePolicy from "@pwragent/owner-core/storage-maintenance-storage";

type FakeWindow = EventEmitter & ControllableWindow & {
  webContents: { send: (...args: unknown[]) => void };
  close: () => void;
  setAlwaysOnTop: (value: boolean) => void;
};
type FakeWorker = EventEmitter & { kill: () => void; postMessage: (request: unknown) => void };
const fixture = vi.hoisted(() => ({
  windows: [] as FakeWindow[], workers: [] as FakeWorker[],
  handlers: new Map<string, (event: { sender: unknown }, command: StorageMaintenanceCommand) => Promise<StorageMaintenanceStatus>>(),
  otherInstance: false,
  hasAntigravityRollouts: false,
  profilePath: undefined as string | undefined,
  record: { historyEnabled: true } as Record<string, unknown>,
  load: (): Promise<void> => Promise.resolve(),
  warn: vi.fn(),
}));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class Window extends EventEmitter {
    webContents = { send: vi.fn() };
    destroyed = false;
    setAlwaysOnTop = vi.fn();
    show = vi.fn();
    isMaximizable = () => true;
    isMaximized = () => false;
    maximize = vi.fn();
    unmaximize = vi.fn();
    minimize = vi.fn();
    close = vi.fn(() => { this.destroyed = true; this.emit("closed"); });
    isDestroyed = () => this.destroyed;
    loadFile = () => fixture.load();
    loadURL = () => fixture.load();
    constructor() { super(); fixture.windows.push(this); }
  }
  return {
    app: new EventEmitter(),
    BrowserWindow: Window,
    ipcMain: { handle: (channel: string, handler: (event: { sender: unknown }, command: StorageMaintenanceCommand) => Promise<StorageMaintenanceStatus>) => fixture.handlers.set(channel, handler), removeHandler: (channel: string) => fixture.handlers.delete(channel) },
    utilityProcess: { fork: () => {
      const worker = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
      worker.kill.mockImplementation(() => worker.emit("exit", 0));
      fixture.workers.push(worker);
      return worker;
    } },
  };
});
vi.mock("../profile", () => ({
  findLiveProfileRuntimeMarkers: () => fixture.otherInstance ? [{ processId: -1 }] : [],
  resolveActiveProfileName: () => "fixture",
  resolveActiveProfilePath: (segment: string) => fixture.profilePath ? path.join(fixture.profilePath, segment) : "/synthetic/state.db",
}));
vi.mock("../acp/acp-rollout-compaction", () => ({
  hasAntigravityRolloutDirectory: () => fixture.hasAntigravityRollouts,
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ info: vi.fn(), warn: fixture.warn, error: vi.fn() }) }));
vi.mock("../settings/appearance-bootstrap", () => ({ readBootstrapAppearance: () => ({ theme: "dark" }), themedWindowAdditionalArguments: () => [] }));
vi.mock("../shell/native-appearance", () => ({ themedWindowBackgroundColor: () => "black", themedTitleBarOverlay: () => ({}) }));
import { runDiagnosticCaptureMaintenance, runStartupStorageMaintenance, STORAGE_WINDOW_LOAD_TIMEOUT_MS } from "../storage-maintenance";

const write = vi.fn((_key: string, value: string) => { fixture.record = JSON.parse(value); });
const storage: StorageMaintenanceStorage = {
  read: () => fixture.record,
  write: (record) => write("storage_maintenance_v1", JSON.stringify(record)),
  setHistoryPreference: (historyEnabled) => {
    if (fixture.record.historyEnabled !== historyEnabled) write("storage_maintenance_v1", JSON.stringify({ ...fixture.record, historyEnabled }));
  },
  readBytes: () => 40000 * 4096,
  listRunningProcessIds: () => [],
  observeArchive: vi.fn(),
};
const run = (discover = async () => ({ archived: [], active: [] })) => runStartupStorageMaintenance({ storage, existingDatabase: true, onboardingCompleted: true, discover });
const command = (value: StorageMaintenanceCommand) => fixture.handlers.get(STORAGE_MAINTENANCE_CHANNEL)!({ sender: fixture.windows[0].webContents }, value);
async function started() {
  vi.useFakeTimers();
  const done = run();
  await vi.waitFor(() => expect(fixture.workers).toHaveLength(1));
  return { done, window: fixture.windows[0], worker: fixture.workers[0] };
}
beforeEach(() => {
  getOwnerHostServices().storageMaintenance = {
    createView: createStorageMaintenanceView,
    forkWorker: (path) => utilityProcess.fork(path, [], { stdio: "ignore", serviceName: "PwrAgent storage maintenance" }),
  };
});
afterEach(async () => {
  await runDiagnosticCaptureMaintenance();
  for (const window of fixture.windows) window.close();
  fixture.windows.length = 0; fixture.workers.length = 0; fixture.handlers.clear();
  fixture.otherInstance = false; fixture.record = { historyEnabled: true }; write.mockClear(); vi.restoreAllMocks(); vi.useRealTimers();
  fixture.hasAntigravityRollouts = false;
  fixture.profilePath = undefined;
  fixture.load = () => Promise.resolve(); fixture.warn.mockClear();
});

it("expires completed diagnostics at startup regardless of database maintenance admission", async () => {
  const temp = await createTemporaryTestDirectory();
  onTestFinished(temp.cleanup);
  fixture.profilePath = temp.path;
  const outputRoot = path.join(temp.path, "state", "diagnostics");
  const directoryName = "hot-cpu-2026-01-01-1200-abcdef";
  const directory = path.join(outputRoot, directoryName);
  const createdAt = new Date("2026-01-01T12:00:00.000Z");
  const profileName = "renderer-hot-0001.cpuprofile";
  const entries = {
    "session.json": JSON.stringify({ directoryName, createdAt, outputRoot, id: "abcdef", target: "renderer", artifacts: [profileName] }),
    "events.ndjson": [
      { capturedAt: createdAt, type: "monitor-started" },
      { capturedAt: createdAt, type: "profile-started", detail: { index: 1 } },
      { capturedAt: createdAt, type: "profile-written", detail: { filename: profileName } },
      { capturedAt: createdAt, type: "monitor-stopped" },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n",
    [profileName]: "fixture CPU profile",
  };
  await fs.mkdir(directory, { recursive: true });
  for (const [name, data] of Object.entries(entries)) {
    const filePath = path.join(directory, name);
    await fs.writeFile(filePath, data);
    await fs.utimes(filePath, createdAt, createdAt);
  }
  await fs.utimes(directory, createdAt, createdAt);

  vi.spyOn(storage, "readBytes").mockReturnValueOnce(1024);
  await run();

  await vi.waitFor(async () => expect(await fs.readdir(outputRoot)).toEqual([]));
  expect(fixture.windows).toHaveLength(0);
  expect(write).not.toHaveBeenCalled();
});

it("registers quit handling before diagnostic expiry settles", async () => {
  const temp = await createTemporaryTestDirectory();
  onTestFinished(temp.cleanup);
  fixture.profilePath = temp.path;
  const outputRoot = path.join(temp.path, "state", "diagnostics");
  await fs.mkdir(outputRoot, { recursive: true });
  fixture.load = () => new Promise(() => {});
  let signalSweepStarted!: () => void;
  let releaseSweep!: () => void;
  const sweepStarted = new Promise<void>((resolve) => { signalSweepStarted = resolve; });
  const sweepBlocked = new Promise<void>((resolve) => { releaseSweep = resolve; });
  const lstat = fs.lstat;
  vi.spyOn(fs, "lstat").mockImplementation((async (file: string) => {
    if (file === outputRoot) {
      signalSweepStarted();
      await sweepBlocked;
    }
    return await lstat(file);
  }) as typeof fs.lstat);

  const startup = run();
  const sweep = runDiagnosticCaptureMaintenance();
  await sweepStarted;
  const windowsAtQuit = fixture.windows.length;
  app.emit("before-quit", {});
  releaseSweep();
  await sweep;
  // Release any window opened by the old ordering before checking the result.
  app.emit("before-quit", {});
  await startup;

  expect(fixture.windows).toHaveLength(windowsAtQuit);
  expect(fixture.workers).toHaveLength(0);
});

it.each(["small database", "manual database"])("starts lossless rollout maintenance independently of SQLite (%s)", async (database) => {
  vi.useFakeTimers();
  fixture.hasAntigravityRollouts = true;
  fixture.record = database === "small database" ? { attemptedAt: Date.now(), historyEnabled: true } : {};
  if (database === "small database") vi.spyOn(storage, "readBytes").mockReturnValueOnce(32 * 1024 * 1024);
  const discover = vi.fn(async () => ({ archived: [], active: [] }));
  const done = run(discover);
  await vi.waitFor(() => expect(fixture.workers).toHaveLength(1));
  const worker = fixture.workers[0];
  expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ database: false, rolloutRoot: expect.any(String) }));
  expect(discover).not.toHaveBeenCalled();
  worker.emit("message", { phase: "complete" });
  worker.emit("exit", 0);
  await done;
});

it("releases startup on completion and keeps a held window above the app with its settings", async () => {
  const { done, window, worker } = await started();
  await command({ action: "hold" });
  worker.emit("message", { phase: "complete", afterBytes: 100 });
  worker.emit("exit", 0);
  await done;
  await vi.advanceTimersByTimeAsync(10000);
  expect(window.close).not.toHaveBeenCalled();
  expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true);
  await command({ action: "preference", historyEnabled: false });
  expect(write).toHaveBeenCalled();
  await command({ action: "dismiss" });
  expect(window.close).toHaveBeenCalledOnce();
});

it("leaves closing a finished window to the renderer's countdown", async () => {
  const { done, window, worker } = await started();
  worker.emit("message", { phase: "complete" }); worker.emit("exit", 0);
  await done;
  await vi.advanceTimersByTimeAsync(60000);
  expect(window.close).not.toHaveBeenCalled();
  await command({ action: "dismiss" });
  expect(window.close).toHaveBeenCalledOnce();
});

it("cancellation stops the child and releases startup", async () => {
  const { done, worker } = await started();
  await command({ action: "cancel" });
  await done;
  expect(worker.kill).toHaveBeenCalledOnce();
});

it("ignores queued progress while waiting for a cancelled worker to exit", async () => {
  const { done, worker } = await started();
  vi.mocked(worker.kill).mockImplementation(() => {});
  await command({ action: "cancel" });
  worker.emit("message", { phase: "cleanup" });
  worker.emit("exit", 1);
  await done;
  expect((await command({ action: "status" })).phase).toBe("cancelled");
});

it("defers without opening a window when another profile instance is alive", async () => {
  fixture.otherInstance = true;
  await run();
  expect(fixture.windows).toHaveLength(0);
  expect(write).not.toHaveBeenCalled();
});

it("stops maintenance when another instance appears during the job", async () => {
  const { done, worker } = await started();
  fixture.otherInstance = true;
  await vi.advanceTimersByTimeAsync(250);
  await done;
  expect(worker.kill).toHaveBeenCalledOnce();
  expect((await command({ action: "status" })).phase).toBe("deferred");
});

it("kills the worker when the application quits", async () => {
  const { done, worker } = await started();
  app.emit("before-quit", {});
  await done;
  expect(worker.kill).toHaveBeenCalledOnce();
});

it("rejects commands from another renderer", async () => {
  const { worker, done } = await started();
  await expect(fixture.handlers.get(STORAGE_MAINTENANCE_CHANNEL)!({ sender: {} }, { action: "cancel" })).rejects.toThrow("Invalid storage maintenance sender");
  expect(worker.kill).not.toHaveBeenCalled();
  await command({ action: "cancel" });
  await done;
});

it("Optimize with an untouched checkbox uses the default without saving an override", async () => {
  fixture.record = {};
  vi.useFakeTimers();
  const done = run();
  await vi.waitFor(() => expect(fixture.windows).toHaveLength(1));
  await command({ action: "start" });
  expect(fixture.workers[0].postMessage).toHaveBeenCalledWith(expect.objectContaining({ historyEnabled: false }));
  fixture.workers[0].emit("message", { phase: "complete" });
  fixture.workers[0].emit("exit", 0);
  await done;
  expect(fixture.record.historyEnabled).toBeUndefined();
  expect(write).not.toHaveBeenCalled();
});

it("persists an explicit on-then-off choice even when it matches the default", async () => {
  fixture.record = {};
  vi.useFakeTimers();
  const done = run();
  await vi.waitFor(() => expect(fixture.windows).toHaveLength(1));
  await command({ action: "preference", historyEnabled: true });
  await command({ action: "preference", historyEnabled: false });
  await command({ action: "cancel" });
  await done;
  expect(fixture.record.historyEnabled).toBe(false);
});

it.each([undefined, false, true])("a future default applies only without an explicit override (%s)", async (override) => {
  fixture.record = override === undefined ? {} : { historyEnabled: override };
  const policy = storagePolicy.storageHistoryPolicy;
  vi.spyOn(storagePolicy, "storageHistoryPolicy").mockImplementation((record) => policy(record, true));
  const { done, worker } = await started();
  expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ historyEnabled: override ?? true }));
  await command({ action: "cancel" });
  await done;
  expect(fixture.record.historyEnabled).toBe(override);
});

it("Not now writes attempt bookkeeping without materializing the default", async () => {
  fixture.record = {};
  vi.useFakeTimers();
  const done = run();
  await vi.waitFor(() => expect(fixture.windows).toHaveLength(1));
  await command({ action: "cancel" });
  await done;
  expect(fixture.record.historyEnabled).toBeUndefined();
  expect(fixture.record.attemptedAt).toEqual(expect.any(Number));
});

it("failed automatic discovery does not save the effective default as a preference", async () => {
  fixture.record = {};
  const policy = storagePolicy.storageHistoryPolicy;
  vi.spyOn(storagePolicy, "storageHistoryPolicy").mockImplementation((record) => policy(record, true));
  vi.useFakeTimers();
  await run(async () => { throw new Error("Unavailable"); });
  expect((await command({ action: "status" })).phase).toBe("error");
  expect(fixture.record.historyEnabled).toBeUndefined();
  expect(fixture.record.attemptedAt).toEqual(expect.any(Number));
});

// A page that never loads kept 1.3.2 running with no window: startup awaited
// the hidden storage window, so neither it nor the main window ever appeared.
function stalledLoad(): void {
  fixture.load = () => new Promise<void>((_resolve, reject) => {
    // Electron rejects a pending load when its window closes.
    queueMicrotask(() => fixture.windows.at(-1)!.once("closed", () => reject(new Error("ERR_ABORTED"))));
  });
}

it("continues startup without the storage window when its page never loads", async () => {
  stalledLoad();
  fixture.record = {};
  vi.useFakeTimers();
  let released = false;
  const done = run().then(() => { released = true; });
  await vi.waitFor(() => expect(fixture.windows).toHaveLength(1));
  // vi.waitFor advances fake timers while it polls, so leave headroom.
  await vi.advanceTimersByTimeAsync(STORAGE_WINDOW_LOAD_TIMEOUT_MS - 1000);
  expect(released).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  await done;
  const window = fixture.windows[0] as FakeWindow & { show: () => void };
  expect(window.show).not.toHaveBeenCalled();
  expect(window.close).toHaveBeenCalled();
  expect(fixture.workers).toHaveLength(0);
  expect(fixture.warn).toHaveBeenCalledWith(expect.stringContaining("did not load"), expect.objectContaining({ timeoutMs: STORAGE_WINDOW_LOAD_TIMEOUT_MS }));
  // Recorded as an attempt, so the next launch does not wait again.
  expect(fixture.record.attemptedAt).toEqual(expect.any(Number));
});

it("a quit during a stalled load releases startup at once", async () => {
  stalledLoad();
  vi.useFakeTimers();
  const done = run();
  await vi.waitFor(() => expect(fixture.windows).toHaveLength(1));
  app.emit("before-quit", {});
  await done;
  expect(fixture.windows[0].close).toHaveBeenCalled();
  expect(fixture.workers).toHaveLength(0);
});

it("keeps a page that finished loading while the timer was due", async () => {
  // The load promise has not settled, but the browser reports the page done:
  // a main thread blocked by startup work delayed the promise, not the page.
  fixture.load = () => new Promise<void>(() => {});
  vi.useFakeTimers();
  const done = run();
  await vi.waitFor(() => expect(fixture.windows).toHaveLength(1));
  const window = fixture.windows[0] as FakeWindow & {
    show: () => void;
    webContents: { isLoading?: () => boolean };
  };
  window.webContents.isLoading = () => false;
  await vi.advanceTimersByTimeAsync(STORAGE_WINDOW_LOAD_TIMEOUT_MS);
  expect(window.show).toHaveBeenCalledOnce();
  expect(fixture.warn).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(fixture.workers).toHaveLength(1));
  await command({ action: "cancel" });
  await done;
});

it("a noninteractive host preserves an undecided manual cleanup without prompts or writes", async () => {
  fixture.record = {};
  const createView = vi.fn(() => { throw new Error("A manual cleanup needs operator consent"); });
  getOwnerHostServices().storageMaintenance = { ...getOwnerHostServices().storageMaintenance, interactive: false, createView };
  const bytes = vi.spyOn(storage, "readBytes");
  await fc.assert(fc.asyncProperty(fc.integer({ min: storagePolicy.STORAGE_MIN_BYTES, max: storagePolicy.STORAGE_MIN_BYTES * 4 }), async (size) => {
    bytes.mockReturnValue(size);
    await expect(run()).resolves.toBeUndefined();
    expect(createView).not.toHaveBeenCalled();
    expect(fixture.workers).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
    expect(fixture.record).toEqual({});
  }));
});

it("permits only minimize and close on the fixed storage window, even when Linux reports it as maximizable", () => {
  createStorageMaintenanceView();
  const window = fixture.windows[0]!;

  applyWindowControl(window, "toggle-maximize");
  applyWindowControl(window, "minimize");
  applyWindowControl(window, "close");

  expect(window.maximize).not.toHaveBeenCalled();
  expect(window.unmaximize).not.toHaveBeenCalled();
  expect(window.minimize).toHaveBeenCalledTimes(1);
  expect(window.close).toHaveBeenCalledTimes(1);
});

it("keeps the storage-maintenance preload window-control channel aligned with WINDOW_CONTROL_CHANNEL", () => {
  const preloadPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../preload/storage-maintenance.ts",
  );
  const preloadSource = readFileSync(preloadPath, "utf8");
  expect(preloadSource).toContain(`"${WINDOW_CONTROL_CHANNEL}"`);
  expect(preloadSource).not.toContain("../shared/ipc");
});
