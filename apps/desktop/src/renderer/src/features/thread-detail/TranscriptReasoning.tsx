import { useTranscriptDisclosure } from "./transcript-disclosure-state";
import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps } from "react";
import {
  hasReasoningEntryText,
  summarizeReasoningPreview,
} from "@pwragent/shared/codex-protocol-items";
import type { AppServerThreadReasoningEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";
import { formatElapsedMs } from "../../lib/format-duration";
import { useTranscriptIntent } from "../../lib/transcript-prefetch";
import { useTranscriptReasoningBody } from "../../lib/useTranscriptReasoningBody";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { ThinkingScanner } from "./ThinkingScanner";
import {
  REASONING_LIVE_TAIL_MAX_CHARS,
  createReasoningFenceScan,
  joinReasoningParts,
  selectReasoningLiveTail,
} from "./reasoning-text";

export { summarizeReasoningPreview };

type ThreadMarkdownProps = ComponentProps<typeof ThreadMarkdown>;

export type TranscriptReasoningPendingBar = {
  statusText: string;
  usageText?: string;
  remoteWork?: boolean;
};

type TranscriptReasoningProps = {
  applications?: ThreadMarkdownProps["applications"];
  desktopApi?: Pick<DesktopApi, "readThread"> & ThreadMarkdownProps["desktopApi"];
  directoryPaths?: ThreadMarkdownProps["directoryPaths"];
  entry: AppServerThreadReasoningEntry;
  /** Controlled expansion, keyed by entry id so it survives remounts. */
  expanded?: boolean;
  fileViewerContext?: ThreadMarkdownProps["fileViewerContext"];
  instanceId?: string;
  onExpandedChange?: (entryId: string, expanded: boolean) => void;
  /** When set, unifies the live thought header with the transcript's pending status bar. */
  pendingBar?: TranscriptReasoningPendingBar;
  skills?: ThreadMarkdownProps["skills"];
  threadLinkSource?: ThreadMarkdownProps["threadLinkSource"];
};

type ReasoningMarkdownContext = Omit<ThreadMarkdownProps, "text" | "className">;

/** Within this many pixels of the bottom counts as following the live edge. */
const LIVE_EDGE_PX = 8;

function formatReasoningHeading(entry: AppServerThreadReasoningEntry): string {
  if (entry.status === "in_progress") {
    return "Thinking…";
  }
  if (typeof entry.durationMs === "number" && entry.durationMs >= 500) {
    return `Thought for ${formatElapsedMs(entry.durationMs)}`;
  }
  return "Thought";
}

/**
 * Keeps a scroll box pinned to its bottom while `following`, until the
 * reader scrolls up; scrolling back to the bottom resumes following.
 * `scrolledUp` re-renders only when the reader leaves or regains the bottom.
 */
function useFollowLiveEdge<T extends HTMLElement>(following: boolean) {
  const ref = useRef<T>(null);
  const atLiveEdgeRef = useRef(true);
  const followedElementRef = useRef<T | null>(null);
  // The box the reader scrolled up in; a box mounted in its place is not.
  const [scrolledUpIn, setScrolledUpIn] = useState<T | null>(null);
  const onScroll = useCallback(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    atLiveEdgeRef.current =
      element.scrollHeight - element.scrollTop - element.clientHeight <= LIVE_EDGE_PX;
    setScrolledUpIn(atLiveEdgeRef.current ? null : element);
  }, []);
  // No dependency list: every streamed delta re-renders this component, and
  // each render must land on the new bottom before paint.
  useLayoutEffect(() => {
    const element = ref.current;
    // A box mounted again (collapse after expand) opens at its top; a
    // scroll-up in the box it replaced must not keep it from following.
    if (element !== followedElementRef.current) {
      followedElementRef.current = element;
      atLiveEdgeRef.current = true;
    }
    if (following && element && atLiveEdgeRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  });
  return { ref, onScroll, scrolledUp: scrolledUpIn !== null && scrolledUpIn === ref.current };
}

export const TranscriptReasoning = memo(function TranscriptReasoning({
  applications,
  desktopApi,
  directoryPaths,
  entry: rawEntry,
  expanded: controlledExpanded,
  fileViewerContext,
  instanceId,
  onExpandedChange,
  pendingBar,
  skills,
  threadLinkSource,
}: TranscriptReasoningProps) {
  const bodyId = useId();
  const [uncontrolledExpanded, setUncontrolledExpanded] = useTranscriptDisclosure(`reasoning:${rawEntry.id}`);
  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const reasoningBody = useTranscriptReasoningBody({
    entry: rawEntry,
    expanded,
    desktopApi,
    instanceId,
  });
  const reads = useMemo(() => reasoningBody.prefetch ? [reasoningBody.prefetch] : [], [reasoningBody.prefetch]);
  const intent = useTranscriptIntent(reads);
  const entry = reasoningBody.entry;
  const hasText = hasReasoningEntryText(entry);
  const isInProgress = entry.status === "in_progress";
  const [fenceScan] = useState(createReasoningFenceScan);
  const latestTail = isInProgress && !expanded && hasText
    ? selectReasoningLiveTail(entry, REASONING_LIVE_TAIL_MAX_CHARS, fenceScan)
    : "";
  const live = useFollowLiveEdge<HTMLDivElement>(latestTail.length > 0);
  const body = useFollowLiveEdge<HTMLDivElement>(isInProgress && expanded);
  // Each delta re-cuts the tail and drops text from its top. While the
  // reader is scrolled up in the live box, keep the text they are reading;
  // back at the bottom, the box shows the latest tail again.
  const shownTailRef = useRef("");
  const liveTail = live.scrolledUp && latestTail && shownTailRef.current
    ? shownTailRef.current
    : latestTail;
  useLayoutEffect(() => {
    shownTailRef.current = liveTail;
  });

  if (!hasText) {
    return null;
  }

  const toggle = () => {
    if (controlledExpanded !== undefined && onExpandedChange) {
      onExpandedChange(rawEntry.id, !expanded);
      return;
    }
    setUncontrolledExpanded(!expanded);
  };
  const markdownContext: ReasoningMarkdownContext = {
    applications,
    desktopApi,
    directoryPaths,
    fileViewerContext,
    skills,
    threadLinkSource,
  };
  const heading = formatReasoningHeading(entry);
  // A live tail replaces the one-line preview; a deferred in-progress body
  // with no streamed text still falls back to the preview.
  const preview = !expanded && !liveTail ? summarizeReasoningPreview(entry) : undefined;
  const summaryMarkdown = expanded && hasText ? joinReasoningParts(entry.summary) : "";
  const contentMarkdown = expanded && hasText ? joinReasoningParts(entry.content) : "";

  return (
    <aside
      className={`transcript-reasoning${pendingBar ? " transcript-reasoning--pending" : ""}`}
      data-expanded={expanded && hasText ? "true" : undefined}
      data-status={entry.status ?? "completed"}
    >
      {pendingBar ? (
        <div
          className={`transcript-list__pending${
            pendingBar.remoteWork ? " transcript-list__pending--remote" : ""
          }`}
          role="status"
        >
          <ThinkingScanner />
          <button
            type="button"
            className="transcript-reasoning__toggle transcript-reasoning__toggle--pending"
            aria-controls={bodyId}
            {...intent}
            aria-expanded={expanded}
            onClick={toggle}
          >
            <span className="transcript-activity__chevron" aria-hidden="true" />
            <span className="transcript-reasoning__label">{pendingBar.statusText}</span>
          </button>
          {pendingBar.usageText ? (
            <span className="transcript-list__pending-usage">
              {pendingBar.usageText}
            </span>
          ) : null}
        </div>
      ) : (
        <header className="transcript-reasoning__header">
          <button
            type="button"
            className="transcript-reasoning__toggle"
            aria-controls={bodyId}
            {...intent}
            aria-expanded={expanded}
            onClick={toggle}
          >
            <span className="transcript-activity__chevron" aria-hidden="true" />
            <span className="transcript-reasoning__label">{heading}</span>
            {preview ? (
              <span className="transcript-reasoning__preview">{preview}</span>
            ) : null}
          </button>
        </header>
      )}

      {liveTail ? (
        <div
          ref={live.ref}
          aria-label="Latest thinking"
          className="transcript-reasoning__live"
          role="region"
          tabIndex={0}
          onScroll={live.onScroll}
        >
          <ThreadMarkdown {...markdownContext} text={liveTail} />
        </div>
      ) : null}

      {expanded && hasText ? (
        <div
          ref={body.ref}
          id={bodyId}
          className="transcript-reasoning__body"
          onScroll={body.onScroll}
        >
          {reasoningBody.error ? (
            <div className="transcript-reasoning__status" role="alert">
              <span>{reasoningBody.error}</span>
              <button
                type="button"
                className="transcript-reasoning__retry"
                onClick={() => {
                  void reasoningBody.load().catch(() => undefined);
                }}
              >
                Retry
              </button>
            </div>
          ) : reasoningBody.loading || Boolean(entry.bodyDeferred && entry.bodyRef) ? (
            <p className="transcript-reasoning__status" data-transcript-search-pending role="status">
              Loading thought…
            </p>
          ) : entry.bodyDeferred ? (
            <p className="transcript-reasoning__status" role="status">
              Reasoning details are unavailable.
            </p>
          ) : (
            <>
              {summaryMarkdown ? (
                <ThreadMarkdown
                  {...markdownContext}
                  className="transcript-reasoning__section"
                  text={summaryMarkdown}
                />
              ) : null}
              {contentMarkdown ? (
                <ThreadMarkdown
                  {...markdownContext}
                  className="transcript-reasoning__section transcript-reasoning__section--raw"
                  text={contentMarkdown}
                />
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </aside>
  );
});
