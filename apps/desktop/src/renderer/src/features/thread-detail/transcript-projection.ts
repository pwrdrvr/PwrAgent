import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { artifactRefsFromEntry } from "@pwragent/shared/thread-artifacts";
import { isTranscriptAppend, isTranscriptTailRevision } from "../../lib/segmented-transcript";
import { appendTranscriptSnapshot } from "../../lib/transcript-append";
import { parseCodexBrowserCompletionTitle } from "./codex-browser-completion";
import {
  buildTranscriptRenderItems,
  isHiddenReasoningEntry,
  type TranscriptRenderItem,
} from "./transcript-render-items";

type Input = Parameters<typeof buildTranscriptRenderItems>[0];
type Boundary = { entry: number; row: number };
type TurnIndex = {
  first: Map<string, number>;
  complexTurns: Set<string>;
  firstInterim: number;
  firstGroup: Map<string, number>;
  artifactEntries: Array<{ index: number; entry: AppServerThreadEntry }>;
  reasoningIds: Set<string>;
  duplicateReasoningIds: Set<string>;
  length: number;
};

export type TranscriptProjection = {
  input: Input;
  threadId?: string;
  items: TranscriptRenderItem[];
  appendedItems?: TranscriptRenderItem[];
  turns: TurnIndex;
  tail: Boundary;
  firstGroupRow: number;
  commentaryFallback: boolean;
};

function isInterim(entry: AppServerThreadEntry) {
  return entry.type === "message" && entry.role === "assistant" && (entry.phase === "commentary" || entry.phase === "partial");
}

function indexEntries(index: TurnIndex, entries: readonly AppServerThreadEntry[]) {
  for (const entry of entries) {
    const position = index.length++;
    const turn = entry.turn?.id;
    if (turn && !index.first.has(turn)) index.first.set(turn, position);
    if (isInterim(entry)) index.firstInterim = Math.min(position, index.firstInterim);
    if (turn && (entry.type !== "message" || isInterim(entry))) index.complexTurns.add(turn);
    if (entry.type === "reasoning") {
      if (index.reasoningIds.has(entry.id)) {
        index.duplicateReasoningIds.add(entry.id);
      } else {
        index.reasoningIds.add(entry.id);
      }
    }
    if (artifactRefsFromEntry(entry).length > 0) {
      index.artifactEntries.push({ index: position, entry });
    }
  }
}

function indexGroups(index: TurnIndex, items: readonly TranscriptRenderItem[], start: number) {
  items.forEach((item, i) => {
    if (item.type === "workPhaseGroup") index.firstGroup.set(item.id, Math.min(index.firstGroup.get(item.id) ?? Infinity, start + i));
  });
}

