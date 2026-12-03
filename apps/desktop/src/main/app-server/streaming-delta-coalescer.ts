import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { MAX_DELTA_PARTS } from "@pwragent/shared/file-change-delta-parts";

const WINDOW_MS = 55;
// Bound both retained chunks and the serialized frame (even JSON-escaped
// UTF-16 fits well below Federation's 16 MiB transport limit).
const MAX_CHARS = 256 * 1024;
const methods = new Set([
  "item/agentMessage/delta", "item/commandExecution/outputDelta", "item/fileChange/outputDelta",
  "item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/plan/delta",
]);
const deltaFields = new Set([
  "threadId", "turnId", "itemId", "item", "delta", "phase", "stream", "bytes", "contentIndex", "summaryIndex",
]);

type Pending = {
  event: AgentEvent;
  identity: string;
  chunks: string[];
  chars: number;
  bytes?: number;
  cancel: () => void;
};

function schedule(flush: () => void, ms: number): () => void {
  const timer = setTimeout(flush, ms);
  return () => clearTimeout(timer);
}

type Delta = { identity: string; text: string; bytes?: number };

function readDelta(event: AgentEvent, params: Record<string, unknown>): Delta | undefined {
  if (!methods.has(event.notification.method) || typeof params.delta !== "string"
    || !params.delta.length || params.delta.length > MAX_CHARS
    || Object.keys(params).some((key) => !deltaFields.has(key))
    || Object.keys(event).some((key) => key !== "notification" && key !== "backend" && key !== "federationTarget")) return;
  // Extra provider metadata (including approval request IDs) must survive as
  // its own event. Plan notifications can identify their item by a nested id.
  const item = params.item as Record<string, unknown> | null | undefined;
  if (item !== undefined && (!item || typeof item !== "object"
    || Object.keys(item).some((key) => key !== "id" && key !== "type"))) return;
  if (typeof (params.itemId ?? item?.id) !== "string") return;
  const bytes = params.bytes;
  if (bytes !== undefined && (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0)) return;
  const identity = JSON.stringify([
    event.federationTarget?.scope, event.notification.method, params.turnId, params.itemId,
    item?.id, item?.type, params.phase, params.stream, params.contentIndex, params.summaryIndex, bytes !== undefined,
  ]);
  return { identity, text: params.delta, bytes };
}

/** One contiguous run per owner/backend/thread. The first chunk starts the
 * deadline; subsequent chunks never postpone it. All effects are injected. */
export class StreamingDeltaCoalescer {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly emit: (event: AgentEvent) => void,
    private readonly scheduleFlush = schedule,
  ) {}

  // An invisible event can still end a visible run (e.g. a transcript-only
  // subscriber receiving output on both sides of an approval).
  push(event: AgentEvent, subscribed = true): void {
    if (!subscribed && !this.pending.size) return;
    const params = event.notification.params as Record<string, unknown> | undefined;
    if (!params || typeof params.threadId !== "string" || Array.isArray(params.threadIds) || event.errorNoticeContext) {
      // Owner-wide, batched and nested-identity barriers may concern any run.
      this.flush();
      if (subscribed) this.emit(event);
      return;
    }
    const key = JSON.stringify([event.backend, event.federationTarget?.scope ?? "local",
      event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : undefined, params.threadId]);
    const delta = subscribed ? readDelta(event, params) : undefined;
    const previous = this.pending.get(key);
    if (!delta) {
      if (previous) this.finish(key, previous);
      if (subscribed) this.emit(event);
      return;
    }
    const { text, identity, bytes } = delta;
    if (previous && previous.identity === identity && previous.chars + text.length <= MAX_CHARS
      && previous.chunks.length < MAX_DELTA_PARTS
      && (bytes === undefined || Number.isSafeInteger(previous.bytes! + bytes))) {
      previous.chunks.push(text);
      previous.chars += text.length;
      if (bytes !== undefined) previous.bytes = previous.bytes! + bytes;
      return;
    }
    const run: Pending = {
      event,
      identity,
      chunks: [text],
      chars: text.length,
      bytes,
      cancel: this.scheduleFlush(() => {
        if (this.pending.get(key) === run) this.finish(key, run);
      }, WINDOW_MS),
    };
    this.pending.set(key, run);
    // Delivery can synchronously close the subscriber. Install the new timer
    // first so teardown also sees the chunk that ended the preceding run.
    if (previous) this.emitRun(previous);
  }

  flush(): void {
    for (const [key, run] of this.pending) this.finish(key, run);
  }

  clear(): void {
    for (const run of this.pending.values()) run.cancel();
    this.pending.clear();
  }

  private finish(key: string, run: Pending): void {
    this.pending.delete(key);
    this.emitRun(run);
  }

  private emitRun(run: Pending): void {
    run.cancel();
    const { event, chunks } = run;
    if (chunks.length === 1) {
      this.emit(event);
      return;
    }
    const params = {
      ...event.notification.params,
      delta: chunks.join(""),
      ...(run.bytes !== undefined ? { bytes: run.bytes } : {}),
      ...(event.notification.method === "item/fileChange/outputDelta"
        ? { deltaLengths: chunks.map((chunk) => chunk.length) } : {}),
    };
    this.emit({ ...event, notification: { ...event.notification, params } } as AgentEvent);
  }
}
