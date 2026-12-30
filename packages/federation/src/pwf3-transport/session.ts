import {
  PWF3_CORE_FEATURE_MASK, PWF3_HEADER_BYTES, PWF3_REKEY_RECORDS, Pwf3CollectionId as Id, Pwf3CoreFeature, Pwf3Flag, Pwf3FrameType,
  Pwf3ProfileId as Profile, WireErrorCode as E, wireRetryable, type DetCbor,
} from "@pwragent/shared/contracts/pwf3";
import { PeerRole, route as routeSchema, sessionRole, wireError } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { NativeSubscriptions, subscriptionReset } from "./subscriptions";
import { decodeNativeRequest, decodeNativeResponse, registeredMethod, type NativeCall, type NativeRoute } from "./native-rpc";
import * as crypto from "../pwf3-crypto/index";
import { decodeCbor, DOMAIN_READ_CHUNK_BYTES, encodeCbor, MAX_STREAMED_CBOR_BYTES } from "../pwf3/cbor";
import { Pwf3Codec, decodeWireError, encodeWireError, type Pwf3Frame } from "../pwf3/codec";
import { collectionRule } from "../pwf3-navigation/policy";
import type { FederationIngress } from "../ingress";
import { ConsumedCredit, Credit, flow, Mux, protocol, receivePauseBytes, reverseRelay, unwrap } from "./mux";

type Keys = ReturnType<ReturnType<typeof crypto.initiate>["accept"]>["session"];
export interface Port {
  write(bytes: Buffer, done: () => void): void;
  /** Present when the carrier authenticates the peer and encrypts frames itself. */
  frames?: FramePort;
  /** Frames cross the Connect service's relay instead of a socket between the two peers. */
  relayed?: true;
  /** The socket an incoming session arrived on. */
  ingress?: FederationIngress;
  pause(): void;
  resume(): void;
  close(code: E): void;
}

/** Independent ordered streams, one per lane. A blocked lane must not stop another. */
export interface FramePort {
  writable(lane: number): boolean;
  write(bytes: Buffer, frame: Pwf3Frame, method?: string): void;
  /** The network path in use now, without addresses. */
  path?(): CarrierPath | undefined;
}

export interface CarrierPath {
  kind: "direct-lan" | "direct-wan" | "turn-udp";
  /** The direct path leaves through a VPN tunnel interface. */
  vpn?: boolean;
  rttMs: number;
  changes: number;
}

/** Result of a carrier handshake that proved the peer's pinned identity. */
export interface Established {
  initiator: boolean;
  peer: crypto.Peer;
  features: bigint;
  profiles: ReadonlyMap<number, number>;
  scopes: bigint;
  sessionBindingId: Buffer<ArrayBuffer>;
}

export interface FrameMeta {
  uncompressedBytes?: number;
  compressed?: boolean;
  method?: string;
  error?: E;
  latencyMs?: number;
  routed?: boolean;
}

// Only transport metadata crosses this boundary. No payload or endpoint identifiers.
// Bytes count the encoded frame before record sealing, excluding network overhead.
export interface FrameObserver {
  selected(method: string, routed?: boolean): void;
  sent(lane: number, frameType: number, bytes: number, method?: string, meta?: FrameMeta): void;
  received(lane: number, frameType: number, bytes: number, error?: E, meta?: FrameMeta): void;
}

export interface Options extends crypto.Negotiation {
  identity: crypto.Identity;
  role?: PeerRole;
  /** Restrict registered inbound operations to the installed application delegates. */
  supportsNative?: (method: string) => boolean;
  /** Only a route-aware desktop handler may accept key 5 on navigation reads. */
  routedNavigation?: boolean;
  /**
   * Local evidence that this carrier may serve one of the gateway's phones: a
   * direct Access-verified socket, or a PwrDrvr Connect session whose device an
   * approved phone key vouched for. Never a peer declaration.
   */
  verifiedConnectIngress?: boolean;
  /** Desktop direct streams use the same opener parity as relay bindings. */
  directionalStreams?: boolean;
  /** Separate ceiling for reverse calls into the initiator. Defaults to no access. */
  receiveScopes?: bigint;
  /** Throws while this host cannot say whom it accepts. */
  pins(): readonly crypto.Pin[];
  observePairing?: (peer: crypto.Peer) => void;
  now(): number;
  ready?(session: Session): void;
  handle(frame: Pwf3Frame, signal: AbortSignal, session: Session): Promise<void>;
}

export function fields(...values: DetCbor[]) {
  return encodeCbor(new Map(values.map((value, index) => [index + 1, value])));
}

function control(frameType: number, ...values: DetCbor[]): Pwf3Frame {
  return { lane: 1, flags: 0, streamId: 0, frameType, payload: fields(...values) };
}

function body(frame: Pwf3Frame): Map<number, DetCbor> {
  const map = unwrap(decodeCbor(frame.payload));
  if (!(map instanceof Map)) throw protocol;
  return map;
}

function uint(value: DetCbor | undefined) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff) throw protocol;
  return value;
}

const methods = new Map<string, readonly [bigint, number, number]>([
  ["navigation.read", [1n, 1, 1]],
  ["collection.subscribe", [1n, 1, 1]],
  ["thread.interrupt", [4n, 2, 1]],
]);

function rpcRule(method: DetCbor | undefined, params: DetCbor | undefined) {
  const base = typeof method === "string" ? methods.get(method) : undefined;
  if (!base || !(params instanceof Map) || (method !== "navigation.read" && method !== "collection.subscribe")) return base;
  const collection = collectionRule(params.get(1));
  return collection ? [collection[0], collection[1], 1] as const : base;
}

function boundMethodLabel(value: unknown): string {
  return typeof value === "string" && (methods.has(value) || registeredMethod(value)) ? value : "other";
}

function uncompressedFrameSize(frame: Pwf3Frame): number {
  return PWF3_HEADER_BYTES + (frame.route ? frame.route.length : 0) + frame.payload.length;
}

function extractSubResetError(payload: Uint8Array): E | undefined {
  const decoded = decodeCbor(payload);
  if (!decoded.ok || !(decoded.value instanceof Map)) return undefined;
  const code = decoded.value.get(3);
  return typeof code === "number" && Number.isInteger(code) ? (code as E) : undefined;
}

const blobScope = 512n;
// The mux recognizes reverse relay IDs. Keep reverse direct bindings in a
// separate internal mask so dropping the forward grant leaves them intact.
const reverseMaskShift = 16n;

function isPublication({ lane, frameType }: Pwf3Frame) {
  return lane === 3 && (frameType === Pwf3FrameType.EventStream.SUB_ACK
    || frameType === Pwf3FrameType.EventStream.EVENT_BATCH);
}

function dataScope({ lane, frameType }: Pwf3Frame) {
  if (lane === 4 && frameType === Pwf3FrameType.RealtimeIo.CONNECT) return 0n;
  if (lane === 4) return frameType <= 2 || frameType === 6 ? 64n : 128n;
  if (lane === 5) return blobScope;
  return lane === 3 || (lane === 1 && frameType === 8) ? 1n : 0n;
}

function budget(frame: Pwf3Frame, elapsed: number) {
  const map = body(frame);
  const spent = Math.ceil(elapsed);
  const left = uint(map.get(2)) - spent;
  if (spent <= 0) {
    return { left, changed: false, method: map.get(1), frame };
  }
  map.set(2, Math.max(left, 0));
  return { left, changed: true, method: map.get(1), frame: { ...frame, payload: encodeCbor(map) } };
}

type StreamedReplyState = { chunks: number; bytes: number };

