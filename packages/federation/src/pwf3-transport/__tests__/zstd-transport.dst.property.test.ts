import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { constants, zstdCompressSync } from "node:zlib";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  PWF3_HEADER_BYTES,
  Pwf3CoreFeature,
  Pwf3Flag,
  Pwf3Lane,
  type DetCbor,
} from "@pwragent/shared/contracts/pwf3";
import { encodeCbor } from "../../pwf3/cbor";
import { Pwf3Codec, PWF3_ZSTD_MIN_PAYLOAD_BYTES, type Pwf3Frame } from "../../pwf3/codec";
import { Mux } from "../mux";
import { fields, Session, type Options } from "../session";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

async function drainScheduler(scheduler: fc.Scheduler, maxSteps = 2000) {
  let steps = 0;
  for (let idle = 0; idle < 8 && steps < maxSteps; ) {
    if (scheduler.count() > 0) {
      await scheduler.waitOne();
      steps++;
      idle = 0;
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
      idle++;
    }
  }
  if (scheduler.count() > 0) {
    throw new Error(`DST scheduler stalled with ${scheduler.count()} pending tasks after ${steps} steps`);
  }
}

type PayloadKind = "tiny" | "boundary" | "compressible" | "random";

function makePayload(kind: PayloadKind, seq: number): Buffer {
  switch (kind) {
    case "tiny":
      return Buffer.from(`small-${seq}`);
    case "boundary":
      // Near the 256-byte threshold where compression/budget changes can flip flags.
      return Buffer.from(`row-${seq}:` + "abcdef0123456789".repeat(16));
    case "compressible":
      return Buffer.from(JSON.stringify({
        seq,
        title: `Thread ${seq} navigation update`,
        summary: "Repeated structured federation payload text ".repeat(24),
      }));
    case "random":
      return randomBytes(512 + (seq % 17) * 64);
  }
}

type DstOp =
  | { kind: "rpc"; payloadKind: PayloadKind; budgetMs: number }
  | { kind: "cancel"; targetIndex: number }
  | { kind: "bulk"; payloadKind: PayloadKind }
  | { kind: "pty"; payloadKind: PayloadKind }
  | { kind: "event"; payloadKind: PayloadKind }
  | { kind: "tick"; deltaMs: number };

const payloadKindArb = fc.constantFrom<PayloadKind>("tiny", "boundary", "compressible", "random");
const dstOpArb: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("rpc" as const),
    payloadKind: payloadKindArb,
    budgetMs: fc.constantFrom(200, 1000, 5000),
  }),
  fc.record({
    kind: fc.constant("cancel" as const),
    targetIndex: fc.integer({ min: 0, max: 6 }),
  }),
  fc.record({ kind: fc.constant("bulk" as const), payloadKind: payloadKindArb }),
  fc.record({ kind: fc.constant("pty" as const), payloadKind: payloadKindArb }),
  fc.record({ kind: fc.constant("event" as const), payloadKind: payloadKindArb }),
  fc.record({
    kind: fc.constant("tick" as const),
    // Exercise sub-millisecond fractional monotonic advances (like performance.now()) and coarse ticks.
    deltaMs: fc.constantFrom(0.03, 0.25, 1, 50, 250),
  }),
);

