import { expect, it, vi } from "vitest";
import { decodeRealtime, resize, tcpClose, tcpOpen, writeRealtime } from "../realtime-io";
import { BlobReceiver, blobFrames, streamRpcItems } from "../bulk-blob";
import { Pwf3Codec } from "../../pwf3/codec";
import { unwrap } from "../../pwf3-transport/mux";

const signal = new AbortController().signal;

it("preserves binary payloads and bounds every encoded item", async () => {
  const bytes = Buffer.alloc(3000000, 255);
  const output: Uint8Array[] = [];
  await writeRealtime(2, 1, (async function* () { yield bytes; })(), async frame => {
    expect(frame.payload.length).toBeLessThanOrEqual(65536);
    output.push(frame.payload);
  }, signal);
  expect(Buffer.concat(output).equals(bytes)).toBe(true);
  expect(decodeRealtime(resize(1, 512, 10))).toMatchObject({ cols: 512, rows: 10 });
  expect(decodeRealtime(tcpOpen(1, "target", 999))).toMatchObject({ target: "target", port: 999 });
  expect(decodeRealtime(tcpClose(1, 42))).toMatchObject({ reason: 42 });
  await streamRpcItems(1, bytes, async frame => {
    expect(unwrap(Pwf3Codec.encode(frame)).length).toBeLessThanOrEqual(262144);
  }, signal);
});

it.each(["success", "gap", "replay", "corrupt", "early", "cancel"])("publishes only a complete verified prefix plus suffix (%s)", async mode => {
  const bytes = Buffer.alloc(600000, 123);
  const writes: Uint8Array[] = [bytes.subarray(0, 17)];
  const commit = vi.fn(async () => {});
  const discard = vi.fn(async () => {});
  const receiver = new BlobReceiver(async () => ({
    prefix: writes[0], append: async chunk => { writes.push(chunk); }, commit, discard,
  }));
  const frames = [...blobFrames(1, bytes, 17)];
  if (mode === "gap") frames.splice(1, 1);
  if (mode === "replay") frames.splice(1, 0, frames[1]);
  if (mode === "corrupt") frames[1].payload[9]++;
  if (mode === "early") frames.splice(2, 2);
  const controller = new AbortController();
  const run = async () => {
    for (const frame of frames) {
      expect(commit).not.toHaveBeenCalled();
      if (mode === "cancel" && frame.frameType === 4) controller.abort();
      await receiver.receive(frame, controller.signal);
    }
  };
  if (mode === "success") {
    await run();
    expect(Buffer.concat(writes).equals(bytes)).toBe(true);
    expect(commit).toHaveBeenCalledTimes(1);
  } else {
    await expect(run()).rejects.toBeDefined();
    expect(discard).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  }
});

it.each([1, 4] as const)("stops pulling realtime type %i when aborted during a write", async type => {
  const controller = new AbortController();
  const events: string[] = [];
  async function* source() {
    try {
      yield Buffer.of(1);
      events.push("pulled again");
    } finally {
      events.push("released");
    }
  }
  const reason = new Error("cancelled");
  const result = writeRealtime(1, type, source(), async () => controller.abort(reason), controller.signal);
  await expect(result).rejects.toBe(reason);
  expect(events).toEqual(["released"]);
});

it("never acknowledges an append that finishes after the receiver discarded its stage", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const discard = vi.fn(async () => {});
  const receiver = new BlobReceiver(async () => ({
    prefix: Buffer.alloc(0), append: () => pending, commit: async () => {}, discard,
  }));
  const [open, data] = [...blobFrames(1, Buffer.of(1))];
  await receiver.receive(open, signal);
  const ack = receiver.receive(data, signal);
  await receiver.abort();
  finish();
  await expect(ack).rejects.toBeDefined();
  expect(discard).toHaveBeenCalledTimes(1);
});

it("observes cancellation while waiting for an empty realtime chunk", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled");
  async function* source() {
    controller.abort(reason);
    yield Buffer.alloc(0);
  }
  await expect(writeRealtime(1, 1, source(), async () => {}, controller.signal)).rejects.toBe(reason);
});

it("never pulls a pre-cancelled source or emits empty realtime frames", async () => {
  const pulled = vi.fn();
  async function* source() {
    pulled();
    yield Buffer.alloc(0);
    yield Buffer.alloc(65536);
  }
  const lengths: number[] = [];
  const write = async (frame: { payload: Uint8Array }) => { lengths.push(frame.payload.length); };
  const cancelled = AbortSignal.abort();
  await expect(writeRealtime(1, 1, source(), write, cancelled)).rejects.toBe(cancelled.reason);
  expect(pulled).not.toHaveBeenCalled();
  await writeRealtime(1, 1, source(), write, signal);
  expect(lengths).toEqual([65536]);
});
