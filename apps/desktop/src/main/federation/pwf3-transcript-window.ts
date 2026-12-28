import { decodeEntry, entrySegments } from "./pwf3-history-entry";
import type { TailCandidate, TailRow } from "@pwragent/owner-core/history-tail";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { historySegments, type HistorySegment, type HistorySnapshot } from "../app-server/pwf3-history-projection";

type Pending = { itemId: string };
type Item = { offset: number; chunks?: string[]; prefix?: "missing" | "recovered"; finished?: true; seeded?: true | "provisional" };

// A provider page may contain some, all or none of the dirty run. Expose
// only committed bytes. The very next log record then starts at precisely
// the end of the installed message, for existing and new readers alike.
export class TranscriptWindow {
  private readonly items = new Map<string, Item>();
  private retained = 0;
  private readonly budget = 256 * 1024;

  private anchored = false;

  get hasCommittedOffsets() {
    return this.anchored && this.items.size > 0;
  }

  clear(observedStart = false) {
    this.anchored = observedStart;
    this.items.clear();
    this.retained = 0;
  }

  complete(itemId: string, text?: string) {
    const item = this.items.get(itemId);
    if (!item) return;
    if (item.prefix && text === undefined) return;
    if (item.chunks) this.retained -= item.offset;
    if (item.prefix && text !== undefined) {
      // Keep the authoritative replacement across duplicate completions
      // and preserve insertion order when items finish out of order.
      this.items.set(itemId, { offset: 0, chunks: [], prefix: "recovered" });
      this.store(itemId, text);
    } else {
      this.items.delete(itemId);
    }
  }

  // A completed message that extends exactly the bytes already streamed
  // needs no snapshot. Commit the remainder and keep the full text in the
  // window, so a lagging provider page cannot shorten it for a new reader.
  // Returns undefined, changing nothing, when continuity cannot be proven.
  finish(itemId: string, text: string) {
    const item = this.items.get(itemId);
    if (!this.anchored || !item?.chunks || item.prefix) return;
    const streamed = item.chunks.join("");
    if (!text.startsWith(streamed)) return;
    const rest = text.slice(streamed.length);
    if (this.retained + Buffer.byteLength(rest) > this.budget) return;
    const offset = rest ? this.store(itemId, rest) : item.offset;
    item.finished = true;
    delete item.seeded;
    return { offset, text: rest };
  }

  append(itemId: string, delta: string) {
    return this.store(itemId, delta, !this.anchored);
  }

