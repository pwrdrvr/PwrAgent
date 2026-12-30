import fc from "fast-check";
import { expect, it } from "vitest";
import { duration, timeMarks } from "../apps/ios/times";
import { stepSummary } from "../apps/ios/steps";
import { turnState } from "../apps/ios/turn-state";

const minute = 60_000, day = 24 * 60 * minute, now = new Date(2026, 5, 17, 15, 0).getTime();
const midnight = at => new Date(at).setHours(0, 0, 0, 0);

it("says the day wherever a reader needs it, and leaves no stretch of messages without a time", () => {
  fc.assert(fc.property(fc.array(fc.record({
    gap: fc.constantFrom(0, 1000, 4 * minute, 5 * minute, 59 * minute, 60 * minute, 11 * 60 * minute, day, 9 * day, 400 * day),
    known: fc.boolean(), role: fc.constantFrom("user", "assistant"),
  }), { maxLength: 20 }), steps => {
    let at = now - steps.reduce((sum, { gap }) => sum + gap, 0);
    const rows = steps.map(({ gap, known, role }) => ({ at: known ? at += gap : (at += gap, undefined), role }));
    const marks = timeMarks(rows, now);
    expect(marks).toHaveLength(rows.length);
    let previous;
    for (const [i, row] of rows.entries()) {
      const mark = marks[i];
      if (row.at === undefined) {
        // Never guess a time.
        expect(mark).toEqual({});
        continue;
      }
      const parted = !previous || row.at - previous.at >= 60 * minute || midnight(row.at) !== midnight(previous.at);
      expect(!!mark.above).toBe(parted);
      if (mark.above) {
        const days = Math.round((midnight(now) - midnight(row.at)) / day);
        expect(mark.above.startsWith("Today ")).toBe(days === 0);
        expect(mark.above.startsWith("Yesterday ")).toBe(days === 1);
        expect(/\d{4}/.test(mark.above.replace(/\d+:\d+.*/, ""))).toBe(new Date(row.at).getFullYear() !== 2026);
      }
      // A time that is left out is at most five minutes from the next one shown.
      if (!mark.below) {
        const next = rows.slice(i + 1).find(row => row.at !== undefined);
        expect(next.at - row.at).toBeLessThan(5 * minute);
        expect(next.role).toBe(row.role);
      }
      previous = row;
    }
  }), { numRuns: 100 });
});

it("keeps a duration to two units that never add up to more than passed", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 400 * 3600_000 }), ms => {
    const text = duration(ms), units = { h: 3600_000, m: minute, s: 1000 };
    const parts = text.split(" ").map(part => Number(part.slice(0, -1)) * units[part.at(-1)]);
    const shown = parts.reduce((sum, part) => sum + part, 0);
    expect(parts.length).toBeLessThanOrEqual(2);
    expect(shown).toBeLessThanOrEqual(ms);
    expect(ms - shown).toBeLessThan(ms < 3600_000 ? 1000 : minute);
  }));
  expect([0, 59_999, 60_000, 130_000, 3600_000, 3_900_000].map(duration)).toEqual(["0s", "59s", "1m", "2m 10s", "1h", "1h 5m"]);
});

it("sums up steps and a running turn in a few words", () => {
  expect(stepSummary({ count: 1, failed: 0 })).toBe("1 step");
  expect(stepSummary({ count: 14, failed: 2, start: 1000, end: 131_000 })).toBe("Worked 2m 10s · 14 steps · 2 failed");
  expect(turnState({ state: "Running", updated: 1 }, false, Date.now() - 42_500)).toEqual({ tone: "working", label: "Working", when: "42s" });
  expect(turnState({ state: "Review", updated: Date.now() }, false, 1).when).toBe("Updated just now");
});

it.each([
  // The list's row, whether the open thread says that a turn runs, and the line.
  [undefined, false, undefined],
  [undefined, true, "Working"],
  ["Running", false, "Working"],
  ["Running", true, "Working"],
  // A turn that waits for the person says so. It would not go on by itself.
  ["Approval needed", true, "Approval needed"],
  ["Input needed", true, "Input needed"],
  ["Open question", true, "Open question"],
  // These are from before the turn that runs now.
  ["Turn failed", true, "Working"],
  ["Message held", true, "Working"],
  ["Review", true, "Working"],
  ["Recent", true, "Working"],
  ["Turn failed", false, "Turn failed"],
  ["Review", false, "Idle"],
])("with a row of %s and a turn %s the line says %s", (state, turn, label) => {
  expect(turnState(state && { state, updated: Date.now() }, turn)?.label).toBe(label);
});
