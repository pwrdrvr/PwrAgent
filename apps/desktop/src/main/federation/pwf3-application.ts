import { PeerDirectoryPublisher } from "@pwragent/federation/pwf3-navigation/directory";
import { tcpClose, writeRealtime } from "@pwragent/federation/pwf3-streams/realtime-io";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationCapability, FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { LiveCollections } from "../app-server/pwf3-live-collections";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { federationEnvelopeCodec, type FederationGatewayConnection } from "./federation-transport";
import type { FederationServices } from "./federation-services";
import type { FederationPtyService } from "./federation-pty-service";
import type { CarrierConfig } from "./pwf3-carrier-host";
import { EnvelopeLink } from "./pwf3-envelope";
import { Pwf3NavigationBridge } from "./pwf3-navigation-bridge";
import type { ProductionPolicy } from "./pwf3-production-policy";

type Callbacks = Parameters<NonNullable<CarrierConfig["adaptClient"]>>[1];
type Tunnel = Awaited<ReturnType<FederationServices["openRaw"]>>;

interface Host {
  capabilities(peer: string, upstream: boolean): FederationCapability[] | undefined;
  connected(connection: FederationGatewayConnection): void;
  disconnected(connection: FederationGatewayConnection): void;
  directory(peer: string): FederationPeerSummary[];
  callbacks(peer: string): Callbacks;
  full(peer: string): boolean;
  permissions(): { remoteShells: boolean; portForwarding: boolean; filePush: boolean };
  services(): FederationServices;
  pty(): FederationPtyService | undefined;
}

function entry(peer: FederationPeerSummary) {
  return { peerId: peer.id, displayName: peer.label, domainProfiles: new Map<number, number>(),
    coreFeatures: 0n, statusFlags: peer.status === "connected" ? 1 : 0 };
}

