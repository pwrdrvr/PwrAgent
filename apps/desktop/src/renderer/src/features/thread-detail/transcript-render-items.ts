import { summarizeActivityLifecycle } from "@pwragent/shared/activity-lifecycle";
import { hasReasoningEntryText } from "@pwragent/shared/codex-protocol-items";
import { collectTurnOutputFiles, supportsThreadOutputFiles } from "./thread-output-files";
import type {
  AppServerBackendKind,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadOutputFile,
  AppServerThreadPlanEntry,
  AppServerThreadReasoningEntry,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  collectTurnArtifactsByTurn,
  type TurnArtifactItem,
} from "@pwragent/shared/thread-artifacts";
import { formatElapsedMs } from "../../lib/format-duration";
import { entriesForTranscriptTurn } from "../../lib/transcript-append";
import { projectCodexBrowserUseEntries } from "./codex-browser-completion";
import { isAutoReviewActivityEntry, isHookActivityEntry } from "./protocol-activity-entries";
import { isLaunchedTodoEntry } from "./launched-todo-entries";
import { isRewindMarkerEntry } from "./rewind-marker-entries";
import { isPlanProposal } from "./plan-review";
import {
  formatFileEditActivitySummary,
  hasTranscriptFileDiff,
  mergeCoalescedActivityDetails,
  summarizeLiveActivity,
} from "./live-transcript-activity";

export type TranscriptRenderItem =
  | {
      type: "entry";
      entry: AppServerThreadEntry;
    }
  | {
      type: "workPhaseGroup";
      /** True while the group represents live in-progress turn or review work. */
      active?: boolean;
      /** Suffix appended after the live elapsed duration, e.g. " · 4 tool updates". */
      activeLabelSuffix?: string;
      activeStartedAt?: number;
      /** Verb for the live elapsed label, e.g. "Reviewing for 1m 20s". */
      activeVerb?: string;
      id: string;
      collapsible: boolean;
      /** Starts open; a click still folds it. */
      defaultExpanded?: boolean;
      entries: AppServerThreadEntry[];
      label: string;
    }
  | {
      type: "turnArtifacts";
      id: string;
      turnId: string;
      turn?: AppServerThreadTurnMetadata;
      artifacts: TurnArtifactItem[];
      outputFiles?: AppServerThreadOutputFile[];
    };

export const ACTIVE_WORK_GROUP_THRESHOLD_MS = 60_000;

export function selectLivePendingReasoningEntry(params: {
  entries: readonly AppServerThreadEntry[];
  activeTurnId?: string;
  pendingStatusText?: string;
  alwaysVisibleEntryIds?: ReadonlySet<string>;
  reviewTurnIds?: ReadonlySet<string>;
}): AppServerThreadReasoningEntry | undefined {
  if (params.pendingStatusText !== "Thinking") {
    return undefined;
  }
  const last = params.entries.at(-1);
  if (
    !last
    || last.type !== "reasoning"
    || last.status !== "in_progress"
    || !hasReasoningEntryText(last)
    || params.alwaysVisibleEntryIds?.has(last.id)
  ) {
    return undefined;
  }
  if (last.turn?.status && last.turn.status !== "in_progress") {
    return undefined;
  }
  if (params.activeTurnId) {
    if (last.turn?.id !== params.activeTurnId) {
      return undefined;
    }
  } else if (last.turn?.id && last.turn.status !== "in_progress") {
    return undefined;
  }
  // Keep live review work collapsed inside its Reviewing group rather than
  // surfacing raw review reasoning underneath the pending bar.
  const turnId = last.turn?.id ?? params.activeTurnId;
  const rootTurnId = typeof last.turn?.rootTurnId === "string"
    ? last.turn.rootTurnId
    : undefined;
  if (turnId) {
    if (params.reviewTurnIds) {
      if (
        params.reviewTurnIds.has(turnId)
        || (rootTurnId !== undefined && params.reviewTurnIds.has(rootTurnId))
      ) {
        return undefined;
      }
    } else {
      const turnEntries = entriesForTranscriptTurn(params.entries, turnId);
      if (turnEntries) {
        const hasReviewInTurn = (entries: Iterable<AppServerThreadEntry>, targetTurnId: string): boolean => {
          for (const entry of entries) {
            if (entry.type === "review" && entry.turn?.id === targetTurnId) {
              return true;
            }
          }
          return false;
        };
        const rootTurnEntries =
          rootTurnId !== undefined && rootTurnId !== turnId
            ? entriesForTranscriptTurn(params.entries, rootTurnId)
            : undefined;
        if (
          hasReviewInTurn(turnEntries, turnId)
          || (rootTurnId !== undefined && rootTurnEntries !== undefined && hasReviewInTurn(rootTurnEntries, rootTurnId))
        ) {
          return undefined;
        }
      } else {
        for (const entry of params.entries) {
          if (
            entry.type === "review"
            && entry.turn?.id
            && (entry.turn.id === turnId || entry.turn.id === rootTurnId)
          ) {
            return undefined;
          }
        }
      }
    }
  }
  return last;
}

export function isHiddenReasoningEntry(
  entry: AppServerThreadEntry,
  hiddenReasoningEntryId: string | undefined,
  alwaysVisibleEntryIds: ReadonlySet<string> | undefined,
): boolean {
  return (
    entry.type === "reasoning"
    && (
      !hasReasoningEntryText(entry)
      || (
        hiddenReasoningEntryId !== undefined
        && entry.id === hiddenReasoningEntryId
        && !staysInView(entry, alwaysVisibleEntryIds)
      )
    )
  );
}

function filterHiddenReasoningEntries(
  entries: AppServerThreadEntry[],
  hiddenReasoningEntryId: string | undefined,
  alwaysVisibleEntryIds: ReadonlySet<string> | undefined,
): AppServerThreadEntry[] {
  let hasHidden = false;
  for (const entry of entries) {
    if (isHiddenReasoningEntry(entry, hiddenReasoningEntryId, alwaysVisibleEntryIds)) {
      hasHidden = true;
      break;
    }
  }
  if (!hasHidden) {
    return entries;
  }
  return entries.filter(
    (entry) => !isHiddenReasoningEntry(entry, hiddenReasoningEntryId, alwaysVisibleEntryIds),
  );
}

