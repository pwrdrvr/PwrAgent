import {
  Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead, type CollectionResponse, type Pwf3IpcResult,
} from "@pwragent/shared/contracts/pwf3";
import { decodeCollectionResponse } from "../pwf3/budget-encoder";
import { failure } from "../pwf3/cbor";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "../pwf3/codec";
import { fields, type Session } from "../pwf3-transport/session";
import { body, readRequest, requestMap, responseMap, uint } from "./wire";

type Result = Pwf3IpcResult<CollectionResponse>;
export type Read = (request: CollectionRead, signal: AbortSignal, page: (bytes: Uint8Array) => void) => Result | Promise<Result>;

const rules = {
  THREAD_LIST: [1n, 1], PROJECT_DIRS: [1n, 1], WORKSPACE_DIRS: [17n, 5],
  WORKSPACE_BRANCHES: [17n, 5], WORKSPACE_COMMITS: [17n, 5], THREAD_QUEUE: [1n, 2],
  THREAD_PRS: [17n, 5], THREAD_SUBAGENTS: [1n, 2], THREAD_AUDIT_LOGS: [3n, 2],
  SCHEDULED_ACTIONS: [1n, 6], THREAD_TODOS: [1n, 3], THREAD_DEPENDENCIES: [1n, 4], PEER_DIRECTORY: [1n, 1],
} as const satisfies Record<keyof typeof Id, readonly [bigint, number]>;

export function denied(session: Session, id: Id) {
  const name = (Object.keys(Id) as (keyof typeof Id)[]).find(key => Id[key] === id);
  if (!name) return E.ERR_INVALID_REQUEST;
  const [scope, profile] = rules[name];
  if ((session.scopes & scope) !== scope) return E.ERR_SCOPE_DENIED;
  if (!session.profiles?.get(profile) || !session.profiles.get(1)) return E.ERR_PROFILE_UNSUPPORTED;
}

// One client per session. The composition root shares the ID allocator with other RPC clients.
export class CollectionRpc {
  private readonly pending = new Map<number, (result: Result) => void>();

  constructor(private readonly nextId: () => number) {}

  read(session: Session, request: CollectionRead, budget: number, signal: AbortSignal): Promise<Result> {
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
        session.request(id, "collection.read", budget, requestMap(request), signal);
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
      request = readRequest(envelope.get(3));
      const code = denied(session, request.collection_id);
      result = code ? failure(code) : await read(request, signal, bytes => { page = bytes; });
      const revoked = denied(session, request.collection_id);
      if (revoked) result = failure(revoked);
    } catch (error) {
      result = failure(error instanceof Error && "code" in error && error.code === E.ERR_SCOPE_DENIED
        ? E.ERR_SCOPE_DENIED : request ? E.ERR_INTERNAL : E.ERR_INVALID_REQUEST);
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