function responseValid(call: NativeCall, frame: Pwf3Frame, state?: { streamed?: StreamedReplyState }) {
  const result = decodeCbor(frame.payload);
  if (!result.ok || !(result.value instanceof Map)) return false;
  const map = result.value;
  if (frame.frameType === 3) {
    try {
      decodeValue(wireError, map);
      return true;
    } catch {
      return false;
    }
  }
  if (call.method === "domain.read") {
    if (frame.frameType === 5) {
      if (map.size !== 2 || !map.has(1) || !map.has(2)) return false;
      const seq = map.get(1);
      const chunk = map.get(2);
      const expectedSeq = state?.streamed?.chunks ?? 0;
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq !== expectedSeq) return false;
      if (!(chunk instanceof Uint8Array) || chunk.length === 0 || chunk.length > DOMAIN_READ_CHUNK_BYTES) return false;
      const nextBytes = (state?.streamed?.bytes ?? 0) + chunk.length;
      if (nextBytes > MAX_STREAMED_CBOR_BYTES) return false;
      if (state) state.streamed = { chunks: expectedSeq + 1, bytes: nextBytes };
      return true;
    }
    if (state?.streamed) {
      if (map.size !== 3 || !map.has(1) || !map.has(2) || !map.has(3)) return false;
      const digest = map.get(3);
      return map.get(1) === state.streamed.chunks
        && map.get(2) === state.streamed.bytes
        && digest instanceof Uint8Array && digest.length === 32;
    }
    if (map.size !== 1 || !map.has(1)) return false;
    return decodeNativeResponse(call, map.get(1)!, false).ok;
  }
  const stream = frame.frameType === 5;
  const key = stream ? 2 : 1;
  if (map.size !== key || !map.has(key)) return false;
  const seq = map.get(1);
  if (stream && (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0 || seq > 0xffffffff)) return false;
  return decodeNativeResponse(call, map.get(key)!, stream).ok;
}

export class Session {
  private client?: ReturnType<typeof crypto.initiate>;
  private server?: ReturnType<typeof crypto.respond>;
  private keys?: Pick<Keys, "peer" | "scopes" | "profiles" | "sessionBindingId" | "zeroize">;
  private readonly initiator: boolean;
  private tx?: crypto.RecordCipher;
  private rx?: crypto.RecordCipher;
  private frameTime = 0;
  private txEpoch = 0;
  private rxEpoch = 0;
  private expected = 0n;
  private partial?: { parts: Buffer[]; remaining: number };
  private readonly codec = { zstd: false, compress: true };
  private mux = new Mux(this.codec);
  private lastRequestId = 0;
  private allocatedId = 0;
  private observer?: FrameObserver;
  // WINDOW_UPDATE returns encoded bytes, which can span multiple writes.
  // Keep only boundaries and callbacks, never the output buffers.
  private readonly realtimeCredit = new Map<number, Set<{ remaining: number; done?: () => void }>>();

  observeFrames(observer: FrameObserver) {
    // A diagnostic sink can disappear mid-session. Detach it on the first
    // failure without disrupting dispatch, delivery credit or writer progress.
    this.observer = {
      selected: (method, routed) => {
        try { observer.selected(method, routed); } catch { this.observer = undefined; }
      },
      sent: (lane, type, size, method, meta) => {
        try { observer.sent(lane, type, size, method, meta); } catch { this.observer = undefined; }
      },
      received: (lane, type, size, error, meta) => {
        try { observer.received(lane, type, size, error, meta); } catch { this.observer = undefined; }
      },
    };
  }

  private carrierSignal?: (attempt: number, payload: Uint8Array) => void;

  /** Setup messages for a second carrier to the same peer. An empty payload ends an attempt. */
  onCarrierSignal(receive: (attempt: number, payload: Uint8Array) => void) {
    this.carrierSignal = receive;
  }

  sendCarrierSignal(attempt: number, payload: Uint8Array) {
    if (this.selected & Pwf3CoreFeature.CORE_CARRIER_UPGRADE) {
      this.send(control(Pwf3FrameType.Control.CARRIER_SIGNAL, attempt, payload));
    }
  }

  /** No call, transfer or relayed stream would notice this session ending. */
  get idle() {
    return !this.pendingRpc.size && !this.running.size && !this.bulk.size && !this.relayLifetimes.size
      && !this.pending && !this.writing && this.mux.idle;
  }

  private frozen = false;
  private readonly held: (() => void)[] = [];

  /**
   * Another carrier may replace this idle session at any moment. Start nothing
   * that could not finish: queue new work from both sides until `thaw`. If the
   * session closes instead, that work never ran. Control frames still flow.
   */
  freeze() {
    this.frozen = true;
  }

  thaw() {
    if (!this.frozen) return;
    this.frozen = false;
    for (const accept of this.held.splice(0)) accept();
    this.scheduleFlush();
  }

  allocateRpcId() {
    const next = Math.max(this.lastRequestId, this.allocatedId) + 1;
    if (this.closed || next > 0x7fffffff) throw protocol;
    this.allocatedId = next;
    return next;
  }
  private deliveries = new Map<string, Promise<void>>();
  private inbound = new Credit();
  private readonly consumed = new ConsumedCredit();
  private readonly subscriptions = new NativeSubscriptions();
  private writing = false;
  private flushScheduled = false;
  private pending = 0;
  private pendingBulk = 0;
  private pendingRelay = 0;
  private paused = false;
  private closed?: E;
  get closeCode() { return this.closed; }
  private ping?: number;
  /** When the carrier took the ping, which waits behind the frame being sent. On the timer's clock. */
  private pinged?: number;
  /** Something arrived from the peer since the last check. */
  private heard = false;
  /** The carrier took something since the last check. */
  private moved = false;
  private running = new Map<number, {
    task: AbortController; required: bigint; native?: NativeCall; routed?: boolean;
    streamed?: StreamedReplyState; onReplySettled?: () => void;
  }>();
  private readonly dataTasks = new Map<bigint, AbortController>();
  private readonly reverseTasks = new Map<bigint, AbortController>();
  private lifetime = new AbortController();
  private pendingRpc = new Map<number, {
    remove: () => void; required: bigint; native?: NativeCall; startedAt: number; method: string;
    routed?: boolean; streamed?: StreamedReplyState;
  }>();
  private timer: ReturnType<typeof setInterval>;
  private selected = 0n;
  private localGrant = 0n;
  private remoteGrant = 0n;
  private remoteRole?: PeerRole;
  readonly role: PeerRole;

  constructor(private readonly port: Port, private readonly options: Options, pin?: crypto.Pin, established?: Established) {
    this.role = options.role ?? PeerRole.dual;
    this.initiator = established?.initiator ?? !!pin;
    if (!established !== !port.frames) throw protocol;
    if (pin && !established) this.client = crypto.initiate(options.identity, options, pin);
    this.timer = setInterval(() => {
      if (this.keys && !this.remoteRole) return this.close(protocol);
      // A slow carrier can take longer than this over one frame. The ping waits
      // behind the frame being sent and its answer behind the one the peer is
      // sending, whose records prove as much as the answer would. So the
      // session ends when nothing arrived since the last check, and the ping
      // left in time to be answered or the carrier took nothing either.
      const silent = this.ping !== undefined && !this.heard
        && (this.pinged === undefined ? !this.moved : performance.now() - this.pinged >= 10000);
      if (!this.keys || silent) return this.close();
      this.heard = this.moved = false;
      if (this.ping !== undefined) return;
      this.ping = Math.floor(options.now());
      this.pinged = undefined;
      this.send(control(3, this.ping));
    }, 20000);
    if (this.client) port.write(crypto.encodeClientInit(this.client.init), () => {});
    if (established) {
      const { features, scopes, sessionBindingId } = established;
      this.keys = { ...established, zeroize: () => { sessionBindingId.fill(0); } };
      this.selected = features;
      this.localGrant = this.initiator ? this.initiatorGrant(established.peer) : scopes;
      this.start(false);
    }
  }

  // The initiator offers its own receive ceiling. The responder's grant was
  // already limited to the pinned scopes by the handshake.
  private initiatorGrant(peer: crypto.Peer) {
    return this.role === PeerRole.client ? 0n
      : (this.options.receiveScopes ?? 0n) & crypto.pinnedScopes(peer, this.options.pins()) & 8191n;
  }

  private connectNarrowed?: () => void;

  onConnectNarrowed(narrowed: () => void) {
    if (!this.profiles?.has(Profile.CONNECT) || this.connectNarrowed) throw protocol;
    this.connectNarrowed = narrowed;
  }

