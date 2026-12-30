import {
  WireErrorCode as E, Pwf3CollectionId,
  PWF3_GIT_REVIEW_VERSION, Pwf3ConnectVersion, Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId,
  type DetCbor, type Pwf3IpcResult, type CollectionResponse,
} from "@pwragent/shared/contracts/pwf3";
import { phoneOperations, phoneRouteVersion } from "@pwragent/shared/contracts/pwf3-phone";
import { decodeCollectionResponse } from "../pwf3/budget-encoder";
import { encodeCbor, failure } from "../pwf3/cbor";
import { requestMap, tuple } from "../pwf3-navigation/wire";
import type { NativeRoute } from "./native-rpc";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { route as routeSchema } from "@pwragent/shared/contracts/pwf3-registry";
import { connectActionsVersion, connectGrants, connectLeg } from "./connect-route";
import type { Session } from "./session";

export const dashboardRemoteSlots = 31;

export type SummaryReader = ((phone: Session, limit: number, cursor: Uint8Array | undefined,
  signal: AbortSignal, knownRev?: Uint8Array) => Promise<Pwf3IpcResult<CollectionResponse>>)
  & { readonly supportsKnownRev?: boolean; readonly historyWindow?: boolean };

// One attempt on this link with parameters the caller already validated. The
// session checks the reply against the same operation. Never retried here.
export type ThreadCall = (method: string, params: DetCbor, budget: number, signal: AbortSignal,
  route: NativeRoute) => Promise<Pwf3IpcResult<DetCbor>>;

/** What a phone may do on one owner, and the CONNECT version both legs share. */
export type OwnerThreads = {
  session: Session;
  via?: string;
  routeRevision?: string;
  /** Desktop legs only. A gateway service may negotiate independently of the viewer. */
  ownerVersion?: number;
  grant: number;
  version: number;
  call: ThreadCall;
  /** Re-evaluate both grants without walking other links. Undefined
   * means membership or policy changed and requires full resolution. */
  currentGrant?: () => number | undefined;
};

type Sibling = { via: string; version: number; revision: string; grant: number };
type Candidate = { link: Link; route: Sibling; grant: number };
type Verified = Candidate & { read: SummaryReader; picker?: AbortSignal };
type Probe = Candidate & { result: Promise<boolean | undefined>; withdrawn: boolean; picker?: AbortSignal };

type Link = {
  summaries?: SummaryReader;
  threads?: ThreadCall;
  session: Session;
  grant(): number;
};

function supported({ session: { profiles, features, role, peerRole } }: Link, version: number) {
  return (profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) >= version && !!profiles?.get(Pwf3ProfileId.NAVIGATION)
    && !!(features & Pwf3CoreFeature.CORE_NATIVE)
    && (role === Pwf3PeerRole.gateway || role === Pwf3PeerRole.dual)
    && (peerRole === Pwf3PeerRole.owner || peerRole === Pwf3PeerRole.dual);
}

// One instance per desktop runtime. It knows which computers a phone paired
// here reaches. A directory entry alone never becomes a phone route.
export class ConnectBridge {
  private readonly summaryListeners = new Set<() => void>();
  private generation = 0;

  onSummaryPolicyChanged(listener: () => void) {
    this.summaryListeners.add(listener);
    return () => { this.summaryListeners.delete(listener); };
  }

  /** A link, its grant or this gateway's policy changed. */
  refresh() {
    this.generation++;
    this.refreshSiblings();
    for (const listener of this.summaryListeners) listener();
  }

  // A competing claim can leave the preferred desktop route unchanged.
  refreshSiblings(changed?: ReadonlySet<string>) {
    // Drop retired identities even if the same route becomes eligible again
    // before the next phone call. Repeated scans retain at most one reader
    // per phone and currently eligible directory entry.
    for (const phone of this.phones) {
      const routes = this.verified.get(phone);
      if (routes) for (const [owner, route] of routes) {
        if ((!changed || changed.has(owner)) && (this.current(phone, owner, route) & route.grant) !== route.grant) routes.delete(owner);
      }
      const pending = this.probing.get(phone);
      if (pending) for (const [owner, probe] of pending) {
        if ((!changed || changed.has(owner)) && (this.current(phone, owner, probe) & probe.grant) !== probe.grant) probe.withdrawn = true;
      }
    }
  }

