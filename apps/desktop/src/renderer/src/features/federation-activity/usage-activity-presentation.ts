import {
  usageActivityCoverage,
  usageChartStep,
  type UsageActivityRollup,
} from "@pwragent/shared/contracts/usage-activity";
import { usageIncurredIn, usageSegmentIn, usageSegments } from "@pwragent/shared/usage-timeline";
import type { OwnedUsageRow } from "./usage-activity-summary";
import { formatUsedPercent as usagePercent } from "../../lib/backend-status-format";
import { projectLimit, type LimitPoint, type LimitProjection, type LimitSeries } from "./usage-limits";
import { usageAccountKey, usageProviderLabel } from "./usage-activity-accounts";

const USD_STANDARD_FORMAT = new Intl.NumberFormat(undefined, {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const USD_SUBCENT_FORMAT = new Intl.NumberFormat(undefined, {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4,
});
const COMPACT_COUNT_FORMAT = new Intl.NumberFormat(undefined, {
  notation: "compact", maximumFractionDigits: 1,
});

export const usageMoney = (micros: number) =>
  micros > 0 && micros < 100
    ? "<$0.0001"
    : (micros > 0 && micros < 10_000 ? USD_SUBCENT_FORMAT : USD_STANDARD_FORMAT).format(micros / 1_000_000);
/** An amount that is partly a time-proportional guess says so. */
export const usageMoneyEstimate = (micros: number, estimatedMicros: number) =>
  estimatedMicros > 0 ? `${usageMoney(micros)} est.` : usageMoney(micros);
export const usageCount = (value: number) => COMPACT_COUNT_FORMAT.format(value);
export const usageClock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * The clock time today; beyond today "Tue, Oct 6, 10 PM", or "Tue 10 PM" when
 * `compact` (a rail) and within the coming week.
 */
export function usageWhen(at: number, now: number, compact = false) {
  const date = new Date(at);
  if (date.toDateString() === new Date(now).toDateString()) return usageClock(at);
  if (compact && Math.abs(at - now) < 6 * DAY) {
    return date.toLocaleString(undefined, { weekday: "short", hour: "numeric" });
  }
  return date.toLocaleString(undefined, compact
    ? { month: "short", day: "numeric" }
    : { weekday: "short", month: "short", day: "numeric", hour: "numeric" });
}

export function usageDuration(ms: number) {
  const hours = Math.floor(ms / HOUR);
  const minutes = Math.round((ms % HOUR) / 60_000);
  if (hours >= 36) return `${Math.round(hours / 24)} days`;
  return hours ? `${hours} h ${minutes} m` : `${minutes} m`;
}

export { formatUsedPercent as usagePercent } from "../../lib/backend-status-format";

/**
 * Where a limit's pace lands, in the words every surface uses. `short` is the
 * one outcome worth a warning: running out before the reset.
 */
export function describeLimitPace(series: LimitSeries, now: number, compact = false):
  { rate: string; text: string; short: boolean; projection: LimitProjection } | undefined {
  const projection = projectLimit(series);
  if (series.pacePerHour === undefined || !projection) return undefined;
  const { latest } = series;
  if (latest.resetAt !== undefined && latest.resetAt <= now) return undefined;
  if (projection.kind === "full" && projection.at <= now) return undefined;
  const short = projection.kind === "full" && latest.resetAt !== undefined;
  const text = projection.kind === "atReset"
    ? `On pace for about ${Math.round(projection.percent)}% at the ${usageWhen(projection.resetAt, now, compact)} reset`
    : short
      ? `On pace to reach 100% ${usageWhen(projection.at, now, compact)}, ${usageDuration(latest.resetAt! - projection.at)} before the reset`
      : `At this pace, 100% in about ${usageDuration(projection.at - latest.at)} (${usageWhen(projection.at, now, compact)})`;
  return { rate: `+${usagePercent(series.pacePerHour)}%/h`, text, short, projection };
}

/**
 * Where the pace lands, without the "On pace" lead-in: the line it ends
 * starts with the rate.
 */
export function limitPaceOutcome(projection: LimitProjection, latest: LimitPoint, now: number): string {
  return limitPaceOutcomePhrases(projection, latest, now).join(" ");
}

/**
 * `limitPaceOutcome` in the pieces a narrow line may break between, so a
 * time or a duration ("Mon 3 PM", "14 h 55 m") never splits across lines.
 */
export function limitPaceOutcomePhrases(projection: LimitProjection, latest: LimitPoint, now: number): string[] {
  if (projection.kind === "atReset") {
    return ["on pace for", `about ${Math.round(projection.percent)}%`, "at the reset"];
  }
  const when = usageWhen(projection.at, now, true);
  if (latest.resetAt !== undefined) {
    return ["hits 100%", `${when},`, usageDuration(latest.resetAt - projection.at), "before the reset"];
  }
  return ["100% in about", usageDuration(projection.at - latest.at), `(${when})`];
}

/** Why a row sits outside the window's total, in the words the list shows. */
export function usageNotCountedReason(row: OwnedUsageRow, from: number, to: number): string {
  if (usageActivityCoverage(row, from, to) === "unattributed") return "Not attributed to a turn";
  const start = row.line.startedAt ?? row.line.createdAt;
  if (row.running) return "Still running; cost so far";
  if (row.line.completedAt === undefined) return "Still running, or its end was never recorded";
  if (start < from) return "Started before this period";
  return "Finished after this period";
}

const ROLLUP_LABELS: Record<string, string> = {
  "token-miser": "Token Miser", "token-miser-focused": "Token Miser, focused", "token-miser-capture": "Token Miser, capture",
  "title-helper": "Title helper",
  "queued-message-titles": "Queued message titles",
  "factory-review-coverage": "Factory review coverage", "factory-review-triage": "Factory review triage",
};
/** "Token Miser · 42 runs" for a summed background-helper line. */
export function usageRollupLabel(rollup: UsageActivityRollup): string {
  return `${ROLLUP_LABELS[rollup.kind] ?? rollup.kind} · ${rollup.count} ${rollup.count === 1 ? "run" : "runs"}`;
}

/** Threads beyond this many share the chart's "Other" series. */
export const USAGE_SERIES = 5;

/** How long a custom range waits for typing to pause before it reads. */
export const USAGE_CUSTOM_RANGE_DEBOUNCE_MS = 400;

/** What the chart stacks spend by. */
export type UsageDimension = "thread" | "model" | "provider" | "account" | "instance";

/** A row's model, provider or owning instance, as the legend names it. */
export function usageDimensionValue(row: OwnedUsageRow, dimension: Exclude<UsageDimension, "thread">): string {
  if (dimension === "account") return usageAccountKey(row);
  if (dimension === "instance") return row.owner;
  if (dimension === "provider") return usageProviderLabel(row.line.provider);
  return row.line.modelLabel ?? row.line.model ?? "Unknown model";
}

/**
 * One thread, model, provider or instance in a bucket: its priced spend, its
 * completed turns, the threads those turns belong to, and their instances.
 * `series` is its chart color; a member without one stacks as Other.
 */
export type UsageBucketMember = {
  key: string; series?: number; cost: number; rows: number; threads: number; owners: string[];
  /** As on the bucket, for this member alone. */
  carryIn: number; estimated: number;
};
export type UsageBucket = {
  from: number; to: number; cost: number; rows: number; series: number[]; other: number;
  /** Cost in the bar that was used before it began. Always 0 when placed by use. */
  carryIn: number;
  /** How much of `carryIn`, or of a bar placed by use, was spread evenly over time. */
  estimated: number;
  /** Everything stacked in the bucket, the most expensive first. */
  members: UsageBucketMember[];
};

/** The local clock boundary at or before `at` for a bar of `step`. */
function alignDown(at: number, step: number): number {
  const date = new Date(at);
  if (step >= DAY) date.setHours(0, 0, 0, 0);
  else if (step >= HOUR) date.setHours(Math.floor(date.getHours() / (step / HOUR)) * (step / HOUR), 0, 0, 0);
  else date.setMinutes(Math.floor(date.getMinutes() / (step / 60_000)) * (step / 60_000), 0, 0);
  return date.getTime();
}

/** The next boundary, by the calendar so a DST change keeps bars on the clock. */
function nextBoundary(at: number, step: number): number {
  const date = new Date(at);
  if (step >= DAY) date.setDate(date.getDate() + 1);
  else if (step >= HOUR) date.setHours(date.getHours() + step / HOUR);
  else return at + step;
  return date.getTime();
}

/**
 * The chart's bars for a window: clock-aligned steps from `usageChartStep`,
 * so a bar is "2–3 PM" or "Tue", never an arbitrary 84-minute slice. Only the
 * first and last bars can be partial.
 */
export function usageBucketBounds(from: number, to: number): Array<{ from: number; to: number }> {
  const step = usageChartStep(from, to);
  const bounds: Array<{ from: number; to: number }> = [];
  for (let start = alignDown(from, step); start < to;) {
    const end = Math.max(nextBoundary(start, step), start + 60_000);
    bounds.push({ from: Math.max(from, start), to: Math.min(to, end) });
    start = end;
  }
  return bounds;
}

const bucketIndex = (at: number | undefined, bounds: ReadonlyArray<{ from: number; to: number }>) => {
  if (at === undefined || bounds.length === 0) return undefined;
  if (at < bounds[0].from || at >= bounds[bounds.length - 1].to) return undefined;
  let low = 0;
  let high = bounds.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const bound = bounds[mid];
    if (at < bound.from) high = mid - 1;
    else if (at >= bound.to) low = mid + 1;
    else return mid;
  }
  return undefined;
};

const hourText = (at: number) => {
  const date = new Date(at);
  return date.toLocaleTimeString(undefined, date.getMinutes() ? { hour: "numeric", minute: "2-digit" } : { hour: "numeric" });
};
const dayText = (at: number) => new Date(at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

/** "2 PM–3 PM", with the day when it is not `today`'s, or the day alone for a whole-day bar. */
export function usageBucketLabel(bucket: { from: number; to: number }, today: number): string {
  const start = new Date(bucket.from);
  if (start.getHours() === 0 && start.getMinutes() === 0 && bucket.to - bucket.from >= DAY - HOUR) return dayText(bucket.from);
  const range = `${hourText(bucket.from)}–${hourText(bucket.to)}`;
  return start.toDateString() === new Date(today).toDateString() ? range : `${dayText(bucket.from)}, ${range}`;
}
const pricedCost = ({ line }: OwnedUsageRow) => line.priceStatus === "priced" && line.currency === "USD" ? line.totalCostMicros : 0;

/** Carry-in, or an estimate, this large a share of a bar is drawn on it. */
export const USAGE_MATERIAL_SHARE = 0.1;

/** "$253.10 est. used earlier", when enough of the cost was to be worth saying. */
export function usageCarryInText(item: { cost: number; carryIn: number; estimated: number }): string | undefined {
  return item.carryIn > 0 && item.carryIn >= item.cost * USAGE_MATERIAL_SHARE
    ? `${usageMoneyEstimate(item.carryIn, item.estimated)} used earlier` : undefined;
}

/** What a chart puts in its bars: whole turns where they ended, or usage where it was reported. */
export type UsagePlacement = "completion" | "used";

type UsageBarPart = { index: number; cost: number; carryIn: number; estimated: number };

function completionParts(row: OwnedUsageRow, bounds: ReadonlyArray<{ from: number; to: number }>): UsageBarPart[] {
  const index = bucketIndex(row.line.completedAt, bounds);
  if (index === undefined) return [];
  const before = usageIncurredIn(row, -Infinity, bounds[index].from);
  return [{ index, cost: pricedCost(row), carryIn: before.costMicros, estimated: before.estimatedMicros }];
}

function usedParts(row: OwnedUsageRow, bounds: ReadonlyArray<{ from: number; to: number }>): UsageBarPart[] {
  if (bounds.length === 0) return [];
  const parts = new Map<number, UsageBarPart>();
  for (const segment of usageSegments(row)) {
    let index = segment.from < bounds[0].from ? 0 : bucketIndex(segment.from, bounds) ?? bounds.length;
    for (; index < bounds.length && bounds[index].from <= segment.to; index += 1) {
      const { costMicros, estimatedMicros } = usageSegmentIn(segment, bounds[index].from, bounds[index].to);
      if (costMicros <= 0) continue;
      const part = parts.get(index);
      if (part) { part.cost += costMicros; part.estimated += estimatedMicros; }
      else parts.set(index, { index, cost: costMicros, carryIn: 0, estimated: estimatedMicros });
    }
  }
  return [...parts.values()];
}

/**
 * Placed by `"completion"`, whole contained turns sit where they ended; these
 * are not spend-rate buckets. Placed by `"used"`, each row's cost is split
 * among the bars its usage was reported in, whether or not its turn ended. `seriesOf` names a row's chart series (0 to USAGE_SERIES - 1);
 * rows it leaves out stack as Other. `memberOf` names the thread, model,
 * provider or instance a row stacks under, and the thread it belongs to.
 */
export function usageBuckets(rows: OwnedUsageRow[], from: number, to: number,
  seriesOf: (row: OwnedUsageRow) => number | undefined = () => undefined,
  memberOf: (row: OwnedUsageRow) => { key: string; thread: string } = (row) => {
    const thread = JSON.stringify([row.owner, row.line.backend, row.line.threadId]);
    return { key: thread, thread };
  },
  bounds: ReadonlyArray<{ from: number; to: number }> = usageBucketBounds(from, to),
  placement: UsagePlacement = "completion"): UsageBucket[] {
  const buckets = bounds.map((bound) => ({ ...bound, cost: 0, rows: 0, carryIn: 0, estimated: 0, series: Array<number>(USAGE_SERIES).fill(0), other: 0,
    members: [] as UsageBucketMember[] }));
  const members = bounds.map(() => new Map<string, UsageBucketMember & { threadKeys: Set<string>; ownerNames: Set<string> }>());
  for (const row of rows) {
    const parts = placement === "used" ? usedParts(row, bounds) : completionParts(row, bounds);
    if (!parts.length) continue;
    const series = seriesOf(row);
    const { key, thread } = memberOf(row);
    for (const { index, cost, carryIn, estimated } of parts) {
      const bucket = buckets[index];
      bucket.rows += 1;
      bucket.cost += cost;
      bucket.carryIn += carryIn;
      bucket.estimated += estimated;
      if (series === undefined) bucket.other += cost;
      else bucket.series[series] += cost;
      let member = members[index].get(key);
      if (!member) {
        member = { key, series, cost: 0, rows: 0, threads: 0, owners: [], carryIn: 0, estimated: 0, threadKeys: new Set(), ownerNames: new Set() };
        members[index].set(key, member);
      }
      member.cost += cost;
      member.carryIn += carryIn;
      member.estimated += estimated;
      member.rows += 1;
      member.threadKeys.add(thread);
      member.ownerNames.add(row.owner);
    }
  }
  buckets.forEach((bucket, index) => {
    bucket.members = [...members[index].values()]
      .map(({ threadKeys, ownerNames, ...member }) => ({ ...member, threads: threadKeys.size, owners: [...ownerNames] }))
      .sort((a, b) => b.cost - a.cost);
  });
  return buckets;
}

/** A thread's spend per chart bucket, for the row's "when" strip. */
export function usageSpendStrip(
  rows: OwnedUsageRow[],
  from: number,
  to: number,
  bounds: ReadonlyArray<{ from: number; to: number }> = usageBucketBounds(from, to),
): number[] {
  const strip = Array<number>(bounds.length).fill(0);
  for (const row of rows) {
    const index = bucketIndex(row.line.completedAt, bounds);
    if (index !== undefined) strip[index] += pricedCost(row);
  }
  return strip;
}
