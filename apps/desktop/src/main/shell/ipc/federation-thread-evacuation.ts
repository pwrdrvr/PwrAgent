import { ipcMain } from "electron";
import type {
  StartThreadEvacuationRequest,
  ThreadEvacuationIdRequest,
  ThreadEvacuationSnapshot,
} from "@pwragent/shared/contracts/thread-instance-handoff";
import {
  FEDERATION_EVACUATION_CANCEL_CHANNEL,
  FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL,
  FEDERATION_EVACUATION_SNAPSHOT_CHANNEL,
  FEDERATION_EVACUATION_START_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
} from "../../../shared/ipc";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";
import { ThreadEvacuationService } from "../../federation/thread-evacuation-service";
import { isFederationWindowWebContents } from "../federation-window-registry";
import { broadcastLocalMainWindowEvent } from "../window-channels";

/** Byte updates arrive once per chunk; a few frames a second is plenty. */
const UPDATE_INTERVAL_MS = 250;

let service: ThreadEvacuationService | undefined;
let pending: ThreadEvacuationSnapshot | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastSentAt = 0;

function broadcast(snapshot: ThreadEvacuationSnapshot): void {
  broadcastLocalMainWindowEvent(FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL, snapshot);
}

/** Throttled, except that a run's end is always sent at once. */
function publish(snapshot: ThreadEvacuationSnapshot): void {
  pending = snapshot;
  const flush = (): void => {
    timer = undefined;
    if (!pending) return;
    lastSentAt = Date.now();
    broadcast(pending);
    pending = undefined;
  };
  if (snapshot.phase !== "running") {
    clearTimeout(timer);
    flush();
    return;
  }
  if (timer) return;
  timer = setTimeout(flush, Math.max(0, lastSentAt + UPDATE_INTERVAL_MS - Date.now()));
}

export function registerThreadEvacuationIpc(): void {
  disposeThreadEvacuationIpc();
  const active = new ThreadEvacuationService({
    summarize: async (params) => await getDesktopFederationRuntime().summarizeForHandoff(params),
    send: async (request, options) => await getDesktopFederationRuntime().handoffInstanceThread(request, undefined, options),
    hold: (params) => getDesktopBackendRegistry().holdThreadForMove(params),
    onUpdate: publish,
    progressThrottleMs: UPDATE_INTERVAL_MS,
  });
  service = active;
  ipcMain.handle(FEDERATION_EVACUATION_START_CHANNEL, (event, request: StartThreadEvacuationRequest) => {
    if (isFederationWindowWebContents(event?.sender)) {
      throw new Error("A remote window cannot evacuate this machine's threads.");
    }
    return active.start(request);
  });
  ipcMain.handle(FEDERATION_EVACUATION_CANCEL_CHANNEL, (event, request: ThreadEvacuationIdRequest): void => {
    if (isFederationWindowWebContents(event?.sender)) {
      throw new Error("A remote window cannot cancel this machine's thread evacuation.");
    }
    active.cancel(request?.evacuationId);
  });
  ipcMain.handle(FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL, (event, request: ThreadEvacuationIdRequest) => {
    if (isFederationWindowWebContents(event?.sender)) {
      throw new Error("A remote window cannot retry this machine's thread evacuation.");
    }
    return active.retryFailed(request?.evacuationId);
  });
  ipcMain.handle(FEDERATION_EVACUATION_SNAPSHOT_CHANNEL, (event): ThreadEvacuationSnapshot | null =>
    isFederationWindowWebContents(event?.sender)
      ? null
      : active.snapshot() ?? null);
}

export function disposeThreadEvacuationIpc(): void {
  ipcMain.removeHandler(FEDERATION_EVACUATION_START_CHANNEL);
  ipcMain.removeHandler(FEDERATION_EVACUATION_CANCEL_CHANNEL);
  ipcMain.removeHandler(FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL);
  ipcMain.removeHandler(FEDERATION_EVACUATION_SNAPSHOT_CHANNEL);
  clearTimeout(timer);
  timer = undefined;
  pending = undefined;
  lastSentAt = 0;
  service?.dispose();
  service = undefined;
}

/** Whether a move is running, so quitting can say so. */
export function isThreadEvacuationRunning(): boolean {
  return service?.isRunning() ?? false;
}
