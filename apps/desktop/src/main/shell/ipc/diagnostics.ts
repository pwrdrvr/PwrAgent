import { join } from "node:path";
import { ipcMain, type WebContents } from "electron";
import {
  DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL,
  DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL,
  DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
  DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL,
  DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL,
  HOT_CPU_PROFILE_REARM_CHANNEL,
  HOT_CPU_PROFILE_REARMABLE_CHANNEL,
} from "../../../shared/ipc";
import type {
  CaptureHeapSnapshotRequest,
  CaptureHeapSnapshotResult,
} from "../../../shared/heap-snapshot";
import type { HotCpuRearmableCapture } from "../../../shared/hot-cpu-profile";
import { captureHeapSnapshot } from "../diagnostics/manual-heap-snapshot";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { getMainLogger } from "../../log";
import { resolveActiveProfilePath } from "../../profile";
import { isFederationWindowWebContents } from "../federation-window-registry";
import { isLocalMainWindowWebContents, subscribersForChannel } from "../window-channels";
import { DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL, DIAGNOSTICS_STOP_RENDERING_CHANNEL } from "../../../shared/rendering-diagnostics";
import { captureRenderingDiagnostics, stopRenderingDiagnostics } from "../diagnostics/rendering-capture";
import {
  READ_OPERATOR_ALERT_HISTORY_CHANNEL,
  RECORD_TOAST_HISTORY_CHANNEL,
} from "../../../shared/operator-alert-history";
import { operatorAlertHistory } from "../../storage/operator-alert-history";

const logger = getMainLogger("pwragent:diagnostics-ipc");

/** Long enough to stage a scenario, short enough that nobody forgets it is armed. */
const MAX_CAPTURE_DELAY_MS = 60_000;

let pendingCapture: NodeJS.Timeout | undefined;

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
    if (!webContents.isDestroyed() && !isFederationWindowWebContents(webContents)) {
      webContents.send(DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL, result);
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
  try {
    const result = await captureHeapSnapshot({
      outputRoot: resolveDiagnosticsOutputRoot(),
      target: request.target ?? "both",
      webContents,
    });
    broadcastCaptured(result);
  } catch (error) {
    logger.error("heap-snapshot-capture-failed", error);
    broadcastCaptured({
      capturedAt: new Date().toISOString(),
      sessionDirectory: "",
      sessionDirectoryName: "",
      artifacts: [],
      errors: [error instanceof Error ? error.message : String(error)],
    });
  }
}

export function registerDiagnosticsIpcHandlers(
  rearmHotCpuProfile?: (sessionDirectoryName: string, profileFilename: string) => boolean,
  listRearmableHotCpuProfiles?: () => Promise<HotCpuRearmableCapture[]>,
): void {
  ipcMain.removeAllListeners(RECORD_TOAST_HISTORY_CHANNEL);
  ipcMain.on(RECORD_TOAST_HISTORY_CHANNEL, (event, observation: unknown) => {
    if (event.senderFrame && event.senderFrame === event.sender.mainFrame
      && isLocalMainWindowWebContents(event.sender)) {
      operatorAlertHistory.recordToast(observation);
    }
  });
  ipcMain.removeHandler(READ_OPERATOR_ALERT_HISTORY_CHANNEL);
  ipcMain.handle(READ_OPERATOR_ALERT_HISTORY_CHANNEL, (event) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame
      || !isLocalMainWindowWebContents(event.sender)) {
      throw new Error("Operator alert history is available in the local main window.");
    }
    return operatorAlertHistory.read();
  });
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
  ipcMain.removeHandler(DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL);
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
  ipcMain.removeAllListeners(RECORD_TOAST_HISTORY_CHANNEL);
  ipcMain.removeHandler(READ_OPERATOR_ALERT_HISTORY_CHANNEL);
  operatorAlertHistory.flushBestEffort();
  ipcMain.removeHandler(HOT_CPU_PROFILE_REARMABLE_CHANNEL);
  ipcMain.removeHandler(HOT_CPU_PROFILE_REARM_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_CAPTURE_RENDERING_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_STOP_RENDERING_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_CAPTURE_HEAP_SNAPSHOT_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_CODEX_PROTOCOL_CAPTURE_STATUS_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_START_CODEX_PROTOCOL_CAPTURE_CHANNEL);
  ipcMain.removeHandler(DIAGNOSTICS_STOP_CODEX_PROTOCOL_CAPTURE_CHANNEL);
  if (pendingCapture) {
    clearTimeout(pendingCapture);
    pendingCapture = undefined;
  }
}
