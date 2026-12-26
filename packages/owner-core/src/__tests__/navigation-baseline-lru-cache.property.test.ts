import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { baselineByteLimit, commitProjectionUpdate, NavigationBaselineLruCache } from "../navigation-baseline-lru-cache";

it("evicts a mounted baseline and promotes hits across scopes", () => {
  expect(baselineByteLimit).toBe(16777216);
  const cache = new NavigationBaselineLruCache(4);
  const bytes = new Uint8Array([1, 2]);
  cache.set("a", "x", bytes);
  cache.set("b", "x", bytes);
  bytes.fill(0);
  const mounted = cache.get("b", "x");
  cache.get("a", "x")?.fill(0);
  expect(cache.set("a", "x", new Uint8Array(5))).toBe(false);
  cache.set("c", "x", bytes);
  expect(cache.get("b", "x")).toBeUndefined();
  expect(cache.get("a", "x")).toEqual(mounted);
  expect(mounted).toEqual(new Uint8Array([1, 2]));
});

it("refuses even a single byte when the entry limit is zero", () => {
  const cache = new NavigationBaselineLruCache(8, 8, 0);
  expect(cache.set("a", "x", new Uint8Array(1))).toBe(false);
  expect(cache.retainedBytes).toBe(0);
});

it("matches an oldest-first array after arbitrary cache operations", () => {
  const action = fc.record({
    op: fc.constantFrom("set", "set", "get", "delete", "invalidate", "clear"),
    scope: fc.constantFrom("a", "b"), key: fc.constantFrom("x", "y"), size: fc.nat(10),
  });
  fc.assert(fc.property(fc.array(action, { minLength: 10, maxLength: 50 }), fc.nat(4), (actions, maxEntries) => {
    const cache = new NavigationBaselineLruCache(8, 8, maxEntries);
    let model: typeof actions = [];
    const total = () => model.reduce((sum, entry) => sum + entry.size, 0);
    for (const step of actions) {
      const { op, scope, key, size } = step;
      const index = model.findIndex((entry) => entry.scope === scope && entry.key === key);
      if (op === "set") {
        const accepted = maxEntries > 0 && size > 0 && size <= 8;
        expect(cache.set(scope, key, new Uint8Array(size))).toBe(accepted);
        if (accepted) {
          if (index >= 0) model.splice(index, 1);
          model.push(step);
          while (total() > 8 || model.length > maxEntries) model.shift();
        }
      } else if (op === "get") {
        expect(cache.get(scope, key)?.length).toBe(model[index]?.size);
        if (index >= 0) model.push(...model.splice(index, 1));
      } else if (op === "delete") {
        expect(cache.delete(scope, key)).toBe(index >= 0);
        if (index >= 0) model.splice(index, 1);
      } else if (op === "invalidate") {
        cache.invalidateScope(scope);
        model = model.filter((entry) => entry.scope !== scope);
      } else {
        cache.clear();
        model = [];
      }
      expect(cache.retainedBytes).toBe(total());
      expect(cache["idsByScope"].size).toBe(new Set(model.map((entry) => entry.scope)).size);
      for (const [scope, ids] of cache["idsByScope"]) {
        expect(ids.size).toBe(model.filter((entry) => entry.scope === scope).length);
      }
    }
  }), { numRuns: 40 });
});

function snapshot(generation: number) {
  return { generation, fresh: false, state: [0], rangeRev: new Uint8Array(32), resumeSeq: 0n };
}

it("publishes only completed reads of the current baseline, independently of transport", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("abort", "switch", "commit", "race", "fail")), async (steps) => {
    const slot = { current: snapshot(0), transportHealthy: false };
    for (const step of steps) {
      const before = slot.current;
      const controller = new AbortController();
      const update = { resumeSeq: before.resumeSeq + 1n, rangeRev: new Uint8Array(32).fill(1) };
      const pending = commitProjectionUpdate(slot, before, update, async (draft) => {
        draft.push(1);
        await Promise.resolve();
        if (step === "fail") throw new Error("failed");
        return draft;
      }, controller.signal);
      expect(slot.current).toBe(before);
      expect(before.state.length).toBe(Number(before.resumeSeq) + 1);
      if (step === "switch") slot.current = snapshot(before.generation + 1);
      if (step === "abort") controller.abort();
      if (step === "race") await commitProjectionUpdate(slot, before, update, () => [...before.state, 2]);
      const expected = slot.current;
      if (step === "fail") await expect(pending).rejects.toThrow("failed");
      else expect(await pending).toBe(step === "commit");
      if (step === "commit") {
        expect(slot.current).toEqual({ ...before, ...update, state: [...before.state, 1], fresh: true });
      } else {
        expect(slot.current).toBe(expected);
      }
      expect(slot.transportHealthy).toBe(false);
    }
  }), { numRuns: 30 });
});

it("does not publish a draft when cancellation arrives during apply", async () => {
  const before = snapshot(1);
  const slot = { current: before, transportHealthy: true };
  const controller = new AbortController();
  const pending = commitProjectionUpdate(slot, before, { ...before, resumeSeq: 1n }, (draft) => {
    controller.abort();
    return [...draft, 1];
  }, controller.signal);
  expect(await pending).toBe(false);
  expect(slot.current).toBe(before);
  expect(slot.current.fresh).toBe(false);
});

it("rejects out-of-range cursors before apply and still accepts the maximum u64", async () => {
  const before = snapshot(1);
  const slot = { current: before, transportHealthy: true };
  let calls = 0;
  const apply = (draft: number[]) => {
    calls++;
    return draft;
  };
  const max = (1n << 64n) - 1n;
  for (const resumeSeq of [max + 1n, -1n]) {
    await expect(commitProjectionUpdate(slot, before, { ...before, resumeSeq }, apply)).rejects.toThrow(RangeError);
    expect(calls).toBe(0);
    expect(slot.current).toBe(before);
  }
  expect(await commitProjectionUpdate(slot, before, { ...before, resumeSeq: max }, apply)).toBe(true);
  expect(slot.current.resumeSeq).toBe(max);
});

it("invalidates a scope without inspecting unrelated baselines", () => {
  const cache = new NavigationBaselineLruCache(3);
  for (const scope of ["a", "b", "c"]) cache.set(scope, "row", new Uint8Array([1]));
  let unrelatedReads = 0;
  for (const entry of cache["entries"].values()) {
    const scope = entry.scope;
    if (scope !== "a") Object.defineProperty(entry, "scope", {
      get() {
        unrelatedReads++;
        return scope;
      },
    });
  }
  cache.invalidateScope("a");
  cache.invalidateScope("missing");
  expect(unrelatedReads).toBe(0);
  expect(cache.retainedBytes).toBe(2);
});

it("replaces a full cache without restarting a key scan per eviction", () => {
  const cache = new NavigationBaselineLruCache(8);
  const value = new Uint8Array([1]);
  for (let i = 0; i < 8; i++) cache.set("a", String(i), value);
  const scans = vi.spyOn(cache["entries"], "keys");
  for (let i = 8; i < 16; i++) cache.set("a", String(i), value);
  expect(scans).not.toHaveBeenCalled();
  for (let i = 0; i < 16; i++) expect(cache.get("a", String(i))).toEqual(i < 8 ? undefined : value);
});
