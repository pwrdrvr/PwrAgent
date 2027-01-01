import { isAcceptableBranchName } from "./app-server/thread-git-action-rules";
import { defaultThreadGitRunner, type ThreadGitRunner } from "./app-server/thread-git-actions";
import { launchFork } from "./factory/factory-launch-change";
import { assertTrustedLaunchSigner, launchInputs, preserveIgnoredFiles } from "./factory/factory-launch-inputs";
import { createScopedSshResolver, resolveGitHubFetchUrl, type GitHubRepoRef } from "./pr-status/git-remote";

interface LaunchHead {
  worktreePath: string;
  branch: string;
  headOid: string;
  remote: string;
  authorize(): Promise<void>;
  assertClaim?(): void;
}

export type FactoryLaunchTarget = LaunchHead & {
  origin: GitHubRepoRef;
  resolveSsh?: Parameters<typeof resolveGitHubFetchUrl>[1];
  baseBranch: string;
  baseOid: string;
};

const oid = /^[a-f0-9]{40}$/;
const network = { timeoutMs: 60_000 };

function checkRefs(input: LaunchHead): void {
  if (!isAcceptableBranchName(input.branch) || !oid.test(input.headOid)
    || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(input.remote)) {
    throw new Error("Select an exact commit, local branch and named Git remote.");
  }
}

async function cleanHead(input: LaunchHead, git: ThreadGitRunner): Promise<void> {
  const status = await git(input.worktreePath, [
    "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=none",
  ]);
  const lines = status.trimEnd().split("\n");
  if (!lines.includes(`# branch.oid ${input.headOid}`) || !lines.includes(`# branch.head ${input.branch}`)
    || lines.some((line) => !line.startsWith("# "))) {
    throw new Error("The branch, commit or worktree changed. Commit or preserve edits and repeat the checks.");
  }
}

async function remoteHeads(input: LaunchHead, git: ThreadGitRunner, baseBranch?: string) {
  const ref = `refs/heads/${input.branch}`;
  const base = baseBranch && `refs/heads/${baseBranch}`;
  const output = await git(input.worktreePath, [
    "ls-remote", "--refs", "--", input.remote, ref, ...(base ? [base] : []),
  ], network);
  const refs = new Map<string, string>();
  for (const line of output.trim().split("\n").filter(Boolean)) {
    const [sha, name] = line.split("\t");
    if (!name || !sha || !oid.test(sha) || (name !== ref && name !== base) || refs.has(name)) {
      throw new Error("Could not confirm the remote branch identities.");
    }
    refs.set(name, sha);
  }
  return { head: refs.get(ref) ?? null, base: base ? refs.get(base) : undefined };
}

async function checkRemote(input: FactoryLaunchTarget, git: ThreadGitRunner) {
  checkRefs(input);
  if (!isAcceptableBranchName(input.baseBranch) || input.baseBranch === input.branch || !oid.test(input.baseOid)) {
    throw new Error("Select a work branch with a confirmed delivery base.");
  }
  const resolve = createScopedSshResolver(input.resolveSsh);
  for (const flags of [[], ["--push"]]) {
    const urls = (await git(input.worktreePath, ["remote", "get-url", ...flags, "--all", input.remote])).trim().split("\n");
    const repo = urls.length === 1 && await resolveGitHubFetchUrl(urls[0]!, resolve);
    if (!repo || repo.host !== input.origin.host || repo.owner.toLowerCase() !== input.origin.owner.toLowerCase()
      || repo.repo.toLowerCase() !== input.origin.repo.toLowerCase()) {
      throw new Error("The delivery remote or its push destination changed. Confirm the project remote.");
    }
  }
}

export async function assertFactoryLaunchSignatures(input: FactoryLaunchTarget, git: ThreadGitRunner) {
  const signatures = await git(input.worktreePath, [
    "--no-replace-objects", "log", "--format=%G?", `${input.baseOid}..${input.headOid}`,
  ]);
  if (!signatures.trim() || signatures.trim().split("\n").some((value) => value !== "G")) {
    throw new Error("Verify commit signing for every local commit before publishing.");
  }
}

