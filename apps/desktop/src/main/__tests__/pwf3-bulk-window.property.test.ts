import { createHash } from "node:crypto";
import fc from "fast-check";
import { expect, it } from "vitest";
import { blobFrame } from "@pwragent/federation/pwf3-streams/bulk-blob";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { checkpoint, PrefixDigest } from "../federation/pwf3-file-stage";
import { RawBinding } from "../federation/pwf3-blob-bridge";

const chunk = 256 * 1024 - 24;
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

async function replay(count: number, fault: "none" | "abort" | "skip" | "duplicate") {
  const frames: { end: number; barrier: boolean }[] = [];
  const length = count * chunk + 1;
  let submitted = 0;
  let confirmed = 0;
  let released = 0;
  const session = {
    send() {},
    async sendStream(frame: ReturnType<typeof blobFrame>) {
      const barrier = frame.frameType === 4;
      if (!barrier) {
        expect(Buffer.from(frame.payload.buffer, frame.payload.byteOffset, 8).readBigUInt64BE()).toBe(BigInt(submitted));
        submitted += frame.payload.length - 8;
      }
      frames.push({ end: submitted, barrier });
    },
  } as unknown as Session;
  const binding = new RawBinding(session, 1, {
    length: BigInt(length), start: 0n, check() {},
    progress(offset) { confirmed = Number(offset); },
  }, new AbortController().signal, () => released++);
  const result = binding.push(Buffer.alloc(length)).then(() => "ok", () => "failed");
  const ack = (offset: number) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64BE(BigInt(offset));
    return binding.receive(blobFrame(1, 3, bytes));
  };
  try {
    for (let step = 0; step <= count + 1; step++) {
      await turn();
      // Ordered credit model: withhold all replies, then release one slot at a time.
      expect(frames.length).toBe(Math.min(24, count + 1 - step) || 1);
      expect(submitted - confirmed).toBeLessThanOrEqual(6 * 1024 * 1024);
      const next = frames.shift()!;
      expect(next.barrier).toBe(step === count + 1);
      if (step === 1 && fault !== "none") {
        if (fault === "abort") binding.abort();
        else await ack(fault === "skip" ? next.end + 1 : confirmed);
        break;
      }
      await ack(next.end);
      expect(confirmed).toBe(next.end);
    }
    expect(await result).toBe(fault === "none" ? "ok" : "failed");
    expect(released).toBe(1);
  } finally {
    binding.abort();
  }
}

it("fills and slides a bounded window, draining data before the same-offset barrier", () => replay(37, "none"));
it("releases exactly once across ACK faults and cancellation", async () => {
  const fault = fc.constantFrom("abort", "skip", "duplicate", "none");
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 8 }), fault, replay), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

it("matches a whole-prefix oracle across arbitrary rewinds and changed suffixes", async () => {
  const size = 2 * checkpoint + 173;
  const original = Buffer.alloc(size, 41);
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: size }), {
    minLength: 1, maxLength: 4,
  }), async offsets => {
    const model = Buffer.from(original);
    const prefix = new PrefixDigest(size);
    prefix.append(model);
    for (const [step, offset] of offsets.entries()) {
      let scanned = 0;
      const state = await prefix.at({
        length: size,
        async read(target, start) {
          scanned += target.length;
          model.copy(target, 0, start, start + target.length);
        },
      }, offset);
      expect(scanned).toBeLessThan(checkpoint);
      expect(state.copy().digest()).toEqual(createHash("sha256").update(model.subarray(0, offset)).digest());
      prefix.rewind(offset, state);
      model.fill(step, offset);
      prefix.append(model.subarray(offset));
      expect(prefix.digest()).toEqual(createHash("sha256").update(model).digest());
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 3) });
});

it("cancels the producer even when the carrier has not completed its current write", async () => {
  const started = Promise.withResolvers<void>();
  const write = Promise.withResolvers<void>();
  const session = {
    send() {},
    sendStream() { started.resolve(); return write.promise; },
  } as unknown as Session;
  const binding = new RawBinding(session, 1, {
    length: 1n, start: 0n, check() {},
  }, new AbortController().signal, () => {});
  const result = binding.push(Buffer.of(1)).then(() => "sent", () => "aborted");
  await started.promise;
  binding.abort();
  try {
    expect(await Promise.race([result, turn().then(() => "blocked")])).toBe("aborted");
  } finally {
    write.resolve();
  }
});

it("extends sparse resume proofs only over new bytes between successive reconnects", async () => {
  const bytes = Buffer.alloc(4 * checkpoint, 7);
  // A larger declared length spaces saved hash states four MiB apart.
  const prefix = new PrefixDigest(4 * 1024 * checkpoint);
  prefix.append(bytes);
  let scanned = 0;
  const source = {
    length: bytes.length,
    async read(target: Buffer, start: number) {
      scanned += target.length;
      bytes.copy(target, 0, start, start + target.length);
    },
  };
  for (const offset of [checkpoint, checkpoint, 2 * checkpoint, 3 * checkpoint]) {
    const state = await prefix.at(source, offset);
    expect(state.digest()).toEqual(createHash("sha256").update(bytes.subarray(0, offset)).digest());
    expect(scanned).toBe(offset);
  }
});
