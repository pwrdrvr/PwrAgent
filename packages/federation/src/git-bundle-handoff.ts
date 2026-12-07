import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ThreadHandoffGitBundle, ThreadHandoffGitStats } from "@pwragent/shared/contracts/thread-instance-handoff";
import {
  containingWorktreePath,
  nestedWorktreeExcludePathspecs,
  parseWorktreeListPaths,
} from "@pwragent/shared/nested-worktree-pathspec";

/**
 * Hooks off, and no submodule recursion, for every Git call that writes. See
 * `git-instance-handoff.ts` for why the null device and not "/dev/null".
 */
const SAFE = ["-c", `core.hooksPath=${os.devNull}`, "-c", "submodule.recurse=false"];

/** Who authors the two snapshot commits. They never land on a branch. */
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: "PwrAgent Handoff",
  GIT_AUTHOR_EMAIL: "handoff@pwragent.invalid",
  GIT_COMMITTER_NAME: "PwrAgent Handoff",
  GIT_COMMITTER_EMAIL: "handoff@pwragent.invalid",
};

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Bounds CLI arg length below Windows' 32 KiB CreateProcess limit. */
const OID_CHUNK_SIZE = 500;
const DEFAULT_BRANCH_REFS = [
  "refs/heads/main",
  "refs/heads/master",
  "refs/heads/develop",
  "refs/heads/trunk",
] as const;

