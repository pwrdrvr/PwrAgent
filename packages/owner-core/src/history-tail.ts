import { createHash } from "node:crypto";
import {
  historyPieceSize, historySummaryBytes, sanitizeWindowMessageOrigin,
  validWindowMessageOriginKind, type WindowAddress,
} from "@pwragent/shared/contracts/pwf3-history-window";
import type {
  AppServerBackendKind, AppServerThreadEntry, AppServerThreadMessageOrigin,
  AppServerThreadMessageOriginKind, AppServerThreadTurnStatus, AppServerTranscriptPhase,
} from "@pwragent/shared/contracts/normalized-app-server";

// These positions belong to the provider. They never cross an owner boundary.
// In particular an opaque App Server cursor can include local storage details.
export interface TailPosition {
  readonly page?: string;
  readonly turnId?: string;
  readonly items?: string;
  readonly beforeItem?: string;
  readonly index?: number;
  readonly boundary?: string;
  readonly partial?: {
    readonly id: string;
    readonly turnId: string;
    readonly rootTurnId?: string;
    readonly length: number;
    readonly end: number;
    readonly nextEnd: number;
    readonly seam: string;
    readonly trailingBytes: number;
    /** What a reader's first screen holds so far, while that is under one piece. */
    readonly screen?: { readonly bytes: number; readonly items: number };
  };
}

export interface TailRequest {
  readonly backend: AppServerBackendKind;
  readonly threadId: string;
  readonly before?: TailPosition;
  readonly at?: WindowAddress;
  readonly items: number;
  readonly bytes: number;
  readonly signal: AbortSignal;
}

interface Identity {
  readonly id: string;
  readonly turnId: string;
  readonly rootTurnId?: string;
  readonly status?: AppServerThreadTurnStatus;
  readonly createdAt?: number;
}

export type TailCandidate = Identity & ({
  readonly type: "message";
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly phase?: AppServerTranscriptPhase;
  readonly attachments?: "deferred" | "unknown";
  readonly origin?: AppServerThreadMessageOriginKind | "thinking";
  /** Rich PwrAgent message origin metadata for v26+ bounded desktop viewports. */
  readonly messageOrigin?: AppServerThreadMessageOrigin;
  /** Absolute UTF-8 offset for an attached writer whose visible tail is a suffix. */
  readonly liveEnd?: number;
} | {
  readonly type: "deferred";
  readonly kind: "activity" | "review" | "plan" | "reasoning" | "message";
  readonly count: number;
  /** Short single-line summary (<= 160 UTF-8 bytes) for remote desktop views. */
  readonly summary?: string;
});

// start and length locate a slice within a JS string. Body budgets and
// transport fragment offsets are in UTF-8 bytes, never string indices.
export type TailRow = TailCandidate & {
  readonly start: number;
  readonly length: number;
  readonly bytes: number;
  readonly trailingBytes: number;
};
export type TailResult =
  | { readonly kind: "unavailable"; readonly reason: "offline" | "unsupported" | "changed" | "busy" | "denied" }
  | {
    readonly kind: "page";
    readonly source: "items" | "replay" | "indexed";
    readonly entries: readonly TailRow[];
    /** Private bounded re-seek hints parallel to entries, never projected. */
    readonly positions?: readonly (TailPosition | undefined)[];
    readonly before?: TailPosition;
    /** True when `entries[0]` is the first entry of the thread (even when `before.partial` points to its earlier slice). */
    readonly startsAtThreadBeginning?: boolean;
    /** True when `entries[0]` may have earlier items in the same turn before this page (mid-turn split or point read). */
    readonly firstTurnIncomplete?: boolean;
    readonly visited: number;
    readonly textBytes: number;
  };

export const tailPieceBytes = historyPieceSize;
export const tailMaxItems = 32;
export const tailMaxBytes = 96 * 1024;

/**
 * Normalizes a deferred item label to a single well-formed UTF-8 line bounded
 * by `historySummaryBytes` (160 bytes) so remote desktop windows can display
 * real command/file summaries without sending heavy tool output or diffs.
 */
export function compactWindowSummary(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  // Normalize unpaired UTF-16 surrogates via UTF-8 round-trip so PWF3's
  // strict Unicode text schema always accepts the bounded summary.
  const wellFormed = /[\uD800-\uDFFF]/u.test(raw) ? Buffer.from(raw).toString("utf8") : raw;
  const singleLine = wellFormed.replace(/\s+/gu, " ").trim();
  if (!singleLine) return undefined;
  if (singleLine.length <= historySummaryBytes && Buffer.byteLength(singleLine) <= historySummaryBytes) {
    return singleLine;
  }
  const ellipsis = "…";
  const maxBodyBytes = historySummaryBytes - Buffer.byteLength(ellipsis);
  let bytes = 0;
  let out = "";
  for (const ch of singleLine) {
    const chBytes = Buffer.byteLength(ch);
    if (bytes + chBytes > maxBodyBytes) break;
    out += ch;
    bytes += chBytes;
  }
  const trimmed = out.trimEnd();
  return trimmed ? trimmed + ellipsis : undefined;
}

