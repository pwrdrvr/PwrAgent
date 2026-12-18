import { deliverToAll } from "./deliver-to-all";
import type { AgentEvent } from "./contracts/agent";

// File-change output is parsed one notification at a time. Two records need
// not have a newline between them. Preserve their boundaries across batching.
export const MAX_DELTA_PARTS = 4096;

export function deliverFileChangeDeltaParts(event: AgentEvent, deliver: (part: AgentEvent) => void): void {
  const note = event.notification;
  if (note.method === "item/fileChange/outputDelta" && !("requestId" in note.params) && note.params.deltaLengths) {
    const method = note.method;
    const { deltaLengths, delta, ...params } = note.params;
    if (typeof delta === "string" && Array.isArray(deltaLengths)
      && deltaLengths.length > 1 && deltaLengths.length <= MAX_DELTA_PARTS
      && deltaLengths.every((n) => Number.isSafeInteger(n) && n > 0)
      && deltaLengths.reduce((sum, n) => sum + n, 0) === delta.length) {
      let end = 0;
      deliverToAll(deltaLengths, (length) => {
        const start = end;
        end += length;
        deliver({ ...event, notification: { method, params: { ...params, delta: delta.slice(start, end) } } });
      });
      return;
    }
  }
  deliver(event);
}
