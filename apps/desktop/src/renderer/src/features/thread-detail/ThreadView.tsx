import type { TaskThread } from "@pwragent/shared/assigned-agents";
import { ThreadSetup } from "../../components/personas/SetupProposalCard";
import type { OpenSetupSettings } from "../../components/personas/SetupRemedies";
import { ThreadDelegations, useDelegationResultJump } from "../../components/personas/ThreadDelegations";
import { transcriptDirectoryPaths } from "../../lib/transcript-directory-paths";
import {
  assertNever,
  parseTranscriptImageUrl,
} from "@pwragent/shared/transcript-image-sources";
import type { CodexSkillProfile } from "@pwragent/shared/contracts/codex-skill-profiles";
import type { ActiveDictationProvider } from "../../../../shared/audio-transcription";
import { ContinueAfterStatus } from "../thread-dependencies/ContinueAfterStatus";
import { ThreadVerifyRecovery } from "../factory/FactoryVerifyRecovery";
import { TurnRecoveryBanner } from "./TurnRecoveryBanner";
import type {
  AppServerThreadTurnRecoveryStatus,
  ThreadTurnRecoveryAction,
} from "@pwragent/shared/turn-recovery";
import type { ModelRoutingNotification } from "./model-routing-activity";
import {
  applyProtocolActivityNotice,
  NO_PROTOCOL_ACTIVITY_ENTRIES,
  protocolActivityEntriesAtTurnEnd,
  type ProtocolActivityNotice,
} from "./protocol-activity-entries";
import {
  buildProviderResponseBlockEntry,
  readProviderResponseBlockNotification,
} from "@pwragent/shared/provider-response-block";
import { parseRemoteOperatorItemKey } from "@pwragent/shared/contracts/operator-requests";
import {
  createThreadArtifactsCollector,
  createThreadOutputFilesCollector,
  type ThreadArtifactsCollector,
} from "./thread-artifacts-collector";
import { supportsThreadOutputFiles } from "./thread-output-files";
import { threadTodoThreadKey } from "@pwragent/shared/contracts/thread-todos";
import { StartupTiming } from "../composer/StartupTiming";
import { ThreadStartupSteps } from "./ThreadStartupSteps";
import { LaunchpadFirstTurnError, LaunchpadStartupCancelledError } from "../../lib/launchpad-creation-client";
import { useThreadPortsDock } from "../federation/useThreadPortsDock";
import { OpenThreadLinkProvider, useThreadLinks } from "../federation/thread-links";
import { useThreadLinks as useAppThreadLinks } from "../../lib/thread-links";
import type { BackgroundTerminalsViewProps } from "./BackgroundTerminalsView";
import type { AgentCommandsStatus } from "../../lib/useThreadSessionState";
import type { TranscriptReadFailure } from "../../lib/transcript-read-failure";
import { useEventCallback } from "../../lib/useEventCallback";
import { useThreadTerminalLayout } from "./useThreadTerminalLayout";
import type { TerminalPlacement } from "./terminal-dock";
import { useIncrementalMarkdownRenderer } from "../../lib/markdown-rendering-options";
import { useDismissedOperatorQuestions } from "../operator-requests/useDismissedOperatorQuestions";
import type { NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import { applyLaunchpadEnvironmentSetupProgress, type LaunchpadEnvironmentSetupProgress } from "../../lib/launchpad-setup-progress";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Dispatch,
  type SetStateAction,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type {
  MoveThreadToMainCheckoutResponse,
  RecreateThreadWorktreeRequest,
  RecreateThreadWorktreeResponse,
  AppServerPendingRequestNotification,
  AppServerReviewTarget,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadImagePart,
  AppServerThreadMessageEntry,
  AppServerThreadMessagePart,
  AppServerThreadPlanEntry,
  AppServerThreadPlanStep,
  AppServerThreadTurnMetadata,
  AppServerTransientThreadMessageEntry,
  AppServerTurnInputItem,
  AppServerThreadReplayPagination,
  AppServerSkillSummary,
  CodexEnvironmentActionRun,
  HandoffThreadWorkspaceRequest,
  ThreadExecutionMode,
  ThreadCompactionRecord,
  ThreadTokenMiserAccounting,
  ThreadWorkspaceHandoffDirection,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  SetThreadCheckoutHibernationResponse,
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerCollaborationModeRequest, CodexEnvironmentSetupProgressEvent, CodexEnvironmentStartupFailure, ThreadRewindMode } from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  DesktopApplicationsSnapshot,
  DesktopChatReplyComposer,
  DesktopProviderModelDefaults,
  DesktopProviderThreadModelMigration,
  DesktopTerminalDock,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { FederationRemoteTarget, FederationTarget } from "@pwragent/shared/contracts/federation";
import type { MessagingChannelKind } from "@pwragent/shared/contracts/messaging";
import type { ThreadPricingSummary, ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { threadReviewTodo, type ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { ToolOutputIncidentExplorerLens } from "@pwragent/shared/contracts/tool-output-incidents";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { isBranchDrifted } from "@pwragent/shared/contracts/branch-drift";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import { codexItemTimes } from "@pwragent/shared/codex-protocol-items";
import { parseCodexAsyncQuestionReply } from "@pwragent/shared/codex-async-questions";
import {
  PWRSNAP_MCP_CONNECTION_ID,
  BOAT_MCP_CONNECTION_ID,
  PWRGIT_MCP_CONNECTION_ID,
} from "@pwragent/shared/contracts/mcp-connections";
import {
  readCodexEnvironmentActionRuns,
  withoutSupersededCodexEnvironmentActionRuns,
} from "@pwragent/shared/codex-environment-action-runs";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadProviderCommand } from "../../lib/useThreadSkills";
import {
  agentEventMatchesThread,
  federationTargetsEqual,
  threadSummaryIdentityKey,
  threadSupportsFederationCapability,
} from "../../lib/federated-thread-events";
import { QUESTIONNAIRE_ANSWER_IMAGES_UNSUPPORTED_MESSAGE } from "../../../../shared/questionnaire-answer-images";
import { ThreadTodoStack } from "../thread-todos/ThreadTodoStack";
import type { ThreadTodoReviewSetup } from "../thread-todos/ThreadTodoCard";
import { useQueuedReviewTodoIds } from "../thread-todos/queued-review-todos";
import type { ThreadTodoRevealRequest } from "../thread-todos/thread-todo-reveal";
import { beginSendingTodoHere } from "../thread-todos/sending-here-todos";
import type {
  ThreadTodoDoHereHooks,
  ThreadTodoDoHereOptions,
  ThreadTodoResolveOptions,
  ThreadTodosView,
} from "../thread-todos/thread-todos-view";
import { useCelestialIcons } from "../../lib/useCelestialIcons";
import { useModalDialog } from "../../lib/useModalDialog";
import { CelestialWatermark } from "../../components/CelestialWatermark";
import {
  composerSlotKey,
  launchpadComposerScope,
  nextComposerSlotLineage,
  threadComposerScope,
  type ComposerSlotLineage,
} from "./composer-slot";
import { buildThreadOwnerKey, readRendererFederationLabel, readRendererFederationTarget } from "../../lib/federation-window";
import { AllMachinesStaleBanner } from "../federation/AllMachinesControls";
import { useBackendSummaries } from "../../lib/useBackendSummaries";
import { isThreadRemoteWorkHere } from "../navigation/ThreadRowStatus";
import type { IntegratedTerminalsController } from "../../lib/useIntegratedTerminals";
import type { ThreadContextWindowState, ThreadViewportState } from "../../lib/useThreadSessionState";
import type { PendingForkEnvironmentSetup, PendingLaunchpadCreation, ThreadWorkspaceMode } from "../../lib/useThreadNavigation";
import { useTranscriptWindow } from "./useTranscriptWindow";
import { formatBackendLabel } from "../../lib/backend-label";
import { formatOwnerProviderLabel } from "../../lib/thread-provider-label";
import {
  resolveThreadViewOfflineNotices,
  type RemotePeerOfflineNotice,
  type RemotePeerOfflineState,
} from "../../lib/federation-peer-offline";
import { resolvePreferredEditor } from "../../lib/preferred-application";
import { backendDefaultModel } from "@pwragent/shared/model-defaults";
import { Composer, type ComposerProps, type ComposerReviewSetup } from "../composer/Composer";
import { ComposerTerminalToggle } from "../composer/ComposerTerminalToggle";
import { useThreadArtifactReviewer } from "./useThreadArtifactReviewer";
import { usePlanReviewHandlers } from "./usePlanReviews";
import type { EnvironmentSetupRowModel } from "../composer/EnvironmentSetupRow";
import {
  describeLaunchpadMachineOffline,
  type LaunchpadMachineControl,
  type MachineChipValue,
} from "../composer/LaunchpadMachineChip";
import type { ComposerDraftStore } from "../composer/useComposerDraftStore";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { ThreadContextPanel } from "./ThreadContextPanel";
import type { ProviderStatusHostContext } from "./context-panels/ProviderStatusPanel";
import type {
  WorkspaceHandoffAvailability,
  WorkspaceHandoffRequest,
} from "../composer/thread-workspace";
import type { DecisionSetupSettings } from "./context-panels/DecisionsPanel";
import { ArrowRightToLineIcon } from "../../icons/ArrowRightToLineIcon";
import {
  DEFAULT_CONTEXT_TAB,
  DEFAULT_ACTION_RUNS_DOCK,
  DEFAULT_THREAD_PORTS_DOCK,
  DEFAULT_EDITED_FILES_DOCK,
  DEFAULT_LAUNCHPAD_CONNECTIONS_DOCK,
  type ActionRunsDock,
  type ThreadPortsDock,
  type ChangesReveal,
  type ChangesRevealSection,
  type ContextTabId,
  type EditedFilesDock,
  type LaunchpadConnectionsDock,
} from "./context-panels/context-tab";
import {
  createEditedFileGroupsCollector,
  type EditedFileGroupsCollector,
} from "./edited-file-groups";
import { useEditCommitStates } from "./useEditCommitStates";
import type { HistoryNavControls } from "../chrome/HistoryNavButtons";
import type { MastheadActionsProps } from "../chrome/MastheadActions";
import { transcriptWindowIn } from "./transcript-window-navigation";
import { ThreadFindBar } from "./ThreadFindBar";
import { TranscriptReviewActionContext } from "./TranscriptReviewActionContext";
import { SavePromptHost } from "../saved-prompts/SavePrompt";
import { TranscriptTerminalActionContext } from "./TranscriptTerminalActionContext";
import {
  ThreadHeader,
  type StarMapToggleControls,
  type ThreadTitleRenameControls,
} from "./ThreadHeader";
import type { ThreadHeaderProject } from "./ThreadHeaderProjectCrumb";
import type { FederationThreadTarget } from "../chrome/federation-thread-targets";
import type {
  CheckFederationTargetProject,
  FederationProjectDirectory,
} from "../chrome/useFederationProjectStates";
import { ThreadWarnings } from "./ThreadWarnings";
import { DayOneLaunchpadHero } from "./DayOneLaunchpadHero";
import { SecondThreadWorktreePrompt } from "./SecondThreadWorktreePrompt";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import {
  hasCompletedAssistantResponse,
  hasRegisteredProjectDirectory,
  shouldShowDayOneEmptyHero,
  shouldShowSecondThreadWorktreePrompt,
} from "../onboarding/startup-landing";
import { ThreadPlaceholderHeader } from "./ThreadPlaceholderHeader";
import { ImageLightbox } from "./ImageLightbox";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { TranscriptError } from "./TranscriptError";
import { TranscriptList, transcriptItemBox } from "./TranscriptList";
import { detachTranscriptBottomGlue } from "./transcript-scroll-fit";
import { useThreadLaunchedTodos } from "./useThreadLaunchedTodos";
import { TranscriptMessage } from "./TranscriptMessage";
import { ThreadRewindConfirm, type ThreadRewindPreview } from "./ThreadRewindConfirm";
import {
  FORK_IN_PROGRESS_REASON,
  latestAnswerId,
  resolveTurnForkAvailability,
  turnForkControlFor,
} from "./thread-fork-from-turn";
import {
  collectRewindableMessageIds,
  rewoundPrompt,
  summarizeThreadRewind,
  type RewoundPrompt,
  type ThreadRewindSummary,
} from "./thread-rewind";
import { isPlanTextStreaming, withStreamingPlanText } from "./live-plan-text";
import { LiveWorkRail } from "./LiveWorkRail";
import {
  McpInventoryPanel,
  type McpInventoryPanelRequest,
} from "./McpInventoryPanel";
import {
  PwrSnapConnectionPrompt,
  pwrSnapConnectionIds,
} from "./PwrSnapConnectionPrompt";
import {
  McpAccessPanel,
  ThreadMcpAccessPanel,
  useThreadMcpConnectionCount,
  supportsThreadMcpAccess,
} from "./McpAccessPanel";
import {
  PwrGitConnectionPrompt,
  pwrGitConnectionIds,
} from "./PwrGitConnectionPrompt";
import { BoatConnectionPrompt, boatConnectionIds } from "./BoatConnectionPrompt";
import type { PendingQuestionnaireState } from "@pwragent/shared/questionnaire";
import type { PendingMcpInteractionState } from "@pwragent/shared/mcp-elicitation";
import { usePendingRequestControls } from "./usePendingRequestControls";
import { segmentedTranscriptDisplay } from "../../lib/segmented-transcript";
import { ThreadLockCard } from "../thread-lock/ThreadLockCard";
import {
  MissingWorktreeCard,
  WorkspaceRecoveryNotice,
  type WorkspaceRecoveryOutcome,
} from "../workspace-recovery/MissingWorktreeCard";
import { ArchivedThreadCard } from "../workspace-recovery/ArchivedThreadCard";
import { useClaudeSessionRecovery } from "../workspace-recovery/useClaudeSessionRecovery";
import { HibernatedCheckoutCard } from "../workspace-recovery/HibernatedCheckoutCard";
import { ThreadLockDialog } from "../thread-lock/ThreadLockDialog";

import {
  collectThreadImageGallery,
  threadGalleryImageMatches,
} from "./thread-image-gallery";

const noop = (): void => {};


function formatSetupStatus(progress?: LaunchpadEnvironmentSetupProgress): {
  heading: string;
  label: string;
  tone: "failed" | "running" | "success";
} {
  if (!progress || progress.status === "starting" || progress.status === "running") {
    return {
      heading: "Running environment setup",
      label: "Running",
      tone: "running",
    };
  }
  if (progress.status === "completed") {
    if (progress.exitCode === undefined) {
      return {
        heading: "Environment setup complete",
        label: "Success",
        tone: "success",
      };
    }
    if (progress.exitCode === 0) {
      return {
        heading: "Environment setup complete",
        label: "Success (exit code 0)",
        tone: "success",
      };
    }
    return {
      heading: "Environment setup failed",
      label: `Failed (exit code ${progress.exitCode})`,
      tone: "failed",
    };
  }
  if (progress.exitCode !== undefined) {
    return {
      heading: "Environment setup failed",
      label: `Failed (exit code ${progress.exitCode})`,
      tone: "failed",
    };
  }
  return {
    heading: "Environment setup failed",
    label: "Failed",
    tone: "failed",
  };
}

/**
 * Where a setup run stands, for the composer band's setup row. A clean exit
 * retires the row (the environment chip already shows the result), so only
 * a live run and a failure have a state.
 */
function describeSetupProgressRowStatus(
  progress?: LaunchpadEnvironmentSetupProgress,
): EnvironmentSetupRowModel["status"] | undefined {
  if (!progress) {
    return undefined;
  }
  const { tone } = formatSetupStatus(progress);
  return tone === "success" ? undefined : tone;
}

/** The fields a setup row reads straight off a progress stream. */
function setupRowFieldsFromProgress(progress: LaunchpadEnvironmentSetupProgress) {
  return {
    environmentId: progress.environmentId,
    environmentName: progress.environmentName,
    command: progress.command,
    cwd: progress.cwd,
    output: progress.output,
    error: progress.error,
    exitCode: progress.exitCode,
    durationMs: progress.durationMs,
    startedAt: progress.startedAt,
  } satisfies Partial<EnvironmentSetupRowModel>;
}

function PendingThreadStartContent(props: {
  creation: PendingLaunchpadCreation;
  desktopApi?: DesktopApi;
  message: AppServerThreadMessageEntry;
  skills: AppServerSkillSummary[];
}) {
  const { creation, desktopApi, message, skills } = props;
  const progress = creation.setupProgress;
  return (
    <div className="thread-view__launchpad-composer is-materializing">
      <div className="thread-view__launchpad-transcript">
        <article className="launchpad-submitted-message" aria-label="Submitted message">
          <div className="transcript-list__content">
            <TranscriptMessage desktopApi={desktopApi} message={message} parentThreadId="" skills={skills} />
          </div>
        </article>
        <div className="transcript-panel transcript-panel--pending" role="status">
          <div className="launchpad-pending">
            <p className="launchpad-pending__timing"><StartupTiming submittedAt={creation.submittedAt} startedAt={creation.submittedAt} compact /></p>
            {creation.stages?.length ? (
              <ThreadStartupSteps stages={creation.stages} backend={creation.launchpad.backend} />
            ) : null}
          </div>
        </div>
        {progress ? (
          <LaunchpadEnvironmentSetupPending
            command={progress.command}
            confirmedCwd={progress.cwd}
            cwd={progress.cwd}
            desktopApi={desktopApi}
            directoryLabel={creation.directoryLabel}
            environmentName={progress.environmentName}
            progress={progress}
          />
        ) : null}
      </div>
    </div>
  );
}

function LaunchpadEnvironmentSetupPending(props: {
  command?: string;
  confirmedCwd?: string;
  cwd?: string;
  desktopApi?: Pick<DesktopApi, "copyText">;
  directoryLabel: string;
  environmentName?: string;
  progress?: LaunchpadEnvironmentSetupProgress;
}) {
  const output = props.progress?.output ?? "";
  const error = props.progress?.error;
  const renderedOutput = `${output}${error ? `\n${error}` : ""}`;
  const status = formatSetupStatus(props.progress);
  const outputRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const outputNode = outputRef.current;
    if (!outputNode) {
      return;
    }
    outputNode.scrollTop = outputNode.scrollHeight;
  }, [error, output]);

  return (
    <section
      className="transcript-panel transcript-panel--pending transcript-panel--setup"
      aria-label="Preparing transcript"
    >
      <div className="launchpad-pending launchpad-pending--setup">
        <div className="launchpad-pending__header">
          <div>
            <p className="eyebrow">Preparing transcript</p>
            <h3>{status.heading}</h3>
          </div>
          <span
            className={`launchpad-pending__status launchpad-pending__status--${status.tone}`}
          >
            {status.label}
          </span>
        </div>
        <dl className="launchpad-pending__meta">
          <div>
            <dt>Environment</dt>
            <dd>{props.environmentName ?? "Selected environment"}</dd>
          </div>
          <div>
            <dt>Workspace</dt>
            <dd>{props.directoryLabel}</dd>
          </div>
          {props.cwd ? (
            <div className="launchpad-pending__meta-path">
              <dt className="launchpad-pending__meta-label">
                <span>Path</span>
                {props.confirmedCwd ? (
                  <TranscriptCopyButton
                    className="transcript-copy-button--setup"
                    desktopApi={props.desktopApi}
                    label="Copy setup path"
                    text={props.confirmedCwd}
                  />
                ) : null}
              </dt>
              <dd>{props.cwd}</dd>
            </div>
          ) : null}
        </dl>
        <div className="launchpad-pending__command" aria-label="Setup command">
          <div className="launchpad-pending__section-header">
            <div className="launchpad-pending__command-label">Command</div>
            {props.command ? (
              <TranscriptCopyButton
                className="transcript-copy-button--setup"
                desktopApi={props.desktopApi}
                label="Copy setup command"
                text={props.command}
              />
            ) : null}
          </div>
          <pre>
            <code>{props.command ? `$ ${props.command}` : "$"}</code>
          </pre>
        </div>
        <details className="launchpad-pending__output" aria-label="Setup output" open>
          <summary className="launchpad-pending__section-header">
            <div className="launchpad-pending__command-label">
              {error ? "Output and errors" : "Output"}
            </div>
            {renderedOutput ? (
              <TranscriptCopyButton
                className="transcript-copy-button--setup"
                desktopApi={props.desktopApi}
                label={error ? "Copy setup output and errors" : "Copy setup output"}
                text={renderedOutput}
              />
            ) : null}
          </summary>
          <pre ref={outputRef}>
            <code>{renderedOutput || "Waiting for output..."}</code>
          </pre>
        </details>
      </div>
    </section>
  );
}

function LaunchpadMaterializeFailure(props: {
  directoryLabel: string;
  error: string;
  onClose: () => void;
}) {
  return (
    <section
      className="transcript-panel transcript-panel--pending"
      aria-label="Thread launch failed"
    >
      <div className="launchpad-pending">
        <div className="launchpad-pending__header">
          <div>
            <p className="eyebrow">Thread launch failed</p>
            <h3>Could not start {props.directoryLabel}</h3>
          </div>
          <button
            className="button button--ghost"
            type="button"
            onClick={props.onClose}
          >
            Close
          </button>
        </div>
        <div className="launchpad-pending__output" aria-label="Launch error">
          <div className="launchpad-pending__command-label">Error</div>
          <pre>
            <code>{props.error}</code>
          </pre>
        </div>
      </div>
    </section>
  );
}

function buildInputFromOptimisticUserMessage(
  optimisticUserMessage: NavigationThreadSummary["optimisticUserMessage"],
): AppServerTurnInputItem[] {
  if (!optimisticUserMessage) {
    return [];
  }

  const text = optimisticUserMessage.text.trim();
  return [
    ...(text ? [{ type: "text" as const, text }] : []),
    ...(optimisticUserMessage.imageParts ?? []).map((imagePart) => ({
      type: "image" as const,
      url: imagePart.url,
    })),
  ];
}

function arePlanEntriesEquivalent(
  left: AppServerThreadPlanEntry,
  right: AppServerThreadPlanEntry
): boolean {
  const leftMarkdown = (left.markdown ?? "").trim();
  const rightMarkdown = (right.markdown ?? "").trim();
  if (leftMarkdown || rightMarkdown) {
    return leftMarkdown === rightMarkdown;
  }

  if (left.steps.length !== right.steps.length) {
    return false;
  }

  if ((left.explanation ?? "").trim() !== (right.explanation ?? "").trim()) {
    return false;
  }

  return left.steps.every((step, index) => {
    const other = right.steps[index];
    return other?.status === step.status && other.step === step.step;
  });
}

function getPlanNotificationItemId(params: Record<string, unknown>): string | undefined {
  if (typeof params.itemId === "string") {
    return params.itemId;
  }

  if (
    typeof params.item === "object" &&
    params.item !== null &&
    "id" in params.item &&
    typeof params.item.id === "string"
  ) {
    return params.item.id;
  }

  return undefined;
}

function getPlanNotificationTurnId(params: Record<string, unknown>): string | undefined {
  return typeof params.turnId === "string"
    ? params.turnId
    : typeof params.turnId === "string"
      ? params.turnId
      : undefined;
}

function isCompletedPlanItem(params: Record<string, unknown>): params is {
  item: { type: string; text?: unknown; markdown?: unknown };
} {
  return (
    typeof params.item === "object" &&
    params.item !== null &&
    "type" in params.item &&
    typeof params.item.type === "string" &&
    params.item.type.trim().toLowerCase() === "plan"
  );
}

function readCompletedPlanMarkdown(params: Record<string, unknown>): string | undefined {
  if (!isCompletedPlanItem(params)) {
    return undefined;
  }

  const markdown =
    typeof params.item.markdown === "string"
      ? params.item.markdown
      : typeof params.item.text === "string"
        ? params.item.text
        : "";
  const trimmed = markdown.trim();
  return trimmed || undefined;
}

function normalizeLivePlanSteps(value: unknown): AppServerThreadPlanStep[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry): AppServerThreadPlanStep[] => {
    if (typeof entry !== "object" || entry === null) {
      return [];
    }

    const stepRecord = entry as Record<string, unknown>;
    const step = typeof stepRecord.step === "string" ? stepRecord.step.trim() : "";
    if (!step) {
      return [];
    }

    const rawStatus =
      typeof stepRecord.status === "string" ? stepRecord.status.trim().toLowerCase() : "";
    const status: AppServerThreadPlanStep["status"] =
      rawStatus === "completed"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "inprogress"
          ? "in_progress"
          : "pending";

    return [{ step, status }];
  });
}

function buildLiveTurnMetadata(params: {
  turnId?: string;
  activeTurnStartedAt?: number;
  completedAt?: number;
  durationMs?: number;
  status?: AppServerThreadTurnMetadata["status"];
}): AppServerThreadTurnMetadata | undefined {
  if (!params.turnId) {
    return undefined;
  }

  return {
    id: params.turnId,
    status: params.status ?? "in_progress",
    ...(params.activeTurnStartedAt ? { startedAt: params.activeTurnStartedAt } : {}),
    ...(params.completedAt ? { completedAt: params.completedAt } : {}),
    ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {}),
  };
}

function normalizeNotificationTimestamp(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }

  return value < 1_000_000_000_000 ? value * 1_000 : value;
}

