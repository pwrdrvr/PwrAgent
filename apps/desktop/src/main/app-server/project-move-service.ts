import { access, cp, lstat, mkdir, realpath, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type MoveProjectBlocker,
  type MoveProjectPreflightRequest,
  type MoveProjectPreflightResponse,
  type MoveProjectRequest,
  type MoveProjectResponse,
  type MoveProjectSuggestedTarget,
  type NavigationDirectorySummary,
  type NavigationThreadSummary,
  type ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  canonicalizeNavigationPath,
  navigationPathIdentity,
  normalizeGitOriginUrl,
} from "@pwragent/shared/directory-navigation";
import { getMainLogger } from "../log";
import { runGitCommand } from "./git-executable";
import { repairManagedWorktrees } from "./managed-worktree";
import {
  resolveThreadWorkspaceCwd,
  threadWorkspaceIsWorktree,
} from "./linked-directory-identity";

const projectMoveLog = getMainLogger("pwragent:project-move");

const WORKTREE_REPAIR_BATCH_SIZE = 32;

export type ProjectMoveDeps = {
  loadNavigationState: () => Promise<{
    directories: readonly NavigationDirectorySummary[];
    threads: readonly NavigationThreadSummary[];
  }>;
  getThreadOverlay: (identity: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => Promise<ThreadOverlayState | undefined>;
  countSnapshotsForRepository: (fromPath: string) => number;
  threadHasActiveTurn: (threadId: string, backend: AppServerBackendKind) => boolean;
  relinkMovedMainCheckoutThread: (request: {
    backend: AppServerBackendKind;
    threadId: string;
    targetPath: string;
  }) => Promise<{ warnings: string[] }>;
  migrateProjectDirectoryPath: (params: {
    fromPath: string;
    toPath: string;
    movedAt: number;
    repositoryKey?: string;
  }) => { updatedOverlays: number; updatedSnapshots: number };
  onProjectMoved?: (params: {
    sourcePath: string;
    targetPath: string;
    repositoryKey?: string;
  }) => Promise<void> | void;
  now?: () => number;
};

type InspectedCheckout = {
  exists: boolean;
  isDirectory: boolean;
  isGitRepo: boolean;
  isWorktree: boolean;
  realPath?: string;
  repositoryKey?: string;
  linkedWorktreePaths: string[];
};

function expandLeadingTilde(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function normalizeAbsolutePath(value: unknown, label: string): string {
  const expanded = typeof value === "string" ? expandLeadingTilde(value.trim()) : "";
  if (
    !expanded
    || expanded.length > 4096
    || !path.isAbsolute(expanded)
    || expanded.includes("\0")
  ) {
    throw new Error(`Choose an absolute ${label} folder.`);
  }
  return canonicalizeNavigationPath(path.resolve(expanded));
}

const IGNORE_PATH_CASE = process.platform === "win32";

function pathId(value: string): string {
  return navigationPathIdentity(canonicalizeNavigationPath(value), IGNORE_PATH_CASE);
}

export function isSamePathIdentity(left: string, right: string): boolean {
  return pathId(left) === pathId(right);
}

export function isPathStrictlyInside(candidate: string, ancestor: string): boolean {
  const normCandidate = pathId(candidate);
  const normAncestor = pathId(ancestor);
  if (!normCandidate || !normAncestor || normCandidate === normAncestor) return false;
  const prefix = normAncestor.endsWith("/") ? normAncestor : `${normAncestor}/`;
  return normCandidate.startsWith(prefix);
}

export function parseGitWorktreeListPorcelain(stdout: string): string[] {
  const worktrees: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue;
    const raw = line.slice("worktree ".length).trim();
    if (raw) worktrees.push(canonicalizeNavigationPath(path.resolve(raw)));
  }
  return worktrees;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function inspectCheckoutForMove(directoryPath: string): Promise<InspectedCheckout> {
  let stats;
  try {
    stats = await lstat(directoryPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        exists: false,
        isDirectory: false,
        isGitRepo: false,
        isWorktree: false,
        linkedWorktreePaths: [],
      };
    }
    throw error;
  }
  const real = await realpath(directoryPath).catch(() => directoryPath);
  const isDirectory = stats.isDirectory() || (stats.isSymbolicLink() && await lstat(real).then((s) => s.isDirectory()).catch(() => false));
  if (!isDirectory) {
    return {
      exists: true,
      isDirectory: false,
      isGitRepo: false,
      isWorktree: false,
      realPath: canonicalizeNavigationPath(real),
      linkedWorktreePaths: [],
    };
  }

  let isGitRepo = false;
  let isWorktree = false;
  let repositoryKey: string | undefined;
  let linkedWorktreePaths: string[] = [];
  try {
    const { stdout } = await runGitCommand(real, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--absolute-git-dir",
      "--git-common-dir",
    ]);
    const [topLevel, gitDir, commonDir] = stdout.trimEnd().split(/\r?\n/);
    if (topLevel && gitDir && commonDir) {
      const [topReal, gitReal, commonReal] = await Promise.all([
        realpath(topLevel).catch(() => topLevel),
        realpath(gitDir).catch(() => gitDir),
        realpath(commonDir).catch(() => commonDir),
      ]);
      if (isSamePathIdentity(topReal, real)) {
        isGitRepo = true;
        isWorktree = !isSamePathIdentity(gitReal, commonReal);
      }
    }
  } catch {
    // Plain non-Git folder.
  }

  if (isGitRepo) {
    const origin = (await runGitCommand(real, ["config", "--get", "remote.origin.url"])
      .catch(() => undefined))?.stdout.trim();
    if (origin && !/^(?:[\\/]|\.{1,2}[\\/]|[a-z]:[\\/]|file:)/i.test(origin)) {
      repositoryKey = normalizeGitOriginUrl(origin);
    }
    if (!isWorktree) {
      const worktreeList = (await runGitCommand(real, ["worktree", "list", "--porcelain"])
        .catch(() => undefined))?.stdout ?? "";
      linkedWorktreePaths = parseGitWorktreeListPorcelain(worktreeList).filter(
        (candidate) => !isSamePathIdentity(candidate, directoryPath) && !isSamePathIdentity(candidate, real),
      );
    }
  }

  return {
    exists: true,
    isDirectory: true,
    isGitRepo,
    isWorktree,
    realPath: canonicalizeNavigationPath(real),
    repositoryKey,
    linkedWorktreePaths,
  };
}

