import type { ThreadPricingSnapshot, ThreadPricingSummary, ThreadUsageLineRecord } from "./token-usage-pricing";
import type { ThreadSubAgentSummary, ThreadTurnFailure } from "./contracts/navigation";
import type { ThreadCompactionRecord, ThreadTokenMiserAccounting, ThreadTokenMiserInterceptionAccounting } from "./contracts/normalized-app-server";
import { estimateOpenAiCodexCreditUsage, estimateTokenUsageCost } from "./token-usage-pricing";
import { estimateHistoricalThreadUsageGapLines } from "./thread-pricing-projection";
import { addUsageLineToSummary, buildPricingSpendByModel, emptyPricingSummary } from "./pricing-spend-by-model";
import { buildTokenMiserSavingsSummary, type TokenMiserGateAccountingTotals, type TokenMiserSavingsSummary } from "./token-miser-savings-summary";
import { OPENROUTER_ASSUMED_PRICING_CATALOG_ID } from "./openrouter-assumed-pricing";
import { isAcpNativeSubAgent } from "./subagent-kind";

function isTerminalSubAgent(subAgent: ThreadSubAgentSummary): boolean {
  return ["success", "failure", "cancelled"].includes(subAgent.status) || subAgent.completedAt !== undefined || subAgent.outcome !== undefined || subAgent.completionSource !== undefined;
}

function countFallbackOmittedAntigravitySubAgents(
  subAgents: readonly ThreadSubAgentSummary[] | undefined,
  lines: readonly PricingUsageLine[],
): number {
  if (!subAgents?.length) {
    return 0;
  }
  const reportedIds = new Set<string>();
  for (const line of lines) {
    if (line.status !== "superseded" && line.sourceItemId) {
      reportedIds.add(line.sourceItemId);
    }
  }
  let omitted = 0;
  for (const agent of subAgents) {
    if (
      isAcpNativeSubAgent(agent)
      && (!agent.backend || agent.backend === "acp:antigravity")
      && !reportedIds.has(agent.monitorId)
    ) {
      omitted += 1;
    }
  }
  return omitted;
}

function withOmittedAntigravitySubAgentCount(
  summary: ThreadPricingSummary | undefined,
  omittedSubAgentCount: number,
  subAgents: readonly ThreadSubAgentSummary[] | undefined,
  lines: readonly PricingUsageLine[],
): { summary: ThreadPricingSummary | undefined; omittedSubAgentCount: number } {
  const fromSummary = summary?.omittedSubAgentCount ?? 0;
  const known = Math.max(fromSummary, omittedSubAgentCount);
  if (known > 0) {
    return {
      summary: summary ? { ...summary, omittedSubAgentCount: known } : undefined,
      omittedSubAgentCount: known,
    };
  }
  if (summary && summary.backend !== "acp:antigravity") {
    return { summary, omittedSubAgentCount: 0 };
  }
  if (!summary && !subAgents?.some((agent) => isAcpNativeSubAgent(agent) && agent.backend === "acp:antigravity")) {
    return { summary, omittedSubAgentCount: 0 };
  }
  const fallback = countFallbackOmittedAntigravitySubAgents(subAgents, lines);
  return {
    summary: summary && fallback > 0 ? { ...summary, omittedSubAgentCount: fallback } : summary,
    omittedSubAgentCount: fallback,
  };
}

export type PricingUsageLine = ThreadUsageLineRecord & {
  estimatedUsageGap?: true;
};

/** Pricing never needs a helper's task, output, runtime ownership, or usage ledger. */
export type PricingSubAgent = Pick<ThreadSubAgentSummary,
  "monitorId" | "backend" | "agentName" | "preferredModel" | "preferredReasoningEffort"
  | "createdAt" | "updatedAt" | "status" | "completedAt" | "monitorTurnId" | "tokenMiserAccounting"
>;

export type PricingDecision = Pick<ThreadTokenMiserInterceptionAccounting, "decisionSource" | "disposition">;
export type PricingGateSelection = { usageLineId: string; filter: "primary" | "small" };
/**
 * A gate below this saved (or cost) too little to earn its own card. Its
 * dollars still count in the turn's summary line; only the card is withheld.
 * Ten cents is where a card stops being noise: below it the equation reads as
 * rounding, above it the reader can see which term moved.
 */
export const TOKEN_MISER_CARD_MIN_MICROS = 100_000;

function pricingSubAgent(agent: ThreadSubAgentSummary | undefined): PricingSubAgent | undefined {
  if (!agent) return undefined;
  return {
    monitorId: agent.monitorId, backend: agent.backend, agentName: agent.agentName,
    preferredModel: agent.preferredModel ?? agent.monitorUsage?.model ?? agent.monitorUsage?.cost?.model,
    preferredReasoningEffort: agent.preferredReasoningEffort,
    createdAt: agent.createdAt, updatedAt: agent.updatedAt, status: agent.status,
    completedAt: agent.completedAt ?? (isTerminalSubAgent(agent) && agent.updatedAt >= agent.createdAt ? agent.updatedAt : undefined),
    monitorTurnId: agent.monitorTurnId, tokenMiserAccounting: agent.tokenMiserAccounting,
  };
}

