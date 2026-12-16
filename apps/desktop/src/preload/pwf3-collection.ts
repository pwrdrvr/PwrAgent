import { ipcRenderer } from "electron";
import type { Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";

// Keep errors as ordinary data until the renderer has crossed contextBridge.
export function readCollection(request: Uint8Array): Promise<Pwf3IpcResult<Uint8Array>> {
  return ipcRenderer.invoke("pwf3:collection.read", request);
}
