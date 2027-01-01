import { FACTORY_WORKTREE_SNAPSHOT_REF_PREFIX } from "@pwragent/shared/factory-delivery-loop";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdtemp, mkdir, open, readFile, readdir, realpath, rm, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AppServerBackendKind,
  WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { ThreadMaintenanceRunStage } from "@pwragent/shared/thread-maintenance";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import type { GitSubprocessPurpose } from "../diagnostics/git-subprocess-diagnostics";
import { runGitCommand } from "./git-executable";
import { withWorktreeTerminalsClosed } from "../terminal/worktree-terminals";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { sameRegisteredWorktree, worktreeDirectoryIdentity, worktreeDirectoryIdentitySync, type CheckoutIdentity } from "./worktree-maintenance-registration";
import { addManagedWorktree, removeManagedWorktree } from "./managed-worktree";
import { lockApprovalMatches, readWorktreeLock, WorktreeLockedError } from "./worktree-volume-lock";
import type { ArchiveDependencyTrash } from "./archive-dependency-trash";

type GitResult = {
  stdout: string;
  stderr: string;
};

type WorktreeInfo = {
  path: string;
  branch?: string;
  head?: string;
  detached: boolean;
  locked?: boolean;
};

/** "pwragent" snapshots a checkout no thread owns, from Thread maintenance. */
type SnapshotOwner = AppServerBackendKind | "pwragent";

type ArchiveWorktreeParams = {
  backend: SnapshotOwner;
  threadId: string;
  worktreePath: string;
  repositoryPath?: string;
  now?: number;
  retainFactoryCheckout?: true;
  factorySnapshot?: true;
  verifySnapshotTree?: true;
  /** One reviewed approval to snapshot past the service limit. Never lower. */
  maxSnapshotBytes?: number;
  /** Returns a synchronous admission check for the actual removal dispatch. */
  beforeRemove?: () => Promise<() => void>;
  /** Revalidate the checkout and its Git admin directory at removal. */
  verifyCheckoutIdentity?: boolean;
  /** Keep the previous snapshot ref if admission refuses to remove this checkout. */
  rollbackSnapshotOnRefusal?: boolean;
  /** A retry must address the same Git registration and directories. */
  expectedCheckout?: CheckoutIdentity;
  onCheckoutVerified?: (checkout: CheckoutIdentity) => void;
  onStage?: (stage: ThreadMaintenanceRunStage) => void;
  /** Only queued archives can hand off ignored dependencies after Git removal. */
  deferIgnoredDependencies?: boolean;
  /**
   * The operator approved unlocking someone else's lock on this checkout
   * while it said exactly this. Only from an operator's explicit choice:
   * hibernation, the archive sweep, background retries and agents never pass
   * it. A lock that says anything else keeps the checkout.
   */
  approvedLockReason?: string;
};

type HibernateWorktreeParams = {
  backend: AppServerBackendKind;
  threadId: string;
  worktreePath: string;
  repositoryPath?: string;
  now?: number;
  /** The snapshot may not be larger than this. Unlike archive's
   * maxSnapshotBytes, it only ever lowers the service limit. */
  capSnapshotBytes: number;
  /** Re-runs the hibernation checks and returns a synchronous assert. */
  beforeRemove: () => Promise<() => void>;
  onStage?: (stage: ThreadMaintenanceRunStage) => void;
  /** Queued hibernations can park ignored dependencies before Git removal. */
  deferIgnoredDependencies?: boolean;
};

type RestoreWorktreeParams = {
  backend: AppServerBackendKind;
  threadId: string;
  worktreePath: string;
  repositoryPath: string;
  snapshotRef: string;
  snapshotCommit: string;
  snapshot?: WorktreeSnapshotSummary;
  allowDetachedFallback?: boolean;
  /** Reattach the unchanged source branch and restore edits outside its HEAD. */
  restoreSourceCheckout?: boolean;
  now?: number;
};

type RestoreDetachedWorktreeParams = {
  backend: AppServerBackendKind;
  threadId: string;
  worktreePath: string;
  repositoryPath: string;
  restoreRef?: string;
  now?: number;
};

type WorktreeArchiveServiceOptions = {
  gitEnv?: NodeJS.ProcessEnv;
  maxSnapshotBytes?: number;
  dependencyTrash?: ArchiveDependencyTrash;
};

export const MAX_WORKTREE_SNAPSHOT_BYTES = 100 * 1024 * 1024;
const MAX_WORKTREE_SNAPSHOT_FILES = 10_000;
const SNAPSHOT_COMMIT_SUBJECT_PREFIX = "Snapshot worktree for ";

/** The checkout changed after its snapshot was written; it was kept. */
export class SnapshotTreeMismatchError extends Error {
  constructor(worktreePath: string) {
    super(`The checkout changed while its snapshot was written; it was kept: ${worktreePath}`);
    this.name = "SnapshotTreeMismatchError";
  }
}

export class MissingArchiveWorktreeError extends Error {
  constructor(worktreePath: string) {
    super(`Worktree directory no longer exists: ${worktreePath}`);
    this.name = "MissingArchiveWorktreeError";
  }
}

export class MissingArchiveGitEntryError extends Error {
  constructor() {
    super("The worktree folder still exists, but its .git entry is missing. The folder was kept.");
    this.name = "MissingArchiveGitEntryError";
  }
}

/** The checkout exists but its repository does not, so it cannot be
 * snapshotted. Archive cleanup keeps it; this is a skip, not a failure. */
export class MissingArchiveRepositoryError extends Error {
  constructor(readonly worktreePath: string, readonly repositoryPath: string) {
    super(`Repository no longer exists for worktree ${worktreePath}: ${repositoryPath}`);
    this.name = "MissingArchiveRepositoryError";
  }
}

/** The checkout's changes exceed a snapshot limit. The checkout is kept;
 * nothing changes on its own, so a retry fails the same way. */
export class SnapshotLimitExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotLimitExceededError";
  }
}

/** The target is a repository's primary checkout, not a linked worktree.
 * Archive cleanup never removes it and must not retry it. */
export class PrimaryCheckoutArchiveError extends Error {
  constructor(message = "Refusing to archive the primary checkout as a worktree.") {
    super(message);
    this.name = "PrimaryCheckoutArchiveError";
  }
}

