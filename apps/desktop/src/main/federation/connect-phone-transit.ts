import { failure } from "@pwragent/federation/pwf3/cbor";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import type { body } from "@pwragent/federation/pwf3-navigation/wire";
import type { ThreadCall } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { connectDevice, connectGrants } from "@pwragent/federation/pwf3-transport/connect-route";
import { decodeNativeRequest, type NativeRoute } from "@pwragent/federation/pwf3-transport/native-rpc";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3ConnectVersion, Pwf3ProfileId, WireErrorCode as E, wireRetryable,
  type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { ConnectStartAdmissions } from "./connect-start-admission";
import { route as routeSchema, voiceStart } from "@pwragent/shared/contracts/pwf3-registry";
import { remainingBudget, validPath, type Routing } from "./pwf3-stream-relay";
import { relayCeiling } from "./connect-phone-grants";

export type SiblingRoute = { via: string; version: number; revision: string };

export interface PhoneRouting {
  routing?: Routing;
  full(peer: string): boolean;
  phoneRoute?(owner: string): SiblingRoute | undefined;
  phoneGrant?(gateway: string, device: string): number;
}

export class ConnectPhoneTransit {
  // Each gateway gets its own budget. Forwarded starts may still be
  // outstanding when their owner calls back for admission.
  private readonly active = new WeakMap<Session, number>();
  private readonly returns = new WeakMap<Session, number>();

  private reserve(counts: WeakMap<Session, number>, gateway: Session) {
    const count = counts.get(gateway) ?? 0;
    if (count >= 8) return;
    counts.set(gateway, count + 1);
    return () => counts.set(gateway, counts.get(gateway)! - 1);
  }

  constructor(private readonly host: PhoneRouting,
    private readonly peers: ReadonlyMap<string, Session>,
    private readonly policy: (session: Session) => number,
    private readonly calls: (session: Session) => ThreadCall) {}

  private link(session: Session) {
    const peer = session.peer;
    if (!peer || this.peers.get(peer) !== session || session.signal.aborted
      || (session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) < Pwf3ConnectVersion.phoneRelay) return 0;
    return Number(connectGrants(BigInt(this.policy(session)) & session.receiveScopes & session.peerReceiveScopes) & 15n);
  }

  // Require the directory and reverse route to agree on exactly one live hub.
  private sibling(id: string, via: string) {
    const { routing } = this.host;
    if (!routing || id === routing.local || id === via || this.peers.has(id)
      || routing.revoked(id) || routing.revoked(via) || !this.host.full(id) || !this.host.full(via)
      || routing.next(id) !== via) return;
    const path = this.host.phoneRoute?.(id);
    if (!path || path.via !== via || path.version < Pwf3ConnectVersion.phoneRelay) return;
    const capabilities = routing.source(id, via);
    return { ...path, grant: relayCeiling(capabilities) };
  }

  route = (owner: string) => {
    const via = this.host.routing?.next(owner);
    if (!via || via === owner) return;
    const sibling = this.sibling(owner, via);
    if (sibling?.grant) return sibling;
  };

  // S authorizes the original pairing, never just the relay's permissions.
  grant(session: Session, gateway: string, device: string) {
    const via = session.peer;
    if (!via || !connectDevice.test(device) || !session.sessionBindingId) return 0;
    const origin = this.sibling(gateway, via);
    if (!origin?.grant) return 0;
    return (this.host.phoneGrant?.(gateway, device) ?? 0) & origin.grant & this.link(session);
  }

  returnSession(gateway: string) {
    const direct = this.peers.get(gateway);
    if (direct) return direct;
    const sibling = this.route(gateway);
    return sibling && this.peers.get(sibling.via);
  }

  // The destination can differ from the computer holding the card. Only
  // the issuing gateway has the one-use token and its original route binding.
  async reverse(session: Session, starts: ConnectStartAdmissions, params: DetCbor, signal: AbortSignal) {
    const ref = decodeValue(voiceStart, params);
    if (ref.gateway === session.localId && ref.destination === session.peer) return starts.accept(session, ref);
    let allowed = false;
    if (ref.gateway === session.localId) {
      // H attests S on a direct return call. Verify the directory before
      // consuming the token, which is bound to this very H session.
      const sibling = this.route(ref.destination);
      allowed = !!sibling && sibling.via === session.peer && sibling.grant === 15 && this.link(session) === 15
        && starts.accept(session, ref, ref.destination);
    } else if (session.peer === ref.destination) {
      const gateway = this.peers.get(ref.gateway);
      const live = () => !signal.aborted && gateway && gateway !== session && this.link(gateway) === 15 && this.link(session) === 15
        && this.host.routing?.next(ref.destination) === ref.destination && this.host.routing.next(ref.gateway) === ref.gateway;
      if (gateway && live()) {
        const release = this.reserve(this.returns, gateway);
        if (!release) return false;
        try {
          allowed = !!await starts.owner?.ask(gateway, params) && !!live();
        } finally {
          release();
        }
      }
    }
    return allowed;
  }

  private async forward(session: Session, route: NativeRoute, method: string, params: DetCbor, budget: number,
    signal: AbortSignal): Promise<Pwf3IpcResult<DetCbor>> {
    const started = performance.now();
    const { destination, path } = route;
    const { routing } = this.host;
    const next = this.peers.get(destination);
    if (!routing || !next || path.length !== 2 || !session.peer
      || !validPath(path, routing.local, session.peer, destination) || !connectDevice.test(path[0]!)
      || route.delegatedCaller !== "phone:" + path[0]) return failure(E.ERR_PEER_OFFLINE);
    const check = () => routing.next(destination) === destination && routing.next(session.peer!) === session.peer
      ? this.link(session) & this.link(next) & Number(route.effectiveScopeMask & 15n) : 0;
    const mask = check();
    if ((mask & 3) !== 3) return failure(E.ERR_PEER_OFFLINE);
    const outbound = { ...route, path: [...path, routing.local], effectiveScopeMask: BigInt(mask) };
    const result = await this.calls(next)(method, params, remainingBudget(started, budget),
      AbortSignal.any([signal, session.signal]), outbound);
    if ((check() & mask) !== mask) return failure(E.ERR_PEER_DISCONNECTED);
    return result;
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal, session: Session, envelope: ReturnType<typeof body>) {
    const wire = envelope.get(5);
    if (!(wire instanceof Map) || wire.get(1) === session.localId) return false;
    const path = wire.get(2);
    if (!Array.isArray(path) || typeof path[0] !== "string" || !connectDevice.test(path[0])) return false;
    let result: Pwf3IpcResult<DetCbor> = failure(E.ERR_PEER_OFFLINE);
    const release = this.reserve(this.active, session);
    if (release) {
      try {
        const method = envelope.get(1), params = envelope.get(3)!;
        if (typeof method === "string") {
          const call = decodeNativeRequest(session, "incoming", method, params, wire);
          if (call.ok && call.value.connect === "owner") {
            result = await this.forward(session, decodeValue(routeSchema, wire), method, params, Number(envelope.get(2)), signal);
          }
        }
      } finally {
        release();
      }
    } else result = failure(E.ERR_OVERLOADED_BUSY);
    if (!signal.aborted) session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: result.ok ? 2 : 3,
      payload: result.ok ? fields(result.value) : encodeWireError({ ...result.error, retryable: wireRetryable[result.error.code] }) });
    return true;
  }
}
