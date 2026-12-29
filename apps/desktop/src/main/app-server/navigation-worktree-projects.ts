import path from "node:path";
import type { DirectoryOverlayState, NavigationDirectoryGitStatus, NavigationDirectorySummary, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { applyNavigationDirectoryOverlay, canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { navigationDirectoryRepositoryRevision, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { readSeparateGitProjectCheckout, resolveWorktreeRepositoryDirectory } from "../git-info/worktree-store";
import { reconcileWindowsDirectoryAliases } from "./navigation-windows-directory-aliases";

const PROJECT_PROBE_BATCH_SIZE = 16;

type WorktreeProjectOptions = {
  signal?: AbortSignal;
  directoryOverlays?: Record<string, DirectoryOverlayState>;
  gitStatusByKey?: Record<string, { gitStatus?: NavigationDirectoryGitStatus; gitStatusFetchedAt?: number } | undefined>;
};
type WorktreeProjects = Pick<NavigationQueryIndex, "directories" | "worktreeProjectAliases" | "worktreeRepositorySources">;

export async function resolveNavigationWorktreeProjects(
  directories: NavigationDirectorySummary[],
  options: WorktreeProjectOptions & { threads: readonly NavigationThreadSummary[] },
): Promise<WorktreeProjects & Pick<NavigationQueryIndex, "directoryCaseAliases">> {
  const projects = await resolveGitWorktreeProjects(directories, options);
  const reconciled = await reconcileWindowsDirectoryAliases(projects.directories, options.threads, options.signal);
  if (!reconciled.directoryCaseAliases) return projects;

  const worktreeProjectAliases = { ...projects.worktreeProjectAliases };
  const worktreeRepositorySources = { ...projects.worktreeRepositorySources };
  for (const [preferred, aliases] of Object.entries(reconciled.directoryCaseAliases)) {
    for (const alias of aliases) {
      const worktrees = worktreeProjectAliases[alias];
      if (worktrees) {
        worktreeProjectAliases[preferred] = [...(worktreeProjectAliases[preferred] ?? []), ...worktrees];
        delete worktreeProjectAliases[alias];
      }
      delete worktreeRepositorySources[alias];
    }
  }
  return { ...reconciled, worktreeProjectAliases, worktreeRepositorySources };
}

/**
 * Older registrations and provider rows can name a worktree as a project.
 * Project membership follows Git ownership. Keep workspace paths and saved
 * launchpads intact, and use the primary checkout's launchpad for new work.
 */
async function resolveGitWorktreeProjects(
  directories: NavigationDirectorySummary[],
  options: WorktreeProjectOptions,
): Promise<WorktreeProjects> {
  const { signal } = options;
  const candidates = directories.filter((directory) => directory.kind === "directory"
    && !directory.localAvailability && directory.path && path.isAbsolute(directory.path));
  const worktreeParents = new Map<string, string>();
  const separatePrimaries = new Map<string, string | null>();
  const separateWorktrees = new Map<string, string>();
  for (let start = 0; start < candidates.length; start += PROJECT_PROBE_BATCH_SIZE) {
    signal?.throwIfAborted();
    await Promise.all(candidates.slice(start, start + PROJECT_PROBE_BATCH_SIZE).map(async (directory) => {
      const owner = await resolveWorktreeRepositoryDirectory(directory.path!, { rootOnly: true });
      if (owner && owner.path !== canonicalizeNavigationPath(directory.path!)) {
        worktreeParents.set(directory.key, owner.path);
        return;
      }
      // A standalone Git admin directory does not name the primary checkout.
      // Both ends must be verified at roots in this owner's inventory.
      const checkoutPath = directory.path!;
      const separate = await readSeparateGitProjectCheckout(checkoutPath);
      if (!separate) return;
      if (separate.primary) {
        const primaryPath = canonicalizeNavigationPath(checkoutPath);
        const previous = separatePrimaries.get(separate.commonDirectory);
        separatePrimaries.set(separate.commonDirectory, previous === undefined || previous === primaryPath ? primaryPath : null);
      } else {
        separateWorktrees.set(directory.key, separate.commonDirectory);
      }
    }));
  }
  signal?.throwIfAborted();
  for (const [key, commonDirectory] of separateWorktrees) {
    const primary = separatePrimaries.get(commonDirectory);
    if (primary) worktreeParents.set(key, primary);
  }
  if (!worktreeParents.size) return { directories };

  const projects = new Map(directories.filter((directory) => !worktreeParents.has(directory.key))
    .map((directory) => [directory.key, directory]));
  const groupedProjectKeys = new Map<string, string>();
  const mergedProjects = new Map<string, { summary: NavigationDirectorySummary; members: Set<string> }>();
  const aliases = new Map<string, string[]>();
  let repositorySources: NavigationQueryIndex["worktreeRepositorySources"];
  for (const project of projects.values()) {
    for (const checkout of project.checkoutPaths ?? []) groupedProjectKeys.set(checkout, project.key);
  }
  for (const worktree of candidates) {
    const parentPath = worktreeParents.get(worktree.key);
    if (!parentPath) continue;
    const key = groupedProjectKeys.get(parentPath) ?? `directory:${parentPath}`;
    let merged = mergedProjects.get(key);
    if (!merged) {
      const existing = projects.get(key);
      // Hidden draft and settings records are still addressable by composer
      // history, but only a registration or a thread can create a project row.
      if (!existing && !worktree.threadKeys.length && worktree.launchpad?.registeredAt == null) continue;
      const summary: NavigationDirectorySummary = existing ? { ...existing } : {
        key, kind: "directory", path: parentPath, label: path.posix.basename(parentPath) || parentPath,
        threadKeys: [], needsAttentionCount: 0,
        gitStatus: options.gitStatusByKey?.[key]?.gitStatus,
        gitStatusFetchedAt: options.gitStatusByKey?.[key]?.gitStatusFetchedAt,
        repositoryKey: worktree.gitStatus?.originRepository ?? worktree.repositoryKey,
        repositoryKeys: worktree.gitStatus?.remoteRepositories ?? worktree.repositoryKeys,
      };
      if (!existing) {
        applyNavigationDirectoryOverlay(summary, options.directoryOverlays?.[key]);
        repositorySources ??= {};
        repositorySources[key] = { key: worktree.key, repositoryRevision: navigationDirectoryRepositoryRevision(worktree.gitStatus) };
      }
      merged = { summary, members: new Set(summary.threadKeys) };
      mergedProjects.set(key, merged);
      projects.set(key, summary);
    }
    const keys = aliases.get(key);
    if (keys) keys.push(worktree.key);
    else aliases.set(key, [worktree.key]);
    for (const member of worktree.threadKeys) merged.members.add(member);
    merged.summary.needsAttentionCount += worktree.needsAttentionCount;
    merged.summary.latestUpdatedAt = Math.max(merged.summary.latestUpdatedAt ?? 0, worktree.latestUpdatedAt ?? 0);
  }
  for (const { summary, members } of mergedProjects.values()) summary.threadKeys = [...members];
  return {
    directories: [...projects.values()].sort((left, right) => left.label.localeCompare(right.label)),
    ...(aliases.size ? { worktreeProjectAliases: Object.fromEntries(aliases) } : {}),
    ...(repositorySources ? { worktreeRepositorySources: repositorySources } : {}),
  };
}
