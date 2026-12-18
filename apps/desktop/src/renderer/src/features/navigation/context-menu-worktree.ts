export type ResolvedContextMenuWorktreeAvailability = {
  key: string;
  available: boolean;
};

export type ContextMenuWorktreeState = {
  checking: boolean;
  canCreateWorktree: boolean;
};

/**
 * Resolves the worktree creation state for the open thread context menu.
 *
 * While an async owner check is still in flight for `contextMenuThreadKey`
 * (or only a stale result for a previous thread is cached), preserve the
 * synchronous `localCanCreateWorktree` estimate so a known Git/worktree
 * thread never flashes "New Workspace" before flipping to "New Worktree".
 */
export function resolveContextMenuWorktreeState(params: {
  hasAsyncCheck: boolean;
  contextMenuThreadKey: string | undefined;
  resolvedAvailability: ResolvedContextMenuWorktreeAvailability | undefined;
  localCanCreateWorktree: boolean;
}): ContextMenuWorktreeState {
  const hasResolvedForCurrentThread = Boolean(
    params.hasAsyncCheck
    && params.contextMenuThreadKey !== undefined
    && params.resolvedAvailability?.key === params.contextMenuThreadKey,
  );
  return {
    checking: Boolean(
      params.hasAsyncCheck
      && params.contextMenuThreadKey !== undefined
      && !hasResolvedForCurrentThread,
    ),
    canCreateWorktree: hasResolvedForCurrentThread
      ? params.resolvedAvailability!.available === true
      : params.localCanCreateWorktree,
  };
}
