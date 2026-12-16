import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { ownerProjection, type AuthorizedInventory } from "./pwf3-owner-projections";
import type { CollectionRead } from "@pwragent/shared/contracts/pwf3";
import type { CollectionSnapshot, CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { Pwf3CollectionId as Id, WireErrorCode, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { bindOwnerCollections, projectCollection, type OwnerCollections } from "./pwf3-collection-service";

// Each instance belongs to one authorized projection. Never fall back to local
// data when a peer has no projection or a thread leaves the authorized set.
export class LiveCollections {
  private readonly snapshots = new Map<string, CollectionSnapshot>();
  readonly sources: CollectionSources;

  private sequence = 0n;
  private readonly revisions = new Map<string, { revision: Uint8Array; seq: bigint }>();

  constructor(private readonly inventory?: AuthorizedInventory) {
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

  async forRead(request: CollectionRead, signal: AbortSignal): Promise<CollectionSources> {
    if (!this.inventory) return this.sources;
    const key = this.key(request.collection_id, request.scope_params);
    const snapshot = await ownerProjection(this.inventory, request, ++this.sequence, signal);
    signal.throwIfAborted();
    const old = this.revisions.get(key);
    if (old && Buffer.from(snapshot.revision).equals(old.revision)) snapshot.seq = old.seq;
    if (key.length <= 2048 && (!old || snapshot.seq >= old.seq)) {
      this.revisions.delete(key);
      this.revisions.set(key, { revision: snapshot.revision, seq: snapshot.seq });
      if (this.revisions.size > 512) this.revisions.delete(this.revisions.keys().next().value!);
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
