import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import type { NavigationThreadSummary, ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadContextPanel } from "../ThreadContextPanel";
import type { ComponentProps } from "react";
import type { DesktopApi } from "../../../lib/desktop-api";
import { PricingPanel } from "../context-panels/PricingPanel";
import { formatPricingModelLabel, priceLocalModelUsage } from "@pwragent/shared/local-model-pricing";
import * as spend from "@pwragent/shared/thread-pricing-display";
import * as formatting from "../context-panels/subagent-format";
import * as rail from "../context-panels/context-rail-shared";
import { buildTokenMiserPricingFixture } from "./token-miser-pricing-fixture";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("shows current-model historical estimates above account usage with an attribution warning", () => {
  const display = spend.buildThreadPricingDisplay({ pricing: { lines: [], summaries: [], snapshot: {
    model: "gpt-6.1-sol",
    modelLabel: "GPT-6.1 Sol",
    tokens: { inputTokens: 1_000_000, cachedInputTokens: 800_000, outputTokens: 20_000, reasoningOutputTokens: 10_000, totalTokens: 1_020_000 },
  } } });
  const view = render(<PricingPanel display={display} />);
  const card = view.container.querySelector(".pricing-snapshot-card")!;
  expect(card).toHaveTextContent("GPT-6.1 Sol");
  expect(card).toHaveTextContent("1,020,000");
  expect(card).toHaveTextContent("200,000");
  expect(card).toHaveTextContent("800,000");
  expect(card).toHaveTextContent("20,000");
  expect(card).toHaveTextContent("10,000");
  expect(card).toHaveTextContent("estimated");
  expect(card).toHaveTextContent("all tokens used the current model at today's list prices");
  expect(card).toHaveTextContent("model switches, speed settings, and earlier provider price changes");
  expect(view.queryByText("No usage pricing recorded yet.")).not.toBeInTheDocument();
  expect(view.container.querySelector(".pricing-usage-row")).toBeNull();
});

it("shows the provider's exact native amount beside the independent credit estimate", () => {
  const snapshot = { pricingSource: "provider" as const, estimatedCostMicros: 50_000, nativeUsageUsdMicros: 12_345 };
  const view = render(<PricingPanel pricing={{ lines: [], summaries: [], snapshot }} />);
  const card = view.container.querySelector(".pricing-snapshot-card")!;
  expect(card).toHaveTextContent("Provider-reported native usage$0.012345");
  expect(card).toHaveTextContent("$0.050 estimated");
  expect(card).toHaveTextContent("credit estimate");

  const { pricing } = buildTokenMiserPricingFixture();
  view.rerender(<PricingPanel pricing={{ ...pricing, snapshot: { nativeUsageUsdMicros: 0 } }} />);
  expect(view.container.querySelector(".pricing-summary-card")).toHaveTextContent("Provider-reported native usage$0.00");
  expect(view.queryAllByText("Provider-reported native usage")).toHaveLength(1);
  view.rerender(<PricingPanel pricing={pricing} />);
  expect(view.queryByText("Provider-reported native usage")).not.toBeInTheDocument();
});

it("renders recorded rows while native usage is pending and shares the amount across pages", async () => {
  const { pricing } = buildTokenMiserPricingFixture();
  const page = (limit: number) => ({ ...spend.buildThreadPricingDisplay({ pricing, limit }), nativeUsageDeferred: true as const });
  const thread = { id: "recorded", source: "codex" as const };
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const readThread = vi.fn<NonNullable<DesktopApi["readThread"]>>(async () => {
    await pending;
    return {
      backend: "codex", threadId: thread.id, fetchedAt: 1,
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      display: { pricing: { ...spend.buildThreadPricingDisplay({}), nativeUsageUsdMicros: 0 }, revision: "native-zero" },
    };
  });
  const desktopApi = { readThread };
  const view = render(<PricingPanel desktopApi={desktopApi} thread={thread} display={page(1)} />);
  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));
  expect(readThread.mock.calls[0]![0]).toMatchObject({ threadId: thread.id, display: { resource: "native-usage" } });
  expect(view.container.querySelector(".pricing-usage-row")).toBeInTheDocument();
  expect(view.queryByText("Provider-reported native usage")).not.toBeInTheDocument();
  view.rerender(<PricingPanel desktopApi={desktopApi} thread={thread} display={page(2)} />);
  await act(async () => { finish(); });
  expect(view.container.querySelector(".pricing-summary-card")).toHaveTextContent("Provider-reported native usage$0.00");
  view.rerender(<PricingPanel desktopApi={desktopApi} thread={thread} display={page(3)} />);
  expect(readThread).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector(".pricing-summary-card")).toHaveTextContent("Provider-reported native usage$0.00");
});

it("shows unavailable historical totals without inventing a price", () => {
  const view = render(<PricingPanel pricing={{ lines: [], summaries: [], snapshot: { model: "gpt-6.1-sol", modelLabel: "GPT-6.1 Sol" } }} />);
  const card = view.container.querySelector(".pricing-snapshot-card")!;
  expect(card).toHaveTextContent("GPT-6.1 Sol");
  expect(card).toHaveTextContent("Usage cost unavailable");
  expect(card).toHaveTextContent("Codex has not provided historical token totals");
  expect(card).not.toHaveTextContent("$0.00");
});

it("shows Astra list rates even when historical usage is completely unavailable", () => {
  const view = render(<PricingPanel pricing={{ lines: [], summaries: [], snapshot: {
    model: "gpt-6-astra", modelLabel: "GPT-6 Astra",
  } }} />);
  const card = view.container.querySelector(".pricing-snapshot-card")!;
  expect(card).toHaveTextContent("Usage cost unavailable");
  expect(card).toHaveTextContent("per 1M tokens");
  expect(card).toHaveTextContent("Uncached input rate$10.00");
  expect(card).toHaveTextContent("Cached input rate$1.00");
  expect(card).toHaveTextContent("Output rate$50.00");
  expect(card).toHaveTextContent("a total cost requires token usage");
  expect(card).not.toHaveTextContent("$0.00");
});

it("shows the exact DeepSeek cached-input unit rate", () => {
  const view = render(<PricingPanel pricing={{ lines: [], summaries: [], snapshot: { model: "@mathos/deepseek-v4.1-flash" } }} />);
  expect(view.container.querySelector(".pricing-snapshot-card")).toHaveTextContent("Cached input rate$0.001014");
});