function normalizeNotificationDuration(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function buildTerminalLiveTurnMetadata(params: {
  activeTurnStartedAt?: number;
  fallbackTurnId?: string;
  status: Exclude<AppServerThreadTurnMetadata["status"], "in_progress" | undefined>;
  turn?: {
    id?: unknown;
    startedAt?: unknown;
    completedAt?: unknown;
    durationMs?: unknown;
  };
}): AppServerThreadTurnMetadata | undefined {
  const turnId =
    typeof params.turn?.id === "string" && params.turn.id.trim()
      ? params.turn.id
      : params.fallbackTurnId;

  return buildLiveTurnMetadata({
    turnId,
    activeTurnStartedAt:
      normalizeNotificationTimestamp(params.turn?.startedAt) ?? params.activeTurnStartedAt,
    completedAt: normalizeNotificationTimestamp(params.turn?.completedAt) ?? Date.now(),
    durationMs: normalizeNotificationDuration(params.turn?.durationMs),
    status: params.status,
  });
}

function activityContainsDiff(
  candidate: AppServerThreadActivityEntry,
  pendingEntry: AppServerThreadActivityEntry
): boolean {
  return pendingEntry.details.every((pendingDetail) => {
    const pendingFileDiff = pendingDetail.fileDiff;
    if (!pendingFileDiff) {
      return false;
    }

    return candidate.details.some((detail) => {
      const candidateFileDiff = detail.fileDiff;
      if (!candidateFileDiff) {
        return false;
      }

      if (pendingFileDiff.diff) {
        return candidateFileDiff.diff === pendingFileDiff.diff;
      }

      if (!pendingFileDiff.diffRef) {
        return false;
      }

      const sameFile =
        pendingDetail.path && detail.path
          ? pendingDetail.path === detail.path
          : pendingDetail.label === detail.label;
      return (
        sameFile &&
        candidateFileDiff.kind === pendingFileDiff.kind &&
        candidateFileDiff.additions === pendingFileDiff.additions &&
        candidateFileDiff.removals === pendingFileDiff.removals
      );
    });
  });
}

function activityHasFileDiff(entry: AppServerThreadActivityEntry | undefined): boolean {
  return Boolean(entry?.details.some((detail) => detail.fileDiff));
}

export type ThreadViewProps = {
  /**
   * Replaces "Select a thread" while no thread, launchpad or fork is shown.
   * App passes the agent setup here when the profile has no agent, so an
   * empty window always shows its next step.
   */
  emptyContent?: ReactNode;
  /** Header title for the empty state; "Pick a Thread" by default. */
  emptyTitle?: string;
  activeFederationOwnerLabel?: string;
  activeFederationTarget?: FederationRemoteTarget;
  activeTurnConfirmed?: boolean;
  activeTurnId?: string;
  activeTurnStartedAt?: number;
  /**
   * Live integrated-terminal state, owned by App so it survives this
   * component's unmounts. See `useIntegratedTerminals`.
   */
  terminals: IntegratedTerminalsController;
  terminalSlotRef?: (slot: HTMLDivElement | null) => void;
  /** The Terminal position setting (Settings → General → Appearance). */
  terminalDock?: DesktopTerminalDock;
  /** Where the open thread's terminal shows, after the window-width
   *  fallback. App hands it to the terminal panel. */
  onTerminalPlacementChange?: (placement: TerminalPlacement) => void;
  addOptimisticReviewEntry?: (displayText: string) => string;
  bindOptimisticReviewEntryToTurn?: (id: string, turnId: string) => void;
  beginReviewSubmission?: () => (() => void) | undefined;
  addOptimisticUserMessage: (
    text: string,
    imageParts?: AppServerThreadImagePart[]
  ) => string;
  bindOptimisticUserMessageToTurn?: (id: string, turnId: string) => void;
  backendError?: string;
  backends: BackendSummary[];
  providerHost?: ProviderStatusHostContext;
  onOpenProviderSettings?: (focus?: string) => void;
  onRequestAntigravityQuota?: () => void;
  applications?: DesktopApplicationsSnapshot;
  codexFastAllowed?: boolean;
  providerModelDefaults?: Record<string, DesktopProviderModelDefaults>;
  providerThreadMigrations?: Record<
    string,
    DesktopProviderThreadModelMigration
  >;
  clearPendingRequest: (requestId: string, nextStatus?: string) => void;
  composerDisabled: boolean;
  /**
   * The selected thread's configuration (its detail read) has loaded. Until
   * then the thread is only its sidebar row, which leaves out the
   * environment and other Details-bound settings.
   */
  threadConfigurationReady?: boolean;
  threadConfigurationPreview?: ComposerProps["threadConfigurationPreview"];
  workspaceActionsBlocked?: boolean;
  /** Opens Settings → Environments on a workspace, from the Environment chip. */
  onEditEnvironments?: (workspacePath: string) => void;
  launchpadConfigurationReady?: boolean;
  launchpadConfigurationError?: string;
  onReloadLaunchpadConfiguration?: () => Promise<void>;
  composerDraftStore?: ComposerDraftStore;
  composerImplementation?: DesktopChatReplyComposer;
  desktopApi?: DesktopApi;
  /**
   * Unscoped local-instance API for window chrome (`ThreadHeader` /
   * `ThreadPlaceholderHeader` -> `FederationStatusControl`, `MessagingStatusBar`)
   * and local display metadata. Stays live even when `desktopApi` is suspended
   * because the focused remote thread's peer is offline or Federation is stopped.
   */
  localDesktopApi?: DesktopApi;
  /** Set when the active remote peer cannot be reached (or Federation is stopped). */
  remotePeerOffline?: RemotePeerOfflineState;
  initialLoadDurationMs?: number;
  launchpadError?: string;
  onClearLaunchpadError?: () => void;
  onShowNotice?: (notice: AppNoticeToastNotice) => void;
  onForkThread?: ComposerProps["onForkThread"];
  onCreateSubthread?: ComposerProps["onCreateSubthread"];
  readThreadWorktreeAvailability?: ComposerProps["readThreadWorktreeAvailability"];
  onProviderSelected?: (
    backend: NavigationLaunchpadDraft["backend"],
  ) => BackendSummary | undefined | Promise<BackendSummary | undefined>;
  loading: boolean;
  loadingMore: boolean;
  messageCount: number;
  autoCompaction?: ComposerProps["autoCompaction"];
  turnRecovery?: AppServerThreadTurnRecoveryStatus;
  onControlTurnRecovery?: (action: ThreadTurnRecoveryAction) => Promise<void>;
  contextWindow?: ThreadContextWindowState;
  pricing?: {
    compactions?: ThreadCompactionRecord[];
    lines: ThreadUsageLineRecord[];
    summaries: ThreadPricingSummary[];
  };
  tokenMiserAccounting?: ThreadTokenMiserAccounting;
  researchEnabled?: boolean;
  pricingDisplayOptions?: {
    codexCredits: boolean;
    usd: boolean;
  };
  threadPricingSummaryEnabled?: boolean;
  pendingAssistantMessage?: AppServerThreadMessageEntry;
  transientMessage?: AppServerTransientThreadMessageEntry;
  transientMessages?: AppServerTransientThreadMessageEntry[];
  pendingMcpInteraction?: PendingMcpInteractionState;
  pendingRequest?: AppServerPendingRequestNotification;
  pendingUserInput?: PendingQuestionnaireState;
  pendingStatusText?: string;
  runningTurnUsageText?: string;
  threadBusy?: boolean;
  backgroundTerminals?: BackgroundTerminalsViewProps;
  agentCommandsStatus?: AgentCommandsStatus;
  pastedImageMaxPatches?: number;
  pdfAnalysisEnabled?: boolean;
  /** Settings -> General -> Reviews: whether a new review panel opens with Auto-fix on. */
  reviewAutoFixDefault?: boolean;
  /** Token Miser experiment availability gate. */
  tokenMiserCaptureEnabled?: boolean;
  tokenMiserEnabled?: boolean;
  /** Inherited Token Miser state when a thread has no explicit override. */
  tokenMiserDefaultEnabled?: boolean;
  monitorJobSuggestionsDefaultEnabled?: boolean;
  platform?: string;
  selectedDirectory?: NavigationDirectorySummary;
  /** The owner's read of each of the selected thread's folders. */
  selectedWorkspaceDirectories?: NavigationSelectedDetailResponse["workspaceDirectories"];
  selectedLaunchpad?: NavigationLaunchpadDraft;
  launchpadMachine?: LaunchpadMachineControl;
  /** The selected thread's machine, for the header; see `ThreadHeader`. */
  threadMachine?: MachineChipValue;
  /** All Machines names the machine a reply runs on in the composer. */
  replyMachineLabel?: string;
  /** Shown in All Machines window to jump into a remote thread's peer viewer. */
  openInOwnerWindow?: {
    label: string;
    onOpen: () => void;
  };
  /** Shown in All Machines window when the selected thread's owner is stale. */
  staleOwnerNotice?: {
    machineLabel: string;
    staleSinceMs?: number;
  };
  selectedThread?: NavigationThreadSummary;
  threads?: NavigationThreadSummary[];
  pendingForkEnvironmentSetup?: PendingForkEnvironmentSetup;
  composerCovered?: boolean;
  dictationAvailable?: boolean;
  dictationProvider?: ActiveDictationProvider;
  suppressBranchDriftDialog?: boolean;
  fullAccessRiskWarningDismissed?: boolean;
  backgroundPrPollingEnabled?: boolean;
  prAutoDispatchAllowed?: boolean;
  watchMergeBuildsDefault?: boolean;
  /**
   * Project-directory picker (issue #223) — surfaced in the launchpad
   * composer when no thread is selected yet. Rendering happens inside
   * `Composer.tsx`; we just plumb the data and callbacks through.
   */
  directories?: NavigationDirectorySummary[];
  pickDirectoryError?: string;
  pickingDirectory?: boolean;
  onSelectDirectoryFromPicker?: (directory: NavigationDirectorySummary) => void;
  onSelectNoDirectoryFromPicker?: () => void;
  onPickAndRegisterDirectory?: () => void;
  onPickAndAttachDirectoryToThread?: () => void;
  /**
   * Composer reference picker ("@ → Add directory…", the "+" menu): OS
   * dialog → register (no navigation) → resolve with label/path so the
   * composer can mint a reference chip. Undefined on cancel/failure.
   */
  onPickDirectoryForReference?: () => Promise<
    { label: string; path: string } | undefined
  >;
  onAttachDirectoryReferences?: (
    paths: string[],
    target: {
      backend: NavigationThreadSummary["source"];
      threadId: string;
    },
  ) => void;
  onClearPickDirectoryError?: () => void;
  setExecutionModeError?: string;
  onClearExecutionModeError?: () => void;
  setThreadModelSettingsError?: string;
  onClearThreadModelSettingsError?: () => void;
  worktreeArchiveError?: string;
  skillError?: string;
  onClearSkillError?: () => void;
  skillLoading?: boolean;
  providerCommands?: ThreadProviderCommand[];
  skills: AppServerSkillSummary[];
  transcriptEntries: AppServerThreadEntry[];
  transcriptError?: string | TranscriptReadFailure;
  /** Session-owned reading state; ThreadView may unmount while navigation resolves. */
  expandedTranscriptActivityIds?: string[];
  expandedTranscriptWorkPhaseGroupIds?: string[];
  renderedTranscriptEntryLimit?: number;
  transcriptPagination?: AppServerThreadReplayPagination;
  updatingExecutionMode?: ThreadExecutionMode;
  onActiveTurnIdChange?: (
    turnId?: string,
    options?: { expectedTurnId?: string; onlyIfUnconfirmed?: boolean; clearPendingStatus?: boolean },
  ) => void;
  skillCatalogTargetKey?: string;
  onEnsureSkillsLoaded?: (options?: { force?: boolean; includeCommands?: boolean }) => void | Promise<void>;
  codexSkillProfiles?: readonly CodexSkillProfile[];
  onOpenCodexSkillProfiles?: () => void;
  onDismissFullAccessRiskWarning?: () => Promise<void>;
  /** Forwarded to ThreadHeader -> MessagingStatusBar - opens Messaging Activity. */
  onOpenAutomations?: () => void;
  onOpenMessagingActivity?: (platform?: MessagingChannelKind) => void;
  /** Forwarded to ThreadHeader -> MessagingStatusBar - opens Messaging settings. */
  onOpenMessagingSettings?: () => void;
  /**
   * Opens Settings -> Plugins & MCPs. The MCP access panel needs this: a connection
   * that needs authorization, or that an operator turned off for every
   * thread, cannot be repaired from the panel itself.
   */
  onOpenMcpImport?: () => void;
  /** Opens Settings → Plugins & MCPs, at one connection's row when it is named. */
  onOpenPluginSettings?: (connectionId?: string) => void;
  /** The profile's Settings, for the Decisions tab's provider setup. */
  decisionSettings?: DecisionSetupSettings;
  /** Opens Settings → AI Providers, at a decision provider's screen when one is named. */
  onOpenDecisionSettings?: (focus?: string) => void;
  /** Opens the setting that a setup request is missing. */
  onOpenSetupSettings?: OpenSetupSettings;
  /** Returns the keyboard to the composer after the last setup receipt is dismissed. */
  onFocusComposer?: () => void;
  /** Settings › Experimental, where Open Math Harness is configured. */
  onOpenResearchSettings?: () => void;
  onRevealSelectedThreadInList?: () => void;
  /** Show the breadcrumb's project in the Directories lens. */
  onRevealSelectedProjectInList?: (directory: NavigationDirectorySummary) => void;
  /** What the breadcrumb's project caret offers. */
  projectThreadActions?: {
    onCreateThread: (directory: NavigationDirectorySummary) => void;
    federationTargets: readonly FederationThreadTarget[];
    checkFederationTargetProject?: CheckFederationTargetProject;
    onCreateThreadOnFederationTarget: (
      instanceId: string,
      directory: FederationProjectDirectory,
    ) => void;
  };
  /**
   * Window-level layout state (owned by App). The context rail pin +
   * active tab and the left-sidebar hide toggle are window preferences,
   * not per-thread, so they live above ThreadView and flow back through
   * these callbacks (persisted to config there). Optional with safe
   * defaults so the many existing render-only tests don't have to thread
   * window chrome; App always supplies them.
   */
  contextRailPinned?: boolean;
  onToggleContextRail?: () => void;
  onContextRailPinnedChange?: (pinned: boolean) => void;
  activeContextTab?: ContextTabId;
  onActiveContextTabChange?: (tab: ContextTabId) => void;
  /**
   * Where the accumulated edited-files list renders: above the
   * composer (default) or only in the context-rail Edits panel. A
   * window preference like the context-rail tab — owned and persisted
   * by App.
   */
  editedFilesDock?: EditedFilesDock;
  onEditedFilesDockChange?: (dock: EditedFilesDock) => void;
  actionRunsDock?: ActionRunsDock;
  onActionRunsDockChange?: (dock: ActionRunsDock) => void;
  /** Where the thread's servers are listed: behind a header button, or in the rail. */
  threadPortsDock?: ThreadPortsDock;
  onThreadPortsDockChange?: (dock: ThreadPortsDock) => void;
  /**
   * Where the new-thread connection cards render: the launchpad (default)
   * or the context rail's Connections tab. "pending" until App has read the
   * stored choice, so a docked card set never flashes on the launchpad.
   */
  launchpadConnectionsDock?: LaunchpadConnectionsDock | "pending";
  launchpadConnectionsDefaultTab?: "connections" | "providers";
  onLaunchpadConnectionsDockChange?: (dock: LaunchpadConnectionsDock) => void;
  /** Total threads reported by the owner index once loaded. */
  totalThreadCount?: number;
  /** Number of new threads currently materializing from a launchpad. */
  pendingThreadStartCount?: number;
  /** Opens a new-thread launchpad in `directory` pre-configured for a new worktree. */
  onStartNewWorktreeThread?: (directory: NavigationDirectorySummary) => void | Promise<void>;
  startingNewWorktreeThread?: boolean;
  secondThreadWorktreePromptDismissed?: boolean;
  onDismissSecondThreadWorktreePrompt?: () => void;
  sidebarHidden?: boolean;
  onToggleSidebar?: () => void;
  /**
   * The sidebar masthead's wordmark + action buttons, relocated into the
   * thread header when the sidebar is hidden (macOS/Linux).
   */
  mastheadActions?: MastheadActionsProps;
  /**
   * Browser-style Back/Forward across threads + search, rendered at the
   * leading edge of the thread header (and the empty-state placeholder).
   * Owned by App's useNavigationHistory.
   */
  historyNav?: HistoryNavControls;
  /** Star Map toggle rendered in the header chrome. Owned by App. */
  starMap?: StarMapToggleControls;
  /** Thread to-do cards, owned by App. Absent in a window fronting a peer. */
  threadTodos?: ThreadTodosView;
  /** A thread row's to-do chip asked to show this thread's cards. */
  threadTodoRevealRequest?: ThreadTodoRevealRequest;
  /** In-thread find bar (⌘F): open state + close callback, owned by App. */
  findOpen?: boolean;
  onFindOpenChange?: (open: boolean) => void;
  /** Seed query for the find bar when deep-linking from a search result. */
  findInitialQuery?: string;
  /** Turn id to load+scroll to when deep-linking a search match. */
  findTurnId?: string;
  /** Message id to reveal after opening a transcript deep link. */
  linkedTurnId?: string;
  linkedMessageId?: string;
  linkedMessageRequestKey?: number;
  onLinkedMessageHandled?: () => void;
  /** Bumped on each ⌘F so an already-open bar pulls focus back to its field. */
  findFocusNonce?: number;
  onLoadOlder: () => Promise<void>;
  onArchiveThread?: (thread: NavigationThreadSummary) => Promise<unknown>;
  /** Rename the open thread from its title strip. */
  titleRename?: ThreadTitleRenameControls;
  onRefreshNavigation?: () => Promise<void>;
  onReloadThread?: () => Promise<void>;
  onLoadThreadDetails?: () => Promise<void>;
  onLiveTranscriptEntry?: (entry: AppServerThreadEntry) => void;
  pendingLaunchpadCreation?: PendingLaunchpadCreation;
  pendingThreadStart?: PendingLaunchpadCreation;
  pendingThreadStartFailure?: CodexEnvironmentStartupFailure;
  onDismissPendingThreadStartFailure?: () => void;
  onMaterializeLaunchpad?: (
    directoryKey: string,
    input?: AppServerTurnInputItem[],
    collaborationMode?: AppServerCollaborationModeRequest,
    reviewTarget?: AppServerReviewTarget,
    extraDirectoryPaths?: string[],
    scheduledFor?: number,
  ) => Promise<void>;
  onCancelLaunchpad?: (directoryKey: string) => void;
  /** See `Composer`'s prop of the same name. */
  launchpadCancelRequest?: { directoryKey: string; id: number };
  /** Focus the composer once it shows this thread (a mouse click on its sidebar row). */
  composerFocusRequest?: ComposerProps["focusRequest"];
  onComposerFocusRequestHandled?: ComposerProps["onFocusRequestHandled"];
  /** Append a drafted request to this thread's composer ("Ask Agent to Watch CI"). */
  composerInsertRequest?: ComposerProps["composerInsertRequest"];
  onComposerInsertRequestHandled?: ComposerProps["onComposerInsertRequestHandled"];
  onDetachLaunchpadParent?: (directoryKey: string) => void;
  onSelectLaunchpadParent?: (launchpad: NavigationLaunchpadDraft) => void;
  onPendingStatusChange?: (
    status?: string,
    options?: {
      expectedTurnId?: string;
      preserveActiveTurn?: boolean;
      restoreActiveTurnStatus?: boolean;
    },
  ) => void;
  /**
   * Called when the operator sends or steers a turn on a thread. The
   * Attention lens uses it as its only unread-clearing signal — focusing a
   * thread there deliberately leaves the cookie in place.
   */
  onUserRepliedToThread?: (thread: NavigationThreadSummary) => void;
  onUpdatePendingUserInput?: (
    requestId: string,
    updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState
  ) => void;
  onUpdatePendingMcpInteraction?: (
    requestId: string,
    updater: (state: PendingMcpInteractionState) => PendingMcpInteractionState
  ) => void;
  onSetExecutionMode?: (
    executionMode: ThreadExecutionMode,
    acpMode?: {
      source: "configOption" | "mode";
      optionId: string;
      value: string;
    },
  ) => Promise<void>;
  onSetAcpRuntimeOption?: (params: {
    source: "configOption" | "mode";
    optionId: string;
    value: string;
  }) => Promise<void>;
  onCancelExecutionModeQueue?: () => Promise<void>;
  onHandoffThreadWorkspace?: (
    request: Omit<HandoffThreadWorkspaceRequest, "backend" | "threadId">
  ) => Promise<void>;
  /** Puts the selected thread's deleted worktree back. Runs on the owner. */
  onRecreateThreadWorktree?: (
    request: Pick<RecreateThreadWorktreeRequest, "worktreePath" | "skipCheckpoint" | "detached">
  ) => Promise<RecreateThreadWorktreeResponse>;
  /** The owner reports the selected thread archived; its card replaces the composer. */
  selectedThreadArchived?: boolean;
  /** Restores the selected archived thread. Absent when this window cannot. */
  onRestoreArchivedThread?: () => Promise<void>;
  /** Restore now, or Keep it awake, for the selected thread's hibernated checkout. */
  onSetThreadCheckoutHibernation?: (
    change: { restore?: boolean; keepAwake?: boolean },
  ) => Promise<SetThreadCheckoutHibernationResponse>;
  /** Moves the selected thread to its main checkout without switching it. */
  onMoveThreadToMainCheckout?: (
    worktreePath: string
  ) => Promise<MoveThreadToMainCheckoutResponse>;
  onSetThreadModelSettings?: (
    patch: Partial<
      Pick<
      NavigationThreadSummary,
      "model" | "reasoningEffort" | "serviceTier" | "fastMode" | "cyberAccessProgram"
      >
    >
  ) => Promise<void>;
  /** With `prKey`, switches Auto-fix for that one PR and leaves the thread's. */
  onSetThreadPrAutoDispatch?: (enabled: boolean, prKey?: string) => Promise<void>;
  /** This instance's name, for the Details tab's Location row. */
  localMachineLabel?: string;
  /** Locks (or re-notes) the selected thread when `locked`, else unlocks it. */
  onSetThreadLock?: (locked: boolean, note?: string) => Promise<void>;
  onCancelThreadPrAutoDispatch?: (fingerprint: string) => Promise<void>;
  onSendThreadPrAutoDispatchNow?: (fingerprint: string) => Promise<void>;
  onArchiveWorktree?: (
    thread: NavigationThreadSummary,
    directory: NavigationThreadSummary["linkedDirectories"][number]
  ) => Promise<void>;
  onRestoreWorktree?: (
    thread: NavigationThreadSummary,
    snapshotRef: string,
    worktreePath: string
  ) => Promise<void>;
  onTranscriptViewportChange?: (viewport?: ThreadViewportState) => void;
  onExpandedTranscriptActivityIdsChange?: (activityIds: string[]) => void;
  onExpandedTranscriptWorkPhaseGroupIdsChange?: (groupIds: string[]) => void;
  onRenderedTranscriptEntryLimitChange?: (limit: number) => void;
  onUpdateLaunchpad?: (
    directoryKey: string,
    patch: Partial<
      Pick<
        NavigationLaunchpadDraft,
        | "prompt"
        | "backend"
        | "executionMode"
        | "model"
        | "reasoningEffort"
        | "serviceTier"
        | "fastMode"
        | "cyberAccessProgram"
        | "tokenMiserEnabled"
        | "workMode"
        | "branchName"
        | "directoryLabel"
        | "directoryPath"
        | "imageAttachments"
        | "mcpConnectionIds"
        | "mcpProviderServersEnabled"
        | "codexSkillProfileId"
        | "agent"
      >
    >,
    options?: { stickySettingsChanged?: boolean; explicitModelSelection?: boolean; owner?: FederationTarget }
  ) => Promise<void>;
  removeOptimisticMessage: (id: string) => void;
  transcriptViewport?: ThreadViewportState;
};

type BranchDriftDialogState = {
  checkedAt?: number;
  expectedBranch: string;
  observedBranch: string;
  reason: "focus" | "turn";
  threadKey: string;
};

type RewindConfirmState = {
  busy: boolean;
  error?: string;
  messageId: string;
  preview?: ThreadRewindPreview;
  prompt: RewoundPrompt;
  summary: ThreadRewindSummary;
  turnId?: string;
};

type PendingTranscriptTurnTarget = {
  threadKey: string;
  turnId: string;
  turnTimeMs?: number;
};

const MAX_TRANSCRIPT_TARGET_PAGE_LOADS = 60;

function scrollRenderedTranscriptToTurn(
  container: HTMLElement,
  turnId: string,
  turnTimeMs?: number,
): boolean {
  // Land on the turn's LAST anchored entry, not its first: the clicked
  // timestamp is the turn-END time, and the edited-file activity sits near
  // the turn's tail. Scrolling to the first entry drops the user at the
  // turn's start (an earlier time than the label, which reads as wrong).
  const navigation = transcriptWindowIn(container);
  if (navigation) {
    let row = navigation.rows.findLast(item => turnId && item.turnId === turnId);
    if (!row && typeof turnTimeMs === "number") {
      let nearest = Infinity;
      for (const candidate of navigation.rows) {
        if (candidate.turnTime === undefined) continue;
        const delta = Math.abs(candidate.turnTime - turnTimeMs);
        if (delta <= nearest) {
          nearest = delta;
          row = candidate;
        }
      }
    }
    if (!row) return false;
    navigation.reveal(row.id, element => transcriptItemBox(element).scrollIntoView({ block: "center", behavior: "smooth" }));
    return true;
  }
  let target: Element | null = null;
  if (turnId) {
    const matches = container.querySelectorAll(
      `[data-turn-id="${CSS.escape(turnId)}"]`,
    );
    target = matches.length > 0 ? matches[matches.length - 1] : null;
  }
  if (!target && typeof turnTimeMs === "number") {
    let bestDelta = Infinity;
    for (const candidate of container.querySelectorAll("[data-turn-time]")) {
      const time = Number((candidate as HTMLElement).dataset.turnTime);
      if (!Number.isFinite(time)) {
        continue;
      }
      const delta = Math.abs(time - turnTimeMs);
      // `<=` so the LAST entry of the nearest turn wins (its tail), to
      // match the turn-end semantics of the primary path.
      if (delta <= bestDelta) {
        bestDelta = delta;
        target = candidate;
      }
    }
  }
  if (!target) {
    return false;
  }

  const box = transcriptItemBox(target);
  detachTranscriptBottomGlue(box);
  box.scrollIntoView({ block: "center", behavior: "smooth" });
  return true;
}

function findTranscriptTurnEntryIndex(
  entries: AppServerThreadEntry[],
  turnId: string,
  turnTimeMs?: number,
): number {
  if (turnId) {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (entries[index]?.turn?.id === turnId) {
        return index;
      }
    }
    // A supplied turn id is authoritative. Do not let a nearby timestamp
    // masquerade as the target while the exact turn may still live in an
    // older server page; the caller can choose a rendered-time fallback only
    // after history is exhausted.
    return -1;
  }
  if (typeof turnTimeMs !== "number") {
    return -1;
  }

  let bestDelta = Infinity;
  let bestIndex = -1;
  entries.forEach((entry, index) => {
    const time = entry.turn?.completedAt ?? entry.turn?.startedAt;
    if (typeof time !== "number") {
      return;
    }
    const delta = Math.abs(time - turnTimeMs);
    if (delta <= bestDelta) {
      bestDelta = delta;
      bestIndex = index;
    }
  });
  return bestIndex;
}

const NO_THREAD_TODOS: ThreadTodo[] = [];

function useTranscriptLinkSource(thread: NavigationThreadSummary | undefined, target: FederationTarget | undefined, ownerLabel?: string) {
  const instanceId = target?.scope === "remote" ? target.instanceId : undefined;
  const instanceLabel = thread?.federation?.instanceLabel ?? ownerLabel;
  const backend = thread?.source;
  return useMemo(() => backend && instanceId ? { backend, instanceId, instanceLabel } : undefined, [backend, instanceId, instanceLabel]);
}

/** The project Save as prompt offers: the thread's linked repository checkout. */
function savePromptProject(
  thread: { linkedDirectories?: readonly { label: string; path: string }[] } | undefined,
): { label: string; path: string } | undefined {
  const directory = thread?.linkedDirectories?.[0];
  return directory?.path ? { label: directory.label || directory.path, path: directory.path } : undefined;
}

function setupProgressMatchesOwner(
  event: CodexEnvironmentSetupProgressEvent,
  directoryKey: string,
  threadTarget: FederationTarget | undefined,
  activeTarget: FederationTarget | undefined,
): boolean {
  const owner = threadTarget ?? activeTarget ?? readRendererFederationTarget();
  return event.directoryKey === directoryKey
    && federationTargetsEqual(event.federationTarget, owner);
}

function useSetupProgressSubscription(
  desktopApi: DesktopApi | undefined,
  launchpadDirectoryKey: string | undefined,
  forkDirectoryKey: string | undefined,
  selectedThread: NavigationThreadSummary | undefined,
  activeTarget: FederationTarget | undefined,
  setProgress: Dispatch<SetStateAction<LaunchpadEnvironmentSetupProgress | undefined>>,
): void {
  useEffect(() => {
    const directoryKey = launchpadDirectoryKey ?? forkDirectoryKey
      ?? (selectedThread ? `thread:${selectedThread.source}:${selectedThread.id}` : undefined);
    if (!directoryKey || !desktopApi?.onCodexEnvironmentSetupProgress) {
      return;
    }

    return desktopApi.onCodexEnvironmentSetupProgress((event) => {
      if (!setupProgressMatchesOwner(
        event,
        directoryKey,
        selectedThread?.federation?.ref.target,
        activeTarget,
      )) {
        return;
      }

      setProgress((current) =>
        applyLaunchpadEnvironmentSetupProgress(current, event),
      );
    });
  }, [
    desktopApi,
    activeTarget,
    forkDirectoryKey,
    launchpadDirectoryKey,
    selectedThread?.federation?.ref.target,
    selectedThread?.source,
    selectedThread?.id,
    setProgress,
  ]);
}

