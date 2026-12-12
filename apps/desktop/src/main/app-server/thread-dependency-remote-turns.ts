import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationEventSubscription } from "@pwragent/shared/contracts/federation";
import type { ThreadDependency, ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";

type Thread = Pick<ThreadDependency, "backend" | "threadId">;
type Registration = Thread & Pick<ThreadDependency, "id">;
type Links = { consumer: string; threads: Map<string, { instance: string; thread: Thread }> };
type Watch = { thread: Thread; ancestors?: Thread[]; registrations: Map<string, Registration> };
const key = ({ backend, threadId }: Thread) => JSON.stringify([backend, threadId]);

export const turnKey = (condition: ThreadDependencyCondition) =>
  JSON.stringify([condition.target?.instanceId, condition.backend, condition.threadId, condition.turnId]);

/** The receiving runtime stamps the owner. Never trust IDs in the event payload for routing. */
export function remoteTurnHint(event: AgentEvent): { instanceId: string; thread?: Thread } | undefined {
  const target = event.federationTarget;
  if (target?.scope !== "remote") return undefined;
  const { instanceId } = target;
  const notification = event.notification as AppServerNotification;
  if (notification.method === "federation/eventStream/changed") {
    return notification.params.navigationContinuous ? undefined : { instanceId };
  }
  if (notification.method !== "navigation/invalidated") return undefined;
  const { sourceMethod, threadId } = notification.params;
  // Settle can end a whole tray. The owner resolves membership.
  if (sourceMethod === "thread/settled/updated" || sourceMethod === "navigation/providerThreads/refreshed"
    || sourceMethod === "thread/parent/set" || sourceMethod === "thread/parent/cleared") return { instanceId };
  if (sourceMethod !== "turn/completed" && sourceMethod !== "turn/failed"
    && sourceMethod !== "turn/cancelled" && sourceMethod !== "thread/archived") return undefined;
  return { instanceId, ...(threadId ? { thread: { backend: event.backend, threadId } } : {}) };
}

/** Index only unresolved turns. A reconnect visits one peer, a live event one thread. */
export class RemoteTurnWatches {
  private readonly peers = new Map<string, Map<string, Watch>>();
  private readonly byRegistration = new Map<string, Links>();
  private dirty = false;

  constructor(private readonly publish?: (subscriptions: FederationEventSubscription[]) => void) {}

  restore(active: ThreadDependency[]): void {
    this.dirty ||= this.peers.size > 0;
    this.peers.clear();
    this.byRegistration.clear();
    for (const item of active) this.update(item);
    this.flush();
  }

  update(item: ThreadDependency): void {
    if (!item.conditions.some((condition) => condition.target && condition.when === "turn_completed")) return;
    const active = item.status === "waiting" || item.status === "ready";
    const terminal = new Set(item.evidence.flatMap(({ condition, state }) =>
      condition.target && condition.when === "turn_completed" && state !== "waiting" ? [turnKey(condition)] : []));
    // Multiple pinned turns on one thread share a single subscription.
    const threads = new Map<string, { instance: string; thread: Thread; pending: boolean }>();
    for (const condition of item.conditions) {
      if (condition.when !== "turn_completed" || !condition.target) continue;
      const { backend, threadId, target: { instanceId: instance } } = condition;
      const id = JSON.stringify([instance, backend, threadId]);
      const entry = threads.get(id) ?? { instance, thread: { backend, threadId }, pending: false };
      entry.pending ||= active && !terminal.has(turnKey(condition));
      threads.set(id, entry);
    }
    for (const [watchId, { instance, thread, pending }] of threads) {
      const threadKey = key(thread);
      const watches = this.peers.get(instance);
      const watch = watches?.get(threadKey);
      if (pending) {
        const { backend, threadId, id } = item;
        const links = this.byRegistration.get(id) ?? { consumer: key(item), threads: new Map() };
        links.threads.set(watchId, { instance, thread });
        this.byRegistration.set(id, links);
        const next = watch ?? { thread, registrations: new Map<string, Registration>() };
        next.registrations.set(id, { backend, threadId, id });
        if (!watch) {
          const peer = watches ?? new Map<string, Watch>();
          peer.set(threadKey, next);
          this.peers.set(instance, peer);
          this.dirty = true;
        }
      } else {
        this.unlink(item.id, watchId, instance, threadKey);
      }
    }
  }

  private unlink(id: string, watchId: string, instance: string, threadKey: string): void {
    const links = this.byRegistration.get(id);
    if (links?.threads.delete(watchId) && !links.threads.size) this.byRegistration.delete(id);
    const watches = this.peers.get(instance);
    const watch = watches?.get(threadKey);
    if (watches && watch?.registrations.delete(id) && !watch.registrations.size) {
      watches.delete(threadKey);
      if (!watches.size) this.peers.delete(instance);
      this.dirty = true;
    }
  }

  watchesConsumer(ref: Registration): boolean {
    return this.byRegistration.get(ref.id)?.consumer === key(ref);
  }

  remove(id: string): void {
    for (const [watchId, { instance, thread }] of this.byRegistration.get(id)?.threads ?? []) {
      this.unlink(id, watchId, instance, key(thread));
    }
  }

  instances(): string[] {
    return [...this.peers.keys()];
  }

  setAncestors(condition: ThreadDependencyCondition, ancestors?: Thread[]): boolean {
    const watch = condition.target && this.peers.get(condition.target.instanceId)?.get(key(condition));
    if (!watch || !ancestors || JSON.stringify(watch.ancestors ?? []) === JSON.stringify(ancestors)) return false;
    watch.ancestors = ancestors;
    this.dirty = true;
    return true;
  }

  has(instance: string, thread?: Thread): boolean {
    const watches = this.peers.get(instance);
    return Boolean(thread ? watches?.has(key(thread)) : watches);
  }

  registrations(instance: string, thread?: Thread): Registration[] {
    const watches = this.peers.get(instance);
    if (!watches) return [];
    if (thread) return [...watches.get(key(thread))?.registrations.values() ?? []];
    const unique = new Map<string, Registration>();
    for (const watch of watches.values()) {
      for (const [id, registration] of watch.registrations) unique.set(id, registration);
    }
    return [...unique.values()];
  }

  /** One replacement for the whole batch. Never subscribe to transcript deltas. */
  flush(): void {
    if (!this.dirty) return;
    this.publish?.([...this.peers].map(([sourceInstanceId, watches]) => {
      const threads = new Map<string, Thread>();
      for (const { thread, ancestors } of watches.values()) {
        threads.set(key(thread), thread);
        for (const ancestor of ancestors ?? []) threads.set(key(ancestor), ancestor);
      }
      return { sourceInstanceId, eventClasses: ["navigation"],
        threadSelection: { kind: "threads", threads: [...threads.values()] } };
    }));
    this.dirty = false;
  }
}
