import { PlanStepStream } from "@pwragent/shared/plan-step-stream";
import type { WebContents } from "electron";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { AGENT_EVENT_CHANNEL } from "../../shared/ipc";
import { StreamingDeltaCoalescer } from "../app-server/streaming-delta-coalescer";

// Membership is decided at receipt by broadcastAgentEvent. A newly opened
// window cannot inherit a pending run addressed to another WebContents.
const streams = new Map<WebContents, StreamingDeltaCoalescer>();

// A preload requests a fresh baseline whenever its first listener attaches, including after reload.
const plans = new WeakMap<WebContents, { generation: string; stream: PlanStepStream }>();

const watchedDocuments = new WeakSet<WebContents>();

export function startRendererPlanStream(contents: WebContents, generation: string): void {
  if (!watchedDocuments.has(contents)) {
    watchedDocuments.add(contents);
    contents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) plans.delete(contents);
    });
  }
  plans.set(contents, { generation, stream: new PlanStepStream() });
}

export function stopRendererPlanStream(contents: WebContents, generation: string): void {
  if (plans.get(contents)?.generation === generation) plans.delete(contents);
}

export function deliverRendererAgentEvent(contents: WebContents, event: AgentEvent, subscribed: boolean, ownerFlushed = false): void {
  let stream = streams.get(contents);
  if (!stream) {
    if (!subscribed) return;
    stream = new StreamingDeltaCoalescer((frame) => {
      if (contents.isDestroyed()) return;
      const recipient = plans.get(contents);
      if (recipient) {
        const wire = recipient.stream.encode(frame);
        if (wire.planRevision !== undefined) {
          contents.send(AGENT_EVENT_CHANNEL, wire, recipient.generation);
          return;
        }
      }
      contents.send(AGENT_EVENT_CHANNEL, frame);
    });
    streams.set(contents, stream);
  }
  stream.push(event, subscribed, ownerFlushed);
}

export function flushRendererAgentEvents(contents: WebContents): void {
  streams.get(contents)?.flush();
}

export function forgetRendererAgentEvents(contents: WebContents): void {
  streams.get(contents)?.clear();
  streams.delete(contents);
  plans.delete(contents);
}

export function drainRendererAgentEvents(): void {
  for (const [contents, stream] of streams) {
    stream.flush();
    plans.delete(contents);
  }
  streams.clear();
}
