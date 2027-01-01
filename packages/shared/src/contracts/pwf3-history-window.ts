import type { AppServerThreadMessageOrigin } from "./normalized-app-server";
import { messageOrigin } from "./pwf3-history-entry";
import {
  array, bool, enumeration as one, integer, literal, optional as opt, projectValue, refine, struct as row, tagged, text,
  u32, u53, u64, type Infer,
} from "./pwf3-schema";

const id = text(512, 1);
export const windowThread = row({ threadId: id, backend: id });
export const windowCursor = row({ epoch: u64, seq: u64 });
const digest = refine(text(43, 43), "base64url SHA-256", value => /^[a-zA-Z0-9_-]+$/.test(value));
const handle = text(64, 1);
const address = row({ turnId: id, id, rootTurnId: opt(id) });
export type WindowAddress = Infer<typeof address>;
export const historyPieceSize = 16384;
export const historyClaimLimit = 32;
export const historySummaryBytes = 160;
/**
 * Maximum aggregate UTF-8 JSON bytes of rich `messageOrigin` metadata across
 * one bounded `thread.window` reply so origin payloads stay inside the 128 KiB
 * wide record cap even alongside a full 96 KiB text window.
 */
export const historyWindowOriginBudget = 16 * 1024;

export type WindowMessageOriginFieldPolicy = "forward" | "local_only";

export const WINDOW_MESSAGE_ORIGIN_POLICY = {
  kind: "forward",
  causalMessagingSource: "forward",
  causalMessagingAmbiguous: "forward",
  fullAccessCleared: "local_only",
  dependencyId: "forward",
  stackNotice: "forward",
  systemReason: "forward",
  correspondenceRevision: "forward",
  operatorApproved: "forward",
  sourceThread: "forward",
  threadTodo: "forward",
  messaging: "forward",
  subAgent: "forward",
  reviewAutoFix: "forward",
  deliveredMessages: "forward",
  prAutomation: "forward",
} as const satisfies Record<keyof AppServerThreadMessageOrigin, WindowMessageOriginFieldPolicy>;

export type ForwardedWindowMessageOrigin = {
  [K in keyof typeof WINDOW_MESSAGE_ORIGIN_POLICY as (typeof WINDOW_MESSAGE_ORIGIN_POLICY)[K] extends "forward" ? K : never]:
    AppServerThreadMessageOrigin[K];
};

const FORWARDED_WINDOW_MESSAGE_ORIGIN_KEYS = (
  Object.keys(WINDOW_MESSAGE_ORIGIN_POLICY) as Array<keyof typeof WINDOW_MESSAGE_ORIGIN_POLICY>
).filter((key) => WINDOW_MESSAGE_ORIGIN_POLICY[key] === "forward");

const MAX_WINDOW_MESSAGE_ORIGIN_DEPTH = 16;

const WINDOW_MESSAGE_ORIGIN_KIND_VALUES = [
  "agent",
  "automation",
  "messaging",
  "pwragent",
  "sub-agent",
  "thinking",
] as const;

const WINDOW_MESSAGE_ORIGIN_KIND_SET = new Set<string>(WINDOW_MESSAGE_ORIGIN_KIND_VALUES);

/**
 * Validates that an origin kind belongs to the closed `WindowMessage.origin`
 * wire enum so corrupt or future persisted records never fail CBOR encoding.
 */
export function validWindowMessageOriginKind(
  kind: unknown,
): (typeof WINDOW_MESSAGE_ORIGIN_KIND_VALUES)[number] | undefined {
  return typeof kind === "string" && WINDOW_MESSAGE_ORIGIN_KIND_SET.has(kind)
    ? (kind as (typeof WINDOW_MESSAGE_ORIGIN_KIND_VALUES)[number])
    : undefined;
}

/**
 * Projects an `AppServerThreadMessageOrigin` through the exhaustive wire
 * policy, stripping local-only admission flags (recursively inside
 * `deliveredMessages`) while preserving every forwarded display field.
 */
