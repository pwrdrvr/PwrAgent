import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { StreamingDeltaCoalescer } from "./streaming-delta-coalescer";

export interface TranscriptSource {
  onEvent(listener: (event: AgentEvent) => void): () => void;
}

export interface TranscriptSink {
  // A constant-time interest index, never a scan of individual viewers.
  interested(event: AgentEvent): boolean;
  deliver(event: AgentEvent, ownerFlushed: boolean): void;
}

// One registry listener and one pending run per owner/backend/thread. The
// protocol adapters own their indexes and reauthorize the final recipients.
// Other event classes retain their existing synchronous delivery semantics.
export class OwnerTranscripts {
  private readonly sinks = new Set<TranscriptSink>();
  private stop?: () => void;
  readonly stream: StreamingDeltaCoalescer;

  constructor(private readonly source?: TranscriptSource, schedule?: ConstructorParameters<typeof StreamingDeltaCoalescer>[1]) {
    this.stream = new StreamingDeltaCoalescer(event => this.publish(event, true), schedule);
  }

  subscribe(sink: TranscriptSink) {
    if (!this.source) throw new Error("Missing transcript source");
    this.sinks.add(sink);
    this.stop ??= this.source.onEvent(event => {
      if (event.notification.method === "item/agentMessage/delta") {
        if (event.notification.params.delta && this.wanted(event)) this.stream.push(event);
        return;
      }
      // A non-text notification is an ordering barrier even for an adapter
      // which will ultimately filter it out.
      const { method, params } = event.notification;
      if ("threadId" in params || "threadIds" in params || event.errorNoticeContext
        || method === "federation/shutdown/changed" || method === "federation/health/changed") {
        this.stream.push(event, false);
      }
      this.publish(event, false);
    });
    return () => {
      if (!this.sinks.delete(sink)) return;
      if (!this.sinks.size) {
        this.stop?.();
        this.stop = undefined;
        this.stream.clear();
      } else this.prune();
    };
  }

  forget(backend: string, threadId: string) {
    this.stream.discardLocalThread(backend, threadId, event => this.wanted(event));
  }

  private prune() {
    this.stream.discardUnwanted(event => this.wanted(event));
  }

  private wanted(event: AgentEvent) {
    for (const sink of this.sinks) if (sink.interested(event)) return true;
    return false;
  }

  private publish(event: AgentEvent, text: boolean) {
    for (const sink of [...this.sinks]) {
      if (this.sinks.has(sink) && (!text || sink.interested(event))) sink.deliver(event, text);
    }
  }
}
