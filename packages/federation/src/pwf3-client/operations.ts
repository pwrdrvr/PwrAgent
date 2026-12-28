import type { Dispatch, DomainRead, Lookup, queries, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";

export type QueryResult<K extends keyof typeof queries> = Infer<(typeof queries)[K]["result"]>;

/** Bound to one owner. The transport owns hashing, the single dispatch and receipt recovery. */
export interface ViewerOperations {
  readonly peer: string;
  read<Q extends DomainRead>(query: Q, signal?: AbortSignal): Promise<QueryResult<Q["tag"]>>;
  command(request: Dispatch, signal?: AbortSignal): Promise<Receipt>;
}

export interface ReceiptClient extends ViewerOperations {
  receipt(key: Lookup, signal?: AbortSignal): Promise<Receipt>;
}

export function admission({ peer }: ViewerOperations) {
  return { owner: peer, requestId: crypto.randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
}
