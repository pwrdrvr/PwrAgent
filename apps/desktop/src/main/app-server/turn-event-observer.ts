import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { CodexStartDeliveryReceipt } from "./registry-turn-state";
import type { LiveThreadUsageEmitWork, ReviewSubAgentRecord } from "./backend-registry-types";
import { getMainLogger } from "../log";

const turnEventLog = getMainLogger("pwragent:turn-events");

/** One notification's scratch state. Never shared between concurrent deliveries. */
export interface TurnEventDelivery {
  event: AgentEvent;
  readonly liveThreadUsageWork: LiveThreadUsageEmitWork | undefined;
  readonly precedingLiveThreadUsageBarrier: Promise<void> | undefined;
  readonly codexStatusSequence: number | undefined;
  readonly codexStartDelivery: CodexStartDeliveryReceipt | undefined;
  /** Later transcript and lifecycle events on this thread wait for this delivery. */
  readonly deliveryOrder?: "ordered";
  managedReview?: ReviewSubAgentRecord;
  lifecycleTurnId?: string;
  /** Provider work that can wait for the consumer that emitted this event. */
  afterDelivery?: () => Promise<void>;
  endedTurnIds?: Set<string>;
  withdrawnForgeApprovals?: AppServerPendingRequestNotification[];
}

/**
 * False consumes this delivery, including listener fan-out. A throw aborts it,
 * except at a turn's end: later observers still run, then the run rejects.
 */
export type TurnEventHandler = (delivery: TurnEventDelivery) => void | false | Promise<void | false>;

/**
 * onEvent handles every protocol event, including transforms and accounting.
 * Lifecycle callbacks are selected by method, not by provider or activity.
 * A stage supplies either onEvent or the applicable lifecycle callbacks.
 * Awaited work, fire-and-forget work and local catch/finally boundaries belong
 * to the observer. The runner adds no cross-delivery queue, and recovers only
 * terminal events. Nothing repeats a turn's end, so bookkeeping that cannot be
 * saved, as on a full disk, must not leave viewers with a turn that never ends.
 */
export interface TurnEventObserver {
  readonly name: string;
  readonly onEvent?: TurnEventHandler;
  readonly onTurnStarted?: TurnEventHandler;
  readonly onTurnTerminal?: TurnEventHandler;
  readonly onStatusChanged?: TurnEventHandler;
}

export class TurnEventObservers {
  constructor(readonly observers: readonly TurnEventObserver[]) {}

  async run(
    event: AgentEvent,
    liveThreadUsageWork: LiveThreadUsageEmitWork | undefined,
    precedingLiveThreadUsageBarrier: Promise<void> | undefined,
    codexStatusSequence?: number,
    codexStartDelivery?: CodexStartDeliveryReceipt,
    deliveryOrder?: "ordered",
  ): Promise<void> {
    const delivery: TurnEventDelivery = {
      event, liveThreadUsageWork, precedingLiveThreadUsageBarrier, codexStatusSequence, codexStartDelivery, deliveryOrder,
    };
    let failure: { error: unknown } | undefined;
    try {
      for (const observer of this.observers) {
        const method = delivery.event.notification.method;
        const terminal = method === "turn/completed" || method === "turn/failed" || method === "turn/cancelled";
        const handler = observer.onEvent ?? (method === "turn/started" ? observer.onTurnStarted
          : terminal ? observer.onTurnTerminal
            : method === "thread/status/changed" ? observer.onStatusChanged : undefined);
        try {
          const result = handler?.(delivery);
          // Synchronous stages stay synchronous. In particular, a false result is
          // the old hub's early return, not merely a skip of this observer.
          if ((result instanceof Promise ? await result : result) === false) return;
        } catch (error) {
          if (!terminal) throw error;
          turnEventLog.warn("A turn's end could not be fully recorded", {
            backend: event.backend, method, observer: observer.name, error: error instanceof Error ? error.message : String(error),
          });
          failure ??= { error };
        }
      }
      if (failure) throw failure.error;
    } finally {
      const afterDelivery = delivery.afterDelivery;
      if (afterDelivery) setImmediate(() => { void afterDelivery(); });
    }
  }
}