  private store(itemId: string, delta: string, missingPrefix = false) {
    const item: Item = this.items.get(itemId) ?? { offset: 0, chunks: [] };
    if (!this.items.has(itemId) && this.items.size >= 512) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    if (missingPrefix) item.prefix = "missing";
    delete item.seeded;
    const offset = item.offset;
    const bytes = Buffer.byteLength(delta);
    if (item.chunks && this.retained + bytes > this.budget) this.release(itemId);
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

  // Finished messages give up their retained text before a streaming one
  // does, all in one pass so a full window costs one scan, not one per
  // delta. Each keeps its committed offset, so a reader still needs a
  // provider page through that offset and never sees it shortened.
  private release(itemId: string) {
    for (const [id, item] of this.items) {
      if (id === itemId || !item.finished || !item.chunks) continue;
      this.retained -= item.offset;
      item.chunks = undefined;
    }
  }

  private checkPrefix(pending?: Pending) {
    // An unversioned page cannot tell us how much of a racing run it
    // includes, even if multiple reads agree. Leave this feed uninstalled
    // until completion resolves each affected item or the turn changes.
    // Reading must neither flush a pending run nor advance the replay log.
    if (!this.anchored) {
      if (pending) throw new CommandError(E.ERR_CURSOR_EXPIRED);
      for (const item of this.items.values()) {
        if (item.prefix === "missing") throw new CommandError(E.ERR_CURSOR_EXPIRED);
      }
    }
  }

  private seed(id: string, text: string, provisional = false) {
    this.store(id, text);
    this.items.get(id)!.seeded = provisional ? "provisional" : true;
  }

  // A viewport contains only the newest owner rows. A provider-only
  // offset is useful for the next delta, but never evidence that an older
  // item belongs at the new tail. Only an observed live run can add one.
  join(rows: readonly TailRow[], turnId: string, pending?: Pending): readonly TailCandidate[] {
    this.checkPrefix(pending);
    const visible = new Map<string, TailRow>();
    for (const row of rows) {
      if (row.turnId === turnId && row.type === "message" && row.role === "assistant") visible.set(row.id, row);
    }
    for (const [id, item] of this.items) {
      if (!item.seeded) continue;
      const row = visible.get(id);
      if (row?.type === "message" && !row.start && (pending?.itemId === id || row.text === item.chunks?.join(""))) continue;
      if (item.chunks) this.retained -= item.offset;
      this.items.delete(id);
    }
    for (const [id, row] of visible) {
      if (!this.items.has(id) && row.type === "message" && !row.start) {
        this.seed(id, pending?.itemId === id ? "" : row.text);
      }
    }
    this.anchored = true;
    let joined: TailCandidate[] | undefined;
    for (const [id, item] of this.items) {
      const provider = visible.get(id);
      if (provider && item.seeded && pending?.itemId !== id) continue;
      if (!item.offset && pending?.itemId === id) {
        if (provider) joined = (joined ?? rows).filter(entry => entry !== provider);
        continue;
      }
      const text = item.chunks?.join("");
      if (text === undefined) {
        if (!provider || provider.start || provider.bytes !== item.offset) throw new CommandError(E.ERR_CURSOR_EXPIRED);
        continue;
      }
      if (provider?.type === "message") {
        if (provider.start) {
          if (text.length !== provider.length || !text.endsWith(provider.text)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
        } else if (provider.text !== text) {
          joined ??= rows.slice();
          joined[joined.indexOf(provider)] = { ...provider, text };
        }
      } else if (text) {
        joined ??= rows.slice();
        joined.push({ type: "message", role: "assistant", status: "in_progress", id, turnId, text });
      }
    }
    return joined ?? rows;
  }

  capture(view: HistorySnapshot, snapshot: ReplayCursor, turnId?: string, pending?: Pending, provisional = false): HistorySnapshot {
    if (!turnId) return { ...view, snapshot };
    this.checkPrefix(pending);
    const position = view.indexOf(turnId);
    const index = position < 0 ? view.length : position;
    const original = position < 0 ? [] : view.at(index).items;
    const provider = new Map<string, string[]>();
    const lengths = new Map<string, number>();
    for (const item of original) {
      if (item.role !== "assistant" || item.origin !== "message" || typeof item.content !== "string") continue;
      const parts = provider.get(item.itemId) ?? [];
      lengths.set(item.itemId, item.offset + Buffer.byteLength(item.content));
      parts.push(item.content);
      provider.set(item.itemId, parts);
    }
    // A completion can overtake the last provider read. Treat those
    // draft offsets as provisional until the next observation. A pending
    // or committed delta always owns its offset, even on a lagging page.
    for (const [id, item] of this.items) {
      if (item.seeded === "provisional" && id !== pending?.itemId) this.complete(id);
    }
    for (const [id, parts] of provider) {
      if (!this.items.has(id)) this.seed(id, pending?.itemId === id ? "" : parts.join(""), provisional);
    }
    this.anchored = true;

    if (!this.items.size) return { ...view, snapshot };
    const seen = new Set<string>();
    const result: HistorySegment[] = [];
    const metadata = new Map<string, HistorySegment[]>();
    const hidden = (id: string) => !this.items.get(id)?.offset && pending?.itemId === id;
    const add = (itemId: string) => {
      if (seen.has(itemId)) return;
      seen.add(itemId);
      const item = this.items.get(itemId)!;
      if (hidden(itemId)) return;
      let content = item.chunks?.join("");
      if (content === undefined) {
        // Beyond the live window require a provider baseline through the
        // committed offset. A lagging read cannot prove continuity.
        const bytes = Buffer.from(provider.get(itemId)?.join("") ?? "");
        if (bytes.length < item.offset || (bytes[item.offset] & 0xc0) === 0x80) throw new CommandError(E.ERR_CURSOR_EXPIRED);
        content = bytes.toString("utf8", 0, item.offset);
      }
      const pieces = metadata.get(itemId);
      if (pieces) {
        const message = decodeEntry(turnId, pieces);
        if (message.type !== "message") throw new CommandError(E.ERR_CURSOR_EXPIRED);
        // Parts can mirror uncommitted provider text. A live cut admits
        // only the committed prefix through the very same byte offset.
        if (message.parts?.some(part => part.type === "text") && content !== provider.get(itemId)?.join("")) {
          message.parts = [{ type: "text", text: content }, ...message.parts.filter(part => part.type !== "text")];
          result.push(...entrySegments(message));
        } else result.push(...pieces);
      }
      result.push({ role: "assistant", origin: "message", offset: 0, itemId, content });
    };
    for (const item of original) {
      if (item.entry && provider.has(item.itemId)) {
        const pieces = metadata.get(item.itemId) ?? [];
        pieces.push(item);
        metadata.set(item.itemId, pieces);
      } else if (this.items.has(item.itemId) && item.role === "assistant" && typeof item.content === "string") add(item.itemId);
      else if (provider.has(item.itemId) && typeof item.content !== "string") {
        // Media offsets follow the UTF-8 text, even for image-only messages.
        if (!hidden(item.itemId)) result.push({ ...item,
          offset: item.offset - lengths.get(item.itemId)! + this.items.get(item.itemId)!.offset });
      }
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
