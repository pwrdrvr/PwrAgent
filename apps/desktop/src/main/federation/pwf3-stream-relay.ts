import { tcpClose } from "@pwragent/federation/pwf3-streams/realtime-io";
import { body, record, tuple, uint } from "@pwragent/federation/pwf3-navigation/wire";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature, Pwf3ProfileId, WireErrorCode as E, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";

export interface Routing {
  local: string;
  next(target: string): string | undefined;
  revoked(peer: string): boolean;
  source(peer: string, via: string, required?: FederationCapability): FederationCapability[] | undefined;
}

export function remainingBudget(started: number, budget: number) {
  return Math.max(0, budget - Math.ceil(performance.now() - started));
}

export function validPath(path: string[], local: string, from: string, target: string) {
  return path.length > 0 && path.length <= 8 && path.at(-1) === from && !path.includes(local)
    && !path.includes(target) && new Set(path).size === path.length;
}

type Leg = { session: Session; id: number };
type WaitingPty = { refresh(revocations: Map<string, boolean>, next?: RouteResolver): void; cancel(): void };
type Kind = "relay.pty" | "relay.tcp";
type RouteResolver = (peer: string) => string | undefined;
type RelayRefresh = {
  next: RouteResolver;
  cache: Map<string, string | undefined>;
  revocations?: Map<string, boolean>;
  checked: Set<Binding["stop"]>;
};
type Binding = {
  peer: string;
  kind: Kind;
  other?: Leg;
  allowed(next?: RouteResolver): boolean;
  stop: (skip?: Session, close?: Uint8Array) => void;
};
const base = 0x40000000;
const maxBindings = 64;
const scope = (kind: Kind) => kind === "relay.pty" ? 64n : 128n;
const error = (code: E) => Object.assign(new Error("PWF3 relay unavailable"), { code });
const supported = (session: Session) => Boolean(session.features & Pwf3CoreFeature.CORE_STREAM_RELAY);

function profile(kind: Kind) {
  return kind === "relay.pty" ? Pwf3ProfileId.REALTIME_PTY : Pwf3ProfileId.REALTIME_TCP;
}

export class StreamRelay {
  // A Session belongs to one application. Its native route refresh must
  // invalidate even idle streams before the same hop can become valid again.
  private static readonly routes = new WeakMap<Session, Map<number, Binding>>();
  private static readonly waiting = new WeakMap<Session, Map<number, WaitingPty>>();

  static refresh(session: Session, context?: RelayRefresh) {
    const waiting = StreamRelay.waiting.get(session);
    const bindings = StreamRelay.routes.get(session);
    if (!bindings && !waiting?.size) return;
    const next = context && ((peer: string) => {
      if (!context.cache.has(peer)) context.cache.set(peer, context.next(peer));
      return context.cache.get(peer);
    });
    if (waiting?.size) {
      // Directory and policy reads can touch the peer store. Share them
      // across streams for this refresh only, including negative results.
      const revocations = context?.revocations ?? new Map<string, boolean>();
      if (context) context.revocations = revocations;
      for (const request of waiting.values()) request.refresh(revocations, next);
    }
    if (!bindings) return;
    for (const binding of bindings.values()) {
      if (context?.checked.has(binding.stop)) continue;
      context?.checked.add(binding.stop);
      if (!binding.allowed(next)) binding.stop();
    }
  }

  private readonly pending = new WeakMap<Session, Map<number, (frame?: Pwf3Frame) => void>>();

  constructor(private readonly host: {
    routing?: Routing;
    full(peer: string): boolean;
    direct(peer: string): Session | undefined;
    upstream(session: Session): boolean;
    clear(session: Session, id: number, peer: string): void;
  }) {}

  resolve(peer: string) {
    const direct = this.host.direct(peer);
    if (direct) return direct;
    const hop = this.host.routing?.next(peer);
    const session = hop && this.host.direct(hop);
    return session && supported(session) ? session : undefined;
  }

  allocate(session: Session, routed: boolean) {
    const id = session.allocateRpcId() * 2 + Number(this.host.upstream(session));
    if (id >= base) throw error(E.ERR_OVERLOADED_BUSY);
    return routed ? base + id : id;
  }

  private checkCapacity(session: Session, id: number) {
    const routes = StreamRelay.routes.get(session);
    const waiting = StreamRelay.waiting.get(session);
    if (waiting?.has(id) || routes?.has(id) || (routes?.size ?? 0) + (waiting?.size ?? 0) >= maxBindings) {
      throw error(E.ERR_OVERLOADED_BUSY);
    }
  }

