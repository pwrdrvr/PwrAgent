import { createHash } from "node:crypto";
import type { ResourceAuthority, ResourceDomain } from "@pwragent/shared/contracts/resource-checkouts";
import { canonicalKey, object, text } from "./checkout-input";
import { MAX_EXTERNAL_DOMAINS } from "./checkout-configuration";

export type CheckoutView = { authority: ResourceAuthority; resource: ResourceDomain };
export type CheckoutPeers = ReadonlyMap<string, "connected" | "disconnected">;
export type CheckoutRpc = <T>(owner: string, request: unknown) => Promise<T>;

const PAGE_SIZE = 4;
const EMPTY_CATALOG_TTL_MS = 60_000;

export function catalogPage<T>(generation: string, bindings: readonly T[], offset: unknown, project: (binding: T) => CheckoutView,
  ifRevision?: string) {
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0
    || offset > MAX_EXTERNAL_DOMAINS || offset % PAGE_SIZE !== 0) throw new Error("Invalid checkout catalog offset.");
  const views = bindings.slice(offset, offset + PAGE_SIZE).map(project);
  const page = { version: 1, generation, views, more: offset + views.length < bindings.length };
  if (ifRevision === undefined) return page;
  // Epoch and generation alone miss leases, queue position, labels and changed
  // permissions. Compare the actual projection after checking this caller.
  const revision = createHash("sha256").update(JSON.stringify(page)).digest("base64url");
  return revision === ifRevision
    ? { version: 1, generation, more: page.more, revision, unchanged: true, views: undefined }
    : { ...page, revision };
}

function stale(view: CheckoutView, agent = false): CheckoutView {
  return {
    authority: { ...view.authority, status: "unreachable" },
    resource: { ...view.resource, condition: "unreachable", actions: {},
      allocations: view.resource.allocations.map((grant) => ({ ...grant, lastKnown: true, viewerOwns: !agent && grant.viewerOwns })),
      queue: agent ? view.resource.queue.map((entry) => ({ ...entry, viewerOwns: false })) : view.resource.queue },
  };
}

type Destination = { owner: string; epoch: number; reachable: boolean; counted: boolean };
type Owner = {
  connected: boolean;
  needsOperatorRead: boolean;
  emptyUntil: number;
  observation: number;
  destinations: Map<string, Destination>;
  views: CheckoutView[];
};

function destination(id: string, { authority, resource }: CheckoutView): Destination {
  return { owner: id, epoch: authority.epoch, reachable: authority.status === "reachable", counted: resource.sharing.mode === "counted" };
}

type PageValidator = { generation: string; revision: string };

export type CheckoutRoute = { owner: string; view: CheckoutView };

/** The directory supplies permission and reachability. Only the addressed owner supplies resource rows. */
export class CheckoutPeerCatalog {
  // Revisions belong to exactly the validated array installed by refresh().
  // A failed poll, disconnect or filtered view replaces that array.
  private readonly revisions = new WeakMap<CheckoutView[], Map<number, PageValidator>>();
  private readonly owners = new Map<string, Owner>();
  private observation = 0;
  private index?: { destinations: Map<string, Destination>; operator: Map<string, CheckoutRoute> };

  constructor(
    private readonly peers: (known: Iterable<string>) => CheckoutPeers,
    private readonly rpc: CheckoutRpc,
    private readonly now: () => number,
  ) {}

  private reconcilePeer(id: string, status: "connected" | "disconnected" | undefined): void {
    const owner = this.owners.get(id);
    if (status === undefined) {
      if (this.owners.delete(id)) this.index = undefined;
    } else if (status === "connected" && !owner?.connected) {
      this.owners.set(id, { connected: true, needsOperatorRead: true, views: owner?.views ?? [],
        destinations: owner?.destinations ?? new Map(), observation: 0, emptyUntil: 0 });
    } else if (status === "disconnected" && owner?.connected) {
      // Replace the object so a late response from this session cannot repopulate it.
      this.index = undefined;
      this.owners.set(id, { ...owner, connected: false, views: owner.views.map(view => stale(view)), emptyUntil: 0 });
      for (const route of owner.destinations.values()) route.reachable = false;
    }
  }

  connectionLost(id: string): void {
    // This notification only fences the previous session. The authenticated roster decides
    // removal or rediscovery on every read and when the status batch drains.
    this.reconcilePeer(id, "disconnected");
  }

