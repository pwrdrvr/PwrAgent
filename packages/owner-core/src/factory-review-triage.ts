import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import {
  FACTORY_REVIEW_COMMIT_LEDGER_LIMIT,
  FACTORY_REVIEW_HUNK_CATEGORIES,
  FACTORY_REVIEW_MAX_FILES_PER_BATCH,
  FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH,
  FACTORY_REVIEW_MAX_HUNKS_PER_UNIT_SPLIT,
  resolveEffectiveReviewPolicy,
  type FactoryReviewBatchRoute,
  type FactoryReviewClaims,
  type FactoryReviewCommitLedgerEntry,
  type FactoryReviewHunkCategory,
  type FactoryReviewTriageBatch,
  type FactoryReviewTriageFinding,
  type FactoryReviewTriageProvider,
  type FactoryReviewTriageScope,
  type FactoryReviewTriageSnapshot,
  type FactoryReviewTriageVerdict,
} from "@pwragent/shared/factory-review-triage";
import { matchAlwaysHumanPaths } from "./factory-policy";

export interface ReviewDiffScopeResolution {
  scope: FactoryReviewTriageScope;
  diffScope: "full_diff" | "new_diff";
  headOid: string;
  baseOid?: string;
  lastReviewedHeadOid?: string;
  rangeFrom?: string;
  rangeTo: string;
  commitCount: number;
  fallbackReason?: string;
}

/**
 * Resolves whether a review inspects a commit delta (`lastReviewedHeadOid..headOid`)
 * or must fall back to the full PR diff.
 *
 * Hard safety invariant:
 * - Whenever `lastReviewedHeadOid` is present and differs from `headOid` (and
 *   `laterRounds === "new_diff"`), `lastReviewedIsAncestor` MUST be strictly `true`
 *   to use a delta scope. A rebase or force-push (`false` or `undefined`) ALWAYS
 *   falls back to `full_fallback` over the full PR diff, regardless of commit count.
 */
export function resolveReviewDiffScope(input: {
  headOid: string;
  baseOid?: string;
  lastReviewedHeadOid?: string;
  lastReviewedIsAncestor?: boolean;
  laterRounds: "new_diff" | "full_diff";
  commitsSinceLastReview?: number;
  totalPrCommits?: number;
}): ReviewDiffScopeResolution {
  const headOid = input.headOid.trim().toLowerCase();
  const baseOid = input.baseOid?.trim().toLowerCase() || undefined;
  const lastReviewedHeadOid = input.lastReviewedHeadOid?.trim().toLowerCase() || undefined;
  const totalCommits = Math.max(1, Math.floor(input.totalPrCommits ?? 1));

  if (!lastReviewedHeadOid || lastReviewedHeadOid === headOid) {
    return {
      scope: "first_review",
      diffScope: "full_diff",
      headOid,
      baseOid,
      rangeFrom: baseOid,
      rangeTo: headOid,
      commitCount: totalCommits,
    };
  }

  if (input.laterRounds === "full_diff") {
    return {
      scope: "first_review",
      diffScope: "full_diff",
      headOid,
      baseOid,
      lastReviewedHeadOid,
      rangeFrom: baseOid,
      rangeTo: headOid,
      commitCount: totalCommits,
    };
  }

  if (input.lastReviewedIsAncestor !== true) {
    return {
      scope: "full_fallback",
      diffScope: "full_diff",
      headOid,
      baseOid,
      lastReviewedHeadOid,
      rangeFrom: baseOid,
      rangeTo: headOid,
      commitCount: totalCommits,
      fallbackReason: `${lastReviewedHeadOid.slice(0, 7)} is not an ancestor of ${headOid.slice(0, 7)}`,
    };
  }

  const deltaCommits = Math.max(1, Math.floor(input.commitsSinceLastReview ?? 1));
  return {
    scope: "delta",
    diffScope: "new_diff",
    headOid,
    baseOid,
    lastReviewedHeadOid,
    rangeFrom: lastReviewedHeadOid,
    rangeTo: headOid,
    commitCount: deltaCommits,
  };
}

export interface FactoryDiffUnit {
  id: string;
  path: string;
  header: string;
  diff: string;
  additions: number;
  deletions: number;
  kind: "hunk" | "file";
}

export interface ParsedUnifiedDiffUnits {
  unitMode: "hunks" | "files";
  units: FactoryDiffUnit[];
  rawHunkCount: number;
  files: string[];
}

const MAX_HUNK_DIFF_CHARS = 4_000;
const MAX_FILE_DIFF_CHARS = 6_000;

/**
 * Splits a unified Git diff into numbered hunk units. Past 60 hunks
 * (`FACTORY_REVIEW_MAX_HUNKS_PER_UNIT_SPLIT`), collapses automatically to one
 * unit per file so Tier-1 calls stay bounded.
 */