  // After a gateway reconnects the forward route can be visible before
  // the reverse one. Keep the original RPC (and its deadline) until the
  // directory catches up. Reserve the ID so the transport delivers a
  // reset, but admit no traffic before bind checks the current grants.
  private waitForSource(session: Session, id: number, source: string, target: string, rpc: AbortSignal) {
    this.checkCapacity(session, id);
    const waiting = StreamRelay.waiting.get(session) ?? new Map<number, WaitingPty>();
    StreamRelay.waiting.set(session, waiting);
    const routing = this.host.routing!;
    const signal = AbortSignal.any([rpc, session.signal, session.streamSignal(scope("relay.pty"), id)]);
    const ready = Promise.withResolvers<void>();
    // A reset or revocation can follow refresh before the awaiting
    // handler resumes. Restoring a peer starts a new grant lifetime.
    let failure: E | undefined;
    const cancel = () => {
      failure ??= E.ERR_CANCELLED;
      ready.resolve();
    };
    const refresh = (revocations: Map<string, boolean>, next?: RouteResolver) => {
      for (const peer of [source, target]) {
        if (!revocations.has(peer)) revocations.set(peer, routing.revoked(peer));
        if (revocations.get(peer)) failure ??= E.ERR_PEER_REVOKED;
      }
      if (failure !== undefined || (next ? next(source) : routing.next(source))) ready.resolve();
    };
    waiting.set(id, { refresh, cancel });
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    return {
      ready: ready.promise,
      release() {
        waiting.delete(id);
        signal.removeEventListener("abort", cancel);
        if (failure !== undefined) throw error(failure);
      },
    };
  }

  private bind(leg: Leg & { reserved?: boolean }, peer: string, kind: Kind, allowed: Binding["allowed"], setup: AbortController, other?: Leg) {
    const legs = other ? [leg, other] : [leg];
    if (!allowed()) throw error(E.ERR_SCOPE_DENIED);
    for (const { session, id } of legs) this.checkCapacity(session, id);
    const signals = legs.map(({ session, id }) => session.streamSignal(scope(kind), id));
    if (signals.some(signal => signal.aborted)) {
      // A directional grant can deny just one leg. Release the other
      // lifetime even though no binding was installed to stop it later.
      // The waiting caller owns its reservation until bind succeeds.
      if (!leg.reserved) leg.session.retireRelayStream(leg.id);
      if (other) other.session.retireRelayStream(other.id);
      throw error(E.ERR_SCOPE_DENIED);
    }
    const abort = () => stop();
    let stopped = false;
    const stop = (skip?: Session, close?: Uint8Array) => {
      if (stopped) return;
      stopped = true;
      // Lane 4 reset can overtake the Lane 2 setup reply. Cancel the
      // associated RPC before releasing either stream ID.
      setup.abort();
      for (const signal of signals) signal.removeEventListener("abort", abort);
      for (const [index, { session, id }] of legs.entries()) {
        if (!StreamRelay.routes.get(session)?.delete(id)) continue;
        session.discardQueuedRealtime(id);
        this.host.clear(session, id, peer);
        if (session !== skip && !session.signal.aborted && !signals[index].aborted) {
          if (kind === "relay.pty") session.send({ lane: 4, frameType: 6, streamId: id, flags: 0, payload: Buffer.alloc(0) });
          else session.send(close ? { ...tcpClose(id), payload: close } : tcpClose(id, E.ERR_CANCELLED));
        }
        session.retireRelayStream(id);
      }
    };
    for (const item of legs) {
      const map = StreamRelay.routes.get(item.session) ?? new Map<number, Binding>();
      StreamRelay.routes.set(item.session, map);
      map.set(item.id, { peer, kind, allowed, stop, other: item === leg ? other : leg });
    }
    for (const signal of signals) signal.addEventListener("abort", abort, { once: true });
    return stop;
  }

  stop(session: Session, id: number, reason?: "eof") {
    StreamRelay.routes.get(session)?.get(id)?.stop(undefined, reason === "eof" ? Buffer.alloc(0) : undefined);
  }

  owns(session: Session, id: number, peer: string) {
    if (id < base) return session.peer === peer;
    const binding = StreamRelay.routes.get(session)?.get(id);
    return binding && !binding.other && binding.kind === "relay.pty" && binding.peer === peer && binding.allowed();
  }

