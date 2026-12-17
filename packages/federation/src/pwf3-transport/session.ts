import { PWF3_REKEY_RECORDS, Pwf3CoreFeature, WireErrorCode as E, wireRetryable, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import * as crypto from "../pwf3-crypto/index";
import { decodeCbor, encodeCbor } from "../pwf3/cbor";
import { Pwf3Codec, decodeWireError, encodeWireError, type Pwf3Frame } from "../pwf3/codec";
import { collectionRule } from "../pwf3-navigation/policy";
import { Credit, flow, Mux, protocol, unwrap } from "./mux";

type Keys = ReturnType<ReturnType<typeof crypto.initiate>["accept"]>["session"];
export interface Port {
  write(bytes: Buffer, done: () => void): void;
  pause(): void;
  resume(): void;
  close(code: E): void;
}

// Only transport metadata crosses this boundary. No payload or endpoint identifiers.
export interface FrameObserver {
  selected(method: string): void;
  sent(lane: number, frameType: number, bytes: number, method?: string): void;
  received(lane: number, frameType: number, bytes: number, error?: E): void;
}

export interface Options extends crypto.Negotiation {
  identity: crypto.Identity;
  /** Enable only on a dedicated reader endpoint with an owner-side handler. */
  transcriptPages?: boolean;
  liteReplies?: boolean;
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
  ["relay.pty", [64n, 1, 1]],
  ["relay.tcp", [128n, 1, 1]],
  ["relay.collection.read", [1n, 1, 1]],
  ["collection.read", [1n, 1, 1]],
  ["federation.envelope", [1n, 1, 1]],
  ["backend.readThread", [2n, 1, 1]],
  ["thread.describe", [1n, 2, 1]],
  ["navigation.read", [1n, 1, 1]],
  ["thread.readPage", [2n, 2, 1]],
  ["thread.reply", [7n, 2, 1]],
  ["thread.receipt", [7n, 2, 1]],
  ["collection.subscribe", [1n, 1, 1]],
  ["thread.interrupt", [4n, 2, 1]],
]);

function rpcRule(method: DetCbor | undefined, params: DetCbor | undefined) {
  const base = typeof method === "string" ? methods.get(method) : undefined;
  if (!base || !(params instanceof Map) || (method !== "relay.collection.read" && method !== "collection.read" && method !== "collection.subscribe")) return base;
  const collection = collectionRule(params.get(1));
  return collection ? [collection[0], collection[1], 1] as const : base;
}

const blobScope = 512n;

function dataScope({ lane, frameType }: Pwf3Frame) {
  if (lane === 4) return frameType <= 2 || frameType === 6 ? 64n : 128n;
  if (lane === 5) return blobScope;
  return lane === 3 || (lane === 1 && frameType === 8) ? 1n : 0n;
}

function budget(frame: Pwf3Frame, elapsed: number) {
  const map = body(frame);
  const left = uint(map.get(2)) - Math.ceil(elapsed);
  map.set(2, Math.max(left, 0));
  return { left, method: map.get(1), frame: { ...frame, payload: encodeCbor(map) } };
}

export class Session {
  private client?: ReturnType<typeof crypto.initiate>;
  private server?: ReturnType<typeof crypto.respond>;
  private keys?: Keys;
  private tx?: crypto.RecordCipher;
  private rx?: crypto.RecordCipher;
  private frameTime = 0;
  private txEpoch = 0;
  private rxEpoch = 0;
  private expected = 0n;
  private partial?: { parts: Buffer[]; remaining: number };
  private readonly codec = { zstd: false };
  private mux = new Mux(this.codec);
  private lastRequestId = 0;
  private allocatedId = 0;
  private observer?: FrameObserver;

  observeFrames(observer: FrameObserver) {
    this.observer = observer;
  }

