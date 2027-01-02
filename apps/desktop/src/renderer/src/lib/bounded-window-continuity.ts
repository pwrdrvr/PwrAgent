import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";

export type BoundedWindowContinuityInput = {
  currentResponse: AppServerReadThreadResponse | undefined;
  freshResponse: AppServerReadThreadResponse;
  restart: boolean;
  hydratedFromOwner: boolean;
  continuousStream: boolean;
  previousPageTurnIds: ReadonlySet<string> | undefined;
  observedLiveTurnIds: ReadonlySet<string> | undefined;
  optimisticEntries: readonly AppServerThreadEntry[];
  retainedLiveEntries?: readonly AppServerThreadEntry[];
  matchesOptimisticUserMessage?: (
    freshEntry: AppServerThreadMessageEntry,
    optimisticEntry: AppServerThreadMessageEntry,
  ) => boolean;
};

export type BoundedWindowContinuityResult = {
  unprovenWindow: boolean;
  provenWindowAdvance: boolean;
  archivedPrefixEntries: AppServerThreadEntry[];
};

const MAX_OBSERVED_LIVE_TURNS_PER_THREAD = 16;

export function recordObservedLiveTurn(
  store: Map<string, Set<string>>,
  threadKey: string,
  turnId: string | undefined,
): void {
  if (!turnId || turnId.startsWith("pending:")) {
    return;
  }
  let turns = store.get(threadKey);
  if (!turns) {
    turns = new Set();
    store.set(threadKey, turns);
  }
  turns.delete(turnId);
  turns.add(turnId);
  while (turns.size > MAX_OBSERVED_LIVE_TURNS_PER_THREAD) {
    const oldest = turns.values().next().value;
    if (oldest === undefined) break;
    turns.delete(oldest);
  }
}

/**
 * Evaluates whether a newly arrived bounded PWF3 `thread.window` head response
 * continues the currently displayed owner-verified transcript without skipping
 * unseen entries or turns.
 *
 * Continuity holds when either:
 * 1. The window membership digest is unchanged;
 * 2. The oldest entry of `freshResponse` overlaps an entry already in
 *    `currentResponse` (with fragment-boundary safety for split >16 KiB messages),
 *    in which case entries preceding the overlap rolled off the narrow tail and
 *    are archived into `loadedHistory`; or
 * 3. On a continuous open session (`continuousStream === true`), `freshResponse`
 *    starts at the beginning of a newly started/sent turn observed live by this
 *    session (not a mid-turn jump inside an already-seen turn), in which case
 *    prior turns in `currentResponse` are archived into `loadedHistory` instead
 *    of collapsing behind `Load earlier · Load details`.
 */
