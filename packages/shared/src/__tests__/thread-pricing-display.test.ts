import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ThreadSubAgentSummary } from "../contracts/navigation";
import type { ThreadTokenMiserInterceptionAccounting } from "../contracts/normalized-app-server";
import { buildTokenMiserSavingsSummary, emptyTokenMiserGateAccountingTotals,
  isTokenMiserAuxiliaryHelper } from "../token-miser-savings-summary";
import type { ThreadPricingSummary, ThreadUsageLineRecord } from "../token-usage-pricing";
import { summarizeThreadFamilyPricing } from "../thread-family-pricing";
import { aggregateSummaries, buildPricingRunningTotals, buildThreadPricingDisplay, buildThreadPricingSnapshotEstimate } from "../thread-pricing-display";

function line(
  usageLineId: string,
  createdAt: number,
  priced: { totalCostMicros: number } | undefined,
): ThreadUsageLineRecord {
  return {
    backend: "codex",
    cachedInputCostMicros: 0,
    cachedInputTokens: 0,
    createdAt,
    currency: "USD",
    inputTokens: 1_000,
    outputCostMicros: 0,
    outputTokens: 100,
    priceStatus: priced ? "priced" : "unpriced",
    provider: "openai",
    reasoningOutputTokens: 0,
    scope: "turn",
    source: "live",
    status: "finalized",
    threadId: "thread-1",
    totalCostMicros: priced?.totalCostMicros ?? 0,
    totalTokens: 1_100,
    uncachedInputCostMicros: 0,
    uncachedInputTokens: 1_000,
    updatedAt: createdAt,
    usageLineId,
  } as ThreadUsageLineRecord;
}

describe("buildPricingRunningTotals", () => {
  it("carries a repriced earlier row into every running total after it", () => {
    const before = [
      line("parent-1", 1_000, { totalCostMicros: 82_000 }),
      line("worker", 2_000, undefined),
      line("parent-2", 3_000, { totalCostMicros: 10_000 }),
    ];
    const unpriced = buildPricingRunningTotals(before).byLineId;
    expect(unpriced.get("worker")?.runningCostMicros).toBe(82_000);
    expect(unpriced.get("parent-2")?.runningCostMicros).toBe(92_000);

    // A worker line priced late, after its model was read from Codex.
    const after = before.map((entry) =>
      entry.usageLineId === "worker"
        ? { ...entry, priceStatus: "priced" as const, totalCostMicros: 5_000 }
        : entry,
    );
    const repriced = buildPricingRunningTotals(after).byLineId;
    expect(repriced.get("parent-1")?.runningCostMicros).toBe(82_000);
    expect(repriced.get("worker")?.runningCostMicros).toBe(87_000);
    expect(repriced.get("parent-2")?.runningCostMicros).toBe(97_000);
  });
});

