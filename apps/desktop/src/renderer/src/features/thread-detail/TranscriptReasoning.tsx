import { memo, useId, useState } from "react";
import {
  hasReasoningEntryText,
  summarizeReasoningPreview,
} from "@pwragent/shared/codex-protocol-items";
import type { AppServerThreadReasoningEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";
import { formatElapsedMs } from "../../lib/format-duration";
import { useTranscriptReasoningBody } from "../../lib/useTranscriptReasoningBody";

export { summarizeReasoningPreview };

type TranscriptReasoningProps = {
  entry: AppServerThreadReasoningEntry;
  defaultExpanded?: boolean;
  desktopApi?: Pick<DesktopApi, "readThread">;
  instanceId?: string;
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

export const TranscriptReasoning = memo(function TranscriptReasoning({
  entry: rawEntry,
  defaultExpanded = false,
  desktopApi,
  instanceId,
}: TranscriptReasoningProps) {
  const bodyId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const reasoningBody = useTranscriptReasoningBody({
    entry: rawEntry,
    expanded,
    desktopApi,
    instanceId,
  });
  const entry = reasoningBody.entry;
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
            <p className="transcript-reasoning__status" role="status">
              Loading thought…
            </p>
          ) : entry.bodyDeferred ? (
            <p className="transcript-reasoning__status" role="status">
              Reasoning details are unavailable.
            </p>
          ) : (
            <>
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
            </>
          )}
        </div>
      ) : null}
    </aside>
  );
});
