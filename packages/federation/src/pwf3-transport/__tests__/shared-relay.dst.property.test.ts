import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fields, type Session } from "../session";
import { openRelay, type RelayJoin, type RelayLink } from "../shared-relay";

// The real relay and the real sessions on both sides of a stand-in for the
// Connect service, all on one clock. The promise: two sides that send as fast as
// they may neither reach the service's limit nor lose their session, whatever
// the rate, and however the network bunches their frames.

const net = vi.hoisted(() => {
  type Listener = (...values: never[]) => void;
  type Message = [data: Buffer, binary: boolean];
  /** What the relay uses of a `ws` socket. A paused socket holds what arrives. */
  class Socket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    readyState = 0;
    isPaused = false;
    readonly side: string;
    readonly room: Room;
    readonly leaving: Message[] = [];
    private readonly listeners = new Map<string, Listener[]>();
    private readonly waiting: Message[] = [];

    constructor(_url: unknown, protocols: string[]) {
      this.side = /pwrconnect-ticket\.(viewer|host)/.exec(protocols.join())![1]!;
      this.room = current.room!;
      setTimeout(() => {
        if (this.readyState) return;
        this.readyState = 1;
        this.room.joined(this);
      }, 1);
    }

    on(event: string, listener: Listener) {
      this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]);
      return this;
    }

    private emit(event: string, ...values: unknown[]) {
      for (const listener of this.listeners.get(event) ?? []) listener(...values as never[]);
    }

    deliver(data: Buffer, binary: boolean) {
      this.waiting.push([data, binary]);
      this.drain();
    }

    private drain() {
      while (!this.isPaused && this.readyState === 1 && this.waiting.length) this.emit("message", ...this.waiting.shift()!);
    }

    pause() { this.isPaused = true; }

    resume() {
      if (!this.isPaused) return;
      this.isPaused = false;
      queueMicrotask(() => this.drain());
    }

    send(data: string | Uint8Array, options?: unknown, done?: (error?: Error) => void) {
      if (this.readyState !== 1) return void done?.(new Error("The socket is not open"));
      this.room.sent(this, Buffer.from(data as Uint8Array), typeof data !== "string");
      if (done) queueMicrotask(() => done());
    }

    close(code = 1000) {
      if (this.readyState > 1) return;
      this.readyState = 3;
      this.room.left(this);
      queueMicrotask(() => this.emit("close", code));
    }

    terminate() { this.close(1006); }

    /** The service closed it. */
    end(code: number) {
      if (this.readyState > 1) return;
      this.readyState = 3;
      this.emit("close", code);
    }
  }

  /** The service's rule, from docs/CONNECT.md in PwrApps, read on whole milliseconds. */
  class Room {
    ended?: string;
    private readonly sides = new Map<string, Socket>();
    private readonly arriving: Record<string, [Socket, ...Message][]> = { viewer: [], host: [] };
    private readonly clear: Record<string, number> = { viewer: 0, host: 0 };
    private tokens: number;
    private at = 0;

    /** `late`: how long the network holds each frame, at most 200 ms. `least`: the smallest burst. */
    constructor(private readonly rate: number, private readonly late: () => number, private readonly least: number) {
      this.tokens = this.capacity;
    }

    private get capacity() { return Math.max(this.rate * 2, this.least); }

    private other(socket: Socket) { return this.sides.get(socket.side === "viewer" ? "host" : "viewer"); }

    // Each timer takes the oldest frame, so that equal timers cannot swap two.
    private forward(socket: Socket, data: Buffer, binary: boolean) {
      socket.leaving.push([data, binary]);
      setTimeout(() => socket.deliver(...socket.leaving.shift()!), 1);
    }

    private tell(socket: Socket | undefined, message: object) {
      if (socket) this.forward(socket, Buffer.from(JSON.stringify(message)), false);
    }

    joined(socket: Socket) {
      const other = this.other(socket);
      this.sides.set(socket.side, socket);
      this.tell(socket, { type: "peer", present: !!other });
      this.tell(other, { type: "peer", present: true });
    }

    left(socket: Socket) {
      if (this.sides.get(socket.side) !== socket) return;
      this.sides.delete(socket.side);
      if (!this.ended) this.tell(this.other(socket), { type: "peer", present: false });
    }

    sent(socket: Socket, data: Buffer, binary: boolean) {
      const now = performance.now();
      const at = this.clear[socket.side] = Math.max(this.clear[socket.side]!, now + (binary ? this.late() : 0));
      this.arriving[socket.side]!.push([socket, data, binary]);
      setTimeout(() => this.arrive(...this.arriving[socket.side]!.shift()!), Math.max(1, at - now));
    }

    private arrive(socket: Socket, data: Buffer, binary: boolean) {
      if (this.ended || this.sides.get(socket.side) !== socket) return;
      if (!binary) return void (data.toString() === "ping" && this.forward(socket, Buffer.from("pong"), false));
      const now = Math.floor(performance.now());
      this.tokens = Math.min(this.capacity, this.tokens + (now - this.at) / 1000 * this.rate);
      this.at = now;
      if (this.tokens < data.length) {
        this.ended = "limit";
        for (const side of this.sides.values()) {
          this.tell(side, { type: "ended", reason: "limit" });
          setTimeout(() => side.end(4429), 2);
        }
        return;
      }
      this.tokens -= data.length;
      const other = this.other(socket);
      if (other) this.forward(other, data, true);
    }
  }
  const current: { room?: Room } = {};
  return { Socket, Room, current };
});
vi.mock("ws", () => ({ default: net.Socket, WebSocket: net.Socket }));

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}
const host = identity("host");
const viewer = identity("viewer");

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] }); });
afterEach(() => { vi.useRealTimers(); });

