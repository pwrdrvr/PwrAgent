/**
 * Scope-bound state and dismissal memory for composer error rail entries.
 *
 * Composer stays mounted across thread and launchpad switches. Keeping each
 * transient error tagged with its originating scope key guarantees a zero-frame
 * boundary on switch and blocks late async rejections from leaking onto another
 * thread or launchpad. Keeping dismissal memory keyed by scope key guarantees
 * dismissing a persisted error (such as `thread.agentChange.error`) survives
 * thread switches and composer remounts without hiding an independent error on
 * another scope.
 */

export type ScopedErrorSlot<Meta = undefined> = {
  readonly error?: {
    readonly scopeKey: string;
    readonly message: string;
    readonly meta?: Meta;
  };
  readonly occurrence: number;
};

export type ActiveScopedError<Meta = undefined> = {
  readonly message: string;
  readonly occurrence: number;
  readonly meta?: Meta;
};

export function createEmptyScopedErrorSlot<Meta = undefined>(): ScopedErrorSlot<Meta> {
  return { occurrence: 0 };
}

export function setScopedErrorSlot<Meta = undefined>(
  current: ScopedErrorSlot<Meta>,
  scopeKey: string,
  message: string | undefined,
  meta?: Meta,
): ScopedErrorSlot<Meta> {
  if (message === undefined) {
    return clearScopedErrorSlot(current, scopeKey);
  }
  return {
    error: meta === undefined ? { scopeKey, message } : { scopeKey, message, meta },
    occurrence: current.occurrence + 1,
  };
}

export function clearScopedErrorSlot<Meta = undefined>(
  current: ScopedErrorSlot<Meta>,
  scopeKey?: string,
): ScopedErrorSlot<Meta> {
  if (!current.error) return current;
  if (scopeKey !== undefined && current.error.scopeKey !== scopeKey) return current;
  return { occurrence: current.occurrence };
}

export function pruneScopedErrorSlot<Meta = undefined>(
  current: ScopedErrorSlot<Meta>,
  activeScopeKey: string,
): ScopedErrorSlot<Meta> {
  if (!current.error || current.error.scopeKey === activeScopeKey) return current;
  return { occurrence: current.occurrence };
}

export function readScopedErrorSlot<Meta = undefined>(
  current: ScopedErrorSlot<Meta>,
  activeScopeKey: string,
): ActiveScopedError<Meta> | undefined {
  if (!current.error || current.error.scopeKey !== activeScopeKey) return undefined;
  return current.error.meta === undefined
    ? { message: current.error.message, occurrence: current.occurrence }
    : { message: current.error.message, occurrence: current.occurrence, meta: current.error.meta };
}

export type ComposerErrorDismissalTarget = {
  readonly id: string;
  readonly message: string | undefined;
  readonly occurrence?: number;
};

export type ComposerErrorDismissalRegistry = {
  /**
   * Prunes stale dismissals for `scopeKey` only: entries whose message cleared
   * or changed (or whose occurrence bumped) forget their dismissal so a fresh
   * error with the same text can show again. Reconcile the changed scope when
   * its entries update, even if it is inactive. Sources that only deliver the
   * latest snapshot must identify each fresh error by its occurrence. When an
   * unchanged error gains an occurrence, remember it with the dismissal.
   */
  reconcile: (scopeKey: string, entries: readonly ComposerErrorDismissalTarget[]) => void;
  dismiss: (scopeKey: string, entry: ComposerErrorDismissalTarget) => void;
  isDismissed: (scopeKey: string, entry: ComposerErrorDismissalTarget) => boolean;
};

export function composerErrorDismissalSignature(entry: ComposerErrorDismissalTarget): string {
  return JSON.stringify([entry.occurrence ?? 0, entry.message]);
}

type DismissedComposerError = { message: string; occurrence?: number };

function matchesDismissal(
  dismissed: DismissedComposerError | undefined,
  entry: ComposerErrorDismissalTarget,
): boolean {
  return dismissed !== undefined
    && dismissed.message === entry.message
    && (dismissed.occurrence === undefined
      || entry.occurrence === undefined
      || dismissed.occurrence === entry.occurrence);
}

export function createComposerErrorDismissalRegistry(): ComposerErrorDismissalRegistry {
  const dismissedByScope = new Map<string, Map<string, DismissedComposerError>>();

  const reconcile = (
    scopeKey: string,
    entries: readonly ComposerErrorDismissalTarget[],
  ): void => {
    const scopeDismissals = dismissedByScope.get(scopeKey);
    if (!scopeDismissals) return;
    const activeById = new Map<string, ComposerErrorDismissalTarget>();
    for (const entry of entries) {
      if (entry.message) activeById.set(entry.id, entry);
    }
    for (const [entryId, dismissed] of scopeDismissals) {
      const current = activeById.get(entryId);
      if (!current || !matchesDismissal(dismissed, current)) {
        scopeDismissals.delete(entryId);
      } else if (dismissed.occurrence === undefined && current.occurrence !== undefined) {
        scopeDismissals.set(entryId, { ...dismissed, occurrence: current.occurrence });
      }
    }
    if (scopeDismissals.size === 0) {
      dismissedByScope.delete(scopeKey);
    }
  };

  const dismiss = (scopeKey: string, entry: ComposerErrorDismissalTarget): void => {
    if (!entry.message) return;
    let scopeDismissals = dismissedByScope.get(scopeKey);
    if (!scopeDismissals) {
      scopeDismissals = new Map();
      dismissedByScope.set(scopeKey, scopeDismissals);
    }
    scopeDismissals.set(entry.id, { message: entry.message, occurrence: entry.occurrence });
  };

  const isDismissed = (scopeKey: string, entry: ComposerErrorDismissalTarget): boolean =>
    matchesDismissal(dismissedByScope.get(scopeKey)?.get(entry.id), entry);

  return { reconcile, dismiss, isDismissed };
}