export function parseUnifiedDiffToUnits(
  diffText: string,
  maxHunks = FACTORY_REVIEW_MAX_HUNKS_PER_UNIT_SPLIT,
): ParsedUnifiedDiffUnits {
  if (!diffText.trim()) {
    return { unitMode: "hunks", units: [], rawHunkCount: 0, files: [] };
  }

  const fileBlocks = splitDiffByFile(diffText, maxHunks);
  const files: string[] = [];
  let rawHunkCount = 0;
  for (const block of fileBlocks) {
    if (!block.path) continue;
    files.push(block.path);
    rawHunkCount += Math.max(1, block.hunkCount);
  }

  const unitMode: "hunks" | "files" = rawHunkCount > maxHunks ? "files" : "hunks";
  const units: FactoryDiffUnit[] = [];

  for (const block of fileBlocks) {
    if (!block.path) continue;
    if (unitMode === "files") {
      units.push({
        id: `file-${units.length + 1}`,
        path: block.path,
        header: block.header,
        diff: block.rawDiff,
        additions: block.additions,
        deletions: block.deletions,
        kind: "file",
      });
      continue;
    }

    if (block.hunks.length === 0) {
      units.push({
        id: `hunk-${units.length + 1}`,
        path: block.path,
        header: block.header,
        diff: block.rawDiff,
        additions: 0,
        deletions: 0,
        kind: "hunk",
      });
      continue;
    }

    for (const hunk of block.hunks) {
      units.push({
        id: `hunk-${units.length + 1}`,
        path: block.path,
        header: hunk.header,
        diff: hunk.diff,
        additions: hunk.additions,
        deletions: hunk.deletions,
        kind: "hunk",
      });
    }
  }

  return {
    unitMode,
    units,
    rawHunkCount,
    files: dedupeStrings(files),
  };
}

interface ParsedFileDiffBlock {
  path: string;
  header: string;
  rawDiff: string;
  additions: number;
  deletions: number;
  hunkCount: number;
  hunks: Array<{ header: string; diff: string; additions: number; deletions: number }>;
}

function splitDiffByFile(diffText: string, maxHunks: number): ParsedFileDiffBlock[] {
  const lines = diffText.split(/\r?\n/);
  const blocks: ParsedFileDiffBlock[] = [];
  let totalHunksSeen = 0;
  let currentPath = "";
  let currentHeader = "";
  let currentLines: string[] = [];
  let currentChars = 0;
  let currentAdditions = 0;
  let currentDeletions = 0;
  let currentHunkCount = 0;
  let currentHunks: ParsedFileDiffBlock["hunks"] = [];
  let activeHunk:
    | { header: string; lines: string[]; chars: number; additions: number; deletions: number }
    | undefined;

  const pushBoundedLine = (target: string[], currentLen: number, line: string, limit: number): number => {
    if (currentLen >= limit) return currentLen;
    target.push(line);
    return currentLen + line.length + 1;
  };

  const flushHunk = () => {
    if (!activeHunk) return;
    currentHunkCount += 1;
    totalHunksSeen += 1;
    currentAdditions += activeHunk.additions;
    currentDeletions += activeHunk.deletions;
    // Once totalHunksSeen exceeds maxHunks, parseUnifiedDiffToUnits will emit
    // per-file units, so skip allocating individual hunk strings.
    if (totalHunksSeen <= maxHunks) {
      currentHunks.push({
        header: activeHunk.header,
        diff: activeHunk.lines.join("\n").slice(0, MAX_HUNK_DIFF_CHARS),
        additions: activeHunk.additions,
        deletions: activeHunk.deletions,
      });
    }
    activeHunk = undefined;
  };

  const flushFile = () => {
    flushHunk();
    if (!currentPath) return;
    if (currentHunkCount === 0) {
      totalHunksSeen += 1;
    }
    blocks.push({
      path: currentPath,
      header: currentHeader,
      rawDiff: currentLines.join("\n").slice(0, MAX_FILE_DIFF_CHARS),
      additions: currentAdditions,
      deletions: currentDeletions,
      hunkCount: currentHunkCount,
      hunks: currentHunks,
    });
    currentPath = "";
    currentHeader = "";
    currentLines = [];
    currentChars = 0;
    currentAdditions = 0;
    currentDeletions = 0;
    currentHunkCount = 0;
    currentHunks = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushFile();
      currentHeader = line;
      currentLines = [line];
      currentChars = line.length + 1;
      currentPath = extractDiffGitPath(line);
      continue;
    }
    if (line.startsWith("+++ b/")) {
      const candidate = normalizePath(line.slice("+++ b/".length));
      if (candidate) currentPath = candidate;
      currentChars = pushBoundedLine(currentLines, currentChars, line, MAX_FILE_DIFF_CHARS);
      continue;
    }
    if (line.startsWith("--- a/") && !currentPath) {
      const candidate = normalizePath(line.slice("--- a/".length));
      if (candidate) currentPath = candidate;
      currentChars = pushBoundedLine(currentLines, currentChars, line, MAX_FILE_DIFF_CHARS);
      continue;
    }
    if (line.startsWith("@@ ")) {
      flushHunk();
      activeHunk = {
        header: line,
        lines: totalHunksSeen < maxHunks ? [line] : [],
        chars: line.length + 1,
        additions: 0,
        deletions: 0,
      };
      currentChars = pushBoundedLine(currentLines, currentChars, line, MAX_FILE_DIFF_CHARS);
      continue;
    }
    currentChars = pushBoundedLine(currentLines, currentChars, line, MAX_FILE_DIFF_CHARS);
    if (activeHunk) {
      if (totalHunksSeen < maxHunks) {
        activeHunk.chars = pushBoundedLine(activeHunk.lines, activeHunk.chars, line, MAX_HUNK_DIFF_CHARS);
      }
      if (line.startsWith("+") && !line.startsWith("+++")) activeHunk.additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) activeHunk.deletions += 1;
    }
  }
  flushFile();
  return blocks;
}

