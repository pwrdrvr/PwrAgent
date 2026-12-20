import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { Mux } from "../mux";
import { fields } from "../session";

function request(streamId: number) {
  return { lane: 2 as const, streamId, flags: 0, frameType: 1, payload: fields("collection.read", 500, null) };
}

type Step = [op: "send" | "cancel" | "block" | "update" | "take", id: number];

function replay(steps: Step[]) {
  const mux = new Mux();
  const blocked = new Set<number>();
  const queued = new Set<number>();
  for (const [op, id] of steps) {
    if (op === "send" && !queued.has(id)) {
      queued.add(id);
      mux.push(request(id), 0);
    } else if (op === "cancel") {
      expect(mux.cancelQueued(id)).toBe(queued.delete(id));
    } else if (op === "block" && !blocked.has(id)) {
      blocked.add(id);
      mux.credit.change(2, id, 524288);
    } else if (op === "update" && blocked.delete(id)) {
      mux.credit.change(2, id, -524288);
    } else if (op === "take") {
      const eligible = [...queued].filter(stream => !blocked.has(stream));
      const next = mux.take()?.frame.streamId;
      if (eligible.length) expect(eligible).toContain(next);
      else expect(next).toBeUndefined();
      if (next !== undefined) queued.delete(next);
    }
  }
}

it("dispatches an independent RPC past an exhausted stream", () => {
  replay([["send", 1], ["block", 1], ["send", 3], ["take", 0], ["update", 1], ["take", 0]]);
});

it("agrees with eligible streams under credit changes and cancellation", () => {
  const step = fc.tuple(fc.constantFrom("send", "cancel", "block", "update", "take"), fc.constantFrom(1, 3, 5));
  fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 50, size: "max" }), replay), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

// Count map lookups/scans during cancellation, independent of JS engine timing.
function cancellationWork(n: number) {
  const mux = new Mux();
  for (let i = 1; i <= n; i++) mux.push(request(i), 0);
  let ops = 0;
  const get = Map.prototype.get;
  const values = Map.prototype.values;
  const getSpy = vi.spyOn(Map.prototype, "get").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
    ops++;
    return get.call(this, key);
  });
  const valuesSpy = vi.spyOn(Map.prototype, "values").mockImplementation(function (this: Map<unknown, unknown>) {
    ops += this.size;
    return values.call(this);
  });
  try {
    for (let i = n; i >= 1; i--) expect(mux.cancelQueued(i)).toBe(true);
    expect(mux.take()).toBeUndefined();
    expect(ops).toBeGreaterThanOrEqual(n);
    return ops;
  } finally {
    getSpy.mockRestore();
    valuesSpy.mockRestore();
  }
}

it("bounds reverse cancellation work by the number of requests", () => {
  const work = [64, 128, 256].map(cancellationWork);
  expect(work.every((reads, i) => reads <= 4 * (64 << i))).toBe(true);
});