export function partitionPricingGateCards(
  gates: readonly PricingUsageLine[],
  subAgentsById: ReadonlyMap<string, Pick<ThreadSubAgentSummary, "tokenMiserAccounting">>,
) {
  const accounting = (line: PricingUsageLine) => line.sourceItemId ? subAgentsById.get(line.sourceItemId)?.tokenMiserAccounting : undefined;
  const priced = gates.filter((line) => accounting(line) !== undefined);
  const significant = priced.filter((line) => Math.abs(accounting(line)!.savingsMicros) >= TOKEN_MISER_CARD_MIN_MICROS);
  const primary = significant.length ? significant : priced;
  const primaryIds = new Set(primary.map((line) => line.usageLineId));
  return { primary, small: priced.filter((line) => !primaryIds.has(line.usageLineId)), unpricedCount: gates.length - priced.length };
}

function decisionCounts(rows: readonly (PricingDecision | undefined)[]) {
  let helperDecisionCount = 0;
  let policyDecisionCount = 0;
  let helperPassThroughCount = 0;
  let policyPassThroughCount = 0;
  for (const row of rows) {
    if (row?.decisionSource === "policy") {
      policyDecisionCount++;
      if (row.disposition === "passed_through") policyPassThroughCount++;
    } else {
      helperDecisionCount++;
      if (row?.disposition === "passed_through") helperPassThroughCount++;
    }
  }
  return { helperDecisionCount, policyDecisionCount, helperPassThroughCount, policyPassThroughCount };
}

/** All folded-group figures are computed on the owner, independent of loaded gate pages. */
export function buildPricingGateGroupDisplay(params: {
  gates: readonly PricingUsageLine[];
  subAgentsById: ReadonlyMap<string, Pick<ThreadSubAgentSummary, "tokenMiserAccounting">>;
  decisions?: readonly PricingDecision[];
}) {
  const { gates, subAgentsById, decisions } = params;
  const { primary, small, unpricedCount } = partitionPricingGateCards(gates, subAgentsById);
  const accountings = gates.map((line) => line.sourceItemId ? subAgentsById.get(line.sourceItemId)?.tokenMiserAccounting : undefined);
  const decisionRows = decisions ?? accountings;
  return {
    gateCount: gates.length, primaryCount: primary.length, smallCount: small.length, unpricedCount,
    smallMicros: small.reduce((sum, line) => sum + subAgentsById.get(line.sourceItemId!)!.tokenMiserAccounting!.savingsMicros, 0),
    savingsMicros: accountings.reduce((sum, accounting) => sum + (accounting?.savingsMicros ?? 0), 0),
    gateCostMicros: gates.reduce((sum, line) => sum + line.totalCostMicros, 0),
    hasDecisions: decisions !== undefined,
    count: decisions?.length ?? gates.length,
    ...decisionCounts(decisionRows),
  };
}

export type PricingGateGroupDisplay = ReturnType<typeof buildPricingGateGroupDisplay>;

export type PricingUsageRowData = {
  line: PricingUsageLine;
  nested: boolean;
  orphan: boolean;
  isActive: boolean;
  lineTotals: PricingRunningLineTotals | undefined;
  rowCompactions: ThreadCompactionRecord[];
  subAgent: PricingSubAgent | undefined;
  turnFailure: ThreadTurnFailure | undefined;
  threadReasoningEffort: string | undefined;
  decisions: PricingDecision[] | undefined;
  gateSummary?: PricingGateGroupDisplay;
  gatesDeferred?: true;
  gates: PricingUsageRowData[];
};

export function resolveUsageLineModel(
  line: ThreadUsageLineRecord,
  subAgent?: Pick<ThreadSubAgentSummary, "preferredModel" | "monitorUsage">,
): string | undefined {
  return (
    line.model
    ?? subAgent?.preferredModel
    ?? subAgent?.monitorUsage?.model
    ?? subAgent?.monitorUsage?.cost?.model
  );
}

export const TOKEN_MISER_SOURCE_PREFIX = "system:token-miser:";

export function isTokenMiserGateLine(line: PricingUsageLine): boolean {
  return line.scope === "monitor"
    && Boolean(line.sourceItemId?.startsWith(TOKEN_MISER_SOURCE_PREFIX));
}

