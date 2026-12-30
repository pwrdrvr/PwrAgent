import { Pwf3CoreFeature, Pwf3ProfileId, WireErrorCode as E, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, getPwf3Operation, phoneService, PeerRole, route as routeSchema,
  validatePwf3Request, validatePwf3Response, validatePwf3StreamItem,
  type Operation, type Dispatch, type Lookup, type DomainRead, type Receipt,
  type describe, type detail, type history, type latestHistoryWindow,
} from "@pwragent/shared/contracts/pwf3-registry";
import { withPullRequestThreadsVersion } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { decodeValue, encodeValue, projectValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { failure } from "../pwf3/cbor";
import { connectLeg, connectLinkScopes, connectNavigationVersion } from "./connect-route";
import type { Session } from "./session";
import type { WindowRequest, WindowReply } from "@pwragent/shared/contracts/pwf3-history-window";

type Direction = "incoming" | "outgoing";
export type NativeRoute = Infer<typeof routeSchema>;
interface Contracts {
  "thread.describe": [Infer<typeof describe>, Infer<typeof detail>];
  "thread.history": [Infer<typeof history>, Infer<typeof latestHistoryWindow>];
  "thread.window": [WindowRequest, WindowReply];
  "command.dispatch": [Dispatch, Receipt];
  "command.receipt": [Lookup, Receipt];
  "domain.read": [DomainRead, unknown];
}
type Request<M extends string> = M extends keyof Contracts ? Contracts[M][0] : unknown;
type Response<M extends string> = M extends keyof Contracts ? Contracts[M][1] : unknown;

export type ReplyDropped = (operation: string, dropped: readonly string[]) => void;

export interface NativeCall<M extends string = string> {
  method: M;
  operation: Operation;
  params: DetCbor;
  request: Request<M>;
  features: bigint;
  navigationVersion?: number;
  threadsVersion?: number;
  route?: NativeRoute;
  /** Which leg of a phone's routed CONNECT call this is. */
  connect?: "phone" | "owner";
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

function domainMethod(method: string) {
  return method === "domain.read" || method === "command.dispatch" || method === "command.receipt";
}

function gateway(role: PeerRole) {
  return role === PeerRole.gateway || role === PeerRole.dual;
}

export function authorizeNative(session: Session, direction: Direction, method: string, params: DetCbor,
  route?: NativeRoute) {
  const incoming = direction === "incoming";
  const { profiles, features, peerRole, role } = session;
  if (!peerRole || !profiles) return E.ERR_SCOPE_DENIED;
  const caller = incoming ? peerRole : role;
  const responder = incoming ? role : peerRole;
  const grants = incoming ? session.receiveScopes : session.peerReceiveScopes;
  const support = {
    profiles, coreFeatureBits: features,
    authenticatedConnectIngress: incoming && !route && session.authenticatedConnectIngress,
  };
  if (!route || !domainMethod(method)) {
    return authorizePwf3Operation(caller, support, grants, method, params, responder);
  }

  // §11.3 distinguishes the two link roles from the operation endpoints.
  // Check the pinned sender, route shape and transit roles on both sides of
  // every link. A singleton path is ingress, never a caller attestation.
  const sender = incoming ? session.peer : session.localId;
  const receiver = incoming ? session.localId : session.peer;
  const forwarded = route.path.length > 1;
  const forwarding = route.destination !== receiver;
  if (!sender || !receiver || route.path.at(-1) !== sender || route.path.includes(receiver)
    || (forwarded && !gateway(caller)) || (!forwarded && route.delegatedCaller !== undefined)
    || (forwarding && (!gateway(responder) || route.path.length >= 8))) return E.ERR_SCOPE_DENIED;

  // Apply the registry's R -> O capability and grant gate for endpoints
  // beyond this link. The receiver must separately authenticate the original
  // requester over its live reverse route before serving or forwarding.
  return authorizePwf3Operation(forwarded ? PeerRole.client : caller, support,
    grants & route.effectiveScopeMask, method, params, forwarding ? PeerRole.owner : responder);
}

// A phone's call to another owner keeps the phone's contract on both legs.
// The owner leg is authorized by CONNECT, with scopes the link can grant.
function decodeConnect(session: Session, direction: Direction, method: string, params: DetCbor,
  wireRoute: DetCbor): Pwf3IpcResult<NativeCall> | undefined {
  const leg = connectLeg(session, direction === "incoming", method, params, wireRoute);
  if (!leg) return;
  const { kind: connect, grants, version } = leg;
  const navigationVersion = connectNavigationVersion;
  const resolved = family(method)?.resolve(params, navigationVersion);
  if (!resolved) return failure(E.ERR_INVALID_REQUEST);
  const scopes = resolved.requiredGrantScopes | (phoneService(method, params) ?? 0n);
  const code = connect === "phone" ? authorizeNative(session, direction, method, params)
    : session.features & Pwf3CoreFeature.CORE_NATIVE ? undefined : E.ERR_UNSUPPORTED_VERSION;
  if (code) return failure(code);
  if (resolved.coreFeatureBits & ~session.features) return failure(E.ERR_PROFILE_UNSUPPORTED);
  // CONNECT carries the delegated request. A Git service grant only proves
  // workspace support, so check the selected operation before replacing its
  // primary profile on both sides of the owner link.
  if (connect === "owner" && resolved.profileId === Pwf3ProfileId.WORKSPACE_GIT
    && (session.profiles?.get(resolved.profileId) ?? 0) < resolved.profileVersion) return failure(E.ERR_PROFILE_UNSUPPORTED);
  if ((grants & scopes) !== scopes) return failure(E.ERR_SCOPE_DENIED);
  const operation = connect === "phone" ? { ...resolved, requiredGrantScopes: scopes } : {
    ...resolved, profileId: Pwf3ProfileId.CONNECT, profileVersion: version, additionalProfiles: [],
    requiredGrantScopes: connectLinkScopes(scopes),
  };
  const request = validatePwf3Request(method, params);
  const threadsVersion = session.profiles?.get(Pwf3ProfileId.THREADS_CORE) ?? 0;
  return { ok: true, value: { method, operation, params, request, features: session.features, navigationVersion, threadsVersion, connect } };
}

// Values here are the inner RPC_REQ.params, RPC_OK.result and RPC_STREAM_ITEM.item.
// Session owns canonical CBOR, deadlines, cancellation and stream IDs.
export function decodeNativeRequest<M extends string>(session: Session, direction: Direction, method: M,
  params: DetCbor, wireRoute?: DetCbor): Pwf3IpcResult<NativeCall<M>>;
export function decodeNativeRequest(session: Session, direction: Direction, method: string,
  params: DetCbor, wireRoute?: DetCbor): Pwf3IpcResult<NativeCall> {
  try {
    const connect = wireRoute === undefined ? undefined : decodeConnect(session, direction, method, params, wireRoute);
    if (connect) return connect;
    const navigationVersion = wireRoute === undefined ? session.profiles?.get(1) : undefined;
    const threadsVersion = session.profiles?.get(Pwf3ProfileId.THREADS_CORE) ?? 0;
    const operation = family(method)?.resolve(params, navigationVersion,
      session.authenticatedConnectIngress ? undefined : session.features);
    if (operation?.lane !== 2) return failure(E.ERR_INVALID_REQUEST);
    if (wireRoute !== undefined && (operation.requiresConnectIngress || operation.requiresConnectOwner)) return failure(E.ERR_SCOPE_DENIED);
    const route = wireRoute !== undefined && domainMethod(method) ? decodeValue(routeSchema, wireRoute) : undefined;
    const code = authorizeNative(session, direction, method, params, route);
    if (code) return failure(code);
    const request = validatePwf3Request(method, params);
    return { ok: true, value: { method, operation, params, request, features: session.features, navigationVersion, threadsVersion, route } };
  } catch {
    return failure(E.ERR_INVALID_REQUEST);
  }
}

export function encodeNativeRequest<M extends string>(session: Session, method: M,
  request: Request<NoInfer<M>>, route?: NativeRoute): Pwf3IpcResult<NativeCall<M>>;
export function encodeNativeRequest(session: Session, method: string, request: unknown,
  route?: NativeRoute): Pwf3IpcResult<NativeCall> {
  try {
    const entry = family(method);
    if (entry) return decodeNativeRequest(session, "outgoing", method, encodeValue(entry.requestSchema, request),
      route && encodeValue(routeSchema, route));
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
    return { ok: true, value: validate(operation.method, params, wire, features, call.navigationVersion) };
  } catch {
    return failure(E.ERR_INVALID_REQUEST);
  }
}

export function encodeNativeResponse<M extends string>(call: NativeCall<M>,
  response: Response<NoInfer<M>>, stream?: false, onDropped?: ReplyDropped): Pwf3IpcResult<DetCbor>;
export function encodeNativeResponse(call: NativeCall, response: unknown, stream: boolean, onDropped?: ReplyDropped): Pwf3IpcResult<DetCbor>;
export function encodeNativeResponse(call: NativeCall, response: unknown, stream = false, onDropped?: ReplyDropped): Pwf3IpcResult<DetCbor> {
  try {
    const schema = stream ? call.operation.streamItemSchema : call.operation.responseSchema;
    if (!schema) return failure(E.ERR_INVALID_REQUEST);
    // The local reply can carry fields the wire has no key for. They stay
    // here, and the closed schema still checks every byte that leaves.
    const { wire: value, dropped } = withPullRequestThreadsVersion(call.threadsVersion, () => projectValue(schema, response));
    if (dropped.length) onDropped?.(String(call.operation.variant ?? call.method), dropped);
    const checked = decodeNativeResponse(call, value, stream);
    return checked.ok ? { ok: true, value } : checked;
  } catch {
    return failure(E.ERR_INVALID_REQUEST);
  }
}
