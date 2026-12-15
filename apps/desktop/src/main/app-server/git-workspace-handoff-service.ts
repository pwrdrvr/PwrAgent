import { copyFile, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AppServerBackendKind,
  HandoffThreadWorkspaceResponse,
  LinkedDirectorySummary,
  ThreadIdentifier,
  ThreadWorkspaceHandoffDirection,
  ThreadWorkspaceHandoffStrategy,
  ThreadWorkspaceHandoffStashSummary,
  WorktreeLockedKept,
  WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopWorktreeFolder,
  DesktopWorktreeStorageLocation,
} from "@pwragent/shared/contracts/settings";
import { DESKTOP_WORKTREE_STORAGE_DEFAULT } from "@pwragent/shared/contracts/settings";
import { nestedWorktreeExcludePathspecs, nestedWorktreePathspecArgs, readStatusWithoutNestedWorktrees } from "@pwragent/shared/nested-worktree-pathspec";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { addManagedWorktree } from "./managed-worktree";
import {
  computeWorktreePath,
  inspectGitWorkspace,
  releaseWorktreePathReservation,
} from "./git-directory-service";
import { WorktreeArchiveService } from "./worktree-archive-service";
import { lockApprovalMatches, readWorktreeLockAt, WorktreeLockedError } from "./worktree-volume-lock";
import { runGitCommand } from "./git-executable";

const DETACHED_HEAD_LEAVE_LOCAL_BRANCH = "HEAD";
/** Reflog names checked for existence per read. */
const RECENT_BRANCH_CANDIDATES = 40;

// Directory/worktree identifiers surfaced in the handoff response are returned
// as stable string keys. `path.resolve`/`computeWorktreePath` emit backslashes
// on Windows, so forward-slash these RETURNED identifier strings on all
// platforms (no-op on POSIX). This only touches the response object built at
// the very end of each handoff path — the native paths used for git/fs
// operations inside the handoff stay native.
function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function toForwardSlashesOptional(
  value: string | undefined,
): string | undefined {
  return value === undefined ? undefined : toForwardSlashes(value);
}

async function releaseReservationAndRethrow(
  targetPath: string,
  error: unknown,
): Promise<never> {
  await releaseWorktreePathReservation(targetPath);
  throw error;
}

function normalizeHandoffResponseIdentifiers(
  response: HandoffThreadWorkspaceResponse,
): HandoffThreadWorkspaceResponse {
  return {
    ...response,
    repositoryPath: toForwardSlashes(response.repositoryPath),
    targetPath: toForwardSlashes(response.targetPath),
    linkedDirectory: {
      ...response.linkedDirectory,
      path: toForwardSlashes(response.linkedDirectory.path),
      worktreePath: toForwardSlashesOptional(
        response.linkedDirectory.worktreePath,
      ),
    },
    archivedSourceWorktree: response.archivedSourceWorktree
      ? {
          ...response.archivedSourceWorktree,
          worktreePath: toForwardSlashes(
            response.archivedSourceWorktree.worktreePath,
          ),
        }
      : response.archivedSourceWorktree,
  };
}

type GitResult = {
  stdout: string;
  stderr: string;
};

type WorktreeInfo = {
  path: string;
  branch?: string;
};

/**
 * Why a handoff must leave its source worktree on disk. `shared` and
 * `external` are known owners, so moving the branch out may switch the
 * worktree for them. `unverified` (the inventory read failed, a concurrent
 * change fenced the check, Codex had not started) proves nothing about who
 * uses it, so nothing may switch it.
 */
export type HandoffSourceKeepKind = "shared" | "external" | "unverified";

/** Thrown by an ownership check that established who keeps the worktree. */
export class HandoffSourceKeptError extends Error {
  constructor(readonly kind: Exclude<HandoffSourceKeepKind, "unverified">, message: string) {
    super(message);
    this.name = "HandoffSourceKeptError";
  }
}

export type HandoffSourceWorktreeAccess = {
  keepReason?: string;
  /** Set with `keepReason`. Absent from older callers: treated as unverified. */
  keepKind?: HandoffSourceKeepKind;
  assertExclusive?: () => void;
  beforeRemove?: () => Promise<() => void>;
};

type HandoffParams = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  direction: ThreadWorkspaceHandoffDirection;
  targetPath?: string;
  strategy?: ThreadWorkspaceHandoffStrategy;
  repositoryPath?: string;
  sourcePath?: string;
  sourceWorkMode?: "local" | "worktree";
  workspacePaths?: string[];
  workspaceDirectories?: LinkedDirectorySummary[];
  sourceBranch?: string;
  leaveLocalBranch?: string;
  /** worktree-to-worktree move-branch: what a kept source worktree checks out. */
  leaveSourceBranch?: string;
  newBranchName?: string;
  /** Start the new worktree here and leave the source untouched. */
  baseRef?: string;
  /**
   * worktree-to-worktree only: leave the previous worktree on disk instead of
   * archiving it, because this thread does not own it.
   */
  keepSourceWorktree?: boolean;
  /** Fence source writes and removal against other threads using the checkout. */
  withSourceWorktreeAccess?: (
    worktreePath: string,
    handoff: (access: HandoffSourceWorktreeAccess) => Promise<HandoffThreadWorkspaceResponse>,
  ) => Promise<HandoffThreadWorkspaceResponse>;
  /**
   * The operator approved unlocking someone else's lock on the source
   * worktree while it said exactly this. Otherwise such a lock keeps it.
   */
  approvedLockReason?: string;
  now?: number;
};

type HandoffContext = {
  backend: AppServerBackendKind;
  headSha: string;
  threadId: ThreadIdentifier;
  repositoryPath: string;
  sourcePath: string;
  branch: string;
  worktrees: WorktreeInfo[];
  now: number;
};

type StashOptions = {
  message: string;
  path: string;
  gitEnv?: NodeJS.ProcessEnv;
};

type WorkspaceHandoffServiceOptions = {
  worktreeArchiveService?: WorktreeArchiveService;
  gitEnv?: NodeJS.ProcessEnv;
  resolveWorktreeStorage?: () =>
    | DesktopWorktreeStorageLocation
    | Promise<DesktopWorktreeStorageLocation>;
  /** Folder that replaces the home folder for `user-home` worktrees. */
  resolveWorktreeFolder?: () =>
    | DesktopWorktreeFolder
    | undefined
    | Promise<DesktopWorktreeFolder | undefined>;
  homeDir?: string;
};

async function runGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  beforeSpawn?: () => void,
): Promise<GitResult> {
  return await runGitCommand(cwd, args, {
    env: buildPwrAgentChildProcessEnv(env ?? process.env),
    maxBuffer: 1024 * 1024 * 10,
    beforeSpawn,
  });
}

function trim(value: string): string {
  return value.trim();
}

