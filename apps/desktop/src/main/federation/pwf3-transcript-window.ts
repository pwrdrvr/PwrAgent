import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { historySegments, type HistorySegment, type HistorySnapshot } from "../app-server/pwf3-history-projection";

type Pending = { itemId: string; turnId?: string; delta: string };

// A provider page may contain some, all or none of the dirty run. Expose
// only committed bytes. The very next log record then starts at precisely
// the end of the installed message, for existing and new readers alike.
export class TranscriptWindow {
  private readonly items = new Map<string, { offset: number; chunks?: string[] }>();
  private retained = 0;
  private readonly budget = 256 * 1024;

  private observedStart = false;
  private captured = false;

  clear(observedStart = false) {
    this.observedStart = observedStart;
    this.captured = false;
    this.items.clear();
    this.retained = 0;
  }

  forget(itemId: string) {
    const item = this.items.get(itemId);
    if (item?.chunks) this.retained -= item.offset;
    this.items.delete(itemId);
  }

  append(itemId: string, delta: string) {
    const item = this.items.get(itemId) ?? { offset: 0, chunks: [] as string[] };
    if (!this.items.has(itemId) && this.items.size >= 512) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    const offset = item.offset;
    const bytes = Buffer.byteLength(delta);
    if (item.chunks && this.retained + bytes <= this.budget) {
      item.chunks.push(delta);
      this.retained += bytes;
    } else {
      if (item.chunks) this.retained -= offset;
      item.chunks = undefined;
    }
    item.offset += bytes;
    this.items.set(itemId, item);
    return offset;
  }

  // Without a witnessed turn start, the page may have been sampled anywhere
  // inside the first batch. Never infer that cut from the text of that page.
  needsBaseline(view: HistorySnapshot, turnId?: string, pending?: Pending) {
    if (this.observedStart || this.captured || !turnId || (!this.items.size && !pending)) return false;
    const index = view.indexOf(turnId);
    return index >= 0 && view.at(index).items.some(item => item.role === "assistant" && item.origin === "message"
      && (this.items.has(item.itemId) || pending?.itemId === item.itemId));
  }

  capture(view: HistorySnapshot, snapshot: ReplayCursor, turnId?: string, pending?: Pending): HistorySnapshot {
    if (!turnId) return { ...view, snapshot };
    const position = view.indexOf(turnId);
    const index = position < 0 ? view.length : position;
    const original = position < 0 ? [] : view.at(index).items;
    const provider = new Map<string, string[]>();
    for (const item of original) {
      if (item.role !== "assistant" || item.origin !== "message" || typeof item.content !== "string") continue;
      const parts = provider.get(item.itemId) ?? [];
      parts.push(item.content);
      provider.set(item.itemId, parts);
    }
    // A first read can join an already-running turn. Seed its byte offsets
    // exactly once. Subsequent reads never advance a live cursor.
    const seeds = new Map<string, string>();
    for (const [id, parts] of provider) {
      const live = this.items.get(id);
      if (live && (this.observedStart || this.captured)) continue;
      let text = parts.join("");
      const dirty = pending?.itemId === id ? pending.delta : "";
      if (dirty && (this.observedStart || this.captured)) text = "";
      else if (live || dirty) {
        // The owner took this baseline after the observed bytes and checked
        // that the feed did not advance. Subtract only the unpublished tail.
        if (live && !live.chunks) throw new CommandError(E.ERR_CURSOR_EXPIRED);
        const committed = live?.chunks?.join("") ?? "";
        const observed = committed + dirty;
        if (text.endsWith(observed)) text = text.slice(0, text.length - dirty.length);
        else {
          // A lagging provider can precede the entire run. If even a partial
          // overlap is possible, require a new cut instead of guessing.
          if (text && observed.includes(text.at(-1)!)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          text += committed;
        }
      }
      seeds.set(id, text);
    }
    for (const [id, text] of seeds) {
      this.forget(id);
      this.append(id, text);
    }
    this.captured = true;

    if (!this.items.size) return { ...view, snapshot };
    const seen = new Set<string>();
    const result: HistorySegment[] = [];
    const add = (itemId: string) => {
      if (seen.has(itemId)) return;
      seen.add(itemId);
      const item = this.items.get(itemId)!;
      if (!item.offset) return;
      let content = item.chunks?.join("");
      if (content === undefined) {
        // Beyond the live window require a provider baseline through the
        // committed offset. A lagging read cannot prove continuity.
        const bytes = Buffer.from(provider.get(itemId)?.join("") ?? "");
        if (bytes.length < item.offset || (bytes[item.offset] & 0xc0) === 0x80) throw new CommandError(E.ERR_CURSOR_EXPIRED);
        content = bytes.toString("utf8", 0, item.offset);
      }
      result.push({ role: "assistant", origin: "message", offset: 0, itemId, content });
    };
    for (const item of original) {
      if (this.items.has(item.itemId) && item.role === "assistant" && typeof item.content === "string") add(item.itemId);
      else result.push(item);
    }
    for (const id of this.items.keys()) add(id);
    const turn = { turnId, items: historySegments(result) };
    return {
      ...view, snapshot,
      length: Math.max(view.length, index + 1),
      indexOf: id => id === turnId ? index : view.indexOf(id),
      at: i => i === index ? turn : view.at(i),
    };
  }
}
