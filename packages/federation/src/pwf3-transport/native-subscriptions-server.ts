import { PWF3_SCHEDULED_RETURN_VERSION, Pwf3FrameType, Pwf3ProfileId, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  PeerRole, resolvePwf3Stream, validatePwf3Request,
} from "@pwragent/shared/contracts/pwf3-registry";
import { withPullRequestThreadsVersion } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { encodeCbor } from "../pwf3/cbor";
import type { Pwf3Frame } from "../pwf3/codec";
import type { ReplayLog } from "./replay-log";
import type { Session } from "./session";
import {
  enableSubscriptionRouting, eventFields, eventFrame, handleSubscriptionReply, openParams, subscriptionError,
  subscriptionMethod, subscriptionReset, watchSubscription, type SubscriptionOpen, type SubscriptionTarget,
} from "./subscriptions";

const { SUB_OPEN, SUB_CLOSE, SUB_ACK, SUB_RESET, EVENT_BATCH } = Pwf3FrameType.EventStream;
type Source<T = unknown> = Pick<ReplayLog<T, unknown>, "current" | "follow"> & {
  // Owner-local visibility can narrow independently of the link grant.
  // Without an event, check access to the projection itself.
  authorized?(event?: T): boolean;
};
type Registration = { source: Source; resets: Set<(code: E) => void> };

function permits(source?: Source, event?: unknown) {
  try {
    return !source?.authorized || source.authorized(event);
  } catch {
    // A failed owner projection must not interrupt revocation of other feeds.
    return false;
  }
}

export interface SubscriptionPolicy {
  localId: string;
  // Authenticate the origin against enrollment and the live reverse path.
  // Derive the namespace and target-specific rights independently of key 5.
  authorize(session: Session, path: readonly string[], target: SubscriptionTarget):
    { caller: string; grants: bigint } | undefined;
  routes?(owner: string): Iterable<Session>;
}

function projection(caller: string, target: SubscriptionTarget, scope: DetCbor) {
  return JSON.stringify([caller, target.owner, target.topic, encodeCbor(scope).toString("base64")]);
}

// Check the decoded field, never a positional key that may instead hold
// a thread, directory or run ID. A gateway compares against the final owner.
function matchesOwner({ owner, scope }: SubscriptionTarget) {
  return !scope || typeof scope !== "object" || !("owner" in scope) || scope.owner === owner;
}

export class NativeSubscriptionServer {
  private readonly sources = new Map<string, Registration>();
  private readonly checks = new Set<() => boolean>();

  constructor(private readonly policy: SubscriptionPolicy) {}

  // Install on every adjacent Session, including outgoing gateway links.
  readonly ready = enableSubscriptionRouting;

  // Register the very same log that supplies the corresponding Lane 2 read.
  // Unrelated producers never run a subscriber callback or serialize a frame.
  register<T>(caller: string, target: SubscriptionTarget, source: Source<T>) {
    if (!caller || target.owner !== this.policy.localId || !matchesOwner(target)) {
      throw new RangeError("Invalid subscription source");
    }
    const { topic, scope } = target;
    const params = openParams({ subId: 0, topic, scope, resume: { epoch: 0n, seq: 0n } });
    const key = projection(caller, target, params.get(3)!);
    if (this.sources.has(key)) throw new Error("Duplicate subscription source");
    // The same log may back several projections or be registered again
    // after a detach. Only this registration owns its followers.
    const registration: Registration = { source, resets: new Set() };
    this.sources.set(key, registration);
    return (reason: typeof E.ERR_SCOPE_DENIED | typeof E.ERR_CURSOR_EXPIRED = E.ERR_CURSOR_EXPIRED) => {
      if (this.sources.get(key) !== registration) return;
      this.sources.delete(key);
      // A failed projection can unregister from inside its authorization
      // callback. Detach followers without invoking the removed policy again.
      for (const reset of registration.resets) reset(reason);
    };
  }

  // Call on owner policy, interest or route changes. Session itself revokes
  // directional grants synchronously, including queued frames.
  refresh() {
    for (const check of this.checks) check();
  }

