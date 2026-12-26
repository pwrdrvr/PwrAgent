import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationActiveConnection, FederationHealthStatus, FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { formatPwf3CoreFeatures, type Pwf3LiveSessions } from "../federation/pwf3-live-sessions";
import { dstRunCount } from "./helpers/dst-kit";

type Carrier = "socket" | "relay" | "direct-lan" | "direct-wan" | "vpn" | "turn-udp";
type Direction = "incoming" | "outgoing";
type Command =
  | { kind: "open"; direction: Direction; peer: number; carrier: Carrier }
  | { kind: "move"; direction: Direction; peer: number; carrier: Carrier }
  /** A new session takes the link over: it registers, then its predecessor closes. */
  | { kind: "upgrade"; direction: Direction; peer: number; carrier: Carrier }
  | { kind: "abort"; direction: Direction; peer: number }
  /** The runtime hears of a lost session in a later task than the session registry. */
  | { kind: "settle" }
  | { kind: "gossip"; peer: number; via: number; claims?: number };

const ids = ["gateway", "hub", "one", "two"];
const gatewayId = ids[0]!;
/** Known only from a relay's directory: its row is the gossiped one, field for field. */
const unenrolledId = ids[3]!;
type Fake = { session: Session; stop: AbortController; carrier: Carrier };

type Stub = {
  localInstanceId: string;
  router: { listConnections(): object[]; getConnection(id: string): object | undefined };
  store(): { listPeers(): FederationPeerSummary[]; getPeer(id: string): FederationPeerSummary | undefined };
  remotePeerDirectory: Map<string, FederationPeerSummary>;
  remotePeerRoutes: Map<string, string>;
  liveSessions: Pwf3LiveSessions;
  client?: { wireVersion: number };
  gatewayInstanceId?: string;
  configuredGatewayInstanceId(): string | undefined;
  gatewayUrl?: string;
  pwf3Session?: Session;
  readRuntimeConfig(): object;
  readClientEnrollment(): undefined;
  activeCelestialAssignments(): [];
  health(): Promise<FederationHealthStatus>;
};

const row = (id: string, status: "connected" | "disconnected"): FederationPeerSummary =>
  ({ id, label: id, role: "dual", status, capabilities: [] });

function world(peers = ids) {
  const reads = { rows: 0, lists: 0 };
  const links = new Map<string, Fake>();
  const lost: (() => void)[] = [];
  const stored = new Map(peers.filter(id => id !== unenrolledId).map(id => [id, row(id, "disconnected")]));
  const linked = (id: string) => links.has(`incoming:${id}`) || links.has(`outgoing:${id}`);
  const connection = (id: string) => linked(id) ? { peerId: id, wireVersion: 3, capabilities: ["gateway_relay"] } : undefined;
  const runtime = new DesktopFederationRuntime() as unknown as Stub;
  runtime.localInstanceId = "local";
  runtime.gatewayInstanceId = gatewayId;
  // Reads the profile database until this run has reached the gateway.
  runtime.configuredGatewayInstanceId = () => { reads.rows += 1; return gatewayId; };
  runtime.router = {
    getConnection: connection,
    listConnections: () => peers.flatMap(id => connection(id) ?? []),
  };
  runtime.store = () => ({
    listPeers: () => { reads.lists += 1; return [...stored.values()]; },
    getPeer: id => { reads.rows += 1; return stored.get(id); },
  });
  runtime.readRuntimeConfig = () => ({ mode: "dual", publicUrl: "", gatewayEndpoints: [], cloudflareAccessOAuthEnabled: false });
  runtime.readClientEnrollment = () => undefined;
  runtime.activeCelestialAssignments = () => [];
  return { runtime, reads, links, lost, stored };
}

/** Each half of a dual dial negotiates its own features. */
const negotiated = { incoming: 1n, outgoing: 2n };

