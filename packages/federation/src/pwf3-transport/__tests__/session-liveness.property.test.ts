import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { fields, Session, type Port } from "../session";

// The promise: a session ends for silence, and only for silence. Every 20 s it
// pings. The ping waits its turn behind the frame being sent, and the answer
// behind the frame the peer is sending. On a slow carrier, such as the Connect
// relay at a low rate, either can take longer than 20 s while the frame's
// records keep moving.

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}
const host = identity("host");
const viewer = identity("viewer");
const interval = 20000;
// Zeros would compress to one small record.
const noise = Buffer.alloc(250_000);
for (let index = 0, state = 1; index < noise.length; index++) noise[index] = (state = (Math.imul(state, 1103515245) + 12345) >>> 0) >>> 16;
const sides = ["client", "server"] as const;
type Side = typeof sides[number];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

type Step = { wait: number; toServer: number; toClient: number; call?: number };

/**
 * Two sessions over a carrier that keeps the order and delivers when it is told
 * to. A paced carrier takes the next record only once the last one arrived, as
 * the relay does when it holds a sender to its share.
 */
async function replay(steps: readonly Step[], paced: boolean) {
  const started = Date.now();
  const arriving: Record<Side, { bytes: Buffer; sent?: () => void }[]> = { client: [], server: [] };
  const heard: Record<Side, number> = { client: started, server: started };
  const taken: Record<Side, number> = { client: started, server: started };
  const closed: Partial<Record<Side, { code: E; at: number }>> = {};
  const calls: number[] = [];
  const port = (from: Side, to: Side): Port => ({
    pause() {}, resume() {},
    close(code) { closed[from] ??= { code, at: Date.now() }; },
    write(bytes, done) {
      const sent = () => {
        taken[from] = Date.now();
        done();
      };
      arriving[to].push({ bytes, sent: paced ? sent : undefined });
      if (!paced) void Promise.resolve().then(sent);
    },
  });
  const shared = { features: 259n, receiveScopes: 8191n, scopes: 8191n, profiles: new Map([[1, 2], [10, 1], [11, 1]]), now: () => Date.now() };
  let reply = 1;
  const sessions: Record<Side, Session> = {
    server: new Session(port("server", "client"), {
      ...shared, identity: host, pins: () => [{ ...viewer, revoked: false }],
      handle: async (frame, _signal, session) => {
        if (frame.lane !== 2 || frame.frameType !== 1) return;
        calls.push(frame.streamId);
        session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(noise.subarray(0, reply)) });
      },
    }),
    client: undefined as never,
  };
  sessions.client = new Session(port("client", "server"), {
    ...shared, features: 261n, profiles: new Map(shared.profiles).set(1, 1), identity: viewer, pins: () => [host], handle: async () => {},
  }, host);
  const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
  async function deliver(to: Side, count: number) {
    for (let delivered = 0; delivered < count && arriving[to].length; delivered++) {
      const { bytes, sent } = arriving[to].shift()!;
      if (!closed[to]) {
        sessions[to].receive(bytes);
        heard[to] = Date.now();
      }
      sent?.();
      await settle();
    }
  }
  function check() {
    for (const side of sides) {
      const end = closed[side];
      // Nothing reached it for a whole interval. It waits no longer than two
      // once nothing reaches it and the carrier takes nothing from it either.
      if (end) expect({ side, code: end.code, quiet: end.at - heard[side] >= interval }).toEqual({ side, code: E.ERR_PEER_DISCONNECTED, quiet: true });
      else expect({ side, stalledFor: Date.now() - Math.max(heard[side], taken[side]) <= 2 * interval }).toEqual({ side, stalledFor: true });
    }
  }
  // The handshake and the first frames, on a carrier that is fast for now.
  for (let round = 0; round < 8; round++) {
    await deliver("server", Infinity);
    await deliver("client", Infinity);
  }
  expect(closed).toEqual({});
  let next = 1;
  for (const { wait, toServer, toClient, call } of steps) {
    if (call !== undefined && !closed.client) {
      reply = call;
      // More than the queue takes is refused to the caller, which ends nothing.
      sessions.client.request(next++, "navigation.read", 3_600_000, noise.subarray(0, call), sessions.client.signal);
      await settle();
    }
    await deliver("server", toServer);
    await deliver("client", toClient);
    check();
    await vi.advanceTimersByTimeAsync(wait);
    check();
  }
  return { closed, calls, arriving, deliver, check };
}

// The reply of 250,000 bytes goes out as four records, and one reaches the
// client every 10 s. The answer to the client's ping waits behind them for
// longer than an interval.
const slow: Step[] = [
  { wait: 0, toServer: 8, toClient: 0, call: 250_000 },
  ...Array.from({ length: 12 }, (): Step => ({ wait: 10000, toServer: 8, toClient: 1 })),
];

it("keeps a session whose ping waits behind a frame that is still arriving", async () => {
  const link = await replay(slow, true);
  expect(link.closed).toEqual({});
  // The carrier catches up, and nothing was lost.
  for (let round = 0; round < 8; round++) {
    await link.deliver("server", Infinity);
    await link.deliver("client", Infinity);
  }
  expect(link.calls).toEqual([1]);
  expect(link.closed).toEqual({});
});

// The server's ping waits behind its reply, which the carrier takes a record of
// every 15 s, and the client has nothing to say until the reply is complete.
it("keeps a session whose ping waits behind the frame it is sending to a quiet peer", async () => {
  const link = await replay([
    { wait: 0, toServer: 8, toClient: 0, call: 250_000 },
    ...Array.from({ length: 5 }, (): Step => ({ wait: 15000, toServer: 0, toClient: 1 })),
  ], true);
  expect(link.closed).toEqual({});
  for (let round = 0; round < 8; round++) {
    await link.deliver("server", Infinity);
    await link.deliver("client", Infinity);
  }
  expect(link.calls).toEqual([1]);
  expect(link.closed).toEqual({});
});

it("ends a session at the second check after its peer goes silent", async () => {
  const link = await replay([...slow, { wait: 2 * interval, toServer: 0, toClient: 0 }], true);
  expect(Object.keys(link.closed).sort()).toEqual(["client", "server"]);
});

// Found by the property below. The client's request and ping are still on their
// way after 40 s, and it heard the server's own ping 15 s before the check.
it("keeps a session that heard its peer while its own ping is still on the way", async () => {
  const link = await replay([
    { wait: interval, toServer: 0, toClient: 0, call: 1 }, { wait: 5000, toServer: 0, toClient: 0 },
    { wait: interval, toServer: 0, toClient: 1 },
  ], false);
  // The server heard nothing at all, so it is right to end.
  expect(Object.keys(link.closed)).toEqual(["server"]);
});

it("ends a session for silence, and only for silence", async () => {
  const step = fc.record({
    wait: fc.constantFrom(0, 1, 5000, 10000, interval - 1, interval, interval + 1),
    toServer: fc.integer({ min: 0, max: 3 }), toClient: fc.integer({ min: 0, max: 3 }),
    call: fc.option(fc.constantFrom(1, 70_000, 250_000), { nil: undefined }),
  });
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40, size: "max" }), fc.boolean(), async (steps, paced) => {
    await replay(steps, paced);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