describe("unobserved thread pricing", () => {
  const tokens = { inputTokens: 1_000_000, cachedInputTokens: 800_000, outputTokens: 20_000, reasoningOutputTokens: 10_000, totalTokens: 1_020_000 };

  it("preserves the provider estimate across model switches and unavailable USD estimates", () => {
    const provider = { pricingSource: "provider" as const, estimatedCostMicros: 123_456, tokens };
    for (const model of ["gpt-6.1-sol", "gpt-6-astra"]) {
      expect(buildThreadPricingSnapshotEstimate({ ...provider, model, localModel: true }).totalCostMicros).toBe(123_456);
    }
    expect(buildThreadPricingSnapshotEstimate({ ...provider, estimatedCostMicros: undefined, model: "gpt-6.1-sol" }).totalCostMicros).toBeUndefined();
    const display = buildThreadPricingDisplay({ pricing: { lines: [], summaries: [], snapshot: provider } });
    expect(display.rows).toEqual([]);
    expect(display.observedCostMicros).toBe(0);
    expect(display.fallbackEstimate?.totalCostMicros).toBe(123_456);
  });

  it("prices the entire snapshot at the current model's rates without adding ledger rows", () => {
    const pricing = { lines: [], summaries: [], snapshot: { model: "gpt-6.1-sol", tokens } };
    const display = buildThreadPricingDisplay({ pricing });
    // $0.40 uncached + $0.08 cached + $0.20 output. Reasoning is an output
    // subset and must not be charged a second time.
    expect(display.fallbackEstimate).toEqual({ model: "gpt-6.1-sol", tokens, totalCostMicros: 680_000 });
    expect(display.summary).toBeUndefined();
    expect(display.rows).toEqual([]);
    expect(display.observedCostMicros).toBe(0);
    expect(pricing.lines).toEqual([]);
  });

  it("does not add cumulative estimates on top of observed turn charges", () => {
    const display = buildThreadPricingDisplay({ pricing: {
      lines: [line("observed", 1_000, { totalCostMicros: 5_000 })], summaries: [],
      snapshot: { model: "gpt-6.1-sol", tokens },
    } });
    expect(display.fallbackEstimate).toBeUndefined();
    expect(display.observedCostMicros).toBe(5_000);
  });

  it("leaves normal helper pricing in place rather than showing a second headline estimate", () => {
    const display = buildThreadPricingDisplay({ pricing: {
      lines: [{ ...line("helper", 1_000, { totalCostMicros: 5_000 }), scope: "monitor", source: "monitor", sourceItemId: "helper" }],
      summaries: [], snapshot: { model: "gpt-6.1-sol", tokens },
    } });
    expect(display.fallbackEstimate).toBeUndefined();
    expect(display.summary?.totalCostMicros).toBe(5_000);
  });

  it("does not turn unavailable or inconsistent token breakdowns into a zero-dollar price", () => {
    for (const counts of [undefined, { inputTokens: 1_000, outputTokens: 100 }, { inputTokens: 100, cachedInputTokens: 200, outputTokens: 100 }]) {
      expect(buildThreadPricingSnapshotEstimate({ model: "gpt-6.1-sol", tokens: counts }).totalCostMicros).toBeUndefined();
    }
    expect(buildThreadPricingSnapshotEstimate({ model: "unknown-model", tokens }).totalCostMicros).toBeUndefined();
  });

  it("recalculates when the current model changes", () => {
    const at = Date.UTC(2026, 9, 3);
    const sol = buildThreadPricingSnapshotEstimate({ model: "gpt-6.1-sol", tokens }, at);
    const astra = buildThreadPricingSnapshotEstimate({ model: "gpt-6-astra", tokens }, at);
    expect(sol.totalCostMicros).toBeDefined();
    expect(astra.totalCostMicros).toBeDefined();
    expect(sol.totalCostMicros).not.toBe(astra.totalCostMicros);
  });

  it("applies the current speed's rates to the entire snapshot", () => {
    const estimate = buildThreadPricingSnapshotEstimate({ model: "gpt-6.1-sol", serviceTier: "priority", tokens }, Date.UTC(2026, 9, 3));
    expect(estimate.totalCostMicros).toBe(1_360_000);
  });

  it.each(["gpt-6.1-sol", "unknown-local-model"])("preserves the declared local zero-cost policy for %s", (model) => {
    for (const counts of [tokens, undefined]) {
      const estimate = buildThreadPricingSnapshotEstimate({ model, localModel: true, tokens: counts });
      expect(estimate.totalCostMicros).toBe(0);
      expect(estimate.tokens).toEqual(counts);
    }
  });
});

function projectMixedGateGroups(captures: number, groups: number) {
  const lines: ThreadUsageLineRecord[] = [];
  const subAgents: ThreadSubAgentSummary[] = [];
  const interceptions: ThreadTokenMiserInterceptionAccounting[] = [];
  let captureTurnReads = 0;
  let captureRowsChecked = 0;
  let gateTurnReads = 0;
  const record = (id: string, turnId: string, capture: boolean): ThreadTokenMiserInterceptionAccounting => ({
    objectId: id, toolUseId: id, toolName: "commandExecution", createdAt: 1,
    originalCharacters: 400, baselineParentTokens: 100, replacementTokens: 10,
    retrievedTokens: 0, estimatedParentTokensSaved: 90,
    get turnId() {
      if (capture) captureTurnReads++;
      else gateTurnReads++;
      return turnId;
    },
    get boundedCapture() {
      if (!capture) return undefined;
      captureRowsChecked++;
      return true as const;
    },
    ...(capture ? {} : { disposition: "passed_through", decisionSource: "policy" }),
  });
  for (let index = 0; index < groups; index++) {
    const turnId = "turn-" + index;
    const monitorId = "system:token-miser:gate-" + index;
    lines.push({ ...line(turnId, index + 1, { totalCostMicros: 5000 }), turnId });
    lines.push({ ...line(monitorId, index + 1, { totalCostMicros: 100 }), scope: "monitor", source: "monitor", sourceItemId: monitorId });
    subAgents.push({ monitorId, parentTurnId: turnId, task: "Fixture gate", status: "success", createdAt: 1, updatedAt: 1 });
    interceptions.push(record(monitorId, turnId, false));
  }
  for (let index = 0; index < captures; index++) interceptions.push(record("capture-" + index, "turn-0", true));
  const result = buildThreadPricingDisplay({
    pricing: { lines, summaries: [] }, subAgents, tokenMiserAccounting: {
      interceptions, interceptionCount: groups + captures, originalCharacters: 400 * interceptions.length,
      baselineParentTokens: 100 * interceptions.length, replacementTokens: 10 * interceptions.length, retrievedTokens: 0,
      estimatedParentTokensSaved: 90 * interceptions.length,
    },
  });
  return { groups: result.rows.map((row) => row.decisions?.map((decision) => decision.disposition) ?? []),
    captureTurnReads, captureRowsChecked, gateTurnReads };
}

