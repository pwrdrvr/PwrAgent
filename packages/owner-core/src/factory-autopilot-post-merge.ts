import type { FactoryRun } from "@pwragent/shared/factory-autopilot";

export interface MainBranchCommit {
  oid: string;
  subject: string;
  body?: string;
  committedAt?: number;
}

export interface RevertMatchResult {
  matched: boolean;
  reason?: "merge_commit_oid" | "head_commit_oid" | "revert_pr_number";
}

export interface ManagedReviewRevertEvalItem {
  id: string;
  title: string;
  body: string;
  priority: 1;
}

export interface ManagedReviewRevertEvalCase {
  id: string;
  pr: number;
  backend: "codex";
  bucket: "factory-revert";
  survivability: "PERM_PR_ANCESTOR";
  remotePrHeadCommit: string;
  revertCommit: string;
  mergeCommit?: string;
  baseline: {
    reviewerBackend: "codex";
    reviewerModel: null;
    reviewerEffort: null;
    reviewMode: "managed";
    prNumber: number;
    prUrl: string;
    prTitle: string;
    branch: string;
    baseBranch: "main";
    baseCommit: string;
    headCommit: string;
    diffFiles: number;
    diffAdds: number;
    diffDels: number;
    counts: {
      total: number;
      addressed: number;
      deferred: number;
      declined: number;
      open: number;
    };
    items: ManagedReviewRevertEvalItem[];
  };
}

export interface ManagedReviewRevertCohort {
  schemaVersion: 1;
  name: "factory-reverts";
  split: "dev";
  blind: false;
  repository: string;
  description: string;
  createdAt: string;
  caseCount: number;
  cases: ManagedReviewRevertEvalCase[];
}

/**
 * Formats the requester notification sent after a Factory Autopilot PR merges.
 */
export function buildRequesterMergeNotice(
  run: Pick<FactoryRun, "referenceLabel" | "title" | "prNumber" | "prUrl" | "repository" | "source" | "postMerge">,
): string {
  const prLabel = run.prNumber ? `#${run.prNumber}` : run.referenceLabel;
  const sourceRef = run.source.kind === "issue" ? ` (${run.source.referenceLabel})` : "";
  const commit = run.postMerge?.mergeCommitOid ? ` at ${run.postMerge.mergeCommitOid.slice(0, 7)}` : "";
  const link = run.prUrl ? ` — ${run.prUrl}` : "";
  return `Merged ${prLabel}${sourceRef}: ${run.title}${commit}${link}`;
}

/**
 * Formats a single markdown changelog bullet for a merged Factory run.
 */
export function formatChangelogEntry(
  run: Pick<FactoryRun, "title" | "prNumber" | "prUrl" | "referenceLabel">,
): string {
  const cleanTitle = run.title.replace(/\s+/g, " ").trim();
  if (run.prNumber && run.prUrl) {
    return `- ${cleanTitle} ([#${run.prNumber}](${run.prUrl}))`;
  }
  if (run.prNumber) {
    return `- ${cleanTitle} (#${run.prNumber})`;
  }
  return `- ${cleanTitle} (${run.referenceLabel})`;
}

/**
 * Idempotently appends a changelog bullet under `## Unreleased`.
 * If the PR number (or exact entry) already exists in the file, returns
 * `changed: false` and leaves the changelog untouched.
 */
