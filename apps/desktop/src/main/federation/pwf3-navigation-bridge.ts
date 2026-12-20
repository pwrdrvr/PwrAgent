import { navigationIpcFailure } from "../../shared/navigation-ipc-result";
import { DescribeRpc, type RelayDescribe } from "./pwf3-describe-rpc";
import type { DescribeRequest } from "../../shared/pwf3-navigation";
import { describe } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { failure } from "@pwragent/federation/pwf3/cbor";
import { projectCollection } from "../app-server/pwf3-collection-service";
import { EventStream } from "@pwragent/federation/pwf3-navigation/events";
import { CollectionRpc, connectOwnerRead, registeredProjection, type CollectionRoute, type RelayRead, type Read } from "@pwragent/federation/pwf3-navigation/rpc";
import { guardMutation, guardMutations, stampOrigin } from "@pwragent/federation/pwf3-navigation/origin";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { peerRow, readDelta, readPeer, type PeerDirectoryPublisher } from "@pwragent/federation/pwf3-navigation/directory";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { applyPeerDirDelta, type DirectorySnapshot } from "@pwragent/owner-core/pwf3-peer-dir-delta";
import { Pwf3PeerRole, Pwf3ProfileId as Profile, Pwf3CollectionId as Id, WireErrorCode, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import type { LiveCollections } from "../app-server/pwf3-live-collections";
import type { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { NavigationQueryError } from "../app-server/navigation-query-store";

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
  private readonly descriptions: DescribeRpc;
  private readonly rpc: CollectionRpc;
  private recovering?: Promise<void>;
  private unsubscribe?: () => void;
  directory?: DirectorySnapshot;

  constructor(private readonly session: Session, private readonly pool: Pick<NavigationQueryPool, "readCollection" | "readPwf3">,
    private readonly owner: LiveCollections, nextId: () => number, private readonly publisher?: PeerDirectoryPublisher,
    private readonly fullThreadAccess?: (sourceInstanceId?: string) => boolean, private readonly connectGrant?: () => number) {
    this.descriptions = new DescribeRpc(session, nextId);
    this.rpc = new CollectionRpc(nextId, connectGrant);
    this.events = new EventStream(session, async (request, signal) => {
      if (!session.peer) throw new Error("Unauthenticated navigation");
      return pool.readPwf3(session.peer, request, signal, async ({ signal: admitted }) => {
        const sources = await this.sources(request, admitted);
        return sources[request.collection_id](request.scope_params).seq;
      });
    });
    if (publisher) {
      this.unsubscribe = publisher.subscribe(payload => session.sendPeerDirDelta(payload));
    }
  }

  private async sources(request: CollectionRead, signal: AbortSignal) {
    const publisher = this.publisher;
    if (publisher && request.collection_id === Id.PEER_DIRECTORY) {
      const snapshot = directoryProjection(publisher);
      const projection = registeredProjection(request) ? { ...snapshot, epoch: publisher.epoch } : snapshot;
      return { ...this.owner.sources, [Id.PEER_DIRECTORY]: () => projection };
    }
    return this.owner.forRead(request, signal);
  }

  dispose() {
    this.descriptions.close();
    this.rpc.close(this.session.closeCode);
    this.unsubscribe?.();
  }

  private originAuthority(sourceInstanceId?: string) {
    const actor = sourceInstanceId || this.session.peer;
    return this.fullThreadAccess
      ? { fullThreadAccess: this.fullThreadAccess(sourceInstanceId), actor }
      : sourceInstanceId ? { actor } : undefined;
  }

  spawn<T extends object>(thread: T, sourceInstanceId?: string) {
    return stampOrigin(this.session, thread, this.originAuthority(sourceInstanceId));
  }

  guard(thread: { readonly link_origin?: string }, patch: object, sourceInstanceId?: string) {
    guardMutation(this.session, thread, patch, this.originAuthority(sourceInstanceId));
  }

  guardAll(origins: () => Iterable<string | undefined>, patch: object, sourceInstanceId?: string) {
    guardMutations(this.session, origins, patch, this.originAuthority(sourceInstanceId));
  }

  read(request: CollectionRead, budget: number, signal: AbortSignal, route?: CollectionRoute) {
    // The desktop IPC reader accepts scope bytes. It must never attest a
    // caller chosen by the renderer, even on a fully authorized peer link.
    if (connectOwnerRead(request)) return Promise.resolve(failure(WireErrorCode.ERR_SCOPE_DENIED));
    return this.rpc.read(this.session, request, budget, signal, route);
  }

  async readConnect(phone: Session, limit: number, cursor: Uint8Array | undefined, signal: AbortSignal, knownRev?: Uint8Array) {
    const link = this.session;
    const allowed = () => {
      phone.refresh();
      // ProductionPolicy already pushes narrowing to every live session.
      // Re-reading all on-disk pins per peer would make each page quadratic.
      return phone.authenticatedConnectIngress && phone.peerRole === Pwf3PeerRole.client
        && (phone.profiles?.get(Profile.NAVIGATION) ?? 0) >= 3 && (phone.profiles?.get(Profile.CONNECT) ?? 0) >= 2
        && (phone.receiveScopes & 3n) === 3n && !link.signal.aborted
        && (link.receiveScopes & link.peerReceiveScopes & 3n) === 3n && ((this.connectGrant?.() ?? 0) & 3) === 3;
    };
    if (!allowed() || !phone.peer || !link.peer) return failure(WireErrorCode.ERR_SCOPE_DENIED);
    const device = Buffer.from(phone.peer.slice("device-".length), "base64url");
    const result = await this.rpc.read(link, {
      collection_id: Id.THREAD_LIST, scope_params: tuple("connect-owner", "summary", link.peer, device),
      page_limit: limit, cursor,
      known_rev: !cursor && (link.profiles?.get(Profile.CONNECT) ?? 0) >= 3 ? knownRev : undefined,
    }, 5000, AbortSignal.any([signal, phone.signal]));
    // A cancelled upstream read leaves coverage incomplete. Only a lost
    // grant may turn the result into an authorization refusal.
    if (!allowed()) return failure(WireErrorCode.ERR_SCOPE_DENIED);
    return result.ok && signal.aborted ? failure(WireErrorCode.ERR_CANCELLED) : result;
  }

  describe(request: DescribeRequest, budget: number, signal: AbortSignal, route?: CollectionRoute) {
    return this.descriptions.read(request, budget, signal, route);
  }

  async serveDescription(peer: string | undefined, request: DescribeRequest, signal: AbortSignal, owner = this.owner) {
    if (!peer) return failure(WireErrorCode.ERR_SCOPE_DENIED);
    try {
      const value = await this.pool.readPwf3(peer,
        { collection_id: Id.THREAD_LIST, scope_params: encodeValue(describe, request) }, signal,
        ({ signal: admitted }) => owner.describe(request, admitted));
      owner.authorizeRead("thread.describe");
      return { ok: true as const, value };
    } catch (error) {
      if (error instanceof NavigationQueryError) return navigationIpcFailure(error);
      throw error;
    }
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal, relay?: RelayRead, relayDescribe?: RelayDescribe) {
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
    if (await this.descriptions.handle(frame, signal,
      request => this.serveDescription(this.session.peer, request, signal), relayDescribe)) return true;
    return this.rpc.handle(this.session, frame, signal, this.serve(this.session.peer), relay);
  }

  serve(peer: string | undefined, owner?: LiveCollections): Read {
    return async (request, abort, page) => {
      if (!peer) throw new Error("Unauthenticated navigation");
      try {
        const { result, encodedPage } = await this.pool.readPwf3(peer, request, abort, async ({ signal: admitted }) => {
          const sources = owner ? await owner.forRead(request, admitted) : await this.sources(request, admitted);
          admitted.throwIfAborted();
          let encodedPage: Uint8Array | undefined;
          const binding = connectOwnerRead(request)
            ? JSON.stringify([peer, Buffer.from(this.session.sessionBindingId!).toString("hex")]) : peer;
          const result = this.pool.readCollection(request, sources, binding, bytes => { encodedPage = bytes; });
          return { result, encodedPage };
        });
        (owner ?? this.owner).authorizeRead(request.collection_id);
        if (encodedPage) page(encodedPage);
        return result;
      } catch (error) {
        if (error instanceof NavigationQueryError && error.code === "navigation_busy") {
          return { ok: false, error: { code: WireErrorCode.ERR_OVERLOADED_BUSY, retryable: true, retry_after_ms: 100 } };
        }
        if (error instanceof NavigationQueryError) return navigationIpcFailure(error);
        throw error;
      }
    };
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