function fake(peer: string, carrier: Carrier, direction: Direction): Fake {
  const stop = new AbortController();
  const link = { stop, carrier } as Fake;
  link.session = {
    peer, signal: stop.signal, features: negotiated[direction], sessionBindingId: Buffer.alloc(32),
    get carrier() { return ["socket", "relay"].includes(link.carrier) ? "websocket" : "quic"; },
    get relayed() { return link.carrier === "relay"; },
    get ingress() { return link.carrier === "socket" ? { remoteAddress: "192.168.1.20:5000" } : undefined; },
    get carrierPath() {
      return ["socket", "relay"].includes(link.carrier) ? undefined
        : { kind: link.carrier === "vpn" ? "direct-wan" : link.carrier, ...(link.carrier === "vpn" && { vpn: true }), rttMs: 5, changes: 0 };
    },
  } as unknown as Session;
  return link;
}

const shown = ({ path }: FederationActiveConnection): Carrier =>
  !path ? "socket" : path.kind === "connect-relay" ? "relay" : path.vpn ? "vpn" : path.kind;

async function replay(commands: Command[]) {
  const { runtime, links, lost, stored } = world();
  const settle = () => { for (const run of lost.splice(0)) run(); };
  /** The registry holds one session per peer: the last to register. */
  const latest = new Map<string, Fake>();
  const register = (link: Fake, way: Direction) => {
    latest.set(link.session.peer!, link);
    runtime.liveSessions.open(link.session, way);
  };
  const check = async (step: number | string) => {
    const { activeConnections = [], peers } = await runtime.health();
    const rows = activeConnections.map(c => `${c.direction}:${c.peerId}`);
    expect(new Set(rows).size, `${step}: one row per link`).toBe(rows.length);
    // An incoming session that lost its registry entry to a later one is about to close.
    const owed = [...links].filter(([key, link]) => key.startsWith("outgoing:") || latest.get(link.session.peer!) === link);
    expect(owed.map(([key]) => key).filter(key => !rows.includes(key)), `${step}: links without a row`).toEqual([]);
    for (const [index, connection] of activeConnections.entries()) {
      const link = links.get(rows[index]!);
      // A lost outgoing session keeps its row until the runtime hears of it.
      if (!link) expect([step, connection.direction, lost.length > 0]).toEqual([step, "outgoing", true]);
      else expect([step, rows[index], shown(connection), connection.carrier, connection.pwf3Features])
        .toEqual([step, rows[index], link.carrier, link.session.carrier, formatPwf3CoreFeatures(link.session.features)]);
    }
    for (const peer of peers) {
      const direct = links.has(`incoming:${peer.id}`) || links.has(`outgoing:${peer.id}`);
      const relay = peer.viaPeerId;
      if (relay) expect([step, peer.id, direct, links.has(`incoming:${relay}`) || links.has(`outgoing:${relay}`)])
        .toEqual([step, peer.id, false, true]);
    }
  };
  for (const [step, command] of commands.entries()) {
    if (command.kind === "settle") settle();
    else if (command.kind === "gossip") {
      const id = ids[command.peer]!;
      if (command.peer === command.via) continue;
      runtime.remotePeerDirectory.set(id, {
        ...row(id, "connected"), ...(command.claims !== undefined && { viaPeerId: ids[command.claims]! }),
      });
      runtime.remotePeerRoutes.set(id, ids[command.via]!);
    } else {
      // Only the configured gateway is ever dialed.
      const id = command.direction === "outgoing" ? gatewayId : ids[command.peer]!;
      const key = `${command.direction}:${id}`;
      const link = links.get(key);
      if (command.kind === "open") {
        // The runtime finishes with one outgoing session before it dials again.
        if (link) continue;
        if (command.direction === "outgoing") settle();
        // No machine holds a direct link before it enrolls.
        stored.set(id, row(id, "disconnected"));
        const next = fake(id, command.carrier, command.direction);
        links.set(key, next);
        register(next, command.direction);
        runtime.remotePeerRoutes.delete(id);
        if (command.direction === "outgoing") {
          Object.assign(runtime, { pwf3Session: next.session, client: { wireVersion: 3 }, gatewayUrl: "pwrdrvr-connect://gateway" });
        }
      } else if (link && command.kind === "upgrade") {
        const next = fake(id, command.carrier, command.direction);
        // The registry has the successor at once; the runtime adopts it next.
        if (command.direction === "incoming") links.set(key, next);
        register(next, command.direction);
        await check(`${step}: both sessions open`);
        links.set(key, next);
        if (command.direction === "outgoing") Object.assign(runtime, { pwf3Session: next.session });
        link.stop.abort();
      } else if (link && command.kind === "move") {
        // A carrier never turns into another kind of carrier under one session.
        if ((link.session.carrier === "quic") === !["socket", "relay"].includes(command.carrier) && link.session.carrier === "quic") {
          link.carrier = command.carrier;
        }
      } else if (link) {
        links.delete(key);
        link.stop.abort();
        if (command.direction === "outgoing") lost.push(() => {
          if (runtime.pwf3Session === link.session) Object.assign(runtime, { pwf3Session: undefined, client: undefined });
        });
      }
    }
    await check(step);
  }
}

