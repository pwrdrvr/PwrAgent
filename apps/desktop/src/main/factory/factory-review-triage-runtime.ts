import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  FactoryAutopilotEngine,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  buildBatchScoringRequest,
  buildHunkTagDecisionRequest,
  buildReviewTriageSnapshot,
  capBatchFindings,
  classifyUnitCategoryHeuristic,
  extractPrClaimsHeuristic,
  parseUnifiedDiffToUnits,
  resolveReviewDiffScope,
  routeReviewBatches,
  type BatchScoreCandidate,
  type FactoryDiffUnit,
} from "@pwragent/owner-core/factory-review-triage";
import { matchAlwaysHumanPaths } from "@pwragent/owner-core/factory-policy";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import {
  FACTORY_REVIEW_HUNK_CATEGORIES,
  FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH,
  resolveEffectiveReviewPolicy,
  type FactoryReviewClaims,
  type FactoryReviewHunkCategory,
  type FactoryReviewTier1ProviderPreference,
  type FactoryReviewTriageBatch,
  type FactoryReviewTriageFinding,
  type FactoryReviewTriageProvider,
  type FactoryReviewTriageSnapshot,
} from "@pwragent/shared/factory-review-triage";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { runGitCommand } from "../app-server/git-executable";
import { postSystemOne, type SystemOneTarget } from "../decision/system-one";
import {
  isDecisionProviderEnabled,
  readSystemOneTarget,
  resolveDefaultDecisionProvider,
  type DecisionSettingsReader,
} from "../openai-decisions/decision-provider-targets";

const DEFAULT_GIT_TIMEOUT_MS = 5_000;
const MAX_DIFF_BYTES = 1_048_576; // 1 MiB cap on read diff
const MAX_CONCURRENT_TIER1_CALLS = 6;
const ESTIMATED_USD_PER_JEV_CALL = 0.0003;

export interface ReviewTriageGitPort {
  isAncestor(projectDir: string, ancestorOid: string, descendantOid: string): Promise<boolean>;
  countCommits(projectDir: string, fromOid: string, toOid: string): Promise<number>;
  readCommitSubject(projectDir: string, oid: string): Promise<string>;
  readDiff(projectDir: string, fromOid: string | undefined, toOid: string): Promise<string>;
  readRepoRules(projectDir: string): Promise<string | undefined>;
}

export interface ReviewTriageDecisionPort {
  provider: FactoryReviewTriageProvider;
  modelLabel: string;
  estimateCallUsd: number;
  tagUnit(unit: FactoryDiffUnit): Promise<FactoryReviewHunkCategory | undefined>;
  scoreBatch(input: {
    category: FactoryReviewHunkCategory;
    files: readonly string[];
    hunks: number;
    diffExcerpt: string;
    claims: FactoryReviewClaims;
    repoRulesSummary?: string;
    alwaysHumanMatches: readonly string[];
  }): Promise<{
    concernScore: number;
    driftScore: number;
    riskScore: number;
    categoryConcernScore: number;
    repoRuleScore: number;
    note?: string;
  }>;
  extractClaims?(input: {
    title: string;
    body?: string;
    changedFiles: readonly string[];
  }): Promise<FactoryReviewClaims | undefined>;
}

export interface ReviewTriageTier2Port {
  reviewBatch(input: {
    run: FactoryRun;
    headOid: string;
    batch: FactoryReviewTriageBatch;
    diffExcerpt: string;
    claims: FactoryReviewClaims;
    maxFindings: number;
  }): Promise<{
    findings: FactoryReviewTriageFinding[];
    estimatedUsd: number;
    statusLabel?: string;
    hostLabel?: string;
    remote?: boolean;
  }>;
}

export interface RunTwoTierReviewTriageInput {
  engine: FactoryAutopilotEngine;
  projectKey: string;
  runId: string;
  projectDir: string;
  headOid: string;
  baseOid?: string;
  prTitle?: string;
  prBody?: string;
  changedFiles?: readonly string[];
  previousTouchedCategories?: readonly FactoryReviewHunkCategory[];
  git?: ReviewTriageGitPort;
  decision?: ReviewTriageDecisionPort;
  tier2?: ReviewTriageTier2Port;
  now?: () => number;
}

