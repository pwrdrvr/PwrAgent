import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ThreadHandoffGitReference } from "@pwragent/shared/contracts/thread-instance-handoff";
import { normalizeGitOriginUrl } from "@pwragent/shared/directory-navigation";
import { readStatusWithoutNestedWorktrees } from "@pwragent/shared/nested-worktree-pathspec";
import { createGitBundleHandoff } from "./git-bundle-handoff";
import { validateGitHandoffReference } from "./thread-handoff-package";

// Git LFS resolves a relative core.hooksPath, including an empty one, against
// the working tree, and its filter then installs its hooks there. The null
// device is absolute on every platform and is not a directory, so neither Git
// nor git-lfs can find or write a hook in it. Use os.devNull, not "/dev/null":
// on Windows git-lfs treats "/dev/null" as relative to the worktree.
const DISABLE_HOOKS = ["-c", `core.hooksPath=${os.devNull}`];

export type HandoffGitRunner = (cwd: string, args: string[], options?: { maxBuffer?: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>;

export function createGitHandoffService(runGitCommand: HandoffGitRunner) {
  function git(cwd: string, args: string[]) {
    return runGitCommand(cwd, args, { maxBuffer: 1024 * 1024 });
  }

  /** Same identity for SSH/HTTPS clones, without transmitting credentials. */
  function handoffRepositoryIdentity(remote: string): string | undefined {
    let value = remote;
    try {
      const url = new URL(remote);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      value = url.toString();
    } catch {
      value = remote.replace(/^[^@/]+@([^:]+):(.+)$/, "$1/$2");
    }
    return normalizeGitOriginUrl(value);
  }

  async function assertClean(cwd: string): Promise<void> {
    // A linked worktree of this repository nested in the checkout is another
    // checkout, not workspace content, so it does not block a handoff.
    const status = await readStatusWithoutNestedWorktrees({
      cwd,
      git: async (args) => (await git(cwd, args)).stdout,
      statusArgs: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
      realpath: (value) => realpath(value),
    });
    if (status) throw new Error("Commit or stash your non-ignored workspace changes before handing off this thread, then push the commit.");
  }

  async function assertNoSubmodules(cwd: string, head: string): Promise<void> {
    const modes = (await git(cwd, ["ls-tree", "-r", "--format=%(objectmode)", head])).stdout.split("\n");
    if (modes.includes("160000")) {
      throw new Error("Thread handoff does not yet support repositories containing submodules.");
    }
  }

  /** Only a published reference is transferred. Git owns all workspace bytes. */
  async function exportGitHandoff(cwd: string): Promise<ThreadHandoffGitReference> {
    await assertClean(cwd);
    const head = (await git(cwd, ["rev-parse", "HEAD"]).catch((error: unknown) => {
      throw new Error("Create and push the repository's first commit before handing off this thread.", { cause: error });
    })).stdout.trim();
    await assertNoSubmodules(cwd, head);
    const sourceBranch = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])
      .catch(() => ({ stdout: "" }))).stdout.trim();
    const remote = sourceBranch
      ? (await git(cwd, ["config", "--get", `branch.${sourceBranch}.remote`]).catch(() => ({ stdout: "origin" }))).stdout.trim()
      : "origin";
    if (!remote || remote === ".") throw new Error("Push this branch to a shared Git remote before handing off the thread.");
    const url = (await git(cwd, ["remote", "get-url", remote]).catch(() => ({ stdout: "" }))).stdout.trim();
    const origin = handoffRepositoryIdentity(url);
    if (!origin) throw new Error("Configure a shared Git remote and push this branch before handing off the thread.");
    const branchRef = sourceBranch
      ? (await git(cwd, ["config", "--get", `branch.${sourceBranch}.merge`])
        .catch(() => ({ stdout: `refs/heads/${sourceBranch}` }))).stdout.trim()
      : undefined;
    const published = (await git(cwd, ["ls-remote", "--heads", remote, ...(branchRef ? [branchRef] : [])])).stdout
      .trim().split("\n").map((line) => line.split(/\s+/));
    const advertised = published.find(([oid, name]) => branchRef ? name === branchRef : oid === head);
    let ref = advertised?.[1];
    if (!ref && !sourceBranch) {
      // Imported worktrees are detached. A published branch can advance while
      // still containing this commit; check fetched history, not stale local refs.
      for (const [, name] of published) {
        if (!name) continue;
        const contains = await prepareGitHandoff(cwd, { head, ref: name, origin }).then(() => true, () => false);
        if (contains) { ref = name; break; }
      }
    }
    if (!ref) {
      throw new Error(sourceBranch
        ? `Push branch ${sourceBranch} to ${remote} before handing off.`
        : "Publish the detached source commit on a remote branch before handing off the thread.");
    }
    const snapshot = { head, ref, origin, ...(sourceBranch ? { sourceBranch } : {}) };
    validateGitHandoffReference(snapshot);
    // A published branch may have advanced beyond this checkout. Fetching its
    // history proves whether HEAD was pushed without moving the local branch.
    if (sourceBranch && advertised?.[0] !== head) {
      await prepareGitHandoff(cwd, snapshot).catch((error: unknown) => {
        throw new Error(`Push branch ${sourceBranch} to ${remote} before handing off. Its published history must contain the source commit.`, { cause: error });
      });
    }
    await assertGitHandoffUnchanged(cwd, snapshot);
    return snapshot;
  }

  async function assertGitHandoffUnchanged(cwd: string, snapshot: ThreadHandoffGitReference): Promise<void> {
    await assertClean(cwd);
    if ((await git(cwd, ["rev-parse", "HEAD"])).stdout.trim() !== snapshot.head) {
      throw new Error("Source Git state changed during handoff. Retry after edits settle.");
    }
  }

  /** Fetch only from a receiver-configured remote belonging to the same repo. */
  async function withFetchedHandoff<T>(repository: string, snapshot: ThreadHandoffGitReference, work: (remote: string) => Promise<T>): Promise<T> {
    validateGitHandoffReference(snapshot);
    await git(repository, ["rev-parse", "--show-toplevel"]).catch((error: unknown) => {
      throw new Error("The repository is not available on the receiving machine. Clone it there and choose its path before handing off.", { cause: error });
    });
    await git(repository, ["check-ref-format", snapshot.ref]);
    const remotes = (await git(repository, ["remote"])).stdout.trim().split("\n").filter(Boolean);
    let remote: string | undefined;
    for (const name of remotes) {
      const url = (await git(repository, ["remote", "get-url", name])).stdout.trim();
      if (handoffRepositoryIdentity(url) === snapshot.origin) { remote = name; break; }
    }
    if (!remote) throw new Error("The receiving repository has no remote matching the sender. Clone the same repository or fix its remote before handing off.");
    const ref = `refs/pwragent/handoffs/${randomUUID()}`;
    try {
      await git(repository, [...DISABLE_HOOKS, "fetch", "--no-tags", "--no-write-fetch-head", "--", remote, `${snapshot.ref}:${ref}`])
        .catch((error: unknown) => {
          throw new Error(`The receiving machine could not fetch ${snapshot.ref}. Check its Git access and push the source branch before handing off.`, { cause: error });
        });
      const fetchedHead = (await git(repository, ["rev-parse", `${ref}^{commit}`])).stdout.trim();
      const published = fetchedHead === snapshot.head || await git(repository, ["merge-base", "--is-ancestor", snapshot.head, fetchedHead])
        .then(() => true, () => false);
      if (!published) {
        throw new Error("The published branch no longer contains the source commit. Push it before handing off, or retry after a branch rewrite.");
      }
      // Worktree creation does not populate gitlinks. Reject before preflight
      // succeeds or an incomplete checkout can be acknowledged to the sender.
      await assertNoSubmodules(repository, snapshot.head);
      return await work(remote);
    } finally {
      await git(repository, ["update-ref", "-d", ref]);
    }
  }

  async function prepareGitHandoff(repository: string, snapshot: ThreadHandoffGitReference): Promise<{ head: string }> {
    return await withFetchedHandoff(repository, snapshot, async () => ({ head: snapshot.head }));
  }

  /** Prefer the source branch without moving a receiver branch or index. */
  async function importGitHandoff(params: {
    repository: string;
    worktree: string;
    snapshot: ThreadHandoffGitReference;
  }): Promise<() => Promise<void>> {
    const { repository, worktree, snapshot } = params;
    let created = false;
    let createdBranch: string | undefined;
    const rollback = async () => {
      if (created) await git(repository, ["worktree", "remove", "--force", worktree]);
      if (createdBranch) {
        const head = (await git(repository, ["rev-parse", `refs/heads/${createdBranch}`])).stdout.trim();
        if (head === snapshot.head) await git(repository, ["branch", "-D", createdBranch]);
      }
    };
    try {
      return await withFetchedHandoff(repository, snapshot, async (remote) => {
        let switchBranch: string[] | undefined;
        const branch = snapshot.sourceBranch;
        if (branch) {
          await git(repository, ["check-ref-format", `refs/heads/${branch}`]);
          await git(repository, ["check-ref-format", "--branch", branch]);
          const ref = `refs/heads/${branch}`;
          const occupied = (await git(repository, ["worktree", "list", "--porcelain", "-z"])).stdout
            .split("\0").includes(`branch ${ref}`);
          const branchHead = (await git(repository, ["show-ref", "--verify", "--hash", ref])
            .catch(() => ({ stdout: "" }))).stdout.trim();
          if (!occupied && (!branchHead || branchHead === snapshot.head)) {
            switchBranch = branchHead ? ["--no-guess", branch] : ["-c", branch, snapshot.head];
          }
        }
        // worktree add -b creates its branch before checkout, and leaves it behind
        // if a filter fails. Complete checkout before transactional switch -c.
        await git(repository, [...DISABLE_HOOKS, "worktree", "add", "--detach", worktree, snapshot.head]);
        created = true;
        if (switchBranch && branch) {
          try {
            await git(worktree, [...DISABLE_HOOKS, "switch", ...switchBranch]);
            if (switchBranch[0] === "-c") createdBranch = branch;
          } catch (error) {
            // Git owns branch reservations. A concurrent branch creation or a
            // parent/child ref name conflict leaves this checkout detached.
            const ref = `refs/heads/${branch}`;
            const refs = (await git(repository, ["for-each-ref", "--format=%(refname)", "refs/heads"])).stdout.trim().split("\n");
            const namespaceConflict = switchBranch[0] === "-c" && refs.some((existing) =>
              existing === ref || existing.startsWith(`${ref}/`) || ref.startsWith(`${existing}/`));
            const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : undefined;
            if (!namespaceConflict && (typeof stderr !== "string"
              || !/already (?:checked out|used by worktree|exists)/i.test(stderr))) throw error;
          }
        }
        if ((await git(worktree, ["rev-parse", "HEAD"])).stdout.trim() !== snapshot.head) {
          throw new Error("The receiving branch changed during handoff. Retry after Git changes settle.");
        }
        if (createdBranch) {
          await git(repository, ["config", `branch.${createdBranch}.remote`, remote]);
          await git(repository, ["config", `branch.${createdBranch}.merge`, snapshot.ref]);
        }
        const cwd = snapshot.cwdRelative ? path.join(worktree, ...snapshot.cwdRelative.split("/")) : worktree;
        // Validate the Git-owned directory before returning the checkout to the
        // caller. Never create a missing path or follow a link outside the tree.
        const relative = path.relative(await realpath(worktree), await realpath(cwd));
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !(await stat(cwd)).isDirectory()) {
          throw new Error("The imported thread directory must be inside its new workspace.");
        }
        return rollback;
      });
    } catch (error) {
      await rollback();
      throw error;
    }
  }

  return {
    handoffRepositoryIdentity, exportGitHandoff, assertGitHandoffUnchanged, prepareGitHandoff, importGitHandoff,
    ...createGitBundleHandoff(runGitCommand, handoffRepositoryIdentity),
  };
}
