import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import {
  historyDisplaySlot, historyWindowOriginBudget, sanitizeWindowMessageOrigin, validWindowReply,
  windowBounds, windowMessageOriginBytes, type WindowClaim, type WindowPiece, type WindowReply, type WindowRequest,
} from "@pwragent/shared/contracts/pwf3-history-window";
import type { ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { tailDigest } from "./history-tail";
import type { IndexedTailPage, IndexedTailRow } from "./history-tail-index";

type Message = Extract<IndexedTailRow, { type: "message" }>;

// The viewer may have only the unfinished prefix of a growing piece. Do
// not accept an identity, length, or digest of some other piece as proof.
function retained(row: Message, digest: string, claim?: WindowClaim): number {
  if (!claim || claim.bytes > row.bytes) return 0;
  if (claim.bytes === row.bytes) return claim.digest === digest ? row.bytes : 0;
  const bytes = Buffer.from(row.text);
  if ((bytes[claim.bytes] & 0xc0) === 0x80) return 0;
  return tailDigest(bytes.toString("utf8", 0, claim.bytes)) === claim.digest ? claim.bytes : 0;
}

function describe(
  row: IndexedTailRow,
  head: boolean,
  includeSummary: boolean,
  origin?: AppServerThreadMessageOrigin,
): WindowPiece {
  const { id, turnId, rootTurnId, status, createdAt } = row;
  const identity = { id, turnId, ...(rootTurnId && { rootTurnId }), ...(status && { status }),
    ...(createdAt !== undefined && { createdAt }) };
  if (row.type === "deferred") {
    return {
      type: row.type, ...identity, kind: row.kind, count: row.count,
      ...(includeSummary && row.summary && { summary: row.summary }),
    };
  }
  // Scope is authenticated outside this descriptor. No provider handle,
  // filesystem path, session or credential ever becomes a cache key.
  const key = tailDigest(JSON.stringify([turnId, rootTurnId, id, row.role, row.start]));
  return {
    type: row.type, ...identity, role: row.role, ...(row.phase && { phase: row.phase }),
    ...(row.attachments && { attachments: row.attachments }), ...(row.origin && { origin: row.origin }),
    ...(origin && { messageOrigin: origin }),
    key, digest: row.bodyDigest ?? tailDigest(row.text), bytes: row.bytes, trailingBytes: row.trailingBytes,
    ...(row.start && { partial: true as const }),
    ...(head && row.start && row.liveEnd && !row.trailingBytes && { liveEnd: row.liveEnd }),
  };
}

const REPLY_RECORD_MARGIN = 512;
const MESSAGE_CBOR_OVERHEAD = 240;
const DEFERRED_CBOR_OVERHEAD = 96;
const ORIGIN_CBOR_ENTRY_OVERHEAD = 16;

function estimateBaseRecordBytes(entries: readonly IndexedTailRow[], includeSummary: boolean): number {
  let total = REPLY_RECORD_MARGIN;
  for (const row of entries) {
    total += Buffer.byteLength(row.id) + Buffer.byteLength(row.turnId)
      + (row.rootTurnId ? Buffer.byteLength(row.rootTurnId) : 0);
    if (row.type === "message") {
      total += MESSAGE_CBOR_OVERHEAD + row.bytes;
    } else {
      total += DEFERRED_CBOR_OVERHEAD + (includeSummary && row.summary ? Buffer.byteLength(row.summary) : 0);
    }
  }
  return total;
}

export function projectHistoryWindow(request: WindowRequest, page: Pick<IndexedTailPage, "entries" | "before">,
  live?: { snapshot: ReplayCursor; working?: boolean }): WindowReply {
  const claims = new Map(request.coverage?.map(item => [item.key, item]));
  const saved = request.coverage?.some(item => item.display);
  const includeSummary = request.summaries === true;
  const includeOrigins = request.messageOrigins === true;
  const origins = new Map<number, AppServerThreadMessageOrigin>();
  if (includeOrigins) {
    // Clamp origin bytes by both the 16 KiB origin budget and the remaining
    // record headroom computed from coverage-independent entry sizes so
    // membership digests stay stable across cold and warm unchanged reopens.
    let remainingOriginBytes = historyWindowOriginBudget;
    let remainingRecordBytes = Math.max(
      0,
      windowBounds(request.screen).record - estimateBaseRecordBytes(page.entries, includeSummary),
    );
    for (let i = page.entries.length - 1; i >= 0; i--) {
      const row = page.entries[i]!;
      if (row.type !== "message" || !row.messageOrigin || row.origin !== row.messageOrigin.kind) continue;
      const sanitized = sanitizeWindowMessageOrigin(row.messageOrigin);
      if (!sanitized) continue;
      const size = windowMessageOriginBytes(sanitized);
      const recordCost = size + ORIGIN_CBOR_ENTRY_OVERHEAD;
      if (size <= remainingOriginBytes && recordCost <= remainingRecordBytes) {
        origins.set(i, sanitized);
        remainingOriginBytes -= size;
        remainingRecordBytes -= recordCost;
      }
    }
  }
  const entries = page.entries.map((row, i) =>
    describe(row, !request.before && !request.at, includeSummary, origins.get(i)));
  // The live cursor can advance without any visible change, and the
  // provider can edit rows without advancing the live cursor at all.
  const membership = tailDigest(JSON.stringify([!!page.before, live?.working, entries]));
  if (request.cursorOnly && live) return { kind: "replace", membership, entries: [], ...live };
  let kept = false, sent = false;
  for (const [i, item] of entries.entries()) {
    const row = page.entries[i]!;
    if (row.type !== "message" || item.type !== "message") continue;
    const claim = claims.get(item.key);
    let reuse = claim?.display ? 0 : retained(row, item.digest, claim);
    if (saved && !row.trailingBytes && reuse < row.bytes) {
      const slot = tailDigest(historyDisplaySlot(item.id, item.role));
      const hint = claims.get(slot);
      const length = hint?.display ? retained(row, item.digest, hint) : 0;
      if (length > reuse) {
        item.savedKey = slot;
        reuse = length;
      }
    }
    if (reuse) {
      item.kept = reuse;
      kept = true;
    }
    if (reuse < row.bytes) {
      item.body = reuse ? Buffer.from(row.text).toString("utf8", reuse) : row.text;
      sent = true;
    }
  }
  const kind = !sent && membership === request.known ? "unchanged" : kept ? "delta" : "replace";
  const reply = { kind, membership, entries, ...live, ...(page.before && { before: page.before }) } satisfies WindowReply;
  if (!validWindowReply(request, reply)) throw new RangeError("Invalid owner history window");
  return reply;
}