export function buildTranscriptRenderItems(params: {
  entries: AppServerThreadEntry[];
  backend?: AppServerBackendKind;
  activeTurnId?: string;
  activeTurnStartedAt?: number;
  activeMessageId?: string;
  alwaysVisibleEntryIds?: ReadonlySet<string>;
  hiddenReasoningEntryId?: string;
  now?: number;
}, prefix?: {
  hasTurnGroups: boolean;
  onCommentaryFallback: () => void;
  priorArtifactEntries?: readonly AppServerThreadEntry[];
}): TranscriptRenderItem[] {
  const visibleEntries = filterHiddenReasoningEntries(
    params.entries,
    params.hiddenReasoningEntryId,
    params.alwaysVisibleEntryIds,
  );
  const projectedEntries = params.backend === "acp:antigravity"
    ? groupAntigravityEdits(visibleEntries, params.alwaysVisibleEntryIds)
    : params.backend === "codex"
      ? projectCodexBrowserUseEntries(
          visibleEntries,
          params.backend,
          params.alwaysVisibleEntryIds,
        )
      : visibleEntries;
  const entries = coalesceLiveToolTails(projectedEntries, params.alwaysVisibleEntryIds);
  const activeTurnId =
    params.activeTurnId ??
    entries.find((entry) => entry.id === params.activeMessageId)?.turn?.id;

  const attachCards = (items: TranscriptRenderItem[], runningTurn?: string) => attachTurnArtifactCards(
    items, entries, runningTurn, prefix?.priorArtifactEntries, params.backend,
  );

  if (params.activeMessageId && !activeTurnId) {
    return attachCards(entries.map((entry) => ({ type: "entry", entry })));
  }

  const { reviewTurnIds, reviewRootByTurnId, reviewTurnsByRootId } =
    collectReviewTurnInfo(entries);

  if (activeTurnId) {
    // A running review folds its work between the cards as it goes, so the
    // transcript reads start card, one collapsed group, result card — rather
    // than streaming every commentary line the review writes along the way.
    const activeReviewRootId = reviewRootByTurnId.get(activeTurnId);
    const activeReviewTurnIds = activeReviewRootId
      ? reviewTurnsByRootId.get(activeReviewRootId) ?? new Set([activeTurnId])
      : undefined;
    const activeReview = activeReviewTurnIds
      ? {
          startedAt: resolveActiveTurnStartedAt(
            entries,
            activeTurnId,
            params.activeTurnStartedAt,
            activeReviewTurnIds,
          ),
          turnId: activeTurnId,
          turnIds: activeReviewTurnIds,
        }
      : undefined;
    const classified = classifyTurnEntries(
      entries,
      params.backend,
      activeReview ? undefined : activeTurnId,
    );
    const groups = buildCompletedGroups(
      entries,
      classified,
      activeReview ? undefined : activeTurnId,
      params.alwaysVisibleEntryIds,
      reviewTurnIds,
      reviewRootByTurnId,
      activeReview,
    );
    const activeGroups = activeReview
      ? []
      : buildActiveWorkGroups(
          entries,
          activeTurnId,
          params.now,
          params.activeTurnStartedAt,
          params.alwaysVisibleEntryIds,
          classified,
        );
    groups.push(...activeGroups);
    if (groups.length > 0) {
      return attachCards(
        renderWithGroups(entries, groups),
        activeTurnId,
      );
    }

    return attachCards(
      entries.map((entry) => ({ type: "entry", entry })),
      activeTurnId,
    );
  }

  const classified = classifyTurnEntries(entries, params.backend);
  const completedGroups = buildCompletedGroups(
    entries,
    classified,
    undefined,
    params.alwaysVisibleEntryIds,
    reviewTurnIds,
    reviewRootByTurnId,
  );
  if (completedGroups.length > 0) {
    return attachCards(renderWithGroups(entries, completedGroups));
  }

  if (prefix?.hasTurnGroups) {
    return attachCards(entries.map(entry => ({ type: "entry", entry })));
  }
  const fallbackGroups = buildCommentaryOnlyGroups(
    entries,
    classified.visibleAcpReplies,
    params.alwaysVisibleEntryIds,
  );
  if (fallbackGroups.length === 0) {
    return attachCards(entries.map((entry) => ({ type: "entry", entry })));
  }

  prefix?.onCommentaryFallback();
  return attachCards(renderWithGroups(entries, fallbackGroups));
}

const antigravityEditGroupCache = new WeakMap<
  AppServerThreadActivityEntry,
  {
    run: AppServerThreadActivityEntry[];
    grouped: AppServerThreadActivityEntry;
  }
>();

/**
 * Antigravity replays one tool row per edit. Fold neighboring successful or
 * active edits like a batched tool activity, keeping each call's exact patch.
 * The original replay entries still own ordering, ids, and diff references.
 *
 * Unchanged multi-edit runs reuse their cached folded entry by object identity
 * so streaming deltas on the active turn do not replace historical row
 * references or invalidate memoized workPhaseGroups.
 */
function groupAntigravityEdits(
  entries: AppServerThreadEntry[],
  alwaysVisibleEntryIds: ReadonlySet<string> | undefined,
): AppServerThreadEntry[] {
  let changed = false;
  const result: AppServerThreadEntry[] = [];
  let run: AppServerThreadActivityEntry[] = [];
  const flush = () => {
    const first = run[0];
    if (!first) return;
    if (run.length === 1) {
      result.push(first);
    } else {
      changed = true;
      const cached = antigravityEditGroupCache.get(first);
      if (
        cached
        && cached.run.length === run.length
        && cached.run.every((entry, index) => entry === run[index])
      ) {
        result.push(cached.grouped);
      } else {
        const details = run.flatMap((entry) => entry.details);
        const grouped: AppServerThreadActivityEntry = {
          ...first,
          summary: formatFileEditActivitySummary(details),
          status: run.some((entry) => entry.status === "in_progress")
            ? "in_progress"
            : run.at(-1)?.status,
          details,
        };
        antigravityEditGroupCache.set(first, { run, grouped });
        result.push(grouped);
      }
    }
    run = [];
  };
  for (const entry of entries) {
    if (entry.type !== "activity" || !entry.turn?.id || entry.tone || entry.detailsRef
      || entry.status === "failed" || entry.status === "cancelled"
      || entry.details.length === 0
      || entry.details.some((detail) => detail.kind !== "write" || !detail.path)
      || staysInView(entry, alwaysVisibleEntryIds)) {
      flush();
      result.push(entry);
      continue;
    }
    if (run[0]?.turn?.id !== entry.turn.id) flush();
    run.push(entry);
  }
  flush();
  return changed ? result : entries;
}

const coalescedLiveToolCache = new WeakMap<
  AppServerThreadActivityEntry,
  {
    live: AppServerThreadActivityEntry;
    merged: AppServerThreadActivityEntry;
  }
>();

function isMergeableToolActivity(
  entry: AppServerThreadEntry | undefined,
  alwaysVisibleEntryIds: ReadonlySet<string> | undefined,
): entry is AppServerThreadActivityEntry {
  return Boolean(
    entry
    && entry.type === "activity"
    && entry.turn?.id
    && entry.details.length > 0
    && !entry.detailsRef
    && !entry.tone
    && !entry.browserUse
    && !entry.id.startsWith("live-diff-")
    && !entry.id.startsWith("live-file-change-")
    && !entry.id.startsWith("context-compaction-")
    && !entry.id.startsWith("acp-compaction:")
    && !entry.id.startsWith("acp-compact:")
    && !entry.id.startsWith("acp-notice:")
    && !entry.id.startsWith("notice:")
    && !isStandaloneOverlayActivity(entry)
    && !isTerminalTurnFailureActivity(entry)
    && !isRewindMarkerEntry(entry)
    && !isTokenUsageActivity(entry)
    && !isImageGenerationActivity(entry)
    && !isRichBrowserUseActivity(entry)
    && !staysInView(entry, alwaysVisibleEntryIds),
  );
}