export function partitionTokenMiserGateLines(
  lines: readonly PricingUsageLine[],
  subAgentsById: Map<string, ThreadSubAgentSummary>,
): {
  displayLines: PricingUsageLine[];
  gateLinesByTurn: Map<string, PricingUsageLine[]>;
  /**
   * Gates with no turn row to nest under — a native review's inner turn, or a
   * turn whose usage has not landed yet — grouped by parent turn and keyed by
   * the usage line they should render in place of, so the group keeps the
   * position of its newest gate rather than surfacing as N loose cards.
   */
  orphanGroupsByAnchor: Map<string, PricingUsageLine[]>;
} {
  const turnRowIds = new Set<string>();
  for (const line of lines) {
    if (!isTokenMiserGateLine(line) && line.scope !== "monitor" && line.turnId) {
      turnRowIds.add(line.turnId);
    }
  }
  const gateLinesByTurn = new Map<string, PricingUsageLine[]>();
  const orphansByTurn = new Map<string, PricingUsageLine[]>();
  const displayLines: PricingUsageLine[] = [];
  const push = (map: Map<string, PricingUsageLine[]>, key: string, line: PricingUsageLine) => {
    const bucket = map.get(key);
    if (bucket) {
      bucket.push(line);
    } else {
      map.set(key, [line]);
    }
  };
  for (const line of lines) {
    if (!isTokenMiserGateLine(line)) {
      displayLines.push(line);
      continue;
    }
    const parentTurnId = line.sourceItemId
      ? subAgentsById.get(line.sourceItemId)?.parentTurnId
      : undefined;
    if (parentTurnId && turnRowIds.has(parentTurnId)) {
      push(gateLinesByTurn, parentTurnId, line);
      continue;
    }
    // No parent turn known at all (a gate persisted before parentTurnId
    // existed) groups under its own id, so it still gets the compact form.
    push(orphansByTurn, parentTurnId ?? `gate:${line.usageLineId}`, line);
  }
  // Lines are newest-first; the first gate seen in each orphan group is its
  // anchor. It stays in the flat list as a placeholder the renderer swaps for
  // the group.
  const orphanGroupsByAnchor = new Map<string, PricingUsageLine[]>();
  for (const gates of orphansByTurn.values()) {
    const anchor = gates[0]!;
    orphanGroupsByAnchor.set(anchor.usageLineId, gates);
    displayLines.push(anchor);
  }
  displayLines.sort(compareUsageLinesDescending);
  return { displayLines, gateLinesByTurn, orphanGroupsByAnchor };
}

function indexTokenMiserGateDecisions(accounting: ThreadTokenMiserAccounting | undefined) {
  const byTurn = new Map<string, ThreadTokenMiserInterceptionAccounting[]>();
  for (const decision of accounting?.interceptions ?? []) {
    if (decision.boundedCapture) continue;
    const { turnId } = decision;
    const decisions = byTurn.get(turnId);
    if (decisions) decisions.push(decision);
    else byTurn.set(turnId, [decision]);
  }
  return byTurn;
}

export const COMPACTION_TURN_KEY_PREFIX = "turn:";

export function groupCompactionsByRow(
  compactions: readonly ThreadCompactionRecord[],
): Map<string, ThreadCompactionRecord[]> {
  const grouped = new Map<string, ThreadCompactionRecord[]>();
  for (const compaction of compactions) {
    const key = compaction.coldUsageLineId
      ?? (compaction.turnId
        ? `${COMPACTION_TURN_KEY_PREFIX}${compaction.turnId}`
        : undefined);
    if (!key) {
      continue;
    }
    const bucket = grouped.get(key);
    if (bucket) {
      bucket.push(compaction);
    } else {
      grouped.set(key, [compaction]);
    }
  }
  return grouped;
}

export function selectRowCompactions(
  grouped: Map<string, ThreadCompactionRecord[]>,
  line: PricingUsageLine,
  claimedTurnKeys: Set<string>,
): ThreadCompactionRecord[] {
  if (grouped.size === 0 || line.scope === "monitor") {
    return [];
  }
  const attributed = grouped.get(line.usageLineId) ?? [];
  // Unattributed markers are claimed by one row per turn, not every row in it.
  // A turn routinely has several usage lines, and showing the pending marker on
  // each of them read as several compactions rather than one.
  const turnKey = line.turnId
    ? `${COMPACTION_TURN_KEY_PREFIX}${line.turnId}`
    : undefined;
  const pending = turnKey && !claimedTurnKeys.has(turnKey)
    ? (grouped.get(turnKey) ?? [])
    : [];
  if (turnKey && pending.length > 0) {
    claimedTurnKeys.add(turnKey);
  }
  return [...attributed, ...pending];
}

export function buildPricingDisplayLines(lines: ThreadUsageLineRecord[]): PricingUsageLine[] {
  return [
    ...lines,
    ...estimateHistoricalThreadUsageGapLines(lines),
  ].sort(compareUsageLinesDescending);
}

/** The displayed thread estimate, including projected gaps and a line-only fallback. */
export function buildPricingDisplaySummary(
  summaries: ThreadPricingSummary[],
  displayLines: PricingUsageLine[],
): ThreadPricingSummary | undefined {
  return aggregateSummaries(addEstimatedLinesToSummaries(summaries, displayLines.filter(isEstimatedUsageGap)))
    ?? aggregateUsageLines(displayLines);
}

