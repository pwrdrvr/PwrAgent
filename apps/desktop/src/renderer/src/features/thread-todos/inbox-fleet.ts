import type { FederationCapability, FederationConnectionState, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { NAVIGATION_QUERY_PROTOCOL_VERSION, type NavigationIdentity } from "@pwragent/shared/contracts/navigation";
import { THREAD_TODO_BUSY_RETRY_MS, threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { buildOperatorWaits, type OperatorWait } from "@pwragent/shared/operator-waits";
import { expectedNavigationReadFailure } from "../../../../shared/navigation-ipc-result";
import type { DesktopApi } from "../../lib/desktop-api";
import { threadInboxProject, type InboxThreadProject } from "./inbox-project";

export type InboxFleetApi = Pick<DesktopApi,
  | "getNavigationQueryPage" | "listOperatorRequests" | "listThreadTodos"
  | "onOperatorRequestsChanged" | "onThreadTodosChanged" | "setFederationEventSubscriptions">;

/** Another computer this one is federated with, connected or not. */
export type InboxFleetPeer = {
  instanceId: string;
  label: string;
  status: FederationConnectionState;
  capabilities: readonly FederationCapability[];
};

/** Why a computer's share of the list is missing or incomplete. */
export type InboxFleetGapReason = "offline" | "update" | "withheld" | "failed";
export type InboxFleetGap = { instanceId: string; label: string; reason: InboxFleetGapReason; message?: string };

export type InboxFleetSnapshot = {
  /** The queues of each computer that has answered. */
  owners: ReadonlyMap<string, { waits: readonly OperatorWait[]; todos: readonly ThreadTodo[] }>;
  seenKeys: ReadonlySet<string>;
  /** Projects of threads this window does not list, by thread key. */
  projects: ReadonlyMap<string, InboxThreadProject>;
  gaps: readonly InboxFleetGap[];
  /** Computers that have not answered yet. */
  reading: number;
};

type Owner = {
  peer: InboxFleetPeer;
  requests?: { waits: readonly OperatorWait[]; seenKeys: readonly string[] };
  todos?: readonly ThreadTodo[];
  gap?: { reason: InboxFleetGapReason; message?: string };
  /** Both reads have settled at least once on this connection. */
  answered: boolean;
  dirty: boolean;
  run?: Promise<void>;
  /** The one retry that a busy owner gets per change. */
  retry?: ReturnType<typeof setTimeout>;
  retried: boolean;
};

export const EMPTY_INBOX_FLEET: InboxFleetSnapshot = {
  owners: new Map(), seenKeys: new Set(), projects: new Map(), gaps: [], reading: 0,
};

/** Computers read at once. */
export const INBOX_FLEET_READS = 8;
/** Threads one project read may name. */
const PROJECT_BATCH = 50;
/** Answers that land this close together while a list opens are drawn once. */
const OPENING_BATCH_MS = 50;
/** Opening an item replaces the panel. Its list must not read every computer again. */
export const INBOX_FLEET_LINGER_MS = 3_000;

const connected = ({ peer }: Owner) => peer.status === "connected";

/**
 * What waits on the operator on every other computer, while a list shows it.
 *
 * Each computer is read through the operations its own window uses, one read
 * in flight per computer. A change re-reads only the computer that changed.
 * Nothing is polled, and nothing is read while no list is on screen.
 */
export class InboxFleetStore {
  private readonly owners = new Map<string, Owner>();
  private readonly listeners = new Set<() => void>();
  private readonly projects = new Map<string, InboxThreadProject>();
  private readonly slots: Array<() => void> = [];
  private reads = 0;
  private watchers = 0;
  private following = false;
  private subscribed = "";
  private linger?: ReturnType<typeof setTimeout>;
  private opening?: ReturnType<typeof setTimeout>;
  private stopEvents?: () => void;
  private current: InboxFleetSnapshot = EMPTY_INBOX_FLEET;

  constructor(private readonly api: InboxFleetApi) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly snapshot = (): InboxFleetSnapshot => this.current;

  setPeers(peers: readonly InboxFleetPeer[]): void {
    const next = new Map(peers.filter(({ status }) => status !== "revoked").map((peer) => [peer.instanceId, peer]));
    for (const [id, owner] of this.owners) {
      if (next.has(id)) continue;
      clearTimeout(owner.retry);
      this.owners.delete(id);
    }
    const changed: string[] = [];
    for (const [id, peer] of next) {
      const owner = this.owners.get(id);
      if (!owner) {
        this.owners.set(id, { peer, answered: false, dirty: false, retried: false });
        changed.push(id);
        continue;
      }
      const before = owner.peer;
      owner.peer = peer;
      if (peer.status !== before.status || peer.capabilities.join() !== before.capabilities.join()) changed.push(id);
      // Rows of a computer that went away could be answered already.
      if (!connected(owner)) this.reset(owner);
    }
    if (this.following) this.follow(changed);
    this.publish();
  }

  /** Keeps the list current until the returned function runs. */
  watch(): () => void {
    clearTimeout(this.linger);
    if (this.watchers++ === 0 && !this.following) this.start();
    let watching = true;
    return () => {
      if (!watching) return;
      watching = false;
      if (--this.watchers === 0) this.linger = setTimeout(() => this.stop(), INBOX_FLEET_LINGER_MS);
    };
  }

  /** Reads one computer again. Resolves once a read that began after this call has landed. */
  readonly refresh = (instanceId: string | undefined): Promise<void> => {
    const owner = instanceId === undefined ? undefined : this.owners.get(instanceId);
    if (!owner || !this.following || !connected(owner)) return Promise.resolve();
    owner.retried = false;
    return this.read(owner);
  };

  private start(): void {
    this.following = true;
    const stops = [
      this.api.onOperatorRequestsChanged?.((event) => {
        // This window's own marks need no read.
        if (event.reason !== "seen") void this.refresh(event.federationTarget?.instanceId);
      }),
      // Without an owner this is a local change or one peer's status, which `setPeers` follows.
      this.api.onThreadTodosChanged?.((event) => { void this.refresh(event.federationTarget?.instanceId); }),
    ];
    this.stopEvents = () => { for (const stop of stops) stop?.(); };
    this.follow([...this.owners.keys()]);
    this.publish();
  }

  private stop(): void {
    this.following = false;
    this.stopEvents?.();
    for (const owner of this.owners.values()) clearTimeout(owner.retry);
    if (this.subscribed) this.demand([]);
  }

  /** Asks for changes first, so that none falls between a read and the subscription. */
  private follow(changed: readonly string[]): void {
    const ids = [...this.owners.values()].filter(connected).map(({ peer }) => peer.instanceId).sort();
    const ready = ids.join("\n") === this.subscribed ? Promise.resolve() : this.demand(ids);
    for (const id of changed) {
      const owner = this.owners.get(id);
      if (!owner || !connected(owner)) continue;
      owner.dirty = true;
      void ready.then(() => this.refresh(id));
    }
  }

  private async demand(ids: readonly string[]): Promise<void> {
    this.subscribed = ids.join("\n");
    await this.api.setFederationEventSubscriptions?.({
      consumer: "action_inbox",
      subscriptions: ids.map((sourceInstanceId) => ({
        // A card changes no thread row, so its feed has to say so itself.
        sourceInstanceId, eventClasses: ["navigation", "todo_feed"], threadSelection: { kind: "all" },
      })),
    }).catch(() => undefined);
  }

  private reset(owner: Owner): void {
    clearTimeout(owner.retry);
    owner.requests = owner.todos = owner.gap = undefined;
    owner.answered = false;
  }

  private read(owner: Owner): Promise<void> {
    owner.dirty = true;
    return owner.run ??= this.drain(owner);
  }

  private async drain(owner: Owner): Promise<void> {
    try {
      while (owner.dirty) {
        if (this.reads >= INBOX_FLEET_READS) await new Promise<void>((resolve) => { this.slots.push(resolve); });
        else this.reads++;
        try {
          // Changes until here are covered by the read that starts now.
          owner.dirty = false;
          if (this.wants(owner)) await this.load(owner);
        } finally {
          const next = this.slots.shift();
          if (next) next();
          else this.reads--;
        }
      }
    } finally {
      owner.run = undefined;
    }
  }

  private wants(owner: Owner): boolean {
    return this.following && connected(owner) && this.owners.get(owner.peer.instanceId) === owner;
  }

  private async load(owner: Owner): Promise<void> {
    const { peer } = owner;
    const target: FederationRemoteTarget = { scope: "remote", instanceId: peer.instanceId };
    const [requests, cards] = await Promise.allSettled([
      this.api.listOperatorRequests?.({ federationTarget: target }),
      this.api.listThreadTodos?.({ status: "open", federationTarget: target }),
    ]);
    // It disconnected meanwhile. What it said then is not its list now.
    if (!connected(owner) || this.owners.get(peer.instanceId) !== owner) return;
    const gaps: NonNullable<Owner["gap"]>[] = [];
    for (const result of [requests, cards]) {
      if (result.status === "rejected") {
        const expected = expectedNavigationReadFailure(result.reason)?.code;
        if (expected === "navigation_busy" && !owner.retried) {
          owner.retried = true;
          clearTimeout(owner.retry);
          owner.retry = setTimeout(() => { if (this.wants(owner)) void this.read(owner); }, THREAD_TODO_BUSY_RETRY_MS);
        }
        gaps.push(expected === "FEDERATION_PEER_UNAVAILABLE" ? { reason: "offline" }
          : { reason: "failed", message: result.reason instanceof Error ? result.reason.message : String(result.reason) });
        continue;
      }
      const missing = result.value?.unavailableInstances?.find(({ instanceId }) => instanceId === peer.instanceId);
      if (missing) gaps.push({ reason: missing.reason === "disconnected" ? "offline" : "update" });
      if (result.value?.errors?.length) gaps.push({ reason: "failed", message: result.value.errors.join("\n") });
    }
    // A failed half keeps its last rows. The gap says that they may be old.
    if (requests.status === "fulfilled" && requests.value) {
      owner.requests = { waits: buildOperatorWaits(requests.value), seenKeys: requests.value.seenKeys };
    }
    if (cards.status === "fulfilled" && cards.value) owner.todos = cards.value.todos;
    // The owner leaves approvals out without a word when this link may not answer them.
    if (!peer.capabilities.includes("pending_request_control")) gaps.push({ reason: "withheld" });
    owner.gap = (["offline", "failed", "update", "withheld"] as const)
      .flatMap((reason) => gaps.find((gap) => gap.reason === reason) ?? [])[0];
    if (owner.answered) this.publish();
    else {
      owner.answered = true;
      this.opening ??= setTimeout(() => this.publish(), OPENING_BATCH_MS);
    }
    await this.loadProjects(owner, target);
  }

  /** A request names its thread, not its project. Read each such thread's row once. */
  private async loadProjects(owner: Owner, target: FederationRemoteTarget): Promise<void> {
    const read = this.api.getNavigationQueryPage;
    if (!read) return;
    const missing = new Map<string, NavigationIdentity>();
    for (const { threadKey, backend, threadId } of owner.requests?.waits ?? []) {
      if (!this.projects.has(threadKey)) missing.set(threadKey, { backend, threadId });
    }
    const identities = [...missing.values()];
    for (let start = 0; start < identities.length; start += PROJECT_BATCH) {
      const batch = identities.slice(start, start + PROJECT_BATCH);
      const page = await read({
        protocol: NAVIGATION_QUERY_PROTOCOL_VERSION, consumer: "exact-link", inventory: "owner", pageSize: batch.length,
        federationTarget: target, query: { kind: "exact", identities: batch },
        // A failure leaves the items without a project. The next change asks again.
      }).catch(() => undefined);
      if (!page) return;
      let found = false;
      for (const { row } of page.entries) {
        const project = threadInboxProject(row);
        const key = threadTodoThreadKey({ backend: row.source, threadId: row.id, federationTarget: target });
        if (!project || !missing.has(key)) continue;
        this.projects.set(key, project);
        found = true;
      }
      if (found) this.opening ??= setTimeout(() => this.publish(), OPENING_BATCH_MS);
    }
  }

  private publish(): void {
    clearTimeout(this.opening);
    this.opening = undefined;
    const owners = [...this.owners.values()];
    this.current = {
      owners: new Map(owners.filter(({ requests, todos }) => requests || todos)
        .map(({ peer, requests, todos }) => [peer.instanceId, { waits: requests?.waits ?? [], todos: todos ?? [] }])),
      seenKeys: new Set(owners.flatMap(({ requests }) => requests?.seenKeys ?? [])),
      projects: new Map(this.projects),
      gaps: owners.flatMap((owner): InboxFleetGap[] => {
        const { instanceId, label } = owner.peer;
        if (!connected(owner)) return [{ instanceId, label, reason: "offline" }];
        return owner.gap ? [{ instanceId, label, ...owner.gap }] : [];
      }).sort((a, b) => a.label.localeCompare(b.label) || (a.instanceId < b.instanceId ? -1 : 1)),
      reading: owners.filter((owner) => connected(owner) && !owner.answered).length,
    };
    for (const listener of this.listeners) listener();
  }
}
