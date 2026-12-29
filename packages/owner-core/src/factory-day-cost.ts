import type { FactoryPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import {
  effectiveFactoryDailyLimit,
  type FactoryDailyLimit,
  type FactoryDayBudget,
  type FactoryDayCost,
} from "@pwragent/shared/factory-budget";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { defaultFactoryPolicy, parseFactoryPolicy } from "./factory-policy";

const DAY_MS = 86_400_000;
/** The longest a launch turn takes to start after its reservation. */
const LAUNCH_START_MS = 5 * 60_000;

export const factoryUtcDay = (now: number) => Math.floor(now / DAY_MS);
export const factoryUtcDayStart = (now: number) => factoryUtcDay(now) * DAY_MS;

export type FactoryCostThread = { backend: AppServerBackendKind; threadId: string };

export interface FactoryLaunchTurn {
  threadRef: string;
  day: number;
  /** When it was reserved. Rows from older versions have only the day. */
  at?: number;
  /** Its final charge, or the whole reservation while there is none. */
  micros: number;
}

/** Every charge in the launch ledger, whose reservations are durable and claimed once. */
export interface FactoryLaunchCharges {
  usedMicros: number;
  heldMicros: number;
  /** Coding turns, from the day before the first one too. A decision call is not part of its thread's usage. */
  turns: readonly FactoryLaunchTurn[];
}

/** List-price micros of one turn, at the time it started. */
export interface FactoryTurnUsage { at: number; micros: number }

export interface FactoryCostPorts {
  /** Runs that may have started work since `sinceMs`. */
  listRunsUpdatedSince(projectKey: string, sinceMs: number): FactoryRun[];
  readLaunchCharges?(projectKey: string, fromDay: number, toDay: number): FactoryLaunchCharges;
  /** Usage of turns started since `sinceMs`, oldest first, keyed by `factoryThreadKey`. Each usage line counts once. */
  readThreadUsage?(threads: readonly FactoryCostThread[], sinceMs: number): ReadonlyMap<string, readonly FactoryTurnUsage[]>;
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
    ...(run.earlierCosts ?? []).map(({ at, usd, threadRef }) => ({ at, micros: micros(usd), ...(threadRef ? { threadRef } : {}) })),
    ...(run.review.triage?.commitsTable ?? []).map((entry) => ({
      at: entry.reviewedAt, micros: micros(Math.max(0, entry.tier1Usd) + Math.max(0, entry.tier2Usd)),
    })).filter((entry) => entry.micros > 0),
  ];
}

/**
 * What the launch ledger already holds for one thread's turns. A charge pays
 * only for turns that start after it: work that came first is not in its
 * amount. It pays for them on its own day, and for a turn that starts within
 * minutes of it on the next.
 */
function launchCredit(turns: readonly FactoryLaunchTurn[]) {
  const credits = turns.map(({ day, at, micros: left }) => {
    // Some providers report a turn's start in whole seconds, which reads as just before its reservation.
    const from = at === undefined ? day * DAY_MS : Math.floor(at / 1_000) * 1_000;
    const nextDay = (day + 1) * DAY_MS;
    return { from, until: Math.max(nextDay - 1, (at ?? nextDay) + LAUNCH_START_MS), left };
  }).sort((a, b) => a.until - b.until);
  /** Returns the part of `usage` that no charge covers. */
  return ({ at, micros: usage }: FactoryTurnUsage): number => {
    let rest = usage;
    for (const credit of credits) {
      if (at < credit.from || at > credit.until) continue;
      const paid = Math.min(rest, credit.left);
      credit.left -= paid;
      rest -= paid;
    }
    return rest;
  };
}

/**
 * Autopilot's list-price cost since `sinceMs`. Each thread counts once however
 * many runs share it, less what the launch ledger holds for its turns. A
 * thread's own usage wins over the costs its runs report for it: the usage
 * already has every retry, once, at the time each turn started.
 */
function autopilotMicros(
  runs: readonly FactoryRun[],
  sinceMs: number,
  usage: ReadonlyMap<string, readonly FactoryTurnUsage[]>,
  launchTurns: readonly FactoryLaunchTurn[],
  untilMs = Infinity,
): number {
  const costs = new Map([...new Set(runs.flatMap(factoryRunThreadRefs).map(keyOf))]
    .map((key): [string, FactoryTurnUsage[]] => [key, [...usage.get(key) ?? []]]));
  // A corrected clock can leave later days' records behind it.
  const counts = ({ at }: { at: number }) => at >= sinceMs && at < untilMs;
  let total = 0;
  for (const { threadRef, ...cost } of runs.flatMap(reportedCosts).sort((a, b) => a.at - b.at)) {
    const key = threadRef && keyOf(threadRef);
    if (!key) total += counts(cost) ? cost.micros : 0;
    else if (!usage.has(key)) {
      let bucket = costs.get(key);
      if (!bucket) {
        bucket = [];
        costs.set(key, bucket);
      }
      bucket.push(cost);
    }
  }
  const turnsByThread = new Map<string, FactoryLaunchTurn[]>();
  for (const turn of launchTurns) {
    const key = keyOf(turn.threadRef);
    let bucket = turnsByThread.get(key);
    if (!bucket) {
      bucket = [];
      turnsByThread.set(key, bucket);
    }
    bucket.push(turn);
  }
  for (const [key, entries] of costs) {
    const uncovered = launchCredit(turnsByThread.get(key) ?? []);
    for (const entry of entries) {
      // An earlier day's turns use up that day's charges first.
      const rest = uncovered(entry);
      if (counts(entry)) total += rest;
    }
  }
  return total;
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
  // A turn can start just after midnight on a run, or a reservation, from just before it.
  const beforeMs = sinceMs - DAY_MS;
  const runs = ports.listRunsUpdatedSince(projectKey, beforeMs);
  const charges = ports.readLaunchCharges?.(projectKey, firstDay, today);
  const threads = new Map(runs.flatMap(factoryRunThreadRefs).flatMap((ref) => {
    const thread = localThread(ref);
    return thread ? [[factoryThreadKey(thread), thread] as const] : [];
  }));
  const usage = threads.size && ports.readThreadUsage
    ? ports.readThreadUsage([...threads.values()], beforeMs)
    : new Map<string, FactoryTurnUsage[]>();
  const held = charges?.heldMicros ?? 0;
  const spent = (charges?.usedMicros ?? 0) - held + autopilotMicros(runs, sinceMs, usage, charges?.turns ?? [], (today + 1) * DAY_MS);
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
    const usd = thread && readThreadUsd ? readThreadUsd(thread) : 0;
    return thread && usd > 0 ? [[factoryThreadKey(thread), [{ at: 0, micros: micros(usd) }]] as const] : [];
  }));
  return dollars(autopilotMicros([run], 0, usage, []));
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
  // A resolved policy can still carry a machine limit that has since been removed.
  const unread = policy.source.found && rawMarkdown === undefined;
  if (!limits.length) limits.push({ source: "default", usd: (unread ? policy : defaultFactoryPolicy(policy.source)).autopilot.dailySpendUsd });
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
