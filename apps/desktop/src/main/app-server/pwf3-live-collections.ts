import type { NavigationQueryPool } from "./navigation-query-pool";
import { registeredProjection } from "@pwragent/federation/pwf3-navigation/rpc";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { randomBytes } from "node:crypto";
import type { DescribeRequest } from "../../shared/pwf3-navigation";
import { describeThread, ownerProjection, type AuthorizedInventory } from "./pwf3-owner-projections";
import type { CollectionRead } from "@pwragent/shared/contracts/pwf3";
import type { CollectionSnapshot, CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { Pwf3CollectionId as Id, WireErrorCode, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { bindOwnerCollections, projectCollection, type OwnerCollections } from "./pwf3-collection-service";

// Share only revision metadata across requests. A relay session has one
// bounded cache, keyed by authenticated origin as well as collection scope.
export class CollectionRevisions {
  readonly epoch = randomBytes(8).readBigUInt64BE();
  sequence = 0n;
  readonly entries = new Map<string, { revision: Uint8Array; seq: bigint }>();
}

// Each instance belongs to one authorized projection. Never fall back to local
// data when a peer has no projection or a thread leaves the authorized set.
export class LiveCollections {
  private static nextProjection = 0;
  private readonly projection = ++LiveCollections.nextProjection;

  selectionScope() {
    return { projection: this.projection, git: this.inventory?.gitAllowed?.() ?? true };
  }

  private queueScope(request: CollectionRead) {
    if (request.collection_id !== Id.THREAD_QUEUE) return;
    this.authorizeRead(Id.THREAD_QUEUE);
    const scope = request.scope_params;
    if (!(scope instanceof Map)) return;
    const key = scope.get(1) instanceof Map ? scope.get(1) : scope;
    if (!(key instanceof Map)) return;
    const threadId = key.get(1);
    const backend = key.get(2);
    if (typeof threadId !== "string" || typeof backend !== "string") return;
    return { ...this.selectionScope(), thread: { backend, threadId }, stackLayers: false, queue: true };
  }

  async readQueue(pool: Pick<NavigationQueryPool, "readCollection" | "readPwf3">,
    request: CollectionRead, signal: AbortSignal, peer?: string) {
    const scope = this.queueScope(request);
    const page = await pool.readPwf3(peer, request, signal, async ({ signal: admitted }) => {
      // Let a burst split across carrier dispatch batches join before observing
      // the FIFO. Never cache a completed initial read.
      if (peer !== undefined) await new Promise<void>(resolve => setImmediate(resolve));
      admitted.throwIfAborted();
      this.authorizeRead(request.collection_id);
      const sources = await this.forRead(request, admitted);
      admitted.throwIfAborted();
      let encodedPage: Uint8Array | undefined;
      const result = pool.readCollection(request, sources, peer, bytes => { encodedPage = bytes; }, this.projection);
      return { result, encodedPage };
    }, scope);
    signal.throwIfAborted();
    this.authorizeRead(request.collection_id);
    return page;
  }

  private readonly snapshots = new Map<string, CollectionSnapshot>();
  readonly sources: CollectionSources;

  constructor(private readonly inventory?: AuthorizedInventory,
    private readonly revisions = new CollectionRevisions(), private readonly origin = "") {
    const owner = {} as OwnerCollections;
    for (const name of Object.keys(Id) as (keyof typeof Id)[]) {
      owner[name] = scope => {
        const snapshot = this.snapshots.get(this.key(Id[name], scope));
        if (!snapshot) throw Object.assign(new Error("Collection unavailable"), { code: WireErrorCode.ERR_SCOPE_DENIED });
        return snapshot;
      };
    }
    this.sources = bindOwnerCollections(owner);
  }

  // Access may change while a rank read or an admitted pool operation waits.
  authorizeRead(id: Id | "thread.describe") {
    if (id === "thread.describe" && this.inventory?.authorizeDescription) this.inventory.authorizeDescription();
    else if (id !== Id.PEER_DIRECTORY) this.inventory?.authorizeNavigation?.();
    if (id === Id.THREAD_QUEUE || id === "thread.describe") {
      this.inventory?.authorizeDetail?.();
      this.inventory?.authorizeSelection?.();
    }
  }

  async describe(request: DescribeRequest, signal: AbortSignal) {
    if (!this.inventory) throw Object.assign(new Error("No authorized inventory"), { code: WireErrorCode.ERR_SCOPE_DENIED });
    const result = await describeThread(this.inventory, request, { epoch: this.revisions.epoch, seq: ++this.revisions.sequence }, signal);
    signal.throwIfAborted();
    this.authorizeRead("thread.describe");
    return result;
  }

  async forRead(request: CollectionRead, signal: AbortSignal): Promise<CollectionSources> {
    if (!this.inventory) return this.sources;
    const key = JSON.stringify([this.origin, this.key(request.collection_id, request.scope_params)]);
    const snapshot = await ownerProjection(this.inventory, request, ++this.revisions.sequence, signal);
    signal.throwIfAborted();
    this.authorizeRead(request.collection_id);
    if (registeredProjection(request)) snapshot.epoch = this.revisions.epoch;
    const revisions = this.revisions.entries;
    const old = revisions.get(key);
    if (old && Buffer.from(snapshot.revision).equals(old.revision)) snapshot.seq = old.seq;
    if (key.length <= 2048 && (!old || snapshot.seq >= old.seq)) {
      revisions.delete(key);
      revisions.set(key, { revision: snapshot.revision, seq: snapshot.seq });
      if (revisions.size > 512) revisions.delete(revisions.keys().next().value!);
    }
    return { ...this.sources, [request.collection_id]: () => snapshot };
  }

  private key(id: Id, scope: DetCbor) {
    return encodeCbor([id, scope]).toString("base64");
  }

  publish(id: Id, scope: DetCbor, snapshot: CollectionSnapshot) {
    const key = this.key(id, scope);
    const old = this.snapshots.get(key);
    if (old && snapshot.seq <= old.seq) return false;
    this.snapshots.set(key, snapshot);
    return true;
  }

  replace(id: Id, scope: DetCbor, rows: readonly DetCbor[], seq: bigint, anchors?: ReadonlyMap<string, number>) {
    return this.publish(id, scope, projectCollection(structuredClone(rows), seq, anchors && new Map(anchors)));
  }

  revoke(id: Id, scope: DetCbor) {
    this.snapshots.delete(this.key(id, scope));
  }
}