  private readonly peers = new Set<Link>();
  private ordered?: string[];
  private readonly byOwner = new Map<string, Set<Link>>();
  private readonly phones = new Set<Session>();
  private readonly verified = new WeakMap<Session, Map<string, Verified>>();
  private readonly probing = new WeakMap<Session, Map<string, Probe>>();
  private sibling?: (id: string) => Sibling | undefined;

  setSiblingRoute(resolve: ((id: string) => Sibling | undefined) | undefined) {
    this.sibling = resolve;
    this.refresh();
  }

  private candidate(phone: Session, owner: string) {
    if (this.byOwner.has(owner) || !phone.peer || !this.phoneGrant(phone)) return;
    const route = this.sibling?.(owner);
    if (!route || route.version < Pwf3ConnectVersion.phoneRelay) return;
    const links = this.byOwner.get(route.via);
    if (links?.size !== 1) return;
    const link = links.values().next().value!;
    if (!supported(link, Pwf3ConnectVersion.phoneRelay) || !link.threads
      || link.session.peerRole !== Pwf3PeerRole.dual) return;
    const grant = this.threadGrant(link) & this.phoneGrant(phone) & route.grant & 15;
    if ((grant & 3) === 3) return { link, route, grant };
  }

  private current(phone: Session, owner: string, prior: Pick<Verified, "link" | "route">) {
    const now = this.candidate(phone, owner);
    return now?.link === prior.link && now.route.revision === prior.route.revision
      && now.route.via === prior.route.via && now.route.version === prior.route.version ? now.grant : 0;
  }

  /** Probe one directory candidate, never a fan-out. A positive answer is
   * only a display ceiling. Every forwarded operation checks the owner again. */
  async discover(phone: Session, owner: string, incomplete?: () => void, picker?: AbortSignal) {
    phone.refresh();
    if (picker?.aborted) return false;
    if (this.byOwner.has(owner)) {
      this.verified.get(phone)?.delete(owner);
      return typeof this.ownerThreads(phone, owner) !== "string";
    }
    const pending = this.probing.get(phone) ?? new Map<string, Probe>();
    const prior = pending.get(owner);
    if (prior) {
      // Voice and the picker may share an in-flight probe. A successful
      // voice discovery must survive dismissal of the picker page.
      if (!picker) prior.picker = undefined;
      const result = await prior.result;
      if (result === undefined) incomplete?.();
      if (result && !picker) {
        const saved = this.verified.get(phone)?.get(owner);
        if (saved) saved.picker = undefined;
      }
      return result === true && !picker?.aborted;
    }
    const routes = this.verified.get(phone) ?? new Map<string, Verified>();
    const candidate = this.candidate(phone, owner);
    if (!candidate) {
      routes.delete(owner);
      return false;
    }
    if (pending.size >= 8) {
      incomplete?.();
      return false;
    }
    this.probing.set(phone, pending);
    this.verified.set(phone, routes);
    const { link, route, grant } = candidate;
    const check = async () => {
      const device = phone.peer!;
      const result = await link.threads!("connect.phoneGrant", new Map(), 5000, phone.signal, {
        destination: owner, path: [device, link.session.localId], delegatedCaller: "phone:" + device, effectiveScopeMask: BigInt(grant),
      });
      phone.refresh();
      if (probe.withdrawn) return false;
      if (probe.picker?.aborted) return;
      if (!result.ok) {
        if (result.error.code === E.ERR_OVERLOADED_BUSY || result.error.code === E.ERR_DEADLINE_EXCEEDED) return;
        return false;
      }
      if (!(result.value instanceof Map)) return false;
      const access = result.value.get(1);
      if (access !== 3 && access !== 7 && access !== 15) return false;
      const live = access & grant & this.current(phone, owner, candidate);
      if ((live & 3) !== 3) return false;
      const saved = routes.get(owner);
      if (saved && this.current(phone, owner, saved) && saved.grant === live) {
        if (!probe.picker) saved.picker = undefined;
        return true;
      }
      const read: SummaryReader = async (active, limit, cursor, signal, known_rev) => {
        if (active !== phone || routes.get(owner)?.read !== read) return failure(E.ERR_PEER_OFFLINE);
        const target = this.ownerThreads(active, owner);
        if (typeof target === "string" || target.session !== link.session) return failure(E.ERR_PEER_OFFLINE);
        const params = requestMap({ collection_id: Pwf3CollectionId.THREAD_LIST, page_limit: limit, cursor, known_rev,
          scope_params: tuple("connect-owner", "summary", owner, Buffer.from(device.slice(7), "base64url")) });
        const reply = await target.call("collection.read", params, 5000, signal, {
          destination: owner, path: [device, link.session.localId], delegatedCaller: "phone:" + device, effectiveScopeMask: 3n,
        });
        return reply.ok ? decodeCollectionResponse(encodeCbor(reply.value)) : reply;
      };
      const entry: Verified = { link, route, grant: live, read, picker: probe.picker };
      routes.set(owner, entry);
      entry.picker?.addEventListener("abort", () => {
        if (entry.picker && routes.get(owner) === entry) routes.delete(owner);
      }, { once: true });
      return true;
    };
    const probe: Probe = { ...candidate, picker, withdrawn: false, result: check().catch(() => undefined) };
    pending.set(owner, probe);
    const ok = await probe.result;
    pending.delete(owner);
    if (!ok && (ok === false || probe.withdrawn || !this.current(phone, owner, candidate))) routes.delete(owner);
    if (ok === undefined) incomplete?.();
    return ok === true && !picker?.aborted;
  }

