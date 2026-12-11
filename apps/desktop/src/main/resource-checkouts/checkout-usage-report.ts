import { cpus } from "node:os";
import type { CheckoutGrant } from "@pwragent/owner-core/resource-checkout-storage";

/** Cumulative CPU time across every core, as `os.cpus()` reports it. */
export type CpuTimes = { busyMs: number; totalMs: number; cpuCount: number };

export function readCpuTimes(): CpuTimes {
  let busyMs = 0;
  let totalMs = 0;
  const cores = cpus();
  for (const { times } of cores) {
    const busy = times.user + times.nice + times.sys + times.irq;
    busyMs += busy;
    totalMs += busy + times.idle;
  }
  return { busyMs, totalMs, cpuCount: cores.length };
}

/** Busy CPUs over the interval that ends at `at`. */
export type LoadSample = { from: number; at: number; busyCpus: number };

/** A checkout holds at most four hours; keep a little more. */
const LOAD_WINDOW_MS = 4 * 60 * 60 * 1_000 + 10 * 60_000;
/** Samples closer than this are merged into the next one. */
const MIN_SAMPLE_SPACING_MS = 1_000;
const MAX_LOAD_SAMPLES = 16_384;
const MAX_REPORT_ROWS = 10;
const ROW_STEP_MS = 30_000;
const MAX_PENDING_PER_HOLDER = 3;
const MAX_PENDING_AGE_MS = 4 * 60 * 60 * 1_000;

/**
 * Machine-wide CPU load, sampled on the checkout poll. It lives in memory
 * only. The whole machine's load bounds what any one holder used, since
 * every holder's work runs on it.
 */
export class MachineLoadHistory {
  private readonly samples: LoadSample[] = [];
  private last?: { at: number; times: CpuTimes };

  constructor(private readonly read: () => CpuTimes = readCpuTimes) {}

  sample(now: number): void {
    if (this.last && now - this.last.at < MIN_SAMPLE_SPACING_MS) return;
    let times: CpuTimes;
    try {
      times = this.read();
    } catch {
      return;
    }
    const previous = this.last;
    this.last = { at: now, times };
    if (!previous || now <= previous.at) return;
    const total = times.totalMs - previous.times.totalMs;
    const busy = times.busyMs - previous.times.busyMs;
    // A changed core count or a counter reset says nothing about load.
    if (total <= 0 || busy < 0 || times.cpuCount !== previous.times.cpuCount) return;
    this.samples.push({ from: previous.at, at: now, busyCpus: Math.min(1, busy / total) * times.cpuCount });
    const cutoff = now - LOAD_WINDOW_MS;
    let drop = 0;
    while (drop < this.samples.length && this.samples[drop]!.at <= cutoff) drop += 1;
    drop = Math.max(drop, this.samples.length - MAX_LOAD_SAMPLES);
    if (drop) this.samples.splice(0, drop);
  }

  between(from: number, to: number): LoadSample[] {
    return this.samples.filter((sample) => sample.at > from && sample.from < to);
  }

  /**
   * Average busy CPUs in each `bucketMs` bucket, aligned to multiples of it,
   * from the bucket holding `from` to the one holding `to`. Buckets without
   * samples are left out. One pass over the samples and the buckets.
   */
  buckets(from: number, to: number, bucketMs: number): { startAt: number; busyCpus: number }[] {
    const first = Math.floor(from / bucketMs) * bucketMs;
    const count = Math.max(0, Math.floor(to / bucketMs) * bucketMs - first) / bucketMs + 1;
    const weight = new Array<number>(count).fill(0);
    const sum = new Array<number>(count).fill(0);
    for (const sample of this.samples) {
      if (sample.at <= first || sample.from >= first + count * bucketMs) continue;
      for (let index = Math.max(0, Math.floor((sample.from - first) / bucketMs)); index < count; index++) {
        const start = first + index * bucketMs;
        if (start >= sample.at) break;
        const overlap = Math.min(sample.at, start + bucketMs) - Math.max(sample.from, start);
        if (overlap <= 0) continue;
        weight[index] += overlap;
        sum[index] += overlap * sample.busyCpus;
      }
    }
    const buckets: { startAt: number; busyCpus: number }[] = [];
    for (let index = 0; index < count; index++) {
      if (weight[index]) buckets.push({ startAt: first + index * bucketMs, busyCpus: round(sum[index]! / weight[index]!) });
    }
    return buckets;
  }
}

