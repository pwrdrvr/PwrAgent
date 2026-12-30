import {
  PWF3_GIT_REVIEW_VERSION, Pwf3ConnectVersion, Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId,
  type DetCbor, type Pwf3IpcResult, type CollectionResponse,
} from "@pwragent/shared/contracts/pwf3";
import { phoneOperations, phoneRouteVersion } from "@pwragent/shared/contracts/pwf3-phone";
import type { NativeRoute } from "./native-rpc";
import { connectActionsVersion, connectGrants } from "./connect-route";
import type { Session } from "./session";

type SummaryReader = ((phone: Session, limit: number, cursor: Uint8Array | undefined,
  signal: AbortSignal, knownRev?: Uint8Array) => Promise<Pwf3IpcResult<CollectionResponse>>)
  & { readonly supportsKnownRev?: boolean; readonly historyWindow?: boolean };

// One attempt on this link with parameters the caller already validated. The
// session checks the reply against the same operation. Never retried here.
export type ThreadCall = (method: string, params: DetCbor, budget: number, signal: AbortSignal,
  route: NativeRoute) => Promise<Pwf3IpcResult<DetCbor>>;

/** What a phone may do on one owner, and the CONNECT version both legs share. */
export type OwnerThreads = {
  session: Session;
  grant: number;
  version: number;
  call: ThreadCall;
  /** Re-evaluate both grants without walking other links. Undefined
   * means membership or policy changed and requires full resolution. */
  currentGrant?: () => number | undefined;
};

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
// here reaches: every one directly connected to this gateway.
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
    for (const listener of this.summaryListeners) listener();
  }

  private readonly peers = new Set<Link>();
  private readonly byOwner = new Map<string, Set<Link>>();
  private readonly phones = new Set<Session>();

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
    const link: Link = { session, summaries: reader, threads,
      grant: () => {
        if (session.signal.aborted) return 0;
        const grants = BigInt(policy()) & session.receiveScopes & session.peerReceiveScopes;
        return Number((grants & 7n) | phoneOperations(grants, session.features ?? 0n, session.profiles));
      } };
    this.peers.add(link);
    const links = this.byOwner.get(identity) ?? new Set<Link>();
    this.byOwner.set(identity, links);
    links.add(link);
    session.signal.addEventListener("abort", () => {
      this.peers.delete(link);
      links.delete(link);
      if (!links.size) this.byOwner.delete(identity);
      this.refresh();
    }, { once: true });
    session.onConnectNarrowed(() => this.refresh());
    this.refresh();
  }

  summaryOwners(phone: Session) {
    if (!phone.authenticatedConnectIngress || !this.phones.has(phone)) return;
    return this.summaryLinks();
  }

  // A detached phone has no authority to discover readers or perform a
  // read. Return only the links it already had, and never a new one.
  remainingSummaryOwners(previous: ReadonlyMap<string, SummaryReader>) {
    const current = this.summaryLinks();
    return current && new Map([...previous].filter(([id, read]) => current.get(id) === read));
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
    if (!link) return 0;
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
    if (!links) return "offline";
    // Below capacity a unique eligible link is necessarily listed. Consult
    // the aggregate only if ambiguity or the 31-owner ceiling can remove it.
    // Cache identities only, never an authorization decision.
    if (links.size > 1 || this.byOwner.size > 31) {
      if (!this.summaryLinks()?.has(owner)) return "offline";
      if (links.size > 1) return "denied";
    }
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

  threadAccess(phone: Session) {
    const access = new Map<string, number>();
    const allowed = this.phoneGrant(phone);
    const listed = this.summaryLinks();
    if ((allowed & 3) === 3) for (const link of this.peers) {
      // The manage bit follows the phone's own pairing, which it already knows.
      const grant = this.threadGrant(link) & allowed & ~8;
      if (link.session.peer && listed?.has(link.session.peer) && (grant & 3) === 3) access.set(link.session.peer, grant);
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

  private summaryLinks() {
    const owners = new Map<string, SummaryReader>();
    const conflicts = new Set<string>();
    for (const link of this.peers) {
      const { peer: id } = link.session;
      if (!id || !link.summaries || !supported(link, 2) || (link.grant() & 3) !== 3) continue;
      // A computer that reconnects before its old link ends has two. Only
      // that identity is ambiguous, so only its rows are withheld.
      if (owners.has(id)) conflicts.add(id);
      else if (owners.size >= 31) return;
      else owners.set(id, link.summaries);
    }
    for (const id of conflicts) owners.delete(id);
    return owners;
  }
}
