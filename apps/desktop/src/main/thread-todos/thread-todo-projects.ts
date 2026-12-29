import type { DirectorySummaryKind } from "@pwragent/shared/contracts/navigation";
import type { LinkedDirectorySummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ProjectRepositoryIdentity } from "@pwragent/shared/federation-project-match";
import { isThreadTodoScratch, type ThreadTodo, type ThreadTodoProject } from "@pwragent/shared/contracts/thread-todos";
import { canonicalizeNavigationPath, classifyDirectory, navigationPathIdentity } from "@pwragent/shared/directory-navigation";
import { findPeerCounterpartDirectory } from "@pwragent/shared/federation-project-match";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";

/** One row of the Directories lens, as the directory-index query lists it. */
export type ThreadTodoProjectCandidate = ProjectRepositoryIdentity & {
  key: string;
  label: string;
  kind: DirectorySummaryKind;
  path?: string;
  /** Listed only because a thread names it: no checkout to start in. */
  localAvailability?: "unconfigured";
};

export function findExactThreadTodoProject<T extends ThreadTodoProjectCandidate>(
  candidates: readonly T[],
  key: string,
): (T & { path: string }) | undefined {
  return candidates.find((candidate): candidate is T & { path: string } =>
    candidate.key === key && (candidate.kind === "directory" || candidate.kind === "workspace")
    && candidate.localAvailability !== "unconfigured" && Boolean(candidate.path));
}

export type ThreadTodoProjectMatch =
  | { ok: true; project: ThreadTodoProject }
  | { ok: false; message: string };

const MAX_LISTED_PROJECTS = 20;

export function projectRepositoryFields(source: ProjectRepositoryIdentity | undefined): ProjectRepositoryIdentity {
  if (!source) return {};
  const repositoryKey = normalizeCanonicalRepositoryKey(source.repositoryKey);
  const keys = new Set<string>();
  for (const key of source.repositoryKeys ?? []) {
    const normalized = normalizeCanonicalRepositoryKey(key);
    if (normalized) keys.add(normalized);
  }
  return {
    ...(repositoryKey ? { repositoryKey } : {}),
    ...(keys.size > 0 ? { repositoryKeys: [...keys] } : {}),
  };
}

/** Exact pins follow the reviewed origin, even when a fork shares an upstream. */
export function pinnedRepositoryChanged(
  saved: ProjectRepositoryIdentity, current: ProjectRepositoryIdentity, requireMatch = false,
): boolean {
  const before = projectRepositoryFields(saved);
  const after = projectRepositoryFields(current);
  if (before.repositoryKey && after.repositoryKey) return before.repositoryKey !== after.repositoryKey;
  const previous = new Set(before.repositoryKey ? [before.repositoryKey] : before.repositoryKeys);
  const next = after.repositoryKey ? [after.repositoryKey] : after.repositoryKeys ?? [];
  return previous.size > 0 && (requireMatch || next.length > 0) && !next.some(key => previous.has(key));
}

/** The operator can also request Scratch. A free-text name only matches a directory. */
export function threadTodoProjectChoices(
  candidates: readonly ThreadTodoProjectCandidate[],
  includeScratch = false,
): ThreadTodoProject[] {
  const projects = new Map<string, ThreadTodoProject>();
  for (const candidate of candidates) {
    if (typeof candidate.path !== "string" || candidate.localAvailability === "unconfigured") continue;
    if (candidate.kind !== "directory" && !(includeScratch && candidate.kind === "workspace")) continue;
    if (projects.has(candidate.key)) continue;
    projects.set(candidate.key, {
      key: candidate.key,
      label: candidate.label,
      path: candidate.path,
      ...projectRepositoryFields(candidate),
    });
  }
  return [...projects.values()];
}

/**
 * Resolve the project a thread named ("PwrSnap", a path, or a directory key)
 * against the projects the sidebar lists.
 *
 * A path resolves to the project that contains it, so a subdirectory works.
 * A worktree lives outside its project's root, so a path that no project
 * contains falls back to its folder name, which Codex and PwrAgent
 * worktrees keep.
 *
 * A name that matches two projects is refused rather than guessed, since
 * two clones can share a folder name and the card would act in whichever
 * one won.
 */
