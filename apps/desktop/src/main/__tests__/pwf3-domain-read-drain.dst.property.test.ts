import * as fc from "fast-check";
import { expect, it, vi } from "vitest";
import { DOMAIN_READ_CHUNK_BYTES } from "@pwragent/federation/pwf3/cbor";
import * as nativeRpc from "@pwragent/federation/pwf3-transport/native-rpc";
import { PWF3_HEADER_BYTES, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { activeQuery, connectScheduled, createOwnerServer, route, type ScheduledLink, usageQuery } from "./helpers/pwf3-domain-link";

const analysisQuery = {
  tag: "usage.analysis",
  selector: { backend: "codex", threadId: "t", options: { model: "m", entryLimit: 10, characterLimit: 300_000 } },
} satisfies DomainRead;

function analysisValue(length: number) {
  return {
    inputTokens: 1n, outputTokens: 2n, costMicros: 3n,
    report: {
      analysis: "x".repeat(length), model: "m", entries: 1, characters: length, hasEarlierHistory: false, truncated: false,
    },
  };
}

function expectDrained(link: ScheduledLink) {
  expect(link.rpc["pending"].size).toBe(0);
  for (const session of [link.sending, link.receiving]) {
    expect(session.closeCode).toBeUndefined();
    expect(session["running"].size + session["pendingRpc"].size + session["deliveries"].size).toBe(0);
    expect(session["mux"].idle).toBe(true);
    expect(session["mux"].credit.available).toBe(4 * 1024 * 1024);
    expect(session["inbound"].available).toBe(4 * 1024 * 1024);
    expect(session["pending"]).toBe(0);
  }
}

function ordered() {
  return fc.schedulerFor(Array.from({ length: 1000 }, (_, i) => i + 1));
}

it("keeps a cheap sibling alive when large replies fill the queue", async () => {
  const scheduler = ordered();
  const clock = createSimulatedClock();
  const value = analysisValue(262144);
  const single = analysisValue(262000);
  const small = analysisValue(32000);
  const { server } = createOwnerServer({
    usageAnalysis: async selector => selector.threadId === "single" ? single
      : selector.threadId === "small" ? small
      : selector.threadId === "overflow" ? analysisValue(262145) : value,
    turnActive: async () => ({ turnId: "sibling" }),
  });
  const link = await connectScheduled(scheduler, clock, "viewer", server, { zstd: false });
  try {
    link.pauseDelivery(true);
    const signal = new AbortController().signal;
    // One write in flight and 18 first chunks exceed the 4 MiB lane queue.
    const cancel = new AbortController();
    const queued = Array.from({ length: 13 }, () => link.rpc.read(analysisQuery, 30_000, cancel.signal));
    const reads = Array.from({ length: 6 }, () => link.rpc.read(analysisQuery, 30_000, signal));
    const nearLimit = link.rpc.read({
      ...analysisQuery, selector: { ...analysisQuery.selector, threadId: "single" },
    }, 30_000, signal);
    const overflow = link.rpc.read({
      ...analysisQuery, selector: { ...analysisQuery.selector, threadId: "overflow" },
    }, 30_000, signal);
    const sibling = link.rpc.read(activeQuery, 30_000, signal);
    await drainSchedulerUntil(scheduler, () => !scheduler.count());
    expect(link.receiving.closeCode).toBeUndefined();
    // Each small result is just under 32 KiB. Fill the remaining space past
    // the large-read cutoff, then prove the last 256 KiB stays free for errors.
    const lane = link.receiving["mux"]["lanes"][2]!;
    const before = lane.bytes;
    const readSmall = () => link.rpc.read({
      ...analysisQuery, selector: { ...analysisQuery.selector, threadId: "small" },
    }, 30_000, signal);
    const firstSmall = readSmall();
    await drainSchedulerUntil(scheduler, () => !scheduler.count());
    const cost = lane.bytes - before;
    expect(cost).toBeGreaterThan(32000);
    const smallReads = [firstSmall, ...Array.from({ length: 16 }, readSmall)];
    await drainSchedulerUntil(scheduler, () => !scheduler.count());
    expect(lane.bytes).toBeGreaterThan(3584 * 1024);
    const accepted = Math.floor((3840 * 1024 - before) / cost);
    expect(accepted).toBeLessThan(smallReads.length);
    // Cancel the first group while the carrier is still stalled. The remaining
    // reads must keep both their queued results and their overload errors.
    cancel.abort();
    await drainSchedulerUntil(scheduler, () => !scheduler.count());
    link.pauseDelivery(false);
    await drainSchedulerUntil(scheduler, () => !scheduler.count() && !link.rpc["pending"].size);
    expect(await sibling).toEqual({ ok: true, value: { turnId: "sibling" } });
    for (const [i, reply] of (await Promise.all(smallReads)).entries()) {
      if (i < accepted) expect(reply).toEqual({ ok: true, value: small });
      else expect(reply).toMatchObject({ ok: false, error: { code: E.ERR_OVERLOADED_BUSY } });
    }
    for (const reply of await Promise.all(queued)) {
      expect(reply).toMatchObject({ ok: false, error: { code: E.ERR_CANCELLED } });
    }
    // A nested text field exceeds its own schema limit, before CBOR framing.
    expect(await overflow).toMatchObject({ ok: false, error: { code: E.ERR_INVALID_REQUEST } });
    expect(await nearLimit).toEqual({
      ok: false, error: { code: E.ERR_OVERLOADED_BUSY, retryable: true, retry_after_ms: 100 },
    });
    const replies = await Promise.all(reads);
    expect(replies.some(r => r.ok)).toBe(true);
    expect(replies.some(r => !r.ok)).toBe(true);
    for (const reply of replies) {
      if (reply.ok) expect(reply.value).toEqual(value);
      else expect(reply.error.code).toBe(E.ERR_OVERLOADED_BUSY);
    }
    expectDrained(link);
  } finally {
    link.close();
    clock.restore();
  }
});

it("skips reply projection when two cancelled owner reads finish in reverse order", async () => {
  const scheduler = ordered();
  const clock = createSimulatedClock();
  const pending = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let started = 0;
  const { server } = createOwnerServer({
    usageAnalysis: async () => {
      await pending[started++]!.promise;
      return analysisValue(262144);
    },
  });
  const link = await connectScheduled(scheduler, clock, "viewer", server);
  const encode = vi.spyOn(nativeRpc, "encodeNativeResponse");
  try {
    const cancel = new AbortController();
    const reads = pending.map(() => link.rpc.read(analysisQuery, 30_000, cancel.signal));
    await drainSchedulerUntil(scheduler, () => started === pending.length);
    cancel.abort();
    await drainSchedulerUntil(scheduler, () => !scheduler.count());
    for (const read of pending.reverse()) {
      read.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    await drainSchedulerUntil(scheduler, () => !scheduler.count());
    for (const reply of await Promise.all(reads)) expect(reply).toMatchObject({ ok: false, error: { code: E.ERR_CANCELLED } });
    expect(encode.mock.calls.length).toBe(0);
    expectDrained(link);
  } finally {
    encode.mockRestore();
    link.close();
    clock.restore();
  }
});

type Stall = "direct" | "gateway" | "owner" | "replace";

async function replay(scheduler: fc.Scheduler, stall: Stall, rows: number, jump: number) {
  const clock = createSimulatedClock();
  const held = Promise.withResolvers<void>();
  const routed = stall !== "direct";
  const hop = routed ? route : undefined;
  const small = { items: [] };
  const freshValue = { items: [], report: { rows: [], readAt: 3, truncated: false, rateLimits: [] } };
  const requests: string[] = [];
  const large = {
    items: [],
    report: {
      rows: [], readAt: 1, truncated: false,
      rateLimits: Array.from({ length: rows }, (_, i) => ({ name: String(i).padStart(4096, "x") })),
    },
  };
  const { server } = createOwnerServer({
    usageActivity: selector => {
      const id = selector.thread.threadId;
      requests.push(id);
      const value = id === "owner-1" ? large : id === "owner-2" ? small : freshValue;
      return scheduler.schedule(Promise.resolve(value), "owner activity");
    },
    turnActive: () => scheduler.schedule(Promise.resolve({ turnId: "active" }), "owner turn"),
  });
  // Consume neither of the first two chunks until after the interruption.
  // The ordered Session delivery chain holds the second behind the first.
  const blocked = {
    zstd: false,
    consume: async (frame: { frameType: number }) => {
      if (frame.frameType === 5) await held.promise;
    },
  };
  const last = await connectScheduled(scheduler, clock, routed ? "gateway" : "viewer", server,
    stall === "gateway" ? { zstd: false } : blocked);
  let upstream = last;
  const first = routed
    ? await connectScheduled(scheduler, clock, "viewer", { ...server, local: "gateway", next: () => upstream.rpc },
        stall === "gateway" ? blocked : { zstd: false })
    : last;
  const stalled = stall === "gateway" ? first : last;
  const producer = stalled.receiving;
  const send = producer.sendStream.bind(producer);
  let sent = 0;
  producer.observeFrames({
    selected() {},
    received() {},
    sent(lane, type) {
      if (lane === 2 && type === 5) sent++;
    },
  });
  let settled = 0;
  const writes = vi.spyOn(producer, "sendStream").mockImplementation(frame =>
    send(frame).finally(() => { settled++; }));
  const abort = new AbortController();
  const signal = new AbortController().signal;
  try {
    const read = first.rpc.read(usageQuery(1), 30_000, abort.signal, hop);
    await drainSchedulerUntil(scheduler, () => !scheduler.count());
    // Two full chunks, each with a 9-byte CBOR envelope and one wire header.
    const debit = 2 * (DOMAIN_READ_CHUNK_BYTES + 9 + PWF3_HEADER_BYTES);
    expect(producer["mux"].credit["streams"].get("2/1")).toBe(debit);
    expect(stalled.sending["pending"]).toBe(debit);
    expect(stalled.frames.filter(f => f.frameType === 5)).toHaveLength(1);
    expect([writes.mock.calls.length, settled]).toEqual([3, 2]);
    clock.advance(1);
    clock.jump(jump);
    if (stall === "replace") {
      upstream = await connectScheduled(scheduler, clock, "gateway", server, { zstd: false });
      last.close();
    } else {
      void scheduler.schedule(Promise.resolve(), "cancel").then(() => abort.abort());
    }
    const sibling = first.rpc.read(usageQuery(2), 30_000, signal, hop);
    const active = first.rpc.read(activeQuery, 30_000, signal, hop);
    await drainSchedulerUntil(scheduler, () => !scheduler.count());
    expect(settled).toBe(3);
    expect(first.rpc["pending"].size).toBe(0);
    expect(await read).toMatchObject({
      ok: false, error: { code: stall === "replace" ? E.ERR_PEER_DISCONNECTED : E.ERR_CANCELLED },
    });
    expect(await sibling).toEqual({ ok: true, value: small });
    expect(await active).toEqual({ ok: true, value: { turnId: "active" } });

    // Deliver the stale completion and repeat the caller's abort. Neither
    // should start another write or disturb a new call on the same link.
    held.resolve();
    abort.abort();
    const fresh = first.rpc.read(usageQuery(3), 30_000, signal, hop);
    await drainSchedulerUntil(scheduler, () => !scheduler.count() && !first.rpc["pending"].size);
    expect(await fresh).toEqual({ ok: true, value: freshValue });
    expect(requests).toEqual(["owner-1", "owner-2", "owner-3"]);
    expect([writes.mock.calls.length, settled, sent]).toEqual([3, 3, 2]);
    expectDrained(first);
    if (routed) expectDrained(upstream);
  } finally {
    held.resolve();
    writes.mockRestore();
    first.close();
    if (routed) upstream.close();
    clock.restore();
  }
}

it.each(["direct", "gateway", "owner", "replace"] as const)(
  "releases the third chunk's credit wait and preserves sibling and fresh reads (%s)",
  stall => replay(ordered(), stall, 128, -60_000),
);

it("isolates an interrupted reader across scheduled owner completions, cancellation and clock jumps", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.constantFrom<Stall>("direct", "gateway", "owner", "replace"),
    fc.integer({ min: 128, max: 180 }),
    fc.integer({ min: -60_000, max: 60_000 }),
    replay,
  ), { numRuns: dstRunCount(3) });
});
