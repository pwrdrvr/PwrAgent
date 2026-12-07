import type {
  FactoryPolicy,
  FactoryRunSource,
  FactoryTriageKind,
  FactoryTriageResult,
  FactoryTriageRoute,
  FactoryTriageSensitiveArea,
} from "@pwragent/shared/factory-autopilot";
import type {
  FactoryDeliveryLoopIntakeTriageOutcome,
  FactoryDeliveryLoopIntakeTriageRecord,
  FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";

export const TRIAGE_ROUTES: readonly FactoryTriageRoute[] = [
  "agent-ready",
  "needs-human",
  "unclear",
  "duplicate",
] as const;

export const TRIAGE_KINDS: readonly FactoryTriageKind[] = [
  "question",
  "bug",
  "feature",
  "chore",
] as const;

export const TRIAGE_SENSITIVE_AREAS: readonly FactoryTriageSensitiveArea[] = [
  "none",
  "auth",
  "permissions",
  "payments",
  "pii",
  "migration",
  "infra",
  "secrets",
] as const;

export interface FactoryIntakeIssueInput {
  provider: "linear" | "github";
  id: string;
  referenceLabel: string;
  title: string;
  body: string;
  labels: string[];
  teamKey?: string;
  repositoryId?: string;
  number?: number;
  url?: string;
}

export interface FactoryRedMainInput {
  repository: string;
  workflowName: string;
  runId: string;
  title?: string;
  url?: string;
}

export interface FactoryIntakeCandidate {
  source: Extract<FactoryRunSource, { kind: "issue" | "red_main" }>;
  title: string;
  body?: string;
}

/**
 * Filters incoming Linear/GitHub issues and red CI runs on main against the
 * project's frozen default-branch intake policy.
 */
export function collectIntakeItems(input: {
  policy: FactoryPolicy;
  repository: string;
  linearIssues?: readonly FactoryIntakeIssueInput[];
  githubIssues?: readonly FactoryIntakeIssueInput[];
  redMainRuns?: readonly FactoryRedMainInput[];
}): FactoryIntakeCandidate[] {
  const results: FactoryIntakeCandidate[] = [];
  const requiredLabel = input.policy.intake.label.trim().toLowerCase();
  const requiredTeam = input.policy.intake.linearTeam?.trim().toLowerCase();

  const hasRequiredLabel = (labels: readonly string[]) =>
    requiredLabel.length > 0 && labels.some((label) => label.trim().toLowerCase() === requiredLabel);

  for (const issue of input.linearIssues ?? []) {
    if (!hasRequiredLabel(issue.labels)) continue;
    if (requiredTeam && issue.teamKey?.trim().toLowerCase() !== requiredTeam) continue;
    results.push({
      source: {
        kind: "issue",
        workItem: { provider: "linear", id: issue.id },
        referenceLabel: issue.referenceLabel,
        url: issue.url,
      },
      title: issue.title,
      body: issue.body,
    });
  }

  for (const issue of input.githubIssues ?? []) {
    if (!hasRequiredLabel(issue.labels)) continue;
    if (!issue.repositoryId || !issue.number) continue;
    results.push({
      source: {
        kind: "issue",
        workItem: {
          provider: "github",
          kind: "issue",
          repositoryId: issue.repositoryId,
          number: issue.number,
        },
        referenceLabel: issue.referenceLabel,
        url: issue.url,
      },
      title: issue.title,
      body: issue.body,
    });
  }

  if (input.policy.intake.redMain) {
    for (const redRun of input.redMainRuns ?? []) {
      results.push({
        source: {
          kind: "red_main",
          repository: redRun.repository || input.repository,
          workflowName: redRun.workflowName,
          runId: redRun.runId,
          url: redRun.url,
        },
        title: redRun.title || `Red main: ${redRun.workflowName}`,
      });
    }
  }

  return results;
}

export interface DuplicateCandidateSummary {
  id: string;
  title: string;
  score: number;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "where",
  "what", "have", "does", "should", "could", "would", "there", "their", "about",
  "after", "before", "being", "under", "over", "only", "also", "just", "than",
]);

function tokenize(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
  return new Set(tokens);
}

export interface DuplicateCandidateIndex {
  readonly size: number;
  findCandidates(
    target: { id: string; title: string; body: string },
    options?: { limit?: number; minScore?: number },
  ): DuplicateCandidateSummary[];
}

/**
 * Pre-tokenizes existing issues once so batch intake triage across K issues ×
 * N existing issues pays O(N + K) tokenizations instead of O(K × N).
 */
