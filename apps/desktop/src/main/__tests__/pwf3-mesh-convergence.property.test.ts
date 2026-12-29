import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PeerDirectoryPublisher, readDelta } from "@pwragent/federation/pwf3-navigation/directory";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import { Session, type Options } from "@pwragent/federation/pwf3-transport/session";
import type { DirectoryChange } from "@pwragent/owner-core/owner-directory";
import { PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, type FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import { Pwf3FrameType } from "@pwragent/shared/contracts/pwf3";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { PeerRole } from "@pwragent/shared/contracts/pwf3-registry";
import { FederationRouter } from "../federation/federation-router";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import type { FederationGatewayConnection } from "../federation/federation-transport";
import { nativeEntry } from "../federation/pwf3-directory";
import { nativeApplication } from "../federation/pwf3-native-application";
import { findReflectionWitness, nativeRouteRevision, reflects, routeRank } from "../federation/pwf3-route-rank";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readFederationConfig: () => ({ mode: "dual", compressionEnabled: false }),
    resolveOutpostModelProxies: () => [],
  }),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(1000);
});
afterEach(() => { vi.useRealTimers(); });

type Runtime = {
  gatewayInstanceId?: string;
  unregisterPeer(id: string, options: { skipDirectoryReconcile: boolean }): void;
  disconnectAdvertisedPeers(reason: string): void;
  retireRelayedRoute(id: string): void;
  revokePeer(id: string): Promise<unknown>;
  peerRole(id: string): string;
  setPeerRole(id: string, role: "full" | "contained"): Promise<unknown>;
  directorySubscribers(): Iterable<unknown>;
  registerGatewayConnection(connection: FederationGatewayConnection): void;
  unregisterGatewayConnection(connection: FederationGatewayConnection): void;
  installNativeDirectory(source: string, rows: readonly PeerDirectoryEntry[], removes?: readonly string[]): void;
  broadcastPeerDirectory(): void;
  resourceCheckoutPeerConnected(id: string): boolean;
  resourceCheckoutPeers(): ReadonlyMap<string, string>;
  visiblePeers(): FederationPeerSummary[];
  nextHopPeerId(target: string): string | undefined;
  authenticatesRelayedOrigin(origin: string, from: string): boolean;
};

const caps: FederationPeerSummary["capabilities"] = [
  "gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation", "thread_detail",
];

function node(localInstanceId: string, send: (target: string, change: DirectoryChange, encoded: Map<string, Uint8Array>) => void) {
  const runtime = new DesktopFederationRuntime() as unknown as Runtime;
  const router = new FederationRouter({
    localInstanceId,
    authenticatesRelayedOrigin: (origin, from) => runtime.authenticatesRelayedOrigin(origin, from),
    resolveRelayNextHop: target => runtime.nextHopPeerId(target),
  });
  const stored = new Map<string, FederationPeerSummary>();
  let lookups = 0;
  const next = (id: string) => router.getConnection(id)?.peerId ?? runtime.nextHopPeerId(id);
  const sessions = new Map<string, Session>();
  const native = nativeApplication({
    routing: {
      local: localInstanceId, next,
      revoked: id => stored.get(id)?.status === "revoked",
      source: (origin, from) => runtime.authenticatesRelayedOrigin(origin, from) ? caps : undefined,
    },
    full: id => runtime.peerRole(id) === "full",
    capabilities: () => caps,
  }, sessions);
  Object.assign(runtime, {
    localInstanceId, router, relayWeight: BigInt(localInstanceId.charCodeAt(0)), server: { closePeer() {} }, stopping: false,
    application: {
      directoryPort: (target: string) => ({
        start() {}, retire() {},
        publish: (change: DirectoryChange, encoded: Map<string, Uint8Array>) => send(target, change, encoded),
      }),
      directorySupport: () => undefined,
      client: () => undefined,
      peerRoles: () => undefined,
      refreshNative: native.refresh,
    },
    store: () => ({
      getPeer(id: string) { lookups++; return stored.get(id); },
      listPeers: () => [...stored.values()],
      setPeerRole(id: string, permissionRole: "contained" | "full") {
        stored.set(id, { ...stored.get(id)!, permissionRole });
      },
      revokePeer(id: string, revokedAt: number) { stored.set(id, { ...stored.get(id)!, status: "revoked", revokedAt }); },
    }),
    cleanupRemoteThreadPins() {}, removeCelestialAssignment() {},
    defaultPeerLabel: (id: string) => id,
    defaultPeerRole: () => "dual",
    celestialAssignments: new Map(),
    shortNames: { shortLabelFor: () => undefined, remove() {} },
    publishPeerStatus: () => false,
    publishPeerLabelsChanged() {},
    scheduleOutpostModelProxyReconcileIfConfigured() {},
    declareMemberRole() {},
  });
  return { runtime, stored, next, native, sessions, lookups: () => lookups };
}

