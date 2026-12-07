import type { AgentEvent } from "./contracts/agent";
import { createEventSubscriptionMultiplexer, type EventSubscription } from "./event-subscription-multiplexer";
import { deliverFileChangeDeltaParts } from "./file-change-delta-parts";
import { PlanStepStream, type PlanStreamFrame } from "./plan-step-stream";

/** Expand each frame once, on the receiving side of the serialization boundary. */
export function subscribeToDecodedAgentEvents(source: EventSubscription<PlanStreamFrame>): EventSubscription<AgentEvent> {
  return createEventSubscriptionMultiplexer((deliver) => {
    const plans = new PlanStepStream();
    return source((frame) => {
      const event = plans.decode(frame);
      if (event) deliverFileChangeDeltaParts(event, deliver);
    });
  });
}

/** A late contextBridge subscriber needs its own first snapshot. */
export function subscribeToAgentEventFrames(source: EventSubscription<AgentEvent>): EventSubscription<PlanStreamFrame> {
  return (deliver) => {
    const plans = new PlanStepStream();
    return source((event) => deliver(plans.encode(event)));
  };
}
