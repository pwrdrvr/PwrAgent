import { createHash } from "node:crypto";
import { outgoingRoute, type CollectionRoute } from "@pwragent/federation/pwf3-navigation/rpc";
import { body, uint } from "@pwragent/federation/pwf3-navigation/wire";
import {
  CborSizeError, decodeStreamedCbor, DOMAIN_READ_CHUNK_BYTES, encodeCbor, encodeStreamedCbor, failure, MAX_STREAMED_CBOR_BYTES,
} from "@pwragent/federation/pwf3/cbor";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import {
  authorizeNative, decodeNativeRequest, decodeNativeResponse, encodeNativeRequest, encodeNativeResponse,
  type NativeCall,
} from "@pwragent/federation/pwf3-transport/native-rpc";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, wireRetryable, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, PeerRole, route as routeSchema, type Dispatch, type DomainRead, type Lookup, type Receipt,
} from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import { reportDropped } from "../app-server/pwf3-reply-drift";
import type { DomainDispatcher, OwnerContext, QueryResult } from "../app-server/pwf3-domain-dispatch";

type Method = "domain.read" | "command.dispatch" | "command.receipt";
type Call = { [M in Method]: NativeCall<M> }[Method];
type Result = Pwf3IpcResult<unknown>;
type DomainRoute = CollectionRoute & { delegatedCaller?: string };

export interface DomainServer {
  local: string;
  owner?: Pick<DomainDispatcher, "read" | "dispatch"> & {
    receipt(lookup: Lookup, context: OwnerContext): Receipt | Promise<Receipt>;
  };
  // Verify the live reverse route, enrollment and target policy on this
  // pinned session. Derive the namespace from the ingress pin or an
  // authorized transit gateway's attestation, never from request.callerScope.
  authenticate(session: Session, route: DomainRoute | undefined, call: Call): OwnerContext | undefined;
  next?(destination: string, path: readonly string[]): DomainCommandRpc | undefined;
}

function denied(): never {
  throw Object.assign(new Error("Denied domain request"), { code: E.ERR_SCOPE_DENIED });
}

// The dispatch left this process, and its answer cannot be used. Why the link
// closed or the authority changed says nothing about what the owner did, so
// this must never look like the owner's refusal.
const lost = failure(E.ERR_PEER_DISCONNECTED);

function errorResult(error: unknown) {
  if (error instanceof Error && "code" in error && typeof error.code === "number"
    && Object.hasOwn(wireRetryable, error.code)) return failure(error.code as E);
  return failure(error instanceof RangeError || error instanceof SchemaError ? E.ERR_INVALID_REQUEST : E.ERR_INTERNAL);
}

// Deterministic CBOR header for Map { 1 => <value> } (major 5 len 1, uint 1).
const SINGLE_FIELD_PREFIX = Buffer.from([0xa1, 0x01]);
const MAX_SINGLE_FRAME_BYTES = 256 * 1024;

type ReplyPayload = { kind: "value"; value: unknown } | { kind: "wire"; encoded: Buffer };

export class DomainCommandRpc {
  private readonly pending = new Map<number, {
    call: NativeCall; grants: bigint; chunks: Uint8Array[]; bytes: number; rawWire: boolean;
    stop: (code: E) => void; finish: (result: Result) => void;
  }>();

  constructor(private readonly session: Session, private readonly nextId: () => number) {}

  close() {
    for (const { call, finish } of this.pending.values()) {
      finish(call.method === "command.dispatch" ? lost : failure(this.session.closeCode ?? E.ERR_PEER_DISCONNECTED));
    }
  }

  read<Q extends DomainRead>(request: Q, budget: number, signal: AbortSignal, route?: CollectionRoute) {
    const call = encodeNativeRequest(this.session, "domain.read", request, outgoingRoute(this.session, route));
    return this.send(call, budget, signal) as Promise<Pwf3IpcResult<QueryResult<Q["tag"]>>>;
  }

  // Exactly one attempt. Even a retryable link error must be reconciled by
  // receipt with the original ID. Session owns timers, cancellation and IDs.
  dispatch(request: Dispatch, budget: number, signal: AbortSignal, route?: CollectionRoute) {
    const call = encodeNativeRequest(this.session, "command.dispatch", request, outgoingRoute(this.session, route));
    return this.send(call, budget, signal) as Promise<Pwf3IpcResult<Receipt>>;
  }

