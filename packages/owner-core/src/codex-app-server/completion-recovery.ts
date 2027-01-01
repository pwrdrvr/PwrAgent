import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadReplay,
  AppServerThreadTurnStatus,
} from "@pwragent/shared/contracts/normalized-app-server";

export type CodexArtifactRecoveryCursor = {
  v: 1;
  coveredTurnId: string;
  coveredAt: number;
};

export type CodexCompletionRecoveryRequest = {
  threadId: string;
  recoverTurnId: string;
  coveredTurnId?: string;
};

export type CodexCompletionRecoveryScannedTurn = {
  id: string;
  status?: AppServerThreadTurnStatus;
  rootTurnId?: string | null;
  hasEnteredReview: boolean;
  hasExitedReview: boolean;
};

export type CodexCompletionRecoveryCoverage = {
  complete: boolean;
  matchedCursor: boolean;
  scannedTurns: CodexCompletionRecoveryScannedTurn[];
  alreadyCoveredTurnIds: string[];
};

export type CodexCompletionRecoveryMetrics = {
  headerTurnsRead: number;
  hydratedTurns: number;
  projectedTurns: number;
  usedInlineFallback: boolean;
  usedDeferredCommandOutput: boolean;
};

export type CodexCompletionRecoveryResult = {
  replay: AppServerThreadReplay;
  coverage: CodexCompletionRecoveryCoverage;
  metrics: CodexCompletionRecoveryMetrics;
};

export function isCodexTurnStatusSettled(
  status: AppServerThreadTurnStatus | string | undefined,
): boolean {
  return (
    status === "completed"
    || status === "failed"
    || status === "interrupted"
    || status === "cancelled"
  );
}

/**
 * Pure longest-settled-prefix cursor rule for Codex background completion
 * recovery. Never advances past an in-progress turn, an open inline native
 * review (`enteredReviewMode` without `exitedReviewMode`), a child turn whose
 * outer review turn in the delta is still open, or any turn whose review
 * import, usage durability, or native worker repair did not succeed.
 */
export function computeNextCodexArtifactCursor(params: {
  previousCoveredTurnId?: string;
  coverage: CodexCompletionRecoveryCoverage;
  failedReviewTurnIds: ReadonlySet<string>;
  failedReviewWithoutTurnId: boolean;
  usagePersisted: boolean;
  workersRepaired: boolean;
}): string | undefined {
  const baseline = params.coverage.matchedCursor
    ? params.previousCoveredTurnId
    : undefined;
  if (
    !params.coverage.complete
    || !params.usagePersisted
    || !params.workersRepaired
    || params.failedReviewWithoutTurnId
  ) {
    return baseline;
  }

  const openTurnIds = new Set<string>();
  const childrenByRoot = new Map<string, string[]>();
  for (const turn of params.coverage.scannedTurns) {
    if (typeof turn.rootTurnId === "string" && turn.rootTurnId !== turn.id) {
      let children = childrenByRoot.get(turn.rootTurnId);
      if (!children) {
        children = [];
        childrenByRoot.set(turn.rootTurnId, children);
      }
      children.push(turn.id);
    }
    const isTerminalAborted =
      turn.status === "failed"
      || turn.status === "interrupted"
      || turn.status === "cancelled";
    if (
      !isCodexTurnStatusSettled(turn.status)
      || (!isTerminalAborted && turn.hasEnteredReview && !turn.hasExitedReview)
    ) {
      openTurnIds.add(turn.id);
    }
  }
  // Propagate open status from an outer review turn to any child turn in the
  // same scanned delta in O(N) so the cursor never splits an open review.
  const queue = [...openTurnIds];
  for (let head = 0; head < queue.length; head += 1) {
    const children = childrenByRoot.get(queue[head]!);
    if (!children) continue;
    for (const childId of children) {
      if (!openTurnIds.has(childId)) {
        openTurnIds.add(childId);
        queue.push(childId);
      }
    }
  }

  let candidate = baseline;
  for (const turn of params.coverage.scannedTurns) {
    if (openTurnIds.has(turn.id) || params.failedReviewTurnIds.has(turn.id)) {
      break;
    }
    candidate = turn.id;
  }
  return candidate;
}

export function isCodexNativeSubAgentActivityEntry(
  entry: AppServerThreadEntry,
): entry is AppServerThreadActivityEntry {
  return (
    entry.type === "activity"
    && entry.details.some(
      (detail) => detail.command?.subAgent?.origin === "codex-native",
    )
  );
}

