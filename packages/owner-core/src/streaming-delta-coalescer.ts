import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { MAX_DELTA_PARTS } from "@pwragent/shared/file-change-delta-parts";

const WINDOW_MS = 50;
const OTHER_WINDOW_MS = 55;
const TEXT_BYTES = 32768;
// Bound both retained chunks and the serialized frame (even JSON-escaped
// UTF-16 fits well below Federation's 16 MiB transport limit).
const MAX_CHARS = 256 * 1024;
const methods = new Set([
  "item/agentMessage/delta", "item/commandExecution/outputDelta", "item/fileChange/outputDelta",
  "item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/plan/delta",
]);
const deltaFields = new Set([
  "threadId", "turnId", "itemId", "item", "delta", "phase", "stream", "bytes", "contentIndex", "summaryIndex", "startedAtMs",
]);

export function isStreamingDeltaMethod(method: string): boolean {
  return methods.has(method);
}

type Pending = {
  event: AgentEvent;
  identity: string;
  chunks: string[];
  size: number;
  bytes?: number;
  cancel: () => void;
};

function schedule(flush: () => void, ms: number): () => void {
  const timer = setTimeout(flush, ms);
  return () => clearTimeout(timer);
}

type Delta = { identity: string; text: string; bytes?: number };

function readDelta(event: AgentEvent, params: Record<string, unknown>): Delta | undefined {
  if (!isStreamingDeltaMethod(event.notification.method) || typeof params.delta !== "string"
    || !params.delta.length || (event.notification.method !== "item/agentMessage/delta" && params.delta.length > MAX_CHARS)
    || (event.notification.method !== "item/agentMessage/delta" && "startedAtMs" in params)
    || Object.keys(params).some((key) => !deltaFields.has(key))
    || Object.keys(event).some((key) => key !== "notification" && key !== "backend" && key !== "federationTarget"
      && !(key === "navigationDirectoryScope" && event.notification.method === "item/agentMessage/delta"))) return;
  // Extra provider metadata (including approval request IDs) must survive as
  // its own event. Plan notifications can identify their item by a nested id.
  const item = params.item as Record<string, unknown> | null | undefined;
  if (item !== undefined && (!item || typeof item !== "object"
    || Object.keys(item).some((key) => key !== "id" && key !== "type"))) return;
  if (typeof (params.itemId ?? item?.id) !== "string") return;
  const bytes = params.bytes;
  if (bytes !== undefined && (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0)) return;
  const identity = JSON.stringify([
    event.federationTarget?.scope, event.navigationDirectoryScope, event.notification.method, params.turnId, params.itemId,
    item?.id, item?.type, params.phase, params.stream, params.contentIndex, params.summaryIndex, params.startedAtMs, bytes !== undefined,
  ]);
  return { identity, text: params.delta, bytes };
}

/** One contiguous run per owner/backend/thread. The first chunk starts the
 * deadline; subsequent chunks never postpone it. All effects are injected. */
export class StreamingDeltaCoalescer {
  private readonly owners = new Map<string | undefined, Map<string, Pending>>();

  constructor(
    private readonly emit: (event: AgentEvent) => void,
    private readonly scheduleFlush = schedule,
  ) {}

