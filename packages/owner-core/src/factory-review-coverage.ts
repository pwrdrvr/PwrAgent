import {
  createFactoryGlobMatcher,
  FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS,
} from "@pwragent/shared/factory-autopilot";
import { sensitiveKind, type SensitiveKind } from "@pwragent/shared/factory-landing-risk";
import {
  clampFactoryReviewCoverageReason,
  FACTORY_REVIEW_COVERAGE_DOMINANT_CHANGES,
  FACTORY_REVIEW_COVERAGE_RISK_LEVELS,
  type FactoryReviewCoverageDominantChange,
  type FactoryReviewCoverageMode,
  type FactoryReviewCoverageReasonCode,
  type FactoryReviewCoverageRiskLevel,
  type FactoryReviewCoverageSummary,
} from "@pwragent/shared/factory-review-coverage";

/**
 * Pure rules for whether a settled review still covers a pull request head.
 * Hard gates fail closed and a Decision Model answer can never override them:
 * the model is asked only after every gate passed and no zero-cost fast pass
 * applied. See `FACTORY_REVIEW_COVERAGE_DECISION_V1`.
 */

/** Post-review product logic above either cap always needs a re-review. */
export const REVIEW_COVERAGE_MAX_LOGIC_LINES = 600;
export const REVIEW_COVERAGE_MAX_LOGIC_FILES = 20;

/** Sensitive change kinds that always need an independent re-review. */
export const REVIEW_COVERAGE_SENSITIVE_KINDS: ReadonlySet<SensitiveKind> = new Set<SensitiveKind>([
  "auth",
  "secrets",
  "payments",
  "personal data",
  "migration",
]);

export type ReviewCoveragePathClass = "logic" | "test" | "doc";

/**
 * Policy, instruction, and workflow files that look like docs or config but
 * govern agent behavior, security, or CI. Never downgraded to docs.
 */
const BEHAVIORAL_OR_POLICY_PATH =
  /(^|\/)(AGENTS|CLAUDE|GEMINI|QWEN)\.md$|(^|\/)\.(agents|claude)\/skills\/|(^|\/)\.pwragent\/factory\.toml$|(^|\/)\.github\/(workflows|actions)\//i;

/**
 * Sources that enforce Factory policy itself: the always-human glob matcher,
 * policy parsing, sensitive-path rules, and these coverage rules. A fix to
 * one of them changes what every later gate lets through, so it is never
 * covered by an earlier review (see #5015).
 */
const POLICY_ENFORCEMENT_SOURCE =
  /(^|\/)factory-(policy|autopilot|landing-risk|review-coverage[a-z-]*|review-staleness)\.[cm]?[jt]sx?$/i;

const TEST_ONLY_PATH =
  /(^|\/)(__tests__|__mocks__|__fixtures__|tests?|e2e|fixtures|test-setup)\/|\.(test|spec|stories)\.[a-z0-9]+$|(^|\/)vitest[^/]*\.[cm]?[jt]s$|(^|\/)playwright[^/]*\.config\.[a-z0-9]+$/i;

/**
 * Text that ships as product behavior: prompts and guidance under a source
 * tree, agent skills, and Python dependency lists. Never docs-only.
 */
const SHIPPED_TEXT_PATH =
  /(^|\/)src\/.*\.(md|mdx|txt|rst|adoc)$|(^|\/)SKILL\.md$|(^|\/)requirements[^/]*\.txt$/i;

const DOC_ONLY_PATH =
  /\.(md|mdx|txt|rst|adoc)$|(^|\/)(README|CHANGELOG|LICENSE|CONTRIBUTING|SECURITY|NOTICE)(\.(md|mdx|txt|rst|adoc))?$/i;

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function classifyReviewCoveragePath(filePath: string): ReviewCoveragePathClass {
  const normalized = normalizePath(filePath);
  if (!normalized || BEHAVIORAL_OR_POLICY_PATH.test(normalized)) return "logic";
  if (POLICY_ENFORCEMENT_SOURCE.test(normalized) && !TEST_ONLY_PATH.test(normalized)) return "logic";
  if (TEST_ONLY_PATH.test(normalized)) return "test";
  if (SHIPPED_TEXT_PATH.test(normalized)) return "logic";
  if (DOC_ONLY_PATH.test(normalized)) return "doc";
  return "logic";
}

