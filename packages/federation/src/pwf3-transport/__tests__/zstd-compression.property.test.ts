import { createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { constants, zstdCompressSync } from "node:zlib";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  PWF3_HEADER_BYTES,
  Pwf3CoreFeature,
  Pwf3Flag,
  Pwf3FrameType,
  Pwf3Lane,
  WireErrorCode as E,
  type DetCbor,
} from "@pwragent/shared/contracts/pwf3";
import { encodeCbor } from "../../pwf3/cbor";
import { Pwf3Codec, type Pwf3Frame } from "../../pwf3/codec";
import { Mux } from "../mux";
import { Session, type FrameObserver, type Options } from "../session";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

function makePair(params: {
  clientFeatures: bigint;
  serverFeatures: bigint;
  handle?: Options["handle"];
}) {
  const host = identity("host");
  const viewer = identity("viewer");
  const close = vi.fn();
  let time = 0;
  const queue: (() => void)[] = [];
  const wireBytes = { clientToServer: 0, serverToClient: 0 };
  function port(target: () => Session, direction: "clientToServer" | "serverToClient") {
    return {
      pause() {},
      resume() {},
      close,
      write(bytes: Buffer, done: () => void) {
        wireBytes[direction] += bytes.length;
        queue.push(() => target().receive(bytes));
        void Promise.resolve().then(done);
      },
    };
  }
  const shared = {
    receiveScopes: 8191n,
    scopes: 8191n,
    profiles: new Map([[1, 2], [2, 2], [10, 1], [11, 1]]),
    now: () => time,
    handle: params.handle ?? (async () => {}),
  };
  const server: Session = new Session(port(() => client, "serverToClient"), {
    ...shared,
    features: params.serverFeatures,
    identity: host,
    pins: () => [viewer],
  });
  const client: Session = new Session(port(() => server, "clientToServer"), {
    ...shared,
    features: params.clientFeatures,
    identity: viewer,
    pins: () => [host],
  }, host);
  async function drain() {
    for (let i = 0; i < 100; i++) {
      while (queue.length) queue.shift()!();
      await Promise.resolve();
    }
  }
  return {
    server,
    client,
    close,
    wireBytes,
    drain,
    advance(ms: number) { time += ms; },
    cleanup() {
      client.close();
      server.close();
    },
  };
}

function representativeNavigationCbor(count: number): Buffer {
  const rows = Array.from({ length: count }, (_, i) => new Map<number, DetCbor>([
    [1, `thread-0197f8a1-0000-7000-8000-${String(i).padStart(12, "0")}`],
    [2, `Investigate PWF3 wire compression and throughput regression #${i}`],
    [3, i % 3 === 0 ? "claude" : "codex"],
    [4, `/Users/operator/github/PwrAgnt/worktrees/branch-${i % 8}`],
    [5, 1734500000000 + i * 1000],
    [6, i % 4 === 0 ? "running" : "idle"],
    [7, `Completed verification pass ${i}: checked framing, lane limits, and mixed-version negotiation.`],
  ]));
  return encodeCbor(new Map<number, DetCbor>([
    [1, "navigation.read"],
    [2, 5000],
    [3, new Map<number, DetCbor>([[1, rows]])],
  ]));
}

function representativeTranscriptJson(turns: number): Buffer {
  const items = Array.from({ length: turns }, (_, i) => ({
    turnId: `turn-${String(i).padStart(6, "0")}`,
    role: i % 2 === 0 ? "assistant" : "user",
    createdAt: 1734500000000 + i * 5000,
    text: `Turn ${i}: Reviewed packages/federation/src/pwf3/codec.ts and packages/federation/src/pwf3-transport/session.ts. Confirmed zstd frame header and windowLog limits match RFC §4.1 and §4.2.`,
  }));
  return Buffer.from(JSON.stringify({ kind: "response", method: "backend.readThread", items }));
}

