import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { fields, Session } from "../../pwf3-transport/session";
import { blobFrames, BlobReceiver } from "../bulk-blob";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

it("keeps RPCs and keepalives moving through an opaque relay during 10 MiB and PTY traffic", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const host = identity("host-private-identifier");
  const viewer = identity("viewer-private-identifier");
  const pty = Buffer.alloc(65536, "private-terminal-data");
  const blob = Buffer.alloc(10 * 1024 * 1024, "private-blob-data");
  const close = vi.fn();
  const queue: (() => void)[] = [];
  const latency: number[] = [];
  const keepalive: number[] = [];
  const starts = new Map<number, number>();
  let terminal = 0;
  let committed = false;
  let received = 0;
  let leaked = false;
  const receiver = new BlobReceiver(async () => ({
    prefix: Buffer.alloc(0), discard: async () => {},
    append: async bytes => { received += bytes.length; },
    commit: async () => { committed = true; },
  }));
  function port(target: () => Session) {
    return { close, pause() {}, resume() {}, write(bytes: Buffer, done: () => void) {
      leaked ||= [host.id, viewer.id, "private-terminal-data", "private-blob-data"].some(value => bytes.includes(value));
      queue.push(() => { target().receive(bytes); done(); });
    } };
  }
  const common = { features: 256n, scopes: 8191n, profiles: new Map([[1, 1], [10, 1], [11, 1]]), now: () => performance.now() };
  const server: Session = new Session(port(() => client), {
    ...common, identity: host, pins: () => [viewer],
    async handle(frame, signal, session) {
      if (frame.lane === 4) terminal += frame.payload.length;
      if (frame.lane === 5) await receiver.receive(frame, signal);
      if (frame.lane === 2) session.send({ ...frame, frameType: 2, payload: fields(true) });
    },
  });
  const client: Session = new Session(port(() => server), {
    ...common, identity: viewer, pins: () => [host],
    async handle(frame) { latency.push(performance.now() - starts.get(frame.streamId)!); },
  }, host);
  async function drain() {
    do {
      while (queue.length) queue.shift()!();
      await new Promise<void>(resolve => setImmediate(resolve));
    } while (queue.length);
  }
  try {
    await drain();
    let id = 0;
    for (const frame of blobFrames(2, blob)) {
      client.send(frame);
      for (let i = 0; i < 4; i++) {
        client.send({ lane: 4, frameType: 1, streamId: 1, flags: 0, payload: pty });
        starts.set(++id, performance.now());
        client.request(id, "navigation.read", 10000, null, new AbortController().signal);
      }
      const start = performance.now();
      vi.advanceTimersByTime(20000);
      await drain();
      // The relay has drained both directions, including both PONGs. This
      // bounds the keepalive RTT from above even with application traffic.
      keepalive.push(performance.now() - start);
    }
    expect(close).not.toHaveBeenCalled();
    expect(committed).toBe(true);
    expect(received).toBe(blob.length);
    expect(terminal).toBe(id * pty.length);
    expect(latency).toHaveLength(id);
    expect(latency.sort((a, b) => a - b)[Math.floor(id * 0.99)]).toBeLessThan(1000);
    expect(keepalive.sort((a, b) => a - b)[Math.floor(keepalive.length * 0.99)]).toBeLessThan(1000);
    expect(leaked).toBe(false);
  } finally {
    server.close();
    client.close();
    vi.useRealTimers();
  }
});