function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (typeof text !== "string") return undefined;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function checkTailBounds({ items, bytes, signal, threadId, backend }: TailRequest) {
  signal.throwIfAborted();
  if (!threadId || threadId.length > 512 || !backend || backend.length > 512) throw new RangeError("Invalid history target");
  if (!Number.isInteger(items) || items < 1 || items > tailMaxItems
    || !Number.isInteger(bytes) || bytes < 4 || bytes > tailMaxBytes) throw new RangeError("Invalid history tail budget");
}

export function tailCandidate(row: AppServerThreadEntry): TailCandidate {
  const id = {
    id: row.id, turnId: row.turn?.id ?? row.id,
    ...(row.turn?.rootTurnId && { rootTurnId: row.turn.rootTurnId }),
    ...(row.turn?.status && { status: row.turn.status }),
    ...(row.createdAt !== undefined && { createdAt: row.createdAt }),
  };
  if (row.type !== "message") {
    const summary = row.type === "activity"
      ? compactWindowSummary(row.summary)
      : row.type === "review"
        ? compactWindowSummary(row.displayText ?? row.review)
        : row.type === "plan"
          ? compactWindowSummary(firstNonEmptyLine(row.explanation ?? row.markdown))
          : compactWindowSummary(row.summary?.find((line) => line.trim().length > 0));
    return {
      ...id,
      type: "deferred",
      kind: row.type,
      count: row.type === "activity" ? row.details.length : 1,
      ...(summary && { summary }),
    };
  }
  const attachments = row.parts && row.parts.length > tailMaxItems ? "unknown"
    : row.parts?.some(part => part.type !== "text") ? "deferred" : undefined;
  const sanitizedOrigin = row.origin ? sanitizeWindowMessageOrigin(row.origin) : undefined;
  const originKind = sanitizedOrigin?.kind ?? validWindowMessageOriginKind(
    row.origin && typeof row.origin === "object" ? (row.origin as { kind?: unknown }).kind : undefined,
  );
  return { ...id, type: "message", role: row.role, text: row.text, ...(row.phase && { phase: row.phase }),
    ...(attachments && { attachments }), ...(originKind && { origin: originKind }),
    ...(sanitizedOrigin && { messageOrigin: sanitizedOrigin }) };
}

// Never encode or retain the parent of a small substring. Starting one
// code unit inside a surrogate pair must not insert a replacement character.
function suffix(text: string, end: number, bytes: number) {
  // Align from the start of a fixed-size block. Subdivide the block
  // forward at UTF-8 boundaries. An append then extends one fragment or
  // starts the next, without scanning the whole prefix or sliding a window.
  const aligned = bytes === tailPieceBytes && end > 0;
  let first = aligned ? Math.floor((end - 1) / bytes) * bytes : Math.max(0, end - bytes);
  if (first && (text.charCodeAt(first) & 0xfc00) === 0xdc00) first += aligned ? -1 : 1;
  const encoded = Buffer.from(text.slice(first, end));
  let offset = 0;
  if (aligned) {
    while (encoded.length - offset > bytes) {
      offset += bytes;
      while ((encoded[offset] & 0xc0) === 0x80) offset--;
    }
  } else {
    offset = Math.max(0, encoded.length - bytes);
    while ((encoded[offset] & 0xc0) === 0x80) offset++;
  }
  const body = encoded.toString("utf8", offset);
  return { body, start: end - body.length, size: encoded.length - offset };
}

export function tailDigest(text: string) {
  return createHash("sha256").update(text).digest("base64url");
}

type TailSourcePage = {
  source: "items" | "replay" | "indexed";
  // Newest first. A lazy lookup keeps unselected details and media cold.
  length: number;
  at(index: number): TailCandidate | undefined;
  before(index: number, last?: TailRow): TailPosition | undefined;
  /** Optional turn ID of the entry immediately preceding index `index - 1`, when available in O(1). */
  earlierTurnId?(index: number): string | undefined;
};

