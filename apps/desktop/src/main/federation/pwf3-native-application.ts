import { FACTORY_ADMISSION_CALLER_SCOPE } from "@pwragent/shared/contracts/durable-turn-requests";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { NativeSubscriptionClient, type SubscriptionView } from "@pwragent/federation/pwf3-transport/native-subscriptions-client";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import type { ThreadCall } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, type Dispatch, type DomainRead, type Lookup } from "@pwragent/shared/contracts/pwf3-registry";
import { HistoryProjection, type CaptureHistory, type HistoryRequest } from "../app-server/pwf3-history-projection";
import type { WindowRequest } from "@pwragent/shared/contracts/pwf3-history-window";
import { searchProjection, type ConsumeHit, type SearchIndex, type SearchRequest } from "../app-server/pwf3-search-projection";
import { ConnectCalls } from "./connect-calls";
import { deviceCallerNamespace, threadAuthority } from "./pwf3-thread-authority";
import { DomainCommandRpc, type DomainServer } from "./pwf3-domain-command-rpc";
import type { OwnerSearchRequest } from "@pwragent/shared/contracts/pwf3-registry";
import { type ConsumeThread, HistorySearchRpc, supportsHistorySearch, type HistorySearchOwner } from "./pwf3-history-search-rpc";
import { StreamRelay, validPath, type Routing } from "./pwf3-stream-relay";

export interface NativeHost {
  routing?: Routing;
  full(peer: string): boolean;
  inheritedOrigin?(actor: string, via: string): string | undefined;
  capabilities(peer: string, upstream: boolean): FederationCapability[] | undefined;
  // Capture the cursor, immutable turn view and anchor index together. The
  // index must constrain project searches at the producer for this viewer.
  historySearch?(viewer: string): {
    capture: CaptureHistory; index: SearchIndex; threads?: HistorySearchOwner["threads"]; window?: HistorySearchOwner["window"];
  } | undefined;
  domain?: DomainServer["owner"];
  allowThreadManage?(peer: string): boolean;
  nativeScopes?(viewer: string, target: string, capabilities: FederationCapability[]): bigint;
}

export function supportsApplicationMethod(method: string) {
  return supportsHistorySearch(method) || method === "domain.read" || method === "command.dispatch"
    || method === "command.receipt" || method === "events.subscribe" || method === "thread.subscribe";
}

// Legacy capabilities can restrict a negotiated grant, never create one.
// Additional domain scopes need an explicit owner policy.
function scopes(caps: FederationCapability[]) {
  let mask = 0n;
  if (caps.includes("thread_navigation")) mask |= 1n | 16n;
  if (caps.includes("thread_detail")) mask |= 2n;
  if (caps.includes("turn_control")) mask |= 4n;
  if (caps.includes("remote_pty")) mask |= 64n;
  if (caps.includes("service_forward_v2")) mask |= 128n;
  if (caps.includes("file_pull")) mask |= 256n;
  if (caps.includes("turn_input_blobs") || caps.includes("file_push")) mask |= 512n;
  return mask;
}

type View<S, T> = Omit<SubscriptionView<S, T>, "caller" | "read"> & {
  read(signal: AbortSignal): ReturnType<SubscriptionView<S, T>["read"]>;
};

