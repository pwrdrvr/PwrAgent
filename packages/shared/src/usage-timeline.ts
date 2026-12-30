import type { UsageActivityRow, UsageCheckpoint } from "./contracts/usage-activity";
import type { ThreadUsageLineRecord } from "./token-usage-pricing";

/**
 * A turn's ledger line holds its running totals, so the line alone cannot say
 * when the usage happened. The owner keeps the totals it is about to replace
 * whenever a report lands in a later 5-minute step than the one before it.
 * Every chart bar is a whole number of these steps.
 */
export const USAGE_CHECKPOINT_STEP = 5 * 60_000;

const stepOf = (at: number, step: number) => Math.floor(at / step);

/** Whether a report at `at` starts a new step after one at `previousAt`. */
export function startsUsageCheckpoint(previousAt: number, at: number): boolean {
  return stepOf(at, USAGE_CHECKPOINT_STEP) > stepOf(previousAt, USAGE_CHECKPOINT_STEP);
}

/**
 * The checkpoints a window's reader can use: one per `step`, plus the first
 * after each window edge. Dropping one joins the usage on either side of it,
 * so a bar of whole steps and the window itself keep their exact split.
 */
export function thinUsageCheckpoints(
  checkpoints: readonly UsageCheckpoint[],
  startedAt: number,
  window: { from: number; to: number; step: number },
): UsageCheckpoint[] {
  const kept: UsageCheckpoint[] = [];
  let last = startedAt;
  for (const checkpoint of checkpoints) {
    const { at } = checkpoint;
    if (stepOf(at, window.step) === stepOf(last, window.step)
      && !(last < window.from && at >= window.from)
      && !(last < window.to && at >= window.to)) continue;
    kept.push(checkpoint);
    last = at;
  }
  return kept;
}

/** List-price cost reported between two moments, both inclusive. */
export type UsageSegment = { from: number; to: number; costMicros: number };

const isPriced = (line: ThreadUsageLineRecord) => line.priceStatus === "priced" && line.currency === "USD";

/**
 * The line's cost at each checkpoint, at the line's own final average rates:
 * a line priced or repriced later moves its checkpoints with it. A provider's
 * own estimate has no component prices, so its recorded running cost is used.
 */
function checkpointCost(line: ThreadUsageLineRecord): (checkpoint: UsageCheckpoint) => number {
  const plainInput = (tokens: { uncachedInputTokens: number; cacheWriteInputTokens?: number }) =>
    Math.max(0, tokens.uncachedInputTokens - (tokens.cacheWriteInputTokens ?? 0));
  const rate = (costMicros: number, tokens: number) => tokens > 0 ? costMicros / tokens : 0;
  const plain = rate(line.uncachedInputCostMicros, plainInput(line));
  const cached = rate(line.cachedInputCostMicros, line.cachedInputTokens);
  const cacheWrite = rate(line.cacheWriteInputCostMicros ?? 0, line.cacheWriteInputTokens ?? 0);
  const output = rate(line.outputCostMicros, line.outputTokens);
  if (plain + cached + cacheWrite + output === 0) return (checkpoint) => checkpoint.totalCostMicros;
  return (checkpoint) => plain * plainInput(checkpoint) + cached * checkpoint.cachedInputTokens
    + cacheWrite * checkpoint.cacheWriteInputTokens + output * checkpoint.outputTokens;
}

/**
 * When a row's cost was reported. The costs always add up to the row's whole
 * cost. A row without checkpoints is one segment spanning its whole life.
 */
export function usageSegments(row: UsageActivityRow): UsageSegment[] {
  const { line } = row;
  if (!isPriced(line)) return [];
  const total = line.totalCostMicros;
  // Summed background runs are placed where the owner bucketed them.
  if (row.rollup && line.completedAt !== undefined) {
    return [{ from: line.completedAt, to: line.completedAt, costMicros: total }];
  }
  const start = line.startedAt ?? line.createdAt;
  // A turn can outlive its last report by a long command, so its cost ends at
  // that report. A late report after the turn ended still belongs to the turn.
  const lastReport = row.updatedAt >= start ? row.updatedAt : line.completedAt ?? start;
  const end = Math.max(start, Math.min(line.completedAt ?? lastReport, lastReport));
  const within = (at: number) => Math.min(end, Math.max(start, at));
  const costAt = checkpointCost(line);
  const segments: UsageSegment[] = [];
  let from = start;
  let spent = 0;
  for (const checkpoint of row.checkpoints ?? []) {
    const cost = Math.min(total, Math.max(spent, costAt(checkpoint)));
    if (cost > spent) segments.push({ from, to: Math.max(from, within(checkpoint.previousAt)), costMicros: cost - spent });
    spent = cost;
    from = Math.max(from, within(checkpoint.at));
  }
  if (total > spent) segments.push({ from, to: end, costMicros: total - spent });
  return segments;
}

/** Cost placed in a window, and how much of it is a time-proportional guess. */
export type UsageIncurred = { costMicros: number; estimatedMicros: number };

/**
 * The part of a segment inside `[from, to)`. A segment wholly inside counts
 * in full. One that straddles an edge is spread evenly over its own length,
 * which is an estimate.
 */
export function usageSegmentIn(segment: UsageSegment, from: number, to: number): UsageIncurred {
  const { costMicros } = segment;
  // Windows are half-open, so a report exactly at `to` starts the next one,
  // but a longer segment that merely ends there lies wholly in this one.
  if (segment.from >= from && segment.from < to && segment.to <= to) return { costMicros, estimatedMicros: 0 };
  const overlap = Math.min(segment.to, to) - Math.max(segment.from, from);
  if (overlap <= 0) return { costMicros: 0, estimatedMicros: 0 };
  const part = costMicros * overlap / (segment.to - segment.from);
  return { costMicros: part, estimatedMicros: part };
}

/** What a row used inside `[from, to)`, wherever its turn began or ended. */
export function usageIncurredIn(row: UsageActivityRow, from: number, to: number): UsageIncurred {
  let costMicros = 0;
  let estimatedMicros = 0;
  for (const segment of usageSegments(row)) {
    const part = usageSegmentIn(segment, from, to);
    costMicros += part.costMicros;
    estimatedMicros += part.estimatedMicros;
  }
  return { costMicros, estimatedMicros };
}
