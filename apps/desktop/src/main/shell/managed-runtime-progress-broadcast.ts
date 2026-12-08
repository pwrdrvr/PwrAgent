import { MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL } from "../../shared/ipc";
import type { ManagedRuntimeProgress } from "../../shared/managed-runtime-progress";
import { broadcastLocalMainWindowEvent } from "./window-channels";

export function broadcastManagedRuntimeProgress(
  event: ManagedRuntimeProgress,
): void {
  broadcastLocalMainWindowEvent(MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL, event);
}