export type MachineLoadSummary = {
  /** Length of each value's interval, from the grant's start. */
  bucketSeconds: number;
  /** Average busy CPUs on the whole machine in each interval; null when unsampled. */
  busyCpus: (number | null)[];
  /** Average over the sampled part of the hold. */
  average: number;
  peak: number;
  /** Share of the hold the samples cover, 0 to 1. */
  coverage: number;
  /**
   * The highest average the whole hold can have had: unsampled time counted
   * as every CPU busy, and a sample that straddles the hold's start or end
   * counted as if its busy time all fell inside the hold.
   */
  maxAverage: number;
};

/**
 * At most ten rows, each a whole number of 30-second steps, so a short hold
 * reads in a line and a long one stays a small table.
 */
export function summarizeMachineLoad(
  samples: readonly LoadSample[], from: number, to: number, capacity: number,
): MachineLoadSummary | undefined {
  const span = to - from;
  if (span <= 0) return undefined;
  const bucketMs = Math.max(1, Math.ceil(span / MAX_REPORT_ROWS / ROW_STEP_MS)) * ROW_STEP_MS;
  const rows = Math.ceil(span / bucketMs);
  const weight = new Array<number>(rows).fill(0);
  const sum = new Array<number>(rows).fill(0);
  let totalWeight = 0;
  let totalSum = 0;
  let upperSum = 0;
  let peak = 0;
  for (const sample of samples) {
    const start = Math.max(sample.from, from);
    const end = Math.min(sample.at, to);
    if (end <= start) continue;
    peak = Math.max(peak, sample.busyCpus);
    upperSum += Math.min(capacity * (end - start), sample.busyCpus * (sample.at - sample.from));
    // Split the sample's interval across the rows it overlaps.
    for (let row = Math.floor((start - from) / bucketMs); row < rows; row++) {
      const rowStart = from + row * bucketMs;
      if (rowStart >= end) break;
      const overlap = Math.min(end, rowStart + bucketMs) - Math.max(start, rowStart);
      if (overlap <= 0) continue;
      weight[row] += overlap;
      sum[row] += overlap * sample.busyCpus;
      totalWeight += overlap;
      totalSum += overlap * sample.busyCpus;
    }
  }
  if (totalWeight === 0) return undefined;
  return {
    bucketSeconds: bucketMs / 1_000,
    busyCpus: weight.map((w, row) => (w ? round(sum[row]! / w) : null)),
    average: round(totalSum / totalWeight),
    peak: round(peak),
    coverage: Math.round((totalWeight / span) * 100) / 100,
    maxAverage: (upperSum + (span - totalWeight) * capacity) / span,
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

export type CheckoutUsageReport = {
  resourceId: string;
  allocationId: string;
  purpose: string;
  units: number;
  capacity: number;
  /** `expired` means the grant reached its deadline without a release. */
  ended: "released" | "expired";
  grantedAt: number;
  endedAt: number;
  heldMs: number;
  /** The duration the request asked for, before any extension. */
  requestedMs: number;
  /** The hold the authority granted, from grant to deadline, extensions included. */
  grantedMs: number;
  /** Load on the whole machine, which includes every other holder's work. */
  machineLoad?: MachineLoadSummary;
  note: string;
};

type TrackedGrant = Pick<CheckoutGrant, "id" | "purpose" | "units" | "grantedAt" | "deadlineAt" | "durationMs"> & { holderKey: string };

/**
 * Notices when a thread's grant on the machine CPU pool ends and keeps a
 * report for that thread until it next calls a checkout tool. A grant this
 * process released was released; one that disappears at or after its
 * deadline expired; one that disappears earlier was released elsewhere.
 */
export class CheckoutEndReports {
  private tracked = new Map<string, TrackedGrant>();
  private readonly released = new Set<string>();
  private readonly pending = new Map<string, CheckoutUsageReport[]>();

  constructor(
    private readonly load: MachineLoadHistory,
    private readonly ownsHolder: (grant: CheckoutGrant) => boolean,
  ) {}

  /** The holder released this allocation; the next observation reports it. */
  markReleased(allocationId: string): void {
    if (this.tracked.has(allocationId)) this.released.add(allocationId);
  }

  observe(resourceId: string, capacity: number, grants: readonly CheckoutGrant[], now: number): void {
    const current = new Map<string, TrackedGrant>();
    for (const grant of grants) {
      if (!this.ownsHolder(grant)) continue;
      current.set(grant.id, {
        id: grant.id, purpose: grant.purpose, units: grant.units, grantedAt: grant.grantedAt,
        deadlineAt: grant.deadlineAt, durationMs: grant.durationMs, holderKey: grant.actor.key,
      });
    }
    // Record what ended oldest first, so pending reports stay in end order.
    const ended = [...this.tracked.values()].filter(({ id }) => !current.has(id))
      .map((grant) => ({ grant, released: this.released.has(grant.id) }))
      .map((entry) => ({ ...entry, endedAt: entry.released ? now : Math.min(now, entry.grant.deadlineAt) }))
      .sort((a, b) => a.endedAt - b.endedAt || a.grant.grantedAt - b.grant.grantedAt || (a.grant.id < b.grant.id ? -1 : 1));
    for (const { grant, released } of ended) this.record(resourceId, capacity, grant, now, released);
    for (const id of this.released) if (!current.has(id)) this.released.delete(id);
    this.tracked = current;
    for (const [holder, reports] of this.pending) {
      const fresh = reports.filter((report) => now - report.endedAt <= MAX_PENDING_AGE_MS);
      if (fresh.length) this.pending.set(holder, fresh);
      else this.pending.delete(holder);
    }
  }

  /** Whether this holder has a grant whose end the next observation could report. */
  tracks(holderKey: string): boolean {
    for (const grant of this.tracked.values()) if (grant.holderKey === holderKey) return true;
    return false;
  }

  /**
   * Reports for a holder's ended grants, oldest first. `consume` clears them,
   * so each is delivered once; without it they stay pending.
   */
  take(holderKey: string, consume = true): CheckoutUsageReport[] {
    const reports = this.pending.get(holderKey) ?? [];
    if (consume) this.pending.delete(holderKey);
    return reports.slice();
  }

  private record(resourceId: string, capacity: number, grant: TrackedGrant, now: number, released: boolean): void {
    const expired = !released && now >= grant.deadlineAt;
    const endedAt = Math.min(now, grant.deadlineAt);
    const heldMs = Math.max(0, endedAt - grant.grantedAt);
    const machineLoad = summarizeMachineLoad(this.load.between(grant.grantedAt, endedAt), grant.grantedAt, endedAt, capacity);
    const grantedMs = grant.deadlineAt - grant.grantedAt;
    const report: CheckoutUsageReport = {
      resourceId, allocationId: grant.id, purpose: grant.purpose, units: grant.units, capacity,
      ended: expired ? "expired" : "released", grantedAt: grant.grantedAt, endedAt, heldMs, requestedMs: grant.durationMs, grantedMs,
      ...(machineLoad ? { machineLoad } : {}),
      note: describeCheckoutEnd({ expired, heldMs, requestedMs: grant.durationMs, grantedMs, units: grant.units, capacity, load: machineLoad }),
    };
    const reports = this.pending.get(grant.holderKey) ?? [];
    reports.push(report);
    this.pending.set(grant.holderKey, reports.slice(-MAX_PENDING_PER_HOLDER));
  }
}

export function describeCheckoutEnd({ expired, heldMs, requestedMs, grantedMs, units, capacity, load }: {
  expired: boolean; heldMs: number; requestedMs: number; grantedMs: number; units: number; capacity: number; load?: MachineLoadSummary;
}): string {
  const extended = grantedMs > requestedMs;
  const asked = extended ? `${minutes(requestedMs)} requested, extended to ${minutes(grantedMs)}` : `${minutes(requestedMs)} requested`;
  const parts = [expired
    ? `Expired after ${minutes(heldMs)} (${asked}) without a release.`
    : `Released after ${minutes(heldMs)} (${asked}).`];
  if (load) {
    parts.push(`The whole machine averaged ${load.average} busy CPUs of ${capacity} (peak ${load.peak}) while this thread held ${units}.`);
    if (load.coverage < 0.95) parts.push(`Load was sampled for ${Math.round(load.coverage * 100)}% of the hold.`);
  }
  // Machine load includes this thread's work, so a low bound on the whole
  // hold bounds what the thread used.
  const idle = load !== undefined && load.maxAverage < units / 2;
  if (idle) parts.push(`This thread used fewer than half of the ${units} it held.`);
  const last = load?.busyCpus.findLast((value) => value !== null);
  if (expired && last !== undefined && last !== null && last >= units) {
    parts.push("The machine was still busy at the deadline. If the command was still running, ask for a longer expectedDurationMs next time, or extend before the deadline.");
  } else if (expired || idle) {
    parts.push("Next time, request when the command is ready to run, size the hold to the run plus a minute or two for a fix and rerun, and release when it exits.");
  }
  return parts.join(" ");
}

function minutes(ms: number): string {
  if (ms < 90_000) return `${Math.max(1, Math.round(ms / 1_000))}s`;
  return `${Math.round(ms / 60_000)}m`;
}