// Bidirectional physical links are the only input to the reachability oracle.
// A replacement gets fresh FIFO queues. Late closes retain their old binding.
function mesh(ids: string, opaque?: string) {
  const links = new Map<string, FederationGatewayConnection>();
  const publishers = new Map<string, PeerDirectoryPublisher>();
  const queues = new Map<string, (() => void)[]>();
  const nodes = new Map<string, ReturnType<typeof node>>();
  const at = (id: string) => nodes.get(id)!;
  const decoded = new Map<string, Map<string, PeerDirectoryEntry>>();
  const projections = new Map<string, Set<PeerDirectoryEntry>>();
  let generation = 0;
  let packets = 0;
  let rows = 0;
  for (const id of ids) nodes.set(id, node(id, (target, change, encoded) => {
    const upserts = change.upserts.map(row => nativeEntry(id === opaque && row.routeRevision
      ? { ...row, routeRevision: row.routeRevision.slice(-32) } : row));
    for (const entry of upserts) {
      const key = id + entry.peerId + Date.now();
      if (!projections.has(key)) projections.set(key, new Set());
      projections.get(key)!.add(entry);
    }
    publishers.get(id + target)!.publish(upserts, change.removes, encoded);
  }));

  function connect(edge: string, client?: string) {
    const halves = [edge, edge[1] + edge[0]].map(key => {
      const [local, peerId] = key;
      const connection: FederationGatewayConnection = {
        sessionId: String(++generation),
        peerId, wireVersion: 3, capabilities: peerId === client ? ["thread_navigation"] : caps, navigationQueryProtocol: 2, resourceCheckoutProtocol: 2,
        sendEnvelope() { throw new Error("unexpected legacy packet"); }, close() {},
      };
      links.set(key, connection);
      const queue: (() => void)[] = [];
      queues.set(key, queue);
      const received = new Map<string, PeerDirectoryEntry>();
      decoded.set(key, received);
      // Match the production encoding cache shared by same-epoch views.
      const publisher = new PeerDirectoryPublisher(1n);
      publishers.set(key, publisher);
      publisher.subscribe(payload => {
        packets++;
        queue.push(() => {
          const delta = readDelta(payload);
          for (const row of delta.upserts) received.set(row.peerId, row);
          for (const id of delta.removes) received.delete(id);
          rows += delta.upserts.length + delta.removes.length;
          // The old hop also treats incoming revisions only as binding IDs.
          if (peerId === opaque) for (const row of delta.upserts) {
            if (row.desktop?.routeRevision) row.desktop.routeRevision = "old-" + row.desktop.routeRevision.slice(-32);
          }
          at(peerId).runtime.installNativeDirectory(local, delta.upserts, delta.baseSeq ? delta.removes : undefined);
        });
      });
      at(local).runtime.registerGatewayConnection(connection);
      return () => {
        if (links.get(key) === connection) {
          links.delete(key);
          queues.delete(key);
          decoded.delete(key);
          publishers.delete(key);
          const { runtime } = at(local);
          if (peerId === runtime.gatewayInstanceId) {
            runtime.unregisterPeer(peerId, { skipDirectoryReconcile: true });
            runtime.disconnectAdvertisedPeers("upstream disconnected");
            runtime.broadcastPeerDirectory();
            return;
          }
        }
        at(local).runtime.unregisterGatewayConnection(connection);
      };
    });
    return () => halves.forEach(close => close());
  }

  function deliver(key: string) {
    const queue = queues.get(key)!;
    for (const receive of queue.splice(0)) receive();
  }

  function check() {
    for (const [origin, source] of nodes) {
      const distance = new Map([[origin, 0]]);
      for (const [from, hops] of distance) {
        for (const to of ids) {
          if (hops < 8 && links.has(from + to) && !distance.has(to)) distance.set(to, hops + 1);
        }
      }
      distance.delete(origin);
      const visible = source.runtime.visiblePeers().filter(p => p.status === "connected").map(p => p.id);
      expect(visible.sort(), origin).toEqual([...distance.keys()].sort());
      for (const [target, hops] of distance) {
        let current = origin;
        const path = [origin];
        for (let i = 0; i < hops; i++) {
          const next = at(current).next(target)!;
          const label = path.join("→") + "→" + next + " toward " + target;
          expect(links.has(current + next), label).toBe(true);
          if (current !== origin) expect(at(next).runtime.authenticatesRelayedOrigin(origin, current), label).toBe(true);
          current = next;
          path.push(next);
        }
        expect(current, path.join("→")).toBe(target);
      }
    }
  }

  function settle() {
    for (let round = 0; round < 24; round++) {
      const before = packets;
      vi.advanceTimersByTime(100);
      for (const key of queues.keys()) deliver(key);
      if (before === packets && !vi.getTimerCount()) {
        check();
        for (const { runtime } of nodes.values()) runtime.broadcastPeerDirectory();
        vi.advanceTimersByTime(200);
        expect(packets).toBe(before);
        expect(vi.getTimerCount()).toBe(0);
        return { packets, rows, round };
      }
    }
    throw new Error("Directory did not quiesce after 24 rounds " + JSON.stringify({ packets, rows }));
  }

  const revision = (edge: string, id: string) => publishers.get(edge)?.snapshot().peers.get(id)?.desktop?.routeRevision;
  function replay(edge: string) {
    at(edge[1]).runtime.installNativeDirectory(edge[0], [...publishers.get(edge)!.snapshot().peers.values()]);
  }
  const delivered = (edge: string, id: string) => decoded.get(edge)?.get(id)?.desktop?.routeRevision;
  return { connect, deliver, settle, at, revision, replay, delivered, projections };
}