export function pickWindowMessageOrigin(
  origin: AppServerThreadMessageOrigin,
  depth = 0,
): ForwardedWindowMessageOrigin {
  if (depth > MAX_WINDOW_MESSAGE_ORIGIN_DEPTH) {
    throw new RangeError("Message origin nesting depth exceeded");
  }
  if (!origin || typeof origin !== "object" || Array.isArray(origin)) {
    throw new TypeError("Message origin must be a plain object");
  }
  const picked: Record<string, unknown> = {};
  for (const key of FORWARDED_WINDOW_MESSAGE_ORIGIN_KEYS) {
    const value = origin[key];
    if (value === undefined) continue;
    if (key === "deliveredMessages" && Array.isArray(value)) {
      picked[key] = value.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new TypeError("Delivered message origin entry must be an object");
        }
        return {
          origin: pickWindowMessageOrigin(item.origin, depth + 1),
          receivedAt: item.receivedAt,
          inputItemCount: item.inputItemCount,
        };
      });
      continue;
    }
    picked[key] = value;
  }
  return picked as ForwardedWindowMessageOrigin;
}

/**
 * Projects an `AppServerThreadMessageOrigin` through both the compile-time
 * exhaustive wire policy and the closed CBOR `messageOrigin` schema. Strips
 * local-only fields and unknown nested properties, returning `undefined` when
 * a persisted origin is malformed or cannot be wire-encoded so bounded windows
 * degrade cleanly instead of failing the RPC.
 */
export function sanitizeWindowMessageOrigin(
  origin: unknown,
): ForwardedWindowMessageOrigin | undefined {
  try {
    const picked = pickWindowMessageOrigin(origin as AppServerThreadMessageOrigin);
    return projectValue(messageOrigin, picked).value as ForwardedWindowMessageOrigin;
  } catch {
    return undefined;
  }
}

export function windowMessageOriginBytes(origin: AppServerThreadMessageOrigin): number {
  return encoder.encode(JSON.stringify(origin)).byteLength;
}
// A saved view may have display IDs but no provider handles, current turn
// metadata or live cursor. Its hashes are byte hints only, never membership.
export const historyDisplaySlot = (id: string, role: string) => JSON.stringify(["display-v1", id, role]);
const claim = row({ key: digest, digest, bytes: integer(1, historyPieceSize), display: opt(literal(true)) });
const claims = refine(array(claim, historyClaimLimit, 1), "distinct pieces",
  list => new Set(list.map(item => item.key)).size === list.length);

// Older positions are short-lived owner handles. The membership proof is
// independent of both the applied live cut and the viewer's surviving bytes.
export const windowRequest = refine(row({
  thread: windowThread, screen: one("compact", "wide"), before: opt(handle),
  coverage: opt(claims), known: opt(digest), cursorOnly: opt(literal(true)), at: opt(address),
  summaries: opt(literal(true)),
  messageOrigins: opt(literal(true)),
}), "choose one history interval or a bare live cut", request => request.cursorOnly
  ? !request.before && !request.at && !request.coverage && !request.known && !request.summaries && !request.messageOrigins
  : !(request.before && request.at)
    && (!request.summaries || request.screen === "wide")
    && (!request.messageOrigins || request.screen === "wide"));

const identity = {
  id, turnId: id, rootTurnId: opt(id),
  status: opt(one("in_progress", "completed", "failed", "cancelled", "interrupted")), createdAt: opt(u53),
};
const messageFields = {
  type: literal("message"), ...identity, role: one("user", "assistant"),
  phase: opt(one("commentary", "partial", "final")), attachments: opt(one("deferred", "unknown")),
  key: digest, digest, bytes: integer(0, historyPieceSize), trailingBytes: u53,
  partial: opt(literal(true)), kept: opt(integer(1, historyPieceSize)), body: opt(text(historyPieceSize, 1)),
  origin: opt(one(...WINDOW_MESSAGE_ORIGIN_KIND_VALUES)),
  liveEnd: opt(u53), savedKey: opt(digest),
};
const message = row(messageFields);
const messageWithOrigin = row({
  ...messageFields,
  messageOrigin: opt(messageOrigin),
});
const deferred = row({
  type: literal("deferred"), ...identity, kind: one("activity", "review", "plan", "reasoning", "message"), count: u32,
});
const deferredWithSummary = row({
  type: literal("deferred"), ...identity, kind: one("activity", "review", "plan", "reasoning", "message"), count: u32,
  summary: opt(text(historySummaryBytes, 1)),
});
const piece = tagged("type", 1, [["message", message], ["deferred", deferred]] as const);
const summaryPiece = tagged("type", 1, [["message", message], ["deferred", deferredWithSummary]] as const);
const richPiece = tagged("type", 1, [["message", messageWithOrigin], ["deferred", deferred]] as const);
const richSummaryPiece = tagged("type", 1, [["message", messageWithOrigin], ["deferred", deferredWithSummary]] as const);
export const windowReply = row({
  kind: one("replace", "delta", "unchanged"), membership: digest, before: opt(handle), snapshot: opt(windowCursor),
  entries: array(piece, 16), working: opt(bool),
});
export const summaryWindowReply = row({
  kind: one("replace", "delta", "unchanged"), membership: digest, before: opt(handle), snapshot: opt(windowCursor),
  entries: array(summaryPiece, 16), working: opt(bool),
});
export const richWindowReply = row({
  kind: one("replace", "delta", "unchanged"), membership: digest, before: opt(handle), snapshot: opt(windowCursor),
  entries: array(richPiece, 16), working: opt(bool),
});
export const richSummaryWindowReply = row({
  kind: one("replace", "delta", "unchanged"), membership: digest, before: opt(handle), snapshot: opt(windowCursor),
  entries: array(richSummaryPiece, 16), working: opt(bool),
});
export type WindowRequest = Infer<typeof windowRequest>;
export type WindowReply = Infer<typeof richSummaryWindowReply>;
export type WindowPiece = Infer<typeof richSummaryPiece>;
export type WindowMessage = Infer<typeof messageWithOrigin>;
export type WindowClaim = Infer<typeof claim>;