async function runDstScenario(params: {
  clientZstd: boolean;
  serverZstd: boolean;
  ops: readonly DstOp[];
  scheduler: fc.Scheduler;
}) {
  const { clientZstd, serverZstd, ops, scheduler } = params;
  const host = identity("host");
  const viewer = identity("viewer");
  const negotiatedZstd = clientZstd && serverZstd;
  let clock = 100.0;
  const close = vi.fn();

  // Oracle expectations by key
  const expectedBulk = new Map<number, Buffer>();
  const expectedPty = new Map<number, Buffer>();
  const expectedRpc = new Map<number, { payload: Buffer; cancelled: boolean; mayExpire: boolean }>();
  const deliveredBulk = new Map<number, Buffer>();
  const deliveredPty = new Map<number, Buffer>();
  const deliveredRpcReplies = new Map<number, number>();
  const deliveredEvents: number[] = [];

  let wireRecords = 0;
  function port(target: () => Session, label: string) {
    const ordered: (() => void)[] = [];
    let delivering = false;
    const pump = () => {
      if (delivering || ordered.length === 0) return;
      delivering = true;
      void scheduler.schedule(Promise.resolve(), `${label}-deliver-${++wireRecords}`).then(() => {
        const next = ordered.shift();
        delivering = false;
        next?.();
        pump();
      });
    };
    return {
      pause() {},
      resume() {},
      close,
      write(bytes: Buffer, done: () => void) {
        const copy = Buffer.from(bytes);
        ordered.push(() => {
          target().receive(copy);
        });
        pump();
        void scheduler.schedule(Promise.resolve(), `${label}-done-${wireRecords}`).then(done);
      },
    };
  }

  const origEncode = Pwf3Codec.encode;
  const origDecode = Pwf3Codec.decode;
  let inMuxPush = false;
  let outboundDecodes = 0;
  const origPush = Mux.prototype.push;
  const pushSpy = vi.spyOn(Mux.prototype, "push").mockImplementation(function (this: Mux, ...args) {
    inMuxPush = true;
    try {
      return origPush.apply(this, args);
    } finally {
      inMuxPush = false;
    }
  });
  const encodeSpy = vi.spyOn(Pwf3Codec, "encode").mockImplementation((frame, options) => {
    const result = origEncode(frame, options);
    if (result.ok) {
      const wire = result.value;
      const flags = wire[6]!;
      const isCompressed = (flags & Pwf3Flag.COMPRESSED_ZSTD) !== 0;
      const routeLen = (flags & Pwf3Flag.HAS_ROUTE_HOP) !== 0 ? 17 : 0;
      const uncompressedWireLen = PWF3_HEADER_BYTES + routeLen + frame.payload.length;
      if (isCompressed) {
        expect(negotiatedZstd).toBe(true);
        expect([Pwf3Lane.InteractiveRpc, Pwf3Lane.EventStream, Pwf3Lane.BulkBlob]).toContain(frame.lane);
        expect(frame.payload.length).toBeGreaterThanOrEqual(PWF3_ZSTD_MIN_PAYLOAD_BYTES);
        expect(wire.length).toBeLessThan(uncompressedWireLen);
      }
      expect(wire.length).toBeLessThanOrEqual(uncompressedWireLen);
    }
    return result;
  });
  const decodeSpy = vi.spyOn(Pwf3Codec, "decode").mockImplementation((bytes, options) => {
    if (inMuxPush) outboundDecodes++;
    return origDecode(bytes, options);
  });

  const shared = {
    receiveScopes: 8191n,
    scopes: 8191n,
    profiles: new Map([[1, 2], [2, 2], [10, 1], [11, 1]]),
    now: () => clock,
  };

  const serverHandle: Options["handle"] = async (frame, signal, session) => {
    if (frame.lane === Pwf3Lane.BulkBlob) {
      deliveredBulk.set(frame.streamId, Buffer.from(frame.payload));
    } else if (frame.lane === Pwf3Lane.RealtimeIo) {
      deliveredPty.set(frame.streamId, Buffer.from(frame.payload));
    } else if (frame.lane === Pwf3Lane.InteractiveRpc && frame.frameType === 1) {
      if (signal.aborted) return;
      const replyPayload = fields(frame.payload.subarray(0, Math.min(frame.payload.length, 1024)));
      session.send({ lane: Pwf3Lane.InteractiveRpc, frameType: 2, streamId: frame.streamId, flags: 0, payload: replyPayload });
    }
  };

  const clientHandle: Options["handle"] = async (frame) => {
    if (frame.lane === Pwf3Lane.InteractiveRpc && (frame.frameType === 2 || frame.frameType === 3)) {
      deliveredRpcReplies.set(frame.streamId, frame.frameType);
    } else if (frame.lane === Pwf3Lane.EventStream && frame.frameType === 1) {
      deliveredEvents.push(frame.payload.length);
    }
  };

  const baseFeatures = 0x1a8n;
  const server: Session = new Session(port(() => client, "s2c"), {
    ...shared,
    features: baseFeatures | (serverZstd ? Pwf3CoreFeature.CORE_ZSTD : 0n),
    identity: host,
    pins: () => [viewer],
    handle: serverHandle,
  });
  const client: Session = new Session(port(() => server, "c2s"), {
    ...shared,
    features: baseFeatures | (clientZstd ? Pwf3CoreFeature.CORE_ZSTD : 0n),
    identity: viewer,
    pins: () => [host],
    handle: clientHandle,
  }, host);

  const controllers: { streamId: number; controller: AbortController }[] = [];
  let bulkStreamId = 1;
  let ptyStreamId = 1;
  let eventSeq = 1;

  try {
    await drainScheduler(scheduler);
    expect(client.features & Pwf3CoreFeature.CORE_ZSTD).toBe(negotiatedZstd ? Pwf3CoreFeature.CORE_ZSTD : 0n);
    expect(server.features & Pwf3CoreFeature.CORE_ZSTD).toBe(negotiatedZstd ? Pwf3CoreFeature.CORE_ZSTD : 0n);

    for (const [idx, op] of ops.entries()) {
      if (op.kind === "tick") {
        clock += op.deltaMs;
        continue;
      }
      if (op.kind === "rpc") {
        const streamId = client.allocateRpcId();
        const controller = new AbortController();
        const raw = makePayload(op.payloadKind, idx);
        expectedRpc.set(streamId, { payload: raw, cancelled: false, mayExpire: op.budgetMs <= 250 });
        controllers.push({ streamId, controller });
        client.request(streamId, "navigation.read", op.budgetMs, new Map<number, DetCbor>([[1, raw]]), controller.signal);
      } else if (op.kind === "cancel" && controllers.length > 0) {
        const picked = controllers[op.targetIndex % controllers.length]!;
        if (!picked.controller.signal.aborted) {
          picked.controller.abort();
          const entry = expectedRpc.get(picked.streamId);
          if (entry) entry.cancelled = true;
        }
      } else if (op.kind === "bulk") {
        const streamId = bulkStreamId;
        bulkStreamId += 2;
        const payload = makePayload(op.payloadKind, idx);
        expectedBulk.set(streamId, payload);
        client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId, flags: 0, payload });
      } else if (op.kind === "pty") {
        const streamId = ptyStreamId;
        ptyStreamId += 2;
        const payload = makePayload(op.payloadKind, idx);
        expectedPty.set(streamId, payload);
        client.send({ lane: Pwf3Lane.RealtimeIo, frameType: 1, streamId, flags: 0, payload });
      } else if (op.kind === "event") {
        const raw = makePayload(op.payloadKind, idx);
        const payload = encodeCbor(new Map<number, DetCbor>([
          [1, 1],
          [2, eventSeq - 1],
          [3, eventSeq],
          [4, [raw]],
        ]));
        eventSeq++;
        server.send({ lane: Pwf3Lane.EventStream, frameType: 1, streamId: 0, flags: 0, payload });
      }
      // Step a few interleaved deliveries between operations so queue/flush/credit states interleave.
      for (let step = 0; step < 3 && scheduler.count() > 0; step++) {
        await scheduler.waitOne();
      }
    }

    await drainScheduler(scheduler);

    expect(close).not.toHaveBeenCalled();
    expect(outboundDecodes).toBe(0);

    // Every BulkBlob and RealtimeIo frame arrived intact byte-for-byte.
    expect(deliveredBulk.size).toBe(expectedBulk.size);
    for (const [id, expected] of expectedBulk) {
      expect(deliveredBulk.get(id)?.equals(expected)).toBe(true);
    }
    expect(deliveredPty.size).toBe(expectedPty.size);
    for (const [id, expected] of expectedPty) {
      expect(deliveredPty.get(id)?.equals(expected)).toBe(true);
    }

    // Every non-cancelled, non-expired RPC received an RPC_OK reply.
    for (const [id, info] of expectedRpc) {
      if (!info.cancelled && !info.mayExpire) {
        expect(deliveredRpcReplies.get(id)).toBe(2);
      }
    }
    expect(deliveredEvents.length).toBe(eventSeq - 1);
  } finally {
    pushSpy.mockRestore();
    encodeSpy.mockRestore();
    decodeSpy.mockRestore();
    client.close();
    server.close();
  }
}

