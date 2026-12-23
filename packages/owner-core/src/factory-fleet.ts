import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryFleetEnrollment,
  FactoryFleetRecord,
  FactoryFleetWorkflow,
} from "@pwragent/shared/factory-fleet";
import type { FactorySetupBlocker, FactorySetupGrant } from "@pwragent/shared/setup-proposal";

/** Total order, so every machine settles on the same workflow whatever order updates arrive in. */
export function compareFactoryFleetWorkflows(a: FactoryFleetWorkflow, b: FactoryFleetWorkflow): number {
  return a.revision - b.revision
    || a.updatedAt - b.updatedAt
    || compareText(a.updatedByInstanceId, b.updatedByInstanceId)
    || compareText(
      JSON.stringify([a.members, a.grants, a.dailyBudgetUsd]),
      JSON.stringify([b.members, b.grants, b.dailyBudgetUsd]),
    );
}

export function newestFactoryFleetWorkflow(
  candidates: readonly (FactoryFleetWorkflow | undefined)[],
): FactoryFleetWorkflow | undefined {
  return candidates.reduce((best, next) => (
    next && (!best || compareFactoryFleetWorkflows(next, best) > 0) ? next : best
  ), undefined);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** What an owner lets a manager put in force, and what stays with its operator. */
export function splitFactoryFleetGrants(
  wanted: readonly FactorySetupGrant[],
  enrollment: FactoryFleetEnrollment | undefined,
): { allowed: FactorySetupGrant[]; withheld: FactorySetupBlocker[] } {
  const allowed: FactorySetupGrant[] = [];
  const withheld: FactorySetupBlocker[] = [];
  for (const grant of new Set(wanted)) {
    if (enrollment?.grants.includes(grant)) allowed.push(grant);
    else withheld.push({ grant, reason: "This machine's operator has not allowed managers to set this." });
  }
  return { allowed, withheld };
}

/** The instances that share this project, matched by its checkout or its repository. */
export function factoryFleetMembers(
  fleet: Readonly<Record<string, FactoryFleetRecord>> | undefined,
  project: { projectKey: string; repositoryKey?: string },
): string[] {
  return Object.values(fleet ?? {}).flatMap(({ workflow, ownerProjectKey }) => (
    ownerProjectKey === project.projectKey || workflow.repositoryKey === project.repositoryKey ? workflow.members : []
  ));
}

export function isFactoryFleetProject(
  fleet: Readonly<Record<string, FactoryFleetRecord>> | undefined,
  project: { projectKey: string; repositoryKey?: string },
): boolean {
  return factoryFleetMembers(fleet, project).length > 0;
}

/** Also true for another checkout of a shared repository, whichever forge hosts it. */
export async function isSharedFactoryProject(
  fleet: Readonly<Record<string, FactoryFleetRecord>> | undefined,
  projectKey: string,
  resolveRepositoryKey: (projectKey: string) => Promise<string | undefined>,
): Promise<boolean> {
  if (!fleet || Object.keys(fleet).length === 0) return false;
  if (isFactoryFleetProject(fleet, { projectKey })) return true;
  const repositoryKey = await resolveRepositoryKey(projectKey);
  return repositoryKey !== undefined && isFactoryFleetProject(fleet, { projectKey, repositoryKey });
}

/**
 * External work in a shared project always needs a Contained Outpost. Neither
 * the profile nor `.pwragent/FACTORY.md` can turn this off.
 */
export function requireSharedProjectIsolation(policy: FactoryPolicy): FactoryPolicy {
  return {
    ...policy,
    placement: { ...policy.placement, requireOutpostForExternalPrs: true },
    repoPlacement: { ...policy.repoPlacement, requireOutpostForExternalPrs: true },
    sharedProjectIsolation: true,
  };
}

/**
 * The daily ceiling fleet management puts on one local checkout. Undefined when
 * the repository is not managed here.
 *
 * Nothing is spent until the coordinator gives a share. A second checkout of a
 * managed repository gets nothing, since only one of them reports its spending.
 */
export function factoryFleetSpendLimit(
  state: {
    fleet?: Readonly<Record<string, FactoryFleetRecord>>;
    enrollment?: FactoryFleetEnrollment;
  },
  project: { projectKey: string; repositoryKey?: string },
  localInstanceId: string,
): number | undefined {
  let limit: number | undefined;
  for (const { workflow, ownerProjectKey, share } of Object.values(state.fleet ?? {})) {
    if (!ownerProjectKey) continue;
    // A changed or unreadable remote must not lift the limit.
    const isOwner = ownerProjectKey === project.projectKey;
    if (!isOwner && workflow.repositoryKey !== project.repositoryKey) continue;
    const allowed = isOwner && workflow.members.includes(localInstanceId)
      ? Math.max(0, Math.min(workflow.dailyBudgetUsd, share?.usd ?? 0, state.enrollment?.dailySpendUsd ?? 0))
      : 0;
    limit = Math.min(limit ?? Infinity, allowed);
  }
  return limit;
}

export interface FactoryBudgetHost {
  instanceId: string;
  /** True when the machine can and may spend on this project now. */
  eligible: boolean;
  /** True when it answered this coordinator during this round. */
  confirmed: boolean;
  /** Largest share that may be in force there: confirmed, or sent without an answer. */
  heldUsd: number;
  usedUsd: number;
}

export interface FactoryBudgetChange {
  instanceId: string;
  usd: number;
  direction: "lower" | "raise";
}

const cents = (usd: number): number => Math.floor(usd * 100 + 1e-6);

/**
 * Plans the next safe share changes for one project's daily ceiling.
 *
 * A share counts against the ceiling until its machine confirms a smaller one,
 * and money already spent counts for the day. So the machines can never spend
 * more than the ceiling together, even when one is offline or a reply is lost.
 *
 * A machine that already spent more than an equal part keeps only what it
 * spent, and the others divide the rest.
 */
export function planFactoryBudgetShares(
  budgetUsd: number,
  hosts: readonly FactoryBudgetHost[],
): FactoryBudgetChange[] {
  const budget = cents(budgetUsd);
  const ordered = [...hosts].sort((a, b) => compareText(a.instanceId, b.instanceId));
  const spent = (host: FactoryBudgetHost): number => Math.ceil(host.usedUsd * 100 - 1e-6);
  const reserved = new Map(ordered.map((host) => [host.instanceId, Math.max(cents(host.heldUsd), spent(host))]));
  // An unreachable machine keeps what it may already hold. The rest is divided.
  const reachable = ordered.filter((host) => host.confirmed);
  const sharers = reachable.filter((host) => host.eligible);
  const fixed = ordered.filter((host) => !sharers.includes(host))
    .reduce((sum, host) => sum + (host.confirmed ? spent(host) : reserved.get(host.instanceId)!), 0);
  let each = 0;
  let left = budget - fixed;
  const bySpending = sharers.map(spent).sort((a, b) => b - a);
  for (const [index, used] of bySpending.entries()) {
    each = Math.floor(Math.max(0, left) / (bySpending.length - index));
    if (used <= each) break;
    left -= used;
    each = 0;
  }
  const changes: FactoryBudgetChange[] = [];
  for (const host of reachable) {
    const target = host.eligible ? Math.max(each, spent(host)) : 0;
    if (target < cents(host.heldUsd)) {
      changes.push({ instanceId: host.instanceId, usd: target / 100, direction: "lower" });
    }
  }
  // Raise only from what is free now. Later rounds use what the lowered machines give back.
  let free = budget - [...reserved.values()].reduce((sum, value) => sum + value, 0);
  for (const host of sharers) {
    const held = cents(host.heldUsd);
    if (each <= held) continue;
    const current = reserved.get(host.instanceId)!;
    const usd = Math.min(each, current + Math.max(0, free));
    if (usd <= held) continue;
    free -= Math.max(0, usd - current);
    changes.push({ instanceId: host.instanceId, usd: usd / 100, direction: "raise" });
  }
  return changes;
}
