import { Pwf3FrameType, wireRetryable, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  getPwf3Operation, replayDecision, reset, resolvePwf3Stream, validatePwf3Response, type ReplayCursor, type SubscriptionChange, type ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { QueryResult } from "./operations";

type Topics = {
  git: { scope: { thread: ThreadKey; owner: string; selected: true }; event: SubscriptionChange["git"] };
  terminal: { scope: { sessionId: string; lease: string }; event: QueryResult<"pty.state">["typedState"] };
};
type Wire = Map<number, DetCbor>;
type Interest = {
  grants: bigint;
  receive(type: number, packet: Wire): void;
  stop(reason?: E, remote?: boolean): void;
};
const { SUB_ACK, SUB_OPEN, SUB_CLOSE, SUB_RESET, EVENT_BATCH } = Pwf3FrameType.EventStream;

/** A consumer owns its projection and cursor together. One subscription
 * reset never replaces another interest or tears down the transport. */
export class ViewerInterests {
  private readonly live = new Map<number, Interest>();

  constructor(private readonly wire: {
    next(): number;
    features(): bigint;
    send(type: number, body: Wire): void;
  }) {}

  watch<K extends keyof Topics>(request: {
    topic: K;
    scope: Topics[K]["scope"];
    resume: ReplayCursor;
    route?: { destination: string; path: string[]; effectiveScopeMask: bigint };
  }, grants: bigint, signal: AbortSignal, listener: {
    ready(): void;
    apply(events: Topics[K]["event"][], cursor: ReplayCursor): void;
    reset(reason: E): void;
  }) {
    signal.throwIfAborted();
    if (this.live.size >= 16) throw new Error("Too many simultaneous viewer interests");
    const subId = this.wire.next();
    const method = "events.subscribe";
    const spec = getPwf3Operation(method, request.topic)!;
    const open = encodeValue(spec.requestSchema, { subId, ...request }) as Wire;
    const { validate } = resolvePwf3Stream(method, open, this.wire.features());
    let applied = { ...request.resume };
    let target: bigint | undefined;
    let ready = false;
    const abort = () => stop();
    const stop = (reason?: E, remote = false) => {
      if (!this.live.delete(subId)) return;
      clearTimeout(waiting);
      signal.removeEventListener("abort", abort);
      if (!remote) this.wire.send(SUB_CLOSE, new Map([[1, subId]]));
      if (reason !== undefined) listener.reset(reason);
    };
    const waiting = setTimeout(() => stop(E.ERR_DEADLINE_EXCEEDED), 15000);
    const receive = (type: number, packet: Wire) => {
      if (type === SUB_RESET) {
        const { reasonCode } = decodeValue(reset, packet);
        return stop(Object.hasOwn(wireRetryable, reasonCode) ? reasonCode as E : E.ERR_PROTOCOL_VIOLATION, true);
      }
      if (type === SUB_ACK && target === undefined) {
        const { current } = validatePwf3Response(method, open, packet) as { current: ReplayCursor };
        if (current.epoch !== applied.epoch || current.seq < applied.seq) return stop(E.ERR_CURSOR_EXPIRED);
        target = current.seq;
      } else if (type === EVENT_BATCH && target !== undefined) {
        const batch = validate(packet) as {
          epoch: bigint; baseSeq: bigint; newSeq: bigint; events: Topics[K]["event"][];
        };
        const decision = replayDecision(applied, batch);
        if (decision === "apply") {
          const next = { epoch: batch.epoch, seq: batch.newSeq };
          listener.apply(batch.events, next);
          applied = next;
        } else if (decision !== "duplicate") return stop(E.ERR_CURSOR_EXPIRED);
      } else return stop(E.ERR_PROTOCOL_VIOLATION);
      if (!ready && applied.seq >= target && this.live.has(subId)) {
        ready = true;
        clearTimeout(waiting);
        listener.ready();
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    this.live.set(subId, { receive, grants, stop });
    try { this.wire.send(SUB_OPEN, open); } catch (error) {
      stop(undefined, true);
      throw error;
    }
    return abort;
  }

  receive(subId: number, type: number, packet: Wire) {
    const current = this.live.get(subId);
    if (!current) return false;
    try { current.receive(type, packet); } catch { current.stop(E.ERR_PROTOCOL_VIOLATION); }
    return true;
  }

  narrow(grants: bigint, closed = false) {
    for (const interest of this.live.values()) {
      if ((grants & interest.grants) !== interest.grants) interest.stop(closed ? E.ERR_PEER_DISCONNECTED : E.ERR_SCOPE_DENIED, closed);
    }
  }
}
