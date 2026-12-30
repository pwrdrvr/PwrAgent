import type { IpcRenderer } from "electron";
import type { CaptureHeapSnapshotResult } from "../shared/heap-snapshot";
import {
  DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL,
  DIAGNOSTICS_PENDING_HEAP_SNAPSHOT_CHANNEL,
} from "../shared/ipc";

export function subscribeHeapSnapshot(
  ipc: Pick<IpcRenderer, "on" | "off" | "invoke">,
  callback: (result: CaptureHeapSnapshotResult) => void,
): () => void {
  let subscribed = true;
  let deliveredAt: string | undefined;
  const deliver = (result?: CaptureHeapSnapshotResult) => {
    if (!subscribed || !result || result.capturedAt === deliveredAt) return;
    deliveredAt = result.capturedAt;
    callback(result);
    if (result.errors.length > 0) {
      void ipc.invoke(DIAGNOSTICS_PENDING_HEAP_SNAPSHOT_CHANNEL, result.capturedAt).catch(() => {
        // An unacknowledged failure can be retried on the next mount.
      });
    }
  };
  // Subscribe first so a capture that finishes during recovery cannot fall
  // between the read and the live listener.
  const listener = (_event: Electron.IpcRendererEvent, payload: CaptureHeapSnapshotResult) => deliver(payload);
  ipc.on(DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL, listener);
  void ipc.invoke(DIAGNOSTICS_PENDING_HEAP_SNAPSHOT_CHANNEL).then(deliver, () => {
    // Main may already be shutting down.
  });
  return () => {
    subscribed = false;
    ipc.off(DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL, listener);
  };
}
