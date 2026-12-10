/**
 * Names a Git branch ref the way people say it: `refs/heads/main` is `main`
 * and `refs/remotes/origin/main` is `origin/main`. Labels never show the
 * `refs/heads/` or `refs/remotes/` namespace.
 */
export function formatGitBranchRef(ref: string): string {
  return ref.replace(/^refs\/(?:heads|remotes)\//, "");
}

/**
 * Names the local branch a ref lands into. Local delivery lands into this
 * checkout's own branch, so `refs/remotes/origin/main` is still `main`.
 */
export function formatLocalBranchRef(ref: string): string {
  const remote = /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref);
  return remote ? remote[1]! : formatGitBranchRef(ref);
}
