import { WireErrorCode as E, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, getPwf3Operation, validatePwf3Request, validatePwf3Response, validatePwf3StreamItem,
  type Operation, type Dispatch, type Lookup, type DomainRead, type Receipt,
  type describe, type detail, type history, type historyWindow,
} from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { failure } from "../pwf3/cbor";
import type { Session } from "./session";

type Direction = "incoming" | "outgoing";
interface Contracts {
  "thread.describe": [Infer<typeof describe>, Infer<typeof detail>];
  "thread.history": [Infer<typeof history>, Infer<typeof historyWindow>];
  "command.dispatch": [Dispatch, Receipt];
  "command.receipt": [Lookup, Receipt];
  "domain.read": [DomainRead, unknown];
}
type Request<M extends string> = M extends keyof Contracts ? Contracts[M][0] : unknown;
type Response<M extends string> = M extends keyof Contracts ? Contracts[M][1] : unknown;

export interface NativeCall<M extends string = string> {
  method: M;
  operation: Operation;
  params: DetCbor;
  request: Request<M>;
  features: bigint;
}

// Cache only registered families. Constructing a tagged union for each
// domain.read or command.dispatch would walk every variant on every call.
type Family = NonNullable<ReturnType<typeof getPwf3Operation>>;
const families = new Map<string, Family>();
function family(method: string) {
  const known = families.get(method);
  if (known) return known;
  const entry = getPwf3Operation(method);
  if (entry) families.set(method, entry);
  return entry;
}

export function registeredMethod(method: string) {
  return !!family(method);
}

export function authorizeNative(session: Session, direction: Direction, method: string, params: DetCbor) {
  const incoming = direction === "incoming";
  const { profiles, features, peerRole, role } = session;
  if (!peerRole || !profiles) return E.ERR_SCOPE_DENIED;
  const code = authorizePwf3Operation(incoming ? peerRole : role, { profiles, coreFeatureBits: features },
    incoming ? session.receiveScopes : session.peerReceiveScopes, method, params, incoming ? role : peerRole);
  return code === E.ERR_PROFILE_UNSUPPORTED ? E.ERR_SCOPE_DENIED : code;
}

// Values here are the inner RPC_REQ.params, RPC_OK.result and RPC_STREAM_ITEM.item.
// Session owns canonical CBOR, deadlines, cancellation and stream IDs.
export function decodeNativeRequest<M extends string>(session: Session, direction: Direction, method: M,
  params: DetCbor): Pwf3IpcResult<NativeCall<M>>;
export function decodeNativeRequest(session: Session, direction: Direction, method: string,
  params: DetCbor): Pwf3IpcResult<NativeCall> {
  try {
    const operation = family(method)?.resolve(params);
    if (operation?.lane !== 2) return failure(E.ERR_INVALID_REQUEST);
    const code = authorizeNative(session, direction, method, params);
    if (code) return failure(code);
    const request = validatePwf3Request(method, params);
    return { ok: true, value: { method, operation, params, request, features: session.features } };
  } catch {
    return failure(E.ERR_INVALID_REQUEST);
  }
}

export function encodeNativeRequest<M extends string>(session: Session, method: M,
  request: Request<NoInfer<M>>): Pwf3IpcResult<NativeCall<M>>;
export function encodeNativeRequest(session: Session, method: string, request: unknown): Pwf3IpcResult<NativeCall> {
  try {
    const entry = family(method);
    if (entry) return decodeNativeRequest(session, "outgoing", method, encodeValue(entry.requestSchema, request));
  } catch {
    return failure(E.ERR_INVALID_REQUEST);
  }
  return failure(E.ERR_INVALID_REQUEST);
}

export function decodeNativeResponse<M extends string>(call: NativeCall<M>, wire: DetCbor): Pwf3IpcResult<Response<M>>;
export function decodeNativeResponse(call: NativeCall, wire: DetCbor, stream: boolean): Pwf3IpcResult<unknown>;
export function decodeNativeResponse(call: NativeCall, wire: DetCbor, stream = false): Pwf3IpcResult<unknown> {
  const { operation, params, features } = call;
  try {
    if (stream && operation.streaming !== "server_stream") return failure(E.ERR_INVALID_REQUEST);
    const validate = stream ? validatePwf3StreamItem : validatePwf3Response;
    return { ok: true, value: validate(operation.method, params, wire, features) };
  } catch {
    return failure(E.ERR_INVALID_REQUEST);
  }
}

export function encodeNativeResponse<M extends string>(call: NativeCall<M>,
  response: Response<NoInfer<M>>): Pwf3IpcResult<DetCbor>;
export function encodeNativeResponse(call: NativeCall, response: unknown, stream: boolean): Pwf3IpcResult<DetCbor>;
export function encodeNativeResponse(call: NativeCall, response: unknown, stream = false): Pwf3IpcResult<DetCbor> {
  try {
    const schema = stream ? call.operation.streamItemSchema : call.operation.responseSchema;
    if (!schema) return failure(E.ERR_INVALID_REQUEST);
    const value = encodeValue(schema, response);
    const checked = decodeNativeResponse(call, value, stream);
    return checked.ok ? { ok: true, value } : checked;
  } catch {
    return failure(E.ERR_INVALID_REQUEST);
  }
}
