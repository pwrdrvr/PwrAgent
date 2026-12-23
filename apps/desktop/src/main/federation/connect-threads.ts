import { createHash } from "node:crypto";
import { hostId, connectOrigin } from "@pwragent/federation/connect";
import { CborSizeError, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { record, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { findLocalNavigationThread, type NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import type { DurableTurnPayload, DurableTurnReceipt, GetDurableTurnRequest, SubmitDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import type { AppServerReadThreadRequest, AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, wireRetryable, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import type { ConnectFeed } from "./connect-feed";
import { boundedText } from "./connect-inventory";

export interface ConnectThreadOwner {
  index(signal: AbortSignal): Promise<Inventory>;
  read(request: AppServerReadThreadRequest & { preserveAutomaticArchive: true }): Promise<{ replay?: AppServerThreadReplay }>;
  replies?: {
    ownerId(): string;
    submit(scope: string, submission: SubmitDurableTurnRequest, digest: string): Promise<DurableTurnReceipt>;
    get(scope: string, lookup: GetDurableTurnRequest): Promise<DurableTurnReceipt | null>;
  };
}

/** The authenticated phone behind one call, however it reached this owner. */
export interface ConnectCaller {
  /** The owner identity this caller must name in every command. */
  owner: string;
  /** Durable receipt namespace. Bind every authority that attested the phone. */
  receipts: string;
  /** Recheck live authority. A grant can narrow during any awaited step. */
  allows(mask: bigint): boolean;
}

type Fields = ReturnType<typeof record>;

export function refusal(code: E) {
  return Object.assign(new Error("Connect request refused"), { code });
}

export function refusalCode(error: unknown): E {
  if (error instanceof Error && "code" in error) {
    if (error.code === "request_conflict") return E.ERR_CONFLICT;
    if (typeof error.code === "number" && Object.hasOwn(wireRetryable, error.code)) return error.code as E;
  }
  return error instanceof CborSizeError ? E.ERR_ITEM_TOO_LARGE : E.ERR_INVALID_REQUEST;
}

async function inventory(owner: ConnectThreadOwner, signal: AbortSignal) {
  const index = await owner.index(signal);
  signal.throwIfAborted();
  return index;
}

/** Read one bounded page of messages. Never marks seen or resumes a provider. */
export async function readConnectHistory(owner: ConnectThreadOwner, args: Fields, feed: ConnectFeed,
  caller: ConnectCaller, signal: AbortSignal, send: (page: Map<number, DetCbor>) => void) {
  const target = record(args.get(1));
  const id = string(target.get(1)), source = string(target.get(2));
  if (!caller.allows(3n) || args.has(4) || args.has(5)) throw refusal(E.ERR_SCOPE_DENIED);
  const key = JSON.stringify([source, id]);
  const before = args.has(3) ? feed.resolve(key, string(args.get(3))) : undefined;
  if (args.has(3) && !before) throw refusal(E.ERR_CURSOR_EXPIRED);
  const thread = findLocalNavigationThread(await inventory(owner, signal), source, id);
  if (!thread) throw refusal(E.ERR_SCOPE_DENIED);
  const { epoch, seq } = feed.select({ threadId: id, backend: source });
  const { replay } = await owner.read({
    backend: thread.source, threadId: thread.id, before, limit: Math.min(10, Number(args.get(2))), viewOnly: true,
    includeTurns: true, countsAsActivity: false, includeAccounting: false, preserveAutomaticArchive: true,
  });
  if (!replay) throw refusal(E.ERR_RESOURCE_NOT_FOUND);
  signal.throwIfAborted();
  const latest = await inventory(owner, signal);
  if (!caller.allows(3n) || !findLocalNavigationThread(latest, source, id) || signal.aborted) throw refusal(E.ERR_SCOPE_DENIED);
  const turns = replay.messages.map(message => {
    if (Buffer.byteLength(message.text) > 262144) throw new CborSizeError();
    const items = [];
    // Offsets on the wire count UTF-8 bytes. The phone joins a segment only
    // where the previous one ended, and drops the rest of a message otherwise.
    for (let at = 0, offset = 0; at < message.text.length || !at;) {
      const text = boundedText(message.text.slice(at), 10000);
      items.push(tuple(message.id, message.role, text, connectOrigin(message.origin?.kind) ?? "local", offset));
      if (!text) break;
      at += text.length;
      offset += Buffer.byteLength(text);
    }
    return tuple(message.id, items);
  });
  feed.sendPage(key, replay.messages[0]?.id,
    replay.pagination.hasPreviousPage ? replay.pagination.previousCursor : undefined,
    anchor => send(tuple(turns, anchor, undefined, tuple(epoch, seq))));
}

/** Submit or look up one text turn. The receipt is this owner's durable row. */
export async function replyConnect(owner: ConnectThreadOwner, method: "command.dispatch" | "command.receipt",
  args: Fields, caller: ConnectCaller, signal: AbortSignal) {
  const dispatch = method === "command.dispatch";
  const target = record(args.get(dispatch ? 6 : 4));
  const id = string(target.get(1)), source = string(target.get(2));
  const commands = owner.replies;
  if (!commands || !caller.allows(7n) || args.get(1) !== "turn.start" || target.size !== 2
    || args.get(2) !== caller.owner || args.has(dispatch ? 8 : 5)) throw refusal(E.ERR_SCOPE_DENIED);
  const requestId = string(args.get(3));
  if (!hostId.test(requestId)) throw refusal(E.ERR_INVALID_REQUEST);
  const thread = findLocalNavigationThread(await inventory(owner, signal), source, id);
  const permitted = caller.allows(7n);
  signal.throwIfAborted();
  if (!thread || !permitted) throw refusal(E.ERR_SCOPE_DENIED);
  // Keep the existing durable identity and canonical local payload hash
  // so an interrupted submission survives the wire protocol upgrade.
  let receipt: DurableTurnReceipt | null;
  if (dispatch) {
    const input = record(args.get(7));
    if (input.has(2) || input.get(3) !== "queue") throw refusal(E.ERR_SCOPE_DENIED);
    const createdAt = args.get(4);
    const text = string(input.get(1));
    const digest = createHash("sha256").update(encodeCbor(tuple("turn.start", caller.owner,
      undefined, undefined, undefined, target, input))).digest();
    const hash = args.get(5);
    if (!(hash instanceof Uint8Array) || !digest.equals(hash) || typeof createdAt !== "number"
      || !Number.isSafeInteger(createdAt) || !text.trim() || Buffer.byteLength(text) > 16384) {
      throw refusal(E.ERR_INVALID_REQUEST);
    }
    // Construct a local text-only turn. No caller-selected modes, tools,
    // attachments, owner override or arbitrary backend request fields.
    const request: DurableTurnPayload = {
      backend: thread.source, threadId: thread.id, input: [{ type: "text", text }],
    };
    const clientRequest = { version: 1 as const, id: requestId, createdAt };
    const canonical = canonicalDurableTurnRequest(commands.ownerId(), { clientRequest, request });
    const payloadHash = createHash("sha256").update(canonical).digest("hex");
    receipt = await commands.submit(caller.receipts, { request, clientRequest: { ...clientRequest, payloadHash } }, digest.toString("hex"));
  } else {
    receipt = await commands.get(caller.receipts, { id: requestId, backend: thread.source, threadId: thread.id });
  }
  const current = caller.allows(7n);
  signal.throwIfAborted();
  if (!current) throw refusal(E.ERR_SCOPE_DENIED);
  if (!receipt) throw refusal(E.ERR_RESOURCE_NOT_FOUND);
  if (receipt.id !== requestId || receipt.threadId !== id || receipt.backend !== source
    || receipt.ownerInstanceId !== commands.ownerId()) throw refusal(E.ERR_SCOPE_DENIED);
  const result = receipt.result?.turnId ? tuple(receipt.result.turnId) : undefined;
  const queued = receipt.result?.queueStatus === "queued";
  const hash = dispatch ? args.get(5) : Buffer.from(receipt.nativePayloadHash ?? receipt.payloadHash, "hex");
  const snapshot = tuple(requestId, caller.owner, hash, receipt.state, receipt.acceptedAt, receipt.updatedAt,
    receipt.expiresAt, queued ? receipt.queueEntryId : undefined, result, receipt.outcome, "turn.start", target);
  // Receipt lookup has no replay stream. Each immutable receipt version
  // has its own epoch, independent of navigation and connection changes.
  const epoch = createHash("sha256").update(encodeCbor(snapshot)).digest().readBigUInt64BE();
  snapshot.set(13, tuple(epoch, 0n));
  return snapshot;
}
