import { exec } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { FactoryLocalGitSummary, FactoryLocalLandingMethod } from "@pwragent/shared/factory-workflow";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { runGitCommand, streamGitCommand } from "../app-server/git-executable";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";

const execCommand = promisify(exec);
const gitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1",
});

export const rawDeliveryGit: ThreadGitRunner = async (cwd, args, options) => (
  await runGitCommand(cwd, args, { env: gitEnv(), timeout: options?.timeoutMs ?? 10_000, maxBuffer: 1024 * 1024 })
).stdout;

export const localDeliveryGit: ThreadGitRunner = async (cwd, args, options) =>
  (await rawDeliveryGit(cwd, args, options)).trim();

export async function streamDeliveryGit(cwd: string, args: string[], acceptChunk: (chunk: string) => boolean) {
  let consumerStopped = false;
  const result = await streamGitCommand(cwd, args, {
    env: gitEnv(), timeout: 10_000,
    onStdout(chunk) {
      const accepted = acceptChunk(chunk);
      if (!accepted) consumerStopped = true;
      return accepted;
    },
  });
  // Git and launcher deadlines also stop the stream. Propagate them so
  // the scheduler retains paid receipts until it can compare the evidence.
  if (result.stopped && !consumerStopped) throw new Error("Git timed out while comparing Factory evidence.");
  return result;
}

export async function readFactoryLocalBaseRef(git: ThreadGitRunner, projectPath: string): Promise<string | undefined> {
  const exists = (ref: string) => git(projectPath, ["show-ref", "--verify", "--quiet", ref]).then(() => true, () => false);
  for (const ref of ["refs/heads/main", "refs/heads/master"]) {
    if (await exists(ref)) return ref;
  }
  const configured = (await git(projectPath, ["config", "--get", "init.defaultBranch"]).catch(() => "")).trim();
  if (configured && configured !== "main" && configured !== "master") {
    const ref = `refs/heads/${configured}`;
    if (await exists(ref)) return ref;
  }
  const primary = (await git(projectPath, ["worktree", "list", "--porcelain", "-z"])).split("\0\0")[0];
  const primaryRef = primary?.split("\0").find((line) => line.startsWith("branch "))?.slice(7);
  if (primaryRef?.startsWith("refs/heads/") && await exists(primaryRef)) return primaryRef;
  const refs = (await git(projectPath, ["for-each-ref", "--count=2", "--format=%(refname)", "refs/heads"])).trim().split("\n");
  return refs.length === 1 && refs[0]?.startsWith("refs/heads/") ? refs[0] : undefined;
}

export async function readLocalDeliveryProof(git: ThreadGitRunner, cwd: string, baseRef: string) {
  const refs = (await git(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
  const baseOid = (await git(cwd, ["rev-parse", "--verify", baseRef])).trim();
  if (!isGitObjectId(refs) || !isGitObjectId(baseOid)) throw new Error("The worktree and local base must have commits.");
  return { headOid: refs, baseOid };
}

export async function readLocalDeliveryGitSummary(git: ThreadGitRunner, cwd: string, baseRef: string, headOid: string): Promise<Partial<FactoryLocalGitSummary>> {
  const [baseTipCommit, status, branch, rebasePaths] = await Promise.all([
    git(cwd, ["rev-parse", "--verify", baseRef]).then((output) => output.trim(), () => ""),
    git(cwd, ["status", "--porcelain", "--untracked-files=all"]).catch(() => undefined),
    git(cwd, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => ""),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "rebase-merge", "--git-path", "rebase-apply"]).catch(() => ""),
  ]);
  if (!isGitObjectId(baseTipCommit) || status === undefined) return {};
  const rows = status.split(/\r?\n/).filter(Boolean);
  const untrackedFiles = rows.filter((row) => row.startsWith("??")).length;
  const conflictedFiles = rows.filter((row) => /^(?:[ADU]U|U[AD]|AA|DD) /.test(row)).map((row) => row.slice(3));
  const rebaseInProgress = (await Promise.all(rebasePaths.trim().split(/\r?\n/).filter(Boolean)
    .map((entry) => stat(entry).then((value) => value.isDirectory(), () => false)))).some(Boolean);
  const checkout = {
    localDeliveryBranchReady: branch.trim().startsWith("refs/heads/") && branch.trim() !== baseRef,
    rebaseInProgress, conflictedFiles, untrackedFiles, dirtyFiles: rows.length - untrackedFiles,
  };
  const counts = (await git(cwd, ["rev-list", "--left-right", "--count", `${baseTipCommit}...${headOid}`]).catch(() => "")).trim();
  if (!/^\d+\s+\d+$/.test(counts)) return checkout;
  const [baseBehindCommitCount, baseAheadCommitCount] = counts.split(/\s+/).map(Number);
  const tally = baseAheadCommitCount > 0
    ? await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", `${baseTipCommit}...${headOid}`, "--"]).catch(() => "") : "";
  let branchAdditions = 0;
  let branchDeletions = 0;
  for (const row of tally.split(/\r?\n/)) {
    const [added, removed] = row.split("\t");
    branchAdditions += Number(added) || 0;
    branchDeletions += Number(removed) || 0;
  }
  return {
    baseTipCommit, baseBehindCommitCount, baseAheadCommitCount,
    ...checkout, isBehindBase: Boolean(baseBehindCommitCount),
    branchAdditions, branchDeletions,
  };
}

