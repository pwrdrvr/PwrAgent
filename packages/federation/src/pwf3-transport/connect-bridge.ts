import {
  Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId, type Pwf3IpcResult, type CollectionResponse,
} from "@pwragent/shared/contracts/pwf3";
import type { CollectionRoute } from "../pwf3-navigation/rpc";
import type { Session } from "./session";

type SummaryReader = ((phone: Session, limit: number, cursor: Uint8Array | undefined,
  signal: AbortSignal, knownRev?: Uint8Array) => Promise<Pwf3IpcResult<CollectionResponse>>)
  & { readonly supportsKnownRev?: boolean };

// One typed attempt on this link's own RPC clients. Never retried here.
export type ThreadCall = (method: "thread.history" | "command.dispatch" | "command.receipt", request: unknown,
  budget: number, signal: AbortSignal, route: CollectionRoute) => Promise<Pwf3IpcResult<unknown>>;

export type OwnerThreads = { session: Session; grant: number; call: ThreadCall };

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

  onSummaryPolicyChanged(listener: () => void) {
    this.summaryListeners.add(listener);
    return () => { this.summaryListeners.delete(listener); };
  }

  /** A link, its grant or this gateway's policy changed. */
  refresh() {
    for (const listener of this.summaryListeners) listener();
  }

  private readonly peers = new Set<Link>();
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
    });
    if (!connectVersion || session.signal.aborted) return;
    const link: Link = { session, summaries: reader, threads,
      grant: () => session.signal.aborted ? 0 : policy() & Number(session.receiveScopes & session.peerReceiveScopes & 7n) };
    this.peers.add(link);
    session.signal.addEventListener("abort", () => {
      this.peers.delete(link);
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
  // read. It may retain its epoch only while the original links still match.
  retainsSummaryOwners(previous: ReadonlyMap<string, SummaryReader>) {
    const current = this.summaryLinks();
    if (!current || current.size !== previous.size) return false;
    for (const [id, read] of previous) if (current.get(id) !== read) return false;
    return true;
  }

  // What this phone may do on other owners. Pairing it with this gateway is
  // the operator's one approval, so its pairing grant applies to them too.
  private phoneGrant(phone: Session) {
    if (!phone.authenticatedConnectIngress || (phone.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) < 5
      || phone.signal.aborted || !this.phones.has(phone)) return 0;
    return Number(phone.receiveScopes & 7n);
  }

  private threadGrant(link: Link) {
    if (!link.threads || !link.summaries || !supported(link, 5)) return 0;
    const grant = link.grant();
    return grant === 7 || grant === 3 ? grant : 0;
  }

  // Resolve one owner's threads for a phone. An owner this phone's dashboard
  // cannot list looks disconnected, so an answer never confirms it exists.
  ownerThreads(phone: Session, owner: string): OwnerThreads | "denied" | "offline" {
    const allowed = this.phoneGrant(phone);
    if ((allowed & 3) !== 3) return "denied";
    const links = [...this.peers].filter(link => link.session.peer === owner);
    if (!links.length || !this.summaryLinks()?.has(owner)) return "offline";
    const link = links[0]!;
    const grant = links.length === 1 ? this.threadGrant(link) & allowed : 0;
    if ((grant & 3) !== 3) return "denied";
    return { session: link.session, grant, call: link.threads! };
  }

  threadAccess(phone: Session) {
    const access = new Map<string, number>();
    const allowed = this.phoneGrant(phone);
    if ((allowed & 3) === 3) for (const link of this.peers) {
      const grant = this.threadGrant(link) & allowed;
      if (link.session.peer && (grant & 3) === 3) access.set(link.session.peer, grant);
    }
    return access;
  }

  // For this computer's own settings. Never send the result to a phone.
  contribution(owner: string): "none" | "update" | "access" | "list" | "open" {
    const link = [...this.peers].find(entry => entry.session.peer === owner);
    if (!link) return "none";
    if (!link.summaries || !supported(link, 2)) return "update";
    if ((link.grant() & 3) !== 3) return "access";
    return this.threadGrant(link) ? "open" : "list";
  }

  private summaryLinks() {
    const owners = new Map<string, SummaryReader>();
    for (const link of this.peers) {
      const { peer: id } = link.session;
      if (!id || !link.summaries || !supported(link, 2) || (link.grant() & 3) !== 3) continue;
      if (owners.has(id) || owners.size >= 31) return;
      owners.set(id, link.summaries);
    }
    return owners;
  }
}
