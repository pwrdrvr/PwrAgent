import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { firstPartId, historyUnits } from "./connect-history";
import { createHistoryJournal } from "./pwf3-history-journal";

/** Text of a running turn that its provider is still writing, under the row `id` that shows it. */
export type LiveText = { item: string; id: string; kind: "message" | "thinking"; text: string; order: number };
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

type Writer = {
  /** We saw this turn start, or have already crossed its first item boundary. */
  known: boolean;
  live?: LiveText;
  /** How much of `live.text` the sinks have, in UTF-16 units and in bytes. */
  sent: number;
  bytes: number;
  /** The newest finished message. A provider's history can list it later. */
  ended?: LiveText;
  /** The newest text this owner saw begin and has not closed. */
  begun?: string;
  /** Items whose beginning this owner missed, or whose text is complete. */
  closed: Set<string>;
  section?: string;
  /** How many thinking rows the current item has filled. */
  filled: number;
};

type Thread = {
  writers: Map<string | undefined, Writer>;
  dirty: Set<Writer>;
  running: Map<string, LiveStep & { turn?: string }>;
};

// Bound the number of partial and finished messages retained per thread.
const maxWriters = 8;
// Thinking can be long, and only its latest part is worth following. A new row
// takes over from a full one.
const maxThreads = 64, maxItems = 512, flushMs = 120, stepMs = 300, thinkingUnits = 2000;
/** Stands for a turn until its agent names it. */
const pendingTurn = "pending:";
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
  private order = 0;
  private readonly threads = new Map<string, Thread>();
  private readonly sinks = new Set<LiveSink>();
  private readonly due = new Set<string>();
  private stop?: () => void;
  private timer?: NodeJS.Timeout;
  private readonly stepped = new Set<string>();
  private stepTimer?: NodeJS.Timeout;
  private readonly captures = new Map<string, { readers: number; journal: ReturnType<typeof createHistoryJournal> }>();

  constructor(private readonly onEvent: (listener: (event: AgentEvent) => void) => () => void,
    private readonly now = Date.now,
    private readonly activeTurn?: Parameters<typeof createHistoryJournal>[0]) {}

  // A refresh can retire the subscription while a provider is still reading.
  // Prove that only the selected writer advanced, even on a late attach.
  beginWindow({ backend, threadId }: ThreadKey) {
    const active = this.activeTurn;
    if (!active || !this.stop || !isAppServerBackendKind(backend)) return;
    const thread = { backend, threadId };
    const turn = active(thread);
    if (!turn) return;
    const key = liveThreadKey(backend, threadId);
    const group = this.captures.get(key) ?? { readers: 0, journal: createHistoryJournal(active) };
    this.captures.set(key, group);
    group.readers++;
    const start = group.journal.cursor(thread);
    return {
      progressed: () => this.captures.get(key) === group && group.journal.completionsOnly(thread, start, turn)
        && active(thread) === turn,
      release: () => {
        if (--group.readers === 0 && this.captures.get(key) === group) this.captures.delete(key);
      },
    };
  }

  follow(sink: LiveSink) {
    this.sinks.add(sink);
    this.stop ??= this.onEvent(event => this.observe(event));
    return () => {
      if (!this.sinks.delete(sink) || this.sinks.size) return;
      this.stop?.();
      this.stop = undefined;
      this.captures.clear();
      clearTimeout(this.timer);
      clearTimeout(this.stepTimer);
      this.timer = this.stepTimer = undefined;
      this.threads.clear();
      this.due.clear();
      this.stepped.clear();
    };
  }

  /** Publish what is pending, then say what the sinks now have. */
  read(thread: string, committed?: Map<string, number>) {
    this.flush(thread);
    const state = this.threads.get(thread);
    const texts: LiveText[] = [];
    for (const { live, sent, bytes, ended } of state?.writers.values() ?? []) {
      if (ended) texts.push({ ...ended, text: whole(ended.text) });
      if (live && sent) {
        committed?.set(live.id, bytes);
        texts.push({ ...live, text: whole(live.text.slice(0, sent)) });
      }
    }
    // Two turns can start writing in a different order than they started.
    texts.sort((a, b) => b.order - a.order);
    return { texts, running: [...state?.running.values() ?? []] };
  }

  private open(key: string): Thread {
    const state: Thread = this.threads.get(key)
      ?? { writers: new Map(), dirty: new Set(), running: new Map() };
    // The least recently active thread goes first.
    this.threads.delete(key);
    this.threads.set(key, state);
    if (this.threads.size > maxThreads) {
      const oldest: string = this.threads.keys().next().value!;
      this.threads.delete(oldest);
      this.due.delete(oldest);
      this.stepped.delete(oldest);
    }
    return state;
  }

  private writer({ writers }: Thread, turn: string | undefined, item?: string, starting = false) {
    const found = writers.get(turn);
    if (found && (!item || found.live?.item === item || found.closed.has(item))) return found;
    // A provider can name a pending turn after its first text, or omit
    // turnId from an item notification. Follow the item across that boundary.
    if (item) {
      for (const [id, writer] of writers) {
        if (turn && id && !id.startsWith(pendingTurn)) continue;
        if (writer.live?.item !== item && writer.begun !== item) continue;
        if (turn && !found?.live && !found?.ended) {
          writers.delete(id);
          writers.set(turn, writer);
        }
        return writer;
      }
      // Only an item start proves an untagged prefix. A delta or completion
      // must match the item above, even between texts on a single known turn.
      if (!turn && (!starting || writers.size)) {
        const only = starting && writers.size === 1 ? writers.values().next().value : undefined;
        if (only && !only.live && !only.begun) return only;
        // A later suffix must still wait for history when the other items end.
        for (const writer of writers.values()) this.remember(writer, item);
        return;
      }
    }
    if (found) return found;
    if (writers.size >= maxWriters) {
      // Prefer history for excess turns. Never evict another turn's text for a new start.
      const idle = [...writers].find(([, writer]) => !writer.live && !writer.ended);
      if (!idle) return;
      writers.delete(idle[0]);
    }
    const writer: Writer = { known: false, sent: 0, bytes: 0, filled: 0, closed: new Set() };
    writers.set(turn, writer);
    return writer;
  }

  private observe(event: AgentEvent) {
    if (event.federationLocalOnly || event.federationTarget?.scope === "remote") return;
    const { notification } = event;
    const { threadId } = notification.params as { threadId?: unknown };
    if (typeof threadId !== "string") return;
    const key = liveThreadKey(event.backend, threadId);
    this.captures.get(key)?.journal.record(event.backend, notification);
    switch (notification.method) {
      case "turn/started": {
        // An agent can replace a pending turn with its own, and a review can
        // start one beside it. Neither interrupts the text being written.
        const { turn, turnId = turn?.id } = notification.params as { turnId?: string; turn?: { id: string } };
        const state = this.open(key);
        if (turnId && !turnId.startsWith(pendingTurn)) {
          for (const [id, pending] of state.writers) {
            if (id?.startsWith(pendingTurn) && !pending.begun && !pending.live && !pending.ended && !pending.closed.size) {
              state.writers.delete(id);
            }
          }
        }
        const writer = this.writer(state, turnId);
        if (writer) writer.known = true;
        for (const [id, step] of state.running) if (!step.turn || !state.writers.has(step.turn)) state.running.delete(id);
        return;
      }
      case "turn/completed":
      case "turn/failed":
      case "turn/cancelled": {
        const { turn, turnId = turn?.id } = notification.params as { turnId?: string; turn?: { id: string } };
        this.finish(key, turnId);
        return;
      }
      case "item/started": {
        const { item, startedAtMs, turnId } = notification.params as ItemParams;
        const label = item.command?.trim().split("\n", 1)[0] || item.toolName;
        const state = this.open(key);
        if (!label) {
          if (item.type !== "agentMessage" && item.type !== "reasoning") return;
          const writer = this.writer(state, turnId, item.id, true);
          if (writer && !writer.closed.has(item.id)) writer.begun = item.id;
        } else if (state.running.size < maxItems) {
          state.running.set(item.id, { id: item.id, label, start: startedAtMs ?? this.now(), turn: turnId });
          this.step(key);
        }
        return;
      }
      case "item/completed": {
        const { item: { id, type }, turnId } = notification.params as ItemParams;
        const text = type === "agentMessage" || type === "reasoning";
        const state = text ? this.open(key) : this.threads.get(key);
        if (!state) return;
        const step = state.running.get(id);
        if (step && (!turnId || !step.turn || step.turn === turnId)) state.running.delete(id);
        if (text) {
          const writer = this.writer(state, turnId, id);
          if (!writer) return;
          writer.known = true;
          if (writer.live?.item === id) this.end(key, state, writer);
          else this.remember(writer, id);
        }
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
    const thread = this.open(key);
    const state = this.writer(thread, turnId, id);
    if (!state) return;
    // On late attach only this turn's first text may be missing its prefix.
    if (!state.known) {
      // An unrelated pending start is not evidence for this item.
      if (state.begun !== id) this.remember(state, id);
      state.known = true;
    }
    if (state.closed.has(id)) return;
    if (state.live?.item !== id) {
      if (state.live) this.end(key, thread, state);
      state.filled = state.sent = state.bytes = 0;
      state.live = { item: id, kind, id: rowId(kind, id, 0), text: "", order: ++this.order };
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
    if (state.live.text.length > historyUnits) return this.close(key, thread, state);
    thread.dirty.add(state);
    this.due.add(key);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      for (const thread of [...this.due]) this.flush(thread);
    }, flushMs).unref();
  }

  /** A turn ended. What another turn of this thread does goes on. */
  private finish(key: string, turnId: string | undefined) {
    const state = this.threads.get(key);
    if (!state) return;
    const { writers, running, dirty } = state;
    for (const [id, step] of running) if (!turnId || !step.turn || step.turn === turnId) running.delete(id);
    if (turnId) {
      const writer = writers.get(turnId);
      if (writer) dirty.delete(writer);
      writers.delete(turnId);
      // A late attach may see only unnamed items until the terminal event.
      // Drop orphaned text when the last named turn drains, but a known
      // sibling's completion cannot end an anonymous item still in flight.
      const anonymous = writers.get(undefined);
      if (anonymous && writers.size === 1 && (!writer || (!anonymous.live && !anonymous.begun))) {
        dirty.delete(anonymous);
        writers.delete(undefined);
      }
      if (!dirty.size) this.due.delete(key);
      if (writers.size || running.size) return;
    }
    this.due.delete(key);
    this.threads.delete(key);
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
  private end(key: string, thread: Thread, state: Writer) {
    // A later writer can finish before the timer publishes the first one.
    // Publish in the order the texts became dirty, just as the timer would.
    this.flush(key);
    if (state.live?.kind === "message") state.ended = state.live;
    this.close(key, thread, state);
  }

  private remember(state: Writer, id: string) {
    if (state.begun === id) state.begun = undefined;
    if (state.closed.has(id)) return;
    if (state.closed.size >= maxItems) state.closed.delete(state.closed.values().next().value!);
    state.closed.add(id);
  }

  private close(key: string, thread: Thread, state: Writer) {
    if (state.live) this.remember(state, state.live.item);
    state.live = undefined;
    thread.dirty.delete(state);
    if (!thread.dirty.size) this.due.delete(key);
  }

  private flush(key: string) {
    this.due.delete(key);
    const thread = this.threads.get(key);
    if (thread) for (const writer of thread.dirty) this.publish(key, thread, writer);
  }

  private publish(key: string, thread: Thread, state: Writer) {
    thread.dirty.delete(state);
    const { live } = state;
    if (!live) return;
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