it("negotiates CORE_ZSTD between Node peers, sets COMPRESSED_ZSTD, and achieves >3x wire byte reduction", async () => {
  const received: Pwf3Frame[] = [];
  const baseFeatures = 0x1a8n;
  const zstdFeatures = baseFeatures | Pwf3CoreFeature.CORE_ZSTD;

  const compressedPair = makePair({
    clientFeatures: zstdFeatures,
    serverFeatures: zstdFeatures,
    handle: async (frame) => { received.push(frame); },
  });
  const plainPair = makePair({
    clientFeatures: baseFeatures,
    serverFeatures: baseFeatures,
  });

  const observedSent: number[] = [];
  const observedReceived: number[] = [];
  const observer: FrameObserver = {
    selected() {},
    sent(lane, _type, bytes) { if (lane !== 1) observedSent.push(bytes); },
    received(lane, _type, bytes) { if (lane !== 1) observedReceived.push(bytes); },
  };
  const decodedFlags: number[] = [];
  const origDecode = Pwf3Codec.decode;
  const decodeSpy = vi.spyOn(Pwf3Codec, "decode").mockImplementation((bytes, options) => {
    const result = origDecode(bytes, options);
    if (result.ok && result.value.lane !== 1 && options?.zstd) {
      decodedFlags.push(result.value.flags);
    }
    return result;
  });

  try {
    await compressedPair.drain();
    await plainPair.drain();
    expect(compressedPair.client.features & Pwf3CoreFeature.CORE_ZSTD).toBe(Pwf3CoreFeature.CORE_ZSTD);
    expect(compressedPair.server.features & Pwf3CoreFeature.CORE_ZSTD).toBe(Pwf3CoreFeature.CORE_ZSTD);
    expect(plainPair.client.features & Pwf3CoreFeature.CORE_ZSTD).toBe(0n);

    compressedPair.client.observeFrames(observer);
    compressedPair.server.observeFrames(observer);

    const beforeCompressed = compressedPair.wireBytes.clientToServer;
    const beforePlain = plainPair.wireBytes.clientToServer;

    const navPayload = representativeNavigationCbor(120);
    const transcriptPayload = representativeTranscriptJson(120);
    const eventPayload = encodeCbor(new Map<number, DetCbor>([
      [1, 1],
      [2, 0],
      [3, 1],
      [4, Array.from({ length: 40 }, (_, i) => new Map<number, DetCbor>([
        [1, `thread-${i}`],
        [2, `Status update for thread ${i} in workspace /Users/operator/github/PwrAgnt`],
      ]))],
    ]));

    // Lane 2 (RPC_REQ), Lane 5 (BulkBlob), and Lane 3 (EventStream EVENT_BATCH)
    const rpcParams = new Map<number, DetCbor>([[1, navPayload]]);
    compressedPair.client.request(1, "navigation.read", 5000, rpcParams, compressedPair.client.signal);
    plainPair.client.request(1, "navigation.read", 5000, rpcParams, plainPair.client.signal);

    compressedPair.client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 1, flags: 0, payload: transcriptPayload });
    plainPair.client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 1, flags: 0, payload: transcriptPayload });

    compressedPair.server.send({ lane: Pwf3Lane.EventStream, frameType: 1, streamId: 0, flags: 0, payload: eventPayload });
    plainPair.server.send({ lane: Pwf3Lane.EventStream, frameType: 1, streamId: 0, flags: 0, payload: eventPayload });

    await compressedPair.drain();
    await plainPair.drain();

    const compressedDelta = compressedPair.wireBytes.clientToServer - beforeCompressed;
    const plainDelta = plainPair.wireBytes.clientToServer - beforePlain;

    expect(compressedPair.close).not.toHaveBeenCalled();
    expect(plainPair.close).not.toHaveBeenCalled();
    expect(received.length).toBeGreaterThanOrEqual(2);
    expect(decodedFlags.length).toBeGreaterThanOrEqual(3);
    expect(decodedFlags.every((f) => (f & Pwf3Flag.COMPRESSED_ZSTD) !== 0)).toBe(true);
    expect(plainDelta / compressedDelta).toBeGreaterThan(3);

    // Verify byte-for-byte integrity on the BulkBlob transcript payload.
    const bulkFrame = received.find((f) => f.lane === Pwf3Lane.BulkBlob);
    expect(bulkFrame).toBeDefined();
    expect(Buffer.from(bulkFrame!.payload).equals(transcriptPayload)).toBe(true);

    // FrameObserver reports compressed wire bytes (strictly smaller than uncompressed payloads).
    const totalObservedSent = observedSent.reduce((sum, n) => sum + n, 0);
    expect(totalObservedSent).toBeGreaterThan(0);
    expect(totalObservedSent).toBeLessThan(navPayload.length + transcriptPayload.length);
    expect(observedReceived.reduce((sum, n) => sum + n, 0)).toBe(totalObservedSent);
  } finally {
    decodeSpy.mockRestore();
    compressedPair.cleanup();
    plainPair.cleanup();
  }
});

