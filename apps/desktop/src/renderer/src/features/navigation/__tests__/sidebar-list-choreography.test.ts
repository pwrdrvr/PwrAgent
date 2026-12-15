import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { HoverStableSidebarSnapshot } from "../hover-stable-sidebar-snapshot";
import type { NavigationPresentationEntry } from "../navigation-presentation-order";
import { withStickySidebarRows } from "../sidebar-list-choreography";

type Thread = HoverStableSidebarSnapshot["threads"][number];

const key = (id: number) => `codex:t${id}`;
const thread = (id: number) => ({ id: `t${id}`, source: "codex" }) as unknown as Thread;
const entry = (id: number) => ({ key: key(id), placement: { kind: "root" } }) as unknown as NavigationPresentationEntry;

function snapshot(ids: readonly number[], wrap: <T>(list: T[]) => T[] = (list) => list): HoverStableSidebarSnapshot {
  return {
    directories: [],
    threads: wrap(ids.map(thread)),
    visibleKeys: wrap(ids.map(key)),
    order: new Map([["project", wrap(ids.map(entry))]]),
  };
}

// The rule: each kept row the latest list dropped goes back where the shown
// list had it, in shown order, and everything else keeps the latest order.
function oracle(shown: readonly string[], latest: readonly string[], kept: ReadonlySet<string>): string[] {
  const next = [...latest];
  shown.forEach((candidate, index) => {
    if (kept.has(candidate) && !latest.includes(candidate)) next.splice(Math.min(index, next.length), 0, candidate);
  });
  return next;
}

describe("withStickySidebarRows", () => {
  it("puts every kept row back at its shown place in the visible keys and the project order", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 19 }), { maxLength: 20 }),
        fc.uniqueArray(fc.integer({ min: 0, max: 19 }), { maxLength: 20 }),
        fc.uniqueArray(fc.integer({ min: 0, max: 19 }), { maxLength: 20 }),
        (shownIds, latestIds, keptIds) => {
          const shown = snapshot(shownIds);
          const latest = snapshot(latestIds);
          const kept = new Set(keptIds.map(key));
          const result = withStickySidebarRows(shown, latest, kept);
          const expected = oracle(shown.visibleKeys, latest.visibleKeys, kept);
          expect(result.visibleKeys).toEqual(expected);
          expect(result.order.get("project")?.map((item) => item.key)).toEqual(expected);
          expect(result.threads.map((item) => `codex:${item.id}`).sort()).toEqual([...expected].sort());
        },
      ),
      { numRuns: 100 },
    );
  });

  it("does work linear in the rows shown when a bulk change keeps many rows", () => {
    // Count every element read of the snapshots' lists: a search or splice
    // per kept row reads the whole list once per row.
    const reads = (rows: number) => {
      let count = 0;
      const wrap = <T,>(list: T[]): T[] => new Proxy(list, {
        get(target, property, receiver) {
          if (typeof property === "string" && /^\d+$/.test(property)) count += 1;
          return Reflect.get(target, property, receiver) as unknown;
        },
      });
      const ids = Array.from({ length: rows }, (_, index) => index);
      // Half the rows stop matching during a departure in flight: all kept.
      const shown = snapshot(ids, wrap);
      const latest = snapshot(ids.filter((id) => id % 2 === 0), wrap);
      const kept = new Set(ids.filter((id) => id % 2 === 1).map(key));
      withStickySidebarRows(shown, latest, kept);
      return count;
    };
    const small = reads(200);
    const large = reads(800);
    // Linear work grows 4x with 4x the rows; a per-row search grows 16x.
    expect(large / small).toBeLessThan(6);
  });
});