export function ThreadView(props: ThreadViewProps) {
  const incrementalMarkdownRenderer = useIncrementalMarkdownRenderer();
  const [launchpadMachineSlot, setLaunchpadMachineSlot] = useState<HTMLSpanElement | null>(null);
  const [pendingActivityEntry, setPendingActivityEntry] =
    useState<AppServerThreadActivityEntry>();
  // MCP status, warnings and model routing: one row per kind of notice, so
  // no notice erases another (`protocol-activity-entries.ts`).
  const [pendingProtocolActivityEntries, setPendingProtocolActivityEntries] =
    useState<readonly AppServerThreadActivityEntry[]>(NO_PROTOCOL_ACTIVITY_ENTRIES);
  const [pendingUsageActivityEntry, setPendingUsageActivityEntry] =
    useState<AppServerThreadActivityEntry>();
  const [pendingPlanEntry, setPendingPlanEntry] =
    useState<AppServerThreadPlanEntry>();
  // Snapshot of the rail-owned live plan entry at turn/completed time.
  // The LiveWorkRail uses it to keep showing the last turn's plan even
  // after the live state has cleared, until the next turn starts.
  // Edited files no longer need a snapshot — turn/completed defers the
  // cumulative diff entry into the transcript, where
  // `collectEditedFileGroups` accumulates it (and survives reloads via
  // the persisted replay). `pendingProtocolActivityEntries` (MCP status /
  // warnings / model routing) are not snapshotted because they don't belong
  // in the rail; the dupe-fix that clears them on turn/completed still applies.
  const [lastCompletedPlanEntry, setLastCompletedPlanEntry] =
    useState<AppServerThreadPlanEntry>();
  // Refs mirror the pending state so the turn/completed handler can read
  // the latest values to snapshot, then clear via setState without
  // racing or queuing extra micro-renders.
  const pendingActivityEntryRef = useRef<AppServerThreadActivityEntry | undefined>(
    undefined,
  );
  const pendingProtocolActivityEntriesRef = useRef<
    readonly AppServerThreadActivityEntry[]
  >(NO_PROTOCOL_ACTIVITY_ENTRIES);
  // Writes the ref before the state, so a turn end handled in the same batch
  // as a notice still defers that notice's row.
  const updatePendingProtocolActivityEntries = useCallback(
    (
      update: (
        current: readonly AppServerThreadActivityEntry[],
      ) => readonly AppServerThreadActivityEntry[],
    ) => {
      const next = update(pendingProtocolActivityEntriesRef.current);
      if (next === pendingProtocolActivityEntriesRef.current) return;
      pendingProtocolActivityEntriesRef.current = next;
      setPendingProtocolActivityEntries(next);
    },
    [],
  );
  const pendingUsageActivityEntryRef = useRef<AppServerThreadActivityEntry | undefined>(
    undefined,
  );
  const pendingPlanEntryRef = useRef<AppServerThreadPlanEntry | undefined>(undefined);
  const {
    pendingRequestError,
    setPendingRequestBusy,
    setPendingRequestError,
    transcriptControls,
  } = usePendingRequestControls({
    desktopApi: props.desktopApi,
    thread: props.selectedThread,
    pendingRequest: props.pendingRequest,
    pendingUserInput: props.pendingUserInput,
    pendingMcpInteraction: props.pendingMcpInteraction,
    clearPendingRequest: props.clearPendingRequest,
    updatePendingUserInput: props.onUpdatePendingUserInput,
    updatePendingMcpInteraction: props.onUpdatePendingMcpInteraction,
  });
  const [contextRailResizing, setContextRailResizing] = useState(false);
  const [transcriptReglueRequestKey, setTranscriptReglueRequestKey] = useState(0);
  const [pendingTranscriptTurnTarget, setPendingTranscriptTurnTarget] =
    useState<PendingTranscriptTurnTarget>();
  const transcriptTurnPageLoadsRef = useRef(0);
  const transcriptTurnPageRequestGenerationRef = useRef(0);
  const [transcriptTurnPageRequestPending, setTranscriptTurnPageRequestPending] =
    useState(false);
  const [contextRailWidth, setContextRailWidth] = useState(380);
  const [localLaunchpadMaterializing, setLaunchpadMaterializing] = useState(false);
  const launchpadMaterializing = Boolean(props.pendingLaunchpadCreation) || localLaunchpadMaterializing;
  const [launchpadSubmittedInput, setLaunchpadSubmittedInput] = useState<AppServerTurnInputItem[]>([]);
  const submittedCreation = props.pendingThreadStart ?? props.pendingLaunchpadCreation;
  const launchpadSubmittedMessage = useMemo<AppServerThreadMessageEntry>(() => {
    const parts = (submittedCreation?.input ?? launchpadSubmittedInput)
      .flatMap<AppServerThreadMessagePart>((item) =>
        item.type === "text" || item.type === "image" ? [item] : [],
      );
    return {
      id: "launchpad-submitted-message",
      type: "message",
      role: "user",
      createdAt: submittedCreation?.submittedAt,
      text: parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n"),
      parts,
    };
  }, [launchpadSubmittedInput, submittedCreation?.input, submittedCreation?.submittedAt]);
  const terminals = props.terminals;
  const [launchpadMaterializeError, setLaunchpadMaterializeError] =
    useState<string>();
  const [localLaunchpadSetupProgress, setLaunchpadSetupProgress] =
    useState<LaunchpadEnvironmentSetupProgress>();
  const launchpadSetupProgress = props.pendingLaunchpadCreation?.setupProgress ?? localLaunchpadSetupProgress;
  const [dismissedEnvActionRunIds, setDismissedEnvActionRunIds] = useState<
    Set<string>
  >(() => new Set());
  // The context-rail pin is a window-level preference owned by App and
  // toggled from the header chips (no more wide-display force-pin — the
  // user controls it explicitly).
  // Defaults to pinned-open (matches the persisted default) when App hasn't
  // threaded a value through yet, so the rail is discoverable.
  const contextRailPinned = props.contextRailPinned ?? true;
  const threadPricingSummaryEnabled = props.threadPricingSummaryEnabled ?? true;
  const researchEnabled = props.researchEnabled ?? false;
  const activeContextTab =
    (!threadPricingSummaryEnabled && props.activeContextTab === "pricing")
    || (!researchEnabled && props.activeContextTab === "research")
      ? DEFAULT_CONTEXT_TAB
      : props.activeContextTab ?? DEFAULT_CONTEXT_TAB;
  const editedFilesDock = props.editedFilesDock ?? DEFAULT_EDITED_FILES_DOCK;
  const actionRunsDock = props.actionRunsDock ?? DEFAULT_ACTION_RUNS_DOCK;
  const launchpadConnectionsDock =
    props.launchpadConnectionsDock ?? DEFAULT_LAUNCHPAD_CONNECTIONS_DOCK;
  const sidebarHidden = props.sidebarHidden ?? false;
  const onContextRailPinnedChange = props.onContextRailPinnedChange ?? noop;
  const onActiveContextTabChange = props.onActiveContextTabChange ?? noop;
  const onEditedFilesDockChange = props.onEditedFilesDockChange ?? noop;
  const onActionRunsDockChange = props.onActionRunsDockChange ?? noop;
  const onLaunchpadConnectionsDockChange =
    props.onLaunchpadConnectionsDockChange ?? noop;
  const onToggleSidebar = props.onToggleSidebar ?? noop;
  // Transcript element the in-thread find bar (⌘F) searches + highlights.
  const transcriptPanelRef = useRef<HTMLElement>(null);
  // Remember when the operator clicks "Try in a scratch thread" on the Day-1
  // empty hero so the hero yields to the live composer.
  const [scratchModeChosen, setScratchModeChosen] = useState(false);

  // Keep the selection reset in its original effect position. Setters from
  // the feature hooks are stable; the event callback reads them after commit.
  const resetThreadViewState = useEventCallback(() => {
    setPendingActivityEntry(undefined);
    updatePendingProtocolActivityEntries(() => NO_PROTOCOL_ACTIVITY_ENTRIES);
    setPendingUsageActivityEntry(undefined);
    setPendingPlanEntry(undefined);
    setLastCompletedPlanEntry(undefined);
    setPendingRequestBusy(false);
    setPendingRequestError(undefined);
    setSetupFailureArchiving(false);
    setContextRailResizing(false);
    setExpandedGallery(undefined);
    setPendingTranscriptTurnTarget(undefined);
    transcriptTurnPageLoadsRef.current = 0;
    transcriptTurnPageRequestGenerationRef.current += 1;
    setTranscriptTurnPageRequestPending(false);
    setLaunchpadMaterializing(false);
    setLaunchpadSubmittedInput([]);
    setLaunchpadMaterializeError(undefined);
    setLaunchpadSetupProgress(undefined);
    setSetupFailureContinuing(false);
    setSetupFailureContinueError(undefined);
    setRewindConfirm(undefined);
  });
  useEffect(resetThreadViewState, [
    resetThreadViewState,
    props.selectedLaunchpad?.directoryKey,
    // A starting thread and the next launchpad in its directory share a
    // directory key; switching between them is still a new view.
    props.pendingLaunchpadCreation?.selectionKey,
    props.pendingForkEnvironmentSetup?.directoryKey,
    props.selectedThread?.id,
    props.selectedThread?.source,
  ]);

  useEffect(() => {
    pendingActivityEntryRef.current = pendingActivityEntry;
    pendingUsageActivityEntryRef.current = pendingUsageActivityEntry;
    pendingPlanEntryRef.current = pendingPlanEntry;
  }, [
    pendingActivityEntry,
    pendingUsageActivityEntry,
    pendingPlanEntry,
  ]);

  // When a new turn begins, clear the pinned snapshots from the prior
  // turn so the LiveWorkRail reflects the in-flight turn's work, not
  // stale history. Triggered by activeTurnId transitioning to a new
  // non-empty value (turn/started fired upstream).
  const lastSeenActiveTurnIdRef = useRef<string | undefined>(props.activeTurnId);
  useEffect(() => {
    const previous = lastSeenActiveTurnIdRef.current;
    lastSeenActiveTurnIdRef.current = props.activeTurnId;
    if (props.activeTurnId && props.activeTurnId !== previous) {
      setLastCompletedPlanEntry(undefined);
    }
  }, [props.activeTurnId]);

  const selectedThread = props.selectedThread;
  const threadTodoKey = selectedThread
    ? threadSummaryIdentityKey(selectedThread)
    : undefined;
  const threadTodoDirectory = selectedThread?.linkedDirectories[0];
  const transcriptThreadLinkTarget =
    selectedThread?.federation?.ref.target ?? readRendererFederationTarget();
  const threadTodos = props.threadTodos && threadTodoKey
    ? {
        view: props.threadTodos,
        threadKey: threadTodoKey,
        projectOwner: transcriptThreadLinkTarget?.scope === "remote" ? transcriptThreadLinkTarget : undefined,
        projectKey: threadTodoDirectory
          ? classifyDirectory(threadTodoDirectory).key
          : undefined,
        todos: props.threadTodos.openByThreadKey.get(threadTodoKey)
          ?? NO_THREAD_TODOS,
      }
    : undefined;
  const launchedTodos = useThreadLaunchedTodos({
    desktopApi: props.desktopApi,
    thread: selectedThread
      ? {
          backend: selectedThread.source,
          threadId: selectedThread.id,
          ...(transcriptThreadLinkTarget && isRemoteFederationTarget(transcriptThreadLinkTarget)
            ? { federationTarget: transcriptThreadLinkTarget }
            : {}),
        }
      : undefined,
    threadKey: threadTodoKey,
  });
  const transcriptThreadLinkSource = useTranscriptLinkSource(selectedThread, transcriptThreadLinkTarget, props.activeFederationOwnerLabel);
  const celestialIcons = useCelestialIcons({
    desktopApi: props.localDesktopApi ?? props.desktopApi,
  });
  // Owning instance's identity mark: remote threads show their instance's
  // icon, local threads (and the local viewer) show the local icon.
  const celestialWatermarkIcon = celestialIcons.iconFor(
    selectedThread?.federation?.ref.target.scope === "remote"
      ? selectedThread.federation.ref.target.instanceId
      : undefined,
  );
  // A launchpad, or a fork still in setup, has no thread yet. It belongs to
  // the machine it will start on: App's active federation target is the
  // chosen peer, else this window's owner, else undefined for the local mark.
  const launchpadWatermarkIcon = celestialIcons.iconFor(
    props.activeFederationTarget?.instanceId,
  );
  // The pending line's scanner goes neutral for a peer's turn on the same
  // predicate the thread row uses, so the transcript, the row and the
  // Attention tab colour one turn the same way.
  const transcriptRemoteWork =
    selectedThread !== undefined && isThreadRemoteWorkHere(selectedThread);
  const envActionRuns = readCodexEnvironmentActionRuns(
    selectedThread?.codexEnvironmentRuntime,
  );
  // Superseded first, then dismissed: dismissing the newest result must not
  // bring back the one it replaced.
  const visibleEnvActionRuns = withoutSupersededCodexEnvironmentActionRuns(
    envActionRuns,
  ).filter((run) => !dismissedEnvActionRunIds.has(run.runId));
  const selectedThreadBackend = useMemo(
    () =>
      selectedThread
        ? props.backends.find((backend) => backend.kind === selectedThread.source)
        : undefined,
    [props.backends, selectedThread],
  );
  const selectedLaunchpad = props.selectedLaunchpad;
  const pendingForkEnvironmentSetup = props.pendingForkEnvironmentSetup;
  const pendingThreadStart = props.pendingThreadStart;
  // Which view renders: a fork still in setup, the empty state, a launchpad
  // (`composerLaunchpad` is set), or a thread. Only a launchpad and a thread
  // have a composer. A launchpad whose directory row has not loaded has no
  // view of its own and, without a thread, shows the empty state: the thread
  // view needs a thread.
  const composerLaunchpad =
    !pendingThreadStart && !pendingForkEnvironmentSetup && props.selectedDirectory
      ? selectedLaunchpad
      : undefined;
  const emptyView =
    !pendingThreadStart && !pendingForkEnvironmentSetup && !composerLaunchpad && !selectedThread;
  const composerView = !pendingThreadStart && !pendingForkEnvironmentSetup && !emptyView;
  const threadView = composerView && !composerLaunchpad;
  const threadLock = threadView ? selectedThread?.lock : undefined;
  // Keyed to the thread, so switching threads never carries the editor over.
  const [lockNoteEditorThreadId, setLockNoteEditorThreadId] = useState<string>();
  // The composer slot's key: the thread a launchpad becomes keeps the
  // composer being typed in, and every other switch mounts a fresh one. See
  // `composer-slot.ts`.
  const composerSlotView = composerLaunchpad
    ? {
        launchpadScope: launchpadComposerScope(
          composerLaunchpad,
          props.pendingLaunchpadCreation?.composerScopeKey,
        ),
      }
    : threadView && selectedThread
      ? { threadScope: threadComposerScope(selectedThread) }
      : {};
  const [composerSlotLineage, setComposerSlotLineage] =
    useState<ComposerSlotLineage>({});
  const nextSlotLineage = nextComposerSlotLineage(
    composerSlotLineage,
    composerSlotView,
    props.composerDraftStore,
  );
  if (nextSlotLineage !== composerSlotLineage) {
    setComposerSlotLineage(nextSlotLineage);
  }
  const composerSlot = composerSlotKey(nextSlotLineage, composerSlotView);

  useSetupProgressSubscription(
    props.desktopApi,
    selectedLaunchpad?.directoryKey,
    pendingForkEnvironmentSetup?.directoryKey,
    selectedThread,
    props.activeFederationTarget,
    setLaunchpadSetupProgress,
  );

  const [branchDriftDialog, setBranchDriftDialog] =
    useState<BranchDriftDialogState>();
  const [branchDriftError, setBranchDriftError] = useState<string>();
  const [branchDriftBusy, setBranchDriftBusy] = useState(false);
  // Escape answers as each dialog's close button does, which its own request
  // in flight disables.
  const branchDriftDialogRef = useModalDialog({
    open: Boolean(branchDriftDialog && selectedThread),
    onClose: () => {
      if (!branchDriftBusy) setBranchDriftDialog(undefined);
    },
  });

  // Canonical thread identity — the same key the sidebar rows and the quit
  // blockers use. A hand-rolled `${source}:${id}` is ambiguous for ACP
  // backends, whose kind ("acp:grok") already contains a colon.
  const selectedThreadKey = selectedThread
    ? buildThreadIdentityKey(selectedThread.source, selectedThread.id)
    : undefined;
  // A peer's thread pinned in this window is rewound by its owner, so the
  // owner's summary decides whether to offer it. `props.backends` describes
  // this window's own target, which is that owner only in a peer's window.
  const threadOwnerTarget = selectedThread?.federation?.ref.target;
  const peerOwnerInstanceId =
    threadOwnerTarget?.scope === "remote"
    && !federationTargetsEqual(threadOwnerTarget, readRendererFederationTarget())
      ? threadOwnerTarget.instanceId
      : undefined;
  const peerOwnerTarget = useMemo<FederationTarget | undefined>(
    () => peerOwnerInstanceId
      ? { scope: "remote", instanceId: peerOwnerInstanceId }
      : undefined,
    [peerOwnerInstanceId],
  );
  const peerOwnerSummaries = useBackendSummaries(props.desktopApi, {
    enabled: Boolean(peerOwnerTarget),
    federationTarget: peerOwnerTarget,
  });
  const rewindOwnerBackend = peerOwnerTarget
    ? peerOwnerSummaries.backends.find((backend) => backend.kind === selectedThread?.source)
    : selectedThreadBackend;
  const {
    setRewindConfirm,
    rewoundPromptRestore,
    handleDraftRestoreHandled,
    threadRewindSupport,
    rewindableMessageIds,
    hasRewindableMessages,
    rewindDisabledReason,
    openRewindConfirm,
    transcriptRewind,
    rewindUndo,
    forkFromTurn,
    readComposerTranscriptEntries,
  } = useThreadRewind(props, rewindOwnerBackend, peerOwnerInstanceId);
  const openLastPromptRewind = (): void => {
    const entries = props.transcriptEntries;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry?.type === "message" && rewindableMessageIds?.has(entry.id)) {
        // The window pins only the newest user message, which can be a later
        // steer; the confirmation renders under its prompt, so mount it.
        expandTranscriptEntryLimit(entries.length - index);
        openRewindConfirm(entry);
        return;
      }
    }
  };
  const mcpOwnerTarget = selectedThread?.federation?.ref.target ?? props.activeFederationTarget;
  const mcpOwnerInstanceId = mcpOwnerTarget?.scope === "remote" ? mcpOwnerTarget.instanceId : undefined;
  const mcpFederationTarget = useMemo<FederationRemoteTarget | undefined>(
    () => mcpOwnerInstanceId === undefined ? undefined : { scope: "remote", instanceId: mcpOwnerInstanceId },
    [mcpOwnerInstanceId],
  );
  const mcpThreadOwnerKey = selectedThread
    ? buildThreadOwnerKey(selectedThread, mcpOwnerInstanceId)
    : undefined;
  const [mcpInventoryRequest, setMcpInventoryRequest] =
    useState<McpInventoryPanelRequest & { threadOwnerKey: string }>();
  const mcpInventoryRequestSequence = useRef(0);
  useEffect(() => {
    setMcpInventoryRequest(undefined);
  }, [mcpThreadOwnerKey]);
  // MCP access is a per-thread execution setting, so it opens from the
  // composer's thread options the same way sandbox and approval do, and it
  // closes when the operator moves to another thread.
  const [launchpadMcpAccessOpen, setLaunchpadMcpAccessOpen] = useState(false);
  // The launchpad's connection cards can move to the rail's Connections tab.
  // The move flies the card list into the rail's first tab slot, then the
  // tab replays its arrival ring (`connectionsLanding` counts moves).
  const launchpadConnectionsRef = useRef<HTMLDivElement>(null);
  const contextRailSpineRef = useRef<HTMLDivElement>(null);
  const connectionsDockButtonRef = useRef<HTMLButtonElement>(null);
  // A keyboard move or return sends focus after the cards, since the control
  // it was on unmounts. A pointer move leaves focus alone: focusing the rail
  // tab would reveal an unpinned rail the operator did not ask to open.
  const connectionsFocusAfterDockRef = useRef<LaunchpadConnectionsDock | undefined>(undefined);
  const connectionsDepartingRef = useRef(false);
  const [connectionsArriving, setConnectionsArriving] = useState(false);
  const [connectionsLanding, setConnectionsLanding] = useState(0);
  const moveConnectionsToSidebar = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    if (connectionsDepartingRef.current) return;
    // A button activated from the keyboard reports a click with detail 0.
    if (event.detail === 0) connectionsFocusAfterDockRef.current = "sidebar";
    const commit = (): void => {
      connectionsDepartingRef.current = false;
      setConnectionsArriving(false);
      setConnectionsLanding((count) => count + 1);
      onLaunchpadConnectionsDockChange("sidebar");
    };
    const list = launchpadConnectionsRef.current;
    const spine = contextRailSpineRef.current;
    if (
      !list
      || !spine
      || typeof list.animate !== "function"
      || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      commit();
      return;
    }
    const from = list.getBoundingClientRect();
    const to = spine.getBoundingClientRect();
    // Aim at the slot the Connections tab takes: the spine's first tab.
    const tabHeight = spine.querySelector<HTMLElement>('[role="tab"]')?.offsetHeight ?? 34;
    const slotTop = to.top + (Number.parseFloat(getComputedStyle(spine).paddingTop) || 0);
    const dx = to.left + to.width / 2 - (from.left + from.width / 2);
    const dy = slotTop + tabHeight / 2 - (from.top + from.height / 2);
    connectionsDepartingRef.current = true;
    list
      .animate(
        [
          { transform: "none", opacity: 1 },
          { transform: `translate(${dx}px, ${dy}px) scale(0.08)`, opacity: 0 },
        ],
        { duration: 320, easing: "cubic-bezier(0.5, 0, 0.75, 0)", fill: "forwards" },
      )
      .finished.then(commit, commit);
  }, [onLaunchpadConnectionsDockChange]);
  const showConnectionsOnLaunchpad = useCallback((keyboard: boolean) => {
    if (keyboard) connectionsFocusAfterDockRef.current = "launchpad";
    setConnectionsArriving(true);
    onLaunchpadConnectionsDockChange("launchpad");
  }, [onLaunchpadConnectionsDockChange]);
  useEffect(() => {
    if (connectionsFocusAfterDockRef.current !== launchpadConnectionsDock) return;
    connectionsFocusAfterDockRef.current = undefined;
    if (launchpadConnectionsDock === "sidebar") {
      document.getElementById("context-rail-tab-connections")?.focus();
    } else {
      connectionsDockButtonRef.current?.focus();
    }
  }, [launchpadConnectionsDock]);
  const [threadMcpAccessKey, setThreadMcpAccessKey] = useState<string>();
  const threadMcpAccessOpen = mcpThreadOwnerKey !== undefined && threadMcpAccessKey === mcpThreadOwnerKey;
  const [waitingHeadingThreadId, setWaitingHeadingThreadId] = useState<string>();
  // The Details tab's folder menu opens the composer's handoff dialog.
  const [workspaceHandoffRequest, setWorkspaceHandoffRequest] = useState<WorkspaceHandoffRequest>();
  const requestWorkspaceHandoff = useEventCallback((direction: ThreadWorkspaceHandoffDirection) => {
    setWorkspaceHandoffRequest((current) => ({ id: (current?.id ?? 0) + 1, direction }));
  });
  // What the composer would open now, so the menu offers no handoff it refuses.
  const [workspaceHandoffAvailability, setWorkspaceHandoffAvailability] = useState<WorkspaceHandoffAvailability>();
  const showRunningMonitors = useEventCallback(() => {
    setWaitingHeadingThreadId(selectedThread?.id);
    onActiveContextTabChange("waiting");
    onContextRailPinnedChange(true);
  });
  // Closing the panel is the cheap, reliable signal that the selection may
  // have changed; re-reading then keeps the composer badge honest without
  // subscribing to every write.
  const threadMcpAccessSupported = supportsThreadMcpAccess(selectedThread?.federation);
  const threadMcpConnectionCount = useThreadMcpConnectionCount({
    backend: selectedThread?.source ?? "codex",
    desktopApi: props.desktopApi,
    ...(selectedThread && threadMcpAccessSupported
      ? { threadId: selectedThread.id, federationTarget: mcpFederationTarget }
      : {}),
    token: threadMcpAccessOpen ? 1 : 0,
  });
  useEffect(() => {
    setLaunchpadMcpAccessOpen(false);
    setThreadMcpAccessKey(undefined);
  }, [mcpThreadOwnerKey]);
  const onOpenPluginSettings = props.onOpenPluginSettings;
  const openMcpConnectionSettings = useMemo(
    () =>
      onOpenPluginSettings
        ? (connectionId?: string) => {
            setLaunchpadMcpAccessOpen(false);
            setThreadMcpAccessKey(undefined);
            // A click handler's event is not a connection.
            onOpenPluginSettings(typeof connectionId === "string" ? connectionId : undefined);
          }
        : undefined,
    [onOpenPluginSettings],
  );
  const showMcpInventory = useCallback(
    (detail: McpInventoryPanelRequest["detail"]): void => {
      if (!mcpThreadOwnerKey) {
        return;
      }
      mcpInventoryRequestSequence.current += 1;
      setMcpInventoryRequest({
        detail,
        requestId: mcpInventoryRequestSequence.current,
        threadOwnerKey: mcpThreadOwnerKey,
      });
    },
    [mcpThreadOwnerKey],
  );
  const lockThreadFromComposer = useComposerThreadLock(props.onSetThreadLock);
  const onLoadOlder = props.onLoadOlder;
  const onRenderedTranscriptEntryLimitChange =
    props.onRenderedTranscriptEntryLimitChange;
  // Shared with the Star Map's chat cards, which mount the same transcript
  // on a much smaller surface — see useTranscriptWindow.
  const transcriptWindow = useTranscriptWindow({
    entries: props.transcriptEntries,
    limit: props.renderedTranscriptEntryLimit,
    onLimitChange: onRenderedTranscriptEntryLimitChange,
    onLoadOlder,
    pagination: props.transcriptPagination,
    threadKey: selectedThreadKey,
  });
  const {
    canLoadFromServer: canLoadServerTranscriptHistory,
    expandLimit: expandTranscriptEntryLimit,
    hasMoreHistory: hasMoreTranscriptHistory,
    loadOlder: loadOlderTranscript,
    visibleEntries: visibleTranscriptEntries,
    visiblePagination: visibleTranscriptPagination,
  } = transcriptWindow;
  const appThreadLinks = useAppThreadLinks();
  const openWorkerThread = useEventCallback((worker: TaskThread & { turnId?: string }) => {
    if (threadOwnerTarget?.scope === "remote") {
      appThreadLinks?.show({
        backend: worker.backend,
        threadId: worker.threadId,
        instanceId: threadOwnerTarget.instanceId,
        title: "",
      });
      return;
    }
    void props.desktopApi?.openThreadInMainWindow?.(worker);
  });
  const delegationJump = useDelegationResultJump(
    props.transcriptEntries,
    expandTranscriptEntryLimit,
    selectedThreadKey,
  );
  useEffect(() => {
    const target = pendingTranscriptTurnTarget;
    if (!target) {
      return;
    }
    if (target.threadKey !== selectedThreadKey) {
      setPendingTranscriptTurnTarget(undefined);
      transcriptTurnPageLoadsRef.current = 0;
      return;
    }

    const targetIndex = findTranscriptTurnEntryIndex(
      props.transcriptEntries,
      target.turnId,
      target.turnTimeMs,
    );
    if (targetIndex >= 0) {
      expandTranscriptEntryLimit(props.transcriptEntries.length - targetIndex);
      setPendingTranscriptTurnTarget(undefined);
      transcriptTurnPageLoadsRef.current = 0;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const container = transcriptPanelRef.current;
          if (container) {
            scrollRenderedTranscriptToTurn(
              container,
              target.turnId,
              target.turnTimeMs,
            );
          }
        });
      });
      return;
    }

    const finishAtNearestRenderedTurn = (): void => {
      const container = transcriptPanelRef.current;
      if (container) {
        scrollRenderedTranscriptToTurn(
          container,
          target.turnId,
          target.turnTimeMs,
        );
      }
      setPendingTranscriptTurnTarget(undefined);
      transcriptTurnPageLoadsRef.current = 0;
    };
    if (
      !canLoadServerTranscriptHistory
      || transcriptTurnPageLoadsRef.current >= MAX_TRANSCRIPT_TARGET_PAGE_LOADS
    ) {
      finishAtNearestRenderedTurn();
      return;
    }
    if (props.loadingMore || transcriptTurnPageRequestPending) {
      return;
    }

    setTranscriptTurnPageRequestPending(true);
    const requestGeneration = transcriptTurnPageRequestGenerationRef.current;
    transcriptTurnPageLoadsRef.current += 1;
    void onLoadOlder()
      .catch(() => {
        setPendingTranscriptTurnTarget((current) =>
          current?.threadKey === target.threadKey
          && current.turnId === target.turnId
            ? undefined
            : current,
        );
      })
      .finally(() => {
        if (
          transcriptTurnPageRequestGenerationRef.current === requestGeneration
        ) {
          setTranscriptTurnPageRequestPending(false);
        }
      });
  }, [
    canLoadServerTranscriptHistory,
    expandTranscriptEntryLimit,
    onLoadOlder,
    pendingTranscriptTurnTarget,
    props.loadingMore,
    props.transcriptEntries,
    props.transcriptPagination?.previousCursor,
    selectedThreadKey,
    transcriptTurnPageRequestPending,
  ]);
  const fileViewer = useThreadFileViewerContext(selectedThread, selectedThreadKey);
  const {
    directoryPaths: selectedThreadDirectoryPaths,
    fileViewerContext,
  } = fileViewer;
  const {
    open: selectedThreadTerminalOpen,
    running: selectedThreadTerminalRunning,
    cwd: selectedThreadTerminalCwd,
    disabledReason: selectedThreadTerminalDisabledReason,
    remote: selectedThreadTerminalRemote,
    toggle: toggleSelectedThreadTerminal,
    maximized: selectedThreadTerminalMaximized,
    placement: terminalPlacement,
    sideOpen: terminalSideOpen,
    layoutDock: terminalLayoutDock,
    setColumn: setPrimaryColumn,
    setLayout: setThreadLayout,
  } = useThreadTerminalLayout({
    terminals,
    thread: selectedThread,
    threadKey: selectedThreadKey,
    threadView,
    dockPreference: props.terminalDock,
    railPinned: contextRailPinned,
    onPlacementChange: props.onTerminalPlacementChange,
  });
  const terminalSideDocked = threadView && terminalPlacement.dock === "right";
  const canRunInSelectedThreadTerminal = Boolean(
    selectedThreadKey && !selectedThreadTerminalDisabledReason,
  );
  const runCommandInSelectedThreadTerminal = useEventCallback(
    (command: string, options?: { cwd?: string }) => {
      if (!selectedThreadKey || selectedThreadTerminalDisabledReason) return;
      terminals.runInTerminal({
        threadKey: selectedThreadKey,
        command,
        cwd:
          selectedThreadTerminalCwd
          ?? (selectedThreadTerminalRemote ? undefined : options?.cwd),
        remote: selectedThreadTerminalRemote,
      });
    },
  );
  const acceptedBranchDriftRef = useRef<string | undefined>(undefined);
  const suppressBranchDriftDialogRef = useRef(
    props.suppressBranchDriftDialog ?? false
  );

  useEffect(() => {
    suppressBranchDriftDialogRef.current = props.suppressBranchDriftDialog ?? false;
    if (props.suppressBranchDriftDialog) {
      setBranchDriftDialog(undefined);
      setBranchDriftError(undefined);
    }
  }, [props.suppressBranchDriftDialog]);
  const {
    selectedThreadEnvironmentSetup,
    setSetupFailureArchiving,
    setSetupFailureContinuing,
    setSetupFailureContinueError,
  } = useThreadEnvironmentSetup({
    props, selectedThreadKey, launchpadSetupProgress, setLaunchpadSetupProgress,
  });

  // The launchpad's setup command rides in its composer's band, collapsed,
  // while the transcript slot keeps the short placeholder. A failure here has
  // no actions: the thread it creates opens next, and its own row carries the
  // keep-or-close decision. Memoized for the same reason as the thread's row.
  const launchpadEnvironmentSetup = useMemo<
    EnvironmentSetupRowModel | undefined
  >(() => {
    if (!selectedLaunchpad || !launchpadMaterializing || launchpadMaterializeError) {
      return undefined;
    }
    const environment = selectedLaunchpad.codexEnvironmentOptions?.find(
      (option) => option.id === selectedLaunchpad.codexEnvironmentId,
    );
    if (!environment?.setupScript && !launchpadSetupProgress) {
      return undefined;
    }
    const status = launchpadSetupProgress
      ? describeSetupProgressRowStatus(launchpadSetupProgress)
      : "running";
    if (!status) {
      return undefined;
    }
    const fields = launchpadSetupProgress
      ? setupRowFieldsFromProgress(launchpadSetupProgress)
      : undefined;
    return {
      key: `launchpad:${selectedLaunchpad.directoryKey}`,
      phase: launchpadSetupProgress ? "setup" : "startup",
      status,
      startedAt: launchpadSetupProgress?.startedAt ?? props.pendingLaunchpadCreation?.submittedAt,
      onCancel: props.pendingLaunchpadCreation?.startup?.cancellable === false ? undefined : props.pendingLaunchpadCreation?.onCancel,
      cancelling: props.pendingLaunchpadCreation?.cancelling,
      ...fields,
      environmentId: fields?.environmentId ?? environment?.id,
      environmentName: fields?.environmentName ?? environment?.name,
      command: fields?.command ?? environment?.setupScript,
      cwd: fields?.cwd ?? selectedLaunchpad.directoryPath,
    };
  }, [
    launchpadMaterializeError,
    launchpadMaterializing,
    launchpadSetupProgress,
    selectedLaunchpad,
    props.pendingLaunchpadCreation,
  ]);

  const branchDriftRetentionKey = (
    thread: NavigationThreadSummary,
    expectedBranch: string,
    observedBranch: string,
  ): string => JSON.stringify([
    thread.source, thread.id,
    thread.federation?.ref.target ?? readRendererFederationTarget() ?? { scope: "local" },
    expectedBranch, observedBranch,
  ]);

  const branchDriftRetained = (
    thread: NavigationThreadSummary,
    expectedBranch: string,
    observedBranch: string,
  ): boolean => {
    // R14: ignore retained pairs where expected is HEAD even if persisted
    // by an older client — a transition out of detached HEAD is always a
    // meaningful event the user should re-evaluate.
    if (expectedBranch === "HEAD") return false;
    if (acceptedBranchDriftRef.current === branchDriftRetentionKey(thread, expectedBranch, observedBranch)) return true;
    return (thread.retainedBranchDriftPairs ?? []).some(
      (pair) =>
        pair.expectedBranch === expectedBranch &&
        pair.observedBranch === observedBranch,
    );
  };

  const canWarnForBranchDrift = (expectedBranch?: string, observedBranch?: string): boolean =>
    isBranchDrifted(expectedBranch, observedBranch);

  const showBranchDriftDialog = (
    thread: NavigationThreadSummary,
    expectedBranch: string,
    observedBranch: string,
    reason: BranchDriftDialogState["reason"],
    checkedAt?: number,
  ): boolean => {
    if (!canWarnForBranchDrift(expectedBranch, observedBranch)) {
      return false;
    }

    if (branchDriftRetained(thread, expectedBranch, observedBranch)) {
      return false;
    }

    setBranchDriftError(undefined);
    setBranchDriftDialog({
      checkedAt,
      expectedBranch,
      observedBranch,
      reason,
      threadKey: buildThreadIdentityKey(thread.source, thread.id),
    });
    return true;
  };

  // Single dialog-open gate. Suppresses while a turn is active on the
  // focused thread; the end-of-turn falling-edge useEffect re-runs the
  // drift check once activeTurnId clears, so deferral is implicit.
  const tryOpenBranchDriftDialog = (
    thread: NavigationThreadSummary,
    expectedBranch: string,
    observedBranch: string,
    reason: BranchDriftDialogState["reason"],
    checkedAt?: number,
  ): boolean => {
    if (props.activeTurnId !== undefined) {
      return false;
    }
    if (suppressBranchDriftDialogRef.current) {
      return false;
    }
    return showBranchDriftDialog(thread, expectedBranch, observedBranch, reason, checkedAt);
  };

  const checkSelectedThreadBranchDrift = async (
    reason: BranchDriftDialogState["reason"],
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const thread = selectedThread;
    if (!thread?.gitBranch || !props.desktopApi?.checkThreadBranchDrift) {
      return false;
    }
    const startedThreadKey = buildThreadIdentityKey(thread.source, thread.id);

    try {
      const result = await props.desktopApi.checkThreadBranchDrift({
        backend: thread.source,
        expectedBranch: thread.gitBranch,
        federationTarget:
          thread.federation?.ref.target
          ?? readRendererFederationTarget(),
        threadId: thread.id,
      });
      // Stale-closure guard: user navigated away mid-IPC.
      if (signal?.aborted || selectedThreadKeyRef.current !== startedThreadKey) {
        return false;
      }
      if (result.observedBranch !== thread.observedGitBranch) {
        await props.onRefreshNavigation?.();
        if (signal?.aborted || selectedThreadKeyRef.current !== startedThreadKey) {
          return false;
        }
      }
      if (
        !result.drifted ||
        !result.expectedBranch ||
        !result.observedBranch ||
        !canWarnForBranchDrift(result.expectedBranch, result.observedBranch)
      ) {
        setBranchDriftDialog((current) =>
          current?.threadKey === startedThreadKey ? undefined : current,
        );
        return false;
      }

      return tryOpenBranchDriftDialog(
        thread,
        result.expectedBranch,
        result.observedBranch,
        reason,
        result.checkedAt,
      );
    } catch (error) {
      // Older federation owners have no branch-check RPC. Preserve that
      // compatibility fallback, but let real send-time failures unlock the
      // unchanged draft with an error instead of silently sending anyway.
      const message = error instanceof Error ? error.message : String(error);
      // `federation-router` rejects an unknown method with code
      // `method_not_found` and a sentence naming it. The code is the stable
      // half, but it does not survive the IPC hop as a property and the
      // renderer cannot import the main process's `hasFederationErrorCode`,
      // so match either. Keying on the full sentence alone made a reworded
      // message turn this compatibility fallback into a hard send failure.
      const unsupported =
        /\bmethod_not_found\b/.test(message)
        || (message.includes("No federation handler registered")
          && message.includes("checkThreadBranchDrift"));
      if (reason === "turn" && !signal?.aborted && !unsupported) throw error;
      return false;
    }
  };

  const {
    asyncQuestionReply,
    threadSentAsyncQuestionAnswers,
    handleAnswerAsyncQuestions,
    transcriptQuestionProps,
    todoReviewRequest,
    openReviewSetup,
    startTodoReview,
    runReviewAgain,
    todoReviewSetup,
    handleReviewSetupChange,
    handleReviewRequestHandled,
    handleReviewStarted,
    doTodoHere,
    handleReplySubmissionTaken,
    handleReplySubmissionSettled,
  } = useThreadQuestionReplies(props, setPendingRequestError);
  const retryMcpSignIn = useEventCallback((threadOwnerKey: string) =>
    threadOwnerKey === mcpThreadOwnerKey
      ? handleAnswerAsyncQuestions("Sign-in completed. Continue with the blocked MCP operation.", "queue")
      : Promise.resolve(false));
  const handleBeforeStartTurn = useEventCallback(async (signal?: AbortSignal) => {
    const drifted = await checkSelectedThreadBranchDrift("turn", signal);
    // An aborted check reports no drift. It must still prevent sending.
    return !drifted && !signal?.aborted;
  });
  const handleBeforeSendTurn = useEventCallback(() => {
    setTranscriptReglueRequestKey((current) => current + 1);
  });

  useEffect(() => {
    setBranchDriftDialog(undefined);
    setBranchDriftError(undefined);
  }, [selectedThreadKey]);

  // Live mirror of selectedThreadKey for async stale-closure guards.
  const selectedThreadKeyRef = useRef(selectedThreadKey);
  useEffect(() => {
    selectedThreadKeyRef.current = selectedThreadKey;
  }, [selectedThreadKey]);

  const migrationDesktopApi = props.desktopApi;
  const migrationNotice = props.onShowNotice;
  const migrationRefreshNavigation = props.onRefreshNavigation;
  const providerThreadMigrations = props.providerThreadMigrations;
  const migrationCheckKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const thread = selectedThread;
    const migration = thread
      ? providerThreadMigrations?.[thread.source]
      : undefined;
    const migrationFederationTarget =
      thread?.federation?.ref.target ?? readRendererFederationTarget();
    if (
      !thread
      || selectedLaunchpad
      || !migration
      || thread.modelMigrationRevision === migration.revision
      || (
        migrationFederationTarget
        && isRemoteFederationTarget(migrationFederationTarget)
      )
      || !migrationDesktopApi?.applyThreadModelMigration
    ) {
      return;
    }

    const checkKey = `${thread.source}:${thread.id}:${migration.revision}`;
    if (migrationCheckKeyRef.current === checkKey) {
      return;
    }
    migrationCheckKeyRef.current = checkKey;
    void migrationDesktopApi
      .applyThreadModelMigration({
        backend: thread.source,
        threadId: thread.id,
        threadCreatedAt: thread.createdAt,
        threadModel: thread.model,
      })
      .then(async (result) => {
        if (
          result.status === "applied"
          || result.status === "acknowledged-manual-change"
          || result.status === "acknowledged-new-thread"
          || result.status === "acknowledged-source-model"
        ) {
          await migrationRefreshNavigation?.();
          return;
        }
        if (result.status === "unavailable") {
          migrationNotice?.({
            id: `thread-model-migration-unavailable:${checkKey}`,
            title: "Thread model migration pending",
            message:
              `${migration.model} is not currently available for `
              + `${thread.source}. This thread was left unchanged.`,
            tone: "warning",
          });
          return;
        }
        if (result.status === "metadata-unavailable") {
          migrationNotice?.({
            id: `thread-model-migration-metadata:${checkKey}`,
            title: "Thread model migration pending",
            message:
              "PwrAgent could not verify this thread's creation time, so it "
              + "was left unchanged.",
            tone: "warning",
          });
        }
      })
      .catch((error) => {
        migrationCheckKeyRef.current = undefined;
        migrationNotice?.({
          id: `thread-model-migration-failed:${checkKey}`,
          title: "Thread model migration failed",
          message: error instanceof Error ? error.message : String(error),
          tone: "warning",
        });
      });
  }, [
    migrationDesktopApi,
    migrationNotice,
    migrationRefreshNavigation,
    providerThreadMigrations,
    selectedLaunchpad,
    selectedThread,
  ]);

  useEffect(() => {
    const thread = selectedThread;
    const expectedBranch = thread?.gitBranch;
    const observedBranch = thread?.observedGitBranch;
    if (
      !thread ||
      !expectedBranch ||
      !observedBranch ||
      !canWarnForBranchDrift(expectedBranch, observedBranch)
    ) {
      if (thread) {
        setBranchDriftDialog((current) =>
          current?.threadKey === buildThreadIdentityKey(thread.source, thread.id)
            ? undefined
            : current,
        );
      }
      return;
    }

    tryOpenBranchDriftDialog(thread, expectedBranch, observedBranch, "focus");
  }, [selectedThread, props.activeTurnId, props.suppressBranchDriftDialog]);

  // End-of-turn falling-edge: re-run drift check when an active turn
  // settles on the focused thread. Combined ref guards against
  // same-render thread switches firing a spurious recheck.
  const previousTurnRef = useRef<{
    threadKey: string | undefined;
    activeTurnId: string | undefined;
  }>({ threadKey: selectedThreadKey, activeTurnId: props.activeTurnId });
  useEffect(() => {
    const previous = previousTurnRef.current;
    const current = {
      threadKey: selectedThreadKey,
      activeTurnId: props.activeTurnId,
    };
    previousTurnRef.current = current;

    if (
      previous.threadKey === current.threadKey &&
      previous.threadKey !== undefined &&
      previous.activeTurnId !== undefined &&
      current.activeTurnId === undefined
    ) {
      void checkSelectedThreadBranchDrift("focus");
    }
  }, [props.activeTurnId, selectedThreadKey]);

  useEffect(() => {
    if (!selectedThread || selectedLaunchpad) {
      return;
    }

    void checkSelectedThreadBranchDrift("focus");
    const unsubscribeFocus = props.desktopApi?.onWindowFocus?.(() => {
      void checkSelectedThreadBranchDrift("focus");
    });

    return () => {
      unsubscribeFocus?.();
    };
  }, [props.desktopApi, selectedLaunchpad, selectedThreadKey]);

  const deferLiveTranscriptEntry = useCallback(<T extends AppServerThreadEntry,>(entry: T): T => {
    queueMicrotask(() => {
      props.onLiveTranscriptEntry?.(entry);
    });
    return entry;
  }, [props.onLiveTranscriptEntry]);

  const liveNotificationTurnId = useCallback(
    (notificationTurnId?: string): string | undefined =>
      props.activeTurnId ?? notificationTurnId,
    [props.activeTurnId]
  );

  const pendingTranscriptActivityEntry =
    pendingActivityEntry && !activityHasFileDiff(pendingActivityEntry)
      ? pendingActivityEntry
      : undefined;
  const pendingRailActivityEntry =
    pendingActivityEntry && activityHasFileDiff(pendingActivityEntry)
      ? pendingActivityEntry
      : undefined;
  const { openImageGallery, imageLightbox, setExpandedGallery } = useThreadImageGallery({
    props, pendingTranscriptActivityEntry, pendingProtocolActivityEntries, pendingUsageActivityEntry,
  });

  // One collector per mounted view: `props.transcriptEntries` gets a fresh
  // array identity on every streamed delta, so the derivation folds each entry
  // once instead of re-walking the transcript per delta.
  const editedFileGroupsCollectorRef = useRef<EditedFileGroupsCollector>(
    undefined,
  );
  editedFileGroupsCollectorRef.current ??= createEditedFileGroupsCollector();
  const editedFileGroupsCollector = editedFileGroupsCollectorRef.current;
  // Accumulated edited files: persisted replay entries + deferred live
  // entries grouped per turn, cleared past a committed turn once the
  // next turn starts. Rehydrates on thread load because the replay
  // already carries per-file diffs and command exit codes.
  const { editedFileGroups, liveWorkRailChangedFilesEntry } = useMemo(
    () => {
      const editedFileGroups = editedFileGroupsCollector.collect({
        entries: props.transcriptEntries,
        activeTurnId: props.activeTurnId,
        forkCreatedAt: selectedThread?.forkSourceThreadId
          ? selectedThread.createdAt
          : undefined,
        livePendingEntry: pendingRailActivityEntry,
      });
      return { editedFileGroups, liveWorkRailChangedFilesEntry: editedFileGroupsCollector.latestChangedFilesEntry() };
    },
    [
      editedFileGroupsCollector,
      props.transcriptEntries,
      props.activeTurnId,
      selectedThread?.createdAt,
      selectedThread?.forkSourceThreadId,
      pendingRailActivityEntry,
    ],
  );

  const threadArtifactsCollectorRef = useRef<ThreadArtifactsCollector>(
    undefined,
  );
  threadArtifactsCollectorRef.current ??= createThreadArtifactsCollector();
  const threadArtifactsCollector = threadArtifactsCollectorRef.current;
  const threadArtifacts = useMemo(
    () =>
      threadArtifactsCollector.collect({
        entries: props.transcriptEntries,
        livePendingEntry: pendingRailActivityEntry,
      }),
    [pendingRailActivityEntry, props.transcriptEntries, threadArtifactsCollector],
  );
  const outputFilesCollector = useMemo(createThreadOutputFilesCollector, []);
  const outputFiles = useMemo(() => supportsThreadOutputFiles(selectedThread?.source) ? outputFilesCollector.collect({
    entries: props.transcriptEntries,
    livePendingEntry: pendingRailActivityEntry,
  }) : undefined, [selectedThread?.source, outputFilesCollector, props.transcriptEntries, pendingRailActivityEntry]);
  const [changesReveal, setChangesReveal] = useState<ChangesReveal>();
  const showArtifactsInDetails = useCallback((section: ChangesRevealSection) => {
    onActiveContextTabChange("edits");
    if (!contextRailPinned) {
      onContextRailPinnedChange(true);
    }
    setChangesReveal((current) => ({ key: (current?.key ?? 0) + 1, section }));
  }, [contextRailPinned, onActiveContextTabChange, onContextRailPinnedChange]);

  // Git commit lifecycle per group, resolved against the live worktree.
  // Re-resolves when the thread's working state shifts (a commit/push), so the
  // per-group badges stay accurate without re-reading the transcript.
  // Only resolve commit state when an edits surface is actually on screen —
  // the above-composer rail (dock "above") or the context-rail Edits tab.
  // Otherwise the badges aren't rendered and the git probes are pure waste.
  const editsSurfaceVisible =
    editedFilesDock === "above" || activeContextTab === "edits";
  const editedFileCommitStates = useEditCommitStates({
    desktopApi: props.desktopApi,
    worktreePath: selectedThread?.projectKey,
    groups: editsSurfaceVisible ? editedFileGroups : [],
    refreshKey: JSON.stringify(selectedThread?.gitWorkingState ?? null),
  });

  // Open an edited file: the configured/first-available editor (same
  // resolution as transcript file links), falling back to the OS default
  // handler when no editor is available. Shared by both edited-file surfaces.
  const editedFilesWorktreeRoot = selectedThread?.projectKey;
  const applications = props.applications;
  const desktopApi = props.desktopApi;
  const preferredEditor = useMemo(
    () => resolvePreferredEditor(applications),
    [applications],
  );
  const artifactReviewerController = useThreadArtifactReviewer(
    props,
    selectedThread,
    selectedThreadKey,
    threadView,
    fileViewer,
    Boolean(threadLock),
    handleAnswerAsyncQuestions,
  );
  const handleOpenEditedFile = useCallback(
    (absolutePath: string) => {
      const editor = resolvePreferredEditor(applications);
      if (editor && desktopApi?.openApplication) {
        void desktopApi
          .openApplication({
            applicationId: editor.id,
            kind: "editor",
            targetPath: absolutePath,
          })
          .catch((error: unknown) => {
            console.error("Failed to open edited file in editor", error);
          });
        return;
      }
      void desktopApi
        ?.openPath?.({ path: absolutePath })
        .then((response) => {
          if (response && !response.opened) {
            console.error("Failed to open edited file", response.error);
          }
        })
        .catch((error: unknown) => {
          console.error("Failed to open edited file", error);
        });
    },
    [applications, desktopApi],
  );

  // Scroll the transcript to a turn's position — backs the clickable
  // edited-file group timestamps. Transcript items are anchored with
  // `data-turn-id`; but a turn's id isn't always on a rendered item (work-phase
  // grouping renders only the group's first entry, members are folded in), so
  // fall back to the rendered turn whose time is closest to the group's
  // timestamp. No-op if neither resolves.
  const handleScrollToTurn = useCallback(
    (turnId: string, turnTimeMs?: number) => {
      const container = transcriptPanelRef.current;
      if (!container) {
        return;
      }
      const targetIndex = findTranscriptTurnEntryIndex(
        props.transcriptEntries,
        turnId,
        turnTimeMs,
      );
      if (targetIndex >= 0) {
        expandTranscriptEntryLimit(props.transcriptEntries.length - targetIndex);
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const liveContainer = transcriptPanelRef.current;
            if (liveContainer) {
              scrollRenderedTranscriptToTurn(liveContainer, turnId, turnTimeMs);
            }
          });
        });
        return;
      }
      if (canLoadServerTranscriptHistory && selectedThreadKey) {
        transcriptTurnPageLoadsRef.current = 0;
        setPendingTranscriptTurnTarget({
          threadKey: selectedThreadKey,
          turnId,
          turnTimeMs,
        });
        return;
      }

      scrollRenderedTranscriptToTurn(container, turnId, turnTimeMs);
    },
    [
      canLoadServerTranscriptHistory,
      expandTranscriptEntryLimit,
      props.transcriptEntries,
      selectedThreadKey,
    ],
  );

  const handleOpenToolOutputIncidentExplorer = useCallback(
    (lens?: ToolOutputIncidentExplorerLens) => {
      if (!selectedThread) return;
      const projectLabel =
        props.selectedDirectory?.label
        ?? selectedThread.linkedDirectories[0]?.label;
      void desktopApi?.openToolOutputIncidentExplorerWindow?.({
        backend: selectedThread.source,
        /* A peer's thread is analyzed and read on the instance that owns it. */
        ...(selectedThread.federation?.ref.target
          ? { federationTarget: selectedThread.federation.ref.target }
          : {}),
        ...(lens ? { lens } : {}),
        ...(projectLabel ? { projectLabel } : {}),
        threadId: selectedThread.id,
        title: selectedThread.title,
      });
    },
    [desktopApi, props.selectedDirectory?.label, selectedThread],
  );

  const moveEditedFilesToSidebar = useCallback(() => {
    onEditedFilesDockChange("sidebar");
    onActiveContextTabChange("edits");
    // Reveal the destination: an unpinned rail would leave the moved
    // list invisible, which reads as "my edits vanished".
    if (!contextRailPinned) {
      onContextRailPinnedChange(true);
    }
  }, [
    contextRailPinned,
    onActiveContextTabChange,
    onContextRailPinnedChange,
    onEditedFilesDockChange,
  ]);

  const moveActionRunsToSidebar = useCallback(() => {
    onActionRunsDockChange("sidebar");
    onActiveContextTabChange("actions");
    if (!contextRailPinned) {
      onContextRailPinnedChange(true);
    }
  }, [
    contextRailPinned,
    onActionRunsDockChange,
    onActiveContextTabChange,
    onContextRailPinnedChange,
  ]);

  // The transcript's "still running" line points here. Pin the rail like the
  // dock moves do, so an unpinned rail does not show and then hide again.
  const showAgentCommands = useCallback(() => {
    onActiveContextTabChange("actions");
    if (!contextRailPinned) {
      onContextRailPinnedChange(true);
    }
  }, [contextRailPinned, onActiveContextTabChange, onContextRailPinnedChange]);

  const showActionRunsAboveComposer = useCallback(() => {
    onActionRunsDockChange("above");
  }, [onActionRunsDockChange]);

  const stopEnvActionRun = useCallback(
    (run: CodexEnvironmentActionRun, mode: "stop" | "terminate") => {
      if (!selectedThread || !props.desktopApi?.stopCodexEnvironmentAction) {
        return;
      }
      void props.desktopApi
        .stopCodexEnvironmentAction({
          backend: selectedThread.source,
          federationTarget: selectedThread.federation?.ref.target ??
            readRendererFederationTarget(),
          threadId: selectedThread.id,
          runId: run.runId,
          mode,
        })
        .catch((error: unknown) => {
          console.error("Failed to stop environment action run", error);
        });
    },
    [props.desktopApi, selectedThread],
  );

  const dismissEnvActionRun = useCallback((run: CodexEnvironmentActionRun) => {
    setDismissedEnvActionRunIds((current) => {
      if (current.has(run.runId)) {
        return current;
      }
      const next = new Set(current);
      next.add(run.runId);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!pendingActivityEntry) {
      return;
    }

    const segments = segmentedTranscriptDisplay(props.transcriptEntries);
    for (const entry of segments?.entriesForTurn(pendingActivityEntry.turn?.id) ?? props.transcriptEntries) {
      if (entry.type === "activity" && activityContainsDiff(entry, pendingActivityEntry)) {
        setPendingActivityEntry(undefined);
        break;
      }
    }
  }, [pendingActivityEntry, props.transcriptEntries]);

  useEffect(() => {
    if (!pendingPlanEntry) {
      return;
    }

    const segments = segmentedTranscriptDisplay(props.transcriptEntries);
    for (const entry of segments?.entriesForTurn(pendingPlanEntry.turn?.id) ?? props.transcriptEntries) {
      if (entry.type === "plan" && arePlanEntriesEquivalent(entry, pendingPlanEntry)) {
        setPendingPlanEntry(undefined);
        break;
      }
    }
  }, [pendingPlanEntry, props.transcriptEntries]);

  useEffect(() => {
    if (!props.desktopApi?.onAgentEvent || !selectedThread) {
      return;
    }

    return props.desktopApi.onAgentEvent((event) => {
      const notificationThreadId =
        "threadId" in event.notification.params &&
        typeof event.notification.params.threadId === "string"
          ? event.notification.params.threadId
          : undefined;

      // Threadless MCP status is ambient session state. Until the protocol gives
      // it a thread owner, show it where the user is looking without treating it
      // as persisted thread history.
      const isGlobalMcpStatus =
        notificationThreadId == null &&
        (event.notification.method === "mcpServer/startupStatus/updated" ||
          event.notification.method === "mcpServer/oauthLogin/completed");

      if (
        isGlobalMcpStatus
          ? event.backend !== selectedThread.source
          : !agentEventMatchesThread(event, selectedThread, notificationThreadId)
      ) {
        return;
      }

      if (
        event.notification.method === "mcpServer/startupStatus/updated"
        || event.notification.method === "mcpServer/oauthLogin/completed"
      ) {
        const params = event.notification.params as Record<string, unknown>;
        const notice: ProtocolActivityNotice =
          event.notification.method === "mcpServer/startupStatus/updated"
            ? { method: "mcpServer/startupStatus/updated", params }
            : { method: "mcpServer/oauthLogin/completed", params };
        updatePendingProtocolActivityEntries((current) =>
          applyProtocolActivityNotice(current, notice, { threadId: selectedThread.id })
        );
        return;
      }

      // A provider's content filter arrives as a stream error, so nothing in
      // the transcript would say why the agent changed course or the turn
      // ended. Fall through: turn/failed still settles the live entries.
      const responseBlock = readProviderResponseBlockNotification(event.notification);
      if (responseBlock) {
        const blockEntry = buildProviderResponseBlockEntry({
          block: responseBlock.block,
          turnEnded: responseBlock.turnEnded,
          // Codex's id, which the replay entry uses, not the client's.
          ...(responseBlock.turnId ? { turnId: responseBlock.turnId } : {}),
          turn: buildLiveTurnMetadata({
            turnId: liveNotificationTurnId(responseBlock.turnId),
            activeTurnStartedAt: props.activeTurnStartedAt,
            ...(responseBlock.turnEnded ? { status: "failed" as const } : {}),
          }),
          createdAt: Date.now(),
        });
        if (blockEntry) {
          deferLiveTranscriptEntry(blockEntry);
        }
      }

      if (
        event.notification.method === "turn/failed" ||
        event.notification.method === "turn/cancelled"
      ) {
        // A failed/cancelled turn still made real file edits before it
        // stopped (turn/diff/updated only carries actual changes). Defer
        // the pending diff entry into the transcript — same path as
        // turn/completed — so the accumulated Edited Files groups retain
        // that turn's work instead of dropping it until a replay refresh
        // happens to re-fetch it. Protocol/usage entries are status/cost,
        // not edits, so they're still cleared.
        const terminalTurnRecord =
          typeof event.notification.params.turn === "object" &&
          event.notification.params.turn !== null
            ? event.notification.params.turn
            : undefined;
        const terminalTurn = buildTerminalLiveTurnMetadata({
          activeTurnStartedAt: props.activeTurnStartedAt,
          fallbackTurnId:
            props.activeTurnId ??
            (typeof event.notification.params.turnId === "string"
              ? event.notification.params.turnId
              : undefined),
          status:
            event.notification.method === "turn/failed"
              ? "failed"
              : "cancelled",
          turn: terminalTurnRecord,
        });
        const liveTerminalTurn =
          terminalTurn && props.activeTurnId && terminalTurn.id !== props.activeTurnId
            ? { ...terminalTurn, id: props.activeTurnId }
            : terminalTurn;
        const interruptedActivity = pendingActivityEntryRef.current;
        if (interruptedActivity && activityHasFileDiff(interruptedActivity)) {
          deferLiveTranscriptEntry(
            liveTerminalTurn
              ? { ...interruptedActivity, turn: liveTerminalTurn }
              : interruptedActivity,
          );
        }
        // A warning, reroute or verification request often explains why the
        // turn ended, so it stays with the turn instead of vanishing with it.
        // The rows are cleared at every turn end, so the rows here are this
        // turn's.
        for (const explaining of protocolActivityEntriesAtTurnEnd(
          pendingProtocolActivityEntriesRef.current,
          event.notification.method === "turn/failed" ? "failed" : "cancelled",
          liveTerminalTurn,
        )) {
          deferLiveTranscriptEntry(explaining);
        }
        setPendingActivityEntry(undefined);
        updatePendingProtocolActivityEntries(() => NO_PROTOCOL_ACTIVITY_ENTRIES);
        setPendingUsageActivityEntry(undefined);
        return;
      }

      if (event.notification.method === "turn/completed") {
        const completedTurnRecord =
          typeof event.notification.params.turn === "object" &&
          event.notification.params.turn !== null
            ? event.notification.params.turn
            : undefined;
        const turn = buildTerminalLiveTurnMetadata({
          activeTurnStartedAt: props.activeTurnStartedAt,
          fallbackTurnId:
            props.activeTurnId ??
            (typeof event.notification.params.turnId === "string"
              ? event.notification.params.turnId
              : undefined),
          status: "completed",
          turn: completedTurnRecord,
        });
        const liveTurn =
          turn && props.activeTurnId && turn.id !== props.activeTurnId
            ? { ...turn, id: props.activeTurnId }
            : turn;
        if (liveTurn) {
          const completeEntryTurn = <T extends { turn?: AppServerThreadTurnMetadata }>(
            entry: T | undefined
          ): T | undefined => (entry ? { ...entry, turn: liveTurn } : undefined);
          // Defer each live entry into the persistent transcript via
          // optimisticEntries, snapshot the rail-owned ones (Edited
          // Files, Plan) for the LiveWorkRail's "pinned to last turn"
          // display, then clear every pending slot so the transcript
          // doesn't render the same entry twice (the dupe-row bug
          // from issue #495). pendingProtocolActivityEntries hold MCP
          // status / warnings / model routing, which the rail doesn't
          // own — we still clear them to fix the duplicate, but don't
          // snapshot.
          const completedActivity = completeEntryTurn(pendingActivityEntryRef.current);
          if (completedActivity) {
            deferLiveTranscriptEntry(completedActivity);
          }
          setPendingActivityEntry(undefined);

          for (const protocolActivity of protocolActivityEntriesAtTurnEnd(
            pendingProtocolActivityEntriesRef.current,
            "completed",
            liveTurn,
          )) {
            deferLiveTranscriptEntry(protocolActivity);
          }
          updatePendingProtocolActivityEntries(() => NO_PROTOCOL_ACTIVITY_ENTRIES);

          const completedUsageActivity = completeEntryTurn(
            pendingUsageActivityEntryRef.current,
          );
          if (completedUsageActivity) {
            deferLiveTranscriptEntry(completedUsageActivity);
          }
          setPendingUsageActivityEntry(undefined);

          const completedPlan = completeEntryTurn(pendingPlanEntryRef.current);
          if (completedPlan) {
            deferLiveTranscriptEntry(completedPlan);
            setLastCompletedPlanEntry(completedPlan);
          }
          setPendingPlanEntry(undefined);
        }
        return;
      }

      if (event.notification.method === "warning") {
        const notice: ProtocolActivityNotice = {
          method: "warning",
          params: {
            message: event.notification.params.message,
            entry: event.notification.params.entry,
          },
        };
        updatePendingProtocolActivityEntries((current) =>
          applyProtocolActivityNotice(current, notice, { threadId: selectedThread.id })
        );
        return;
      }

      if (event.notification.method === "hook/completed") {
        const notice: ProtocolActivityNotice = {
          method: "hook/completed",
          params: event.notification.params as unknown as Record<string, unknown>,
        };
        const turn = buildLiveTurnMetadata({
          turnId: liveNotificationTurnId(
            typeof event.notification.params.turnId === "string"
              ? event.notification.params.turnId
              : undefined,
          ),
          activeTurnStartedAt: props.activeTurnStartedAt,
        });
        updatePendingProtocolActivityEntries((current) =>
          applyProtocolActivityNotice(current, notice, {
            threadId: selectedThread.id,
            ...(turn ? { turn } : {}),
          })
        );
        return;
      }

      if (
        event.notification.method === "turn/modelRerouted"
        || event.notification.method === "turn/verificationRequested"
      ) {
        // The notification union is too wide for the method to narrow it.
        const notification = event.notification as ModelRoutingNotification;
        const turn = buildLiveTurnMetadata({
          turnId: liveNotificationTurnId(notification.params.turnId),
          activeTurnStartedAt: props.activeTurnStartedAt,
        });
        updatePendingProtocolActivityEntries((current) =>
          applyProtocolActivityNotice(current, notification, {
            threadId: selectedThread.id,
            ...(turn ? { turn } : {}),
          })
        );
        return;
      }

      if (event.notification.method === "turn/diff/updated") {
        if (!event.rendererActivityEntry) {
          return;
        }

        const turn = buildLiveTurnMetadata({
          turnId:
            liveNotificationTurnId(
              typeof event.notification.params.turnId === "string"
                ? event.notification.params.turnId
                : undefined
            ),
          activeTurnStartedAt: props.activeTurnStartedAt,
        });
        setPendingActivityEntry({
          ...event.rendererActivityEntry,
          ...(turn ? { turn } : {}),
        });
        return;
      }

      if (event.notification.method === "item/plan/delta") {
        const params = event.notification.params as Record<string, unknown>;
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) {
          return;
        }

        const itemId = getPlanNotificationItemId(params);
        const turnId =
          liveNotificationTurnId(getPlanNotificationTurnId(params)) ??
          itemId ??
          selectedThread.id;
        const turn = buildLiveTurnMetadata({
          turnId,
          activeTurnStartedAt: props.activeTurnStartedAt,
        });
        setPendingPlanEntry((current) => withStreamingPlanText({
          type: "plan",
          id: `live-plan-${turnId}`,
          createdAt: current?.createdAt ?? Date.now(),
          ...(current?.turn ?? turn ? { turn: current?.turn ?? turn } : {}),
          ...(current?.explanation ? { explanation: current.explanation } : {}),
          markdown: `${current?.markdown ?? ""}${delta}`,
          steps: current?.steps ?? [],
        }));
        return;
      }

      if (event.notification.method === "item/completed") {
        const params = event.notification.params as Record<string, unknown>;
        const markdown = readCompletedPlanMarkdown(params);
        if (markdown) {
          const times = codexItemTimes(event.notification.params.item, params);
          const itemId = getPlanNotificationItemId(params);
          const turnId =
            liveNotificationTurnId(getPlanNotificationTurnId(params)) ??
            itemId ??
            selectedThread.id;
          const turn = buildLiveTurnMetadata({
            turnId,
            activeTurnStartedAt: props.activeTurnStartedAt,
          });
          setPendingPlanEntry((current) => ({
            type: "plan",
            id: `live-plan-${turnId}`,
            ...times,
            createdAt: times.startedAtMs ?? times.completedAtMs ?? current?.createdAt ?? Date.now(),
            ...(current?.turn ?? turn ? { turn: current?.turn ?? turn } : {}),
            ...(current?.explanation ? { explanation: current.explanation } : {}),
            markdown,
            steps: current?.steps ?? [],
          }));
          return;
        }
        return;
      }

      if (event.notification.method !== "turn/plan/updated") {
        return;
      }

      const planRecord =
        typeof event.notification.params.plan === "object" &&
        event.notification.params.plan !== null
          ? (event.notification.params.plan as {
              explanation?: unknown;
              steps?: unknown;
            })
          : undefined;

      if (!Array.isArray(planRecord?.steps)) {
        return;
      }

      const explanation =
        typeof planRecord.explanation === "string" && planRecord.explanation.trim()
          ? planRecord.explanation.trim()
          : undefined;
      const steps = normalizeLivePlanSteps(planRecord.steps);

      const turnId =
        liveNotificationTurnId(
          typeof event.notification.params.turnId === "string"
            ? event.notification.params.turnId
            : undefined
        ) ?? selectedThread.id;
      const turn = buildLiveTurnMetadata({
        turnId,
        activeTurnStartedAt: props.activeTurnStartedAt,
      });
      setPendingPlanEntry((current) => {
        const next: AppServerThreadPlanEntry = {
          type: "plan",
          id: `live-plan-${turnId}`,
          createdAt: current?.createdAt ?? Date.now(),
          ...(current?.turn ?? turn ? { turn: current?.turn ?? turn } : {}),
          ...(explanation ? { explanation } : {}),
          ...(current?.markdown ? { markdown: current.markdown } : {}),
          steps,
        };
        return current && isPlanTextStreaming(current) ? withStreamingPlanText(next) : next;
      });
    });
  }, [
    props.activeTurnId,
    props.activeTurnStartedAt,
    props.desktopApi,
    deferLiveTranscriptEntry,
    liveNotificationTurnId,
    selectedThread,
    updatePendingProtocolActivityEntries,
  ]);

  const handleMaterializeLaunchpad = useEventCallback<
    Parameters<NonNullable<ThreadViewProps["onMaterializeLaunchpad"]>>,
    Promise<void>
  >(async (
    directoryKey,
    input,
    collaborationMode,
    reviewTarget,
    extraDirectoryPaths,
    scheduledFor,
  ) => {
    if (!props.onMaterializeLaunchpad) {
      return;
    }

    setLaunchpadMaterializing(true);
    setLaunchpadSubmittedInput(input ?? []);
    setLaunchpadMaterializeError(undefined);
    try {
      await props.onMaterializeLaunchpad(
        directoryKey,
        input,
        collaborationMode,
        reviewTarget,
        extraDirectoryPaths,
        scheduledFor,
      );
    } catch (error) {
      if (error instanceof LaunchpadStartupCancelledError || error instanceof LaunchpadFirstTurnError) {
        setLaunchpadMaterializing(false);
        setLaunchpadSubmittedInput([]);
        setLaunchpadMaterializeError(undefined);
        throw error;
      }
      setLaunchpadMaterializeError(
        error instanceof Error ? error.message : String(error)
      );
      throw error;
    }
  });

  const showLaunchpadMcpAccess = useCallback(() => setLaunchpadMcpAccessOpen(true), []);
  const showThreadMcpAccess = useCallback(() => setThreadMcpAccessKey(mcpThreadOwnerKey), [mcpThreadOwnerKey]);

  const launchpadBackend = composerLaunchpad
    ? props.backends.find(
        (backend) => backend.kind === composerLaunchpad.backend
      )
    : undefined;
  const offlineNotices = resolveThreadViewOfflineNotices(
    props,
    Boolean(composerLaunchpad),
    launchpadBackend,
    selectedThreadBackend,
    composerLaunchpad ? describeLaunchpadMachineOffline(props.launchpadMachine) : undefined,
  );
  const selectedLaunchpadCodexEnvironment =
    composerLaunchpad?.codexEnvironmentOptions?.find(
      (environment) => environment.id === composerLaunchpad.codexEnvironmentId,
    );
  const launchpadRunningCodexEnvironmentSetup = Boolean(
    selectedLaunchpadCodexEnvironment?.setupScript,
  );
  const showIntegratedTerminal = Boolean(selectedThread && !composerLaunchpad);
  const integratedTerminal = useMemo(() => showIntegratedTerminal ? {
    open: selectedThreadTerminalOpen,
    running: selectedThreadTerminalRunning,
    disabledReason: selectedThreadTerminalDisabledReason,
    onToggle: toggleSelectedThreadTerminal,
  } : undefined, [
    showIntegratedTerminal,
    selectedThreadTerminalOpen,
    selectedThreadTerminalRunning,
    selectedThreadTerminalDisabledReason,
    toggleSelectedThreadTerminal,
  ]);
  // What only one mode's composer receives. Everything both modes receive is
  // written once on the `<Composer>` below, so the two cannot drift apart.
  const composerModeProps: Partial<ComponentProps<typeof Composer>> =
    composerLaunchpad
      ? {
          providerModelDefaults: props.providerModelDefaults,
          onProviderSelected: props.onProviderSelected,
          launchpad: composerLaunchpad,
          launchpadMachine: props.launchpadMachine,
          launchpadMachineChipHost: launchpadMachineSlot,
          launchpadComposerScopeKey: props.pendingLaunchpadCreation?.composerScopeKey,
          launchpadMaterializing,
          launchpadError: props.launchpadError,
          onClearLaunchpadError: props.onClearLaunchpadError,
          launchpadConfigurationError: props.launchpadConfigurationError,
          onReloadLaunchpadConfiguration: props.onReloadLaunchpadConfiguration,
          onMaterializeLaunchpad: handleMaterializeLaunchpad,
          onCancelLaunchpad: props.onCancelLaunchpad,
          onCancelLaunchpadStartup: props.pendingLaunchpadCreation?.onCancel,
          launchpadStartupCancelling: props.pendingLaunchpadCreation?.cancelling,
          launchpadStartupCancellable: props.pendingLaunchpadCreation?.startup?.cancellable,
          launchpadCancelRequest: props.launchpadCancelRequest,
          onDetachLaunchpadParent: props.onDetachLaunchpadParent,
          onSelectLaunchpadParent: props.onSelectLaunchpadParent,
          onUpdateLaunchpad: props.onUpdateLaunchpad,
          onSelectDirectoryFromPicker: props.onSelectDirectoryFromPicker,
          onSelectNoDirectoryFromPicker: props.onSelectNoDirectoryFromPicker,
          onPickAndRegisterDirectory: props.onPickAndRegisterDirectory,
          onPickAndAttachDirectoryToThread: props.onPickAndAttachDirectoryToThread,
          onClearPickDirectoryError: props.onClearPickDirectoryError,
          pickDirectoryError: props.pickDirectoryError,
          pickingDirectory: props.pickingDirectory,
        }
      : {
          readTranscriptEntries: readComposerTranscriptEntries,
          activeTurnConfirmed: props.activeTurnConfirmed,
          activeTurnId: props.activeTurnId,
          addOptimisticReviewEntry: props.addOptimisticReviewEntry,
          bindOptimisticReviewEntryToTurn: props.bindOptimisticReviewEntryToTurn,
          beginReviewSubmission: props.beginReviewSubmission,
          addOptimisticUserMessage: props.addOptimisticUserMessage,
          bindOptimisticUserMessageToTurn: props.bindOptimisticUserMessageToTurn,
          onForkThread: props.onForkThread,
          onCreateSubthread: props.onCreateSubthread,
          readThreadWorktreeAvailability: props.readThreadWorktreeAvailability,
          onShowMcpInventory: showMcpInventory,
          onShowRunningMonitors: showRunningMonitors,
          onLockThread: lockThreadFromComposer,
          onOpenArtifactReviewer: artifactReviewerController.composerOpenHandler,
          mcpConnectionCount: threadMcpConnectionCount,
          replySubmission: asyncQuestionReply,
          draftRestore: rewoundPromptRestore,
          onDraftRestoreHandled: handleDraftRestoreHandled,
          onReplySubmissionSettled: handleReplySubmissionSettled,
          onReplySubmissionTaken: handleReplySubmissionTaken,
          reviewRequest: todoReviewRequest,
          onReviewRequestHandled: handleReviewRequestHandled,
          onReviewSetupChange: handleReviewSetupChange,
          focusRequest: props.composerFocusRequest,
          onFocusRequestHandled: props.onComposerFocusRequestHandled,
          composerInsertRequest: props.composerInsertRequest,
          onComposerInsertRequestHandled: props.onComposerInsertRequestHandled,
          onReviewStarted: handleReviewStarted,
          workspaceActionsBlocked: props.workspaceActionsBlocked,
          autoCompaction: props.autoCompaction,
          contextWindow: props.contextWindow,
          onActiveTurnIdChange: props.onActiveTurnIdChange,
          onPendingStatusChange: props.onPendingStatusChange,
          onUserRepliedToThread: props.onUserRepliedToThread,
          onRefreshNavigation: props.onRefreshNavigation,
          onHandoffThreadWorkspace: props.onHandoffThreadWorkspace,
          workspaceHandoffRequest,
          onWorkspaceHandoffAvailabilityChange: setWorkspaceHandoffAvailability,
          onMoveThreadToMainCheckout: props.onMoveThreadToMainCheckout,
          onBeforeStartTurn:
            selectedThread?.gitBranch && props.desktopApi?.checkThreadBranchDrift
              ? handleBeforeStartTurn
              : undefined,
          onBeforeSendTurn: handleBeforeSendTurn,
          onMoveEnvActionsToSidebar:
            actionRunsDock === "above" && envActionRuns.length > 0
              ? moveActionRunsToSidebar
              : undefined,
          onDismissEnvActionRun: dismissEnvActionRun,
          onStopEnvActionRun: stopEnvActionRun,
          hiddenEnvActionRunIds: dismissedEnvActionRunIds,
          showEnvActionAnchors: actionRunsDock === "above",
          onSetExecutionMode: props.onSetExecutionMode,
          onSetAcpRuntimeOption: props.onSetAcpRuntimeOption,
          onCancelExecutionModeQueue: props.onCancelExecutionModeQueue,
          onSetThreadModelSettings: props.onSetThreadModelSettings,
          onSetThreadPrAutoDispatch: props.onSetThreadPrAutoDispatch,
          onCancelThreadPrAutoDispatch: props.onCancelThreadPrAutoDispatch,
          onSendThreadPrAutoDispatchNow: props.onSendThreadPrAutoDispatchNow,
          backgroundPrPollingEnabled: props.backgroundPrPollingEnabled,
          prAutoDispatchAllowed: props.prAutoDispatchAllowed,
          watchMergeBuildsDefault: props.watchMergeBuildsDefault,
          onAttachDirectoryReferences: props.onAttachDirectoryReferences,
          pendingRequestActive: Boolean(props.pendingRequest),
          pendingUserInputActive: Boolean(
            props.pendingUserInput || props.pendingMcpInteraction
          ),
          removeOptimisticMessage: props.removeOptimisticMessage,
          setExecutionModeError: props.setExecutionModeError,
          onClearExecutionModeError: props.onClearExecutionModeError,
          threadModelSettingsError: props.setThreadModelSettingsError,
          onClearThreadModelSettingsError: props.onClearThreadModelSettingsError,
          thread: selectedThread,
          threadBusy: props.threadBusy,
          updatingExecutionMode: props.updatingExecutionMode,
        };
  const { workspaceRecoverySlot, composerReplacedByRecovery } = useWorkspaceRecovery({
    props, selectedThread, selectedThreadKey, threadView,
    adoptedComposer: Boolean(nextSlotLineage.adoptedThreadScope),
  });
  // ThreadView's one composer: the launchpad's centred column, or a flex item
  // of the thread's `.thread-view__primary` (the thread slot is
  // `display: contents`). The key decides when the composer survives a move
  // between a launchpad and a thread; see `composer-slot.ts`.
  const composerSlotElement = composerView ? (
    <div
      key={composerSlot}
      className={
        composerLaunchpad
          ? `thread-view__launchpad-composer${launchpadMaterializing ? " is-materializing" : ""}`
          : "thread-view__composer-slot"
      }
    >
      {composerLaunchpad && launchpadMaterializing ? (
        <div className="thread-view__launchpad-transcript">
          <article className="launchpad-submitted-message" aria-label="Submitted message">
            <div className="transcript-list__content">
              <TranscriptMessage
                applications={props.applications}
                desktopApi={props.desktopApi}
                message={launchpadSubmittedMessage}
                parentThreadId=""
                skills={props.skills}
                onOpenImage={openImageGallery}
              />
            </div>
          </article>
          {launchpadMaterializeError ? (
            <LaunchpadMaterializeFailure
              directoryLabel={composerLaunchpad.directoryLabel}
              error={launchpadMaterializeError}
              onClose={() => {
                setLaunchpadMaterializing(false);
                setLaunchpadMaterializeError(undefined);
              }}
            />
          ) : (
            <section
              className="transcript-panel transcript-panel--pending"
              aria-label="Preparing transcript"
            >
              <div className="launchpad-pending">
                <p className="eyebrow">Preparing transcript</p>
                <h3>Starting {composerLaunchpad.directoryLabel}</h3>
                {props.pendingLaunchpadCreation ? <p><StartupTiming submittedAt={props.pendingLaunchpadCreation.submittedAt} startedAt={props.pendingLaunchpadCreation.startup?.startedAt} /></p> : null}
                {props.pendingLaunchpadCreation?.startup?.stages?.length ? (
                  <ThreadStartupSteps
                    stages={props.pendingLaunchpadCreation.startup.stages}
                    backend={composerLaunchpad.backend}
                    ownerClockOffsetMs={props.pendingLaunchpadCreation.ownerClockOffsetMs}
                    cancelling={props.pendingLaunchpadCreation.cancelling || props.pendingLaunchpadCreation.startup.phase === "cancelling"}
                  />
                ) : null}
                {props.pendingLaunchpadCreation?.cancelError ? <p role="alert">{props.pendingLaunchpadCreation.cancelError}</p> : null}
                {props.pendingLaunchpadCreation?.connectionLost ? <p role="status">Connection to owner interrupted. Startup status will resume when it reconnects. Cancellation must be confirmed by the owner.</p> : null}
                <p>
                  {launchpadRunningCodexEnvironmentSetup
                    ? `Running the ${
                        selectedLaunchpadCodexEnvironment?.name ?? "environment"
                      } setup first. The transcript will appear here when the thread is ready.`
                    : "Your prompt is pending while the thread starts."}
                </p>
              </div>
            </section>
          )}
        </div>
      ) : workspaceRecoverySlot}
      {/* Second child in both modes, so React matches it by position when
          the slot itself survives. */}
      {composerReplacedByRecovery ? (
        <div className="composer__footer">
          <div className="composer__application-actions" role="group" aria-label="Composer tools">
            {integratedTerminal ? <ComposerTerminalToggle {...integratedTerminal} /> : null}
          </div>
        </div>
      ) : <Composer
        replyMachineLabel={props.replyMachineLabel}
        backends={props.backends}
        applications={props.applications}
        integratedTerminal={integratedTerminal}
        codexFastAllowed={props.codexFastAllowed}
        desktopApi={props.desktopApi}
        onShowNotice={props.onShowNotice}
        onShowMcpAccess={
          composerLaunchpad
            ? props.activeFederationTarget ? undefined : showLaunchpadMcpAccess
            : threadMcpAccessSupported ? showThreadMcpAccess : undefined
        }
        composerImplementation={props.composerImplementation}
        composerCovered={props.composerCovered}
        dictationAvailable={props.dictationAvailable}
        dictationProvider={props.dictationProvider}
        draftStore={props.composerDraftStore}
        directory={props.selectedDirectory}
        directories={props.directories}
        {...offlineNotices.composerProps}
        threadConfigurationReady={composerLaunchpad ? undefined : props.threadConfigurationReady}
        threadConfigurationPreview={composerLaunchpad ? undefined : props.threadConfigurationPreview}
        environmentSetup={
          composerLaunchpad
            ? launchpadEnvironmentSetup
            : selectedThreadEnvironmentSetup
        }
        fullAccessRiskWarningDismissed={
          props.fullAccessRiskWarningDismissed
        }
        onDismissFullAccessRiskWarning={
          props.onDismissFullAccessRiskWarning
        }
        skillCatalogTargetKey={props.skillCatalogTargetKey}
        onEnsureSkillsLoaded={props.onEnsureSkillsLoaded}
        codexSkillProfiles={props.codexSkillProfiles}
        onOpenProviderSettings={props.onOpenProviderSettings}
        onOpenCodexSkillProfiles={props.onOpenCodexSkillProfiles}
        onPickDirectoryForReference={props.onPickDirectoryForReference}
        pastedImageMaxPatches={props.pastedImageMaxPatches}
        pdfAnalysisEnabled={props.pdfAnalysisEnabled}
        reviewAutoFixDefault={props.reviewAutoFixDefault}
        tokenMiserCaptureEnabled={props.tokenMiserCaptureEnabled}
        tokenMiserEnabled={props.tokenMiserEnabled}
        tokenMiserDefaultEnabled={props.tokenMiserDefaultEnabled}
        monitorJobSuggestionsDefaultEnabled={props.monitorJobSuggestionsDefaultEnabled}
        skillError={props.skillError}
        onClearSkillError={props.onClearSkillError}
        skillLoading={props.skillLoading}
        providerCommands={props.providerCommands ?? []}
        skills={props.skills}
        threads={props.threads}
        onEditEnvironments={props.onEditEnvironments}
        {...composerModeProps}
      />}
    </div>
  ) : null;

  const { ports, threadLinks } = useSelectedThreadServices(props, selectedThread, onActiveContextTabChange);
  const header = renderThreadViewHeader({
    props,
    selectedThread,
    composerLaunchpad,
    pendingForkEnvironmentSetup,
    emptyView,
    sidebarHidden,
    contextRailPinned,
    onToggleSidebar,
    onContextRailPinnedChange,
    setLaunchpadMachineSlot,
    rewind: threadRewindSupport ? {
      disabledReason: rewindDisabledReason
        ?? (hasRewindableMessages ? undefined : "No prompts to rewind to yet"),
      onOpen: openLastPromptRewind,
    } : undefined,
    ports: ports.header,
  });
  const hasRegisteredProjects = useMemo(
    () => hasRegisteredProjectDirectory(props.directories ?? []),
    [props.directories],
  );
  const hasCompletedAssistantReply = useMemo(
    () => hasCompletedAssistantResponse(visibleTranscriptEntries),
    [visibleTranscriptEntries],
  );
  const showDayOneEmptyHero = shouldShowDayOneEmptyHero({
    launchpad: composerLaunchpad,
    launchpadMaterializing,
    isRemote: Boolean(props.activeFederationTarget),
    hasRegisteredProjects,
    scratchModeChosen,
  });
  const showSecondThreadWorktreePrompt = shouldShowSecondThreadWorktreePrompt({
    selectedThread,
    selectedDirectory: props.selectedDirectory,
    hasCompletedAssistantReply,
    activeTurnId: props.activeTurnId,
    totalThreadCount: props.totalThreadCount,
    pendingThreadStartCount: props.pendingThreadStartCount,
    isRemote: Boolean(props.activeFederationTarget),
    dismissed: props.secondThreadWorktreePromptDismissed,
  });
  const launchpadConnectionTiles = composerLaunchpad && !launchpadMaterializing ? (
    <LaunchpadConnectionTiles
      view={props}
      launchpad={composerLaunchpad}
      onOpenSettings={openMcpConnectionSettings}
    />
  ) : null;
  // Each view's own part of the chat column, ahead of the composer slot. The
  // fragments are keyed so React never matches one view's children against
  // another's; only the composer slot, a sibling of these, crosses views.
  const primaryContent = renderThreadPrimaryContent();

  function renderThreadPrimaryContent() {
    return (
      pendingThreadStart ? (
        <PendingThreadStartContent
          creation={pendingThreadStart}
          desktopApi={props.desktopApi}
          message={launchpadSubmittedMessage}
          skills={props.skills}
        />
      ) : emptyView ? null : pendingForkEnvironmentSetup ? (
        <div className="thread-view__launchpad-composer">
          <LaunchpadEnvironmentSetupPending
            command={
              launchpadSetupProgress?.command ??
              pendingForkEnvironmentSetup.command
            }
            confirmedCwd={launchpadSetupProgress?.cwd}
            cwd={launchpadSetupProgress?.cwd ?? pendingForkEnvironmentSetup.cwd}
            desktopApi={props.desktopApi}
            directoryLabel={pendingForkEnvironmentSetup.directoryLabel}
            environmentName={
              launchpadSetupProgress?.environmentName ??
              pendingForkEnvironmentSetup.environmentName
            }
            progress={launchpadSetupProgress}
          />
        </div>
      ) : composerLaunchpad ? (
        <Fragment key="launchpad">
          {showDayOneEmptyHero ? (
            <DayOneLaunchpadHero
              pickingDirectory={props.pickingDirectory}
              pickDirectoryError={props.pickDirectoryError}
              onOpenProjectFolder={
                props.onPickAndRegisterDirectory
                  ? () => {
                      props.onClearPickDirectoryError?.();
                      props.onPickAndRegisterDirectory?.();
                    }
                  : undefined
              }
              onTryScratchThread={() => {
                setScratchModeChosen(true);
                window.requestAnimationFrame(() => {
                  const composerEl = document.getElementById("thread-composer");
                  composerEl?.focus();
                });
              }}
            />
          ) : null}
          {launchpadConnectionsDock === "launchpad" ? (
            <div
              ref={launchpadConnectionsRef}
              aria-label="Connections"
              className={`thread-view__connections${
                connectionsArriving ? " is-arriving" : ""
              }`}
              role="group"
              tabIndex={0}
              onAnimationEnd={(event) => {
                if (event.target === event.currentTarget) setConnectionsArriving(false);
              }}
            >
              {props.onLaunchpadConnectionsDockChange ? (
              <div className="thread-view__connections-bar">
                <button
                  ref={connectionsDockButtonRef}
                  className="thread-view__connections-dock tooltip-target"
                  data-tooltip="Move the connection cards to the sidebar"
                  type="button"
                  onClick={moveConnectionsToSidebar}
                >
                  <ArrowRightToLineIcon size={14} aria-hidden="true" />
                  Move to sidebar
                </button>
              </div>
              ) : null}
              <div className="pwrsuite-tiles">{launchpadConnectionTiles}</div>
            </div>
          ) : null}
          {launchpadMcpAccessOpen && !props.activeFederationTarget ? (
            <McpAccessPanel
              backend={composerLaunchpad.backend}
              desktopApi={props.desktopApi}
              selection={{
                connectionIds: composerLaunchpad.mcpConnectionIds ?? [],
                providerServersEnabled:
                  composerLaunchpad.mcpProviderServersEnabled !== false,
              }}
              onDismiss={() => setLaunchpadMcpAccessOpen(false)}
              onOpenSettings={openMcpConnectionSettings}
              onSelectionChange={async (selection) => {
                await props.onUpdateLaunchpad?.(
                  composerLaunchpad.directoryKey,
                  {
                    mcpConnectionIds: selection.connectionIds,
                    mcpProviderServersEnabled:
                      selection.providerServersEnabled,
                  },
                );
              }}
            />
          ) : null}
        </Fragment>
      ) : (
        <Fragment key="thread">
          {/* Inside the chat column, not the header: a conditional row in
              the header moves `.thread-view__layout`, and the context rail
              is anchored to it. See `ThreadWarnings`. */}
          {selectedThread ? <ThreadWarnings thread={selectedThread} /> : null}
          {threadTodos && !(contextRailPinned && activeContextTab === "todos") ? (
            <ThreadTodoStack
              threadKey={threadTodos.threadKey}
              todos={threadTodos.todos}
              view={threadTodos.view}
              threadRunning={Boolean(props.activeTurnId)}
              onStartReview={threadLock ? undefined : startTodoReview}
              reviewSetup={threadLock ? undefined : todoReviewSetup}
              onDoHere={threadLock ? undefined : doTodoHere}
              findOpen={props.findOpen}
              revealRequest={props.threadTodoRevealRequest}
              onFocusTranscript={() => {
                const panel = transcriptPanelRef.current;
                (panel?.querySelector<HTMLElement>(".transcript-list__items") ?? panel)?.focus();
              }}
            />
          ) : null}
          {props.findOpen ? (
            <ThreadFindBar
              containerRef={transcriptPanelRef}
              refreshKey={visibleTranscriptEntries}
              initialQuery={props.findInitialQuery}
              turnId={props.findTurnId}
              focusNonce={props.findFocusNonce}
              hasMoreHistory={hasMoreTranscriptHistory}
              loadingMore={props.loadingMore}
              onLoadOlder={loadOlderTranscript}
              onClose={() => props.onFindOpenChange?.(false)}
            />
          ) : null}

          {props.staleOwnerNotice ? (
            <AllMachinesStaleBanner
              machineLabel={props.staleOwnerNotice.machineLabel}
              staleSinceMs={props.staleOwnerNotice.staleSinceMs}
            />
          ) : null}

          <section
            className="transcript-panel"
            aria-label="Transcript"
            ref={transcriptPanelRef}
            tabIndex={-1}
          >
            <TranscriptTerminalActionContext.Provider
              value={
                canRunInSelectedThreadTerminal
                  ? runCommandInSelectedThreadTerminal
                  : undefined
              }
            >
            <TranscriptReviewActionContext.Provider
              value={selectedThread && !selectedThread.lock ? runReviewAgain : undefined}
            >
            <SavePromptHost desktopApi={props.desktopApi} project={savePromptProject(selectedThread)}>
            <TranscriptList
              entries={visibleTranscriptEntries}
              onOpenArtifactsInDetails={showArtifactsInDetails}
              prContextThread={selectedThread}
              rewind={transcriptRewind}
              permissionTransitions={selectedThread!.permissionTransitionLog}
              messagingBindingTransitions={
                selectedThread!.messagingBindingTransitionLog
              }
              questionnaireActivities={
                selectedThread!.questionnaireActivityLog
              }
              turnFailures={selectedThread!.turnFailureLog}
              rewinds={selectedThread!.rewindLog}
              forkFromTurn={forkFromTurn}
              launchedThreads={selectedThread!.launchedThreadLog}
              launchedTodos={launchedTodos}
              onOpenLaunchedTodoThread={props.threadTodos?.openStartedThread}
              rewindUndo={rewindUndo}
              activeTurnId={props.activeTurnId}
              activeTurnStartedAt={props.activeTurnStartedAt}
              applications={props.applications}
              directoryPaths={selectedThreadDirectoryPaths}
              desktopApi={props.desktopApi}
              error={props.transcriptError}
              fileViewerContext={fileViewerContext}
              loading={props.loading}
              loadingKey={threadTodoKey}
              loadingSourceLabel={transcriptThreadLinkTarget?.scope === "remote"
                ? selectedThread?.federation?.instanceLabel ?? props.activeFederationOwnerLabel
                : undefined}
              onRetryLoad={props.onReloadThread}
              onLoadDetails={props.onLoadThreadDetails}
              loadingMore={props.loadingMore}
              linkedTurnId={delegationJump.linked?.turnId ?? props.linkedTurnId}
              linkedMessageId={delegationJump.linked?.messageId ?? props.linkedMessageId}
              linkedMessageRequestKey={delegationJump.linked?.key ?? props.linkedMessageRequestKey}
              pagination={visibleTranscriptPagination}
              peerCapabilities={selectedThread?.federation?.capabilities}
              parentThreadId={selectedThread!.id}
              parentThreadBackend={selectedThread!.source}
              threadLinkSource={transcriptThreadLinkSource}
              // File-diff activity renders in the LiveWorkRail above
              // the composer (issue #495). Generic tool activity has no
              // rail body, so keep it in the transcript while the turn
              // is live instead of collapsing the UI to a bare
              // "Thinking" indicator.
              pendingActivityEntry={pendingTranscriptActivityEntry}
              pendingAssistantMessage={props.pendingAssistantMessage}
              transientMessage={props.transientMessage}
              transientMessages={props.transientMessages}
              pendingPlanEntry={undefined}
              pendingMcpInteraction={props.pendingMcpInteraction}
              pendingRequest={props.pendingRequest}
              pendingUserInput={props.pendingUserInput}
              pendingUserInputImagesUnavailableReason={
                selectedThread
                && !threadSupportsFederationCapability(selectedThread, "questionnaire_answer_images_v1")
                  ? QUESTIONNAIRE_ANSWER_IMAGES_UNSUPPORTED_MESSAGE
                  : undefined
              }
              pendingStatusText={props.pendingStatusText}
              agentCommandsStatus={props.agentCommandsStatus}
              onShowAgentCommands={showAgentCommands}
              pendingRemoteWork={transcriptRemoteWork}
              prependAnchorId={transcriptWindow.contiguousStartEntry?.id}
              runningTurnUsageText={props.runningTurnUsageText}
              expandedActivityIds={props.expandedTranscriptActivityIds}
              expandedWorkPhaseGroupIds={
                props.expandedTranscriptWorkPhaseGroupIds
              }
              restoredViewport={props.transcriptViewport}
              reglueRequestKey={transcriptReglueRequestKey}
              skills={props.skills}
              subAgents={selectedThread!.subAgents}
              pendingProtocolActivityEntries={pendingProtocolActivityEntries}
              pendingUsageActivityEntry={pendingUsageActivityEntry}
              threadId={`${selectedThread!.source}:${selectedThread!.id}`}
              onLoadOlder={loadOlderTranscript}
              onLinkedMessageHandled={() => {
                delegationJump.clear();
                props.onLinkedMessageHandled?.();
              }}
              onOpenImage={openImageGallery}
              sentAsyncQuestionAnswers={threadSentAsyncQuestionAnswers}
              onAnswerAsyncQuestions={
                props.composerDisabled ? undefined : handleAnswerAsyncQuestions
              }
              {...transcriptQuestionProps}
              onExpandedActivityIdsChange={
                props.onExpandedTranscriptActivityIdsChange
              }
              onExpandedWorkPhaseGroupIdsChange={
                props.onExpandedTranscriptWorkPhaseGroupIdsChange
              }
              {...transcriptControls}
              onViewportChange={props.onTranscriptViewportChange}
            />
            </SavePromptHost>
            </TranscriptReviewActionContext.Provider>
            </TranscriptTerminalActionContext.Provider>
            {pendingRequestError ? (
              <TranscriptError desktopApi={props.desktopApi} text={pendingRequestError} />
            ) : null}
          </section>

          <LiveWorkRail
            applications={props.applications}
            changedFilesEntry={liveWorkRailChangedFilesEntry}
            desktopApi={props.desktopApi}
            directoryPaths={selectedThreadDirectoryPaths}
            fileViewerContext={fileViewerContext}
            editedFileGroups={
              editedFilesDock === "above" ? editedFileGroups : undefined
            }
            editedFileCommitStates={editedFileCommitStates}
            editedFilesWorktreeRoot={editedFilesWorktreeRoot}
            onOpenEditedFile={handleOpenEditedFile}
            onScrollToTurn={handleScrollToTurn}
            pinned={!props.activeTurnId}
            planEntry={
              pendingPlanEntry ??
              (props.activeTurnId ? undefined : lastCompletedPlanEntry)
            }
            onMoveEditedFilesToSidebar={
              editedFilesDock === "above" ? moveEditedFilesToSidebar : undefined
            }
          />

          {showSecondThreadWorktreePrompt && props.selectedDirectory && props.onStartNewWorktreeThread ? (
            <SecondThreadWorktreePrompt
              projectLabel={props.selectedDirectory.label}
              busy={props.startingNewWorktreeThread}
              onStartNewWorktree={() => {
                void props.onStartNewWorktreeThread?.(props.selectedDirectory!);
              }}
              onDismiss={() => {
                props.onDismissSecondThreadWorktreePrompt?.();
              }}
            />
          ) : null}

          {mcpInventoryRequest
            && mcpInventoryRequest.threadOwnerKey === mcpThreadOwnerKey
            && (selectedThread?.source === "codex"
              || selectedThread?.source === "claude") ? (
            <McpInventoryPanel
              desktopApi={props.desktopApi}
              onDismiss={() => setMcpInventoryRequest(undefined)}
              key={mcpThreadOwnerKey}
              onOpenImport={props.onOpenMcpImport}
              onRetry={() => retryMcpSignIn(mcpInventoryRequest.threadOwnerKey)}
              request={mcpInventoryRequest}
              thread={selectedThread}
            />
          ) : null}

          {/* The owner serves its gateway inventory and persists the selection. */}
          {threadMcpAccessOpen
            && selectedThread
            && threadMcpAccessSupported ? (
            <ThreadMcpAccessPanel
              key={`access:${mcpThreadOwnerKey}`}
              backend={selectedThread.source}
              desktopApi={props.desktopApi}
              threadId={selectedThread.id}
              federationTarget={mcpFederationTarget}
              onDismiss={() => setThreadMcpAccessKey(undefined)}
              onOpenSettings={mcpFederationTarget ? undefined : openMcpConnectionSettings}
            />
          ) : null}
        </Fragment>
      )
    );
  }
  // The rail's thread-only props. A launchpad or a fork in setup has no
  // thread to describe.
  const contextPanelThreadProps: Partial<ComponentProps<typeof ThreadContextPanel>> =
    threadView
      ? {
          activeTurnId: props.activeTurnId,
          artifacts: threadArtifacts,
          outputFiles,
          changesReveal,
          editedFileGroups,
          editedFileCommitStates,
          editedFilesWorktreeRoot,
          onOpenEditedFile: handleOpenEditedFile,
          preferredEditor,
          onScrollToTurn: handleScrollToTurn,
          editedFilesDock,
          onEditedFilesDockChange,
          backgroundTerminals: props.backgroundTerminals,
          actionRuns: visibleEnvActionRuns,
          actionRunsDock,
          actionRunsEnvironmentName:
            selectedThread?.codexEnvironmentRuntime?.environmentName,
          onActionRunsDockChange,
          onShowActionRunsAboveComposer: showActionRunsAboveComposer,
          onDismissEnvActionRun: dismissEnvActionRun,
          onStopEnvActionRun: stopEnvActionRun,
          onRefreshNavigation: props.onRefreshNavigation,
          onFocusWaitingHeading: waitingHeadingThreadId && waitingHeadingThreadId === selectedThread?.id
            ? () => setWaitingHeadingThreadId(undefined)
            : undefined,
          onSetThreadPrAutoDispatch: props.onSetThreadPrAutoDispatch,
          onUnlockThread: props.onSetThreadLock
            ? async () => await props.onSetThreadLock?.(false)
            : undefined,
          platform: props.platform,
          thread: selectedThread,
          pricing: props.pricing,
          tokenMiserAccounting: props.tokenMiserAccounting,
          onOpenToolOutputIncidentExplorer: handleOpenToolOutputIncidentExplorer,
          pricingDisplayOptions: props.pricingDisplayOptions,
          threadPricingSummaryEnabled,
          researchEnabled,
          worktreeArchiveError: props.worktreeArchiveError,
          onRestoreWorktree: props.onRestoreWorktree,
          initialLoadDurationMs: props.initialLoadDurationMs,
          detailsControls: selectedThread
            ? buildThreadDetailsControls(
                props,
                selectedThread,
                integratedTerminal,
                composerReplacedByRecovery,
                requestWorkspaceHandoff,
                workspaceHandoffAvailability,
                selectedThreadEnvironmentSetup,
              )
            : undefined,
          artifactReviewer: artifactReviewerController.contextPanelProps,
          todos: threadTodos ? {
            view: threadTodos.view,
            threadKey: threadTodos.threadKey,
            projectKey: threadTodos.projectKey,
            projectOwner: threadTodos.projectOwner,
            onStartReview: threadLock ? undefined : startTodoReview,
            reviewSetup: threadLock ? undefined : todoReviewSetup,
            onDoHere: threadLock ? undefined : doTodoHere,
            // The card's own answer path: start, steer or queue.
            onAnswerQuestion: props.composerDisabled || threadLock ? undefined : handleAnswerAsyncQuestions,
            sentQuestionAnswers: threadSentAsyncQuestionAnswers,
            revealRequest: props.threadTodoRevealRequest,
          } : undefined,
        }
      : {};

  // Compile JSX separately from setup so both functions stay optimizable by V8.
  function renderThreadLayout() {
    return (
      <section
        data-markdown-renderer-available={incrementalMarkdownRenderer ? "incremental" : "standard"}
        className={`thread-view${
          emptyView || threadView ? "" : " thread-view--launchpad"
        }`}
        onClickCapture={threadLinks.onLinkClick}
        onAuxClickCapture={threadLinks.onLinkClick}
        style={
          emptyView
            ? undefined
            : ({
                "--context-rail-width": `${contextRailWidth}px`,
              } as CSSProperties)
        }
      >
        {header}
        {/* Keyed so leaving the empty state mounts a new layout box. Unkeyed,
            React reused the empty state's <div> and only swapped its class,
            so `.thread-view__layout`'s padding-right transition (there for
            pinning and unpinning the rail) slid the gutter from 16px to the
            pinned rail's width whenever a thread or launchpad replaced the
            empty state, and the composer rewrapped as the column narrowed
            under it. */}
        {emptyView && props.emptyContent ? (
          <div key="empty" className="thread-empty-state thread-empty-state--setup">
            <RemotePeerOfflineBanner notice={offlineNotices.windowNotice} />
            {props.emptyContent}
          </div>
        ) : emptyView ? (
          <div key="empty" className="thread-empty-state">
            <RemotePeerOfflineBanner notice={offlineNotices.windowNotice} />
            <div className="thread-empty-state__content">
              <p className="eyebrow">Thread detail</p>
              <h2>Select a thread</h2>
              <p>
                Inbox stays above every other lens. Pick a thread to read the full
                transcript, or open a project launchpad from Directories.
              </p>
            </div>
          </div>
        ) : (
          <div
            key="layout"
            ref={setThreadLayout}
            className={`thread-view__layout${
              contextRailPinned ? " has-pinned-context-rail" : ""
            }${contextRailResizing ? " is-resizing-context-rail" : ""}`}
            data-terminal-dock={terminalLayoutDock}
            data-terminal-maximized={
              terminalSideOpen && selectedThreadTerminalMaximized ? "" : undefined
            }
          >
            <div
              ref={setPrimaryColumn}
              className={`thread-view__primary${threadLock ? " thread-view__primary--locked" : ""}`}
            >
              <CelestialWatermark
                icon={threadView ? celestialWatermarkIcon : launchpadWatermarkIcon}
              />
              {threadLinks.notice}
              {selectedThread ? <ContinueAfterStatus thread={selectedThread} api={props.desktopApi} onReview={threadLock ? undefined : openReviewSetup} /> : null}
              {primaryContent}
              {selectedThread ? (
                <ThreadSetup
                  key={`setup:${threadOwnerTarget?.scope === "remote" ? threadOwnerTarget.instanceId : "local"}:${selectedThread.source}:${selectedThread.id}`}
                  origin={{ backend: selectedThread.source, threadId: selectedThread.id }}
                  ownerTarget={threadOwnerTarget?.scope === "remote" ? threadOwnerTarget : undefined}
                  onOpenSettings={threadOwnerTarget?.scope === "remote" ? undefined : props.onOpenSetupSettings}
                  onOpenAgent={openWorkerThread}
                  onFocusComposer={props.onFocusComposer}
                />
              ) : null}
              {selectedThread && threadOwnerTarget?.scope !== "remote" ? (
                <ThreadDelegations
                  origin={{ backend: selectedThread.source, threadId: selectedThread.id }}
                  onOpenWorker={openWorkerThread}
                  onJumpToResult={delegationJump.jumpToResult}
                  onFocusComposer={props.onFocusComposer}
                />
              ) : null}
              {selectedThread && selectedThread.linkedDirectories.length > 0 && (
                <ThreadVerifyRecovery
                  key={JSON.stringify([threadOwnerTarget, selectedThread.source, selectedThread.id])}
                  thread={selectedThread}
                  api={props.localDesktopApi ?? props.desktopApi}
                  active={Boolean(props.activeTurnId)}
                />
              )}
              {selectedThread && props.turnRecovery ? (
                <TurnRecoveryBanner
                  canControl={Boolean(props.onControlTurnRecovery)}
                  status={props.turnRecovery}
                  onAction={props.onControlTurnRecovery}
                />
              ) : null}
              {composerReplacedByRecovery ? (
                <RemotePeerOfflineBanner notice={offlineNotices.windowNotice} />
              ) : null}
              {composerSlotElement}
              {threadLock ? (
                <ThreadLockCard
                  lock={threadLock}
                  {...(props.onSetThreadLock
                    ? {
                        onUnlock: async () => await props.onSetThreadLock?.(false),
                        onEditNote: () => setLockNoteEditorThreadId(selectedThread?.id),
                      }
                    : {})}
                />
              ) : null}
              {threadLock && selectedThread && lockNoteEditorThreadId === selectedThread.id ? (
                <ThreadLockDialog
                  initialNote={threadLock.note}
                  mode="edit"
                  threadTitle={selectedThread.title}
                  onCancel={() => setLockNoteEditorThreadId(undefined)}
                  onSubmit={async (note) => {
                    await props.onSetThreadLock?.(true, note);
                    setLockNoteEditorThreadId(undefined);
                  }}
                />
              ) : null}
              {/* Both slots stay mounted and the host's ref moves between
                  them, so a dock change carries the live terminal across
                  without remounting it (see `useThreadTerminalHost`). */}
              {threadView && props.terminalSlotRef ? (
                <div
                  className="thread-terminal-slot"
                  ref={terminalSideDocked ? undefined : props.terminalSlotRef}
                />
              ) : null}
            </div>
            {threadView && props.terminalSlotRef ? (
              <div
                className={`thread-terminal-side${terminalSideOpen ? " is-open" : ""}`}
                ref={terminalSideDocked ? props.terminalSlotRef : undefined}
              />
            ) : null}
            <ThreadContextPanel
              activeTab={activeContextTab}
              backendError={props.backendError}
              backends={props.backends}
              providerHost={props.providerHost}
              onOpenProviderSettings={props.onOpenProviderSettings}
              onRequestAntigravityQuota={props.onRequestAntigravityQuota}
              ownerBackends={peerOwnerTarget ? peerOwnerSummaries.backends : undefined}
              desktopApi={props.desktopApi}
              onOpenAutomations={props.onOpenAutomations}
              decisionSettings={props.decisionSettings}
              onOpenDecisionSettings={props.onOpenDecisionSettings}
              onOpenResearchSettings={props.onOpenResearchSettings}
              onActiveTabChange={onActiveContextTabChange}
              onResizingChange={setContextRailResizing}
              onWidthChange={setContextRailWidth}
              width={contextRailWidth}
              pinned={contextRailPinned}
              spineRef={contextRailSpineRef}
              launchpadConnections={
                launchpadConnectionTiles && launchpadConnectionsDock === "sidebar"
                  ? {
                      content: launchpadConnectionTiles,
                      landing: connectionsLanding,
                      defaultTab: props.launchpadConnectionsDefaultTab,
                      onShowOnLaunchpad: showConnectionsOnLaunchpad,
                    }
                  : undefined
              }
              ports={ports.sidebar}
              {...contextPanelThreadProps}
            />
          </div>
        )}

        {composerView ? imageLightbox : null}
        {artifactReviewerController.modal}

        {threadView && branchDriftDialog && selectedThread ? (
          <div className="workspace-handoff-modal">
            <div
              ref={branchDriftDialogRef}
              aria-labelledby="branch-drift-title"
              aria-modal="true"
              className="workspace-handoff-dialog"
              role="dialog"
            >
              <div className="workspace-handoff-dialog__header">
                <h2 id="branch-drift-title">Thread branch changed</h2>
                <button
                  aria-label="Close branch warning"
                  className="workspace-handoff-dialog__close"
                  disabled={branchDriftBusy}
                  type="button"
                  onClick={() => {
                    setBranchDriftDialog(undefined);
                  }}
                >
                  x
                </button>
              </div>
              <p>
                The worktree is already on a different branch. PwrAgent will not change git state
                for you.
              </p>
              <dl className="workspace-handoff-dialog__branch-path">
                <div>
                  <dt>Thread expects</dt>
                  <dd>
                    <code className="workspace-handoff-dialog__branch-code">
                      {branchDriftDialog.expectedBranch}
                    </code>
                  </dd>
                </div>
                <span aria-hidden="true" className="workspace-handoff-dialog__branch-arrow">
                  -&gt;
                </span>
                <div>
                  <dt>Worktree is on</dt>
                  <dd>
                    <code className="workspace-handoff-dialog__branch-code">
                      {branchDriftDialog.observedBranch}
                    </code>
                  </dd>
                </div>
              </dl>
              <p>
                If earlier turns made commits on{" "}
                <code>{branchDriftDialog.expectedBranch}</code>, those commits may not be visible
                on <code>{branchDriftDialog.observedBranch}</code>.
              </p>
              <div className="workspace-handoff-dialog__comparison" aria-label="Branch choices">
                <div className="workspace-handoff-dialog__choice">
                  <section className="workspace-handoff-dialog__choice-copy">
                    <h3>I'll switch back</h3>
                    <p>
                      Keep the warning. This thread will continue to expect{" "}
                      <code>{branchDriftDialog.expectedBranch}</code>.
                    </p>
                    <p>
                      Next: switch the worktree back yourself.
                    </p>
                  </section>
                  <button
                    aria-label={
                      branchDriftDialog.reason === "turn"
                        ? `Cancel turn. I'll switch back to ${branchDriftDialog.expectedBranch}`
                        : `Keep warning. I'll switch back to ${branchDriftDialog.expectedBranch}`
                    }
                    className="button button--secondary workspace-handoff-dialog__action"
                    disabled={branchDriftBusy}
                    title={
                      branchDriftDialog.reason === "turn"
                        ? `Cancel this send and keep the warning for ${branchDriftDialog.expectedBranch}.`
                        : `Keep the warning so you can switch back to ${branchDriftDialog.expectedBranch}.`
                    }
                    type="button"
                    onClick={async () => {
                      if (branchDriftDialog.reason === "turn") {
                        setBranchDriftDialog(undefined);
                        return;
                      }

                      if (!props.desktopApi?.retainThreadBranchDrift || !selectedThread) {
                        setBranchDriftDialog(undefined);
                        return;
                      }

                      setBranchDriftBusy(true);
                      setBranchDriftError(undefined);
                      try {
                        await props.desktopApi.retainThreadBranchDrift({
                          backend: selectedThread.source,
                          federationTarget:
                            selectedThread.federation?.ref.target
                            ?? readRendererFederationTarget(),
                          threadId: selectedThread.id,
                          expectedBranch: branchDriftDialog.expectedBranch,
                          observedBranch: branchDriftDialog.observedBranch,
                        });
                        // Keep the owner's receipt while independently paged detail
                        // catches up. A pending check still holds the old summary.
                        acceptedBranchDriftRef.current = branchDriftRetentionKey(
                          selectedThread, branchDriftDialog.expectedBranch, branchDriftDialog.observedBranch,
                        );
                        await props.onRefreshNavigation?.();
                        setBranchDriftDialog(undefined);
                      } catch (error) {
                        setBranchDriftError(error instanceof Error ? error.message : String(error));
                      } finally {
                        setBranchDriftBusy(false);
                      }
                    }}
                  >
                    <span>
                      {branchDriftDialog.reason === "turn" ? "Cancel Turn" : "Keep Warning"}
                    </span>
                    <small>I'll switch back to {branchDriftDialog.expectedBranch}</small>
                  </button>
                </div>
                <div className="workspace-handoff-dialog__choice">
                  <section className="workspace-handoff-dialog__choice-copy">
                    <h3>Keep current branch</h3>
                    <p>
                      Update this thread so it expects{" "}
                      <code>{branchDriftDialog.observedBranch}</code> from now on.
                    </p>
                    <p>
                      Next: start the next turn with no warning.
                    </p>
                  </section>
                  <button
                    aria-label={`Accept current branch as correct. Continue working on ${branchDriftDialog.observedBranch} without further warnings`}
                    className="button button--primary workspace-handoff-dialog__action"
                    disabled={branchDriftBusy}
                    type="button"
                    onClick={async () => {
                      if (!props.desktopApi?.updateThreadExpectedBranch || !selectedThread) {
                        return;
                      }

                      setBranchDriftBusy(true);
                      setBranchDriftError(undefined);
                      try {
                        await props.desktopApi.updateThreadExpectedBranch({
                          backend: selectedThread.source,
                          federationTarget:
                            selectedThread.federation?.ref.target
                            ?? readRendererFederationTarget(),
                          threadId: selectedThread.id,
                          branch: branchDriftDialog.observedBranch,
                        });
                        await props.onRefreshNavigation?.();
                        setBranchDriftDialog(undefined);
                      } catch (error) {
                        setBranchDriftError(error instanceof Error ? error.message : String(error));
                      } finally {
                        setBranchDriftBusy(false);
                      }
                    }}
                  >
                    <span>Accept Current Branch as Correct</span>
                    <small>
                      Continue working on {branchDriftDialog.observedBranch} without further
                      warnings
                    </small>
                  </button>
                </div>
              </div>
              {branchDriftError ? (
                <p className="workspace-handoff-dialog__error">{branchDriftError}</p>
              ) : null}
            </div>
          </div>
        ) : null}


      </section>
    );
  }

  return <OpenThreadLinkProvider value={threadLinks.open}>{renderThreadLayout()}</OpenThreadLinkProvider>;
}

