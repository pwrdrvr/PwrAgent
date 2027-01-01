import { TranscriptResourceChip } from "../resources/TranscriptResourceChip";
import { assistantTextStream, type AssistantTextStream } from "../../lib/assistant-text-stream";
import { PendingMessageBody, pendingMessagePosition } from "./usePendingMarkdownPreview";
import { useTranscriptDisclosure } from "./transcript-disclosure-state";
import { fromMarkdown } from "mdast-util-from-markdown";
import { visit } from "unist-util-visit";
import {
  memo,
  use,
  useContext,
  useMemo,
  useRef,
  useEffect,
  useState,
  type FocusEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { hasDurableSubAgentTranscript, isCodexNativeSubAgent } from "@pwragent/shared/subagent-kind";
import { parseCodexAsyncQuestionReply } from "@pwragent/shared/codex-async-questions";
import { parseLinearPaste } from "@pwragent/shared/linear-paste";
import {
  parseThreadCorrespondenceMessage,
  summarizeThreadDependencyPrompt,
} from "@pwragent/shared/contracts/thread-system-messages";
import { splitCombinedDelivery } from "@pwragent/shared/combined-delivery";
import { codexAssistantMarkdown } from "@pwragent/shared/codex-inline-directives";
import { threadTodoMessageOriginFromUnknown } from "@pwragent/shared/contracts/thread-todos";
import type {
  AppServerBackendKind,
  AppServerSkillSummary,
  AppServerThreadFilePart,
  AppServerThreadImagePart,
  AppServerThreadMessageEntry,
  AppServerThreadMessageOrigin,
  AppServerThreadMessagePart,
  AppServerThreadTextPart,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { CombinedDeliveryMember } from "@pwragent/shared/combined-delivery";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { LinearPasteLayout } from "@pwragent/shared/linear-paste";
import type { StackNotice, ThreadCorrespondenceState } from "@pwragent/shared/contracts/thread-system-messages";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import { ForkIcon } from "../../icons/ForkIcon";
import { HistoryIcon } from "../../icons/HistoryIcon";
import { SavePromptButton } from "../saved-prompts/SavePrompt";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  isFederationViewerWindow,
  readRendererFederationTarget,
} from "../../lib/federation-window";
import {
  formatMessagingPlatformName,
  MESSAGING_PLATFORM_ICONS,
} from "../../lib/messaging-platform-branding";
import {
  useThreadLinks,
  type ResolvedThreadLink,
  type ThreadLinkSource,
} from "../../lib/thread-links";
import { inferPipeTables } from "../../lib/markdown-pipe-tables";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { InstanceChip } from "../federation/InstanceGlyph";
import { AsyncQuestionCard } from "./AsyncQuestionCard";
import { LinearPasteMessage } from "./LinearPasteMessage";
import { ThreadChip } from "./ThreadChip";
import { TranscriptImageGrid, TranscriptImageTile } from "./TranscriptImageTile";
import { TranscriptFileAttachment } from "./TranscriptFileAttachment";
import { withAcpLocalFileReferenceParts } from "@pwragent/shared/attached-file-references";
import { renderMarkdownToClipboardHtml } from "./markdown-clipboard-html";
import { findPlacedMarkdownImageKeys, imagePartPlacementKey, markdownImageBase, ThreadMarkdown } from "./ThreadMarkdown";
import {
  createPlacedImageStore,
  PlacedImageStoreContext,
  usePlacedImageKeys,
} from "./placed-image-store";
import {
  ArtifactShelfStoreContext,
  createArtifactShelfStore,
} from "../pr-status/pr-artifact-shelf-context";
import { ArtifactPreviewShelf } from "./ArtifactPreviewShelf";
import { TranscriptActivity } from "./TranscriptActivity";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { FORK_FROM_HERE_LABEL, FORK_FROM_HERE_TOOLTIP } from "./thread-fork-from-turn";
import { TranscriptTime } from "./TranscriptTime";
import { codexBrowserCompletionActivity } from "./codex-browser-completion";
import { SubAgentDetailsModal } from "./context-panels/SubAgentDetailsModal";
import { RailStatusChip, type RailChipTone } from "./context-panels/RailStatusChip";
import { subAgentTone } from "./context-panels/subagent-format";
import { parseVoiceRequest } from "./voice-request";
import { asyncQuestionsOfEntry } from "./transcript-render-items";
import { InlineVisualization } from "./InlineVisualization";
import { MAX_VISUALIZATION_FRAMES, visualizationCopyText, visualizationLines, type VisualizationReference } from "./visualization-reference";

type TranscriptMessageProps = {
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "copyRichText"
    | "openResourceCheckoutsWindow"
    | "readResourceCheckouts"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "openPath"
    | "readMarkdownFile"
    | "readThread"
    | "openTranscriptPdf"
    | "readTranscriptAudio"
    | "readTranscriptPdf"
    | "renderTranscriptPdfCover"
  >;
  directoryPaths?: readonly string[];
  fileViewerContext?: MarkdownFileViewerContext;
  message: AppServerThreadMessageEntry;
  parentThreadId: string;
  parentThreadBackend?: AppServerBackendKind;
  skills: AppServerSkillSummary[];
  subAgents?: ThreadSubAgentSummary[];
  threadLinkSource?: ThreadLinkSource;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
  /** Answers to Codex async questions found anywhere in the transcript. */
  asyncQuestionReplies?: ReadonlyMap<string, string>;
  /** Answers sent from this window that the transcript may not show yet. */
  asyncQuestionSentAnswers?: ReadonlyMap<string, string>;
  asyncQuestionsDismissed?: boolean;
  onAnswerAsyncQuestions?: (text: string) => Promise<boolean>;
  onAsyncQuestionsDismissedChange?: (messageId: string, dismissed: boolean) => void;
  /** Opens the rewind confirmation for this prompt; set only on prompts a rewind can target. */
  onRewind?: (message: AppServerThreadMessageEntry) => void;
  rewindDisabledReason?: string;
  rewindOpen?: boolean;
  /**
   * Fork from here, in a plain answer's row: set only on answers a fork can
   * end at (or that say why not). `forkDisabledReason` dims it with that
   * tooltip; `forkBusy` marks the answer a fork is being created from.
   */
  onForkFromHere?: (message: AppServerThreadMessageEntry) => void;
  forkDisabledReason?: string;
  forkBusy?: boolean;
  /** Internal flag set when rendering a section inside a combined delivery bubble. */
  insideCombinedDelivery?: boolean;
};

export { TranscriptImageGrid, TranscriptImageTile };

type MessageRewindControl = {
  disabledReason?: string;
  open: boolean;
  onActivate: () => void;
};

type MessageForkControl = {
  disabledReason?: string;
  busy: boolean;
  onActivate: () => void;
};

// Keep text-only markdown props referentially stable when protocol refreshes
// replace an otherwise equivalent message object. ReactMarkdown treats a new
// component map as new element types, which remounts selected text nodes.
const EMPTY_IMAGE_PARTS: AppServerThreadImagePart[] = [];

export const TranscriptMessage = memo(function TranscriptMessage(props: TranscriptMessageProps) {
  // Only the live leaf subscribes. Its DOM survives promotion to replay.
  const isPendingStream = pendingMessagePosition in props.message;
  const message = isPendingStream ? use(PendingMessageBody) ?? props.message : props.message;
  const browserCompletion = codexBrowserCompletionActivity(message, props.parentThreadBackend);
  // One store per message: its Markdown reports the images it placed and any
  // GitHub PR artifact links rendered in place for the bottom preview shelf.
  const [placedImageStore] = useState(createPlacedImageStore);
  const [artifactShelfStore] = useState(createArtifactShelfStore);
  return (
    <PlacedImageStoreContext.Provider value={placedImageStore}>
      <ArtifactShelfStoreContext.Provider value={artifactShelfStore}>
        {browserCompletion
          ? <TranscriptActivity entry={browserCompletion} desktopApi={props.desktopApi} />
          : <TranscriptMessageContent {...props} message={message} isPendingStream={isPendingStream} />}
        {message.role === "assistant" && message.memoryCitation ? (
          <details className="transcript-message__memory-citation">
            <summary>Memory sources</summary>
            <ul>
              {message.memoryCitation.entries.map((entry, index) => (
                <li key={index}>
                  <code>{entry.path}:{entry.lineStart}{entry.lineEnd !== entry.lineStart ? `–${entry.lineEnd}` : ""}</code>
                  {entry.note ? ` — ${entry.note}` : ""}
                </li>
              ))}
              {message.memoryCitation.threadIds.map((id, index) => (
                <li key={`thread-${index}`}>Thread <code>{id}</code></li>
              ))}
            </ul>
          </details>
        ) : null}
      </ArtifactShelfStoreContext.Provider>
    </PlacedImageStoreContext.Provider>
  );
});

function TranscriptMessageContent(props: TranscriptMessageProps & { isPendingStream?: boolean }) {
  const threadLinks = useThreadLinks();
  const origin = props.message.origin;
  const sourceThread = origin?.sourceThread;
  const hasDurableSourceThread = sourceThread && (
    origin.kind !== "sub-agent"
    || hasDurableSubAgentTranscript({
      backend: sourceThread.backend,
      origin: origin.subAgent && isCodexNativeSubAgent(origin.subAgent)
        ? "codex-native"
        : "pwragent",
    })
  );
  const sourceThreadLink = hasDurableSourceThread
    ? threadLinks?.resolve(sourceThread)
    : undefined;
  // Continue-after prompts and thread-delivery breadcrumbs are written for
  // another model. They collapse to a summary, like monitor results.
  const dependencyPrompt = useMemo(
    () => origin?.kind === "pwragent" && origin.dependencyId
      ? summarizeThreadDependencyPrompt(props.message.text ?? "")
        ?? { summary: firstPreviewLine(props.message.text ?? "") ?? "Continue after", resourceCheckout: undefined }
      : undefined,
    [origin?.dependencyId, origin?.kind, props.message.text],
  );
  const correspondence = useMemo(
    () => origin?.systemReason === "thread-correspondence"
      ? parseThreadCorrespondenceMessage(props.message.text ?? "")
      : undefined,
    [origin?.systemReason, props.message.text],
  );
  const stream = assistantTextStream(props.message);
  const streaming = Boolean(props.isPendingStream || stream);
  const contentParts = useMemo(
    () => {
      const parts = props.message.parts && props.message.parts.length > 0
        ? props.message.parts
        : props.message.text
          ? [{ type: "text", text: props.message.text } satisfies AppServerThreadMessagePart]
          : [];
      if (correspondence) {
        // The header and status chip show the heading line; the body is the
        // message as sent.
        return parts.flatMap((part) => {
          if (part.type !== "text" || !part.text.startsWith(correspondence.heading)) {
            return [part];
          }
          const text = part.text.slice(correspondence.heading.length).replace(/^\n+/, "");
          return text ? [{ ...part, text }] : [];
        });
      }
      if (props.message.role === "assistant") {
        return codexAssistantMarkdownParts(parts, !streaming);
      }
      // An ACP agent replays a sent file as its reference text; show the file.
      return props.message.role === "user" ? withAcpLocalFileReferenceParts(parts) : parts;
    },
    [correspondence, props.message.parts, props.message.role, props.message.text, streaming],
  );
  const questionReplies = useMemo(
    () => props.message.role === "user"
      ? parseCodexAsyncQuestionReply(props.message.text)
      : undefined,
    [props.message.role, props.message.text],
  );
  const voiceRequest = useMemo(() => {
    if (props.message.role !== "user") return undefined;
    const textParts = contentParts.filter((part) => part.type === "text");
    return textParts.length === 1 ? parseVoiceRequest(textParts[0].text) : undefined;
  }, [contentParts, props.message.role]);
  const messageCopyText = useMemo(
    () => voiceRequest
      ? [voiceRequest.request, voiceRequest.context ? `Voice context\n${voiceRequest.context}` : undefined]
          .filter(Boolean).join("\n\n")
      : questionReplies
      ? questionReplies
          .map((reply) => `> ${reply.question}\n\n${reply.answer}`)
          .join("\n\n")
      : buildMessageCopyText(props.message, contentParts, !streaming),
    [contentParts, props.message, questionReplies, streaming, voiceRequest]
  );
  const imageParts = useMemo(() => {
    const parts = contentParts.filter(
      (part): part is AppServerThreadImagePart => part.type === "image",
    );
    return parts.length > 0 ? parts : EMPTY_IMAGE_PARTS;
  }, [contentParts]);
  // An image the Markdown places renders where it sits (ThreadMarkdown), so the
  // gallery and strip hold only the rest. `imageParts` stays whole: the
  // Markdown resolves placed and linked images against it.
  // The first render estimates placement from the text that renders (a voice
  // request shows only the request); after that the strip follows what the
  // Markdown registered, which knows math, footnotes and the other plugins.
  const [estimatedPlacedKeys] = useState(
    () => findPlacedMarkdownImageKeys(
      voiceRequest
        ? [voiceRequest.request]
        : contentParts.flatMap((part) => part.type === "text" ? [part.text] : []),
      imageParts,
      markdownImageBase(props),
    ),
  );
  const placedImageKeys = usePlacedImageKeys(useContext(PlacedImageStoreContext)!, estimatedPlacedKeys);
  const stripParts = useMemo(() => {
    if (placedImageKeys.size === 0) return contentParts;
    return contentParts.filter((part) => {
      const key = part.type === "image" ? imagePartPlacementKey(part) : undefined;
      return !(key && placedImageKeys.has(key));
    });
  }, [contentParts, placedImageKeys]);
  const stripImageParts = useMemo(() => {
    if (stripParts === contentParts) return imageParts;
    const parts = stripParts.filter(
      (part): part is AppServerThreadImagePart => part.type === "image",
    );
    return parts.length > 0 ? parts : EMPTY_IMAGE_PARTS;
  }, [contentParts, imageParts, stripParts]);
  // Text pasted from Linear is the operator's own, so only user messages
  // are laid out as an issue.
  const linearPaste = props.message.role === "user";
  const visualizations = props.message.role === "assistant" && !props.message.origin;
  const messageSegments = useMemo(
    () => {
      let frames = 0;
      return groupMessageParts(stripParts).flatMap((segment): MessagePartSegment[] => {
        // An issue renders as one piece; a table split would cut its wrapper.
        const layout = linearPaste && segment.type === "text"
          ? parseLinearPaste(segment.part.text)
          : undefined;
        if (layout) return [{ type: "linear", layout }];
        const blocks = splitMarkdownTableSegment(segment, visualizations, streaming, stream);
        for (const block of blocks) {
          if (block.type === "visualization" && block.reference.kind === "file" && ++frames > MAX_VISUALIZATION_FRAMES) {
            block.reference = { kind: "limit" };
          }
        }
        return blocks;
      });
    },
    [linearPaste, stripParts, stream, streaming, visualizations],
  );
  const [monitorExpanded, setMonitorExpanded] = useTranscriptDisclosure(`monitor:${props.message.id}`);
  const [voiceContextExpanded, setVoiceContextExpanded] = useTranscriptDisclosure(`voice:${props.message.id}`);
  const [monitorDetailsOpen, setMonitorDetailsOpen] = useState(false);
  const monitorOrigin = props.message.origin?.subAgent;
  const prAutomationOrigin = props.message.origin?.prAutomation;
  const reviewAutoFixOrigin = props.message.origin?.reviewAutoFix;
  const [loadedMonitor, setLoadedMonitor] = useState<ThreadSubAgentSummary>();
  const [monitorError, setMonitorError] = useState<string>();
  const monitorRequestVersion = useRef(0);
  useEffect(() => {
    monitorRequestVersion.current += 1;
    setLoadedMonitor(undefined);
    setMonitorDetailsOpen(false);
    setMonitorError(undefined);
    return () => { monitorRequestVersion.current += 1; };
  }, [props.parentThreadId, props.parentThreadBackend, props.message.id, props.threadLinkSource?.instanceId]);
  const monitorSubAgent = useMemo(
    () => loadedMonitor?.monitorId === monitorOrigin?.monitorId ? loadedMonitor : props.subAgents?.find(
      (subAgent) => subAgent.monitorId === monitorOrigin?.monitorId,
    ),
    [monitorOrigin?.monitorId, props.subAgents, loadedMonitor],
  );

  // Several waiting messages that reached the model as this one input: one
  // bubble, and a section per sender with that sender's own provenance.
  const deliveryMembers = useMemo(
    () => props.message.role === "user" && props.message.origin?.deliveredMessages
      ? splitCombinedDelivery<AppServerThreadMessagePart>(
          props.message.parts && props.message.parts.length > 0
            ? props.message.parts
            : props.message.text ? [{ type: "text", text: props.message.text }] : [],
          props.message.origin.deliveredMessages,
          (part) => part.type === "text" ? part.text : undefined,
          (text) => ({ type: "text", text }),
        )
      : undefined,
    [props.message.origin?.deliveredMessages, props.message.parts, props.message.role, props.message.text],
  );

  const onRewind = props.onRewind;
  const rewind: MessageRewindControl | undefined = onRewind
    ? {
        disabledReason: props.rewindDisabledReason,
        open: props.rewindOpen === true,
        onActivate: () => onRewind(props.message),
      }
    : undefined;
  const onForkFromHere = props.onForkFromHere;
  const fork: MessageForkControl | undefined = onForkFromHere
    ? {
        disabledReason: props.forkDisabledReason,
        busy: props.forkBusy === true,
        onActivate: () => onForkFromHere(props.message),
      }
    : undefined;

  // Your side of the transcript: time, rewind and copy sit in a row under the
  // bubble instead of in its header.
  const onYourSide = props.message.role === "user" && !props.insideCombinedDelivery;
  // An answer shows no label. Its copy and time sit in a row under its last
  // line, clear of the controls a table, code block or quote keeps at its top
  // corner.
  const plainAnswer = props.message.role === "assistant" && !props.message.origin;
  const segmentReveal = useSegmentReveal();

  if (origin?.systemReason === "stack-notice" && origin.stackNotice) {
    return <StackNoticeCard notice={origin.stackNotice} />;
  }

  if (deliveryMembers) {
    return renderCombinedDelivery({
      members: deliveryMembers,
      props,
      rewind,
      text: combinedDeliveryCopyText(deliveryMembers),
      threadLinks,
    });
  }

  if (voiceRequest) {
    const parts = stripParts.map((part) => part.type === "text"
      ? { ...part, text: voiceRequest.request }
      : part);
    return (
      <article className={`transcript-message ${messageToneClass(props.message)}`}>
        {renderMessageHeader({
          continuation: false,
          desktopApi: props.desktopApi,
          message: props.message,
          side: onYourSide ? "user" : undefined,
          label: "Voice request",
          rewind,
          sourceThreadLink,
          threadLinks,
          text: messageCopyText,
        })}
        <div className="transcript-message__text">
          {groupMessageParts(parts).map((segment, index) => renderMessageSegment({
            segment,
            index,
            applications: props.applications,
            desktopApi: props.desktopApi,
            directoryPaths: props.directoryPaths,
            fileViewerContext: props.fileViewerContext,
            imageParts,
            onOpenImage: props.onOpenImage,
            skills: props.skills,
            threadLinkSource: props.threadLinkSource,
          }))}
        </div>
        {voiceRequest.context ? (
          <div className="transcript-voice-context">
            <button
              type="button"
              className="transcript-voice-context__toggle"
              aria-expanded={voiceContextExpanded}
              onClick={() => setVoiceContextExpanded((current) => !current)}
            >
              <span className="transcript-work-phase-group__chevron" aria-hidden="true" />
              Voice context
            </button>
            {voiceContextExpanded ? (
              <p className="transcript-voice-context__text">{voiceRequest.context}</p>
            ) : null}
          </div>
        ) : null}
      </article>
    );
  }

  const renderCollapsedSystemMessage = (params: {
    chip?: { alert?: boolean; label: string; tone: RailChipTone };
    preview?: { label: string; text: string };
    sourceThreadLink?: ResolvedThreadLink;
    summary: string;
    summaryIsQuote?: boolean;
    resourceChip?: ReactNode;
    threadTitle?: string;
  }) => (
    <article
      className="transcript-message transcript-message--injected transcript-message--monitor-result"
    >
      {renderMessageHeader({
        continuation: false,
        desktopApi: props.desktopApi,
        message: props.message,
        side: onYourSide ? "user" : undefined,
        sourceThreadLink: params.sourceThreadLink,
        threadLinks,
        threadTitle: params.threadTitle,
        text: messageCopyText,
      })}
      <div className="transcript-monitor-result__summary">
        <button
          type="button"
          className={[
            "transcript-monitor-result__toggle",
            params.summaryIsQuote ? "transcript-monitor-result__toggle--quote" : undefined,
          ].filter(Boolean).join(" ")}
          aria-expanded={monitorExpanded}
          onClick={() => setMonitorExpanded((current) => !current)}
        >
          <span
            aria-hidden="true"
            className="transcript-monitor-result__chevron"
          />
          <span className="transcript-monitor-result__label">{params.summary}</span>
        </button>
        {params.resourceChip}
        {params.chip ? (
          <RailStatusChip alert={params.chip.alert} tone={params.chip.tone}>
            {params.chip.label}
          </RailStatusChip>
        ) : null}
      </div>
      {params.preview && !monitorExpanded ? (
        <p className="transcript-monitor-result__preview">
          <span className="transcript-monitor-result__preview-label">
            {params.preview.label}
          </span>{" "}
          {params.preview.text}
        </p>
      ) : null}
      {monitorExpanded ? (
        <div className="transcript-monitor-result__content">
          <div className="transcript-message__text">
            {messageSegments.map((segment, index) =>
              renderMessageSegment({
                segment,
                index,
                applications: props.applications,
                desktopApi: props.desktopApi,
                directoryPaths: props.directoryPaths,
                fileViewerContext: props.fileViewerContext,
                imageParts,
                onOpenImage: props.onOpenImage,
                skills: props.skills,
                threadLinkSource: props.threadLinkSource,
              }),
            )}
          </div>
        </div>
      ) : null}
    </article>
  );

  if (dependencyPrompt) {
    const failed = "outcome" in dependencyPrompt && dependencyPrompt.outcome === "failure";
    return renderCollapsedSystemMessage({
      chip: "outcome" in dependencyPrompt
        ? failed
          ? { alert: true, label: "Failed", tone: "error" }
          : { label: "Met", tone: "ok" }
        : undefined,
      preview: "plan" in dependencyPrompt && dependencyPrompt.plan
        ? { label: failed ? "Not started:" : "Next:", text: dependencyPrompt.plan }
        : undefined,
      sourceThreadLink,
      summary: dependencyPrompt.resourceCheckout ? failed ? "Checkout verification failed" : "Checkout granted" : dependencyPrompt.summary,
      resourceChip: dependencyPrompt.resourceCheckout ? <TranscriptResourceChip
        threadId={props.parentThreadId}
        backend={props.parentThreadBackend}
        ownerLabel={props.threadLinkSource?.instanceLabel ?? props.threadLinkSource?.instanceId ?? readRendererFederationTarget()?.instanceId}
        failed={failed}
        message={props.message}
        checkout={dependencyPrompt.resourceCheckout}
        api={props.threadLinkSource || readRendererFederationTarget() ? undefined : props.desktopApi}
      /> : undefined,
    });
  }

  if (correspondence) {
    const destination = correspondence.destination;
    const attachmentCount = contentParts.filter((part) => part.type !== "text").length;
    return renderCollapsedSystemMessage({
      chip: correspondence.state
        ? CORRESPONDENCE_STATE_CHIPS[correspondence.state]
        : undefined,
      sourceThreadLink: destination ? threadLinks?.resolve(destination) : undefined,
      summary: firstPreviewLine(correspondence.body)
        ?? (attachmentCount === 0
          ? "Empty message"
          : attachmentCount === 1 ? "1 attachment" : `${attachmentCount} attachments`),
      summaryIsQuote: true,
      threadTitle: destination?.title,
    });
  }

  // Auto-fix's prompt is long and PwrAgent wrote it, so it folds like Auto-fix
  // PR's: the line names the review, and the toggle shows the prompt.
  if (
    props.message.origin?.kind === "pwragent"
    && reviewAutoFixOrigin
  ) {
    const count = reviewAutoFixOrigin.findingCount;
    return (
      <article
        className="transcript-message transcript-message--injected transcript-message--monitor-result"
      >
        {renderMessageHeader({
          continuation: false,
          desktopApi: props.desktopApi,
          message: props.message,
          side: onYourSide ? "user" : undefined,
          sourceThreadLink,
          threadLinks,
          text: messageCopyText,
        })}
        <div className="transcript-monitor-result__summary">
          <button
            type="button"
            className="transcript-monitor-result__toggle"
            aria-expanded={monitorExpanded}
            onClick={() => setMonitorExpanded((current) => !current)}
          >
            <span
              aria-hidden="true"
              className="transcript-monitor-result__chevron"
            />
            <span>
              {reviewAutoFixOrigin.title
                ? `Auto-fix started for ${reviewAutoFixOrigin.title}`
                : "Review auto-fix started"}
            </span>
          </button>
          <RailStatusChip tone="neutral">
            {`${count} ${count === 1 ? "finding" : "findings"}`}
          </RailStatusChip>
        </div>
        {monitorExpanded ? (
          <div className="transcript-monitor-result__content">
            <div className="transcript-message__text">
              {messageSegments.map((segment, index) =>
                renderMessageSegment({
                  segment,
                  index,
                  applications: props.applications,
                  desktopApi: props.desktopApi,
                  directoryPaths: props.directoryPaths,
                  fileViewerContext: props.fileViewerContext,
                  imageParts,
                  onOpenImage: props.onOpenImage,
                  skills: props.skills,
                  threadLinkSource: props.threadLinkSource,
                }),
              )}
            </div>
          </div>
        ) : null}
      </article>
    );
  }

  if (
    props.message.origin?.kind === "pwragent"
    && prAutomationOrigin
  ) {
    const outcomeTone: RailChipTone = prAutomationOrigin.kind === "watch"
      ? prAutomationOrigin.outcome === "success" ? "ok"
        : prAutomationOrigin.outcome === "merged" ? "merged"
        : prAutomationOrigin.outcome === "closed" ? "neutral"
        : "error"
      : "error";
    return (
      <article
        className="transcript-message transcript-message--injected transcript-message--monitor-result transcript-message--pr-automation"
      >
        {renderMessageHeader({
          continuation: false,
          desktopApi: props.desktopApi,
          message: props.message,
          side: onYourSide ? "user" : undefined,
          sourceThreadLink,
          threadLinks,
          text: messageCopyText,
        })}
        <div className="transcript-monitor-result__summary">
          <button
            type="button"
            className="transcript-monitor-result__toggle"
            aria-expanded={monitorExpanded}
            onClick={() => setMonitorExpanded((current) => !current)}
          >
            <span
              aria-hidden="true"
              className="transcript-monitor-result__chevron"
            />
            <span>
              {prAutomationOrigin.kind === "auto-fix"
                ? "Auto-fix PR started"
                : "PR watch completed"}
            </span>
          </button>
          {prAutomationOrigin.kind === "auto-fix"
            && prAutomationOrigin.eventKinds?.includes("ci-failure")
            && prAutomationOrigin.failedCheckUrl ? (
              <a
                className="transcript-monitor-result__run-link"
                href={prAutomationOrigin.failedCheckUrl}
                rel="noreferrer"
                target="_blank"
              >
                View failed run
              </a>
            ) : null}
          <RailStatusChip
            alert={outcomeTone === "error"}
            tone={outcomeTone}
          >
            {prAutomationResultLabel(prAutomationOrigin)}
          </RailStatusChip>
        </div>
        {monitorExpanded ? (
          <div className="transcript-monitor-result__content">
            <div className="transcript-message__text">
              {messageSegments.map((segment, index) =>
                renderMessageSegment({
                  segment,
                  index,
                  applications: props.applications,
                  desktopApi: props.desktopApi,
                  directoryPaths: props.directoryPaths,
                  fileViewerContext: props.fileViewerContext,
                  imageParts,
                  onOpenImage: props.onOpenImage,
                  skills: props.skills,
                  threadLinkSource: props.threadLinkSource,
                }),
              )}
            </div>
          </div>
        ) : null}
      </article>
    );
  }

  if (
    props.message.origin?.kind === "sub-agent"
    && monitorOrigin?.kind === "monitor"
  ) {
    const statusTone = subAgentTone(monitorSubAgent?.status ?? monitorOrigin.outcome);
    return (
      <article
        className="transcript-message transcript-message--injected transcript-message--monitor-result"
      >
        {renderMessageHeader({
          continuation: false,
          desktopApi: props.desktopApi,
          message: props.message,
          side: onYourSide ? "user" : undefined,
          sourceThreadLink,
          threadLinks,
          text: messageCopyText,
        })}
        <div className="transcript-monitor-result__summary">
          <button
            type="button"
            className="transcript-monitor-result__toggle"
            aria-expanded={monitorExpanded}
            onClick={() => setMonitorExpanded((current) => !current)}
          >
            <span
              aria-hidden="true"
              className="transcript-monitor-result__chevron"
            />
            <span>Monitor sub-agent completed</span>
          </button>
          <RailStatusChip
            alert={statusTone === "error"}
            tone={statusTone}
          >
            {monitorOutcomeLabel(monitorOrigin.outcome)}
          </RailStatusChip>
          {monitorSubAgent || (props.desktopApi?.readThread && monitorOrigin.monitorId) ? (
            <button
              type="button"
              className="button button--ghost transcript-monitor-result__details"
              onClick={async () => {
                if (monitorSubAgent) { setMonitorDetailsOpen(true); return; }
                const requestVersion = ++monitorRequestVersion.current;
                try {
                  const backend = props.parentThreadBackend ?? props.threadLinkSource?.backend;
                  if (!backend) throw new Error("The parent thread backend is unavailable.");
                  const response = await props.desktopApi!.readThread!({
                    backend,
                    threadId: props.parentThreadId,
                    federationTarget: props.threadLinkSource ? { scope: "remote", instanceId: props.threadLinkSource.instanceId } : readRendererFederationTarget(),
                    display: { resource: "subagent", monitorId: monitorOrigin.monitorId }, includeTurns: false, viewOnly: true,
                  });
                  if (requestVersion !== monitorRequestVersion.current) return;
                  if (!response.display?.subAgent) throw new Error("Sub-agent details are unavailable.");
                  setLoadedMonitor(response.display.subAgent); setMonitorError(undefined); setMonitorDetailsOpen(true);
                } catch (error) { if (requestVersion === monitorRequestVersion.current) setMonitorError(error instanceof Error ? error.message : String(error)); }
              }}
            >
              Details
            </button>
          ) : null}
        </div>
        {monitorExpanded ? (
          <div className="transcript-monitor-result__content">
            <div className="transcript-message__text">
              {messageSegments.map((segment, index) =>
                renderMessageSegment({
                  segment,
                  index,
                  applications: props.applications,
                  desktopApi: props.desktopApi,
                  directoryPaths: props.directoryPaths,
                  fileViewerContext: props.fileViewerContext,
                  imageParts,
                  onOpenImage: props.onOpenImage,
                  skills: props.skills,
                  threadLinkSource: props.threadLinkSource,
                }),
              )}
            </div>
          </div>
        ) : null}
        {monitorError ? <p className="context-empty" role="alert">{monitorError}</p> : null}
        {monitorDetailsOpen && monitorSubAgent ? (
          <SubAgentDetailsModal
            defaultBackend={
              monitorSubAgent.backend
              ?? props.message.origin.sourceThread?.backend
              ?? "codex"
            }
            federationTarget={
              props.threadLinkSource
                ? {
                    scope: "remote",
                    instanceId: props.threadLinkSource.instanceId,
                  }
                : readRendererFederationTarget()
            }
            parentThreadId={props.parentThreadId}
            subAgent={monitorSubAgent}
            onClose={() => setMonitorDetailsOpen(false)}
          />
        ) : null}
      </article>
    );
  }

  const asyncQuestions = asyncQuestionsOfEntry(props.message);
  if (asyncQuestions) {
    // Codex also writes the questions into the message text. The card shows
    // them once, with the controls to answer.
    const messageId = props.message.id;
    const onDismissedChange = props.onAsyncQuestionsDismissedChange;
    return (
      <article
        className={`transcript-message ${messageToneClass(props.message)}`}
      >
        {renderMessageHeader({
          continuation: false,
          desktopApi: props.desktopApi,
          message: props.message,
          roleHidden: plainAnswer,
          sourceThreadLink,
          threadLinks,
          text: messageCopyText,
        })}
        <AsyncQuestionCard
          messageId={messageId}
          questions={asyncQuestions}
          replies={props.asyncQuestionReplies}
          sentAnswers={props.asyncQuestionSentAnswers}
          dismissed={props.asyncQuestionsDismissed}
          onAnswer={props.onAnswerAsyncQuestions}
          onDismissedChange={onDismissedChange
            ? (dismissed) => onDismissedChange(messageId, dismissed)
            : undefined}
          renderTitle={(title) => (
            <ThreadMarkdown
              applications={props.applications}
              className="transcript-message__text-block"
              desktopApi={props.desktopApi}
              directoryPaths={props.directoryPaths}
              fileViewerContext={props.fileViewerContext}
              skills={props.skills}
              text={title}
              threadLinkSource={props.threadLinkSource}
            />
          )}
        />
        {plainAnswer
          ? renderAnswerActions({
              desktopApi: props.desktopApi,
              fork,
              message: props.message,
              text: messageCopyText,
            })
          : null}
      </article>
    );
  }

  if (questionReplies) {
    return (
      <article
        className={`transcript-message ${messageToneClass(props.message)}`}
      >
        {renderMessageHeader({
          continuation: false,
          desktopApi: props.desktopApi,
          message: props.message,
          side: onYourSide ? "user" : undefined,
          sourceThreadLink,
          threadLinks,
          text: messageCopyText,
        })}
        <div className="transcript-message__text transcript-question-replies">
          {questionReplies.map((reply, index) => (
            <div
              className="transcript-question-replies__item"
              key={`${reply.questionItemId}:${index}`}
            >
              <p className="transcript-question-replies__question">{reply.question}</p>
              <p className="transcript-question-replies__answer">{reply.answer}</p>
            </div>
          ))}
        </div>
      </article>
    );
  }

  if (messageSegments.length === 0) {
    return (
      <article
        className={`transcript-message ${messageToneClass(props.message)}`}
      >
        {renderMessageHeader({
          continuation: false,
          desktopApi: props.desktopApi,
          message: props.message,
          roleHidden: plainAnswer,
          side: onYourSide ? "user" : undefined,
          rewind,
          sourceThreadLink,
          threadLinks,
          text: messageCopyText,
        })}
        {plainAnswer
          ? renderAnswerActions({
              desktopApi: props.desktopApi,
              fork,
              message: props.message,
              text: messageCopyText,
            })
          : null}
      </article>
    );
  }

  // Every user-role message, whatever its origin (a handoff, a messaging
  // platform, another agent), shows its images as one gallery above its text,
  // on the same edge as the bubble. Inside a combined delivery each member is
  // a flat section of one bubble, so its images stay inline with its text.
  const detachUserMedia =
    props.message.role === "user"
    && !props.insideCombinedDelivery
    && stripImageParts.length > 0;

  if (detachUserMedia) {
    const injected = Boolean(props.message.origin);
    const toneClass = messageToneClass(props.message);
    const nonImageSegments = messageSegments.filter(
      (segment) =>
        segment.type !== "images"
        && !(segment.type === "text" && segment.part.text.trim() === ""),
    );

    if (nonImageSegments.length === 0) {
      return (
        <article
          className={[
            "transcript-message",
            "transcript-message--user-media-only",
            injected ? "transcript-message--user-media-only-injected" : undefined,
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {injected || rewind || props.message.createdAt
            ? renderMessageHeader({
                continuation: false,
                desktopApi: props.desktopApi,
                message: props.message,
                side: "user",
                rewind,
                sourceThreadLink,
                threadLinks,
                text: "",
              })
            : null}
          <TranscriptImageGrid
            align="end"
            desktopApi={props.desktopApi}
            images={stripImageParts}
            onOpenImage={props.onOpenImage}
          />
        </article>
      );
    }

    return (
      <div
        className={[
          "transcript-user-turn",
          injected ? "transcript-user-turn--injected" : undefined,
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <div className="transcript-user-turn__media">
          <TranscriptImageGrid
            align="end"
            desktopApi={props.desktopApi}
            images={stripImageParts}
            onOpenImage={props.onOpenImage}
          />
        </div>
        {nonImageSegments.map((segment, index) => (
          <article
            className={[
              "transcript-message",
              toneClass,
              segment.type === "table" ? "transcript-message--table" : undefined,
              segment.type === "table" && segment.wide
                ? "transcript-message--table-wide"
                : undefined,
              index > 0 ? "transcript-message--continuation" : undefined,
            ]
              .filter(Boolean)
              .join(" ")}
            key={`${props.message.id}:${index}`}
            {...(nonImageSegments.length > 1
              ? segmentReveal(index, index === nonImageSegments.length - 1)
              : undefined)}
          >
            {renderMessageHeader({
              continuation: index > 0,
              desktopApi: props.desktopApi,
              message: props.message,
              side: "user",
              rewind,
              sourceThreadLink,
              threadLinks,
              text: messageCopyText,
              controlsHere: nonImageSegments.length === 1,
            })}
            <div className="transcript-message__text">
              {renderMessageSegment({
                segment,
                index,
                applications: props.applications,
                desktopApi: props.desktopApi,
                directoryPaths: props.directoryPaths,
                fileViewerContext: props.fileViewerContext,
                imageAlign: "end",
                imageParts,
                onOpenImage: props.onOpenImage,
                skills: props.skills,
                threadLinkSource: props.threadLinkSource,
              })}
            </div>
            {nonImageSegments.length > 1 && index === nonImageSegments.length - 1
              ? renderOutsideControls({
                  desktopApi: props.desktopApi,
                  message: props.message,
                  rewind,
                  text: messageCopyText,
                })
              : null}
          </article>
        ))}
      </div>
    );
  }

  const lastIndex = messageSegments.length - 1;
  // A message on your side split around a wide table keeps its time, rewind
  // and copy under its last segment, as an answer keeps its row.
  const splitControls = onYourSide && lastIndex > 0;
  // Bottom-of-message PR artifact preview shelf: completed assistant messages
  // only, never during streaming and never in remote Federation viewer windows.
  const showArtifactShelf =
    props.message.role === "assistant"
    && !props.isPendingStream
    && !assistantTextStream(props.message)
    && props.message.phase !== "partial"
    && !isFederationViewerWindow();

  return (
    <>
      {messageSegments.map((segment, index) => {
        const text = (
          <div className="transcript-message__text">
            {renderMessageSegment({
              stream,
              message: props.message,
              streaming,
              segment,
              index,
              applications: props.applications,
              desktopApi: props.desktopApi,
              directoryPaths: props.directoryPaths,
              fileViewerContext: props.fileViewerContext,
              imageAlign: onYourSide ? "end" : "start",
              imageParts,
              onOpenImage: props.onOpenImage,
              skills: props.skills,
              threadLinkSource: props.threadLinkSource,
            })}
          </div>
        );
        return (
          <article
            className={[
              "transcript-message",
              messageToneClass(props.message),
              segment.type === "table" ? "transcript-message--table" : undefined,
              segment.type === "table" && segment.wide
                ? "transcript-message--table-wide"
                : undefined,
              index > 0 ? "transcript-message--continuation" : undefined,
              index === 0 && plainAnswer ? "transcript-message--quiet-header" : undefined,
            ]
              .filter(Boolean)
              .join(" ")}
            key={`${props.message.id}:${index}`}
            {...((plainAnswer || onYourSide) && lastIndex > 0
              ? segmentReveal(index, index === lastIndex)
              : undefined)}
          >
            {renderMessageHeader({
              continuation: index > 0,
              desktopApi: props.desktopApi,
              message: props.message,
              rewind,
              roleHidden: plainAnswer,
              side: onYourSide ? "user" : undefined,
              sourceThreadLink,
              threadLinks,
              text: messageCopyText,
              controlsHere: !splitControls,
            })}
            {text}
            {index === lastIndex && showArtifactShelf ? (
              <ArtifactPreviewShelf />
            ) : null}
            {index === lastIndex && splitControls
              ? renderOutsideControls({
                  desktopApi: props.desktopApi,
                  message: props.message,
                  rewind,
                  text: messageCopyText,
                })
              : null}
            {index === lastIndex && plainAnswer
              ? renderAnswerActions({
                  desktopApi: props.desktopApi,
                  fork,
                  message: props.message,
                  text: messageCopyText,
                })
              : null}
          </article>
        );
      })}
    </>
  );
}

TranscriptMessage.displayName = "TranscriptMessage";

/**
 * A message split around a wide table draws one article per segment, and
 * only the last carries the action row (an answer's copy and time, or your
 * time, rewind and copy). While any segment is hovered or focused, the last
 * one gets `data-segment-active`, so the row shows from every segment, in
 * the main list and inside a work group alike. It is a DOM attribute rather
 * than state: hovering must not re-render the message's Markdown. A segment
 * that unmounts while hovered sends no leave, so its ref callback clears it.
 */
function useSegmentReveal() {
  const lastSegment = useRef<HTMLElement | null>(null);
  const active = useRef(new Set<string>());
  return useMemo(() => {
    const sync = () => {
      const last = lastSegment.current;
      if (!last) return;
      if (active.current.size > 0) {
        last.dataset.segmentActive = "true";
      } else {
        delete last.dataset.segmentActive;
      }
    };
    const set = (key: string, on: boolean) => {
      if (on) active.current.add(key);
      else active.current.delete(key);
      sync();
    };
    return (index: number, isLast: boolean) => ({
      ref: (element: HTMLElement | null) => {
        if (isLast) {
          if (!element) delete lastSegment.current?.dataset.segmentActive;
          lastSegment.current = element;
        }
        if (!element) {
          active.current.delete(`hover:${index}`);
          active.current.delete(`focus:${index}`);
        }
        sync();
      },
      onPointerEnter: () => set(`hover:${index}`, true),
      onPointerLeave: () => set(`hover:${index}`, false),
      onFocus: () => set(`focus:${index}`, true),
      onBlur: (event: FocusEvent<HTMLElement>) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next))) {
          set(`focus:${index}`, false);
        }
      },
    });
  }, []);
}

export type MessagePartSegment =
  | { type: "visualization"; reference: VisualizationReference }
  | { type: "linear"; layout: LinearPasteLayout }
  | { type: "text"; part: AppServerThreadTextPart }
  | { type: "table"; text: string; wide: boolean }
  | { type: "files"; parts: AppServerThreadFilePart[]; startIndex: number }
  | { type: "images"; parts: AppServerThreadImagePart[]; startIndex: number };

function groupMessageParts(parts: AppServerThreadMessagePart[]): MessagePartSegment[] {
  const segments: MessagePartSegment[] = [];

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part.type === "image") {
      const existingSegment = segments[segments.length - 1];
      if (existingSegment?.type === "images") {
        existingSegment.parts.push(part);
        continue;
      }

      segments.push({
        type: "images",
        parts: [part],
        startIndex: index
      });
      continue;
    }
    if (part.type === "file") {
      const existingSegment = segments[segments.length - 1];
      if (existingSegment?.type === "files") {
        existingSegment.parts.push(part);
        continue;
      }

      segments.push({
        type: "files",
        parts: [part],
        startIndex: index
      });
      continue;
    }

    segments.push({
      type: "text",
      part
    });
  }

  return segments;
}

