import {
  Pwf3CollectionId as Id, Pwf3CoreFeature, Pwf3GrantScope, Pwf3ProfileId, PWF3_LENS_RANGE_VERSION, PWF3_SCHEDULED_RETURN_VERSION, unsupportedInventoryScope, WireErrorCode as E, wireRetryable,
  type CollectionRead, type CollectionResponse, type DetCbor, type Pwf3IpcResult,
} from "@pwragent/shared/contracts/pwf3";
import { decodeCollectionResponse, validTotalHint } from "../pwf3/budget-encoder";
import { failure } from "../pwf3/cbor";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "../pwf3/codec";
import { fields, type Session } from "../pwf3-transport/session";
import { PeerRole, route as routeSchema, collections } from "@pwragent/shared/contracts/pwf3-registry";
import { compatibleDesktopEntry } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { decodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import { collectionRule, denied } from "./policy";
import { body, readRequest, record, requestMap, responseMap, tuple, uint } from "./wire";

function inspection(request: CollectionRead) {
  const scope = request.scope_params;
  if (!(scope instanceof Map)) return;
  if (request.collection_id === Id.THREAD_QUEUE && scope.get(2) === "entry") return { version: scope.has(4) ? 5 : 1 };
  if (request.collection_id === Id.THREAD_DEPENDENCIES && scope.get(1) === "feed" && scope.has(3)) return { version: 5 };
  if (request.collection_id === Id.SCHEDULED_ACTIONS && scope.get(1) === "project" && scope.has(3)) return { version: 5 };
}

function inspectionError(session: Session, request: CollectionRead, mask: bigint) {
  const required = inspection(request);
  if (!required) return;
  if ((mask & 3n) !== 3n) return E.ERR_SCOPE_DENIED;
  if ((session.profiles?.get(Pwf3ProfileId.THREADS_CORE) ?? 0) < required.version) return E.ERR_PROFILE_UNSUPPORTED;
}

function negotiated(session: Session, request: CollectionRead): CollectionRead {
  if (!request.known_baseline && !request.known_range) return request;
  if (!(session.features & Pwf3CoreFeature.CORE_COLLECTION_DELTA)) {
    return { ...request, known_baseline: undefined, known_range: undefined };
  }
  // Each relay negotiates its own onward link. A shorter reply is valid.
  if (request.known_range && (session.profiles?.get(Pwf3ProfileId.THREADS_CORE) ?? 0) < PWF3_LENS_RANGE_VERSION) {
    return { ...request, known_range: undefined };
  }
  return request;
}

// Only a successful, bounded codec decode supplies this evidence. Never
// accept admission metadata from a peer or serialize it into a request.
const deltaPages = new WeakMap<CollectionResponse, {
  link: WeakRef<Session>;
  git: bigint;
  current?: CollectionRoute["current"];
}>();
export function collectionDeltaGrant(result: CollectionResponse) {
  const grant = deltaPages.get(result);
  return grant && (() => {
    const session = grant.link.deref();
    return !!session && !session.signal.aborted && !denied(session, Id.THREAD_LIST, session.peerReceiveScopes)
      && (session.peerReceiveScopes & grant.git) === grant.git
      && (!grant.current || grant.current(session));
  });
}

const admittedPages = new WeakMap<CollectionResponse, Uint8Array>();
export function admittedCollectionPage(result: CollectionResponse) {
  return admittedPages.get(result);
}

type Result = Pwf3IpcResult<CollectionResponse>;
export type Read = (request: CollectionRead, signal: AbortSignal, page: (bytes: Uint8Array) => void) => Result | Promise<Result>;

export interface CollectionRoute {
  target: string;
  path: string[];
  effectiveScopeMask?: bigint;
  // Only a gateway that authenticated path[0] itself may attest this.
  delegatedCaller?: string;
  // Local selection guard for retained replies. Never sent on the wire.
  current?: (session: Session) => boolean;
}

export function outgoingRoute(session: Session, route?: CollectionRoute) {
  if (route) return {
    destination: route.target, path: route.path,
    effectiveScopeMask: (route.effectiveScopeMask ?? session.peerReceiveScopes) & session.peerReceiveScopes,
    ...(route.delegatedCaller !== undefined && { delegatedCaller: route.delegatedCaller }),
  };
}

export function incomingRoute(session: Session, value: DetCbor | undefined, required: bigint) {
  if (value === undefined) return;
  const route = decodeValue(routeSchema, value);
  const effectiveScopeMask = route.effectiveScopeMask & session.receiveScopes & (session.profiles?.get(5) ? 8191n : ~16n);
  if (route.delegatedCaller !== undefined || (effectiveScopeMask & required) !== required) {
    throw Object.assign(new Error("Denied route"), { code: E.ERR_SCOPE_DENIED });
  }
  return { target: route.destination, path: route.path, effectiveScopeMask };
}

export type RelayRead = (route: CollectionRoute, budget: number, ...args: Parameters<Read>) => ReturnType<Read>;

// The desktop inventory still takes null and flat ThreadKey selectors.
// Translate at the edge. Every gateway sends the same registered scope.
function nativeScope({ collection_id: id, scope_params: scope }: CollectionRead) {
  if (scope === null) {
    if (id === Id.THREAD_LIST) return tuple("lens", "full", tuple("inventory"));
    if (id === Id.PROJECT_DIRS) return tuple("roots");
    if (id === Id.PEER_DIRECTORY) return tuple("visible");
  } else if (scope instanceof Map && typeof scope.get(1) === "string" && typeof scope.get(2) === "string") {
    if (id === Id.THREAD_TODOS && (scope.get(1) === "feed" || scope.get(1) === "project")) return scope;
    if (id === Id.THREAD_DEPENDENCIES && scope.get(1) === "feed" && scope.has(3)) return scope;
    if (id === Id.SCHEDULED_ACTIONS && scope.get(1) === "project") return scope;
    if (id === Id.THREAD_QUEUE) return tuple(scope, "summary");
    if (id === Id.THREAD_TODOS || id === Id.THREAD_DEPENDENCIES || id === Id.SCHEDULED_ACTIONS) return tuple("thread", scope);
  }
  return scope;
}

function inventoryRequest(request: CollectionRead) {
  const { collection_id: id, scope_params: scope } = request;
  if (!(scope instanceof Map)) return request;
  if ((id === Id.PEER_DIRECTORY && scope.get(1) === "visible") || (id === Id.PROJECT_DIRS && scope.get(1) === "roots" && !scope.has(2))
    || (id === Id.THREAD_LIST && scope.get(1) === "lens" && scope.get(2) === "full"
      && scope.get(3) instanceof Map && record(scope.get(3)).size === 1 && record(scope.get(3)).get(1) === "inventory")) {
    return { ...request, scope_params: null };
  }
  // Keep the explicit to-do discriminator through relay forwarding. A
  // thread id may itself be "feed" or "project".
  if ((id === Id.THREAD_DEPENDENCIES || id === Id.SCHEDULED_ACTIONS) && scope.get(1) === "thread") {
    return { ...request, scope_params: scope.get(2)! };
  }
  return request;
}

// LiveCollections attaches the owner replay epoch to native snapshots.
const nativeReads = new WeakSet<CollectionRead>();
export function connectOwnerRead(request: CollectionRead) {
  return request.collection_id === Id.THREAD_LIST && request.scope_params instanceof Map
    && request.scope_params.get(1) === "connect-owner";
}

export function registeredProjection(request: CollectionRead) {
  if (nativeReads.has(request)) return true;
  const { collection_id: id, scope_params: scope } = request;
  if (!(scope instanceof Map)) return false;
  return (id === Id.PEER_DIRECTORY && scope.get(1) === "visible")
    || (id === Id.THREAD_LIST && scope.has(4) && (scope.get(1) === "project" || scope.get(1) === "archive"))
    || (id === Id.THREAD_LIST && (scope.get(1) === "lens" || scope.get(1) === "exact" || scope.get(1) === "gateway" || connectOwnerRead(request)))
    || (id === Id.PROJECT_DIRS && scope.get(1) === "roots")
    || (id === Id.THREAD_QUEUE && scope.get(1) instanceof Map)
    || (id === Id.THREAD_TODOS && (scope.get(1) === "feed" || scope.get(1) === "project"))
    || (id === Id.THREAD_DEPENDENCIES && scope.get(1) === "feed" && scope.has(3))
    || (id === Id.SCHEDULED_ACTIONS && scope.get(1) === "project" && scope.has(3))
    || ((id === Id.THREAD_TODOS || id === Id.THREAD_DEPENDENCIES || id === Id.SCHEDULED_ACTIONS) && scope.get(1) === "thread");
}

// One client per session. The composition root shares the ID allocator with other RPC clients.
export class CollectionRpc {
  private readonly pending = new Map<number, (result: Result) => void>();
  private closed?: E;

  constructor(private readonly nextId: () => number, private readonly connectGrant?: () => number) {}

  private allowsGateway(session: Session, target: DetCbor | undefined) {
    return !!session.sessionBindingId && target === session.localId && !session.signal.aborted
      && (session.peerRole === PeerRole.gateway || session.peerRole === PeerRole.dual)
      && (session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) >= 2
      && (session.receiveScopes & session.peerReceiveScopes & 3n) === 3n
      && ((this.connectGrant?.() ?? 0) & 3) === 3;
  }

  close(code: E = E.ERR_PEER_DISCONNECTED) {
    if (this.closed !== undefined) return;
    this.closed = code;
    for (const finish of this.pending.values()) finish(failure(code));
  }

  read(session: Session, request: CollectionRead, budget: number, signal: AbortSignal, route?: CollectionRoute): Promise<Result> {
    if (this.closed !== undefined) return Promise.resolve(failure(this.closed));
    if (signal.aborted) return Promise.resolve(failure(E.ERR_CANCELLED));
    if (budget <= 0) return Promise.resolve(failure(E.ERR_DEADLINE_EXCEEDED));
    // Capture visibility at dispatch. Git access can narrow while a
    // navigation read remains permitted, including before the reply arrives.
    const scopes = session.peerReceiveScopes;
    const error = inspectionError(session, request, scopes);
    if (error) return Promise.resolve(failure(error));
    const id = this.nextId();
    return new Promise(resolve => {
      const cancel = () => finish(failure(E.ERR_CANCELLED));
      const finish = (result: Result) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", cancel);
        if (result.ok && (session.features & Pwf3CoreFeature.CORE_COLLECTION_DELTA)) {
          deltaPages.set(result.value, {
            link: new WeakRef(session), git: scopes & Pwf3GrantScope.SCOPE_GIT_READ, current: route?.current,
          });
        }
        resolve(result);
      };
      this.pending.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const native = !!route || registeredProjection(request);
        const read = negotiated(session, request);
        const params = requestMap(native ? { ...read, scope_params: nativeScope(read) } : read);
        session.request(id, native ? "collection.read" : "navigation.read", budget, params, signal, outgoingRoute(session, route));
      } catch {
        finish(failure(E.ERR_INVALID_REQUEST));
      }
    });
  }

  async handle(session: Session, frame: Pwf3Frame, signal: AbortSignal, read: Read, relay?: RelayRead) {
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
        if (result.ok && (result.value.range_pages || result.value.kind === "Delta" || result.value.kind === "RangeUnchanged")
          && !(session.features & Pwf3CoreFeature.CORE_COLLECTION_DELTA)) {
          finish(failure());
          return true;
        }
        if (result.ok && result.value.kind === "Page") admittedPages.set(result.value, bytes);
        finish(result);
      }
      return true;
    }
    const envelope = body(payload);
    const native = envelope.get(1) === "collection.read";
    if (!native && envelope.get(1) !== "navigation.read") return false;
    let result: Result;
    let page: Uint8Array | undefined;
    let request: CollectionRead | undefined;
    try {
      request = negotiated(session, readRequest(envelope.get(3)));
      if (native) request = inventoryRequest(request);
      const code = denied(session, request.collection_id, session.receiveScopes)
        ?? inspectionError(session, request, session.receiveScopes);
      const capture = (bytes: Uint8Array) => { page = bytes; };
      const params = record(envelope.get(3));
      const scopedList = request.collection_id === Id.THREAD_LIST && request.scope_params !== null;
      // CONNECT v10 asks for launch settings with the projects. A computer
      // that is not serving a phone refuses it with the scope it does not know.
      const launch = request.collection_id === Id.PROJECT_DIRS && request.scope_params instanceof Map
        && request.scope_params.get(1) === "roots";
      const delegated = connectOwnerRead(request);
      const target = delegated ? record(request.scope_params).get(3) : undefined;
      if (code) result = failure(code);
      else if (!native && (registeredProjection(request) || envelope.has(5))
        || [...params.keys()].some(k => k < 1 || k > (native && request?.known_range ? 9 : 8))) result = failure(E.ERR_INVALID_REQUEST);
      else if (delegated && (envelope.has(5) || !this.allowsGateway(session, target))) result = failure(E.ERR_SCOPE_DENIED);
      else if (delegated && request.known_rev && (session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) < 3) {
        result = failure(E.ERR_PROFILE_UNSUPPORTED);
      } else if (delegated && request.known_rev && request.cursor) result = failure(E.ERR_INVALID_REQUEST);
      else if (!scopedList && !launch && unsupportedInventoryScope(request)) result = failure(E.ERR_SCOPE_DENIED);
      else {
        if (launch) decodeValue(collections[Id.PROJECT_DIRS].scope, request.scope_params);
        if (scopedList) decodeValue(collections[Id.THREAD_LIST].scope, request.scope_params);
        if (native) nativeReads.add(request);
        const route = incomingRoute(session, envelope.get(5), inspection(request) ? 3n : collectionRule(request.collection_id)![0]);
        result = !route ? await read(request, signal, capture)
          : relay ? await relay(route, uint(envelope.get(2)), request, signal, capture)
          : failure(E.ERR_SCOPE_DENIED);
      }
      if (result.ok && "total_hint" in result.value && result.value.total_hint !== undefined
        && !validTotalHint(result.value.total_hint)) result = failure(E.ERR_INTERNAL);
      const revoked = denied(session, request.collection_id, session.receiveScopes)
        ?? inspectionError(session, request, session.receiveScopes);
      if (revoked) result = failure(revoked);
      else if (result.ok && delegated && !this.allowsGateway(session, target)) result = failure(E.ERR_SCOPE_DENIED);
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "number"
        && Object.hasOwn(wireRetryable, error.code) ? error.code as E : undefined;
      result = failure(code ?? (error instanceof SchemaError ? E.ERR_SCOPE_DENIED : request ? E.ERR_INTERNAL : E.ERR_INVALID_REQUEST));
    }
    if (result.ok) {
      const fullThreadList = request?.collection_id === Id.THREAD_LIST
        && request.scope_params instanceof Map && request.scope_params.get(2) === "full";
      const threadsVersion = session.profiles?.get(Pwf3ProfileId.THREADS_CORE) ?? 0;
      if (fullThreadList && threadsVersion < PWF3_SCHEDULED_RETURN_VERSION) {
        let changed = false;
        const downgradeRow = (item: DetCbor): DetCbor => {
          if (!(item instanceof Map) || !item.has(18)) return item;
          const entry = item.get(18);
          if (!(entry instanceof Map)) return item;
          const next = compatibleDesktopEntry(entry, threadsVersion);
          if (next === entry) return item;
          changed = true;
          const copy = new Map(item);
          copy.set(18, next);
          return copy;
        };
        if (result.value.kind === "Page") {
          const items = result.value.items.map(downgradeRow);
          if (changed) {
            result = { ok: true, value: { ...result.value, items } };
            page = undefined;
          }
        } else if (result.value.kind === "Delta") {
          const ops = result.value.ops.map(op => op.kind === "Insert" ? { ...op, item: downgradeRow(op.item) } : op);
          if (changed) result = { ok: true, value: { ...result.value, ops } };
        }
      }
      if (!page) page = admittedCollectionPage(result.value);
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