function threadBelongsToSourcePath(
  thread: NavigationThreadSummary,
  sourcePath: string,
  overlay?: ThreadOverlayState,
): boolean {
  if (thread.federation) return false;
  const dirs = [
    ...(overlay?.extraLinkedDirectories ?? []),
    ...(thread.linkedDirectories ?? []),
  ];
  if (dirs.some((directory) => isSamePathIdentity(directory.path, sourcePath) || isPathStrictlyInside(directory.path, sourcePath))) {
    return true;
  }
  if (thread.projectKey && (isSamePathIdentity(thread.projectKey, sourcePath) || isPathStrictlyInside(thread.projectKey, sourcePath))) {
    return true;
  }
  return false;
}

function collectThreadWorktreePaths(
  thread: NavigationThreadSummary,
  sourcePath: string,
  overlay?: ThreadOverlayState,
): string[] {
  const paths: string[] = [];
  const dirs = [
    ...(overlay?.extraLinkedDirectories ?? []),
    ...(thread.linkedDirectories ?? []),
  ];
  for (const directory of dirs) {
    if (directory.kind !== "worktree" || !directory.worktreePath) continue;
    if (!isSamePathIdentity(directory.path, sourcePath)) continue;
    paths.push(canonicalizeNavigationPath(path.resolve(directory.worktreePath)));
  }
  return paths;
}

function remapMovedSubpath(liveCwd: string, sourcePath: string, targetPath: string): string {
  if (isSamePathIdentity(liveCwd, sourcePath)) {
    return targetPath;
  }
  const canonLive = canonicalizeNavigationPath(liveCwd);
  const canonSource = canonicalizeNavigationPath(sourcePath);
  const canonTarget = canonicalizeNavigationPath(targetPath);
  const suffix = canonLive.slice(canonSource.length).replace(/^\/+/, "");
  return suffix ? `${canonTarget.replace(/\/+$/, "")}/${suffix}` : canonTarget;
}