type Call = { bytes: number; reply: number; gap: number };

/** The viewer asks, the host answers, and both wait `settle` ms for the relay to carry it all. */
async function replay(rate: number, lates: readonly number[], calls: readonly Call[], settle: number, least = 2 * 131072) {
  let turn = 0;
  const room = net.current.room = new net.Room(rate, () => lates[turn++ % lates.length]!, least);
  const join = (side: string): RelayJoin => ({
    url: "wss://connect.example.com/socket", ticket: side, iceServers: [], relay: { maxFrameBytes: 131072, bytesPerSecond: rate },
  });
  const base = {
    features: 256n, scopes: 8191n, receiveScopes: 8191n, now: () => performance.now(), subscribePins: () => () => {},
    profiles: new Map([[1, 2], [2, 1], [10, 1], [11, 1]]),
  };
  const stop = new AbortController();
  const replies = new Map<number, number>();
  const asked: number[] = [];
  const answered: number[] = [];
  const ends: string[] = [];
  let stopping = false;
  const watch = (side: string, link: RelayLink) => void link.ended.then(reason => { if (!stopping) ends.push(side + " " + reason); });
  openRelay(join("host"), {
    ...base, identity: host, pins: () => [viewer],
    handle: async (frame, _signal, session: Session) => {
      if (frame.lane !== 2 || frame.frameType !== 1) return;
      asked.push(frame.streamId);
      session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(Buffer.alloc(replies.get(frame.streamId)!, 7)) });
    },
  }, stop.signal).then(link => watch("host", link), () => {});
  let link: RelayLink | undefined;
  openRelay(join("viewer"), {
    ...base, identity: viewer, pins: () => [host], pin: host,
    handle: async frame => { if (frame.lane === 2) answered.push(frame.streamId); },
  }, stop.signal).then(opened => { link = opened; }, () => {});
  await vi.advanceTimersByTimeAsync(3000);
  if (!link) throw new Error("The relay did not open");
  const { session } = link;
  watch("viewer", link);
  link.release();
  const sent: number[] = [];
  for (const { bytes, reply, gap } of calls) {
    await vi.advanceTimersByTimeAsync(gap);
    if (session.signal.aborted) break;
    const id = session.allocateRpcId();
    replies.set(id, reply);
    session.request(id, "navigation.read", 3_600_000, Buffer.alloc(bytes, 3), session.signal);
    sent.push(id);
  }
  await vi.advanceTimersByTimeAsync(settle);
  const result = { ended: room.ended, ends, asked, answered: answered.toSorted((a, b) => a - b), open: !session.signal.aborted };
  stopping = true;
  stop.abort();
  await vi.advanceTimersByTimeAsync(10);
  return { result, expected: { ended: undefined, ends: [], asked: sent, answered: sent, open: true } };
}

// Found by the property below. At 20,000 bytes a second a side sends 9,000, so a
// frame of 250,000 bytes takes about 28 s. The viewer's ping waits behind its
// request and the answer behind the reply, and the viewer ended the session at
// its second check, 40 s in.
it("carries frames that take longer to send than a session waits for its ping", async () => {
  const { result, expected } = await replay(20_000, [0], [{ bytes: 250_000, reply: 250_000, gap: 0 }], 120_000);
  expect(result).toEqual(expected);
});

// At 12,000 bytes a second a reply of 250,000 bytes takes 46 s, and the host's
// ping waits behind it while the viewer has nothing to say. The host ended the
// session at its second check after the ping, with the reply still going out.
it("carries a frame that takes longer to send than two checks to a quiet peer", async () => {
  const calls = Array.from({ length: 3 }, () => ({ bytes: 1, reply: 250_000, gap: 0 }));
  const { result, expected } = await replay(12_000, [0], calls, 240_000);
  expect(result).toEqual(expected);
});

// Found by the property below against a service that held one frame. Each side
// may always send one record, and a record from each side is more than a frame.
it("fits a record from each side at once in a burst of two frames, and not in one", async () => {
  const calls = [{ bytes: 65_337, reply: 65_399, gap: 0 }, { bytes: 1, reply: 1, gap: 0 }];
  const { result, expected } = await replay(20_000, [0], calls, 60_000);
  expect(result).toEqual(expected);
  expect((await replay(20_000, [0], calls, 60_000, 131072)).result.ended).toBe("limit");
});

it("neither reaches the limit nor loses the session, whatever the rate and the delays", async () => {
  const size = fc.oneof(fc.constantFrom(1, 65_535, 70_000, 131_070, 250_000), fc.integer({ min: 1, max: 250_000 }));
  await fc.assert(fc.asyncProperty(
    // Below about 7,300 a side waits longer than a check between two records.
    fc.constantFrom(12_000, 20_000, 64_000, 72_043, 131_072, 4_000_000),
    fc.array(fc.oneof(fc.constantFrom(0, 200), fc.integer({ min: 0, max: 200 })), { minLength: 1, maxLength: 12 }),
    fc.array(fc.record({ bytes: size, reply: size, gap: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 400 })) }), { minLength: 1, maxLength: 8, size: "max" }),
    async (rate, lates, calls) => {
      // No more than each side can send within the time this waits.
      const budget = rate * 0.45 * 100;
      let up = 0;
      let down = 0;
      const fitting = calls.filter(call => (up += call.bytes) <= budget && (down += call.reply) <= budget);
      const { result, expected } = await replay(rate, lates, fitting, 300_000);
      expect(result).toEqual(expected);
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 3) });
});
