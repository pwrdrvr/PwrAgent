import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import type {
  AppServerBackendKind,
  AppServerPendingRequestNotification,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadImagePart,
  AppServerThreadMessageEntry,
  AppServerThreadPlanEntry,
  AppServerTransientThreadMessageEntry,
  AppServerThreadFileChangeKind,
  AppServerSkillSummary,
  AppServerThreadReplayPagination,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type {
  PendingRequestAction,
  PendingRequestApprovalContext,
  PendingRequestApprovalFileContext,
} from "@pwragent/shared/pending-request-response";
import type {
  NavigationThreadSummary,
  ThreadLaunchedThread,
  ThreadMessagingBindingTransition,
  ThreadPermissionTransition,
  ThreadQuestionnaireActivity,
  ThreadRewindRecord,
  ThreadTurnFailure,
  ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ForgeApprovalRememberOptionId } from "@pwragent/shared/contracts/forge-agent-tools";
import type {
  ThreadTodo,
  ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import { anchorTurnUsageEntries } from "@pwragent/shared/thread-usage-display";
import {
  buildPendingRequestActions,
  buildPendingRequestApprovalContext,
} from "@pwragent/shared/pending-request-response";
import { parseCodexAsyncQuestionReply } from "@pwragent/shared/codex-async-questions";
import { TranscriptPrContextProvider } from "../pr-status/transcript-pr-context";
import { injectMessagingBindingTransitions } from "./messaging-binding-transition-entries";
import { injectPermissionTransitions } from "./permission-transition-entries";
import { injectQuestionnaireActivities } from "./questionnaire-activity-entries";
import {
  injectPreparedLaunchedThreads,
  isLaunchedTodoEntry,
  launchedTodoIdFromEntry,
  prepareLaunchedThreadEntries,
} from "./launched-todo-entries";
import { useEventCallback } from "../../lib/useEventCallback";
import { useThreadLinks } from "../../lib/thread-links";
import { TranscriptLaunchedTodo } from "./TranscriptLaunchedTodo";
import {
  injectRewindMarkers,
  isRewindMarkerEntry,
  REWIND_MARKER_ENTRY_PREFIX,
  undoableRewindId,
} from "./rewind-marker-entries";
import { TranscriptRewindMarker } from "./TranscriptRewindMarker";
import { injectTurnFailures } from "./turn-failure-entries";
import {
  buildWorkPhaseGroupToggleDescriptors,
  isWorkPhaseGroupExpanded,
  toggleWorkPhaseGroupKey,
  workPhaseGroupToggleKey,
  type WorkPhaseGroupToggleDescriptor,
} from "./work-phase-group-expansion";
import { capAtTurnAnswer } from "./turn-answer-placement";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  pendingEntryLinkSource,
  transcriptEntryLinkSource,
  useThreadLinkLocalInstanceId,
  type ThreadLinkSource,
} from "../../lib/thread-links";
import {
  isSidebarResizing,
  subscribeSidebarResizing,
} from "../../lib/sidebar-resize-signal";
import { ThinkingScanner } from "./ThinkingScanner";
import { agentCommandPreview } from "./BackgroundTerminalsView";
import type { AgentCommandsStatus } from "../../lib/useThreadSessionState";
import { PendingQuestionnaire } from "./PendingQuestionnaire";
import { PendingMcpInteraction } from "./PendingMcpInteraction";
import { TranscriptActivity } from "./TranscriptActivity";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { TranscriptMessage } from "./TranscriptMessage";
import { TranscriptPlan } from "./TranscriptPlan";
import { TranscriptReasoning } from "./TranscriptReasoning";
import { TranscriptReview } from "./TranscriptReview";
import { TranscriptWorkPhaseGroup } from "./TranscriptWorkPhaseGroup";
import { createTranscriptReadingAnchor } from "./transcript-reading-anchor";
import {
  installDisclosureAnchor,
  registerTranscriptBottomGlueDetacher,
} from "./transcript-scroll-fit";
import { TranscriptDiff } from "./TranscriptDiff";
import { TranscriptError } from "./TranscriptError";
import type { PendingQuestionnaireState } from "./questionnaire";
import type { McpApprovalPersistence, PendingMcpInteractionState } from "./mcp-elicitation";
import {
  ACTIVE_WORK_GROUP_THRESHOLD_MS,
  buildTranscriptRenderItems,
  type TranscriptRenderItem,
} from "./transcript-render-items";
import { approvalDisplayCommand } from "./approval-display-command";
import { readRendererSequence } from "./live-transcript-activity";
import { usePendingMarkdownPreview } from "./usePendingMarkdownPreview";

type TranscriptViewport = {
  distanceFromBottom: number;
  isGluedToBottom?: boolean;
  scrollTop: number;
};

type TranscriptListProps = {
  prContextThread?: NavigationThreadSummary;
  /**
   * Rewind controls: the prompts a rewind can target, the stable opener, why
   * the control is unavailable right now, and the confirmation to render
   * under the prompt it is open on.
   */
  rewind?: {
    disabledReason?: string;
    messageIds: Pick<ReadonlySet<string>, "has">;
    openMessageId?: string;
    confirmation?: ReactNode;
    onOpen: (message: AppServerThreadMessageEntry) => void;
  };
  /** The thread's rewinds, each drawn as a marker where its turns were. */
  rewinds?: ThreadRewindRecord[];
  /** Completed handoff to-do cards that launched a thread from this thread. */
  launchedTodos?: readonly ThreadTodo[];
  /** Child threads launched from this thread via agent tools (`handoff_task`, `create_instance_thread`). */
  launchedThreads?: readonly ThreadLaunchedThread[];
  onOpenLaunchedTodoThread?: (todo: ThreadTodo) => void;
  /** Undo for the latest rewind, where its provider kept the removed turns. */
  rewindUndo?: {
    busyId?: string;
    disabledReason?: string;
    onUndo: (rewindId: string) => void;
  };
  activeTurnId?: string;
  activeTurnStartedAt?: number;
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "copyRichText"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "openPath"
    | "readMarkdownFile"
    | "onAgentEvent"
    | "readThread"
  > & Partial<Pick<DesktopApi, "approveGuardianDeniedAction">>;
  directoryPaths?: string[];
  entries: AppServerThreadEntry[];
  error?: string;
  expandedActivityIds?: string[];
  /** Opened group ids, plus `<id>:collapsed` for folded default-open groups. */
  expandedWorkPhaseGroupIds?: string[];
  loading: boolean;
  loadingMore: boolean;
  linkedMessageId?: string;
  linkedMessageRequestKey?: number;
  pendingActivityEntry?: AppServerThreadActivityEntry;
  /** MCP status, warning and model-routing rows; one per kind of notice. */
  pendingProtocolActivityEntries?: readonly AppServerThreadActivityEntry[];
  pendingUsageActivityEntry?: AppServerThreadActivityEntry;
  pendingAssistantMessage?: AppServerThreadMessageEntry;
  transientMessage?: AppServerTransientThreadMessageEntry;
  transientMessages?: AppServerTransientThreadMessageEntry[];
  pendingPlanEntry?: AppServerThreadPlanEntry;
  pendingRequest?: AppServerPendingRequestNotification;
  pendingRequestBusy?: boolean;
  pendingMcpInteraction?: PendingMcpInteractionState;
  pendingUserInput?: PendingQuestionnaireState;
  pendingStatusText?: string;
  /**
   * Commands that outlived their turn. Shown in place of the thinking line
   * when no turn is running, with a link to the Actions rail.
   */
  agentCommandsStatus?: AgentCommandsStatus;
  onShowAgentCommands?: () => void;
  /**
   * The live turn belongs to another instance, so the pending line's scanner
   * sweeps in neutral rather than accent — the same vocabulary as the
   * thread row's mark and the Attention readouts: accent holds the app open,
   * a peer's turn does not. The caller owns the gate (see
   * `isThreadRemoteWorkHere`).
   */
  pendingRemoteWork?: boolean;
  /** First entry in the contiguous window when an earlier prompt is pinned. */
  prependAnchorId?: string;
  runningTurnUsageText?: string;
  pagination?: AppServerThreadReplayPagination;
  parentThreadId?: string;
  parentThreadBackend?: AppServerBackendKind;
  permissionTransitions?: ThreadPermissionTransition[];
  messagingBindingTransitions?: ThreadMessagingBindingTransition[];
  questionnaireActivities?: ThreadQuestionnaireActivity[];
  turnFailures?: ThreadTurnFailure[];
  restoredViewport?: TranscriptViewport;
  reglueRequestKey?: number;
  threadId?: string;
  threadLinkSource?: ThreadLinkSource;
  fileViewerContext?: MarkdownFileViewerContext;
  skills?: AppServerSkillSummary[];
  subAgents?: ThreadSubAgentSummary[];
  onExpandedActivityIdsChange?: (activityIds: string[]) => void;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
  /** Sends an answer to a Codex async question; true once the composer took it. */
  onAnswerAsyncQuestions?: (text: string) => Promise<boolean>;
  /** Messages whose async questions the operator dismissed in this window. */
  dismissedAsyncQuestionMessageIds?: ReadonlySet<string>;
  /** Answers the composer took that the transcript may not show yet. */
  sentAsyncQuestionAnswers?: ReadonlyMap<string, string>;
  onAsyncQuestionsDismissedChange?: (messageId: string, dismissed: boolean) => void;
  onExpandedWorkPhaseGroupIdsChange?: (groupIds: string[]) => void;
  onViewportChange?: (viewport?: TranscriptViewport) => void;
  onRespondToPendingRequest?: (action: PendingRequestAction) => Promise<void>;
  onPendingMcpInteractionChange?: (state: PendingMcpInteractionState) => void;
  onSubmitPendingMcpInteraction?: (
    state: PendingMcpInteractionState,
    action: "accept" | "decline" | "cancel",
    persist?: McpApprovalPersistence,
    remember?: ForgeApprovalRememberOptionId,
    mergeMethod?: ThreadTodoMergeMethod,
    projectGrant?: boolean,
  ) => Promise<void>;
  onPendingUserInputChange?: (state: PendingQuestionnaireState) => void;
  onSubmitPendingUserInput?: (state: PendingQuestionnaireState) => Promise<void>;
  onLoadOlder: () => Promise<void>;
  onLinkedMessageHandled?: () => void;
};

type ScrollSnapshot = {
  clientHeight: number;
  distanceFromBottom: number;
  firstMessageId?: string;
  lastMessageId?: string;
  scrollHeight: number;
  scrollTop: number;
  threadId?: string;
};

type SyncScrollStateOptions = {
  keepReadingAnchor?: boolean;
  fromScrollEvent?: boolean;
};

const LEGACY_BOTTOM_THRESHOLD_PX = 24;
const BOTTOM_ROUNDING_PX = 1;
const LOAD_OLDER_THRESHOLD_PX = 160;
// Callers that do not need skill links should not invalidate every memoized
// transcript message on an unrelated live-turn render.
const EMPTY_SKILLS: AppServerSkillSummary[] = [];

function isAssistantFinalMessage(entry: AppServerThreadEntry): boolean {
  return (
    entry.type === "message" &&
    entry.role === "assistant" &&
    entry.phase === "final"
  );
}

function entryCreatedAt(entry: AppServerThreadEntry): number | undefined {
  return typeof entry.createdAt === "number" ? entry.createdAt : undefined;
}

function pendingEntriesInEventOrder(
  entries: Array<AppServerThreadEntry | undefined>
): AppServerThreadEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .filter((item): item is { entry: AppServerThreadEntry; index: number } =>
      Boolean(item.entry)
    )
    .sort((left, right) => {
      const leftSequence = readRendererSequence(left.entry);
      const rightSequence = readRendererSequence(right.entry);
      if (
        typeof leftSequence === "number"
        && typeof rightSequence === "number"
        && leftSequence !== rightSequence
      ) {
        return leftSequence - rightSequence;
      }

      const leftCreatedAt = entryCreatedAt(left.entry);
      const rightCreatedAt = entryCreatedAt(right.entry);
      if (
        typeof leftCreatedAt === "number" &&
        typeof rightCreatedAt === "number" &&
        leftCreatedAt !== rightCreatedAt
      ) {
        return leftCreatedAt - rightCreatedAt;
      }

      if (typeof leftCreatedAt === "number" && typeof rightCreatedAt !== "number") {
        return -1;
      }
      if (typeof leftCreatedAt !== "number" && typeof rightCreatedAt === "number") {
        return 1;
      }

      return left.index - right.index;
    })
    .map((item) => item.entry);
}

