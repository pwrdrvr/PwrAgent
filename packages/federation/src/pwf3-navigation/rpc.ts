import {
  Pwf3CoreFeature, WireErrorCode as E, wireRetryable, type CollectionRead, type CollectionResponse, type Pwf3IpcResult,
} from "@pwragent/shared/contracts/pwf3";
import { decodeCollectionResponse } from "../pwf3/budget-encoder";
import { failure } from "../pwf3/cbor";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "../pwf3/codec";
import { fields, type Session } from "../pwf3-transport/session";
import { denied } from "./policy";
import { body, readRequest, requestMap, responseMap, uint } from "./wire";

function negotiated(session: Session, request: CollectionRead): CollectionRead {
  if (!request.known_baseline || (session.features & Pwf3CoreFeature.CORE_COLLECTION_DELTA)) return request;
  return { ...request, known_baseline: undefined };
}

type Result = Pwf3IpcResult<CollectionResponse>;
export type Read = (request: CollectionRead, signal: AbortSignal, page: (bytes: Uint8Array) => void) => Result | Promise<Result>;

// One client per session. The composition root shares the ID allocator with other RPC clients.
export class CollectionRpc {
  private readonly pending = new Map<number, (result: Result) => void>();
  private closed?: E;

  constructor(private readonly nextId: () => number) {}

  close(code: E = E.ERR_PEER_DISCONNECTED) {
    if (this.closed !== undefined) return;
    this.closed = code;
    for (const finish of this.pending.values()) finish(failure(code));
  }

  read(session: Session, request: CollectionRead, budget: number, signal: AbortSignal): Promise<Result> {
    if (this.closed !== undefined) return Promise.resolve(failure(this.closed));
    if (signal.aborted) return Promise.resolve(failure(E.ERR_CANCELLED));
    if (budget <= 0) return Promise.resolve(failure(E.ERR_DEADLINE_EXCEEDED));
    const id = this.nextId();
    return new Promise(resolve => {
      const cancel = () => finish(failure(E.ERR_CANCELLED));
      const finish = (result: Result) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", cancel);
        resolve(result);
      };
      this.pending.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        session.request(id, "collection.read", budget, requestMap(negotiated(session, request)), signal);
      } catch {
        finish(failure(E.ERR_INVALID_REQUEST));
      }
    });
  }

  async handle(session: Session, frame: Pwf3Frame, signal: AbortSignal, read: Read) {
    const { streamId, frameType, payload } = frame;
    if (frame.lane !== 2) return false;
    if (frameType !== 1) {
      const finish = this.pending.get(streamId);
      if (!finish) return false;
      if (frameType === 3) {
        const error = decodeWireError(payload);
        finish(error.ok ? { ok: false, error: error.value } : error);
      } else {
        // Canonical one-field RPC_OK map. Decode the embedded response directly.
        const bytes = payload.subarray(2);
        const result = frameType === 2 && payload[0] === 0xa1 && payload[1] === 1
          ? decodeCollectionResponse(bytes) : failure();
        if (result.ok && (result.value.kind === "Delta" || result.value.kind === "RangeUnchanged")
          && !(session.features & Pwf3CoreFeature.CORE_COLLECTION_DELTA)) {
          finish(failure());
          return true;
        }
        // The shared decoder predates optional total_hint on Delta (§8.2).
        if (result.ok && result.value.kind === "Delta") {
          const total = body(bytes).get(8);
          if (total !== undefined) {
            try {
              Object.assign(result.value, { total_hint: uint(total) });
            } catch {
              finish(failure());
              return true;
            }
          }
        }
        finish(result);
      }
      return true;
    }
    const envelope = body(payload);
    if (envelope.get(1) !== "collection.read") return false;
    let result: Result;
    let page: Uint8Array | undefined;
    let request: CollectionRead | undefined;
    try {
      request = negotiated(session, readRequest(envelope.get(3)));
      const code = denied(session, request.collection_id);
      result = code ? failure(code) : await read(request, signal, bytes => { page = bytes; });
      const revoked = denied(session, request.collection_id);
      if (revoked) result = failure(revoked);
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "number"
        && Object.hasOwn(wireRetryable, error.code) ? error.code as E : undefined;
      result = failure(code ?? (request ? E.ERR_INTERNAL : E.ERR_INVALID_REQUEST));
    }
    if (!signal.aborted) {
      session.send({ lane: 2, streamId, flags: 0, frameType: result.ok ? 2 : 3,
        payload: !result.ok ? encodeWireError(result.error)
          : page && result.value.kind === "Page" ? Buffer.concat([Buffer.from([0xa1, 1]), page])
          : fields(responseMap(result.value)) });
    }
    return true;
  }
}
