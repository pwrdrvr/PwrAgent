import { incomingRoute, outgoingRoute, type CollectionRoute } from "@pwragent/federation/pwf3-navigation/rpc";
import { body, uint } from "@pwragent/federation/pwf3-navigation/wire";
import { CborSizeError, failure } from "@pwragent/federation/pwf3/cbor";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import {
  authorizeNative, decodeNativeRequest, decodeNativeResponse, encodeNativeRequest, encodeNativeResponse,
  type NativeCall,
} from "@pwragent/federation/pwf3-transport/native-rpc";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, wireRetryable, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import {
  assistantReply, historySegments, type HistoryProjection, type HistoryRequest,
  type HistorySegment, type HistoryWindow, type ReplyRequest,
} from "../app-server/pwf3-history-projection";
import {
  matchesScope, type ConsumeHit, type SearchHit, type SearchRequest, type SearchResult, type searchProjection,
} from "../app-server/pwf3-search-projection";
import { reportDropped } from "../app-server/pwf3-reply-drift";
import { remainingBudget, validPath } from "./pwf3-stream-relay";
import { countHistory } from "./pwf3-telemetry";
import { windowBounds, type WindowRequest, type WindowReply } from "@pwragent/shared/contracts/pwf3-history-window";

import type { OwnerSearchRequest, OwnerSearchHit, OwnerSearchSummary } from "@pwragent/shared/contracts/pwf3-registry";

export type ConsumeThread = (hit: OwnerSearchHit) => Promise<void> | void;
type RankedResult = Pwf3IpcResult<OwnerSearchSummary>;
type HistoryResult = Pwf3IpcResult<HistoryWindow>;
export interface HistorySearchOwner {
  history: Pick<HistoryProjection, "read">;
  window?(request: WindowRequest, signal: AbortSignal): Promise<Pwf3IpcResult<WindowReply>>;
  search: ReturnType<typeof searchProjection>;
  threads?(request: OwnerSearchRequest, signal: AbortSignal, consume: ConsumeThread): Promise<RankedResult>;
}

// The application authenticates the original viewer via its live reverse
// route, checks target policy and supplies viewer-specific owner projections.
// Recheck that binding before each delivery, including the terminal reply.
export interface HistorySearchRelay {
  local: string;
  resolve(route: CollectionRoute, from: string): Pwf3IpcResult<{
    authorized(): boolean;
    // Why it stopped being authorized. A moved path is not a refusal.
    refusal?(): E;
    // Abort synchronously when this reverse path or its policy is retired.
    invalidated: AbortSignal;
  } & ({ owner: HistorySearchOwner } | { next: HistorySearchRpc })>;
}

export function supportsHistorySearch(method: string) {
  return method === "thread.history" || method === "thread.window" || method === "search.content" || method === "search.threads";
}

function errorCode(error: unknown) {
  if (error instanceof Error && "code" in error && typeof error.code === "number"
    && Object.hasOwn(wireRetryable, error.code)) return error.code as E;
  return error instanceof SchemaError || error instanceof RangeError ? E.ERR_INVALID_REQUEST : E.ERR_INTERNAL;
}

function reject(code: E): never {
  throw Object.assign(new Error("PWF3 read failed"), { code });
}

interface Pending {
  reply(frame: Pwf3Frame): Promise<void>;
  stop(code: E): void;
}