  readonly handle = async (frame: Pwf3Frame, signal: AbortSignal, session: Session) => {
    if (frame.lane !== 3 || signal.aborted) return false;
    if (frame.frameType !== SUB_OPEN) {
      // Session aborts the matching publisher's signal before SUB_CLOSE.
      // Its terminal frame carries the lifetime signal. Inventory frames
      // instead carry the data-scope signal and must fall through.
      if (frame.frameType === SUB_CLOSE) return signal === session.signal;
      return handleSubscriptionReply(frame, session);
    }
    const params = eventFields(frame);
    const topic = params.get(2);
    if (typeof topic !== "string") return false;
    const method = subscriptionMethod(topic);
    const request = validatePwf3Request(method, params) as SubscriptionOpen;
    const { subId, scope, resume, route } = request;
    const { operation: op, validate } = resolvePwf3Stream(method, params, session.features, session.profiles?.get(1));
    const required = op.requiredGrantScopes;
    const { localId } = this.policy;
    const owner = route?.destination ?? localId;
    const path = route?.path ?? [session.peer!];
    const target = { owner, topic, scope };
    const reject = (code: E) => {
      session.send(subscriptionReset(subId, code));
      return true;
    };
    const wireScope = params.get(3);
    if (owner === localId && !op.allowedResponderRoles.includes(session.role)) return reject(E.ERR_SCOPE_DENIED);
    if (path.at(-1) !== session.peer || path.includes(localId)
      || (path.length === 1 && route?.delegatedCaller !== undefined)
      || (path.length > 1 && session.peerRole !== PeerRole.gateway && session.peerRole !== PeerRole.dual)
      || (owner !== localId && (path.length >= 8 || (session.role !== PeerRole.gateway && session.role !== PeerRole.dual)))
      || !matchesOwner(target)) return reject(E.ERR_SCOPE_DENIED);

    const access = () => this.policy.authorize(session, path, target);
    const identity = access();
    if (!identity || (path.length > 1 && route?.delegatedCaller !== identity.caller)) return reject(E.ERR_PEER_REVOKED);
    const mask = (grants: bigint) => grants & session.receiveScopes & (route?.effectiveScopeMask ?? 8191n);
    const allowed = mask(identity.grants);
    if ((allowed & required) !== required) return reject(E.ERR_SCOPE_DENIED);

    const key = projection(identity.caller, target, wireScope!);
    const registration = owner === localId ? this.sources.get(key) : undefined;
    const source = registration?.source;
    const upstream = () => {
      let error: E = E.ERR_PEER_OFFLINE;
      for (const next of this.policy.routes?.(owner) ?? []) {
        if (!next.peer || next.signal.aborted || next.peer === localId || path.includes(next.peer)) continue;
        if (next.peer !== owner && next.peerRole !== PeerRole.gateway && next.peerRole !== PeerRole.dual) continue;
        const outgoing = { topic, scope, resume, route: {
          destination: owner, path: [...path, localId], delegatedCaller: identity.caller,
          effectiveScopeMask: allowed & next.peerReceiveScopes,
        } };
        const denied = subscriptionError(next, true, method, openParams({ subId: 0, ...outgoing }));
        if (!denied) return { next, outgoing };
        error = denied;
      }
      return error;
    };
    if (owner === localId && !source) return reject(E.ERR_RESOURCE_NOT_FOUND);
    if (!permits(source)) return reject(E.ERR_SCOPE_DENIED);
    const leg = owner !== localId ? upstream() : undefined;
    if (typeof leg === "number") return reject(leg);

    const task = new AbortController();
    const stop = () => {
      this.checks.delete(check);
      registration?.resets.delete(reset);
      signal.removeEventListener("abort", stop);
      task.abort();
    };
    const reset = (code: E) => {
      if (task.signal.aborted) return;
      stop();
      session.send(subscriptionReset(subId, code, source?.current));
    };
    // ReplayLog waits for each send before pulling another event. Retain
    // its visibility check until the mux has finished that specific write.
    let pendingEvent: unknown;
    const check = () => {
      if (task.signal.aborted) return false;
      // The selected link disappears from routing before watchSubscription
      // forwards its reset. Preserve the close reason and purge queued data.
      if (leg?.next.signal.aborted) {
        reset(leg.next.closeCode ?? E.ERR_PEER_DISCONNECTED);
        return false;
      }
      const current = access();
      if (!current || current.caller !== identity.caller || (mask(current.grants) & required) !== required
        || !permits(source, pendingEvent)) {
        reset(E.ERR_SCOPE_DENIED);
      } else if (leg) {
        const selected = upstream();
        if (typeof selected === "number") reset(selected);
        else if (selected.next !== leg.next) reset(E.ERR_PEER_DISCONNECTED);
      }
      return !task.signal.aborted;
    };
    this.checks.add(check);
    registration?.resets.add(reset);
    signal.addEventListener("abort", stop, { once: true });
    const send = (type: number, value: DetCbor) => {
      if (!check()) return;
      try {
        if (type === EVENT_BATCH) validate(value);
        const reply = eventFrame(type, value);
        if (reply.payload.length > 65536) return reset(E.ERR_ITEM_TOO_LARGE);
        if (type === SUB_RESET) {
          stop();
          return session.send(reply);
        }
        return session.sendStream(reply).catch(() => reset(E.ERR_PEER_DISCONNECTED));
      } catch {
        reset(E.ERR_INVALID_REQUEST);
      }
    };

    const threadsVersion = session.profiles?.get(Pwf3ProfileId.THREADS_CORE) ?? 0;
    try {
      if (leg) {
        watchSubscription(leg.next, leg.outgoing, task.signal, (type, fields) => {
          if (type === EVENT_BATCH && op.variant === "collection" && threadsVersion < PWF3_SCHEDULED_RETURN_VERSION && op.streamItemSchema) {
            const decoded = decodeValue(op.streamItemSchema, fields) as Record<string, unknown>;
            return send(type, withPullRequestThreadsVersion(threadsVersion, () =>
              encodeValue(op.streamItemSchema!, { ...decoded, subId })));
          }
          return send(type, new Map(fields).set(1, subId));
        });
      } else {
        source!.follow(resume, task.signal,
          current => send(SUB_ACK, encodeValue(op.responseSchema, { subId, current })),
          ({ epoch, seq, event }) => {
            try {
              pendingEvent = event;
              const write = send(EVENT_BATCH, withPullRequestThreadsVersion(threadsVersion, () =>
                encodeValue(op.streamItemSchema!, {
                  subId, epoch, baseSeq: seq - 1n, newSeq: seq, events: [event],
                })));
              return write?.finally(() => { pendingEvent = undefined; });
            } catch {
              reset(E.ERR_INVALID_REQUEST);
            }
          },
          () => reset(E.ERR_CURSOR_EXPIRED));
      }
    } catch {
      reset(E.ERR_INVALID_REQUEST);
    }
    return true;
  };
}