export function selectTail(request: TailRequest, page: TailSourcePage): TailResult {
  checkTailBounds(request);
  const entries: TailRow[] = [];
  const positions: (TailPosition | undefined)[] = [];
  const seen = new Set<string>();
  let textBytes = 0;
  let visited = 0;
  let next: TailPosition | undefined;
  const partial = request.before?.partial;
  if (partial && !page.length) return { kind: "unavailable", reason: "changed" };
  // A newest message can end one byte past a piece. A reader then asks for
  // the pieces before it until its first screen holds a piece of text. Those
  // requests share one budget. Never shrink a page below an aligned piece.
  const screen = partial?.screen && request.bytes - partial.screen.bytes >= tailPieceBytes ? partial.screen : undefined;
  const budget = request.bytes - (screen?.bytes ?? 0);
  const items = Math.max(1, request.items - (screen?.items ?? 0));
  for (let i = 0; i < Math.min(page.length, items); i++) {
    request.signal.throwIfAborted();
    const row = page.at(i);
    if (!row) return { kind: "unavailable", reason: "changed" };
    visited++;
    if (typeof row.id !== "string" || !row.id || row.id.length > 512
      || typeof row.turnId !== "string" || !row.turnId || row.turnId.length > 512
      || (row.rootTurnId !== undefined && (typeof row.rootTurnId !== "string" || row.rootTurnId.length > 512))) {
      return { kind: "unavailable", reason: "unsupported" };
    }
    const key = JSON.stringify([row.turnId, row.id]);
    if (seen.has(key)) return { kind: "unavailable", reason: "changed" };
    seen.add(key);
    const text = row.type === "message" ? row.text : "";
    let end = text.length;
    let trailingBytes = 0;
    if (!i && partial) {
      end = partial.end;
      trailingBytes = partial.trailingBytes;
      // The source can replace a turn while continuing to use its item IDs.
      // Check the adjacent piece too. This supplements the owner's revision
      // fence, it cannot certify an unvisited prefix.
      if (partial.id !== row.id || partial.turnId !== row.turnId || partial.rootTurnId !== row.rootTurnId
        || partial.length !== text.length || !Number.isSafeInteger(end) || end < 1 || end >= partial.nextEnd
        || partial.nextEnd > text.length || partial.nextEnd - end > tailPieceBytes
        || (text.charCodeAt(end) & 0xfc00) === 0xdc00 || tailDigest(text.slice(end, partial.nextEnd)) !== partial.seam) {
        return { kind: "unavailable", reason: "changed" };
      }
    }
    const remaining = budget - textBytes;
    // Do not split another row just to use the remainder of a page.
    if (i && (end > remaining || end > tailPieceBytes)) break;
    const piece = suffix(text, end, Math.min(remaining, tailPieceBytes));
    if (i && piece.start) break;
    // Encoding replaces unpaired surrogates. Never certify replacement
    // bytes as the provider's text or use them in a continuation.
    if (piece.body !== text.slice(piece.start, end)) return { kind: "unavailable", reason: "unsupported" };
    textBytes += piece.size;
    // A position has no authority. Recheck the exact item, turn and root
    // after every seek. Do not let an interior slice replace the tail hint.
    positions.push(trailingBytes ? undefined : page.before(i));
    entries.push(Object.freeze({ ...row, ...(row.type === "message" && { text: piece.body }),
      start: piece.start, length: text.length, bytes: piece.size, trailingBytes }));
    if (piece.start) {
      // Only the newest page or its own continuation extends a first screen.
      const shown = !request.before && !request.at ? textBytes : screen ? screen.bytes + textBytes : tailPieceBytes;
      next = { ...page.before(i), partial: Object.freeze({
        id: row.id, turnId: row.turnId, rootTurnId: row.rootTurnId, length: text.length,
        end: piece.start, nextEnd: end, seam: tailDigest(piece.body), trailingBytes: trailingBytes + piece.size,
        ...(shown < tailPieceBytes && { screen: Object.freeze({ bytes: shown, items: (screen?.items ?? 0) + entries.length }) }),
      }) };
      break;
    }
    if (textBytes === budget) break;
  }
  const oldest = entries.at(-1);
  const beforeOldest = entries.length ? page.before(entries.length, oldest) : page.before(0);
  next ??= beforeOldest;
  const startsAtThreadBeginning = !request.at && entries.length > 0 && beforeOldest === undefined;
  const firstTurnIncomplete = Boolean(request.at) || (
    beforeOldest !== undefined
    && oldest !== undefined
    && (
      beforeOldest.turnId !== undefined
        ? beforeOldest.turnId === oldest.turnId
        : page.source === "items"
          ? false
          : page.earlierTurnId !== undefined
            ? (() => {
              const prevTurn = page.earlierTurnId(entries.length);
              return prevTurn === undefined || prevTurn === oldest.turnId;
            })()
            : true
    )
  );
  return Object.freeze({
    kind: "page", source: page.source, entries: Object.freeze(entries.reverse()), visited, textBytes,
    positions: Object.freeze(positions.reverse()),
    startsAtThreadBeginning,
    firstTurnIncomplete,
    ...(next && { before: Object.freeze(next) }),
  });
}

