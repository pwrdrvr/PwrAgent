import { randomBytes } from "node:crypto";
import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import {
  history, resourceRef, type latestHistoryWindow, type ReplayCursor, type ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { countHistory } from "../federation/pwf3-telemetry";

export type HistoryRequest = Infer<typeof history>;
export type HistoryWindow = Infer<typeof latestHistoryWindow>;
type Turn = HistoryWindow["turns"][number];
export type HistorySegment = Turn["items"][number];
export interface ReplyRequest {
  thread: ThreadKey;
  turnId: string;
  itemId?: string;
  text: string;
}

declare const indexed: unique symbol;
type IndexedSegments = readonly HistorySegment[] & { readonly [indexed]: true };

// The authorized owner index and its replay position must be captured together.
// Index oldest first, by unique turn ID. Only accessed turns need to be resident.
export interface HistorySnapshot {
  readonly snapshotId: string;
  readonly snapshot: ReplayCursor;
  readonly length: number;
  readonly previousCursor?: string;
  readonly hasEarlier?: boolean;
  // Where the journal last recorded a change outside the running turn.
  readonly earlierRevision?: ReplayCursor;
  indexOf(turnId: string): number;
  at(index: number): { turnId: string; items: IndexedSegments; revision?: string; size?: number };
}
export interface HistorySelection {
  beforeTurnId?: string;
  desktop?: boolean;
  gap?: boolean;
  /** Owner-local permission for the last live attempt, never a wire field. */
  completing?: () => boolean;
  /** A continuation may use this exact cached index, never extend it. */
  retained?: Pick<HistorySnapshot, "snapshot" | "snapshotId">;
}
export type CaptureHistory = (thread: ThreadKey, signal: AbortSignal, latestLimit?: number, selection?: HistorySelection) => Promise<HistorySnapshot | undefined>;

// Normalize once when indexing a turn. Offsets within text are UTF-8 bytes.
// Replayed segments retain the first occurrence of each (turn, item, offset).
export function historySegments(items: readonly HistorySegment[]): IndexedSegments {
  const seen = new Map<string, Set<number>>();
  const result: HistorySegment[] = [];
  function append(segment: HistorySegment) {
    let offsets = seen.get(segment.itemId);
    if (!offsets) seen.set(segment.itemId, offsets = new Set());
    if (offsets.has(segment.offset)) return;
    offsets.add(segment.offset);
    result.push(segment);
  }
  for (const item of items) {
    // Reject a replay before splitting. Its generated sub-offsets must
    // never extend or replace the first delivery of this source segment.
    if (seen.get(item.itemId)?.has(item.offset)) continue;
    const { content } = item;
    if (typeof content !== "string" || Buffer.byteLength(content) <= 32768) {
      append(item);
      continue;
    }
    let offset = item.offset;
    let start = 0;
    let size = 0;
    let end = 0;
    for (const char of content) {
      const bytes = Buffer.byteLength(char);
      if (size + bytes > 32768) {
        append({ ...item, content: content.slice(start, end), offset });
        start = end;
        offset += size;
        size = 0;
      }
      end += char.length;
      size += bytes;
    }
    append({ ...item, content: content.slice(start), offset });
  }
  return Object.freeze(result) as IndexedSegments;
}

interface Position {
  thread: ThreadKey;
  snapshotId: string;
  snapshot: ReplayCursor;
  index: number;
}

interface Gap extends Position {
  latestLimit: number;
  beforeTurnId?: string;
  desktop?: true;
  revision?: string;
  turnId: string;
  start: number;
  end: number;
  expires: number;
}

// Upper bound for the map, five integer keys, text length prefixes and u32.
// Reserve a separate 4 KiB for the window, cursors and RPC_OK wrapper.
function cost(item: HistorySegment, textBytes: number) {
  return 40 + (item.entry?.length ?? 0) + Buffer.byteLength(item.itemId) + Buffer.byteLength(item.role) + Buffer.byteLength(item.origin)
    + (typeof item.content === "string" ? textBytes : encodeCbor(encodeValue(resourceRef, item.content)).length);
}

// Scope one projection to one authenticated viewer and owner grant lifetime.
// Retain only interval metadata. Retrying a cursor reads the same interval.
export class HistoryProjection {
  private readonly gaps = new Map<string, Gap>();
  // A backing indexOf may walk the entire prefix. Remember only positions
  // actually advertised as anchors, never transcript items or owner views.
  private readonly anchors = new Map<string, Position>();

  constructor(private readonly capture: CaptureHistory, private readonly now = () => performance.now(),
    private readonly segmentLimit = 512) {
    if (!Number.isInteger(segmentLimit) || segmentLimit < 2 || segmentLimit > 512) throw new RangeError();
  }

  async read(request: HistoryRequest, signal: AbortSignal): Promise<Pwf3IpcResult<HistoryWindow>> {
    try {
      encodeValue(history, request);
    } catch {
      return failure(E.ERR_INVALID_REQUEST);
    }
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    const { thread, beforeTurnId, gapCursor, limit } = request;
    const gap = gapCursor && this.gaps.get(Buffer.from(gapCursor).toString("hex"));
    if (gapCursor && (!gap || gap.thread.threadId !== thread.threadId || gap.thread.backend !== thread.backend
      || gap.expires <= this.now())) return failure(E.ERR_CURSOR_EXPIRED);
    if (gap && gap.desktop !== request.desktop) return failure(E.ERR_CURSOR_EXPIRED);
    const latestLimit = gap ? gap.latestLimit : limit;
    const anchorId = gap ? gap.beforeTurnId : beforeTurnId;
    let view: HistorySnapshot | undefined;
    try {
      view = await this.capture(thread, signal, latestLimit, {
        beforeTurnId: anchorId, desktop: request.desktop, gap: !!gap,
      });
    } catch (error) {
      if (signal.aborted) return failure(E.ERR_CANCELLED);
      if (error instanceof Error && "code" in error
        && (error.code === E.ERR_ITEM_TOO_LARGE || error.code === E.ERR_OVERLOADED_BUSY)) return failure(error.code);
      throw error;
    }
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    if (!view) return failure(gap ? E.ERR_CURSOR_EXPIRED : E.ERR_RESOURCE_NOT_FOUND);
    const snapshot = { ...view.snapshot };
    const window: HistoryWindow = {
      turns: [], snapshot, ...(request.earlierRevision && view.earlierRevision && { earlierRevision: { ...view.earlierRevision } }),
    };
    const matches = (position: Position) => position.thread.threadId === thread.threadId
      && position.thread.backend === thread.backend && position.snapshotId === view.snapshotId
      && position.snapshot.epoch === snapshot.epoch && position.snapshot.seq === snapshot.seq
      && position.index < view.length;
    let index = view.length;
    if (gap) {
      if (gap.expires <= this.now()) return failure(E.ERR_CURSOR_EXPIRED);
      if (matches(gap)) index = gap.index + 1;
      else {
        // Expanding an unchanged suffix moves its absolute positions. Only
        // a matching owner cursor and exact turn revision may rebase a gap.
        if (!gap.revision || gap.snapshot.epoch !== snapshot.epoch || gap.snapshot.seq !== snapshot.seq) {
          return failure(E.ERR_CURSOR_EXPIRED);
        }
        const at = view.indexOf(gap.turnId);
        if (at < 0 || view.at(at).revision !== gap.revision) return failure(E.ERR_CURSOR_EXPIRED);
        index = at + 1;
      }
    } else if (beforeTurnId !== undefined) {
      const hint = this.anchors.get(beforeTurnId);
      index = hint && matches(hint) && view.at(hint.index).turnId === beforeTurnId
        ? hint.index : view.indexOf(beforeTurnId);
      if (index < 0) return failure(E.ERR_ANCHOR_NOT_FOUND);
    }

    let remaining = 252 * 1024;
    let textBytes = 0;
    let entryBytes = 0;
    while (index > 0 && window.turns.length < limit) {
      const { turnId, items, revision } = view.at(index - 1);
      if (gap && gap.turnId !== turnId) return failure(E.ERR_CURSOR_EXPIRED);
      if (window.turns.length && items.length > this.segmentLimit) break;
      remaining -= 24 + Buffer.byteLength(turnId);
      if (remaining < 0) break;
      const start = gap?.start ?? 0;
      const end = gap?.end ?? items.length;
      if (end > items.length) return failure(E.ERR_CURSOR_EXPIRED);
      let left = start;
      let right = end;
      let turnText = 0;
      let turnEntries = 0;
      // Alternate ends for the initial view. Fill the interior strictly from
      // the left so repeated fills splice into one gap in delivery order.
      while (left < right && left - start + end - right < this.segmentLimit) {
        const front = gap || left - start <= end - right;
        const item = items[front ? left : right - 1]!;
        const text = typeof item.content === "string" ? Buffer.byteLength(item.content) : 0;
        const bytes = cost(item, text);
        if (bytes > remaining) break;
        remaining -= bytes;
        turnText += text;
        turnEntries += item.entry?.length ?? 0;
        if (front) left++;
        else right--;
      }
      // Only split a turn if it cannot fit even on its own page.
      if (left < right && window.turns.length) break;
      textBytes += turnText;
      entryBytes += turnEntries;
      const turn: Turn = { turnId, items: items.slice(start, left).concat(items.slice(right, end)) };
      window.turns.push(turn);
      index--;
      if (left < right) {
        if (left === start || (!gap && right === end)) {
          countHistory("tooLarge.page");
          return failure(E.ERR_ITEM_TOO_LARGE);
        }
        // The registered interiorGap vector uses the splice position after the prefix.
        turn.gapAfterOffset = left;
        const token = randomBytes(24);
        if (this.gaps.size >= 256) this.gaps.delete(this.gaps.keys().next().value!);
        this.gaps.set(token.toString("hex"), {
          latestLimit, beforeTurnId: anchorId, desktop: request.desktop, thread: { ...thread }, turnId, index, revision, snapshotId: view.snapshotId, snapshot: { ...snapshot },
          start: left, end: right, expires: this.now() + 300_000,
        });
        window.gapCursor = token;
        break;
      }
      if (gap) break;
    }
    window.turns.reverse();
    if (!gap && (index > 0 || view.previousCursor || view.hasEarlier)) {
      const anchor = window.turns[0]!.turnId;
      window.earlierTurnId = anchor;
      this.anchors.delete(anchor);
      if (this.anchors.size >= 256) this.anchors.delete(this.anchors.keys().next().value!);
      this.anchors.set(anchor, { thread: { ...thread }, index, snapshotId: view.snapshotId, snapshot: { ...snapshot } });
    }
    // Selected payload, before framing or compression. Never count a turn
    // tentatively costed above and deferred to the next window.
    const kind = gap ? "gap" : beforeTurnId !== undefined ? "earlier" : "head";
    countHistory(`${kind}.pages`);
    countHistory(`${kind}.textBytes`, textBytes);
    countHistory(`${kind}.entryBytes`, entryBytes);
    return { ok: true, value: window };
  }

  // The registered history request has no turn selector. Use the same
  // read-only index for targeted owner lookups, never a synthetic page anchor.
  async readTurnAssistantReply(request: ReplyRequest,
    signal: AbortSignal): Promise<Pwf3IpcResult<HistorySegment[] | null>> {
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    const view = await this.capture(request.thread, signal);
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    if (!view) return failure(E.ERR_RESOURCE_NOT_FOUND);
    const index = view.indexOf(request.turnId);
    if (index < 0) return { ok: true, value: null };
    return { ok: true, value: assistantReply(view.at(index).items, request) };
  }
}

export function assistantReply(items: readonly HistorySegment[], request: ReplyRequest) {
  const replies = new Map<string, HistorySegment[]>();
  for (const item of items) {
    // Plans, reviews and reasoning also use the assistant role. Attributed
    // messages carry their causal origin instead of the literal "message".
    if (item.role !== "assistant" || item.origin === "plan" || item.origin === "reasoning" || item.origin === "review") continue;
    const parts = replies.get(item.itemId) ?? [];
    parts.push(item);
    replies.set(item.itemId, parts);
  }
  const exact = request.itemId && replies.get(request.itemId);
  const text = request.text.trim();
  const reply = exact || [...replies.values()].reverse().find(parts =>
    parts.map(p => typeof p.content === "string" ? p.content : "").join("").trim() === text);
  if (!reply) return null;

  // Match messaging's turn-local tool screenshots. Resource identity on
  // this boundary is the owner's transfer ID, never a viewer-provided URL.
  const seen = new Set(reply.flatMap(({ content }) => typeof content === "string" ? [] : [content.transferId]));
  for (const item of items) {
    const { content } = item;
    if (item.role !== "tool" || typeof content === "string" || content.purpose !== "transcriptMedia"
      || !content.mediaType.startsWith("image/") || seen.has(content.transferId)) continue;
    seen.add(content.transferId);
    reply.push(item);
  }
  return reply;
}
