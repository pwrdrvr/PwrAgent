import {
  Pwf3CoreFeature, Pwf3FrameType, Pwf3PeerRole, Pwf3ProfileId, type Pwf3IpcResult, type CollectionResponse,
} from "@pwragent/shared/contracts/pwf3";
import type { Pwf3Frame } from "../pwf3/codec";
import type { CollectionRoute } from "../pwf3-navigation/rpc";
import { assemble, pack, unpackPacket, writeRecord, type Offer, type Packet } from "./connect-channel";
import { Session, type Options } from "./session";

type Local = {
  offer(): Offer | undefined;
  owner: Options;
  forward(peer: string): boolean;
  // Whether this phone may open other owners' threads through this gateway.
  // Separate from forward: a private circuit needs that owner's own pairing.
  open?(peer: string): boolean;
};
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
  offered?: Offer;
  last?: string;
  next: number;
  received: number;
  incoming: Map<number, { session: Session; receive: ReturnType<typeof assemble> }>;
  outgoing: Map<number, Circuit>;
};
type Circuit = { phone: Link; owner: Link; upstream: number; downstream: number; grant: number };

function frame(packet: Packet): Pwf3Frame {
  return { lane: 4, frameType: Pwf3FrameType.RealtimeIo.CONNECT, flags: 0, streamId: 1, payload: pack(packet) };
}

function send(link: Link, packet: Packet) {
  if (!link.session.signal.aborted) link.session.send(frame(packet));
}

// Session.deliver returns inbound credit only after the next link writes.
// A failed destination retires this circuit, never the unrelated source link.
function forward(link: Link, packet: Packet, circuit: Circuit) {
  return link.session.sendStream(frame(packet)).catch(() => end(circuit));
}

function end(circuit: Circuit) {
  const { phone, owner, upstream, downstream } = circuit;
  if (!phone.outgoing.delete(upstream)) return;
  owner.outgoing.delete(downstream);
  send(phone, { kind: 6, channel: upstream });
  send(owner, { kind: 4, channel: downstream });
}

function supported({ session: { profiles, features, role, peerRole } }: Link, version: number) {
  return (profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) >= version && !!profiles?.get(Pwf3ProfileId.NAVIGATION)
    && !!(features & Pwf3CoreFeature.CORE_NATIVE)
    && (role === Pwf3PeerRole.gateway || role === Pwf3PeerRole.dual)
    && (peerRole === Pwf3PeerRole.owner || peerRole === Pwf3PeerRole.dual);
}

// One instance per desktop runtime. Only a phone ingress can request
// forwarding. A peer can terminate a circuit locally but never transit it.
export class ConnectBridge {
  private readonly summaryListeners = new Set<() => void>();

  onSummaryPolicyChanged(listener: () => void) {
    this.summaryListeners.add(listener);
    return () => { this.summaryListeners.delete(listener); };
  }

  private checkSummaries() {
    for (const listener of this.summaryListeners) listener();
  }

  private peers = new Set<Link>();
  private phones = new Set<Link>();
  private local?: Local;