/**
 * A mid-turn `thread/read` moves completed commands into a replay activity
 * while subsequent commands continue streaming into a trailing `live-tools-*`
 * bucket. Fold that adjacent live tail into the preceding replay activity of
 * the same turn so one uninterrupted tool run stays one collapsible group with
 * a stable disclosure id.
 */
function coalesceLiveToolTails(
  entries: AppServerThreadEntry[],
  alwaysVisibleEntryIds: ReadonlySet<string> | undefined,
): AppServerThreadEntry[] {
  let changed = false;
  const result: AppServerThreadEntry[] = [];
  for (const entry of entries) {
    const previous = result.at(-1);
    if (
      entry.type === "activity"
      && entry.id.startsWith("live-tools-")
      && isMergeableToolActivity(entry, alwaysVisibleEntryIds)
      && isMergeableToolActivity(previous, alwaysVisibleEntryIds)
      && !previous.id.startsWith("live-tools-")
      && previous.turn?.id === entry.turn?.id
    ) {
      changed = true;
      const cached = coalescedLiveToolCache.get(previous);
      if (cached && cached.live === entry) {
        result[result.length - 1] = cached.merged;
        continue;
      }
      const details = mergeCoalescedActivityDetails(previous.details, entry.details);
      const createdAt = previous.createdAt ?? entry.createdAt;
      const merged: AppServerThreadActivityEntry =
        details === previous.details
          ? (createdAt !== previous.createdAt ? { ...previous, createdAt } : previous)
          : {
              ...previous,
              ...(createdAt !== undefined ? { createdAt } : {}),
              turn: entry.turn ?? previous.turn,
              details,
              summary: summarizeLiveActivity(details),
              ...summarizeActivityLifecycle(details),
            };
      coalescedLiveToolCache.set(previous, { live: entry, merged });
      result[result.length - 1] = merged;
      continue;
    }
    result.push(entry);
  }
  return changed ? result : entries;
}

type RenderGroup = {
  active?: boolean;
  activeLabelSuffix?: string;
  activeStartedAt?: number;
  activeVerb?: string;
  collapsible: boolean;
  defaultExpanded?: boolean;
  entries: AppServerThreadEntry[];
  id: string;
  label: string;
};

const renderGroupCache = new WeakMap<AppServerThreadEntry, RenderGroup>();

/**
 * Reuses the previous `RenderGroup` (and its `entries` array reference) when
 * its membership and metadata are unchanged so streaming token deltas on an
 * active turn do not invalidate `React.memo(TranscriptWorkPhaseGroup)` across
 * earlier interim or completed work groups.
 */
function reuseStableRenderGroup(candidate: RenderGroup): RenderGroup {
  const firstEntry = candidate.entries[0];
  if (!firstEntry) {
    return candidate;
  }
  const cached = renderGroupCache.get(firstEntry);
  if (
    cached
    && cached.id === candidate.id
    && cached.active === candidate.active
    && cached.collapsible === candidate.collapsible
    && cached.defaultExpanded === candidate.defaultExpanded
    && cached.activeStartedAt === candidate.activeStartedAt
    && cached.activeVerb === candidate.activeVerb
    && cached.activeLabelSuffix === candidate.activeLabelSuffix
    && cached.entries.length === candidate.entries.length
    && cached.entries.every((entry, index) => entry === candidate.entries[index])
  ) {
    if (cached.label === candidate.label) {
      return cached;
    }
    const updated = { ...candidate, entries: cached.entries };
    renderGroupCache.set(firstEntry, updated);
    return updated;
  }
  renderGroupCache.set(firstEntry, candidate);
  return candidate;
}

function collectReviewTurnInfo(entries: AppServerThreadEntry[]): {
  reviewTurnIds: Set<string>;
  reviewRootByTurnId: Map<string, string>;
  reviewTurnsByRootId: Map<string, Set<string>>;
} {
  const reviewTurnIds = new Set<string>();
  const reviewRootByTurnId = new Map<string, string>();
  const reviewTurnsByRootId = new Map<string, Set<string>>();

  for (const entry of entries) {
    if (entry.type === "review" && entry.turn?.id) {
      const rootId = entry.turn.id;
      reviewTurnIds.add(rootId);
      reviewRootByTurnId.set(rootId, rootId);
      if (!reviewTurnsByRootId.has(rootId)) {
        reviewTurnsByRootId.set(rootId, new Set([rootId]));
      }
    }
  }

  if (reviewTurnIds.size > 0) {
    for (const entry of entries) {
      const turnId = entry.turn?.id;
      const rootTurnId = typeof entry.turn?.rootTurnId === "string"
        ? entry.turn.rootTurnId
        : undefined;
      if (!turnId || !rootTurnId || rootTurnId === turnId || !reviewTurnsByRootId.has(rootTurnId)) {
        continue;
      }
      reviewTurnIds.add(turnId);
      reviewRootByTurnId.set(turnId, rootTurnId);
      reviewTurnsByRootId.get(rootTurnId)!.add(turnId);
    }
  }

  return { reviewTurnIds, reviewRootByTurnId, reviewTurnsByRootId };
}

export function resolveActiveTurnStartedAt(
  entries: readonly AppServerThreadEntry[],
  activeTurnId: string,
  fallbackStartedAt?: number,
  relatedTurnIds?: ReadonlySet<string>,
): number | undefined {
  let earliest = typeof fallbackStartedAt === "number" ? fallbackStartedAt : undefined;
  const activeTurnEntries = entriesForTranscriptTurn(entries, activeTurnId);
  if (activeTurnEntries) {
    const scanEntries = (turnEntries: Iterable<AppServerThreadEntry>): void => {
      for (const entry of turnEntries) {
        const startedAt = entry.turn?.startedAt;
        if (typeof startedAt === "number" && (earliest === undefined || startedAt < earliest)) {
          earliest = startedAt;
        }
      }
    };
    scanEntries(activeTurnEntries);
    if (relatedTurnIds) {
      for (const relatedTurnId of relatedTurnIds) {
        if (relatedTurnId !== activeTurnId) {
          const relatedEntries = entriesForTranscriptTurn(entries, relatedTurnId);
          if (relatedEntries) {
            scanEntries(relatedEntries);
          }
        }
      }
    }
    return earliest;
  }
  for (const entry of entries) {
    const turn = entry.turn;
    if (!turn || (turn.id !== activeTurnId && !relatedTurnIds?.has(turn.id))) {
      continue;
    }
    const startedAt = turn.startedAt;
    if (typeof startedAt === "number" && (earliest === undefined || startedAt < earliest)) {
      earliest = startedAt;
    }
  }
  return earliest;
}

