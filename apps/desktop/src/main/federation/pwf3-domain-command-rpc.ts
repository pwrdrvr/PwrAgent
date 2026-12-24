import { outgoingRoute, type CollectionRoute } from "@pwragent/federation/pwf3-navigation/rpc";
import { body, uint } from "@pwragent/federation/pwf3-navigation/wire";
import { CborSizeError, failure } from "@pwragent/federation/pwf3/cbor";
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

export class DomainCommandRpc {
  private readonly pending = new Map<number, { call: NativeCall; grants: bigint; finish: (result: Result) => void }>();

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

  private async send(checked: Pwf3IpcResult<NativeCall>, budget: number, signal: AbortSignal): Promise<Result> {
    if (!checked.ok) return checked;
    const call = checked.value;
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    if (this.session.signal.aborted) return failure(E.ERR_PEER_DISCONNECTED);
    if (budget <= 0) return failure(E.ERR_DEADLINE_EXCEEDED);
    const hop = call.route;
    const id = this.nextId();
    return new Promise(resolve => {
      const cancel = () => finish(failure(E.ERR_CANCELLED));
      const finish = (result: Result) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", cancel);
        resolve(result);
      };
      this.pending.set(id, { call, grants: hop?.effectiveScopeMask ?? this.session.peerReceiveScopes, finish });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        this.session.request(id, call.method, budget, call.params, signal, hop);
      } catch {
        finish(failure(E.ERR_PEER_DISCONNECTED));
      }
    });
  }

  private reply(frame: Pwf3Frame) {
    const pending = this.pending.get(frame.streamId);
    if (!pending) return false;
    const { call, finish } = pending;
    try {
      const code = authorizeNative(this.session, "outgoing", call.method, call.params, call.route);
      if (code) finish(call.method === "command.dispatch" ? lost : failure(code));
      else if (call.method === "command.receipt" && (pending.grants & ~this.session.peerReceiveScopes)) {
        finish(failure(E.ERR_SCOPE_DENIED));
      } else if (frame.frameType === 3) {
        const error = decodeWireError(frame.payload);
        finish(error.ok ? { ok: false, error: error.value } : error);
      } else {
        const payload = body(frame.payload);
        const wire = payload.get(1);
        finish(frame.frameType === 2 && payload.size === 1 && wire !== undefined
          ? decodeNativeResponse(call, wire) : failure());
      }
    } catch {
      finish(failure());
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
    context: OwnerContext, budget: number, signal: AbortSignal): Promise<Result> {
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
      return next.send(checked, budget, signal);
    }
    if (!server.owner) return failure(E.ERR_PROFILE_UNSUPPORTED);
    switch (call.method) {
      case "domain.read":
        return { ok: true, value: await server.owner.read(call.request, context, signal) };
      case "command.dispatch":
        return { ok: true, value: await server.owner.dispatch(call.request, {
          ...context, route: route?.path ?? [context.authenticatedOrigin], deadlineAt: Date.now() + budget, signal,
        }) };
      case "command.receipt":
        return { ok: true, value: await server.owner.receipt(call.request, context) };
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
    let ran = false;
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
        const remaining = uint(envelope.get(2)) - Math.ceil(performance.now() - start);
        const response = await this.serve(server, call, route, context, remaining, signal);
        ran = call.method === "command.dispatch";
        const current = this.admit(server, call, route);
        if (current.callerNamespace !== context.callerNamespace || current.role !== context.role) denied();
        // Lookup omits the input that determined the original grant mask.
        // On any narrowing require a fresh lookup under current authority.
        if (call.method === "command.receipt" && (context.grants & ~current.grants)) denied();
        result = response.ok ? encodeNativeResponse(call, response.value, false,
          reportDropped) : response;
      }
    } catch (error) {
      // Authority that narrowed while the command ran withholds the receipt.
      // It cannot undo the command, so do not answer with a refusal.
      result = ran ? failure(E.ERR_INTERNAL) : errorResult(error);
    }
    if (!signal.aborted && !this.session.signal.aborted) {
      // A valid result can exceed the RPC byte limit once framed. Reply on
      // this stream so a batched reader can split without losing the session.
      let payload: Buffer;
      try {
        payload = result.ok ? fields(result.value) : encodeWireError(result.error);
      } catch (error) {
        if (!(error instanceof CborSizeError) || !result.ok) throw error;
        result = failure(E.ERR_ITEM_TOO_LARGE);
        payload = encodeWireError(result.error);
      }
      this.session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: result.ok ? 2 : 3,
        payload });
    }
    return true;
  }
}
