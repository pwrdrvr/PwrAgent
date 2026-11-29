import { memo, useId, useState } from "react";
import { hasReasoningEntryText } from "@pwragent/shared/codex-protocol-items";
import type { AppServerThreadReasoningEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { formatElapsedMs } from "../../lib/format-duration";

type TranscriptReasoningProps = {
  entry: AppServerThreadReasoningEntry;
  defaultExpanded?: boolean;
};

function formatReasoningHeading(entry: AppServerThreadReasoningEntry): string {
  if (entry.status === "in_progress") {
    return "Thinking…";
  }
  if (typeof entry.durationMs === "number" && entry.durationMs >= 500) {
    return `Thought for ${formatElapsedMs(entry.durationMs)}`;
  }
  return "Thought";
}

const PREVIEW_MAX_LENGTH = 96;
const PREVIEW_SCAN_LIMIT = 256;
const MAX_TRAILING_LINE_SCAN = 1024;

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32
    || code === 9
    || code === 10
    || code === 13
    || code === 11
    || code === 12
    || code === 160
  );
}

function extractLeadingPreviewSlice(part: string): string | undefined {
  let start = 0;
  while (start < part.length && isWhitespaceCode(part.charCodeAt(start))) {
    start += 1;
  }
  if (start >= part.length) {
    return undefined;
  }
  return part.slice(start, start + PREVIEW_SCAN_LIMIT);
}

function extractTrailingLinePreviewSlice(part: string): string | undefined {
  // Scan backward from the end with a strict character bound so streaming
  // preview extraction stays O(1) per chunk even on huge newline-free blocks.
  let end = part.length;
  while (end > 0 && isWhitespaceCode(part.charCodeAt(end - 1))) {
    end -= 1;
  }
  if (end === 0) {
    return undefined;
  }
  const scanFloor = Math.max(0, end - MAX_TRAILING_LINE_SCAN);
  let lineStart = end;
  let hitLineBreak = false;
  while (lineStart > scanFloor) {
    const code = part.charCodeAt(lineStart - 1);
    if (code === 10 || code === 13) {
      hitLineBreak = true;
      break;
    }
    lineStart -= 1;
  }
  if (!hitLineBreak && scanFloor > 0) {
    // Line exceeded MAX_TRAILING_LINE_SCAN without a newline: show its tail.
    const tailFloor = Math.max(scanFloor, end - PREVIEW_SCAN_LIMIT);
    let tailStart = tailFloor;
    while (tailStart < end && !isWhitespaceCode(part.charCodeAt(tailStart))) {
      tailStart += 1;
    }
    while (tailStart < end && isWhitespaceCode(part.charCodeAt(tailStart))) {
      tailStart += 1;
    }
    return part.slice(tailStart < end ? tailStart : tailFloor, end);
  }
  while (lineStart < end && isWhitespaceCode(part.charCodeAt(lineStart))) {
    lineStart += 1;
  }
  if (lineStart >= end) {
    return undefined;
  }
  const boundedEnd = Math.min(end, lineStart + PREVIEW_SCAN_LIMIT);
  return part.slice(lineStart, boundedEnd);
}

function extractPreviewSource(
  parts: readonly string[],
  preferLatest: boolean,
): string | undefined {
  if (!preferLatest) {
    for (let index = 0; index < parts.length; index += 1) {
      const slice = extractLeadingPreviewSlice(parts[index]!);
      if (slice !== undefined) {
        return slice;
      }
    }
    return undefined;
  }
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const slice = extractTrailingLinePreviewSlice(parts[index]!);
    if (slice !== undefined) {
      return slice;
    }
  }
  return undefined;
}

export function summarizeReasoningPreview(
  entry: Pick<AppServerThreadReasoningEntry, "status" | "summary" | "content">,
): string | undefined {
  const preferLatest = entry.status === "in_progress";
  const summarySource = extractPreviewSource(entry.summary, preferLatest);
  const source = summarySource ?? extractPreviewSource(entry.content, preferLatest);
  if (!source) {
    return undefined;
  }
  const singleLine = source.replace(/\s+/g, " ").replace(/^\*\*(.+?)\*\*/, "$1").trim();
  if (!singleLine) {
    return undefined;
  }
  return singleLine.length > PREVIEW_MAX_LENGTH
    ? `${singleLine.slice(0, PREVIEW_MAX_LENGTH - 1).trimEnd()}…`
    : singleLine;
}

export const TranscriptReasoning = memo(function TranscriptReasoning({
  entry,
  defaultExpanded = false,
}: TranscriptReasoningProps) {
  const bodyId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const hasText = hasReasoningEntryText(entry);
  const isInProgress = entry.status === "in_progress";

  if (!hasText && !isInProgress) {
    return null;
  }

  const heading = formatReasoningHeading(entry);
  const preview = !expanded ? summarizeReasoningPreview(entry) : undefined;
  const summaryParts =
    expanded && hasText ? entry.summary.filter((part) => /\S/.test(part)) : [];
  const contentParts =
    expanded && hasText ? entry.content.filter((part) => /\S/.test(part)) : [];

  return (
    <aside
      className="transcript-reasoning"
      data-expanded={expanded && hasText ? "true" : undefined}
      data-status={entry.status ?? "completed"}
    >
      <header className="transcript-reasoning__header">
        {hasText ? (
          <button
            type="button"
            className="transcript-reasoning__toggle"
            aria-controls={bodyId}
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            <span className="transcript-activity__chevron" aria-hidden="true" />
            <span className="transcript-reasoning__label">{heading}</span>
            {preview ? (
              <span className="transcript-reasoning__preview">{preview}</span>
            ) : null}
          </button>
        ) : (
          <span className="transcript-reasoning__static">
            <span className="transcript-reasoning__label">{heading}</span>
          </span>
        )}
      </header>

      {expanded && hasText ? (
        <div id={bodyId} className="transcript-reasoning__body">
          {summaryParts.length > 0 ? (
            <div className="transcript-reasoning__section">
              {summaryParts.map((part, index) => (
                <p key={`summary-${index}`} className="transcript-reasoning__paragraph">
                  {part}
                </p>
              ))}
            </div>
          ) : null}
          {contentParts.length > 0 ? (
            <div className="transcript-reasoning__section transcript-reasoning__section--raw">
              {contentParts.map((part, index) => (
                <p key={`content-${index}`} className="transcript-reasoning__paragraph">
                  {part}
                </p>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
});