export function addEstimatedLinesToSummaries(
  summaries: ThreadPricingSummary[],
  estimatedLines: PricingUsageLine[],
): ThreadPricingSummary[] {
  if (summaries.length === 0 || estimatedLines.length === 0) {
    return summaries;
  }

  const byKey = new Map<string, ThreadPricingSummary>();
  for (const summary of summaries) {
    byKey.set(summaryKey(summary), { ...summary });
  }
  for (const line of estimatedLines) {
    const key = usageLineSummaryKey(line);
    const existing = byKey.get(key) ?? emptyPricingSummary(line);
    byKey.set(key, addUsageLineToSummary(existing, line));
  }
  return [...byKey.values()].sort((left, right) => {
    const providerCompare = left.provider.localeCompare(right.provider);
    return providerCompare !== 0
      ? providerCompare
      : left.currency.localeCompare(right.currency);
  });
}

export function aggregateUsageLines(lines: PricingUsageLine[]): ThreadPricingSummary | undefined {
  if (lines.length === 0) {
    return undefined;
  }
  return lines.reduce<ThreadPricingSummary>(
    (summary, line) => addUsageLineToSummary(summary, line),
    emptyPricingSummary(lines[0]),
  );
}

export function summaryKey(summary: ThreadPricingSummary): string {
  return [
    summary.backend,
    summary.threadId,
    summary.provider,
    summary.currency,
  ].join(":");
}

export function usageLineSummaryKey(line: PricingUsageLine): string {
  return [
    line.backend,
    line.parentThreadId ?? line.threadId,
    line.provider,
    line.currency,
  ].join(":");
}

export function compareUsageLinesAscending(
  left: ThreadUsageLineRecord,
  right: ThreadUsageLineRecord,
): number {
  const leftTimestamp = lineSortTimestamp(left);
  const rightTimestamp = lineSortTimestamp(right);
  if (leftTimestamp !== rightTimestamp) {
    return leftTimestamp - rightTimestamp;
  }
  return left.usageLineId.localeCompare(right.usageLineId);
}

export function compareUsageLinesDescending(
  left: ThreadUsageLineRecord,
  right: ThreadUsageLineRecord,
): number {
  const leftTimestamp = lineSortTimestamp(left);
  const rightTimestamp = lineSortTimestamp(right);
  if (leftTimestamp !== rightTimestamp) {
    return rightTimestamp - leftTimestamp;
  }
  return right.usageLineId.localeCompare(left.usageLineId);
}

export function lineSortTimestamp(line: ThreadUsageLineRecord): number {
  return line.startedAt ?? line.createdAt;
}

export function isEstimatedUsageGap(line: ThreadUsageLineRecord): boolean {
  return "estimatedUsageGap" in line && line.estimatedUsageGap === true;
}

export function isForkBaselineLine(line: ThreadUsageLineRecord): boolean {
  return line.scope === "fork-baseline";
}

export function isActiveLiveTurnUsageLine(params: {
  activeTurnId?: string;
  line: PricingUsageLine;
}): boolean {
  return (
    params.line.scope === "turn" &&
    params.line.source === "live" &&
    Boolean(params.activeTurnId) &&
    params.line.turnId === params.activeTurnId
  );
}

export function isActiveUsageLine(params: {
  activeTurnId?: string;
  line: PricingUsageLine;
  subAgentsById: Map<string, ThreadSubAgentSummary>;
}): boolean {
  if (
    isActiveLiveTurnUsageLine({
      activeTurnId: params.activeTurnId,
      line: params.line,
    })
  ) {
    return true;
  }
  if (params.line.scope !== "monitor" || !params.line.sourceItemId) {
    return false;
  }
  const subAgent = params.subAgentsById.get(params.line.sourceItemId);
  return Boolean(subAgent && !isTerminalSubAgent(subAgent));
}

