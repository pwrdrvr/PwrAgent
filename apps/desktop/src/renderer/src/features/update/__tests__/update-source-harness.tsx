import { act } from "@testing-library/react";
import { createUpdatesStore, type UpdateItem, type UpdateItemKey } from "../updates-store";

/** A store that also keeps every item one producer published, in order. */
export function recordingStore(key: UpdateItemKey) {
  const store = createUpdatesStore();
  const published: Array<UpdateItem | undefined> = [];
  const set = store.set;
  store.set = (target, item) => {
    if (target === key) published.push(item);
    set(target, item);
  };
  const current = (): UpdateItem | undefined =>
    store.getView().rows.find((row) => row.item.key === key)?.item;
  return {
    store,
    published,
    current,
    act: async () => await act(async () => current()?.action?.run()),
    dismiss: async () => await act(async () => store.dismiss(key)),
    snooze: async () => await act(async () => store.snooze(key)),
  };
}

/** Runs `body` in a window that fronts another machine. */
export async function inFederationViewer(body: () => Promise<void>): Promise<void> {
  const win = window as typeof window & {
    __pwragentFederationTarget?: { scope: "remote"; instanceId: string };
  };
  win.__pwragentFederationTarget = { scope: "remote", instanceId: "pwr_m4_mini" };
  try {
    await body();
  } finally {
    delete win.__pwragentFederationTarget;
  }
}