async function fetchBase(input: FactoryLaunchTarget, git: ThreadGitRunner) {
  const ref = `refs/remotes/${input.remote}/${input.baseBranch}`;
  await git(input.worktreePath, [
    "fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", input.remote,
    `+refs/heads/${input.baseBranch}:${ref}`,
  ], network);
  const base = (await git(input.worktreePath, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
  if (!oid.test(base)) throw new Error("Could not confirm the refreshed delivery base.");
  return base;
}

export async function readFactoryLaunchRemote(input: FactoryLaunchTarget, git: ThreadGitRunner, operator = false) {
  await checkRemote(input, git);
  const { head, base } = await remoteHeads(input, git, input.baseBranch);
  if (!base || (!operator && base !== input.baseOid)) {
    if (base) await fetchBase(input, git);
    throw new Error("The delivery base changed. Recheck evidence and verify the new range.");
  }
  await cleanHead(input, git);
  return head;
}

// Refresh the configured remote even when the local tracking ref appears current.
// A new base first invalidates the claim. Rewriting requires review of that exact range.
export async function refreshFactoryLaunchBase(
  input: FactoryLaunchTarget,
  git: ThreadGitRunner = defaultThreadGitRunner,
  beforeRebase?: () => Promise<void | (() => Promise<void>)>,
) {
  await checkRemote(input, git);
  await cleanHead(input, git);
  await input.authorize();
  const baseOid = await fetchBase(input, git);
  const { worktreePath: cwd, headOid } = input;
  if (baseOid !== input.baseOid) return { headOid, baseOid };
  const history: ThreadGitRunner = (path, args) => git(path, ["--no-replace-objects", ...args]);
  const { staleConfiguration, overlap, additions } = await launchInputs(input, history);
  if (!staleConfiguration && !overlap) return { headOid, baseOid };

  // Do not re-sign unsigned work or silently discard merge resolutions.
  const requireSignedWork = async (head: string) => {
    await assertTrustedLaunchSigner(cwd, git);
    await assertFactoryLaunchSignatures({ ...input, headOid: head }, git);
  };
  await requireSignedWork(headOid);
  if ((await git(cwd, ["rev-list", "--merges", "--max-count=1", `${baseOid}..${headOid}`])).trim()) {
    throw new Error("Preserve local merge resolutions by refreshing this branch manually.");
  }
  const requireLocalBranch = async () => {
    if (await readFactoryLaunchRemote(input, git)) {
      throw new Error("This branch is already on the remote. Have the owner integrate the trusted base without rewriting published history, then repeat the checks.");
    }
    await preserveIgnoredFiles(cwd, additions, git);
  };
  // Avoid reserving a rewrite for published work. Review and reservation can
  // race changes to the refs, checkout or signing trust.
  await requireLocalBranch();
  await input.authorize();
  const release = await beforeRebase?.();
  try {
    await requireSignedWork(headOid);
    await requireLocalBranch();
    input.assertClaim?.();
  } catch (error) {
    await release?.();
    throw error;
  }
  // From this point on, even a rejected Git call may have changed the ref.
  try {
    await git(cwd, [
      "-c", "rebase.updateRefs=false", "rebase", "--no-autostash", "--reapply-cherry-picks", "--gpg-sign", baseOid,
    ], { timeoutMs: 120_000 });
  } catch {
    throw new Error("Local rebase stopped. Inspect signing and resolve or abort any conflicts before resuming.");
  }
  const after = (await git(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
  if (!oid.test(after) || after === baseOid) throw new Error("No work remains after refreshing the branch.");
  // A clean signed checkout can still have moved off the refreshed base.
  const fork = await launchFork(cwd, { headOid: after, baseOid }, history).catch(() => undefined);
  if (fork !== baseOid) {
    throw new Error("Could not confirm the refreshed branch contains the trusted base. Inspect the checkout and repeat the refresh.");
  }
  // An unrelated reset can also leave a signed descendant of the base.
  // Require the branch's most recent update to be this exact transition.
  const ref = "refs/heads/" + input.branch;
  const log = await history(cwd, ["reflog", "show", "-2", "--format=%H%x00%gs", ref, "--"]).catch(() => "");
  const [finish, previous] = log.split("\n");
  if (finish !== after + "\0rebase (finish): " + ref + " onto " + baseOid || !previous?.startsWith(headOid + "\0")) {
    throw new Error("Could not confirm the rebase ref update. Inspect the branch reflog and recheck the refreshed head.");
  }
  await requireSignedWork(after);
  await cleanHead({ ...input, headOid: after }, git);
  input.assertClaim?.();
  return { headOid: after, baseOid };
}

export async function pushFactoryLaunchHead(
  input: LaunchHead & { expectedRemoteOid: string | null },
  git: ThreadGitRunner = defaultThreadGitRunner,
): Promise<void> {
  checkRefs(input);
  const { head } = await remoteHeads(input, git);
  if (head === input.headOid) return;
  if (head !== input.expectedRemoteOid) throw new Error("The remote branch moved. Refresh the push lease.");
  if (head) {
    // A lease protects against races, not data loss. Publication and regression
    // repair both require a descendant of the observed remote branch.
    await git(input.worktreePath, ["merge-base", "--is-ancestor", head, input.headOid]);
  }
  await cleanHead(input, git);
  await input.authorize();
  const ref = `refs/heads/${input.branch}`;
  await git(input.worktreePath, [
    "push", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${ref}:${head ?? ""}`,
    "--", input.remote, `${input.headOid}:${ref}`,
  ], { timeoutMs: 120_000 });
}
