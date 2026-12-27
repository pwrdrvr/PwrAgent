import type { Socket } from "node:net";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, wireRetryable, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { linkStreams, validatePwf3Request, type LinkOpen, type LinkStreams } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { ServiceLinkRefusal } from "./federation-services";
import { boundedText } from "./connect-inventory";

/** One opened port. Each `connect` is a new TCP connection to it. */
export type PhoneLinkTarget = {
  /** Throws, saying why, once the owner no longer lends the port. */
  check(): void;
  connect(): Promise<PhoneLinkSocket>;
  close(): void;
};
/** `touch` keeps an idle connection, and throws once it may not be used. */
export type PhoneLinkSocket = { socket: Socket; touch(): void; close(): void };

export type ConnectLinksPort = {
  /** Opens the port only if the thread names it and its owner allows port forwarding. */
  open(device: string, link: LinkOpen, signal: AbortSignal): Promise<PhoneLinkTarget>;
  /** Whether this phone may still send to that owner's threads. No owner means this machine. */
  allows(session: Session, owner: string | undefined): boolean;
};

type Item = LinkStreams[number];
type Stream = {
  id: number;
  live?: PhoneLinkSocket;
  /** Sent before the connection was up. */
  early: Item[];
  /** The phone asked for a pause. */
  held: boolean;
  /** This side asked the phone for one. */
  holding: boolean;
  ended: boolean;
  failed: boolean;
};
type Link = {
  owner: string | undefined; target: PhoneLinkTarget; streams: Map<number, Stream>;
  /** Includes pending connections, even if the phone has already reset them. */
  slots: Set<Stream>;
  onAbort: () => void;
  wake?: () => void; pulling: boolean; usedAt: number; last: number;
};

const MAX_LINKS = 2;
/** What one page may have open. A forward's owner serves eight at a time. */
const MAX_LIVE = 8;
const MAX_STREAMS = 64;
const CHUNK_BYTES = 32 * 1024;
const REPLY_BYTES = 128 * 1024;
const HOLD_BYTES = 256 * 1024;
/** A phone that ignores `hold` loses the stream instead of this machine's memory. */
const MAX_QUEUED_BYTES = 2 * 1024 * 1024;
const PULL_WAIT_MS = 8000;
const IDLE_MS = 45_000;

class LinkRefusal extends Error {
  constructor(readonly code: E, message = "") { super(message); }
}

/**
 * The gateway end of the pages behind a phone's localhost links (CONNECT v8).
 * It carries bytes between typed calls and TCP connections. It decides nothing
 * about which port may open: `open` asks the owner, as a desktop viewer does.
 */
