import { Pwf3FrameType, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, close, getPwf3Operation, PeerRole, reset, resolvePwf3Stream, route,
  type ReplayCursor,
} from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, SchemaError, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { decodeCbor, encodeCbor } from "../pwf3/cbor";
import type { Pwf3Frame } from "../pwf3/codec";
import { unwrap } from "./mux";
import { authorizeNative } from "./native-rpc";
import type { Session } from "./session";

const { SUB_OPEN, SUB_ACK, EVENT_BATCH, SUB_CLOSE, SUB_RESET } = Pwf3FrameType.EventStream;
type Stream = ReturnType<typeof resolvePwf3Stream>;
type Feed = Stream & { task: AbortController; session: Session; routed: boolean };

export function subscriptionReset(subId: number, reasonCode: E, current = { epoch: 0n, seq: 0n }): Pwf3Frame {
  return { lane: 3, frameType: SUB_RESET, streamId: 0, flags: 0,
    payload: encodeCbor(encodeValue(reset, { subId, current, reasonCode })) };
}

// IDs belong to subscribers. Both ends can independently open the same ID.
// Profiles and roles are immutable on the link. Only grants can narrow.
export class NativeSubscriptions {
  private readonly published = new Map<number, Feed>();
  private readonly watched = new Map<number, Feed>();
  // A peer may already have detached when our reset crosses its close.
  // Bound this history by the maximum number of simultaneous feeds.
  private readonly resetIds = new Set<number>();
  private readonly routedResetIds = new Set<number>();

  private rememberReset(id: number, routed: boolean) {
    this.resetIds.add(id);
    if (this.resetIds.size > 4096) {
      const oldest = this.resetIds.values().next().value!;
      this.resetIds.delete(oldest);
      this.routedResetIds.delete(oldest);
    }
    if (routed) {
      this.routedResetIds.add(id);
      if (this.routedResetIds.size > 4096) this.routedResetIds.delete(this.routedResetIds.values().next().value!);
    } else {
      this.routedResetIds.delete(id);
    }
  }

  revoke(local: boolean, lost: bigint) {
    const feeds = local ? this.published : this.watched;
    for (const [id, feed] of feeds) {
      if (!(feed.operation.requiredGrantScopes & lost)) continue;
      feeds.delete(id);
      feed.task.abort();
      const frame = subscriptionReset(id, E.ERR_SCOPE_DENIED);
      if (local) {
        this.rememberReset(id, feed.routed);
        feed.session.send(frame, undefined, feed.routed);
      } else handleSubscriptionReply(frame, feed.session);
    }
  }

  close() {
    for (const feeds of [this.published, this.watched]) {
      for (const feed of feeds.values()) feed.task.abort();
      feeds.clear();
    }
    this.routedResetIds.clear();
  }

  isInboundRouted(frame: Pwf3Frame): boolean {
    const decoded = decodeCbor(frame.payload);
    if (!decoded.ok || !(decoded.value instanceof Map)) return false;
    const map = decoded.value;
    if (frame.frameType === SUB_OPEN) return map.has(5);
    const id = map.get(1);
    if (typeof id !== "number" || !Number.isInteger(id)) return false;
    const local = frame.frameType === SUB_CLOSE;
    const feed = (local ? this.published : this.watched).get(id);
    if (feed) return feed.routed;
    return local && this.routedResetIds.has(id);
  }

  // undefined delegates numeric inventory feeds to EventStream. null drops
  // late native data after close, reset or revocation.
  admit(session: Session, sending: boolean, type: number, id: number, map: Map<number, DetCbor>,
    supportsNative?: (method: string) => boolean) {
    const local = (type === SUB_OPEN || type === SUB_CLOSE) !== sending;
    const feeds = local ? this.published : this.watched;
    const topic = map.get(2);
    let feed = feeds.get(id);
    if (local && type === SUB_RESET && topic instanceof Map) {
      this.rememberReset(id, Boolean(feed?.routed || this.routedResetIds.has(id)));
    }
    if (type === SUB_OPEN) {
      // Including reuse by a numeric inventory subscription.
      if (local) {
        this.resetIds.delete(id);
        this.routedResetIds.delete(id);
      }
      if (typeof topic !== "string") return;
      const routed = map.has(5);
      const method = topic === "thread" ? "thread.subscribe" : "events.subscribe";
      const denied = subscriptionError(session, sending, method, map);
      if (denied) return { error: denied, routed };
      if (local && supportsNative && !supportsNative(method)) return { error: E.ERR_PROFILE_UNSUPPORTED, routed };
      if (feed) return { error: E.ERR_INVALID_REQUEST, routed };
      if (feeds.size >= 4096) return { error: E.ERR_OVERLOADED_BUSY, routed };
      const stream = resolvePwf3Stream(method, map, session.features, session.profiles?.get(1));
      feed = { ...stream, session, task: new AbortController(), routed };
      feeds.set(id, feed);
    } else if (!feed) {
      if (local && type === SUB_CLOSE && this.resetIds.has(id)) return null;
      if (type === EVENT_BATCH && map.has(6)) return null;
      if (topic instanceof Map && (type === SUB_ACK || type === SUB_RESET)) {
        if (!sending || type !== SUB_RESET) return null;
        decodeValue(reset, map);
        return { required: 0n, signal: session.signal, routed: this.routedResetIds.has(id) };
      }
      return;
    } else if (type === SUB_CLOSE || type === SUB_RESET) {
      if (type === SUB_CLOSE) decodeValue(close, map);
      else decodeValue(reset, map);
      const routed = feed.routed;
      feeds.delete(id);
      feed.task.abort();
      return { required: 0n, signal: session.signal, routed };
    } else if (type === SUB_ACK) {
      decodeValue(feed.operation.responseSchema, map);
    } else {
      try {
        feed.validate(map);
      } catch (error) {
        if (!(error instanceof SchemaError)) throw error;
        return { invalidBatch: true, routed: feed.routed } as const;
      }
    }
    return { required: feed.operation.requiredGrantScopes, signal: feed.task.signal, routed: feed.routed };
  }
}