function collectThreadMoveBlockers(
  thread: NavigationThreadSummary,
  overlay: ThreadOverlayState | undefined,
  deps: Pick<ProjectMoveDeps, "threadHasActiveTurn">,
  blockers: MoveProjectBlocker[],
): void {
  if (deps.threadHasActiveTurn(thread.id, thread.source)) {
    blockers.push({
      code: "active-turn",
      message: `Wait for the active turn in "${thread.title}" to finish before moving this project.`,
      threadId: thread.id,
      threadTitle: thread.title,
    });
  }
  if (thread.lock) {
    blockers.push({
      code: "locked-thread",
      message: `Unlock "${thread.title}" before moving this project.`,
      threadId: thread.id,
      threadTitle: thread.title,
    });
  }
  const runtime = overlay?.codexEnvironmentRuntime;
  if (
    runtime
    && (runtime.actionStatus === "started"
      || runtime.actionRuns?.some((run) => run.status === "started"))
  ) {
    blockers.push({
      code: "running-environment",
      message: `Stop running environment actions in "${thread.title}" before moving this project.`,
      threadId: thread.id,
      threadTitle: thread.title,
    });
  }
}

type ActiveMainCheckoutThreadEntry = {
  thread: NavigationThreadSummary;
  liveCwd: string;
};

type ClassifiedProjectThreads = {
  activeMainCheckoutThreads: ActiveMainCheckoutThreadEntry[];
  worktreeThreads: NavigationThreadSummary[];
  settledThreads: NavigationThreadSummary[];
  threadWorktreePaths: string[];
  blockers: MoveProjectBlocker[];
};

async function classifySourceThreads(
  threads: readonly NavigationThreadSummary[],
  sourcePath: string,
  deps: Pick<ProjectMoveDeps, "getThreadOverlay" | "threadHasActiveTurn">,
): Promise<ClassifiedProjectThreads> {
  const activeMainCheckoutThreads: ActiveMainCheckoutThreadEntry[] = [];
  const worktreeThreads: NavigationThreadSummary[] = [];
  const settledThreads: NavigationThreadSummary[] = [];
  const worktreePathSet = new Map<string, string>();
  const blockers: MoveProjectBlocker[] = [];

  for (const thread of threads) {
    if (thread.federation) continue;
    // NavigationThreadSummary.linkedDirectories already merges overlay
    // extraLinkedDirectories; skip SQLite overlay reads for unrelated projects.
    if (!threadBelongsToSourcePath(thread, sourcePath)) continue;
    const overlay = await deps.getThreadOverlay({
      backend: thread.source,
      threadId: thread.id,
    });
    if (!threadBelongsToSourcePath(thread, sourcePath, overlay)) continue;

    for (const wt of collectThreadWorktreePaths(thread, sourcePath, overlay)) {
      worktreePathSet.set(pathId(wt), wt);
    }

    if (thread.settledAt !== undefined) {
      settledThreads.push(thread);
      continue;
    }

    const isWorktree = threadWorkspaceIsWorktree(thread, overlay?.extraLinkedDirectories);
    if (isWorktree) {
      worktreeThreads.push(thread);
      collectThreadMoveBlockers(thread, overlay, deps, blockers);
      continue;
    }

    const liveCwd = resolveThreadWorkspaceCwd(thread, overlay?.extraLinkedDirectories);
    if (!liveCwd || (!isSamePathIdentity(liveCwd, sourcePath) && !isPathStrictlyInside(liveCwd, sourcePath))) {
      // Secondary @-referenced directory, not the thread's active workspace.
      continue;
    }

    activeMainCheckoutThreads.push({ thread, liveCwd });
    collectThreadMoveBlockers(thread, overlay, deps, blockers);
  }

  return {
    activeMainCheckoutThreads,
    worktreeThreads,
    settledThreads,
    threadWorktreePaths: [...worktreePathSet.values()],
    blockers,
  };
}

