import { useTranscriptDisclosure } from "./transcript-disclosure-state";
import { Fragment, useMemo, useRef, type CSSProperties } from "react";
import { classifyExplorationLabel } from "@pwragent/shared/command-action-labels";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import {
  type AppServerSkillSummary,
  type AppServerThreadActivityDetail,
} from "@pwragent/shared/contracts/normalized-app-server";
import { formatPathRelativeToDirectories } from "@pwragent/shared/path-display";
import { providerAutomationDisplayName } from "@pwragent/shared/provider-automation-policy";
import { inlineThreadToolKind } from "@pwragent/shared/thread-tool-display";
import {
  type DesktopApplicationsSnapshot,
  type MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  resolveThreadHref,
  useThreadLinks,
  type ResolvedThreadLink,
  type ThreadLinkSource,
} from "../../lib/thread-links";
import {
  containsRtlOrBidi,
  splitBidiSafeFileName,
  splitDisplayPathForFlexElision,
} from "./activity-path-display";
import {
  ansiStyleToCss,
  buildAnsiOutputPreview,
  stripAnsiAndSanitizeOutput,
  type AnsiLine,
} from "./ansi-output";
import { PlayIcon } from "../../icons";
import { ThreadChip } from "./ThreadChip";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { useTranscriptRunInTerminal } from "./TranscriptTerminalActionContext";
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

export function commandOutputDisclosureKey(detailId: string) {
  return `command:${detailId}`;
}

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
  backend?: ThreadLinkSource["backend"];
  instanceId?: string;
  messageId?: string;
  preferredUrl?: string;
  threadId: string;
  messages: ThreadToolMessage[];
  prompt?: string;
  /** The receiving queue as the call left it: a snapshot, never refreshed. */
  queueNote?: string;
  /** A send or steer still on its way; it may yet be refused. */
  sending?: boolean;
  tool: "read_thread" | "send_message_to_thread" | "steer_thread";
};

export function isThreadReferenceToolDetail(
  detail: AppServerThreadActivityDetail,
): boolean {
  return detail.command?.source === "tool" && inlineThreadToolKind(detail.command.rawCommand) === "thread";
}

