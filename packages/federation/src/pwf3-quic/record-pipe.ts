import type { Duplex } from "node:stream";
import type { Session } from "../pwf3-transport/session";
import { openLink, type CloseReason, type LinkPath } from "./link-process";
import { SessionSignals, type QuicOptions } from "./upgrade";

// Move the records of one live session from the Connect relay to a direct QUIC
// link. The session itself does not change: the same keys encrypt every record
// and the same counter orders them, so nothing is sent again and nothing is
// lost. The link is only a second pipe, and it is trusted no more than the
// relay is.
//
// Each side moves its own direction. It sends a marker over the relay as its
// last frame there, and then writes to the link. The other side reads the link
// only after that marker, so the order of records never depends on which pipe
// is faster. The relay stays open for revocation, and its loss ends the session.
//
// The side that listens for the link moves first. Its link is up only once the
// dialer's is, while a dialer can believe in a link whose last handshake packet
// was lost. The dialer follows the marker, so a link that half works costs nothing.

/** Shorter than any record and than the relay's two-byte close notice. */
const marker = Buffer.of(1);
const recordLimit = 65559;
// A record holds a counter, a tag and at least one byte.
const recordFloor = 25;

/** Length-prefixed records over one reliable byte stream. */
export class RecordStream {
  private chunks: Buffer[] = [];
  private size = 0;
  private paused = true;
  private over = false;

  constructor(private readonly stream: Duplex, private readonly receive: (record: Buffer) => void, private readonly lost: () => void) {
    stream.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.size += chunk.length;
      this.drain();
    });
    // A stream with a listener starts by itself.
    stream.pause();
    for (const end of ["end", "close", "error"]) stream.on(end, () => this.end());
  }

  write(record: Uint8Array, done: () => void) {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(record.length);
    this.stream.write(Buffer.concat([head, record]), error => {
      if (error) this.end();
      else if (!this.over) done();
    });
  }

  pause() {
    this.paused = true;
    this.stream.pause();
  }

  resume() {
    if (this.over || !this.paused) return;
    this.paused = false;
    this.drain();
    if (!this.paused) this.stream.resume();
  }

  private take(size: number) {
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.size);
    this.size -= size;
    this.chunks = this.size ? [all.subarray(size)] : [];
    return all.subarray(0, size);
  }

  private wanted?: number;
  private drain() {
    // The receiver can pause, or end everything, in the middle of a chunk.
    while (!this.over && !this.paused) {
      if (this.wanted === undefined) {
        if (this.size < 4) return;
        const size = this.take(4).readUInt32BE();
        if (size < recordFloor || size > recordLimit) return this.end();
        this.wanted = size;
      }
      if (this.size < this.wanted) return;
      const record = this.take(this.wanted);
      this.wanted = undefined;
      this.receive(record);
    }
  }

  private end() {
    if (this.over) return;
    this.over = true;
    this.chunks = [];
    this.lost();
  }
}

export interface PipeOptions {
  /** This side listens for the link, so it moves first. */
  first: boolean;
  /** Write one frame to the relay. */
  relay(frame: Uint8Array, done: () => void): void;
  receive(record: Buffer): void;
  /** Records can be missing now. The session must end. */
  broken(): void;
}

/** Which of the two pipes each direction of one session uses. */
export class RecordPipe {
  private link?: RecordStream | "opening";
  private writing = false;
  private paused = false;
  private outbound: "relay" | "link" = "relay";
  // "marked": the relay is finished, and the link is not up on this side yet.
  private inbound: "relay" | "marked" | "link" = "relay";
  private over = false;

  constructor(private readonly options: PipeOptions) {}

  /** The relay carries no more records to this side, so it is never held back. */
  get arrived() { return this.inbound !== "relay"; }

  private get up() { return this.link instanceof RecordStream ? this.link : undefined; }

  /** Whether a new link could still be used. */
  get free() { return !this.over && !this.link; }