export function aggregateSummaries(
  summaries: ThreadPricingSummary[],
): ThreadPricingSummary | undefined {
  if (summaries.length === 0) {
    return undefined;
  }
  const [first, ...rest] = summaries;
  if (!first) {
    return undefined;
  }
  if (rest.some((summary) => summary.currency !== first.currency)) {
    const omittedSubAgentCount = summaries.reduce(
      (max, summary) => Math.max(max, summary.omittedSubAgentCount ?? 0),
      0,
    );
    return omittedSubAgentCount > (first.omittedSubAgentCount ?? 0)
      ? { ...first, omittedSubAgentCount }
      : first;
  }
  return rest.reduce<ThreadPricingSummary>(
    (acc, summary) => {
      const omittedSubAgentCount = Math.max(
        acc.omittedSubAgentCount ?? 0,
        summary.omittedSubAgentCount ?? 0,
      );
      return {
        ...acc,
        ...(acc.hasAssumedPricing || summary.hasAssumedPricing
          ? { hasAssumedPricing: true as const }
          : {}),
        ...(omittedSubAgentCount > 0 ? { omittedSubAgentCount } : {}),
        cachedInputTokens: acc.cachedInputTokens + summary.cachedInputTokens,
        inputTokens: acc.inputTokens + summary.inputTokens,
        outputTokens: acc.outputTokens + summary.outputTokens,
        pricedUsageLineCount:
          acc.pricedUsageLineCount + summary.pricedUsageLineCount,
        provider: summaries.length === 1 ? acc.provider : "multiple",
        reasoningOutputTokens:
          acc.reasoningOutputTokens + summary.reasoningOutputTokens,
        totalCostMicros: acc.totalCostMicros + summary.totalCostMicros,
        totalTokens: acc.totalTokens + summary.totalTokens,
        uncachedInputTokens:
          acc.uncachedInputTokens + summary.uncachedInputTokens,
        unpricedUsageLineCount:
          acc.unpricedUsageLineCount + summary.unpricedUsageLineCount,
        updatedAt: Math.max(acc.updatedAt, summary.updatedAt),
        usageLineCount: acc.usageLineCount + summary.usageLineCount,
      };
    },
    { ...first },
  );
}

export type PricingRunningLineTotals = {
  creditMicros?: number;
  runningHasEstimate?: boolean;
  runningCostMicros: number;
  runningCreditMicros?: number;
};

export function buildPricingRunningTotals(lines: PricingUsageLine[]): {
  byLineId: Map<string, PricingRunningLineTotals>;
  hasEstimatedRows: boolean;
  hasAssumedPricing?: true;
  totalCreditMicros: number;
} {
  const sortedLines = [...lines].sort(compareUsageLinesAscending);
  const byLineId = new Map<string, PricingRunningLineTotals>();
  const totals = new PricingRunningTotals();
  for (const line of sortedLines) byLineId.set(line.usageLineId, totals.add(line));
  return { byLineId, ...totals.summary() };
}

export class PricingRunningTotals {
  private hasEstimatedRows = false;
  private hasAssumedPricing = false;
  private cost = 0;
  private credits = 0;

  copy(): PricingRunningTotals {
    return Object.assign(new PricingRunningTotals(), this);
  }

  add(line: PricingUsageLine): PricingRunningLineTotals {
    const estimate = estimateCodexCreditsForLine(line);
    this.hasAssumedPricing ||= line.pricingCatalogId === OPENROUTER_ASSUMED_PRICING_CATALOG_ID;
    this.hasEstimatedRows ||= this.hasAssumedPricing || isEstimatedUsageGap(line);
    if (line.priceStatus === "priced") this.cost += Math.max(0, line.totalCostMicros);
    this.credits += estimate?.totalCreditMicros ?? 0;
    return {
      ...(estimate ? { creditMicros: estimate.totalCreditMicros } : {}),
      ...(this.hasEstimatedRows ? { runningHasEstimate: true } : {}),
      runningCostMicros: this.cost,
      ...(this.credits > 0 ? { runningCreditMicros: this.credits } : {}),
    };
  }

  summary() {
    return { hasEstimatedRows: this.hasEstimatedRows, totalCreditMicros: this.credits,
      ...(this.hasAssumedPricing ? { hasAssumedPricing: true as const } : {}) };
  }
}

export function estimateCodexCreditsForLine(line: PricingUsageLine):
  | {
      totalCreditMicros: number;
    }
  | undefined {
  if (line.provider !== "openai") {
    return undefined;
  }
  // Inherited fork context was billed on the parent thread; never estimate
  // (and never accumulate) credits for it on the fork.
  if (isForkBaselineLine(line)) {
    return undefined;
  }
  if (line.requestPricing) {
    return line.requestPricing.codexCredits;
  }
  const estimate = estimateOpenAiCodexCreditUsage({
    at: line.createdAt,
    cachedInputTokens: line.cachedInputTokens,
    fastMode: line.fastMode,
    model: line.model,
    outputTokens: line.outputTokens,
    reasoningOutputTokens: line.reasoningOutputTokens,
    serviceTier: line.serviceTier,
    uncachedInputTokens: line.uncachedInputTokens,
  });
  return estimate ? { totalCreditMicros: estimate.totalCreditMicros } : undefined;
}

export type PricingHistoryPage = {
  nativeUsageUsdMicros?: number;
  revision: string;
  savings?: { summary?: TokenMiserSavingsSummary };
  cards?: ThreadSubAgentSummary[];
  groups?: Map<string, { decisions?: PricingDecision[]; orphan: boolean; parentTurnId?: string; summary: PricingGateGroupDisplay; gates: PricingUsageLine[] }>;
  lines: PricingUsageLine[];
  compactions: ThreadCompactionRecord[];
  lineTotals: Map<string, PricingRunningLineTotals>;
  totals: ReturnType<PricingRunningTotals["summary"]>;
  spendByModel: ReturnType<typeof buildPricingSpendByModel>;
  summary?: ThreadPricingSummary;
  omittedSubAgentCount?: number;
  totalRows: number;
};

