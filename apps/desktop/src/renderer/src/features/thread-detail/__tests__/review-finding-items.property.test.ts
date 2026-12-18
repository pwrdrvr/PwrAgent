import fc from "fast-check";
import { expect, it } from "vitest";
import type { AppServerReviewFinding } from "@pwragent/shared/contracts/normalized-app-server";
import { reviewTextExcerpt, THREAD_REVIEW_TEXT_LIMITS, type ThreadReviewItem } from "@pwragent/shared/contracts/thread-reviews";
import { matchReviewFindingItems } from "../review-finding-items";

function finding(line: number, title = "Same title"): AppServerReviewFinding {
  return { title, body: "Evidence", confidence_score: 1, code_location: {
    absolute_file_path: "/repo/file.ts", line_range: { start: line, end: line },
  } };
}

function tracked(row: AppServerReviewFinding): ThreadReviewItem {
  return { id: `id-${row.code_location.line_range.start}`, title: reviewTextExcerpt(row.title, THREAD_REVIEW_TEXT_LIMITS.title),
    body: reviewTextExcerpt(row.body, THREAD_REVIEW_TEXT_LIMITS.body), codeLocation: row.code_location,
    status: "addressed", createdAt: 1, updatedAt: 2 };
}

it("keeps stored identities through reordering, filtering and duplicate locations", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 20 }), { maxLength: 25, size: "max" }), (lines) => {
    const rows = lines.map((line) => finding(line));
    const displayed = rows.filter((_, i) => i % 3 !== 0).reverse();
    const items = rows.map(tracked);
    const matches = matchReviewFindingItems(displayed, items);
    for (const [i, row] of displayed.entries()) {
      const line = row.code_location.line_range.start;
      const candidates = items.filter((item) => item.codeLocation?.line_range.start === line);
      expect(matches[i]).toBe(candidates.length === 1 ? candidates[0] : undefined);
    }
  }));
});

it("matches stored excerpts to a full transcript and suppresses ambiguous displayed copies", () => {
  const row = { ...finding(1, "long ".repeat(100)), body: "long body ".repeat(700) };
  const item = tracked(row);
  expect(matchReviewFindingItems([row], [item])).toEqual([item]);
  expect(matchReviewFindingItems([row, row], [item])).toEqual([undefined, undefined]);
});

it("preserves located actions when an unrelated legacy item only has a title", () => {
  const rows = [finding(1), finding(2), finding(3, "Legacy")];
  const items = [tracked(rows[0]!), tracked(rows[1]!), { ...tracked(rows[2]!), codeLocation: undefined }];
  expect(matchReviewFindingItems(rows, items)).toEqual(items);
});

it("matches same-title findings by the evidence each stored row actually retained", () => {
  const rows = [finding(1), { ...finding(1), body: "Different bug at the same call." }, finding(2)];
  const items = rows.map(tracked);
  items[1] = { ...items[1]!, id: "legacy", codeLocation: undefined };
  expect(matchReviewFindingItems([...rows].reverse(), items)).toEqual([...items].reverse());
  const titleOnly = { ...items[1]!, body: undefined };
  expect(matchReviewFindingItems(rows, [items[0]!, titleOnly, items[2]!])).toEqual([undefined, undefined, undefined]);
});

it("agrees with unique matches in both directions across mixed generations of stored items", () => {
  const row = fc.record({ line: fc.integer({ min: 1, max: 3 }), body: fc.constantFrom("One", "Two"),
    priority: fc.integer({ min: 0, max: 2 }), category: fc.constantFrom("bug", "style"),
    fields: fc.integer({ min: 0, max: 15 }), display: fc.boolean() });
  fc.assert(fc.property(fc.array(row, { minLength: 1, maxLength: 15, size: "max" }), (cases) => {
    const rows = cases.map(({ line, body, priority, category }) => ({ ...finding(line), body, priority, category }));
    const displayed = rows.filter((_, i) => cases[i]!.display).reverse();
    const items = rows.map((f, i) => {
      const { fields } = cases[i]!;
      return { ...tracked(f), id: String(i), body: fields & 1 ? f.body : undefined,
        priority: fields & 2 ? f.priority : undefined, category: fields & 4 ? f.category : undefined,
        codeLocation: fields & 8 ? f.code_location : undefined };
    });
    const compatible = (f: AppServerReviewFinding, item: ThreadReviewItem) =>
      f.title === item.title && (item.body === undefined || f.body === item.body)
      && (item.priority === undefined || f.priority === item.priority) && (item.category === undefined || f.category === item.category)
      && (!item.codeLocation || JSON.stringify(f.code_location) === JSON.stringify(item.codeLocation));
    const expected = displayed.map((f) => {
      const candidates = items.filter((item) => compatible(f, item));
      const only = candidates[0];
      return only && candidates.length === 1 && displayed.filter((other) => compatible(other, only)).length === 1 ? only : undefined;
    });
    expect(matchReviewFindingItems(displayed, items)).toEqual(expected);
  }));
});