it("preserves wire safety, fidelity, and zero outbound decode under randomized DST schedules", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.array(dstOpArb, { minLength: 4, maxLength: 18, size: "max" }),
      fc.scheduler(),
      (clientZstd, serverZstd, ops, scheduler) => runDstScenario({ clientZstd, serverZstd, ops, scheduler }),
    ),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) },
  );
});

it("avoids double encoding and double ZSTD compression on immediate RPC_REQ with fractional monotonic clocks", async () => {
  // Reproduces real production behavior where now() is performance.now() advancing ~0.03ms during Mux.push().
  const host = identity("host");
  const viewer = identity("viewer");
  let clock = 1000.0;
  const queue: (() => void)[] = [];
  function port(target: () => Session) {
    return {
      pause() {},
      resume() {},
      close() {},
      write(bytes: Buffer, done: () => void) {
        queue.push(() => {
          target().receive(bytes);
          done();
        });
      },
    };
  }
  const shared = {
    features: 0x1a9n,
    receiveScopes: 8191n,
    scopes: 8191n,
    profiles: new Map([[1, 2], [2, 2]]),
    now: () => {
      clock += 0.03;
      return clock;
    },
    handle: async () => {},
  };
  const server: Session = new Session(port(() => client), { ...shared, identity: host, pins: () => [viewer] });
  const client: Session = new Session(port(() => server), { ...shared, identity: viewer, pins: () => [host] }, host);

  async function drain() {
    for (let i = 0; i < 40; i++) {
      while (queue.length) queue.shift()!();
      await Promise.resolve();
    }
  }

  try {
    await drain();
    const counts: number[] = [];
    const origEncode = Pwf3Codec.encode;
    const origDecode = Pwf3Codec.decode;
    let muxPushDecodes = 0;
    let inPush = false;
    const origPush = Mux.prototype.push;
    const pushSpy = vi.spyOn(Mux.prototype, "push").mockImplementation(function (this: Mux, ...args) {
      inPush = true;
      try {
        return origPush.apply(this, args);
      } finally {
        inPush = false;
      }
    });
    const decodeSpy = vi.spyOn(Pwf3Codec, "decode").mockImplementation((bytes, options) => {
      if (inPush) muxPushDecodes++;
      return origDecode(bytes, options);
    });
    const encodeSpy = vi.spyOn(Pwf3Codec, "encode").mockImplementation((frame, options) => origEncode(frame, options));

    try {
      const payload = Buffer.from("structured-navigation-row ".repeat(100));
      for (const n of [16, 32, 64]) {
        encodeSpy.mockClear();
        for (let i = 0; i < n; i++) {
          client.request(client.allocateRpcId(), "navigation.read", 5000, new Map<number, DetCbor>([[1, payload]]), client.signal);
          await drain();
        }
        const rpcReqEncodes = encodeSpy.mock.calls.filter(([frame]) => frame.lane === Pwf3Lane.InteractiveRpc && frame.frameType === 1).length;
        counts.push(rpcReqEncodes);
      }
      expect(muxPushDecodes).toBe(0);
      // Exactly 1 encode per immediate RPC_REQ (scales linearly 1x, never 2x under fractional clocks).
      expect(counts).toEqual([16, 32, 64]);
    } finally {
      pushSpy.mockRestore();
      decodeSpy.mockRestore();
      encodeSpy.mockRestore();
    }
  } finally {
    client.close();
    server.close();
  }
});