export function TranscriptThreadToolActivity(props: {
  applications?: DesktopApplicationsSnapshot;
  createdAt?: number;
  desktopApi?: TranscriptCommandOutputProps["desktopApi"];
  detail: AppServerThreadActivityDetail;
  directoryPaths?: string[];
  expanded: boolean;
  fileViewerContext?: MarkdownFileViewerContext;
  skills?: AppServerSkillSummary[];
  threadLinkSource?: ThreadLinkSource;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const threadLinks = useThreadLinks();
  const presentation = useMemo(
    () => buildThreadToolPresentation(props.detail, props.threadLinkSource?.backend),
    [props.detail, props.threadLinkSource?.backend],
  );
  // Membership changes refresh the link without decoding the transcript again.
  const link = useMemo(
    () => presentation && presentation !== "failed"
      ? resolveReceiptLink(presentation, threadLinks, props.threadLinkSource)
      : undefined,
    [presentation, threadLinks, props.threadLinkSource],
  );
  if (presentation === "failed") {
    return <TranscriptCommandOutput {...props} detail={{ ...props.detail, status: "failed" }} />;
  }
  if (!presentation) {
    return <TranscriptCommandOutput {...props} />;
  }

  const { queueNote, sending } = presentation;
  const queued = queueNote !== undefined;
  const actionLabel = presentation.tool === "read_thread"
    ? "Read thread"
    : sending ? "Sending to" : queued ? "Message queued for" : "Message sent to";
  // A queued row has not succeeded at anything the operator waits on yet, so
  // it shows its queue note instead of the call's "Success".
  const statusText = queued ? undefined : formatCommandStatus(props.detail);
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
        {link ? (
          <ThreadChip
            fallbackLabel={presentation.fallbackLabel}
            link={link}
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
      {queueNote ? (
        <p className="transcript-thread-tool__queue">{queueNote}</p>
      ) : null}
      {props.expanded ? (
        <div className="transcript-thread-tool__body">
          {presentation.prompt ? (
            <section className="transcript-thread-tool__message">
              <p className="transcript-thread-tool__role">
                {sending ? "Message" : queued ? "Queued message" : "Sent message"}
              </p>
              <ThreadMarkdown
                applications={props.applications}
                desktopApi={props.desktopApi}
                directoryPaths={props.directoryPaths}
                fileViewerContext={props.fileViewerContext}
                skills={props.skills}
                text={presentation.prompt}
                threadLinkSource={props.threadLinkSource}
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
                  directoryPaths={props.directoryPaths}
                  fileViewerContext={props.fileViewerContext}
                  skills={props.skills}
                  text={message.text}
                  threadLinkSource={props.threadLinkSource}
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
  return detail.command?.source === "tool" && inlineThreadToolKind(detail.command.rawCommand) === "watch";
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
  const output = parseToolResult(command.output);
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

/**
 * One line for a queued receipt, in the receiving composer's queue words:
 * "Next" or "#n" for the place, "Paused" and "Held for retry" for its row
 * states, "Waiting for {provider} slot" for capacity.
 */
function describeQueueReceipt(
  result: Record<string, unknown>,
  backend: string | undefined,
): string {
  const blocker = result.queueBlocker;
  // The composer numbers no paused row, so a paused message shows no place.
  if (blocker === "paused") {
    return "Paused";
  }
  const position = readNumber(result, "sendPosition") ?? readNumber(result, "position");
  const place = position === undefined || position < 1
    ? "Queued"
    : position === 1 ? "Next in queue" : `#${position} in queue`;
  const reason = queueBlockerLabel(blocker, backend);
  return reason ? `${place} · ${reason}` : place;
}

function queueBlockerLabel(blocker: unknown, backend: string | undefined): string | undefined {
  switch (blocker) {
    case "review_auto_fix": return "Waiting for Auto-fix";
    case "earlier_turn": return "Behind an earlier message";
    case "active_turn": return "Waiting for the current turn";
    case "held": return "Held for retry";
    case "provider_capacity":
      return backend && isAppServerBackendKind(backend)
        ? `Waiting for ${providerAutomationDisplayName(backend)} slot`
        : "Waiting for a provider slot";
    case "dispatch_in_flight": return "An earlier message is sending";
    case "dispatch_suspended": return "Delivery paused";
    default: return undefined;
  }
}

function buildThreadToolPresentation(
  detail: AppServerThreadActivityDetail,
  fallbackBackend?: ThreadLinkSource["backend"],
): ThreadToolPresentation | "failed" | undefined {
  const command = detail.command;
  if (!command || !isThreadReferenceToolDetail(detail)) {
    return undefined;
  }
  const name = command.rawCommand?.trim().toLowerCase();
  const tool = name?.endsWith("read_thread") ? "read_thread"
    : name?.endsWith("steer_thread") ? "steer_thread" : "send_message_to_thread";
  const tone = commandStatusTone(detail);
  if (tone === "failed") return undefined;
  const output = parseToolResult(command.output);
  const result = tool === "read_thread" ? readRecord(output?.read) ?? output : output;
  // A send still running keeps this row, so it does not flip from a raw
  // command to a thread chip when it lands; it claims no delivery yet.
  // Refusals, to-do redirects and cancelled calls stay in the generic command
  // view, where the actual tool output remains available.
  const sending = tool !== "read_thread" && tone === "running";
  // The tool router serializes dispatch failures as { code, message }, even
  // when the provider reports that the call itself completed.
  if (tone === "success" && (output?.error || output?.ok === false
    || (readString(output, "code") && readString(output, "message"))
    || (tool !== "read_thread" && result?.turnError))) return "failed";
  if (tool !== "read_thread" && !sending
    && (tone !== "success" || !result || result.redirectedToTodo)) return undefined;
  const args = parseJsonPayload(command.displayCommand);
  const queued = !sending && (result?.queueStatus === "queued" || result?.disposition === "queued");
  const backendValue = readString(result, "backend") ?? readString(args, "backend");
  const threadId = readString(result, "threadId") ?? readString(args, "threadId");
  const instanceId = readString(result, "instanceId") ?? readString(args, "instanceId");
  if (!threadId) {
    return undefined;
  }
  const title = readString(result, "title")
    ?? markdownLinkLabel(readString(result, "threadLink"))
    ?? threadId;
  const preferredUrl = tool !== "read_thread"
    ? readString(result, "messageUrl") ?? readString(result, "threadUrl")
    : readString(result, "threadUrl");
  const backend = backendValue && isAppServerBackendKind(backendValue)
    ? backendValue
    : fallbackBackend;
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
    ...(queued && result ? { queueNote: describeQueueReceipt(result, backend) } : {}),
    ...(sending ? { sending } : {}),
    fallbackLabel: title,
    backend,
    instanceId,
    messageId: tool === "read_thread" ? undefined : readString(result, "messageId"),
    preferredUrl,
    threadId,
    messages,
    ...(tool !== "read_thread"
      ? {
          prompt:
            readString(args, "prompt")
            ?? readString(result, "promptPreview"),
        }
      : {}),
    tool,
  };
}

function resolveReceiptLink(
  receipt: ThreadToolPresentation,
  threadLinks: ReturnType<typeof useThreadLinks>,
  source?: ThreadLinkSource,
): ResolvedThreadLink | undefined {
  const link = resolveThreadToolLink(receipt.preferredUrl, threadLinks, source);
  if (link || !threadLinks || !receipt.backend) return link;
  const instanceId = receipt.instanceId ?? source?.instanceId;
  return threadLinks.resolve({
    backend: receipt.backend,
    ...(instanceId ? { instanceId } : {}),
    ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
    threadId: receipt.threadId,
  });
}

function resolveThreadToolLink(
  value: string | undefined,
  threadLinks: ReturnType<typeof useThreadLinks>,
  threadLinkSource?: ThreadLinkSource,
): ResolvedThreadLink | undefined {
  return value ? resolveThreadHref(value, threadLinks, threadLinkSource) : undefined;
}

function parseToolResult(output: string | undefined): Record<string, unknown> | undefined {
  // formatMcpToolOutput separates the pretty-printed receipt from additional
  // content blocks with a blank line. Those blocks can repeat the receipt.
  if (output?.startsWith("Structured result\n")) {
    const end = output.indexOf("\n\n");
    if (end >= 0) return parseJsonPayload(output.slice(0, end));
  }
  return parseJsonPayload(output);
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
  const [isExpanded, setIsExpanded] = useTranscriptDisclosure(commandOutputDisclosureKey(props.detail.id));
  const runInTerminal = useTranscriptRunInTerminal();
  const cardRef = useRef<HTMLDivElement>(null);
  useTranscriptScrollportHeight(cardRef);
  const command = props.detail.command;
  const rawOutput = command?.output;
  // The collapsed preview decides whether there is anything to toggle and
  // stays O(1)-bounded on line-truncated outputs. Asking only the expanded
  // preview hid "Show less" as soon as the output was opened.
  const collapsedPreview = useMemo(
    () =>
      buildAnsiOutputPreview(rawOutput, {
        isExpanded: false,
        previewLineLimit: PREVIEW_LINE_LIMIT,
        minOmittedLines: MIN_OMITTED_LINES,
        previewCharLimit: PREVIEW_CHARACTER_LIMIT,
      }),
    [rawOutput],
  );
  const expandedPreview = useMemo(
    () =>
      isExpanded
        ? buildAnsiOutputPreview(rawOutput, {
            isExpanded: true,
            previewLineLimit: PREVIEW_LINE_LIMIT,
            minOmittedLines: MIN_OMITTED_LINES,
            previewCharLimit: PREVIEW_CHARACTER_LIMIT,
          })
        : undefined,
    [isExpanded, rawOutput],
  );
  if (!command) {
    return null;
  }

  const activePreview = expandedPreview ?? collapsedPreview;
  const hasOutput = collapsedPreview.totalLineCount > 0;
  const statusText = formatCommandStatus(props.detail);
  const statusTone = commandStatusTone(props.detail);
  const source =
    command.source ??
    (isAgentCommand(command.rawCommand) ? "agent" : "shell");
  const fileCard = isFileToolDetail(props.detail, source);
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
  const outputLineCount = collapsedPreview.totalLineCount;
  const shownOutputLineCount = activePreview.shownLineCount;
  const renderedOutput = hasOutput ? (
    <pre>
      <code>
        <AnsiLinesView
          lines={activePreview.lines}
          omittedNote={activePreview.omittedNote}
        />
      </code>
    </pre>
  ) : command.outputDeferred ? (
    <p>Command output is available on expansion.</p>
  ) : rawOutput ? (
    <p>Output contains only terminal control characters.</p>
  ) : (
    <p>No output captured.</p>
  );

  if (fileCard && props.detail.path) {
    const displayPath = formatPathRelativeToDirectories(
      props.detail.path,
      props.directoryPaths,
    );
    return (
      <div className="transcript-command transcript-command--file" ref={cardRef}>
        <div className="transcript-command__pane-head transcript-command__pane-head--file">
          <FlexElidedPath
            className="transcript-command__file-path"
            displayPath={displayPath}
            title={props.detail.path}
          />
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
            {hasOutput ? (
              <TranscriptCopyButton
                className="transcript-copy-button--command"
                copiedLabel="Copied output"
                desktopApi={props.desktopApi}
                label="Copy output"
                text={() => stripAnsiAndSanitizeOutput(rawOutput)}
              />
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
          {command.cwd && displayCwd ? (
            <FlexElidedPath
              className="transcript-command__cwd"
              displayPath={displayCwd}
              title={command.cwd}
            />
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
          {source === "shell" && runInTerminal && fullCommand.trim() ? (
            <button
              type="button"
              className="transcript-command__run tooltip-target"
              aria-label="Run in terminal"
              data-tooltip="Run in terminal"
              onClick={() => runInTerminal(fullCommand, { cwd: command.cwd })}
            >
              <PlayIcon size={11} />
            </button>
          ) : null}
          <TranscriptCopyButton
            className="transcript-copy-button--command"
            copiedLabel={source === "tool" ? "Copied invocation" : "Copied command"}
            desktopApi={props.desktopApi}
            label={source === "tool" ? "Copy invocation" : "Copy command"}
            text={fullCommand}
          />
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
          {hasOutput ? (
            <TranscriptCopyButton
              className="transcript-copy-button--command"
              copiedLabel="Copied output"
              desktopApi={props.desktopApi}
              label="Copy output"
              text={() => stripAnsiAndSanitizeOutput(rawOutput)}
            />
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

function FlexElidedPath(props: {
  className: string;
  displayPath: string;
  title: string;
}) {
  const parts = splitDisplayPathForFlexElision(props.displayPath);
  const hasHead = Boolean(parts.headDir || parts.headName);
  const hasTail = Boolean(parts.tailSep || parts.tailName);
  const isolateRtl = containsRtlOrBidi(props.displayPath);
  return (
    <span
      className={`transcript-path-elide ${props.className}`}
      dir="ltr"
      title={props.title}
    >
      {hasHead ? (
        <span className="transcript-path-elide__head">
          {parts.headDir ? (
            <span className="transcript-path-elide__dir">
              {isolateRtl ? renderIsolatedPathSegments(parts.headDir) : parts.headDir}
            </span>
          ) : null}
          {parts.headName ? (
            <span className="transcript-path-elide__name">
              {isolateRtl && containsRtlOrBidi(parts.headName) ? (
                <bdi>{parts.headName}</bdi>
              ) : (
                parts.headName
              )}
            </span>
          ) : null}
        </span>
      ) : null}
      {hasTail ? (
        <span className="transcript-path-elide__tail">
          {parts.tailSep ? (
            <span className="transcript-path-elide__dir">{parts.tailSep}</span>
          ) : null}
          {parts.tailName ? (
            <span className="transcript-path-elide__name">
              {isolateRtl && containsRtlOrBidi(parts.tailName)
                ? renderIsolatedFileName(parts.tailName)
                : parts.tailName}
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

function renderIsolatedPathSegments(text: string) {
  return text.split(/([\\/])/).map((part, index) => {
    if (!part) {
      return null;
    }
    if (part === "/" || part === "\\") {
      return <Fragment key={index}>{part}</Fragment>;
    }
    return <bdi key={index}>{part}</bdi>;
  });
}

function renderIsolatedFileName(fileName: string) {
  const { stem, ltrSuffix } = splitBidiSafeFileName(fileName);
  if (!ltrSuffix) {
    return <bdi>{stem}</bdi>;
  }
  return (
    <>
      <bdi>{stem}</bdi>
      <span dir="ltr">{ltrSuffix}</span>
    </>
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

const FILE_READ_TOOL_NAMES = new Set([
  "read_file",
  "list_dir",
  "view_file",
  "read",
  "ls",
]);

function isFileToolDetail(
  detail: AppServerThreadActivityDetail,
  source: "shell" | "agent" | "tool",
): boolean {
  const command = detail.command;
  if (!command || !detail.path || source === "agent") {
    return false;
  }
  // Failed file-write tool calls (e.g. ACP edit_file mismatch) carry the
  // activity label as `displayCommand` with no raw command; render them in the
  // compact file card so the relativized path and error appear without a
  // redundant basename "Invocation" pane.
  if (detail.kind === "write") {
    return (
      source === "tool"
      && !command.rawCommand
      && command.displayCommand.trim() === detail.label.trim()
    );
  }
  if (detail.kind !== "read") {
    return false;
  }
  const exploration = classifyExplorationLabel(detail.label);
  const isFileOrDirLabel =
    exploration === "file"
    || exploration === "list"
    || /^(?:File|Dir)\s/i.test(detail.label.trim());
  if (!isFileOrDirLabel) {
    return false;
  }
  if (source === "tool") {
    if (!command.rawCommand) {
      return true;
    }
    const normalizedRaw = command.rawCommand.trim().toLowerCase();
    return (
      FILE_READ_TOOL_NAMES.has(normalizedRaw)
      || command.rawCommand.trim() === detail.path.trim()
      || command.rawCommand.trim() === detail.label.trim()
    );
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