it.each([
  ["client has CORE_ZSTD, server omits CORE_ZSTD", 0x1a9n, 0x1a8n],
  ["server has CORE_ZSTD, client omits CORE_ZSTD", 0x1a8n, 0x1a9n],
] as const)("interoperates cleanly across mixed-version peers (%s)", async (_label, clientFeatures, serverFeatures) => {
  const received: Pwf3Frame[] = [];
  const decodedFlags: number[] = [];
  const origDecode = Pwf3Codec.decode;
  const decodeSpy = vi.spyOn(Pwf3Codec, "decode").mockImplementation((bytes, options) => {
    const result = origDecode(bytes, options);
    if (result.ok && result.value.lane !== 1) decodedFlags.push(result.value.flags);
    return result;
  });
  const p = makePair({
    clientFeatures,
    serverFeatures,
    handle: async (frame) => { received.push(frame); },
  });
  try {
    await p.drain();
    expect(p.client.features & Pwf3CoreFeature.CORE_ZSTD).toBe(0n);
    expect(p.server.features & Pwf3CoreFeature.CORE_ZSTD).toBe(0n);

    const payload = representativeTranscriptJson(80);
    p.client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 1, flags: 0, payload });
    p.server.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 2, flags: 0, payload });
    await p.drain();

    expect(p.close).not.toHaveBeenCalled();
    expect(received).toHaveLength(2);
    expect(decodedFlags).toHaveLength(2);
    expect(decodedFlags.every((f) => (f & Pwf3Flag.COMPRESSED_ZSTD) === 0)).toBe(true);
    expect(Buffer.from(received[0]!.payload).equals(payload)).toBe(true);
    expect(Buffer.from(received[1]!.payload).equals(payload)).toBe(true);
  } finally {
    decodeSpy.mockRestore();
    p.cleanup();
  }
});

it("never inflates random or tiny payloads and always round-trips adaptively encoded frames", () => {
  const compressibleLanes = [Pwf3Lane.InteractiveRpc, Pwf3Lane.EventStream, Pwf3Lane.BulkBlob] as const;

  // Property 1: incompressible random payloads never set COMPRESSED_ZSTD and never inflate.
  fc.assert(fc.property(
    fc.constantFrom(...compressibleLanes),
    fc.integer({ min: 0, max: 8192 }),
    (lane, size) => {
      const raw = randomBytes(size);
      const payload = lane === Pwf3Lane.BulkBlob ? raw : encodeCbor(new Map<number, DetCbor>([[1, raw]]));
      const frame: Pwf3Frame = {
        lane,
        frameType: lane === Pwf3Lane.BulkBlob ? 2 : 1,
        streamId: lane === Pwf3Lane.EventStream ? 0 : 1,
        flags: 0,
        payload,
      };
      const plain = Pwf3Codec.encode(frame);
      const adaptive = Pwf3Codec.encode(frame, { zstd: true, compress: true });
      expect(plain.ok).toBe(true);
      expect(adaptive.ok).toBe(true);
      if (!plain.ok || !adaptive.ok) return;
      expect(adaptive.value.length).toBeLessThanOrEqual(plain.value.length);
      expect(adaptive.value[6]! & Pwf3Flag.COMPRESSED_ZSTD).toBe(0);
      const decoded = Pwf3Codec.decode(adaptive.value, { zstd: true });
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(Buffer.from(decoded.value.payload).equals(payload)).toBe(true);
    },
  ), { numRuns: 30 });

  // Property 2: repetitive / structured payloads never inflate, compress when >= 256 B, and round-trip cleanly.
  fc.assert(fc.property(
    fc.constantFrom(...compressibleLanes),
    fc.integer({ min: 1, max: 400 }),
    fc.string({ minLength: 1, maxLength: 32 }),
    (lane, repeats, token) => {
      const text = token.repeat(repeats);
      const payload = lane === Pwf3Lane.BulkBlob
        ? Buffer.from(text)
        : encodeCbor(new Map<number, DetCbor>([[1, text]]));
      const frame: Pwf3Frame = {
        lane,
        frameType: lane === Pwf3Lane.BulkBlob ? 2 : 1,
        streamId: lane === Pwf3Lane.EventStream ? 0 : 1,
        flags: 0,
        payload,
      };
      const plain = Pwf3Codec.encode(frame);
      const adaptive = Pwf3Codec.encode(frame, { zstd: true, compress: true });
      expect(plain.ok).toBe(true);
      expect(adaptive.ok).toBe(true);
      if (!plain.ok || !adaptive.ok) return;
      expect(adaptive.value.length).toBeLessThanOrEqual(plain.value.length);
      const isCompressed = (adaptive.value[6]! & Pwf3Flag.COMPRESSED_ZSTD) !== 0;
      if (payload.length < 256) expect(isCompressed).toBe(false);
      if (isCompressed) expect(adaptive.value.length).toBeLessThan(plain.value.length);
      if (repeats >= 64 && payload.length >= 256) expect(isCompressed).toBe(true);
      const decoded = Pwf3Codec.decode(adaptive.value, { zstd: true });
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(Buffer.from(decoded.value.payload).equals(payload)).toBe(true);
    },
  ), { numRuns: 30 });
});

