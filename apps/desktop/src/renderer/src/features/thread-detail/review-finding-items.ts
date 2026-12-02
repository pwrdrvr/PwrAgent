import type { AppServerReviewFinding } from "@pwragent/shared/contracts/normalized-app-server";
import { reviewTextExcerpt, THREAD_REVIEW_TEXT_LIMITS, type ThreadReviewItem } from "@pwragent/shared/contracts/thread-reviews";

type Evidence = Pick<ThreadReviewItem, "title" | "body" | "priority" | "category" | "codeLocation">;

function key(row: Evidence, storedShape: Evidence): string {
  const location = storedShape.codeLocation && row.codeLocation;
  return JSON.stringify([
    row.title, storedShape.body !== undefined ? row.body : null,
    storedShape.priority !== undefined ? row.priority : null, storedShape.category !== undefined ? row.category : null,
    location?.absolute_file_path, location?.line_range.start, location?.line_range.end,
  ]);
}

/** Match only when the evidence identifies one item in both directions.
 * There are at most sixteen combinations of the four optional stored fields. */
export function matchReviewFindingItems(findings: AppServerReviewFinding[], items: ThreadReviewItem[]) {
  if (!items.length) return findings.map(() => undefined);
  const groups = new Map<string, { shape: Evidence; index: Map<string, ThreadReviewItem | null> }>();
  for (const item of items) {
    const shape = [item.body, item.priority, item.category, item.codeLocation].map((field) => field !== undefined).join(",");
    let group = groups.get(shape);
    if (!group) {
      group = { shape: item, index: new Map() };
      groups.set(shape, group);
    }
    const id = key(item, item);
    group.index.set(id, group.index.has(id) ? null : item);
  }

  const seen = new Set<ThreadReviewItem>();
  const ambiguous = new Set<ThreadReviewItem>();
  const candidates = findings.map((finding) => {
    const row = {
      title: reviewTextExcerpt(finding.title, THREAD_REVIEW_TEXT_LIMITS.title),
      body: reviewTextExcerpt(finding.body, THREAD_REVIEW_TEXT_LIMITS.body),
      priority: finding.priority, category: finding.category, codeLocation: finding.code_location,
    };
    let candidate: ThreadReviewItem | null | undefined;
    for (const group of groups.values()) {
      const match = group.index.get(key(row, group.shape));
      if (match === undefined) continue;
      if (match) {
        if (seen.has(match)) ambiguous.add(match);
        seen.add(match);
      }
      candidate = candidate === undefined ? match : null;
    }
    return candidate;
  });
  return candidates.map((item) => item && !ambiguous.has(item) ? item : undefined);
}