export class HistorySearchRpc {
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly session: Session, private readonly nextId = () => session.allocateRpcId()) {
    session.signal.addEventListener("abort", () => this.close(), { once: true });
  }

  close() {
    for (const rpc of this.pending.values()) rpc.stop(this.session.closeCode ?? E.ERR_PEER_DISCONNECTED);
  }

  window(request: WindowRequest, budget: number, signal: AbortSignal, route?: CollectionRoute): Promise<Pwf3IpcResult<WindowReply>> {
    const call = encodeNativeRequest(this.session, "thread.window", request);
    if (!call.ok) return Promise.resolve(call);
    return this.call(call.value, budget, signal, route, wire => decodeNativeResponse(call.value, wire));
  }

  read(request: HistoryRequest, budget: number, signal: AbortSignal, route?: CollectionRoute): Promise<HistoryResult> {
    const call = encodeNativeRequest(this.session, "thread.history", request);
    if (!call.ok) return Promise.resolve(call);
    return this.call(call.value, budget, signal, route, wire => {
      const result = decodeNativeResponse(call.value, wire);
      if (result.ok && result.value.turns.length > request.limit) return failure(E.ERR_INVALID_REQUEST);
      return result;
    });
  }

  // No arbitrary-turn selector exists on the wire. Discard each bounded
  // window before continuing and fill only the named turn's interior.
  async readTurnAssistantReply(request: ReplyRequest & { beforeTurnId?: string }, budget: number,
    signal: AbortSignal, route?: CollectionRoute): Promise<Pwf3IpcResult<HistorySegment[] | null>> {
    const started = performance.now();
    const { thread, turnId, beforeTurnId } = request;
    let page = await this.read(beforeTurnId === undefined ? { thread, limit: 20 }
      : { thread, limit: 1, beforeTurnId }, budget, signal, route);
    if (!page.ok) return page;
    const epoch = page.value.snapshot.epoch;
    let turn = page.value.turns.find(t => t.turnId === turnId);
    const anchors = new Set<string>();
    if (beforeTurnId !== undefined) anchors.add(beforeTurnId);
    while (!turn) {
      const anchor = page.value.earlierTurnId;
      // The owner returns null for an absent reply. A missing paging
      // anchor is a distinct error already propagated by read().
      if (!anchor) return { ok: true, value: null };
      if (anchor !== page.value.turns[0]?.turnId || anchors.has(anchor)) return failure(E.ERR_INVALID_REQUEST);
      anchors.add(anchor);
      page = await this.read({ thread, limit: 20, beforeTurnId: anchor }, remainingBudget(started, budget), signal, route);
      if (!page.ok) return page;
      if (page.value.snapshot.epoch !== epoch) return failure(E.ERR_CURSOR_EXPIRED);
      if (page.value.turns.some(t => anchors.has(t.turnId))) return failure(E.ERR_INVALID_REQUEST);
      turn = page.value.turns.find(t => t.turnId === turnId);
    }
    const filled = await fillHistoryTurn(page.value, turn, gapCursor =>
      this.read({ thread, limit: 1, gapCursor }, remainingBudget(started, budget), signal, route));
    return filled.ok ? { ok: true, value: assistantReply(historySegments(filled.value), request) } : filled;
  }

  callThreads(request: OwnerSearchRequest, budget: number, signal: AbortSignal, consume: ConsumeThread,
    route?: CollectionRoute): Promise<RankedResult> {
    const call = encodeNativeRequest(this.session, "search.threads", request);
    if (!call.ok) return Promise.resolve(call);
    let count = 0;
    return this.call(call.value, budget, signal, route, wire => {
      const result = decodeNativeResponse(call.value, wire);
      if (!result.ok) return result;
      const summary = result.value as OwnerSearchSummary;
      return summary.count === count ? { ok: true, value: summary } : failure(E.ERR_INVALID_REQUEST);
    }, async (seq, wire) => {
      const result = decodeNativeResponse(call.value, wire, true);
      if (!result.ok || seq !== count || count >= request.limit) reject(E.ERR_INVALID_REQUEST);
      await consume(result.value as OwnerSearchHit);
      count++;
    });
  }

  callStream(request: SearchRequest, budget: number, signal: AbortSignal, consume: ConsumeHit,
    route?: CollectionRoute): Promise<SearchResult> {
    const call = encodeNativeRequest(this.session, "search.content", request);
    if (!call.ok) return Promise.resolve(call);
    let count = 0;
    return this.call(call.value, budget, signal, route, wire => {
      const result = decodeNativeResponse(call.value, wire);
      if (!result.ok) return result;
      if ((result.value as { count: number }).count !== count) return failure(E.ERR_INVALID_REQUEST);
      return { ok: true, value: { count } };
    }, async (seq, wire) => {
      const result = decodeNativeResponse(call.value, wire, true);
      if (!result.ok || seq !== count || count >= request.limit) reject(E.ERR_INVALID_REQUEST);
      const hit = result.value as SearchHit;
      if (!matchesScope(request, hit)) reject(E.ERR_SCOPE_DENIED);
      await consume(hit);
      count++;
    });
  }

  private async call<T>(call: NativeCall, budget: number, signal: AbortSignal, route: CollectionRoute | undefined,
    terminal: (wire: DetCbor) => Pwf3IpcResult<T>, item?: (seq: number, wire: DetCbor) => Promise<void>): Promise<Pwf3IpcResult<T>> {
    if (this.session.signal.aborted) return failure(E.ERR_PEER_DISCONNECTED);
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    if (budget <= 0) return failure(E.ERR_DEADLINE_EXCEEDED);
    const onward = outgoingRoute(this.session, route);
    if (onward && (onward.effectiveScopeMask & 3n) !== 3n) return failure(E.ERR_SCOPE_DENIED);
    const id = this.nextId();
    const controller = new AbortController();
    return new Promise(resolve => {
      // Session serializes deliveries by stream. A synthetic error (deadline,
      // narrowing or disconnect) can interrupt the active delivery at any time.
      let interrupt: (() => void) | undefined;
      const finish = (result: Pwf3IpcResult<T>) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener("abort", cancel);
        interrupt?.();
        resolve(result);
      };
      const stop = (code: E) => {
        finish(failure(code));
        // Session owns RPC_CANCEL, including removal of unsent requests.
        controller.abort();
      };
      const cancel = () => stop(E.ERR_CANCELLED);
      this.pending.set(id, {
        stop,
        reply: async frame => {
          try {
            if (frame.frameType === 3) {
              const error = decodeWireError(frame.payload);
              return finish(error.ok ? { ok: false, error: error.value } : error);
            }
            const code = authorizeNative(this.session, "outgoing", call.method, call.params);
            if (code) return stop(code);
            const payload = body(frame.payload);
            if (frame.frameType === 2 && payload.size === 1) return finish(terminal(payload.get(1)!));
            if (!item || frame.frameType !== 5 || payload.size !== 2) return stop(E.ERR_INVALID_REQUEST);
            // Session releases receive credit when this delivery settles.
            // A consumer may never settle, even after its caller has left.
            const interrupted = new Promise<void>(resolve => { interrupt = resolve; });
            try {
              await Promise.race([item(uint(payload.get(1)), payload.get(2)!), interrupted]);
            } finally {
              interrupt = undefined;
            }
          } catch (error) {
            stop(errorCode(error));
          }
        },
      });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        this.session.request(id, call.method, budget, call.params, controller.signal, onward);
      } catch {
        stop(E.ERR_INVALID_REQUEST);
      }
    });
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal, direct?: HistorySearchOwner, relay?: HistorySearchRelay) {
    if (frame.lane !== 2) return false;
    if (frame.frameType !== 1) {
      const pending = this.pending.get(frame.streamId);
      if (!pending || frame.frameType === 4) return false;
      await pending.reply(frame);
      return true;
    }
    const started = performance.now();
    const envelope = body(frame.payload);
    const method = envelope.get(1);
    if (typeof method !== "string" || !supportsHistorySearch(method)) return false;
    const decoded = decodeNativeRequest(this.session, "incoming", method, envelope.get(3)!);
    let result: Pwf3IpcResult<DetCbor>;
    try {
      result = decoded.ok ? await this.serve(decoded.value, frame.streamId, signal, direct, relay,
        incomingRoute(this.session, envelope.get(5), 3n), started, uint(envelope.get(2))) : decoded;
    } catch (error) {
      result = failure(errorCode(error));
    }
    if (signal.aborted) return true;
    let payload: Buffer;
    try {
      payload = result.ok ? fields(result.value) : encodeWireError(result.error);
      if (result.ok && method === "thread.window" && decoded.ok
        && payload.length + 256 > windowBounds((decoded.value.request as WindowRequest).screen).record) {
        countHistory("tooLarge.response");
        result = failure(E.ERR_ITEM_TOO_LARGE);
        payload = encodeWireError(result.error);
      }
    } catch (error) {
      // Encoding runs before send. An aggregate that exceeded the response
      // budget has published no bytes and can still fail just this RPC.
      if (!result.ok || !(error instanceof CborSizeError)) throw error;
      if (method === "thread.history" || method === "thread.window") countHistory("tooLarge.response");
      result = failure(E.ERR_ITEM_TOO_LARGE);
      payload = encodeWireError(result.error);
    }
    this.session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: result.ok ? 2 : 3, payload });
    return true;
  }

  private async serve(call: NativeCall, streamId: number, signal: AbortSignal, direct: HistorySearchOwner | undefined,
    relay: HistorySearchRelay | undefined, route: CollectionRoute | undefined, started: number,
    budget: number): Promise<Pwf3IpcResult<DetCbor>> {
    let owner = direct;
    let next: HistorySearchRpc | undefined;
    let onward: CollectionRoute | undefined;
    let authorized = () => true;
    let refusal = (): E => E.ERR_SCOPE_DENIED;
    let invalidated: AbortSignal | undefined;
    if (route) {
      const from = this.session.peer;
      if (!relay || !from || !validPath(route.path, relay.local, from, route.target)) return failure(E.ERR_SCOPE_DENIED);
      const resolved = relay.resolve(route, from);
      if (!resolved.ok) return resolved;
      const binding = resolved.value;
      authorized = () => binding.authorized();
      refusal = () => binding.refusal?.() ?? E.ERR_SCOPE_DENIED;
      invalidated = binding.invalidated;
      if ("owner" in binding) {
        if (route.target !== relay.local) return failure(E.ERR_SCOPE_DENIED);
        owner = binding.owner;
      } else {
        next = binding.next;
        const hop = next.session.peer;
        if (route.target === relay.local || route.path.length >= 8 || !hop || route.path.includes(hop)
          || hop === relay.local) return failure(E.ERR_SCOPE_DENIED);
        onward = { ...route, path: [...route.path, relay.local] };
      }
    }
    const active = invalidated ? AbortSignal.any([signal, invalidated]) : signal;
    const check = () => {
      signal.throwIfAborted();
      if (invalidated?.aborted || !authorized()) reject(refusal());
      const denied = authorizeNative(this.session, "incoming", call.method, call.params);
      if (denied) reject(denied);
    };
    check();
    const remaining = remainingBudget(started, budget);
    if (!remaining) return failure(E.ERR_DEADLINE_EXCEEDED);
    if (!owner && !next) return failure(E.ERR_PROFILE_UNSUPPORTED);
    let result: HistoryResult | SearchResult | RankedResult | Pwf3IpcResult<WindowReply>;
    if (call.method === "thread.window") {
      const request = call.request as WindowRequest;
      result = next ? await next.window(request, remaining, active, onward)
        : await owner!.window?.(request, active) ?? failure(E.ERR_PROFILE_UNSUPPORTED);
    } else if (call.method === "thread.history") {
      const request = call.request as HistoryRequest;
      result = next ? await next.read(request, remaining, active, onward) : await owner!.history.read(request, active);
    } else {
      const request = call.request as SearchRequest | OwnerSearchRequest;
      let count = 0;
      const consume = async (hit: SearchHit | OwnerSearchHit) => {
        check();
        if (count >= request.limit || ("scope" in request && (!("thread" in hit) || !matchesScope(request, hit)))) reject(E.ERR_INVALID_REQUEST);
        const encoded = encodeNativeResponse(call, hit, true, reportDropped);
        if (!encoded.ok) reject(encoded.error.code);
        // Discard a credit-blocked hit before a WINDOW_UPDATE can release it.
        const retire = () => this.session.abortReply(streamId, refusal());
        invalidated?.addEventListener("abort", retire, { once: true });
        try {
          await this.session.sendStream({ lane: 2, streamId, flags: 0, frameType: 5, payload: fields(count++, encoded.value) });
        } finally {
          invalidated?.removeEventListener("abort", retire);
        }
      };
      if ("scope" in request) {
        result = next ? await next.callStream(request, remaining, active, consume, onward)
          : await owner!.search(request, active, consume);
      } else {
        result = next ? await next.callThreads(request, remaining, active, consume, onward)
          : await owner!.threads?.(request, active, consume) ?? failure(E.ERR_PROFILE_UNSUPPORTED);
      }
      if (result.ok && result.value.count !== count) return failure(E.ERR_INVALID_REQUEST);
    }
    check();
    return result.ok ? encodeNativeResponse(call, result.value, false, reportDropped) : result;
  }
}

