import { createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { Pwf3CoreFeature, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { decodeHello, encodeHello, initiateExporter, respondExporter } from "../../pwf3-crypto/exporter-auth";
import type { Pin } from "../../pwf3-crypto/index";
import type { Pwf3Frame } from "../../pwf3/codec";
import { fields, type Options, type Session } from "../../pwf3-transport/session";
import { bindLanes } from "../carrier";
import { LaneNetwork } from "./lane-network";

function identity(id: string, scopes = 8191n) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

const host = identity("host");
const viewer = identity("viewer");
const stranger = identity("viewer");
const exporter = randomBytes(32);

const base = () => ({
  features: 256n | 128n | 1n, scopes: 8191n, receiveScopes: 8191n, now: () => performance.now(),
  profiles: new Map([[1, 2], [2, 1], [3, 1], [4, 1], [10, 1], [11, 1]]), handle: async () => {},
});

const chunk = new Map<number, DetCbor>([[1, 0], [2, new Uint8Array(1)], [3, true]]);

interface Setup {
  pick?: (bound: number) => number;
  exporters?: [Buffer, Buffer];
  pins?: () => Pin[];
  dialer?: typeof viewer;
  pinned?: typeof host;
  host?: Partial<Options>;
  viewer?: Partial<Options>;
}

async function connect({ pick = bound => bound - 1, exporters = [exporter, exporter], pins = () => [viewer],
  dialer = viewer, pinned = host, ...options }: Setup = {}) {
  const network = new LaneNetwork(exporters, pick);
  const client = bindLanes(network.ends[0], {
    ...base(), identity: dialer, pins: () => [pinned], ...options.viewer,
  }, { pin: pinned });
  const server = bindLanes(network.ends[1], { ...base(), identity: host, pins, ...options.host });
  const results = Promise.allSettled([client, server]);
  await network.drain();
  const [a, b] = await results;
  return { network, client: a, server: b };
}

async function established(setup?: Setup) {
  const { network, client, server } = await connect(setup);
  if (client.status === "rejected") throw client.reason;
  if (server.status === "rejected") throw server.reason;
  await network.drain();
  expect(client.value.peerRole).toBeDefined();
  expect(server.value.peerRole).toBeDefined();
  return { network, client: client.value, server: server.value };
}

it("authenticates both pinned peers and narrows to the pinned grant", async () => {
  const { client, server } = await established({ pins: () => [{ ...viewer, scopes: 3n }] });
  expect([client.peer, server.peer]).toEqual(["host", "viewer"]);
  expect(client.scopes).toBe(3n);
  expect(server.scopes).toBe(3n);
  expect(client.sessionBindingId!.equals(server.sessionBindingId!)).toBe(true);
  client.close();
  server.close();
});

it.each([
  // An interceptor that terminates TLS holds a different exporter on each side.
  ["terminated TLS", { exporters: [randomBytes(32), randomBytes(32)] }],
  ["an unpinned dialer key", { dialer: stranger }],
  ["a revoked dialer", { pins: () => [{ ...viewer, revoked: true }] }],
  ["an unknown dialer", { pins: () => [] }],
  ["another host key", { pinned: { ...host, key: stranger.key } }],
] as [string, Setup][])("refuses %s on both ends without starting a session", async (_, setup) => {
  const ready = vi.fn();
  const { client, server } = await connect({ ...setup, host: { ready }, viewer: { ready } });
  expect([client.status, server.status]).toEqual(["rejected", "rejected"]);
  expect(ready).not.toHaveBeenCalled();
});

it("binds every negotiated field and direction to the proof", () => {
  const offer = base();
  const exchange = initiateExporter(viewer, offer, host, exporter);
  const accepted = respondExporter(host, offer, [viewer], exporter, exchange.hello);
  const { ack } = accepted;
  expect(exchange.accept(ack).sessionBindingId.equals(accepted.sessionBindingId)).toBe(true);
  const profiles = new Map([[1, 1]]);
  for (const change of [{ features: 256n }, { scopes: 1n }, { profiles }, { peer: { id: "other", key: viewer.key } }]) {
    expect(() => respondExporter(host, offer, [viewer], exporter, encodeHello({ ...decodeHello(exchange.hello), ...change }))).toThrow();
    expect(() => exchange.accept(encodeHello({ ...decodeHello(ack), ...change }))).toThrow();
  }
  // A proof cannot be reflected, or answer a different offer.
  expect(() => exchange.accept(exchange.hello)).toThrow();
  const other = initiateExporter(viewer, { ...offer, scopes: 1n }, host, exporter);
  expect(() => other.accept(ack)).toThrow();
});

type Step = "terminal" | "exit" | "bulk" | "rpc";

it("keeps each terminal ordered through reset while RPC and bulk lanes reorder", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom<Step>("terminal", "exit", "bulk", "rpc"), { minLength: 1, maxLength: 20 }),
    fc.infiniteStream(fc.nat()), async (steps, choices) => {
      const seen: string[] = [];
      const { network, client, server } = await established({
        pick: bound => choices.next().value % bound,
        host: { handle: async (frame: Pwf3Frame, _signal, session: Session) => {
          seen.push(frame.lane + ":" + frame.streamId + ":" + frame.frameType);
          if (frame.lane === 2 && frame.frameType === 1) {
            session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(1) });
          }
        } },
      });
      let terminal = 1;
      const realtime = new Map<number, string[]>();
      const requests: string[] = [];
      for (const step of steps) {
        if (step === "terminal" || step === "exit") {
          const frameType = step === "terminal" ? 1 : 6;
          const events = realtime.get(terminal) ?? [];
          events.push("4:" + terminal + ":" + frameType);
          realtime.set(terminal, events);
          client.send({ lane: 4, frameType, streamId: terminal, flags: 0, payload: Buffer.alloc(9) });
          if (step === "exit") terminal += 2;
        } else if (step === "bulk") {
          client.send({ lane: 5, frameType: 1, streamId: 5, flags: 0, payload: Buffer.alloc(60000) });
        } else {
          const id = client.allocateRpcId();
          const method = "navigation.read";
          client.request(id, method, 60000, chunk, client.signal);
          requests.push("2:" + id + ":1");
        }
      }
      await network.drain();
      expect(client.closeCode).toBeUndefined();
      expect(server.closeCode).toBeUndefined();
      expect(seen.filter(key => key.startsWith("2:"))).toEqual(requests);
      for (const [id, order] of realtime) {
        expect(seen.filter(key => key.startsWith("4:" + id + ":"))).toEqual(order);
      }
      client.close();
      server.close();
    }), { numRuns: 25 });
});