it("round-trips fractional unit rates without rounding them up as running costs", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 999_999 }), (millionths) => {
    const rate = millionths / 1_000_000;
    const view = render(<PricingPanel pricing={{ lines: [], summaries: [], snapshot: {
      rate: { inputPerMillion: rate, cachedInputPerMillion: rate, outputPerMillion: rate },
    } }} />);
    try {
      const values = Array.from(view.container.querySelectorAll(".rail-summary-card__section .rail-summary-card__row"));
      expect(values).toHaveLength(3);
      for (const row of values) {
        expect(Number(row.textContent!.split("$")[1])).toBe(rate);
      }
    } finally {
      view.unmount();
    }
  }), { numRuns: 25 });
});

it("shows the known Astra subtotal even when a MathOS group has no price or counts", () => {
  const view = render(<PricingPanel pricing={{ lines: [], summaries: [], snapshot: {
    pricingSource: "provider", model: "gpt-6.1-sol", groups: [
      { model: "gpt-6-astra", serviceTier: "priority", tokens: { inputTokens: 1_000, cachedInputTokens: 800, outputTokens: 100 } },
      { model: "@mathos/glm-5.3", tokens: {} },
    ],
  } }} />);
  const card = view.container.querySelector(".pricing-snapshot-card")!;
  expect(card.querySelector(".rail-summary-card__primary")).toHaveTextContent("$0.016+ estimated");
  expect(card).toHaveTextContent("gpt-6-astra · Fast");
  expect(card).toHaveTextContent("1 model/speed group could not be priced");
  expect(card).toHaveTextContent("priced usage only; unpriced usage is excluded");
  expect(card).toHaveTextContent("each recorded model and speed");
  expect(card).not.toHaveTextContent("all tokens used the current model");
  expect(card).not.toHaveTextContent("$0.000");
});

it("labels reference-priced historical MathOS usage as assumed OpenRouter pricing", () => {
  const view = render(<PricingPanel pricing={{ lines: [], summaries: [], snapshot: {
    pricingSource: "provider", model: "@mathos/glm-5.3", groups: [
      { model: "@mathos/glm-5.3", tokens: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 1_000_000 } },
    ],
  } }} />);
  const card = view.container.querySelector(".pricing-snapshot-card")!;
  expect(card).toHaveTextContent("$3.69 estimated");
  expect(card).toHaveTextContent("$3.69 assumed");
  expect(card).toHaveTextContent("Assumed OpenRouter prices (2026-11-15)");
  expect(card).toHaveTextContent("Actual provider charges may differ");
});

it("labels live reference prices and their summary as assumed estimates", () => {
  const view = render(<PricingPanel pricing={{ lines: [buildMonitorLine({
    model: "@mathos/glm-5.3", pricingCatalogId: "openrouter-assumed", totalCostMicros: 3_684_000,
  })], summaries: [] }} />);
  expect(view.container.querySelector(".pricing-summary-card")).toHaveTextContent("Includes assumed OpenRouter prices");
  expect(view.container.querySelector(".pricing-summary-card .rail-summary-card__primary")).toHaveTextContent("estimated");
  expect(view.container.querySelector(".pricing-usage-row")).toHaveTextContent("assumed OpenRouter price");
});

it("replaces the fallback card when normal pricing is available", () => {
  const fallbackEstimate = spend.buildThreadPricingSnapshotEstimate({ model: "gpt-6.1-sol" });
  const empty = spend.buildThreadPricingDisplay({ pricing: { lines: [], summaries: [], snapshot: { model: "gpt-6.1-sol" } } });
  const view = render(<PricingPanel display={empty} />);
  expect(view.container.querySelector(".pricing-snapshot-card")).toBeInTheDocument();
  const { pricing } = buildTokenMiserPricingFixture();
  // A stale fallback in a merged viewer snapshot must not add a second card.
  view.rerender(<PricingPanel display={{ ...spend.buildThreadPricingDisplay({ pricing }), fallbackEstimate }} />);
  expect(view.container.querySelector(".pricing-snapshot-card")).not.toBeInTheDocument();
  expect(view.container.querySelector(".pricing-summary-card")).toBeInTheDocument();
});

it("shows zero-cost local estimates and describes the local pricing assumption", () => {
  const view = render(<PricingPanel pricing={{ lines: [], summaries: [], snapshot: {
    model: "gpt-6.1-sol", localModel: true,
    tokens: { inputTokens: 1_000, cachedInputTokens: 800, outputTokens: 100, totalTokens: 1_100 },
  } }} />);
  const card = view.container.querySelector(".pricing-snapshot-card")!;
  expect(card).toHaveTextContent("$0.000 estimated");
  expect(card).toHaveTextContent("declared local with zero token cost");
  expect(card).not.toHaveTextContent("today's list prices");
});

it("balances the two summary cards without rounding the usage rows or accounting", () => {
  const { pricing, accounting } = buildTokenMiserPricingFixture();
  pricing.lines[0] = { ...pricing.lines[0]!, totalCostMicros: 30_039_073 };
  pricing.lines[1] = { ...pricing.lines[1]!, totalCostMicros: 113_330 };
  pricing.summaries = [spend.aggregateUsageLines(pricing.lines)!];
  accounting.savings = {
    ...accounting.savings!,
    withoutGateCostMicros: 29_486_274,
    gateCostMicros: 113_330,
    revealedCostMicros: 16_310_766,
    savingsMicros: 13_062_178,
  };
  // The fixture has a $12.26 gap, bringing the exact total to $42.412403.
  const display = spend.buildThreadPricingDisplay({ pricing, tokenMiserAccounting: accounting });
  const before = structuredClone(display);
  const view = render(<PricingPanel display={display} />);
  const pricingCard = view.container.querySelector(".pricing-summary-card")!;
  const savingsCard = view.container.querySelector(".token-miser-summary-card")!;
  expect(pricingCard.querySelector(".rail-summary-card__primary")).toHaveTextContent("$42.41 estimated");
  expect(Array.from(pricingCard.querySelectorAll(".pricing-spend-row__cost")).map((row) => row.textContent))
    .toEqual(["$42.30 estimated", "$0.11"]);
  expect(savingsCard).toHaveTextContent("$13.06 saved");
  expect(savingsCard).toHaveTextContent("$55.47 unfiltered");
  expect(Array.from(savingsCard.querySelectorAll(".rail-summary-card__row-value")).slice(0, 3).map((row) => row.textContent))
    .toEqual(["$29.48", "$0.11", "$16.31"]);
  expect(savingsCard.querySelector(".token-miser-summary-card__figure"))
    .toHaveAttribute("title", "$13.062178 before display rounding");
  expect(view.container.querySelector(".pricing-usage-row")).toHaveTextContent("$30.04");
  expect(display).toEqual(before);
});