  allocateRpcId() {
    const next = Math.max(this.lastRequestId, this.allocatedId) + 1;
    if (this.closed || next > 0x7fffffff) throw protocol;
    this.allocatedId = next;
    return next;
  }
  private deliveries = new Map<string, Promise<void>>();
  private inbound = new Credit();
  private writing = false;
  private flushScheduled = false;
  private pending = 0;
  private paused = false;
  private closed?: E;
  get closeCode() { return this.closed; }
  private ping?: number;
  private running = new Map<number, { task: AbortController; required: bigint }>();
  private dataTasks = new Map<bigint, AbortController>();
  private lifetime = new AbortController();
  private pendingRpc = new Map<number, { remove: () => void; required: bigint }>();
  private timer: ReturnType<typeof setInterval>;
  private selected = 0n;

  constructor(private readonly port: Port, private readonly options: Options, pin?: crypto.Pin) {
    if (pin) this.client = crypto.initiate(options.identity, options, pin);
    this.timer = setInterval(() => {
      if (!this.keys || this.ping !== undefined) return this.close();
      this.ping = Math.floor(options.now());
      this.send(control(3, this.ping));
    }, 20000);
    if (this.client) port.write(crypto.encodeClientInit(this.client.init), () => {});
  }

  get signal() { return this.lifetime.signal; }
  get peer() { return this.keys?.peer.id; }
  get sessionBindingId() { return this.keys?.sessionBindingId; }
  get features() { return this.selected; }
  get scopes() { return this.keys?.scopes ?? 0n; }
  get profiles() { return this.keys?.profiles; }

  // Outbound transfers can be waiting for their first ACK before dispatch
  // has seen any blob frame. Both directions share the same grant lifetime.
  get blobSignal(): AbortSignal {
    if (this.closed || !(this.scopes & blobScope)) return AbortSignal.abort();
    return this.dataSignal(blobScope);
  }

  streamSignal(scope: bigint) {
    if (this.closed || !(this.scopes & scope)) return AbortSignal.abort();
    return this.dataSignal(scope);
  }

  private dataSignal(scope: bigint) {
    let task = this.dataTasks.get(scope);
    if (!task) {
      task = new AbortController();
      this.dataTasks.set(scope, task);
    }
    return task.signal;
  }

  refresh() {
    if (!this.keys || this.closed) return;
    try {
      const next = crypto.pinnedScopes(this.keys.peer, this.options.pins()) & this.scopes;
      if (next !== this.scopes) {
        this.narrow(next);
        this.send(control(10, next));
      }
    } catch {
      this.close(E.ERR_PEER_REVOKED);
    }
  }

