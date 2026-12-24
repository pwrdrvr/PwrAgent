import path from "node:path";
import type { FactoryDeliveryLoopIssueInput } from "@pwragent/shared/factory-delivery-loop";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { PrSummary, ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { resolveLandedPullRequest } from "@pwragent/shared/landed-pull-request";
import type { PromptValues } from "@pwragent/shared/prompt-template";

export type PromptContext = {
  /** Composer scope stays on the checkout even when repo.path is a worktree. */
  projectPath?: string;
  repo?: { name?: string; path?: string };
  git?: { branch?: string; base?: string; diff_stat?: string };
  pr?: Pick<PrSummary, "number" | "title" | "url">;
  issue?: { key: string; title?: string; url?: string };
  thread?: { id: string; title?: string };
  date?: Date;
};

export function threadPromptIssue(
  thread: Pick<AppServerThreadSummary, "source" | "id">,
  issues: Pick<FactoryDeliveryLoopIssueInput, "owningThreadId" | "key" | "title" | "externalUrl">[],
): PromptContext["issue"] {
  const url = buildThreadUrl({ backend: thread.source, threadId: thread.id });
  const owned = issues.filter(({ owningThreadId }) => owningThreadId === url
    || (thread.source === "codex" && owningThreadId === thread.id));
  // A coordinator can own several issues. It must choose one explicitly.
  if (owned.length !== 1) return undefined;
  const [{ key, title, externalUrl }] = owned;
  return { key, title, url: externalUrl };
}

export function threadPromptContext(
  threadId: string,
  thread?: AppServerThreadSummary,
  overlay?: ThreadOverlayState,
  pr?: PrSummary,
  canonicalPrs?: readonly PrSummary[],
): PromptContext {
  const directory = thread?.linkedDirectories[0] ?? overlay?.extraLinkedDirectories[0];
  const git = thread?.gitWorkingState;
  const branch = overlay?.observedGitBranch ?? thread?.observedGitBranch ?? directory?.gitBranch
    ?? overlay?.gitBranch ?? thread?.gitBranch;
  const prsForLandedCheck = canonicalPrs
    ?? (pr
      ? [
          pr,
          ...(overlay?.prs ?? []).filter((candidate) =>
            candidate.url !== pr.url
            && !(candidate.provider === pr.provider && candidate.org === pr.org
              && candidate.repo === pr.repo && candidate.number === pr.number)),
        ]
      : overlay?.prs);
  const landed = Boolean(git && resolveLandedPullRequest({
    prs: prsForLandedCheck,
    gitWorkingState: git,
    branch,
    repositoryKey: directory?.repositoryKey,
  }));
  const diff = git && (!landed && git.baseDiffFiles !== undefined
    ? [git.baseDiffFiles, git.baseDiffAdditions, git.baseDiffDeletions]
    : [git.dirtyFiles, git.dirtyAdditions, git.dirtyDeletions]);
  return {
    projectPath: directory?.path,
    thread: { id: threadId, title: overlay?.title ?? thread?.title },
    repo: directory && { name: path.basename(directory.path), path: directory.worktreePath ?? directory.path },
    git: {
      branch,
      base: git?.baseBranch ?? pr?.baseRefName,
      diff_stat: diff && diff.every((value) => value !== undefined)
        ? diff[0] + " files, +" + diff[1] + " -" + diff[2] : undefined,
    },
    pr,
  };
}

export function promptContextTokens(context: PromptContext = {}): PromptValues {
  const { repo, git, pr, issue, thread, date } = context;
  const tokens: PromptValues = { "date.iso": (date ?? new Date()).toISOString() };
  const values = {
    "repo.name": repo?.name ?? (repo?.path && path.basename(repo.path)),
    "repo.path": repo?.path,
    "git.branch": git?.branch,
    "git.base": git?.base,
    "git.diff_stat": git?.diff_stat,
    "pr.number": pr?.number,
    "pr.title": pr?.title,
    "pr.url": pr?.url,
    "issue.key": issue?.key,
    "issue.title": issue?.title,
    "issue.url": issue?.url,
    "thread.id": thread?.id,
    "thread.title": thread?.title,
  };
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) tokens[name] = value;
  }
  return tokens;
}
