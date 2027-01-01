import { Duplex } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { Session } from "../../pwf3-transport/session";
import { openLink } from "../link-process";
import { acceptPipe, RecordPipe, type PipeOutcome } from "../record-pipe";

vi.mock("../link-process", () => ({ openLink: vi.fn() }));

// Two ends of one session, a relay and a link with every order of delivery
// between them. A record here is its number, padded to at least the shortest
// real one. Whatever happens, a side must receive a prefix of what the other
// sent: nothing twice, nothing missing in between, nothing out of order.
const sizes = [25, 26, 300, 5000, 65559];
const record = (n: number) => {
  const bytes = Buffer.alloc(sizes[n % sizes.length]!, n & 255);
  bytes.writeUInt32BE(n);
  return bytes;
};

class World {
  readonly sides = [0, 1].map(() => ({
    sent: 0, received: [] as number[], broken: false, paused: false, busy: false, marked: false,
    inbox: [] as Buffer[], pacing: [] as (() => void)[], dialed: false, pipe: undefined as unknown as RecordPipe,
    stream: undefined as Duplex | undefined, wire: [] as Buffer[],
  }));
  readonly relayed = { frames: 0, marked: new Set<number>() };
  linkLost = false;

  constructor() {
    for (const [index, side] of this.sides.entries()) {
      const peer = this.sides[1 - index]!;
      side.pipe = new RecordPipe({
        first: index === 1,
        relay: (frame, done) => {
          // A side writes no relay frame after its marker, and never overlaps an in-flight one.
          expect(side.marked).toBe(false);
          expect(side.pacing).toHaveLength(0);
          const copy = Buffer.from(frame);
          const isMarker = copy.length === 1 && copy[0] === 1;
          if (isMarker) side.marked = true;
          // Each frame waits for its share of the relay's rate before it leaves.
          side.pacing.push(() => {
            // Once both markers have reached the relay, no further relay frames can arrive.
            expect(this.relayed.marked.size).toBeLessThan(2);
            this.relayed.frames++;
            if (isMarker) this.relayed.marked.add(index);
            peer.inbox.push(copy);
            done();
          });
        },
        receive: bytes => {
          expect(side.broken).toBe(false);
          // The relay's socket was already read. The link must honour a pause.
          if (side.pipe.arrived) expect(side.paused).toBe(false);
          const n = bytes.readUInt32BE();
          expect(bytes.equals(record(n))).toBe(true);
          side.received.push(n);
        },
        broken: () => { side.broken = true; },
      });
    }
  }

  send(index: number) {
    const side = this.sides[index]!;
    // The session writes its next record once the last one was taken.
    if (side.busy || side.broken) return;
    side.busy = true;
    side.pipe.write(record(side.sent++), () => { side.busy = false; });
  }

  attach(index: number) {
    const side = this.sides[index]!;
    if (side.stream || side.broken || side.pipe.free) return;
    if (this.linkLost) return side.pipe.lost();
    const peer = this.sides[1 - index]!;
    // The listener's link comes up only once the dialer's has. The dialer's
    // program can say so before its stream is open here.
    if (index === 1 && !peer.dialed) return;
    if (index === 0 && !side.dialed) {
      side.dialed = true;
      return;
    }
    side.stream = new Duplex({
      read() {}, write(bytes: Buffer, _, done) { peer.wire.push(Buffer.from(bytes)); done(); },
    });
    side.pipe.attach(side.stream);
  }

  /** Nothing keeps two waiting frames in order, so there must never be two that matter. */
  leave(index: number) {
    const sent = this.sides[index]!.pacing.pop();
    sent?.();
    return !!sent;
  }

  relay(index: number) {
    const side = this.sides[index]!;
    if (side.broken || (side.paused && !side.pipe.arrived)) return false;
    const frame = side.inbox.shift();
    if (frame) side.pipe.frame(frame);
    return !!frame;
  }

  link(index: number, cut: number) {
    const side = this.sides[index]!;
    const bytes = side.stream && !side.stream.destroyed && side.wire.shift();
    if (!bytes) return false;
    const at = cut % bytes.length;
    if (at) side.wire.unshift(bytes.subarray(at));
    side.stream!.push(at ? bytes.subarray(0, at) : bytes);
    return true;
  }