afterEach(() => { vi.restoreAllMocks(); });

const peer = fc.nat({ max: ids.length - 1 });
const carrier = fc.constantFrom<Carrier>("socket", "relay", "direct-lan", "direct-wan", "vpn", "turn-udp");
const direction = fc.constantFrom<Direction>("incoming", "outgoing");
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("open" as const), direction, peer, carrier }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("move" as const), direction, peer, carrier }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("upgrade" as const), direction, peer, carrier }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("abort" as const), direction, peer }) },
  { weight: 1, arbitrary: fc.constant({ kind: "settle" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("gossip" as const), peer, via: peer, claims: fc.option(peer, { nil: undefined }) }) },
);

it("shows each link its own route, and names only live relays", async () => {
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 20, size: "max" }), replay), {
    numRuns: dstRunCount(5),
  });
});

const relayed: Command = { kind: "open", direction: "incoming", peer: 0, carrier: "relay" };
it.each<[string, Command[]]>([
  // The registry holds one entry per peer, so the outgoing row read "relay",
  // and later listed the incoming session's features.
  ["two computers that dial each other", [{ kind: "open", direction: "outgoing", peer: 0, carrier: "socket" }, relayed]],
  ["a socket that hands over to native QUIC", [
    { kind: "open", direction: "outgoing", peer: 0, carrier: "socket" },
    { kind: "upgrade", direction: "outgoing", peer: 0, carrier: "direct-lan" },
  ]],
  // The claim reached health as if this instance had seen the hub relay it.
  ["a directory row that names its own relay", [{ kind: "gossip", peer: 3, via: 1, claims: 2 }]],
])("holds for %s", async (_, commands) => { await replay(commands); });

it("reads the peer table a fixed number of times, however many peers a gateway relays", async () => {
  const cost = async (count: number) => {
    const far = Array.from({ length: count }, (_, index) => `far-${index}`);
    const { runtime, reads, links } = world([gatewayId, ...far]);
    runtime.gatewayInstanceId = undefined;
    const link = fake(gatewayId, "socket", "outgoing");
    links.set(`outgoing:${gatewayId}`, link);
    for (const id of far) {
      runtime.remotePeerDirectory.set(id, row(id, "connected"));
      runtime.remotePeerRoutes.set(id, gatewayId);
    }
    const { peers } = await runtime.health();
    expect(peers.filter(entry => entry.viaPeerId === gatewayId)).toHaveLength(count);
    return reads.rows + reads.lists;
  };
  const costs = [await cost(10), await cost(20), await cost(40)];
  expect(new Set(costs).size, `reads at 10, 20 and 40 peers: ${costs.join(", ")}`).toBe(1);
});