it.each([true, false])("includes historical usage in the savings baseline (provider summary: %s)", (hasSummary) => {
  const { pricing, accounting } = buildTokenMiserPricingFixture();
  if (!hasSummary) pricing.summaries = [];
  const display = spend.buildThreadPricingDisplay({ pricing, tokenMiserAccounting: accounting });
  const view = render(<PricingPanel display={display} />);
  expect(view.container.querySelector(".pricing-summary-card")).toHaveTextContent("$32.45 estimated");
  const card = view.container.querySelector(".token-miser-summary-card");
  expect(card).toHaveTextContent("$7.71 saved");
  expect(card).toHaveTextContent("$40.16 unfiltered");
  expect(card).toHaveTextContent("19.2% less");
});

it("prices historical gaps at the small-context rate without a known context window", () => {
  const { pricing } = buildTokenMiserPricingFixture();
  const display = spend.buildThreadPricingDisplay({ pricing });
  const gap = display.rows.find((row) => row.line.estimatedUsageGap)?.line;
  expect(gap).toMatchObject({
    inputTokens: 10_226_000,
    cachedInputTokens: 10_000_000,
    uncachedInputTokens: 226_000,
    priceStatus: "priced",
    pricingRateId: "openai:2026-09-04:gpt-6-astra:standard:input-lte-272k",
    totalCostMicros: 12_260_000,
  });
  // Missing context metadata alone must never manufacture a historical gap.
  const complete = { ...pricing.lines[0]!, cumulativeInputTokens: 2_100_000, cumulativeCachedInputTokens: 100_000 };
  expect(spend.buildPricingDisplayLines([complete]).some((line) => line.estimatedUsageGap)).toBe(false);
});

function buildMonitorLine(
  overrides: Partial<ThreadUsageLineRecord> = {},
): ThreadUsageLineRecord {
  return {
    backend: "codex",
    cachedInputCostMicros: 0,
    cachedInputTokens: 0,
    createdAt: 1_800_000_000_000,
    currency: "USD",
    inputTokens: 100,
    model: "gpt-5.5",
    outputCostMicros: 0,
    outputTokens: 10,
    priceStatus: "priced",
    provider: "openai",
    reasoningOutputTokens: 0,
    scope: "monitor",
    source: "monitor",
    sourceItemId: "mon-1",
    status: "finalized",
    threadId: "thread-1",
    totalCostMicros: 1_000,
    totalTokens: 110,
    uncachedInputCostMicros: 0,
    uncachedInputTokens: 100,
    usageLineId: "mon-line-1",
    ...overrides,
  };
}

it("shows a local model label and zero price without changing its accounting identity", () => {
  const id = "@bonsai//models/private/bonsai.gguf";
  const original = buildMonitorLine({
    scope: "turn", model: id, modelLabel: "PrismML Bonsai 2 27B",
    priceStatus: "unpriced", priceUnavailableReason: "missing-rate",
  });
  const local = priceLocalModelUsage(original);
  const { getAllByText, queryByText, container } = render(<PricingPanel pricing={{ lines: [local], summaries: [] }} />);
  expect(getAllByText("PrismML Bonsai 2 27B").length).toBeGreaterThan(0);
  expect(queryByText(id)).toBeNull();
  expect(container.textContent).not.toContain("Unpriced");
  expect(container.textContent).not.toContain("could not be priced");
  expect(container.textContent).toContain("$0.000");
  expect(container.textContent).toContain("Local");
  expect(local.model).toBe(id);
  expect(local.totalTokens).toBe(original.totalTokens);
  expect(original.priceStatus).toBe("unpriced");
});

it("keeps remote model IDs and shortens only absolute filesystem paths", () => {
  expect(formatPricingModelLabel("vendor/model-name")).toBe("vendor/model-name");
  expect(formatPricingModelLabel("/models/bonsai.gguf")).toBe("bonsai.gguf");
  expect(formatPricingModelLabel(String.raw`C:\models\bonsai.gguf`)).toBe("bonsai.gguf");
  expect(formatPricingModelLabel("/models/bonsai.gguf", "Bonsai")).toBe("Bonsai");
});

it.each([undefined, "/models/private/bonsai.gguf"])("shortens historical qualified paths in the current model, groups, and usage rows with label %s", (modelLabel) => {
  const model = "@bonsai//models/private/bonsai.gguf";
  const line = buildMonitorLine({ model, modelLabel });
  const pricing = { lines: [] as ThreadUsageLineRecord[], summaries: [], snapshot: {
    model, modelLabel, localModel: true,
    tokens: { inputTokens: 100, outputTokens: 10 },
    groups: [{ model, localModel: true, tokens: { inputTokens: 100, outputTokens: 10 } }],
  } };
  const original = structuredClone(pricing);
  const view = render(<PricingPanel pricing={pricing} />);
  expect(view.container.querySelector(".pricing-snapshot-card")).toHaveTextContent("Current modelbonsai.gguf");
  expect(view.getAllByText("bonsai.gguf").length).toBeGreaterThan(1);
  expect(view.container.textContent).not.toContain("/models/private");
  view.rerender(<PricingPanel pricing={{ ...pricing, lines: [line] }} />);
  expect(view.container.querySelector(".pricing-usage-row")).toHaveTextContent("bonsai.gguf");
  expect(view.container.textContent).not.toContain("/models/private");
  expect(pricing).toEqual(original);
});

it("retains zero local pricing for projected historical gaps", () => {
  const line = priceLocalModelUsage(buildMonitorLine({
    scope: "turn", model: "/models/bonsai.gguf", modelLabel: "Bonsai",
    inputTokens: 100, uncachedInputTokens: 100, outputTokens: 10,
    cumulativeInputTokens: 1000, cumulativeUncachedInputTokens: 1000,
    cumulativeCachedInputTokens: 0, cumulativeOutputTokens: 100,
    cumulativeReasoningOutputTokens: 0,
  }));
  const display = spend.buildThreadPricingDisplay({ pricing: { lines: [line], summaries: [] } });
  expect(display.rows.some((row) => row.line.estimatedUsageGap)).toBe(true);
  expect(display.rows.every((row) => row.line.priceStatus === "priced" && row.line.totalCostMicros === 0)).toBe(true);
  expect(display.summary?.unpricedUsageLineCount).toBe(0);
});