type ThreadDetailsControls = NonNullable<ComponentProps<typeof ThreadContextPanel>["detailsControls"]>;

function buildThreadDetailsControls(
  props: ThreadViewProps,
  selectedThread: NavigationThreadSummary,
  integratedTerminal: ComponentProps<typeof Composer>["integratedTerminal"],
  composerReplacedByRecovery: boolean,
  requestWorkspaceHandoff: ThreadDetailsControls["onRequestWorkspaceHandoff"],
  workspaceHandoffAvailability: WorkspaceHandoffAvailability | undefined,
  selectedThreadEnvironmentSetup: { phase: string; status: string } & ThreadDetailsControls["environmentSetup"] | undefined,
): ThreadDetailsControls {
  return {
    machineLabel: selectedThread.federation?.instanceLabel
      ?? (readRendererFederationTarget()
        ? readRendererFederationLabel() ?? "Owner"
        : props.localMachineLabel ?? "This machine"),
    ...(selectedThread.federation
      ? { peer: { status: selectedThread.federation.peerStatus } }
      : readRendererFederationTarget() ? { peer: {} } : {}),
    applications: props.applications,
    integratedTerminal,
    // The dialog lives in the composer; with it replaced, nothing could answer.
    onRequestWorkspaceHandoff: props.onHandoffThreadWorkspace && !composerReplacedByRecovery
      ? requestWorkspaceHandoff
      : undefined,
    workspaceHandoffAvailability,
    workspaceHandoffBlocked: Boolean(
      props.pendingRequest || props.pendingUserInput || props.pendingMcpInteraction,
    ),
    workspaceActionsBlocked: props.workspaceActionsBlocked,
    onEditEnvironments: props.onEditEnvironments,
    environmentSetup: selectedThreadEnvironmentSetup?.phase === "setup"
      && selectedThreadEnvironmentSetup.status === "running"
      ? selectedThreadEnvironmentSetup
      : undefined,
    configurationReadOnly: props.threadConfigurationReady === false,
    directories: props.directories,
    workspaceDirectories: props.selectedWorkspaceDirectories,
    autoFix: {
      backgroundPrPollingEnabled: props.backgroundPrPollingEnabled,
      prAutoDispatchAllowed: props.prAutoDispatchAllowed,
      watchMergeBuildsDefault: props.watchMergeBuildsDefault,
      directories: props.directories,
      onSetThreadPrAutoDispatch: props.onSetThreadPrAutoDispatch,
    },
  };
}

