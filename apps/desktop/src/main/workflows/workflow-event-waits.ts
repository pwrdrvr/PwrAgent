import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import { workflowEventCatalog, type WorkflowEventDelivery } from "@pwragent/shared/workflow-event-catalog";

type Listener = (event: WorkflowEventDelivery) => void;

function key(actor: WorkflowActor, eventName: string) {
  return JSON.stringify([actor.backend, actor.threadId, eventName]);
}

// Index only parked runs. Capture the audience before awaiting authority so a
// new visit to the same node cannot observe an earlier delivery.
export class WorkflowEventWaits {
  private readonly listeners = new Map<string, Set<Listener>>();

  subscribe(actor: WorkflowActor, eventName: string, listener: Listener) {
    const id = key(actor, eventName);
    const group = this.listeners.get(id) ?? new Set<Listener>();
    this.listeners.set(id, group);
    group.add(listener);
    return () => {
      if (group.delete(listener) && !group.size) this.listeners.delete(id);
    };
  }

  async deliver(actor: WorkflowActor, event: WorkflowEventDelivery, authorize: () => Promise<boolean>, current = () => true) {
    const group = this.listeners.get(key(actor, event.eventName));
    if (!group?.size || !event.fingerprint) return;
    const definition = workflowEventCatalog.find(e => e.name === event.eventName);
    const { payload } = event;
    if (!definition || !payload || typeof payload !== "object" || Array.isArray(payload)
      || definition.required.some(field => !Object.hasOwn(payload, field))) return;
    for (const [field, type] of Object.entries(definition.fields)) {
      if (!Object.hasOwn(payload, field)) continue;
      const value = payload[field];
      if (value == null || (Array.isArray(value) ? "array" : typeof value) !== type
        || (type === "number" && !Number.isFinite(value))) return;
    }
    const audience = [...group];
    // A signed request loses authority if the endpoint rotates while the
    // owner checks Agent access. Recheck the route after the final await.
    if (!await authorize() || !current()) return;
    for (const receive of audience) if (group.has(receive)) receive(event);
  }
}