it("ticks only live timestamps and keeps completed cards and pricing calculations static", () => {
  vi.useFakeTimers();
  const startedAt = 1_800_000_000_000;
  vi.setSystemTime(startedAt + 10_000);
  const calculate = vi.spyOn(spend, "buildThreadPricingDisplay");
  const formatTokens = vi.spyOn(formatting, "formatTokenCount");
  const formatTimestamp = vi.spyOn(rail, "formatTimestamp");
  const active = buildMonitorLine({
    usageLineId: "active", scope: "turn", source: "live",
    turnId: "turn-active", startedAt, status: "pending",
  });
  const completed = buildMonitorLine({
    usageLineId: "completed", scope: "turn", source: "live",
    turnId: "turn-completed", startedAt: startedAt - 60_000,
    completedAt: startedAt - 50_000,
  });
  const pricing = { lines: [active, completed], summaries: [] };
  const view = render(<PricingPanel activeTurnId="turn-active" pricing={pricing} />);
  const durations = () => Array.from(view.container.querySelectorAll(".rail-card__duration"))
    .map((element) => element.textContent);
  const before = durations();
  calculate.mockClear();
  formatTokens.mockClear();
  formatTimestamp.mockClear();

  act(() => { vi.advanceTimersByTime(3_000); });
  expect(durations()).not.toEqual(before);
  expect(calculate).not.toHaveBeenCalled();
  expect(formatTokens).not.toHaveBeenCalled();
  expect(formatTimestamp.mock.calls.every(([timestamp]) => timestamp === startedAt)).toBe(true);

  // An unrelated parent update must not rebuild the pricing cards either.
  formatTimestamp.mockClear();
  view.rerender(<PricingPanel activeTurnId="turn-active" pricing={pricing} />);
  expect(formatTimestamp).not.toHaveBeenCalled();
  expect(formatTokens).not.toHaveBeenCalled();

  // A real usage update invalidates cached calculations and updates the cards.
  view.rerender(<PricingPanel activeTurnId="turn-active" pricing={{
    ...pricing,
    lines: [{ ...active, uncachedInputTokens: 987654 }, completed],
  }} />);
  expect(calculate).toHaveBeenCalledTimes(1);
  expect(formatTokens).toHaveBeenCalledWith(987654);

  view.rerender(<PricingPanel pricing={pricing} />);
  formatTimestamp.mockClear();
  act(() => { vi.advanceTimersByTime(3_000); });
  expect(formatTimestamp).not.toHaveBeenCalled();
});

it("keeps pricing cards cached across rail updates even with an Explorer callback", () => {
  const formatTokens = vi.spyOn(formatting, "formatTokenCount");
  const props: ComponentProps<typeof ThreadContextPanel> = {
    activeTab: "pricing",
    backends: [],
    onActiveTabChange: vi.fn(),
    onOpenToolOutputIncidentExplorer: vi.fn(),
    pinned: true,
    pricing: { lines: [buildMonitorLine()], summaries: [] },
    thread: {
      id: "thread-1", title: "Fixture", titleSource: "explicit", source: "codex",
      linkedDirectories: [], inbox: { inInbox: true },
    },
  };
  const view = render(<ThreadContextPanel {...props} width={380} />);
  expect(formatTokens).toHaveBeenCalled();
  formatTokens.mockClear();
  view.rerender(<ThreadContextPanel {...props} width={420} />);
  expect(formatTokens).not.toHaveBeenCalled();
});

// Recreate the IPC/federation boundary: every poll/notification has new
// objects, including unchanged finalized rows and nested accounting.
function wireCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

it("preserves historical DOM and formatting across remote snapshots, active updates and insertion", () => {
  const formatTokens = vi.spyOn(formatting, "formatTokenCount");
  const calculate = vi.spyOn(spend, "buildThreadPricingDisplay");
  const historical = buildMonitorLine({
    usageLineId: "historical", scope: "turn", source: "live", turnId: "old-turn",
    uncachedInputTokens: 123456, createdAt: 1_800_000_000_000,
    startedAt: 1_800_000_000_000, completedAt: 1_800_000_001_000,
  });
  const active = buildMonitorLine({
    usageLineId: "active", scope: "turn", source: "live", turnId: "active-turn",
    uncachedInputTokens: 234567, createdAt: 1_800_000_010_000, status: "pending",
  });
  const props = {
    activeTurnId: "active-turn",
    pricing: { lines: [active, historical], summaries: [] },
    displayOptions: { codexCredits: false, usd: true },
  };
  const view = render(<PricingPanel {...wireCopy(props)} />);
  const cards = () => Array.from(view.container.querySelectorAll("li.pricing-usage-row"));
  const [activeCard, historicalCard] = cards();
  for (let update = 0; update < 5; update += 1) {
    formatTokens.mockClear();
    calculate.mockClear();
    view.rerender(<PricingPanel {...wireCopy(props)} />);
    expect(calculate).not.toHaveBeenCalled();
    expect(formatTokens).not.toHaveBeenCalled();
    expect(cards()[0]).toBe(activeCard);
    expect(cards()[1]).toBe(historicalCard);
  }
  for (let update = 1; update <= 3; update += 1) {
    formatTokens.mockClear();
    view.rerender(<PricingPanel {...wireCopy({
      ...props,
      pricing: { ...props.pricing, lines: [{ ...active, uncachedInputTokens: 234567 + update }, historical] },
    })} />);
    expect(formatTokens).toHaveBeenCalledWith(234567 + update);
    expect(formatTokens).not.toHaveBeenCalledWith(123456);
    expect(cards()[0]).toBe(activeCard);
    expect(cards()[1]).toBe(historicalCard);
  }
  formatTokens.mockClear();
  const inserted = buildMonitorLine({
    usageLineId: "inserted", uncachedInputTokens: 345678, createdAt: 1_800_000_020_000,
  });
  view.rerender(<PricingPanel {...wireCopy({
    ...props, pricing: { ...props.pricing, lines: [inserted, active, historical] },
  })} />);
  expect(cards()).toHaveLength(3);
  expect(cards()[1]).toBe(activeCard);
  expect(cards()[2]).toBe(historicalCard);
  expect(formatTokens).toHaveBeenCalledWith(345678);
  expect(formatTokens).not.toHaveBeenCalledWith(123456);

  // A late historical correction also changes subsequent running totals.
  const previousActiveText = activeCard?.textContent;
  view.rerender(<PricingPanel {...wireCopy({
    ...props, pricing: { ...props.pricing, lines: [active, { ...historical, totalCostMicros: 9_000_000 }] },
  })} />);
  expect(cards()[0]).toBe(activeCard);
  expect(activeCard?.textContent).not.toBe(previousActiveText);
  expect(historicalCard).toHaveTextContent("$9");

  // IDs can be reused by another thread. Its cards must get fresh instances.
  view.rerender(<PricingPanel {...wireCopy({
    ...props, pricing: { ...props.pricing, lines: [active, historical].map((line) => ({ ...line, threadId: "other-thread" })) },
  })} />);
  expect(cards()[0]).not.toBe(activeCard);
  expect(cards()[1]).not.toBe(historicalCard);
});

