import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { deriveFactoryEvidence } from "@pwragent/owner-core/factory-evidence";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  DECISION_JEV_ENDPOINT,
  DECISION_JEV_US_ENDPOINT,
  TYPESAFE_JEV_PROVIDER,
} from "@pwragent/shared/decision-models";
import { OPENAI_FACTORY_DECISION_MAX_USD } from "@pwragent/shared/factory-landing-risk";
import { formatReviewTriageUsd } from "@pwragent/shared/factory-review-triage";
import { OPENAI_DECISIONS_MODEL, priceOpenAIDecisionsUsage } from "@pwragent/shared/openai-decisions";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { buildPwrAgentOpenAIDecisionsToolDefinitions } from "../agent-tools/pwragent-openai-decisions-agent-tools";
import type { GithubPrLiveSnapshot } from "../factory/factory-autopilot-live-pr";
import { factoryDecisionAuthority } from "../factory/factory-decision-authority";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import {
  createOpenAIDecisionsReviewPort,
  createSystemOneReviewDecisionPort,
  resolveTier1DecisionPort,
} from "../factory/factory-review-triage-runtime";
import { createFactoryRiskAssessor, type FactoryRiskInput } from "../factory/factory-risk-assessment";
import { createRecoveryClassifier } from "../factory-recovery-classifier";
import { batchUsage, batchWakeupText } from "../openai-decisions/decision-batches";
import { OpenAIDecisionsService } from "../openai-decisions/openai-decisions-service";
import { buildSystemOneDecisionRequest, postSystemOneDecision } from "../openai-decisions/system-one-decisions";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { OpenAIDecisionStore } from "../storage/openai-decision-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { usageMoney } from "../../renderer/src/features/federation-activity/usage-activity-presentation";

