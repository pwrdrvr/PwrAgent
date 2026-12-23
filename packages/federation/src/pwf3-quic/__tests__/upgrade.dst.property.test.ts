import { createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { setImmediate as turn } from "node:timers/promises";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fields, Session, type Options } from "../../pwf3-transport/session";
import type { LaneLink } from "../carrier";
import type { LinkOptions } from "../link-process";
import { acceptUpgrades, dialUpgrade } from "../upgrade";
import { LaneNetwork } from "./lane-network";

// Real sessions, real upgrade code and a simulated network. Only the link
// process is replaced: both ends get the lanes of one LaneNetwork.
const link = vi.hoisted(() => ({ open: undefined as unknown as (options: LinkOptions) => Promise<LaneLink> }));
vi.mock("../link-process", async original => ({
  ...await original<typeof import("../link-process")>(),
  openLink: (options: LinkOptions) => link.open(options),
}));

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] }); });
afterEach(() => { vi.useRealTimers(); });

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}
const host = identity("host");
const viewer = identity("viewer");
const requestBody = new Map<number, DetCbor>([[1, 0], [2, new Uint8Array(1)], [3, true]]);

// The first six run the network and the clock. The rest are application work.
type Step = "socket" | "lane" | "time" | "lose-link" | "call-host" | "call-viewer" | "reply";
const step = fc.oneof(
  { weight: 6, arbitrary: fc.constant<Step>("socket") }, { weight: 12, arbitrary: fc.constant<Step>("lane") },
  { weight: 2, arbitrary: fc.constant<Step>("time") }, { weight: 3, arbitrary: fc.constant<Step>("call-host") },
  { weight: 2, arbitrary: fc.constant<Step>("call-viewer") }, { weight: 4, arbitrary: fc.constant<Step>("reply") },
);