  get signal() { return this.lifetime.signal; }
  get localId() { return this.options.identity.id; }
  get peer() { return this.keys?.peer.id; }
  get authenticatedConnectIngress() {
    if (!this.options.verifiedConnectIngress || this.initiator || this.closed || !this.keys) return false;
    const { peer } = this.keys;
    return peer.id === "device-" + Buffer.from(peer.key).toString("base64url");
  }
  get sessionBindingId() { return this.keys?.sessionBindingId; }
  get features() { return this.selected; }
  get peerRole() { return this.remoteRole; }
  get receiveScopes() { return this.localGrant; }
  get peerReceiveScopes() { return this.remoteGrant; }
  // Existing transfer bindings follow the original initiator -> responder grant.
  get scopes() { return this.initiator ? this.remoteGrant : this.localGrant; }
  get profiles() { return this.keys?.profiles; }

  // Outbound transfers can be waiting for their first ACK before dispatch
  // has seen any blob frame. Both directions share the same grant lifetime.
  get blobSignal(): AbortSignal {
    if (this.closed || !(this.scopes & blobScope)) return AbortSignal.abort();
    return this.dataSignal(blobScope);
  }

  // A resource.open grant covers chunks and acknowledgements in both
  // directions, including downloads on a read-only link.
  private readonly bulk = new Map<number, { scope: bigint; reverse: boolean; signal: AbortSignal; writes: AbortController; routed?: boolean }>();

  allocateBulkId() {
    // Keep native bindings clear of the compatibility stream allocator
    // and of simultaneous opens in the other direction.
    const id = this.allocateRpcId() * 2 + Number(this.initiator);
    if (id >= 0x40000000) throw flow;
    return 0x40000000 + id;
  }

  bindBulk(streamId: number, scope: bigint, incoming: boolean, routed = false) {
    if (this.closed || this.bulk.has(streamId) || this.bulk.size >= 8
      || (scope & ~(incoming ? this.localGrant : this.remoteGrant))) throw new Error("Bulk binding unavailable");
    const reverse = incoming === this.initiator;
    const signal = this.dataSignal(scope, reverse);
    const writes = new AbortController();
    this.bulk.set(streamId, { scope, reverse, signal, writes, ...(routed ? { routed: true } : {}) });
    return { signal, release: () => {
      this.bulk.delete(streamId);
      writes.abort();
    } };
  }

  // Grants can only narrow. Retain only bindings live at revocation, keyed
  // by both ID and protocol so a stale PTY cannot authorize a TCP frame.
  private readonly retiredDirect = new Map<number, bigint>();
  private readonly relayLifetimes = new Map<number, AbortController>();
  private readonly relaySignals = new Map<number, Map<bigint, AbortSignal>>();
  private readonly retiredRelays = new Set<number>();

  // TCP owner work can outlive its reverse route even while the session
  // grant stays valid. The relay aborts this signal on either retirement.
  private readonly tcpRelays = new Map<number, AbortSignal>();

  bindTcpRelay(streamId: number, lifetime: AbortSignal) {
    lifetime.throwIfAborted();
    if (streamId < 0x40000000 || this.tcpRelays.has(streamId)) throw protocol;
    this.tcpRelays.set(streamId, lifetime);
    lifetime.addEventListener("abort", () => this.tcpRelays.delete(streamId), { once: true });
  }

  retireDirectStream(scope: bigint, streamId: number) {
    if (this.closed || !this.options.directionalStreams || streamId <= 0 || streamId >= 0x40000000) return;
    this.retiredDirect.set(streamId, (this.retiredDirect.get(streamId) ?? 0n) | scope);
  }

  // The carrier write releases the decoded frame and admits the next
  // ordered write. The downstream WINDOW_UPDATE releases the inbound
  // wire charge. Either completion can arrive first.
  private readonly forwarded = new WeakMap<Pwf3Frame, { consumed: boolean; bytes: number }>();
  private readonly heldCredit = new Map<number, number>();

  deferRelayCredit(frame: Pwf3Frame) {
    const { streamId } = frame;
    const receipt = { consumed: false, bytes: 0 };
    this.forwarded.set(frame, receipt);
    return () => {
      if (receipt.consumed) return;
      receipt.consumed = true;
      if (receipt.bytes) this.releaseRelayCredit(streamId, receipt.bytes);
    };
  }

  private releaseRelayCredit(streamId: number, bytes: number) {
    const held = this.heldCredit.get(streamId);
    if (!held) return; // Retirement already flushed the remainder.
    if (held === bytes) this.heldCredit.delete(streamId);
    else this.heldCredit.set(streamId, held - bytes);
    if (this.closed) return;
    try {
      this.consumed.consume(4, streamId, bytes, true);
      this.flushCredit();
    } catch (error) {
      this.close(error === flow ? flow : protocol);
    }
  }

  retireRelayStream(streamId: number) {
    this.retiredRelays.add(streamId);
    // Keep the mux charge until the peer returns it, but never run a
    // retired producer's callbacks or hold the surviving leg's credit.
    this.realtimeCredit.delete(streamId);
    this.releaseRelayCredit(streamId, this.heldCredit.get(streamId) ?? 0);
    this.relayLifetimes.get(streamId)?.abort();
    this.relayLifetimes.delete(streamId);
    this.relaySignals.delete(streamId);
  }

  streamSignal(scope: bigint, streamId = 0) {
    const reverse = reverseRelay(streamId)
      || (!!this.options.directionalStreams && streamId !== 0 && streamId % 2 === 0);
    const grant = reverse ? (this.initiator ? this.localGrant : this.remoteGrant) : this.scopes;
    if (this.closed || (scope & ~grant) || this.retiredRelays.has(streamId)) return AbortSignal.abort();
    const signal = this.dataSignal(scope, reverse);
    if (streamId < 0x40000000) return signal;
    const cached = this.relaySignals.get(streamId)?.get(scope);
    if (cached) return cached;
    const lifetime = this.relayLifetimes.get(streamId) ?? new AbortController();
    this.relayLifetimes.set(streamId, lifetime);
    const combined = AbortSignal.any([signal, lifetime.signal]);
    const signals = this.relaySignals.get(streamId) ?? new Map<bigint, AbortSignal>();
    signals.set(scope, combined);
    this.relaySignals.set(streamId, signals);
    return combined;
  }

  private dataSignal(scope: bigint, reverse = false) {
    const tasks = reverse ? this.reverseTasks : this.dataTasks;
    let task = tasks.get(scope);
    if (!task) {
      task = new AbortController();
      tasks.set(scope, task);
    }
    return task.signal;
  }

  refresh() {
    if (!this.keys || this.closed) return;
    let pins: readonly crypto.Pin[];
    // A host that cannot say whom it accepts has not revoked anyone.
    try { pins = this.options.pins(); } catch { return this.close(); }
    try {
      const next = crypto.pinnedScopes(this.keys.peer, pins) & this.localGrant;
      if (next !== this.localGrant) {
        this.narrow(next, true);
        this.send(control(10, next));
      }
    } catch {
      this.close(E.ERR_PEER_REVOKED);
    }
  }

  private narrow(next: bigint, local: boolean) {
    const previous = local ? this.localGrant : this.remoteGrant;
    if (next < 0n || (next & ~previous)) throw protocol;
    const lost = previous & ~next;
    if (!lost) return;
    if (local) this.localGrant = next;
    else this.remoteGrant = next;
    const transfer = local !== this.initiator;
    this.mux.discardRevoked(lost, local, transfer);
    if (!transfer) this.mux.discardRevoked(lost << reverseMaskShift);
    this.subscriptions.revoke(local, lost);
    this.connectNarrowed?.();
    const tasks = transfer ? this.dataTasks : this.reverseTasks;
    for (const [scope, task] of tasks) {
      if (scope & lost) {
        tasks.delete(scope);
        task.abort();
      }
    }
    if (local) {
      for (const { task, required } of this.running.values()) {
        if (required & lost) task.abort();
      }
    } else {
      for (const [streamId, rpc] of this.pendingRpc) {
        if (rpc.required & lost) this.abandon(streamId, rpc, E.ERR_SCOPE_DENIED);
      }
    }
  }

