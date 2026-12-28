import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { StartupCpuProfileSession } from "../diagnostics/startup-cpu-profile-session";

vi.mock("electron", () => ({
  app: {
    getAppPath: vi.fn(() => "/repo/apps/desktop"),
    getVersion: vi.fn(() => "0.1.0"),
    quit: vi.fn(),
  },
}));

type Handler = (...args: unknown[]) => void;

function createEnabledConfig() {
  return {
    enabled: true as const,
    repoRoot: "/repo",
    outputRoot: "/repo/.local",
    postLoadDurationMs: 5000,
    hardTimeoutMs: 15000,
    quitOnComplete: false,
    captureHeapSnapshots: false,
  };
}

function createSession(): StartupCpuProfileSession {
  return {
    id: "abc123",
    directoryName: "startup-cpu-2026-04-19-0930-abc123",
    directoryPath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123",
    manifestPath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123/session.json",
    eventsPath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123/events.ndjson",
    mainProfilePath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123/main.cpuprofile",
    rendererProfilePath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123/renderer.cpuprofile",
    mainHeapSnapshotPath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123/main.heapsnapshot",
    rendererHeapSnapshotPath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123/renderer.heapsnapshot",
    analysisPath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123/analysis.json",
    summaryPath: "/repo/.local/startup-cpu-2026-04-19-0930-abc123/summary.md",
    appendEvent: vi.fn(async () => undefined),
    markProfileCaptured: vi.fn(async () => undefined),
    markAnalysisGenerated: vi.fn(async () => undefined),
    registerHeapSnapshot: vi.fn(async () => undefined),
    complete: vi.fn(async () => undefined),
  };
}

function createWindowTarget() {
  const windowHandlers = new Map<string, Handler[]>();
  const webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isCrashed: () => false,
    getOSProcessId: () => 8,
    takeHeapSnapshot: vi.fn((filePath: string) => fs.writeFile(filePath, "synthetic renderer")),
  });

  return {
    window: {
      on: vi.fn((event: string, handler: Handler) => {
        const handlers = windowHandlers.get(event) ?? [];
        handlers.push(handler);
        windowHandlers.set(event, handlers);
      }),
      webContents,
    },
    emitWindow(event: string, ...args: unknown[]) {
      for (const handler of windowHandlers.get(event) ?? []) {
        handler(...args);
      }
    },
    emitWebContents(event: string, ...args: unknown[]) {
      webContents.emit(event, ...args);
    },
  };
}