  pause(index: number, paused: boolean) {
    const side = this.sides[index]!;
    side.paused = paused;
    if (paused) side.pipe.pause();
    else side.pipe.resume();
  }

  cut(index: number) {
    this.linkLost = true;
    const side = this.sides[index]!;
    if (side.stream) side.stream.destroy();
    else side.pipe.lost();
  }

  async settle() {
    for (let quiet = 0; quiet < 4;) {
      let moved = false;
      for (const index of [0, 1]) {
        moved = [this.leave(index), this.relay(index), this.link(index, 0)].some(Boolean) || moved;
      }
      quiet = moved ? 0 : quiet + 1;
      await turn();
    }
  }
}

const side = fc.constantFrom(0, 1);
const step = fc.oneof(
  { weight: 6, arbitrary: fc.record({ do: fc.constant("send" as const), side }) },
  { weight: 4, arbitrary: fc.record({ do: fc.constantFrom("leave" as const, "relay" as const), side }) },
  { weight: 5, arbitrary: fc.record({ do: fc.constant("link" as const), side, cut: fc.nat(70000) }) },
  { weight: 4, arbitrary: fc.record({ do: fc.constantFrom("open" as const, "attach" as const), side }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constantFrom("pause" as const, "resume" as const, "turn" as const), side }) },
);

async function run(steps: (typeof step extends fc.Arbitrary<infer T> ? T : never)[], cutAt?: { step: number; first: number }) {
  const world = new World();
  let opened = false;
  for (const [at, next] of steps.entries()) {
    if (at === cutAt?.step) world.cut(cutAt.first);
    if (next.do === "send") world.send(next.side);
    else if (next.do === "leave") world.leave(next.side);
    else if (next.do === "relay") world.relay(next.side);
    else if (next.do === "link") world.link(next.side, next.cut);
    else if (next.do === "pause" || next.do === "resume") world.pause(next.side, next.do === "pause");
    else if (next.do === "attach") world.attach(next.side);
    else if (next.do === "turn") await turn();
    // Setup messages reach both sides before either link is up.
    else if (!opened && !world.linkLost) { opened = true; for (const { pipe } of world.sides) pipe.open(); }
  }
  for (const index of [0, 1]) world.pause(index, false);
  for (const index of [0, 1]) {
    if (world.linkLost) world.cut(index);
    else for (let twice = 0; twice < 2; twice++) world.attach(index);
  }
  await turn();
  await world.settle();
  for (const [index, one] of world.sides.entries()) {
    const peer = world.sides[1 - index]!;
    expect(one.received).toEqual(Array.from({ length: one.received.length }, (_, n) => n));
    expect(one.received.length).toBeLessThanOrEqual(peer.sent);
    // Nothing went wrong on either side, so nothing may be missing.
    if (!one.broken && !peer.broken) expect(one.received.length).toBe(peer.sent);
  }
  return world;
}

it("delivers every record once and in order while each direction moves to the link", async () => {
  let moved = 0;
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 20, maxLength: 120, size: "max" }), async steps => {
    const world = await run(steps);
    expect(world.sides.map(one => one.broken)).toEqual([false, false]);
    if (world.sides.every(one => one.pipe.arrived)) {
      expect(world.relayed.marked.size).toBe(2);
      const before = world.relayed.frames;
      for (const index of [0, 1]) world.send(index);
      await world.settle();
      expect(world.relayed.frames).toBe(before);
      moved++;
    }
  }), { numRuns: 100 });
  expect(moved).toBeGreaterThan(10);
});

it("ends the session rather than lose or repeat a record when the link dies", async () => {
  let kept = 0, ended = 0;
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 20, maxLength: 120, size: "max" }),
    fc.record({ after: fc.nat(119), first: side }), async (steps, { after, first }) => {
      const world = await run(steps, { step: after % steps.length, first });
      if (world.sides.some(one => one.broken)) {
        ended++;
        // It must have carried something. One that only came up costs nothing.
        expect(world.sides[1]!.stream).toBeDefined();
      }
      else if (world.linkLost) {
        kept++;
        // A link that never carried a record leaves room for the next attempt.
        for (const one of world.sides) expect(one.pipe.free).toBe(true);
      }
    }), { numRuns: 100 });
  // Both ends of the promise were reached.
  expect(Math.min(kept, ended)).toBeGreaterThan(5);
});