/** Matches always-human instruction/workflow paths and policy-enforcement sources. */
export function createReviewCoveragePolicyMatcher(
  alwaysHumanPatterns: readonly string[] = [],
): (filePath: string) => boolean {
  const alwaysHuman = createFactoryGlobMatcher([...FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS, ...alwaysHumanPatterns]);
  return (filePath) => {
    const normalized = normalizePath(filePath);
    if (BEHAVIORAL_OR_POLICY_PATH.test(normalized)) return true;
    if (POLICY_ENFORCEMENT_SOURCE.test(normalized) && !TEST_ONLY_PATH.test(normalized)) return true;
    return alwaysHuman(normalized);
  };
}

export function reviewCoverageSensitiveKind(filePath: string): SensitiveKind | undefined {
  const kind = sensitiveKind(normalizePath(filePath));
  return kind && REVIEW_COVERAGE_SENSITIVE_KINDS.has(kind) ? kind : undefined;
}

export interface ReviewCoverageAnchor {
  reviewId: string;
  /** The commit the review read. */
  reviewedHead: string;
  /** The branch head when the review's findings were settled. */
  fixedThrough?: string;
  /** The review is handled with no open findings. */
  settled: boolean;
  openFindings: number;
}

export interface ReviewCoverageDeltaFile {
  path: string;
  /** Lines in the current PR patch that the reviewed PR patch does not have. */
  added: number;
  /** Lines in the reviewed PR patch that the current PR patch no longer has. */
  deleted: number;
}

/**
 * The change from the review anchor to the current head, computed per file as
 * each head's PR patch against its own merge base, so a rebase adds nothing.
 */
export interface ReviewCoverageDelta {
  unavailable?: boolean;
  truncated?: boolean;
  treeEqual?: boolean;
  patchEqual?: boolean;
  files: readonly ReviewCoverageDeltaFile[];
  /** Files the reviewed PR patch touched. Undefined when Git could not read it. */
  reviewedFootprint?: readonly string[];
}

export interface ReviewCoverageDeterministicInput {
  mode: FactoryReviewCoverageMode;
  currentHead: string;
  anchor?: ReviewCoverageAnchor;
  delta?: ReviewCoverageDelta;
  /** Repository `seats.always_human` globs, on top of the mandatory ones. */
  alwaysHumanPatterns?: readonly string[];
}

export interface ReviewCoverageClassifiedFile extends ReviewCoverageDeltaFile {
  pathClass: ReviewCoveragePathClass;
  insideReviewedFootprint: boolean;
}

export type ReviewCoverageDeterministicResult =
  | {
    outcome: "covered" | "needs_review";
    reasonCode: FactoryReviewCoverageReasonCode;
    reason: string;
    judgedBy: "exact" | "deterministic";
  }
  | {
    outcome: "ask_model";
    /** Classified delta files for the Decision Model input. */
    files: ReviewCoverageClassifiedFile[];
    logicLines: number;
  };

function sameSha(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && left.trim().toLowerCase() === right.trim().toLowerCase());
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function baseName(filePath: string): string {
  const normalized = normalizePath(filePath);
  return normalized.slice(normalized.lastIndexOf("/") + 1) || normalized;
}

function needsReview(
  reasonCode: FactoryReviewCoverageReasonCode,
  reason: string,
  judgedBy: "exact" | "deterministic" = "deterministic",
): ReviewCoverageDeterministicResult {
  return { outcome: "needs_review", reasonCode, reason: clampFactoryReviewCoverageReason(reason), judgedBy };
}

function covered(
  reasonCode: FactoryReviewCoverageReasonCode,
  reason: string,
  judgedBy: "exact" | "deterministic" = "deterministic",
): ReviewCoverageDeterministicResult {
  return { outcome: "covered", reasonCode, reason: clampFactoryReviewCoverageReason(reason), judgedBy };
}

/**
 * Hard gates, then zero-cost fast passes, then `ask_model`. Never returns
 * `covered` in `exact_head` mode unless the head is the reviewed or
 * fixed-through commit.
 */