export function matchThreadTodoProject(
  query: string,
  candidates: readonly ThreadTodoProjectCandidate[],
): ThreadTodoProjectMatch {
  const projects = threadTodoProjectChoices(candidates);
  const trimmed = query.trim();
  const asPath = canonicalizeNavigationPath(trimmed);
  const isPath = looksLikePath(trimmed);
  // Most specific first. macOS and Windows paths ignore case, so a path
  // that matches nothing exactly is tried again without it.
  const lookups: Array<() => ThreadTodoProject[]> = [
    () => projects.filter((project) =>
      project.key === trimmed || samePath(project.path, asPath, false)),
    ...(isPath
      ? [
          () => containingProjects(asPath, projects, false),
          () => projects.filter((project) => samePath(project.path, asPath, true)),
          () => containingProjects(asPath, projects, true),
        ]
      : []),
    () => projectsNamed(isPath ? basename(trimmed) : trimmed, projects),
  ];
  let resolved: ThreadTodoProject[] = [];
  for (const lookup of lookups) {
    resolved = lookup();
    if (resolved.length > 0) break;
  }
  if (resolved.length === 1) {
    return { ok: true, project: resolved[0]! };
  }
  if (resolved.length > 1) {
    return {
      ok: false,
      message: `"${trimmed}" matches more than one project: ${resolved
        .map((project) => project.path)
        .join(", ")}. Pass the project's path instead.`,
    };
  }
  const known = projects.slice(0, MAX_LISTED_PROJECTS).map((project) => project.label);
  return {
    ok: false,
    message: known.length > 0
      ? `No project named "${trimmed}". Known projects: ${known.join(", ")}. list_instance_projects gives each one's projectKey.`
      : `No project named "${trimmed}", and PwrAgent lists no projects yet.`,
  };
}