/** The repository a linked worktree's `.git` file points at, when that
 * repository is gone. A main checkout (a `.git` directory) is never orphaned. */
export async function missingWorktreeRepository(worktreePath: string): Promise<{ repositoryPath: string; gitDirectory: string } | undefined> {
  const file = await open(path.join(worktreePath, ".git"), constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  let target: string | undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024) return undefined;
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) return undefined;
    if (!isUtf8(buffer.subarray(0, bytesRead))) return undefined;
    target = /^gitdir: ([^\r\n\0]+)[\r\n]*$/.exec(buffer.toString("utf8", 0, bytesRead))?.[1];
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
  if (!target) return undefined;
  const pointerPath = path.isAbsolute(target) ? target : worktreePath + path.sep + target;
  // Ignore "." when finding the worktrees parent. Preserve the root and
  // let stat traverse symlinks before "..", as Git does.
  const root = path.parse(pointerPath).root;
  const components = pointerPath.slice(root.length).replaceAll("/", path.sep).split(path.sep);
  const gitDirectory = root + components.filter((component) => component !== ".").join(path.sep);
  // A linked worktree's gitdir is <common git dir>/worktrees/<name>. A pruned
  // entry under a live repository is not this case and still fails loudly.
  const registrations = path.dirname(gitDirectory);
  // A missing nonstandard target may be an alias to a live registration.
  // Only the linked-worktree layout identifies a separate common directory.
  if (path.basename(registrations) !== "worktrees" || path.basename(gitDirectory) === "..") return undefined;
  const commonDirectory = path.dirname(registrations);
  try {
    await stat(commonDirectory);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const repository = path.basename(commonDirectory) === ".git" ? path.dirname(commonDirectory) : commonDirectory;
    return { repositoryPath: repository.replaceAll("/", path.sep), gitDirectory };
  }
}