function insertPendingEntry(
  entries: AppServerThreadEntry[],
  pendingEntry: AppServerThreadEntry | undefined
): void {
  if (!pendingEntry) {
    return;
  }

  const existingIndex = entries.findIndex((entry) => entry.id === pendingEntry.id);
  if (existingIndex >= 0) {
    entries[existingIndex] = pendingEntry;
    return;
  }

  // A finished turn's work goes above its answer, however late its stamp or
  // sequence, so each tier below is capped at that answer.
  const pendingSequence = readRendererSequence(pendingEntry);
  const sequencedIndex =
    typeof pendingSequence === "number"
      ? entries.findIndex((entry) => {
          const entrySequence = readRendererSequence(entry);
          return (
            typeof entrySequence === "number"
            && entrySequence > pendingSequence
          );
        })
      : -1;
  if (sequencedIndex !== -1) {
    entries.splice(
      capAtTurnAnswer(entries, pendingEntry, sequencedIndex),
      0,
      pendingEntry,
    );
    return;
  }

  const pendingTurnId = pendingEntry.turn?.id;
  if (!pendingTurnId || isAssistantFinalMessage(pendingEntry)) {
    entries.push(pendingEntry);
    return;
  }

  const pendingCreatedAt = entryCreatedAt(pendingEntry);
  const timedIndex =
    typeof pendingCreatedAt === "number"
      ? entries.findIndex((entry) => {
          const entryCreated = entryCreatedAt(entry);
          return (
            entry.turn?.id === pendingTurnId &&
            typeof entryCreated === "number" &&
            entryCreated > pendingCreatedAt
          );
        })
      : -1;
  const placedIndex = capAtTurnAnswer(entries, pendingEntry, timedIndex);
  if (placedIndex !== -1) {
    entries.splice(placedIndex, 0, pendingEntry);
    return;
  }

  const finalMessageIndex = entries.findLastIndex((entry) => {
    if (entry.turn?.id !== pendingTurnId || !isAssistantFinalMessage(entry)) {
      return false;
    }

    const finalCreatedAt = entryCreatedAt(entry);
    return (
      typeof pendingCreatedAt !== "number" ||
      typeof finalCreatedAt !== "number"
    );
  });
  if (finalMessageIndex === -1) {
    entries.push(pendingEntry);
    return;
  }

  entries.splice(finalMessageIndex, 0, pendingEntry);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  return value as Record<string, unknown>;
}