export function evaluateReviewCoverageDeterministic(
  input: ReviewCoverageDeterministicInput,
): ReviewCoverageDeterministicResult {
  const { anchor, delta } = input;
  if (!anchor) return needsReview("no_review", "No settled review covers this PR", "exact");
  if (anchor.openFindings > 0) {
    return needsReview("open_findings", `${plural(anchor.openFindings, "open review finding")}`, "exact");
  }
  if (!anchor.settled) return needsReview("open_findings", "Review findings are not settled", "exact");
  if (sameSha(input.currentHead, anchor.reviewedHead) || sameSha(input.currentHead, anchor.fixedThrough)) {
    return covered("exact_head", "Review covers this exact head", "exact");
  }
  if (input.mode === "exact_head") {
    return needsReview("strict_head_moved", "Head moved since review; exact-head review is required", "exact");
  }
  if (!delta || delta.unavailable || delta.truncated) {
    return needsReview("diff_unavailable", "Change since review could not be verified");
  }
  if (delta.treeEqual || delta.patchEqual || delta.files.length === 0) {
    return covered("rebase_only", "Review covers head — only rebase since review");
  }

  const isPolicyPath = createReviewCoveragePolicyMatcher(input.alwaysHumanPatterns);
  const policyHit = delta.files.find((file) => isPolicyPath(file.path));
  if (policyHit) return needsReview("policy_path", `Touches always-human ${normalizePath(policyHit.path)}`);
  for (const file of delta.files) {
    const kind = reviewCoverageSensitiveKind(file.path);
    if (kind) return needsReview("sensitive_change", `${kind} change since review in ${baseName(file.path)}`);
  }

  const footprint = delta.reviewedFootprint
    ? new Set(delta.reviewedFootprint.map((filePath) => normalizePath(filePath)))
    : undefined;
  const files: ReviewCoverageClassifiedFile[] = delta.files.map((file) => ({
    ...file,
    pathClass: classifyReviewCoveragePath(file.path),
    insideReviewedFootprint: footprint?.has(normalizePath(file.path)) ?? false,
  }));
  const logic = files.filter((file) => file.pathClass === "logic");
  if (logic.length === 0) {
    const hasTests = files.some((file) => file.pathClass === "test");
    const hasDocs = files.some((file) => file.pathClass === "doc");
    if (hasTests && hasDocs) return covered("docs_and_tests_only", "Review covers head — only tests and docs changed since review");
    if (hasTests) return covered("tests_only", "Review covers head — only tests changed since review");
    return covered("docs_only", "Review covers head — only docs changed since review");
  }

  if (!footprint) return needsReview("diff_unavailable", "Reviewed file scope could not be read");
  const outside = logic.filter((file) => !file.insideReviewedFootprint);
  if (outside.length > 0) {
    const label = outside.length === 1
      ? `${baseName(outside[0]!.path)} changed outside the reviewed scope`
      : `${plural(outside.length, "product file")} changed outside the reviewed scope`;
    return needsReview("outside_reviewed_scope", label);
  }
  const logicLines = logic.reduce((total, file) => total + file.added + file.deleted, 0);
  if (logic.length > REVIEW_COVERAGE_MAX_LOGIC_FILES) {
    return needsReview("delta_too_large", `${plural(logic.length, "product file")} changed since review`);
  }
  if (logicLines > REVIEW_COVERAGE_MAX_LOGIC_LINES) {
    return needsReview("delta_too_large", `${plural(logicLines, "product line")} changed since review`);
  }
  return { outcome: "ask_model", files, logicLines };
}

export interface ReviewCoverageCacheKeyInput {
  reviewId: string;
  fixedThrough?: string;
  reviewedHead?: string;
  currentHead: string;
  mergeBase?: string;
  turnCursor?: string;
  evaluatorVersion: number;
  policyHash: string;
}

/**
 * Deterministic, order-stable key over every input that can change a
 * verdict. Any change to one dimension yields a different key.
 */
export function reviewCoverageCacheKey(input: ReviewCoverageCacheKeyInput): string {
  const part = (value: string | number | undefined) =>
    value === undefined ? "-" : encodeURIComponent(String(value).trim().toLowerCase());
  return [
    "rc",
    part(input.evaluatorVersion),
    part(input.reviewId),
    part(input.reviewedHead),
    part(input.fixedThrough),
    part(input.currentHead),
    part(input.mergeBase),
    part(input.turnCursor),
    part(input.policyHash),
  ].join(":");
}