/**
 * Owner-prepared rail data. Totals include history outside this page.
 *
 * `subAgents` is read only by the `sourceItemId` of a line in `pricing`, so an
 * owner may pass just the cards those lines name. The savings fallback is the
 * exception: it sums every gate card, so an owner passing fewer cards passes
 * `tokenMiserGateTotals` for the whole thread with them.
 */
export function buildThreadPricingDisplay(params: {
  historyPage?: PricingHistoryPage;
  pricing?: { compactions?: ThreadCompactionRecord[]; lines: ThreadUsageLineRecord[]; omittedSubAgentCount?: number; summaries: ThreadPricingSummary[]; snapshot?: ThreadPricingSnapshot };
  subAgents?: ThreadSubAgentSummary[];
  tokenMiserGateTotals?: TokenMiserGateAccountingTotals;
  tokenMiserAccounting?: ThreadTokenMiserAccounting;
  activeTurnId?: string;
  threadReasoningEffort?: string;
  turnFailures?: readonly ThreadTurnFailure[];
  offset?: number;
  limit?: number;
  deferGates?: boolean;
  gateSelection?: PricingGateSelection;
}) {
  const summaries = params.pricing?.summaries ?? [];
  const page = params.historyPage;
  const allDisplayLines = page?.lines ?? buildPricingDisplayLines(params.pricing?.lines ?? []);
  const subAgentsById = new Map((page?.cards ?? params.subAgents ?? []).map((agent) => [agent.monitorId, agent]));
  const partition = page ? undefined : partitionTokenMiserGateLines(allDisplayLines, subAgentsById);
  const displayLines = partition?.displayLines ?? allDisplayLines;
  const resolvedSummary = page
    ? {
        summary: page.summary,
        omittedSubAgentCount: Math.max(page.omittedSubAgentCount ?? 0, page.summary?.omittedSubAgentCount ?? 0),
      }
    : withOmittedAntigravitySubAgentCount(
        buildPricingDisplaySummary(summaries, allDisplayLines),
        params.pricing?.omittedSubAgentCount ?? 0,
        params.subAgents,
        allDisplayLines,
      );
  const { summary, omittedSubAgentCount } = resolvedSummary;
  const totals = page ? { ...page.totals, byLineId: page.lineTotals } : buildPricingRunningTotals(allDisplayLines);
  const compactionsByRow = groupCompactionsByRow(page?.compactions ?? params.pricing?.compactions ?? []);
  const claimedCompactionTurns = new Set<string>();
  const gatesForLine = (line: PricingUsageLine) => partition?.orphanGroupsByAnchor.get(line.usageLineId)
    ?? (line.scope !== "monitor" && line.turnId ? partition?.gateLinesByTurn.get(line.turnId) ?? [] : []);
  let gateDecisions: ReturnType<typeof indexTokenMiserGateDecisions> | undefined;
  const buildRow = (line: PricingUsageLine, nested = false): PricingUsageRowData => {
    const orphanGroup = nested ? undefined : partition?.orphanGroupsByAnchor.get(line.usageLineId);
    const prepared = nested ? undefined : page?.groups?.get(line.usageLineId);
    const gates = nested ? [] : prepared?.gates ?? gatesForLine(line);
    const isActive = isActiveUsageLine({ activeTurnId: params.activeTurnId, line, subAgentsById });
    let decisions: readonly PricingDecision[] | undefined;
    let gateSummary = prepared?.summary;
    if (prepared && page?.savings) {
      decisions = prepared.decisions;
    } else if (prepared || gates.length) {
      let turnId = prepared?.parentTurnId ?? line.turnId;
      if (orphanGroup) {
        // Orphan gates share a parent or have no known parent at all.
        turnId = undefined;
        for (const gate of orphanGroup) {
          const parent = gate.sourceItemId && subAgentsById.get(gate.sourceItemId)?.parentTurnId;
          if (parent) {
            turnId = parent;
            break;
          }
        }
      }
      if (turnId) decisions = (gateDecisions ??= indexTokenMiserGateDecisions(params.tokenMiserAccounting)).get(turnId);
      if (!prepared) gateSummary = buildPricingGateGroupDisplay({ gates, subAgentsById, decisions });
      else if (decisions) gateSummary = { ...prepared.summary, ...decisionCounts(decisions), count: decisions.length, hasDecisions: true };
    }
    return {
      line, nested, orphan: prepared?.orphan ?? Boolean(orphanGroup), isActive,
      lineTotals: totals.byLineId.get(line.usageLineId),
      rowCompactions: selectRowCompactions(compactionsByRow, line, claimedCompactionTurns),
      subAgent: pricingSubAgent(line.scope === "monitor" && line.sourceItemId ? subAgentsById.get(line.sourceItemId) : undefined),
      turnFailure: !isActive && line.scope === "turn" ? params.turnFailures?.find((failure) => failure.turnId === line.turnId) : undefined,
      threadReasoningEffort: isActive && line.scope !== "monitor" ? params.threadReasoningEffort : undefined,
      decisions: params.deferGates ? undefined : decisions?.map(({ decisionSource, disposition }) => ({ decisionSource, disposition })),
      ...(gateSummary ? { gateSummary } : {}),
      ...(params.deferGates && gateSummary ? { gatesDeferred: true as const } : {}),
      gates: params.deferGates ? [] : gates.map((gate) => buildRow(gate, true)),
    };
  };
  // Orphan groups without savings accounting render no card. Exclude them
  // before counting/slicing pages so hidden gates cannot crowd out turn rows.
  // The full ledger above still supplies every charge to summaries and totals.
  let pageLines = page?.lines ?? displayLines.filter((line) => {
    const orphanGates = partition?.orphanGroupsByAnchor.get(line.usageLineId);
    return !orphanGates || orphanGates.some((gate) =>
      gate.sourceItemId && subAgentsById.get(gate.sourceItemId)?.tokenMiserAccounting !== undefined,
    );
  });
  if (params.gateSelection && !page) {
    const anchor = displayLines.find((line) => line.usageLineId === params.gateSelection!.usageLineId);
    // A live owner can remove an orphan anchor after its parent usage arrives.
    // An empty page lets the next parent refresh replace that obsolete group.
    const groups = partitionPricingGateCards(anchor ? gatesForLine(anchor) : [], subAgentsById);
    pageLines = groups[params.gateSelection.filter];
  }
  const offset = page ? 0 : params.offset ?? 0;
  // Earlier rows still claim their compactions when reading a later page.
  for (const line of pageLines.slice(0, offset)) selectRowCompactions(compactionsByRow, line, claimedCompactionTurns);
  const nativeUsageUsdMicros = page?.nativeUsageUsdMicros ?? params.pricing?.snapshot?.nativeUsageUsdMicros;
  return {
    summary,
    ...(nativeUsageUsdMicros !== undefined ? { nativeUsageUsdMicros } : {}),
    ...(omittedSubAgentCount > 0 ? { omittedSubAgentCount } : {}),
    fallbackEstimate: !summary && allDisplayLines.length === 0 && params.pricing?.snapshot
      ? buildThreadPricingSnapshotEstimate(params.pricing.snapshot)
      : undefined,
    spendByModel: page?.spendByModel ?? buildPricingSpendByModel({
      lines: allDisplayLines,
      resolveModel: (line) => resolveUsageLineModel(line, line.scope === "monitor" && line.sourceItemId ? subAgentsById.get(line.sourceItemId) : undefined),
    }),
    tokenMiserSummary: page?.savings ? page.savings.summary : buildTokenMiserSavingsSummary({
      accounting: params.tokenMiserAccounting,
      ...(params.tokenMiserGateTotals
        ? { gateTotals: params.tokenMiserGateTotals }
        : { gateAccountings: (params.subAgents ?? []).filter((agent) => agent.monitorId.startsWith(TOKEN_MISER_SOURCE_PREFIX)).map((agent) => agent.tokenMiserAccounting) }),
    }),
    // The savings comparison must start from the same estimate as the headline.
    observedCostMicros: summary?.totalCostMicros ?? 0,
    totals: { hasEstimatedRows: totals.hasEstimatedRows, totalCreditMicros: totals.totalCreditMicros,
      ...(totals.hasAssumedPricing ? { hasAssumedPricing: true as const } : {}),
    },
    rows: pageLines.slice(offset, params.limit === undefined ? undefined : offset + params.limit).map((line) => buildRow(line, params.gateSelection !== undefined)),
    totalRows: page?.totalRows ?? pageLines.length,
  };
}