export class ConnectLinks {
  private readonly links = new Map<Session, Map<number, Link>>();
  private readonly opening = new Map<Session, number>();
  private next = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly port: ConnectLinksPort, private readonly pullWaitMs = PULL_WAIT_MS) {}

  async handle(frame: Pwf3Frame, signal: AbortSignal, session: Session): Promise<void> {
    const { streamId } = frame;
    try {
      const reply = await this.call(body(frame.payload).get(3)!, signal, session);
      if (!signal.aborted) session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(reply) });
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof LinkRefusal ? error.code : E.ERR_INVALID_REQUEST;
      const message = error instanceof Error ? boundedText(error.message, 240) : "";
      session.send({ lane: 2, flags: 0, streamId, frameType: 3,
        payload: encodeWireError({ code, retryable: wireRetryable[code], ...(message ? { message } : {}) }) });
    }
  }

  private async call(params: DetCbor, signal: AbortSignal, session: Session): Promise<Map<number, DetCbor>> {
    // The session validated this against the registered variant.
    const request = validatePwf3Request("connect.link", params) as
      LinkOpen | { tag: "pull" | "close"; link: number } | { tag: "push"; link: number; streams: LinkStreams };
    if (request.tag === "open") return tuple(await this.open(request, signal, session));
    const links = this.links.get(session);
    const link = links?.get(request.link);
    if (request.tag === "close") {
      if (link) this.close(session, request.link);
      return new Map();
    }
    if (!link) throw new LinkRefusal(E.ERR_RESOURCE_NOT_FOUND, "This page was closed. Tap its link again.");
    this.authorize(session, request.link, link);
    link.usedAt = Date.now();
    if (request.tag === "push") {
      this.push(link, request.streams);
      return new Map();
    }
    if (link.pulling) throw new LinkRefusal(E.ERR_OVERLOADED_BUSY);
    link.pulling = true;
    try {
      let streams = this.collect(link);
      if (!streams.length) {
        await this.wait(link, signal);
        signal.throwIfAborted();
        // Access can end while the phone waits.
        if (links!.get(request.link) !== link) throw new LinkRefusal(E.ERR_RESOURCE_NOT_FOUND, "This page was closed. Tap its link again.");
        this.authorize(session, request.link, link);
        streams = this.collect(link);
      }
      return tuple(encodeValue(linkStreams, streams));
    } finally {
      link.pulling = false;
    }
  }

  private async open(request: LinkOpen, signal: AbortSignal, session: Session): Promise<number> {
    const { owner } = request;
    const opening = this.opening.get(session) ?? 0;
    if (opening + (this.links.get(session)?.size ?? 0) >= MAX_LINKS) {
      throw new LinkRefusal(E.ERR_OVERLOADED_BUSY, "Close the other page first.");
    }
    if (!session.peer || !this.port.allows(session, owner)) {
      throw new LinkRefusal(E.ERR_SCOPE_DENIED, "This iPhone cannot send to that computer.");
    }
    this.opening.set(session, opening + 1);
    try {
      const target = await this.port.open(session.peer, request, signal);
      if (signal.aborted || session.signal.aborted || !this.port.allows(session, owner)) {
        target.close();
        throw new LinkRefusal(E.ERR_SCOPE_DENIED);
      }
      // A route or lease can expire while the open result is in flight.
      try { target.check(); }
      catch (error) {
        target.close();
        throw error;
      }
      const id = this.next = this.next % 0xffffffff + 1;
      let links = this.links.get(session);
      if (!links) this.links.set(session, links = new Map());
      const onAbort = () => this.close(session, id);
      session.signal.addEventListener("abort", onAbort, { once: true });
      links.set(id, { owner, target, streams: new Map(), slots: new Set(), onAbort, pulling: false, usedAt: Date.now(), last: 0 });
      this.timer ??= setInterval(() => this.reap(), 5000).unref();
      return id;
    } catch (error) {
      if (!(error instanceof ServiceLinkRefusal)) throw error;
      throw new LinkRefusal(E.ERR_SCOPE_DENIED, this.port.allows(session, owner) ? error.message : "");
    } finally {
      const left = this.opening.get(session)! - 1;
      if (left) this.opening.set(session, left);
      else this.opening.delete(session);
    }
  }

  private authorize(session: Session, id: number, link: Link): void {
    try {
      if (!this.port.allows(session, link.owner)) {
        throw new LinkRefusal(E.ERR_SCOPE_DENIED, "This iPhone no longer has access to that computer.");
      }
      link.target.check();
    } catch (error) {
      this.close(session, id);
      throw error;
    }
  }

  private push(link: Link, items: LinkStreams): void {
    for (const item of items) {
      let stream = link.streams.get(item.stream);
      if (!stream) {
        // Numbers only grow, so a late change to a finished stream starts nothing.
        if (item.stream <= link.last || item.reset) continue;
        link.last = item.stream;
        stream = { id: item.stream, early: [], held: false, holding: false, ended: false, failed: false };
        link.streams.set(item.stream, stream);
        if (link.streams.size > MAX_STREAMS) stream.failed = true;
      }
      if (item.reset) {
        this.drop(link, stream);
        continue;
      }
      if (item.hold !== undefined) stream.held = item.hold;
      if (stream.live) this.write(stream, item);
      else if (item.data || item.end) stream.early.push(item);
      if ((stream.live?.socket.writableLength ?? stream.early.length * CHUNK_BYTES) > MAX_QUEUED_BYTES) stream.failed = true;
    }
    // A later reset in this batch can cancel a stream waiting for the same slot.
    this.admit(link);
    link.wake?.();
  }

  private write({ live }: Stream, item: Item): void {
    if (item.data) live!.socket.write(item.data);
    if (item.end) live!.socket.end();
  }

  /** Connect waiting streams, oldest first, while the owner has room. */
  private admit(link: Link): void {
    const { streams, slots, target } = link;
    for (const stream of streams.values()) {
      if (slots.size >= MAX_LIVE) return;
      if (slots.has(stream) || stream.failed) continue;
      slots.add(stream);
      void target.connect().then((connected) => {
        if (streams.get(stream.id) !== stream || stream.failed) return connected.close();
        const { socket } = connected;
        stream.live = connected;
        const wake = () => link.wake?.();
        socket.on("readable", wake);
        socket.on("end", wake);
        socket.on("drain", wake);
        socket.on("error", () => { stream.failed = true; });
        socket.on("close", () => {
          if (!socket.readableEnded) stream.failed = true;
          wake();
        });
        for (const item of stream.early.splice(0)) this.write(stream, item);
        wake();
      }).catch(() => {
        stream.failed = true;
        link.wake?.();
      }).finally(() => {
        if (stream.live) return;
        slots.delete(stream);
        // collect batches failures. A reset already removed its stream, so
        // nothing else will refill that slot when the pending dial settles.
        if (!streams.has(stream.id)) this.admit(link);
      });
    }
  }

  /** Read what fits in one reply, starting after the stream that was served last. */
  private collect(link: Link): Item[] {
    const items: Item[] = [];
    const before = link.streams.size;
    let room = REPLY_BYTES;
    for (const stream of [...link.streams.values()]) {
      if (items.length >= MAX_STREAMS) break;
      const { live } = stream;
      if (live && !stream.failed) {
        try { live.touch(); }
        catch { stream.failed = true; }
      }
      if (stream.failed) {
        items.push({ stream: stream.id, reset: true });
        this.drop(link, stream);
        continue;
      }
      if (!live) continue;
      const { socket } = live;
      const item: Item = { stream: stream.id };
      if (!stream.held && !stream.ended && room > 0) {
        const data = socket.read(Math.min(socket.readableLength, CHUNK_BYTES, room) || undefined) as Buffer | null;
        if (data?.length) {
          item.data = data;
          room -= data.length;
          // Served streams go to the back, so one download never starves the rest.
          link.streams.delete(stream.id);
          link.streams.set(stream.id, stream);
        }
      }
      if (socket.readableEnded && !stream.ended) {
        stream.ended = true;
        item.end = true;
      }
      const holding = socket.writableLength > (stream.holding ? 0 : HOLD_BYTES);
      if (holding !== stream.holding) item.hold = stream.holding = holding;
      if (item.data || item.end || item.hold !== undefined) items.push(item);
      if (stream.ended && (socket.writableFinished || socket.destroyed)) this.drop(link, stream);
    }
    if (link.streams.size < before) this.admit(link);
    return items;
  }

  private async wait(link: Link, signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        link.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, this.pullWaitMs);
      signal.addEventListener("abort", done, { once: true });
      link.wake = done;
    });
  }

  private drop(link: Link, stream: Stream): void {
    link.streams.delete(stream.id);
    stream.failed = true;
    if (stream.live) {
      stream.live.close();
      link.slots.delete(stream);
    }
  }

  private close(session: Session, id: number): void {
    const links = this.links.get(session);
    const link = links?.get(id);
    if (!link) return;
    links!.delete(id);
    session.signal.removeEventListener("abort", link.onAbort);
    if (!links!.size) this.links.delete(session);
    for (const stream of link.streams.values()) {
      stream.failed = true;
      stream.live?.close();
    }
    link.streams.clear();
    link.slots.clear();
    link.target.close();
    link.wake?.();
    if (!this.links.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private reap(): void {
    for (const [session, links] of this.links) for (const [id, link] of links) {
      if ((!link.pulling && Date.now() - link.usedAt > IDLE_MS) || !this.port.allows(session, link.owner)) this.close(session, id);
    }
  }

  private closed(session: Session): void {
    for (const id of [...(this.links.get(session)?.keys() ?? [])]) this.close(session, id);
  }

  dispose(): void {
    for (const session of [...this.links.keys()]) this.closed(session);
  }
}