function incrementalProjection(input: Input, prior: TranscriptProjection): TranscriptProjection | undefined {
  const before = prior.input;
  const turns = prior.turns;
  if (before.backend !== input.backend || before.activeTurnId !== input.activeTurnId
    || before.activeMessageId !== input.activeMessageId || before.activeTurnStartedAt !== input.activeTurnStartedAt
    || before.now !== input.now || before.alwaysVisibleEntryIds !== input.alwaysVisibleEntryIds
    || turns.length !== before.entries.length) return;
  // O(1) fast path for in-place streaming updates on a tail reasoning entry
  // that stays filtered out of transcript render items (empty reasoning or
  // live reasoning hosted by the bottom pending bar).
  if (isTranscriptTailRevision(before.entries, input.entries)) {
    const prevTail = before.entries.at(-1);
    const nextTail = input.entries.at(-1);
    const hiddenIdMatches =
      before.hiddenReasoningEntryId === input.hiddenReasoningEntryId
      || (
        prevTail?.type === "reasoning"
        && nextTail?.type === "reasoning"
        && prevTail.id === nextTail.id
        && !turns.duplicateReasoningIds.has(nextTail.id)
        && (
          (before.hiddenReasoningEntryId === undefined && input.hiddenReasoningEntryId === nextTail.id)
          || (before.hiddenReasoningEntryId === prevTail.id && input.hiddenReasoningEntryId === undefined)
        )
      );
    if (
      hiddenIdMatches
      && prevTail?.type === "reasoning"
      && nextTail?.type === "reasoning"
      && prevTail.id === nextTail.id
      && prevTail.turn?.id === nextTail.turn?.id
      && isHiddenReasoningEntry(prevTail, before.hiddenReasoningEntryId, before.alwaysVisibleEntryIds)
      && isHiddenReasoningEntry(nextTail, input.hiddenReasoningEntryId, input.alwaysVisibleEntryIds)
    ) {
      return {
        ...prior,
        input,
        appendedItems: undefined,
      };
    }
  }
  if (
    before.hiddenReasoningEntryId !== input.hiddenReasoningEntryId
    || !isTranscriptAppend(before.entries, input.entries)
  ) return;
  // An implicitly resolved active message can change how *every* turn groups.
  if (input.activeMessageId && !input.activeTurnId) return;
  const added = input.entries.slice(before.entries.length);
  const end = { entry: before.entries.length, row: prior.items.length };
  let boundary = end;
  for (const entry of added) {
    const turn = entry.turn?.id;
    if (!turn || !turns.first.has(turn)) continue;
    // Plain messages in a message-only turn cannot reclassify one another.
    if (entry.type === "message" && !isInterim(entry) && !turns.complexTurns.has(turn)) continue;
    if (turns.first.get(turn)! < prior.tail.entry) return;
    boundary = prior.tail;
  }
  // A cold fallback group can span the input boundary (including across
  // turns). Its first row can then lie before both the new and the old tail.
  if (boundary.entry === 0 || (boundary !== end && prior.commentaryFallback)) return;
  const suffix = boundary === end ? added : input.entries.slice(boundary.entry);
  for (const entry of suffix) {
    // A standalone browser completion can claim a preceding unbound activity.
    if (!entry.turn?.id && entry.type === "message" && parseCodexBrowserCompletionTitle(entry, input.backend)) return;
    const turn = entry.turn?.id;
    if (turn && (turns.first.get(turn) ?? Infinity) < boundary.entry
      && (entry.type !== "message" || turns.complexTurns.has(turn))) return;
  }
  const priorArtifactEntries =
    turns.artifactEntries.length > 0
      ? turns.artifactEntries
          .filter((item) => item.index < boundary.entry)
          .map((item) => item.entry)
      : undefined;
  const prefixHasGroups = prior.firstGroupRow < boundary.row;
  let fallback = false;
  const projected = buildTranscriptRenderItems({ ...input, entries: suffix }, {
    hasTurnGroups: prefixHasGroups && !prior.commentaryFallback,
    onCommentaryFallback: () => { fallback = true; },
    ...(priorArtifactEntries?.length ? { priorArtifactEntries } : {}),
  });
  const firstGroup = projected.findIndex(item => item.type === "workPhaseGroup");
  // Removing the only turn groups can reactivate fallback commentary in the prefix.
  if ((firstGroup < 0 || fallback) && boundary !== end && !prefixHasGroups && prior.firstGroupRow !== Infinity
    && turns.firstInterim < boundary.entry) return;
  if (firstGroup >= 0) {
    // A new completed group removes earlier fallback commentary. Two fallback
    // runs can also join across the boundary, even across different turns.
    if (prefixHasGroups && prior.commentaryFallback) {
      // A user message or an answer ends the commentary run. The next
      // fallback group can append independently across that boundary.
      const last = before.entries.at(-1);
      const first = suffix[0];
      if (!fallback || ![last, first].some(entry => entry?.type === "message" && !isInterim(entry))) return;
    }
    if (new Set(suffix.map(entry => entry.id)).size !== suffix.length
      || projected.some(item => item.type === "workPhaseGroup" && (turns.firstGroup.get(item.id) ?? Infinity) < boundary.row)) return;
  }
  // Indexes are append-only accelerators. If React branches from an older
  // snapshot, its length check above takes the cold path. Obsolete suffix
  // group IDs only make a future collision take that same conservative path.
  indexEntries(turns, added);
  indexGroups(turns, projected, boundary.row);
  const items = boundary === end
    ? appendTranscriptSnapshot(prior.items, projected)
    : prior.items.slice(0, boundary.row).concat(projected);
  const firstTurn = added[0]?.turn?.id;
  const tail = boundary === end && firstTurn && turns.first.get(firstTurn) === end.entry
    ? end : prior.tail;
  return {
    input, items, turns, tail, threadId: prior.threadId, appendedItems: boundary === end ? projected : undefined,
    firstGroupRow: prefixHasGroups ? prior.firstGroupRow : firstGroup < 0 ? Infinity : boundary.row + firstGroup,
    commentaryFallback: prefixHasGroups ? prior.commentaryFallback : fallback,
  };
}

export function projectTranscriptAppend(input: Input, prior?: TranscriptProjection, threadId?: string): TranscriptProjection {
  if (prior && prior.threadId === threadId) {
    const next = incrementalProjection(input, prior);
    if (next) return next;
  }
  let commentaryFallback = false;
  const items = buildTranscriptRenderItems(input, {
    hasTurnGroups: false,
    onCommentaryFallback: () => { commentaryFallback = true; },
  });
  const turns: TurnIndex = {
    first: new Map(),
    complexTurns: new Set(),
    firstGroup: new Map(),
    firstInterim: Infinity,
    artifactEntries: [],
    reasoningIds: new Set(),
    duplicateReasoningIds: new Set(),
    length: 0,
  };
  indexEntries(turns, input.entries);
  indexGroups(turns, items, 0);
  let tail: Boundary = { entry: 0, row: 0 };
  const turn = input.entries.at(-1)?.turn?.id;
  if (turn) {
    const start = turns.first.get(turn)!;
    // Only a contiguous final turn can be rebuilt in isolation. The cold
    // output may contain fewer rows than inputs after work/browser folding.
    if (start > 0 && input.entries.slice(start).every(entry => entry.turn?.id === turn)) {
      let row = items.length;
      while (row > 0) {
        const item = items[row - 1]!;
        const itemTurnId =
          item.type === "entry"
            ? item.entry.turn?.id
            : item.type === "workPhaseGroup"
              ? item.entries[0]?.turn?.id
              : item.turnId;
        if (itemTurnId !== turn) break;
        row--;
      }
      tail = { entry: start, row };
    }
  }
  const firstGroup = items.findIndex(item => item.type === "workPhaseGroup");
  return { input, items, turns, tail, threadId, firstGroupRow: firstGroup < 0 ? Infinity : firstGroup, commentaryFallback };
}