function buildSuggestedTargets(params: {
  sourcePath: string;
  sourceLabel: string;
  repositoryKey?: string;
  directories: readonly NavigationDirectorySummary[];
}): MoveProjectSuggestedTarget[] {
  const { sourcePath, sourceLabel, repositoryKey, directories } = params;
  const sourceLabelLower = sourceLabel.trim().toLowerCase();
  const repoLower = repositoryKey?.trim().toLowerCase();
  const matches: Array<{ target: MoveProjectSuggestedTarget; score: number }> = [];

  for (const directory of directories) {
    if (directory.kind !== "directory" || directory.localAvailability === "unconfigured") continue;
    if (!directory.path || isSamePathIdentity(directory.path, sourcePath)) continue;
    if (directory.gitStatus?.directoryMissing || directory.gitStatus?.syncState === "status-unavailable") continue;
    const candidateRepo = (directory.gitStatus?.originRepository ?? directory.repositoryKey)?.trim().toLowerCase();
    const candidateRemotes = [
      candidateRepo,
      ...(directory.gitStatus?.remoteRepositories ?? directory.repositoryKeys ?? []).map((r) => r.trim().toLowerCase()),
    ].filter((r): r is string => Boolean(r));
    const sharesRepo = Boolean(repoLower && candidateRemotes.includes(repoLower));
    const sameLabel = directory.label.trim().toLowerCase() === sourceLabelLower;
    if (!sharesRepo && !sameLabel) continue;
    matches.push({
      target: {
        path: canonicalizeNavigationPath(directory.path),
        label: directory.label,
        ...(candidateRepo ? { repositoryKey: candidateRepo } : {}),
      },
      score: sharesRepo ? 0 : 1,
    });
  }

  return matches
    .sort((left, right) => left.score - right.score || left.target.path.localeCompare(right.target.path))
    .map((entry) => entry.target);
}

async function preflightMoveProjectDirectoryInternal(
  request: MoveProjectPreflightRequest,
  deps: ProjectMoveDeps,
): Promise<{
  response: MoveProjectPreflightResponse;
  classified: ClassifiedProjectThreads;
}> {
  const sourcePath = normalizeAbsolutePath(request.sourcePath, "source project");
  const targetPath = request.targetPath?.trim()
    ? normalizeAbsolutePath(request.targetPath, "destination project")
    : undefined;

  const [sourceInfo, targetInfo, navigation] = await Promise.all([
    inspectCheckoutForMove(sourcePath),
    targetPath ? inspectCheckoutForMove(targetPath) : Promise.resolve(undefined),
    deps.loadNavigationState(),
  ]);

  const mode: "move" | "relink" = request.mode ?? (sourceInfo.exists && sourceInfo.isDirectory ? "move" : "relink");
  const sourceDir = navigation.directories.find(
    (directory) => directory.kind === "directory" && directory.path && isSamePathIdentity(directory.path, sourcePath),
  );
  const repositoryKey =
    sourceInfo.repositoryKey
    ?? sourceDir?.gitStatus?.originRepository
    ?? sourceDir?.repositoryKey;

  const classified = await classifySourceThreads(navigation.threads, sourcePath, deps);
  const archivedOrHibernatedSnapshotCount = deps.countSnapshotsForRepository(sourcePath);

  const worktreeMap = new Map<string, string>();
  for (const wt of [...sourceInfo.linkedWorktreePaths, ...classified.threadWorktreePaths]) {
    worktreeMap.set(pathId(wt), wt);
  }
  const linkedWorktreePaths = [...worktreeMap.values()];

  const blockers: MoveProjectBlocker[] = [...classified.blockers];
  if (sourceInfo.isWorktree) {
    blockers.push({
      code: "source-is-worktree",
      message: "Linked Git worktrees cannot be moved as a project. Move the primary checkout instead.",
    });
  }
  if (mode === "move" && (!sourceInfo.exists || !sourceInfo.isDirectory)) {
    blockers.push({
      code: "source-missing-for-move",
      message: sourceInfo.exists
        ? `Source path is not a folder: ${sourcePath}.`
        : `Folder not found at ${sourcePath}. Switch to Relink to point this project at its new location.`,
    });
  }
  if (targetPath && targetInfo) {
    const sourceCompare = sourceInfo.realPath ?? sourcePath;
    const targetCompare = targetInfo.realPath ?? targetPath;
    if (isSamePathIdentity(sourcePath, targetPath) || isSamePathIdentity(sourceCompare, targetCompare)) {
      blockers.push({
        code: "same-path",
        message: "Destination must be different from the current project folder.",
      });
    } else if (
      mode === "move"
      && (
        isPathStrictlyInside(targetPath, sourcePath)
        || isPathStrictlyInside(sourcePath, targetPath)
        || isPathStrictlyInside(targetCompare, sourceCompare)
        || isPathStrictlyInside(sourceCompare, targetCompare)
      )
    ) {
      blockers.push({
        code: "target-inside-source",
        message: "Cannot move a project folder inside itself or its own parent.",
      });
    }
    if (mode === "move" && targetInfo.exists) {
      blockers.push({
        code: "target-exists-for-move",
        message: `Destination already exists: ${targetPath}. Choose an empty destination or switch to Relink.`,
      });
    }
    if (mode === "relink" && (!targetInfo.exists || !targetInfo.isDirectory)) {
      blockers.push({
        code: "target-missing-for-relink",
        message: `Destination folder does not exist: ${targetPath}.`,
      });
    }
    if (
      mode === "relink"
      && targetInfo.exists
      && targetInfo.isDirectory
      && (sourceInfo.isGitRepo || linkedWorktreePaths.length > 0 || archivedOrHibernatedSnapshotCount > 0)
      && (!targetInfo.isGitRepo || targetInfo.isWorktree)
    ) {
      blockers.push({
        code: "target-not-git-repo",
        message: `Choose a primary Git checkout as the relink destination: ${targetPath}.`,
      });
    }
  }

  const suggestedTargets = buildSuggestedTargets({
    sourcePath,
    sourceLabel: sourceDir?.label ?? (path.posix.basename(sourcePath) || sourcePath),
    repositoryKey,
    directories: navigation.directories,
  });

  return {
    response: {
      sourcePath,
      sourceExists: sourceInfo.exists && sourceInfo.isDirectory,
      sourceIsGitRepo: sourceInfo.isGitRepo,
      sourceIsWorktree: sourceInfo.isWorktree,
      ...(repositoryKey ? { repositoryKey } : {}),
      suggestedTargets,
      activeMainCheckoutThreadCount: classified.activeMainCheckoutThreads.length,
      worktreeThreadCount: classified.worktreeThreads.length,
      settledThreadCount: classified.settledThreads.length,
      archivedOrHibernatedSnapshotCount,
      linkedWorktreePaths,
      blockers,
      canProceed: blockers.length === 0 && Boolean(targetPath),
    },
    classified,
  };
}