function buildActiveWorkGroups(
  entries: AppServerThreadEntry[],
  activeTurnId: string,
  now = Date.now(),
  fallbackStartedAt?: number,
  alwaysVisibleEntryIds?: ReadonlySet<string>,
  classified?: ClassifiedTurnEntries,
): RenderGroup[] {
  const startedAt = resolveActiveTurnStartedAt(entries, activeTurnId, fallbackStartedAt);
  const elapsedMs =
    typeof startedAt === "number" ? Math.max(now - startedAt, 0) : undefined;
  const { interimReplies, trailingFileDiffs } =
    classified ?? classifyTurnEntries(entries, undefined, activeTurnId);

  const segments: AppServerThreadEntry[][] = [];
  let currentSegment: AppServerThreadEntry[] = [];
  const flushSegment = (): void => {
    if (currentSegment.length > 0) {
      if (hasConcreteWork(currentSegment, trailingFileDiffs)) {
        segments.push(currentSegment);
      }
      currentSegment = [];
    }
  };

  for (const entry of entries) {
    // Live auto-review notices, hook notifications, denied reviews, and launched
    // to-do cards stay in view at top level without joining or splitting the
    // active turn's work group.
    if (isTransparentToWorkGrouping(entry)) {
      continue;
    }
    const canJoin =
      !staysInView(entry, alwaysVisibleEntryIds)
      && entry.turn?.id === activeTurnId
      && (
        isWorkPhaseEntry(entry, trailingFileDiffs)
        || interimReplies.has(entry)
      );
    if (!canJoin) {
      flushSegment();
      continue;
    }
    currentSegment.push(entry);
  }
  flushSegment();

  if (segments.length === 0) {
    return [];
  }

  const pastThreshold =
    typeof elapsedMs === "number"
    && elapsedMs > ACTIVE_WORK_GROUP_THRESHOLD_MS;
  const groups: RenderGroup[] = [];

  for (const [segmentIndex, segmentEntries] of segments.entries()) {
    if (segmentIndex === 0) {
      if (pastThreshold) {
        const activeLabelSuffix = toolUpdateCountSuffix(segmentEntries);
        groups.push(reuseStableRenderGroup({
          active: true,
          activeStartedAt: startedAt,
          ...(activeLabelSuffix ? { activeLabelSuffix } : {}),
          collapsible: true,
          defaultExpanded: true,
          entries: segmentEntries,
          id: `work:${activeTurnId}:active`,
          label: `Working for ${formatElapsedMs(elapsedMs)}${activeLabelSuffix ?? ""}`,
        }));
      } else if (segmentEntries.length >= 2) {
        groups.push(reuseStableRenderGroup({
          active: true,
          collapsible: true,
          defaultExpanded: true,
          entries: segmentEntries,
          id: `work:${activeTurnId}:active`,
          label: `Working${toolUpdateCountSuffix(segmentEntries) ?? ""}`,
        }));
      }
    } else if (pastThreshold || segmentEntries.length >= 2) {
      // A mid-turn user steer, async question, or rich media/browser card
      // split the active turn into another work segment. Keep it expanded and
      // collapsible without creating a second detached "Working for" wrapper;
      // use "More work" only when an earlier work group was already emitted.
      groups.push(reuseStableRenderGroup({
        active: true,
        collapsible: true,
        defaultExpanded: true,
        entries: segmentEntries,
        id: `work:${activeTurnId}:active:${segmentIndex}`,
        label: groups.length === 0
          ? `Working${toolUpdateCountSuffix(segmentEntries) ?? ""}`
          : "More work",
      }));
    }
  }

  return groups;
}

function buildCompletedGroups(
  entries: AppServerThreadEntry[],
  classified: ClassifiedTurnEntries,
  excludeTurnId?: string,
  alwaysVisibleEntryIds?: ReadonlySet<string>,
  reviewTurnIds?: ReadonlySet<string>,
  reviewRootByTurnId?: ReadonlyMap<string, string>,
  activeReview?: { startedAt?: number; turnId: string; turnIds: ReadonlySet<string> },
): RenderGroup[] {
  const groups: RenderGroup[] = [];
  const groupIds = new Set<string>();
  const completedWorkTurnIds = new Set<string>();
  // A review's replies fold only between its cards. One after the result card,
  // or in a review that ended without one, is what the reviewer said last and
  // stays in view.
  const lastReviewIndexByTurn = new Map<string, number>();
  entries.forEach((entry, index) => {
    if (entry.type === "review" && entry.turn?.id) {
      const canonicalId = reviewRootByTurnId?.get(entry.turn.id) ?? entry.turn.id;
      lastReviewIndexByTurn.set(canonicalId, index);
    }
  });
  const { interimReplies, trailingFileDiffs, visibleAcpReplies } = classified;
  let currentEntries: AppServerThreadEntry[] = [];
  let currentTurnId: string | undefined;

  const flushCurrent = (): void => {
    if (currentEntries.length === 0 || !currentTurnId) {
      currentEntries = [];
      currentTurnId = undefined;
      return;
    }

    // The visible answer may be the only row that has received completion.
    const turn = readCompletedTurn(currentEntries) ?? classified.completedAcpTurns.get(currentTurnId);
    const liveReview =
      !turn && activeReview?.turnIds.has(currentTurnId) ? activeReview : undefined;
    if (!turn && !liveReview) {
      currentEntries = [];
      currentTurnId = undefined;
      return;
    }

    const hasWork = hasConcreteWork(currentEntries, trailingFileDiffs);
    const hasInterimMessages = currentEntries.some(isAssistantMessage);
    // Standalone reasoning with no concrete tool work or interim commentary
    // renders directly through its own collapsible TranscriptReasoning block
    // rather than inside an empty "previous messages" group.
    if (!liveReview && !hasWork && !hasInterimMessages) {
      currentEntries = [];
      currentTurnId = undefined;
      return;
    }
    const firstEntryId = currentEntries[0]?.id ?? groups.length.toString();
    const baseId = `${hasWork ? "work" : "commentary"}:${currentTurnId}:${firstEntryId}:complete`;
    const repeatedWorkTurn = hasWork && completedWorkTurnIds.has(currentTurnId);
    const id = groupIds.has(baseId) ? `${baseId}:${groups.length}` : baseId;
    groupIds.add(id);
    groups.push(reuseStableRenderGroup({
      // Same id the finished turn will produce, so a group opened mid-review
      // stays open when the review completes.
      ...(liveReview
        ? {
            active: true,
            activeStartedAt: liveReview.startedAt,
            activeVerb: "Reviewing",
          }
        : {}),
      collapsible: true,
      entries: currentEntries,
      id,
      // No completed metadata means this is the live review (checked above).
      label: !turn
        ? "Reviewing"
        : hasWork
          ? repeatedWorkTurn
            ? "More work"
            : workGroupLabel(
                turn,
                currentEntries,
                reviewTurnIds?.has(currentTurnId) ? "Reviewed" : "Worked",
              )
          : previousMessagesLabel(currentEntries.filter(isAssistantMessage).length),
    }));
    if (hasWork) {
      completedWorkTurnIds.add(currentTurnId);
    }
    currentEntries = [];
    currentTurnId = undefined;
  };

  for (const [index, entry] of entries.entries()) {
    // Auto-review notices and launched to-do cards stay in view at top level:
    // they neither join a turn's work group nor split it, so each renders
    // after the group it arrived among.
    if (isTransparentToWorkGrouping(entry)) {
      continue;
    }
    const turnId = entry.turn?.id;
    const reviewCanonicalTurnId = turnId ? reviewRootByTurnId?.get(turnId) ?? turnId : "";
    const isReplyBetweenReviewCards =
      Boolean(turnId)
      && isAssistantMessage(entry)
      && (Boolean(turnId && activeReview?.turnIds.has(turnId))
        || index < (lastReviewIndexByTurn.get(reviewCanonicalTurnId) ?? -1));
    const canJoinGroup =
      !staysInView(entry, alwaysVisibleEntryIds)
      && turnId
      && turnId !== excludeTurnId
      && (visibleAcpReplies.get(turnId) !== entry || isReplyBetweenReviewCards)
      && (
        isWorkPhaseEntry(entry, trailingFileDiffs)
        || isReplyBetweenReviewCards
        || interimReplies.has(entry)
      );

    if (!canJoinGroup) {
      flushCurrent();
      continue;
    }

    if (currentTurnId && currentTurnId !== turnId) {
      flushCurrent();
    }

    currentTurnId = turnId;
    currentEntries.push(entry);
  }

  flushCurrent();
  return openStoppedTurnTails(entries, groups);
}