function looksLikePath(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function samePath(projectPath: string, path: string, ignoreCase: boolean): boolean {
  return navigationPathIdentity(projectPath, ignoreCase) === navigationPathIdentity(path, ignoreCase);
}

/** The deepest project whose root holds `path`; nested clones are rare. */
function containingProjects(
  path: string,
  projects: readonly ThreadTodoProject[],
  ignoreCase: boolean,
): ThreadTodoProject[] {
  const target = navigationPathIdentity(path, ignoreCase);
  let best: ThreadTodoProject[] = [];
  let bestLength = 0;
  for (const project of projects) {
    const root = navigationPathIdentity(project.path, ignoreCase);
    if (!root || !target.startsWith(`${root}/`)) continue;
    if (root.length > bestLength) {
      best = [project];
      bestLength = root.length;
    }
  }
  return best;
}

function projectsNamed(
  name: string,
  projects: readonly ThreadTodoProject[],
): ThreadTodoProject[] {
  const needle = name.toLowerCase();
  if (!needle) return [];
  return projects.filter((project) =>
    project.label.toLowerCase() === needle
    || basename(project.path).toLowerCase() === needle);
}

/**
 * The project a thread is filed under, from its first linked directory. The
 * label comes from the sidebar's row when there is one, so the card reads
 * the same as the Directories lens.
 */
export function threadTodoProjectForDirectory(
  directory: LinkedDirectorySummary | undefined,
  candidates: readonly ThreadTodoProjectCandidate[],
): ThreadTodoProject | undefined {
  if (!directory) return undefined;
  const descriptor = classifyDirectory(directory);
  const row = candidates.find((candidate) => candidate.key === descriptor.key);
  const identity = projectRepositoryFields({
    repositoryKey: row?.repositoryKey ?? directory.repositoryKey,
    repositoryKeys: row?.repositoryKeys?.length ? row.repositoryKeys : directory.repositoryKeys,
  });
  return {
    key: descriptor.key,
    label: row?.label ?? descriptor.label,
    path: descriptor.path ?? directory.path,
    ...identity,
  };
}

/**
 * The repository a card's project clones, read from this machine's own row
 * for it, falling back to any canonical repository identity already captured
 * on the card's project.
 */
export function threadTodoProjectIdentity(
  project: ThreadTodoProject,
  candidates: readonly ThreadTodoProjectCandidate[],
): ThreadTodoProject & ProjectRepositoryIdentity {
  const row = candidates.find((candidate) => candidate.key === project.key)
    ?? candidates.find((candidate) =>
      candidate.path !== undefined && samePath(candidate.path, project.path, false));
  const identity = projectRepositoryFields({
    repositoryKey: row?.repositoryKey ?? project.repositoryKey,
    repositoryKeys: row?.repositoryKeys?.length ? row.repositoryKeys : project.repositoryKeys,
  });
  return {
    ...project,
    ...identity,
  };
}

/** Preview and Start must resolve the same repository, including older path aliases. */
export async function readThreadTodoProjectIdentity(
  project: ThreadTodoProject,
  listProjects: (key?: string) => Promise<ThreadTodoProjectCandidate[]>,
): Promise<ThreadTodoProject & ProjectRepositoryIdentity> {
  if (isThreadTodoScratch(project)) return project;
  let candidates = await listProjects(project.key).catch(() => []);
  if (!candidates.some(candidate => candidate.key === project.key)) {
    candidates = await listProjects().catch(() => []);
  }
  return threadTodoProjectIdentity(project, candidates);
}

/**
 * Hydrates missing canonical repository identity on stored cards in O(P + T)
 * using already-cached directory metadata (zero extra git spawns and zero
 * SQLite writes).
 */
export function hydrateThreadTodosProjectIdentity(
  todos: readonly ThreadTodo[],
  candidates: readonly ThreadTodoProjectCandidate[],
): ThreadTodo[] {
  if (todos.length === 0 || candidates.length === 0) return [...todos];
  const byKey = new Map<string, ThreadTodoProjectCandidate>();
  const byPath = new Map<string, ThreadTodoProjectCandidate>();
  for (const candidate of candidates) {
    if (!candidate.repositoryKey && !candidate.repositoryKeys?.length) continue;
    if (!byKey.has(candidate.key)) byKey.set(candidate.key, candidate);
    if (candidate.path) {
      const normalized = navigationPathIdentity(candidate.path, false);
      if (normalized && !byPath.has(normalized)) byPath.set(normalized, candidate);
    }
  }
  if (byKey.size === 0 && byPath.size === 0) return [...todos];
  const hydrate = (project: ThreadTodoProject | undefined): ThreadTodoProject | undefined => {
    if (!project || (project.repositoryKey && project.repositoryKeys?.length)) return project;
    const match = byKey.get(project.key)
      ?? byPath.get(navigationPathIdentity(project.path, false));
    if (!match) return project;
    const identity = projectRepositoryFields({
      repositoryKey: project.repositoryKey ?? match.repositoryKey,
      repositoryKeys: project.repositoryKeys?.length ? project.repositoryKeys : match.repositoryKeys,
    });
    if (!identity.repositoryKey && !identity.repositoryKeys?.length) return project;
    if (
      identity.repositoryKey === project.repositoryKey
      && (!identity.repositoryKeys?.length || Boolean(project.repositoryKeys?.length))
    ) {
      return project;
    }
    return { ...project, ...identity };
  };
  return todos.map((todo) => {
    const sourceProject = hydrate(todo.sourceProject);
    const pinned = todo.action?.type === "start_thread" && todo.action.directorDestination;
    const targetProject = pinned ? todo.targetProject : hydrate(todo.targetProject);
    if (sourceProject === todo.sourceProject && targetProject === todo.targetProject) return todo;
    return {
      ...todo,
      ...(sourceProject ? { sourceProject } : {}),
      ...(targetProject ? { targetProject } : {}),
    };
  });
}

/**
 * Another machine's copy of a project, by the rule every cross-machine
 * project match uses (`findPeerCounterpartDirectory`): the same origin, then
 * a shared fetch remote, then the name when either side has no remote. So
 * `~/src/PwrAgnt` here finds `C:\src\PwrAgent` there when both clone
 * `github.com/pwrdrvr/pwragent`. A peer keys its projects by its own paths,
 * so a key never matches across machines.
 */
export function findPeerThreadTodoProject(
  project: ThreadTodoProject & ProjectRepositoryIdentity,
  candidates: readonly ThreadTodoProjectCandidate[],
): ThreadTodoProjectCandidate | undefined {
  if (isThreadTodoScratch(project)) {
    return candidates.find(candidate => candidate.kind === "workspace" && candidate.localAvailability !== "unconfigured");
  }
  // A peer's request names the project, so keep only well-formed keys.
  const repositoryKey = typeof project.repositoryKey === "string" && project.repositoryKey
    ? project.repositoryKey
    : undefined;
  const repositoryKeys = Array.isArray(project.repositoryKeys)
    ? project.repositoryKeys.filter((key): key is string => typeof key === "string" && key.length > 0)
    : [];
  // Use the same choice for preview and dispatch. A path alone never
  // takes precedence over a known repository identity.
  if (!repositoryKey && !repositoryKeys.length) {
    const exact = candidates.find(candidate => candidate.key === project.key
      && candidate.kind === "directory" && candidate.localAvailability !== "unconfigured");
    if (exact) return exact;
  }
  return findPeerCounterpartDirectory({
    kind: "directory",
    label: project.label,
    path: project.path,
    ...(repositoryKey ? { repositoryKey } : {}),
    ...(repositoryKeys.length ? { repositoryKeys } : {}),
  }, candidates);
}

function basename(path: string): string {
  const canonical = canonicalizeNavigationPath(path).replace(/\/+$/, "");
  return canonical.slice(canonical.lastIndexOf("/") + 1);
}
