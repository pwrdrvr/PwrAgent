import fc from "fast-check";
import { expect, it } from "vitest";
import { withTurnFailures } from "@pwragent/shared/turn-error";
import type { AppServerThreadEntry, AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";

function project(times: number[], errors: number[]) {
  let visits = 0;
  const entries: AppServerThreadEntry[] = times.map((time, index) => ({
    id: "row-" + index, type: "message", role: "user", text: "Question",
    get createdAt() { visits++; return time; },
  }));
  const replay: AppServerThreadReplay = {
    entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false },
  };
  const failures = errors.map((occurredAt, index) => ({
    id: String(index), turnId: String(index), occurredAt, error: "No answer",
  }));
  const page = withTurnFailures(replay, failures);
  return { visits, ids: page.entries.map((entry) => entry.id) };
}

it("orders two overlay failures in an otherwise empty transcript", () => {
  expect(project([], [1, 0]).ids).toEqual(["turn-failed:1", "turn-failed:0"]);
});

it("retains failures across an undated page followed by older history", () => {
  const failure = { turnId: "lost", occurredAt: 20, id: "failure", error: "Request refused" };
  const recent = withTurnFailures({
    entries: [{ type: "message", role: "user", id: "new", text: "New" }], messages: [],
    pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: "older" },
  }, [failure]);
  const older = withTurnFailures({
    entries: [{ type: "message", role: "user", id: "old", createdAt: 10, text: "Old" }], messages: [],
    pagination: { supportsPagination: true, hasPreviousPage: false },
  }, [failure], recent.pagination.previousCursor);
  expect([...older.entries, ...recent.entries].map((row) => row.id)).toEqual(["old", "turn-failed:lost", "new"]);
});

it("places delayed failures in completion order even when they share a gap", () => {
  expect(project([10, 20], [18, 12, 12]).ids).toEqual([
    "row-0", "turn-failed:1", "turn-failed:2", "turn-failed:0", "row-1",
  ]);
});

it("visits transcript timestamps a bounded number of times for all overlay failures", () => {
  const rows = Array.from({ length: 64 }, (_, i) => 100 + i);
  const failures = Array.from({ length: 16 }, (_, i) => i);
  expect(project(rows, failures).visits).toBeLessThanOrEqual(2 * rows.length + failures.length);
});

it("matches independent insertion after the last eligible provider row, including clock jumps", () => {
  const times = fc.array(fc.integer({ min: 0, max: 50 }), { maxLength: 30 });
  fc.assert(fc.property(times, times, (rows, errors) => {
    const expected = rows.map((_, i) => "row-" + i);
    // Insert later failures first so earlier failures in the same gap precede them.
    for (const { time, id } of errors.map((time, id) => ({ time, id })).sort((a, b) => b.time - a.time || b.id - a.id)) {
      const anchor = rows.findLastIndex((value) => value <= time);
      const position = anchor < 0 ? 0 : expected.indexOf("row-" + anchor) + 1;
      expected.splice(position, 0, "turn-failed:" + id);
    }
    expect(project(rows, errors).ids).toEqual(expected);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});