export type ThreadPricingDisplay = ReturnType<typeof buildThreadPricingDisplay>;

export type ThreadPricingSnapshotEstimate = ThreadPricingSnapshot & {
  totalCostMicros?: number;
  currentModelRate?: {
    displayName: string;
    inputUsdPerMillion: number;
    cachedInputUsdPerMillion: number;
    outputUsdPerMillion: number;
    assumedPricing?: string;
  };
  /** Date of the OpenRouter reference snapshot, when any priced group uses it. */
  assumedPricing?: string;
  groupEstimates?: Array<NonNullable<ThreadPricingSnapshot["groups"]>[number] & { totalCostMicros?: number; assumedPricing?: string }>;
  unpricedGroupCount?: number;
};

/** Use the provider estimate or today's rates without manufacturing observed rows. */
export function buildThreadPricingSnapshotEstimate(snapshot: ThreadPricingSnapshot, at = Date.now()): ThreadPricingSnapshotEstimate {
  const estimate = estimateThreadPricingSnapshot(snapshot, at);
  if (estimate.totalCostMicros !== undefined || snapshot.localModel) return estimate;
  if (snapshot.rate) {
    const { inputPerMillion, outputPerMillion, cachedInputPerMillion = inputPerMillion } = snapshot.rate;
    return inputPerMillion !== undefined && outputPerMillion !== undefined && cachedInputPerMillion !== undefined
      ? { ...estimate, currentModelRate: {
          displayName: "Configured provider rates", inputUsdPerMillion: inputPerMillion,
          cachedInputUsdPerMillion: cachedInputPerMillion, outputUsdPerMillion: outputPerMillion,
        } }
      : estimate;
  }
  // A rate is known even when no token totals were supplied. Zero counts here
  // select a list-rate band only; they must never become a usage estimate.
  const rate = estimateTokenUsageCost({
    at, model: snapshot.model, serviceTier: snapshot.serviceTier,
    inputTokenScope: "aggregate", uncachedInputTokens: 0, cachedInputTokens: 0, outputTokens: 0,
  });
  return rate ? { ...estimate, currentModelRate: {
    displayName: rate.displayName,
    inputUsdPerMillion: rate.inputUsdPerMillion,
    cachedInputUsdPerMillion: rate.cachedInputUsdPerMillion,
    outputUsdPerMillion: rate.outputUsdPerMillion,
    ...(rate.catalogId === OPENROUTER_ASSUMED_PRICING_CATALOG_ID ? { assumedPricing: rate.catalogVersion } : {}),
  } } : estimate;
}

