import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createLatestListLoader } from "../latest-list-loader";

type Command = "change" | "settle";

/**
 * The owner's list changes and the thread asks again; listings settle whenever
 * they do. Model: one listing runs at a time, results are published in the
 * order they were read, none that settles is thrown away, and once everything
 * settles the reader shows what the owner has.
 */
async function replay(commands: readonly Command[]) {
  let owned = 0;
  let requests = 0;
  let started = 0;
  const pending: Array<() => void> = [];
  const published: number[] = [];
  const loader = createLatestListLoader({
    list: () => {
      started += 1;
      const read = owned;
      return new Promise<number>((resolve) => pending.push(() => resolve(read)));
    },
    onListed: (value) => published.push(value),
  });
  const settle = async () => {
    const before = published.length;
    pending.shift()?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    return published.length - before;
  };
  for (const command of commands) {
    if (command === "change") {
      owned += 1;
      requests += 1;
      loader.request();
    } else if (pending.length > 0) {
      expect(await settle()).toBe(1);
    }
    expect(pending.length).toBeLessThanOrEqual(1);
  }
  while (pending.length > 0) {
    await settle();
  }
  expect(published).toEqual([...published].sort((left, right) => left - right));
  expect(started).toBeLessThanOrEqual(requests);
  if (requests > 0) {
    expect(published.at(-1)).toBe(owned);
  }
  return { started };
}

describe("latest list loader", () => {
  it("publishes a listing even when requests never pause", async () => {
    // Cancelling on every request published nothing here until the end.
    await replay(["change", "change", "settle", "change", "settle", "change", "settle"]);
  });

  it("folds a burst of requests into one follow-up", async () => {
    expect((await replay(Array<Command>(100).fill("change"))).started).toBe(2);
  });

  it("publishes nothing after it is disposed", async () => {
    let finish!: (value: number) => void;
    const published: number[] = [];
    const loader = createLatestListLoader({
      list: () => new Promise<number>((resolve) => { finish = resolve; }),
      onListed: (value) => published.push(value),
    });
    loader.request();
    loader.dispose();
    finish(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    loader.request();
    expect(published).toEqual([]);
  });

  it("agrees with the owner after any interleaving", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom<Command>("change", "settle"), { minLength: 1, maxLength: 30, size: "max" }),
      async (commands) => { await replay(commands); },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
  });
});
