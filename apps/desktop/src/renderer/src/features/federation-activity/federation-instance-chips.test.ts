import type { FederationActiveConnection, FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { federationInstanceChips } from "./FederationInstanceChips";

/**
 * The scan the index replaced, kept as the oracle: the first socket found
 * for a peer, then every socket from an instance the directory does not
 * list. Indexing must not change which instances appear, how they read,
 * or which socket each one carries.
 */
function scanReference(health: FederationHealthStatus) {
  const serving = health.enabled && !health.leaseHolder;
  const connections = serving ? health.activeConnections ?? [] : [];
  const chips = health.peers.filter((peer) => peer.id !== health.instanceId).map((peer) => {
    const connection = connections.find((candidate) => candidate.peerId === peer.id);
    return { instanceId: peer.id, online: serving && (Boolean(connection) || peer.status === "connected"), connection };
  });
  for (const connection of connections) {
    if (chips.some((chip) => chip.instanceId === connection.peerId)) continue;
    chips.push({ instanceId: connection.peerId, online: true, connection });
  }
  return chips;
}

const ids = ["local", "a", "b", "c", "d"] as const;
const health = fc.record({
  enabled: fc.boolean(),
  leased: fc.boolean(),
  peers: fc.uniqueArray(fc.record({ id: fc.constantFrom(...ids), connected: fc.boolean() }), { selector: (peer) => peer.id, maxLength: 5 }),
  // Duplicate sockets for one peer and sockets from unlisted peers both occur.
  sockets: fc.array(fc.record({ peerId: fc.constantFrom(...ids, "e"), port: fc.integer({ min: 1, max: 9 }) }), { maxLength: 8 }),
}).map(({ enabled, leased, peers, sockets }): FederationHealthStatus => ({
  enabled,
  role: "gateway",
  status: "connected",
  instanceId: "local",
  ...(leased ? { leaseHolder: { instanceId: "other-window" } } : {}),
  peers: peers.map((peer) => ({ id: peer.id, label: `Peer ${peer.id}`, role: "client", status: peer.connected ? "connected" : "disconnected", capabilities: [] })),
  activeConnections: sockets.map((socket): FederationActiveConnection => ({
    peerId: socket.peerId, direction: "incoming", remoteAddress: `192.168.1.20:${socket.port}`, localAddress: "192.168.1.10:47830",
  })),
}));

/** Which instance, whether it is online, and which socket it carries. */
const shape = (chips: Array<{ instanceId: string; online: boolean; connection?: FederationActiveConnection }>) =>
  chips.map((chip) => [chip.instanceId, chip.online, chip.connection?.remoteAddress]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

describe("federationInstanceChips", () => {
  it("agrees with a front-to-back scan of the sockets", () => {
    fc.assert(fc.property(health, (input) => {
      expect(shape(federationInstanceChips(input))).toEqual(shape(scanReference(input)));
    }));
  });

  it("keeps the first socket when a peer has two, and lists an unlisted peer once", () => {
    const input: FederationHealthStatus = {
      enabled: true, role: "gateway", status: "connected", instanceId: "local",
      peers: [{ id: "a", label: "Peer a", role: "client", status: "connected", capabilities: [] }],
      activeConnections: [
        { peerId: "a", direction: "incoming", remoteAddress: "192.168.1.20:1", localAddress: "192.168.1.10:47830" },
        { peerId: "a", direction: "incoming", remoteAddress: "192.168.1.20:2", localAddress: "192.168.1.10:47830" },
        { peerId: "e", direction: "incoming", remoteAddress: "192.168.1.30:1", localAddress: "192.168.1.10:47830" },
        { peerId: "e", direction: "incoming", remoteAddress: "192.168.1.30:2", localAddress: "192.168.1.10:47830" },
      ],
    };
    expect(shape(federationInstanceChips(input))).toEqual([["a", true, "192.168.1.20:1"], ["e", true, "192.168.1.30:1"]]);
  });

  // A gateway holds one socket per client and the popover rebuilds these
  // chips on every render. The per-peer scan read 160,400 socket ids for
  // 400 clients (and 401,000 for 400 unlisted ones); the index reads each once.
  it("reads each socket's peer id a bounded number of times as the federation grows", () => {
    const reads = (clients: number, listed: boolean) => {
      let count = 0;
      const input: FederationHealthStatus = {
        enabled: true, role: "gateway", status: "connected", instanceId: "local",
        peers: listed ? Array.from({ length: clients }, (_, index) => ({
          id: `p${index}`, label: `Peer ${index}`, role: "client" as const, status: "connected" as const, capabilities: [],
        })) : [],
        activeConnections: Array.from({ length: clients }, (_, index) => {
          const socket = { direction: "incoming", remoteAddress: "192.168.1.20:1", localAddress: "192.168.1.10:47830" };
          return Object.defineProperty(socket, "peerId", { enumerable: true, get: () => { count += 1; return `p${index}`; } }) as FederationActiveConnection;
        }),
      };
      federationInstanceChips(input);
      return count;
    };
    for (const listed of [true, false]) {
      expect(reads(400, listed)).toBeLessThanOrEqual(8 * 400);
    }
  });
});
