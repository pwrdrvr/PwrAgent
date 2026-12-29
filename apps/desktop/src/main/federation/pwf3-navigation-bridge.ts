import { responseMap, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { navigationIpcFailure } from "../../shared/navigation-ipc-result";
import { DescribeRpc, type RelayDescribe } from "./pwf3-describe-rpc";
import type { DescribeRequest } from "../../shared/pwf3-navigation";
import { describe } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { encodeCbor, encodeStreamedCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { projectCollection } from "../app-server/pwf3-collection-service";
import { EventStream } from "@pwragent/federation/pwf3-navigation/events";
import { CollectionRpc, connectOwnerRead, registeredProjection, type CollectionRoute, type RelayRead, type Read } from "@pwragent/federation/pwf3-navigation/rpc";
import { guardMutation, stampOrigin, threadAuthority } from "./pwf3-thread-authority";
import { peerRow, readDelta, readPeer, type PeerDirectoryPublisher } from "@pwragent/federation/pwf3-navigation/directory";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { acceptsPeerDirDelta, type DirectorySnapshot } from "@pwragent/owner-core/pwf3-peer-dir-delta";
import { Pwf3PeerRole, Pwf3ProfileId as Profile, Pwf3CollectionId as Id, WireErrorCode, type CollectionRead, type CollectionResponse } from "@pwragent/shared/contracts/pwf3";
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

export interface DirectoryBinding {
  canServe(): boolean;
  canReceive(): boolean;
  install(upserts: readonly PeerDirectoryEntry[], removes?: readonly string[]): void;
}

export class Pwf3NavigationBridge {
  readonly events: EventStream;
  private readonly descriptions: DescribeRpc;
  private readonly rpc: CollectionRpc;
  private recovering?: Promise<void>;
  private queuedBytes = 0;
  private queuedFrames = 0;
  private generation = 0;
  private recoveryLifetime = new AbortController();
  private readonly seeded = new AbortController();
  private receiving = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private interested = false;
  private pinned?: ReturnType<typeof projectCollection>;
  private disposed = false;
  private unsubscribe?: () => void;
  directory?: DirectorySnapshot;

  constructor(private readonly session: Session, private readonly pool: Pick<NavigationQueryPool, "readCollection" | "readPwf3">,
    private readonly owner: LiveCollections, nextId: () => number, private readonly publisher?: PeerDirectoryPublisher,
    private readonly fullThreadAccess?: (sourceInstanceId?: string) => boolean,
    private readonly binding?: DirectoryBinding,
    private readonly connectGrant?: () => number) {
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
      this.unsubscribe = publisher.subscribe(payload => {
        if (!this.binding || (this.interested && this.binding.canServe())) session.sendPeerDirDelta(payload);
      });
    }
  }

  get hasInterest() {
    return !this.binding || this.interested;
  }

  directoryReady() {
    this.seeded.abort();
  }

  /** Join only an already requested first snapshot, never start or retry one. */
  get pendingInitialDirectory() {
    return this.receiving && !this.directory ? this.recovering : undefined;
  }

  private async sources(request: CollectionRead, signal: AbortSignal) {
    const publisher = this.publisher;
    if (publisher && request.collection_id === Id.PEER_DIRECTORY) {
      // A read racing the first 100 ms flush must capture the seeded
      // projection. It cannot force a new publication or subscribe twice.
      if (this.binding && !this.seeded.signal.aborted) {
        const ready = AbortSignal.any([this.seeded.signal, signal, this.session.signal]);
        if (!ready.aborted) await new Promise<void>(resolve => {
          ready.addEventListener("abort", () => resolve(), { once: true });
        });
        signal.throwIfAborted();
        this.session.signal.throwIfAborted();
        if (this.disposed || !this.binding.canServe()) throw new Error("Directory interest retired");
      }
      // Keep the exact revision across continuation pages while later
      // control frames are already in flight.
      const snapshot = request.cursor && this.pinned ? this.pinned : directoryProjection(publisher);
      if (this.binding) {
        this.pinned = snapshot;
        if (!request.cursor && !signal.aborted) this.interested = true;
      }
      const projection = registeredProjection(request) ? { ...snapshot, epoch: publisher.epoch } : snapshot;
      return { ...this.owner.sources, [Id.PEER_DIRECTORY]: () => projection };
    }
    return this.owner.forRead(request, signal);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.retryTimer);
    this.recoveryLifetime.abort();
    this.seeded.abort();
    this.pinned = undefined;
    this.directory = undefined;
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

  authority(actor: string, inheritedOrigin?: string) {
    return this.threadAccess(actor, inheritedOrigin).threads;
  }

  threadAccess(actor: string, inheritedOrigin?: string) {
    // A matching origin can satisfy the thread fence even without turn control.
    // Resolve both decisions from the same live hop and viewer permissions.
    const canControl = this.fullThreadAccess?.(actor) ?? false;
    const threads = threadAuthority(this.session.peer, this.session.receiveScopes, {
      actor, inheritedOrigin, fullThreadAccess: canControl,
    });
    return { threads, canControl };
  }

  read(request: CollectionRead, budget: number, signal: AbortSignal, route?: CollectionRoute): ReturnType<CollectionRpc["read"]> {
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
      if (request.selection) owner.authorizeRead("thread.describe");
      const scope = request.selection && owner.selectionScope();
      const value = await this.pool.readPwf3(peer,
        { collection_id: Id.THREAD_LIST, scope_params: encodeValue(describe, request) }, signal,
        ({ signal: admitted }) => owner.describe(request, admitted),
        scope && { ...scope, thread: request.thread, stackLayers: request.selection?.collection?.name === "stackLayers" });
      signal.throwIfAborted();
      if (scope?.git && !owner.selectionScope().git) return failure(WireErrorCode.ERR_SCOPE_DENIED);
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
      if (this.binding && (!this.receiving || !this.binding.canReceive())) return true;
      if (this.queuedFrames >= 64 || frame.payload.length > 65536 || this.queuedBytes + frame.payload.length > 512 * 1024) {
        this.session.close(WireErrorCode.ERR_OVERLOADED_BUSY);
        return true;
      }
      const generation = this.generation;
      this.queuedFrames++;
      this.queuedBytes += frame.payload.length;
      try {
        await this.enqueue(async () => {
          if (generation !== this.generation || this.disposed || signal.aborted || this.binding && !this.binding.canReceive()) return;
          const delta = readDelta(frame.payload);
          const { baseSeq, newSeq, epoch, upserts, removes } = delta;
          const prior = this.directory;
          if (prior?.epoch === epoch && baseSeq < newSeq && newSeq <= prior.seq) return;
          if (!prior || !acceptsPeerDirDelta(prior, delta)) return this.resync(signal);
          // This bridge exclusively owns the replica. Validate the whole
          // edit before touching it, then advance its cursor synchronously.
          this.binding?.install(upserts, removes);
          const peers = prior.peers instanceof Map ? prior.peers : new Map(prior.peers);
          for (const id of removes) peers.delete(id);
          for (const row of upserts) peers.set(row.peerId, row);
          this.directory = { epoch, seq: newSeq, peers };
        });
      } finally {
        this.queuedFrames--;
        this.queuedBytes -= frame.payload.length;
      }
      return true;
    }
    if (await this.descriptions.handle(frame, signal,
      request => this.serveDescription(this.session.peer, request, signal), relayDescribe)) return true;
    return this.rpc.handle(this.session, frame, signal, this.serve(this.session.peer), relay);
  }

  // The registered lens head has one admitted, immutable projection. Only
  // cursors minted during this walk can select the next window. Check live
  // authority throughout and again after the pool releases the operation.
  private lensRange(request: CollectionRead, head: CollectionResponse, owner: LiveCollections,
    read: (request: CollectionRead) => ReturnType<NavigationQueryPool["readCollection"]>, signal: AbortSignal) {
    if (!request.known_range || head.kind === "Unchanged" || !head.next_cursor) return head;
    const pages: CollectionResponse[] = [];
    let cursor: Uint8Array | undefined = head.next_cursor;
    // RPC_OK map/key, key 11 and a short array header. Charge each child
    // once at its final nesting depth, never encode a growing prefix.
    let remaining = 256 * 1024 - 4 - encodeCbor(responseMap(head)).length;
    for (const { page_limit, baseline_token, range_rev } of request.known_range) {
      if (!cursor || remaining <= 0) break;
      signal.throwIfAborted();
      owner.authorizeRead(Id.THREAD_LIST);
      const next = read({ collection_id: Id.THREAD_LIST, scope_params: request.scope_params, cursor, page_limit,
        known_baseline: { baseline_token, range_rev } });
      if (!next.ok || next.value.kind === "Unchanged") break;
      const { metadata: _shared, ...page } = next.value;
      try {
        remaining -= encodeStreamedCbor(responseMap(page), remaining, 3).length;
      } catch (error) {
        if (error instanceof RangeError) break;
        throw error;
      }
      pages.push(page);
      cursor = page.next_cursor;
    }
    return pages.length ? { ...head, range_pages: pages } : head;
  }

  serve(peer: string | undefined, owner?: LiveCollections): Read {
    return async (request, abort, page) => {
      if (!peer) throw new Error("Unauthenticated navigation");
      try {
        // Routed collection reads use the caller-bound owner projection.
        // Only the immediate neighbor can subscribe to this Control log.
        const directory = !owner && request.collection_id === Id.PEER_DIRECTORY;
        if (directory && this.binding && !this.binding.canServe()) {
          return failure(WireErrorCode.ERR_SCOPE_DENIED);
        }

        if (request.collection_id === Id.THREAD_QUEUE) {
          const { result, encodedPage } = await (owner ?? this.owner).readQueue(this.pool, request, abort, peer);
          if (encodedPage) page(encodedPage);
          return result;
        }
        const { result, encodedPage } = await this.pool.readPwf3(peer, request, abort, async ({ signal: admitted }) => {
          const sources = owner ? await owner.forRead(request, admitted) : await this.sources(request, admitted);
          admitted.throwIfAborted();
          let encodedPage: Uint8Array | undefined;
          const binding = connectOwnerRead(request)
            ? JSON.stringify([peer, Buffer.from(this.session.sessionBindingId!).toString("hex")]) : peer;
          const authority = owner ?? this.owner;
          const projection = request.collection_id === Id.THREAD_LIST && request.scope_params instanceof Map
            && request.scope_params.get(1) === "lens" ? authority.selectionScope().projection : undefined;
          const result = this.pool.readCollection(request, sources, binding, bytes => { encodedPage = bytes; }, projection);
          if (result.ok && request.known_range) {
            const value = this.lensRange(request, result.value, authority,
              next => this.pool.readCollection(next, sources, binding, undefined, projection), admitted);
            // A pre-encoded single page cannot represent the appended range.
            if (value.range_pages) return { result: { ok: true as const, value } };
          }
          return { result, encodedPage };
        });
        if (directory && this.binding) {
          if (!this.binding.canServe()) return failure(WireErrorCode.ERR_SCOPE_DENIED);
          if (!result.ok || result.value.kind !== "Page" || !result.value.next_cursor) this.pinned = undefined;
        }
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

  private async enqueue(run: () => Promise<void>) {
    const work = (this.recovering ?? Promise.resolve()).then(run);
    this.recovering = work;
    try {
      await work;
    } finally {
      if (this.recovering === work) this.recovering = undefined;
    }
  }

  retireDirectory() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.generation++;
    this.recoveryLifetime.abort();
    this.recoveryLifetime = new AbortController();
    this.receiving = false;
    this.directory = undefined;
  }

  startDirectory() {
    if (this.receiving || this.retryTimer || this.disposed || !this.binding?.canReceive()) return;
    this.requestDirectory(false);
  }

  private requestDirectory(probe: boolean) {
    this.receiving = true;
    const generation = this.generation;
    void this.enqueue(() => this.resync(this.session.directorySignal, generation, probe)).catch(() => {
      if (generation === this.generation && !this.disposed) this.session.close();
    });
  }

  private async resync(parent: AbortSignal, generation = this.generation, probe = false) {
    const signal = AbortSignal.any([parent, this.recoveryLifetime.signal]);
    const peers = new Map<string, PeerDirectoryEntry>();
    let cursor: Uint8Array | undefined;
    let sequence: bigint | undefined;
    let epoch: bigint | undefined;
    const deadline = performance.now() + 5000;
    let retries = 0;
    for (let index = 0; index < 256;) {
      if (generation !== this.generation || signal.aborted || this.disposed || this.binding && !this.binding.canReceive()) return;
      const result = await this.read({ collection_id: Id.PEER_DIRECTORY, scope_params: tuple("visible"), cursor, page_limit: 200 },
        Math.ceil(deadline - performance.now()), signal);
      if (generation !== this.generation || signal.aborted || this.disposed || this.binding && !this.binding.canReceive()) return;
      if (!result.ok && result.error.retryable && result.error.code !== WireErrorCode.ERR_SCOPE_DENIED) {
        // A busy peer should only stall this interest. Retry the same
        // cursor within the original snapshot deadline, including on gaps.
        const delay = Math.max(1, result.error.retry_after_ms ?? 100);
        if (!probe && retries++ < 3 && performance.now() + delay < deadline) {
          await new Promise<void>(resolve => {
            const finish = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, delay);
            signal.addEventListener("abort", finish, { once: true });
          });
          continue;
        }
      }
      if (!result.ok && (result.error.code === WireErrorCode.ERR_SCOPE_DENIED || result.error.retryable)) {
        if (this.directory) this.binding?.install([]);
        this.retireDirectory();
        // Invalidate queued deltas from the failed capture. A busy gateway
        // may never publish another change, so allow one fresh snapshot per
        // cooldown, without repeating the initial burst of retries.
        if (result.error.code !== WireErrorCode.ERR_SCOPE_DENIED && this.binding?.canReceive()) {
          const delay = Math.min(2_147_483_647, Math.max(15_000, result.error.retry_after_ms ?? 0));
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (!this.disposed && !this.session.directorySignal.aborted && this.binding?.canReceive()) {
              this.requestDirectory(true);
            }
          }, delay);
        }
        return;
      }
      if (!result.ok || result.value.kind !== "Page") throw new Error("Directory snapshot unavailable");
      const page = result.value;
      if (page.resume_epoch === undefined || sequence !== undefined && (sequence !== page.resume_seq || epoch !== page.resume_epoch)) {
        throw new Error("Inconsistent directory snapshot");
      }
      sequence = page.resume_seq;
      epoch = page.resume_epoch;
      for (const item of page.items) {
        const peer = readPeer(item);
        if (peers.has(peer.peerId)) throw new Error("Duplicate directory identity");
        peers.set(peer.peerId, peer);
      }
      index++;
      cursor = page.next_cursor;
      if (!cursor) {
        this.binding?.install([...peers.values()]);
        this.directory = { epoch, seq: sequence, peers };
        return;
      }
    }
    throw new Error("Directory snapshot exceeds page budget");
  }
}