export function createDuplicateCandidateIndex(
  existingIssues: ReadonlyArray<{ id: string; title: string; body?: string }>,
): DuplicateCandidateIndex {
  const entries: Array<{ id: string; title: string; tokens: Set<string> }> = [];
  for (const candidate of existingIssues) {
    const tokens = tokenize(`${candidate.title.slice(0, 512)} ${(candidate.body ?? "").slice(0, 4096)}`);
    if (tokens.size === 0) continue;
    entries.push({ id: candidate.id, title: candidate.title, tokens });
  }
  return {
    size: entries.length,
    findCandidates(target, options) {
      const limit = Math.min(20, Math.max(1, options?.limit ?? 8));
      const minScore = options?.minScore ?? 0.2;
      const targetTokens = tokenize(`${target.title.slice(0, 512)} ${target.body.slice(0, 4096)}`);
      if (targetTokens.size === 0) return [];

      const scored: DuplicateCandidateSummary[] = [];
      for (const entry of entries) {
        if (entry.id === target.id) continue;
        let overlap = 0;
        for (const token of targetTokens) {
          if (entry.tokens.has(token)) overlap += 1;
        }
        if (overlap === 0) continue;
        const union = targetTokens.size + entry.tokens.size - overlap;
        const score = union > 0 ? overlap / union : 0;
        if (score >= minScore) {
          scored.push({
            id: entry.id,
            title: entry.title,
            score: Math.round(score * 1000) / 1000,
          });
        }
      }

      return scored
        .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
        .slice(0, limit);
    },
  };
}

/**
 * Deterministic token-overlap duplicate search. Returns at most `limit`
 * candidates (capped well below System One's 255-option Choice limit) so Jev
 * never invents an issue ID.
 */
export function findDuplicateCandidates(
  target: { id: string; title: string; body: string },
  existingIssues: ReadonlyArray<{ id: string; title: string; body?: string }>,
  options?: { limit?: number; minScore?: number },
): DuplicateCandidateSummary[] {
  return createDuplicateCandidateIndex(existingIssues).findCandidates(target, options);
}

export interface JevTriageSystemOneRequest {
  state: {
    reference: string;
    title: string;
    body: string;
    candidates?: Array<{ id: string; title: string }>;
  };
  questions: Record<string, unknown>;
  candidateIds: string[];
}

/**
 * Builds one parallel System One request with one Jev Choice / Noul question
 * per judgment. State carries only the issue title, body, and deterministic
 * candidate duplicates — never the whole repository.
 */
export function buildJevTriageRequest(input: {
  reference: string;
  title: string;
  body: string;
  candidates: readonly DuplicateCandidateSummary[];
}): JevTriageSystemOneRequest {
  const candidateIds = input.candidates.map((candidate) => candidate.id).slice(0, 20);
  const questions: Record<string, unknown> = {
    route: {
      type: "choice",
      instructions: "Choose whether this issue is ready for an autonomous coding agent, needs a human decision, is unclear, or duplicates an existing candidate.",
      choices: [...TRIAGE_ROUTES],
    },
    kind: {
      type: "choice",
      instructions: "Classify the issue kind: question (answer only), bug, feature, or chore.",
      choices: [...TRIAGE_KINDS],
    },
    sensitive: {
      type: "choice",
      instructions: "Is this issue about a sensitive domain (auth, permissions, payments, pii, migration, infra, secrets), even if the issue text does not name specific files? Choose none if not.",
      choices: [...TRIAGE_SENSITIVE_AREAS],
    },
    spec_needed: {
      type: "noul",
      instructions: "Behavior is still open: where it lives, who it affects, or what edge cases should do require a written spec before implementation.",
    },
    answer_only: {
      type: "noul",
      instructions: "A direct reply would close this issue with no code change.",
    },
  };

  if (candidateIds.length > 0) {
    questions.duplicate_of = {
      type: "choice",
      instructions: "If this issue duplicates one of the listed candidate issues, choose its exact id; otherwise choose none.",
      choices: [...candidateIds, "none"],
    };
  }

  return {
    state: {
      reference: input.reference,
      title: input.title.slice(0, 512),
      body: input.body.slice(0, 8192),
      ...(candidateIds.length > 0
        ? { candidates: input.candidates.slice(0, 20).map((c) => ({ id: c.id, title: c.title.slice(0, 200) })) }
        : {}),
    },
    questions,
    candidateIds,
  };
}

export interface JevQuestionAnswer {
  choice?: string;
  value?: number;
  probabilities?: Record<string, number>;
}

