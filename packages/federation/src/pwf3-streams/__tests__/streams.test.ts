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