async function requireClean(git: ThreadGitRunner, cwd: string, label: string) {
  if ((await git(cwd, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"])).trim()) {
    throw new Error(`${label} has uncommitted changes.`);
  }
}

async function targetCheckout(git: ThreadGitRunner, projectPath: string, baseRef: string) {
  const listings = (await git(projectPath, ["worktree", "list", "--porcelain", "-z"])).split("\0\0");
  const target = listings.map((entry) => entry.split("\0")).find((entry) => entry.includes(`branch ${baseRef}`));
  return target?.[0]?.slice("worktree ".length);
}

export async function readLocalDeliveryTargetWarning(projectPath: string, baseRef: string): Promise<string | undefined> {
  const checkout = await targetCheckout(localDeliveryGit, projectPath, baseRef);
  try {
    await requireClean(localDeliveryGit, checkout ?? projectPath, "The target checkout");
    return undefined;
  } catch (error) {
    return error instanceof Error && error.message === "The target checkout has uncommitted changes."
      ? `${checkout ?? projectPath} has uncommitted changes. Commit or stash them before landing.`
      : "Factory could not confirm that the target checkout is clean.";
  }
}

interface LocalVerificationPlan {
  baseRef: string;
  commands: readonly string[];
  setup?: (authorize: () => void) => Promise<NodeJS.ProcessEnv>;
}

interface LocalVerificationInput {
  cwd: string;
  prepare: () => Promise<LocalVerificationPlan>;
  expectedBaseOid?: string;
  expectedHeadOid?: string;
  authorize?: () => void;
}

export async function verifyFactoryLocalDelivery(input: LocalVerificationInput) {
  try {
    input.authorize?.();
    const plan = await input.prepare();
    input.authorize?.();
    return await runLocalVerification(input, plan);
  } finally {
    // The workflow records both success and failure. A lost grant must
    // supersede either outcome, including a failure inside setup.
    input.authorize?.();
  }
}

async function runLocalVerification(input: LocalVerificationInput, plan: LocalVerificationPlan) {
  const { cwd } = input;
  const { baseRef, commands, setup } = plan;
  if (commands.length === 0) throw new Error("Set verify.commands in .pwragent/FACTORY.md on the local base branch.");
  const proof = await readLocalDeliveryProof(localDeliveryGit, cwd, baseRef);
  if ((input.expectedBaseOid && proof.baseOid !== input.expectedBaseOid)
    || (input.expectedHeadOid && proof.headOid !== input.expectedHeadOid)) {
    throw new Error("The local worktree or base moved. Refresh and run Verify again.");
  }
  await requireClean(localDeliveryGit, cwd, "The Factory worktree");
  let env: NodeJS.ProcessEnv = gitEnv();
  if (setup) {
    input.authorize?.();
    env = await setup(() => input.authorize?.());
    await requireClean(localDeliveryGit, cwd, "The Factory worktree");
    const current = await readLocalDeliveryProof(localDeliveryGit, cwd, baseRef);
    if (current.headOid !== proof.headOid || current.baseOid !== proof.baseOid) {
      throw new Error("The worktree head or local base moved during environment setup. Run Verify again.");
    }
  }
  for (const [index, command] of commands.entries()) {
    input.authorize?.();
    try {
      await execCommand(command, { cwd, env, timeout: 300_000, maxBuffer: 1024 * 1024, windowsHide: true });
    } catch {
      throw new Error(`Verification command ${index + 1} failed. Run the command in the Factory worktree for details.`);
    }
  }
  await requireClean(localDeliveryGit, cwd, "The Factory worktree");
  const after = await readLocalDeliveryProof(localDeliveryGit, cwd, baseRef);
  if (after.headOid !== proof.headOid || after.baseOid !== proof.baseOid) {
    throw new Error("The worktree head or local base moved during verification. Run Verify again.");
  }
  return proof;
}

export interface FactoryLocalLandingInput {
  projectPath: string;
  cwd: string;
  baseRef: string;
  headOid: string;
  baseOid: string;
  method: FactoryLocalLandingMethod;
  title: string;
}

const landingRepositories = new Set<string>();

type PreparedLanding = (update: { cwd: string; baseRef: string; baseOid: string; headOid: string; commit: string },
  onPrepared: () => Promise<void>) => Promise<void>;

async function updateLocalLandingRefs(
  { cwd, baseRef, baseOid, headOid, commit }: Parameters<PreparedLanding>[0],
  onPrepared: () => Promise<void>,
) {
  await runGitCommand(cwd, ["update-ref", "--stdin", "-m", "PwrAgent Factory: land locally"], {
    env: { ...gitEnv(), LC_ALL: "C" }, timeout: 60_000, maxBuffer: 64 * 1024,
    input: `start\nverify HEAD ${headOid}\nupdate ${baseRef} ${commit} ${baseOid}\nprepare\n`,
    preparedRefUpdate: onPrepared,
  });
}

export async function landFactoryLocalDelivery(
  git: ThreadGitRunner,
  input: FactoryLocalLandingInput,
  prepareLanding: PreparedLanding = updateLocalLandingRefs,
): Promise<string> {
  const { cwd, projectPath, baseRef, headOid, baseOid } = input;
  if (!/^refs\/heads\/[^\s\0]+$/.test(baseRef) || !isGitObjectId(headOid) || !isGitObjectId(baseOid) || headOid === baseOid) {
    throw new Error("Select a verified worktree with commits ahead of the local base.");
  }
  const commonDirArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const common = await realpath((await git(projectPath, commonDirArgs)).trim());
  if (common !== await realpath((await git(cwd, commonDirArgs)).trim())) throw new Error("The worktree belongs to a different repository.");
  if (landingRepositories.has(common)) throw new Error("Another local landing is already running in this repository.");
  landingRepositories.add(common);
  try {
    const checkout = await targetCheckout(git, projectPath, baseRef);
    const check = async () => {
      if (await targetCheckout(git, projectPath, baseRef) !== checkout) throw new Error("The target branch moved to another checkout.");
      await requireClean(git, cwd, "The Factory worktree");
      if (checkout) {
        if ((await git(checkout, ["symbolic-ref", "HEAD"])).trim() !== baseRef) throw new Error("The target checkout changed branches.");
        await requireClean(git, checkout, "The target checkout");
      } else {
        await requireClean(git, projectPath, "The project checkout");
      }
      const actual = await readLocalDeliveryProof(git, cwd, baseRef);
      if (actual.headOid !== headOid) throw new Error("The worktree head moved. Run Verify and /review again.");
      if (actual.baseOid !== baseOid) throw new Error("The local base moved. Run Verify and /review again.");
    };
    await check();
    await git(cwd, ["merge-base", "--is-ancestor", baseOid, headOid]).catch(() => {
      throw new Error("Rebase onto the local base before landing.");
    });
    const commit = input.method === "fast_forward"
      ? headOid
      : (await git(cwd, ["commit-tree", `${headOid}^{tree}`, "-p", baseOid, "-m", input.title])).trim();
    let updatedCheckout = false;
    try {
      await prepareLanding({ cwd, baseRef, baseOid, headOid, commit }, async () => {
        await check();
        if (checkout) {
          // A two-tree update refuses conflicts with tracked or untracked changes.
          await git(checkout, ["read-tree", "-m", "-u", baseOid, commit]);
          updatedCheckout = true;
        }
      });
    } catch (error) {
      if (checkout && updatedCheckout) {
        const tip = (await git(checkout, ["rev-parse", "--verify", baseRef])).trim();
        if (tip === commit) return commit;
        if (tip === baseOid && (await git(checkout, ["symbolic-ref", "HEAD"])).trim() === baseRef) {
          await git(checkout, ["read-tree", "-m", "-u", commit, baseOid]);
        }
      }
      throw error;
    }
    return commit;
  } finally {
    landingRepositories.delete(common);
  }
}