function useThreadFileViewerContext(
  selectedThread: NavigationThreadSummary | undefined,
  selectedThreadKey: string | undefined,
): {
  directoryPaths: string[];
  fileViewerContext: MarkdownFileViewerContext | undefined;
} {
  const directoryPaths = useMemo(
    () => (selectedThread ? transcriptDirectoryPaths(selectedThread) : []),
    [selectedThread],
  );
  const fileViewerContext = useMemo<MarkdownFileViewerContext | undefined>(() => {
    if (!selectedThread || !selectedThreadKey) {
      return undefined;
    }

    const projectPath = directoryPaths[0];

    return {
      key: selectedThreadKey,
      title: `Files - ${selectedThread.title}`,
      thread: { backend: selectedThread.source, threadId: selectedThread.id },
      threadTitle: selectedThread.title,
      ...(selectedThread.federation?.ref.target
        ? { federationTarget: selectedThread.federation.ref.target }
        : {}),
      ...(projectPath ? { projectPath } : {}),
      ...(directoryPaths.length > 0 ? { directoryPaths } : {}),
    };
  }, [directoryPaths, selectedThread, selectedThreadKey]);

  return { directoryPaths, fileViewerContext };
}

/** The selected thread's servers and localhost links, both read from the machine that owns it. */
function useSelectedThreadServices(
  props: ThreadViewProps,
  selectedThread: NavigationThreadSummary | undefined,
  onActiveContextTabChange: (tab: ContextTabId) => void,
) {
  const target = selectedThread?.federation?.ref.target ?? props.activeFederationTarget;
  const thread = {
    api: props.desktopApi?.threadServices,
    backend: selectedThread?.source,
    threadId: selectedThread?.id,
    instanceId: target?.scope === "remote" ? target.instanceId : undefined,
    ownerLabel: selectedThread?.federation?.instanceLabel ?? props.activeFederationOwnerLabel,
  };
  const ports = useThreadPortsDock({
    ...thread,
    dock: props.threadPortsDock ?? DEFAULT_THREAD_PORTS_DOCK,
    onDockChange: props.onThreadPortsDockChange ?? noop,
    onOpenTab: () => onActiveContextTabChange("ports"),
    desktopApi: props.desktopApi,
    onOpenFederationSettings: props.starMap?.onOpenFederationSettings,
  });
  return { ports, threadLinks: useThreadLinks(thread) };
}