export function nativeApplication(host: NativeHost, peers: ReadonlyMap<string, Session>) {
  const routing = host.routing;
  const local = routing?.local ?? "";
  const checks = new Set<() => void>();
  const sessions = new WeakMap<Session, {
    upstream: boolean;
    domain: DomainCommandRpc;
    history: HistorySearchRpc;
    connect: ConnectCalls;
    owners: Map<string, { path: string[]; projection: HistorySearchOwner }>;
  }>();

  function next(target: string) {
    const hop = routing?.next(target);
    if (!routing || !hop || hop === local || routing.revoked(target) || routing.revoked(hop)
      || !host.full(target) || !host.full(hop)) return;
    const session = peers.get(hop);
    if (session && !session.signal.aborted) return session;
  }

  /**
   * Why a session no longer serves this target. A peer often moves to a better
   * path, such as a direct link that just opened, while its old link stays up.
   * Only lost trust is a refusal. The other codes let the viewer ask again.
   */
  function retiredCode(target: string) {
    const hop = routing?.next(target);
    if (!routing || routing.revoked(target) || !host.full(target) || (hop && (routing.revoked(hop) || !host.full(hop)))) return E.ERR_SCOPE_DENIED;
    return next(target) ? E.ERR_PEER_DISCONNECTED : E.ERR_PEER_OFFLINE;
  }

  function access(session: Session, path: readonly string[], target: string, reviewed = false) {
    const from = session.peer;
    const source = path[0];
    const state = sessions.get(session);
    if (!routing || !state || !from || !source || !session.peerRole || session.localId !== local
      || peers.get(from) !== session || session.signal.aborted || !validPath([...path], local, from, target)
      || routing.revoked(source) || routing.revoked(from) || routing.revoked(target)
      || !host.full(from) || !host.full(source)) return;
    const transit = path.length > 1;
    if (transit && session.peerRole !== PeerRole.gateway && session.peerRole !== PeerRole.dual) return;
    const direct = host.capabilities(from, state.upstream);
    if (!direct || (transit && !direct.includes("gateway_relay"))) return;
    const caps = transit ? routing.source(source, from) : direct;
    if (!caps) return;
    const onward = target === local ? undefined : next(target);
    if (target !== local && (!onward?.peer || path.includes(onward.peer) || path.length >= 8)) return;
    let mask = host.nativeScopes?.(source, target, caps) ?? scopes(caps);
    if (reviewed && host.allowThreadManage) {
      const manage = Pwf3GrantScope.SCOPE_THREAD_MANAGE;
      if (!(session.receiveScopes & manage) || (host.nativeScopes && !(mask & manage))
        || !host.allowThreadManage(from)
        || (source !== from && !host.allowThreadManage(source))) return;
      mask |= manage;
    }
    const grants = session.receiveScopes & mask;
    return { source, grants, caps, direct, onward, role: transit ? PeerRole.client : session.peerRole };
  }

  // Wire masks alone cannot express the desktop capabilities required
  // by these commands. Check both the original viewer and ingress peer
  // on every hop, including receipt lookup and subscription delivery.
  function permitsCommand(current: NonNullable<ReturnType<typeof access>>, command: Lookup) {
    if (command.tag === "thread.rename") {
      return [current.direct, current.caps].every(caps => caps.includes("turn_control") && caps.includes("thread_navigation"));
    }
    if (command.tag === "turn.start" && command.target.durableFiles) {
      return [current.direct, current.caps].every(caps => caps.includes("turn_control")
        && caps.includes("turn_input_blobs") && caps.includes("durable_turn_requests_v1"));
    }
    if (command.tag === "turn.start" && command.target.refusalReason) {
      return [current.direct, current.caps].every(caps => caps.includes("turn_control")
        && caps.includes("messaging_route"));
    }
    return true;
  }

  const server = new NativeSubscriptionServer({
    localId: local,
    authorize(session, path, target) {
      const current = access(session, path, target.owner);
      // events.subscribe validates command scopes with the receipt lookup schema.
      if (!current || (target.topic === "command" && !permitsCommand(current, target.scope as Lookup))) return;
      return { caller: current.source, grants: current.grants };
    },
    routes(target) {
      const session = next(target);
      return session ? [session] : [];
    },
  });

  function refresh() {
    // A restored route starts a new grant lifetime, even on the same
    // gateway session. A prior viewer's gap cursors must not survive it.
    const relayRefresh = { next: (peer: string) => routing?.next(peer), cache: new Map<string, string | undefined>(),
      checked: new Set<(skip?: Session) => void>() };
    for (const session of peers.values()) {
      StreamRelay.refresh(session, relayRefresh);
      const owners = sessions.get(session)?.owners;
      if (!owners) continue;
      for (const [source, { path }] of owners) {
        const live = access(session, path, local);
        if (!live || (live.grants & 3n) !== 3n) owners.delete(source);
      }
    }
    for (const check of checks) check();
    server.refresh();
  }

  function attach(session: Session, upstream: boolean) {
    const domain = new DomainCommandRpc(session, () => session.allocateRpcId());
    const connect = new ConnectCalls(session);
    sessions.set(session, { upstream, domain, connect, history: new HistorySearchRpc(session), owners: new Map() });
    server.ready(session);
    // Clients and relays watch their own links. Reserve the full traversal
    // for routing and policy changes, especially during mass disconnects.
    session.signal.addEventListener("abort", () => {
      domain.close();
      connect.close();
      sessions.delete(session);
    }, { once: true });
  }

  function owner(session: Session, path: string[]) {
    const viewer = path[0];
    const owners = sessions.get(session)!.owners;
    let value = owners.get(viewer);
    if (!value) {
      const projections = host.historySearch?.(viewer);
      if (!projections) return;
      value = {
        path,
        projection: { history: new HistoryProjection(projections.capture), window: projections.window,
          search: searchProjection(projections.index), threads: projections.threads },
      };
    }
    owners.delete(viewer);
    owners.set(viewer, value);
    if (owners.size > 16) owners.delete(owners.keys().next().value!);
    return value.projection;
  }

  async function handle(frame: Pwf3Frame, signal: AbortSignal, session: Session) {
    const { history, domain, connect } = sessions.get(session)!;
    if (frame.frameType !== 1) return connect.handle(frame) || await history.handle(frame, signal) || domain.handle(frame, signal, { local, authenticate: () => undefined });
    const request = body(frame.payload);
    const method = request.get(1);
    if (typeof method !== "string" || !supportsApplicationMethod(method)) return false;
    const invalidated = new AbortController();
    let authorized: (() => boolean) | undefined;
    // Losing the onward path does not refuse the viewer. Losing its grant does.
    let refusal = (): E => E.ERR_SCOPE_DENIED;
    let relay: Session | undefined;
    // When the next hop disappears, cancel queued output before the RPC
    // delegate rechecks the missing route and reports a policy failure.
    const disconnected = () => session.abortReply(frame.streamId, relay?.closeCode ?? E.ERR_PEER_DISCONNECTED);
    const watch = (link: Session) => {
      relay = link;
      link.signal.addEventListener("abort", disconnected, { once: true });
    };
    const check = () => {
      if (relay?.signal.aborted) disconnected();
      else if (authorized && !authorized() && !invalidated.signal.aborted) {
        invalidated.abort();
        session.abortReply(frame.streamId, refusal());
      }
    };
    const releaseIfUnsent = session.trackReply(frame.streamId, () => {
      relay?.signal.removeEventListener("abort", disconnected);
      checks.delete(check);
    });
    checks.add(check);
    try {
      if (!supportsHistorySearch(method)) {
        return await domain.handle(frame, signal, {
          local, owner: host.domain,
          authenticate(link, route, call) {
            const path = route?.path ?? [link.peer!];
            const target = route?.target ?? local;
            // Role notices refer to this session's enrolled peer only.
            if (call.method !== "domain.read" && (call.request.tag === "admin.membership" || call.request.tag === "admin.peerPolicy")
              && (target !== local || path.length !== 1 || path[0] !== link.peer)) return;
            const reviewed = call.method !== "domain.read" && call.request.tag === "todo.action";
            const current = access(link, path, target, reviewed);
            if (authorized && !authorized()) throw Object.assign(new Error("Route retired"), { code: refusal() });
            if (!current) return;
            function permitted(live: NonNullable<typeof current>) {
              return call.method === "domain.read" || permitsCommand(live, call.request);
            }
            if (!permitted(current)) return;
            const rechecking = authorized !== undefined;
            const { source, grants, role, onward } = current;
            const required = call.method === "command.receipt" ? grants & (route?.effectiveScopeMask ?? grants)
              : call.operation.requiredGrantScopes;
            authorized = () => {
              const live = access(link, path, target, reviewed);
              return !!live && permitted(live) && live.onward === onward && !(required & ~live.grants);
            };
            refusal = () => {
              if (target !== local && !next(target)) return retiredCode(target);
              const live = access(link, path, target, reviewed);
              return live && permitted(live) && live.onward !== onward && !(required & ~live.grants)
                ? E.ERR_PEER_DISCONNECTED : E.ERR_SCOPE_DENIED;
            };
            // Device IDs are key-bound by enrollment. Only a verified transit
            // path may attest a namespace on behalf of another origin.
            const callerNamespace = deviceCallerNamespace(source)
              ?? (path.length > 1 ? route?.delegatedCaller
                : call.method !== "domain.read" && call.request.tag === "turn.start" && call.request.target.factoryAdmission
                  && (grants & Pwf3GrantScope.SCOPE_FACTORY_OPERATE) ? FACTORY_ADMISSION_CALLER_SCOPE : undefined);
            const caller = { authenticatedOrigin: source, callerNamespace, grants, role };
            if (rechecking || onward || call.method === "domain.read") return caller;
            // The last hop can narrow a route grant, never restore an upstream bit.
            const effective = grants & (route?.effectiveScopeMask ?? grants);
            const dispatchGrants = call.method === "command.dispatch" ? required : 0n;
            const full = current.direct.includes("turn_control") && current.caps.includes("turn_control");
            const factory = callerNamespace === FACTORY_ADMISSION_CALLER_SCOPE
              && call.request.tag === "turn.start" && call.request.target.factoryAdmission;
            const authority = threadAuthority(link.peer, effective, {
              actor: source, fullThreadAccess: full,
              inheritedOrigin: host.inheritedOrigin?.(source, link.peer!),
              // Factory admission is a bounded operation by the peer itself.
              delegatedCaller: factory ? undefined : callerNamespace,
            });
            return {
              ...caller, threadAuthority: authority,
              currentAccess() {
                // Keep the exact ingress and never widen the admitted route.
                // The in-flight lookup pins all grants above. Later receipt reads
                // check the saved command's requirements against this live mask.
                const live = access(link, path, target, reviewed);
                if (!live || !permitted(live) || live.onward !== onward) return;
                const remaining = effective & live.grants;
                if (dispatchGrants & ~remaining) return;
                const lostThreadAccess = full && (effective & Pwf3GrantScope.SCOPE_THREAD_OPERATE)
                  && (!(remaining & Pwf3GrantScope.SCOPE_THREAD_OPERATE) || !live.direct.includes("turn_control"));
                return { caps: live.caps, grants: remaining, threadAuthority: lostThreadAccess ? undefined : authority };
              },
            };
          },
          next(target) {
            const link = next(target);
            if (link && authorized?.()) {
              watch(link);
              return sessions.get(link)?.domain;
            }
          },
        });
      }

      const resolve = (path: string[], target: string) => {
        const current = access(session, path, target);
        const allowed = (value: typeof current) => !!value && (value.grants & 3n) === 3n
          && (method === "thread.history" || method === "thread.window" || value.caps.includes("federated_search"));
        if (!current || !allowed(current)) return failure(E.ERR_SCOPE_DENIED);
        const { onward } = current;
        authorized = () => {
          const live = access(session, path, target);
          return allowed(live) && live?.onward === onward && (!onward || (onward.peerReceiveScopes & 3n) === 3n);
        };
        refusal = () => {
          if (target !== local && !next(target)) return retiredCode(target);
          const live = access(session, path, target);
          return allowed(live) && live?.onward !== onward ? E.ERR_PEER_DISCONNECTED : E.ERR_SCOPE_DENIED;
        };
        const binding = { authorized, refusal, invalidated: invalidated.signal };
        if (onward) {
          watch(onward);
          return { ok: true as const, value: { ...binding, next: sessions.get(onward)!.history } };
        }
        const projection = owner(session, path);
        return projection ? { ok: true as const, value: { ...binding, owner: projection } } : failure(E.ERR_PROFILE_UNSUPPORTED);
      };
      if (request.has(5)) return await history.handle(frame, signal, undefined, {
        local, resolve: route => resolve(route.path, route.target),
      });

      const result = resolve([session.peer!], local);
      const direct = result.ok && "owner" in result.value ? result.value.owner : undefined;
      const error = result.ok ? E.ERR_SCOPE_DENIED : result.error.code;
      return await history.handle(frame, signal, {
        history: {
          async read(input, abort) {
            if (!direct) return failure(error);
            const page = await direct.history.read(input, abort);
            check();
            return page;
          },
        },
        async window(input, abort) {
          if (!direct) return failure(error);
          if (!direct.window) return failure(E.ERR_PROFILE_UNSUPPORTED);
          const page = await direct.window(input, abort);
          check();
          return page;
        },
        async threads(input, abort, consume) {
          if (!direct) return failure(error);
          if (!direct.threads) return failure(E.ERR_PROFILE_UNSUPPORTED);
          const response = await direct.threads(input, abort, hit => {
            check();
            abort.throwIfAborted();
            return consume(hit);
          });
          check();
          return response;
        },
        async search(input, abort, consume) {
          if (!direct) return failure(error);
          const response = await direct.search(input, abort, hit => {
            check();
            abort.throwIfAborted();
            return consume(hit);
          });
          check();
          return response;
        },
      });
    } finally {
      releaseIfUnsent();
    }
  }

  function client(peer: string) {
    const session = next(peer);
    if (!session) return;
    const { history, domain } = sessions.get(session)!;
    const route = session.peer === peer ? undefined : { target: peer, path: [local] };
    const allowed = () => next(peer) === session;
    const guard = async <T>(signal: AbortSignal, read: (active: AbortSignal) => Promise<Pwf3IpcResult<T>>) => {
      if (session.signal.aborted) return failure(session.closeCode ?? E.ERR_PEER_DISCONNECTED);
      if (!allowed()) return failure(retiredCode(peer));
      const task = new AbortController();
      // The RPC owns transport closure, including the retryable outcome
      // when a command was accepted but its receipt never arrived.
      let retired: E | undefined;
      const check = () => {
        if (session.signal.aborted || task.signal.aborted || allowed()) return;
        // Discard the old reply. Only a live replacement permits another read,
        // or dispatch recovery through a separately authorized receipt lookup.
        retired = retiredCode(peer);
        task.abort();
      };
      checks.add(check);
      try {
        const result = await read(AbortSignal.any([signal, task.signal]));
        if (!task.signal.aborted && session.signal.aborted) {
          return result.ok ? failure(session.closeCode ?? E.ERR_PEER_DISCONNECTED) : result;
        }
        check();
        return retired === undefined ? result : failure(retired);
      } finally {
        checks.delete(check);
      }
    };
    return {
      history: {
        window: (request: WindowRequest, budget: number, signal: AbortSignal) =>
          guard(signal, active => history.window(request, budget, active, route)),
        read: (request: HistoryRequest, budget: number, signal: AbortSignal) =>
          guard(signal, active => history.read(request, budget, active, route)),
        readTurnAssistantReply: (request: Parameters<typeof history.readTurnAssistantReply>[0], budget: number, signal: AbortSignal) =>
          guard(signal, active => history.readTurnAssistantReply(request, budget, active, route)),
        callThreads: (request: OwnerSearchRequest, budget: number, signal: AbortSignal, consume: ConsumeThread) =>
          guard(signal, active => history.callThreads(request, budget, active, hit => {
            if (!allowed()) throw Object.assign(new Error("Route retired"), { code: E.ERR_SCOPE_DENIED });
            return consume(hit);
          }, route)),
        callStream: (request: SearchRequest, budget: number, signal: AbortSignal, consume: ConsumeHit) =>
          guard(signal, active => history.callStream(request, budget, active, hit => {
            if (!allowed()) throw Object.assign(new Error("Route retired"), { code: E.ERR_SCOPE_DENIED });
            return consume(hit);
          }, route)),
      },
      domain: {
        read: <Q extends DomainRead>(request: Q, budget: number, signal: AbortSignal) =>
          guard(signal, active => domain.read(request, budget, active, route)),
        dispatch: (request: Dispatch, budget: number, signal: AbortSignal) =>
          guard(signal, active => domain.dispatch(request, budget, active, route)),
        receipt: (request: Lookup, budget: number, signal: AbortSignal) =>
          guard(signal, active => domain.receipt(request, budget, active, route)),
      },
    };
  }

  // Connect attests the original phone itself, so its calls skip the
  // peer-identity checks in client().
  function threads(session: Session): ThreadCall {
    return async (...args) => sessions.get(session)?.connect.call(...args)
      ?? failure(session.closeCode ?? E.ERR_PEER_DISCONNECTED);
  }

  function create<S, T>(view: View<S, T>) {
    const owner = view.owner;
    let session: Session | undefined;
    const suspend = () => {
      checks.delete(check);
      session?.signal.removeEventListener("abort", check);
      session = undefined;
      client.suspend();
    };
    const failed = (error: unknown) => {
      suspend();
      view.failed(error);
    };
    const check = () => {
      if (session?.signal.aborted) failed(session.closeCode ?? E.ERR_PEER_DISCONNECTED);
      else if (session && next(owner) !== session) failed(retiredCode(owner));
    };
    const client = new NativeSubscriptionClient<S, T>({
      ...view, caller: local, failed,
      async read(link, signal) {
        const snapshot = await view.read(signal);
        if (next(owner) !== link) throw retiredCode(owner);
        return snapshot;
      },
      apply(state, batch) {
        check();
        return session ? view.apply(state, batch) : state;
      },
    });
    return {
      get current() { return client.current; },
      get cursor() { return client.cursor; },
      suspend,
      async resume() {
        suspend();
        session = next(owner);
        if (!session) return failed(E.ERR_PEER_OFFLINE);
        checks.add(check);
        session.signal.addEventListener("abort", check, { once: true });
        await client.resume(session);
      },
    };
  }

  return {
    attach, refresh, handle, threads, events: server.handle,
    async admitStart(session: Session, params: import("@pwragent/shared/contracts/pwf3").DetCbor) {
      const reply = await sessions.get(session)?.connect.call("connect.admitStart", params, 5000, AbortSignal.timeout(5000));
      return reply?.ok === true && reply.value === true;
    },
    history: (peer: string) => client(peer)?.history,
    domain: (peer: string) => client(peer)?.domain,
    subscriptions: { register: server.register.bind(server), create },
  };
}