  activate(local: Local, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.local) throw new Error("Connect already active");
    this.local = local;
    signal.addEventListener("abort", () => {
      this.local = undefined;
      this.refresh();
    }, { once: true });
    this.refresh();
  }

  phone = (session: Session) => {
    const mask = (session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) >= 4 ? 15n : 7n;
    this.bind(session, this.phones, () => this.local?.forward(session.peer!) ? Number(session.receiveScopes & mask) : 0);
  };

  peer(session: Session, policy: () => number, summaries?: SummaryReader, threads?: ThreadCall) {
    // Bind once per link. The same callback can serve peers with different
    // profiles, and discovery must preserve reader identity across refreshes.
    const connectVersion = session.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0;
    const reader = summaries && Object.assign((...args: Parameters<SummaryReader>) => summaries(...args), {
      supportsKnownRev: connectVersion >= 3,
    });
    const mask = connectVersion >= 4 ? 15n : 7n;
    this.bind(session, this.peers, () => policy() & Number(session.receiveScopes & session.peerReceiveScopes & mask), reader, threads);
  }

  // Federation summaries use the authenticated peer link. Private offers
  // and the forwarding flag are exclusively for opaque Lane 4 circuits.
  summaryOwners(phone: Session) {
    if (!phone.authenticatedConnectIngress || ![...this.phones].some(link => link.session === phone)) return;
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

  // What the operator allowed this phone to do on other owners. Consent given
  // for private circuits alone, before CONNECT v5, does not extend to it.
  private consent(phone: Session) {
    if (!phone.authenticatedConnectIngress || (phone.profiles?.get(Pwf3ProfileId.CONNECT) ?? 0) < 5
      || phone.signal.aborted || ![...this.phones].some(link => link.session === phone)
      || !this.local?.open?.(phone.peer!)) return 0;
    return Number(phone.receiveScopes & 7n);
  }

  private threadGrant(link: Link) {
    if (!link.threads || !link.summaries || !supported(link, 5)) return 0;
    const grant = link.grant() & 7;
    return grant === 7 || grant === 3 ? grant : 0;
  }

  // Resolve one owner's threads for a phone. An owner this phone's dashboard
  // cannot list looks disconnected, so an answer never confirms it exists.
  ownerThreads(phone: Session, owner: string): OwnerThreads | "denied" | "offline" {
    const consent = this.consent(phone);
    if ((consent & 3) !== 3) return "denied";
    const links = [...this.peers].filter(link => link.session.peer === owner);
    if (!links.length || !this.summaryLinks()?.has(owner)) return "offline";
    const link = links[0]!;
    const grant = links.length === 1 ? this.threadGrant(link) & consent : 0;
    if ((grant & 3) !== 3) return "denied";
    return { session: link.session, grant, call: link.threads! };
  }

  threadAccess(phone: Session) {
    const access = new Map<string, number>();
    const consent = this.consent(phone);
    if ((consent & 3) === 3) for (const link of this.peers) {
      const grant = this.threadGrant(link) & consent;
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

  private bind(session: Session, links: Set<Link>, policy: () => number, summaries?: SummaryReader, threads?: ThreadCall) {
    if (!session.profiles?.has(Pwf3ProfileId.CONNECT) || session.signal.aborted) return;
    const link: Link = {
      session, summaries, threads, next: 0, received: 0, incoming: new Map(), outgoing: new Map(),
      grant: () => session.signal.aborted ? 0 : policy(),
    };
    links.add(link);
    session.signal.addEventListener("abort", () => {
      links.delete(link);
      if (summaries) this.checkSummaries();
      for (const circuit of link.outgoing.values()) end(circuit);
      for (const entry of link.incoming.values()) entry.session.close();
      this.publish();
    }, { once: true });
    session.bindConnect(frame => {
      try {
        const packet = unpackPacket(frame.payload);
        return links === this.phones ? this.fromPhone(link, packet) : this.fromPeer(link, packet);
      } catch { session.close(); }
    }, () => this.refresh());
    if (links === this.phones) this.publish([link]);
    else this.advertise(link, this.local?.offer());
    if (summaries) this.checkSummaries();
  }

  private available(phone: Link, owner: Link) {
    const mask = phone.grant() & owner.grant() & (owner.offered?.grant ?? 0);
    return mask === 15 || mask === 7 || mask === 3 ? mask : 0;
  }

  private publish(phones: Iterable<Link> = this.phones) {
    for (const phone of phones) {
      const offers: Offer[] = [];
      if (phone.grant()) for (const link of this.peers) {
        if (!link.offered) continue;
        const grant = this.available(phone, link);
        if (grant) offers.push({ ...link.offered, grant });
        if (offers.length === 32) break;
      }
      for (const circuit of phone.outgoing.values()) {
        if ((this.available(phone, circuit.owner) & circuit.grant) !== circuit.grant) end(circuit);
      }
      const signature = JSON.stringify(offers);
      if (phone.last !== signature) {
        phone.last = signature;
        send(phone, { kind: 1, offers });
      }
    }
  }

  private advertise(peer: Link, offer: Offer | undefined) {
    const grant = offer ? peer.grant() & offer.grant : 0;
    const offers: Offer[] = offer && (grant === 15 || grant === 7 || grant === 3) ? [{ ...offer, grant }] : [];
    for (const { session } of peer.incoming.values()) {
      if (!offers.length || (Number(session.receiveScopes) & ~grant)) session.close();
      else session.refresh();
    }
    const signature = JSON.stringify(offers);
    if (signature !== peer.last) {
      if (offers.length || peer.last) send(peer, { kind: 1, offers });
      peer.last = signature;
    }
  }

  refresh() {
    this.checkSummaries();
    const offer = this.local?.offer();
    for (const peer of this.peers) this.advertise(peer, offer);
    this.publish();
  }

  private fromPhone(phone: Link, packet: Packet) {
    if (packet.kind === 1 || packet.kind > 4) throw new Error("Unexpected phone packet");
    const { channel } = packet;
    if (packet.kind === 2) {
      if (channel <= phone.received) throw new Error("Reused phone channel");
      phone.received = channel;
      const matches = [...this.peers].filter(peer => peer.offered?.id === packet.id && peer.offered.key === packet.key);
      const owner = matches[0];
      const grant = owner && (packet.grant & this.available(phone, owner));
      if ((grant !== 3 && grant !== 7 && grant !== 15) || matches.length !== 1 || phone.outgoing.size >= 32 || owner.outgoing.size >= 64) {
        return send(phone, { kind: 6, channel });
      }
      const downstream = ++owner.next;
      const circuit = { owner, phone, upstream: channel, downstream, grant };
      owner.outgoing.set(downstream, circuit);
      phone.outgoing.set(channel, circuit);
      return forward(owner, { ...packet, channel: downstream, grant }, circuit);
    }
    const circuit = phone.outgoing.get(channel);
    if (!circuit) return;
    if (packet.kind !== 3 || (this.available(phone, circuit.owner) & circuit.grant) !== circuit.grant) return end(circuit);
    return forward(circuit.owner, { ...packet, channel: circuit.downstream }, circuit);
  }

  private fromPeer(peer: Link, packet: Packet) {
    if (packet.kind === 1) {
      if (packet.offers.length > 1) throw new Error("Transit is not supported");
      const next = packet.offers[0];
      if (peer.offered?.id !== next?.id || peer.offered?.key !== next?.key) {
        for (const circuit of peer.outgoing.values()) end(circuit);
      }
      peer.offered = next;
      return this.publish();
    }
    const { channel } = packet;
    if (packet.kind === 5 || packet.kind === 6) {
      const circuit = peer.outgoing.get(channel);
      if (!circuit) return;
      if (packet.kind === 6 || (this.available(circuit.phone, peer) & circuit.grant) !== circuit.grant) return end(circuit);
      return forward(circuit.phone, { ...packet, channel: circuit.upstream }, circuit);
    }
    if (packet.kind === 2) return this.accept(peer, packet);
    const entry = peer.incoming.get(channel);
    if (!entry) return;
    if (packet.kind === 4 || (peer.grant() & 3) !== 3 || !this.local?.offer()) return entry.session.close();
    try { entry.receive(packet.bytes, packet.more); } catch { entry.session.close(); }
  }

  private accept(peer: Link, packet: Extract<Packet, { kind: 2 }>) {
    const { channel } = packet;
    if (channel <= peer.received) throw new Error("Reused peer channel");
    peer.received = channel;
    const local = this.local;
    const offer = local?.offer();
    const grant = packet.grant & peer.grant();
    if (!local || !offer || offer.id !== packet.id || offer.key !== packet.key || (grant & 3) !== 3
      || peer.incoming.size >= 64) return send(peer, { kind: 6, channel });
    const session = new Session({
      write(bytes, done) {
        // Only one fragment per nested writer may wait in the outer mux.
        const fragments: Packet[] = [];
        writeRecord(value => fragments.push(value), 5, channel, bytes);
        const write = async () => {
          for (const packet of fragments) {
            if (session.signal.aborted) return;
            await peer.session.sendStream(frame(packet));
          }
          done();
        };
        void write().catch(() => session.close());
      },
      pause() { session.close(); }, resume() {},
      close() {
        peer.incoming.delete(channel);
        send(peer, { kind: 6, channel });
      },
    }, {
      ...local.owner,
      // Keep the signed negotiation ceiling constant. Narrow at pin admission.
      pins: () => local.owner.pins().map(pin => ({ ...pin, scopes: pin.scopes & BigInt(grant & peer.grant()) })),
    });
    peer.incoming.set(channel, { session, receive: assemble(bytes => session.receive(Buffer.from(bytes))) });
  }
}