it("retains expanded Token Miser cards and only reformats the changed gate", () => {
  const formatTokens = vi.spyOn(formatting, "formatTokenCount");
  const parent = buildMonitorLine({
    usageLineId: "parent", scope: "turn", source: "live", turnId: "parent-turn",
    uncachedInputTokens: 111111,
  });
  const gate = buildMonitorLine({
    usageLineId: "gate", sourceItemId: "system:token-miser:gate",
    createdAt: parent.createdAt + 1000, uncachedInputTokens: 222222,
  });
  const props: ComponentProps<typeof PricingPanel> = {
    pricing: { lines: [parent, gate], summaries: [] },
    subAgents: [{
      monitorId: gate.sourceItemId!, parentTurnId: "parent-turn", agentName: "Token Miser",
      status: "success", task: "Fixture gate", createdAt: gate.createdAt, updatedAt: gate.createdAt,
      tokenMiserAccounting: {
        baselineParentCostMicros: 500_000, baselineParentTokens: 10000,
        currency: "USD", gateCostMicros: 2000, gateModel: "gpt-5.6-luna",
        gateTotalTokens: 2100, originalModel: "gpt-5.6-sol",
        revealedParentCostMicros: 1500, revealedParentTokens: 300, savingsMicros: 496500,
      },
    }],
  };
  const sibling = { ...gate, usageLineId: "sibling-gate", sourceItemId: "system:token-miser:sibling", uncachedInputTokens: 333333 };
  props.pricing!.lines.push(sibling);
  props.subAgents!.push({ ...wireCopy(props.subAgents![0]!), monitorId: sibling.sourceItemId });
  const view = render(<PricingPanel {...wireCopy(props)} />);
  const fold = view.getByRole("button", { name: /Token Miser.*saved/ });
  act(() => { fold.click(); });
  const gateCard = view.container.querySelector(".pricing-token-miser li.pricing-usage-row");
  expect(gateCard).not.toBeNull();
  formatTokens.mockClear();
  view.rerender(<PricingPanel {...wireCopy(props)} />);
  expect(fold).toHaveAttribute("aria-expanded", "true");
  expect(view.container.querySelector(".pricing-token-miser li.pricing-usage-row")).toBe(gateCard);
  expect(formatTokens).not.toHaveBeenCalled();

  const changed = wireCopy(props);
  changed.subAgents![0]!.tokenMiserAccounting!.savingsMicros = 396500;
  view.rerender(<PricingPanel {...changed} />);
  expect(fold).toHaveAttribute("aria-expanded", "true");
  expect(fold).toHaveTextContent("$0.90 saved");
  expect(view.container.querySelector(".pricing-token-miser li.pricing-usage-row")).toBe(gateCard);
  expect(formatTokens).toHaveBeenCalledWith(222222);
  expect(formatTokens).not.toHaveBeenCalledWith(333333);

  const switched = wireCopy(changed);
  switched.pricing!.lines = switched.pricing!.lines.map((line) => ({ ...line, threadId: "other-thread" }));
  view.rerender(<PricingPanel {...switched} />);
  const newFold = view.getByRole("button", { name: /Token Miser.*saved/ });
  expect(newFold).not.toBe(fold);
  expect(newFold).toHaveAttribute("aria-expanded", "false");
});

it("keeps card formatting static when the transcript scroll callback changes, but invokes its latest handler", () => {
  const formatTokens = vi.spyOn(formatting, "formatTokenCount");
  const line = buildMonitorLine({ scope: "turn", source: "live", turnId: "turn-1" });
  const pricing = { lines: [line], summaries: [] };
  const first = vi.fn();
  const latest = vi.fn();
  const view = render(<PricingPanel pricing={pricing} onScrollToTurn={first} />);
  const button = view.getByRole("button", { name: /Scroll the transcript to this turn/ });
  formatTokens.mockClear();
  view.rerender(<PricingPanel pricing={wireCopy(pricing)} onScrollToTurn={latest} />);
  expect(formatTokens).not.toHaveBeenCalled();
  expect(view.getByRole("button", { name: /Scroll the transcript to this turn/ })).toBe(button);
  act(() => { button.click(); });
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledWith("turn-1", line.createdAt);
  view.rerender(<PricingPanel pricing={wireCopy(pricing)} />);
  expect(view.queryByRole("button", { name: /Scroll the transcript to this turn/ })).toBeNull();
});

it("formats one changed card out of a full page of twenty remote usage rows", () => {
  const formatTokens = vi.spyOn(formatting, "formatTokenCount");
  const thread: NonNullable<ComponentProps<typeof PricingPanel>["thread"]> = { source: "codex", id: "thread-1", updatedAt: 0,
    federation: { ref: { backend: "codex", threadId: "thread-1", target: { scope: "remote", instanceId: "owner" } },
      instanceLabel: "Owner", capabilities: ["thread_detail", "event_subscriptions"] } };
  const lines = Array.from({ length: 20 }, (_, index) => buildMonitorLine({
    usageLineId: `row-${index}`, createdAt: 1_800_000_000_000 + index * 1000,
    scope: "turn", source: "live", turnId: `turn-${index}`,
    uncachedInputTokens: 1000 + index,
  }));
  const view = render(<PricingPanel thread={thread} activeTurnId="turn-19" pricing={{ lines, summaries: [] }} />);
  const before = Array.from(view.container.querySelectorAll("li.pricing-usage-row"));
  expect(before).toHaveLength(20);
  for (let update = 1; update <= 5; update += 1) {
    formatTokens.mockClear();
    const next = wireCopy(lines);
    next[19]!.uncachedInputTokens += update;
    next[19]!.totalCostMicros += update * 1000;
    view.rerender(<PricingPanel thread={{ ...wireCopy(thread), updatedAt: update }} activeTurnId="turn-19" pricing={{ lines: next, summaries: [] }} />);
    // Three token fields in the changed card; none of the 19 historical cards.
    expect(formatTokens).toHaveBeenCalledTimes(3);
    expect(formatTokens).toHaveBeenCalledWith(1019 + update);
    const after = Array.from(view.container.querySelectorAll("li.pricing-usage-row"));
    after.forEach((card, index) => { expect(card).toBe(before[index]); });
  }
});

it("renders owner-prepared pricing with the same visible values and no viewer ledger calculation", () => {
  const pricing = { lines: [buildMonitorLine({ scope: "turn", turnId: "turn-1", source: "live", completedAt: 1_800_000_000_999 })], summaries: [] };
  const display = spend.buildThreadPricingDisplay({ pricing });
  const legacy = render(<PricingPanel pricing={pricing} />);
  const text = legacy.container.textContent;
  legacy.unmount();
  const calculate = vi.spyOn(spend, "buildThreadPricingDisplay");
  const view = render(<PricingPanel display={display} />);
  expect(view.container.textContent).toBe(text);
  expect(calculate).not.toHaveBeenCalled();
});