  private narrow(next: bigint) {
    if (!this.keys || next < 0n || (next & ~this.scopes)) throw protocol;
    if (next !== this.scopes) {
      const lost = this.scopes & ~next;
      this.keys.scopes = next;
      this.mux.discardRevoked(lost);
      for (const { task, required } of this.running.values()) {
        if (required & lost) task.abort();
      }
      for (const [scope, task] of this.dataTasks) {
        if (scope & lost) {
          this.dataTasks.delete(scope);
          task.abort();
        }
      }
      for (const [streamId, { remove, required }] of [...this.pendingRpc]) {
        if (!(required & lost)) continue;
        remove();
        this.dispatchError(streamId, E.ERR_SCOPE_DENIED);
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
    for (const { task } of this.running.values()) task.abort();
    for (const task of this.dataTasks.values()) task.abort();
    for (const [id, rpc] of this.pendingRpc) {
      rpc.remove();
      this.dispatchError(id, code);
    }
    this.partial = undefined;
    this.deliveries.clear();
    this.port.close(code);
  }

  private handshake(bytes: Buffer) {
    if (bytes.length > 4096) throw protocol;
    const { identity, profiles, scopes, features } = this.options;
    if (this.client) {
      const reply = crypto.decodeServerAccept(bytes);
      const { finish, session } = this.client.accept(reply);
      this.keys = session;
      this.selected = reply.features;
      this.port.write(crypto.encodeClientFinish({ auth: finish }), () => {});
    } else if (this.server) {
      const result = this.server.complete({
        finish: crypto.decodeClientFinish(bytes).auth, pins: this.options.pins(),
        observePairing: this.options.observePairing,
      });
      this.keys = result;
      if (result.grantRenewRequired) this.mux.push(control(10, result.scopes), this.options.now());
    } else {
      const init = crypto.decodeClientInit(bytes);
      const common = new Map<number, number>();
      for (const [id, version] of init.profiles) {
        const local = profiles.get(id);
        if (local) common.set(id, Math.min(local, version));
      }
      this.selected = features & init.features;
      this.server = crypto.respond(identity, init, {
        profiles: common, features: this.selected, scopes: scopes & init.scopes & 8191n,
      });
      this.port.write(crypto.encodeServerAccept(this.server.reply), () => {});
      return;
    }
    this.codec.zstd = (this.selected & Pwf3CoreFeature.CORE_ZSTD) !== 0n;
    const { c2s, s2c } = this.keys;
    this.frameTime = this.options.now();
    this.tx = new crypto.RecordCipher(this.client ? c2s : s2c, "send", () => this.frameTime);
    this.rx = new crypto.RecordCipher(this.client ? s2c : c2s, "receive", () => this.options.now());
    c2s.fill(0);
    s2c.fill(0);
    this.flush();
    this.options.ready?.(this);
  }

  // Local request IDs increase for the entire session, even after cancellation.
  request(streamId: number, method: string, remaining: number, params: DetCbor, signal: AbortSignal,
    route?: { destination: string; path: string[]; effectiveScopeMask: bigint }) {
    signal.throwIfAborted();
    if (this.closed || !this.tx || !uint(remaining) || uint(streamId) <= this.lastRequestId || streamId > 0x7fffffff) throw protocol;
    if (this.pendingRpc.size >= 4096) throw flow;
    this.observer?.selected(methods.has(method) ? method : "other");
    const envelope = new Map<number, DetCbor>([[1, method], [2, remaining], [3, params]]);
    if (route) envelope.set(5, new Map<number, DetCbor>([
      [1, route.destination], [2, route.path], [3, route.effectiveScopeMask],
    ]));
    const payload = encodeCbor(envelope);
    this.lastRequestId = streamId;
    const cancel = () => {
      this.pendingRpc.get(streamId)?.remove();
      if (this.mux.cancelQueued(streamId)) {
        // Removing a blocked request can expose a smaller same-ID reply.
        this.scheduleFlush();
        return;
      }
      this.send({ lane: 2, frameType: 4, streamId, flags: 0, payload: fields(E.ERR_CANCELLED) });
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
    this.pendingRpc.set(streamId, { remove, required: rpcRule(method, params)?.[0] ?? 0n });
    this.send({ lane: 2, frameType: 1, streamId, flags: 0, payload });
  }

  sendPeerDirDelta(payload: Uint8Array) {
    if (this.features & Pwf3CoreFeature.CORE_PEER_DIR_DELTA) {
      this.send({ lane: 1, frameType: 8, streamId: 0, flags: 0, payload });
    }
  }

  private navigationAllowed(frame: Pwf3Frame) {
    return (this.scopes & 1n) !== 0n && (this.profiles?.get(1) ?? 0) >= 1
      && (frame.lane !== 1 || !!(this.features & Pwf3CoreFeature.CORE_PEER_DIR_DELTA));
  }

  // Await each write before pulling the next chunk. The mux owns the credit
  // decision, so competing producers cannot race on a stale readiness check.
  sendStream(frame: Pwf3Frame): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.tx || !(frame.lane === 4 || frame.lane === 5
        || (frame.lane === 2 && frame.frameType === 5))) throw new Error("Invalid stream send");
      const closed = () => complete(false);
      const complete = (sent: boolean) => {
        this.lifetime.signal.removeEventListener("abort", closed);
        if (sent) resolve();
        else reject(new Error("PWF3 stream interrupted"));
      };
      this.lifetime.signal.addEventListener("abort", closed, { once: true });
      this.enqueue(frame, undefined, complete);
    });
  }

  send(frame: Pwf3Frame, eventCollection?: number) {
    this.enqueue(frame, eventCollection);
  }

  private enqueue(frame: Pwf3Frame, eventCollection?: number, complete?: (sent: boolean) => void) {
    if (this.closed || !this.tx) return;
    try {
      let required = dataScope(frame);
      if (required === 1n && !this.navigationAllowed(frame)) return;
      if (frame.lane === 3 && eventCollection !== undefined) {
        const rule = collectionRule(eventCollection);
        if (!rule || (this.scopes & rule[0]) !== rule[0] || !this.profiles?.get(rule[1])) return;
        required = rule[0];
      }
      if (frame.lane === 2) {
        if (frame.frameType === 1) required = this.pendingRpc.get(frame.streamId)?.required ?? 0n;
        if (frame.frameType === 2 || frame.frameType === 5) {
          const rpc = this.running.get(frame.streamId);
          if (rpc?.task.signal.aborted) return complete?.(false);
          required = rpc?.required ?? 0n;
        }
      }
      this.mux.push(frame, this.options.now(), required, complete);
      this.flush();
    } catch (error) {
      this.close(error === flow ? flow : protocol);
    }
  }

  private scheduleFlush() {
    // A burst of cancellations and the writer completion share one mux check.
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      try {
        this.flush();
      } catch (error) {
        this.close(error === flow ? flow : protocol);
      }
    });
  }

  private flush() {
    if (this.closed || this.writing || !this.tx) return;
    const item = this.mux.take();
    if (!item) return;
    const { frame } = item;
    let bytes = item.bytes;
    let method: string | undefined;
    if (frame.lane === 2 && frame.frameType === 1) {
      const updated = budget(frame, this.options.now() - item.queued);
      if (updated.left <= 0) {
        this.pendingRpc.get(frame.streamId)?.remove();
        this.dispatchError(frame.streamId, E.ERR_DEADLINE_EXCEEDED);
        this.scheduleFlush();
        return;
      }
      bytes = unwrap(Pwf3Codec.encode(updated.frame, this.codec));
      method = typeof updated.method === "string" && methods.has(updated.method) ? updated.method : "other";
    }
    if (frame.lane !== 1) this.mux.credit.change(frame.lane, frame.streamId, bytes.length);
    this.writing = true;
    // Hold the time-based rotation decision stable across a segmented frame.
    this.frameTime = this.options.now();
    const records: Buffer[] = [];
    for (let offset = 0; offset < bytes.length; offset += 65535) {
      const next = (this.txEpoch + 1) & 255;
      const sealed = this.tx.send(bytes.subarray(offset, offset + 65535), unwrap(Pwf3Codec.encode(control(7, next))));
      if (sealed.length === 2) this.txEpoch = next;
      records.push(...sealed);
    }
    const size = bytes.length;
    const write = () => {
      if (this.closed) return;
      const record = records.shift();
      if (record) this.port.write(record, write);
      else {
        this.writing = false;
        this.observer?.sent(frame.lane, frame.frameType, size, method);
        item.complete?.(true);
        this.scheduleFlush();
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
      const frame = unwrap(Pwf3Codec.decode(data, this.codec));
      if (frame.lane === 1) this.onControl(frame);
      else {
        if (this.observer) {
          const error = frame.lane === 2 && frame.frameType === 3 ? decodeWireError(frame.payload) : undefined;
          this.observer.received(frame.lane, frame.frameType, data.length,
            error && (error.ok ? error.value.code : E.ERR_PROTOCOL_VIOLATION));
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
      case 3:
        if (typeof first !== "number" && typeof first !== "bigint") throw protocol;
        this.send(control(4, first));
        break;
      case 4:
        if (first !== this.ping) throw protocol;
        this.ping = undefined;
        break;
      case 6:
        this.mux.credit.change(uint(first), uint(map.get(2)), -uint(map.get(3)));
        this.flush();
        break;
      case 7:
        if (first !== ((this.rxEpoch + 1) & 255)) throw protocol;
        this.rxEpoch = first;
        this.expected = 0n;
        this.rx!.acceptKeyUpdate();
        break;
      case 8:
        void this.dispatch(frame).catch(() => this.close(protocol));
        break;
      case 10:
        if (typeof first !== "number" && typeof first !== "bigint") throw protocol;
        this.narrow(BigInt(first));
        // Dropping a blocked request can expose a reply on the same stream ID.
        this.scheduleFlush();
        break;
      case 9:
        this.close();
        break;
      default:
        throw protocol;
    }
  }

  private dispatchError(streamId: number, code: E, remote = false) {
    const error: Pwf3Frame = { lane: 2, streamId, frameType: 3, flags: 0,
      payload: encodeWireError({ code, retryable: wireRetryable[code] }) };
    if (remote) this.send(error);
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
    const { lane, streamId } = frame;
    this.inbound.change(lane, streamId, size);
    const retained = Math.max(size, frame.payload.length);
    this.pending += retained;
    if (!this.paused && this.pending >= 2097152) {
      this.paused = true;
      this.port.pause();
    }
    // Each peer allocates its own RPC IDs. A request can wait for an ACK
    // on our same-numbered call. Keep its handler off the reply queue,
    // where stream items and the terminal response must stay ordered.
    const key = lane === 2 && frame.frameType === 1 ? "request/" + streamId : lane + "/" + streamId;
    // RPC_CANCEL must be able to interrupt a handler waiting on its abort signal.
    const cancel = lane === 2 && frame.frameType === 4;
    const previous = cancel ? undefined : this.deliveries.get(key);
    const run = () => this.closed ? undefined : this.dispatch(frame);
    const work = previous ? previous.then(run) : this.dispatch(frame);
    const done = work.then(() => {
      if (this.closed) return;
      this.inbound.change(lane, streamId, -size);
      this.pending -= retained;
      this.send(control(6, lane, streamId, size));
      if (this.paused && this.pending < 512 * 1024) {
        this.paused = false;
        this.port.resume();
      }
    }).catch(() => this.close(protocol));
    if (!cancel) {
      this.deliveries.set(key, done);
      void done.then(() => {
        if (this.deliveries.get(key) === done) this.deliveries.delete(key);
      });
    }
  }

  private async dispatch(frame: Pwf3Frame) {
    const { lane, streamId, frameType } = frame;
    if (lane !== 2) {
      const scope = dataScope(frame);
      if (!(this.scopes & scope) || (scope === 1n && !this.navigationAllowed(frame))) return this.close(E.ERR_SCOPE_DENIED);
      return this.options.handle(frame, this.dataSignal(scope), this);
    }
    if (frameType === 4) {
      this.running.get(streamId)?.task.abort();
      return;
    }
    if (frameType !== 1) {
      if (!this.pendingRpc.has(streamId)) return;
      if (frameType !== 5) this.pendingRpc.get(streamId)?.remove();
      return this.options.handle(frame, this.lifetime.signal, this);
    }
    const envelope = body(frame);
    const method = envelope.get(1);
    const rule = rpcRule(method, envelope.get(3));
    if (!rule || (method === "thread.readPage" && !this.options.transcriptPages)
      || ((method === "thread.reply" || method === "thread.receipt") && !this.options.liteReplies)
      || (this.scopes & rule[0]) !== rule[0] || (this.profiles?.get(rule[1]) ?? 0) < rule[2]) {
      return this.dispatchError(streamId, E.ERR_SCOPE_DENIED, true);
    }
    if (rule[0] & 1n && !this.profiles?.get(1)) {
      return this.dispatchError(streamId, E.ERR_PROFILE_UNSUPPORTED, true);
    }
    const { left } = budget(frame, 0);
    if (!left) return this.dispatchError(streamId, E.ERR_DEADLINE_EXCEEDED, true);
    if (this.running.has(streamId)) throw protocol;
    const task = new AbortController();
    this.running.set(streamId, { task, required: rule[0] });
    const timer = setTimeout(() => task.abort(), Math.min(left, 2147483647));
    try {
      await this.options.handle(frame, task.signal, this);
    } finally {
      clearTimeout(timer);
      this.running.delete(streamId);
    }
  }
}