  receipt(request: Lookup, budget: number, signal: AbortSignal, route?: CollectionRoute) {
    const call = encodeNativeRequest(this.session, "command.receipt", request, outgoingRoute(this.session, route));
    return this.send(call, budget, signal) as Promise<Pwf3IpcResult<Receipt>>;
  }

  private async send(checked: Pwf3IpcResult<NativeCall>, budget: number, signal: AbortSignal, rawWire = false): Promise<Result> {
    if (!checked.ok) return checked;
    const call = checked.value;
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    if (this.session.signal.aborted) return failure(E.ERR_PEER_DISCONNECTED);
    if (budget <= 0) return failure(E.ERR_DEADLINE_EXCEEDED);
    const hop = call.route;
    const id = this.nextId();
    const controller = new AbortController();
    return new Promise(resolve => {
      const finish = (result: Result) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener("abort", cancel);
        resolve(result);
      };
      const stop = (code: E) => {
        finish(failure(code));
        controller.abort();
      };
      const cancel = () => stop(E.ERR_CANCELLED);
      this.pending.set(id, {
        call, grants: hop?.effectiveScopeMask ?? this.session.peerReceiveScopes,
        chunks: [], bytes: 0, rawWire, stop, finish,
      });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        this.session.request(id, call.method, budget, call.params, controller.signal, hop);
      } catch {
        stop(E.ERR_PEER_DISCONNECTED);
      }
    });
  }

  private reply(frame: Pwf3Frame) {
    const pending = this.pending.get(frame.streamId);
    if (!pending) return false;
    const { call, finish, stop, rawWire } = pending;
    try {
      const code = authorizeNative(this.session, "outgoing", call.method, call.params, call.route);
      if (code) {
        if (frame.frameType === 5) stop(code);
        else finish(call.method === "command.dispatch" ? lost : failure(code));
      } else if (call.method === "command.receipt" && (pending.grants & ~this.session.peerReceiveScopes)) {
        finish(failure(E.ERR_SCOPE_DENIED));
      } else if (frame.frameType === 3) {
        const error = decodeWireError(frame.payload);
        finish(error.ok ? { ok: false, error: error.value } : error);
      } else if (frame.frameType === 5) {
        if (call.method !== "domain.read") {
          stop(E.ERR_INVALID_REQUEST);
          return true;
        }
        const payload = body(frame.payload);
        const seq = payload.get(1);
        const chunk = payload.get(2);
        if (payload.size !== 2 || seq !== pending.chunks.length
          || !(chunk instanceof Uint8Array) || chunk.length === 0 || chunk.length > DOMAIN_READ_CHUNK_BYTES
          || pending.bytes + chunk.length > MAX_STREAMED_CBOR_BYTES) {
          stop(E.ERR_INVALID_REQUEST);
          return true;
        }
        pending.chunks.push(chunk);
        pending.bytes += chunk.length;
      } else if (frame.frameType === 2) {
        const payload = body(frame.payload);
        if (pending.chunks.length > 0) {
          const chunkCount = payload.get(1);
          const totalBytes = payload.get(2);
          const digest = payload.get(3);
          if (call.method !== "domain.read" || payload.size !== 3
            || chunkCount !== pending.chunks.length || totalBytes !== pending.bytes
            || !(digest instanceof Uint8Array) || digest.length !== 32) {
            finish(failure(E.ERR_INVALID_REQUEST));
            return true;
          }
          const assembled = Buffer.concat(pending.chunks, pending.bytes);
          const actualDigest = createHash("sha256").update(assembled).digest();
          if (!actualDigest.equals(digest)) {
            finish(failure(E.ERR_INVALID_REQUEST));
            return true;
          }
          const decoded = decodeStreamedCbor(assembled, MAX_STREAMED_CBOR_BYTES);
          if (!decoded.ok) {
            finish(decoded);
            return true;
          }
          const validated = decodeNativeResponse(call, decoded.value);
          finish(validated.ok && rawWire ? { ok: true, value: assembled } : validated);
        } else {
          const wire = payload.get(1);
          if (payload.size !== 1 || wire === undefined) {
            finish(failure());
            return true;
          }
          const validated = decodeNativeResponse(call, wire);
          finish(validated.ok && rawWire ? { ok: true, value: encodeCbor(wire) } : validated);
        }
      } else {
        finish(failure());
      }
    } catch {
      if (frame.frameType === 5) stop(E.ERR_PROTOCOL_VIOLATION);
      else finish(failure());
    }
    return true;
  }

  private admit(server: DomainServer, call: Call, route?: DomainRoute) {
    const session = this.session;
    if (!session.peer || !session.profiles || server.local !== session.localId) denied();
    const context = server.authenticate(session, route, call);
    if (!context || context.authenticatedOrigin !== (route?.path[0] ?? session.peer)) denied();
    if (route && route.path.length > 1 && route.delegatedCaller !== context.callerNamespace) denied();
    if (call.method !== "domain.read" && (call.request.owner !== (route?.target ?? server.local)
      || call.request.callerScope !== context.callerNamespace)) denied();
    const grants = context.grants & session.receiveScopes & (route?.effectiveScopeMask ?? 8191n);
    const forwarding = route && route.target !== server.local;
    const code = authorizeNative(session, "incoming", call.method, call.params, call.route)
      ?? authorizePwf3Operation(context.role, { profiles: session.profiles, coreFeatureBits: session.features },
        grants, call.method, call.params, forwarding ? PeerRole.owner : session.role);
    if (code) throw Object.assign(new Error("Domain admission failed"), { code });
    return { ...context, grants };
  }

  private async serve(server: DomainServer, call: Call, route: CollectionRoute | undefined,
    context: OwnerContext, budget: number, signal: AbortSignal): Promise<Pwf3IpcResult<ReplyPayload>> {
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    if (budget <= 0) return failure(E.ERR_DEADLINE_EXCEEDED);
    if (route && route.target !== server.local) {
      if (route.path.length >= 8 || (this.session.role !== PeerRole.dual && this.session.role !== PeerRole.gateway)) denied();
      const path = [...route.path, server.local];
      const next = server.next?.(route.target, path);
      if (!next) return failure(E.ERR_PEER_OFFLINE);
      if (next.session.localId !== server.local) denied();
      const wireRoute = encodeValue(routeSchema, {
        destination: route.target, path, effectiveScopeMask: context.grants & next.session.peerReceiveScopes,
        ...(context.callerNamespace === undefined ? {} : { delegatedCaller: context.callerNamespace }),
      });
      const checked = decodeNativeRequest(next.session, "outgoing", call.method, call.params, wireRoute);
      // For relayed domain.read, upstream already verified canonical CBOR and
      // the closed schema; retain the validated CBOR bytes to avoid re-walking
      // and re-encoding large responses at every gateway hop.
      const relayed = await next.send(checked, budget, signal, call.method === "domain.read");
      if (!relayed.ok) return relayed;
      return call.method === "domain.read" && Buffer.isBuffer(relayed.value)
        ? { ok: true, value: { kind: "wire", encoded: relayed.value } }
        : { ok: true, value: { kind: "value", value: relayed.value } };
    }
    if (!server.owner) return failure(E.ERR_PROFILE_UNSUPPORTED);
    switch (call.method) {
      case "domain.read":
        return { ok: true, value: { kind: "value", value: await server.owner.read(call.request, {
          ...context, route: route?.path ?? [context.authenticatedOrigin],
        }, signal) } };
      case "command.dispatch":
        return { ok: true, value: { kind: "value", value: await server.owner.dispatch(call.request, {
          ...context, route: route?.path ?? [context.authenticatedOrigin], monotonicDeadline: performance.now() + budget, signal,
        }) } };
      case "command.receipt":
        return { ok: true, value: { kind: "value", value: await server.owner.receipt(call.request, context) } };
    }
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal, server: DomainServer) {
    if (frame.lane !== 2) return false;
    if (frame.frameType !== 1) return this.reply(frame);
    const start = performance.now();
    const envelope = body(frame.payload);
    const method = envelope.get(1);
    if (method !== "domain.read" && method !== "command.dispatch" && method !== "command.receipt") return false;
    let result: Pwf3IpcResult<DetCbor>;
    let relayedEncoded: Buffer | undefined;
    let ran = false;
    let admittedCall: Call | undefined;
    let admittedRoute: DomainRoute | undefined;
    let admittedContext: OwnerContext | undefined;
    try {
      const params = envelope.get(3);
      if (params === undefined) throw new RangeError();
      const checked = decodeNativeRequest(this.session, "incoming", method, params, envelope.get(5));
      if (!checked.ok) result = checked;
      else {
        // decodeNativeRequest resolved this exact method and its closed schema.
        const call = checked.value as Call;
        if (envelope.has(4) && (call.method === "domain.read" || envelope.get(4) !== call.request.requestId)) {
          throw new RangeError();
        }
        const route = call.route && {
          target: call.route.destination, path: call.route.path, delegatedCaller: call.route.delegatedCaller,
          effectiveScopeMask: call.route.effectiveScopeMask & this.session.receiveScopes,
        };
        const context = this.admit(server, call, route);
        admittedCall = call;
        admittedRoute = route;
        admittedContext = context;
        const remaining = uint(envelope.get(2)) - Math.ceil(performance.now() - start);
        const response = await this.serve(server, call, route, context, remaining, signal);
        // A reader may finish after cancellation. Skip projecting and validating
        // its entire result once there is no caller left to receive it.
        if (call.method === "domain.read" && signal.aborted) return true;
        ran = call.method === "command.dispatch";
        const current = this.admit(server, call, route);
        if (current.callerNamespace !== context.callerNamespace || current.role !== context.role) denied();
        // Lookup omits the input that determined the original grant mask.
        // On any narrowing require a fresh lookup under current authority.
        if (call.method === "command.receipt" && (context.grants & ~current.grants)) denied();
        if (!response.ok) {
          result = response;
        } else if (response.value.kind === "wire") {
          relayedEncoded = response.value.encoded;
          result = { ok: true, value: null };
        } else {
          result = encodeNativeResponse(call, response.value.value, false, reportDropped);
        }
      }
    } catch (error) {
      // Authority that narrowed while the command ran withholds the receipt.
      // It cannot undo the command, so do not answer with a refusal.
      result = ran ? failure(E.ERR_INTERNAL) : errorResult(error);
    }
    if (!signal.aborted && !this.session.signal.aborted) {
      if (!result.ok) {
        this.session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: 3, payload: encodeWireError(result.error) });
      } else if (admittedCall?.method === "domain.read" && admittedContext) {
        // Encode once into bounded canonical CBOR (up to 32 MiB): send as a
        // single RPC_OK frame when it fits in 256 KiB, or stream 240 KiB
        // RPC_STREAM_ITEM chunks followed by a manifest RPC_OK otherwise.
        let encoded: Buffer;
        try {
          encoded = relayedEncoded ?? encodeStreamedCbor(result.value, MAX_STREAMED_CBOR_BYTES, 1);
        } catch (error) {
          if (!(error instanceof CborSizeError)) throw error;
          this.session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: 3, payload: encodeWireError(failure(E.ERR_ITEM_TOO_LARGE).error) });
          return true;
        }
        if (SINGLE_FIELD_PREFIX.length + encoded.length <= MAX_SINGLE_FRAME_BYTES) {
          this.session.send({
            lane: 2, streamId: frame.streamId, flags: 0, frameType: 2,
            payload: Buffer.concat([SINGLE_FIELD_PREFIX, encoded]),
          });
        } else {
          await this.sendChunkedRead(frame.streamId, encoded, server, admittedCall, admittedRoute, admittedContext, signal);
        }
      } else {
        let payload: Buffer;
        try {
          payload = fields(result.value);
        } catch (error) {
          if (!(error instanceof CborSizeError)) throw error;
          result = failure(E.ERR_ITEM_TOO_LARGE);
          payload = encodeWireError(result.error);
        }
        this.session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: result.ok ? 2 : 3, payload });
      }
    }
    return true;
  }

  private async sendChunkedRead(
    streamId: number,
    encoded: Buffer,
    server: DomainServer,
    call: Call,
    route: DomainRoute | undefined,
    context: OwnerContext,
    signal: AbortSignal,
  ) {
    const digest = createHash("sha256").update(encoded).digest();
    const chunkCount = Math.ceil(encoded.length / DOMAIN_READ_CHUNK_BYTES);
    const recheck = () => {
      const current = this.admit(server, call, route);
      if (current.callerNamespace !== context.callerNamespace || current.role !== context.role) denied();
    };
    try {
      for (let seq = 0, offset = 0; offset < encoded.length; seq++, offset += DOMAIN_READ_CHUNK_BYTES) {
        if (signal.aborted || this.session.signal.aborted) return;
        recheck();
        const chunk = encoded.subarray(offset, Math.min(offset + DOMAIN_READ_CHUNK_BYTES, encoded.length));
        await this.session.sendStream({ lane: 2, streamId, flags: 0, frameType: 5, payload: fields(seq, chunk) });
      }
      if (signal.aborted || this.session.signal.aborted) return;
      recheck();
      this.session.send({
        lane: 2, streamId, flags: 0, frameType: 2,
        payload: fields(chunkCount, encoded.length, digest),
      });
    } catch (error) {
      if (signal.aborted || this.session.signal.aborted) return;
      // Discard any unsent chunks still queued in the mux before replying with the error.
      this.session.abortReply(streamId, errorResult(error).error.code);
    }
  }
}