export function replayContainsCodexNativeSubAgent(
  replay: AppServerThreadReplay,
): boolean {
  return replay.entries.some(isCodexNativeSubAgentActivityEntry);
}

/**
 * Coalesces a queued transcript repair replay with an incoming replay while an
 * earlier repair is still in flight. A full non-paginated replay supersedes
 * the queue; a bounded/delta replay preserves older `codex-native` worker
 * activity entries so background completion recovery never clobbers queued
 * worker coverage from a fuller foreground read or earlier delta.
 */
export function mergePendingTranscriptRepairReplay(
  existing: AppServerThreadReplay | undefined,
  incoming: AppServerThreadReplay,
): AppServerThreadReplay {
  if (!existing || !incoming.pagination.hasPreviousPage) {
    return incoming;
  }
  const existingWorkers = existing.entries.filter(
    isCodexNativeSubAgentActivityEntry,
  );
  if (existingWorkers.length === 0) {
    return incoming;
  }
  const incomingIds = new Set(incoming.entries.map((entry) => entry.id));
  const retained = existingWorkers.filter((entry) => !incomingIds.has(entry.id));
  if (retained.length === 0) {
    return incoming;
  }
  return {
    ...incoming,
    entries: [...retained, ...incoming.entries],
  };
}

/**
 * Extracts chronological turn descriptors from a normalized replay when raw
 * provider turn headers are unavailable (such as full-read seeding or mock
 * clients).
 */
export function summarizeScannedTurnsFromReplay(
  replay: AppServerThreadReplay,
  orderedTurns?: ReadonlyArray<{
    id: string;
    status?: AppServerThreadTurnStatus;
    rootTurnId?: string | null;
  }>,
): CodexCompletionRecoveryScannedTurn[] {
  const byId = new Map<string, CodexCompletionRecoveryScannedTurn>();
  const order: string[] = [];
  const ensure = (
    id: string,
    status?: AppServerThreadTurnStatus,
    rootTurnId?: string | null,
  ): CodexCompletionRecoveryScannedTurn => {
    let record = byId.get(id);
    if (!record) {
      record = {
        id,
        status,
        ...(rootTurnId !== undefined ? { rootTurnId } : {}),
        hasEnteredReview: false,
        hasExitedReview: false,
      };
      byId.set(id, record);
      order.push(id);
    } else {
      if (status !== undefined) {
        record.status = status;
      }
      if (rootTurnId !== undefined && record.rootTurnId === undefined) {
        record.rootTurnId = rootTurnId;
      }
    }
    return record;
  };

  for (const turn of orderedTurns ?? []) {
    ensure(turn.id, turn.status, turn.rootTurnId);
  }

  for (const entry of replay.entries) {
    const turnId = entry.turn?.id;
    if (!turnId) {
      continue;
    }
    const record = ensure(turnId, undefined, entry.turn?.rootTurnId);
    if (entry.turn?.status === "failed") {
      record.status = "failed";
    } else if (
      record.status !== "failed"
      && entry.turn?.status !== undefined
      && (
        record.status === undefined
        || (
          !isCodexTurnStatusSettled(record.status)
          && isCodexTurnStatusSettled(entry.turn.status)
        )
      )
    ) {
      record.status = entry.turn.status;
    }
    if (entry.type === "review") {
      const isStart = entry.displayText !== undefined && !entry.output;
      if (isStart) {
        record.hasEnteredReview = true;
      } else {
        record.hasExitedReview = true;
      }
    }
  }

  return order.map((id) => byId.get(id)!);
}

/**
 * Slices a replay to exclude entries belonging to turns already covered by
 * `coveredTurnId` (retained in `replay` only for `recoverTurnId` output
 * extraction or split-review reconciliation).
 */
export function filterUncoveredReplayEntries(
  replay: AppServerThreadReplay,
  alreadyCoveredTurnIds: readonly string[],
): AppServerThreadReplay {
  if (alreadyCoveredTurnIds.length === 0) {
    return replay;
  }
  const covered = new Set(alreadyCoveredTurnIds);
  const entries = replay.entries.filter(
    (entry) => !entry.turn?.id || !covered.has(entry.turn.id),
  );
  if (entries.length === replay.entries.length) {
    return replay;
  }
  return {
    ...replay,
    entries,
  };
}