function extractDiffGitPath(headerLine: string): string {
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(headerLine);
  if (!match) return "";
  return normalizePath(match[2] || match[1] || "");
}

function normalizePath(raw: string): string {
  return raw.trim().replace(/^"(.*)"$/, "$1").replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * Deterministic category classifier used both as fallback when no small model
 * is available and to validate/ground hunk categories.
 */
export function classifyUnitCategoryHeuristic(
  filePath: string,
  diffText = "",
): FactoryReviewHunkCategory {
  const lower = normalizePath(filePath).toLowerCase();
  const sample = `${lower}\n${diffText.slice(0, 600).toLowerCase()}`;

  if (
    /(?:^|\/)(?:auth|oauth|rbac|acl|permissions?|sessions?|tokens?|keychain|secrets?|crypto|credentials?)(?:\/|[._-]|$)/.test(lower)
    || /\b(?:jwt|oauth|keychain|session_token|access_token|secret_key|password_hash)\b/.test(sample)
  ) {
    return "auth";
  }
  if (
    /(?:^|\/)(?:migrations?|schema|sqlite|postgres|prisma|drizzle|db)(?:\/|[._-]|$)/.test(lower)
    || /\.sql$/.test(lower)
  ) {
    return "database";
  }
  if (
    lower.startsWith(".github/workflows/")
    || lower === ".pwragent/factory.md"
    || lower.startsWith(".pwragent/workflows/")
    || /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|dockerfile|tsconfig[^/]*\.json|oxlint[^/]*\.json|vite\.config\.[^/]+)$/.test(lower)
    || /(?:^|\/)(?:ci|build|scripts)\/.*\.(?:ya?ml|mjs|sh)$/.test(lower)
  ) {
    return "deps/CI";
  }
  if (
    /(?:^|\/)(?:__tests__|e2e|tests?|fixtures?)(?:\/|$)/.test(lower)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(lower)
  ) {
    return "tests";
  }
  if (
    /(?:^|\/)(?:api|ipc|routes?|endpoints?|graphql|openapi|contracts?|webhooks?)(?:\/|[._-]|$)/.test(lower)
  ) {
    return "API";
  }
  if (
    /\.(?:css|scss|less|tsx|jsx|svg)$/.test(lower)
    || /(?:^|\/)(?:renderer|components?|styles?|icons?|ui)(?:\/|$)/.test(lower)
  ) {
    return "UI";
  }
  if (
    /\.(?:md|mdx|txt|rst)$/.test(lower)
    || /(?:^|\/)(?:docs?|changelog|readme|license)(?:\/|[._-]|$)/.test(lower)
  ) {
    return "docs";
  }
  return "logic";
}

/**
 * Extracts structured PR claims deterministically from PR title, body, and files.
 * Used as input context or fallback when no extraction model is configured.
 */
export function extractPrClaimsHeuristic(input: {
  title: string;
  body?: string;
  changedFiles: readonly string[];
}): FactoryReviewClaims {
  const title = input.title.trim() || "Pull request update";
  const body = (input.body ?? "").trim();
  const intentMatch = /(?:^|\n)##?\s*(?:summary|intent|what|goal)\s*\n+([^\n#][^\n]{4,280})/i.exec(body);
  const riskMatch = /(?:^|\n)##?\s*(?:risk|risks|impact|caveats?)\s*\n+([^\n#][^\n]{4,280})/i.exec(body);
  const breakingMatch = /(?:^|\n)##?\s*(?:breaking(?:\s+changes?)?)\s*\n+([^\n#][^\n]{4,240})/i.exec(body);

  const intent = cleanOneLine(intentMatch?.[1] ?? title, 220);
  const statedRisk = cleanOneLine(
    riskMatch?.[1] ?? inferRiskStatement(input.changedFiles),
    220,
  );
  const touchedAreas = summarizeTouchedAreas(input.changedFiles);
  const breakingChanges = breakingMatch?.[1] ? cleanOneLine(breakingMatch[1], 180) : undefined;

  return {
    intent,
    statedRisk,
    touchedAreas,
    ...(breakingChanges ? { breakingChanges } : {}),
  };
}

