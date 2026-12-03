import type { WebContents } from "electron";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { AGENT_EVENT_CHANNEL } from "../../shared/ipc";
import { StreamingDeltaCoalescer } from "../app-server/streaming-delta-coalescer";

// Membership is decided at receipt by broadcastAgentEvent. A newly opened
// window cannot inherit a pending run addressed to another WebContents.
const streams = new Map<WebContents, StreamingDeltaCoalescer>();

export function deliverRendererAgentEvent(contents: WebContents, event: AgentEvent, subscribed: boolean, ownerFlushed = false): void {
  let stream = streams.get(contents);
  if (!stream) {
    if (!subscribed) return;
    stream = new StreamingDeltaCoalescer((frame) => {
      if (!contents.isDestroyed()) contents.send(AGENT_EVENT_CHANNEL, frame);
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
}

export function drainRendererAgentEvents(): void {
  for (const stream of streams.values()) stream.flush();
  streams.clear();
}