export function appendChangelogEntryIdempotently(
  existingContent: string,
  entry: string,
  prNumber?: number,
): { content: string; changed: boolean } {
  const normalizedEntry = entry.trim();
  if (!normalizedEntry) return { content: existingContent, changed: false };
  if (existingContent.includes(normalizedEntry)) {
    return { content: existingContent, changed: false };
  }
  if (prNumber !== undefined) {
    const prPattern = new RegExp(`(?:#${prNumber}(?![0-9]))`);
    if (prPattern.test(existingContent)) {
      return { content: existingContent, changed: false };
    }
  }

  const lines = existingContent.length > 0 ? existingContent.split("\n") : ["# Changelog", "", "## Unreleased", ""];
  const unreleasedIndex = lines.findIndex((line) => /^##\s+Unreleased\b/i.test(line.trim()));

  if (unreleasedIndex === -1) {
    const headingIndex = lines.findIndex((line) => line.trim().startsWith("# "));
    const insertAt = headingIndex >= 0 ? headingIndex + 1 : 0;
    const block = ["", "## Unreleased", "", normalizedEntry];
    lines.splice(insertAt, 0, ...block);
    const out = `${lines.join("\n").replace(/\n*$/, "")}\n`;
    return { content: out, changed: true };
  }

  // Insert right after the `## Unreleased` heading (and any single blank line).
  let insertAt = unreleasedIndex + 1;
  while (insertAt < lines.length && lines[insertAt]?.trim() === "") {
    insertAt += 1;
  }
  lines.splice(insertAt, 0, normalizedEntry);
  const out = `${lines.join("\n").replace(/\n*$/, "")}\n`;
  return { content: out, changed: true };
}

export interface MainBranchRevertMatch {
  commit: MainBranchCommit;
  match: RevertMatchResult;
}

export interface MainBranchRevertIndex {
  findRevertForRun(
    run: Pick<FactoryRun, "prNumber" | "headOid" | "postMerge">,
  ): MainBranchRevertMatch | undefined;
}

const REVERT_OID_PATTERN = /this reverts commit\s+([0-9a-f]{7,40})/gi;
const REVERT_SUBJECT_PR_PATTERN = /#([1-9][0-9]*|0)(?![0-9])/g;

/**
 * Pre-indexes a batch of default-branch commits once in O(C) so matching R
 * merged runs takes O(C + R) instead of scanning every commit body R * C times.
 * Preserves the exact commit order and match-reason precedence of
 * `detectRevertCommitOnMain`.
 */
export function createMainBranchRevertIndex(
  commits: readonly MainBranchCommit[],
): MainBranchRevertIndex {
  const byOidPrefix = new Map<string, Array<{ index: number; commit: MainBranchCommit; ref: string }>>();
  const allOidEntries: Array<{ index: number; commit: MainBranchCommit; ref: string }> = [];
  const byPrNumber = new Map<number, { index: number; commit: MainBranchCommit }>();

  for (let index = 0; index < commits.length; index++) {
    const commit = commits[index]!;
    const subject = commit.subject.trim();
    const fullText = `${subject}\n${commit.body ?? ""}`;
    REVERT_OID_PATTERN.lastIndex = 0;
    let oidMatch: RegExpExecArray | null;
    while ((oidMatch = REVERT_OID_PATTERN.exec(fullText)) !== null) {
      const ref = oidMatch[1]?.toLowerCase();
      if (!ref) continue;
      const entry = { index, commit, ref };
      allOidEntries.push(entry);
      const prefix = ref.slice(0, 7);
      const bucket = byOidPrefix.get(prefix);
      if (bucket) bucket.push(entry);
      else byOidPrefix.set(prefix, [entry]);
    }

    if (/^revert\b/i.test(subject)) {
      REVERT_SUBJECT_PR_PATTERN.lastIndex = 0;
      let prMatch: RegExpExecArray | null;
      while ((prMatch = REVERT_SUBJECT_PR_PATTERN.exec(subject)) !== null) {
        const prNumber = Number(prMatch[1]);
        if (Number.isSafeInteger(prNumber) && !byPrNumber.has(prNumber)) {
          byPrNumber.set(prNumber, { index, commit });
        }
      }
    }
  }

  const findEarliestOidMatch = (oid: string | undefined): { index: number; commit: MainBranchCommit } | undefined => {
    const normalized = oid?.toLowerCase();
    if (!normalized) return undefined;
    const candidates = normalized.length >= 7 ? byOidPrefix.get(normalized.slice(0, 7)) : allOidEntries;
    if (!candidates) return undefined;
    for (const entry of candidates) {
      if (normalized.startsWith(entry.ref) || entry.ref.startsWith(normalized)) {
        return { index: entry.index, commit: entry.commit };
      }
    }
    return undefined;
  };

  return {
    findRevertForRun(run) {
      let best: { index: number; commit: MainBranchCommit; reason: NonNullable<RevertMatchResult["reason"]> } | undefined;
      const consider = (
        candidate: { index: number; commit: MainBranchCommit } | undefined,
        reason: NonNullable<RevertMatchResult["reason"]>,
      ) => {
        if (!candidate) return;
        // Strict `<` preserves reason precedence (merge_commit_oid > head_commit_oid > revert_pr_number)
        // when the same commit matches by multiple rules.
        if (!best || candidate.index < best.index) {
          best = { ...candidate, reason };
        }
      };

      consider(findEarliestOidMatch(run.postMerge?.mergeCommitOid), "merge_commit_oid");
      consider(findEarliestOidMatch(run.headOid), "head_commit_oid");
      if (run.prNumber !== undefined) {
        consider(byPrNumber.get(run.prNumber), "revert_pr_number");
      }

      return best
        ? { commit: best.commit, match: { matched: true, reason: best.reason } }
        : undefined;
    },
  };
}

/**
 * Checks whether a commit on the default branch reverts a merged Factory run.
 * Matches explicit `This reverts commit <oid>` lines (merge or head commit) or
 * a `Revert "..." (#<prNumber>)` subject referencing the PR number.
 */
export function detectRevertCommitOnMain(
  commit: MainBranchCommit,
  run: Pick<FactoryRun, "prNumber" | "headOid" | "postMerge">,
): RevertMatchResult {
  const subject = commit.subject.trim();
  const fullText = `${subject}\n${commit.body ?? ""}`;
  const revertRefs: string[] = [];
  const pattern = /this reverts commit\s+([0-9a-f]{7,40})/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(fullText)) !== null) {
    if (match[1]) revertRefs.push(match[1].toLowerCase());
  }

  const mergeOid = run.postMerge?.mergeCommitOid?.toLowerCase();
  if (mergeOid && revertRefs.some((ref) => mergeOid.startsWith(ref) || ref.startsWith(mergeOid))) {
    return { matched: true, reason: "merge_commit_oid" };
  }

  const headOid = run.headOid?.toLowerCase();
  if (headOid && revertRefs.some((ref) => headOid.startsWith(ref) || ref.startsWith(headOid))) {
    return { matched: true, reason: "head_commit_oid" };
  }

  if (run.prNumber !== undefined && /^revert\b/i.test(subject)) {
    const prPattern = new RegExp(`(?:#${run.prNumber}(?![0-9]))`);
    if (prPattern.test(subject)) {
      return { matched: true, reason: "revert_pr_number" };
    }
  }

  return { matched: false };
}