async function replay(steps: Step[], choices: Iterator<number>) {
  const pick = (bound: number) => Number(choices.next().value ?? 0) % bound;
  // Per call: whether the other side ran it, and whether its caller got the reply.
  const calls = new Map<string, { ran: number; answered: boolean }>();
  const replies: (() => void)[] = [];
  const sockets: (() => void)[][] = [[], []];
  let lanes: LaneNetwork | undefined;
  const waiting: ((end: LaneLink) => void)[] = [];
  link.open = ({ role, channel }) => new Promise(resolve => {
    waiting[role === "dial" ? 0 : 1] = resolve;
    // The real link exchanges pins first. That is what starts the gateway's side.
    channel.listen(() => {});
    channel.send(Buffer.from([1]));
    if (!waiting[0] || !waiting[1]) return;
    const exporter = randomBytes(32);
    lanes = new LaneNetwork([exporter, exporter], pick);
    for (const [side, end] of lanes.ends.entries()) waiting[side]!(Object.assign(end, { path: { kind: "direct-lan" } }));
  });

  const options = (self: typeof host, peer: typeof host): Options => ({
    identity: self, features: 256n | 512n, scopes: 8191n, receiveScopes: 8191n, now: () => 0,
    profiles: new Map([[1, 2], [2, 1], [10, 1], [11, 1]]), pins: () => [peer],
    handle: async (frame, signal, session) => {
      if (frame.lane !== 2) return;
      const caller = frame.frameType === 1 ? peer.id : self.id;
      const call = calls.get(caller + frame.streamId)!;
      if (frame.frameType === 2) call.answered = true;
      if (frame.frameType !== 1) return;
      call.ran++;
      await new Promise<void>(resolve => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        replies.push(() => {
          session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(1) });
          resolve();
        });
      });
    },
  });
  const port = (side: 0 | 1, other: () => Session) => ({
    write(bytes: Buffer, done: () => void) {
      sockets[side]!.push(() => other().receive(bytes));
      setImmediate(done);
    },
    pause() {}, resume() {},
    close() { sockets[side]!.push(() => other().close()); },
  });
  const stop = new AbortController();
  const quic = { command: ["unused"] as [string] };
  const gateway: Session[] = [];
  const hostOptions = { ...options(host, viewer), ready(session: Session) {
    const old = gateway.at(-1);
    gateway.push(session);
    old?.close();
  } };
  const server: Session = new Session(port(1, () => client), { ...hostOptions, ready(session) {
    hostOptions.ready(session);
    acceptUpgrades(session, hostOptions, quic, stop.signal);
  } });
  const client: Session = new Session(port(0, () => server), options(viewer, host), host);
  const settle = async () => { for (let i = 0; i < 4; i++) await turn(); };
  const socket = () => {
    const open = sockets.filter(queue => queue.length);
    if (open.length) open[pick(open.length)]!.shift()!();
    return open.length > 0;
  };
  const call = (caller: string, session: Session) => {
    if (session.closeCode !== undefined) return;
    const id = session.allocateRpcId();
    calls.set(caller + id, { ran: 0, answered: false });
    session.request(id, "navigation.read", 600000, requestBody, session.signal);
  };
  while (socket()) await settle();
  expect(gateway).toHaveLength(1);

  let outcome: "moved" | "stayed" | undefined;
  const attempt = dialUpgrade(client, host, options(viewer, host), quic, stop.signal).then(({ session, release }) => {
    outcome = "moved";
    // The runtime adopts the new session by closing the old one.
    client.close();
    release();
    return session;
  }, () => { outcome = "stayed"; });
  try {
    for (const next of steps) {
      if (next === "socket") socket();
      else if (next === "lane") lanes?.step();
      else if (next === "time") vi.advanceTimersByTime(60);
      else if (next === "lose-link") for (const end of lanes?.ends ?? []) end.streams[0]!.destroy();
      else if (next === "call-host") call("viewer", client);
      else if (next === "call-viewer") call("host", server);
      else replies.splice(pick(replies.length || 1), 1)[0]?.();
      await turn();
    }
    // No new work. Everything in flight arrives and every handler answers.
    for (let quiet = 0; quiet < 12;) {
      const moved = [socket(), !!lanes?.step(), replies.length > 0];
      replies.shift()?.();
      if (!moved.includes(true)) vi.advanceTimersByTime(60);
      quiet = moved.includes(true) ? 0 : quiet + 1;
      await settle();
    }
    // A side that ran a request must be able to answer it: an upgrade never
    // turns a finished call into an unknown outcome.
    const lost = [...calls].filter(([, { ran, answered }]) => ran && !answered).map(([id]) => id);
    const repeated = [...calls].filter(([, { ran }]) => ran > 1).map(([id]) => id);
    expect({ outcome, lost, repeated }).toEqual({ outcome: expect.any(String), lost: [], repeated: [] });
    // The link can fail after the gateway switched but before the dialer knows.
    // Both sides then see an ordinary lost connection.
    if (outcome === "stayed" && gateway.length === 1) {
      expect([client.closeCode, server.closeCode]).toEqual([undefined, undefined]);
      expect([...calls.values()].every(({ answered }) => answered)).toBe(true);
    }
    return outcome;
  } finally {
    stop.abort();
    client.close();
    server.close();
    (await attempt)?.close();
  }
}

it("never runs a request whose reply the switch then loses", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(step, { minLength: 1, maxLength: 120, size: "max" }), fc.infiniteStream(fc.nat()),
    async (steps, choices) => { await replay(steps, choices); },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
}, 600000);

it("returns to the first session with its queued work when the link fails at any point", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(step, { maxLength: 120, size: "max" }), fc.array(step, { maxLength: 20 }), fc.infiniteStream(fc.nat()),
    async (before, after, choices) => { await replay([...before, "lose-link", ...after], choices); },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
}, 600000);

it("keeps the reply to a call made while the gateway answers the switch", async () => {
  // Shrunk from the first property. The gateway ran the last calls after it had
  // checked that the session was idle, then closed the session under them.
  const lanes = (count: number) => Array<Step>(count).fill("lane");
  const always = function* () { for (;;) yield 9; };
  expect(await replay(["socket", "time", ...lanes(10), "call-host", "call-host", "call-host", ...lanes(3), "call-host",
    ...lanes(2), "call-viewer", "lane", "call-host", "call-host"], always())).toBe("moved");
});