  // An invisible event can still end a visible run (e.g. a transcript-only
  // subscriber receiving output on both sides of an approval).
  push(event: AgentEvent, subscribed = true, ownerFlushed = false): void {
    const owner = event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : undefined;
    let pending = this.owners.get(owner);
    if (!subscribed && !this.owners.size) return;
    const params = event.notification.params as Record<string, unknown> | undefined;
    if (!params || typeof params.threadId !== "string" || Array.isArray(params.threadIds) || event.errorNoticeContext) {
      // Only the local process's shutdown and health notices span owners.
      if (owner === undefined && (event.notification.method === "federation/shutdown/changed"
        || event.notification.method === "federation/health/changed")) {
        this.flush();
      } else if (pending) {
        this.flushOwner(owner, pending);
      }
      if (subscribed) this.emit(event);
      return;
    }
    if (!subscribed && !pending) return;
    const key = JSON.stringify([event.backend, params.threadId]);
    const delta = subscribed && !ownerFlushed ? readDelta(event, params) : undefined;
    const previous = pending?.get(key);
    if (!delta) {
      if (previous) this.finish(owner, key, previous);
      if (subscribed) this.emit(event);
      return;
    }
    const { text, identity, bytes } = delta;
    const assistant = event.notification.method === "item/agentMessage/delta";
    const size = assistant ? Buffer.byteLength(text) : text.length;
    const limit = assistant ? TEXT_BYTES : MAX_CHARS;
    const compatible = previous?.identity === identity
      && (bytes === undefined || Number.isSafeInteger(previous.bytes! + bytes));
    const room = limit - (compatible ? previous.size : 0);
    if (assistant && size > room) {
      // Fill the same frames regardless of fragmentation. Never split a
      // scalar or repeatedly measure the accumulated run.
      const encoded = Buffer.from(text);
      let start = 0;
      let remainingBytes = bytes;
      while (start < size) {
        let end = Math.min(size, start + (start === 0 ? room : limit));
        while (end > start && (encoded[end] & 0xc0) === 0x80) end--;
        if (end > start) {
          const count = remainingBytes === undefined ? undefined
            : end === size ? remainingBytes : Math.min(remainingBytes, end - start);
          if (count !== undefined) remainingBytes! -= count;
          this.push({ ...event, notification: { ...event.notification, params: {
            ...params, delta: encoded.toString("utf8", start, end), ...(count !== undefined && { bytes: count }),
          } } } as AgentEvent);
        }
        if (end < size) {
          const run = this.owners.get(owner)?.get(key);
          if (run) this.finish(owner, key, run);
        }
        if (end === start) {
          // The first scalar did not fit the preceding partial frame.
          this.push(event);
          return;
        }
        start = end;
      }
      return;
    }
    if (compatible && size <= room && (assistant || previous.chunks.length < MAX_DELTA_PARTS)) {
      previous.chunks.push(text);
      previous.size += size;
      if (bytes !== undefined) previous.bytes = previous.bytes! + bytes;
      if (assistant && previous.size === limit) this.finish(owner, key, previous);
      return;
    }
    if (assistant && size === limit) {
      if (previous) this.finish(owner, key, previous);
      this.emit(event);
      return;
    }
    const run: Pending = {
      event,
      identity,
      chunks: [text],
      size,
      bytes,
      cancel: this.scheduleFlush(() => {
        if (this.owners.get(owner)?.get(key) === run) this.finish(owner, key, run);
      }, assistant ? WINDOW_MS : OTHER_WINDOW_MS),
    };
    if (!pending) {
      pending = new Map();
      this.owners.set(owner, pending);
    }
    pending.set(key, run);
    // Delivery can synchronously close the subscriber. Install the new timer
    // first so teardown also sees the chunk that ended the preceding run.
    if (previous) this.emitRun(previous);
  }

  pendingText(backend: string, threadId: string) {
    const run = this.owners.get(undefined)?.get(JSON.stringify([backend, threadId]));
    const notice = run?.event.notification;
    if (!run || notice?.method !== "item/agentMessage/delta") return;
    const { itemId, turnId } = notice.params;
    if (typeof itemId !== "string") return;
    return { itemId, turnId: turnId ?? undefined, delta: run.chunks.join("") };
  }

  discardLocalThread(backend: string, threadId: string, wants: (event: AgentEvent) => boolean) {
    const pending = this.owners.get(undefined);
    const key = JSON.stringify([backend, threadId]);
    const run = pending?.get(key);
    if (!pending || !run || wants(run.event)) return;
    run.cancel();
    pending.delete(key);
    if (!pending.size) this.owners.delete(undefined);
  }

  discardUnwanted(wants: (event: AgentEvent) => boolean) {
    for (const [owner, pending] of this.owners) {
      for (const [key, run] of pending) {
        if (!wants(run.event)) {
          run.cancel();
          pending.delete(key);
        }
      }
      if (!pending.size) this.owners.delete(owner);
    }
  }

  flushLocalThread(backend: AgentEvent["backend"], threadId: string): void {
    const key = JSON.stringify([backend, threadId]);
    const run = this.owners.get(undefined)?.get(key);
    if (run) this.finish(undefined, key, run);
  }

  flush(): void {
    for (const [owner, pending] of this.owners) this.flushOwner(owner, pending);
  }

  clear(): void {
    for (const pending of this.owners.values()) {
      for (const run of pending.values()) run.cancel();
      pending.clear();
    }
    this.owners.clear();
  }

  private flushOwner(owner: string | undefined, pending: Map<string, Pending>): void {
    for (const [key, run] of pending) this.finish(owner, key, run);
  }

  private finish(owner: string | undefined, key: string, run: Pending): void {
    const pending = this.owners.get(owner)!;
    pending.delete(key);
    if (pending.size === 0) this.owners.delete(owner);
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