/**
 * Builds a pinned managed-review eval case compatible with
 * `evals/managed-review/cohorts/*.json` (schemaVersion 1) so every reverted
 * Factory Autopilot PR becomes a regression test for the code reviewer.
 */
export function buildManagedReviewRevertEvalCase(
  run: Pick<
    FactoryRun,
    "prNumber" | "prUrl" | "title" | "headOid" | "baseOid" | "changedFiles" | "postMerge"
  >,
  revert: MainBranchCommit,
): ManagedReviewRevertEvalCase {
  const prNumber = run.prNumber ?? 0;
  const shortRevert = revert.oid.slice(0, 7);
  const headCommit = run.headOid ?? "";
  const baseCommit = run.baseOid ?? "";
  const bodyLines = [
    `Pull request #${prNumber} ("${run.title}") was reverted on main by commit ${revert.oid}.`,
    `Revert subject: ${revert.subject.trim()}`,
  ];
  if (revert.body?.trim()) {
    bodyLines.push(`Revert details: ${revert.body.trim()}`);
  }
  bodyLines.push("Managed review should catch the regression that triggered this revert before merge.");

  return {
    id: `pr${prNumber}-revert-${shortRevert}`,
    pr: prNumber,
    backend: "codex",
    bucket: "factory-revert",
    survivability: "PERM_PR_ANCESTOR",
    remotePrHeadCommit: headCommit,
    revertCommit: revert.oid,
    mergeCommit: run.postMerge?.mergeCommitOid,
    baseline: {
      reviewerBackend: "codex",
      reviewerModel: null,
      reviewerEffort: null,
      reviewMode: "managed",
      prNumber,
      prUrl: run.prUrl ?? "",
      prTitle: run.title,
      branch: "",
      baseBranch: "main",
      baseCommit,
      headCommit,
      diffFiles: run.changedFiles.length,
      diffAdds: 0,
      diffDels: 0,
      counts: {
        total: 1,
        addressed: 0,
        deferred: 0,
        declined: 0,
        open: 1,
      },
      items: [{
        id: `revert:${revert.oid}`,
        title: `Regression reverted on main: ${revert.subject.trim()}`,
        body: bodyLines.join("\n"),
        priority: 1,
      }],
    },
  };
}

/**
 * Idempotently upserts a revert eval case into a `factory-reverts` cohort JSON.
 */
export function upsertRevertEvalCohort(
  existingJson: string | undefined,
  evalCase: ManagedReviewRevertEvalCase,
  repository: string,
  nowIso: string,
): { cohort: ManagedReviewRevertCohort; changed: boolean } {
  let cohort: ManagedReviewRevertCohort;
  if (existingJson && existingJson.trim().length > 0) {
    const parsed = JSON.parse(existingJson) as Partial<ManagedReviewRevertCohort>;
    const existingCases = Array.isArray(parsed.cases) ? parsed.cases : [];
    cohort = {
      schemaVersion: 1,
      name: "factory-reverts",
      split: "dev",
      blind: false,
      repository: parsed.repository || repository,
      description: parsed.description
        || "Factory Autopilot reverted pull requests automatically captured for managed review regression benchmarks.",
      createdAt: parsed.createdAt || nowIso,
      caseCount: existingCases.length,
      cases: [...existingCases],
    };
  } else {
    cohort = {
      schemaVersion: 1,
      name: "factory-reverts",
      split: "dev",
      blind: false,
      repository,
      description: "Factory Autopilot reverted pull requests automatically captured for managed review regression benchmarks.",
      createdAt: nowIso,
      caseCount: 0,
      cases: [],
    };
  }

  if (cohort.cases.some((entry) => entry.id === evalCase.id)) {
    return { cohort, changed: false };
  }

  const nextCases = [...cohort.cases, evalCase];
  return {
    cohort: {
      ...cohort,
      caseCount: nextCases.length,
      cases: nextCases,
    },
    changed: true,
  };
}
