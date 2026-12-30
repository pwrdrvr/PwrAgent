import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  replayCursor, replayDecision, reset, resolvePwf3Stream, selectTranscript, validatePwf3Response,
  type SubscriptionInterestPolicy, type ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { ReplayCursor, Snapshot } from "./replay-log";
import type { Session } from "./session";
import { subscriptionMethod, watchSubscription, type SubscriptionTarget } from "./subscriptions";

const { SUB_ACK, SUB_RESET } = Pwf3FrameType.EventStream;
interface Batch<T> {
  epoch: bigint;
  baseSeq: bigint;
  newSeq: bigint;
  events: T[];
  stringTable?: string[];
}

export interface SubscriptionView<S, T> extends SubscriptionTarget {
  // One view belongs to one authenticated caller for its entire lifetime.
  caller: string;
  read(session: Session, signal: AbortSignal): Promise<Snapshot<S>>;
  reinstalled?(previous: S, current: S): void;
  apply(state: S, batch: Batch<T>): S;
  acknowledged?(): void;
  /** The ACK describes a replay target. A snapshot may be displayed once
   * the reducer has committed the complete prefix through that target. */
  caughtUp?(): void;
  failed(error: unknown): void;
}

export class NativeSubscriptionClient<S, T> {
  private applied?: Snapshot<S>;
  private task?: AbortController;
  private session?: Session;
  private invalid = false;
  private readonly target: SubscriptionTarget;

  constructor(private readonly view: SubscriptionView<S, T>) {
    const { owner, topic, scope } = view;
    this.target = { owner, topic, scope: structuredClone(scope) };
  }

  get current() { return structuredClone(this.applied); }
  get cursor(): ReplayCursor | undefined { return this.applied && { ...this.applied.cursor }; }

  watching(session: Session) { return this.session === session && !session.signal.aborted; }

  suspend() {
    this.session = undefined;
    this.task?.abort();
    this.task = undefined;
  }

  // The snapshot provider reads the exact projection named by this view.
  // Never wait on Lane 2 from the ordered Lane 3 delivery queue.
  resume(session: Session) {
    return this.open(session, false);
  }

