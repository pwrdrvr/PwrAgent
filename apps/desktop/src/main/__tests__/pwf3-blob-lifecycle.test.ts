import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { protocol } from "@pwragent/federation/pwf3-transport/mux";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { SCOPE_BLOB, blobFrames } from "@pwragent/federation/pwf3-streams/bulk-blob";
import { BlobBridge } from "../federation/pwf3-blob-bridge";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";

function peer(id: string) {
  const pem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
  return { ...Pwf3IdentityKeyStore.fromPem(id, pem.toString()), scopes: SCOPE_BLOB | 64n };
}

// The ordered relay delivers authenticated frames. At each staging boundary
// the model either loses its grant or fails just the local storage operation.
async function replay(phase: string, event: "revoke" | "storage" | "close") {
  const sender = peer("sender");
  const receiver = peer("receiver");
  const closed = vi.fn();
  const terminal = vi.fn();
  const discard = vi.fn(async () => {});
  const queue: Array<() => void> = [];
  function port(remote: () => Session) {
    return { close: closed, pause() {}, resume() {}, write(bytes: Buffer, done: () => void) {
      queue.push(() => { remote().receive(bytes); done(); });
    } };
  }
  async function drain() {
    do {
      while (queue.length) queue.shift()!();
      await new Promise<void>(resolve => setImmediate(resolve));
    } while (queue.length);
  }
  function step(name: string) {
    if (phase !== name) return;
    if (event === "storage") throw new Error("private local path");
    if (event === "close") return client.close();
    sender.scopes = 64n;
    server.refresh();
  }
  const bridge = new BlobBridge(() => async () => {
    step("open");
    return {
      prefix: Buffer.alloc(0), discard,
      append: async () => step("append"),
      commit: async signal => { step("commit"); signal.throwIfAborted(); },
    };
  });
  const common = { features: 0n, scopes: sender.scopes, profiles: new Map(), now: () => performance.now() };
  const server: Session = new Session(port(() => client), {
    ...common, identity: receiver, pins: () => [sender],
    async handle(frame, signal, session) {
      if (frame.lane === 4) terminal();
      else await bridge.handle(frame, signal, session);
    },
  });
  const client: Session = new Session(port(() => server), {
    ...common, identity: sender, pins: () => [receiver], handle: bridge.handle,
  }, receiver);
  const sent = vi.spyOn(client, "send");
  const caller = new AbortController();
  try {
    await drain();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let outcome = "pending";
    const transfer = bridge.push(client, 1, Buffer.from("payload"), caller.signal).then(
      () => { outcome = "success"; },
      () => { outcome = "failed"; },
    );
    await drain();
    try {
      // Before the first ACK there may be no incoming lane signal. Expiry
      // must still settle locally without sending ABORT on a revoked scope.
      if (event === "revoke" && phase === "open") {
        await vi.advanceTimersByTimeAsync(30000);
        await drain();
      }
      expect(outcome).toBe("failed");
      expect(sent.mock.calls.filter(([frame]) => frame.lane === 5 && frame.frameType === 5)).toHaveLength(0);
      if (event === "close") return;
      expect(discard).toHaveBeenCalledTimes(event === "storage" && phase === "open" ? 0 : 1);
      client.send({ lane: 4, frameType: 1, streamId: 2, flags: 0, payload: Buffer.from("ok") });
      await drain();
      expect(closed).not.toHaveBeenCalled();
      expect(terminal).toHaveBeenCalledOnce();
    } finally {
      caller.abort();
      await transfer;
    }
  } finally {
    vi.useRealTimers();
    client.close();
    server.close();
  }
}

it.each(["open", "append", "commit"])("isolates a storage failure during %s", phase => replay(phase, "storage"));
it.each(["open", "append", "commit"])("stops awaiting the %s ACK on grant loss", phase => replay(phase, "revoke"));
it("stops waiting when the sending session closes", () => replay("append", "close"));

it("still rejects malformed input even when discarding the stage fails", async () => {
  const bridge = new BlobBridge(() => async () => ({
    prefix: Buffer.alloc(0), append: async () => {}, commit: async () => {},
    discard: async () => { throw new Error("cleanup failed"); },
  }));
  const session = { send: vi.fn(), features: 0n } as unknown as Session;
  const signal = new AbortController().signal;
  const [open, chunk] = blobFrames(1, Buffer.alloc(1));
  await bridge.handle(open, signal, session);
  chunk.payload[7] = 1;
  await expect(bridge.handle(chunk, signal, session)).rejects.toBe(protocol);
});