function markdownCodeBlock(text: string, language: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const longestFence = [...normalized.matchAll(/`{3,}/g)].reduce(
    (max, match) => Math.max(max, match[0].length),
    2
  );
  const fence = "`".repeat(longestFence + 1);
  const languageTag = language.trim();

  return `${fence}${languageTag}\n${normalized}\n${fence}`;
}


function isKnownShellExecutable(command: string): boolean {
  const executable = command
    .trim()
    .replace(/^["']|["']$/g, "")
    .split(/[\\/]/)
    .at(-1)
    ?.toLowerCase();

  return Boolean(
    executable
    && [
      "bash",
      "bash.exe",
      "cmd.exe",
      "dash",
      "fish",
      "ksh",
      "powershell.exe",
      "pwsh.exe",
      "sh",
      "tcsh",
      "zsh",
    ].includes(executable),
  );
}

function execpolicyPrefixDetail(rawPrefix: unknown): string {
  if (!Array.isArray(rawPrefix)) {
    return "";
  }

  const prefix = rawPrefix
    .filter((part): part is string => typeof part === "string" && Boolean(part.trim()))
    .map((part) => part.trim());
  const commandFlagIndex = isKnownShellExecutable(prefix[0] ?? "")
    ? prefix.findIndex((part, index) =>
        index > 0 && /^(?:-command|-c|-lc|\/c)$/i.test(part),
      )
    : -1;
  const displayParts = commandFlagIndex > 0
    ? prefix.slice(commandFlagIndex + 1)
    : prefix;
  const detail = displayParts.join(" ").trim();
  const quote = detail[0];

  if (
    detail.length > 1
    && (quote === "\"" || quote === "'")
    && detail.at(-1) === quote
  ) {
    return detail.slice(1, -1).trim();
  }

  return detail || prefix.join(" ");
}

function pendingRequestActionPresentation(action: PendingRequestAction): {
  detail?: string;
  label: string;
} {
  if (action.decision !== "accept_with_execpolicy_amendment") {
    return { label: action.label };
  }

  const responseDecision =
    "decision" in action.response ? asRecord(action.response.decision) : undefined;
  const amendment = asRecord(
    responseDecision?.acceptWithExecpolicyAmendment
    ?? responseDecision?.accept_with_execpolicy_amendment,
  );
  const detail = execpolicyPrefixDetail(
    amendment?.execpolicy_amendment
    ?? amendment?.proposed_execpolicy_amendment,
  );
  if (detail) {
    return {
      detail,
      label: "Always allow prefix",
    };
  }

  const separatorIndex = action.label.indexOf(": ");
  if (separatorIndex > 0) {
    return {
      detail: action.label.slice(separatorIndex + 2),
      label: action.label.slice(0, separatorIndex),
    };
  }

  return { label: action.label };
}

function pendingRequestPrompt(
  request: AppServerPendingRequestNotification,
  context: PendingRequestApprovalContext | undefined,
): string {
  const prompt =
    typeof request.params.prompt === "string" ? request.params.prompt.trim() : "";
  const reason = typeof request.params.reason === "string" ? request.params.reason.trim() : "";
  if (request.params.acpMcpToolName) {
    const detail =
      typeof request.params.acpMcpToolDetail === "string"
        ? request.params.acpMcpToolDetail.trim()
        : "";
    const toolBlock = detail
      ? `${request.params.acpMcpToolName}\n${detail}`
      : request.params.acpMcpToolName;
    return [prompt || reason, markdownCodeBlock(toolBlock, "")]
      .filter(Boolean).join("\n\n");
  }
  const command = approvalDisplayCommand(request.params);
  const commandBlock = command ? `Command:\n\n${markdownCodeBlock(command, "sh")}` : "";
  const contextBlock = approvalContextMarkdown(context);

  if (prompt && commandBlock) {
    return [prompt, commandBlock, contextBlock].filter(Boolean).join("\n\n");
  }
  if (prompt) {
    return [prompt, contextBlock].filter(Boolean).join("\n\n");
  }
  if (reason && commandBlock) {
    return [reason, commandBlock, contextBlock].filter(Boolean).join("\n\n");
  }
  if (commandBlock) {
    return [commandBlock, contextBlock].filter(Boolean).join("\n\n");
  }
  if (reason) {
    return [reason, contextBlock].filter(Boolean).join("\n\n");
  }

  return [
    "This turn is waiting for approval before it can continue.",
    contextBlock,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function approvalContextMarkdown(
  context: ReturnType<typeof buildPendingRequestApprovalContext>,
): string {
  if (!context) {
    return "";
  }

  const lines: string[] = [];
  if (context.action) {
    lines.push(`Action: ${context.action}`);
  }
  const fileContexts = context.files?.length
    ? context.files
    : context.displayPath && context.path
      ? [
          {
            action: context.action,
            diff: context.diff,
            displayPath: context.displayPath,
            path: context.path,
          },
        ]
      : [];

  if (fileContexts.length === 1) {
    const file = fileContexts[0]!;
    if (file.action && file.action !== context.action) {
      lines.push(`Action: ${file.action}`);
    }
    lines.push(`File: ${file.displayPath}`);
  } else if (fileContexts.length > 1) {
    lines.push("Files:");
    for (const file of fileContexts) {
      lines.push(`- ${file.displayPath}${file.action ? ` (${file.action})` : ""}`);
    }
  } else if (context.displayPath) {
    lines.push(`File: ${context.displayPath}`);
  }
  if (context.displayGrantRoot) {
    lines.push(`Write root: ${context.displayGrantRoot}`);
  }
  if (context.macosPermissions?.length) {
    lines.push("macOS permissions:");
    for (const permission of context.macosPermissions) {
      lines.push(`- ${permission.label}: ${permission.access}`);
    }
  }

  return lines.join("\n");
}

const APPROVAL_DIFF_INLINE_MAX_CHARS = 2_000;
const APPROVAL_DIFF_INLINE_MAX_LINES = 18;
const APPROVAL_DIFF_INLINE_MAX_LINE_CHARS = 240;

function shouldExpandApprovalDiffByDefault(
  file: PendingRequestApprovalFileContext,
): boolean {
  if (file.omittedReason || file.diffRef || file.diffRefs?.length || !file.diff) {
    return false;
  }
  if (file.diff.length > APPROVAL_DIFF_INLINE_MAX_CHARS) {
    return false;
  }
  const lines = file.diff.split(/\r?\n/);
  return (
    lines.length <= APPROVAL_DIFF_INLINE_MAX_LINES &&
    lines.every((line) => line.length <= APPROVAL_DIFF_INLINE_MAX_LINE_CHARS)
  );
}

function countDiffLines(diff: string | undefined): {
  additions: number;
  removals: number;
} {
  if (!diff) {
    return { additions: 0, removals: 0 };
  }
  let additions = 0;
  let removals = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }
    if (line.startsWith("+")) {
      additions += 1;
    } else if (line.startsWith("-")) {
      removals += 1;
    }
  }
  return { additions, removals };
}

function normalizeFileChangeKind(
  value: string | undefined,
): AppServerThreadFileChangeKind {
  return value === "add" || value === "delete" || value === "update"
    ? value
    : "update";
}

function ApprovalDiffDisclosure(props: {
  file: PendingRequestApprovalFileContext;
}): ReactElement | null {
  const diffId = useId();
  const defaultExpanded = shouldExpandApprovalDiffByDefault(props.file);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const counts = countDiffLines(props.file.diff);
  const additions = props.file.additions ?? counts.additions;
  const removals = props.file.removals ?? counts.removals;
  const hasDiff = Boolean(
    props.file.diff ||
      props.file.diffRef ||
      props.file.diffRefs?.length ||
      props.file.omittedReason,
  );
  if (!hasDiff) {
    return null;
  }

  return (
    <div className="transcript-request__diff">
      <button
        type="button"
        className="transcript-request__diff-toggle"
        aria-controls={diffId}
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="transcript-request__diff-chev" aria-hidden="true" />
        <span>{expanded ? "Hide diff" : "Show diff"}</span>
        <span className="transcript-request__diff-stat">
          +{additions.toLocaleString()} -{removals.toLocaleString()}
        </span>
      </button>
      <div id={diffId} hidden={!expanded}>
        {expanded ? (
          <TranscriptDiff
            compact
            detail={{
              id: `approval-diff:${props.file.path}`,
              kind: "write",
              label: props.file.displayPath,
              path: props.file.path,
              fileDiff: {
                kind: normalizeFileChangeKind(props.file.action),
                diff: props.file.omittedReason ? "" : props.file.diff ?? "",
                ...(props.file.diffRef ? { diffRef: props.file.diffRef } : {}),
                ...(props.file.diffRefs ? { diffRefs: props.file.diffRefs } : {}),
                additions,
                removals,
                ...(props.file.omittedReason
                  ? { omittedReason: props.file.omittedReason }
                  : {}),
              },
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function ApprovalDiffDisclosures(props: {
  context: PendingRequestApprovalContext | undefined;
}): ReactElement | null {
  const files = props.context?.files?.length
    ? props.context.files
    : props.context?.path && props.context.displayPath
      ? [
          {
            action: props.context.action,
            diff: props.context.diff,
            displayPath: props.context.displayPath,
            path: props.context.path,
          },
        ]
      : [];
  if (!files.length) {
    return null;
  }
  return (
    <div className="transcript-request__diffs">
      {files.map((file) => (
        <ApprovalDiffDisclosure
          file={file}
          key={`${file.path}:${file.diffRef?.key ?? file.diff ?? ""}`}
        />
      ))}
    </div>
  );
}

/**
 * The element to scroll to or measure for a `.transcript-list__item`. The
 * item is `display: contents` and has no box, so Chromium ignores
 * scrollIntoView on it and its rect is empty. The entry it holds has one.
 */
export function transcriptItemBox(item: Element): Element {
  return item.firstElementChild ?? item;
}

type WorkPhaseGroup = Extract<TranscriptRenderItem, { type: "workPhaseGroup" }>;
type WorkPhaseRow = WorkPhaseGroup & { rowKey: number };
type WorkPhaseRows = {
  threadId?: string;
  items: Array<Extract<TranscriptRenderItem, { type: "entry" }> | WorkPhaseRow>;
  byId: Map<string, WorkPhaseRow[]>;
  byTail: Map<string, WorkPhaseRow | undefined>;
  nextKey: number;
};

function workPhaseTail(item: WorkPhaseGroup) {
  const tail = item.entries.at(-1);
  return item.collapsible && tail ? JSON.stringify([tail.turn?.id, tail.id]) : undefined;
}

function reconcileWorkPhaseRows(
  items: readonly TranscriptRenderItem[],
  threadId: string | undefined,
  previous: WorkPhaseRows | undefined,
): WorkPhaseRows {
  const prior = previous?.threadId === threadId ? previous : undefined;
  let nextKey = prior?.nextKey ?? 0;
  const byId = new Map<string, WorkPhaseRow[]>();
  const byTail = new Map<string, WorkPhaseRow | undefined>();
  const ids = new Set<string>();
  for (const item of items) {
    if (item.type === "workPhaseGroup") ids.add(item.id);
  }
  const rows = items.map((item) => {
    if (item.type !== "workPhaseGroup") return item;
    const sameId = byId.get(item.id) ?? [];
    const tail = workPhaseTail(item);
    const priorTail = tail === undefined || byTail.has(tail) ? undefined : prior?.byTail.get(tail);
    // Prepending history or backfilling work can rename a folded group by
    // changing its first entry. Keep its gallery mounted if the other end
    // still matches and the old group's exact identity has not survived.
    const match = prior?.byId.get(item.id)?.[sameId.length]
      ?? (priorTail && !ids.has(priorTail.id) ? priorTail : undefined);
    const entries = match?.entries.length === item.entries.length
      && match.entries.every((entry, index) => entry === item.entries[index])
      ? match.entries : item.entries;
    const row = { ...item, entries, rowKey: match?.rowKey ?? nextKey++ };
    sameId.push(row);
    byId.set(item.id, sameId);
    if (tail !== undefined) byTail.set(tail, byTail.has(tail) ? undefined : row);
    return row;
  });
  return { threadId, items: rows, byId, byTail, nextKey };
}

export function TranscriptList(props: TranscriptListProps) {
  const localInstanceId = useThreadLinkLocalInstanceId();
  const pendingLinkSource = useMemo(
    () => pendingEntryLinkSource(props.threadLinkSource, localInstanceId),
    [localInstanceId, props.threadLinkSource],
  );
  const pendingAssistantPreview = usePendingMarkdownPreview(props.threadId, props.pendingAssistantMessage);
  const skills = props.skills ?? EMPTY_SKILLS;
  const agentCommandsStatus = props.pendingStatusText
    ? undefined
    : props.agentCommandsStatus;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const readingRowPrefix = useId();
  const [readingAnchor] = useState(createTranscriptReadingAnchor);
  const bottomFollowFrameRef = useRef<number | undefined>(undefined);
  const snapshotRef = useRef<ScrollSnapshot | undefined>(undefined);
  const savedViewportsRef = useRef(new Map<string, TranscriptViewport>());
  // A remount can restore a reading position after an earlier send. Only a
  // request issued while this transcript is mounted should override it.
  const appliedReglueRequestKeyRef = useRef(props.reglueRequestKey);
  const olderPageRequestPendingRef = useRef(false);
  const olderPageRequestGenerationRef = useRef(0);
  const lastUnderflowHistoryRequestRef = useRef<string | undefined>(undefined);
  const latestHydrationPendingRef = useRef(false);
  const linkedMessageHistoryRequestRef = useRef<string | undefined>(undefined);
  const handledLinkedMessageRequestRef = useRef<string | undefined>(undefined);
  const [olderPageRequestSettledKey, setOlderPageRequestSettledKey] = useState(0);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string>();
  const isGluedToBottomRef = useRef(true);
  const [hasContentBelow, setHasContentBelow] = useState(false);
  // Top-edge fade visibility (issue #240). The bottom-fade visibility
  // is the inverse of `hasContentBelow` — we already track that to
  // drive the scroll-to-bottom button — so it doesn't get a separate
  // state. `isAtTop` defaults to `true` so the top fade is hidden on
  // first paint (the typical state before any scroll has happened);
  // the post-mount `syncScrollState` corrects it for threads that
  // hydrate at a saved-scroll position other than the top.
  const [isAtTop, setIsAtTop] = useState(true);
  const [
    uncontrolledExpandedCommentaryGroupIds,
    setUncontrolledExpandedCommentaryGroupIds,
  ] = useState(() => new Set<string>());
  const controlledExpandedCommentaryGroupIds = useMemo(
    () =>
      props.expandedWorkPhaseGroupIds === undefined
        ? undefined
        : new Set(props.expandedWorkPhaseGroupIds),
    [props.expandedWorkPhaseGroupIds]
  );
  const expandedCommentaryGroupIds =
    controlledExpandedCommentaryGroupIds
    ?? uncontrolledExpandedCommentaryGroupIds;
  const controlledExpandedActivityIds = useMemo(
    () =>
      props.expandedActivityIds === undefined
        ? undefined
        : new Set(props.expandedActivityIds),
    [props.expandedActivityIds]
  );
  const onExpandedWorkPhaseGroupIdsChange =
    props.onExpandedWorkPhaseGroupIdsChange;
  const onExpandedActivityIdsChange = props.onExpandedActivityIdsChange;
  const [renderNow, setRenderNow] = useState(() => Date.now());
  const canLoadOlder = Boolean(
    props.pagination?.supportsPagination && props.pagination.hasPreviousPage
  );
  const loading = props.loading;
  const loadingMore = props.loadingMore;
  const linkedMessageId = props.linkedMessageId;
  const linkedMessageRequestKey = props.linkedMessageRequestKey;
  const onLinkedMessageHandled = props.onLinkedMessageHandled;
  const onLoadOlder = props.onLoadOlder;
  useEffect(() => {
    olderPageRequestGenerationRef.current += 1;
    olderPageRequestPendingRef.current = false;
    lastUnderflowHistoryRequestRef.current = undefined;
    latestHydrationPendingRef.current = false;
  }, [props.threadId]);
  useEffect(() => {
    if (!loadingMore) {
      // The parent can cancel an older-page read by starting a fresher thread
      // hydration. Mirror that cancellation locally so a stale promise cannot
      // leave scroll pagination locked after loadingMore returns to false.
      olderPageRequestPendingRef.current = false;
    }
  }, [loadingMore]);
  useEffect(() => {
    if (loading) {
      latestHydrationPendingRef.current = true;
      olderPageRequestPendingRef.current = false;
      return;
    }
    if (!latestHydrationPendingRef.current) {
      return;
    }

    latestHydrationPendingRef.current = false;
    olderPageRequestPendingRef.current = false;
    lastUnderflowHistoryRequestRef.current = undefined;
  }, [loading]);
  const requestOlderPage = useCallback((): boolean => {
    if (
      !canLoadOlder
      || loading
      || loadingMore
      || olderPageRequestPendingRef.current
    ) {
      return false;
    }

    olderPageRequestPendingRef.current = true;
    const requestGeneration = olderPageRequestGenerationRef.current;
    const releaseRequestLock = (): void => {
      if (olderPageRequestGenerationRef.current === requestGeneration) {
        olderPageRequestPendingRef.current = false;
        setOlderPageRequestSettledKey((current) => current + 1);
      }
    };
    try {
      void onLoadOlder().then(
        releaseRequestLock,
        releaseRequestLock,
      );
    } catch (error) {
      releaseRequestLock();
      throw error;
    }
    return true;
  }, [canLoadOlder, loading, loadingMore, onLoadOlder]);
  const requestOlderPageIfUnderflowing = useCallback(() => {
    const container = scrollContainerRef.current;
    if (
      !container
      || container.clientHeight <= 0
      || container.scrollHeight > container.clientHeight
    ) {
      return;
    }
    const historySignature = [
      props.threadId ?? "",
      props.pagination?.previousCursor ?? "",
      props.entries[0]?.id ?? "",
      props.entries.length,
    ].join(":");
    if (lastUnderflowHistoryRequestRef.current === historySignature) {
      return;
    }
    if (requestOlderPage()) {
      lastUnderflowHistoryRequestRef.current = historySignature;
    }
  }, [
    props.pagination?.previousCursor,
    props.entries,
    props.threadId,
    requestOlderPage,
  ]);
  const hasPendingContent = Boolean(
    props.pendingActivityEntry ||
      props.pendingProtocolActivityEntries?.length ||
      props.pendingUsageActivityEntry ||
      props.pendingAssistantMessage ||
      props.transientMessage ||
      props.transientMessages?.length ||
      props.pendingPlanEntry ||
      props.pendingRequest ||
      props.pendingMcpInteraction ||
      props.pendingUserInput ||
      props.pendingStatusText ||
      props.runningTurnUsageText ||
      agentCommandsStatus
  );
  const pendingRequestActions = useMemo(
    () =>
      props.pendingRequest ? buildPendingRequestActions(props.pendingRequest) : [],
    [props.pendingRequest],
  );

  const threadLinks = useThreadLinks();
  const preparedLaunched = useMemo(
    () =>
      prepareLaunchedThreadEntries({
        launchedTodos: props.launchedTodos,
        launchedThreads: props.launchedThreads,
        ownerInstanceId: props.threadLinkSource?.instanceId,
        localInstanceId: threadLinks?.localInstanceId,
      }),
    [
      props.launchedThreads,
      props.launchedTodos,
      props.threadLinkSource?.instanceId,
      threadLinks?.localInstanceId,
    ],
  );
  const launchedRecordById = preparedLaunched.byId;

  const transcriptEntries = useMemo(() => {
    const entries = [...props.entries];
    const transientMessageEntries: AppServerThreadMessageEntry[] =
      (props.transientMessages ??
        (props.transientMessage ? [props.transientMessage] : []))
        .map((transientMessage) => ({
          ...transientMessage,
          type: "message",
        }));
    for (const pendingEntry of pendingEntriesInEventOrder([
      props.pendingPlanEntry,
      props.pendingActivityEntry,
      ...(props.pendingProtocolActivityEntries ?? []),
      props.pendingUsageActivityEntry,
      pendingAssistantPreview,
      ...transientMessageEntries,
    ])) {
      insertPendingEntry(entries, pendingEntry);
    }
    // Pending rows (a pending total included) and synthetic rows (transitions,
    // questionnaires, turn failures, launched child threads) are placed by
    // time. A row of a turn placed after that turn's total would leave the
    // total mid-turn, so the rendered list ends with each total back at the
    // end of its turn.
    return anchorTurnUsageEntries(
      injectPreparedLaunchedThreads(
        injectRewindMarkers(
          injectTurnFailures(
            injectQuestionnaireActivities(
              injectMessagingBindingTransitions(
                injectPermissionTransitions(entries, props.permissionTransitions),
                props.messagingBindingTransitions,
              ),
              props.questionnaireActivities,
            ),
            props.turnFailures,
          ),
          props.rewinds,
        ),
        preparedLaunched.syntheticEntries,
        {
          hasPreviousPage: canLoadOlder,
          prependAnchorId: props.prependAnchorId,
        },
      ),
    );
  }, [
    canLoadOlder,
    preparedLaunched.syntheticEntries,
    props.entries,
    props.pendingActivityEntry,
    props.pendingProtocolActivityEntries,
    props.pendingUsageActivityEntry,
    pendingAssistantPreview,
    props.prependAnchorId,
    props.transientMessage,
    props.transientMessages,
    props.pendingPlanEntry,
    props.messagingBindingTransitions,
    props.permissionTransitions,
    props.questionnaireActivities,
    props.turnFailures,
    props.rewinds,
  ]);
  const canUndoRewind = Boolean(props.rewindUndo);
  const undoableRewind = useMemo(
    () => canUndoRewind ? undoableRewindId(transcriptEntries, props.rewinds) : undefined,
    [canUndoRewind, props.rewinds, transcriptEntries],
  );
  // Replies to Codex async questions, keyed by the question they name. The
  // window is a contiguous tail, so a reply to any visible question is here.
  // Only user messages carry replies, so read directly from history + transient
  // user messages rather than rescanning the entire transcript on every 100ms
  // streaming assistant preview delta.
  const asyncQuestionReplyKey = useMemo(() => {
    const pairs: Array<[string, string]> = [];
    for (const entry of props.entries) {
      if (entry.type !== "message" || entry.role !== "user") {
        continue;
      }
      const replies = parseCodexAsyncQuestionReply(entry.text);
      if (replies) {
        for (const reply of replies) {
          pairs.push([reply.questionItemId, reply.answer]);
        }
      }
    }
    const transients =
      props.transientMessages ??
      (props.transientMessage ? [props.transientMessage] : []);
    for (const transient of transients) {
      if (transient.role !== "user") {
        continue;
      }
      const replies = parseCodexAsyncQuestionReply(transient.text);
      if (replies) {
        for (const reply of replies) {
          pairs.push([reply.questionItemId, reply.answer]);
        }
      }
    }
    return JSON.stringify(pairs);
  }, [props.entries, props.transientMessage, props.transientMessages]);
  const asyncQuestionReplies = useMemo(
    () => new Map<string, string>(JSON.parse(asyncQuestionReplyKey) as Array<[string, string]>),
    [asyncQuestionReplyKey],
  );
  const alwaysVisibleTransientMessageIds = useMemo(
    () =>
      new Set(
        (props.transientMessages ??
          (props.transientMessage ? [props.transientMessage] : []))
          .map((message) => message.id),
      ),
    [props.transientMessage, props.transientMessages],
  );
  const pendingApprovalContext = useMemo(
    () =>
      props.pendingRequest
        ? buildPendingRequestApprovalContext(props.pendingRequest, {
            directoryPaths: props.directoryPaths,
            entries: transcriptEntries,
          })
        : undefined,
    [props.directoryPaths, props.pendingRequest, transcriptEntries],
  );
  // `directoryPaths` is rebuilt by the caller on every render, so passing the
  // array itself would hand every transcript row a new prop on every streamed
  // item.
  // NUL is the one byte a path cannot contain, so the key round-trips a
  // directory name that holds a newline.
  const directoryPathsKey = (props.directoryPaths ?? []).join("\u0000");
  const stableDirectoryPaths = useMemo(
    () => (directoryPathsKey ? directoryPathsKey.split("\u0000") : undefined),
    [directoryPathsKey],
  );
  const previousWorkPhaseRows = useRef<WorkPhaseRows | undefined>(undefined);
  const projectedRows = useMemo(() => {
    const items = buildTranscriptRenderItems({
      entries: transcriptEntries,
      backend: props.parentThreadBackend,
      activeTurnId: props.activeTurnId,
      activeTurnStartedAt: props.activeTurnStartedAt,
      activeMessageId:
        props.transientMessage?.id ?? props.pendingAssistantMessage?.id,
      alwaysVisibleEntryIds: alwaysVisibleTransientMessageIds,
      now: renderNow,
    });
    return reconcileWorkPhaseRows(items, props.threadId, previousWorkPhaseRows.current);
  }, [
    props.activeTurnId,
    props.activeTurnStartedAt,
    props.parentThreadBackend,
    props.pendingAssistantMessage?.id,
    props.threadId,
    props.transientMessage?.id,
    alwaysVisibleTransientMessageIds,
    renderNow,
    transcriptEntries,
  ]);
  useLayoutEffect(() => {
    previousWorkPhaseRows.current = projectedRows;
  }, [projectedRows]);
  const transcriptRenderItems = projectedRows.items;
  const visibleItemCount =
    transcriptEntries.length +
    (props.pendingStatusText || props.runningTurnUsageText ? 1 : 0) +
    (agentCommandsStatus ? 1 : 0) +
    (props.pendingRequest ? 1 : 0) +
    (props.pendingMcpInteraction ? 1 : 0) +
    (props.pendingUserInput ? 1 : 0);
  const hasTranscriptContent = transcriptEntries.length > 0;
  useEffect(() => {
    if (props.expandedWorkPhaseGroupIds === undefined) {
      setUncontrolledExpandedCommentaryGroupIds(new Set());
    }
  }, [props.expandedWorkPhaseGroupIds, props.threadId]);

  useEffect(() => {
    if (!props.activeTurnId) {
      return undefined;
    }

    const activeTurnStartedAtCandidates = [
      props.activeTurnStartedAt,
      transcriptEntries.find((entry) => entry.turn?.id === props.activeTurnId)
        ?.turn?.startedAt,
    ].filter((value): value is number => typeof value === "number");
    if (activeTurnStartedAtCandidates.length === 0) {
      return undefined;
    }
    const activeTurnStartedAt = Math.min(...activeTurnStartedAtCandidates);

    const firstEligibleAt =
      activeTurnStartedAt + ACTIVE_WORK_GROUP_THRESHOLD_MS + 1;
    const delayMs = Math.max(firstEligibleAt - Date.now(), 0);
    if (delayMs === 0) {
      setRenderNow((current) =>
        current > activeTurnStartedAt + ACTIVE_WORK_GROUP_THRESHOLD_MS
          ? current
          : Date.now()
      );
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      setRenderNow(Date.now());
    }, delayMs);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [props.activeTurnId, props.activeTurnStartedAt, transcriptEntries]);

  const controlledExpandedCommentaryGroupIdsRef = useRef(controlledExpandedCommentaryGroupIds);
  controlledExpandedCommentaryGroupIdsRef.current = controlledExpandedCommentaryGroupIds;
  const onExpandedWorkPhaseGroupIdsChangeRef = useRef(onExpandedWorkPhaseGroupIdsChange);
  onExpandedWorkPhaseGroupIdsChangeRef.current = onExpandedWorkPhaseGroupIdsChange;
  const workPhaseGroupDescriptors = useMemo(
    () => buildWorkPhaseGroupToggleDescriptors(transcriptRenderItems),
    [transcriptRenderItems],
  );
  const workPhaseGroupByToggleKeyRef = useRef<Map<string, WorkPhaseGroupToggleDescriptor>>(new Map());
  const workPhaseGroupByToggleKey = new Map<string, WorkPhaseGroupToggleDescriptor>();
  for (const descriptor of workPhaseGroupDescriptors.values()) {
    workPhaseGroupByToggleKey.set(workPhaseGroupToggleKey(descriptor), descriptor);
  }
  workPhaseGroupByToggleKeyRef.current = workPhaseGroupByToggleKey;
  const toggleCommentaryGroup = useCallback((groupId?: string) => {
    if (!groupId) {
      return;
    }
    const descriptor = workPhaseGroupByToggleKeyRef.current.get(groupId);
    const toggle = (current: Set<string>): Set<string> => {
      if (descriptor) {
        return toggleWorkPhaseGroupKey(current, descriptor);
      }
      const next = new Set(current);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    };

    const controlled = controlledExpandedCommentaryGroupIdsRef.current;
    if (controlled) {
      onExpandedWorkPhaseGroupIdsChangeRef.current?.([
        ...toggle(controlled),
      ]);
      return;
    }

    setUncontrolledExpandedCommentaryGroupIds(toggle);
  }, []);

  const setActivityExpanded = useCallback((activityId: string, expanded: boolean) => {
    if (!controlledExpandedActivityIds) {
      return;
    }

    const next = new Set(controlledExpandedActivityIds);
    if (expanded) {
      next.add(activityId);
    } else {
      next.delete(activityId);
    }
    onExpandedActivityIdsChange?.([...next]);
  }, [controlledExpandedActivityIds, onExpandedActivityIdsChange]);

  // The to-do view can supply a new opener on a sidebar update. Its availability
  // affects the launch chip, while a click should call the latest opener.
  const openLaunchedTodo = useEventCallback((todo: ThreadTodo) => props.onOpenLaunchedTodoThread?.(todo));
  const onOpenStartedThread = props.onOpenLaunchedTodoThread ? openLaunchedTodo : undefined;
  const rewindMessageIds = props.rewind?.messageIds;
  const onOpenRewind = props.rewind?.onOpen;
  const rewindDisabledReason = props.rewind?.disabledReason;
  const openRewindMessageId = props.rewind?.openMessageId;
  const rewindConfirmation = props.rewind?.confirmation;
  const rewindUndo = undoableRewind ? props.rewindUndo : undefined;
  // A sidebar update or a pending request can change the surrounding view while
  // every history row stays the same. Keep its DOM anchor ids with the same rows.
  const { rows: visibleRows, readingRowIds } = useMemo(() => {
    const readingRowIds: string[] = [];
    // A replay can repeat an entry id. React can strand the earlier row's DOM
    // when it reconciles duplicate keys, including across a thread switch.
    const rowOccurrences = new Map<string | number, number>();
    const rows = transcriptRenderItems.map((item) => {
      const entryKey =
        item.type === "workPhaseGroup" ? item.rowKey : item.entry.id;
      const occurrence = rowOccurrences.get(entryKey) ?? 0;
      rowOccurrences.set(entryKey, occurrence + 1);
      const rowKey = JSON.stringify([props.threadId, entryKey, occurrence]);
      const readingRowId = readingRowPrefix + rowKey;
      readingRowIds.push(readingRowId);
      // Anchor each item to its turn so external surfaces (the edited-file
      // group timestamps) can scroll the transcript to a turn's position —
      // by turn id, with the turn's end/start time as a fallback for turns
      // whose id isn't directly on a rendered item (work-phase grouping).
      const itemTurn =
        item.type === "workPhaseGroup"
          ? item.entries[0]?.turn
          : item.entry.turn;
      const turnId = itemTurn?.id;
      const turnTime = itemTurn?.completedAt ?? itemTurn?.startedAt;
      const toggleDescriptor =
        item.type === "workPhaseGroup"
          ? workPhaseGroupDescriptors.get(item.id) ?? item
          : undefined;
      const body =
        item.type === "workPhaseGroup" ? (
          <TranscriptWorkPhaseGroup
            activeStartedAt={item.activeStartedAt}
            activeVerb={item.activeVerb}
            applications={props.applications}
            collapsible={item.collapsible}
            directoryPaths={stableDirectoryPaths}
            desktopApi={props.desktopApi}
            entries={item.entries}
            expanded={isWorkPhaseGroupExpanded(toggleDescriptor!, expandedCommentaryGroupIds)}
            expandedActivityIds={controlledExpandedActivityIds}
            fileViewerContext={props.fileViewerContext}
            label={item.label}
            parentThreadId={props.parentThreadId ?? ""}
            parentThreadBackend={props.parentThreadBackend}
            skills={skills}
            subAgents={props.subAgents}
            threadLinkSource={props.threadLinkSource}
            toggleKey={workPhaseGroupToggleKey(toggleDescriptor!)}
            onActivityExpandedChange={setActivityExpanded}
            onOpenImage={props.onOpenImage}
            onToggle={toggleCommentaryGroup}
          />
        ) : isRewindMarkerEntry(item.entry) && item.entry.type === "activity" ? (
          <TranscriptRewindMarker
            label={item.entry.summary}
            undo={rewindUndo && undoableRewind
              && item.entry.id === `${REWIND_MARKER_ENTRY_PREFIX}${undoableRewind}`
              ? {
                  busy: rewindUndo.busyId === undoableRewind,
                  disabledReason: rewindUndo.disabledReason,
                  onUndo: () => rewindUndo.onUndo(undoableRewind),
                }
              : undefined}
          />
        ) : isLaunchedTodoEntry(item.entry)
          && launchedRecordById.has(launchedTodoIdFromEntry(item.entry) ?? "") ? (
          <TranscriptLaunchedTodo
            applications={props.applications}
            desktopApi={props.desktopApi}
            fileViewerContext={props.fileViewerContext}
            record={launchedRecordById.get(launchedTodoIdFromEntry(item.entry)!)!}
            skills={skills}
            threadLinkSource={props.threadLinkSource}
            onOpenStartedThread={onOpenStartedThread}
          />
        ) : item.entry.type === "activity" ? (
          <TranscriptActivity
            applications={props.applications}
            directoryPaths={stableDirectoryPaths}
            desktopApi={props.desktopApi}
            entry={item.entry}
            expanded={controlledExpandedActivityIds?.has(item.entry.id)}
            fileViewerContext={props.fileViewerContext}
            onExpandedChange={setActivityExpanded}
            onOpenImage={props.onOpenImage}
            skills={skills}
            threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
          />
        ) : item.entry.type === "plan" ? (
          <TranscriptPlan
            applications={props.applications}
            desktopApi={props.desktopApi}
            entry={item.entry}
            fileViewerContext={props.fileViewerContext}
            threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
          />
        ) : item.entry.type === "reasoning" ? (
          <TranscriptReasoning
            desktopApi={props.desktopApi}
            entry={item.entry}
            instanceId={props.threadLinkSource?.instanceId}
          />
        ) : item.entry.type === "review" ? (
          <TranscriptReview
            applications={props.applications}
            directoryPaths={stableDirectoryPaths}
            desktopApi={props.desktopApi}
            entry={item.entry}
            parentThreadId={props.parentThreadId}
            parentThreadBackend={props.parentThreadBackend}
            fileViewerContext={props.fileViewerContext}
            threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
          />
        ) : (
          <TranscriptMessage
            applications={props.applications}
            desktopApi={props.desktopApi}
            message={item.entry}
            parentThreadId={props.parentThreadId ?? ""}
            parentThreadBackend={props.parentThreadBackend}
            fileViewerContext={props.fileViewerContext}
            skills={skills}
            subAgents={props.subAgents}
            threadLinkSource={transcriptEntryLinkSource(item.entry.id, props.threadLinkSource, pendingLinkSource)}
            onOpenImage={props.onOpenImage}
            asyncQuestionReplies={asyncQuestionReplies}
            asyncQuestionSentAnswers={props.sentAsyncQuestionAnswers}
            asyncQuestionsDismissed={props.dismissedAsyncQuestionMessageIds?.has(item.entry.id)}
            onAnswerAsyncQuestions={props.onAnswerAsyncQuestions}
            onAsyncQuestionsDismissedChange={props.onAsyncQuestionsDismissedChange}
            onRewind={
              rewindMessageIds?.has(item.entry.id)
                ? onOpenRewind
                : undefined
            }
            rewindDisabledReason={rewindDisabledReason}
            rewindOpen={openRewindMessageId === item.entry.id}
          />
        );
      return (
        <div
          key={rowKey}
          id={readingRowId}
          className="transcript-list__item"
          role="listitem"
          data-entry-id={
            item.type === "workPhaseGroup" ? undefined : item.entry.id
          }
          data-linked-message={
            item.type !== "workPhaseGroup"
            && item.entry.id === highlightedMessageId
              ? "true"
              : undefined
          }
          data-turn-id={turnId || undefined}
          data-turn-time={
            typeof turnTime === "number" ? turnTime : undefined
          }
        >
          {body}
          {item.type !== "workPhaseGroup"
          && item.entry.id === openRewindMessageId
            ? rewindConfirmation
            : null}
        </div>
      );
    });
    return { rows, readingRowIds };
  }, [
    transcriptRenderItems, props.threadId, readingRowPrefix, highlightedMessageId,
    props.applications, stableDirectoryPaths, props.desktopApi, props.fileViewerContext,
    props.parentThreadId, props.parentThreadBackend, skills, props.subAgents, props.threadLinkSource,
    expandedCommentaryGroupIds, controlledExpandedActivityIds, setActivityExpanded, toggleCommentaryGroup,
    props.onOpenImage, pendingLinkSource, launchedRecordById, onOpenStartedThread,
    asyncQuestionReplies, props.sentAsyncQuestionAnswers, props.dismissedAsyncQuestionMessageIds,
    props.onAnswerAsyncQuestions, props.onAsyncQuestionsDismissedChange,
    undoableRewind, rewindUndo, rewindMessageIds, onOpenRewind, rewindDisabledReason,
    openRewindMessageId, rewindConfirmation,
  ]);
  const committedReadingRowIds = useRef<readonly string[]>([]);
  useLayoutEffect(() => {
    committedReadingRowIds.current = readingRowIds;
  }, [readingRowIds]);

  const captureSnapshot = useCallback((): ScrollSnapshot | undefined => {
    const container = scrollContainerRef.current;
    if (!container) {
      return undefined;
    }

    const firstMessageId =
      props.prependAnchorId ?? transcriptEntries[0]?.id;
    const lastMessageId = transcriptEntries[transcriptEntries.length - 1]?.id;
    const distanceFromBottom = Math.max(
      container.scrollHeight - container.clientHeight - container.scrollTop,
      0
    );

    return {
      clientHeight: container.clientHeight,
      distanceFromBottom,
      firstMessageId,
      lastMessageId,
      scrollHeight: container.scrollHeight,
      scrollTop: container.scrollTop,
      threadId: props.threadId
    };
  }, [
    props.prependAnchorId,
    props.threadId,
    transcriptEntries,
  ]);

  const syncScrollState = useCallback((options?: SyncScrollStateOptions) => {
    let snapshot = captureSnapshot();
    const previousSnapshot = snapshotRef.current;
    const wasGluedToBottom = isGluedToBottomRef.current;
    const resized = snapshot && previousSnapshot && (
      snapshot.clientHeight !== previousSnapshot.clientHeight
      || snapshot.scrollHeight !== previousSnapshot.scrollHeight
    );

    if (options?.fromScrollEvent && resized && snapshot && wasGluedToBottom
      && snapshot.distanceFromBottom > 0) {
      const container = scrollContainerRef.current;
      if (container) {
        container.scrollTop = container.scrollHeight;
        snapshot = captureSnapshot();
      }
    }

    snapshotRef.current = snapshot;
    const isAtBottom = Boolean(snapshot && snapshot.distanceFromBottom <= BOTTOM_ROUNDING_PX);
    // Resize, hydration and our own anchor corrections can leave the reader
    // near the end or clamp them to it. Only actual scroll movement with
    // unchanged geometry can implicitly change their bottom-follow intent.
    if (options?.fromScrollEvent && !resized && snapshot && previousSnapshot
      && snapshot.scrollTop !== previousSnapshot.scrollTop) {
      isGluedToBottomRef.current = isAtBottom
        && (wasGluedToBottom || snapshot.scrollTop > previousSnapshot.scrollTop);
    }
    if (isGluedToBottomRef.current) {
      readingAnchor.clear();
    } else {
      const container = scrollContainerRef.current;
      if (container && snapshot && !options?.keepReadingAnchor) {
        readingAnchor.capture(
          container,
          committedReadingRowIds.current,
          wasGluedToBottom || snapshot.scrollTop !== previousSnapshot?.scrollTop
            || snapshot.threadId !== previousSnapshot?.threadId,
        );
      }
    }
    setHasContentBelow(Boolean(snapshot && !isAtBottom));
    setIsAtTop(Boolean(snapshot && snapshot.scrollTop <= 0));
    if (snapshot?.threadId) {
      savedViewportsRef.current.set(snapshot.threadId, {
        distanceFromBottom: snapshot.distanceFromBottom,
        isGluedToBottom: isGluedToBottomRef.current,
        scrollTop: snapshot.scrollTop,
      });
    }
  }, [captureSnapshot, readingAnchor]);

  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }

    // Mark glued BEFORE issuing the scroll command so the
    // ResizeObserver and onScroll callbacks that fire during /
    // immediately after the scroll treat any concurrent layout shift
    // as "stay pinned" rather than "user navigated away from the
    // bottom."
    isGluedToBottomRef.current = true;
    container.scrollTop = container.scrollHeight;
    syncScrollState();

    // If the transcript's scrollHeight grows between this layout commit
    // and the next paint (e.g. ThreadMarkdown finishing layout, a lazy
    // image committing its intrinsic height), re-anchor on the next
    // animation frame so the user lands at the actual latest message
    // rather than the latest message at the moment scrollToBottom was
    // first called.
    // Several commits and a ResizeObserver delivery can precede one paint.
    // Only the latest callback owns the follow-up; older callbacks would read
    // identical geometry and retain an obsolete transcript snapshot closure.
    if (bottomFollowFrameRef.current !== undefined) {
      cancelAnimationFrame(bottomFollowFrameRef.current);
    }
    bottomFollowFrameRef.current = requestAnimationFrame(() => {
      bottomFollowFrameRef.current = undefined;
      if (!isGluedToBottomRef.current) {
        return;
      }
      const liveContainer = scrollContainerRef.current;
      if (!liveContainer) {
        return;
      }
      const maxScrollTop = Math.max(
        liveContainer.scrollHeight - liveContainer.clientHeight,
        0
      );
      if (liveContainer.scrollTop < maxScrollTop) {
        liveContainer.scrollTop = liveContainer.scrollHeight;
        syncScrollState();
      }
    });
  }, [syncScrollState]);

  useLayoutEffect(() => () => {
    if (bottomFollowFrameRef.current !== undefined) {
      cancelAnimationFrame(bottomFollowFrameRef.current);
      bottomFollowFrameRef.current = undefined;
    }
  }, [props.threadId]);

  const disableBottomGlue = useCallback(() => {
    isGluedToBottomRef.current = false;
    if (bottomFollowFrameRef.current !== undefined) {
      cancelAnimationFrame(bottomFollowFrameRef.current);
      bottomFollowFrameRef.current = undefined;
    }
    const snapshot = snapshotRef.current;
    if (snapshot?.threadId) {
      savedViewportsRef.current.set(snapshot.threadId, {
        distanceFromBottom: snapshot.distanceFromBottom,
        isGluedToBottom: false,
        scrollTop: snapshot.scrollTop,
      });
    }
  }, []);

  useEffect(() => {
    if (!highlightedMessageId) {
      return undefined;
    }
    const timeout = window.setTimeout(() => {
      setHighlightedMessageId((current) =>
        current === highlightedMessageId ? undefined : current,
      );
    }, 2_400);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [highlightedMessageId]);

  useEffect(() => {
    const messageId = linkedMessageId;
    if (!messageId) {
      return;
    }
    const requestKey = `${linkedMessageRequestKey ?? 0}:${messageId}`;
    if (handledLinkedMessageRequestRef.current === requestKey) {
      return;
    }
    const target = [...(scrollContentRef.current?.querySelectorAll<HTMLElement>(
      "[data-entry-id]",
    ) ?? [])].find((entry) => entry.dataset.entryId === messageId);
    if (target) {
      handledLinkedMessageRequestRef.current = requestKey;
      linkedMessageHistoryRequestRef.current = undefined;
      disableBottomGlue();
      readingAnchor.clear();
      transcriptItemBox(target).scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightedMessageId(messageId);
      onLinkedMessageHandled?.();
      return;
    }
    if (
      props.pagination?.hasPreviousPage
      && !loading
      && !loadingMore
    ) {
      const historyRequestKey = [
        requestKey,
        props.pagination.previousCursor ?? "",
        props.entries[0]?.id ?? "",
      ].join(":");
      if (linkedMessageHistoryRequestRef.current !== historyRequestKey) {
        linkedMessageHistoryRequestRef.current = historyRequestKey;
        requestOlderPage();
      }
    }
  }, [
    disableBottomGlue,
    props.entries,
    linkedMessageId,
    linkedMessageRequestKey,
    loading,
    loadingMore,
    onLinkedMessageHandled,
    props.pagination?.hasPreviousPage,
    props.pagination?.previousCursor,
    readingAnchor,
    requestOlderPage,
  ]);

  useEffect(() => {
    if (typeof props.reglueRequestKey !== "number" || props.reglueRequestKey <= 0) {
      return;
    }
    if (appliedReglueRequestKeyRef.current === props.reglueRequestKey) {
      return;
    }

    appliedReglueRequestKeyRef.current = props.reglueRequestKey;
    scrollToBottom();
  }, [props.reglueRequestKey, scrollToBottom]);

  const onViewportChange = props.onViewportChange;
  const viewportThreadId = props.threadId;
  useEffect(() => {
    const savedViewports = savedViewportsRef.current;
    return () => {
      if (!viewportThreadId) {
        onViewportChange?.(undefined);
        return;
      }

      const viewport = savedViewports.get(viewportThreadId);
      onViewportChange?.(viewport);
    };
  }, [onViewportChange, viewportThreadId]);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !hasTranscriptContent) {
      snapshotRef.current = undefined;
      isGluedToBottomRef.current = true;
      readingAnchor.clear();
      setHasContentBelow(false);
      setIsAtTop(true);
      return;
    }

    const previousSnapshot = snapshotRef.current;
    const restoredViewport =
      props.restoredViewport ??
      (props.threadId ? savedViewportsRef.current.get(props.threadId) : undefined);
    const firstMessageId =
      props.prependAnchorId ?? transcriptEntries[0]?.id;
    const lastMessageId = transcriptEntries[transcriptEntries.length - 1]?.id;
    const hasPrependedMessages = Boolean(
      previousSnapshot &&
        previousSnapshot.threadId === props.threadId &&
        previousSnapshot.lastMessageId === lastMessageId &&
        previousSnapshot.firstMessageId !== firstMessageId
    );
    if (!previousSnapshot || previousSnapshot.threadId !== props.threadId) {
      if (restoredViewport) {
        const shouldRestoreBottom =
          restoredViewport.isGluedToBottom ??
          restoredViewport.distanceFromBottom <= LEGACY_BOTTOM_THRESHOLD_PX;
        if (shouldRestoreBottom) {
          scrollToBottom();
        } else {
          isGluedToBottomRef.current = false;
          container.scrollTop = Math.min(
            Math.max(0, restoredViewport.scrollTop),
            Math.max(container.scrollHeight - container.clientHeight, 0)
          );
          syncScrollState();
        }
        return;
      }

      scrollToBottom();
      return;
    }
    if (isGluedToBottomRef.current) {
      scrollToBottom();
      return;
    }

    const keptReadingAnchor = readingAnchor.restore(container);
    if (hasPrependedMessages && !keptReadingAnchor) {
      const heightDelta = container.scrollHeight - previousSnapshot.scrollHeight;
      container.scrollTop = previousSnapshot.scrollTop + heightDelta;
    }
    syncScrollState({ keepReadingAnchor: keptReadingAnchor });
  }, [
    hasTranscriptContent,
    props.pendingRequest,
    props.pendingMcpInteraction,
    props.pendingUserInput,
    props.pendingStatusText,
    props.prependAnchorId,
    props.runningTurnUsageText,
    props.restoredViewport,
    props.threadId,
    readingAnchor,
    scrollToBottom,
    syncScrollState,
    transcriptEntries,
    visibleItemCount,
  ]);

  useEffect(() => {
    requestOlderPageIfUnderflowing();
  }, [
    olderPageRequestSettledKey,
    requestOlderPageIfUnderflowing,
    transcriptEntries,
  ]);

  // Content updates change these callbacks. Keep the native subscription tied
  // to the DOM lifetime: reconnecting ResizeObserver requests another initial
  // notification even when the observed elements have not changed size.
  const resizeActionsRef = useRef({
    requestOlderPageIfUnderflowing,
    scrollToBottom,
    syncScrollState,
  });
  useLayoutEffect(() => {
    resizeActionsRef.current = {
      requestOlderPageIfUnderflowing,
      scrollToBottom,
      syncScrollState,
    };
  }, [requestOlderPageIfUnderflowing, scrollToBottom, syncScrollState]);
  const hasScrollContainer = hasTranscriptContent || hasPendingContent;

  useEffect(() => {
    const content = scrollContentRef.current;
    const container = scrollContainerRef.current;
    if (!content || !container || typeof ResizeObserver === "undefined") {
      return undefined;
    }

    const syncAfterLayout = () => {
      const { scrollToBottom, syncScrollState, requestOlderPageIfUnderflowing } = resizeActionsRef.current;
      if (isGluedToBottomRef.current) {
        scrollToBottom();
      } else {
        syncScrollState({ keepReadingAnchor: readingAnchor.restore(container) });
      }
      requestOlderPageIfUnderflowing();
    };
    const lastBlockSizes = new WeakMap<Element, number>();
    const observer = new ResizeObserver((entries) => {
      let blockChanged = !entries || entries.length === 0;
      if (entries && entries.length > 0) {
        let hadInitialObservation = false;
        for (const entry of entries) {
          const blockSize = entry.borderBoxSize?.[0]?.blockSize
            ?? entry.contentBoxSize?.[0]?.blockSize;
          if (blockSize === undefined) {
            blockChanged = true;
            continue;
          }
          const prev = lastBlockSizes.get(entry.target);
          if (prev !== blockSize) {
            lastBlockSizes.set(entry.target, blockSize);
            if (prev !== undefined) {
              blockChanged = true;
            } else {
              hadInitialObservation = true;
            }
          }
        }
        // Keep lastBlockSizes current during sidebar drags, then defer
        // scroll/render sync until the drag ends (subscribeSidebarResizing).
        if (isSidebarResizing()) {
          return;
        }
        if (!blockChanged && hadInitialObservation) {
          const snap = snapshotRef.current;
          if (
            snap === undefined
            || container.clientHeight !== snap.clientHeight
            || container.scrollHeight !== snap.scrollHeight
          ) {
            blockChanged = true;
          }
        }
        if (!blockChanged) {
          return;
        }
      } else if (isSidebarResizing()) {
        return;
      }
      syncAfterLayout();
    });
    observer.observe(content);
    observer.observe(container);
    const stopWatchingBlocks = readingAnchor.watchBlocks(content);

    // A decode can redistribute height between wrapped image lines without
    // resizing the content box. Check the same anchor for these loads too.
    let imageLayoutFrame: number | undefined;
    const onImageSettled = (event: Event) => {
      if (isGluedToBottomRef.current || imageLayoutFrame !== undefined
        || !(event.target instanceof HTMLImageElement)) return;
      imageLayoutFrame = requestAnimationFrame(() => {
        imageLayoutFrame = undefined;
        if (!isSidebarResizing()) syncAfterLayout();
      });
    };
    content.addEventListener("load", onImageSettled, true);
    content.addEventListener("error", onImageSettled, true);
    return () => {
      observer.disconnect();
      stopWatchingBlocks();
      content.removeEventListener("load", onImageSettled, true);
      content.removeEventListener("error", onImageSettled, true);
      if (imageLayoutFrame !== undefined) cancelAnimationFrame(imageLayoutFrame);
    };
  }, [hasScrollContainer, readingAnchor]);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return undefined;
    }
    return registerTranscriptBottomGlueDetacher(container, () => {
      disableBottomGlue();
      readingAnchor.clear();
    });
  }, [disableBottomGlue, hasScrollContainer, readingAnchor]);

  // A disclosure the operator clicks stays where it was clicked, whether it
  // was pinned to the top of the pane or was the last row of a transcript
  // following its bottom.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return undefined;
    }
    return installDisclosureAnchor(container, () => {
      disableBottomGlue();
      readingAnchor.clear();
    });
  }, [disableBottomGlue, hasScrollContainer, readingAnchor]);

  // When a sidebar drag ends, the pane has settled at its final width but the
  // ResizeObserver/onScroll handlers were paused throughout — re-sync the
  // scroll state once so glue-to-bottom and the scroll-edge fades are correct.
  useEffect(() => {
    return subscribeSidebarResizing((active) => {
      if (active) {
        return;
      }
      if (isGluedToBottomRef.current) {
        scrollToBottom();
      } else {
        const container = scrollContainerRef.current;
        syncScrollState({ keepReadingAnchor: container ? readingAnchor.restore(container) : false });
      }
    });
  }, [readingAnchor, scrollToBottom, syncScrollState]);

  if (props.loading && !hasTranscriptContent && !hasPendingContent) {
    return <p className="transcript-empty">Loading transcript…</p>;
  }

  if (props.error && !hasTranscriptContent && !hasPendingContent) {
    return <TranscriptError desktopApi={props.desktopApi} text={props.error} />;
  }

  if (!hasTranscriptContent && !hasPendingContent) {
    return <p className="transcript-empty">No thread history yet.</p>;
  }

  const content = (
    <div
      className="transcript-list"
      // Issue #240: scroll-edge fades. The fade gradients are always
      // mounted (so they can transition on opacity) but read these
      // attributes to decide whether to render visibly.
      //   - `data-fade-top="hidden"` when the scroll is at the very
      //     top (no content above, nothing to fade in from)
      //   - `data-fade-bottom="hidden"` when pinned to the bottom (no
      //     content below)
      data-fade-top={isAtTop ? "hidden" : "visible"}
      data-fade-bottom={hasContentBelow ? "visible" : "hidden"}
    >
      {props.error ? <TranscriptError desktopApi={props.desktopApi} text={props.error} /> : null}

      <div
        ref={scrollContainerRef}
        className="transcript-list__items"
        role="list"
        tabIndex={0}
        onFocus={(event) => {
          // A click focuses the scroller without :focus-visible, and Chromium
          // promotes it on the next keystroke, which ringed the whole pane.
          // Record how focus arrived so app.css rings only a keyboard arrival.
          if (event.target !== event.currentTarget) return;
          event.currentTarget.dataset.focusOrigin =
            event.currentTarget.matches(":focus-visible") ? "keyboard" : "pointer";
        }}
        onPointerDown={(event) => {
          // A click in the pane already holding keyboard focus hands it back
          // to the pointer; the next keyboard arrival resets it in onFocus.
          event.currentTarget.dataset.focusOrigin = "pointer";
          const container = event.currentTarget;
          const rect = container.getBoundingClientRect();
          if (event.clientX >= rect.left + container.clientWidth) disableBottomGlue();
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "End" && !event.shiftKey) {
            // Layout can already have clamped the viewport to the bottom,
            // so a deliberate End press may produce no scroll event.
            event.preventDefault();
            scrollToBottom();
          } else if (["ArrowUp", "PageUp", "Home"].includes(event.key)) {
            disableBottomGlue();
          }
        }}
        onTouchMove={disableBottomGlue}
        onWheel={(event) => {
          if (event.deltaY < 0) {
            disableBottomGlue();
            if (event.currentTarget.scrollTop <= LOAD_OLDER_THRESHOLD_PX) {
              requestOlderPage();
            }
          }
        }}
        onScroll={(event) => {
          // A sidebar drag can shift scrollTop via reflow/scroll-anchoring;
          // those aren't real navigations, so skip the re-sync until the drag
          // ends (the user can't scroll while holding the resize handle).
          if (isSidebarResizing()) {
            return;
          }
          if (!isGluedToBottomRef.current) readingAnchor.restore(event.currentTarget);
          syncScrollState({ fromScrollEvent: true });
          if (event.currentTarget.scrollTop <= LOAD_OLDER_THRESHOLD_PX) {
            requestOlderPage();
          }
        }}
      >
        {/*
          role="presentation" on the inner scroll wrapper removes it
          from the accessibility tree, letting the role="listitem"
          entries below appear as direct owned children of the
          role="list" scroll container above — which is what axe's
          aria-required-children rule looks for. Without this, the
          inner wrapper sits between the list role and its items in
          the a11y tree and the rule fails.
        */}
        <div ref={scrollContentRef} className="transcript-list__content" role="presentation">
          {visibleRows}
          {props.pendingStatusText || props.runningTurnUsageText ? (
            /*
              The thinking line is a live region (role="status"), and
              role="status" is not a permitted owned child of the
              role="list" above — axe's aria-required-children fails the
              whole list when it sits here bare. The listitem wrapper is
              the same `display: contents` shim the entries use, so the
              pending element stays a direct flex child of
              .transcript-list__content for layout, keeps its position in
              the DOM (the `:has(...:last-child)` bottom-padding rule in
              app.css keys off the wrapper), and keeps announcing.
            */
            <div
              className="transcript-list__item transcript-list__pending-item"
              role="listitem"
            >
              <div
                className={`transcript-list__pending${
                  props.pendingRemoteWork ? " transcript-list__pending--remote" : ""
                }`}
                role="status"
              >
                {props.pendingStatusText ? <ThinkingScanner /> : null}
                {props.pendingStatusText ? <span>{props.pendingStatusText}</span> : null}
                {props.runningTurnUsageText ? (
                  <span className="transcript-list__pending-usage">
                    {props.runningTurnUsageText}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
          {agentCommandsStatus ? (
            // Static on purpose: the turn is over, so no scanner and no live
            // region. The wrapper keeps the pending line's bottom-padding hook.
            <div
              className="transcript-list__item transcript-list__pending-item"
              role="listitem"
            >
              <div className="transcript-list__pending transcript-list__agent-commands">
                <span className="transcript-list__agent-commands-glyph" aria-hidden="true">&gt;_</span>
                <span className="transcript-list__agent-commands-text">
                  {agentCommandsStatus.command ? (
                    <>
                      <code className="transcript-list__agent-commands-command">
                        {agentCommandPreview(agentCommandsStatus.command).text}
                      </code>
                      {" "}
                      <span className="transcript-list__agent-commands-tail">is still running</span>
                    </>
                  ) : agentCommandsStatus.count === 1
                    ? "An agent command is still running"
                    : `${agentCommandsStatus.count} agent commands are still running`}
                </span>
                {props.onShowAgentCommands ? (
                  <button
                    className="transcript-list__agent-commands-link"
                    type="button"
                    onClick={props.onShowAgentCommands}
                  >
                    Actions
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          {props.pendingUserInput ? (
            <PendingQuestionnaire
              busy={props.pendingRequestBusy}
              state={props.pendingUserInput}
              onChange={(state) => {
                props.onPendingUserInputChange?.(state);
              }}
              onSubmit={async (state) => {
                await props.onSubmitPendingUserInput?.(state);
              }}
            />
          ) : null}
          {props.pendingMcpInteraction ? (
            <PendingMcpInteraction
              busy={props.pendingRequestBusy}
              state={props.pendingMcpInteraction}
              onChange={(state) => {
                props.onPendingMcpInteractionChange?.(state);
              }}
              onSubmit={async (state, action, persist, remember, mergeMethod, projectGrant) => {
                await props.onSubmitPendingMcpInteraction?.(state, action, persist, remember, mergeMethod, projectGrant);
              }}
            />
          ) : null}
          {props.pendingRequest ? (
            <div className="transcript-request" role="group" aria-label="Pending approval">
              <div className="transcript-request__header">
                <span className="chip chip--mode">
                  Approval needed
                </span>
                <span className="transcript-message__time">
                  {props.pendingRequest.params.acpMcpToolName
                    ? "MCP tool approval"
                    : props.pendingRequest.method}
                </span>
              </div>
              <ThreadMarkdown
                applications={props.applications}
                className="transcript-request__prompt"
                desktopApi={props.desktopApi}
                text={pendingRequestPrompt(
                  props.pendingRequest,
                  pendingApprovalContext,
                )}
                threadLinkSource={props.threadLinkSource}
              />
              <ApprovalDiffDisclosures context={pendingApprovalContext} />
              <div className="transcript-request__actions">
                {pendingRequestActions.map((action) => {
                  const presentation = pendingRequestActionPresentation(action);
                  return (
                    <button
                      aria-label={presentation.detail ? action.label : undefined}
                      className={[
                        "button",
                        action.style === "primary" ? "button--primary" : "button--ghost",
                        presentation.detail
                          ? "transcript-request__action--detailed"
                          : "",
                      ].filter(Boolean).join(" ")}
                      disabled={props.pendingRequestBusy}
                      key={action.id}
                      title={presentation.detail ? action.label : undefined}
                      type="button"
                      onClick={() => {
                        void props.onRespondToPendingRequest?.(action);
                      }}
                    >
                      <span className="transcript-request__action-label">
                        {presentation.label}
                      </span>
                      {presentation.detail ? (
                        <code className="transcript-request__action-detail">
                          {presentation.detail}
                        </code>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Scroll-edge fade overlays (issue #240). Always rendered so
          they can opacity-transition; visibility driven by
          `data-fade-*` on the wrapper. */}
      <div
        aria-hidden="true"
        className="transcript-list__fade transcript-list__fade--top"
      />
      <div
        aria-hidden="true"
        className="transcript-list__fade transcript-list__fade--bottom"
      />

      {hasContentBelow ? (
        <button
          className="button button--ghost transcript-list__scroll-bottom"
          type="button"
          aria-label="Jump to latest message"
          onClick={() => {
            scrollToBottom();
          }}
        >
          <span className="transcript-list__scroll-bottom-icon" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
  return <TranscriptPrContextProvider thread={props.prContextThread}>{content}</TranscriptPrContextProvider>;
}
