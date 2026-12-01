import type { AppServerReviewFinding } from "@pwragent/shared/contracts/normalized-app-server";
import { reviewTextExcerpt, THREAD_REVIEW_TEXT_LIMITS, type ThreadReviewItem } from "@pwragent/shared/contracts/thread-reviews";

/** A replay can validate different rows than the owner that recorded these IDs.
 * Expose an action only for a unique match on both sides of the comparison. */
export function matchReviewFindingItems(findings: AppServerReviewFinding[], items: ThreadReviewItem[]) {
  // Older and explicitly recorded items can carry only a title.
  const located = items.every((item) => item.codeLocation !== undefined);
  function key(title: string, location?: AppServerReviewFinding["code_location"]): string {
    return located && location
      ? JSON.stringify([title, location.absolute_file_path, location.line_range.start, location.line_range.end])
      : title;
  }

  const stored = new Map<string, ThreadReviewItem | undefined>();
  for (const item of items) {
    const id = key(item.title, item.codeLocation);
    stored.set(id, stored.has(id) ? undefined : item);
  }
  const seen = new Set<string>();
  const keys = findings.map((finding) => {
    const id = key(reviewTextExcerpt(finding.title, THREAD_REVIEW_TEXT_LIMITS.title), finding.code_location);
    if (seen.has(id)) stored.delete(id);
    seen.add(id);
    return id;
  });
  return findings.map((finding, index) => {
    const item = stored.get(keys[index]!);
    if (!item || (item.body !== undefined && item.body !== reviewTextExcerpt(finding.body, THREAD_REVIEW_TEXT_LIMITS.body))
      || (item.priority !== undefined && item.priority !== finding.priority)
      || (item.category !== undefined && item.category !== finding.category)) return undefined;
    const location = item.codeLocation;
    if (!located && location && (location.absolute_file_path !== finding.code_location.absolute_file_path
      || location.line_range.start !== finding.code_location.line_range.start
      || location.line_range.end !== finding.code_location.line_range.end)) return undefined;
    return item;
  });
}
