import fc from "fast-check";
import { expect, it } from "vitest";
import { TranscriptHeightIndex } from "../transcript-height-index";

it("matches a linear layout after expanding, collapsing, jumping to a row and following the bottom", () => {
  fc.assert(fc.property(
    fc.array(fc.integer({ min: 8, max: 3000 }), { minLength: 1, maxLength: 100 }),
    fc.array(fc.record({
      row: fc.nat(1000), size: fc.integer({ min: 8, max: 4000 }),
      append: fc.boolean(), follow: fc.boolean(), height: fc.integer({ min: 100, max: 1200 }),
    }), { minLength: 1, maxLength: 20 }),
    (initial, operations) => {
      const sizes = initial.slice();
      const index = new TranscriptHeightIndex(initial);
      for (const op of operations) {
        const oldLength = sizes.length;
        if (op.append) {
          index.append(op.size);
          sizes.push(op.size);
          expect(index.rowAt(Infinity, oldLength)).toBe(oldLength - 1);
        }
        const row = op.row % sizes.length;
        const measure = (end: number) => sizes.slice(0, end).reduce((sum, value) => sum + value, 0);
        sizes[row] = op.size;
        index.measure(row, op.size);
        expect(index.offset(row)).toBe(measure(row));
        expect(index.offset(sizes.length)).toBe(measure(sizes.length));
        const top = op.follow ? Math.max(0, measure(sizes.length) - op.height) : measure(row);
        const [first, last] = index.window(top, op.height);
        const overscan = Math.max(320, op.height / 2);
        const expected = sizes.map((_, i) => i).filter(i =>
          measure(i + 1) > Math.max(0, top - overscan) && measure(i) <= top + op.height + overscan);
        expect([first, last]).toEqual([expected[0], expected.at(-1)]);
      }
    },
  ), { numRuns: 20 });
});

it("retains a mounted window only while it covers the viewport and its scroll reserve", () => {
  fc.assert(fc.property(
    fc.array(fc.integer({ min: 24, max: 400 }), { minLength: 25, maxLength: 60, size: "max" }),
    fc.array(fc.integer({ min: -800, max: 800 }), { minLength: 8, maxLength: 20 }),
    fc.integer({ min: 200, max: 1000 }),
    (sizes, scrolls, height) => {
      const index = new TranscriptHeightIndex(sizes);
      const edges = [0];
      for (const size of sizes) edges.push(edges.at(-1)! + size);
      let top = 0;
      let mounted = index.window(top, height);
      const reserve = Math.max(160, height / 4);
      for (const delta of scrolls) {
        top = Math.max(0, Math.min(top + delta, edges.at(-1)! - height));
        const needed = sizes.flatMap((_, i) =>
          edges[i + 1]! > top - reserve && edges[i]! <= top + height + reserve ? [i] : []);
        const fits = needed.every(row => row >= mounted[0] && row <= mounted[1]);
        const next = index.window(top, height, sizes.length, mounted);
        expect(next).toEqual(fits ? mounted : index.window(top, height));
        expect(needed.every(row => row >= next[0] && row <= next[1])).toBe(true);
        mounted = next;
      }
    },
  ), { numRuns: 20 });
});
