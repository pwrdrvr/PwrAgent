import { MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL } from "../../shared/ipc";
import type { ManagedRuntimeProgress } from "../../shared/managed-runtime-progress";
import { isFederationWindowWebContents } from "./federation-window-registry";
import { subscribersForChannel } from "./window-channels";

export function broadcastManagedRuntimeProgress(
  event: ManagedRuntimeProgress,
): void {
  for (const webContents of subscribersForChannel(
    MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  )) {
    if (!webContents.isDestroyed() && !isFederationWindowWebContents(webContents)) {
      webContents.send(MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL, event);
    }
  }
}
