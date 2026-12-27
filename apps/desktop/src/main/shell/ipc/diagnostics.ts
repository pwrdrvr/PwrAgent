import { join } from "node:path";
import { ipcMain, type WebContents } from "electron";
import {
  DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL,
  DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL,
  DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
  DIAGNOSTICS_PENDING_HEAP_SNAPSHOT_CHANNEL,
  DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL,
  DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL,
  DIAGNOSTICS_TELEMETRY_EXPORT_STATUS_CHANNEL,
  HOT_CPU_PROFILE_REARM_CHANNEL,
  HOT_CPU_PROFILE_REARMABLE_CHANNEL,
} from "../../../shared/ipc";
import type {
  CaptureHeapSnapshotRequest,
  CaptureHeapSnapshotResult,
} from "../../../shared/heap-snapshot";
import type { HotCpuRearmableCapture } from "../../../shared/hot-cpu-profile";
import { captureHeapSnapshot } from "../diagnostics/manual-heap-snapshot";
import type { TelemetryExportStatusRequest } from "@pwragent/shared/otlp-export";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { getTelemetryOwner } from "../../federation/owner-access";
import { getMainLogger } from "../../log";
import { resolveActiveProfilePath } from "../../profile";
import { isFederationWindowWebContents } from "../federation-window-registry";
import { isLocalMainWindowWebContents, subscribersForChannel } from "../window-channels";
import { DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL, DIAGNOSTICS_STOP_RENDERING_CHANNEL } from "../../../shared/rendering-diagnostics";
import { captureRenderingDiagnostics, stopRenderingDiagnostics } from "../diagnostics/rendering-capture";

const logger = getMainLogger("pwragent:diagnostics-ipc");

/** Long enough to stage a scenario, short enough that nobody forgets it is armed. */
const MAX_CAPTURE_DELAY_MS = 60_000;

let pendingCapture: NodeJS.Timeout | undefined;
// Recovery reloads the same WebContents. Keep only its latest undelivered
// failure in main, without storing paths in the profile or a remote viewer.
let pendingFailures = new WeakMap<WebContents, CaptureHeapSnapshotResult>();

export type ScheduleHeapSnapshotResponse = {
  /** Wall-clock ms until the capture runs; 0 means it already started. */
  delayMs: number;
};

function resolveDiagnosticsOutputRoot(): string {
  return resolveActiveProfilePath(join("state", "diagnostics"));
}

function broadcastCaptured(result: CaptureHeapSnapshotResult): void {
  for (const webContents of subscribersForChannel(
    DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
  )) {
    if (webContents.isDestroyed() || isFederationWindowWebContents(webContents) || webContents.isCrashed()) continue;
    try {
      webContents.send(DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL, result);
    } catch (error) {
      logger.warn("heap-snapshot-notice-failed", { error });
    }
  }
}

/**
 * The delay lives here, not in the renderer, so the capture survives the
 * operator navigating away from Settings (or closing it entirely) to stage
 * whatever they wanted to snapshot. The result comes back as a broadcast.
 */