it("withdraws a leaf after a delayed advertisement circles a triangle", () => {
  const net = mesh("ABCX");
  const close = net.connect("AX");
  net.connect("AB");
  net.connect("BC");
  net.connect("CA");
  vi.advanceTimersByTime(100);
  net.deliver("AB");
  vi.advanceTimersByTime(100);
  net.deliver("BC");
  vi.advanceTimersByTime(100);
  net.deliver("CA");
  close();
  const { packets, rows, round } = net.settle();
  expect(packets).toBeLessThanOrEqual(24);
  expect(rows).toBeLessThanOrEqual(36);
  expect(round).toBeLessThanOrEqual(8);
});

it("authenticates both directions when opposite diamond routes arrive first", () => {
  const net = mesh("ABCD");
  for (const edge of ["AB", "BC", "CD", "DA"]) net.connect(edge);
  vi.advanceTimersByTime(100);
  net.deliver("BA");
  net.deliver("DC");
  net.settle();
});

it("keeps eight links but does not advertise a ninth as reachable", () => {
  const net = mesh("ABCDEFGHIJ");
  const { runtime } = net.at("A");
  Object.assign(runtime, { gatewayInstanceId: "B" });
  for (const edge of ["AB", "BC", "CD", "DE", "EF", "FG", "GH", "HI", "IJ"]) net.connect(edge);
  net.settle();
  expect(runtime.resourceCheckoutPeerConnected("I")).toBe(true);
  expect(runtime.resourceCheckoutPeers().has("J")).toBe(false);
  expect(runtime.resourceCheckoutPeerConnected("J")).toBe(false);
});

it("resolves colliding relay weights without dropping a peer", () => {
  const net = mesh("ABCD");
  for (const id of "ABCD") Object.assign(net.at(id).runtime, { relayWeight: 0n });
  for (const edge of ["AB", "BC", "CD", "DA"]) net.connect(edge);
  net.settle();
});