function sanitizeBranchName(value: string): string {
  return value
    .trim()
    .replace(/^refs\/heads\//, "")
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^-+|-+$/g, "");
}

function pathBaseName(value: string): string {
  const normalized = value.replace(/[\\/]+$/, "");
  return normalized.split(/[\\/]/).filter(Boolean).at(-1) ?? normalized;
}

function parseWorktreeList(output: string): WorktreeInfo[] {
  const entries: WorktreeInfo[] = [];
  let current: WorktreeInfo | undefined;

  for (const line of output.split("\n")) {
    if (!line.trim()) {
      if (current) {
        entries.push(current);
      }
      current = undefined;
      continue;
    }

    if (line.startsWith("worktree ")) {
      if (current) {
        entries.push(current);
      }
      current = {
        path: line.slice("worktree ".length).trim(),
      };
      continue;
    }

    if (current && line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .trim()
        .replace(/^refs\/heads\//, "");
    }
  }

  if (current) {
    entries.push(current);
  }

  return entries;
}

/**
 * Branch names from `checkout: moving from A to B` reflog subjects, most
 * recent first (B before A), each once. Detached commits and remote refs pass
 * through; the caller keeps only local branches.
 */
export function listReflogCheckoutBranches(reflogSubjects: string): string[] {
  const seen = new Set<string>();
  for (const line of reflogSubjects.split("\n")) {
    const match = /^checkout: moving from (\S+) to (\S+)$/.exec(line.trim());
    if (!match) continue;
    for (const name of [match[2]!, match[1]!]) {
      if (name !== "HEAD") seen.add(name);
    }
  }
  return [...seen];
}

function findWorktree(
  worktrees: WorktreeInfo[],
  targetPath: string,
): WorktreeInfo | undefined {
  const resolved = path.resolve(targetPath);
  return worktrees.find((worktree) => path.resolve(worktree.path) === resolved);
}

function ensureBranchNotCheckedOutElsewhere(params: {
  allowedPath: string;
  branch: string;
  worktrees: WorktreeInfo[];
}): void {
  const occupied = params.worktrees.find(
    (worktree) =>
      worktree.branch === params.branch &&
      path.resolve(worktree.path) !== path.resolve(params.allowedPath),
  );
  if (occupied) {
    throw new Error(
      `Branch ${params.branch} is already checked out at ${occupied.path}.`,
    );
  }
}

async function createNamedStashIfDirty(
  options: StashOptions,
): Promise<ThreadWorkspaceHandoffStashSummary | undefined> {
  const status = await getDirtyStatus(options.path, options.gitEnv);
  if (!status) {
    return undefined;
  }

  await runGit(
    options.path,
    ["stash", "push", "--include-untracked", "-m", options.message],
    options.gitEnv,
  );
  const ref = trim(
    (await runGit(options.path, ["rev-parse", "--verify", "stash@{0}"], options.gitEnv))
      .stdout,
  );

  return {
    ref,
    message: options.message,
    path: options.path,
    applied: false,
    dropped: false,
  };
}

/** Build a stash-shaped object using a private index. Git's own stash create
 * captures tracked files and staging. Its optional third parent holds the
 * untracked files. Neither operation cleans the source or updates refs/stash. */
async function snapshotWorktreeEdits(
  context: Pick<HandoffContext, "headSha" | "sourcePath" | "worktrees">,
  message: string,
  gitEnv: NodeJS.ProcessEnv | undefined,
): Promise<ThreadWorkspaceHandoffStashSummary> {
  const source = context.sourcePath;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-handoff-index-"));
  try {
    const index = path.join(tempDir, "index");
    const env = buildPwrAgentChildProcessEnv(gitEnv ?? process.env, {
      GIT_INDEX_FILE: index,
      GIT_AUTHOR_NAME: "PwrAgent",
      GIT_AUTHOR_EMAIL: "pwragent@example.invalid",
      GIT_COMMITTER_NAME: "PwrAgent",
      GIT_COMMITTER_EMAIL: "pwragent@example.invalid",
    });
    const git = async (args: string[], input?: string) => (await runGitCommand(
      source, ["-c", "core.splitIndex=false", ...args], { env, input },
    )).stdout;
    const liveIndex = trim((await runGit(source, ["rev-parse", "--path-format=absolute", "--git-path", "index"], gitEnv)).stdout);
    try {
      await copyFile(liveIndex, index);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await git(["read-tree", "--empty"]);
    }
    const tracked = trim(await git(["stash", "create", message]));
    const excludes = nestedWorktreeExcludePathspecs({ toplevel: source, worktreePaths: context.worktrees.map((worktree) => worktree.path) });
    // Keep Git's quoting so pathspec-from-file can decode every byte of the
    // filename, including line breaks and paths that contain non-UTF-8 bytes.
    const untracked = await git(["-c", "core.quotePath=true", "ls-files", "--others", "--exclude-standard", ...nestedWorktreePathspecArgs(excludes)]);
    let ref = tracked;
    if (untracked) {
      if (untracked.split(/\r?\n/).some((file) => /\/"?$/.test(file))) {
        throw new Error("The worktree contains an untracked Git repository. Move it out before handing off.");
      }
      const head = context.headSha;
      const commit = async (tree: string, parents: string[], subject: string) =>
        trim(await git(["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", subject]));
      const tree = trim(await git(["rev-parse", `${tracked || head}^{tree}`]));
      const indexCommit = tracked ? trim(await git(["rev-parse", `${tracked}^2`])) : await commit(tree, [head], "Handoff index");
      await git(["read-tree", "--empty"]);
      await git(["--literal-pathspecs", "add", "--force", "--pathspec-from-file=-"], untracked);
      const untrackedTree = trim(await git(["write-tree"]));
      const untrackedCommit = await commit(untrackedTree, [], "Handoff untracked files");
      ref = await commit(tree, [head, indexCommit, untrackedCommit], message);
    }
    if (!ref) throw new Error("Git could not capture the uncommitted changes in this worktree.");
    return { ref, message, path: source, applied: false, dropped: false };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function applyWorktreeEdits(
  target: string,
  stash: ThreadWorkspaceHandoffStashSummary | undefined,
  gitEnv: NodeJS.ProcessEnv | undefined,
): Promise<ThreadWorkspaceHandoffStashSummary | undefined> {
  if (!stash?.ref) return stash;
  await runGit(target, ["stash", "apply", "--index", stash.ref], gitEnv);
  return { ...stash, path: target, applied: true };
}

/** Capture a copy of staged, unstaged and untracked edits without modifying
 * the source checkout, its index, refs/stash or ignored files. */
export async function captureStackLayerEdits(sourcePath: string, expectedHead: string, worktrees: WorktreeInfo[]) {
  const head = trim((await runGit(sourcePath, ["rev-parse", "--verify", "HEAD"])).stdout);
  if (head !== expectedHead) throw new Error("To carry edits, the source worktree must be at the new layer's parent tip.");
  if (!await getDirtyStatus(sourcePath)) return undefined;
  return await snapshotWorktreeEdits({ sourcePath, headSha: head, worktrees }, "PwrAgent stack layer carry", undefined);
}

export async function applyStackLayerEdits(
  target: string, stash: ThreadWorkspaceHandoffStashSummary, expectedHead: string,
): Promise<void> {
  const head = trim((await runGit(target, ["rev-parse", "--verify", "HEAD"])).stdout);
  const changed = () => new Error("The new layer worktree changed before local edits could be carried. Its files were kept.");
  if (head !== expectedHead) throw changed();
  if (await getDirtyStatus(target)) {
    // Recover a crash after stash apply by comparing Git's trees, including
    // the index and untracked parent. Never replay onto different edits.
    const worktrees = (await runGit(target, ["worktree", "list", "--porcelain", "-z"])).stdout.split("\0\0")
      .flatMap((record) => record.startsWith("worktree ") ? [{ path: record.split("\0")[0]!.slice(9) }] : []);
    const current = await snapshotWorktreeEdits({ sourcePath: target, headSha: head, worktrees }, stash.message, undefined);
    const trees = async (ref: string) => {
      const [, ...parents] = trim((await runGit(target, ["rev-list", "--parents", "-1", ref])).stdout).split(" ");
      return trim((await runGit(target, ["rev-parse", ...[ref, ...parents].map((sha) => `${sha}^{tree}`)])).stdout);
    };
    if (!current.ref || !stash.ref || await trees(current.ref) !== await trees(stash.ref)) throw changed();
    return;
  }
  await applyWorktreeEdits(target, stash, undefined);
}

async function getDirtyStatus(
  workspacePath: string,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<string> {
  // A linked worktree nested in this checkout is another checkout, not a
  // change: it must not block a handoff or produce an empty stash.
  const statusEnv = buildPwrAgentChildProcessEnv(gitEnv ?? process.env, { GIT_OPTIONAL_LOCKS: "0" });
  return trim(await readStatusWithoutNestedWorktrees({
    cwd: workspacePath,
    git: async (args) => (await runGit(workspacePath, args, statusEnv)).stdout,
    statusArgs: ["status", "--porcelain", "--untracked-files=normal"],
    realpath: (value) => realpath(value),
  }));
}

async function assertLocalCleanForDestinationHandoff(
  repositoryPath: string,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  if (await getDirtyStatus(repositoryPath, gitEnv)) {
    throw new Error(
      "Local has dirty tracked or untracked changes. Commit, stash, or discard them before handing a worktree back to Local.",
    );
  }
}

async function dropStashByCommit(
  cwd: string,
  commit: string,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  const stashList = (
    await runGit(cwd, ["stash", "list", "--format=%H%x00%gd"], gitEnv)
  ).stdout.split("\n");
  const match = stashList.flatMap((line) => {
    const [sha, ref] = line.split("\0");
    return sha === commit && ref ? [ref] : [];
  })[0];

  if (!match) {
    return;
  }

  await runGit(cwd, ["stash", "drop", match], gitEnv);
}

async function validateBranchName(
  cwd: string,
  branch: string,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    await runGit(cwd, ["check-ref-format", "--branch", branch], gitEnv);
  } catch {
    throw new Error(`Invalid branch name: ${branch}`);
  }
}

async function branchExists(
  cwd: string,
  branch: string,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await runGit(
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      gitEnv,
    );
    return true;
  } catch {
    return false;
  }
}

async function applyVerifyAndDropStash(
  cwd: string,
  stash: ThreadWorkspaceHandoffStashSummary | undefined,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<ThreadWorkspaceHandoffStashSummary | undefined> {
  if (!stash?.ref) {
    return stash;
  }

  await runGit(cwd, ["stash", "apply", stash.ref], gitEnv);
  await dropStashByCommit(cwd, stash.ref, gitEnv);

  return {
    ...stash,
    path: cwd,
    applied: true,
    dropped: true,
  };
}

export class GitWorkspaceHandoffService {
  private readonly worktreeArchiveService: WorktreeArchiveService;
  private readonly resolveStorage: () => Promise<DesktopWorktreeStorageLocation>;
  private readonly resolveWorktreeFolder: () => Promise<DesktopWorktreeFolder | undefined>;
  private readonly gitEnv?: NodeJS.ProcessEnv;
  private readonly homeDir: string | undefined;

  constructor(options: WorkspaceHandoffServiceOptions = {}) {
    this.worktreeArchiveService =
      options.worktreeArchiveService ?? new WorktreeArchiveService();
    const resolveStorage = options.resolveWorktreeStorage;
    this.resolveStorage = async () =>
      (await resolveStorage?.()) ?? DESKTOP_WORKTREE_STORAGE_DEFAULT;
    const resolveWorktreeFolder = options.resolveWorktreeFolder;
    this.resolveWorktreeFolder = async () => await resolveWorktreeFolder?.();
    this.gitEnv = options.gitEnv;
    this.homeDir = options.homeDir;
  }

  /** `git worktree add <addArgs>` with the drive lock (see managed-worktree.ts). */
  private async addWorktree(repositoryPath: string, worktreePath: string, addArgs: string[]): Promise<void> {
    await addManagedWorktree({
      repoRoot: repositoryPath,
      worktreePath,
      addArgs,
      git: (args) => runGit(repositoryPath, args, this.gitEnv),
    });
  }

  async handoff(params: HandoffParams): Promise<HandoffThreadWorkspaceResponse> {
    const response =
      params.baseRef?.trim()
        ? await this.handoffToFreshWorktree(params)
        : params.direction === "to-project"
        ? await this.handoffToProject(params)
        : params.direction === "local-to-worktree"
          ? await this.handoffLocalToWorktree(params)
          : await this.handoffFromWorktree(params);
    return normalizeHandoffResponseIdentifiers(response);
  }

  private async handoffFromWorktree(params: HandoffParams): Promise<HandoffThreadWorkspaceResponse> {
    const context = await this.buildContext(params);
    const toNewWorktree = params.direction === "worktree-to-worktree";
    if (path.resolve(context.repositoryPath) === path.resolve(context.sourcePath)) {
      throw new Error(`${toNewWorktree ? "Worktree-to-worktree" : "Worktree-to-local"} handoff must start from a worktree.`);
    }
    const handoff = (source: HandoffSourceWorktreeAccess) => toNewWorktree
      ? this.handoffWorktreeToNewWorktree(params, context, source)
      : this.handoffWorktreeToLocal(params, context, source);
    return params.withSourceWorktreeAccess
      ? await params.withSourceWorktreeAccess(context.sourcePath, handoff)
      : await handoff({});
  }

  private async handoffToProject(params: HandoffParams): Promise<HandoffThreadWorkspaceResponse> {
    if (!params.targetPath?.trim() || !path.isAbsolute(params.targetPath.trim())) {
      throw new Error("Move to Project requires an absolute destination directory.");
    }
    let targetPath = await realpath(params.targetPath.trim());
    if (!(await stat(targetPath)).isDirectory()) {
      throw new Error("Move to Project requires an existing directory.");
    }
    const inspection = await inspectGitWorkspace(targetPath, { env: this.gitEnv });
    if (inspection.kind !== "worktree") {
      throw new Error("Select a Git project checkout or worktree as the destination.");
    }
    const worktrees = parseWorktreeList(
      (await runGit(targetPath, ["worktree", "list", "--porcelain"], this.gitEnv)).stdout,
    );
    const repositoryPath = worktrees[0]?.path;
    if (!repositoryPath) {
      throw new Error("Cannot resolve the destination repository.");
    }
    const workspacePath = trim(
      (await runGit(targetPath, ["rev-parse", "--show-toplevel"], this.gitEnv)).stdout,
    );
    if (path.resolve(workspacePath) !== path.resolve(targetPath)) {
      throw new Error("Select the root of the destination checkout or worktree.");
    }
    let createdWorktree = false;
    if (path.resolve(repositoryPath) === path.resolve(targetPath)) {
      // A project root identifies the repository. Keep the conversation in
      // its already-linked worktree instead of silently switching to Local.
      const linkedPaths = await Promise.all((params.workspacePaths ?? [])
        .map((workspacePath) => realpath(workspacePath).catch(() => undefined)));
      const candidates = worktrees.filter((worktree) =>
        path.resolve(worktree.path) !== path.resolve(repositoryPath)
        && linkedPaths.some((linkedPath) => linkedPath && path.resolve(linkedPath) === path.resolve(worktree.path)),
      );
      if (candidates.length > 1) {
        throw new Error("This thread has multiple worktrees in the destination project. Select the worktree root to continue in.");
      }
      if (candidates[0]) {
        targetPath = candidates[0].path;
      } else if (params.sourceWorkMode === "worktree") {
        targetPath = await computeWorktreePath({
          backend: params.backend, repoRoot: repositoryPath,
          storage: await this.resolveStorage(), worktreeFolder: await this.resolveWorktreeFolder(),
          homeDir: this.homeDir, timestamp: params.now,
        });
        try {
          await this.addWorktree(repositoryPath, targetPath, ["--detach", targetPath, "HEAD"]);
        } catch (error) {
          await releaseReservationAndRethrow(targetPath, error);
        }
        createdWorktree = true;
      }
    }
    const isWorktree = path.resolve(repositoryPath) !== path.resolve(targetPath);
    const knownDirectories = isWorktree && !createdWorktree
      ? await Promise.all((params.workspaceDirectories ?? [])
          .filter((directory) => directory.kind === "worktree")
          .map(async (directory) => ({
            path: await realpath(directory.worktreePath ?? directory.path).catch(() => undefined),
            ownership: directory.worktreeOwnership,
          })))
      : [];
    const targetDirectories = knownDirectories.filter((directory) =>
      directory.path && path.resolve(directory.path) === path.resolve(targetPath),
    );
    const threadOwnsWorktree = createdWorktree
      || (targetDirectories.length > 0 && targetDirectories.every((directory) => directory.ownership !== "external"));
    const branch = createdWorktree ? "HEAD" : targetPath === workspacePath
      ? inspection.branch
      : trim((await runGit(targetPath, ["rev-parse", "--abbrev-ref", "HEAD"], this.gitEnv)).stdout);
    return {
      backend: params.backend,
      threadId: params.threadId,
      direction: "to-project",
      workMode: isWorktree ? "worktree" : "local",
      branch,
      repositoryPath,
      targetPath,
      linkedDirectory: {
        id: `pwragent-handoff:${params.backend}:${params.threadId}`,
        label: pathBaseName(repositoryPath),
        path: repositoryPath,
        kind: isWorktree ? "worktree" : "local",
        ...(isWorktree ? {
          worktreePath: targetPath,
          ...(!threadOwnsWorktree ? { worktreeOwnership: "external" as const } : {}),
        } : {}),
      },
      warnings: [],
      completedAt: params.now ?? Date.now(),
    };
  }

  private async buildContext(params: HandoffParams): Promise<HandoffContext> {
    const rawSourcePath = params.sourcePath ?? params.repositoryPath;
    if (!rawSourcePath?.trim()) {
      throw new Error("Workspace handoff requires a source path.");
    }
    const sourcePath = await realpath(path.resolve(rawSourcePath));
    const repositoryPath = await realpath(
      path.resolve(
        params.repositoryPath ??
          trim(
            (await runGit(
              sourcePath,
              ["rev-parse", "--show-toplevel"],
              this.gitEnv,
            )).stdout,
          ),
      ),
    );
    const worktrees = parseWorktreeList(
      (await runGit(repositoryPath, ["worktree", "list", "--porcelain"], this.gitEnv))
        .stdout,
    );
    const observedBranch = sanitizeBranchName(
      trim(
        (await runGit(
          sourcePath,
          ["rev-parse", "--abbrev-ref", "HEAD"],
          this.gitEnv,
        )).stdout,
      ),
    );
    const branch =
      observedBranch === "HEAD"
        ? "HEAD"
        : sanitizeBranchName(params.sourceBranch ?? "") || observedBranch;
    const headSha = trim(
      (await runGit(
        sourcePath,
        ["rev-parse", "--verify", "HEAD^{commit}"],
        this.gitEnv,
      )).stdout,
    );

    if (!branch) {
      throw new Error("Workspace handoff requires a named source branch.");
    }

    if (!findWorktree(worktrees, sourcePath)) {
      throw new Error(`Source workspace is not registered with Git: ${sourcePath}`);
    }

    return {
      backend: params.backend,
      headSha,
      threadId: params.threadId,
      repositoryPath,
      sourcePath,
      branch,
      worktrees,
      now: params.now ?? Date.now(),
    };
  }

  private async handoffLocalToWorktree(
    params: HandoffParams,
  ): Promise<HandoffThreadWorkspaceResponse> {
    const context = await this.buildContext(params);
    if (path.resolve(context.repositoryPath) !== path.resolve(context.sourcePath)) {
      throw new Error("Local-to-worktree handoff must start from the local checkout.");
    }

    const strategy = params.strategy ?? "move-branch";
    if (strategy === "detached-changes") {
      return await this.handoffLocalChangesToDetachedWorktree(params, context);
    }
    if (strategy === "new-branch") {
      return await this.handoffLocalChangesToNewBranchWorktree(params, context);
    }

    if (context.branch === "HEAD") {
      throw new Error("Local-to-worktree handoff requires a named source branch.");
    }

    ensureBranchNotCheckedOutElsewhere({
      allowedPath: context.sourcePath,
      branch: context.branch,
      worktrees: context.worktrees,
    });

    const rawLeaveLocalBranch = params.leaveLocalBranch?.trim() ?? "";
    const leaveLocalDetached = rawLeaveLocalBranch === DETACHED_HEAD_LEAVE_LOCAL_BRANCH;
    const leaveLocalBranch = leaveLocalDetached
      ? DETACHED_HEAD_LEAVE_LOCAL_BRANCH
      : sanitizeBranchName(rawLeaveLocalBranch);
    if (!leaveLocalBranch) {
      throw new Error("Choose a branch to leave in Local before handoff.");
    }
    if (!leaveLocalDetached && leaveLocalBranch === context.branch) {
      throw new Error("Local cannot be left on the same branch being moved.");
    }

    const storage = await this.resolveStorage();
    const targetPath = await computeWorktreePath({
      backend: context.backend,
      repoRoot: context.repositoryPath,
      storage,
      worktreeFolder: await this.resolveWorktreeFolder(),
      homeDir: this.homeDir,
      timestamp: context.now,
    });

    const warnings = ["Ignored files are not preserved by workspace handoff."];
    if (leaveLocalDetached) {
      warnings.push("Local was left on a detached HEAD at the moved branch commit.");
    }
    const sourceStash = await createNamedStashIfDirty({
      gitEnv: this.gitEnv,
      path: context.sourcePath,
      message: this.buildStashMessage(context, "source"),
    }).catch((error) => releaseReservationAndRethrow(targetPath, error));
    await runGit(
      context.sourcePath,
      leaveLocalDetached
        ? ["switch", "--detach", context.headSha]
        : ["switch", leaveLocalBranch],
      this.gitEnv,
    ).catch((error) => releaseReservationAndRethrow(targetPath, error));
    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await this.addWorktree(context.repositoryPath, targetPath, [targetPath, context.branch]);
    } catch (error) {
      await releaseWorktreePathReservation(targetPath);
      throw error;
    }
    const appliedSourceStash = await applyVerifyAndDropStash(
      targetPath,
      sourceStash,
      this.gitEnv,
    );

    const linkedDirectory = this.buildLinkedDirectory({
      context,
      kind: "worktree",
      targetPath,
    });

    return {
      backend: context.backend,
      threadId: context.threadId,
      direction: "local-to-worktree",
      strategy: "move-branch",
      workMode: "worktree",
      branch: context.branch,
      repositoryPath: context.repositoryPath,
      targetPath,
      linkedDirectory,
      sourceStash: appliedSourceStash,
      warnings,
      completedAt: context.now,
    };
  }

  private async handoffLocalChangesToNewBranchWorktree(
    params: HandoffParams,
    context: HandoffContext,
    source?: HandoffSourceWorktreeAccess,
  ): Promise<HandoffThreadWorkspaceResponse> {
    const baseSha = context.headSha;
    const newBranchName = (params.newBranchName ?? "").trim();
    if (!newBranchName) {
      throw new Error("Choose a new branch name for handoff.");
    }
    if (newBranchName === context.branch) {
      throw new Error("New branch name must differ from the current branch.");
    }
    await validateBranchName(context.repositoryPath, newBranchName, this.gitEnv);
    if (await branchExists(context.repositoryPath, newBranchName, this.gitEnv)) {
      throw new Error(`Branch ${newBranchName} already exists.`);
    }

    const storage = await this.resolveStorage();
    const targetPath = await computeWorktreePath({
      backend: context.backend,
      repoRoot: context.repositoryPath,
      storage,
      worktreeFolder: await this.resolveWorktreeFolder(),
      homeDir: this.homeDir,
      timestamp: context.now,
    });

    const warnings = [
      ...(source?.keepReason ? [] : ["Ignored files are not preserved by workspace handoff."]),
      `The new worktree starts from ${context.branch} at the current commit.`,
    ];
    const sourceStash = await this.captureSourceChanges(context, source)
      .catch((error) => releaseReservationAndRethrow(targetPath, error));
    if (!sourceStash && !source?.keepReason) {
      warnings.push("No dirty non-ignored changes were available to move.");
    }

    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await this.addWorktree(context.repositoryPath, targetPath, ["-b", newBranchName, targetPath, baseSha]);
    } catch (error) {
      await releaseWorktreePathReservation(targetPath);
      throw error;
    }
    const apply = source ? applyWorktreeEdits : applyVerifyAndDropStash;
    const appliedSourceStash = await apply(targetPath, sourceStash, this.gitEnv);

    const linkedDirectory = this.buildLinkedDirectory({
      context,
      kind: "worktree",
      targetPath,
    });

    return {
      backend: context.backend,
      threadId: context.threadId,
      direction: params.direction,
      strategy: "new-branch",
      workMode: "worktree",
      branch: newBranchName,
      baseSha,
      repositoryPath: context.repositoryPath,
      targetPath,
      linkedDirectory,
      sourceStash: appliedSourceStash,
      warnings,
      completedAt: context.now,
    };
  }

  private async handoffLocalChangesToDetachedWorktree(
    params: HandoffParams,
    context: HandoffContext,
    source?: HandoffSourceWorktreeAccess,
  ): Promise<HandoffThreadWorkspaceResponse> {
    const baseSha = context.headSha;
    const storage = await this.resolveStorage();
    const targetPath = await computeWorktreePath({
      backend: context.backend,
      repoRoot: context.repositoryPath,
      storage,
      worktreeFolder: await this.resolveWorktreeFolder(),
      homeDir: this.homeDir,
      timestamp: context.now,
    });

    const warnings = [
      ...(source?.keepReason ? [] : ["Ignored files are not preserved by workspace handoff."]),
      "The new worktree starts detached at the current branch tip.",
    ];
    const sourceStash = await this.captureSourceChanges(context, source)
      .catch((error) => releaseReservationAndRethrow(targetPath, error));
    if (!sourceStash && !source?.keepReason) {
      warnings.push("No dirty non-ignored changes were available to move.");
    }

    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await this.addWorktree(context.repositoryPath, targetPath, ["--detach", targetPath, baseSha]);
    } catch (error) {
      await releaseWorktreePathReservation(targetPath);
      throw error;
    }
    const apply = source ? applyWorktreeEdits : applyVerifyAndDropStash;
    const appliedSourceStash = await apply(targetPath, sourceStash, this.gitEnv);

    const linkedDirectory = this.buildLinkedDirectory({
      context,
      kind: "worktree",
      targetPath,
    });

    return {
      backend: context.backend,
      threadId: context.threadId,
      direction: params.direction,
      strategy: "detached-changes",
      workMode: "worktree",
      baseSha,
      repositoryPath: context.repositoryPath,
      targetPath,
      linkedDirectory,
      sourceStash: appliedSourceStash,
      warnings,
      completedAt: context.now,
    };
  }

  private async handoffWorktreeToNewWorktree(
    params: HandoffParams,
    context: HandoffContext,
    source: HandoffSourceWorktreeAccess,
  ): Promise<HandoffThreadWorkspaceResponse> {
    const strategy = params.strategy ?? "detached-changes";
    if (strategy === "move-branch" && source.keepReason && source.keepKind !== "shared" && source.keepKind !== "external") {
      // Nobody is known to keep it, so its branch must not be switched blind.
      throw new Error(`Could not confirm who still uses this worktree, so its branch was left alone and nothing moved. ${source.keepReason} Try again.`);
    }
    const keptByLock = params.keepSourceWorktree || source.keepReason
      ? undefined
      : await this.lockKeepingSource(context, params.approvedLockReason);
    const moved = strategy === "new-branch"
      ? await this.handoffLocalChangesToNewBranchWorktree(params, context, source)
      : strategy === "detached-changes"
        ? await this.handoffLocalChangesToDetachedWorktree(params, context, source)
        : await this.moveWorktreeBranchToNewWorktree(
          context,
          source,
          // Only a source that stays on disk has a checkout worth choosing.
          source.keepReason || params.keepSourceWorktree ? params.leaveSourceBranch : undefined,
        );
    if (source.keepReason) {
      return { ...moved, warnings: [...moved.warnings, keptWorktreeWarning(source.keepReason)] };
    }
    if (params.keepSourceWorktree) {
      return {
        ...moved,
        warnings: [...moved.warnings, "The previous worktree was created outside PwrAgent, so it was left on disk."],
      };
    }
    const { archivedSourceWorktree, keptSourceWorktree, warning } = await this.archiveMovedSource(context, keptByLock, params, source);
    return {
      ...moved,
      ...(archivedSourceWorktree ? { archivedSourceWorktree } : {}),
      ...(keptSourceWorktree ? { keptSourceWorktree } : {}),
      warnings: warning ? [...moved.warnings, warning] : moved.warnings,
    };
  }

  /**
   * Starts a new worktree at `baseRef` and moves only the thread. The source
   * checkout or worktree keeps its branch and its uncommitted changes, and
   * nothing is archived now: they may belong to someone else. The registry
   * keeps a source worktree the thread owns tracked until thread archive.
   */
  private async handoffToFreshWorktree(
    params: HandoffParams,
  ): Promise<HandoffThreadWorkspaceResponse> {
    if (params.direction !== "local-to-worktree" && params.direction !== "worktree-to-worktree") {
      throw new Error("A base branch applies only to a handoff into a new worktree.");
    }
    const strategy = params.strategy ?? "detached-changes";
    if (strategy === "move-branch") {
      throw new Error("Moving the current branch cannot start from a base branch. Choose a detached or new-branch handoff.");
    }
    const context = await this.buildContext(params);
    const fromWorktree = path.resolve(context.repositoryPath) !== path.resolve(context.sourcePath);
    if (fromWorktree !== (params.direction === "worktree-to-worktree")) {
      throw new Error(fromWorktree
        ? "Local-to-worktree handoff must start from the local checkout."
        : "Worktree-to-worktree handoff must start from a worktree.");
    }
    const baseRef = params.baseRef!.trim();
    let baseSha: string;
    try {
      baseSha = trim((await runGit(
        context.repositoryPath,
        ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseRef}^{commit}`],
        this.gitEnv,
      )).stdout);
    } catch {
      throw new Error(`Base branch ${baseRef} was not found in this repository.`);
    }
    if (!baseSha) throw new Error(`Base branch ${baseRef} was not found in this repository.`);
    const newBranchName = strategy === "new-branch" ? (params.newBranchName ?? "").trim() : "";
    if (strategy === "new-branch") {
      if (!newBranchName) throw new Error("Choose a new branch name for handoff.");
      await validateBranchName(context.repositoryPath, newBranchName, this.gitEnv);
      if (await branchExists(context.repositoryPath, newBranchName, this.gitEnv)) {
        throw new Error(`Branch ${newBranchName} already exists.`);
      }
    }

    const targetPath = await computeWorktreePath({
      backend: context.backend,
      repoRoot: context.repositoryPath,
      storage: await this.resolveStorage(),
      worktreeFolder: await this.resolveWorktreeFolder(),
      homeDir: this.homeDir,
      timestamp: context.now,
    });
    const sourceDirty = await getDirtyStatus(context.sourcePath, this.gitEnv)
      .catch((error) => releaseReservationAndRethrow(targetPath, error));
    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await this.addWorktree(
        context.repositoryPath,
        targetPath,
        newBranchName ? ["-b", newBranchName, targetPath, baseSha] : ["--detach", targetPath, baseSha],
      );
    } catch (error) {
      await releaseWorktreePathReservation(targetPath);
      throw error;
    }

    return {
      backend: context.backend,
      threadId: context.threadId,
      direction: params.direction,
      strategy,
      workMode: "worktree",
      ...(newBranchName ? { branch: newBranchName } : {}),
      baseSha,
      repositoryPath: context.repositoryPath,
      targetPath,
      linkedDirectory: this.buildLinkedDirectory({ context, kind: "worktree", targetPath }),
      warnings: [
        `The new worktree starts at ${baseRef}.`,
        ...(sourceDirty ? [`Uncommitted changes stayed in ${context.sourcePath}.`] : []),
        ...(!fromWorktree ? []
          : params.keepSourceWorktree
            ? ["The previous worktree was created outside PwrAgent, so it was left on disk."]
            // Claude and ACP thread archive keeps every worktree.
            : context.backend !== "codex"
              ? ["The previous worktree stays on disk."]
              : ["The previous worktree stays on disk. Archiving this thread checkpoints and removes it."]),
      ],
      completedAt: context.now,
    };
  }

  /**
   * Checks the worktree's branch out in a new worktree. The old one is left
   * detached at the moved commit, or on `leaveBranch` when it stays on disk
   * for another thread.
   */
  private async moveWorktreeBranchToNewWorktree(
    context: HandoffContext,
    source: HandoffSourceWorktreeAccess,
    leaveBranch?: string,
  ): Promise<HandoffThreadWorkspaceResponse> {
    if (context.branch === "HEAD") {
      throw new Error("Moving the branch requires a named branch. Choose a detached or new-branch handoff instead.");
    }
    ensureBranchNotCheckedOutElsewhere({
      allowedPath: context.sourcePath,
      branch: context.branch,
      worktrees: context.worktrees,
    });
    const leave = await this.resolveLeaveSourceBranch(context, leaveBranch);
    const sourceDirty = source.keepReason || leave !== DETACHED_HEAD_LEAVE_LOCAL_BRANCH
      ? await getDirtyStatus(context.sourcePath, this.gitEnv)
      : "";
    if (sourceDirty && source.keepReason) {
      // Those changes may be the other thread's: never carry them off.
      throw new Error(`${source.keepReason} Its uncommitted changes cannot move with the branch. Commit or stash them there first, or choose Start Fresh from a Branch.`);
    }
    if (sourceDirty) {
      // The handoff copies the edits; switching would also carry them onto another branch.
      throw new Error(`The previous worktree has uncommitted changes, so it cannot switch to ${leave}. Leave it on Detached HEAD, or commit or stash them there first.`);
    }
    const targetPath = await computeWorktreePath({
      backend: context.backend,
      repoRoot: context.repositoryPath,
      storage: await this.resolveStorage(),
      worktreeFolder: await this.resolveWorktreeFolder(),
      homeDir: this.homeDir,
      timestamp: context.now,
    });
    const sourceStash = await this.captureSourceChanges(context, source)
      .catch((error) => releaseReservationAndRethrow(targetPath, error));
    // Free the branch so the new worktree can check it out.
    await runGit(
      context.sourcePath,
      leave === DETACHED_HEAD_LEAVE_LOCAL_BRANCH ? ["switch", "--detach"] : ["switch", leave],
      this.gitEnv,
      source.assertExclusive,
    ).catch((error) => releaseReservationAndRethrow(targetPath, error));
    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await this.addWorktree(context.repositoryPath, targetPath, [targetPath, context.branch]);
    } catch (error) {
      await releaseWorktreePathReservation(targetPath);
      // Nothing moved: give the old worktree its branch back, since another
      // thread may still work there. The add's error is the one to report.
      await runGit(context.sourcePath, ["switch", context.branch], this.gitEnv).catch(() => undefined);
      throw error;
    }
    const appliedSourceStash = await applyWorktreeEdits(
      targetPath,
      sourceStash,
      this.gitEnv,
    );
    return {
      backend: context.backend,
      threadId: context.threadId,
      direction: "worktree-to-worktree",
      strategy: "move-branch",
      workMode: "worktree",
      branch: context.branch,
      repositoryPath: context.repositoryPath,
      targetPath,
      linkedDirectory: this.buildLinkedDirectory({
        context,
        kind: "worktree",
        targetPath,
      }),
      sourceStash: appliedSourceStash,
      warnings: [
        "Ignored files are not preserved by workspace handoff.",
        ...(leaveBranch === undefined
          ? []
          : [leave === DETACHED_HEAD_LEAVE_LOCAL_BRANCH
            ? "The previous worktree was left on a detached HEAD at the moved commit."
            : `The previous worktree was left on ${leave}.`]),
      ],
      completedAt: context.now,
    };
  }

  /** A branch the old worktree can check out instead of the moved one, or detached HEAD. */
  private async resolveLeaveSourceBranch(context: HandoffContext, raw: string | undefined): Promise<string> {
    const requested = raw?.trim() ?? "";
    if (!requested || requested === DETACHED_HEAD_LEAVE_LOCAL_BRANCH) return DETACHED_HEAD_LEAVE_LOCAL_BRANCH;
    const branch = sanitizeBranchName(requested);
    // Sanitizing must not turn an invalid name into some other real branch.
    if (!branch || branch !== requested.replace(/^refs\/heads\//, "")) {
      throw new Error(`Branch ${requested} was not found in this repository.`);
    }
    if (branch === context.branch) {
      throw new Error("The previous worktree cannot be left on the branch being moved.");
    }
    if (!await branchExists(context.repositoryPath, branch, this.gitEnv)) {
      throw new Error(`Branch ${requested} was not found in this repository.`);
    }
    ensureBranchNotCheckedOutElsewhere({ allowedPath: context.sourcePath, branch, worktrees: context.worktrees });
    return branch;
  }

  /**
   * Local branches this worktree had checked out before, newest first, from
   * its own HEAD reflog. Only ones it could switch to now: they still exist
   * and no worktree, this one included, has them checked out.
   */
  async readWorktreeRecentBranches(worktreePath: string, limit = 5): Promise<string[]> {
    const [reflog, worktreeList] = await Promise.all([
      runGit(worktreePath, ["reflog", "show", "-n", "200", "--format=%gs", "HEAD"], this.gitEnv),
      runGit(worktreePath, ["worktree", "list", "--porcelain"], this.gitEnv),
    ]);
    const held = new Set(parseWorktreeList(worktreeList.stdout).flatMap((worktree) => worktree.branch ? [worktree.branch] : []));
    // Resolve only these names. for-each-ref scans every loose branch file
    // under refs/heads, even with patterns: 300 ms at 16k loose branches.
    const candidates = listReflogCheckoutBranches(reflog.stdout)
      // A detached HEAD logs its commit id; it is not a branch to offer.
      .filter((name) => !held.has(name) && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(name))
      .slice(0, RECENT_BRANCH_CANDIDATES);
    if (!candidates.length) return [];
    // Full ref names, so a tag that shares a branch's name cannot shadow it.
    // One output line per input line, in order: "<id>" or "<ref> missing".
    const resolved = await runGitCommand(worktreePath, ["cat-file", "--batch-check=%(objectname)"], {
      env: buildPwrAgentChildProcessEnv(this.gitEnv ?? process.env),
      input: candidates.map((name) => `refs/heads/${name}\n`).join(""),
    });
    const lines = resolved.stdout.split("\n");
    return candidates.filter((_, index) => {
      const line = lines[index]?.trim();
      return Boolean(line) && !line!.endsWith(" missing");
    }).slice(0, limit);
  }


  private async handoffWorktreeToLocal(
    params: HandoffParams,
    context: HandoffContext,
    source: HandoffSourceWorktreeAccess,
  ): Promise<HandoffThreadWorkspaceResponse> {
    // Before any Git state moves: someone else's lock decides now whether the
    // source is archived afterwards, so the handoff never fails after the
    // branch has already switched.
    const keptByLock = source.keepReason ? undefined : await this.lockKeepingSource(context, params.approvedLockReason);
    if (context.branch === "HEAD") {
      return await this.handoffDetachedWorktreeToLocal(context, keptByLock, params, source);
    }

    if (source.keepReason) {
      throw new Error(`${source.keepReason} Use Handoff to New Worktree instead: Handoff Current Branch leaves this worktree in place on a branch you choose, and Start Fresh from a Branch leaves its branch and changes in place.`);
    }
    ensureBranchNotCheckedOutElsewhere({
      allowedPath: context.sourcePath,
      branch: context.branch,
      worktrees: context.worktrees,
    });

    const warnings = ["Ignored files are not preserved by workspace handoff."];
    await assertLocalCleanForDestinationHandoff(context.repositoryPath, this.gitEnv);
    const sourceStash = await this.captureSourceChanges(context, source);

    await runGit(context.sourcePath, ["switch", "--detach"], this.gitEnv, source.assertExclusive);
    await runGit(context.repositoryPath, ["switch", context.branch], this.gitEnv);
    const appliedSourceStash = await applyWorktreeEdits(
      context.repositoryPath,
      sourceStash,
      this.gitEnv,
    );
    const { archivedSourceWorktree, keptSourceWorktree, warning } = await this.archiveMovedSource(context, keptByLock, params, source);

    const linkedDirectory = this.buildLinkedDirectory({
      context,
      kind: "local",
      targetPath: context.repositoryPath,
    });

    return {
      backend: context.backend,
      threadId: context.threadId,
      direction: "worktree-to-local",
      strategy: "move-branch",
      workMode: "local",
      branch: context.branch,
      repositoryPath: context.repositoryPath,
      targetPath: context.repositoryPath,
      linkedDirectory,
      ...(archivedSourceWorktree ? { archivedSourceWorktree } : {}),
      ...(keptSourceWorktree ? { keptSourceWorktree } : {}),
      sourceStash: appliedSourceStash,
      warnings: warning ? [...warnings, warning] : warnings,
      completedAt: context.now,
    };
  }

  private async handoffDetachedWorktreeToLocal(
    context: HandoffContext,
    keptByLock: WorktreeLockedKept | undefined,
    params: HandoffParams,
    source: HandoffSourceWorktreeAccess,
  ): Promise<HandoffThreadWorkspaceResponse> {
    const warnings = [
      ...(source.keepReason ? [] : ["Ignored files are not preserved by workspace handoff."]),
      "Local will be left on a detached HEAD at the moved worktree commit.",
    ];
    await assertLocalCleanForDestinationHandoff(context.repositoryPath, this.gitEnv);
    const sourceStash = await this.captureSourceChanges(context, source);

    await runGit(
      context.repositoryPath,
      ["switch", "--detach", context.headSha],
      this.gitEnv,
    );
    const appliedSourceStash = await applyWorktreeEdits(
      context.repositoryPath,
      sourceStash,
      this.gitEnv,
    );
    const { archivedSourceWorktree, keptSourceWorktree, warning } = await this.archiveMovedSource(context, keptByLock, params, source);

    const linkedDirectory = this.buildLinkedDirectory({
      context,
      kind: "local",
      targetPath: context.repositoryPath,
    });

    return {
      backend: context.backend,
      threadId: context.threadId,
      direction: "worktree-to-local",
      strategy: "detached-changes",
      workMode: "local",
      baseSha: context.headSha,
      repositoryPath: context.repositoryPath,
      targetPath: context.repositoryPath,
      linkedDirectory,
      ...(archivedSourceWorktree ? { archivedSourceWorktree } : {}),
      ...(keptSourceWorktree ? { keptSourceWorktree } : {}),
      sourceStash: appliedSourceStash,
      warnings: warning ? [...warnings, warning] : warnings,
      completedAt: context.now,
    };
  }

  /**
   * Someone else's lock on the source worktree, unless the operator approved
   * it as it reads now. Read before any Git state moves.
   */
  private async lockKeepingSource(
    context: HandoffContext,
    approvedLockReason: string | undefined,
  ): Promise<WorktreeLockedKept | undefined> {
    // An unreadable pointer is left to the archive, whose admission reads
    // the lock again and keeps the checkout on someone else's.
    const lock = await readWorktreeLockAt(context.sourcePath).catch(() => ({ holder: "none" as const }));
    if (lock.holder !== "other" || lockApprovalMatches(lock, approvedLockReason)) return undefined;
    return keptSource(context, lock.reason ?? "");
  }

  /**
   * After the move: archive the source, or keep it when someone else's lock
   * holds it. The handoff has already moved Git state, so nothing here may
   * fail it: a lock that changed since the check keeps the worktree (typed),
   * and any other archive failure leaves it on disk with a warning, as a
   * handoff to a new worktree does.
   */
  private async archiveMovedSource(
    context: HandoffContext,
    keptByLock: WorktreeLockedKept | undefined,
    params: HandoffParams,
    source: HandoffSourceWorktreeAccess,
  ): Promise<{ archivedSourceWorktree?: WorktreeSnapshotSummary; keptSourceWorktree?: WorktreeLockedKept; warning?: string }> {
    if (source.keepReason) return { warning: keptWorktreeWarning(source.keepReason) };
    if (keptByLock) return { keptSourceWorktree: keptByLock };
    try {
      const archivedSourceWorktree = await this.worktreeArchiveService.archive({
        backend: context.backend,
        threadId: context.threadId,
        repositoryPath: context.repositoryPath,
        worktreePath: context.sourcePath,
        now: context.now,
        ...approvalFor(params.approvedLockReason),
        ...(source.beforeRemove ? { beforeRemove: source.beforeRemove, verifyCheckoutIdentity: true, rollbackSnapshotOnRefusal: true } : {}),
      });
      return { archivedSourceWorktree };
    } catch (error) {
      if (error instanceof WorktreeLockedError) return { keptSourceWorktree: keptSource(context, error.lockReason) };
      return { warning: `The previous worktree was left on disk: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async captureSourceChanges(
    context: HandoffContext,
    source?: HandoffSourceWorktreeAccess,
  ): Promise<ThreadWorkspaceHandoffStashSummary | undefined> {
    const message = this.buildStashMessage(context, "source");
    if (!source) return await createNamedStashIfDirty({ path: context.sourcePath, gitEnv: this.gitEnv, message });
    if (!await getDirtyStatus(context.sourcePath, this.gitEnv)) return undefined;
    if (source.keepReason) {
      throw new Error(`The handoff could not transfer uncommitted changes. ${source.keepReason} In Handoff to New Worktree, choose Start Fresh from a Branch to move only the thread.`);
    }
    return await snapshotWorktreeEdits(context, message, this.gitEnv);
  }

  private buildStashMessage(
    context: HandoffContext,
    kind: "source" | "destination",
  ): string {
    return [
      "pwragent handoff",
      kind,
      `${context.backend}:${context.threadId}`,
      context.branch,
      String(context.now),
    ].join(" ");
  }

  private buildLinkedDirectory(params: {
    context: HandoffContext;
    kind: LinkedDirectorySummary["kind"];
    targetPath: string;
  }): LinkedDirectorySummary {
    return {
      id: `pwragent-handoff:${params.context.backend}:${params.context.threadId}`,
      kind: params.kind,
      label: pathBaseName(params.context.repositoryPath),
      path: params.context.repositoryPath,
      worktreePath: params.kind === "worktree" ? params.targetPath : undefined,
    };
  }
}

function approvalFor(approvedLockReason: string | undefined): { approvedLockReason?: string } {
  return approvedLockReason !== undefined ? { approvedLockReason } : {};
}

function keptSource(context: HandoffContext, lockReason: string): WorktreeLockedKept {
  return { reason: "worktree-locked", worktreePath: context.sourcePath, lockReason };
}

function keptWorktreeWarning(reason: string): string {
  return `${reason} The previous worktree and its changes were left in place.`;
}