// A host can add a live writer's rows to the newest page after selection.
// They are part of the same first screen, so its continuation pays for them.
export function chargeScreen(before: TailPosition | undefined, entries: readonly TailRow[]): TailPosition | undefined {
  const partial = before?.partial;
  if (!partial?.screen) return before;
  const { screen: _screen, ...rest } = partial;
  const bytes = entries.reduce((sum, row) => sum + row.bytes, 0);
  return Object.freeze({ ...before, partial: Object.freeze({ ...rest,
    ...(bytes < tailPieceBytes && { screen: Object.freeze({ bytes, items: entries.length }) }) }) });
}

function boundary(id: string, turnId?: string, rootTurnId?: string | null) {
  return tailDigest(JSON.stringify([id, turnId ?? id, rootTurnId]));
}

// For stores that already own an ordered replay. No clone, reverse, grouping
// or scanning of the unselected prefix. Only the selected rows leave here.
export function replayTail(request: TailRequest, rows: readonly AppServerThreadEntry[], older?: string): TailResult {
  const end = request.before?.index ?? rows.length;
  if (!Number.isSafeInteger(end) || end < 0 || end > rows.length) return { kind: "unavailable", reason: "changed" };
  if (request.before?.boundary) {
    const adjacent = rows[end];
    if (!adjacent || boundary(adjacent.id, adjacent.turn?.id, adjacent.turn?.rootTurnId) !== request.before.boundary) {
      return { kind: "unavailable", reason: "changed" };
    }
  }
  return selectTail(request, {
    source: "replay", length: end,
    at: i => tailCandidate(rows[end - i - 1]!),
    before(i, last) {
      if (end <= i) return older ? { page: older } : undefined;
      return { index: end - i, page: request.before?.page,
        ...(last && { boundary: boundary(last.id, last.turnId, last.rootTurnId) }) };
    },
  });
}

export interface TailProvider {
  readHistoryTail(request: TailRequest): Promise<TailResult>;
}

type Flight = { readers: number; joined: number; stop: AbortController; work: Promise<TailResult> };

// The host rechecks its own grant, route and revision every time current()
// runs. Only the immutable, provider-level slice can be shared. A journal
// sequence alone does not certify a cache hit after the flight completes.
export class OwnerHistoryTail {
  private readonly flights = new Map<string, Flight>();
  private running = 0;

  constructor(private readonly provider: Partial<TailProvider>) {}

  async read(request: TailRequest, current: () => string | undefined): Promise<TailResult> {
    checkTailBounds(request);
    const cut = current();
    if (cut === undefined) return { kind: "unavailable", reason: "denied" };
    if (!this.provider.readHistoryTail) return { kind: "unavailable", reason: "unsupported" };
    const { backend, threadId, before, at, items, bytes, signal } = request;
    const key = JSON.stringify([backend, threadId, cut, before, at, items, bytes]);
    let flight = this.flights.get(key);
    if (!flight) {
      // A cancelled provider call may still occupy the underlying transport.
      // Keep it charged until the physical operation actually returns.
      if (this.running >= 16) return { kind: "unavailable", reason: "busy" };
      const stop = new AbortController();
      const work = this.provider.readHistoryTail({ backend, threadId, before, ...(at && { at }), items, bytes, signal: stop.signal });
      this.running++;
      const release = () => {
        this.running--;
        if (this.flights.get(key)?.stop === stop) this.flights.delete(key);
      };
      flight = { readers: 0, joined: 0, stop, work: work.finally(release) };
      this.flights.set(key, flight);
    }
    // Cancelled promise handlers live until the producer settles. Bound
    // total admissions, even if one reader repeatedly leaves and rejoins.
    if (flight.joined >= 32) return { kind: "unavailable", reason: "busy" };
    flight.joined++;
    flight.readers++;
    const { work } = flight;
    let cancel: () => void;
    const waiting = new Promise<TailResult>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      work.then(resolve, reject);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      const page = await waiting;
      signal.throwIfAborted();
      const now = current();
      if (now === undefined) return { kind: "unavailable", reason: "denied" };
      return now === cut ? page : { kind: "unavailable", reason: "changed" };
    } finally {
      signal.removeEventListener("abort", cancel!);
      if (--flight.readers === 0 && this.flights.get(key) === flight) {
        this.flights.delete(key);
        flight.stop.abort();
      }
    }
  }
}