it("survives simultaneous promotion, withdrawal, replacement and late closes", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 4, maxLength: 12, size: "max" }), events => {
    const net = mesh("ABCD");
    const edges = ["AB", "BC", "CD", "DA", "AC", "BD"];
    const open = new Map<string, () => void>();
    for (const key of edges.slice(0, 4)) open.set(key, net.connect(key));
    for (const [index, event] of events.entries()) {
      const key = edges[event];
      const old = open.get(key);
      if (!old || index % 3 === 0) open.set(key, net.connect(key));
      else open.delete(key);
      old?.();
      vi.advanceTimersByTime(100);
      if (open.has(key)) net.deliver(key);
    }
    net.settle();
  }), { numRuns: Number(process.env.MBT_RUNS ?? 3) });
});

it("retains the promoted directory binding when the gateway disappears", () => {
  const net = mesh("AGCBX");
  const a = net.at("A");
  a.runtime.gatewayInstanceId = "G";
  Object.assign(net.at("G").runtime, { relayWeight: 1n });
  const drop = net.connect("AG");
  const offline = net.connect("GX");
  // C is learned before B but carries the higher weight.
  net.connect("AC");
  net.connect("CX");
  net.connect("AB");
  net.connect("BX");
  net.settle();
  expect(a.next("X")).toBe("G");
  drop();
  offline();
  expect(a.next("X")).toBe("B");
  const retire = vi.spyOn(a.runtime, "retireRelayedRoute");
  net.settle();
  net.replay("BA");
  expect(retire).not.toHaveBeenCalledWith("X");
  net.connect("AG");
  net.connect("GX");
  net.settle();
  expect(a.next("X")).toBe("G");
});

it("changes the binding through an identical next hop when a session is replaced", () => {
  const net = mesh("ABCX");
  net.connect("AB");
  net.connect("BC");
  let close = net.connect("CX");
  net.settle();
  for (let i = 0; i < 3; i++) {
    const prior = net.revision("BA", "X")!;
    const replaced = close;
    close = net.connect("CX");
    replaced();
    net.settle();
    const current = net.revision("BA", "X")!;
    expect(current).not.toBe(prior);
    expect(routeRank(current)).toEqual(routeRank(prior));
    expect(routeRank(current)?.links).toBe(2);
  }
});

it("keeps old opaque revisions usable and ignores malformed optional ranks", () => {
  const net = mesh("ABCX", "B");
  net.connect("CA");
  for (const edge of ["AB", "BC"]) net.connect(edge);
  const close = net.connect("BX");
  net.settle();
  expect(routeRank(net.revision("BA", "X")!)).toBeUndefined();
  close();
  const { packets, round } = net.settle();
  expect(packets).toBeLessThanOrEqual(24);
  expect(round).toBeLessThanOrEqual(4);
  for (const revision of ["prior", "m1.7.1", "m1.0.1.", "m1.7." + "f".repeat(25) + "." + "0".repeat(32)]) {
    expect(routeRank(revision)).toBeUndefined();
  }
});