  summaryReader(phone: Session, id: string) {
    if (!phone.authenticatedConnectIngress || !this.phones.has(phone)) return;
    const links = this.byOwner.get(id);
    if (links) {
      const link = links.values().next().value;
      return links.size === 1 && link && supported(link, 2) && (link.grant() & 3) === 3 ? link.summaries : undefined;
    }
    const saved = this.verified.get(phone)?.get(id);
    return saved && this.current(phone, id, saved) ? saved.read : undefined;
  }

  private relay(phone: Session, owner: string): OwnerThreads | "offline" {
    const routes = this.verified.get(phone);
    const saved = routes?.get(owner);
    if (!saved) return "offline";
    const { link, route } = saved;
    const currentGrant = () => routes?.get(owner) === saved ? saved.grant & this.current(phone, owner, saved) : 0;
    const grant = currentGrant();
    if ((grant & 3) !== 3) return "offline";
    const call: ThreadCall = async (method, params, budget, signal, target) => {
      phone.refresh();
      const mask = target.effectiveScopeMask;
      if (target.destination !== owner || target.path.length !== 2 || target.path[0] !== phone.peer
        || target.path[1] !== link.session.localId || target.delegatedCaller !== "phone:" + phone.peer
        || (BigInt(currentGrant()) & mask) !== mask
        || !connectLeg(link.session, false, method, params, encodeValue(routeSchema, target))) return failure(E.ERR_PEER_OFFLINE);
      const reply = await link.threads!(method, params, budget, AbortSignal.any([signal, phone.signal]), target);
      phone.refresh();
      if ((BigInt(currentGrant()) & mask) !== mask) return failure(E.ERR_PEER_DISCONNECTED);
      if (!reply.ok && reply.error.code === E.ERR_PEER_OFFLINE) routes?.delete(owner);
      return reply;
    };
    return { session: link.session, grant, call, currentGrant, via: route.via, routeRevision: route.revision,
      ownerVersion: Math.min(route.version, phoneRouteVersion(link.session.features, link.session.profiles)),
      version: Math.min(route.version, this.version(phone, link)) };
  }

  phone = (session: Session) => {
    if (!session.profiles?.has(Pwf3ProfileId.CONNECT) || session.signal.aborted) return;
    this.phones.add(session);
    session.onConnectNarrowed(() => this.refresh());
    session.signal.addEventListener("abort", () => { this.phones.delete(session); }, { once: true });
  };