/**
 * A turn the operator stopped before it answered keeps its last work group
 * open. That work was on screen while the turn ran, and with no reply below
 * it, folding it left one "Worked for" line where the turn's output had been.
 * A turn that replied after its last group folds as usual.
 */
function openStoppedTurnTails(
  entries: AppServerThreadEntry[],
  groups: RenderGroup[],
): RenderGroup[] {
  const stoppedTurnIds = new Set<string>();
  for (const entry of entries) {
    if (
      entry.turn
      && (entry.turn.status === "cancelled" || entry.turn.status === "interrupted")
    ) {
      stoppedTurnIds.add(entry.turn.id);
    }
  }
  if (stoppedTurnIds.size === 0) {
    return groups;
  }

  const groupOfEntry = new Map<AppServerThreadEntry, RenderGroup>();
  for (const group of groups) {
    for (const entry of group.entries) {
      groupOfEntry.set(entry, group);
    }
  }
  // Walking backward, the first entry met of a group is its last one.
  const tails = new Set<RenderGroup>();
  const settledTurnIds = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    const turnId = entry.turn?.id;
    if (!turnId || !stoppedTurnIds.has(turnId) || settledTurnIds.has(turnId)) {
      continue;
    }
    const group = groupOfEntry.get(entry);
    if (group) {
      tails.add(group);
      settledTurnIds.add(turnId);
    } else if (isAssistantMessage(entry)) {
      settledTurnIds.add(turnId);
    }
  }

  return tails.size === 0
    ? groups
    : groups.map((group) =>
        tails.has(group) ? { ...group, defaultExpanded: true } : group
      );
}

/**
 * Classifies two turn-shape roles for completed work folding:
 *
 * 1. Trailing (post-answer) file-diff rows: a cumulative `live-diff-*` row or
 *    a file-diff activity that lands directly after the turn's answer with no
 *    subsequent work or reply stays at top level and never folds that answer.
 *    Mid-turn file edits (before the answer, or before more work, or in a turn
 *    with no answer) fold into the turn's work group instead of splitting it
 *    into repeated "Edited ..." / "More work" rows; their patches stay
 *    expandable inside the group and in the Edits rail/panel.
 *
 * 2. Interim assistant replies: Codex tags mid-turn prose `commentary`, while
 *    Claude tags no reply and ACP replay tags even mid-turn replies `final`.
 *    Work after a reply usually makes it interim. On successful ACP turns,
 *    keep the last reply visible even if a tool update lands after it.
 *    A user message or rewind marker resets the search so a steered reply
 *    stays in view. A non-ACP turn that tags commentary still protects its
 *    sole/last `final` answer from a late tool row, and an all-failed trailing
 *    tool call never folds the answer before it.
 */
type ClassifiedTurnEntries = {
  completedAcpTurns: Map<string, AppServerThreadTurnMetadata>;
  visibleAcpReplies: Map<string, AppServerThreadEntry>;
  interimReplies: Set<AppServerThreadEntry>;
  trailingFileDiffs: Set<AppServerThreadEntry>;
};