  private async open(session: Session, recoveringInvalid: boolean) {
    this.suspend();
    this.session = session;
    const task = this.task = new AbortController();
    const { signal } = task;
    const { owner, topic, scope } = this.target;
    try {
      session.signal.throwIfAborted();
      if (!this.applied || this.invalid) {
        const snapshot = await this.view.read(session, AbortSignal.any([signal, session.signal]));
        if (signal.aborted || session.signal.aborted) return;
        encodeValue(replayCursor, snapshot.cursor);
        const previous = this.applied;
        this.applied = structuredClone(snapshot);
        this.invalid = false;
        // A reset may recover a newer snapshot without a subsequent batch.
        if (previous && (previous.cursor.epoch !== snapshot.cursor.epoch || previous.cursor.seq !== snapshot.cursor.seq)) {
          this.view.reinstalled?.(previous.state, structuredClone(snapshot.state));
          if (signal.aborted || session.signal.aborted) return;
        }
      }
      const route = session.peer === owner ? undefined : {
        destination: owner, path: [this.view.caller], effectiveScopeMask: session.peerReceiveScopes,
      };
      let stream: ReturnType<typeof resolvePwf3Stream> | undefined;
      let replayThrough: bigint | undefined;
      const checkReplay = () => {
        if (replayThrough !== undefined && this.applied!.cursor.seq >= replayThrough && !signal.aborted) {
          replayThrough = undefined;
          this.view.caughtUp?.();
        }
      };
      watchSubscription(session, {
        topic, scope, resume: this.applied.cursor, ...(route && { route }),
      }, signal, (type, fields, params) => {
        if (signal.aborted) return;
        if (type === SUB_ACK) {
          if (this.view.caughtUp) {
            const method = subscriptionMethod(topic);
            const { current } = validatePwf3Response(method, params, fields, session.features) as { current: ReplayCursor };
            const cursor = this.applied!.cursor;
            if (current.epoch !== cursor.epoch || current.seq < cursor.seq) {
              this.suspend();
              this.view.failed(E.ERR_CURSOR_EXPIRED);
              return;
            }
            replayThrough = current.seq;
          }
          this.view.acknowledged?.();
          checkReplay();
          return;
        }
        let reason: number = E.ERR_CURSOR_EXPIRED;
        if (type === SUB_RESET) {
          const { reasonCode } = decodeValue(reset, fields);
          reason = reasonCode;
        } else {
          try {
            stream ??= resolvePwf3Stream(subscriptionMethod(topic), params, session.features, session.profiles?.get(1));
            const batch = stream.validate(fields) as Batch<T>;
            const prior = this.applied!;
            const decision = replayDecision(prior.cursor, batch);
            if (decision === "duplicate") return;
            if (decision === "apply") {
              const cursor = { epoch: batch.epoch, seq: batch.newSeq };
              // A throwing reducer cannot leak a partially applied prefix.
              const state = this.view.apply(structuredClone(prior.state), batch);
              if (!signal.aborted) {
                this.applied = { state, cursor };
                recoveringInvalid = false;
                checkReplay();
              }
              return;
            }
          } catch {
            // Invalid wire item or projection. Keep the previous commit intact.
          }
        }
        if (signal.aborted) return;
        // Only transport failures preserve continuity. Retry an invalid
        // request once, replenishing that allowance only on real progress.
        this.invalid = reason !== E.ERR_PEER_DISCONNECTED && reason !== E.ERR_PEER_OFFLINE;
        // A command feed is installed by an authorized lookup on the
        // current ingress. A new gateway may have no producer for this
        // cursor. Reinstall once, with no reset loop before progress.
        const missingLog = (topic === "thread" || topic === "command") && reason === E.ERR_RESOURCE_NOT_FOUND;
        const retryOnce = reason === E.ERR_INVALID_REQUEST || missingLog
          || (topic === "command" && reason === E.ERR_CURSOR_EXPIRED);
        if (retryOnce ? !recoveringInvalid : reason === E.ERR_CURSOR_EXPIRED) {
          void this.open(session, recoveringInvalid || retryOnce);
        } else {
          this.suspend();
          this.view.failed(reason);
        }
      });
    } catch (error) {
      if (!signal.aborted) {
        this.suspend();
        this.view.failed(error);
      }
    }
  }
}

type Transcript = SubscriptionInterestPolicy["liveTranscriptsLru"][number];
const key = ({ owner, thread }: Transcript) => JSON.stringify([owner, thread.backend, thread.threadId]);

// Construct per authenticated viewer. The registry cap includes the active
// (most recent) transcript. Cold cache entries have no live transport.
export class MobileTranscripts<S, T> {
  private readonly views = new Map<string, NativeSubscriptionClient<S, T>>();
  private policy: SubscriptionInterestPolicy;

  constructor(maxLiveTranscripts: 2 | 3 | 4,
    private readonly create: (owner: string, thread: ThreadKey) => NativeSubscriptionClient<S, T>) {
    this.policy = { maxLiveTranscripts, liveTranscriptsLru: [], watchedWorkspaces: new Set(), attachedTerminals: new Set() };
  }

  get interest() { return this.policy; }

  async select(session: Session, owner: string, thread: ThreadKey) {
    const selection = selectTranscript(this.policy, owner, thread);
    for (const entry of selection.evicted) this.views.get(key(entry))?.suspend();
    const id = key({ owner, thread });
    const view = this.views.get(id) ?? this.create(owner, thread);
    this.views.delete(id);
    this.views.set(id, view);
    this.policy = selection.policy;
    this.trimCold();
    if (!view.watching(session)) await view.resume(session);
    return view;
  }

  background() {
    for (const entry of this.policy.liveTranscriptsLru) this.views.get(key(entry))?.suspend();
    this.policy = { ...this.policy, liveTranscriptsLru: [] };
    this.trimCold();
  }

  // Selection keeps the live entries at the end in LRU order. Retain
  // one more live set's worth of matching projections and cursors.
  private trimCold() {
    const limit = this.policy.liveTranscriptsLru.length + this.policy.maxLiveTranscripts;
    while (this.views.size > limit) this.views.delete(this.views.keys().next().value!);
  }
}
