import type { DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { fields, tuple } from "../../packages/federation/relay/viewer";
import { check } from "../../packages/federation/src/pwf3/cbor-values";

export type LoopbackLink = { url: string; protocol: "http" | "https"; host: "localhost" | "127.0.0.1" | "::1"; port: number };

/** The port a link names on the computer that wrote it, or undefined for any other link. */
export function loopbackLink(raw: string): LoopbackLink | undefined {
  if (!/^https?:\/\//i.test(raw) || /[\s\\]/.test(raw) || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.username || url.password) return;
  const protocol = url.protocol === "https:" ? "https" : "http";
  const host = url.hostname === "localhost" || url.hostname.endsWith(".localhost") ? "localhost"
    : url.hostname === "127.0.0.1" ? "127.0.0.1" : url.hostname === "[::1]" ? "::1" : undefined;
  return host && { url: url.href, protocol, host, port: Number(url.port || (protocol === "https" ? 443 : 80)) };
}

/** Swift's listener and page. It numbers each connection the page makes. */
export type NativePage = {
  write(stream: number, data: Uint8Array): Promise<unknown>;
  end(stream: number): Promise<unknown>;
  reset(stream: number): Promise<unknown>;
};

type Item = { stream: number; data?: Uint8Array; end?: true; reset?: true; hold?: boolean };
type Stream = {
  /** Bytes from the computer that the page has not taken yet. */
  queued: number;
  holding: boolean;
  sent: boolean;
  received: boolean;
  writing: Promise<unknown>;
  /** The computer asked for a pause. Resolves when it wants more. */
  pause?: PromiseWithResolvers<void>;
};

const CHUNK_BYTES = 32768;
// One frame from the phone holds 64 KB, header and all.
const PUSH_BYTES = 48000;
const PUSH_ITEMS = 64;
const HOLD_BYTES = 256 * 1024;

function wire({ stream, data, end, reset, hold }: Item) {
  return tuple(stream, data, end, reset, hold);
}

/**
 * The phone's end of one page: carries the page's connections to the computer
 * in two calls, one that waits for bytes and one that sends them. A slow
 * connection pauses only itself, in either direction.
 */
export class LinkPage {
  private readonly streams = new Map<number, Stream>();
  private readonly outgoing: { item: Item; done?: () => void }[] = [];
  private pushing = false;
  private last = 0;
  private stopped = false;

  constructor(private readonly call: (params: ReturnType<typeof tuple>) => Promise<Map<number, DetCbor>>,
    private readonly link: number, private readonly native: NativePage, private readonly failed: (error: unknown) => void) {
    void this.pull();
  }

  /** Bytes the page sent. Resolves when it may send more on this connection. */
  async receive(id: number, data: Uint8Array | undefined, end: boolean): Promise<void> {
    if (this.stopped) return;
    let stream = this.streams.get(id);
    // Numbers only grow. A late one belongs to a connection that has ended.
    if (!stream && id <= this.last) return;
    this.last = Math.max(this.last, id);
    if (!stream) this.streams.set(id, stream = { queued: 0, holding: false, sent: false, received: false, writing: Promise.resolve() });
    if (stream.sent) return;
    let last: Promise<void> | undefined;
    for (let at = 0; data && at < data.length; at += CHUNK_BYTES) {
      const item: Item = { stream: id, data: data.slice(at, at + CHUNK_BYTES) };
      last = new Promise(done => { this.outgoing.push({ item, done }); });
    }
    if (end) {
      stream.sent = true;
      last = new Promise(done => { this.outgoing.push({ item: { stream: id, end: true }, done }); });
      this.settle(id, stream);
    }
    void this.push();
    await last;
    await stream.pause?.promise;
  }

  /** The page dropped a connection. */
  reset(id: number): void {
    if (this.stopped || !this.streams.delete(id)) return;
    this.queue({ stream: id, reset: true });
  }

  close(): void {
    if (this.stopped) return;
    this.stop();
    void this.call(tuple("close", this.link)).catch(() => {});
  }

  private stop(): void {
    this.stopped = true;
    for (const { pause } of this.streams.values()) pause?.resolve();
    this.streams.clear();
    for (const { done } of this.outgoing.splice(0)) done?.();
  }

  private fail(error: unknown): void {
    if (this.stopped) return;
    this.stop();
    this.failed(error);
  }

  private queue(item: Item): void {
    this.outgoing.push({ item });
    void this.push();
  }

  private settle(id: number, stream: Stream): void {
    if (stream.sent && stream.received && !stream.queued && this.streams.get(id) === stream) this.streams.delete(id);
  }

  private async push(): Promise<void> {
    if (this.pushing) return;
    this.pushing = true;
    try {
      while (this.outgoing.length && !this.stopped) {
        let count = 0;
        for (let bytes = 0; count < this.outgoing.length && count < PUSH_ITEMS; count++) {
          bytes += this.outgoing[count]!.item.data?.length ?? 0;
          if (count && bytes > PUSH_BYTES) break;
        }
        const batch = this.outgoing.splice(0, count);
        try {
          await this.call(tuple("push", this.link, batch.map(({ item }) => wire(item))));
        } finally {
          for (const { done } of batch) done?.();
        }
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.pushing = false;
    }
  }

  private async pull(): Promise<void> {
    try {
      while (!this.stopped) {
        const items = (await this.call(tuple("pull", this.link))).get(1);
        check(Array.isArray(items));
        if (this.stopped) return;
        for (const value of items) this.deliver(fields(value));
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private deliver(item: Map<number, DetCbor>): void {
    const id = item.get(1) as number;
    const stream = this.streams.get(id);
    // A connection the page already dropped.
    if (!stream) return;
    const data = item.get(2);
    if (item.get(4)) {
      this.streams.delete(id);
      stream.pause?.resolve();
      void this.native.reset(id).catch(() => {});
      return;
    }
    if (item.get(5) === true) stream.pause ??= Promise.withResolvers<void>();
    if (item.get(5) === false) {
      stream.pause?.resolve();
      stream.pause = undefined;
    }
    if (data instanceof Uint8Array) {
      stream.queued += data.length;
      if (!stream.holding && stream.queued > HOLD_BYTES) {
        stream.holding = true;
        this.queue({ stream: id, hold: true });
      }
      this.write(id, stream, async () => {
        await this.native.write(id, data);
        stream.queued -= data.length;
        if (stream.holding && stream.queued < CHUNK_BYTES && this.streams.get(id) === stream) {
          stream.holding = false;
          this.queue({ stream: id, hold: false });
        }
      });
    }
    if (item.get(3)) {
      this.write(id, stream, () => this.native.end(id));
      stream.received = true;
    }
    this.settle(id, stream);
  }

  private write(id: number, stream: Stream, work: () => Promise<unknown>): void {
    stream.writing = stream.writing.then(work).then(() => this.settle(id, stream), () => this.reset(id));
  }
}
