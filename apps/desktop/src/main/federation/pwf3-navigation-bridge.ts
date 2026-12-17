import { DescribeRpc, type RelayDescribe } from "./pwf3-describe-rpc";
import type { DescribeRequest } from "../../shared/pwf3-navigation";
import { describe } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { listSelector } from "../app-server/pwf3-owner-projections";
import { body, readRequest, record, responseMap, uint } from "@pwragent/federation/pwf3-navigation/wire";
import { denied } from "@pwragent/federation/pwf3-navigation/policy";
import { failure } from "@pwragent/federation/pwf3/cbor";
import { projectCollection } from "../app-server/pwf3-collection-service";
import { EventStream } from "@pwragent/federation/pwf3-navigation/events";
import { CollectionRpc, type CollectionRoute, type RelayRead, type Read } from "@pwragent/federation/pwf3-navigation/rpc";
import { guardMutation, stampOrigin } from "@pwragent/federation/pwf3-navigation/origin";
import { peerRow, readDelta, readPeer, type PeerDirectoryPublisher } from "@pwragent/federation/pwf3-navigation/directory";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { applyPeerDirDelta, type DirectorySnapshot } from "@pwragent/owner-core/pwf3-peer-dir-delta";
import { Pwf3CollectionId as Id, WireErrorCode, wireRetryable, type CollectionRead, type CollectionResponse, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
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
    private readonly owner: LiveCollections, nextId: () => number, private readonly publisher?: PeerDirectoryPublisher) {
    this.descriptions = new DescribeRpc(session, nextId);
    this.rpc = new CollectionRpc(nextId);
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
      return { ...this.owner.sources, [Id.PEER_DIRECTORY]: () => directoryProjection(publisher) };
    }
    return this.owner.forRead(request, signal);
  }

  dispose() {
    this.descriptions.close();
    this.rpc.close(this.session.closeCode);
    this.unsubscribe?.();
  }

  spawn<T extends object>(thread: T) {
    return stampOrigin(this.session, thread);
  }

  guard(thread: { readonly link_origin?: string }, patch: object) {
    guardMutation(this.session, thread, patch);
  }

  read(request: CollectionRead, budget: number, signal: AbortSignal, route?: CollectionRoute) {
    return this.rpc.read(this.session, request, budget, signal, route);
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
      return { ok: true as const, value };
    } catch (error) {
      if (error instanceof NavigationQueryError && error.code === "navigation_busy") return failure(WireErrorCode.ERR_OVERLOADED_BUSY);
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
    if (frame.lane === 2 && frame.frameType === 1 && await this.scopedList(frame, signal, relay)) return true;
    return this.rpc.handle(this.session, frame, signal, this.serve(this.session.peer), relay);
  }

  // The original CollectionRpc accepts only null inventory scopes. Admit
  // registered list selectors here, before the unscoped dispatch.
  private async scopedList(frame: Pwf3Frame, signal: AbortSignal, relay?: RelayRead) {
    const envelope = body(frame.payload);
    const routed = envelope.get(1) === "relay.collection.read";
    if (!routed && envelope.get(1) !== "collection.read") return false;
    const params = envelope.get(3);
    if (!(params instanceof Map) || params.get(1) !== Id.THREAD_LIST || params.get(2) === null) return false;
    let result: Pwf3IpcResult<CollectionResponse>;
    let page: Uint8Array | undefined;
    try {
      const request = readRequest(params);
      listSelector(request.scope_params);
      const code = denied(this.session, Id.THREAD_LIST);
      const capture = (bytes: Uint8Array) => { page = bytes; };
      const target = params.get(9);
      const path = params.get(10);
      if (code) result = failure(code);
      else if (request.known_baseline || [...record(params).keys()].some(k => k > (routed ? 10 : 8))) {
        result = failure(WireErrorCode.ERR_INVALID_REQUEST);
      } else if (!routed) result = await this.serve(this.session.peer)(request, signal, capture);
      else if (relay && typeof target === "string" && target && Array.isArray(path)
        && path.length > 0 && path.length <= 8 && path.every(p => typeof p === "string" && p.length > 0)) {
        result = await relay({ target, path }, uint(envelope.get(2)), request, signal, capture);
      } else result = failure(WireErrorCode.ERR_INVALID_REQUEST);
      const revoked = denied(this.session, Id.THREAD_LIST);
      if (revoked) result = failure(revoked);
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "number"
        && Object.hasOwn(wireRetryable, error.code) ? error.code as WireErrorCode : undefined;
      result = failure(code ?? (error instanceof RangeError ? WireErrorCode.ERR_INVALID_REQUEST : WireErrorCode.ERR_INTERNAL));
    }
    if (!signal.aborted) {
      this.session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: result.ok ? 2 : 3,
        payload: !result.ok ? encodeWireError(result.error)
          : page && result.value.kind === "Page" ? Buffer.concat([Buffer.from([0xa1, 1]), page])
          : fields(responseMap(result.value)) });
    }
    return true;
  }

  serve(peer: string | undefined, owner?: LiveCollections): Read {
    return async (request, abort, page) => {
      if (!peer) throw new Error("Unauthenticated navigation");
      try {
        const { result, encodedPage } = await this.pool.readPwf3(peer, request, abort, async ({ signal: admitted }) => {
          const sources = owner ? await owner.forRead(request, admitted) : await this.sources(request, admitted);
          admitted.throwIfAborted();
          let encodedPage: Uint8Array | undefined;
          const result = this.pool.readCollection(request, sources, peer, bytes => { encodedPage = bytes; });
          return { result, encodedPage };
        });
        if (encodedPage) page(encodedPage);
        return result;
      } catch (error) {
        if (error instanceof NavigationQueryError && error.code === "navigation_busy") {
          return { ok: false, error: { code: WireErrorCode.ERR_OVERLOADED_BUSY, retryable: true, retry_after_ms: 100 } };
        }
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
