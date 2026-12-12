import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationEventSubscription } from "@pwragent/shared/contracts/federation";
import type { ThreadDependency, ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";

type Thread = Pick<ThreadDependency, "backend" | "threadId">;
/** Terminal events name one worker. Settlement and reparenting affect entire trays. */
export type RemoteTurnSelection = Thread | { roots: Thread[] };
/** A missing selected set means full peer catch-up. Expand each tray at most once per batch. */
export type RemoteTurnBatch = { selected: Set<string> | undefined; expanded: Set<string> };
type Registration = Thread & Pick<ThreadDependency, "id">;
type Links = { consumer: string; threads: Map<string, { instance: string; thread: Thread }> };
type Watch = { thread: Thread; ancestors?: Thread[]; registrations: Map<string, Registration> };
const key = ({ backend, threadId }: Thread) => JSON.stringify([backend, threadId]);

export const turnKey = (condition: ThreadDependencyCondition) =>
  JSON.stringify([condition.target?.instanceId, condition.backend, condition.threadId, condition.turnId]);

/** The receiving runtime stamps the owner. Never trust IDs in the event payload for routing. */
export function remoteTurnHint(event: AgentEvent): { instanceId: string; selection?: RemoteTurnSelection } | undefined {
  const target = event.federationTarget;
  if (target?.scope !== "remote") return undefined;
  const { instanceId } = target;
  const notification = event.notification as AppServerNotification;
  if (notification.method === "federation/eventStream/changed") {
    return notification.params.navigationContinuous ? undefined : { instanceId };
  }
  if (notification.method !== "navigation/invalidated") return undefined;
  const { sourceMethod, threadId } = notification.params;
  if (sourceMethod === "navigation/providerThreads/refreshed") return { instanceId };
  if (sourceMethod === "thread/settled/updated" || sourceMethod === "thread/parent/set" || sourceMethod === "thread/parent/cleared") {
    const ids = new Set<string>();
    if (threadId) ids.add(threadId);
    if (Array.isArray(notification.params.threadIds)) {
      for (const id of notification.params.threadIds) if (typeof id === "string" && id) ids.add(id);
    }
    // Older peers may send a threadless invalidation. Keep full catch-up for that case.
    const roots = [...ids].map((id) => ({ backend: event.backend, threadId: id }));
    return roots.length ? { instanceId, selection: { roots } } : { instanceId };
  }
  if (sourceMethod !== "turn/completed" && sourceMethod !== "turn/failed"
    && sourceMethod !== "turn/cancelled" && sourceMethod !== "thread/archived") return undefined;
  return { instanceId, ...(threadId ? { selection: { backend: event.backend, threadId } } : {}) };
}

/** Index only unresolved turns. A reconnect visits one peer, a live event one thread. */
export class RemoteTurnWatches {
  private readonly peers = new Map<string, Map<string, Watch>>();
  private readonly descendants = new Map<string, Map<string, Set<string>>>();
  private readonly byRegistration = new Map<string, Links>();
  private dirty = false;

  constructor(private readonly publish?: (subscriptions: FederationEventSubscription[]) => void) {}

  restore(active: ThreadDependency[]): void {
    this.dirty ||= this.peers.size > 0;
    const previous = new Map(this.peers);
    this.peers.clear();
    this.byRegistration.clear();
    for (const item of active) this.update(item);
    // Rebuilding from storage must not drop known parents during a failed read.
    for (const [instance, watches] of this.peers) {
      for (const [id, watch] of watches) watch.ancestors = previous.get(instance)?.get(id)?.ancestors;
    }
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

  /** Add affected workers to the next read. Ignore other sidebar traffic. */
  collect(instance: string, selection?: RemoteTurnSelection, queued?: RemoteTurnBatch): RemoteTurnBatch | undefined {
    const watches = this.peers.get(instance);
    if (!watches) return undefined;
    const batch = queued ?? { selected: new Set<string>(), expanded: new Set<string>() };
    if (!selection) {
      batch.selected = undefined;
      return batch;
    }
    if (!batch.selected) return batch;
    for (const root of "roots" in selection ? selection.roots : [selection]) {
      const id = key(root);
      if (watches.has(id)) batch.selected.add(id);
      if ("roots" in selection && !batch.expanded.has(id)) {
        const children = this.descendants.get(instance)?.get(id);
        if (!children) continue;
        batch.expanded.add(id);
        for (const child of children) batch.selected.add(child);
      }
    }
    return batch.selected.size ? batch : undefined;
  }

  registrations(instance: string, selected?: ReadonlySet<string>): Registration[] {
    const watches = this.peers.get(instance);
    if (!watches) return [];
    const unique = new Map<string, Registration>();
    for (const id of selected ?? watches.keys()) {
      for (const [registrationId, ref] of watches.get(id)?.registrations ?? []) unique.set(registrationId, ref);
    }
    return [...unique.values()];
  }

  /** Build the reverse index alongside the sparse navigation subscription. */
  flush(): void {
    if (!this.dirty) return;
    this.descendants.clear();
    const subscriptions = [...this.peers].map(([sourceInstanceId, watches]): FederationEventSubscription => {
      const threads = new Map<string, Thread>();
      const children = new Map<string, Set<string>>();
      this.descendants.set(sourceInstanceId, children);
      for (const [id, { thread, ancestors }] of watches) {
        threads.set(id, thread);
        for (const ancestor of ancestors ?? []) {
          const parent = key(ancestor);
          threads.set(parent, ancestor);
          const members = children.get(parent) ?? new Set<string>();
          children.set(parent, members.add(id));
        }
      }
      return { sourceInstanceId, eventClasses: ["navigation"],
        threadSelection: { kind: "threads", threads: [...threads.values()] } };
    });
    this.publish?.(subscriptions);
    this.dirty = false;
  }
}
