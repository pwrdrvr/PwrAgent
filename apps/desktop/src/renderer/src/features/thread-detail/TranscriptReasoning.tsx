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

function summarizeReasoningPreview(entry: AppServerThreadReasoningEntry): string | undefined {
  const firstSummary = entry.summary.find((part) => part.trim().length > 0)?.trim();
  const source = firstSummary ?? entry.content.find((part) => part.trim().length > 0)?.trim();
  if (!source) {
    return undefined;
  }
  const singleLine = source.replace(/\s+/g, " ").replace(/^\*\*(.+?)\*\*/, "$1").trim();
  if (!singleLine) {
    return undefined;
  }
  return singleLine.length > 96 ? `${singleLine.slice(0, 95).trimEnd()}…` : singleLine;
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
  const summaryParts = entry.summary.filter((part) => part.trim().length > 0);
  const contentParts = entry.content.filter((part) => part.trim().length > 0);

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