async function runCapture(
  request: CaptureHeapSnapshotRequest,
  webContents: WebContents,
): Promise<void> {
  let result: CaptureHeapSnapshotResult;
  try {
    result = await captureHeapSnapshot({
      outputRoot: resolveDiagnosticsOutputRoot(),
      target: request.target ?? "both",
      webContents,
    });
  } catch (error) {
    logger.error("heap-snapshot-capture-failed", error);
    result = {
      capturedAt: new Date().toISOString(),
      sessionDirectory: "",
      sessionDirectoryName: "",
      artifacts: [],
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
  if (result.errors.length > 0 && !webContents.isDestroyed()) {
    pendingFailures.set(webContents, result);
  }
  broadcastCaptured(result);
}

export function registerDiagnosticsIpcHandlers(
  rearmHotCpuProfile?: (sessionDirectoryName: string, profileFilename: string) => boolean,
  listRearmableHotCpuProfiles?: () => Promise<HotCpuRearmableCapture[]>,
): void {
  ipcMain.removeHandler(HOT_CPU_PROFILE_REARMABLE_CHANNEL);
  ipcMain.handle(HOT_CPU_PROFILE_REARMABLE_CHANNEL, (event) =>
    isLocalMainWindowWebContents(event.sender) ? listRearmableHotCpuProfiles?.() ?? [] : []);
  ipcMain.removeHandler(HOT_CPU_PROFILE_REARM_CHANNEL);
  ipcMain.handle(HOT_CPU_PROFILE_REARM_CHANNEL, (event, request?: {
    sessionDirectoryName?: unknown;
    profileFilename?: unknown;
  }) => {
    if (!isLocalMainWindowWebContents(event.sender)
      || typeof request?.sessionDirectoryName !== "string"
      || typeof request.profileFilename !== "string") return false;
    return rearmHotCpuProfile?.(request.sessionDirectoryName, request.profileFilename) ?? false;
  });
  ipcMain.removeHandler(DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_STOP_RENDERING_CHANNEL);
  ipcMain.handle(DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL, (event, seconds?: number) => {
    if (isFederationWindowWebContents(event?.sender)) {
      throw new Error("A remote window cannot capture diagnostics for this machine.");
    }
    return captureRenderingDiagnostics(resolveDiagnosticsOutputRoot(), seconds);
  });
  ipcMain.handle(DIAGNOSTICS_STOP_RENDERING_CHANNEL, (event) => {
    if (isFederationWindowWebContents(event?.sender)) {
      throw new Error("A remote window cannot stop diagnostics for this machine.");
    }
    return stopRenderingDiagnostics();
  });
  ipcMain.removeHandler(DIAGNOSTICS_TELEMETRY_EXPORT_STATUS_CHANNEL);
  ipcMain.handle(
    DIAGNOSTICS_TELEMETRY_EXPORT_STATUS_CHANNEL,
    async (event, request?: TelemetryExportStatusRequest) => {
      // Telemetry export belongs to this machine: a remote viewer sees none.
      if (isFederationWindowWebContents(event?.sender)) return undefined;
      return await getTelemetryOwner().readTelemetryExportStatus({
        flushNow: request?.flushNow === true,
        endAgentSession: request?.endAgentSession === true,
      });
    },
  );
  ipcMain.removeHandler(DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_PENDING_HEAP_SNAPSHOT_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL);
  ipcMain.handle(
    DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL,
    (event) =>
      isFederationWindowWebContents(event?.sender)
        ? { active: false as const, available: false }
        : getDesktopBackendRegistry().getCodexProtocolCaptureStatus(),
  );
  ipcMain.handle(
    DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL,
    async (event) => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot capture Codex protocol traffic for this machine.",
        );
      }
      return await getDesktopBackendRegistry().startCodexProtocolCapture();
    },
  );
  ipcMain.handle(
    DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL,
    async (event) => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot stop Codex protocol capture for this machine.",
        );
      }
      return await getDesktopBackendRegistry().stopCodexProtocolCapture();
    },
  );
  ipcMain.handle(DIAGNOSTICS_PENDING_HEAP_SNAPSHOT_CHANNEL, ({ sender }, acknowledgedAt?: string) => {
    if (!isLocalMainWindowWebContents(sender)) return;
    const result = pendingFailures.get(sender);
    if (acknowledgedAt === undefined) return result;
    if (result?.capturedAt === acknowledgedAt) pendingFailures.delete(sender);
  });
  ipcMain.handle(
    DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL,
    (
      event,
      request: CaptureHeapSnapshotRequest = {},
    ): ScheduleHeapSnapshotResponse => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error(
          "A remote window cannot capture a heap snapshot for this machine.",
        );
      }
      const delayMs = Math.min(
        MAX_CAPTURE_DELAY_MS,
        Math.max(0, Math.round(request.delayMs ?? 0)),
      );
      // A second request supersedes an armed one rather than stacking captures.
      if (pendingCapture) {
        clearTimeout(pendingCapture);
        pendingCapture = undefined;
      }
      const sender = event.sender;
      if (delayMs === 0) {
        void runCapture(request, sender);
        return { delayMs: 0 };
      }
      const timer = setTimeout(() => {
        pendingCapture = undefined;
        void runCapture(request, sender);
      }, delayMs);
      pendingCapture = timer;
      // Don't hold a destroyed WebContents (and a doomed capture) for the whole
      // delay if the window that asked goes away first.
      sender.once("destroyed", () => {
        if (pendingCapture === timer) {
          clearTimeout(timer);
          pendingCapture = undefined;
        }
      });
      return { delayMs };
    },
  );
}

export function disposeDiagnosticsIpcHandlers(): void {
  pendingFailures = new WeakMap();
  ipcMain.removeHandler(HOT_CPU_PROFILE_REARMABLE_CHANNEL);
  ipcMain.removeHandler(HOT_CPU_PROFILE_REARM_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_STOP_RENDERING_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_PENDING_HEAP_SNAPSHOT_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_TELEMETRY_EXPORT_STATUS_CHANNEL);
  if (pendingCapture) {
    clearTimeout(pendingCapture);
    pendingCapture = undefined;
  }
}
