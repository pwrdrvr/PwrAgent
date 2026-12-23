import type { Duplex } from "node:stream";
import { PWF3_HEADER_BYTES, Pwf3CoreFeature, Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { initiateExporter, maxHelloBytes, respondExporter } from "../pwf3-crypto/exporter-auth";
import type { Pin } from "../pwf3-crypto/index";
import { Pwf3Codec, type Pwf3Frame } from "../pwf3/codec";
import { protocol, unwrap } from "../pwf3-transport/mux";
import { Session, type CarrierPath, type Established, type Options } from "../pwf3-transport/session";
import { decodePrefix, LaneReceiver, LaneSender, prefixBytes, type Requirement } from "./lane-order";

export const laneCount = 5;

/** One authenticated-by-exporter QUIC connection, seen as five ordered streams. */
export interface LaneLink {
  /** Index 0 carries lane 1. */
  streams: readonly Duplex[];
  exporter: Buffer;
  readonly path?: CarrierPath;
  /** Settles once the connection is gone, even while a lane still holds unread data. */
  closed: Promise<unknown>;
  close(): void;
}

const { HELLO, HELLO_ACK } = Pwf3FrameType.Control;
const handshakeMs = 10000;
// Give timers and other sockets a turn during a long backlog.
const turnFrames = 64;
const turnBytes = 1024 * 1024;

function control(frameType: number, payload: Uint8Array) {
  return unwrap(Pwf3Codec.encode({ lane: 1, flags: 0, streamId: 0, frameType, payload }));
}

/** Pull exact byte counts so an unread lane pushes back on its own stream. */
class LaneInput {
  private mask?: number;
  private required?: Requirement[];
  private header?: Buffer;
  head?: { required: Requirement[]; frame: { lane: number; frameType: number }; bytes: Buffer };

  constructor(readonly lane: number, readonly stream: Duplex) {}

  private take(bytes: number): Buffer | undefined {
    // Node returns a short final chunk after EOF. Such a frame is incomplete.
    const data: unknown = this.stream.read(bytes);
    return Buffer.isBuffer(data) && data.length === bytes ? data : undefined;
  }

  fill(ordered: boolean, zstd: boolean, limit = Infinity) {
    if (this.head) return true;
    if (ordered && !this.required) {
      if (this.mask === undefined) {
        const mask = this.take(1);
        if (!mask) return false;
        this.mask = mask[0]!;
      }
      const rest = prefixBytes(this.mask) - 1;
      const counts = rest ? this.take(rest) : Buffer.alloc(0);
      if (!counts) return false;
      this.required = decodePrefix(this.lane, Buffer.concat([Buffer.from([this.mask]), counts]));
    }
    this.header ??= this.take(PWF3_HEADER_BYTES);
    if (!this.header) return false;
    const { lane, frameType, payloadLen } = unwrap(Pwf3Codec.decodeHeader(this.header, { zstd }));
    if (lane !== this.lane || payloadLen > limit) throw protocol;
    const payload = payloadLen ? this.take(payloadLen) : Buffer.alloc(0);
    if (!payload) return false;
    this.head = { required: this.required ?? [], frame: { lane, frameType }, bytes: Buffer.concat([this.header, payload]) };
    this.mask = this.required = this.header = undefined;
    return true;
  }
}

function readHello(input: LaneInput, expected: number, signal: AbortSignal) {
  return new Promise<Buffer>((resolve, reject) => {
    const { stream } = input;
    const finish = (settle: () => void) => {
      stream.off("readable", read);
      stream.off("close", lost);
      signal.removeEventListener("abort", lost);
      settle();
    };
    const lost = () => finish(() => reject(new Error("PWF3 QUIC link closed during handshake")));
    const read = () => {
      try {
        if (!input.fill(false, false, maxHelloBytes)) return;
        const { bytes } = input.head!;
        input.head = undefined;
        const frame = unwrap(Pwf3Codec.decode(bytes));
        if (frame.frameType !== expected || frame.flags || frame.streamId) throw protocol;
        finish(() => resolve(Buffer.from(frame.payload)));
      } catch {
        finish(() => reject(new Error("Unexpected federation auth response (invalid PWF3 QUIC handshake)")));
      }
    };
    stream.on("readable", read);
    stream.once("close", lost);
    signal.addEventListener("abort", lost, { once: true });
    if (signal.aborted || stream.destroyed) lost();
    else read();
  });
}

export interface BindOptions {
  /** The responder to dial. Omit it to wait for a dialer. */
  pin?: Pin;
  signal?: AbortSignal;
  /** How long to wait for the other side's proof. */
  waitMs?: number;
  /** Runs after a dialer's proof verifies and before the answer. False refuses it. */
  admit?: () => Promise<boolean>;
  /** Keep received frames queued after SESSION_ROLE until this settles. */
  hold?: Promise<unknown>;
}

async function authenticate(link: LaneLink, input: LaneInput, options: Options, { pin, admit }: BindOptions, signal: AbortSignal):
Promise<Established> {
  if (pin) {
    const exchange = initiateExporter(options.identity, options, pin, link.exporter);
    input.stream.write(control(HELLO, exchange.hello));
    return { initiator: true, ...exchange.accept(await readHello(input, HELLO_ACK, signal)) };
  }
  const hello = await readHello(input, HELLO, signal);
  const respond = () => respondExporter(options.identity, options, options.pins(), link.exporter, hello);
  let answer = respond();
  if (admit) {
    if (!await admit()) throw new Error("PWF3 QUIC link was not admitted");
    signal.throwIfAborted();
    // Read the pins after the wait, so a revocation during it is honored.
    answer = respond();
  }
  const { ack, ...result } = answer;
  input.stream.write(control(HELLO_ACK, ack));
  return { initiator: false, ...result };
}

/**
 * Bind a QUIC link to a Session. TLS 1.3 already encrypts it between the two
 * peers, so there is no inner record layer.
 */
export async function bindLanes(link: LaneLink, options: Options, bind: BindOptions = {}): Promise<Session> {
  const { signal, waitMs = handshakeMs, hold } = bind;
  const { streams } = link;
  const lost = new AbortController();
  const deadline = AbortSignal.any([AbortSignal.timeout(waitMs), lost.signal, ...(signal ? [signal] : [])]);
  let session: Session | undefined;
  const fail = () => {
    lost.abort();
    if (session) session.close();
    else link.close();
  };
  // Losing any lane loses the ordering guarantee for all of them.
  for (const stream of streams) stream.on("error", fail).on("close", fail).on("end", fail);
  void link.closed.then(fail, fail);
  if (streams.length !== laneCount) {
    link.close();
    throw new Error("PWF3 QUIC link requires five streams");
  }
  const inputs = streams.map((stream, index) => new LaneInput(index + 1, stream));
  let established: Established;
  try {
    established = await authenticate(link, inputs[0]!, options, bind, deadline);
    signal?.throwIfAborted();
  } catch (error) {
    link.close();
    throw error;
  }

  const sender = new LaneSender();
  const receiver = new LaneReceiver();
  const zstd = !!(established.features & Pwf3CoreFeature.CORE_ZSTD);
  let paused = false;
  let running = false;
  let scheduled = false;
  let unsettled = false;
  let held = false;

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      unsettled = false;
      pump();
    });
  };

  function pump() {
    if (running || held || !session || session.closeCode !== undefined) return;
    running = true;
    let frames = 0;
    let bytes = 0;
    try {
      for (let progress = true; progress;) {
        progress = false;
        for (const input of inputs) {
          // Keep control readable while handlers drain. It returns credit.
          if (session.closeCode !== undefined) return;
          if ((paused && input.lane !== 1) || !input.fill(true, zstd)) continue;
          const { required, frame, bytes: data } = input.head!;
          if (!receiver.ready(required)) continue;
          // The frames this one follows may have been released just now. Let
          // their handlers start before a message that can end their stream.
          if (unsettled && required.some(([lane]) => lane === 3 || lane === 4)) {
            schedule();
            continue;
          }
          input.head = undefined;
          session.receiveFrame(data);
          receiver.deliver(frame);
          unsettled ||= frame.lane === 3 || frame.lane === 4;
          progress = true;
          bytes += data.length;
          if (frame.lane === 1 && frame.frameType === Pwf3FrameType.Control.SESSION_ROLE) {
            // The caller installs its handlers now.
            held = !!hold;
            const release = () => {
              held = false;
              schedule();
            };
            return hold ? void hold.then(release, release) : schedule();
          }
          if (++frames >= turnFrames || bytes >= turnBytes) return schedule();
        }
      }
    } catch {
      session.close(E.ERR_PROTOCOL_VIOLATION);
    } finally {
      running = false;
    }
  }

  const write = (data: Buffer, frame: Pwf3Frame, method?: string) => {
    const stream = streams[frame.lane - 1]!;
    stream.cork();
    stream.write(sender.prefix(frame, method));
    stream.write(data);
    stream.uncork();
  };
  session = new Session({
    write() { throw protocol; },
    frames: {
      writable: lane => !streams[lane - 1]!.writableNeedDrain,
      write,
      path: () => link.path,
    },
    pause() { paused = true; },
    resume() {
      paused = false;
      schedule();
    },
    close() {
      for (const stream of streams) stream.end();
      link.close();
    },
  }, {
    ...options,
    ready(active) {
      // The pins may have changed since the handshake read them, and no caller
      // could tell this session about it before now.
      active.refresh();
      if (active.closeCode === undefined) options.ready?.(active);
    },
  }, undefined, established);
  for (const stream of streams) {
    stream.on("readable", pump);
    stream.on("drain", () => session.resumeWrites());
  }
  // A link lost between authentication and here has no later close event.
  if (streams.some(stream => stream.destroyed || stream.readableEnded)) session.close();
  else schedule();
  return session;
}
