import {
  savingsRequest, type AutomationSavingsSummary, type SavingsLeader, type SavingsRequest,
} from "@pwragent/shared/automation-savings";

export type SavingsEvent = {
  at: number;
  kind: "script" | "workflow" | "routing";
  slug: string;
  runId: string;
  units: number;
  measuredMicros: number;
  /** Already reflected in measured spend. Absent when the cache split cannot be priced. */
  promptCacheSavedMicros?: number;
  estimatedMicros: number;
  tokens?: number;
};

export interface SavingsReader {
  read(from: number, to: number, limit: number): SavingsEvent[];
}

// Also cover receipts persisted by builds that credited the optimizer itself.
export function dreamingOverhead(kind: SavingsEvent["kind"], slug: string) {
  return (kind === "workflow" && slug === "dreaming")
    || (kind === "script" && ["dreaming", "dreaming-scan", "dreaming-select"].includes(slug));
}

const dayMs = 86_400_000;
const maxRows = 20_000;
const usd = (micros: number) => micros / 1e6;
// Scenario assumptions per avoided turn. No sampled percentiles or billing claims.
function range(p50: number) {
  return { low: p50 / 2, p50, high: p50 * 2 };
}
const assumptions = {
  smol: { usd: range(0.1), minutes: range(1) },
  regular: { usd: range(0.5), minutes: range(5) },
  smart: { usd: range(1), minutes: range(10) },
  ultra: { usd: range(3), minutes: range(30) },
};

export function workflowSpend(events: SavingsEvent[], baseline: SavingsRequest["baseline"]) {
  const unit = Math.round(assumptions[baseline].usd.p50 * 1e6);
  let measured = 0;
  let estimated = 0;
  let saved = 0;
  let promptCacheSavedMicros: number | undefined;
  for (const event of events) {
    measured += event.measuredMicros;
    if (event.promptCacheSavedMicros !== undefined) {
      promptCacheSavedMicros = (promptCacheSavedMicros ?? 0) + event.promptCacheSavedMicros;
    }
    estimated += event.estimatedMicros;
    if (!dreamingOverhead(event.kind, event.slug)) {
      saved += Math.max(0, unit * event.units - event.measuredMicros - event.estimatedMicros);
    }
  }
  return { measured, estimated, saved, baseline, promptCacheSavedMicros };
}

type Group = { slug: string; micros: number; runs: Set<string> };
function leaders(groups: Map<string, Group>): SavingsLeader[] {
  const ranked = [...groups.values()].sort((a, b) => b.micros - a.micros || a.slug.localeCompare(b.slug));
  const total = ranked.reduce((sum, g) => sum + g.micros, 0);
  // Keep shares and totals additive even when many small entries round down.
  if (ranked.length > 10) {
    const rest = ranked.splice(10);
    ranked.push({
      slug: "Other entries", micros: rest.reduce((sum, g) => sum + g.micros, 0),
      runs: new Set(rest.flatMap((g) => [...g.runs])),
    });
  }
  let cumulative = 0;
  let allocated = 0;
  return ranked.map(({ slug, micros, runs }) => {
    cumulative += micros;
    const next = total ? Math.round(cumulative / total * 10_000) : 0;
    const sharePct = (next - allocated) / 100;
    allocated = next;
    return { slug, sharePct, runs: runs.size, savedUsd: usd(micros), avgSavedUsd: usd(micros) / runs.size };
  });
}

export function decisionSpend(value: unknown, reserved: number) {
  const result = value as { succeeded?: number; usage?: {
    estimatedCostUsd?: number; promptCacheSavedMicros?: number; inputTokens?: number; outputTokens?: number;
    priceStatus?: string; pricedItems?: number; unpricedItems?: number;
  } };
  const usage = result?.usage;
  const cost = typeof usage?.estimatedCostUsd === "number" ? Math.round(usage.estimatedCostUsd * 1e6) : NaN;
  const cache = usage?.promptCacheSavedMicros;
  const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
  const priced = usage?.priceStatus !== "unavailable" && Number.isSafeInteger(cost) && cost >= 0;
  // Batch totals can be a priced subtotal. Only release the per-item reserve
  // for priced answers and for inputs that never produced an answer.
  const successful = Number.isSafeInteger(result?.succeeded) ? result.succeeded! : reserved / 1000;
  const missing = !priced ? successful
    : usage?.pricedItems !== undefined ? Math.max(usage.unpricedItems ?? 0, successful - usage.pricedItems)
    : usage?.priceStatus === "partial" ? usage.unpricedItems ?? successful : 0;
  return {
    measuredMicros: priced ? cost : 0,
    ...(priced && cache !== undefined && Number.isSafeInteger(cache) && cache >= 0
      ? { promptCacheSavedMicros: cache } : {}),
    estimatedMicros: Math.min(reserved, Math.max(0, missing) * 1000),
    tokens: Number.isSafeInteger(tokens) && tokens > 0 ? tokens : 0,
  };
}

