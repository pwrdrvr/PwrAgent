import { PeerDirectoryPublisher } from "@pwragent/federation/pwf3-navigation/directory";
import { resize, tcpClose, tcpOpen, writeRealtime } from "@pwragent/federation/pwf3-streams/realtime-io";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationBlobChunkEnvelope, FederationCapability, FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { LiveCollections } from "../app-server/pwf3-live-collections";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { federationEnvelopeCodec, type FederationGatewayConnection } from "./federation-transport";
import type { FederationServices } from "./federation-services";
import type { FederationPtyService, FederationPtyOpenRequest, FederationRemotePtyOperations } from "./federation-pty-service";
import type { CarrierConfig } from "./pwf3-carrier-host";
import { EnvelopeLink } from "./pwf3-envelope";
import { Pwf3NavigationBridge } from "./pwf3-navigation-bridge";
import { ThreadOrigins } from "./pwf3-thread-origins";
import type { ProductionPolicy } from "./pwf3-production-policy";

type Callbacks = Parameters<NonNullable<CarrierConfig["adaptClient"]>>[1];
type Tunnel = Awaited<ReturnType<FederationServices["openRaw"]>>;

interface Host {
  originRoot: string;
  capabilities(peer: string, upstream: boolean): FederationCapability[] | undefined;
  commit(peer: string, envelope: FederationBlobChunkEnvelope): Promise<void>;
  connected(connection: FederationGatewayConnection): void;
  disconnected(connection: FederationGatewayConnection): void;
  directory(peer: string): FederationPeerSummary[];
  callbacks(peer: string): Callbacks;
  full(peer: string): boolean;
  permissions(): { remoteShells: boolean; portForwarding: boolean; filePush: boolean };
  services(): FederationServices;
  pty(): FederationPtyService | undefined;
  output(peer: string, id: string, seq: number, bytes: Uint8Array): void;
}

function entry(peer: FederationPeerSummary) {
  return { peerId: peer.id, displayName: peer.label, domainProfiles: new Map<number, number>(),
    coreFeatures: 0n, statusFlags: peer.status === "connected" ? 1 : 0 };
}