it("indexes fallback Pricing gate decisions once and excludes capture records from every group", () => {
  expect(projectMixedGateGroups(2, 3)).toEqual({
    groups: [["passed_through"], ["passed_through"], ["passed_through"]], captureTurnReads: 0, captureRowsChecked: 2, gateTurnReads: 3,
  });
});

it("keeps captures in the token total and counts only reducer gates as decisions", () => {
  const accounting = { interceptionCount: 3, boundedCaptureCount: 2, estimatedParentTokensSaved: 240, passThroughCount: 0 };
  expect(buildTokenMiserSavingsSummary({ accounting })).toMatchObject({
    decisionCount: 1, boundedCaptureCount: 2, summarizedCount: 1, avoidedParentTokens: 240,
  });
  expect(buildTokenMiserSavingsSummary({ accounting: { ...accounting, interceptionCount: 2 } })).toMatchObject({
    decisionCount: 0, summarizedCount: 0, avoidedParentTokens: 240,
  });
});

it("does not fall back to priced gate cards when a capture charge is unknown", () => {
  const accounting = { interceptionCount: 1, estimatedParentTokensSaved: 240, suppressSavings: true as const };
  const gateTotals = { ...emptyTokenMiserGateAccountingTotals(), gateCount: 1, pricedCount: 1 };
  expect(buildTokenMiserSavingsSummary({ accounting, gateTotals })?.terms).toBeUndefined();
});

it("classifies billed capture Decisions and summarizers as auxiliary Token Miser work", () => {
  for (const id of [
    "system-token-miser-capture:1:attempt",
    "system:token-miser-capture:1:batch:b1:5",
    "system:token-miser-capture:summary",
    "system:token-miser-focused:focus",
  ]) {
    expect(isTokenMiserAuxiliaryHelper(id), id).toBe(true);
  }
  expect(isTokenMiserAuxiliaryHelper("ordinary-decision:1:attempt")).toBe(false);
});

