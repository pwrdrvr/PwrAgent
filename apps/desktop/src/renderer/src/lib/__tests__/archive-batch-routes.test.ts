import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArchiveBatchRoutes } from "../archive-batch-routes";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

type Reporter = { name: string; abandoned: string[]; cleanupAbandoned: (key: string) => void };
const reporter = (name: string): Reporter => {
  const abandoned: string[] = [];
  return { name, abandoned, cleanupAbandoned: (key) => abandoned.push(key) };
};

/** Counts the entries read from a Map by iterating it. */
class CountingMap<K, V> extends Map<K, V> {
  visits = 0;
  override *[Symbol.iterator](): MapIterator<[K, V]> {
    for (const entry of super.entries()) {
      this.visits++;
      yield entry;
    }
  }
  override entries(): MapIterator<[K, V]> { return this[Symbol.iterator](); }
  override *keys(): MapIterator<K> { for (const [key] of this) yield key; }
  override *values(): MapIterator<V> { for (const [, value] of this) yield value; }
  override forEach(callback: (value: V, key: K, map: Map<K, V>) => void): void {
    for (const [key, value] of this) callback(value, key, this);
  }
}

/** One large batch waits on `large` cleanups while `small` single-thread
 * batches finish archiving and then give up on theirs. */
function run(large: number, small: number) {
  const routes = new ArchiveBatchRoutes<Reporter>({ idleTimeoutMs: 1_000 });
  const counting = new CountingMap<string, unknown>();
  // Count every visit to the routes by cleanup key.
  Object.assign(routes, { routes: counting });
  const big = reporter("big");
  for (let at = 0; at < large; at++) routes.bind(`big-${at}`, big);
  const smalls = Array.from({ length: small }, (_, at) => reporter(`small-${at}`));
  for (const [at, batch] of smalls.entries()) {
    routes.bind(`small-${at}`, batch);
    routes.watch(batch);
  }
  vi.advanceTimersByTime(1_000);
  return { visits: counting.visits, smalls };
}

// Counterexample: a batch found its own cleanups by scanning every batch's
// routes, when it finished archiving and again when it gave up. Each small
// archive behind a large Archive Settled run visited all of that run's
// routes: batches × routes.
it("finds a batch's cleanups without visiting other batches' routes", () => {
  const { visits, smalls } = run(2_000, 50);
  for (const [at, batch] of smalls.entries()) expect(batch.abandoned).toEqual([`small-${at}`]);
  expect(visits).toBe(0);
});

it("gives up only on the watched batch's own cleanups", () => {
  const routes = new ArchiveBatchRoutes<Reporter>({ idleTimeoutMs: 1_000 });
  const first = reporter("first");
  const second = reporter("second");
  routes.bind("shared", first);
  routes.bind("shared", second);
  routes.bind("own", first);
  routes.watch(first);
  vi.advanceTimersByTime(1_000);
  expect(first.abandoned.sort()).toEqual(["own", "shared"]);
  expect(second.abandoned).toEqual([]);
  expect(routes.take("shared")).toEqual([second]);
  expect(routes.take("own")).toEqual([]);
});

it("holds no timer for a batch whose last cleanup has reported", () => {
  const routes = new ArchiveBatchRoutes<Reporter>({ idleTimeoutMs: 1_000 });
  const batch = reporter("batch");
  routes.bind("one", batch);
  routes.bind("two", batch);
  routes.watch(batch);
  routes.take("one");
  expect(vi.getTimerCount()).toBe(1);
  routes.take("two");
  expect(vi.getTimerCount()).toBe(0);
});