export type JevTriageRawAnswers = Partial<Record<
  "route" | "kind" | "sensitive" | "spec_needed" | "answer_only" | "duplicate_of",
  JevQuestionAnswer
>>;

/**
 * Resolves raw Jev answers into a validated `FactoryTriageResult` in code:
 * - Logs all probability distributions.
 * - Rejects invented duplicate IDs outside `candidateIds`.
 * - Enforces sensitive-area override to `needs-human`.
 * - Routes questions / answer-only items to `needs-human` (no branch).
 */
export function resolveJevTriageResponse(input: {
  answers: JevTriageRawAnswers;
  candidateIds: readonly string[];
  policy: FactoryPolicy;
  now: number;
}): FactoryTriageResult {
  const { answers, candidateIds, policy, now } = input;
  const probabilities: Record<string, Record<string, number>> = {};

  for (const [key, answer] of Object.entries(answers)) {
    if (!answer) continue;
    if (answer.probabilities && Object.keys(answer.probabilities).length > 0) {
      const normalized: Record<string, number> = {};
      for (const [option, prob] of Object.entries(answer.probabilities)) {
        if (typeof prob === "number" && Number.isFinite(prob)) {
          normalized[option] = Math.round(Math.max(0, Math.min(1, prob)) * 10_000) / 10_000;
        }
      }
      probabilities[key] = normalized;
    } else if (typeof answer.value === "number" && Number.isFinite(answer.value)) {
      const clamped = Math.round(Math.max(0, Math.min(1, answer.value)) * 10_000) / 10_000;
      probabilities[key] = { true: clamped, false: Math.round((1 - clamped) * 10_000) / 10_000 };
    }
  }

  const rawRoute = isOneOf(answers.route?.choice, TRIAGE_ROUTES) ? answers.route.choice : "unclear";
  const kind = isOneOf(answers.kind?.choice, TRIAGE_KINDS) ? answers.kind.choice : "bug";
  const sensitive = isOneOf(answers.sensitive?.choice, TRIAGE_SENSITIVE_AREAS) ? answers.sensitive.choice : "none";
  const specNeeded = clampProbability(answers.spec_needed?.value, 0.5);
  const answerOnly = answers.answer_only?.value !== undefined ? clampProbability(answers.answer_only.value, 0) : undefined;

  // Jev may only pick from deterministic search candidates or "none".
  const allowedDuplicates = new Set<string>([...candidateIds, "none"]);
  const rawDuplicate = answers.duplicate_of?.choice;
  const duplicateOf = rawDuplicate && allowedDuplicates.has(rawDuplicate) ? rawDuplicate : "none";

  const overriddenBySensitive = policy.triage.sensitiveForcesHuman && sensitive !== "none";
  let effectiveRoute: FactoryTriageRoute = rawRoute;
  if (overriddenBySensitive) {
    effectiveRoute = "needs-human";
  } else if (duplicateOf !== "none") {
    effectiveRoute = "duplicate";
  } else if (kind === "question" || (answerOnly !== undefined && answerOnly >= 0.7)) {
    effectiveRoute = "needs-human";
  }

  return {
    route: effectiveRoute,
    rawRoute,
    kind,
    sensitive,
    specNeeded,
    duplicateOf,
    answerOnly,
    overriddenBySensitive,
    probabilities,
    candidates: [...candidateIds],
    triagedAt: now,
  };
}

function isOneOf<T extends string>(value: string | undefined, allowed: readonly T[]): value is T {
  return value !== undefined && (allowed as readonly string[]).includes(value);
}

function clampProbability(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.max(0, Math.min(1, value)) * 10_000) / 10_000;
}

export const DEFAULT_INTAKE_SPEC_NEEDED_THRESHOLD = 0.7;
export const DEFAULT_INTAKE_ANSWER_ONLY_THRESHOLD = 0.7;

export type FactoryIntakeTriageLabel =
  | "agent-ready"
  | "answer-only"
  | "duplicate"
  | "spec-needed"
  | "needs-human";

export interface FactoryIntakeTriageDecision {
  outcome: FactoryDeliveryLoopIntakeTriageOutcome;
  /** Code-owned label written to the tracker (never mutated directly by the model). */
  label: FactoryIntakeTriageLabel;
  /** Target delivery-loop workflow state written by owner code. */
  targetDeliveryState: Extract<
    FactoryDeliveryLoopState,
    "todo" | "duplicate" | "input_required" | "requires_human"
  >;
  /** True only when the item is cleared to spin up a builder worktree. */
  dispatchBuilder: boolean;
  /** Validated canonical duplicate target chosen from deterministic candidates, when applicable. */
  duplicateOf?: string;
  reason: string;
  triage: FactoryTriageResult;
}

