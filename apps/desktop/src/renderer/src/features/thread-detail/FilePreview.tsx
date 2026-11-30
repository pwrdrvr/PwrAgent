import { Fragment, memo, useLayoutEffect, useMemo, useRef, type CSSProperties } from "react";
import { filePreviewKindLabel, type FilePreviewKind } from "@pwragent/shared/file-preview";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  buildFilePreviewText,
  MAX_PREVIEW_TABLE_ROWS,
  MAX_PREVIEW_TOKENS,
  parseDelimitedTable,
  type FilePreviewNotice,
  type FilePreviewTable,
} from "./file-preview-model";
import { classifyPlainFirstColumnPin } from "./remark-table-profile";
import {
  inferSyntaxLanguageFromPath,
  useSyntaxHighlight,
  type SyntaxLine,
} from "./syntax-highlight";
import { TableScrollContainer } from "./TableScrollContainer";
import { syntaxTokenStyle } from "./TranscriptCodeBlock";
import { TranscriptCopyButton } from "./TranscriptCopyButton";

type CodeKind = Exclude<FilePreviewKind, "markdown" | "csv" | "tsv" | "html">;

function stripSingleTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, "");
}

function countSyntaxTokens(lines: readonly SyntaxLine[]): number {
  let count = 0;
  for (const line of lines) {
    for (const token of line) {
      if (token.color || token.italic || token.bold) {
        count += 1;
      }
    }
  }
  return count;
}

/** "JSON document", "Text document": names the preview dialog. */
export function filePreviewDocumentName(kind: FilePreviewKind): string {
  return `${capitalizedKindLabel(kind)} document`;
}

function capitalizedKindLabel(kind: FilePreviewKind): string {
  const label = filePreviewKindLabel(kind);
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
}

/** Copies the file as written, whatever the view shows. */
export function FilePreviewCopyButton(props: {
  content: string;
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  kind: FilePreviewKind;
}) {
  const label = filePreviewKindLabel(props.kind);
  return (
    <TranscriptCopyButton
      className="file-preview__copy"
      desktopApi={props.desktopApi}
      label={`Copy ${label}`}
      copiedLabel={`Copied ${label}`}
      text={props.content}
    />
  );
}

/**
 * The body for every previewable kind except Markdown, which the callers
 * render with ThreadMarkdown so links and skills keep working, and HTML,
 * which HtmlFilePreview renders in its sandboxed frame.
 */
// Memoized: a dialog opened from a streaming message re-renders with every
// delta, and the body can hold 20,000 rows. Every prop is a primitive.
export const FilePreviewBody = memo(function FilePreviewBody(props: {
  content: string;
  filePath?: string;
  kind: Exclude<FilePreviewKind, "markdown" | "html">;
  targetEndLine?: number;
  targetLine?: number;
}) {
  if (props.kind === "csv" || props.kind === "tsv") {
    return (
      <DelimitedFilePreview
        content={props.content}
        kind={props.kind}
        targetEndLine={props.targetEndLine}
        targetLine={props.targetLine}
      />
    );
  }
  return (
    <CodeFilePreview
      key={props.filePath}
      content={props.content}
      filePath={props.filePath}
      kind={props.kind}
      targetEndLine={props.targetEndLine}
      targetLine={props.targetLine}
    />
  );
});

