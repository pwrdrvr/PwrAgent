import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AppServerThreadReplayPagination } from "@pwragent/shared/contracts/normalized-app-server";
import { appendTranscriptSnapshot, replaceTranscriptTail } from "../../lib/transcript-append";
import {
  isTranscriptAppend,
  isTranscriptTailRevision,
  segmentedTranscriptDisplay,
} from "../../lib/segmented-transcript";
import {
  DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
  threadHistoryPageLimit,
} from "../../lib/thread-history-limits";

/** The server cursor stays unchanged while this renderer reveals older entries. */
export type VisibleTranscriptPagination = AppServerThreadReplayPagination & { localHiddenCount?: number };

/**
 * How much of a transcript is actually mounted.
 *
 * A thread's entry list can run to tens of thousands of items, and mounting
 * all of them is what turns a large thread into an unresponsive surface. Only
 * the newest `limit` entries render; scrolling up grows the window, and only
 * once the window has caught up with everything already fetched does an
 * upward scroll go back to the server for another page.
 *
 * This lived inside ThreadView, which is why the Star Map's chat cards — the
 * one other surface that mounts a transcript — rendered every entry they were
 * handed. It is a hook rather than a prop bag so both callers get the same
 * behaviour instead of a second implementation drifting away from this one.
 */
export type TranscriptWindow<Entry> = {
  /** First entry in the contiguous tail, excluding any pinned prompt. */
  contiguousStartEntry?: Entry;
  /** The newest `limit` entries plus at most one pinned user prompt. */
  visibleEntries: Entry[];
  /**
   * Pagination as the transcript should see it. When entries are being held
   * back locally there IS a previous page to reach, even on a thread whose
   * server-side history is already fully fetched — otherwise the transcript
   * hides its load-older affordance over entries it already has.
   */
  visiblePagination?: VisibleTranscriptPagination;
  /** The server still holds a page we have not fetched. */
  canLoadFromServer: boolean;
  hasMoreHistory: boolean;
  hiddenCount: number;
  limit: number;
  /** Grow the window to at least `minimumLimit` entries. */
  expandLimit: (minimumLimit: number) => void;
  /** Widen the window first; go back to the server only when it is caught up. */
  loadOlder: () => Promise<void>;
};

function isUserMessageEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }

  const record = entry as { role?: unknown; type?: unknown };
  return record.type === "message" && record.role === "user";
}

function sameEntryIdentity(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  const leftId = (left as { id?: unknown }).id;
  const rightId = (right as { id?: unknown }).id;
  return typeof leftId === "string" && leftId === rightId;
}

function newestUserMessageBeforeWindow<Entry>(
  entries: readonly Entry[],
  windowStart: number,
): { entry: Entry; index: number } | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isUserMessageEntry(entry)) {
      continue;
    }

    return index < windowStart ? { entry, index } : undefined;
  }

  return undefined;
}