// Pure header projection shared by the thread, launchpad and setup views.
function renderThreadViewHeader({
  props,
  selectedThread,
  composerLaunchpad,
  pendingForkEnvironmentSetup,
  emptyView,
  sidebarHidden,
  contextRailPinned,
  onToggleSidebar,
  onContextRailPinnedChange,
  setLaunchpadMachineSlot,
  rewind,
  ports,
}: {
  props: ThreadViewProps;
  selectedThread: NavigationThreadSummary | undefined;
  composerLaunchpad: NavigationLaunchpadDraft | undefined;
  pendingForkEnvironmentSetup: PendingForkEnvironmentSetup | undefined;
  emptyView: boolean;
  sidebarHidden: boolean;
  contextRailPinned: boolean;
  onToggleSidebar: () => void;
  onContextRailPinnedChange: (pinned: boolean) => void;
  setLaunchpadMachineSlot: (element: HTMLSpanElement | null) => void;
  rewind: ComponentProps<typeof ThreadHeader>["rewind"];
  ports: ReactNode;
}) {
  const headerChrome = {
    desktopApi: props.localDesktopApi ?? props.desktopApi,
    onOpenMessagingActivity: props.onOpenMessagingActivity,
    onOpenMessagingSettings: props.onOpenMessagingSettings,
    layout: {
      sidebarOpen: !sidebarHidden,
      railOpen: contextRailPinned,
      onToggleSidebar,
      onToggleRail: props.onToggleContextRail ?? (() => onContextRailPinnedChange(!contextRailPinned)),
    },
    masthead: props.mastheadActions,
    history: props.historyNav,
    starMap: props.starMap,
  };
  // Only a project the thread list shows is a link. A remote thread whose
  // project has no local counterpart still names it, as plain text.
  // `selectedDirectory` waits for the selected thread's detail, so until it
  // arrives the row's primary project is looked up the same way, by key. The
  // link and its caret are then there from the first frame, instead of
  // appearing a request later and pushing the title right.
  const rowPrimaryDirectory = selectedThread?.linkedDirectories[0];
  const rowPrimaryDirectoryKey = rowPrimaryDirectory
    ? classifyDirectory(rowPrimaryDirectory).key
    : undefined;
  const headerDirectory = props.selectedDirectory
    ?? (rowPrimaryDirectoryKey
      ? props.directories?.find((directory) => directory.key === rowPrimaryDirectoryKey)
      : undefined);
  const onRevealSelectedProjectInList = props.onRevealSelectedProjectInList;
  const projectThreadActions = props.projectThreadActions;
  const headerProject: ThreadHeaderProject | undefined =
    headerDirectory && onRevealSelectedProjectInList && projectThreadActions
      ? {
          directoryKey: headerDirectory.key,
          onReveal: () => onRevealSelectedProjectInList(headerDirectory),
          onCreateThread: () => projectThreadActions.onCreateThread(headerDirectory),
          ...(projectThreadActions.federationTargets.length > 0
            ? {
                federation: {
                  directory: headerDirectory,
                  targets: projectThreadActions.federationTargets,
                  check: projectThreadActions.checkFederationTargetProject,
                  onCreateThread: (instanceId: string) =>
                    projectThreadActions.onCreateThreadOnFederationTarget(
                      instanceId,
                      headerDirectory,
                    ),
                },
              }
            : {}),
        }
      : undefined;
  // The header names the provider of the model the composer shows, which is
  // the backend's default while the launchpad has chosen none.
  const launchpadHeaderModel = composerLaunchpad
    ? composerLaunchpad.model
      ?? backendDefaultModel(props.backends?.find((backend) => backend.kind === composerLaunchpad.backend))?.id
    : undefined;
  return props.pendingThreadStart ? (
    <ThreadPlaceholderHeader
      {...headerChrome}
      backend={props.pendingThreadStart.launchpad.backend}
      projectLabel={formatDirectoryDisplayLabel({
        kind: props.pendingThreadStart.launchpad.directoryKind,
        label: props.pendingThreadStart.directoryLabel,
      })}
      title={props.pendingThreadStart.title}
    />
  ) : pendingForkEnvironmentSetup ? (
    <ThreadPlaceholderHeader
      {...headerChrome}
      backend={pendingForkEnvironmentSetup.backend}
      backendLabel={formatBackendLabel(
        pendingForkEnvironmentSetup.backend,
        props.backends,
      )}
      projectLabel={pendingForkEnvironmentSetup.directoryLabel}
      title="Forking thread"
    />
  ) : emptyView ? (
    <ThreadPlaceholderHeader {...headerChrome} title={props.emptyTitle ?? "Pick a Thread"} />
  ) : composerLaunchpad ? (
    <ThreadPlaceholderHeader
      {...headerChrome}
      backend={composerLaunchpad.backend}
      model={launchpadHeaderModel}
      backendLabel={formatOwnerProviderLabel(
        composerLaunchpad.backend,
        launchpadHeaderModel,
        props.backends,
      )}
      projectLabel={formatDirectoryDisplayLabel({
        kind: composerLaunchpad.directoryKind,
        label: composerLaunchpad.directoryLabel,
      })}
      // The composer's source row names the parent; the breadcrumb only says
      // what is being made.
      title={composerLaunchpad.parentThreadId ? "New sub-thread" : "New thread"}
      machineSlotRef={props.launchpadMachine ? setLaunchpadMachineSlot : undefined}
    />
  ) : (
    <ThreadHeader
      {...headerChrome}
      hasApprovalRequest={Boolean(props.pendingRequest)}
      machine={props.threadMachine}
      projectLabel={
        formatDirectoryDisplayLabel(headerDirectory)
        // Navigation rows already carry the primary project name. Keep it
        // visible while selected detail or its directory summary is loading,
        // including remote projects with no local directory counterpart.
        ?? rowPrimaryDirectory?.label
      }
      project={headerProject}
      thread={selectedThread!}
      backends={props.backends}
      onRevealSelectedThreadInList={props.onRevealSelectedThreadInList}
      titleRename={props.titleRename}
      rewind={rewind}
      openInOwnerWindow={props.openInOwnerWindow}
      ports={ports}
    />
  );
}