function CodeFilePreview(props: {
  content: string;
  filePath?: string;
  kind: CodeKind;
  notice?: FilePreviewNotice;
  targetEndLine?: number;
  targetLine?: number;
}) {
  const preview = useMemo(
    () => buildFilePreviewText(props.content, props.kind),
    [props.content, props.kind],
  );
  const codeRef = useRef<HTMLDivElement>(null);
  const lines = preview.lines;
  const syntaxLanguage = useMemo(
    () => (props.kind === "code" ? inferSyntaxLanguageFromPath(props.filePath) : undefined),
    [props.filePath, props.kind],
  );
  const highlightSource = useMemo(
    () => (syntaxLanguage && lines ? stripSingleTrailingNewline(preview.text) : ""),
    [lines, preview.text, syntaxLanguage],
  );
  const rawSyntaxLines = useSyntaxHighlight(highlightSource, syntaxLanguage);
  const syntaxLines = useMemo(
    () => (
      rawSyntaxLines
      && lines
      && rawSyntaxLines.length === lines.length
      && countSyntaxTokens(rawSyntaxLines) <= MAX_PREVIEW_TOKENS
        ? rawSyntaxLines
        : undefined
    ),
    [lines, rawSyntaxLines],
  );
  // A formatted file no longer has the editor's line numbers.
  const targetStartLine = !preview.formatted && lines
    && typeof props.targetLine === "number" && Number.isInteger(props.targetLine)
    && props.targetLine >= 1 && props.targetLine <= lines.length
    ? props.targetLine
    : undefined;
  const targetEndLine = targetStartLine !== undefined && lines
    ? (typeof props.targetEndLine === "number" && Number.isInteger(props.targetEndLine)
      && props.targetEndLine >= targetStartLine
      ? Math.min(props.targetEndLine, lines.length)
      : targetStartLine)
    : undefined;
  const errorLines = useMemo(() => new Set(preview.errorLines), [preview.errorLines]);
  const scrollLine = targetStartLine ?? preview.errorLines?.[0];

  useLayoutEffect(() => {
    if (!scrollLine) return;
    codeRef.current
      ?.querySelector(`[data-line="${scrollLine}"]`)
      ?.scrollIntoView?.({ block: "center" });
  }, [scrollLine, preview]);

  const notice = props.notice ?? preview.notice;
  const label = `${capitalizedKindLabel(props.kind)} contents`;
  return (
    <div className="file-preview">
      {notice ? <FilePreviewNoticeLine notice={notice} /> : null}
      {lines ? (
        <div
          ref={codeRef}
          className="file-preview__code"
          role="region"
          aria-label={label}
          tabIndex={0}
          style={{ "--file-preview-digits": String(lines.length).length } as CSSProperties}
        >
          {lines.map((line, index) => {
            const number = index + 1;
            const isTarget = targetStartLine !== undefined
              && targetEndLine !== undefined
              && number >= targetStartLine
              && number <= targetEndLine;
            const highlightedLine = syntaxLines?.[index];
            return (
              <div
                key={index}
                className="file-preview__line"
                data-line={number}
                data-state={isTarget ? "target"
                  : errorLines.has(number) ? "error" : undefined}
              >
                <span className="file-preview__text">
                  {highlightedLine ? highlightedLine.map((token, tokenIndex) => {
                    const style = syntaxTokenStyle(token);
                    return style ? (
                      <span key={tokenIndex} style={style}>
                        {token.content}
                      </span>
                    ) : (
                      <Fragment key={tokenIndex}>{token.content}</Fragment>
                    );
                  }) : line.map((token, tokenIndex) => token.kind ? (
                    <span key={tokenIndex} className={`file-preview__token--${token.kind}`}>
                      {token.text}
                    </span>
                  ) : token.text)}
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <pre
          className="file-preview__plain"
          role="region"
          aria-label={label}
          tabIndex={0}
        >
          {preview.text}
        </pre>
      )}
    </div>
  );
}

function DelimitedFilePreview(props: {
  content: string;
  kind: "csv" | "tsv";
  targetEndLine?: number;
  targetLine?: number;
}) {
  const table = useMemo(
    () => parseDelimitedTable(props.content, props.kind === "csv" ? "," : "\t"),
    [props.content, props.kind],
  );
  if (!table) {
    return (
      <CodeFilePreview
        content={props.content}
        kind="text"
        targetEndLine={props.targetEndLine}
        targetLine={props.targetLine}
        notice={props.content.trim() ? {
          tone: "neutral",
          title: `Not readable as ${filePreviewKindLabel(props.kind)}. Showing the file as written.`,
        } : undefined}
      />
    );
  }
  return <DelimitedTable kind={props.kind} table={table} />;
}

function DelimitedTable(props: { kind: "csv" | "tsv"; table: FilePreviewTable }) {
  const { header, numericColumns, rows, totalRows } = props.table;
  const pinRecommendation = useMemo(
    () =>
      classifyPlainFirstColumnPin(
        rows.map((row) => row[0] ?? ""),
        header.length,
        Boolean(numericColumns[0]),
      ),
    [header.length, numericColumns, rows],
  );
  return (
    <div className="file-preview">
      {totalRows > rows.length ? (
        <FilePreviewNoticeLine
          notice={{
            tone: "neutral",
            title: `Showing the first ${MAX_PREVIEW_TABLE_ROWS.toLocaleString()} of ${totalRows.toLocaleString()} rows.`,
          }}
        />
      ) : null}
      <TableScrollContainer
        ariaLabel={`${capitalizedKindLabel(props.kind)} contents`}
        className="file-preview__table"
        pinRecommendation={pinRecommendation}
        role="region"
      >
        <table className="thread-markdown__table">
          <thead className="thread-markdown__thead">
            <tr className="thread-markdown__tr">
              {header.map((cell, column) => (
                <th
                  key={column}
                  className="thread-markdown__th"
                  data-numeric={numericColumns[column] ? "true" : undefined}
                >
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="thread-markdown__tbody">
            {rows.map((row, index) => (
              <tr key={index} className="thread-markdown__tr">
                {row.map((cell, column) => (
                  <td
                    key={column}
                    className="thread-markdown__td"
                    data-numeric={numericColumns[column] ? "true" : undefined}
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScrollContainer>
    </div>
  );
}

function FilePreviewNoticeLine(props: { notice: FilePreviewNotice }) {
  return (
    <p className="file-preview__notice" data-tone={props.notice.tone} role="status">
      <span className="file-preview__notice-dot" aria-hidden="true" />
      <span>
        <strong>{props.notice.title}</strong>
        {props.notice.detail ? ` ${props.notice.detail}` : null}
      </span>
    </p>
  );
}