it("revalidates only expanded Pricing gate resources and preserves unchanged history and folded totals", async () => {
  // Freeze read admission timestamps while the initial React work uses real
  // timers, then exercise the shared store's exact one-second demand budget.
  const now = 1_800_000_100_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const parent = buildMonitorLine({ scope: "turn", source: "live", usageLineId: "parent", turnId: "parent-turn" });
  const gates = Array.from({ length: 23 }, (_, index) => buildMonitorLine({
    usageLineId: `gate-${index}`, sourceItemId: `system:token-miser:${index}`, turnId: `helper-${index}`,
    createdAt: parent.createdAt + index + 1,
  }));
  const subAgents: ThreadSubAgentSummary[] = gates.map((gate, index) => ({
    monitorId: gate.sourceItemId!, parentTurnId: parent.turnId, createdAt: gate.createdAt, updatedAt: gate.createdAt + 500,
    task: "Hidden gate task", status: "success", preferredModel: "gpt-5.6-luna",
    tokenMiserAccounting: {
      currency: "USD", originalModel: "gpt-5.5", gateModel: "gpt-5.6-luna", baselineParentTokens: 1000, baselineParentCostMicros: 201_100,
      gateTotalTokens: 110, gateCostMicros: 1000, revealedParentTokens: 100, revealedParentCostMicros: 100,
      savingsMicros: index < 21 ? 200_000 : 1000,
    },
  }));
  const input = { pricing: { lines: [parent, ...gates], summaries: [] }, subAgents };
  const display = spend.buildThreadPricingDisplay({ ...input, deferGates: true });
  const legacy = render(<PricingPanel {...input} />);
  const visibleText = legacy.container.textContent;
  legacy.unmount();
  const listeners = new Set<(event: AgentEvent) => void>();
  let revision = "r";
  const readThread = vi.fn<NonNullable<DesktopApi["readThread"]>>(async (request) => {
    const offset = Number(request.display?.cursor ?? 0);
    const pricingPage = spend.buildThreadPricingDisplay({ ...input, deferGates: true,
      gateSelection: request.display?.pricingGateGroup, offset, limit: 20 });
    return { backend: "codex", threadId: "thread-1", fetchedAt: 1, replay: { entries: [], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } },
      display: { pricing: pricingPage, pricingPage, revision, nextCursor: offset + 20 < pricingPage.totalRows ? String(offset + 20) : undefined } };
  });
  const desktopApi: DesktopApi = { readThread, onAgentEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
  const thread: NavigationThreadSummary = { source: "codex", id: "thread-1", title: "Fixture", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
    federation: { ref: { backend: "codex", threadId: "thread-1", target: { scope: "remote", instanceId: "owner" } }, instanceLabel: "Owner", capabilities: ["thread_detail", "event_subscriptions"] } };
  const view = render(<PricingPanel display={display} thread={thread} desktopApi={desktopApi} />);
  expect(view.container.textContent).toBe(visibleText);
  expect(readThread).not.toHaveBeenCalled();
  const fold = view.getByRole("button", { name: /Token Miser.*saved/ });
  act(() => fold.click());
  await waitFor(() => expect(view.container.querySelectorAll(".pricing-token-miser li.pricing-usage-row")).toHaveLength(20));
  expect(readThread.mock.calls[0]![0]).toMatchObject({ federationTarget: { scope: "remote", instanceId: "owner" },
    display: { resource: "pricing", deferPricingGates: true, limit: 20, pricingGateGroup: { usageLineId: "parent", filter: "primary" } } });
  act(() => view.getByRole("button", { name: "Show more gates" }).click());
  await waitFor(() => expect(view.container.querySelectorAll(".pricing-token-miser li.pricing-usage-row")).toHaveLength(21));
  expect(fold).toHaveTextContent("$4.21 saved");
  expect(fold).toHaveTextContent("23 gates");
  act(() => view.getByRole("button", { name: /Show 2 smaller gates/ }).click());
  await waitFor(() => expect(view.container.querySelectorAll(".pricing-token-miser li.pricing-usage-row")).toHaveLength(23));
  expect(readThread.mock.calls[2]![0].display?.pricingGateGroup?.filter).toBe("small");
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const invalidate = () => {
    for (const listener of listeners) listener({ backend: "codex", federationTarget: { scope: "remote", instanceId: "owner" },
      notification: { method: "thread/pricing/updated", params: { threadId: "thread-1", displayInvalidated: true, pricing: { lines: [], summaries: [] } } } });
  };
  await act(async () => { invalidate(); invalidate(); await vi.advanceTimersByTimeAsync(250); });
  expect(readThread).toHaveBeenCalledTimes(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(749); });
  expect(readThread).toHaveBeenCalledTimes(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  // Revalidate the primary and smaller-gate resources once each. The matching
  // first-page revision retains the second primary page without downloading it.
  expect(readThread).toHaveBeenCalledTimes(5);
  expect(readThread.mock.calls.slice(3).map(([request]) => ({
    filter: request.display?.pricingGateGroup?.filter, cursor: request.display?.cursor,
  }))).toEqual([{ filter: "primary", cursor: undefined }, { filter: "small", cursor: undefined }]);
  expect(view.container.querySelectorAll(".pricing-token-miser li.pricing-usage-row")).toHaveLength(23);
  expect(fold).toHaveAttribute("aria-expanded", "true");
  expect(fold).toHaveTextContent("$4.21 saved");
  expect(fold).toHaveTextContent("23 gates");

  // A changed collection must still replace all loaded pages consistently.
  revision = "changed";
  await act(async () => { invalidate(); invalidate(); await vi.advanceTimersByTimeAsync(1_000); });
  expect(readThread).toHaveBeenCalledTimes(8);
  expect(readThread.mock.calls.slice(5).filter(([request]) => request.display?.pricingGateGroup?.filter === "primary")
    .map(([request]) => request.display?.cursor)).toEqual([undefined, "20"]);
  expect(view.container.querySelectorAll(".pricing-token-miser li.pricing-usage-row")).toHaveLength(23);
  act(() => { invalidate(); fold.click(); });
  expect(listeners.size).toBe(0);
  await act(async () => { invalidate(); await vi.advanceTimersByTimeAsync(1_000); });
  expect(readThread).toHaveBeenCalledTimes(8);
});