  peer(session: Session, policy: () => number, summaries?: SummaryReader, threads?: ThreadCall) {
    // Bind once per link. The same callback can serve peers with different
    // profiles, and discovery must preserve reader identity across refreshes.
    const connectVersion = session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0;
    const reader = summaries && Object.assign((...args: Parameters<SummaryReader>) => summaries(...args), {
      supportsKnownRev: connectVersion >= 3,
      historyWindow: !!(session.features & Pwf3CoreFeature.CORE_HISTORY_WINDOW),
    });
    const identity = session.peer;
    if (!connectVersion || !identity || session.signal.aborted) return;
    for (const phone of this.phones) this.verified.get(phone)?.delete(identity);
    const link: Link = { session, summaries: reader, threads,
      grant: () => {
        if (session.signal.aborted) return 0;
        const grants = BigInt(policy()) & session.receiveScopes & session.peerReceiveScopes;
        return Number((grants & 7n) | phoneOperations(grants, session.features ?? 0n, session.profiles));
      } };
    this.peers.add(link);
    const links = this.byOwner.get(identity) ?? new Set<Link>();
    this.ordered = undefined;
    this.byOwner.set(identity, links);
    links.add(link);
    session.signal.addEventListener("abort", () => {
      this.peers.delete(link);
      for (const phone of this.phones) {
        const routes = this.verified.get(phone);
        if (routes) for (const [id, saved] of routes) if (saved.link === link) routes.delete(id);
      }
      links.delete(link);
      if (!links.size) {
        this.byOwner.delete(identity);
        this.ordered = undefined;
      }
      this.refresh();
    }, { once: true });
    session.onConnectNarrowed(() => this.refresh());
    this.refresh();
  }

  /** The signed viewer's retained map has 32 slots including its gateway.
   * The voice catalog is independent of this one wire projection. */
  listed(phone: Session, owner: string) {
    if (!phone.authenticatedConnectIngress || !this.phones.has(phone) || !this.byOwner.has(owner)) return false;
    if (this.byOwner.size <= dashboardRemoteSlots) return !!this.summaryReader(phone, owner);
    return this.summaryLinks(dashboardRemoteSlots).has(owner);
  }

  /** Authorize only the visible slots and one eligible overflow sentinel.
   * Voice and exact catalog reads do not use this projection. */
  dashboard(phone: Session) {
    if (!phone.authenticatedConnectIngress || !this.phones.has(phone)) return;
    const allowed = this.phoneGrant(phone);
    const access = new Map<string, number>();
    const owners = this.summaryLinks(dashboardRemoteSlots + 1, (id, link, current) => {
      const grant = this.threadGrant(link, current) & allowed & ~8;
      if ((grant & 3) === 3) access.set(id, grant);
    });
    const partial = owners.size > dashboardRemoteSlots;
    if (partial) owners.delete([...owners.keys()].at(-1)!);
    return { owners, access, partial };
  }

  summaryOwners(phone: Session) {
    if (!phone.authenticatedConnectIngress || !this.phones.has(phone)) return;
    return this.summaryLinks();
  }

  // A detached phone has no authority to discover readers or perform a
  // read. Return only the links it already had, and never a new one.
  remainingSummaryOwners(previous: ReadonlyMap<string, SummaryReader>) {
    return new Map([...previous].filter(([id, read]) => {
      const links = this.byOwner.get(id);
      if (links?.size !== 1) return false;
      const link = links.values().next().value!;
      return link.summaries === read && supported(link, 2) && (link.grant() & 3) === 3;
    }));
  }

  // What this phone may do on other owners. Pairing it with this gateway is
  // the operator's one approval, so its pairing grant applies to them too.
  private phoneGrant(phone: Session) {
    if (!phone.authenticatedConnectIngress || (phone.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) < Pwf3ConnectVersion.threads
      || phone.signal.aborted || !this.phones.has(phone)) return 0;
    return Number((phone.receiveScopes & 15n) | phoneOperations(phone.receiveScopes, phone.features ?? 0n, phone.profiles));
  }

  private threadGrant(link: Link, current?: number) {
    if (!link.threads || !link.summaries || !supported(link, Pwf3ConnectVersion.threads)) return 0;
    const grant = current ?? link.grant();
    if ((grant & 7) !== 7 && grant !== 3) return 0;
    return supported(link, connectActionsVersion) ? Number(connectGrants(BigInt(grant))) : grant & 7;
  }