  async forward(session: Session, frame: Pwf3Frame) {
    if (frame.streamId < base) return frame.frameType === 6 ? undefined : session.peer;
    if (!supported(session)) return;
    const binding = StreamRelay.routes.get(session)?.get(frame.streamId);
    if (!binding) {
      if (frame.frameType === 6) StreamRelay.waiting.get(session)?.get(frame.streamId)?.cancel();
      return;
    }
    const pty = frame.frameType <= 2 || frame.frameType === 6;
    if (pty !== (binding.kind === "relay.pty") || !binding.allowed()) return binding.stop();
    if (frame.frameType === 6 && frame.payload.length) return binding.stop();
    if (frame.frameType === 5 && frame.payload.length !== 0 && frame.payload.length !== 2) return binding.stop();
    if (frame.frameType === 6 || frame.frameType === 5) return binding.stop(session, frame.payload);
    if (!binding.other) return binding.peer;
    const { session: next, id } = binding.other;
    try {
      // Keep one ordered carrier writer, with an entire window available
      // in flight. Open and resize also have wire charges in this FIFO.
      await next.sendStream({ ...frame, streamId: id }, session.deferRelayCredit(frame));
    } catch {
      binding.stop();
    }
  }

  // The CONNECT caller is authenticated separately on each leg. It is never
  // a mesh peer. Reuse the normal lifetime, FIFO credit and cancellation.
  phonePty(session: Session, id: number, viewer: string, allowed: () => boolean, owner?: Session) {
    const direct = session.authenticatedConnectIngress;
    if (id < base || id > 0x7fffffff || !Number.isInteger(id) || !supported(session)
      || id % 2 !== (direct ? 1 : Number(!this.host.upstream(session)))
      || (owner && (!direct || !supported(owner)))) throw error(E.ERR_SCOPE_DENIED);
    const next = owner && { session: owner, id: this.allocate(owner, true) };
    const setup = new AbortController();
    const stop = this.bind({ session, id }, viewer, "relay.pty", allowed, setup, next);
    return { stop, signal: setup.signal, id: next?.id ?? id };
  }

  async open(session: Session, id: number, peer: string, kind: Kind) {
    if (!session.profiles?.get(profile(kind))) throw error(E.ERR_PROFILE_UNSUPPORTED);
    if (session.peer === peer) return id;
    const routing = this.host.routing!;
    const setup = new AbortController();
    const stop = this.bind({ session, id }, peer, kind, next =>
      this.host.full(peer) && this.host.full(session.peer!) && (next ?? (target => routing.next(target)))(peer) === session.peer, setup);
    try {
      const remote = await this.request({ session, id }, kind, peer, [routing.local], 5000, setup.signal);
      if (StreamRelay.routes.get(session)?.get(id)?.stop !== stop) throw error(E.ERR_PEER_DISCONNECTED);
      return remote;
    } catch (cause) {
      stop();
      throw cause;
    }
  }

  private request({ session, id }: Leg, kind: Kind, target: string, path: string[], budget: number, signal: AbortSignal) {
    const rpc = session.allocateRpcId();
    const map = this.pending.get(session) ?? new Map<number, (frame?: Pwf3Frame) => void>();
    this.pending.set(session, map);
    return new Promise<number>((resolve, reject) => {
      const cancel = () => finish();
      const disconnected = () => finish();
      const finish = (frame?: Pwf3Frame) => {
        map.delete(rpc);
        signal.removeEventListener("abort", cancel);
        session.signal.removeEventListener("abort", disconnected);
        try {
          if (!frame) throw error(session.signal.aborted ? E.ERR_PEER_DISCONNECTED : E.ERR_CANCELLED);
          if (frame.frameType === 3) {
            const result = decodeWireError(frame.payload);
            throw error(result.ok ? result.value.code : E.ERR_PROTOCOL_VIOLATION);
          }
          const remote = uint(record(body(frame.payload).get(1)).get(1), 0x7fffffff);
          if (remote < base) throw error(E.ERR_PROTOCOL_VIOLATION);
          resolve(remote);
        } catch (cause) {
          reject(cause);
        }
      };
      map.set(rpc, finish);
      if (signal.aborted || session.signal.aborted) return finish();
      signal.addEventListener("abort", cancel, { once: true });
      session.signal.addEventListener("abort", disconnected, { once: true });
      try {
        session.request(rpc, kind, budget, tuple(id), signal, {
          destination: target, path, effectiveScopeMask: scope(kind),
        });
      } catch {
        cancel();
      }
    });
  }