it("rejects trailing garbage bytes appended after a valid ZSTD frame", () => {
  const payload = Buffer.from("hello world ".repeat(100));
  const compressed = zstdCompressSync(payload, { params: { [constants.ZSTD_c_windowLog]: 16 } });
  for (const suffix of [Buffer.from([0x00]), Buffer.from("deadbeef", "hex"), Buffer.alloc(64, 0xaa)]) {
    const body = Buffer.concat([compressed, suffix]);
    const wire = Buffer.alloc(PWF3_HEADER_BYTES + 4 + body.length);
    wire.writeUInt32BE(0x50574633, 0);
    wire.set([3, Pwf3Lane.BulkBlob, Pwf3Flag.COMPRESSED_ZSTD, 2], 4);
    wire.writeUInt32BE(1, 8);
    wire.writeUInt32BE(4 + body.length, 12);
    wire.writeUInt32BE(payload.length, 16);
    wire.set(body, 20);
    expect(Pwf3Codec.decode(wire, { zstd: true }).ok).toBe(false);
  }
});

it("keeps Mux queue.bytes within connectionLimit when a compressed RPC_REQ grows on requeueFront", () => {
  const mux = new Mux({ zstd: true, compress: true });
  // Craft a payload near the 256-byte threshold that compresses by a few bytes.
  const filler = randomBytes(220);
  const frame: Pwf3Frame = {
    lane: Pwf3Lane.InteractiveRpc,
    frameType: 1,
    streamId: 1,
    flags: 0,
    payload: encodeCbor(new Map<number, DetCbor>([
      [1, "navigation.read"],
      [2, 5000],
      [3, [filler, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]],
    ])),
  };
  mux.push(frame, 0);
  const taken = mux.take()!;
  // Simulate a budget-decremented re-encode that flips to uncompressed (larger than compressed bytes).
  const uncompressed = Pwf3Codec.encode(taken.frame, { zstd: false });
  if (!uncompressed.ok) throw new Error("expected uncompressed encode");
  const grewRetained = Math.max(uncompressed.value.length, taken.frame.payload.length);
  // Pre-fix retained was Math.max(compressedBytes, payload.length), which was smaller than uncompressed wire length.
  expect(taken.retained).toBeGreaterThanOrEqual(grewRetained);
  mux.requeueFront({ ...taken, bytes: uncompressed.value, retained: grewRetained });
  expect(mux.take()?.bytes.length).toBe(uncompressed.value.length);
});

