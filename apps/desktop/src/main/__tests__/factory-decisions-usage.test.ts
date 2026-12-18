import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDecisionModelSettings } from "@pwragent/shared/decision-models";
import { OPENAI_DECISIONS_MODEL, OPENAI_DECISIONS_ORIGIN } from "@pwragent/shared/openai-decisions";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { analyzeUsageActivity } from "../app-server/usage-activity-analysis";
import {
  FACTORY_DECISIONS_USAGE_CALLER,
  FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID,
  resolveReviewCoverageDecisionPort,
} from "../factory/factory-review-coverage-runtime";
import {
  createOpenAIDecisionsReviewPort,
  FACTORY_REVIEW_TRIAGE_USAGE_DECISION_ID,
  resolveTier1DecisionPort,
} from "../factory/factory-review-triage-runtime";
import type { DecisionSettingsReader } from "../openai-decisions/decision-provider-targets";
import {
  createOpenAIDecisionsAgentToolsHandler,
  disposeOpenAIDecisionsRuntime,
  flushOpenAIDecisionsUsage,
  recordOpenAIDecisionsAttemptsUsage,
} from "../openai-decisions/openai-decisions-runtime";
import {
  buildOpenAIDecisionsUsageLine,
  OpenAIDecisionsService,
  type OpenAIDecisionsAttemptsUsage,
} from "../openai-decisions/openai-decisions-service";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { codexModelProviderAccountKey, usageAccountKey } from "../usage-account-identity";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const OPENAI_KEY = "sk-test-factory-decisions-usage-key";
const JEV_KEY = "sk-test-factory-jev-key";

function makeSettings(overrides: {
  openaiKey?: string;
  jevKey?: string;
  openaiEnabled?: boolean;
  jevEnabled?: boolean;
  model?: "off" | "local" | "jev";
} = {}): DecisionSettingsReader {
  const base = resolveDecisionModelSettings({
    model: overrides.model ?? "off",
    jev: { enabled: overrides.jevEnabled ?? Boolean(overrides.jevKey) },
    local: { enabled: false },
  });
  return {
    resolveDecisionModelSettings: () => ({
      model: base.model,
      local: { enabled: base.enabled.local, endpoint: base.localEndpoint, model: base.localModel },
      jev: { enabled: base.enabled.jev, model: base.jevModel },
    }),
    resolveOpenAIDecisionsSettings: () => ({
      enabled: overrides.openaiEnabled ?? true,
    }),
    resolveOpenAIDecisionsApiKey: async () => overrides.openaiKey,
    resolveDecisionApiKey: async (provider) => provider === "jev" ? overrides.jevKey : undefined,
    hasOpenAIDecisionsApiKey: async () => Boolean(overrides.openaiKey),
    hasDecisionApiKey: async (provider) => provider === "jev" && Boolean(overrides.jevKey),
  };
}

function openAIResponse(params: {
  status?: number;
  requestId?: string;
  answers?: unknown[];
  usage?: Record<string, unknown>;
  error?: Record<string, unknown>;
}) {
  return new Response(JSON.stringify({
    model: OPENAI_DECISIONS_MODEL,
    ...(params.answers ? { answers: params.answers } : {}),
    ...(params.usage ? { usage: params.usage } : {}),
    ...(params.error ? { error: params.error } : {}),
  }), {
    status: params.status ?? 200,
    headers: {
      "content-type": "application/json",
      ...(params.requestId ? { "x-request-id": params.requestId } : {}),
    },
  });
}

afterEach(() => {
  disposeOpenAIDecisionsRuntime();
});