export function savingsWindowStart(now: number, days: SavingsRequest["days"]) {
  return Math.floor(now / dayMs) * dayMs - (days - 1) * dayMs;
}

export function automationSavings(reader: SavingsReader, request: SavingsRequest, now = Date.now()): AutomationSavingsSummary {
  const { baseline, days } = savingsRequest(request);
  const from = savingsWindowStart(now, days);
  const events = reader.read(from, now, maxRows + 1);
  const assumption = assumptions[baseline];
  const daily = Array.from({ length: days }, (_, index) => ({
    date: new Date(from + index * dayMs).toISOString().slice(0, 10),
    saved: 0, measured: 0, llm: 0, substituted: 0, cache: undefined as number | undefined,
  }));
  const groups = { workflow: new Map<string, Group>(), script: new Map<string, Group>() };
  const saved = { low: 0, p50: 0, high: 0 };
  let dreaming = 0;
  let measured = 0;
  let estimated = 0;
  let measuredTokens = 0;
  let cache: number | undefined;
  let substitutions = 0;
  let routing = 0;
  for (const e of events.slice(0, maxRows)) {
    const bucket = daily[Math.floor((e.at - from) / dayMs)]!;
    const spend = e.measuredMicros + e.estimatedMicros;
    const overhead = dreamingOverhead(e.kind, e.slug);
    const units = overhead ? 0 : e.units;
    const gross = Math.round(assumption.usd.p50 * 1e6) * units;
    const net = Math.max(0, gross - spend);
    saved.low += Math.max(0, gross / 2 - spend);
    saved.p50 += net;
    saved.high += Math.max(0, gross * 2 - spend);
    substitutions += units;
    measured += e.measuredMicros;
    measuredTokens += e.tokens ?? 0;
    estimated += e.estimatedMicros;
    bucket.saved += net;
    bucket.measured += e.measuredMicros;
    if (e.promptCacheSavedMicros !== undefined) {
      cache = (cache ?? 0) + e.promptCacheSavedMicros;
      bucket.cache = (bucket.cache ?? 0) + e.promptCacheSavedMicros;
    }
    bucket.llm += spend;
    bucket.substituted += gross;
    if (overhead) dreaming += spend;
    else if (e.kind === "routing") routing += net;
    else {
      const map = groups[e.kind];
      const group = map.get(e.slug) ?? { slug: e.slug, micros: 0, runs: new Set<string>() };
      group.micros += net;
      group.runs.add(e.runId);
      map.set(e.slug, group);
    }
  }
  return {
    baseline, days, assumption, substitutions, measuredTokens, partial: events.length > maxRows,
    savedUsd: { low: usd(saved.low), p50: usd(saved.p50), high: usd(saved.high) },
    ...(dreaming ? { dreamingCostUsd: usd(dreaming) } : {}),
    agentHours: range(substitutions * assumption.minutes.p50 / 60),
    measuredUsd: usd(measured), estimatedUsd: usd(estimated), routingSavedUsd: usd(routing),
    promptCacheSavedUsd: cache === undefined ? undefined : usd(cache),
    multiplier: measured + estimated ? saved.p50 / (measured + estimated) : null,
    daily: daily.map((d) => ({
      date: d.date, savedUsd: usd(d.saved), measuredUsd: usd(d.measured),
      promptCacheSavedUsd: d.cache === undefined ? undefined : usd(d.cache),
      estimatedUsd: usd(d.llm - d.measured), llmUsd: usd(d.llm), substitutedUsd: usd(d.substituted),
    })),
    topScripts: leaders(groups.script), topWorkflows: leaders(groups.workflow),
  };
}