/** Stable short hash (FNV-1a, 32-bit) of the policy inputs a verdict depends on. */
export function reviewCoveragePolicyHash(input: {
  mode: FactoryReviewCoverageMode;
  alwaysHumanPatterns?: readonly string[];
}): string {
  const text = JSON.stringify([input.mode, [...(input.alwaysHumanPatterns ?? [])].sort()]);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export interface ReviewCoverageModelAnswer {
  coverage?: unknown;
  dominant_change?: unknown;
  narrative_matches_diff?: unknown;
  residual_risk?: unknown;
}

const RISK_RANK: Record<FactoryReviewCoverageRiskLevel, number> = { none: 0, low: 1, medium: 2, high: 3 };

const DOMINANT_CHANGE_COPY: Record<FactoryReviewCoverageDominantChange, string> = {
  rebase_or_merge_base: "rebase onto the base branch",
  ci_build_lint_fix: "CI and build fixes",
  test_only: "test-only changes",
  review_finding_fix: "review finding fixes",
  verification_followup_fix: "verification follow-up fixes",
  mechanical_refactor: "mechanical refactor",
  new_behavior_or_feature: "new behavior",
  security_or_policy_sensitive: "security- or policy-sensitive change",
  broad_unreviewed_rewrite: "broad unreviewed rewrite",
  unclear: "unclear change",
};

function readChoice<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : undefined;
}

/**
 * Fails closed: `covered` requires coverage=covered, a narrative that
 * matches the diff, and residual risk at most medium. A missing answer, an
 * error, or any malformed field is `needs_review`.
 */
export function combineModelAnswer(
  answer: ReviewCoverageModelAnswer | undefined | { error: unknown },
): {
  verdict: "covered" | "needs_review";
  reasonCode: FactoryReviewCoverageReasonCode;
  reason: string;
} {
  if (!answer || "error" in answer) {
    return {
      verdict: "needs_review",
      reasonCode: "decision_model_unavailable",
      reason: "Decision model unavailable; exact-head check applies",
    };
  }
  const coverage = readChoice(answer.coverage, ["covered", "needs_review"] as const);
  const dominant = readChoice(answer.dominant_change, FACTORY_REVIEW_COVERAGE_DOMINANT_CHANGES) ?? "unclear";
  const risk = readChoice(answer.residual_risk, FACTORY_REVIEW_COVERAGE_RISK_LEVELS);
  const narrativeMatches = answer.narrative_matches_diff === true;
  if (coverage === undefined || risk === undefined || typeof answer.narrative_matches_diff !== "boolean") {
    return {
      verdict: "needs_review",
      reasonCode: "decision_model_unavailable",
      reason: "Decision model gave no usable answer; exact-head check applies",
    };
  }
  const copy = DOMINANT_CHANGE_COPY[dominant];
  if (coverage === "covered" && narrativeMatches && RISK_RANK[risk] <= RISK_RANK.medium) {
    return {
      verdict: "covered",
      reasonCode: "decision_model_covered",
      reason: clampFactoryReviewCoverageReason(
        `Review covers head — ${copy} inside reviewed files (decision model, ${risk} risk)`,
      ),
    };
  }
  const why = !narrativeMatches
    ? `${copy} goes beyond what the follow-up turns describe`
    : `${copy} since review needs another look`;
  return {
    verdict: "needs_review",
    reasonCode: "decision_model_rejected",
    reason: clampFactoryReviewCoverageReason(`${why[0]!.toUpperCase()}${why.slice(1)} (decision model, ${risk} risk)`),
  };
}

/** Projects a deterministic result or a model answer into the shared summary. */
export function toReviewCoverageSummary(input: {
  mode: FactoryReviewCoverageMode;
  verdict: "covered" | "needs_review";
  reasonCode: FactoryReviewCoverageReasonCode;
  reason: string;
  judgedBy: FactoryReviewCoverageSummary["judgedBy"];
  reviewedHead?: string;
  currentHead?: string;
}): FactoryReviewCoverageSummary {
  return {
    mode: input.mode,
    verdict: input.verdict,
    reasonCode: input.reasonCode,
    reason: clampFactoryReviewCoverageReason(input.reason),
    ...(input.reviewedHead ? { reviewedHead: input.reviewedHead.toLowerCase() } : {}),
    ...(input.currentHead ? { currentHead: input.currentHead.toLowerCase() } : {}),
    judgedBy: input.judgedBy,
  };
}