function classifyTurnEntries(
  entries: AppServerThreadEntry[],
  backend?: AppServerBackendKind,
  activeTurnId?: string,
): ClassifiedTurnEntries {
  const acpBackend = isAcpBackend(backend);
  const completedAcpTurns = new Map<string, AppServerThreadTurnMetadata>();
  const visibleAcpReplies = new Map<string, AppServerThreadEntry>();
  const phaseTaggedTurnIds = new Set<string>();
  const fileDiffImmediatelyAfterAnswer = new Set<AppServerThreadEntry>();

  let forwardTurnId: string | undefined;
  let immediatelyAfterAnswer = false;
  for (const entry of entries) {
    // Live and replay rows can disagree until the completion reaches every row.
    if (acpBackend && entry.turn?.status === "completed" && entry.turn.id !== activeTurnId) {
      completedAcpTurns.set(entry.turn.id, entry.turn);
    }
    if (isStandaloneOverlayActivity(entry)) {
      continue;
    }
    if ((entry.type === "message" && entry.role === "user") || isRewindMarkerEntry(entry)) {
      forwardTurnId = undefined;
      immediatelyAfterAnswer = false;
      continue;
    }
    const turnId = entry.turn?.id;
    if (!turnId) {
      forwardTurnId = undefined;
      immediatelyAfterAnswer = false;
      continue;
    }
    if (turnId !== forwardTurnId) {
      forwardTurnId = turnId;
      immediatelyAfterAnswer = false;
    }
    if (entry.type === "activity") {
      if (isTokenUsageActivity(entry) || isTerminalTurnFailureActivity(entry)) {
        continue;
      }
      if (
        isFileDiffActivity(entry)
        && turnId !== activeTurnId
        && !entry.id.startsWith("live-tools-")
      ) {
        if (immediatelyAfterAnswer) {
          fileDiffImmediatelyAfterAnswer.add(entry);
        }
        continue;
      }
      if (!isAllFailedActivity(entry)) {
        immediatelyAfterAnswer = false;
      }
      continue;
    }
    if (entry.type === "plan") {
      immediatelyAfterAnswer = false;
      continue;
    }
    if (isAssistantMessage(entry)) {
      if (entry.phase === "commentary") {
        phaseTaggedTurnIds.add(turnId);
      }
      immediatelyAfterAnswer = entry.phase !== "commentary" && entry.phase !== "partial";
    }
  }

  const interimReplies = new Set<AppServerThreadEntry>();
  const trailingFileDiffs = new Set<AppServerThreadEntry>();
  let backwardTurnId: string | undefined;
  let sawReplyAfter = false;
  let sawFinalAfter = false;
  let sawNonFailedWorkAfter = false;
  let sawAnyWorkOrCommentaryAfter = false;
  let sawSteerAfterInTurn = false;

  const resetBackwardSegment = (nextTurnId?: string, keepSteerInTurn = false) => {
    backwardTurnId = nextTurnId;
    sawReplyAfter = false;
    sawFinalAfter = false;
    sawNonFailedWorkAfter = false;
    sawAnyWorkOrCommentaryAfter = false;
    sawSteerAfterInTurn = keepSteerInTurn;
  };

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    // A review notice or launched to-do card is not work: an answer it follows is still the answer.
    if (isStandaloneOverlayActivity(entry)) {
      continue;
    }
    if ((entry.type === "message" && entry.role === "user") || isRewindMarkerEntry(entry)) {
      const steerTurnId = entry.turn?.id;
      if (steerTurnId && steerTurnId === backwardTurnId) {
        resetBackwardSegment(steerTurnId, true);
      } else {
        resetBackwardSegment();
      }
      continue;
    }
    const turnId = entry.turn?.id;
    if (!turnId) {
      resetBackwardSegment();
      continue;
    }
    if (turnId !== backwardTurnId) {
      resetBackwardSegment(turnId);
    }
    if (
      entry.type === "activity"
      && (isTokenUsageActivity(entry) || isTerminalTurnFailureActivity(entry))
    ) {
      continue;
    }
    if (entry.type === "activity" && isFileDiffActivity(entry)) {
      const hasWorkOrReplyAfter = sawReplyAfter || sawNonFailedWorkAfter;
      const isTrailing =
        !hasWorkOrReplyAfter
        && (
          entry.id.startsWith("live-diff-")
          || (turnId !== activeTurnId
            && !acpBackend
            && !entry.id.startsWith("live-tools-")
            && !sawSteerAfterInTurn
            && fileDiffImmediatelyAfterAnswer.has(entry))
        );
      if (isTrailing) {
        trailingFileDiffs.add(entry);
      } else {
        sawAnyWorkOrCommentaryAfter = true;
        if (!isAllFailedActivity(entry)) {
          sawNonFailedWorkAfter = true;
        }
      }
      continue;
    }
    if (
      (entry.type === "activity" && isRichBrowserUseActivity(entry))
      || isConcreteWorkEntry(entry)
    ) {
      sawAnyWorkOrCommentaryAfter = true;
      if (!isAllFailedActivity(entry)) {
        sawNonFailedWorkAfter = true;
      }
      continue;
    }
    if (isAssistantMessage(entry)) {
      // A pre-tool ACP reply can still be partial when the turn completes.
      // Keep its phase intact and never promote thoughts or empty stream tails.
      if (
        completedAcpTurns.has(turnId)
        && !visibleAcpReplies.has(turnId)
        && !sawSteerAfterInTurn
        && entry.phase !== "commentary"
        && /\S/.test(entry.text)
      ) {
        visibleAcpReplies.set(turnId, entry);
        sawReplyAfter = true;
        continue;
      }
      if (entry.phase === "commentary" || entry.phase === "partial") {
        sawAnyWorkOrCommentaryAfter = true;
        continue;
      }
      const isProtectedCodexFinal =
        !acpBackend
        && entry.phase === "final"
        && phaseTaggedTurnIds.has(turnId)
        && !sawFinalAfter;
      if (
        !isProtectedCodexFinal
        && (sawNonFailedWorkAfter || (sawAnyWorkOrCommentaryAfter && sawReplyAfter))
      ) {
        interimReplies.add(entry);
      }
      sawReplyAfter = true;
      if (entry.phase === "final") {
        sawFinalAfter = true;
      }
    }
  }

  return { interimReplies, trailingFileDiffs, completedAcpTurns, visibleAcpReplies };
}

function isAcpBackend(backend: AppServerBackendKind | undefined): boolean {
  return typeof backend === "string" && backend.startsWith("acp:");
}

function buildCommentaryOnlyGroup(
  messages: AppServerThreadMessageEntry[]
): RenderGroup {
  return {
    collapsible: true,
    entries: messages,
    id: `commentary:${messages[0]?.id ?? "start"}:${messages[messages.length - 1]?.id ?? "end"}:complete`,
    label: previousMessagesLabel(messages.length),
  };
}

function buildCommentaryOnlyGroups(
  entries: AppServerThreadEntry[],
  visibleAcpReplies: ReadonlyMap<string, AppServerThreadEntry>,
  alwaysVisibleEntryIds?: ReadonlySet<string>,
): RenderGroup[] {
  const groups: RenderGroup[] = [];
  let currentMessages: AppServerThreadMessageEntry[] = [];

  const flushCurrent = (): void => {
    if (currentMessages.length === 0) {
      return;
    }
    groups.push(buildCommentaryOnlyGroup(currentMessages));
    currentMessages = [];
  };

  const completedTurnIds = new Set<string>();
  for (const entry of entries) {
    if (entry.turn && isCompletedTurnMetadata(entry.turn)) {
      completedTurnIds.add(entry.turn.id);
    }
  }

  for (const entry of entries) {
    if (isTransparentToWorkGrouping(entry)) {
      continue;
    }
    if (
      !staysInView(entry, alwaysVisibleEntryIds)
      && (!entry.turn || visibleAcpReplies.get(entry.turn.id) !== entry)
      && isAssistantInterimMessage(entry)
      && !isLiveInProgressTurn(entry.turn, completedTurnIds)
    ) {
      currentMessages.push(entry);
      continue;
    }
    flushCurrent();
  }

  flushCurrent();
  return groups;
}

function isLiveInProgressTurn(
  turn: AppServerThreadTurnMetadata | undefined,
  completedTurnIds: ReadonlySet<string>
): boolean {
  return Boolean(
    turn &&
      turn.status === "in_progress" &&
      !isCompletedTurnMetadata(turn) &&
      !completedTurnIds.has(turn.id)
  );
}

