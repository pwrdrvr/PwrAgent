import type { FactoryReviewComment, FactoryRun } from "@pwragent/shared/factory-autopilot";
import { resolveReviewDiffScope } from "./factory-review-triage";

export interface FactoryReviewFindingInput {
  key?: string;
  path?: string;
  line?: number;
  severity: "blocker" | "important" | "nit";
  summary: string;
}

export interface NormalizedFactoryReviewFinding {
  key: string;
  path?: string;
  line?: number;
  severity: "blocker" | "important" | "nit";
  summary: string;
}

/**
 * Produces a stable canonical key for a review finding so Autopilot never
 * posts or re-dispatches the same finding twice across review rounds.
 */
export function canonicalFindingKey(finding: FactoryReviewFindingInput): string {
  if (finding.key && finding.key.trim().length > 0) {
    return finding.key.trim().toLowerCase();
  }
  const normPath = (finding.path ?? "").replaceAll("\\", "/").replace(/^\.\//, "").trim().toLowerCase();
  const lineBucket = typeof finding.line === "number" && Number.isFinite(finding.line)
    ? String(Math.floor(Math.max(0, finding.line) / 5) * 5)
    : "0";
  const summarySlug = finding.summary
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${normPath}:${lineBucket}:${summarySlug}`;
}

/**
 * Removes findings that were already posted in an earlier round or duplicated
 * within the same round.
 */
export function deduplicateReviewFindings(
  findings: readonly FactoryReviewFindingInput[],
  alreadyPostedKeys: readonly string[],
): { fresh: NormalizedFactoryReviewFinding[]; allPostedKeys: string[] } {
  const seen = new Set(alreadyPostedKeys.map((key) => key.trim().toLowerCase()).filter(Boolean));
  const fresh: NormalizedFactoryReviewFinding[] = [];
  for (const finding of findings) {
    const key = canonicalFindingKey(finding);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push({
      key,
      path: finding.path,
      line: finding.line,
      severity: finding.severity,
      summary: finding.summary.trim(),
    });
  }
  return { fresh, allPostedKeys: [...seen] };
}

/**
 * Builds the deterministic undo note attached to every Steward push.
 */
export function buildStewardUndoNote(headOid: string, prNumber?: number): string {
  const shortSha = headOid.trim().slice(0, 7) || "HEAD";
  return prNumber !== undefined
    ? `git revert ${shortSha} (PR #${prNumber})`
    : `git revert ${shortSha}`;
}

export interface ManagedReviewRoundScope {
  round: number;
  maxRounds: number;
  diffScope: "full_diff" | "new_diff";
  triageScope: "first_review" | "delta" | "full_fallback";
  baseCommitOid?: string;
  headCommitOid: string;
  skipFindingKeys: string[];
  instructions: string;
}

/**
 * Computes the diff range and instructions for a pinned managed review round.
 * Round 1 reviews the full PR diff; later rounds inspect only the new diff
 * since the previous reviewed head (when configured AND proven to be a true Git
 * ancestor of `headCommitOid`) and skip posted findings. A rebase or force-push
 * where `lastReviewedHeadOid` is not an ancestor ALWAYS falls back to `full_diff`.
 */
export function buildManagedReviewScope(
  run: Pick<FactoryRun, "baseOid" | "policy" | "review" | "prNumber">,
  headCommitOid: string,
  round: number,
  options?: { lastReviewedIsAncestor?: boolean; commitsSinceLastReview?: number },
): ManagedReviewRoundScope {
  const previousHead = run.review.lastReviewedHeadOid;
  const resolved = round > 1
    ? resolveReviewDiffScope({
      headOid: headCommitOid,
      baseOid: run.baseOid,
      lastReviewedHeadOid: previousHead,
      // When callers do not pass an ancestry check, preserve legacy round>1 behavior
      // only if `options` is omitted; explicit `false` or `undefined` inside `options`
      // always falls back to full diff.
      lastReviewedIsAncestor: options ? options.lastReviewedIsAncestor : true,
      laterRounds: run.policy.review.laterRounds,
      commitsSinceLastReview: options?.commitsSinceLastReview,
    })
    : resolveReviewDiffScope({
      headOid: headCommitOid,
      baseOid: run.baseOid,
      laterRounds: "full_diff",
    });

  const useNewDiff = resolved.diffScope === "new_diff";
  const diffScope = resolved.diffScope;
  const baseCommitOid = resolved.rangeFrom;
  const skipFindingKeys = [...run.review.postedFindingKeys];

  const lines: string[] = [
    `Factory Autopilot pinned managed review — round ${round} of ${run.review.maxRounds}.`,
    useNewDiff && baseCommitOid
      ? `Inspect ONLY the new diff (${baseCommitOid.slice(0, 7)}..${headCommitOid.slice(0, 7)}) since the last reviewed commit.`
      : resolved.scope === "full_fallback" && previousHead
        ? `Previous reviewed head ${previousHead.slice(0, 7)} is no longer an ancestor of ${headCommitOid.slice(0, 7)}; inspect the FULL PR diff at head ${headCommitOid.slice(0, 7)}.`
        : `Inspect the full PR diff at head ${headCommitOid.slice(0, 7)}.`,
  ];
  if (skipFindingKeys.length > 0) {
    lines.push(
      `Never repeat previously posted findings (${skipFindingKeys.slice(-24).join(", ")}).`,
    );
  }
  lines.push("Report only concrete blockers or important correctness/security issues.");

  return {
    round,
    maxRounds: run.review.maxRounds,
    diffScope,
    triageScope: resolved.scope,
    baseCommitOid,
    headCommitOid,
    skipFindingKeys,
    instructions: lines.join("\n"),
  };
}

/**
 * Builds the bounded Steward auto-fix prompt for unresolved review findings
 * and review comments from people and bots.
 */
export function buildStewardAutoFixPrompt(input: {
  run: Pick<FactoryRun, "prNumber" | "title" | "review">;
  headOid: string;
  round: number;
  findings: readonly NormalizedFactoryReviewFinding[];
  comments: readonly FactoryReviewComment[];
}): string {
  const sections: string[] = [
    `Factory Autopilot Steward — auto-fix round ${input.round} of ${input.run.review.maxRounds} for ${input.run.prNumber ? `PR #${input.run.prNumber}` : input.run.title} (head ${input.headOid.slice(0, 7)}).`,
  ];

  if (input.findings.length > 0) {
    const ordered = [...input.findings].sort((left, right) => severityOrder(left.severity) - severityOrder(right.severity));
    sections.push("Managed review findings to address:");
    for (const finding of ordered.slice(0, 15)) {
      const loc = finding.path ? ` (${finding.path}${finding.line ? `:${finding.line}` : ""})` : "";
      sections.push(`- [${finding.severity}]${loc} ${finding.summary}`);
    }
  }

  if (input.comments.length > 0) {
    sections.push("Review comments from people and bots to answer and fix where valid:");
    for (const comment of input.comments.slice(0, 15)) {
      const loc = comment.path ? ` (${comment.path}${comment.line ? `:${comment.line}` : ""})` : "";
      const body = comment.body.replace(/\s+/g, " ").trim().slice(0, 280);
      sections.push(`- [${comment.authorKind}:${comment.author}]${loc} ${body}`);
    }
  }

  sections.push(
    "Instructions:",
    "1. Fix each valid blocker, important finding, and review comment cleanly with targeted tests.",
    "2. Reply concisely to each addressed or declined human/bot review comment.",
    "3. Commit and push to the PR branch without force-pushing, and include the exact `git revert <sha>` undo command in your summary.",
  );

  return sections.join("\n");
}

function severityOrder(severity: "blocker" | "important" | "nit"): number {
  switch (severity) {
    case "blocker": return 0;
    case "important": return 1;
    case "nit": return 2;
  }
}
