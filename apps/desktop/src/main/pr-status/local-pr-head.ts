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
        if (head === cachedHeadSha) return undefined;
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
    } catch {
      // A rebased force-push rewrites history so cachedHeadSha is no longer
      // an ancestor of HEAD. Recognize it when the PR's remote-tracking ref
      // already points at HEAD and HEAD is not behind cachedHeadSha.
      if (params.headRefName && await isPushedForceOrRenamedTip({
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
  // A checkout that never fetched cachedHeadSha cannot prove it pushed past it.
  try {
    await runPrMetadataGit(
      params.cwd,
      ["cat-file", "-e", `${params.cachedHeadSha}^{commit}`],
      params.options,
    );
  } catch {
    return false;
  }
  // Behind cachedHeadSha: someone else pushed a newer commit after HEAD.
  try {
    await runPrMetadataGit(
      params.cwd,
      ["merge-base", "--is-ancestor", params.head, params.cachedHeadSha],
      params.options,
    );
    return false;
  } catch {
    return true;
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
      ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/"],
      params.options,
    );
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const space = trimmed.indexOf(" ");
      if (space <= 0) continue;
      const oid = trimmed.slice(0, space).toLowerCase();
      if (oid !== params.head) continue;
      const refname = trimmed.slice(space + 1);
      const branch = refname.slice("refs/remotes/".length).split("/").slice(1).join("/");
      if (branch === params.headRefName) return true;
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
      ["for-each-ref", "--contains", params.head, "--format=%(refname)", "refs/remotes/"],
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
