import { forgeReferenceLabel, parseForgeReferenceUrl } from "../../packages/shared/src/contracts/forge-references";
import type { Review } from "./dashboard";

export type ReviewLink = Pick<Review, "provider" | "org" | "repo" | "number">;
export type OpenReview = (key: ReviewLink, url: string, trigger: HTMLButtonElement) => void;

// A path can suggest a review to look up. It cannot choose the owner or
// authorize a forge request. Only the selected thread's owner can do that.
export function forgeLink(url: URL) {
  const ref = parseForgeReferenceUrl(url.href);
  if (ref) {
    const label = forgeReferenceLabel(ref, true);
    const review = ref.pathKind === "pull_request"
      ? { provider: ref.host, org: ref.owner, repo: ref.repo, number: ref.number }
      : undefined;
    return { label, review };
  }
  // GitLab numbers merge requests separately from issues.
  if (url.origin !== "https://gitlab.com") return;
  const match = /^\/([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*)\/([a-z0-9_.-]+)\/-\/merge_requests\/([1-9]\d*)(?:\/|$)/i.exec(url.pathname);
  if (!match || !Number.isSafeInteger(Number(match[3]))) return;
  const [, org, repo, id] = match;
  return {
    label: org + "/" + repo + "!" + id,
    review: { provider: url.host, org, repo, number: Number(id) },
  };
}
