import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { firstPartId, historyUnits } from "./connect-history";

/** Text of a running turn that its provider is still writing, under the row `id` that shows it. */
export type LiveText = { item: string; id: string; kind: "message" | "thinking"; text: string };
/** A tool call that started and has not ended, under the label its provider gave it. */
export type LiveStep = { id: string; label: string; start: number };
/** The text that follows the first `offset` bytes of a row. */
export type LivePiece = Pick<LiveText, "id" | "kind"> & { offset: number; added: string };

export interface LiveSink {
  interested(thread: string): boolean;
  deliver(thread: string, piece: LivePiece): void;
  /** A tool call began that an open thread shows as running. */
  stepped(thread: string): void;
}

type ItemParams = { startedAtMs?: number; turnId?: string; item: { id: string; type?: string; command?: string; toolName?: string } };
type DeltaParams = { turnId?: string; itemId: string; delta: string; stream?: string; contentIndex?: number; summaryIndex?: number };

type Thread = {
  live?: LiveText;
  /** How much of `live.text` the sinks have, in UTF-16 units and in bytes. */
  sent: number;
  bytes: number;
  /** The newest finished message. A provider's history can list it later. */
  ended?: LiveText;
  /** This owner came in the middle of a turn, so the next text can lack its beginning. */
  partial: boolean;
  /** The turn that this owner saw start, unless its agent had not named it yet. */
  turn?: string;
  /** The newest text that this owner saw begin. */
  begun?: string;
  /** Items whose beginning this owner missed, or whose text is complete. */
  closed: Set<string>;
  running: Map<string, LiveStep & { turn?: string }>;
  section?: string;
  /** How many thinking rows the current item has filled. */
  filled: number;
};

// Thinking can be long, and only its latest part is worth following. A new row
// takes over from a full one.
const maxThreads = 64, maxItems = 512, flushMs = 120, stepMs = 300, thinkingUnits = 2000;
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
  private readonly stepped = new Set<string>();
  private stepTimer?: NodeJS.Timeout;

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
      clearTimeout(this.stepTimer);
      this.timer = this.stepTimer = undefined;
      this.threads.clear();
      this.due.clear();
      this.stepped.clear();
    };
  }

  /** Publish what is pending, then say what the sinks now have. */
  read(thread: string): { live?: LiveText; ended?: LiveText; running: LiveStep[] } {
    this.flush(thread);
    const { live, sent = 0, ended, running } = this.threads.get(thread) ?? {};
    return {
      live: live && sent ? { ...live, text: whole(live.text.slice(0, sent)) } : undefined,
      ended: ended && { ...ended, text: whole(ended.text) },
      running: [...running?.values() ?? []],
    };
  }

  /** The state of a thread. Without `turn/started` its turn was already running. */
  private open(key: string, partial = true) {
    const state: Thread = this.threads.get(key)
      ?? { sent: 0, bytes: 0, filled: 0, partial, closed: new Set(), running: new Map() };
    // The least recently active thread goes first.
    this.threads.delete(key);
    this.threads.set(key, state);
    if (this.threads.size > maxThreads) {
      const oldest: string = this.threads.keys().next().value!;
      this.threads.delete(oldest);
      this.due.delete(oldest);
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
      case "turn/started": {
        // An agent can replace a pending turn with its own, and a review can
        // start one beside it. Neither interrupts the text being written.
        const { turn, turnId = turn?.id } = notification.params as { turnId?: string; turn?: { id: string } };
        const known = this.threads.has(key), state = this.open(key, false);
        if (!known && !turnId?.startsWith("pending:")) state.turn = turnId;
        for (const [id, step] of state.running) if (step.turn !== turnId) state.running.delete(id);
        return;
      }
      case "turn/completed":
      case "turn/failed":
      case "turn/cancelled":
        this.threads.delete(key);
        this.due.delete(key);
        return;
      case "item/started": {
        const { item, startedAtMs, turnId } = notification.params as ItemParams;
        const label = item.command?.trim().split("\n", 1)[0] || item.toolName;
        const state = this.open(key);
        if (!label) state.begun = item.id;
        else if (state.running.size < maxItems) {
          state.running.set(item.id, { id: item.id, label, start: startedAtMs ?? this.now(), turn: turnId });
          this.step(key);
        }
        return;
      }
      case "item/completed": {
        const { id, type } = (notification.params as ItemParams).item;
        const text = type === "agentMessage" || type === "reasoning";
        const state = text ? this.open(key) : this.threads.get(key);
        if (!state) return;
        state.running.delete(id);
        // Whatever text comes next, this owner sees it begin.
        if (text) {
          state.partial = false;
          state.turn = undefined;
        }
        if (state.live?.item === id) this.end(key, state);
        return;
      }
      case "item/agentMessage/delta": {
        const params = notification.params as DeltaParams;
        if (!params.stream) this.write(key, "message", "", params);
        return;
      }
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta": {
        const params = notification.params as DeltaParams;
        this.write(key, "thinking", params.contentIndex === undefined ? "summary " + params.summaryIndex : "text " + params.contentIndex, params);
        return;
      }
    }
  }

  private write(key: string, kind: LiveText["kind"], section: string, { itemId: id, turnId, delta }: DeltaParams) {
    if (!delta) return;
    const state = this.open(key);
    // The first sight of a thread can be the middle of an item. Nothing says
    // what came before, so that item waits for the provider's history.
    const missed = state.partial || state.turn !== undefined && turnId !== undefined && state.turn !== turnId;
    state.partial = false;
    state.turn = undefined;
    if (missed && state.begun !== id) state.closed.add(id);
    if (state.closed.has(id)) return;
    if (state.live?.item !== id) {
      if (state.live) this.end(key, state);
      state.filled = state.sent = state.bytes = 0;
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
      state.sent = state.bytes = 0;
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

  /** Refresh once for a burst of calls, and never for one that already ended. */
  private step(key: string) {
    this.stepped.add(key);
    this.stepTimer ??= setTimeout(() => {
      this.stepTimer = undefined;
      const threads = [...this.stepped];
      this.stepped.clear();
      for (const thread of threads) {
        if (!this.threads.get(thread)?.running.size) continue;
        for (const sink of this.sinks) sink.stepped(thread);
      }
    }, stepMs).unref();
  }

  /** The provider wrote the end of this text. */
  private end(key: string, state: Thread) {
    this.flush(key);
    if (state.live?.kind === "message") state.ended = state.live;
    this.close(key, state);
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
    const added = whole(live.text.slice(state.sent, end));
    const piece = { id: live.id, kind: live.kind, offset: state.bytes, added };
    state.sent = end;
    state.bytes += Buffer.byteLength(added);
    for (const sink of this.sinks) if (sink.interested(key)) sink.deliver(key, piece);
  }
}