  private reconcile(): void {
    const peers = this.peers(this.owners.keys());
    for (const id of this.owners.keys()) {
      if (!peers.has(id)) this.reconcilePeer(id, undefined);
    }
    for (const [id, status] of peers) this.reconcilePeer(id, status);
  }

  async request<T>(id: string, request: unknown): Promise<T> {
    const previous = this.owners.get(id);
    try {
      return await this.rpc<T>(id, request);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (previous && this.owners.get(id) === previous
        && (code === "capability_denied" || code === "relay_not_authorized" || code === "method_not_found")) {
        this.owners.delete(id);
        this.index = undefined;
      }
      throw error;
    }
  }

  private async readOwner(id: string, owner: Owner, subject?: unknown, publicationKey?: string): Promise<CheckoutView[]> {
    const views: CheckoutView[] = [];
    const conditional = subject === undefined && publicationKey === undefined;
    const base = owner.views;
    const revisions = new Map<number, PageValidator>();
    if (conditional) this.revisions.set(views, revisions);
    const keys = new Set<string>();
    let generation: string | undefined;
    for (let offset = 0; offset < MAX_EXTERNAL_DOMAINS; offset += PAGE_SIZE) {
      const prior = conditional ? this.revisions.get(base)?.get(offset) : undefined;
      const page = object(await this.request(id, {
        operation: "catalog", offset, subject, ...(publicationKey ? { publicationKey, claimOnly: true } : {}),
        ...(conditional ? { ifRevision: prior?.revision ?? "" } : {}),
      }));
      const received = text(page.generation, "catalog generation");
      if (generation !== undefined && generation !== received) throw new Error("The checkout owner restarted during discovery.");
      generation = received;
      if (page.version !== 1 || typeof page.more !== "boolean" || this.owners.get(id) !== owner) break;
      if (page.unchanged === true) {
        if (!prior || received !== prior.generation || page.revision !== prior.revision
          || page.views !== undefined || page.more !== (base.length > offset + PAGE_SIZE)) break;
        revisions.set(offset, prior);
        for (const view of base.slice(offset, offset + PAGE_SIZE)) {
          if (keys.has(view.resource.resourceId)) throw new Error("Duplicate checkout catalog key.");
          keys.add(view.resource.resourceId);
          views.push(view);
        }
        if (!page.more) return views;
        continue;
      }
      if (!Array.isArray(page.views) || page.views.length > PAGE_SIZE || (page.more && page.views.length !== PAGE_SIZE)) break;
      if (typeof page.revision === "string" && /^[A-Za-z0-9_-]{43}$/.test(page.revision)) {
        revisions.set(offset, { generation: received, revision: page.revision });
      }
      if (!page.views.length) return views;
      // The headless owner loads the schema only when a peer sends resource rows.
      const { checkoutCatalogView } = await import("./checkout-catalog-view");
      if (this.owners.get(id) !== owner) throw new Error("Checkout owner connection changed during discovery.");
      for (const row of page.views) {
        const view = checkoutCatalogView.parse(row);
        const key = canonicalKey(view.resource.canonicalKey);
        if (view.resource.resourceId !== key || keys.has(key)
          || view.resource.authorityId !== view.authority.authorityId
          || view.authority.authorityId !== `checkout:${id}:${key}`) throw new Error("Invalid checkout catalog owner.");
        keys.add(key);
        views.push(view);
      }
      if (!page.more) return views;
    }
    throw new Error("Invalid checkout catalog page.");
  }

