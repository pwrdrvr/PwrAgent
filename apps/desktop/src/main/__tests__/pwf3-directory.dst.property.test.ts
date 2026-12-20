import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { peerRow } from "@pwragent/federation/pwf3-navigation/directory";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { LiveCollections } from "../app-server/pwf3-live-collections";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { Pwf3NavigationBridge } from "../federation/pwf3-navigation-bridge";
import { drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

const row = (version: number) => ({
  peerId: "owner", displayName: String(version), domainProfiles: new Map<number, number>(), coreFeatures: 8n, statusFlags: 1,
});

// Snapshot capture is synchronous. Its reply races later publications,
// duplicate controls, discarded connections and delayed old-epoch controls.
async function replay(scheduler: fc.Scheduler, picks: number[], cancel: boolean) {
  const controller = new AbortController();
  const { signal } = controller;
  const applied: number[] = [];
  const session = { peer: "gateway", signal, directorySignal: signal, close: () => controller.abort() } as unknown as Session;
  const bridge = new Pwf3NavigationBridge(session, new NavigationQueryPool(), new LiveCollections(), () => 1, undefined, undefined, {
    canServe: () => false, canReceive: () => !signal.aborted,
    install: rows => { applied.push(Number(rows[0].displayName)); },
  });
  const queue = new SimulatedEnvelopeQueue<Uint8Array>();
  let current = 0;
  let reads = 0;
  const metadata = new Uint8Array(32);
  vi.spyOn(bridge, "read").mockImplementation(() => {
    const seq = current;
    reads++;
    return scheduler.schedule(Promise.resolve({
      ok: true as const, value: {
        kind: "Page" as const, items: [peerRow(row(seq))], resume_epoch: 5n, resume_seq: BigInt(seq),
        collection_rev: metadata, range_rev: metadata, baseline_token: metadata,
      },
    }), "snapshot");
  });
  const deliver = (payload: Uint8Array) => bridge.handle({ lane: 1, frameType: 8, streamId: 0, flags: 0, payload }, signal);
  try {
    bridge.startDirectory();
    await drainSchedulerUntil(scheduler, () => reads === 1);
    for (let index = 0; index < picks.length; index++) {
      queue.enqueue(encodeCbor(tuple(5, current, ++current, [peerRow(row(current))], [])));
    }
    const tasks = picks.map(pick => scheduler.schedule(Promise.resolve(pick), "control").then(async index => {
      const message = index % 3 === 0 ? queue.peek(index) : queue.take(index);
      if (message) await deliver(message);
    }));
    if (cancel) controller.abort();
    // A last known publication makes missing intermediate frames observable.
    const final = encodeCbor(tuple(5, current, ++current, [peerRow(row(current))], []));
    tasks.push(scheduler.schedule(Promise.resolve(final), "tail").then(async payload => { await deliver(payload); }));
    let done = false;
    const work = Promise.all(tasks).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await work;
    if (cancel) {
      expect(applied).toEqual([]);
      expect(bridge.directory).toBeUndefined();
    } else {
      expect(bridge.directory?.seq).toBe(BigInt(current));
      expect(bridge.directory?.peers.get("owner")).toEqual(row(current));
      expect(applied).toEqual([...new Set(applied)].sort((a, b) => a - b));
      expect(reads).toBeLessThanOrEqual(2);
    }
  } finally {
    bridge.dispose();
  }
}

it("installs the authorized owner value once despite delayed snapshot replies, gaps and redelivery", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.nat(12), { maxLength: 16, size: "max" }), fc.boolean(), replay),
    { numRuns: dstRunCount(5) });
});

it("bounds a stalled snapshot by frame count and retires buffered edits on cancellation", async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const close = vi.fn(() => controller.abort());
  const install = vi.fn();
  const session = { peer: "gateway", signal, directorySignal: signal, close } as unknown as Session;
  const bridge = new Pwf3NavigationBridge(session, new NavigationQueryPool(), new LiveCollections(), () => 1, undefined, undefined, {
    canServe: () => false, canReceive: () => !signal.aborted, install,
  });
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof bridge.read>>>();
  const read = vi.spyOn(bridge, "read").mockReturnValue(delayed.promise);
  try {
    bridge.startDirectory();
    await Promise.resolve();
    expect(read).toHaveBeenCalledOnce();
    const frame = { lane: 1 as const, frameType: 8, streamId: 0, flags: 0, payload: encodeCbor(tuple(5, 0, 1, [peerRow(row(1))], [])) };
    const pending = Array.from({ length: 64 }, () => bridge.handle(frame, signal));
    expect(close).not.toHaveBeenCalled();
    pending.push(bridge.handle(frame, signal));
    expect(close).toHaveBeenCalledWith(WireErrorCode.ERR_OVERLOADED_BUSY);
    delayed.resolve({ ok: false, error: { code: WireErrorCode.ERR_SCOPE_DENIED, retryable: false } });
    await Promise.all(pending);
    expect(install).not.toHaveBeenCalled();
    expect(bridge.directory).toBeUndefined();
  } finally {
    bridge.dispose();
  }
});

it.each(["recover", "retire", "exhaust", "withdraw", "denied"])("keeps the session alive across busy directory reads, %s", async outcome => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const { signal } = controller;
  const close = vi.fn();
  const install = vi.fn();
  const session = { peer: "gateway", signal, directorySignal: signal, close } as unknown as Session;
  const bridge = new Pwf3NavigationBridge(session, new NavigationQueryPool(), new LiveCollections(), () => 1, undefined, undefined, {
    canServe: () => false, canReceive: () => true, install,
  });
  const metadata = new Uint8Array(32);
  const read = vi.spyOn(bridge, "read").mockResolvedValue({
    ok: false, error: { code: WireErrorCode.ERR_OVERLOADED_BUSY, retryable: true, retry_after_ms: 150 },
  });
  try {
    bridge.startDirectory();
    await vi.advanceTimersByTimeAsync(149);
    expect(read).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    if (outcome === "retire") bridge.retireDirectory();
    if (outcome === "denied") read.mockResolvedValue({
      ok: false, error: { code: WireErrorCode.ERR_SCOPE_DENIED, retryable: false },
    });
    const restore = () => read.mockResolvedValue({
      ok: true, value: { kind: "Page", items: [peerRow(row(1))], resume_epoch: 5n, resume_seq: 1n,
        collection_rev: metadata, range_rev: metadata, baseline_token: metadata },
    });
    if (outcome === "recover") restore();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(outcome === "retire" ? 1 : 2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read.mock.calls.length).toBeLessThanOrEqual(4);
    expect(install).toHaveBeenCalledTimes(outcome === "recover" ? 1 : 0);
    if (outcome === "exhaust") {
      // Repeated interest changes and updates cannot restart the retry burst.
      for (let index = 0; index < 12; index++) {
        bridge.startDirectory();
        await bridge.handle({ lane: 1, frameType: 8, streamId: 0, flags: 0,
          payload: encodeCbor(tuple(5, 0, 1, [peerRow(row(1))], [])) }, signal);
      }
      await vi.advanceTimersByTimeAsync(10_000);
      expect(read).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(1);
    }
    const calls = read.mock.calls.length;
    if (outcome === "withdraw") bridge.retireDirectory();
    restore();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(calls + Number(outcome === "exhaust"));
    expect(install).toHaveBeenCalledTimes(outcome === "recover" || outcome === "exhaust" ? 1 : 0);
    expect(close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    bridge.dispose();
    vi.useRealTimers();
  }
});