// Use the same runtime routes for real encrypted event streams. Only the
// byte transport and the test-owned projection are supplied by the harness.
function eventLinks(net: ReturnType<typeof mesh>, edges: string[]) {
  const identities = new Map<string, Options["identity"] & { scopes: bigint }>();
  const frames: { edge: string; type: number }[] = [];
  const sessions: Session[] = [];
  function identity(id: string) {
    const prior = identities.get(id);
    if (prior) return prior;
    const { privateKey } = generateKeyPairSync("ed25519");
    const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
    const self = { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
    identities.set(id, self);
    return self;
  }
  function options(local: string, peer: string): Options {
    const { native, sessions } = net.at(local);
    return {
      identity: identity(local), pins: () => [identity(peer)], now: () => 0,
      profiles: new Map([[1, 1], [2, 1], [8, 1], [10, 1], [12, 1]]),
      features: 0x1a8n, scopes: 8191n, receiveScopes: 8191n, role: PeerRole.dual,
      ready(session) {
        sessions.set(peer, session);
        native.attach(session, false);
      },
      async handle(frame, signal, session) {
        frames.push({ edge: peer + local, type: frame.frameType });
        await native.events(frame, signal, session);
      },
    };
  }
  const port = (other: () => Session) => ({
    pause() {}, resume() {}, close() {},
    write(data: Buffer, done: () => void) {
      queueMicrotask(() => { other().receive(data); done(); });
    },
  });
  for (const [a, b] of edges) {
    const server: Session = new Session(port(() => client), options(b, a));
    const client: Session = new Session(port(() => server), options(a, b), identity(b));
    sessions.push(server, client);
  }
  return { frames, dispose: () => sessions.forEach(session => session.close()) };
}

it("forwards a subscription along only one arm, retires it on reroute and fences revocation", async () => {
  const net = mesh("ABCD");
  const edges = ["AB", "BC", "CD", "DA"];
  const [drop] = edges.map(edge => net.connect(edge));
  net.settle();
  const { frames, dispose } = eventLinks(net, edges);
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const { SUB_OPEN, EVENT_BATCH } = Pwf3FrameType.EventStream;
  const path = (type: number) => frames.filter(frame => frame.type === type).map(frame => frame.edge);
  const a = net.at("A");
  const target = { owner: "C", topic: "thread", scope: { backend: "codex", threadId: "t" } };
  type Turn = { turnId: string; items: never[] };
  const source = new ReplayLog<Turn, string[]>([], (state, event) => state.concat(event.turnId), 8, 7n);
  const publish = (turnId: string) => source.append({ turnId, items: [] });
  const failures: unknown[] = [];
  try {
    await tick();
    net.at("C").native.subscriptions.register("A", target, source);
    const view = a.native.subscriptions.create<string[], Turn>({
      ...target, read: async () => source.snapshot(), failed: reason => failures.push(reason),
      apply: (state, batch) => state.concat(batch.events.map(event => event.turnId)),
    });
    await view.resume();
    await tick();
    expect(path(SUB_OPEN)).toEqual(["AB", "BC"]);
    publish("one");
    await tick();
    expect(path(EVENT_BATCH)).toEqual(["CB", "BA"]);
    expect(view.current).toEqual(source.snapshot());
    drop();
    await tick();
    expect(failures).toHaveLength(1);
    frames.length = 0;
    publish("gap");
    await tick();
    expect(path(EVENT_BATCH)).toEqual([]);
    net.settle();
    await view.resume();
    await tick();
    expect(path(SUB_OPEN)).toEqual(["AD", "DC"]);
    frames.length = 0;
    publish("two");
    await tick();
    expect(path(EVENT_BATCH)).toEqual(["CD", "DA"]);
    expect(view.current).toEqual(source.snapshot());
    a.stored.set("C", { id: "C", label: "C", role: "dual", status: "connected", capabilities: caps });
    await a.runtime.revokePeer("C");
    net.replay("DA");
    await tick();
    expect(a.next("C")).toBeUndefined();
    expect(failures).toHaveLength(2);
    frames.length = 0;
    publish("late");
    await tick();
    expect(path(EVENT_BATCH)).toEqual([]);
    view.suspend();
  } finally {
    dispose();
  }
});

it("limits opaque-source equality to relay views and changes the salt on replacement", () => {
  const net = mesh("ABCXY", "B");
  net.connect("BA");
  net.connect("AC");
  net.connect("AY", "Y");
  net.settle();
  const close = net.connect("BX");
  net.settle();
  const before = routeRank(net.delivered("AC", "X")!)!;
  expect(before.links).toBe(2);
  expect(reflects(before, "X", "B")).toBe(true);
  expect(reflects(before, "X", "Y")).toBe(false);
  expect(reflects(before, "Y", "B")).toBe(false);
  expect(routeRank(net.delivered("AY", "X")!)).toEqual({ links: 2, weight: before.weight });
  net.connect("BX");
  close();
  net.settle();
  const after = routeRank(net.delivered("AC", "X")!)!;
  expect(after.reflection?.salt).not.toBe(before.reflection?.salt);
  expect(after.reflection?.digest).not.toBe(before.reflection?.digest);
  expect(reflects(after, "X", "B")).toBe(true);
});

it("carries both directions on two duals without a gateway", () => {
  const net = mesh("XABY");
  for (const edge of ["XA", "AB", "BY"]) net.connect(edge);
  net.settle();
  expect(net.at("X").next("Y")).toBe("A");
  expect(net.at("Y").next("X")).toBe("B");
});

it("drains both arms of a four-relay ring when an opaque peer loses its leaf", () => {
  const star = "abcdefghijklmnop";
  const net = mesh("ABCDX" + star, "B");
  for (const id of star) net.connect("D" + id);
  net.settle();
  for (const edge of ["AB", "BC", "CD", "DA"]) net.connect(edge);
  const close = net.connect("BX");
  const before = net.settle();
  close();
  const { round, rows } = net.settle();
  expect(round).toBeLessThanOrEqual(8);
  expect(rows - before.rows).toBeLessThanOrEqual(star.length + 8);
  for (const id of "ABCD") expect(net.at(id).next("X"), id).toBeUndefined();
});

it("requires a current route binding to recognize a mark beyond the first relay", () => {
  const net = mesh("ABCDXY", "B");
  for (const edge of ["BA", "AC", "CD"]) net.connect(edge);
  net.connect("CY", "Y");
  net.settle();
  net.connect("BX");
  net.settle();
  const rank = routeRank(net.delivered("CD", "X")!)!;
  const prior = net.delivered("CD", "B")!;
  expect(rank.links).toBe(3);
  expect(reflects(rank, "X", "B")).toBe(false);
  expect(reflects(rank, "X", "B", prior)).toBe(true);
  expect(reflects(rank, "X", "B", net.delivered("AC", "B"))).toBe(false);
  expect(reflects(rank, "X", "A", prior)).toBe(false);
  expect(routeRank(net.delivered("CY", "X")!)?.reflection).toBeUndefined();
  net.connect("BA");
  net.settle();
  const fresh = net.delivered("CD", "B")!;
  expect(fresh).not.toBe(prior);
  expect(reflects(rank, "X", "B", fresh)).toBe(false);
});

it("bounds reflection candidates per binding and eventually probes beyond both directory prefixes", () => {
  const bindings = new Map(Array.from({ length: 128 }, (_, i) => [String(i), { i }] as const));
  const before = new Map(bindings);
  const directories = new Map([["A", before], ["C", before]]);
  const hits = new Set<number>();
  for (let attempt = 0; attempt < 16; attempt++) {
    let visits = 0;
    findReflectionWitness("A", directories, bindings, (_, route) => {
      visits++;
      hits.add(route.i);
      return undefined;
    });
    expect(visits).toBeLessThanOrEqual(16);
  }
  expect(hits.size).toBe(bindings.size);
  for (const [id, route] of before) expect(bindings.get(id)).toBe(route);
});

it("fits the largest marked sum without wrapping or recognizing impossible ranks", () => {
  const max = (1n << 96n) - 1n;
  const { revision: binding } = nativeRouteRevision(max, undefined, "B");
  let route = nativeRouteRevision(max, undefined, "X", "B");
  for (let links = 2; links <= 7; links++) {
    const rank = routeRank(route.transit!)!;
    expect(rank.weight).toBe(BigInt(links - 1) * max);
    expect(route.transit!.length).toBeLessThanOrEqual(64);
    expect(routeRank(route.transit! + "=")).toBeUndefined();
    route = nativeRouteRevision(max, rank, "X", "A", { source: "B", binding });
  }
  expect(route.transit).toBeUndefined();
  expect(routeRank("m2.3." + Buffer.alloc(41, 255).toString("base64url"))).toBeUndefined();
});

it("ignores relayed ranks from contained sources and after local revocation", async () => {
  const net = mesh("ABX");
  const a = net.at("A");
  a.stored.set("B", { id: "B", role: "dual", status: "connected", label: "B", capabilities: caps, permissionRole: "contained" });
  net.connect("AB");
  net.connect("BX");
  vi.advanceTimersByTime(100);
  net.deliver("BA");
  expect(net.revision("BA", "X")).toBeDefined();
  expect(a.next("X")).toBeUndefined();
  expect(a.runtime.authenticatesRelayedOrigin("X", "B")).toBe(false);
  a.stored.delete("B");
  net.replay("BA");
  expect(a.next("X")).toBe("B");
  a.stored.set("X", { id: "X", role: "dual", status: "connected", label: "X", capabilities: caps });
  await a.runtime.revokePeer("X");
  net.replay("BA");
  expect(a.next("X")).toBeUndefined();
  expect(a.runtime.authenticatesRelayedOrigin("X", "B")).toBe(false);
  a.stored.delete("X");
  net.replay("BA");
  expect(a.runtime.authenticatesRelayedOrigin("X", "B")).toBe(true);
});

it("restores a direct route over a stale opaque reflection without suppressing unrelated peers", () => {
  const net = mesh("ABCDX", "B");
  const close = net.connect("BX");
  for (const edge of ["BA", "AC", "CB", "CD"]) net.connect(edge);
  net.settle();
  net.connect("CX");
  close();
  net.settle();
  expect(net.at("B").next("X")).toBe("C");
  expect(net.at("D").next("X")).toBe("C");
});

it("reprojects a retained route on relay demotion and promotion without losing concurrent removes", async () => {
  const net = mesh("ABCXY", "B");
  const a = net.at("A");
  a.stored.set("C", { id: "C", label: "C", role: "dual", status: "connected", capabilities: caps, permissionRole: "full" });
  for (const edge of ["AB", "AC", "BX"]) net.connect(edge);
  const remove = net.connect("AY");
  net.settle();
  const tagged = net.delivered("AC", "X")!;
  expect(routeRank(tagged)?.reflection).toBeDefined();
  expect(net.delivered("AC", "Y")).toBeDefined();
  remove();
  await a.runtime.setPeerRole("C", "contained");
  net.settle();
  expect(net.delivered("AC", "Y")).toBeUndefined();
  expect(net.delivered("AC", "X")).toBeDefined();
  expect(routeRank(net.delivered("AC", "X")!)?.reflection).toBeUndefined();
  expect(net.revision("AC", "X")).toBe(net.delivered("AC", "X"));
  await a.runtime.setPeerRole("C", "full");
  net.settle();
  expect(net.delivered("AC", "X")).toBe(tagged);
});

it("compares a shorter ranked path with the ranked incumbent behind an opaque offer", () => {
  const net = mesh("AOBWDX", "O");
  for (const edge of ["AO", "AB", "AW", "WD", "DX"]) net.connect(edge);
  vi.advanceTimersByTime(100);
  for (const key of ["OA", "BA", "WA", "DW"]) net.deliver(key);
  vi.advanceTimersByTime(100);
  net.deliver("WA");
  expect(net.at("A").next("X")).toBe("W");
  net.connect("OX");
  net.connect("BX");
  vi.advanceTimersByTime(100);
  net.deliver("OA");
  expect(net.at("A").next("X")).toBe("W");
  net.deliver("BA");
  expect(net.at("A").next("X")).toBe("B");
  net.replay("WA");
  expect(net.at("A").next("X")).toBe("B");
});

it("reads each subscriber enrollment once when assembling a native broadcast", () => {
  const net = mesh("ABCDE");
  for (const peer of "BCDE") net.connect("A" + peer);
  net.settle();
  const a = net.at("A");
  const before = a.lookups();
  expect([...a.runtime.directorySubscribers()]).toHaveLength(4);
  expect(a.lookups() - before).toBe(4);
});

it("projects an opaque route once per flush across relay subscribers", () => {
  const net = mesh("ABCDX", "B");
  for (const edge of ["AB", "AC", "AD"]) net.connect(edge);
  net.settle();
  net.connect("BX");
  net.settle();
  expect(net.delivered("AC", "X")).toBeDefined();
  expect(net.delivered("AC", "X")).toBe(net.delivered("AD", "X"));
  const counts = [...net.projections].filter(([key]) => key.startsWith("AX")).map(([, entries]) => entries.size);
  expect(Math.max(...counts)).toBe(1);
});