export async function preflightMoveProjectDirectory(
  request: MoveProjectPreflightRequest,
  deps: ProjectMoveDeps,
): Promise<MoveProjectPreflightResponse> {
  return (await preflightMoveProjectDirectoryInternal(request, deps)).response;
}

async function moveDirectoryOnDisk(sourcePath: string, targetPath: string, isGitRepo: boolean): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  try {
    await rename(sourcePath, targetPath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EXDEV") {
      throw error;
    }
  }
  // Cross-volume move: copy preserving symlinks/timestamps, verify, then remove source.
  await cp(sourcePath, targetPath, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
  });
  if (isGitRepo) {
    const check = await runGitCommand(targetPath, ["rev-parse", "--is-inside-work-tree"]).catch(() => undefined);
    if (check?.stdout.trim() !== "true") {
      await rm(targetPath, { recursive: true, force: true }).catch(() => {});
      throw new Error(`Copied directory at ${targetPath} failed Git verification; original folder left untouched.`);
    }
  }
  await rm(sourcePath, { recursive: true, force: true });
}

async function repairLinkedWorktrees(
  targetPath: string,
  candidateWorktreePaths: readonly string[],
): Promise<{ repaired: string[]; warnings: string[] }> {
  const existing: string[] = [];
  for (const wt of candidateWorktreePaths) {
    if (await pathExists(wt)) {
      existing.push(wt);
    }
  }
  if (existing.length === 0) {
    return { repaired: [], warnings: [] };
  }

  const repaired: string[] = [];
  const warnings: string[] = [];
  for (let offset = 0; offset < existing.length; offset += WORKTREE_REPAIR_BATCH_SIZE) {
    const batch = existing.slice(offset, offset + WORKTREE_REPAIR_BATCH_SIZE);
    try {
      await repairManagedWorktrees({
        worktreePaths: batch,
        git: (args) => runGitCommand(targetPath, args),
      });
      repaired.push(...batch);
    } catch {
      // Fall back to per-worktree repair so one stale/unrelated worktree does
      // not block repairing the remaining valid worktrees.
      for (const worktreePath of batch) {
        try {
          await repairManagedWorktrees({
            worktreePaths: [worktreePath],
            git: (args) => runGitCommand(targetPath, args),
          });
          repaired.push(worktreePath);
        } catch (error) {
          warnings.push(
            `Could not repair Git worktree ${worktreePath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }
  return { repaired, warnings };
}

export async function moveProjectDirectory(
  request: MoveProjectRequest,
  deps: ProjectMoveDeps,
): Promise<MoveProjectResponse> {
  const sourcePath = normalizeAbsolutePath(request.sourcePath, "source project");
  const targetPath = normalizeAbsolutePath(request.targetPath, "destination project");
  const mode = request.mode;

  const { response: preflight, classified } = await preflightMoveProjectDirectoryInternal(
    { sourcePath, targetPath, mode },
    deps,
  );
  if (!preflight.canProceed) {
    throw new Error(preflight.blockers[0]?.message ?? "Project move cannot proceed.");
  }

  // 1. Move repository on disk when in "move" mode.
  let movedOnDisk = false;
  if (mode === "move") {
    await moveDirectoryOnDisk(sourcePath, targetPath, preflight.sourceIsGitRepo);
    movedOnDisk = true;
  }

  // 2. Inspect target checkout (now at targetPath) and repair linked Git worktrees.
  const targetInfo = await inspectCheckoutForMove(targetPath);
  const repositoryKey = targetInfo.repositoryKey ?? preflight.repositoryKey;
  const allWorktrees = new Map<string, string>();
  for (const wt of [
    ...preflight.linkedWorktreePaths,
    ...targetInfo.linkedWorktreePaths,
    ...classified.threadWorktreePaths,
  ]) {
    allWorktrees.set(pathId(wt), wt);
  }
  const { repaired: repairedWorktreePaths, warnings } = targetInfo.isGitRepo
    ? await repairLinkedWorktrees(targetPath, [...allWorktrees.values()])
    : { repaired: [], warnings: [] };

  // 3. Relink non-settled, non-archived main-checkout threads onto targetPath
  // (preserving any relative subdirectory inside the moved checkout).
  let movedMainCheckoutThreads = 0;
  const skippedThreads: MoveProjectResponse["skippedThreads"] = [];
  for (const { thread, liveCwd } of classified.activeMainCheckoutThreads) {
    const threadTargetPath = remapMovedSubpath(liveCwd, sourcePath, targetPath);
    try {
      const outcome = await deps.relinkMovedMainCheckoutThread({
        backend: thread.source,
        threadId: thread.id,
        targetPath: threadTargetPath,
      });
      movedMainCheckoutThreads += 1;
      warnings.push(...outcome.warnings);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      skippedThreads.push({
        threadId: thread.id,
        title: thread.title,
        reason,
      });
      projectMoveLog.warn("Skipped main-checkout thread during project move", {
        backend: thread.source,
        threadId: thread.id,
        sourcePath,
        targetPath: threadTargetPath,
        error: reason,
      });
    }
  }

  // 4. Atomically migrate PwrAgent-owned metadata + record redirect in one SQLite transaction.
  const migrated = deps.migrateProjectDirectoryPath({
    fromPath: sourcePath,
    toPath: targetPath,
    movedAt: (deps.now ?? Date.now)(),
    ...(repositoryKey ? { repositoryKey } : {}),
  });

  // 5. Notify caches & emit one coalesced invalidation for sidebar + Federation.
  await deps.onProjectMoved?.({
    sourcePath,
    targetPath,
    ...(repositoryKey ? { repositoryKey } : {}),
  });

  return {
    sourcePath,
    targetPath,
    mode,
    movedOnDisk,
    repairedWorktreePaths,
    movedMainCheckoutThreads,
    skippedThreads,
    updatedSnapshots: migrated.updatedSnapshots,
    warnings,
  };
}
