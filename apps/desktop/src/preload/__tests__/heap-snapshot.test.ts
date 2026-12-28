import { EventEmitter } from "node:events";
import type { IpcRenderer } from "electron";
import { expect, it, vi } from "vitest";
import { DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL } from "../../shared/ipc";
import { subscribeHeapSnapshot } from "../heap-snapshot";

it.each(["replay", "broadcast first", "unsubscribed"] as const)(
  "acknowledges a pending failure exactly once after delivery (%s)",
  async (order) => {
    const result = { capturedAt: "2026-12-27T12:13:42.000Z", errors: ["renderer: crashed"] };
    const replay = Promise.withResolvers<typeof result>();
    const acknowledgements: string[] = [];
    const ipc = Object.assign(new EventEmitter(), {
      invoke: (_channel: string, acknowledgedAt?: string) => {
        if (!acknowledgedAt) return replay.promise;
        acknowledgements.push(acknowledgedAt);
        return Promise.resolve();
      },
    });
    const receive = vi.fn(() => expect(acknowledgements).toEqual([]));
    const unsubscribe = subscribeHeapSnapshot(ipc as unknown as IpcRenderer, receive);
    if (order === "broadcast first") ipc.emit(DIAGNOSTICS_HEAP_SNAPSHOT_CAPTURED_EVENT_CHANNEL, {}, result);
    if (order === "unsubscribed") unsubscribe();
    replay.resolve(result);
    await replay.promise;
    expect(acknowledgements).toEqual(order === "unsubscribed" ? [] : [result.capturedAt]);
    expect(receive).toHaveBeenCalledTimes(acknowledgements.length);
    unsubscribe();
    expect(ipc.eventNames()).toEqual([]);
  },
);
