import { failure } from "@pwragent/federation/pwf3/cbor";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import type { ConnectBridge, ThreadCall } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { decodeNativeRequest, encodeNativeResponse } from "@pwragent/federation/pwf3-transport/native-rpc";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, wireRetryable, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { route as routeSchema } from "@pwragent/shared/contracts/pwf3-registry";
import { deviceCallerNamespace } from "./pwf3-thread-authority";

// Slots are separate from the local reads and counted per owner. A stalled
// computer must never keep any phone from reading threads anywhere else.
const maxRelayed = 8;

const methods = new Set<unknown>(["thread.history", "command.dispatch", "command.receipt"] satisfies Parameters<ThreadCall>[0][]);

/**
 * The gateway side of §11.3.2 thread access. Forward typed calls from a
 * verified phone to one directly connected owner. The owner authorizes the
 * attested phone again. A call is attempted once and never replayed.
 */
export class ConnectRelay {
  private readonly servers = new Map<Session, NativeSubscriptionServer>();
  private readonly active = new Map<string, number>();

  constructor(private readonly port: { local(): string; threads: ConnectBridge["ownerThreads"] }) {}

  private live(phone: Session, owner: string) {
    phone.refresh();
    return this.port.threads(phone, owner);
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal, phone: Session) {
    const { streamId } = frame;
    const started = performance.now();
    let result: Pwf3IpcResult<DetCbor>;
    try {
      result = await this.forward(body(frame.payload), signal, phone, started);
    } catch {
      result = failure(E.ERR_INVALID_REQUEST);
    }
    if (signal.aborted) return;
    phone.send({ lane: 2, flags: 0, streamId, frameType: result.ok ? 2 : 3,
      payload: result.ok ? fields(result.value) : encodeWireError({ ...result.error, retryable: wireRetryable[result.error.code] }) });
  }

  private async forward(envelope: ReturnType<typeof body>, signal: AbortSignal, phone: Session,
    started: number): Promise<Pwf3IpcResult<DetCbor>> {
    const method = envelope.get(1) as Parameters<ThreadCall>[0];
    const params = envelope.get(3)!;
    const caller = phone.peer && deviceCallerNamespace(phone.peer);
    const local = this.port.local();
    if (!methods.has(method) || !caller || !local) return failure(E.ERR_SCOPE_DENIED);
    const route = decodeValue(routeSchema, envelope.get(5)!);
    // The phone names a destination and a ceiling, never who it is.
    if (route.path.length !== 1 || route.path[0] !== phone.peer || route.delegatedCaller !== undefined
      || route.destination === local) return failure(E.ERR_SCOPE_DENIED);
    if (method !== "thread.history" && !(params instanceof Map
      && params.get(1) === "turn.start" && params.get(2) === route.destination)) return failure(E.ERR_SCOPE_DENIED);
    const call = decodeNativeRequest(phone, "incoming", method, params);
    if (!call.ok) return call;
    const owner = this.live(phone, route.destination);
    if (owner === "offline") return failure(E.ERR_PEER_OFFLINE);
    if (owner === "denied") return failure(E.ERR_SCOPE_DENIED);
    const required = call.value.operation.requiredGrantScopes;
    const mask = BigInt(owner.grant) & route.effectiveScopeMask & phone.receiveScopes;
    if ((mask & required) !== required) return failure(E.ERR_SCOPE_DENIED);
    const budget = Number(envelope.get(2)) - Math.ceil(performance.now() - started);
    if (!(budget > 0)) return failure(E.ERR_DEADLINE_EXCEEDED);
    const { destination } = route;
    const active = this.active.get(destination) ?? 0;
    if (active >= maxRelayed) return failure(E.ERR_OVERLOADED_BUSY);
    this.active.set(destination, active + 1);
    try {
      const reply = await owner.call(method, call.value.request, budget, signal, {
        target: route.destination, path: [phone.peer!, local], effectiveScopeMask: mask, delegatedCaller: caller,
      });
      // The link or a grant can change while the owner works. A
      // stale authorization delivers nothing, including a refusal's detail.
      const current = this.live(phone, route.destination);
      if (current === "offline") return failure(E.ERR_PEER_DISCONNECTED);
      if (current === "denied" || (BigInt(current.grant) & phone.receiveScopes & required) !== required) return failure(E.ERR_SCOPE_DENIED);
      // A replaced link cannot vouch for an answer from the previous one.
      if (current.session !== owner.session) return failure(E.ERR_PEER_DISCONNECTED);
      return reply.ok ? encodeNativeResponse(call.value, reply.value, false) : failure(reply.error.code);
    } finally {
      const left = this.active.get(destination)! - 1;
      if (left) this.active.set(destination, left);
      else this.active.delete(destination);
    }
  }

  async open(frame: Pwf3Frame, signal: AbortSignal, phone: Session) {
    let server = this.servers.get(phone);
    if (!server) {
      const caller = deviceCallerNamespace(phone.peer!);
      const local = this.port.local();
      if (!caller || !local) return phone.close();
      // One server per phone session: next hops depend on who is asking.
      server = new NativeSubscriptionServer({
        localId: local,
        authorize: (session, path, { owner, topic }) => {
          if (session !== phone || path.length !== 1 || path[0] !== phone.peer) return;
          const target = topic === "thread" && owner !== local ? this.live(phone, owner) : "denied";
          return { caller, grants: target === "denied" ? 0n : target === "offline" ? 3n : BigInt(target.grant) & 3n };
        },
        routes: owner => {
          const target = this.live(phone, owner);
          return typeof target === "string" ? [] : [target.session];
        },
      });
      this.servers.set(phone, server);
    }
    await server.handle(frame, signal, phone);
  }

  refresh() {
    for (const server of this.servers.values()) server.refresh();
  }

  closed(phone: Session) {
    this.servers.delete(phone);
  }
}
