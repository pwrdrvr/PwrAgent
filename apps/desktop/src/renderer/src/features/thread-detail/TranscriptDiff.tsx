import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import type { AppServerThreadActivityDetail } from "@pwragent/shared/contracts/normalized-app-server";
import { formatPathRelativeToDirectories } from "@pwragent/shared/path-display";
import { parseUnifiedDiff, type DiffRow } from "../../../../shared/unified-diff";
import { useDesktopApi } from "../../lib/desktop-api";
import {
  buildSplitDiffRows,
  computeDiffIntralineMap,
  mergeSyntaxAndIntraline,
  type IntralineSpan,
  type SplitDiffCell,
} from "./intraline-diff";
import { syntaxTokenStyle } from "./TranscriptCodeBlock";
import {
  inferSyntaxLanguageFromPath,
  useSyntaxHighlight,
  type SyntaxLine,
} from "./syntax-highlight";
import { useTranscriptScrollportHeight } from "./transcript-scroll-fit";

import { useTranscriptDisclosure } from "./transcript-disclosure-state";
import { mergeDiffResponses, peekTranscriptDiff, readTranscriptDiff } from "./transcript-diff-reads";

type DiffViewMode = "unified" | "split";

type TranscriptDiffProps = {
  detail: AppServerThreadActivityDetail;
  directoryPaths?: string[];
  /**
   * When the parent already shows the file path and additions/removals stats,
   * hide the redundant `transcript-diff__path` + stats header while keeping the
   * main-transcript diff's fixed line-number columns aligned.
   */
  hideHeader?: boolean;
  /**
   * Narrow-rail mode (LiveWorkRail / EditsPanel): hides the redundant header
   * and shrinks line-number gutters to `max-content` for narrow panes.
   */
  compact?: boolean;
};