it("answers an RPC while bulk data is lost", async () => {
  const replies: number[] = [];
  const { network, client, server } = await established({
    host: { handle: async (frame, _signal, session) => {
      if (frame.lane === 2) session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(1) });
    } },
    viewer: { handle: async frame => { if (frame.lane === 2) replies.push(frame.streamId); } },
  });
  network.stall(5);
  client.send({ lane: 5, frameType: 1, streamId: 5, flags: 0, payload: Buffer.alloc(200000) });
  const id = client.allocateRpcId();
  client.request(id, "navigation.read", 60000, chunk, client.signal);
  await network.drain();
  expect(replies).toEqual([id]);
  client.close();
  server.close();
});

it("serves RPC and terminal input while an entire negotiated bulk window waits for disk", async () => {
  const features = base().features | Pwf3CoreFeature.CORE_BULK_WINDOW;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const seen: number[] = [];
  const { network, client, server } = await established({
    host: { features, handle: async (frame, _signal, session) => {
      if (frame.lane === 5) return gate;
      if (frame.lane === 4) seen.push(4);
      if (frame.lane === 2) session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(1) });
    } },
    viewer: { features, handle: async frame => { if (frame.lane === 2) seen.push(2); } },
  });
  try {
    for (let i = 0; i < 32; i++) {
      await client.sendStream({ lane: 5, frameType: 2, streamId: 5, flags: 0, payload: Buffer.alloc(262144 - 16, i) });
    }
    await network.drain();
    expect(client["mux"].credit.bulkAvailable).toBe(0);
    client.request(client.allocateRpcId(), "navigation.read", 60000, chunk, client.signal);
    client.send({ lane: 4, frameType: 1, streamId: 1, flags: 0, payload: Buffer.alloc(9) });
    await network.drain();
    expect(seen.sort()).toEqual([2, 4]);
    release();
    await network.drain();
    expect(client["mux"].credit.bulkAvailable).toBe(8 * 1024 * 1024);
  } finally {
    release();
    client.close();
    server.close();
  }
});

it("applies a grant change after the data sent under the old grant", async () => {
  let pin: Pin = viewer;
  const seen: number[] = [];
  const { network, client, server } = await established({
    pins: () => [pin], viewer: { handle: async frame => { seen.push(frame.lane); } },
  });
  network.stall(5);
  server.send({ lane: 5, frameType: 1, streamId: 5, flags: 0, payload: Buffer.alloc(10) });
  pin = { ...viewer, scopes: 8191n & ~512n };
  server.refresh();
  await network.drain();
  expect(client.scopes).toBe(8191n);
  network.restore(5);
  await network.drain();
  expect(client.scopes).toBe(8191n & ~512n);
  expect(seen).toEqual([5]);
  expect(client.closeCode).toBeUndefined();
  pin = { ...viewer, revoked: true };
  server.refresh();
  expect(server.closeCode).toBe(E.ERR_PEER_REVOKED);
  await network.drain();
  expect(client.closeCode).toBeDefined();
});

it("closes on a frame sent on the wrong lane", async () => {
  const { network, client, server } = await established();
  network.ends[0].streams[2]!.write(Buffer.concat([Buffer.from([0]), Buffer.from("5057463303020001000000000000000", "hex")]));
  network.ends[0].streams[2]!.write(Buffer.alloc(40));
  await network.drain();
  expect(server.closeCode).toBe(E.ERR_PROTOCOL_VIOLATION);
  client.close();
});