function splitMarkdownTableSegment(
  segment: MessagePartSegment, visualizations: boolean, streaming: boolean, stream?: AssistantTextStream,
): MessagePartSegment[] {
  if (segment.type !== "text") {
    return [segment];
  }

  // Messages only: the file viewer and Changelog render a document as GFM
  // would, so a pipe table without a delimiter row stays text there.
  const text = inferPipeTables(segment.part.text);
  const lines = text.split("\n");
  const placements = visualizations ? visualizationLines(text, lines, streaming, stream) : undefined;
  const blocks = splitMarkdownTableBlocksFromLines(lines, placements);
  if (blocks.length === 1 && blocks[0]?.type === "text") {
    return text === segment.part.text
      ? [segment]
      : [{ type: "text", part: { ...segment.part, text } }];
  }

  const references = text.includes("]:") && (placements?.size || blocks.some((block) => block.type === "table" && block.wide))
    ? markdownReferenceDefinitionsByUse(text)
    : undefined;
  const segments: MessagePartSegment[] = [];
  let pendingTextBlocks: MarkdownBlock[] = [];
  let firstLine = 1;
  const flushPendingText = (lastLine: number): void => {
    // Keep definitions with the paragraphs and narrow tables that use them.
    // Definitions alone need no segment after a wide table is split out.
    if (pendingTextBlocks.every((block) => block.onlyReferenceDefinitions)) {
      pendingTextBlocks = [];
      return;
    }
    const body = pendingTextBlocks.map((block) => block.text).join("\n\n");
    segments.push({
      type: "text",
      part: { type: "text", text: withMarkdownReferenceDefinitions(body, references, firstLine, lastLine) },
    });
    pendingTextBlocks = [];
  };

  for (const block of blocks) {
    if (block.type === "visualization") {
      flushPendingText(block.line - 1);
      segments.push({ type: "visualization", reference: block.reference });
      firstLine = block.line + 1;
      continue;
    }
    if (block.type === "table" && block.wide) {
      flushPendingText(block.firstLine - 1);
      segments.push({
        type: "table",
        text: withMarkdownReferenceDefinitions(block.text, references, block.firstLine, block.lastLine),
        wide: true,
      });
      firstLine = block.lastLine + 1;
      continue;
    }

    pendingTextBlocks.push(block);
  }

  flushPendingText(lines.length);
  return segments;
}


