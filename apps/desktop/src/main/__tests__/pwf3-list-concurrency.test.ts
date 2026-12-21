import { expect, it } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { Pwf3CollectionId as Id } from "@pwragent/shared/contracts/pwf3";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { MAX_PWF3_PROJECTION_BYTES } from "../app-server/pwf3-collection-service";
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

it("projects only requested identities when a full encoded inventory would exceed the backing limit", async () => {
  const title = "x".repeat(48 * 1024);
  // The full projection charges the row and its encoded copy.
  const size = Math.ceil(MAX_PWF3_PROJECTION_BYTES / (2 * title.length)) + 1;
  let ranks = 0;
  const visits: number[] = [];
  const index: NavigationQueryIndex = {
    directories: [], threads: Array.from({ length: size }, (_, i) => ({
      id: String(i), source: "codex", inbox: { inInbox: false }, linkedDirectories: [],
      parentThreadId: i ? String(i - 1) : undefined, titleSource: "explicit",
      get title() { visits.push(i); return title; },
    })),
  };
  const owner = new LiveCollections({
    index: async () => index, peers: () => [], todos: async () => [], dependencies: async () => [],
    attentionOrder() {
      ranks++;
      return { members: new Map([[JSON.stringify([null, "codex", "1"]), { rank: 42 }]]) };
    },
  });
  const ids = [size - 1, 1, 0];
  for (const id of ids) {
    const scope = tuple("exact", "full", tuple(String(id), "codex"));
    const sources = await owner.forRead({ collection_id: Id.THREAD_LIST, scope_params: scope }, new AbortController().signal);
    const row = sources[Id.THREAD_LIST](scope).row(0).item;
    expect(row instanceof Map && [row.get(1), row.get(3), row.get(7)]).toEqual([String(id), "0", id === 1 ? 42 : 0]);
  }
  expect({ ranks, visits: visits.length }).toEqual({ ranks: 1, visits: ids.length });
  expect(visits).toEqual(ids);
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