// Both desktop replay and targeted replies splice an interior into the
// same immutable initial window. Never follow a gap into another turn.
export async function fillHistoryTurn(page: HistoryWindow, turn: HistoryWindow["turns"][number],
  read: (gapCursor: Uint8Array) => Promise<HistoryResult>): Promise<Pwf3IpcResult<HistorySegment[]>> {
  let cursor = page.gapCursor;
  if (!cursor && turn.gapAfterOffset === undefined) return { ok: true, value: turn.items };
  const split = turn.gapAfterOffset;
  if (!cursor || !split || split >= turn.items.length || page.turns.length !== 1) return failure(E.ERR_INVALID_REQUEST);
  const items = turn.items.slice(0, split);
  const seen = new Set<string>();
  let bytes = 0;
  while (cursor) {
    const key = Buffer.from(cursor).toString("hex");
    if (seen.has(key) || seen.size >= 256) return failure(E.ERR_INVALID_REQUEST);
    seen.add(key);
    const fill = await read(cursor);
    if (!fill.ok) return fill;
    const { turns, snapshot } = fill.value;
    if (snapshot.epoch !== page.snapshot.epoch || snapshot.seq !== page.snapshot.seq) return failure(E.ERR_CURSOR_EXPIRED);
    const inside = turns[0];
    if (turns.length !== 1 || !inside || inside.turnId !== turn.turnId || !inside.items.length) return failure(E.ERR_INVALID_REQUEST);
    for (const item of inside.items) {
      bytes += 128 + (item.entry?.length ?? 0) + (typeof item.content === "string" ? 2 * item.content.length : 256);
      if (bytes > 32 * 1024 * 1024) {
        countHistory("tooLarge.gap");
        return failure(E.ERR_ITEM_TOO_LARGE);
      }
    }
    items.push(...inside.items);
    cursor = fill.value.gapCursor;
  }
  items.push(...turn.items.slice(split));
  return { ok: true, value: items };
}