async function runGit(
  cwd: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    ownProcessTree?: boolean;
    purpose?: GitSubprocessPurpose;
    beforeSpawn?: () => void;
  } = {},
): Promise<GitResult> {
  const env = buildPwrAgentChildProcessEnv(process.env, options.env);
  return await runGitCommand(cwd, args, { ...options, env });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function requireArchiveGitEntry(worktreePath: string): Promise<void> {
  if (await pathExists(path.join(worktreePath, ".git"))) return;
  if (!(await pathExists(worktreePath))) throw new MissingArchiveWorktreeError(worktreePath);
  throw new MissingArchiveGitEntryError();
}

function trimGitOutput(value: string): string {
  return value.trim();
}

function snapshotIdForPath(worktreePath: string): string {
  return createHash("sha1")
    .update(path.resolve(worktreePath))
    .digest("hex");
}

export function isFactoryWorktreeSnapshot(snapshot: Pick<WorktreeSnapshotSummary, "snapshotRef">): boolean {
  return snapshot.snapshotRef.startsWith(FACTORY_WORKTREE_SNAPSHOT_REF_PREFIX);
}

function factoryWorktreeSnapshotRef(backend: SnapshotOwner, threadId: string, worktreePath: string, commit: string): string {
  const key = [backend, threadId, worktreePath, ...(backend === "pwragent" ? [commit] : [])];
  return `${FACTORY_WORKTREE_SNAPSHOT_REF_PREFIX}${createHash("sha256").update(JSON.stringify(key)).digest("hex")}`;
}

function snapshotRefForBackend(
  backend: SnapshotOwner,
  worktreePath: string,
): string {
  const namespace = backend === "codex" ? "codex" : "pwragent";
  return `refs/${namespace}/snapshots/${snapshotIdForPath(worktreePath)}`;
}

function parseWorktreeList(output: string): WorktreeInfo[] {
  const entries: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> | undefined;

  for (const line of output.split("\n")) {
    if (!line.trim()) {
      if (current?.path) {
        entries.push({
          path: current.path,
          branch: current.branch,
          head: current.head,
          detached: current.detached ?? false,
          locked: current.locked,
        });
      }
      current = undefined;
      continue;
    }

    const [key, ...rest] = line.split(" ");
    const value = rest.join(" ");
    if (key === "worktree") {
      if (current?.path) {
        entries.push({
          path: current.path,
          branch: current.branch,
          head: current.head,
          detached: current.detached ?? false,
          locked: current.locked,
        });
      }
      current = { path: value, detached: false };
    } else if (key === "HEAD") {
      current = { ...current, head: value };
    } else if (key === "branch") {
      current = { ...current, branch: value.replace(/^refs\/heads\//, "") };
    } else if (key === "detached") {
      current = { ...current, detached: true };
    } else if (key === "locked") {
      current = { ...current, locked: true };
    }
  }

  if (current?.path) {
    entries.push({
      path: current.path,
      branch: current.branch,
      head: current.head,
      detached: current.detached ?? false,
      locked: current.locked,
    });
  }

  return entries;
}

function findWorktree(
  worktrees: WorktreeInfo[],
  worktreePath: string,
): WorktreeInfo | undefined {
  const resolvedPath = path.resolve(worktreePath);
  return worktrees.find((worktree) => path.resolve(worktree.path) === resolvedPath);
}

type ArchiveRegistration = {
  files: Array<{ path: string; contents: string }>;
  paths: Array<{ path: string; resolved: string }>;
};

async function checkArchiveRegistration(params: {
  worktreePath: string;
  gitDirectory: string;
  commonDirectory: string;
  removing?: boolean;
  approvedLockReason?: string;
}): Promise<ArchiveRegistration> {
  const { worktreePath, gitDirectory, commonDirectory } = params;
  const unregistered = () => new Error(`Worktree is ${params.removing ? "no longer" : "not"} registered with Git: ${worktreePath}`);
  let registration: ArchiveRegistration;
  try {
    // A linked checkout and its one admin entry must point at each other in
    // the expected repository. Never enumerate sibling admin entries here.
    const gitFile = path.join(worktreePath, ".git");
    const contents = await readFile(gitFile, "utf8");
    const target = /^gitdir: (.+?)[\r\n]*$/.exec(contents)?.[1];
    const adminParent = { path: path.join(commonDirectory, "worktrees"), resolved: path.dirname(gitDirectory) };
    if (!target || await realpath(adminParent.path) !== adminParent.resolved) throw unregistered();
    const backlinkFile = path.join(gitDirectory, "gitdir");
    const commonFile = path.join(gitDirectory, "commondir");
    const registeredFile = await readFile(backlinkFile, "utf8");
    const registeredCommon = await readFile(commonFile, "utf8");
    const backlink = path.resolve(gitDirectory, registeredFile.trim());
    if (path.basename(backlink) !== ".git") throw unregistered();
    const pointers = [
      { path: path.resolve(worktreePath, target), resolved: gitDirectory },
      // Resolve the owning directory, preserving a valid final .git symlink.
      { path: path.dirname(backlink), resolved: worktreePath },
      { path: path.resolve(gitDirectory, registeredCommon.trim()), resolved: commonDirectory },
    ];
    for (const pointer of pointers) {
      if (await realpath(pointer.path) !== pointer.resolved) throw unregistered();
    }
    registration = {
      files: [
        { path: gitFile, contents },
        { path: backlinkFile, contents: registeredFile },
        { path: commonFile, contents: registeredCommon },
      ],
      paths: [adminParent, ...pointers],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT"
      || (error as NodeJS.ErrnoException).code === "ENOTDIR") throw unregistered();
    throw error;
  }
  // PwrAgent's own drive lock is cleared by the removal; any other lock is a
  // hold unless the operator approved unlocking it as it reads now.
  const lock = await readWorktreeLock(gitDirectory);
  if (lock.holder === "other" && !lockApprovalMatches(lock, params.approvedLockReason)) {
    throw new WorktreeLockedError(worktreePath, lock.reason ?? "");
  }
  return registration;
}

function assertParkingRegistrationCurrent(checkout: CheckoutIdentity, registration: ArchiveRegistration): void {
  const message = "The Git checkout changed during archive cleanup; the worktree was kept.";
  try {
    if (worktreeDirectoryIdentitySync(checkout.worktreePath) === checkout.checkoutIdentity
      && worktreeDirectoryIdentitySync(checkout.gitDirectory) === checkout.gitDirectoryIdentity
      && registration.files.every((file) => readFileSync(file.path, "utf8") === file.contents)
      && registration.paths.every((pointer) => realpathSync.native(pointer.path) === pointer.resolved)) return;
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  throw new Error(message);
}

async function unlinkWindowsWorktreeLinks(worktreePath: string, assertRemoval?: () => void): Promise<void> {
  const directories = [worktreePath];
  for (let index = 0; index < directories.length; index++) {
    const directory = directories[index]!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        // Git for Windows aborts recursive removal on a dangling junction.
        // pnpm's .pnpm directory sorts before its links, so Git itself can
        // make those links dangling halfway through deletion. Unlink links
        // first; never traverse their targets (which may be outside checkout).
        assertRemoval?.();
        await unlink(entryPath);
      } else if (entry.isDirectory()) {
        directories.push(entryPath);
      }
    }
  }
}

export class WorktreeArchiveService {
  private readonly repositoryRemovals = new PerKeyAsyncLock();
  private readonly gitEnv?: NodeJS.ProcessEnv;
  private readonly maxSnapshotBytes: number;
  readonly dependencyTrash?: ArchiveDependencyTrash;

  constructor(options: WorktreeArchiveServiceOptions = {}) {
    this.gitEnv = options.gitEnv;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? MAX_WORKTREE_SNAPSHOT_BYTES;
    this.dependencyTrash = options.dependencyTrash;
  }

  async archive(params: ArchiveWorktreeParams & { backend: AppServerBackendKind }): Promise<WorktreeSnapshotSummary> {
    return { ...await this.snapshotAndRemove(params), backend: params.backend };
  }

  /** Snapshot and remove a checkout no thread owns. The snapshot goes under
   * refs/pwragent/snapshots/, like every non-Codex archive. */
  async archiveUnreferenced(params: {
    worktreePath: string;
    beforeRemove?: ArchiveWorktreeParams["beforeRemove"];
  }): Promise<{ snapshotRef: string; repositoryPath: string }> {
    const { snapshotRef, repositoryPath } = await this.snapshotAndRemove({
      backend: "pwragent", threadId: "unreferenced", worktreePath: params.worktreePath,
      ...(params.beforeRemove ? {
        beforeRemove: params.beforeRemove, verifyCheckoutIdentity: true,
        verifySnapshotTree: true, factorySnapshot: true,
      } : {}),
    });
    return { snapshotRef, repositoryPath };
  }

  /**
   * Snapshot and remove an idle thread's checkout, keeping the thread. The
   * snapshot is capped, and its tree must still equal the checkout's
   * `add -A` tree once the checks have run again; otherwise the checkout is
   * kept and the snapshot ref goes back to what it was.
   */
  async hibernate(params: HibernateWorktreeParams): Promise<WorktreeSnapshotSummary> {
    const removed = await this.snapshotAndRemove({
      backend: params.backend,
      threadId: params.threadId,
      worktreePath: params.worktreePath,
      repositoryPath: params.repositoryPath,
      now: params.now,
      beforeRemove: params.beforeRemove,
      onStage: params.onStage,
      deferIgnoredDependencies: params.deferIgnoredDependencies,
    }, {
      capSnapshotBytes: params.capSnapshotBytes,
      verifyTree: async (worktreePath) => await this.readCheckoutTree(worktreePath),
    });
    const { archivedAt, ...rest } = removed;
    return { ...rest, backend: params.backend, state: "hibernated", hibernatedAt: archivedAt };
  }

  /** The tree `git add -A` would stage, from a throwaway index. */
  async readCheckoutTree(worktreePath: string): Promise<string> {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-worktree-tree-"));
    try {
      const env = { GIT_INDEX_FILE: path.join(tempDir, "index") };
      await this.runGit(worktreePath, ["read-tree", "HEAD"], { env });
      await this.runGit(worktreePath, ["add", "-A", "--", "."], { env });
      return trimGitOutput((await this.runGit(worktreePath, ["write-tree"], { env })).stdout);
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  }

  async verifyFactorySnapshot(snapshot: WorktreeSnapshotSummary): Promise<void> {
    const { worktreePath, snapshotRef, snapshotCommit, sourceHead } = snapshot;
    const head = async () => trimGitOutput((await this.runGit(worktreePath, ["rev-parse", "--verify", "HEAD"])).stdout);
    if (!sourceHead || await head() !== sourceHead
      || await this.readRef(snapshot.repositoryPath, snapshotRef) !== snapshotCommit) {
      throw new SnapshotTreeMismatchError(worktreePath);
    }
    const expectedTree = trimGitOutput((await this.runGit(worktreePath, ["rev-parse", `${snapshotCommit}^{tree}`])).stdout);
    await this.assertFactoryIndexPreserved(worktreePath, sourceHead, snapshotCommit);
    if (await this.readCheckoutTree(worktreePath) !== expectedTree || await head() !== sourceHead) {
      throw new SnapshotTreeMismatchError(worktreePath);
    }
  }

  /** A worktree snapshot captures working files. Staged versions absent from
   * both those files and the retained source commit must stay in the checkout. */
  private async assertFactoryIndexPreserved(worktreePath: string, sourceHead: string, snapshotCommit: string): Promise<void> {
    const stagedAgainst = async (commit: string) => (await this.runGit(worktreePath, [
      "diff", "--cached", "--name-only", "--no-renames", "--diff-filter=ADMT", "-z", commit, "--",
    ])).stdout.split("\0").filter(Boolean);
    const staged = new Set(await stagedAgainst(sourceHead));
    if (staged.size && (sourceHead === snapshotCommit || (await stagedAgainst(snapshotCommit)).some((file) => staged.has(file)))) {
      throw new Error("The staged changes differ from both the saved worktree and its original commit. The checkout was kept.");
    }
  }

  async pinFactorySnapshotForThread(
    snapshot: WorktreeSnapshotSummary, identity: Pick<WorktreeSnapshotSummary, "backend" | "threadId">,
  ): Promise<WorktreeSnapshotSummary> {
    const snapshotRef = factoryWorktreeSnapshotRef(identity.backend, identity.threadId, snapshot.worktreePath, snapshot.snapshotCommit);
    await this.runGit(snapshot.repositoryPath, ["update-ref", snapshotRef, snapshot.snapshotCommit]);
    return { ...snapshot, ...identity, snapshotRef };
  }

  private async snapshotAndRemove(
    params: ArchiveWorktreeParams,
    hibernation?: { capSnapshotBytes: number; verifyTree: (worktreePath: string) => Promise<string> },
  ): Promise<Omit<WorktreeSnapshotSummary, "backend">> {
    params.onStage?.("snapshotting");
    let worktreePath: string;
    try {
      worktreePath = await realpath(path.resolve(params.worktreePath));
    } catch (error) {
      // A missing target or repository before snapshot preparation is a
      // routine skip. Later filesystem failures remain errors.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MissingArchiveWorktreeError(params.worktreePath);
      }
      throw error;
    }
    // A checkout whose repository is gone cannot be snapshotted or removed
    // through Git. Report it as kept, never as a failure.
    const missingRepository = await missingWorktreeRepository(worktreePath);
    if (missingRepository) throw new MissingArchiveRepositoryError(params.worktreePath, missingRepository.repositoryPath);
    let repositoryAnchor = worktreePath;
    if (params.repositoryPath) {
      try {
        repositoryAnchor = await realpath(path.resolve(params.repositoryPath));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new MissingArchiveRepositoryError(params.worktreePath, params.repositoryPath);
        }
        throw error;
      }
    }
    let commonDirectory: string;
    let gitDirectory: string;
    let probedHead: string | undefined;
    let probedHeadTree: string | undefined;
    let probedBranch: string | undefined;
    try {
      const sameAnchor = repositoryAnchor === worktreePath;
      const [commonOut, worktreeOut] = sameAnchor
        ? [undefined, (await this.runGit(worktreePath, [
            "rev-parse", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir",
            "HEAD^{commit}", "HEAD^{tree}", "--symbolic-full-name", "HEAD",
          ])).stdout]
        : await Promise.all([
            this.runGit(repositoryAnchor, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((r) => r.stdout),
            this.runGit(worktreePath, [
              "rev-parse", "--absolute-git-dir",
              "HEAD^{commit}", "HEAD^{tree}", "--symbolic-full-name", "HEAD",
            ]).then((r) => r.stdout),
          ]);
      const fields = worktreeOut.trimEnd().split(/\r?\n/);
      const expectedFields = sameAnchor ? 5 : 4;
      const offset = sameAnchor ? 1 : 0;
      const rawGitDir = fields[0];
      const rawCommon = sameAnchor ? fields[1] : trimGitOutput(commonOut!);
      const maybeHead = fields[offset + 1]?.trim();
      const maybeHeadTree = fields[offset + 2]?.trim();
      const maybeHeadRef = fields[offset + 3]?.trim();
      if (fields.length === expectedFields && rawCommon && rawGitDir
        && maybeHead && isGitObjectId(maybeHead) && maybeHeadTree && isGitObjectId(maybeHeadTree) && maybeHeadRef) {
        commonDirectory = await realpath(rawCommon.trim());
        gitDirectory = await realpath(rawGitDir.trim());
        probedHead = maybeHead;
        probedHeadTree = maybeHeadTree;
        probedBranch = maybeHeadRef.startsWith("refs/heads/") ? maybeHeadRef.slice("refs/heads/".length) : undefined;
      } else {
        commonDirectory = await realpath(trimGitOutput((await this.runGit(repositoryAnchor, [
          "rev-parse", "--path-format=absolute", "--git-common-dir",
        ])).stdout));
        gitDirectory = await realpath(trimGitOutput((await this.runGit(worktreePath, [
          "rev-parse", "--absolute-git-dir",
        ])).stdout));
      }
    } catch {
      try {
        commonDirectory = await realpath(trimGitOutput((await this.runGit(repositoryAnchor, [
          "rev-parse", "--path-format=absolute", "--git-common-dir",
        ])).stdout));
        gitDirectory = await realpath(trimGitOutput((await this.runGit(worktreePath, [
          "rev-parse", "--absolute-git-dir",
        ])).stdout));
      } catch (error) {
        // A leftover folder and a checkout that vanished during the probe
        // have different outcomes. Keep unexpected Git errors for inspection.
        await requireArchiveGitEntry(worktreePath);
        throw error;
      }
    }
    // Git discovers an enclosing repository when a nested folder lost its
    // own .git entry. A bare repository is itself the Git directory.
    if (worktreePath !== gitDirectory) await requireArchiveGitEntry(worktreePath);
    if (gitDirectory === commonDirectory) {
      throw new PrimaryCheckoutArchiveError();
    }
    const registration = { worktreePath, gitDirectory, commonDirectory };
    await checkArchiveRegistration({ ...registration, approvedLockReason: params.approvedLockReason });
    const readIdentity = async (): Promise<CheckoutIdentity> => ({
      ...registration,
      checkoutIdentity: await worktreeDirectoryIdentity(worktreePath),
      gitDirectoryIdentity: await worktreeDirectoryIdentity(gitDirectory),
    });
    const deferIgnoredDependencies = params.deferIgnoredDependencies && this.dependencyTrash;
    const checkout = params.verifyCheckoutIdentity || params.onCheckoutVerified || params.expectedCheckout || deferIgnoredDependencies
      ? await readIdentity() : undefined;
    const changedCheckout = () => new Error("The Git checkout changed during archive cleanup; the worktree was kept.");
    if (params.expectedCheckout && (!checkout || !sameRegisteredWorktree(params.expectedCheckout, checkout))) {
      throw changedCheckout();
    }
    if (checkout) params.onCheckoutVerified?.(checkout);
    // Git's primary worktree is the common directory with a trailing /.git
    // removed, or the common directory itself for a bare/separate Git dir.
    const repositoryPath = path.basename(commonDirectory) === ".git" ? path.dirname(commonDirectory) : commonDirectory;
    let head: string;
    let branch: string | undefined;
    if (probedHead !== undefined) {
      head = probedHead;
      branch = probedBranch;
    } else {
      head = trimGitOutput((await this.runGit(worktreePath, ["rev-parse", "--verify", "HEAD"])).stdout);
      try {
        branch = trimGitOutput((await this.runGit(worktreePath, ["symbolic-ref", "--quiet", "HEAD"])).stdout).replace(/^refs\/heads\//, "");
      } catch (error) {
        // symbolic-ref exits 1 for a detached HEAD. Other Git failures must keep
        // the checkout rather than silently changing its saved source identity.
        if ((error as { code?: number }).code !== 1) throw error;
      }
    }
    const worktree: WorktreeInfo = { path: worktreePath, head, branch, detached: !branch };

    const { commit: snapshotCommit, tree: snapshotTree } = await this.createSnapshotCommit({
      backend: params.backend,
      threadId: params.threadId,
      worktree,
      worktreePath,
      headTree: probedHeadTree,
      maxSnapshotBytes: params.maxSnapshotBytes,
      capSnapshotBytes: hibernation?.capSnapshotBytes,
    });
    const snapshotRef = params.retainFactoryCheckout || params.factorySnapshot
      ? factoryWorktreeSnapshotRef(params.backend, params.threadId, worktreePath, snapshotCommit)
      : snapshotRefForBackend(params.backend, worktreePath);
    const rollbackSnapshotOnRefusal = hibernation || params.rollbackSnapshotOnRefusal;
    const previousRef = rollbackSnapshotOnRefusal ? await this.readRef(repositoryPath, snapshotRef) : undefined;
    await this.runGit(repositoryPath, ["update-ref", snapshotRef, snapshotCommit]);
    let removalStarted = false;
    let assertRemoval: (() => void) | undefined;
    try {
      assertRemoval = await params.beforeRemove?.();
      assertRemoval?.();
      if (hibernation || params.verifySnapshotTree) {
        params.onStage?.("verifying");
        // Check 6: the work about to be removed is exactly what was saved.
        if (params.verifySnapshotTree) await this.assertFactoryIndexPreserved(worktreePath, head, snapshotCommit);
        if (await (hibernation?.verifyTree(worktreePath) ?? this.readCheckoutTree(worktreePath)) !== snapshotTree) throw new SnapshotTreeMismatchError(worktreePath);
        assertRemoval?.();
      }
    } catch (error) {
      // Nothing was removed. Put back the snapshot an earlier archive or
      // hibernation left under this per-path ref.
      if (rollbackSnapshotOnRefusal) await this.resetRef(repositoryPath, snapshotRef, snapshotCommit, previousRef).catch(() => {});
      throw error;
    }
    try {
      if (!params.retainFactoryCheckout) await this.removeCheckout({ worktreePath, gitDirectory, commonDirectory, repositoryPath, head, assertRemoval,
        approvedLockReason: params.approvedLockReason,
        ...(deferIgnoredDependencies && checkout ? { dependencyParking: { snapshotCommit, checkout } } : {}),
        verifyIdentity: checkout && (async () => {
          if (!sameRegisteredWorktree(checkout, await readIdentity())
            || await realpath(path.resolve(params.worktreePath)) !== worktreePath) throw changedCheckout();
        }),
        onStage: params.onStage,
        onRemovalStarted: () => { removalStarted = true; params.onStage?.("removing"); } });
    } catch (error) {
      if (!removalStarted && rollbackSnapshotOnRefusal) {
        await this.resetRef(repositoryPath, snapshotRef, snapshotCommit, previousRef).catch(() => {});
      }
      if (!hibernation || !removalStarted) throw error;
      // A removal that stopped partway (Windows can hold files open) may have
      // already deleted work. Keep the checkout only while it is intact;
      // otherwise record the snapshot so the missing-checkout card can
      // recover from it.
      const intact = await pathExists(worktreePath)
        && await hibernation.verifyTree(worktreePath).then(
          (tree) => tree === snapshotTree,
          () => false,
        );
      if (intact) {
        await this.resetRef(repositoryPath, snapshotRef, snapshotCommit, previousRef).catch(() => {});
        throw error;
      }
      const archivedAt = params.now ?? Date.now();
      return {
        id: snapshotIdForPath(worktreePath), threadId: params.threadId, worktreePath, repositoryPath,
        snapshotRef, snapshotCommit, sourceBranch: worktree.branch, sourceHead: worktree.head,
        createdAt: archivedAt, archivedAt, state: "archived", ignoredFilesExcluded: true,
        unavailableReason: `The checkout was only partly removed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const archivedAt = params.now ?? Date.now();
    return {
      id: snapshotIdForPath(worktreePath),
      threadId: params.threadId,
      worktreePath,
      repositoryPath,
      snapshotRef,
      snapshotCommit,
      sourceBranch: worktree.branch,
      sourceHead: worktree.head,
      createdAt: archivedAt,
      archivedAt,
      state: "archived",
      ignoredFilesExcluded: true,
    };
  }

  private async removeCheckout(params: {
    worktreePath: string;
    gitDirectory: string;
    commonDirectory: string;
    repositoryPath: string;
    head: string;
    assertRemoval?: () => void;
    approvedLockReason?: string;
    dependencyParking?: { snapshotCommit: string; checkout: CheckoutIdentity };
    verifyIdentity?: () => Promise<void>;
    onRemovalStarted: () => void;
    onStage?: (stage: ThreadMaintenanceRunStage) => void;
  }): Promise<void> {
    const { worktreePath, gitDirectory, commonDirectory, repositoryPath, head, assertRemoval } = params;
    params.onStage?.("waiting");
    await this.repositoryRemovals.run(commonDirectory, async () => await withWorktreeTerminalsClosed(worktreePath, async () => {
      // Removal admission and terminal teardown can await other work. Recheck
      // Git's lock protection before modifying even ignored link entries.
      const registration = await checkArchiveRegistration({ worktreePath, gitDirectory, commonDirectory, removing: true,
        approvedLockReason: params.approvedLockReason });
      if (trimGitOutput((await this.runGit(worktreePath, ["rev-parse", "--verify", "HEAD"])).stdout) !== head) {
        throw new Error("Worktree HEAD changed during snapshot preparation; the worktree was kept.");
      }
      await params.verifyIdentity?.();
      assertRemoval?.();
      if (process.platform === "win32") {
        params.onRemovalStarted();
        await unlinkWindowsWorktreeLinks(worktreePath, assertRemoval);
      }
      assertRemoval?.();
      await removeManagedWorktree({
        worktreePath,
        force: true,
        ...(params.approvedLockReason !== undefined ? { approvedLockReason: params.approvedLockReason } : {}),
        git: async (args) => (await this.runGit(repositoryPath, args)).stdout,
        removeGit: async (args) => {
          const { dependencyParking } = params;
          const remove = async (park?: () => void) => (await this.runGit(
            repositoryPath,
            args,
            // Git for Windows can hand work to another git.exe after the launcher
            // exits. Await the entire owned process tree.
            { ownProcessTree: true, purpose: "worktree-archive", beforeSpawn: () => {
              assertRemoval?.();
              if (park && dependencyParking) {
                // Parking runs before Git can validate the worktree itself.
                assertParkingRegistrationCurrent(dependencyParking.checkout, registration);
                // An external Git client may have locked it since the unlock.
                if (!lstatSync(path.join(gitDirectory, "locked"), { throwIfNoEntry: false })) park();
              }
              params.onRemovalStarted();
            } },
          )).stdout;
          const dependencies = path.join(worktreePath, "node_modules");
          if (this.dependencyTrash && dependencyParking
            && await this.canParkIgnoredDependencies(worktreePath, dependencies, dependencyParking.snapshotCommit)) {
            return await this.dependencyTrash.withParking(dependencyParking.checkout, remove);
          }
          return await remove();
        },
      });
    }, assertRemoval));
  }

  private async canParkIgnoredDependencies(worktreePath: string, dependencies: string, snapshotCommit: string): Promise<boolean> {
    try {
      if (!(await lstat(dependencies)).isDirectory()) return false;
      // A case-insensitive host can resolve a differently spelled directory
      // that the exact Git pathspecs below would miss.
      if (await realpath(dependencies) !== dependencies) return false;
      await this.runGit(worktreePath, ["check-ignore", "--quiet", "--", "node_modules/"]);
      return !(await this.runGit(worktreePath, ["ls-files", "--", "node_modules"])).stdout
        && !(await this.runGit(worktreePath, ["ls-tree", snapshotCommit, "--", "node_modules"])).stdout;
    } catch {
      // A missing directory, an uncertain ignore rule, or a failed Git
      // probe leaves ordinary Git removal responsible for the checkout.
      return false;
    }
  }

  private async readRef(repositoryPath: string, ref: string): Promise<string | undefined> {
    const result = await this.runGit(repositoryPath, ["for-each-ref", "--format=%(objectname)", ref]);
    return trimGitOutput(result.stdout) || undefined;
  }

  /** Compare-and-swap the ref from `current` back to `previous`, or delete it. */
  private async resetRef(repositoryPath: string, ref: string, current: string, previous: string | undefined): Promise<void> {
    await this.runGit(repositoryPath, previous ? ["update-ref", ref, previous, current] : ["update-ref", "-d", ref, current]);
  }

  async deleteSnapshot(snapshot: WorktreeSnapshotSummary): Promise<void> {
    if (!/^refs\/(?:codex|pwragent)\/snapshots\//.test(snapshot.snapshotRef)) {
      // Branch-backed restore fallbacks and provider-owned refs are retained.
      return;
    }
    // A removed repository no longer contains any refs to release. Other
    // filesystem or Git failures retain metadata for a later cleanup attempt.
    try { await stat(snapshot.repositoryPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const result = await this.runGit(snapshot.repositoryPath, [
      "for-each-ref", "--format=%(refname) %(objectname)", snapshot.snapshotRef,
    ]);
    const retainedCommit = result.stdout.split("\n")
      .find((line) => line.startsWith(`${snapshot.snapshotRef} `))?.slice(snapshot.snapshotRef.length + 1).trim();
    if (!retainedCommit || retainedCommit !== snapshot.snapshotCommit) return;
    // Compare-and-delete protects a newer snapshot written under the same ref.
    await this.runGit(snapshot.repositoryPath, ["update-ref", "-d", snapshot.snapshotRef, snapshot.snapshotCommit]);
  }

  async restore(params: RestoreWorktreeParams): Promise<WorktreeSnapshotSummary> {
    const worktreePath = path.resolve(params.worktreePath);
    const repositoryPath = path.resolve(params.repositoryPath);
    const { commit: restoreCommit, fallbackReason } =
      await this.resolveRestoreCommit(params);

    await mkdir(path.dirname(worktreePath), { recursive: true });
    let sourceBranch: string | undefined;
    // The source checkout comes back only from its own snapshot. A fallback
    // commit is checked out detached as it is: it is not the saved edits, so
    // laying its tree over the source HEAD would invent changes.
    const sourceHead = params.restoreSourceCheckout && restoreCommit === params.snapshotCommit
      ? params.snapshot?.sourceHead : undefined;
    let branchReason: string | undefined;
    let detachedFrom: WorktreeSnapshotSummary["detachedFrom"];
    if (sourceHead && params.snapshot?.sourceBranch) {
      const branch = params.snapshot.sourceBranch;
      const worktrees = await this.listWorktrees(repositoryPath);
      try {
        const branchHead = trimGitOutput((await this.runGit(repositoryPath, ["rev-parse", `refs/heads/${branch}^{commit}`])).stdout);
        // Git refuses a second checkout of one branch, and a moved branch
        // would take the saved edits onto commits they were never made on.
        // Either way the checkout comes back at its saved HEAD, detached.
        const holder = worktrees.find((worktree) => worktree.branch === branch);
        if (branchHead === sourceHead && !holder) sourceBranch = branch;
        else {
          branchReason = "The original branch moved or is in use; restored its saved HEAD detached.";
          detachedFrom = holder
            ? { branch, head: sourceHead, reason: "in-use", checkedOutAt: holder.path }
            : { branch, head: sourceHead, reason: "moved" };
        }
      } catch {
        branchReason = "The original branch is unavailable; restored its saved HEAD detached.";
        detachedFrom = { branch, head: sourceHead, reason: "missing" };
      }
    }
    await addManagedWorktree({
      repoRoot: repositoryPath,
      worktreePath,
      addArgs: sourceBranch
        ? [worktreePath, sourceBranch]
        : ["--detach", worktreePath, sourceHead ?? restoreCommit],
      git: (args) => this.runGit(repositoryPath, args, {
        ownProcessTree: params.restoreSourceCheckout,
        purpose: "worktree-restore",
      }),
      codexHome: this.gitEnv?.CODEX_HOME,
    });
    if (sourceHead && sourceHead !== restoreCommit) {
      // Populate the saved file tree, then return the index to the original
      // HEAD. Dirty and non-ignored untracked files remain working-tree edits;
      // the source branch and its unpublished commits are never advanced.
      await this.runGit(worktreePath, ["read-tree", "--reset", "-u", restoreCommit], {
        ownProcessTree: true,
        purpose: "worktree-restore",
      });
      await this.runGit(worktreePath, ["read-tree", sourceHead], {
        ownProcessTree: true,
        purpose: "worktree-restore",
      });
    }

    const restoredAt = params.now ?? Date.now();
    return {
      ...(params.snapshot ?? {
        id: snapshotIdForPath(worktreePath),
        backend: params.backend,
        threadId: params.threadId,
        worktreePath,
        repositoryPath,
        snapshotRef: params.snapshotRef,
        snapshotCommit: restoreCommit,
        createdAt: restoredAt,
        ignoredFilesExcluded: true,
      }),
      backend: params.backend,
      threadId: params.threadId,
      worktreePath,
      repositoryPath,
      snapshotRef: params.snapshotRef,
      snapshotCommit: restoreCommit,
      restoredAt,
      state: "restored",
      restoredCheckoutIdentity: await this.readRestoredCheckoutIdentity(worktreePath),
      unavailableReason: [fallbackReason, branchReason].filter(Boolean).join(" ") || undefined,
      detachedFrom,
    };
  }

  private async readRestoredCheckoutIdentity(worktreePath: string): Promise<NonNullable<WorktreeSnapshotSummary["restoredCheckoutIdentity"]>> {
    const directory = await stat(worktreePath, { bigint: true });
    if (!directory.isDirectory()) throw new Error("Restored worktree path is not a directory.");
    const gitDirectory = await realpath(trimGitOutput((await this.runGit(worktreePath, ["rev-parse", "--absolute-git-dir"])).stdout));
    return { device: String(directory.dev), inode: String(directory.ino), birthtimeNs: String(directory.birthtimeNs), gitDirectory };
  }

  /** A durable successful restore is reusable only while its physical checkout
   * and Git registration still match. Do not overwrite subsequent shared edits. */
  async isRestoredCheckout(snapshot: WorktreeSnapshotSummary): Promise<boolean> {
    const saved = snapshot.restoredCheckoutIdentity;
    if (!saved || saved.inode === "0") return false;
    try {
      const actual = await this.readRestoredCheckoutIdentity(snapshot.worktreePath);
      if (actual.device !== saved.device || actual.inode !== saved.inode
        || actual.birthtimeNs !== saved.birthtimeNs || actual.gitDirectory !== saved.gitDirectory) return false;
      return Boolean(findWorktree(await this.listWorktrees(snapshot.repositoryPath), await realpath(snapshot.worktreePath)));
    } catch { return false; }
  }

  async restoreDetached(
    params: RestoreDetachedWorktreeParams,
  ): Promise<WorktreeSnapshotSummary> {
    const worktreePath = path.resolve(params.worktreePath);
    const repositoryPath = path.resolve(params.repositoryPath);
    const restoreRef = params.restoreRef?.trim() || "HEAD";
    const snapshotCommit = trimGitOutput(
      (await this.runGit(repositoryPath, ["rev-parse", `${restoreRef}^{commit}`]))
        .stdout,
    );

    await mkdir(path.dirname(worktreePath), { recursive: true });
    await addManagedWorktree({
      repoRoot: repositoryPath,
      worktreePath,
      addArgs: ["--detach", worktreePath, snapshotCommit],
      git: (args) => this.runGit(repositoryPath, args),
      codexHome: this.gitEnv?.CODEX_HOME,
    });

    const restoredAt = params.now ?? Date.now();
    return {
      id: snapshotIdForPath(worktreePath),
      backend: params.backend,
      threadId: params.threadId,
      worktreePath,
      repositoryPath,
      snapshotRef: restoreRef,
      snapshotCommit,
      sourceBranch: restoreRef === "HEAD" ? undefined : restoreRef,
      createdAt: restoredAt,
      restoredAt,
      state: "restored",
      ignoredFilesExcluded: true,
      unavailableReason:
        "Restored detached worktree from repository state because no archived snapshot was available.",
    };
  }

  private async resolveRestoreCommit(
    params: RestoreWorktreeParams,
  ): Promise<{ commit: string; fallbackReason?: string }> {
    try {
      const snapshotCommit = trimGitOutput(
        (await this.runGit(params.repositoryPath, [
          "rev-parse",
          `${params.snapshotRef}^{commit}`,
        ]))
          .stdout,
      );

      if (snapshotCommit === params.snapshotCommit) {
        return { commit: snapshotCommit };
      }

      const mismatch = `Snapshot ref ${params.snapshotRef} points at ${snapshotCommit}, expected ${params.snapshotCommit}.`;
      if (!params.allowDetachedFallback) {
        throw new Error(mismatch);
      }
      return await this.resolveDetachedFallbackCommit(params, mismatch);
    } catch (error) {
      if (!params.allowDetachedFallback) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      return await this.resolveDetachedFallbackCommit(params, reason);
    }
  }

  private async resolveDetachedFallbackCommit(
    params: RestoreWorktreeParams,
    reason: string,
  ): Promise<{ commit: string; fallbackReason: string }> {
    const fallbackCandidates = [
      {
        label: "retained snapshot commit",
        value: params.snapshotCommit,
      },
      {
        label: "source HEAD",
        value: params.snapshot?.sourceHead,
      },
      {
        label: "repository HEAD",
        value: "HEAD",
      },
    ];

    for (const candidate of fallbackCandidates) {
      if (!candidate.value) {
        continue;
      }

      try {
        const commit = trimGitOutput(
          (await this.runGit(params.repositoryPath, [
            "rev-parse",
            `${candidate.value}^{commit}`,
          ])).stdout,
        );
        return {
          commit,
          fallbackReason: `${reason} Restored detached worktree from ${candidate.label}.`,
        };
      } catch {
        // Try the next retained identity before giving up.
      }
    }

    throw new Error(`${reason} No detached fallback commit is available.`);
  }

  private async createSnapshotCommit(params: {
    maxSnapshotBytes?: number;
    capSnapshotBytes?: number;
    backend: SnapshotOwner;
    threadId: string;
    worktree: WorktreeInfo;
    worktreePath: string;
    headTree?: string;
  }): Promise<{ commit: string; tree: string }> {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-worktree-index-"));
    const indexPath = path.join(tempDir, "index");

    try {
      const env = { GIT_INDEX_FILE: indexPath };
      const source = params.worktree.head ?? "HEAD";
      await this.runGit(params.worktreePath, ["read-tree", source], { env });
      // Measure exactly what this fresh index will stage, before git add writes
      // blobs. The live index can hide edits with assume-unchanged or skip-worktree
      // flags that are absent here. Committed and ignored content is excluded.
      const changed = await this.runGit(params.worktreePath, ["diff", "--name-only", "-z", source, "--", "."], { env });
      const untracked = await this.runGit(params.worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"], { env });
      const files = new Set(`${changed.stdout}${untracked.stdout}`.split("\0").filter(Boolean));
      const resolveHeadTree = async () => params.headTree
        ?? trimGitOutput((await this.runGit(params.worktreePath, ["rev-parse", `${params.worktree.head}^{tree}`])).stdout);
      // A clean checkout needs only a recovery pin to its existing HEAD. Do
      // not manufacture an empty-change commit (or a branch) for the archive.
      if (files.size === 0 && params.worktree.head) {
        return { commit: params.worktree.head, tree: await resolveHeadTree() };
      }
      if (files.size > MAX_WORKTREE_SNAPSHOT_FILES) {
        throw new SnapshotLimitExceededError(`Snapshot file limit exceeded (${MAX_WORKTREE_SNAPSHOT_FILES}); the worktree was kept.`);
      }
      // A reviewed approval may raise the limit; hibernation's own setting
      // may only lower it.
      const limit = Math.min(
        Math.max(this.maxSnapshotBytes, params.maxSnapshotBytes ?? 0),
        params.capSnapshotBytes ?? Number.POSITIVE_INFINITY,
      );
      let bytes = 0;
      for (const file of files) {
        try {
          const info = await lstat(path.join(params.worktreePath, file));
          // Do not follow links into dependencies or unrelated directories.
          if (info.isFile() || info.isSymbolicLink()) bytes += info.size;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (bytes > limit) {
          throw new SnapshotLimitExceededError(`Snapshot size limit exceeded (${limit} bytes); the worktree was kept.`);
        }
      }
      await this.runGit(params.worktreePath, ["add", "-A", "--", "."], { env });
      const tree = trimGitOutput(
        (await this.runGit(params.worktreePath, ["write-tree"], { env })).stdout,
      );
      if (params.worktree.head && tree === await resolveHeadTree()) {
        return { commit: params.worktree.head, tree };
      }
      const message = [
        `${SNAPSHOT_COMMIT_SUBJECT_PREFIX}${params.backend}:${params.threadId}`,
        "",
        `Worktree: ${params.worktreePath}`,
        params.worktree.branch ? `Branch: ${params.worktree.branch}` : undefined,
        params.worktree.head ? `Source HEAD: ${params.worktree.head}` : undefined,
      ].filter(Boolean).join("\n");
      const commitArgs = ["commit-tree", tree, "-m", message];
      if (params.worktree.head) {
        commitArgs.push("-p", params.worktree.head);
      }
      const commitEnv = {
        ...env,
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "PwrAgent",
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "pwragent@example.invalid",
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "PwrAgent",
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "pwragent@example.invalid",
      };

      return {
        commit: trimGitOutput(
          (await this.runGit(params.worktreePath, commitArgs, { env: commitEnv }))
            .stdout,
        ),
        tree,
      };
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  }

  private async listWorktrees(repositoryPath: string): Promise<WorktreeInfo[]> {
    const output = await this.runGit(repositoryPath, ["worktree", "list", "--porcelain"]);
    return parseWorktreeList(output.stdout);
  }

  private async runGit(
    cwd: string,
    args: string[],
    options: {
      env?: NodeJS.ProcessEnv;
      ownProcessTree?: boolean;
      purpose?: GitSubprocessPurpose;
      beforeSpawn?: () => void;
    } = {},
  ): Promise<GitResult> {
    return await runGit(cwd, args, {
      env: {
        ...this.gitEnv,
        ...options.env,
      },
      ownProcessTree: options.ownProcessTree,
      purpose: options.purpose,
      beforeSpawn: options.beforeSpawn,
    });
  }
}

export const worktreeArchiveInternals = {
  parseWorktreeList,
  snapshotCommitSubjectPrefix: SNAPSHOT_COMMIT_SUBJECT_PREFIX,
  snapshotIdForPath,
  snapshotRefForBackend,
};