function RemotePeerOfflineBanner(props: { notice?: RemotePeerOfflineNotice }) {
  if (!props.notice) return null;
  return (
    <div className="thread-peer-offline-notice" role="status">
      <span className="thread-peer-offline-notice__dot" aria-hidden="true" />
      <span>{props.notice.message}</span>
    </div>
  );
}

// Stable component identity while connection selections update in either dock.
function LaunchpadConnectionTiles({ view, launchpad, onOpenSettings: openSettings }: {
  view: ThreadViewProps;
  launchpad: NavigationLaunchpadDraft;
  onOpenSettings: ((connectionId?: string) => void) | undefined;
}) {
  return (
    <>
      <PwrGitConnectionPrompt
        backend={launchpad.backend}
        desktopApi={view.desktopApi}
        enabled={
          launchpad.mcpConnectionIds?.includes(
            PWRGIT_MCP_CONNECTION_ID,
          ) === true
        }
        remoteOwnerLabel={
          view.activeFederationTarget
            ? view.activeFederationOwnerLabel ?? "the remote machine"
            : undefined
        }
        onEnabledChange={async (enabled) => {
          await view.onUpdateLaunchpad?.(
            launchpad.directoryKey,
            {
              mcpConnectionIds: pwrGitConnectionIds(
                launchpad.mcpConnectionIds,
                enabled,
              ),
            },
          );
        }}
      />
      {/* Both PwrSuite apps get a card, so each can be discovered,
          downloaded, and paired from here; per-thread selection also
          lives in the composer's MCP access panel, which reaches an
          existing thread too. The remote card offers access from the
          machine that owns the thread, and the local panel refuses to
          edit a remote thread's selection. */}
      <PwrSnapConnectionPrompt
        backend={launchpad.backend}
        desktopApi={view.desktopApi}
        enabled={
          launchpad.mcpConnectionIds?.includes(
            PWRSNAP_MCP_CONNECTION_ID,
          ) === true
        }
        remoteOwnerLabel={
          view.activeFederationTarget
            ? view.activeFederationOwnerLabel ?? "the remote machine"
            : undefined
        }
        onEnabledChange={async (enabled) => {
          await view.onUpdateLaunchpad?.(
            launchpad.directoryKey,
            {
              mcpConnectionIds: pwrSnapConnectionIds(
                launchpad.mcpConnectionIds,
                enabled,
              ),
            },
          );
        }}
      />
      {/* Third-party services, advertised until set up. A remote owner's
          key or CLI is invisible here, so a remote thread shows neither. */}
      <BoatConnectionPrompt
        backend={launchpad.backend}
        desktopApi={view.desktopApi}
        enabled={
          launchpad.mcpConnectionIds?.includes(BOAT_MCP_CONNECTION_ID) === true
        }
        remote={view.activeFederationTarget !== undefined}
        onEnabledChange={async (enabled) => {
          await view.onUpdateLaunchpad?.(
            launchpad.directoryKey,
            {
              mcpConnectionIds: boatConnectionIds(
                launchpad.mcpConnectionIds,
                enabled,
              ),
            },
          );
        }}
        onOpenSettings={openSettings ? () => openSettings(BOAT_MCP_CONNECTION_ID) : undefined}
      />
    </>
  );
}

function useWorkspaceRecovery({ props, selectedThread, selectedThreadKey, threadView, adoptedComposer }: {
  props: ThreadViewProps;
  selectedThread: NavigationThreadSummary | undefined;
  selectedThreadKey: string | undefined;
  threadView: boolean;
  adoptedComposer: boolean;
}) {
  // A thread whose worktree folder is gone gets the recovery card in the
  // composer's place. During a live turn the composer stays, so Stop is
  // still reachable, and the card waits for the turn to end.
  const [workspaceRecovery, setWorkspaceRecovery] = useState<{
    threadKey: string;
    outcome: WorkspaceRecoveryOutcome;
  }>();
  const workspaceRecoveryOutcome = workspaceRecovery && workspaceRecovery.threadKey === selectedThreadKey
    ? workspaceRecovery.outcome
    : undefined;
  // An archived thread's worktree is gone by design: restoring the thread
  // brings it back, so the archived card stands in for the missing one.
  const archivedThread = threadView && props.selectedThreadArchived === true
    ? selectedThread
    : undefined;
  const missingWorkspace = threadView && !workspaceRecoveryOutcome && !archivedThread
    ? selectedThread?.workspaceMissing
    : undefined;
  const missingWorkspaceOwnerStatus = selectedThread?.federation?.peerStatus;
  // A hibernated checkout keeps the composer: the next send restores it.
  const hibernatedWorkspace = threadView && !missingWorkspace
    ? selectedThread?.workspaceHibernated
    : undefined;
  const missingWorkspaceTurnActive = Boolean(props.activeTurnId);
  const owner = selectedThread?.federation?.ref.target ?? props.activeFederationTarget ?? readRendererFederationTarget();
  // The composer shows while the check runs, so a reply can reach a session
  // Claude deleted. Pausing the check during a turn starts a new one when
  // the turn settles, and a turn that failed on the gone session shows the card.
  const claudeRecovery = useClaudeSessionRecovery(
    threadView && !adoptedComposer && !missingWorkspaceTurnActive && selectedThread?.source === "claude"
      && owner?.scope !== "remote" && !archivedThread && !missingWorkspace && !selectedThread.lock
      ? selectedThread.id
      : undefined,
    props.desktopApi,
  );
  const composerReplacedByRecovery = Boolean(archivedThread ?? missingWorkspace ?? claudeRecovery) && !missingWorkspaceTurnActive;
  const workspaceRecoverySlot = archivedThread && selectedThreadKey ? (
    <ArchivedThreadCard
      key={selectedThreadKey}
      thread={archivedThread}
      ownerLabel={archivedThread.federation?.instanceLabel ?? props.activeFederationOwnerLabel}
      onRestore={props.onRestoreArchivedThread}
    />
  ) : missingWorkspace && selectedThread && selectedThreadKey ? (
    <MissingWorktreeCard
      key={`${selectedThreadKey}:${missingWorkspace.worktreePath}`}
      missing={missingWorkspace}
      ownerLabel={selectedThread.federation?.instanceLabel ?? props.activeFederationOwnerLabel}
      ownerOffline={
        Boolean(props.remotePeerOffline)
        || (
          missingWorkspaceOwnerStatus !== undefined
          && missingWorkspaceOwnerStatus !== "connected"
          && missingWorkspaceOwnerStatus !== "degraded"
        )
      }
      turnActive={missingWorkspaceTurnActive}
      onRecreate={props.onRecreateThreadWorktree
        ? async (options) => await props.onRecreateThreadWorktree!({
            worktreePath: missingWorkspace.worktreePath,
            ...options,
          })
        : undefined}
      onMoveToMainCheckout={props.onMoveThreadToMainCheckout
        ? async () => await props.onMoveThreadToMainCheckout!(missingWorkspace.worktreePath)
        : undefined}
      onArchive={props.onArchiveThread
        ? async () => await props.onArchiveThread!(selectedThread)
        : undefined}
      onRecovered={(outcome) => setWorkspaceRecovery({ threadKey: selectedThreadKey, outcome })}
    />
  ) : claudeRecovery && !missingWorkspaceTurnActive ? claudeRecovery : hibernatedWorkspace && selectedThreadKey ? (
    <HibernatedCheckoutCard
      key={`${selectedThreadKey}:${hibernatedWorkspace.worktreePath}`}
      workspace={hibernatedWorkspace}
      ownerLabel={selectedThread?.federation?.instanceLabel ?? props.activeFederationOwnerLabel}
      ownerOffline={
        Boolean(props.remotePeerOffline)
        || (
          missingWorkspaceOwnerStatus !== undefined
          && missingWorkspaceOwnerStatus !== "connected"
          && missingWorkspaceOwnerStatus !== "degraded"
        )
      }
      onRestore={props.onSetThreadCheckoutHibernation
        ? async () => await props.onSetThreadCheckoutHibernation!({ restore: true })
        : undefined}
      onKeepAwake={props.onSetThreadCheckoutHibernation
        ? async () => await props.onSetThreadCheckoutHibernation!({ keepAwake: true })
        : undefined}
    />
  ) : workspaceRecoveryOutcome ? (
    <WorkspaceRecoveryNotice
      outcome={workspaceRecoveryOutcome}
      onDismiss={() => setWorkspaceRecovery(undefined)}
    />
  ) : null;
  return { workspaceRecoverySlot, composerReplacedByRecovery };
}

// Rewind preview, execution, prompt restoration and undo share one owner context.
/**
 * Fork from here on answers. The thread's owner decides how far back a fork
 * can end (`threadForkFromTurn`); a fork uses the same workspace `/fork`
 * does, and navigation opens it once the owner has created it.
 */
function useThreadForkFromTurn(
  props: ThreadViewProps,
  ownerBackend: BackendSummary | undefined,
  /** The peer that owns the thread, when it is not this window's owner. */
  peerOwnerInstanceId: string | undefined,
) {
  const selectedThread = props.selectedThread;
  const peerOwnerLabel = peerOwnerInstanceId
    ? selectedThread?.federation?.instanceLabel ?? peerOwnerInstanceId
    : undefined;
  const onForkThread = props.onForkThread;
  const [busyMessageId, setBusyMessageId] = useState<string>();
  const busyRef = useRef(false);
  const ownerAvailable = ownerBackend?.available === true;
  const canFork = ownerBackend?.capabilities.forkThread === true;
  const forkScope = ownerBackend?.capabilities.threadForkFromTurn?.scope;
  const providerLabel = ownerBackend?.label ?? "The provider";
  const backend = selectedThread?.source;
  const threadBusy = Boolean(props.threadBusy);
  const availability = useMemo(
    () => backend && onForkThread && ownerAvailable
      ? resolveTurnForkAvailability({
          capabilities: {
            forkThread: canFork,
            ...(forkScope ? { threadForkFromTurn: { scope: forkScope } } : {}),
          },
          backend,
          providerLabel,
          ...(peerOwnerLabel ? { peerOwnerLabel } : {}),
          threadBusy,
        })
      : undefined,
    [backend, canFork, forkScope, onForkThread, ownerAvailable, peerOwnerLabel, providerLabel, threadBusy],
  );
  // While a turn runs every answer waits, so skip the scan as it streams.
  const latestAnswer = useMemo(
    () => availability && !availability.busyReason ? latestAnswerId(props.transcriptEntries) : undefined,
    [availability, props.transcriptEntries],
  );
  const activeTurnId = props.activeTurnId;
  const controlFor = useCallback(
    (message: AppServerThreadMessageEntry) => {
      const control = turnForkControlFor(message, availability, {
        latestAnswerId: latestAnswer,
        activeTurnId,
      });
      // One fork at a time: the others say why they wait instead of ignoring a click.
      return control && !control.disabledReason && busyMessageId && busyMessageId !== message.id
        ? { disabledReason: FORK_IN_PROGRESS_REASON }
        : control;
    },
    [activeTurnId, availability, busyMessageId, latestAnswer],
  );
  const onFork = useEventCallback((message: AppServerThreadMessageEntry): void => {
    const control = controlFor(message);
    const thread = selectedThread;
    if (!thread || !onForkThread || !control || control.disabledReason || busyRef.current) {
      return;
    }
    // The workspace `/fork` uses: the source's worktree when it has one.
    const mode: ThreadWorkspaceMode = thread.linkedDirectories.some((directory) => directory.kind === "worktree")
      ? "same-worktree"
      : "local";
    busyRef.current = true;
    setBusyMessageId(message.id);
    // Navigation reports a failed fork itself; this only ends the busy state.
    void onForkThread(thread, mode, control.target).catch(() => false).finally(() => {
      busyRef.current = false;
      setBusyMessageId(undefined);
    });
  });
  return useMemo(
    () => availability ? { controlFor, busyMessageId, onFork } : undefined,
    [availability, busyMessageId, controlFor, onFork],
  );
}

function useComposerThreadLock(onSetThreadLock: ThreadViewProps["onSetThreadLock"]) {
  return useMemo(
    () => onSetThreadLock
      ? async (note: string) => await onSetThreadLock(true, note)
      : undefined,
    [onSetThreadLock],
  );
}

/**
 * Rewind and Fork from here: the history controls on transcript messages,
 * both offered by the thread's owner.
 */
function useThreadRewind(
  props: ThreadViewProps,
  rewindOwnerBackend: BackendSummary | undefined,
  peerOwnerInstanceId: string | undefined,
) {
  const selectedThread = props.selectedThread;
  const forkFromTurn = useThreadForkFromTurn(props, rewindOwnerBackend, peerOwnerInstanceId);
  const [rewindConfirm, setRewindConfirm] = useState<RewindConfirmState>();
  const rewoundPromptRestoreId = useRef(0);
  const [rewoundPromptRestore, setRewoundPromptRestore] = useState<{
    id: number;
    threadId: string;
    backend: NavigationThreadSummary["source"];
    federationTarget?: FederationTarget;
    text: string;
    imageAttachments: RewoundPrompt["imageAttachments"];
    kind: "rewound-prompt" | "rewound-prompt-undone";
  }>();
  const handleDraftRestoreHandled = useCallback((id: number): void => {
    setRewoundPromptRestore((current) => current?.id === id ? undefined : current);
  }, []);
  const [rewindUndoBusyId, setRewindUndoBusyId] = useState<string>();
  const rewindDesktopApi = props.desktopApi;
  const onRefreshNavigationAfterRewind = props.onRefreshNavigation;
  const onReloadThreadAfterRewind = props.onReloadThread;
  const onShowRewindNotice = props.onShowNotice;
  const threadRewindSupport = rewindOwnerBackend?.available
    ? rewindOwnerBackend.capabilities.threadRewind
    : undefined;
  const rewindProviderLabel = rewindOwnerBackend?.label ?? "The provider";
  const rewindThreadSource = selectedThread?.source;
  const rewindTargets = useMemo(() => {
    if (!rewindThreadSource || !threadRewindSupport) return undefined;
    const segments = segmentedTranscriptDisplay(props.transcriptEntries);
    if (!segments) {
      const ids = collectRewindableMessageIds(props.transcriptEntries, rewindThreadSource);
      return { ids, hasAny: ids.size > 0 };
    }
    const ids = { has: (id: string) => segments.isFirstPrompt(id, rewindThreadSource !== "codex") };
    return { ids, hasAny: segments.hasRewindablePrompt(rewindThreadSource !== "codex") };
  }, [props.transcriptEntries, rewindThreadSource, threadRewindSupport]);
  const rewindableMessageIds = rewindTargets?.ids;
  const hasRewindableMessages = rewindTargets?.hasAny;
  const rewindDisabledReason = props.threadBusy
    ? "Wait for the active turn to finish before rewinding"
    : undefined;
  const transcriptEntriesRef = useRef(props.transcriptEntries);
  transcriptEntriesRef.current = props.transcriptEntries;
  const readComposerTranscriptEntries = useCallback(() => transcriptEntriesRef.current, []);
  // What the confirmation's file dry run needs, read when it opens.
  const rewindPreviewContextRef = useRef({
    desktopApi: rewindDesktopApi, support: threadRewindSupport, thread: selectedThread,
  });
  rewindPreviewContextRef.current = {
    desktopApi: rewindDesktopApi, support: threadRewindSupport, thread: selectedThread,
  };
  const openRewindConfirm = useCallback(
    (message: AppServerThreadMessageEntry): void => {
      if (!rewindThreadSource) return;
      const summary = summarizeThreadRewind(
        transcriptEntriesRef.current,
        message.id,
        rewindThreadSource,
      );
      if (!summary) return;
      const { desktopApi, support, thread } = rewindPreviewContextRef.current;
      const previewThreadRewind = desktopApi?.previewThreadRewind;
      const preview = support?.files && previewThreadRewind && thread;
      setRewindConfirm({
        busy: false,
        messageId: message.id,
        ...(preview ? { preview: { status: "loading" as const } } : {}),
        prompt: rewoundPrompt(message),
        summary,
        turnId: message.turn?.id,
      });
      if (!preview) return;
      void previewThreadRewind({
        backend: thread.source,
        federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
        threadId: thread.id,
        target: { messageId: message.id, ...(message.turn?.id ? { turnId: message.turn.id } : {}) },
      }).then(
        (response): ThreadRewindPreview => ({
          status: "ready",
          ...(response.files ? { files: response.files } : {}),
          ...(response.filesUnavailableReason ? { filesUnavailableReason: response.filesUnavailableReason } : {}),
          ...(response.unavailableReason ? { unavailableReason: response.unavailableReason } : {}),
        }),
        (error: unknown): ThreadRewindPreview => ({
          status: "ready",
          filesUnavailableReason: error instanceof Error ? error.message : String(error),
        }),
      ).then((ready) => {
        // The operator may have closed it or opened another prompt meanwhile.
        setRewindConfirm((current) => current?.messageId === message.id && current.preview?.status === "loading"
          ? { ...current, preview: ready }
          : current);
      });
    },
    [rewindThreadSource],
  );
  const executeRewind = async (mode: ThreadRewindMode): Promise<void> => {
    const confirm = rewindConfirm;
    const rewindThread = rewindDesktopApi?.rewindThread;
    if (!selectedThread || !confirm || confirm.busy) return;
    if (!rewindThread) {
      setRewindConfirm({ ...confirm, error: "This PwrAgent build cannot rewind threads." });
      return;
    }
    const thread = selectedThread;
    const federationTarget = thread.federation?.ref.target
      ?? readRendererFederationTarget();
    setRewindConfirm({ ...confirm, busy: true, error: undefined });
    try {
      const response = await rewindThread({
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
        target: {
          messageId: confirm.messageId,
          ...(confirm.turnId ? { turnId: confirm.turnId } : {}),
        },
        mode,
        removedTurnCount: confirm.summary.laterTurnCount + 1,
      });
      setRewindConfirm(undefined);
      const promptText = response.promptText ?? confirm.prompt.text;
      const { droppedAttachmentCount, imageAttachments } = confirm.prompt;
      if (promptText.trim() || imageAttachments.length > 0) {
        rewoundPromptRestoreId.current += 1;
        setRewoundPromptRestore({
          id: rewoundPromptRestoreId.current,
          threadId: thread.id,
          backend: thread.source,
          federationTarget,
          text: promptText,
          imageAttachments,
          kind: "rewound-prompt",
        });
      }
      if (droppedAttachmentCount > 0) {
        onShowRewindNotice?.({
          id: `rewind-attachments:${thread.id}`,
          title: "Attachments not restored",
          message: droppedAttachmentCount === 1
            ? "One attachment from the rewound prompt could not return to the composer. Attach it again before you resend."
            : `${droppedAttachmentCount} attachments from the rewound prompt could not return to the composer. Attach them again before you resend.`,
          tone: "warning",
        });
      }
      await onRefreshNavigationAfterRewind?.();
      await onReloadThreadAfterRewind?.();
    } catch (error) {
      setRewindConfirm((current) => current?.messageId === confirm.messageId
        ? {
            ...current,
            busy: false,
            error: error instanceof Error ? error.message : String(error),
          }
        : current);
    }
  };
  // What an undo needs, read when the operator clicks it.
  const rewindUndoContextRef = useRef({ desktopApi: rewindDesktopApi, thread: selectedThread });
  rewindUndoContextRef.current = { desktopApi: rewindDesktopApi, thread: selectedThread };
  const undoRewind = useCallback((rewindId: string): void => {
    const { desktopApi, thread } = rewindUndoContextRef.current;
    const undoThreadRewind = desktopApi?.undoThreadRewind;
    if (!thread || !undoThreadRewind) return;
    const federationTarget = thread.federation?.ref.target ?? readRendererFederationTarget();
    setRewindUndoBusyId(rewindId);
    void (async () => {
      try {
        await undoThreadRewind({ backend: thread.source, federationTarget, threadId: thread.id, rewindId });
      } catch (error) {
        onShowRewindNotice?.({
          id: `rewind-undo:${thread.id}`,
          title: "Rewind not undone",
          message: error instanceof Error ? error.message : String(error),
          tone: "warning",
        });
        return;
      } finally {
        setRewindUndoBusyId((current) => current === rewindId ? undefined : current);
      }
      // The prompt is back in the transcript, so the composer's copy goes.
      rewoundPromptRestoreId.current += 1;
      setRewoundPromptRestore({
        id: rewoundPromptRestoreId.current,
        threadId: thread.id,
        backend: thread.source,
        federationTarget,
        text: "",
        imageAttachments: [],
        kind: "rewound-prompt-undone",
      });
      try {
        await onRefreshNavigationAfterRewind?.();
        await onReloadThreadAfterRewind?.();
      } catch {
        // The thread/rewound event refreshes the thread as well.
      }
    })();
  }, [onRefreshNavigationAfterRewind, onReloadThreadAfterRewind, onShowRewindNotice]);
  const canUndoRewind = Boolean(threadRewindSupport?.undo && rewindDesktopApi?.undoThreadRewind);
  const rewindUndo = useMemo(
    () => canUndoRewind
      ? {
          busyId: rewindUndoBusyId,
          disabledReason: rewindDisabledReason,
          onUndo: undoRewind,
        }
      : undefined,
    [canUndoRewind, rewindDisabledReason, rewindUndoBusyId, undoRewind],
  );
  // The prompts' rewind controls and the open confirmation, as TranscriptList takes them.
  const transcriptRewind = rewindableMessageIds && threadRewindSupport
    ? {
        disabledReason: rewindDisabledReason,
        messageIds: rewindableMessageIds,
        openMessageId: rewindConfirm?.messageId,
        confirmation: rewindConfirm ? (
          <ThreadRewindConfirm
            key={rewindConfirm.messageId}
            busy={rewindConfirm.busy}
            error={rewindConfirm.error}
            preview={rewindConfirm.preview}
            providerLabel={rewindProviderLabel}
            summary={rewindConfirm.summary}
            support={threadRewindSupport}
            onCancel={() => setRewindConfirm(undefined)}
            onConfirm={(mode) => {
              void executeRewind(mode);
            }}
          />
        ) : undefined,
        onOpen: openRewindConfirm,
      }
    : undefined;
  return {
    setRewindConfirm,
    rewoundPromptRestore,
    handleDraftRestoreHandled,
    threadRewindSupport,
    rewindableMessageIds,
    hasRewindableMessages,
    rewindDisabledReason,
    openRewindConfirm,
    transcriptRewind,
    rewindUndo,
    forkFromTurn,
    readComposerTranscriptEntries,
  };
}