describe("Factory internal Decision Model usage recording", () => {
  it("preserves the owner dispatch guard when invoking a recovery decision through the runtime", async () => {
    const handler: Pick<OpenAIDecisionsService, "invoke"> = createOpenAIDecisionsAgentToolsHandler({
      settings: makeSettings(), recordUsageLines: async () => {},
    });
    const spy = vi.spyOn(OpenAIDecisionsService.prototype, "invoke").mockResolvedValue({});
    try {
      const authority = { provider: "jev" as const, model: "fixture", prepareDispatch: async () => vi.fn() };
      await handler.invoke({ backend: "codex", threadId: "worker" }, { input: {} }, undefined, undefined, authority);
      expect(spy.mock.calls[0]?.[4]).toBe(authority);
    } finally {
      spy.mockRestore();
      disposeOpenAIDecisionsRuntime();
    }
  });

  it("records OpenAI Decisions usage for review coverage on success and billed failures, and skips Jev", async () => {
    const recorded: OpenAIDecisionsAttemptsUsage[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(openAIResponse({
        requestId: "req_cov_ok",
        answers: [
          { type: "choice", name: "coverage", choice: "covered" },
          { type: "choice", name: "dominant_change", choice: "review_finding_fix" },
          { type: "predicate", name: "narrative_matches_diff", probability: 0.9 },
          { type: "score", name: "residual_risk", score: 0.2 },
        ],
        usage: {
          input_tokens: 1200,
          input_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 },
          output_tokens: 9,
          output_tokens_details: { reasoning_tokens: 4 },
        },
      }))
      .mockResolvedValueOnce(openAIResponse({
        status: 500,
        requestId: "req_cov_err",
        usage: {
          input_tokens: 800,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 2,
        },
        error: { message: "upstream boom" },
      }));

    const port = await resolveReviewCoverageDecisionPort({
      settings: makeSettings({ openaiKey: OPENAI_KEY }),
      fetchImpl: fetchMock,
      recordUsage: (entry) => recorded.push(entry),
    });
    expect(port?.label).toBe("OpenAI Decisions");

    const answer = await port!.ask({ pr: 1 }, AbortSignal.timeout(5_000));
    expect(answer.coverage).toBe("covered");
    await expect(port!.ask({ pr: 2 }, AbortSignal.timeout(5_000))).rejects.toThrow(/OpenAI Decisions failed/);

    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toMatchObject({
      caller: FACTORY_DECISIONS_USAGE_CALLER,
      decisionId: FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID,
      version: 1,
      apiKey: OPENAI_KEY,
      attempts: [{ status: 200, requestId: "req_cov_ok", model: OPENAI_DECISIONS_MODEL }],
    });
    expect(recorded[1]).toMatchObject({
      caller: FACTORY_DECISIONS_USAGE_CALLER,
      decisionId: FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID,
      version: 1,
      apiKey: OPENAI_KEY,
      attempts: [{ status: 500, requestId: "req_cov_err", model: OPENAI_DECISIONS_MODEL }],
    });

    // TypeSafe Jev reports no token usage or billed cost, so no spend record is emitted.
    const jevRecorded: OpenAIDecisionsAttemptsUsage[] = [];
    const jevFetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({
      model: "jev-latest",
      answers: {
        coverage: { choice: "covered", probabilities: { covered: 0.9, needs_review: 0.1 } },
      },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const jevPort = await resolveReviewCoverageDecisionPort({
      settings: makeSettings({ jevKey: JEV_KEY, jevEnabled: true }),
      fetchImpl: jevFetch,
      recordUsage: (entry) => jevRecorded.push(entry),
    });
    expect(jevPort?.label).toBe("Jev");
    expect((await jevPort!.ask({ pr: 3 }, AbortSignal.timeout(5_000))).coverage).toBe("covered");
    expect(jevRecorded).toHaveLength(0);
  });

  it("records OpenAI Decisions usage for review triage tagUnit and scoreBatch, including billed failures", async () => {
    const recorded: OpenAIDecisionsAttemptsUsage[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(openAIResponse({
        requestId: "req_triage_tag",
        answers: [{ type: "choice", name: "category", choice: "API" }],
        usage: {
          input_tokens: 600,
          input_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
          output_tokens: 3,
        },
      }))
      .mockResolvedValueOnce(openAIResponse({
        requestId: "req_triage_score",
        answers: [
          { type: "predicate", name: "general_concern", probability: 0.7 },
          { type: "predicate", name: "claim_drift", probability: 0.2 },
          { type: "predicate", name: "overall_risk", probability: 0.6 },
          { type: "predicate", name: "category_concern", probability: 0.65 },
          { type: "predicate", name: "repo_rule_violation", probability: 0.1 },
        ],
        usage: {
          input_tokens: 1500,
          input_tokens_details: { cached_tokens: 500, cache_write_tokens: 200 },
          output_tokens: 8,
        },
      }))
      .mockResolvedValueOnce(openAIResponse({
        status: 500,
        requestId: "req_triage_fail",
        usage: {
          input_tokens: 400,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 0,
        },
        error: { message: "server error" },
      }));

    const port = await resolveTier1DecisionPort({
      settings: makeSettings({ openaiKey: OPENAI_KEY }),
      preference: "openai_decisions",
      fetchImpl: fetchMock,
      recordUsage: (entry) => recorded.push(entry),
    });
    expect(port.provider).toBe("openai_decisions");

    expect(await port.tagUnit({
      id: "u1",
      path: "src/api/routes.ts",
      header: "@@ -1,1 +1,2 @@",
      diff: "+export const ok = true;",
      additions: 1,
      deletions: 0,
      kind: "hunk",
    })).toBe("API");

    const scored = await port.scoreBatch({
      category: "API",
      files: ["src/api/routes.ts"],
      hunks: 1,
      diffExcerpt: "+export const ok = true;",
      claims: { intent: "Add API route", statedRisk: "Low", touchedAreas: ["API"] },
      alwaysHumanMatches: [],
    });
    expect(scored.concernScore).toBeCloseTo(0.7, 2);

    await expect(port.tagUnit({
      id: "u2",
      path: "src/api/routes.ts",
      header: "@@ -1,1 +1,2 @@",
      diff: "+export const fail = true;",
      additions: 1,
      deletions: 0,
      kind: "hunk",
    })).rejects.toThrow(/OpenAI Decisions failed/);

    expect(recorded).toHaveLength(3);
    for (const [index, requestId] of ["req_triage_tag", "req_triage_score", "req_triage_fail"].entries()) {
      expect(recorded[index]).toMatchObject({
        caller: FACTORY_DECISIONS_USAGE_CALLER,
        decisionId: FACTORY_REVIEW_TRIAGE_USAGE_DECISION_ID,
        version: 1,
        apiKey: OPENAI_KEY,
        attempts: [{ requestId, model: OPENAI_DECISIONS_MODEL }],
      });
    }
  });

  it("flushes Factory review coverage and triage spend through the shared runtime into SQLite Usage Activity without touching Codex threads", async () => {
    const db = openInMemoryStateDb();
    try {
      const overlay = new SqliteOverlayStore(db);
      const codexAccount = usageAccountKey({ type: "chatgpt", accountId: "acct-codex" } as never)!;
      const apiProjectAccount = codexModelProviderAccountKey(OPENAI_DECISIONS_ORIGIN, OPENAI_KEY);
      const now = Date.now();

      await overlay.upsertThreadUsageLine({
        line: {
          usageLineId: "codex:thread-1:turn-1",
          provider: "openai",
          accountKey: codexAccount,
          backend: "codex",
          threadId: "thread-1",
          turnId: "turn-1",
          source: "live",
          scope: "turn",
          status: "finalized",
          createdAt: now - 5_000,
          completedAt: now - 4_000,
          model: "gpt-5.6-sol",
          inputTokens: 10_000,
          cachedInputTokens: 2_000,
          cacheWriteInputTokens: 0,
          uncachedInputTokens: 8_000,
          outputTokens: 500,
          reasoningOutputTokens: 100,
          totalTokens: 10_500,
          currency: "USD",
          priceStatus: "unpriced",
          uncachedInputCostMicros: 0,
          cachedInputCostMicros: 0,
          outputCostMicros: 0,
          totalCostMicros: 0,
        },
      });
      const codexSummariesBefore = await overlay.readThreadPricingSummaries([{ backend: "codex", threadId: "thread-1" }]);

      createOpenAIDecisionsAgentToolsHandler({
        settings: makeSettings({ openaiKey: OPENAI_KEY }),
        recordUsageLines: async (lines) => { await overlay.upsertThreadUsageLines({ lines }); },
      });

      const coveragePort = await resolveReviewCoverageDecisionPort({
        settings: makeSettings({ openaiKey: OPENAI_KEY }),
        fetchImpl: async () => openAIResponse({
          requestId: "req_e2e_cov",
          answers: [{ type: "choice", name: "coverage", choice: "covered" }],
          usage: {
            input_tokens: 1_000,
            input_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 },
            output_tokens: 7,
            output_tokens_details: { reasoning_tokens: 7 },
          },
        }),
        recordUsage: recordOpenAIDecisionsAttemptsUsage,
      });
      await coveragePort!.ask({ pr: 10 }, AbortSignal.timeout(5_000));

      const triagePort = createOpenAIDecisionsReviewPort({
        apiKey: OPENAI_KEY,
        fetchImpl: async () => openAIResponse({
          requestId: "req_e2e_triage",
          answers: [{ type: "choice", name: "category", choice: "logic" }],
          usage: {
            input_tokens: 2_000,
            input_tokens_details: { cached_tokens: 1_000, cache_write_tokens: 0 },
            output_tokens: 4,
          },
        }),
        recordUsage: recordOpenAIDecisionsAttemptsUsage,
      });
      await triagePort.tagUnit({
        id: "u1",
        path: "src/app.ts",
        header: "@@ -1,1 +1,2 @@",
        diff: "+const a = 1;",
        additions: 1,
        deletions: 0,
        kind: "hunk",
      });

      await flushOpenAIDecisionsUsage();

      // Codex thread pricing stays completely untouched.
      expect(await overlay.readThreadPricingSummaries([{ backend: "codex", threadId: "thread-1" }]))
        .toEqual(codexSummariesBefore);

      // Usage Activity exposes both Factory spend streams under "Factory" and the OpenAI Decisions project account.
      const activity = await overlay.readUsageActivity({ from: now - 60_000, to: now + 60_000 });
      const factoryRows = activity.rows.filter((row) => row.line.backend === "system" && row.line.threadId === "Factory");
      expect(factoryRows).toHaveLength(2);
      expect(factoryRows.map((row) => row.title)).toEqual(["Factory", "Factory"]);
      expect(factoryRows.map((row) => row.rollup?.kind).sort()).toEqual([
        "factory-review-coverage",
        "factory-review-triage",
      ]);

      const covRow = factoryRows.find((row) => row.rollup?.kind === "factory-review-coverage")!;
      expect(covRow.line).toMatchObject({
        provider: "openai_decisions",
        accountKey: apiProjectAccount,
        model: OPENAI_DECISIONS_MODEL,
        inputTokens: 1_000,
        cachedInputTokens: 400,
        cacheWriteInputTokens: 100,
        uncachedInputTokens: 600,
        outputTokens: 7,
        reasoningOutputTokens: 7,
        outputCostMicros: 0,
        totalCostMicros: 67,
        priceStatus: "priced",
      });

      const triageRow = factoryRows.find((row) => row.rollup?.kind === "factory-review-triage")!;
      expect(triageRow.line).toMatchObject({
        provider: "openai_decisions",
        accountKey: apiProjectAccount,
        model: OPENAI_DECISIONS_MODEL,
        inputTokens: 2_000,
        cachedInputTokens: 1_000,
        cacheWriteInputTokens: 0,
        uncachedInputTokens: 1_000,
        outputTokens: 4,
        outputCostMicros: 0,
        totalCostMicros: 110,
        priceStatus: "priced",
      });

      // After dispose, external usage calls are safe no-ops.
      disposeOpenAIDecisionsRuntime();
      expect(() => recordOpenAIDecisionsAttemptsUsage({
        caller: FACTORY_DECISIONS_USAGE_CALLER,
        decisionId: FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID,
        version: 1,
        apiKey: OPENAI_KEY,
        attempts: [{ status: 200, model: OPENAI_DECISIONS_MODEL, usage: { input_tokens: 10 } }],
      })).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("persists system-caller lines without emitting thread pricing notifications for non-thread backends", async () => {
    const upsertThreadUsageLines = vi.fn(async () => ({ lines: [], summaries: [] }));
    const emitThreadPricingUpdated = vi.fn(async () => undefined);
    const fakeRegistry = {
      overlayStore: { upsertThreadUsageLines },
      threadUsageLedger: { emitThreadPricingUpdated },
    };
    const factoryLine = buildOpenAIDecisionsUsageLine({
      caller: FACTORY_DECISIONS_USAGE_CALLER,
      decisionId: FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID,
      version: 1,
      attempt: { status: 200, requestId: "req_sys", model: OPENAI_DECISIONS_MODEL, usage: { input_tokens: 100 } },
      accountKey: "acct-api",
      now: 1_790_000_000_000,
      fallbackId: "fb-1",
    });
    const threadLine = buildOpenAIDecisionsUsageLine({
      caller: { backend: "codex", threadId: "thread-real" },
      decisionId: "decision-real",
      version: 1,
      attempt: { status: 200, requestId: "req_real", model: OPENAI_DECISIONS_MODEL, usage: { input_tokens: 100 } },
      accountKey: "acct-api",
      now: 1_790_000_000_000,
      fallbackId: "fb-2",
    });

    await DesktopBackendRegistry.prototype.recordOpenAIDecisionsUsageLines.call(fakeRegistry, [factoryLine, threadLine]);

    expect(upsertThreadUsageLines).toHaveBeenCalledTimes(1);
    expect(upsertThreadUsageLines).toHaveBeenCalledWith({ lines: [factoryLine, threadLine] });
    expect(emitThreadPricingUpdated).toHaveBeenCalledTimes(1);
    expect(emitThreadPricingUpdated).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-real" });
  });

  it("reports batched decision call counts (not flush row counts) in Usage Activity rollups", async () => {
    const db = openInMemoryStateDb();
    try {
      const overlay = new SqliteOverlayStore(db);
      const now = Date.now();
      createOpenAIDecisionsAgentToolsHandler({
        settings: makeSettings({ openaiKey: OPENAI_KEY }),
        recordUsageLines: async (lines) => { await overlay.upsertThreadUsageLines({ lines }); },
      });

      const coveragePort = await resolveReviewCoverageDecisionPort({
        settings: makeSettings({ openaiKey: OPENAI_KEY }),
        fetchImpl: async () => openAIResponse({
          requestId: "req_cov_batch",
          answers: [{ type: "choice", name: "coverage", choice: "covered" }],
          usage: { input_tokens: 1_000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 2 },
        }),
        recordUsage: recordOpenAIDecisionsAttemptsUsage,
      });
      const triagePort = createOpenAIDecisionsReviewPort({
        apiKey: OPENAI_KEY,
        fetchImpl: async () => openAIResponse({
          requestId: "req_triage_batch",
          answers: [{ type: "choice", name: "category", choice: "logic" }],
          usage: { input_tokens: 1_000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 2 },
        }),
        recordUsage: recordOpenAIDecisionsAttemptsUsage,
      });

      // 60 triage calls flush as 2 SQLite rows (50 + 10); 4 coverage calls flush as 1 SQLite row (4).
      for (let index = 0; index < 60; index += 1) {
        await triagePort.tagUnit({
          id: `u-${index}`,
          path: `src/file-${index}.ts`,
          header: "@@ -1,1 +1,2 @@",
          diff: `+const x = ${index};`,
          additions: 1,
          deletions: 0,
          kind: "hunk",
        });
      }
      for (let index = 0; index < 4; index += 1) {
        await coveragePort!.ask({ pr: index }, AbortSignal.timeout(5_000));
      }
      await flushOpenAIDecisionsUsage();

      // Legacy pre-count batch row (no trailing :<count>) still counts as 1.
      await overlay.upsertThreadUsageLine({
        line: {
          ...buildOpenAIDecisionsUsageLine({
            caller: FACTORY_DECISIONS_USAGE_CALLER,
            decisionId: FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID,
            version: 1,
            attempt: {
              status: 200,
              requestId: "req_legacy",
              model: OPENAI_DECISIONS_MODEL,
              usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 2 },
            },
            accountKey: codexModelProviderAccountKey(OPENAI_DECISIONS_ORIGIN, OPENAI_KEY),
            now,
            fallbackId: "legacy-1",
          }),
          usageLineId: "openai_decisions:legacy-batch:0",
          sourceItemId: `${FACTORY_REVIEW_COVERAGE_USAGE_DECISION_ID}:1:batch:legacy-batch`,
        },
      });

      const storedRows = db.raw.prepare(
        "SELECT source_item_id FROM thread_usage_lines WHERE backend = 'system' AND thread_id = 'Factory'",
      ).all() as Array<{ source_item_id: string }>;
      expect(storedRows).toHaveLength(4);

      const activity = await overlay.readUsageActivity({ from: now - 60_000, to: now + 60_000 });
      const factoryRows = activity.rows.filter((row) => row.line.backend === "system" && row.line.threadId === "Factory");
      expect(factoryRows.find((row) => row.rollup?.kind === "factory-review-triage")?.rollup?.count).toBe(60);
      expect(factoryRows.find((row) => row.rollup?.kind === "factory-review-coverage")?.rollup?.count).toBe(5);
    } finally {
      db.close();
    }
  });

  it("rejects non-thread system backends in analyzeUsageActivity without reading a thread or calling a model", async () => {
    const read = vi.fn();
    const generate = vi.fn();
    const request = {
      backend: "system" as never,
      threadId: "Factory",
      model: "gpt-5.4",
      entryLimit: 20,
      characterLimit: 10_000,
    };

    await expect(analyzeUsageActivity(request, read, generate)).rejects.toThrow(
      /only available for agent threads/i,
    );
    expect(read).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();

    const readThread = vi.fn();
    const generateStructuredObject = vi.fn();
    const fakeRegistry = {
      assertNotBootstrap: vi.fn(),
      readThread,
      codexClient: { generateStructuredObject },
    };
    await expect(
      DesktopBackendRegistry.prototype.analyzeUsageActivity.call(fakeRegistry, request),
    ).rejects.toThrow(/only available for agent threads/i);
    expect(readThread).not.toHaveBeenCalled();
    expect(generateStructuredObject).not.toHaveBeenCalled();
  });
});