export function bindApplication(policy: ProductionPolicy, carrier: CarrierConfig, host: Host) {
  const origins = new ThreadOrigins(host.originRoot);
  const byPeer = new Map<string, Session>();
  type Output = { id?: string; seq: number; queued: Uint8Array[]; size: number };
  const sessions = new Map<Session, {
    link: EnvelopeLink;
    legacy: boolean;
    navigation: Pwf3NavigationBridge;
    directory: PeerDirectoryPublisher;
    tunnels: Map<number, Tunnel>;
    receivers: Map<number, (bytes: Buffer) => void>;
    terminals: Map<number, string>;
    outputs: Map<number, Output>;
    upstream: boolean;
  }>();
  const get = (session: Session) => {
    const state = sessions.get(session);
    if (!state || session.signal.aborted) throw new Error("Inactive federation session");
    return state;
  };
  const removeRpc = policy.setPwf3RpcDelegate(async (frame, signal, session) => {
    const { link, navigation, legacy } = get(session);
    if (!await navigation.handle(frame, signal) && (!legacy || !await link.handle(frame, signal))) {
      throw new Error("Unregistered federation RPC");
    }
  });
  const removeEvents = policy.registerPwf3LaneHandler(3, async (frame, signal, session) => {
    await get(session).navigation.handle(frame, signal);
  });
  const streams = policy.attachStreams(async (session, event, signal) => {
    const { terminals, tunnels } = get(session);
    const peer = session.peer!;
    if (!get(session).legacy || !host.full(peer)) throw new Error("Remote stream denied");
    const { streamId } = event;
    if (event.frameType === 1 || event.frameType === 2) {
      const output = get(session).outputs.get(streamId);
      if (output && event.frameType === 1) {
        if (output.id) host.output(peer, output.id, ++output.seq, event.bytes);
        else {
          if ((output.size += event.bytes.length) > 1024 * 1024 || output.queued.length >= 4096) {
            throw new Error("Terminal startup queue full");
          }
          output.queued.push(event.bytes);
        }
        return;
      }
      const id = terminals.get(streamId);
      const service = host.pty();
      if (!host.permissions().remoteShells || !id || !service) throw new Error("Terminal unavailable");
      if (event.frameType === 1) service.inputBytes(peer, id, event.bytes);
      else if ("cols" in event) service.resize(peer, { sessionId: id, cols: event.cols, rows: event.rows });
      return;
    }
    if (!host.permissions().portForwarding) throw new Error("Port forwarding disabled");
    const receivers = get(session).receivers;
    const receiver = receivers.get(streamId);
    if (receiver && event.frameType === 4) return receiver(Buffer.from(event.bytes));
    if (event.frameType === 5 && receivers.delete(streamId)) return;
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
    } else if (event.frameType !== 5) throw new Error("Unknown TCP stream");
  }, session => async (size, _digest, offset) => {
    const allowed = () => get(session).legacy && host.full(session.peer!) && host.permissions().filePush;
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
        await get(session).link.commitBlob(envelope, size, () => host.commit(session.peer!, envelope));
      },
    };
  });

  function attach(session: Session, callbacks?: Callbacks) {
    const peer = session.peer!;
    const capabilities = host.capabilities(peer, !!callbacks);
    // A new SAS/CPace pin has no authenticated legacy capability list. Keep
    // it out of the router, including all implicit relay and mutation rights.
    if ((callbacks && !capabilities) || session.signal.aborted) throw new Error("No authenticated application grant");
    const link = new EnvelopeLink(session, capabilities ?? [], callbacks ?? host.callbacks(peer), streams.blobs);
    const inventory = () => capabilities ? host.directory(peer).map(entry) : [];
    const directory = new PeerDirectoryPublisher(BigInt(Date.now()));
    const owner = new LiveCollections({
      index: async signal => {
        signal.throwIfAborted();
        if (!host.full(peer) || !capabilities?.includes("thread_navigation")) throw new Error("Navigation denied");
        return loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", reuseSettledLive: true });
      },
      origin: (backend, id) => origins.get(backend, id),
      peers: inventory,
      todos: async () => { throw new Error("Unsupported profile"); },
      dependencies: async () => { throw new Error("Unsupported profile"); },
    });
    const navigation = new Pwf3NavigationBridge(session, getDesktopNavigationQueryPool(), owner,
      () => session.allocateRpcId(), directory);
    sessions.set(session, { link, legacy: !!capabilities, navigation, directory, tunnels: new Map(), terminals: new Map(),
      outputs: new Map(), receivers: new Map(), upstream: !!callbacks });
    if (capabilities) {
      const old = byPeer.get(peer);
      byPeer.set(peer, session);
      old?.close();
    }
    const connection = callbacks || !capabilities ? undefined : { ...link.client, peerId: peer };
    session.signal.addEventListener("abort", () => {
      sessions.delete(session);
      if (byPeer.get(peer) === session) byPeer.delete(peer);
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
    origins,
    async connectTcp(peer: string, leaseId: string, port: number, receive: (bytes: Buffer) => void) {
      const session = byPeer.get(peer);
      if (!session || !(session.scopes & 128n) || !host.full(peer)) throw new Error("TCP grant unavailable");
      const { receivers, upstream } = get(session);
      const streamId = session.allocateRpcId() * 2 + Number(upstream);
      receivers.set(streamId, receive);
      await session.sendStream(tcpOpen(streamId, leaseId, port));
      return {
        async write(bytes: Uint8Array) {
          if (!receivers.has(streamId)) throw new Error("TCP stream closed");
          await writeRealtime(streamId, 4, (async function* () { yield bytes; })(),
            frame => session.sendStream(frame), session.signal);
        },
        async close() {
          if (receivers.delete(streamId)) await session.sendStream(tcpClose(streamId));
        },
      };
    },
    navigation(peer: string) {
      const session = byPeer.get(peer);
      return session && get(session).navigation;
    },
    async openRaw(peer: string, request: FederationPtyOpenRequest) {
      const session = byPeer.get(peer);
      const service = host.pty();
      const streamId = request.pwf3StreamId!;
      if (!session || !service || !host.full(peer) || !(session.scopes & 64n) || !host.permissions().remoteShells
        || !Number.isInteger(streamId) || streamId <= 0 || streamId > 0x7fffffff) throw new Error("Terminal denied");
      const { terminals, upstream } = get(session);
      if (streamId % 2 !== Number(!upstream) || terminals.has(streamId)) throw new Error("Invalid terminal stream");
      terminals.set(streamId, "");
      let writing = Promise.resolve();
      try {
        const result = await service.open(peer, request, (_id, _seq, bytes) => {
          writing = writing.then(async () => {
            if (!(session.scopes & 64n) || !host.full(peer) || !host.permissions().remoteShells) return;
            await session.sendStream({ lane: 4, frameType: 1, flags: 0, streamId, payload: bytes });
          }).catch(() => session.close());
        });
        session.signal.throwIfAborted();
        terminals.set(streamId, result.sessionId);
        return result;
      } catch (error) {
        terminals.delete(streamId);
        throw error;
      }
    },
    remotePty(peer: string, legacy: FederationRemotePtyOperations): FederationRemotePtyOperations {
      const session = byPeer.get(peer);
      if (!session) return legacy;
      const { outputs, upstream } = get(session);
      const lookup = (id: string) => {
        for (const [stream, output] of outputs) if (output.id === id) return stream;
      };
      return {
        list: request => legacy.list!(request),
        snapshot: request => legacy.snapshot!(request),
        rename: request => legacy.rename!(request),
        ack: request => legacy.ack(request),
        async open(request) {
          if (!(session.scopes & 64n)) throw new Error("Terminal grant unavailable");
          const streamId = session.allocateRpcId() * 2 + Number(upstream);
          const output: Output = { seq: 0, queued: [], size: 0 };
          outputs.set(streamId, output);
          try {
            const result = await legacy.open({ ...request, pwf3StreamId: streamId });
            output.id = result.sessionId;
            for (const bytes of output.queued.splice(0)) host.output(peer, result.sessionId, ++output.seq, bytes);
            return result;
          } catch (error) {
            outputs.delete(streamId);
            throw error;
          }
        },
        async input(request) {
          const streamId = lookup(request.sessionId);
          if (!streamId) return legacy.input(request);
          const bytes = Buffer.from(request.dataBase64, "base64");
          await writeRealtime(streamId, 1, (async function* () { yield bytes; })(),
            frame => session.sendStream(frame), session.signal);
        },
        async resize(request) {
          const streamId = lookup(request.sessionId);
          if (!streamId) return legacy.resize(request);
          await session.sendStream(resize(streamId, request.cols, request.rows));
        },
        async close(request) {
          const streamId = lookup(request.sessionId);
          await legacy.close(request);
          if (streamId) outputs.delete(streamId);
        },
      };
    },
    update(peer: string, peers: FederationPeerSummary[]) {
      for (const [session, { directory }] of sessions) {
        if (byPeer.get(peer) !== session) continue;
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