function estimateThreadPricingSnapshot(snapshot: ThreadPricingSnapshot, at: number): ThreadPricingSnapshotEstimate {
  if (snapshot.pricingSource === "provider" && snapshot.estimatedCostMicros !== undefined) {
    return { ...snapshot, totalCostMicros: snapshot.estimatedCostMicros };
  }
  // A missing whole-set price must not erase the groups we can price. Each
  // group uses its recorded model and speed, never the thread's current model.
  if (snapshot.groups?.length) {
    const groupEstimates = snapshot.groups.map((group) => {
      const estimate = buildThreadPricingSnapshotEstimate(group, at);
      return { ...group, totalCostMicros: estimate.totalCostMicros,
        ...(estimate.assumedPricing ? { assumedPricing: estimate.assumedPricing } : {}),
      };
    });
    const priced = groupEstimates.filter((group) => group.totalCostMicros !== undefined);
    return {
      ...snapshot,
      groupEstimates,
      unpricedGroupCount: groupEstimates.length - priced.length,
      ...(priced.some((group) => group.assumedPricing)
        ? { assumedPricing: priced.find((group) => group.assumedPricing)!.assumedPricing } : {}),
      totalCostMicros: priced.length ? priced.reduce((sum, group) => sum + group.totalCostMicros!, 0) : undefined,
    };
  }
  if (snapshot.pricingSource === "provider") return { ...snapshot, totalCostMicros: undefined };
  if (snapshot.localModel) return { ...snapshot, totalCostMicros: 0 };
  const { model, tokens } = snapshot;
  const validCount = (count: number | undefined): count is number =>
    count !== undefined && Number.isSafeInteger(count) && count >= 0;
  const input = tokens?.inputTokens;
  const cached = tokens?.cachedInputTokens;
  const output = tokens?.outputTokens;
  if (snapshot.rate) {
    const reasoning = tokens?.reasoningOutputTokens ?? 0;
    const { inputPerMillion, outputPerMillion, cachedInputPerMillion = inputPerMillion } = snapshot.rate;
    return { ...snapshot, totalCostMicros:
      validCount(input) && validCount(cached) && cached <= input && validCount(output) && validCount(reasoning)
        && Number.isSafeInteger(output + reasoning)
        && inputPerMillion !== undefined && outputPerMillion !== undefined && cachedInputPerMillion !== undefined
        ? Math.round((input - cached) * inputPerMillion) + Math.round(cached * cachedInputPerMillion) + Math.round((output + reasoning) * outputPerMillion)
        : undefined,
    };
  }
  const cost = validCount(input) && validCount(cached) && cached <= input && validCount(output)
    ? estimateTokenUsageCost({
        at, model, serviceTier: snapshot.serviceTier, inputTokenScope: "aggregate",
        uncachedInputTokens: input - cached,
        cachedInputTokens: cached,
        cacheWriteInputTokens: tokens?.cacheWriteInputTokens ?? 0,
        outputTokens: output,
        // Codex's cumulative output already includes its reasoning subset.
        outputTokensIncludeReasoning: true,
        reasoningOutputTokens: tokens?.reasoningOutputTokens ?? 0,
      })
    : undefined;
  return { ...snapshot, totalCostMicros: cost?.totalCostMicros,
    ...(cost?.catalogId === OPENROUTER_ASSUMED_PRICING_CATALOG_ID ? { assumedPricing: cost.catalogVersion } : {}),
  };
}
