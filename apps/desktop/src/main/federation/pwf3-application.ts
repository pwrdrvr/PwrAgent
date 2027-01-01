import { randomBytes } from "node:crypto";
import type { DirectoryChange, DirectoryRow } from "@pwragent/owner-core/owner-directory";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { nativeEntry } from "./pwf3-directory";
import type { ConnectActionsPort } from "./connect-actions";
import { ConnectOperations } from "./connect-operations";
import { startsFor } from "./connect-start-admission";
import { ConnectPhoneTransit, type PhoneRouting } from "./connect-phone-transit";
import { ConnectDelegation } from "./connect-delegation";
import type { ConnectThreadOwner } from "./connect-threads";
import { ownerNavigation } from "../app-server/owner-capabilities";
import { remainingBudget, StreamRelay, validPath } from "./pwf3-stream-relay";
import { denied } from "@pwragent/federation/pwf3-navigation/policy";
import type { RelayDescribe } from "./pwf3-describe-rpc";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { connectInboxVersion } from "@pwragent/federation/pwf3-transport/connect-route";
import { ownerSummaries, withInbox } from "./connect-inventory";
import { connectOwnerRead, registeredProjection, type CollectionRoute, type RelayRead } from "@pwragent/federation/pwf3-navigation/rpc";
import { failure } from "@pwragent/federation/pwf3/cbor";
import { PeerDirectoryPublisher } from "@pwragent/federation/pwf3-navigation/directory";
import { resize, tcpClose, tcpOpen, writeRealtime } from "@pwragent/federation/pwf3-streams/realtime-io";
import type { FrameObserver, Session } from "@pwragent/federation/pwf3-transport/session";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import {
  HOST_BUILD_IDENTITY_CAPABILITY,
  type FederationCapability,
  type FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { CollectionRevisions, LiveCollections } from "../app-server/pwf3-live-collections";
import { localAttentionOrder } from "../app-server/pwf3-attention-order";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { readPwf3Selection, readPwf3DetailPage, readPwf3DirectoryGitStatus, readPwf3Queue, readPwf3QueuedTurn, readPwf3QueueGeneration, readPwf3QueueMode, readPwf3Scheduled, type AuthorizedInventory } from "../app-server/pwf3-owner-projections";
import { Pwf3CollectionId, Pwf3CoreFeature, Pwf3GrantScope, Pwf3ProfileId, WireErrorCode, type CollectionRead, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import type { FederationGatewayConnection } from "./federation-transport";
import type { FederationServices } from "./federation-services";
import { FEDERATION_PTY_REAP_GRACE_MS, type RawOutput } from "./federation-pty-service";
import type { FederationPtyService, FederationPtyOpenRequest, FederationPtyOpenResponse, FederationPtyCloseRequest, FederationRemotePtyOperations } from "./federation-pty-service";
import type { CarrierConfig } from "./pwf3-carrier-host";
import { carrierLabel, observePwf3Session, selectPwf3Method } from "./pwf3-telemetry";
import { ResourceRpc, resourceMethods, type ResourceHost } from "./pwf3-resource-rpc";
import { Pwf3NavigationBridge } from "./pwf3-navigation-bridge";
import { ThreadOrigins } from "./pwf3-thread-origins";
import { nativeApplication, supportsApplicationMethod, type NativeHost } from "./pwf3-native-application";
import type { ProductionPolicy } from "./pwf3-production-policy";

type Callbacks = Parameters<NonNullable<CarrierConfig["adaptClient"]>>[1];
type Tunnel = Awaited<ReturnType<FederationServices["openRaw"]>>;

interface WatchObserver {
  reset(): void;
  acknowledged?(): void;
}

interface Host extends NativeHost, PhoneRouting {
  connectBridge?: import("@pwragent/federation/pwf3-transport/connect-bridge").ConnectBridge;
  resources?: ResourceHost["resources"];
  navigationService?: typeof ownerNavigation;
  schedules?: AuthorizedInventory["schedules"];
  picker?: AuthorizedInventory["picker"];
  archived?: AuthorizedInventory["archived"];
  waitRegistrations?(peer: string, ...args: Parameters<NonNullable<AuthorizedInventory["waitRegistrations"]>>):
    ReturnType<NonNullable<AuthorizedInventory["waitRegistrations"]>>;
  originRoot: string;
  resourceCheckoutProtocol(peer: string, upstream: boolean): 2 | undefined;
  todos: AuthorizedInventory["todos"];
  todoInventory?: AuthorizedInventory["todoInventory"];
  dependencies: (peer: string, thread: Parameters<AuthorizedInventory["dependencies"]>[0]) => Promise<readonly ThreadDependency[]>;
  connected(connection: FederationGatewayConnection): void;
  disconnected(connection: FederationGatewayConnection): void;
  sessionOpened?(session: Session, direction: "incoming" | "outgoing"): FrameObserver | undefined;
  sessionAttached?(session: Session, upstream: boolean): void;
  canPublishDirectory?(): boolean;
  publishedDirectory?(principal: string): DirectoryRow[];
  // Threads and actions this owner serves to phones that a trusted gateway attests.
  connectThreads?: { threads: ConnectThreadOwner & ConnectActionsPort; onChanged(listener: (backend?: string, threadId?: string) => void): () => void };
  routedThreadsVersion?(peer: string, via: string): number | undefined;
  supportsHostBuild?(peer: string): boolean;
  installDirectory?(peer: string, entries: readonly PeerDirectoryEntry[], removes?: readonly string[]): void;
  directory(peer: string): FederationPeerSummary[];
  callbacks(peer: string): Callbacks;
  permissions(): { remoteShells: boolean; portForwarding: boolean; filePush: boolean };
  services(): FederationServices;
  pty(): FederationPtyService | undefined;
  consumedPty?(peer: string, session: Session, stream: number, id: string, bytes: number): void;
  output(peer: string, id: string, seq: number, bytes: Uint8Array): void;
  /** The screen a new stream continues from, before any output on it. */
  reattached?(peer: string, id: string, snapshot: NonNullable<FederationPtyOpenResponse["snapshot"]>): void;
}

// Saved history never has a stream. An owner that predates "status" on an
// open leaves it out for a running shell.
function ended(request: FederationPtyOpenRequest | FederationPtyCloseRequest, { status }: FederationPtyOpenResponse) {
  return status !== "running" && ("sessionId" in request || status !== undefined);
}

function negotiatedDirectory(session: Session) {
  return (session.profiles?.get(Pwf3ProfileId.NAVIGATION) ?? 0) >= 2
    && !!(session.features & Pwf3CoreFeature.CORE_PEER_DIR_DELTA);
}

function portableEntry(source: FederationPeerSummary | DirectoryRow) {
  const { peer, profiles, features } = "peer" in source ? source
    : { peer: source, profiles: new Map<number, number>(), features: 0n };
  return { peerId: peer.id, displayName: peer.label, domainProfiles: profiles,
    coreFeatures: features, statusFlags: peer.status === "connected" ? 1 : 0 };
}

// Clearing rawOutput makes the PTY service fall back to envelope delivery.
// Leave an inert sink until snapshot replaces it, releasing the old transport.
type RawWriter = (...args: Parameters<RawOutput>) => void;
/** Counts the frames the viewer has yet to consume, so an exit can follow
 *  them. A viewer that consumes nothing for the grace period has stalled. It
 *  must not keep a finished shell, or a stream that blocks a carrier upgrade. */
function rawSink(write: RawWriter | undefined, overflow?: () => void) {
  // The verified viewer decrypts at most 32 records concurrently. A byte
  // window alone can send thousands of single-key echoes before the first
  // acknowledgement. Give each of its eight shells two records in flight,
  // leaving space for control traffic. Never stall an unrelated stream.
  const queue = overflow && new Map<number, Parameters<RawOutput>>();
  let head = 0, tail = 0;
  let outstanding = 0;
  let settle: (() => void) | undefined;
  let stalled: ReturnType<typeof setTimeout> | undefined;
  const progress = () => {
    clearTimeout(stalled);
    if (!settle) return;
    if (!write || !outstanding) return settle();
    stalled = setTimeout(settle, FEDERATION_PTY_REAP_GRACE_MS);
    stalled.unref?.();
  };
  const send: RawOutput = (...args) => {
    if (!write) return;
    if (queue && queue.size >= 4096) return overflow!();
    outstanding++;
    if (queue && outstanding > 2) queue.set(tail++, args);
    else write(...args);
  };
  send.drained = () => {
    if (!write || !outstanding) return;
    return new Promise<void>(resolve => {
      settle = resolve;
      progress();
    });
  };
  send.closed = () => !write;
  if (overflow) send.transient = true;
  return {
    send,
    consumed: () => {
      outstanding--;
      const next = queue?.get(head);
      if (next && write) {
        queue!.delete(head++);
        write(...next);
      }
      progress();
    },
    mute: () => { write = undefined; queue?.clear(); progress(); },
  };
}

// Each routed viewer can pin a list projection while its immutable index is live.
// Detail snapshots additionally share the process-wide retained byte budget.
export function threadFilePolicy(session: Session, capabilities: readonly FederationCapability[]) {
  const allows = (grants: bigint) => !session.signal.aborted && capabilities.includes("turn_input_blobs")
    && (session.profiles?.get(Pwf3ProfileId.THREADS_CORE) ?? 0) >= 2 && !!(grants & Pwf3GrantScope.SCOPE_BLOB_WRITE);
  return {
    canSend: () => allows(session.peerReceiveScopes),
    canReceive: () => allows(session.receiveScopes),
  };
}

const maxRelayViewers = 16;

export function bindApplication(policy: ProductionPolicy, carrier: CarrierConfig, host: Host) {
  let disposed = false;
  // Cohort epoch, rotated before any principal can replace a lost log.
  let directoryEpoch = randomBytes(8).readBigUInt64BE();
  const terminalKey = (peer: string, id: string) => JSON.stringify([peer, id]);
  // The grid each viewer terminal last asked for. A resize resolves once its
  // frame is written to the local carrier, but a stream torn down before the
  // owner reads it discards the frame: a relay leg stops, the owner revokes
  // it, or the session is replaced. Input then reattaches on a new stream,
  // and the size has to travel ahead of it there.
  const requestedSizes = new Map<string, { cols: number; rows: number }>();
  const requestSize = (key: string, size: { cols: number; rows: number }) => {
    requestedSizes.delete(key);
    if (requestedSizes.size >= 256) requestedSizes.delete(requestedSizes.keys().next().value!);
    requestedSizes.set(key, { cols: size.cols, rows: size.rows });
  };
  const origins = new ThreadOrigins(host.originRoot);
  const byPeer = new Map<string, Session>();
  type Output = { dispose(): void; id?: string; queued: { seq: number; bytes: Uint8Array }[]; size: number };
  const sessions = new Map<Session, {
    navigation: Pwf3NavigationBridge;
    directory: PeerDirectoryPublisher;
    tunnels: Map<number, Tunnel>;
    receivers: Map<number, { receive(bytes: Buffer): void | Promise<void>; close(): void }>;
    revisions: CollectionRevisions;
    viewers: Map<string, { mask: bigint; grants: Set<FederationCapability>; owner: LiveCollections }>;
    terminals: Map<number, { id: string; detach?: (exited?: boolean) => void }>;
    outputs: Map<number, Output>;
    viewerStreams: Map<string, number>;
    // Opens in flight, each with the id it resumes. A new shell has none yet.
    opening: Map<Promise<unknown>, string | undefined>;
    attaching: Map<string, Promise<FederationPtyOpenResponse>>;
    /** Terminals that exited while each attach still in progress was waiting. */
    exits: Set<Set<string>>;
    /** Replaced owner streams, by terminal id. They carry no output, but input
     *  the viewer sent before it learned of the new stream can still arrive. */
    draining: Map<number, string>;
    ownerStreams: Map<string, number>;
    upstream: boolean;
  }>();
  const get = (session: Session) => {
    const state = sessions.get(session);
    if (!state || session.signal.aborted) throw new Error("Inactive federation session");
    return state;
  };
  async function forward<T>(session: Session, started: number, { target, path, effectiveScopeMask }: CollectionRoute, budget: number,
    operation: Pwf3CollectionId | "thread.describe", serve: (navigation: Pwf3NavigationBridge, source: string, owner: LiveCollections) => Promise<Pwf3IpcResult<T>>,
    send: (next: Session, remaining: number, route: CollectionRoute) => Promise<Pwf3IpcResult<T>>) {
    const routing = host.routing;
    const from = session.peer!;
    const source = path[0];
    const reject = () => failure(WireErrorCode.ERR_SCOPE_DENIED);
    if (!routing || byPeer.get(session.peer!) !== session || !validPath(path, routing.local, from, target)) return reject();
    const { viewers, revisions, navigation, upstream } = get(session);
    if (routing.revoked(source) || routing.revoked(from) || routing.revoked(target)) {
      viewers.delete(source);
      return failure(WireErrorCode.ERR_PEER_REVOKED);
    }
    const description = operation === "thread.describe";
    const requiresDetail = description || operation === Pwf3CollectionId.THREAD_QUEUE;
    const authorize = () => host.full(from) && host.full(source)
      && (description || operation !== Pwf3CollectionId.THREAD_LIST && !requiresDetail
        || host.capabilities(from, upstream)?.includes("thread_navigation"))
      && (!requiresDetail || host.capabilities(from, upstream)?.includes("thread_detail"))
      && routing.source(source, from);
    const authorized = authorize();
    if (!authorized || (!description && !authorized.includes("thread_navigation")) || requiresDetail && !authorized.includes("thread_detail")) {
      viewers.delete(source);
      return reject();
    }
    const mask = effectiveScopeMask ?? 0n;
    const grants = new Set(authorized);
    const capabilities = [...grants];
    const stillAuthorized = () => {
      const current = authorize();
      if (!current || routing.revoked(source) || routing.revoked(from) || routing.revoked(target)
        || byPeer.get(from) !== session || (session.receiveScopes & mask) !== mask) return false;
      const granted = new Set(current);
      return capabilities.every(cap => granted.has(cap));
    };
    if (!remainingBudget(started, budget)) return failure(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    if (target === routing.local) {
      // LiveCollections owns the observation identity used by list and detail cursors.
      // Reauthorize every read and never reuse snapshots across grant changes.
      const prior = viewers.get(source);
      const viewer = prior && prior.mask === mask && prior.grants.size === grants.size && capabilities.every(cap => prior.grants.has(cap))
        ? prior : {
          grants, mask,
          // The final link negotiates its own directory. A routed read has
          // no end-to-end NAVIGATION version, so keep the portable keys.
          owner: collections(source, capabilities, () => host.publishedDirectory && negotiatedDirectory(session)
            ? host.publishedDirectory(source).map(portableEntry) : host.directory(source).map(portableEntry), revisions, undefined,
            () => currentNavigation(session, source) && !!(mask & session.receiveScopes & 16n) && !!session.profiles?.get(5), session),
        };
      viewers.delete(source);
      viewers.set(source, viewer);
      if (viewers.size > maxRelayViewers) viewers.delete(viewers.keys().next().value!);
      const result = await serve(navigation, source, viewer.owner);
      if (stillAuthorized()) return result;
      if (viewers.get(source) === viewer) viewers.delete(source);
      return reject();
    }
    if (path.length >= 8) return reject();
    const hop = routing.next(target);
    if (!hop || routing.revoked(hop) || path.includes(hop) || !host.full(hop) || !host.full(target)) return reject();
    const next = byPeer.get(hop);
    if (!next) return failure(WireErrorCode.ERR_UPGRADE_REQUIRED);
    const remaining = remainingBudget(started, budget);
    if (!remaining) return failure(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    const forwarded = mask & next.peerReceiveScopes;
    const result = await send(next, remaining, { target, path: [...path, routing.local], effectiveScopeMask: forwarded });
    if (!stillAuthorized() || !host.full(hop) || !host.full(target) || routing.revoked(hop)) return reject();
    // The onward link was replaced or the target moved to another path.
    if (next.signal.aborted || byPeer.get(hop) !== next || routing.next(target) !== hop) return failure(WireErrorCode.ERR_PEER_DISCONNECTED);
    return (next.peerReceiveScopes & forwarded) === forwarded ? result : reject();
  }

  const relay = (session: Session, started: number): RelayRead => (route, budget, request, signal, page) =>
    forward(session, started, route, budget, request.collection_id,
      async (navigation, source, owner) => navigation.serve(source, owner)(request, signal, page),
      async (next, remaining, onward) => {
        const code = denied(next, request.collection_id, next.peerReceiveScopes);
        return code ? failure(code) : get(next).navigation.read(request, remaining, signal, onward);
      });

  const relayDescribe = (session: Session, started: number): RelayDescribe => (route, budget, request, signal) =>
    forward(session, started, route, budget, "thread.describe",
      (navigation, source, owner) => navigation.serveDescription(source, request, signal, owner),
      (next, remaining, onward) => get(next).navigation.describe(request, remaining, signal, onward));

  // A device is never a mesh peer. It shares only the owner side of the
  // stream table, without installing peer navigation, a directory or routes.
  type OwnerStreams = Pick<ReturnType<typeof get>, "terminals" | "ownerStreams" | "exits" | "draining" | "upstream">;
  const devices = new WeakMap<Session, OwnerStreams>();
  function ownerStreamsFor(session: Session) {
    if (!session.authenticatedConnectIngress) return get(session);
    const prior = devices.get(session);
    if (prior) return prior;
    const state: OwnerStreams = { terminals: new Map(), ownerStreams: new Map(), exits: new Set(), draining: new Map(), upstream: false };
    devices.set(session, state);
    return state;
  }
  const realtime = new StreamRelay({
    routing: host.routing,
    full: peer => host.full(peer),
    direct: peer => byPeer.get(peer),
    upstream: session => get(session).upstream,
    clear(session, id, peer) {
      const device = devices.get(session);
      if (device) {
        const terminal = device.terminals.get(id);
        terminal?.detach?.();
        const key = terminalKey(peer, terminal?.id ?? "");
        if (device.ownerStreams.get(key) === id) device.ownerStreams.delete(key);
        device.terminals.delete(id);
        return;
      }
      const state = sessions.get(session);
      if (!state) return;
      state.receivers.get(id)?.close();
      state.tunnels.get(id)?.close();
      state.tunnels.delete(id);
      const viewer = terminalKey(peer, state.outputs.get(id)?.id ?? "");
      const terminal = state.terminals.get(id);
      terminal?.detach?.();
      const owner = terminalKey(peer, terminal?.id ?? "");
      if (viewer && state.viewerStreams.get(viewer) === id) state.viewerStreams.delete(viewer);
      if (owner && state.ownerStreams.get(owner) === id) state.ownerStreams.delete(owner);
      state.outputs.get(id)?.dispose();
      state.outputs.delete(id);
      state.terminals.delete(id);
      state.draining.delete(id);
    },
  });
  const stopDraining = (session: Session, id: string) => {
    const { draining } = get(session);
    for (const [streamId, terminal] of [...draining]) {
      if (terminal !== id) continue;
      draining.delete(streamId);
      realtime.stop(session, streamId);
    }
  };
  policy.assertApplicationLanesAvailable();
  const native = nativeApplication(host, byPeer);
  const connectGrants = new WeakMap<Session, () => number>();
  const operations = new ConnectOperations({
    owner: host.domain, streams: realtime, shells: () => !disposed && !!host.pty() && host.permissions().remoteShells,
    input(session, viewer, event) {
      const id = event.streamId;
      const state = ownerStreamsFor(session);
      const terminal = state.terminals.get(id)?.id;
      if (!terminal || state.ownerStreams.get(terminalKey(viewer, terminal)) !== id) throw new Error("Retired terminal");
      if (event.frameType === 1) host.pty()!.inputBytes(viewer, terminal, event.bytes);
      else if (event.frameType === 2) host.pty()!.resize(viewer, { sessionId: terminal, cols: event.cols, rows: event.rows });
    },
  });
  const transit = new ConnectPhoneTransit(host, byPeer, session => connectGrants.get(session)?.() ?? 0,
    session => native.threads(session));
  host.connectBridge?.setSiblingRoute(transit.route);
  const starts = host.connectBridge && startsFor(host.connectBridge);
  const ask = (session: Session, params: Parameters<typeof native.admitStart>[1]) => native.admitStart(session, params);
  if (starts) starts.owner = {
    session: gateway => transit.returnSession(gateway),
    grant: (session, gateway, device) => session.peer === gateway
      ? ((connectGrants.get(session)?.() ?? 0) & 15) === 15 && (session.receiveScopes & session.peerReceiveScopes & 7n) === 7n
      : transit.grant(session, gateway, device) === 15,
    ask,
  };
  const delegation = host.connectThreads && new ConnectDelegation({
    operations: () => operations,
    resources: () => resources,
    relayGrant: (session, gateway, device) => transit.grant(session, gateway, device),
    starts, transit, threads: host.connectThreads.threads, grant: session => connectGrants.get(session)?.() ?? 0,
    decides: session => !!session.peer && !!host.capabilities(session.peer, get(session).upstream)?.includes("pending_request_control"),
  });
  const stopThreadChanges = host.connectThreads?.onChanged((...thread) => delegation!.invalidate(...thread));
  const stopRefresh = carrier.subscribePins?.(() => {
    native.refresh();
    operations.refresh();
    delegation?.refresh();
    host.connectBridge?.refresh();
  });
  const removeRpc = policy.setPwf3RpcDelegate(async (frame, signal, session) => {
    const started = performance.now();
    const { navigation } = get(session);
    if (await delegation?.handle(frame, signal, session) || await native.handle(frame, signal, session)) return;
    if (await resources.handle(session, frame, signal) || await realtime.handle(session, frame, signal)) return;
    if (await navigation.handle(frame, signal, relay(session, started), relayDescribe(session, started))) return;
    // Session drops a reply to a call it no longer knows. This one was known,
    // but its caller left while the handlers above were asked in turn. A read
    // given up at that moment must not end the link for everyone else.
    if (frame.frameType === 1) throw new Error("Unregistered federation RPC");
  });
  const removeEvents = policy.registerPwf3LaneHandler(3, async (frame, signal, session) => {
    if (!await delegation?.handle(frame, signal, session) && !await native.events(frame, signal, session)) await get(session).navigation.handle(frame, signal);
  });
  const streams: ReturnType<ProductionPolicy["attachStreams"]> = policy.attachStreams(async (session, event, signal, peer) => {
    if ((event.frameType === 1 || event.frameType === 2) && operations.source(peer)) return operations.input(session, peer, event);
    const { terminals, draining, tunnels, outputs, upstream } = get(session);
    if (byPeer.get(session.peer!) !== session || !host.full(peer)) throw new Error("Remote stream denied");
    const { streamId } = event;
    if (event.frameType === 1 || event.frameType === 2) {
      // Locally allocated IDs carry shell output only. Close can overtake
      // bytes in flight and the owner can keep emitting during reap grace.
      if (event.frameType === 1 && streamId % 2 === Number(upstream)) {
        const output = outputs.get(streamId);
        if (!output) return;
        const payload = Buffer.from(event.bytes.buffer, event.bytes.byteOffset, event.bytes.byteLength);
        const seq = Number(payload.readBigUInt64BE());
        if (!Number.isSafeInteger(seq)) throw new Error("Invalid PTY replay sequence");
        const bytes = payload.subarray(8);
        if (output.id) host.output(peer, output.id, seq, bytes);
        else {
          if ((output.size += event.bytes.length) > 1024 * 1024 || output.queued.length >= 4096) {
            throw new Error("Terminal startup queue full");
          }
          output.queued.push({ seq, bytes });
        }
        return;
      }
      const id = terminals.get(streamId)?.id ?? draining.get(streamId);
      const service = host.pty();
      // Exit and input can cross in flight. A retired stream must never
      // reach a resumed shell sharing the same history id.
      if (id === undefined && streamId % 2 === Number(!upstream)) return;
      if (!host.permissions().remoteShells || !id || !service) throw new Error("Terminal unavailable");
      // The viewer never goes back to a stream it replaced.
      if (draining.size && terminals.has(streamId)) stopDraining(session, id);
      if (event.frameType === 1) service.inputBytes(peer, id, event.bytes);
      else if ("cols" in event) service.resize(peer, { sessionId: id, cols: event.cols, rows: event.rows });
      return;
    }
    if (!host.permissions().portForwarding) throw new Error("Port forwarding disabled");
    const receivers = get(session).receivers;
    const receiver = receivers.get(streamId);
    if (receiver && event.frameType === 4) {
      try {
        await receiver.receive(Buffer.from(event.bytes));
      } catch {
        receiver.close();
        if (session.peer === peer) session.send(tcpClose(streamId));
        else realtime.stop(session, streamId);
      }
      return;
    }
    if (receiver && event.frameType === 5) return receiver.close();
    if (event.frameType === 4 && streamId % 2 === Number(upstream)) return;
    const existing = tunnels.get(streamId);
    if (event.frameType === 3) {
      if (existing) throw new Error("Duplicate TCP stream");
      // TCP_OPEN names a live lease, never a caller-selected network host.
      const tunnel = await host.services().openRaw(peer, event.target, event.port);
      if (signal.aborted) return tunnel.close();
      tunnels.set(streamId, tunnel);
      const close = () => {
        if (signal.aborted) session.retireDirectStream(128n, streamId);
        tunnels.delete(streamId);
        tunnel.close();
      };
      signal.addEventListener("abort", close, { once: true });
      void writeRealtime(streamId, 4, tunnel.socket, async frame => {
        tunnel.check();
        if (signal.aborted || !(session.receiveScopes & 128n) || !host.full(peer) || !host.permissions().portForwarding) {
          throw new Error("Access revoked");
        }
        await session.sendStream(frame);
      }, signal).catch(() => {
        if (session.peer !== peer) realtime.stop(session, streamId);
      }).finally(() => {
        signal.removeEventListener("abort", close);
        close();
        if (signal.aborted) return;
        if (session.peer === peer) session.send(tcpClose(streamId));
        else realtime.stop(session, streamId, "eof");
      });
    } else if (existing) {
      existing.check();
      if (event.frameType === 5) existing.close();
      else await new Promise<void>((resolve, reject) =>
        existing.socket.write(event.bytes, error => error ? reject(error) : resolve()));
    } else if (event.frameType !== 5) throw new Error("Unknown TCP stream");
  }, (session, frame) => realtime.forward(session, frame));

  const resources = new ResourceRpc({
    routing: host.routing, resources: host.resources,
    full: peer => host.full(peer),
    permissions: () => host.permissions(),
    session: peer => byPeer.get(peer),
    capabilities: session => host.capabilities(session.peer!, get(session).upstream),
  }, streams.blobs);

  function collections(peer: string, capabilities: FederationCapability[] | undefined,
    inventory: () => PeerDirectoryEntry[], revisions: CollectionRevisions | undefined, upstream: boolean | undefined,
    gitAllowed: () => boolean, session: Session) {
    const requireCapability = (capability: FederationCapability) => {
      if (host.routing?.revoked(peer)) {
        throw Object.assign(new Error("Peer revoked"), { code: WireErrorCode.ERR_PEER_REVOKED });
      }
      if (!host.full(peer) || !capabilities?.includes(capability)
        || upstream !== undefined && !host.capabilities(peer, upstream)?.includes(capability)) {
        throw Object.assign(new Error("Collection access denied"), { code: WireErrorCode.ERR_SCOPE_DENIED });
      }
    };
    const hop = session.peer!;
    // A detail-only viewer may check membership for a single selection.
    // Keep ordinary collections behind their independent navigation grant.
    const detailOnly = !!capabilities?.includes("thread_detail") && !capabilities.includes("thread_navigation");
    const membership = () => requireCapability(detailOnly ? "thread_detail" : "thread_navigation");
    const providers: AuthorizedInventory = {
      sidebar: {
        service: host.navigationService ?? ownerNavigation,
        context: {
          principal: peer, owner: host.routing?.local ?? session.localId,
          route: peer === hop ? [peer] : [peer, hop],
          current: () => {
            membership();
            return { navigation: detailOnly ? currentDetail(session, peer) : currentNavigation(session, peer), git: gitAllowed() };
          },
        },
      },
      attentionOrder: localAttentionOrder, gitAllowed, queueMode: readPwf3QueueMode, queueGeneration: readPwf3QueueGeneration,
      threadsVersion: () => Math.min(session.profiles?.get(2) ?? 0, peer === hop ? Infinity : host.routedThreadsVersion?.(peer, hop) ?? 0),
      scopeKey: `federation:${peer}`, selected: readPwf3Selection,
      index: async (signal, backend, settledOnly) => {
        signal.throwIfAborted();
        membership();
        const index = await loadLocalNavigationQueryIndex({
          backend, callerReason: "pwf3-navigation", reuseSettledLive: true, signal,
          ...(settledOnly && { onCacheMiss: async () => ({ threads: [], directories: [] }) }),
        });
        membership();
        return index;
      },
      directoryGitStatus: readPwf3DirectoryGitStatus,
      origin: (backend, id) => origins.get(backend, id),
      peers: inventory,
      todoInventory: host.todoInventory,
      authorizeTodoInventory() {
        requireCapability("thread_detail");
        requireCapability("thread_todos");
      },
      todos: thread => {
        requireCapability("thread_detail");
        return host.todos(thread);
      },
      dependencies: async thread => {
        requireCapability("turn_control");
        return host.dependencies(peer, thread);
      },
      detailPage: (thread, name, cursor, signal) => {
        requireCapability("thread_detail");
        return readPwf3DetailPage(thread, name, cursor, signal);
      },
      authorizeNavigation: () => requireCapability("thread_navigation"),
      authorizeDescription: membership,
      authorizeDetail: () => requireCapability("thread_detail"),
      authorizeSelection: () => {
        if (!currentDetail(session, peer)) {
          throw Object.assign(new Error("Detail access denied"), { code: WireErrorCode.ERR_SCOPE_DENIED });
        }
      },
      readQueuedTurn: readPwf3QueuedTurn,
      queue: thread => {
        requireCapability("thread_detail");
        return readPwf3Queue(thread);
      },
      picker: host.picker,
      archived: host.archived,
      waitRegistrations: host.waitRegistrations && (async (request, signal) => {
        const authorize = () => {
          requireCapability("thread_dependencies_v1");
          requireCapability("turn_control");
          if (request.action === "read_turn") {
            requireCapability("thread_dependency_turns_v1");
            requireCapability("event_subscriptions");
            requireCapability("thread_navigation");
          }
        };
        authorize();
        const result = await host.waitRegistrations!(peer, request, signal);
        authorize();
        return result;
      }),
      schedules: host.schedules && (async (request, signal) => {
        requireCapability("scheduled_actions");
        const page = await host.schedules!(request, signal);
        requireCapability("scheduled_actions");
        return page;
      }),
      scheduled: (thread, signal) => {
        requireCapability("scheduled_actions");
        return readPwf3Scheduled(thread, signal);
      },
    };
    // Older inventory projections omit the thread key on todos and both
    // endpoints on dependencies. Supply them before native page budgeting.
    // Keep the edge key inside the retained projection so pagination and
    // revisions depend on the same immutable endpoints, even after a refresh.
    const edges = new LiveCollections({
      ...providers,
      dependencies: async thread => {
        requireCapability("turn_control");
        const dependencies = await host.dependencies(peer, thread);
        return dependencies.flatMap(({ id, mode, onFailure, conditions }) =>
          // The native prerequisite key is owner-local and cannot name a remote target.
          conditions.flatMap(({ threadId, backend, target }) => threadId && !target
            ? [{ id: JSON.stringify([id, threadId, backend]), mode, onFailure }] : []));
      },
    }, revisions, peer + "/edges");
    class ApplicationCollections extends LiveCollections {
      override async forRead(request: CollectionRead, signal: AbortSignal) {
        const { collection_id: id, scope_params: scope } = request;
        if (id === Pwf3CollectionId.THREAD_TODOS && scope instanceof Map
          && (scope.get(1) === "feed" || scope.get(1) === "project")) return super.forRead(request, signal);
        const thread = id === Pwf3CollectionId.THREAD_TODOS && scope instanceof Map && scope.get(1) === "thread"
          ? scope.get(2)! : scope;
        if (connectOwnerRead(request)) {
          requireCapability("gateway_relay");
          requireCapability("thread_detail");
          const index = await providers.index(signal);
          signal.throwIfAborted();
          requireCapability("gateway_relay");
          requireCapability("thread_detail");
          const summaries = ownerSummaries(index);
          const inbox = session && (session.profiles?.get(13) ?? 0) >= connectInboxVersion ? delegation?.waiting(session, index) : undefined;
          const snapshot = inbox ? withInbox(summaries, inbox) : summaries;
          return { ...this.sources, [Pwf3CollectionId.THREAD_LIST]: () => snapshot };
        }
        if (id === Pwf3CollectionId.THREAD_DEPENDENCIES && thread instanceof Map && thread.get(1) === "feed") {
          return super.forRead(request, signal);
        }
        if (!registeredProjection(request) || (id !== Pwf3CollectionId.THREAD_TODOS
          && id !== Pwf3CollectionId.THREAD_DEPENDENCIES)) return super.forRead(request, signal);
        const sources = id === Pwf3CollectionId.THREAD_DEPENDENCIES
          ? await edges.forRead(request, signal) : await super.forRead(request, signal);
        const snapshot = sources[id](thread);
        sources[id] = () => ({
          ...snapshot,
          row(index) {
            const row = snapshot.row(index);
            if (row.oversized || !(row.item instanceof Map)) return row;
            const item = new Map(row.item);
            item.set(4, thread);
            if (id === Pwf3CollectionId.THREAD_DEPENDENCIES) {
              const [dependency, threadId, backend] = JSON.parse(String(item.get(1))) as [string, string, string];
              item.set(1, dependency);
              item.set(5, tuple(threadId, backend));
            }
            return { ...row, item };
          },
        });
        return sources;
      }
    }
    return new ApplicationCollections(providers, revisions, peer);
  }

  function attach(session: Session, callbacks?: Callbacks) {
    const peer = session.peer!;
    const capabilities = host.capabilities(peer, !!callbacks);
    // A new SAS/CPace pin has no authenticated legacy capability list. Keep
    // it out of the router, including all implicit relay and mutation rights.
    if ((callbacks && !capabilities) || session.signal.aborted) throw new Error("No authenticated application grant");
    observePwf3Session(session, host.sessionOpened?.(session, callbacks ? "outgoing" : "incoming"));
    const inventory = () => capabilities ? host.directory(peer).map(portableEntry) : [];
    if (byPeer.has(peer)) directoryEpoch = randomBytes(8).readBigUInt64BE();
    const directory = new PeerDirectoryPublisher(directoryEpoch);
    const owner = collections(peer, capabilities, inventory, undefined, !!callbacks,
      () => currentNavigation(session, peer) && !!(session.receiveScopes & 16n) && !!session.profiles?.get(5), session);
    const upstream = !!callbacks;
    const fullThreadAccess = (sourceInstanceId?: string) => {
      if (session.signal.aborted || !host.full(peer) || host.routing?.revoked(peer)) return false;
      const direct = host.capabilities(peer, upstream);
      if (!direct?.includes("turn_control")) return false;
      if (!sourceInstanceId || sourceInstanceId === peer) return true;
      if (!host.full(sourceInstanceId) || host.routing?.revoked(sourceInstanceId)) return false;
      return Boolean(host.routing?.source(sourceInstanceId, peer)?.includes("turn_control"));
    };
    const connectGrant = () => {
      if (disposed || byPeer.get(peer) !== session || !host.full(peer) || host.routing?.revoked(peer)) return 0;
      const grants = host.capabilities(peer, upstream);
      if (!grants?.includes("gateway_relay") || !grants.includes("thread_navigation") || !grants.includes("thread_detail")) return 0;
      if (!grants.includes("turn_control")) return 3;
      return 15 | (grants.includes("turn_input_blobs") ? Number(Pwf3GrantScope.SCOPE_BLOB_WRITE) : 0)
        | Number(Pwf3GrantScope.SCOPE_GIT_READ)
        | (grants.includes("thread_git_actions_v1") && grants.includes("thread_pull_request_merge_v1")
          ? Number(Pwf3GrantScope.SCOPE_GIT_WRITE) : 0)
        | (grants.includes("remote_pty") && host.permissions().remoteShells ? Number(Pwf3GrantScope.SCOPE_PTY_OPERATE) : 0);
    };
    connectGrants.set(session, connectGrant);
    const current = () => !session.signal.aborted && byPeer.get(peer) === session && !host.routing?.revoked(peer)
      && !!host.capabilities(peer, upstream)?.includes("thread_navigation");
    const navigation = new Pwf3NavigationBridge(session, getDesktopNavigationQueryPool(), owner,
      () => session.allocateRpcId(), !host.installDirectory || negotiatedDirectory(session) ? directory : undefined,
      fullThreadAccess, host.installDirectory && {
        canServe: () => current() && !!(session.receiveScopes & Pwf3GrantScope.SCOPE_NAV_READ) && host.canPublishDirectory?.() !== false,
        canReceive: () => current() && negotiatedDirectory(session) && host.full(peer) && !!(session.peerReceiveScopes & Pwf3GrantScope.SCOPE_NAV_READ),
        install: (rows, removes) => host.installDirectory!(peer, rows, removes),
      }, connectGrant);
    sessions.set(session, { revisions: new CollectionRevisions(), viewers: new Map(), navigation, directory,
      tunnels: new Map(), terminals: new Map(),
      outputs: new Map(), viewerStreams: new Map(), ownerStreams: new Map(),
      opening: new Map(), attaching: new Map(), exits: new Set(), draining: new Map(),
      receivers: new Map(), upstream: !!callbacks });
    native.attach(session, !!callbacks);
    const old = capabilities ? byPeer.get(peer) : undefined;
    if (capabilities) {
      byPeer.set(peer, session);
      if (host.installDirectory && negotiatedDirectory(session) && session.peerReceiveScopes & Pwf3GrantScope.SCOPE_NAV_READ) {
        session.directorySignal.addEventListener("abort", () => {
          if (!session.signal.aborted && byPeer.get(peer) === session) {
            navigation.retireDirectory();
            host.installDirectory!(peer, []);
          }
        }, { once: true });
      }
    }
    // Expose connection lifetime to the shared route inventory. Only typed
    // application clients may send on this session.
    const refused = () => Object.assign(new Error("Native operation required"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED });
    const client: import("./federation-transport").FederationClientWebSocketClient = {
      wireVersion: 3, capabilities: capabilities ?? [],
      resourceCheckoutProtocol: capabilities && host.resourceCheckoutProtocol(peer, !!callbacks),
      navigationQueryProtocol: 2, streamBarrier: true, peerDirectoryPaging: true,
      sessionId: "federation-session:" + Buffer.from(session.sessionBindingId!).toString("hex"),
      pwf3ThreadFiles: threadFilePolicy(session, capabilities ?? []),
      close: () => session.close(),
      startReceiving() {},
      sendEnvelope(_request, hooks) {
        if (hooks?.onSendError) hooks.onSendError(refused());
        else throw refused();
      },
      async sendEnvelopeWithBackpressure() { throw refused(); },
    };
    const connection = callbacks || !capabilities ? undefined : { ...client, peerId: peer };
    session.signal.addEventListener("abort", () => {
      const state = sessions.get(session);
      for (const receiver of state?.receivers.values() ?? []) receiver.close();
      for (const terminal of state?.terminals.values() ?? []) terminal.detach?.();
      sessions.delete(session);
      if (byPeer.get(peer) === session) byPeer.delete(peer);
      navigation.dispose();
      directoryEpoch = randomBytes(8).readBigUInt64BE();
      directory.dispose();
      if (connection) host.disconnected(connection);
    }, { once: true });
    if (capabilities) host.sessionAttached?.(session, !!callbacks);
    // Register the replacement connection before closing its predecessor so
    // host.disconnected(old) sees the live replacement instead of triggering a
    // spurious peer disconnect while byPeer already points at the new session.
    // If host.connected throws, close the new session first so byPeer is cleared
    // before old.close() tears down the previous route.
    try {
      if (connection) host.connected(connection);
    } catch (error) {
      session.close();
      old?.close();
      throw error;
    }
    old?.close();
    host.connectBridge?.peer(session, connectGrant, (phone, limit, cursor, signal, knownRev) =>
      navigation.readConnect(phone, limit, cursor, signal, knownRev), native.threads(session));
    return client;
  }

  async function connectTcp(peer: string, leaseId: string, port: number,
    receive: (bytes: Buffer) => void | Promise<void>, closed?: () => void, signal?: AbortSignal) {
    const session = realtime.resolve(peer);
    if (!session || !(session.peerReceiveScopes & 128n) || !host.full(peer)) throw new Error("TCP grant unavailable");
    const { receivers } = get(session);
    const streamId = realtime.allocate(session, peer !== session.peer);
    await realtime.open(session, streamId, peer, "relay.tcp");
    selectPwf3Method("lane4", peer === session.peer ? "direct" : "routed", carrierLabel(session));
    const grant = session.streamSignal(128n, streamId);
    grant.throwIfAborted();
    const remove = () => {
      signal?.removeEventListener("abort", interrupt);
      grant.removeEventListener("abort", close);
      return receivers.delete(streamId);
    };
    const close = () => {
      if (grant.aborted) session.retireDirectStream(128n, streamId);
      if (remove()) closed?.();
    };
    const interrupt = () => {
      if (!remove()) return;
      if (session.peer === peer) {
        session.discardQueuedRealtime(streamId);
        session.send(tcpClose(streamId));
      } else realtime.stop(session, streamId);
    };
    receivers.set(streamId, { receive, close });
    signal?.addEventListener("abort", interrupt, { once: true });
    grant.addEventListener("abort", close, { once: true });
    try {
      signal?.throwIfAborted();
      await session.sendStream(tcpOpen(streamId, leaseId, port));
      grant.throwIfAborted();
      if (!receivers.has(streamId)) throw new Error("TCP stream closed");
    } catch (cause) {
      remove();
      realtime.stop(session, streamId);
      throw cause;
    }
    return {
      async write(bytes: Uint8Array) {
        if (!receivers.has(streamId)) throw new Error("TCP stream closed");
        await writeRealtime(streamId, 4, (async function* () { yield bytes; })(),
          frame => session.sendStream(frame), grant);
      },
      async close() {
        if (!remove()) return;
        if (session.peer === peer) await session.sendStream(tcpClose(streamId));
        else realtime.stop(session, streamId, "eof");
      },
    };
  }

  // Advertise the registered methods only while both the owner and relay
  // handlers are installed. Bare carriers must continue to reject key 5.
  const directionalStreams = carrier.directionalStreams;
  carrier.directionalStreams = true;
  const features = carrier.features;
  if (features !== undefined) {
    carrier.features |= Pwf3CoreFeature.CORE_BULK_RESUME | Pwf3CoreFeature.CORE_BULK_WINDOW
      | Pwf3CoreFeature.CORE_THREAD_INSPECTION | Pwf3CoreFeature.CORE_JOIN_RUNNING;
    if (host.connectThreads && host.routing) carrier.features |= Pwf3CoreFeature.CORE_PHONE_OPERATIONS;
    if (host.historySearch || host.connectThreads?.threads.windows) carrier.features |= Pwf3CoreFeature.CORE_HISTORY_WINDOW;
  }
  const supportsNative = carrier.supportsNative;
  const routedNavigation = carrier.routedNavigation;
  carrier.supportsNative = method => method === "thread.describe" || method === "collection.read"
    || supportsApplicationMethod(method) || resourceMethods.includes(method) || !!supportsNative?.(method)
    || (method === "connect.phoneGrant" && !!host.connectThreads && !!host.routing)
    || (method === "connect.image" && !!(host.connectThreads?.threads.images || host.connectThreads?.threads.pictures))
    || (method === "connect.admitStart" && !!starts && !!delegation) || (method === "connect.checkStart" && !!delegation)
    || (method === "connect.settings" && !!host.connectThreads?.threads.settings)
    || (method === "connect.placement" && !!host.connectThreads)
    || (method === "connect.inbox" && !!host.connectThreads?.threads.inbox);
  carrier.routedNavigation = true;
  carrier.adaptClient = (session, callbacks) => {
    if (disposed) throw new Error("Application disposed");
    return attach(session, callbacks);
  };
  carrier.ready = session => {
    if (disposed) return session.close();
    if (!sessions.has(session)) attach(session);
  };
  function currentNavigation(session: Session, principal: string) {
    const hop = session.peer!;
    const state = sessions.get(session);
    return !!state && !session.signal.aborted && byPeer.get(hop) === session && host.full(hop)
      && !host.routing?.revoked(hop) && !!host.capabilities(hop, state.upstream)?.includes("thread_navigation")
      && (principal === hop || (host.full(principal) && !host.routing?.revoked(principal)
        && !!host.routing?.source(principal, hop)?.includes("thread_navigation")));
  }

  // Keep the cached guard independent of the reader's strong session reference.
  function routeGuard(routing: NonNullable<Host["routing"]>, peer: string, hop: string) {
    const trusted = () => host.full(hop) && host.full(peer) && !routing.revoked(hop) && !routing.revoked(peer);
    const allowed = (link: Session) => trusted() && routing.next(peer) === hop && byPeer.get(hop) === link;
    // The desktop selects a direct reader before consulting the next hop.
    const current = (link: Session) => !byPeer.has(peer) && allowed(link);
    return { trusted, allowed, current };
  }

  function currentDetail(session: Session, principal: string) {
    const hop = session.peer!;
    const state = sessions.get(session);
    return !!state && !session.signal.aborted && byPeer.get(hop) === session && !!(session.receiveScopes & Pwf3GrantScope.SCOPE_NAV_READ)
      && host.full(hop) && !host.routing?.revoked(hop) && !!host.capabilities(hop, state.upstream)?.includes("thread_detail")
      && (principal === hop || (host.full(principal) && !host.routing?.revoked(principal)
        && !!host.routing?.source(principal, hop)?.includes("thread_detail")));
  }

  return {
    origins, operations,
    history: native.history,
    domain: native.domain,
    subscriptions: {
      ...native.subscriptions,
      create<S, T>(view: Parameters<typeof native.subscriptions.create<S, T>>[0]):
        ReturnType<typeof native.subscriptions.create<S, T>> & { observeWatch?(observer: WatchObserver): void } {
        if (view.topic !== "owner" && view.topic !== "operator") return native.subscriptions.create(view);
        // NativeSubscriptionClient handles a reset inside the same stream.
        // Tell the desktop when the old cursor stops covering this interest,
        // before the replacement snapshot read can block.
        let observer: WatchObserver | undefined;
        let started = false;
        const stream = native.subscriptions.create<S, T>({
          ...view,
          read(signal) {
            if (started) observer?.reset();
            started = true;
            return view.read(signal);
          },
          acknowledged() {
            view.acknowledged?.();
            observer?.acknowledged?.();
          },
        });
        return Object.assign(stream, { observeWatch(listener: WatchObserver) { observer = listener; } });
      },
    },
    refreshNative() {
      native.refresh();
      operations.refresh();
      delegation?.refresh();
    },
    resources,
    connectTcp,
    async tryTcp(...args: Parameters<typeof connectTcp>) {
      if (!realtime.resolve(args[0])) return;
      try {
        return await connectTcp(...args);
      } catch (cause) {
        if (cause instanceof Error && "code" in cause && cause.code === WireErrorCode.ERR_UPGRADE_REQUIRED) return;
        throw cause;
      }
    },
    /** Open streams and unanswered requests belong to one session, so a carrier switch waits for them. */
    busy(session: Session) {
      const state = sessions.get(session);
      return !!state && ([state.tunnels, state.receivers, state.terminals, state.outputs, state.viewerStreams, state.ownerStreams]
        .some(streams => streams.size > 0));
    },
    reader(peer: string) {
      const routing = host.routing;
      const hop = routing?.next(peer);
      const session = hop && byPeer.get(hop);
      if (!routing || !session) return;
      const { navigation } = get(session);
      const { trusted, allowed, current: selected } = routeGuard(routing, peer, hop);
      const route = { target: peer, path: [routing.local], current: selected };
      // Losing the link is retryable, whether to its replacement or to a
      // better path. Only lost authority is a refusal.
      const lost = () => {
        if (!trusted()) return failure(WireErrorCode.ERR_SCOPE_DENIED);
        if (session.signal.aborted) return failure(session.closeCode ?? WireErrorCode.ERR_PEER_DISCONNECTED);
        const current = routing.next(peer);
        return failure(current && byPeer.has(current) ? WireErrorCode.ERR_PEER_DISCONNECTED : WireErrorCode.ERR_PEER_OFFLINE);
      };
      const guarded = async <T>(read: () => Promise<Pwf3IpcResult<T>>) => {
        if (!allowed(session)) return lost();
        const result = await read();
        return allowed(session) ? result : lost();
      };
      return {
        describe: (request: Parameters<typeof navigation.describe>[0], budget: number, signal: AbortSignal) =>
          guarded(() => navigation.describe(request, budget, signal, route)),
        read: (request: Parameters<typeof navigation.read>[0], budget: number, signal: AbortSignal) =>
          guarded(() => navigation.read(request, budget, signal, route)),
      };
    },
    navigation(peer: string) {
      const session = byPeer.get(peer);
      return session && get(session).navigation;
    },
    /** Resolves once the pane has all output before the exit. Undefined when
     *  it already has. */
    terminalExited(peer: string, id: string, side: "owner" | "viewer"): Promise<unknown> | undefined {
      const key = terminalKey(peer, id);
      const device = side === "owner" && operations.source(peer);
      if (device) {
        const { session } = device;
        if (session.signal.aborted) return;
        const state = ownerStreamsFor(session);
        for (const opening of state.exits) opening.add(key);
        const id = state.ownerStreams.get(key);
        if (id !== undefined) realtime.stop(session, id);
        return;
      }
      const known = requestedSizes.has(key);
      if (side === "viewer") requestedSizes.delete(key);
      const session = realtime.resolve(peer);
      if (!session) return;
      const state = get(session);
      // The exit can overtake the reply to an attach. That reply releases the
      // snapshot and the frames that arrived ahead of it. A new shell learns
      // its id last, so an unknown id could belong to any open.
      const pending: Promise<unknown>[] = [];
      for (const exited of state.exits) exited.add(key);
      if (side === "viewer") {
        const attaching = state.attaching.get(key);
        if (attaching) pending.push(attaching);
        for (const [opening, resumed] of state.opening) if (!known || resumed === id) pending.push(opening);
      }
      const settled = pending.length ? Promise.allSettled(pending) : undefined;
      if (side === "owner") stopDraining(session, id);
      const index = side === "owner" ? state.ownerStreams : state.viewerStreams;
      const stream = index.get(key);
      if (stream === undefined) return settled;
      index.delete(key);
      if (side === "owner") {
        state.terminals.get(stream)?.detach?.(true);
        state.terminals.delete(stream);
      } else {
        state.outputs.get(stream)?.dispose();
        state.outputs.delete(stream);
      }
      realtime.stop(session, stream);
      return settled;
    },
    async openRaw(peer: string, request: FederationPtyOpenRequest | FederationPtyCloseRequest, via = peer) {
      const device = operations.terminal(peer);
      if (!device && operations.source(peer)) throw new Error("Terminal grant expired");
      const session = device ?? byPeer.get(via);
      const service = host.pty();
      const streamId = request.pwf3StreamId!;
      const allowed = () => device ? operations.terminal(peer) === device : host.full(peer);
      if (!session || !service || !allowed() || !(session.receiveScopes & 64n) || !host.permissions().remoteShells
        || !Number.isInteger(streamId) || streamId <= 0 || streamId > 0x7fffffff) throw new Error("Terminal denied");
      if (device) operations.claim(session, streamId, peer);
      const { terminals, draining, exits, ownerStreams, upstream } = ownerStreamsFor(session);
      if (!realtime.owns(session, streamId, peer) || streamId % 2 !== Number(!upstream) || terminals.has(streamId)) throw new Error("Invalid terminal stream");
      const grant = session.streamSignal(64n, streamId);
      grant.throwIfAborted();
      terminals.set(streamId, { id: "" });
      const exited = new Set<string>();
      exits.add(exited);
      let writing = Promise.resolve();
      try {
        const { send, consumed, mute } = rawSink((_id, seq, bytes) => {
          writing = writing.then(async () => {
            if (grant.aborted || !terminals.has(streamId) || !realtime.owns(session, streamId, peer)
              || !(session.receiveScopes & 64n) || !allowed() || !host.permissions().remoteShells) {
              if (device) realtime.stop(session, streamId);
              return consumed();
            }
            // Only owner output has a replay sequence. Viewer input stays raw.
            const payload = Buffer.allocUnsafe(8 + bytes.length);
            payload.writeBigUInt64BE(BigInt(seq));
            payload.set(bytes, 8);
            const size = bytes.length;
            await session.sendStream({ lane: 4, frameType: 1, flags: 0, streamId, payload }, () => {
              consumed();
              if (!grant.aborted && terminals.get(streamId)?.id === _id && realtime.owns(session, streamId, peer)) {
                host.consumedPty?.(peer, session, streamId, _id, size);
              }
            });
          }).catch(() => {
            if (device) realtime.stop(session, streamId);
            else if (!grant.aborted) session.close();
          });
        }, device ? () => realtime.stop(session, streamId) : undefined);
        const result = "sessionId" in request ? await service.snapshot(peer, request, send) : await service.open(peer, request, send);
        const key = terminalKey(peer, result.sessionId);
        const revoke = () => {
          if (ownerStreams.get(key) === streamId) ownerStreams.delete(key);
          terminals.delete(streamId);
          detach();
        };
        const detach = (exited = false) => {
          grant.removeEventListener("abort", revoke);
          if (grant.aborted) session.retireDirectStream(64n, streamId);
          mute();
          if (device) service.suspendRawOutput(peer, result.sessionId, send);
          else if (exited) service.detachRawOutput(peer, result.sessionId, send);
        };
        if (device && !allowed()) realtime.stop(session, streamId);
        if (grant.aborted || !terminals.has(streamId)) {
          detach();
          // The viewer never received this shell's id, so nobody else can
          // end it. A resumed id was already the viewer's, with its history.
          if (!("sessionId" in request)) {
            service.close(peer, { sessionId: result.sessionId, retainHistory: request.resumeSessionId !== undefined });
          }
        }
        grant.throwIfAborted();
        if (!terminals.has(streamId) || ended(request, result) || exited.has(key)) {
          terminals.delete(streamId);
          mute();
          realtime.stop(session, streamId);
          return exited.has(key) ? { ...result, status: "exited" as const } : result;
        }
        const previous = ownerStreams.get(terminalKey(peer, result.sessionId));
        if (previous !== undefined) {
          terminals.get(previous)?.detach?.();
          terminals.delete(previous);
          // Lane 4 is not ordered against the request that got here, so keep
          // taking input on this stream until some arrives on a newer one.
          // A relayed viewer also resets it, and the exit ends it.
          if (device) realtime.stop(session, previous);
          else draining.set(previous, result.sessionId);
        }
        grant.addEventListener("abort", revoke, { once: true });
        ownerStreams.set(terminalKey(peer, result.sessionId), streamId);
        terminals.set(streamId, { id: result.sessionId, detach });
        return result;
      } catch (error) {
        terminals.delete(streamId);
        if (device) realtime.stop(session, streamId);
        throw error;
      } finally {
        exits.delete(exited);
      }
    },
    remotePty(peer: string, legacy: () => FederationRemotePtyOperations): FederationRemotePtyOperations {
      const session = realtime.resolve(peer);
      if (!session) {
        selectPwf3Method("lane4", "direct", "legacy", "unavailable");
        return legacy();
      }
      const { outputs, viewerStreams, opening, attaching, exits } = get(session);
      const lookup = (id: string) => {
        if (session.signal.aborted) return;
        return viewerStreams.get(terminalKey(peer, id));
      };
      const attachPty = async (request: FederationPtyOpenRequest | FederationPtyCloseRequest): Promise<FederationPtyOpenResponse> => {
        const invoke = (pwf3StreamId?: number) => "sessionId" in request
          ? legacy().snapshot!({ ...request, pwf3StreamId }) : legacy().open({ ...request, pwf3StreamId });
        const route = session.peer === peer ? "direct" : "routed";
        if (session.signal.aborted) {
          selectPwf3Method("lane4", route, "legacy", "closed");
          return invoke();
        }
        if (!(session.peerReceiveScopes & 64n)) throw new Error("Terminal grant unavailable");
        const streamId = realtime.allocate(session, peer !== session.peer);
        const grant = session.streamSignal(64n, streamId);
        grant.throwIfAborted();
        const revoke = () => {
          session.retireDirectStream(64n, streamId);
          if (output.id && lookup(output.id) === streamId) viewerStreams.delete(terminalKey(peer, output.id));
          outputs.delete(streamId);
        };
        const output: Output = { queued: [], size: 0, dispose: () => grant.removeEventListener("abort", revoke) };
        const exited = new Set<string>();
        exits.add(exited);
        grant.addEventListener("abort", revoke, { once: true });
        outputs.set(streamId, output);
        try {
          const pwf3StreamId = await realtime.open(session, streamId, peer, "relay.pty");
          selectPwf3Method("lane4", route, carrierLabel(session));
          grant.throwIfAborted();
          const result = await invoke(pwf3StreamId);
          grant.throwIfAborted();
          // Output printed while no stream was bound is only in this snapshot,
          // and input or a resize that reattached has no use for its result.
          if ("sessionId" in request && result.snapshot && result.status !== "restored") {
            host.reattached?.(peer, result.sessionId, result.snapshot);
          }
          // The exit can also overtake this response on another lane.
          if (ended(request, result) || exited.has(terminalKey(peer, result.sessionId))) {
            for (const { seq, bytes } of output.queued.splice(0)) host.output(peer, result.sessionId, seq, bytes);
            output.dispose();
            outputs.delete(streamId);
            realtime.stop(session, streamId);
            return ended(request, result) ? result : { ...result, status: "exited" };
          }
          if (!outputs.has(streamId)) throw new Error("Terminal stream interrupted");
          // Resuming saved history reuses the session id, but never its stream.
          const previous = viewerStreams.get(terminalKey(peer, result.sessionId));
          if (previous !== undefined) {
            outputs.get(previous)?.dispose();
            outputs.delete(previous);
            realtime.stop(session, previous);
          }
          const key = terminalKey(peer, result.sessionId);
          viewerStreams.set(key, streamId);
          output.id = result.sessionId;
          for (const { seq, bytes } of output.queued.splice(0)) host.output(peer, result.sessionId, seq, bytes);
          if (!("sessionId" in request)) requestSize(key, request);
          else {
            // Ahead of any input on this stream, so the shell reads it at
            // the size the viewer was already told it has.
            const size = requestedSizes.get(key);
            if (size && (size.cols !== result.snapshot?.cols || size.rows !== result.snapshot?.rows)) {
              await session.sendStream(resize(streamId, size.cols, size.rows));
            }
          }
          return result;
        } catch (error) {
          output.dispose();
          revoke();
          realtime.stop(session, streamId);
          if (error instanceof Error && "code" in error && error.code === WireErrorCode.ERR_UPGRADE_REQUIRED) {
            selectPwf3Method("lane4", route, "legacy", "upgrade_required");
            return invoke();
          }
          throw error;
        } finally {
          exits.delete(exited);
        }
      };
      const open = (request: FederationPtyOpenRequest) => {
        const pending = attachPty(request).finally(() => opening.delete(pending));
        opening.set(pending, request.resumeSessionId);
        return pending;
      };
      // Two reattaches would stop each other's stream. Join the one in flight.
      const reattach = (sessionId: string) => {
        const key = terminalKey(peer, sessionId);
        const active = attaching.get(key);
        if (active) return active;
        const pending = attachPty({ sessionId }).finally(() => attaching.delete(key));
        attaching.set(key, pending);
        return pending;
      };
      const attached = (sessionId: string) => attaching.get(terminalKey(peer, sessionId))?.catch(() => undefined);
      // The owner sends its notice after it dropped the stream, so a stream
      // this viewer still holds proves nothing, and a reattach in flight may
      // precede the drop. Start one after it, which a burst of notices joins.
      const recover = async (sessionId: string) => {
        // Let an open of this terminal finish, or the owner would replace the
        // stream that its reply is about to use. A new shell learns its id
        // last, so an id without a known size could belong to any open. A
        // known size does not rule out a resume: the viewer can miss the exit.
        const known = requestedSizes.has(terminalKey(peer, sessionId));
        await Promise.allSettled([...opening].filter(([, resumed]) => !known || resumed === sessionId).map(([pending]) => pending));
        await attached(sessionId);
        await reattach(sessionId);
      };
      return {
        list: request => legacy().list!(request),
        snapshot: request => lookup(request.sessionId) || !(session.features & Pwf3CoreFeature.CORE_STREAM_RELAY)
          ? legacy().snapshot!(request) : reattach(request.sessionId),
        async recover(request) {
          if (session.features & Pwf3CoreFeature.CORE_STREAM_RELAY) await recover(request.sessionId);
          else await legacy().snapshot!(request);
        },
        open,
        rename: request => legacy().rename!(request),
        // The remote consumer has already returned the exact frame credit
        // on Lane 1. A later renderer ack has no stream identity.
        async ack(request) {
          if (!host.consumedPty) await legacy().ack(request);
        },
        async input(request) {
          // Input sent on a stream that is being replaced can be discarded.
          await attached(request.sessionId);
          let streamId = lookup(request.sessionId);
          if (!streamId && host.consumedPty) {
            await reattach(request.sessionId);
            streamId = lookup(request.sessionId);
          }
          if (!(session.peerReceiveScopes & 64n)) throw new Error("Terminal grant unavailable");
          if (!streamId) return legacy().input(request);
          const bytes = Buffer.from(request.dataBase64, "base64");
          await writeRealtime(streamId, 1, (async function* () { yield bytes; })(),
            frame => session.sendStream(frame), session.streamSignal(64n, streamId));
        },
        async resize(request) {
          requestSize(terminalKey(peer, request.sessionId), request);
          await attached(request.sessionId);
          const streamId = lookup(request.sessionId);
          if (!streamId && host.consumedPty) {
            // Reattaching sends the size recorded above.
            await reattach(request.sessionId);
            if (lookup(request.sessionId)) return;
          }
          if (!(session.peerReceiveScopes & 64n)) throw new Error("Terminal grant unavailable");
          if (!streamId) return legacy().resize(request);
          await session.sendStream(resize(streamId, request.cols, request.rows));
        },
        async close(request) {
          const streamId = lookup(request.sessionId);
          try {
            await legacy().close(request);
          } finally {
            requestedSizes.delete(terminalKey(peer, request.sessionId));
          }
          if (streamId && viewerStreams.get(terminalKey(peer, request.sessionId)) === streamId) {
            realtime.stop(session, streamId);
            viewerStreams.delete(terminalKey(peer, request.sessionId));
            outputs.get(streamId)?.dispose();
            outputs.delete(streamId);
          }
        },
      };
    },
    directorySupport(peer: string) {
      const session = byPeer.get(peer);
      if (session && !session.signal.aborted) return { features: session.features, profiles: session.profiles };
    },
    directoryPort(peer: string) {
      const session = byPeer.get(peer);
      if (!session || !negotiatedDirectory(session)) return;
      const { directory, navigation, upstream } = get(session);
      return {
        start: () => navigation.startDirectory(),
        retire: () => navigation.retireDirectory(),
        publish(change: DirectoryChange, encoded: Map<string, Uint8Array>) {
          if (byPeer.get(peer) !== session || session.signal.aborted || !(session.receiveScopes & Pwf3GrantScope.SCOPE_NAV_READ)
            || host.routing?.revoked(peer) || !host.capabilities(peer, upstream)?.includes("thread_navigation")) return;
          const includeHostBuild = Boolean(
            host.supportsHostBuild?.(peer)
            ?? host.capabilities(peer, upstream)?.includes(HOST_BUILD_IDENTITY_CAPABILITY),
          );
          directory.publish(
            change.upserts.map(row => nativeEntry(row, { includeHostBuild })),
            change.removes,
            encoded,
            navigation.hasInterest,
          );
          navigation.directoryReady();
        },
      };
    },
    // Compatibility for hosts which supply only compact projections.
    // A bound owner publishes exclusively through directoryPort.
    update(peer: string, peers: FederationPeerSummary[]) {
      if (host.installDirectory) return;
      const session = byPeer.get(peer);
      if (!session) return;
      const { directory } = get(session);
      const previous = directory.desiredPeers();
      for (const row of peers) {
        const old = previous.get(row.id);
        if (old?.displayName !== row.label || old.statusFlags !== (row.status === "connected" ? 1 : 0)) {
          directory.change(portableEntry(row));
        }
        previous.delete(row.id);
      }
      for (const id of previous.keys()) directory.change(id);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const session of sessions.keys()) session.close();
      stopRefresh?.();
      stopThreadChanges?.();
      if (starts?.owner?.ask === ask) starts.owner = undefined;
      host.connectBridge?.setSiblingRoute(undefined);
      delegation?.dispose();
      resources.dispose();
      streams.dispose();
      removeEvents();
      removeRpc();
      carrier.directionalStreams = directionalStreams;
      carrier.features = features;
      carrier.supportsNative = supportsNative;
      carrier.routedNavigation = routedNavigation;
      policy.approval = undefined;
    },
  };
}
