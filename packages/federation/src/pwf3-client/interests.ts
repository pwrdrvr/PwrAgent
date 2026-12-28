import { Pwf3CollectionId as Id, Pwf3FrameType, wireRetryable, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  getPwf3Operation, replayDecision, reset, resolvePwf3Stream, validatePwf3Response, type DashboardChange, type DashboardScope,
  collectionRequest, type collectionResponse, collections, matchesPwf3Interest, selectTranscript, threadKey, workspaceInterestKey,
  type ReplayCursor, type SubscriptionChange, type ThreadKey, type ThreadEvent, type SubscriptionInterestPolicy,
} from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import type { QueryResult } from "./operations";

export const inventoryRequest = collectionRequest(Id.THREAD_LIST, collections[Id.THREAD_LIST].scope, threadKey);
type InventoryRow = Infer<(typeof collections)[typeof Id.THREAD_LIST]["item"]>;
type Topics = {
  collection: { scope: Infer<typeof inventoryRequest>; event: Infer<ReturnType<typeof collectionResponse<InventoryRow>>> };
  thread: { scope: ThreadKey; event: ThreadEvent };
  dashboard: { scope: DashboardScope; event: DashboardChange };
  git: { scope: { thread: ThreadKey; owner: string; selected: true }; event: SubscriptionChange["git"] };
  terminal: { scope: { sessionId: string; lease: string }; event: QueryResult<"pty.state">["typedState"] };
};
type Request<K extends keyof Topics = keyof Topics> = {
  [T in K]: { topic: T; scope: Topics[T]["scope"]; resume: ReplayCursor;
    route?: { destination: string; path: string[]; effectiveScopeMask: bigint } };
}[K];
type Wire = Map<number, DetCbor>;
type Interest = {
  grants: bigint;
  receive(type: number, packet: Wire): void;
  stop(reason?: E, remote?: boolean): void;
};
const { SUB_ACK, SUB_OPEN, SUB_CLOSE, SUB_RESET, EVENT_BATCH } = Pwf3FrameType.EventStream;

// Interest belongs to one authenticated connection. Keep only the visible
// transcript live. Recent verified windows live separately in ViewerHistory.
class Demand {
  private readonly workspaces = new Map<string, number>();
  private readonly terminals = new Map<string, number>();
  private readonly transcripts = new Map<string, () => void>();
  private policy: SubscriptionInterestPolicy = {
    maxLiveTranscripts: 1, liveTranscriptsLru: [],
    watchedWorkspaces: new Set(), attachedTerminals: new Set(),
  };

  private hold(keys: Map<string, number>, key: string, field: "watchedWorkspaces" | "attachedTerminals") {
    keys.set(key, (keys.get(key) ?? 0) + 1);
    this.policy[field] = new Set(keys.keys());
    return () => {
      const left = keys.get(key)! - 1;
      if (left > 0) keys.set(key, left);
      else {
        keys.delete(key);
        this.policy[field] = new Set(keys.keys());
      }
    };
  }

  claim(request: Request, owner: string, stop: () => void) {
    if (request.topic === "terminal") return this.hold(this.terminals, request.scope.sessionId, "attachedTerminals");
    if (request.topic === "git") return this.hold(this.workspaces, workspaceInterestKey(owner, request.scope.thread), "watchedWorkspaces");
    if (request.topic !== "thread") return;
    const key = workspaceInterestKey(owner, request.scope);
    const { policy, evicted } = selectTranscript(this.policy, owner, request.scope);
    for (const entry of evicted) this.transcripts.get(workspaceInterestKey(entry.owner, entry.thread))?.();
    this.transcripts.get(key)?.();
    this.policy = policy;
    this.transcripts.set(key, stop);
    return () => {
      if (this.transcripts.get(key) !== stop) return;
      this.transcripts.delete(key);
      this.policy.liveTranscriptsLru = this.policy.liveTranscriptsLru
        .filter(entry => workspaceInterestKey(entry.owner, entry.thread) !== key);
    };
  }

  accepts(method: string, topic: string, open: Wire, owner: string) {
    return matchesPwf3Interest(method, topic, open, this.policy, owner);
  }
}

/** A consumer owns its projection and cursor together. One subscription
 * reset never replaces another interest or tears down the transport. */
export class ViewerInterests {
  private readonly demand = new Demand();
  private readonly live = new Map<number, Interest>();

  constructor(private readonly wire: {
    owner: string;
    grants(): bigint;
    next(): number;
    features(): bigint;
    navigation?(): number | undefined;
    send(type: number, body: Wire): void;
  }) {}

  watch<R extends Request>(request: R, grants: bigint, signal: AbortSignal, listener: {
    ready(): void;
    apply(events: Topics[R["topic"]]["event"][], cursor: ReplayCursor, packet: Wire): void;
    reset(reason: E): void;
  }) {
    signal.throwIfAborted();
    if ((this.wire.grants() & grants) !== grants) throw new Error("Viewer lost access");
    if (this.live.size >= 16) throw new Error("Too many simultaneous viewer interests");
    const subId = this.wire.next();
    const owner = request.route?.destination ?? this.wire.owner;
    if (request.topic === "git" && request.scope.owner !== owner) throw new Error("Workspace owner changed");
    const method = request.topic === "thread" ? "thread.subscribe" : "events.subscribe";
    const spec = getPwf3Operation(method, request.topic)!;
    const open = encodeValue(spec.requestSchema, { subId, ...request }) as Wire;
    const { validate } = resolvePwf3Stream(method, open, this.wire.features(), this.wire.navigation?.());
    let applied = { ...request.resume };
    let target: bigint | undefined;
    let ready = false;
    const abort = () => stop();
    const stop = (reason?: E, remote = false) => {
      if (!this.live.delete(subId)) return;
      release?.();
      clearTimeout(waiting);
      signal.removeEventListener("abort", abort);
      if (!remote) this.wire.send(SUB_CLOSE, new Map([[1, subId]]));
      if (reason !== undefined) listener.reset(reason);
    };
    const release = this.demand.claim(request, owner, abort);
    const waiting = setTimeout(() => stop(E.ERR_DEADLINE_EXCEEDED), 15000);
    const receive = (type: number, packet: Wire) => {
      if (!this.demand.accepts(method, request.topic, open, owner)) return stop(E.ERR_SCOPE_DENIED);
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
          epoch: bigint; baseSeq: bigint; newSeq: bigint; events: Topics[R["topic"]]["event"][];
        };
        const decision = replayDecision(applied, batch);
        if (decision === "apply") {
          const next = { epoch: batch.epoch, seq: batch.newSeq };
          listener.apply(batch.events, next, packet);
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