  close(code: E = E.ERR_PEER_DISCONNECTED) {
    if (this.closed) return;
    this.closed = code;
    clearInterval(this.timer);
    this.client?.cancel();
    this.server?.cancel();
    this.tx?.zeroize();
    this.rx?.zeroize();
    this.keys?.zeroize();
    this.lifetime.abort();
    this.realtimeCredit.clear();
    this.heldCredit.clear();
    this.subscriptions.close();
    for (const { task } of this.running.values()) task.abort();
    for (const task of this.dataTasks.values()) task.abort();
    for (const task of this.reverseTasks.values()) task.abort();
    for (const [id, rpc] of this.pendingRpc) this.abandon(id, rpc, code);
    this.partial = undefined;
    this.deliveries.clear();
    this.held.length = 0;
    this.port.close(code);
  }

  private handshake(bytes: Buffer) {
    if (bytes.length > 4096) throw protocol;
    const { identity, profiles, features } = this.options;
    const scopes = this.role === PeerRole.client ? 0n : this.options.scopes;
    let renew = false;
    let keys: Keys;
    if (this.client) {
      const reply = crypto.decodeServerAccept(bytes);
      const { finish, session } = this.client.accept(reply);
      this.keys = keys = session;
      this.localGrant = this.initiatorGrant(session.peer);
      this.selected = reply.features;
      this.port.write(crypto.encodeClientFinish({ auth: finish }), () => {});
    } else if (this.server) {
      const result = this.server.complete({
        finish: crypto.decodeClientFinish(bytes).auth, pins: this.options.pins(),
        observePairing: this.options.observePairing,
      });
      this.keys = keys = result;
      this.localGrant = result.scopes;
      renew = result.grantRenewRequired;
    } else {
      const init = crypto.decodeClientInit(bytes);
      const common = new Map<number, number>();
      for (const [id, version] of init.profiles) {
        const local = profiles.get(id);
        if (local && id <= Profile.CONNECT) common.set(id, Math.min(local, version));
      }
      this.selected = features & init.features & PWF3_CORE_FEATURE_MASK;
      this.server = crypto.respond(identity, init, {
        profiles: common, features: this.selected, scopes: scopes & init.scopes & 8191n,
      });
      this.port.write(crypto.encodeServerAccept(this.server.reply), () => {});
      return;
    }
    const { c2s, s2c } = keys;
    this.frameTime = this.options.now();
    this.tx = new crypto.RecordCipher(this.client ? c2s : s2c, "send", () => this.frameTime);
    this.rx = new crypto.RecordCipher(this.client ? s2c : c2s, "receive", () => this.options.now());
    c2s.fill(0);
    s2c.fill(0);
    this.start(renew);
  }

  private start(renew: boolean) {
    if (this.selected & Pwf3CoreFeature.CORE_BULK_WINDOW) {
      this.mux.credit.enableBulkWindow();
      this.inbound.enableBulkWindow();
    }
    if (this.selected & Pwf3CoreFeature.CORE_STREAM_RELAY) this.mux.enableRelays();
    this.codec.zstd = (this.selected & Pwf3CoreFeature.CORE_ZSTD) !== 0n;
    this.mux.push(control(Pwf3FrameType.Control.SESSION_ROLE, this.role, this.localGrant), this.options.now());
    if (renew) this.mux.push(control(10, this.localGrant), this.options.now());
    this.flush();
  }