it("keeps Control, RealtimeIo, and pre-auth frames uncompressed and rejects compressed handshake frames", () => {
  const bigText = Buffer.from("repeatable-text-".repeat(200));

  // Lane 4 (RealtimeIo) stays uncompressed under adaptive encoding.
  const ptyFrame: Pwf3Frame = { lane: Pwf3Lane.RealtimeIo, frameType: 1, streamId: 1, flags: 0, payload: bigText };
  const ptyWire = Pwf3Codec.encode(ptyFrame, { zstd: true, compress: true });
  expect(ptyWire.ok).toBe(true);
  if (ptyWire.ok) expect(ptyWire.value[6]! & Pwf3Flag.COMPRESSED_ZSTD).toBe(0);

  // Lane 1 (Control PEER_DIR_DELTA) stays uncompressed under adaptive encoding.
  const controlPayload = encodeCbor(new Map<number, DetCbor>([[1, bigText.toString("utf8")]]));
  const controlFrame: Pwf3Frame = { lane: Pwf3Lane.Control, frameType: Pwf3FrameType.Control.PEER_DIR_DELTA, streamId: 0, flags: 0, payload: controlPayload };
  const controlWire = Pwf3Codec.encode(controlFrame, { zstd: true, compress: true });
  expect(controlWire.ok).toBe(true);
  if (controlWire.ok) expect(controlWire.value[6]! & Pwf3Flag.COMPRESSED_ZSTD).toBe(0);

  // Pre-auth rejects COMPRESSED_ZSTD even if zstd: true is passed.
  const preAuthWire = Pwf3Codec.encode(
    { lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 1, flags: Pwf3Flag.COMPRESSED_ZSTD, payload: Buffer.alloc(512) },
    { preAuth: true, zstd: true, compress: true },
  );
  expect(preAuthWire.ok).toBe(false);

  // SESSION_ROLE rejects COMPRESSED_ZSTD even post-auth.
  const sessionRolePayload = encodeCbor(new Map<number, DetCbor>([[1, 4], [2, 1]]));
  const compressedRole = Pwf3Codec.encode(
    { lane: Pwf3Lane.Control, frameType: Pwf3FrameType.Control.SESSION_ROLE, streamId: 0, flags: Pwf3Flag.COMPRESSED_ZSTD, payload: sessionRolePayload },
    { zstd: true },
  );
  expect(compressedRole.ok).toBe(false);
});