it("reads sub-thread totals from the owner in local, mounted, and remote viewer threads", async () => {
  const family = {
    readAt: 1,
    members: [
      { backend: "codex" as const, threadId: "parent", title: "Parent", self: true, active: false, totalCostMicros: 1_000_000, usageLineCount: 1, unpricedUsageLineCount: 0 },
      { backend: "codex" as const, threadId: "child", title: "Child", self: false, active: false, totalCostMicros: 500_000, usageLineCount: 1, unpricedUsageLineCount: 0 },
    ],
  };
  const readThreadFamilyPricing = vi.fn(async () => family);
  const desktopApi = { readThreadFamilyPricing } as unknown as DesktopApi;
  const local = render(<PricingPanel desktopApi={desktopApi} thread={{ id: "parent", source: "codex" }} subThreadCount={1} />);
  await waitFor(() => expect(local.container.querySelector(".thread-family-pricing")).toHaveTextContent("$1.50"));
  expect(readThreadFamilyPricing).toHaveBeenCalledWith({ backend: "codex", threadId: "parent", includeLineage: true });
  local.unmount();

  readThreadFamilyPricing.mockClear();
  const peerThread = { id: "parent", source: "codex" as const, federation: {
    ref: { backend: "codex" as const, threadId: "parent", target: { scope: "remote" as const, instanceId: "peer" } },
  } } as unknown as ComponentProps<typeof PricingPanel>["thread"];
  const peer = render(<PricingPanel desktopApi={desktopApi} thread={peerThread} subThreadCount={1} />);
  await waitFor(() => expect(peer.container.querySelector(".thread-family-pricing")).toHaveTextContent("$1.50"));
  expect(readThreadFamilyPricing).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "parent",
    federationTarget: { scope: "remote", instanceId: "peer" } });
  peer.unmount();
  readThreadFamilyPricing.mockClear();

  // A window that fronts a peer carries the target on the window, not the thread.
  (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = { scope: "remote", instanceId: "peer" };
  try {
    const peerWindow = render(<PricingPanel desktopApi={desktopApi} thread={{ id: "parent", source: "codex" }} subThreadCount={1} />);
    await waitFor(() => expect(peerWindow.container.querySelector(".thread-family-pricing")).toHaveTextContent("$1.50"));
    expect(readThreadFamilyPricing).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "parent",
      federationTarget: { scope: "remote", instanceId: "peer" } });
  } finally {
    delete (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget;
  }
});


it("clears family totals when a colliding thread ID changes owner", async () => {
  const family = (totalCostMicros: number) => ({ readAt: 42, members: [
    { backend: "codex" as const, threadId: "parent", title: "Parent", self: true, active: false,
      totalCostMicros, usageLineCount: 1, unpricedUsageLineCount: 0 },
    { backend: "codex" as const, threadId: "child", title: "Child", self: false, active: false,
      totalCostMicros: 1_000_000, usageLineCount: 1, unpricedUsageLineCount: 0 },
  ] });
  let resolveNext!: (value: ReturnType<typeof family>) => void;
  const next = new Promise<ReturnType<typeof family>>((resolve) => { resolveNext = resolve; });
  const readThreadFamilyPricing = vi.fn().mockResolvedValueOnce(family(2_000_000)).mockReturnValueOnce(next);
  const desktopApi = { readThreadFamilyPricing } as unknown as DesktopApi;
  const thread = (instanceId: string) => ({ id: "parent", source: "codex" as const, federation: {
    ref: { backend: "codex" as const, threadId: "parent", target: { scope: "remote" as const, instanceId } },
  } }) as NonNullable<ComponentProps<typeof PricingPanel>["thread"]>;
  const view = render(<PricingPanel desktopApi={desktopApi} thread={thread("owner-one")} subThreadCount={1} />);
  await waitFor(() => expect(view.container.querySelector(".thread-family-pricing")).toHaveTextContent("$3.00"));
  view.rerender(<PricingPanel desktopApi={desktopApi} thread={thread("owner-two")} subThreadCount={1} />);
  expect(view.container.querySelector(".thread-family-pricing")).toHaveAttribute("aria-busy", "true");
  expect(view.container.querySelector(".thread-family-pricing")).not.toHaveTextContent("$3.00");
  await act(async () => { resolveNext(family(8_000_000)); });
  expect(view.container.querySelector(".thread-family-pricing")).toHaveTextContent("$9.00");
  expect(readThreadFamilyPricing).toHaveBeenLastCalledWith({ backend: "codex", threadId: "parent",
    federationTarget: { scope: "remote", instanceId: "owner-two" } });
});

it("shows Claude limits without requesting or displaying the Codex account pace", () => {
  const readUsageActivity = vi.fn();
  const { pricing } = buildTokenMiserPricingFixture();
  const thread = { id: "claude-thread", source: "claude" as const, updatedAt: 1 };
  const view = render(<PricingPanel pricing={pricing} thread={thread}
    desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }}
    backends={[{ kind: "claude", label: "Claude", rateLimits: [{ name: "Weekly limit", usedPercent: 35 }] } as import("@pwragent/shared/contracts/backend").BackendSummary]} />);
  expect(view.getByLabelText("Claude plan limits")).toHaveTextContent("35% used");
  expect(view.container.querySelector(".usage-pace-card")).toBeNull();
  expect(readUsageActivity).not.toHaveBeenCalled();
});

it("shows Grok's own limit, not the Codex account's pace", () => {
  const readUsageActivity = vi.fn();
  const { pricing } = buildTokenMiserPricingFixture();
  const thread = { id: "grok-thread", source: "acp:grok" as const, updatedAt: 1 };
  const backends = [
    { kind: "codex", label: "OpenAI", rateLimits: [{ name: "Weekly limit", usedPercent: 68 }] },
    { kind: "acp:grok", label: "Grok", rateLimits: [{ name: "Weekly limit", usedPercent: 12 }] },
  ] as import("@pwragent/shared/contracts/backend").BackendSummary[];
  const view = render(<PricingPanel pricing={pricing} thread={thread} backends={backends}
    desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
  expect(view.getByLabelText("Grok plan limits")).toHaveTextContent("12% used");
  expect(view.getByLabelText("Grok plan limits")).not.toHaveTextContent("68%");
  expect(view.container.querySelector(".usage-pace-card")).toBeNull();
  expect(readUsageActivity).not.toHaveBeenCalled();
});

it("shows a peer-owned Grok thread's limit from its owner's account", () => {
  const { pricing } = buildTokenMiserPricingFixture();
  const thread = { id: "grok-thread", source: "acp:grok" as const, updatedAt: 1 };
  const grok = (usedPercent: number) => ({ kind: "acp:grok", label: "Grok", available: true,
    rateLimits: [{ name: "Weekly limit", usedPercent }] }) as unknown as import("@pwragent/shared/contracts/backend").BackendSummary;
  const view = render(<PricingPanel pricing={pricing} thread={thread} backends={[grok(80)]} ownerBackends={[grok(10)]}
    desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity: vi.fn() }} />);
  expect(view.getByLabelText("Grok plan limits")).toHaveTextContent("10% used");
  expect(view.getByLabelText("Grok plan limits")).not.toHaveTextContent("80%");
});