function isCompletedTurnMetadata(turn: AppServerThreadTurnMetadata): boolean {
  return (
    turn.status === "completed" ||
    turn.status === "failed" ||
    turn.status === "cancelled" ||
    turn.status === "interrupted" ||
    typeof turn.durationMs === "number" ||
    typeof turn.completedAt === "number"
  );
}

function renderWithGroups(
  entries: AppServerThreadEntry[],
  groups: RenderGroup[]
): TranscriptRenderItem[] {
  const entryToGroup = new Map<AppServerThreadEntry, RenderGroup>();
  const groupedEntries = new Set<AppServerThreadEntry>();

  for (const group of groups) {
    for (const entry of group.entries) {
      groupedEntries.add(entry);
    }
    const firstEntry = group.entries[0];
    if (firstEntry) {
      entryToGroup.set(firstEntry, group);
    }
  }

  const items: TranscriptRenderItem[] = [];
  for (const entry of entries) {
    const group = entryToGroup.get(entry);
    if (group) {
      items.push({ type: "workPhaseGroup", ...group });
    }
    if (groupedEntries.has(entry)) {
      continue;
    }

    items.push({ type: "entry", entry });
  }

  return items;
}

/**
 * Inserts a turn-end artifact card for each finished turn that published,
 * updated, or opened an artifact. Sits immediately after the turn's answer and
 * any trailing file diffs (or the last work row when a turn has no answer),
 * and before usage or terminal failure rows. Running turns show nothing until
 * the turn ends.
 */
function attachTurnArtifactCards(
  items: TranscriptRenderItem[],
  entries: AppServerThreadEntry[],
  activeTurnId: string | undefined,
  priorArtifactEntries?: readonly AppServerThreadEntry[],
  backend?: AppServerBackendKind,
): TranscriptRenderItem[] {
  const byTurn = collectTurnArtifactsByTurn(entries, {
    priorEntries: priorArtifactEntries,
  });
  const filesByTurn = !backend || supportsThreadOutputFiles(backend) ? collectTurnOutputFiles(entries, activeTurnId) : undefined;
  for (const turnId of filesByTurn?.keys() ?? []) {
    if (!byTurn.has(turnId)) byTurn.set(turnId, []);
  }
  if (!byTurn.size) {
    return items;
  }

  const completedTurnIds = new Set<string>();
  const turnMetadataById = new Map<string, AppServerThreadTurnMetadata>();
  for (const entry of entries) {
    const turn = entry.turn;
    if (!turn?.id) {
      continue;
    }
    if (isCompletedTurnMetadata(turn)) {
      completedTurnIds.add(turn.id);
      turnMetadataById.set(turn.id, turn);
    } else if (!turnMetadataById.has(turn.id)) {
      turnMetadataById.set(turn.id, turn);
    }
  }

  const eligibleTurns = new Map<string, TurnArtifactItem[]>();
  for (const [turnId, artifacts] of byTurn) {
    if (turnId === activeTurnId) {
      continue;
    }
    const turn = turnMetadataById.get(turnId);
    if (isLiveInProgressTurn(turn, completedTurnIds)) {
      continue;
    }
    eligibleTurns.set(turnId, artifacts);
  }
  if (eligibleTurns.size === 0) {
    return items;
  }

  const anchorIndexByTurn = new Map<string, number>();
  const fallbackIndexByTurn = new Map<string, number>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item.type === "turnArtifacts") {
      continue;
    }
    if (item.type === "workPhaseGroup") {
      for (const groupEntry of item.entries) {
        const groupTurnId = groupEntry.turn?.id;
        if (!groupTurnId || !eligibleTurns.has(groupTurnId)) {
          continue;
        }
        fallbackIndexByTurn.set(groupTurnId, index);
        anchorIndexByTurn.set(groupTurnId, index);
      }
      continue;
    }
    const turnId = item.entry.turn?.id;
    if (!turnId || !eligibleTurns.has(turnId)) {
      continue;
    }
    fallbackIndexByTurn.set(turnId, index);
    if (
      item.entry.type === "activity"
      && (
        isTokenUsageActivity(item.entry)
        || isTerminalTurnFailureActivity(item.entry)
        || isStandaloneOverlayActivity(item.entry)
      )
    ) {
      continue;
    }
    anchorIndexByTurn.set(turnId, index);
  }

  const insertAfterIndex = new Map<number, Extract<TranscriptRenderItem, { type: "turnArtifacts" }>[]>();
  for (const [turnId, artifacts] of eligibleTurns) {
    const anchor = anchorIndexByTurn.get(turnId) ?? fallbackIndexByTurn.get(turnId);
    if (anchor === undefined) {
      continue;
    }
    const list = insertAfterIndex.get(anchor) ?? [];
    const files = filesByTurn?.get(turnId);
    list.push({
      type: "turnArtifacts",
      id: `turn-artifacts:${turnId}`,
      turnId,
      turn: turnMetadataById.get(turnId),
      artifacts,
      ...(files ? { outputFiles: files } : {}),
    });
    insertAfterIndex.set(anchor, list);
  }

  if (insertAfterIndex.size === 0) {
    return items;
  }

  const result: TranscriptRenderItem[] = [];
  for (let index = 0; index < items.length; index += 1) {
    result.push(items[index]!);
    const cards = insertAfterIndex.get(index);
    if (cards) {
      result.push(...cards);
    }
  }
  return result;
}

/**
 * A question waits on the operator, so it never folds into work, whatever its
 * phase. Folded, it lost its answer controls and the To-dos row that links to
 * it had nothing to scroll to.
 */
function staysInView(
  entry: AppServerThreadEntry,
  alwaysVisibleEntryIds: ReadonlySet<string> | undefined,
): boolean {
  // A proposed plan asks the operator for a decision, like an async question,
  // so a work group never folds it away. Live and replay agree: the rule
  // reads only the entry.
  return Boolean(alwaysVisibleEntryIds?.has(entry.id))
    || isAsyncQuestionMessage(entry)
    || isPlanProposal(entry);
}

function isAsyncQuestionMessage(entry: AppServerThreadEntry): boolean {
  return asyncQuestionsOfEntry(entry) !== undefined;
}

/** The questions Codex asked in an entry, when the entry draws a question card. */
export function asyncQuestionsOfEntry(
  entry: AppServerThreadEntry,
): AppServerThreadMessageEntry["questions"] {
  return isAssistantMessage(entry)
    && entry.delivery === "async"
    && entry.questions?.length
    ? entry.questions
    : undefined;
}

/**
 * In a review turn every assistant message is working output: the review's
 * answer is its result card. A streamed reply carries no `commentary` phase
 * until it completes, so matching on the phase alone would show each line of
 * a running review before folding it away.
 */
function isAssistantMessage(
  entry: AppServerThreadEntry,
): entry is AppServerThreadMessageEntry {
  return entry.type === "message" && entry.role === "assistant";
}