  write(record: Uint8Array, done: () => void) {
    if (this.over) return;
    if (this.outbound === "link") return this.up?.write(record, done);
    this.writing = true;
    this.options.relay(record, () => {
      this.writing = false;
      this.move();
      done();
    });
  }

  /** A binary frame from the relay. */
  frame(data: Buffer) {
    if (this.over) return;
    if (data.length !== marker.length) {
      if (this.arrived) return this.fail();
      return this.options.receive(data);
    }
    if (data[0] !== marker[0] || this.arrived || !this.link) return this.fail();
    this.inbound = "marked";
    this.read();
    this.move();
  }

  open() {
    if (!this.free) throw new Error("A link is in use");
    this.link = "opening";
  }

  attach(stream: Duplex) {
    if (this.over || this.link !== "opening") return void stream.destroy();
    const link: RecordStream = new RecordStream(stream, record => this.options.receive(record), () => {
      if (this.link === link) this.lost();
    });
    this.link = link;
    this.read();
    this.move();
  }

  /** The link ended, or never came up. Harmless until a direction has moved. */
  lost() {
    if (!this.link) return;
    this.link = undefined;
    if (this.arrived || this.outbound === "link") this.fail();
  }

  pause() {
    this.paused = true;
    if (this.inbound === "link") this.up?.pause();
  }

  resume() {
    this.paused = false;
    if (this.inbound === "link") this.up?.resume();
  }

  close() {
    this.over = true;
    this.link = undefined;
  }

  private read() {
    if (this.inbound !== "marked" || !this.up) return;
    this.inbound = "link";
    if (!this.paused) this.up.resume();
  }

  /** Only between two records. The marker says that no other follows it there. */
  private move() {
    if (this.over || this.writing || this.outbound === "link" || !this.up) return;
    if (!this.options.first && !this.arrived) return;
    this.outbound = "link";
    this.options.relay(marker, () => {});
  }

  private fail() {
    if (this.over) return;
    this.close();
    this.options.broken();
  }
}

export type PipeOutcome = { path: LinkPath } | { failed: unknown } | { closed: CloseReason };

/** Let the peer that dialed `session` bring a direct link for it, one at a time. */
export function acceptPipe(session: Session, pipe: RecordPipe, quic: QuicOptions, signal: AbortSignal,
  observe?: (outcome: PipeOutcome) => void) {
  let current: SessionSignals | undefined;
  let last = 0;
  const run = async (channel: SessionSignals) => {
    try {
      const link = await openLink({
        command: quic.command, role: "listen", channel, streams: 1,
        iceServers: quic.iceServers, vpnPreference: quic.vpnPreference, loopback: quic.loopback,
        // The relay already works where UDP needs a server in between.
        pathPolicy: quic.pathPolicy ?? "direct",
      }, signal);
      observe?.({ path: link.path });
      // The peer's own end can be gone while this one still looks alive. Moving
      // to it then would end a session that the relay still carries.
      const gone = () => {
        pipe.lost();
        link.close();
      };
      if (channel.cancelled.aborted) gone();
      else {
        channel.cancelled.addEventListener("abort", gone, { once: true });
        pipe.attach(link.streams[0]);
      }
      const reason = await link.closed;
      channel.cancelled.removeEventListener("abort", gone);
      pipe.lost();
      observe?.({ closed: reason });
    } catch (error) {
      pipe.lost();
      if (!session.signal.aborted) session.sendCarrierSignal(channel.attempt, new Uint8Array());
      observe?.({ failed: error });
    }
    current = undefined;
  };
  session.onCarrierSignal((attempt, payload) => {
    if (attempt === current?.attempt) return current.deliver(attempt, payload);
    if (attempt <= last || !payload.length) return;
    last = attempt;
    if (current || !pipe.free) return session.sendCarrierSignal(attempt, new Uint8Array());
    pipe.open();
    current = new SessionSignals(session, attempt);
    current.deliver(attempt, payload);
    void run(current);
  });
}