function chunked<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export type BundleGitRunner = (
  cwd: string,
  args: string[],
  options?: { maxBuffer?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export type GitBundleMetadata = Omit<ThreadHandoffGitBundle, "stats">;

function stderrOf(error: unknown): string {
  return error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
    ? error.stderr
    : error instanceof Error ? error.message : String(error);
}

function lines(output: string): string[] {
  return output.split("\n").map((line) => line.trim()).filter(Boolean);
}

/** Checks a bundle description from a peer before any Git call uses it. */
export function validateGitBundleMetadata(value: GitBundleMetadata): void {
  if (!value || typeof value !== "object"
    || ![value.head, value.indexCommit, value.worktreeCommit].every((oid) => typeof oid === "string" && OBJECT_ID.test(oid))
    || typeof value.bundleRefPrefix !== "string" || !/^refs\/pwragent\/handoff-out\/[0-9a-f-]{36}$/.test(value.bundleRefPrefix)
    || (value.origin !== undefined && (typeof value.origin !== "string" || value.origin.length > 2048))
    || (value.sourceBranch !== undefined && (typeof value.sourceBranch !== "string" || value.sourceBranch.length > 1024))
    || (value.upstreamRef !== undefined && (typeof value.upstreamRef !== "string" || !value.upstreamRef.startsWith("refs/heads/")))
    || !Array.isArray(value.fetchRefs) || value.fetchRefs.length > 8
    || value.fetchRefs.some((ref) => typeof ref !== "string" || !ref.startsWith("refs/heads/") || ref.length > 1024)
    || !Array.isArray(value.prerequisites) || value.prerequisites.length > 10_000
    || value.prerequisites.some((oid) => typeof oid !== "string" || !OBJECT_ID.test(oid))
    || (value.cwdRelative !== undefined && (typeof value.cwdRelative !== "string" || value.cwdRelative.startsWith("/")
      || value.cwdRelative.split("/").some((part) => part === ".." || part === "")))) {
    throw new Error("Invalid Git bundle handoff description.");
  }
}

/**
 * Reads a bundle's prerequisite commits from its header: the lines that
 * start with "-" before the blank line. Reads at most 4 MiB of header.
 */
export async function readBundlePrerequisites(bundlePath: string): Promise<string[]> {
  const handle = await open(bundlePath, "r");
  try {
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, 0);
    const text = chunk.subarray(0, bytesRead).toString("latin1");
    const end = text.indexOf("\n\n");
    if (!text.startsWith("# v2 git bundle\n") && !text.startsWith("# v3 git bundle\n")) {
      throw new Error("Not a Git bundle.");
    }
    if (end < 0) throw new Error("Git bundle header is too large.");
    return text.slice(0, end).split("\n")
      .filter((line) => line.startsWith("-"))
      .map((line) => line.slice(1).split(" ")[0]!)
      .filter((oid) => OBJECT_ID.test(oid));
  } finally {
    await handle.close();
  }
}

export function createGitBundleHandoff(
  runGitCommand: BundleGitRunner,
  identity: (remoteUrl: string) => string | undefined,
) {
  // Every call, reads included, runs with hooks off: update-ref alone fires
  // reference-transaction, and add fires post-index-change.
  const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
    runGitCommand(cwd, [...SAFE, ...args], { maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) });
  const text = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => (await git(cwd, args, env)).stdout.trim();
  const optional = async (cwd: string, args: string[]) => await text(cwd, args).catch(() => "");

  async function assertNoGitlinks(cwd: string, tree: string): Promise<void> {
    const modes = (await git(cwd, ["ls-tree", "-r", "--format=%(objectmode)", tree])).stdout.split("\n");
    if (modes.includes("160000")) {
      throw new Error("Thread handoff does not yet support repositories containing submodules or nested repositories.");
    }
  }

  /** Pathspecs that keep nested linked worktrees of this repository out of `add -A`. */
  async function nestedWorktreeExcludes(repository: string): Promise<string[]> {
    const worktrees = parseWorktreeListPaths(await optional(repository, ["worktree", "list", "--porcelain", "-z"]));
    if (worktrees.length < 2) return [];
    const resolved = await Promise.all(worktrees.map(async (value) => await realpath(value).catch(() => value)));
    const top = containingWorktreePath(await realpath(repository), resolved);
    return top ? nestedWorktreeExcludePathspecs({ toplevel: top, worktreePaths: resolved }) : [];
  }

  /**
   * The staged tree and the working tree, written from copies of the index so
   * the source checkout's own index is never locked or rewritten.
   */
  async function snapshotTrees(repository: string): Promise<{ head: string; indexTree: string; worktreeTree: string }> {
    const head = await text(repository, ["rev-parse", "--verify", "HEAD^{commit}"]).catch((error: unknown) => {
      throw new Error("Create the repository's first commit before handing off this thread.", { cause: error });
    });
    if (await optional(repository, ["ls-files", "--unmerged"])) {
      throw new Error("Resolve the merge conflicts in this workspace before sending it.");
    }
    const indexPath = path.resolve(repository, await text(repository, ["rev-parse", "--git-path", "index"]));
    const scratch = await mkdtemp(path.join(os.tmpdir(), "pwragent-handoff-index-"));
    try {
      const stagedIndex = path.join(scratch, "staged");
      const worktreeIndex = path.join(scratch, "worktree");
      const hasIndex = await stat(indexPath).then((info) => info.isFile(), () => false);
      if (hasIndex) {
        await copyFile(indexPath, stagedIndex);
        await copyFile(indexPath, worktreeIndex);
      }
      const env = (file: string): NodeJS.ProcessEnv => ({ ...process.env, GIT_INDEX_FILE: file });
      if (!hasIndex) {
        await git(repository, ["read-tree", head], env(stagedIndex));
        await git(repository, ["read-tree", head], env(worktreeIndex));
      }
      const indexTree = await text(repository, ["write-tree"], env(stagedIndex));
      const excludes = await nestedWorktreeExcludes(repository);
      await git(repository, ["add", "-A", "--", ":(top)", ...excludes], env(worktreeIndex));
      const worktreeTree = await text(repository, ["write-tree"], env(worktreeIndex));
      await assertNoGitlinks(repository, worktreeTree);
      return { head, indexTree, worktreeTree };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async function remoteFor(repository: string, sourceBranch: string | undefined): Promise<string | undefined> {
    const configured = sourceBranch ? await optional(repository, ["config", "--get", `branch.${sourceBranch}.remote`]) : "";
    const remotes = lines(await optional(repository, ["remote"]));
    if (configured && configured !== "." && remotes.includes(configured)) return configured;
    if (remotes.includes("origin")) return "origin";
    return remotes[0];
  }

  async function countStats(repository: string, head: string, indexCommit: string, worktreeCommit: string, exclusion: string[]): Promise<ThreadHandoffGitStats> {
    const unpushedCommits = Number(await text(repository, ["rev-list", "--count", head, ...exclusion])) || 0;
    const stagedFiles = lines(await text(repository, ["diff-tree", "-r", "--name-only", "--no-commit-id", head, indexCommit])).length;
    const worktreeChanges = lines(await text(repository, ["diff-tree", "-r", "--name-status", "--no-commit-id", indexCommit, worktreeCommit]));
    const untrackedFiles = worktreeChanges.filter((line) => line.startsWith("A")).length;
    return { unpushedCommits, stagedFiles, unstagedFiles: worktreeChanges.length - untrackedFiles, untrackedFiles };
  }

  /**
   * Writes one bundle holding every commit no remote-tracking ref of the
   * source's remote has, plus the staged and working-tree snapshots. A
   * repository without a remote bundles its whole history.
   */
  async function exportGitBundleHandoff(params: {
    repository: string;
    handoffId: string;
    bundlePath: string;
    maxBytes: number;
  }): Promise<ThreadHandoffGitBundle> {
    const { repository } = params;
    const trees = await snapshotTrees(repository);
    await assertNoGitlinks(repository, trees.head);
    const now = Math.floor(Date.now() / 1000);
    const env: NodeJS.ProcessEnv = { ...process.env, ...SNAPSHOT_IDENTITY, GIT_AUTHOR_DATE: `${now} +0000`, GIT_COMMITTER_DATE: `${now} +0000` };
    const indexCommit = await text(repository, ["commit-tree", trees.indexTree, "-p", trees.head, "-m", "PwrAgent handoff: staged changes"], env);
    const worktreeCommit = await text(repository, ["commit-tree", trees.worktreeTree, "-p", indexCommit, "-m", "PwrAgent handoff: working tree"], env);
    const sourceBranch = await optional(repository, ["symbolic-ref", "--quiet", "--short", "HEAD"]) || undefined;
    const remote = await remoteFor(repository, sourceBranch);
    const origin = remote ? identity(await optional(repository, ["remote", "get-url", remote])) : undefined;
    const merge = sourceBranch ? await optional(repository, ["config", "--get", `branch.${sourceBranch}.merge`]) : "";
    const upstreamRef = merge.startsWith("refs/heads/") ? merge : undefined;
    const remoteHead = remote ? await optional(repository, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]) : "";
    const defaultRef = remoteHead.startsWith(`refs/remotes/${remote}/`)
      ? `refs/heads/${remoteHead.slice(`refs/remotes/${remote}/`.length)}`
      : undefined;
    const preferredFetchRefs = [...new Set([upstreamRef, defaultRef].filter((ref): ref is string => Boolean(ref)))];
    let exclusion = remote && origin ? ["--not", `--remotes=${remote}`] : [];
    const prefix = `refs/pwragent/handoff-out/${params.handoffId}`;
    // HEAD is the index snapshot's parent. It is not a ref of its own: Git
    // drops a bundle ref whose tip a remote already has.
    const refs = { index: `${prefix}/index`, worktree: `${prefix}/worktree` };
    const writeBundle = async (bundleExclusion: string[]): Promise<string[]> => {
      await git(repository, ["bundle", "create", params.bundlePath, refs.index, refs.worktree, ...bundleExclusion])
        .catch((error: unknown) => {
          throw new Error(`Git could not bundle this thread's changes: ${stderrOf(error).trim()}`, { cause: error });
        });
      return await readBundlePrerequisites(params.bundlePath);
    };
    let prerequisites: string[];
    let fetchRefs: string[] = [];
    try {
      await git(repository, ["update-ref", refs.index, indexCommit]);
      await git(repository, ["update-ref", refs.worktree, worktreeCommit]);
      prerequisites = await writeBundle(exclusion);
      if (remote && origin && prerequisites.length) {
        const remotePrefix = `refs/remotes/${remote}/`;
        const remoteHeadRef = `${remotePrefix}HEAD`;
        const prioritizedRefs = [...new Set([...preferredFetchRefs, ...DEFAULT_BRANCH_REFS])];
        const uncoveredBy = async (oids: readonly string[], remoteRef: string): Promise<string[] | undefined> => {
          const remaining: string[] = [];
          for (const chunk of chunked(oids, OID_CHUNK_SIZE)) {
            const out = await git(repository, ["rev-list", "--no-walk", ...chunk, "--not", remoteRef])
              .then((result) => result.stdout, () => undefined);
            if (out === undefined) return undefined;
            remaining.push(...lines(out));
          }
          return remaining;
        };
        const selected = new Set<string>();
        let uncovered = [...new Set(prerequisites)];
        for (const ref of preferredFetchRefs) {
          if (uncovered.length === 0 || selected.size >= 8) break;
          const remaining = await uncoveredBy(uncovered, `${remotePrefix}${ref.slice("refs/heads/".length)}`);
          if (remaining !== undefined && remaining.length < uncovered.length) {
            selected.add(ref);
            uncovered = remaining;
          }
        }
        while (uncovered.length > 0 && selected.size < 8) {
          const oid = uncovered[0]!;
          const containing = lines(await optional(repository, [
            "for-each-ref", "--format=%(refname)", `--contains=${oid}`, `refs/remotes/${remote}`,
          ]))
            .filter((ref) => ref !== remoteHeadRef && ref.startsWith(remotePrefix))
            .map((ref) => `refs/heads/${ref.slice(remotePrefix.length)}`)
            .filter((ref) => ref.length <= 1024);
          const chosen = prioritizedRefs.find((ref) => containing.includes(ref)) ?? containing[0];
          if (!chosen || selected.has(chosen)) break;
          selected.add(chosen);
          const remaining = await uncoveredBy(uncovered, `${remotePrefix}${chosen.slice("refs/heads/".length)}`);
          uncovered = remaining ?? uncovered.slice(1);
        }
        fetchRefs = [...selected];
        if (uncovered.length > 0) {
          // More remote branches than fetchRefs carries (or an unfetchable ref):
          // exclude only the remote-tracking refs the receiver will actually fetch.
          exclusion = fetchRefs.length
            ? ["--not", ...fetchRefs.map((ref) => `${remotePrefix}${ref.slice("refs/heads/".length)}`)]
            : [];
          prerequisites = await writeBundle(exclusion);
        }
      } else {
        fetchRefs = preferredFetchRefs.slice(0, 8);
      }
    } finally {
      for (const ref of Object.values(refs)) await git(repository, ["update-ref", "-d", ref]).catch(() => undefined);
    }
    const size = (await stat(params.bundlePath)).size;
    if (size > params.maxBytes) {
      throw new Error(`This thread's changes are ${Math.ceil(size / (1024 * 1024))} MiB, over the ${Math.floor(params.maxBytes / (1024 * 1024))} MiB handoff limit. Push the branch, then retry.`);
    }
    const stats = await countStats(repository, trees.head, indexCommit, worktreeCommit, exclusion);
    const bundle: ThreadHandoffGitBundle = {
      head: trees.head, indexCommit, worktreeCommit, bundleRefPrefix: prefix,
      ...(origin ? { origin } : {}),
      ...(sourceBranch ? { sourceBranch } : {}),
      ...(upstreamRef ? { upstreamRef } : {}),
      fetchRefs, prerequisites, stats,
    };
    validateGitBundleMetadata(bundle);
    return bundle;
  }

  /** The source's Git state still matches the bundle: nothing changed while it was sent. */
  async function assertGitBundleUnchanged(repository: string, bundle: GitBundleMetadata): Promise<void> {
    const trees = await snapshotTrees(repository);
    const [indexTree, worktreeTree] = await Promise.all([
      text(repository, ["rev-parse", `${bundle.indexCommit}^{tree}`]),
      text(repository, ["rev-parse", `${bundle.worktreeCommit}^{tree}`]),
    ]);
    if (trees.head !== bundle.head || trees.indexTree !== indexTree || trees.worktreeTree !== worktreeTree) {
      throw new Error("Source Git state changed during handoff. Retry after edits settle.");
    }
  }

  async function missingCommits(repository: string, oids: readonly string[]): Promise<string[]> {
    if (oids.length === 0) return [];
    const present = new Set<string>();
    for (const chunk of chunked([...new Set(oids)], OID_CHUNK_SIZE)) {
      const out = await optional(repository, ["rev-list", "--no-walk", "--ignore-missing", ...chunk]);
      for (const oid of lines(out)) present.add(oid);
    }
    return oids.filter((oid) => !present.has(oid));
  }

  async function matchingRemote(repository: string, origin: string): Promise<string | undefined> {
    for (const name of lines(await optional(repository, ["remote"]))) {
      if (identity(await optional(repository, ["remote", "get-url", name])) === origin) return name;
    }
    return undefined;
  }

  /**
   * Makes sure the receiver has every commit the bundle builds on, fetching
   * the source's upstream and default branches from the matching remote
   * when it does not. Fetched objects stay; the temporary refs do not.
   */
  async function prepareGitBundleHandoff(repository: string, bundle: GitBundleMetadata, machineLabel = "This machine"): Promise<{ head: string }> {
    validateGitBundleMetadata(bundle);
    await git(repository, ["rev-parse", "--show-toplevel"]).catch((error: unknown) => {
      throw new Error("The repository is not available on the receiving machine. Clone it there and choose its path before handing off.", { cause: error });
    });
    const remote = bundle.origin ? await matchingRemote(repository, bundle.origin) : undefined;
    if (bundle.origin && !remote) {
      throw new Error("The receiving repository has no remote matching the sender. Clone the same repository or fix its remote before handing off.");
    }
    let absent = await missingCommits(repository, bundle.prerequisites);
    if (absent.length && remote && bundle.fetchRefs.length) {
      const scratch = `refs/pwragent/handoffs/${randomUUID()}`;
      try {
        const fetched = await git(repository, ["fetch", "--no-tags", "--no-write-fetch-head", "--", remote,
          ...bundle.fetchRefs.map((ref, index) => `+${ref}:${scratch}/${index}`)]).then(() => true, () => false);
        if (!fetched && bundle.fetchRefs.length > 1) {
          for (let index = 0; index < bundle.fetchRefs.length; index += 1) {
            await git(repository, ["fetch", "--no-tags", "--no-write-fetch-head", "--", remote,
              `+${bundle.fetchRefs[index]!}:${scratch}/${index}`]).catch(() => undefined);
          }
        }
      } finally {
        for (let index = 0; index < bundle.fetchRefs.length; index += 1) {
          await git(repository, ["update-ref", "-d", `${scratch}/${index}`]).catch(() => undefined);
        }
      }
      absent = await missingCommits(repository, absent);
    }
    if (absent.length) {
      const branch = bundle.sourceBranch ? `branch ${bundle.sourceBranch}` : "the source commit";
      throw new Error(`${machineLabel} can't reach commit ${absent[0]!.slice(0, 7)} from its remotes. Push ${branch} from the sending machine, then retry.`);
    }
    return { head: bundle.head };
  }

  /**
   * Recreates the source checkout in a new worktree: HEAD at the source
   * commit (on the source branch when Git allows it), the index as staged,
   * the working tree as edited, untracked files untracked. Any failure
   * removes everything it made.
   */
  async function importGitBundleHandoff(params: {
    repository: string;
    worktree: string;
    bundle: GitBundleMetadata;
    bundlePath: string;
    machineLabel?: string;
  }): Promise<{ rollback: () => Promise<void>; warnings: string[] }> {
    const { repository, worktree, bundle } = params;
    const warnings: string[] = [];
    let created = false;
    let branchChange: { branch: string; previous?: string } | undefined;
    const revertBranchChange = async () => {
      const change = branchChange;
      if (!change) return;
      branchChange = undefined;
      const ref = `refs/heads/${change.branch}`;
      const current = await optional(repository, ["rev-parse", "--verify", ref]);
      if (current === bundle.head) {
        await (change.previous
          ? git(repository, ["update-ref", ref, change.previous, bundle.head])
          : git(repository, ["branch", "-D", change.branch])).catch(() => undefined);
      }
    };
    const rollback = async () => {
      if (created) await git(repository, ["worktree", "remove", "--force", worktree]).catch(() => undefined);
      await revertBranchChange();
    };
    const scratch = `refs/pwragent/handoffs/${randomUUID()}`;
    try {
      await prepareGitBundleHandoff(repository, bundle, params.machineLabel);
      await git(repository, ["bundle", "verify", params.bundlePath]).catch((error: unknown) => {
        throw new Error(`The handoff bundle could not be verified: ${stderrOf(error).trim()}`, { cause: error });
      });
      await git(repository, ["fetch", "--no-tags", "--no-write-fetch-head", params.bundlePath,
        `${bundle.bundleRefPrefix}/index:${scratch}/index`,
        `${bundle.bundleRefPrefix}/worktree:${scratch}/worktree`]);
      const fetched = await Promise.all([`${scratch}/index^`, `${scratch}/index`, `${scratch}/worktree`]
        .map(async (name) => await text(repository, ["rev-parse", name])));
      if (fetched[0] !== bundle.head || fetched[1] !== bundle.indexCommit || fetched[2] !== bundle.worktreeCommit) {
        throw new Error("The handoff bundle did not hold the commits it described.");
      }
      await git(repository, ["worktree", "add", "--detach", worktree, bundle.head]);
      created = true;
      const branch = bundle.sourceBranch;
      if (branch) {
        await git(repository, ["check-ref-format", "--branch", branch]);
        const ref = `refs/heads/${branch}`;
        const occupied = (await text(repository, ["worktree", "list", "--porcelain", "-z"]))
          .split("\0").includes(`branch ${ref}`);
        const branchHead = await optional(repository, ["rev-parse", "--verify", ref]);
        const forward = Boolean(branchHead) && branchHead !== bundle.head
          && await git(repository, ["merge-base", "--is-ancestor", branchHead, bundle.head]).then(() => true, () => false);
        if (occupied) {
          warnings.push(`Branch ${branch} is checked out elsewhere on this machine, so the new worktree is detached at the source commit.`);
        } else if (!branchHead || branchHead === bundle.head || forward) {
          try {
            if (!branchHead) {
              await git(repository, ["update-ref", ref, bundle.head, ""]);
              branchChange = { branch };
            } else if (forward) {
              await git(repository, ["update-ref", ref, bundle.head, branchHead]);
              branchChange = { branch, previous: branchHead };
            }
            await git(worktree, ["switch", "--no-guess", branch]);
          } catch (error) {
            await revertBranchChange();
            warnings.push(`The new worktree is detached at the source commit: ${stderrOf(error).trim() || `branch ${branch} could not be used`}.`);
          }
        } else {
          warnings.push(`Branch ${branch} on this machine has commits the source lacks, so the new worktree is detached at the source commit.`);
        }
      }
      if (await text(worktree, ["rev-parse", "HEAD"]) !== bundle.head) {
        throw new Error("The receiving branch changed during handoff. Retry after Git changes settle.");
      }
      await git(worktree, ["read-tree", "-u", "--reset", bundle.worktreeCommit]);
      await git(worktree, ["read-tree", bundle.indexCommit]);
      const [indexTree, expected] = await Promise.all([
        text(worktree, ["write-tree"]),
        text(worktree, ["rev-parse", `${bundle.indexCommit}^{tree}`]),
      ]);
      if (indexTree !== expected) throw new Error("The restored staged changes did not match the source.");
      if (branchChange && !branchChange.previous && bundle.origin && bundle.upstreamRef) {
        const remote = await matchingRemote(repository, bundle.origin);
        if (remote) {
          await git(repository, ["config", `branch.${branchChange.branch}.remote`, remote]);
          await git(repository, ["config", `branch.${branchChange.branch}.merge`, bundle.upstreamRef]);
        }
      }
      const cwd = bundle.cwdRelative ? path.join(worktree, ...bundle.cwdRelative.split("/")) : worktree;
      const relative = path.relative(await realpath(worktree), await realpath(cwd));
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !(await stat(cwd)).isDirectory()) {
        throw new Error("The imported thread directory must be inside its new workspace.");
      }
      return { rollback, warnings };
    } catch (error) {
      await rollback();
      throw error;
    } finally {
      for (const name of ["index", "worktree"]) {
        await git(repository, ["update-ref", "-d", `${scratch}/${name}`]).catch(() => undefined);
      }
    }
  }

  return { exportGitBundleHandoff, assertGitBundleUnchanged, prepareGitBundleHandoff, importGitBundleHandoff };
}
