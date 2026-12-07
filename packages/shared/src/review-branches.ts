import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "./contracts/navigation";

const REVIEW_PREFERRED_BASE_BRANCHES = ["main", "master", "develop", "trunk"];
const REVIEW_REMOTE_AGNOSTIC_BASE_BRANCH_PATTERN =
  /^(main|master|develop|development|trunk)$|^(release|releases|stable|support|maintenance)\//;

export function buildReviewBranchOptions(params: {
  directory?: {
    gitStatus?: Partial<NonNullable<NavigationDirectorySummary["gitStatus"]>>;
  };
  thread?: NavigationThreadSummary;
}): string[] {
  const threadCurrentBranches = [
    params.thread?.gitBranch,
    params.thread?.observedGitBranch,
  ]
    .map((branch) => branch?.trim())
    .filter((branch): branch is string => Boolean(branch));
  const currentBranches = new Set(
    [
      ...threadCurrentBranches,
      ...(threadCurrentBranches.length === 0
        ? [params.directory?.gitStatus?.currentBranch]
        : []),
    ]
      .map((branch) => branch?.trim())
      .filter((branch): branch is string => Boolean(branch)),
  );
  const isCurrentBranch = (candidate?: string): boolean => {
    const value = candidate?.trim();
    if (!value) {
      return false;
    }
    if (currentBranches.has(value)) {
      return true;
    }
    return (
      value.startsWith("origin/")
      && currentBranches.has(value.slice("origin/".length))
    );
  };
  const upstreamBranch = params.directory?.gitStatus?.upstreamBranch?.replace(
    /^origin\//,
    "",
  );
  const directoryCurrentBranch = params.directory?.gitStatus?.currentBranch
    ?.trim()
    .replace(/^origin\//, "");
  const directoryDefaultBranch = params.directory?.gitStatus?.defaultBranch
    ?.trim()
    .replace(/^origin\//, "");
  const baseBranches = params.directory?.gitStatus?.baseBranches ?? [];
  const knownBranches = new Set(
    [
      ...baseBranches,
      ...(params.directory?.gitStatus?.branches ?? []),
      params.directory?.gitStatus?.defaultBranch,
      upstreamBranch,
    ]
      .map((branch) => branch?.trim())
      .filter((branch): branch is string => Boolean(branch)),
  );
  const options = new Set<string>();
  const push = (
    candidate?: string,
    optionsForCandidate?: { allowCurrent?: boolean },
  ): void => {
    const value = candidate?.trim();
    if (
      value
      && (optionsForCandidate?.allowCurrent || !isCurrentBranch(value))
    ) {
      options.add(value);
    }
  };
  const pushIfKnown = (candidate?: string): void => {
    const value = candidate?.trim();
    if (value && knownBranches.has(value)) {
      push(value);
    }
  };
  const pushPreferredDefault = (candidate?: string): void => {
    const value = candidate?.trim().replace(/^origin\//, "");
    if (!value) {
      return;
    }
    pushIfKnown(`origin/${value}`);
    pushIfKnown(value);
  };
  const pushDirectoryDefault = (): void => {
    if (!directoryDefaultBranch) {
      return;
    }
    if (
      threadCurrentBranches.length > 0
      && directoryDefaultBranch === directoryCurrentBranch
      && !REVIEW_REMOTE_AGNOSTIC_BASE_BRANCH_PATTERN.test(directoryDefaultBranch)
    ) {
      return;
    }
    pushPreferredDefault(directoryDefaultBranch);
  };
  const pushInferredBaseBranch = (candidate?: string): void => {
    const value = candidate?.trim();
    if (!value) {
      return;
    }

    const optionCount = options.size;
    if (value.startsWith("origin/")) {
      pushIfKnown(value);
      pushIfKnown(value.slice("origin/".length));
    } else if (REVIEW_REMOTE_AGNOSTIC_BASE_BRANCH_PATTERN.test(value)) {
      pushIfKnown(`origin/${value}`);
      pushIfKnown(value);
    } else {
      pushIfKnown(`origin/${value}`);
      pushIfKnown(value);
    }

    if (options.size === optionCount) {
      push(value);
    }
  };

  const openPrs = (params.thread?.prs ?? []).filter(
    (pr) => pr.lifecycleState === "open" && Boolean(pr.baseRefName?.trim()),
  );
  const pullRequestForCurrentBranch = openPrs.find(
    (pr) => pr.headRefName && isCurrentBranch(pr.headRefName),
  );
  const soleOpenPullRequest = openPrs.length === 1 ? openPrs[0] : undefined;

  // A PR target is more specific than Git's conventional-base heuristic. In
  // particular, it prevents stacked PR reviews from re-reviewing their parent
  // branch's commits as though they were changes against main. When Git
  // already resolved the remote-qualified ref matching that PR target (e.g.
  // `upstream/main` for a PR into `main`), keep that remote qualifier ahead
  // of `origin/main`.
  const prBaseBranch =
    pullRequestForCurrentBranch?.baseRefName
    ?? soleOpenPullRequest?.baseRefName;
  const inferredBaseBranch = params.thread?.gitWorkingState?.baseBranch?.trim();
  const trimmedPrBase = prBaseBranch?.trim();
  const inferredRemotePrefix =
    trimmedPrBase && inferredBaseBranch && inferredBaseBranch.endsWith(`/${trimmedPrBase}`)
      ? inferredBaseBranch.slice(0, inferredBaseBranch.length - trimmedPrBase.length - 1)
      : undefined;
  if (
    inferredRemotePrefix
    && !/(?:^|\/)(?:release|releases|stable|support|maintenance)$/.test(inferredRemotePrefix)
  ) {
    pushInferredBaseBranch(inferredBaseBranch);
  }
  pushInferredBaseBranch(prBaseBranch);
  pushInferredBaseBranch(inferredBaseBranch);
  pushDirectoryDefault();
  for (const branch of REVIEW_PREFERRED_BASE_BRANCHES) {
    pushPreferredDefault(branch);
  }
  push("main", { allowCurrent: true });
  pushIfKnown(upstreamBranch);
  for (const candidate of baseBranches) {
    push(candidate);
  }
  push(params.thread?.gitBranch);
  push(params.thread?.observedGitBranch);
  push(params.directory?.gitStatus?.currentBranch);
  for (const candidate of params.directory?.gitStatus?.branches ?? []) {
    push(candidate);
  }
  return [...options];
}

/**
 * Chooses the thread's primary workspace when it is a linked project with
 * reviewable changes against its inferred base. This keeps multi-project
 * reviews unambiguous by default without guessing for a clean primary
 * workspace.
 */
export function findPreferredReviewWorkspaceCwd(
  thread?: Pick<
    NavigationThreadSummary,
    "gitWorkingState" | "linkedDirectories" | "projectKey"
  >,
): string | undefined {
  const projectKey = normalizeReviewWorkspacePath(thread?.projectKey);
  const gitWorkingState = thread?.gitWorkingState;
  if (
    !projectKey ||
    !gitWorkingState?.baseBranch ||
    (
      (gitWorkingState.baseAheadCommitCount ?? 0) <= 0 &&
      gitWorkingState.dirtyFiles <= 0 &&
      gitWorkingState.untrackedFiles <= 0
    )
  ) {
    return undefined;
  }

  return (thread?.linkedDirectories ?? [])
    .flatMap((directory) => {
      const cwd = (directory.worktreePath ?? directory.path).trim();
      const workspacePath = normalizeReviewWorkspacePath(cwd);
      return workspacePath && reviewWorkspaceContains(workspacePath, projectKey)
        ? [{ cwd, workspacePath }]
        : [];
    })
    .sort((left, right) => right.workspacePath.length - left.workspacePath.length)[0]
    ?.cwd;
}

function normalizeReviewWorkspacePath(value?: string): string | undefined {
  const normalized = value?.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized || undefined;
}

function reviewWorkspaceContains(
  workspacePath: string,
  projectPath: string,
): boolean {
  return (
    workspacePath === projectPath ||
    projectPath.startsWith(`${workspacePath}/`)
  );
}

/** Resolve the primary linked workspace independently of whether it has changes. */
export function findPrimaryReviewWorkspaceCwd(
  thread: NavigationThreadSummary,
): string | undefined {
  const projectKey = normalizeReviewWorkspacePath(thread.projectKey);
  const fallback = thread.linkedDirectories[0]?.worktreePath
    ?? thread.linkedDirectories[0]?.path
    ?? thread.projectKey;
  if (!projectKey) return fallback;

  return thread.linkedDirectories
    .flatMap((directory) => {
      const workspaceCwd = normalizeReviewWorkspacePath(
        directory.worktreePath ?? directory.path,
      );
      const matchLength = [directory.worktreePath, directory.path]
        .map(normalizeReviewWorkspacePath)
        .filter((candidate): candidate is string => Boolean(candidate))
        .filter((candidate) => (
          projectKey === candidate
          || projectKey.startsWith(`${candidate}/`)
        ))
        .reduce((longest, candidate) => Math.max(longest, candidate.length), 0);
      return workspaceCwd && matchLength > 0
        ? [{ matchLength, workspaceCwd }]
        : [];
    })
    .sort((left, right) => right.matchLength - left.matchLength)[0]
    ?.workspaceCwd ?? fallback;
}
