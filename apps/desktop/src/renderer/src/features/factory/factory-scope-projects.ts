import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";

/**
 * One untracked repository in the Factory project picker. The sidebar lists
 * every checkout as its own directory, so a repository with a primary clone
 * and several worktrees arrives as several projects with the same label.
 */
export interface FactoryScopeRepositoryGroup {
  /**
   * The checkout that tracking registers: a clone over a linked worktree, then
   * the shortest path, so a worktree that is later archived is not the one tracked.
   */
  project: FactoryProjectOption;
  checkoutCount: number;
}

export interface FactoryScopeProjectPartition {
  tracked: FactoryProjectOption[];
  /** One row per repository that no tracked project already covers. */
  untrackedRepositories: FactoryScopeRepositoryGroup[];
  /** One row per repository without a GitHub origin. */
  untrackable: FactoryProjectOption[];
}

/** The repository a checkout belongs to; a project without one stands alone. */
export function factoryProjectRepositoryIdentity(project: FactoryProjectOption): string {
  if (project.repositoryKey) return project.repositoryKey.toLowerCase();
  if (project.origin) {
    return `github.com/${project.origin.owner}/${project.origin.repository}`.toLowerCase();
  }
  return project.key;
}

function isPreferredCheckout(candidate: FactoryProjectOption, current: FactoryProjectOption): boolean {
  if (Boolean(candidate.linkedWorktree) !== Boolean(current.linkedWorktree)) return !candidate.linkedWorktree;
  if (candidate.path.length !== current.path.length) return candidate.path.length < current.path.length;
  if (candidate.path !== current.path) return candidate.path < current.path;
  return candidate.key < current.key;
}

export function partitionFactoryScopeProjects(
  projects: readonly FactoryProjectOption[],
): FactoryScopeProjectPartition {
  const tracked: FactoryProjectOption[] = [];
  const untrackedCheckouts: FactoryProjectOption[] = [];
  const untrackable = new Map<string, FactoryProjectOption>();
  for (const project of projects) {
    const isTracked = project.tracked ?? !project.requiresRegistration;
    if (isTracked) {
      tracked.push(project);
    } else if (project.origin || project.tracked === undefined) {
      untrackedCheckouts.push(project);
    } else {
      const identity = factoryProjectRepositoryIdentity(project);
      const current = untrackable.get(identity);
      if (!current || isPreferredCheckout(project, current)) untrackable.set(identity, project);
    }
  }

  // Another checkout of a tracked repository would read the same pull
  // requests again, so it is not offered for tracking.
  const trackedRepositories = new Set(tracked.map(factoryProjectRepositoryIdentity));
  const groups = new Map<string, FactoryScopeRepositoryGroup>();
  for (const project of untrackedCheckouts) {
    const identity = factoryProjectRepositoryIdentity(project);
    if (trackedRepositories.has(identity)) continue;
    const group = groups.get(identity);
    if (!group) {
      groups.set(identity, { project, checkoutCount: 1 });
      continue;
    }
    group.checkoutCount += 1;
    if (isPreferredCheckout(project, group.project)) group.project = project;
  }

  return { tracked, untrackedRepositories: [...groups.values()], untrackable: [...untrackable.values()] };
}

/** The last two folders of a checkout path, enough to tell same-named checkouts apart. */
export function factoryCheckoutPathHint(checkoutPath: string): string {
  const segments = checkoutPath.split(/[\\/]+/).filter(Boolean);
  return segments.slice(-2).join("/");
}
