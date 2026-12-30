import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const registry = vi.hoisted(() => ({
  getCodexProtocolCaptureStatus: vi.fn(),
  startCodexProtocolCapture: vi.fn(),
  stopCodexProtocolCapture: vi.fn(),
}));
const isLocalMainWindowWebContents = vi.hoisted(() => vi.fn());
const subscribersForChannel = vi.hoisted(() => vi.fn<() => unknown[]>(() => []));
const captureHeapSnapshot = vi.hoisted(() => vi.fn());
const captureRenderingDiagnostics = vi.hoisted(() => vi.fn());
const stopRenderingDiagnostics = vi.hoisted(() => vi.fn());
const readTelemetryExportStatus = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  },
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => registry,
}));

vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({ readTelemetryExportStatus }),
}));

vi.mock("../shell/diagnostics/manual-heap-snapshot", () => ({
  captureHeapSnapshot,
}));

vi.mock("../shell/diagnostics/rendering-capture", () => ({
  captureRenderingDiagnostics,
  stopRenderingDiagnostics,
}));

vi.mock("../profile", () => ({
  resolveActiveProfilePath: vi.fn(() => "/diagnostics"),
}));

vi.mock("../shell/window-channels", () => ({
  isLocalMainWindowWebContents,
  subscribersForChannel,
}));

