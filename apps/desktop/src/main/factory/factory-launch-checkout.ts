import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { isBranchDrifted } from "@pwragent/shared/contracts/branch-drift";
import { isNavigationThreadRunning, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadGitWorkingState } from "@pwragent/shared/contracts/normalized-app-server";
import { FACTORY_UX_TITLE, type FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { normalizeWorktreePathForComparison as normalize } from "../app-server/linked-directory-identity";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import { readFactoryBranchRevision, verifyFactoryReviewRange } from "./factory-branch-evidence";
import { localDeliveryGit } from "./factory-local-delivery";
import type { FactoryOwnershipThreadSummary } from "./factory-local-threads";

export type LaunchBase = { branch: string; oid: string; excludedThreadRefs?: ReadonlySet<string> };

async function probe(git: ThreadGitRunner, cwd: string, base: LaunchBase) {
  const raw = await git(cwd, ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--branch",
    "--untracked-files=normal", "--ignore-submodules=none"]);
  const rows = raw.split("\0").filter(Boolean);
  const branch = rows.find((row) => row.startsWith("# branch.head "))?.slice(14);
  const oid = rows.find((row) => row.startsWith("# branch.oid "))?.slice(13);
  if (!branch || branch === "(detached)" || branch === base.branch || !oid || !isGitObjectId(oid)
    || !isGitObjectId(base.oid) || rows.some((row) => !row.startsWith("# "))) return;
  const counts = await git(cwd, ["rev-list", "--left-right", "--count", `${base.oid}...${oid}`]);
  if (!/^\d+\s+\d+$/.test(counts.trim())) return;
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
  if (!ahead) return;
  const state: ThreadGitWorkingState = {
    dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0,
    baseBranch: base.branch, baseTipCommit: base.oid, baseAheadCommitCount: ahead,
    baseBehindCommitCount: behind, isBehindBase: Boolean(behind),
  };
  return { branch, state, oid, baseTipCommit: base.oid, baseAheadCommitCount: ahead, baseBehindCommitCount: behind };
}

/** The navigation cache may be cold after restart, or describe a different linked checkout. */
export async function discoverFactoryLaunchThreads(
  threads: readonly FactoryOwnershipThreadSummary[],
  bases: ReadonlyMap<string, LaunchBase>,
  git: ThreadGitRunner = localDeliveryGit,
) {
  const byPath = new Map<string, ReturnType<typeof probe>>();
  const candidates: NavigationThreadSummary[] = [];
  let index = 0;
  const worker = async () => {
    while (index < threads.length) {
      const thread = threads[index++]!;
      const cwd = thread.factoryTurnCwd;
      if (thread.source === "claude" && thread.handoffOrigin?.taskTitle === FACTORY_UX_TITLE
        && thread.handoffOrigin.workspace.mode === "same_workspace") continue;
      if (!cwd || thread.archivedAt !== undefined || thread.settledAt !== undefined || thread.lock
        || thread.federation || thread.codexNativeSubAgent || thread.codexInternalSubAgent
        || thread.threadStatus === "systemError" || isNavigationThreadRunning(thread)) continue;
      const directory = thread.linkedDirectories.find((dir) => normalize(dir.worktreePath ?? dir.path) === normalize(cwd));
      if (!directory) continue;
      const projectKey = `directory:${directory.path}`;
      const base = bases.get(projectKey);
      if (!base || (base.excludedThreadRefs?.size
        && base.excludedThreadRefs.has(buildThreadUrl({ backend: thread.source, threadId: thread.id })))) continue;
      const key = `${projectKey}\0${normalize(cwd)}`;
      let observation = byPath.get(key);
      if (!observation) {
        observation = probe(git, cwd, base).catch(() => undefined);
        byPath.set(key, observation);
      }
      const checkout = await observation;
      const directoryBranchDrifted = Boolean(
        directory.gitBranch
        && (directory.gitBranch !== "HEAD" || thread.gitBranch === "HEAD")
        && isBranchDrifted(directory.gitBranch, checkout?.branch),
      );
      if (!checkout || isBranchDrifted(thread.gitBranch, checkout.branch)
        || directoryBranchDrifted) continue;
      candidates.push({
        ...thread, projectKey, gitWorkingState: checkout.state,
        linkedDirectories: [{ ...directory, gitBranch: checkout.branch }],
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, threads.length) }, worker));
  const byCwd = new Map<string, ReturnType<typeof probe>>();
  const canonicalCwd = (value: string) => normalize(value).replace(/[\\/]+$/, "") || normalize(value);
  for (const [key, value] of byPath) {
    const cwdKey = canonicalCwd(key.slice(key.indexOf("\0") + 1));
    if (!byCwd.has(cwdKey)) byCwd.set(cwdKey, value);
  }
  return {
    candidates,
    async readCheckoutHead(cwd: string) {
      const sample = await byCwd.get(canonicalCwd(cwd));
      if (!sample) return undefined;
      return { headOid: sample.oid, branch: sample.branch, dirty: false };
    },
    async readLaunchBase(cwd: string, projectKey: string, baseBranch: string, headOid: string) {
      const sample = await byPath.get(`${projectKey}\0${normalize(cwd)}`);
      if (!sample || sample.oid !== headOid || sample.state.baseBranch !== baseBranch) return;
      const { baseTipCommit, baseAheadCommitCount, baseBehindCommitCount } = sample;
      return { baseTipCommit, baseAheadCommitCount, baseBehindCommitCount };
    },
  };
}

export async function confirmFactoryLaunchCheckout(
  item: FactoryLocalItem, projectPath: string, repository: string, remoteName: string,
) {
  const { branch, worktreePath, headOid, baseBranch, git } = item;
  const baseOid = git.baseTipCommit;
  if (!worktreePath || !branch || !headOid || !baseOid || branch === baseBranch) throw new Error("Missing Factory branch evidence.");
  const matches = async () => {
    const revision = await readFactoryBranchRevision(projectPath, repository, {
      branch, worktree: worktreePath, baseRef: `refs/remotes/${remoteName}/${baseBranch}`,
    });
    return revision.active && revision.headOid === headOid && revision.baseOid === baseOid && revision.baseBranch === baseBranch;
  };
  if (!await matches() || !await verifyFactoryReviewRange(worktreePath, headOid, baseOid) || !await matches()) {
    throw new Error("Wait for the intended clean branch with local commits ahead of its current base.");
  }
}
