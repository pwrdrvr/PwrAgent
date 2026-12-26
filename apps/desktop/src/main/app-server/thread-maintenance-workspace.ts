import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import {
  REBUILDABLE_OUTPUT_NAMES,
  type ThreadMaintenanceWorkspace,
} from "@pwragent/shared/thread-maintenance";
import { runGitCommand } from "./git-executable";
import { canonicalWorktreePaths } from "./archive-worktree-references";
import { findHibernatedSnapshotForCwd } from "./checkout-hibernation";
import { isHandoffDirectory, resolveThreadWorkspaceCwd } from "./linked-directory-identity";
import { isOutsideAnyGitRepository, type ThreadArchiveCandidate, WORKSPACE_KEEP_REASONS } from "./thread-archive-sweeper";

/** Only a missing directory permits a historical snapshot to supply the project.
 * A checkout recreated at the same path can belong to a different repository. */
async function observeProject(cwd: string, signal: AbortSignal): Promise<{ missing: true } | { missing: false; repository?: string }> {
  try {
    await stat(cwd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { missing: true };
    throw error;
  }
  try {
    const { stdout } = await runGitCommand(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      timeout: 10_000, signal, metadataRead: { signal },
    });
    const common = stdout.trim();
    const repository = path.basename(common) === ".git" ? path.dirname(common) : common;
    return { missing: false, repository: repository || undefined };
  } catch (error) {
    if (isOutsideAnyGitRepository(error)) return { missing: false };
    throw error;
  }
}

/** Share filesystem and Git reads within a review. Each thread supplies its
 * own fallback evidence, even when several threads name the same missing cwd. */
export function createMaintenanceProjectResolver(signal: AbortSignal) {
  const canonical = canonicalWorktreePaths();
  const observations = new Map<string, ReturnType<typeof observeProject>>();
  return async ({ thread, overlay }: ThreadArchiveCandidate): Promise<string | undefined> => {
    const extra = overlay?.extraLinkedDirectories ?? [];
    const cwd = resolveThreadWorkspaceCwd(thread, extra);
    if (!cwd) return thread.projectKey;
    const directory = [...extra, ...thread.linkedDirectories].find((item) => (item.worktreePath ?? item.path) === cwd);
    const descriptor = directory && classifyDirectory(directory);
    if (descriptor?.kind === "workspace") return descriptor.key;
    if (!path.isAbsolute(cwd)) return directory?.path ?? thread.projectKey;

    let pending = observations.get(cwd);
    if (!pending) {
      pending = observeProject(cwd, signal);
      observations.set(cwd, pending);
    }
    const project = await pending;
    if (project.missing) {
      const snapshot = await findHibernatedSnapshotForCwd(
        overlay?.worktreeSnapshots ?? thread.worktreeSnapshots ?? [], cwd,
        extra.some(isHandoffDirectory) || thread.linkedDirectories.some(isHandoffDirectory), canonical,
      );
      if (snapshot && snapshot.threadId === thread.id && snapshot.backend === thread.source
        && path.isAbsolute(snapshot.repositoryPath)) return path.resolve(snapshot.repositoryPath);
    } else if (project.repository) {
      return path.resolve(project.repository);
    }
    return directory?.path ?? thread.projectKey;
  };
}

/** Snapshot accounting stops here, matching the archive service's file limit. */
const MAX_MEASURED_FILES = 10_000;
const LARGEST_FILES = 3;

export type MaintenanceWorkspaceInspection =
  | { keep: string }
  | { keep?: undefined; workspace: ThreadMaintenanceWorkspace };

export type MaintenanceWorkspaceGitMetadata = {
  gitDirectory: string;
  head: string;
};

export type MaintenanceWorkspaceWithGitInspection =
  | { keep: string }
  | { keep?: undefined; workspace: ThreadMaintenanceWorkspace; git?: MaintenanceWorkspaceGitMetadata };

/**
 * Reads one checkout the way a reviewed archive will treat it. It measures the
 * same files a recovery snapshot stages (tracked changes and untracked files
 * that are not ignored), so "changes" and "overLimit" match what archive does.
 * Ignored files are excluded from the snapshot and discarded with a removed
 * checkout. They never change eligibility or count toward the snapshot limit.
 */
export async function inspectMaintenanceWorkspace(
  cwd: string,
  options: { signal: AbortSignal; limitBytes: number; rebuildableOutputIsClean: boolean },
): Promise<MaintenanceWorkspaceInspection> {
  const inspected = await inspectMaintenanceWorkspaceWithGit(cwd, options);
  return inspected.keep !== undefined ? { keep: inspected.keep } : { workspace: inspected.workspace };
}

/** Same inspection as `inspectMaintenanceWorkspace`, also returning the Git
 * metadata observed during this pass so callers like hibernation can avoid
 * repeating identical `rev-parse` probes on the same checkout. */
