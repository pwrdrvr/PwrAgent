import type { IpcRenderer } from "electron";
import { CLIPBOARD_NATIVE_COPY_CHANNEL } from "../shared/clipboard-copy";

/**
 * Cmd+C, Cmd+X, the native Copy and Cut menu items, and `execCommand` all raise
 * these events. Capture sees them before a handler in the page can stop them.
 */
export function signalNativeCopies(
  target: Pick<Window, "addEventListener">,
  ipc: Pick<IpcRenderer, "send">,
): void {
  const signal = () => { ipc.send(CLIPBOARD_NATIVE_COPY_CHANNEL); };
  target.addEventListener("copy", signal, true);
  target.addEventListener("cut", signal, true);
}
