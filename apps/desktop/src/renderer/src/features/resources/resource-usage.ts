import {
  RESOURCE_USAGE_BUCKET_MS,
  RESOURCE_USAGE_WINDOW_MS,
  type ResourceDomain,
  type ResourceUsageHistory,
  type ResourceUsagePoint,
} from "@pwragent/shared/contracts/resource-checkouts";

/** One bar per 30 seconds, matching the screen's clock tick. */
export const USAGE_BUCKET_MS = RESOURCE_USAGE_BUCKET_MS;

export type UsageBar = {
  startAt: number;
  endAt: number;
  /**
   * A finished bucket's busiest moment (most held plus waiting, then most
   * held), so a stacked bar is one state that actually happened rather than
   * two peaks from different moments. A live bar holds the value in force
   * now instead.
   */
  held: number;
  waiting: number;
  /**
   * The bucket holding now, while reads are still answered: its values are
   * the state in force now, so it moves as the data changes and agrees with
   * the holder and queue shown beside it. It becomes the busiest moment once
   * the bucket is finished.
   */
  live?: true;
  /**
   * False before this viewer's process first saw the resource, and from
   * when its reads stopped being answered.
   */
  observed: boolean;
  /** The whole machine's average busy CPUs in the bucket, when sampled. */
  busyCpus?: number;
};

export type UsageChart = {
  /** The moment the chart was drawn to, on the points' clock; ages are measured from it. */
  now: number;
  bars: UsageBar[];
  /** Counted capacity, or one for an exclusive resource. */
  capacity: number;
  /** The y-axis top: capacity, or more when requests exceed it. */
  scaleMax: number;
  /** The most held, and separately the most waiting, at any observed moment. */
  peakHeld: number;
  peakWaiting: number;
  /** The highest bucket average of busy CPUs, when the resource reports them. */
  peakBusy?: number;
  /** When the first observed bar begins, if the window starts unobserved. */
  observedSince?: number;
};

/**
 * Buckets a step-function history into fixed, clock-aligned bars ending at
 * the bucket that holds `now`. The last point holds until `now`: the
 * serving process publishes a new revision whenever a value changes. That
 * last bucket is still filling, so while reads are answered its bar is the
 * value in force at `now`, not the bucket's busiest moment so far. One pass
 * over points and bars.
 *
 * `clock` must be on the serving process's clock, the one that stamped the
 * points and the snapshot's `observedAt`, not the renderer's `Date.now()`:
 * after the wall clock steps back, main's clock runs ahead of it.
 */
export function usageChart(
  resource: Pick<ResourceDomain, "sharing"> & { usage?: ResourceUsageHistory },
  clock: number,
  options: { windowMs?: number; bucketMs?: number } = {},
): UsageChart | undefined {
  const usage = resource.usage;
  if (!usage || usage.points.length === 0) return undefined;
  // A snapshot can arrive between the screen's clock ticks; its points are
  // never in the future.
  const now = Math.max(clock, usage.points[usage.points.length - 1].at);
  const bucketMs = options.bucketMs ?? USAGE_BUCKET_MS;
  const count = Math.max(1, Math.round((options.windowMs ?? RESOURCE_USAGE_WINDOW_MS) / bucketMs));
  const end = (Math.floor(now / bucketMs) + 1) * bucketMs;
  const start = end - count * bucketMs;
  const { points, observedSince } = usage;
  // Exclusive end of what was observed: now, or when reads stopped being
  // answered.
  const observedEnd = Math.min(now + 1, usage.unobservedSince ?? Infinity);
  const bars: UsageBar[] = [];
  // Busy buckets start where the bars do, at multiples of the bucket width.
  const busy = new Map((usage.busy ?? []).map((bucket) => [bucket.startAt, bucket.busyCpus]));
  let peakBusy: number | undefined;
  let next = 0;
  // The value in force at the cursor; undefined before the first point.
  let current: ResourceUsagePoint | undefined;
  // Peaks of each series on their own, over every observed value in the
  // window; a bar's values are one moment and can miss either.
  let peakHeld = 0;
  let peakWaiting = 0;
  const consider = (value: { held: number; waiting: number }) => {
    peakHeld = Math.max(peakHeld, value.held);
    peakWaiting = Math.max(peakWaiting, value.waiting);
  };
  for (let index = 0; index < count; index += 1) {
    const startAt = start + index * bucketMs;
    const endAt = startAt + bucketMs;
    const from = Math.max(startAt, observedSince);
    while (next < points.length && points[next].at <= from) current = points[next++];
    let best: { held: number; waiting: number } | undefined = from < Math.min(endAt, observedEnd) ? current : undefined;
    if (best) consider(best);
    while (next < points.length && points[next].at < endAt) {
      current = points[next++];
      if (current.at >= observedEnd) continue;
      consider(current);
      if (!best || busier(current, best)) best = current;
    }
    const observed = endAt > observedSince && startAt < observedEnd;
    // Every point is at or before `now`, so `current` is the value in force
    // at now. Peaks above still count the bucket's earlier moments.
    const live = index === count - 1 && observedEnd > now && now >= observedSince && current !== undefined;
    if (live) best = current;
    const held = observed && best ? best.held : 0;
    const waiting = observed && best ? best.waiting : 0;
    const busyCpus = busy.get(startAt);
    if (busyCpus !== undefined) peakBusy = Math.max(peakBusy ?? 0, busyCpus);
    bars.push({
      startAt, endAt, held, waiting, observed,
      ...(live ? { live: true as const } : {}),
      ...(busyCpus === undefined ? {} : { busyCpus }),
    });
  }
  const capacity = resource.sharing.mode === "counted" ? resource.sharing.capacity : 1;
  const scaleMax = Math.max(capacity, ...bars.map((bar) => Math.max(bar.held + bar.waiting, bar.busyCpus ?? 0)), 1);
  return {
    now, bars, capacity, scaleMax, peakHeld, peakWaiting,
    ...(peakBusy === undefined ? {} : { peakBusy }),
    ...(observedSince > start ? { observedSince } : {}),
  };
}

function busier(a: { held: number; waiting: number }, b: { held: number; waiting: number }): boolean {
  const total = a.held + a.waiting - (b.held + b.waiting);
  return total > 0 || (total === 0 && a.held > b.held);
}