  // Local request IDs increase for the entire session, even after cancellation.
  // `written` reports whether the carrier accepted the frame, never delivery.
  request(streamId: number, method: string, remaining: number, params: DetCbor, signal: AbortSignal,
    route?: NativeRoute, written?: (sent: boolean) => void) {
    signal.throwIfAborted();
    if (this.closed || !this.remoteRole || !uint(remaining) || uint(streamId) <= this.lastRequestId || streamId > 0x7fffffff) throw protocol;
    this.observer?.selected((methods.has(method) || registeredMethod(method)) ? method : "other", !!route);
    const envelope = new Map<number, DetCbor>([[1, method], [2, remaining], [3, params]]);
    if (route) envelope.set(5, encodeValue(routeSchema, route));
    this.lastRequestId = streamId;
    const rule = rpcRule(method, params);
    let native: NativeCall | undefined;
    if (registeredMethod(method)) {
      const checked = decodeNativeRequest(this, "outgoing", method, params, envelope.get(5));
      if (!checked.ok) return this.dispatchError(streamId, checked.error.code);
      native = checked.value;
      // Dispatch key 3 is the validated request ID. Rebuild the outer
      // idempotency key on every link, independently of the link stream ID.
      if (method === "command.dispatch" && params instanceof Map) envelope.set(4, params.get(3));
    }
    const payload = encodeCbor(envelope);
    const required = native?.operation.requiredGrantScopes ?? rule?.[0] ?? 0n;
    if (this.remoteRole === PeerRole.client || (required & ~this.remoteGrant)) {
      return this.dispatchError(streamId, E.ERR_SCOPE_DENIED);
    }
    if (!this.mux.canStartRpc(this.pendingRpc.size, this.role !== PeerRole.client)
      || !this.mux.canQueueRpcPayload(payload.length)) {
      written?.(false);
      return this.dispatchError(streamId, E.ERR_OVERLOADED_BUSY);
    }
    const cancel = () => {
      const pending = this.pendingRpc.get(streamId);
      const isRouted = pending?.routed === true;
      pending?.remove();
      if (this.mux.cancelQueued(streamId)) {
        // Removing a blocked request can expose a smaller same-ID reply.
        this.scheduleFlush();
        return;
      }
      this.send({ lane: 2, frameType: 4, streamId, flags: 0, payload: fields(E.ERR_CANCELLED) }, undefined, isRouted);
    };
    const timer = setTimeout(() => {
      cancel();
      this.dispatchError(streamId, E.ERR_DEADLINE_EXCEEDED);
    }, Math.min(remaining, 2147483647));
    signal.addEventListener("abort", cancel, { once: true });
    const remove = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      this.pendingRpc.delete(streamId);
    };
    this.pendingRpc.set(streamId, {
      remove, required, native, startedAt: this.options.now(), method: boundMethodLabel(method),
      ...(route ? { routed: true } : {}),
    });
    this.enqueue({ lane: 2, frameType: 1, streamId, flags: 0, payload }, undefined, written);
  }

  // The receiving viewer depends on the remote grant whichever side
  // dialed the socket. Inbound sessions reverse the usual data direction.
  get directorySignal() {
    if (this.closed || !(this.remoteGrant & 1n)) return AbortSignal.abort();
    return this.dataSignal(1n, !this.initiator);
  }

  sendPeerDirDelta(payload: Uint8Array) {
    if (this.features & Pwf3CoreFeature.CORE_PEER_DIR_DELTA) {
      this.send({ lane: 1, frameType: 8, streamId: 0, flags: 0, payload });
    }
  }

  private navigationAllowed(frame: Pwf3Frame, sending: boolean) {
    // A feed publisher serves calls. Subscribers receive data under the publisher's grant.
    const publication = frame.lane === 1 || frame.frameType === 1 || frame.frameType === 3;
    const intoLocal = publication === sending;
    const grant = intoLocal ? this.localGrant : this.remoteGrant;
    return (grant & 1n) !== 0n && (this.profiles?.get(1) ?? 0) >= 1
      && (frame.lane !== 1 || !!(this.features & Pwf3CoreFeature.CORE_PEER_DIR_DELTA));
  }

  private realtimeAllowed(scope: bigint) {
    return !!this.profiles?.get(scope === 64n ? Profile.REALTIME_PTY : Profile.REALTIME_TCP);
  }

  // Await each write before pulling the next chunk. The mux owns the credit
  // decision, so competing producers cannot race on a stale readiness check.
  sendStream(frame: Pwf3Frame, consumed?: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.remoteRole || !(frame.lane === 4 || frame.lane === 5 || isPublication(frame)
        || (frame.lane === 2 && frame.frameType === 5))) throw new Error("Invalid stream send");
      if (consumed && frame.lane !== 4) throw new Error("Consumption callback requires a realtime stream");
      const lifetime = frame.lane === 4 && frame.streamId >= 0x40000000
        ? this.streamSignal(dataScope(frame), frame.streamId)
        : frame.lane === 2 && frame.frameType === 5
          ? (this.running.get(frame.streamId)?.task.signal ?? this.signal)
          : this.signal;
      const closed = () => complete(false);
      const complete = (sent: boolean) => {
        lifetime.removeEventListener("abort", closed);
        if (sent) resolve();
        else reject(new Error("PWF3 stream interrupted"));
      };
      lifetime.addEventListener("abort", closed, { once: true });
      this.enqueue(frame, undefined, complete, consumed);
    });
  }

  discardQueuedRealtime(streamId: number) {
    this.mux.discardRealtime(streamId);
    this.scheduleFlush();
  }

  // The handler may finish before the terminal frame has credit. Transfer
  // cleanup to the write only when a terminal reply is actually enqueued.
  trackReply(streamId: number, release: () => void) {
    const rpc = this.running.get(streamId);
    if (!rpc || rpc.onReplySettled) throw protocol;
    rpc.onReplySettled = release;
    return () => {
      if (rpc.onReplySettled !== release) return;
      rpc.onReplySettled = undefined;
      release();
    };
  }

  send(frame: Pwf3Frame, eventCollection?: number, routed?: boolean): void {
    if (frame.lane === 2 && (frame.frameType === 2 || frame.frameType === 3)) {
      const rpc = this.running.get(frame.streamId);
      if (rpc?.onReplySettled) {
        const release = rpc.onReplySettled;
        rpc.onReplySettled = undefined;
        if (this.closed) return release();
        this.signal.addEventListener("abort", release, { once: true });
        return this.enqueue(frame, eventCollection, () => {
          // Closing can synchronously cancel this write from an earlier
          // abort listener. Leave cleanup to our listener in that case.
          if (this.signal.aborted) return;
          this.signal.removeEventListener("abort", release);
          release();
        }, undefined, routed);
      }
    }
    this.enqueue(frame, eventCollection, undefined, undefined, routed);
  }

  private enqueue(frame: Pwf3Frame, eventCollection?: number, complete?: (sent: boolean) => void, consumed?: () => void, explicitRouted?: boolean) {
    if (this.closed || !this.protected) return complete?.(false);
    try {
      if (!this.remoteRole && frame.lane !== 1) throw protocol;
      let required = dataScope(frame);
      let lifetime: AbortSignal | undefined;
      let routed = explicitRouted === true;
      if (frame.lane === 4 && frame.frameType === Pwf3FrameType.RealtimeIo.CONNECT) {
        if (!this.profiles?.has(Profile.CONNECT) || frame.streamId !== 1) throw protocol;
      } else if (frame.lane === 4 && (!this.realtimeAllowed(required)
        || this.streamSignal(required, frame.streamId).aborted)) return complete?.(false);
      if (frame.lane === 3) {
        const map = body(frame);
        const id = uint(map.get(1));
        const policy = this.subscriptions.admit(this, true, frame.frameType, id, map);
        if (policy === null || (!policy && complete)) return complete?.(false);
        if (policy?.invalidBatch) {
          complete?.(false);
          return this.send(subscriptionReset(id, E.ERR_INVALID_REQUEST), undefined, policy.routed);
        }
        if (policy?.error) {
          void this.notifyError(subscriptionReset(id, policy.error), this.signal).catch(() => this.close(protocol));
          return;
        }
        if (policy) {
          required = policy.required;
          if (policy.routed) routed = true;
          if (isPublication(frame)) {
            if (!this.mux.canPublish(frame.payload.length)) {
              complete?.(false);
              return this.send(subscriptionReset(id, E.ERR_OVERLOADED_BUSY), undefined, policy.routed);
            }
            lifetime = policy.signal;
          }
        } else if (frame.frameType === 5) required = 0n;
        else if (!this.navigationAllowed(frame, true)) return;
        else if (eventCollection !== undefined) {
          const rule = collectionRule(eventCollection);
          if (!rule || (this.localGrant & rule[0]) !== rule[0] || !this.profiles?.get(rule[1])) return;
          required = rule[0];
        }
      } else if (required === 1n && !this.navigationAllowed(frame, true)) return;
      if (frame.lane === 2) {
        if (frame.frameType === 1) {
          const pending = this.pendingRpc.get(frame.streamId);
          required = pending?.required ?? 0n;
          if (pending?.routed) routed = true;
        } else if (frame.frameType === 2 || frame.frameType === 5) {
          const rpc = this.running.get(frame.streamId);
          if (rpc?.task.signal.aborted) return complete?.(false);
          if (rpc?.native?.method === "domain.read" && !this.mux.canQueueRpcPayload(frame.payload.length)) {
            // Fail this read before Mux.push would close the whole link.
            complete?.(false);
            return this.abortReply(frame.streamId, E.ERR_OVERLOADED_BUSY);
          }
          if (rpc?.native && !responseValid(rpc.native, frame, rpc)) {
            rpc.task.abort();
            complete?.(false);
            return this.dispatchError(frame.streamId, E.ERR_INVALID_REQUEST, true, rpc.routed === true);
          }
          required = rpc?.required ?? 0n;
          if (rpc?.routed) routed = true;
        } else if (frame.frameType === 3) {
          if (this.running.get(frame.streamId)?.routed) routed = true;
        } else if (frame.frameType === 4) {
          if (this.pendingRpc.get(frame.streamId)?.routed) routed = true;
        }
      }
      const bulk = frame.lane === 5 && this.bulk.get(frame.streamId);
      if (bulk) {
        if (bulk.signal.aborted) return complete?.(false);
        // Remove a credit-blocked producer on cancellation. ACKs and
        // aborts must still drain after the binding is released.
        if (complete) lifetime = bulk.writes.signal;
        required = bulk.reverse ? bulk.scope << reverseMaskShift : bulk.scope;
        if (bulk.routed) routed = true;
      }
      if (frame.lane === 4 && frame.streamId >= 0x40000000) routed = true;
      if (frame.lane === 4 && this.options.directionalStreams && frame.streamId && !(frame.streamId % 2) && !reverseRelay(frame.streamId)) {
        required <<= reverseMaskShift;
      }
      const now = this.options.now();
      this.mux.push(frame, now, required, lifetime ? sent => {
        // Cancellation can expose a smaller frame that already has credit.
        if (!sent) this.scheduleFlush();
        complete?.(sent);
      } : complete, lifetime, consumed, routed);
      this.flush(now);
    } catch (error) {
      this.close(error === flow ? flow : protocol);
    }
  }

  private get protected() {
    return !!this.tx || !!this.port.frames;
  }

  get carrier() {
    return this.port.frames ? "quic" as const : "websocket" as const;
  }

  get carrierPath() {
    return this.port.frames?.path?.();
  }

  get relayed() {
    return this.port.relayed ?? false;
  }

  get ingress() {
    return this.port.ingress;
  }

  /** A carrier lane drained and can accept queued frames again. */
  resumeWrites() {
    this.scheduleFlush();
  }

  private scheduleFlush() {
    // A burst of cancellations and the writer completion share one mux check.
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      try {
        this.flushCredit();
        this.flush();
      } catch (error) {
        this.close(error === flow ? flow : protocol);
      }
    });
  }

  private flushCredit() {
    if (this.writing || this.closed) return;
    const update = this.consumed.take();
    if (!update) return;
    const { lane, stream, delta } = update;
    this.inbound.change(lane, stream, -delta);
    this.send(control(6, lane, stream, delta));
  }

  private flush(now = this.options.now()) {
    if (this.closed || this.writing || !this.protected) return;
    const { frames } = this.port;
    const item = this.mux.take(this.frozen ? () => false : frames && (lane => frames.writable(lane)));
    if (!item) return;
    const { frame } = item;
    let encodedFrame = frame;
    let bytes = item.bytes;
    let method: string | undefined;
    if (frame.lane === 2 && frame.frameType === 1) {
      // request() already validated the positive deadline and bounded the
      // method. An immediate flush needs neither a CBOR read nor a rewrite.
      const pending = now === item.queued && this.pendingRpc.get(frame.streamId);
      const updated = pending ? undefined : budget(frame, now - item.queued);
      if (updated && updated.left <= 0) {
        this.pendingRpc.get(frame.streamId)?.remove();
        this.dispatchError(frame.streamId, E.ERR_DEADLINE_EXCEEDED);
        this.scheduleFlush();
        return;
      }
      if (updated?.changed) {
        encodedFrame = updated.frame;
        bytes = unwrap(Pwf3Codec.encode(updated.frame, this.codec));
        if (bytes.length > item.bytes.length && (bytes.length > this.mux.dataAvailable
          || !this.mux.credit.allows(frame.lane, frame.streamId, bytes.length))) {
          this.mux.requeueFront({
            ...item,
            frame: updated.frame,
            bytes,
            queued: now,
            retained: Math.max(bytes.length, updated.frame.payload.length + PWF3_HEADER_BYTES + (updated.frame.route?.length ?? 0)),
          });
          this.scheduleFlush();
          return;
        }
      }
      method = pending ? pending.method : boundMethodLabel(updated?.method);
    }
    const routed = item.routed === true;
    let sentMeta: FrameMeta | undefined;
    if (this.observer) {
      let error: E | undefined;
      if (frame.lane === 2 && frame.frameType === 3) {
        const decoded = decodeWireError(frame.payload);
        error = decoded.ok ? decoded.value.code : E.ERR_PROTOCOL_VIOLATION;
      } else if (frame.lane === 3 && frame.frameType === Pwf3FrameType.EventStream.SUB_RESET) {
        error = extractSubResetError(frame.payload);
      }
      sentMeta = {
        uncompressedBytes: uncompressedFrameSize(encodedFrame),
        compressed: bytes.length >= PWF3_HEADER_BYTES && (bytes[6] & Pwf3Flag.COMPRESSED_ZSTD) !== 0,
        ...(method ? { method } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(routed ? { routed: true } : {}),
      };
    }
    if (frame.lane !== 1) this.mux.credit.change(frame.lane, frame.streamId, this.mux.credit.cost(frame, bytes.length));
    if (frame.lane === 4 && !this.retiredRelays.has(frame.streamId)) {
      const queue = this.realtimeCredit.get(frame.streamId) ?? new Set();
      queue.add({ remaining: bytes.length, done: item.consumed });
      this.realtimeCredit.set(frame.streamId, queue);
    }
    const size = bytes.length;
    const written = () => {
      this.moved = true;
      if (frame.lane === 1 && frame.frameType === 3) this.pinged = performance.now();
      this.observer?.sent(frame.lane, frame.frameType, size, method, sentMeta);
      item.complete?.(true);
      this.scheduleFlush();
    };
    if (frames) {
      frames.write(bytes, encodedFrame, method);
      return written();
    }
    this.writing = true;
    // Hold the time-based rotation decision stable across a segmented frame.
    this.frameTime = now;
    const records: Buffer[] = [];
    for (let offset = 0; offset < bytes.length; offset += 65535) {
      const next = (this.txEpoch + 1) & 255;
      const sealed = this.tx!.send(bytes.subarray(offset, offset + 65535), unwrap(Pwf3Codec.encode(control(7, next))));
      if (sealed.length === 2) this.txEpoch = next;
      records.push(...sealed);
    }
    const write = () => {
      if (this.closed) return;
      const record = records.shift();
      if (record) {
        this.port.write(record, () => {
          this.moved = true;
          write();
        });
      } else {
        this.writing = false;
        written();
      }
    };
    write();
  }

  receive(bytes: Buffer, binary = true) {
    if (this.closed) return;
    try {
      if (!binary) throw protocol;
      if (!this.rx) return this.handshake(bytes);
      if (bytes.readBigUInt64BE() !== this.expected) throw protocol;
      const part = this.rx.receive(bytes);
      this.expected++;
      this.heard = true;
      // The count-based rotation can land between consecutive fragments.
      if (this.partial && this.expected === BigInt(PWF3_REKEY_RECORDS) + 1n) {
        const update = unwrap(Pwf3Codec.decode(part, this.codec));
        if (update.lane !== 1 || update.frameType !== 7) throw protocol;
        return this.onControl(update);
      }
      // Retain the decrypted records and copy each byte once at completion.
      let data = part;
      if (this.partial) {
        this.partial.remaining -= part.length;
        if (this.partial.remaining < 0) throw protocol;
        this.partial.parts.push(part);
        if (this.partial.remaining > 0) {
          if (part.length !== 65535) throw protocol;
          return;
        }
        data = Buffer.concat(this.partial.parts);
        this.partial = undefined;
      } else {
        const header = unwrap(Pwf3Codec.decodeHeader(part, this.codec));
        const remaining = header.payloadLen + 16 - part.length;
        if (remaining > 0) {
          if (part.length !== 65535) throw protocol;
          this.partial = { parts: [part], remaining };
          return;
        }
      }
      this.receiveFrame(data);
    } catch (error) {
      this.close(error instanceof crypto.NegotiationError ? error.code : error === flow ? flow : protocol);
    }
  }

  /** Accept one complete frame from a record layer or an encrypted lane stream. */
  receiveFrame(data: Buffer) {
    if (this.closed) return;
    try {
      const frame = unwrap(Pwf3Codec.decode(data, this.codec));
      this.heard = true;
      if (!this.remoteRole && (frame.lane !== 1 || frame.frameType !== Pwf3FrameType.Control.SESSION_ROLE)) throw protocol;
      if (frame.lane === 1) {
        if (this.observer && frame.frameType === Pwf3FrameType.Control.PEER_DIR_DELTA) {
          this.observer.received(frame.lane, frame.frameType, data.length, undefined, {
            uncompressedBytes: uncompressedFrameSize(frame),
            compressed: (frame.flags & Pwf3Flag.COMPRESSED_ZSTD) !== 0,
          });
        }
        this.onControl(frame);
      } else {
        // Observe requests at dispatch, where the validated method is
        // available without decoding or retaining another copy of params.
        if (this.observer && !(frame.lane === 2 && frame.frameType === 1)) {
          const wireErr = frame.lane === 2 && frame.frameType === 3 ? decodeWireError(frame.payload) : undefined;
          const error = wireErr
            ? (wireErr.ok ? wireErr.value.code : E.ERR_PROTOCOL_VIOLATION)
            : frame.lane === 3 && frame.frameType === Pwf3FrameType.EventStream.SUB_RESET
              ? extractSubResetError(frame.payload)
              : undefined;
          const terminalRpc = frame.lane === 2 && (frame.frameType === 2 || frame.frameType === 3);
          const pending = frame.lane === 2 && (terminalRpc || frame.frameType === 5)
            ? this.pendingRpc.get(frame.streamId)
            : undefined;
          const routed = pending?.routed === true
            || (frame.lane === 2 && frame.frameType === 4
              && (this.running.get(frame.streamId)?.routed === true || this.mux.hasRoutedReply(frame.streamId)))
            || (frame.lane === 3 && this.subscriptions.isInboundRouted(frame))
            || (frame.lane === 4 && frame.streamId >= 0x40000000)
            || (frame.lane === 5 && this.bulk.get(frame.streamId)?.routed === true);
          const method = pending?.method;
          const latencyMs = terminalRpc && pending ? Math.max(0, this.options.now() - pending.startedAt) : undefined;
          this.observer.received(frame.lane, frame.frameType, data.length, error, {
            uncompressedBytes: uncompressedFrameSize(frame),
            compressed: (frame.flags & Pwf3Flag.COMPRESSED_ZSTD) !== 0,
            ...(method ? { method } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...(routed ? { routed: true } : {}),
          });
        }
        this.deliver(frame, data.length);
      }
    } catch (error) {
      this.close(error === flow ? flow : protocol);
    }
  }

  private onControl(frame: Pwf3Frame) {
    const map = body(frame);
    const first = map.get(1);
    switch (frame.frameType) {
      case Pwf3FrameType.Control.SESSION_ROLE: {
        if (this.remoteRole || frame.flags) throw protocol;
        const { role, receiveScopes } = decodeValue(sessionRole, map);
        if (this.initiator && (receiveScopes & ~this.keys!.scopes)) throw protocol;
        this.remoteRole = role;
        this.remoteGrant = receiveScopes;
        this.options.ready?.(this);
        break;
      }
      case 3:
        if (typeof first !== "number" && typeof first !== "bigint") throw protocol;
        this.send(control(4, first));
        break;
      case 4:
        if (first !== this.ping) throw protocol;
        this.ping = undefined;
        break;
      case 6: {
        const lane = uint(first);
        const stream = uint(map.get(2));
        let delta = uint(map.get(3));
        this.mux.credit.change(lane, stream, -delta);
        const queue = lane === 4 && this.realtimeCredit.get(stream);
        if (queue) {
          for (const write of queue) {
            if (delta < write.remaining) {
              write.remaining -= delta;
              break;
            }
            delta -= write.remaining;
            queue.delete(write);
            write.done?.();
            if (!delta) break;
          }
          if (!queue.size) this.realtimeCredit.delete(stream);
        }
        this.flush();
        break;
      }
      case 7:
        // Only the record layer has epochs. An encrypted stream rotates its own keys.
        if (!this.rx) throw protocol;
        if (first !== ((this.rxEpoch + 1) & 255)) throw protocol;
        this.rxEpoch = first;
        this.expected = 0n;
        this.rx.acceptKeyUpdate();
        break;
      case 8:
        void this.dispatch(frame).catch(() => this.close(protocol));
        break;
      case 10:
        if (typeof first !== "number" && typeof first !== "bigint") throw protocol;
        this.narrow(BigInt(first), false);
        // Dropping a blocked request can expose a reply on the same stream ID.
        this.scheduleFlush();
        break;
      case 9:
        this.close();
        break;
      case 12: {
        const payload = map.get(2);
        if (!(this.selected & Pwf3CoreFeature.CORE_CARRIER_UPGRADE) || map.size !== 2
          || !(payload instanceof Uint8Array)) throw protocol;
        this.carrierSignal?.(uint(first), payload);
        break;
      }
      default:
        throw protocol;
    }
  }

  // End a call the peer may already be serving. The reason belongs to this
  // link. It is not the owner's answer, so a command never reports it as one:
  // the caller would take it for a refusal and could repeat finished work.
  private abandon(streamId: number, { remove, native }: { remove: () => void; native?: NativeCall }, code: E) {
    remove();
    this.dispatchError(streamId, native?.method === "command.dispatch" ? E.ERR_PEER_DISCONNECTED : code);
  }

  private dispatchError(streamId: number, code: E, remote = false, routed = false) {
    const error: Pwf3Frame = { lane: 2, streamId, frameType: 3, flags: 0,
      payload: encodeWireError({
        code, retryable: wireRetryable[code],
        ...(code === E.ERR_OVERLOADED_BUSY && { retry_after_ms: 100 }),
      }) };
    if (remote) this.send(error, undefined, routed);
    else {
      // A terminal notification must remain deliverable after the session signal aborts.
      const signal = this.closed ? new AbortController().signal : this.lifetime.signal;
      void this.notifyError(error, signal).catch(() => this.close());
    }
  }

  private async notifyError(frame: Pwf3Frame, signal: AbortSignal) {
    await this.options.handle(frame, signal, this);
  }

  private deliver(frame: Pwf3Frame, size: number) {
    // The peer's credit also bounds what a frozen session can hold.
    size = this.inbound.cost(frame, size);
    this.inbound.change(frame.lane, frame.streamId, size);
    if (this.frozen) this.held.push(() => this.accept(frame, size));
    else this.accept(frame, size);
  }

  private accept(frame: Pwf3Frame, size: number) {
    if (this.closed) return;
    const { lane, streamId } = frame;
    // Bulk has its own bounded window. A slow disk must never pause the
    // QUIC streams carrying RPCs, publications or realtime traffic.
    const retained = Math.max(size, frame.payload.length);
    const separateBulk = lane === 5 && this.inbound.bulkAvailable !== undefined;
    if (separateBulk) this.pendingBulk += retained;
    const relay = lane === 4 && streamId >= 0x40000000;
    if (relay) this.pendingRelay += retained;
    this.pending += retained;
    if (!this.paused && this.pending - this.pendingBulk >= receivePauseBytes) {
      this.paused = true;
      this.port.pause();
    }
    // Each peer allocates its own RPC IDs. A request can wait for an ACK
    // on our same-numbered call. Keep its handler off the reply queue,
    // where stream items and the terminal response must stay ordered.
    const key = lane === 2 && frame.frameType === 1 ? "request/" + streamId : lane + "/" + streamId;
    // Resets and explicit cancellation must reach handlers blocked on
    // their own abort signal. An ordinary TCP EOF stays behind all bytes.
    const cancel = (lane === 2 && frame.frameType === 4)
      || (lane === 4 && streamId >= 0x40000000 && (frame.frameType === 6
        || (frame.frameType === 5 && frame.payload.length === 2
          && Buffer.from(frame.payload).readUInt16BE() === E.ERR_CANCELLED)));
    const previous = cancel ? undefined : this.deliveries.get(key);
    const run = () => this.closed ? undefined : this.dispatch(frame, size);
    const work = previous ? previous.then(run) : this.dispatch(frame, size);
    const done = work.then(() => {
      if (this.closed) return;
      const stream = (lane === 2 && frame.frameType === 5) || (lane === 3 && frame.frameType === 1);
      const flush = !stream || !!(frame.flags & Pwf3Flag.END_STREAM) || this.deliveries.get(key) === done;
      const receipt = lane === 4 && this.forwarded.get(frame);
      if (receipt && !receipt.consumed && !this.retiredRelays.has(streamId)) {
        receipt.bytes = size;
        this.heldCredit.set(streamId, (this.heldCredit.get(streamId) ?? 0) + size);
      } else {
        this.consumed.consume(lane, streamId, size, flush);
      }
      this.pending -= retained;
      if (separateBulk) this.pendingBulk -= retained;
      if (relay) this.pendingRelay -= retained;
      this.flushCredit();
      // A stalled relay can only drain after reading its cancellation.
      // Keep the aggregate high watermark, but apply hysteresis to the
      // remaining traffic independently of the credit-bounded relay window.
      const interactive = this.pending - this.pendingBulk;
      if (this.paused && interactive < receivePauseBytes && interactive - this.pendingRelay < 512 * 1024) {
        this.paused = false;
        this.port.resume();
      }
    }).catch(error => this.close(error === flow ? flow : protocol));
    if (!cancel) {
      this.deliveries.set(key, done);
      void done.then(() => {
        if (this.deliveries.get(key) === done) this.deliveries.delete(key);
      });
    }
  }

  private subscriptionError(map: Map<number, DetCbor>) {
    if (this.role === PeerRole.client) return E.ERR_SCOPE_DENIED;
    const topic = map.get(2);
    const rule = collectionRule(topic);
    if (!rule || topic === Id.PEER_DIRECTORY) return E.ERR_INVALID_REQUEST;
    if ((rule[0] & ~this.localGrant) || !this.profiles?.get(rule[1]) || !this.profiles.get(1)) {
      return E.ERR_SCOPE_DENIED;
    }
  }

  /** Fail one running or queued reply without cancelling a crossed call on the same ID. */
  abortReply(streamId: number, code: E) {
    this.cancelReply(streamId, code);
  }

  private cancelReply(streamId: number, code?: E) {
    const running = this.running.get(streamId);
    const task = running?.task;
    if (code !== undefined && task?.signal.aborted) return;
    const routed = running?.routed === true || this.mux.hasRoutedReply(streamId);
    // A relay handler can settle while its last send still waits for credit.
    // Unlink queued data before synchronous abort listeners can trigger a flush.
    const discarded = this.mux.cancelReply(streamId);
    if (!task && !discarded) return;
    task?.abort();
    if (code === undefined) return this.scheduleFlush();
    // Sending an error flushes the mux. Let all listeners on a shared route
    // unlink their replies before any of those writes can start.
    queueMicrotask(() => this.dispatchError(streamId, code, true, routed));
  }

  // A socket connect, write or viewer callback can outlive the binding.
  // Retirement frees its delivery slot even if the callback never returns.
  private async deliverRelay(frame: Pwf3Frame, signal: AbortSignal) {
    let cancel!: () => void;
    const retired = new Promise<void>(resolve => { cancel = () => resolve(); });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.race([this.options.handle(frame, signal, this), retired]);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  private async dispatch(frame: Pwf3Frame, observedBytes?: number) {
    const { lane, streamId, frameType } = frame;
    if (lane !== 2) {
      if (lane === 4 && frameType === Pwf3FrameType.RealtimeIo.CONNECT) {
        // Builds 1.6.32 to 1.6.35 still offer the retired private circuits.
        // Discard those frames. Nothing here answers or relays them.
        if (!this.profiles?.has(Profile.CONNECT) || streamId !== 1 || frame.route || frame.flags) throw protocol;
        return;
      }
      const scope = dataScope(frame);
      if (lane === 5) {
        const binding = this.bulk.get(streamId);
        if (binding) return this.options.handle(frame, binding.signal, this);
        // A late abort/ACK can cross a completed or revoked native binding.
        if (streamId >= 0x40000000 && frameType !== 1) return;
      }
      if (lane === 3) {
        const map = body(frame);
        const id = uint(map.get(1));
        const policy = this.subscriptions.admit(this, false, frameType, id, map, this.options.supportsNative);
        if (policy === null) return;
        if (policy?.invalidBatch) {
          this.send({ lane, frameType: Pwf3FrameType.EventStream.SUB_CLOSE, streamId, flags: 0,
            payload: fields(id, E.ERR_INVALID_REQUEST) }, undefined, policy.routed);
          return this.notifyError(subscriptionReset(id, E.ERR_INVALID_REQUEST), this.signal);
        }
        if (policy?.error) return this.send(subscriptionReset(id, policy.error), undefined, policy.routed);
        if (policy) return this.options.handle(frame, policy.signal, this);
        if (frameType === 2) {
          const code = this.subscriptionError(map);
          if (code) return this.send({ lane, frameType: 5, flags: 0, streamId, payload: fields(id, 0, code) });
        } else if (frameType !== 5 && !this.navigationAllowed(frame, false)) return this.close(E.ERR_SCOPE_DENIED);
      } else if (scope === 1n) {
        if (frameType !== 5 && !this.navigationAllowed(frame, false)) return this.close(E.ERR_SCOPE_DENIED);
      } else if (lane === 4) {
        if (!this.realtimeAllowed(scope)) return this.close(E.ERR_PROFILE_UNSUPPORTED);
        // A late reset can follow a refused setup. Only setup creates a
        // desktop relay lifetime, never an unbound data or close frame.
        if (this.options.directionalStreams && streamId >= 0x40000000 && !this.relayLifetimes.has(streamId)) return;
        const signal = this.streamSignal(scope, streamId);
        if (signal.aborted) {
          // Delayed data and close frames can cross a grant renewal. TCP_OPEN
          // always requests a new binding, even if it reuses a retired ID.
          if (streamId >= 0x40000000 || (frameType !== 3 && ((this.retiredDirect.get(streamId) ?? 0n) & scope))) return;
          return this.close(E.ERR_SCOPE_DENIED);
        }
        if (streamId >= 0x40000000 && frameType <= 4) {
          const relay = scope === 128n && this.tcpRelays.get(streamId);
          return this.deliverRelay(frame, relay || signal);
        }
        return this.options.handle(frame, signal, this);
      } else if (!(this.scopes & scope)) return this.close(E.ERR_SCOPE_DENIED);
      return this.options.handle(frame, lane === 1 ? this.directorySignal : this.dataSignal(scope), this);
    }
    if (frameType === 4) return this.cancelReply(streamId);
    if (frameType !== 1) {
      const rpc = this.pendingRpc.get(streamId);
      if (!rpc) return;
      if (rpc.native && !responseValid(rpc.native, frame, rpc)) {
        rpc.remove();
        if (frameType === 5) this.send({ lane: 2, streamId, flags: 0, frameType: 4, payload: fields(E.ERR_INVALID_REQUEST) }, undefined, rpc.routed);
        return this.dispatchError(streamId, E.ERR_INVALID_REQUEST);
      }
      if (frameType !== 5) rpc.remove();
      return this.options.handle(frame, this.lifetime.signal, this);
    }
    const decoded = this.role === PeerRole.client ? undefined : decodeCbor(frame.payload);
    const routed = Boolean(decoded?.ok && decoded.value instanceof Map && decoded.value.has(5));
    if (this.observer && observedBytes !== undefined) {
      this.observer.received(lane, frameType, observedBytes, undefined, {
        uncompressedBytes: uncompressedFrameSize(frame),
        compressed: (frame.flags & Pwf3Flag.COMPRESSED_ZSTD) !== 0,
        method: decoded?.ok && decoded.value instanceof Map ? boundMethodLabel(decoded.value.get(1)) : "other",
        ...(routed ? { routed: true } : {}),
      });
    }
    if (!decoded) return this.dispatchError(streamId, E.ERR_SCOPE_DENIED, true, routed);
    if (!decoded.ok || !(decoded.value instanceof Map)) return this.dispatchError(streamId, E.ERR_INVALID_REQUEST, true, routed);
    const envelope = decoded.value;
    const method = envelope.get(1);
    const left = envelope.get(2);
    if (typeof method !== "string" || typeof left !== "number" || !Number.isInteger(left) || left < 0 || left > 0xffffffff
      || !envelope.has(3) || [...envelope.keys()].some(key => key < 1 || key > 5)) {
      return this.dispatchError(streamId, E.ERR_INVALID_REQUEST, true, routed);
    }
    const params = envelope.get(3);
    let rule = rpcRule(method, params);
    let native: NativeCall | undefined;
    if (registeredMethod(method)) {
      const checked = decodeNativeRequest(this, "incoming", method, params, envelope.get(5));
      if (!checked.ok) return this.dispatchError(streamId, checked.error.code, true, routed);
      native = checked.value;
      if (method === "command.dispatch" && (!(params instanceof Map) || envelope.get(4) !== params.get(3))) {
        return this.dispatchError(streamId, E.ERR_INVALID_REQUEST, true, routed);
      }
      if (this.options.supportsNative && !this.options.supportsNative(method)) {
        return this.dispatchError(streamId, E.ERR_PROFILE_UNSUPPORTED, true, routed);
      }
      const op = native.operation;
      rule = [op.requiredGrantScopes, op.profileId, op.profileVersion];
    }
    // A route must never fall through to a reader of this gateway's own inventory.
    if (envelope.has(5) && (method === "navigation.read"
      || ((method === "collection.read" || method === "thread.describe") && !this.options.routedNavigation && !native?.connect))) {
      return this.dispatchError(streamId, E.ERR_PROFILE_UNSUPPORTED, true, routed);
    }
    if (!rule || (this.localGrant & rule[0]) !== rule[0] || (this.profiles?.get(rule[1]) ?? 0) < rule[2]) {
      return this.dispatchError(streamId, E.ERR_SCOPE_DENIED, true, routed);
    }
    if (!native && rule[0] & 1n && !this.profiles?.get(1)) {
      return this.dispatchError(streamId, E.ERR_PROFILE_UNSUPPORTED, true, routed);
    }
    if (!left) return this.dispatchError(streamId, E.ERR_DEADLINE_EXCEEDED, true, routed);
    if (this.running.has(streamId)) throw protocol;
    const task = new AbortController();
    this.running.set(streamId, { task, required: rule[0], native, ...(routed ? { routed: true } : {}) });
    const timer = setTimeout(() => this.cancelReply(streamId), Math.min(left, 2147483647));
    try {
      await this.options.handle(frame, task.signal, this);
    } catch (error) {
      // A rejected sendStream wakes a producer blocked on the cancelled RPC.
      if (!task.signal.aborted) throw error;
    } finally {
      clearTimeout(timer);
      this.running.delete(streamId);
    }
  }
}