const MARKDOWN_FENCE_PATTERN = /^\s{0,3}(```+|~~~+)/;

type MarkdownBlock =
  | { type: "visualization"; reference: VisualizationReference; line: number; text: ""; onlyReferenceDefinitions: false }
  | { type: "text"; text: string; onlyReferenceDefinitions: boolean }
  | { type: "table"; text: string; wide: boolean; onlyReferenceDefinitions: false; firstLine: number; lastLine: number };

export function splitMarkdownTableBlocksFromLines(
  lines: readonly string[],
  placements?: ReadonlyMap<number, VisualizationReference>,
): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let textBuffer: string[] = [];
  let inFence = false;
  let fenceMarker: string | undefined;
  let index = 0;

  const flushText = (): void => {
    const trimmed = trimBlankMarkdownLines(textBuffer);
    textBuffer = [];
    if (trimmed.length > 0) {
      blocks.push({
        type: "text",
        text: trimmed.join("\n"),
        onlyReferenceDefinitions: isOnlyMarkdownReferenceDefinitionLines(trimmed),
      });
    }
  };

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const reference = placements?.get(index);
    if (reference) {
      flushText();
      blocks.push({ type: "visualization", reference, line: index + 1, text: "", onlyReferenceDefinitions: false });
      index += 1;
      continue;
    }
    const fence = line.match(MARKDOWN_FENCE_PATTERN);
    if (fence) {
      const marker = fence[1]?.[0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = undefined;
      }
      textBuffer.push(line);
      index += 1;
      continue;
    }

    if (
      !inFence
      && isMarkdownTableHeaderWithDelimiter(line, lines[index + 1] ?? "")
    ) {
      const tableHeading = splitTrailingTableHeading(textBuffer);
      textBuffer = tableHeading.remainingLines;
      flushText();
      const headerCellsCount = splitTableCells(line).length;
      const delimiterLine = lines[index + 1] ?? "";
      const tableLines = [
        ...tableHeading.headingLines,
        line,
        delimiterLine,
      ];
      let longestRowLength = line.length;
      index += 2;
      while (index < lines.length && !placements?.has(index) && isMarkdownTableRow(lines[index] ?? "")) {
        const rowLine = lines[index] ?? "";
        tableLines.push(rowLine);
        if (rowLine.length > longestRowLength) {
          longestRowLength = rowLine.length;
        }
        index += 1;
      }
      blocks.push({
        type: "table",
        text: tableLines.join("\n"),
        firstLine: index - tableLines.length + 1,
        lastLine: index,
        wide: headerCellsCount >= 4 || longestRowLength > 140,
        onlyReferenceDefinitions: false,
      });
      continue;
    }

    textBuffer.push(line);
    index += 1;
  }

  flushText();
  return blocks;
}

function splitTrailingTableHeading(lines: string[]): {
  headingLines: string[];
  remainingLines: string[];
} {
  let headingIndex = lines.length - 1;
  while (
    headingIndex >= 0
    && (
      lines[headingIndex]?.trim() === ""
      || isMarkdownThematicBreak(lines[headingIndex] ?? "")
    )
  ) {
    headingIndex -= 1;
  }

  if (!isMarkdownAtxHeading(lines[headingIndex] ?? "")) {
    return { headingLines: [], remainingLines: lines };
  }

  return {
    headingLines: lines.slice(headingIndex),
    remainingLines: lines.slice(0, headingIndex),
  };
}

function isMarkdownAtxHeading(line: string): boolean {
  return /^\s{0,3}#{1,6}(?:\s+|$)/.test(line);
}

function isMarkdownThematicBreak(line: string): boolean {
  return /^\s{0,3}(?:(?:\*\s*){3,}|(?:_\s*){3,}|(?:-\s*){3,})$/.test(line);
}

function isMarkdownTableHeaderWithDelimiter(
  headerLine: string,
  delimiterLine: string,
): boolean {
  const headerTrimmed = headerLine.trim();
  const delimiterTrimmed = delimiterLine.trim();
  if (!headerTrimmed.includes("|") || !delimiterTrimmed.includes("|")) {
    return false;
  }
  const headerCells = splitTableCells(headerTrimmed);
  const delimiterCells = splitTableCells(delimiterTrimmed);
  return (
    headerCells.length >= 2
    && delimiterCells.length === headerCells.length
    && delimiterCells.every((cell) => /^:?-+:?$/.test(cell))
  );
}

function isMarkdownTableRow(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed !== ""
    && trimmed.includes("|")
    && splitTableCells(trimmed).length >= 2
  );
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const cells: string[] = [];
  let current = "";
  let index = 0;
  let leadingPipe = false;
  let trailingPipe = false;

  while (index < trimmed.length) {
    const char = trimmed[index];
    if (char === "\\" && index + 1 < trimmed.length) {
      current += trimmed.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (char === "|") {
      if (index === 0) {
        leadingPipe = true;
      } else {
        cells.push(current.trim());
      }
      current = "";
      trailingPipe = index === trimmed.length - 1;
      index += 1;
      continue;
    }
    current += char;
    trailingPipe = false;
    index += 1;
  }

  if (!trailingPipe || (!leadingPipe && cells.length === 0)) {
    cells.push(current.trim());
  }

  return cells;
}

function trimBlankMarkdownLines(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]?.trim() === "") {
    start += 1;
  }
  while (end > start && lines[end - 1]?.trim() === "") {
    end -= 1;
  }

  return lines.slice(start, end);
}

const MARKDOWN_REF_DEF_PATTERN = /^\s{0,3}\[[^\]]+\]:\s+\S/;

// Resolve references in the original document. A definition can follow a
// wide table, and a code example that looks like one must never win.
function markdownReferenceDefinitionsByUse(text: string): Map<number, string[]> {
  const tree = fromMarkdown(text);
  const definitions = new Map<string, string>();
  visit(tree, "definition", (node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, text.slice(start, end));
    }
  });
  const byLine = new Map<number, string[]>();
  visit(tree, (node) => {
    if (node.type !== "imageReference" && node.type !== "linkReference") return;
    const line = node.position?.start.line;
    const definition = definitions.get(node.identifier);
    if (!line || !definition) return;
    const uses = byLine.get(line) ?? [];
    uses.push(definition);
    byLine.set(line, uses);
  });
  return byLine;
}

function withMarkdownReferenceDefinitions(
  text: string,
  references: Map<number, string[]> | undefined,
  firstLine: number,
  lastLine: number,
): string {
  if (!references?.size) return text;
  const definitions = new Set<string>();
  for (let line = firstLine; line <= lastLine; line += 1) {
    for (const definition of references.get(line) ?? []) definitions.add(definition);
  }
  // Prepend only the definitions this segment uses so the document's first
  // definition still wins over a later one in the segment itself.
  return definitions.size ? `${[...definitions].join("\n")}\n\n${text}` : text;
}

function isOnlyMarkdownReferenceDefinitionLines(lines: readonly string[]): boolean {
  let sawMeaningful = false;
  for (const line of lines) {
    if (line.trim() === "") {
      continue;
    }
    sawMeaningful = true;
    if (!MARKDOWN_REF_DEF_PATTERN.test(line)) {
      return false;
    }
  }
  return sawMeaningful;
}

function renderMessageSegment(params: {
  message?: AppServerThreadMessageEntry;
  streaming?: boolean;
  stream?: AssistantTextStream;
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "openPath"
    | "readMarkdownFile"
    | "openTranscriptPdf"
    | "readTranscriptAudio"
    | "readTranscriptPdf"
    | "renderTranscriptPdfCover"
  >;
  directoryPaths?: readonly string[];
  fileViewerContext?: MarkdownFileViewerContext;
  imageAlign?: "start" | "end";
  imageParts?: AppServerThreadImagePart[];
  segment: MessagePartSegment;
  index: number;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
  skills: AppServerSkillSummary[];
  threadLinkSource?: ThreadLinkSource;
}): ReactNode {
  if (params.segment.type === "visualization") {
    return (
      <InlineVisualization
        reference={params.segment.reference}
        messageId={params.message?.id}
        turnId={params.message?.turn?.id}
        streaming={params.streaming}
        context={params.fileViewerContext}
        reader={params.desktopApi?.readMarkdownFile}
      />
    );
  }
  if (params.segment.type === "images") {
    const imageSegment = params.segment;

    return (
      <TranscriptImageGrid
        key={`images:${params.index}`}
        align={params.imageAlign ?? "start"}
        desktopApi={params.desktopApi}
        images={imageSegment.parts}
        startNumber={imageSegment.startIndex + 1}
        onOpenImage={params.onOpenImage}
      />
    );
  }

  if (params.segment.type === "files") {
    const fileSegment = params.segment;
    return (
      <div key={`files:${params.index}`} className="transcript-message__file-list">
        {fileSegment.parts.map((filePart, fileIndex) => (
          <TranscriptFileAttachment
            key={`file:${fileSegment.startIndex + fileIndex}`}
            desktopApi={params.desktopApi}
            filePart={filePart}
            fileViewerContext={params.fileViewerContext}
          />
        ))}
      </div>
    );
  }

  const renderMarkdown = (text: string, key: string): ReactNode => (
    <ThreadMarkdown
      key={key}
      applications={params.applications}
      className="transcript-message__text-block"
      desktopApi={params.desktopApi}
      directoryPaths={params.directoryPaths}
      fileViewerContext={params.fileViewerContext}
      imageParts={params.imageParts}
      onOpenImage={params.onOpenImage}
      skills={params.skills}
      text={text}
      stream={params.stream}
      threadLinkSource={params.threadLinkSource}
    />
  );
  if (params.segment.type === "linear") {
    return (
      <LinearPasteMessage
        key={`linear:${params.index}`}
        layout={params.segment.layout}
        renderMarkdown={renderMarkdown}
      />
    );
  }
  return renderMarkdown(
    params.segment.type === "table" ? params.segment.text : params.segment.part.text,
    `text:${params.index}`,
  );
}

function renderMessageHeader(params: {
  continuation: boolean;
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  message: AppServerThreadMessageEntry;
  label?: string;
  rewind?: MessageRewindControl;
  /**
   * Keeps the label for screen readers only and draws no header; the caller
   * puts copy and time in the row under the answer (renderAnswerActions).
   */
  roleHidden?: boolean;
  /**
   * "user": the message sits on your side of the transcript. Rewind and copy
   * leave the header for a row under the bubble, shown on hover, so they
   * never set the header's height or alignment.
   */
  side?: "user";
  sourceThreadLink?: ResolvedThreadLink;
  threadLinks: ReturnType<typeof useThreadLinks>;
  /** Thread chip label before the link resolves; defaults to the source thread title. */
  threadTitle?: string;
  /**
   * Your side only: false when the caller puts rewind and copy under a
   * later segment of the same message.
   */
  controlsHere?: boolean;
  text: string;
}): ReactNode {
  // A split-off table segment has no header of its own: its table carries
  // Copy, Pin, and Expand in the toolbar above it.
  if (params.continuation) {
    return null;
  }
  if (params.roleHidden) {
    return (
      <span className="transcript-message__role transcript-message__role--hidden">
        {params.label ?? labelForMessage(params.message)}
      </span>
    );
  }
  const outsideControls = params.side === "user" && params.controlsHere !== false
    ? renderOutsideControls(params)
    : null;
  // A message you typed here needs no label: the bubble says it is yours.
  // Screen readers still hear whose turn it is.
  if (params.side === "user" && !params.message.origin && !params.label) {
    return (
      <>
        <span className="transcript-message__role transcript-message__role--hidden">
          You
        </span>
        {outsideControls}
      </>
    );
  }

  const attributionClassName =
    params.message.origin?.kind === "sub-agent"
    || params.message.origin?.prAutomation
    ? "transcript-message__attribution transcript-message__attribution--stacked"
    : "transcript-message__attribution";
  const sourceThread = params.message.origin?.sourceThread;
  const threadTitle = params.threadTitle ?? sourceThread?.title;
  // Peer-asserted, and thread reads skip the live parser: check it here.
  const threadTodo = params.message.origin?.kind === "agent"
    ? threadTodoMessageOriginFromUnknown(params.message.origin.threadTodo)
    : undefined;
  const showsSourceThread = Boolean(
    (params.sourceThreadLink && params.threadLinks) || threadTitle,
  );
  // "To-do from" needs a thread after it.
  const roleLabel = params.label
    ?? (threadTodo && !showsSourceThread ? "To-do" : labelForMessage(params.message));
  const rendererFederationTarget = readRendererFederationTarget();
  const sourceInstanceChip =
    sourceThread?.instanceId
    && sourceThread.instanceLabel
    && rendererFederationTarget?.instanceId !== sourceThread.instanceId
      ? (
          <InstanceChip
            icon={sourceThread.celestialIcon}
            instanceId={sourceThread.instanceId}
            label={sourceThread.instanceLabel}
          />
        )
      : null;

  const header = (
    <header className="transcript-message__header">
      <span className={attributionClassName}>
        {threadTodo?.title ? (
          <span
            className="transcript-message__role tooltip-target"
            data-tooltip={`Sent from the to-do “${threadTodo.title}”.`}
          >
            {roleLabel}
          </span>
        ) : (
          <span className="transcript-message__role">
            {roleLabel}
          </span>
        )}
        {params.sourceThreadLink && params.threadLinks ? (
          <ThreadChip
            fallbackLabel={threadTitle}
            link={params.sourceThreadLink}
            onOpen={params.threadLinks.show}
          />
        ) : threadTitle ? (
          <span className="transcript-message__source">
            {threadTitle}
          </span>
        ) : params.message.origin?.prAutomation ? (
          <span className="transcript-message__source">
            {formatPrAutomationSource(params.message.origin.prAutomation)}
          </span>
        ) : null}
        {params.message.origin?.kind === "messaging"
          && params.message.origin.messaging ? (
            <MessagingOriginChip origin={params.message.origin.messaging} />
          ) : null}
        {sourceInstanceChip}
      </span>
      <span className="transcript-message__header-actions">
        {params.side === "user" ? null : renderMessageButtons(params)}
        {params.message.createdAt && params.side !== "user" ? (
          <TranscriptTime className="transcript-message__time" timestamp={params.message.createdAt} />
        ) : null}
      </span>
    </header>
  );
  return outsideControls ? <>{header}{outsideControls}</> : header;
}

function sameMinute(left: number, right: number | undefined): boolean {
  return right !== undefined && Math.floor(left / 60_000) === Math.floor(right / 60_000);
}

/** Rewind and copy, in the order the header has always shown them. */
function renderMessageButtons(params: {
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  rewind?: MessageRewindControl;
  message: AppServerThreadMessageEntry;
  text: string;
}): ReactNode {
  const copy = () => params.message.role === "assistant" ? visualizationCopyText(params.text) : params.text;
  return (
    <>
      {params.rewind ? renderRewindButton(params.rewind) : null}
      {params.text ? (
        <TranscriptCopyButton
          className="transcript-copy-button--message"
          copiedLabel="Copied message"
          desktopApi={params.desktopApi}
          html={() => renderMarkdownToClipboardHtml(copy())}
          label="Copy message"
          text={copy}
        />
      ) : null}
    </>
  );
}

/**
 * Copy and time for an answer, in a row under its last line. While the end
 * of a long answer is out of view, the row pins to the bottom of the
 * transcript, so you can copy the answer from wherever you are reading it.
 */
function renderAnswerActions(params: {
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  fork?: MessageForkControl;
  message: AppServerThreadMessageEntry;
  text: string;
}): ReactNode {
  if (!params.fork && !params.text && !params.message.createdAt) {
    return null;
  }
  return (
    <div className="transcript-message__answer-actions">
      {params.fork ? renderForkButton(params.fork) : null}
      {renderMessageButtons(params)}
      {params.message.createdAt ? (
        <TranscriptTime className="transcript-message__time" timestamp={params.message.createdAt} />
      ) : null}
    </div>
  );
}

/**
 * Time, rewind and copy for a message on your side, in a row under its
 * bubble at the bubble's end edge, as in bb and t3code. The whole row shows
 * on hover or focus (always on touch), like an answer's row.
 */
function renderOutsideControls(params: {
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  message: AppServerThreadMessageEntry;
  rewind?: MessageRewindControl;
  text: string;
}): ReactNode {
  if (!params.rewind && !params.text && !params.message.createdAt) {
    return null;
  }
  return (
    <span className="transcript-message__controls">
      {params.message.createdAt ? (
        <TranscriptTime className="transcript-message__time" timestamp={params.message.createdAt} />
      ) : null}
      {renderMessageButtons(params)}
      {/* A combined delivery is several senders' messages, not one prompt. */}
      {params.message.origin?.deliveredMessages?.length ? null : <SavePromptButton text={params.text} />}
    </span>
  );
}

/** What Copy takes from a delivery: each section's sender, then its text. */
function combinedDeliveryCopyText(members: CombinedDeliveryMember<AppServerThreadMessagePart>[]): string {
  return members.map((member) => {
    const source = member.origin.sourceThread?.title
      ?? (member.origin.prAutomation ? formatPrAutomationSource(member.origin.prAutomation) : undefined);
    const text = member.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    return `${labelForOrigin(member.origin)}${source ? ` · ${source}` : ""}\n${text}`;
  }).join("\n\n");
}

/**
 * One combined delivery. The bubble keeps the delivery's own controls (copy,
 * rewind, time); each sender's section is that sender's message as it would
 * render alone, with its provenance chips, tooltips and summaries.
 */
function renderCombinedDelivery(params: {
  members: CombinedDeliveryMember<AppServerThreadMessagePart>[];
  props: TranscriptMessageProps;
  rewind?: MessageRewindControl;
  text: string;
  threadLinks: ReturnType<typeof useThreadLinks>;
}): ReactNode {
  const { message } = params.props;
  return (
    <article className="transcript-message transcript-message--injected transcript-message--delivery">
      {renderMessageHeader({
        continuation: false,
        desktopApi: params.props.desktopApi,
        // The bubble speaks for the delivery; each section names its sender.
        message: { ...message, origin: undefined },
        side: "user",
        label: `Delivered together · ${params.members.length}`,
        rewind: params.rewind,
        threadLinks: params.threadLinks,
        text: params.text,
      })}
      <div className="transcript-delivery">
        {params.members.map((member, index) => (
          <div className="transcript-delivery__member" key={`${message.id}:delivered:${index}`}>
            <TranscriptMessage
              {...params.props}
              insideCombinedDelivery
              message={{
                ...message,
                id: `${message.id}:delivered:${index}`,
                origin: member.origin,
                parts: member.parts,
                text: member.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
                // A section shows its own time only when it differs from
                // the delivery's, which the bubble's header already shows.
                createdAt: sameMinute(member.receivedAt, message.createdAt)
                  ? undefined
                  : member.receivedAt,
              }}
              onRewind={undefined}
              rewindDisabledReason={undefined}
              rewindOpen={false}
              onForkFromHere={undefined}
              forkDisabledReason={undefined}
              forkBusy={false}
            />
          </div>
        ))}
      </div>
    </article>
  );
}

function renderRewindButton(rewind: MessageRewindControl): ReactNode {
  const label = rewind.disabledReason ?? "Rewind to before this message";
  return (
    <button
      aria-disabled={rewind.disabledReason ? true : undefined}
      aria-expanded={rewind.open}
      aria-haspopup="dialog"
      aria-label={label}
      className={`transcript-copy-button transcript-copy-button--message transcript-rewind-button${
        rewind.disabledReason ? " is-disabled" : ""
      }`}
      title={label}
      type="button"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!rewind.disabledReason) rewind.onActivate();
      }}
    >
      <HistoryIcon size={14} />
    </button>
  );
}

/**
 * Fork from here leads an answer's row, as Rewind leads a prompt's. It keeps
 * Copy's ghost chrome; a reason dims it and becomes its tooltip, so the
 * pointer still finds it and learns why.
 */
function renderForkButton(fork: MessageForkControl): ReactNode {
  const label = fork.busy
    ? "Forking from this reply"
    : fork.disabledReason ?? FORK_FROM_HERE_LABEL;
  return (
    <button
      aria-busy={fork.busy ? true : undefined}
      aria-disabled={fork.disabledReason || fork.busy ? true : undefined}
      aria-label={label}
      className={`transcript-copy-button transcript-copy-button--message transcript-fork-button tooltip-target${
        fork.disabledReason ? " is-disabled" : ""
      }`}
      data-tooltip={fork.busy ? label : fork.disabledReason ?? FORK_FROM_HERE_TOOLTIP}
      type="button"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!fork.disabledReason && !fork.busy) fork.onActivate();
      }}
    >
      <ForkIcon size={14} />
    </button>
  );
}

function MessagingOriginChip(props: {
  origin: NonNullable<AppServerThreadMessageOrigin["messaging"]>;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const Icon = MESSAGING_PLATFORM_ICONS[props.origin.platform];
  const platform = formatMessagingPlatformName(props.origin.platform);
  const surfaceParts = messagingOriginSurfaceParts(props.origin);
  const surface = surfaceParts.join(" / ");
  const actor = formatMessagingOriginActor(props.origin.actor);
  const directMessage = props.origin.surface.kind === "dm";
  const chipSurfaceParts = directMessage
    ? [`DM with ${actor.label}`]
    : surfaceParts;
  const surfaceDetail = directMessage ? `DM with ${actor.detail}` : surface;
  const description = directMessage
    ? `${platform}: ${surfaceDetail}`
    : `${platform}: ${surfaceDetail} · ${actor.detail}`;
  const sourceUrl = safeMessagingSourceUrl(props.origin.sourceUrl);
  const tooltipText = [
    platform,
    surfaceDetail,
    directMessage ? undefined : actor.detail,
    sourceUrl ? `Open in ${platform}` : undefined,
  ].filter(Boolean).join("\n");
  const content = (
    <>
      <span
        aria-hidden="true"
        className="transcript-message__messaging-platform"
      >
        {Icon ? (
          <Icon size={12} />
        ) : (
          <span className="transcript-message__messaging-platform-fallback">
            {props.origin.platform.slice(0, 2)}
          </span>
        )}
      </span>
      <span className="transcript-message__messaging-surface">
        {chipSurfaceParts.map((part, index) => (
          <span
            className="transcript-message__messaging-surface-segment"
            key={`${index}:${part}`}
          >
            {index > 0 ? (
              <span
                aria-hidden="true"
                className="transcript-message__messaging-surface-divider"
              >
                {" / "}
              </span>
            ) : null}
            <span className="transcript-message__messaging-surface-label">
              {part}
            </span>
          </span>
        ))}
      </span>
      {!directMessage ? (
        <>
          <span
            aria-hidden="true"
            className="transcript-message__messaging-separator"
          >
            ·
          </span>
          <span className="transcript-message__messaging-actor">{actor.label}</span>
        </>
      ) : null}
    </>
  );
  const sharedProps = {
    "aria-label": description,
    className: "chip transcript-message__messaging-origin",
    onBlur: tooltip.hide,
    onFocus: (event: FocusEvent<HTMLElement>) =>
      tooltip.show(event.currentTarget, tooltipText),
    onMouseEnter: (event: MouseEvent<HTMLElement>) =>
      tooltip.show(event.currentTarget, tooltipText),
    onMouseLeave: tooltip.hide,
  };

  return (
    <>
      {sourceUrl ? (
        <a
          {...sharedProps}
          href={sourceUrl}
          onClick={tooltip.hide}
          rel="noreferrer"
          target="_blank"
        >
          {content}
        </a>
      ) : (
        <span {...sharedProps} tabIndex={0}>
          {content}
        </span>
      )}
      {tooltip.tooltipNode}
    </>
  );
}

function safeMessagingSourceUrl(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function messagingOriginSurfaceParts(
  origin: NonNullable<AppServerThreadMessageOrigin["messaging"]>,
): string[] {
  const title = origin.surface.title?.trim();
  const parent = origin.surface.parentTitle?.trim();
  const ancestor = origin.surface.ancestorTitle?.trim();

  switch (origin.surface.kind) {
    case "dm":
      return [title || "Direct message"];
    case "topic":
      return messagingSurfaceParts([parent, title], "Topic");
    case "thread":
      return messagingSurfaceParts([
        ancestor,
        parent ? `#${parent}` : undefined,
        title,
      ], "Thread");
    case "channel":
      if (origin.platform === "telegram") {
        return [title || parent || "Group"];
      }
      if (ancestor && parent) {
        return messagingSurfaceParts(
          [ancestor, `#${parent}`, title],
          "Channel",
        );
      }
      return messagingSurfaceParts([
        ancestor || parent,
        title ? `#${title}` : undefined,
      ], "Channel");
  }
}