const CALLER = { backend: "codex" as const, threadId: "thread-pricing" };
const JEV_KEY = "sk-test-typesafe-jev-pricing-0123456789";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function riskInput(): FactoryRiskInput {
  const path = "docs/guide.md";
  const live: GithubPrLiveSnapshot = {
    headOid: HEAD,
    baseOid: BASE,
    lifecycle: "open",
    draft: false,
    checksPassedAtHead: true,
    title: "Document installation",
    additions: 1,
    deletions: 0,
    fileCount: 1,
    changedFiles: [path],
    humanApprovals: [],
    reviewComments: [],
    mergeableState: "clean",
    patchFiles: [{ path, status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+Install" }],
  };
  return {
    projectKey: "project",
    repository: "owner/repo",
    prNumber: 1,
    prUrl: "https://github.com/owner/repo/pull/1",
    caller: { backend: "codex", threadId: "worker" },
    threadRef: "pwragent://thread/worker?backend=codex",
    policy: defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
    evidence: deriveFactoryEvidence({
      repositoryId: "repo",
      pullRequest: { number: 1, url: "https://github.com/owner/repo/pull/1", title: "Document installation", firstParty: true, lifecycle: "open", draft: false },
      revision: { headOid: HEAD, baseOid: BASE },
      requiredChecks: [],
      checks: [{ kind: "test", name: "Build", headOid: HEAD, status: "current", source: "github" }],
      checkContextsComplete: true,
      checksTruncated: false,
      checkRollup: "SUCCESS",
      reviews: [],
      reviewCoverage: "complete",
    }),
    live,
    ready: true,
    settledReviews: [],
    reviewedHeadOid: HEAD,
  };
}

describe("decision pricing pre-fix invariants", () => {
  it("retains System One usage in postSystemOneDecision", async () => {
    const questions = [{ type: "predicate" as const, name: "billing", instructions: "Is this billing?" }];
    const request = buildSystemOneDecisionRequest({ questions, input: "invoice" });
    const result = await postSystemOneDecision({
      target: { endpoint: DECISION_JEV_ENDPOINT, model: "jev-latest", apiKey: JEV_KEY },
      request,
      questions,
      fetch: async () => Response.json({
        model: "jev-1.16.0",
        answers: { billing: { type: "noul", noul: 0.98 } },
        usage: { input_tokens: 120, output_tokens: 12 },
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect((result as Record<string, unknown>).usage).toEqual({ input_tokens: 120, output_tokens: 12 });
  });

  it("prices TypeSafe Jev responses from validated usage and writes a typesafe_jev ledger line", async () => {
    const db = openInMemoryStateDb();
    const lines: ThreadUsageLineRecord[] = [];
    try {
      const service = new OpenAIDecisionsService({
        store: new OpenAIDecisionStore(db),
        readApiKey: async () => undefined,
        readSystemOneTarget: async (provider) => provider === "jev"
          ? { endpoint: DECISION_JEV_ENDPOINT, model: "jev-latest", apiKey: JEV_KEY }
          : undefined,
        readAccountSettings: () => ({}),
        profileId: () => "test-profile",
        recordUsageLines: async (batch) => { lines.push(...batch); },
        now: () => Date.UTC(2026, 11, 26, 12, 0, 0),
        fetch: async () => Response.json({
          model: "jev-1.16.0",
          answers: { billing: { type: "noul", noul: 0.98 } },
          usage: { input_tokens: 120, output_tokens: 12 },
        }),
      });
      const result = await service.invoke(CALLER, {
        definition: {
          provider: "jev",
          questions: [{ type: "predicate", name: "billing", instructions: "Is this billing?" }],
        },
        input: "invoice",
      });
      expect(result.usage).toMatchObject({
        inputTokens: 120,
        outputTokens: 12,
        priceStatus: "estimated",
        estimatedCostUsd: 0.00000252,
      });
      await service.flushUsage();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        provider: "typesafe_jev",
        model: "jev-1.16.0",
        inputTokens: 120,
        outputTokens: 12,
        outputCostMicros: 0,
        priceStatus: "priced",
      });
      expect(lines[0]!.totalCostMicros).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("accepts concrete versioned Jev responses for jev-latest authority in risk assessment and settles once", async () => {
    const settle = vi.fn(async (_actualUsd: number) => {});
    const assess = createFactoryRiskAssessor({
      readLivePrSnapshot: async () => riskInput().live,
      resolveDecisionAuthority: async () => ({
        provider: "jev",
        model: "jev-latest",
        maxUsd: 0.05,
        prepareDispatch: async () => () => {},
        settle,
      }),
      invokeFactoryAssessment: async () => ({
        provider: "jev",
        model: "jev-1.16.0",
        name: "factory_pr_review_v1",
        version: 1,
        answers: [
          { type: "choice", name: "impact", choice: "limited", confidence: 1 },
          { type: "choice", name: "regression_risk", choice: "low", confidence: 1 },
          { type: "score", name: "evidence_coverage", score: 3, confidence: 1 },
        ],
        usage: {
          inputTokens: 120,
          outputTokens: 12,
          priceStatus: "estimated",
          estimatedCostUsd: 0.00000252,
        },
      }),
    });
    const result = await assess(riskInput());
    expect(result.assessment.status).toBe("assessed");
    expect(result.assessment.spendStatus).toBe("estimated");
    expect(result.assessment.spendUsd).toBe(0.00000252);
    expect(settle).toHaveBeenCalledExactlyOnceWith(0.00000252);
  });

  it("accepts concrete versioned Jev responses for jev-latest authority in recovery classifier and settles once", async () => {
    const settle = vi.fn(async (_actualUsd: number) => {});
    const reserveSpend = vi.fn(async () => settle);
    const classify = createRecoveryClassifier(
      {
        invoke: async (_caller, _args, _signal, _progress, authority) => {
          (await authority!.prepareDispatch())();
          return {
            provider: "jev",
            model: "jev-1.16.0",
            answers: [{ type: "choice", name: "cause", choice: "transient", confidence: 1 }],
            usage: {
              inputTokens: 120,
              outputTokens: 12,
              priceStatus: "estimated",
              estimatedCostUsd: 0.00000252,
            },
          };
        },
      },
      {
        resolveDecisionModelSettings: () => ({ model: "jev", jev: { model: "jev-latest", apiKeyId: "ak_jev" } }),
        resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
        resolveOpenAIDecisionsApiKey: async () => undefined,
        resolveDecisionApiKey: async () => undefined,
        hasDecisionApiKey: async () => true,
        hasOpenAIDecisionsApiKey: async () => false,
      },
      reserveSpend,
    );
    const out = await classify({
      event: {
        backend: "codex",
        threadId: "worker",
        projectKey: "project",
        threadRef: "pwragent://thread/worker?backend=codex",
        pr: {} as never,
        canAdmit: async () => true,
      },
      automation: {
        mode: "live",
        paused: false,
        excludedThreadRefs: [],
        repairAuthority: "auto_push",
        spendUsd: 5,
        planDigest: "plan-1",
        jevMaxUsd: 0.05,
        models: { decision: "jev-latest" },
      },
      claimId: "claim-1",
      authorize: async () => {},
      reserved: vi.fn(),
      definition: { questions: [{ type: "choice", name: "cause", instructions: "?", choices: [{ value: "transient" }, { value: "regression" }] }] },
      input: { jobs: [] },
    });
    expect(out.estimatedUsd).toBe(0.00000252);
    expect(settle).toHaveBeenCalledExactlyOnceWith(0.00000252);
  });

  it("does not round small positive billable OpenAI Decisions costs away to zero", () => {
    const price = priceOpenAIDecisionsUsage({
      inputTokens: 10,
      cachedTokens: 10,
      cacheWriteTokens: 0,
      outputTokens: 2,
      reasoningTokens: 0,
    });
    expect(price.status).toBe("priced");
    if (price.status !== "priced") throw new Error("expected priced");
    expect(price.totalCostMicros).toBeGreaterThan(0);
    expect(OPENAI_DECISIONS_MODEL).toBe("gpt-6-luna");
  });

  it("does not emit estimatedCostUsd: 0 for unpriced batches or round away sub-micro batch costs", () => {
    const unpriced = batchUsage([{ index: 0, ok: true, usage: { inputTokens: 120, outputTokens: 12, priceStatus: "unavailable" } }]);
    expect(unpriced.priceStatus).toBe("unavailable");
    expect("estimatedCostUsd" in unpriced).toBe(false);

    const tiny = batchUsage([{ index: 0, ok: true, usage: { inputTokens: 10, outputTokens: 2, priceStatus: "estimated", estimatedCostUsd: 0.00000021 } }]);
    expect(tiny.priceStatus).toBe("estimated");
    expect((tiny as { estimatedCostUsd?: number }).estimatedCostUsd).toBe(0.00000021);
  });

  it("does not round positive micro-costs to $0.00 or $0.000 in usage displays", () => {
    expect(usageMoney(2)).not.toBe("$0.00");
    expect(formatReviewTriageUsd(0.00005)).not.toBe("$0.000");
  });
});

describe("decision pricing end-to-end fixtures", () => {
  const PROMO_NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
  const POST_PROMO_NOW = Date.UTC(2027, 0, 1, 0, 0, 0);
  const QUESTION = { type: "predicate" as const, name: "billing", instructions: "Is this billing?" };
  const OPENAI_KEY = "sk-test-openai-decisions-pricing-key-0123456789";
  const spentTodayUsd = (store: SqliteFactoryLaunchSpendStore, project: string, now: number) =>
    store.used(project, Math.floor(now / 86_400_000)) / 1_000_000;

  it("prices TypeSafe Jev across promo, post-promo, and US-only endpoints while failing safe on unpriced responses", async () => {
    const scenarios = [
      {
        label: "jev-1.16.0 promo global",
        provider: "jev" as const,
        endpoint: DECISION_JEV_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "jev-1.16.0", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 1_000_000, output_tokens: 50_000 } },
        expectedUsage: { inputTokens: 1_000_000, outputTokens: 50_000, priceStatus: "estimated", estimatedCostUsd: 0.021 },
        expectLedger: true,
        expectedMicros: 21_000,
      },
      {
        label: "jev-1.16.0 promo US-only (1.1x)",
        provider: "jev" as const,
        endpoint: DECISION_JEV_US_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "jev-1.16.0", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 1_000_000, output_tokens: 50_000 } },
        expectedUsage: { inputTokens: 1_000_000, outputTokens: 50_000, priceStatus: "estimated", estimatedCostUsd: 0.0231 },
        expectLedger: true,
        expectedMicros: 23_100,
      },
      {
        label: "jev-1.16.0 post-promo global",
        provider: "jev" as const,
        endpoint: DECISION_JEV_ENDPOINT,
        now: POST_PROMO_NOW,
        body: { model: "jev-1.16.0", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 1_000_000, output_tokens: 50_000 } },
        expectedUsage: { inputTokens: 1_000_000, outputTokens: 50_000, priceStatus: "estimated", estimatedCostUsd: 0.042 },
        expectLedger: true,
        expectedMicros: 42_000,
      },
      {
        label: "jev-1.14.0 standard US-only (1.1x)",
        provider: "jev" as const,
        endpoint: DECISION_JEV_US_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "jev-1.14.0", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 1_000_000, output_tokens: 100 } },
        expectedUsage: { inputTokens: 1_000_000, outputTokens: 100, priceStatus: "estimated", estimatedCostUsd: 0.0462 },
        expectLedger: true,
        expectedMicros: 46_200,
      },
      {
        label: "ambiguous alias retains counts and fails safe",
        provider: "jev" as const,
        endpoint: DECISION_JEV_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "jev-latest", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 500, output_tokens: 10 } },
        expectedUsage: { inputTokens: 500, outputTokens: 10, priceStatus: "unavailable", priceUnavailableCode: "ambiguous-alias" },
        expectLedger: true,
        expectedMicros: 0,
      },
      {
        label: "unknown model retains counts and fails safe",
        provider: "jev" as const,
        endpoint: DECISION_JEV_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "jev-2.0.0", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 500, output_tokens: 10 } },
        expectedUsage: { inputTokens: 500, outputTokens: 10, priceStatus: "unavailable", priceUnavailableCode: "unpriced-model" },
        expectLedger: true,
        expectedMicros: 0,
      },
      {
        label: "unknown regional endpoint retains counts and fails safe",
        provider: "jev" as const,
        endpoint: "https://api.eu.typesafe.ai/v1/systemone",
        now: PROMO_NOW,
        body: { model: "jev-1.16.0", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 500, output_tokens: 10 } },
        expectedUsage: { inputTokens: 500, outputTokens: 10, priceStatus: "unavailable", priceUnavailableCode: "unpriced-endpoint" },
        expectLedger: true,
        expectedMicros: 0,
      },
      {
        label: "local Clef retains counts, stays unpriced, and skips Jev ledger",
        provider: "local" as const,
        endpoint: "http://127.0.0.1:8080/v1/systemone",
        now: PROMO_NOW,
        body: { model: "clef-local", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 500, output_tokens: 10 } },
        expectedUsage: { inputTokens: 500, outputTokens: 10, priceStatus: "unavailable", priceUnavailableCode: "local-model" },
        expectLedger: false,
        expectedMicros: 0,
      },
      {
        label: "missing usage fails safe without fabricating tokens or ledger writes",
        provider: "jev" as const,
        endpoint: DECISION_JEV_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "jev-1.16.0", answers: { billing: { type: "noul", noul: 0.9 } } },
        expectedUsage: { priceStatus: "unavailable", priceUnavailableCode: "usage-missing" },
        expectLedger: false,
        expectedMicros: 0,
      },
      {
        label: "malformed usage records an unpriced ledger row without fabricating token counts",
        provider: "jev" as const,
        endpoint: DECISION_JEV_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "jev-1.16.0", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: -5, output_tokens: 1.5 } },
        expectedUsage: { priceStatus: "unavailable", priceUnavailableCode: "usage-malformed" },
        expectLedger: true,
        expectedMicros: 0,
      },
      {
        label: "whitespace-only model fails safe without persisting whitespace into ledger model",
        provider: "jev" as const,
        endpoint: DECISION_JEV_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "   ", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 100, output_tokens: 10 } },
        expectedUsage: { inputTokens: 100, outputTokens: 10, priceStatus: "unavailable", priceUnavailableCode: "missing-model" },
        expectLedger: true,
        expectedMicros: 0,
      },
      {
        label: "padded model id trims cleanly in priced ledger row",
        provider: "jev" as const,
        endpoint: DECISION_JEV_ENDPOINT,
        now: PROMO_NOW,
        body: { model: "  jev-1.16.0  ", answers: { billing: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 1_000_000, output_tokens: 5 } },
        expectedUsage: { inputTokens: 1_000_000, outputTokens: 5, priceStatus: "estimated", estimatedCostUsd: 0.021 },
        expectLedger: true,
        expectedMicros: 21_000,
      },
    ];

    for (const scenario of scenarios) {
      const db = openInMemoryStateDb();
      const lines: ThreadUsageLineRecord[] = [];
      try {
        const service = new OpenAIDecisionsService({
          store: new OpenAIDecisionStore(db),
          readApiKey: async () => undefined,
          readSystemOneTarget: async (provider) => provider === scenario.provider
            ? { endpoint: scenario.endpoint, model: scenario.provider === "jev" ? "jev-latest" : "clef-local", apiKey: scenario.provider === "jev" ? JEV_KEY : undefined }
            : undefined,
          readAccountSettings: () => ({}),
          profileId: () => "test-profile",
          recordUsageLines: async (batch) => { lines.push(...batch); },
          now: () => scenario.now,
          fetch: async () => Response.json(scenario.body),
        });
        const out = await service.invoke(CALLER, {
          definition: { provider: scenario.provider, questions: [QUESTION] },
          input: "invoice",
        });
        expect(out.usage, scenario.label).toMatchObject(scenario.expectedUsage);
        if (scenario.expectedUsage.priceStatus === "unavailable") {
          expect("estimatedCostUsd" in (out.usage as Record<string, unknown>), scenario.label).toBe(false);
        }
        await service.flushUsage();
        if (scenario.expectLedger) {
          expect(lines, scenario.label).toHaveLength(1);
          expect(lines[0]!.provider, scenario.label).toBe(TYPESAFE_JEV_PROVIDER);
          expect(lines[0]!.totalCostMicros, scenario.label).toBe(scenario.expectedMicros);
          expect(lines[0]!.outputCostMicros, scenario.label).toBe(0);
          if (lines[0]!.model !== undefined) {
            expect(lines[0]!.model, scenario.label).toBe(lines[0]!.model.trim());
            expect(lines[0]!.model.length, scenario.label).toBeGreaterThan(0);
          }
          if (scenario.expectedUsage.priceUnavailableCode === "usage-malformed") {
            expect(lines[0]!.priceStatus).toBe("unpriced");
            expect(lines[0]!.priceUnavailableReason).toBe("insufficient-token-breakdown");
            expect(lines[0]!.totalTokens).toBe(0);
          }
        } else {
          expect(lines, scenario.label).toHaveLength(0);
        }
      } finally {
        db.close();
      }
    }
  });

  it("persists typesafe_jev and openai_decisions separately in SqliteOverlayStore without rounding small costs to zero", async () => {
    const db = openInMemoryStateDb();
    try {
      const overlay = new SqliteOverlayStore(db);
      const service = new OpenAIDecisionsService({
        store: new OpenAIDecisionStore(db),
        readApiKey: async () => OPENAI_KEY,
        readSystemOneTarget: async (provider) => provider === "jev"
          ? { endpoint: DECISION_JEV_ENDPOINT, model: "jev-latest", apiKey: JEV_KEY }
          : undefined,
        readAccountSettings: () => ({}),
        profileId: () => "test-profile",
        recordUsageLines: async (lines) => { await overlay.upsertThreadUsageLines({ lines }); },
        now: () => PROMO_NOW,
        fetch: async (url) => {
          if (String(url).includes("typesafe.ai")) {
            return Response.json({
              model: "jev-1.16.0",
              answers: { billing: { type: "noul", noul: 0.95 } },
              usage: { input_tokens: 10, output_tokens: 2 },
            });
          }
          return Response.json({
            id: "resp_small",
            model: OPENAI_DECISIONS_MODEL,
            answers: [{ type: "predicate", name: "billing", value: true, confidence: 0.9 }],
            usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 10 }, output_tokens: 2 },
          });
        },
      });

      const jevOut = await service.invoke(CALLER, { definition: { provider: "jev", questions: [QUESTION] }, input: "a" });
      const openaiOut = await service.invoke(CALLER, { definition: { provider: "openai", questions: [QUESTION] }, input: "a" });
      expect(jevOut.usage).toMatchObject({ priceStatus: "estimated", estimatedCostUsd: 0.00000021 });
      expect(openaiOut.usage).toMatchObject({ priceStatus: "estimated", estimatedCostUsd: 0.0000001 });
      await service.flushUsage();

      const ledger = await overlay.readThreadPricing(CALLER);
      expect(ledger.lines).toHaveLength(2);
      const jevLine = ledger.lines.find((line) => line.provider === TYPESAFE_JEV_PROVIDER);
      const openaiLine = ledger.lines.find((line) => line.provider === "openai_decisions");
      expect(jevLine).toMatchObject({
        provider: "typesafe_jev",
        model: "jev-1.16.0",
        inputTokens: 10,
        outputTokens: 2,
        outputCostMicros: 0,
        totalCostMicros: 1,
        priceStatus: "priced",
      });
      expect(openaiLine).toMatchObject({
        provider: "openai_decisions",
        model: OPENAI_DECISIONS_MODEL,
        inputTokens: 10,
        cachedInputTokens: 10,
        outputTokens: 2,
        outputCostMicros: 0,
        totalCostMicros: 1,
        priceStatus: "priced",
      });
      expect(ledger.summaries.map((summary) => summary.provider).sort()).toEqual(["openai_decisions", "typesafe_jev"]);
    } finally {
      db.close();
    }
  });

  it("accumulates exact picodollars in OpenAIDecisionsUsageBatcher so 50 tiny calls do not inflate by 1 micro each", async () => {
    const db = openInMemoryStateDb();
    try {
      const overlay = new SqliteOverlayStore(db);
      const service = new OpenAIDecisionsService({
        store: new OpenAIDecisionStore(db),
        readApiKey: async () => OPENAI_KEY,
        readSystemOneTarget: async (provider) => provider === "jev"
          ? { endpoint: DECISION_JEV_ENDPOINT, model: "jev-latest", apiKey: JEV_KEY }
          : undefined,
        readAccountSettings: () => ({}),
        profileId: () => "test-profile",
        recordUsageLines: async (lines) => { await overlay.upsertThreadUsageLines({ lines }); },
        usageFlushCount: 100,
        now: () => PROMO_NOW,
        fetch: async (url) => {
          if (String(url).includes("typesafe.ai")) {
            return Response.json({
              model: "jev-1.16.0",
              answers: { billing: { type: "noul", noul: 0.95 } },
              usage: { input_tokens: 10, output_tokens: 2 },
            });
          }
          return Response.json({
            id: "resp_small_batch",
            model: OPENAI_DECISIONS_MODEL,
            answers: [{ type: "predicate", name: "billing", value: true, confidence: 0.9 }],
            usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 10 }, output_tokens: 2 },
          });
        },
      });

      // 50 x 10 tokens @ $0.021/M = 500 * 21_000 = 10_500_000 picodollars -> 11 micros (NOT 50 micros!)
      for (let i = 0; i < 50; i += 1) {
        await service.invoke(CALLER, { definition: { provider: "jev", questions: [QUESTION] }, input: `j-${i}` });
      }
      // 50 x 10 cached tokens @ $0.01/M = 500 * 10_000 = 5_000_000 picodollars -> 5 micros (NOT 50 micros!)
      for (let i = 0; i < 50; i += 1) {
        await service.invoke(CALLER, { definition: { provider: "openai", questions: [QUESTION] }, input: `o-${i}` });
      }
      await service.flushUsage();

      const ledger = await overlay.readThreadPricing(CALLER);
      const jevLine = ledger.lines.find((line) => line.provider === TYPESAFE_JEV_PROVIDER)!;
      const openaiLine = ledger.lines.find((line) => line.provider === "openai_decisions")!;
      expect(jevLine.inputTokens).toBe(500);
      expect(jevLine.totalCostMicros).toBe(11);
      expect(openaiLine.inputTokens).toBe(500);
      expect(openaiLine.cachedInputTokens).toBe(500);
      expect(openaiLine.totalCostMicros).toBe(5);
    } finally {
      db.close();
    }
  });

  it("formats batch wakeup text accurately for small costs and omits cost when unpriced", () => {
    const baseRecord = {
      batchId: "b1",
      caller: CALLER,
      decisionId: "dec-1",
      name: "triage",
      version: 1,
      provider: "jev" as const,
      model: "jev-1.16.0",
      count: 2,
      concurrency: 2,
      detail: "compact" as const,
      background: true,
      controller: new AbortController(),
      state: "completed" as const,
      createdAt: PROMO_NOW,
      updatedAt: PROMO_NOW,
      succeeded: 2,
      failed: 0,
      skipped: 0,
      resultsFile: "/tmp/b1.jsonl",
      results: [
        { index: 0, ok: true as const, usage: { inputTokens: 10, outputTokens: 2, priceStatus: "estimated" as const, estimatedCostUsd: 0.00000021 } },
        { index: 1, ok: true as const, usage: { inputTokens: 10, outputTokens: 2, priceStatus: "estimated" as const, estimatedCostUsd: 0.00000021 } },
      ],
    };
    const pricedText = batchWakeupText(baseRecord);
    expect(pricedText).toContain("Estimated API cost $0.00000042.");
    expect(pricedText).not.toContain("$0.00.");

    const unpricedText = batchWakeupText({
      ...baseRecord,
      batchId: "b2",
      count: 1,
      succeeded: 1,
      results: [
        { index: 0, ok: true as const, usage: { inputTokens: 100, outputTokens: 10, priceStatus: "unavailable" as const, priceUnavailableReason: "ambiguous-alias" } },
      ],
    });
    expect(unpricedText).not.toContain("Estimated API cost");
  });

  it("settles Factory risk reservations exactly once, preserves ceilings when unpriced/mismatched, and blocks future plans on overrun", async () => {
    const db = openInMemoryStateDb();
    try {
      const spendStore = new SqliteFactoryLaunchSpendStore(db);
      const spend = factoryLaunchSpend(
        spendStore,
        async (_project, _thread, charge) => ({ spendUsd: 5, planDigest: charge.planDigest }),
        () => PROMO_NOW,
      );
      const settings = (jevModel: string, openai = false) => ({
        resolveDecisionModelSettings: () => openai
          ? { model: "off" as const, jev: { enabled: false }, local: { enabled: false } }
          : { model: "jev" as const, jev: { enabled: true, model: jevModel, apiKeyId: "ak_jev" }, local: { enabled: false } },
        resolveOpenAIDecisionsSettings: () => ({ enabled: openai, apiKeyId: openai ? "ak_openai" : undefined }),
        resolveOpenAIDecisionsApiKey: async () => openai ? OPENAI_KEY : undefined,
        resolveDecisionApiKey: async () => openai ? undefined : JEV_KEY,
        hasOpenAIDecisionsApiKey: async () => openai,
        hasDecisionApiKey: async () => !openai,
      });
      const makeAssessor = (opts: {
        jevModel: string;
        configuredModel: string;
        provider?: "jev" | "openai";
        planDigest: string;
        jevMaxUsd?: number;
        response: Record<string, unknown>;
      }) => {
        const provider = opts.provider ?? "jev";
        const resolveDecisionAuthority = factoryDecisionAuthority(settings(opts.jevModel, provider === "openai"), {
          readRiskAutomation: async () => ({
            mode: "live",
            paused: false,
            spendUsd: spend.remaining("project", 5),
            dailySpendUsd: 5,
            planDigest: opts.planDigest,
            ...(provider === "jev" ? { jevMaxUsd: opts.jevMaxUsd ?? 0.05 } : {}),
            models: { decision: opts.configuredModel },
          }),
          reserveSpend: spend.reserveSpend,
        });
        return createFactoryRiskAssessor({
          readLivePrSnapshot: async () => riskInput().live,
          resolveDecisionAuthority,
          invokeFactoryAssessment: async (_caller, authority) => {
            (await authority.prepareDispatch())();
            return opts.response;
          },
        });
      };

      const answers = [
        { type: "choice", name: "impact", choice: "limited", confidence: 1 },
        { type: "choice", name: "regression_risk", choice: "low", confidence: 1 },
        { type: "score", name: "evidence_coverage", score: 3, confidence: 1 },
      ];

      // 1. jev-latest -> jev-1.16.0 settles once to ceil micros (3 micros) and releases $0.05 ceiling.
      const jevPriced = await makeAssessor({
        jevModel: "jev-latest",
        configuredModel: "jev-latest",
        planDigest: "plan-jev-priced",
        response: {
          provider: "jev", model: "jev-1.16.0", name: "factory_pr_review_v1", version: 1, answers,
          usage: { inputTokens: 120, outputTokens: 12, priceStatus: "estimated", estimatedCostUsd: 0.00000252 },
        },
      })(riskInput());
      expect(jevPriced.assessment.status).toBe("assessed");
      expect(jevPriced.assessment.model).toBe("jev-1.16.0");
      expect(jevPriced.assessment.reservedUsd).toBe(0.05);
      expect(jevPriced.assessment.spendUsd).toBe(0.00000252);
      expect(spentTodayUsd(spendStore, "project", PROMO_NOW)).toBe(0.000003);

      // 2. Ambiguous alias response ("jev-latest") stays unpriced and retains the full $0.05 ceiling.
      const jevAlias = await makeAssessor({
        jevModel: "jev-latest",
        configuredModel: "jev-latest",
        planDigest: "plan-jev-alias",
        response: {
          provider: "jev", model: "jev-latest", name: "factory_pr_review_v1", version: 1, answers,
          usage: { inputTokens: 120, outputTokens: 12, priceStatus: "unavailable", priceUnavailableReason: "ambiguous-alias" },
        },
      })(riskInput());
      expect(jevAlias.assessment.spendStatus).toBe("unavailable");
      expect(jevAlias.assessment.reservedUsd).toBe(0.05);
      expect(spentTodayUsd(spendStore, "project", PROMO_NOW)).toBeCloseTo(0.050003, 6);

      // 3. Pinned jev-1.14.0 rejects jev-1.16.0 response and MUST NOT release reservation downward.
      const pinnedMismatch = await makeAssessor({
        jevModel: "jev-1.14.0",
        configuredModel: "jev-1.14.0",
        planDigest: "plan-jev-pinned",
        response: {
          provider: "jev", model: "jev-1.16.0", name: "factory_pr_review_v1", version: 1, answers,
          usage: { inputTokens: 120, outputTokens: 12, priceStatus: "estimated", estimatedCostUsd: 0.00000252 },
        },
      })(riskInput());
      expect(pinnedMismatch.assessment.status).toBe("hold");
      expect(pinnedMismatch.assessment.reason).toContain("did not confirm");
      expect(spentTodayUsd(spendStore, "project", PROMO_NOW)).toBeCloseTo(0.100003, 6);

      // 4. OpenAI Decisions gpt-6-luna reserves $0.08 and settles once to cache-aware estimate.
      const openaiPriced = await makeAssessor({
        jevModel: "jev-latest",
        configuredModel: OPENAI_DECISIONS_MODEL,
        provider: "openai",
        planDigest: "plan-openai-priced",
        response: {
          provider: "openai", model: OPENAI_DECISIONS_MODEL, name: "factory_pr_review_v1", version: 1, answers,
          usage: { inputTokens: 1000, cachedTokens: 800, cacheWriteTokens: 0, outputTokens: 20, priceStatus: "estimated", estimatedCostUsd: 0.000028 },
        },
      })(riskInput());
      expect(openaiPriced.assessment.status).toBe("assessed");
      expect(openaiPriced.assessment.reservedUsd).toBe(OPENAI_FACTORY_DECISION_MAX_USD);
      expect(openaiPriced.assessment.spendUsd).toBe(0.000028);
      expect(spentTodayUsd(spendStore, "project", PROMO_NOW)).toBeCloseTo(0.100031, 6);

      // 5. Overrun settles once, reports the overrun reason, and blocks later admissions on the same plan.
      const overrunResult = await makeAssessor({
        jevModel: "jev-latest",
        configuredModel: "jev-latest",
        planDigest: "plan-jev-overrun",
        jevMaxUsd: 0.01,
        response: {
          provider: "jev", model: "jev-1.16.0", name: "factory_pr_review_v1", version: 1, answers,
          usage: { inputTokens: 1_000_000, outputTokens: 10, priceStatus: "estimated", estimatedCostUsd: 0.021 },
        },
      })(riskInput());
      expect(overrunResult.assessment.status).toBe("hold");
      expect(overrunResult.assessment.reason).toBe("Reported spend exceeded the authorized maximum. Check the decision plan.");
      await expect(spend.reserveSpend({
        projectKey: "project",
        threadRef: "pwragent://thread/worker?backend=codex",
        claimId: "later-claim",
        planDigest: "plan-jev-overrun",
        kind: "decision",
        maxUsd: 0.01,
      })).rejects.toThrow("exceeded its bound");
    } finally {
      db.close();
    }
  });

  it("enforces exact-once idempotency and conflict detection in factoryDecisionAuthority.settle", async () => {
    const db = openInMemoryStateDb();
    try {
      const spendStore = new SqliteFactoryLaunchSpendStore(db);
      const spend = factoryLaunchSpend(
        spendStore,
        async (_project, _thread, charge) => ({ spendUsd: 5, planDigest: charge.planDigest }),
        () => PROMO_NOW,
      );
      const resolve = factoryDecisionAuthority({
        resolveDecisionModelSettings: () => ({ model: "jev", jev: { enabled: true, model: "jev-latest", apiKeyId: "ak_jev" }, local: { enabled: false } }),
        resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
        resolveOpenAIDecisionsApiKey: async () => undefined,
        resolveDecisionApiKey: async () => JEV_KEY,
        hasOpenAIDecisionsApiKey: async () => false,
        hasDecisionApiKey: async () => true,
      }, {
        readRiskAutomation: async () => ({
          mode: "live", paused: false, spendUsd: 5, dailySpendUsd: 5,
          planDigest: "plan-once", jevMaxUsd: 0.05, models: { decision: "jev-latest" },
        }),
        reserveSpend: spend.reserveSpend,
      });
      const auth = await resolve("project", "pwragent://thread/worker?backend=codex", "claim-once");
      if (!auth || "hold" in auth) throw new Error("expected authority");
      await auth.prepareDispatch();
      await auth.settle!(0.002);
      await auth.settle!(0.002);
      await expect(auth.settle!(0.003)).rejects.toThrow("Conflicting Factory charge");
    } finally {
      db.close();
    }
  });

  it("handles Factory recovery settlement, fail-safe retention, and pinned version rejection", async () => {
    const db = openInMemoryStateDb();
    try {
      const spendStore = new SqliteFactoryLaunchSpendStore(db);
      const spend = factoryLaunchSpend(
        spendStore,
        async (_project, _thread, charge) => ({ spendUsd: 5, planDigest: charge.planDigest }),
        () => PROMO_NOW,
      );
      const runRecovery = (opts: {
        configuredModel: string;
        planDigest: string;
        claimId: string;
        response: Record<string, unknown>;
      }) => {
        const reserved = vi.fn();
        const classify = createRecoveryClassifier(
          {
            invoke: async (_caller, _args, _signal, _progress, authority) => {
              (await authority!.prepareDispatch())();
              return opts.response;
            },
          },
          {
            resolveDecisionModelSettings: () => ({
              model: "jev",
              jev: { enabled: true, model: opts.configuredModel, apiKeyId: "ak_jev" },
              local: { enabled: false },
            }),
            resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
            resolveOpenAIDecisionsApiKey: async () => undefined,
            resolveDecisionApiKey: async () => JEV_KEY,
            hasOpenAIDecisionsApiKey: async () => false,
            hasDecisionApiKey: async () => true,
          },
          spend.reserveSpend,
        );
        return classify({
          event: {
            backend: "codex",
            threadId: "worker",
            projectKey: "project",
            threadRef: "pwragent://thread/worker?backend=codex",
            pr: {} as never,
            canAdmit: async () => true,
          },
          automation: {
            mode: "live",
            paused: false,
            excludedThreadRefs: [],
            repairAuthority: "auto_push",
            spendUsd: 5,
            planDigest: opts.planDigest,
            jevMaxUsd: 0.05,
            models: { decision: opts.configuredModel },
          },
          claimId: opts.claimId,
          authorize: async () => {},
          reserved,
          definition: { questions: [{ type: "choice", name: "cause", instructions: "?", choices: [{ value: "transient" }, { value: "regression" }] }] },
          input: { jobs: [] },
        }).then((out) => ({ out, reserved }));
      };

      // Priced jev-latest -> jev-1.16.0 settles to 3 micros, while reserved reports $0.05 ceiling.
      const priced = await runRecovery({
        configuredModel: "jev-latest",
        planDigest: "rec-priced",
        claimId: "rec-1",
        response: {
          provider: "jev", model: "jev-1.16.0",
          answers: [{ type: "choice", name: "cause", choice: "transient", confidence: 1 }],
          usage: { inputTokens: 120, outputTokens: 12, priceStatus: "estimated", estimatedCostUsd: 0.00000252 },
        },
      });
      expect(priced.reserved).toHaveBeenCalledExactlyOnceWith("jev-latest", 0.05);
      expect(priced.out.estimatedUsd).toBe(0.00000252);
      expect(spentTodayUsd(spendStore, "project", PROMO_NOW)).toBe(0.000003);

      // Unpriced response keeps full $0.05 reservation ceiling.
      const unpriced = await runRecovery({
        configuredModel: "jev-latest",
        planDigest: "rec-unpriced",
        claimId: "rec-2",
        response: {
          provider: "jev", model: "jev-latest",
          answers: [{ type: "choice", name: "cause", choice: "transient", confidence: 1 }],
          usage: { inputTokens: 120, outputTokens: 12, priceStatus: "unavailable", priceUnavailableReason: "ambiguous-alias" },
        },
      });
      expect(unpriced.out.estimatedUsd).toBeUndefined();
      expect(spentTodayUsd(spendStore, "project", PROMO_NOW)).toBeCloseTo(0.050003, 6);

      // Pinned jev-1.14.0 rejects jev-1.16.0 without releasing ceiling downward.
      await expect(runRecovery({
        configuredModel: "jev-1.14.0",
        planDigest: "rec-pinned",
        claimId: "rec-3",
        response: {
          provider: "jev", model: "jev-1.16.0",
          answers: [{ type: "choice", name: "cause", choice: "transient", confidence: 1 }],
          usage: { inputTokens: 120, outputTokens: 12, priceStatus: "estimated", estimatedCostUsd: 0.00000252 },
        },
      })).rejects.toThrow("Decision plan changed.");
      expect(spentTodayUsd(spendStore, "project", PROMO_NOW)).toBeCloseTo(0.100003, 6);
    } finally {
      db.close();
    }
  });

  it("observes cumulative Jev and OpenAI costs in review triage ports and records Jev triage usage in the ledger", async () => {
    const db = openInMemoryStateDb();
    try {
      const overlay = new SqliteOverlayStore(db);
      const service = new OpenAIDecisionsService({
        store: new OpenAIDecisionStore(db),
        readApiKey: async () => OPENAI_KEY,
        readAccountSettings: () => ({}),
        profileId: () => "test-profile",
        recordUsageLines: async (lines) => { await overlay.upsertThreadUsageLines({ lines }); },
        now: () => PROMO_NOW,
      });

      const unit = {
        id: "u1",
        path: "src/app.ts",
        header: "@@ -1,1 +1,2 @@",
        kind: "hunk" as const,
        additions: 1,
        deletions: 0,
        hunks: 1,
        diff: "@@ -1,1 +1,2 @@\n+if (!x) return;",
      };

      // Simulate one small tagUnit call ($0.0000231) and one large scoreBatch call ($0.0231)
      // plus one unpriced call (fallback $0.0003). Total must be cumulative, not 3 * lastCall!
      let jevCall = 0;
      const jevPort = createSystemOneReviewDecisionPort({
        provider: "typesafe_jev",
        modelLabel: "Jev",
        target: { endpoint: DECISION_JEV_US_ENDPOINT, model: "jev-latest", apiKey: JEV_KEY },
        estimateCallUsd: 0.0003,
        now: () => PROMO_NOW,
        recordSystemOneUsage: (entry) => service.recordSystemOneUsage(entry),
        fetchImpl: async () => {
          jevCall += 1;
          if (jevCall === 1) {
            return Response.json({
              model: "jev-1.16.0",
              answers: { category: { type: "choice", choice: "logic", probability: 0.9 } },
              usage: { input_tokens: 1_000, output_tokens: 10 },
            });
          }
          if (jevCall === 2) {
            return Response.json({
              model: "jev-1.16.0",
              answers: { category: { type: "choice", choice: "logic", probability: 0.9 } },
              usage: { input_tokens: 1_000_000, output_tokens: 40 },
            });
          }
          return Response.json({
            model: "jev-latest",
            answers: { category: { type: "choice", choice: "logic", probability: 0.9 } },
            usage: { input_tokens: 500, output_tokens: 5 },
          });
        },
      });
      expect(await jevPort.tagUnit(unit)).toBe("logic");
      expect(await jevPort.tagUnit(unit)).toBe("logic");
      expect(await jevPort.tagUnit(unit)).toBe("logic");
      // 1,000 tokens ($0.0000231) + 1,000,000 tokens ($0.0231) + 1 unpriced fallback ($0.0003) = $0.0234231
      expect(jevPort.estimateTotalUsd!(3)).toBeCloseTo(0.0234231, 10);

      // Verify resolveTier1DecisionPort wires recordSystemOneUsage for typesafe_jev.
      const resolvedJev = await resolveTier1DecisionPort({
        settings: {
          resolveDecisionModelSettings: () => ({ model: "jev", jev: { enabled: true, model: "jev-latest" }, local: { enabled: false } }),
          resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
          resolveOpenAIDecisionsApiKey: async () => undefined,
          resolveDecisionApiKey: async () => JEV_KEY,
          hasOpenAIDecisionsApiKey: async () => false,
          hasDecisionApiKey: async () => true,
        },
        preference: "typesafe_jev",
        recordSystemOneUsage: (entry) => service.recordSystemOneUsage(entry),
        fetchImpl: async () => Response.json({
          model: "jev-1.14.0",
          answers: { category: { type: "choice", choice: "logic", probability: 0.9 } },
          usage: { input_tokens: 100_000, output_tokens: 20 },
        }),
      });
      expect(await resolvedJev.tagUnit(unit)).toBe("logic");

      await service.flushUsage();
      const factoryLedger = await overlay.readThreadPricing({ backend: "system" as never, threadId: "Factory" });
      const jevRows = factoryLedger.lines.filter((line) => line.provider === TYPESAFE_JEV_PROVIDER);
      expect(jevRows.length).toBeGreaterThanOrEqual(2);
      expect(jevRows.reduce((sum, row) => sum + row.inputTokens, 0)).toBe(1_101_500);

      const openaiPort = createOpenAIDecisionsReviewPort({
        apiKey: OPENAI_KEY,
        fetchImpl: async () => Response.json({
          id: "resp_triage",
          model: OPENAI_DECISIONS_MODEL,
          answers: [{ type: "choice", name: "category", choice: "logic", confidence: 0.9 }],
          usage: {
            input_tokens: 500,
            input_tokens_details: { cached_tokens: 400, cache_write_tokens: 0 },
            output_tokens: 15,
          },
        }),
      });
      expect(await openaiPort.tagUnit(unit)).toBe("logic");
      expect(openaiPort.estimateCallUsd).toBe(0.000014);
      expect(openaiPort.estimateTotalUsd!(1)).toBe(0.000014);
    } finally {
      db.close();
    }
  });

  it("exposes validated Jev usage and updated contract text through decisions agent tools and setup skill", async () => {
    const db = openInMemoryStateDb();
    try {
      const service = new OpenAIDecisionsService({
        store: new OpenAIDecisionStore(db),
        readApiKey: async () => undefined,
        readSystemOneTarget: async (provider) => provider === "jev"
          ? { endpoint: DECISION_JEV_ENDPOINT, model: "jev-latest", apiKey: JEV_KEY }
          : undefined,
        readAccountSettings: () => ({}),
        profileId: () => "test-profile",
        recordUsageLines: async () => {},
        now: () => PROMO_NOW,
        fetch: async () => Response.json({
          model: "jev-1.16.0",
          answers: { billing: { type: "noul", noul: 0.91 } },
          usage: { input_tokens: 1_000, output_tokens: 10 },
        }),
      });
      const defs = buildPwrAgentOpenAIDecisionsToolDefinitions(service);
      const registerDef = defs.find((d) => d.name === "decisions_register")!;
      const invokeDef = defs.find((d) => d.name === "decisions_invoke")!;
      expect(registerDef.description).toContain("1.16");
      expect(invokeDef.description).toContain("when validated counts exist for a priced model");

      const dispatched = await invokeDef.dispatch(
        { definition: { provider: "jev", questions: [QUESTION] }, input: "invoice" },
        { backend: "codex", threadId: CALLER.threadId, transport: "mcp" },
      );
      expect(dispatched.ok).toBe(true);
      if (!dispatched.ok) throw new Error("expected tool ok");
      expect((dispatched.data as { usage?: unknown }).usage).toMatchObject({
        inputTokens: 1_000,
        outputTokens: 10,
        priceStatus: "estimated",
        estimatedCostUsd: 0.000021,
        region: "global",
        promotional: true,
      });

      const setupSkillPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../agent-tools/skills/setup/SKILL.md",
      );
      const setupSkill = readFileSync(setupSkillPath, "utf8");
      expect(setupSkill).not.toContain("Jev reports no cost");
      expect(setupSkill).toContain("reservation ceiling");
      expect(setupSkill).toContain("settles eligible priced receipts from validated provider usage");
    } finally {
      db.close();
    }
  });
});