it("keeps the Grok card while Grok has not reported a limit yet", () => {
  const { pricing } = buildTokenMiserPricingFixture();
  const thread = { id: "grok-thread", source: "acp:grok" as const, updatedAt: 1 };
  const view = render(<PricingPanel pricing={pricing} thread={thread}
    backends={[{ kind: "acp:grok", label: "Grok", available: true } as unknown as import("@pwragent/shared/contracts/backend").BackendSummary]}
    desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity: vi.fn() }} />);
  expect(view.getByLabelText("Grok plan limits")).toHaveTextContent("Grok has not reported plan limits.");
  expect(view.container.querySelector(".usage-pace-card")).toBeNull();
});

it("names a remote thread's owner on the Usage Activity card's spend", async () => {
  const now = new Date(2026, 9, 25, 15, 8).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async () => ({ rows: [], readAt: now, rateLimits: [], truncated: false,
    limitObservation: { observedAt: now, accountKey: "acct", planType: "pro", limits: [{ name: "Weekly limit",
      windowKey: "secondary" as const, windowMinutes: 10_080, resetAt: now + 6 * 24 * 3_600_000, usedPercent: 22 }] } }));
  const thread = { id: "thread-1", source: "codex" as const, federation: {
    ref: { backend: "codex" as const, threadId: "thread-1", target: { scope: "remote" as const, instanceId: "owner" } },
    instanceLabel: "Studio / default",
  } } as NonNullable<ComponentProps<typeof PricingPanel>["thread"]>;
  const view = render(<PricingPanel thread={thread} desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
  await waitFor(() => expect(view.container.querySelector(".usage-pace-card__foot"))
    .toHaveTextContent("Studio / default $0.00 API-eq."));
});

it("keeps the Usage Activity card on ACP threads without the Codex account's limit", () => {
  const readUsageActivity = vi.fn();
  const { pricing } = buildTokenMiserPricingFixture();
  const thread = { id: "acp-thread", source: "acp:kimi" as const, updatedAt: 1 };
  const backends = [
    { kind: "codex", label: "OpenAI", rateLimits: [{ name: "Weekly limit", usedPercent: 68 }] },
    { kind: "acp:kimi", label: "Kimi", available: true },
  ] as unknown as import("@pwragent/shared/contracts/backend").BackendSummary[];
  const view = render(<PricingPanel pricing={pricing} thread={thread} backends={backends}
    desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
  const card = view.container.querySelector(".usage-pace-card");
  expect(card).toHaveTextContent("Usage Activity");
  expect(card).not.toHaveTextContent(/Weekly limit|OpenAI|68/);
  expect(readUsageActivity).not.toHaveBeenCalled();
});

it("marks Antigravity totals as partial when native sub-agents are omitted upstream", () => {
  const pricing = {
    lines: [{
      backend: "acp:antigravity",
      cachedInputCostMicros: 100_000,
      cachedInputTokens: 600_000,
      createdAt: 1_000,
      currency: "USD",
      inputTokens: 900_000,
      model: "gemini-4-neon",
      outputCostMicros: 367_000,
      outputTokens: 24_000,
      priceStatus: "priced" as const,
      provider: "google",
      reasoningOutputTokens: 10_000,
      scope: "turn" as const,
      source: "live" as const,
      status: "finalized" as const,
      threadId: "ag-thread",
      totalCostMicros: 1_367_000,
      totalTokens: 924_000,
      uncachedInputCostMicros: 900_000,
      uncachedInputTokens: 300_000,
      usageLineId: "ag-turn-1",
    }],
    summaries: [{
      backend: "acp:antigravity",
      cachedInputTokens: 600_000,
      currency: "USD",
      inputTokens: 900_000,
      omittedSubAgentCount: 2,
      outputTokens: 24_000,
      pricedUsageLineCount: 1,
      provider: "google",
      reasoningOutputTokens: 10_000,
      threadId: "ag-thread",
      totalCostMicros: 1_367_000,
      totalTokens: 924_000,
      uncachedInputTokens: 300_000,
      unpricedUsageLineCount: 0,
      updatedAt: 1_000,
      usageLineCount: 1,
    }],
  };
  const view = render(<PricingPanel pricing={pricing} thread={{ id: "ag-thread", source: "acp:antigravity", updatedAt: 1 }} />);
  const card = view.container.querySelector(".pricing-summary-card")!;
  expect(card.querySelector(".rail-summary-card__primary")).toHaveTextContent("$1.37+");
  expect(card.querySelector(".rail-chip")).toHaveTextContent("Partial");
  expect(card).toHaveTextContent("Parent thread only — excludes 2 Antigravity sub-agents. Antigravity ACP does not report sub-agent token usage.");
});

it("shows the Antigravity partial exclusion note before any parent usage line commits", () => {
  const view = render(
    <PricingPanel
      pricing={{ lines: [], summaries: [], omittedSubAgentCount: 1 }}
      thread={{ id: "ag-turn-1", source: "acp:antigravity", updatedAt: 1 }}
    />,
  );
  expect(view.container).toHaveTextContent("No usage pricing recorded yet.");
  expect(view.container).toHaveTextContent("Parent thread only — excludes 1 Antigravity sub-agent. Antigravity ACP does not report sub-agent token usage.");
});

it("labels TypeSafe Jev and OpenAI Decisions monitor rows and shows sub-millicent costs without rounding to zero", () => {
  const jevLine = buildMonitorLine({
    usageLineId: "jev-line-1",
    provider: "typesafe_jev",
    model: "jev-1.16.0",
    source: "openai_decisions",
    sourceItemId: "decisions:typesafe_jev:batch:0",
    inputTokens: 120,
    uncachedInputTokens: 120,
    outputTokens: 12,
    totalTokens: 132,
    uncachedInputCostMicros: 3,
    outputCostMicros: 0,
    totalCostMicros: 3,
  });
  const openaiLine = buildMonitorLine({
    usageLineId: "openai-dec-line-1",
    provider: "openai_decisions",
    model: "gpt-6-luna",
    source: "openai_decisions",
    sourceItemId: "decisions:openai_decisions:batch:0",
    inputTokens: 10,
    cachedInputTokens: 10,
    uncachedInputTokens: 0,
    outputTokens: 2,
    totalTokens: 12,
    cachedInputCostMicros: 1,
    outputCostMicros: 0,
    totalCostMicros: 1,
  });
  const view = render(<PricingPanel pricing={{ lines: [jevLine, openaiLine], summaries: [] }} />);
  expect(view.container).toHaveTextContent("TypeSafe Jev");
  expect(view.container).toHaveTextContent("OpenAI Decisions");
  expect(view.container).toHaveTextContent("<$0.001");
  expect(view.container).not.toHaveTextContent("$0.000");
});
