import { failure } from "@pwragent/federation/pwf3/cbor";
import { WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { getPwf3Operation, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";

export interface SearchRequest {
  scope: { kind: "thread"; thread: ThreadKey } | { kind: "project"; projectKey: string; backend?: string };
  query: string;
  limit: number;
}
export interface SearchHit {
  thread: ThreadKey;
  turnId: string;
  itemId: string;
  excerpt: string;
}
export type SearchResult = Pwf3IpcResult<{ count: number }>;
export type ConsumeHit = (hit: SearchHit) => Promise<void> | void;
// The authorized index must honor the signal in pending reads and enforce
// project membership. Each yield is one registered RPC_STREAM_ITEM.
export type SearchIndex = (request: SearchRequest, signal: AbortSignal) => AsyncIterable<SearchHit>;

const operation = getPwf3Operation("search.content")!.variants[0]!;

export function matchesScope({ scope }: SearchRequest, { thread }: SearchHit) {
  return scope.kind === "project"
    ? !scope.backend || scope.backend === thread.backend
    : (thread.backend === scope.thread.backend && thread.threadId === scope.thread.threadId);
}

export function searchProjection(index: SearchIndex) {
  return async (request: SearchRequest, signal: AbortSignal, consume: ConsumeHit): Promise<SearchResult> => {
    try {
      encodeValue(operation.requestSchema, request);
    } catch {
      return failure(E.ERR_INVALID_REQUEST);
    }
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    let count = 0;
    try {
      // Await downstream acceptance before pulling again. Every early exit
      // runs AsyncIteratorClose, including limit, revocation and cancellation.
      for await (const hit of index(request, signal)) {
        if (signal.aborted) return failure(E.ERR_CANCELLED);
        if (!matchesScope(request, hit)) return failure(E.ERR_SCOPE_DENIED);
        encodeValue(operation.streamItemSchema!, hit);
        await consume(hit);
        if (signal.aborted) return failure(E.ERR_CANCELLED);
        if (++count === request.limit) break;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    return signal.aborted ? failure(E.ERR_CANCELLED) : { ok: true, value: { count } };
  };
}
