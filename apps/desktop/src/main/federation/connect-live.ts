import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { firstPartId, historyUnits } from "./connect-history";

/** Text of a running turn that its provider is still writing, under the row `id` that shows it. */
export type LiveText = { item: string; id: string; kind: "message" | "thinking"; text: string };
/** A tool call that started and has not ended, under the label its provider gave it. */
export type LiveStep = { id: string; label: string; start: number };
/** Exactly the text that follows what `text` held before. */
export type LivePiece = { live: LiveText; added: string };

export interface LiveSink {
  interested(thread: string): boolean;
  deliver(thread: string, piece: LivePiece): void;
}

type ItemParams = { startedAtMs?: number; item: { id: string; command?: string; toolName?: string } };
type DeltaParams = { itemId: string; delta: string; stream?: string; contentIndex?: number; summaryIndex?: number };

type Thread = {
  live?: LiveText;
  /** How much of `live.text` the sinks have. */
  sent: number;
  /** Items whose beginning this owner missed, or whose text is complete. */
  closed: Set<string>;
  running: Map<string, LiveStep>;
  section?: string;
  /** How many thinking rows the current item has filled. */
  filled: number;
};

// Thinking can be long, and only its latest part is worth following. A new row
// takes over from a full one.
const maxThreads = 64, maxItems = 512, flushMs = 120, thinkingUnits = 2000;
const liveThreadKey = (backend: string, threadId: string) => JSON.stringify([backend, threadId]);

/** The wire refuses half of a pair. Its replacement has the same length in UTF-8. */
const whole = (text: string) => text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");

function rowId(kind: LiveText["kind"], item: string, part: number) {
  return firstPartId(kind === "message" ? item : "thinking-" + part + "-" + item);
}

/**
 * What the running turns of this owner have written so far. A provider's
 * history can lag behind its stream, or hold any part of a message, so a page
 * and the pushes after it both take their text from here. It is kept only in
 * memory, and only while the text is being written.
 */
export class ConnectLive {
  private readonly threads = new Map<string, Thread>();
  private readonly sinks = new Set<LiveSink>();
  private readonly due = new Set<string>();
  private stop?: () => void;
  private timer?: NodeJS.Timeout;

  constructor(private readonly onEvent: (listener: (event: AgentEvent) => void) => () => void,
    private readonly now = Date.now) {}

  follow(sink: LiveSink) {
    this.sinks.add(sink);
    this.stop ??= this.onEvent(event => this.observe(event));
    return () => {
      if (!this.sinks.delete(sink) || this.sinks.size) return;
      this.stop?.();
      this.stop = undefined;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.threads.clear();
      this.due.clear();
    };
  }

  /** Publish what is pending, then say what the sinks now have. */
  read(thread: string): { live?: LiveText; running: LiveStep[] } {
    this.flush(thread);
    const state = this.threads.get(thread);
    return { live: state?.live && state.sent ? { ...state.live, text: whole(state.live.text.slice(0, state.sent)) } : undefined, running: [...state?.running.values() ?? []] };
  }

  private open(key: string) {
    let state = this.threads.get(key);
    if (!state) {
      this.threads.set(key, state = { sent: 0, filled: 0, closed: new Set(), running: new Map() });
      if (this.threads.size > maxThreads) this.threads.delete(this.threads.keys().next().value!);
    }
    return state;
  }

  private observe(event: AgentEvent) {
    if (event.federationLocalOnly || event.federationTarget?.scope === "remote") return;
    const { notification } = event;
    const { threadId } = notification.params as { threadId?: unknown };
    if (typeof threadId !== "string") return;
    const key = liveThreadKey(event.backend, threadId);
    switch (notification.method) {
      case "turn/started":
        this.threads.delete(key);
        this.open(key);
        return;
      case "turn/completed":
      case "turn/failed":
      case "turn/cancelled":
        this.threads.delete(key);
        this.due.delete(key);
        return;
      case "item/started": {
        const { item, startedAtMs } = notification.params as ItemParams;
        const label = item.command?.trim().split("\n", 1)[0] || item.toolName;
        const { running } = this.open(key);
        if (label && running.size < maxItems) running.set(item.id, { id: item.id, label, start: startedAtMs ?? this.now() });
        return;
      }
      case "item/completed": {
        const state = this.open(key), { id } = (notification.params as ItemParams).item;
        state.running.delete(id);
        if (state.live?.item === id) this.close(key, state);
        return;
      }
      case "item/agentMessage/delta": {
        const { itemId, delta, stream } = notification.params as DeltaParams;
        if (!stream) this.write(key, "message", itemId, "", delta);
        return;
      }
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta": {
        const { itemId, delta, contentIndex, summaryIndex } = notification.params as DeltaParams;
        this.write(key, "thinking", itemId, contentIndex === undefined ? "summary " + summaryIndex : "text " + contentIndex, delta);
        return;
      }
    }
  }

  private write(key: string, kind: LiveText["kind"], id: string, section: string, delta: string) {
    if (!delta) return;
    // The first sight of a thread can be the middle of an item. Nothing says
    // what came before, so that item waits for the provider's history.
    if (!this.threads.has(key)) this.open(key).closed.add(id);
    const state = this.open(key);
    if (state.closed.has(id)) return;
    if (state.live?.item !== id) {
      if (state.live) this.close(key, state);
      state.filled = state.sent = 0;
      state.live = { item: id, kind, id: rowId(kind, id, 0), text: "" };
      state.section = section;
    } else if (state.section !== section) {
      // A provider can send both the raw thoughts and their summary. Follow one.
      if (state.section?.split(" ")[0] !== section.split(" ")[0]) return;
      state.section = section;
      state.live.text += "\n\n";
    }
    if (kind === "thinking" && state.live.text.length + delta.length > thinkingUnits) {
      this.flush(key);
      state.live = { ...state.live, id: rowId(kind, id, ++state.filled), text: "" };
      state.sent = 0;
      delta = Buffer.from(delta.slice(-thinkingUnits), "utf16le").toString("utf16le").replace(/^[\uDC00-\uDFFF]/, "");
    }
    state.live.text += delta;
    // A longer message has several parts on the wire. Its history brings them.
    if (state.live.text.length > historyUnits) return this.close(key, state);
    this.due.add(key);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      for (const thread of [...this.due]) this.flush(thread);
    }, flushMs).unref();
  }

  private close(key: string, state: Thread) {
    if (state.closed.size >= maxItems) state.closed.delete(state.closed.values().next().value!);
    if (state.live) state.closed.add(state.live.item);
    state.live = undefined;
    this.due.delete(key);
  }

  private flush(key: string) {
    this.due.delete(key);
    const state = this.threads.get(key);
    if (!state?.live) return;
    const { live } = state;
    // Half of a surrogate pair is not text yet.
    const last = live.text.charCodeAt(live.text.length - 1);
    const end = live.text.length - Number(last >= 0xd800 && last <= 0xdbff);
    if (end <= state.sent) return;
    const piece = { live: { ...live, text: live.text.slice(0, state.sent) }, added: whole(live.text.slice(state.sent, end)) };
    state.sent = end;
    for (const sink of this.sinks) if (sink.interested(key)) sink.deliver(key, piece);
  }
}

/** Whether a step began that an open thread shows as running. Text has its own pushes. */
export function startsStep(notification: AgentEvent["notification"]) {
  if (notification.method !== "item/started") return false;
  const { item } = notification.params as ItemParams;
  return !!(item.command || item.toolName);
}
