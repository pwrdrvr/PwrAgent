import { admittedDescriptions } from "../app-server/detail-admission";
import { body, uint } from "@pwragent/federation/pwf3-navigation/wire";
import { incomingRoute, outgoingRoute, type CollectionRoute } from "@pwragent/federation/pwf3-navigation/rpc";
import { failure } from "@pwragent/federation/pwf3/cbor";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { PWF3_SCHEDULED_RETURN_VERSION, Pwf3CoreFeature, WireErrorCode as E, wireRetryable, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { describe, descriptionFor, detail, ProfileId } from "@pwragent/shared/contracts/pwf3-registry";
import { withPullRequestThreadsVersion } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { decodeValue, encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import type { DescribeRequest, DescribeResult } from "../../shared/pwf3-navigation";

type Result = Pwf3IpcResult<DescribeResult>;
export type RelayDescribe = (route: CollectionRoute, budget: number, request: DescribeRequest,
  signal: AbortSignal) => Promise<Result>;

function requiredScopes(request: DescribeRequest) {
  return request.selection?.inspection ? 3n : 1n;
}

function denied(session: Session, scopes: bigint, request: DescribeRequest) {
  const required = requiredScopes(request);
  if ((scopes & required) !== required) return E.ERR_SCOPE_DENIED;
  if (!session.profiles?.get(ProfileId.THREADS_CORE)
    || (request.selection?.inspection && !(session.features & Pwf3CoreFeature.CORE_THREAD_INSPECTION))) {
    return E.ERR_PROFILE_UNSUPPORTED;
  }
}

export class DescribeRpc {
  private readonly pending = new Map<number, { request: DescribeRequest; finish(result: Result): void }>();

  constructor(private readonly session: Session, private readonly nextId: () => number) {}

  close() {
    for (const call of this.pending.values()) call.finish(failure(this.session.closeCode ?? E.ERR_PEER_DISCONNECTED));
  }

  async read(request: DescribeRequest, budget: number, signal: AbortSignal, route?: CollectionRoute): Promise<Result> {
    const code = denied(this.session, this.session.peerReceiveScopes, request);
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
        this.session.request(id, "thread.describe", budget, encodeValue(describe, request), signal,
          outgoingRoute(this.session, route));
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
        const value = decodeValue(descriptionFor(call.request), payload.get(1));
        const code = denied(this.session, this.session.peerReceiveScopes, call.request);
        if (frame.frameType !== 2 || payload.size !== 1 || frame.payload[0] !== 0xa1 || frame.payload[1] !== 1) {
          call.finish(failure());
          return true;
        }
        const bytes = frame.payload.subarray(2);
        if (call.request.selection && bytes.length > 252 * 1024) {
          call.finish(failure(E.ERR_ITEM_TOO_LARGE));
          return true;
        }
        admittedDescriptions.set(value, bytes);
        call.finish(code ? failure(code) : { ok: true, value });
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
    if (envelope.get(1) !== "thread.describe") return false;
    let result: Result;
    try {
      const request = decodeValue(describe, envelope.get(3));
      const route = incomingRoute(this.session, envelope.get(5), requiredScopes(request));
      const code = denied(this.session, this.session.receiveScopes, request);
      if (code) result = failure(code);
      else if (!route) result = await serve(request);
      else if (relay) result = await relay(route, uint(envelope.get(2)), request, signal);
      else result = failure(E.ERR_SCOPE_DENIED);
      const revoked = denied(this.session, this.session.receiveScopes, request);
      if (revoked) result = failure(revoked);
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "number"
        && Object.hasOwn(wireRetryable, error.code) ? error.code as E : undefined;
      const errCode = code ?? (error instanceof SchemaError || error instanceof RangeError ? E.ERR_INVALID_REQUEST : E.ERR_INTERNAL);
      result = error instanceof SchemaError
        ? { ok: false, error: { code: errCode, retryable: wireRetryable[errCode], message: error.message.slice(0, 200) } }
        : failure(errCode);
    }
    if (!signal.aborted) {
      const threadsVersion = this.session.profiles?.get(ProfileId.THREADS_CORE) ?? 0;
      const bytes = result.ok && threadsVersion >= PWF3_SCHEDULED_RETURN_VERSION && admittedDescriptions.get(result.value);
      this.session.send({ lane: 2, streamId: frame.streamId, flags: 0, frameType: result.ok ? 2 : 3,
        payload: !result.ok ? encodeWireError(result.error)
          : bytes ? Buffer.concat([Buffer.from([0xa1, 1]), bytes])
          : withPullRequestThreadsVersion(threadsVersion, () => fields(encodeValue(detail, result.value))) });
    }
    return true;
  }
}