it("preserves PTY order while a second stream bypasses a full window", () => {
  const mux = new Mux();
  for (let i = 0; i < 10; i++) {
    const payload = Buffer.alloc(65536 - 16, i);
    mux.push({ lane: 4, streamId: 1, frameType: 1, flags: 0, payload }, i);
  }
  mux.push({ lane: 4, streamId: 3, frameType: 1, flags: 0, payload: Buffer.of(10) }, 10);
  const sent = [];
  for (let i = 0; i < 9; i++) {
    const item = mux.take()!;
    sent.push(item.queued);
    mux.credit.change(4, item.frame.streamId, item.bytes.length);
  }
  expect(sent.filter(i => i !== 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(mux.take()).toBeUndefined();
  mux.credit.change(4, 1, -131072);
  expect([mux.take()?.queued, mux.take()?.queued]).toEqual([8, 9]);
});

function partialWindow(remaining: number) {
  const mux = new Mux();
  for (let i = 1; i <= 8; i++) mux.credit.change(5, i, 524288 - (i === 8 ? remaining : 0));
  mux.push({ ...request(1), payload: fields("collection.read", 500, Buffer.alloc(65536)) }, 0);
  mux.push(request(3), 0);
  expect(mux.take()?.frame.streamId).toBe(3);
  expect(mux.take()).toBeUndefined();
  mux.credit.change(5, 1, -524288);
  expect(mux.take()?.frame.streamId).toBe(1);
}

it("uses the last KiB of connection credit for a smaller ready RPC", () => partialWindow(1024));
it("matches eligible streams across partial connection windows", () => {
  fc.assert(fc.property(fc.integer({ min: 64, max: 65536 }), partialWindow), { numRuns: 10 });
});

function partialUpdateWork(streams: number, updates: number) {
  const mux = new Mux();
  for (let i = 1; i <= 8; i++) mux.credit.change(5, i, 524288);
  for (let i = 1; i <= streams; i++) {
    mux.push({ ...request(i), payload: fields("collection.read", 500, Buffer.alloc(8192)) }, 0);
  }
  const visits = vi.spyOn(mux.credit, "allows");
  expect(mux.take()).toBeUndefined();
  for (let i = 0; i < updates; i++) {
    mux.credit.change(5, 1, -24);
    expect(mux.take()).toBeUndefined();
  }
  const work = visits.mock.calls.length;
  mux.credit.change(5, 1, -16384);
  expect(mux.take()?.frame.streamId).toBe(1);
  return work;
}

it("bounds credit checks across a burst of small window updates", () => {
  expect(partialUpdateWork(16, 16)).toBeLessThanOrEqual(64);
});

it("keeps the oldest fitting request first after cancellations and new arrivals", () => {
  const mux = new Mux();
  for (let i = 1; i <= 8; i++) mux.credit.change(5, i, 524288 - (i === 8 ? 256 : 0));
  mux.push({ ...request(1), payload: fields("collection.read", 500, Buffer.alloc(512)) }, 0);
  for (let i = 2; i <= 8; i++) mux.push(request(i), 0);
  for (const id of [2, 4, 5, 7]) mux.cancelQueued(id);
  for (let i = 9; i <= 16; i++) mux.push(request(i), 0);
  expect(mux.take()?.frame.streamId).toBe(3);
  mux.credit.change(5, 1, -1024);
  expect([mux.take()?.frame.streamId, mux.take()?.frame.streamId]).toEqual([1, 6]);
});

it("retires queued directory publications only when the publisher withdraws navigation", () => {
  const mux = new Mux();
  const frame = { lane: 1 as const, frameType: 8, streamId: 0, flags: 0, payload: fields(4n, 0n, 1n, [], []) };
  mux.push(frame, 0, 1n);
  mux.discardRevoked(1n, false);
  expect(mux.take()?.frame.frameType).toBe(8);
  mux.push(frame, 0, 1n);
  mux.discardRevoked(1n, true);
  expect(mux.take()).toBeUndefined();
});

it("keeps shared interruption credit when relay and ordinary traffic saturate the connection", () => {
  const mux = new Mux();
  const base = 0x40000000;
  // Mix in ordinary traffic so the aggregate realtime limit alone cannot save us.
  for (let i = 1; i <= 5; i++) mux.credit.change(5, i, 524288);
  for (let i = 0; i < 24; i++) {
    mux.push({ lane: 4, frameType: 4, streamId: base + i % 10, payload: Buffer.alloc(65536 - 16), flags: 0 }, i);
    const next = mux.take();
    if (next) mux.credit.change(4, next.frame.streamId, next.bytes.length);
  }
  // Spend the last ordinary bytes on a different lane if the mux permits it.
  mux.push({ lane: 5, frameType: 1, streamId: 6, payload: Buffer.alloc(65536 - 16), flags: 0 }, 25);
  const bulk = mux.take();
  if (bulk) mux.credit.change(5, 6, bulk.bytes.length);
  for (let i = 0; i < 10; i++) {
    mux.discardRealtime(base + i);
    mux.push({ lane: 4, frameType: 5, streamId: base + i, payload: Buffer.alloc(2), flags: 0 }, 26);
    const close = mux.take();
    expect(close?.frame.frameType).toBe(5);
    mux.credit.change(4, base + i, close!.bytes.length);
  }
  expect(mux.credit.available).toBeGreaterThanOrEqual(0);
});