describe("diagnostics ipc", () => {
  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    const { disposeDiagnosticsIpcHandlers } = await import("../shell/ipc/diagnostics");
    disposeDiagnosticsIpcHandlers();
  });

  it("routes Rearm only from a local main window with a matching capture request", async () => {
    const { registerDiagnosticsIpcHandlers } = await import("../shell/ipc/diagnostics");
    const { HOT_CPU_PROFILE_REARM_CHANNEL } = await import("../../shared/ipc");
    const rearm = vi.fn(() => true);
    registerDiagnosticsIpcHandlers(rearm);
    const invoke = handlers.get(HOT_CPU_PROFILE_REARM_CHANNEL)!;
    const request = { sessionDirectoryName: "hot-cpu-example", profileFilename: "main-hot-0005.cpuprofile" };
    const sender = { id: 1 };
    isLocalMainWindowWebContents.mockImplementation((candidate) => candidate === sender);

    expect(invoke({ sender: { id: 2 } }, request)).toBe(false);
    expect(invoke({ sender }, undefined)).toBe(false);
    expect(invoke({ sender }, { ...request, sessionDirectoryName: 5 })).toBe(false);
    expect(invoke({ sender }, { ...request, profileFilename: 5 })).toBe(false);
    expect(invoke({ sender }, request)).toBe(true);
    expect(rearm).toHaveBeenCalledExactlyOnceWith(request.sessionDirectoryName, request.profileFilename);
  });

  it("keeps a partial capture for the recovering window until its listener acknowledges it", async () => {
    const { registerDiagnosticsIpcHandlers } = await import("../shell/ipc/diagnostics");
    const { DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL } = await import("../../shared/ipc");
    const sender = { id: 11, isDestroyed: () => false, isCrashed: () => true, send: vi.fn() };
    const other = { id: 12, isDestroyed: () => false, isCrashed: () => false, send: vi.fn() };
    const result = {
      capturedAt: "2026-12-27T12:13:42.000Z",
      artifacts: [{ process: "main", bytes: 10 }],
      errors: ["renderer: crashed"],
    };
    isLocalMainWindowWebContents.mockReturnValue(true);
    subscribersForChannel.mockReturnValue([sender, other]);
    captureHeapSnapshot.mockResolvedValueOnce(result);
    registerDiagnosticsIpcHandlers();
    handlers.get(DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL)!({ sender });
    await vi.waitFor(() => expect(other.send).toHaveBeenCalledTimes(1));
    expect(sender.send).not.toHaveBeenCalled();
    sender.isCrashed = () => false;
    const pending = handlers.get("diagnostics:pending-heap-snapshot")!;
    expect(pending({ sender: other })).toBeUndefined();
    isLocalMainWindowWebContents.mockReturnValueOnce(false);
    expect(pending({ sender })).toBeUndefined();
    expect(pending({ sender })).toEqual(result);
    pending({ sender }, "older capture");
    expect(pending({ sender })).toEqual(result);
    pending({ sender }, result.capturedAt);
    expect(pending({ sender })).toBeUndefined();
  });

  it("broadcasts heap snapshot capture results only to non-destroyed local windows and never to remote viewers", async () => {
    const { registerDiagnosticsIpcHandlers } = await import("../shell/ipc/diagnostics");
    const { registerFederationWindowWebContents } = await import("../shell/federation-window-registry");
    const {
      DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL,
      DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
    } = await import("../../shared/ipc");
    const result = {
      capturedAt: "2026-12-08T12:00:00.000Z",
      sessionDirectory: "/diagnostics/heap-1",
      sessionDirectoryName: "heap-1",
      artifacts: [{ kind: "main", path: "/diagnostics/heap-1/main.heapsnapshot", sizeBytes: 128 }],
      errors: [],
    };
    captureHeapSnapshot.mockResolvedValueOnce(result);

    const localSend = vi.fn();
    const destroyedSend = vi.fn();
    const viewerSend = vi.fn();
    const localWc = { id: 7001, isDestroyed: () => false, isCrashed: () => false, send: localSend, once: vi.fn() };
    const destroyedWc = { id: 7002, isDestroyed: () => true, send: destroyedSend, once: vi.fn() };
    const viewerWc = { id: 7003, isDestroyed: () => false, send: viewerSend, once: vi.fn() };
    const unregisterViewer = registerFederationWindowWebContents(7003, {
      scope: "remote",
      instanceId: "pwr_peer_a",
    });
    subscribersForChannel.mockReturnValue([localWc, destroyedWc, viewerWc]);
    registerDiagnosticsIpcHandlers();
    try {
      const schedule = handlers.get(DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL)!;
      expect(schedule({ sender: localWc }, { delayMs: 0 })).toEqual({ delayMs: 0 });
      await vi.waitFor(() => {
        expect(localSend).toHaveBeenCalledExactlyOnceWith(
          DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
          result,
        );
      });
      expect(destroyedSend).not.toHaveBeenCalled();
      expect(viewerSend).not.toHaveBeenCalled();
    } finally {
      unregisterViewer();
    }
  });

  it("returns the current rearmable captures only to a local main window", async () => {
    const { registerDiagnosticsIpcHandlers } = await import("../shell/ipc/diagnostics");
    const { HOT_CPU_PROFILE_REARMABLE_CHANNEL } = await import("../../shared/ipc");
    const captures = [{
      sessionDirectoryName: "hot-cpu-example",
      profileFilename: "main-hot-0005.cpuprofile",
      capturedAt: "2026-11-25T18:00:00.000Z",
      captureLimit: 5,
      target: "main" as const,
    }];
    const list = vi.fn(async () => captures);
    registerDiagnosticsIpcHandlers(undefined, list);
    const invoke = handlers.get(HOT_CPU_PROFILE_REARMABLE_CHANNEL)!;
    const sender = { id: 1 };
    isLocalMainWindowWebContents.mockImplementation((candidate) => candidate === sender);

    expect(invoke({ sender: { id: 2 } })).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    await expect(invoke({ sender })).resolves.toEqual(captures);
  });

  it("routes Codex protocol capture status, start, and stop", async () => {
    const status = { active: false as const, available: true };
    const active = {
      active: true as const,
      available: true as const,
      captureFilePath: "/diagnostics/protocol-captures/snippet.jsonl",
      startedAt: "2026-08-10T12:00:00.000Z",
    };
    const result = {
      captureFilePath: active.captureFilePath,
      sizeBytes: 1536,
      startedAt: active.startedAt,
      stoppedAt: "2026-08-10T12:00:05.000Z",
    };
    registry.getCodexProtocolCaptureStatus.mockReturnValue(status);
    registry.startCodexProtocolCapture.mockResolvedValue(active);
    registry.stopCodexProtocolCapture.mockResolvedValue(result);

    const { registerDiagnosticsIpcHandlers } = await import("../shell/ipc/diagnostics");
    const {
      DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL,
      DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL,
      DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL,
    } = await import("../../shared/ipc");
    registerDiagnosticsIpcHandlers();

    expect(
      handlers.get(DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL)?.({}),
    ).toEqual(status);
    await expect(
      handlers.get(DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL)?.({}),
    ).resolves.toEqual(active);
    await expect(
      handlers.get(DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL)?.({}),
    ).resolves.toEqual(result);
  });

  it("refuses remote federation viewers across heap-snapshot, rendering, and Codex protocol capture handlers without canceling armed local captures", async () => {
    vi.useFakeTimers();
    const { registerDiagnosticsIpcHandlers } = await import("../shell/ipc/diagnostics");
    const { registerFederationWindowWebContents } = await import("../shell/federation-window-registry");
    const {
      DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL,
      DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL,
      DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
      DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL,
      DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL,
    } = await import("../../shared/ipc");
    const {
      DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL,
      DIAGNOSTICS_STOP_RENDERING_CHANNEL,
    } = await import("../../shared/rendering-diagnostics");

    const localSend = vi.fn();
    const localWc = { id: 7101, isDestroyed: () => false, isCrashed: () => false, send: localSend, once: vi.fn() };
    const viewerWc = { id: 7102, isDestroyed: () => false, send: vi.fn(), once: vi.fn() };
    const unregisterViewer = registerFederationWindowWebContents(7102, {
      scope: "remote",
      instanceId: "pwr_peer_a",
    });
    const heapResult = {
      capturedAt: "2026-12-08T12:00:00.000Z",
      sessionDirectory: "/diagnostics/heap-2",
      sessionDirectoryName: "heap-2",
      artifacts: [{ kind: "main", path: "/diagnostics/heap-2/main.heapsnapshot", sizeBytes: 64 }],
      errors: [],
    };
    captureHeapSnapshot.mockResolvedValue(heapResult);
    registry.getCodexProtocolCaptureStatus.mockReturnValue({ active: true, available: true });
    subscribersForChannel.mockReturnValue([localWc]);
    registerDiagnosticsIpcHandlers();
    try {
      // Arm a delayed local capture, then verify a remote viewer cannot trigger
      // its own capture OR supersede/cancel the armed local capture.
      expect(
        handlers.get(DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL)?.({ sender: localWc }, { delayMs: 5_000 }),
      ).toEqual({ delayMs: 5_000 });
      expect(() =>
        handlers.get(DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL)?.({ sender: viewerWc }, { delayMs: 0 }),
      ).toThrow("A remote window cannot capture a heap snapshot for this machine.");

      expect(() =>
        handlers.get(DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL)?.({ sender: viewerWc }, 5),
      ).toThrow("A remote window cannot capture diagnostics for this machine.");
      expect(() =>
        handlers.get(DIAGNOSTICS_STOP_RENDERING_CHANNEL)?.({ sender: viewerWc }),
      ).toThrow("A remote window cannot stop diagnostics for this machine.");
      expect(
        handlers.get(DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL)?.({ sender: viewerWc }),
      ).toEqual({ active: false, available: false });
      await expect(
        handlers.get(DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL)?.({ sender: viewerWc }),
      ).rejects.toThrow("A remote window cannot capture Codex protocol traffic for this machine.");
      await expect(
        handlers.get(DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL)?.({ sender: viewerWc }),
      ).rejects.toThrow("A remote window cannot stop Codex protocol capture for this machine.");

      expect(captureRenderingDiagnostics).not.toHaveBeenCalled();
      expect(stopRenderingDiagnostics).not.toHaveBeenCalled();
      expect(registry.getCodexProtocolCaptureStatus).not.toHaveBeenCalled();
      expect(registry.startCodexProtocolCapture).not.toHaveBeenCalled();
      expect(registry.stopCodexProtocolCapture).not.toHaveBeenCalled();
      expect(captureHeapSnapshot).not.toHaveBeenCalled();

      // Positive controls: local window succeeds on rendering diagnostics capture & stop.
      captureRenderingDiagnostics.mockResolvedValueOnce({ sessionDirectory: "/diagnostics/render-1" });
      stopRenderingDiagnostics.mockResolvedValueOnce({ stopped: true });
      await expect(
        handlers.get(DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL)?.({ sender: localWc }, 5),
      ).resolves.toEqual({ sessionDirectory: "/diagnostics/render-1" });
      await expect(
        handlers.get(DIAGNOSTICS_STOP_RENDERING_CHANNEL)?.({ sender: localWc }),
      ).resolves.toEqual({ stopped: true });
      expect(captureRenderingDiagnostics).toHaveBeenCalledExactlyOnceWith("/diagnostics", 5);
      expect(stopRenderingDiagnostics).toHaveBeenCalledTimes(1);

      // The armed local capture still fires on schedule for the local window.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(captureHeapSnapshot).toHaveBeenCalledTimes(1);
      expect(localSend).toHaveBeenCalledExactlyOnceWith(
        DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
        heapResult,
      );
    } finally {
      unregisterViewer();
      vi.useRealTimers();
    }
  });
});
