import { addAbortListener } from "node:events";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";

/** Keeps events that arrived before the test received its RPC acknowledgment. */
export function createOwnerEventLog() {
  const events: AgentEvent[] = [];
  const waiters = new Set<(event: AgentEvent) => void>();
  return {
    events,
    append(event: AgentEvent) {
      events.push(event);
      for (const waiter of waiters) waiter(event);
    },
    waitForEvent(method: string, matches: (event: AgentEvent) => boolean, signal?: AbortSignal): Promise<AgentEvent> {
      if (signal?.aborted) return Promise.reject(signal.reason);
      const found = events.find(event => event.notification.method === method && matches(event));
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = (event: AgentEvent) => {
          if (event.notification.method !== method || !matches(event)) return;
          waiters.delete(waiter);
          abort?.[Symbol.dispose]();
          resolve(event);
        };
        const abort = signal && addAbortListener(signal, () => {
          waiters.delete(waiter);
          reject(signal.reason);
        });
        waiters.add(waiter);
      });
    },
  };
}
