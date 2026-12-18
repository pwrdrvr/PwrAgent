import { Fragment, memo, useState, type CSSProperties, type ReactNode } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import { PlayIcon, WrapIcon } from "../../icons";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { useTranscriptRunInTerminal } from "./TranscriptTerminalActionContext";
import {
  extractRunnableShellCommand,
  isRunnableShellLanguage,
} from "./run-in-terminal";
import {
  formatCodeLanguageLabel,
  normalizeSyntaxLanguage,
  useSyntaxHighlight,
  type SyntaxLine,
  type SyntaxToken,
} from "./syntax-highlight";

type TranscriptCodeBlockProps = {
  children: ReactNode;
  code: string;
  desktopApi?: Pick<DesktopApi, "copyText">;
  languageClassName?: string;
};

export const TranscriptCodeBlock = memo(function TranscriptCodeBlock(
  props: TranscriptCodeBlockProps,
) {
  const [wrapped, setWrapped] = useState(true);
  const runInTerminal = useTranscriptRunInTerminal();
  const language = normalizeSyntaxLanguage(props.languageClassName);
  const languageLabel = formatCodeLanguageLabel(props.languageClassName);
  const highlightedLines = useSyntaxHighlight(props.code, language);
  const wrapLabel = wrapped ? "Disable line wrap" : "Wrap lines";
  const runnableCommand = runInTerminal && isRunnableShellLanguage(props.languageClassName)
    ? extractRunnableShellCommand(props.code, props.languageClassName)
    : undefined;

  return (
    <div
      className="transcript-message__pre-wrap transcript-codeblock"
      data-language={languageLabel}
      data-wrap={wrapped ? "true" : "false"}
      dir="ltr"
    >
      {props.code || languageLabel ? (
        <div className="transcript-codeblock__header">
          <span className="transcript-codeblock__lang">
            {languageLabel ?? "code"}
          </span>
          {props.code ? (
            <span className="transcript-codeblock__actions">
              {runnableCommand && runInTerminal ? (
                <button
                  type="button"
                  className="transcript-codeblock__action transcript-codeblock__run tooltip-target"
                  aria-label="Run in terminal"
                  data-tooltip="Run in terminal"
                  onClick={() => runInTerminal(runnableCommand)}
                >
                  <PlayIcon size={12} />
                </button>
              ) : null}
              <button
                type="button"
                className="transcript-codeblock__action tooltip-target"
                aria-label={wrapLabel}
                aria-pressed={wrapped}
                data-tooltip={wrapLabel}
                onClick={() => setWrapped((current) => !current)}
              >
                <WrapIcon size={13} />
              </button>
              <TranscriptCopyButton
                className="transcript-copy-button--section transcript-codeblock__copy"
                copiedLabel="Copied code"
                desktopApi={props.desktopApi}
                label="Copy code"
                text={props.code}
              />
            </span>
          ) : null}
        </div>
      ) : null}
      <pre
        className="transcript-message__pre"
        aria-label="Code block"
        tabIndex={0}
      >
        {highlightedLines ? (
          <code className={props.languageClassName}>
            <HighlightedCodeLines lines={highlightedLines} />
          </code>
        ) : (
          props.children
        )}
      </pre>
    </div>
  );
});

TranscriptCodeBlock.displayName = "TranscriptCodeBlock";

const HighlightedLine = memo(function HighlightedLine(props: {
  line: SyntaxLine;
}) {
  return (
    <>
      {props.line.map((token, index) => renderSyntaxToken(token, index))}
    </>
  );
});

export function HighlightedCodeLines(props: { lines: readonly SyntaxLine[] }) {
  return (
    <>
      {props.lines.map((line, lineIndex) => (
        <Fragment key={lineIndex}>
          {lineIndex > 0 ? "\n" : null}
          <HighlightedLine line={line} />
        </Fragment>
      ))}
    </>
  );
}

export function syntaxTokenStyle(token: SyntaxToken): CSSProperties | undefined {
  if (!token.color && !token.italic && !token.bold) {
    return undefined;
  }
  const style: CSSProperties = {};
  if (token.color) {
    style.color = token.color;
  }
  if (token.italic) {
    style.fontStyle = "italic";
  }
  if (token.bold) {
    style.fontWeight = 600;
  }
  return style;
}

function renderSyntaxToken(token: SyntaxToken, index: number): ReactNode {
  const style = syntaxTokenStyle(token);
  if (!style) {
    return <Fragment key={index}>{token.content}</Fragment>;
  }
  return (
    <span key={index} style={style}>
      {token.content}
    </span>
  );
}