  async handle(session: Session, frame: Pwf3Frame, signal: AbortSignal) {
    const { streamId, frameType } = frame;
    if (frameType !== 1) {
      const finish = this.pending.get(session)?.get(streamId);
      if (!finish) return false;
      finish(frame);
      return true;
    }
    const started = performance.now();
    const rpc = body(frame.payload);
    const kind = rpc.get(1);
    if (kind !== "relay.pty" && kind !== "relay.tcp") return false;
    let stop: Binding["stop"] | undefined;
    let reserved: number | undefined;
    try {
      const routing = this.host.routing;
      const params = record(rpc.get(3));
      const route = record(rpc.get(5));
      const target = route.get(1);
      const path = route.get(2);
      const mask = uint(route.get(3), 8191);
      if (!session.profiles?.get(profile(kind)) || !supported(session)) throw error(E.ERR_PROFILE_UNSUPPORTED);
      if (!(BigInt(mask) & scope(kind))) throw error(E.ERR_SCOPE_DENIED);
      const id = uint(params.get(1), 0x7fffffff);
      const from = session.peer!;
      if (!routing || this.host.direct(from) !== session || !Array.isArray(path) || !path.every(v => typeof v === "string" && v)
        || typeof target !== "string" || !validPath(path, routing.local, from, target)
        || id < base || id % 2 === Number(this.host.upstream(session))) throw error(E.ERR_SCOPE_DENIED);
      const source = path[0];
      if (routing.revoked(source) || routing.revoked(target)) throw error(E.ERR_PEER_REVOKED);
      if (kind === "relay.pty" && source !== from && !routing.next(source) && this.host.full(from)) {
        const waiting = this.waitForSource(session, id, source, target, signal);
        reserved = id;
        await waiting.ready;
        waiting.release();
        signal.throwIfAborted();
        if (routing.revoked(source) || routing.revoked(target)) throw error(E.ERR_PEER_REVOKED);
      }
      const hop = target === routing.local ? undefined : routing.next(target);
      const next = hop && this.host.direct(hop);
      if (target !== routing.local && !next) throw error(E.ERR_UPGRADE_REQUIRED);
      if (next && (!supported(next) || !next.profiles?.get(profile(kind)))) throw error(E.ERR_PROFILE_UNSUPPORTED);
      if (hop && (path.includes(hop) || path.length >= 8)) throw error(E.ERR_SCOPE_DENIED);
      const capability = kind === "relay.pty" ? "remote_pty" : "service_forward_v2";
      const allowed = (nextRoute?: RouteResolver) => this.host.direct(from) === session && this.host.full(from) && this.host.full(source)
        && !!routing.source(source, from, capability)?.includes(capability)
        && (!hop || (this.host.full(hop) && this.host.full(target) && (nextRoute ?? (peer => routing.next(peer)))(target) === hop));
      const other = next ? { session: next, id: this.allocate(next, true) } : undefined;
      const setup = new AbortController();
      stop = this.bind({ session, id, reserved: reserved !== undefined }, source, kind, allowed, setup, other);
      if (!other && kind === "relay.tcp") session.bindTcpRelay(id, setup.signal);
      const remaining = remainingBudget(started, uint(rpc.get(2)));
      if (!remaining) throw error(E.ERR_DEADLINE_EXCEEDED);
      const remote = other ? await this.request(other, kind, target, [...path, routing.local], remaining,
        AbortSignal.any([signal, setup.signal])) : id;
      signal.throwIfAborted();
      if (!allowed() || StreamRelay.routes.get(session)?.get(id)?.stop !== stop) throw error(E.ERR_SCOPE_DENIED);
      session.send({ lane: 2, frameType: 2, streamId, flags: 0, payload: fields(tuple(remote)) });
    } catch (cause) {
      // The incoming leg gets the typed RPC error. Sending a reset first
      // would turn that failure into cancellation at the previous gateway.
      stop?.(signal.aborted ? undefined : session);
      if (!stop && reserved !== undefined) session.retireRelayStream(reserved);
      const code = cause instanceof Error && "code" in cause && typeof cause.code === "number"
        && Object.hasOwn(wireRetryable, cause.code) ? cause.code as E : E.ERR_SCOPE_DENIED;
      if (!signal.aborted) session.send({ lane: 2, frameType: 3, streamId, flags: 0,
        payload: encodeWireError({ code, retryable: wireRetryable[code] }) });
    }
    return true;
  }
}