function inferRiskStatement(files: readonly string[]): string {
  if (files.length === 0) return "Not stated in PR description";
  const categories = new Set(files.map((file) => classifyUnitCategoryHeuristic(file)));
  if (categories.has("auth") || categories.has("database")) {
    return "Touches sensitive auth or database code; requires careful review";
  }
  if (categories.size === 1 && categories.has("docs")) {
    return "Low; documentation only";
  }
  if (categories.size === 1 && categories.has("tests")) {
    return "Low; test changes only";
  }
  return "Not stated in PR description";
}

function summarizeTouchedAreas(files: readonly string[]): string[] {
  const areas = new Set<string>();
  for (const raw of files) {
    const clean = normalizePath(raw);
    if (!clean) continue;
    const parts = clean.split("/");
    if (parts.length >= 2) {
      areas.add(`${parts[0]}/${parts[1]}`);
    } else {
      areas.add(parts[0]!);
    }
    if (areas.size >= 6) break;
  }
  return [...areas];
}

function cleanOneLine(text: string, maxLen: number): string {
  return text.replace(/^[-*]\s+/, "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/**
 * Builds a System One Choice request to tag a diff hunk into one of the 8
 * canonical review categories.
 */
export function buildHunkTagDecisionRequest(unit: FactoryDiffUnit): {
  state: { path: string; header: string; diff: string };
  questions: Record<string, unknown>;
} {
  return {
    state: {
      path: unit.path.slice(0, 300),
      header: unit.header.slice(0, 200),
      diff: unit.diff.slice(0, 2_400),
    },
    questions: {
      category: {
        type: "choice",
        instructions: "Classify this diff hunk into the single best review category.",
        criteria: Object.fromEntries(FACTORY_REVIEW_HUNK_CATEGORIES.map((category) => [category, null])),
      },
    },
  };
}

export interface BatchScoringInput {
  category: FactoryReviewHunkCategory;
  files: readonly string[];
  hunks: number;
  diffExcerpt: string;
  claims: FactoryReviewClaims;
  repoRulesSummary?: string;
  alwaysHumanMatches: readonly string[];
}

/**
 * Builds one parallel System One request judging a category batch against the
 * PR's claims, repo rules (`AGENTS.md`), and category-specific failure modes.
 */
export function buildBatchScoringRequest(input: BatchScoringInput): {
  state: Record<string, unknown>;
  questions: Record<string, unknown>;
} {
  return {
    state: {
      category: input.category,
      files: input.files.slice(0, 30),
      hunks: input.hunks,
      claims: input.claims,
      ...(input.repoRulesSummary ? { repoRules: input.repoRulesSummary.slice(0, 2_000) } : {}),
      ...(input.alwaysHumanMatches.length > 0 ? { protectedPaths: input.alwaysHumanMatches.slice(0, 20) } : {}),
      diff: input.diffExcerpt.slice(0, 6_000),
    },
    questions: {
      general_concern: {
        type: "noul",
        instructions: "This batch contains a credible correctness, concurrency, edge-case, or regression risk that warrants a deep coding-agent review.",
        criteria: { true: "yes", false: "no" },
      },
      claim_drift: {
        type: "noul",
        instructions: "This batch changes behavior outside what the PR claims (unstated side effects, hidden refactors, or risk drift).",
        criteria: { true: "yes", false: "no" },
      },
      overall_risk: {
        type: "noul",
        instructions: "If wrong, this batch could break production users, corrupt data, weaken security, or cause a difficult rollback.",
        criteria: { true: "yes", false: "no" },
      },
      category_concern: {
        type: "noul",
        instructions: categorySpecificQuestion(input.category),
        criteria: { true: "yes", false: "no" },
      },
      repo_rule_violation: {
        type: "noul",
        instructions: "This batch may violate repository rules or architectural boundaries (AGENTS.md, layering, write budgets, or safety invariants).",
        criteria: { true: "yes", false: "no" },
      },
    },
  };
}

function categorySpecificQuestion(category: FactoryReviewHunkCategory): string {
  switch (category) {
    case "auth":
      return "Does this auth/permission/secret change risk privilege escalation, bypass, token leakage, or broken sign-in?";
    case "database":
      return "Does this database/migration change risk data loss, lock contention, excessive write volume, or unsafe rollback?";
    case "API":
      return "Does this API/IPC/contract change break backwards compatibility, skip input validation, or expose untrusted data?";
    case "deps/CI":
      return "Does this workflow/dependency/build change alter release safety, permissions, licensing, or CI reliability?";
    case "UI":
      return "Does this UI change risk layout shift, broken keyboard focus/a11y, missing light/dark theme contrast, or stale state?";
    case "tests":
      return "Do these tests weaken assertions, assert buggy behavior, skip cleanup, or miss the main failure mode?";
    case "docs":
      return "Do these docs contradict shipped behavior or omit a breaking change?";
    case "logic":
      return "Does this core logic change contain unhandled failure states, race conditions, off-by-one bounds, or resource leaks?";
  }
}

export interface BatchScoreCandidate {
  category: FactoryReviewHunkCategory;
  hunks: number;
  files: string[];
  score: number | null;
  concernScore?: number;
  driftScore?: number;
  riskScore?: number;
  categoryConcernScore?: number;
  repoRuleScore?: number;
  note: string;
  skippedInDelta?: boolean;
}

export interface RouteReviewBatchesResult {
  batches: FactoryReviewTriageBatch[];
  agentBatches: FactoryReviewTriageBatch[];
  humanBatches: FactoryReviewTriageBatch[];
  protectedPaths: string[];
  tier2SkippedClean: boolean;
  threshold: number;
  maxAgentBatches: number;
}

/**
 * Pure, deterministic batch router enforcing all PWR-282 safety invariants:
 *
 * 1. Protected (`alwaysHuman`) paths NEVER receive `route: "clear"` or `route: "skip"`,
 *    and NEVER allow `tier2SkippedClean === true` — even when Tier-1 scores are 0.00.
 * 2. Tier-2 agent dispatches (`route === "agent"`) NEVER exceed `maxAgentBatches`
 *    (default 2), picking the highest-scoring non-protected flagged batches first.
 * 3. Clean trivial diffs with zero protected paths and zero flagged batches set
 *    `tier2SkippedClean = true`.
 */
export function routeReviewBatches(input: {
  candidates: readonly BatchScoreCandidate[];
  allChangedFiles: readonly string[];
  policy: FactoryPolicy;
}): RouteReviewBatchesResult {
  const reviewPolicy = resolveEffectiveReviewPolicy(input.policy.review);
  const threshold = reviewPolicy.threshold;
  const concernThreshold = reviewPolicy.concernThreshold;
  const driftThreshold = reviewPolicy.driftThreshold;
  const maxAgentBatches = reviewPolicy.maxAgentBatches;

  const allFiles = dedupeStrings([
    ...input.allChangedFiles,
    ...input.candidates.flatMap((candidate) => candidate.files),
  ]);
  const protectedPaths = dedupeStrings(matchAlwaysHumanPaths(allFiles, input.policy));
  const protectedSet = new Set(protectedPaths);

  interface EvaluatedCandidate {
    candidate: BatchScoreCandidate;
    alwaysHumanMatches: string[];
    compositeScore: number | null;
    exceedsThreshold: boolean;
  }

  const evaluated: EvaluatedCandidate[] = input.candidates.map((candidate) => {
    const matches = dedupeStrings(candidate.files).filter((file) => protectedSet.has(file));
    if (candidate.skippedInDelta && matches.length === 0) {
      return {
        candidate,
        alwaysHumanMatches: [],
        compositeScore: null,
        exceedsThreshold: false,
      };
    }

    const compositeScore = computeCompositeBatchScore(candidate);
    const exceedsThreshold =
      compositeScore >= threshold
      || (candidate.concernScore !== undefined && candidate.concernScore >= concernThreshold)
      || (candidate.driftScore !== undefined && candidate.driftScore >= driftThreshold);

    return {
      candidate,
      alwaysHumanMatches: matches,
      compositeScore,
      exceedsThreshold,
    };
  });

  // If a protected path appeared in allChangedFiles but wasn't covered by any batch
  // (e.g. binary file or empty diff hunk), synthesize a protected batch so it is
  // never silently cleared.
  const coveredProtected = new Set(evaluated.flatMap((entry) => entry.alwaysHumanMatches));
  const uncoveredProtected = protectedPaths.filter((file) => !coveredProtected.has(file));
  if (uncoveredProtected.length > 0) {
    const synthCategory = classifyUnitCategoryHeuristic(uncoveredProtected[0]!);
    const existing = evaluated.find((entry) => entry.candidate.category === synthCategory);
    if (existing) {
      existing.alwaysHumanMatches = dedupeStrings([...existing.alwaysHumanMatches, ...uncoveredProtected]);
      if (existing.compositeScore === null) existing.compositeScore = 1;
    } else {
      evaluated.push({
        candidate: {
          category: synthCategory,
          hunks: uncoveredProtected.length,
          files: uncoveredProtected,
          score: 1,
          note: "Protected path (alwaysHuman). Full independent review required.",
        },
        alwaysHumanMatches: uncoveredProtected,
        compositeScore: 1,
        exceedsThreshold: true,
      });
    }
  }

  // Pick top `maxAgentBatches` flagged non-protected batches for Tier-2 agent review.
  const agentEligible = evaluated
    .filter((entry) =>
      entry.alwaysHumanMatches.length === 0
      && entry.compositeScore !== null
      && (!reviewPolicy.twoTierEnabled || entry.exceedsThreshold),
    )
    .sort((left, right) => {
      const scoreDiff = (right.compositeScore ?? 0) - (left.compositeScore ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
      return left.candidate.category.localeCompare(right.candidate.category);
    });

  const selectedAgentCategories = new Set<FactoryReviewHunkCategory>(
    agentEligible.slice(0, maxAgentBatches).map((entry) => entry.candidate.category),
  );

  const batches: FactoryReviewTriageBatch[] = evaluated.map((entry) => {
    const { candidate, alwaysHumanMatches, compositeScore } = entry;
    let route: FactoryReviewBatchRoute;
    let note = candidate.note.trim();

    if (alwaysHumanMatches.length > 0) {
      // HARD INVARIANT: alwaysHuman paths NEVER route to clear or skip.
      route = "human";
      if (!/alwaysHuman|protected/i.test(note)) {
        note = note
          ? `${note} Protected path (alwaysHuman). Full independent review required.`
          : "Protected path (alwaysHuman). Full independent review required.";
      }
    } else if (compositeScore === null) {
      route = "skip";
    } else if (selectedAgentCategories.has(candidate.category)) {
      route = "agent";
    } else {
      route = "clear";
      if (entry.exceedsThreshold && selectedAgentCategories.size >= maxAgentBatches) {
        note = note
          ? `${note} Deferred by maxAgentBatches (${maxAgentBatches}) cap.`
          : `Deferred by maxAgentBatches (${maxAgentBatches}) cap.`;
      }
    }

    const dedupedFiles = dedupeStrings(candidate.files);
    const boundedFiles = dedupedFiles.length <= FACTORY_REVIEW_MAX_FILES_PER_BATCH
      ? dedupedFiles
      : [
          ...alwaysHumanMatches,
          ...dedupedFiles.filter((file) => !protectedSet.has(file)),
        ].slice(0, Math.max(FACTORY_REVIEW_MAX_FILES_PER_BATCH, alwaysHumanMatches.length));

    return {
      category: candidate.category,
      hunks: Math.max(0, Math.floor(candidate.hunks)),
      files: boundedFiles,
      score: route === "skip" ? null : clamp01(compositeScore ?? 0),
      ...(candidate.concernScore !== undefined ? { concernScore: clamp01(candidate.concernScore) } : {}),
      ...(candidate.driftScore !== undefined ? { driftScore: clamp01(candidate.driftScore) } : {}),
      ...(candidate.riskScore !== undefined ? { riskScore: clamp01(candidate.riskScore) } : {}),
      note: note || defaultBatchNote(route),
      route,
      alwaysHumanMatches,
    };
  });

  // Sort for scannability: human -> agent (score desc) -> clear (score desc) -> skip.
  batches.sort((left, right) => {
    const rankDiff = routeOrder(left.route) - routeOrder(right.route);
    if (rankDiff !== 0) return rankDiff;
    const scoreDiff = (right.score ?? -1) - (left.score ?? -1);
    if (scoreDiff !== 0) return scoreDiff;
    return left.category.localeCompare(right.category);
  });

  const agentBatches = batches.filter((batch) => batch.route === "agent");
  const humanBatches = batches.filter((batch) => batch.route === "human");
  const scoredBatches = batches.filter((batch) => batch.score !== null && batch.hunks > 0);

  // HARD INVARIANT: Protected paths NEVER skip Tier 2 / full independent review,
  // and an empty/unscored diff (0 scored batches) MUST fail closed instead of clearing.
  const tier2SkippedClean =
    reviewPolicy.twoTierEnabled
    && scoredBatches.length > 0
    && protectedPaths.length === 0
    && humanBatches.length === 0
    && agentBatches.length === 0;

  return {
    batches,
    agentBatches,
    humanBatches,
    protectedPaths,
    tier2SkippedClean,
    threshold,
    maxAgentBatches,
  };
}

function computeCompositeBatchScore(candidate: BatchScoreCandidate): number {
  const signals = [
    candidate.score,
    candidate.concernScore,
    candidate.driftScore,
    candidate.riskScore,
    candidate.categoryConcernScore,
    candidate.repoRuleScore,
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (signals.length === 0) return 0;
  return clamp01(Math.max(...signals));
}

function routeOrder(route: FactoryReviewBatchRoute): number {
  switch (route) {
    case "human": return 0;
    case "agent": return 1;
    case "clear": return 2;
    case "skip": return 3;
  }
}

function defaultBatchNote(route: FactoryReviewBatchRoute): string {
  switch (route) {
    case "human": return "Protected path (alwaysHuman). Full independent review required.";
    case "agent": return "Flagged above Tier-1 threshold for independent agent review.";
    case "clear": return "Matches stated claims with low risk.";
    case "skip": return "Unchanged in this delta.";
  }
}

/**
 * Enforces the hard per-batch finding cap (`maxPerBatch = 3`) with blockers
 * prioritized over comments.
 */
export function capBatchFindings(
  findings: readonly FactoryReviewTriageFinding[],
  maxPerBatch = FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH,
): FactoryReviewTriageFinding[] {
  const limit = Math.max(1, Math.floor(maxPerBatch));
  const counts = new Map<FactoryReviewHunkCategory, number>();
  const ordered = [...findings].sort((left, right) => {
    const sevDiff = (left.severity === "block" ? 0 : 1) - (right.severity === "block" ? 0 : 1);
    if (sevDiff !== 0) return sevDiff;
    return left.id.localeCompare(right.id);
  });

  const capped: FactoryReviewTriageFinding[] = [];
  for (const finding of ordered) {
    const current = counts.get(finding.batchCategory) ?? 0;
    if (current >= limit) continue;
    counts.set(finding.batchCategory, current + 1);
    capped.push(finding);
  }
  return capped;
}

/**
 * Updates the bounded per-commit cost/verdict ledger for a new head review.
 *
 * Hard invariant:
 * - Every earlier commit (`oid !== headOid`) is marked `isHead: false`,
 *   `superseded: true`, and `verdict: "superseded"`.
 * - Only the exact `headOid` row carries `isHead: true` and its own verdict.
 */
export function upsertReviewCommitLedger(input: {
  previousEntries?: readonly FactoryReviewCommitLedgerEntry[];
  headOid: string;
  commitMessage: string;
  scope: FactoryReviewTriageScope;
  tier1Usd: number;
  tier2Usd: number;
  verdictLabel: string;
  now: number;
}): FactoryReviewCommitLedgerEntry[] {
  const headOid = input.headOid.trim().toLowerCase();
  const scopeCell: "full" | "delta" = input.scope === "delta" ? "delta" : "full";
  const next: FactoryReviewCommitLedgerEntry[] = [];

  for (const entry of input.previousEntries ?? []) {
    const entryOid = entry.oid.trim().toLowerCase();
    if (entryOid === headOid) continue;
    next.push({
      ...entry,
      oid: entryOid,
      isHead: false,
      superseded: true,
      verdict: "superseded",
    });
  }

  next.push({
    oid: headOid,
    message: input.commitMessage.trim().slice(0, 140) || `Commit ${headOid.slice(0, 7)}`,
    scope: scopeCell,
    tier1Usd: roundUsdEstimate(input.tier1Usd),
    tier2Usd: roundUsdEstimate(input.tier2Usd),
    verdict: input.verdictLabel,
    isHead: true,
    superseded: false,
    reviewedAt: input.now,
  });

  if (next.length > FACTORY_REVIEW_COMMIT_LEDGER_LIMIT) {
    return next.slice(next.length - FACTORY_REVIEW_COMMIT_LEDGER_LIMIT);
  }
  return next;
}

/**
 * Immediately invalidates prior commit clearances when a PR's head moves to a
 * new commit SHA before the new commit has completed triage.
 *
 * Hard invariant:
 * - Every earlier commit entry in `commitsTable` becomes `isHead: false`,
 *   `superseded: true`, `verdict: "superseded"`.
 * - `tier2SkippedClean` becomes `false` and `verdict` becomes `"superseded"` so
 *   the UI never shows an earlier commit's clearance for the moved head.
 */
export function invalidateReviewTriageOnHeadAdvance(
  previous: FactoryReviewTriageSnapshot,
  newHeadOid: string,
): FactoryReviewTriageSnapshot {
  const normalizedNew = newHeadOid.trim().toLowerCase();
  if (previous.headOid.trim().toLowerCase() === normalizedNew) {
    return previous;
  }

  const supersededLedger = previous.commitsTable.map((entry) => ({
    ...entry,
    isHead: false,
    superseded: true,
    verdict: "superseded",
  }));

  return {
    ...previous,
    tier2SkippedClean: false,
    verdict: "superseded",
    commitsTable: supersededLedger,
  };
}

/**
 * Assembles a complete, invariant-checked `FactoryReviewTriageSnapshot` bound
 * strictly to `scopeResolution.headOid`.
 */
export function buildReviewTriageSnapshot(input: {
  scopeResolution: ReviewDiffScopeResolution;
  commitMessage: string;
  unitMode: "hunks" | "files";
  totalUnits: number;
  claims: FactoryReviewClaims;
  routing: RouteReviewBatchesResult;
  tier1: {
    provider: FactoryReviewTriageProvider;
    modelLabel: string;
    calls: number;
    estimatedUsd: number;
    durationMs: number;
  };
  tier2: {
    estimatedUsd: number;
    statusLabel: string;
    runningOnPeer?: { hostLabel: string; remote: boolean };
  };
  findings?: readonly FactoryReviewTriageFinding[];
  verdict?: FactoryReviewTriageVerdict;
  previousCommits?: readonly FactoryReviewCommitLedgerEntry[];
  now: number;
}): FactoryReviewTriageSnapshot {
  const findings = capBatchFindings(input.findings ?? []);
  const { routing, scopeResolution } = input;
  const hasProtected = routing.protectedPaths.length > 0 || routing.humanBatches.length > 0;
  const hasScoredEvidence =
    input.totalUnits > 0
    && routing.batches.some((batch) => batch.score !== null && batch.hunks > 0);

  let verdict: FactoryReviewTriageVerdict;
  if (input.verdict) {
    // Enforce hard invariant: protected paths and unscored/empty diffs can NEVER carry a "clean" verdict.
    verdict = (hasProtected || !hasScoredEvidence) && input.verdict === "clean"
      ? "human_required"
      : input.verdict;
  } else if (hasProtected || !hasScoredEvidence) {
    verdict = findings.some((finding) => finding.severity === "block")
      ? "request_changes"
      : "human_required";
  } else if (routing.tier2SkippedClean) {
    verdict = "clean";
  } else if (findings.some((finding) => finding.status === "running")) {
    verdict = "running";
  } else if (findings.some((finding) => finding.severity === "block")) {
    verdict = "request_changes";
  } else if (findings.length > 0) {
    verdict = "comment";
  } else if (routing.agentBatches.length > 0) {
    verdict = "flags_cleared_by_agent";
  } else {
    verdict = "clean";
  }

  const tier2SkippedClean =
    !hasProtected
    && hasScoredEvidence
    && routing.tier2SkippedClean
    && verdict === "clean";
  const verdictLabel = formatCommitLedgerVerdict(verdict, findings);

  const commitsTable = upsertReviewCommitLedger({
    previousEntries: input.previousCommits,
    headOid: scopeResolution.headOid,
    commitMessage: input.commitMessage,
    scope: scopeResolution.scope,
    tier1Usd: input.tier1.estimatedUsd,
    tier2Usd: input.tier2.estimatedUsd,
    verdictLabel,
    now: input.now,
  });

  return {
    headOid: scopeResolution.headOid,
    ...(scopeResolution.baseOid ? { baseOid: scopeResolution.baseOid } : {}),
    ...(scopeResolution.lastReviewedHeadOid ? { lastReviewedHeadOid: scopeResolution.lastReviewedHeadOid } : {}),
    scope: scopeResolution.scope,
    commitCount: scopeResolution.commitCount,
    unitMode: input.unitMode,
    totalUnits: Math.max(0, Math.floor(input.totalUnits)),
    threshold: routing.threshold,
    protectedPaths: [...routing.protectedPaths],
    tier2SkippedClean,
    claims: {
      intent: input.claims.intent,
      statedRisk: input.claims.statedRisk,
      touchedAreas: [...input.claims.touchedAreas],
      ...(input.claims.breakingChanges ? { breakingChanges: input.claims.breakingChanges } : {}),
    },
    tier1: {
      provider: input.tier1.provider,
      modelLabel: input.tier1.modelLabel,
      calls: Math.max(0, Math.floor(input.tier1.calls)),
      estimatedUsd: roundUsdEstimate(input.tier1.estimatedUsd),
      durationMs: Math.max(0, Math.floor(input.tier1.durationMs)),
    },
    tier2: {
      batchesDispatched: routing.agentBatches.length,
      maxAgentBatches: routing.maxAgentBatches,
      estimatedUsd: roundUsdEstimate(input.tier2.estimatedUsd),
      statusLabel: tier2SkippedClean ? "skipped" : input.tier2.statusLabel,
      ...(input.tier2.runningOnPeer ? { runningOnPeer: input.tier2.runningOnPeer } : {}),
    },
    batches: routing.batches,
    findings,
    verdict,
    commitsTable,
    triagedAt: input.now,
  };
}

export function formatCommitLedgerVerdict(
  verdict: FactoryReviewTriageVerdict,
  findings: readonly FactoryReviewTriageFinding[],
): string {
  switch (verdict) {
    case "clean":
    case "flags_cleared_by_agent":
      return "cleared";
    case "comment": {
      const count = Math.max(1, findings.length);
      return `${count} ${count === 1 ? "comment" : "comments"}`;
    }
    case "request_changes": {
      const blockers = findings.filter((finding) => finding.severity === "block").length;
      return blockers > 0 ? `${blockers} ${blockers === 1 ? "blocker" : "blockers"}` : "changes requested";
    }
    case "running":
      return "running";
    case "waiting_ci":
      return "CI failed";
    case "offline":
      return "offline";
    case "human_required":
      return "human review";
    case "superseded":
      return "superseded";
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
}

function roundUsdEstimate(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