  /** The CONNECT version a phone's calls to this owner can use, end to end. */
  ownerVersion(phone: Session, owner: string) {
    const link = this.byOwner.get(owner)?.values().next().value;
    if (!link) {
      const sibling = this.relay(phone, owner);
      return sibling === "offline" ? 0 : Math.min(sibling.version, Pwf3ConnectVersion.factoryFeed);
    }
    if (this.byOwner.get(owner)?.size !== 1) return 0;
    const version = this.version(phone, link);
    // The dashboard exposes one CONNECT revision and a Git service bit.
    // Keep ordinary Git available without advertising review on an older
    // owner link. The phone checks its own negotiated Git revision.
    if (version >= Pwf3ConnectVersion.review
      && (link.session.profiles?.get(Pwf3ProfileId.WORKSPACE_GIT) ?? 0) < PWF3_GIT_REVIEW_VERSION) {
      return Pwf3ConnectVersion.factoryFeed;
    }
    return version;
  }

  private version(phone: Session, { session }: Link) {
    const version = (active: Session) => phoneRouteVersion(active.features ?? 0n, active.profiles);
    return Math.min(version(phone), version(session));
  }

  // Resolve one owner's threads for a phone. An owner this phone's dashboard
  // cannot list looks disconnected, so an answer never confirms it exists.
  ownerThreads(phone: Session, owner: string): OwnerThreads | "denied" | "offline" {
    const allowed = this.phoneGrant(phone);
    if ((allowed & 3) !== 3) return "denied";
    const links = this.byOwner.get(owner);
    if (!links) return this.relay(phone, owner);
    if (links.size !== 1) return "offline";
    const link = links.values().next().value!;
    if (!link.summaries || !supported(link, 2)) return "offline";
    const current = link.grant();
    if ((current & 3) !== 3) return "offline";
    const grant = this.threadGrant(link, current) & allowed;
    if ((grant & 3) !== 3) return "denied";
    const generation = this.generation;
    return {
      session: link.session, grant, version: this.version(phone, link), call: link.threads!,
      currentGrant: () => {
        if (this.generation !== generation || link.session.signal.aborted) return;
        const current = this.threadGrant(link) & this.phoneGrant(phone);
        if (this.generation === generation) return current;
      },
    };
  }

  threadAccess(phone: Session, includeSiblings = false) {
    const access = new Map<string, number>();
    const allowed = this.phoneGrant(phone);
    const listed = this.summaryLinks();
    if ((allowed & 3) === 3) for (const link of this.peers) {
      // The manage bit follows the phone's own pairing, which it already knows.
      const grant = this.threadGrant(link) & allowed & ~8;
      if (link.session.peer && listed?.has(link.session.peer) && (grant & 3) === 3) access.set(link.session.peer, grant);
    }
    if (includeSiblings) for (const owner of this.verified.get(phone)?.keys() ?? []) {
      const relay = this.relay(phone, owner);
      if (relay !== "offline") access.set(owner, relay.grant & ~8);
    }
    return access;
  }

  // For this computer's own settings. Never send the result to a phone.
  contribution(owner: string): "none" | "update" | "access" | "list" | "open" {
    const link = this.byOwner.get(owner)?.values().next().value;
    if (!link) return "none";
    if (!link.summaries || !supported(link, 2)) return "update";
    if ((link.grant() & 3) !== 3) return "access";
    return this.threadGrant(link) ? "open" : "list";
  }

  private summaryLinks(limit = Infinity, selected?: (id: string, link: Link, grant: number) => void) {
    const owners = new Map<string, SummaryReader>();
    // Reconnecting the same owners must not exchange their dashboard slots.
    const ids = this.ordered ??= [...this.byOwner.keys()].sort();
    for (const id of ids) {
      const links = this.byOwner.get(id)!;
      // A reconnect may briefly leave two paths. Withhold only that identity,
      // even when the two links disagree about rights or protocol support.
      if (links.size !== 1) continue;
      const link = links.values().next().value!;
      if (!link.summaries || !supported(link, 2)) continue;
      const grant = link.grant();
      if ((grant & 3) !== 3) continue;
      if (owners.size < dashboardRemoteSlots) selected?.(id, link, grant);
      owners.set(id, link.summaries);
      if (owners.size >= limit) break;
    }
    return owners;
  }
}
