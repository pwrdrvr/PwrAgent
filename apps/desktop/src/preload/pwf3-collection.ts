import { ipcRenderer } from "electron";
import { OWNER_REQUEST_CHANNEL } from "../shared/ipc";
import { navigationBridgeReads } from "../shared/navigation-ipc-result";
import type { Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";

// Keep errors as ordinary data until the renderer has crossed contextBridge.
export function readCollection(request: Uint8Array): Promise<Pwf3IpcResult<Uint8Array>> {
  return ipcRenderer.invoke("pwf3:collection.read", request);
}

export function describePwf3Thread(request: Uint8Array): Promise<Pwf3IpcResult<Uint8Array>> {
  return ipcRenderer.invoke("pwf3:thread.describe", request);
}

// The main process selects the authenticated protocol. Keep requests as
// ordinary structured data and retain the consumer across all three reads.
export function desktopNavigationReads() {
  return navigationBridgeReads((request, consumerId) => ipcRenderer.invoke(OWNER_REQUEST_CHANNEL, request, consumerId, Date.now()));
}
