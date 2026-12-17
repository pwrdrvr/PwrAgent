import { expect, it } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { Pwf3CollectionId as Id } from "@pwragent/shared/contracts/pwf3";
import { LiveCollections } from "../app-server/pwf3-live-collections";

function inventory(size: number) {
  const work = { visits: 0, orders: 0 };
  const index = {
    directories: [],
    threads: Array.from({ length: size }, (_, i) => ({
      id: String(i), source: "codex", inbox: { inInbox: false }, linkedDirectories: [],
      get title() { work.visits++; return String(i); },
    })),
  } as unknown as NavigationQueryIndex;
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const owner = new LiveCollections({
    index: async () => index, peers: () => [], todos: async () => [], dependencies: async () => [],
    async attentionOrder(_, signal) {
      work.orders++;
      signals.push(signal);
      if (work.orders === 1) await gate.promise;
      signal.throwIfAborted();
      return { members: new Map([[JSON.stringify([null, "codex", "0"]), { rank: 42 }]]) };
    },
  });
  async function read(signal = new AbortController().signal) {
    const sources = await owner.forRead({ collection_id: Id.THREAD_LIST, scope_params: null }, signal);
    return sources[Id.THREAD_LIST](null);
  }
  return { read, gate, work, signals };
}

async function burst(size: number, cancelled: boolean[]) {
  const { read, gate, work } = inventory(size);
  const callers = cancelled.map(() => new AbortController());
  const pending = Promise.allSettled(callers.map(c => read(c.signal)));
  await Promise.resolve();
  callers.forEach((c, i) => { if (cancelled[i]) c.abort(); });
  gate.resolve();
  const results = await pending;
  const warm = await read();
  expect(warm.length).toBe(size);
  const first = warm.row(0).item;
  expect(first instanceof Map && first.get(7)).toBe(42);
  results.forEach((result, i) => {
    expect(result.status).toBe(cancelled[i] ? "rejected" : "fulfilled");
    if (result.status === "fulfilled") {
      expect(result.value.revision).toEqual(warm.revision);
      expect(result.value.seq).toBe(warm.seq);
    }
  });
  return work;
}

it("projects one immutable thread list once for simultaneous readers", async () => {
  expect(await burst(3, [false, false])).toEqual({ visits: 3, orders: 1 });
});

it("keeps one rank read alive when the initiating reader cancels", async () => {
  expect(await burst(2, [true, false])).toEqual({ visits: 2, orders: 1 });
});

it("abandons the rank read only after the last reader leaves and permits a retry", async () => {
  const { read, gate, signals, work } = inventory(2);
  const a = new AbortController();
  const b = new AbortController();
  const pending = Promise.allSettled([read(a.signal), read(b.signal)]);
  await Promise.resolve();
  a.abort();
  expect(signals[0].aborted).toBe(false);
  b.abort();
  expect(signals[0].aborted).toBe(true);
  const retry = read();
  await Promise.resolve();
  gate.resolve();
  expect((await pending).map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect((await retry).length).toBe(2);
  expect(work).toEqual({ visits: 2, orders: 2 });
});

it("retries after a shared rank failure without caching partial rows", async () => {
  const { read, gate, work } = inventory(2);
  const pending = Promise.allSettled([read(), read()]);
  await Promise.resolve();
  const failure = new Error("Rank page expired");
  gate.reject(failure);
  expect(await pending).toEqual(Array(2).fill({ status: "rejected", reason: failure }));
  expect((await read()).length).toBe(2);
  expect(work).toEqual({ visits: 2, orders: 2 });
});