export type SubscriptionRoute = Infer<typeof route>;
export interface SubscriptionTarget {
  owner: string;
  topic: string;
  scope: unknown;
}
export interface SubscriptionOpen {
  subId: number;
  topic: string;
  scope: unknown;
  resume: ReplayCursor;
  route?: SubscriptionRoute;
}

export function subscriptionMethod(topic: string) {
  return topic === "thread" ? "thread.subscribe" : "events.subscribe";
}

export function openParams(request: SubscriptionOpen) {
  const op = getPwf3Operation(subscriptionMethod(request.topic), request.topic);
  if (!op) throw new RangeError("Unknown subscription topic");
  return encodeValue(op.requestSchema, request) as Map<number, DetCbor>;
}

export function eventFrame(frameType: number, wire: DetCbor): Pwf3Frame {
  return { lane: 3, frameType, streamId: 0, flags: 0, payload: encodeCbor(wire) };
}

export function eventFields(frame: Pwf3Frame) {
  const fields = unwrap(decodeCbor(frame.payload));
  if (!(fields instanceof Map)) throw new RangeError("Invalid subscription payload");
  return fields;
}

// Opt in from the router's Session.ready hook. Only routed requests can
// transit a gateway. The router must authenticate the actual origin and
// destination before selecting a log or forwarding this link's request.
const routers = new WeakSet<Session>();
export function enableSubscriptionRouting(session: Session) {
  routers.add(session);
}

export function subscriptionError(session: Session, sending: boolean, method: string, map: Map<number, DetCbor>) {
  if (!map.has(5)) return authorizeNative(session, sending ? "outgoing" : "incoming", method, map);
  if (!session.profiles || !session.peerRole || (!sending && !routers.has(session))) return E.ERR_SCOPE_DENIED;
  const caller = sending ? session.role : session.peerRole;
  const responder = sending ? session.peerRole : session.role;
  const path = map.get(5);
  const hops = path instanceof Map ? path.get(2) : undefined;
  if (!Array.isArray(hops) || (caller === PeerRole.gateway && hops.length < 2)
    || (hops.length > 1 && caller !== PeerRole.gateway && caller !== PeerRole.dual)) return E.ERR_SCOPE_DENIED;
  return authorizePwf3Operation(caller === PeerRole.gateway ? PeerRole.client : caller,
    { profiles: session.profiles, coreFeatureBits: session.features },
    sending ? session.peerReceiveScopes : session.receiveScopes, method, map,
    responder === PeerRole.gateway ? PeerRole.owner : responder);
}

type Receiver = (type: number, fields: Map<number, DetCbor>) => void | Promise<void>;
interface Link {
  next: number;
  receivers: Map<number, Receiver>;
}
const links = new WeakMap<Session, Link>();

// Share a monotonic allocator between local viewers and forwarded opens.
// Retired IDs are never recycled within a session.
export function watchSubscription(session: Session, request: Omit<SubscriptionOpen, "subId">,
  signal: AbortSignal, receive: (type: number, fields: Map<number, DetCbor>, params: Map<number, DetCbor>) => void | Promise<void>) {
  signal.throwIfAborted();
  session.signal.throwIfAborted();
  let link = links.get(session);
  if (!link) {
    const receivers = new Map<number, Receiver>();
    link = { next: 0x80000000, receivers };
    links.set(session, link);
    session.signal.addEventListener("abort", () => {
      for (const [id, receiver] of receivers) {
        receiver(SUB_RESET, eventFields(subscriptionReset(id, E.ERR_PEER_DISCONNECTED)));
      }
      receivers.clear();
    }, { once: true });
  }
  const subId = link.next++;
  const params = openParams({ ...request, subId });
  const frame = eventFrame(SUB_OPEN, params);
  if (frame.payload.length > 65536) throw new RangeError("Subscription request too large");
  const receivers = link.receivers;
  const stop = () => {
    if (receivers.delete(subId) && !session.signal.aborted) {
      session.send(eventFrame(SUB_CLOSE, encodeValue(close, { subId })));
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  receivers.set(subId, (type, fields) => {
    if (type === SUB_RESET) {
      receivers.delete(subId);
      signal.removeEventListener("abort", stop);
    }
    return receive(type, fields, params);
  });
  session.send(frame);
  return params;
}

// Use in Session.handle on a subscriber or a router. Numeric inventory
// subscriptions and the opposite direction's IDs remain independent.
export function handleSubscriptionReply(frame: Pwf3Frame, session: Session) {
  if (frame.lane !== 3 || frame.frameType === SUB_OPEN || frame.frameType === SUB_CLOSE) return false;
  const fields = eventFields(frame);
  const receive = links.get(session)?.receivers.get(fields.get(1) as number);
  if (!receive) return false;
  // Session returns inbound credit when its handler settles. A forwarder
  // holds it until the corresponding downstream write has completed.
  const pending = receive(frame.frameType, fields);
  return pending ? pending.then(() => true) : true;
}
