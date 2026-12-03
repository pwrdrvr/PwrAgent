import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AppServerThreadReplayPagination } from "@pwragent/shared/contracts/normalized-app-server";
import { appendTranscriptSnapshot } from "../../lib/transcript-append";
import { isTranscriptAppend, segmentedTranscriptDisplay } from "../../lib/segmented-transcript";
import {
  DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
  THREAD_HISTORY_PAGE_LIMIT,
} from "../../lib/thread-history-limits";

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
  visiblePagination?: AppServerThreadReplayPagination;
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

function newestUserMessageBeforeWindow<Entry>(
  entries: readonly Entry[],
  windowStart: number,
): Entry | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isUserMessageEntry(entry)) {
      continue;
    }

    return index < windowStart ? entry : undefined;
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

  const previous = useRef<{ source: readonly Entry[]; visible: Entry[] }>(undefined);
  const entryWindow = useMemo(() => {
    const windowStart = Math.max(0, entries.length - limit);
    if (windowStart === 0) {
      const prior = previous.current;
      const visibleEntries = prior && prior.source.length === prior.visible.length
        && isTranscriptAppend(prior.source, entries)
        ? appendTranscriptSnapshot(prior.visible, entries.slice(prior.source.length))
        : entries.slice();
      return { visibleEntries, contiguousStartEntry: visibleEntries[0], pinnedEntryCount: 0 };
    }
    const newestEntries = entries.slice(windowStart);
    const segments = segmentedTranscriptDisplay(entries);
    const latestPrompt = segments?.latestPrompt() as Entry | undefined;
    const userMessage = segments
      ? latestPrompt && !newestEntries.includes(latestPrompt) ? latestPrompt : undefined
      : newestUserMessageBeforeWindow(entries, windowStart);

    // A busy first turn can cross the render cap before its first response
    // finishes. Keep one context row outside the cap so the response never
    // appears without the prompt that caused it. Choosing the newest hidden
    // user row also avoids pinning both an optimistic launchpad placeholder
    // and the authoritative item that replaced it.
    return {
      contiguousStartEntry: newestEntries[0],
      pinnedEntryCount: userMessage ? 1 : 0,
      visibleEntries: userMessage
        ? [userMessage, ...newestEntries]
        : newestEntries,
    };
  }, [entries, limit]);
  const {
    contiguousStartEntry,
    pinnedEntryCount,
    visibleEntries,
  } = entryWindow;
  useLayoutEffect(() => {
    previous.current = { source: entries, visible: visibleEntries };
  }, [entries, visibleEntries]);
  const entryCount = entries.length;
  const hiddenCount = entryCount - visibleEntries.length;
  const canLoadFromServer = Boolean(
    pagination?.supportsPagination && pagination.hasPreviousPage,
  );
  const hasMoreHistory = hiddenCount > 0 || canLoadFromServer;

  const visiblePagination = useMemo<
    AppServerThreadReplayPagination | undefined
  >(
    () =>
      hiddenCount > 0
        ? {
            ...(pagination ?? {}),
            hasPreviousPage: true,
            supportsPagination: true,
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

  const loadOlder = useCallback(async () => {
    if (hiddenCount > 0) {
      expandLimit(Math.min(entryCount, limit + THREAD_HISTORY_PAGE_LIMIT));
      return;
    }
    if (canLoadFromServer) {
      // Reserve renderer capacity before the response prepends its page.
      // Otherwise the newly loaded entries would remain hidden behind the
      // existing tail window until a second upward scroll.
      expandLimit(
        limit + THREAD_HISTORY_PAGE_LIMIT + pinnedEntryCount,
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
    pinnedEntryCount,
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
