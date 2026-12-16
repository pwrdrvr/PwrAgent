import { projectCollection } from "../app-server/pwf3-collection-service";
import { EventStream } from "@pwragent/federation/pwf3-navigation/events";
import { CollectionRpc } from "@pwragent/federation/pwf3-navigation/rpc";
import { guardMutation, stampOrigin } from "@pwragent/federation/pwf3-navigation/origin";
import { peerRow, readDelta, readPeer, type PeerDirectoryPublisher } from "@pwragent/federation/pwf3-navigation/directory";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { applyPeerDirDelta, type DirectorySnapshot } from "@pwragent/owner-core/pwf3-peer-dir-delta";
import { Pwf3CollectionId as Id, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import type { LiveCollections } from "../app-server/pwf3-live-collections";
import type { NavigationQueryPool } from "../app-server/navigation-query-pool";

// A publisher represents one visibility cohort. Share its immutable projection
// across subscribers without altering any other bridge's owner providers.
const directories = new WeakMap<PeerDirectoryPublisher, ReturnType<typeof projectCollection>>();

function directoryProjection(publisher: PeerDirectoryPublisher) {
  const prior = directories.get(publisher);
  if (prior && prior.seq === publisher.currentSeq) return prior;
  const snapshot = publisher.snapshot();
  const projection = projectCollection(Array.from(snapshot.peers.values(), peerRow), snapshot.seq);
  directories.set(publisher, projection);
  return projection;
}

export class Pwf3NavigationBridge {
  readonly events: EventStream;
  private readonly rpc: CollectionRpc;
  private recovering?: Promise<void>;
  private unsubscribe?: () => void;
  directory?: DirectorySnapshot;

  constructor(private readonly session: Session, private readonly pool: Pick<NavigationQueryPool, "readCollection">,
    private readonly owner: LiveCollections, nextId: () => number, private readonly publisher?: PeerDirectoryPublisher) {
    this.rpc = new CollectionRpc(nextId);
    this.events = new EventStream(session, async (request, signal) => {
      const sources = await this.sources(request, signal);
      return sources[request.collection_id](request.scope_params).seq;
    });
    if (publisher) {
      this.unsubscribe = publisher.subscribe(payload => {
        session.sendPeerDirDelta(payload);
        this.events.publishCollection(Id.PEER_DIRECTORY, publisher.currentSeq, [payload]);
      });
    }
  }

  private async sources(request: CollectionRead, signal: AbortSignal) {
    const publisher = this.publisher;
    if (publisher && request.collection_id === Id.PEER_DIRECTORY) {
      return { ...this.owner.sources, [Id.PEER_DIRECTORY]: () => directoryProjection(publisher) };
    }
    return this.owner.forRead(request, signal);
  }

  dispose() {
    this.unsubscribe?.();
  }

  spawn<T extends object>(thread: T) {
    return stampOrigin(this.session, thread);
  }

  guard(thread: { readonly link_origin?: string }, patch: object) {
    guardMutation(this.session, thread, patch);
  }

  read(request: CollectionRead, budget: number, signal: AbortSignal) {
    return this.rpc.read(this.session, request, budget, signal);
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal) {
    if (frame.lane === 3) {
      await this.events.handle(frame, signal);
      return true;
    }
    if (frame.lane === 1 && frame.frameType === 8) {
      const delta = readDelta(frame.payload);
      const apply = async () => {
        if (signal.aborted) return;
        if (this.directory?.epoch === delta.epoch && this.directory.seq >= delta.newSeq) return;
        const result = this.directory && applyPeerDirDelta(this.directory, delta);
        if (result?.kind === "applied") this.directory = result.snapshot;
        else await this.resync(delta.epoch, signal);
      };
      const work = (this.recovering ?? Promise.resolve()).then(apply);
      this.recovering = work;
      try {
        await work;
      } finally {
        if (this.recovering === work) this.recovering = undefined;
      }
      return true;
    }
    return this.rpc.handle(this.session, frame, signal, async (request, abort, page) => {
      const sources = await this.sources(request, abort);
      abort.throwIfAborted();
      if (!this.session.peer) throw new Error("Unauthenticated navigation");
      return this.pool.readCollection(request, sources, this.session.peer, page);
    });
  }

  private async resync(epoch: bigint, signal: AbortSignal) {
    this.directory = undefined;
    const peers = new Map();
    let cursor: Uint8Array | undefined;
    let sequence: bigint | undefined;
    const deadline = performance.now() + 5000;
    do {
      const result = await this.read({ collection_id: Id.PEER_DIRECTORY, scope_params: null, cursor, page_limit: 200 },
        Math.ceil(deadline - performance.now()), signal);
      if (!result.ok || result.value.kind !== "Page" || signal.aborted) return;
      const page = result.value;
      if (sequence !== undefined && sequence !== page.resume_seq) return;
      sequence = page.resume_seq;
      for (const item of page.items) {
        const peer = readPeer(item);
        peers.set(peer.peerId, peer);
      }
      cursor = page.next_cursor;
    } while (cursor);
    this.directory = { epoch, seq: sequence, peers };
  }
}
