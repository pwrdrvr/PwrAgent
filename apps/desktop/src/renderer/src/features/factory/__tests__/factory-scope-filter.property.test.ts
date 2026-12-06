import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cycleFactoryScopeFilter,
  factoryScopeFilterState,
  factoryScopeView,
  normalizeFactoryScopeFilter,
  revealFactoryScopeProject,
  type FactoryScopeFilter,
  type FactoryScopeFilterState,
} from "../factory-scope-filter";

const KEYS = ["a", "b", "c", "d", "e"] as const;

/** The oracle: each project's state, cycled on its own. */
type Model = Map<string, FactoryScopeFilterState>;

const NEXT: Record<FactoryScopeFilterState, FactoryScopeFilterState> = {
  neutral: "include",
  include: "exclude",
  exclude: "neutral",
};

/** Includes, if any, are what is shown; otherwise everything not hidden. */
function oracleVisible(model: Model, projectKeys: readonly string[]): Set<string> | null {
  const include = projectKeys.filter((key) => model.get(key) === "include");
  const visible = include.length
    ? new Set(include)
    : new Set(projectKeys.filter((key) => model.get(key) !== "exclude"));
  return visible.size === projectKeys.length ? null : visible;
}

const projectKeysArb = fc.subarray([...KEYS], { minLength: 1 });
// Clicks may name a project that is no longer tracked.
const clicksArb = fc.array(fc.constantFrom(...KEYS, "gone"), { maxLength: 24 });

describe("factory scope filter", () => {
  it("matches the per-project tri-state oracle for any click sequence", () => {
    fc.assert(fc.property(projectKeysArb, clicksArb, (projectKeys, clicks) => {
      const model: Model = new Map();
      let filter: FactoryScopeFilter | undefined;
      for (const key of clicks) {
        filter = cycleFactoryScopeFilter(filter, key);
        model.set(key, NEXT[model.get(key) ?? "neutral"]);
        for (const candidate of [...KEYS, "gone"]) {
          expect(factoryScopeFilterState(filter, candidate)).toBe(model.get(candidate) ?? "neutral");
        }
      }
      // Nothing selected is one state.
      if ([...model.values()].every((state) => state === "neutral")) expect(filter).toBeUndefined();
      expect(normalizeFactoryScopeFilter(filter)).toEqual(filter);
      const view = factoryScopeView(filter, projectKeys);
      const expected = oracleVisible(model, projectKeys);
      expect(view.visibleKeys === null ? null : [...view.visibleKeys].sort())
        .toEqual(expected === null ? null : [...expected].sort());
    }));
  });

  it("reaches any subset from All by clicking each of its projects once", () => {
    fc.assert(fc.property(
      projectKeysArb.chain((projectKeys) => fc.tuple(
        fc.constant(projectKeys),
        fc.shuffledSubarray(projectKeys, { minLength: 1 }),
      )),
      ([projectKeys, picked]) => {
        let filter: FactoryScopeFilter | undefined;
        for (const key of picked) filter = cycleFactoryScopeFilter(filter, key);
        const view = factoryScopeView(filter, projectKeys);
        if (picked.length === projectKeys.length) {
          expect(view.visibleKeys).toBeNull();
        } else {
          expect([...view.visibleKeys!].sort()).toEqual([...picked].sort());
        }
        expect(view.scope).toBe(picked.length === 1 ? picked[0] : "all");
      },
    ));
  });

  it("shows everything but a project clicked twice from All", () => {
    fc.assert(fc.property(projectKeysArb, fc.nat(), (projectKeys, index) => {
      const key = projectKeys[index % projectKeys.length]!;
      const filter = cycleFactoryScopeFilter(cycleFactoryScopeFilter(undefined, key), key);
      const { visibleKeys } = factoryScopeView(filter, projectKeys);
      expect(visibleKeys === null ? [...projectKeys].sort() : [...visibleKeys].sort())
        .toEqual(projectKeys.filter((candidate) => candidate !== key).sort());
    }));
  });

  it("reveals a project without hiding any other", () => {
    fc.assert(fc.property(projectKeysArb, clicksArb, fc.constantFrom(...KEYS), (projectKeys, clicks, key) => {
      // Saved includes can name projects that are no longer tracked.
      let filter: FactoryScopeFilter | undefined = { include: ["gone"], exclude: [] };
      for (const click of clicks) filter = cycleFactoryScopeFilter(filter, click);
      const before = factoryScopeView(filter, projectKeys).visibleKeys;
      const after = factoryScopeView(revealFactoryScopeProject(filter, key, projectKeys), projectKeys).visibleKeys;
      const shown = (visible: ReadonlySet<string> | null, candidate: string) => visible === null || visible.has(candidate);
      if (projectKeys.includes(key)) expect(shown(after, key)).toBe(true);
      for (const candidate of projectKeys) {
        if (shown(before, candidate)) expect(shown(after, candidate)).toBe(true);
      }
    }));
  });

  it("ignores projects that are no longer tracked", () => {
    expect(factoryScopeView({ include: ["gone"], exclude: [] }, ["a", "b"])).toEqual({ visibleKeys: null, scope: "all" });
    expect(factoryScopeView({ include: [], exclude: ["gone"] }, ["a", "b"]).visibleKeys).toBeNull();
    expect(factoryScopeView({ include: [], exclude: ["a", "b"] }, ["a", "b"]).visibleKeys).toEqual(new Set());
  });
});