export function bindApplication(policy: ProductionPolicy, carrier: CarrierConfig, host: Host) {
  const sessions = new Map<Session, {
    link: EnvelopeLink;
    navigation: Pwf3NavigationBridge;
    directory: PeerDirectoryPublisher;
    tunnels: Map<number, Tunnel>;
    terminals: Map<number, string>;
  }>();
  const get = (session: Session) => {
    const state = sessions.get(session);
    if (!state || session.signal.aborted) throw new Error("Inactive federation session");
    return state;
  };
  const removeRpc = policy.setPwf3RpcDelegate(async (frame, signal, session) => {
    const { link, navigation } = get(session);
    if (!await navigation.handle(frame, signal) && !await link.handle(frame, signal)) {
      throw new Error("Unregistered federation RPC");
    }
  });
  const removeEvents = policy.registerPwf3LaneHandler(3, async (frame, signal, session) => {
    await get(session).navigation.handle(frame, signal);
  });
  const streams = policy.attachStreams(async (session, event, signal) => {
    const { terminals, tunnels } = get(session);
    const peer = session.peer!;
    if (!host.full(peer)) throw new Error("Remote stream denied");
    const { streamId } = event;
    if (event.frameType === 1 || event.frameType === 2) {
      const id = terminals.get(streamId);
      const service = host.pty();
      if (!host.permissions().remoteShells || !id || !service) throw new Error("Terminal unavailable");
      if (event.frameType === 1) service.inputBytes(peer, id, event.bytes);
      else if ("cols" in event) service.resize(peer, { sessionId: id, cols: event.cols, rows: event.rows });
      return;
    }
    if (!host.permissions().portForwarding) throw new Error("Port forwarding disabled");
    const existing = tunnels.get(streamId);
    if (event.frameType === 3) {
      if (existing) throw new Error("Duplicate TCP stream");
      // TCP_OPEN names a live lease, never a caller-selected network host.
      const tunnel = await host.services().openRaw(peer, event.target, event.port);
      if (signal.aborted) return tunnel.close();
      tunnels.set(streamId, tunnel);
      const close = () => {
        tunnels.delete(streamId);
        tunnel.close();
      };
      signal.addEventListener("abort", close, { once: true });
      void writeRealtime(streamId, 4, tunnel.socket, async frame => {
        tunnel.check();
        if (!host.full(peer)) throw new Error("Access revoked");
        await session.sendStream(frame);
      }, signal).catch(close).finally(() => {
        signal.removeEventListener("abort", close);
        close();
        if (!signal.aborted) session.send(tcpClose(streamId));
      });
    } else if (existing) {
      existing.check();
      if (event.frameType === 5) existing.close();
      else await new Promise<void>((resolve, reject) =>
        existing.socket.write(event.bytes, error => error ? reject(error) : resolve()));
    } else throw new Error("Unknown TCP stream");
  }, session => async (size, _digest, offset) => {
    const allowed = () => host.full(session.peer!) && host.permissions().filePush;
    if (!allowed() || offset || size > 4 * 1024 * 1024) throw new Error("Blob transfer denied");
    const chunks: Buffer[] = [];
    return {
      prefix: Buffer.alloc(0),
      async append(bytes) { chunks.push(Buffer.from(bytes)); },
      async discard() { chunks.length = 0; },
      async commit(signal) {
        signal.throwIfAborted();
        const envelope = federationEnvelopeCodec.decodeEnvelope(Buffer.concat(chunks, size));
        if (!allowed() || envelope?.kind !== "blob_chunk") throw new Error("Invalid staged blob");
        get(session).link.deliver(envelope, size);
      },
    };
  });

  function attach(session: Session, callbacks?: Callbacks) {
    const peer = session.peer!;
    const capabilities = host.capabilities(peer, !!callbacks);
    if (!capabilities || session.signal.aborted) throw new Error("No authenticated application grant");
    const link = new EnvelopeLink(session, capabilities, callbacks ?? host.callbacks(peer), streams.blobs);
    const inventory = () => host.directory(peer).map(entry);
    const directory = new PeerDirectoryPublisher(BigInt(Date.now()));
    const owner = new LiveCollections({
      index: async signal => {
        signal.throwIfAborted();
        if (!host.full(peer) || !capabilities.includes("thread_navigation")) throw new Error("Navigation denied");
        return loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", reuseSettledLive: true });
      },
      peers: inventory,
      todos: async () => { throw new Error("Unsupported profile"); },
      dependencies: async () => { throw new Error("Unsupported profile"); },
    });
    const navigation = new Pwf3NavigationBridge(session, getDesktopNavigationQueryPool(), owner,
      () => session.allocateRpcId(), directory);
    sessions.set(session, { link, navigation, directory, tunnels: new Map(), terminals: new Map() });
    const connection = callbacks ? undefined : { ...link.client, peerId: peer };
    session.signal.addEventListener("abort", () => {
      sessions.delete(session);
      navigation.dispose();
      if (connection) host.disconnected(connection);
    }, { once: true });
    if (connection) {
      host.connected(connection);
      link.client.startReceiving();
    }
    for (const row of inventory()) directory.change(row);
    return link.client;
  }

  carrier.adaptClient = (session, callbacks) => attach(session, callbacks);
  carrier.ready = session => { if (!sessions.has(session)) attach(session); };
  return {
    update(peer: string, peers: FederationPeerSummary[]) {
      for (const [session, { directory }] of sessions) {
        if (session.peer !== peer) continue;
        const previous = directory.snapshot().peers;
        for (const row of peers) {
          const old = previous.get(row.id);
          const next = entry(row);
          if (old?.displayName !== next.displayName || old.statusFlags !== next.statusFlags) directory.change(next);
          previous.delete(row.id);
        }
        for (const id of previous.keys()) directory.change(id);
      }
    },
    dispose() {
      for (const session of sessions.keys()) session.close();
      streams.dispose();
      removeEvents();
      removeRpc();
      policy.approval = undefined;
    },
  };
}