// These caps include room for the largest legal UTF-8 identifiers, digests,
// envelope, handles and cut. The transport still checks actual encoded size.
const compact = { items: 8, bytes: 32 * 1024, record: 48 * 1024 };
const wide = { items: 16, bytes: 96 * 1024, record: 128 * 1024 };
export const windowBounds = (screen: WindowRequest["screen"]) => screen === "compact" ? compact : wide;

const encoder = new TextEncoder();
export function validWindowReply(request: WindowRequest, reply: WindowReply): boolean {
  const bounds = windowBounds(request.screen);
  if (request.cursorOnly && (reply.entries.length || reply.before || reply.kind !== "replace")) return false;
  if (request.at) {
    const [item] = reply.entries;
    if (reply.entries.length !== 1 || !item || item.id !== request.at.id || item.turnId !== request.at.turnId
      || item.rootTurnId !== request.at.rootTurnId) return false;
  }
  const head = !request.before && !request.at;
  if (head !== (reply.snapshot !== undefined)
    || (!head && reply.working !== undefined)
    || reply.entries.length > bounds.items || (reply.before && !reply.entries.length)) return false;
  const offered = new Map(request.coverage?.map(c => [c.key, c]));
  const seen = new Set<string>();
  const keys = new Set<string>();
  let bytes = 0, kept = 0, sent = 0, originBytes = 0;
  for (const item of reply.entries) {
    const identity = JSON.stringify([item.turnId, item.id]);
    if (seen.has(identity)) return false;
    seen.add(identity);
    if (item.type !== "message") {
      if (item.summary !== undefined && !request.summaries) return false;
      continue;
    }
    if (item.messageOrigin !== undefined) {
      if (!request.messageOrigins || item.origin !== item.messageOrigin.kind) return false;
      originBytes += windowMessageOriginBytes(item.messageOrigin);
      if (originBytes > historyWindowOriginBudget) return false;
    }
    if (keys.has(item.key) || (item.partial && (!reply.before || seen.size > 1))
      || (item.trailingBytes && (!request.before || item !== reply.entries.at(-1)))) return false;
    if (item.liveEnd !== undefined && (!head || !item.partial || item.liveEnd <= item.bytes)) return false;
    keys.add(item.key);
    const reuse = item.kept ?? 0;
    const claim = offered.get(item.savedKey ?? item.key);
    if (item.savedKey && (!reuse || item.trailingBytes || !claim?.display)) return false;
    if (reuse && (claim?.bytes !== reuse || !!item.savedKey !== !!claim.display
      || (reuse === item.bytes && claim.digest !== item.digest))) return false;
    const body = item.body ? encoder.encode(item.body).byteLength : 0;
    if (body + reuse !== item.bytes) return false;
    bytes += item.bytes;
    kept += reuse;
    sent += body;
  }
  if (bytes > bounds.bytes) return false;
  if (reply.kind === "unchanged") return !sent && request.known === reply.membership;
  return reply.kind === (kept ? "delta" : "replace");
}