describe("StartupCpuProfiler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("joins a stop already writing its manifest and waits for startup in flight", async () => {
    const session = createSession();
    let finishStart!: (started: boolean) => void;
    let finishManifest!: () => void;
    const mainProfiler = {
      start: vi.fn(() => new Promise<boolean>((resolve) => { finishStart = resolve; })),
      stop: vi.fn(async () => true),
    };
    session.complete = vi.fn(() => new Promise<void>((resolve) => { finishManifest = resolve; }));
    const { StartupCpuProfiler } = await import("../shell/diagnostics/startup-cpu-profiler");
    const profiler = new StartupCpuProfiler({
      config: createEnabledConfig(),
      createSession: async () => ({ ok: true, session }),
      createMainProfiler: () => mainProfiler,
      analyzeSession: async () => undefined,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const start = profiler.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = vi.fn();
    const first = profiler.stop("hard-timeout");
    void first.then(stopped);
    expect(profiler.stop("app-quit")).toBe(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(mainProfiler.stop).not.toHaveBeenCalled();
    finishStart(true);
    await start;
    await vi.advanceTimersByTimeAsync(0);
    expect(mainProfiler.stop).toHaveBeenCalledOnce();
    expect(session.complete).toHaveBeenCalledOnce();
    expect(stopped).not.toHaveBeenCalled();
    expect(profiler.stop("window-closed")).toBe(first);
    finishManifest();
    await first;
    expect(stopped).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("captures both profilers and analyzes the session after the startup window", async () => {
    const session = createSession();
    const createSessionMock = vi.fn(async () => ({
      ok: true as const,
      session,
    }));
    const mainProfiler = {
      start: vi.fn(async () => true),
      stop: vi.fn(async () => true),
    };
    const rendererProfiler = {
      start: vi.fn(async () => true),
      stop: vi.fn(async () => true),
    };
    const createMainProfiler = vi.fn(() => mainProfiler);
    const createRendererProfiler = vi.fn(() => rendererProfiler);
    const analyzeSession = vi.fn(async () => ({ ok: true }));
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const { window, emitWebContents } = createWindowTarget();
    const now = vi.fn(() => new Date("2026-04-19T13:30:00.000Z"));

    const { StartupCpuProfiler } = await import("../shell/diagnostics/startup-cpu-profiler");
    const profiler = new StartupCpuProfiler({
      config: createEnabledConfig(),
      logger,
      now,
      createSession: createSessionMock,
      createMainProfiler,
      createRendererProfiler,
      analyzeSession,
    });

    await profiler.start();
    profiler.attachWindow(window as never);
    emitWebContents("did-finish-load");
    await vi.advanceTimersByTimeAsync(5000);

    expect(createSessionMock).toHaveBeenCalledTimes(1);
    expect(mainProfiler.start).toHaveBeenCalledTimes(1);
    expect(rendererProfiler.start).toHaveBeenCalledTimes(1);
    expect(mainProfiler.stop).toHaveBeenCalledWith("startup-window-complete");
    expect(rendererProfiler.stop).toHaveBeenCalledWith("startup-window-complete");
    expect(analyzeSession).toHaveBeenCalledWith({
      sessionDirectoryPath: session.directoryPath,
      repoRoot: "/repo",
      analysisPath: session.analysisPath,
      summaryPath: session.summaryPath,
    });
    expect(session.markAnalysisGenerated).toHaveBeenCalledWith("2026-04-19T13:30:00.000Z");
    expect(session.complete).toHaveBeenCalledWith({
      status: "completed",
      completedAt: "2026-04-19T13:30:00.000Z",
    });
    expect(session.appendEvent).toHaveBeenCalledWith({
      source: "main",
      capturedAt: "2026-04-19T13:30:00.000Z",
      type: "controller-started",
      detail: expect.objectContaining({
        elapsedMs: expect.any(Number),
        sessionDirectory: session.directoryPath,
      }),
    });
    expect(session.appendEvent).toHaveBeenCalledWith({
      source: "main",
      capturedAt: "2026-04-19T13:30:00.000Z",
      type: "controller-stopped",
      detail: {
        reason: "startup-window-complete",
        status: "completed",
      },
    });
  });

  it.each(["success", "exit"] as const)("finishes startup profiling with only confirmed heap files on renderer %s", async (outcome) => {
    vi.useRealTimers();
    const { createTemporaryTestDirectory } = await import("../shell/testing/test-harness");
    const temp = await createTemporaryTestDirectory();
    onTestFinished(temp.cleanup);
    const session = { ...createSession(), rendererHeapSnapshotPath: path.join(temp.path, "renderer.heapsnapshot") };
    const { window, emitWebContents } = createWindowTarget();
    if (outcome === "exit") {
      window.webContents.takeHeapSnapshot.mockImplementation(async (filePath) => {
        await fs.writeFile(filePath, "incomplete");
        emitWebContents("render-process-gone", {}, { reason: "crashed", exitCode: 5 });
        return new Promise<void>(() => {});
      });
    }
    const writeMainHeapSnapshot = vi.fn(() => session.mainHeapSnapshotPath);

    const { StartupCpuProfiler } = await import("../shell/diagnostics/startup-cpu-profiler");
    const profiler = new StartupCpuProfiler({
      config: {
        ...createEnabledConfig(),
        captureHeapSnapshots: true,
      },
      now: () => new Date("2026-04-19T13:30:00.000Z"),
      createSession: vi.fn(async () => ({
        ok: true as const,
        session,
      })),
      createMainProfiler: vi.fn(() => ({
        start: vi.fn(async () => true),
        stop: vi.fn(async () => true),
      })),
      createRendererProfiler: vi.fn(() => ({
        start: vi.fn(async () => true),
        stop: vi.fn(async () => true),
      })),
      analyzeSession: vi.fn(async () => ({ ok: true })),
      writeMainHeapSnapshot,
    });

    await profiler.start();
    profiler.attachWindow(window as never);
    await profiler.stop("startup-window-complete");

    expect(writeMainHeapSnapshot).toHaveBeenCalledWith(session.mainHeapSnapshotPath);
    expect(window.webContents.takeHeapSnapshot).toHaveBeenCalledOnce();
    expect(session.registerHeapSnapshot).toHaveBeenCalledWith("main.heapsnapshot");
    expect(session.complete).toHaveBeenCalledOnce();
    if (outcome === "exit") {
      expect(session.registerHeapSnapshot).not.toHaveBeenCalledWith("renderer.heapsnapshot");
      expect(await fs.readdir(temp.path)).toEqual([]);
    } else {
      expect(session.registerHeapSnapshot).toHaveBeenCalledWith("renderer.heapsnapshot");
      expect(await fs.readFile(session.rendererHeapSnapshotPath, "utf8")).toBe("synthetic renderer");
    }
  });

  it("quits the app after capture when requested by profiling config", async () => {
    const { app } = await import("electron");
    const session = createSession();
    const { window, emitWebContents } = createWindowTarget();

    const { StartupCpuProfiler } = await import("../shell/diagnostics/startup-cpu-profiler");
    const profiler = new StartupCpuProfiler({
      config: {
        ...createEnabledConfig(),
        quitOnComplete: true,
      },
      now: () => new Date("2026-04-19T13:30:00.000Z"),
      createSession: vi.fn(async () => ({
        ok: true as const,
        session,
      })),
      createMainProfiler: vi.fn(() => ({
        start: vi.fn(async () => true),
        stop: vi.fn(async () => true),
      })),
      createRendererProfiler: vi.fn(() => ({
        start: vi.fn(async () => true),
        stop: vi.fn(async () => true),
      })),
      analyzeSession: vi.fn(async () => ({ ok: true })),
    });

    await profiler.start();
    profiler.attachWindow(window as never);
    emitWebContents("did-finish-load");
    await vi.advanceTimersByTimeAsync(5000);

    expect(app.quit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Profiler.enable", "resolve"],
    ["Profiler.enable", "reject"],
    ["Profiler.start", "resolve"],
    ["Profiler.start", "reject"],
  ])("cancels pending %s at the hard timeout and ignores late %s", async (pendingMethod, settlement) => {
    const session = createSession();
    const mainProfiler = {
      start: vi.fn(async () => true),
      stop: vi.fn(async () => true),
    };
    let finishCommand!: (value: unknown) => void;
    let failCommand!: (error: Error) => void;
    const pendingCommand = new Promise<unknown>((resolve, reject) => {
      finishCommand = resolve;
      failCommand = reject;
    });
    let attached = false;
    const debuggerApi = {
      attach: vi.fn(() => { attached = true; }),
      detach: vi.fn(() => { attached = false; }),
      isAttached: vi.fn(() => attached),
      on: vi.fn(),
      off: vi.fn(),
      sendCommand: vi.fn((method: string) =>
        method === pendingMethod ? pendingCommand : Promise.resolve({}),
      ),
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { RendererStartupCpuProfiler } = await import("../diagnostics/renderer-startup-cpu-profiler");
    const rendererProfiler = new RendererStartupCpuProfiler({
      session,
      target: { debugger: debuggerApi },
      logger,
    });
    const rendererStart = vi.spyOn(rendererProfiler, "start");
    const analyzeSession = vi.fn(async () => undefined);
    const { StartupCpuProfiler } = await import("../shell/diagnostics/startup-cpu-profiler");
    const profiler = new StartupCpuProfiler({
      config: { ...createEnabledConfig(), quitOnComplete: true },
      createSession: async () => ({ ok: true, session }),
      createMainProfiler: () => mainProfiler,
      createRendererProfiler: () => rendererProfiler,
      analyzeSession,
      logger,
    });
    const { window } = createWindowTarget();
    const { app } = await import("electron");
    await profiler.start();
    profiler.attachWindow(window as never);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith(pendingMethod);
    expect(mainProfiler.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mainProfiler.stop).toHaveBeenCalledWith("hard-timeout");
    expect(debuggerApi.detach).toHaveBeenCalledOnce();
    expect(attached).toBe(false);
    expect(session.complete).toHaveBeenCalledWith(expect.objectContaining({ status: "partial" }));
    expect(analyzeSession).toHaveBeenCalledOnce();
    expect(app.quit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    const eventCount = vi.mocked(session.appendEvent).mock.calls.length;
    const commandCount = debuggerApi.sendCommand.mock.calls.length;
    if (settlement === "resolve") finishCommand({});
    else failCommand(new Error("renderer command cancelled"));
    await expect(rendererStart.mock.results[0].value).resolves.toBe(false);
    await expect(profiler.stop("app-quit")).resolves.toBeUndefined();
    await expect(rendererProfiler.start()).resolves.toBe(false);
    expect(debuggerApi.attach).toHaveBeenCalledOnce();
    expect(debuggerApi.sendCommand).toHaveBeenCalledTimes(commandCount);
    expect(session.appendEvent).toHaveBeenCalledTimes(eventCount);
    expect(session.complete).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
    expect(app.quit).toHaveBeenCalledOnce();
  });

  it("stops on the hard timeout and skips analysis when no profiles were captured", async () => {
    const session = createSession();
    const mainProfiler = {
      start: vi.fn(async () => true),
      stop: vi.fn(async () => false),
    };
    const rendererProfiler = {
      start: vi.fn(async () => true),
      stop: vi.fn(async () => false),
    };
    const analyzeSession = vi.fn(async () => ({ ok: true }));
    const { window } = createWindowTarget();

    const { StartupCpuProfiler } = await import("../shell/diagnostics/startup-cpu-profiler");
    const profiler = new StartupCpuProfiler({
      config: {
        ...createEnabledConfig(),
        hardTimeoutMs: 25,
      },
      now: () => new Date("2026-04-19T13:30:00.000Z"),
      createSession: vi.fn(async () => ({
        ok: true as const,
        session,
      })),
      createMainProfiler: vi.fn(() => mainProfiler),
      createRendererProfiler: vi.fn(() => rendererProfiler),
      analyzeSession,
    });

    await profiler.start();
    profiler.attachWindow(window as never);
    await vi.advanceTimersByTimeAsync(25);

    expect(mainProfiler.stop).toHaveBeenCalledWith("hard-timeout");
    expect(rendererProfiler.stop).toHaveBeenCalledWith("hard-timeout");
    expect(analyzeSession).not.toHaveBeenCalled();
    expect(session.complete).toHaveBeenCalledWith({
      status: "failed",
      completedAt: "2026-04-19T13:30:00.000Z",
    });
  });
});
