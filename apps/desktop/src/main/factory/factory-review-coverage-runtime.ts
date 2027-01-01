import { createHash } from "node:crypto";
import {
  classifyReviewEvidence,
  combineModelAnswer,
  evaluateReviewCoverageDeterministic,
  reviewCoverageCacheKey,
  reviewCoveragePolicyHash,
  toReviewCoverageSummary,
  type ReviewCoverageAnchor,
  type ReviewCoverageClassifiedFile,
  type ReviewCoverageModelAnswer,
} from "@pwragent/owner-core/factory-review-coverage";
import type { AppServerBackendKind, AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { resolveDecisionModelSettings } from "@pwragent/shared/decision-models";
import {
  clampFactoryReviewCoverageReason,
  FACTORY_REVIEW_COVERAGE_DECISION_V1,
  FACTORY_REVIEW_COVERAGE_EVALUATOR_VERSION,
  FACTORY_REVIEW_COVERAGE_RISK_LEVELS,
  isFactoryReviewCoverageMode,
  resolveFactoryReviewCoverageMode,
  type FactoryReviewCoverageMode,
  type FactoryReviewCoverageReasonCode,
  type FactoryReviewCoverageSummary,
} from "@pwragent/shared/factory-review-coverage";
import { buildOpenAIDecisionsRequestBody, type OpenAIDecisionQuestion } from "@pwragent/shared/openai-decisions";
import {
  isDecisionProviderEnabled,
  readSystemOneTarget,
  type DecisionSettingsReader,
} from "../openai-decisions/decision-provider-targets";
import { postOpenAIDecision } from "../openai-decisions/openai-decisions-client";
import type { OpenAIDecisionsUsageRecorder } from "../openai-decisions/openai-decisions-service";
import {
  buildSystemOneDecisionRequest,
  postSystemOneDecision,
  type RegisteredDecisionAnswer,
} from "../openai-decisions/system-one-decisions";
import type { FactoryReviewCoverageVerdictRow } from "../storage/factory-admission-storage";
import type { OpenAIDecisionCaller } from "../storage/openai-decision-store";
import {
  buildReviewCoverageInterdiffExcerpt,
  readReviewCoverageDelta,
  type ReviewCoverageGitDelta,
} from "./factory-review-staleness";

/**
 * Runs the review-coverage evaluator for Factory and PR review readiness:
 * deterministic gates and fast passes first, then one Decision Model call
 * per (review, head, base, turns, policy) when they leave the answer open.
 *
 * Nothing here stores diff or transcript text. Post-review turn summaries are
 * read through the owning backend's protocol for one model call and dropped;
 * only the verdict, reason code, a short reason, and the cache key persist.
 */

/** At most this many post-review turns are summarized for the model. */
export const REVIEW_COVERAGE_MAX_TURNS = 12;
const TURN_TEXT_MAX_CHARS = 240;
const MAX_DELTA_CACHE_ENTRIES = 256;
const MAX_VERDICT_CACHE_ENTRIES = 512;
const POLICY_CACHE_MS = 60_000;
/** A failed or unavailable model answer is retried after this long. */
const UNAVAILABLE_RETRY_MS = 10 * 60_000;
const EVIDENCE_RETRY_MS = 30_000;
const DEFAULT_MODEL_WAIT_MS = 6_000;
const MODEL_TIMEOUT_MS = 20_000;
/** Decision Model calls in flight at once, however many PRs need one. */
const MAX_CONCURRENT_MODEL_CALLS = 4;

export interface ReviewCoverageThreadRef {
  backend: AppServerBackendKind;
  threadId: string;
  /** Cross-branch watchers contribute only turns attributed to this PR. */
  observerPrKey?: string;
}

export interface ReviewCoveragePostReviewTurn {
  /** What the operator or agent asked for in the turn, truncated. */
  request: string;
  /** How the turn ended, from its last assistant message, truncated. */
  outcome: string;
}

export interface ReviewCoverageDecisionPort {
  label: string;
  ask(input: unknown, signal: AbortSignal): Promise<ReviewCoverageModelAnswer>;
}

export interface ReviewCoverageVerdictStore {
  read(prKey: string, cacheKey: string): FactoryReviewCoverageVerdictRow | undefined;
  record(row: FactoryReviewCoverageVerdictRow): boolean;
}

export interface FactoryReviewCoverageRuntimePorts {
  /** Settings → Factory: "Require review strictly on the exact final commit". */
  operatorRequiresExactHead: () => boolean;
  /** The default branch's `.pwragent/FACTORY.md` `review.coverage` and always-human globs. */
  readRepositoryPolicy?: (projectDir: string) => Promise<{
    coverage?: FactoryReviewCoverageMode;
    alwaysHuman: readonly string[];
  }>;
  readDelta?: typeof readReviewCoverageDelta;
  /** The configured Decision Model, or undefined when none is ready. */
  resolveDecisionPort?: () => Promise<ReviewCoverageDecisionPort | undefined>;
  /** Bounded post-review turns, read through the owning backend's protocol. */
  readPostReviewTurns?: (params: {
    threads: readonly ReviewCoverageThreadRef[];
    reviewId: string;
    since: number;
    limit: number;
  }) => Promise<ReviewCoveragePostReviewTurn[]>;
  verdicts?: ReviewCoverageVerdictStore;
  now?: () => number;
  /** How long a board read waits for a model answer before reporting it pending. */
  modelWaitMs?: number;
  log?: (message: string, fields: Record<string, unknown>) => void;
}

export interface ReviewCoverageAnchorDetail extends ReviewCoverageAnchor {
  createdAt: number;
  title?: string;
  summary?: string;
  findings: Array<{ title: string; status: string }>;
}

export interface ReviewCoverageRequest {
  /** Canonical PR status key, for the persisted verdict row. */
  prKey: string;
  projectDir?: string;
  currentHead: string;
  baseSha?: string;
  anchor?: ReviewCoverageAnchorDetail;
  /** A linked thread is mid-turn; a model call would judge a moving head. */
  agentRunning?: boolean;
  /** Read hint only. A new cursor refreshes evidence, never the verdict itself. */
  turnCursor?: string;
  threads: readonly ReviewCoverageThreadRef[];
  /**
   * Epoch ms after which a read stops waiting for a Decision Model answer and
   * reports it pending. One deadline shared by a whole board page bounds the
   * page's added latency however many PRs need a model call.
   */
  waitUntil?: number;
  /** Wait for the model's answer however long it takes. */
  waitForModel?: boolean;
  /** Fleet reads may join existing work, but never start a model job or persist a verdict. */
  readOnly?: boolean;
  /**
   * Called once when a Decision Model answer this read did not wait for
   * lands, so a caller can re-evaluate instead of blocking on the model.
   */
  onSettled?: () => void;
  /**
   * Optional deduplication key for `onSettled` on an in-flight model job.
   * Repeated reads with the same key attach at most one listener per job.
   */
  onSettledKey?: string;
}

export interface FactoryReviewCoverageEvaluationRequest extends Omit<ReviewCoverageRequest, "turnCursor"> {
  /** Optional registered project key used to resolve `projectDir` when omitted. */
  projectKey?: string;
}

export type EvaluateFactoryReviewCoverage = (
  request: FactoryReviewCoverageEvaluationRequest,
) => Promise<FactoryReviewCoverageSummary>;

/**
 * The review whose coverage counts: the newest settled (handled, no open
 * findings) review of this PR that ran. A newer review that is still open
 * is returned instead so its findings block readiness.
 */
export function selectReviewCoverageAnchor(reviews: readonly ThreadReview[]): ReviewCoverageAnchorDetail | undefined {
  let newestOpen: ThreadReview | undefined;
  let newestHandled: ThreadReview | undefined;
  for (const review of reviews) {
    if (review.couldNotRun || !review.context?.headCommit) continue;
    const evidenceKind = classifyReviewEvidence(review);
    // Ad hoc opinions (explicit record_review entries) never anchor managed review coverage.
    if (evidenceKind === "ad_hoc_opinion") continue;
    if (review.status === "open") {
      if (evidenceKind === "partial_or_invalid" && !review.items.some((item) => item.status === "open")) continue;
      if (!newestOpen || review.createdAt > newestOpen.createdAt) newestOpen = review;
    } else if (review.status === "handled" && evidenceKind === "managed_review") {
      // Partial or failed reviews never anchor settled coverage even if marked handled.
      if (!newestHandled || review.createdAt > newestHandled.createdAt) newestHandled = review;
    }
  }
  const chosen = newestOpen && (!newestHandled || newestOpen.createdAt > newestHandled.createdAt)
    ? newestOpen
    : newestHandled;
  if (!chosen) return undefined;
  const openFindings = chosen.status === "open"
    ? Math.max(1, chosen.items.filter((item) => item.status === "open").length)
    : 0;
  return {
    reviewId: chosen.id,
    reviewedHead: chosen.context!.headCommit!.toLowerCase(),
    ...(chosen.fixedThroughCommit ? { fixedThrough: chosen.fixedThroughCommit.toLowerCase() } : {}),
    settled: chosen.status === "handled" && openFindings === 0,
    openFindings,
    createdAt: chosen.createdAt,
    ...(chosen.title ? { title: chosen.title.slice(0, 200) } : {}),
    ...(chosen.summary ? { summary: chosen.summary.slice(0, 600) } : {}),
    findings: chosen.items.slice(0, 20).map((item) => ({ title: item.title.slice(0, 160), status: item.status })),
  };
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

type ModelVerdict = {
  verdict: "covered" | "needs_review";
  reasonCode: FactoryReviewCoverageReasonCode;
  reason: string;
  /** Set on unavailable answers so they are retried later. */
  retryAt?: number;
  /** The store kept a different decision over this one. Never cached. */
  outranked?: boolean;
};

// Different owners in one host can start in the same clock tick. Preserve
// epoch milliseconds but order ties before any async work, never on reply.
let lastStart = 0;
function evaluationStart(now: number): number {
  lastStart = Math.max(now, lastStart + 0.001);
  return lastStart;
}

export class FactoryReviewCoverageRuntime {
  private readonly deltas = new Map<string, Promise<ReviewCoverageGitDelta>>();
  private readonly verdicts = new Map<string, ModelVerdict>();
  // The cheap cursor indexes a digest only. Different cursors can resolve
  // to the same decision, even while the first model call is in flight.
  private readonly evidenceKeys = new Map<string, string>();
  private readonly retryEvidenceAt = new Map<string, number>();
  private readonly lastVerified = new Map<string, { startedAt: number; verdict: ModelVerdict }>();
  private readonly judgments = new Map<string, Promise<ModelVerdict>>();
  private readonly inFlight = new Map<string, Promise<ModelVerdict>>();
  private readonly inFlightNotifiers = new Map<string, Set<string>>();
  private readonly policies = new Map<string, {
    at: number;
    value: Promise<{ coverage?: FactoryReviewCoverageMode; alwaysHuman: readonly string[] }>;
  }>();
  private modelCalls = 0;
  private activeAsks = 0;
  private readonly askQueue: Array<() => void> = [];

  constructor(private readonly ports: FactoryReviewCoverageRuntimePorts) {}

  /** Decision Model calls started by this runtime, for tests and logs. */
  get modelCallCount(): number {
    return this.modelCalls;
  }

  private now(): number {
    return this.ports.now?.() ?? Date.now();
  }

  invalidatePolicy(projectDir: string): void {
    this.policies.delete(projectDir);
  }

  private async policy(projectDir: string | undefined) {
    if (!projectDir || !this.ports.readRepositoryPolicy) return { alwaysHuman: [] as readonly string[] };
    const cached = this.policies.get(projectDir);
    if (cached && this.now() - cached.at < POLICY_CACHE_MS) return await cached.value;
    const value = this.ports.readRepositoryPolicy(projectDir)
      .catch(() => ({ alwaysHuman: [] as readonly string[] }));
    boundedSet(this.policies, projectDir, { at: this.now(), value }, 32);
    return await value;
  }

  async coverageMode(projectDir?: string): Promise<FactoryReviewCoverageMode> {
    return this.resolveMode((await this.policy(projectDir)).coverage);
  }

  private resolveMode(coverage?: FactoryReviewCoverageMode): FactoryReviewCoverageMode {
    return resolveFactoryReviewCoverageMode({
      operatorRequiresExactHead: this.ports.operatorRequiresExactHead(),
      ...(isFactoryReviewCoverageMode(coverage) ? { repositoryMode: coverage } : {}),
    });
  }

  private delta(request: ReviewCoverageRequest, anchorSha: string): Promise<ReviewCoverageGitDelta> {
    const key = `${request.projectDir}\0${anchorSha}\0${request.currentHead}\0${request.baseSha ?? ""}`;
    const cached = this.deltas.get(key);
    if (cached) return cached;
    const reader = this.ports.readDelta ?? readReviewCoverageDelta;
    const value = reader({
      projectDir: request.projectDir!,
      anchorSha,
      currentHeadSha: request.currentHead,
      ...(request.baseSha ? { baseSha: request.baseSha } : {}),
    }).catch((): ReviewCoverageGitDelta => ({ unavailable: true, files: [], interdiff: [] }));
    boundedSet(this.deltas, key, value, MAX_DELTA_CACHE_ENTRIES);
    // An unreadable delta (commit not fetched yet) is retried on the next read.
    void value.then((delta) => {
      if (delta.unavailable && this.deltas.get(key) === value) this.deltas.delete(key);
    });
    return value;
  }

  async evaluate(request: ReviewCoverageRequest): Promise<FactoryReviewCoverageSummary> {
    // Other processes compare this with their own starts, so it must be the
    // wall clock. The performance clock keeps its offset from process start
    // through clock corrections and, on Linux, falls behind during suspend.
    const startedAt = evaluationStart(this.now());
    const currentHead = request.currentHead.toLowerCase();
    const policy = await this.policy(request.projectDir);
    const mode = this.resolveMode(policy.coverage);
    const anchor = request.anchor;
    const summary = (
      verdict: "covered" | "needs_review",
      reasonCode: FactoryReviewCoverageReasonCode,
      reason: string,
      judgedBy: FactoryReviewCoverageSummary["judgedBy"],
    ) => toReviewCoverageSummary({
      mode,
      verdict,
      reasonCode,
      reason,
      judgedBy,
      currentHead,
      ...(anchor ? { reviewedHead: anchor.fixedThrough ?? anchor.reviewedHead } : {}),
    });

    const base = { mode, currentHead, ...(anchor ? { anchor } : {}), alwaysHumanPatterns: policy.alwaysHuman };
    // Everything decided without Git: no review, open findings, exact head, strict mode.
    const early = evaluateReviewCoverageDeterministic(base);
    if (early.outcome !== "ask_model" && early.reasonCode !== "diff_unavailable") {
      return summary(early.outcome, early.reasonCode, early.reason, early.judgedBy);
    }
    if (!anchor || !request.projectDir) {
      return summary("needs_review", "diff_unavailable", "Change since review could not be verified", "deterministic");
    }
    const delta = await this.delta(request, anchor.fixedThrough ?? anchor.reviewedHead);
    const result = evaluateReviewCoverageDeterministic({ ...base, delta });
    if (result.outcome !== "ask_model") {
      return summary(result.outcome, result.reasonCode, result.reason, result.judgedBy);
    }
    const keyInput = {
      reviewId: anchor.reviewId,
      reviewedHead: anchor.reviewedHead,
      ...(anchor.fixedThrough ? { fixedThrough: anchor.fixedThrough } : {}),
      currentHead,
      ...(delta.mergeBase ? { mergeBase: delta.mergeBase } : {}),
      evaluatorVersion: FACTORY_REVIEW_COVERAGE_EVALUATOR_VERSION,
      policyHash: reviewCoveragePolicyHash({ mode, alwaysHumanPatterns: policy.alwaysHuman }),
    };
    const input = buildReviewCoverageDecisionInput({
      anchor,
      files: result.files,
      logicLines: result.logicLines,
      interdiff: buildReviewCoverageInterdiffExcerpt(delta.interdiff, { alwaysHumanPatterns: policy.alwaysHuman }),
      turns: [],
    });
    const scopeKey = reviewCoverageCacheKey({
      ...keyInput,
      evidenceHash: digest([request.prKey, input]),
    });
    const readKey = JSON.stringify([scopeKey, request.threads, request.turnCursor]);
    const cacheKey = this.ports.readPostReviewTurns
      ? this.evidenceKeys.get(readKey)
      : scopeKey;
    const verified = (verdict: ModelVerdict) => {
      if (verdict.retryAt === undefined && verdict.reasonCode !== "decision_model_pending"
        && (this.lastVerified.get(scopeKey)?.startedAt ?? -1) < startedAt) {
        boundedSet(this.lastVerified, scopeKey, { startedAt, verdict }, MAX_VERDICT_CACHE_ENTRIES);
      }
      return verdict;
    };
    const known = cacheKey && this.knownVerdict(request.prKey, cacheKey);
    if (known) {
      verified(known);
      return summary(known.verdict, known.reasonCode, known.reason, "decision_model");
    }
    if (request.agentRunning) {
      // Display only. The separate running gate blocks action until the
      // turn ends, when the new cursor must still be read.
      const previous = this.lastVerified.get(scopeKey)?.verdict;
      if (previous) return summary(previous.verdict, previous.reasonCode, previous.reason, "decision_model");
      return summary("needs_review", "agent_running", "Agent is still changing this PR; coverage is checked when it stops", "pending");
    }

    if ((this.retryEvidenceAt.get(readKey) ?? 0) > this.now()) {
      return summary("needs_review", "decision_model_pending", "Post-review history could not be verified", "pending");
    }
    // A fleet read can join a writable job. A writable reader must never
    // inherit a fleet-only cache miss.
    const jobKey = request.readOnly && !this.inFlight.has(readKey) ? "fleet:" + readKey : readKey;
    let job = this.inFlight.get(jobKey);
    if (!job && request.readOnly && cacheKey && !this.judgments.has(cacheKey)) {
      return summary("needs_review", "decision_model_pending", "Review coverage needs evaluation", "pending");
    }
    if (!job) {
      job = this.evaluateEvidence(request, anchor.createdAt, input, scopeKey, readKey, startedAt)
        .then(verified)
        .finally(() => {
          this.inFlight.delete(jobKey);
          this.inFlightNotifiers.delete(jobKey);
        });
      this.inFlight.set(jobKey, job);
    }
    const notifyWhenSettled = () => {
      const onSettled = request.onSettled;
      if (!onSettled) return;
      const listenerKey = request.onSettledKey;
      if (listenerKey !== undefined) {
        let keys = this.inFlightNotifiers.get(jobKey);
        if (keys?.has(listenerKey)) return;
        if (!keys) {
          keys = new Set();
          this.inFlightNotifiers.set(jobKey, keys);
        }
        keys.add(listenerKey);
      }
      const fire = () => {
        try {
          onSettled();
        } catch (error) {
          this.ports.log?.("review coverage settled listener failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      void job.then(fire, fire);
    };
    const waitMs = request.waitForModel
      ? undefined
      : request.waitUntil !== undefined
        ? Math.max(0, request.waitUntil - this.now())
        : this.ports.modelWaitMs ?? DEFAULT_MODEL_WAIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = waitMs === undefined
      ? await job
      : waitMs === 0
        ? await Promise.race([job, Promise.resolve(undefined)])
        : await Promise.race([
          job,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), waitMs);
          }),
        ]).finally(() => clearTimeout(timer));
    if (!answered) {
      notifyWhenSettled();
      return summary("needs_review", "decision_model_pending", "Checking whether the review covers the new head", "pending");
    }
    return summary(answered.verdict, answered.reasonCode, answered.reason,
      answered.reasonCode === "decision_model_pending" ? "pending" : "decision_model");
  }

  private knownVerdict(prKey: string, cacheKey: string): ModelVerdict | undefined {
    const memory = this.verdicts.get(cacheKey);
    if (memory && (memory.retryAt === undefined || memory.retryAt > this.now())) return memory;
    if (memory) this.verdicts.delete(cacheKey);
    let stored: FactoryReviewCoverageVerdictRow | undefined;
    try {
      stored = this.ports.verdicts?.read(prKey, cacheKey);
    } catch {
      stored = undefined;
    }
    if (!stored) return undefined;
    const verdict: ModelVerdict = {
      verdict: stored.verdict,
      reasonCode: stored.reasonCode as FactoryReviewCoverageReasonCode,
      reason: clampFactoryReviewCoverageReason(stored.reason),
    };
    boundedSet(this.verdicts, cacheKey, verdict, MAX_VERDICT_CACHE_ENTRIES);
    return verdict;
  }

  private async evaluateEvidence(
    request: ReviewCoverageRequest,
    since: number,
    input: ReturnType<typeof buildReviewCoverageDecisionInput>,
    scopeKey: string,
    readKey: string,
    startedAt: number,
  ): Promise<ModelVerdict> {
    if (this.ports.readPostReviewTurns) {
      const turns = await this.ports.readPostReviewTurns({
        threads: request.threads,
        reviewId: request.anchor!.reviewId,
        since,
        limit: REVIEW_COVERAGE_MAX_TURNS,
      }).catch(() => undefined);
      if (!turns) {
        // No digest for partial history. An unchanged cursor must retry.
        boundedSet(this.retryEvidenceAt, readKey, this.now() + EVIDENCE_RETRY_MS, MAX_VERDICT_CACHE_ENTRIES);
        return { verdict: "needs_review", reasonCode: "decision_model_pending", reason: "Post-review history could not be verified" };
      }
      this.retryEvidenceAt.delete(readKey);
      input.postReviewTurns = decisionTurns(turns);
    }
    // The verdict store relies on this shape: a key that extends another by
    // ":" judged the same change with more post-review evidence.
    const cacheKey = input.postReviewTurns.length
      ? scopeKey + ":" + digest(input.postReviewTurns)
      : scopeKey;
    if (this.ports.readPostReviewTurns) {
      boundedSet(this.evidenceKeys, readKey, cacheKey, MAX_VERDICT_CACHE_ENTRIES);
      const known = this.knownVerdict(request.prKey, cacheKey);
      if (known) return known;
    }
    let job = this.judgments.get(cacheKey);
    if (!job) {
      if (request.readOnly) {
        return { verdict: "needs_review", reasonCode: "decision_model_pending", reason: "Review coverage needs evaluation" };
      }
      job = this.judge(request, input, cacheKey, startedAt).finally(() => this.judgments.delete(cacheKey));
      this.judgments.set(cacheKey, job);
    }
    const answer = await job;
    if (!answer.outranked || !this.ports.readPostReviewTurns) return answer;
    // Another owner stored a newer decision while the model answered. Read
    // the history again so an approval that predates a repair is not returned
    // over the repair's verdict. Read-only: this never asks the model again,
    // and unchanged evidence returns the answer just cached.
    return this.evaluateEvidence({ ...request, readOnly: true }, since, input, scopeKey, readKey, startedAt);
  }

  private async judge(
    request: ReviewCoverageRequest,
    input: Record<string, unknown>,
    cacheKey: string,
    startedAt: number,
  ): Promise<ModelVerdict> {
    let port: ReviewCoverageDecisionPort | undefined;
    try {
      port = await this.ports.resolveDecisionPort?.();
    } catch {
      port = undefined;
    }
    if (!port) return this.remember(request, cacheKey, startedAt, combineModelAnswer(undefined));
    let answer: ReviewCoverageModelAnswer | { error: unknown };
    if (this.activeAsks >= MAX_CONCURRENT_MODEL_CALLS) {
      await new Promise<void>((resolve) => this.askQueue.push(resolve));
    }
    this.activeAsks += 1;
    this.modelCalls += 1;
    try {
      answer = await port.ask(input, AbortSignal.timeout(MODEL_TIMEOUT_MS));
    } catch (error) {
      answer = { error };
      this.ports.log?.("review coverage decision failed", {
        provider: port.label,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.activeAsks -= 1;
      this.askQueue.shift()?.();
    }
    const combined = combineModelAnswer(answer);
    return this.remember(request, cacheKey, startedAt, combined);
  }

  private remember(
    request: ReviewCoverageRequest,
    cacheKey: string,
    startedAt: number,
    combined: ReturnType<typeof combineModelAnswer>,
  ): ModelVerdict {
    const persisted = this.knownVerdict(request.prKey, cacheKey);
    if (persisted) return persisted;
    const persist = combined.reasonCode !== "decision_model_unavailable";
    const verdict: ModelVerdict = persist
      ? combined
      : { ...combined, retryAt: this.now() + UNAVAILABLE_RETRY_MS };
    let outranked = false;
    if (persist) {
      try {
        const recorded = this.ports.verdicts?.record({
          prKey: request.prKey,
          headOid: request.currentHead.toLowerCase(),
          cacheKey,
          verdict: combined.verdict,
          reasonCode: combined.reasonCode,
          reason: clampFactoryReviewCoverageReason(combined.reason),
          judgedAt: startedAt,
        });
        // Another owner can finish the same decision between read and
        // insert. Return the winning row to all readers, including this one.
        if (recorded === false) {
          const winner = this.knownVerdict(request.prKey, cacheKey);
          if (winner) return winner;
          outranked = true;
        }
      } catch (error) {
        this.ports.log?.("review coverage verdict not stored", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    boundedSet(this.verdicts, cacheKey, verdict, MAX_VERDICT_CACHE_ENTRIES);
    return outranked ? { ...verdict, outranked } : verdict;
  }
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Match only whole status exchanges. An instruction to fix CI, or a report
// that also describes a change, is still evidence even if checks passed.
const STATUS_REQUEST = /^(?:(?:please )?(?:check|watch|monitor|report|verify|get) )?(?:the )?(?:ci|checks|pr|build|status)(?: (?:checks|status|results))?[.?!]?$/i;
const STATUS_REPORT = /^(?:(?:all |the )?(?:ci|checks|build|tests|workflows|ci checks)(?: (?:are|is|have|has))? )?(?:green|passing|passed|successful|succeeded|pending|running|failed|failing)[.!]?$/i;

function statusReport(text: string): boolean {
  const report = text.trim().replace(/(?: (?:for|on) (?:PR )?#\d+)?(?: (?:at|on) `?[0-9a-f]{7,64}`?)?[.!]?$/i, "");
  return STATUS_REPORT.test(report);
}

function statusOnly(turn: ReviewCoveragePostReviewTurn): boolean {
  return (!turn.request || STATUS_REQUEST.test(turn.request.trim()) || statusReport(turn.request))
    && (!turn.outcome || statusReport(turn.outcome));
}

function decisionTurns(turns: readonly ReviewCoveragePostReviewTurn[]): ReviewCoveragePostReviewTurn[] {
  return turns.filter((turn) => !statusOnly(turn)).slice(-REVIEW_COVERAGE_MAX_TURNS).map((turn) => ({
    request: turn.request.slice(0, TURN_TEXT_MAX_CHARS),
    outcome: turn.outcome.slice(0, TURN_TEXT_MAX_CHARS),
  }));
}

/** The Decision Model input. Bounded: ≤20 findings, ≤12 turns, ≤12k chars of interdiff. */
export function buildReviewCoverageDecisionInput(params: {
  anchor: ReviewCoverageAnchorDetail;
  files: readonly ReviewCoverageClassifiedFile[];
  logicLines: number;
  interdiff: string;
  turns: readonly ReviewCoveragePostReviewTurn[];
}) {
  return {
    review: {
      kind: "managed_review",
      reviewedAt: new Date(params.anchor.createdAt).toISOString(),
      ...(params.anchor.title ? { scope: params.anchor.title } : {}),
      ...(params.anchor.summary ? { summary: params.anchor.summary } : {}),
      findingsSettled: params.anchor.settled,
      findings: params.anchor.findings,
    },
    postReviewChange: {
      files: params.files.slice(0, 60).map((file) => ({
        path: file.path,
        class: file.pathClass,
        insideReviewedFiles: file.insideReviewedFootprint,
        linesAdded: file.added,
        linesRemoved: file.deleted,
      })),
      ...(params.files.length > 60 ? { moreFiles: params.files.length - 60 } : {}),
      logicLinesChanged: params.logicLines,
      interdiff: params.interdiff,
    },
    postReviewTurns: decisionTurns(params.turns),
  };
}

function questionsForProviders(): OpenAIDecisionQuestion[] {
  return FACTORY_REVIEW_COVERAGE_DECISION_V1.questions.map((question) => {
    if (question.type === "choice") {
      return {
        type: "choice",
        name: question.name,
        instructions: question.instructions,
        choices: question.choices.map((choice) => ({
          value: choice.value,
          ...(choice.description ? { description: choice.description } : {}),
        })),
      };
    }
    if (question.type === "score") {
      return {
        type: "score",
        name: question.name,
        instructions: question.instructions,
        levels: question.levels.map((level) => ({ label: level.label })),
      };
    }
    return { type: "predicate", name: question.name, instructions: question.instructions };
  });
}

/**
 * Reads normalized decision answers (OpenAI Decisions and System One share
 * one answer shape) into the coverage answer. A predicate is true at
 * probability ≥ 0.5. A score with level probabilities reads as the highest
 * level that holds at least `RISK_TAIL_PROBABILITY` of the mass at or above
 * it, so a split answer never averages a real high-risk read down to medium.
 * A bare score rounds to the nearest level, up at the midpoint.
 */
const RISK_TAIL_PROBABILITY = 0.3;

function conservativeRiskLevel(probabilities: unknown): string | undefined {
  if (!Array.isArray(probabilities)) return undefined;
  const byLabel = new Map<string, number>();
  for (const entry of probabilities) {
    if (!entry || typeof entry !== "object") continue;
    const { label, probability } = entry as { label?: unknown; probability?: unknown };
    if (typeof label !== "string" || typeof probability !== "number" || !Number.isFinite(probability)) continue;
    byLabel.set(label, Math.max(0, probability));
  }
  const total = [...byLabel.values()].reduce((sum, value) => sum + value, 0);
  if (total <= 0) return undefined;
  let tail = 0;
  for (let index = FACTORY_REVIEW_COVERAGE_RISK_LEVELS.length - 1; index >= 0; index -= 1) {
    const level = FACTORY_REVIEW_COVERAGE_RISK_LEVELS[index]!;
    tail += (byLabel.get(level) ?? 0) / total;
    if (tail >= RISK_TAIL_PROBABILITY) return level;
  }
  return FACTORY_REVIEW_COVERAGE_RISK_LEVELS[0];
}

export function readReviewCoverageAnswers(answers: readonly unknown[]): ReviewCoverageModelAnswer {
  const out: ReviewCoverageModelAnswer = {};
  for (const raw of answers) {
    if (!raw || typeof raw !== "object") continue;
    const answer = raw as Partial<RegisteredDecisionAnswer> & Record<string, unknown>;
    const name = typeof answer.name === "string" ? answer.name : undefined;
    if (name === "coverage" || name === "dominant_change") {
      if (typeof answer.choice === "string") out[name] = answer.choice;
    } else if (name === "narrative_matches_diff") {
      const probability = typeof answer.probability === "number" ? answer.probability : undefined;
      if (probability !== undefined && Number.isFinite(probability)) out.narrative_matches_diff = probability >= 0.5;
      else if (typeof answer.value === "boolean") out.narrative_matches_diff = answer.value;
    } else if (name === "residual_risk") {
      const score = typeof answer.score === "number" ? answer.score : undefined;
      const conservative = conservativeRiskLevel(answer.probabilities);
      if (conservative) {
        out.residual_risk = conservative;
      } else if (score !== undefined && Number.isFinite(score)) {
        const index = Math.min(
          FACTORY_REVIEW_COVERAGE_RISK_LEVELS.length - 1,
          Math.max(0, Math.floor(score + 0.5)),
        );
        out.residual_risk = FACTORY_REVIEW_COVERAGE_RISK_LEVELS[index];
      } else if (typeof answer.label === "string") {
        out.residual_risk = answer.label;
      }
    }
  }
  return out;
}

/** System caller identity for Factory's internal Decision Model usage lines. */
export const FACTORY_DECISIONS_USAGE_CALLER: OpenAIDecisionCaller = {
  backend: "system",
  threadId: "Factory",
};
export const FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID = "system:factory-review-coverage";

/**
 * The configured Decision Model for coverage questions: the operator's
 * active model first, then other credentialed providers. Never a heuristic:
 * with no provider ready, coverage fails closed to the exact-head check.
 */
export async function resolveReviewCoverageDecisionPort(options: {
  settings: DecisionSettingsReader;
  fetchImpl?: typeof globalThis.fetch;
  recordUsage?: OpenAIDecisionsUsageRecorder;
}): Promise<ReviewCoverageDecisionPort | undefined> {
  const questions = questionsForProviders();
  const prefix = `${FACTORY_REVIEW_COVERAGE_DECISION_V1.instructions}`;
  const resolved = resolveDecisionModelSettings(options.settings.resolveDecisionModelSettings());

  const systemOne = async (provider: "local" | "jev", label: string): Promise<ReviewCoverageDecisionPort | undefined> => {
    if (!isDecisionProviderEnabled(options.settings, provider)) return undefined;
    if (provider === "local" && resolved.model !== "local") return undefined;
    const target = await readSystemOneTarget(options.settings, provider);
    if (!target?.endpoint || (provider === "jev" && !target.apiKey)) return undefined;
    return {
      label,
      async ask(input, signal) {
        const request = buildSystemOneDecisionRequest({ questions, prefix, input });
        const result = await postSystemOneDecision({
          target,
          request,
          questions,
          signal,
          ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
        });
        if (!result.ok) throw new Error(`${label} decision failed (${result.code}).`);
        return readReviewCoverageAnswers(result.answers);
      },
    };
  };

  const openAI = async (): Promise<ReviewCoverageDecisionPort | undefined> => {
    if (!isDecisionProviderEnabled(options.settings, "openai")) return undefined;
    const apiKey = (await options.settings.resolveOpenAIDecisionsApiKey())?.trim();
    if (!apiKey) return undefined;
    const account = options.settings.resolveOpenAIDecisionsSettings();
    return {
      label: "OpenAI Decisions",
      async ask(input, signal) {
        const body = buildOpenAIDecisionsRequestBody({
          questions,
          prefix,
          input,
          promptCacheKey: `factory-review-coverage-v${FACTORY_REVIEW_COVERAGE_DECISION_V1.version}`,
          safetyIdentifier: "factory-review-coverage",
        });
        const result = await postOpenAIDecision({
          body,
          apiKey,
          ...(account.organizationId ? { organizationId: account.organizationId } : {}),
          ...(account.projectId ? { projectId: account.projectId } : {}),
          ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
          signal,
          timeoutMs: MODEL_TIMEOUT_MS,
          maxRetries: 0,
        });
        options.recordUsage?.({
          caller: FACTORY_DECISIONS_USAGE_CALLER,
          decisionId: FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID,
          version: FACTORY_REVIEW_COVERAGE_DECISION_V1.version,
          apiKey,
          attempts: result.attempts,
        });
        if (!result.ok) throw new Error(`OpenAI Decisions failed (${result.code}).`);
        const answers = result.body.answers;
        return readReviewCoverageAnswers(Array.isArray(answers) ? answers : []);
      },
    };
  };

  if (resolved.model === "local") {
    return (await systemOne("local", "Clef (local)")) ?? (await systemOne("jev", "Jev")) ?? (await openAI());
  }
  return (await systemOne("jev", "Jev")) ?? (await openAI());
}

/**
 * Turn summaries from a protocol thread read: each user message after the
 * review starts a turn, and the last assistant message before the next user
 * message is its outcome. Text is truncated and never stored.
 */
export function summarizePostReviewTurns(
  messages: ReadonlyArray<Pick<AppServerThreadMessage, "role" | "text" | "createdAt" | "origin">>,
  since: number,
  limit: number = REVIEW_COVERAGE_MAX_TURNS,
  observer?: { prKey: string; reviewId: string },
): ReviewCoveragePostReviewTurn[] {
  const start = messages.findIndex((message) => message.createdAt !== undefined && message.createdAt >= since);
  if (start < 0) return [];
  const turns: ReviewCoveragePostReviewTurn[] = [];
  let current: ReviewCoveragePostReviewTurn | undefined;
  const flat = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, TURN_TEXT_MAX_CHARS);
  for (const message of messages.slice(start)) {
    if (message.role === "user") {
      // A successful one-shot CI watch supplies a generated prompt with
      // timestamps and SHAs. Keep any substantive reply to that prompt.
      const automation = message.origin?.prAutomation;
      if (observer && automation?.prKey !== observer.prKey && message.origin?.reviewAutoFix?.reviewId !== observer.reviewId) {
        current = undefined;
        continue;
      }
      const success = automation?.kind === "watch" && automation.outcome === "success";
      current = { request: success ? "" : flat(message.text), outcome: "" };
      turns.push(current);
    } else if (current) {
      current.outcome = flat(message.text);
    }
  }
  return turns.filter((turn) => !statusOnly(turn)).slice(-limit);
}