export const TranscriptDiff = memo(function TranscriptDiff(props: TranscriptDiffProps) {
  const [split, setSplit] = useTranscriptDisclosure(`split-diff:${props.detail.id}`);
  const [fetchedDiff, setFetchedDiff] = useState<{
    refs?: typeof diffRefs;
    diff?: string;
    omittedReason?: string;
    loading: boolean;
  }>({ loading: false });
  const diff = props.detail.fileDiff;
  const desktopApi = useDesktopApi();
  const rowsRef = useRef<HTMLDivElement>(null);
  const diffRefs = useMemo(
    () => diff?.diffRefs ?? (diff?.diffRef ? [diff.diffRef] : []),
    [diff?.diffRef, diff?.diffRefs],
  );
  const inlineDiffText = diff?.omittedReason ? "" : diff?.diff ?? "";
  const shouldFetchDiff = Boolean(
    diffRefs.length > 0 && !diff?.diff && !diff?.omittedReason,
  );
  const cached = useMemo(() => shouldFetchDiff
    ? peekTranscriptDiff(desktopApi?.getThreadFileDiff, diffRefs)
    : undefined, [desktopApi, diffRefs, shouldFetchDiff]);
  const resolved = cached ?? (shouldFetchDiff && fetchedDiff.refs === diffRefs ? fetchedDiff : undefined);
  const diffText = shouldFetchDiff ? resolved?.diff ?? "" : inlineDiffText;
  const omittedReason = diff?.omittedReason ?? resolved?.omittedReason;
  const rows = useMemo(() => parseUnifiedDiff(diffText), [diffText]);
  const intralineMap = useMemo(() => computeDiffIntralineMap(rows), [rows]);

  // Separate old-side (context + removed) and new-side (context + added) code
  // streams so multi-line strings/comments highlight accurately across edits.
  const effectiveViewMode: DiffViewMode = !props.compact && split ? "split" : "unified";
  const syntaxLanguage = useMemo(
    () => inferSyntaxLanguageFromPath(props.detail.path),
    [props.detail.path],
  );
  const { oldCode, newCode, oldRowMap, newRowMap, hasRemoved } = useMemo(
    () => buildSideHighlightInputs(rows),
    [rows],
  );
  const needOldHighlight = oldCode !== newCode && (hasRemoved || effectiveViewMode === "split");
  const oldSyntaxLines = useSyntaxHighlight(needOldHighlight ? oldCode : "", syntaxLanguage);
  const newSyntaxLines = useSyntaxHighlight(newCode, syntaxLanguage);
  const resolvedOldSyntaxLines = oldCode === newCode ? newSyntaxLines : oldSyntaxLines;

  const splitRows = useMemo(
    () => (effectiveViewMode === "split" ? buildSplitDiffRows(rows, intralineMap) : []),
    [effectiveViewMode, intralineMap, rows],
  );

  useEffect(() => {
    if (cached || !shouldFetchDiff) {
      setFetchedDiff((current) =>
        !current.loading && !current.refs && !current.diff && !current.omittedReason
          ? current
          : { loading: false },
      );
      return;
    }

    const getThreadFileDiff = desktopApi?.getThreadFileDiff;
    if (!getThreadFileDiff) {
      setFetchedDiff({
        refs: diffRefs,
        loading: false,
        omittedReason: "Diff is unavailable in this renderer.",
      });
      return;
    }

    let active = true;
    setFetchedDiff({ refs: diffRefs, loading: true });
    void Promise.all(diffRefs.map((ref) => readTranscriptDiff(getThreadFileDiff, ref)))
      .then((responses) => {
        if (!active) {
          return;
        }
        setFetchedDiff({
          refs: diffRefs,
          ...mergeDiffResponses(responses),
          loading: false,
        });
      })
      .catch(() => {
        if (!active) {
          return;
        }
        setFetchedDiff({
          refs: diffRefs,
          loading: false,
          omittedReason: "Diff is unavailable for this thread entry.",
        });
      });

    return () => {
      active = false;
    };
  }, [cached, desktopApi, diffRefs, shouldFetchDiff]);

  // The rows mount only once the diff has loaded.
  useTranscriptScrollportHeight(
    rowsRef,
    Boolean(
      diff
        && !omittedReason
        && !(!cached && shouldFetchDiff && fetchedDiff.loading)
        && rows.length > 0,
    ),
  );

  if (!diff) {
    return null;
  }

  const hideHeader = Boolean(props.hideHeader || props.compact);
  const showModeToggle = !props.compact;
  const displayPath = props.detail.path
    ? formatPathRelativeToDirectories(props.detail.path, props.directoryPaths)
    : undefined;

  if (omittedReason) {
    return (
      <div className="transcript-diff transcript-diff--omitted">
        {displayPath && !hideHeader ? (
          <p className="transcript-diff__path" title={props.detail.path}>
            {displayPath}
          </p>
        ) : null}
        <p className="transcript-diff__omitted">{omittedReason}</p>
      </div>
    );
  }

  if (shouldFetchDiff && !cached && (fetchedDiff.loading || fetchedDiff.refs !== diffRefs)) {
    return (
      <div className="transcript-diff transcript-diff--omitted">
        {displayPath && !hideHeader ? (
          <p className="transcript-diff__path" title={props.detail.path}>
            {displayPath}
          </p>
        ) : null}
        <p data-transcript-search-pending className="transcript-diff__omitted">Loading diff...</p>
      </div>
    );
  }

  if (rows.length === 0) {
    return null;
  }

  const syntaxLineForRow = (rowIndex: number, side: "old" | "new"): SyntaxLine | undefined => {
    if (side === "old") {
      const mapped = oldRowMap.get(rowIndex);
      return mapped !== undefined ? resolvedOldSyntaxLines?.[mapped] : undefined;
    }
    const mapped = newRowMap.get(rowIndex);
    return mapped !== undefined ? newSyntaxLines?.[mapped] : undefined;
  };

  return (
    <div
      className={[
        "transcript-diff",
        props.compact ? "transcript-diff--compact" : undefined,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {displayPath && !hideHeader ? (
        <p className="transcript-diff__path" title={props.detail.path}>
          {displayPath}
        </p>
      ) : null}

      {!hideHeader || showModeToggle ? (
        <div
          className={
            hideHeader
              ? "transcript-diff__mode-bar"
              : "transcript-diff__toolbar"
          }
        >
          {!hideHeader ? (
            <div className="transcript-diff__stats" aria-label="Diff summary">
              <span className="transcript-diff__stat transcript-diff__stat--removed">
                -{diff.removals}
              </span>
              <span className="transcript-diff__stat transcript-diff__stat--added">
                +{diff.additions}
              </span>
            </div>
          ) : null}
          {showModeToggle ? (
            <div className="transcript-diff__mode-switch" role="group" aria-label="Diff view mode">
              <button
                type="button"
                className="transcript-diff__mode-button"
                aria-pressed={effectiveViewMode === "unified"}
                onClick={() => setSplit(false)}
              >
                Unified
              </button>
              <button
                type="button"
                className="transcript-diff__mode-button"
                aria-pressed={effectiveViewMode === "split"}
                onClick={() => setSplit(true)}
              >
                Split
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        ref={rowsRef}
        className="transcript-diff__rows"
        role="table"
        aria-label={`${props.detail.label} diff`}
        tabIndex={0}
      >
        {effectiveViewMode === "split"
          ? splitRows.map((splitRow, index) => {
              if (splitRow.kind === "hunk") {
                return (
                  <div key={`hunk-${index}`} className="transcript-diff__hunk" role="row">
                    {splitRow.text}
                  </div>
                );
              }

              return (
                <div
                  key={`split-${splitRow.left.lineNumber ?? "na"}-${splitRow.right.lineNumber ?? "na"}-${index}`}
                  className="transcript-diff__split-row"
                  role="row"
                >
                  <SplitDiffPaneCell
                    cell={splitRow.left}
                    syntaxLine={
                      splitRow.left.sourceIndex !== undefined && splitRow.left.kind !== "empty"
                        ? syntaxLineForRow(splitRow.left.sourceIndex, "old")
                        : undefined
                    }
                  />
                  <SplitDiffPaneCell
                    cell={splitRow.right}
                    syntaxLine={
                      splitRow.right.sourceIndex !== undefined && splitRow.right.kind !== "empty"
                        ? syntaxLineForRow(splitRow.right.sourceIndex, "new")
                        : undefined
                    }
                  />
                </div>
              );
            })
          : rows.map((row, index) => {
              if (row.kind === "hunk") {
                return (
                  <div key={`hunk-${index}`} className="transcript-diff__hunk" role="row">
                    {row.text}
                  </div>
                );
              }

              const oldNumber = row.kind === "added" ? undefined : row.oldNumber;
              const newNumber = row.kind === "removed" ? undefined : row.newNumber;
              const syntaxLine = syntaxLineForRow(index, row.kind === "removed" ? "old" : "new");
              const intraline = intralineMap.get(index);

              return (
                <div
                  key={`${row.kind}-${oldNumber ?? "na"}-${newNumber ?? "na"}-${index}`}
                  className={`transcript-diff__row transcript-diff__row--${row.kind}`}
                  role="row"
                >
                  <span className="transcript-diff__line-number">
                    {formatLineNumber(oldNumber)}
                  </span>
                  <span className="transcript-diff__line-number">
                    {formatLineNumber(newNumber)}
                  </span>
                  <span className="transcript-diff__symbol" aria-hidden="true">
                    {row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " "}
                  </span>
                  <code className="transcript-diff__text">
                    {renderDiffCode(row.text, row.kind, syntaxLine, intraline)}
                  </code>
                </div>
              );
            })}
      </div>
    </div>
  );
});

function SplitDiffPaneCell(props: {
  cell: SplitDiffCell;
  syntaxLine?: SyntaxLine;
}) {
  const { cell, syntaxLine } = props;
  return (
    <div className={`transcript-diff__split-cell transcript-diff__split-cell--${cell.kind}`}>
      <span className="transcript-diff__line-number">
        {formatLineNumber(cell.lineNumber)}
      </span>
      <span className="transcript-diff__symbol" aria-hidden="true">
        {cell.kind === "added" ? "+" : cell.kind === "removed" ? "-" : " "}
      </span>
      <code className="transcript-diff__text">
        {cell.kind === "empty"
          ? " "
          : renderDiffCode(cell.text, cell.kind, syntaxLine, cell.intraline)}
      </code>
    </div>
  );
}

function renderDiffCode(
  text: string,
  kind: "added" | "removed" | "context",
  syntaxLine: SyntaxLine | undefined,
  intraline: readonly IntralineSpan[] | undefined,
) {
  if (!text) {
    return " ";
  }
  if (!syntaxLine && !intraline) {
    return text;
  }
  const tokens = mergeSyntaxAndIntraline(syntaxLine, intraline, text);
  return tokens.map((token, index) => {
    const style = syntaxTokenStyle(token);
    if (token.changed) {
      return (
        <mark
          key={index}
          className={`transcript-diff__intraline transcript-diff__intraline--${kind}`}
          style={style}
        >
          {token.content}
        </mark>
      );
    }
    if (!style) {
      return <Fragment key={index}>{token.content}</Fragment>;
    }
    return (
      <span key={index} style={style}>
        {token.content}
      </span>
    );
  });
}

function buildSideHighlightInputs(rows: readonly DiffRow[]): {
  oldCode: string;
  newCode: string;
  oldRowMap: Map<number, number>;
  newRowMap: Map<number, number>;
  hasRemoved: boolean;
} {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const oldRowMap = new Map<number, number>();
  const newRowMap = new Map<number, number>();
  let hasRemoved = false;

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.kind === "hunk") {
      continue;
    }
    if (row.kind === "removed") {
      hasRemoved = true;
      oldRowMap.set(index, oldLines.length);
      oldLines.push(row.text);
    } else if (row.kind === "added") {
      newRowMap.set(index, newLines.length);
      newLines.push(row.text);
    } else {
      oldRowMap.set(index, oldLines.length);
      oldLines.push(row.text);
      newRowMap.set(index, newLines.length);
      newLines.push(row.text);
    }
  }

  return {
    oldCode: oldLines.join("\n"),
    newCode: newLines.join("\n"),
    oldRowMap,
    newRowMap,
    hasRemoved,
  };
}

function formatLineNumber(value: number | undefined): string {
  if (typeof value !== "number") {
    return "";
  }
  return String(value);
}
