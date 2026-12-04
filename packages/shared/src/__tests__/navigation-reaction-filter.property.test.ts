import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationReactionFilter } from "../contracts/navigation";
import {
  countNavigationReactionFacets,
  cycleNavigationReactionFilter,
  mergeNavigationReactionFacets,
  navigationReactionFilterState,
  normalizeNavigationReactionFilter,
  passesNavigationReactionFilter,
} from "../navigation-reaction-filter";

// A small alphabet so filters and threads collide often. "❤" and "❤️" are
// the same emoji with and without the variation selector.
const EMOJI = ["👀", "🔥", "🧊", "✅", "❤", "❤️", "👍🏽"];
const same = (left: string, right: string) => left.replace(/️/g, "") === right.replace(/️/g, "");
const emoji = fc.constantFrom(...EMOJI);
const reactions = fc.array(emoji, { maxLength: 4 });
const filter = fc.record({
  include: fc.option(fc.array(emoji, { maxLength: 4 }), { nil: undefined }),
  exclude: fc.option(fc.array(emoji, { maxLength: 4 }), { nil: undefined }),
}, { requiredKeys: [] }) as fc.Arbitrary<NavigationReactionFilter>;

/** The rule as the chips describe it, written without the module's helpers. */
function oracle(carried: readonly string[], selection: NavigationReactionFilter): boolean {
  const excluded = selection.exclude ?? [];
  // An emoji both included and excluded counts as excluded.
  const included = (selection.include ?? []).filter((candidate) => !excluded.some((other) => same(other, candidate)));
  if (excluded.some((candidate) => carried.some((own) => same(own, candidate)))) return false;
  return included.length === 0 || included.some((candidate) => carried.some((own) => same(own, candidate)));
}

describe("navigation reaction filter", () => {
  it("passes exactly the threads the include-OR, exclude-veto rule admits", () => {
    fc.assert(fc.property(reactions, filter, (carried, selection) => {
      expect(passesNavigationReactionFilter(carried, normalizeNavigationReactionFilter(selection)))
        .toBe(oracle(carried, selection));
    }));
  });

  it("normalizes to one listing per emoji, idempotently, and empty to undefined", () => {
    fc.assert(fc.property(filter, (selection) => {
      const normalized = normalizeNavigationReactionFilter(selection);
      expect(normalizeNavigationReactionFilter(normalized)).toEqual(normalized);
      const listed = [...normalized?.include ?? [], ...normalized?.exclude ?? []];
      for (const [index, entry] of listed.entries()) {
        expect(listed.slice(index + 1).some((other) => same(other, entry))).toBe(false);
      }
      if (normalized) expect(listed.length).toBeGreaterThan(0);
    }));
  });

  it("cycles each emoji neutral → include → exclude → neutral and leaves the others alone", () => {
    fc.assert(fc.property(filter, emoji, (selection, target) => {
      const start = normalizeNavigationReactionFilter(selection);
      const states = [start];
      for (let click = 0; click < 3; click += 1) states.push(cycleNavigationReactionFilter(states.at(-1), target));
      const order = ["neutral", "include", "exclude"];
      const first = order.indexOf(navigationReactionFilterState(start, target));
      for (const [click, state] of states.entries()) {
        expect(navigationReactionFilterState(state, target)).toBe(order[(first + click) % 3]);
        for (const other of EMOJI.filter((candidate) => !same(candidate, target))) {
          expect(navigationReactionFilterState(state, other)).toBe(navigationReactionFilterState(start, other));
        }
      }
      // Back where it started, up to which form of an emoji is shown.
      const keys = (state: NavigationReactionFilter | undefined) => state && {
        include: state.include?.map((entry) => entry.replace(/️/g, "")),
        exclude: state.exclude?.map((entry) => entry.replace(/️/g, "")),
      };
      expect(keys(states[3])).toEqual(keys(start));
    }));
  });

  it("counts each emoji as the threads an include of it alone would show", () => {
    fc.assert(fc.property(fc.array(reactions, { maxLength: 12 }), (threads) => {
      const facets = countNavigationReactionFacets(threads);
      for (const facet of facets) {
        expect(facet.count).toBe(threads.filter((carried) => passesNavigationReactionFilter(carried, { include: [facet.emoji] })).length);
      }
      for (const carried of threads) for (const own of carried) {
        expect(facets.some((facet) => same(facet.emoji, own))).toBe(true);
      }
      for (let index = 1; index < facets.length; index += 1) {
        expect(facets[index - 1]!.count).toBeGreaterThanOrEqual(facets[index]!.count);
      }
    }));
  });

  it("treats an emoji with and without the variation selector as one", () => {
    expect(passesNavigationReactionFilter(["❤️"], { include: ["❤"] })).toBe(true);
    expect(countNavigationReactionFacets([["❤"], ["❤️"], ["❤", "❤️"]])).toEqual([{ emoji: "❤", count: 3 }]);
    // Shrunk counterexample: clicking the other form of an excluded emoji
    // clears it, and an include keeps its own form when it becomes an exclude.
    expect(cycleNavigationReactionFilter({ exclude: ["❤"] }, "❤️")).toBeUndefined();
    expect(cycleNavigationReactionFilter({ include: ["❤"] }, "❤️")).toEqual({ exclude: ["❤"] });
  });

  it("sums per-owner reaction facets identically to counting all threads together", () => {
    fc.assert(fc.property(
      fc.array(fc.array(reactions, { maxLength: 6 }), { maxLength: 4 }),
      (owners) => {
        const merged = mergeNavigationReactionFacets(owners.map((threads) => countNavigationReactionFacets(threads)));
        const combined = countNavigationReactionFacets(owners.flat());
        expect(merged.map((facet) => [facet.emoji.replace(/️/g, ""), facet.count]))
          .toEqual(combined.map((facet) => [facet.emoji.replace(/️/g, ""), facet.count]));
      },
    ));
  });
});