export function evaluateBoundedWindowContinuity(
  input: BoundedWindowContinuityInput,
): BoundedWindowContinuityResult {
  const {
    currentResponse,
    freshResponse,
    restart,
    hydratedFromOwner,
    continuousStream,
    previousPageTurnIds,
    observedLiveTurnIds,
    optimisticEntries,
    retainedLiveEntries,
    matchesOptimisticUserMessage,
  } = input;
  const oldWindow = currentResponse?.replay.pagination.window;
  const newWindow = freshResponse.replay.pagination.window;

  if (!oldWindow && !newWindow) {
    return {
      unprovenWindow: false,
      provenWindowAdvance: false,
      archivedPrefixEntries: [],
    };
  }
  if (
    restart
    || !currentResponse
    || !hydratedFromOwner
    || currentResponse.replay.entries.length === 0
  ) {
    return {
      unprovenWindow: oldWindow?.membership !== newWindow?.membership,
      provenWindowAdvance: false,
      archivedPrefixEntries: [],
    };
  }
  if (oldWindow && newWindow && oldWindow.membership === newWindow.membership) {
    return {
      unprovenWindow: false,
      provenWindowAdvance: false,
      archivedPrefixEntries: [],
    };
  }
  if (!newWindow) {
    // Switching from a bounded window to full `thread.history` (e.g. Load details)
    // changes cursor projection (`pwf3:window:` -> `pwf3:turn:`), so old window
    // cursors cannot be reused directly.
    return {
      unprovenWindow: true,
      provenWindowAdvance: false,
      archivedPrefixEntries: [],
    };
  }

  const freshEntries = freshResponse.replay.entries;
  if (freshEntries.length === 0) {
    return {
      unprovenWindow: true,
      provenWindowAdvance: false,
      archivedPrefixEntries: [],
    };
  }

  const firstNew = freshEntries[0]!;
  const firstNewTurnId = firstNew.turn?.id;
  const firstNewFragment = newWindow.fragments.find(
    (fragment) =>
      fragment.id === firstNew.id
      && (firstNewTurnId === undefined || fragment.turnId === firstNewTurnId),
  );
  const currentEntries = currentResponse.replay.entries;
  const freshHasPrevious = Boolean(
    freshResponse.replay.pagination.supportsPagination
    && freshResponse.replay.pagination.hasPreviousPage,
  );

  // Path A: `freshResponse`'s oldest entry directly overlaps `currentResponse`.
  const overlapIndex = currentEntries.findIndex((entry) => entry.id === firstNew.id);
  if (overlapIndex >= 0) {
    let fragmentSafe = true;
    if (firstNewFragment?.partial) {
      const oldEntry = currentEntries[overlapIndex]!;
      const oldFragment = oldWindow?.fragments.find(
        (fragment) =>
          fragment.id === firstNewFragment.id
          && fragment.turnId === firstNewFragment.turnId
          && fragment.trailingBytes === firstNewFragment.trailingBytes,
      );
      fragmentSafe = Boolean(
        oldFragment
        && (
          (oldFragment.partial === firstNewFragment.partial
            && oldFragment.bytes === firstNewFragment.bytes)
          || (
            firstNewFragment.trailingBytes === 0
            && oldEntry.type === "message"
            && firstNew.type === "message"
            && firstNew.text.startsWith(oldEntry.text)
          )
        ),
      );
    }
    if (fragmentSafe) {
      return {
        unprovenWindow: false,
        provenWindowAdvance: true,
        archivedPrefixEntries:
          freshHasPrevious && overlapIndex > 0
            ? currentEntries.slice(0, overlapIndex)
            : [],
      };
    }
  }

  // Path B: Continuous open session advancing from settled prior turn(s) to a
  // newly started or newly sent turn (e.g. Codex `limit: 1` turn head window).
  if (continuousStream && !firstNewFragment?.partial && firstNewTurnId !== undefined) {
    const isNewTurn = !previousPageTurnIds?.has(firstNewTurnId);
    if (isNewTurn) {
      const matchingOptimisticUser =
        firstNew.type === "message" && firstNew.role === "user"
          ? optimisticEntries.some(
              (entry) =>
                entry.type === "message"
                && entry.role === "user"
                && Boolean(matchesOptimisticUserMessage?.(firstNew, entry)),
            )
          : false;
      const matchingLiveEntry =
        optimisticEntries.some((entry) => entry.id === firstNew.id)
        || Boolean(retainedLiveEntries?.some((entry) => entry.id === firstNew.id));
      const startsNewTurn =
        (firstNew.type === "message" && firstNew.role === "user")
        || matchingLiveEntry;
      const observedNextTurn =
        Boolean(observedLiveTurnIds?.has(firstNewTurnId))
        || matchingOptimisticUser
        || matchingLiveEntry;

      if (startsNewTurn && observedNextTurn) {
        return {
          unprovenWindow: false,
          provenWindowAdvance: true,
          archivedPrefixEntries: freshHasPrevious
            ? currentEntries.filter((entry) => entry.turn?.id !== firstNewTurnId)
            : [],
        };
      }
    }
  }

  return {
    unprovenWindow: true,
    provenWindowAdvance: false,
    archivedPrefixEntries: [],
  };
}
