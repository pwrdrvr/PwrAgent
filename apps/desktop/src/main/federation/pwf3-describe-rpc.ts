import { body, record, uint } from "@pwragent/federation/pwf3-navigation/wire";
import type { CollectionRoute } from "@pwragent/federation/pwf3-navigation/rpc";
import { failure } from "@pwragent/federation/pwf3/cbor";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, wireRetryable, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, describe, detail, ProfileId } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import type { DescribeRequest, DescribeResult } from "../../shared/pwf3-navigation";

type Result = Pwf3IpcResult<DescribeResult>;
export type RelayDescribe = (route: CollectionRoute, budget: number, request: DescribeRequest,
  signal: AbortSignal) => Promise<Result>;

function denied(session: Session) {
  if (!(session.scopes & 1n)) return E.ERR_SCOPE_DENIED;
  if (!session.profiles?.get(ProfileId.THREADS_CORE)) return E.ERR_PROFILE_UNSUPPORTED;
}

// The pre-freeze Session admits navigation.read on Lane 2. Its only
// desktop payload here is the closed describe schema. Never retry a denial.
function method(session: Session) {
  return session.features & CORE_NATIVE ? "thread.describe" : "navigation.read";
}

export class DescribeRpc {
  private readonly pending = new Map<number, { request: DescribeRequest; finish(result: Result): void }>();

  constructor(private readonly session: Session, private readonly nextId: () => number) {}

  close() {
    for (const call of this.pending.values()) call.finish(failure(this.session.closeCode ?? E.ERR_PEER_DISCONNECTED));
  }

  async read(request: DescribeRequest, budget: number, signal: AbortSignal, route?: CollectionRoute): Promise<Result> {
    const code = denied(this.session);
    if (code) return failure(code);
    if (this.session.signal.aborted) return failure(E.ERR_PEER_DISCONNECTED);
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    if (budget <= 0) return failure(E.ERR_DEADLINE_EXCEEDED);
    const id = this.nextId();
    return new Promise(resolve => {
      const cancel = () => finish(failure(E.ERR_CANCELLED));
      const finish = (result: Result) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", cancel);
        resolve(result);
      };
      this.pending.set(id, { request, finish });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const params = new Map(record(encodeValue(describe, request)));
        if (route) {
          params.set(9, route.target);
          params.set(10, route.path);
        }
        this.session.request(id, method(this.session), budget, params, signal);
      } catch {
        finish(failure(E.ERR_INVALID_REQUEST));
      }
    });
  }

  private reply(frame: Pwf3Frame) {
    const call = this.pending.get(frame.streamId);
    if (!call) return false;
    try {
      if (frame.frameType === 3) {
        const error = decodeWireError(frame.payload);
        call.finish(error.ok ? { ok: false, error: error.value } : error);
      } else {
        const payload = body(frame.payload);
        const value = decodeValue(detail, payload.get(1));
        const { backend, threadId } = call.request.thread;
        const code = denied(this.session);
        if (frame.frameType !== 2 || payload.size !== 1 || value.thread.backend !== backend
          || value.thread.threadId !== threadId) call.finish(failure());
        else call.finish(code ? failure(code) : { ok: true, value });
      }
    } catch {
      call.finish(failure());
    }
    return true;
  }

  async handle(frame: Pwf3Frame, signal: AbortSignal, serve: (request: DescribeRequest) => Promise<Result>,
    relay?: RelayDescribe) {
    if (frame.lane !== 2) return false;
    if (frame.frameType !== 1) return this.reply(frame);
    const envelope = body(frame.payload);
    if (envelope.get(1) !== method(this.session)) return false;
    let result: Result;
    try {
      const params = new Map(record(envelope.get(3)));
      const target = params.get(9);
      const path = params.get(10);
      params.delete(9);
      params.delete(10);
      const request = decodeValue(describe, params);
      const code = denied(this.session);
      if (code) result = failure(code);
      else if (target === undefined && path === undefined) result = await serve(request);
      else if (relay && typeof target === "string" && target && Array.isArray(path)
        && path.length > 0 && path.length <= 8 && path.every(p => typeof p === "string" && p.length > 0)) {
        result = await relay({ target, path }, uint(envelope.get(2)), request, signal);
      } else result = failure(E.ERR_INVALID_REQUEST);
      const revoked = denied(this.session);
      if (revoked) result = failure(revoked);
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "number"
        && Object.hasOwn(wireRetryable, error.code) ? error.code as E : undefined;
      result = failure(code ?? (error instanceof SchemaError || error instanceof RangeError ? E.ERR_INVALID_REQUEST : E.ERR_INTERNAL));
    }
    if (!signal.aborted) {
      this.session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: result.ok ? 2 : 3,
        payload: result.ok ? fields(encodeValue(detail, result.value)) : encodeWireError(result.error) });
    }
    return true;
  }
}