export function useTranscriptWindow<Entry>(params: {
  entries: readonly Entry[];
  /**
   * Owner-controlled limit. Omit — along with `onLimitChange` — to let this
   * hook own it, which is what isolated renderers and tests do.
   */
  limit?: number;
  onLimitChange?: (limit: number) => void;
  onLoadOlder: () => Promise<void> | void;
  pagination?: AppServerThreadReplayPagination;
  /** Limits are per thread, so switching threads starts from the default. */
  threadKey?: string;
}): TranscriptWindow<Entry> {
  const { entries, onLimitChange, onLoadOlder, pagination, threadKey } = params;
  const [uncontrolledLimits, setUncontrolledLimits] = useState(
    () => new Map<string, number>(),
  );

  const limit = threadKey
    ? params.limit
      ?? uncontrolledLimits.get(threadKey)
      ?? DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT
    : DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT;

  const previous = useRef<{
    threadKey?: string;
    source: readonly Entry[];
    visible: Entry[];
    windowStart: number;
    pinnedEntryCount: number;
    pinnedEntryIndex?: number;
    contiguousStartEntry?: Entry;
    limit: number;
  }>(undefined);
  const entryWindow = useMemo(() => {
    const prior = previous.current;
    const sameThread =
      prior !== undefined
      && prior.threadKey === threadKey
      && prior.source.length > 0;
    // Live appends on the same thread keep the current top boundary anchored so
    // appending at the bottom never evicts visible or scrolled-past rows from
    // the top and keeps downstream projection and virtualization O(1).
    if (sameThread && prior.limit === limit && isTranscriptAppend(prior.source, entries)) {
      const added = entries.slice(prior.source.length);
      return {
        contiguousStartEntry: prior.contiguousStartEntry ?? added[0],
        pinnedEntryCount: prior.pinnedEntryCount,
        pinnedEntryIndex: prior.pinnedEntryIndex,
        visibleEntries: appendTranscriptSnapshot(prior.visible, added),
        windowStart: prior.windowStart,
      };
    }
    if (
      sameThread
      && prior.limit === limit
      && prior.visible.length > 0
      && isTranscriptTailRevision(prior.source, entries)
    ) {
      if (prior.source === entries) {
        return {
          contiguousStartEntry: prior.contiguousStartEntry,
          pinnedEntryCount: prior.pinnedEntryCount,
          pinnedEntryIndex: prior.pinnedEntryIndex,
          visibleEntries: prior.visible,
          windowStart: prior.windowStart,
        };
      }
      const nextTail = entries.at(-1)!;
      const tailIsSoleContiguous = prior.windowStart === entries.length - 1;
      const canReusePinned =
        prior.pinnedEntryCount === 0
        || !tailIsSoleContiguous
        || sameEntryIdentity(nextTail, prior.contiguousStartEntry);
      if (canReusePinned) {
        return {
          contiguousStartEntry: tailIsSoleContiguous ? nextTail : prior.contiguousStartEntry,
          pinnedEntryCount: prior.pinnedEntryCount,
          pinnedEntryIndex: prior.pinnedEntryIndex,
          visibleEntries: replaceTranscriptTail(prior.visible, nextTail),
          windowStart: prior.windowStart,
        };
      }
    }

    const tailWindowStart = Math.max(0, entries.length - limit);
    // Use `.at()` rather than bracket indexing so segmented transcripts stay
    // lazy instead of materializing their entire page chain.
    const keepAnchor =
      sameThread
      && prior.windowStart < entries.length
      && sameEntryIdentity(entries.at(prior.windowStart), prior.contiguousStartEntry);
    const windowStart = keepAnchor
      ? Math.min(prior.windowStart, tailWindowStart)
      : tailWindowStart;
    if (windowStart === 0) {
      const visibleEntries = entries.slice();
      return {
        visibleEntries,
        contiguousStartEntry: visibleEntries[0],
        pinnedEntryCount: 0,
        pinnedEntryIndex: undefined,
        windowStart: 0,
      };
    }
    const newestEntries = entries.slice(windowStart);
    const segments = segmentedTranscriptDisplay(entries);
    let userMessage: Entry | undefined;
    let pinnedEntryIndex: number | undefined;
    const preservePinned =
      keepAnchor
      && windowStart === prior.windowStart
      && prior.pinnedEntryCount === 1;
    if (
      preservePinned
      && prior.pinnedEntryIndex !== undefined
      && prior.pinnedEntryIndex < windowStart
      && sameEntryIdentity(entries.at(prior.pinnedEntryIndex), prior.visible[0])
    ) {
      userMessage = entries.at(prior.pinnedEntryIndex);
      pinnedEntryIndex = prior.pinnedEntryIndex;
    } else if (preservePinned && segments) {
      const priorPinned = prior.visible[0];
      const resolved = segments.latestPrompt((entry) =>
        sameEntryIdentity(entry, priorPinned),
      ) as Entry | undefined;
      if (resolved && !newestEntries.some((entry) => sameEntryIdentity(entry, resolved))) {
        userMessage = resolved;
      }
    } else {
      const latestPrompt = segments?.latestPrompt() as Entry | undefined;
      if (segments) {
        if (latestPrompt && !newestEntries.includes(latestPrompt)) {
          userMessage = latestPrompt;
        }
      } else {
        const pinned = newestUserMessageBeforeWindow(entries, windowStart);
        userMessage = pinned?.entry;
        pinnedEntryIndex = pinned?.index;
      }
    }

    // A busy first turn can cross the render cap before its first response
    // finishes. Keep one context row outside the cap so the response never
    // appears without the prompt that caused it. Choosing the newest hidden
    // user row also avoids pinning both an optimistic launchpad placeholder
    // and the authoritative item that replaced it.
    return {
      contiguousStartEntry: newestEntries[0],
      pinnedEntryCount: userMessage ? 1 : 0,
      pinnedEntryIndex,
      visibleEntries: userMessage
        ? [userMessage, ...newestEntries]
        : newestEntries,
      windowStart,
    };
  }, [entries, limit, threadKey]);
  const {
    contiguousStartEntry,
    pinnedEntryCount,
    pinnedEntryIndex,
    visibleEntries,
    windowStart,
  } = entryWindow;
  useLayoutEffect(() => {
    previous.current = {
      threadKey,
      source: entries,
      visible: visibleEntries,
      windowStart,
      pinnedEntryCount,
      pinnedEntryIndex,
      contiguousStartEntry,
      limit,
    };
  }, [
    contiguousStartEntry,
    entries,
    limit,
    pinnedEntryCount,
    pinnedEntryIndex,
    threadKey,
    visibleEntries,
    windowStart,
  ]);
  const entryCount = entries.length;
  const hiddenCount = entryCount - visibleEntries.length;
  const canLoadFromServer = Boolean(
    pagination?.supportsPagination && pagination.hasPreviousPage,
  );
  const hasMoreHistory = hiddenCount > 0 || canLoadFromServer;

  const visiblePagination = useMemo<
    VisibleTranscriptPagination | undefined
  >(
    () =>
      hiddenCount > 0
        ? {
            ...(pagination ?? {}),
            hasPreviousPage: true,
            supportsPagination: true,
            localHiddenCount: hiddenCount,
          }
        : pagination,
    [hiddenCount, pagination],
  );

  const expandLimit = useCallback(
    (minimumLimit: number) => {
      if (!threadKey) return;
      const nextLimit = Math.max(limit, minimumLimit);
      if (nextLimit === limit) return;
      if (onLimitChange) {
        onLimitChange(nextLimit);
        return;
      }
      setUncontrolledLimits((current) => {
        const currentLimit =
          current.get(threadKey) ?? DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT;
        if (currentLimit >= minimumLimit) return current;
        const next = new Map(current);
        next.set(threadKey, minimumLimit);
        return next;
      });
    },
    [limit, onLimitChange, threadKey],
  );

  const pageLimit = threadHistoryPageLimit(pagination);
  const loadOlder = useCallback(async () => {
    const visibleContiguousCount = Math.max(limit, entryCount - windowStart);
    if (hiddenCount > 0) {
      expandLimit(Math.min(entryCount, visibleContiguousCount + pageLimit));
      return;
    }
    if (canLoadFromServer) {
      // Reserve renderer capacity before the response prepends its page.
      // Otherwise the newly loaded entries would remain hidden behind the
      // existing tail window until a second upward scroll.
      expandLimit(
        visibleContiguousCount + pageLimit + pinnedEntryCount,
      );
    }
    await onLoadOlder();
  }, [
    canLoadFromServer,
    entryCount,
    expandLimit,
    hiddenCount,
    limit,
    onLoadOlder,
    pageLimit,
    pinnedEntryCount,
    windowStart,
  ]);

  return {
    canLoadFromServer,
    contiguousStartEntry,
    expandLimit,
    hasMoreHistory,
    hiddenCount,
    limit,
    loadOlder,
    visibleEntries,
    visiblePagination,
  };
}