// Keep question dismissal, accepted replies and to-do settlement in one session.
function useThreadQuestionReplies(
  props: ThreadViewProps,
  setPendingRequestError: (error: string) => void,
) {
  const selectedThread = props.selectedThread;
  const asyncQuestionReplyId = useRef(0);
  const asyncQuestionSubmissions = useRef(new Map<number, {
    threadKey: string;
    text: string;
    /** The composer is sending it, so its outcome will arrive. */
    taken?: boolean;
    /** Reports the send's own outcome, even after the operator left the thread. */
    settle: (accepted: boolean) => void;
  }>());
  const [asyncQuestionReply, setAsyncQuestionReply] = useState<{
    id: number;
    threadId: string;
    backend: NavigationThreadSummary["source"];
    federationTarget?: FederationRemoteTarget;
    text: string;
    busyBehavior?: "queue";
    reviewFix?: boolean;
    collaborationMode?: AppServerCollaborationModeRequest;
  }>();
  // Dismissing Codex's async questions only hides their controls, so it is
  // this window's choice for the session, as skipping is in Codex's own UI.
  const [dismissedAsyncQuestions, setDismissedAsyncQuestions] =
    useState<ReadonlySet<string>>(() => new Set());
  // Answers the composer took that the transcript may not show yet, as when
  // one waits in the queue. Kept here so a card mounted again still has them.
  const [sentAsyncQuestionAnswers, setSentAsyncQuestionAnswers] =
    useState<ReadonlyMap<string, string>>(() => new Map());
  const asyncQuestionThreadKey = selectedThread
    ? threadSummaryIdentityKey(selectedThread)
    : undefined;
  const questionOwner = selectedThread?.federation?.ref.target ?? readRendererFederationTarget();
  const questionFederationTarget = questionOwner?.scope === "remote" ? questionOwner : undefined;
  const dismissalThreadKey = `${questionFederationTarget?.instanceId ?? "local"}:${asyncQuestionThreadKey}`;
  const ownerDismissedQuestionIds = useDismissedOperatorQuestions(props.desktopApi, selectedThread ? {
    backend: selectedThread.source, threadId: selectedThread.id, federationTarget: questionFederationTarget,
  } : undefined);
  // Apply each owner dismissal once, so Show questions can still reopen a card
  // for inspection without changing the owner's resolved state.
  const appliedOwnerDismissals = useRef(new Set<string>());
  useEffect(() => {
    const fresh = ownerDismissedQuestionIds.map((id) => `${dismissalThreadKey}\0${id}`)
      .filter((key) => !appliedOwnerDismissals.current.has(key));
    if (fresh.length === 0) return;
    for (const key of fresh) appliedOwnerDismissals.current.add(key);
    setDismissedAsyncQuestions((current) => new Set([...current, ...fresh]));
  }, [ownerDismissedQuestionIds, dismissalThreadKey]);
  const dismissedAsyncQuestionMessageIds = useMemo(() => {
    const prefix = `${dismissalThreadKey}\0`;
    return new Set(
      [...dismissedAsyncQuestions]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length)),
    );
  }, [dismissalThreadKey, dismissedAsyncQuestions]);
  // The To-dos panel's answers count too: one sent while this thread was off
  // screen may still be waiting to reach the transcript.
  const panelSentAsyncQuestionAnswers = props.threadTodos?.sentQuestionAnswers;
  const threadSentAsyncQuestionAnswers = useMemo(() => {
    const prefix = `${asyncQuestionThreadKey}\0`;
    return new Map(
      [...(panelSentAsyncQuestionAnswers ?? []), ...sentAsyncQuestionAnswers]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, answer]) => [key.slice(prefix.length), answer]),
    );
  }, [asyncQuestionThreadKey, panelSentAsyncQuestionAnswers, sentAsyncQuestionAnswers]);
  useEffect(() => {
    const submissions = asyncQuestionSubmissions.current;
    return () => {
      // The composer drops a reply addressed to a thread it no longer shows.
      // One it already took is still being sent, and settles by that send.
      setAsyncQuestionReply(undefined);
      for (const [id, submission] of submissions) {
        if (submission.taken) continue;
        submissions.delete(id);
        submission.settle(false);
      }
    };
  }, [asyncQuestionThreadKey]);
  const handleAnswerAsyncQuestions = useEventCallback((
    text: string,
    busyBehavior?: "queue",
    reviewFix?: boolean,
    collaborationMode?: AppServerCollaborationModeRequest,
  ): Promise<boolean> => {
    // One answer at a time per thread: the composer applies only the newest
    // submission, and coming back mid-send must not send the same one again.
    if (
      props.composerDisabled
      || !selectedThread
      || [...asyncQuestionSubmissions.current.values()]
        .some((submission) => submission.threadKey === asyncQuestionThreadKey)
    ) {
      return Promise.resolve(false);
    }
    asyncQuestionReplyId.current += 1;
    const id = asyncQuestionReplyId.current;
    const thread = selectedThread;
    return new Promise<boolean>((resolve) => {
      asyncQuestionSubmissions.current.set(id, {
        threadKey: threadSummaryIdentityKey(thread),
        text,
        settle: resolve,
      });
      setAsyncQuestionReply({
        id,
        threadId: thread.id,
        backend: thread.source,
        federationTarget: questionFederationTarget,
        text,
        busyBehavior,
        ...(reviewFix ? { reviewFix: true } : {}),
        ...(collaborationMode ? { collaborationMode } : {}),
      });
    });
  });
  // A review card's Start review opens the composer's `/review` panel, and
  // the card resolves only once a review actually starts from it.
  const [todoReviewRequest, setTodoReviewRequest] = useState<ComposerProps["reviewRequest"]>();
  // The card's answer about open steps rides along, so the resolve once the
  // review starts sends the override only if the operator confirmed it.
  const pendingReviewTodos = useRef(new Map<number, { todo: ThreadTodo; options?: ThreadTodoResolveOptions }>());
  const todoReviewRequestId = useRef(0);
  const startTodoReview = useEventCallback((
    todo: ThreadTodo,
    options?: ThreadTodoResolveOptions,
  ) => {
    if (selectedThread?.lock) return;
    const id = ++todoReviewRequestId.current;
    for (const [previousId, pending] of pendingReviewTodos.current) {
      if (threadTodoThreadKey(pending.todo) === threadTodoThreadKey(todo)) pendingReviewTodos.current.delete(previousId);
    }
    pendingReviewTodos.current.set(id, { todo, options });
    setTodoReviewRequest({
      id,
      threadId: todo.threadId,
      backend: todo.backend,
      federationTarget: todo.federationTarget,
      todo: { id: todo.id, ...options },
      todoTitle: todo.title,
      ...(todo.action?.type === "start_review" && todo.action.pullRequest
        ? { pullRequest: todo.action.pullRequest }
        : {}),
    });
  });
  // The panel alone, with no card behind it: a request that another thread
  // waits on ends when this thread says so, not when a review starts.
  const openReviewSetup = useEventCallback(() => {
    if (!selectedThread || selectedThread.lock) return;
    setTodoReviewRequest({
      id: ++todoReviewRequestId.current,
      threadId: selectedThread.id,
      backend: selectedThread.source,
      federationTarget: selectedThread.federation?.ref.target,
    });
  });
  // A review that could not run, run again from the transcript, is replaced
  // by the new review the way its To-do card's Run again replaces it.
  const runReviewAgain = useEventCallback((review: ThreadReview) => {
    const pullRequest = review.context?.pullRequest?.url;
    const federationTarget = selectedThread?.federation?.ref.target;
    startTodoReview({
      ...threadReviewTodo(review),
      ...(federationTarget?.scope === "remote" ? { federationTarget } : {}),
      action: { type: "start_review", ...(pullRequest ? { pullRequest } : {}) },
    });
  });
  useEffect(() => {
    if (!selectedThread?.lock) return;
    setTodoReviewRequest((current) => (
      current && current.threadId === selectedThread.id && current.backend === selectedThread.source
        ? undefined
        : current
    ));
  }, [selectedThread]);
  // The card whose review the composer's panel is setting up. The card
  // waits on the panel, and offers the panel's Start review in place of its
  // own while that button is enabled and on screen.
  const [reviewSetup, setReviewSetup] = useState<ComposerReviewSetup>();
  const handleReviewSetupChange = useEventCallback((setup: ComposerReviewSetup | undefined) => {
    setReviewSetup(setup);
  });
  // Show brings the panel back into view with the card's earlier answer
  // about open steps, so it does not ask again.
  const showTodoReviewSetup = useEventCallback((todo: ThreadTodo) => {
    const pending = [...pendingReviewTodos.current.values()].find((entry) => entry.todo.id === todo.id);
    startTodoReview(todo, pending?.options);
  });
  const queuedReviewTodoIds = useQueuedReviewTodoIds(props.composerDraftStore);
  const todoReviewSetup = useMemo<ThreadTodoReviewSetup>(
    () => ({
      todoId: reviewSetup?.todoId,
      ...(reviewSetup?.start ? { start: reviewSetup.start } : {}),
      onShow: showTodoReviewSetup,
      queuedTodoIds: queuedReviewTodoIds,
    }),
    [reviewSetup, showTodoReviewSetup, queuedReviewTodoIds],
  );
  const handleReviewRequestHandled = useEventCallback((requestId: number) => {
    setTodoReviewRequest((current) => (current?.id === requestId ? undefined : current));
  });
  const handleReviewStarted = useEventCallback((threadKey: string, requestId?: number) => {
    if (requestId === undefined) return;
    setTodoReviewRequest((current) => (current?.id === requestId ? undefined : current));
    const pending = pendingReviewTodos.current.get(requestId);
    if (!pending || threadTodoThreadKey(pending.todo) !== threadKey) return;
    pendingReviewTodos.current.delete(requestId);
    // The original owner's acceptance can arrive after navigation changes.
    // A review card run again is replaced by the new review, not handled.
    void props.threadTodos?.resolve(
      pending.todo,
      pending.todo.reviewId ? "dismissed" : "done",
      undefined,
      pending.options,
    ).catch(
      (error: unknown) => setPendingRequestError(String(error)),
    );
  });
  // "Do it here" starts a handoff's prompt when idle, or queues it behind
  // the active turn so the new task does not steer work already in progress.
  // The card resolves only once the composer has taken it.
  // Resolves false when the composer would not take it (disabled, or
  // another answer still sending), so the card can say so.
  // A review card passes its own prompt and stays open: the agent settles
  // the findings, and the review leaves To-dos when the last one is.
  const doTodoHere = useEventCallback(async (
    todo: ThreadTodo,
    options?: ThreadTodoDoHereOptions,
    hooks?: ThreadTodoDoHereHooks,
  ): Promise<boolean> => {
    const { prompt, reviewFix, ...resolveOptions } = options ?? {};
    const handoff = todo.action?.type === "start_thread" || todo.action?.type === "send_message" ? todo.action.prompt : undefined;
    const text = prompt ?? handoff;
    if (!text || !selectedThread || selectedThread.lock || threadTodoThreadKey(todo) !== threadSummaryIdentityKey(selectedThread)) return false;
    const previousReplyId = asyncQuestionReplyId.current;
    const outcome = handleAnswerAsyncQuestions(text, "queue", reviewFix);
    // A refused reply, as while another is still sending, takes no id.
    if (asyncQuestionReplyId.current === previousReplyId) return false;
    const endSending = beginSendingTodoHere(todo.id);
    hooks?.onBegin?.();
    try {
      const accepted = await outcome;
      if (accepted && prompt === undefined) {
        await props.threadTodos?.resolve(todo, "done", "sent_here", resolveOptions);
      }
      return accepted;
    } catch (error) {
      props.onShowNotice?.({ id: `todo-dispatch:${todo.id}`, tone: "error", title: "To-do dispatch failed",
        message: error instanceof Error ? error.message : String(error) });
      // The message was sent. Only closing the card failed.
      return true;
    } finally {
      endSending();
    }
  });
  const handleReplySubmissionTaken = useEventCallback((id: number) => {
    const submission = asyncQuestionSubmissions.current.get(id);
    if (submission) submission.taken = true;
    // A send can wait minutes on an agent launch. A Composer mounted during it,
    // as after the launchpad, must not send the same reply again.
    setAsyncQuestionReply((current) => (current?.id === id ? undefined : current));
  });
  const handleReplySubmissionSettled = useEventCallback((id: number, accepted: boolean) => {
    // Record the answer even when the operator has left the thread, so its
    // card shows the answer as sent on return.
    const submission = asyncQuestionSubmissions.current.get(id);
    asyncQuestionSubmissions.current.delete(id);
    if (accepted && submission) {
      setSentAsyncQuestionAnswers((current) => {
        const next = new Map(current);
        for (const reply of parseCodexAsyncQuestionReply(submission.text) ?? []) {
          next.set(`${submission.threadKey}\0${reply.questionItemId}`, reply.answer);
        }
        return next;
      });
    }
    submission?.settle(accepted);
    // A refused reply was never taken.
    setAsyncQuestionReply((current) => (current?.id === id ? undefined : current));
  });
  // A question dismissed from the To-dos panel folds here too. Copied in
  // once per key, so the card can still be reopened in the transcript.
  const panelDismissedQuestionKeys = props.threadTodos?.dismissedQuestionKeys;
  const foldedPanelQuestionKeysRef = useRef(new Set<string>());
  useEffect(() => {
    if (!panelDismissedQuestionKeys || !selectedThread) return;
    const prefix = `question:${selectedThread.source}:${selectedThread.id}:`;
    const fresh = [...panelDismissedQuestionKeys].flatMap((key) => {
      const projected = parseRemoteOperatorItemKey(key);
      const localKey = projected?.key ?? key;
      return projected?.target.instanceId === questionFederationTarget?.instanceId
        && localKey.startsWith(prefix) && !foldedPanelQuestionKeysRef.current.has(key)
        ? [{ key, messageId: localKey.slice(prefix.length) }] : [];
    });
    if (fresh.length === 0) return;
    for (const { key } of fresh) foldedPanelQuestionKeysRef.current.add(key);
    setDismissedAsyncQuestions((current) => new Set([...current,
      ...fresh.map(({ messageId }) => `${dismissalThreadKey}\0${messageId}`),
    ]));
  }, [panelDismissedQuestionKeys, selectedThread, dismissalThreadKey, questionFederationTarget?.instanceId]);
  const handleAsyncQuestionsDismissedChange = useEventCallback(
    (messageId: string, dismissed: boolean) => {
      if (!asyncQuestionThreadKey) return;
      const key = `${dismissalThreadKey}\0${messageId}`;
      if (dismissed && selectedThread) {
        void props.desktopApi?.dismissOperatorQuestion?.({
          backend: selectedThread.source,
          threadId: selectedThread.id,
          messageId,
          ...(questionFederationTarget ? { federationTarget: questionFederationTarget } : {}),
        }).catch((error: unknown) => {
          setDismissedAsyncQuestions((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
          props.onShowNotice?.({ id: `question-dismissal:${key}`, tone: "error", title: "Question dismissal failed",
            message: error instanceof Error ? error.message : String(error) });
          console.warn("Dismissing the question failed.", error);
        });
      }
      setDismissedAsyncQuestions((current) => {
        if (current.has(key) === dismissed) return current;
        const next = new Set(current);
        if (dismissed) {
          next.add(key);
        } else {
          next.delete(key);
        }
        return next;
      });
    },
  );
  // A proposed plan is answered by a reply too (see usePlanReviewHandlers).
  const planReviewHandlers = usePlanReviewHandlers({
    thread: selectedThread,
    composerDisabled: props.composerDisabled,
    savePlanToWorkspace: props.desktopApi?.savePlanToWorkspace,
    answer: handleAnswerAsyncQuestions,
  });
  return {
    asyncQuestionReply,
    threadSentAsyncQuestionAnswers,
    handleAnswerAsyncQuestions,
    // The transcript's question and plan controls, spread onto TranscriptList.
    transcriptQuestionProps: {
      dismissedAsyncQuestionMessageIds,
      onAsyncQuestionsDismissedChange: handleAsyncQuestionsDismissedChange,
      planReview: planReviewHandlers,
    },
    todoReviewRequest,
    openReviewSetup,
    startTodoReview,
    runReviewAgain,
    todoReviewSetup,
    handleReviewSetupChange,
    handleReviewRequestHandled,
    handleReviewStarted,
    doTodoHere,
    handleReplySubmissionTaken,
    handleReplySubmissionSettled,
  };
}

// Snapshot the gallery when opened, independently of transcript hydration or streaming.
function useThreadImageGallery({
  props, pendingTranscriptActivityEntry, pendingProtocolActivityEntries, pendingUsageActivityEntry,
}: {
  props: ThreadViewProps;
  pendingTranscriptActivityEntry: AppServerThreadActivityEntry | undefined;
  pendingProtocolActivityEntries: readonly AppServerThreadActivityEntry[];
  pendingUsageActivityEntry: AppServerThreadActivityEntry | undefined;
}) {
  const [expandedGallery, setExpandedGallery] = useState<{
    images: AppServerThreadImagePart[];
    index: number;
  }>();
  const expandedImage = expandedGallery?.images[expandedGallery.index];
  const openImageGallery = useCallback((image: AppServerThreadImagePart) => {
    const threadImageGallery = collectThreadImageGallery([
      ...props.transcriptEntries,
      pendingTranscriptActivityEntry,
      ...pendingProtocolActivityEntries,
      pendingUsageActivityEntry,
      props.pendingAssistantMessage,
    ]);
    const index = threadImageGallery.findIndex((candidate) =>
      threadGalleryImageMatches(candidate, image)
    );
    // Keep the open viewer independent of optimistic-message replacement,
    // hydration gaps, and streamed images. Reopening takes a fresh snapshot.
    setExpandedGallery({
      images: index >= 0 ? threadImageGallery : [image],
      index: index >= 0 ? index : 0,
    });
  }, [
    pendingProtocolActivityEntries, pendingTranscriptActivityEntry, pendingUsageActivityEntry,
    props.pendingAssistantMessage, props.transcriptEntries,
  ]);

  const imageLightbox = expandedImage && expandedGallery ? (
    <ImageLightbox
      src={expandedImage.url}
      alt={expandedImage.alt ?? "Expanded image"}
      interactiveSvg={isInteractiveSvgLightboxImage(expandedImage)}
      position={expandedGallery.index + 1}
      total={expandedGallery.images.length}
      onClose={() => {
        setExpandedGallery(undefined);
      }}
      onNext={
        expandedGallery.index < expandedGallery.images.length - 1
          ? () => {
              setExpandedGallery((gallery) => gallery && ({
                ...gallery,
                index: Math.min(gallery.index + 1, gallery.images.length - 1),
              }));
            }
          : undefined
      }
      onPrevious={
        expandedGallery.index > 0
          ? () => {
              setExpandedGallery((gallery) => gallery && ({
                ...gallery,
                index: Math.max(gallery.index - 1, 0),
              }));
            }
          : undefined
      }
    />
  ) : null;

  return { openImageGallery, imageLightbox, setExpandedGallery };
}

// Own the thread's setup progress, failure acknowledgement and keep-or-close choice.
function useThreadEnvironmentSetup({
  props, selectedThreadKey, launchpadSetupProgress, setLaunchpadSetupProgress,
}: {
  props: ThreadViewProps;
  selectedThreadKey: string | undefined;
  launchpadSetupProgress: LaunchpadEnvironmentSetupProgress | undefined;
  setLaunchpadSetupProgress: Dispatch<SetStateAction<LaunchpadEnvironmentSetupProgress | undefined>>;
}) {
  const selectedThread = props.selectedThread;
  const [setupFailureDismissedThreadKeys, setSetupFailureDismissedThreadKeys] =
    useState<Set<string>>(() => new Set());
  // Thread keys this window has already written an environment-failure
  // acknowledgement for. The overlay write is idempotent, but the navigation
  // snapshot this window holds keeps the pre-write runtime until it refreshes,
  // so without this the backfill below would re-send on every render pass that
  // moves one of its inputs.
  const environmentFailureAcknowledgedRef = useRef<Set<string>>(new Set());
  const [setupFailureArchiving, setSetupFailureArchiving] = useState(false);
  const [setupFailureContinuing, setSetupFailureContinuing] = useState(false);
  const [setupFailureContinueError, setSetupFailureContinueError] =
    useState<string>();
  const selectedThreadSetupFailed =
    selectedThread?.codexEnvironmentRuntime?.setupStatus === "failed";
  const selectedThreadEnvironmentId =
    selectedThread?.codexEnvironmentRuntime?.environmentId;
  // The setup-failure dialog only surfaces during launchpad materialise
  // (messageCount === 0), where at most one auto-action runs. Look for
  // the most recent failed run in actionRuns to drive the action-phase
  // branch of the dialog.
  const selectedThreadActionRuns = readCodexEnvironmentActionRuns(
    selectedThread?.codexEnvironmentRuntime,
  );
  const selectedThreadLatestFailedActionRun = [...selectedThreadActionRuns]
    .reverse()
    .find((run) =>
      run.status === "failed"
      && Boolean(selectedThreadEnvironmentId)
      && (!run.environmentId || run.environmentId === selectedThreadEnvironmentId));
  const selectedThreadActionFailed = Boolean(selectedThreadLatestFailedActionRun);
  // `setupStatus: "failed"` and a failed action run are permanent history; the
  // prompt they raise is not. This is the record of the operator having
  // answered it. Setup runs once, at thread creation, so any acknowledgement
  // covers the setup phase; an action that failed *after* the acknowledgement
  // is a new failure and raises the prompt again.
  const selectedThreadEnvironmentFailureAcknowledgedAt =
    selectedThread?.codexEnvironmentRuntime?.setupFailureAcknowledgedAt;
  const selectedThreadEnvironmentFailureAcknowledged =
    typeof selectedThreadEnvironmentFailureAcknowledgedAt === "number"
    && (!selectedThreadActionFailed
      || (selectedThreadLatestFailedActionRun?.exitedAt
        ?? selectedThreadLatestFailedActionRun?.startedAt
        ?? 0) <= selectedThreadEnvironmentFailureAcknowledgedAt);
  const selectedThreadWorktree = selectedThread?.linkedDirectories.find(
    (directory) =>
      directory.kind === "worktree" || Boolean(directory.worktreePath?.trim()),
  );
  const selectedThreadOptimisticLaunchpadInput =
    buildInputFromOptimisticUserMessage(selectedThread?.optimisticUserMessage);
  const hasOnlyOptimisticLaunchpadMessage =
    props.messageCount === 1 && selectedThreadOptimisticLaunchpadInput.length > 0;
  const showSetupFailureChoice = Boolean(
    selectedThread &&
      selectedThreadKey &&
      (props.messageCount === 0 || hasOnlyOptimisticLaunchpadMessage) &&
      // `messageCount` is the loaded transcript's length, so it also reads 0
      // for a thread whose history has not arrived yet. Without this the
      // prompt reappeared for the whole hydration window every time an old
      // failed-setup thread was opened, then vanished when the transcript
      // landed — a decision prompt for a decision made weeks ago.
      !props.loading &&
      !props.activeTurnId &&
      (selectedThreadSetupFailed || selectedThreadActionFailed) &&
      !selectedThreadEnvironmentFailureAcknowledged &&
      !setupFailureDismissedThreadKeys.has(selectedThreadKey),
  );
  const selectedThreadEnvironmentFailurePhase = selectedThreadActionFailed
    ? "action"
    : "setup";
  // Retire a failure the thread has already moved past. This covers the
  // threads that failed before the acknowledgement existed, and the operator
  // who answered the prompt by quitting the app rather than by clicking: once
  // the transcript has loaded and holds real turns, the decision is long made,
  // so record it instead of raising the prompt again on the next launch. Only
  // a loaded transcript counts — `messageCount` is 0 during hydration too.
  const selectedThreadEnvironmentFailureStale = Boolean(
    selectedThread
      && selectedThreadKey
      && (selectedThreadSetupFailed || selectedThreadActionFailed)
      && !selectedThreadEnvironmentFailureAcknowledged
      && !props.loading
      // A failed read may leave only our locally displayed initial prompt.
      // It is not evidence that the backend ever started a turn.
      && !props.transcriptError
      && props.messageCount > 0
      && !hasOnlyOptimisticLaunchpadMessage,
  );
  const acknowledgeThreadEnvironmentFailure =
    props.desktopApi?.acknowledgeThreadEnvironmentFailure;
  // Named apart from `selectedThreadBackend` above, which is the backend
  // *descriptor* from props.backends, not the thread's own backend kind.
  const selectedThreadBackendKind = selectedThread?.source;
  const selectedThreadId = selectedThread?.id;
  const selectedThreadFederationTarget = selectedThread?.federation?.ref.target ?? readRendererFederationTarget();
  useEffect(() => {
    if (
      !selectedThreadEnvironmentFailureStale
      || !selectedThreadKey
      || !selectedThreadId
      || !selectedThreadBackendKind
      || !acknowledgeThreadEnvironmentFailure
      || environmentFailureAcknowledgedRef.current.has(selectedThreadKey)
    ) {
      return;
    }
    environmentFailureAcknowledgedRef.current.add(selectedThreadKey);
    void acknowledgeThreadEnvironmentFailure({
      backend: selectedThreadBackendKind,
      threadId: selectedThreadId,
      ...(selectedThreadFederationTarget ? { federationTarget: selectedThreadFederationTarget } : {}),
    }).catch(() => undefined);
  }, [
    acknowledgeThreadEnvironmentFailure,
    selectedThreadBackendKind,
    selectedThreadEnvironmentFailureStale,
    selectedThreadFederationTarget,
    selectedThreadId,
    selectedThreadKey,
  ]);
  /**
   * Retire the environment-failure prompt for this thread, in this window and
   * durably. The in-memory set alone did not survive an app restart — or a
   * ThreadView unmount — so the prompt came back on a thread whose failure the
   * operator had already answered.
   */
  const dismissEnvironmentFailureChoice = (threadKey: string, acknowledgedOnOwner = false): void => {
    setSetupFailureDismissedThreadKeys((current) => {
      const next = new Set(current);
      next.add(threadKey);
      return next;
    });
    if (!selectedThread || environmentFailureAcknowledgedRef.current.has(threadKey)) {
      return;
    }
    environmentFailureAcknowledgedRef.current.add(threadKey);
    if (acknowledgedOnOwner) return;
    void props.desktopApi?.acknowledgeThreadEnvironmentFailure?.({
      backend: selectedThread.source,
      threadId: selectedThread.id,
      ...(selectedThreadFederationTarget ? { federationTarget: selectedThreadFederationTarget } : {}),
    })
      // The prompt is already gone from this window; a failed write only means
      // it can appear once more on a later launch, which is not worth a notice.
      .catch(() => undefined);
  };
  const continueAfterSetupFailure = async (): Promise<void> => {
    if (!selectedThread || !selectedThreadKey || props.composerDisabled) {
      return;
    }

    const input = buildInputFromOptimisticUserMessage(
      selectedThread.optimisticUserMessage,
    );
    setSetupFailureContinueError(undefined);
    setSetupFailureContinuing(true);
    props.onPendingStatusChange?.("Thinking");
    try {
      const fallbackTurn = {
        input,
        executionMode: selectedThread.executionMode,
        model: selectedThread.model,
        reasoningEffort: selectedThread.reasoningEffort,
        serviceTier: selectedThread.serviceTier,
        fastMode: selectedThread.source === "codex"
          ? selectedThread.fastMode
          : undefined,
      };
      const federationTarget = selectedThreadFederationTarget;
      const response = props.desktopApi?.continueThreadEnvironmentStartup
        ? await props.desktopApi.continueThreadEnvironmentStartup({
            backend: selectedThread.source,
            federationTarget,
            threadId: selectedThread.id,
            ...(input.length > 0 ? { fallbackTurn } : {}),
          })
        : input.length > 0 && props.desktopApi?.startTurn
          ? await props.desktopApi.startTurn({
              ...fallbackTurn,
              backend: selectedThread.source,
              federationTarget,
              threadId: selectedThread.id,
            })
          : undefined;
      if (!response) {
        throw new Error("The original request is unavailable. Send your prompt again to start this thread.");
      }
      props.onActiveTurnIdChange?.(response.turnId);
      if (!response.turnId) props.onPendingStatusChange?.(undefined);
      dismissEnvironmentFailureChoice(selectedThreadKey, Boolean(props.desktopApi?.continueThreadEnvironmentStartup));
      await props.onRefreshNavigation?.();
    } catch (error) {
      props.onPendingStatusChange?.(undefined);
      props.onActiveTurnIdChange?.(undefined);
      setSetupFailureContinueError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setSetupFailureContinuing(false);
    }
  };

  // Environment setup, as one row in the composer band. It covers a live run
  // on this thread, the failure that run left behind, and, for a thread with
  // no turns yet, the keep-or-close decision a failed launch still needs.
  // Memoized because the Composer is: a fresh model on every streamed event
  // would re-render it for the life of an undismissed failure.
  const selectedThreadSetupProgress =
    selectedThread
    && launchpadSetupProgress?.directoryKey
      === `thread:${selectedThread.source}:${selectedThread.id}`
      ? launchpadSetupProgress
      : undefined;
  const selectedThreadSetupProgressStatus = describeSetupProgressRowStatus(
    selectedThreadSetupProgress,
  );
  // A failed run belongs to the environment it ran for. Choosing another
  // environment (or none) emits no progress when it has no setup script, so
  // nothing would replace the failure: the row would keep describing — and
  // Retry would re-select — an environment the operator has left. The runtime
  // update for the failed selection itself names the same environment and
  // arrives after the `failed` event, so it keeps the row.
  const selectedThreadProgressKey = selectedThread
    ? `thread:${selectedThread.source}:${selectedThread.id}`
    : undefined;
  useEffect(() => {
    setLaunchpadSetupProgress((current) =>
      current
      && current.directoryKey === selectedThreadProgressKey
      && describeSetupProgressRowStatus(current) !== "running"
      && current.environmentId !== selectedThreadEnvironmentId
        ? undefined
        : current);
  }, [selectedThreadEnvironmentId, selectedThreadProgressKey, setLaunchpadSetupProgress]);
  const cleanupAfterSetupFailure = useEventCallback(() => {
    if (!selectedThread || !props.onArchiveThread) {
      return;
    }
    setSetupFailureArchiving(true);
    void props.onArchiveThread(selectedThread).finally(() => {
      setSetupFailureArchiving(false);
    });
  });
  const continueAfterSetupFailureEvent = useEventCallback(() => {
    void continueAfterSetupFailure();
  });
  const dismissSelectedThreadSetupProgress = useEventCallback(() => {
    setLaunchpadSetupProgress(undefined);
  });
  const selectedThreadRuntime = selectedThread?.codexEnvironmentRuntime;
  const selectedThreadEnvironmentSetup = useMemo<
    EnvironmentSetupRowModel | undefined
  >(() => {
    const progress = selectedThreadSetupProgress;
    if (progress && selectedThreadSetupProgressStatus === "running") {
      return {
        key: `progress:${progress.directoryKey}:${progress.startedAt ?? 0}`,
        phase: "setup",
        status: "running",
        ...setupRowFieldsFromProgress(progress),
      };
    }
    if (showSetupFailureChoice && selectedThreadKey) {
      const phase = selectedThreadEnvironmentFailurePhase;
      return {
        key: `decision:${selectedThreadKey}:${phase}`,
        phase,
        status: "failed",
        environmentId: selectedThreadRuntime?.environmentId,
        environmentName:
          selectedThreadRuntime?.environmentName ?? progress?.environmentName,
        command:
          phase === "action"
            ? selectedThreadLatestFailedActionRun?.command
            : selectedThreadRuntime?.setupCommand ?? progress?.command,
        cwd: selectedThreadRuntime?.cwd ?? progress?.cwd,
        output:
          phase === "action"
            ? selectedThreadLatestFailedActionRun?.output
            : selectedThreadRuntime?.setupOutput ?? progress?.output,
        exitCode:
          phase === "action"
            ? selectedThreadLatestFailedActionRun?.exitCode
            : selectedThreadRuntime?.setupExitCode ?? progress?.exitCode,
        durationMs: phase === "action" ? undefined : progress?.durationMs,
        decision: {
          busy: setupFailureArchiving || setupFailureContinuing,
          continuing: setupFailureContinuing,
          disabled: props.composerDisabled,
          // Archive failures go to the durable notice stack (they can also
          // originate from a context menu with nothing left on screen), so
          // this reports only the Continue button's own failure.
          error: setupFailureContinueError,
          hasWorktree: Boolean(selectedThreadWorktree),
          onCleanup: cleanupAfterSetupFailure,
          onContinue: continueAfterSetupFailureEvent,
        },
      };
    }
    if (props.pendingThreadStartFailure && selectedThreadKey) {
      return {
        key: `pending-start-failure:${selectedThreadKey}`,
        phase: props.pendingThreadStartFailure.phase,
        status: "failed",
        environmentName: selectedThreadRuntime?.environmentName,
        command: selectedThreadRuntime?.setupCommand,
        cwd: selectedThreadRuntime?.cwd,
        output: selectedThreadRuntime?.setupOutput,
        error: props.pendingThreadStartFailure.message,
        onDismiss: props.onDismissPendingThreadStartFailure,
      };
    }
    if (progress && selectedThreadSetupProgressStatus === "failed") {
      return {
        key: `progress:${progress.directoryKey}:${progress.startedAt ?? 0}`,
        phase: "setup",
        status: "failed",
        ...setupRowFieldsFromProgress(progress),
        onDismiss: dismissSelectedThreadSetupProgress,
      };
    }
    return undefined;
  }, [
    cleanupAfterSetupFailure,
    continueAfterSetupFailureEvent,
    dismissSelectedThreadSetupProgress,
    props.composerDisabled,
    props.pendingThreadStartFailure,
    props.onDismissPendingThreadStartFailure,
    selectedThreadEnvironmentFailurePhase,
    selectedThreadKey,
    selectedThreadLatestFailedActionRun,
    selectedThreadRuntime,
    selectedThreadSetupProgress,
    selectedThreadSetupProgressStatus,
    selectedThreadWorktree,
    setupFailureArchiving,
    setupFailureContinueError,
    setupFailureContinuing,
    showSetupFailureChoice,
  ]);

  return {
    selectedThreadEnvironmentSetup,
    setSetupFailureArchiving,
    setSetupFailureContinuing,
    setSetupFailureContinueError,
  };
}

function isInteractiveSvgLightboxImage(
  image: { url: string; sourceUrl?: string },
): boolean {
  const parsed = parseTranscriptImageUrl(image.url);
  switch (parsed.kind) {
    case "federated":
    case "malformed-protocol":
    case "file":
      return false;
    case "inline-data":
      return parsed.mimeType === "image/svg+xml"
        || /\.svg(?:$|[?#])/i.test(image.sourceUrl ?? image.url);
    case "local-file":
    case "remote-http":
    case "blob":
    case "other":
      return /\.svg(?:$|[?#])/i.test(image.sourceUrl ?? image.url);
    default:
      return assertNever(parsed, "isInteractiveSvgLightboxImage");
  }
}