export async function inspectMaintenanceWorkspaceWithGit(
  cwd: string,
  options: { signal: AbortSignal; limitBytes: number; rebuildableOutputIsClean: boolean },
): Promise<MaintenanceWorkspaceWithGitInspection> {
  try {
    await stat(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { workspace: { kind: "missing" } };
    throw error;
  }
  const git = async (args: string[]) => (await runGitCommand(cwd, args, {
    signal: options.signal, timeout: 15_000, metadataRead: { signal: options.signal },
  })).stdout;
  let gitDirectory: string;
  let commonDirectory: string;
  let head: string | undefined;
  try {
    // One Git invocation observes this checkout's layout and HEAD commit. This
    // value belongs only to this inspection, never a later boundary.
    const combined = await git([
      "rev-parse", "--path-format=absolute", "--is-inside-work-tree", "--absolute-git-dir", "--git-common-dir", "--verify", "--quiet", "HEAD",
    ]);
    const fields = combined.trimEnd().split(/\r?\n/);
    if (fields.length === 4 && isGitObjectId(fields[3]!.trim())) {
      gitDirectory = fields[1]!.trim();
      commonDirectory = fields[2]!.trim();
      head = fields[3]!.trim();
    } else {
      const [dir, common, verified] = await Promise.all([
        git(["rev-parse", "--absolute-git-dir"]),
        git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        git(["rev-parse", "--verify", "--quiet", "HEAD"]),
      ]);
      gitDirectory = dir.trim();
      commonDirectory = common.trim();
      head = verified.trim();
    }
  } catch (error) {
    // Archive leaves a folder with no repository at or above it in place.
    // A broken worktree link reports a different message and fails closed.
    if (isOutsideAnyGitRepository(error)) return { workspace: { kind: "notGit" } };
    // An unresolved HEAD exits 1 with --verify --quiet. Other failures
    // already carry the diagnostic and cannot establish an unborn HEAD.
    if ((error as { code?: unknown })?.code !== 1) throw error;
    // Distinguish primary checkouts (inPlace) from linked unborn checkouts.
    let metadata: string;
    try {
      metadata = await git(["rev-parse", "--path-format=absolute", "--is-inside-work-tree", "--absolute-git-dir", "--git-common-dir"]);
    } catch (layoutError) {
      if (isOutsideAnyGitRepository(layoutError)) return { workspace: { kind: "notGit" } };
      throw layoutError;
    }
    const fields = metadata.trimEnd().split(/\r?\n/);
    const [dir, common] = fields.length === 3
      ? [fields[1]!, fields[2]!]
      : await Promise.all([
          git(["rev-parse", "--absolute-git-dir"]),
          git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        ]);
    gitDirectory = dir.trim();
    commonDirectory = common.trim();
  }
  // Archive removes only linked worktrees. A primary checkout stays where it
  // is, so its changes and ignored files are never at risk.
  if (path.resolve(gitDirectory) === path.resolve(commonDirectory)) return { workspace: { kind: "inPlace" } };
  if (!head) {
    // An unborn branch has nothing a branch retains and no HEAD to diff.
    return { keep: "No commits yet" };
  }
  const gitInfo: MaintenanceWorkspaceGitMetadata = { gitDirectory, head };
  const changedOutput = await git(["diff", "--name-only", "-z", "HEAD", "--", "."]);
  const untracked = (await git(["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  const ignored = (await git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]))
    .split("\0").filter(Boolean);
  const rebuildable = new Set<string>();
  for (const entry of ignored) {
    const folder = rebuildableOutputFolder(entry);
    if (folder) rebuildable.add(folder);
  }
  const retained = (await git(["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes"])).trim();
  if (retained !== "0") return { keep: WORKSPACE_KEEP_REASONS.unretained };
  const rebuildableOutput = rebuildable.size ? [...rebuildable].sort() : undefined;
  const files = new Set([...changedOutput.split("\0").filter(Boolean), ...untracked]);
  if (!files.size) return { workspace: { kind: "clean", ...(rebuildableOutput ? { rebuildableOutput } : {}) }, git: gitInfo };
  if (files.size > MAX_MEASURED_FILES) return { keep: "Too many changed files" };
  const sizes: { path: string; bytes: number }[] = [];
  let bytes = 0;
  for (const file of files) {
    try {
      const info = await lstat(path.join(cwd, file));
      // A changed directory entry is a submodule with its own work. A
      // recovery snapshot cannot hold that, so the checkout is kept.
      if (info.isDirectory()) return { keep: WORKSPACE_KEEP_REASONS.changes };
      // Do not follow links into dependencies or unrelated directories.
      if (info.isFile() || info.isSymbolicLink()) {
        bytes += info.size;
        sizes.push({ path: file, bytes: info.size });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (bytes > options.limitBytes) {
    return { workspace: { kind: "overLimit", files: files.size, bytes, limitBytes: options.limitBytes,
      largest: sizes.sort((a, b) => b.bytes - a.bytes).slice(0, LARGEST_FILES) }, git: gitInfo };
  }
  return { workspace: { kind: "changes", files: files.size, bytes, ...(rebuildableOutput ? { rebuildableOutput } : {}) }, git: gitInfo };
}

/** The rebuildable folder an ignored entry is, as a relative path such as
 * `packages/web/node_modules`. `ls-files --directory` lists an ignored folder
 * with a trailing slash, so only a folder whose own name is rebuildable
 * qualifies. An ignored file inside a tracked folder named `build` does not. */
export function rebuildableOutputFolder(ignoredEntry: string): string | undefined {
  const normalized = ignoredEntry.replace(/\\/g, "/");
  if (!normalized.endsWith("/")) return undefined;
  const folder = normalized.replace(/\/+$/, "");
  return REBUILDABLE_OUTPUT_NAMES.has(folder.split("/").pop() ?? "") ? folder : undefined;
}