it("rejects decompression bombs, oversized declared lengths, and oversized uncompressed inputs", () => {
  // 1. Small-window decompression bomb: 1 MiB zeros compressed with windowLog 16 -> ~83 bytes.
  const smallWindowBomb = zstdCompressSync(Buffer.alloc(1024 * 1024), {
    params: { [constants.ZSTD_c_windowLog]: 16 },
  });
  const makeRawCompressed = (lane: Pwf3Lane, declaredSize: number, body: Uint8Array) => {
    const buf = Buffer.alloc(PWF3_HEADER_BYTES + 4 + body.length);
    buf.writeUInt32BE(0x50574633, 0);
    buf.set([3, lane, Pwf3Flag.COMPRESSED_ZSTD, 1], 4);
    buf.writeUInt32BE(lane === Pwf3Lane.EventStream ? 0 : 1, 8);
    buf.writeUInt32BE(4 + body.length, 12);
    buf.writeUInt32BE(declaredSize, 16);
    buf.set(body, 20);
    return buf;
  };

  // Declared size > lane ceiling -> ERR_FRAME_TOO_LARGE before decompression.
  const declaredTooLarge = makeRawCompressed(Pwf3Lane.RealtimeIo, 65537, smallWindowBomb);
  expect(Pwf3Codec.decode(declaredTooLarge, { zstd: true })).toEqual({
    ok: false,
    error: { code: E.ERR_FRAME_TOO_LARGE, retryable: false },
  });

  // Declared size within lane ceiling, but stream actually expands to 1 MiB -> rejected.
  const lyingBomb = makeRawCompressed(Pwf3Lane.RealtimeIo, 65536, smallWindowBomb);
  expect(Pwf3Codec.decode(lyingBomb, { zstd: true }).ok).toBe(false);

  // Large-window bomb (windowLog > 16 on 64 KiB lane) -> rejected by ZSTD_d_windowLogMax.
  const largeWindowBomb = zstdCompressSync(Buffer.alloc(10 * 1024 * 1024));
  const windowBombFrame = makeRawCompressed(Pwf3Lane.RealtimeIo, 65536, largeWindowBomb);
  expect(Pwf3Codec.decode(windowBombFrame, { zstd: true }).ok).toBe(false);

  // Uncompressed payload exceeding lane limit rejected even if it would compress tiny.
  const oversized = Pwf3Codec.encode(
    { lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 1, flags: 0, payload: Buffer.alloc(262145) },
    { zstd: true, compress: true },
  );
  expect(oversized).toEqual({
    ok: false,
    error: { code: E.ERR_FRAME_TOO_LARGE, retryable: false },
  });
});

it("does not redundantly decode or decompress outbound frames in Mux.push()", () => {
  const mux = new Mux({ zstd: true, compress: true });
  const decodeSpy = vi.spyOn(Pwf3Codec, "decode");
  try {
    const rpcPayload = representativeNavigationCbor(40);
    const rpcFrame: Pwf3Frame = { lane: Pwf3Lane.InteractiveRpc, frameType: 1, streamId: 1, flags: 0, payload: rpcPayload };
    const bulkPayload = representativeTranscriptJson(40);
    const bulkFrame: Pwf3Frame = { lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 3, flags: 0, payload: bulkPayload };

    mux.push(rpcFrame, 100);
    mux.push(bulkFrame, 200);

    // Mutate caller's frame objects after push to confirm Mux retained an isolated snapshot.
    rpcFrame.streamId = 999;
    rpcPayload[0] = 0xff;
    bulkFrame.streamId = 888;

    expect(decodeSpy).not.toHaveBeenCalled();

    const first = mux.take()!;
    expect(first.frame.streamId).toBe(1);
    expect(first.bytes[6]! & Pwf3Flag.COMPRESSED_ZSTD).toBe(Pwf3Flag.COMPRESSED_ZSTD);
    expect(first.frame.payload[0]).not.toBe(0xff);

    const second = mux.take()!;
    expect(second.frame.streamId).toBe(3);
    expect(second.bytes[6]! & Pwf3Flag.COMPRESSED_ZSTD).toBe(Pwf3Flag.COMPRESSED_ZSTD);
    expect(second.bytes.length).toBeLessThan(bulkPayload.length);
  } finally {
    decodeSpy.mockRestore();
  }
});

it("handles compressed RPC_REQ whose remaining budget decrements while queued", async () => {
  const received: Pwf3Frame[] = [];
  const zstdFeatures = 0x1a8n | Pwf3CoreFeature.CORE_ZSTD;
  const p = makePair({
    clientFeatures: zstdFeatures,
    serverFeatures: zstdFeatures,
    handle: async (frame) => { received.push(frame); },
  });
  try {
    await p.drain();
    // Queue a first frame so the second request waits in Mux while clock advances.
    p.client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 1, flags: 0, payload: representativeTranscriptJson(40) });
    const params = new Map<number, DetCbor>([[1, representativeNavigationCbor(40)]]);
    p.client.request(1, "navigation.read", 1000, params, p.client.signal);
    p.advance(800);
    await p.drain();
    expect(p.close).not.toHaveBeenCalled();
    expect(received.some((f) => f.lane === Pwf3Lane.InteractiveRpc && f.frameType === 1)).toBe(true);
  } finally {
    p.cleanup();
  }
});
