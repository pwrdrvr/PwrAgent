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
