import { Fragment, useMemo, useRef, useState, type CSSProperties } from "react";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import {
  type AppServerSkillSummary,
  type AppServerThreadActivityDetail,
} from "@pwragent/shared/contracts/normalized-app-server";
import { formatPathRelativeToDirectories } from "@pwragent/shared/path-display";
import {
  type DesktopApplicationsSnapshot,
  type MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { copyText } from "../../lib/copy-text";
import {
  resolveThreadHref,
  useThreadLinks,
  type ResolvedThreadLink,
  type ThreadLinkSource,
} from "../../lib/thread-links";
import { splitDisplayPath } from "./activity-path-display";
import {
  ansiStyleToCss,
  parseAnsiLines,
  stripAnsiAndSanitizeOutput,
  type AnsiLine,
} from "./ansi-output";
import { ThreadChip } from "./ThreadChip";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { TranscriptSubAgentCall } from "./TranscriptSubAgentCall";
import { useTranscriptScrollportHeight } from "./transcript-scroll-fit";

type TranscriptCommandOutputProps = {
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    "copyText" | "openApplication" | "openMarkdownFileViewer" | "readMarkdownFile"
  >;
  detail: AppServerThreadActivityDetail;
  directoryPaths?: string[];
  fileViewerContext?: MarkdownFileViewerContext;
  skills?: AppServerSkillSummary[];
  threadLinkSource?: ThreadLinkSource;
};

const PREVIEW_LINE_LIMIT = 16;
const MIN_OMITTED_LINES = 4;
const PREVIEW_CHARACTER_LIMIT = 3_000;
const PANE_MIN_LINES = 6;

export function TranscriptCommandOutput(props: TranscriptCommandOutputProps) {
  if (props.detail.command?.subAgent) {
    return (
      <TranscriptSubAgentCall
        detail={props.detail}
        threadLinkSource={props.threadLinkSource}
      />
    );
  }

  return <GenericTranscriptCommandOutput {...props} />;
}

type ThreadToolMessage = {
  id?: string;
  messageUrl?: string;
  role?: string;
  text: string;
};

type ThreadToolPresentation = {
  fallbackLabel: string;
  link?: ResolvedThreadLink;
  messages: ThreadToolMessage[];
  prompt?: string;
  tool: "read_thread" | "send_message_to_thread";
};

export function isThreadReferenceToolDetail(
  detail: AppServerThreadActivityDetail,
): boolean {
  return isNamedTool(detail, /(?:^|[/.]|__)(?:read_thread|send_message_to_thread)$/i);
}

export function TranscriptThreadToolActivity(props: {
  applications?: DesktopApplicationsSnapshot;
  createdAt?: number;
  desktopApi?: TranscriptCommandOutputProps["desktopApi"];
  detail: AppServerThreadActivityDetail;
  expanded: boolean;
  fileViewerContext?: MarkdownFileViewerContext;
  skills?: AppServerSkillSummary[];
  threadLinkSource?: ThreadLinkSource;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const threadLinks = useThreadLinks();
  const presentation = useMemo(
    () => buildThreadToolPresentation(
      props.detail,
      threadLinks,
      props.threadLinkSource,
    ),
    [props.detail, props.threadLinkSource, threadLinks],
  );
  if (!presentation) {
    return <TranscriptCommandOutput {...props} />;
  }

  const actionLabel = presentation.tool === "send_message_to_thread"
    ? "Message sent to"
    : "Read thread";
  const statusText = formatCommandStatus(props.detail);
  return (
    <aside
      className="transcript-activity transcript-thread-tool"
      data-expanded={props.expanded ? "true" : undefined}
    >
      <header className="transcript-thread-tool__header">
        <button
          type="button"
          className="transcript-thread-tool__toggle"
          aria-expanded={props.expanded}
          onClick={() => props.onExpandedChange(!props.expanded)}
        >
          <span className="transcript-activity__chevron" aria-hidden="true" />
          <span className="transcript-thread-tool__action">{actionLabel}</span>
        </button>
        {presentation.link ? (
          <ThreadChip
            fallbackLabel={presentation.fallbackLabel}
            link={presentation.link}
            onOpen={threadLinks?.show ?? (() => undefined)}
          />
        ) : (
          <span className="chip thread-chip">#{presentation.fallbackLabel}</span>
        )}
        <span className="transcript-thread-tool__meta">
          {statusText}
          {props.createdAt ? (
            <time>
              {new Intl.DateTimeFormat(undefined, {
                hour: "numeric",
                minute: "2-digit",
              }).format(props.createdAt)}
            </time>
          ) : null}
        </span>
      </header>
      {props.expanded ? (
        <div className="transcript-thread-tool__body">
          {presentation.prompt ? (
            <section className="transcript-thread-tool__message">
              <p className="transcript-thread-tool__role">Sent message</p>
              <ThreadMarkdown
                applications={props.applications}
                desktopApi={props.desktopApi}
                fileViewerContext={props.fileViewerContext}
                skills={props.skills}
                text={presentation.prompt}
                threadLinkSource={props.threadLinkSource}
                variant="summary"
              />
            </section>
          ) : null}
          {presentation.messages.map((message, index) => {
            const messageLink = resolveThreadToolLink(
              message.messageUrl,
              threadLinks,
              props.threadLinkSource,
            );
            return (
              <section
                key={message.id ?? `${message.role ?? "message"}:${index}`}
                className="transcript-thread-tool__message"
              >
                <div className="transcript-thread-tool__message-header">
                  <p className="transcript-thread-tool__role">
                    {formatThreadToolMessageRole(message.role)}
                  </p>
                  {messageLink && threadLinks ? (
                    <button
                      type="button"
                      className="button button--ghost transcript-thread-tool__message-link"
                      onClick={() => threadLinks.show(messageLink)}
                    >
                      Open message
                    </button>
                  ) : null}
                </div>
                <ThreadMarkdown
                  applications={props.applications}
                  desktopApi={props.desktopApi}
                  fileViewerContext={props.fileViewerContext}
                  skills={props.skills}
                  text={message.text}
                  threadLinkSource={props.threadLinkSource}
                  variant="summary"
                />
              </section>
            );
          })}
          {!presentation.prompt && presentation.messages.length === 0 ? (
            <p className="transcript-thread-tool__empty">
              No message text was returned.
            </p>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}

export function isPullRequestWatchToolDetail(
  detail: AppServerThreadActivityDetail,
): boolean {
  return isNamedTool(detail, /(?:^|[/.]|__)watch_thread_pull_request$/i);
}

function isNamedTool(detail: AppServerThreadActivityDetail, name: RegExp): boolean {
  return detail.command?.source === "tool" && name.test(detail.command.rawCommand?.trim() ?? "");
}

/** What a `watch_thread_pull_request` row says, read from the tool's result. */
export type PullRequestWatchToolPresentation = {
  label: string;
  /** The result's own sentence, shown when the row is expanded. */
  message?: string;
};

/**
 * The row's label for one `watch_thread_pull_request` call, or undefined
 * when the call has no result to read yet, so the generic row draws it.
 */
export function describePullRequestWatchTool(
  detail: AppServerThreadActivityDetail,
): PullRequestWatchToolPresentation | undefined {
  const command = detail.command;
  if (!command || !isPullRequestWatchToolDetail(detail)) return undefined;
  const output = parseJsonPayload(command.output);
  if (!output) return undefined;
  const data = readRecord(output.data) ?? output;
  const args = parseJsonPayload(command.displayCommand.split("\n").slice(1).join("\n"));
  const error = readRecord(output.error);
  const errorMessage = readString(error, "message")
    ?? (output.ok === false ? readString(output, "message") : undefined);
  if (errorMessage) {
    return { label: "No PR watch", message: errorMessage };
  }
  const listResult = readRecord(data.pullRequestWatches);
  if (listResult) {
    return describePullRequestWatchList(listResult);
  }
  const result = readRecord(data.pullRequestWatch);
  if (!result) return undefined;
  const message = readString(result, "message");
  const watch = readRecord(result.watch);
  const terminalWatch = readRecord(result.terminalWatch);
  const prNumber = readNumber(watch, "prNumber")
    ?? readNumber(terminalWatch, "prNumber")
    ?? readNumber(readRecord(result.terminal), "prNumber")
    ?? readPrNumberFromUrl(readString(args, "url"));
  const pr = prNumber !== undefined ? `#${prNumber}` : "the PR";
  const already = readString(result, "reason") === "already_armed";
  const reason = readString(result, "reason");
  const withMessage = (label: string): PullRequestWatchToolPresentation => ({
    label,
    ...(message ? { message } : {}),
  });
  if (reason === "pr_terminal") {
    const outcome = readString(readRecord(result.terminal), "outcome")
      ?? readString(result, "currentOutcome");
    return withMessage(`No watch: ${pr} is already ${outcome === "merged" ? "merged" : "closed"}`);
  }
  if (watch) {
    const runAttempt = readNumber(watch, "runAttempt")
      ?? readNumber(readRecord(watch.baseline), "runAttempt");
    return withMessage([
      `${already ? "Already waiting" : "Waiting"} for CI`,
      pr,
      ...(runAttempt !== undefined ? [`attempt ${runAttempt}`] : []),
      ...(terminalWatch ? ["and merge or close"] : []),
    ].join(" · "));
  }
  if (reason === "outcome_already_final") {
    return withMessage(terminalWatch
      ? `No CI watch: checks already finished · watching ${pr} for merge or close`
      : "No CI watch: checks already finished");
  }
  if (terminalWatch) {
    return withMessage(`${already ? "Already watching" : "Watching"} ${pr} for merge or close`);
  }
  return message ? withMessage("PR watch") : undefined;
}

function describePullRequestWatchList(
  result: Record<string, unknown>,
): PullRequestWatchToolPresentation {
  const message = readString(result, "message");
  const withMessage = (label: string): PullRequestWatchToolPresentation => ({
    label,
    ...(message ? { message } : {}),
  });
  const cancelled = readRecord(result.cancelled);
  if (readString(result, "action") === "cancel" && cancelled) {
    const prNumber = readNumber(cancelled, "prNumber");
    const pr = prNumber !== undefined ? `#${prNumber}` : "the PR";
    return withMessage(readString(cancelled, "kind") === "terminal"
      ? `Stopped watching ${pr} for merge or close`
      : `Stopped waiting for CI · ${pr}`);
  }
  const count = Array.isArray(result.watches) ? result.watches.length : 0;
  return withMessage(count === 0
    ? "No PR watches waiting"
    : `${count} PR ${count === 1 ? "watch" : "watches"} waiting`);
}

function readNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readPrNumberFromUrl(url: string | undefined): number | undefined {
  const match = url?.match(/\/(?:pull|merge_requests)\/([1-9]\d*)(?:[/?#]|$)/);
  return match ? Number(match[1]) : undefined;
}

export function TranscriptPullRequestWatchActivity(props: {
  createdAt?: number;
  detail: AppServerThreadActivityDetail;
  expanded: boolean;
  presentation: PullRequestWatchToolPresentation;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const statusText = formatCommandStatus(props.detail);
  const meta = (
    <span className="transcript-thread-tool__meta">
      {statusText}
      {props.createdAt ? (
        <time>
          {new Intl.DateTimeFormat(undefined, {
            hour: "numeric",
            minute: "2-digit",
          }).format(props.createdAt)}
        </time>
      ) : null}
    </span>
  );
  if (!props.presentation.message) {
    return (
      <aside className="transcript-activity transcript-thread-tool">
        <header className="transcript-thread-tool__header">
          <span className="transcript-thread-tool__action">{props.presentation.label}</span>
          {meta}
        </header>
      </aside>
    );
  }
  return (
    <aside
      className="transcript-activity transcript-thread-tool"
      data-expanded={props.expanded ? "true" : undefined}
    >
      <header className="transcript-thread-tool__header">
        <button
          type="button"
          className="transcript-thread-tool__toggle"
          aria-expanded={props.expanded}
          onClick={() => props.onExpandedChange(!props.expanded)}
        >
          <span className="transcript-activity__chevron" aria-hidden="true" />
          <span className="transcript-thread-tool__action">{props.presentation.label}</span>
        </button>
        {meta}
      </header>
      {props.expanded ? (
        <div className="transcript-thread-tool__body">
          <p className="transcript-pr-watch__message">{props.presentation.message}</p>
        </div>
      ) : null}
    </aside>
  );
}

function buildThreadToolPresentation(
  detail: AppServerThreadActivityDetail,
  threadLinks: ReturnType<typeof useThreadLinks>,
  threadLinkSource?: ThreadLinkSource,
): ThreadToolPresentation | undefined {
  const command = detail.command;
  if (!command || !isThreadReferenceToolDetail(detail)) {
    return undefined;
  }
  const tool = command.rawCommand?.trim().toLowerCase().endsWith("send_message_to_thread")
    ? "send_message_to_thread"
    : "read_thread";
  const args = parseJsonPayload(command.displayCommand);
  const output = parseJsonPayload(command.output);
  const result = readRecord(output?.read) ?? output;
  const backendValue = readString(result, "backend") ?? readString(args, "backend");
  const threadId = readString(result, "threadId") ?? readString(args, "threadId");
  const instanceId = readString(result, "instanceId") ?? readString(args, "instanceId");
  if (!threadId) {
    return undefined;
  }
  const title = readString(result, "title")
    ?? markdownLinkLabel(readString(result, "threadLink"))
    ?? threadId;
  const preferredUrl = tool === "send_message_to_thread"
    ? readString(result, "messageUrl") ?? readString(result, "threadUrl")
    : readString(result, "threadUrl");
  let link = resolveThreadToolLink(preferredUrl, threadLinks, threadLinkSource);
  const backend = backendValue && isAppServerBackendKind(backendValue)
    ? backendValue
    : threadLinkSource?.backend;
  if (!link && threadLinks && backend) {
    link = threadLinks.resolve({
      backend,
      ...(instanceId
        ? { instanceId }
        : threadLinkSource
          ? { instanceId: threadLinkSource.instanceId }
          : {}),
      ...(tool === "send_message_to_thread"
        ? { messageId: readString(result, "messageId") }
        : {}),
      threadId,
    });
  }

  const rawMessages = Array.isArray(result?.messages)
    ? result.messages
    : Array.isArray(result?.entries)
      ? result.entries.filter((entry) => readString(readRecord(entry), "type") === "message")
      : [];
  const messages = rawMessages.flatMap((value): ThreadToolMessage[] => {
    const message = readRecord(value);
    const text = readString(message, "text");
    if (!text) {
      return [];
    }
    return [{
      id: readString(message, "id"),
      messageUrl: readString(message, "messageUrl"),
      role: readString(message, "role"),
      text,
    }];
  });
  return {
    fallbackLabel: title,
    link,
    messages,
    ...(tool === "send_message_to_thread"
      ? {
          prompt:
            readString(args, "prompt")
            ?? readString(result, "promptPreview"),
        }
      : {}),
    tool,
  };
}

function resolveThreadToolLink(
  value: string | undefined,
  threadLinks: ReturnType<typeof useThreadLinks>,
  threadLinkSource?: ThreadLinkSource,
): ResolvedThreadLink | undefined {
  return value ? resolveThreadHref(value, threadLinks, threadLinkSource) : undefined;
}

function parseJsonPayload(value: string | undefined): Record<string, unknown> | undefined {
  if (!value) {
    return undefined;
  }
  const objectStart = value.indexOf("{");
  if (objectStart < 0) {
    return undefined;
  }
  try {
    return readRecord(JSON.parse(value.slice(objectStart)));
  } catch {
    return undefined;
  }
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function markdownLinkLabel(value: string | undefined): string | undefined {
  const match = value?.match(/^\[([^\]]+)]\(pwragent:\/\//i);
  return match?.[1]?.replace(/\\([\\[\]])/g, "$1").trim() || undefined;
}

function formatThreadToolMessageRole(role: string | undefined): string {
  if (role === "assistant") {
    return "Assistant";
  }
  if (role === "user") {
    return "User";
  }
  return role ? `${role[0]?.toUpperCase()}${role.slice(1)}` : "Message";
}

function GenericTranscriptCommandOutput(props: TranscriptCommandOutputProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  useTranscriptScrollportHeight(cardRef);
  const command = props.detail.command;
  const output = useMemo(
    () => stripAnsiAndSanitizeOutput(command?.output),
    [command?.output],
  );
  const ansiLines = useMemo(
    () => parseAnsiLines(command?.output),
    [command?.output],
  );
  if (!command) {
    return null;
  }

  // The collapsed preview decides whether there is anything to toggle. Asking
  // the expanded one hid "Show less" as soon as the output was opened.
  const collapsedPreview = buildOutputPreview(output, false);
  const activePreview = isExpanded
    ? {
        isTruncated: false,
        summary: "",
        omittedNote: undefined,
        visibleLineCount: ansiLines.length,
        charLimit: undefined,
        text: output,
      }
    : collapsedPreview;
  const statusText = formatCommandStatus(props.detail);
  const statusTone = commandStatusTone(props.detail);
  const source =
    command.source ??
    (isAgentCommand(command.rawCommand) ? "agent" : "shell");
  const fileRead = isFileReadDetail(props.detail, source);
  const sourceLabel =
    source === "agent" ? "Agent" : source === "tool" ? "Tool" : "Shell";
  const fullCommand =
    source === "shell"
      ? command.rawCommand ?? command.displayCommand
      : command.displayCommand;
  const displayCwd = command.cwd
    ? formatPathRelativeToDirectories(command.cwd, props.directoryPaths)
    : undefined;

  const commandLineCount = countLines(fullCommand);
  const outputLineCount = output ? countLines(output) : 0;
  const shownOutputLineCount = activePreview.text ? countLines(activePreview.text) : 0;
  const shownAnsiLines = activePreview.isTruncated
    ? sliceAnsiLines(ansiLines, activePreview.visibleLineCount, activePreview.charLimit)
    : ansiLines;
  const renderedOutput = output ? (
    <pre>
      <code>
        <AnsiLinesView
          lines={shownAnsiLines}
          omittedNote={activePreview.omittedNote}
        />
      </code>
    </pre>
  ) : (
    <p>No output captured.</p>
  );

  if (fileRead && props.detail.path) {
    const displayPath = formatPathRelativeToDirectories(
      props.detail.path,
      props.directoryPaths,
    );
    const splitPath = splitDisplayPath(displayPath);
    return (
      <div className="transcript-command transcript-command--file" ref={cardRef}>
        <div className="transcript-command__pane-head transcript-command__pane-head--file">
          <span className="transcript-command__file-path" title={props.detail.path}>
            {splitPath.dirPrefix ? (
              <span className="transcript-command__file-dir">
                {splitPath.dirPrefix}
              </span>
            ) : null}
            <span className="transcript-command__file-name">
              {splitPath.fileName}
            </span>
          </span>
          {outputLineCount > 1 ? (
            <span className="transcript-command__pane-count">
              {formatLineCount(outputLineCount)}
            </span>
          ) : null}
          {statusText && statusTone !== "success" ? (
            <span
              className={`transcript-command__status transcript-command__status--${statusTone}`}
            >
              {statusText}
            </span>
          ) : null}
          <span className="transcript-command__actions">
            {collapsedPreview.isTruncated ? (
              <button
                type="button"
                className="button button--ghost transcript-command__toggle"
                aria-expanded={isExpanded}
                onClick={() => {
                  setIsExpanded((current) => !current);
                }}
              >
                {isExpanded ? "Show less" : collapsedPreview.summary}
              </button>
            ) : null}
            {output ? (
              <button
                type="button"
                className="button button--ghost transcript-command__copy"
                onClick={() => {
                  void copyText(output);
                }}
              >
                Copy output
              </button>
            ) : null}
          </span>
        </div>
        <div
          className="transcript-command__output"
          aria-label={`${props.detail.label} output`}
          role="group"
          style={paneLineStyle(shownOutputLineCount)}
          tabIndex={0}
        >
          {renderedOutput}
        </div>
      </div>
    );
  }

  return (
    <div className="transcript-command" ref={cardRef}>
      <div className="transcript-command__meta">
        <span className="transcript-command__meta-left">
          <span className="transcript-command__source">{sourceLabel}</span>
          {command.cwd ? (
            <span className="transcript-command__cwd" title={command.cwd}>
              {displayCwd}
            </span>
          ) : null}
        </span>
        {statusText ? (
          <span
            className={`transcript-command__status transcript-command__status--${statusTone}`}
          >
            {statusText}
          </span>
        ) : null}
      </div>
      <div className="transcript-command__pane-head">
        <span className="transcript-command__pane-label">
          {source === "tool" ? "Invocation" : "Command"}
        </span>
        {commandLineCount > 1 ? (
          <span className="transcript-command__pane-count">
            {formatLineCount(commandLineCount)}
          </span>
        ) : null}
        <span className="transcript-command__actions">
          <button
            type="button"
            className="button button--ghost transcript-command__copy"
            onClick={() => {
              void copyText(fullCommand);
            }}
          >
            {source === "tool" ? "Copy invocation" : "Copy command"}
          </button>
        </span>
      </div>
      <pre
        className="transcript-command__block"
        aria-label={source === "tool" ? "Invocation" : "Command"}
        style={paneLineStyle(commandLineCount)}
        tabIndex={0}
      >
        <code>
          {source === "tool" ? fullCommand : `$ ${fullCommand}`}
        </code>
      </pre>
      <div className="transcript-command__pane-head transcript-command__pane-head--output">
        <span className="transcript-command__pane-label">Output</span>
        {outputLineCount > 1 ? (
          <span className="transcript-command__pane-count">
            {formatLineCount(outputLineCount)}
          </span>
        ) : null}
        <span className="transcript-command__actions">
          {collapsedPreview.isTruncated ? (
            <button
              type="button"
              className="button button--ghost transcript-command__toggle"
              aria-expanded={isExpanded}
              onClick={() => {
                setIsExpanded((current) => !current);
              }}
            >
              {isExpanded ? "Show less" : collapsedPreview.summary}
            </button>
          ) : null}
          {output ? (
            <button
              type="button"
              className="button button--ghost transcript-command__copy"
              onClick={() => {
                void copyText(output);
              }}
            >
              Copy output
            </button>
          ) : null}
        </span>
      </div>
      <div
        className="transcript-command__output"
        aria-label={`${props.detail.label} output`}
        role="group"
        style={paneLineStyle(shownOutputLineCount)}
        tabIndex={0}
      >
        {renderedOutput}
      </div>
    </div>
  );
}

function AnsiLinesView(props: {
  lines: AnsiLine[];
  omittedNote?: string;
}) {
  return (
    <>
      {props.lines.map((line, lineIndex) => (
        <Fragment key={lineIndex}>
          {lineIndex > 0 ? "\n" : null}
          {line.map((segment, segmentIndex) => {
            const css = ansiStyleToCss(segment.style);
            return css ? (
              <span key={segmentIndex} style={css}>
                {segment.text}
              </span>
            ) : (
              <Fragment key={segmentIndex}>{segment.text}</Fragment>
            );
          })}
        </Fragment>
      ))}
      {props.omittedNote ? (
        <>
          {"\n"}
          <span className="transcript-command__omitted">{props.omittedNote}</span>
        </>
      ) : null}
    </>
  );
}

function sliceAnsiLines(
  lines: AnsiLine[],
  visibleLineCount?: number,
  charLimit?: number,
): AnsiLine[] {
  const limitedByLines =
    typeof visibleLineCount === "number" ? lines.slice(0, visibleLineCount) : lines;
  if (typeof charLimit !== "number") {
    return limitedByLines;
  }

  let remaining = charLimit;
  const result: AnsiLine[] = [];
  for (let lineIndex = 0; lineIndex < limitedByLines.length; lineIndex += 1) {
    if (lineIndex > 0) {
      if (remaining <= 0) {
        break;
      }
      remaining -= 1;
    }
    const line = limitedByLines[lineIndex]!;
    const slicedLine: AnsiLine = [];
    for (const segment of line) {
      if (remaining <= 0) {
        break;
      }
      if (segment.text.length <= remaining) {
        slicedLine.push(segment);
        remaining -= segment.text.length;
      } else {
        slicedLine.push({
          ...segment,
          text: segment.text.slice(0, remaining),
        });
        remaining = 0;
        break;
      }
    }
    result.push(slicedLine);
    if (remaining <= 0) {
      break;
    }
  }
  return result;
}

function isFileReadDetail(
  detail: AppServerThreadActivityDetail,
  source: "shell" | "agent" | "tool",
): boolean {
  const command = detail.command;
  if (!command || detail.kind !== "read" || !detail.path || source === "agent") {
    return false;
  }
  if (source === "tool") {
    return true;
  }
  // Legacy persisted ACP read_file replays omitted `source: "tool"`, leaving
  // `rawCommand` unset and `displayCommand` identical to the read label.
  return !command.rawCommand && command.displayCommand.trim() === detail.label.trim();
}

/** Lines of text, where a final newline ends the last line and starts none. */
function countLines(text: string): number {
  let count = text.endsWith("\n") ? 0 : 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    count += 1;
  }
  return Math.max(count, 1);
}

function formatLineCount(count: number): string {
  return `${count.toLocaleString()} lines`;
}

/**
 * The fewest lines a pane keeps when the card is cut to the viewport: its own
 * line count up to `PANE_MIN_LINES`. A one-line command beside ten thousand
 * lines of output keeps its line; the output gives up the height.
 */
function paneLineStyle(lineCount: number): CSSProperties {
  return {
    "--transcript-pane-lines": Math.max(1, Math.min(lineCount, PANE_MIN_LINES)),
  } as CSSProperties;
}

function isAgentCommand(rawCommand: string | undefined): boolean {
  return rawCommand === "spawnAgent" ||
    rawCommand === "wait" ||
    rawCommand === "sendInput" ||
    rawCommand === "resumeAgent" ||
    rawCommand === "closeAgent";
}

function buildOutputPreview(
  output: string,
  isExpanded: boolean,
): {
  charLimit?: number;
  isTruncated: boolean;
  omittedNote?: string;
  summary: string;
  text: string;
  visibleLineCount?: number;
} {
  const lines = output.split("\n");
  const lineLimited =
    !isExpanded && lines.length >= PREVIEW_LINE_LIMIT + MIN_OMITTED_LINES;
  const characterLimited = !isExpanded && output.length > PREVIEW_CHARACTER_LIMIT;
  if (!lineLimited && !characterLimited) {
    return { isTruncated: false, summary: "", text: output };
  }

  const visibleText = lineLimited
    ? lines.slice(0, PREVIEW_LINE_LIMIT).join("\n")
    : output.slice(0, PREVIEW_CHARACTER_LIMIT);
  const omittedLines = lineLimited ? lines.length - PREVIEW_LINE_LIMIT : 0;
  const omittedChars = characterLimited ? output.length - visibleText.length : 0;
  const summary = lineLimited
    ? `Show ${omittedLines.toLocaleString()} more line${omittedLines === 1 ? "" : "s"}`
    : `Show ${omittedChars.toLocaleString()} more character${omittedChars === 1 ? "" : "s"}`;
  const omittedNote = `... ${lineLimited
    ? `${omittedLines.toLocaleString()} line${omittedLines === 1 ? "" : "s"} omitted`
    : `${omittedChars.toLocaleString()} character${omittedChars === 1 ? "" : "s"} omitted`}`;
  return {
    charLimit: lineLimited ? undefined : PREVIEW_CHARACTER_LIMIT,
    isTruncated: true,
    omittedNote,
    summary,
    text: `${visibleText}\n${omittedNote}`,
    visibleLineCount: lineLimited ? PREVIEW_LINE_LIMIT : undefined,
  };
}

type CommandStatusTone = "success" | "failed" | "running" | "neutral";

function commandStatusTone(detail: AppServerThreadActivityDetail): CommandStatusTone {
  const exitCode = detail.command?.exitCode;
  const nonZeroExit = typeof exitCode === "number" && exitCode !== 0;
  if (detail.status === "completed") {
    return nonZeroExit ? "failed" : "success";
  }
  if (detail.status === "failed") {
    return "failed";
  }
  if (detail.status === "in_progress") {
    return "running";
  }
  return "neutral";
}

function formatCommandStatus(detail: AppServerThreadActivityDetail): string | undefined {
  const parts: string[] = [];
  const exitCode = detail.command?.exitCode;
  const nonZeroExit = typeof exitCode === "number" && exitCode !== 0;

  if (detail.status === "completed") {
    parts.push(nonZeroExit ? "Failed" : "Success");
  } else if (detail.status === "failed") {
    parts.push("Failed");
  } else if (detail.status === "in_progress") {
    parts.push("Running");
  } else if (detail.status === "cancelled") {
    parts.push("Cancelled");
  }

  if (nonZeroExit) {
    parts.push(`exit ${exitCode}`);
  }

  if (typeof detail.command?.durationMs === "number") {
    parts.push(`ran for ${formatDuration(detail.command.durationMs)}`);
  }

  return parts.join(" · ") || undefined;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)}ms`;
  }
  const seconds = durationMs / 1_000;
  return seconds >= 10 ? `${seconds.toFixed(0)}s` : `${seconds.toFixed(1)}s`;
}