export interface RunTwoTierReviewTriageResult {
  snapshot: FactoryReviewTriageSnapshot;
  transition: FactoryAutopilotTransitionResult;
}

function cleanGitEnv(): Record<string, string | undefined> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return { ...env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" };
}

/**
 * Default Git port using `git merge-base --is-ancestor`, `git rev-list --count`,
 * `git log -1`, and `git diff --unified=3`. Fails closed (`false`) on any
 * ancestry error so a rebase or shallow history never uses an unsafe delta.
 */
export function createGitReviewTriagePort(): ReviewTriageGitPort {
  return {
    async isAncestor(projectDir, ancestorOid, descendantOid): Promise<boolean> {
      if (!isGitObjectId(ancestorOid) || !isGitObjectId(descendantOid)) return false;
      try {
        await runGitCommand(projectDir, ["merge-base", "--is-ancestor", ancestorOid, descendantOid], {
          env: cleanGitEnv(),
          timeout: DEFAULT_GIT_TIMEOUT_MS,
          maxBuffer: 16_384,
        });
        return true;
      } catch {
        return false;
      }
    },

    async countCommits(projectDir, fromOid, toOid): Promise<number> {
      if (!isGitObjectId(fromOid) || !isGitObjectId(toOid)) return 1;
      try {
        const result = await runGitCommand(projectDir, ["rev-list", "--count", `${fromOid}..${toOid}`], {
          env: cleanGitEnv(),
          timeout: DEFAULT_GIT_TIMEOUT_MS,
          maxBuffer: 16_384,
        });
        const parsed = Number.parseInt(result.stdout.trim(), 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
      } catch {
        return 1;
      }
    },

    async readCommitSubject(projectDir, oid): Promise<string> {
      if (!isGitObjectId(oid)) return `Commit ${oid.slice(0, 7)}`;
      try {
        const result = await runGitCommand(projectDir, ["log", "-1", "--format=%s", oid], {
          env: cleanGitEnv(),
          timeout: DEFAULT_GIT_TIMEOUT_MS,
          maxBuffer: 16_384,
        });
        return result.stdout.trim() || `Commit ${oid.slice(0, 7)}`;
      } catch {
        return `Commit ${oid.slice(0, 7)}`;
      }
    },

    async readDiff(projectDir, fromOid, toOid): Promise<string> {
      if (!isGitObjectId(toOid)) return "";
      const args = fromOid && isGitObjectId(fromOid)
        ? ["diff", "--unified=3", `${fromOid}..${toOid}`]
        : ["show", "--format=", "--unified=3", toOid];
      try {
        const result = await runGitCommand(projectDir, args, {
          env: cleanGitEnv(),
          timeout: 15_000,
          maxBuffer: MAX_DIFF_BYTES,
        });
        return result.stdout;
      } catch {
        return "";
      }
    },

    async readRepoRules(projectDir): Promise<string | undefined> {
      try {
        const text = await readFile(path.join(projectDir, "AGENTS.md"), "utf8");
        return text.trim().slice(0, 2_000) || undefined;
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Resolves a System One (Local Clef or TypeSafe Jev) Tier-1 decision adapter
 * from PwrAgent's configured decision model settings. Falls back cleanly to a
 * deterministic heuristic port when no remote/local System One server is ready.
 */
export async function resolveTier1DecisionPort(options: {
  settings: DecisionSettingsReader;
  preference?: FactoryReviewTier1ProviderPreference;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<ReviewTriageDecisionPort> {
  const preference = options.preference ?? "auto";
  const resolved = await pickSystemOneProvider(options.settings, preference);
  if (!resolved) {
    return createHeuristicDecisionPort();
  }
  return createSystemOneReviewDecisionPort({
    provider: resolved.provider,
    modelLabel: resolved.modelLabel,
    target: resolved.target,
    estimateCallUsd: resolved.provider === "local_clef"
      ? 0
      : ESTIMATED_USD_PER_JEV_CALL,
    fetchImpl: options.fetchImpl,
  });
}

async function pickSystemOneProvider(
  settings: DecisionSettingsReader,
  preference: FactoryReviewTier1ProviderPreference,
): Promise<{
  provider: "local_clef" | "typesafe_jev";
  modelLabel: string;
  target: SystemOneTarget;
} | undefined> {
  const tryLocal = async () => {
    if (!isDecisionProviderEnabled(settings, "local")) return undefined;
    const target = await readSystemOneTarget(settings, "local");
    if (!target?.endpoint) return undefined;
    return { provider: "local_clef" as const, modelLabel: "Clef (local)", target };
  };
  const tryJev = async () => {
    if (!isDecisionProviderEnabled(settings, "jev")) return undefined;
    const target = await readSystemOneTarget(settings, "jev");
    if (!target?.apiKey) return undefined;
    return { provider: "typesafe_jev" as const, modelLabel: "Jev", target };
  };

  if (preference === "local_clef") return await tryLocal();
  if (preference === "typesafe_jev") return await tryJev();

  const defaultProvider = await resolveDefaultDecisionProvider(settings);
  if (defaultProvider === "local") {
    return (await tryLocal()) ?? (await tryJev());
  }
  if (defaultProvider === "jev") {
    return (await tryJev()) ?? (await tryLocal());
  }
  return (await tryJev()) ?? (await tryLocal());
}

/**
 * System One HTTP adapter (Local Clef or TypeSafe Jev) for Tier-1 hunk tagging
 * and parallel category-batch scoring.
 */
export function createSystemOneReviewDecisionPort(options: {
  provider: "local_clef" | "typesafe_jev" | "openai_decisions";
  modelLabel: string;
  target: SystemOneTarget;
  estimateCallUsd: number;
  fetchImpl?: typeof globalThis.fetch;
}): ReviewTriageDecisionPort {
  async function ask(state: unknown, questions: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await postSystemOne(
      options.target,
      { state, questions },
      { signal: AbortSignal.timeout(20_000), fetch: options.fetchImpl },
    );
    if (!response.ok) {
      throw new Error(`${options.modelLabel} returned HTTP ${response.status}.`);
    }
    const body = await response.json() as Record<string, unknown>;
    return (body.answers && typeof body.answers === "object" && !Array.isArray(body.answers)
      ? body.answers
      : body) as Record<string, unknown>;
  }

  return {
    provider: options.provider,
    modelLabel: options.modelLabel,
    estimateCallUsd: options.estimateCallUsd,

    async tagUnit(unit): Promise<FactoryReviewHunkCategory | undefined> {
      const request = buildHunkTagDecisionRequest(unit);
      const answers = await ask(request.state, request.questions);
      const entry = answers.category as Record<string, unknown> | undefined;
      const choice = typeof entry?.choice === "string"
        ? entry.choice
        : typeof entry?.answer === "string"
          ? entry.answer
          : undefined;
      return isValidCategory(choice) ? choice : undefined;
    },

    async scoreBatch(input) {
      const request = buildBatchScoringRequest(input);
      const answers = await ask(request.state, request.questions);
      const readNoul = (key: string): number => {
        const entry = answers[key] as Record<string, unknown> | undefined;
        const value = entry?.noul ?? entry?.value ?? entry?.probability ?? entry?.score;
        return typeof value === "number" && Number.isFinite(value)
          ? Math.max(0, Math.min(1, value))
          : 0;
      };
      return {
        concernScore: readNoul("general_concern"),
        driftScore: readNoul("claim_drift"),
        riskScore: readNoul("overall_risk"),
        categoryConcernScore: readNoul("category_concern"),
        repoRuleScore: readNoul("repo_rule_violation"),
      };
    },
  };
}

/**
 * Deterministic fallback scorer used when no fast decision provider is online.
 * Scores conservatively on sensitive categories so real risks are not silently skipped.
 */
export function createHeuristicDecisionPort(): ReviewTriageDecisionPort {
  return {
    provider: "heuristic",
    modelLabel: "Heuristic (local)",
    estimateCallUsd: 0,
    async tagUnit(unit) {
      return classifyUnitCategoryHeuristic(unit.path, unit.diff);
    },
    async scoreBatch(input) {
      const baseRisk =
        input.category === "auth" ? 0.78
          : input.category === "database" ? 0.68
            : input.category === "API" ? 0.52
              : input.category === "deps/CI" ? 0.55
                : input.category === "logic" ? (input.hunks >= 4 ? 0.56 : 0.28)
                  : input.category === "UI" ? (input.hunks >= 5 ? 0.52 : 0.24)
                    : input.category === "tests" ? 0.18
                      : 0.08;
      return {
        concernScore: baseRisk,
        driftScore: Math.max(0, baseRisk - 0.15),
        riskScore: baseRisk,
        categoryConcernScore: baseRisk,
        repoRuleScore: input.alwaysHumanMatches.length > 0 ? 0.9 : 0.1,
        note: input.alwaysHumanMatches.length > 0
          ? "Protected path (alwaysHuman). Full independent review required."
          : baseRisk >= 0.5
            ? `Flagged ${input.category} changes (${input.hunks} ${input.hunks === 1 ? "unit" : "units"}) for independent review.`
            : "Matches stated PR scope with low estimated risk.",
      };
    },
  };
}

/**
 * Runs the complete Tier-1 cheap-first triage + selective Tier-2 agent review
 * pipeline for a PR head commit and persists the result in a single atomic
 * `review_triage_completed` transition on `FactoryAutopilotEngine`.
 */
export async function runTwoTierReviewTriage(
  input: RunTwoTierReviewTriageInput,
): Promise<RunTwoTierReviewTriageResult> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const run = input.engine.readRun(input.projectKey, input.runId);
  if (!run) {
    throw new Error(`Factory run ${input.runId} was not found.`);
  }

  const git = input.git ?? createGitReviewTriagePort();
  const decision = input.decision ?? createHeuristicDecisionPort();
  const reviewPolicy = resolveEffectiveReviewPolicy(run.policy.review);
  const headOid = input.headOid.trim().toLowerCase();
  const baseOid = (input.baseOid ?? run.baseOid)?.trim().toLowerCase();
  const lastReviewedHeadOid = run.review.lastReviewedHeadOid?.trim().toLowerCase();

  // 1. Ancestry & scope resolution (fail closed to full_fallback on rebase/force-push).
  let lastReviewedIsAncestor: boolean | undefined;
  let commitsSinceLastReview: number | undefined;
  if (lastReviewedHeadOid && lastReviewedHeadOid !== headOid) {
    lastReviewedIsAncestor = await git.isAncestor(input.projectDir, lastReviewedHeadOid, headOid);
    if (lastReviewedIsAncestor) {
      commitsSinceLastReview = await git.countCommits(input.projectDir, lastReviewedHeadOid, headOid);
    }
  }
  const totalPrCommits = baseOid
    ? await git.countCommits(input.projectDir, baseOid, headOid)
    : 1;

  const scopeResolution = resolveReviewDiffScope({
    headOid,
    baseOid,
    lastReviewedHeadOid,
    lastReviewedIsAncestor,
    laterRounds: reviewPolicy.laterRounds,
    commitsSinceLastReview,
    totalPrCommits,
  });

  // 2. Read diff, commit message, and repo rules in parallel.
  const [diffText, commitMessage, repoRulesSummary] = await Promise.all([
    git.readDiff(input.projectDir, scopeResolution.rangeFrom, scopeResolution.rangeTo),
    git.readCommitSubject(input.projectDir, headOid),
    git.readRepoRules(input.projectDir),
  ]);

  const parsedDiff = parseUnifiedDiffToUnits(diffText);
  const allChangedFiles = [...new Set([...(input.changedFiles ?? run.changedFiles), ...parsedDiff.files])];

  // 3. Extract PR claims (model extraction when available, else deterministic heuristic).
  let tier1Calls = 0;
  let claims: FactoryReviewClaims;
  if (decision.extractClaims) {
    tier1Calls += 1;
    claims = (await decision.extractClaims({
      title: input.prTitle ?? run.title,
      body: input.prBody,
      changedFiles: allChangedFiles,
    }).catch(() => undefined)) ?? extractPrClaimsHeuristic({
      title: input.prTitle ?? run.title,
      body: input.prBody,
      changedFiles: allChangedFiles,
    });
  } else {
    claims = extractPrClaimsHeuristic({
      title: input.prTitle ?? run.title,
      body: input.prBody,
      changedFiles: allChangedFiles,
    });
  }

  // 4. Tag every diff unit in parallel with bounded concurrency.
  const taggedUnits = await mapBounded(
    parsedDiff.units,
    MAX_CONCURRENT_TIER1_CALLS,
    async (unit) => {
      tier1Calls += 1;
      const modelCategory = await decision.tagUnit(unit).catch(() => undefined);
      const category = modelCategory ?? classifyUnitCategoryHeuristic(unit.path, unit.diff);
      return { unit, category };
    },
  );

  // Group tagged units into category batches.
  const grouped = new Map<FactoryReviewHunkCategory, { units: FactoryDiffUnit[]; files: Set<string> }>();
  for (const { unit, category } of taggedUnits) {
    const bucket = grouped.get(category) ?? { units: [], files: new Set<string>() };
    bucket.units.push(unit);
    bucket.files.add(unit.path);
    grouped.set(category, bucket);
  }

  // 5. Score category batches in parallel against claims, AGENTS.md rules, and alwaysHuman paths.
  const scoredCandidates = await mapBounded(
    [...grouped.entries()],
    MAX_CONCURRENT_TIER1_CALLS,
    async ([category, bucket]): Promise<BatchScoreCandidate> => {
      const files = [...bucket.files];
      const alwaysHumanMatches = matchAlwaysHumanPaths(files, run.policy);
      const diffExcerpt = bucket.units.map((unit) => `${unit.path}\n${unit.diff}`).join("\n\n").slice(0, 6_000);
      tier1Calls += 1;
      let scored: Awaited<ReturnType<ReviewTriageDecisionPort["scoreBatch"]>>;
      try {
        scored = await decision.scoreBatch({
          category,
          files,
          hunks: bucket.units.length,
          diffExcerpt,
          claims,
          repoRulesSummary,
          alwaysHumanMatches,
        });
      } catch {
        // Fail conservatively on provider error: do not silently mark unscored code clean.
        scored = {
          concernScore: reviewPolicy.threshold,
          driftScore: 0,
          riskScore: reviewPolicy.threshold,
          categoryConcernScore: reviewPolicy.threshold,
          repoRuleScore: alwaysHumanMatches.length > 0 ? 1 : 0,
          note: "Tier-1 scorer unavailable; routed conservatively for independent review.",
        };
      }
      const peak = Math.max(
        scored.concernScore,
        scored.driftScore,
        scored.riskScore,
        scored.categoryConcernScore,
        scored.repoRuleScore,
      );
      return {
        category,
        hunks: bucket.units.length,
        files,
        score: peak,
        concernScore: scored.concernScore,
        driftScore: scored.driftScore,
        riskScore: scored.riskScore,
        categoryConcernScore: scored.categoryConcernScore,
        repoRuleScore: scored.repoRuleScore,
        note: scored.note ?? summarizeBatchReason(category, scored, reviewPolicy.threshold, alwaysHumanMatches),
      };
    },
  );

  // Add untouched categories as `skip` ("Not in delta") rows when in delta mode.
  if (scopeResolution.scope === "delta" && scopeResolution.lastReviewedHeadOid) {
    const priorCategories = new Set<FactoryReviewHunkCategory>([
      ...(input.previousTouchedCategories ?? []),
      ...(run.review.triage?.batches.map((batch) => batch.category) ?? []),
    ]);
    for (const prevCategory of priorCategories) {
      if (grouped.has(prevCategory)) continue;
      scoredCandidates.push({
        category: prevCategory,
        hunks: 0,
        files: [],
        score: null,
        note: `Unchanged since ${scopeResolution.lastReviewedHeadOid.slice(0, 7)}`,
        skippedInDelta: true,
      });
    }
  }

  const routing = routeReviewBatches({
    candidates: scoredCandidates,
    allChangedFiles,
    policy: run.policy,
  });

  const tier1DurationMs = Math.max(0, now() - startedAt);
  const tier1EstimatedUsd = tier1Calls * decision.estimateCallUsd;

  // 6. Selective Tier-2 agent review ONLY for flagged `agent` batches (capped by maxAgentBatches).
  const allFindings: FactoryReviewTriageFinding[] = [];
  let tier2EstimatedUsd = 0;
  let tier2StatusLabel = routing.tier2SkippedClean
    ? "skipped"
    : routing.humanBatches.length > 0 && routing.agentBatches.length === 0
      ? "full independent review required"
      : "awaiting agent review";
  let runningOnPeer: { hostLabel: string; remote: boolean } | undefined;

  if (input.tier2 && routing.agentBatches.length > 0) {
    const tier2StartedAt = now();
    const tier2Results = await Promise.all(
      routing.agentBatches.map(async (batch) => {
        const bucket = grouped.get(batch.category);
        const diffExcerpt = bucket
          ? bucket.units.map((unit) => `${unit.path}\n${unit.diff}`).join("\n\n").slice(0, 12_000)
          : "";
        return await input.tier2!.reviewBatch({
          run,
          headOid,
          batch,
          diffExcerpt,
          claims,
          maxFindings: FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH,
        });
      }),
    );
    for (const res of tier2Results) {
      allFindings.push(...res.findings);
      tier2EstimatedUsd += Math.max(0, res.estimatedUsd);
      if (res.hostLabel) {
        runningOnPeer = { hostLabel: res.hostLabel, remote: Boolean(res.remote) };
      }
      if (res.statusLabel) {
        tier2StatusLabel = res.statusLabel;
      }
    }
    const tier2ElapsedSec = Math.max(1, Math.round((now() - tier2StartedAt) / 1_000));
    if (tier2StatusLabel === "awaiting agent review") {
      tier2StatusLabel = `completed in ${tier2ElapsedSec}s`;
    }
  }

  const snapshot = buildReviewTriageSnapshot({
    scopeResolution,
    commitMessage,
    unitMode: parsedDiff.unitMode,
    totalUnits: parsedDiff.units.length,
    claims,
    routing,
    tier1: {
      provider: decision.provider,
      modelLabel: decision.modelLabel,
      calls: tier1Calls,
      estimatedUsd: tier1EstimatedUsd,
      durationMs: tier1DurationMs,
    },
    tier2: {
      estimatedUsd: tier2EstimatedUsd,
      statusLabel: tier2StatusLabel,
      ...(runningOnPeer ? { runningOnPeer } : {}),
    },
    findings: capBatchFindings(allFindings, FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH),
    previousCommits: run.review.triage?.commitsTable,
    now: now(),
  });

  const transition = input.engine.applyEvent(input.projectKey, input.runId, {
    kind: "review_triage_completed",
    headOid,
    triage: snapshot,
    at: now(),
  });

  return { snapshot, transition };
}

function summarizeBatchReason(
  category: FactoryReviewHunkCategory,
  scores: {
    concernScore: number;
    driftScore: number;
    riskScore: number;
    categoryConcernScore: number;
    repoRuleScore: number;
  },
  threshold: number,
  alwaysHumanMatches: readonly string[],
): string {
  if (alwaysHumanMatches.length > 0) {
    return "Protected path (alwaysHuman). Full independent review required.";
  }
  if (scores.driftScore >= threshold) {
    return `${category} changes diverge from stated PR claims (drift).`;
  }
  if (scores.repoRuleScore >= threshold) {
    return `Potential repository rule concern in ${category} changes.`;
  }
  if (Math.max(scores.concernScore, scores.riskScore, scores.categoryConcernScore) >= threshold) {
    return `Elevated ${category} risk flagged for independent agent review.`;
  }
  return "Matches stated PR intent with low estimated risk.";
}

function isValidCategory(value: string | undefined): value is FactoryReviewHunkCategory {
  return value !== undefined && (FACTORY_REVIEW_HUNK_CATEGORIES as readonly string[]).includes(value);
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index]!);
      }
    }),
  );
  return results;
}