function messagingSurfaceParts(
  parts: Array<string | undefined>,
  fallback: string,
): string[] {
  const available = parts.filter((part): part is string => Boolean(part));
  return available.length > 0 ? available : [fallback];
}

function formatMessagingOriginActor(
  actor: NonNullable<AppServerThreadMessageOrigin["messaging"]>["actor"],
): { detail: string; label: string } {
  const displayName = actor.displayName?.trim();
  const username = actor.username?.trim().replace(/^@/, "");
  const usernameLabel = username ? `@${username}` : undefined;
  const label =
    displayName
    || usernameLabel
    || actor.phoneNumber?.trim()
    || actor.platformUserId;
  return {
    label,
    detail: displayName && usernameLabel
      ? `${displayName} (${usernameLabel})`
      : label,
  };
}

const CORRESPONDENCE_STATE_CHIPS: Record<
  ThreadCorrespondenceState,
  { alert?: boolean; label: string; tone: RailChipTone }
> = {
  started: { label: "Started", tone: "ok" },
  queued: { label: "Queued", tone: "active" },
  sending: { label: "Outcome unknown", tone: "warning" },
  held: { label: "Held for retry", tone: "warning" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  failed: { alert: true, label: "Failed to send", tone: "error" },
};

/** First non-blank line, without leading Markdown block markers or emphasis. */
function firstPreviewLine(text: string): string | undefined {
  const line = text
    .split("\n")
    .map((candidate) => candidate
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
      .replace(/\*\*|`/g, "")
      .trim())
    .find(Boolean);
  return line || undefined;
}

const stackNoticeVerbs: Record<StackNotice["kind"], string> = {
  restack: "Restacked", sync: "Synced", add_branch: "Added", adopt: "Adopted", remove: "Removed", undo: "Restored",
};

function StackNoticeCard({ notice }: { notice: StackNotice }) {
  const { branch, stack, parent, position, from, to, changedFiles, staleReads, worktree, completion, below } = notice;
  const action = stackNoticeVerbs[notice.kind];
  const heading = completion ? (completion.child ? "Stack layer thread created" : `${action} stack`) : `${action} ${branch}`;
  const files = changedFiles.slice(0, 5);
  const short = (sha: string | null) => sha?.slice(0, 7) ?? "—";
  return (
    <article className="transcript-message transcript-message--injected stack-notice-card">
      <p className="rail-card__title">{heading}</p>
      {stack ? <p className="rail-card__meta">{stack}{position ? ` · Layer ${position[0]} of ${position[1]}` : ""}</p> : null}
      {from || to ? <p className="stack-notice-card__range"><code>{short(from)} → {short(to)}</code>{parent ? ` on ${parent}` : ""}</p> : null}
      {below?.map(({ branch: lower, added, removed }) => <p key={lower} className="rail-card__meta">{lower} · +{added} / −{removed}</p>)}
      {files.length ? <ul>{files.map((file) => <li key={file}><code>{file}</code></li>)}</ul> : null}
      {changedFiles.length > files.length ? <p className="rail-card__meta">{changedFiles.length - files.length} more files changed</p> : null}
      {staleReads?.length ? <p className="rail-card__meta">Previously read files changed</p> : null}
      {worktree?.keptDirty?.length ? <p className="rail-card__meta">Kept local edits in {worktree.keptDirty.length} {worktree.keptDirty.length === 1 ? "file" : "files"}</p> : null}
      {completion?.provisioningAbandoned ? <p className="rail-card__meta">Stopped creating the layer thread</p> : null}
    </article>
  );
}

function messageToneClass(message: AppServerThreadMessageEntry): string {
  return message.origin
    ? "transcript-message--injected"
    : `transcript-message--${message.role}`;
}

function labelForMessage(message: AppServerThreadMessageEntry): string {
  if (message.origin?.systemReason === "thread-correspondence") {
    return "Thread delivery";
  }
  if (message.origin?.systemReason === "stack-notice") {
    return "Stack operation";
  }
  if (message.role === "assistant") {
    return "Assistant";
  }
  return message.origin ? labelForOrigin(message.origin) : "User";
}

function labelForOrigin(origin: AppServerThreadMessageOrigin): string {
  if (origin.kind === "pwragent" && origin.systemReason === "compaction-recovery") {
    return "Compaction recovery";
  }
  if (origin.kind === "pwragent" && origin.systemReason === "auto-compaction") {
    return "PwrAgent System - Auto-compaction";
  }
  if (origin.kind === "pwragent" && origin.systemReason === "app-restart") {
    return "PwrAgent System - Restart";
  }
  if (origin.kind === "pwragent" && origin.systemReason === "thread-handoff") {
    return "PwrAgent System - Handoff";
  }
  if (origin.kind === "pwragent" && origin.systemReason === "dependency-notice") {
    return "PwrAgent System - Continue After";
  }
  if (origin.kind === "pwragent" && origin.systemReason === "monitor-job-suggestion") {
    return "PwrAgent System - Monitor Job Suggestion";
  }
  if (origin.kind === "pwragent" && origin.dependencyId) {
    return "Continue after";
  }
  if (origin.kind === "agent" && threadTodoMessageOriginFromUnknown(origin.threadTodo)) {
    return origin.sourceThread ? "To-do from" : "To-do";
  }
  if (origin.kind === "agent") {
    return origin.sourceThread ? "From thread" : "Agent";
  }
  if (origin.kind === "automation") {
    return "Automation";
  }
  if (origin.kind === "messaging") {
    return "Messaging";
  }
  if (origin.kind === "sub-agent") {
    return origin.subAgent?.kind === "monitor"
      ? "Monitor sub-agent"
      : "Sub-agent";
  }
  return "PwrAgent";
}

function monitorOutcomeLabel(
  outcome: NonNullable<AppServerThreadMessageOrigin["subAgent"]>["outcome"],
): string {
  switch (outcome) {
    case "success":
      return "Success";
    case "failure":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

function formatPrAutomationSource(
  origin: NonNullable<AppServerThreadMessageOrigin["prAutomation"]>,
): string {
  return origin.prTitle
    ? `${origin.prKey} · ${origin.prTitle}`
    : origin.prKey;
}

function prAutomationResultLabel(
  origin: NonNullable<AppServerThreadMessageOrigin["prAutomation"]>,
): string {
  if (origin.kind === "watch") {
    if (origin.outcome === "merged") return "Merged";
    if (origin.outcome === "closed") return "Closed";
    return origin.outcome === "success" ? "Success" : "Failed";
  }
  const eventKinds = origin.eventKinds ?? [];
  if (eventKinds.includes("ci-failure") && eventKinds.includes("merge-conflict")) {
    return "CI failed + conflict";
  }
  if (eventKinds.includes("merge-conflict")) return "Conflict";
  return "CI failed";
}

function buildMessageCopyText(
  message: AppServerThreadMessageEntry,
  parts: AppServerThreadMessagePart[],
  complete: boolean,
): string {
  if (typeof message.text === "string" && message.text.length > 0) {
    return message.role === "assistant"
      ? codexAssistantMarkdown(message.text, { complete })
      : message.text;
  }

  return parts
    .filter((part): part is AppServerThreadTextPart =>
      part.type === "text"
    )
    .map((part) => part.text)
    .join("\n\n");
}

function codexAssistantMarkdownParts(
  parts: AppServerThreadMessagePart[],
  complete: boolean,
): AppServerThreadMessagePart[] {
  return parts.map((part) => {
    if (part.type !== "text") {
      return part;
    }
    const text = codexAssistantMarkdown(part.text, { complete });
    return text === part.text ? part : { ...part, text };
  });
}
