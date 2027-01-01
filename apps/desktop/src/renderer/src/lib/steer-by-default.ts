import { useSyncExternalStore } from "react";

/**
 * Whether Enter steers a running turn instead of queueing behind it. Stored in
 * `localStorage` (like the composer's `#` reference order). Every profile on
 * this machine shares that storage, as they share the keyboard shortcuts.
 */
const key = "pwragent.composer.steerByDefault";

export function steerByDefault(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export async function setSteerByDefault(enabled: boolean): Promise<void> {
  try {
    if (enabled) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Storage refused the write. The switch reads storage, so it stays put.
  }
  // Native storage events reach other windows only.
  window.dispatchEvent(new Event(key));
}

function subscribe(notify: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) notify();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(key, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(key, notify);
  };
}

export function useSteerByDefault(): boolean {
  return useSyncExternalStore(subscribe, steerByDefault, () => false);
}
