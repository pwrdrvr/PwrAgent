import type { FactoryPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import {
  effectiveFactoryDailyLimit,
  type FactoryDailyLimit,
  type FactoryDayBudget,
  type FactoryDayCost,
} from "@pwragent/shared/factory-budget";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { parseFactoryPolicy } from "./factory-policy";

const DAY_MS = 86_400_000;
/** The longest a launch turn takes to start after its reservation. */
const LAUNCH_START_MS = 5 * 60_000;

export const factoryUtcDay = (now: number) => Math.floor(now / DAY_MS);
export const factoryUtcDayStart = (now: number) => factoryUtcDay(now) * DAY_MS;

export type FactoryCostThread = { backend: AppServerBackendKind; threadId: string };

/** Every charge in the launch ledger, whose reservations are durable and claimed once. */
export interface FactoryLaunchCharges {
  usedMicros: number;
  heldMicros: number;
  /** Coding turns only, by thread URL. A decision call is not part of its thread's usage. */
  turnMicrosByThread: ReadonlyMap<string, number>;
}

export interface FactoryCostPorts {
  /** Runs that may have started work since `sinceMs`. */
  listRunsUpdatedSince(projectKey: string, sinceMs: number): FactoryRun[];
  readLaunchCharges?(projectKey: string, fromDay: number, toDay: number): FactoryLaunchCharges;
  /** List-price micros of turns started since `sinceMs`, keyed by `factoryThreadKey`. Each usage line counts once. */
  readThreadUsageMicros?(threads: readonly FactoryCostThread[], sinceMs: number): ReadonlyMap<string, number>;
}

export function factoryThreadKey({ backend, threadId }: FactoryCostThread): string {
  return `${backend}:${threadId}`;
}

/** Undefined for another machine's thread, whose usage is not in this profile. */
function localThread(ref: string): FactoryCostThread | undefined {
  const parsed = parseThreadUrl(ref);
  if (!parsed?.threadId || parsed.instanceId || parsed.profile) return undefined;
  return { backend: parsed.backend ?? "codex", threadId: parsed.threadId };
}

const keyOf = (ref: string) => {
  const thread = localThread(ref);
  return thread ? factoryThreadKey(thread) : ref;
};

const micros = (usd: number) => Math.round(usd * 1_000_000);
const dollars = (value: number) => value / 1_000_000;

/** Threads that Factory started for a run. A linked thread is an operator's own and is not one of these. */
export function factoryRunThreadRefs({ threads, replacedThreadRefs = [] }: FactoryRun): string[] {
  return [...new Set([threads.spec, threads.builder, threads.verifier, threads.reviewer, threads.steward, ...replacedThreadRefs]
    .filter((ref): ref is string => Boolean(ref)))];
}

/** Costs a run recorded with a time. `run.spendUsd` has none, and older versions wrote whole-thread totals into it. */
function reportedCosts(run: FactoryRun): { at: number; micros: number; threadRef?: string }[] {
  return [
    ...run.steps.filter((step) => (step.spendUsd ?? 0) > 0).map((step) => ({
      at: step.completedAt ?? step.startedAt, micros: micros(step.spendUsd!),
      ...(step.threadRef ? { threadRef: step.threadRef } : {}),
    })),
    ...(run.review.triage?.commitsTable ?? []).map((entry) => ({
      at: entry.reviewedAt, micros: micros(Math.max(0, entry.tier1Usd) + Math.max(0, entry.tier2Usd)),
    })).filter((entry) => entry.micros > 0),
  ];
}

export function factoryRunHasReportedCost(run: FactoryRun): boolean {
  return reportedCosts(run).length > 0;
}

/**
 * Autopilot's list-price cost since `sinceMs`. Each thread counts once however
 * many runs share it. A verifier can also report its own turn's cost, and the
 * launch ledger can already hold a turn on the same thread, so a thread costs
 * the larger of its usage and its reports, less what the ledger holds for it.
 */
function autopilotMicros(
  runs: readonly FactoryRun[],
  sinceMs: number,
  usage: ReadonlyMap<string, number>,
  charged: ReadonlyMap<string, number>,
): number {
  const threads = new Set(runs.flatMap(factoryRunThreadRefs).map(keyOf));
  const reported = new Map<string, number>();
  let total = 0;
  for (const cost of runs.flatMap(reportedCosts)) {
    if (cost.at < sinceMs) continue;
    if (!cost.threadRef) {
      total += cost.micros;
      continue;
    }
    const key = keyOf(cost.threadRef);
    threads.add(key);
    reported.set(key, (reported.get(key) ?? 0) + cost.micros);
  }
  for (const key of threads) {
    total += Math.max(0, Math.max(usage.get(key) ?? 0, reported.get(key) ?? 0) - (charged.get(key) ?? 0));
  }
  return total;
}

function turnMicrosByKey(charges: FactoryLaunchCharges | undefined): Map<string, number> {
  const totals = new Map<string, number>();
  for (const [ref, value] of charges?.turnMicrosByThread ?? []) totals.set(keyOf(ref), (totals.get(keyOf(ref)) ?? 0) + value);
  return totals;
}

/**
 * Factory's cost for one project over the last `days` UTC days, today included.
 * Every cap, readback and view reads this. It is derived from dated records on
 * each read, so a reimport, retry, merge or restart cannot add to it.
 */
export function readFactoryCost(ports: FactoryCostPorts, projectKey: string, now: number, days = 1): FactoryDayCost {
  const today = factoryUtcDay(now);
  const firstDay = today - days + 1;
  const sinceMs = firstDay * DAY_MS;
  // A turn can start just after midnight on a run last updated just before it. The dated usage decides the day.
  const runs = ports.listRunsUpdatedSince(projectKey, sinceMs - DAY_MS);
  const charges = ports.readLaunchCharges?.(projectKey, firstDay, today);
  const charged = turnMicrosByKey(charges);
  const threads = new Map(runs.flatMap(factoryRunThreadRefs).flatMap((ref) => {
    const thread = localThread(ref);
    return thread ? [[factoryThreadKey(thread), thread] as const] : [];
  }));
  const usage = threads.size && ports.readThreadUsageMicros
    ? ports.readThreadUsageMicros([...threads.values()], sinceMs)
    : new Map<string, number>();
  // A turn reserved before midnight belongs to that day, even when it starts moments after.
  const reservedBefore = usage.size ? turnMicrosByKey(ports.readLaunchCharges?.(projectKey, firstDay - 1, firstDay - 1)) : new Map<string, number>();
  const crossing = [...threads].filter(([key]) => reservedBefore.has(key) && usage.has(key));
  if (crossing.length) {
    const later = ports.readThreadUsageMicros!(crossing.map(([, thread]) => thread), sinceMs + LAUNCH_START_MS);
    for (const [key] of crossing) {
      const early = usage.get(key)! - (later.get(key) ?? 0);
      charged.set(key, (charged.get(key) ?? 0) + Math.min(early, reservedBefore.get(key)!));
    }
  }
  const held = charges?.heldMicros ?? 0;
  const spent = (charges?.usedMicros ?? 0) - held + autopilotMicros(runs, sinceMs, usage, charged);
  return {
    day: new Date(now).toISOString().slice(0, 10),
    spentUsd: dollars(spent),
    heldUsd: dollars(held),
    usedUsd: dollars(spent + held),
  };
}

/** A run's own Factory cost over its lifetime, for its row and drawer. No cap reads it. */
export function factoryRunCostUsd(run: FactoryRun, readThreadUsd?: (thread: FactoryCostThread) => number): number {
  const usage = new Map(factoryRunThreadRefs(run).flatMap((ref) => {
    const thread = localThread(ref);
    return thread && readThreadUsd ? [[factoryThreadKey(thread), micros(readThreadUsd(thread))] as const] : [];
  }));
  return dollars(autopilotMicros([run], 0, usage, new Map()));
}

/** List price of an operator's linked thread over its whole life. Undefined when Factory started that thread. */
export function factoryLinkedThread(run: FactoryRun): FactoryCostThread | undefined {
  const ref = run.linkedThread?.threadRef;
  if (!ref || factoryRunThreadRefs(run).some((own) => keyOf(own) === keyOf(ref))) return undefined;
  return localThread(ref);
}

/** Limits that apply before the amount in Project setup. The resolved policy has already merged them. */
export function factoryPolicyDailyLimits(
  policy: FactoryPolicy, localUsd: number | undefined, fleetUsd: number | undefined,
): (FactoryDailyLimit & { source: Exclude<FactoryDailyLimit["source"], "setup"> })[] {
  const { rawMarkdown } = policy.source;
  const repositoryUsd = rawMarkdown === undefined ? Infinity
    : parseFactoryPolicy(rawMarkdown, policy.source, { dailySpendUsd: Infinity }).policy.autopilot.dailySpendUsd;
  const limits: ReturnType<typeof factoryPolicyDailyLimits> = [
    ...Number.isFinite(repositoryUsd) ? [{ source: "repository" as const, usd: repositoryUsd }] : [],
    ...localUsd !== undefined ? [{ source: "machine" as const, usd: localUsd }] : [],
  ];
  if (!limits.length) limits.push({ source: "default", usd: policy.autopilot.dailySpendUsd });
  if (fleetUsd !== undefined) limits.push({ source: "fleet", usd: fleetUsd });
  return limits;
}

export function factoryDayBudget(cost: FactoryDayCost, limits: readonly FactoryDailyLimit[]): FactoryDayBudget {
  const limitUsd = effectiveFactoryDailyLimit(limits)?.usd ?? 0;
  return {
    ...cost, limitUsd, limits: [...limits],
    remainingUsd: Math.max(0, dollars(micros(limitUsd) - micros(cost.usedUsd))),
  };
}
