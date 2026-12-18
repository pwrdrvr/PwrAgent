import { runPrMetadataGit } from "./pr-metadata-process";

const GIT_OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/**
 * The commit checked out where a thread works on a PR, when it is past the
 * head the status cache last saw: a push the forge has not reported yet.
 *
 * Undefined when the checkout is at that head, is on another branch, does
 * not contain it, was never pushed, or Git cannot tell. The first directory
 * on the PR's branch decides.
 */
export async function readLocalHeadPastPrHead(params: {
  directories: readonly string[];
  cachedHeadSha: string;
  /** The PR's head branch. A checkout on another branch is not this PR's. */
  headRefName?: string;
  timeoutMs?: number;
}): Promise<string | undefined> {
  const options = { timeout: params.timeoutMs ?? 5_000, purpose: "pr-local-head" as const };
  const cachedHeadSha = params.cachedHeadSha.trim().toLowerCase();
  if (!GIT_OBJECT_ID.test(cachedHeadSha)) return undefined;
  for (const cwd of params.directories) {
    let head: string;
    try {
      const { stdout } = await runPrMetadataGit(
        cwd,
        ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"],
        options,
      );
      const [sha, branch] = stdout.trim().split(/\r?\n/);
      if (!sha || !GIT_OBJECT_ID.test(sha)) continue;
      head = sha.toLowerCase();
      const onPrBranch = !params.headRefName || branch === params.headRefName;
      if (!onPrBranch) {
        // A thread can work on a local branch named differently from the PR's
        // remote head ref (e.g. `codex/pr-777` pushed to `dependabot/...`).
        // Only treat it as this PR's push when the PR's remote-tracking ref
        // points directly to `HEAD` and `cachedHeadSha` is a known non-descendant.
        if (head === cachedHeadSha) continue;
        const pushedMatch = await isPushedForceOrRenamedTip({
          cwd,
          head,
          cachedHeadSha,
          headRefName: params.headRefName!,
          options,
        });
        if (pushedMatch) return head;
        continue;
      }
    } catch {
      continue;
    }
    if (head === cachedHeadSha) return undefined;
    try {
      // Exits 0 only when the cached head is an ancestor of HEAD. A checkout
      // behind the PR, or one that never fetched its head, is not ahead.
      await runPrMetadataGit(
        cwd,
        ["merge-base", "--is-ancestor", cachedHeadSha, head],
        options,
      );
    } catch (error) {
      // Exit 1 means both commits exist in this repo and cachedHeadSha is not
      // an ancestor of HEAD (e.g. a rebased force-push). Exit 128, timeouts, or
      // signals cannot prove HEAD is past cachedHeadSha.
      if (isGitExitCode1(error) && params.headRefName && await isPushedForceOrRenamedTip({
        cwd,
        head,
        cachedHeadSha,
        headRefName: params.headRefName,
        options,
      })) {
        return head;
      }
      return undefined;
    }
    // A local commit is a push only once a remote-tracking ref holds it. An
    // unpushed commit never reaches the forge, so its CI result never comes.
    return await isOnRemoteTrackingRef({
      cwd,
      head,
      ...(params.headRefName ? { headRefName: params.headRefName } : {}),
      options,
    })
      ? head
      : undefined;
  }
  return undefined;
}

function isGitExitCode1(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return candidate.code === 1 && candidate.killed !== true && !candidate.signal;
}

function remoteTrackingPattern(headRefName: string | undefined): string {
  // Scope `for-each-ref` to the target branch name when it has no glob
  // metacharacters so repos with many remote refs stay O(remotes).
  if (!headRefName || /[*?[\]\\]/.test(headRefName)) return "refs/remotes/";
  return `refs/remotes/*/${headRefName}`;
}

async function isPushedForceOrRenamedTip(params: {
  cwd: string;
  head: string;
  cachedHeadSha: string;
  headRefName: string;
  options: { timeout: number; purpose: "pr-local-head" };
}): Promise<boolean> {
  if (!await isRemoteTrackingTipMatch({
    cwd: params.cwd,
    head: params.head,
    headRefName: params.headRefName,
    options: params.options,
  })) {
    return false;
  }
  // Exit 0 means HEAD is behind cachedHeadSha. Exit 1 proves both commits
  // exist locally and HEAD is not an ancestor of cachedHeadSha. Any other
  // error (exit 128 for unfetched cachedHeadSha, timeout, signal) returns false.
  try {
    await runPrMetadataGit(
      params.cwd,
      ["merge-base", "--is-ancestor", params.head, params.cachedHeadSha],
      params.options,
    );
    return false;
  } catch (error) {
    return isGitExitCode1(error);
  }
}

async function isRemoteTrackingTipMatch(params: {
  cwd: string;
  head: string;
  headRefName: string;
  options: { timeout: number; purpose: "pr-local-head" };
}): Promise<boolean> {
  try {
    const { stdout } = await runPrMetadataGit(
      params.cwd,
      [
        "for-each-ref",
        "--points-at",
        params.head,
        "--format=%(refname)",
        "--",
        remoteTrackingPattern(params.headRefName),
      ],
      params.options,
    );
    for (const line of stdout.split(/\r?\n/)) {
      const refname = line.trim();
      if (!refname.startsWith("refs/remotes/")) continue;
      const branch = refname.slice("refs/remotes/".length).split("/").slice(1).join("/");
      if (branch.length > 0 && branch !== "HEAD" && branch === params.headRefName) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Whether a remote-tracking ref contains `head`. With a branch name, only a
 * ref for that branch counts, on any remote: a fork PR pushes to the fork.
 */
async function isOnRemoteTrackingRef(params: {
  cwd: string;
  head: string;
  headRefName?: string;
  options: { timeout: number };
}): Promise<boolean> {
  try {
    const { stdout } = await runPrMetadataGit(
      params.cwd,
      [
        "for-each-ref",
        "--contains",
        params.head,
        "--format=%(refname)",
        "--",
        remoteTrackingPattern(params.headRefName),
      ],
      params.options,
    );
    // refs/remotes/<remote>/<branch>; the remote's HEAD alias is no branch.
    const branches = stdout
      .split(/\r?\n/)
      .map((ref) => ref.trim().slice("refs/remotes/".length).split("/").slice(1).join("/"))
      .filter((branch) => branch.length > 0 && branch !== "HEAD");
    return params.headRefName === undefined
      ? branches.length > 0
      : branches.includes(params.headRefName);
  } catch {
    return false;
  }
}