/**
 * Maps a validated `FactoryTriageResult` into an owner-enforced intake routing
 * decision so non-code items (`answer_only`, `duplicate`, `spec_needed`, and
 * `needs-human`) settle before spinning up a builder worktree.
 */
export function classifyIntakeTriageDecision(
  result: FactoryTriageResult,
  options?: {
    specNeededThreshold?: number;
    answerOnlyThreshold?: number;
  },
): FactoryIntakeTriageDecision {
  const specThreshold = options?.specNeededThreshold ?? DEFAULT_INTAKE_SPEC_NEEDED_THRESHOLD;
  const answerThreshold = options?.answerOnlyThreshold ?? DEFAULT_INTAKE_ANSWER_ONLY_THRESHOLD;

  if (result.overriddenBySensitive) {
    return {
      outcome: "needs_human",
      label: "needs-human",
      targetDeliveryState: "requires_human",
      dispatchBuilder: false,
      reason: `Intake triage forced needs-human for sensitive domain '${result.sensitive}'.`,
      triage: result,
    };
  }

  if (result.route === "duplicate" && result.duplicateOf !== "none") {
    return {
      outcome: "duplicate",
      label: "duplicate",
      targetDeliveryState: "duplicate",
      dispatchBuilder: false,
      duplicateOf: result.duplicateOf,
      reason: `Intake triage identified duplicate of ${result.duplicateOf}.`,
      triage: result,
    };
  }

  if (
    result.kind === "question"
    || (result.answerOnly !== undefined && result.answerOnly >= answerThreshold)
  ) {
    return {
      outcome: "answer_only",
      label: "answer-only",
      targetDeliveryState: "requires_human",
      dispatchBuilder: false,
      reason: result.kind === "question"
        ? "Intake triage classified issue as answer-only question; skipping builder worktree."
        : `Intake triage scored answer_only=${result.answerOnly!.toFixed(2)} >= ${answerThreshold.toFixed(2)}; skipping builder worktree.`,
      triage: result,
    };
  }

  if (result.route === "unclear" || result.specNeeded >= specThreshold) {
    return {
      outcome: "spec_needed",
      label: "spec-needed",
      targetDeliveryState: "input_required",
      dispatchBuilder: false,
      reason: result.route === "unclear"
        ? "Intake triage marked issue unclear; specification/clarification needed before building."
        : `Intake triage scored spec_needed=${result.specNeeded.toFixed(2)} >= ${specThreshold.toFixed(2)}; specification needed before building.`,
      triage: result,
    };
  }

  if (result.route === "needs-human" || result.route === "duplicate") {
    return {
      outcome: "needs_human",
      label: "needs-human",
      targetDeliveryState: "requires_human",
      dispatchBuilder: false,
      reason: result.route === "duplicate"
        ? "Intake triage selected duplicate without a valid candidate; routing to needs-human."
        : "Intake triage routed issue to needs-human before builder dispatch.",
      triage: result,
    };
  }

  return {
    outcome: "agent_ready",
    label: "agent-ready",
    targetDeliveryState: "todo",
    dispatchBuilder: true,
    reason: `Intake triage approved agent-ready (${result.kind}, spec_needed=${result.specNeeded.toFixed(2)}).`,
    triage: result,
  };
}

export function toDeliveryLoopIntakeTriageRecord(
  decision: FactoryIntakeTriageDecision,
  options?: {
    labelApplied?: string;
    contentFingerprint?: string;
  },
): FactoryDeliveryLoopIntakeTriageRecord {
  return {
    outcome: decision.outcome,
    route: decision.triage.route,
    kind: decision.triage.kind,
    sensitive: decision.triage.sensitive,
    specNeeded: decision.triage.specNeeded,
    ...(decision.triage.answerOnly !== undefined ? { answerOnly: decision.triage.answerOnly } : {}),
    ...(decision.duplicateOf ? { duplicateOf: decision.duplicateOf } : {}),
    overriddenBySensitive: decision.triage.overriddenBySensitive,
    ...(options?.labelApplied ? { labelApplied: options.labelApplied } : {}),
    reason: decision.reason,
    triagedAt: decision.triage.triagedAt,
    ...(options?.contentFingerprint ? { contentFingerprint: options.contentFingerprint } : {}),
  };
}
