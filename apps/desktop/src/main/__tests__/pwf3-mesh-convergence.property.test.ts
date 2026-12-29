import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DirectoryChange } from "@pwragent/owner-core/owner-directory";
import { PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, type FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import type { PeerDirectoryEntry } from "@pwragent/shared/contracts/pwf3-domain";
import { FederationRouter } from "../federation/federation-router";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import type { FederationGatewayConnection } from "../federation/federation-transport";
import { nativeEntry } from "../federation/pwf3-directory";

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
  registerGatewayConnection(connection: FederationGatewayConnection): void;
  unregisterGatewayConnection(connection: FederationGatewayConnection): void;
  installNativeDirectory(source: string, rows: readonly PeerDirectoryEntry[], removes?: readonly string[]): void;
  broadcastPeerDirectory(): void;
  visiblePeers(): FederationPeerSummary[];
  nextHopPeerId(target: string): string | undefined;
  authenticatesRelayedOrigin(origin: string, from: string): boolean;
};

const caps: FederationPeerSummary["capabilities"] = [
  "gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation", "thread_detail",
];

function node(localInstanceId: string, send: (target: string, change: DirectoryChange) => void) {
  const runtime = new DesktopFederationRuntime() as unknown as Runtime;
  const router = new FederationRouter({
    localInstanceId,
    authenticatesRelayedOrigin: (origin, from) => runtime.authenticatesRelayedOrigin(origin, from),
    resolveRelayNextHop: target => runtime.nextHopPeerId(target),
  });
  const stored = new Map<string, FederationPeerSummary>();
  Object.assign(runtime, {
    localInstanceId, router, relayWeight: BigInt(localInstanceId.charCodeAt(0)), server: {}, stopping: false,
    application: {
      directoryPort: (target: string) => ({
        start() {}, retire() {}, publish: (change: DirectoryChange) => send(target, change),
      }),
      directorySupport: () => undefined,
      client: () => undefined,
      refreshNative() {},
    },
    store: () => ({ getPeer: (id: string) => stored.get(id), listPeers: () => [...stored.values()] }),
    defaultPeerLabel: (id: string) => id,
    defaultPeerRole: () => "dual",
    celestialAssignments: new Map(),
    shortNames: { shortLabelFor: () => undefined },
    publishPeerStatus: () => false,
    publishPeerLabelsChanged() {},
    scheduleOutpostModelProxyReconcileIfConfigured() {},
    declareMemberRole() {},
  });
  const next = (id: string) => router.getConnection(id)?.peerId ?? runtime.nextHopPeerId(id);
  return { runtime, router, stored, next };
}

// Bidirectional physical links are the only input to the reachability oracle.
// A replacement gets fresh FIFO queues. Late closes retain their old binding.
function mesh(ids: string) {
  const links = new Map<string, FederationGatewayConnection>();
  const queues = new Map<string, (() => void)[]>();
  const nodes = new Map<string, ReturnType<typeof node>>();
  const at = (id: string) => nodes.get(id)!;
  let generation = 0;
  let packets = 0;
  let rows = 0;
  for (const id of ids) nodes.set(id, node(id, (target, change) => {
    const upserts = change.upserts.map(row => nativeEntry(row));
    packets++;
    rows += upserts.length + change.removes.length;
    queues.get(id + target)!.push(() =>
      at(target).runtime.installNativeDirectory(id, upserts, change.initial ? undefined : change.removes));
  }));

  function connect(edge: string) {
    const halves = [edge, edge[1] + edge[0]].map(key => {
      const [local, peerId] = key;
      const connection: FederationGatewayConnection = {
        sessionId: String(++generation),
        peerId, wireVersion: 3, capabilities: caps, navigationQueryProtocol: 2,
        sendEnvelope() { throw new Error("unexpected legacy packet"); }, close() {},
      };
      links.set(key, connection);
      queues.set(key, []);
      at(local).runtime.registerGatewayConnection(connection);
      return () => {
        if (links.get(key) === connection) {
          links.delete(key);
          queues.delete(key);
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

  return { connect, deliver, settle, at, links };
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
  net.settle();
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
  for (const edge of ["AB", "BC", "CD", "DE", "EF", "FG", "GH", "HI", "IJ"]) net.connect(edge);
  net.settle();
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