it("refuses a relay that goes on after its marker, or marks a link that does not exist", () => {
  const pipe = (open: boolean) => {
    const seen: string[] = [];
    const made = new RecordPipe({ first: true, relay: (_, done) => done(), receive: () => seen.push("record"), broken: () => seen.push("broken") });
    if (open) made.open();
    return { made, seen };
  };
  const marker = Buffer.of(1);
  for (const [open, frames] of [[true, [marker, record(0)]], [true, [marker, marker]], [true, [Buffer.of(2)]], [false, [marker]]] as const) {
    const { made, seen } = pipe(open);
    for (const frame of frames) made.frame(frame);
    made.frame(record(0));
    expect(seen).toEqual(["broken"]);
  }
});

it("holds the link back when the session paused before the link was up here", async () => {
  const seen: number[] = [];
  const pipe = new RecordPipe({ first: false, relay: (_, done) => done(), receive: bytes => seen.push(bytes.readUInt32BE()), broken: () => {} });
  const stream = new Duplex({ read() {}, write(_, __, done) { done(); } });
  pipe.open();
  pipe.frame(Buffer.of(1));
  pipe.pause();
  pipe.attach(stream);
  for (const n of [0, 1]) stream.push(Buffer.concat([Buffer.of(0, 0, 0, record(n).length), record(n)]));
  await turn();
  expect(seen).toEqual([]);
  pipe.resume();
  await turn();
  expect(seen).toEqual([0, 1]);
});

it.each([0, 24, 65560, 0xffffffff])("ends on a record length of %s from the link", async size => {
  let broken = 0;
  const pipe = new RecordPipe({ first: true, relay: (_, done) => done(), receive: () => { throw new Error("no record"); }, broken: () => { broken++; } });
  const stream = new Duplex({ read() {}, write(_, __, done) { done(); } });
  pipe.open();
  pipe.attach(stream);
  pipe.frame(Buffer.of(1));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(size);
  stream.push(head);
  await turn();
  expect(broken).toBe(1);
});

// The phone's half died, and only the relay could say so. The computer still
// saw its own half up, and moved to it once a record that waited had left.
it.each(["before", "while"])("stays on the relay when the peer gives the link up %s this side can move", async when => {
  let end!: (reason: "local") => void, open!: () => void;
  const closed = new Promise<"local">(resolve => { end = resolve; }), opened = new Promise<void>(resolve => { open = resolve; });
  const close = vi.fn(() => end("local"));
  const stream = new Duplex({ read() {}, write(_, __, done) { done(); } });
  vi.mocked(openLink).mockImplementationOnce(async () => {
    await opened;
    return { streams: [stream], path: { kind: "direct-lan", rttMs: 1, mtu: 1200, changes: 0 }, closed, close } as unknown as Awaited<ReturnType<typeof openLink>>;
  });
  let signal!: (attempt: number, payload: Uint8Array) => void, broken = 0;
  const session = { signal: new AbortController().signal, onCarrierSignal: (run: typeof signal) => { signal = run; }, sendCarrierSignal() {} };
  const relay: Uint8Array[] = [], seen: PipeOutcome[] = [], done: (() => void)[] = [];
  const pipe = new RecordPipe({ first: true, receive() {}, broken: () => { broken++; }, relay: (frame, sent) => { relay.push(frame); done.push(sent); } });
  acceptPipe(session as unknown as Session, pipe, { command: ["unused"] }, new AbortController().signal, outcome => { seen.push(outcome); });
  pipe.write(record(0), () => {});
  signal(1, Buffer.of(1));
  if (when === "before") signal(1, new Uint8Array());
  open();
  await vi.waitFor(() => expect(seen).toHaveLength(when === "before" ? 2 : 1));
  if (when === "while") signal(1, new Uint8Array());
  done.shift()!();
  await vi.waitFor(() => expect(seen).toHaveLength(2));
  expect(relay.map(({ length }) => length)).toEqual([record(0).length]);
  expect([broken, close.mock.calls.length, pipe.free]).toEqual([0, 1, true]);
});