describe("Antigravity omitted sub-agent provenance", () => {
  it("never double-counts omittedSubAgentCount across multiple provider summaries of one thread", () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 12 }),
      fc.integer({ min: 1, max: 5 }),
      (omitted, providerCount) => {
        const summaries: ThreadPricingSummary[] = Array.from({ length: providerCount }, (_, index) => ({
          backend: "acp:antigravity",
          cachedInputTokens: 100,
          currency: "USD",
          inputTokens: 200,
          ...(omitted > 0 ? { omittedSubAgentCount: omitted } : {}),
          outputTokens: 50,
          pricedUsageLineCount: 1,
          provider: index === 0 ? "google" : `provider-${index}`,
          reasoningOutputTokens: 0,
          threadId: "ag-thread",
          totalCostMicros: 10_000,
          totalTokens: 250,
          uncachedInputTokens: 100,
          unpricedUsageLineCount: 0,
          updatedAt: 1_000 + index,
          usageLineCount: 1,
        }));
        const combined = aggregateSummaries(summaries);
        expect(combined?.omittedSubAgentCount).toBe(omitted > 0 ? omitted : undefined);

        const family = summarizeThreadFamilyPricing({
          root: { backend: "acp:antigravity", threadId: "ag-thread" },
          members: [{ backend: "acp:antigravity", threadId: "ag-thread", title: "Antigravity" }],
          summaries,
          readAt: 2_000,
        });
        expect(family.members[0]?.omittedSubAgentCount).toBe(omitted > 0 ? omitted : undefined);
      },
    ));
  });

  it("derives omittedSubAgentCount from unmeasured Antigravity native sub-agents when summaries omit it", () => {
    const parentLine: ThreadUsageLineRecord = {
      ...line("turn-1", 1_000, { totalCostMicros: 1_367_000 }),
      backend: "acp:antigravity",
      provider: "google",
      threadId: "ag-thread",
    };
    const coveredLine: ThreadUsageLineRecord = {
      ...line("sub-covered", 1_100, { totalCostMicros: 50_000 }),
      backend: "acp:antigravity",
      provider: "google",
      scope: "monitor",
      source: "monitor",
      sourceItemId: "acp-native:covered",
      threadId: "ag-thread",
    };
    const subAgents: ThreadSubAgentSummary[] = [
      { monitorId: "acp-native:omitted-1", backend: "acp:antigravity", task: "Worker 1", status: "success", createdAt: 1, updatedAt: 2 },
      { monitorId: "acp-native:covered", backend: "acp:antigravity", task: "Worker 2", status: "success", createdAt: 1, updatedAt: 2 },
      { monitorId: "system:token-miser:gate-1", backend: "codex", task: "Gate", status: "success", createdAt: 1, updatedAt: 2 },
    ];
    const display = buildThreadPricingDisplay({
      pricing: { lines: [parentLine, coveredLine], summaries: [] },
      subAgents,
    });
    expect(display.summary?.omittedSubAgentCount).toBe(1);

    const nonAntigravity = buildThreadPricingDisplay({
      pricing: { lines: [{ ...parentLine, backend: "acp:grok" }], summaries: [] },
      subAgents: [{ monitorId: "acp-native:grok-1", backend: "acp:grok", task: "Grok worker", status: "success", createdAt: 1, updatedAt: 2 }],
    });
    expect(nonAntigravity.summary?.omittedSubAgentCount).toBeUndefined();
  });

  it("ignores superseded monitor lines in fallback count and skips fallback when historyPage is authoritative", () => {
    const parentLine: ThreadUsageLineRecord = {
      ...line("turn-1", 1_000, { totalCostMicros: 1_367_000 }),
      backend: "acp:antigravity",
      provider: "google",
      threadId: "ag-thread",
    };
    const supersededMonitorLine: ThreadUsageLineRecord = {
      ...line("sub-superseded", 1_100, { totalCostMicros: 50_000 }),
      backend: "acp:antigravity",
      provider: "google",
      scope: "monitor",
      source: "monitor",
      sourceItemId: "acp-native:worker-1",
      status: "superseded",
      threadId: "ag-thread",
    };
    const subAgents: ThreadSubAgentSummary[] = [
      { monitorId: "acp-native:worker-1", backend: "acp:antigravity", task: "Worker 1", status: "success", createdAt: 1, updatedAt: 2 },
    ];

    // A superseded monitor line does not count as reporting that sub-agent.
    const withSuperseded = buildThreadPricingDisplay({
      pricing: { lines: [parentLine, supersededMonitorLine], summaries: [] },
      subAgents,
    });
    expect(withSuperseded.summary?.omittedSubAgentCount).toBe(1);

    // When an authoritative paginated historyPage omits omittedSubAgentCount (because
    // worker-1's covering usage line lives on another page), do not falsely re-derive it.
    const paginatedDisplay = buildThreadPricingDisplay({
      historyPage: {
        revision: "rev-1",
        lines: [parentLine],
        compactions: [],
        lineTotals: new Map(),
        totals: { hasEstimatedRows: false, totalCreditMicros: 0 },
        spendByModel: [],
        summary: {
          backend: "acp:antigravity",
          cachedInputTokens: 0,
          currency: "USD",
          inputTokens: 1_000,
          outputTokens: 100,
          pricedUsageLineCount: 2,
          provider: "google",
          reasoningOutputTokens: 0,
          threadId: "ag-thread",
          totalCostMicros: 1_417_000,
          totalTokens: 1_100,
          uncachedInputTokens: 1_000,
          unpricedUsageLineCount: 0,
          updatedAt: 1_100,
          usageLineCount: 2,
        },
        totalRows: 2,
      },
      subAgents,
    });
    expect(paginatedDisplay.summary?.omittedSubAgentCount).toBeUndefined();
  });

  it("preserves omittedSubAgentCount across non-USD summaries, summary-less ledgers, and empty pre-usage displays", () => {
    // MBT counterexample (7 runs): non-USD summary still carries partial sub-agent provenance into USD family totals.
    const creditsSummary: ThreadPricingSummary = {
      backend: "acp:antigravity",
      cachedInputTokens: 0,
      currency: "CREDITS",
      inputTokens: 0,
      omittedSubAgentCount: 1,
      outputTokens: 0,
      pricedUsageLineCount: 0,
      provider: "google",
      reasoningOutputTokens: 0,
      threadId: "ag-credits",
      totalCostMicros: 0,
      totalTokens: 0,
      uncachedInputTokens: 0,
      unpricedUsageLineCount: 1,
      updatedAt: 1,
      usageLineCount: 1,
    };
    const family = summarizeThreadFamilyPricing({
      root: { backend: "acp:antigravity", threadId: "ag-credits" },
      members: [{ backend: "acp:antigravity", threadId: "ag-credits", title: "Root" }],
      summaries: [creditsSummary],
      readAt: 10,
    });
    expect(family.members[0]?.omittedSubAgentCount).toBe(1);

    // MBT counterexample (2 runs): aggregateSummaries preserves omittedSubAgentCount across mixed currencies.
    const mixedAgg = aggregateSummaries([
      { ...creditsSummary, omittedSubAgentCount: undefined },
      { ...creditsSummary, currency: "USD", omittedSubAgentCount: 2 },
    ]);
    expect(mixedAgg?.omittedSubAgentCount).toBe(2);

    // Pure property: aggregateSummaries always preserves the maximum omittedSubAgentCount across any currency/order mix.
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            currency: fc.constantFrom("USD", "CREDITS"),
            provider: fc.constantFrom("google", "openai"),
            omittedSubAgentCount: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 4, size: "max" },
        ),
        (specs) => {
          const summaries = specs.map((spec) => ({
            ...creditsSummary,
            currency: spec.currency,
            provider: spec.provider,
            ...(spec.omittedSubAgentCount !== undefined ? { omittedSubAgentCount: spec.omittedSubAgentCount } : { omittedSubAgentCount: undefined }),
          }));
          const maxOmitted = specs.reduce((max, spec) => Math.max(max, spec.omittedSubAgentCount ?? 0), 0);
          expect(aggregateSummaries(summaries)?.omittedSubAgentCount ?? 0).toBe(maxOmitted);
        },
      ),
      { numRuns: 50 },
    );

    // MBT counterexample: summary-less ledger carrying pricing.omittedSubAgentCount keeps it even when subAgents is empty.
    const parentLine: ThreadUsageLineRecord = {
      ...line("turn-1", 1_000, { totalCostMicros: 1_367_000 }),
      backend: "acp:antigravity",
      provider: "google",
      threadId: "ag-summaryless",
    };
    const summarylessDisplay = buildThreadPricingDisplay({
      pricing: { lines: [parentLine], summaries: [], omittedSubAgentCount: 2 },
      subAgents: [],
    });
    expect(summarylessDisplay.summary?.omittedSubAgentCount).toBe(2);
    expect(summarylessDisplay.omittedSubAgentCount).toBe(2);

    // MBT counterexample: empty pre-usage display still surfaces omittedSubAgentCount from pricing or historyPage.
    const emptyLedgerDisplay = buildThreadPricingDisplay({
      pricing: { lines: [], summaries: [], omittedSubAgentCount: 1 },
      subAgents: [],
    });
    expect(emptyLedgerDisplay.summary).toBeUndefined();
    expect(emptyLedgerDisplay.omittedSubAgentCount).toBe(1);

    const emptyPageDisplay = buildThreadPricingDisplay({
      historyPage: {
        revision: "rev-empty",
        lines: [],
        compactions: [],
        lineTotals: new Map(),
        totals: { hasEstimatedRows: false, totalCreditMicros: 0 },
        spendByModel: [],
        omittedSubAgentCount: 1,
        totalRows: 0,
      },
    });
    expect(emptyPageDisplay.summary).toBeUndefined();
    expect(emptyPageDisplay.omittedSubAgentCount).toBe(1);
  });
});