function pseudoRandom(seed: string, length: number): Buffer {
  const chunks: Buffer[] = [];
  for (let i = 0; chunks.length * 32 < length; i++) {
    chunks.push(createHash("sha256").update(`${seed}-${i}`).digest());
  }
  return Buffer.concat(chunks).subarray(0, length);
}

it.each([true, false])("requeues a compressed RPC_REQ when wire size grows past remaining data credit (relay %s)", async relay => {
  const host = identity("host");
  const viewer = identity("viewer");
  const close = vi.fn();
  let clock = 1000;

  // Deterministic payload containing the CBOR encoding of budget 5000 (02 19 13 88 03).
  // Decrementing budget to 4321 breaks the ZSTD backreference match and grows compressed wire size by +2 bytes.
  const token = Buffer.from([0x02, 0x19, 0x13, 0x88, 0x03]);
  const raw = Buffer.concat([
    pseudoRandom("requeue-rpc", 240),
    Buffer.concat(Array.from({ length: 5 }, () => token)),
    Buffer.from("x".repeat(15)),
  ]);
  const initialEncoded = Pwf3Codec.encode(
    {
      lane: Pwf3Lane.InteractiveRpc,
      frameType: 1,
      streamId: 1,
      flags: 0,
      payload: encodeCbor(new Map<number, DetCbor>([[1, "navigation.read"], [2, 5000], [3, raw]])),
    },
    { zstd: true, compress: true },
  );
  const grownEncoded = Pwf3Codec.encode(
    {
      lane: Pwf3Lane.InteractiveRpc,
      frameType: 1,
      streamId: 1,
      flags: 0,
      payload: encodeCbor(new Map<number, DetCbor>([[1, "navigation.read"], [2, 4321], [3, raw]])),
    },
    { zstd: true, compress: true },
  );
  if (!initialEncoded.ok || !grownEncoded.ok) throw new Error("expected valid RPC_REQ encodings");
  const initialWireLen = initialEncoded.value.length;
  expect(grownEncoded.value.length).toBeGreaterThan(initialWireLen);

  let holdClientDeliveries = false;
  let holdClientWriteDone = false;
  const heldDeliveries: (() => void)[] = [];
  const heldDones: (() => void)[] = [];
  const queue: (() => void)[] = [];

  function port(target: () => Session, isClient: boolean) {
    return {
      pause() {},
      resume() {},
      close,
      write(bytes: Buffer, done: () => void) {
        const copy = Buffer.from(bytes);
        const deliver = () => target().receive(copy);
        if (isClient && holdClientDeliveries) heldDeliveries.push(deliver);
        else queue.push(deliver);
        if (isClient && holdClientWriteDone) heldDones.push(done);
        else void Promise.resolve().then(done);
      },
    };
  }

  const serverReceivedRpc: number[] = [];
  const clientReceivedReplies: number[] = [];
  const shared = {
    features: relay ? 0x1a9n : 0x1a9n & ~Pwf3CoreFeature.CORE_STREAM_RELAY,
    receiveScopes: 8191n,
    scopes: 8191n,
    profiles: new Map([[1, 2], [2, 2]]),
    now: () => clock,
  };
  const server: Session = new Session(port(() => client, false), {
    ...shared,
    identity: host,
    pins: () => [viewer],
    handle: async (frame, _signal, session) => {
      if (frame.lane === Pwf3Lane.InteractiveRpc && frame.frameType === 1) {
        serverReceivedRpc.push(frame.streamId);
        session.send({ lane: Pwf3Lane.InteractiveRpc, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(true) });
      }
    },
  });
  const client: Session = new Session(port(() => server, true), {
    ...shared,
    identity: viewer,
    pins: () => [host],
    handle: async (frame) => {
      if (frame.lane === Pwf3Lane.InteractiveRpc && frame.frameType === 2) {
        clientReceivedReplies.push(frame.streamId);
      }
    },
  }, host);

  async function drain() {
    for (let i = 0; i < 60; i++) {
      while (queue.length) queue.shift()!();
      await Promise.resolve();
    }
  }

  const requeueSpy = vi.spyOn(Mux.prototype, "requeueFront");
  try {
    await drain();

    // Hold outbound deliveries so server WINDOW_UPDATEs do not return credit yet.
    holdClientDeliveries = true;

    // Leave exactly initialWireLen data bytes in addition to any reserved close frames
    // using incompressible BulkBlob frames across 8 streams (512 KiB per stream).
    const fullChunkPayload = pseudoRandom("bulk-full", 262144 - PWF3_HEADER_BYTES);
    for (let s = 0; s < 7; s++) {
      const streamId = s * 2 + 1;
      client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId, flags: 0, payload: fullChunkPayload });
      await drain();
      client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId, flags: 0, payload: fullChunkPayload });
      await drain();
    }
    client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 15, flags: 0, payload: fullChunkPayload });
    await drain();

    // Hold the final filler frame's write completion so the RPC_REQ queues behind it in Mux.
    holdClientWriteDone = true;
    const reserve = relay ? 64 * (PWF3_HEADER_BYTES + 2) : 0;
    const tailPayload = pseudoRandom("bulk-tail", 262144 - PWF3_HEADER_BYTES - reserve - initialWireLen);
    client.send({ lane: Pwf3Lane.BulkBlob, frameType: 2, streamId: 15, flags: 0, payload: tailPayload });

    expect(client["mux"].credit.available).toBe(initialWireLen + reserve);
    // Queue RPC_REQ while remaining ordinary credit is exactly initialWireLen.
    client.request(1, "navigation.read", 5000, raw, client.signal);

    // Advance clock by 679 ms so budget decrements to 4321 and re-encoded wire size grows past remaining credit.
    clock += 679;
    holdClientWriteDone = false;
    while (heldDones.length) heldDones.shift()!();
    await drain();

    // Session must NOT close with ERR_FLOW_CONTROL_EXCEEDED; it must requeue the grown frame.
    expect(close).not.toHaveBeenCalled();
    expect(requeueSpy).toHaveBeenCalledTimes(1);
    expect(serverReceivedRpc).toEqual([]);

    // Release held deliveries in FIFO stream order so server processes filler blobs and sends WINDOW_UPDATEs.
    holdClientDeliveries = false;
    queue.push(...heldDeliveries.splice(0));
    await drain();

    expect(close).not.toHaveBeenCalled();
    expect(serverReceivedRpc).toEqual([1]);
    expect(clientReceivedReplies).toEqual([1]);
  } finally {
    requeueSpy.mockRestore();
    client.close();
    server.close();
  }
});