  private async readPeers(subject: unknown, scope: "all" | "new_connections" | { publicationKey: string }) {
    this.reconcile();
    const observation = ++this.observation;
    const results = new Map<Owner, CheckoutView[]>();
    const answered = new Set<Owner>();
    const now = this.now();
    const publicationKey = typeof scope === "object" ? scope.publicationKey : undefined;
    const pending = [...this.owners].filter(([, owner]) => owner.connected
      && (scope !== "new_connections" || owner.needsOperatorRead)
      && (publicationKey !== undefined || subject !== undefined || owner.emptyUntil <= now));
    const entries = pending.values();
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      for (const [id, owner] of entries) {
        if (this.owners.get(id) !== owner) continue;
        if (!subject && !publicationKey) owner.needsOperatorRead = false;
        try {
          results.set(owner, await this.readOwner(id, owner, subject, publicationKey));
          answered.add(owner);
        } catch {
          if (!publicationKey) results.set(owner, owner.views.map((view) => stale(view, !!subject)));
        }
      }
    }));
    return { pending, answered, results, observation };
  }

  /** Check the exact sessions that answered, synchronously with the caller's final authorization and install. */
  async probePublication(key: string): Promise<() => boolean> {
    const { pending, answered, results, observation } = await this.readPeers(undefined, { publicationKey: key });
    return () => {
      this.reconcile();
      if (pending.some(([id, owner]) => this.owners.get(id) !== owner || !answered.has(owner))
        || [...this.owners.values()].some((owner) => owner.connected && !answered.has(owner))) {
        throw new Error("Could not verify all connected checkout authorities.");
      }

      let claimed = false;
      for (const [id, owner] of pending) {
        // Older owners return full pages. A real claim blocks this attempt even
        // if a later background read has already replaced the display cache.
        const match = results.get(owner)?.find(view => view.resource.resourceId === key);
        if (match) claimed = true;
        if (observation < owner.observation) continue;
        if (match) {
          owner.destinations.set(key, destination(id, match));
          owner.emptyUntil = 0;
        } else if (!owner.destinations.delete(key)) continue;
        // Fence older full responses without replacing unrelated routes.
        owner.observation = observation;
        owner.views = owner.views.filter(view => view.resource.resourceId !== key);
        if (match) owner.views.push(match);
        this.index = undefined;
      }
      return claimed || this.cachedClaim(key);
    };
  }

  async refresh(subject?: unknown, scope: "all" | "new_connections" = "all"): Promise<Map<string, CheckoutRoute>> {
    const { answered, results, observation } = await this.readPeers(subject, scope);
    this.reconcile();
    for (const [id, owner] of this.owners) {
      const views = results.get(owner);
      if (!views || observation < owner.observation) continue;
      if (answered.has(owner)) {
        // Routing is identical for all viewers. Ownership and action gates belong to the viewer who asked.
        owner.destinations = new Map(views.map(view => [view.resource.resourceId, destination(id, view)]));
        owner.emptyUntil = views.length ? 0 : this.now() + EMPTY_CATALOG_TTL_MS;
      } else if (!subject) {
        for (const route of owner.destinations.values()) route.reachable = false;
      } else continue;
      owner.observation = observation;
      if (!subject) owner.views = views;
      else owner.views = owner.views.filter(view => owner.destinations.get(view.resource.resourceId)?.epoch === view.authority.epoch);
      this.index = undefined;
    }
    const index = this.routeIndex();
    if (!subject) return index.operator;
    const routes = new Map<string, CheckoutRoute>();
    for (const [id, owner] of this.owners) {
      for (const view of results.get(owner) ?? owner.views.map(item => stale(item, true))) {
        const key = view.resource.resourceId;
        const destination = index.destinations.get(key);
        if (destination?.owner === id && destination.epoch === view.authority.epoch) {
          routes.set(key, { owner: id, view: destination.reachable ? view : stale(view, true) });
        }
      }
    }
    return routes;
  }

  current(): Map<string, CheckoutRoute> {
    this.reconcile();
    return this.routeIndex().operator;
  }

  hasClaim(key: string): boolean {
    this.reconcile();
    return this.cachedClaim(key);
  }

  private cachedClaim(key: string): boolean {
    // A conflict between multiple owners has no route but still blocks publication.
    return [...this.owners.values()].some((owner) => owner.destinations.has(key));
  }

  destination(key: string): Destination | undefined {
    this.reconcile();
    return this.routeIndex().destinations.get(key);
  }

  private routeIndex() {
    if (this.index) return this.index;
    const destinations = new Map<string, Destination>();
    const operator = new Map<string, CheckoutRoute>();
    const conflicts = new Set<string>();
    for (const [id, owner] of this.owners) {
      for (const [key, route] of owner.destinations) {
        if (destinations.has(key)) conflicts.add(key);
        destinations.set(key, route);
      }
      for (const view of owner.views) operator.set(view.resource.resourceId, { owner: id, view });
    }
    for (const key of conflicts) {
      destinations.delete(key);
      operator.delete(key);
    }
    return this.index = { destinations, operator };
  }
}
