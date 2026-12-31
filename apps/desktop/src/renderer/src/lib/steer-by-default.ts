import { useSyncExternalStore } from "react";

const key = "pwragent.composer.steerByDefault";

export function steerByDefault(): boolean {
  return typeof localStorage !== "undefined" && localStorage.getItem(key) === "1";
}

export async function setSteerByDefault(enabled: boolean): Promise<void> {
  if (enabled) localStorage.setItem(key, "1");
  else localStorage.removeItem(key);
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