function isAssistantInterimMessage(
  entry: AppServerThreadEntry | undefined
): entry is AppServerThreadMessageEntry {
  return (
    entry?.type === "message" &&
    entry.role === "assistant" &&
    (entry.phase === "commentary" || entry.phase === "partial")
  );
}

function isDeniedGuardianReviewActivity(entry: AppServerThreadEntry): boolean {
  return entry.type === "activity"
    && entry.details.some((detail) => detail.guardianReview?.status === "denied");
}

function isStandaloneOverlayActivity(entry: AppServerThreadEntry): boolean {
  return (
    isAutoReviewActivityEntry(entry)
    || isHookActivityEntry(entry)
    || isDeniedGuardianReviewActivity(entry)
    || isLaunchedTodoEntry(entry)
  );
}

// A Codex hook prompt requests a revision. Work after it must stay below the
// prompt even when the surrounding activities are folded into work groups.
function isTransparentToWorkGrouping(entry: AppServerThreadEntry): boolean {
  return !(entry.type === "activity" && entry.hookPrompt) && isStandaloneOverlayActivity(entry);
}

function isWorkPhaseEntry(
  entry: AppServerThreadEntry,
  trailingFileDiffs?: ReadonlySet<AppServerThreadEntry>,
): entry is
  | AppServerThreadMessageEntry
  | AppServerThreadActivityEntry
  | AppServerThreadPlanEntry
  | AppServerThreadReasoningEntry {
  if (entry.type === "activity") {
    return (
      !isTerminalTurnFailureActivity(entry) &&
      !isRewindMarkerEntry(entry) &&
      !isLaunchedTodoEntry(entry) &&
      !isDeniedGuardianReviewActivity(entry) &&
      !isHookActivityEntry(entry) &&
      !isImageGenerationActivity(entry) &&
      !(trailingFileDiffs ? trailingFileDiffs.has(entry) : isFileDiffActivity(entry)) &&
      !isRichBrowserUseActivity(entry) &&
      !isTokenUsageActivity(entry)
    );
  }

  if (entry.type === "plan" || entry.type === "reasoning") {
    return true;
  }

  return isAssistantInterimMessage(entry);
}

function hasConcreteWork(
  entries: AppServerThreadEntry[],
  trailingFileDiffs?: ReadonlySet<AppServerThreadEntry>,
): boolean {
  return entries.some((entry) =>
    trailingFileDiffs
      ? entry.type === "plan"
        || (entry.type === "activity"
          && !isTerminalTurnFailureActivity(entry)
          && !isRewindMarkerEntry(entry)
          && !isLaunchedTodoEntry(entry)
          && !isDeniedGuardianReviewActivity(entry)
          && !isHookActivityEntry(entry)
          && !isImageGenerationActivity(entry)
          && !trailingFileDiffs.has(entry)
          && !isRichBrowserUseActivity(entry)
          && !isTokenUsageActivity(entry))
      : isConcreteWorkEntry(entry),
  );
}

export function isConcreteWorkEntry(
  entry: AppServerThreadEntry
): entry is AppServerThreadActivityEntry | AppServerThreadPlanEntry {
  return (
    entry.type === "plan" ||
    (entry.type === "activity" &&
      !isTerminalTurnFailureActivity(entry) &&
      !isRewindMarkerEntry(entry) &&
      !isLaunchedTodoEntry(entry) &&
      !isDeniedGuardianReviewActivity(entry) &&
      !isHookActivityEntry(entry) &&
      !isImageGenerationActivity(entry) &&
      (!isFileDiffActivity(entry) || entry.id.startsWith("live-tools-")) &&
      !isRichBrowserUseActivity(entry) &&
      !isTokenUsageActivity(entry))
  );
}

function isAllFailedActivity(
  entry: AppServerThreadActivityEntry | AppServerThreadPlanEntry,
): boolean {
  return entry.type === "activity"
    && entry.status === "failed"
    && entry.details.every((detail) => detail.status === "failed");
}

function isTerminalTurnFailureActivity(
  entry: AppServerThreadActivityEntry
): boolean {
  return (
    entry.id.startsWith("turn-failed:") &&
    entry.status === "failed" &&
    entry.turn?.status === "failed"
  );
}

function isFileDiffActivity(entry: AppServerThreadActivityEntry): boolean {
  return entry.details.some(hasTranscriptFileDiff);
}

function isRichBrowserUseActivity(entry: AppServerThreadActivityEntry): boolean {
  return Boolean(entry.browserUse && !entry.browserUse.standalone);
}

function isImageGenerationActivity(entry: AppServerThreadActivityEntry): boolean {
  return entry.details.some((detail) => Boolean(detail.imageGeneration));
}

function isTokenUsageActivity(entry: AppServerThreadActivityEntry): boolean {
  return (
    entry.id.startsWith("live-token-usage-") ||
    entry.id.startsWith("live-turn-usage-") ||
    entry.summary.startsWith("Turn usage:") ||
    entry.summary.startsWith("Monitor usage:") ||
    entry.summary.startsWith("Usage:") ||
    entry.summary.startsWith("Latest request usage:")
  );
}

function readCompletedTurn(
  entries: AppServerThreadEntry[]
): AppServerThreadTurnMetadata | undefined {
  return entries
    .map((entry) => entry.turn)
    .find((turn): turn is AppServerThreadTurnMetadata =>
      Boolean(turn && isCompletedTurnMetadata(turn))
    );
}

function toolUpdateCountSuffix(
  entries: readonly AppServerThreadEntry[],
): string | undefined {
  let count = 0;
  for (const entry of entries) {
    if (
      entry.type === "activity"
      // Keep the startup notice available when expanded without counting it
      // as tool work.
      && !(entry.tone === "warning"
        && entry.status !== "failed"
        && entry.summary.startsWith("Warning: Under-development features enabled:"))
    ) {
      count += 1;
    }
  }
  return count >= 2 ? ` · ${count} tool updates` : undefined;
}

// The heading is a count, never a digest of the work it hides. Tool labels
// carry whole command lines and file paths, so quoting even three of them
// wrapped the collapsed row across several lines of the detail it exists to
// fold away. Expanding the group shows every tool row.
function workGroupLabel(
  turn: AppServerThreadTurnMetadata,
  entries: AppServerThreadEntry[],
  verb: "Reviewed" | "Worked",
): string {
  const base = typeof turn.durationMs === "number" && turn.durationMs > 60_000
    ? `${verb} for ${formatElapsedMs(turn.durationMs)}`
    : typeof turn.startedAt === "number"
      && typeof turn.completedAt === "number"
      && turn.completedAt > turn.startedAt + 60_000
      ? `${verb} for ${formatElapsedMs(turn.completedAt - turn.startedAt)}`
      : "Previous work";
  return `${base}${toolUpdateCountSuffix(entries) ?? ""}`;
}

function previousMessagesLabel(count: number): string {
  return `${count} previous ${count === 1 ? "message" : "messages"}`;
}

export { formatElapsedMs };
